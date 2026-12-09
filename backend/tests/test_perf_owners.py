"""Tests for Guandata ETL owner collection, DingTalk dws resolution, manual calibration, and API integration."""
from __future__ import annotations

import asyncio
import json

import pytest

from backend.app import dingtalk
from backend.app.db import now
from backend.app.services.perf_owners import (
    PerfOwnerSyncJob,
    get_flow_owner,
    load_flow_owner_map,
    parse_custom_dept_paths,
    upsert_single_etl_owner,
)


class FakeDwsProvider:
    """In-memory fake matching `backend.app.dingtalk` async interface (zero subprocesses)."""

    def __init__(self, *, authenticated: bool = True, error: str | None = None):
        self.authenticated = authenticated
        self.error = error
        self.users_by_name: dict[str, list[dict]] = {
            "张三": [{"dingUserId": "u_zhangsan", "name": "张三", "nick": "张三", "title": "数仓主管"}],
            "李四": [{"dingUserId": "u_lisi", "name": "李四", "nick": "李四", "title": "数据分析师"}],
            "王五": [
                {"dingUserId": "u_wangwu_1", "name": "王五", "nick": "王五", "title": "前端组长"},
                {"dingUserId": "u_wangwu_2", "name": "王五", "nick": "王五", "title": "行政司机"},
            ],
            "赵六": [{"dingUserId": "u_zhaoliu", "name": "赵六", "nick": "赵六", "title": "算法工程师"}],
        }
        self.details_by_id: dict[str, dict] = {
            "u_zhangsan": {
                "dingUserId": "u_zhangsan",
                "dingName": "张三",
                "title": "数仓主管",
                "supervisorName": "总监甲",
                "depts": [dingtalk.parse_dept_path("研发中心-数据平台部", "数据平台部", 101)],
            },
            "u_lisi": {
                "dingUserId": "u_lisi",
                "dingName": "李四",
                "title": "数据分析师",
                "supervisorName": "总监乙",
                "depts": [
                    dingtalk.parse_dept_path("运营中心-增长分析组", "增长分析组", 201),
                    dingtalk.parse_dept_path("运营中心-商业智能部", "商业智能部", 202),
                ],
            },
            "u_wangwu_1": {
                "dingUserId": "u_wangwu_1",
                "dingName": "王五",
                "title": "前端组长",
                "supervisorName": "",
                "depts": [dingtalk.parse_dept_path("研发中心-基础架构部", "基础架构部", 102)],
            },
            "u_wangwu_2": {
                "dingUserId": "u_wangwu_2",
                "dingName": "王五",
                "title": "行政司机",
                "supervisorName": "",
                "depts": [dingtalk.parse_dept_path("行政部", "行政部", 301)],
            },
            "u_zhaoliu": {
                "dingUserId": "u_zhaoliu",
                "dingName": "赵六",
                "title": "算法工程师",
                "supervisorName": "张三",
                "depts": [dingtalk.parse_dept_path("研发中心-AI实验室", "AI实验室", 103)],
            },
        }

    async def auth_status(self) -> dict:
        return {
            "installed": True,
            "path": "/mock/bin/dws",
            "authenticated": self.authenticated,
            "tokenValid": self.authenticated,
            "userName": "测试用户" if self.authenticated else None,
            "corpName": "示例公司" if self.authenticated else None,
            "expiresAt": "2027-01-01T00:00:00+08:00" if self.authenticated else None,
            "cliVersion": "v1.0.70",
            "error": self.error if not self.authenticated else None,
        }

    async def search_users(self, query: str) -> list[dict]:
        q = query.strip()
        out = []
        for name, rows in self.users_by_name.items():
            if q in name:
                out.extend(rows)
        return out

    async def get_users_detail(self, user_ids: list[str]) -> dict[str, dict]:
        return {uid: self.details_by_id[uid] for uid in user_ids if uid in self.details_by_id}

    async def resolve_owner_names(self, names: list[str], *, concurrency: int = 6) -> dict[str, dict]:
        out: dict[str, dict] = {}
        for q in dict.fromkeys(names):
            exact = [r for r in self.users_by_name.get(q, []) if r["name"] == q]
            if len(exact) == 1:
                uid = exact[0]["dingUserId"]
                out[q] = {"status": "matched", "detail": self.details_by_id[uid], "candidates": [], "error": None}
            elif len(exact) > 1:
                cands = [self.details_by_id[r["dingUserId"]] for r in exact]
                out[q] = {"status": "ambiguous", "detail": None, "candidates": cands, "error": None}
            else:
                out[q] = {"status": "unmatched", "detail": None, "candidates": [], "error": None}
        return out


