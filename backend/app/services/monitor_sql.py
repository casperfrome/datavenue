"""Compile graphical data-monitoring configurations into readable, safe Spark SQL.

Every compiled SQL avoids WITH/CTEs (using nested subqueries) and encodes user strings
with `decode(unhex(...), 'UTF-8')` so special characters (spaces, newlines, tabs,
zero-width chars, quotes, backslashes) execute identically on both local Spark 4.x
(`monitor_db`) and Guandata remote Spark SQL.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any

import sqlglot
from sqlglot import Dialect, exp
from sqlglot.errors import ParseError, TokenError
from sqlglot.tokens import TokenType


MODULES = ("primary_key", "invalid_code", "format_spec", "content_logic", "multi_source_diff", "missing_value", "custom_sql")
MODULE_LABELS = {
    "primary_key": "主键重复",
    "invalid_code": "异常编码",
    "format_spec": "填写规范",
    "content_logic": "内容逻辑",
    "multi_source_diff": "多源差异",
    "missing_value": "异常空值",
    "custom_sql": "自定义校验",
}

SPACE_CHAR_CODES = {"space", "fullwidth_space", "nbsp"}

# Smart ASCII space detection: allow a single space between word chars ([A-Za-z0-9\u4e00-\u9fff])
# when at least one side is an English letter ([A-Za-z]), e.g. "Combat AR 战斗", "150 PRO".
# Flag leading/trailing spaces, consecutive spaces, punctuation-adjacent spaces ("abc- 012",
# "DT16 -PA015"), and spaces between non-English chars (e.g. "防寒服 修身版", "2025 12").
SMART_SPACE_INVALID_REGEX = (
    "\\A | \\z"
    "|[^A-Za-z0-9\u4e00-\u9fff] "
    "| [^A-Za-z0-9\u4e00-\u9fff]"
    "|[^A-Za-z] [^A-Za-z]"
)

DEFAULT_SPECIAL_CHARS: list[dict[str, Any]] = [
    {
        "code": "space",
        "name": "半角空格",
        "category": "whitespace",
        "charValue": " ",
        "isRegex": False,
        "displayToken": "␣",
        "matchMode": "edge",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "ASCII 空格 (U+0020)；默认「仅首尾」拦截首尾异常空格，其余模块校验前清洗亦仅去首尾；可按需切为「智能词间」或「任意位置」",
        "sortOrder": 10,
    },
    {
        "code": "fullwidth_space",
        "name": "全角空格",
        "category": "whitespace",
        "charValue": "\u3000",
        "isRegex": False,
        "displayToken": "␠",
        "matchMode": "edge",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "中文输入法全角空格 (U+3000)；默认「仅首尾」拦截首尾异常空格，其余模块校验前清洗亦仅去首尾",
        "sortOrder": 20,
    },
    {
        "code": "nbsp",
        "name": "不间断空格 (NBSP)",
        "category": "whitespace",
        "charValue": "\u00a0",
        "isRegex": False,
        "displayToken": "[NBSP]",
        "matchMode": "edge",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "网页/表格复制常见的不间断空格 (U+00A0)；默认「仅首尾」拦截首尾异常空格，其余模块校验前清洗亦仅去首尾",
        "sortOrder": 30,
    },
    {
        "code": "lf",
        "name": "换行符 (LF)",
        "category": "newline",
        "charValue": "\n",
        "isRegex": False,
        "displayToken": "↵",
        "matchMode": "any",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "单元格内换行符 \\n (U+000A)",
        "sortOrder": 40,
    },
    {
        "code": "cr",
        "name": "回车符 (CR)",
        "category": "newline",
        "charValue": "\r",
        "isRegex": False,
        "displayToken": "⏎",
        "matchMode": "any",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "Windows 换行回车符 \\r (U+000D)",
        "sortOrder": 50,
    },
    {
        "code": "tab",
        "name": "制表符 (Tab)",
        "category": "whitespace",
        "charValue": "\t",
        "isRegex": False,
        "displayToken": "⇥",
        "matchMode": "any",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "水平制表符 \\t (U+0009)",
        "sortOrder": 60,
    },
    {
        "code": "zwsp",
        "name": "零宽空格 (ZWSP)",
        "category": "invisible",
        "charValue": "\u200b",
        "isRegex": False,
        "displayToken": "[ZWSP]",
        "matchMode": "any",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "肉眼不可见的零宽空格 (U+200B)",
        "sortOrder": 70,
    },
    {
        "code": "zwj_zwnj",
        "name": "零宽连接/非连接符",
        "category": "invisible",
        "charValue": "[\u200c\u200d]",
        "isRegex": True,
        "displayToken": "[ZW]",
        "matchMode": "any",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "不可见零宽连接/非连接符 (U+200C / U+200D)",
        "sortOrder": 80,
    },
    {
        "code": "bom",
        "name": "字节序标记 (BOM)",
        "category": "invisible",
        "charValue": "\ufeff",
        "isRegex": False,
        "displayToken": "[BOM]",
        "matchMode": "any",
        "usedForNullClean": True,
        "enabled": True,
        "isBuiltin": True,
        "description": "UTF-8 BOM 头字符 (U+FEFF)",
        "sortOrder": 90,
    },
    {
        "code": "ctrl",
        "name": "其他不可见控制符",
        "category": "control",
        "charValue": "[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]",
        "isRegex": True,
        "displayToken": "[CTRL]",
        "matchMode": "any",
        "usedForNullClean": False,
        "enabled": True,
        "isBuiltin": True,
        "description": "ASCII 不可见控制字符（不含常见换行与制表符）",
        "sortOrder": 100,
    },
]

TEXT_TYPES = {"STRING", "VARCHAR", "CHAR", "TEXT"}


class MonitorError(Exception):
    def __init__(self, code: str, message: str, status: int = 400, **details):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details


def q_ident(name: str) -> str:
    if not isinstance(name, str) or not name:
        raise MonitorError("INVALID_IDENTIFIER", "字段或表名不能为空")
    return "`" + name.replace("`", "``") + "`"


def spark_table_name(dataset_id: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9_]", "_", str(dataset_id or "")).strip("_").lower()
    if not clean:
        raise MonitorError("INVALID_DATASET_ID", "数据集 ID 无效")
    return f"ds_{clean}"


def table_ref(dataset_id: str, dataset_name: str, engine: str) -> str:
    if engine == "spark_local":
        return f"monitor_db.{q_ident(spark_table_name(dataset_id))}"
    return q_ident(dataset_name)


def hex_str(value: str, comment: str | None = None) -> str:
    """Encode an arbitrary UTF-8 string into a safe Spark SQL expression."""
    encoded = value.encode("utf-8").hex()
    expr = f"decode(unhex('{encoded}'), 'UTF-8')" if encoded else "''"
    if comment:
        safe_comment = comment.replace("*/", "").replace("\n", " ").replace("\r", " ")
        return f"{expr} /* {safe_comment} */"
    return expr


_SPARK_DIALECT = Dialect.get_or_raise("spark")

_FORBIDDEN_FILTER_NODES = (
    exp.Select,
    exp.Subquery,
    exp.Union,
    exp.Intersect,
    exp.Except,
    exp.Insert,
    exp.Update,
    exp.Delete,
    exp.Drop,
    exp.Create,
    exp.Alter,
    exp.Merge,
    exp.Command,
)


def validate_spark_regex(pattern: str, label: str = "正则表达式") -> str:
    """Validate a Spark/Java regex without rejecting Java escapes like \\p{Cntrl} or allowing Python-only (?P<...>)."""
    if not isinstance(pattern, str) or pattern == "":
        raise MonitorError("INVALID_REGEX", f"{label}不能为空")
    if re.search(r"(?<!\\)(?:\\\\)*\(\?P[<>=]", pattern):
        raise MonitorError("INVALID_REGEX", f"{label}使用了 Python 专属语法 (?P<...>)，Spark/Java 正则请改用 (?<name>...) 或普通分组")

    # Normalize Java-specific regex syntax before checking general regex structure with Python's re engine.
    out: list[str] = []
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "\\" and i + 1 < n:
            nxt = pattern[i + 1]
            if nxt in ("p", "P"):
                if i + 2 >= n or pattern[i + 2] != "{":
                    raise MonitorError("INVALID_REGEX", f"{label}语法有误：\\{nxt} 后必须紧跟 {{属性名}}")
                close = pattern.find("}", i + 3)
                if close < 0 or close == i + 3:
                    raise MonitorError("INVALID_REGEX", f"{label}语法有误：\\{nxt}{{...}} 未闭合或属性名为空")
                prop = pattern[i + 3:close]
                if not re.fullmatch(r"[A-Za-z0-9_=:-]+", prop):
                    raise MonitorError("INVALID_REGEX", f"{label}语法有误：无效的 Unicode 属性名「{prop}」")
                out.append("x")
                i = close + 1
                continue
            if nxt == "u":
                hex_part = pattern[i + 2:i + 6]
                if len(hex_part) != 4 or not re.fullmatch(r"[0-9A-Fa-f]{4}", hex_part):
                    raise MonitorError("INVALID_REGEX", f"{label}语法有误：\\u 后必须是 4 位十六进制数")
                out.append(chr(int(hex_part, 16)))
                i += 6
                continue
            if nxt == "k" and i + 2 < n and pattern[i + 2] == "<":
                close = pattern.find(">", i + 3)
                if close > i + 3:
                    out.append(f"(?P={pattern[i + 3:close]})")
                    i = close + 1
                    continue
            out.append(pattern[i:i + 2])
            i += 2
            continue
        if ch == "(" and pattern[i:i + 3] == "(?<" and pattern[i:i + 4] not in ("(?<=", "(?<!"):
            close = pattern.find(">", i + 3)
            if close > i + 3:
                out.append(f"(?P<{pattern[i + 3:close]}>")
                i = close + 1
                continue
        out.append(ch)
        i += 1

    try:
        re.compile("".join(out))
    except re.error as e:
        raise MonitorError("INVALID_REGEX", f"{label}语法有误：{e}") from None
    return pattern

_FORBIDDEN_SELECT_ARGS = (
    "group",
    "having",
    "order",
    "limit",
    "offset",
    "qualify",
    "joins",
    "laterals",
    "with_",
    "windows",
)

_NON_PREDICATE_ROOTS = (
    exp.Literal,
    exp.Add,
    exp.Sub,
    exp.Mul,
    exp.Div,
    exp.Mod,
    exp.Neg,
)


def _format_filter_clause(expr: str, indent: str = "    ") -> str:
    """Wrap a validated Spark SQL WHERE predicate across lines so trailing `--` comments stay inside parens."""
    lines = expr.splitlines()
    if len(lines) == 1 and "--" not in lines[0]:
        return f"({lines[0]})"
    body = "\n".join(f"{indent}    {ln}" if ln.strip() else "" for ln in lines)
    return f"(\n{body}\n{indent})"


def validate_filter_sql_with_info(filter_sql: str, label: str = "前置过滤条件") -> tuple[str, bool]:
    expr = (filter_sql or "").strip()
    if not expr:
        return "", False
    try:
        tokens = _SPARK_DIALECT.tokenize(expr)
    except TokenError as e:
        raise MonitorError("INVALID_FILTER_SQL", f"{label}词法无效（请检查引号或注释是否闭合）：{e}") from None

    if not tokens:
        raise MonitorError("INVALID_FILTER_SQL", f"{label}不能仅包含注释，留空即可表示不过滤")

    stripped_leading_and = False
    if tokens[0].token_type == TokenType.AND:
        tok0 = tokens[0]
        expr = (expr[:tok0.start] + expr[tok0.end + 1:]).strip()
        stripped_leading_and = True
        if not expr:
            raise MonitorError("INVALID_FILTER_SQL", f"{label}缺少条件表达式（请勿仅填写 AND）")
        try:
            tokens = _SPARK_DIALECT.tokenize(expr)
        except TokenError as e:
            raise MonitorError("INVALID_FILTER_SQL", f"{label}词法无效（请检查引号或注释是否闭合）：{e}") from None
        if not tokens:
            raise MonitorError("INVALID_FILTER_SQL", f"{label}缺少条件表达式（请勿仅填写 AND 或注释）")

    if any(tok.token_type == TokenType.SEMICOLON for tok in tokens):
        raise MonitorError("INVALID_FILTER_SQL", f"{label}不能包含分号，请仅填写单条 WHERE 条件表达式")
    if tokens[0].token_type == TokenType.WHERE:
        raise MonitorError(
            "INVALID_FILTER_SQL",
            f"{label}无需填写 WHERE 关键字，请直接编写 Spark SQL 条件表达式（如 is_b_product = 0）",
        )
    if tokens[0].token_type in (TokenType.SELECT, TokenType.WITH):
        raise MonitorError("INVALID_FILTER_SQL", f"{label}仅支持 Spark SQL WHERE 条件表达式，不支持完整查询语句")

    try:
        parsed = [s for s in sqlglot.parse(f"SELECT 1 FROM __t WHERE (\n{expr}\n)", read="spark") if s is not None]
    except (ParseError, TokenError) as e:
        raise MonitorError("INVALID_FILTER_SQL", f"{label} Spark SQL 语法无效：{e}") from None
    if len(parsed) != 1 or not isinstance(parsed[0], exp.Select):
        raise MonitorError("INVALID_FILTER_SQL", f"{label}仅允许单个 Spark SQL 布尔条件表达式")

    tree = parsed[0]
    if any(tree.args.get(arg) for arg in _FORBIDDEN_SELECT_ARGS):
        raise MonitorError("INVALID_FILTER_SQL", f"{label}仅允许 WHERE 过滤条件，不支持 ORDER BY / GROUP BY / LIMIT 等子句")

    where = tree.args.get("where")
    if not isinstance(where, exp.Where) or not isinstance(where.this, exp.Paren):
        raise MonitorError("INVALID_FILTER_SQL", f"{label}必须为合法且括号配对的单个 Spark SQL 布尔条件表达式")

    inner = where.this.this
    if inner is None:
        raise MonitorError("INVALID_FILTER_SQL", f"{label}不能为空")

    if any(where.this.find(node) is not None for node in _FORBIDDEN_FILTER_NODES):
        raise MonitorError("INVALID_FILTER_SQL", f"{label}仅允许单表 Spark SQL 字段过滤表达式，不支持子查询或写操作")

    if where.this.find(exp.Alias) is not None:
        raise MonitorError("INVALID_FILTER_SQL", f"{label}包含非法别名或缺少逻辑运算符（如 AND / OR）")

    for in_node in where.this.find_all(exp.In):
        if not in_node.expressions and in_node.args.get("query") is None and in_node.args.get("field") is None:
            raise MonitorError("INVALID_FILTER_SQL", f"{label}中的 IN (...) 列表不能为空")

    unwrapped = inner
    while isinstance(unwrapped, exp.Paren) and unwrapped.this is not None:
        unwrapped = unwrapped.this
    if isinstance(unwrapped, _NON_PREDICATE_ROOTS):
        raise MonitorError("INVALID_FILTER_SQL", f"{label}必须是返回布尔值的条件表达式（如 is_b_product = 0）")

    return expr, stripped_leading_and


def validate_filter_sql(filter_sql: str, label: str = "前置过滤条件") -> str:
    normalized, _ = validate_filter_sql_with_info(filter_sql, label)
    return normalized


def combine_filter_sql(table_filter_sql: str, group_filter_sql: str) -> str:
    """Combine table-level global filter and group-table additional filter with parenthesized AND."""
    t_flt = (table_filter_sql or "").strip()
    g_flt = (group_filter_sql or "").strip()
    if t_flt and g_flt:
        return f"({t_flt}) AND ({g_flt})"
    return t_flt or g_flt


def build_clean_regexes(special_chars: list[dict[str, Any]]) -> tuple[str | None, str | None]:
    """Build (any_clean_regex, edge_clean_regex) for pre-check value cleaning.

    Visible space characters (half-width, full-width, NBSP) and any char configured as
    `edge` are stripped only at the start/end of values; all other enabled chars marked
    `usedForNullClean` (newlines, tabs, zero-width chars, BOM, etc.) are stripped anywhere.
    """
    any_parts: list[str] = []
    edge_parts: list[str] = []
    for ch in special_chars:
        if not ch.get("enabled") or not ch.get("usedForNullClean"):
            continue
        val = ch.get("charValue") or ""
        if not val:
            continue
        atom = f"(?:{val})" if ch.get("isRegex") else re.escape(val)
        if ch.get("code") in SPACE_CHAR_CODES or ch.get("matchMode") == "edge":
            edge_parts.append(atom)
        else:
            any_parts.append(atom)
    if not any_parts and not edge_parts:
        return "[\\t\\r\\n\\u200b\\ufeff]+", "\\A[ \\u3000\\u00a0]+|[ \\u3000\\u00a0]+\\z"
    any_regex = ("(?:" + "|".join(any_parts) + ")+") if any_parts else None
    if edge_parts:
        edge_atom = "(?:" + "|".join(edge_parts) + ")+"
        edge_regex = f"\\A{edge_atom}|{edge_atom}\\z"
    else:
        edge_regex = None
    return any_regex, edge_regex


def clean_string_expr(str_expr: str, any_regex: str | None, edge_regex: str | None) -> str:
    """Apply pre-check special-char cleaning to a Spark SQL STRING expression."""
    out = str_expr
    if any_regex:
        out = f"REGEXP_REPLACE({out}, {hex_str(any_regex)}, '')"
    if edge_regex:
        out = f"REGEXP_REPLACE({out}, {hex_str(edge_regex)}, '')"
    return out


def build_null_clean_regex(special_chars: list[dict[str, Any]]) -> str:
    """Build a Java/Spark regex that strips all whitespace/special characters marked for cleaning."""
    parts: list[str] = []
    for ch in special_chars:
        if not ch.get("enabled") or not ch.get("usedForNullClean"):
            continue
        val = ch.get("charValue") or ""
        if not val:
            continue
        if ch.get("isRegex"):
            parts.append(f"(?:{val})")
        else:
            parts.append(re.escape(val))
    if not parts:
        # Fallback to standard spaces + CR/LF/Tab if user disabled every whitespace clean char.
        return "[ \\t\\r\\n\\u3000\\u00a0\\u200b\\ufeff]+"
    return "(?:" + "|".join(parts) + ")+"


def blank_clean_expr(col_expr: str, clean_regex: str) -> str:
    return f"REGEXP_REPLACE(CAST({col_expr} AS STRING), {hex_str(clean_regex)}, '')"


def is_col_blank_expr(col_expr: str, col_type: str | None, clean_regex: str, clean_whitespace: bool = True) -> str:
    upper = (col_type or "STRING").upper()
    if not clean_whitespace:
        if upper in TEXT_TYPES or upper == "":
            return f"({col_expr} IS NULL OR CAST({col_expr} AS STRING) = '')"
        return f"({col_expr} IS NULL)"
    if upper in TEXT_TYPES or upper == "":
        return f"({col_expr} IS NULL OR {blank_clean_expr(col_expr, clean_regex)} = '')"
    return f"({col_expr} IS NULL)"


def build_base_subquery(
    table: dict[str, Any],
    engine: str,
    clean_regex: str,
    alias: str = "src",
    filter_label: str = "被监控表前置过滤条件",
) -> str:
    """Return a FROM-ready subquery for a monitored/standard table with blank-row & pre-filter rules."""
    ref = table_ref(table["datasetId"], table["datasetName"], engine)
    cols = table.get("columns") or []
    where_parts: list[str] = []
    if table.get("ignoreBlankRows") and cols:
        non_blank_checks = []
        for c in cols:
            col_expr = f"{alias}.{q_ident(c['name'])}"
            non_blank_checks.append(f"NOT {is_col_blank_expr(col_expr, c.get('type'), clean_regex, True)}")
        where_parts.append("(\n        " + "\n        OR ".join(non_blank_checks) + "\n    )")
    flt = validate_filter_sql(table.get("filterSql") or "", filter_label)
    if flt:
        where_parts.append(_format_filter_clause(flt, indent="    "))
    group_flt = validate_filter_sql(table.get("groupFilterSql") or "", "监控组表前置过滤条件")
    if group_flt:
        where_parts.append(_format_filter_clause(group_flt, indent="    "))
    where_clause = ("\n    WHERE " + "\n    AND ".join(where_parts)) if where_parts else ""
    return f"(\n    SELECT {alias}.*\n    FROM {ref} {alias}{where_clause}\n)"


def pk_display_expr(pks: list[str], alias: str = "a") -> str:
    if len(pks) == 1:
        return f"COALESCE(CAST({alias}.{q_ident(pks[0])} AS STRING), '<NULL>')"
    parts = [f"COALESCE(CAST({alias}.{q_ident(k)} AS STRING), '<NULL>')" for k in pks]
    return f"CONCAT_WS(' | ', {', '.join(parts)})"


def ensure_columns_exist(table_cols: list[dict[str, Any]], names: list[str], label: str):
    if not table_cols:
        return
    valid = {c["name"] for c in table_cols}
    missing = [n for n in names if n not in valid]
    if missing:
        raise MonitorError("COLUMN_NOT_FOUND", f"{label}不存在于表字段中：{'、'.join(missing)}")


def resolve_target_fields(table: dict[str, Any], config: dict[str, Any]) -> list[dict[str, Any]]:
    cols = table.get("columns") or []
    if not cols:
        raise MonitorError("NO_COLUMNS", f"被监控表「{table['datasetName']}」尚未获取字段列表，请先同步字段")
    scope = config.get("fieldScope") or "all"
    if scope == "selected":
        selected = set(config.get("selectedFields") or [])
        chosen = [c for c in cols if c["name"] in selected]
    else:
        excluded = set(config.get("excludedFields") or [])
        chosen = [c for c in cols if c["name"] not in excluded]
    if not chosen:
        raise MonitorError("NO_MONITORED_FIELDS", "请至少保留 1 个被监控字段")
    return chosen


def special_char_predicate(val_expr: str, ch: dict[str, Any]) -> str:
    """Return a Spark SQL boolean expression checking whether `val_expr` hits special char `ch`."""
    raw = ch.get("charValue") or ""
    if not raw:
        return "FALSE"
    mode = ch.get("matchMode") or "any"
    label = ch.get("name") or ch.get("code") or ""
    if ch.get("isRegex"):
        pattern = f"\\A(?:{raw})|(?:{raw})\\z" if mode == "edge" else raw
        return f"({val_expr} RLIKE {hex_str(pattern, label)})"
    if mode == "smart" and raw == " ":
        return f"({val_expr} RLIKE {hex_str(SMART_SPACE_INVALID_REGEX, label)})"
    encoded = hex_str(raw, label)
    if mode == "edge":
        n = len(raw)
        return (
            f"(INSTR({val_expr}, {encoded}) = 1 "
            f"OR (LENGTH({val_expr}) >= {n} AND SUBSTRING({val_expr}, LENGTH({val_expr}) - {n - 1}, {n}) = {encoded}))"
        )
    return f"(INSTR({val_expr}, {encoded}) > 0)"


@dataclass
class CompiledRule:
    module: str
    engine: str
    dataset_ids: list[str]
    summary_sql: str
    summary_columns: list[str]
    detail_sql: str
    detail_columns: list[str]
    extra_queries: dict[str, tuple[str, list[str]]] = field(default_factory=dict)
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class CompiledStandardPkCheck:
    engine: str
    dataset_id: str
    summary_sql: str
    summary_columns: list[str]
    sample_sql: str
    sample_columns: list[str]
    dataset_ids: list[str] = field(default_factory=list)


_FORBIDDEN_CUSTOM_SQL_NODES = (
    exp.Insert,
    exp.Update,
    exp.Delete,
    exp.Drop,
    exp.Create,
    exp.Alter,
    exp.Merge,
    exp.Command,
)


def parse_and_resolve_standard_pk_sql(
    custom_sql: str,
    lookup_fn,
    bindings: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Validate read-only Spark SQL for a standard PK set and rewrite dataset refs for spark_local."""
    sql = (custom_sql or "").strip().rstrip(";").strip()
    if not sql:
        raise MonitorError("INVALID_STANDARD_PK_SQL", "请填写标准编码自定义 SQL 查询语句")
    try:
        statements = [s for s in sqlglot.parse(sql, read="spark") if s is not None]
    except (ParseError, TokenError) as e:
        raise MonitorError("INVALID_STANDARD_PK_SQL", f"自定义 SQL 语法无效：{e}") from None
    if len(statements) != 1:
        raise MonitorError("INVALID_STANDARD_PK_SQL", "自定义 SQL 仅支持单条只读 SELECT / WITH 查询语句")
    tree = statements[0]
    if not isinstance(tree, exp.Query) or any(tree.find(node) is not None for node in _FORBIDDEN_CUSTOM_SQL_NODES):
        raise MonitorError("INVALID_STANDARD_PK_SQL", "自定义 SQL 仅允许只读 SELECT / WITH 查询，不支持写操作或 DDL")

    ctes = {c.alias_or_name for c in tree.find_all(exp.CTE) if c.alias_or_name}
    bind_map = dict(bindings or {})
    resolved: dict[str, dict[str, str]] = {}
    unknown: list[str] = []

    for tbl in tree.find_all(exp.Table):
        if not tbl.name:
            continue
        full = ".".join(p for p in (tbl.catalog, tbl.db, tbl.name) if p)
        if full in ctes or (not tbl.catalog and not tbl.db and tbl.name in ctes):
            continue
        if full in resolved:
            continue
        if full in bind_map:
            resolved[full] = {"datasetId": bind_map[full], "datasetName": full}
            continue
        hits = lookup_fn(full) or []
        if len(hits) == 1:
            resolved[full] = {"datasetId": hits[0]["id"], "datasetName": hits[0]["name"]}
        elif len(hits) > 1:
            raise MonitorError(
                "AMBIGUOUS_TABLE",
                f"自定义 SQL 引用的数据集「{full}」在观远目录中存在 {len(hits)} 个同名表，请先确认唯一名称",
                name=full,
                candidates=hits,
            )
        else:
            if full not in unknown:
                unknown.append(full)

    if unknown:
        raise MonitorError(
            "UNKNOWN_TABLE",
            f"自定义 SQL 中未找到观远数据集：{'、'.join(unknown)}（请先同步目录或检查表名拼写）",
            names=unknown,
        )

    local_tree = tree.copy()
    for tbl in local_tree.find_all(exp.Table):
        if not tbl.name:
            continue
        full = ".".join(p for p in (tbl.catalog, tbl.db, tbl.name) if p)
        if full not in resolved:
            continue
        orig_name = tbl.name
        orig_alias = tbl.args.get("alias")
        tbl.set("catalog", None)
        tbl.set("db", exp.to_identifier("monitor_db", quoted=False))
        tbl.set("this", exp.to_identifier(spark_table_name(resolved[full]["datasetId"]), quoted=True))
        if orig_alias is None and orig_name:
            tbl.set("alias", exp.TableAlias(this=exp.to_identifier(orig_name, quoted=True)))

    spark_local_sql = local_tree.sql(dialect="spark")
    unique_sources: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    for item in resolved.values():
        ds_id = item["datasetId"]
        if ds_id not in seen_ids:
            seen_ids.add(ds_id)
            unique_sources.append(item)

    return {
        "normalizedSql": sql,
        "sparkLocalSql": spark_local_sql,
        "guanSql": sql,
        "datasetIds": [s["datasetId"] for s in unique_sources],
        "sourceDatasets": unique_sources,
    }


