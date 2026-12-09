"""Tests for Guandata data-writeback anti-zombie protection and on-demand ETL audit history."""
from __future__ import annotations

import asyncio
import json

from backend.app import dingtalk
from backend.app.db import now
from backend.app.guan.client import GuanError
from backend.app.services.perf_audit import fetch_etl_audit_history
from backend.app.services.perf_online import (
    classify_governance_quadrant,
    compute_local_downstream_map,
)
from backend.app.services.perf_writeback import (
    classify_writeback_type,
    load_flow_writeback_map,
    sync_writeback_directory,
)


class FakeWritebackClient:
    """In-memory fake Guandata client serving `/api/directory/DATA_WRITE_BACK` and `/api/audit/*`."""

    def __init__(self, *, fail_writeback: bool = False, fail_audit: bool = False):
        self.fail_writeback = fail_writeback
        self.fail_audit = fail_audit
        self.wb_calls = 0
        self.audit_calls = 0
        self.retention_calls = 0
        self.audit_rows: list[list] = [
            [
                "2026-12-06 10:15:00",
                "保存ETL",
                json.dumps(
                    {"key": "uid_editor", "value": "李四202", "keyMeaning": "userId", "valueMeaning": "userName"},
                    ensure_ascii=False,
                ),
                json.dumps({"key": "flow_wb_1", "value": "etl_orders_out"}, ensure_ascii=False),
                "TRADITIONAL",
            ],
            [
                "2026-12-02 09:30:00",
                "saveEtlDraft",
                json.dumps({"id": "uid_owner", "name": "张三101"}, ensure_ascii=False),
                json.dumps({"id": "flow_wb_1", "name": "etl_orders_out"}, ensure_ascii=False),
                "web",
            ],
        ]

    async def json(self, method: str, path: str, body=None, params=None, timeout=None):
        if path == "/api/directory/DATA_WRITE_BACK":
            self.wb_calls += 1
            if self.fail_writeback:
                raise GuanError("UPSTREAM_FAIL", "模拟回写目录拉取失败")
            dir_id = (params or {}).get("dirId")
            if not dir_id:
                return {
                    "dirId": "root_wb",
                    "dirName": "根目录",
                    "dirType": "DATA_WRITE_BACK",
                    "dirPath": [{"dirId": "root_wb", "dirName": "根目录"}],
                    "count": 2,
                    "contents": [
                        {"dirId": "dir_sub_1", "dirName": "财务回写"},
                        {
                            "drbId": "drb_db_1",
                            "name": "订单回写MySQL",
                            "dsId": "ds_out_1",
                            "writeBackType": "db",
                            "status": "SUCCESS",
                            "uId": "uid_owner",
                            "utime": "2026-12-05T08:00:00+08:00",
                        },
                    ],
                }
            if dir_id == "dir_sub_1":
                return {
                    "dirId": "dir_sub_1",
                    "dirName": "财务回写",
                    "dirType": "DATA_WRITE_BACK",
                    "dirPath": [
                        {"dirId": "root_wb", "dirName": "根目录"},
                        {"dirId": "dir_sub_1", "dirName": "财务回写"},
                    ],
                    "count": 2,
                    "contents": [
                        {
                            "drbId": "drb_fs_1",
                            "name": "日报回写飞书表",
                            "dsId": "ds_out_1",
                            "writeBackType": "feishu_spreadsheet",
                            "status": "SUCCESS",
                            "uId": "uid_editor",
                            "utime": "2026-12-06T09:00:00+08:00",
                        },
                        {
                            "drbId": "drb_bt_1",
                            "name": "看板回写多维表",
                            "dsId": "ds_out_2",
                            "writeBackType": "feishu_bitable",
                            "status": "RUNNING",
                            "uId": "uid_editor",
                            "utime": "2026-12-06T09:10:00+08:00",
                        },
                    ],
                }
            return {"dirId": dir_id, "dirName": "", "dirPath": [], "count": 0, "contents": []}

        if path == "/api/audit/retention-days":
            self.retention_calls += 1
            return {"response": 60}

        if path == "/api/audit/list":
            self.audit_calls += 1
            if self.fail_audit:
                raise GuanError("AUDIT_FAIL", "模拟审计接口失败")
            return {
                "count": len(self.audit_rows),
                "columns": ["eventTime", "description", "userId", "objId", "clientSource"],
                "data": self.audit_rows,
                "earliestDate": "2026-10-08",
            }

        raise AssertionError(f"Unexpected call: {method} {path}")


