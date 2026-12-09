"""Guandata ETL owner collection (via /api/global-search) + DingTalk department resolution,
SQLite caching (24h TTL), and persistent manual calibration / disambiguation.
"""
from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime
from typing import Any

from .. import dingtalk as dingtalk_mod
from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .perf_online import parse_iso_dt

OWNER_SYNC_TTL_SEC = 86400  # 24 hours
GLOBAL_SEARCH_PAGE_SIZE = 100
GLOBAL_SEARCH_TIMEOUT = 45
MAX_GLOBAL_SEARCH_PAGES = 200  # up to 20,000 ETLs safety cap


def _is_fresh(iso_ts: str | None, ttl_sec: int = OWNER_SYNC_TTL_SEC) -> bool:
    dt = parse_iso_dt(iso_ts)
    if dt is None:
        return False
    age = (datetime.now(CST) - dt.astimezone(CST)).total_seconds()
    return 0 <= age <= ttl_sec


def owner_key_for(guan_uid: str | None, guan_name: str | None) -> str:
    uid = str(guan_uid or "").strip()
    if uid:
        return uid
    name = str(guan_name or "").strip()
    return f"name:{name}" if name else ""


def parse_custom_dept_paths(raw_path: str | None) -> list[dict[str, Any]]:
    """Parse one or more custom department paths separated by ';', '；', or newline."""
    text = str(raw_path or "").strip()
    if not text:
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for seg in re.split(r"[;；\n]+", text):
        seg = seg.strip()
        if not seg:
            continue
        parsed = dingtalk_mod.parse_dept_path(seg)
        key = parsed["deptPathName"] or parsed["deptName"]
        if key and key not in seen:
            seen.add(key)
            out.append(parsed)
    return out


async def fetch_all_guan_etl_owners(client: GuanClient) -> list[dict[str, str]]:
    """Paginate Guandata web `POST /api/global-search` for all visible ETLs and their owners."""
    rows: list[dict[str, str]] = []
    seen_flows: set[str] = set()
    offset = 0
    for _ in range(MAX_GLOBAL_SEARCH_PAGES):
        res = await client.json(
            "POST",
            "/api/global-search",
            {
                "keyword": "",
                "resourceType": "ETL",
                "limit": GLOBAL_SEARCH_PAGE_SIZE,
                "offset": offset,
            },
            timeout=GLOBAL_SEARCH_TIMEOUT,
        )
        if not isinstance(res, list):
            break
        group = next((g for g in res if isinstance(g, dict) and g.get("resourceType") == "ETL"), None)
        if not group:
            break
        data = group.get("data") or []
        total = int(group.get("total") or 0)
        if not isinstance(data, list) or not data:
            break
        for item in data:
            if not isinstance(item, dict):
                continue
            fid = str(item.get("resourceId") or "").strip()
            if not fid or fid in seen_flows:
                continue
            seen_flows.add(fid)
            owners = item.get("owners") or []
            primary = next((o for o in owners if isinstance(o, dict) and (o.get("name") or o.get("relId"))), None)
            guan_uid = str((primary or {}).get("relId") or "").strip()
            guan_name = str((primary or {}).get("name") or "").strip()
            if guan_uid or guan_name:
                rows.append({"flowId": fid, "guanUid": guan_uid, "guanName": guan_name})
        offset += len(data)
        if offset >= total:
            break
    return rows


