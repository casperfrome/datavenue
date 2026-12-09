"""Read-only DingTalk contact & department lookup via local `dws` CLI.

This module never initiates interactive login, never modifies DingTalk contacts,
and never exports or logs authentication tokens. When `dws` is not installed or
not authenticated, callers receive structured status dictionaries so the UI can
degrade gracefully.
"""
from __future__ import annotations

import asyncio
import json
import re
import shutil
from pathlib import Path
from typing import Any

from . import config

DEFAULT_TIMEOUT_SEC = 20
DETAIL_BATCH_SIZE = 50
_SUFFIX_RE = re.compile(r"(?:[Aa][Ii]|\d+)$")


class DingtalkError(Exception):
    def __init__(self, code: str, message: str, status: int = 502):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def resolve_dws_bin() -> str | None:
    """Resolve the local `dws` executable path from config, PATH, or ~/.local/bin."""
    configured = getattr(config, "DWS_BIN", None)
    if configured:
        cand = Path(str(configured)).expanduser()
        if cand.is_file():
            return str(cand)
        found = shutil.which(str(configured))
        if found:
            return found
    found = shutil.which("dws")
    if found:
        return found
    fallback = Path.home() / ".local" / "bin" / "dws"
    if fallback.is_file():
        return str(fallback)
    return None


def normalize_owner_name(name: str | None) -> str:
    """Strip common Guandata account suffixes (trailing digits or AI/Ai) for DingTalk matching."""
    raw = str(name or "").strip()
    if not raw:
        return ""
    cleaned = _SUFFIX_RE.sub("", raw).strip()
    return cleaned if cleaned else raw


def parse_dept_path(dept_path: str | None, dept_name: str | None = None, dept_id: int | None = None) -> dict[str, Any]:
    """Normalize a DingTalk or user-entered department path into top/leaf/full components."""
    raw_path = str(dept_path or "").strip()
    # Normalize slashes / arrows into canonical '-' separator when user enters custom path
    parts = [p.strip() for p in re.split(r"[-/／>→]+", raw_path) if p.strip()]
    clean_name = str(dept_name or "").strip()
    if not parts and clean_name:
        parts = [clean_name]
    full_path = "-".join(parts)
    top_dept = parts[0] if parts else ""
    leaf_dept = clean_name or (parts[-1] if parts else "")
    return {
        "deptId": dept_id,
        "deptName": leaf_dept,
        "deptPathName": full_path or leaf_dept,
        "topDept": top_dept or leaf_dept,
        "leafDept": leaf_dept,
    }


async def _run_dws_json(args: list[str], *, timeout: int = DEFAULT_TIMEOUT_SEC) -> dict[str, Any]:
    dws_bin = resolve_dws_bin()
    if not dws_bin:
        raise DingtalkError("DWS_NOT_INSTALLED", "未检测到本机 dws CLI（请先安装并登录钉钉 dws）", 503)
    cmd = [dws_bin, *args, "--format", "json"]
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except OSError as e:
        raise DingtalkError("DWS_EXEC_ERROR", f"无法启动 dws：{e.strerror or type(e).__name__}", 503) from None
    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        try:
            proc.kill()
            await proc.wait()
        except Exception:
            pass
        raise DingtalkError("DWS_TIMEOUT", f"调用钉钉 dws 超时（>{timeout}s）", 504) from None

    text = stdout_b.decode("utf-8", errors="replace").strip()
    err_text = stderr_b.decode("utf-8", errors="replace").strip()
    try:
        payload = json.loads(text) if text else {}
    except ValueError:
        msg = (err_text or text or f"dws 退出码 {proc.returncode}")[:240]
        raise DingtalkError("DWS_INVALID_JSON", f"dws 返回非 JSON：{msg}", 502) from None

    if not isinstance(payload, dict):
        raise DingtalkError("DWS_INVALID_RESPONSE", "dws 返回格式异常", 502)

    if proc.returncode != 0 or payload.get("success") is False or payload.get("ok") is False:
        err = payload.get("error")
        if isinstance(err, dict):
            msg = str(err.get("message") or err.get("reason") or "dws 调用失败")
        elif isinstance(err, str):
            msg = err
        else:
            msg = str(payload.get("errorMsg") or payload.get("reason") or err_text or f"dws 执行失败（{proc.returncode}）")
        raise DingtalkError("DWS_COMMAND_FAILED", msg[:300], 502)
    return payload


