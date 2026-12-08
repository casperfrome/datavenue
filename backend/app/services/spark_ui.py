"""Spark UI REST API client for capturing SQL executions, stages, jobs, and task skew metrics.

Connects to local Spark UI (default `http://127.0.0.1:4040/api/v1`) and degrades gracefully
when Spark UI is unavailable or disabled.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any

import httpx

from ..config import SPARK_UI_URL

QUANTILES_PARAM = "0.0,0.25,0.5,0.75,1.0"


def _parse_spark_gmt(value: str | None) -> float | None:
    if not value:
        return None
    text = value.strip()
    for fmt in ("%Y-%m-%dT%H:%M:%S.%fGMT", "%Y-%m-%dT%H:%M:%SGMT"):
        try:
            return datetime.strptime(text, fmt).timestamp()
        except ValueError:
            continue
    return None


def _stage_duration_ms(stage: dict[str, Any]) -> int:
    t0 = _parse_spark_gmt(stage.get("firstTaskLaunchedTime") or stage.get("submissionTime"))
    t1 = _parse_spark_gmt(stage.get("completionTime"))
    if t0 is not None and t1 is not None and t1 >= t0:
        return int(round((t1 - t0) * 1000))
    return int(stage.get("executorRunTime") or 0)


def _safe_float_list(raw: Any) -> list[float]:
    if not isinstance(raw, list):
        return []
    out: list[float] = []
    for item in raw:
        try:
            out.append(float(item))
        except (TypeError, ValueError):
            out.append(0.0)
    return out


def summarize_spark_metrics(
    executions: list[dict[str, Any]],
    stages: list[dict[str, Any]],
) -> dict[str, Any]:
    """Aggregate execution & stage metrics for a single scope (chain or step)."""
    return {
        "executionCount": len(executions),
        "stageCount": len(stages),
        "totalDurationMs": sum(int(e.get("durationMs") or 0) for e in executions),
        "totalExecutorRunTimeMs": sum(int(s.get("executorRunTimeMs") or 0) for s in stages),
        "totalInputBytes": sum(int(s.get("inputBytes") or 0) for s in stages),
        "totalInputRecords": sum(int(s.get("inputRecords") or 0) for s in stages),
        "totalOutputBytes": sum(int(s.get("outputBytes") or 0) for s in stages),
        "totalOutputRecords": sum(int(s.get("outputRecords") or 0) for s in stages),
        "totalShuffleReadBytes": sum(int(s.get("shuffleReadBytes") or 0) for s in stages),
        "totalShuffleWriteBytes": sum(int(s.get("shuffleWriteBytes") or 0) for s in stages),
        "totalMemorySpilledBytes": sum(int(s.get("memoryBytesSpilled") or 0) for s in stages),
        "totalDiskSpilledBytes": sum(int(s.get("diskBytesSpilled") or 0) for s in stages),
        "maxSkewRatio": max((float(s.get("skewRatio") or 1.0) for s in stages), default=1.0),
        "maxTaskDurationMs": max((int(s.get("maxTaskDurationMs") or 0) for s in stages), default=0),
    }


def _select_primary_execs(matched: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Filter out Spark 4.x 0-job outer/inner wrapper executions emitted for CTAS / CACHE TABLE commands."""
    if len(matched) <= 1:
        return matched
    with_jobs = [
        e for e in matched
        if (e.get("successJobIds") or []) or (e.get("runningJobIds") or []) or (e.get("failedJobIds") or [])
    ]
    if with_jobs:
        return with_jobs
    # Zero-job command (e.g. empty local relation): keep only the single longest record to avoid 2x/3x wrapper sum.
    best = max(matched, key=lambda e: (int(e.get("duration") or 0), -int(e.get("id") or 0)))
    return [best]


