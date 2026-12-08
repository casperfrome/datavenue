"""Guandata online execution history triage, slow-ETL leaderboard, and P1 read-only online data probes."""
from __future__ import annotations

import asyncio
import hashlib
import json
import time
from datetime import datetime, timedelta
from typing import Any

from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .query import QueryService, unwrap

ONLINE_HISTORY_TIMEOUT = 60
ONLINE_FLOW_CACHE_TTL_SEC = 900  # 15 minutes
LEADERBOARD_CACHE_TTL_SEC = 1800  # 30 minutes
MAX_PROBES_PER_CALL = 8
PROBE_TIMEOUT_SEC = 45
PROBE_CONCURRENCY = 2


def parse_iso_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    text = str(value).strip()
    if not text:
        return None
    for candidate in (text, text.replace("Z", "+00:00")):
        try:
            dt = datetime.fromisoformat(candidate)
            return dt if dt.tzinfo is not None else dt.replace(tzinfo=CST)
        except ValueError:
            continue
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M:%S.%f"):
        try:
            return datetime.strptime(text, fmt).replace(tzinfo=CST)
        except ValueError:
            continue
    return None


def _is_fresh(fetched_at: str | None, ttl_sec: int) -> bool:
    dt = parse_iso_dt(fetched_at)
    if dt is None:
        return False
    age = (datetime.now(CST) - dt.astimezone(CST)).total_seconds()
    return 0 <= age <= ttl_sec


def _parse_single_run(r: dict[str, Any]) -> dict[str, Any]:
    sub_dt = parse_iso_dt(r.get("submitTime"))
    run_dt = parse_iso_dt(r.get("runningTime"))
    fin_dt = parse_iso_dt(r.get("finishedTime"))
    status = str(r.get("taskStatus") or "").upper()

    queue_sec = max(0.0, round((run_dt - sub_dt).total_seconds(), 2)) if sub_dt and run_dt else None
    dur_raw = r.get("duration")
    if isinstance(dur_raw, (int, float)):
        total_wall_sec: float | None = max(0.0, round(float(dur_raw), 2))
    elif sub_dt and fin_dt:
        total_wall_sec = max(0.0, round((fin_dt - sub_dt).total_seconds(), 2))
    else:
        total_wall_sec = None

    if run_dt and fin_dt:
        exec_sec: float | None = max(0.0, round((fin_dt - run_dt).total_seconds(), 2))
    elif total_wall_sec is not None and queue_sec is not None:
        exec_sec = max(0.0, round(total_wall_sec - queue_sec, 2))
    else:
        exec_sec = total_wall_sec

    cpu_raw = r.get("cpuTime")
    cpu_sec = round(float(cpu_raw) / 1000.0, 2) if isinstance(cpu_raw, (int, float)) else None

    parallelism: float | None = None
    if status == "FINISHED" and cpu_sec is not None and exec_sec is not None and exec_sec >= 5.0 and cpu_sec > 0:
        parallelism = round(cpu_sec / exec_sec, 2)

    queue_ratio: float | None = None
    if queue_sec is not None and total_wall_sec is not None and total_wall_sec > 0:
        queue_ratio = round(min(1.0, queue_sec / total_wall_sec), 3)

    return {
        "taskId": r.get("taskId"),
        "objectId": r.get("objectId"),
        "objectName": r.get("objectName"),
        "status": status,
        "userName": r.get("userName"),
        "submitTime": r.get("submitTime"),
        "runningTime": r.get("runningTime"),
        "finishedTime": r.get("finishedTime"),
        "durationSec": total_wall_sec,
        "execSec": exec_sec,
        "queueSec": queue_sec,
        "queueRatio": queue_ratio,
        "cpuTimeSec": cpu_sec,
        "parallelism": parallelism,
    }


