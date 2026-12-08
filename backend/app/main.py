import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .api import router
from .config import DB_PATH, FRONTEND_DIST
from .db import Database
from .guan.auth import AuthManager
from .guan.client import GuanClient, GuanError
from .services.ai import AiError, AiService
from .services.ai_dashboard import AiDashboardService
from .services.catalog import Catalog
from .services.common_tables import CommonTableError, CommonTableService
from .services.docs import DocError, DocService
from .services.etl_sql import EtlSqlJob
from .services.exports import ExportService
from .services.field_index import FieldIndex
from .services.models import ModelError, ModelService
from .services.monitor import MonitorService
from .services.monitor_spark import MonitorSparkEngine
from .services.monitor_sql import MonitorError
from .services.perf import PerfError, PerfService
from .services.query import QueryService
from .services.resolver import ResolveError


async def initial_sync(catalog: Catalog):
    if catalog.info()["count"]:
        return
    try:
        await catalog.sync()
    except GuanError:
        pass  # not logged in yet; the UI offers a manual sync


@asynccontextmanager
async def lifespan(app: FastAPI):
    client = app.state.client if hasattr(app.state, "client") else GuanClient()
    db = app.state.db if hasattr(app.state, "db") else Database(DB_PATH)
    app.state.client, app.state.db = client, db
    app.state.auth = AuthManager(client)
    app.state.catalog = Catalog(client, db)
    app.state.query = QueryService(client, db)
    app.state.spark = app.state.spark if hasattr(app.state, "spark") else MonitorSparkEngine(client, db, app.state.query)
    app.state.common_tables = CommonTableService(client, db, app.state.spark)
    app.state.query.spark = app.state.spark
    app.state.query.common_tables = app.state.common_tables
    app.state.exports = ExportService(client, db)
    app.state.field_index = FieldIndex(client, db, app.state.catalog)
    app.state.etl_sql = EtlSqlJob(client, db)
    app.state.models = ModelService(db)
    app.state.models.seed()
    app.state.docs = DocService(db)
    app.state.docs.seed()
    app.state.ai = AiService(db)
    app.state.monitor = MonitorService(
        client,
        db,
        app.state.catalog,
        app.state.query,
        spark_engine=app.state.spark,
        common_tables=app.state.common_tables,
    )
    app.state.ai_dashboards = AiDashboardService(db, app.state.monitor, app.state.ai)
    app.state.perf = PerfService(
        client,
        db,
        app.state.catalog,
        app.state.query,
        app.state.spark,
    )
    app.state.monitor.seed()
    app.state.monitor.start_scheduler()
    app.state.common_tables.start()
    sync = asyncio.create_task(initial_sync(app.state.catalog))
    yield
    sync.cancel()
    await app.state.perf.stop()
    await app.state.common_tables.stop()
    await app.state.monitor.stop()
    await client.close()


def create_app() -> FastAPI:
    app = FastAPI(
        title="datavenue",
        lifespan=lifespan,
        docs_url="/api/swagger",
        redoc_url="/api/redoc",
        openapi_url="/api/openapi.json",
    )
    app.include_router(router)

    @app.exception_handler(GuanError)
    async def guan_error(_: Request, e: GuanError):
        return JSONResponse({"code": e.code, "message": e.message, **e.details}, status_code=e.status)

    @app.exception_handler(ResolveError)
    async def resolve_error(_: Request, e: ResolveError):
        return JSONResponse({"code": e.code, "message": e.message, **e.details}, status_code=400)

    @app.exception_handler(ModelError)
    async def model_error(_: Request, e: ModelError):
        return JSONResponse({"code": e.code, "message": e.message}, status_code=e.status)

    @app.exception_handler(DocError)
    async def doc_error(_: Request, e: DocError):
        return JSONResponse({"code": e.code, "message": e.message}, status_code=e.status)

    @app.exception_handler(MonitorError)
    async def monitor_error(_: Request, e: MonitorError):
        return JSONResponse({"code": e.code, "message": e.message, **e.details}, status_code=e.status)

    @app.exception_handler(AiError)
    async def ai_error(_: Request, e: AiError):
        return JSONResponse({"code": e.code, "message": e.message, **e.details}, status_code=e.status)

    @app.exception_handler(CommonTableError)
    async def common_table_error(_: Request, e: CommonTableError):
        return JSONResponse({"code": e.code, "message": e.message, **e.details}, status_code=e.status)

    @app.exception_handler(PerfError)
    async def perf_error(_: Request, e: PerfError):
        return JSONResponse({"code": e.code, "message": e.message, **e.details}, status_code=e.status)

    if FRONTEND_DIST.exists():
        app.mount("/assets", StaticFiles(directory=FRONTEND_DIST / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        async def spa(path: str):
            if path == "api" or path.startswith("api/"):
                raise HTTPException(404)
            f =(FRONTEND_DIST / path).resolve()
            inside = f.is_relative_to(FRONTEND_DIST.resolve())
            return FileResponse(f if path and inside and f.is_file() else FRONTEND_DIST / "index.html")

    return app


app = create_app()