def test_classify_writeback_type():
    assert classify_writeback_type("db") == ("db", "DB")
    assert classify_writeback_type("feishu_spreadsheet") == ("feishu_spreadsheet", "飞书表格")
    assert classify_writeback_type("feishu_bitable") == ("feishu_bitable", "飞书多维表")
    assert classify_writeback_type("feishu_doc") == ("feishu", "飞书")
    assert classify_writeback_type("") == ("other", "其他")


def test_writeback_sync_cache_and_soft_failure(db):
    stamp = now()
    db.execute(
        "INSERT INTO etl_flows(flow_id, name, dir_path, status, outputs_json, synced_at) VALUES (?, ?, ?, ?, ?, ?)",
        ("flow_wb_1", "etl_orders_out", "数仓 / 订单", "OK", json.dumps([{"dsId": "ds_out_1", "name": "dwb_orders"}]), stamp),
    )
    db.execute(
        "INSERT INTO etl_flows(flow_id, name, dir_path, status, outputs_json, synced_at) VALUES (?, ?, ?, ?, ?, ?)",
        ("flow_wb_2", "etl_bitable_out", "数仓 / 运营", "OK", json.dumps([{"dsId": "ds_out_2", "name": "app_ops"}]), stamp),
    )

    fake = FakeWritebackClient()
    st1 = asyncio.run(sync_writeback_directory(fake, db, force=False))
    assert st1["taskCount"] == 3
    assert st1["dirCount"] == 2
    assert st1["typeCounts"] == {"db": 1, "feishu_spreadsheet": 1, "feishu_bitable": 1}
    assert st1["cached"] is False
    assert fake.wb_calls == 2

    # Second call within 24h TTL hits SQLite cache (0 HTTP calls)
    st2 = asyncio.run(sync_writeback_directory(fake, db, force=False))
    assert st2["cached"] is True
    assert fake.wb_calls == 2

    # Aggregate per-flow writebacks purely from SQLite
    local_ds = compute_local_downstream_map(db)
    wb_map = load_flow_writeback_map(db, local_ds)
    assert wb_map["flow_wb_1"]["count"] == 2
    assert wb_map["flow_wb_1"]["typeCounts"] == {"db": 1, "feishu_spreadsheet": 1}
    assert wb_map["flow_wb_2"]["count"] == 1
    assert wb_map["flow_wb_2"]["typeCounts"] == {"feishu_bitable": 1}

    # Force refresh failure preserves cached tasks and records soft error
    fake.fail_writeback = True
    st3 = asyncio.run(sync_writeback_directory(fake, db, force=True))
    assert st3["taskCount"] == 3
    assert st3["error"] and "模拟回写目录拉取失败" in st3["error"]


def test_governance_quadrant_writeback_prevents_zombie_false_positive():
    # True zero-consumption ETL (ETL=0, cards=0, writebacks=0) -> zombie_confirmed
    gov_zombie = classify_governance_quadrant(
        p90_exec_sec=420,
        total_cpu_sec=5000,
        total_exec_sec=1800,
        runs_per_day=1.0,
        triage_kind="healthy",
        unstable_rate=0.0,
        risk_score=70,
        downstream_etl_count=0,
        downstream_cards=0,
        card_verified=True,
        has_online=True,
        downstream_writebacks=0,
    )
    assert gov_zombie["quadrant"] == "zombie_confirmed"

    # Same ETL but consumed by 1 writeback task -> core_slow (NEVER zombie), cardCheckPending=False
    gov_wb_verified = classify_governance_quadrant(
        p90_exec_sec=420,
        total_cpu_sec=5000,
        total_exec_sec=1800,
        runs_per_day=1.0,
        triage_kind="healthy",
        unstable_rate=0.0,
        risk_score=70,
        downstream_etl_count=0,
        downstream_cards=0,
        card_verified=True,
        has_online=True,
        downstream_writebacks=1,
    )
    assert gov_wb_verified["quadrant"] == "core_slow"
    assert gov_wb_verified["cardCheckPending"] is False
    assert "数据回写" in gov_wb_verified["reason"]

    # Unverified cards + ETL=0 + writeback > 0 -> NOT cardCheckPending
    gov_wb_unverified = classify_governance_quadrant(
        p90_exec_sec=420,
        total_cpu_sec=5000,
        total_exec_sec=1800,
        runs_per_day=1.0,
        triage_kind="healthy",
        unstable_rate=0.0,
        risk_score=70,
        downstream_etl_count=0,
        downstream_cards=None,
        card_verified=False,
        has_online=True,
        downstream_writebacks=2,
    )
    assert gov_wb_unverified["quadrant"] == "core_slow"
    assert gov_wb_unverified["label"] == "核心慢链路"
    assert gov_wb_unverified["cardCheckPending"] is False


