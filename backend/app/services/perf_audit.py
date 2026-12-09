"""On-demand Guandata audit log lookup for single-ETL recent modifications.

Queries `POST /api/audit/list` (`saveEtl` / `saveEtlDraft` / `editEtl`) with SQLite
caching (1h TTL + automatic invalidation when ETL `utime` changes) and enriches each
modifier with DingTalk department info from `perf_owner_directory`.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any

from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .perf_online import parse_iso_dt
from .perf_owners import _format_owner_info, owner_key_for

AUDIT_CACHE_TTL_SEC = 3600  # 1 hour
RETENTION_CACHE_TTL_SEC = 86400  # 24 hours
RETENTION_META_KEY = "perf_audit_retention_meta"
DEFAULT_RETENTION_DAYS = 60
AUDIT_TIMEOUT_SEC = 25
RECENT_RECORDS_LIMIT = 10

ETL_MODIFY_DESCRIPTIONS = ["saveEtl", "saveEtlDraft", "editEtl"]
DESCRIPTION_LABELS: dict[str, str] = {
    "saveEtl": "保存 ETL",
    "saveEtlDraft": "保存草稿",
    "editEtl": "编辑 ETL",
    "保存ETL": "保存 ETL",
    "保存ETL草稿": "保存草稿",
    "编辑ETL": "编辑 ETL",
}
CLIENT_SOURCE_LABELS: dict[str, str] = {
    "TRADITIONAL": "Web 端",
    "OPEN_API": "OpenAPI",
    "MOBILE": "移动端",
}


def _is_fresh(iso_ts: str | None, ttl_sec: int) -> bool:
    dt = parse_iso_dt(iso_ts)
    if dt is None:
        return False
    age = (datetime.now(CST) - dt.astimezone(CST)).total_seconds()
    return 0 <= age <= ttl_sec


def _parse_json_cell(value: Any) -> Any:
    if isinstance(value, str):
        s = value.lstrip()
        if s.startswith("{"):
            try:
                parsed = json.loads(s)
                if isinstance(parsed, dict):
                    return parsed
            except ValueError:
                return value
    return value


def _extract_user_identity(row: dict[str, Any]) -> tuple[str, str]:
    raw_uid = _parse_json_cell(row.get("userId"))
    uid = ""
    name = ""
    if isinstance(raw_uid, dict):
        uid = str(
            raw_uid.get("key")
            or raw_uid.get("id")
            or raw_uid.get("uId")
            or raw_uid.get("userId")
            or ""
        ).strip()
        name = str(
            raw_uid.get("value")
            or raw_uid.get("name")
            or raw_uid.get("userName")
            or ""
        ).strip()
    elif raw_uid is not None:
        uid = str(raw_uid).strip()
    if not name:
        name = str(row.get("userName") or row.get("operator") or "").strip()
    return uid, name


def _format_event_time(raw_time: Any) -> str:
    if raw_time is None:
        return ""
    if isinstance(raw_time, (int, float)):
        # Millisecond or second epoch timestamp
        ts = float(raw_time)
        if ts > 1e12:
            ts /= 1000.0
        try:
            return datetime.fromtimestamp(ts, tz=CST).isoformat(timespec="seconds")
        except (OSError, ValueError):
            return str(raw_time)
    text = str(raw_time).strip()
    dt = parse_iso_dt(text)
    if dt is not None:
        return dt.astimezone(CST).isoformat(timespec="seconds")
    return text


def _load_owner_dir_lookup(db: Database) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    by_key: dict[str, dict[str, Any]] = {}
    by_name: dict[str, dict[str, Any]] = {}
    for r in db.all("SELECT * FROM perf_owner_directory"):
        okey = str(r.get("owner_key") or "").strip()
        if okey:
            by_key[okey] = r
        gname = str(r.get("guan_name") or "").strip()
        if gname and gname not in by_name:
            by_name[gname] = r
    return by_key, by_name


def _enrich_records_with_owner_dir(
    db: Database,
    records: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Attach live DingTalk department/display name from `perf_owner_directory` (zero network calls)."""
    by_key, by_name = _load_owner_dir_lookup(db)
    enriched: list[dict[str, Any]] = []
    for rec in records:
        uid = str(rec.get("userId") or "").strip()
        uname = str(rec.get("userName") or "").strip()
        okey = owner_key_for(uid, uname)
        drow = (by_key.get(okey) if okey else None) or (by_name.get(uname) if uname else None)
        if drow or okey:
            info = _format_owner_info(
                owner_key=drow["owner_key"] if drow else okey,
                guan_uid=uid or (drow.get("guan_uid") if drow else ""),
                guan_name=uname or (drow.get("guan_name") if drow else ""),
                dir_row=drow,
            )
            enriched.append(
                {
                    **rec,
                    "displayName": info["displayName"],
                    "primaryDeptPath": info["primaryDeptPath"],
                    "primaryLeafDept": info["primaryLeafDept"],
                    "title": info["title"],
                    "matchStatus": info["matchStatus"],
                    "ownerKey": info["ownerKey"],
                }
            )
        else:
            enriched.append(
                {
                    **rec,
                    "displayName": uname or uid or "未知用户",
                    "primaryDeptPath": "",
                    "primaryLeafDept": "",
                    "title": "",
                    "matchStatus": "pending",
                    "ownerKey": "",
                }
            )
    return enriched


