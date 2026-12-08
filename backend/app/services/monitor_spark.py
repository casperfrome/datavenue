"""Dual-channel Spark SQL execution for data monitoring.

1. `spark_local` (default): syncs Guandata datasets into an isolated Hive database
   `monitor_db` via CSV -> Parquet (mirroring `guandata-inspect`), reusing cached
   Parquet snapshots whenever Guandata's `utime`/`version`/schema have not changed,
   and reads results losslessly via `base64(to_json(named_struct(...)))`.
2. `guan_sql` (optional override): executes the compiled Spark SQL directly on
   Guandata's `POST /api/data-source/execute-sql-query` endpoint.
"""
from __future__ import annotations

import asyncio
import base64
import csv
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from contextlib import asynccontextmanager, AsyncExitStack, nullcontext
from datetime import datetime
from pathlib import Path
from typing import Any

from ..config import MONITOR_SPARK_DIR, SPARK_LOCAL_BIN
from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .monitor_sql import MonitorError, q_ident, spark_table_name
from .query import QueryService, convert, unwrap

MAX_LOCAL_ROWS = 500_000
DEFAULT_MAX_LOCAL_ROWS = MAX_LOCAL_ROWS
EXPORT_POLL_SECONDS = 1.5
EXPORT_TIMEOUT_SECONDS = 300
SPARK_QUERY_TIMEOUT = 180
MONITOR_DB = "monitor_db"

TYPE_MAP = {
    "STRING": "string",
    "VARCHAR": "string",
    "CHAR": "string",
    "TEXT": "string",
    "BOOL": "boolean",
    "BOOLEAN": "boolean",
    "BYTE": "tinyint",
    "TINYINT": "tinyint",
    "SHORT": "smallint",
    "SMALLINT": "smallint",
    "INT": "int",
    "INTEGER": "int",
    "LONG": "bigint",
    "BIGINT": "bigint",
    "FLOAT": "float",
    "DOUBLE": "double",
    "DATE": "date",
    "DATETIME": "timestamp",
    "TIMESTAMP": "timestamp",
    "TIMESTAMP_NTZ": "timestamp_ntz",
}


def find_spark_local() -> str:
    found = shutil.which("spark-local")
    if found:
        return found
    if SPARK_LOCAL_BIN.exists():
        return str(SPARK_LOCAL_BIN)
    return "spark-local"