def classify_online_triage(
    *,
    avg_exec_sec: float | None,
    avg_queue_sec: float | None,
    avg_queue_ratio: float | None,
    avg_cpu_sec: float | None,
    avg_parallelism: float | None,
    failed_count: int,
    canceled_count: int,
    total_count: int,
) -> dict[str, str]:
    """Produce first-order online bottleneck triage separating queue wait, skew/serial, heavy scan, and timeouts."""
    unstable_rate = (failed_count + canceled_count) / total_count if total_count > 0 else 0.0
    ex = float(avg_exec_sec or 0.0)
    q = float(avg_queue_sec or 0.0)
    qr = float(avg_queue_ratio or 0.0)
    cpu = float(avg_cpu_sec or 0.0)

    queue_note = f"（另叠加均值 {q / 60:.1f} 分钟排队，占 {qr * 100:.0f}%）" if (qr >= 0.25 and q >= 120) else ""

    if unstable_rate >= 0.20 and (failed_count + canceled_count) >= 1:
        return {
            "kind": "timeout_or_unstable",
            "label": "易超时/失败",
            "tone": "bad",
            "detail": (
                f"近周期 {total_count} 次运行中失败 {failed_count} 次、取消/超时 {canceled_count} 次"
                f"（异常率 {unstable_rate * 100:.0f}%），成功均值纯执行 {ex / 60:.1f} 分钟{queue_note}。"
            ),
        }
    if ex >= 300 and avg_parallelism is not None and avg_parallelism <= 4.0:
        return {
            "kind": "skew_or_serial",
            "label": "疑似倾斜/单核",
            "tone": "bad" if ex >= 1200 else "warn",
            "detail": (
                f"均值纯执行 {ex / 60:.1f} 分钟，但平均仅用到 {avg_parallelism:.1f} 个 CPU 核，"
                f"强指向数据倾斜、单分区窗口排序或嵌套循环长尾{queue_note}。"
            ),
        }
    if qr >= 0.30 and q >= 120:
        return {
            "kind": "queue_bound",
            "label": "排队主导",
            "tone": "warn",
            "detail": (
                f"平均排队 {q / 60:.1f} 分钟（占总耗时 {qr * 100:.0f}%），纯执行仅 {ex / 60:.1f} 分钟；"
                "主要受调度高峰队列争抢影响，建议优先错峰调度。"
            ),
        }
    if ex >= 300 or cpu >= 3600:
        par_txt = f"（平均并行 {avg_parallelism:.1f} 核，CPU 核时 {cpu:.0f}s）" if avg_parallelism else ""
        return {
            "kind": "compute_scan_heavy",
            "label": "高算力扫描",
            "tone": "warn" if ex >= 900 else "info",
            "detail": (
                f"均值纯执行 {ex / 60:.1f} 分钟{par_txt}，集群并行度尚可但总计算与 Shuffle 体量偏大，"
                f"建议重点做过滤前移、宽表裁剪、去重复扫描与增量改造{queue_note}。"
            ),
        }
    return {
        "kind": "healthy",
        "label": "执行平稳",
        "tone": "ok",
        "detail": (
            f"均值纯执行 {ex:.1f} 秒"
            + (f"，平均排队 {q:.1f} 秒" if q > 0 else "")
            + (f"，平均并行 {avg_parallelism:.1f} 核" if avg_parallelism else "")
            + "，线上运行状态平稳。"
        ),
    }


