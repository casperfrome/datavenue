"""Async Guandata web client authenticated by the uIdToken cookie.

Credential handling mirrors the guandata-inspect skill (guan_client.py): the same
0600 JSON file, renewal from response headers, atomic write-back. Tokens never
leave this module.
"""
import asyncio
import json
import os
import re
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

import httpx

from ..config import BASE_URL, CREDENTIALS


class GuanError(Exception):
    def __init__(self, code, message, status=502, **details):
        super().__init__(message)
        self.code, self.message, self.status, self.details = code, message, status, details


def atomic_write(path: Path, data: dict):
    fd, tmp = tempfile.mkstemp(prefix="." + path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            os.fchmod(f.fileno(), 0o600)
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def error_message(resp: httpx.Response) -> str | None:
    try:
        body = resp.json()
    except ValueError:
        return None
    if isinstance(body, dict):
        err = body.get("error")
        return body.get("error_message") or (err.get("message") if isinstance(err, dict) else None)
    return None


class GuanClient:
    def __init__(self, credentials: Path = CREDENTIALS, base_url: str = BASE_URL, transport=None):
        self.credentials = Path(credentials).expanduser()
        self.http = httpx.AsyncClient(base_url=base_url, transport=transport, follow_redirects=False,
                                      timeout=httpx.Timeout(60, connect=10))
        self.origin = base_url
        self._lock = asyncio.Lock()

    async def close(self):
        await self.http.aclose()

    def load(self) -> dict:
        try:
            data = json.loads(self.credentials.read_text(encoding="utf-8"))
        except FileNotFoundError:
            raise GuanError("CREDENTIALS_MISSING", "未找到观远凭证，请先登录", 401) from None
        except (ValueError, UnicodeError):
            raise GuanError("CREDENTIALS_INVALID", "凭证文件不是有效 JSON", 500) from None
        if self.credentials.stat().st_mode & 0o777 != 0o600:
            raise GuanError("CREDENTIALS_PERMISSIONS", f"请先执行 chmod 600 {self.credentials}", 500)
        token = data.get("guan_token") if isinstance(data, dict) else None
        if not isinstance(token, str) or not token.strip():
            raise GuanError("CREDENTIALS_MISSING", "凭证缺少 uIdToken，请先登录", 401)
        return data

    def _headers(self, data: dict) -> dict:
        token, sig = data["guan_token"], data.get("guan_token_sig") or ""
        cookie = "uIdToken=" + token + ("; uIdToken.sig=" + sig if sig else "")
        return {"accept": "application/json", "content-type": "application/json", "cookie": cookie,
                "token": token, "x-dom-id": "Z3VhbmJp", "origin": self.origin, "referer": self.origin + "/"}

    async def _renew(self, resp: httpx.Response, old_token: str):
        token, sig = resp.headers.get("x-auth-token"), None
        for cookie in resp.headers.get_list("set-cookie"):
            if m := re.match(r"\s*uIdToken=([^;]+)", cookie):
                token = m.group(1)
            if m := re.match(r"\s*uIdToken\.sig=([^;]+)", cookie):
                sig = m.group(1)
        if not token and not sig:
            return
        async with self._lock:
            data = self.load()
            # Keep a login that finished while this request was in flight.
            if data["guan_token"] != old_token:
                return
            changed = False
            for key, value in (("guan_token", token), ("guan_token_sig", sig)):
                if value and value != data.get(key):
                    data[key], changed = value, True
            if changed:
                atomic_write(self.credentials, data)

    def _check(self, resp: httpx.Response):
        if resp.status_code == 401:
            raise GuanError("AUTH_EXPIRED", "登录已过期，请重新登录", 401)
        if resp.status_code == 403:
            raise GuanError("PERMISSION_DENIED", "当前账号无权访问该资源", 403)
        if resp.status_code >= 300:
            msg = error_message(resp) or f"观远请求失败（HTTP {resp.status_code}）"
            raise GuanError("GUAN_ERROR", msg, 502, http_status=resp.status_code)

    async def request(self, method: str, path: str, body=None, params=None, timeout: float = 60) -> httpx.Response:
        data = self.load()
        try:
            resp = await self.http.request(method, path, json=body, params=params,
                                           headers=self._headers(data), timeout=timeout)
        except httpx.HTTPError as e:
            raise GuanError("NETWORK_ERROR", f"连接观远失败（{type(e).__name__}）", 502) from None
        await self._renew(resp, data["guan_token"])
        self._check(resp)
        return resp

    async def json(self, method: str, path: str, body=None, params=None, timeout: float = 60):
        resp = await self.request(method, path, body, params, timeout)
        try:
            return resp.json()
        except ValueError:
            raise GuanError("INVALID_RESPONSE", "观远返回的内容不是有效 JSON") from None

    @asynccontextmanager
    async def stream(self, method: str, path: str, body=None, timeout: float = 600):
        data = self.load()
        try:
            async with self.http.stream(method, path, json=body, headers=self._headers(data),
                                        timeout=timeout) as resp:
                await self._renew(resp, data["guan_token"])
                if resp.status_code >= 300:
                    await resp.aread()
                self._check(resp)
                yield resp
        except httpx.HTTPError as e:
            raise GuanError("NETWORK_ERROR", f"连接观远失败（{type(e).__name__}）", 502) from None