def upsert_single_etl_owner(db: Database, flow_id: str, etl: dict[str, Any]) -> None:
    """Incrementally record an ETL's owner from `/api/etl/{flow_id}/edit` userInfo."""
    if not flow_id or not isinstance(etl, dict):
        return
    uinfo = etl.get("userInfo") if isinstance(etl.get("userInfo"), dict) else {}
    guan_uid = str(uinfo.get("uId") or etl.get("uId") or "").strip()
    guan_name = str(uinfo.get("name") or "").strip()
    if not guan_uid and not guan_name:
        return
    stamp = now()
    okey = owner_key_for(guan_uid, guan_name)
    norm = dingtalk_mod.normalize_owner_name(guan_name)
    with db.conn() as c:
        c.execute(
            """
            INSERT INTO perf_etl_owners(flow_id, guan_uid, guan_name, source, updated_at)
            VALUES (?, ?, ?, 'etl_edit', ?)
            ON CONFLICT(flow_id) DO UPDATE SET
                guan_uid = CASE WHEN excluded.guan_uid != '' THEN excluded.guan_uid ELSE perf_etl_owners.guan_uid END,
                guan_name = CASE WHEN excluded.guan_name != '' THEN excluded.guan_name ELSE perf_etl_owners.guan_name END,
                source = excluded.source,
                updated_at = excluded.updated_at
            """,
            (flow_id, guan_uid, guan_name, stamp),
        )
        if okey:
            c.execute(
                """
                INSERT OR IGNORE INTO perf_owner_directory(
                    owner_key, guan_uid, guan_name, normalized_name, match_status,
                    synced_at, updated_at
                ) VALUES (?, ?, ?, ?, 'pending', '', ?)
                """,
                (okey, guan_uid, guan_name, norm, stamp),
            )
            if guan_name:
                c.execute(
                    """
                    UPDATE perf_owner_directory
                    SET guan_name = ?, normalized_name = ?, updated_at = ?
                    WHERE owner_key = ? AND (guan_name = '' OR guan_name != ?)
                    """,
                    (guan_name, norm, stamp, okey, guan_name),
                )


def _format_owner_info(
    *,
    owner_key: str,
    guan_uid: str,
    guan_name: str,
    dir_row: dict[str, Any] | None,
) -> dict[str, Any]:
    """Assemble the canonical `PerfOwnerInfo` payload returned by rankings, detail, and run APIs."""
    row = dir_row or {}
    norm_name = str(row.get("normalized_name") or dingtalk_mod.normalize_owner_name(guan_name))
    manual = bool(row.get("manual_override"))
    match_status = "manual" if manual else str(row.get("match_status") or "pending")

    depts: list[dict[str, Any]] = []
    if manual and (row.get("manual_dept_path") or "").strip():
        depts = parse_custom_dept_paths(row.get("manual_dept_path"))
    else:
        try:
            parsed_depts = json.loads(row.get("depts_json") or "[]")
            if isinstance(parsed_depts, list):
                depts = [d for d in parsed_depts if isinstance(d, dict) and (d.get("deptPathName") or d.get("deptName"))]
        except ValueError:
            depts = []

    if manual and (row.get("manual_display_name") or "").strip():
        display_name = str(row["manual_display_name"]).strip()
    else:
        display_name = str(row.get("ding_name") or guan_name or norm_name or owner_key).strip()

    if manual and row.get("manual_title") is not None and str(row.get("manual_title") or "").strip():
        title = str(row["manual_title"]).strip()
    else:
        title = str(row.get("title") or "").strip()

    primary_dept = depts[0] if depts else {}
    candidates: list[dict[str, Any]] = []
    if match_status == "ambiguous":
        try:
            raw_cands = json.loads(row.get("candidates_json") or "[]")
            if isinstance(raw_cands, list):
                candidates = [c for c in raw_cands if isinstance(c, dict)]
        except ValueError:
            candidates = []

    info: dict[str, Any] = {
        "ownerKey": owner_key,
        "guanUid": guan_uid,
        "guanName": guan_name,
        "displayName": display_name,
        "normalizedName": norm_name,
        "matchStatus": match_status,
        "dingUserId": row.get("ding_user_id") or None,
        "title": title,
        "supervisorName": str(row.get("supervisor_name") or "").strip(),
        "depts": depts,
        "primaryDeptPath": str(primary_dept.get("deptPathName") or primary_dept.get("deptName") or ""),
        "primaryTopDept": str(primary_dept.get("topDept") or ""),
        "primaryLeafDept": str(primary_dept.get("leafDept") or primary_dept.get("deptName") or ""),
        "manualOverride": manual,
        "manualNote": str(row.get("manual_note") or ""),
    }
    if candidates:
        info["candidates"] = candidates
    return info