def compile_standard_pk_validation(
    source: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    sample_limit: int = 20,
) -> CompiledStandardPkCheck:
    """Compile data-level validation SQL for a standard PK source (table mode or custom SQL mode)."""
    if engine not in ("spark_local", "guan_sql"):
        raise MonitorError("INVALID_ENGINE", f"未知执行引擎：{engine}")
    pks: list[str] = [str(k).strip() for k in (source.get("primaryKeys") or []) if str(k).strip()]
    if not pks:
        raise MonitorError("INVALID_STANDARD_PK", "请至少选择 1 个标准编码字段")
    if len(set(pks)) != len(pks):
        raise MonitorError("INVALID_STANDARD_PK", "标准编码字段不能重复选择")
    ensure_columns_exist(source.get("columns") or [], pks, "标准编码字段")

    source_mode = source.get("sourceMode") or "table"
    clean_regex = build_null_clean_regex(special_chars)
    any_clean_regex, edge_clean_regex = build_clean_regexes(special_chars)

    def norm_expr(alias: str, col: str) -> str:
        c = f"CAST({alias}.{q_ident(col)} AS STRING)"
        return f"NULLIF({clean_string_expr(c, any_clean_regex, edge_clean_regex)}, '')"

    null_checks = [
        f"({is_col_blank_expr(f'a.{q_ident(k)}', None, clean_regex, True)})" for k in pks
    ]
    pk_is_null_expr = " OR ".join(null_checks)
    norm_selects = [f"{norm_expr('a', k)} AS `__pk_{i}`" for i, k in enumerate(pks)]
    norm_cols = [f"`__pk_{i}`" for i in range(len(pks))]
    if len(pks) == 1:
        pk_key_expr = norm_expr("a", pks[0])
    else:
        pk_key_expr = f"CONCAT_WS(decode(unhex('1f'), 'UTF-8'), {', '.join(norm_expr('a', k) for k in pks)})"

    all_col_names = [c["name"] for c in (source.get("columns") or [])]
    extra_preview = [c for c in all_col_names if c not in pks][:4]
    preview_cols = list(dict.fromkeys([*pks, *extra_preview]))
    preview_select_a = "".join(f"\n        ,a.{q_ident(c)} AS {q_ident(c)}" for c in preview_cols)
    preview_select_t1 = "".join(f"\n    ,t1.{q_ident(c)} AS {q_ident(c)}" for c in preview_cols)

    if source_mode == "sql":
        raw_sql = (source.get("sparkLocalSql") if engine == "spark_local" else source.get("guanSql")) or source.get("customSql") or ""
        raw_sql = raw_sql.strip().rstrip(";").strip()
        if not raw_sql:
            raise MonitorError("INVALID_STANDARD_PK_SQL", "自定义 SQL 不能为空")
        base_sql = f"(\n    {raw_sql}\n)"
        ignore_null_pks = bool(source.get("ignoreBlankRows", True))
        ds_ids = list(
            dict.fromkeys(
                [d for d in (source.get("sourceDatasetIds") or []) if d]
                or [s.get("datasetId") for s in (source.get("sourceDatasets") or []) if isinstance(s, dict) and s.get("datasetId")]
            )
        )
    else:
        base_sql = build_base_subquery(source, engine, clean_regex, alias="src", filter_label="标准编码前置过滤条件")
        ignore_null_pks = False
        ds_ids = [source["datasetId"]] if source.get("datasetId") else []

    dup_on = " AND ".join(f"a.`__pk_{i}` = d.`__pk_{i}`" for i in range(len(pks)))
    group_list = ", ".join(norm_cols)
    dup_join = (
        f"\n    LEFT JOIN (\n"
        f"        SELECT\n"
        f"         {group_list}\n"
        f"        ,COUNT(1) AS `__dup_count`\n"
        f"        FROM (\n"
        f"            SELECT\n"
        f"             {', '.join(norm_selects)}\n"
        f"            ,CASE WHEN {pk_is_null_expr} THEN 1 ELSE 0 END AS `__pk_is_null`\n"
        f"            FROM {base_sql} a\n"
        f"        ) g\n"
        f"        WHERE g.`__pk_is_null` = 0\n"
        f"        GROUP BY {group_list}\n"
        f"    ) d ON a.`__pk_is_null` = 0 AND {dup_on}"
    )

    enriched_sql = (
        f"(\n"
        f"    SELECT\n"
        f"     a.`__pk_value` AS `__pk_value`\n"
        f"    ,a.`__pk_key` AS `__pk_key`\n"
        f"    ,a.`__pk_is_null` AS `__pk_is_null`\n"
        f"    ,COALESCE(d.`__dup_count`, 1) AS `__dup_count`"
        f"{preview_select_a}\n"
        f"    FROM (\n"
        f"        SELECT\n"
        f"         {pk_display_expr(pks, 'a')} AS `__pk_value`\n"
        f"        ,{pk_key_expr} AS `__pk_key`\n"
        f"        ,CASE WHEN {pk_is_null_expr} THEN 1 ELSE 0 END AS `__pk_is_null`\n"
        f"        ,{', '.join(norm_selects)}"
        f"{preview_select_a}\n"
        f"        FROM {base_sql} a\n"
        f"    ) a"
        f"{dup_join}\n"
        f")"
    )

    is_dup_cond = "t1.`__pk_is_null` = 0 AND t1.`__dup_count` > 1"
    if source_mode == "sql":
        if ignore_null_pks:
            is_any_cond = f"({is_dup_cond})"
            summary_sql = (
                f"SELECT\n"
                f" COUNT(1) AS `raw_rows`\n"
                f",COALESCE(SUM(CASE WHEN t1.`__pk_is_null` = 1 THEN 1 ELSE 0 END), 0) AS `ignored_null_rows`\n"
                f",COALESCE(SUM(CASE WHEN t1.`__pk_is_null` = 0 THEN 1 ELSE 0 END), 0) AS `total_rows`\n"
                f",COUNT(DISTINCT CASE WHEN t1.`__pk_is_null` = 0 THEN t1.`__pk_key` END) AS `distinct_pk_count`\n"
                f",0 AS `null_pk_rows`\n"
                f",COUNT(DISTINCT CASE WHEN {is_dup_cond} THEN t1.`__pk_key` END) AS `dup_pk_groups`\n"
                f",COALESCE(SUM(CASE WHEN {is_dup_cond} THEN 1 ELSE 0 END), 0) AS `dup_pk_rows`\n"
                f"FROM {enriched_sql} t1\n;"
            )
        else:
            is_any_cond = f"(t1.`__pk_is_null` = 1 OR ({is_dup_cond}))"
            summary_sql = (
                f"SELECT\n"
                f" COUNT(1) AS `raw_rows`\n"
                f",0 AS `ignored_null_rows`\n"
                f",COUNT(1) AS `total_rows`\n"
                f",COUNT(DISTINCT CASE WHEN t1.`__pk_is_null` = 0 THEN t1.`__pk_key` END) AS `distinct_pk_count`\n"
                f",COALESCE(SUM(CASE WHEN t1.`__pk_is_null` = 1 THEN 1 ELSE 0 END), 0) AS `null_pk_rows`\n"
                f",COUNT(DISTINCT CASE WHEN {is_dup_cond} THEN t1.`__pk_key` END) AS `dup_pk_groups`\n"
                f",COALESCE(SUM(CASE WHEN {is_dup_cond} THEN 1 ELSE 0 END), 0) AS `dup_pk_rows`\n"
                f"FROM {enriched_sql} t1\n;"
            )
        summary_cols = [
            "raw_rows",
            "ignored_null_rows",
            "total_rows",
            "distinct_pk_count",
            "null_pk_rows",
            "dup_pk_groups",
            "dup_pk_rows",
        ]
    else:
        is_any_cond = f"(t1.`__pk_is_null` = 1 OR ({is_dup_cond}))"
        summary_sql = (
            f"SELECT\n"
            f" COUNT(1) AS `total_rows`\n"
            f",COUNT(DISTINCT CASE WHEN t1.`__pk_is_null` = 0 THEN t1.`__pk_key` END) AS `distinct_pk_count`\n"
            f",COALESCE(SUM(CASE WHEN t1.`__pk_is_null` = 1 THEN 1 ELSE 0 END), 0) AS `null_pk_rows`\n"
            f",COUNT(DISTINCT CASE WHEN {is_dup_cond} THEN t1.`__pk_key` END) AS `dup_pk_groups`\n"
            f",COALESCE(SUM(CASE WHEN {is_dup_cond} THEN 1 ELSE 0 END), 0) AS `dup_pk_rows`\n"
            f"FROM {enriched_sql} t1\n;"
        )
        summary_cols = ["total_rows", "distinct_pk_count", "null_pk_rows", "dup_pk_groups", "dup_pk_rows"]

    sample_sql = (
        f"SELECT\n"
        f" CASE WHEN t1.`__pk_is_null` = 1 THEN '主键为空' ELSE '主键重复' END AS `__anomaly_type`\n"
        f",t1.`__pk_value` AS `__pk_value`\n"
        f",t1.`__dup_count` AS `__dup_count`"
        f"{preview_select_t1}\n"
        f"FROM {enriched_sql} t1\n"
        f"WHERE {is_any_cond}\n"
        f"ORDER BY t1.`__pk_is_null` DESC, t1.`__dup_count` DESC, t1.`__pk_value` ASC\n"
        f"LIMIT {int(sample_limit)}\n;"
    )
    sample_cols = ["__anomaly_type", "__pk_value", "__dup_count", *preview_cols]

    return CompiledStandardPkCheck(
        engine=engine,
        dataset_id=source.get("datasetId") or (ds_ids[0] if ds_ids else ""),
        dataset_ids=ds_ids,
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        sample_sql=sample_sql,
        sample_columns=sample_cols,
    )