async def auth_status() -> dict[str, Any]:
    """Read-only check of local dws CLI installation and OAuth authentication status."""
    dws_bin = resolve_dws_bin()
    if not dws_bin:
        return {
            "installed": False,
            "path": None,
            "authenticated": False,
            "tokenValid": False,
            "userName": None,
            "corpName": None,
            "expiresAt": None,
            "cliVersion": None,
            "error": "未找到本机 dws 命令",
        }
    try:
        data = await _run_dws_json(["auth", "status", "--readonly"], timeout=10)
    except DingtalkError as e:
        return {
            "installed": True,
            "path": dws_bin,
            "authenticated": False,
            "tokenValid": False,
            "userName": None,
            "corpName": None,
            "expiresAt": None,
            "cliVersion": None,
            "error": e.message,
        }

    authed = bool(data.get("authenticated")) and bool(data.get("token_valid", True))
    reason = data.get("reason")
    ver_info = data.get("version_check") if isinstance(data.get("version_check"), dict) else {}
    err_msg = None
    if not authed:
        err_msg = str(reason or "钉钉 dws 未登录或 Token 已过期，请在终端执行 dws auth login")
    return {
        "installed": True,
        "path": dws_bin,
        "authenticated": authed,
        "tokenValid": bool(data.get("token_valid")),
        "userName": data.get("user_name") or None,
        "corpName": data.get("corp_name") or None,
        "expiresAt": data.get("expires_at") or None,
        "cliVersion": ver_info.get("current") or None,
        "error": err_msg,
    }


async def test_connection() -> tuple[bool, str]:
    st = await auth_status()
    if not st["installed"]:
        return False, st["error"] or "未安装 dws CLI"
    if not st["authenticated"]:
        return False, st["error"] or "dws 未登录或登录已过期"
    who = st["userName"] or "当前账号"
    corp = f"（{st['corpName']}）" if st["corpName"] else ""
    return True, f"连接正常：已登录 {who}{corp}"


async def search_users(query: str) -> list[dict[str, Any]]:
    """Search active DingTalk directory users by keyword."""
    q = str(query or "").strip()
    if not q:
        return []
    data = await _run_dws_json(["contact", "user", "search", "--query", q], timeout=DEFAULT_TIMEOUT_SEC)
    rows = data.get("result") or []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict):
            continue
        uid = str(r.get("userId") or "").strip()
        if not uid or uid in seen:
            continue
        seen.add(uid)
        out.append(
            {
                "dingUserId": uid,
                "name": str(r.get("name") or "").strip(),
                "nick": str(r.get("nick") or "").strip(),
                "title": str(r.get("title") or "").strip(),
            }
        )
    return out


