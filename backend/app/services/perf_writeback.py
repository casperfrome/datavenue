"""Guandata data-writeback directory synchronization & per-ETL downstream consumption mapping.

Caches `/api/directory/DATA_WRITE_BACK` in SQLite (24h TTL) so the performance governance
4-quadrant matrix never misclassifies ETLs whose output datasets feed DB / Feishu writeback
tasks as zero-consumption zombies.
"""
from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any

from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .perf_online import parse_iso_dt

WRITEBACK_SYNC_TTL_SEC = 86400  # 24 hours
WRITEBACK_META_KEY = "perf_writeback_sync_meta"
DIRECTORY_PATH = "/api/directory/DATA_WRITE_BACK"
DIRECTORY_TYPE = "DATA_WRITE_BACK"
PAGE_LIMIT = 500
MAX_PAGES_PER_DIR = 100
MAX_DIRS = 500
REQUEST_TIMEOUT_SEC = 30

_sync_locks: dict[int, asyncio.Lock] = {}


def _lock_for(db: Database) -> asyncio.Lock:
    key = id(db)
    lock = _sync_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _sync_locks[key] = lock
    return lock


def _is_fresh(iso_ts: str | None, ttl_sec: int = WRITEBACK_SYNC_TTL_SEC) -> bool:
    dt = parse_iso_dt(iso_ts)
    if dt is None:
        return False
    age = (datetime.now(CST) - dt.astimezone(CST)).total_seconds()
    return 0 <= age <= ttl_sec


def classify_writeback_type(raw_type: str | None) -> tuple[str, str]:
    """Normalize Guandata writeBackType into a stable key + concise Chinese label."""
    val = str(raw_type or "").strip().lower()
    if val == "db":
        return ("db", "DB")
    if val == "feishu_spreadsheet":
        return ("feishu_spreadsheet", "飞书表格")
    if val == "feishu_bitable":
        return ("feishu_bitable", "飞书多维表")
    if val.startswith("feishu"):
        return ("feishu", "飞书")
    return ("other", "其他")


def _format_dir_path(meta: dict[str, Any], fallback_path: str) -> str:
    raw = meta.get("dirPath")
    if isinstance(raw, list) and raw:
        parts = [str(p.get("dirName") or "").strip() for p in raw if isinstance(p, dict) and p.get("dirName")]
        if parts and parts[0] == "根目录":
            parts = parts[1:]
        return " / ".join(parts)
    return fallback_path