def normalize_standard_key_mapping(raw: Any) -> dict[str, str] | None:
    """Normalize `standardKeyMapping` to {monitoredPkField: standardPkField}; None when absent."""
    if raw is None:
        return None
    items: list[tuple[Any, Any]] = []
    if isinstance(raw, dict):
        items = list(raw.items())
    elif isinstance(raw, list):
        for it in raw:
            if isinstance(it, dict):
                items.append((it.get("field"), it.get("standardField")))
    else:
        raise MonitorError("INVALID_CONFIG", "主键字段映射格式无效")
    out: dict[str, str] = {}
    for k, v in items:
        ks = str(k or "").strip()
        vs = str(v or "").strip()
        if ks and vs:
            out[ks] = vs
    return out


def resolve_standard_key_mapping(
    pks: list[str],
    std_pks: list[str],
    config: dict[str, Any],
    std_name: str = "",
) -> list[tuple[int, str]]:
    """Return [(monitored_pk_index, standard_pk_field)] pairs used for the standard-source existence check.

    New configs use `standardKeyMapping` (partial: monitored fields not listed are 「不校验」, but every
    standard PK field must be mapped exactly once). Legacy configs fall back to `standardKeyColumns`
    (or the standard PK order) mapped positionally with equal arity.
    """
    mapping = normalize_standard_key_mapping(config.get("standardKeyMapping"))
    if mapping is not None:
        if not mapping:
            raise MonitorError("INVALID_CONFIG", "请至少为一个被监控表主键字段映射标准主键字段")
        unknown_src = [k for k in mapping if k not in pks]
        if unknown_src:
            raise MonitorError(
                "INVALID_CONFIG",
                f"主键字段映射中的字段不属于被监控表主键：{'、'.join(unknown_src)}",
            )
        unknown_std = sorted({v for v in mapping.values() if v not in std_pks})
        if unknown_std:
            raise MonitorError(
                "INVALID_CONFIG",
                f"主键字段映射中的字段不属于标准主键「{std_name}」（{' + '.join(std_pks)}）：{'、'.join(unknown_std)}",
            )
        values = list(mapping.values())
        dup = sorted({v for v in values if values.count(v) > 1})
        if dup:
            raise MonitorError("INVALID_CONFIG", f"标准主键字段不能重复映射：{'、'.join(dup)}")
        unmapped = [s for s in std_pks if s not in values]
        if unmapped:
            raise MonitorError(
                "INVALID_CONFIG",
                f"标准主键字段尚未映射到被监控表主键字段：{'、'.join(unmapped)}",
            )
        return [(i, mapping[pk]) for i, pk in enumerate(pks) if pk in mapping]

    custom_order = config.get("standardKeyColumns")
    if custom_order:
        ref_keys = [str(k).strip() for k in custom_order if str(k).strip()]
        if len(ref_keys) != len(std_pks) or sorted(ref_keys) != sorted(std_pks):
            raise MonitorError(
                "INVALID_CONFIG",
                f"主键映射字段必须与标准主键「{std_name}」已配置字段（{' + '.join(std_pks)}）一致",
            )
    else:
        ref_keys = list(std_pks)
    if len(ref_keys) != len(pks):
        raise MonitorError(
            "INVALID_CONFIG",
            f"标准主键字段数量（{len(ref_keys)}）与被监控表主键字段数量（{len(pks)}）不一致，请配置主键字段映射（可将部分字段设为「不校验」）",
        )
    return list(enumerate(ref_keys))