def test_normalize_owner_name_and_dept_path():
    assert dingtalk.normalize_owner_name("张三417") == "张三"
    assert dingtalk.normalize_owner_name("李四AI") == "李四"
    assert dingtalk.normalize_owner_name("李四Ai") == "李四"
    assert dingtalk.normalize_owner_name(" 王五 ") == "王五"
    # Guard against emptying pure digits or pure AI
    assert dingtalk.normalize_owner_name("AI") == "AI"
    assert dingtalk.normalize_owner_name("417") == "417"
    assert dingtalk.normalize_owner_name("") == ""

    parsed = dingtalk.parse_dept_path("研发中心-数据平台部-数仓组")
    assert parsed["topDept"] == "研发中心"
    assert parsed["leafDept"] == "数仓组"
    assert parsed["deptPathName"] == "研发中心-数据平台部-数仓组"

    multi = parse_custom_dept_paths("运营中心/分析组；财务部-共享中心")
    assert len(multi) == 2
    assert multi[0]["deptPathName"] == "运营中心-分析组"
    assert multi[0]["topDept"] == "运营中心"
    assert multi[1]["leafDept"] == "共享中心"


def test_owner_sync_and_manual_calibration_end_to_end(client, db, mock):
    # Seed local ETL flows, leaderboard cache, and one historical perf run
    stamp = now()
    with db.conn() as c:
        c.executemany(
            "INSERT INTO etl_flows(flow_id, name, dir_path, status, outputs_json, synced_at) VALUES (?, ?, ?, ?, ?, ?)",
            [
                ("flow_a", "dwb_order_10min", "数仓ETL / DWB", "FINISHED", "[]", stamp),
                ("flow_b", "ads_growth_daily", "业务ETL / 运营", "FINISHED", "[]", stamp),
                ("flow_c", "dwd_front_log", "数仓ETL / DWD", "FINISHED", "[]", stamp),
                ("flow_d", "legacy_departed_etl", "业务ETL / 历史", "FINISHED", "[]", stamp),
            ],
        )
        c.execute(
            """
            INSERT INTO perf_runs(
                flow_id, flow_name, dir_path, etl_version, mode, status, headline,
                risk_score, risk_counts_json, started_at, finished_at
            ) VALUES ('flow_c', 'dwd_front_log', '数仓ETL / DWD', 2, 'explain', 'done', '测试报告', 78, '{}', ?, ?)
            """,
            (stamp, stamp),
        )
        lb_payload = {
            "available": True,
            "error": None,
            "days": 7,
            "totalTasks": 4,
            "etlCount": 4,
            "fetchedAt": stamp,
            "triageCounts": {"healthy": 4},
            "hourlyProfile": [],
            "peakSummary": None,
            "items": [
                {
                    "objectId": fid,
                    "objectName": fname,
                    "runCount": 10,
                    "runsPerDay": 1.4,
                    "successCount": 10,
                    "failedCount": 0,
                    "canceledCount": 0,
                    "unstableRate": 0.0,
                    "latestStatus": "FINISHED",
                    "latestSubmitTime": stamp,
                    "latestExecSec": 120.0,
                    "avgExecSec": 120.0,
                    "p50ExecSec": 110.0,
                    "p90ExecSec": 150.0,
                    "maxExecSec": 160.0,
                    "volatilityRatio": 1.36,
                    "avgDurationSec": 130.0,
                    "avgQueueSec": 10.0,
                    "p90QueueSec": 15.0,
                    "avgQueueRatio": 0.08,
                    "avgCpuTimeSec": 600.0,
                    "p90CpuTimeSec": 700.0,
                    "totalExecSec": 1200.0,
                    "totalCpuTimeSec": 6000.0,
                    "avgParallelism": 5.0,
                    "daytimePeakRatio": 0.5,
                    "peakHourHitRatio": 0.2,
                    "execTrend": [100, 120, 150],
                    "recentRuns": [],
                    "triage": {"kind": "healthy", "label": "执行平稳", "tone": "ok", "detail": "ok"},
                }
                for fid, fname in [
                    ("flow_a", "dwb_order_10min"),
                    ("flow_b", "ads_growth_daily"),
                    ("flow_c", "dwd_front_log"),
                    ("flow_d", "legacy_departed_etl"),
                ]
            ],
        }
        c.execute(
            "INSERT INTO perf_online_cache(scope_key, days, payload_json, fetched_at) VALUES ('leaderboard:7', 7, ?, ?)",
            (json.dumps(lb_payload, ensure_ascii=False), stamp),
        )

    # Mock Guandata POST /api/global-search returning 4 ETLs covering suffix, multi-dept, ambiguous, and unmatched
    mock.post("/api/global-search").respond(
        json=[
            {
                "resourceType": "ETL",
                "total": 4,
                "data": [
                    {
                        "resourceId": "flow_a",
                        "resourceName": "dwb_order_10min",
                        "owners": [{"relType": "USER", "relId": "g_u1", "name": "张三417"}],
                    },
                    {
                        "resourceId": "flow_b",
                        "resourceName": "ads_growth_daily",
                        "owners": [{"relType": "USER", "relId": "g_u2", "name": "李四AI"}],
                    },
                    {
                        "resourceId": "flow_c",
                        "resourceName": "dwd_front_log",
                        "owners": [{"relType": "USER", "relId": "g_u3", "name": "王五"}],
                    },
                    {
                        "resourceId": "flow_d",
                        "resourceName": "legacy_departed_etl",
                        "owners": [{"relType": "USER", "relId": "g_u4", "name": "已离职同学"}],
                    },
                ],
            }
        ]
    )

    fake_dws = FakeDwsProvider(authenticated=True)
    client.app.state.perf.owner_sync_job.dws_provider = fake_dws

    # Run sync synchronously via job coroutine to avoid sleep flakiness
    asyncio.run(client.app.state.perf.owner_sync_job.run(force_dingtalk=True))

    st = client.get("/api/perf/owners/status").json()
    assert st["etlCount"] == 4
    assert st["ownerCount"] == 4
    assert st["matchedCount"] == 2
    assert st["ambiguousCount"] == 1
    assert st["unmatchedCount"] == 1
    assert st["dwsAvailable"] is True

    # Verify rankings embed full owner info
    rankings = client.get("/api/perf/rankings?days=7").json()
    by_flow = {it["flowId"]: it for it in rankings["items"]}
    assert by_flow["flow_a"]["owner"]["displayName"] == "张三"
    assert by_flow["flow_a"]["owner"]["guanName"] == "张三417"
    assert by_flow["flow_a"]["owner"]["matchStatus"] == "normalized_matched"
    assert by_flow["flow_a"]["owner"]["primaryTopDept"] == "研发中心"
    assert by_flow["flow_a"]["owner"]["primaryLeafDept"] == "数据平台部"

    # Multi-department owner preserves both departments
    assert len(by_flow["flow_b"]["owner"]["depts"]) == 2
    assert {d["leafDept"] for d in by_flow["flow_b"]["owner"]["depts"]} == {"增长分析组", "商业智能部"}

    # Ambiguous owner includes both DingTalk candidates with departments
    assert by_flow["flow_c"]["owner"]["matchStatus"] == "ambiguous"
    assert len(by_flow["flow_c"]["owner"]["candidates"]) == 2

    # Unmatched owner marked clearly
    assert by_flow["flow_d"]["owner"]["matchStatus"] == "unmatched"

    # Historical report immediately reflects owner before and after calibration
    run_id = db.one("SELECT id FROM perf_runs WHERE flow_id = 'flow_c'")["id"]
    run_before = client.get(f"/api/perf/runs/{run_id}").json()
    assert run_before["owner"]["matchStatus"] == "ambiguous"

    # 1. Disambiguate flow_c's owner by binding DingTalk user u_wangwu_1
    upd1 = client.put(
        "/api/perf/owners/g_u3",
        json={"mode": "dingtalk", "dingUserId": "u_wangwu_1", "manualNote": "确认研发前端"},
    )
    assert upd1.status_code == 200
    u1_body = upd1.json()
    assert u1_body["matchStatus"] == "manual"
    assert u1_body["manualOverride"] is True
    assert u1_body["primaryDeptPath"] == "研发中心-基础架构部"
    assert u1_body["title"] == "前端组长"

    run_after = client.get(f"/api/perf/runs/{run_id}").json()
    assert run_after["owner"]["primaryDeptPath"] == "研发中心-基础架构部"
    assert run_after["owner"]["manualOverride"] is True

    # 2. Custom override for departed employee
    upd2 = client.put(
        "/api/perf/owners/g_u4",
        json={
            "mode": "custom",
            "displayName": "已离职同学",
            "deptPath": "商品中心-计划部",
            "title": "已离职",
            "manualNote": "历史资产",
        },
    )
    assert upd2.status_code == 200
    u2_body = upd2.json()
    assert u2_body["primaryTopDept"] == "商品中心"
    assert u2_body["primaryLeafDept"] == "计划部"
    assert u2_body["title"] == "已离职"

    # 3. Re-running auto sync MUST preserve manual overrides
    asyncio.run(client.app.state.perf.owner_sync_job.run(force_dingtalk=True))
    reloaded_map = load_flow_owner_map(db)
    assert reloaded_map["flow_c"]["manualOverride"] is True
    assert reloaded_map["flow_c"]["primaryDeptPath"] == "研发中心-基础架构部"
    assert reloaded_map["flow_d"]["manualOverride"] is True
    assert reloaded_map["flow_d"]["primaryDeptPath"] == "商品中心-计划部"

    # 4. Reset restores automatic resolution
    rst = client.put("/api/perf/owners/g_u3", json={"mode": "reset"})
    assert rst.status_code == 200
    assert rst.json()["manualOverride"] is False
    assert rst.json()["matchStatus"] == "ambiguous"

    # 5. DingTalk live search endpoint works
    srch = client.get("/api/perf/owners/dingtalk-search?q=赵六").json()
    assert srch["error"] is None
    assert len(srch["items"]) == 1
    assert srch["items"][0]["depts"][0]["deptPathName"] == "研发中心-AI实验室"

    # 6. Directory list endpoint returns ETL counts & dept suggestions
    owner_dir = client.get("/api/perf/owners").json()
    assert owner_dir["counts"]["total"] == 4
    assert "研发中心-数据平台部" in owner_dir["deptSuggestions"]


