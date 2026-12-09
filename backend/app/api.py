import json
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from . import config, deepseek, dingtalk, lark
from .db import now
from .guan.client import GuanError
from .services.ai import AiError, get_supported_models_meta
from .services.monitor_sql import MonitorError, validate_filter_sql_with_info
from .services.sql_format import FormatError, format_sql
from .services.tasks import collect_tasks

router = APIRouter(prefix="/api")


def svc(request: Request):
    return request.app.state


class SqlFormatRequest(BaseModel):
    sql: str


@router.post("/sql/format")
def sql_format(body: SqlFormatRequest):
    try:
        return {"sql": format_sql(body.sql)}
    except FormatError as e:
        raise HTTPException(400, str(e)) from e


# ---- runtime config ----
@router.get("/config")
def runtime_config(request: Request):
    return {"appName": "datavenue", "guanOrigin": svc(request).client.origin}


# ---- active tasks ----
@router.get("/tasks/active")
def tasks_active(request: Request):
    return collect_tasks(svc(request))


# ---- auth ----
@router.get("/auth/status")
async def auth_status(request: Request):
    return await svc(request).auth.status()


@router.post("/auth/login")
async def auth_login(request: Request):
    svc(request).auth.start_login()
    return {"started": True}


# ---- catalog ----
@router.get("/catalog")
async def catalog_info(request: Request):
    return svc(request).catalog.info()


@router.post("/catalog/sync")
async def catalog_sync(request: Request):
    result = await svc(request).catalog.sync()
    # Once the field index exists, keep it current with each sync; the first build is started by hand.
    if svc(request).field_index.status()["builtAt"]:
        svc(request).field_index.start()
    return result


@router.get("/catalog/tree")
async def catalog_tree(request: Request, dirId: str | None = None, favoritesOnly: bool = False):
    return await svc(request).catalog.tree(dirId, favorites_only=favoritesOnly)


@router.get("/catalog/search")
async def catalog_search(request: Request, q: str = "", favoritesOnly: bool = False):
    return svc(request).catalog.search(q, favorites_only=favoritesOnly)


# ---- personal favorites, independent of the synchronized catalog ----
FavoriteKind = Literal["dataset", "sql", "model"]


@router.get("/favorites")
async def list_favorites(request: Request):
    return svc(request).db.all("SELECT kind, resource_id id FROM favorites ORDER BY kind, resource_id")


@router.put("/favorites/{kind}/{resource_id}")
async def add_favorite(request: Request, kind: FavoriteKind, resource_id: str):
    db = svc(request).db
    if kind == "sql":
        if not resource_id.isascii() or not resource_id.isdecimal() or not 0 < int(resource_id) <= 2**63 - 1:
            raise HTTPException(404, "SQL 文件不存在")
        resource_id = str(int(resource_id))
        get_saved(db, int(resource_id))
    elif kind == "model":
        svc(request).models.model(resource_id)
    elif not db.one("SELECT 1 FROM datasets WHERE ds_id = ?", (resource_id,)):
        # A newly created dataset may be visible in the live tree before the next full sync.
        d = await svc(request).catalog.detail(resource_id)
        db.execute("INSERT OR IGNORE INTO datasets(ds_id, name, dir_path, display_type, description, row_count, "
                   "col_count, utime, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                   (resource_id, d["name"], d["dirPath"], d["displayType"], d["description"], d["rowCount"],
                    len(d["columns"]), d["utime"], now()))
    db.execute("INSERT OR IGNORE INTO favorites(kind, resource_id, created_at) VALUES (?, ?, ?)",
               (kind, resource_id, now()))
    return {"kind": kind, "id": resource_id}


@router.delete("/favorites/{kind}/{resource_id}")
async def remove_favorite(request: Request, kind: FavoriteKind, resource_id: str):
    if kind == "sql" and resource_id.isascii() and resource_id.isdecimal():
        resource_id = str(int(resource_id))
    svc(request).db.execute("DELETE FROM favorites WHERE kind = ? AND resource_id = ?", (kind, resource_id))
    return {"ok": True}


@router.get("/catalog/names")
async def catalog_names(request: Request):
    return svc(request).catalog.names()


@router.get("/catalog/lookup")
async def catalog_lookup(request: Request, name: str):
    return svc(request).catalog.lookup(name)


@router.get("/datasets/{ds_id}")
async def dataset_detail(request: Request, ds_id: str):
    return await svc(request).catalog.detail(ds_id)


@router.get("/datasets/{ds_id}/etl")
async def dataset_etl(request: Request, ds_id: str):
    return await svc(request).catalog.etl(ds_id)


@router.get("/datasets/{ds_id}/lineage")
async def dataset_lineage(request: Request, ds_id: str):
    return await svc(request).catalog.lineage(ds_id)


@router.get("/datasets/{ds_id}/impact")
async def dataset_impact(request: Request, ds_id: str, column: str):
    return svc(request).field_index.impact(ds_id, column)


@router.get("/datasets/{ds_id}/impact-check")
async def dataset_impact_check(request: Request, ds_id: str, column: str):
    return await svc(request).field_index.check(ds_id, column)


@router.get("/datasets/{ds_id}/field-cards")
async def dataset_field_cards(request: Request, ds_id: str, column: str):
    return await svc(request).field_index.field_cards(ds_id, column)


@router.get("/lineage-index")
async def lineage_index(request: Request):
    return svc(request).field_index.status()


@router.post("/lineage-index")
async def build_lineage_index(request: Request, full: bool = False):
    return svc(request).field_index.start(full)


class EtlSqlRequest(BaseModel):
    dirPrefix: str = ""  # empty converts every ETL
    force: bool = False


@router.get("/etl-sql")
async def etl_sql_status(request: Request):
    return svc(request).etl_sql.status()


@router.get("/etl-sql/{flow_id}/file")
async def etl_sql_file(request: Request, flow_id: str) -> dict | None:
    row = svc(request).db.one(
        "SELECT s.* FROM etl_sql_files e JOIN saved_queries s ON s.id = e.saved_id WHERE e.flow_id = ?",
        (flow_id,))
    return saved_row(row) if row else None


@router.post("/etl-sql")
async def etl_sql_start(request: Request, body: EtlSqlRequest):
    """Write the ETLs under a Guandata directory (all of them when empty) as SQL files in 【SQL】/观远ETL."""
    return svc(request).etl_sql.start(body.dirPrefix, body.force)


@router.get("/datasets/{ds_id}/downstream")
async def dataset_downstream(request: Request, ds_id: str):
    return await svc(request).catalog.downstream(ds_id)


@router.get("/datasets/{ds_id}/atlas")
async def dataset_atlas(request: Request, ds_id: str):
    return await svc(request).catalog.atlas(ds_id)


class ColumnsRequest(BaseModel):
    ids: list[str]


@router.post("/datasets/columns")
async def dataset_columns(request: Request, body: ColumnsRequest):
    return svc(request).catalog.cached_columns(body.ids[:50])


# ---- query ----
class QueryRequest(BaseModel):
    sql: str
    bindings: dict[str, str] = Field(default_factory=dict)
    offset: int = Field(0, ge=0)
    engine: Literal["auto", "guan_sql"] = "auto"


@router.post("/query")
async def run_query(request: Request, body: QueryRequest):
    return await svc(request).query.run(body.sql, body.bindings, body.offset, engine=body.engine)


@router.get("/history")
async def history(request: Request, limit: int = 200):
    return svc(request).db.all(
        "SELECT id, sql, status, row_count rowCount, truncated, elapsed_ms elapsedMs, error, "
        "engine_used engineUsed, created_at createdAt "
        "FROM query_history ORDER BY id DESC LIMIT ?", (min(limit, 1000),))


