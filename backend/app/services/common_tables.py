"""Common tables management: scheduled & startup-catchup syncing to local spark-local."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .monitor_spark import DEFAULT_MAX_LOCAL_ROWS, MonitorSparkEngine
from .monitor_sql import MonitorError, spark_table_name

log = logging.getLogger("uvicorn.error")

HHMM_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
MIN_LOCAL_ROWS = 10_000
MAX_CONFIGURABLE_ROWS = 5_000_000

DEFAULT_COMMON_SETTINGS: dict[str, Any] = {
    "maxLocalRows": DEFAULT_MAX_LOCAL_ROWS,
    "autoStartSpark": True,
    "defaultTriggerType": "daily_times",
    "defaultDailyTimes": ["08:00"],
    "defaultIntervalMinutes": 60,
}


class CommonTableError(Exception):
    def __init__(self, code: str, message: str, status: int = 400, **details):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details


def cst_now() -> datetime:
    return datetime.now(CST)


def parse_daily_times(times: list[str] | None) -> list[str]:
    cleaned: list[str] = []
    for t in times or []:
        s = str(t).strip()
        if not HHMM_RE.fullmatch(s):
            raise CommonTableError("INVALID_SCHEDULE", f"无效的每日更新时间「{s}」，请使用 HH:MM（24小时制）")
        if s not in cleaned:
            cleaned.append(s)
    cleaned.sort()
    return cleaned


def validate_schedule(
    trigger_type: str,
    daily_times: list[str] | None,
    interval_minutes: int | None,
) -> tuple[str, list[str], int | None]:
    if trigger_type == "daily_times":
        times = parse_daily_times(daily_times)
        if not times:
            raise CommonTableError("INVALID_SCHEDULE", "按日定时至少需要配置 1 个时间点（如 08:00）")
        return "daily_times", times, None
    if trigger_type == "interval":
        if isinstance(interval_minutes, bool) or interval_minutes is None:
            raise CommonTableError("INVALID_SCHEDULE", "定时间隔应在 5 ~ 10080 分钟之间")
        try:
            mins = int(interval_minutes)
        except (TypeError, ValueError):
            raise CommonTableError("INVALID_SCHEDULE", "定时间隔必须为整数分钟") from None
        if not 5 <= mins <= 10080:
            raise CommonTableError("INVALID_SCHEDULE", "定时间隔应在 5 ~ 10080 分钟之间")
        return "interval", [], mins
    raise CommonTableError("INVALID_SCHEDULE", f"不支持的更新方式：{trigger_type}")


def compute_next_run(
    enabled: bool,
    trigger_type: str,
    daily_times: list[str],
    interval_minutes: int | None,
    after: datetime | None = None,
) -> str | None:
    if not enabled:
        return None
    ref = (after or cst_now()).astimezone(CST)
    if trigger_type == "interval":
        mins = int(interval_minutes or 60)
        nxt = ref.replace(second=0, microsecond=0) + timedelta(minutes=mins)
        return nxt.isoformat(timespec="seconds")
    if trigger_type == "daily_times":
        times = parse_daily_times(daily_times)
        if not times:
            return None
        candidates: list[datetime] = []
        for day_offset in (0, 1):
            day = (ref + timedelta(days=day_offset)).date()
            for hhmm in times:
                hh, mm = map(int, hhmm.split(":"))
                dt = datetime(day.year, day.month, day.day, hh, mm, 0, tzinfo=CST)
                if dt > ref:
                    candidates.append(dt)
        return min(candidates).isoformat(timespec="seconds") if candidates else None
    return None


def compute_latest_due_before(
    trigger_type: str,
    daily_times: list[str],
    interval_minutes: int | None,
    ref: datetime,
    last_sync_at: str | None,
) -> tuple[bool, str | None]:
    """Return (is_due, latest_due_iso) indicating whether a table missed its most recent update slot."""
    now_cst = ref.astimezone(CST)
    last_dt: datetime | None = None
    if last_sync_at:
        try:
            parsed = datetime.fromisoformat(last_sync_at)
            last_dt = parsed.astimezone(CST) if parsed.tzinfo else parsed.replace(tzinfo=CST)
        except ValueError:
            last_dt = None

    if trigger_type == "daily_times":
        times = parse_daily_times(daily_times) if daily_times else []
        if not times:
            return False, None
        candidates: list[datetime] = []
        for day_offset in (0, -1):
            day = (now_cst + timedelta(days=day_offset)).date()
            for hhmm in times:
                hh, mm = map(int, hhmm.split(":"))
                dt = datetime(day.year, day.month, day.day, hh, mm, 0, tzinfo=CST)
                if dt <= now_cst:
                    candidates.append(dt)
        if not candidates:
            return False, None
        latest_due = max(candidates)
        is_due = last_dt is None or last_dt < latest_due
        return is_due, latest_due.isoformat(timespec="seconds")

    if trigger_type == "interval":
        mins = int(interval_minutes or 60)
        if last_dt is None:
            return True, now_cst.isoformat(timespec="seconds")
        due_at = last_dt + timedelta(minutes=mins)
        return now_cst >= due_at, due_at.isoformat(timespec="seconds")

    return False, None


def _snapshot_disk_ready(snap: dict[str, Any] | None) -> bool:
    if not snap:
        return False
    pdir = Path(snap["parquet_dir"]) if snap.get("parquet_dir") else None
    if not pdir or not pdir.is_dir():
        return False
    return snap.get("row_count") == 0 or any(pdir.glob("*.parquet"))


class CommonTableService:
    """Manages common datasets synced to local spark-local with scheduled & startup-catchup updates."""

    def __init__(
        self,
        client: GuanClient,
        db: Database,
        spark: MonitorSparkEngine,
        *,
        max_concurrency: int = 2,
    ):
        self.client = client
        self.db = db
        self.spark = spark
        self._sem = asyncio.Semaphore(max(1, max_concurrency))
        self._active_syncs: dict[int, asyncio.Task] = {}
        self._scheduler_task: asyncio.Task | None = None
        self._last_startup_check_at: str | None = None
        self._last_startup_triggered: list[int] = []

    # ---- settings ----
    def get_settings(self) -> dict[str, Any]:
        saved = self.db.get_meta("common_tables_settings")
        if not isinstance(saved, dict):
            return dict(DEFAULT_COMMON_SETTINGS)
        merged = {**DEFAULT_COMMON_SETTINGS, **saved}
        if not isinstance(merged.get("defaultDailyTimes"), list) or not merged["defaultDailyTimes"]:
            merged["defaultDailyTimes"] = ["08:00"]
        return merged

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        cur = self.get_settings()
        if "maxLocalRows" in patch and patch["maxLocalRows"] is not None:
            raw = patch["maxLocalRows"]
            if isinstance(raw, bool):
                raise CommonTableError("INVALID_SETTINGS", f"单表行数上限应在 {MIN_LOCAL_ROWS:,} ~ {MAX_CONFIGURABLE_ROWS:,} 之间")
            try:
                val = int(raw)
            except (TypeError, ValueError):
                raise CommonTableError("INVALID_SETTINGS", "单表行数上限必须为整数") from None
            if not MIN_LOCAL_ROWS <= val <= MAX_CONFIGURABLE_ROWS:
                raise CommonTableError("INVALID_SETTINGS", f"单表行数上限应在 {MIN_LOCAL_ROWS:,} ~ {MAX_CONFIGURABLE_ROWS:,} 之间")
            cur["maxLocalRows"] = val
        if "autoStartSpark" in patch and patch["autoStartSpark"] is not None:
            cur["autoStartSpark"] = bool(patch["autoStartSpark"])
        if any(k in patch for k in ("defaultTriggerType", "defaultDailyTimes", "defaultIntervalMinutes")):
            tt = patch.get("defaultTriggerType") or cur["defaultTriggerType"]
            dt = patch["defaultDailyTimes"] if "defaultDailyTimes" in patch and patch["defaultDailyTimes"] is not None else cur["defaultDailyTimes"]
            im = patch["defaultIntervalMinutes"] if "defaultIntervalMinutes" in patch else cur["defaultIntervalMinutes"]
            v_tt, v_dt, v_im = validate_schedule(tt, dt, im)
            cur["defaultTriggerType"] = v_tt
            cur["defaultDailyTimes"] = v_dt or ["08:00"]
            cur["defaultIntervalMinutes"] = v_im or 60
        self.db.set_meta("common_tables_settings", cur)
        return cur

    # ---- lifecycle & scheduler ----
    def start(self, *, run_catchup: bool = True):
        stamp = now()
        with self.db.conn() as c:
            c.execute(
                "UPDATE common_table_sync_logs SET status = 'interrupted', error = COALESCE(error, '服务重启，同步中断'), "
                "finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
                (stamp,),
            )
            c.execute(
                "UPDATE common_tables SET last_sync_status = CASE WHEN last_sync_at IS NULL THEN 'pending' ELSE 'failed' END, "
                "last_sync_error = COALESCE(last_sync_error, '上次同步因服务重启中断'), updated_at = ? "
                "WHERE last_sync_status = 'running'",
                (stamp,),
            )
        if self.db.get_meta("common_tables_settings") is None:
            self.db.set_meta("common_tables_settings", dict(DEFAULT_COMMON_SETTINGS))

        ref = cst_now()
        for row in self.db.all("SELECT * FROM common_tables WHERE enabled = 1"):
            nxt = compute_next_run(
                True,
                row["trigger_type"],
                json.loads(row["daily_times_json"] or '["08:00"]'),
                row["interval_minutes"],
                after=ref,
            )
            self.db.execute("UPDATE common_tables SET next_run_at = ? WHERE id = ?", (nxt, row["id"]))

        if self._scheduler_task is None or self._scheduler_task.done():
            self._scheduler_task = asyncio.create_task(self._scheduler_loop())

        if run_catchup:
            self.check_and_trigger_due(ref=ref, trigger_type="startup_catchup")

    async def stop(self):
        if self._scheduler_task and not self._scheduler_task.done():
            self._scheduler_task.cancel()
            await asyncio.gather(self._scheduler_task, return_exceptions=True)
        tasks = list(self._active_syncs.values())
        for t in tasks:
            if not t.done():
                t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._active_syncs.clear()

    async def _scheduler_loop(self):
        try:
            while True:
                await asyncio.sleep(15)
                try:
                    self._tick_schedules()
                except Exception:
                    log.exception("Common tables scheduler tick failed")
        except asyncio.CancelledError:
            raise

    def find_due_tables(self, ref: datetime | None = None) -> list[dict[str, Any]]:
        """Find enabled common tables that missed their last update slot or have no local Parquet snapshot."""
        now_dt = (ref or cst_now()).astimezone(CST)
        snaps = {r["dataset_id"]: r for r in self.db.all("SELECT * FROM monitor_snapshots")}
        due: list[dict[str, Any]] = []
        for row in self.db.all("SELECT * FROM common_tables WHERE enabled = 1 ORDER BY id ASC"):
            times = json.loads(row["daily_times_json"] or "[]")
            is_due, latest_due = compute_latest_due_before(
                row["trigger_type"],
                times,
                row["interval_minutes"],
                now_dt,
                row.get("last_sync_at"),
            )
            snap_ready = _snapshot_disk_ready(snaps.get(row["dataset_id"]))
            if is_due or not snap_ready:
                due.append({**row, "_latest_due": latest_due, "_snap_ready": snap_ready})
        return due

    def check_and_trigger_due(
        self,
        *,
        ref: datetime | None = None,
        trigger_type: str = "startup_catchup",
    ) -> list[int]:
        """Check all enabled common tables and enqueue background sync for any that are due."""
        now_dt = (ref or cst_now()).astimezone(CST)
        due_rows = self.find_due_tables(now_dt)
        triggered: list[int] = []
        for row in due_rows:
            tid = int(row["id"])
            if self._is_syncing(tid):
                continue
            self._schedule_sync_task(tid, trigger_type=trigger_type, force_refresh=False)
            triggered.append(tid)
        if trigger_type == "startup_catchup":
            self._last_startup_check_at = now_dt.isoformat(timespec="seconds")
            self._last_startup_triggered = list(triggered)
            if triggered:
                log.info("Common tables startup catch-up triggered %d table(s): %s", len(triggered), triggered)
        return triggered

    def _tick_schedules(self, ref: datetime | None = None) -> list[int]:
        now_dt = (ref or cst_now()).astimezone(CST)
        triggered: list[int] = []
        for row in self.db.all("SELECT * FROM common_tables WHERE enabled = 1"):
            nxt_str = row.get("next_run_at")
            if not nxt_str:
                continue
            try:
                nxt_dt = datetime.fromisoformat(nxt_str).astimezone(CST)
            except ValueError:
                continue
            if now_dt < nxt_dt:
                continue
            times = json.loads(row["daily_times_json"] or "[]")
            new_next = compute_next_run(True, row["trigger_type"], times, row["interval_minutes"], after=now_dt)
            self.db.execute(
                "UPDATE common_tables SET next_run_at = ?, updated_at = ? WHERE id = ?",
                (new_next, now(), row["id"]),
            )
            tid = int(row["id"])
            if self._is_syncing(tid):
                log.info("Common table %s (%s) scheduled sync skipped because a sync is already running", tid, row["dataset_name"])
                continue
            self._schedule_sync_task(tid, trigger_type="schedule", force_refresh=False)
            triggered.append(tid)
        return triggered

    # ---- read & query routing helpers ----
    def enabled_dataset_ids(self) -> set[str]:
        return {r["dataset_id"] for r in self.db.all("SELECT dataset_id FROM common_tables WHERE enabled = 1")}

    def is_enabled_common_table(self, dataset_id: str) -> bool:
        if not dataset_id:
            return False
        return bool(self.db.one("SELECT 1 FROM common_tables WHERE dataset_id = ? AND enabled = 1", (dataset_id,)))

    async def get_ready_local_snapshot(
        self,
        dataset_id: str,
        *,
        auto_start: bool | None = None,
    ) -> dict[str, Any] | None:
        """If `dataset_id` is an enabled common table with a valid local Spark snapshot, return it with zero Guandata calls."""
        if not self.is_enabled_common_table(dataset_id):
            return None
        use_auto_start = self.get_settings()["autoStartSpark"] if auto_start is None else auto_start
        return await self.spark.get_valid_local_snapshot(dataset_id, auto_start=use_auto_start, check_spark=True)

    async def check_all_ready_for_local(
        self,
        dataset_ids: list[str],
        *,
        auto_start: bool | None = None,
    ) -> tuple[bool, str | None, dict[str, dict[str, Any]]]:
        """Return (all_ready, fallback_reason, snapshot_map) for a SQL query's dataset IDs."""
        unique_ids = list(dict.fromkeys(d for d in dataset_ids if d))
        if not unique_ids:
            return False, "no_tables", {}
        enabled_ids = self.enabled_dataset_ids()
        if not all(ds_id in enabled_ids for ds_id in unique_ids):
            return False, "mixed_tables", {}
        use_auto_start = self.get_settings()["autoStartSpark"] if auto_start is None else auto_start
        snaps: dict[str, dict[str, Any]] = {}
        for ds_id in unique_ids:
            try:
                snap = await self.spark.get_valid_local_snapshot(ds_id, auto_start=use_auto_start, check_spark=True)
            except MonitorError:
                return False, "spark_unavailable", {}
            if not snap:
                return False, "not_synced", {}
            snaps[ds_id] = snap
        return True, None, snaps

    def record_external_sync(self, dataset_id: str, snap_info: dict[str, Any]):
        """When another module (e.g. Data Monitor) refreshes a common table, keep common_tables metadata in sync."""
        row = self.db.one("SELECT * FROM common_tables WHERE dataset_id = ?", (dataset_id,))
        if not row:
            return
        action = str(snap_info.get("action") or "refreshed")
        if action == "common_cached":
            return
        status = "reused" if action == "reused" else "succeeded"
        synced_at = snap_info.get("syncedAt") or now()
        self.db.execute(
            "UPDATE common_tables SET dataset_name = COALESCE(?, dataset_name), last_sync_status = ?, "
            "last_sync_action = ?, last_sync_error = NULL, last_sync_at = ?, updated_at = ? WHERE id = ?",
            (snap_info.get("datasetName"), status, action, synced_at, now(), row["id"]),
        )

    # ---- serialization & views ----
    def _is_syncing(self, table_id: int) -> bool:
        t = self._active_syncs.get(table_id)
        return bool(t and not t.done())

    def _row_to_dto(
        self,
        r: dict[str, Any],
        snap: dict[str, Any] | None,
        ds_row: dict[str, Any] | None,
        now_dt: datetime,
    ) -> dict[str, Any]:
        times = json.loads(r["daily_times_json"] or "[]")
        disk_ready = _snapshot_disk_ready(snap)
        is_due, latest_due = compute_latest_due_before(
            r["trigger_type"],
            times,
            r["interval_minutes"],
            now_dt,
            r.get("last_sync_at"),
        )
        syncing = self._is_syncing(int(r["id"]))
        return {
            "id": r["id"],
            "datasetId": r["dataset_id"],
            "datasetName": (ds_row.get("name") if ds_row else None) or r["dataset_name"],
            "dirPath": (
                ds_row["dir_path"]
                if (ds_row is not None and ds_row.get("dir_path") is not None)
                else (r["dir_path"] or "")
            ),
            "displayType": (ds_row.get("display_type") if ds_row else None) or r["display_type"],
            "catalogRowCount": ds_row.get("row_count") if ds_row else None,
            "catalogUtime": ds_row.get("utime") if ds_row else None,
            "enabled": bool(r["enabled"]),
            "triggerType": r["trigger_type"],
            "dailyTimes": times,
            "intervalMinutes": r["interval_minutes"],
            "syncing": syncing,
            "localReady": disk_ready,
            "dueForSync": bool(r["enabled"]) and (is_due or not disk_ready),
            "latestDueAt": latest_due,
            "lastSyncStatus": "running" if syncing else r["last_sync_status"],
            "lastSyncAction": r["last_sync_action"],
            "lastSyncError": r["last_sync_error"],
            "lastSyncAt": r["last_sync_at"],
            "lastSyncDurationMs": r["last_sync_duration_ms"],
            "nextRunAt": r["next_run_at"],
            "snapshot": {
                "sparkTable": snap["spark_table"],
                "rowCount": snap["row_count"],
                "sourceUtime": snap["source_utime"],
                "syncedAt": snap["synced_at"],
            }
            if snap and disk_ready
            else None,
            "sparkTable": f"monitor_db.{spark_table_name(r['dataset_id'])}",
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    def _log_to_dto(self, r: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": r["id"],
            "commonTableId": r["common_table_id"],
            "datasetId": r["dataset_id"],
            "datasetName": r["dataset_name"],
            "triggerType": r["trigger_type"],
            "forceRefresh": bool(r["force_refresh"]),
            "status": r["status"],
            "action": r["action"],
            "rowCount": r["row_count"],
            "sourceUtime": r["source_utime"],
            "error": r["error"],
            "startedAt": r["started_at"],
            "finishedAt": r["finished_at"],
            "elapsedMs": r["elapsed_ms"],
        }

    def list_tables(self) -> list[dict[str, Any]]:
        rows = self.db.all("SELECT * FROM common_tables ORDER BY id ASC")
        snaps = {s["dataset_id"]: s for s in self.db.all("SELECT * FROM monitor_snapshots")}
        ds_ids = [r["dataset_id"] for r in rows]
        ds_map: dict[str, dict[str, Any]] = {}
        if ds_ids:
            marks = ",".join("?" * len(ds_ids))
            ds_map = {
                d["ds_id"]: d
                for d in self.db.all(
                    f"SELECT ds_id, name, dir_path, display_type, row_count, utime FROM datasets WHERE ds_id IN ({marks})",
                    ds_ids,
                )
            }
        now_dt = cst_now()
        return [self._row_to_dto(r, snaps.get(r["dataset_id"]), ds_map.get(r["dataset_id"]), now_dt) for r in rows]

    def get_table(self, table_id: int) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM common_tables WHERE id = ?", (table_id,))
        if not row:
            raise CommonTableError("NOT_FOUND", "常用表配置不存在", 404)
        snap = self.db.one("SELECT * FROM monitor_snapshots WHERE dataset_id = ?", (row["dataset_id"],))
        ds_row = self.db.one(
            "SELECT ds_id, name, dir_path, display_type, row_count, utime FROM datasets WHERE ds_id = ?",
            (row["dataset_id"],),
        )
        return self._row_to_dto(row, snap, ds_row, cst_now())

    def list_logs(self, limit: int = 80, common_table_id: int | None = None) -> list[dict[str, Any]]:
        lim = max(1, min(int(limit), 500))
        if common_table_id is not None:
            rows = self.db.all(
                "SELECT * FROM common_table_sync_logs WHERE common_table_id = ? ORDER BY id DESC LIMIT ?",
                (common_table_id, lim),
            )
        else:
            rows = self.db.all("SELECT * FROM common_table_sync_logs ORDER BY id DESC LIMIT ?", (lim,))
        return [self._log_to_dto(r) for r in rows]

    def overview(self) -> dict[str, Any]:
        tables = self.list_tables()
        settings = self.get_settings()
        spark_st = self.spark.status()
        logs = self.list_logs(limit=60)
        return {
            "tables": tables,
            "settings": settings,
            "sparkStatus": {
                "listening": spark_st["listening"],
                "command": spark_st["command"],
                "database": spark_st["database"],
                "snapshotCount": spark_st["snapshotCount"],
            },
            "startupCheck": {
                "checkedAt": self._last_startup_check_at,
                "triggeredIds": self._last_startup_triggered,
            },
            "recentLogs": logs,
        }

    # ---- CRUD ----
    async def _resolve_dataset_meta(self, dataset_id: str) -> dict[str, Any]:
        ds_id = (dataset_id or "").strip()
        if not ds_id:
            raise CommonTableError("INVALID_DATASET", "请选择观远数据集")
        row = self.db.one(
            "SELECT ds_id, name, dir_path, display_type FROM datasets WHERE ds_id = ?",
            (ds_id,),
        )
        if row:
            return {
                "datasetId": row["ds_id"],
                "datasetName": row["name"],
                "dirPath": row["dir_path"] or "",
                "displayType": row["display_type"],
            }
        try:
            d = await self.client.json("GET", f"/api/data-source/{ds_id}")
        except GuanError as e:
            raise CommonTableError("DATASET_NOT_FOUND", f"未找到数据集「{ds_id}」：{e.message}", e.status) from None
        dir_raw = d.get("dirPath")
        if isinstance(dir_raw, list):
            parts = [str(p.get("dirName") or "") for p in dir_raw if isinstance(p, dict) and p.get("dirName")]
            dpath = " / ".join(parts[1:] if parts[:1] == ["根目录"] else parts)
        else:
            dpath = str(dir_raw or "")
        return {
            "datasetId": ds_id,
            "datasetName": d.get("name") or ds_id,
            "dirPath": dpath,
            "displayType": d.get("displayType"),
        }

    async def create_tables(
        self,
        dataset_ids: list[str],
        *,
        enabled: bool = True,
        trigger_type: str | None = None,
        daily_times: list[str] | None = None,
        interval_minutes: int | None = None,
        sync_now: bool = True,
    ) -> dict[str, Any]:
        cleaned_ids = list(dict.fromkeys(str(x).strip() for x in (dataset_ids or []) if str(x).strip()))
        if not cleaned_ids:
            raise CommonTableError("INVALID_DATASET", "请至少选择 1 个观远数据集")

        settings = self.get_settings()
        eff_tt = trigger_type or settings["defaultTriggerType"]
        eff_dt = daily_times if daily_times is not None else settings["defaultDailyTimes"]
        eff_im = interval_minutes if interval_minutes is not None else settings["defaultIntervalMinutes"]
        v_tt, v_dt, v_im = validate_schedule(eff_tt, eff_dt, eff_im)

        created: list[dict[str, Any]] = []
        skipped: list[dict[str, Any]] = []
        stamp = now()
        ref = cst_now()

        for ds_id in cleaned_ids:
            existing = self.db.one("SELECT id, dataset_name FROM common_tables WHERE dataset_id = ?", (ds_id,))
            if existing:
                skipped.append({"datasetId": ds_id, "datasetName": existing["dataset_name"], "reason": "已在常用表列表中"})
                continue
            meta = await self._resolve_dataset_meta(ds_id)
            nxt = compute_next_run(enabled, v_tt, v_dt, v_im, after=ref)
            new_id = self.db.execute(
                "INSERT INTO common_tables"
                "(dataset_id, dataset_name, dir_path, display_type, enabled, trigger_type, daily_times_json, "
                "interval_minutes, last_sync_status, next_run_at, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
                (
                    meta["datasetId"],
                    meta["datasetName"],
                    meta["dirPath"],
                    meta["displayType"],
                    int(bool(enabled)),
                    v_tt,
                    json.dumps(v_dt, ensure_ascii=False),
                    v_im,
                    nxt,
                    stamp,
                    stamp,
                ),
            )
            if sync_now and enabled:
                self._schedule_sync_task(new_id, trigger_type="auto_init", force_refresh=False)
            created.append(self.get_table(new_id))

        return {"created": created, "skipped": skipped}

    def update_table(self, table_id: int, patch: dict[str, Any]) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM common_tables WHERE id = ?", (table_id,))
        if not row:
            raise CommonTableError("NOT_FOUND", "常用表配置不存在", 404)

        enabled = bool(patch["enabled"]) if "enabled" in patch and patch["enabled"] is not None else bool(row["enabled"])
        tt = patch["triggerType"] if "triggerType" in patch and patch["triggerType"] is not None else row["trigger_type"]
        dt = patch["dailyTimes"] if "dailyTimes" in patch and patch["dailyTimes"] is not None else json.loads(row["daily_times_json"] or "[]")
        im = patch["intervalMinutes"] if "intervalMinutes" in patch else row["interval_minutes"]
        v_tt, v_dt, v_im = validate_schedule(tt, dt, im)
        nxt = compute_next_run(enabled, v_tt, v_dt, v_im, after=cst_now())
        self.db.execute(
            "UPDATE common_tables SET enabled = ?, trigger_type = ?, daily_times_json = ?, "
            "interval_minutes = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
            (int(enabled), v_tt, json.dumps(v_dt, ensure_ascii=False), v_im, nxt, now(), table_id),
        )
        return self.get_table(table_id)

    async def delete_table(self, table_id: int, *, drop_snapshot: bool = False):
        row = self.db.one("SELECT * FROM common_tables WHERE id = ?", (table_id,))
        if not row:
            raise CommonTableError("NOT_FOUND", "常用表配置不存在", 404)
        task = self._active_syncs.pop(table_id, None)
        if task and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self.db.execute("DELETE FROM common_tables WHERE id = ?", (table_id,))
        if drop_snapshot:
            await self.spark.drop_snapshot(row["dataset_id"], auto_start=False)

    # ---- sync execution ----
    def trigger_sync(
        self,
        table_id: int,
        *,
        force_refresh: bool = False,
        trigger_type: str = "manual",
    ) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM common_tables WHERE id = ?", (table_id,))
        if not row:
            raise CommonTableError("NOT_FOUND", "常用表配置不存在", 404)
        if self._is_syncing(table_id):
            return {"started": False, "alreadyRunning": True, "table": self.get_table(table_id)}
        self._schedule_sync_task(table_id, trigger_type=trigger_type, force_refresh=force_refresh)
        return {"started": True, "alreadyRunning": False, "table": self.get_table(table_id)}

    def trigger_sync_all(
        self,
        *,
        force_refresh: bool = False,
        only_due: bool = False,
        trigger_type: str = "manual",
    ) -> dict[str, Any]:
        rows = self.find_due_tables() if only_due else self.db.all("SELECT * FROM common_tables WHERE enabled = 1 ORDER BY id ASC")
        started_ids: list[int] = []
        already_running: list[int] = []
        for row in rows:
            tid = int(row["id"])
            if self._is_syncing(tid):
                already_running.append(tid)
                continue
            self._schedule_sync_task(tid, trigger_type=trigger_type, force_refresh=force_refresh)
            started_ids.append(tid)
        return {
            "startedIds": started_ids,
            "alreadyRunningIds": already_running,
            "total": len(rows),
        }

    def _schedule_sync_task(self, table_id: int, *, trigger_type: str, force_refresh: bool) -> asyncio.Task:
        task = asyncio.create_task(self._run_sync(table_id, trigger_type=trigger_type, force_refresh=force_refresh))
        self._active_syncs[table_id] = task

        def _cleanup(t: asyncio.Task):
            if self._active_syncs.get(table_id) is t:
                self._active_syncs.pop(table_id, None)

        task.add_done_callback(_cleanup)
        return task

    async def _run_sync(self, table_id: int, *, trigger_type: str, force_refresh: bool):
        row = self.db.one("SELECT * FROM common_tables WHERE id = ?", (table_id,))
        if not row:
            return
        ds_id = row["dataset_id"]
        ds_name = row["dataset_name"]
        started_iso = now()
        started_mono = time.monotonic()
        log_id = self.db.execute(
            "INSERT INTO common_table_sync_logs"
            "(common_table_id, dataset_id, dataset_name, trigger_type, force_refresh, status, started_at) "
            "VALUES (?, ?, ?, ?, ?, 'running', ?)",
            (table_id, ds_id, ds_name, trigger_type, int(bool(force_refresh)), started_iso),
        )
        self.db.execute(
            "UPDATE common_tables SET last_sync_status = 'running', last_sync_error = NULL, updated_at = ? WHERE id = ?",
            (started_iso, table_id),
        )

        try:
            async with self._sem:
                settings = self.get_settings()
                snap = await self.spark.sync_dataset(
                    ds_id,
                    force_refresh=force_refresh,
                    auto_start=settings["autoStartSpark"],
                    max_rows=settings["maxLocalRows"],
                )
            elapsed_ms = int((time.monotonic() - started_mono) * 1000)
            finished_iso = now()
            action = str(snap.get("action") or "refreshed")
            status = "reused" if action == "reused" else "succeeded"
            fresh_row = self.db.one("SELECT * FROM common_tables WHERE id = ?", (table_id,))
            if fresh_row:
                times = json.loads(fresh_row["daily_times_json"] or "[]")
                nxt = compute_next_run(
                    bool(fresh_row["enabled"]),
                    fresh_row["trigger_type"],
                    times,
                    fresh_row["interval_minutes"],
                    after=cst_now(),
                )
                self.db.execute(
                    "UPDATE common_tables SET dataset_name = ?, last_sync_status = ?, last_sync_action = ?, "
                    "last_sync_error = NULL, last_sync_at = ?, last_sync_duration_ms = ?, next_run_at = ?, updated_at = ? "
                    "WHERE id = ?",
                    (
                        snap.get("datasetName") or ds_name,
                        status,
                        action,
                        finished_iso,
                        elapsed_ms,
                        nxt,
                        finished_iso,
                        table_id,
                    ),
                )
            self.db.execute(
                "UPDATE common_table_sync_logs SET dataset_name = ?, status = ?, action = ?, row_count = ?, "
                "source_utime = ?, finished_at = ?, elapsed_ms = ? WHERE id = ?",
                (
                    snap.get("datasetName") or ds_name,
                    status,
                    action,
                    snap.get("rowCount"),
                    snap.get("sourceUtime"),
                    finished_iso,
                    elapsed_ms,
                    log_id,
                ),
            )
        except asyncio.CancelledError:
            elapsed_ms = int((time.monotonic() - started_mono) * 1000)
            finished_iso = now()
            self.db.execute(
                "UPDATE common_table_sync_logs SET status = 'interrupted', error = '同步任务已取消', "
                "finished_at = ?, elapsed_ms = ? WHERE id = ?",
                (finished_iso, elapsed_ms, log_id),
            )
            self.db.execute(
                "UPDATE common_tables SET last_sync_status = CASE WHEN last_sync_at IS NULL THEN 'pending' ELSE 'failed' END, "
                "last_sync_error = '同步任务已取消', updated_at = ? WHERE id = ?",
                (finished_iso, table_id),
            )
            raise
        except Exception as e:
            elapsed_ms = int((time.monotonic() - started_mono) * 1000)
            finished_iso = now()
            if isinstance(e, GuanError) and (e.status == 401 or e.code in ("NOT_LOGGED_IN", "AUTH_EXPIRED")):
                err_msg = "观远未登录或凭证已过期，请先在「凭证管理」重新登录后再同步"
            elif isinstance(e, (MonitorError, GuanError, CommonTableError)):
                err_msg = e.message
            else:
                err_msg = f"同步失败：{type(e).__name__}: {e}"
            log.warning("Common table sync failed for %s (%s): %s", ds_name, ds_id, err_msg)
            self.db.execute(
                "UPDATE common_table_sync_logs SET status = 'failed', action = 'failed', error = ?, "
                "finished_at = ?, elapsed_ms = ? WHERE id = ?",
                (err_msg, finished_iso, elapsed_ms, log_id),
            )
            self.db.execute(
                "UPDATE common_tables SET last_sync_status = 'failed', last_sync_action = 'failed', "
                "last_sync_error = ?, last_sync_duration_ms = ?, updated_at = ? WHERE id = ?",
                (err_msg, elapsed_ms, finished_iso, table_id),
            )