def spark_literal(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def strip_sql_line_comments(sql: str) -> str:
    """Lexically strip `--` single-line SQL comments while preserving strings, identifiers, block comments, and newlines.

    Spark 4.x `beeline -e` truncates the remainder of a multi-line query after the first `--` comment.
    Preserving `\\n` keeps Spark line numbers aligned for error diagnostics, and preserving `/* ... */`
    keeps Spark UI execution markers intact.
    """
    if not sql or "--" not in sql:
        return sql
    out: list[str] = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        # Single- or double-quoted string literal (supports backslash escapes and doubled quotes)
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                c = sql[i]
                if c == "\\" and i + 1 < n:
                    out.append(sql[i : i + 2])
                    i += 2
                    continue
                out.append(c)
                i += 1
                if c == quote:
                    if i < n and sql[i] == quote:
                        out.append(sql[i])
                        i += 1
                        continue
                    break
            continue
        # Backtick-quoted identifier (supports doubled backticks)
        if ch == "`":
            out.append(ch)
            i += 1
            while i < n:
                c = sql[i]
                out.append(c)
                i += 1
                if c == "`":
                    if i < n and sql[i] == "`":
                        out.append(sql[i])
                        i += 1
                        continue
                    break
            continue
        # Block comment /* ... */ — preserve verbatim
        if ch == "/" and i + 1 < n and sql[i + 1] == "*":
            end = sql.find("*/", i + 2)
            if end < 0:
                out.append(sql[i:])
                break
            out.append(sql[i : end + 2])
            i = end + 2
            continue
        # Single-line comment -- ... (stop before CR/LF so line numbers stay intact)
        if ch == "-" and i + 1 < n and sql[i + 1] == "-":
            i += 2
            while i < n and sql[i] not in ("\n", "\r"):
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _clean_beeline_file_output(stdout: str) -> str:
    """Clean Spark 4.x `beeline -f` prompt-glued `null` artifacts without altering real data lines."""
    if not stdout:
        return ""
    cleaned: list[str] = []
    expect_glued_null = False
    for ln in stdout.splitlines():
        if ln.startswith("null") and len(ln) > 4 and ln[4:].isspace():
            expect_glued_null = True
            continue
        if ln == "null":
            expect_glued_null = False
            continue
        if expect_glued_null and ln.startswith("null"):
            ln = ln[4:]
            expect_glued_null = False
        else:
            expect_glued_null = False
        cleaned.append(ln)
    return "\n".join(cleaned)


_SPARK_STACK_FRAME_RE = re.compile(r"^(?:at\s+[A-Za-z0-9_$.\/-]+\(|\.{3}\s+\d+\s+more\b)")
_SPARK_ERR_HEAD_RE = re.compile(
    r"(?:^Error:|Exception\b|\[[A-Z0-9_.]+\]|SQLSTATE:|ParseException|AnalysisException|HiveSQLException|SparkException)",
)


def _extract_spark_error(stderr: str, stdout: str = "") -> str:
    """Extract the actionable Spark SQL error header/context instead of trailing Java stack frames."""
    raw_lines = [
        ln.strip()
        for ln in (stderr or "").splitlines()
        if ln.strip()
        and not ln.startswith("WARNING:")
        and not ln.startswith("SLF4J:")
        and not ln.startswith("Picked up ")
    ]
    if not raw_lines:
        return (stderr or stdout or "未知错误").strip()[:800]

    start_idx = next((idx for idx, ln in enumerate(raw_lines) if _SPARK_ERR_HEAD_RE.search(ln)), None)
    if start_idx is not None:
        picked: list[str] = []
        for ln in raw_lines[start_idx:]:
            if _SPARK_STACK_FRAME_RE.match(ln):
                continue
            picked.append(ln)
            if len(picked) >= 12:
                break
        if picked:
            return "\n".join(picked)[:800]

    non_stack = [ln for ln in raw_lines if not _SPARK_STACK_FRAME_RE.match(ln)]
    fallback = non_stack[-8:] if non_stack else raw_lines[-8:]
    return "\n".join(fallback)[:800]


def resolve_spark_type(column: dict[str, Any]) -> str:
    raw = str(column.get("fdType") or column.get("type") or "STRING").strip().upper()
    if raw == "DECIMAL":
        base = column.get("baseFdType")
        if isinstance(base, str):
            m = re.fullmatch(r"DECIMAL\((\d+)\s*,\s*(\d+)\)", base.strip().upper())
            if m:
                p, s = int(m.group(1)), int(m.group(2))
                if 0 < p <= 38 and 0 <= s <= p:
                    return f"decimal({p},{s})"
            try:
                base = json.loads(base)
            except ValueError:
                base = None
        for meta in (column, base):
            if isinstance(meta, dict) and isinstance(meta.get("precision"), int) and isinstance(meta.get("scale"), int):
                p, s = meta["precision"], meta["scale"]
                if 0 < p <= 38 and 0 <= s <= p:
                    return f"decimal({p},{s})"
        return "double"
    m = re.fullmatch(r"DECIMAL\((\d+)\s*,\s*(\d+)\)", raw)
    if m:
        p, s = int(m.group(1)), int(m.group(2))
        if 0 < p <= 38 and 0 <= s <= p:
            return f"decimal({p},{s})"
    return TYPE_MAP.get(raw, "string")


def columns_fingerprint(columns: list[dict[str, Any]]) -> str:
    sig = [[c.get("name") or "", str(c.get("fdType") or c.get("type") or "")] for c in columns]
    return hashlib.sha256(json.dumps(sig, ensure_ascii=False).encode("utf-8")).hexdigest()[:24]


def csv_column_indexes(header: list[str], columns: list[dict[str, Any]]) -> list[int]:
    if not header:
        return []
    by_name = {name: i for i, name in enumerate(header)}
    if all(c["name"] in by_name for c in columns):
        return [by_name[c["name"]] for c in columns]
    indexes: list[int] = []
    for c in columns:
        candidates = [i for i, h in enumerate(header) if h in (c["name"], c.get("alias"))]
        if len(candidates) != 1 or candidates[0] in indexes:
            raise MonitorError("CSV_SCHEMA_MISMATCH", f"导出 CSV 表头与观远字段不匹配：{c['name']}", 502)
        indexes.append(candidates[0])
    return indexes


def csv_to_jsonl(csv_path: Path, jsonl_path: Path, columns: list[dict[str, Any]], max_rows: int = MAX_LOCAL_ROWS) -> int:
    csv.field_size_limit(min(2**31 - 1, sys.maxsize))
    keys = [f"c{i}" for i in range(len(columns))]
    quoting = getattr(csv, "QUOTE_NOTNULL", csv.QUOTE_MINIMAL)
    count = 0
    with csv_path.open("r", encoding="utf-8-sig", newline="") as src, jsonl_path.open("w", encoding="utf-8") as dst:
        reader = csv.reader(src, quoting=quoting, strict=True)
        header = next(reader, None)
        if header is None:
            return 0
        indexes = csv_column_indexes(header, columns)
        if len(indexes) != len(columns):
            raise MonitorError("CSV_SCHEMA_MISMATCH", "导出 CSV 表头为空或字段数量不一致", 502)
        for row_num, row in enumerate(reader, 1):
            if not row and len(columns) == 1:
                row = [None]
            if len(row) != len(header):
                raise MonitorError("CSV_ROW_INVALID", f"导出 CSV 第 {row_num} 行列数与表头不一致", 502)
            if count >= max_rows:
                raise MonitorError(
                    "LOCAL_SPARK_ROW_LIMIT",
                    f"数据量超过本机 spark-local 单表 {max_rows:,} 行上限，请将该规则切换为「观远服务端 Spark SQL」执行。",
                    400,
                )
            values = [row[i] for i in indexes]
            dst.write(json.dumps(dict(zip(keys, values)), ensure_ascii=False) + "\n")
            count += 1
    return count


def normalize_dir_path(raw: Any) -> str:
    """Normalize Guandata dirPath (list of {dirName} dicts or slash string) to match Catalog.dir_path."""
    if isinstance(raw, list):
        names = [str(d.get("dirName") or "").strip() for d in raw if isinstance(d, dict) and d.get("dirName")]
    elif isinstance(raw, str):
        names = [part.strip() for part in raw.split("/") if part.strip()]
    else:
        return ""
    if names and names[0] == "根目录":
        names = names[1:]
    return " / ".join(names)


class LocalSparkCLI:
    """Thin wrapper around the `spark-local` CLI (HiveServer2 on 127.0.0.1:10000)."""

    def __init__(self, command: str | None = None, timeout: int = SPARK_QUERY_TIMEOUT):
        self.command = command or find_spark_local()
        self.timeout = timeout
        self._start_lock = threading.Lock()
        self._ddl_lock = threading.Lock()
        self._last_healthy_at: float = 0.0
        self._cached_tables: set[str] | None = None
        self._cached_tables_at: float = 0.0

    def invalidate_table_cache(self):
        self._cached_tables = None
        self._cached_tables_at = 0.0

    def is_listening(self) -> bool:
        try:
            with socket.create_connection(("127.0.0.1", 10000), timeout=1.5):
                return True
        except OSError:
            self._last_healthy_at = 0.0
            self.invalidate_table_cache()
            return False

    def ensure_running(self, auto_start: bool = True):
        with self._start_lock:
            now_mono = time.monotonic()
            if not self.is_listening():
                if not auto_start:
                    raise MonitorError("SPARK_OFFLINE", "本机 spark-local 未启动（端口 10000 未监听），请先启动或开启自动拉起", 503)
                self._run(["start"], timeout=80, stage="spark_start")
                self._last_healthy_at = 0.0
                self.invalidate_table_cache()
            elif now_mono - self._last_healthy_at < 30.0:
                return
            out = self.sql_lines("SELECT 1", timeout=30, stage="spark_health")
            if out != ["1"]:
                self._last_healthy_at = 0.0
                raise MonitorError("SPARK_UNHEALTHY", "本机 spark-local 健康检查失败", 503)
            self._last_healthy_at = time.monotonic()

    def _run_raw(self, args: list[str], timeout: int | None = None, stage: str = "spark") -> str:
        try:
            proc = subprocess.run(
                [self.command, *args],
                capture_output=True,
                text=True,
                stdin=subprocess.DEVNULL,
                timeout=timeout or self.timeout,
            )
        except FileNotFoundError:
            raise MonitorError(
                "SPARK_NOT_FOUND",
                f"未找到本机 spark-local 命令（{self.command}），可在设置中切换为「观远服务端 Spark SQL」",
                503,
            ) from None
        except subprocess.TimeoutExpired:
            raise MonitorError("SPARK_TIMEOUT", f"本机 Spark SQL 执行超时（阶段：{stage}）", 504) from None
        except OSError as e:
            raise MonitorError("SPARK_OS_ERROR", f"无法调用本机 spark-local：{e}", 503) from None

        if proc.returncode != 0:
            detail = _extract_spark_error(proc.stderr or "", proc.stdout or "")
            raise MonitorError("SPARK_EXEC_ERROR", f"本机 Spark SQL 执行失败（{stage}）：{detail}", 400)
        return proc.stdout or ""

    def _run(self, args: list[str], timeout: int | None = None, stage: str = "spark") -> list[str]:
        stdout = self._run_raw(args, timeout=timeout, stage=stage)
        return [ln for ln in stdout.splitlines() if ln != ""]

    def sql_vertical(
        self,
        sql: str,
        timeout: int | None = None,
        stage: str = "explain",
    ) -> str:
        """Execute one or more statements in a single Beeline session using vertical format (preserves newlines)."""
        stmt = strip_sql_line_comments(sql).strip().rstrip(";") + ";\n"
        if len(stmt.encode("utf-8")) <= self._INLINE_SQL_MAX_BYTES:
            return self._run_raw(
                ["sql", "--silent=true", "--showHeader=false", "--outputformat=vertical", "-e", stmt],
                timeout=timeout,
                stage=stage,
            )
        tmp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", prefix="dv_perf_", suffix=".sql", delete=False
            ) as tmp:
                tmp.write(stmt)
                tmp_path = tmp.name
            raw_out = self._run_raw(
                ["sql", "--silent=true", "--showHeader=false", "--outputformat=vertical", "-f", tmp_path],
                timeout=timeout,
                stage=stage,
            )
            return _clean_beeline_file_output(raw_out)
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def sql_vertical_session(
        self,
        sql: str,
        timeout: int | None = None,
        stage: str = "profile",
        *,
        force: bool = True,
        on_line: Callable[[str], None] | None = None,
    ) -> str:
        """Execute a multi-statement Beeline session in vertical format with optional `--force=true` & line streaming.

        Merges stderr into stdout when `force=True` so per-statement Spark errors stay aligned inside their
        corresponding `___DV_MARK_*___` section while unrelated downstream branches and trailing `UNCACHE TABLE`
        cleanup statements still execute cleanly.
        """
        stmt = strip_sql_line_comments(sql).strip().rstrip(";") + ";\n"
        base_args = ["sql", "--silent=true", "--showHeader=false", "--outputformat=vertical"]
        if force:
            base_args.append("--force=true")

        use_file = len(stmt.encode("utf-8")) > self._INLINE_SQL_MAX_BYTES
        tmp_path: str | None = None
        proc: subprocess.Popen[str] | None = None
        timer: threading.Timer | None = None
        timed_out = False

        try:
            if use_file:
                with tempfile.NamedTemporaryFile(
                    mode="w", encoding="utf-8", prefix="dv_perf_", suffix=".sql", delete=False
                ) as tmp:
                    tmp.write(stmt)
                    tmp_path = tmp.name
                cmd = [self.command, *base_args, "-f", tmp_path]
            else:
                cmd = [self.command, *base_args, "-e", stmt]

            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT if force else subprocess.PIPE,
                    stdin=subprocess.DEVNULL,
                    text=True,
                    bufsize=1,
                )
            except FileNotFoundError:
                raise MonitorError(
                    "SPARK_NOT_FOUND",
                    f"未找到本机 spark-local 命令（{self.command}），可在设置中切换为「观远服务端 Spark SQL」",
                    503,
                ) from None
            except OSError as e:
                raise MonitorError("SPARK_OS_ERROR", f"无法调用本机 spark-local：{e}", 503) from None

            eff_timeout = timeout or self.timeout

            def _kill_on_timeout():
                nonlocal timed_out
                timed_out = True
                if proc and proc.poll() is None:
                    try:
                        proc.kill()
                    except OSError:
                        pass

            if eff_timeout and eff_timeout > 0:
                timer = threading.Timer(eff_timeout, _kill_on_timeout)
                timer.daemon = True
                timer.start()

            chunks: list[str] = []
            assert proc.stdout is not None
            for raw_line in proc.stdout:
                chunks.append(raw_line)
                if on_line is not None:
                    try:
                        on_line(raw_line.rstrip("\r\n"))
                    except Exception:
                        pass
            proc.stdout.close()
            stderr_txt = ""
            if proc.stderr is not None:
                stderr_txt = proc.stderr.read() or ""
                proc.stderr.close()
            rc = proc.wait()

            if timed_out:
                raise MonitorError("SPARK_TIMEOUT", f"本机 Spark SQL 执行超时（阶段：{stage}）", 504)

            joined = "".join(chunks)
            if use_file:
                joined = _clean_beeline_file_output(joined)

            if not force and rc != 0:
                detail = _extract_spark_error(stderr_txt, joined)
                raise MonitorError("SPARK_EXEC_ERROR", f"本机 Spark SQL 执行失败（{stage}）：{detail}", 400)
            return joined
        finally:
            if timer is not None:
                timer.cancel()
            if proc is not None and proc.poll() is None:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:
                    pass
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    _ROW_MARKER_RE = re.compile(r"__DV_ROW__:([A-Za-z0-9+/=]+)")
    _INLINE_SQL_MAX_BYTES = 128_000

    def sql_lines(
        self,
        sql: str,
        timeout: int | None = None,
        stage: str = "query",
    ) -> list[str]:
        stmt = strip_sql_line_comments(sql).strip().rstrip(";") + ";\n"
        # Short/normal SQL runs via `-e` to avoid Spark 4.x beeline `-f` trailing `null` artifacts;
        # wide-table SQL (>128KB) automatically spills to a temp `-f` file to stay well under macOS ARG_MAX.
        if len(stmt.encode("utf-8")) <= self._INLINE_SQL_MAX_BYTES:
            return self._run(
                ["sql", "--silent=true", "--showHeader=false", "--outputformat=tsv2", "-e", stmt],
                timeout=timeout,
                stage=stage,
            )
        tmp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", prefix="dv_mon_", suffix=".sql", delete=False
            ) as tmp:
                tmp.write(stmt)
                tmp_path = tmp.name
            lines = self._run(
                ["sql", "--silent=true", "--showHeader=false", "--outputformat=tsv2", "-f", tmp_path],
                timeout=timeout,
                stage=stage,
            )
            cleaned = _clean_beeline_file_output("\n".join(lines))
            return [ln for ln in cleaned.splitlines() if ln != ""]
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def query_rows(self, sql: str, columns: list[str], timeout: int | None = None) -> list[dict[str, Any]]:
        """Execute a SELECT and return rows losslessly via prefixed base64(to_json(named_struct(...)))."""
        inner = sql.strip().rstrip(";")
        pairs = ", ".join(f"'c{i}', __mon_out.{q_ident(col)}" for i, col in enumerate(columns))
        wrapped = (
            "SET spark.sql.ansi.enabled=false;\n"
            "SET TIME ZONE 'Asia/Shanghai';\n"
            f"SELECT CONCAT('__DV_ROW__:', base64(to_json(named_struct({pairs}), map('ignoreNullFields', 'false')))) "
            f"FROM (\n{inner}\n) __mon_out"
        )
        lines = self.sql_lines(wrapped, timeout=timeout, stage="query")
        rows: list[dict[str, Any]] = []
        for raw_line in lines:
            m = self._ROW_MARKER_RE.search(raw_line)
            if not m:
                continue
            b64 = m.group(1)
            try:
                decoded = base64.b64decode(b64).decode("utf-8")
                obj = json.loads(decoded)
            except (ValueError, UnicodeDecodeError) as e:
                raise MonitorError("SPARK_DECODE_ERROR", f"解析 Spark 返回行失败：{e}", 502) from None
            rows.append({col: obj.get(f"c{i}") for i, col in enumerate(columns)})
        return rows

    def table_exists(self, table_name: str) -> bool:
        target = table_name.lower()
        now_mono = time.monotonic()
        if self._cached_tables is not None and now_mono - self._cached_tables_at < 30.0:
            if target in self._cached_tables:
                return True
        lines = self.sql_lines(
            f"SHOW TABLES IN {q_ident(MONITOR_DB)}",
            timeout=30,
            stage="catalog",
        )
        found: set[str] = set()
        for ln in lines:
            parts = ln.split("\t")
            if len(parts) >= 2 and parts[1].strip():
                found.add(parts[1].strip().lower())
            elif parts and parts[0].strip():
                found.add(parts[0].strip().lower())
        self._cached_tables = found
        self._cached_tables_at = time.monotonic()
        return target in found

    def describe_query(
        self,
        sql: str,
        timeout: int | None = None,
        *,
        preserve_duplicates: bool = False,
    ) -> list[dict[str, Any]]:
        inner = sql.strip().rstrip(";").strip()
        lines = self.sql_lines(f"DESCRIBE QUERY {inner}", timeout=timeout or 60, stage="describe_query")
        cols: list[dict[str, Any]] = []
        seen: set[str] = set()
        for raw in lines:
            if "\t" not in raw:
                continue
            parts = raw.split("\t")
            name = parts[0].strip()
            if not name or name.startswith("#"):
                continue
            dtype = (parts[1].strip() if len(parts) > 1 else "string").upper()
            comment = parts[2].strip() if len(parts) > 2 and parts[2].strip().upper() != "NULL" else ""
            if not preserve_duplicates:
                if name in seen:
                    continue
                seen.add(name)
            cols.append({"name": name, "type": dtype, "comment": comment})
        return cols

    def query_arbitrary(
        self,
        sql: str,
        *,
        offset: int = 0,
        limit: int = 1000,
        timeout: int | None = None,
    ) -> tuple[list[dict[str, str]], list[list[Any]], bool]:
        """Execute an arbitrary read-only SQL query with positional column mapping and pagination."""
        inner = sql.strip().rstrip(";").strip()
        described = self.describe_query(inner, timeout=min(timeout or self.timeout, 60), preserve_duplicates=True)
        if not described:
            raise MonitorError("SPARK_EMPTY_COLUMNS", "本机 Spark 未返回有效输出列", 400)
        aliases = ", ".join(f"c{i}" for i in range(len(described)))
        pairs = ", ".join(f"'c{i}', __dv_q.c{i}" for i in range(len(described)))
        fetch_limit = max(1, int(limit)) + 1
        offset_clause = f" OFFSET {int(offset)}" if int(offset) > 0 else ""
        wrapped = (
            "SET spark.sql.ansi.enabled=false;\n"
            "SET TIME ZONE 'Asia/Shanghai';\n"
            f"SELECT CONCAT('__DV_ROW__:', base64(to_json(named_struct({pairs}), map('ignoreNullFields', 'false')))) "
            f"FROM (SELECT * FROM (\n{inner}\n) __dv_page LIMIT {fetch_limit}{offset_clause}) AS __dv_q({aliases})"
        )
        lines = self.sql_lines(wrapped, timeout=timeout, stage="query")
        rows: list[list[Any]] = []
        col_count = len(described)
        for raw_line in lines:
            m = self._ROW_MARKER_RE.search(raw_line)
            if not m:
                continue
            try:
                decoded = base64.b64decode(m.group(1)).decode("utf-8")
                obj = json.loads(decoded)
            except (ValueError, UnicodeDecodeError) as e:
                raise MonitorError("SPARK_DECODE_ERROR", f"解析 Spark 返回行失败：{e}", 502) from None
            rows.append([obj.get(f"c{i}") for i in range(col_count)])
        truncated = len(rows) > int(limit)
        if truncated:
            rows = rows[: int(limit)]
        columns = [{"name": c["name"], "type": c["type"]} for c in described]
        return columns, rows, truncated