def normalize_code_field_mapping(
    raw: Any,
    fallback_field: str | None = None,
    std_pks: list[str] | None = None,
) -> dict[str, str]:
    """Normalize `fieldMapping` for invalid_code to {monitoredField: standardCodeField}."""
    if raw is None:
        f = str(fallback_field or "").strip()
        if f and std_pks and len(std_pks) == 1:
            return {f: std_pks[0]}
        return {}
    items: list[tuple[Any, Any]] = []
    if isinstance(raw, dict):
        items = list(raw.items())
    elif isinstance(raw, list):
        for it in raw:
            if isinstance(it, dict):
                items.append((it.get("field"), it.get("standardField")))
    else:
        raise MonitorError("INVALID_CONFIG", "编码字段映射格式无效")
    out: dict[str, str] = {}
    for k, v in items:
        ks = str(k or "").strip()
        vs = str(v or "").strip()
        if ks and vs:
            out[ks] = vs
    return out


def resolve_code_field_mapping(
    table_cols: list[dict[str, Any]],
    std_pks: list[str],
    config: dict[str, Any],
    std_name: str = "",
) -> list[tuple[str, str]]:
    """Return [(monitored_col_name, standard_code_field)] pairs in standard-code order."""
    mapping = normalize_code_field_mapping(
        config.get("fieldMapping"),
        fallback_field=config.get("field"),
        std_pks=std_pks,
    )
    if not mapping:
        raise MonitorError("INVALID_CONFIG", "请为每个标准编码字段选择对应的被监控表字段")
    src_fields = list(mapping.keys())
    ensure_columns_exist(table_cols, src_fields, "待校验编码字段")
    unknown_std = sorted({v for v in mapping.values() if v not in std_pks})
    if unknown_std:
        raise MonitorError(
            "INVALID_CONFIG",
            f"字段映射中的目标字段不属于标准编码「{std_name}」（{' + '.join(std_pks)}）：{'、'.join(unknown_std)}",
        )
    values = list(mapping.values())
    dup = sorted({v for v in values if values.count(v) > 1})
    if dup:
        raise MonitorError("INVALID_CONFIG", f"标准编码字段不能重复映射：{'、'.join(dup)}")
    unmapped = [s for s in std_pks if s not in values]
    if unmapped:
        raise MonitorError(
            "INVALID_CONFIG",
            f"标准编码字段尚未映射到被监控表字段：{'、'.join(unmapped)}",
        )
    reverse = {std_f: src_f for src_f, std_f in mapping.items()}
    return [(reverse[sk], sk) for sk in std_pks]


def compile_primary_key(
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int,
    standard_pk: dict[str, Any] | None = None,
) -> CompiledRule:
    """Compile primary-key duplication check (null primary keys are skipped and handled by missing_value)."""
    del standard_pk  # Kept in signature for compatibility; code validity now lives in `invalid_code`.
    pks: list[str] = list(table.get("primaryKeys") or [])
    if not pks:
        raise MonitorError("NO_PRIMARY_KEY", f"被监控表「{table['datasetName']}」尚未配置主键字段，请先在「被监控表管理」中设置")
    ensure_columns_exist(table.get("columns") or [], pks, "主键字段")

    clean_spec = bool(config.get("cleanSpecialChars", config.get("trimBeforeCompare", True)))
    clean_regex = build_null_clean_regex(special_chars)
    any_clean_regex, edge_clean_regex = build_clean_regexes(special_chars)
    base_sql = build_base_subquery(table, engine, clean_regex, alias="src")

    def norm_expr(alias: str, col: str) -> str:
        c = f"CAST({alias}.{q_ident(col)} AS STRING)"
        if clean_spec:
            return f"NULLIF({clean_string_expr(c, any_clean_regex, edge_clean_regex)}, '')"
        return f"NULLIF({c}, '')"

    null_checks = [
        f"({is_col_blank_expr(f'a.{q_ident(k)}', None, clean_regex, clean_spec)})" for k in pks
    ]
    pk_is_null_expr = " OR ".join(null_checks)
    norm_selects = [f"{norm_expr('a', k)} AS `__pk_{i}`" for i, k in enumerate(pks)]
    norm_cols = [f"`__pk_{i}`" for i in range(len(pks))]
    if len(pks) == 1:
        pk_key_expr = norm_expr("a", pks[0])
    else:
        pk_key_expr = f"CONCAT_WS(decode(unhex('1f'), 'UTF-8'), {', '.join(norm_expr('a', k) for k in pks)})"

    all_col_names = [c["name"] for c in (table.get("columns") or [])]
    extra_preview = [c for c in all_col_names if c not in pks][:4]
    preview_cols = list(dict.fromkeys([*pks, *extra_preview]))
    preview_select_a = "".join(f"\n        ,a.{q_ident(c)} AS {q_ident(c)}" for c in preview_cols)
    preview_select_t1 = "".join(f"\n    ,t1.{q_ident(c)} AS {q_ident(c)}" for c in preview_cols)

    dup_on = " AND ".join(f"a.`__pk_{i}` = d.`__pk_{i}`" for i in range(len(pks)))
    group_list = ", ".join(norm_cols)
    dup_join = (
        f"\n    LEFT JOIN (\n"
        f"        SELECT\n"
        f"         {group_list}\n"
        f"        ,COUNT(1) AS `__dup_count`\n"
        f"        FROM (\n"
        f"            SELECT\n"
        f"             {', '.join(norm_selects)}\n"
        f"            ,CASE WHEN {pk_is_null_expr} THEN 1 ELSE 0 END AS `__pk_is_null`\n"
        f"            FROM {base_sql} a\n"
        f"        ) g\n"
        f"        WHERE g.`__pk_is_null` = 0\n"
        f"        GROUP BY {group_list}\n"
        f"    ) d ON a.`__pk_is_null` = 0 AND {dup_on}"
    )

    enriched_sql = (
        f"(\n"
        f"    SELECT\n"
        f"     a.`__pk_value` AS `__pk_value`\n"
        f"    ,a.`__pk_key` AS `__pk_key`\n"
        f"    ,a.`__pk_is_null` AS `__pk_is_null`\n"
        f"    ,COALESCE(d.`__dup_count`, 1) AS `__dup_count`"
        f"{''.join(f', a.`__pk_{i}`' for i in range(len(pks)))}"
        f"{preview_select_a}\n"
        f"    FROM (\n"
        f"        SELECT\n"
        f"         {pk_display_expr(pks, 'a')} AS `__pk_value`\n"
        f"        ,{pk_key_expr} AS `__pk_key`\n"
        f"        ,CASE WHEN {pk_is_null_expr} THEN 1 ELSE 0 END AS `__pk_is_null`\n"
        f"        ,{', '.join(norm_selects)}"
        f"{preview_select_a}\n"
        f"        FROM {base_sql} a\n"
        f"    ) a"
        f"{dup_join}\n"
        f")"
    )

    is_dup_cond = "t1.`__pk_is_null` = 0 AND t1.`__dup_count` > 1"
    summary_sql = (
        f"SELECT\n"
        f" COUNT(1) AS `total_rows`\n"
        f",COALESCE(SUM(CASE WHEN t1.`__pk_is_null` = 1 THEN 1 ELSE 0 END), 0) AS `null_pk_rows`\n"
        f",COALESCE(SUM(CASE WHEN t1.`__pk_is_null` = 0 THEN 1 ELSE 0 END), 0) AS `checked_rows`\n"
        f",COUNT(DISTINCT CASE WHEN {is_dup_cond} THEN t1.`__pk_key` END) AS `dup_pk_groups`\n"
        f",COALESCE(SUM(CASE WHEN {is_dup_cond} THEN 1 ELSE 0 END), 0) AS `dup_pk_rows`\n"
        f",COALESCE(SUM(CASE WHEN {is_dup_cond} THEN 1 ELSE 0 END), 0) AS `anomaly_rows`\n"
        f"FROM {enriched_sql} t1\n;"
    )
    summary_cols = [
        "total_rows",
        "null_pk_rows",
        "checked_rows",
        "dup_pk_groups",
        "dup_pk_rows",
        "anomaly_rows",
    ]
    detail_sql = (
        f"SELECT\n"
        f" '主键重复' AS `__anomaly_type`\n"
        f",t1.`__pk_value` AS `__pk_value`\n"
        f",t1.`__dup_count` AS `__dup_count`"
        f"{preview_select_t1}\n"
        f"FROM {enriched_sql} t1\n"
        f"WHERE {is_dup_cond}\n"
        f"ORDER BY t1.`__dup_count` DESC, t1.`__pk_value` ASC\n"
        f"LIMIT {int(detail_limit)}\n;"
    )
    detail_cols = ["__anomaly_type", "__pk_value", "__dup_count", *preview_cols]

    return CompiledRule(
        module="primary_key",
        engine=engine,
        dataset_ids=[table["datasetId"]],
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        detail_sql=detail_sql,
        detail_columns=detail_cols,
        meta={
            "primaryKeys": pks,
            "cleanSpecialChars": clean_spec,
        },
    )