@router.delete("/history")
async def clear_history(request: Request):
    svc(request).db.execute("DELETE FROM query_history")
    return {"ok": True}


# ---- SQL files (saved queries) and folders ----
class SavedQuery(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    sql: str
    bindings: dict[str, str] = Field(default_factory=dict)
    folderId: int | None = None


class SavedPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=200)
    folderId: int | None = None


def saved_row(r: dict) -> dict:
    return {"id": r["id"], "name": r["name"], "sql": r["sql"], "bindings": json.loads(r["bindings_json"]),
            "folderId": r["folder_id"], "updatedAt": r["updated_at"]}


def get_saved(db, saved_id: int) -> dict:
    row = db.one("SELECT * FROM saved_queries WHERE id = ?", (saved_id,))
    if not row:
        raise HTTPException(404)
    return saved_row(row)


@router.get("/saved")
async def list_saved(request: Request):
    return [saved_row(r) for r in svc(request).db.all("SELECT * FROM saved_queries ORDER BY name")]


@router.post("/saved")
async def create_saved(request: Request, body: SavedQuery):
    db = svc(request).db
    new_id = db.execute(
        "INSERT INTO saved_queries(name, sql, bindings_json, folder_id, updated_at) VALUES (?, ?, ?, ?, ?)",
        (body.name, body.sql, json.dumps(body.bindings, ensure_ascii=False), body.folderId, now()))
    return get_saved(db, new_id)


@router.put("/saved/{saved_id}")
async def update_saved(request: Request, saved_id: int, body: SavedQuery):
    db = svc(request).db
    # Folder is left alone here: files are moved with PATCH while possibly open in an editor tab.
    db.execute("UPDATE saved_queries SET name = ?, sql = ?, bindings_json = ?, updated_at = ? WHERE id = ?",
               (body.name, body.sql, json.dumps(body.bindings, ensure_ascii=False), now(), saved_id))
    return get_saved(db, saved_id)


@router.patch("/saved/{saved_id}")
async def patch_saved(request: Request, saved_id: int, body: SavedPatch):
    db = svc(request).db
    get_saved(db, saved_id)
    if body.name is not None:
        db.execute("UPDATE saved_queries SET name = ? WHERE id = ?", (body.name, saved_id))
    if "folderId" in body.model_fields_set:
        db.execute("UPDATE saved_queries SET folder_id = ? WHERE id = ?", (body.folderId, saved_id))
    return get_saved(db, saved_id)


@router.delete("/saved/{saved_id}")
async def delete_saved(request: Request, saved_id: int):
    svc(request).db.execute("DELETE FROM saved_queries WHERE id = ?", (saved_id,))
    return {"ok": True}


class Folder(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    parentId: int | None = None


class FolderPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=200)
    parentId: int | None = None


def folder_row(r: dict) -> dict:
    return {"id": r["id"], "parentId": r["parent_id"], "name": r["name"]}


def get_folder(db, folder_id: int) -> dict:
    row = db.one("SELECT * FROM sql_folders WHERE id = ?", (folder_id,))
    if not row:
        raise HTTPException(404)
    return folder_row(row)


def subtree(db, folder_id: int) -> list[int]:
    """The folder and all folders nested under it."""
    return [r["id"] for r in db.all(
        "WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT f.id FROM sql_folders f JOIN t ON f.parent_id = t.id) "
        "SELECT id FROM t", (folder_id,))]


@router.get("/folders")
async def list_folders(request: Request):
    return [folder_row(r) for r in svc(request).db.all("SELECT * FROM sql_folders ORDER BY name")]


@router.post("/folders")
async def create_folder(request: Request, body: Folder):
    db = svc(request).db
    new_id = db.execute("INSERT INTO sql_folders(parent_id, name, created_at) VALUES (?, ?, ?)",
                        (body.parentId, body.name, now()))
    return get_folder(db, new_id)


@router.patch("/folders/{folder_id}")
async def patch_folder(request: Request, folder_id: int, body: FolderPatch):
    db = svc(request).db
    get_folder(db, folder_id)
    if body.name is not None:
        db.execute("UPDATE sql_folders SET name = ? WHERE id = ?", (body.name, folder_id))
    if "parentId" in body.model_fields_set:
        if body.parentId is not None and body.parentId in subtree(db, folder_id):
            raise HTTPException(400, "不能移动到自身或其子文件夹")
        db.execute("UPDATE sql_folders SET parent_id = ? WHERE id = ?", (body.parentId, folder_id))
    return get_folder(db, folder_id)


@router.delete("/folders/{folder_id}")
async def delete_folder(request: Request, folder_id: int):
    """Delete the folder with everything inside it; returns the ids of the SQL files removed."""
    db = svc(request).db
    ids = subtree(db, folder_id)
    marks = ",".join("?" * len(ids))
    files = [r["id"] for r in db.all(f"SELECT id FROM saved_queries WHERE folder_id IN ({marks})", ids)]
    db.execute(f"DELETE FROM saved_queries WHERE folder_id IN ({marks})", ids)
    db.execute(f"DELETE FROM sql_folders WHERE id IN ({marks})", ids)
    return {"deletedFiles": files}


# ---- 凭证管理: Guandata login, the lark-api skill's Feishu app, and DeepSeek API key ----
class DeepseekCredentialIn(BaseModel):
    apiKey: str = Field(default="", max_length=512)


@router.get("/credentials")
async def credentials(request: Request):
    cred = lark.credentials()
    auth = svc(request).auth
    try:
        guan = {**await auth.status(), "statusError": None}
    except GuanError as e:
        logging_in = bool(auth.login_task and not auth.login_task.done())
        guan = {"valid": False, "name": None, "expiresAt": None,
                "loggingIn": logging_in, "loginError": auth.login_error, "statusError": e.message}
    return {"guan": {**guan, "path": str(svc(request).client.credentials)},
            "feishu": {"configured": bool(cred["appId"]), "appId": cred["appId"], "secretMasked": lark.mask(cred["secret"]),
                       "source": cred["source"], "skillPath": str(config.LARK_SCRIPTS.parent)},
            "deepseek": deepseek.get_credentials(svc(request).db),
            "dingtalk": await dingtalk.auth_status()}


@router.post("/credentials/dingtalk/test")
async def test_dingtalk(request: Request):
    ok, message = await dingtalk.test_connection()
    return {"ok": ok, "message": message}


@router.put("/credentials/deepseek")
async def save_deepseek_credentials(request: Request, body: DeepseekCredentialIn):
    return deepseek.save_credentials(svc(request).db, body.apiKey)


@router.post("/credentials/deepseek/test")
async def test_deepseek(request: Request):
    cred = deepseek.get_credentials(svc(request).db)
    ok, message = await deepseek.test_connection(cred["apiKey"])
    return {"ok": ok, "message": message}


@router.post("/credentials/feishu/test")
async def test_feishu(request: Request):
    try:
        await lark.test_connection()
        return {"ok": True, "message": "连接正常，已获取 tenant_access_token"}
    except lark.LarkError as e:
        return {"ok": False, "message": e.message}


# ---- 文档 (Markdown docs) and their folders ----
class DocIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    content: str = ""
    folderId: int | None = None


class DocPatch(BaseModel):
    title: str | None = Field(None, min_length=1, max_length=200)
    content: str | None = None
    folderId: int | None = None


class DocFolderIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    parentId: int | None = None


class DocFolderPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=200)
    parentId: int | None = None


@router.get("/docs")
async def list_docs(request: Request):
    return svc(request).docs.docs()


@router.post("/docs")
async def create_doc(request: Request, body: DocIn):
    return svc(request).docs.create_doc(body.title, body.content, body.folderId)