def analyze_online_runs(
    raw_rows: list[dict[str, Any]],
    *,
    flow_id: str,
    flow_name: str,
    days: int,
) -> dict[str, Any]:
    """Filter, normalize, aggregate, and triage Guandata ops history for one ETL."""
    exact_id = [r for r in raw_rows if isinstance(r, dict) and str(r.get("objectId") or "") == flow_id]
    match_mode = "object_id"
    matched = exact_id
    if not matched:
        matched = [
            r for r in raw_rows
            if isinstance(r, dict) and str(r.get("objectName") or "").strip() == flow_name.strip()
        ]
        match_mode = "name" if matched else "none"

    parsed = [_parse_single_run(r) for r in matched]
    parsed.sort(key=lambda x: str(x.get("submitTime") or ""), reverse=True)
    recent = parsed[:20]

    finished = [r for r in recent if r["status"] == "FINISHED"]
    failed_cnt = sum(1 for r in recent if r["status"] in ("FAILED", "ERROR"))
    canceled_cnt = sum(1 for r in recent if r["status"] in ("CANCELED", "CANCELLED", "KILLED", "TIMEOUT"))
    success_cnt = len(finished)
    unstable_rate = round((failed_cnt + canceled_cnt) / len(recent), 3) if recent else 0.0

    # Prefer FINISHED runs for duration/exec averages so CANCELED timeouts don't distort execution stats
    stat_pool = finished if finished else recent
    valid_wall = [r["durationSec"] for r in stat_pool if r["durationSec"] is not None]
    valid_exec = [r["execSec"] for r in stat_pool if r["execSec"] is not None]
    valid_queue = [r["queueSec"] for r in recent if r["queueSec"] is not None]
    valid_qratio = [r["queueRatio"] for r in recent if r["queueRatio"] is not None]
    valid_cpu = [r["cpuTimeSec"] for r in finished if r["cpuTimeSec"] is not None and r["cpuTimeSec"] > 0]
    valid_par = [r["parallelism"] for r in finished if r["parallelism"] is not None]

    avg_wall = round(sum(valid_wall) / len(valid_wall), 2) if valid_wall else None
    max_wall = max(valid_wall) if valid_wall else None
    avg_exec = round(sum(valid_exec) / len(valid_exec), 2) if valid_exec else None
    max_exec = max(valid_exec) if valid_exec else None
    avg_queue = round(sum(valid_queue) / len(valid_queue), 2) if valid_queue else None
    avg_qratio = round(sum(valid_qratio) / len(valid_qratio), 3) if valid_qratio else None
    avg_cpu = round(sum(valid_cpu) / len(valid_cpu), 2) if valid_cpu else None
    avg_par = round(sum(valid_par) / len(valid_par), 2) if valid_par else None

    triage = (
        classify_online_triage(
            avg_exec_sec=avg_exec,
            avg_queue_sec=avg_queue,
            avg_queue_ratio=avg_qratio,
            avg_cpu_sec=avg_cpu,
            avg_parallelism=avg_par,
            failed_count=failed_cnt,
            canceled_count=canceled_cnt,
            total_count=len(recent),
        )
        if recent
        else None
    )

    return {
        "available": True,
        "error": None,
        "days": days,
        "matchMode": match_mode,
        "latest": recent[0] if recent else None,
        "avgDurationSec": avg_wall,
        "maxDurationSec": max_wall,
        "avgExecSec": avg_exec,
        "maxExecSec": max_exec,
        "avgQueueSec": avg_queue,
        "avgQueueRatio": avg_qratio,
        "avgCpuTimeSec": avg_cpu,
        "avgParallelism": avg_par,
        "runCount": len(recent),
        "successCount": success_cnt,
        "failedCount": failed_cnt,
        "canceledCount": canceled_cnt,
        "unstableRate": unstable_rate,
        "triage": triage,
        "fetchedAt": now(),
        "runs": list(reversed(recent)),  # chronological for trend charts
    }


