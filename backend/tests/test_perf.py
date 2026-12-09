"""Tests for the ETL Performance Analysis module: compiler, plan parser, diagnostics, Spark UI client, and APIs."""
from __future__ import annotations

import json
import time

import httpx
import pytest
import respx

from backend.app.db import now
from backend.app.services.perf_compiler import (
    compile_etl_for_perf,
    diagnose_etl,
    estimate_step_cost,
    extract_marked_sections,
    parse_explain_extended,
    parse_explain_formatted,
    summarize_etl,
)
from backend.app.services.spark_ui import SparkUIClient

SAMPLE_ETL = {
    "dataFlowId": "flow_perf_1",
    "name": "订单宽表加工",
    "version": 3,
    "utime": "2026-12-01T08:00:00+08:00",
    "status": "SUCCESS",
    "triggerType": "CRON",
    "actions": [
        {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds1"},
        {
            "id": "i2",
            "type": "INPUT_DATASET",
            "inputDsId": "ds2",
            "relativeFieldAlias": {"c1": "sku_id", "c2": "sku_name"},
        },
        {
            "id": "flt",
            "type": "FILTER_ROWS",
            "name": "筛选有效订单",
            "sources": ["i1"],
            "combineType": "AND",
            "conditions": [
                {"name": "status", "fdType": "STRING", "filterType": "NE", "filterValue": [{"v": "取消", "type": "VALUE"}]}
            ],
        },
        {
            "id": "sql1",
            "type": "SQL_SCRIPT",
            "name": "关联商品维表",
            "sources": ["flt", "i2"],
            "enableInputAlias": True,
            "aliases": {"i2": "dim"},
            "sql": "SELECT a.*, dim.sku_name FROM input1 a LEFT JOIN dim ON a.sku_id = dim.sku_id ORDER BY a.order_id",
            "schema": [{"name": "order_id"}, {"name": "sku_id"}, {"name": "sku_name"}],
        },
        {
            "id": "grp",
            "type": "GROUP_BY",
            "name": "按品汇总",
            "sources": ["sql1"],
            "zoneData": {
                "row": [{"name": "sku_name"}],
                "metric": [{"name": "order_id", "aggrType": "COUNT_DISTINCT", "alias": "订单数"}],
            },
        },
        {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["sql1"], "dataSource": {"dsId": "out1", "name": "dwm_order_wide"}},
        {"id": "o2", "type": "OUTPUT_DATASET", "sources": ["grp"], "dataSource": {"dsId": "out2", "name": "ads_sku_summary"}},
    ],
}

FIELDS = {
    "ds1": [{"fdId": "a1", "name": "order_id"}, {"fdId": "a2", "name": "sku_id"}, {"fdId": "a3", "name": "status"}],
    "ds2": [{"fdId": "c1", "name": "sku_id"}, {"fdId": "c2", "name": "sku_name_v2"}],
}
META = {"ds1": {"name": "订单表"}, "ds2": {"name": "sku_dim"}}


def test_summarize_and_compile_dual_modes():
    summary = summarize_etl(SAMPLE_ETL, {"ds1": "订单表", "ds2": "sku_dim"})
    assert summary["nodeCount"] == 7
    assert summary["sqlNodeCount"] == 1
    assert summary["aggNodeCount"] == 1
    assert summary["branchNodeCount"] == 1  # sql1 feeds o1 and grp
    assert summary["inputIds"] == ["ds1", "ds2"]
    assert len(summary["outputs"]) == 2

    compiled = compile_etl_for_perf(
        SAMPLE_ETL,
        FIELDS,
        META,
        {"ds1": "订单表", "ds2": "sku_dim"},
        input_table_map={"ds1": "perf_explain_db.`ds_ds1`", "ds2": "perf_explain_db.`ds_ds2`"},
        step_table_prefix="perf_work_db.__run_1",
    )
    # Chain views use TEMP VIEW references; step SQL uses isolated work tables.
    assert len(compiled["chainViews"]) == 3  # flt, sql1, grp
    assert len(compiled["chainOutputs"]) == 2
    sql_step = next(s for s in compiled["steps"] if s["id"] == "sql1")
    assert "__perf_v_001" in sql_step["chainSql"]
    assert "perf_work_db.__run_1_n001" in sql_step["stepSql"]
    # Renamed column mapping on ds2 is preserved with physical Spark table
    assert "sku_name_v2 AS sku_name" in sql_step["chainSql"]
    assert "perf_explain_db.`ds_ds2`" in sql_step["chainSql"]


def test_compile_distinct_window_count_for_local_spark():
    original_sql = """SELECT
        CONCAT(COUNT(DISTINCT `size_id`) OVER (PARTITION BY `product_name`), '码') AS size_cnt,
        'COUNT(DISTINCT size_id) OVER ()' AS label
    FROM input1"""
    etl = {"actions": [
        {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds1"},
        {"id": "s1", "type": "SQL_SCRIPT", "sources": ["i1"], "sql": original_sql},
        {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"]},
    ]}
    compiled = compile_etl_for_perf(
        etl, {}, {}, {},
        input_table_map={"ds1": "source_table"},
        step_table_prefix="perf_work_db.__run_1",
    )

    step = compiled["steps"][1]
    assert step["sql"] == original_sql
    for sql in (compiled["chainViews"][0]["sql"], step["stepSql"]):
        assert "CAST(size(collect_set( `size_id`) OVER (PARTITION BY `product_name`)) AS BIGINT)" in sql
        assert "'COUNT(DISTINCT size_id) OVER ()' AS label" in sql
        assert "FROM source_table input1" in sql


def test_parse_explain_and_diagnostics():
    vertical_stdout = """
___DV_MARK_CHAIN_FMT___  ___DV_MARK_CHAIN_FMT___

plan  == Physical Plan ==
AdaptiveSparkPlan (5)
+- Window (4)
   +- Sort (3)
      +- BroadcastNestedLoopJoin LeftOuter BuildRight (2)
         :- Scan parquet spark_catalog.perf_explain_db.__in1 (1)
         +- Scan parquet spark_catalog.perf_explain_db.__in2 (6)


(1) Scan parquet spark_catalog.perf_explain_db.__in1
Output [2]: [id#1L, k#2]
PushedFilters: []

(2) BroadcastNestedLoopJoin
Join type: LeftOuter
Join condition: (k#2 > k2#3)

(3) Sort
Input [2]: [id#1L, k#2]

(4) Window
Arguments: [row_number() windowspecdefinition(id#1L ASC) AS rn#9], [], [id#1L ASC]

(5) AdaptiveSparkPlan
Arguments: isFinalPlan=false

___DV_MARK_CHAIN_EXT___  ___DV_MARK_CHAIN_EXT___

plan  == Parsed Logical Plan ==
'Project [*]

== Analyzed Logical Plan ==
Join LeftOuter, (cast(id#1L as string) = sku_id#4)

== Optimized Logical Plan ==
Filter (substr(dt#5, 1, 7) = 2026-11)

== Physical Plan ==
AdaptiveSparkPlan isFinalPlan=false
"""
    secs = extract_marked_sections(vertical_stdout)
    fmt = parse_explain_formatted(secs["CHAIN_FMT"])
    ext = parse_explain_extended(secs["CHAIN_EXT"])

    assert fmt["operatorCounts"]["BroadcastNestedLoopJoin"] == 1
    assert fmt["operatorCounts"]["Window"] == 1
    assert fmt["operatorCounts"]["Scan"] == 2
    assert len(fmt["pushedFilters"]) == 2
    assert fmt["planError"] is None
    assert fmt["windowWithoutPartition"] is True
    assert "cast(id#1L as string)" in ext["analyzed"]
    assert "substr(dt#5" in ext["optimized"]

    weight, heavy_ops = estimate_step_cost(fmt, "SQL_SCRIPT")
    assert weight >= 140.0
    assert any("BroadcastNestedLoopJoin" in op for op in heavy_ops)

    steps = [
        {
            "id": "i1",
            "seq": 1,
            "type": "INPUT_DATASET",
            "name": "订单表",
            "inputDsId": "ds1",
            "sources": [],
            "consumerIds": ["s1"],
            "isBranch": False,
            "columnCount": 5,
        },
        {
            "id": "s1",
            "seq": 2,
            "type": "SQL_SCRIPT",
            "name": "关联并排序",
            "sources": [{"id": "i1", "name": "订单表", "alias": "input1"}],
            "consumerIds": ["o1"],
            "isBranch": True,
            "columnCount": 65,
            "sql": "SELECT * FROM input1 WHERE substr(dt, 1, 7) = '2026-11' ORDER BY id",
            "sharePct": 85.0,
            "durationMs": 4200,
            "inputRows": 10000,
            "outputRows": 64000,
            "rowRatio": 6.4,
            "maxSkewRatio": 9.5,
            "maxTaskDurationMs": 2800,
            "diskBytesSpilled": 102400,
            "memoryBytesSpilled": 0,
            "plan": fmt,
            "extendedPlan": ext,
        },
    ]
    diags, counts, score, headline = diagnose_etl(
        mode="profile",
        steps=steps,
        chain_plan={"formatted": fmt, "extended": ext},
        etl_summary={"repeatedInputIds": ["ds1"]},
        input_sources=[{"datasetId": "ds1", "datasetName": "订单表", "guanRowCount": 10000, "sourceType": "monitor_full"}],
    )
    codes = {d["code"] for d in diags}
    assert "NESTED_LOOP_OR_CARTESIAN" in codes
    assert "GLOBAL_WINDOW_NO_PARTITION" in codes
    assert "IMPLICIT_TYPE_CAST" in codes
    assert "INTERMEDIATE_ORDER_BY" in codes
    assert "FUNC_WRAPPED_FILTER" in codes
    assert "ROW_EXPANSION_FANOUT" in codes
    assert "DATA_SKEW_DETECTED" in codes
    assert "MEMORY_DISK_SPILL" in codes
    assert "REPEATED_INPUT_SCAN" in codes
    assert counts["high"] >= 4
    assert score < 30
    assert "关联并排序" in headline
    assert "6.4x" in headline


@pytest.mark.asyncio
async def test_spark_ui_client_captures_metrics_and_degrades():
    with respx.mock(base_url="http://127.0.0.1:4040") as m:
        m.get("/api/v1/applications").respond(
            json=[{"id": "local-123", "name": "Spark Local", "attempts": [{"appSparkVersion": "4.3.0"}]}]
        )
        m.get("/api/v1/applications/local-123/sql").respond(
            json=[
                {
                    "id": 10,
                    "status": "COMPLETED",
                    "description": "SELECT /* dv_perf:7:step_2 */ COUNT(*) FROM t",
                    "duration": 640,
                    "submissionTime": "2026-12-04T03:00:00.000GMT",
                    "successJobIds": [3],
                    "runningJobIds": [],
                    "failedJobIds": [],
                    "planDescription": "== Physical Plan ==\nHashAggregate (1)\n",
                    "nodes": [{"nodeId": 1, "nodeName": "HashAggregate", "metrics": [{"name": "number of output rows", "value": "500"}], "desc": "agg"}],
                    "edges": [],
                }
            ]
        )
        m.get("/api/v1/applications/local-123/jobs").respond(
            json=[{"jobId": 3, "stageIds": [5]}]
        )
        m.get("/api/v1/applications/local-123/stages").respond(
            json=[
                {
                    "stageId": 5,
                    "attemptId": 0,
                    "status": "COMPLETE",
                    "name": "count",
                    "numTasks": 4,
                    "numCompleteTasks": 4,
                    "numFailedTasks": 0,
                    "firstTaskLaunchedTime": "2026-12-04T03:00:00.100GMT",
                    "completionTime": "2026-12-04T03:00:00.700GMT",
                    "executorRunTime": 1100,
                    "shuffleReadBytes": 4096,
                    "shuffleWriteBytes": 8192,
                    "memoryBytesSpilled": 0,
                    "diskBytesSpilled": 1024,
                }
            ]
        )
        m.get("/api/v1/applications/local-123/stages/5/0/taskSummary").respond(
            json={
                "quantiles": [0.0, 0.25, 0.5, 0.75, 1.0],
                "duration": [50.0, 80.0, 100.0, 140.0, 600.0],
                "shuffleReadMetrics": {"readBytes": [100, 200, 400, 800, 2000]},
                "shuffleWriteMetrics": {"writeBytes": [0, 0, 0, 0, 0]},
            }
        )

        ui = SparkUIClient("http://127.0.0.1:4040")
        st = await ui.status()
        assert st["available"] is True
        assert st["appId"] == "local-123"
        assert st["sparkVersion"] == "4.3.0"

        cap = await ui.capture_execution(app_id="local-123", after_exec_id=9, marker="dv_perf:7:step_2")
        assert cap["available"] is True
        assert len(cap["executions"]) == 1
        assert len(cap["stages"]) == 1
        assert cap["stages"][0]["skewRatio"] == 6.0
        assert cap["stages"][0]["durationMs"] == 600
        assert cap["summary"]["totalShuffleReadBytes"] == 4096
        assert cap["summary"]["totalDiskSpilledBytes"] == 1024
        assert cap["summary"]["maxSkewRatio"] == 6.0

    # Offline degradation test
    with respx.mock(base_url="http://127.0.0.1:4040") as m:
        m.get("/api/v1/applications").mock(side_effect=httpx.ConnectError("refused"))
        ui_off = SparkUIClient("http://127.0.0.1:4040")
        st_off = await ui_off.status()
        assert st_off["available"] is False


def test_perf_sync_and_explain_api_flow(client, db, mock):
    # Seed one ETL in etl_flows
    db.execute(
        "INSERT INTO etl_flows VALUES (?, ?, ?, ?, ?, ?)",
        ("flow_perf_1", "订单宽表加工", "数据仓库ETL / 核心", "SUCCESS", json.dumps([{"dsId": "out1", "name": "dwm_order_wide"}]), now()),
    )

    mock.get("/api/directory/ETL").respond(json={"contents": [], "count": 0})
    mock.get("http://127.0.0.1:4040/api/v1/applications").respond(
        json=[{"id": "local-test", "name": "Spark Local", "attempts": [{"appSparkVersion": "4.3.0"}]}]
    )
    mock.get("http://127.0.0.1:4040/api/v1/applications/local-test/sql").respond(json=[])
    mock.get("http://127.0.0.1:4040/api/v1/applications/local-test/jobs").respond(json=[])
    mock.get("http://127.0.0.1:4040/api/v1/applications/local-test/stages").respond(json=[])
    mock.get("/api/etl/flow_perf_1/edit").respond(json=SAMPLE_ETL)
    mock.get("/api/data-source/ds1").respond(
        json={
            "dsId": "ds1",
            "name": "订单表",
            "utime": "2026-12-01",
            "columns": [
                {"fdId": "a1", "name": "order_id", "fdType": "BIGINT"},
                {"fdId": "a2", "name": "sku_id", "fdType": "STRING"},
                {"fdId": "a3", "name": "status", "fdType": "STRING"},
            ],
        }
    )
    mock.get("/api/data-source/ds2").respond(
        json={
            "dsId": "ds2",
            "name": "sku_dim",
            "utime": "2026-12-01",
            "columns": [
                {"fdId": "c1", "name": "sku_id", "fdType": "STRING"},
                {"fdId": "c2", "name": "sku_name_v2", "fdType": "STRING"},
            ],
        }
    )
    mock.post("/api/task/guandata/history/details").respond(
        json=[
            {
                "taskId": "t1",
                "objectId": "flow_perf_1",
                "objectName": "订单宽表加工",
                "taskStatus": "FINISHED",
                "submitTime": "2026-12-04T08:00:00+08:00",
                "runningTime": "2026-12-04T08:00:05+08:00",
                "finishedTime": "2026-12-04T08:01:45+08:00",
                "duration": 100.0,
                "cpuTime": 420000,
            }
        ]
    )

    # 1. Start pre-sync and wait for background completion
    resp = client.post("/api/perf/sync", json={"dirPrefix": "数据仓库ETL", "force": False})
    assert resp.status_code == 200
    for _ in range(40):
        st = client.get("/api/perf/sync").json()
        if not st["running"]:
            break
        time.sleep(0.05)
    assert st["synced"] == 1
    assert st["failed"] == 0

    # Second incremental sync should skip already-synced ETL
    client.post("/api/perf/sync", json={"dirPrefix": "数据仓库ETL", "force": False})
    for _ in range(40):
        st2 = client.get("/api/perf/sync").json()
        if not st2["running"]:
            break
        time.sleep(0.05)
    assert st2["skipped"] == 1
    assert st2["synced"] == 0

    # 2. List ETLs & fetch detail
    lst = client.get("/api/perf/etls").json()
    assert lst["counts"]["total"] == 1
    assert lst["counts"]["synced"] == 1
    assert lst["items"][0]["flowId"] == "flow_perf_1"

    detail = client.get("/api/perf/etls/flow_perf_1").json()
    assert detail["summary"]["nodeCount"] == 7
    assert len(detail["inputs"]) == 2
    assert detail["allInputsReady"] is False

    # 3. Online history endpoint
    hist = client.get("/api/perf/etls/flow_perf_1/online-history").json()
    assert hist["available"] is True
    assert hist["matchMode"] == "object_id"
    assert hist["latest"]["durationSec"] == 100.0
    assert hist["latest"]["queueSec"] == 5.0
    assert hist["latest"]["cpuTimeSec"] == 420.0

    # 4. Profile mode rejects when inputs are missing
    bad_prof = client.post("/api/perf/runs", json={"flowId": "flow_perf_1", "mode": "profile"})
    assert bad_prof.status_code == 400
    assert bad_prof.json()["code"] == "INPUTS_NOT_READY"

    # 5. Mock Spark CLI + Spark UI for explain run end-to-end
    fake_cli = client.app.state.spark.cli
    fake_cli.ensure_running = lambda auto_start=True: None
    fake_cli.sql_lines = lambda sql, timeout=None, stage="q": []
    fake_cli.sql_vertical = lambda sql, timeout=None, stage="e": (
        "___DV_MARK_CHAIN_FMT___  ___DV_MARK_CHAIN_FMT___\n\n"
        "plan  == Physical Plan ==\nAdaptiveSparkPlan (2)\n+- SortMergeJoin LeftOuter (1)\n\n(1) SortMergeJoin\n\n"
        "___DV_MARK_CHAIN_EXT___  ___DV_MARK_CHAIN_EXT___\n\n"
        "plan  == Parsed Logical Plan ==\nProject\n== Analyzed Logical Plan ==\nProject\n== Optimized Logical Plan ==\nProject\n== Physical Plan ==\nSortMergeJoin\n"
        "___DV_MARK_SF_3___  ___DV_MARK_SF_3___\nplan  == Physical Plan ==\nFilter (1)\n"
        "___DV_MARK_SF_4___  ___DV_MARK_SF_4___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
    )

    started = client.post("/api/perf/runs", json={"flowId": "flow_perf_1", "mode": "explain"})
    assert started.status_code == 200
    run_id = started.json()["id"]
    for _ in range(50):
        run = client.get(f"/api/perf/runs/{run_id}").json()
        if run["status"] != "running":
            break
        time.sleep(0.05)
    assert run["status"] == "done", run.get("error")
    assert run["mode"] == "explain"
    assert run["onlineStats"]["latest"]["durationSec"] == 100.0
    assert len(run["steps"]) == 7
    compute = [s for s in run["steps"] if s["type"] != "INPUT_DATASET"]
    assert abs(sum(s["sharePct"] for s in compute) - 100.0) <= 0.5
    assert any(d["code"] == "INTERMEDIATE_ORDER_BY" for d in run["diagnostics"])

    # Active tasks endpoint exposes recent finished perf run
    tasks = client.get("/api/tasks/active").json()
    assert any(t["kind"] == "perf_run" for t in tasks["recent"])


def test_perf_sample_prepare_and_profile_api_flow(client, db, mock, tmp_path):
    db.execute(
        "INSERT INTO etl_flows VALUES (?, ?, ?, ?, ?, ?)",
        ("flow_perf_1", "订单宽表加工", "数据仓库ETL / 核心", "SUCCESS", json.dumps([{"dsId": "out1", "name": "dwm_order_wide"}]), now()),
    )
    mock.get("/api/etl/flow_perf_1/edit").respond(json=SAMPLE_ETL)
    mock.get("/api/data-source/ds1").respond(
        json={
            "dsId": "ds1",
            "name": "订单表",
            "utime": "u1",
            "columns": [
                {"fdId": "a1", "name": "order_id", "fdType": "BIGINT"},
                {"fdId": "a2", "name": "sku_id", "fdType": "STRING"},
                {"fdId": "a3", "name": "status", "fdType": "STRING"},
            ],
        }
    )
    mock.get("/api/data-source/ds2").respond(
        json={
            "dsId": "ds2",
            "name": "sku_dim",
            "utime": "u2",
            "columns": [
                {"fdId": "c1", "name": "sku_id", "fdType": "STRING"},
                {"fdId": "c2", "name": "sku_name_v2", "fdType": "STRING"},
            ],
        }
    )
    mock.post("/api/data-source/execute-sql-query").respond(
        json={
            "columns": [{"name": "order_id", "fdType": "BIGINT"}, {"name": "sku_id", "fdType": "STRING"}, {"name": "status", "fdType": "STRING"}],
            "preview": [[1, "S1", "完成"], [2, "S1", "完成"], [3, "S2", "取消"]],
            "isTruncated": False,
        }
    )
    mock.post("/api/task/guandata/history/details").respond(json=[])
    mock.get("http://127.0.0.1:4040/api/v1/applications").respond(
        json=[{"id": "local-prof", "name": "Spark Local", "attempts": [{"appSparkVersion": "4.3.0"}]}]
    )
    sql_poll_calls = {"n": 0}

    def sql_mock_response(_req):
        sql_poll_calls["n"] += 1
        # Call 1: Track A before_exec, Call 2: Track A capture, Call 3: Track B before_exec, Call 4: Track B batch capture
        if sql_poll_calls["n"] in (1, 3):
            return httpx.Response(200, json=[{"id": 19}])
        if sql_poll_calls["n"] == 2:
            return httpx.Response(
                200,
                json=[
                    {
                        "id": 20,
                        "status": "COMPLETED",
                        "description": "SELECT /* dv_perf:1:chain */ COUNT(*) AS _cnt, BIT_XOR(xxhash64(*)) AS _chk FROM ...",
                        "duration": 310,
                        "submissionTime": "2026-12-04T03:10:00.000GMT",
                        "successJobIds": [1],
                        "runningJobIds": [],
                        "failedJobIds": [],
                        "planDescription": "== Physical Plan ==\nSortMergeJoin (1)\n",
                        "nodes": [],
                        "edges": [],
                    }
                ],
            )
        return httpx.Response(
            200,
            json=[
                {
                    "id": 21,
                    "status": "COMPLETED",
                    "description": "CACHE TABLE __perf_s_r1_n002 ... /* dv_perf:1:step_4 */ SELECT ...",
                    "duration": 520,
                    "submissionTime": "2026-12-04T03:10:01.000GMT",
                    "successJobIds": [2],
                    "runningJobIds": [],
                    "failedJobIds": [],
                    "planDescription": "== Physical Plan ==\nSortMergeJoin (1)\n",
                    "nodes": [],
                    "edges": [],
                }
            ],
        )

    mock.get("http://127.0.0.1:4040/api/v1/applications/local-prof/sql").mock(side_effect=sql_mock_response)
    mock.get("http://127.0.0.1:4040/api/v1/applications/local-prof/jobs").respond(
        json=[{"jobId": 1, "stageIds": [2]}, {"jobId": 2, "stageIds": [3]}]
    )
    mock.get("http://127.0.0.1:4040/api/v1/applications/local-prof/stages").respond(
        json=[
            {
                "stageId": 2,
                "attemptId": 0,
                "status": "COMPLETE",
                "name": "chain_join",
                "numTasks": 4,
                "numCompleteTasks": 4,
                "numFailedTasks": 0,
                "executorRunTime": 800,
                "shuffleReadBytes": 16384,
                "shuffleWriteBytes": 32768,
                "memoryBytesSpilled": 0,
                "diskBytesSpilled": 0,
            },
            {
                "stageId": 3,
                "attemptId": 0,
                "status": "COMPLETE",
                "name": "step_join",
                "numTasks": 4,
                "numCompleteTasks": 4,
                "numFailedTasks": 0,
                "executorRunTime": 900,
                "shuffleReadBytes": 8192,
                "shuffleWriteBytes": 16384,
                "memoryBytesSpilled": 0,
                "diskBytesSpilled": 0,
            },
        ]
    )
    mock.get("http://127.0.0.1:4040/api/v1/applications/local-prof/stages/2/0/taskSummary").respond(
        json={"quantiles": [0.0, 0.25, 0.5, 0.75, 1.0], "duration": [20.0, 40.0, 60.0, 90.0, 420.0]}
    )
    mock.get("http://127.0.0.1:4040/api/v1/applications/local-prof/stages/3/0/taskSummary").respond(
        json={"quantiles": [0.0, 0.25, 0.5, 0.75, 1.0], "duration": [10.0, 20.0, 30.0, 40.0, 90.0]}
    )

    client.app.state.perf.perf_dir = tmp_path / "perf_spark"
    fake_cli = client.app.state.spark.cli
    fake_cli.ensure_running = lambda auto_start=True: None
    captured_profile_sqls: list[str] = []
    fake_cli.sql_lines = lambda sql, timeout=None, stage="q": (captured_profile_sqls.append(sql), [])[1]

    def fake_vertical(sql, timeout=None, stage="e"):
        captured_profile_sqls.append(sql)
        return (
            "___DV_MARK_CHAIN_FMT___  ___DV_MARK_CHAIN_FMT___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
            "___DV_MARK_CHAIN_EXT___  ___DV_MARK_CHAIN_EXT___\nplan  == Physical Plan ==\nSortMergeJoin\n"
            "___DV_MARK_CHAIN_CNT___  ___DV_MARK_CHAIN_CNT___\n_cnt  9\n_chk  -123456789\n"
        )

    def fake_vertical_session(sql, timeout=None, stage="profile", *, force=True, on_line=None):
        captured_profile_sqls.append(sql)
        out = (
            "___DV_MARK_SF_3___  ___DV_MARK_SF_3___\nplan  == Physical Plan ==\nFilter (1)\n"
            "___DV_MARK_SE_3___  ___DV_MARK_SE_3___\nplan  == Physical Plan ==\nFilter\n"
            "___DV_MARK_EXEC_3___  ___DV_MARK_EXEC_3___\n"
            "___DV_MARK_CNT_3___  ___DV_MARK_CNT_3___\n_cnt  3\n"
            "___DV_MARK_SF_4___  ___DV_MARK_SF_4___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
            "___DV_MARK_SE_4___  ___DV_MARK_SE_4___\nplan  == Physical Plan ==\nSortMergeJoin\n"
            "___DV_MARK_EXEC_4___  ___DV_MARK_EXEC_4___\n"
            "___DV_MARK_CNT_4___  ___DV_MARK_CNT_4___\n_cnt  9\n"
            "___DV_MARK_SF_5___  ___DV_MARK_SF_5___\nplan  == Physical Plan ==\nHashAggregate (1)\n"
            "___DV_MARK_SE_5___  ___DV_MARK_SE_5___\nplan  == Physical Plan ==\nHashAggregate\n"
            "___DV_MARK_EXEC_5___  ___DV_MARK_EXEC_5___\n"
            "___DV_MARK_CNT_5___  ___DV_MARK_CNT_5___\n_cnt  2\n"
            "___DV_MARK_SF_6___  ___DV_MARK_SF_6___\nplan  == Physical Plan ==\nProject (1)\n"
            "___DV_MARK_SE_6___  ___DV_MARK_SE_6___\nplan  == Physical Plan ==\nProject\n"
            "___DV_MARK_CNT_6___  ___DV_MARK_CNT_6___\n_cnt  9\n_chk  987654\n"
            "___DV_MARK_SF_7___  ___DV_MARK_SF_7___\nplan  == Physical Plan ==\nProject (1)\n"
            "___DV_MARK_SE_7___  ___DV_MARK_SE_7___\nplan  == Physical Plan ==\nProject\n"
            "___DV_MARK_CNT_7___  ___DV_MARK_CNT_7___\n_cnt  2\n_chk  112233\n"
        )
        if on_line:
            for ln in out.splitlines():
                on_line(ln)
        return out

    fake_cli.sql_vertical = fake_vertical
    fake_cli.sql_vertical_session = fake_vertical_session
    # Simulate Parquet file written during sample preparation
    def fake_publish(tbl_short, jsonl_path, parquet_dir, columns, row_count):
        parquet_dir.mkdir(parents=True, exist_ok=True)
        (parquet_dir / "part-0.parquet").write_bytes(b"PAR1")

    client.app.state.perf._publish_sample_parquet = fake_publish

    # Prepare both inputs via sample mode
    r1 = client.post("/api/perf/inputs/ds1/prepare", json={"mode": "sample", "sampleLimit": 1000})
    r2 = client.post("/api/perf/inputs/ds2/prepare", json={"mode": "sample", "sampleLimit": 1000})
    assert r1.status_code == 200 and r1.json()["sourceType"] == "sample"
    assert r2.status_code == 200 and r2.json()["rowCount"] == 3

    detail = client.get("/api/perf/etls/flow_perf_1").json()
    assert detail["allInputsReady"] is True

    started = client.post("/api/perf/runs", json={"flowId": "flow_perf_1", "mode": "profile"})
    assert started.status_code == 200
    run_id = started.json()["id"]
    for _ in range(60):
        run = client.get(f"/api/perf/runs/{run_id}").json()
        if run["status"] != "running":
            break
        time.sleep(0.05)
    assert run["status"] == "done", run.get("error")
    assert run["mode"] == "profile"
    assert run["sparkUi"]["available"] is True
    assert len(run["sparkUi"]["stages"]) == 2
    # Summary defaults to chain scope (no 2x double-counting of chain + step!)
    assert run["sparkUi"]["chainSummary"]["totalShuffleReadBytes"] == 16384
    assert run["sparkUi"]["stepSummary"]["totalShuffleReadBytes"] == 8192
    assert run["sparkUi"]["summary"]["totalShuffleReadBytes"] == 16384
    assert run["chainPlan"]["chainOutputRows"] == 9
    assert run["chainPlan"]["chainDurationMs"] == 310
    assert any(s["outputRows"] == 9 for s in run["steps"] if s["type"] != "INPUT_DATASET")
    assert any(s["shareKind"] == "measured" for s in run["steps"] if s["type"] != "INPUT_DATASET")
    # Zero physical tables / DROP TABLE in Profile mode!
    joined_sql = "\n".join(captured_profile_sqls)
    assert "BIT_XOR(xxhash64(*))" in joined_sql
    assert "CACHE TABLE __perf_s_r" in joined_sql
    assert "OPTIONS ('storageLevel' 'MEMORY_AND_DISK')" in joined_sql
    assert "UNCACHE TABLE IF EXISTS __perf_s_r" in joined_sql
    assert "DROP TABLE" not in joined_sql
    assert "CREATE TABLE" not in joined_sql


def test_window_group_limit_and_silent_plan_error_and_failed_step_diagnosis():
    from backend.app.services.perf_compiler import extract_plan_error

    # 1. WindowGroupLimit is NOT counted as Window; dotted Scan parquet IS parsed
    raw_plan = """
null___DV_MARK_SF___  ___DV_MARK_SF___

nullplan  == Physical Plan ==
AdaptiveSparkPlan (6)
+- Project (5)
   +- Window (4)
      +- WindowGroupLimit (3)
         +- Sort (2)
            +- Scan parquet spark_catalog.perf_explain_db.__exp_r1_in6 (1)


(1) Scan parquet spark_catalog.perf_explain_db.__exp_r1_in6
Output [2]: [id#1, dt#2]
PushedFilters: [IsNotNull(id)]

(4) Window
Arguments: [row_number() windowspecdefinition(id#1, dt#2 DESC) AS rn#3], [id#1], [dt#2 DESC]
"""
    secs = extract_marked_sections(raw_plan)
    fmt = parse_explain_formatted(secs["SF"])
    assert fmt["planError"] is None
    assert fmt["operatorCounts"]["Scan"] == 1
    assert fmt["operatorCounts"]["Window"] == 1
    assert fmt["operatorCounts"]["WindowGroupLimit"] == 1
    assert fmt["pushedFilters"][0]["pushedFilters"] == "[IsNotNull(id)]"

    # 2. Silent planning failure inside EXPLAIN output is extracted cleanly
    err_section = """
___DV_MARK_SF___  ___DV_MARK_SF___

plan  Error occurred during query planning:

plan  [UNRESOLVED_COLUMN.WITHOUT_SUGGESTION] A column with name `x1`.`product_code` cannot be resolved. SQLSTATE: 42703; line 3 pos 3;

plan  'Project ['x1.product_code]

plan  +- OneRowRelation
"""
    err_secs = extract_marked_sections(err_section)
    err_fmt = parse_explain_formatted(err_secs["SF"])
    assert err_fmt["nodes"] == []
    assert err_fmt["planError"] is not None
    assert "UNRESOLVED_COLUMN" in err_fmt["planError"]
    assert extract_plan_error(err_secs["SF"]) == err_fmt["planError"]

    # 3. Failed steps generate STEP_EXECUTION_FAILED, cap score <= 60, and warn in headline
    diags, counts, score, headline = diagnose_etl(
        mode="explain",
        steps=[
            {
                "id": "s1",
                "seq": 2,
                "type": "SQL_SCRIPT",
                "name": "正常步骤",
                "sources": [],
                "consumerIds": ["s2"],
                "isBranch": False,
                "columnCount": 5,
                "sql": "SELECT id FROM t",
                "sharePct": 100.0,
                "plan": fmt,
                "extendedPlan": {},
                "error": None,
            },
            {
                "id": "s2",
                "seq": 3,
                "type": "SQL_SCRIPT",
                "name": "失败步骤",
                "sources": [],
                "consumerIds": [],
                "isBranch": False,
                "columnCount": 5,
                "sql": "SELECT missing_col FROM t",
                "sharePct": 0.0,
                "plan": err_fmt,
                "extendedPlan": {},
                "error": f"Spark 查询规划失败：{err_fmt['planError']}",
            },
        ],
        chain_plan={"formatted": err_fmt, "extended": {}, "error": "Spark 查询规划失败：UNRESOLVED_COLUMN"},
        etl_summary={"repeatedInputIds": []},
        input_sources=[],
    )
    codes = {d["code"] for d in diags}
    assert "STEP_EXECUTION_FAILED" in codes
    assert "CHAIN_PLAN_FAILED" in codes
    assert counts["high"] >= 1
    assert score <= 60
    assert "1/2 个步骤解析/执行失败" in headline
    assert "不完整" in headline


def test_explain_skips_parquet_stub_for_leaf_sql_node(client, db, mock):
    leaf_etl = {
        "dataFlowId": "flow_leaf_1",
        "name": "含叶节点调试SQL",
        "version": 1,
        "utime": "2026-12-04T08:00:00+08:00",
        "status": "SUCCESS",
        "actions": [
            {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds1"},
            {
                "id": "mid",
                "type": "SQL_SCRIPT",
                "name": "中间汇总",
                "sources": ["i1"],
                "sql": "SELECT order_id, 1 AS qty FROM input1",
            },
            {
                "id": "leaf_dbg",
                "type": "SQL_SCRIPT",
                "name": "调试SQL无下游",
                "sources": ["mid"],
                "sql": "SELECT order_id, sum(qty) FROM input1 GROUP BY order_id",
            },
            {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["mid"], "dataSource": {"dsId": "out1", "name": "out_tbl"}},
        ],
    }
    db.execute(
        "INSERT INTO etl_flows VALUES (?, ?, ?, ?, ?, ?)",
        ("flow_leaf_1", "含叶节点调试SQL", "测试目录", "SUCCESS", "[]", now()),
    )
    mock.get("/api/etl/flow_leaf_1/edit").respond(json=leaf_etl)
    mock.get("/api/data-source/ds1").respond(
        json={"dsId": "ds1", "name": "ds1", "utime": "2026-12-04", "columns": [{"fdId": "a1", "name": "order_id", "fdType": "STRING"}]}
    )
    mock.get("http://127.0.0.1:4040/api/v1/applications").respond(json=[])

    captured_vertical: list[str] = []
    fake_cli = client.app.state.spark.cli
    fake_cli.ensure_running = lambda auto_start=True: None
    fake_cli.sql_lines = lambda sql, timeout=None, stage="q": []

    def fake_vertical(sql, timeout=None, stage="e"):
        captured_vertical.append(sql)
        return (
            "___DV_MARK_CHAIN_FMT___  ___DV_MARK_CHAIN_FMT___\nplan  == Physical Plan ==\nProject (1)\n"
            "___DV_MARK_SF_2___  ___DV_MARK_SF_2___\nplan  == Physical Plan ==\nProject (1)\n"
            "___DV_MARK_SF_3___  ___DV_MARK_SF_3___\nplan  == Physical Plan ==\nHashAggregate (1)\n"
            "___DV_MARK_SF_4___  ___DV_MARK_SF_4___\nplan  == Physical Plan ==\nProject (1)\n"
        )

    fake_cli.sql_vertical = fake_vertical
    r = client.post("/api/perf/runs", json={"flowId": "flow_leaf_1", "mode": "explain", "includeOnlineHistory": False})
    assert r.status_code == 200
    run_id = r.json()["id"]
    for _ in range(40):
        run = client.get(f"/api/perf/runs/{run_id}").json()
        if run["status"] != "running":
            break
        time.sleep(0.05)
    assert run["status"] == "done", run.get("error")
    step_batch = next(s for s in captured_vertical if "___DV_MARK_SF_3___" in s)
    # mid (n001) has consumers -> creates stub table; leaf_dbg (n002) has NO consumers -> skips CREATE TABLE
    assert "__exp_r" in step_batch and "_n001 USING PARQUET" in step_batch
    assert "_n002 USING PARQUET" not in step_batch


def test_ast_fragment_detection_and_zero_false_positives():
    from backend.app.services.perf_ast import analyze_sql_ast, extract_probe_candidates, propagate_dag_volumes

    # Reproduces real production killer SQL: LEFT JOIN right-table NULL window + repeated heavy CTE + concat join + DISTINCT+ROW_NUMBER
    killer_sql = """WITH tmp1 AS (
SELECT
  DISTINCT input2.order_code,
  input2.product_code,
  row_number() OVER (PARTITION BY input3.Order_Code, input3.QT_WareSkus ORDER BY input3.Input_Date DESC) AS rn
FROM input2
LEFT JOIN input3
  ON input2.order_code = input3.Order_Code
  AND input3.QT_From = 1
  AND concat(input2.product_code, '_', input2.color_id) = input3.QT_WareSkus
WHERE input2.order_trade_type = '销售单'
)
SELECT product_code, COUNT(*) AS cnt FROM tmp1 GROUP BY product_code
UNION
SELECT product_code, COUNT(*) AS cnt FROM tmp1 GROUP BY product_code"""

    vol_info = {
        "workRows": 73_000_000,
        "upstreamMaxRows": 73_000_000,
        "directSourceVolumes": {
            "input2": {"estimatedRows": 73_000_000, "estimatedBytes": 10**10},
            "input3": {"estimatedRows": 10_500_000, "estimatedBytes": 10**9},
        },
    }
    res = analyze_sql_ast(killer_sql, column_count=20, volume_info=vol_info)
    assert res["parsed"] is True
    by_code = {f["code"]: f for f in res["findings"]}
    assert "LEFT_JOIN_RIGHT_KEY_SKEW" in by_code
    assert by_code["LEFT_JOIN_RIGHT_KEY_SKEW"]["severity"] == "high"
    assert by_code["LEFT_JOIN_RIGHT_KEY_SKEW"]["fragment"]["startLine"] == 5
    assert "REPEATED_HEAVY_CTE" in by_code
    assert by_code["REPEATED_HEAVY_CTE"]["severity"] == "high"
    assert "JOIN_KEY_EXPRESSION" in by_code
    assert "REDUNDANT_DISTINCT_AND_WINDOW" in by_code
    assert "UNION_WITHOUT_ALL" in by_code

    # Zero false positives: CTE followed by SELECT sum(coalesce(...)) must NOT trigger FUNC_WRAPPED_SCAN_FILTER
    fp_sql = """WITH tmp1 AS (
  SELECT input1.product_code, input1.net_sale_qnt, SUM(input1.net_sale_qnt) OVER (PARTITION BY input1.product_code) AS tot
  FROM input1
  WHERE 1 = 1
)
SELECT tmp1.product_code, sum(coalesce(tmp1.net_sale_qnt, 0)) AS s
FROM tmp1
WHERE (cast(tmp1.net_sale_qnt AS DOUBLE) / cast(tmp1.tot AS DOUBLE)) != 0.0
GROUP BY tmp1.product_code"""
    fp_res = analyze_sql_ast(fp_sql, column_count=5, volume_info={"workRows": 1_000_000, "upstreamMaxRows": 1_000_000})
    fp_codes = {f["code"] for f in fp_res["findings"]}
    assert "FUNC_WRAPPED_SCAN_FILTER" not in fp_codes
    assert "WIDE_COLUMN_PASSTHROUGH" not in fp_codes

    # Verify constant filter `input3.QT_From = 1` in ON is NOT extracted as a Join Key probe column
    etl = {
        "actions": [
            {"id": "i2", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
            {"id": "i3", "type": "INPUT_DATASET", "inputDsId": "ds_cs"},
            {"id": "s1", "type": "SQL_SCRIPT", "name": "客诉量", "sources": ["i2", "i3"], "sql": killer_sql},
        ]
    }
    summary = summarize_etl(etl, {"ds_ord": "dwm_orders", "ds_cs": "dwd_complaints"})
    in_meta = {
        "ds_ord": {"datasetName": "dwm_orders", "guanRowCount": 73_000_000, "colCount": 40},
        "ds_cs": {"datasetName": "dwd_complaints", "guanRowCount": 10_500_000, "colCount": 25},
    }
    in_cols = {
        "ds_ord": [{"name": c} for c in ("order_code", "product_code", "color_id", "order_trade_type")],
        "ds_cs": [{"name": c} for c in ("Order_Code", "QT_WareSkus", "QT_From", "Input_Date")],
    }
    vols = propagate_dag_volumes(summary, in_meta)
    probes = extract_probe_candidates(summary, summary["nodes"], vols, in_meta, in_cols)
    cs_join_probe = next(p for p in probes if p["datasetId"] == "ds_cs" and p["probeKind"] == "join_key_health")
    assert "QT_From" not in cs_join_probe["columns"]
    assert "Order_Code" in cs_join_probe["columns"]


def test_scale_weighted_cost_transitive_large_join_and_4d_scoring():
    from backend.app.services.perf_ast import propagate_dag_volumes
    from backend.app.services.perf_compiler import compute_run_diff, diagnose_etl_v2

    # Reproduces dwm_trade_order_details_info_df: 82.9M + 73.7M cleaned in intermediate SQL nodes + 1.2K tiny table
    etl = {
        "actions": [
            {"id": "in_stock", "type": "INPUT_DATASET", "inputDsId": "ds_stock"},
            {"id": "in_ord", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
            {"id": "in_usr", "type": "INPUT_DATASET", "inputDsId": "ds_usr"},
            {"id": "c_stock", "type": "SQL_SCRIPT", "name": "出入库扫描", "sources": ["in_stock"], "sql": "SELECT id FROM input1"},
            {"id": "c_usr", "type": "SQL_SCRIPT", "name": "用户小表聚合", "sources": ["in_usr"], "sql": "SELECT id, MAX(name) FROM input1 GROUP BY id"},
            {
                "id": "merge",
                "type": "SQL_SCRIPT",
                "name": "业务合并",
                "sources": ["in_ord", "c_stock", "c_usr"],
                "sql": "SELECT a.id FROM input1 a LEFT JOIN input2 b ON a.id = b.id LEFT JOIN input3 c ON a.id = c.id",
            },
            {"id": "out", "type": "OUTPUT_DATASET", "sources": ["merge"], "updateMode": "REPLACE", "dataSource": {"dsId": "ds_out", "name": "dwm_out"}},
        ]
    }
    ds_names = {"ds_stock": "dwd_stock", "ds_ord": "dwd_orders", "ds_usr": "dim_user"}
    in_meta = {
        "ds_stock": {"datasetId": "ds_stock", "datasetName": "dwd_stock", "guanRowCount": 82_900_000, "colCount": 30},
        "ds_ord": {"datasetId": "ds_ord", "datasetName": "dwd_orders", "guanRowCount": 73_600_000, "colCount": 90},
        "ds_usr": {"datasetId": "ds_usr", "datasetName": "dim_user", "guanRowCount": 1_262, "colCount": 8},
    }
    summary = summarize_etl(etl, ds_names)
    vols = propagate_dag_volumes(summary, in_meta)
    assert vols["merge"]["hasLargeJoin"] is True
    assert "input3" in vols["merge"]["smallSourceAliases"]

    # 82.9M scan (simple Scan+Project) must strictly outweigh 1.2K agg (SortAggregate+Sort+Exchange)
    w_stock, _ = estimate_step_cost({"operatorCounts": {"Scan": 1, "Filter": 1, "Project": 1}}, "SQL_SCRIPT", volume_info=vols["c_stock"])
    w_usr, _ = estimate_step_cost({"operatorCounts": {"SortAggregate": 2, "Sort": 2, "Exchange": 1, "Scan": 1}}, "SQL_SCRIPT", volume_info=vols["c_usr"])
    assert w_stock > w_usr * 3

    steps = []
    for n in summary["nodes"]:
        steps.append({
            **n,
            "columnCount": vols[n["id"]]["columnCount"],
            "sharePct": 70.0 if n["id"] == "merge" else 10.0,
            "plan": {"operatorCounts": {"SortMergeJoin": 2, "Exchange": 4, "Scan": 3}} if n["id"] == "merge" else {"operatorCounts": {"Scan": 1}},
            "extendedPlan": {},
        })
    diag_res = diagnose_etl_v2(
        mode="explain",
        steps=steps,
        chain_plan={"formatted": {"operatorCounts": {"SortMergeJoin": 2, "Exchange": 4}}},
        etl_summary=summary,
        input_sources=list(in_meta.values()),
        volumes=vols,
    )
    codes = {d["code"] for d in diag_res["diagnostics"]}
    assert "LARGE_TABLES_JOIN" in codes  # Transitive detection through c_stock!
    assert "HEAVY_SHUFFLE" in codes
    assert "FULL_REFRESH_LARGE_ETL" in codes
    assert diag_res["riskScore"] < 85  # No longer falsely rated 96!
    assert set(diag_res["subScores"].keys()) >= {"planStructure", "skewRisk", "shuffleScan", "onlineHealth"}

    # Diff computation against an older v1 report (missing subScores)
    prev = {
        "id": 7,
        "mode": "explain",
        "status": "done",
        "riskScore": 96,
        "riskCounts": {"high": 0, "medium": 0, "info": 2},
        "subScores": {},
        "diagnostics": [{"code": "WIDE_COLUMN_PASSTHROUGH", "severity": "info", "stepId": "c_usr", "stepName": "old", "title": "old"}],
        "steps": [{"plan": {"operatorCounts": {"BroadcastHashJoin": 7, "SortMergeJoin": 0}}}],
        "onlineStats": {},
        "finishedAt": "2026-12-04T10:00:00+08:00",
    }
    diff = compute_run_diff(
        {
            "riskScore": diag_res["riskScore"],
            "riskCounts": diag_res["riskCounts"],
            "subScores": diag_res["subScores"],
            "diagnostics": diag_res["diagnostics"],
            "steps": steps,
            "onlineStats": {},
        },
        prev,
    )
    assert diff is not None
    assert diff["prevRunId"] == 7
    assert diff["versionUpgraded"] is True
    assert diff["operatorDeltas"]["SortMergeJoin"]["delta"] == 2


def test_online_triage_leaderboard_and_probes_and_quick_audit_api(client, db, mock):
    from backend.app.services.perf_online import analyze_online_runs

    # 1. Online triage: pure exec vs queue + parallelism + CANCELED exclusion
    raw_hist = [
        {
            "taskId": "t1",
            "objectId": "flow_md",
            "objectName": "MD分析_汇总指标",
            "taskStatus": "FINISHED",
            "submitTime": "2026-12-04 08:01:22",
            "runningTime": "2026-12-04 08:26:05",
            "finishedTime": "2026-12-04 09:25:32",
            "duration": 5050.0,
            "cpuTime": 8840750,
        },
        {
            "taskId": "t2",
            "objectId": "flow_md",
            "objectName": "MD分析_汇总指标",
            "taskStatus": "CANCELED",
            "submitTime": "2026-12-03 08:02:32",
            "runningTime": "2026-12-03 08:36:00",
            "finishedTime": "2026-12-03 09:36:00",
            "duration": 5608.0,
            "cpuTime": 0,
        },
        {
            "taskId": "t3",
            "objectId": "flow_md",
            "objectName": "MD分析_汇总指标",
            "taskStatus": "FINISHED",
            "submitTime": "2026-12-02 08:00:00",
            "runningTime": "2026-12-02 08:05:00",
            "finishedTime": "2026-12-02 08:55:00",
            "duration": 3300.0,
            "cpuTime": 7200000,
        },
    ]
    analyzed = analyze_online_runs(raw_hist, flow_id="flow_md", flow_name="MD分析_汇总指标", days=7)
    assert analyzed["canceledCount"] == 1
    assert analyzed["successCount"] == 2
    assert 3200 <= analyzed["avgExecSec"] <= 3350  # (3567 + 3000) / 2 = 3283.5s, excluding CANCELED
    assert 2.3 <= analyzed["avgParallelism"] <= 2.6
    assert analyzed["triage"]["kind"] == "timeout_or_unstable"  # 1/3 = 33% unstable

    # Without CANCELED run -> skew_or_serial due to low 2.48 core parallelism on 59.5m exec!
    skew_only = analyze_online_runs([raw_hist[0], raw_hist[2]], flow_id="flow_md", flow_name="MD分析_汇总指标", days=7)
    assert skew_only["triage"]["kind"] == "skew_or_serial"

    # 2. Seed local ETL & datasets for quick audit, leaderboard, and P1 probes APIs
    etl_md = {
        "dataFlowId": "flow_md",
        "name": "MD分析_汇总指标",
        "version": 5,
        "utime": "2026-12-04T08:00:00+08:00",
        "status": "SUCCESS",
        "actions": [
            {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
            {"id": "i2", "type": "INPUT_DATASET", "inputDsId": "ds_cs"},
            {
                "id": "s1",
                "type": "SQL_SCRIPT",
                "name": "客诉量",
                "sources": ["i1", "i2"],
                "sql": (
                    "SELECT input1.order_code, "
                    "row_number() OVER (PARTITION BY input2.Order_Code ORDER BY input2.Input_Date DESC) AS rn "
                    "FROM input1 LEFT JOIN input2 ON input1.order_code = input2.Order_Code"
                ),
            },
            {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_out", "name": "ads_md"}},
        ],
    }
    db.execute("INSERT INTO etl_flows VALUES (?, ?, ?, ?, ?, ?)", ("flow_md", "MD分析_汇总指标", "业务部ETL", "SUCCESS", "[]", now()))
    db.execute(
        "INSERT INTO datasets(ds_id, name, dir_path, display_type, description, row_count, col_count, utime, synced_at) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)",
        ("ds_ord", "订单明细", "DWD", "ETL", 73_000_000, 40, "2026-12-04", now()),
    )
    db.execute(
        "INSERT INTO datasets(ds_id, name, dir_path, display_type, description, row_count, col_count, utime, synced_at) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)",
        ("ds_cs", "客诉明细", "DWD", "ETL", 10_500_000, 20, "2026-12-04", now()),
    )
    db.execute("INSERT INTO dataset_columns VALUES (?, ?, ?, ?)", ("ds_ord", "2026-12-04", json.dumps([{"name": "order_code", "type": "STRING"}]), now()))
    db.execute("INSERT INTO dataset_columns VALUES (?, ?, ?, ?)", ("ds_cs", "2026-12-04", json.dumps([{"name": "Order_Code", "type": "STRING"}, {"name": "Input_Date", "type": "STRING"}]), now()))
    db.execute(
        """
        INSERT INTO perf_etl_catalog(
            flow_id, name, dir_path, version, utime, status, trigger_type,
            cron_json, last_exec_json, node_count, sql_node_count, join_node_count,
            agg_node_count, branch_node_count, input_ids_json, outputs_json,
            etl_json, summary_json, sync_status, sync_error, synced_at
        ) VALUES (?, ?, ?, 5, '2026-12-04', 'SUCCESS', 'CRON', 'null', 'null', 4, 1, 0, 0, 0, ?, '[]', ?, ?, 'ok', NULL, ?)
        """,
        (
            "flow_md",
            "MD分析_汇总指标",
            "业务部ETL",
            json.dumps(["ds_ord", "ds_cs"]),
            json.dumps(etl_md, ensure_ascii=False),
            json.dumps(summarize_etl(etl_md, {"ds_ord": "订单明细", "ds_cs": "客诉明细"}), ensure_ascii=False),
            now(),
        ),
    )

    # 3. Quick audit API (zero Spark!)
    r_qa = client.post("/api/perf/quick-audit", json={"dirPrefix": "业务部ETL"})
    assert r_qa.status_code == 200
    for _ in range(40):
        qa_list = client.get("/api/perf/quick-audit", params={"dirPrefix": "业务部ETL"}).json()
        if not qa_list["status"]["running"]:
            break
        time.sleep(0.05)
    assert len(qa_list["items"]) == 1
    assert qa_list["items"][0]["flowId"] == "flow_md"
    assert qa_list["items"][0]["riskCounts"]["high"] >= 1
    assert qa_list["items"][0]["riskScore"] < 75

    # Verify list_etls surfaces quickScore
    etls_resp = client.get("/api/perf/etls", params={"filter": "high_risk"}).json()
    assert any(it["flowId"] == "flow_md" and it["quickScore"] is not None for it in etls_resp["items"])

    # 4. Slow-ETL Leaderboard API + SQLite cache
    lb_route = mock.post("/api/task/guandata/history/details").respond(json=raw_hist)
    lb1 = client.get("/api/perf/leaderboard", params={"days": 7, "refresh": True}).json()
    assert lb1["available"] is True
    assert lb1["etlCount"] == 1
    assert lb1["items"][0]["flowId"] == "flow_md"
    assert lb1["items"][0]["localScoreKind"] == "quick"
    assert lb1["cached"] is False
    # Second call without refresh hits SQLite cache (no extra HTTP call)
    lb2 = client.get("/api/perf/leaderboard", params={"days": 7, "refresh": False}).json()
    assert lb2["cached"] is True
    assert lb_route.call_count == 1

    # 5. Full EXPLAIN run (verifies autoBroadcastJoinThreshold=-1 toggled for large join!) + P1 online probe execution & rescore
    mock.get("http://127.0.0.1:4040/api/v1/applications").respond(json=[])
    captured_sqls: list[str] = []
    fake_cli = client.app.state.spark.cli
    fake_cli.ensure_running = lambda auto_start=True: None
    fake_cli.sql_lines = lambda sql, timeout=None, stage="q": []

    def fake_vert(sql, timeout=None, stage="e"):
        captured_sqls.append(sql)
        return (
            "___DV_MARK_CHAIN_FMT___  ___DV_MARK_CHAIN_FMT___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
            "___DV_MARK_SF_3___  ___DV_MARK_SF_3___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
            "___DV_MARK_SF_4___  ___DV_MARK_SF_4___\nplan  == Physical Plan ==\nProject (1)\n"
        )

    fake_cli.sql_vertical = fake_vert
    run_start = client.post("/api/perf/runs", json={"flowId": "flow_md", "mode": "explain", "includeOnlineHistory": False}).json()
    rid = run_start["id"]
    for _ in range(40):
        run = client.get(f"/api/perf/runs/{rid}").json()
        if run["status"] != "running":
            break
        time.sleep(0.05)
    assert run["status"] == "done"
    assert any("autoBroadcastJoinThreshold=-1" in s for s in captured_sqls)
    assert len(run["probePlan"]) >= 2

    # Execute P1 probe on ds_cs join key -> returns 80% NULL skew & 5000 max dup -> rescore adds PROBE_KEY_SKEW & PROBE_KEY_FANOUT
    cs_probe = next(p for p in run["probePlan"] if p["datasetId"] == "ds_cs" and p["probeKind"] == "join_key_health")
    probe_route = mock.post("/api/data-source/execute-sql-query").respond(
        json={
            "columns": [
                {"name": "_key_val", "fdType": "STRING"},
                {"name": "_cnt", "fdType": "LONG"},
                {"name": "total_rows", "fdType": "LONG"},
                {"name": "distinct_keys", "fdType": "LONG"},
                {"name": "null_rows", "fdType": "LONG"},
                {"name": "empty_rows", "fdType": "LONG"},
            ],
            "preview": [
                ["<NULL>", 8400000, 10500000, 1200000, 8400000, 0],
                ["ORD_HOT_1", 5000, 10500000, 1200000, 8400000, 0],
            ],
        }
    )
    probed = client.post(f"/api/perf/runs/{rid}/probes", json={"probeIds": [cs_probe["id"]]}).json()
    assert len(probed["probeResults"]) == 1
    assert probed["probeResults"][0]["status"] == "ok"
    assert probed["probeResults"][0]["cached"] is False
    assert probed["probeResults"][0]["metrics"]["nullRatio"] == 0.8
    probed_codes = {d["code"] for d in probed["diagnostics"]}
    assert "PROBE_KEY_SKEW" in probed_codes
    assert "PROBE_KEY_FANOUT" in probed_codes
    assert probed["riskScore"] <= run["riskScore"]

    # Re-running same probe without forceRefresh hits perf_probe_cache (zero extra Guandata HTTP call!)
    probed2 = client.post(f"/api/perf/runs/{rid}/probes", json={"probeIds": [cs_probe["id"]]}).json()
    assert probed2["probeResults"][0]["cached"] is True
    assert probe_route.call_count == 1


def test_concurrent_prepare_input_serializes_metastore_ddl(client, db, mock):
    """Concurrent sample preparations run Parquet conversion in parallel while serializing Metastore DDL."""
    import asyncio
    import threading

    ds_ids = ["ds_conc_1", "ds_conc_2", "ds_conc_3", "ds_conc_4"]
    for ds_id in ds_ids:
        mock.get(f"/api/data-source/{ds_id}").respond(
            json={
                "dsId": ds_id,
                "name": f"并发测试表_{ds_id}",
                "utime": "2026-12-07T18:00:00+08:00",
                "columns": [{"name": "id", "fdType": "STRING"}, {"name": "val", "fdType": "DOUBLE"}],
            }
        )
    mock.post("/api/data-source/execute-sql-query").respond(
        json={
            "columns": [{"name": "id", "fdType": "STRING"}, {"name": "val", "fdType": "DOUBLE"}],
            "preview": [["k1", 1.5], ["k2", 2.5]],
        }
    )

    perf_svc = client.app.state.perf
    cli = client.app.state.spark.cli
    cli.ensure_running = lambda auto_start=True: None

    state_lock = threading.Lock()
    active_ddl = 0
    max_ddl_overlap = 0
    active_convert = 0
    max_convert_overlap = 0

    def fake_sql_lines(sql, timeout=None, stage="query"):
        nonlocal active_ddl, max_ddl_overlap, active_convert, max_convert_overlap
        if stage in ("catalog", "sample_publish", "publish"):
            with state_lock:
                active_ddl += 1
                max_ddl_overlap = max(max_ddl_overlap, active_ddl)
            time.sleep(0.03)
            with state_lock:
                active_ddl -= 1
        elif stage in ("sample_parquet", "parquet_convert"):
            with state_lock:
                active_convert += 1
                max_convert_overlap = max(max_convert_overlap, active_convert)
            time.sleep(0.06)
            with state_lock:
                active_convert -= 1
        return []

    cli.sql_lines = fake_sql_lines

    async def run_all():
        return await asyncio.gather(
            *(perf_svc.prepare_input(ds_id, mode="sample", sample_limit=100) for ds_id in ds_ids)
        )

    results = asyncio.run(run_all())
    assert len(results) == 4
    assert all(r["rowCount"] == 2 and r["action"] == "refreshed" for r in results)
    assert max_ddl_overlap == 1, f"Expected serialized DDL, saw {max_ddl_overlap} overlapping"
    assert max_convert_overlap >= 2, f"Expected parallel Parquet conversion, saw max overlap {max_convert_overlap}"
    snaps = db.all("SELECT dataset_id, row_count FROM perf_sample_snapshots WHERE dataset_id LIKE 'ds_conc_%'")
    assert len(snaps) == 4
    assert all(s["row_count"] == 2 for s in snaps)


def test_inmemory_relation_plan_isolation_and_count_section_extraction():
    from backend.app.services.perf_compiler import extract_count_from_section

    # Real Spark 4.3.0 EXPLAIN FORMATTED with `Scan In-memory table` + nested `InMemoryRelation` (`Final Plan` + `Initial Plan`) + outer sibling branch
    inmem_plan = """== Physical Plan ==
AdaptiveSparkPlan (20)
+- Project (19)
   +- SortMergeJoin Inner (18)
      :- Sort (14)
      :  +- Exchange (13)
      :     +- Scan In-memory table __perf_s_r1_n001 (1) (columnarIn=false, columnarOut=true)
      :           +- InMemoryRelation (2)
      :                 +- AdaptiveSparkPlan (12)
                           +- == Final Plan ==
                              ResultQueryStage (9)
                              +- * HashAggregate (8)
                                 +- ShuffleQueryStage (7), Statistics(sizeInBytes=480.0 B, rowCount=20)
                                    +- Exchange (6)
                                       +- * HashAggregate (5)
                                          +- * Project (4)
                                             +- * Range (3)
                           +- == Initial Plan ==
                              HashAggregate (11)
                              +- Exchange (10)
                                 +- HashAggregate (5)
      +- Sort (17)
         +- Filter (16)
            +- Scan parquet spark_catalog.monitor_db.ds_big (15)


(1) Scan In-memory table __perf_s_r1_n001
Output [2]: [k#1L, cnt#2L]

(15) Scan parquet spark_catalog.monitor_db.ds_big
Output [2]: [k#3L, v#4]
PushedFilters: [IsNotNull(k)]
"""
    parsed = parse_explain_formatted(inmem_plan)
    assert parsed["planError"] is None
    # Upstream HashAggregate / Exchange inside InMemoryRelation MUST NOT be counted into this step!
    assert parsed["operatorCounts"].get("HashAggregate", 0) == 0
    assert parsed["operatorCounts"].get("Exchange", 0) == 1
    assert parsed["operatorCounts"].get("SortMergeJoin", 0) == 1
    # Sibling nodes AFTER InMemoryRelation's `== Initial Plan ==` MUST NOT be swallowed!
    assert parsed["operatorCounts"].get("Scan", 0) == 2
    assert parsed["operatorCounts"].get("Filter", 0) == 1
    assert parsed["operatorCounts"].get("Sort", 0) == 2
    inmem_node = next(n for n in parsed["nodes"] if n["label"] == "Scan In-memory table __perf_s_r1_n001")
    assert inmem_node["planId"] == 1
    assert len(inmem_node["details"]) >= 2

    # EXPLAIN EXTENDED strips nested InMemoryRelation blocks so upstream casts/filters do not leak downstream
    ext_raw = """== Parsed Logical Plan ==
'Project [*]
== Analyzed Logical Plan ==
Join Inner, (k#1 = k#2)
:- Filter isnotnull(k#1)
:  +- InMemoryRelation [k#1, cnt#2], StorageLevel(disk, memory, deserialized, 1 replicas)
:        +- Filter (cast(upstream_id#9 as string) = 123)
:           +- Range (0, 100, step=1)
+- Filter isnotnull(k#2)
   +- Relation ds_big
== Optimized Logical Plan ==
Join Inner, (k#1 = k#2)
:- InMemoryRelation [k#1, cnt#2], StorageLevel(disk, memory, deserialized, 1 replicas)
:     +- Filter (substr(upstream_dt#8, 1, 7) = 2026-11)
+- Filter isnotnull(k#2)
== Physical Plan ==
SortMergeJoin
"""
    ext = parse_explain_extended(ext_raw)
    assert "upstream_id" not in ext["analyzed"]
    assert "upstream_dt" not in ext["optimized"]
    assert "Relation ds_big" in ext["analyzed"]
    assert "Filter isnotnull(k#2)" in ext["optimized"]

    # Multi-column vertical count output extracts `_cnt` (never `_chk` hash!)
    assert extract_count_from_section("_cnt  42\n_chk  -8603113257793113592") == 42
    assert extract_count_from_section("null_cnt  105\n_chk  9999999") == 105
    assert extract_count_from_section("9") == 9

    # Spark 4.3.0 multi-level nested `InMemoryRelation` where inner AQE `== Final Plan ==` dedents left of InMemoryRelation
    dedented_nested_plan = """== Physical Plan ==
AdaptiveSparkPlan (26)
+- BroadcastHashJoin Inner BuildLeft (25)
   :- Filter (23)
   :  +- Scan In-memory table __perf_s_r1_n003 (1) (columnarIn=false, columnarOut=true)
   :        +- InMemoryRelation (2)
   :              +- AdaptiveSparkPlan (22)
   :                 +- == Final Plan ==
   :                    ResultQueryStage (18)
   :                    +- * HashAggregate (17)
   :                       +- TableCacheQueryStage (16)
   :                          +- Scan In-memory table __perf_s_r1_n002 (3) (columnarIn=false, columnarOut=true)
   :                                +- InMemoryRelation (4)
   :                                      +- AdaptiveSparkPlan (15)
   +- == Final Plan ==
      ResultQueryStage (11)
      +- * Project (10)
         +- * BroadcastHashJoin Inner BuildRight (9)
            :- * Range (5)
            +- BroadcastQueryStage (8)
               +- BroadcastExchange (7)
                  +- * Range (6)
   +- == Initial Plan ==
      Project (14)
      +- BroadcastHashJoin Inner BuildRight (13)
   +- Scan parquet spark_catalog.monitor_db.ds_right (24)
"""
    dedented = parse_explain_formatted(dedented_nested_plan)
    assert dedented["operatorCounts"].get("ResultQueryStage", 0) == 0
    assert dedented["operatorCounts"].get("BroadcastQueryStage", 0) == 0
    assert dedented["operatorCounts"].get("HashAggregate", 0) == 0
    assert dedented["operatorCounts"].get("BroadcastHashJoin", 0) == 1
    assert dedented["operatorCounts"].get("Scan", 0) == 2

    # Reused cached table scanned twice (2nd `InMemoryRelation` references lower reused child planId `4 < 14`)
    reused_inmem_plan = """== Physical Plan ==
AdaptiveSparkPlan (24)
+- Union (23)
   :- SortMergeJoin Inner (8)
   :  :- Scan In-memory table __t1 (1) (columnarIn=false, columnarOut=true)
   :  :     +- InMemoryRelation (2)
   :  :           +- * Project (4)
   :  :              +- * Range (3)
   :  +- Scan parquet spark_catalog.monitor_db.ds_a (6)
   +- SortMergeJoin Inner (18)
      :- Scan In-memory table __t1 (13) (columnarIn=false, columnarOut=true)
      :     +- InMemoryRelation (14)
      :           +- * Project (4)
      :              +- * Range (3)
      +- Scan parquet spark_catalog.monitor_db.ds_b (16)
"""
    reused_parsed = parse_explain_formatted(reused_inmem_plan)
    assert reused_parsed["operatorCounts"].get("Scan", 0) == 4
    assert reused_parsed["operatorCounts"].get("SortMergeJoin", 0) == 2
    assert reused_parsed["operatorCounts"].get("Range", 0) == 0
    assert reused_parsed["operatorCounts"].get("Project", 0) == 0

    # CTE inlining for Track B `CACHE TABLE` views avoids Spark 4.3.0 WithCTE hoisting cache miss
    from backend.app.services.perf_compiler import inline_ctes_for_cache

    cte_sql = (
        "WITH tmp1 AS (SELECT id, k FROM t_base), "
        "tmp2 AS (SELECT k, COUNT(*) AS c FROM tmp1 GROUP BY k) "
        "SELECT a.k, a.c FROM tmp2 a"
    )
    inlined = inline_ctes_for_cache(cte_sql)
    assert not inlined.lstrip().upper().startswith("WITH ")
    assert "t_base" in inlined and "GROUP BY k" in inlined
    # Plain SELECT without WITH is untouched
    plain_sql = "SELECT id FROM t_base"
    assert inline_ctes_for_cache(plain_sql) == plain_sql


@pytest.mark.asyncio
async def test_spark_ui_batch_capture_dedups_cache_table_wrappers():
    with respx.mock(base_url="http://127.0.0.1:4040") as m:
        m.get("/api/v1/applications/local-b/sql").respond(
            json=[
                # Spark 4.x emits 3 records for a single `CACHE TABLE ... AS`: 2 zero-job wrappers + 1 real execution with jobs
                {"id": 101, "status": "COMPLETED", "description": "CACHE TABLE t1 AS /* dv_perf:5:step_2 */ SELECT ...", "duration": 410, "successJobIds": [], "runningJobIds": [], "failedJobIds": [], "nodes": [], "edges": []},
                {"id": 102, "status": "COMPLETED", "description": "CACHE TABLE t1 AS /* dv_perf:5:step_2 */ SELECT ...", "duration": 395, "successJobIds": [11], "runningJobIds": [], "failedJobIds": [], "planDescription": "AdaptiveSparkPlan", "nodes": [], "edges": []},
                {"id": 103, "status": "COMPLETED", "description": "CACHE TABLE t1 AS /* dv_perf:5:step_2 */ SELECT ...", "duration": 0, "successJobIds": [], "runningJobIds": [], "failedJobIds": [], "nodes": [], "edges": []},
                # Leaf step with full-column checksum
                {"id": 104, "status": "COMPLETED", "description": "SELECT /* dv_perf:5:step_3 */ COUNT(*), BIT_XOR(xxhash64(*)) FROM ...", "duration": 85, "successJobIds": [12], "runningJobIds": [], "failedJobIds": [], "nodes": [], "edges": []},
            ]
        )
        m.get("/api/v1/applications/local-b/jobs").respond(
            json=[{"jobId": 11, "stageIds": [21]}, {"jobId": 12, "stageIds": [22]}]
        )
        m.get("/api/v1/applications/local-b/stages").respond(
            json=[
                {"stageId": 21, "attemptId": 0, "status": "COMPLETE", "name": "cache_s2", "numTasks": 4, "numCompleteTasks": 4, "numFailedTasks": 0, "executorRunTime": 500, "shuffleReadBytes": 4096, "shuffleWriteBytes": 8192, "memoryBytesSpilled": 0, "diskBytesSpilled": 0},
                {"stageId": 22, "attemptId": 0, "status": "COMPLETE", "name": "out_s3", "numTasks": 2, "numCompleteTasks": 2, "numFailedTasks": 0, "executorRunTime": 100, "shuffleReadBytes": 1024, "shuffleWriteBytes": 0, "memoryBytesSpilled": 0, "diskBytesSpilled": 0},
            ]
        )
        m.get("/api/v1/applications/local-b/stages/21/0/taskSummary").respond(
            json={"quantiles": [0.0, 0.25, 0.5, 0.75, 1.0], "duration": [10.0, 20.0, 40.0, 50.0, 160.0]}
        )
        m.get("/api/v1/applications/local-b/stages/22/0/taskSummary").respond(
            json={"quantiles": [0.0, 0.25, 0.5, 0.75, 1.0], "duration": [10.0, 15.0, 20.0, 25.0, 30.0]}
        )

        ui = SparkUIClient("http://127.0.0.1:4040")
        res = await ui.capture_marked_executions(
            app_id="local-b",
            after_exec_id=100,
            markers=["dv_perf:5:step_2", "dv_perf:5:step_3"],
        )
        # Only ID 102 (with jobs) is kept for step_2 — not triple-counted!
        assert [e["id"] for e in res["dv_perf:5:step_2"]["executions"]] == [102]
        assert res["dv_perf:5:step_2"]["summary"]["totalDurationMs"] == 395
        assert res["dv_perf:5:step_2"]["summary"]["maxSkewRatio"] == 4.0
        assert [e["id"] for e in res["dv_perf:5:step_3"]["executions"]] == [104]
        assert res["dv_perf:5:step_3"]["summary"]["totalShuffleReadBytes"] == 1024


def test_profile_real_scale_broadcast_partial_failure_and_explain_single_drop_db(client, db, mock, tmp_path):
    # Two massive tables (50M + 20M) joined -> profile must set autoBroadcastJoinThreshold=-1 even on small local samples;
    # plus a broken debug leaf SQL node that fails inside `--force=true` session without breaking the healthy output branch.
    etl = {
        "dataFlowId": "flow_scale_prof",
        "name": "双大表实跑与容错测试",
        "version": 1,
        "utime": "2026-12-07T08:00:00+08:00",
        "status": "SUCCESS",
        "actions": [
            {"id": "i1", "type": "INPUT_DATASET", "inputDsId": "ds_big1"},
            {"id": "i2", "type": "INPUT_DATASET", "inputDsId": "ds_big2"},
            {
                "id": "j1",
                "type": "SQL_SCRIPT",
                "name": "双大表关联",
                "sources": ["i1", "i2"],
                "sql": "SELECT a.id, b.v FROM input1 a LEFT JOIN input2 b ON a.id = b.id",
            },
            {
                "id": "bad_leaf",
                "type": "SQL_SCRIPT",
                "name": "损坏调试节点",
                "sources": ["j1"],
                "sql": "SELECT missing_col FROM input1",
            },
            {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["j1"], "dataSource": {"dsId": "out_big", "name": "out_big"}},
        ],
    }
    db.execute("INSERT INTO etl_flows VALUES (?, ?, ?, ?, ?, ?)", ("flow_scale_prof", "双大表实跑与容错测试", "测试", "SUCCESS", "[]", now()))
    db.execute(
        "INSERT INTO datasets(ds_id, name, dir_path, display_type, description, row_count, col_count, utime, synced_at) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)",
        ("ds_big1", "大表1", "DWD", "ETL", 50_000_000, 30, "2026-12-07", now()),
    )
    db.execute(
        "INSERT INTO datasets(ds_id, name, dir_path, display_type, description, row_count, col_count, utime, synced_at) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)",
        ("ds_big2", "大表2", "DWD", "ETL", 20_000_000, 20, "2026-12-07", now()),
    )
    db.execute("INSERT INTO dataset_columns VALUES (?, ?, ?, ?)", ("ds_big1", "2026-12-07", json.dumps([{"name": "id", "type": "STRING"}]), now()))
    db.execute("INSERT INTO dataset_columns VALUES (?, ?, ?, ?)", ("ds_big2", "2026-12-07", json.dumps([{"name": "id", "type": "STRING"}, {"name": "v", "type": "STRING"}]), now()))
    db.execute(
        """
        INSERT INTO perf_etl_catalog(
            flow_id, name, dir_path, version, utime, status, trigger_type,
            cron_json, last_exec_json, node_count, sql_node_count, join_node_count,
            agg_node_count, branch_node_count, input_ids_json, outputs_json,
            etl_json, summary_json, sync_status, sync_error, synced_at
        ) VALUES (?, ?, ?, 1, '2026-12-07', 'SUCCESS', 'CRON', 'null', 'null', 5, 2, 0, 0, 1, ?, '[]', ?, ?, 'ok', NULL, ?)
        """,
        (
            "flow_scale_prof",
            "双大表实跑与容错测试",
            "测试",
            json.dumps(["ds_big1", "ds_big2"]),
            json.dumps(etl, ensure_ascii=False),
            json.dumps(summarize_etl(etl, {"ds_big1": "大表1", "ds_big2": "大表2"}), ensure_ascii=False),
            now(),
        ),
    )
    # Seed local sample snapshots so profile mode is ready
    for ds_id, tbl in (("ds_big1", "perf_sample_db.smp_big1"), ("ds_big2", "perf_sample_db.smp_big2")):
        pdir = tmp_path / ds_id
        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / "part-0.parquet").write_bytes(b"PAR1")
        db.execute(
            """
            INSERT INTO perf_sample_snapshots(
                dataset_id, dataset_name, spark_table, source_utime,
                sample_limit, filter_sql, row_count, parquet_dir, synced_at
            ) VALUES (?, ?, ?, '2026-12-07', 5000, '', 5000, ?, ?)
            """,
            (ds_id, ds_id, tbl, str(pdir), now()),
        )

    mock.get("http://127.0.0.1:4040/api/v1/applications").respond(json=[])

    fake_cli = client.app.state.spark.cli
    fake_cli.ensure_running = lambda auto_start=True: None

    # 1. Verify EXPLAIN mode uses isolated perf_explain_r<id> DB with zero preemptive DROP TABLE & single DROP DATABASE CASCADE
    explain_lines_sqls: list[str] = []
    explain_vert_sqls: list[str] = []
    fake_cli.sql_lines = lambda sql, timeout=None, stage="q": (explain_lines_sqls.append(sql), [])[1]
    fake_cli.sql_vertical = lambda sql, timeout=None, stage="e": (
        explain_vert_sqls.append(sql),
        "___DV_MARK_CHAIN_FMT___  ___DV_MARK_CHAIN_FMT___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
        "___DV_MARK_SF_3___  ___DV_MARK_SF_3___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
        "___DV_MARK_SF_4___  ___DV_MARK_SF_4___\nplan  == Physical Plan ==\nProject (1)\n"
        "___DV_MARK_SF_5___  ___DV_MARK_SF_5___\nplan  == Physical Plan ==\nProject (1)\n",
    )[1]

    r_exp = client.post("/api/perf/runs", json={"flowId": "flow_scale_prof", "mode": "explain", "includeOnlineHistory": False})
    assert r_exp.status_code == 200
    exp_id = r_exp.json()["id"]
    for _ in range(40):
        exp_run = client.get(f"/api/perf/runs/{exp_id}").json()
        if exp_run["status"] != "running":
            break
        time.sleep(0.05)
    assert exp_run["status"] == "done"
    all_explain_sql = "\n".join(explain_lines_sqls + explain_vert_sqls)
    assert "DROP TABLE IF EXISTS" not in all_explain_sql
    assert f"DROP DATABASE IF EXISTS `perf_explain_r{exp_id}` CASCADE" in all_explain_sql

    # 2. Verify Profile mode aligns autoBroadcastJoinThreshold=-1, isolates failing leaf node, and runs zero DROP/CREATE TABLE
    prof_chain_sqls: list[str] = []
    prof_session_sqls: list[str] = []
    prof_lines_sqls: list[str] = []
    fake_cli.sql_lines = lambda sql, timeout=None, stage="q": (prof_lines_sqls.append(sql), [])[1]
    fake_cli.sql_vertical = lambda sql, timeout=None, stage="e": (
        prof_chain_sqls.append(sql),
        "___DV_MARK_CHAIN_FMT___  ___DV_MARK_CHAIN_FMT___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
        "___DV_MARK_CHAIN_CNT___  ___DV_MARK_CHAIN_CNT___\n_cnt  5000\n_chk  778899\n",
    )[1]

    def fake_session_partial_err(sql, timeout=None, stage="profile", *, force=True, on_line=None):
        prof_session_sqls.append(sql)
        out = (
            "___DV_MARK_SF_3___  ___DV_MARK_SF_3___\nplan  == Physical Plan ==\nSortMergeJoin (1)\n"
            "___DV_MARK_EXEC_3___  ___DV_MARK_EXEC_3___\n"
            "___DV_MARK_CNT_3___  ___DV_MARK_CNT_3___\n_cnt  5000\n"
            "___DV_MARK_SF_4___  ___DV_MARK_SF_4___\nplan  Error occurred during query planning:\n[UNRESOLVED_COLUMN] missing_col\n"
            "___DV_MARK_CNT_4___  ___DV_MARK_CNT_4___\nError: org.apache.hive.service.cli.HiveSQLException: [UNRESOLVED_COLUMN] missing_col\n"
            "___DV_MARK_SF_5___  ___DV_MARK_SF_5___\nplan  == Physical Plan ==\nProject (1)\n"
            "___DV_MARK_CNT_5___  ___DV_MARK_CNT_5___\n_cnt  5000\n_chk  123456\n"
        )
        if on_line:
            for ln in out.splitlines():
                on_line(ln)
        return out

    fake_cli.sql_vertical_session = fake_session_partial_err

    r_prof = client.post("/api/perf/runs", json={"flowId": "flow_scale_prof", "mode": "profile", "includeOnlineHistory": False})
    assert r_prof.status_code == 200
    prof_id = r_prof.json()["id"]
    for _ in range(40):
        prof_run = client.get(f"/api/perf/runs/{prof_id}").json()
        if prof_run["status"] != "running":
            break
        time.sleep(0.05)
    assert prof_run["status"] == "done"
    assert prof_run["chainPlan"]["scaleAdjusted"] is True
    assert any("autoBroadcastJoinThreshold=-1" in s for s in prof_chain_sqls)
    assert any("autoBroadcastJoinThreshold=-1" in s for s in prof_session_sqls)
    assert prof_lines_sqls == []  # No CREATE DATABASE / DROP TABLE calls at all!
    by_id = {s["id"]: s for s in prof_run["steps"]}
    assert by_id["j1"]["scaleAdjusted"] is True
    assert by_id["j1"]["outputRows"] == 5000
    assert by_id["j1"]["error"] is None
    assert by_id["bad_leaf"]["error"] is not None and "UNRESOLVED_COLUMN" in by_id["bad_leaf"]["error"]
    assert by_id["o1"]["outputRows"] == 5000
    assert by_id["o1"]["error"] is None






def test_p90_total_cpu_hourly_peak_and_error_fingerprints():
    from backend.app.services.perf_online import (
        analyze_online_runs,
        build_hourly_profile,
        classify_online_triage,
        match_job_engine_error,
        percentile,
    )

    assert percentile([10, 20, 30, 40, 100], 0.5) == 30.0
    assert percentile([10, 20, 30, 40, 100], 0.9) == 76.0

    # Job-Engine error fingerprint coverage
    assert match_job_engine_error("Job Cancelled due to numRows limit (5000000000)")["code"] == "NUM_ROWS_LIMIT"
    assert match_job_engine_error("Job Cancelled due to numRows limit")["probeAction"] is True
    assert match_job_engine_error("Job Cancelled due to shuffle bytes limit: 210GB")["code"] == "SHUFFLE_BYTES_LIMIT"
    assert match_job_engine_error("Too many elements in collect_set or collect_list")["code"] == "COLLECT_TOO_MANY_ELEMENTS"
    assert match_job_engine_error("Illegal sequence boundaries: start > end")["code"] == "DATA_OR_EXPR_LOGIC_ERROR"
    assert match_job_engine_error("java.lang.ArithmeticException: long overflow")["code"] == "DATA_OR_EXPR_LOGIC_ERROR"
    assert match_job_engine_error("Unable to acquire 65536 bytes of memory, got 0")["code"] == "CLUSTER_MEM_OR_DISK_OOM"
    assert match_job_engine_error("No space left on device")["code"] == "CLUSTER_MEM_OR_DISK_OOM"
    assert match_job_engine_error("SparkContext was shut down; engine lost")["code"] == "ENGINE_OR_STORAGE_FAULT"
    assert match_job_engine_error("", task_status="CANCELED")["code"] == "TIMEOUT_OR_MANUAL_CANCEL"

    # High-frequency cascade triage
    hf_triage = classify_online_triage(
        avg_exec_sec=180.0,
        avg_queue_sec=10.0,
        avg_queue_ratio=0.05,
        avg_cpu_sec=540.0,
        avg_parallelism=3.0,
        failed_count=0,
        canceled_count=0,
        total_count=42,
        p90_exec_sec=210.0,
        p50_exec_sec=175.0,
        total_exec_sec=7560.0,
        total_cpu_sec=22680.0,
        runs_per_day=6.0,
    )
    assert hf_triage["kind"] == "high_frequency_cascade"

    # Hourly profile & dynamic peak detection
    sample_runs = [
        {"submitHour": 8, "status": "FINISHED", "queueSec": 360.0, "queueRatio": 0.4, "execSec": 540.0, "cpuTimeSec": 2160.0},
        {"submitHour": 8, "status": "FINISHED", "queueSec": 420.0, "queueRatio": 0.45, "execSec": 500.0, "cpuTimeSec": 2000.0},
        {"submitHour": 9, "status": "FAILED", "queueSec": 300.0, "queueRatio": 0.35, "execSec": 550.0, "cpuTimeSec": 1800.0},
        {"submitHour": 2, "status": "FINISHED", "queueSec": 5.0, "queueRatio": 0.02, "execSec": 200.0, "cpuTimeSec": 400.0},
    ]
    profile, peak = build_hourly_profile(sample_runs, days=7)
    assert len(profile) == 24
    assert 8 in peak["peakHours"]
    assert peak["totalTasks"] == 4
    assert peak["totalPlatformCpuHours"] > 1.5
    assert "08:00" in peak["peakLabel"]

    # analyze_online_runs produces P50/P90, volatility, daytimePeakRatio, totalCpuTimeSec, execTrend
    raw = [
        {
            "taskId": f"t_{i}",
            "objectId": "flow_vol",
            "objectName": "波动测试ETL",
            "taskStatus": "FINISHED",
            "submitTime": f"2026-12-0{i + 1} 10:00:00",
            "runningTime": f"2026-12-0{i + 1} 10:00:10",
            "finishedTime": f"2026-12-0{i + 1} 10:{(45 if i == 4 else 2):02d}:10",
            "duration": (2710 if i == 4 else 130),
            "cpuTime": (5400_000 if i == 4 else 260_000),
        }
        for i in range(5)
    ]
    analyzed = analyze_online_runs(raw, flow_id="flow_vol", flow_name="波动测试ETL", days=7, peak_summary=peak)
    assert analyzed["p50ExecSec"] == 120.0
    assert analyzed["p90ExecSec"] > 1000.0
    assert analyzed["volatilityRatio"] >= 10.0
    assert analyzed["daytimePeakRatio"] == 1.0
    assert analyzed["totalCpuTimeSec"] > 6000.0
    assert len(analyzed["execTrend"]) == 5


def test_ast_collect_high_cardinality_compiler_redlines_and_step_diff():
    from backend.app.services.perf_ast import analyze_sql_ast
    from backend.app.services.perf_compiler import compute_run_diff, diagnose_etl_v2

    sql = """
    SELECT
      user_id,
      collect_set(order_id) AS orders_set,
      collect_list(sku_code) AS skus
    FROM input1
    GROUP BY user_id
    """
    ast_res = analyze_sql_ast(
        sql,
        node_type="SQL_SCRIPT",
        is_output_node=False,
        column_count=3,
        volume_info={"workRows": 8_000_000, "estimatedRows": 8_000_000, "upstreamMaxRows": 8_000_000},
    )
    codes = {f["code"] for f in ast_res["findings"]}
    assert "COLLECT_HIGH_CARDINALITY" in codes
    hit = next(f for f in ast_res["findings"] if f["code"] == "COLLECT_HIGH_CARDINALITY")
    assert hit["severity"] == "high"
    assert hit["fragment"] is not None

    # Compiler global redlines + online fingerprint + daytime peak + high-frequency cascade
    inputs = [
        {"datasetId": f"ds_{i}", "datasetName": f"表_{i}", "guanRowCount": 15_000_000 if i == 0 else 500_000, "colCount": 65 if i == 0 else 10, "sourceType": "missing"}
        for i in range(6)
    ]
    outputs = [{"name": f"out_{i}", "outputDsId": f"o_{i}", "updateMode": "REPLACE"} for i in range(4)]
    online = {
        "available": True,
        "days": 7,
        "runCount": 35,
        "runsPerDay": 5.0,
        "p50ExecSec": 400.0,
        "p90ExecSec": 900.0,
        "avgExecSec": 500.0,
        "totalExecSec": 17500.0,
        "totalCpuTimeSec": 35000.0,
        "avgParallelism": 2.0,
        "avgQueueSec": 20.0,
        "avgQueueRatio": 0.04,
        "daytimePeakRatio": 0.85,
        "peakHoursLabel": "08:00–10:00",
        "failedCount": 3,
        "canceledCount": 0,
        "unstableRate": 0.086,
        "latestErrorFingerprint": {
            "code": "NUM_ROWS_LIMIT",
            "category": "skew",
            "label": "行数超上限（>50亿行）",
            "tone": "bad",
            "probeAction": True,
            "cause": "发散超限",
            "suggestion": "跑探针",
            "rawMessage": "Job Cancelled due to numRows limit",
        },
        "triage": {"kind": "skew_or_serial", "label": "疑似倾斜/单核", "tone": "warn", "detail": "单核慢"},
        "runs": [{"submitTime": "2026-12-07 09:00:00"}],
    }
    diag = diagnose_etl_v2(
        mode="explain",
        steps=[{"id": "s1", "seq": 1, "type": "SQL_SCRIPT", "name": "核心关联", "sharePct": 100.0, "plan": {"operatorCounts": {}}, "extendedPlan": {}}],
        chain_plan={},
        etl_summary={"nodes": [], "outputs": outputs, "repeatedInputIds": []},
        input_sources=inputs,
        online_stats=online,
    )
    dcodes = {d["code"] for d in diag["diagnostics"]}
    assert "MULTI_OUTPUT_COUPLED_ETL" in dcodes
    assert "COMPLEX_WIDE_MULTI_SOURCE_ETL" in dcodes
    assert "ONLINE_HIGH_FREQ_CASCADE" in dcodes
    assert "ONLINE_DAYTIME_PEAK_HEAVY" in dcodes
    assert "ONLINE_ERROR_FINGERPRINT" in dcodes

    # Step-level diff calculation
    prev_snap = {
        "id": 1,
        "mode": "profile",
        "status": "done",
        "riskScore": 40,
        "riskCounts": {"high": 2, "medium": 1, "info": 0},
        "subScores": {"planStructure": 50, "skewRisk": 40, "shuffleScan": 50, "onlineHealth": 40, "scoreVersion": 2},
        "diagnostics": [],
        "steps": [
            {"id": "s1", "seq": 1, "type": "SQL_SCRIPT", "name": "步1", "durationMs": 5000, "sharePct": 70.0, "plan": {"operatorCounts": {}}},
            {"id": "s2", "seq": 2, "type": "SQL_SCRIPT", "name": "步2", "durationMs": 2000, "sharePct": 30.0, "plan": {"operatorCounts": {}}},
        ],
        "onlineStats": {"p90ExecSec": 900.0},
    }
    cur_snap = {
        "riskScore": 72,
        "riskCounts": {"high": 0, "medium": 1, "info": 0},
        "subScores": {"planStructure": 80, "skewRisk": 75, "shuffleScan": 70, "onlineHealth": 65, "scoreVersion": 2},
        "diagnostics": [],
        "steps": [
            {"id": "s1", "seq": 1, "type": "SQL_SCRIPT", "name": "步1", "durationMs": 2500, "sharePct": 55.6, "plan": {"operatorCounts": {}}},
            {"id": "s2", "seq": 2, "type": "SQL_SCRIPT", "name": "步2", "durationMs": 2000, "sharePct": 44.4, "plan": {"operatorCounts": {}}},
        ],
        "onlineStats": {"p90ExecSec": 600.0},
    }
    diff = compute_run_diff(cur_snap, prev_snap)
    assert diff is not None
    assert diff["onlineExecDeltaSec"] == -300.0
    sd_map = {sd["stepId"]: sd for sd in diff["stepDeltas"]}
    assert sd_map["s1"]["durationDeltaMs"] == -2500
    assert sd_map["s1"]["durationDeltaPct"] == -50.0
    assert sd_map["s2"]["durationDeltaMs"] == 0


def test_unified_rankings_task_error_cache_and_anti_false_positive_zombie_governance(client, db, mock):
    # Seed 3 ETLs:
    # 1) flow_app_card: high compute, 0 downstream ETLs, HAS 2 BI cards via resource-atlas -> MUST stay core_slow (not zombie!)
    # 2) flow_zombie: high compute, 0 downstream ETLs, 0 BI cards via resource-atlas -> becomes zombie_confirmed!
    # 3) flow_offline_only: no online runs, has local quick_score -> merged into unified rankings union!
    ts = now()
    db.execute(
        "INSERT OR REPLACE INTO etl_flows(flow_id, name, dir_path, status, outputs_json, synced_at) VALUES (?, ?, ?, 'SUCCESS', ?, ?)",
        ("flow_app_card", "app_看板核心表", "数据仓库ETL / APP", json.dumps([{"dsId": "ds_out_app", "name": "app_看板核心表"}]), ts),
    )
    db.execute(
        "INSERT OR REPLACE INTO etl_flows(flow_id, name, dir_path, status, outputs_json, synced_at) VALUES (?, ?, ?, 'SUCCESS', ?, ?)",
        ("flow_zombie", "old_无人消费宽表", "业务部ETL", json.dumps([{"dsId": "ds_out_zombie", "name": "old_无人消费宽表"}]), ts),
    )
    db.execute(
        "INSERT OR REPLACE INTO etl_flows(flow_id, name, dir_path, status, outputs_json, synced_at) VALUES (?, ?, ?, 'SUCCESS', ?, ?)",
        ("flow_offline_only", "离线快评烂分ETL", "数据仓库ETL", json.dumps([{"dsId": "ds_out_off", "name": "离线表"}]), ts),
    )
    db.execute(
        "INSERT OR REPLACE INTO perf_quick_scores(flow_id, flow_name, dir_path, etl_version, risk_score, sub_scores_json, risk_counts_json, headline, top_issue, top_step_name, max_input_rows, diagnostics_json, evaluated_at) "
        "VALUES (?, ?, ?, 1, 22, '{}', '{\"high\":2,\"medium\":1,\"info\":0}', '静态烂分', '嵌套循环', '第 3 步 · 关联', 10000000, '[]', ?)",
        ("flow_offline_only", "离线快评烂分ETL", "数据仓库ETL", ts),
    )

    # Mock Guandata online history/details
    mock.post("/api/task/guandata/history/details").respond(
        json=[
            {
                "taskId": "task_fail_numrows",
                "objectId": "flow_app_card",
                "objectName": "app_看板核心表",
                "taskStatus": "FAILED",
                "submitTime": "2026-12-07 08:15:00",
                "runningTime": "2026-12-07 08:16:00",
                "finishedTime": "2026-12-07 08:36:00",
                "duration": 1260,
                "cpuTime": 7200_000,
            },
            {
                "taskId": "task_ok_app",
                "objectId": "flow_app_card",
                "objectName": "app_看板核心表",
                "taskStatus": "FINISHED",
                "submitTime": "2026-12-06 08:10:00",
                "runningTime": "2026-12-06 08:10:30",
                "finishedTime": "2026-12-06 08:28:30",
                "duration": 1110,
                "cpuTime": 8400_000,
            },
            {
                "taskId": "task_ok_zombie",
                "objectId": "flow_zombie",
                "objectName": "old_无人消费宽表",
                "taskStatus": "FINISHED",
                "submitTime": "2026-12-07 09:00:00",
                "runningTime": "2026-12-07 09:00:05",
                "finishedTime": "2026-12-07 09:15:05",
                "duration": 905,
                "cpuTime": 4500_000,
            },
        ]
    )

    # 1. Before atlas card verification: neither 0-downstream-ETL flow should be falsely flagged as zombie_confirmed!
    r1 = client.get("/api/perf/rankings?days=7&refresh=true")
    assert r1.status_code == 200
    body1 = r1.json()
    assert body1["onlineAvailable"] is True
    assert len(body1["hourlyProfile"]) == 24
    assert body1["peakSummary"] is not None
    by_fid1 = {it["flowId"]: it for it in body1["items"]}
    assert set(by_fid1.keys()) == {"flow_app_card", "flow_zombie", "flow_offline_only"}
    assert by_fid1["flow_app_card"]["governance"]["cardCheckPending"] is True
    assert by_fid1["flow_app_card"]["governance"]["quadrant"] == "core_slow"
    assert by_fid1["flow_zombie"]["governance"]["cardCheckPending"] is True
    assert by_fid1["flow_zombie"]["governance"]["quadrant"] == "core_slow"
    assert by_fid1["flow_offline_only"]["hasOnline"] is False
    assert by_fid1["flow_offline_only"]["localScore"] == 22

    # 2. Fetch failed task detail & verify permanent SQLite caching
    err_route = mock.get("/api/task/guandata/task_fail_numrows/detail").respond(
        json={
            "contents": [
                {"taskStatus": "RUNNING", "message": "开始执行"},
                {"taskStatus": "FAILED", "message": "Job Cancelled due to numRows limit (5000000000)"},
            ],
            "count": 2,
        }
    )
    e1 = client.get("/api/perf/tasks/task_fail_numrows/error?flowId=flow_app_card&status=FAILED")
    assert e1.status_code == 200
    ed1 = e1.json()
    assert ed1["cached"] is False
    assert ed1["fingerprint"]["code"] == "NUM_ROWS_LIMIT"
    assert ed1["fingerprint"]["probeAction"] is True
    assert err_route.call_count == 1

    e2 = client.get("/api/perf/tasks/task_fail_numrows/error?flowId=flow_app_card&status=FAILED")
    assert e2.status_code == 200
    assert e2.json()["cached"] is True
    assert err_route.call_count == 1  # Zero extra Guandata calls!

    # 3. Verify resource-atlas card check: flow_app_card has 2 cards (core_slow), flow_zombie has 0 cards (zombie_confirmed!)
    mock.post("/api/resource-atlas/ds_out_app").respond(
        json={
            "forwardAtlas": {
                "nodes": [
                    {"resourceId": "ds_out_app", "uniformResourceType": "DATA_SET_ETL", "name": "app_看板核心表"},
                    {
                        "resourceId": "pg_1",
                        "uniformResourceType": "DATA_ANALYSIS_PAGE",
                        "name": "销售总览看板",
                        "subNodes": [
                            {"resourceId": "cd_1", "name": "GMV趋势", "cdType": "LINE"},
                            {"resourceId": "cd_2", "name": "客单价", "cdType": "KPI"},
                        ],
                    },
                ],
                "links": [
                    {
                        "sourceId": "ds_out_app",
                        "targetId": "pg_1",
                        "targetType": "DATA_ANALYSIS_PAGE",
                        "subLinks": [
                            {"targetId": "cd_1", "targetType": "DATA_PROCESS_CARD"},
                            {"targetId": "cd_2", "targetType": "DATA_PROCESS_CARD"},
                        ],
                    }
                ],
            }
        }
    )
    mock.post("/api/resource-atlas/ds_out_zombie").respond(
        json={"forwardAtlas": {"nodes": [{"resourceId": "ds_out_zombie", "uniformResourceType": "DATA_SET_ETL"}], "links": []}}
    )

    d_app = client.get("/api/perf/etls/flow_app_card/downstream").json()
    assert d_app["cardVerified"] is True
    assert d_app["downstreamCards"] == 2
    assert d_app["downstreamPages"] == 1

    d_zom = client.get("/api/perf/etls/flow_zombie/downstream").json()
    assert d_zom["cardVerified"] is True
    assert d_zom["downstreamCards"] == 0

    # Re-read cached rankings (refresh=false): governance quadrants now accurately separate core APP vs confirmed zombie!
    r2 = client.get("/api/perf/rankings?days=7")
    assert r2.status_code == 200
    by_fid2 = {it["flowId"]: it for it in r2.json()["items"]}
    assert by_fid2["flow_app_card"]["governance"]["quadrant"] == "core_slow"
    assert by_fid2["flow_app_card"]["governance"]["cardCheckPending"] is False
    assert by_fid2["flow_app_card"]["downstreamCards"] == 2
    assert by_fid2["flow_app_card"]["latestErrorFingerprint"]["code"] == "NUM_ROWS_LIMIT"
    assert by_fid2["flow_zombie"]["governance"]["quadrant"] == "zombie_confirmed"
    assert by_fid2["flow_zombie"]["downstreamCards"] == 0


def test_has_effective_pushed_filter_parser():
    from backend.app.services.perf_compiler import _has_effective_pushed_filter

    assert _has_effective_pushed_filter("") is False
    assert _has_effective_pushed_filter("[]") is False
    assert _has_effective_pushed_filter("[IsNotNull(id)]") is False
    assert _has_effective_pushed_filter("[IsNotNull(id), IsNotNull(sku)]") is False
    assert _has_effective_pushed_filter("[And(IsNotNull(a), IsNotNull(b))]") is False
    assert _has_effective_pushed_filter("[Or(IsNotNull(a), IsNotNull(b))]") is False

    assert _has_effective_pushed_filter("[IsNotNull(dt), GreaterThanOrEqual(dt,2026-01-01)]") is True
    assert _has_effective_pushed_filter("[EqualTo(status,1)]") is True
    assert _has_effective_pushed_filter("[In(channel,[TMALL,JD])]") is True
    assert _has_effective_pushed_filter("[Or(EqualTo(a,1), EqualTo(b,2))]") is True
    assert _has_effective_pushed_filter("[IsNull(deleted_at)]") is True


def test_large_table_full_scan_explain_tiers_and_pushdown():
    from backend.app.services.perf_ast import analyze_sql_ast, propagate_dag_volumes
    from backend.app.services.perf_compiler import diagnose_etl_v2

    def _run_diag(etl, ds_names, in_meta, spark_tables, chain_pfs, extra_outputs=None, step_ops=None):
        summary = summarize_etl(etl, ds_names)
        vols = propagate_dag_volumes(summary, in_meta)
        steps = []
        ast_map = {}
        for n in summary["nodes"]:
            st = {
                **n,
                "sparkTable": spark_tables.get(n.get("inputDsId") or "", "") if n["type"] == "INPUT_DATASET" else None,
                "columnCount": vols[n["id"]]["columnCount"],
                "sharePct": 50.0 if n["type"] != "INPUT_DATASET" else 0.0,
                "plan": {"operatorCounts": (step_ops or {}).get(n["id"], {"Scan": 1})},
                "extendedPlan": {},
            }
            steps.append(st)
            if n["type"] == "SQL_SCRIPT" and n.get("sql"):
                ast_map[n["id"]] = analyze_sql_ast(
                    n["sql"],
                    node_type="SQL_SCRIPT",
                    column_count=vols[n["id"]]["columnCount"],
                    volume_info=vols[n["id"]],
                )
        chain_plan = {"formatted": {"operatorCounts": {}, "pushedFilters": chain_pfs}}
        if extra_outputs is not None:
            chain_plan["outputs"] = extra_outputs
        return diagnose_etl_v2(
            mode="explain",
            steps=steps,
            chain_plan=chain_plan,
            etl_summary=summary,
            input_sources=list(in_meta.values()),
            volumes=vols,
            ast_by_step=ast_map,
        )

    # 1. 8M table simple single-table GROUP BY with empty PushedFilters -> info, attached to agg step
    res_info = _run_diag(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "按天汇总", "sources": ["in1"], "sql": "SELECT dt, COUNT(1) AS cnt FROM input1 GROUP BY dt"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_o", "name": "out"}},
            ]
        },
        {"ds_ord": "dwm_trade_order_details_info_df"},
        {"ds_ord": {"datasetId": "ds_ord", "datasetName": "dwm_trade_order_details_info_df", "guanRowCount": 8_000_000, "colCount": 20}},
        {"ds_ord": "`perf_explain_r1`.`__exp_r1_in1`"},
        [{"table": "spark_catalog.perf_explain_r1.__exp_r1_in1", "pushedFilters": "[]"}],
    )
    fs_info = [d for d in res_info["diagnostics"] if d["code"] == "LARGE_TABLE_FULL_SCAN"]
    assert len(fs_info) == 1
    assert fs_info[0]["severity"] == "info"
    assert fs_info[0]["stepId"] == "s1"
    assert fs_info[0]["category"] == "shuffle"

    # 2. 8M table entering JOIN with only [IsNotNull(id)] -> medium
    res_med = _run_diag(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "in2", "type": "INPUT_DATASET", "inputDsId": "ds_dim"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "关联维表", "sources": ["in1", "in2"], "sql": "SELECT a.id, b.name FROM input1 a INNER JOIN input2 b ON a.id = b.id"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_o", "name": "out"}},
            ]
        },
        {"ds_ord": "dwm_orders", "ds_dim": "dim_shop"},
        {
            "ds_ord": {"datasetId": "ds_ord", "datasetName": "dwm_orders", "guanRowCount": 8_000_000, "colCount": 20},
            "ds_dim": {"datasetId": "ds_dim", "datasetName": "dim_shop", "guanRowCount": 1_000, "colCount": 5},
        },
        {"ds_ord": "`perf_explain_r2`.`__exp_r2_in1`", "ds_dim": "`perf_explain_r2`.`__exp_r2_in2`"},
        [
            {"table": "spark_catalog.perf_explain_r2.__exp_r2_in1", "pushedFilters": "[IsNotNull(id)]"},
            {"table": "spark_catalog.perf_explain_r2.__exp_r2_in2", "pushedFilters": "[]"},
        ],
    )
    fs_med = [d for d in res_med["diagnostics"] if d["code"] == "LARGE_TABLE_FULL_SCAN"]
    assert len(fs_med) == 1
    assert fs_med[0]["severity"] == "medium"
    assert fs_med[0]["stepId"] == "s1"
    assert "IsNotNull(id)" in fs_med[0]["evidence"]

    # 3. 80M + 50M multi-large-table join with empty PushedFilters -> high (merged on join step)
    res_high = _run_diag(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "in2", "type": "INPUT_DATASET", "inputDsId": "ds_stk"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "双大表关联", "sources": ["in1", "in2"], "sql": "SELECT a.id FROM input1 a LEFT JOIN input2 b ON a.id = b.id"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_o", "name": "out"}},
            ]
        },
        {"ds_ord": "dwm_orders", "ds_stk": "dwd_stock"},
        {
            "ds_ord": {"datasetId": "ds_ord", "datasetName": "dwm_orders", "guanRowCount": 80_000_000, "colCount": 40},
            "ds_stk": {"datasetId": "ds_stk", "datasetName": "dwd_stock", "guanRowCount": 50_000_000, "colCount": 30},
        },
        {"ds_ord": "`perf_explain_r3`.`__exp_r3_in1`", "ds_stk": "`perf_explain_r3`.`__exp_r3_in2`"},
        [
            {"table": "spark_catalog.perf_explain_r3.__exp_r3_in1", "pushedFilters": "[]"},
            {"table": "spark_catalog.perf_explain_r3.__exp_r3_in2", "pushedFilters": "[IsNotNull(id)]"},
        ],
    )
    fs_high = [d for d in res_high["diagnostics"] if d["code"] == "LARGE_TABLE_FULL_SCAN"]
    assert len(fs_high) == 1
    assert fs_high[0]["severity"] == "high"
    assert fs_high[0]["stepId"] == "s1"
    assert "dwm_orders" in fs_high[0]["title"] and "dwd_stock" in fs_high[0]["title"]

    # 4. Function-wrapped WHERE failing pushdown -> BOTH FUNC_WRAPPED_FILTER and LARGE_TABLE_FULL_SCAN fire
    res_func = _run_diag(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "函数筛选", "sources": ["in1"], "sql": "SELECT dt, COUNT(1) FROM input1 WHERE date_format(dt, 'yyyy-MM') = '2026-11' GROUP BY dt"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_o", "name": "out"}},
            ]
        },
        {"ds_ord": "dwm_orders"},
        {"ds_ord": {"datasetId": "ds_ord", "datasetName": "dwm_orders", "guanRowCount": 12_000_000, "colCount": 25}},
        {"ds_ord": "`perf_explain_r4`.`__exp_r4_in1`"},
        [{"table": "spark_catalog.perf_explain_r4.__exp_r4_in1", "pushedFilters": "[]"}],
    )
    codes_func = {d["code"] for d in res_func["diagnostics"]}
    assert "FUNC_WRAPPED_FILTER" in codes_func
    assert "LARGE_TABLE_FULL_SCAN" in codes_func
    fs_func = next(d for d in res_func["diagnostics"] if d["code"] == "LARGE_TABLE_FULL_SCAN")
    assert "未能下推" in fs_func["title"]

    # 5. Effective Parquet pushdown filter -> NO LARGE_TABLE_FULL_SCAN
    res_pushed = _run_diag(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "日期过滤", "sources": ["in1"], "sql": "SELECT id FROM input1 WHERE dt >= '2026-01-01'"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_o", "name": "out"}},
            ]
        },
        {"ds_ord": "dwm_orders"},
        {"ds_ord": {"datasetId": "ds_ord", "datasetName": "dwm_orders", "guanRowCount": 80_000_000, "colCount": 40}},
        {"ds_ord": "`perf_explain_r5`.`__exp_r5_in1`"},
        [{"table": "spark_catalog.perf_explain_r5.__exp_r5_in1", "pushedFilters": "[IsNotNull(dt), GreaterThanOrEqual(dt,2026-01-01)]"}],
    )
    assert all(d["code"] != "LARGE_TABLE_FULL_SCAN" for d in res_pushed["diagnostics"])

    # 6. Below 5M threshold (2M rows) -> NO LARGE_TABLE_FULL_SCAN
    res_small = _run_diag(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_mid"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "中表扫", "sources": ["in1"], "sql": "SELECT id FROM input1"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_o", "name": "out"}},
            ]
        },
        {"ds_mid": "dwd_mid"},
        {"ds_mid": {"datasetId": "ds_mid", "datasetName": "dwd_mid", "guanRowCount": 2_000_000, "colCount": 20}},
        {"ds_mid": "`perf_explain_r6`.`__exp_r6_in1`"},
        [{"table": "spark_catalog.perf_explain_r6.__exp_r6_in1", "pushedFilters": "[]"}],
    )
    assert all(d["code"] != "LARGE_TABLE_FULL_SCAN" for d in res_small["diagnostics"])

    # 7. Multi-output ETL: large table only scanned in secondary output without pushdown -> detected
    res_multi = _run_diag(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_small"},
                {"id": "in2", "type": "INPUT_DATASET", "inputDsId": "ds_big2"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "主输出", "sources": ["in1"], "sql": "SELECT id FROM input1"},
                {"id": "s2", "type": "SQL_SCRIPT", "name": "副输出大表", "sources": ["in2"], "sql": "SELECT id FROM input1"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "ds_o1", "name": "out1"}},
                {"id": "o2", "type": "OUTPUT_DATASET", "sources": ["s2"], "dataSource": {"dsId": "ds_o2", "name": "out2"}},
            ]
        },
        {"ds_small": "dim_a", "ds_big2": "dwm_big_secondary"},
        {
            "ds_small": {"datasetId": "ds_small", "datasetName": "dim_a", "guanRowCount": 5_000, "colCount": 5},
            "ds_big2": {"datasetId": "ds_big2", "datasetName": "dwm_big_secondary", "guanRowCount": 12_000_000, "colCount": 20},
        },
        {"ds_small": "`perf_explain_r7`.`__exp_r7_in1`", "ds_big2": "`perf_explain_r7`.`__exp_r7_in2`"},
        [{"table": "spark_catalog.perf_explain_r7.__exp_r7_in1", "pushedFilters": "[]"}],
        extra_outputs=[
            {"name": "out1", "pushedFilters": [{"table": "spark_catalog.perf_explain_r7.__exp_r7_in1", "pushedFilters": "[]"}]},
            {"name": "out2", "pushedFilters": [{"table": "spark_catalog.perf_explain_r7.__exp_r7_in2", "pushedFilters": "[]"}]},
        ],
    )
    fs_multi = [d for d in res_multi["diagnostics"] if d["code"] == "LARGE_TABLE_FULL_SCAN"]
    assert len(fs_multi) == 1
    assert fs_multi[0]["stepId"] == "s2"


