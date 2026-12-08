"""Map dataset names written in SQL to Guandata dataset IDs (the `inputs` of a query)."""
import re

import sqlglot
from sqlglot import exp
from sqlglot.errors import ParseError

from ..db import Database
from .catalog import lookup
from .monitor_sql import spark_table_name

READ_ONLY = re.compile(r"^\s*(\(\s*)*(select|with)\b", re.IGNORECASE)
# Fallback when sqlglot cannot parse: backticked or bare identifiers after FROM/JOIN.
TABLE_REF = re.compile(r"\b(?:from|join)\s+(`(?:[^`]|``)+`|[\w.一-鿿]+)", re.IGNORECASE)


class ResolveError(Exception):
    def __init__(self, code: str, message: str, **details):
        super().__init__(message)
        self.code, self.message, self.details = code, message, details


def strip_sql(sql: str) -> str:
    return sql.strip().rstrip(";").strip()


def parse(sql: str):
    try:
        statements = [s for s in sqlglot.parse(sql, read="spark") if s is not None]
    except ParseError:
        return None
    if len(statements) != 1:
        raise ResolveError("MULTIPLE_STATEMENTS", "一次只能执行一条语句")
    return statements[0]


def table_names(sql: str) -> list[str]:
    tree = parse(sql)
    if tree is None:
        if not READ_ONLY.match(sql):
            raise ResolveError("READ_ONLY", "只允许 SELECT / WITH 查询")
        names = [m.group(1) for m in TABLE_REF.finditer(sql)]
        return list(dict.fromkeys(n[1:-1].replace("``", "`") if n.startswith("`") else n for n in names))
    if not isinstance(tree, exp.Query):
        raise ResolveError("READ_ONLY", "只允许 SELECT / WITH 查询")
    ctes = {c.alias_or_name for c in tree.find_all(exp.CTE)}
    names = []
    for t in tree.find_all(exp.Table):
        if not t.name:
            continue  # table-valued functions such as range()
        full = ".".join(p for p in (t.catalog, t.db, t.name) if p)
        if full not in ctes:
            names.append(full)
    return list(dict.fromkeys(names))


def resolve(sql: str, bindings: dict[str, str], db: Database) -> tuple[list[str], dict[str, str]]:
    """Return (inputs, resolved name->id). Explicit bindings win over catalog lookup."""
    resolved, unknown = {}, []
    for name in table_names(sql):
        if name in bindings:
            resolved[name] = bindings[name]
            continue
        rows = lookup(db, name)
        if len(rows) == 1:
            resolved[name] = rows[0]["id"]
        elif rows:
            raise ResolveError("AMBIGUOUS", f"存在 {len(rows)} 个同名数据集：{name}", name=name, candidates=rows)
        else:
            unknown.append(name)
    if unknown:
        raise ResolveError("UNKNOWN_TABLE", "未找到数据集：" + "、".join(unknown), names=unknown)
    return list(dict.fromkeys(resolved.values())), resolved


def rewrite_for_local_spark(
    sql: str,
    resolved: dict[str, str],
    *,
    spark_db: str = "monitor_db",
) -> str | None:
    """Rewrite Guandata dataset table references in SQL to local Spark `monitor_db.ds_<id>` tables."""
    tree = parse(sql)
    if tree is None or not isinstance(tree, exp.Query):
        return None
    ctes = {c.alias_or_name for c in tree.find_all(exp.CTE) if c.alias_or_name}
    local_tree = tree.copy()
    for tbl in local_tree.find_all(exp.Table):
        if not tbl.name:
            continue
        full = ".".join(p for p in (tbl.catalog, tbl.db, tbl.name) if p)
        if full in ctes or (not tbl.catalog and not tbl.db and tbl.name in ctes):
            continue
        ds_id = resolved.get(full)
        if not ds_id:
            return None
        orig_name = tbl.name
        orig_alias = tbl.args.get("alias")
        tbl.set("catalog", None)
        tbl.set("db", exp.to_identifier(spark_db, quoted=False))
        tbl.set("this", exp.to_identifier(spark_table_name(ds_id), quoted=True))
        if orig_alias is None and orig_name:
            tbl.set("alias", exp.TableAlias(this=exp.to_identifier(orig_name, quoted=True)))
    return local_tree.sql(dialect="spark")
