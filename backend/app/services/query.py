import json
import time
from typing import Any

from ..config import MAX_ROWS
from ..db import Database, now
from ..guan.client import GuanClient, GuanError
from .monitor_sql import MonitorError
from .resolver import ResolveError, resolve, rewrite_for_local_spark, strip_sql

INT_TYPES = {"INT", "LONG", "SHORT", "BYTE", "INTEGER", "BIGINT", "SMALLINT", "TINYINT"}
FLOAT_TYPES = {"DOUBLE", "FLOAT", "DECIMAL"}


def unwrap(body) -> dict:
    """The SQL endpoint reports success as an ILLEGAL_JSON_RES error with the real JSON embedded."""
    if isinstance(body, dict) and "preview" in body:
        return body
    if isinstance(body, dict) and isinstance(body.get("response"), dict) and "preview" in body["response"]:
        return body["response"]
    if isinstance(body, dict) and body.get("error_code") == "ILLEGAL_JSON_RES":
        msg = body.get("error_message") or ""
        start = msg.find("{")
        try:
            inner = json.loads(msg[start:]) if start >= 0 else None
        except ValueError:
            inner = None
        if isinstance(inner, dict) and "preview" in inner:
            return inner
    if isinstance(body, dict) and (body.get("error_message") or body.get("error")):
        err = body.get("error")
        msg = body.get("error_message") or (err.get("message") if isinstance(err, dict) else None)
        raise GuanError("QUERY_ERROR", msg or "查询失败", 400)
    raise GuanError("INVALID_RESPONSE", "查询返回格式无法识别")


def convert(value, fd_type: str):
    if value is None:
        return None
    try:
        if fd_type in INT_TYPES:
            return int(value)
        if fd_type in FLOAT_TYPES:
            return float(value)
    except (TypeError, ValueError):
        pass
    return value


def page_sql(sql: str, offset: int) -> str:
    sql = strip_sql(sql)
    if offset <= 0:
        return sql
    return f"SELECT * FROM (\n{sql}\n) __dv_page LIMIT {MAX_ROWS} OFFSET {offset}"


class QueryService:
    def __init__(self, client: GuanClient, db: Database, spark: Any = None, common_tables: Any = None):
        self.client, self.db = client, db
        self.spark = spark
        self.common_tables = common_tables

    async def run(
        self,
        sql: str,
        bindings: dict[str, str],
        offset: int = 0,
        engine: str = "auto",
    ) -> dict:
        sql = strip_sql(sql)
        started = time.monotonic()
        inputs: list[str] = []
        engine_used = "guan_sql"
        fallback_reason: str | None = None
        local_tables: list[dict[str, Any]] = []
        try:
            if not sql:
                raise ResolveError("EMPTY", "SQL 为空")
            inputs, resolved = resolve(sql, bindings, self.db)
            use_local = False
            local_sql: str | None = None
            if engine == "guan_sql":
                fallback_reason = "manual"
            elif self.spark is not None and self.common_tables is not None and inputs:
                all_ready, reason, snaps = await self.common_tables.check_all_ready_for_local(inputs)
                if all_ready:
                    local_sql = rewrite_for_local_spark(sql, resolved)
                    if local_sql:
                        use_local = True
                        local_tables = [
                            {
                                "datasetId": ds_id,
                                "datasetName": snap["datasetName"],
                                "sparkTable": snap["sparkTable"],
                                "syncedAt": snap["syncedAt"],
                            }
                            for ds_id, snap in snaps.items()
                        ]
                    else:
                        fallback_reason = "sql_unsupported"
                else:
                    fallback_reason = reason

            if use_local and local_sql is not None:
                engine_used = "spark_local"
                auto_start = self.common_tables.get_settings().get("autoStartSpark", True)
                try:
                    columns, rows, truncated = await self.spark.execute_arbitrary_query(
                        local_sql,
                        inputs,
                        offset=offset,
                        limit=MAX_ROWS,
                        auto_start_spark=auto_start,
                    )
                except MonitorError as e:
                    raise GuanError("QUERY_ERROR", e.message, e.status) from None
                elapsed = (
                    self._log(sql, inputs, "ok", len(rows), truncated, started, None, engine_used=engine_used)
                    if offset == 0
                    else int((time.monotonic() - started) * 1000)
                )
                return {
                    "columns": columns,
                    "rows": rows,
                    "offset": offset,
                    "truncated": truncated,
                    "elapsedMs": elapsed,
                    "datasets": resolved,
                    "engineUsed": engine_used,
                    "fallbackReason": None,
                    "localTables": local_tables,
                }

            body = await self._post(page_sql(sql, offset), inputs)
            data = unwrap(body)
        except (ResolveError, GuanError) as e:
            # An ambiguous name is a prompt to pick a dataset, not a failed run.
            if offset == 0 and getattr(e, "code", None) != "AMBIGUOUS":
                self._log(sql, inputs, "error", None, None, started, e.message, engine_used=engine_used)
            raise
        columns = [{"name": c.get("name"), "type": c.get("fdType")} for c in data.get("columns") or []]
        types = [c["type"] for c in columns]
        rows = [[convert(v, t) for v, t in zip(r, types)] for r in data.get("preview") or []]
        truncated = bool(data.get("isTruncated")) or len(rows) >= MAX_ROWS
        elapsed = (
            self._log(sql, inputs, "ok", len(rows), truncated, started, None, engine_used=engine_used)
            if offset == 0
            else int((time.monotonic() - started) * 1000)
        )
        return {
            "columns": columns,
            "rows": rows,
            "offset": offset,
            "truncated": truncated,
            "elapsedMs": elapsed,
            "datasets": resolved,
            "engineUsed": engine_used,
            "fallbackReason": fallback_reason,
            "localTables": [],
        }

    async def _post(self, sql: str, inputs: list[str]):
        # Query errors come back as HTTP 500 with a JSON body; surface the Spark message instead of a status code.
        try:
            resp = await self.client.request("POST", "/api/data-source/execute-sql-query",
                                             {"query": sql, "inputs": inputs}, timeout=600)
        except GuanError as e:
            if e.code == "GUAN_ERROR":
                raise GuanError("QUERY_ERROR", e.message, 400) from None
            raise
        try:
            return resp.json()
        except ValueError:
            raise GuanError("INVALID_RESPONSE", "查询返回的内容不是有效 JSON") from None

    def _log(self, sql, inputs, status, row_count, truncated, started, error, *, engine_used: str = "guan_sql") -> int:
        elapsed = int((time.monotonic() - started) * 1000)
        self.db.execute(
            "INSERT INTO query_history(sql, ds_ids, status, row_count, truncated, elapsed_ms, error, engine_used, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                sql,
                json.dumps(inputs),
                status,
                row_count,
                None if truncated is None else int(truncated),
                elapsed,
                error,
                engine_used,
                now(),
            ),
        )
        return elapsed
