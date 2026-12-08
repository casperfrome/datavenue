import asyncio
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from backend.app.db import Database, now
from backend.app.guan.auth import CST
from backend.app.guan.client import GuanClient
from backend.app.main import create_app
from backend.app.services.common_tables import CommonTableService, compute_latest_due_before
from backend.app.services.monitor_spark import (
    LocalSparkCLI,
    MonitorSparkEngine,
    columns_fingerprint,
    normalize_dir_path,
)
from backend.app.services.resolver import rewrite_for_local_spark


class FakeSparkCLI:
    def __init__(self):
        self.command = "fake-spark-local"
        self.tables: set[str] = set()
        self.arbitrary_calls: list[dict] = []
        self.query_rows_calls: list[dict] = []

    def is_listening(self) -> bool:
        return True

    def ensure_running(self, auto_start: bool = True):
        return

    def table_exists(self, table_name: str) -> bool:
        return table_name.lower() in self.tables

    def sql_lines(self, sql: str, timeout=None, stage: str = "query"):
        return []

    def query_arbitrary(self, sql: str, *, offset: int = 0, limit: int = 1000, timeout=None):
        self.arbitrary_calls.append({"sql": sql, "offset": offset, "limit": limit})
        cols = [{"name": "id", "type": "INT"}, {"name": "id", "type": "INT"}, {"name": "label", "type": "STRING"}]
        rows = [[1, 10, "A"], [2, 20, "B"]]
        return cols, rows, False

    def query_rows(self, sql: str, columns: list[str], timeout=None):
        self.query_rows_calls.append({"sql": sql, "columns": columns})
        return [{c: (100 if "total" in c else 0) for c in columns}]


def _seed_local_snapshot(db: Database, tmp_path: Path, cli: FakeSparkCLI, ds_id: str, ds_name: str, row_count: int = 12):
    pdir = tmp_path / f"parquet_{ds_id}"
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "part-00000.parquet").write_bytes(b"PAR1")
    tbl_short = f"ds_{ds_id.lower()}"
    cli.tables.add(tbl_short)
    db.execute(
        "INSERT OR REPLACE INTO monitor_snapshots"
        "(dataset_id, dataset_name, spark_table, source_utime, source_version, columns_hash, row_count, parquet_dir, synced_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (ds_id, ds_name, f"monitor_db.{tbl_short}", "2026-12-02 06:00:00", "v1", "hash1", row_count, str(pdir), now()),
    )


def test_compute_latest_due_before_daily_and_interval():
    ref_after = datetime(2026, 12, 2, 13, 30, 0, tzinfo=CST)
    # Never synced -> due
    due, slot = compute_latest_due_before("daily_times", ["08:00"], None, ref_after, None)
    assert due is True
    assert slot == "2026-12-02T08:00:00+08:00"

    # Synced yesterday -> missed today's 08:00 -> due
    due, _ = compute_latest_due_before("daily_times", ["08:00"], None, ref_after, "2026-12-01T08:05:00+08:00")
    assert due is True

    # Synced today at 08:01 -> already satisfied -> not due
    due, _ = compute_latest_due_before("daily_times", ["08:00"], None, ref_after, "2026-12-02T08:01:00+08:00")
    assert due is False

    # Before 08:00 today, synced yesterday after 08:00 -> not due
    ref_before = datetime(2026, 12, 2, 7, 30, 0, tzinfo=CST)
    due, slot = compute_latest_due_before("daily_times", ["08:00"], None, ref_before, "2026-12-01T08:02:00+08:00")
    assert due is False
    assert slot == "2026-12-01T08:00:00+08:00"

    # Interval schedule overdue vs fresh
    due, _ = compute_latest_due_before("interval", [], 60, ref_after, "2026-12-02T12:00:00+08:00")
    assert due is True
    due, _ = compute_latest_due_before("interval", [], 60, ref_after, "2026-12-02T13:00:00+08:00")
    assert due is False


def test_rewrite_for_local_spark_preserves_aliases_and_ctes():
    sql = (
        "WITH tmp AS (SELECT * FROM `订单表`) "
        "SELECT tmp.id, sku_dim.name FROM tmp JOIN sku_dim ON tmp.sku = sku_dim.sku"
    )
    rewritten = rewrite_for_local_spark(sql, {"订单表": "ds1", "sku_dim": "ds2"})
    assert rewritten is not None
    assert "monitor_db.`ds_ds1`" in rewritten
    assert "monitor_db.`ds_ds2`" in rewritten
    assert "AS `订单表`" in rewritten
    assert "AS `sku_dim`" in rewritten
    # CTE `tmp` must not be rewritten to monitor_db
    assert "monitor_db.`tmp`" not in rewritten