def compile_invalid_code(
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int,
    standard_pk: dict[str, Any] | None = None,
) -> CompiledRule:
    """Compile code-existence check against a configured standard code source for arbitrary table field(s)."""
    if not standard_pk:
        raise MonitorError(
            "STANDARD_PK_REQUIRED",
            "异常编码检测必须先在「标准编码管理」中配置并选择一个标准编码来源",
        )
    std_pks = [str(k).strip() for k in (standard_pk.get("primaryKeys") or []) if str(k).strip()]
    if not std_pks:
        raise MonitorError("INVALID_STANDARD_PK", f"标准编码「{standard_pk.get('name') or ''}」尚未配置编码字段")
    ensure_columns_exist(standard_pk.get("columns") or [], std_pks, "标准编码字段")

    key_pairs = resolve_code_field_mapping(
        table.get("columns") or [],
        std_pks,
        config,
        str(standard_pk.get("name") or ""),
    )
    src_fields = [sf for sf, _ in key_pairs]
    ref_keys = [rk for _, rk in key_pairs]

    ignore_null = bool(config.get("ignoreNull", True))
    clean_spec = bool(config.get("cleanSpecialChars", config.get("trimBeforeCompare", True)))
    clean_regex = build_null_clean_regex(special_chars)
    any_clean_regex, edge_clean_regex = build_clean_regexes(special_chars)
    base_sql = build_base_subquery(table, engine, clean_regex, alias="src")

    dataset_ids = [table["datasetId"]]
    ref_source_mode = standard_pk.get("sourceMode") or "table"
    ref_custom_sql = ""
    ref_source_datasets: list[dict[str, str]] = []
    ref_filter = ""
    if ref_source_mode == "sql":
        ref_custom_sql = (
            (standard_pk.get("sparkLocalSql") if engine == "spark_local" else standard_pk.get("guanSql"))
            or standard_pk.get("customSql")
            or ""
        ).strip().rstrip(";").strip()
        if not ref_custom_sql:
            raise MonitorError("INVALID_STANDARD_PK_SQL", f"标准编码「{standard_pk.get('name') or ''}」缺少自定义 SQL")
        ref_source_datasets = list(standard_pk.get("sourceDatasets") or [])
        ref_ds_id = standard_pk.get("datasetId") or (ref_source_datasets[0]["datasetId"] if ref_source_datasets else "")
        ref_ds_name = standard_pk.get("datasetName") or (
            "、".join(s["datasetName"] for s in ref_source_datasets) if ref_source_datasets else "自定义 SQL"
        )
        extra_ds_ids = list(standard_pk.get("sourceDatasetIds") or []) or [
            s.get("datasetId") for s in ref_source_datasets if isinstance(s, dict) and s.get("datasetId")
        ]
        for d in extra_ds_ids:
            if d and d not in dataset_ids:
                dataset_ids.append(d)
    else:
        ref_ds_id = (standard_pk.get("datasetId") or "").strip()
        ref_ds_name = (standard_pk.get("datasetName") or "").strip()
        if not ref_ds_id or not ref_ds_name:
            raise MonitorError("INVALID_STANDARD_PK", "标准编码缺少来源数据集信息")
        ref_filter = validate_filter_sql(standard_pk.get("filterSql") or "", "标准编码前置过滤条件")
        if ref_ds_id not in dataset_ids:
            dataset_ids.append(ref_ds_id)

    def norm_expr(alias: str, col: str) -> str:
        c = f"CAST({alias}.{q_ident(col)} AS STRING)"
        if clean_spec:
            return f"NULLIF({clean_string_expr(c, any_clean_regex, edge_clean_regex)}, '')"
        return f"NULLIF({c}, '')"

    pks: list[str] = list(table.get("primaryKeys") or [])
    pk_expr = pk_display_expr(pks, "a") if pks else "CAST(MONOTONICALLY_INCREASING_ID() AS STRING)"

    null_checks = [f"({is_col_blank_expr(f'a.{q_ident(sf)}', None, clean_regex, clean_spec)})" for sf in src_fields]
    code_is_null_expr = " OR ".join(null_checks)
    norm_selects = [f"{norm_expr('a', sf)} AS `__code_{i}`" for i, sf in enumerate(src_fields)]
    if len(src_fields) == 1:
        code_key_expr = norm_expr("a", src_fields[0])
        code_val_expr = f"CASE WHEN a.`__code_is_null` = 1 THEN '<空值>' ELSE a.`__code_0` END"
    else:
        code_key_expr = f"CONCAT_WS(decode(unhex('1f'), 'UTF-8'), {', '.join(norm_expr('a', sf) for sf in src_fields)})"
        code_val_expr = (
            "CASE WHEN a.`__code_is_null` = 1 THEN '<空值>' ELSE "
            f"CONCAT_WS(' | ', {', '.join(f'a.`__code_{i}`' for i in range(len(src_fields)))}) END"
        )

    all_col_names = [c["name"] for c in (table.get("columns") or [])]
    extra_preview = [c for c in all_col_names if c not in src_fields and c not in pks][:4]
    preview_cols = list(dict.fromkeys([*src_fields, *pks, *extra_preview]))
    preview_select_a = "".join(f"\n        ,a.{q_ident(c)} AS {q_ident(c)}" for c in preview_cols)
    preview_select_t1 = "".join(f"\n    ,t1.{q_ident(c)} AS {q_ident(c)}" for c in preview_cols)

    r_selects = [f"{norm_expr('r', rk)} AS `__ref_{i}`" for i, rk in enumerate(ref_keys)]
    r_not_null = " AND ".join(f"{norm_expr('r', rk)} IS NOT NULL" for rk in ref_keys)
    if ref_source_mode == "sql":
        ref_from = f"(\n            {ref_custom_sql}\n        ) r"
        r_where = f"WHERE {r_not_null}"
    elif standard_pk.get("ignoreBlankRows") and (standard_pk.get("columns") or []):
        ref_from = f"{build_base_subquery(standard_pk, engine, clean_regex, alias='r_src', filter_label='标准编码前置过滤条件')} r"
        r_where = f"WHERE {r_not_null}"
    else:
        r_ref = table_ref(ref_ds_id, ref_ds_name, engine)
        ref_from = f"{r_ref} r"
        r_where = f"WHERE {r_not_null}" + (
            f"\n        AND {_format_filter_clause(ref_filter, indent='        ')}" if ref_filter else ""
        )
    r_on = " AND ".join(f"a.`__code_{i}` = ref.`__ref_{i}`" for i in range(len(key_pairs)))
    ref_join = (
        f"\n    LEFT JOIN (\n"
        f"        SELECT DISTINCT\n"
        f"         {', '.join(r_selects)}\n"
        f"        FROM {ref_from}\n"
        f"        {r_where}\n"
        f"    ) ref ON a.`__code_is_null` = 0 AND {r_on}"
    )

    if ignore_null:
        is_invalid_expr = "CASE WHEN a.`__code_is_null` = 0 AND ref.`__ref_0` IS NULL THEN 1 ELSE 0 END"
        type_expr = "'标准编码不存在'"
    else:
        is_invalid_expr = "CASE WHEN a.`__code_is_null` = 1 THEN 1 WHEN ref.`__ref_0` IS NULL THEN 1 ELSE 0 END"
        type_expr = "CASE WHEN a.`__code_is_null` = 1 THEN '编码为空' ELSE '标准编码不存在' END"

    evaluated_sql = (
        f"(\n"
        f"    SELECT\n"
        f"     a.`__pk_value` AS `__pk_value`\n"
        f"    ,a.`__code_key` AS `__code_key`\n"
        f"    ,a.`__code_is_null` AS `__code_is_null`\n"
        f"    ,{code_val_expr} AS `__code_value`\n"
        f"    ,{is_invalid_expr} AS `__is_invalid`\n"
        f"    ,{type_expr} AS `__anomaly_type`"
        f"{preview_select_a}\n"
        f"    FROM (\n"
        f"        SELECT\n"
        f"         {pk_expr} AS `__pk_value`\n"
        f"        ,{code_key_expr} AS `__code_key`\n"
        f"        ,CASE WHEN {code_is_null_expr} THEN 1 ELSE 0 END AS `__code_is_null`\n"
        f"        ,{', '.join(norm_selects)}"
        f"{preview_select_a}\n"
        f"        FROM {base_sql} a\n"
        f"    ) a"
        f"{ref_join}\n"
        f")"
    )

    summary_sql = (
        f"SELECT\n"
        f" COUNT(1) AS `total_rows`\n"
        f",COALESCE(SUM(CASE WHEN t1.`__code_is_null` = 1 THEN 1 ELSE 0 END), 0) AS `null_rows`\n"
        f",COALESCE(SUM(CASE WHEN t1.`__code_is_null` = 0 OR {0 if ignore_null else 1} = 1 THEN 1 ELSE 0 END), 0) AS `checked_rows`\n"
        f",COALESCE(SUM(t1.`__is_invalid`), 0) AS `anomaly_rows`\n"
        f",COUNT(DISTINCT CASE WHEN t1.`__is_invalid` = 1 AND t1.`__code_is_null` = 0 THEN t1.`__code_key` END) AS `invalid_distinct`\n"
        f"FROM {evaluated_sql} t1\n;"
    )
    summary_cols = ["total_rows", "null_rows", "checked_rows", "anomaly_rows", "invalid_distinct"]

    top_invalid_sql = (
        f"SELECT\n"
        f" t1.`__code_value` AS `value`\n"
        f",COUNT(1) AS `cnt`\n"
        f"FROM {evaluated_sql} t1\n"
        f"WHERE t1.`__is_invalid` = 1\n"
        f"GROUP BY t1.`__code_value`\n"
        f"ORDER BY `cnt` DESC, `value` ASC\n"
        f"LIMIT 20\n;"
    )

    detail_sql = (
        f"SELECT\n"
        f" t1.`__anomaly_type` AS `__anomaly_type`\n"
        f",t1.`__pk_value` AS `__pk_value`\n"
        f",t1.`__code_value` AS `__code_value`"
        f"{preview_select_t1}\n"
        f"FROM {evaluated_sql} t1\n"
        f"WHERE t1.`__is_invalid` = 1\n"
        f"ORDER BY t1.`__code_is_null` DESC, t1.`__code_value` ASC, t1.`__pk_value` ASC\n"
        f"LIMIT {int(detail_limit)}\n;"
    )
    detail_cols = ["__anomaly_type", "__pk_value", "__code_value", *preview_cols]

    return CompiledRule(
        module="invalid_code",
        engine=engine,
        dataset_ids=dataset_ids,
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        detail_sql=detail_sql,
        detail_columns=detail_cols,
        extra_queries={"topInvalid": (top_invalid_sql, ["value", "cnt"])},
        meta={
            "standardPkId": standard_pk["id"],
            "standardPkName": standard_pk.get("name"),
            "standardPkSourceMode": ref_source_mode,
            "standardPkCustomSql": (standard_pk.get("customSql") or "") if ref_source_mode == "sql" else "",
            "referenceSourceDatasets": ref_source_datasets if ref_source_mode == "sql" else [],
            "referenceDatasetId": ref_ds_id,
            "referenceDatasetName": ref_ds_name,
            "referenceKeyColumns": ref_keys,
            "fieldMapping": [{"field": sf, "standardField": rk} for sf, rk in key_pairs],
            "monitoredFields": src_fields,
            "referenceFilterSql": ref_filter,
            "ignoreNull": ignore_null,
            "cleanSpecialChars": clean_spec,
        },
    )


def compile_content_logic(
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int,
) -> CompiledRule:
    field_name = (config.get("field") or "").strip()
    if not field_name:
        raise MonitorError("INVALID_CONFIG", "内容逻辑校验必须选择一个监控字段")
    ensure_columns_exist(table.get("columns") or [], [field_name], "监控字段")

    mode = config.get("mode") or "enum"
    ignore_null = bool(config.get("ignoreNull", True))
    trim_chk = bool(config.get("trimBeforeCheck", True))
    clean_regex = build_null_clean_regex(special_chars)
    any_clean_regex, edge_clean_regex = build_clean_regexes(special_chars)
    base_sql = build_base_subquery(table, engine, clean_regex, alias="src")

    pks: list[str] = list(table.get("primaryKeys") or [])
    pk_expr = pk_display_expr(pks, "a") if pks else "CAST(MONOTONICALLY_INCREASING_ID() AS STRING)"

    raw_col = f"CAST(a.{q_ident(field_name)} AS STRING)"
    val_expr = clean_string_expr(raw_col, any_clean_regex, edge_clean_regex) if trim_chk else raw_col
    is_null_expr = is_col_blank_expr(f"a.{q_ident(field_name)}", None, clean_regex, trim_chk)

    reason_text = "不符合内容逻辑规则"
    if mode == "enum":
        values = [str(v) for v in (config.get("allowedValues") or []) if str(v) != ""]
        if not values:
            raise MonitorError("INVALID_CONFIG", "枚举值模式至少需要配置 1 个合法枚举值")
        encoded_vals = ", ".join(hex_str(v) for v in values)
        valid_expr = f"({val_expr} IN ({encoded_vals}))"
        reason_text = "不在合法枚举值内"
    elif mode == "regex":
        pattern = str(config.get("regex") or "")
        if not pattern:
            raise MonitorError("INVALID_CONFIG", "正则模式必须填写正则表达式")
        validate_spark_regex(pattern, "内容逻辑正则表达式")
        negate = bool(config.get("negate", False))
        match_expr = f"({val_expr} RLIKE {hex_str(pattern, '正则规则')})"
        valid_expr = f"(NOT {match_expr})" if negate else match_expr
        reason_text = "匹配禁用正则" if negate else "不符合正则规则"
    elif mode == "visual_pattern":
        ptype = config.get("patternType") or "prefix"
        pval = str(config.get("patternValue") or "")
        if ptype == "prefix":
            if not pval:
                raise MonitorError("INVALID_CONFIG", "「开头是」规则必须填写前缀内容")
            valid_expr = f"(INSTR({val_expr}, {hex_str(pval)}) = 1)"
            reason_text = f"未以「{pval}」开头"
        elif ptype == "suffix":
            if not pval:
                raise MonitorError("INVALID_CONFIG", "「结尾是」规则必须填写后缀内容")
            n = len(pval)
            valid_expr = (
                f"(LENGTH({val_expr}) >= {n} AND SUBSTRING({val_expr}, LENGTH({val_expr}) - {n - 1}, {n}) = {hex_str(pval)})"
            )
            reason_text = f"未以「{pval}」结尾"
        elif ptype == "contains":
            if not pval:
                raise MonitorError("INVALID_CONFIG", "「包含」规则必须填写关键词")
            valid_expr = f"(INSTR({val_expr}, {hex_str(pval)}) > 0)"
            reason_text = f"未包含「{pval}」"
        elif ptype == "not_contains":
            if not pval:
                raise MonitorError("INVALID_CONFIG", "「不包含」规则必须填写禁止内容")
            valid_expr = f"(INSTR({val_expr}, {hex_str(pval)}) = 0)"
            reason_text = f"包含禁止内容「{pval}」"
        elif ptype == "digits_only":
            valid_expr = f"({val_expr} RLIKE '\\\\A[0-9]+\\\\z')"
            reason_text = "非纯数字"
        elif ptype == "date_ymd":
            to_date_fn = "TRY_TO_DATE" if engine == "spark_local" else "TO_DATE"
            valid_expr = f"({val_expr} RLIKE '\\\\A[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}\\\\z' AND {to_date_fn}({val_expr}, 'yyyy-MM-dd') IS NOT NULL)"
            reason_text = "非合法 YYYY-MM-DD 日期"
        elif ptype == "length_range":
            raw_min_len = config.get("minLength")
            raw_max_len = config.get("maxLength")
            min_len = None
            max_len = None
            if raw_min_len not in (None, ""):
                if isinstance(raw_min_len, bool):
                    raise MonitorError("INVALID_CONFIG", "最小长度必须为非负整数")
                try:
                    min_len = int(raw_min_len)
                except (TypeError, ValueError):
                    raise MonitorError("INVALID_CONFIG", "最小长度必须为非负整数") from None
                if min_len < 0:
                    raise MonitorError("INVALID_CONFIG", "最小长度不能小于 0")
            if raw_max_len not in (None, ""):
                if isinstance(raw_max_len, bool):
                    raise MonitorError("INVALID_CONFIG", "最大长度必须为非负整数")
                try:
                    max_len = int(raw_max_len)
                except (TypeError, ValueError):
                    raise MonitorError("INVALID_CONFIG", "最大长度必须为非负整数") from None
                if max_len < 0:
                    raise MonitorError("INVALID_CONFIG", "最大长度不能小于 0")
            if min_len is None and max_len is None:
                raise MonitorError("INVALID_CONFIG", "长度范围规则至少需设置最小长度或最大长度")
            if min_len is not None and max_len is not None and min_len > max_len:
                raise MonitorError("INVALID_CONFIG", "最小长度不能大于最大长度")
            parts = []
            if min_len is not None:
                parts.append(f"CHAR_LENGTH({val_expr}) >= {min_len}")
            if max_len is not None:
                parts.append(f"CHAR_LENGTH({val_expr}) <= {max_len}")
            valid_expr = "(" + " AND ".join(parts) + ")"
            reason_text = f"长度超出范围 [{min_len if min_len is not None else 0}, {max_len if max_len is not None else '∞'}]"
        elif ptype == "number_range":
            raw_min_v = config.get("minValue")
            raw_max_v = config.get("maxValue")
            min_v = None
            max_v = None
            if raw_min_v not in (None, ""):
                if isinstance(raw_min_v, bool):
                    raise MonitorError("INVALID_CONFIG", "最小值必须为有效数值")
                try:
                    min_v = float(raw_min_v)
                except (TypeError, ValueError):
                    raise MonitorError("INVALID_CONFIG", "最小值必须为有效数值") from None
                if not math.isfinite(min_v):
                    raise MonitorError("INVALID_CONFIG", "最小值必须为有限数值")
            if raw_max_v not in (None, ""):
                if isinstance(raw_max_v, bool):
                    raise MonitorError("INVALID_CONFIG", "最大值必须为有效数值")
                try:
                    max_v = float(raw_max_v)
                except (TypeError, ValueError):
                    raise MonitorError("INVALID_CONFIG", "最大值必须为有效数值") from None
                if not math.isfinite(max_v):
                    raise MonitorError("INVALID_CONFIG", "最大值必须为有限数值")
            if min_v is None and max_v is None:
                raise MonitorError("INVALID_CONFIG", "数值范围规则至少需设置最小值或最大值")
            if min_v is not None and max_v is not None and min_v > max_v:
                raise MonitorError("INVALID_CONFIG", "最小值不能大于最大值")
            num_cast = f"TRY_CAST({val_expr} AS DOUBLE)" if engine == "spark_local" else f"CAST({val_expr} AS DOUBLE)"
            parts = [f"{num_cast} IS NOT NULL"]
            if min_v is not None:
                parts.append(f"{num_cast} >= {min_v}")
            if max_v is not None:
                parts.append(f"{num_cast} <= {max_v}")
            valid_expr = "(" + " AND ".join(parts) + ")"
            reason_text = f"数值超出范围 [{min_v if min_v is not None else '-∞'}, {max_v if max_v is not None else '+∞'}]"
        else:
            raise MonitorError("INVALID_CONFIG", f"不支持的图形化规则类型：{ptype}")
    else:
        raise MonitorError("INVALID_CONFIG", f"不支持的内容逻辑模式：{mode}")

    if ignore_null:
        is_invalid_case = f"CASE WHEN ({is_null_expr}) THEN 0 WHEN ({valid_expr}) THEN 0 ELSE 1 END"
        reason_case = hex_str(reason_text)
    else:
        is_invalid_case = f"CASE WHEN ({is_null_expr}) THEN 1 WHEN ({valid_expr}) THEN 0 ELSE 1 END"
        reason_case = f"CASE WHEN ({is_null_expr}) THEN '值为空' ELSE {hex_str(reason_text)} END"

    evaluated_sql = (
        f"(\n"
        f"    SELECT\n"
        f"     {pk_expr} AS `__pk_value`\n"
        f"    ,{raw_col} AS `__field_value`\n"
        f"    ,CASE WHEN ({is_null_expr}) THEN 1 ELSE 0 END AS `__is_null`\n"
        f"    ,{is_invalid_case} AS `__is_invalid`\n"
        f"    ,{reason_case} AS `__anomaly_reason`\n"
        f"    FROM {base_sql} a\n"
        f")"
    )

    summary_sql = (
        f"SELECT\n"
        f" COUNT(1) AS `total_rows`\n"
        f",COALESCE(SUM(CASE WHEN t1.`__is_null` = 1 THEN 1 ELSE 0 END), 0) AS `null_rows`\n"
        f",COALESCE(SUM(CASE WHEN t1.`__is_null` = 0 OR {0 if ignore_null else 1} = 1 THEN 1 ELSE 0 END), 0) AS `checked_rows`\n"
        f",COALESCE(SUM(CASE WHEN t1.`__is_invalid` = 1 THEN 1 ELSE 0 END), 0) AS `anomaly_rows`\n"
        f"FROM {evaluated_sql} t1\n;"
    )
    summary_cols = ["total_rows", "null_rows", "checked_rows", "anomaly_rows"]

    top_invalid_expr = (
        "CASE WHEN t1.`__field_value` IS NULL THEN '<NULL>' "
        "WHEN t1.`__field_value` = '' THEN '<空串>' "
        "ELSE t1.`__field_value` END"
    )
    top_invalid_sql = (
        f"SELECT\n"
        f" {top_invalid_expr} AS `value`\n"
        f",COUNT(1) AS `cnt`\n"
        f"FROM {evaluated_sql} t1\n"
        f"WHERE t1.`__is_invalid` = 1\n"
        f"GROUP BY {top_invalid_expr}\n"
        f"ORDER BY `cnt` DESC, `value` ASC\n"
        f"LIMIT 20\n;"
    )

    detail_sql = (
        f"SELECT\n"
        f" t1.`__pk_value` AS `__pk_value`\n"
        f",t1.`__field_value` AS {q_ident(field_name)}\n"
        f",t1.`__anomaly_reason` AS `__anomaly_reason`\n"
        f"FROM {evaluated_sql} t1\n"
        f"WHERE t1.`__is_invalid` = 1\n"
        f"ORDER BY t1.`__pk_value` ASC\n"
        f"LIMIT {int(detail_limit)}\n;"
    )
    detail_cols = ["__pk_value", field_name, "__anomaly_reason"]

    return CompiledRule(
        module="content_logic",
        engine=engine,
        dataset_ids=[table["datasetId"]],
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        detail_sql=detail_sql,
        detail_columns=detail_cols,
        extra_queries={"topInvalid": (top_invalid_sql, ["value", "cnt"])},
        meta={"field": field_name, "mode": mode, "ignoreNull": ignore_null},
    )


