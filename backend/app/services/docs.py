"""文档: Markdown docs kept in folders. A folder at the root is level 1, and folders go at most MAX_DEPTH levels deep."""
from pathlib import Path

from .. import lark
from ..db import Database, now

MAX_DEPTH = 3
SEED = Path(__file__).resolve().parents[1] / "doc_seed.md"
SEED_FOLDER = "数仓规范"
SEED_TITLE = "订单 DWB 口径说明（示例）"


class DocError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def doc_meta(r: dict) -> dict:
    return {"id": r["id"], "title": r["title"], "folderId": r["folder_id"], "updatedAt": r["updated_at"],
            "source": "feishu" if r["source_url"] else None, "sourceUrl": r["source_url"], "syncedAt": r["synced_at"]}


def folder_row(r: dict) -> dict:
    return {"id": r["id"], "parentId": r["parent_id"], "name": r["name"]}


class DocService:
    def __init__(self, db: Database):
        self.db = db

    # ---- docs ----
    def docs(self) -> list[dict]:
        return [doc_meta(r) for r in self.db.all("SELECT id, title, folder_id, updated_at, source_url, synced_at FROM docs ORDER BY title, id")]

    def doc(self, doc_id: int) -> dict:
        row = self.db.one("SELECT * FROM docs WHERE id = ?", (doc_id,))
        if not row:
            raise DocError("NOT_FOUND", "文档不存在", 404)
        return {**doc_meta(row), "content": row["content"]}

    def create_doc(self, title: str, content: str = "", folder_id: int | None = None) -> dict:
        self._folder_exists(folder_id)
        t = now()
        new_id = self.db.execute("INSERT INTO docs(folder_id, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                                 (folder_id, title.strip(), content, t, t))
        return self.doc(new_id)

    def patch_doc(self, doc_id: int, fields: dict) -> dict:
        """Change the fields given. Moving a doc keeps its update time; editing its title or text does not.
        A Feishu doc can only be moved: its title and text come from Feishu."""
        if self.doc(doc_id)["source"] and (fields.get("title") is not None or fields.get("content") is not None):
            raise DocError("READ_ONLY", "飞书文档只读，请在飞书中修改后点「重新同步」", 403)
        if "folderId" in fields:
            self._folder_exists(fields["folderId"])
            self.db.execute("UPDATE docs SET folder_id = ? WHERE id = ?", (fields["folderId"], doc_id))
        if fields.get("title") is not None:
            self.db.execute("UPDATE docs SET title = ?, updated_at = ? WHERE id = ?", (fields["title"].strip(), now(), doc_id))
        if fields.get("content") is not None:
            self.db.execute("UPDATE docs SET content = ?, updated_at = ? WHERE id = ?", (fields["content"], now(), doc_id))
        return self.doc(doc_id)

    async def _fetch(self, url: str) -> dict:
        try:
            return await lark.fetch_doc(url)
        except lark.LarkError as e:
            raise DocError("LARK_ERROR", e.message, 502) from None

    async def import_feishu(self, url: str, folder_id: int | None = None) -> dict:
        url = url.strip()
        self._folder_exists(folder_id)
        same = self.db.one("SELECT id FROM docs WHERE source_url = ?", (url,))
        if same:
            raise DocError("DUPLICATE", f"这个链接已导入过（文档 #{same['id']}），可打开后点「重新同步」", 409)
        got = await self._fetch(url)
        t = now()
        new_id = self.db.execute(
            "INSERT INTO docs(folder_id, title, content, created_at, updated_at, source_url, synced_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)", (folder_id, got["title"], got["markdown"], t, t, url, t))
        return self.doc(new_id)

    async def sync_feishu(self, doc_id: int) -> dict:
        d = self.doc(doc_id)
        if not d["source"]:
            raise DocError("NOT_FEISHU", "只有飞书文档可以重新同步")
        got = await self._fetch(d["sourceUrl"])
        t = now()
        # The update time moves only when Feishu's content or title changed.
        if got["markdown"] != d["content"] or got["title"] != d["title"]:
            self.db.execute("UPDATE docs SET title = ?, content = ?, updated_at = ? WHERE id = ?",
                            (got["title"], got["markdown"], t, doc_id))
        self.db.execute("UPDATE docs SET synced_at = ? WHERE id = ?", (t, doc_id))
        return self.doc(doc_id)

    def delete_doc(self, doc_id: int):
        self.db.execute("DELETE FROM docs WHERE id = ?", (doc_id,))

    # ---- folders ----
    def folders(self) -> list[dict]:
        return [folder_row(r) for r in self.db.all("SELECT * FROM doc_folders ORDER BY name, id")]

    def folder(self, folder_id: int) -> dict:
        row = self.db.one("SELECT * FROM doc_folders WHERE id = ?", (folder_id,))
        if not row:
            raise DocError("NOT_FOUND", "文件夹不存在", 404)
        return folder_row(row)

    def _folder_exists(self, folder_id: int | None):
        if folder_id is not None:
            self.folder(folder_id)

    def depth(self, folder_id: int | None) -> int:
        """Level of a folder: 0 for the root, 1 for a folder directly under it."""
        row = self.db.one("WITH RECURSIVE up(id, parent_id) AS (SELECT id, parent_id FROM doc_folders WHERE id = ? "
                          "UNION SELECT f.id, f.parent_id FROM doc_folders f JOIN up ON f.id = up.parent_id) "
                          "SELECT COUNT(*) n FROM up", (folder_id,))
        return row["n"]  # no row matches a None id, so the root counts 0

    def subtree(self, folder_id: int) -> list[int]:
        """The folder and every folder nested under it."""
        return [r["id"] for r in self.db.all(
            "WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT f.id FROM doc_folders f JOIN t ON f.parent_id = t.id) "
            "SELECT id FROM t", (folder_id,))]

    def height(self, folder_id: int) -> int:
        """Levels the folder spans with its nested folders: 1 for a folder with no subfolders."""
        row = self.db.one(
            "WITH RECURSIVE t(id, h) AS (SELECT ?, 1 UNION SELECT f.id, t.h + 1 FROM doc_folders f JOIN t ON f.parent_id = t.id) "
            "SELECT MAX(h) h FROM t", (folder_id,))
        return row["h"]

    def create_folder(self, name: str, parent_id: int | None = None) -> dict:
        self._folder_exists(parent_id)
        if self.depth(parent_id) >= MAX_DEPTH:
            raise DocError("TOO_DEEP", f"文件夹最多 {MAX_DEPTH} 层")
        new_id = self.db.execute("INSERT INTO doc_folders(parent_id, name, created_at) VALUES (?, ?, ?)",
                                 (parent_id, name.strip(), now()))
        return self.folder(new_id)

    def patch_folder(self, folder_id: int, fields: dict) -> dict:
        self.folder(folder_id)
        if "parentId" in fields:
            parent = fields["parentId"]
            self._folder_exists(parent)
            if parent is not None and parent in self.subtree(folder_id):
                raise DocError("CYCLE", "不能移动到自身或其子文件夹")
            if self.depth(parent) + self.height(folder_id) > MAX_DEPTH:
                raise DocError("TOO_DEEP", f"文件夹最多 {MAX_DEPTH} 层")
            self.db.execute("UPDATE doc_folders SET parent_id = ? WHERE id = ?", (parent, folder_id))
        if fields.get("name") is not None:
            self.db.execute("UPDATE doc_folders SET name = ? WHERE id = ?", (fields["name"].strip(), folder_id))
        return self.folder(folder_id)

    def delete_folder(self, folder_id: int) -> dict:
        """Delete the folder with everything inside it; returns the ids of the docs removed."""
        ids = self.subtree(folder_id)
        marks = ",".join("?" * len(ids))
        docs = [r["id"] for r in self.db.all(f"SELECT id FROM docs WHERE folder_id IN ({marks})", ids)]
        with self.db.conn() as c:
            c.execute(f"DELETE FROM docs WHERE folder_id IN ({marks})", ids)
            c.execute(f"DELETE FROM doc_folders WHERE id IN ({marks})", ids)
        return {"deletedDocs": docs}

    def seed(self):
        """Put the sample doc in an empty store once; deleting it later does not bring it back."""
        if self.db.get_meta("docs_seeded"):
            return
        if not self.db.one("SELECT 1 FROM docs") and not self.db.one("SELECT 1 FROM doc_folders"):
            folder = self.create_folder(SEED_FOLDER)
            self.create_doc(SEED_TITLE, SEED.read_text(), folder["id"])
        self.db.set_meta("docs_seeded", True)