class _DatasetRWLock:
    """Writer-preferring asyncio read-write lock to prevent DROP/rmtree races during concurrent Spark queries."""

    def __init__(self):
        self._cond = asyncio.Condition()
        self._readers = 0
        self._writer = False
        self._writers_waiting = 0

    @asynccontextmanager
    async def read(self):
        async with self._cond:
            while self._writer or self._writers_waiting > 0:
                await self._cond.wait()
            self._readers += 1
        try:
            yield
        finally:
            async with self._cond:
                self._readers -= 1
                if self._readers == 0:
                    self._cond.notify_all()

    @asynccontextmanager
    async def write(self):
        async with self._cond:
            self._writers_waiting += 1
            try:
                while self._writer or self._readers > 0:
                    await self._cond.wait()
                self._writer = True
            finally:
                self._writers_waiting -= 1
        try:
            yield
        finally:
            async with self._cond:
                self._writer = False
                self._cond.notify_all()


class MonitorSparkEngine:
    """Coordinates dataset syncing (spark_local) and dual-engine Spark SQL execution."""

    def __init__(
        self,
        client: GuanClient,
        db: Database,
        query_service: QueryService,
        spark_dir: Path = MONITOR_SPARK_DIR,
        cli: LocalSparkCLI | None = None,
    ):
        self.client = client
        self.db = db
        self.query_service = query_service
        self.spark_dir = spark_dir
        self.cli = cli or LocalSparkCLI()
        self._sync_locks: dict[str, asyncio.Lock] = {}
        self._rw_locks: dict[str, _DatasetRWLock] = {}

    def _lock_for(self, dataset_id: str) -> asyncio.Lock:
        lock = self._sync_locks.get(dataset_id)
        if lock is None:
            lock = asyncio.Lock()
            self._sync_locks[dataset_id] = lock
        return lock

    def _rw_for(self, dataset_id: str) -> _DatasetRWLock:
        lock = self._rw_locks.get(dataset_id)
        if lock is None:
            lock = _DatasetRWLock()
            self._rw_locks[dataset_id] = lock
        return lock

    def status(self) -> dict[str, Any]:
        listening = self.cli.is_listening()
        snaps = self.db.all(
            "SELECT dataset_id datasetId, dataset_name datasetName, spark_table sparkTable, "
            "source_utime sourceUtime, row_count rowCount, synced_at syncedAt "
            "FROM monitor_snapshots ORDER BY synced_at DESC"
        )
        return {
            "listening": listening,
            "command": self.cli.command,
            "database": MONITOR_DB,
            "snapshotCount": len(snaps),
            "snapshots": snaps,
        }

    def snapshot_map(self) -> dict[str, dict[str, Any]]:
        rows = self.db.all("SELECT * FROM monitor_snapshots")
        return {
            r["dataset_id"]: {
                "datasetId": r["dataset_id"],
                "datasetName": r["dataset_name"],
                "sparkTable": r["spark_table"],
                "sourceUtime": r["source_utime"],
                "sourceVersion": r["source_version"],
                "rowCount": r["row_count"],
                "syncedAt": r["synced_at"],
            }
            for r in rows
        }

    def effective_max_rows(self, max_rows: int | None = None) -> int:
        if max_rows is not None and max_rows > 0:
            return int(max_rows)
        saved = self.db.get_meta("common_tables_settings")
        if isinstance(saved, dict):
            raw = saved.get("maxLocalRows")
            if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0:
                return raw
        return MAX_LOCAL_ROWS

    async def get_valid_local_snapshot(
        self,
        dataset_id: str,
        *,
        auto_start: bool = True,
        check_spark: bool = True,
    ) -> dict[str, Any] | None:
        """Return cached local Spark snapshot metadata without making any Guandata HTTP call."""
        existing = self.db.one("SELECT * FROM monitor_snapshots WHERE dataset_id = ?", (dataset_id,))
        if not existing:
            return None
        parquet_dir = Path(existing["parquet_dir"]) if existing.get("parquet_dir") else None
        if not parquet_dir or not parquet_dir.is_dir():
            return None
        if existing["row_count"] != 0 and not any(parquet_dir.glob("*.parquet")):
            return None
        tbl_short = spark_table_name(dataset_id)
        if check_spark:
            await asyncio.to_thread(self.cli.ensure_running, auto_start)
            if not await asyncio.to_thread(self.cli.table_exists, tbl_short):
                return None
        return {
            "datasetId": dataset_id,
            "datasetName": existing["dataset_name"],
            "sparkTable": existing["spark_table"] or f"{MONITOR_DB}.{tbl_short}",
            "action": "common_cached",
            "rowCount": existing["row_count"],
            "sourceUtime": existing["source_utime"],
            "syncedAt": existing["synced_at"],
            "schemaChanged": False,
        }

    async def drop_snapshot(self, dataset_id: str, *, auto_start: bool = False) -> bool:
        """Remove a dataset's local Parquet snapshot and Hive table metadata."""
        async with self._lock_for(dataset_id):
            existing = self.db.one("SELECT * FROM monitor_snapshots WHERE dataset_id = ?", (dataset_id,))
            if not existing:
                return False
            tbl_short = spark_table_name(dataset_id)
            async with self._rw_for(dataset_id).write():
                if self.cli.is_listening() or auto_start:
                    try:
                        await asyncio.to_thread(self.cli.ensure_running, auto_start)
                        await asyncio.to_thread(
                            self.cli.sql_lines,
                            f"DROP TABLE IF EXISTS {q_ident(MONITOR_DB)}.{q_ident(tbl_short)}",
                            30,
                            "drop_snapshot",
                        )
                        if hasattr(self.cli, "invalidate_table_cache"):
                            self.cli.invalidate_table_cache()
                    except MonitorError:
                        pass
                self.db.execute("DELETE FROM monitor_snapshots WHERE dataset_id = ?", (dataset_id,))
                if existing.get("parquet_dir"):
                    shutil.rmtree(Path(existing["parquet_dir"]), ignore_errors=True)
            return True

    async def sync_dataset(
        self,
        dataset_id: str,
        *,
        force_refresh: bool = False,
        auto_start: bool = True,
        max_rows: int | None = None,
    ) -> dict[str, Any]:
        """Ensure `monitor_db.ds_<dataset_id>` matches Guandata's latest utime/version."""
        async with self._lock_for(dataset_id):
            row_limit = self.effective_max_rows(max_rows)
            detail = await self.client.json("GET", f"/api/data-source/{dataset_id}")
            ds_name = detail.get("name") or dataset_id
            utime = str(detail.get("utime") or "")
            version = str(detail.get("version") or "")
            raw_columns = detail.get("columns") or []
            if not raw_columns:
                raise MonitorError("EMPTY_SCHEMA", f"观远数据集「{ds_name}」未返回字段结构", 400)

            columns = [
                {
                    "name": c.get("name"),
                    "type": c.get("fdType"),
                    "comment": c.get("annotation") or "",
                    "alias": c.get("alias"),
                    "baseFdType": c.get("baseFdType"),
                    "precision": c.get("precision"),
                    "scale": c.get("scale"),
                }
                for c in raw_columns
                if c.get("name")
            ]
            # Keep local dataset_columns and monitor schema caches fresh.
            simple_cols_json = json.dumps(
                [{"name": c["name"], "type": c["type"], "comment": c["comment"]} for c in columns],
                ensure_ascii=False,
            )
            stamp = now()
            has_dir_path = "dirPath" in detail and detail.get("dirPath") is not None
            dir_path = normalize_dir_path(detail.get("dirPath")) if has_dir_path else ""
            display_type = detail.get("displayType")
            with self.db.conn() as c:
                c.execute(
                    "INSERT OR REPLACE INTO dataset_columns VALUES (?, ?, ?, ?)",
                    (dataset_id, detail.get("utime"), simple_cols_json, stamp),
                )
                c.execute(
                    "UPDATE datasets SET name = ?, "
                    "dir_path = CASE WHEN ? THEN ? ELSE dir_path END, "
                    "display_type = COALESCE(?, display_type), "
                    "utime = COALESCE(?, utime) "
                    "WHERE ds_id = ?",
                    (ds_name, int(has_dir_path), dir_path, display_type, detail.get("utime"), dataset_id),
                )
                c.execute(
                    "UPDATE common_tables SET dataset_name = ?, "
                    "dir_path = CASE WHEN ? THEN ? ELSE dir_path END, "
                    "display_type = COALESCE(?, display_type), updated_at = ? "
                    "WHERE dataset_id = ?",
                    (ds_name, int(has_dir_path), dir_path, display_type, stamp, dataset_id),
                )
                c.execute(
                    "UPDATE monitor_tables SET dataset_name = ?, "
                    "dir_path = CASE WHEN ? THEN ? ELSE dir_path END, "
                    "display_type = COALESCE(?, display_type), columns_json = ?, updated_at = ? "
                    "WHERE dataset_id = ?",
                    (ds_name, int(has_dir_path), dir_path, display_type, simple_cols_json, stamp, dataset_id),
                )
                c.execute(
                    "UPDATE monitor_standard_pks SET dataset_name = ?, "
                    "dir_path = CASE WHEN ? THEN ? ELSE dir_path END, "
                    "display_type = COALESCE(?, display_type), columns_json = ?, updated_at = ? "
                    "WHERE dataset_id = ? AND source_mode = 'table'",
                    (ds_name, int(has_dir_path), dir_path, display_type, simple_cols_json, stamp, dataset_id),
                )

            col_hash = columns_fingerprint(columns)
            tbl_short = spark_table_name(dataset_id)
            tbl_full = f"{MONITOR_DB}.{tbl_short}"

            await asyncio.to_thread(self.cli.ensure_running, auto_start)

            existing = self.db.one("SELECT * FROM monitor_snapshots WHERE dataset_id = ?", (dataset_id,))
            schema_changed = bool(existing and existing["columns_hash"] != col_hash)
            has_source_stamp = bool(utime or version)
            if (
                not force_refresh
                and has_source_stamp
                and existing
                and existing["source_utime"] == utime
                and existing["source_version"] == version
                and existing["columns_hash"] == col_hash
                and Path(existing["parquet_dir"]).is_dir()
                and (existing["row_count"] == 0 or any(Path(existing["parquet_dir"]).glob("*.parquet")))
                and await asyncio.to_thread(self.cli.table_exists, tbl_short)
            ):
                return {
                    "datasetId": dataset_id,
                    "datasetName": ds_name,
                    "sparkTable": tbl_full,
                    "action": "reused",
                    "rowCount": existing["row_count"],
                    "sourceUtime": utime,
                    "syncedAt": existing["synced_at"],
                    "schemaChanged": False,
                }

            reported_rows = detail.get("rowCount")
            if isinstance(reported_rows, int) and reported_rows > row_limit:
                raise MonitorError(
                    "LOCAL_SPARK_ROW_LIMIT",
                    f"数据集「{ds_name}」共 {reported_rows:,} 行，超过本机 spark-local 单表 {row_limit:,} 行上限；"
                    "可在「常用表管理 → 同步设置」中调高上限，或切换为「观远服务端 Spark SQL」。",
                    400,
                )
            if detail.get("canExport") is False:
                raise MonitorError(
                    "EXPORT_NOT_ALLOWED",
                    f"观远数据集「{ds_name}」不允许导出 CSV，无法同步至本机 Spark；可尝试切换为「观远服务端 Spark SQL」。",
                    400,
                )

            tables_root = self.spark_dir / "tables" / tbl_short
            tmp_root = self.spark_dir / "tmp"
            tables_root.mkdir(parents=True, exist_ok=True)
            tmp_root.mkdir(parents=True, exist_ok=True)

            stage_dir = Path(tempfile.mkdtemp(prefix=f"{tbl_short}_", dir=tmp_root))
            parquet_dir = tables_root / f"v_{int(time.time() * 1000)}"
            try:
                csv_path = await self._export_csv(dataset_id, stage_dir)
                jsonl_path = stage_dir / "rows.jsonl"
                row_count = await asyncio.to_thread(csv_to_jsonl, csv_path, jsonl_path, columns, row_limit)
                await asyncio.to_thread(
                    self._write_parquet_files,
                    jsonl_path,
                    parquet_dir,
                    columns,
                    row_count,
                )
                async with self._rw_for(dataset_id).write():
                    await asyncio.to_thread(
                        self._publish_parquet_table,
                        tbl_short,
                        parquet_dir,
                        columns,
                    )
                    old_dir = Path(existing["parquet_dir"]) if existing and existing["parquet_dir"] else None
                    synced_at = now()
                    self.db.execute(
                        "INSERT OR REPLACE INTO monitor_snapshots"
                        "(dataset_id, dataset_name, spark_table, source_utime, source_version, columns_hash, row_count, parquet_dir, synced_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (dataset_id, ds_name, tbl_full, utime, version, col_hash, row_count, str(parquet_dir), synced_at),
                    )
                    if old_dir and old_dir != parquet_dir and old_dir.exists():
                        shutil.rmtree(old_dir, ignore_errors=True)
            except Exception:
                shutil.rmtree(parquet_dir, ignore_errors=True)
                raise
            finally:
                shutil.rmtree(stage_dir, ignore_errors=True)

            return {
                "datasetId": dataset_id,
                "datasetName": ds_name,
                "sparkTable": tbl_full,
                "action": "refreshed",
                "rowCount": row_count,
                "sourceUtime": utime,
                "syncedAt": synced_at,
                "schemaChanged": schema_changed,
            }

    async def _export_csv(self, dataset_id: str, out_dir: Path) -> Path:
        res = await self.client.json(
            "POST",
            f"/api/export-preview-with-filter/file/dataset/{dataset_id}",
            {"exportFileType": "csv"},
        )
        task_id = res.get("taskId") if isinstance(res, dict) else None
        if not task_id:
            raise MonitorError("EXPORT_FAILED", "创建观远 CSV 导出任务失败（未返回 taskId）", 502)

        deadline = time.monotonic() + EXPORT_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            task = await self.client.json("GET", f"/api/task/{task_id}")
            inner = task.get("response", task) if isinstance(task, dict) else {}
            status = str((inner or {}).get("status") or "")
            if status == "FINISHED":
                if (inner or {}).get("isTruncated") is True:
                    raise MonitorError("EXPORT_TRUNCATED", "观远导出任务返回截断数据，已中止快照更新", 502)
                break
            if any(s in status.upper() for s in ("FAIL", "ERROR", "CANCEL", "KILL")):
                raise MonitorError("EXPORT_FAILED", f"观远 CSV 导出任务失败（{status}）", 502)
            await asyncio.sleep(EXPORT_POLL_SECONDS)
        else:
            raise MonitorError("EXPORT_TIMEOUT", "等待观远 CSV 导出超时（超过 5 分钟）", 504)

        body = {
            "exportFileType": "csv",
            "time": datetime.now(CST).isoformat(timespec="milliseconds"),
            "fileNameWithTime": True,
        }
        dest = out_dir / "dataset.csv"
        async with self.client.stream("POST", f"/api/export/file/common/{task_id}", body, timeout=300) as resp:
            if "text/csv" not in (resp.headers.get("content-type") or "").lower():
                raise MonitorError("EXPORT_NOT_CSV", "观远下载响应不是有效的 CSV 文件", 502)
            with dest.open("wb") as f:
                async for chunk in resp.aiter_bytes(1 << 20):
                    f.write(chunk)
        return dest

    def _write_parquet_files(
        self,
        jsonl_path: Path,
        parquet_dir: Path,
        columns: list[dict[str, Any]],
        row_count: int,
    ):
        typed = [(c["name"], resolve_spark_type(c)) for c in columns]
        with getattr(self.cli, "_ddl_lock", nullcontext()):
            self.cli.sql_lines(f"CREATE DATABASE IF NOT EXISTS {q_ident(MONITOR_DB)}", timeout=30, stage="catalog")
        parquet_dir.mkdir(parents=True, exist_ok=True)
        if row_count > 0:
            raw_schema = ", ".join(f"c{i} STRING" for i in range(len(typed)))
            projections = ", ".join(
                (f"c{i} AS {q_ident(name)}" if stype == "string" else f"CAST(c{i} AS {stype}) AS {q_ident(name)}")
                for i, (name, stype) in enumerate(typed)
            )
            convert_sql = (
                f"SET spark.sql.ansi.enabled=false; SET TIME ZONE 'Asia/Shanghai'; "
                f"CREATE TEMPORARY VIEW __mon_json_in ({raw_schema}) USING json "
                f"OPTIONS (path {spark_literal(jsonl_path.as_uri())}, mode 'FAILFAST'); "
                f"INSERT OVERWRITE DIRECTORY {spark_literal(parquet_dir.as_uri())} USING parquet "
                f"SELECT {projections} FROM __mon_json_in"
            )
            self.cli.sql_lines(convert_sql, timeout=180, stage="parquet_convert")
        else:
            empty_proj = ", ".join(f"CAST(NULL AS {stype}) AS {q_ident(name)}" for name, stype in typed)
            empty_sql = (
                f"INSERT OVERWRITE DIRECTORY {spark_literal(parquet_dir.as_uri())} USING parquet "
                f"SELECT {empty_proj} WHERE 1 = 0"
            )
            self.cli.sql_lines(empty_sql, timeout=60, stage="parquet_empty")

    def _publish_parquet_table(
        self,
        tbl_short: str,
        parquet_dir: Path,
        columns: list[dict[str, Any]],
    ):
        typed = [(c["name"], resolve_spark_type(c)) for c in columns]
        col_defs = ", ".join(f"{q_ident(name)} {stype}" for name, stype in typed)
        tbl_ref = f"{q_ident(MONITOR_DB)}.{q_ident(tbl_short)}"
        with getattr(self.cli, "_ddl_lock", nullcontext()):
            self.cli.sql_lines(f"DROP TABLE IF EXISTS {tbl_ref}", timeout=30, stage="publish")
            self.cli.sql_lines(
                f"CREATE TABLE {tbl_ref} ({col_defs}) USING PARQUET LOCATION {spark_literal(parquet_dir.as_uri())}",
                timeout=30,
                stage="publish",
            )
            if hasattr(self.cli, "invalidate_table_cache"):
                self.cli.invalidate_table_cache()

    def _materialize_parquet_table(
        self,
        tbl_short: str,
        jsonl_path: Path,
        parquet_dir: Path,
        columns: list[dict[str, Any]],
        row_count: int,
    ):
        self._write_parquet_files(jsonl_path, parquet_dir, columns, row_count)
        self._publish_parquet_table(tbl_short, parquet_dir, columns)

    async def execute_query(
        self,
        sql: str,
        columns: list[str],
        engine: str,
        dataset_ids: list[str],
        *,
        auto_start_spark: bool = True,
    ) -> list[dict[str, Any]]:
        """Execute a compiled Spark SQL query on either `spark_local` or `guan_sql`."""
        if engine == "spark_local":
            await asyncio.to_thread(self.cli.ensure_running, auto_start_spark)
            async with AsyncExitStack() as stack:
                for ds_id in sorted(set(d for d in dataset_ids if d)):
                    await stack.enter_async_context(self._rw_for(ds_id).read())
                return await asyncio.to_thread(self.cli.query_rows, sql, columns)

        # Remote Guandata Spark SQL
        try:
            body = await self.query_service._post(sql.strip().rstrip(";"), dataset_ids)
            data = unwrap(body)
        except GuanError as e:
            raise MonitorError("GUAN_QUERY_ERROR", f"观远服务端 Spark SQL 执行失败：{e.message}", e.status) from None

        res_cols = [c.get("name") for c in (data.get("columns") or [])]
        res_types = [c.get("fdType") or "STRING" for c in (data.get("columns") or [])]
        raw_rows = data.get("preview") or []
        out_cols = columns if len(columns) == len(res_cols) else res_cols
        rows: list[dict[str, Any]] = []
        for r in raw_rows:
            converted = [convert(v, t) for v, t in zip(r, res_types)]
            rows.append(dict(zip(out_cols, converted)))
        return rows

    @staticmethod
    def _ensure_unique_column_names(col_names: list[str]) -> list[str]:
        cleaned = [str(n or "").strip() for n in col_names]
        if not cleaned or any(not n for n in cleaned):
            raise MonitorError("EMPTY_COLUMNS", "自定义 SQL 未返回有效的具名输出列，请使用 AS 为表达式指定别名")
        seen: set[str] = set()
        dups: list[str] = []
        for n in cleaned:
            if n in seen and n not in dups:
                dups.append(n)
            seen.add(n)
        if dups:
            raise MonitorError(
                "DUPLICATE_COLUMN_NAME",
                f"自定义 SQL 输出存在重复列名：{'、'.join(dups)}，请使用 AS 指定唯一别名",
            )
        return cleaned

    async def probe_sql_columns(
        self,
        sql: str,
        engine: str,
        dataset_ids: list[str],
        *,
        auto_start_spark: bool = True,
        reject_duplicates: bool = False,
    ) -> list[dict[str, Any]]:
        """Probe output columns of an arbitrary read-only Spark SQL query."""
        inner = sql.strip().rstrip(";").strip()
        if engine == "spark_local":
            await asyncio.to_thread(self.cli.ensure_running, auto_start_spark)
            async with AsyncExitStack() as stack:
                for ds_id in sorted(set(d for d in dataset_ids if d)):
                    await stack.enter_async_context(self._rw_for(ds_id).read())
                cols = await asyncio.to_thread(
                    self.cli.describe_query,
                    inner,
                    preserve_duplicates=reject_duplicates,
                )
            if reject_duplicates:
                self._ensure_unique_column_names([c.get("name") or "" for c in cols])
            return cols

        probe_sql = f"SELECT * FROM (\n{inner}\n) __dv_probe LIMIT 0"
        try:
            body = await self.query_service._post(probe_sql, dataset_ids)
            data = unwrap(body)
        except GuanError as e:
            raise MonitorError("GUAN_QUERY_ERROR", f"观远服务端解析 SQL 字段失败：{e.message}", e.status) from None
        cols = [
            {
                "name": c.get("name"),
                "type": (c.get("fdType") or "STRING").upper(),
                "comment": c.get("annotation") or "",
            }
            for c in (data.get("columns") or [])
            if c.get("name")
        ]
        if reject_duplicates:
            self._ensure_unique_column_names([c.get("name") or "" for c in cols])
        return cols

    async def execute_dynamic_query(
        self,
        sql: str,
        engine: str,
        dataset_ids: list[str],
        *,
        auto_start_spark: bool = True,
    ) -> tuple[list[str], list[dict[str, Any]]]:
        """Execute a compiled SELECT with runtime-discovered columns on `spark_local` or `guan_sql`."""
        inner = sql.strip().rstrip(";").strip()
        if engine == "spark_local":
            await asyncio.to_thread(self.cli.ensure_running, auto_start_spark)
            async with AsyncExitStack() as stack:
                for ds_id in sorted(set(d for d in dataset_ids if d)):
                    await stack.enter_async_context(self._rw_for(ds_id).read())
                described = await asyncio.to_thread(
                    self.cli.describe_query,
                    inner,
                    preserve_duplicates=True,
                )
                col_names = self._ensure_unique_column_names([c.get("name") or "" for c in described])
                rows = await asyncio.to_thread(self.cli.query_rows, inner, col_names)
                return col_names, rows

        try:
            body = await self.query_service._post(inner, dataset_ids)
            data = unwrap(body)
        except GuanError as e:
            raise MonitorError("GUAN_QUERY_ERROR", f"观远服务端 Spark SQL 执行失败：{e.message}", e.status) from None
        res_cols = [c.get("name") or "" for c in (data.get("columns") or [])]
        col_names = self._ensure_unique_column_names(res_cols)
        res_types = [c.get("fdType") or "STRING" for c in (data.get("columns") or [])]
        raw_rows = data.get("preview") or []
        rows: list[dict[str, Any]] = []
        for r in raw_rows:
            converted = [convert(v, t) for v, t in zip(r, res_types)]
            rows.append(dict(zip(col_names, converted)))
        return col_names, rows

    async def execute_arbitrary_query(
        self,
        sql: str,
        dataset_ids: list[str],
        *,
        offset: int = 0,
        limit: int = 1000,
        auto_start_spark: bool = True,
    ) -> tuple[list[dict[str, str]], list[list[Any]], bool]:
        """Execute an arbitrary read-only SQL query against local Spark tables under read locks."""
        await asyncio.to_thread(self.cli.ensure_running, auto_start_spark)
        async with AsyncExitStack() as stack:
            for ds_id in sorted(set(d for d in dataset_ids if d)):
                await stack.enter_async_context(self._rw_for(ds_id).read())
            return await asyncio.to_thread(
                self.cli.query_arbitrary,
                sql,
                offset=offset,
                limit=limit,
            )