def compile_format_spec(
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int,
) -> CompiledRule:
    target_cols = resolve_target_fields(table, config)
    selected_codes = set(config.get("charCodes") or [])
    active_chars = [
        ch for ch in special_chars
        if ch.get("enabled") and (not selected_codes or ch.get("code") in selected_codes)
    ]
    if not active_chars:
        raise MonitorError("NO_SPECIAL_CHARS", "特殊字符表中没有已启用的检测字符，请先在「特殊字符表」中启用至少一条规则")

    clean_regex = build_null_clean_regex(special_chars)
    base_sql = build_base_subquery(table, engine, clean_regex, alias="src")
    pks: list[str] = list(table.get("primaryKeys") or [])
    pk_expr = pk_display_expr(pks, "a") if pks else "CAST(MONOTONICALLY_INCREASING_ID() AS STRING)"

    target_col_selects = "".join(
        f"\n            ,a.{q_ident(c['name'])} AS `__fc_{i}`"
        for i, c in enumerate(target_cols)
    )
    struct_items = ",\n            ".join(
        f"named_struct('f', {hex_str(c['name'], c['name'])}, 'v', CAST(a.`__fc_{i}` AS STRING))"
        for i, c in enumerate(target_cols)
    )
    char_cases = "\n            ,".join(
        f"CASE WHEN {special_char_predicate('item.v', ch)} THEN {hex_str(ch['name'])} END"
        for ch in active_chars
    )
    char_code_cases = "\n            ,".join(
        f"CASE WHEN {special_char_predicate('item.v', ch)} THEN {hex_str(ch['code'])} END"
        for ch in active_chars
    )

    hits_subquery = (
        f"(\n"
        f"    SELECT\n"
        f"     b.`__row_id` AS `__row_id`\n"
        f"    ,b.`__pk_value` AS `__pk_value`\n"
        f"    ,b.`__field_name` AS `__field_name`\n"
        f"    ,b.`__raw_value` AS `__raw_value`\n"
        f"    ,b.`__matched_chars` AS `__matched_chars`\n"
        f"    ,b.`__matched_codes` AS `__matched_codes`\n"
        f"    FROM (\n"
        f"        SELECT\n"
        f"         a.`__row_id` AS `__row_id`\n"
        f"        ,a.`__pk_value` AS `__pk_value`\n"
        f"        ,item.f AS `__field_name`\n"
        f"        ,item.v AS `__raw_value`\n"
        f"        ,NULLIF(CONCAT_WS('、'\n"
        f"            ,{char_cases}\n"
        f"        ), '') AS `__matched_chars`\n"
        f"        ,NULLIF(CONCAT_WS(','\n"
        f"            ,{char_code_cases}\n"
        f"        ), '') AS `__matched_codes`\n"
        f"        FROM (\n"
        f"            SELECT\n"
        f"             MONOTONICALLY_INCREASING_ID() AS `__row_id`\n"
        f"            ,{pk_expr} AS `__pk_value`"
        f"{target_col_selects}\n"
        f"            FROM {base_sql} a\n"
        f"        ) a\n"
        f"        LATERAL VIEW EXPLODE(ARRAY(\n"
        f"            {struct_items}\n"
        f"        )) __lv AS item\n"
        f"        WHERE item.v IS NOT NULL AND item.v <> ''\n"
        f"    ) b\n"
        f"    WHERE b.`__matched_codes` IS NOT NULL\n"
        f")"
    )

    # Scalar total rows + hit rows + hit cells
    summary_sql = (
        f"SELECT\n"
        f" t_tot.`total_rows` AS `total_rows`\n"
        f",COALESCE(t_hit.`anomaly_rows`, 0) AS `anomaly_rows`\n"
        f",COALESCE(t_hit.`total_hits`, 0) AS `total_hits`\n"
        f",COALESCE(t_hit.`affected_fields`, 0) AS `affected_fields`\n"
        f"FROM (\n"
        f"    SELECT COUNT(1) AS `total_rows`\n"
        f"    FROM {base_sql} a\n"
        f") t_tot\n"
        f"CROSS JOIN (\n"
        f"    SELECT\n"
        f"     COUNT(DISTINCT h.`__row_id`) AS `anomaly_rows`\n"
        f"    ,COUNT(1) AS `total_hits`\n"
        f"    ,COUNT(DISTINCT h.`__field_name`) AS `affected_fields`\n"
        f"    FROM {hits_subquery} h\n"
        f") t_hit\n;"
    )
    summary_cols = ["total_rows", "anomaly_rows", "total_hits", "affected_fields"]

    by_field_sql = (
        f"SELECT\n"
        f" h.`__field_name` AS `field`\n"
        f",COUNT(1) AS `cnt`\n"
        f"FROM {hits_subquery} h\n"
        f"GROUP BY h.`__field_name`\n"
        f"ORDER BY `cnt` DESC, `field` ASC\n;"
    )

    by_char_sql = (
        f"SELECT\n"
        f" ch_code AS `char_code`\n"
        f",COUNT(1) AS `cnt`\n"
        f"FROM {hits_subquery} h\n"
        f"LATERAL VIEW EXPLODE(SPLIT(h.`__matched_codes`, ',')) __cv AS ch_code\n"
        f"GROUP BY ch_code\n"
        f"ORDER BY `cnt` DESC, `char_code` ASC\n;"
    )

    detail_sql = (
        f"SELECT\n"
        f" h.`__pk_value` AS `__pk_value`\n"
        f",h.`__field_name` AS `__field_name`\n"
        f",h.`__matched_chars` AS `__matched_chars`\n"
        f",h.`__raw_value` AS `__raw_value`\n"
        f"FROM {hits_subquery} h\n"
        f"ORDER BY h.`__field_name` ASC, h.`__pk_value` ASC\n"
        f"LIMIT {int(detail_limit)}\n;"
    )
    detail_cols = ["__pk_value", "__field_name", "__matched_chars", "__raw_value"]

    return CompiledRule(
        module="format_spec",
        engine=engine,
        dataset_ids=[table["datasetId"]],
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        detail_sql=detail_sql,
        detail_columns=detail_cols,
        extra_queries={
            "byField": (by_field_sql, ["field", "cnt"]),
            "byChar": (by_char_sql, ["char_code", "cnt"]),
        },
        meta={
            "monitoredFields": [c["name"] for c in target_cols],
            "activeChars": [
                {"code": c["code"], "name": c["name"], "displayToken": c["displayToken"], "matchMode": c["matchMode"]}
                for c in active_chars
            ],
        },
    )


