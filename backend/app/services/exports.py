"""Full dataset CSV export through Guandata export tasks (flow taken from the skill's read_dataset.py)."""
import asyncio
import os
import re
import tempfile
import time
import urllib.parse
from datetime import datetime
from pathlib import Path

from ..config import EXPORT_DIR
from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError

POLL_SECONDS = 2
TIMEOUT_SECONDS = 1800


def safe_name(name: str) -> str:
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', "_", name).strip(" .")[:180] or "export"
    return name if name.lower().endswith(".csv") else name + ".csv"


class ExportService:
    def __init__(self, client: GuanClient, db: Database, out_dir: Path = EXPORT_DIR):
        self.client, self.db, self.out_dir = client, db, out_dir
        self.tasks: set[asyncio.Task] = set()
        self.finished: dict[int, str] = {}
        # Jobs from a previous process can never finish.
        db.execute("UPDATE exports SET status = 'failed', error = '服务重启，导出中断' WHERE status = 'running'")

    def list(self) -> list[dict]:
        return self.db.all("SELECT id, ds_id dsId, name, status, error, created_at createdAt, "
                           "file_path IS NOT NULL hasFile FROM exports ORDER BY id DESC LIMIT 50")

    def get(self, export_id: int) -> dict | None:
        return self.db.one("SELECT * FROM exports WHERE id = ?", (export_id,))

    def start(self, ds_id: str, name: str) -> int:
        export_id = self.db.execute("INSERT INTO exports(ds_id, name, status, created_at) VALUES (?, ?, 'running', ?)",
                                    (ds_id, name, now()))
        task = asyncio.create_task(self._run(export_id, ds_id, name))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return export_id

    def _update(self, export_id: int, **fields):
        cols = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(f"UPDATE exports SET {cols} WHERE id = ?", (*fields.values(), export_id))

    async def _run(self, export_id: int, ds_id: str, name: str):
        try:
            res = await self.client.json("POST", f"/api/export-preview-with-filter/file/dataset/{ds_id}",
                                         {"exportFileType": "csv"})
            task_id = res.get("taskId") if isinstance(res, dict) else None
            if not task_id:
                raise GuanError("TASK_NOT_RETURNED", "创建导出未返回任务 ID")
            self._update(export_id, task_id=task_id)
            await self._wait(task_id)
            path = await self._download(task_id, name)
            self._update(export_id, status="done", file_path=str(path))
        except GuanError as e:
            self._update(export_id, status="failed", error=e.message)
        except Exception as e:  # keep the job row truthful on unexpected failures
            self._update(export_id, status="failed", error=type(e).__name__)
        finally:
            self.finished[export_id] = now()

    async def _wait(self, task_id: str):
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            res = await self.client.json("GET", f"/api/task/{task_id}")
            inner = res.get("response", res) if isinstance(res, dict) else {}
            status = (inner or {}).get("status") or ""
            if status == "FINISHED":
                return
            if any(s in status.upper() for s in ("FAIL", "ERROR", "CANCEL", "KILL")):
                raise GuanError("TASK_FAILED", f"观远导出任务失败（{status}）")
            await asyncio.sleep(POLL_SECONDS)
        raise GuanError("TASK_TIMEOUT", "导出等待超时；服务端任务未取消")

    async def _download(self, task_id: str, fallback: str) -> Path:
        body = {"exportFileType": "csv", "time": datetime.now(CST).isoformat(timespec="milliseconds"),
                "fileNameWithTime": True}
        self.out_dir.mkdir(parents=True, exist_ok=True)
        async with self.client.stream("POST", f"/api/export/file/common/{task_id}", body) as resp:
            if "text/csv" not in (resp.headers.get("content-type") or "").lower():
                raise GuanError("NOT_CSV", "下载响应不是 CSV")
            disp = resp.headers.get("content-disposition") or ""
            m = re.search(r"filename\*=utf-8''([^;]+)", disp, re.IGNORECASE)
            name = safe_name(urllib.parse.unquote(m.group(1)) if m else fallback)
            fd, tmp = tempfile.mkstemp(prefix=".dv-", suffix=".part", dir=self.out_dir)
            try:
                with os.fdopen(fd, "wb") as f:
                    async for chunk in resp.aiter_bytes(1 << 20):
                        f.write(chunk)
                dest, n = self.out_dir / name, 0
                while dest.exists():
                    n += 1
                    dest = self.out_dir / f"{Path(name).stem}_{n}.csv"
                os.replace(tmp, dest)
                return dest
            finally:
                Path(tmp).unlink(missing_ok=True)