class FeishuImportIn(BaseModel):
    url: str = Field(min_length=1, max_length=2000)
    folderId: int | None = None


@router.post("/docs/import-feishu")
async def import_feishu_doc(request: Request, body: FeishuImportIn):
    return await svc(request).docs.import_feishu(body.url, body.folderId)


@router.post("/docs/{doc_id}/sync")
async def sync_doc(request: Request, doc_id: int):
    return await svc(request).docs.sync_feishu(doc_id)


@router.get("/docs/{doc_id}")
async def get_doc(request: Request, doc_id: int):
    return svc(request).docs.doc(doc_id)


@router.patch("/docs/{doc_id}")
async def patch_doc(request: Request, doc_id: int, body: DocPatch):
    # Only the fields sent are changed, so an explicit null folderId moves the doc to the root.
    return svc(request).docs.patch_doc(doc_id, body.model_dump(include=body.model_fields_set))


@router.delete("/docs/{doc_id}")
async def delete_doc(request: Request, doc_id: int):
    svc(request).docs.delete_doc(doc_id)
    return {"ok": True}


@router.get("/doc-folders")
async def list_doc_folders(request: Request):
    return svc(request).docs.folders()


@router.post("/doc-folders")
async def create_doc_folder(request: Request, body: DocFolderIn):
    return svc(request).docs.create_folder(body.name, body.parentId)


@router.patch("/doc-folders/{folder_id}")
async def patch_doc_folder(request: Request, folder_id: int, body: DocFolderPatch):
    return svc(request).docs.patch_folder(folder_id, body.model_dump(include=body.model_fields_set))


@router.delete("/doc-folders/{folder_id}")
async def delete_doc_folder(request: Request, folder_id: int):
    return svc(request).docs.delete_folder(folder_id)


# ---- data models (模型管理) ----
class UpstreamRef(BaseModel):
    kind: Literal["dataset", "model"]
    id: str
    name: str | None = None  # a dataset's name; models are looked up by id


class FieldSource(BaseModel):
    ref: UpstreamRef
    column: str


class ModelFieldIn(BaseModel):
    name: str
    type: str = ""
    comment: str = ""
    sources: list[FieldSource] = Field(default_factory=list)
    expr: str = ""


class ModelIn(BaseModel):
    name: str
    table: str
    origin: Literal["dataset", "new"]
    datasetId: str | None = None
    domainId: str = ""
    moduleId: str = ""
    layerId: str = ""
    fields: list[ModelFieldIn] = Field(default_factory=list)
    businessKey: list[str] = Field(default_factory=list)
    upstreams: list[UpstreamRef] = Field(default_factory=list)
    description: str = ""


class CategoryIn(BaseModel):
    kind: Literal["domain", "module", "layer"]
    name: str
    parentId: str | None = None


@router.get("/models")
async def list_models(request: Request):
    return svc(request).models.state()


@router.get("/models/lineage")
async def model_lineage(request: Request, datasetId: str):
    return svc(request).models.lineage(datasetId)


@router.post("/models")
async def create_model(request: Request, body: ModelIn):
    return svc(request).models.save_model(body.model_dump(exclude_none=True))


@router.put("/models/{model_id}")
async def update_model(request: Request, model_id: str, body: ModelIn):
    return svc(request).models.save_model(body.model_dump(exclude_none=True), model_id)


@router.delete("/models/{model_id}")
async def delete_model(request: Request, model_id: str):
    svc(request).models.delete_model(model_id)
    return {"ok": True}


@router.post("/model-categories")
async def create_category(request: Request, body: CategoryIn):
    return svc(request).models.save_category(body.model_dump())


@router.put("/model-categories/{category_id}")
async def update_category(request: Request, category_id: str, body: CategoryIn):
    return svc(request).models.save_category(body.model_dump(), category_id)


@router.delete("/model-categories/{category_id}")
async def delete_category(request: Request, category_id: str):
    svc(request).models.delete_category(category_id)
    return {"ok": True}


@router.post("/model-categories/{category_id}/move")
async def move_category(request: Request, category_id: str, delta: int = Query(ge=-1, le=1)):
    svc(request).models.move_category(category_id, delta)
    return {"ok": True}


# ---- full dataset export ----
class ExportRequest(BaseModel):
    name: str


@router.post("/exports/{ds_id}")
async def start_export(request: Request, ds_id: str, body: ExportRequest):
    return {"id": svc(request).exports.start(ds_id, body.name)}


@router.get("/exports")
async def list_exports(request: Request):
    return svc(request).exports.list()


@router.get("/exports/{export_id}/file")
async def export_file(request: Request, export_id: int):
    row = svc(request).exports.get(export_id)
    if not row or not row["file_path"] or not Path(row["file_path"]).exists():
        raise HTTPException(404)
    return FileResponse(row["file_path"], media_type="text/csv", filename=Path(row["file_path"]).name)


# ---- data monitor (数据监控) ----
MonitorModule = Literal[
    "primary_key", "invalid_code", "content_logic", "format_spec", "multi_source_diff", "missing_value", "custom_sql"
]
MonitorEngine = Literal["spark_local", "guan_sql"]
MonitorAnomalyKind = Literal["definite", "suspected"]


class MonitorSettingsIn(BaseModel):
    defaultEngine: MonitorEngine | None = None
    detailLimit: int | None = None
    autoStartSpark: bool | None = None
    ratioThresholds: dict[str, Any] | None = None


class MonitorTableIn(BaseModel):
    datasetId: str
    primaryKeys: list[str] = Field(default_factory=list)
    ignoreBlankRows: bool | None = None
    filterSql: str = ""
    description: str = ""


class MonitorTableUpdate(BaseModel):
    primaryKeys: list[str] | None = None
    ignoreBlankRows: bool | None = None
    filterSql: str | None = None
    description: str | None = None


class MonitorStandardPkProbeSqlIn(BaseModel):
    customSql: str
    engineOverride: MonitorEngine | None = None
    forceRefresh: bool = False


class MonitorStandardPkValidateIn(BaseModel):
    sourceMode: Literal["table", "sql"] = "table"
    datasetId: str = ""
    customSql: str = ""
    primaryKeys: list[str] = Field(default_factory=list)
    ignoreBlankRows: bool | None = None
    strictUnique: bool = False
    filterSql: str = ""
    engineOverride: MonitorEngine | None = None
    forceRefresh: bool = False


class MonitorStandardPkIn(BaseModel):
    name: str | None = None
    sourceMode: Literal["table", "sql"] = "table"
    datasetId: str = ""
    customSql: str = ""
    primaryKeys: list[str] = Field(default_factory=list)
    ignoreBlankRows: bool | None = None
    strictUnique: bool = False
    filterSql: str = ""
    engineOverride: MonitorEngine | None = None
    description: str = ""
    forceRefresh: bool = False


class MonitorStandardPkUpdate(BaseModel):
    name: str | None = None
    sourceMode: Literal["table", "sql"] | None = None
    customSql: str | None = None
    primaryKeys: list[str] | None = None
    ignoreBlankRows: bool | None = None
    strictUnique: bool | None = None
    filterSql: str | None = None
    engineOverride: MonitorEngine | None = None
    description: str | None = None
    forceRefresh: bool = False


class SpecialCharIn(BaseModel):
    code: str | None = None
    name: str
    category: str = "custom"
    charValue: str
    isRegex: bool = False
    displayToken: str | None = None
    matchMode: Literal["any", "edge", "smart"] = "any"
    usedForNullClean: bool = False
    enabled: bool = True
    description: str = ""
    sortOrder: int = 200


class SpecialCharUpdate(BaseModel):
    name: str | None = None
    category: str | None = None
    charValue: str | None = None
    isRegex: bool | None = None
    displayToken: str | None = None
    matchMode: Literal["any", "edge", "smart"] | None = None
    usedForNullClean: bool | None = None
    enabled: bool | None = None
    description: str | None = None