def load_flow_owner_map(db: Database) -> dict[str, dict[str, Any]]:
    """Build `flow_id -> PerfOwnerInfo` map purely from SQLite (zero network calls)."""
    dir_rows = {r["owner_key"]: r for r in db.all("SELECT * FROM perf_owner_directory")}
    by_name_dir: dict[str, dict[str, Any]] = {}
    for r in dir_rows.values():
        gn = str(r.get("guan_name") or "").strip()
        if gn and gn not in by_name_dir:
            by_name_dir[gn] = r

    out: dict[str, dict[str, Any]] = {}
    for r in db.all("SELECT flow_id, guan_uid, guan_name FROM perf_etl_owners"):
        fid = str(r["flow_id"] or "").strip()
        if not fid:
            continue
        guan_uid = str(r["guan_uid"] or "").strip()
        guan_name = str(r["guan_name"] or "").strip()
        okey = owner_key_for(guan_uid, guan_name)
        if not okey:
            continue
        drow = dir_rows.get(okey) or by_name_dir.get(guan_name)
        out[fid] = _format_owner_info(
            owner_key=drow["owner_key"] if drow else okey,
            guan_uid=guan_uid or (drow.get("guan_uid") if drow else ""),
            guan_name=guan_name or (drow.get("guan_name") if drow else ""),
            dir_row=drow,
        )
    return out


def get_flow_owner(db: Database, flow_id: str) -> dict[str, Any] | None:
    """Resolve one ETL's `PerfOwnerInfo` directly from SQLite."""
    fid = str(flow_id or "").strip()
    if not fid:
        return None
    row = db.one("SELECT flow_id, guan_uid, guan_name FROM perf_etl_owners WHERE flow_id = ?", (fid,))
    if not row:
        # Fallback: extract owner if already cached in perf_etl_catalog.etl_json
        cat = db.one("SELECT etl_json FROM perf_etl_catalog WHERE flow_id = ?", (fid,))
        if cat and cat.get("etl_json"):
            try:
                etl = json.loads(cat["etl_json"])
                upsert_single_etl_owner(db, fid, etl)
                row = db.one("SELECT flow_id, guan_uid, guan_name FROM perf_etl_owners WHERE flow_id = ?", (fid,))
            except ValueError:
                row = None
    if not row:
        return None
    guan_uid = str(row["guan_uid"] or "").strip()
    guan_name = str(row["guan_name"] or "").strip()
    okey = owner_key_for(guan_uid, guan_name)
    if not okey:
        return None
    drow = db.one("SELECT * FROM perf_owner_directory WHERE owner_key = ?", (okey,))
    if not drow and guan_name:
        drow = db.one("SELECT * FROM perf_owner_directory WHERE guan_name = ? LIMIT 1", (guan_name,))
    return _format_owner_info(
        owner_key=drow["owner_key"] if drow else okey,
        guan_uid=guan_uid or (drow.get("guan_uid") if drow else ""),
        guan_name=guan_name or (drow.get("guan_name") if drow else ""),
        dir_row=drow,
    )