async def get_audit_retention_days(client: GuanClient, db: Database) -> int:
    """Return Guandata audit log retention window in days (cached 24h, fallback 60)."""
    meta = db.get_meta(RETENTION_META_KEY)
    if isinstance(meta, dict) and _is_fresh(meta.get("fetchedAt"), RETENTION_CACHE_TTL_SEC):
        days = meta.get("days")
        if isinstance(days, int) and days >= 1:
            return days
    try:
        res = await client.json("GET", "/api/audit/retention-days", timeout=15)
        days = res.get("response") if isinstance(res, dict) else None
        if type(days) is int and days >= 1:
            db.set_meta(RETENTION_META_KEY, {"days": days, "fetchedAt": now()})
            return days
    except (GuanError, Exception):
        pass
    if isinstance(meta, dict) and isinstance(meta.get("days"), int) and meta["days"] >= 1:
        return meta["days"]
    return DEFAULT_RETENTION_DAYS


def _parse_audit_rows(page: dict[str, Any]) -> tuple[list[dict[str, Any]], int]:
    """Convert Guandata `/api/audit/list` columnar response into compact modification records."""
    if not isinstance(page, dict):
        return [], 0
    if page.get("result") == "error" or (page.get("status") == "error"):
        raise GuanError(
            str(page.get("code") or "AUDIT_ERROR"),
            str(page.get("message") or page.get("errMsg") or "观远审计日志接口返回错误"),
        )
    columns = page.get("columns")
    data = page.get("data")
    total_count = int(page.get("count") or 0)
    if not isinstance(columns, list) or not isinstance(data, list):
        return [], total_count

    records: list[dict[str, Any]] = []
    for values in data:
        if not isinstance(values, list) or len(values) != len(columns):
            continue
        row = dict(zip(columns, values))
        uid, uname = _extract_user_identity(row)
        action = str(row.get("description") or "").strip()
        raw_src = str(row.get("clientSource") or "").strip()
        records.append(
            {
                "eventTime": _format_event_time(row.get("eventTime")),
                "action": action,
                "actionLabel": DESCRIPTION_LABELS.get(action, action or "修改 ETL"),
                "userId": uid,
                "userName": uname,
                "clientSource": CLIENT_SOURCE_LABELS.get(raw_src.upper(), raw_src),
            }
        )
        if len(records) >= RECENT_RECORDS_LIMIT:
            break
    return records, total_count