class SparkUIClient:
    """Thin HTTP client over Spark UI's `/api/v1` endpoints."""

    def __init__(self, base_url: str = SPARK_UI_URL, timeout: float = 5.0, transport=None):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._transport = transport

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.base_url,
            timeout=httpx.Timeout(self.timeout, connect=2.0),
            transport=self._transport,
        )

    async def _get_json(self, client: httpx.AsyncClient, path: str, params: dict[str, Any] | None = None) -> Any:
        resp = await client.get(path, params=params)
        if resp.status_code != 200:
            return None
        try:
            return resp.json()
        except ValueError:
            return None

    async def status(self) -> dict[str, Any]:
        """Check whether Spark UI is reachable and return current application metadata."""
        try:
            async with self._client() as client:
                apps = await self._get_json(client, "/api/v1/applications")
        except (httpx.HTTPError, OSError):
            apps = None
        if not isinstance(apps, list) or not apps:
            return {
                "available": False,
                "uiUrl": self.base_url,
                "appId": None,
                "appName": None,
                "sparkVersion": None,
            }
        app = apps[0] if isinstance(apps[0], dict) else {}
        attempts = app.get("attempts") or []
        latest = attempts[-1] if attempts and isinstance(attempts[-1], dict) else {}
        return {
            "available": True,
            "uiUrl": self.base_url,
            "appId": app.get("id"),
            "appName": app.get("name"),
            "sparkVersion": latest.get("appSparkVersion"),
        }

    async def latest_sql_execution_id(self, app_id: str | None = None) -> tuple[str | None, int]:
        """Snapshot the highest existing SQL execution ID before running a profiled query."""
        try:
            async with self._client() as client:
                if not app_id:
                    apps = await self._get_json(client, "/api/v1/applications")
                    if not isinstance(apps, list) or not apps:
                        return None, -1
                    app_id = apps[0].get("id")
                if not app_id:
                    return None, -1
                execs = await self._get_json(
                    client,
                    f"/api/v1/applications/{app_id}/sql",
                    params={"details": "false", "planDescription": "false", "offset": "0", "length": "2000"},
                )
        except (httpx.HTTPError, OSError):
            return app_id, -1
        if not isinstance(execs, list) or not execs:
            return app_id, -1
        ids = [int(e["id"]) for e in execs if isinstance(e, dict) and isinstance(e.get("id"), int)]
        return app_id, max(ids) if ids else -1

    def _empty_capture(self, app_id: str | None, *, available: bool = False) -> dict[str, Any]:
        return {
            "available": available,
            "uiUrl": self.base_url,
            "appId": app_id,
            "executions": [],
            "stages": [],
            "summary": summarize_spark_metrics([], []),
        }

    def _build_execution_record(
        self,
        e: dict[str, Any],
        jobs_by_id: dict[int, dict[str, Any]],
    ) -> tuple[dict[str, Any], list[int]]:
        exec_id = int(e["id"])
        job_ids = [
            int(jid)
            for jid in (
                (e.get("successJobIds") or [])
                + (e.get("runningJobIds") or [])
                + (e.get("failedJobIds") or [])
            )
            if isinstance(jid, int)
        ]
        exec_stage_ids: list[int] = []
        for jid in job_ids:
            job = jobs_by_id.get(jid)
            if not job:
                continue
            for sid in job.get("stageIds") or []:
                if isinstance(sid, int) and sid not in exec_stage_ids:
                    exec_stage_ids.append(sid)

        nodes = [
            {
                "nodeId": n.get("nodeId"),
                "nodeName": n.get("nodeName") or "",
                "wholeStageCodegenId": n.get("wholeStageCodegenId"),
                "desc": n.get("desc") or "",
                "metrics": [
                    {"name": m.get("name") or "", "value": str(m.get("value") or "")}
                    for m in (n.get("metrics") or [])
                    if isinstance(m, dict)
                ],
            }
            for n in (e.get("nodes") or [])
            if isinstance(n, dict)
        ]
        edges = [
            {"fromId": ed.get("fromId"), "toId": ed.get("toId")}
            for ed in (e.get("edges") or [])
            if isinstance(ed, dict)
        ]
        rec = {
            "id": exec_id,
            "status": e.get("status") or "",
            "description": str(e.get("description") or "")[:400],
            "durationMs": int(e.get("duration") or 0),
            "submissionTime": e.get("submissionTime"),
            "jobIds": job_ids,
            "stageIds": exec_stage_ids,
            "planDescription": e.get("planDescription") or "",
            "nodes": nodes,
            "edges": edges,
            "uiUrl": f"{self.base_url}/SQL/execution/?id={exec_id}",
        }
        return rec, exec_stage_ids

    async def _build_stage_record(
        self,
        client: httpx.AsyncClient,
        app_id: str,
        sid: int,
        st: dict[str, Any],
    ) -> dict[str, Any]:
        attempt = int(st.get("attemptId") or 0)
        status = str(st.get("status") or "")
        task_dist: dict[str, Any] | None = None
        skew_ratio = 1.0
        max_task_ms = 0

        if status == "COMPLETE" and int(st.get("numCompleteTasks") or 0) > 0:
            ts = await self._get_json(
                client,
                f"/api/v1/applications/{app_id}/stages/{sid}/{attempt}/taskSummary",
                params={"quantiles": QUANTILES_PARAM},
            )
            if isinstance(ts, dict):
                durs = _safe_float_list(ts.get("duration"))
                if len(durs) >= 5:
                    d_min, d_p25, d_med, d_p75, d_max = durs[0], durs[1], durs[2], durs[3], durs[4]
                    skew_ratio = round(d_max / max(d_med, 1.0), 2) if d_max > 0 else 1.0
                    max_task_ms = int(round(d_max))
                    shuf_r = _safe_float_list((ts.get("shuffleReadMetrics") or {}).get("readBytes"))
                    shuf_w = _safe_float_list((ts.get("shuffleWriteMetrics") or {}).get("writeBytes"))
                    task_dist = {
                        "durationMs": {
                            "min": round(d_min, 1),
                            "p25": round(d_p25, 1),
                            "median": round(d_med, 1),
                            "p75": round(d_p75, 1),
                            "max": round(d_max, 1),
                        },
                        "shuffleReadMaxBytes": int(round(shuf_r[-1])) if shuf_r else 0,
                        "shuffleWriteMaxBytes": int(round(shuf_w[-1])) if shuf_w else 0,
                    }

        return {
            "stageId": sid,
            "attemptId": attempt,
            "status": status,
            "name": st.get("name") or "",
            "numTasks": int(st.get("numTasks") or 0),
            "numCompleteTasks": int(st.get("numCompleteTasks") or 0),
            "numFailedTasks": int(st.get("numFailedTasks") or 0),
            "durationMs": _stage_duration_ms(st),
            "executorRunTimeMs": int(st.get("executorRunTime") or 0),
            "jvmGcTimeMs": int(st.get("jvmGcTime") or 0),
            "peakExecutionMemory": int(st.get("peakExecutionMemory") or 0),
            "inputBytes": int(st.get("inputBytes") or 0),
            "inputRecords": int(st.get("inputRecords") or 0),
            "outputBytes": int(st.get("outputBytes") or 0),
            "outputRecords": int(st.get("outputRecords") or 0),
            "shuffleReadBytes": int(st.get("shuffleReadBytes") or 0),
            "shuffleReadRecords": int(st.get("shuffleReadRecords") or 0),
            "shuffleWriteBytes": int(st.get("shuffleWriteBytes") or 0),
            "shuffleWriteRecords": int(st.get("shuffleWriteRecords") or 0),
            "memoryBytesSpilled": int(st.get("memoryBytesSpilled") or 0),
            "diskBytesSpilled": int(st.get("diskBytesSpilled") or 0),
            "skewRatio": skew_ratio,
            "maxTaskDurationMs": max_task_ms,
            "taskSummary": task_dist,
            "uiUrl": f"{self.base_url}/stages/stage/?id={sid}&attempt={attempt}",
        }

    async def capture_execution(
        self,
        *,
        app_id: str | None,
        after_exec_id: int,
        marker: str | None = None,
    ) -> dict[str, Any]:
        """Collect SQL execution(s), jobs, stages, and task skew metrics created after `after_exec_id`.

        Matches by `marker` inside `description` first, falling back to executions whose `id > after_exec_id`
        that actually ran jobs or match non-housekeeping queries.
        """
        empty = self._empty_capture(app_id, available=False)
        try:
            async with self._client() as client:
                if not app_id:
                    apps = await self._get_json(client, "/api/v1/applications")
                    if not isinstance(apps, list) or not apps:
                        return empty
                    app_id = apps[0].get("id")
                if not app_id:
                    return empty

                raw_execs = await self._get_json(
                    client,
                    f"/api/v1/applications/{app_id}/sql",
                    params={"details": "true", "planDescription": "true", "offset": "0", "length": "2000"},
                )
                if not isinstance(raw_execs, list):
                    return self._empty_capture(app_id, available=True)

                candidates = [
                    e for e in raw_execs
                    if isinstance(e, dict) and isinstance(e.get("id"), int) and e["id"] > after_exec_id
                ]
                matched = [e for e in candidates if marker and marker in str(e.get("description") or "")]
                matched = _select_primary_execs(matched)
                if not matched:
                    # Fallback: ignore internal session-open / set-config / catalog commands.
                    matched = [
                        e for e in candidates
                        if not str(e.get("description") or "").startswith("openSession")
                        and not str(e.get("description") or "").strip().upper().startswith(
                            ("SET ", "CREATE DATABASE", "DROP TABLE", "DROP DATABASE", "DROP VIEW", "UNCACHE TABLE", "CREATE OR REPLACE TEMP VIEW")
                        )
                    ]

                if not matched:
                    return self._empty_capture(app_id, available=True)

                raw_jobs = await self._get_json(client, f"/api/v1/applications/{app_id}/jobs")
                jobs_by_id = {
                    int(j["jobId"]): j
                    for j in (raw_jobs if isinstance(raw_jobs, list) else [])
                    if isinstance(j, dict) and isinstance(j.get("jobId"), int)
                }

                raw_stages = await self._get_json(client, f"/api/v1/applications/{app_id}/stages")
                stages_by_id: dict[int, dict[str, Any]] = {}
                for st in (raw_stages if isinstance(raw_stages, list) else []):
                    if not isinstance(st, dict) or not isinstance(st.get("stageId"), int):
                        continue
                    sid = int(st["stageId"])
                    prev = stages_by_id.get(sid)
                    if prev is None or int(st.get("attemptId") or 0) >= int(prev.get("attemptId") or 0):
                        stages_by_id[sid] = st

                executions: list[dict[str, Any]] = []
                stage_ids: list[int] = []
                seen_stages: set[int] = set()

                for e in sorted(matched, key=lambda x: int(x["id"])):
                    rec, exec_stage_ids = self._build_execution_record(e, jobs_by_id)
                    executions.append(rec)
                    for sid in exec_stage_ids:
                        if sid not in seen_stages:
                            seen_stages.add(sid)
                            stage_ids.append(sid)

                stage_records: list[dict[str, Any]] = []
                for sid in sorted(stage_ids):
                    st = stages_by_id.get(sid)
                    if not st:
                        continue
                    stage_records.append(await self._build_stage_record(client, app_id, sid, st))

                return {
                    "available": True,
                    "uiUrl": self.base_url,
                    "appId": app_id,
                    "executions": executions,
                    "stages": stage_records,
                    "summary": summarize_spark_metrics(executions, stage_records),
                }
        except (httpx.HTTPError, OSError):
            return empty

    async def capture_marked_executions(
        self,
        *,
        app_id: str | None,
        after_exec_id: int,
        markers: list[str],
    ) -> dict[str, dict[str, Any]]:
        """Batch-capture Spark UI metrics for multiple markers from a single Beeline session in one REST sweep."""
        if not markers:
            return {}
        out: dict[str, dict[str, Any]] = {m: self._empty_capture(app_id, available=False) for m in markers}
        try:
            async with self._client() as client:
                if not app_id:
                    apps = await self._get_json(client, "/api/v1/applications")
                    if not isinstance(apps, list) or not apps:
                        return out
                    app_id = apps[0].get("id")
                if not app_id:
                    return out

                raw_execs = await self._get_json(
                    client,
                    f"/api/v1/applications/{app_id}/sql",
                    params={"details": "true", "planDescription": "true", "offset": "0", "length": "2000"},
                )
                if not isinstance(raw_execs, list):
                    return {m: self._empty_capture(app_id, available=True) for m in markers}

                candidates = [
                    e for e in raw_execs
                    if isinstance(e, dict) and isinstance(e.get("id"), int) and e["id"] > after_exec_id
                ]
                matched_by_marker: dict[str, list[dict[str, Any]]] = {}
                any_matched = False
                for marker in markers:
                    hits = _select_primary_execs(
                        [e for e in candidates if marker and marker in str(e.get("description") or "")]
                    )
                    matched_by_marker[marker] = hits
                    if hits:
                        any_matched = True

                if not any_matched:
                    return {m: self._empty_capture(app_id, available=True) for m in markers}

                raw_jobs = await self._get_json(client, f"/api/v1/applications/{app_id}/jobs")
                jobs_by_id = {
                    int(j["jobId"]): j
                    for j in (raw_jobs if isinstance(raw_jobs, list) else [])
                    if isinstance(j, dict) and isinstance(j.get("jobId"), int)
                }

                raw_stages = await self._get_json(client, f"/api/v1/applications/{app_id}/stages")
                stages_by_id: dict[int, dict[str, Any]] = {}
                for st in (raw_stages if isinstance(raw_stages, list) else []):
                    if not isinstance(st, dict) or not isinstance(st.get("stageId"), int):
                        continue
                    sid = int(st["stageId"])
                    prev = stages_by_id.get(sid)
                    if prev is None or int(st.get("attemptId") or 0) >= int(prev.get("attemptId") or 0):
                        stages_by_id[sid] = st

                stage_cache: dict[int, dict[str, Any]] = {}

                for marker in markers:
                    hits = matched_by_marker.get(marker) or []
                    if not hits:
                        out[marker] = self._empty_capture(app_id, available=True)
                        continue
                    executions: list[dict[str, Any]] = []
                    stage_ids: list[int] = []
                    seen_stages: set[int] = set()
                    for e in sorted(hits, key=lambda x: int(x["id"])):
                        rec, exec_stage_ids = self._build_execution_record(e, jobs_by_id)
                        executions.append(rec)
                        for sid in exec_stage_ids:
                            if sid not in seen_stages:
                                seen_stages.add(sid)
                                stage_ids.append(sid)

                    stage_records: list[dict[str, Any]] = []
                    for sid in sorted(stage_ids):
                        if sid not in stage_cache:
                            st = stages_by_id.get(sid)
                            if not st:
                                continue
                            stage_cache[sid] = await self._build_stage_record(client, app_id, sid, st)
                        # Shallow copy so each step can safely annotate scope/stepSeq/stepName without mutating cache.
                        stage_records.append(dict(stage_cache[sid]))

                    out[marker] = {
                        "available": True,
                        "uiUrl": self.base_url,
                        "appId": app_id,
                        "executions": executions,
                        "stages": stage_records,
                        "summary": summarize_spark_metrics(executions, stage_records),
                    }
                return out
        except (httpx.HTTPError, OSError):
            return out