def list_owner_directory(db: Database) -> dict[str, Any]:
    """Return all known ETL owners with ETL counts and available department suggestions for calibration UI."""
    etl_counts: dict[str, int] = {}
    for r in db.all("SELECT guan_uid, guan_name, COUNT(*) AS cnt FROM perf_etl_owners GROUP BY guan_uid, guan_name"):
        okey = owner_key_for(r["guan_uid"], r["guan_name"])
        if okey:
            etl_counts[okey] = etl_counts.get(okey, 0) + int(r["cnt"] or 0)

    items: list[dict[str, Any]] = []
    dept_suggestions: set[str] = set()
    for r in db.all("SELECT * FROM perf_owner_directory ORDER BY guan_name ASC"):
        info = _format_owner_info(
            owner_key=r["owner_key"],
            guan_uid=r["guan_uid"] or "",
            guan_name=r["guan_name"] or "",
            dir_row=r,
        )
        for d in info["depts"]:
            if d.get("deptPathName"):
                dept_suggestions.add(d["deptPathName"])
        items.append(
            {
                **info,
                "etlCount": etl_counts.get(r["owner_key"], 0),
                "syncedAt": r.get("synced_at") or None,
                "updatedAt": r.get("updated_at") or None,
            }
        )

    # Sort attention-needed first (ambiguous -> unmatched -> dws_unavailable -> pending -> manual -> matched), then ETL count desc
    priority = {
        "ambiguous": 0,
        "unmatched": 1,
        "dws_unavailable": 2,
        "pending": 3,
        "manual": 4,
        "normalized_matched": 5,
        "matched": 6,
    }
    items.sort(key=lambda x: (priority.get(x["matchStatus"], 9), -int(x["etlCount"]), x["displayName"]))

    counts = {
        "total": len(items),
        "matched": sum(1 for x in items if x["matchStatus"] in ("matched", "normalized_matched")),
        "manual": sum(1 for x in items if x["matchStatus"] == "manual"),
        "ambiguous": sum(1 for x in items if x["matchStatus"] == "ambiguous"),
        "unmatched": sum(1 for x in items if x["matchStatus"] == "unmatched"),
        "pending": sum(1 for x in items if x["matchStatus"] in ("pending", "dws_unavailable")),
    }
    return {
        "items": items,
        "counts": counts,
        "deptSuggestions": sorted(dept_suggestions),
    }


async def search_dingtalk_candidates(query: str, *, dws_provider=dingtalk_mod) -> list[dict[str, Any]]:
    """Search active DingTalk users and enrich them with full department paths and job titles."""
    q = str(query or "").strip()
    if not q:
        return []
    users = await dws_provider.search_users(q)
    if not users:
        return []
    ids = [u["dingUserId"] for u in users[:15] if u.get("dingUserId")]
    details = await dws_provider.get_users_detail(ids)
    out: list[dict[str, Any]] = []
    for u in users[:15]:
        uid = u["dingUserId"]
        det = details.get(uid) or {
            "dingUserId": uid,
            "dingName": u.get("name") or "",
            "title": u.get("title") or "",
            "supervisorName": "",
            "depts": [],
        }
        out.append(det)
    return out