def test_common_tables_crud_and_settings(client):
    r = client.get("/api/common-tables")
    assert r.status_code == 200
    body = r.json()
    assert body["tables"] == []
    assert body["settings"]["maxLocalRows"] == 500_000

    # Batch create without immediate sync
    r = client.post(
        "/api/common-tables",
        json={"datasetIds": ["ds1", "ds2"], "dailyTimes": ["08:00"], "syncNow": False},
    )
    assert r.status_code == 200
    created = r.json()["created"]
    assert len(created) == 2
    assert created[0]["dailyTimes"] == ["08:00"]
    assert created[0]["nextRunAt"] is not None

    # Duplicate add skips cleanly
    r = client.post("/api/common-tables", json={"datasetId": "ds1", "syncNow": False})
    assert r.status_code == 200
    assert len(r.json()["created"]) == 0
    assert len(r.json()["skipped"]) == 1

    # Update schedule
    tid = created[0]["id"]
    r = client.put(f"/api/common-tables/{tid}", json={"triggerType": "interval", "intervalMinutes": 30, "enabled": False})
    assert r.status_code == 200
    assert r.json()["enabled"] is False
    assert r.json()["triggerType"] == "interval"
    assert r.json()["intervalMinutes"] == 30

    # Update settings
    r = client.put("/api/common-tables/settings", json={"maxLocalRows": 300_000})
    assert r.status_code == 200
    assert r.json()["maxLocalRows"] == 300_000

    # Delete
    r = client.delete(f"/api/common-tables/{tid}")
    assert r.status_code == 200
    assert len(client.get("/api/common-tables").json()["tables"]) == 1


def test_query_routes_to_local_spark_and_falls_back_on_mixed_or_manual(creds, db, mock, tmp_path):
    fake_cli = FakeSparkCLI()
    app = create_app()
    guan_client = GuanClient(credentials=creds, base_url="https://guan.test")
    app.state.client = guan_client
    app.state.db = db
    app.state.spark = MonitorSparkEngine(guan_client, db, None, spark_dir=tmp_path / "spark", cli=fake_cli)
    _seed_local_snapshot(db, tmp_path, fake_cli, "ds1", "订单表")

    guan_route = mock.post("/api/data-source/execute-sql-query").mock(
        return_value=httpx.Response(
            200,
            json={"columns": [{"name": "c", "fdType": "INT"}], "preview": [[99]]},
        )
    )

    with TestClient(app) as c:
        app.state.spark.query_service = app.state.query
        r = c.post("/api/common-tables", json={"datasetId": "ds1", "syncNow": False})
        assert r.status_code == 200

        # 1. Pure common table query -> Spark Local, ZERO Guandata calls!
        res = c.post("/api/query", json={"sql": "SELECT * FROM 订单表"})
        assert res.status_code == 200
        payload = res.json()
        assert payload["engineUsed"] == "spark_local"
        assert payload["rows"] == [[1, 10, "A"], [2, 20, "B"]]
        assert len(payload["columns"]) == 3  # duplicate 'id' columns preserved
        assert guan_route.call_count == 0
        assert len(fake_cli.arbitrary_calls) == 1
        assert "monitor_db.`ds_ds1`" in fake_cli.arbitrary_calls[0]["sql"]

        # 2. Manual force Guandata -> hits Guandata SQL
        res = c.post("/api/query", json={"sql": "SELECT * FROM 订单表", "engine": "guan_sql"})
        assert res.status_code == 200
        assert res.json()["engineUsed"] == "guan_sql"
        assert res.json()["fallbackReason"] == "manual"
        assert guan_route.call_count == 1

        # 3. Mixed query (ds1 common + ds2 non-common) -> falls back to Guandata SQL
        res = c.post("/api/query", json={"sql": "SELECT * FROM 订单表 a JOIN sku_dim b ON a.id = b.id"})
        assert res.status_code == 200
        assert res.json()["engineUsed"] == "guan_sql"
        assert res.json()["fallbackReason"] == "mixed_tables"
        assert guan_route.call_count == 2

        # 4. Query history records engineUsed
        hist = c.get("/api/history").json()
        assert [h["engineUsed"] for h in hist[:3]] == ["guan_sql", "guan_sql", "spark_local"]


