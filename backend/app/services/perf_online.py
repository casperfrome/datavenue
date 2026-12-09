"""Guandata online execution history triage, P50/P90 & total-CPU leaderboard, 24h peak profile,
Job-Engine error fingerprint library, downstream consumption (atlas) verification, and P1 read-only data probes.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
import time
from datetime import datetime, timedelta
from typing import Any

from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from . import atlas as atlas_svc
from .query import QueryService, unwrap

ONLINE_HISTORY_TIMEOUT = 60
ONLINE_FLOW_CACHE_TTL_SEC = 900  # 15 minutes
LEADERBOARD_CACHE_TTL_SEC = 1800  # 30 minutes
DOWNSTREAM_CACHE_TTL_SEC = 86400  # 24 hours
TASK_DETAIL_TIMEOUT_SEC = 25
MAX_PROBES_PER_CALL = 8
PROBE_TIMEOUT_SEC = 45
PROBE_CONCURRENCY = 2
LEADERBOARD_KEEP_LIMIT = 500
RECENT_RUNS_INLINE_LIMIT = 10
TREND_POINTS_LIMIT = 14

FAILED_STATUSES = ("FAILED", "ERROR")
CANCELED_STATUSES = ("CANCELED", "CANCELLED", "KILLED", "TIMEOUT")
ABNORMAL_STATUSES = FAILED_STATUSES + CANCELED_STATUSES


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


def percentile(values: list[float], q: float) -> float | None:
    """Linear-interpolated percentile (q in [0, 1]) rounded to 2 decimal places."""
    if not values:
        return None
    s = sorted(float(v) for v in values)
    if len(s) == 1:
        return round(s[0], 2)
    q = max(0.0, min(1.0, float(q)))
    pos = (len(s) - 1) * q
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return round(s[lo], 2)
    frac = pos - lo
    return round(s[lo] + (s[hi] - s[lo]) * frac, 2)


# ---- Guandata Job-Engine / Spark Error Fingerprint Library ----

_ERROR_FINGERPRINTS: list[tuple[str, re.Pattern[str], dict[str, Any]]] = [
    (
        "NUM_ROWS_LIMIT",
        re.compile(r"numRows\s+limit|exceed(?:ed|s)?\s+.*5,?000,?000,?000|50\s*亿行", re.I),
        {
            "category": "skew",
            "label": "行数超上限（>50亿行）",
            "tone": "bad",
            "probeAction": True,
            "cause": "触发观远 Job-Engine 单任务 50 亿行硬上限熔断，几乎必为非唯一键多对多 JOIN 严重发散。",
            "suggestion": "立即点击运行「线上数据探针」核查大表 JOIN Key 重复倍率，先在子查询按关联键去重或预聚合后再关联。",
        },
    ),
    (
        "SHUFFLE_BYTES_LIMIT",
        re.compile(r"shuffle\s*bytes\s*limit|exceed(?:ed|s)?\s+.*shuffle.*bytes|shuffle\s*write.*limit", re.I),
        {
            "category": "shuffle",
            "label": "Shuffle 超上限（>200GB）",
            "tone": "bad",
            "probeAction": False,
            "cause": "单次任务 Shuffle 数据量突破观远引擎上限（默认 200GB），常由宽表多路大表 JOIN、大表窗口排序或高基数聚合触发。",
            "suggestion": "重点检查下方 SortMergeJoin / Exchange / 宽表 Window 步骤：先裁剪无用列、前置过滤条件并拆分超宽多路关联。",
        },
    ),
    (
        "COLLECT_TOO_MANY_ELEMENTS",
        re.compile(r"too\s+many\s+elements\s+in\s+collect_(?:set|list)|collect_(?:set|list).*(?:limit|overflow)", re.I),
        {
            "category": "skew",
            "label": "collect_set/list 元素超限",
            "tone": "bad",
            "probeAction": False,
            "cause": "分组内调用 collect_set / collect_list 收集过多元素，超出单 Task 集合容量与内存上限。",
            "suggestion": "检查分组键是否过粗或存在 NULL/空串热点；先过滤去重、细化分组粒度，或避免对高基数明细列做全量集合收集。",
        },
    ),
    (
        "DATA_OR_EXPR_LOGIC_ERROR",
        re.compile(
            r"illegal\s+sequence\s+boundaries|long\s+overflow|numberformatexception|"
            r"datetimeparseexception|cannot\s+cast|invalid\s+input\s+syntax|"
            r"division\s+by\s+zero|arrayindexoutofbounds|sparkarithmeticexception",
            re.I,
        ),
        {
            "category": "data_error",
            "label": "脏数据 / 表达式异常",
            "tone": "warn",
            "probeAction": False,
            "cause": "属于源表脏数据（如异常日期、超界数值）或 SEQUENCE/类型转换表达式逻辑错，并非纯 SQL 性能瓶颈。",
            "suggestion": "先在源表排查极端日期或非法字符，改用容错转换（CASE / TRY_CAST）与边界保护，避免误按性能问题重构 SQL。",
        },
    ),
    (
        "CLUSTER_MEM_OR_DISK_OOM",
        re.compile(
            r"unable\s+to\s+acquire\s+\d+\s+bytes\s+of\s+memory|unable\s+to\s+acquire.*memory.*got\s+0|"
            r"no\s+space\s+left\s+on\s+device|outofmemoryerror|gc\s+overhead\s+limit|"
            r"java\s+heap\s+space|cannot\s+allocate\s+memory|disk\s+space",
            re.I,
        ),
        {
            "category": "cluster",
            "label": "集群内存 / 磁盘溢写耗尽",
            "tone": "bad",
            "probeAction": False,
            "cause": "集群 Executor 内存不足或宿主机磁盘被 Shuffle/Spill 写满，与高峰并发抢占和宿主机磁盘余量高度相关。",
            "suggestion": "优先错峰至夜间低峰（22:00–08:00）并关注宿主机磁盘余量；同步排查本 ETL 宽表透传、重度 Spill 或单键数据倾斜。",
        },
    ),
    (
        "ENGINE_OR_STORAGE_FAULT",
        re.compile(
            r"engine\s+lost|sparkcontext\s+was\s+shut\s+down|executorlostfailure|"
            r"checksum\s+error|file\s+does\s+not\s+exist|fetchfailedexception|"
            r"rpcendpoint|connection\s+refused",
            re.I,
        ),
        {
            "category": "cluster",
            "label": "引擎失联 / 存储读取异常",
            "tone": "bad",
            "probeAction": False,
            "cause": "观远 Job-Engine 进程异常重启、Executor 失联或底层存储文件校验/读取失败。",
            "suggestion": "核对是否偶发集群波动或固定步骤内存爆掉导致 Executor 被杀；若反复在同一步出现，请按数据倾斜与内存溢写排查。",
        },
    ),
    (
        "TIMEOUT_OR_MANUAL_CANCEL",
        re.compile(r"timeout|timed\s*out|cancel(?:ed|led)|killed|超时|手动取消|任务取消", re.I),
        {
            "category": "timeout",
            "label": "超时熔断 / 被取消",
            "tone": "warn",
            "probeAction": False,
            "cause": "任务运行或排队超过引擎超时阈值被系统自动熔断，或由人工取消。",
            "suggestion": "结合排队占比与平均并行度区分「高峰排队超时」与「执行长尾倾斜卡死」，分别做错峰或 SQL 调优。",
        },
    ),
]


def match_job_engine_error(message: str | None, task_status: str | None = None) -> dict[str, Any]:
    """Match a raw Guandata task error message against the Job-Engine / Spark error fingerprint library."""
    msg = (message or "").strip()
    st = str(task_status or "").upper()
    if msg:
        for code, pat, meta in _ERROR_FINGERPRINTS:
            if pat.search(msg):
                return {"code": code, **meta}
    if st in CANCELED_STATUSES:
        for code, _pat, meta in _ERROR_FINGERPRINTS:
            if code == "TIMEOUT_OR_MANUAL_CANCEL":
                return {"code": code, **meta}
    return {
        "code": "UNKNOWN_FAILURE",
        "category": "unknown",
        "label": "运行失败（待核日志）",
        "tone": "bad",
        "probeAction": False,
        "cause": "任务执行失败且未命中已知 Job-Engine 硬限指纹，请查看原始报错日志定位具体字段或语法原因。",
        "suggestion": "展开原始报错信息，核对上游表结构变更、字段缺失、权限或方言语法异常。",
    }


def _extract_best_error_message(contents: list[dict[str, Any]]) -> str:
    """Pick the most informative error/diagnostic message from `/api/task/guandata/{taskId}/detail` contents."""
    msgs: list[tuple[int, str]] = []
    for idx, row in enumerate(contents or []):
        if not isinstance(row, dict):
            continue
        raw = str(row.get("message") or "").strip()
        if not raw:
            continue
        st = str(row.get("taskStatus") or "").upper()
        score = 0
        # Highest priority: matches a known engine fingerprint
        for code, pat, _meta in _ERROR_FINGERPRINTS:
            if code != "TIMEOUT_OR_MANUAL_CANCEL" and pat.search(raw):
                score += 100
                break
        if st in FAILED_STATUSES:
            score += 40
        elif st in CANCELED_STATUSES:
            score += 30
        if re.search(r"exception|error|failed|limit|overflow|cancelled|canceled|失败|异常|超时", raw, re.I):
            score += 25
        # Prefer later entries on ties (root failure usually logged near the end)
        msgs.append((score * 1000 + idx, raw))
    if not msgs:
        return ""
    msgs.sort(key=lambda x: x[0], reverse=True)
    return msgs[0][1][:2000]


async def fetch_task_error_detail(
    client: GuanClient,
    db: Database,
    task_id: str,
    *,
    flow_id: str = "",
    task_status: str = "",
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Fetch and permanently cache one failed/canceled task's process error log and Job-Engine fingerprint."""
    tid = str(task_id or "").strip()
    if not tid:
        return {
            "taskId": "",
            "flowId": flow_id,
            "taskStatus": task_status,
            "rawMessage": "",
            "fingerprint": match_job_engine_error("", task_status=task_status),
            "cached": False,
            "fetchedAt": None,
            "error": "缺少 taskId",
        }

    if not force_refresh:
        hit = db.one("SELECT * FROM perf_task_error_cache WHERE task_id = ?", (tid,))
        if hit:
            try:
                fp = json.loads(hit["fingerprint_json"] or "{}")
            except ValueError:
                fp = match_job_engine_error(hit["raw_message"], task_status=hit["task_status"] or task_status)
            return {
                "taskId": tid,
                "flowId": hit["flow_id"] or flow_id,
                "taskStatus": hit["task_status"] or task_status,
                "rawMessage": hit["raw_message"] or "",
                "fingerprint": fp,
                "cached": True,
                "fetchedAt": hit["fetched_at"],
                "error": None,
            }

    try:
        raw = await client.json(
            "GET",
            f"/api/task/guandata/{tid}/detail",
            params={"limit": 200, "offset": 0},
            timeout=TASK_DETAIL_TIMEOUT_SEC,
        )
    except GuanError as e:
        return {
            "taskId": tid,
            "flowId": flow_id,
            "taskStatus": task_status,
            "rawMessage": "",
            "fingerprint": match_job_engine_error("", task_status=task_status),
            "cached": False,
            "fetchedAt": None,
            "error": f"拉取任务报错明细失败：{e.message}",
        }

    contents = raw.get("contents") if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
    msg = _extract_best_error_message(contents or [])
    fp = match_job_engine_error(msg, task_status=task_status)
    stamp = now()
    db.execute(
        """
        INSERT OR REPLACE INTO perf_task_error_cache(
            task_id, flow_id, task_status, raw_message, fingerprint_json, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        """,
        (tid, flow_id or "", task_status or "", msg, json.dumps(fp, ensure_ascii=False), stamp),
    )
    return {
        "taskId": tid,
        "flowId": flow_id,
        "taskStatus": task_status,
        "rawMessage": msg,
        "fingerprint": fp,
        "cached": False,
        "fetchedAt": stamp,
        "error": None,
    }