def test_large_table_full_scan_quick_audit_ast_dag():
    from backend.app.services.perf_batch import quick_audit_single_etl

    ds_names = {"ds_ord": "dwm_trade_order_details_info_df", "ds_stk": "dwd_stock"}
    ds_meta_8m = {
        "ds_ord": {"datasetName": "dwm_trade_order_details_info_df", "guanRowCount": 8_000_000, "colCount": 20},
    }
    ds_meta_50m = {
        "ds_ord": {"datasetName": "dwm_trade_order_details_info_df", "guanRowCount": 50_000_000, "colCount": 60},
        "ds_stk": {"datasetName": "dwd_stock", "guanRowCount": 40_000_000, "colCount": 30},
    }

    # 1. Quick mode: 8M simple aggregation without WHERE -> info
    q1 = quick_audit_single_etl(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "汇总", "sources": ["in1"], "sql": "SELECT dt, COUNT(1) FROM input1 GROUP BY dt"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "o", "name": "out"}},
            ]
        },
        flow_id="f1",
        flow_name="f1",
        dir_path="/app",
        ds_names=ds_names,
        ds_meta=ds_meta_8m,
    )
    fs1 = [d for d in q1["diagnostics"] if d["code"] == "LARGE_TABLE_FULL_SCAN"]
    assert len(fs1) == 1 and fs1[0]["severity"] == "info" and fs1[0]["stepId"] == "s1"

    # 2. Quick mode: function-wrapped WHERE -> still flags LARGE_TABLE_FULL_SCAN + FUNC_WRAPPED_FILTER
    q2 = quick_audit_single_etl(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "套函数过滤", "sources": ["in1"], "sql": "SELECT id FROM input1 WHERE substr(dt, 1, 7) = '2026-11'"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "o", "name": "out"}},
            ]
        },
        flow_id="f2",
        flow_name="f2",
        dir_path="/app",
        ds_names=ds_names,
        ds_meta=ds_meta_8m,
    )
    codes2 = {d["code"] for d in q2["diagnostics"]}
    assert "LARGE_TABLE_FULL_SCAN" in codes2
    assert "FUNC_WRAPPED_FILTER" in codes2

    # 3. Quick mode: pushable WHERE dt >= '2026-01-01' -> NOT flagged
    q3 = quick_audit_single_etl(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "按日期裁剪", "sources": ["in1"], "sql": "SELECT id, dt FROM input1 WHERE dt >= '2026-01-01'"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "o", "name": "out"}},
            ]
        },
        flow_id="f3",
        flow_name="f3",
        dir_path="/app",
        ds_names=ds_names,
        ds_meta=ds_meta_50m,
    )
    assert all(d["code"] != "LARGE_TABLE_FULL_SCAN" for d in q3["diagnostics"])

    # 4. Quick mode: SELECT_COLUMNS passthrough followed by FILTER_ROWS -> NOT flagged
    q4 = quick_audit_single_etl(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "sel1", "type": "SELECT_COLUMNS", "name": "列裁剪", "sources": ["in1"]},
                {"id": "flt1", "type": "FILTER_ROWS", "name": "日期筛选", "sources": ["sel1"], "filter": {"conditions": []}},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["flt1"], "dataSource": {"dsId": "o", "name": "out"}},
            ]
        },
        flow_id="f4",
        flow_name="f4",
        dir_path="/app",
        ds_names=ds_names,
        ds_meta=ds_meta_50m,
    )
    assert all(d["code"] != "LARGE_TABLE_FULL_SCAN" for d in q4["diagnostics"])

    # 5. Quick mode: 50M + 40M multi-large-table join without WHERE -> high
    q5 = quick_audit_single_etl(
        {
            "actions": [
                {"id": "in1", "type": "INPUT_DATASET", "inputDsId": "ds_ord"},
                {"id": "in2", "type": "INPUT_DATASET", "inputDsId": "ds_stk"},
                {"id": "s1", "type": "SQL_SCRIPT", "name": "双巨表关联", "sources": ["in1", "in2"], "sql": "SELECT a.id FROM input1 a LEFT JOIN input2 b ON a.id = b.id"},
                {"id": "o1", "type": "OUTPUT_DATASET", "sources": ["s1"], "dataSource": {"dsId": "o", "name": "out"}},
            ]
        },
        flow_id="f5",
        flow_name="f5",
        dir_path="/app",
        ds_names=ds_names,
        ds_meta=ds_meta_50m,
    )
    fs5 = [d for d in q5["diagnostics"] if d["code"] == "LARGE_TABLE_FULL_SCAN"]
    assert len(fs5) == 1 and fs5[0]["severity"] == "high" and fs5[0]["stepId"] == "s1"

