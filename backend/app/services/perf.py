"""ETL performance analysis service: pre-sync Guandata ETLs, run EXPLAIN/profile on local Spark, and collect Spark UI metrics."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
import tempfile
import time
from contextlib import AsyncExitStack, nullcontext
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from ..config import PERF_SPARK_DIR, SPARK_UI_URL
from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .catalog import Catalog, dir_path
from .etl_sql import etl_dirs, under
from .monitor_spark import (
    MONITOR_DB,
    MonitorSparkEngine,
    _extract_spark_error,
    resolve_spark_type,
    spark_literal,
)
from .monitor_sql import MonitorError, q_ident, spark_table_name, validate_filter_sql
from .perf_ast import (
    analyze_sql_ast,
    extract_probe_candidates,
    propagate_dag_volumes,
)
from .perf_audit import fetch_etl_audit_history
from .perf_batch import PerfBatchExplainJob, PerfQuickAuditJob
from .perf_compiler import (
    compile_etl_for_perf,
    compute_run_diff,
    diagnose_etl,
    diagnose_etl_v2,
    estimate_step_cost,
    extract_count_from_section,
    extract_marked_sections,
    inject_marker,
    inline_ctes_for_cache,
    parse_explain_extended,
    parse_explain_formatted,
    summarize_etl,
)
from .perf_online import (
    classify_governance_quadrant,
    compute_local_downstream_map,
    execute_online_probes,
    fetch_etl_downstream_consumption,
    fetch_etl_online_history,
    fetch_slow_leaderboard,
    fetch_task_error_detail,
    load_downstream_cache_map,
)
from .perf_owners import (
    PerfOwnerSyncJob,
    get_flow_owner,
    list_owner_directory,
    load_flow_owner_map,
    search_dingtalk_candidates,
    update_owner_mapping,
    upsert_single_etl_owner,
)
from .perf_writeback import (
    get_writeback_sync_status,
    load_flow_writeback_map,
    sync_writeback_directory,
)
from .query import QueryService, unwrap
from .spark_ui import SparkUIClient, summarize_spark_metrics

log = logging.getLogger("uvicorn.error")

PERF_EXPLAIN_DB = "perf_explain_db"
PERF_SAMPLE_DB = "perf_sample_db"
PERF_WORK_DB = "perf_work_db"

SYNC_CONCURRENCY = 4
INPUT_FETCH_CONCURRENCY = 6
SAMPLE_PAGE_SIZE = 1000
MIN_SAMPLE_LIMIT = 100
MAX_SAMPLE_LIMIT = 50_000
DEFAULT_SAMPLE_LIMIT = 5_000


class PerfError(Exception):
    def __init__(self, code: str, message: str, status: int = 400, **details):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details


def _parse_iso_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    text = str(value).strip()
    if not text:
        return None
    for candidate in (text, text.replace("Z", "+00:00")):
        try:
            return datetime.fromisoformat(candidate)
        except ValueError:
            continue
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M:%S.%f"):
        try:
            return datetime.strptime(text, fmt).replace(tzinfo=CST)
        except ValueError:
            continue
    return None


def _safe_table_ident(db_name: str, tbl_short: str) -> str:
    return f"{q_ident(db_name)}.{q_ident(tbl_short)}"


_SECTION_ERROR_RE = re.compile(
    r"(?:^|\n)\s*(?:Error:|Caused by:|org\.apache\.hive\.service\.cli\.HiveSQLException|"
    r"org\.apache\.spark\.sql\.(?:AnalysisException|ParseException)|SparkException)",
)
_XXHASH_UNSUPPORTED_RE = re.compile(r"xxhash64|DATATYPE_MISMATCH|UNEXPECTED_INPUT_TYPE", re.I)
_STREAM_MARK_RE = re.compile(r"___DV_MARK_(SF|EXEC|CNT|UNCACHE|CLEANUP)_(\d+)?___")


def _detect_section_error(section_text: str) -> str | None:
    """Detect a Spark/Beeline error message captured inside a `--force=true` vertical section."""
    if not section_text or not _SECTION_ERROR_RE.search(section_text):
        return None
    return _extract_spark_error(section_text)


def _extract_columns_from_detail(detail: dict[str, Any]) -> list[dict[str, Any]]:
    cols: list[dict[str, Any]] = []
    for c in detail.get("columns") or []:
        if not isinstance(c, dict) or not c.get("name"):
            continue
        cols.append(
            {
                "name": c.get("name"),
                "fdId": c.get("fdId"),
                "type": c.get("fdType") or c.get("type") or "STRING",
                "comment": c.get("annotation") or "",
                "baseFdType": c.get("baseFdType"),
                "precision": c.get("precision"),
                "scale": c.get("scale"),
            }
        )
    return cols


def _normalize_cached_columns(raw: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for c in raw or []:
        if not isinstance(c, dict) or not c.get("name"):
            continue
        out.append(
            {
                "name": c["name"],
                "fdId": c.get("fdId"),
                "type": c.get("type") or c.get("fdType") or "STRING",
                "comment": c.get("comment") or "",
                "baseFdType": c.get("baseFdType"),
                "precision": c.get("precision"),
                "scale": c.get("scale"),
            }
        )
    return out


class PerfEtlSyncJob:
    """Pre-syncs Guandata ETL definitions & input schemas into `perf_etl_catalog` in the background."""

    def __init__(self, client: GuanClient, db: Database, catalog: Catalog):
        self.client = client
        self.db = db
        self.catalog = catalog
        self.task: asyncio.Task | None = None
        self.progress: dict[str, int] = {"done": 0, "total": 0, "synced": 0, "skipped": 0, "failed": 0}
        self.prefix: str | None = None
        self.force: bool = False
        self.error: str | None = None
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.last_status: str | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def status(self) -> dict[str, Any]:
        total_flows = int((self.db.one("SELECT COUNT(*) n FROM etl_flows") or {}).get("n") or 0)
        synced_ok = int(
            (self.db.one("SELECT COUNT(*) n FROM perf_etl_catalog WHERE sync_status = 'ok'") or {}).get("n") or 0
        )
        synced_err = int(
            (self.db.one("SELECT COUNT(*) n FROM perf_etl_catalog WHERE sync_status != 'ok'") or {}).get("n") or 0
        )
        return {
            "running": self.running,
            "dirPrefix": self.prefix,
            "force": self.force,
            "error": self.error,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "lastStatus": self.last_status,
            "lastSyncedAt": self.db.get_meta("perf_etl_synced_at"),
            "catalogTotalFlows": total_flows,
            "syncedOkCount": synced_ok,
            "syncedErrorCount": synced_err,
            **self.progress,
        }

    def start(self, prefix: str = "", force: bool = False) -> dict[str, Any]:
        if not self.running:
            self.prefix = prefix.strip()
            self.force = bool(force)
            self.error = None
            self.progress = {"done": 0, "total": 0, "synced": 0, "skipped": 0, "failed": 0}
            self.started_at = now()
            self.finished_at = None
            self.last_status = None
            self.task = asyncio.create_task(self.run(self.prefix, self.force))
        return self.status()

    async def stop(self):
        if self.task and not self.task.done():
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass

    async def sync_one_flow(
        self,
        flow_id: str,
        *,
        flow_name: str = "",
        flow_dir: str = "",
        dataset_names: dict[str, str] | None = None,
        schema_cache: dict[str, asyncio.Future] | None = None,
        fetch_sem: asyncio.Semaphore | None = None,
    ) -> dict[str, Any]:
        """Fetch one ETL's `/edit` definition + cache missing input dataset columns into SQLite."""
        etl = await self.client.json("GET", f"/api/etl/{flow_id}/edit")
        if not isinstance(etl, dict):
            raise PerfError("ETL_INVALID", f"观远 ETL（{flow_id}）返回格式异常", 502)

        in_ids = sorted(
            {
                a["inputDsId"]
                for a in (etl.get("actions") or [])
                if isinstance(a, dict) and a.get("type") == "INPUT_DATASET" and a.get("inputDsId")
            }
        )
        if in_ids:
            existing_cols = {
                r["ds_id"]
                for r in self.db.all(
                    f"SELECT ds_id FROM dataset_columns WHERE ds_id IN ({','.join('?' * len(in_ids))})",
                    in_ids,
                )
            }
            missing_ids = [i for i in in_ids if i not in existing_cols]

            async def _fetch_cols(ds_id: str):
                try:
                    if fetch_sem:
                        async with fetch_sem:
                            detail = await self.client.json("GET", f"/api/data-source/{ds_id}")
                    else:
                        detail = await self.client.json("GET", f"/api/data-source/{ds_id}")
                except GuanError:
                    return
                if not isinstance(detail, dict):
                    return
                cols = _extract_columns_from_detail(detail)
                if cols:
                    self.db.execute(
                        "INSERT OR REPLACE INTO dataset_columns VALUES (?, ?, ?, ?)",
                        (ds_id, detail.get("utime"), json.dumps(cols, ensure_ascii=False), now()),
                    )

            if missing_ids:
                tasks = []
                for ds_id in missing_ids:
                    if schema_cache is not None:
                        fut = schema_cache.get(ds_id)
                        if fut is None:
                            fut = asyncio.ensure_future(_fetch_cols(ds_id))
                            schema_cache[ds_id] = fut
                        tasks.append(fut)
                    else:
                        tasks.append(_fetch_cols(ds_id))
                await asyncio.gather(*tasks, return_exceptions=True)

        ds_names = dataset_names if dataset_names is not None else {
            r["ds_id"]: r["name"] for r in self.db.all("SELECT ds_id, name FROM datasets")
        }
        summary = summarize_etl(etl, ds_names)
        name = etl.get("name") or flow_name or flow_id
        dpath = dir_path(etl) or flow_dir or ""
        stamp = now()
        self.db.execute(
            """
            INSERT OR REPLACE INTO perf_etl_catalog(
                flow_id, name, dir_path, version, utime, status, trigger_type,
                cron_json, last_exec_json, node_count, sql_node_count, join_node_count,
                agg_node_count, branch_node_count, input_ids_json, outputs_json,
                etl_json, summary_json, sync_status, sync_error, synced_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                flow_id,
                name,
                dpath,
                etl.get("version"),
                etl.get("utime"),
                etl.get("status"),
                etl.get("triggerType"),
                json.dumps(etl.get("cron"), ensure_ascii=False),
                json.dumps(etl.get("lastExecution"), ensure_ascii=False),
                summary["nodeCount"],
                summary["sqlNodeCount"],
                summary["joinNodeCount"],
                summary["aggNodeCount"],
                summary["branchNodeCount"],
                json.dumps(summary["inputIds"], ensure_ascii=False),
                json.dumps(summary["outputs"], ensure_ascii=False),
                json.dumps(etl, ensure_ascii=False),
                json.dumps(summary, ensure_ascii=False),
                "ok",
                None,
                stamp,
            ),
        )
        upsert_single_etl_owner(self.db, flow_id, etl)
        return {"etl": etl, "summary": summary, "name": name, "dirPath": dpath, "syncedAt": stamp}

    async def run(self, prefix: str, force: bool):
        try:
            flow_count = int((self.db.one("SELECT COUNT(*) n FROM etl_flows") or {}).get("n") or 0)
            if flow_count == 0:
                await self.catalog.sync()

            # Refresh directory list quietly when full sync is triggered (best effort).
            try:
                await etl_dirs(self.client)
            except Exception:
                pass

            flows = [
                r for r in self.db.all("SELECT flow_id, name, dir_path FROM etl_flows ORDER BY dir_path, name")
                if under(r["dir_path"] or "", prefix)
            ]
            self.progress["total"] = len(flows)

            existing_ok = {
                r["flow_id"]: r["version"]
                for r in self.db.all("SELECT flow_id, version FROM perf_etl_catalog WHERE sync_status = 'ok'")
            }
            ds_names = {r["ds_id"]: r["name"] for r in self.db.all("SELECT ds_id, name FROM datasets")}

            sem = asyncio.Semaphore(SYNC_CONCURRENCY)
            fetch_sem = asyncio.Semaphore(INPUT_FETCH_CONCURRENCY)
            schema_cache: dict[str, asyncio.Future] = {}

            async def one(f: dict[str, Any]):
                fid = f["flow_id"]
                if not force and fid in existing_ok:
                    self.progress["skipped"] += 1
                    self.progress["done"] += 1
                    return
                async with sem:
                    try:
                        await self.sync_one_flow(
                            fid,
                            flow_name=f["name"] or "",
                            flow_dir=f["dir_path"] or "",
                            dataset_names=ds_names,
                            schema_cache=schema_cache,
                            fetch_sem=fetch_sem,
                        )
                        self.progress["synced"] += 1
                    except Exception as e:
                        msg = getattr(e, "message", None) or str(e).split("\n")[0][:300]
                        self.db.execute(
                            """
                            INSERT OR REPLACE INTO perf_etl_catalog(
                                flow_id, name, dir_path, version, utime, status, trigger_type,
                                cron_json, last_exec_json, node_count, sql_node_count, join_node_count,
                                agg_node_count, branch_node_count, input_ids_json, outputs_json,
                                etl_json, summary_json, sync_status, sync_error, synced_at
                            ) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 'null', 'null', 0, 0, 0, 0, 0, '[]', '[]', '{}', '{}', 'error', ?, ?)
                            """,
                            (fid, f["name"] or fid, f["dir_path"] or "", msg, now()),
                        )
                        self.progress["failed"] += 1
                    finally:
                        self.progress["done"] += 1

            await asyncio.gather(*(one(f) for f in flows))
            self.db.set_meta("perf_etl_synced_at", now())
            self.last_status = "ok"
        except asyncio.CancelledError:
            self.error = "预同步已取消"
            self.last_status = "error"
            raise
        except Exception as e:
            self.error = getattr(e, "message", None) or str(e)[:300]
            self.last_status = "error"
        finally:
            self.finished_at = now()


class PerfDownstreamBatchJob:
    """Bounded-concurrency background job verifying downstream BI cards via Guandata resource-atlas (24h cached)."""

    MAX_FLOWS = 30
    CONCURRENCY = 3

    def __init__(self, client: GuanClient, db: Database):
        self.client = client
        self.db = db
        self.task: asyncio.Task | None = None
        self.progress: dict[str, int] = {"done": 0, "total": 0, "succeeded": 0, "failed": 0}
        self.current_flow_name: str = ""
        self.error: str | None = None
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.last_status: str | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def status(self) -> dict[str, Any]:
        return {
            "running": self.running,
            "currentFlowName": self.current_flow_name,
            "error": self.error,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "lastStatus": self.last_status,
            **self.progress,
        }

    def start(self, flow_ids: list[str], *, force_refresh: bool = False) -> dict[str, Any]:
        clean = list(dict.fromkeys(str(f).strip() for f in flow_ids if str(f).strip()))[: self.MAX_FLOWS]
        if not clean:
            return self.status()
        if not self.running:
            self.progress = {"done": 0, "total": len(clean), "succeeded": 0, "failed": 0}
            self.current_flow_name = ""
            self.error = None
            self.started_at = now()
            self.finished_at = None
            self.last_status = None
            self.task = asyncio.create_task(self.run(clean, force_refresh=force_refresh))
        return self.status()

    async def stop(self):
        if self.task and not self.task.done():
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass

    async def run(self, flow_ids: list[str], *, force_refresh: bool = False):
        sem = asyncio.Semaphore(self.CONCURRENCY)
        names_map = {
            r["flow_id"]: r["name"]
            for r in self.db.all("SELECT flow_id, name FROM etl_flows")
        }

        async def _one(fid: str):
            async with sem:
                self.current_flow_name = names_map.get(fid) or fid
                try:
                    res = await fetch_etl_downstream_consumption(
                        self.client, self.db, fid, force_refresh=force_refresh
                    )
                    if res.get("cardVerified"):
                        self.progress["succeeded"] += 1
                    else:
                        self.progress["failed"] += 1
                except Exception:
                    self.progress["failed"] += 1
                finally:
                    self.progress["done"] += 1

        try:
            await asyncio.gather(*(_one(fid) for fid in flow_ids))
            self.current_flow_name = ""
            self.last_status = "ok"
        except asyncio.CancelledError:
            self.error = "下游卡片核验已取消"
            self.last_status = "error"
            raise
        except Exception as e:
            self.error = str(e)[:300]
            self.last_status = "error"
        finally:
            self.finished_at = now()


class PerfService:
    """Coordinates ETL performance pre-sync, input preparation, EXPLAIN/profile execution, and Spark UI persistence."""

    def __init__(
        self,
        client: GuanClient,
        db: Database,
        catalog: Catalog,
        query_service: QueryService,
        spark: MonitorSparkEngine,
        *,
        spark_ui: SparkUIClient | None = None,
        perf_dir: Path = PERF_SPARK_DIR,
    ):
        self.client = client
        self.db = db
        self.catalog = catalog
        self.query_service = query_service
        self.spark = spark
        self.spark_ui = spark_ui or SparkUIClient(SPARK_UI_URL)
        self.perf_dir = perf_dir
        self.sync_job = PerfEtlSyncJob(client, db, catalog)
        self.quick_audit_job = PerfQuickAuditJob(db)
        self.batch_explain_job = PerfBatchExplainJob(db, self._start_explain_for_batch, self._wait_for_run)
        self.downstream_batch_job = PerfDownstreamBatchJob(client, db)
        self.owner_sync_job = PerfOwnerSyncJob(client, db)
        self._active_runs: dict[int, asyncio.Task] = {}
        self._sample_locks: dict[str, asyncio.Lock] = {}

        # Mark runs left in `running` from a previous server instance as interrupted.
        stamp = now()
        self.db.execute(
            "UPDATE perf_runs SET status = 'interrupted', error = COALESCE(error, '服务重启，性能分析中断'), "
            "finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
            (stamp,),
        )

    async def _start_explain_for_batch(self, flow_id: str) -> dict[str, Any]:
        return await self.start_run(flow_id, mode="explain", include_online_history=True)

    async def _wait_for_run(self, run_id: int) -> dict[str, Any]:
        task = self._active_runs.get(run_id)
        if task is not None:
            try:
                await task
            except Exception:
                pass
        return self.get_run(run_id)

    def _sample_lock(self, ds_id: str) -> asyncio.Lock:
        lock = self._sample_locks.get(ds_id)
        if lock is None:
            lock = asyncio.Lock()
            self._sample_locks[ds_id] = lock
        return lock

    async def stop(self):
        await self.sync_job.stop()
        await self.quick_audit_job.stop()
        await self.batch_explain_job.stop()
        await self.downstream_batch_job.stop()
        await self.owner_sync_job.stop()
        tasks = list(self._active_runs.values())
        for t in tasks:
            if not t.done():
                t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    # ---- overview & ETL directory ----
    async def overview(self) -> dict[str, Any]:
        spark_status = self.spark.status()
        ui_status = await self.spark_ui.status()
        sync_status = self.sync_job.status()
        analyzed_flows = int(
            (self.db.one("SELECT COUNT(DISTINCT flow_id) n FROM perf_runs WHERE status = 'done'") or {}).get("n") or 0
        )
        sample_count = int((self.db.one("SELECT COUNT(*) n FROM perf_sample_snapshots") or {}).get("n") or 0)
        recent_runs = self.list_runs(limit=15)
        lb_cache = self.db.one(
            "SELECT days, fetched_at FROM perf_online_cache WHERE scope_key LIKE 'leaderboard:%' ORDER BY fetched_at DESC LIMIT 1"
        )
        return {
            "spark": {
                "listening": spark_status["listening"],
                "snapshotCount": spark_status["snapshotCount"],
                "sampleCount": sample_count,
            },
            "sparkUi": ui_status,
            "sync": sync_status,
            "quickAudit": self.quick_audit_job.status(),
            "batchExplain": self.batch_explain_job.status(),
            "downstreamBatch": self.downstream_batch_job.status(),
            "ownerSync": self.owner_sync_job.status(),
            "writebackSync": get_writeback_sync_status(self.db),
            "leaderboardCachedAt": lb_cache["fetched_at"] if lb_cache else None,
            "analyzedFlowCount": analyzed_flows,
            "recentRuns": recent_runs,
        }

    def list_etls(self, q_text: str = "", filter_mode: str = "all") -> dict[str, Any]:
        """Return merged list of all Guandata ETLs with pre-sync summary & latest perf run status."""
        rows = self.db.all(
            """
            SELECT
                f.flow_id AS flowId,
                COALESCE(p.name, f.name) AS name,
                COALESCE(NULLIF(p.dir_path, ''), f.dir_path, '') AS dirPath,
                COALESCE(p.status, f.status) AS etlStatus,
                p.version AS version,
                p.utime AS utime,
                p.trigger_type AS triggerType,
                p.node_count AS nodeCount,
                p.sql_node_count AS sqlNodeCount,
                p.join_node_count AS joinNodeCount,
                p.agg_node_count AS aggNodeCount,
                p.branch_node_count AS branchNodeCount,
                p.input_ids_json AS inputIdsJson,
                p.outputs_json AS outputsJson,
                p.sync_status AS syncStatus,
                p.sync_error AS syncError,
                p.synced_at AS syncedAt,
                es.saved_id AS savedSqlId
            FROM etl_flows f
            LEFT JOIN perf_etl_catalog p ON p.flow_id = f.flow_id
            LEFT JOIN etl_sql_files es ON es.flow_id = f.flow_id
            ORDER BY dirPath, name
            """
        )

        # Latest completed or running run per flow_id.
        latest_by_flow: dict[str, dict[str, Any]] = {}
        for r in self.db.all(
            """
            SELECT id, flow_id, mode, status, headline, risk_score, risk_counts_json,
                   total_local_ms, started_at, finished_at
            FROM perf_runs
            ORDER BY id DESC
            """
        ):
            fid = r["flow_id"]
            if fid not in latest_by_flow:
                latest_by_flow[fid] = {
                    "id": r["id"],
                    "mode": r["mode"],
                    "status": r["status"],
                    "headline": r["headline"],
                    "riskScore": r["risk_score"],
                    "riskCounts": json.loads(r["risk_counts_json"] or "{}"),
                    "totalLocalMs": r["total_local_ms"],
                    "startedAt": r["started_at"],
                    "finishedAt": r["finished_at"],
                }

        quick_by_flow: dict[str, dict[str, Any]] = {}
        for qr in self.db.all(
            """
            SELECT flow_id, risk_score, risk_counts_json, sub_scores_json, top_issue, max_input_rows, evaluated_at
            FROM perf_quick_scores
            """
        ):
            quick_by_flow[qr["flow_id"]] = {
                "riskScore": qr["risk_score"],
                "riskCounts": json.loads(qr["risk_counts_json"] or "{}"),
                "subScores": json.loads(qr["sub_scores_json"] or "{}"),
                "topIssue": qr["top_issue"] or "",
                "maxInputRows": qr["max_input_rows"] or 0,
                "evaluatedAt": qr["evaluated_at"],
            }

        owner_by_flow = load_flow_owner_map(self.db)
        needle = q_text.strip().casefold()
        items: list[dict[str, Any]] = []
        counts = {"total": 0, "synced": 0, "analyzed": 0, "highRisk": 0}

        for r in rows:
            fid = r["flowId"]
            is_synced = r["syncStatus"] == "ok"
            latest = latest_by_flow.get(fid)
            qscore = quick_by_flow.get(fid)
            owner = owner_by_flow.get(fid)
            is_analyzed = bool((latest and latest["status"] == "done") or qscore)
            has_high = bool(
                (latest and latest["status"] == "done" and (latest.get("riskCounts") or {}).get("high", 0) > 0)
                or (not (latest and latest["status"] == "done") and qscore and (qscore.get("riskCounts") or {}).get("high", 0) > 0)
            )

            counts["total"] += 1
            if is_synced:
                counts["synced"] += 1
            if is_analyzed:
                counts["analyzed"] += 1
            if has_high:
                counts["highRisk"] += 1

            if filter_mode == "synced" and not is_synced:
                continue
            if filter_mode == "analyzed" and not is_analyzed:
                continue
            if filter_mode == "high_risk" and not has_high:
                continue
            if needle:
                owner_hay = f"{(owner or {}).get('displayName') or ''} {(owner or {}).get('guanName') or ''} {(owner or {}).get('primaryDeptPath') or ''}"
                hay = f"{r['name'] or ''} {r['dirPath'] or ''} {fid} {owner_hay}".casefold()
                if needle not in hay:
                    continue

            items.append(
                {
                    "flowId": fid,
                    "name": r["name"] or fid,
                    "dirPath": r["dirPath"] or "",
                    "etlStatus": r["etlStatus"],
                    "version": r["version"],
                    "utime": r["utime"],
                    "triggerType": r["triggerType"],
                    "nodeCount": r["nodeCount"] or 0,
                    "sqlNodeCount": r["sqlNodeCount"] or 0,
                    "joinNodeCount": r["joinNodeCount"] or 0,
                    "aggNodeCount": r["aggNodeCount"] or 0,
                    "branchNodeCount": r["branchNodeCount"] or 0,
                    "inputCount": len(json.loads(r["inputIdsJson"] or "[]")),
                    "outputs": json.loads(r["outputsJson"] or "[]"),
                    "syncStatus": r["syncStatus"] or "pending",
                    "syncError": r["syncError"],
                    "syncedAt": r["syncedAt"],
                    "savedSqlId": r["savedSqlId"],
                    "ownerName": (owner or {}).get("displayName") or None,
                    "deptLabel": (owner or {}).get("primaryLeafDept") or None,
                    "latestRun": latest,
                    "quickScore": qscore,
                }
            )

        return {
            "items": items,
            "counts": counts,
            "sync": self.sync_job.status(),
        }

    def _input_readiness(self, input_ids: list[str]) -> list[dict[str, Any]]:
        """Inspect local Spark availability (monitor_db full / perf_sample_db sample / missing) for input datasets."""
        if not input_ids:
            return []
        placeholders = ",".join("?" * len(input_ids))
        ds_map = {
            r["ds_id"]: r
            for r in self.db.all(
                f"SELECT ds_id, name, dir_path, display_type, row_count, col_count, utime FROM datasets WHERE ds_id IN ({placeholders})",
                input_ids,
            )
        }
        mon_map = {
            r["dataset_id"]: r
            for r in self.db.all(
                f"SELECT * FROM monitor_snapshots WHERE dataset_id IN ({placeholders})",
                input_ids,
            )
        }
        sample_map = {
            r["dataset_id"]: r
            for r in self.db.all(
                f"SELECT * FROM perf_sample_snapshots WHERE dataset_id IN ({placeholders})",
                input_ids,
            )
        }
        col_cached = {
            r["ds_id"]
            for r in self.db.all(
                f"SELECT ds_id FROM dataset_columns WHERE ds_id IN ({placeholders})",
                input_ids,
            )
        }
        max_local_rows = self.spark.effective_max_rows()

        result: list[dict[str, Any]] = []
        for ds_id in input_ids:
            ds = ds_map.get(ds_id) or {}
            mon = mon_map.get(ds_id)
            smp = sample_map.get(ds_id)
            mon_ok = bool(
                mon
                and mon.get("parquet_dir")
                and Path(mon["parquet_dir"]).is_dir()
                and (mon["row_count"] == 0 or any(Path(mon["parquet_dir"]).glob("*.parquet")))
            )
            smp_ok = bool(
                smp
                and smp.get("parquet_dir")
                and Path(smp["parquet_dir"]).is_dir()
                and (smp["row_count"] == 0 or any(Path(smp["parquet_dir"]).glob("*.parquet")))
            )
            guan_rows = ds.get("row_count")
            exceeds_full_limit = isinstance(guan_rows, int) and guan_rows > max_local_rows

            if mon_ok:
                source_type = "monitor_full"
                spark_table = mon["spark_table"]
                local_rows = mon["row_count"]
                synced_at = mon["synced_at"]
            elif smp_ok:
                source_type = "sample"
                spark_table = smp["spark_table"]
                local_rows = smp["row_count"]
                synced_at = smp["synced_at"]
            else:
                source_type = "missing"
                spark_table = None
                local_rows = None
                synced_at = None

            result.append(
                {
                    "datasetId": ds_id,
                    "datasetName": ds.get("name") or (mon["dataset_name"] if mon else None) or (smp["dataset_name"] if smp else None) or ds_id,
                    "dirPath": ds.get("dir_path") or "",
                    "displayType": ds.get("display_type"),
                    "guanRowCount": guan_rows,
                    "colCount": ds.get("col_count"),
                    "schemaCached": ds_id in col_cached,
                    "sourceType": source_type,
                    "sparkTable": spark_table,
                    "localRowCount": local_rows,
                    "syncedAt": synced_at,
                    "sampleLimit": smp["sample_limit"] if smp_ok else None,
                    "sampleFilterSql": smp["filter_sql"] if smp_ok else "",
                    "exceedsFullLimit": exceeds_full_limit,
                    "maxLocalRows": max_local_rows,
                }
            )
        return result

    async def get_etl_detail(self, flow_id: str, *, refresh: bool = False) -> dict[str, Any]:
        """Return pre-synced ETL node detail, input readiness, and past perf runs (auto-fetches if not yet synced)."""
        row = self.db.one("SELECT * FROM perf_etl_catalog WHERE flow_id = ?", (flow_id,))
        flow_meta = self.db.one("SELECT * FROM etl_flows WHERE flow_id = ?", (flow_id,))
        if refresh or not row or row.get("sync_status") != "ok" or not row.get("etl_json") or row["etl_json"] == "{}":
            try:
                await self.sync_job.sync_one_flow(
                    flow_id,
                    flow_name=(flow_meta or {}).get("name") or "",
                    flow_dir=(flow_meta or {}).get("dir_path") or "",
                )
            except GuanError as e:
                if not row:
                    raise PerfError(e.code, f"拉取观远 ETL 详情失败：{e.message}", e.status) from None
            row = self.db.one("SELECT * FROM perf_etl_catalog WHERE flow_id = ?", (flow_id,))
        if not row:
            raise PerfError("ETL_NOT_FOUND", f"未找到观远 ETL：{flow_id}", 404)

        summary = json.loads(row["summary_json"] or "{}")
        input_ids = json.loads(row["input_ids_json"] or "[]")
        inputs = self._input_readiness(input_ids)
        es = self.db.one("SELECT saved_id FROM etl_sql_files WHERE flow_id = ?", (flow_id,))
        runs = self.list_runs(flow_id=flow_id, limit=20)
        all_ready = all(i["sourceType"] != "missing" for i in inputs) if inputs else True

        local_ds = compute_local_downstream_map(self.db).get(flow_id) or {
            "outputCount": len(summary.get("outputs") or []),
            "outputDsIds": [],
            "downstreamEtlCount": 0,
        }
        cached_ds = load_downstream_cache_map(self.db).get(flow_id)
        wb_info = load_flow_writeback_map(self.db, {flow_id: local_ds}).get(flow_id) or {
            "count": 0,
            "typeCounts": {},
            "tasks": [],
        }
        downstream_info = {
            "flowId": flow_id,
            "outputCount": int(local_ds["outputCount"]),
            "outputDsIds": local_ds["outputDsIds"],
            "downstreamEtlCount": max(
                int(local_ds["downstreamEtlCount"]),
                int(cached_ds["downstreamEtlCount"]) if cached_ds else 0,
            ),
            "downstreamDatasets": int(cached_ds["downstreamDatasets"]) if cached_ds else 0,
            "downstreamPages": int(cached_ds["downstreamPages"]) if cached_ds else 0,
            "downstreamCards": int(cached_ds["downstreamCards"]) if cached_ds else 0,
            "downstreamWritebacks": int(wb_info["count"]),
            "writebackTypes": wb_info["typeCounts"],
            "writebackTasks": wb_info["tasks"],
            "cardVerified": bool(cached_ds and cached_ds.get("cardVerified")),
            "fetchedAt": cached_ds.get("fetchedAt") if cached_ds else None,
        }

        return {
            "flowId": flow_id,
            "name": row["name"],
            "dirPath": row["dir_path"],
            "version": row["version"],
            "utime": row["utime"],
            "status": row["status"],
            "triggerType": row["trigger_type"],
            "cron": json.loads(row["cron_json"] or "null"),
            "lastExecution": json.loads(row["last_exec_json"] or "null"),
            "syncStatus": row["sync_status"],
            "syncError": row["sync_error"],
            "syncedAt": row["synced_at"],
            "savedSqlId": es["saved_id"] if es else None,
            "summary": summary,
            "inputs": inputs,
            "allInputsReady": all_ready,
            "downstream": downstream_info,
            "owner": get_flow_owner(self.db, flow_id),
            "runs": runs,
        }

    # ---- online execution history, slow-ETL leaderboard & quick audit ----
    async def get_online_history(self, flow_id: str, days: int = 14, *, refresh: bool = False) -> dict[str, Any]:
        """Query Guandata ops task history with exec/queue/parallelism triage and short-term SQLite cache."""
        row = self.db.one(
            "SELECT COALESCE(p.name, f.name) AS name FROM etl_flows f "
            "LEFT JOIN perf_etl_catalog p ON p.flow_id = f.flow_id WHERE f.flow_id = ?",
            (flow_id,),
        )
        if not row:
            p = self.db.one("SELECT name FROM perf_etl_catalog WHERE flow_id = ?", (flow_id,))
            flow_name = p["name"] if p else flow_id
        else:
            flow_name = row["name"] or flow_id
        return await fetch_etl_online_history(
            self.client,
            self.db,
            flow_id,
            flow_name,
            days=days,
            refresh=refresh,
        )

    async def get_slow_leaderboard(self, days: int = 7, *, refresh: bool = False) -> dict[str, Any]:
        """Aggregate Guandata ETL_COMBINED history into the overview slow-ETL leaderboard."""
        return await fetch_slow_leaderboard(self.client, self.db, days=days, refresh=refresh)

    async def get_task_error(
        self,
        task_id: str,
        *,
        flow_id: str = "",
        task_status: str = "",
        refresh: bool = False,
    ) -> dict[str, Any]:
        """Fetch (or read permanently cached) failed task process message and Job-Engine fingerprint."""
        return await fetch_task_error_detail(
            self.client,
            self.db,
            task_id,
            flow_id=flow_id,
            task_status=task_status,
            force_refresh=refresh,
        )

    async def get_etl_downstream(self, flow_id: str, *, refresh: bool = False) -> dict[str, Any]:
        """Verify an ETL's downstream BI pages/cards via Guandata resource-atlas (24h SQLite cached)."""
        return await fetch_etl_downstream_consumption(
            self.client,
            self.db,
            flow_id,
            force_refresh=refresh,
        )

    async def sync_writeback(self, *, force: bool = True) -> dict[str, Any]:
        """Force-refresh (or lazily refresh) the Guandata data-writeback directory cache."""
        return await sync_writeback_directory(self.client, self.db, force=force)

    async def get_etl_audit_history(self, flow_id: str, *, refresh: bool = False) -> dict[str, Any]:
        """On-demand Guandata audit log lookup for one ETL's recent saves/edits (1h + utime cached)."""
        row = self.db.one("SELECT utime FROM perf_etl_catalog WHERE flow_id = ?", (flow_id,))
        utime_str = str((row or {}).get("utime") or "")
        return await fetch_etl_audit_history(
            self.client,
            self.db,
            flow_id,
            etl_utime=utime_str,
            force_refresh=refresh,
        )

    def start_downstream_batch(
        self,
        flow_ids: list[str] | None = None,
        *,
        days: int = 7,
        limit: int = 30,
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        """Start bounded background card verification for selected ETLs or top high-compute 0-downstream-ETL candidates."""
        limit = max(1, min(PerfDownstreamBatchJob.MAX_FLOWS, int(limit)))
        picked = [str(f).strip() for f in (flow_ids or []) if str(f).strip()]
        if not picked:
            local_ds = compute_local_downstream_map(self.db)
            atlas_cache = load_downstream_cache_map(self.db)
            wb_map = load_flow_writeback_map(self.db, local_ds)
            flows_by_name = {
                str(r["name"] or "").strip(): r["flow_id"]
                for r in self.db.all("SELECT flow_id, name FROM etl_flows")
            }
            known_ids = {r["flow_id"] for r in self.db.all("SELECT flow_id FROM etl_flows")}
            # Read latest cached leaderboard for target days (fallback to any cached leaderboard)
            lb_row = self.db.one(
                "SELECT payload_json FROM perf_online_cache WHERE scope_key = ?",
                (f"leaderboard:{days}",),
            ) or self.db.one(
                "SELECT payload_json FROM perf_online_cache WHERE scope_key LIKE 'leaderboard:%' ORDER BY fetched_at DESC LIMIT 1"
            )
            lb_items: list[dict[str, Any]] = []
            if lb_row:
                try:
                    lb_items = json.loads(lb_row["payload_json"] or "{}").get("items") or []
                except ValueError:
                    lb_items = []
            for it in lb_items:
                oid = str(it.get("objectId") or "").strip()
                oname = str(it.get("objectName") or "").strip()
                fid = oid if oid in known_ids else flows_by_name.get(oname)
                if not fid:
                    continue
                lds = local_ds.get(fid) or {"downstreamEtlCount": 0}
                if int(lds.get("downstreamEtlCount") or 0) > 0:
                    continue
                if int((wb_map.get(fid) or {}).get("count") or 0) > 0:
                    continue
                if not force_refresh:
                    ac = atlas_cache.get(fid)
                    if ac and ac.get("fresh"):
                        continue
                if fid not in picked:
                    picked.append(fid)
                if len(picked) >= limit:
                    break
        if not picked:
            return {**self.downstream_batch_job.status(), "skippedAllCached": True}
        return self.downstream_batch_job.start(picked[:limit], force_refresh=force_refresh)

    @staticmethod
    def _extract_top_hotspot(steps_json: str | None) -> dict[str, Any] | None:
        try:
            steps = json.loads(steps_json or "[]")
        except ValueError:
            return None
        compute = [s for s in steps if isinstance(s, dict) and s.get("type") != "INPUT_DATASET"]
        if not compute:
            return None
        top = max(compute, key=lambda s: (float(s.get("sharePct") or 0.0), float(s.get("durationMs") or 0.0)))
        return {
            "stepId": top.get("id"),
            "seq": int(top.get("seq") or 0),
            "name": str(top.get("name") or ""),
            "typeLabel": str(top.get("typeLabel") or top.get("type") or ""),
            "sharePct": round(float(top.get("sharePct") or 0.0), 1),
            "shareKind": top.get("shareKind") or "estimated",
            "durationMs": top.get("durationMs"),
            "rowRatio": top.get("rowRatio"),
            "maxSkewRatio": top.get("maxSkewRatio"),
            "shuffleWriteBytes": int(top.get("shuffleWriteBytes") or 0),
            "diskBytesSpilled": int(top.get("diskBytesSpilled") or 0),
        }

    async def get_unified_rankings(self, days: int = 7, *, refresh: bool = False) -> dict[str, Any]:
        """Unified Level-1 board merging Guandata online slow ETLs, static quick-audit scores, local EXPLAIN/Profile runs,
        downstream ETL/card consumption, owner/department info, and 4-quadrant governance ROI tags into a single table.
        """
        self.owner_sync_job.maybe_start_auto_sync()
        wb_sync = await sync_writeback_directory(self.client, self.db, force=refresh)
        lb = await fetch_slow_leaderboard(self.client, self.db, days=days, refresh=refresh)
        owner_by_flow = load_flow_owner_map(self.db)

        # Load local completed perf_runs (latest overall + latest profile run per flow)
        latest_run_by_flow: dict[str, dict[str, Any]] = {}
        latest_profile_by_flow: dict[str, dict[str, Any]] = {}
        for r in self.db.all(
            """
            SELECT id, flow_id, flow_name, dir_path, mode, risk_score, risk_counts_json,
                   diff_json, headline, total_local_ms, steps_json, finished_at
            FROM perf_runs
            WHERE status = 'done'
            ORDER BY id DESC
            """
        ):
            fid = r["flow_id"]
            if fid not in latest_run_by_flow:
                latest_run_by_flow[fid] = r
            if r["mode"] == "profile" and fid not in latest_profile_by_flow:
                latest_profile_by_flow[fid] = r

        quick_by_flow = {
            r["flow_id"]: r
            for r in self.db.all("SELECT * FROM perf_quick_scores")
        }
        flows_by_id = {
            r["flow_id"]: r
            for r in self.db.all("SELECT flow_id, name, dir_path FROM etl_flows")
        }
        cat_by_id = {
            r["flow_id"]: r
            for r in self.db.all("SELECT flow_id, name, dir_path, node_count, trigger_type, sync_status FROM perf_etl_catalog")
        }
        local_ds_map = compute_local_downstream_map(self.db)
        atlas_cache = load_downstream_cache_map(self.db)
        wb_map = load_flow_writeback_map(self.db, local_ds_map, max_tasks_per_flow=10)

        unified: list[dict[str, Any]] = []
        seen_flow_ids: set[str] = set()

        # 1. Start with online-active ETLs from leaderboard (already enriched with local metadata/downstream/governance)
        for it in lb.get("items") or []:
            fid = it.get("flowId")
            if fid:
                seen_flow_ids.add(fid)
            lrun = latest_run_by_flow.get(fid or "")
            prun = latest_profile_by_flow.get(fid or "")
            qrow = quick_by_flow.get(fid or "")
            cat = cat_by_id.get(fid or "")

            top_hotspot = None
            score_delta = None
            latest_run_mode = None
            latest_run_finished_at = None
            if lrun:
                top_hotspot = self._extract_top_hotspot(lrun["steps_json"])
                latest_run_mode = lrun["mode"]
                latest_run_finished_at = lrun["finished_at"]
                try:
                    d_obj = json.loads(lrun["diff_json"] or "null")
                    if isinstance(d_obj, dict):
                        score_delta = d_obj.get("scoreDelta")
                except ValueError:
                    pass
            elif qrow and qrow.get("top_step_name"):
                top_hotspot = {
                    "stepId": None,
                    "seq": 0,
                    "name": qrow["top_step_name"],
                    "typeLabel": "静态快评",
                    "sharePct": 0.0,
                    "shareKind": "estimated",
                    "durationMs": None,
                    "rowRatio": None,
                    "maxSkewRatio": None,
                    "shuffleWriteBytes": 0,
                    "diskBytesSpilled": 0,
                }

            local_profile_ms = int(prun["total_local_ms"]) if prun and prun.get("total_local_ms") else None
            owner_info = owner_by_flow.get(fid or "") or owner_by_flow.get(str(it.get("objectId") or ""))

            unified.append(
                {
                    **it,
                    "name": it.get("objectName") or (flows_by_id.get(fid or "") or {}).get("name") or fid or "未知 ETL",
                    "hasOnline": True,
                    "triggerType": (cat or {}).get("trigger_type"),
                    "owner": owner_info,
                    "localProfileMs": local_profile_ms,
                    "latestRunMode": latest_run_mode,
                    "latestRunFinishedAt": latest_run_finished_at,
                    "scoreDelta": score_delta,
                    "topHotspot": top_hotspot,
                    "maxInputRows": int(qrow["max_input_rows"] or 0) if qrow else 0,
                }
            )

        # 2. Union local-only ETLs that have a completed perf_run or quick_score (not in online window)
        local_only_ids = list(
            dict.fromkeys([*latest_run_by_flow.keys(), *quick_by_flow.keys()])
        )
        for fid in local_only_ids:
            if fid in seen_flow_ids:
                continue
            seen_flow_ids.add(fid)
            fmeta = flows_by_id.get(fid)
            cat = cat_by_id.get(fid)
            lrun = latest_run_by_flow.get(fid)
            prun = latest_profile_by_flow.get(fid)
            qrow = quick_by_flow.get(fid)

            name = (
                (cat or {}).get("name")
                or (fmeta or {}).get("name")
                or (lrun or {}).get("flow_name")
                or (qrow or {}).get("flow_name")
                or fid
            )
            dir_p = (
                (fmeta or {}).get("dir_path")
                or (cat or {}).get("dir_path")
                or (lrun or {}).get("dir_path")
                or (qrow or {}).get("dir_path")
                or ""
            )

            local_score: int | None = None
            local_score_kind = "none"
            risk_counts: dict[str, int] = {}
            latest_run_id: int | None = None
            latest_run_mode: str | None = None
            latest_run_finished_at: str | None = None
            score_delta = None
            top_issue = ""
            top_hotspot = None
            if lrun:
                local_score = int(lrun["risk_score"])
                local_score_kind = str(lrun["mode"] or "explain")
                risk_counts = json.loads(lrun["risk_counts_json"] or "{}")
                latest_run_id = int(lrun["id"])
                latest_run_mode = lrun["mode"]
                latest_run_finished_at = lrun["finished_at"]
                top_issue = lrun.get("headline") or ""
                top_hotspot = self._extract_top_hotspot(lrun["steps_json"])
                try:
                    d_obj = json.loads(lrun["diff_json"] or "null")
                    if isinstance(d_obj, dict):
                        score_delta = d_obj.get("scoreDelta")
                except ValueError:
                    pass
            elif qrow:
                local_score = int(qrow["risk_score"])
                local_score_kind = "quick"
                risk_counts = json.loads(qrow["risk_counts_json"] or "{}")
                top_issue = qrow.get("top_issue") or ""
                if qrow.get("top_step_name"):
                    top_hotspot = {
                        "stepId": None,
                        "seq": 0,
                        "name": qrow["top_step_name"],
                        "typeLabel": "静态快评",
                        "sharePct": 0.0,
                        "shareKind": "estimated",
                        "durationMs": None,
                        "rowRatio": None,
                        "maxSkewRatio": None,
                        "shuffleWriteBytes": 0,
                        "diskBytesSpilled": 0,
                    }

            lds = local_ds_map.get(fid) or {"outputCount": 0, "outputDsIds": [], "downstreamEtlCount": 0}
            ac = atlas_cache.get(fid)
            wb = wb_map.get(fid) or {"count": 0, "typeCounts": {}, "tasks": []}
            ds_etls = max(int(lds["downstreamEtlCount"]), int(ac["downstreamEtlCount"]) if ac else 0)
            ds_writebacks = int(wb["count"])
            card_verified = bool(ac and ac.get("cardVerified"))
            ds_cards = int(ac["downstreamCards"]) if card_verified and ac else None
            ds_pages = int(ac["downstreamPages"]) if card_verified and ac else None

            gov = classify_governance_quadrant(
                p90_exec_sec=None,
                total_cpu_sec=None,
                total_exec_sec=None,
                runs_per_day=None,
                triage_kind=None,
                unstable_rate=None,
                risk_score=local_score,
                downstream_etl_count=ds_etls,
                downstream_cards=ds_cards,
                card_verified=card_verified,
                has_online=False,
                downstream_writebacks=ds_writebacks,
            )

            unified.append(
                {
                    "objectId": fid,
                    "objectName": name,
                    "name": name,
                    "flowId": fid,
                    "inLocalCatalog": bool(fmeta),
                    "dirPath": dir_p,
                    "nodeCount": int((cat or {}).get("node_count") or 0),
                    "syncStatus": (cat or {}).get("sync_status") or "pending",
                    "triggerType": (cat or {}).get("trigger_type"),
                    "hasOnline": False,
                    "runCount": 0,
                    "runsPerDay": 0.0,
                    "successCount": 0,
                    "failedCount": 0,
                    "canceledCount": 0,
                    "unstableRate": 0.0,
                    "latestStatus": None,
                    "latestSubmitTime": None,
                    "latestExecSec": None,
                    "avgExecSec": 0.0,
                    "p50ExecSec": 0.0,
                    "p90ExecSec": 0.0,
                    "maxExecSec": 0.0,
                    "volatilityRatio": None,
                    "avgDurationSec": 0.0,
                    "avgQueueSec": 0.0,
                    "p90QueueSec": 0.0,
                    "avgQueueRatio": 0.0,
                    "avgCpuTimeSec": None,
                    "p90CpuTimeSec": None,
                    "totalExecSec": 0.0,
                    "totalCpuTimeSec": 0.0,
                    "avgParallelism": None,
                    "daytimePeakRatio": 0.0,
                    "peakHourHitRatio": 0.0,
                    "execTrend": [],
                    "recentRuns": [],
                    "latestErrorFingerprint": None,
                    "triage": None,
                    "localScore": local_score,
                    "localScoreKind": local_score_kind,
                    "latestRunId": latest_run_id,
                    "latestRunMode": latest_run_mode,
                    "latestRunFinishedAt": latest_run_finished_at,
                    "localProfileMs": int(prun["total_local_ms"]) if prun and prun.get("total_local_ms") else None,
                    "scoreDelta": score_delta,
                    "riskCounts": risk_counts,
                    "topHotspot": top_hotspot,
                    "topIssue": top_issue,
                    "maxInputRows": int(qrow["max_input_rows"] or 0) if qrow else 0,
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
                    "owner": owner_by_flow.get(fid),
                }
            )

        # Default ranking: total CPU cost desc -> P90 exec desc -> total exec desc -> lowest local score
        unified.sort(
            key=lambda x: (
                0 if x.get("hasOnline") else 1,
                -(float(x.get("totalCpuTimeSec") or 0.0)),
                -(float(x.get("p90ExecSec") or x.get("avgExecSec") or 0.0)),
                -(float(x.get("totalExecSec") or 0.0)),
                int(x["localScore"]) if x.get("localScore") is not None else 999,
            )
        )

        counts = {
            "total": len(unified),
            "onlineActive": sum(1 for x in unified if x.get("hasOnline")),
            "core_slow": sum(1 for x in unified if (x.get("governance") or {}).get("quadrant") == "core_slow"),
            "zombie_confirmed": sum(1 for x in unified if (x.get("governance") or {}).get("quadrant") == "zombie_confirmed"),
            "high_freq_schedule": sum(1 for x in unified if (x.get("governance") or {}).get("quadrant") == "high_freq_schedule"),
            "low_priority": sum(1 for x in unified if (x.get("governance") or {}).get("quadrant") == "low_priority"),
            "cardCheckPending": sum(1 for x in unified if (x.get("governance") or {}).get("cardCheckPending")),
            "highRisk": sum(
                1
                for x in unified
                if int((x.get("riskCounts") or {}).get("high") or 0) > 0
                or (x.get("localScore") is not None and int(x["localScore"]) < 60)
            ),
            "analyzed": sum(1 for x in unified if x.get("localScore") is not None),
            "profiled": sum(1 for x in unified if x.get("localProfileMs") is not None),
            "failedOrUnstable": sum(
                1 for x in unified if int(x.get("failedCount") or 0) + int(x.get("canceledCount") or 0) > 0
            ),
            "ownerAmbiguous": sum(1 for x in unified if (x.get("owner") or {}).get("matchStatus") == "ambiguous"),
            "ownerUnmatched": sum(1 for x in unified if (x.get("owner") or {}).get("matchStatus") == "unmatched"),
            "withWriteback": sum(1 for x in unified if int(x.get("downstreamWritebacks") or 0) > 0),
        }

        return {
            "available": bool(lb.get("available")) or len(unified) > 0,
            "onlineAvailable": bool(lb.get("available")),
            "error": lb.get("error"),
            "warning": lb.get("warning"),
            "days": int(lb.get("days") or days),
            "totalTasks": int(lb.get("totalTasks") or 0),
            "etlCount": int(lb.get("etlCount") or 0),
            "fetchedAt": lb.get("fetchedAt"),
            "cached": bool(lb.get("cached")),
            "stale": bool(lb.get("stale")),
            "triageCounts": lb.get("triageCounts") or {},
            "hourlyProfile": lb.get("hourlyProfile") or [],
            "peakSummary": lb.get("peakSummary"),
            "counts": counts,
            "downstreamBatch": self.downstream_batch_job.status(),
            "ownerSync": self.owner_sync_job.status(),
            "writebackSync": wb_sync,
            "items": unified,
        }

    # ---- owner directory & manual calibration ----
    def list_owners(self) -> dict[str, Any]:
        return {
            **list_owner_directory(self.db),
            "sync": self.owner_sync_job.status(),
        }

    async def search_dingtalk_owners(self, query: str) -> list[dict[str, Any]]:
        return await search_dingtalk_candidates(query, dws_provider=self.owner_sync_job.dws_provider)

    async def update_owner(
        self,
        owner_key: str,
        *,
        mode: str,
        ding_user_id: str | None = None,
        display_name: str | None = None,
        dept_path: str | None = None,
        title: str | None = None,
        manual_note: str = "",
    ) -> dict[str, Any]:
        try:
            return await update_owner_mapping(
                self.db,
                owner_key,
                mode=mode,
                ding_user_id=ding_user_id,
                display_name=display_name,
                dept_path=dept_path,
                title=title,
                manual_note=manual_note,
                dws_provider=self.owner_sync_job.dws_provider,
            )
        except ValueError as e:
            msg = str(e)
            status = 404 if "未找到责任人记录" in msg else 400
            raise PerfError("OWNER_UPDATE_FAILED", msg, status) from None

    def start_quick_audit(self, dir_prefix: str = "") -> dict[str, Any]:
        return self.quick_audit_job.start(dir_prefix)

    def list_quick_audit(self, dir_prefix: str = "", filter_mode: str = "all", q_text: str = "") -> dict[str, Any]:
        prefix = (dir_prefix or "").strip()
        needle = (q_text or "").strip().casefold()

        all_in_dir = [
            r for r in self.db.all("SELECT flow_id, dir_path FROM etl_flows")
            if under(r["dir_path"] or "", prefix)
        ]
        synced_in_dir = {
            r["flow_id"]
            for r in self.db.all("SELECT flow_id, dir_path FROM perf_etl_catalog WHERE sync_status = 'ok'")
            if under(r["dir_path"] or "", prefix)
        }
        latest_run_by_flow: dict[str, dict[str, Any]] = {}
        for rr in self.db.all(
            "SELECT id, flow_id, mode, risk_score, finished_at FROM perf_runs WHERE status = 'done' ORDER BY id DESC"
        ):
            if rr["flow_id"] not in latest_run_by_flow:
                latest_run_by_flow[rr["flow_id"]] = rr

        rows = [
            r for r in self.db.all(
                "SELECT * FROM perf_quick_scores ORDER BY risk_score ASC, max_input_rows DESC, flow_name ASC"
            )
            if under(r["dir_path"] or "", prefix)
        ]

        counts = {"total": 0, "highRisk": 0, "poor": 0, "syncedInDir": len(synced_in_dir), "totalInDir": len(all_in_dir)}
        items: list[dict[str, Any]] = []
        for r in rows:
            rc = json.loads(r["risk_counts_json"] or "{}")
            subs = json.loads(r["sub_scores_json"] or "{}")
            has_high = int(rc.get("high") or 0) > 0
            is_poor = int(r["risk_score"] or 0) < 60
            counts["total"] += 1
            if has_high:
                counts["highRisk"] += 1
            if is_poor:
                counts["poor"] += 1
            if filter_mode == "high_risk" and not has_high:
                continue
            if filter_mode == "poor" and not is_poor:
                continue
            if needle:
                hay = f"{r['flow_name']} {r['dir_path']} {r['top_issue']} {r['flow_id']}".casefold()
                if needle not in hay:
                    continue
            lrun = latest_run_by_flow.get(r["flow_id"])
            items.append(
                {
                    "flowId": r["flow_id"],
                    "flowName": r["flow_name"],
                    "dirPath": r["dir_path"] or "",
                    "etlVersion": r["etl_version"],
                    "riskScore": int(r["risk_score"]),
                    "subScores": subs,
                    "riskCounts": rc,
                    "headline": r["headline"] or "",
                    "topIssue": r["top_issue"] or "",
                    "topStepName": r["top_step_name"] or "",
                    "maxInputRows": int(r["max_input_rows"] or 0),
                    "evaluatedAt": r["evaluated_at"],
                    "latestRunId": int(lrun["id"]) if lrun else None,
                    "latestRunScore": int(lrun["risk_score"]) if lrun else None,
                    "latestRunMode": lrun["mode"] if lrun else None,
                }
            )
        return {
            "items": items,
            "counts": counts,
            "status": self.quick_audit_job.status(),
            "batchExplain": self.batch_explain_job.status(),
        }

    def start_batch_explain(self, flow_ids: list[str]) -> dict[str, Any]:
        if not flow_ids:
            raise PerfError("EMPTY_SELECTION", "请至少勾选 1 个 ETL 再启动批量 EXPLAIN")
        return self.batch_explain_job.start(flow_ids)

    # ---- input table preparation (full sync or SQL-paginated sample into perf_sample_db) ----
    async def prepare_input(
        self,
        ds_id: str,
        *,
        mode: str = "sample",
        sample_limit: int = DEFAULT_SAMPLE_LIMIT,
        filter_sql: str = "",
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        if mode == "full":
            try:
                res = await self.spark.sync_dataset(ds_id, force_refresh=force_refresh, auto_start=True)
            except (MonitorError, GuanError) as e:
                raise PerfError(getattr(e, "code", "SYNC_FAILED"), e.message, getattr(e, "status", 400)) from None
            return {
                "datasetId": ds_id,
                "datasetName": res["datasetName"],
                "mode": "full",
                "sourceType": "monitor_full",
                "sparkTable": res["sparkTable"],
                "rowCount": res["rowCount"],
                "action": res["action"],
                "syncedAt": res["syncedAt"],
            }

        if mode != "sample":
            raise PerfError("INVALID_MODE", f"不支持的数据准备模式：{mode}")

        limit_val = max(MIN_SAMPLE_LIMIT, min(MAX_SAMPLE_LIMIT, int(sample_limit or DEFAULT_SAMPLE_LIMIT)))
        clean_filter = (filter_sql or "").strip()
        if clean_filter:
            try:
                validate_filter_sql(clean_filter)
            except MonitorError as e:
                raise PerfError("INVALID_FILTER", f"抽样过滤条件不合法：{e.message}", 400) from None

        async with self._sample_lock(ds_id):
            try:
                detail = await self.client.json("GET", f"/api/data-source/{ds_id}")
            except GuanError as e:
                raise PerfError(e.code, f"读取数据集「{ds_id}」失败：{e.message}", e.status) from None

            ds_name = detail.get("name") or ds_id
            utime = str(detail.get("utime") or "")
            columns = _extract_columns_from_detail(detail)
            if not columns:
                raise PerfError("EMPTY_SCHEMA", f"数据集「{ds_name}」没有可用字段", 400)

            self.db.execute(
                "INSERT OR REPLACE INTO dataset_columns VALUES (?, ?, ?, ?)",
                (ds_id, detail.get("utime"), json.dumps(columns, ensure_ascii=False), now()),
            )

            await asyncio.to_thread(self.spark.cli.ensure_running, True)

            tbl_short = spark_table_name(ds_id)
            tbl_full = f"{PERF_SAMPLE_DB}.{tbl_short}"

            # Check reusable sample snapshot
            existing = self.db.one("SELECT * FROM perf_sample_snapshots WHERE dataset_id = ?", (ds_id,))
            if (
                not force_refresh
                and existing
                and existing["source_utime"] == utime
                and int(existing["sample_limit"]) == limit_val
                and (existing["filter_sql"] or "") == clean_filter
                and Path(existing["parquet_dir"]).is_dir()
                and (existing["row_count"] == 0 or any(Path(existing["parquet_dir"]).glob("*.parquet")))
            ):
                if await asyncio.to_thread(self._table_exists_in_db, PERF_SAMPLE_DB, tbl_short):
                    return {
                        "datasetId": ds_id,
                        "datasetName": ds_name,
                        "mode": "sample",
                        "sourceType": "sample",
                        "sparkTable": tbl_full,
                        "rowCount": existing["row_count"],
                        "action": "reused",
                        "syncedAt": existing["synced_at"],
                    }

            # Pull rows via paginated Guandata read-only SQL (1,000 rows per page).
            select_cols = ", ".join(q_ident(c["name"]) for c in columns)
            where_clause = f"\nWHERE {clean_filter}" if clean_filter else ""
            all_rows: list[list[Any]] = []
            offset = 0
            while len(all_rows) < limit_val:
                chunk_size = min(SAMPLE_PAGE_SIZE, limit_val - len(all_rows))
                page_sql = (
                    f"SELECT {select_cols}\nFROM {q_ident(ds_name)}{where_clause}\n"
                    f"LIMIT {chunk_size} OFFSET {offset}"
                )
                try:
                    body = await self.query_service._post(page_sql, [ds_id])
                    data = unwrap(body)
                except GuanError as e:
                    raise PerfError("SAMPLE_QUERY_FAILED", f"抽样拉取「{ds_name}」失败：{e.message}", e.status) from None
                preview = data.get("preview") or []
                if not preview:
                    break
                all_rows.extend(preview)
                offset += len(preview)
                if len(preview) < chunk_size:
                    break

            samples_root = self.perf_dir / "samples" / tbl_short
            tmp_root = self.perf_dir / "tmp"
            samples_root.mkdir(parents=True, exist_ok=True)
            tmp_root.mkdir(parents=True, exist_ok=True)

            stage_dir = Path(tempfile.mkdtemp(prefix=f"{tbl_short}_", dir=tmp_root))
            parquet_dir = samples_root / f"v_{int(time.time() * 1000)}"
            try:
                jsonl_path = stage_dir / "rows.jsonl"
                keys = [f"c{i}" for i in range(len(columns))]
                with jsonl_path.open("w", encoding="utf-8") as dst:
                    for r in all_rows:
                        vals = [r[i] if i < len(r) else None for i in range(len(columns))]
                        dst.write(json.dumps(dict(zip(keys, vals)), ensure_ascii=False) + "\n")

                await asyncio.to_thread(
                    self._publish_sample_parquet,
                    tbl_short,
                    jsonl_path,
                    parquet_dir,
                    columns,
                    len(all_rows),
                )
                old_dir = Path(existing["parquet_dir"]) if existing and existing.get("parquet_dir") else None
                stamp = now()
                self.db.execute(
                    """
                    INSERT OR REPLACE INTO perf_sample_snapshots(
                        dataset_id, dataset_name, spark_table, source_utime,
                        sample_limit, filter_sql, row_count, parquet_dir, synced_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (ds_id, ds_name, tbl_full, utime, limit_val, clean_filter, len(all_rows), str(parquet_dir), stamp),
                )
                if old_dir and old_dir != parquet_dir and old_dir.exists():
                    shutil.rmtree(old_dir, ignore_errors=True)
            except Exception:
                shutil.rmtree(parquet_dir, ignore_errors=True)
                raise
            finally:
                shutil.rmtree(stage_dir, ignore_errors=True)

            return {
                "datasetId": ds_id,
                "datasetName": ds_name,
                "mode": "sample",
                "sourceType": "sample",
                "sparkTable": tbl_full,
                "rowCount": len(all_rows),
                "action": "refreshed",
                "syncedAt": stamp,
            }

    def _table_exists_in_db(self, db_name: str, tbl_short: str) -> bool:
        try:
            lines = self.spark.cli.sql_lines(f"SHOW TABLES IN {q_ident(db_name)}", timeout=30, stage="catalog")
        except MonitorError:
            return False
        target = tbl_short.lower()
        for ln in lines:
            parts = ln.split("\t")
            name = (parts[1] if len(parts) >= 2 else parts[0]).strip().lower()
            if name == target:
                return True
        return False

    def _publish_sample_parquet(
        self,
        tbl_short: str,
        jsonl_path: Path,
        parquet_dir: Path,
        columns: list[dict[str, Any]],
        row_count: int,
    ):
        typed = [(c["name"], resolve_spark_type(c)) for c in columns]
        ddl_lock = getattr(self.spark.cli, "_ddl_lock", nullcontext())
        with ddl_lock:
            self.spark.cli.sql_lines(f"CREATE DATABASE IF NOT EXISTS {q_ident(PERF_SAMPLE_DB)}", timeout=30, stage="catalog")
        parquet_dir.mkdir(parents=True, exist_ok=True)
        if row_count > 0:
            raw_schema = ", ".join(f"c{i} STRING" for i in range(len(typed)))
            projections = ", ".join(
                (f"c{i} AS {q_ident(name)}" if stype == "string" else f"CAST(c{i} AS {stype}) AS {q_ident(name)}")
                for i, (name, stype) in enumerate(typed)
            )
            convert_sql = (
                f"SET spark.sql.ansi.enabled=false; SET TIME ZONE 'Asia/Shanghai'; "
                f"CREATE TEMPORARY VIEW __perf_json_in ({raw_schema}) USING json "
                f"OPTIONS (path {spark_literal(jsonl_path.as_uri())}, mode 'FAILFAST'); "
                f"INSERT OVERWRITE DIRECTORY {spark_literal(parquet_dir.as_uri())} USING parquet "
                f"SELECT {projections} FROM __perf_json_in"
            )
            self.spark.cli.sql_lines(convert_sql, timeout=180, stage="sample_parquet")
        else:
            empty_proj = ", ".join(f"CAST(NULL AS {stype}) AS {q_ident(name)}" for name, stype in typed)
            empty_sql = (
                f"INSERT OVERWRITE DIRECTORY {spark_literal(parquet_dir.as_uri())} USING parquet "
                f"SELECT {empty_proj} WHERE 1 = 0"
            )
            self.spark.cli.sql_lines(empty_sql, timeout=60, stage="sample_empty")

        col_defs = ", ".join(f"{q_ident(name)} {stype}" for name, stype in typed)
        tbl_ref = _safe_table_ident(PERF_SAMPLE_DB, tbl_short)
        with ddl_lock:
            self.spark.cli.sql_lines(f"DROP TABLE IF EXISTS {tbl_ref}", timeout=30, stage="sample_publish")
            self.spark.cli.sql_lines(
                f"CREATE TABLE {tbl_ref} ({col_defs}) USING PARQUET LOCATION {spark_literal(parquet_dir.as_uri())}",
                timeout=30,
                stage="sample_publish",
            )

    # ---- performance runs management ----
    def list_runs(self, flow_id: str | None = None, limit: int = 30) -> list[dict[str, Any]]:
        limit = max(1, min(100, int(limit)))
        if flow_id:
            rows = self.db.all(
                "SELECT id, flow_id, flow_name, dir_path, etl_version, mode, status, current_step, "
                "progress_done, progress_total, headline, risk_score, risk_counts_json, sub_scores_json, "
                "diff_json, total_local_ms, online_stats_json, error, started_at, finished_at, elapsed_ms "
                "FROM perf_runs WHERE flow_id = ? ORDER BY id DESC LIMIT ?",
                (flow_id, limit),
            )
        else:
            rows = self.db.all(
                "SELECT id, flow_id, flow_name, dir_path, etl_version, mode, status, current_step, "
                "progress_done, progress_total, headline, risk_score, risk_counts_json, sub_scores_json, "
                "diff_json, total_local_ms, online_stats_json, error, started_at, finished_at, elapsed_ms "
                "FROM perf_runs ORDER BY id DESC LIMIT ?",
                (limit,),
            )
        out = []
        for r in rows:
            online = json.loads(r["online_stats_json"] or "{}")
            latest_online = online.get("latest") if isinstance(online, dict) else None
            diff_obj = json.loads(r["diff_json"] or "null")
            exec_sec = None
            if isinstance(online, dict):
                exec_sec = online.get("avgExecSec")
                if exec_sec is None and isinstance(latest_online, dict):
                    exec_sec = latest_online.get("execSec") or latest_online.get("durationSec")
            out.append(
                {
                    "id": r["id"],
                    "flowId": r["flow_id"],
                    "flowName": r["flow_name"],
                    "dirPath": r["dir_path"],
                    "etlVersion": r["etl_version"],
                    "mode": r["mode"],
                    "status": r["status"],
                    "currentStep": r["current_step"],
                    "progressDone": r["progress_done"],
                    "progressTotal": r["progress_total"],
                    "headline": r["headline"],
                    "riskScore": r["risk_score"],
                    "riskCounts": json.loads(r["risk_counts_json"] or "{}"),
                    "subScores": json.loads(r["sub_scores_json"] or "{}"),
                    "scoreDelta": diff_obj.get("scoreDelta") if isinstance(diff_obj, dict) else None,
                    "totalLocalMs": r["total_local_ms"],
                    "onlineDurationSec": latest_online.get("durationSec") if isinstance(latest_online, dict) else None,
                    "onlineExecSec": exec_sec,
                    "onlineTriage": online.get("triage") if isinstance(online, dict) else None,
                    "error": r["error"],
                    "startedAt": r["started_at"],
                    "finishedAt": r["finished_at"],
                    "elapsedMs": r["elapsed_ms"],
                }
            )
        return out

    def get_run(self, run_id: int) -> dict[str, Any]:
        r = self.db.one("SELECT * FROM perf_runs WHERE id = ?", (run_id,))
        if not r:
            raise PerfError("RUN_NOT_FOUND", f"未找到性能分析报告 #{run_id}", 404)
        return {
            "id": r["id"],
            "flowId": r["flow_id"],
            "flowName": r["flow_name"],
            "dirPath": r["dir_path"],
            "etlVersion": r["etl_version"],
            "owner": get_flow_owner(self.db, r["flow_id"]),
            "mode": r["mode"],
            "status": r["status"],
            "currentStep": r["current_step"],
            "progressDone": r["progress_done"],
            "progressTotal": r["progress_total"],
            "headline": r["headline"],
            "riskScore": r["risk_score"],
            "riskCounts": json.loads(r["risk_counts_json"] or "{}"),
            "subScores": json.loads(r.get("sub_scores_json") or "{}"),
            "probePlan": json.loads(r.get("probe_plan_json") or "[]"),
            "probeResults": json.loads(r.get("probe_results_json") or "[]"),
            "diff": json.loads(r.get("diff_json") or "null"),
            "totalLocalMs": r["total_local_ms"],
            "onlineStats": json.loads(r["online_stats_json"] or "{}"),
            "inputSources": json.loads(r["input_sources_json"] or "[]"),
            "steps": json.loads(r["steps_json"] or "[]"),
            "chainPlan": json.loads(r["chain_plan_json"] or "{}"),
            "diagnostics": json.loads(r["diagnostics_json"] or "[]"),
            "sparkUi": json.loads(r["spark_ui_json"] or "{}"),
            "error": r["error"],
            "startedAt": r["started_at"],
            "finishedAt": r["finished_at"],
            "elapsedMs": r["elapsed_ms"],
        }

    def _previous_completed_run(self, flow_id: str, before_run_id: int) -> dict[str, Any] | None:
        prev_row = self.db.one(
            "SELECT * FROM perf_runs WHERE flow_id = ? AND status = 'done' AND id < ? ORDER BY id DESC LIMIT 1",
            (flow_id, before_run_id),
        )
        if not prev_row:
            return None
        return {
            "id": prev_row["id"],
            "mode": prev_row["mode"],
            "status": prev_row["status"],
            "riskScore": prev_row["risk_score"],
            "riskCounts": json.loads(prev_row["risk_counts_json"] or "{}"),
            "subScores": json.loads(prev_row.get("sub_scores_json") or "{}"),
            "diagnostics": json.loads(prev_row["diagnostics_json"] or "[]"),
            "steps": json.loads(prev_row["steps_json"] or "[]"),
            "onlineStats": json.loads(prev_row["online_stats_json"] or "{}"),
            "startedAt": prev_row["started_at"],
            "finishedAt": prev_row["finished_at"],
        }

    async def run_probes(
        self,
        run_id: int,
        *,
        probe_ids: list[str] | None = None,
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        """Execute selected P1 read-only online probes for a completed run and recompute score/diagnostics."""
        run = self.get_run(run_id)
        if run["status"] != "done":
            raise PerfError("RUN_NOT_DONE", "仅支持对已完成的分析报告运行线上数据探针", 400)
        probe_plan = run.get("probePlan") or []
        if not probe_plan:
            raise PerfError("NO_PROBES", "当前报告没有可执行的线上探针候选（无大表键或过滤条件）", 400)

        results = await execute_online_probes(
            self.query_service,
            self.db,
            probe_plan,
            selected_ids=probe_ids,
            force_refresh=force_refresh,
            existing_results=run.get("probeResults") or [],
        )

        # Re-propagate DAG volumes with real measured filter selectivity & recompute diagnostics/scores
        cat_row = self.db.one("SELECT etl_json, summary_json FROM perf_etl_catalog WHERE flow_id = ?", (run["flowId"],))
        etl_summary = json.loads(cat_row["summary_json"] or "{}") if cat_row else {"nodes": run["steps"]}
        input_sources = run.get("inputSources") or []
        input_meta = {s["datasetId"]: s for s in input_sources if s.get("datasetId")}
        sel_map = {
            r["stepId"]: float((r.get("metrics") or {}).get("selectivity"))
            for r in results
            if r.get("status") == "ok"
            and r.get("probeKind") == "filter_selectivity"
            and r.get("stepId")
            and isinstance((r.get("metrics") or {}).get("selectivity"), (int, float))
        }
        volumes = propagate_dag_volumes(etl_summary, input_meta, probe_selectivity=sel_map)

        steps = run.get("steps") or []
        ast_by_step: dict[str, dict[str, Any]] = {}
        weights: dict[str, float] = {}
        for st in steps:
            if st.get("type") == "INPUT_DATASET":
                continue
            sid = st["id"]
            v = volumes.get(sid) or {}
            st["estimatedRows"] = v.get("estimatedRows")
            st["upstreamMaxRows"] = v.get("upstreamMaxRows")
            st["scaleTier"] = v.get("scaleTier")
            st["scaleLabel"] = v.get("scaleLabel")
            if st.get("type") == "SQL_SCRIPT" and st.get("sql"):
                ast_by_step[sid] = analyze_sql_ast(
                    st["sql"],
                    node_type=st["type"],
                    is_output_node=False,
                    column_count=int(st.get("columnCount") or 0),
                    volume_info=v,
                )
            if run["mode"] == "explain" and not st.get("error"):
                w, _ = estimate_step_cost(st.get("plan") or {}, st["type"], volume_info=v)
                st["costWeight"] = w
                weights[sid] = w
        if run["mode"] == "explain" and weights:
            tw = sum(weights.values()) or 1.0
            for st in steps:
                if st["id"] in weights:
                    st["sharePct"] = round((weights[st["id"]] / tw) * 100.0, 1)

        diag_res = diagnose_etl_v2(
            mode=run["mode"],
            steps=steps,
            chain_plan=run.get("chainPlan") or {},
            etl_summary=etl_summary,
            input_sources=input_sources,
            volumes=volumes,
            ast_by_step=ast_by_step,
            online_stats=run.get("onlineStats"),
            probe_results=results,
        )
        prev_run = self._previous_completed_run(run["flowId"], run_id)
        updated_snapshot = {
            "riskScore": diag_res["riskScore"],
            "riskCounts": diag_res["riskCounts"],
            "subScores": diag_res["subScores"],
            "diagnostics": diag_res["diagnostics"],
            "steps": steps,
            "onlineStats": run.get("onlineStats") or {},
        }
        diff_obj = compute_run_diff(updated_snapshot, prev_run)

        self._update_run(
            run_id,
            headline=diag_res["headline"],
            risk_score=diag_res["riskScore"],
            risk_counts_json=json.dumps(diag_res["riskCounts"], ensure_ascii=False),
            sub_scores_json=json.dumps(diag_res["subScores"], ensure_ascii=False),
            steps_json=json.dumps(steps, ensure_ascii=False),
            diagnostics_json=json.dumps(diag_res["diagnostics"], ensure_ascii=False),
            probe_results_json=json.dumps(results, ensure_ascii=False),
            diff_json=json.dumps(diff_obj, ensure_ascii=False),
        )
        return self.get_run(run_id)

    def delete_run(self, run_id: int) -> bool:
        r = self.db.one("SELECT status FROM perf_runs WHERE id = ?", (run_id,))
        if not r:
            raise PerfError("RUN_NOT_FOUND", f"未找到性能分析报告 #{run_id}", 404)
        if r["status"] == "running":
            raise PerfError("RUN_RUNNING", "该分析任务正在运行中，无法删除", 409)
        self.db.execute("DELETE FROM perf_runs WHERE id = ?", (run_id,))
        return True

    def _update_run(self, run_id: int, **fields: Any):
        if not fields:
            return
        cols = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(f"UPDATE perf_runs SET {cols} WHERE id = ?", (*fields.values(), run_id))

    async def start_run(
        self,
        flow_id: str,
        *,
        mode: str = "explain",
        include_online_history: bool = True,
        target_output_id: str | None = None,
    ) -> dict[str, Any]:
        if mode not in ("explain", "profile"):
            raise PerfError("INVALID_MODE", f"不支持的分析模式：{mode}")

        # Ensure ETL metadata exists (auto-fetch on demand if not pre-synced).
        detail = await self.get_etl_detail(flow_id)
        if mode == "profile" and not detail["allInputsReady"]:
            missing = [i["datasetName"] for i in detail["inputs"] if i["sourceType"] == "missing"]
            raise PerfError(
                "INPUTS_NOT_READY",
                f"实跑深度剖析需要全部输入表在本地 Spark 就绪，当前缺少 {len(missing)} 张表：{'、'.join(missing[:5])}。"
                "请先点击「准备输入表」（同步完整表或抽样拉取），或使用 0 数据「极速体检（EXPLAIN）」。",
                400,
                missingInputs=missing,
            )

        stamp = now()
        run_id = self.db.execute(
            """
            INSERT INTO perf_runs(
                flow_id, flow_name, dir_path, etl_version, mode, status,
                current_step, progress_done, progress_total, started_at
            ) VALUES (?, ?, ?, ?, ?, 'running', ?, 0, 1, ?)
            """,
            (
                flow_id,
                detail["name"],
                detail["dirPath"],
                detail["version"],
                mode,
                "准备分析环境…",
                stamp,
            ),
        )
        task = asyncio.create_task(
            self._execute_run(
                run_id,
                flow_id,
                mode=mode,
                include_online_history=include_online_history,
                target_output_id=target_output_id,
            )
        )
        self._active_runs[run_id] = task
        task.add_done_callback(lambda _t, rid=run_id: self._active_runs.pop(rid, None))
        return self.get_run(run_id)

    async def _load_input_schemas(
        self,
        etl: dict[str, Any],
        input_ids: list[str],
    ) -> tuple[dict[str, list[dict[str, Any]]], dict[str, dict[str, Any]]]:
        """Load cached column definitions for input datasets, fetching missing ones on demand or falling back to ETL node schema."""
        cols_by_ds: dict[str, list[dict[str, Any]]] = {}
        meta_by_ds: dict[str, dict[str, Any]] = {}
        if not input_ids:
            return cols_by_ds, meta_by_ds

        placeholders = ",".join("?" * len(input_ids))
        for r in self.db.all(f"SELECT ds_id, name, display_type FROM datasets WHERE ds_id IN ({placeholders})", input_ids):
            meta_by_ds[r["ds_id"]] = {"name": r["name"], "displayType": r["display_type"]}

        for r in self.db.all(f"SELECT ds_id, columns_json FROM dataset_columns WHERE ds_id IN ({placeholders})", input_ids):
            parsed = _normalize_cached_columns(json.loads(r["columns_json"] or "[]"))
            if parsed:
                cols_by_ds[r["ds_id"]] = parsed

        missing = [i for i in input_ids if i not in cols_by_ds]
        for ds_id in missing:
            try:
                d = await self.client.json("GET", f"/api/data-source/{ds_id}")
                cols = _extract_columns_from_detail(d)
                if cols:
                    cols_by_ds[ds_id] = cols
                    meta_by_ds[ds_id] = {"name": d.get("name") or ds_id, "displayType": d.get("displayType")}
                    self.db.execute(
                        "INSERT OR REPLACE INTO dataset_columns VALUES (?, ?, ?, ?)",
                        (ds_id, d.get("utime"), json.dumps(cols, ensure_ascii=False), now()),
                    )
            except GuanError:
                pass

        # Fallback: extract column names from ETL node `schema` / `relativeFieldAlias` when dataset is unreadable.
        for a in etl.get("actions") or []:
            if not isinstance(a, dict) or a.get("type") != "INPUT_DATASET":
                continue
            ds_id = a.get("inputDsId")
            if not ds_id or ds_id in cols_by_ds:
                continue
            fallback_cols = []
            if isinstance(a.get("schema"), list):
                for c in a["schema"]:
                    if isinstance(c, dict) and c.get("name"):
                        fallback_cols.append({"name": c["name"], "fdId": c.get("fdId"), "type": c.get("fdType") or "STRING"})
            if not fallback_cols and isinstance(a.get("relativeFieldAlias"), dict):
                for fd_id, cname in a["relativeFieldAlias"].items():
                    if cname:
                        fallback_cols.append({"name": str(cname), "fdId": str(fd_id), "type": "STRING"})
            if fallback_cols:
                cols_by_ds[ds_id] = fallback_cols

        return cols_by_ds, meta_by_ds

    def _create_explain_stub_tables(
        self,
        run_id: int,
        input_ids: list[str],
        cols_by_ds: dict[str, list[dict[str, Any]]],
        *,
        explain_db: str | None = None,
    ) -> tuple[dict[str, str], str]:
        """Create 0-row Parquet stub tables in an isolated run database for zero-data EXPLAIN analysis.

        Spark Catalyst folds empty `TEMP VIEW`s (`WHERE 1 = 0`) into `LocalTableScan <empty>` and eliminates
        all downstream JOIN/Aggregate/Window operators, so 0-row Parquet stub tables are required for EXPLAIN.
        Using a per-run database avoids preemptive `DROP TABLE` noise and cleans up with a single `DROP DATABASE CASCADE`.
        """
        db_name = explain_db or f"perf_explain_r{run_id}"
        stmts = [f"CREATE DATABASE IF NOT EXISTS {q_ident(db_name)}"]
        table_map: dict[str, str] = {}
        for idx, ds_id in enumerate(input_ids, 1):
            tbl_short = f"__exp_r{run_id}_in{idx}"
            tbl_ref = _safe_table_ident(db_name, tbl_short)
            cols = cols_by_ds.get(ds_id) or [{"name": "_placeholder", "type": "STRING"}]
            col_defs = ", ".join(f"{q_ident(c['name'])} {resolve_spark_type(c)}" for c in cols)
            stmts.append(f"CREATE TABLE {tbl_ref} ({col_defs}) USING PARQUET")
            table_map[ds_id] = tbl_ref
        with self.spark.cli._ddl_lock:
            self.spark.cli.sql_lines(";\n".join(stmts), timeout=90, stage="explain_stub_tables")
        return table_map, db_name

    def _cleanup_explain_db(self, db_name: str):
        if not db_name:
            return
        try:
            with self.spark.cli._ddl_lock:
                self.spark.cli.sql_lines(
                    f"DROP DATABASE IF EXISTS {q_ident(db_name)} CASCADE",
                    timeout=60,
                    stage="perf_cleanup",
                )
        except Exception:
            pass

    def _cleanup_tables(self, tables: list[str]):
        if not tables:
            return
        stmts = [f"DROP TABLE IF EXISTS {t}" for t in tables]
        try:
            with self.spark.cli._ddl_lock:
                self.spark.cli.sql_lines(";\n".join(stmts), timeout=45, stage="perf_cleanup")
        except Exception:
            pass

    def _query_single_int(self, sql: str, timeout: int = 120, stage: str = "count") -> int:
        lines = self.spark.cli.sql_lines(sql, timeout=timeout, stage=stage)
        for ln in reversed(lines):
            val = ln.strip().split("\t")[0].strip()
            if re.fullmatch(r"-?\d+", val):
                return int(val)
        return 0

    async def _execute_run(
        self,
        run_id: int,
        flow_id: str,
        *,
        mode: str,
        include_online_history: bool,
        target_output_id: str | None,
    ):
        started_mono = time.monotonic()
        cleanup_tables: list[str] = []
        cleanup_explain_db: str | None = None
        try:
            row = self.db.one("SELECT * FROM perf_etl_catalog WHERE flow_id = ?", (flow_id,))
            if not row or not row.get("etl_json"):
                raise PerfError("ETL_NOT_SYNCED", "未找到 ETL 节点定义，请先同步", 404)
            etl = json.loads(row["etl_json"])
            input_ids = json.loads(row["input_ids_json"] or "[]")
            ds_names = {r["ds_id"]: r["name"] for r in self.db.all("SELECT ds_id, name FROM datasets")}

            # Kick off online history lookup in parallel if requested.
            online_task = (
                asyncio.create_task(self.get_online_history(flow_id))
                if include_online_history
                else None
            )

            self._update_run(run_id, current_step="检查本机 Spark 服务与元数据…")
            await asyncio.to_thread(self.spark.cli.ensure_running, True)
            cols_by_ds, meta_by_ds = await self._load_input_schemas(etl, input_ids)
            lineage_fields = {
                ds_id: [{"fdId": c.get("fdId"), "name": c["name"]} for c in cols]
                for ds_id, cols in cols_by_ds.items()
            }

            input_sources = self._input_readiness(input_ids)
            input_meta = {s["datasetId"]: s for s in input_sources if s.get("datasetId")}
            etl_summary_pre = summarize_etl(etl, ds_names)
            volumes = propagate_dag_volumes(etl_summary_pre, input_meta)

            if mode == "explain":
                input_table_map, cleanup_explain_db = await asyncio.to_thread(
                    self._create_explain_stub_tables,
                    run_id,
                    input_ids,
                    cols_by_ds,
                )
                step_prefix = f"{q_ident(cleanup_explain_db)}.__exp_r{run_id}"
                compiled = compile_etl_for_perf(
                    etl,
                    lineage_fields,
                    meta_by_ds,
                    ds_names,
                    input_table_map=input_table_map,
                    step_table_prefix=step_prefix,
                    target_output_id=target_output_id,
                    node_volumes=volumes,
                )
                result = await self._run_explain_pipeline(
                    run_id,
                    compiled,
                    input_sources,
                    cleanup_tables,
                    volumes=volumes,
                    explain_db=cleanup_explain_db,
                )
            else:
                # Profile mode: acquire read locks on all monitor_db tables used by this ETL.
                # Intermediate steps use session-scoped `CACHE TABLE` temp views (zero physical tables / DROP TABLE).
                monitor_ds_ids = [s["datasetId"] for s in input_sources if s["sourceType"] == "monitor_full"]
                input_table_map = {}
                for s in input_sources:
                    tbl = s.get("sparkTable") or ""
                    if "." in tbl:
                        db_p, tb_p = tbl.split(".", 1)
                        input_table_map[s["datasetId"]] = _safe_table_ident(db_p, tb_p)
                    else:
                        input_table_map[s["datasetId"]] = q_ident(tbl)
                step_prefix = f"__perf_s_r{run_id}"
                compiled = compile_etl_for_perf(
                    etl,
                    lineage_fields,
                    meta_by_ds,
                    ds_names,
                    input_table_map=input_table_map,
                    step_table_prefix=step_prefix,
                    target_output_id=target_output_id,
                    node_volumes=volumes,
                )
                async with AsyncExitStack() as stack:
                    for ds_id in sorted(set(monitor_ds_ids)):
                        await stack.enter_async_context(self.spark._rw_for(ds_id).read())
                    result = await self._run_profile_pipeline(
                        run_id,
                        compiled,
                        input_sources,
                        cleanup_tables,
                        volumes=volumes,
                    )

            online_stats = (await online_task) if online_task else {"available": False, "runs": []}

            # Pinpoint AST fragment inspection per SQL_SCRIPT step + P1 online probe plan
            ast_by_step: dict[str, dict[str, Any]] = {}
            for st in result["steps"]:
                if st.get("type") == "SQL_SCRIPT" and st.get("sql"):
                    ast_by_step[st["id"]] = analyze_sql_ast(
                        st["sql"],
                        node_type=st["type"],
                        is_output_node=False,
                        column_count=int(st.get("columnCount") or 0),
                        volume_info=volumes.get(st["id"]),
                    )

            probe_plan = extract_probe_candidates(
                compiled["summary"],
                result["steps"],
                volumes,
                input_meta,
                cols_by_ds,
            )

            diag_res = diagnose_etl_v2(
                mode=mode,
                steps=result["steps"],
                chain_plan=result["chainPlan"],
                etl_summary=compiled["summary"],
                input_sources=input_sources,
                volumes=volumes,
                ast_by_step=ast_by_step,
                online_stats=online_stats,
                probe_results=[],
            )
            diags = diag_res["diagnostics"]
            risk_counts = diag_res["riskCounts"]
            risk_score = diag_res["riskScore"]
            sub_scores = diag_res["subScores"]
            headline = diag_res["headline"]

            prev_run = self._previous_completed_run(flow_id, run_id)
            diff_obj = compute_run_diff(
                {
                    "riskScore": risk_score,
                    "riskCounts": risk_counts,
                    "subScores": sub_scores,
                    "diagnostics": diags,
                    "steps": result["steps"],
                    "onlineStats": online_stats,
                },
                prev_run,
            )

            elapsed_ms = int((time.monotonic() - started_mono) * 1000)
            self._update_run(
                run_id,
                status="done",
                current_step="分析完成",
                progress_done=result["progressTotal"],
                progress_total=result["progressTotal"],
                headline=headline,
                risk_score=risk_score,
                risk_counts_json=json.dumps(risk_counts, ensure_ascii=False),
                sub_scores_json=json.dumps(sub_scores, ensure_ascii=False),
                probe_plan_json=json.dumps(probe_plan, ensure_ascii=False),
                probe_results_json="[]",
                diff_json=json.dumps(diff_obj, ensure_ascii=False),
                total_local_ms=result["totalLocalMs"],
                online_stats_json=json.dumps(online_stats, ensure_ascii=False),
                input_sources_json=json.dumps(input_sources, ensure_ascii=False),
                steps_json=json.dumps(result["steps"], ensure_ascii=False),
                chain_plan_json=json.dumps(result["chainPlan"], ensure_ascii=False),
                diagnostics_json=json.dumps(diags, ensure_ascii=False),
                spark_ui_json=json.dumps(result["sparkUi"], ensure_ascii=False),
                finished_at=now(),
                elapsed_ms=elapsed_ms,
            )
        except asyncio.CancelledError:
            self._update_run(
                run_id,
                status="interrupted",
                error="分析任务已取消",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started_mono) * 1000),
            )
            raise
        except Exception as e:
            msg = getattr(e, "message", None) or str(e)[:800]
            log.warning("Perf run #%s (%s) failed: %s", run_id, flow_id, msg)
            self._update_run(
                run_id,
                status="failed",
                error=msg,
                current_step="分析失败",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started_mono) * 1000),
            )
        finally:
            if cleanup_explain_db:
                await asyncio.to_thread(self._cleanup_explain_db, cleanup_explain_db)
            elif cleanup_tables:
                await asyncio.to_thread(self._cleanup_tables, cleanup_tables)

    async def _run_explain_pipeline(
        self,
        run_id: int,
        compiled: dict[str, Any],
        input_sources: list[dict[str, Any]],
        cleanup_tables: list[str],
        *,
        volumes: dict[str, dict[str, Any]] | None = None,
        explain_db: str | None = None,
    ) -> dict[str, Any]:
        vols = volumes or {}
        steps_raw = compiled["steps"]
        compute_steps = [s for s in steps_raw if s["type"] != "INPUT_DATASET"]
        total_prog = len(compute_steps) + 2
        self._update_run(run_id, current_step="生成真实规模整链执行计划…", progress_done=1, progress_total=total_prog)

        any_large_join = any(bool(s.get("disableAutoBroadcast")) for s in compute_steps) or any(
            bool(v.get("hasLargeJoin")) for v in vols.values()
        )

        # 1. Full-chain TEMP VIEW EXPLAIN (single Beeline session, scale-aware broadcast threshold & multi-output)
        chain_plan: dict[str, Any] = {
            "outputName": None,
            "sql": "",
            "formatted": parse_explain_formatted(""),
            "extended": parse_explain_extended(""),
            "outputs": [],
            "scaleAdjusted": any_large_join,
            "notes": compiled.get("notes") or [],
            "error": None,
        }
        chain_outputs = [o for o in (compiled.get("chainOutputs") or []) if o and o.get("sql")]
        primary_out = chain_outputs[0] if chain_outputs else None
        if primary_out:
            chain_plan["outputName"] = primary_out.get("name")
            chain_plan["sql"] = primary_out["sql"]
            chain_stmts = [
                "SET spark.sql.ansi.enabled=false",
                "SET TIME ZONE 'Asia/Shanghai'",
                f"SET spark.sql.autoBroadcastJoinThreshold={'-1' if any_large_join else '10485760'}",
            ]
            for v in compiled["chainViews"]:
                chain_stmts.append(f"CREATE OR REPLACE TEMP VIEW {v['viewName']} AS\n{v['sql']}")
            chain_stmts.append("SELECT '___DV_MARK_CHAIN_FMT___'")
            chain_stmts.append(f"EXPLAIN FORMATTED\n{primary_out['sql']}")
            chain_stmts.append("SELECT '___DV_MARK_CHAIN_EXT___'")
            chain_stmts.append(f"EXPLAIN EXTENDED\n{primary_out['sql']}")
            for o_idx, extra_out in enumerate(chain_outputs[1:], 1):
                chain_stmts.append(f"SELECT '___DV_MARK_OUT_{o_idx}_FMT___'")
                chain_stmts.append(f"EXPLAIN FORMATTED\n{extra_out['sql']}")
            try:
                raw_out = await asyncio.to_thread(
                    self.spark.cli.sql_vertical,
                    "\n;\n".join(chain_stmts),
                    120,
                    "explain_chain",
                )
                sec = extract_marked_sections(raw_out)
                chain_plan["formatted"] = parse_explain_formatted(sec.get("CHAIN_FMT", ""))
                chain_plan["extended"] = parse_explain_extended(sec.get("CHAIN_EXT", ""))
                if chain_plan["formatted"].get("planError") and not chain_plan.get("error"):
                    chain_plan["error"] = f"Spark 查询规划失败：{chain_plan['formatted']['planError']}"
                out_summaries = [
                    {
                        "name": primary_out.get("name"),
                        "outputDsId": primary_out.get("outputDsId"),
                        "operatorCounts": chain_plan["formatted"].get("operatorCounts") or {},
                        "pushedFilters": chain_plan["formatted"].get("pushedFilters") or [],
                        "planError": chain_plan["formatted"].get("planError"),
                    }
                ]
                for o_idx, extra_out in enumerate(chain_outputs[1:], 1):
                    parsed_extra = parse_explain_formatted(sec.get(f"OUT_{o_idx}_FMT", ""))
                    out_summaries.append(
                        {
                            "name": extra_out.get("name"),
                            "outputDsId": extra_out.get("outputDsId"),
                            "operatorCounts": parsed_extra.get("operatorCounts") or {},
                            "pushedFilters": parsed_extra.get("pushedFilters") or [],
                            "planError": parsed_extra.get("planError"),
                        }
                    )
                chain_plan["outputs"] = out_summaries
            except MonitorError as e:
                chain_plan["error"] = e.message

        # 2. Per-step isolated EXPLAIN (batch in one session, toggling autoBroadcastJoinThreshold per step's real scale)
        self._update_run(run_id, current_step="解析逐节点真实规模 Spark 执行计划…", progress_done=2, progress_total=total_prog)
        step_formatted: dict[str, str] = {}
        step_extended: dict[str, str] = {}
        step_errors: dict[str, str] = {}

        db_for_stubs = explain_db or PERF_EXPLAIN_DB
        batch_stmts = [
            "SET spark.sql.ansi.enabled=false",
            "SET TIME ZONE 'Asia/Shanghai'",
            f"CREATE DATABASE IF NOT EXISTS {q_ident(db_for_stubs)}",
        ]
        for s in compute_steps:
            seq_key = s["seq"]
            wt = s["workTable"]
            ssql = s["stepSql"]
            b_thresh = "-1" if s.get("disableAutoBroadcast") else "10485760"
            batch_stmts.append(f"SET spark.sql.autoBroadcastJoinThreshold={b_thresh}")
            batch_stmts.append(f"SELECT '___DV_MARK_SF_{seq_key}___'")
            batch_stmts.append(f"EXPLAIN FORMATTED\n{ssql}")
            batch_stmts.append(f"SELECT '___DV_MARK_SE_{seq_key}___'")
            batch_stmts.append(f"EXPLAIN EXTENDED\n{ssql}")
            if s["type"] != "OUTPUT_DATASET" and wt and s.get("consumerIds"):
                batch_stmts.append(f"CREATE TABLE {wt} USING PARQUET AS SELECT * FROM (\n{ssql}\n) __perf_stub WHERE 1 = 0")

        batch_ok = False
        if compute_steps:
            try:
                batch_out = await asyncio.to_thread(
                    self.spark.cli.sql_vertical,
                    "\n;\n".join(batch_stmts),
                    180,
                    "explain_steps",
                )
                secs = extract_marked_sections(batch_out)
                for s in compute_steps:
                    sid = s["id"]
                    seq_key = s["seq"]
                    step_formatted[sid] = secs.get(f"SF_{seq_key}", "")
                    step_extended[sid] = secs.get(f"SE_{seq_key}", "")
                batch_ok = True
            except MonitorError:
                batch_ok = False

        if not batch_ok and compute_steps:
            # Fallback: execute step by step so one invalid SQL node doesn't block the others.
            for idx, s in enumerate(compute_steps, 1):
                sid = s["id"]
                wt = s["workTable"]
                ssql = s["stepSql"]
                b_thresh = "-1" if s.get("disableAutoBroadcast") else "10485760"
                self._update_run(
                    run_id,
                    current_step=f"逐节点解析第 {idx}/{len(compute_steps)} 步：{s['name']}",
                    progress_done=1 + idx,
                    progress_total=total_prog,
                )
                one_stmts = [
                    "SET spark.sql.ansi.enabled=false",
                    "SET TIME ZONE 'Asia/Shanghai'",
                    f"SET spark.sql.autoBroadcastJoinThreshold={b_thresh}",
                    "SELECT '___DV_MARK_SF___'",
                    f"EXPLAIN FORMATTED\n{ssql}",
                    "SELECT '___DV_MARK_SE___'",
                    f"EXPLAIN EXTENDED\n{ssql}",
                ]
                if s["type"] != "OUTPUT_DATASET" and wt and s.get("consumerIds"):
                    if wt not in cleanup_tables:
                        cleanup_tables.append(wt)
                    one_stmts.append(f"DROP TABLE IF EXISTS {wt}")
                    one_stmts.append(
                        f"CREATE TABLE {wt} USING PARQUET AS SELECT * FROM (\n{ssql}\n) __perf_stub WHERE 1 = 0"
                    )
                try:
                    out_txt = await asyncio.to_thread(
                        self.spark.cli.sql_vertical,
                        "\n;\n".join(one_stmts),
                        90,
                        f"explain_step_{idx}",
                    )
                    secs = extract_marked_sections(out_txt)
                    step_formatted[sid] = secs.get("SF", "")
                    step_extended[sid] = secs.get("SE", "")
                except MonitorError as e:
                    step_errors[sid] = e.message

        # 3. Assemble step outputs & scale-weighted estimated cost share %
        in_meta = {s["datasetId"]: s for s in input_sources}
        steps_out: list[dict[str, Any]] = []
        weights: dict[str, float] = {}

        for s in steps_raw:
            sid = s["id"]
            v_info = vols.get(sid) or {}
            if s["type"] == "INPUT_DATASET":
                im = in_meta.get(s.get("inputDsId") or "") or {}
                steps_out.append(
                    {
                        "id": sid,
                        "seq": s["seq"],
                        "type": s["type"],
                        "typeLabel": s["typeLabel"],
                        "name": s["name"],
                        "inputDsId": s["inputDsId"],
                        "outputDsId": None,
                        "sources": [],
                        "consumerIds": s["consumerIds"],
                        "isBranch": False,
                        "columnCount": s["columnCount"],
                        "summary": s["summary"],
                        "sql": None,
                        "shareKind": "estimated",
                        "sharePct": 0.0,
                        "costWeight": 0.0,
                        "durationMs": None,
                        "inputRows": im.get("guanRowCount"),
                        "outputRows": im.get("guanRowCount"),
                        "estimatedRows": v_info.get("estimatedRows"),
                        "upstreamMaxRows": v_info.get("upstreamMaxRows"),
                        "scaleTier": v_info.get("scaleTier"),
                        "scaleLabel": v_info.get("scaleLabel"),
                        "scaleAdjusted": False,
                        "rowRatio": None,
                        "heavyOps": [],
                        "shuffleReadBytes": 0,
                        "shuffleWriteBytes": 0,
                        "memoryBytesSpilled": 0,
                        "diskBytesSpilled": 0,
                        "maxSkewRatio": 1.0,
                        "maxTaskDurationMs": 0,
                        "sparkUiExecIds": [],
                        "plan": None,
                        "extendedPlan": None,
                        "error": None,
                    }
                )
                continue

            parsed_fmt = parse_explain_formatted(step_formatted.get(sid, ""))
            parsed_ext = parse_explain_extended(step_extended.get(sid, ""))
            step_err = step_errors.get(sid)
            if not step_err and parsed_fmt.get("planError"):
                step_err = f"Spark 查询规划失败：{parsed_fmt['planError']}"
            weight, heavy_ops = (0.0, []) if step_err else estimate_step_cost(parsed_fmt, s["type"], volume_info=v_info or None)
            weights[sid] = weight
            steps_out.append(
                {
                    "id": sid,
                    "seq": s["seq"],
                    "type": s["type"],
                    "typeLabel": s["typeLabel"],
                    "name": s["name"],
                    "inputDsId": None,
                    "outputDsId": s["outputDsId"],
                    "sources": s["sources"],
                    "consumerIds": s["consumerIds"],
                    "isBranch": s["isBranch"],
                    "columnCount": s["columnCount"],
                    "summary": s["summary"],
                    "sql": s["sql"],
                    "stepSql": s["stepSql"],
                    "shareKind": "estimated",
                    "sharePct": 0.0,
                    "costWeight": weight,
                    "durationMs": None,
                    "inputRows": None,
                    "outputRows": None,
                    "estimatedRows": v_info.get("estimatedRows"),
                    "upstreamMaxRows": v_info.get("upstreamMaxRows"),
                    "scaleTier": v_info.get("scaleTier"),
                    "scaleLabel": v_info.get("scaleLabel"),
                    "scaleAdjusted": bool(s.get("disableAutoBroadcast")),
                    "rowRatio": None,
                    "heavyOps": heavy_ops,
                    "shuffleReadBytes": 0,
                    "shuffleWriteBytes": 0,
                    "memoryBytesSpilled": 0,
                    "diskBytesSpilled": 0,
                    "maxSkewRatio": 1.0,
                    "maxTaskDurationMs": 0,
                    "sparkUiExecIds": [],
                    "plan": parsed_fmt,
                    "extendedPlan": parsed_ext,
                    "error": step_err,
                }
            )

        total_w = sum(weights.values()) or 1.0
        for st in steps_out:
            if st["id"] in weights:
                st["sharePct"] = round((weights[st["id"]] / total_w) * 100.0, 1)

        ui_status = await self.spark_ui.status()
        empty_summary = summarize_spark_metrics([], [])
        return {
            "steps": steps_out,
            "chainPlan": chain_plan,
            "sparkUi": {
                "available": ui_status["available"],
                "uiUrl": ui_status["uiUrl"],
                "appId": ui_status["appId"],
                "sparkVersion": ui_status["sparkVersion"],
                "executions": [],
                "stages": [],
                "summary": dict(empty_summary),
                "chainSummary": dict(empty_summary),
                "stepSummary": dict(empty_summary),
            },
            "totalLocalMs": 0,
            "progressTotal": total_prog,
        }

    async def _run_profile_pipeline(
        self,
        run_id: int,
        compiled: dict[str, Any],
        input_sources: list[dict[str, Any]],
        cleanup_tables: list[str],
        *,
        volumes: dict[str, dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        vols = volumes or {}
        steps_raw = compiled["steps"]
        compute_steps = [s for s in steps_raw if s["type"] != "INPUT_DATASET"]
        total_prog = len(compute_steps) + 2

        ui_info = await self.spark_ui.status()
        app_id = ui_info.get("appId")

        chain_executions: list[dict[str, Any]] = []
        chain_stages: list[dict[str, Any]] = []
        step_executions: list[dict[str, Any]] = []
        step_stages: list[dict[str, Any]] = []
        seen_chain_stages: set[tuple[int, int]] = set()
        seen_step_stages: set[tuple[int, int]] = set()

        any_large_join = any(bool(s.get("disableAutoBroadcast")) for s in compute_steps) or any(
            bool(v.get("hasLargeJoin")) for v in vols.values()
        )

        # ---- Track A: Full-chain TEMP VIEW simulation + full-column anti-pruning checksum + Spark UI capture ----
        self._update_run(
            run_id,
            current_step="执行整链 TEMP VIEW 仿真并采集 Spark UI…",
            progress_done=1,
            progress_total=total_prog,
        )
        chain_plan: dict[str, Any] = {
            "outputName": None,
            "sql": "",
            "formatted": parse_explain_formatted(""),
            "extended": parse_explain_extended(""),
            "outputs": [],
            "scaleAdjusted": any_large_join,
            "chainDurationMs": None,
            "chainOutputRows": None,
            "notes": list(compiled.get("notes") or []),
            "error": None,
        }
        chain_outputs = [o for o in (compiled.get("chainOutputs") or []) if o and o.get("sql")]
        primary_out = chain_outputs[0] if chain_outputs else None
        if primary_out and primary_out.get("sql"):
            chain_plan["outputName"] = primary_out.get("name")
            chain_plan["sql"] = primary_out["sql"]
            chain_marker = f"dv_perf:{run_id}:chain"

            def _build_chain_stmts(*, full_col_checksum: bool) -> list[str]:
                stmts = [
                    "SET spark.sql.ansi.enabled=false",
                    "SET TIME ZONE 'Asia/Shanghai'",
                    f"SET spark.sql.autoBroadcastJoinThreshold={'-1' if any_large_join else '10485760'}",
                ]
                for v in compiled["chainViews"]:
                    stmts.append(f"CREATE OR REPLACE TEMP VIEW {v['viewName']} AS\n{v['sql']}")
                stmts.append("SELECT '___DV_MARK_CHAIN_FMT___'")
                stmts.append(f"EXPLAIN FORMATTED\n{primary_out['sql']}")
                stmts.append("SELECT '___DV_MARK_CHAIN_EXT___'")
                stmts.append(f"EXPLAIN EXTENDED\n{primary_out['sql']}")
                for o_idx, extra_out in enumerate(chain_outputs[1:], 1):
                    stmts.append(f"SELECT '___DV_MARK_OUT_{o_idx}_FMT___'")
                    stmts.append(f"EXPLAIN FORMATTED\n{extra_out['sql']}")
                stmts.append("SELECT '___DV_MARK_CHAIN_CNT___'")
                if full_col_checksum:
                    stmts.append(
                        f"SELECT /* {chain_marker} */ COUNT(*) AS _cnt, BIT_XOR(xxhash64(*)) AS _chk "
                        f"FROM (\n{primary_out['sql']}\n) __perf_chain"
                    )
                else:
                    stmts.append(
                        f"SELECT /* {chain_marker} */ COUNT(*) AS _cnt FROM (\n{primary_out['sql']}\n) __perf_chain"
                    )
                return stmts

            app_id, before_exec = await self.spark_ui.latest_sql_execution_id(app_id)
            t0 = time.monotonic()
            raw_chain: str | None = None
            try:
                raw_chain = await asyncio.to_thread(
                    self.spark.cli.sql_vertical,
                    "\n;\n".join(_build_chain_stmts(full_col_checksum=True)),
                    240,
                    "profile_chain",
                )
            except MonitorError as e:
                if _XXHASH_UNSUPPORTED_RE.search(e.message or ""):
                    # Fallback for rare MAP/unhashable complex output types: re-run with COUNT(*).
                    app_id, before_exec = await self.spark_ui.latest_sql_execution_id(app_id)
                    t0 = time.monotonic()
                    try:
                        raw_chain = await asyncio.to_thread(
                            self.spark.cli.sql_vertical,
                            "\n;\n".join(_build_chain_stmts(full_col_checksum=False)),
                            240,
                            "profile_chain",
                        )
                        chain_plan["notes"].append("输出含不可哈希复杂类型，整链仿真已自动回退为 COUNT(*)")
                    except MonitorError as e2:
                        chain_plan["error"] = e2.message
                else:
                    chain_plan["error"] = e.message

            if raw_chain is not None:
                chain_ms = int((time.monotonic() - t0) * 1000)
                secs = extract_marked_sections(raw_chain)
                chain_plan["formatted"] = parse_explain_formatted(secs.get("CHAIN_FMT", ""))
                chain_plan["extended"] = parse_explain_extended(secs.get("CHAIN_EXT", ""))
                if chain_plan["formatted"].get("planError") and not chain_plan.get("error"):
                    chain_plan["error"] = f"Spark 查询规划失败：{chain_plan['formatted']['planError']}"
                out_summaries = [
                    {
                        "name": primary_out.get("name"),
                        "outputDsId": primary_out.get("outputDsId"),
                        "operatorCounts": chain_plan["formatted"].get("operatorCounts") or {},
                        "pushedFilters": chain_plan["formatted"].get("pushedFilters") or [],
                        "planError": chain_plan["formatted"].get("planError"),
                    }
                ]
                for o_idx, extra_out in enumerate(chain_outputs[1:], 1):
                    parsed_extra = parse_explain_formatted(sec_extra := secs.get(f"OUT_{o_idx}_FMT", ""))
                    if sec_extra or parsed_extra:
                        out_summaries.append(
                            {
                                "name": extra_out.get("name"),
                                "outputDsId": extra_out.get("outputDsId"),
                                "operatorCounts": parsed_extra.get("operatorCounts") or {},
                                "pushedFilters": parsed_extra.get("pushedFilters") or [],
                                "planError": parsed_extra.get("planError"),
                            }
                        )
                chain_plan["outputs"] = out_summaries
                chain_plan["chainDurationMs"] = chain_ms
                cnt_val = extract_count_from_section(secs.get("CHAIN_CNT", ""))
                if cnt_val is not None:
                    chain_plan["chainOutputRows"] = cnt_val

                cap = await self.spark_ui.capture_execution(
                    app_id=app_id,
                    after_exec_id=before_exec,
                    marker=chain_marker,
                )
                cap_sum = cap.get("summary") or {}
                if cap_sum.get("totalDurationMs") and int(cap_sum["totalDurationMs"]) > 0:
                    # Exclude Beeline JVM boot & EXPLAIN time from whole-chain execution wall time.
                    chain_plan["chainDurationMs"] = int(cap_sum["totalDurationMs"])
                for ex in cap.get("executions") or []:
                    ex["scope"] = "chain"
                    ex["stepSeq"] = 0
                    ex["stepName"] = f"整链仿真 · {primary_out.get('name') or '输出'}"
                    chain_executions.append(ex)
                    # Prefer Spark UI runtime Final Plan (contains AQE statistics) if available.
                    if ex.get("planDescription"):
                        chain_plan["runtimePlan"] = parse_explain_formatted(ex["planDescription"])
                for stg in cap.get("stages") or []:
                    key = (stg["stageId"], stg["attemptId"])
                    if key not in seen_chain_stages:
                        seen_chain_stages.add(key)
                        stg["scope"] = "chain"
                        stg["stepSeq"] = 0
                        stg["stepName"] = f"整链仿真 · {primary_out.get('name') or '输出'}"
                        chain_stages.append(stg)

        # ---- Track B: Single-session `CACHE TABLE (MEMORY_AND_DISK)` per-step profiling (zero physical tables!) ----
        in_meta = {s["datasetId"]: s for s in input_sources}
        node_rows: dict[str, int] = {}
        steps_out: list[dict[str, Any]] = []

        for s in steps_raw:
            if s["type"] == "INPUT_DATASET":
                im = in_meta.get(s.get("inputDsId") or "") or {}
                rc = int(im.get("localRowCount") or 0)
                node_rows[s["id"]] = rc
                steps_out.append(
                    {
                        "id": s["id"],
                        "seq": s["seq"],
                        "type": s["type"],
                        "typeLabel": s["typeLabel"],
                        "name": s["name"],
                        "inputDsId": s["inputDsId"],
                        "outputDsId": None,
                        "sources": [],
                        "consumerIds": s["consumerIds"],
                        "isBranch": False,
                        "columnCount": s["columnCount"],
                        "summary": s["summary"],
                        "sql": None,
                        "shareKind": "measured",
                        "sharePct": 0.0,
                        "costWeight": 0.0,
                        "durationMs": 0,
                        "inputRows": rc,
                        "outputRows": rc,
                        "scaleAdjusted": False,
                        "rowRatio": 1.0,
                        "heavyOps": [],
                        "shuffleReadBytes": 0,
                        "shuffleWriteBytes": 0,
                        "memoryBytesSpilled": 0,
                        "diskBytesSpilled": 0,
                        "maxSkewRatio": 1.0,
                        "maxTaskDurationMs": 0,
                        "sparkUiExecIds": [],
                        "plan": None,
                        "extendedPlan": None,
                        "error": None,
                    }
                )

        # Compute DAG reference-counting release points so cached intermediate views are freed as soon as last consumer finishes.
        compute_id_to_idx = {s["id"]: idx for idx, s in enumerate(compute_steps)}
        last_consumer_idx: dict[str, int] = {}
        for idx, s in enumerate(compute_steps):
            for src in s.get("sources") or []:
                src_id = src.get("id")
                if src_id in compute_id_to_idx:
                    last_consumer_idx[src_id] = max(last_consumer_idx.get(src_id, -1), idx)

        step_by_seq = {s["seq"]: (idx + 1, s) for idx, s in enumerate(compute_steps)}
        step_markers: list[str] = []
        cached_views_ordered: list[str] = []
        cached_step_ids: set[str] = set()

        track_b_stmts = [
            "SET spark.sql.ansi.enabled=false",
            "SET TIME ZONE 'Asia/Shanghai'",
        ]
        for s in compute_steps:
            sid = s["id"]
            seq = s["seq"]
            wt = s["workTable"]
            ssql = s["stepSql"]
            b_thresh = "-1" if s.get("disableAutoBroadcast") else "10485760"
            step_marker = f"dv_perf:{run_id}:step_{seq}"
            step_markers.append(step_marker)

            track_b_stmts.append(f"SET spark.sql.autoBroadcastJoinThreshold={b_thresh}")
            track_b_stmts.append(f"SELECT '___DV_MARK_SF_{seq}___'")
            track_b_stmts.append(f"EXPLAIN FORMATTED\n{ssql}")
            track_b_stmts.append(f"SELECT '___DV_MARK_SE_{seq}___'")
            track_b_stmts.append(f"EXPLAIN EXTENDED\n{ssql}")

            if s["type"] != "OUTPUT_DATASET" and wt and sid in last_consumer_idx:
                cached_views_ordered.append(wt)
                cached_step_ids.add(sid)
                cache_sql = inline_ctes_for_cache(ssql)
                track_b_stmts.append(f"SELECT '___DV_MARK_EXEC_{seq}___'")
                track_b_stmts.append(
                    f"CACHE TABLE {wt} OPTIONS ('storageLevel' 'MEMORY_AND_DISK') AS\n{inject_marker(cache_sql, step_marker)}"
                )
                track_b_stmts.append(f"SELECT '___DV_MARK_CNT_{seq}___'")
                track_b_stmts.append(f"SELECT COUNT(*) AS _cnt FROM {wt}")
            else:
                track_b_stmts.append(f"SELECT '___DV_MARK_CNT_{seq}___'")
                track_b_stmts.append(
                    f"SELECT /* {step_marker} */ COUNT(*) AS _cnt, BIT_XOR(xxhash64(*)) AS _chk "
                    f"FROM (\n{ssql}\n) __perf_out"
                )

        # Uncache all views in reverse topological order at session end (never mid-DAG, so Spark's
        # `cascade=true` uncache cannot evict downstream caches; MEMORY_AND_DISK handles LRU spill safely).
        if cached_views_ordered:
            track_b_stmts.append("SELECT '___DV_MARK_CLEANUP___'")
            for wt in reversed(cached_views_ordered):
                track_b_stmts.append(f"UNCACHE TABLE IF EXISTS {wt}")

        track_b_secs: dict[str, str] = {}
        track_b_global_err: str | None = None
        step_caps: dict[str, dict[str, Any]] = {}
        step_wall_ms: dict[int, int] = {}

        if compute_steps:
            app_id, track_b_before_exec = await self.spark_ui.latest_sql_execution_id(app_id)
            active_exec_seq: int | None = None
            active_exec_t0: float = 0.0

            def _on_track_b_line(line: str):
                nonlocal active_exec_seq, active_exec_t0
                m = _STREAM_MARK_RE.search(line)
                if not m:
                    return
                kind, raw_seq = m.group(1), m.group(2)
                now_m = time.monotonic()
                if active_exec_seq is not None:
                    step_wall_ms[active_exec_seq] = max(1, int((now_m - active_exec_t0) * 1000))
                    active_exec_seq = None

                if kind == "SF" and raw_seq:
                    sq = int(raw_seq)
                    info = step_by_seq.get(sq)
                    if info:
                        pos, st_obj = info
                        self._update_run(
                            run_id,
                            current_step=f"实跑剖析第 {pos}/{len(compute_steps)} 步：{st_obj['name']}…",
                            progress_done=1 + pos,
                            progress_total=total_prog,
                        )
                elif kind == "EXEC" and raw_seq:
                    active_exec_seq = int(raw_seq)
                    active_exec_t0 = now_m
                elif kind == "CNT" and raw_seq:
                    sq = int(raw_seq)
                    info = step_by_seq.get(sq)
                    if info and info[1]["id"] not in cached_step_ids:
                        active_exec_seq = sq
                        active_exec_t0 = now_m

            session_timeout = min(1800, max(300, len(compute_steps) * 90))
            try:
                raw_track_b = await asyncio.to_thread(
                    self.spark.cli.sql_vertical_session,
                    "\n;\n".join(track_b_stmts),
                    session_timeout,
                    "profile_steps",
                    force=True,
                    on_line=_on_track_b_line,
                )
                if active_exec_seq is not None and active_exec_seq not in step_wall_ms:
                    step_wall_ms[active_exec_seq] = max(1, int((time.monotonic() - active_exec_t0) * 1000))
                track_b_secs = extract_marked_sections(raw_track_b)
            except MonitorError as e:
                track_b_global_err = e.message

            step_caps = await self.spark_ui.capture_marked_executions(
                app_id=app_id,
                after_exec_id=track_b_before_exec,
                markers=step_markers,
            )

        total_step_ms = 0
        for s in compute_steps:
            sid = s["id"]
            seq = s["seq"]
            step_marker = f"dv_perf:{run_id}:step_{seq}"

            upstream_row_list = [node_rows.get(src["id"], 0) for src in (s.get("sources") or [])]
            total_in_rows = sum(upstream_row_list)
            base_in_rows = max(upstream_row_list) if upstream_row_list else 0

            parsed_fmt = parse_explain_formatted(track_b_secs.get(f"SF_{seq}", ""))
            parsed_ext = parse_explain_extended(track_b_secs.get(f"SE_{seq}", ""))
            exec_sec = track_b_secs.get(f"EXEC_{seq}", "")
            cnt_sec = track_b_secs.get(f"CNT_{seq}", "")

            step_err: str | None = track_b_global_err
            if not step_err and parsed_fmt.get("planError"):
                step_err = f"Spark 查询规划失败：{parsed_fmt['planError']}"
            if not step_err:
                exec_err = _detect_section_error(exec_sec)
                if exec_err:
                    step_err = f"本机 Spark 实跑失败：{exec_err}"
            if not step_err:
                cnt_err = _detect_section_error(cnt_sec)
                if cnt_err:
                    step_err = f"本机 Spark 实跑失败：{cnt_err}"

            out_rows: int | None = None if step_err else extract_count_from_section(cnt_sec)
            cap = step_caps.get(step_marker) or {}
            cap_summary = cap.get("summary") or {}
            exec_ids: list[int] = []

            if cap_summary.get("totalDurationMs") and int(cap_summary["totalDurationMs"]) > 0:
                dur_ms = int(cap_summary["totalDurationMs"])
            elif step_err:
                dur_ms = step_wall_ms.get(seq, 0)
            else:
                dur_ms = step_wall_ms.get(seq, 1)

            for ex in cap.get("executions") or []:
                ex["scope"] = "step"
                ex["stepSeq"] = seq
                ex["stepName"] = f"第 {seq} 步 · {s['name']}"
                step_executions.append(ex)
                exec_ids.append(ex["id"])
            for stg in cap.get("stages") or []:
                key = (stg["stageId"], stg["attemptId"])
                if key not in seen_step_stages:
                    seen_step_stages.add(key)
                    stg["scope"] = "step"
                    stg["stepSeq"] = seq
                    stg["stepName"] = f"第 {seq} 步 · {s['name']}"
                    step_stages.append(stg)

            if out_rows is not None:
                node_rows[sid] = out_rows
            total_step_ms += dur_ms
            row_ratio = (
                round(out_rows / base_in_rows, 2)
                if out_rows is not None and base_in_rows > 0
                else None
            )
            v_info = vols.get(sid) or {}
            weight, heavy_ops = (0.0, []) if step_err else estimate_step_cost(parsed_fmt, s["type"], volume_info=v_info or None)

            steps_out.append(
                {
                    "id": sid,
                    "seq": seq,
                    "type": s["type"],
                    "typeLabel": s["typeLabel"],
                    "name": s["name"],
                    "inputDsId": None,
                    "outputDsId": s["outputDsId"],
                    "sources": s["sources"],
                    "consumerIds": s["consumerIds"],
                    "isBranch": s["isBranch"],
                    "columnCount": s["columnCount"],
                    "summary": s["summary"],
                    "sql": s["sql"],
                    "stepSql": s["stepSql"],
                    "shareKind": "measured",
                    "sharePct": 0.0,
                    "costWeight": weight,
                    "durationMs": dur_ms,
                    "inputRows": total_in_rows,
                    "baseInputRows": base_in_rows,
                    "outputRows": out_rows,
                    "estimatedRows": v_info.get("estimatedRows"),
                    "upstreamMaxRows": v_info.get("upstreamMaxRows"),
                    "scaleTier": v_info.get("scaleTier"),
                    "scaleLabel": v_info.get("scaleLabel"),
                    "scaleAdjusted": bool(s.get("disableAutoBroadcast")),
                    "rowRatio": row_ratio,
                    "heavyOps": heavy_ops,
                    "shuffleReadBytes": int(cap_summary.get("totalShuffleReadBytes") or 0),
                    "shuffleWriteBytes": int(cap_summary.get("totalShuffleWriteBytes") or 0),
                    "memoryBytesSpilled": int(cap_summary.get("totalMemorySpilledBytes") or 0),
                    "diskBytesSpilled": int(cap_summary.get("totalDiskSpilledBytes") or 0),
                    "maxSkewRatio": float(cap_summary.get("maxSkewRatio") or 1.0),
                    "maxTaskDurationMs": int(cap_summary.get("maxTaskDurationMs") or 0),
                    "sparkUiExecIds": exec_ids,
                    "plan": parsed_fmt,
                    "extendedPlan": parsed_ext,
                    "error": step_err,
                }
            )

        # Preserve topological order across input + compute steps
        steps_out.sort(key=lambda x: x["seq"])
        denom = total_step_ms or 1
        for st in steps_out:
            if st["type"] != "INPUT_DATASET":
                st["sharePct"] = round((int(st["durationMs"] or 0) / denom) * 100.0, 1)

        chain_summary = summarize_spark_metrics(chain_executions, chain_stages)
        step_summary = summarize_spark_metrics(step_executions, step_stages)
        # Primary summary defaults to whole-chain simulation (mirrors Guandata's real execution without 2x double-counting).
        primary_summary = chain_summary if (chain_executions or chain_stages) else step_summary

        all_executions = [*chain_executions, *step_executions]
        all_stages = [*chain_stages, *step_stages]

        return {
            "steps": steps_out,
            "chainPlan": chain_plan,
            "sparkUi": {
                "available": bool(ui_info.get("available")),
                "uiUrl": ui_info.get("uiUrl") or SPARK_UI_URL,
                "appId": app_id,
                "sparkVersion": ui_info.get("sparkVersion"),
                "executions": all_executions,
                "stages": all_stages,
                "summary": primary_summary,
                "chainSummary": chain_summary,
                "stepSummary": step_summary,
            },
            "totalLocalMs": total_step_ms,
            "progressTotal": total_prog,
        }