def test_owner_sync_graceful_degradation_when_dws_unavailable(client, db, mock):
    mock.post("/api/global-search").respond(
        json=[
            {
                "resourceType": "ETL",
                "total": 1,
                "data": [
                    {
                        "resourceId": "flow_x",
                        "resourceName": "dwd_sample",
                        "owners": [{"relType": "USER", "relId": "g_ux", "name": "张三417"}],
                    }
                ],
            }
        ]
    )
    job = PerfOwnerSyncJob(
        client.app.state.client,
        db,
        dws_provider=FakeDwsProvider(authenticated=False, error="Token 已过期"),
    )
    asyncio.run(job.run(force_dingtalk=True))
    st = job.status()
    assert st["lastStatus"] == "ok"
    assert st["dwsAvailable"] is False
    assert "Token 已过期" in (st["dwsError"] or "")
    assert st["etlCount"] == 1

    ow = get_flow_owner(db, "flow_x")
    assert ow is not None
    assert ow["guanName"] == "张三417"
    assert ow["displayName"] == "张三417"
    assert ow["matchStatus"] == "dws_unavailable"


def test_upsert_single_etl_owner_and_credentials_dingtalk(client, db, mock, monkeypatch):
    upsert_single_etl_owner(
        db,
        "flow_single",
        {"dataFlowId": "flow_single", "uId": "g_s1", "userInfo": {"uId": "g_s1", "name": "赵六99"}},
    )
    ow = get_flow_owner(db, "flow_single")
    assert ow is not None
    assert ow["guanName"] == "赵六99"
    assert ow["normalizedName"] == "赵六"
    assert ow["matchStatus"] == "pending"

    # Credentials endpoint exposes dingtalk status and test endpoint
    mock.get("/api/user/profile").respond(json={"name": "测试用户"})
    fake_dws = FakeDwsProvider(authenticated=True)
    monkeypatch.setattr(dingtalk, "auth_status", fake_dws.auth_status)

    cred_res = client.get("/api/credentials")
    assert cred_res.status_code == 200
    cred = cred_res.json()
    assert cred["dingtalk"]["authenticated"] is True
    assert cred["dingtalk"]["userName"] == "测试用户"
    assert cred["dingtalk"]["corpName"] == "示例公司"

    test_res = client.post("/api/credentials/dingtalk/test")
    assert test_res.status_code == 200
    assert test_res.json()["ok"] is True
    assert "测试用户" in test_res.json()["message"]
