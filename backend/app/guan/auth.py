import asyncio
import base64
import json
from datetime import datetime, timedelta, timezone

from ..config import CREDENTIALS, LOGIN_SCRIPT
from .client import GuanClient, GuanError

CST = timezone(timedelta(hours=8))


def token_expiry(token: str) -> str | None:
    """Unverified JWT exp, shown as a hint only; the server decides validity."""
    try:
        payload = token.split(".")[1]
        exp = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["exp"]
        return datetime.fromtimestamp(exp, CST).isoformat(timespec="seconds")
    except Exception:
        return None


class AuthManager:
    def __init__(self, client: GuanClient):
        self.client = client
        self.login_task: asyncio.Task | None = None
        self.login_error: str | None = None
        self.login_started_at: str | None = None
        self.login_finished_at: str | None = None

    async def status(self) -> dict:
        logging_in = bool(self.login_task and not self.login_task.done())
        try:
            profile = await self.client.json("GET", "/api/user/profile")
            token = self.client.load()["guan_token"]
            return {"valid": True, "name": profile.get("name"), "expiresAt": token_expiry(token),
                    "loggingIn": logging_in, "loginError": self.login_error}
        except GuanError as e:
            if e.code not in ("AUTH_EXPIRED", "CREDENTIALS_MISSING"):
                raise
            return {"valid": False, "name": None, "expiresAt": None,
                    "loggingIn": logging_in, "loginError": self.login_error}

    def start_login(self):
        if self.login_task and not self.login_task.done():
            return
        self.login_error = None
        self.login_started_at = datetime.now().astimezone().isoformat(timespec="seconds")
        self.login_finished_at = None
        self.login_task = asyncio.create_task(self._login())

    async def _login(self):
        # The skill opens a separate browser for DingTalk QR login and writes the credentials file.
        try:
            proc = await asyncio.create_subprocess_exec(
                # System python3, which has the skill's optional Playwright dependency.
                "python3", str(LOGIN_SCRIPT),
                "refresh-token", "--force", "--credentials", str(CREDENTIALS),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            out, _ = await proc.communicate()
            if proc.returncode != 0:
                try:
                    self.login_error = json.loads(out).get("message") or "登录失败"
                except ValueError:
                    self.login_error = "登录失败"
        finally:
            self.login_finished_at = datetime.now().astimezone().isoformat(timespec="seconds")