async def update_owner_mapping(
    db: Database,
    owner_key: str,
    *,
    mode: str,
    ding_user_id: str | None = None,
    display_name: str | None = None,
    dept_path: str | None = None,
    title: str | None = None,
    manual_note: str = "",
    dws_provider=dingtalk_mod,
) -> dict[str, Any]:
    """Apply or reset a manual calibration for one Guandata owner key."""
    okey = str(owner_key or "").strip()
    row = db.one("SELECT * FROM perf_owner_directory WHERE owner_key = ?", (okey,))
    if not row:
        raise ValueError(f"未找到责任人记录：{okey}")

    stamp = now()
    note = str(manual_note or "").strip()[:300]

    if mode == "dingtalk":
        uid = str(ding_user_id or "").strip()
        if not uid:
            raise ValueError("绑定钉钉人员时必须提供 dingUserId")
        # Try live detail fetch first; fall back to cached candidate if dws is temporarily unreachable
        det: dict[str, Any] | None = None
        try:
            fetched = await dws_provider.get_users_detail([uid])
            det = fetched.get(uid)
        except Exception:
            det = None
        if det is None:
            try:
                for cand in json.loads(row.get("candidates_json") or "[]"):
                    if isinstance(cand, dict) and str(cand.get("dingUserId") or "") == uid:
                        det = cand
                        break
            except ValueError:
                det = None
        if det is None:
            raise ValueError(f"未能从钉钉获取该员工（{uid}）的部门信息，请确认 dws 登录态有效")

        db.execute(
            """
            UPDATE perf_owner_directory
            SET match_status = 'manual',
                ding_user_id = ?,
                ding_name = ?,
                title = ?,
                supervisor_name = ?,
                depts_json = ?,
                manual_override = 1,
                manual_display_name = NULL,
                manual_dept_path = NULL,
                manual_title = NULL,
                manual_note = ?,
                synced_at = ?,
                updated_at = ?
            WHERE owner_key = ?
            """,
            (
                uid,
                det.get("dingName") or row.get("guan_name") or "",
                det.get("title") or "",
                det.get("supervisorName") or "",
                json.dumps(det.get("depts") or [], ensure_ascii=False),
                note,
                stamp,
                stamp,
                okey,
            ),
        )
    elif mode == "custom":
        clean_name = str(display_name or "").strip() or str(row.get("guan_name") or "")
        clean_dept = str(dept_path or "").strip()
        clean_title = str(title or "").strip()
        parsed_depts = parse_custom_dept_paths(clean_dept)
        db.execute(
            """
            UPDATE perf_owner_directory
            SET match_status = 'manual',
                ding_user_id = NULL,
                ding_name = NULL,
                title = ?,
                supervisor_name = '',
                depts_json = ?,
                manual_override = 1,
                manual_display_name = ?,
                manual_dept_path = ?,
                manual_title = ?,
                manual_note = ?,
                updated_at = ?
            WHERE owner_key = ?
            """,
            (
                clean_title,
                json.dumps(parsed_depts, ensure_ascii=False),
                clean_name,
                clean_dept,
                clean_title,
                note,
                stamp,
                okey,
            ),
        )
    elif mode == "reset":
        guan_name = str(row.get("guan_name") or "").strip()
        norm_name = dingtalk_mod.normalize_owner_name(guan_name)
        new_status = "pending"
        ding_uid = None
        ding_name = None
        new_title = ""
        sup_name = ""
        depts_list: list[dict[str, Any]] = []
        cands_list: list[dict[str, Any]] = []
        synced_ts = ""

        # Best-effort immediate re-resolution via DingTalk if dws is available
        try:
            st = await dws_provider.auth_status()
            if st.get("authenticated") and norm_name:
                resolved = await dws_provider.resolve_owner_names([norm_name], concurrency=1)
                res = resolved.get(norm_name) or {}
                rk = res.get("status")
                if rk == "matched" and isinstance(res.get("detail"), dict):
                    det = res["detail"]
                    new_status = "matched" if guan_name == norm_name else "normalized_matched"
                    ding_uid = det.get("dingUserId")
                    ding_name = det.get("dingName")
                    new_title = det.get("title") or ""
                    sup_name = det.get("supervisorName") or ""
                    depts_list = det.get("depts") or []
                    synced_ts = stamp
                elif rk == "ambiguous":
                    new_status = "ambiguous"
                    cands_list = res.get("candidates") or []
                    synced_ts = stamp
                elif rk == "unmatched":
                    new_status = "unmatched"
                    synced_ts = stamp
                else:
                    new_status = "dws_unavailable"
            elif norm_name:
                new_status = "dws_unavailable"
        except Exception:
            new_status = "dws_unavailable"

        db.execute(
            """
            UPDATE perf_owner_directory
            SET normalized_name = ?,
                match_status = ?,
                ding_user_id = ?,
                ding_name = ?,
                title = ?,
                supervisor_name = ?,
                depts_json = ?,
                candidates_json = ?,
                manual_override = 0,
                manual_display_name = NULL,
                manual_dept_path = NULL,
                manual_title = NULL,
                manual_note = '',
                synced_at = ?,
                updated_at = ?
            WHERE owner_key = ?
            """,
            (
                norm_name,
                new_status,
                ding_uid,
                ding_name,
                new_title,
                sup_name,
                json.dumps(depts_list, ensure_ascii=False),
                json.dumps(cands_list, ensure_ascii=False),
                synced_ts,
                stamp,
                okey,
            ),
        )
    else:
        raise ValueError(f"不支持的校准模式：{mode}")

    updated = db.one("SELECT * FROM perf_owner_directory WHERE owner_key = ?", (okey,))
    assert updated is not None
    return _format_owner_info(
        owner_key=updated["owner_key"],
        guan_uid=updated["guan_uid"] or "",
        guan_name=updated["guan_name"] or "",
        dir_row=updated,
    )