def test_audit_history_parse_cache_utime_invalidation_and_dept_enrichment(db):
    stamp = now()
    dept = dingtalk.parse_dept_path("研发中心-数据平台部", "数据平台部", 101)
    db.execute(
        """
        INSERT INTO perf_owner_directory(
            owner_key, guan_uid, guan_name, normalized_name, match_status,
            ding_user_id, ding_name, title, supervisor_name, depts_json,
            candidates_json, manual_override, synced_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?)
        """,
        (
            "uid_editor",
            "uid_editor",
            "李四202",
            "李四",
            "normalized_matched",
            "ding_lisi",
            "李四",
            "高级数仓开发",
            "",
            json.dumps([dept], ensure_ascii=False),
            stamp,
            stamp,
        ),
    )

    fake = FakeWritebackClient()
    res1 = asyncio.run(fetch_etl_audit_history(fake, db, "flow_wb_1", etl_utime="2026-12-06T10:15:00+08:00"))
    assert res1["available"] is True
    assert res1["cached"] is False
    assert res1["retentionDays"] == 60
    assert len(res1["records"]) == 2
    assert res1["latest"]["displayName"] == "李四"
    assert res1["latest"]["primaryDeptPath"] == "研发中心-数据平台部"
    assert res1["latest"]["primaryLeafDept"] == "数据平台部"
    assert res1["latest"]["actionLabel"] == "保存 ETL"
    assert fake.audit_calls == 1

    # Same utime within 1h -> SQLite cache hit (0 audit HTTP calls)
    res2 = asyncio.run(fetch_etl_audit_history(fake, db, "flow_wb_1", etl_utime="2026-12-06T10:15:00+08:00"))
    assert res2["cached"] is True
    assert fake.audit_calls == 1

    # Changed ETL utime -> automatic cache invalidation & re-fetch
    res3 = asyncio.run(fetch_etl_audit_history(fake, db, "flow_wb_1", etl_utime="2026-12-07T08:00:00+08:00"))
    assert res3["cached"] is False
    assert fake.audit_calls == 2

    # Error on force refresh gracefully degrades to cached records with warning
    fake.fail_audit = True
    res4 = asyncio.run(
        fetch_etl_audit_history(fake, db, "flow_wb_1", etl_utime="2026-12-07T08:00:00+08:00", force_refresh=True)
    )
    assert res4["available"] is True
    assert res4["cached"] is True
    assert res4["latest"]["displayName"] == "李四"
    assert res4.get("warning") and "模拟审计接口失败" in res4["warning"]