def _load_cached_task_errors(db: Database, task_ids: list[str]) -> dict[str, dict[str, Any]]:
    clean = [t for t in dict.fromkeys(str(x or "").strip() for x in task_ids) if t]
    if not clean:
        return {}
    out: dict[str, dict[str, Any]] = {}
    chunk = 200
    for i in range(0, len(clean), chunk):
        part = clean[i : i + chunk]
        ph = ",".join("?" * len(part))
        for r in db.all(
            f"SELECT task_id, raw_message, fingerprint_json, fetched_at FROM perf_task_error_cache WHERE task_id IN ({ph})",
            part,
        ):
            try:
                fp = json.loads(r["fingerprint_json"] or "{}")
            except ValueError:
                fp = {}
            out[r["task_id"]] = {
                "rawMessage": r["raw_message"] or "",
                "fingerprint": fp or None,
                "fetchedAt": r["fetched_at"],
            }
    return out


async def enrich_runs_with_errors(
    client: GuanClient | None,
    db: Database,
    runs: list[dict[str, Any]],
    *,
    flow_id: str = "",
    max_fetch: int = 3,
    fetch_missing: bool = True,
) -> dict[str, Any] | None:
    """Attach cached (and optionally fetched for newest <= max_fetch) error details/fingerprints to abnormal runs."""
    if not runs:
        return None
    abnormal = [r for r in runs if str(r.get("status") or "").upper() in ABNORMAL_STATUSES and r.get("taskId")]
    if not abnormal:
        return None

    cached_map = _load_cached_task_errors(db, [str(r["taskId"]) for r in abnormal])
    # Sort newest first for fetching priority
    abnormal_newest = sorted(abnormal, key=lambda x: str(x.get("submitTime") or ""), reverse=True)
    to_fetch: list[dict[str, Any]] = []
    for r in abnormal_newest:
        tid = str(r["taskId"])
        if tid in cached_map:
            info = cached_map[tid]
            r["errorMessage"] = (info["rawMessage"] or "")[:280] or None
            r["errorFingerprint"] = info["fingerprint"]
        elif fetch_missing and client is not None and len(to_fetch) < max_fetch:
            to_fetch.append(r)

    if to_fetch and client is not None:
        sem = asyncio.Semaphore(2)

        async def _one(run_row: dict[str, Any]):
            async with sem:
                det = await fetch_task_error_detail(
                    client,
                    db,
                    str(run_row["taskId"]),
                    flow_id=flow_id or str(run_row.get("objectId") or ""),
                    task_status=str(run_row.get("status") or ""),
                )
                if not det.get("error"):
                    run_row["errorMessage"] = (det.get("rawMessage") or "")[:280] or None
                    run_row["errorFingerprint"] = det.get("fingerprint")

        await asyncio.gather(*(_one(r) for r in to_fetch))

    for r in abnormal_newest:
        fp = r.get("errorFingerprint")
        if isinstance(fp, dict) and fp.get("code"):
            return {
                **fp,
                "taskId": r.get("taskId"),
                "submitTime": r.get("submitTime"),
                "rawMessage": r.get("errorMessage") or "",
            }
    return None


# ---- Single-run parser, 24h platform peak profile, and online triage ----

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

    submit_hour: int | None = sub_dt.astimezone(CST).hour if sub_dt is not None else None

    return {
        "taskId": r.get("taskId"),
        "objectId": r.get("objectId"),
        "objectName": r.get("objectName"),
        "status": status,
        "userName": r.get("userName"),
        "submitTime": r.get("submitTime"),
        "runningTime": r.get("runningTime"),
        "finishedTime": r.get("finishedTime"),
        "submitHour": submit_hour,
        "durationSec": total_wall_sec,
        "execSec": exec_sec,
        "queueSec": queue_sec,
        "queueRatio": queue_ratio,
        "cpuTimeSec": cpu_sec,
        "parallelism": parallelism,
    }


