"""Feishu (飞书) docs, read through the local lark-api skill with the skill's own app credentials."""
import asyncio
import json
import os
import re
import shlex
from pathlib import Path

from . import config

ID_KEYS = ("FEISHU_APP_ID", "LARK_APP_ID")
SECRET_KEYS = ("FEISHU_APP_SECRET", "LARK_APP_SECRET")
TIMEOUT = 120


class LarkError(Exception):
    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


def _from_rc(rc: Path) -> dict[str, str]:
    """`export NAME=value` lines from a shell rc file; later lines win, as when the shell runs it."""
    found: dict[str, str] = {}
    try:
        text = rc.read_text()
    except OSError:
        return found
    for m in re.finditer(r"^\s*(?:export\s+)?((?:FEISHU|LARK)_APP_(?:ID|SECRET))=(.*)$", text, re.M):
        try:
            parts = shlex.split(m.group(2), comments=True)
        except ValueError:
            continue
        if parts:
            found[m.group(1)] = parts[0]
    return found


def credentials(rc: Path | None = None) -> dict:
    """The skill reads the app id/secret from the environment. A backend started outside a login shell may
    not have them, so fall back to the exports in ~/.zshrc, where they are kept on this machine."""
    for source, values in (("env", os.environ), ("~/.zshrc", _from_rc(rc or config.SHELL_RC))):
        app_id = next((values[k] for k in ID_KEYS if values.get(k)), None)
        secret = next((values[k] for k in SECRET_KEYS if values.get(k)), None)
        if app_id and secret:
            return {"appId": app_id, "secret": secret, "source": source}
    return {"appId": None, "secret": None, "source": None}


def mask(secret: str | None) -> str | None:
    if not secret:
        return None
    return secret[:4] + "•" * 8 + secret[-4:] if len(secret) > 10 else "•" * 8


# Runs in a child process: the skill's helpers call sys.exit on errors and print to stderr.
DRIVER = r"""
import json, sys
sys.path.insert(0, sys.argv[1])
from lark_common import LarkError, parse_url, resolve_wiki, set_api_base_for_url, tenant_token
action = sys.argv[2]
try:
    if action == "test":
        tenant_token()
        print(json.dumps({"ok": True}))
        sys.exit(0)
    url = sys.argv[3]
    set_api_base_for_url(url)
    kind, token, _ = parse_url(url)
    if kind == "wiki":
        kind, token, _ = resolve_wiki(token)
    if action == "sheet" and kind == "sheet":
        from read_sheet import list_sheets, find_sheet, read_worksheet
        sheet = find_sheet(list_sheets(token), "e1a202")
        print(json.dumps({"rows": read_worksheet(token, sheet, max_rows=0)}))
        sys.exit(0)
    if kind == "doc":
        raise LarkError("旧版飞书文档（/docs/）不支持读取，请让文档所有者升级为新版文档")
    if kind in ("sheet", "bitable"):
        raise LarkError("目前只支持导入飞书文档（docx），不支持电子表格和多维表格")
    if kind != "docx":
        raise LarkError("无法识别的飞书链接，请粘贴完整的文档链接（/docx/ 或 /wiki/）")
    from read_doc import read_document
    print(json.dumps({"token": token, "markdown": read_document(token)}))
except LarkError as e:
    print("[lark-api] ERROR: " + str(e), file=sys.stderr)
    sys.exit(1)
"""

PERMISSION_CODES = re.compile(r"code=(91403|1770032|1254302|131006|1310213|1254040)\b")


def _error(stderr: str) -> str:
    lines = [l for l in stderr.splitlines() if l.strip()]
    err = next((l.split("ERROR:", 1)[1].strip() for l in lines if "ERROR:" in l), None)
    msg = err or (lines[-1] if lines else "读取飞书文档失败")
    if PERMISSION_CODES.search(stderr):
        return msg + "\n应用没有这篇文档的权限：在飞书打开文档 → 右上角「···」→「添加文档应用」，把该应用加进去。"
    if "code=99991672" in stderr or "code=99991679" in stderr:
        return msg + "\n应用缺少 API 权限，请在飞书开发者后台开通并发布新版本。"
    return msg


async def _run(*args: str) -> dict:
    cred = credentials()
    if not cred["appId"]:
        raise LarkError("没有找到飞书凭证：请在 ~/.zshrc 中设置 FEISHU_APP_ID 和 FEISHU_APP_SECRET")
    if not config.LARK_SCRIPTS.is_dir():
        raise LarkError(f"没有找到 lark-api skill：{config.LARK_SCRIPTS}")
    env = {**os.environ, "FEISHU_APP_ID": cred["appId"], "FEISHU_APP_SECRET": cred["secret"]}
    proc = await asyncio.create_subprocess_exec(
        "python3", "-c", DRIVER, str(config.LARK_SCRIPTS), *args, env=env,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), TIMEOUT)
    except asyncio.TimeoutError:
        if proc.returncode is None: proc.kill()
        await proc.wait()
        raise LarkError("读取飞书超时") from None
    except asyncio.CancelledError:
        if proc.returncode is None: proc.kill()
        await proc.wait()
        raise
    if proc.returncode != 0:
        raise LarkError(_error(err.decode(errors="replace")))
    return json.loads(out)


async def test_connection():
    await _run("test")


async def fetch_doc(url: str) -> dict:
    """{title, markdown} of a Feishu docx (or a wiki page holding one). The skill renders the doc title as
    the first `# ` line; it becomes the title here so the page does not show it twice."""
    data = await _run("doc", url)
    md: str = data["markdown"]
    title = ""
    if md.startswith("# "):
        first, _, md = md.partition("\n")
        title = first[2:].strip()
    return {"title": title or "未命名飞书文档", "markdown": md.lstrip("\n")}