class MonitorRuleIn(BaseModel):
    module: MonitorModule
    name: str | None = None
    tableId: int
    enabled: bool = True
    engineOverride: MonitorEngine | None = None
    anomalyKind: str | None = None
    config: dict = Field(default_factory=dict)
    description: str = ""


class MonitorRuleUpdate(BaseModel):
    module: MonitorModule | None = None
    name: str | None = None
    tableId: int | None = None
    enabled: bool | None = None
    engineOverride: MonitorEngine | None = None
    anomalyKind: str | None = None
    config: dict | None = None
    description: str | None = None


class MonitorSqlPreviewIn(BaseModel):
    module: MonitorModule
    tableId: int
    engineOverride: MonitorEngine | None = None
    config: dict = Field(default_factory=dict)


class MonitorCustomSqlProbeIn(BaseModel):
    tableId: int
    groupTableId: int | None = None
    customSql: str
    passCondition: str = ""
    tableBindings: dict[str, str] = Field(default_factory=dict)
    engineOverride: MonitorEngine | None = None
    forceRefresh: bool = False


class MonitorCustomSqlTestIn(BaseModel):
    tableId: int
    groupTableId: int | None = None
    customSql: str
    passCondition: str
    failOnEmpty: bool = False
    tableBindings: dict[str, str] = Field(default_factory=dict)
    engineOverride: MonitorEngine | None = None
    forceRefresh: bool = False
    sampleLimit: int = Field(default=20, ge=1, le=100)


class MonitorFilterValidateIn(BaseModel):
    filterSql: str = ""
    label: str = "前置过滤条件"


class MonitorGenerateRegexIn(BaseModel):
    prompt: str = Field(min_length=1, max_length=2000)
    tableId: int | None = None
    groupTableId: int | None = None
    field: str = ""
    fieldType: str = ""
    fieldComment: str = ""
    negate: bool = False
    trimBeforeCheck: bool = True
    currentRegex: str = ""
    includeSamples: bool = False
    engineOverride: MonitorEngine | None = None
    thinking: bool = False


class MonitorScheduleIn(BaseModel):
    name: str
    enabled: bool = True
    triggerType: Literal["daily_times", "interval"] = "daily_times"
    dailyTimes: list[str] = Field(default_factory=list)
    intervalMinutes: int | None = None
    scopeType: Literal["all", "modules", "tables", "rules", "groups"] = "all"
    scopeIds: list = Field(default_factory=list)
    forceRefresh: bool = False


class MonitorScheduleUpdate(BaseModel):
    name: str | None = None
    enabled: bool | None = None
    triggerType: Literal["daily_times", "interval"] | None = None
    dailyTimes: list[str] | None = None
    intervalMinutes: int | None = None
    scopeType: Literal["all", "modules", "tables", "rules", "groups"] | None = None
    scopeIds: list | None = None
    forceRefresh: bool | None = None


class MonitorRunIn(BaseModel):
    ruleIds: list[int] | None = None
    module: MonitorModule | None = None
    tableId: int | None = None
    forceRefresh: bool = False


class MonitorGroupIn(BaseModel):
    name: str
    description: str = ""
    enabled: bool = True
    engineOverride: MonitorEngine | None = None


class MonitorGroupUpdate(BaseModel):
    name: str | None = None
    description: str | None = None
    enabled: bool | None = None
    engineOverride: MonitorEngine | None = None


class MonitorGroupTableIn(BaseModel):
    tableId: int | None = None
    datasetId: str | None = None
    primaryKeys: list[str] = Field(default_factory=list)
    ignoreBlankRows: bool | None = None
    filterSql: str = ""
    groupFilterSql: str = ""
    description: str = ""
    enabled: bool = True
    engineOverride: MonitorEngine | None = None


class MonitorGroupTableUpdate(BaseModel):
    enabled: bool | None = None
    engineOverride: MonitorEngine | None = None
    sortOrder: int | None = None
    filterSql: str | None = None


class MonitorGroupCheckIn(BaseModel):
    module: MonitorModule
    name: str | None = None
    fieldName: str | None = None
    enabled: bool = True
    engineOverride: MonitorEngine | None = None
    anomalyKind: str | None = None
    config: dict = Field(default_factory=dict)
    description: str = ""


class MonitorGroupCheckUpdate(BaseModel):
    name: str | None = None
    fieldName: str | None = None
    enabled: bool | None = None
    engineOverride: MonitorEngine | None = None
    anomalyKind: str | None = None
    config: dict | None = None
    description: str | None = None


class MonitorGroupBatchFieldsIn(BaseModel):
    formatSpec: dict | None = None
    missingValue: dict | None = None


class MonitorGroupTableMatrixIn(BaseModel):
    primaryKeyCheck: dict | None = None
    invalidCodeChecks: list[dict] = Field(default_factory=list)
    formatSpec: dict | None = None
    missingValue: dict | None = None
    contentLogicChecks: list[dict] = Field(default_factory=list)
    multiSourceDiffChecks: list[dict] = Field(default_factory=list)
    customSqlChecks: list[dict] | None = None


class MonitorGroupSqlPreviewIn(BaseModel):
    groupId: int
    groupTableId: int
    module: MonitorModule
    engineOverride: MonitorEngine | None = None
    config: dict = Field(default_factory=dict)


class MonitorGroupRunIn(BaseModel):
    checkIds: list[int] | None = None
    groupTableId: int | None = None
    forceRefresh: bool = False


@router.get("/monitor/settings")
async def monitor_get_settings(request: Request):
    return svc(request).monitor.get_settings()


@router.put("/monitor/settings")
async def monitor_update_settings(request: Request, body: MonitorSettingsIn):
    return svc(request).monitor.update_settings(body.model_dump(include=body.model_fields_set))


@router.get("/monitor/spark/status")
async def monitor_spark_status(request: Request):
    return svc(request).monitor.spark_status()


@router.get("/monitor/dashboard")
async def monitor_dashboard(request: Request, tableId: int | None = None, module: MonitorModule | None = None):
    return svc(request).monitor.dashboard(table_id=tableId, module=module)


@router.get("/monitor/tables")
async def monitor_list_tables(request: Request):
    return svc(request).monitor.list_tables()


@router.post("/monitor/tables")
async def monitor_create_table(request: Request, body: MonitorTableIn):
    return await svc(request).monitor.create_table(body.model_dump())