def _format_hour_ranges(hours: list[int]) -> str:
    if not hours:
        return "暂无显著高峰"
    hs = sorted(set(int(h) % 24 for h in hours))
    ranges: list[tuple[int, int]] = []
    start = prev = hs[0]
    for h in hs[1:]:
        if h == prev + 1:
            prev = h
        else:
            ranges.append((start, prev))
            start = prev = h
    ranges.append((start, prev))
    parts = [f"{a:02d}:00–{(b + 1) % 24:02d}:00" for a, b in ranges]
    return "、".join(parts)


def build_hourly_profile(parsed_runs: list[dict[str, Any]], days: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Aggregate all platform tasks into 24 hourly buckets and dynamically detect peak congestion windows."""
    buckets: list[dict[str, Any]] = [
        {
            "hour": h,
            "label": f"{h:02d}:00",
            "taskCount": 0,
            "failCount": 0,
            "_q_sum": 0.0,
            "_q_cnt": 0,
            "_qr_sum": 0.0,
            "_qr_cnt": 0,
            "_ex_sum": 0.0,
            "_ex_cnt": 0,
            "totalExecSec": 0.0,
            "totalCpuSec": 0.0,
        }
        for h in range(24)
    ]

    for r in parsed_runs:
        h = r.get("submitHour")
        if h is None or not (0 <= h <= 23):
            dt = parse_iso_dt(r.get("submitTime"))
            if dt is None:
                continue
            h = dt.astimezone(CST).hour
        b = buckets[h]
        b["taskCount"] += 1
        if str(r.get("status") or "").upper() in ABNORMAL_STATUSES:
            b["failCount"] += 1
        if r.get("queueSec") is not None:
            b["_q_sum"] += float(r["queueSec"])
            b["_q_cnt"] += 1
        if r.get("queueRatio") is not None:
            b["_qr_sum"] += float(r["queueRatio"])
            b["_qr_cnt"] += 1
        if r.get("execSec") is not None:
            ex = float(r["execSec"])
            b["_ex_sum"] += ex
            b["_ex_cnt"] += 1
            b["totalExecSec"] += ex
        if r.get("cpuTimeSec") is not None and float(r["cpuTimeSec"]) > 0:
            b["totalCpuSec"] += float(r["cpuTimeSec"])

    profile: list[dict[str, Any]] = []
    total_cpu_all = 0.0
    total_tasks_all = 0
    for b in buckets:
        avg_q = round(b["_q_sum"] / b["_q_cnt"], 1) if b["_q_cnt"] else 0.0
        avg_qr = round(b["_qr_sum"] / b["_qr_cnt"], 3) if b["_qr_cnt"] else 0.0
        avg_ex = round(b["_ex_sum"] / b["_ex_cnt"], 1) if b["_ex_cnt"] else 0.0
        tot_cpu = round(b["totalCpuSec"], 1)
        tot_ex = round(b["totalExecSec"], 1)
        total_cpu_all += tot_cpu
        total_tasks_all += b["taskCount"]
        profile.append(
            {
                "hour": b["hour"],
                "label": b["label"],
                "taskCount": b["taskCount"],
                "failCount": b["failCount"],
                "avgQueueSec": avg_q,
                "avgQueueRatio": avg_qr,
                "avgExecSec": avg_ex,
                "totalExecSec": tot_ex,
                "totalCpuSec": tot_cpu,
                "totalCpuHours": round(tot_cpu / 3600.0, 2),
            }
        )

    # Dynamic peak hour scoring: combine queue wait, CPU share, and task volume
    max_q = max((p["avgQueueSec"] for p in profile), default=0.0) or 1.0
    max_cpu = max((p["totalCpuSec"] for p in profile), default=0.0) or 1.0
    max_cnt = max((p["taskCount"] for p in profile), default=0) or 1

    scored = []
    for p in profile:
        if p["taskCount"] <= 0:
            continue
        pressure = (
            0.45 * (p["avgQueueSec"] / max_q if p["avgQueueSec"] > 0 else 0.0)
            + 0.35 * (p["totalCpuSec"] / max_cpu)
            + 0.20 * (p["taskCount"] / max_cnt)
        )
        scored.append((pressure, p["hour"]))
    scored.sort(key=lambda x: (-x[0], x[1]))

    peak_hours: list[int] = []
    if scored:
        top_score = scored[0][0]
        for sc, hr in scored:
            if sc >= top_score * 0.60 and len(peak_hours) < 4:
                peak_hours.append(hr)
        peak_hours.sort()

    peak_set = set(peak_hours)
    peak_tasks = sum(p["taskCount"] for p in profile if p["hour"] in peak_set)
    peak_cpu = sum(p["totalCpuSec"] for p in profile if p["hour"] in peak_set)
    peak_q_num = sum(p["avgQueueSec"] * p["taskCount"] for p in profile if p["hour"] in peak_set)
    peak_avg_q = round(peak_q_num / peak_tasks, 1) if peak_tasks else 0.0
    peak_cpu_pct = round((peak_cpu / total_cpu_all) * 100.0, 1) if total_cpu_all > 0 else 0.0
    peak_task_pct = round((peak_tasks / total_tasks_all) * 100.0, 1) if total_tasks_all > 0 else 0.0
    total_cpu_hours = round(total_cpu_all / 3600.0, 1)
    peak_label = _format_hour_ranges(peak_hours)

    if total_tasks_all == 0:
        summary_text = f"近 {days} 天暂无平台 ETL 运行记录"
    else:
        q_txt = f"均排队 {peak_avg_q / 60:.1f}m" if peak_avg_q >= 60 else f"均排队 {peak_avg_q:.0f}s"
        summary_text = (
            f"近 {days} 天共 {total_tasks_all:,} 次运行 · 消耗 {total_cpu_hours:.1f} CPU 核时 · "
            f"平台高峰 {peak_label}（{q_txt} · 占总 CPU {peak_cpu_pct:.0f}%）"
        )

    peak_summary = {
        "days": days,
        "totalTasks": total_tasks_all,
        "totalPlatformCpuHours": total_cpu_hours,
        "peakHours": peak_hours,
        "peakLabel": peak_label,
        "peakAvgQueueSec": peak_avg_q,
        "peakCpuSharePct": peak_cpu_pct,
        "peakTaskSharePct": peak_task_pct,
        "summaryText": summary_text,
    }
    return profile, peak_summary


def get_cached_peak_summary(db: Database) -> dict[str, Any] | None:
    """Return latest cached platform 24h peakSummary from perf_online_cache (zero network call)."""
    row = db.one(
        "SELECT payload_json FROM perf_online_cache WHERE scope_key LIKE 'leaderboard:%' ORDER BY fetched_at DESC LIMIT 1"
    )
    if not row:
        return None
    try:
        payload = json.loads(row["payload_json"] or "{}")
    except ValueError:
        return None
    ps = payload.get("peakSummary") if isinstance(payload, dict) else None
    return ps if isinstance(ps, dict) and ps.get("peakHours") else None


def _compute_peak_ratios(runs: list[dict[str, Any]], peak_hours: list[int] | None = None) -> tuple[float, float]:
    """Return (daytime_peak_ratio [08:00-22:00], dynamic_peak_hit_ratio)."""
    hours: list[int] = []
    for r in runs:
        h = r.get("submitHour")
        if h is None:
            dt = parse_iso_dt(r.get("submitTime"))
            if dt is not None:
                h = dt.astimezone(CST).hour
        if h is not None and 0 <= h <= 23:
            hours.append(int(h))
    if not hours:
        return 0.0, 0.0
    daytime_cnt = sum(1 for h in hours if 8 <= h < 22)
    peak_set = set(peak_hours or [])
    peak_cnt = sum(1 for h in hours if h in peak_set) if peak_set else 0
    return round(daytime_cnt / len(hours), 3), round(peak_cnt / len(hours), 3)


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
    p90_exec_sec: float | None = None,
    p50_exec_sec: float | None = None,
    total_exec_sec: float | None = None,
    total_cpu_sec: float | None = None,
    runs_per_day: float | None = None,
    daytime_peak_ratio: float | None = None,
    peak_label: str | None = None,
    latest_error_fp: dict[str, Any] | None = None,
) -> dict[str, str]:
    """Produce first-order online bottleneck triage separating failures/fingerprints, high-frequency cascade storms,
    P90 skew/serial bottlenecks, dynamic queue congestion, and heavy compute scans.
    """
    unstable_rate = (failed_count + canceled_count) / total_count if total_count > 0 else 0.0
    ex = float(p90_exec_sec if p90_exec_sec is not None else (avg_exec_sec or 0.0))
    ex_label = "P90 纯执行" if p90_exec_sec is not None else "均值纯执行"
    q = float(avg_queue_sec or 0.0)
    qr = float(avg_queue_ratio or 0.0)
    cpu = float(avg_cpu_sec or 0.0)
    tot_exec = float(total_exec_sec or 0.0)
    tot_cpu = float(total_cpu_sec or 0.0)
    rpd = float(runs_per_day or 0.0)
    vol_ratio = (
        round(float(p90_exec_sec) / max(float(p50_exec_sec), 1.0), 2)
        if isinstance(p90_exec_sec, (int, float))
        and isinstance(p50_exec_sec, (int, float))
        and p50_exec_sec >= 5.0
        else None
    )

    queue_note = f"（另叠加均值 {q / 60:.1f} 分钟排队，占 {qr * 100:.0f}%）" if (qr >= 0.25 and q >= 120) else ""
    vol_note = f"，P90/P50 波动 {vol_ratio:.1f}x" if (vol_ratio is not None and vol_ratio >= 2.2) else ""
    freq_note = f"，日均高频触发 {rpd:.1f} 次" if rpd >= 4.0 else ""

    if unstable_rate >= 0.20 and (failed_count + canceled_count) >= 1:
        fp_prefix = ""
        if isinstance(latest_error_fp, dict) and latest_error_fp.get("label"):
            fp_prefix = f"命中「{latest_error_fp['label']}」："
        return {
            "kind": "timeout_or_unstable",
            "label": "易超时/失败",
            "tone": "bad",
            "detail": (
                f"{fp_prefix}近周期 {total_count} 次运行中失败 {failed_count} 次、取消/超时 {canceled_count} 次"
                f"（异常率 {unstable_rate * 100:.0f}%），{ex_label} {ex / 60:.1f} 分钟{queue_note}。"
            ),
        }

    # High-frequency / cascade storm (moderate single-run duration, huge cumulative footprint)
    if rpd >= 4.0 and (tot_exec >= 900 or tot_cpu >= 1800) and ex < 600:
        cpu_h_txt = f"、累计消耗 {tot_cpu / 3600:.1f} CPU 核时" if tot_cpu >= 360 else ""
        return {
            "kind": "high_frequency_cascade",
            "label": "高频/级联风暴",
            "tone": "warn",
            "detail": (
                f"日均触发 {rpd:.1f} 次（周期共 {total_count} 次），单次 {ex_label} {ex / 60:.1f} 分钟，"
                f"但周期累计纯执行已达 {tot_exec / 60:.1f} 分钟{cpu_h_txt}；优先降频、合并上游触发或解耦级联，收益高于盲目改 SQL。"
            ),
        }

    if ex >= 300 and avg_parallelism is not None and avg_parallelism <= 4.0:
        return {
            "kind": "skew_or_serial",
            "label": "疑似倾斜/单核",
            "tone": "bad" if ex >= 1200 else "warn",
            "detail": (
                f"{ex_label} {ex / 60:.1f} 分钟{vol_note}{freq_note}，但平均仅用到 {avg_parallelism:.1f} 个 CPU 核，"
                f"强指向数据倾斜、单分区窗口排序或嵌套循环长尾{queue_note}。"
            ),
        }

    if qr >= 0.30 and q >= 120:
        peak_hint = f"平台高峰时段（{peak_label}）" if peak_label else "平台调度高峰"
        day_hint = (
            f"（{daytime_peak_ratio * 100:.0f}% 运行落在白天 08:00–22:00）"
            if daytime_peak_ratio is not None and daytime_peak_ratio >= 0.5
            else ""
        )
        return {
            "kind": "queue_bound",
            "label": "排队主导",
            "tone": "warn",
            "detail": (
                f"平均排队 {q / 60:.1f} 分钟（占总耗时 {qr * 100:.0f}%），{ex_label}仅 {ex / 60:.1f} 分钟；"
                f"主要受{peak_hint}队列争抢影响{day_hint}，建议优先错峰到夜间低峰（22:00–08:00）。"
            ),
        }

    if ex >= 300 or cpu >= 3600 or tot_cpu >= 14400:
        par_txt = f"（平均并行 {avg_parallelism:.1f} 核，总 CPU {tot_cpu / 3600:.1f} 核时）" if (avg_parallelism and tot_cpu > 0) else (
            f"（平均并行 {avg_parallelism:.1f} 核，单次 CPU {cpu:.0f}s）" if avg_parallelism else ""
        )
        return {
            "kind": "compute_scan_heavy",
            "label": "高算力扫描",
            "tone": "warn" if (ex >= 900 or tot_cpu >= 28800) else "info",
            "detail": (
                f"{ex_label} {ex / 60:.1f} 分钟{vol_note}{freq_note}{par_txt}，集群并行度尚可但总计算与 Shuffle 体量偏大，"
                f"建议重点做过滤前移、宽表裁剪、去重复扫描与增量改造{queue_note}。"
            ),
        }

    return {
        "kind": "healthy",
        "label": "执行平稳",
        "tone": "ok",
        "detail": (
            f"{ex_label} {ex:.1f} 秒"
            + (f"，平均排队 {q:.1f} 秒" if q > 0 else "")
            + (f"，平均并行 {avg_parallelism:.1f} 核" if avg_parallelism else "")
            + "，线上运行状态平稳。"
        ),
    }


def _aggregate_run_metrics(
    runs: list[dict[str, Any]],
    *,
    days: int,
    peak_summary: dict[str, Any] | None = None,
    latest_error_fp: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute unified P50/P90/Max, volatility, total CPU/exec, frequency, peak ratio, trend, and triage."""
    finished = [r for r in runs if r["status"] == "FINISHED"]
    failed_cnt = sum(1 for r in runs if r["status"] in FAILED_STATUSES)
    canceled_cnt = sum(1 for r in runs if r["status"] in CANCELED_STATUSES)
    success_cnt = len(finished)
    unstable_rate = round((failed_cnt + canceled_cnt) / len(runs), 3) if runs else 0.0

    stat_pool = finished if finished else runs
    valid_wall = [r["durationSec"] for r in stat_pool if r["durationSec"] is not None]
    valid_exec = [r["execSec"] for r in stat_pool if r["execSec"] is not None]
    valid_queue = [r["queueSec"] for r in runs if r["queueSec"] is not None]
    valid_qratio = [r["queueRatio"] for r in runs if r["queueRatio"] is not None]
    valid_cpu = [r["cpuTimeSec"] for r in finished if r["cpuTimeSec"] is not None and r["cpuTimeSec"] > 0]
    valid_par = [r["parallelism"] for r in finished if r["parallelism"] is not None]

    # Cumulative cost counts ALL runs with recorded execution/CPU (even long failed/canceled runs consume cluster!)
    all_exec = [r["execSec"] for r in runs if r["execSec"] is not None and r["execSec"] > 0]
    all_cpu = [r["cpuTimeSec"] for r in runs if r["cpuTimeSec"] is not None and r["cpuTimeSec"] > 0]

    avg_wall = round(sum(valid_wall) / len(valid_wall), 2) if valid_wall else None
    max_wall = max(valid_wall) if valid_wall else None
    avg_exec = round(sum(valid_exec) / len(valid_exec), 2) if valid_exec else None
    p50_exec = percentile(valid_exec, 0.50)
    p90_exec = percentile(valid_exec, 0.90)
    max_exec = max(valid_exec) if valid_exec else None
    volatility = (
        round(p90_exec / max(p50_exec, 1.0), 2)
        if len(valid_exec) >= 3 and p90_exec is not None and p50_exec is not None and p50_exec >= 5.0
        else None
    )

    avg_queue = round(sum(valid_queue) / len(valid_queue), 2) if valid_queue else None
    p90_queue = percentile(valid_queue, 0.90)
    avg_qratio = round(sum(valid_qratio) / len(valid_qratio), 3) if valid_qratio else None
    avg_cpu = round(sum(valid_cpu) / len(valid_cpu), 2) if valid_cpu else None
    p90_cpu = percentile(valid_cpu, 0.90)
    avg_par = round(sum(valid_par) / len(valid_par), 2) if valid_par else None

    total_exec = round(sum(all_exec), 2) if all_exec else 0.0
    total_cpu = round(sum(all_cpu), 2) if all_cpu else 0.0
    runs_per_day = round(len(runs) / max(days, 1), 2) if runs else 0.0

    peak_hours = (peak_summary or {}).get("peakHours") if isinstance(peak_summary, dict) else None
    peak_label = (peak_summary or {}).get("peakLabel") if isinstance(peak_summary, dict) else None
    daytime_ratio, peak_hit_ratio = _compute_peak_ratios(runs, peak_hours)

    # Chronological mini sparkline (oldest -> newest, up to TREND_POINTS_LIMIT)
    chron = list(reversed(runs[:TREND_POINTS_LIMIT]))
    exec_trend = [round(float(r["execSec"]), 1) for r in chron if r.get("execSec") is not None]

    triage = (
        classify_online_triage(
            avg_exec_sec=avg_exec,
            avg_queue_sec=avg_queue,
            avg_queue_ratio=avg_qratio,
            avg_cpu_sec=avg_cpu,
            avg_parallelism=avg_par,
            failed_count=failed_cnt,
            canceled_count=canceled_cnt,
            total_count=len(runs),
            p90_exec_sec=p90_exec,
            p50_exec_sec=p50_exec,
            total_exec_sec=total_exec,
            total_cpu_sec=total_cpu,
            runs_per_day=runs_per_day,
            daytime_peak_ratio=daytime_ratio,
            peak_label=peak_label,
            latest_error_fp=latest_error_fp,
        )
        if runs
        else None
    )

    return {
        "avgDurationSec": avg_wall,
        "maxDurationSec": max_wall,
        "avgExecSec": avg_exec,
        "p50ExecSec": p50_exec,
        "p90ExecSec": p90_exec,
        "maxExecSec": max_exec,
        "volatilityRatio": volatility,
        "avgQueueSec": avg_queue,
        "p90QueueSec": p90_queue,
        "avgQueueRatio": avg_qratio,
        "avgCpuTimeSec": avg_cpu,
        "p90CpuTimeSec": p90_cpu,
        "totalExecSec": total_exec,
        "totalCpuTimeSec": total_cpu,
        "avgParallelism": avg_par,
        "runCount": len(runs),
        "runsPerDay": runs_per_day,
        "successCount": success_cnt,
        "failedCount": failed_cnt,
        "canceledCount": canceled_cnt,
        "unstableRate": unstable_rate,
        "daytimePeakRatio": daytime_ratio,
        "peakHourHitRatio": peak_hit_ratio,
        "peakHoursLabel": peak_label,
        "execTrend": exec_trend,
        "latestErrorFingerprint": latest_error_fp,
        "triage": triage,
    }


def analyze_online_runs(
    raw_rows: list[dict[str, Any]],
    *,
    flow_id: str,
    flow_name: str,
    days: int,
    peak_summary: dict[str, Any] | None = None,
    latest_error_fp: dict[str, Any] | None = None,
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
    # Keep full period stats (capped at 200 to prevent pathological memory) while returning <=20 recent runs for charts
    period_runs = parsed[:200]
    recent = parsed[:20]

    agg = _aggregate_run_metrics(
        period_runs,
        days=days,
        peak_summary=peak_summary,
        latest_error_fp=latest_error_fp,
    )

    return {
        "available": True,
        "error": None,
        "days": days,
        "matchMode": match_mode,
        "latest": recent[0] if recent else None,
        **agg,
        "fetchedAt": now(),
        "runs": list(reversed(recent)),  # chronological for trend charts
    }


def _empty_online_history(days: int, error: str) -> dict[str, Any]:
    return {
        "available": False,
        "error": error,
        "days": days,
        "matchMode": "none",
        "latest": None,
        "avgDurationSec": None,
        "maxDurationSec": None,
        "avgExecSec": None,
        "p50ExecSec": None,
        "p90ExecSec": None,
        "maxExecSec": None,
        "volatilityRatio": None,
        "avgQueueSec": None,
        "p90QueueSec": None,
        "avgQueueRatio": None,
        "avgCpuTimeSec": None,
        "p90CpuTimeSec": None,
        "totalExecSec": 0.0,
        "totalCpuTimeSec": 0.0,
        "avgParallelism": None,
        "runCount": 0,
        "runsPerDay": 0.0,
        "successCount": 0,
        "failedCount": 0,
        "canceledCount": 0,
        "unstableRate": 0.0,
        "daytimePeakRatio": 0.0,
        "peakHourHitRatio": 0.0,
        "peakHoursLabel": None,
        "execTrend": [],
        "latestErrorFingerprint": None,
        "triage": None,
        "runs": [],
    }


async def fetch_etl_online_history(
    client: GuanClient,
    db: Database,
    flow_id: str,
    flow_name: str,
    *,
    days: int = 14,
    refresh: bool = False,
    enrich_errors: bool = True,
) -> dict[str, Any]:
    """Fetch and cache single-ETL Guandata ops history with P50/P90, dynamic peak, and failed-task fingerprints."""
    days = max(1, min(60, int(days)))
    scope_key = f"flow:{flow_id}:{days}"
    peak_summary = get_cached_peak_summary(db)

    if not refresh:
        cached = db.one("SELECT payload_json, fetched_at FROM perf_online_cache WHERE scope_key = ?", (scope_key,))
        if cached and _is_fresh(cached["fetched_at"], ONLINE_FLOW_CACHE_TTL_SEC):
            try:
                payload = json.loads(cached["payload_json"] or "{}")
                if payload.get("available"):
                    # Ensure cached payload has new P90/fingerprint fields; upgrade seamlessly if old schema
                    if "p90ExecSec" in payload:
                        if enrich_errors and payload.get("runs"):
                            latest_fp = await enrich_runs_with_errors(
                                client, db, payload["runs"], flow_id=flow_id, max_fetch=3, fetch_missing=True
                            )
                            if latest_fp and not payload.get("latestErrorFingerprint"):
                                payload["latestErrorFingerprint"] = latest_fp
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
        return _empty_online_history(days, f"观远线上运维历史暂不可用：{e.message}")

    if not isinstance(raw, list):
        return _empty_online_history(days, "观远运维历史返回格式非列表")

    result = analyze_online_runs(raw, flow_id=flow_id, flow_name=flow_name, days=days, peak_summary=peak_summary)
    if enrich_errors and result.get("runs"):
        latest_fp = await enrich_runs_with_errors(
            client, db, result["runs"], flow_id=flow_id, max_fetch=3, fetch_missing=True
        )
        if latest_fp:
            result["latestErrorFingerprint"] = latest_fp
            # Re-run triage text with matched error fingerprint so headline & online card show exact root cause
            if result.get("runCount"):
                result["triage"] = classify_online_triage(
                    avg_exec_sec=result.get("avgExecSec"),
                    avg_queue_sec=result.get("avgQueueSec"),
                    avg_queue_ratio=result.get("avgQueueRatio"),
                    avg_cpu_sec=result.get("avgCpuTimeSec"),
                    avg_parallelism=result.get("avgParallelism"),
                    failed_count=int(result.get("failedCount") or 0),
                    canceled_count=int(result.get("canceledCount") or 0),
                    total_count=int(result.get("runCount") or 0),
                    p90_exec_sec=result.get("p90ExecSec"),
                    p50_exec_sec=result.get("p50ExecSec"),
                    total_exec_sec=result.get("totalExecSec"),
                    total_cpu_sec=result.get("totalCpuTimeSec"),
                    runs_per_day=result.get("runsPerDay"),
                    daytime_peak_ratio=result.get("daytimePeakRatio"),
                    peak_label=result.get("peakHoursLabel"),
                    latest_error_fp=latest_fp,
                )
    result["cached"] = False
    db.execute(
        "INSERT OR REPLACE INTO perf_online_cache(scope_key, days, payload_json, fetched_at) VALUES (?, ?, ?, ?)",
        (scope_key, days, json.dumps(result, ensure_ascii=False), result["fetchedAt"]),
    )
    return result


# ---- Local Downstream ETL Count, Atlas Card Verification, and Governance ROI 4-Quadrant ----

def _parse_output_ds_ids(outputs_json: str | None) -> list[str]:
    try:
        arr = json.loads(outputs_json or "[]")
    except ValueError:
        return []
    out: list[str] = []
    for item in arr if isinstance(arr, list) else []:
        if isinstance(item, dict):
            ds_id = str(item.get("dsId") or item.get("outputDsId") or "").strip()
        elif isinstance(item, str):
            ds_id = item.strip()
        else:
            ds_id = ""
        if ds_id and ds_id not in out:
            out.append(ds_id)
    return out


def compute_local_downstream_map(db: Database) -> dict[str, dict[str, Any]]:
    """Compute output dataset count & downstream ETL consumer count for every ETL purely from local SQLite."""
    consumers_by_ds: dict[str, set[str]] = {}
    for r in db.all("SELECT ds_id, flow_id FROM etl_inputs"):
        ds_id = str(r["ds_id"] or "").strip()
        fid = str(r["flow_id"] or "").strip()
        if ds_id and fid:
            consumers_by_ds.setdefault(ds_id, set()).add(fid)

    # Prefer perf_etl_catalog.outputs_json when richer, fall back to etl_flows.outputs_json
    cat_outputs: dict[str, list[str]] = {}
    for r in db.all("SELECT flow_id, outputs_json FROM perf_etl_catalog"):
        ids = _parse_output_ds_ids(r["outputs_json"])
        if ids:
            cat_outputs[r["flow_id"]] = ids

    result: dict[str, dict[str, Any]] = {}
    for r in db.all("SELECT flow_id, outputs_json FROM etl_flows"):
        fid = r["flow_id"]
        out_ids = cat_outputs.get(fid) or _parse_output_ds_ids(r["outputs_json"])
        downstream_flows: set[str] = set()
        for ds_id in out_ids:
            for c_fid in consumers_by_ds.get(ds_id, ()):
                if c_fid != fid:
                    downstream_flows.add(c_fid)
        result[fid] = {
            "outputCount": len(out_ids),
            "outputDsIds": out_ids,
            "downstreamEtlCount": len(downstream_flows),
        }

    # Include any synced ETL in perf_etl_catalog not present in etl_flows
    for fid, out_ids in cat_outputs.items():
        if fid in result:
            continue
        downstream_flows = set()
        for ds_id in out_ids:
            for c_fid in consumers_by_ds.get(ds_id, ()):
                if c_fid != fid:
                    downstream_flows.add(c_fid)
        result[fid] = {
            "outputCount": len(out_ids),
            "outputDsIds": out_ids,
            "downstreamEtlCount": len(downstream_flows),
        }
    return result


def load_downstream_cache_map(db: Database) -> dict[str, dict[str, Any]]:
    """Load cached resource-atlas downstream card/page counts with 24h freshness flag."""
    out: dict[str, dict[str, Any]] = {}
    for r in db.all("SELECT * FROM perf_downstream_cache"):
        out[r["flow_id"]] = {
            "flowId": r["flow_id"],
            "outputDsIds": _parse_output_ds_ids(r["output_ds_ids_json"]),
            "downstreamEtlCount": int(r["downstream_etls"] or 0),
            "downstreamDatasets": int(r["downstream_datasets"] or 0),
            "downstreamPages": int(r["downstream_pages"] or 0),
            "downstreamCards": int(r["downstream_cards"] or 0),
            "source": r["source"] or "atlas",
            "fetchedAt": r["fetched_at"],
            "fresh": _is_fresh(r["fetched_at"], DOWNSTREAM_CACHE_TTL_SEC),
            "cardVerified": True,
        }
    return out


async def fetch_etl_downstream_consumption(
    client: GuanClient,
    db: Database,
    flow_id: str,
    *,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Query Guandata resource-atlas for an ETL's output datasets (24h cached) to verify real card/page consumption."""
    local_map = compute_local_downstream_map(db)
    local_info = local_map.get(flow_id) or {"outputCount": 0, "outputDsIds": [], "downstreamEtlCount": 0}
    out_ids: list[str] = list(local_info["outputDsIds"])
    local_etls = int(local_info["downstreamEtlCount"])

    from .perf_writeback import load_flow_writeback_map

    wb_info = load_flow_writeback_map(db, {flow_id: local_info}).get(flow_id) or {
        "count": 0,
        "typeCounts": {},
        "tasks": [],
    }

    if not force_refresh:
        cached = db.one("SELECT * FROM perf_downstream_cache WHERE flow_id = ?", (flow_id,))
        if cached and _is_fresh(cached["fetched_at"], DOWNSTREAM_CACHE_TTL_SEC):
            return {
                "flowId": flow_id,
                "outputCount": len(out_ids) or len(_parse_output_ds_ids(cached["output_ds_ids_json"])),
                "outputDsIds": out_ids or _parse_output_ds_ids(cached["output_ds_ids_json"]),
                "downstreamEtlCount": max(local_etls, int(cached["downstream_etls"] or 0)),
                "downstreamDatasets": int(cached["downstream_datasets"] or 0),
                "downstreamPages": int(cached["downstream_pages"] or 0),
                "downstreamCards": int(cached["downstream_cards"] or 0),
                "downstreamWritebacks": int(wb_info["count"]),
                "writebackTypes": wb_info["typeCounts"],
                "writebackTasks": wb_info["tasks"],
                "cardVerified": True,
                "cached": True,
                "fetchedAt": cached["fetched_at"],
                "error": None,
            }

    if not out_ids:
        stamp = now()
        db.execute(
            """
            INSERT OR REPLACE INTO perf_downstream_cache(
                flow_id, output_ds_ids_json, downstream_etls, downstream_datasets,
                downstream_pages, downstream_cards, source, fetched_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (flow_id, "[]", local_etls, 0, 0, 0, "local_no_output", stamp),
        )
        return {
            "flowId": flow_id,
            "outputCount": 0,
            "outputDsIds": [],
            "downstreamEtlCount": local_etls,
            "downstreamDatasets": 0,
            "downstreamPages": 0,
            "downstreamCards": 0,
            "downstreamWritebacks": int(wb_info["count"]),
            "writebackTypes": wb_info["typeCounts"],
            "writebackTasks": wb_info["tasks"],
            "cardVerified": True,
            "cached": False,
            "fetchedAt": stamp,
            "error": None,
        }

    sem = asyncio.Semaphore(2)
    ds_seen: set[str] = set()
    page_seen: set[str] = set()
    card_seen: set[str] = set()
    atlas_etl_max = 0
    errors: list[str] = []

    async def _one(ds_id: str):
        nonlocal atlas_etl_max
        async with sem:
            try:
                raw = await atlas_svc.resource_atlas(client, ds_id)
                res = atlas_svc.downstream(raw or {}, ds_id)
                for d in res.get("datasets") or []:
                    if d.get("id"):
                        ds_seen.add(str(d["id"]))
                for p in res.get("pages") or []:
                    pg_id = str(p.get("pgId") or p.get("name") or "")
                    if pg_id:
                        page_seen.add(pg_id)
                    for c in p.get("cards") or []:
                        cid = str(c.get("cdId") or c.get("name") or "")
                        if cid:
                            card_seen.add(cid)
                counts = res.get("counts") or {}
                # Note: resource_atlas nodes may include the producing ETL itself; keep local_etls as primary floor
                atlas_etls = max(0, int(counts.get("etls") or 0) - 1)
                atlas_etl_max = max(atlas_etl_max, atlas_etls)
            except (GuanError, Exception) as e:
                errors.append(getattr(e, "message", None) or str(e)[:120])

    # Cap at 6 output datasets per ETL to keep requests bounded
    await asyncio.gather(*(_one(ds_id) for ds_id in out_ids[:6]))

    if len(errors) >= len(out_ids[:6]):
        return {
            "flowId": flow_id,
            "outputCount": len(out_ids),
            "outputDsIds": out_ids,
            "downstreamEtlCount": local_etls,
            "downstreamDatasets": 0,
            "downstreamPages": 0,
            "downstreamCards": 0,
            "downstreamWritebacks": int(wb_info["count"]),
            "writebackTypes": wb_info["typeCounts"],
            "writebackTasks": wb_info["tasks"],
            "cardVerified": False,
            "cached": False,
            "fetchedAt": None,
            "error": f"查询下游卡片血缘失败：{errors[0]}",
        }

    final_etls = max(local_etls, atlas_etl_max)
    stamp = now()
    db.execute(
        """
        INSERT OR REPLACE INTO perf_downstream_cache(
            flow_id, output_ds_ids_json, downstream_etls, downstream_datasets,
            downstream_pages, downstream_cards, source, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            flow_id,
            json.dumps(out_ids, ensure_ascii=False),
            final_etls,
            len(ds_seen),
            len(page_seen),
            len(card_seen),
            "atlas",
            stamp,
        ),
    )
    return {
        "flowId": flow_id,
        "outputCount": len(out_ids),
        "outputDsIds": out_ids,
        "downstreamEtlCount": final_etls,
        "downstreamDatasets": len(ds_seen),
        "downstreamPages": len(page_seen),
        "downstreamCards": len(card_seen),
        "downstreamWritebacks": int(wb_info["count"]),
        "writebackTypes": wb_info["typeCounts"],
        "writebackTasks": wb_info["tasks"],
        "cardVerified": True,
        "cached": False,
        "fetchedAt": stamp,
        "error": errors[0] if errors else None,
    }


def classify_governance_quadrant(
    *,
    p90_exec_sec: float | None,
    total_cpu_sec: float | None,
    total_exec_sec: float | None,
    runs_per_day: float | None,
    triage_kind: str | None,
    unstable_rate: float | None,
    risk_score: int | None,
    downstream_etl_count: int,
    downstream_cards: int | None,
    card_verified: bool,
    has_online: bool,
    downstream_writebacks: int = 0,
) -> dict[str, Any]:
    """Classify an ETL into the 4-quadrant Governance ROI matrix without falsely flagging APP card or writeback tables as zombies."""
    p90 = float(p90_exec_sec or 0.0)
    tot_cpu = float(total_cpu_sec or 0.0)
    tot_exec = float(total_exec_sec or 0.0)
    rpd = float(runs_per_day or 0.0)
    ur = float(unstable_rate or 0.0)
    cards = int(downstream_cards or 0) if card_verified else 0
    writebacks = max(0, int(downstream_writebacks or 0))

    confirmed_zero = card_verified and downstream_etl_count == 0 and cards == 0 and writebacks == 0
    card_check_pending = (not card_verified) and downstream_etl_count == 0 and writebacks == 0
    is_heavy = (p90 >= 300) or (tot_cpu >= 3600) or (tot_exec >= 1200) or (ur >= 0.20)
    is_active_cost = (tot_cpu >= 600) or (tot_exec >= 180) or (p90 >= 60) or (rpd >= 1.0)

    if has_online and confirmed_zero and is_active_cost:
        return {
            "quadrant": "zombie_confirmed",
            "label": "无消费僵尸",
            "tone": "bad",
            "cardCheckPending": False,
            "reason": "已核验下游 ETL=0、引用卡片=0 且数据回写=0，但仍在持续消耗算力，建议灰度下线（先改手动观察）。",
        }

    if has_online and (
        triage_kind in ("high_frequency_cascade", "queue_bound")
        or (rpd >= 4.0 and tot_exec >= 600 and p90 < 600)
    ):
        return {
            "quadrant": "high_freq_schedule",
            "label": "高频/高峰调度",
            "tone": "warn",
            "cardCheckPending": card_check_pending,
            "reason": "主要代价来自高频级联触发或高峰排队，优先降频/错峰比改 SQL 见效更快。",
        }

    if has_online and is_heavy:
        if card_check_pending:
            return {
                "quadrant": "core_slow",
                "label": "待核慢链路",
                "tone": "bad" if (p90 >= 900 or tot_cpu >= 14400 or ur >= 0.20) else "warn",
                "cardCheckPending": True,
                "reason": "算力/耗时靠前且无下游 ETL 与数据回写，建议先核验是否被 BI 看板卡片直接消费，确认核心后再深调或灰度下线。",
            }
        wb_only_note = (
            f"存在 {writebacks} 个数据回写下游消费"
            if writebacks > 0 and downstream_etl_count == 0 and cards == 0
            else "存在明确下游消费"
        )
        return {
            "quadrant": "core_slow",
            "label": "核心慢链路",
            "tone": "bad" if (p90 >= 900 or tot_cpu >= 14400 or ur >= 0.20) else "warn",
            "cardCheckPending": False,
            "reason": f"高算力/高耗时且{wb_only_note}，优先做 AST + EXPLAIN + 探针 + Spark 实跑深度调优。",
        }

    if not has_online and risk_score is not None and risk_score < 60:
        return {
            "quadrant": "low_priority",
            "label": "静态高危/待观察",
            "tone": "info",
            "cardCheckPending": card_check_pending,
            "reason": "静态结构评分较低，但近期线上未观测到高算力负载，可结合业务重要度按需处理。",
        }

    return {
        "quadrant": "low_priority",
        "label": "低优/平稳",
        "tone": "ok",
        "cardCheckPending": card_check_pending if has_online and is_active_cost else False,
        "reason": "线上算力消耗较低且执行平稳，建议延后处理，避免过度优化。",
    }


def _enrich_leaderboard_with_local(db: Database, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Attach local catalog metadata, downstream counts, cached error fingerprints, latest perf_runs, and quick-audit."""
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
        "SELECT id, flow_id, mode, risk_score, risk_counts_json, sub_scores_json, headline, total_local_ms, finished_at "
        "FROM perf_runs WHERE status = 'done' ORDER BY id DESC"
    ):
        if r["flow_id"] not in latest_run:
            latest_run[r["flow_id"]] = r

    quick_by_id = {
        r["flow_id"]: r
        for r in db.all(
            "SELECT flow_id, risk_score, risk_counts_json, sub_scores_json, top_issue, top_step_name, max_input_rows, evaluated_at "
            "FROM perf_quick_scores"
        )
    }

    local_ds_map = compute_local_downstream_map(db)
    atlas_cache = load_downstream_cache_map(db)
    from .perf_writeback import load_flow_writeback_map

    wb_map = load_flow_writeback_map(db, local_ds_map, max_tasks_per_flow=10)

    # Batch-load cached task errors for inline recentRuns (zero HTTP calls)
    all_tids = [
        str(rr.get("taskId") or "")
        for it in items
        for rr in (it.get("recentRuns") or [])
        if isinstance(rr, dict) and rr.get("taskId") and str(rr.get("status") or "").upper() in ABNORMAL_STATUSES
    ]
    err_cache = _load_cached_task_errors(db, all_tids)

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

        # Hydrate cached error fingerprints into recentRuns
        raw_recent = item.get("recentRuns") or []
        hydrated_recent: list[dict[str, Any]] = []
        latest_fp = item.get("latestErrorFingerprint")
        for rr in raw_recent:
            if not isinstance(rr, dict):
                continue
            r_copy = dict(rr)
            tid = str(r_copy.get("taskId") or "")
            if tid and tid in err_cache:
                ec = err_cache[tid]
                r_copy["errorMessage"] = (ec["rawMessage"] or "")[:280] or None
                r_copy["errorFingerprint"] = ec["fingerprint"]
                if not latest_fp and isinstance(ec.get("fingerprint"), dict):
                    latest_fp = {
                        **ec["fingerprint"],
                        "taskId": tid,
                        "submitTime": r_copy.get("submitTime"),
                        "rawMessage": r_copy["errorMessage"] or "",
                    }
            hydrated_recent.append(r_copy)

        lds = local_ds_map.get(resolved_fid or "") or {"outputCount": 0, "outputDsIds": [], "downstreamEtlCount": 0}
        ac = atlas_cache.get(resolved_fid or "")
        wb = wb_map.get(resolved_fid or "") or {"count": 0, "typeCounts": {}, "tasks": []}
        ds_etls = max(int(lds["downstreamEtlCount"]), int(ac["downstreamEtlCount"]) if ac else 0)
        ds_writebacks = int(wb["count"])
        card_verified = bool(ac and ac.get("cardVerified"))
        ds_cards = int(ac["downstreamCards"]) if card_verified and ac else None
        ds_pages = int(ac["downstreamPages"]) if card_verified and ac else None

        gov = classify_governance_quadrant(
            p90_exec_sec=item.get("p90ExecSec") if item.get("p90ExecSec") is not None else item.get("avgExecSec"),
            total_cpu_sec=item.get("totalCpuTimeSec"),
            total_exec_sec=item.get("totalExecSec"),
            runs_per_day=item.get("runsPerDay"),
            triage_kind=(item.get("triage") or {}).get("kind"),
            unstable_rate=item.get("unstableRate"),
            risk_score=local_score,
            downstream_etl_count=ds_etls,
            downstream_cards=ds_cards,
            card_verified=card_verified,
            has_online=True,
            downstream_writebacks=ds_writebacks,
        )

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
                "recentRuns": hydrated_recent,
                "latestErrorFingerprint": latest_fp,
                "outputCount": int(lds["outputCount"]),
                "downstreamEtlCount": ds_etls,
                "downstreamCards": ds_cards,
                "downstreamPages": ds_pages,
                "downstreamWritebacks": ds_writebacks,
                "writebackTypes": wb["typeCounts"],
                "writebackTasks": wb["tasks"],
                "cardVerified": card_verified,
                "downstreamFetchedAt": ac.get("fetchedAt") if ac else None,
                "governance": gov,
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
    """Fetch & aggregate all Guandata ETL_COMBINED task history into P90/total-CPU leaderboard + 24h peak profile."""
    days = max(1, min(30, int(days)))
    scope_key = f"leaderboard:{days}"
    cached = db.one("SELECT payload_json, fetched_at FROM perf_online_cache WHERE scope_key = ?", (scope_key,))

    if not refresh and cached:
        try:
            payload = json.loads(cached["payload_json"] or "{}")
            # Auto-upgrade old cache lacking hourlyProfile/p90ExecSec when live refresh is possible, or fall back cleanly
            if isinstance(payload, dict) and payload.get("available") and "hourlyProfile" in payload:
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
        if cached:
            try:
                payload = json.loads(cached["payload_json"] or "{}")
                if isinstance(payload, dict) and payload.get("available"):
                    payload["items"] = _enrich_leaderboard_with_local(db, payload.get("items") or [])
                    payload.setdefault("hourlyProfile", [])
                    payload.setdefault("peakSummary", None)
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
            "hourlyProfile": [],
            "peakSummary": None,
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
            "hourlyProfile": [],
            "peakSummary": None,
        }

    all_parsed: list[dict[str, Any]] = []
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in raw:
        if not isinstance(row, dict):
            continue
        parsed = _parse_single_run(row)
        all_parsed.append(parsed)
        key = str(parsed.get("objectId") or "").strip() or f"name:{str(parsed.get('objectName') or '').strip()}"
        if not key or key == "name:":
            continue
        grouped.setdefault(key, []).append(parsed)

    hourly_profile, peak_summary = build_hourly_profile(all_parsed, days)

    raw_items: list[dict[str, Any]] = []
    triage_counts: dict[str, int] = {}
    for _key, runs in grouped.items():
        runs.sort(key=lambda x: str(x.get("submitTime") or ""), reverse=True)
        latest = runs[0]
        agg = _aggregate_run_metrics(runs, days=days, peak_summary=peak_summary)
        triage = agg["triage"] or classify_online_triage(
            avg_exec_sec=0.0,
            avg_queue_sec=0.0,
            avg_queue_ratio=0.0,
            avg_cpu_sec=None,
            avg_parallelism=None,
            failed_count=0,
            canceled_count=0,
            total_count=0,
        )
        tk = triage["kind"]
        triage_counts[tk] = triage_counts.get(tk, 0) + 1

        compact_recent = [
            {
                "taskId": r.get("taskId"),
                "status": r.get("status"),
                "submitTime": r.get("submitTime"),
                "finishedTime": r.get("finishedTime"),
                "durationSec": r.get("durationSec"),
                "execSec": r.get("execSec"),
                "queueSec": r.get("queueSec"),
                "queueRatio": r.get("queueRatio"),
                "cpuTimeSec": r.get("cpuTimeSec"),
                "parallelism": r.get("parallelism"),
                "userName": r.get("userName"),
            }
            for r in runs[:RECENT_RUNS_INLINE_LIMIT]
        ]

        raw_items.append(
            {
                "objectId": latest.get("objectId") or "",
                "objectName": latest.get("objectName") or latest.get("objectId") or "未知 ETL",
                "runCount": agg["runCount"],
                "runsPerDay": agg["runsPerDay"],
                "successCount": agg["successCount"],
                "failedCount": agg["failedCount"],
                "canceledCount": agg["canceledCount"],
                "unstableRate": agg["unstableRate"],
                "latestStatus": latest.get("status"),
                "latestSubmitTime": latest.get("submitTime"),
                "latestExecSec": latest.get("execSec"),
                "avgExecSec": agg["avgExecSec"] if agg["avgExecSec"] is not None else 0.0,
                "p50ExecSec": agg["p50ExecSec"] if agg["p50ExecSec"] is not None else 0.0,
                "p90ExecSec": agg["p90ExecSec"] if agg["p90ExecSec"] is not None else 0.0,
                "maxExecSec": agg["maxExecSec"] if agg["maxExecSec"] is not None else 0.0,
                "volatilityRatio": agg["volatilityRatio"],
                "avgDurationSec": agg["avgDurationSec"] if agg["avgDurationSec"] is not None else 0.0,
                "avgQueueSec": agg["avgQueueSec"] if agg["avgQueueSec"] is not None else 0.0,
                "p90QueueSec": agg["p90QueueSec"] if agg["p90QueueSec"] is not None else 0.0,
                "avgQueueRatio": agg["avgQueueRatio"] if agg["avgQueueRatio"] is not None else 0.0,
                "avgCpuTimeSec": agg["avgCpuTimeSec"],
                "p90CpuTimeSec": agg["p90CpuTimeSec"],
                "totalExecSec": agg["totalExecSec"],
                "totalCpuTimeSec": agg["totalCpuTimeSec"],
                "avgParallelism": agg["avgParallelism"],
                "daytimePeakRatio": agg["daytimePeakRatio"],
                "peakHourHitRatio": agg["peakHourHitRatio"],
                "execTrend": agg["execTrend"],
                "recentRuns": compact_recent,
                "triage": triage,
            }
        )

    # Sort primarily by period total CPU cost (fallback total exec / P90), and keep top LEADERBOARD_KEEP_LIMIT
    raw_items.sort(
        key=lambda x: (
            -(x.get("totalCpuTimeSec") or 0.0),
            -(x.get("totalExecSec") or 0.0),
            -(x.get("p90ExecSec") or 0.0),
        )
    )
    kept = raw_items[:LEADERBOARD_KEEP_LIMIT]
    fetched_at = now()
    base_payload = {
        "available": True,
        "error": None,
        "days": days,
        "totalTasks": len(raw),
        "etlCount": len(raw_items),
        "fetchedAt": fetched_at,
        "triageCounts": triage_counts,
        "hourlyProfile": hourly_profile,
        "peakSummary": peak_summary,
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