class PerfOwnerSyncJob:
    """Background sync job pulling Guandata ETL owners (/api/global-search) and DingTalk departments (dws CLI)."""

    def __init__(
        self,
        client: GuanClient,
        db: Database,
        *,
        dws_provider=dingtalk_mod,
        auto_sync_enabled: bool = True,
    ):
        self.client = client
        self.db = db
        self.dws_provider = dws_provider
        self.auto_sync_enabled = auto_sync_enabled
        self.task: asyncio.Task | None = None
        self._auto_attempted: bool = False
        self.stage: str = "idle"
        self.error: str | None = None
        self.dws_available: bool | None = None
        self.dws_error: str | None = None
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.last_status: str | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def _db_counts(self) -> dict[str, int]:
        etl_cnt = int((self.db.one("SELECT COUNT(*) n FROM perf_etl_owners") or {}).get("n") or 0)
        rows = self.db.all("SELECT match_status, manual_override FROM perf_owner_directory")
        matched = 0
        ambiguous = 0
        unmatched = 0
        manual = 0
        pending = 0
        for r in rows:
            if r["manual_override"]:
                manual += 1
            elif r["match_status"] in ("matched", "normalized_matched"):
                matched += 1
            elif r["match_status"] == "ambiguous":
                ambiguous += 1
            elif r["match_status"] == "unmatched":
                unmatched += 1
            else:
                pending += 1
        return {
            "etlCount": etl_cnt,
            "ownerCount": len(rows),
            "matchedCount": matched,
            "manualCount": manual,
            "ambiguousCount": ambiguous,
            "unmatchedCount": unmatched,
            "pendingCount": pending,
        }

    def status(self) -> dict[str, Any]:
        last_synced = self.db.get_meta("perf_owners_synced_at")
        saved_dws_err = self.db.get_meta("perf_owners_dws_error")
        dws_err = self.dws_error if self.dws_available is not None else saved_dws_err
        dws_avail = self.dws_available if self.dws_available is not None else (saved_dws_err is None if last_synced else None)
        return {
            "running": self.running,
            "stage": self.stage,
            "error": self.error,
            "dwsAvailable": dws_avail,
            "dwsError": dws_err,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "lastStatus": self.last_status,
            "lastSyncedAt": last_synced,
            "stale": not _is_fresh(last_synced, OWNER_SYNC_TTL_SEC) if last_synced else True,
            **self._db_counts(),
        }

    def maybe_start_auto_sync(self) -> bool:
        """Start a non-blocking initial sync once when the local owner cache is empty."""
        if not self.auto_sync_enabled or self.running or self._auto_attempted:
            return False
        cnt = int((self.db.one("SELECT COUNT(*) n FROM perf_etl_owners") or {}).get("n") or 0)
        if cnt > 0:
            self._auto_attempted = True
            return False
        self._auto_attempted = True
        self.start(force_dingtalk=False)
        return True

    def start(self, *, force_dingtalk: bool = True) -> dict[str, Any]:
        if not self.running:
            self._auto_attempted = True
            self.stage = "guandata"
            self.error = None
            self.started_at = now()
            self.finished_at = None
            self.last_status = None
            self.task = asyncio.create_task(self.run(force_dingtalk=bool(force_dingtalk)))
        return self.status()

    async def stop(self):
        if self.task and not self.task.done():
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass

    async def run(self, *, force_dingtalk: bool = True):
        try:
            # 1. Fetch all Guandata ETL owners via /api/global-search
            self.stage = "guandata"
            guan_error: str | None = None
            guan_rows: list[dict[str, str]] = []
            try:
                guan_rows = await fetch_all_guan_etl_owners(self.client)
            except GuanError as e:
                guan_error = f"拉取观远 ETL 责任人失败：{e.message}"
            except Exception as e:
                guan_error = f"拉取观远 ETL 责任人失败：{str(e)[:200]}"

            stamp = now()
            if guan_rows:
                unique_owners: dict[str, tuple[str, str, str]] = {}
                with self.db.conn() as c:
                    for item in guan_rows:
                        fid = item["flowId"]
                        guid = item["guanUid"]
                        gname = item["guanName"]
                        c.execute(
                            """
                            INSERT INTO perf_etl_owners(flow_id, guan_uid, guan_name, source, updated_at)
                            VALUES (?, ?, ?, 'global_search', ?)
                            ON CONFLICT(flow_id) DO UPDATE SET
                                guan_uid = excluded.guan_uid,
                                guan_name = excluded.guan_name,
                                source = excluded.source,
                                updated_at = excluded.updated_at
                            """,
                            (fid, guid, gname, stamp),
                        )
                        okey = owner_key_for(guid, gname)
                        if okey:
                            unique_owners[okey] = (guid, gname, dingtalk_mod.normalize_owner_name(gname))
                    for okey, (guid, gname, norm) in unique_owners.items():
                        c.execute(
                            """
                            INSERT OR IGNORE INTO perf_owner_directory(
                                owner_key, guan_uid, guan_name, normalized_name, match_status,
                                synced_at, updated_at
                            ) VALUES (?, ?, ?, ?, 'pending', '', ?)
                            """,
                            (okey, guid, gname, norm, stamp),
                        )
                        c.execute(
                            """
                            UPDATE perf_owner_directory
                            SET guan_uid = CASE WHEN ? != '' THEN ? ELSE guan_uid END,
                                guan_name = CASE WHEN ? != '' THEN ? ELSE guan_name END,
                                normalized_name = CASE WHEN ? != '' THEN ? ELSE normalized_name END,
                                updated_at = ?
                            WHERE owner_key = ?
                            """,
                            (guid, guid, gname, gname, norm, norm, stamp, okey),
                        )

            # 2. Resolve unique owners via local DingTalk dws CLI (graceful degradation if unavailable)
            self.stage = "dingtalk"
            dws_st = await self.dws_provider.auth_status()
            if not dws_st.get("authenticated"):
                self.dws_available = False
                self.dws_error = str(dws_st.get("error") or "本机 dws 未登录或已过期，仅展示观远责任人")
                self.db.set_meta("perf_owners_dws_error", self.dws_error)
                with self.db.conn() as c:
                    c.execute(
                        """
                        UPDATE perf_owner_directory
                        SET match_status = 'dws_unavailable', updated_at = ?
                        WHERE manual_override = 0 AND match_status = 'pending'
                        """,
                        (stamp,),
                    )
                if guan_error and not guan_rows:
                    self.error = guan_error
                    self.last_status = "error"
                else:
                    self.db.set_meta("perf_owners_synced_at", stamp)
                    self.last_status = "ok"
                return

            self.dws_available = True
            self.dws_error = None
            self.db.set_meta("perf_owners_dws_error", None)

            all_dir = self.db.all("SELECT * FROM perf_owner_directory")
            auto_targets: list[dict[str, Any]] = []
            manual_ding_targets: list[dict[str, Any]] = []
            for r in all_dir:
                if r["manual_override"]:
                    # Refresh live DingTalk depts for manually bound DingTalk users (never touch custom text overrides)
                    if r.get("ding_user_id") and not (r.get("manual_dept_path") or "").strip():
                        if force_dingtalk or not _is_fresh(r.get("synced_at"), OWNER_SYNC_TTL_SEC):
                            manual_ding_targets.append(r)
                    continue
                needs = (
                    force_dingtalk
                    or r.get("match_status") in ("pending", "dws_unavailable")
                    or not _is_fresh(r.get("synced_at"), OWNER_SYNC_TTL_SEC)
                )
                if needs and (r.get("normalized_name") or r.get("guan_name")):
                    auto_targets.append(r)

            norm_names = list(
                dict.fromkeys(
                    str(r.get("normalized_name") or dingtalk_mod.normalize_owner_name(r.get("guan_name"))).strip()
                    for r in auto_targets
                    if str(r.get("normalized_name") or r.get("guan_name") or "").strip()
                )
            )
            resolved_map = (
                await self.dws_provider.resolve_owner_names(norm_names, concurrency=6)
                if norm_names
                else {}
            )

            manual_details: dict[str, dict[str, Any]] = {}
            if manual_ding_targets:
                m_ids = [str(r["ding_user_id"]) for r in manual_ding_targets if r.get("ding_user_id")]
                try:
                    manual_details = await self.dws_provider.get_users_detail(m_ids)
                except Exception:
                    manual_details = {}

            sync_stamp = now()
            with self.db.conn() as c:
                for r in auto_targets:
                    okey = r["owner_key"]
                    gname = str(r.get("guan_name") or "").strip()
                    nname = str(r.get("normalized_name") or dingtalk_mod.normalize_owner_name(gname)).strip()
                    res = resolved_map.get(nname)
                    if not res:
                        continue
                    rk = res.get("status")
                    if rk == "matched" and isinstance(res.get("detail"), dict):
                        det = res["detail"]
                        mstatus = "matched" if gname == nname else "normalized_matched"
                        c.execute(
                            """
                            UPDATE perf_owner_directory
                            SET match_status = ?, ding_user_id = ?, ding_name = ?, title = ?,
                                supervisor_name = ?, depts_json = ?, candidates_json = '[]',
                                synced_at = ?, updated_at = ?
                            WHERE owner_key = ? AND manual_override = 0
                            """,
                            (
                                mstatus,
                                det.get("dingUserId"),
                                det.get("dingName"),
                                det.get("title") or "",
                                det.get("supervisorName") or "",
                                json.dumps(det.get("depts") or [], ensure_ascii=False),
                                sync_stamp,
                                sync_stamp,
                                okey,
                            ),
                        )
                    elif rk == "ambiguous":
                        c.execute(
                            """
                            UPDATE perf_owner_directory
                            SET match_status = 'ambiguous', ding_user_id = NULL, ding_name = NULL,
                                title = '', supervisor_name = '', depts_json = '[]',
                                candidates_json = ?, synced_at = ?, updated_at = ?
                            WHERE owner_key = ? AND manual_override = 0
                            """,
                            (
                                json.dumps(res.get("candidates") or [], ensure_ascii=False),
                                sync_stamp,
                                sync_stamp,
                                okey,
                            ),
                        )
                    elif rk == "unmatched":
                        c.execute(
                            """
                            UPDATE perf_owner_directory
                            SET match_status = 'unmatched', ding_user_id = NULL, ding_name = NULL,
                                title = '', supervisor_name = '', depts_json = '[]',
                                candidates_json = '[]', synced_at = ?, updated_at = ?
                            WHERE owner_key = ? AND manual_override = 0
                            """,
                            (sync_stamp, sync_stamp, okey),
                        )
                    else:
                        # Transient per-user error: preserve existing resolved data if any
                        if r.get("match_status") in ("pending", "dws_unavailable"):
                            c.execute(
                                "UPDATE perf_owner_directory SET match_status = 'dws_unavailable', updated_at = ? WHERE owner_key = ?",
                                (sync_stamp, okey),
                            )

                for r in manual_ding_targets:
                    uid = str(r.get("ding_user_id") or "")
                    det = manual_details.get(uid)
                    if not det:
                        continue
                    c.execute(
                        """
                        UPDATE perf_owner_directory
                        SET ding_name = ?, title = ?, supervisor_name = ?, depts_json = ?,
                            synced_at = ?, updated_at = ?
                        WHERE owner_key = ? AND manual_override = 1
                        """,
                        (
                            det.get("dingName") or r.get("ding_name") or "",
                            det.get("title") or "",
                            det.get("supervisorName") or "",
                            json.dumps(det.get("depts") or [], ensure_ascii=False),
                            sync_stamp,
                            sync_stamp,
                            r["owner_key"],
                        ),
                    )

            if guan_error and not guan_rows:
                self.error = guan_error
                self.last_status = "error"
            else:
                self.db.set_meta("perf_owners_synced_at", sync_stamp)
                self.error = guan_error  # surface warning if Guandata failed while DingTalk refreshed existing
                self.last_status = "ok"
        except asyncio.CancelledError:
            self.error = "责任人/部门同步已取消"
            self.last_status = "error"
            raise
        except Exception as e:
            self.error = getattr(e, "message", None) or str(e)[:300]
            self.last_status = "error"
        finally:
            self.stage = "done"
            self.finished_at = now()