@router.put("/monitor/tables/{table_id}")
async def monitor_update_table(request: Request, table_id: int, body: MonitorTableUpdate):
    return svc(request).monitor.update_table(table_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/tables/{table_id}")
async def monitor_delete_table(request: Request, table_id: int, force: bool = False):
    svc(request).monitor.delete_table(table_id, force=force)
    return {"ok": True}


@router.post("/monitor/tables/{table_id}/refresh-schema")
async def monitor_refresh_table_schema(request: Request, table_id: int):
    return await svc(request).monitor.refresh_table_schema(table_id)


@router.post("/monitor/tables/{table_id}/sync-snapshot")
async def monitor_sync_table_snapshot(request: Request, table_id: int, force: bool = True):
    return await svc(request).monitor.sync_table_snapshot(table_id, force=force)


@router.get("/monitor/tables/{table_id}/sample-values")
async def monitor_sample_values(
    request: Request,
    table_id: int,
    field: str,
    limit: int = 200,
    engine: MonitorEngine | None = None,
    groupTableId: int | None = None,
):
    return await svc(request).monitor.sample_field_values(
        table_id, field, limit=limit, engine=engine, group_table_id=groupTableId
    )


@router.get("/monitor/standard-pks")
async def monitor_list_standard_pks(request: Request):
    return svc(request).monitor.list_standard_pks()


@router.post("/monitor/standard-pks/probe-sql")
async def monitor_probe_standard_pk_sql(request: Request, body: MonitorStandardPkProbeSqlIn):
    return await svc(request).monitor.probe_standard_pk_sql(body.model_dump())


@router.post("/monitor/standard-pks/validate")
async def monitor_validate_standard_pk(request: Request, body: MonitorStandardPkValidateIn):
    validation, _ = await svc(request).monitor.validate_standard_pk_payload(body.model_dump())
    return validation


@router.post("/monitor/standard-pks")
async def monitor_create_standard_pk(request: Request, body: MonitorStandardPkIn):
    return await svc(request).monitor.create_standard_pk(body.model_dump())


@router.put("/monitor/standard-pks/{std_pk_id}")
async def monitor_update_standard_pk(request: Request, std_pk_id: int, body: MonitorStandardPkUpdate):
    return await svc(request).monitor.update_standard_pk(std_pk_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/standard-pks/{std_pk_id}")
async def monitor_delete_standard_pk(request: Request, std_pk_id: int):
    svc(request).monitor.delete_standard_pk(std_pk_id)
    return {"ok": True}


@router.post("/monitor/standard-pks/{std_pk_id}/validate")
async def monitor_revalidate_standard_pk(request: Request, std_pk_id: int, forceRefresh: bool = False):
    return await svc(request).monitor.revalidate_standard_pk(std_pk_id, force_refresh=forceRefresh)


@router.post("/monitor/standard-pks/{std_pk_id}/refresh-schema")
async def monitor_refresh_standard_pk_schema(request: Request, std_pk_id: int):
    return await svc(request).monitor.refresh_standard_pk_schema(std_pk_id)


@router.post("/monitor/standard-pks/{std_pk_id}/sync-snapshot")
async def monitor_sync_standard_pk_snapshot(request: Request, std_pk_id: int, force: bool = True):
    return await svc(request).monitor.sync_standard_pk_snapshot(std_pk_id, force=force)


@router.get("/monitor/special-chars")
async def monitor_list_special_chars(request: Request):
    return svc(request).monitor.list_special_chars()


@router.post("/monitor/special-chars")
async def monitor_create_special_char(request: Request, body: SpecialCharIn):
    return svc(request).monitor.create_special_char(body.model_dump())


@router.put("/monitor/special-chars/{char_id}")
async def monitor_update_special_char(request: Request, char_id: int, body: SpecialCharUpdate):
    return svc(request).monitor.update_special_char(char_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/special-chars/{char_id}")
async def monitor_delete_special_char(request: Request, char_id: int):
    svc(request).monitor.delete_special_char(char_id)
    return {"ok": True}


@router.post("/monitor/special-chars/reset-defaults")
async def monitor_reset_special_chars(request: Request):
    return svc(request).monitor.reset_special_chars()


@router.get("/monitor/rules")
async def monitor_list_rules(request: Request, module: MonitorModule | None = None, tableId: int | None = None):
    return svc(request).monitor.list_rules(module=module, table_id=tableId)


@router.post("/monitor/rules")
async def monitor_create_rule(request: Request, body: MonitorRuleIn):
    return svc(request).monitor.create_rule(body.model_dump())


@router.post("/monitor/rules/preview-sql")
async def monitor_preview_sql(request: Request, body: MonitorSqlPreviewIn):
    return svc(request).monitor.preview_sql(body.model_dump())


@router.post("/monitor/custom-sql/probe")
async def monitor_probe_custom_sql(request: Request, body: MonitorCustomSqlProbeIn):
    return await svc(request).monitor.probe_custom_sql(body.model_dump())


@router.post("/monitor/custom-sql/test")
async def monitor_test_custom_sql(request: Request, body: MonitorCustomSqlTestIn):
    return await svc(request).monitor.test_custom_sql(body.model_dump())


@router.post("/monitor/validate-filter")
async def monitor_validate_filter(body: MonitorFilterValidateIn):
    try:
        normalized, stripped = validate_filter_sql_with_info(body.filterSql, body.label or "前置过滤条件")
        return {"valid": True, "normalized": normalized, "strippedLeadingAnd": stripped}
    except MonitorError as e:
        return {"valid": False, "error": e.message}


@router.post("/monitor/content-logic/generate-regex")
async def monitor_generate_regex(request: Request, body: MonitorGenerateRegexIn):
    state = svc(request)
    if not deepseek.get_credentials(state.db).get("apiKey"):
        raise AiError(
            "DEEPSEEK_NOT_CONFIGURED",
            "尚未配置 DeepSeek API Key，请先前往顶部「凭证管理」页面配置并保存",
            status=400,
        )

    table_name = ""
    field_name = body.field.strip()
    field_type = body.fieldType.strip()
    field_comment = body.fieldComment.strip()

    if body.tableId is not None:
        table = state.monitor.get_table(body.tableId)
        table_name = table.get("datasetName") or ""
        if field_name:
            col = next((c for c in (table.get("columns") or []) if c.get("name") == field_name), None)
            if col:
                if not field_type:
                    field_type = str(col.get("type") or "")
                if not field_comment:
                    field_comment = str(col.get("comment") or "")

    samples: list[dict] | None = None
    if body.includeSamples:
        if body.tableId is None or not field_name:
            raise AiError("SAMPLE_TARGET_REQUIRED", "勾选「附带字段样例值」前请先选择被监控表和监控字段", status=400)
        try:
            samples = await state.monitor.sample_field_values(
                body.tableId,
                field_name,
                limit=20,
                engine=body.engineOverride,
                group_table_id=body.groupTableId,
            )
        except (MonitorError, GuanError) as e:
            raise AiError(
                "SAMPLE_FAILED",
                f"拉取字段样例值失败（可取消勾选「附带字段样例值」后重试）：{e.message}",
                status=e.status,
            ) from None

    return await state.ai.generate_spark_regex(
        prompt=body.prompt,
        table_name=table_name,
        field=field_name,
        field_type=field_type,
        field_comment=field_comment,
        negate=body.negate,
        trim_before_check=body.trimBeforeCheck,
        current_regex=body.currentRegex,
        samples=samples,
        thinking=body.thinking,
    )


@router.get("/ai/logs")
async def ai_list_logs(request: Request, scene: str | None = None, limit: int = 50):
    return svc(request).ai.list_logs(scene=scene, limit=limit)


@router.put("/monitor/rules/{rule_id}")
async def monitor_update_rule(request: Request, rule_id: int, body: MonitorRuleUpdate):
    return svc(request).monitor.update_rule(rule_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/rules/{rule_id}")
async def monitor_delete_rule(request: Request, rule_id: int):
    svc(request).monitor.delete_rule(rule_id)
    return {"ok": True}


@router.get("/monitor/rules/{rule_id}/history")
async def monitor_rule_history(request: Request, rule_id: int, limit: int = 30):
    return svc(request).monitor.rule_history(rule_id, limit=limit)


@router.get("/monitor/schedules")
async def monitor_list_schedules(request: Request):
    return svc(request).monitor.list_schedules()


@router.post("/monitor/schedules")
async def monitor_create_schedule(request: Request, body: MonitorScheduleIn):
    return svc(request).monitor.create_schedule(body.model_dump())


@router.put("/monitor/schedules/{schedule_id}")
async def monitor_update_schedule(request: Request, schedule_id: int, body: MonitorScheduleUpdate):
    return svc(request).monitor.update_schedule(schedule_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/schedules/{schedule_id}")
async def monitor_delete_schedule(request: Request, schedule_id: int):
    svc(request).monitor.delete_schedule(schedule_id)
    return {"ok": True}


@router.post("/monitor/schedules/{schedule_id}/run")
async def monitor_run_schedule(request: Request, schedule_id: int):
    return svc(request).monitor.run_schedule_now(schedule_id)


@router.post("/monitor/runs")
async def monitor_start_run(request: Request, body: MonitorRunIn):
    m = svc(request).monitor
    rule_ids, label = m.resolve_run_targets(rule_ids=body.ruleIds, module=body.module, table_id=body.tableId)
    return m.start_run(rule_ids=rule_ids, trigger_type="manual", scope_label=label, force_refresh=body.forceRefresh)


@router.get("/monitor/runs")
async def monitor_list_runs(request: Request, limit: int = 50):
    return svc(request).monitor.list_runs(limit=limit)


@router.get("/monitor/runs/{run_id}")
async def monitor_get_run(request: Request, run_id: int):
    return svc(request).monitor.get_run(run_id)


@router.get("/monitor/results/{result_id}")
async def monitor_get_result(request: Request, result_id: int):
    return svc(request).monitor.get_result(result_id)


@router.get("/monitor/results/{result_id}/csv")
async def monitor_export_result_csv(request: Request, result_id: int):
    content, filename = svc(request).monitor.export_result_csv(result_id)
    from urllib.parse import quote
    headers = {
        "Content-Disposition": (
            f'attachment; filename="monitor_result_{result_id}.csv"; filename*=UTF-8\'\'{quote(filename)}'
        )
    }
    return Response(content=content.encode("utf-8"), media_type="text/csv; charset=utf-8", headers=headers)


# ---- monitor groups (监控组) ----
@router.get("/monitor/groups")
async def monitor_list_groups(request: Request):
    return svc(request).monitor.list_groups()


@router.post("/monitor/groups")
async def monitor_create_group(request: Request, body: MonitorGroupIn):
    return svc(request).monitor.create_group(body.model_dump())


@router.get("/monitor/groups/{group_id}")
async def monitor_get_group(request: Request, group_id: int):
    return svc(request).monitor.get_group(group_id)


@router.get("/monitor/groups/{group_id}/export-html")
async def monitor_export_group_overview_html(
    request: Request,
    group_id: int,
    detailLimit: int = 500,
    includeHistory: bool = True,
):
    from urllib.parse import quote
    from .services.monitor_html import export_group_overview_html

    content, filename = export_group_overview_html(
        svc(request).monitor,
        group_id,
        detail_limit=detailLimit,
        include_history=includeHistory,
    )
    headers = {
        "Content-Disposition": (
            f'attachment; filename="monitor_group_{group_id}_overview.html"; filename*=UTF-8\'\'{quote(filename)}'
        )
    }
    return Response(content=content.encode("utf-8"), media_type="text/html; charset=utf-8", headers=headers)


@router.put("/monitor/groups/{group_id}")
async def monitor_update_group(request: Request, group_id: int, body: MonitorGroupUpdate):
    return svc(request).monitor.update_group(group_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/groups/{group_id}")
async def monitor_delete_group(request: Request, group_id: int):
    svc(request).monitor.delete_group(group_id)
    return {"ok": True}


@router.post("/monitor/groups/{group_id}/tables")
async def monitor_add_group_table(request: Request, group_id: int, body: MonitorGroupTableIn):
    return await svc(request).monitor.add_group_table(group_id, body.model_dump())


@router.put("/monitor/groups/{group_id}/tables/{group_table_id}")
async def monitor_update_group_table(request: Request, group_id: int, group_table_id: int, body: MonitorGroupTableUpdate):
    return svc(request).monitor.update_group_table(group_id, group_table_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/groups/{group_id}/tables/{group_table_id}")
async def monitor_remove_group_table(request: Request, group_id: int, group_table_id: int):
    return svc(request).monitor.remove_group_table(group_id, group_table_id)


@router.put("/monitor/groups/{group_id}/tables/{group_table_id}/batch-fields")
async def monitor_save_group_table_batch_fields(
    request: Request,
    group_id: int,
    group_table_id: int,
    body: MonitorGroupBatchFieldsIn,
):
    return svc(request).monitor.save_group_table_batch_fields(
        group_id, group_table_id, body.model_dump(include=body.model_fields_set)
    )


@router.put("/monitor/groups/{group_id}/tables/{group_table_id}/matrix")
async def monitor_save_group_table_matrix(
    request: Request,
    group_id: int,
    group_table_id: int,
    body: MonitorGroupTableMatrixIn,
):
    return svc(request).monitor.save_group_table_matrix(group_id, group_table_id, body.model_dump())


@router.post("/monitor/groups/{group_id}/tables/{group_table_id}/checks")
async def monitor_create_group_check(
    request: Request,
    group_id: int,
    group_table_id: int,
    body: MonitorGroupCheckIn,
):
    return svc(request).monitor.create_group_check(group_id, group_table_id, body.model_dump())


@router.put("/monitor/group-checks/{check_id}")
async def monitor_update_group_check(request: Request, check_id: int, body: MonitorGroupCheckUpdate):
    return svc(request).monitor.update_group_check(check_id, body.model_dump(include=body.model_fields_set))


@router.delete("/monitor/group-checks/{check_id}")
async def monitor_delete_group_check(request: Request, check_id: int):
    return svc(request).monitor.delete_group_check(check_id)


@router.post("/monitor/groups/preview-sql")
async def monitor_preview_group_check_sql(request: Request, body: MonitorGroupSqlPreviewIn):
    return svc(request).monitor.preview_group_check_sql(body.model_dump())


@router.post("/monitor/groups/{group_id}/runs")
async def monitor_start_group_run(request: Request, group_id: int, body: MonitorGroupRunIn):
    return svc(request).monitor.start_group_run(
        group_id,
        check_ids=body.checkIds,
        group_table_id=body.groupTableId,
        trigger_type="manual",
        force_refresh=body.forceRefresh,
    )


@router.get("/monitor/groups/{group_id}/runs")
async def monitor_list_single_group_runs(request: Request, group_id: int, limit: int = 50):
    return svc(request).monitor.list_group_runs(group_id=group_id, limit=limit)


@router.get("/monitor/group-runs")
async def monitor_list_group_runs(request: Request, groupId: int | None = None, limit: int = 50):
    return svc(request).monitor.list_group_runs(group_id=groupId, limit=limit)


@router.get("/monitor/group-runs/{run_id}")
async def monitor_get_group_run(request: Request, run_id: int):
    return svc(request).monitor.get_group_run(run_id)


@router.get("/monitor/group-checks/{check_id}/history")
async def monitor_group_check_history(request: Request, check_id: int, limit: int = 30):
    return svc(request).monitor.group_check_history(check_id, limit=limit)


@router.get("/monitor/group-results/{result_id}")
async def monitor_get_group_result(request: Request, result_id: int):
    return svc(request).monitor.get_group_result(result_id)


@router.get("/monitor/group-results/{result_id}/csv")
async def monitor_export_group_result_csv(request: Request, result_id: int):
    content, filename = svc(request).monitor.export_group_result_csv(result_id)
    from urllib.parse import quote
    headers = {
        "Content-Disposition": (
            f'attachment; filename="monitor_group_result_{result_id}.csv"; filename*=UTF-8\'\'{quote(filename)}'
        )
    }
    return Response(content=content.encode("utf-8"), media_type="text/csv; charset=utf-8", headers=headers)


# ---- monitor group AI dashboards (监控组 AI 生成监控看板) ----
class AiDashboardCreateIn(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    description: str = Field(default="", max_length=500)
    model: str = "deepseek-flash"
    reasoningEffort: str = "high"


class AiDashboardUpdateIn(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    description: str | None = Field(default=None, max_length=500)
    draftHtml: str | None = None
    draftCss: str | None = None
    draftJs: str | None = None
    lastModel: str | None = None
    lastReasoningEffort: str | None = None


class AiDashboardGenerateIn(BaseModel):
    prompt: str = Field(min_length=1, max_length=8000)
    model: str = "deepseek-flash"
    reasoningEffort: str = "high"
    currentHtml: str | None = None
    currentCss: str | None = None
    currentJs: str | None = None


class AiDashboardSaveVersionIn(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    note: str = Field(default="", max_length=300)
    html: str | None = None
    css: str | None = None
    js: str | None = None


@router.get("/monitor/ai-dashboard/models")
async def monitor_ai_dashboard_models():
    return get_supported_models_meta()


@router.get("/monitor/groups/{group_id}/ai-dashboard-data")
async def monitor_group_ai_dashboard_data(
    request: Request,
    group_id: int,
    detailLimit: int = Query(default=500, ge=0, le=2000),
):
    return svc(request).ai_dashboards.build_group_dashboard_data(group_id, detail_limit=detailLimit)


@router.get("/monitor/groups/{group_id}/ai-dashboards")
async def monitor_list_group_ai_dashboards(request: Request, group_id: int):
    return svc(request).ai_dashboards.list_dashboards(group_id)


@router.post("/monitor/groups/{group_id}/ai-dashboards")
async def monitor_create_group_ai_dashboard(request: Request, group_id: int, body: AiDashboardCreateIn):
    return svc(request).ai_dashboards.create_dashboard(
        group_id,
        name=body.name,
        description=body.description,
        model=body.model,
        reasoning_effort=body.reasoningEffort,
    )


@router.get("/monitor/ai-dashboards/{dashboard_id}")
async def monitor_get_ai_dashboard(request: Request, dashboard_id: int):
    return svc(request).ai_dashboards.get_dashboard(dashboard_id)


@router.patch("/monitor/ai-dashboards/{dashboard_id}")
async def monitor_update_ai_dashboard(request: Request, dashboard_id: int, body: AiDashboardUpdateIn):
    return svc(request).ai_dashboards.update_dashboard(
        dashboard_id,
        body.model_dump(include=body.model_fields_set),
    )


@router.delete("/monitor/ai-dashboards/{dashboard_id}")
async def monitor_delete_ai_dashboard(request: Request, dashboard_id: int):
    svc(request).ai_dashboards.delete_dashboard(dashboard_id)
    return {"ok": True}


@router.post("/monitor/ai-dashboards/{dashboard_id}/generate")
async def monitor_generate_ai_dashboard(request: Request, dashboard_id: int, body: AiDashboardGenerateIn):
    dash_svc = svc(request).ai_dashboards
    # Validate upfront before opening SSE stream so 400/404 errors return normal JSON responses.
    dash_svc.validate_generate_request(
        dashboard_id,
        prompt=body.prompt,
        model=body.model,
        reasoning_effort=body.reasoningEffort,
    )
    return StreamingResponse(
        dash_svc.stream_generate(
            dashboard_id,
            prompt=body.prompt,
            model=body.model,
            reasoning_effort=body.reasoningEffort,
            current_html=body.currentHtml,
            current_css=body.currentCss,
            current_js=body.currentJs,
        ),
        media_type="text/event-stream; charset=utf-8",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/monitor/ai-dashboards/{dashboard_id}/versions")
async def monitor_save_ai_dashboard_version(request: Request, dashboard_id: int, body: AiDashboardSaveVersionIn):
    return svc(request).ai_dashboards.save_version(
        dashboard_id,
        name=body.name,
        note=body.note,
        html=body.html,
        css=body.css,
        js=body.js,
    )


@router.get("/monitor/ai-dashboards/{dashboard_id}/versions/{version_id}")
async def monitor_get_ai_dashboard_version(request: Request, dashboard_id: int, version_id: int):
    return svc(request).ai_dashboards.get_version(dashboard_id, version_id)


@router.post("/monitor/ai-dashboards/{dashboard_id}/versions/{version_id}/restore")
async def monitor_restore_ai_dashboard_version(request: Request, dashboard_id: int, version_id: int):
    return svc(request).ai_dashboards.restore_version(dashboard_id, version_id)


@router.post("/monitor/ai-dashboards/{dashboard_id}/messages/{message_id}/restore")
async def monitor_restore_ai_dashboard_message(request: Request, dashboard_id: int, message_id: int):
    return svc(request).ai_dashboards.restore_message(dashboard_id, message_id)


# ---- common tables (常用表管理) ----
class CommonTableCreateIn(BaseModel):
    datasetId: str | None = None
    datasetIds: list[str] = Field(default_factory=list)
    enabled: bool = True
    triggerType: Literal["daily_times", "interval"] | None = None
    dailyTimes: list[str] | None = None
    intervalMinutes: int | None = None
    syncNow: bool = True


class CommonTableUpdateIn(BaseModel):
    enabled: bool | None = None
    triggerType: Literal["daily_times", "interval"] | None = None
    dailyTimes: list[str] | None = None
    intervalMinutes: int | None = None


class CommonTableSyncIn(BaseModel):
    forceRefresh: bool = False


class CommonTableSyncAllIn(BaseModel):
    forceRefresh: bool = False
    onlyDue: bool = False


class CommonTableSettingsIn(BaseModel):
    maxLocalRows: int | None = None
    autoStartSpark: bool | None = None
    defaultTriggerType: Literal["daily_times", "interval"] | None = None
    defaultDailyTimes: list[str] | None = None
    defaultIntervalMinutes: int | None = None


@router.get("/common-tables")
async def list_common_tables(request: Request):
    return svc(request).common_tables.overview()


@router.post("/common-tables")
async def create_common_tables(request: Request, body: CommonTableCreateIn):
    ids = list(body.datasetIds)
    if body.datasetId:
        ids.insert(0, body.datasetId)
    return await svc(request).common_tables.create_tables(
        ids,
        enabled=body.enabled,
        trigger_type=body.triggerType,
        daily_times=body.dailyTimes,
        interval_minutes=body.intervalMinutes,
        sync_now=body.syncNow,
    )


@router.put("/common-tables/settings")
async def update_common_table_settings(request: Request, body: CommonTableSettingsIn):
    return svc(request).common_tables.update_settings(body.model_dump(include=body.model_fields_set))


@router.get("/common-tables/logs")
async def list_common_table_logs(request: Request, limit: int = 80, tableId: int | None = None):
    return svc(request).common_tables.list_logs(limit=limit, common_table_id=tableId)


@router.post("/common-tables/sync-all")
async def sync_all_common_tables(request: Request, body: CommonTableSyncAllIn):
    return svc(request).common_tables.trigger_sync_all(
        force_refresh=body.forceRefresh,
        only_due=body.onlyDue,
        trigger_type="manual",
    )


@router.put("/common-tables/{table_id}")
async def update_common_table(request: Request, table_id: int, body: CommonTableUpdateIn):
    return svc(request).common_tables.update_table(table_id, body.model_dump(include=body.model_fields_set))


@router.delete("/common-tables/{table_id}")
async def delete_common_table(request: Request, table_id: int, dropSnapshot: bool = False):
    await svc(request).common_tables.delete_table(table_id, drop_snapshot=dropSnapshot)
    return {"ok": True}


@router.post("/common-tables/{table_id}/sync")
async def sync_common_table(request: Request, table_id: int, body: CommonTableSyncIn = CommonTableSyncIn()):
    return svc(request).common_tables.trigger_sync(
        table_id,
        force_refresh=body.forceRefresh,
        trigger_type="manual",
    )


# ---- performance analysis (性能分析) ----
class PerfSyncIn(BaseModel):
    dirPrefix: str = ""
    force: bool = False


class PerfPrepareInputIn(BaseModel):
    mode: Literal["full", "sample"] = "sample"
    sampleLimit: int = 5000
    filterSql: str = ""
    forceRefresh: bool = False


class PerfRunIn(BaseModel):
    flowId: str
    mode: Literal["explain", "profile"] = "explain"
    includeOnlineHistory: bool = True
    outputId: str | None = None


class PerfQuickAuditIn(BaseModel):
    dirPrefix: str = ""


class PerfBatchExplainIn(BaseModel):
    flowIds: list[str] = Field(default_factory=list)


class PerfProbeRunIn(BaseModel):
    probeIds: list[str] | None = None
    forceRefresh: bool = False


class PerfDownstreamBatchIn(BaseModel):
    flowIds: list[str] | None = None
    days: int = 7
    limit: int = 30
    forceRefresh: bool = False


class PerfOwnerSyncIn(BaseModel):
    forceDingtalk: bool = True


class PerfOwnerUpdateIn(BaseModel):
    mode: Literal["dingtalk", "custom", "reset"]
    dingUserId: str | None = None
    displayName: str | None = None
    deptPath: str | None = None
    title: str | None = None
    manualNote: str = ""


@router.get("/perf/overview")
async def perf_overview(request: Request):
    return await svc(request).perf.overview()


@router.get("/perf/rankings")
async def perf_rankings(request: Request, days: int = 7, refresh: bool = False):
    return await svc(request).perf.get_unified_rankings(days=days, refresh=refresh)


@router.get("/perf/owners/status")
def perf_owners_status(request: Request):
    return svc(request).perf.owner_sync_job.status()


@router.post("/perf/owners/sync")
async def perf_owners_sync(request: Request, body: PerfOwnerSyncIn = PerfOwnerSyncIn()):
    return svc(request).perf.owner_sync_job.start(force_dingtalk=body.forceDingtalk)


@router.get("/perf/owners")
def perf_owners_list(request: Request):
    return svc(request).perf.list_owners()


@router.get("/perf/owners/dingtalk-search")
async def perf_owners_dingtalk_search(request: Request, q: str = ""):
    try:
        items = await svc(request).perf.search_dingtalk_owners(q)
        return {"items": items, "error": None}
    except dingtalk.DingtalkError as e:
        return {"items": [], "error": e.message}


@router.put("/perf/owners/{owner_key:path}")
async def perf_owner_update(request: Request, owner_key: str, body: PerfOwnerUpdateIn):
    return await svc(request).perf.update_owner(
        owner_key,
        mode=body.mode,
        ding_user_id=body.dingUserId,
        display_name=body.displayName,
        dept_path=body.deptPath,
        title=body.title,
        manual_note=body.manualNote,
    )


@router.get("/perf/tasks/{task_id}/error")
async def perf_task_error(
    request: Request,
    task_id: str,
    flowId: str = "",
    status: str = "",
    refresh: bool = False,
):
    return await svc(request).perf.get_task_error(
        task_id,
        flow_id=flowId,
        task_status=status,
        refresh=refresh,
    )


@router.get("/perf/etls/{flow_id}/downstream")
async def perf_etl_downstream(request: Request, flow_id: str, refresh: bool = False):
    return await svc(request).perf.get_etl_downstream(flow_id, refresh=refresh)


@router.post("/perf/writeback/sync")
async def perf_writeback_sync(request: Request):
    return await svc(request).perf.sync_writeback(force=True)


@router.get("/perf/etls/{flow_id}/audit-history")
async def perf_etl_audit_history(request: Request, flow_id: str, refresh: bool = False):
    return await svc(request).perf.get_etl_audit_history(flow_id, refresh=refresh)


@router.get("/perf/downstream/batch")
def perf_downstream_batch_status(request: Request):
    return svc(request).perf.downstream_batch_job.status()


@router.post("/perf/downstream/batch")
async def perf_downstream_batch_start(request: Request, body: PerfDownstreamBatchIn = PerfDownstreamBatchIn()):
    return svc(request).perf.start_downstream_batch(
        body.flowIds,
        days=body.days,
        limit=body.limit,
        force_refresh=body.forceRefresh,
    )


@router.get("/perf/leaderboard")
async def perf_leaderboard(request: Request, days: int = 7, refresh: bool = False):
    return await svc(request).perf.get_slow_leaderboard(days=days, refresh=refresh)


@router.get("/perf/quick-audit")
def perf_quick_audit_list(request: Request, dirPrefix: str = "", filter: str = "all", q: str = ""):
    return svc(request).perf.list_quick_audit(dir_prefix=dirPrefix, filter_mode=filter, q_text=q)


@router.post("/perf/quick-audit")
async def perf_quick_audit_start(request: Request, body: PerfQuickAuditIn = PerfQuickAuditIn()):
    return svc(request).perf.start_quick_audit(body.dirPrefix)


@router.get("/perf/batch-explain")
def perf_batch_explain_status(request: Request):
    return svc(request).perf.batch_explain_job.status()


@router.post("/perf/batch-explain")
async def perf_batch_explain_start(request: Request, body: PerfBatchExplainIn):
    return svc(request).perf.start_batch_explain(body.flowIds)


@router.get("/perf/sync")
def perf_sync_status(request: Request):
    return svc(request).perf.sync_job.status()


@router.post("/perf/sync")
async def perf_sync_start(request: Request, body: PerfSyncIn = PerfSyncIn()):
    return svc(request).perf.sync_job.start(body.dirPrefix, force=body.force)


@router.get("/perf/etls")
def perf_list_etls(request: Request, q: str = "", filter: str = "all"):
    return svc(request).perf.list_etls(q_text=q, filter_mode=filter)


@router.get("/perf/etls/{flow_id}")
async def perf_etl_detail(request: Request, flow_id: str, refresh: bool = False):
    return await svc(request).perf.get_etl_detail(flow_id, refresh=refresh)


@router.get("/perf/etls/{flow_id}/online-history")
async def perf_etl_online_history(request: Request, flow_id: str, days: int = 14, refresh: bool = False):
    return await svc(request).perf.get_online_history(flow_id, days=days, refresh=refresh)


@router.post("/perf/inputs/{ds_id}/prepare")
async def perf_prepare_input(request: Request, ds_id: str, body: PerfPrepareInputIn = PerfPrepareInputIn()):
    return await svc(request).perf.prepare_input(
        ds_id,
        mode=body.mode,
        sample_limit=body.sampleLimit,
        filter_sql=body.filterSql,
        force_refresh=body.forceRefresh,
    )


@router.get("/perf/runs")
def perf_list_runs(request: Request, flowId: str | None = None, limit: int = 30):
    return svc(request).perf.list_runs(flow_id=flowId, limit=limit)


@router.post("/perf/runs")
async def perf_start_run(request: Request, body: PerfRunIn):
    return await svc(request).perf.start_run(
        body.flowId,
        mode=body.mode,
        include_online_history=body.includeOnlineHistory,
        target_output_id=body.outputId,
    )


@router.get("/perf/runs/{run_id}")
def perf_get_run(request: Request, run_id: int):
    return svc(request).perf.get_run(run_id)


@router.post("/perf/runs/{run_id}/probes")
async def perf_run_probes(request: Request, run_id: int, body: PerfProbeRunIn = PerfProbeRunIn()):
    return await svc(request).perf.run_probes(
        run_id,
        probe_ids=body.probeIds,
        force_refresh=body.forceRefresh,
    )


@router.delete("/perf/runs/{run_id}")
def perf_delete_run(request: Request, run_id: int):
    svc(request).perf.delete_run(run_id)
    return {"ok": True}