async def fetch_etl_online_history(
    client: GuanClient,
    db: Database,
    flow_id: str,
    flow_name: str,
    *,
    days: int = 14,
    refresh: bool = False,
) -> dict[str, Any]:
    """Fetch and cache single-ETL Guandata ops history with refined exec/queue/parallelism triage."""
    days = max(1, min(60, int(days)))
    scope_key = f"flow:{flow_id}:{days}"
    if not refresh:
        cached = db.one("SELECT payload_json, fetched_at FROM perf_online_cache WHERE scope_key = ?", (scope_key,))
        if cached and _is_fresh(cached["fetched_at"], ONLINE_FLOW_CACHE_TTL_SEC):
            try:
                payload = json.loads(cached["payload_json"] or "{}")
                if payload.get("available"):
                    payload["cached"] = True
                    return payload
            except ValueError:
                pass

    end_dt = datetime.now(CST).replace(microsecond=0)
    start_dt = end_dt - timedelta(days=days)
    body = {
        "objectNameLike": flow_name,
        "taskTypes": ["ETL_COMBINED"],
        "startTime": start_dt.strftime("%Y-%m-%d %H:%M:%S%z"),
        "endTime": end_dt.strftime("%Y-%m-%d %H:%M:%S%z"),
    }
    try:
        raw = await client.json("POST", "/api/task/guandata/history/details", body, timeout=ONLINE_HISTORY_TIMEOUT)
    except GuanError as e:
        return {
            "available": False,
            "error": f"观远线上运维历史暂不可用：{e.message}",
            "days": days,
            "matchMode": "none",
            "latest": None,
            "avgDurationSec": None,
            "maxDurationSec": None,
            "avgExecSec": None,
            "maxExecSec": None,
            "avgQueueSec": None,
            "avgQueueRatio": None,
            "avgCpuTimeSec": None,
            "avgParallelism": None,
            "runCount": 0,
            "successCount": 0,
            "failedCount": 0,
            "canceledCount": 0,
            "unstableRate": 0.0,
            "triage": None,
            "runs": [],
        }

    if not isinstance(raw, list):
        return {
            "available": False,
            "error": "观远运维历史返回格式非列表",
            "days": days,
            "matchMode": "none",
            "latest": None,
            "avgDurationSec": None,
            "maxDurationSec": None,
            "avgExecSec": None,
            "maxExecSec": None,
            "avgQueueSec": None,
            "avgQueueRatio": None,
            "avgCpuTimeSec": None,
            "avgParallelism": None,
            "runCount": 0,
            "successCount": 0,
            "failedCount": 0,
            "canceledCount": 0,
            "unstableRate": 0.0,
            "triage": None,
            "runs": [],
        }

    result = analyze_online_runs(raw, flow_id=flow_id, flow_name=flow_name, days=days)
    result["cached"] = False
    db.execute(
        "INSERT OR REPLACE INTO perf_online_cache(scope_key, days, payload_json, fetched_at) VALUES (?, ?, ?, ?)",
        (scope_key, days, json.dumps(result, ensure_ascii=False), result["fetchedAt"]),
    )
    return result