async def get_users_detail(user_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Batch-fetch full department paths, titles, and supervisors for DingTalk userIds (50/batch)."""
    clean_ids = list(dict.fromkeys(str(u or "").strip() for u in user_ids if str(u or "").strip()))
    if not clean_ids:
        return {}
    result: dict[str, dict[str, Any]] = {}
    for start in range(0, len(clean_ids), DETAIL_BATCH_SIZE):
        batch = clean_ids[start : start + DETAIL_BATCH_SIZE]
        data = await _run_dws_json(["contact", "user", "get", "--ids", ",".join(batch)], timeout=30)
        rows = data.get("result") or []
        for item in rows if isinstance(rows, list) else []:
            if not isinstance(item, dict):
                continue
            m = item.get("orgEmployeeModel")
            if not isinstance(m, dict):
                continue
            uid = str(m.get("orgUserId") or m.get("userId") or "").strip()
            if not uid:
                continue
            raw_depts = m.get("depts") or []
            depts: list[dict[str, Any]] = []
            seen_paths: set[str] = set()
            for d in raw_depts if isinstance(raw_depts, list) else []:
                if not isinstance(d, dict):
                    continue
                parsed = parse_dept_path(
                    d.get("deptPathName") or d.get("deptName"),
                    d.get("deptName"),
                    d.get("deptId") if isinstance(d.get("deptId"), int) else None,
                )
                key = parsed["deptPathName"] or parsed["deptName"]
                if key and key not in seen_paths:
                    seen_paths.add(key)
                    depts.append(parsed)
            title = str(m.get("orgTitle") or "").strip()
            if not title:
                # Fall back to first non-empty position title when orgTitle is absent
                for pos in m.get("positions") or []:
                    if isinstance(pos, dict) and str(pos.get("title") or "").strip():
                        title = str(pos["title"]).strip()
                        break
            result[uid] = {
                "dingUserId": uid,
                "dingName": str(m.get("orgUserName") or "").strip(),
                "title": title,
                "supervisorName": str(m.get("orgMasterDisplayName") or "").strip(),
                "depts": depts,
            }
    return result


async def resolve_owner_names(names: list[str], *, concurrency: int = 6) -> dict[str, dict[str, Any]]:
    """Resolve a set of normalized owner names against DingTalk directory with bounded concurrency.

    Returns a dict keyed by normalized_name:
    - status: 'matched' | 'ambiguous' | 'unmatched'
    - detail: user detail dict (when matched)
    - candidates: list of user detail dicts (when ambiguous, enriched with depts/title for UI disambiguation)
    """
    unique = list(dict.fromkeys(str(n or "").strip() for n in names if str(n or "").strip()))
    if not unique:
        return {}

    sem = asyncio.Semaphore(max(1, min(10, int(concurrency))))

    async def _search_one(q: str) -> tuple[str, list[dict[str, Any]], str | None]:
        async with sem:
            try:
                rows = await search_users(q)
                exact = [r for r in rows if r["name"] == q]
                return q, exact, None
            except DingtalkError as e:
                return q, [], e.message

    searched = await asyncio.gather(*(_search_one(q) for q in unique))

    detail_ids: list[str] = []
    prelim: dict[str, tuple[str, list[dict[str, Any]], str | None]] = {}
    for q, exact, err in searched:
        if err:
            prelim[q] = ("error", [], err)
        elif len(exact) == 1:
            prelim[q] = ("matched", exact, None)
            detail_ids.append(exact[0]["dingUserId"])
        elif len(exact) > 1:
            prelim[q] = ("ambiguous", exact, None)
            for c in exact[:10]:
                detail_ids.append(c["dingUserId"])
        else:
            prelim[q] = ("unmatched", [], None)

    details_map = await get_users_detail(detail_ids) if detail_ids else {}

    out: dict[str, dict[str, Any]] = {}
    for q, (kind, exact, err) in prelim.items():
        if kind == "matched":
            uid = exact[0]["dingUserId"]
            det = details_map.get(uid) or {
                "dingUserId": uid,
                "dingName": exact[0]["name"],
                "title": exact[0].get("title") or "",
                "supervisorName": "",
                "depts": [],
            }
            out[q] = {"status": "matched", "detail": det, "candidates": [], "error": None}
        elif kind == "ambiguous":
            cands: list[dict[str, Any]] = []
            for c in exact[:10]:
                uid = c["dingUserId"]
                det = details_map.get(uid) or {
                    "dingUserId": uid,
                    "dingName": c["name"],
                    "title": c.get("title") or "",
                    "supervisorName": "",
                    "depts": [],
                }
                cands.append(det)
            out[q] = {"status": "ambiguous", "detail": None, "candidates": cands, "error": None}
        elif kind == "error":
            out[q] = {"status": "error", "detail": None, "candidates": [], "error": err}
        else:
            out[q] = {"status": "unmatched", "detail": None, "candidates": [], "error": None}
    return out