async def _fetch_directory_items(
    client: GuanClient,
    dir_id: str | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    items: list[dict[str, Any]] = []
    meta: dict[str, Any] = {}
    offset = 0
    for _ in range(MAX_PAGES_PER_DIR):
        params: dict[str, Any] = {
            "dirType": DIRECTORY_TYPE,
            "offset": offset,
            "limit": PAGE_LIMIT,
        }
        if dir_id:
            params["dirId"] = dir_id
        page = await client.json("GET", DIRECTORY_PATH, params=params, timeout=REQUEST_TIMEOUT_SEC)
        if not isinstance(page, dict):
            break
        if not meta:
            meta = page
        batch = page.get("contents")
        if not isinstance(batch, list):
            # Fallback if a deployment exposes `dataList`/`dirList` instead of `contents`
            merged: list[dict[str, Any]] = []
            for k in ("dirList", "dataList"):
                if isinstance(page.get(k), list):
                    merged.extend(x for x in page[k] if isinstance(x, dict))
            batch = merged
        else:
            batch = [x for x in batch if isinstance(x, dict)]
        items.extend(batch)
        total = page.get("count")
        offset += len(batch)
        if not batch or (isinstance(total, int) and offset >= total) or len(batch) < PAGE_LIMIT:
            break
    return items, meta


async def fetch_all_writeback_tasks(client: GuanClient) -> tuple[list[dict[str, Any]], int]:
    """BFS-traverse `/api/directory/DATA_WRITE_BACK` and return `(tasks, dir_count)`."""
    queue: list[tuple[str | None, str]] = [(None, "")]
    seen_dirs: set[str] = set()
    tasks_by_id: dict[str, dict[str, Any]] = {}
    dir_count = 0

    while queue and dir_count < MAX_DIRS:
        cur_dir_id, fallback_path = queue.pop(0)
        items, meta = await _fetch_directory_items(client, cur_dir_id)
        actual_dir_id = str(meta.get("dirId") or cur_dir_id or "root")
        if actual_dir_id in seen_dirs:
            continue
        seen_dirs.add(actual_dir_id)
        dir_count += 1
        cur_path = _format_dir_path(meta, fallback_path)

        for item in items:
            if "drbId" in item and item.get("drbId"):
                drb_id = str(item["drbId"]).strip()
                if not drb_id or drb_id in tasks_by_id:
                    continue
                raw_type = str(item.get("writeBackType") or "").strip()
                norm_type, _label = classify_writeback_type(raw_type)
                tasks_by_id[drb_id] = {
                    "drbId": drb_id,
                    "name": str(item.get("name") or drb_id).strip(),
                    "dsId": str(item.get("dsId") or "").strip(),
                    "writebackType": norm_type,
                    "rawType": raw_type,
                    "status": str(item.get("status") or "").strip(),
                    "dirPath": cur_path,
                    "ownerUid": str(item.get("uId") or "").strip(),
                    "utime": str(item.get("utime") or "").strip() or None,
                }
            elif item.get("dirId"):
                child_id = str(item["dirId"]).strip()
                if child_id and child_id not in seen_dirs:
                    child_name = str(item.get("dirName") or item.get("name") or "").strip()
                    next_path = f"{cur_path} / {child_name}".strip(" /") if child_name else cur_path
                    queue.append((child_id, next_path))

    return list(tasks_by_id.values()), dir_count


def get_writeback_sync_status(db: Database) -> dict[str, Any]:
    """Return current cached writeback directory sync metadata from SQLite."""
    meta = db.get_meta(WRITEBACK_META_KEY)
    meta = meta if isinstance(meta, dict) else {}
    row = db.one("SELECT COUNT(*) AS n FROM perf_writeback_tasks")
    task_count = int((row or {}).get("n") or 0)
    last_synced = meta.get("lastSyncedAt")
    return {
        "lastSyncedAt": last_synced,
        "taskCount": task_count,
        "dirCount": int(meta.get("dirCount") or 0),
        "typeCounts": meta.get("typeCounts") if isinstance(meta.get("typeCounts"), dict) else {},
        "stale": not _is_fresh(last_synced, WRITEBACK_SYNC_TTL_SEC),
        "error": meta.get("error"),
    }


async def sync_writeback_directory(
    client: GuanClient,
    db: Database,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """Sync Guandata writeback directory into SQLite if stale or `force=True` (never raises on GuanError)."""
    cur = get_writeback_sync_status(db)
    if not force and not cur["stale"] and cur["lastSyncedAt"]:
        return {**cur, "cached": True}

    async with _lock_for(db):
        # Double-check after acquiring lock
        cur = get_writeback_sync_status(db)
        if not force and not cur["stale"] and cur["lastSyncedAt"]:
            return {**cur, "cached": True}

        try:
            tasks, dir_count = await fetch_all_writeback_tasks(client)
        except (GuanError, Exception) as e:
            err_msg = getattr(e, "message", None) or str(e)[:240]
            # Preserve existing cached rows and lastSyncedAt; record error softly
            prev = db.get_meta(WRITEBACK_META_KEY)
            prev = dict(prev) if isinstance(prev, dict) else {}
            prev["error"] = f"同步数据回写目录失败：{err_msg}"
            db.set_meta(WRITEBACK_META_KEY, prev)
            return {**get_writeback_sync_status(db), "cached": True}

        stamp = now()
        type_counts: dict[str, int] = {}
        rows_to_insert: list[tuple[Any, ...]] = []
        for t in tasks:
            wtype = t["writebackType"]
            type_counts[wtype] = type_counts.get(wtype, 0) + 1
            rows_to_insert.append(
                (
                    t["drbId"],
                    t["name"],
                    t["dsId"],
                    wtype,
                    t["rawType"],
                    t["status"],
                    t["dirPath"],
                    t["ownerUid"],
                    t["utime"],
                    stamp,
                )
            )

        with db.conn() as c:
            c.execute("DELETE FROM perf_writeback_tasks")
            if rows_to_insert:
                c.executemany(
                    """
                    INSERT INTO perf_writeback_tasks(
                        drb_id, name, ds_id, writeback_type, raw_type,
                        status, dir_path, owner_uid, utime, synced_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    rows_to_insert,
                )

        db.set_meta(
            WRITEBACK_META_KEY,
            {
                "lastSyncedAt": stamp,
                "taskCount": len(rows_to_insert),
                "dirCount": dir_count,
                "typeCounts": type_counts,
                "error": None,
            },
        )
        return {**get_writeback_sync_status(db), "cached": False}


def load_flow_writeback_map(
    db: Database,
    local_ds_map: dict[str, dict[str, Any]],
    *,
    max_tasks_per_flow: int | None = None,
) -> dict[str, dict[str, Any]]:
    """Aggregate cached writeback tasks by ETL `flow_id` via each flow's output dataset IDs (zero network calls)."""
    by_ds: dict[str, list[dict[str, Any]]] = {}
    for r in db.all(
        """
        SELECT drb_id, name, ds_id, writeback_type, raw_type, status, dir_path, utime
        FROM perf_writeback_tasks
        WHERE ds_id != ''
        ORDER BY name, drb_id
        """
    ):
        ds_id = str(r["ds_id"] or "").strip()
        if not ds_id:
            continue
        norm_type, label = classify_writeback_type(r["writeback_type"] or r["raw_type"])
        by_ds.setdefault(ds_id, []).append(
            {
                "drbId": r["drb_id"],
                "name": r["name"] or r["drb_id"],
                "dsId": ds_id,
                "writebackType": norm_type,
                "typeLabel": label,
                "status": r["status"] or "",
                "dirPath": r["dir_path"] or "",
                "utime": r["utime"],
            }
        )

    if not by_ds:
        return {}

    out: dict[str, dict[str, Any]] = {}
    for fid, info in local_ds_map.items():
        out_ids = info.get("outputDsIds") or []
        if not out_ids:
            continue
        seen_drb: set[str] = set()
        matched: list[dict[str, Any]] = []
        type_counts: dict[str, int] = {}
        for ds_id in out_ids:
            for task in by_ds.get(str(ds_id), ()):
                did = task["drbId"]
                if did in seen_drb:
                    continue
                seen_drb.add(did)
                matched.append(task)
                wt = task["writebackType"]
                type_counts[wt] = type_counts.get(wt, 0) + 1
        if matched:
            out[fid] = {
                "count": len(matched),
                "typeCounts": type_counts,
                "tasks": matched[:max_tasks_per_flow] if max_tasks_per_flow is not None else matched,
            }
    return out