def compile_multi_source_diff(
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int,
    target_columns: list[dict[str, Any]] | None = None,
) -> CompiledRule:
    pks: list[str] = list(table.get("primaryKeys") or [])
    if not pks:
        raise MonitorError("NO_PRIMARY_KEY", f"被监控表「{table['datasetName']}」尚未配置主键字段，多源对比依赖主键关联")
    ensure_columns_exist(table.get("columns") or [], pks, "主键字段")

    tgt_ds_id = (config.get("targetDatasetId") or "").strip()
    tgt_ds_name = (config.get("targetDatasetName") or "").strip()
    raw_tgt_keys = list(config.get("targetKeyColumns") or [])
    tgt_keys: list[str] = [str(k).strip() for k in raw_tgt_keys]
    mappings_raw: list[dict[str, Any]] = list(config.get("fieldMappings") or [])
    tgt_filter = validate_filter_sql(config.get("targetFilterSql") or "", "对比目标表过滤条件")
    normalize_cmp = bool(config.get("normalizeCompare", True))
    include_unmatched = bool(config.get("includeUnmatched", False))

    if not tgt_ds_id or not tgt_ds_name:
        raise MonitorError("INVALID_CONFIG", "多源差异对比必须选择对比目标表")
    if len(tgt_keys) != len(pks) or any(not k for k in tgt_keys):
        raise MonitorError(
            "INVALID_CONFIG",
            f"请为被监控表的全部 {len(pks)} 个主键字段选择对应的目标表主键字段",
        )
    if len(set(tgt_keys)) != len(tgt_keys):
        raise MonitorError("INVALID_CONFIG", "目标表主键字段不能重复选择")
    if not mappings_raw:
        raise MonitorError("INVALID_CONFIG", "请至少配置 1 组「被监控表字段 ↔ 目标表字段」对比映射")
    mappings: list[dict[str, str]] = []
    for m in mappings_raw:
        sf = str((m or {}).get("sourceField") or "").strip()
        tf = str((m or {}).get("targetField") or "").strip()
        if not sf or not tf:
            raise MonitorError("INVALID_CONFIG", "每组字段映射都必须填写源字段和目标字段")
        mappings.append({"sourceField": sf, "targetField": tf})
    src_fields = [m["sourceField"] for m in mappings]
    tgt_fields = [m["targetField"] for m in mappings]
    ensure_columns_exist(table.get("columns") or [], src_fields, "被监控对比字段")
    if target_columns:
        ensure_columns_exist(target_columns, tgt_keys, "目标表主键字段")
        ensure_columns_exist(target_columns, tgt_fields, "目标表对比字段")

    clean_regex = build_null_clean_regex(special_chars)
    any_clean_regex, edge_clean_regex = build_clean_regexes(special_chars)
    base_sql = build_base_subquery(table, engine, clean_regex, alias="src")
    tgt_ref = table_ref(tgt_ds_id, tgt_ds_name, engine)
    dataset_ids = [table["datasetId"]]
    if tgt_ds_id not in dataset_ids:
        dataset_ids.append(tgt_ds_id)

    def key_norm(alias: str, col: str) -> str:
        c = f"CAST({alias}.{q_ident(col)} AS STRING)"
        if normalize_cmp:
            return f"NULLIF({clean_string_expr(c, any_clean_regex, edge_clean_regex)}, '')"
        return f"NULLIF({c}, '')"

    def val_norm(expr: str) -> str:
        return f"NULLIF({clean_string_expr(expr, any_clean_regex, edge_clean_regex)}, '')"

    # Target aggregated by target keys to safely surface target duplicate PKs instead of multiplying rows.
    tgt_key_selects = [f"{key_norm('r', tk)} AS `__tk_{i}`" for i, tk in enumerate(tgt_keys)]
    tgt_key_not_null = " AND ".join(f"{key_norm('r', tk)} IS NOT NULL" for tk in tgt_keys)
    tgt_where = f"WHERE {tgt_key_not_null}" + (
        f"\n        AND {_format_filter_clause(tgt_filter, indent='        ')}" if tgt_filter else ""
    )
    tgt_group = ", ".join(f"`__tk_{i}`" for i in range(len(tgt_keys)))
    tgt_rv_selects = "".join(
        f", CAST(r.{q_ident(m['targetField'])} AS STRING) AS `__rv_{i}`" for i, m in enumerate(mappings)
    )
    tgt_tv_selects = "".join(f", MIN(`__rv_{i}`) AS `__tv_{i}`" for i in range(len(mappings)))
    tgt_subquery = (
        f"(\n"
        f"    SELECT\n"
        f"     {tgt_group}\n"
        f"    ,COUNT(1) AS `__tgt_cnt`"
        f"{tgt_tv_selects}\n"
        f"    FROM (\n"
        f"        SELECT\n"
        f"         {', '.join(tgt_key_selects)}"
        f"{tgt_rv_selects}\n"
        f"        FROM {tgt_ref} r\n"
        f"        {tgt_where}\n"
        f"    ) t_raw\n"
        f"    GROUP BY {tgt_group}\n"
        f")"
    )

    join_on = " AND ".join(f"{key_norm('a', pk)} = b.`__tk_{i}`" for i, pk in enumerate(pks))
    diff_flags = []
    for i, m in enumerate(mappings):
        s_val = f"CAST(a.{q_ident(m['sourceField'])} AS STRING)"
        t_val = f"b.`__tv_{i}`"
        if normalize_cmp:
            neq = f"(NOT ({val_norm(s_val)} <=> {val_norm(t_val)}))"
        else:
            neq = f"(NOT ({s_val} <=> {t_val}))"
        diff_flags.append(f"CASE WHEN b.`__tgt_cnt` = 1 AND {neq} THEN 1 ELSE 0 END AS `__diff_{i}`")

    joined_val_selects = "".join(
        f", CAST(a.{q_ident(m['sourceField'])} AS STRING) AS `__sv_{i}`, b.`__tv_{i}`" for i, m in enumerate(mappings)
    )
    joined_sql = (
        f"(\n"
        f"    SELECT\n"
        f"     {pk_display_expr(pks, 'a')} AS `__pk_value`\n"
        f"    ,CASE WHEN b.`__tgt_cnt` IS NULL THEN 1 ELSE 0 END AS `__is_unmatched`\n"
        f"    ,CASE WHEN b.`__tgt_cnt` > 1 THEN 1 ELSE 0 END AS `__is_tgt_dup`\n"
        f"    ,CASE WHEN b.`__tgt_cnt` = 1 THEN 1 ELSE 0 END AS `__is_matched`\n"
        f"    ,{', '.join(diff_flags)}"
        f"{joined_val_selects}\n"
        f"    FROM {base_sql} a\n"
        f"    LEFT JOIN {tgt_subquery} b ON {join_on}\n"
        f")"
    )

    any_field_diff = " OR ".join(f"t1.`__diff_{i}` = 1" for i in range(len(mappings)))
    per_field_sums = "".join(
        f"\n,COALESCE(SUM(t1.`__diff_{i}`), 0) AS `diff_{i}`" for i in range(len(mappings))
    )
    summary_sql = (
        f"SELECT\n"
        f" COUNT(1) AS `total_rows`\n"
        f",COALESCE(SUM(t1.`__is_matched`), 0) AS `matched_rows`\n"
        f",COALESCE(SUM(t1.`__is_unmatched`), 0) AS `unmatched_rows`\n"
        f",COALESCE(SUM(t1.`__is_tgt_dup`), 0) AS `target_dup_rows`\n"
        f",COALESCE(SUM(CASE WHEN ({any_field_diff}) THEN 1 ELSE 0 END), 0) AS `diff_rows`"
        f"{per_field_sums}\n"
        f"FROM {joined_sql} t1\n;"
    )
    summary_cols = [
        "total_rows",
        "matched_rows",
        "unmatched_rows",
        "target_dup_rows",
        "diff_rows",
        *[f"diff_{i}" for i in range(len(mappings))],
    ]

    # Detail rows: explode field-level diffs + optional unmatched / target_dup rows
    field_structs = ",\n            ".join(
        f"named_struct("
        f"'flag', t1.`__diff_{i}`, "
        f"'dt', '字段值差异', "
        f"'fn', {hex_str(m['sourceField'] + ' ↔ ' + m['targetField'])}, "
        f"'sv', t1.`__sv_{i}`, "
        f"'tv', t1.`__tv_{i}`)"
        for i, m in enumerate(mappings)
    )
    extra_structs = [
        "named_struct('flag', t1.`__is_tgt_dup`, 'dt', '目标表主键重复', 'fn', '主键', 'sv', t1.`__pk_value`, 'tv', '目标表存在多条记录')"
    ]
    if include_unmatched:
        extra_structs.append(
            "named_struct('flag', t1.`__is_unmatched`, 'dt', '目标表未匹配', 'fn', '主键', 'sv', t1.`__pk_value`, 'tv', CAST(NULL AS STRING))"
        )
    all_structs = field_structs + ",\n            " + ",\n            ".join(extra_structs)

    detail_sql = (
        f"SELECT\n"
        f" t1.`__pk_value` AS `__pk_value`\n"
        f",item.dt AS `__diff_type`\n"
        f",item.fn AS `__field_name`\n"
        f",item.sv AS `__source_value`\n"
        f",item.tv AS `__target_value`\n"
        f"FROM {joined_sql} t1\n"
        f"LATERAL VIEW EXPLODE(ARRAY(\n"
        f"            {all_structs}\n"
        f")) __lv AS item\n"
        f"WHERE item.flag = 1\n"
        f"ORDER BY item.dt ASC, item.fn ASC, t1.`__pk_value` ASC\n"
        f"LIMIT {int(detail_limit)}\n;"
    )
    detail_cols = ["__pk_value", "__diff_type", "__field_name", "__source_value", "__target_value"]

    return CompiledRule(
        module="multi_source_diff",
        engine=engine,
        dataset_ids=dataset_ids,
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        detail_sql=detail_sql,
        detail_columns=detail_cols,
        meta={
            "targetDatasetId": tgt_ds_id,
            "targetDatasetName": tgt_ds_name,
            "targetKeyColumns": tgt_keys,
            "fieldMappings": mappings,
            "normalizeCompare": normalize_cmp,
            "includeUnmatched": include_unmatched,
        },
    )


def compile_missing_value(
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int,
) -> CompiledRule:
    target_cols = resolve_target_fields(table, config)
    clean_ws = bool(config.get("cleanWhitespace", True))
    clean_regex = build_null_clean_regex(special_chars)
    base_sql = build_base_subquery(table, engine, clean_regex, alias="src")

    pks: list[str] = list(table.get("primaryKeys") or [])
    pk_expr = pk_display_expr(pks, "a") if pks else "CAST(MONOTONICALLY_INCREASING_ID() AS STRING)"

    miss_exprs = [
        is_col_blank_expr(f"a.{q_ident(c['name'])}", c.get("type"), clean_regex, clean_ws)
        for c in target_cols
    ]
    any_missing = " OR ".join(miss_exprs)
    per_col_sums = "".join(
        f"\n,COALESCE(SUM(CASE WHEN {expr} THEN 1 ELSE 0 END), 0) AS `miss_{i}`"
        for i, expr in enumerate(miss_exprs)
    )
    summary_sql = (
        f"SELECT\n"
        f" COUNT(1) AS `total_rows`\n"
        f",COALESCE(SUM(CASE WHEN ({any_missing}) THEN 1 ELSE 0 END), 0) AS `anomaly_rows`"
        f"{per_col_sums}\n"
        f"FROM {base_sql} a\n;"
    )
    summary_cols = ["total_rows", "anomaly_rows", *[f"miss_{i}" for i in range(len(target_cols))]]

    miss_count_expr = " + ".join(f"CASE WHEN {expr} THEN 1 ELSE 0 END" for expr in miss_exprs)
    miss_names_expr = (
        "CONCAT_WS('、'\n    ,"
        + "\n    ,".join(f"CASE WHEN {expr} THEN {hex_str(c['name'])} END" for c, expr in zip(target_cols, miss_exprs))
        + "\n)"
    )

    # Preview up to 12 columns in detail grid to keep payload lean while showing full missing field list.
    preview_cols = [c["name"] for c in target_cols[:12]]
    preview_select = "".join(f"\n,a.{q_ident(c)} AS {q_ident(c)}" for c in preview_cols)
    detail_sql = (
        f"SELECT\n"
        f" {pk_expr} AS `__pk_value`\n"
        f",({miss_count_expr}) AS `__missing_count`\n"
        f",{miss_names_expr} AS `__missing_fields`"
        f"{preview_select}\n"
        f"FROM {base_sql} a\n"
        f"WHERE ({any_missing})\n"
        f"ORDER BY `__missing_count` DESC, `__pk_value` ASC\n"
        f"LIMIT {int(detail_limit)}\n;"
    )
    detail_cols = ["__pk_value", "__missing_count", "__missing_fields", *preview_cols]

    return CompiledRule(
        module="missing_value",
        engine=engine,
        dataset_ids=[table["datasetId"]],
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        detail_sql=detail_sql,
        detail_columns=detail_cols,
        meta={
            "monitoredFields": [c["name"] for c in target_cols],
            "cleanWhitespace": clean_ws,
        },
    )


_CUSTOM_TABLE_SENTINEL = "__dv_current_monitored_table__"
_PLACEHOLDER_RE = re.compile(r"\{\{\s*([A-Za-z0-9_]+)\s*\}\}")
_SENTINEL_REPLACE_RE = re.compile(rf"`?{_CUSTOM_TABLE_SENTINEL}`?(?:\s+AS\b)?", re.IGNORECASE)


def _replace_table_placeholder(sql: str) -> tuple[str, bool]:
    """Lexically replace `{{table}}` placeholders outside strings, backtick identifiers, and SQL comments."""
    out: list[str] = []
    i = 0
    n = len(sql)
    used = False
    while i < n:
        ch = sql[i]
        # Single- or double-quoted string literal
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
        # Backtick-quoted identifier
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
        # Block comment /* ... */
        if ch == "/" and i + 1 < n and sql[i + 1] == "*":
            end = sql.find("*/", i + 2)
            if end < 0:
                out.append(sql[i:])
                break
            out.append(sql[i : end + 2])
            i = end + 2
            continue
        # Single-line comment -- ...
        if ch == "-" and i + 1 < n and sql[i + 1] == "-":
            end = i + 2
            while end < n and sql[end] not in ("\n", "\r"):
                end += 1
            out.append(sql[i:end])
            i = end
            continue
        # Template placeholder {{...}}
        if ch == "{" and i + 1 < n and sql[i + 1] == "{":
            m = _PLACEHOLDER_RE.match(sql, i)
            if m:
                key = m.group(1).strip().lower()
                if key == "table":
                    out.append(_CUSTOM_TABLE_SENTINEL)
                    used = True
                    i = m.end()
                    continue
                raise MonitorError(
                    "INVALID_CUSTOM_SQL",
                    f"自定义 SQL 不支持占位符「{m.group(0)}」，仅支持 {{{{table}}}}（表示当前被监控表套用前置过滤后的结果）",
                )
        out.append(ch)
        i += 1
    return "".join(out), used