def test_monitor_reuses_common_table_without_guandata_call(creds, db, mock, tmp_path):
    fake_cli = FakeSparkCLI()
    app = create_app()
    guan_client = GuanClient(credentials=creds, base_url="https://guan.test")
    app.state.client = guan_client
    app.state.db = db
    app.state.spark = MonitorSparkEngine(guan_client, db, None, spark_dir=tmp_path / "spark", cli=fake_cli)
    _seed_local_snapshot(db, tmp_path, fake_cli, "ds1", "订单表")

    # Insert a monitored table directly so we don't hit Guandata during setup.
    stamp = now()
    db.execute(
        "INSERT INTO monitor_tables(dataset_id, dataset_name, dir_path, display_type, primary_keys_json, columns_json, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ("ds1", "订单表", "销售", "SQLSERVER", '["id"]', '[{"name":"id","type":"INT","comment":""}]', stamp, stamp),
    )

    ds_detail_route = mock.get("/api/data-source/ds1").mock(
        return_value=httpx.Response(500, json={"error_message": "should not be called"})
    )

    with TestClient(app) as c:
        app.state.spark.query_service = app.state.query
        c.post("/api/common-tables", json={"datasetId": "ds1", "syncNow": False})

        # Non-forced sync via monitor must short-circuit to common_cached with ZERO Guandata calls.
        r = c.post("/api/monitor/tables/1/sync-snapshot?force=false")
        assert r.status_code == 200
        assert r.json()["snapshot"]["action"] == "common_cached"
        assert ds_detail_route.call_count == 0

        # sample_field_values also skips Guandata completely.
        r2 = c.get("/api/monitor/tables/1/sample-values?field=id")
        assert r2.status_code == 200
        assert ds_detail_route.call_count == 0

        # Monitor tables list surfaces isCommonTable=True
        tables = c.get("/api/monitor/tables").json()
        assert tables[0]["isCommonTable"] is True


def test_startup_catchup_only_triggers_due_tables(creds, db, mock, tmp_path):
    fake_cli = FakeSparkCLI()
    stamp = now()
    _seed_local_snapshot(db, tmp_path, fake_cli, "ds1", "订单表")
    _seed_local_snapshot(db, tmp_path, fake_cli, "ds2", "sku_dim")

    # ds1 synced yesterday (overdue for today's 08:00); ds2 synced just now (fresh).
    db.execute(
        "INSERT INTO common_tables(dataset_id, dataset_name, enabled, trigger_type, daily_times_json, last_sync_status, last_sync_at, created_at, updated_at) "
        "VALUES ('ds1', '订单表', 1, 'daily_times', '[\"08:00\"]', 'succeeded', '2025-01-01T08:05:00+08:00', ?, ?)",
        (stamp, stamp),
    )
    db.execute(
        "INSERT INTO common_tables(dataset_id, dataset_name, enabled, trigger_type, daily_times_json, last_sync_status, last_sync_at, created_at, updated_at) "
        "VALUES ('ds2', 'sku_dim', 1, 'daily_times', '[\"08:00\"]', 'succeeded', ?, ?, ?)",
        (stamp, stamp, stamp),
    )

    app = create_app()
    guan_client = GuanClient(credentials=creds, base_url="https://guan.test")
    app.state.client = guan_client
    app.state.db = db
    app.state.spark = MonitorSparkEngine(guan_client, db, None, spark_dir=tmp_path / "spark", cli=fake_cli)

    # Mock ds1 detail with matching utime/version so catch-up completes swiftly as 'reused'.
    mock.get("/api/data-source/ds1").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds1",
                "name": "订单表",
                "utime": "2026-12-02 06:00:00",
                "version": "v1",
                "columns": [{"name": "id", "fdType": "INT"}],
            },
        )
    )

    with TestClient(app) as c:
        overview = c.get("/api/common-tables").json()
        # Only table #1 (ds1) should have been triggered by startup catch-up.
        assert overview["startupCheck"]["triggeredIds"] == [1]
        # Active tasks endpoint should cleanly include common_table_sync logs.
        tasks = c.get("/api/tasks/active").json()
        assert "active" in tasks and "recent" in tasks


def test_local_spark_cli_ensure_running_serializes_concurrent_starts():
    cli = LocalSparkCLI(command="fake-spark-local")
    state = {"listening": False, "start_calls": 0, "health_calls": 0}
    counter_lock = threading.Lock()

    cli.is_listening = lambda: state["listening"]

    def fake_run(args, timeout=None, stage="spark"):
        assert args == ["start"]
        with counter_lock:
            state["start_calls"] += 1
        time.sleep(0.05)
        state["listening"] = True
        return ["Spark Local ready"]

    def fake_sql_lines(sql, timeout=None, stage="query"):
        assert sql == "SELECT 1"
        with counter_lock:
            state["health_calls"] += 1
        return ["1"]

    cli._run = fake_run
    cli.sql_lines = fake_sql_lines

    barrier = threading.Barrier(4)

    def worker():
        barrier.wait()
        cli.ensure_running(auto_start=True)

    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(worker) for _ in range(4)]
        for f in futs:
            f.result()

    assert state["start_calls"] == 1
    assert state["health_calls"] == 1