def test_api_writeback_sync_rankings_and_audit_routes(client, db, monkeypatch):
    stamp = now()
    db.execute(
        "INSERT INTO etl_flows(flow_id, name, dir_path, status, outputs_json, synced_at) VALUES (?, ?, ?, ?, ?, ?)",
        ("flow_wb_1", "etl_orders_out", "数仓 / 订单", "OK", json.dumps([{"dsId": "ds_out_1", "name": "dwb_orders"}]), stamp),
    )
    db.execute(
        """
        INSERT INTO perf_etl_catalog(
            flow_id, name, dir_path, version, utime, status, trigger_type,
            outputs_json, etl_json, summary_json, sync_status, synced_at
        ) VALUES (?, ?, ?, 3, ?, 'OK', 'CRON', ?, ?, ?, 'ok', ?)
        """,
        (
            "flow_wb_1",
            "etl_orders_out",
            "数仓 / 订单",
            "2026-12-06T10:15:00+08:00",
            json.dumps([{"dsId": "ds_out_1", "name": "dwb_orders"}]),
            json.dumps({"actions": []}),
            json.dumps({"nodeCount": 2, "outputs": [{"dsId": "ds_out_1", "name": "dwb_orders"}], "nodes": []}),
            stamp,
        ),
    )
    # Seed a cached leaderboard entry with heavy cost and 0 downstream ETLs + 0 cards
    lb_payload = {
        "available": True,
        "error": None,
        "days": 7,
        "totalTasks": 10,
        "etlCount": 1,
        "fetchedAt": stamp,
        "triageCounts": {"healthy": 1},
        "hourlyProfile": [],
        "peakSummary": None,
        "items": [
            {
                "objectId": "flow_wb_1",
                "objectName": "etl_orders_out",
                "runCount": 7,
                "runsPerDay": 1.0,
                "successCount": 7,
                "failedCount": 0,
                "canceledCount": 0,
                "unstableRate": 0.0,
                "latestStatus": "FINISHED",
                "latestSubmitTime": stamp,
                "latestExecSec": 450.0,
                "avgExecSec": 420.0,
                "p50ExecSec": 410.0,
                "p90ExecSec": 450.0,
                "maxExecSec": 480.0,
                "volatilityRatio": 1.1,
                "avgDurationSec": 430.0,
                "avgQueueSec": 10.0,
                "p90QueueSec": 15.0,
                "avgQueueRatio": 0.02,
                "avgCpuTimeSec": 1200.0,
                "p90CpuTimeSec": 1300.0,
                "totalExecSec": 2940.0,
                "totalCpuTimeSec": 8400.0,
                "avgParallelism": 2.9,
                "daytimePeakRatio": 0.0,
                "peakHourHitRatio": 0.0,
                "execTrend": [410, 420, 450],
                "recentRuns": [],
                "triage": {"kind": "healthy", "label": "平稳", "tone": "ok", "detail": ""},
            }
        ],
    }
    db.execute(
        "INSERT OR REPLACE INTO perf_online_cache(scope_key, days, payload_json, fetched_at) VALUES (?, ?, ?, ?)",
        ("leaderboard:7", 7, json.dumps(lb_payload, ensure_ascii=False), stamp),
    )
    db.execute(
        """
        INSERT OR REPLACE INTO perf_downstream_cache(
            flow_id, output_ds_ids_json, downstream_etls, downstream_datasets,
            downstream_pages, downstream_cards, source, fetched_at
        ) VALUES (?, ?, 0, 0, 0, 0, 'atlas', ?)
        """,
        ("flow_wb_1", json.dumps(["ds_out_1"]), stamp),
    )

    fake = FakeWritebackClient()
    monkeypatch.setattr(client.app.state.perf, "client", fake)
    monkeypatch.setattr(client.app.state.perf.owner_sync_job, "maybe_start_auto_sync", lambda: False)

    # 1. Manual writeback sync endpoint
    r_sync = client.post("/api/perf/writeback/sync")
    assert r_sync.status_code == 200
    assert r_sync.json()["taskCount"] == 3

    # 2. Rankings reflects writeback counts & protects flow_wb_1 from zombie_confirmed
    r_rank = client.get("/api/perf/rankings?days=7")
    assert r_rank.status_code == 200
    body = r_rank.json()
    assert body["counts"]["withWriteback"] == 1
    assert body["counts"]["zombie_confirmed"] == 0
    item = body["items"][0]
    assert item["downstreamWritebacks"] == 2
    assert item["writebackTypes"] == {"db": 1, "feishu_spreadsheet": 1}
    assert item["governance"]["quadrant"] == "core_slow"
    assert item["governance"]["cardCheckPending"] is False

    # 3. Single ETL detail includes writeback info in downstream
    r_det = client.get("/api/perf/etls/flow_wb_1")
    assert r_det.status_code == 200
    ds = r_det.json()["downstream"]
    assert ds["downstreamWritebacks"] == 2
    assert len(ds["writebackTasks"]) == 2

    # 4. Auto downstream card batch skips flow_wb_1 since it already has writebacks
    r_batch = client.post("/api/perf/downstream/batch", json={"days": 7, "limit": 10})
    assert r_batch.status_code == 200
    assert r_batch.json().get("skippedAllCached") is True

    # 5. Audit history route returns parsed recent saves
    r_aud = client.get("/api/perf/etls/flow_wb_1/audit-history")
    assert r_aud.status_code == 200
    aud = r_aud.json()
    assert aud["available"] is True
    assert aud["latest"]["userName"] == "李四202"
    assert len(aud["records"]) == 2