def validate_pass_condition_sql(pass_condition: str) -> tuple[str, bool]:
    """Validate required row-level Spark SQL boolean pass condition."""
    raw = (pass_condition or "").strip()
    if not raw:
        raise MonitorError("INVALID_PASS_CONDITION", "请填写行级通过条件（Spark SQL 布尔表达式）")
    try:
        normalized, stripped = validate_filter_sql_with_info(raw, label="行级通过条件")
    except MonitorError as e:
        raise MonitorError("INVALID_PASS_CONDITION", e.message, status=e.status, **e.details) from None
    if not normalized:
        raise MonitorError("INVALID_PASS_CONDITION", "请填写行级通过条件（Spark SQL 布尔表达式）")
    return normalized, stripped


def parse_and_resolve_custom_sql(
    custom_sql: str,
    table: dict[str, Any],
    lookup_fn=None,
    bindings: dict[str, str] | None = None,
    *,
    engine: str = "spark_local",
    special_chars: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Validate read-only Spark SQL for `custom_sql`, expand `{{table}}`, and resolve dataset refs."""
    sql = (custom_sql or "").strip().rstrip(";").strip()
    if not sql:
        raise MonitorError("INVALID_CUSTOM_SQL", "请填写自定义 Spark SQL 查询语句")

    prepared_sql, uses_placeholder = _replace_table_placeholder(sql)
    try:
        statements = [s for s in sqlglot.parse(prepared_sql, read="spark") if s is not None]
    except (ParseError, TokenError) as e:
        raise MonitorError("INVALID_CUSTOM_SQL", f"自定义 SQL 语法无效：{e}") from None
    if len(statements) != 1:
        raise MonitorError("INVALID_CUSTOM_SQL", "自定义 SQL 仅支持单条只读 SELECT / WITH 查询语句")
    tree = statements[0]
    if not isinstance(tree, exp.Query) or any(tree.find(node) is not None for node in _FORBIDDEN_CUSTOM_SQL_NODES):
        raise MonitorError("INVALID_CUSTOM_SQL", "自定义 SQL 仅允许只读 SELECT / WITH 查询，不支持写操作或 DDL")

    if engine == "guan_sql" and tree.find(exp.With) is not None:
        raise MonitorError(
            "GUAN_WITH_UNSUPPORTED",
            "观远服务端 Spark SQL 不支持 WITH (CTE) 语法，请改用嵌套子查询或切换为「本机 Spark Local」执行",
        )

    # Disallow referencing `{{table}}.col` directly without an alias
    if uses_placeholder:
        for col in tree.find_all(exp.Column):
            if col.table and col.table.lower() == _CUSTOM_TABLE_SENTINEL:
                raise MonitorError(
                    "INVALID_CUSTOM_SQL",
                    "使用 {{table}} 占位符时请为表指定别名（例如 FROM {{table}} a），再通过别名引用字段",
                )

    # Static check for obvious duplicate explicit column names in top-level SELECT
    if isinstance(tree, exp.Select):
        seen_cols: set[str] = set()
        dup_cols: list[str] = []
        for proj in tree.expressions:
            if isinstance(proj, exp.Star):
                continue
            if isinstance(proj, exp.Column) and isinstance(proj.this, exp.Star):
                continue
            if isinstance(proj, (exp.Alias, exp.Column)):
                cname = (proj.alias_or_name or "").strip()
                if cname:
                    if cname in seen_cols and cname not in dup_cols:
                        dup_cols.append(cname)
                    seen_cols.add(cname)
        if dup_cols:
            raise MonitorError(
                "DUPLICATE_COLUMN_NAME",
                f"自定义 SQL 输出存在重复列名：{'、'.join(dup_cols)}，请使用 AS 指定唯一别名",
            )

    ctes = {c.alias_or_name for c in tree.find_all(exp.CTE) if c.alias_or_name}
    bind_map = dict(bindings or {})
    resolved: dict[str, dict[str, str]] = {}
    unknown: list[str] = []
    cur_ds_id = str(table.get("datasetId") or "").strip()
    cur_ds_name = str(table.get("datasetName") or "").strip()

    for tbl in tree.find_all(exp.Table):
        if not tbl.name:
            continue
        if not tbl.catalog and not tbl.db and tbl.name.lower() == _CUSTOM_TABLE_SENTINEL:
            continue
        full = ".".join(p for p in (tbl.catalog, tbl.db, tbl.name) if p)
        if full in ctes or (not tbl.catalog and not tbl.db and tbl.name in ctes):
            continue
        if full in resolved:
            continue
        if full in bind_map:
            resolved[full] = {"datasetId": bind_map[full], "datasetName": full}
            continue
        if cur_ds_id and full == cur_ds_name:
            resolved[full] = {"datasetId": cur_ds_id, "datasetName": cur_ds_name}
            continue
        hits = lookup_fn(full) if lookup_fn is not None else []
        if len(hits) == 1:
            resolved[full] = {"datasetId": hits[0]["id"], "datasetName": hits[0]["name"]}
        elif len(hits) > 1:
            raise MonitorError(
                "AMBIGUOUS_TABLE",
                f"自定义 SQL 引用的数据集「{full}」在观远目录中存在 {len(hits)} 个同名表，请先确认唯一名称",
                name=full,
                candidates=hits,
            )
        else:
            if full not in unknown:
                unknown.append(full)

    if unknown:
        raise MonitorError(
            "UNKNOWN_TABLE",
            f"自定义 SQL 中未找到观远数据集：{'、'.join(unknown)}（请先同步目录或检查表名拼写）",
            names=unknown,
        )

    clean_regex = build_null_clean_regex(special_chars or DEFAULT_SPECIAL_CHARS)
    base_subquery = (
        build_base_subquery(table, engine, clean_regex, alias="__dv_base_src")
        if uses_placeholder
        else ""
    )

    if engine == "spark_local":
        target_tree = tree.copy()
        for tbl in target_tree.find_all(exp.Table):
            if not tbl.name:
                continue
            if not tbl.catalog and not tbl.db and tbl.name.lower() == _CUSTOM_TABLE_SENTINEL:
                if tbl.args.get("alias") is None:
                    tbl.set("alias", exp.TableAlias(this=exp.to_identifier("__dv_base", quoted=False)))
                continue
            full = ".".join(p for p in (tbl.catalog, tbl.db, tbl.name) if p)
            if full not in resolved:
                continue
            orig_name = tbl.name
            orig_alias = tbl.args.get("alias")
            tbl.set("catalog", None)
            tbl.set("db", exp.to_identifier("monitor_db", quoted=False))
            tbl.set("this", exp.to_identifier(spark_table_name(resolved[full]["datasetId"]), quoted=True))
            if orig_alias is None and orig_name:
                tbl.set("alias", exp.TableAlias(this=exp.to_identifier(orig_name, quoted=True)))
        rendered = target_tree.sql(dialect="spark")
        if uses_placeholder:
            rendered = _SENTINEL_REPLACE_RE.sub(lambda _: base_subquery, rendered)
        effective_sql = rendered
    else:
        if uses_placeholder:
            target_tree = tree.copy()
            for tbl in target_tree.find_all(exp.Table):
                if not tbl.catalog and not tbl.db and (tbl.name or "").lower() == _CUSTOM_TABLE_SENTINEL:
                    if tbl.args.get("alias") is None:
                        tbl.set("alias", exp.TableAlias(this=exp.to_identifier("__dv_base", quoted=False)))
            rendered = target_tree.sql(dialect="spark")
            effective_sql = _SENTINEL_REPLACE_RE.sub(lambda _: base_subquery, rendered)
        else:
            effective_sql = sql

    unique_sources: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    if uses_placeholder and cur_ds_id:
        seen_ids.add(cur_ds_id)
        unique_sources.append({"datasetId": cur_ds_id, "datasetName": cur_ds_name or cur_ds_id})
    for item in resolved.values():
        ds_id = item["datasetId"]
        if ds_id not in seen_ids:
            seen_ids.add(ds_id)
            unique_sources.append(item)

    return {
        "normalizedSql": sql,
        "effectiveSql": effective_sql,
        "usesTablePlaceholder": uses_placeholder,
        "datasetIds": [s["datasetId"] for s in unique_sources],
        "sourceDatasets": unique_sources,
    }


def compile_custom_sql(
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int,
    lookup_fn=None,
) -> CompiledRule:
    custom_sql = str(config.get("customSql") or "")
    pass_cond_raw = str(config.get("passCondition") or "")
    fail_on_empty = bool(config.get("failOnEmpty", False))
    bindings = config.get("tableBindings") if isinstance(config.get("tableBindings"), dict) else None

    parsed = parse_and_resolve_custom_sql(
        custom_sql,
        table,
        lookup_fn=lookup_fn,
        bindings=bindings,
        engine=engine,
        special_chars=special_chars,
    )
    pass_cond, _ = validate_pass_condition_sql(pass_cond_raw)
    cond_clause = _format_filter_clause(pass_cond, indent="    ")
    inner_indented = "\n".join(
        f"    {ln}" if ln.strip() else "" for ln in parsed["effectiveSql"].splitlines()
    )

    summary_sql = (
        f"SELECT\n"
        f" COUNT(1) AS `total_rows`\n"
        f",COALESCE(SUM(CASE WHEN {cond_clause} THEN 1 ELSE 0 END), 0) AS `passed_rows`\n"
        f",COALESCE(SUM(CASE WHEN {cond_clause} THEN 0 ELSE 1 END), 0) AS `anomaly_rows`\n"
        f"FROM (\n"
        f"{inner_indented}\n"
        f") t1\n;"
    )
    summary_cols = ["total_rows", "passed_rows", "anomaly_rows"]

    detail_sql = (
        f"SELECT\n"
        f" t1.*\n"
        f"FROM (\n"
        f"{inner_indented}\n"
        f") t1\n"
        f"WHERE NOT COALESCE({cond_clause}, FALSE)\n"
        f"LIMIT {int(detail_limit)}\n;"
    )

    return CompiledRule(
        module="custom_sql",
        engine=engine,
        dataset_ids=parsed["datasetIds"],
        summary_sql=summary_sql,
        summary_columns=summary_cols,
        detail_sql=detail_sql,
        detail_columns=[],
        meta={
            "customSql": parsed["normalizedSql"],
            "passCondition": pass_cond,
            "failOnEmpty": fail_on_empty,
            "usesTablePlaceholder": parsed["usesTablePlaceholder"],
            "sourceDatasets": parsed["sourceDatasets"],
        },
    )


def compile_rule(
    module: str,
    table: dict[str, Any],
    config: dict[str, Any],
    engine: str,
    special_chars: list[dict[str, Any]],
    detail_limit: int = 2000,
    standard_pk: dict[str, Any] | None = None,
    target_columns: list[dict[str, Any]] | None = None,
    lookup_fn=None,
) -> CompiledRule:
    if module not in MODULES:
        raise MonitorError("UNKNOWN_MODULE", f"未知监控模块：{module}")
    if engine not in ("spark_local", "guan_sql"):
        raise MonitorError("INVALID_ENGINE", f"未知执行引擎：{engine}")
    effective_limit = min(int(detail_limit), 1000) if engine == "guan_sql" else int(detail_limit)
    if module == "primary_key":
        return compile_primary_key(table, config, engine, special_chars, effective_limit, standard_pk=standard_pk)
    if module == "invalid_code":
        return compile_invalid_code(table, config, engine, special_chars, effective_limit, standard_pk=standard_pk)
    if module == "content_logic":
        return compile_content_logic(table, config, engine, special_chars, effective_limit)
    if module == "format_spec":
        return compile_format_spec(table, config, engine, special_chars, effective_limit)
    if module == "multi_source_diff":
        return compile_multi_source_diff(
            table, config, engine, special_chars, effective_limit, target_columns=target_columns
        )
    if module == "custom_sql":
        return compile_custom_sql(
            table, config, engine, special_chars, effective_limit, lookup_fn=lookup_fn
        )
    return compile_missing_value(table, config, engine, special_chars, effective_limit)


def compile_sample_values_sql(
    table: dict[str, Any],
    field_name: str,
    engine: str,
    special_chars: list[dict[str, Any]],
    limit: int = 200,
) -> tuple[str, list[str]]:
    ensure_columns_exist(table.get("columns") or [], [field_name], "字段")
    clean_regex = build_null_clean_regex(special_chars)
    any_clean_regex, edge_clean_regex = build_clean_regexes(special_chars)
    base_sql = build_base_subquery(table, engine, clean_regex, alias="src")
    is_blank = is_col_blank_expr(f"a.{q_ident(field_name)}", None, clean_regex, True)
    cleaned_val = clean_string_expr(f"CAST(a.{q_ident(field_name)} AS STRING)", any_clean_regex, edge_clean_regex)
    sql = (
        f"SELECT\n"
        f" {cleaned_val} AS `val`\n"
        f",COUNT(1) AS `cnt`\n"
        f"FROM {base_sql} a\n"
        f"WHERE NOT {is_blank}\n"
        f"GROUP BY {cleaned_val}\n"
        f"ORDER BY `cnt` DESC, `val` ASC\n"
        f"LIMIT {int(limit)}\n;"
    )
    return sql, ["val", "cnt"]