def test_sync_dataset_updates_dir_path_and_root_directory_boundary(creds, db, mock, tmp_path):
    assert normalize_dir_path([{"dirName": "根目录"}, {"dirName": "商品域"}, {"dirName": "dim"}]) == "商品域 / dim"
    assert normalize_dir_path([{"dirName": "根目录"}]) == ""
    assert normalize_dir_path("根目录/商品域/dim") == "商品域 / dim"

    fake_cli = FakeSparkCLI()
    stamp = now()
    pdir = tmp_path / "parquet_ds1"
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "part-00000.parquet").write_bytes(b"PAR1")
    fake_cli.tables.add("ds_ds1")

    cols = [{"name": "id", "type": "INT", "comment": "", "alias": None, "baseFdType": None, "precision": None, "scale": None}]
    col_hash = columns_fingerprint(cols)
    db.execute(
        "INSERT OR REPLACE INTO datasets(ds_id, name, dir_path, display_type, description, row_count, col_count, utime, synced_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("ds1", "ss_dim_prod_md_test", "测试 / 测试-吴予泽", "DATAFLOW", "", 10, 1, "2026-12-06 06:00:00", stamp),
    )
    db.execute(
        "INSERT INTO common_tables(dataset_id, dataset_name, dir_path, display_type, enabled, trigger_type, daily_times_json, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, 1, 'daily_times', '[\"08:00\"]', ?, ?)",
        ("ds1", "ss_dim_prod_md_test", "测试 / 测试-吴予泽", "DATAFLOW", stamp, stamp),
    )
    db.execute(
        "INSERT OR REPLACE INTO monitor_snapshots"
        "(dataset_id, dataset_name, spark_table, source_utime, source_version, columns_hash, row_count, parquet_dir, synced_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("ds1", "ss_dim_prod_md_test", "monitor_db.ds_ds1", "2026-12-06 06:00:00", "v1", col_hash, 10, str(pdir), stamp),
    )

    guan_client = GuanClient(credentials=creds, base_url="https://guan.test")
    engine = MonitorSparkEngine(guan_client, db, None, spark_dir=tmp_path / "spark", cli=fake_cli)
    svc = CommonTableService(guan_client, db, engine)

    # 1. Dataset moved out of 测试目录 into 商品域 / dim
    mock.get("/api/data-source/ds1").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds1",
                "name": "ss_dim_prod_md_test",
                "displayType": "DATAFLOW",
                "dirPath": [{"dirName": "根目录"}, {"dirName": "商品域"}, {"dirName": "dim"}],
                "utime": "2026-12-06 06:00:00",
                "version": "v1",
                "columns": [{"name": "id", "fdType": "INT"}],
            },
        )
    )
    res1 = asyncio.run(engine.sync_dataset("ds1"))
    assert res1["action"] == "reused"
    assert db.one("SELECT dir_path FROM datasets WHERE ds_id = 'ds1'")["dir_path"] == "商品域 / dim"
    assert db.one("SELECT dir_path FROM common_tables WHERE dataset_id = 'ds1'")["dir_path"] == "商品域 / dim"
    assert svc.list_tables()[0]["dirPath"] == "商品域 / dim"

    # 2. Dataset moved to root directory ("") — must not fall back to stale dir_path
    mock.get("/api/data-source/ds1").mock(
        return_value=httpx.Response(
            200,
            json={
                "dsId": "ds1",
                "name": "ss_dim_prod_md_test",
                "displayType": "DATAFLOW",
                "dirPath": [{"dirName": "根目录"}],
                "utime": "2026-12-06 06:00:00",
                "version": "v1",
                "columns": [{"name": "id", "fdType": "INT"}],
            },
        )
    )
    asyncio.run(engine.sync_dataset("ds1"))
    assert db.one("SELECT dir_path FROM datasets WHERE ds_id = 'ds1'")["dir_path"] == ""
    assert db.one("SELECT dir_path FROM common_tables WHERE dataset_id = 'ds1'")["dir_path"] == ""
    assert svc.list_tables()[0]["dirPath"] == ""