async def fetch_etl_audit_history(
    client: GuanClient,
    db: Database,
    flow_id: str,
    *,
    etl_utime: str = "",
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Fetch recent ETL save/edit audit logs (<=10) with 1h SQLite cache + `etl_utime` invalidation."""
    fid = str(flow_id or "").strip()
    utime_str = str(etl_utime or "").strip()
    if not fid:
        return {
            "available": False,
            "flowId": "",
            "retentionDays": DEFAULT_RETENTION_DAYS,
            "totalCount": 0,
            "latest": None,
            "records": [],
            "cached": False,
            "fetchedAt": None,
            "error": "缺少 flowId",
        }

    cached = db.one("SELECT * FROM perf_etl_audit_cache WHERE flow_id = ?", (fid,))
    if not force_refresh and cached:
        utime_match = (not utime_str) or (str(cached.get("etl_utime") or "") == utime_str)
        if utime_match and _is_fresh(cached.get("fetched_at"), AUDIT_CACHE_TTL_SEC):
            try:
                raw_records = json.loads(cached["records_json"] or "[]")
                if not isinstance(raw_records, list):
                    raw_records = []
            except ValueError:
                raw_records = []
            enriched = _enrich_records_with_owner_dir(db, raw_records)
            return {
                "available": True,
                "flowId": fid,
                "retentionDays": int(cached.get("retention_days") or DEFAULT_RETENTION_DAYS),
                "totalCount": int(cached.get("total_count") or len(enriched)),
                "latest": enriched[0] if enriched else None,
                "records": enriched,
                "cached": True,
                "fetchedAt": cached["fetched_at"],
                "error": None,
            }

    retention_days = await get_audit_retention_days(client, db)
    end_dt = datetime.now(CST).replace(microsecond=0)
    start_dt = end_dt.replace(hour=0, minute=0, second=0) - timedelta(days=retention_days)
    body = {
        "start": start_dt.strftime("%Y-%m-%d %H:%M:%S%z"),
        "end": end_dt.strftime("%Y-%m-%d %H:%M:%S%z"),
        "searchType": "objId",
        "searchValue": fid,
        "category": "userOperation",
        "orderBy": "eventTimeDesc",
        "filters": {"description": list(ETL_MODIFY_DESCRIPTIONS)},
        "limit": RECENT_RECORDS_LIMIT,
        "offset": 0,
    }

    try:
        page = await client.json("POST", "/api/audit/list", body, timeout=AUDIT_TIMEOUT_SEC)
        records, total_count = _parse_audit_rows(page)
    except (GuanError, Exception) as e:
        err_msg = getattr(e, "message", None) or str(e)[:240]
        if cached:
            try:
                raw_records = json.loads(cached["records_json"] or "[]")
                if not isinstance(raw_records, list):
                    raw_records = []
            except ValueError:
                raw_records = []
            enriched = _enrich_records_with_owner_dir(db, raw_records)
            return {
                "available": True,
                "flowId": fid,
                "retentionDays": int(cached.get("retention_days") or retention_days),
                "totalCount": int(cached.get("total_count") or len(enriched)),
                "latest": enriched[0] if enriched else None,
                "records": enriched,
                "cached": True,
                "fetchedAt": cached["fetched_at"],
                "error": None,
                "warning": f"刷新审计日志失败（{err_msg}），已展示上次缓存",
            }
        return {
            "available": False,
            "flowId": fid,
            "retentionDays": retention_days,
            "totalCount": 0,
            "latest": None,
            "records": [],
            "cached": False,
            "fetchedAt": None,
            "error": f"查询观远审计修改记录失败：{err_msg}",
        }

    stamp = now()
    latest_compact = records[0] if records else None
    db.execute(
        """
        INSERT OR REPLACE INTO perf_etl_audit_cache(
            flow_id, etl_utime, retention_days, total_count,
            latest_json, records_json, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            fid,
            utime_str,
            retention_days,
            total_count,
            json.dumps(latest_compact, ensure_ascii=False),
            json.dumps(records, ensure_ascii=False),
            stamp,
        ),
    )

    enriched = _enrich_records_with_owner_dir(db, records)
    return {
        "available": True,
        "flowId": fid,
        "retentionDays": retention_days,
        "totalCount": total_count,
        "latest": enriched[0] if enriched else None,
        "records": enriched,
        "cached": False,
        "fetchedAt": stamp,
        "error": None,
    }