def _enrich_leaderboard_with_local(db: Database, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Attach local catalog metadata, latest perf_runs score, and quick-audit score to leaderboard rows."""
    flows_by_id = {r["flow_id"]: r for r in db.all("SELECT flow_id, name, dir_path FROM etl_flows")}
    flows_by_name: dict[str, dict[str, Any]] = {}
    for r in flows_by_id.values():
        flows_by_name.setdefault(str(r["name"] or "").strip(), r)

    cat_by_id = {
        r["flow_id"]: r
        for r in db.all("SELECT flow_id, node_count, sync_status FROM perf_etl_catalog")
    }
    latest_run: dict[str, dict[str, Any]] = {}
    for r in db.all(
        "SELECT id, flow_id, mode, risk_score, risk_counts_json, sub_scores_json, headline, finished_at "
        "FROM perf_runs WHERE status = 'done' ORDER BY id DESC"
    ):
        if r["flow_id"] not in latest_run:
            latest_run[r["flow_id"]] = r

    quick_by_id = {
        r["flow_id"]: r
        for r in db.all(
            "SELECT flow_id, risk_score, risk_counts_json, sub_scores_json, top_issue, max_input_rows, evaluated_at "
            "FROM perf_quick_scores"
        )
    }

    enriched: list[dict[str, Any]] = []
    for item in items:
        fid = str(item.get("objectId") or "")
        fname = str(item.get("objectName") or "").strip()
        fmeta = flows_by_id.get(fid) or flows_by_name.get(fname)
        resolved_fid = fmeta["flow_id"] if fmeta else (fid or None)
        cat = cat_by_id.get(resolved_fid or "")
        lrun = latest_run.get(resolved_fid or "")
        qrow = quick_by_id.get(resolved_fid or "")

        local_score: int | None = None
        local_score_kind = "none"
        risk_counts: dict[str, int] = {}
        latest_run_id: int | None = None
        top_issue = ""
        if lrun:
            local_score = int(lrun["risk_score"])
            local_score_kind = str(lrun["mode"] or "explain")
            risk_counts = json.loads(lrun["risk_counts_json"] or "{}")
            latest_run_id = int(lrun["id"])
            top_issue = lrun.get("headline") or ""
        elif qrow:
            local_score = int(qrow["risk_score"])
            local_score_kind = "quick"
            risk_counts = json.loads(qrow["risk_counts_json"] or "{}")
            top_issue = qrow.get("top_issue") or ""

        enriched.append(
            {
                **item,
                "flowId": resolved_fid,
                "inLocalCatalog": bool(fmeta),
                "dirPath": (fmeta or {}).get("dir_path") or "",
                "nodeCount": int((cat or {}).get("node_count") or 0),
                "syncStatus": (cat or {}).get("sync_status") or "pending",
                "localScore": local_score,
                "localScoreKind": local_score_kind,
                "latestRunId": latest_run_id,
                "riskCounts": risk_counts,
                "topIssue": top_issue,
            }
        )
    return enriched


async def fetch_slow_leaderboard(
    client: GuanClient,
    db: Database,
    *,
    days: int = 7,
    refresh: bool = False,
) -> dict[str, Any]:
    """Fetch & aggregate all Guandata ETL_COMBINED task history into a slow-ETL leaderboard."""
    days = max(1, min(30, int(days)))
    scope_key = f"leaderboard:{days}"
    cached = db.one("SELECT payload_json, fetched_at FROM perf_online_cache WHERE scope_key = ?", (scope_key,))

    if not refresh and cached:
        try:
            payload = json.loads(cached["payload_json"] or "{}")
            if isinstance(payload, dict) and payload.get("available"):
                payload["items"] = _enrich_leaderboard_with_local(db, payload.get("items") or [])
                payload["cached"] = True
                payload["stale"] = not _is_fresh(cached["fetched_at"], LEADERBOARD_CACHE_TTL_SEC)
                return payload
        except ValueError:
            pass

    end_dt = datetime.now(CST).replace(microsecond=0)
    start_dt = end_dt - timedelta(days=days)
    body = {
        "taskTypes": ["ETL_COMBINED"],
        "startTime": start_dt.strftime("%Y-%m-%d %H:%M:%S%z"),
        "endTime": end_dt.strftime("%Y-%m-%d %H:%M:%S%z"),
    }
    try:
        raw = await client.json("POST", "/api/task/guandata/history/details", body, timeout=ONLINE_HISTORY_TIMEOUT)
    except GuanError as e:
        # Fall back to stale cache if available
        if cached:
            try:
                payload = json.loads(cached["payload_json"] or "{}")
                if isinstance(payload, dict) and payload.get("available"):
                    payload["items"] = _enrich_leaderboard_with_local(db, payload.get("items") or [])
                    payload["cached"] = True
                    payload["stale"] = True
                    payload["warning"] = f"刷新失败（{e.message}），已展示上次缓存结果"
                    return payload
            except ValueError:
                pass
        return {
            "available": False,
            "error": f"拉取观远慢 ETL 巡检榜失败：{e.message}",
            "days": days,
            "totalTasks": 0,
            "etlCount": 0,
            "fetchedAt": None,
            "cached": False,
            "stale": False,
            "items": [],
            "triageCounts": {},
        }

    if not isinstance(raw, list):
        return {
            "available": False,
            "error": "观远运维历史返回格式非列表",
            "days": days,
            "totalTasks": 0,
            "etlCount": 0,
            "fetchedAt": None,
            "cached": False,
            "stale": False,
            "items": [],
            "triageCounts": {},
        }

    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in raw:
        if not isinstance(row, dict):
            continue
        parsed = _parse_single_run(row)
        key = str(parsed.get("objectId") or "").strip() or f"name:{str(parsed.get('objectName') or '').strip()}"
        if not key or key == "name:":
            continue
        grouped.setdefault(key, []).append(parsed)

    raw_items: list[dict[str, Any]] = []
    triage_counts: dict[str, int] = {}
    for _key, runs in grouped.items():
        runs.sort(key=lambda x: str(x.get("submitTime") or ""), reverse=True)
        latest = runs[0]
        finished = [r for r in runs if r["status"] == "FINISHED"]
        failed_cnt = sum(1 for r in runs if r["status"] in ("FAILED", "ERROR"))
        canceled_cnt = sum(1 for r in runs if r["status"] in ("CANCELED", "CANCELLED", "KILLED", "TIMEOUT"))
        unstable_rate = round((failed_cnt + canceled_cnt) / len(runs), 3) if runs else 0.0

        stat_pool = finished if finished else runs
        valid_exec = [r["execSec"] for r in stat_pool if r["execSec"] is not None]
        valid_wall = [r["durationSec"] for r in stat_pool if r["durationSec"] is not None]
        valid_queue = [r["queueSec"] for r in runs if r["queueSec"] is not None]
        valid_qratio = [r["queueRatio"] for r in runs if r["queueRatio"] is not None]
        valid_cpu = [r["cpuTimeSec"] for r in finished if r["cpuTimeSec"] is not None and r["cpuTimeSec"] > 0]
        valid_par = [r["parallelism"] for r in finished if r["parallelism"] is not None]

        avg_exec = round(sum(valid_exec) / len(valid_exec), 2) if valid_exec else 0.0
        max_exec = max(valid_exec) if valid_exec else 0.0
        avg_wall = round(sum(valid_wall) / len(valid_wall), 2) if valid_wall else 0.0
        avg_queue = round(sum(valid_queue) / len(valid_queue), 2) if valid_queue else 0.0
        avg_qratio = round(sum(valid_qratio) / len(valid_qratio), 3) if valid_qratio else 0.0
        avg_cpu = round(sum(valid_cpu) / len(valid_cpu), 2) if valid_cpu else None
        avg_par = round(sum(valid_par) / len(valid_par), 2) if valid_par else None

        triage = classify_online_triage(
            avg_exec_sec=avg_exec,
            avg_queue_sec=avg_queue,
            avg_queue_ratio=avg_qratio,
            avg_cpu_sec=avg_cpu,
            avg_parallelism=avg_par,
            failed_count=failed_cnt,
            canceled_count=canceled_cnt,
            total_count=len(runs),
        )
        tk = triage["kind"]
        triage_counts[tk] = triage_counts.get(tk, 0) + 1

        raw_items.append(
            {
                "objectId": latest.get("objectId") or "",
                "objectName": latest.get("objectName") or latest.get("objectId") or "未知 ETL",
                "runCount": len(runs),
                "successCount": len(finished),
                "failedCount": failed_cnt,
                "canceledCount": canceled_cnt,
                "unstableRate": unstable_rate,
                "latestStatus": latest.get("status"),
                "latestSubmitTime": latest.get("submitTime"),
                "latestExecSec": latest.get("execSec"),
                "avgExecSec": avg_exec,
                "maxExecSec": max_exec,
                "avgDurationSec": avg_wall,
                "avgQueueSec": avg_queue,
                "avgQueueRatio": avg_qratio,
                "avgCpuTimeSec": avg_cpu,
                "avgParallelism": avg_par,
                "triage": triage,
            }
        )

    raw_items.sort(key=lambda x: (-(x.get("avgExecSec") or 0.0), -(x.get("maxExecSec") or 0.0)))
    # Store top 200 slowest ETLs in cache to keep SQLite compact
    kept = raw_items[:200]
    fetched_at = now()
    base_payload = {
        "available": True,
        "error": None,
        "days": days,
        "totalTasks": len(raw),
        "etlCount": len(raw_items),
        "fetchedAt": fetched_at,
        "triageCounts": triage_counts,
        "items": kept,
    }
    db.execute(
        "INSERT OR REPLACE INTO perf_online_cache(scope_key, days, payload_json, fetched_at) VALUES (?, ?, ?, ?)",
        (scope_key, days, json.dumps(base_payload, ensure_ascii=False), fetched_at),
    )
    return {
        **base_payload,
        "items": _enrich_leaderboard_with_local(db, kept),
        "cached": False,
        "stale": False,
    }


# ---- P1 Read-Only Online Data Probe Executor ----

def _probe_cache_key(cand: dict[str, Any], source_utime: str) -> str:
    raw = json.dumps(
        {
            "ds": cand.get("datasetId"),
            "kind": cand.get("probeKind"),
            "cols": [str(c).lower() for c in (cand.get("columns") or [])],
            "flt": cand.get("filterSql") or "",
            "utime": source_utime or "",
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def _to_int(v: Any, default: int = 0) -> int:
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return default


def _parse_probe_preview(kind: str, columns: list[dict[str, Any]], preview: list[list[Any]]) -> dict[str, Any]:
    col_idx = {str(c.get("name") or "").lower(): i for i, c in enumerate(columns or [])}

    def get(row: list[Any], name: str, fallback_idx: int) -> Any:
        i = col_idx.get(name.lower(), fallback_idx)
        return row[i] if 0 <= i < len(row) else None

    if kind == "filter_selectivity":
        if not preview:
            return {"totalRows": 0, "matchedRows": 0, "selectivity": 0.0}
        r0 = preview[0]
        total = _to_int(get(r0, "total_rows", 0))
        matched = _to_int(get(r0, "matched_rows", 1))
        sel = round(matched / total, 4) if total > 0 else 0.0
        return {"totalRows": total, "matchedRows": matched, "selectivity": sel}

    # join_key_health / window_skew
    if not preview:
        return {
            "totalRows": 0,
            "distinctKeys": 0,
            "avgDup": 1.0,
            "maxDup": 0,
            "nullRows": 0,
            "nullRatio": 0.0,
            "emptyRows": 0,
            "emptyRatio": 0.0,
            "top1Key": "",
            "top1Ratio": 0.0,
            "topKeys": [],
        }

    r0 = preview[0]
    total = _to_int(get(r0, "total_rows", 2))
    distinct = _to_int(get(r0, "distinct_keys", 3))
    null_rows = _to_int(get(r0, "null_rows", 4))
    empty_rows = _to_int(get(r0, "empty_rows", 5))
    top_keys: list[dict[str, Any]] = []
    for r in preview[:5]:
        kval = str(get(r, "_key_val", 0) or "")
        cnt = _to_int(get(r, "_cnt", 1))
        top_keys.append(
            {
                "key": kval,
                "count": cnt,
                "ratio": round(cnt / total, 4) if total > 0 else 0.0,
            }
        )
    max_dup = top_keys[0]["count"] if top_keys else 0
    avg_dup = round(total / distinct, 2) if distinct > 0 else 1.0
    return {
        "totalRows": total,
        "distinctKeys": distinct,
        "avgDup": avg_dup,
        "maxDup": max_dup,
        "nullRows": null_rows,
        "nullRatio": round(null_rows / total, 4) if total > 0 else 0.0,
        "emptyRows": empty_rows,
        "emptyRatio": round(empty_rows / total, 4) if total > 0 else 0.0,
        "top1Key": top_keys[0]["key"] if top_keys else "",
        "top1Ratio": top_keys[0]["ratio"] if top_keys else 0.0,
        "topKeys": top_keys,
    }


async def execute_online_probes(
    query_service: QueryService,
    db: Database,
    candidates: list[dict[str, Any]],
    *,
    selected_ids: list[str] | None = None,
    force_refresh: bool = False,
    existing_results: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Execute selected read-only aggregation probes on Guandata with caching, timeout, and strict quota."""
    cand_by_id = {c["id"]: c for c in candidates if isinstance(c, dict) and c.get("id")}
    if selected_ids:
        picked = [cand_by_id[pid] for pid in selected_ids if pid in cand_by_id]
    else:
        picked = [c for c in candidates if c.get("defaultSelected")]
    picked = picked[:MAX_PROBES_PER_CALL]

    # Look up current dataset utimes from local SQLite catalog for cache key versioning
    ds_ids = sorted({c["datasetId"] for c in picked if c.get("datasetId")})
    utime_by_ds: dict[str, str] = {}
    if ds_ids:
        placeholders = ",".join("?" * len(ds_ids))
        for r in db.all(f"SELECT ds_id, utime FROM datasets WHERE ds_id IN ({placeholders})", ds_ids):
            utime_by_ds[r["ds_id"]] = str(r.get("utime") or "")

    sem = asyncio.Semaphore(PROBE_CONCURRENCY)

    async def run_one(cand: dict[str, Any]) -> dict[str, Any]:
        ds_id = cand["datasetId"]
        utime = utime_by_ds.get(ds_id, "")
        ckey = _probe_cache_key(cand, utime)

        if not force_refresh:
            hit = db.one("SELECT result_json, elapsed_ms, probed_at FROM perf_probe_cache WHERE cache_key = ?", (ckey,))
            if hit:
                try:
                    metrics = json.loads(hit["result_json"] or "{}")
                    return {
                        "id": cand["id"],
                        "probeKind": cand["probeKind"],
                        "datasetId": ds_id,
                        "datasetName": cand["datasetName"],
                        "guanRowCount": cand.get("guanRowCount"),
                        "stepId": cand.get("stepId"),
                        "stepSeq": cand.get("stepSeq"),
                        "stepName": cand.get("stepName"),
                        "columns": cand.get("columns") or [],
                        "filterSql": cand.get("filterSql") or "",
                        "sql": cand["sql"],
                        "status": "ok",
                        "cached": True,
                        "elapsedMs": int(hit["elapsed_ms"] or 0),
                        "probedAt": hit["probed_at"],
                        "metrics": metrics,
                        "error": None,
                    }
                except ValueError:
                    pass

        async with sem:
            t0 = time.monotonic()
            try:
                body = await asyncio.wait_for(
                    query_service._post(cand["sql"], [ds_id]),
                    timeout=PROBE_TIMEOUT_SEC,
                )
                data = unwrap(body)
                elapsed_ms = int((time.monotonic() - t0) * 1000)
                metrics = _parse_probe_preview(
                    cand["probeKind"],
                    data.get("columns") or [],
                    data.get("preview") or [],
                )
                stamp = now()
                db.execute(
                    """
                    INSERT OR REPLACE INTO perf_probe_cache(
                        cache_key, dataset_id, probe_kind, source_utime, sql, result_json, elapsed_ms, probed_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (ckey, ds_id, cand["probeKind"], utime, cand["sql"], json.dumps(metrics, ensure_ascii=False), elapsed_ms, stamp),
                )
                return {
                    "id": cand["id"],
                    "probeKind": cand["probeKind"],
                    "datasetId": ds_id,
                    "datasetName": cand["datasetName"],
                    "guanRowCount": cand.get("guanRowCount"),
                    "stepId": cand.get("stepId"),
                    "stepSeq": cand.get("stepSeq"),
                    "stepName": cand.get("stepName"),
                    "columns": cand.get("columns") or [],
                    "filterSql": cand.get("filterSql") or "",
                    "sql": cand["sql"],
                    "status": "ok",
                    "cached": False,
                    "elapsedMs": elapsed_ms,
                    "probedAt": stamp,
                    "metrics": metrics,
                    "error": None,
                }
            except asyncio.TimeoutError:
                return {
                    "id": cand["id"],
                    "probeKind": cand["probeKind"],
                    "datasetId": ds_id,
                    "datasetName": cand["datasetName"],
                    "guanRowCount": cand.get("guanRowCount"),
                    "stepId": cand.get("stepId"),
                    "stepSeq": cand.get("stepSeq"),
                    "stepName": cand.get("stepName"),
                    "columns": cand.get("columns") or [],
                    "filterSql": cand.get("filterSql") or "",
                    "sql": cand["sql"],
                    "status": "error",
                    "cached": False,
                    "elapsedMs": int((time.monotonic() - t0) * 1000),
                    "probedAt": now(),
                    "metrics": {},
                    "error": f"观远线上探测超过 {PROBE_TIMEOUT_SEC}s 超时（目标表过大或集群繁忙）",
                }
            except (GuanError, Exception) as e:
                msg = getattr(e, "message", None) or str(e)[:300]
                return {
                    "id": cand["id"],
                    "probeKind": cand["probeKind"],
                    "datasetId": ds_id,
                    "datasetName": cand["datasetName"],
                    "guanRowCount": cand.get("guanRowCount"),
                    "stepId": cand.get("stepId"),
                    "stepSeq": cand.get("stepSeq"),
                    "stepName": cand.get("stepName"),
                    "columns": cand.get("columns") or [],
                    "filterSql": cand.get("filterSql") or "",
                    "sql": cand["sql"],
                    "status": "error",
                    "cached": False,
                    "elapsedMs": int((time.monotonic() - t0) * 1000),
                    "probedAt": now(),
                    "metrics": {},
                    "error": msg,
                }

    fresh_results = list(await asyncio.gather(*(run_one(c) for c in picked)))
    merged: dict[str, dict[str, Any]] = {
        r["id"]: r for r in (existing_results or []) if isinstance(r, dict) and r.get("id")
    }
    for fr in fresh_results:
        merged[fr["id"]] = fr
    order_idx = {c["id"]: i for i, c in enumerate(candidates)}
    return sorted(merged.values(), key=lambda x: order_idx.get(x["id"], 999))
