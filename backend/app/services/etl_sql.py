"""An ETL rewritten as one Spark SQL script: each intermediate node becomes a temp table
(`DROP TABLE IF EXISTS` + `CREATE TABLE … AS SELECT`) and each output an `INSERT OVERWRITE`.

Temp tables are named `tmp_{output}_{NNN}` after the output a node feeds (the first one on the canvas when it
feeds several), numbered per output in dependency order. A node whose only consumer is one output is not
materialized: its SELECT goes straight into the `INSERT OVERWRITE`. Inputs are read by dataset name.

SQL node expressions and comments are preserved; `input1` / alias table references are replaced
in place, and the generated copy uses the shared SQL layout. Generated SELECTs always list their columns. Column lists come from lineage.build.
The batch job (EtlSqlJob) writes one SQL file per ETL under 【SQL】/观远ETL/<the ETL's Guandata directory>.
"""
import asyncio
import hashlib
import json
import logging
import re

import sqlglot
from sqlglot import exp
from sqlglot.errors import SqlglotError

from ..db import Database, now
from ..guan.client import GuanClient
from .catalog import JOIN_TYPES, input_info, output_ids, topo_order
from .lineage import AGG_NAMES, build
from .sql_format import FormatError, format_sql

ROOT_FOLDER = "观远ETL"
SPARK = sqlglot.Dialect.get_or_raise("spark")
CONCURRENCY = 4
PLAIN = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
# Words Spark would read as syntax where a column name is expected; such names get backticks too.
RESERVED = {"select", "from", "where", "group", "order", "by", "limit", "join", "on", "as", "and", "or", "not", "null",
            "case", "when", "then", "else", "end", "table", "union", "all", "distinct", "having", "in", "is", "like",
            "between", "interval", "true", "false", "left", "right", "inner", "outer", "full", "cross", "with",
            "desc", "asc", "date", "timestamp", "user", "current_date", "current_timestamp", "exists", "into"}
NUMERIC = {"INT", "LONG", "BIGINT", "SHORT", "DOUBLE", "FLOAT", "DECIMAL", "NUMBER", "INTEGER"}
NEGATIVE_OPS = {"NE", "NI", "NOT_IN", "NOT_CONTAINS"}
COMPARE_OPS = {"EQ": "=", "NE": "<>", "GT": ">", "GE": ">=", "LT": "<", "LE": "<="}
INDENT = "    "
LINEAGE_ISSUES = {"partial": "字段推导不完整", "failed": "字段推导失败", "unsupported": "字段推导未支持"}


def q(name: str) -> str:
    """An identifier as Spark reads it: bare when plain, else in backticks."""
    name = str(name)
    if PLAIN.fullmatch(name) and name.lower() not in RESERVED:
        return name
    return "`" + name.replace("`", "``") + "`"


def lit(v, fd_type: str | None = None) -> str:
    if v is None:
        return "NULL"
    if (fd_type or "").upper() in NUMERIC and re.fullmatch(r"-?\d+(\.\d+)?", str(v)):
        return str(v)
    return "'" + str(v).replace("\\", "\\\\").replace("'", "\\'") + "'"


KEYWORDS_BEFORE_FIELD = {"AND", "OR", "NOT", "THEN", "ELSE", "WHEN", "IN", "CASE", "IS", "LIKE", "BY", "ON", "AS"}


def formula_sql(expr: str, local: dict[str, str] | None = None) -> str:
    """A Guandata formula in Spark: `[field]` becomes a column, or the inlined expression of an earlier formula.

    Brackets inside string literals (JSON paths) and subscripts (`split(x, ',')[0]`, `acc[size(acc)-1]`) are left
    alone, and an alias the formula gives itself is dropped since the node names the column.
    """
    local = local or {}
    out, i, quote = [], 0, None
    expr = expr or ""
    while i < len(expr):
        ch = expr[i]
        if quote:
            out.append(ch)
            if ch == "\\" and i + 1 < len(expr):
                out.append(expr[i + 1])
                i += 1
            elif ch == quote:
                quote = None
        elif ch in "'\"":
            quote = ch
            out.append(ch)
        elif ch == "[":
            end = expr.find("]", i + 1)
            name = expr[i + 1:end] if end > 0 else ""
            if end < 0 or not name or re.fullmatch(r"\s*-?\d+\s*", name) or subscript(expr[:i]):
                out.append(ch)
            else:
                if out and re.match(r"\w", out[-1]):
                    out.append(" ")  # `ELSE[x]` must not become `ELSEx`
                out.append(f"({local[name]})" if name in local else q(name))
                i = end
        else:
            out.append(ch)
        i += 1
    return re.sub(r"\s+AS\s+(`[^`]+`|\w+)\s*$", "", "".join(out).strip(), flags=re.I)


def subscript(before: str) -> bool:
    """Whether a `[` right after this text indexes the value before it rather than naming a field."""
    m = re.search(r"([\w`]+|[)\]])$", before)
    return bool(m) and m.group(1).upper() not in KEYWORDS_BEFORE_FIELD


def output_name(node: dict) -> str:
    ds = node.get("dataSource") if isinstance(node.get("dataSource"), dict) else {}
    return ds.get("name") or node.get("outputDsName") or node.get("name") or node["id"]


def select_list(items: list[str]) -> str:
    return ("\n" + INDENT + ",").join(items) if items else "NULL AS _empty"


def statement(text: str) -> str:
    """Terminate even unparseable source SQL without swallowing the delimiter in a comment."""
    text = text.rstrip()
    try:
        tokens = SPARK.tokenize(text)
        for token in reversed(tokens):
            if token.token_type.name != "SEMICOLON":
                break
            text = text[:token.start] + text[token.end + 1:]
    except SqlglotError:
        pass
    return text.rstrip() + "\n;"


def check(sql: str) -> str | None:
    """Why sqlglot cannot read the script, if it cannot: a statement it gives up on becomes a bare Command."""
    level = logging.getLogger("sqlglot").level
    logging.getLogger("sqlglot").setLevel(logging.ERROR)
    try:
        for st in sqlglot.parse(sql, read="spark"):
            if isinstance(st, exp.Command):
                return "无法解析的语句：" + " ".join(st.sql().split())[:120]
    except SqlglotError as e:
        return str(e).split("\n")[0][:200]
    finally:
        logging.getLogger("sqlglot").setLevel(level)
    return None


class EtlScript:
    def __init__(self, etl: dict, fields: dict[str, list[dict] | None], meta: dict[str, dict], names: dict[str, str]):
        self.etl = etl
        actions = [a for a in etl.get("actions") or [] if isinstance(a, dict) and a.get("id")]
        self.nodes = {a["id"]: a for a in actions}
        self.order = topo_order(self.nodes)
        self.lineage = build(etl, None, fields, {k: v for k, v in meta.items() if v})["nodes"]
        self.cols = {k: v.get("columns") or [] for k, v in self.lineage.items()}
        self.notes: list[str] = []
        self.unparsed = False  # some SQL node's own SQL is beyond sqlglot, so the self-check proves nothing there
        self.bindings: dict[str, str] = {}
        self.input_names = {}
        for k, n in self.nodes.items():
            if n["type"] == "INPUT_DATASET":
                ds = n.get("inputDsId")
                name = (meta.get(ds) or {}).get("name") or names.get(ds) or n.get("name") or ds
                self.input_names[k] = name
                self.bind(name, ds)
        self.outputs = [a["id"] for a in actions if a["type"] == "OUTPUT_DATASET"]
        for o in self.outputs:
            self.bind(output_name(self.nodes[o]), next(iter(output_ids(self.nodes[o])), None))
        self.consumers: dict[str, list[str]] = {k: [] for k in self.nodes}
        for k in self.order:
            for s in self.nodes[k].get("sources") or []:
                if s in self.consumers:
                    self.consumers[s].append(k)
        self.temp = self.name_temp_tables()

    def bind(self, name: str | None, ds_id: str | None):
        if not name or not ds_id:
            return
        if self.bindings.get(name, ds_id) != ds_id:
            self.notes.append(f"数据集名 {name} 对应多个数据集，绑定只记了第一个")
            return
        self.bindings[name] = ds_id

    # ---- naming ----
    def reachable_outputs(self, k: str, memo: dict) -> list[str]:
        if k not in memo:
            memo[k] = []
            found = {k} if self.nodes[k]["type"] == "OUTPUT_DATASET" else set()
            for c in self.consumers[k]:
                found |= set(self.reachable_outputs(c, memo))
            memo[k] = [o for o in self.outputs if o in found]
        return memo[k]

    def inlined(self, k: str) -> bool:
        cs = self.consumers[k]
        return len(cs) == 1 and self.nodes[cs[0]]["type"] == "OUTPUT_DATASET"

    def name_temp_tables(self) -> dict[str, str]:
        memo, seq, names = {}, {}, {}
        for k in self.order:
            if self.nodes[k]["type"] in ("INPUT_DATASET", "OUTPUT_DATASET") or self.inlined(k):
                continue
            outs = self.reachable_outputs(k, memo)
            owner = output_name(self.nodes[outs[0]]) if outs else (self.etl.get("name") or "etl")
            seq[owner] = seq.get(owner, 0) + 1
            names[k] = f"tmp_{owner}_{seq[owner]:03d}"
        return names

    # ---- references ----
    def ref(self, k: str | None, alias: str | None = None, aliased: bool = False) -> str:
        """`k` as a FROM item, aliased when `alias` is given; `aliased` says the SQL around it already names it."""
        n = self.nodes.get(k)
        if n is None:
            self.notes.append(f"引用了不存在的节点 {k}" if k else "有节点没有上游")
            return q(f"<缺失节点 {k}>") + (f" {q(alias)}" if alias else "")
        if n["type"] == "INPUT_DATASET":
            table = q(self.input_names[k])
            mapping = (self.lineage.get(k) or {}).get("mapping") or {}
            renamed = {c: m["column"] for c, m in mapping.items() if m.get("column")}
            if renamed:  # the ETL still uses names the dataset has since renamed
                items = [f"{q(renamed[c])} AS {q(c)}" if c in renamed else q(c) for c in self.cols.get(k) or []]
                return f"(SELECT {', '.join(items)} FROM {table})" + ("" if aliased else f" {q(alias or 't')}")
            return table + (f" {q(alias)}" if alias else "")
        return q(self.temp.get(k) or f"<未落表节点 {k}>") + (f" {q(alias)}" if alias else "")

    def src_col(self, name: str, src: str | None) -> str:
        """The source column a node refers to by `name`, spelled as the source has it (Spark is case-insensitive)."""
        hit = next((c for c in self.cols.get(src) or [] if c.lower() == str(name).lower()), None)
        return q(hit or name)

    # ---- one SELECT per node ----
    def select(self, k: str) -> str:
        n = self.nodes[k]
        t, srcs = n["type"], [s for s in n.get("sources") or []]
        src = srcs[0] if srcs else None
        if t == "SQL_SCRIPT":
            return self.sql_node(n)
        if t in ("FILTER_ROWS", "OUTPUT_DATASET", "DATA_EXPLORATION") or t not in VISUAL:
            body = f"SELECT {select_list([q(c) for c in self.cols.get(k) or []])}\nFROM {self.ref(src)}"
            if t == "FILTER_ROWS":
                where = self.filter_where(n, src)
                body += f"\nWHERE {where}" if where else ""
            elif t not in ("OUTPUT_DATASET", "DATA_EXPLORATION"):
                self.todo(n, f"未支持的节点类型 {t}，按原样透传字段")
            return body
        return VISUAL[t](self, n, k, srcs)

    def todo(self, n: dict, text: str):
        self.notes.append(f"[{n.get('name') or n['id']}] {text}")

    def sql_node(self, n: dict) -> str:
        aliases = n.get("aliases") if n.get("enableInputAlias") and isinstance(n.get("aliases"), dict) else {}
        inputs = {(aliases.get(s) or f"input{i}").lower(): s for i, s in enumerate(n.get("sources") or [], 1)}
        # Strip actual terminators while retaining semicolons inside trailing comments.
        sql = statement((n.get("sql") or "").strip()).removesuffix("\n;")
        edits = []
        try:
            if check(sql):
                raise SqlglotError(check(sql))
            for st in sqlglot.parse(sql, read="spark"):
                if st is None:
                    continue
                ctes = {c.alias_or_name.lower() for c in st.find_all(exp.CTE)}
                for t in st.find_all(exp.Table):
                    name = t.name.lower()
                    if t.db or name not in inputs or name in ctes or not t.this.meta:
                        continue
                    text = self.ref(inputs[name], aliased=True) if t.alias else self.ref(inputs[name], t.name)
                    edits.append((t.this.meta["start"], t.this.meta["end"] + 1, text))
        except SqlglotError:
            self.unparsed = True
            self.todo(n, "SQL 无法被 sqlglot 完整解析，表名按 FROM/JOIN 后的标识符替换，请核对")
            edits = self.token_edits(sql, inputs)
        for start, end, text in sorted(edits, reverse=True):
            sql = sql[:start] + text + sql[end:]
        return sql

    def token_edits(self, sql: str, inputs: dict[str, str]) -> list:
        try:
            tokens = SPARK.tokenize(sql)
        except SqlglotError:
            return []
        edits = []
        for prev, tok, nxt in zip([None, *tokens], tokens, [*tokens[1:], None]):
            name = tok.text.lower()
            if prev is not None and prev.text.upper() in ("FROM", "JOIN") and name in inputs:
                aliased = nxt is not None and (nxt.token_type.name in ("VAR", "IDENTIFIER", "ALIAS"))
                text = self.ref(inputs[name], aliased=True) if aliased else self.ref(inputs[name], tok.text)
                edits.append((tok.start, tok.end + 1, text))
        return edits

    def filter_where(self, n: dict, src: str) -> str:
        parts = []
        for c in n.get("conditions") or []:
            col, op, fd = self.src_col(c.get("name") or "", src), c.get("filterType"), c.get("fdType")
            vals = [v for v in c.get("filterValue") or [] if isinstance(v, dict)]
            if any(v.get("type") not in (None, "VALUE") for v in vals):
                self.todo(n, f"筛选 {c.get('name')} 用了非固定值（{[v.get('type') for v in vals]}），按字面值翻译")
            vs = [lit(v.get("v"), fd) for v in vals]
            if op in COMPARE_OPS and len(vs) == 1:
                cond = f"{col} {COMPARE_OPS[op]} {vs[0]}"
            elif op in ("EQ", "IN") and vs:
                cond = f"{col} IN ({', '.join(vs)})"
            elif op in ("NE", "NI", "NOT_IN") and vs:
                cond = f"{col} NOT IN ({', '.join(vs)})"
            elif op == "BT" and len(vs) == 2:
                cond = f"{col} BETWEEN {vs[0]} AND {vs[1]}"
            elif op in ("CONTAINS", "NOT_CONTAINS", "STARTSWITH", "ENDSWITH") and vs:
                pattern = {"STARTSWITH": "{}%", "ENDSWITH": "%{}"}.get(op, "%{}%").format(vals[0].get("v"))
                cond = f"{col} {'NOT ' if op == 'NOT_CONTAINS' else ''}LIKE {lit(pattern)}"
            elif op == "IS_NULL":
                cond = f"{col} IS NULL"
            elif op == "NOT_NULL":
                cond = f"{col} IS NOT NULL"
            else:
                self.todo(n, f"未支持的筛选方式 {op}")
                cond = f"/* TODO {op} */ TRUE"
            if op in NEGATIVE_OPS and c.get("withoutNull") is False:
                cond = f"{cond} OR {col} IS NULL"
            parts.append(cond)
        if (n.get("combineType") or "AND").upper() == "OR":
            return " OR ".join(parts)
        return " AND ".join(f"({p})" if len(parts) > 1 and " OR " in p else p for p in parts)

    # ---- script ----
    def render(self) -> dict:
        blocks = []
        for k in self.order:
            n = self.nodes[k]
            if k in self.temp:
                body = self.select(k)
                blocks.append(self.header(k) + f"\nDROP TABLE IF EXISTS {q(self.temp[k])};\n"
                              f"CREATE TABLE {q(self.temp[k])} AS\n{statement(body)}")
            elif n["type"] == "OUTPUT_DATASET":
                srcs = n.get("sources") or []
                target = q(output_name(n))
                if not srcs:
                    self.todo(n, "输出没有上游节点")
                    continue
                src = srcs[0]
                if src in self.nodes and self.nodes[src]["type"] != "INPUT_DATASET" and self.inlined(src):
                    head, body = self.header(src) + "\n", self.select(src)
                else:
                    head, body = "", self.select(k)
                blocks.append(head + self.header(k) + f"\nINSERT OVERWRITE TABLE {target}\n{statement(body)}")
        for k, v in self.lineage.items():
            if v.get("status") in LINEAGE_ISSUES and self.nodes[k]["type"] not in ("SQL_SCRIPT", "DATA_EXPLORATION"):
                self.todo(self.nodes[k], LINEAGE_ISSUES[v["status"]] + (f"：{v['error']}" if v.get("error") else ""))
        formatted = []
        for block in blocks:
            try:
                formatted.append(format_sql(block))
            except FormatError:
                formatted.append(block)
                self.notes.append("部分 SQL 无法可靠排版，已保留原文")
        body = "\n\n".join(formatted) + "\n"
        status = "partial" if self.notes else "ok"
        problem = None if self.unparsed else check(body)
        if problem:
            status = "parse_error"
            self.notes.append("生成的 SQL 自检解析失败：" + problem)
        return {"sql": self.file_header(status) + "\n\n" + body, "bindings": self.bindings, "status": status,
                "notes": self.notes}

    def header(self, k: str) -> str:
        n = self.nodes[k]
        names = []
        for s in n.get("sources") or []:
            sn = self.nodes.get(s) or {}
            names.append(self.input_names.get(s) or self.temp.get(s) or sn.get("name") or s)
        label = f"[{self.temp[k].rsplit('_', 1)[-1]}] " if k in self.temp else ""
        up = f"  上游：{', '.join(names)}" if names else ""
        return f"-- {label}{n.get('name') or ''}（{n['type']}）{up}".replace("\n", " ")

    def file_header(self, status: str) -> str:
        e = self.etl
        lines = [f"-- ETL：{e.get('name')}", f"-- flow_id：{e.get('dataFlowId')}  版本：{e.get('version')}",
                 f"-- 输出：{', '.join(output_name(self.nodes[o]) for o in self.outputs) or '无'}",
                 f"-- 由观远 ETL 自动生成（{now()}），重新生成会覆盖本文件；手动修改后不会再被覆盖。"]
        if self.notes:
            lines.append("-- 需要核对：")
            lines += [f"--   · {t}" for t in dict.fromkeys(self.notes)]
        return "\n".join(lines)


# ---- visual nodes ----
def calculator(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    exprs: dict[str, str] = {}
    for f in n.get("formulas") or []:
        if f.get("name"):
            exprs[f["name"]] = formula_sql(f.get("expr") or "", exprs)
    items = [f"{exprs[c]} AS {q(c)}" if c in exprs else s.src_col(c, src) for c in s.cols.get(k) or []]
    return f"SELECT {select_list(items)}\nFROM {s.ref(src)}"


def select_columns(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    items = []
    for c in n.get("columns") or []:
        if c.get("isIgnored") or not c.get("name"):
            continue
        out = c.get("newName") or c["name"]
        col = s.src_col(c["name"], src)
        items.append(col if out == c["name"] else f"{col} AS {q(out)}")
    return f"SELECT {select_list(items)}\nFROM {s.ref(src)}"


def join_data(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    fusion = n.get("dataFusion") or {}
    keys = [d.get("key") for d in fusion.get("dataSources") or [] if d.get("key")] or srcs
    alias = {key: f"t{i}" for i, key in enumerate(keys, 1)}
    fuses = fusion.get("columnFuses") or []
    base = fuses[0].get("leftKey") if fuses else keys[0]
    lines, joined = [f"FROM {s.ref(base, alias.get(base, 't1'))}"], {base}
    for j in fuses:
        left, right = j.get("leftKey"), j.get("rightKey")
        if right in joined:
            left, right = right, left
        alias.setdefault(right, f"t{len(alias) + 1}")
        on = " AND ".join(f"{alias.get(left)}.{s.src_col(p.get('leftColumn') or '', left)} = "
                          f"{alias[right]}.{s.src_col(p.get('rightColumn') or '', right)}"
                          for p in j.get("predicates") or []) or "TRUE"
        kind = JOIN_TYPES.get(j.get("joinType"), j.get("joinType") or "JOIN")
        lines.append(f"{kind} {s.ref(right, alias[right])} ON {on}")
        joined.add(right)
    items = []
    for c in fusion.get("selectedColumns") or []:
        if c.get("isIgnored") or not c.get("name"):
            continue
        key = c.get("dsKey") or base
        out = c.get("newName") or c["name"]
        col = f"{alias.get(key, 't1')}.{s.src_col(c['name'], key)}"
        items.append(col if out == c["name"] else f"{col} AS {q(out)}")
    return f"SELECT {select_list(items)}\n" + "\n".join(lines)


def append_rows(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    parts = []
    for src in srcs:
        have = {c.lower(): c for c in s.cols.get(src) or []}
        items = []
        for c in s.cols.get(k) or []:
            hit = have.get(c.lower())
            items.append(q(c) if hit == c else f"{q(hit)} AS {q(c)}" if hit else f"NULL AS {q(c)}")
        parts.append(f"SELECT {select_list(items)}\nFROM {s.ref(src)}")
    return "\nUNION ALL\n".join(parts)


def group_by(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    zone = n.get("zoneData") or {}
    calc = {f["name"]: f for f in (n.get("newDim") or []) + (n.get("newMetric") or []) + (n.get("newCalculationField") or [])
            if isinstance(f, dict) and f.get("name")}

    def expr(item: dict) -> str:
        f = item if item.get("formula") else calc.get(item.get("name"))
        return formula_sql(f.get("formula") or f.get("expr") or "") if f else s.src_col(item["name"], src)

    items, groups = [], []
    for d in zone.get("row") or []:
        if not d.get("name"):
            continue
        e, out = expr(d), d.get("alias") or d["name"]
        items.append(e if e == q(out) else f"{e} AS {q(out)}")
        groups.append(e)
    for m in zone.get("metric") or []:
        if not m.get("name"):
            continue
        e, out, agg = expr(m), m.get("alias") or m["name"], m.get("aggrType")
        f = m if m.get("formula") else calc.get(m["name"]) or {}
        if agg and not f.get("isAggregated"):
            name = AGG_NAMES.get(agg, agg)
            e = f"COUNT(DISTINCT {e})" if name == "COUNT DISTINCT" else f"{name}({e})"
        elif not agg and not f.get("isAggregated"):
            s.todo(n, f"指标 {m['name']} 没有聚合方式，已并入分组")
            groups.append(e)
        items.append(f"{e} AS {q(out)}")
    body = f"SELECT {select_list(items)}\nFROM {s.ref(src)}"
    return body + (f"\nGROUP BY {', '.join(groups)}" if groups else "")


def remove_duplicates(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    cols = [q(c) for c in s.cols.get(k) or []]
    keys = [s.src_col(c, src) for c in n.get("columnNames") or []]
    if not keys:
        return f"SELECT DISTINCT {select_list(cols)}\nFROM {s.ref(src)}"
    inner = (f"SELECT {(chr(10) + INDENT * 2 + ',').join(cols)}\n{INDENT}{INDENT},ROW_NUMBER() OVER (PARTITION BY {', '.join(keys)} "
             f"ORDER BY {', '.join(keys)}) AS _rn\n{INDENT}FROM {s.ref(src)}")
    return (f"-- 观远去重时保留哪一行没有规定，这里同样不确定\nSELECT {select_list(cols)}\n"
            f"FROM (\n{INDENT}{inner}\n) t\nWHERE _rn = 1")


def value_mapper(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    target = n.get("column")
    col = s.src_col(target or "", src)
    whens = []
    for m in n.get("mappings") or []:
        cond = f"{col} IS NULL" if m.get("from") is None else f"{col} = {lit(m.get('from'))}"
        whens.append(f"WHEN {cond} THEN {lit(m.get('to'))}")
    default = n.get("defaultValue") or {}
    other = s.src_col(default["fromColumn"], src) if default.get("fromColumn") else lit(default.get("value")) \
        if "value" in default else col
    case = f"CASE {' '.join(whens)} ELSE {other} END" if whens else other
    items = [f"{case} AS {q(c)}" if c.lower() == str(target).lower() else q(c) for c in s.cols.get(k) or []]
    return f"SELECT {select_list(items)}\nFROM {s.ref(src)}"


def single_value_mapper(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    fill = {str(m.get("colName")).lower(): m.get("toValue") for m in n.get("mappings") or [] if m.get("colName")}
    items = [f"COALESCE({q(c)}, {lit(fill[c.lower()])}) AS {q(c)}" if c.lower() in fill else q(c)
             for c in s.cols.get(k) or []]
    return f"SELECT {select_list(items)}\nFROM {s.ref(src)}"


def collapse_columns(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    folded = [c for c in n.get("columns") or [] if c.get("name")]
    dim, metric = n.get("dimName") or "dim", n.get("metricName") or "metric"
    pairs = ", ".join(f"{lit(c.get('newName') or c['name'])}, {s.src_col(c['name'], src)}" for c in folded)
    items = [f"_s.{q(c)}" if c in (dim, metric) else q(c) for c in s.cols.get(k) or []]
    return (f"SELECT {select_list(items)}\nFROM {s.ref(src)}\n"
            f"LATERAL VIEW STACK({len(folded)}, {pairs}) _s AS {q(dim)}, {q(metric)}")


def uncollapse_columns(s: EtlScript, n: dict, k: str, srcs: list) -> str:
    src = srcs[0] if srcs else None
    keys = [s.src_col(c, src) for c in n.get("groupBy") or []]
    pivot, measure = s.src_col(n.get("column") or "", src), s.src_col(n.get("aggrColumn") or "", src)
    agg = AGG_NAMES.get(n.get("aggrType"), n.get("aggrType") or "SUM")
    items = list(keys)
    for f in n.get("fields") or []:
        if f.get("targetName"):
            case = f"CASE WHEN {pivot} = {lit(f.get('keyValue'))} THEN {measure} END"
            e = f"COUNT(DISTINCT {case})" if agg == "COUNT DISTINCT" else f"{agg}({case})"
            items.append(f"{e} AS {q(f['targetName'])}")
    body = f"SELECT {select_list(items)}\nFROM {s.ref(src)}"
    return body + (f"\nGROUP BY {', '.join(keys)}" if keys else "")


VISUAL = {"CALCULATOR": calculator, "SELECT_COLUMNS": select_columns, "JOIN_DATA": join_data,
          "APPEND_ROWS": append_rows, "GROUP_BY": group_by, "REMOVE_DUPLICATES": remove_duplicates,
          "VALUE_MAPPER": value_mapper, "SINGLE_VALUE_MAPPER": single_value_mapper,
          "COLLAPSE_COLUMNS": collapse_columns, "UNCOLLAPSE_COLUMNS": uncollapse_columns}


def convert(etl: dict, fields: dict[str, list[dict] | None], meta: dict[str, dict] | None = None,
            names: dict[str, str] | None = None) -> dict:
    """The ETL as one SQL script, given its input datasets' fields (and catalog names for inputs)."""
    return EtlScript(etl, fields, meta or {}, names or {}).render()


def sql_hash(sql: str) -> str:
    return hashlib.sha1(sql.encode()).hexdigest()


class EtlSqlJob:
    """Converts the ETLs under a Guandata directory into SQL files, in the background."""

    def __init__(self, client: GuanClient, db: Database):
        self.client, self.db = client, db
        self.task: asyncio.Task | None = None
        self.progress = {"done": 0, "total": 0}
        self.prefix: str | None = None
        self.error: str | None = None
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.last_status: str | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def status(self) -> dict:
        rows = self.db.all("SELECT e.flow_id flowId, f.name, f.dir_path dirPath, e.saved_id savedId, e.status, "
                           "e.notes_json, e.converted_at convertedAt FROM etl_sql_files e "
                           "LEFT JOIN etl_flows f ON f.flow_id = e.flow_id ORDER BY f.dir_path, f.name")
        if self.prefix is not None:
            rows = [r for r in rows if under(r["dirPath"] or "", self.prefix)]
        counts: dict[str, int] = {}
        for r in rows:
            r["notes"] = json.loads(r.pop("notes_json") or "[]")
            counts[r["status"]] = counts.get(r["status"], 0) + 1
        return {"running": self.running, **self.progress, "dirPrefix": self.prefix, "error": self.error,
                "startedAt": self.started_at, "counts": counts, "flows": rows}

    def start(self, prefix: str, force: bool = False) -> dict:
        if not self.running:
            self.prefix, self.error = prefix.strip(), None
            self.progress = {"done": 0, "total": 0}
            self.started_at = now()
            self.finished_at = None
            self.last_status = None
            self.task = asyncio.create_task(self.run(self.prefix, force))
        return self.status()

    async def run(self, prefix: str, force: bool):
        try:
            # ETLs only reveal the folders that hold them; empty ones come from walking the directory tree.
            dirs = await etl_dirs(self.client)
            for path in dirs:
                if under(path, prefix):
                    self.folder(path)
            flows = [r for r in self.db.all("SELECT flow_id, name, dir_path FROM etl_flows ORDER BY dir_path, name")
                     if under(r["dir_path"], prefix)]
            self.progress = {"done": 0, "total": len(flows)}
            names = {r["ds_id"]: r["name"] for r in self.db.all("SELECT ds_id, name FROM datasets")}
            inputs: dict[str, asyncio.Future] = {}
            fetch, sem = asyncio.Semaphore(6), asyncio.Semaphore(CONCURRENCY)

            async def limited(i: str):
                async with fetch:
                    return await input_info(self.client, i)

            def info(i: str) -> asyncio.Future:
                if i not in inputs:
                    inputs[i] = asyncio.ensure_future(limited(i))
                return inputs[i]

            async def one(f: dict):
                async with sem:
                    try:
                        etl = await self.client.json("GET", f"/api/etl/{f['flow_id']}/edit")
                        ids = sorted({a["inputDsId"] for a in etl.get("actions") or [] if isinstance(a, dict)
                                      and a.get("type") == "INPUT_DATASET" and a.get("inputDsId")})
                        got = dict(zip(ids, await asyncio.gather(*(info(i) for i in ids))))
                        out = await asyncio.to_thread(convert, etl, {i: g[0] for i, g in got.items()},
                                                      {i: g[1] for i, g in got.items() if g[1]}, names)
                        self.save(f, etl.get("version"), out, force)
                    except Exception as e:  # one broken ETL must not stop the rest
                        self.record(f["flow_id"], None, None, None, "failed", [str(e).split("\n")[0][:300]])
                    finally:
                        self.progress["done"] += 1

            await asyncio.gather(*(one(f) for f in flows))
            self.prune(set(dirs))
            self.last_status = "ok"
        except Exception as e:
            self.error = getattr(e, "message", None) or str(e)[:300]
            self.last_status = "error"
        finally:
            self.finished_at = now()

    def save(self, flow: dict, version, out: dict, force: bool):
        prev = self.db.one("SELECT e.saved_id, e.sql_hash, s.sql FROM etl_sql_files e "
                           "LEFT JOIN saved_queries s ON s.id = e.saved_id WHERE e.flow_id = ?", (flow["flow_id"],))
        exists = prev and prev["sql"] is not None
        if exists and not force and sql_hash(prev["sql"]) != prev["sql_hash"]:
            self.db.execute("UPDATE etl_sql_files SET status = 'edited', converted_at = ? WHERE flow_id = ?",
                            (now(), flow["flow_id"]))
            return
        folder = self.folder(flow["dir_path"])
        bindings = json.dumps(out["bindings"], ensure_ascii=False)
        if exists:
            saved_id = prev["saved_id"]
            self.db.execute("UPDATE saved_queries SET name = ?, sql = ?, bindings_json = ?, folder_id = ?, updated_at = ? "
                            "WHERE id = ?", (flow["name"], out["sql"], bindings, folder, now(), saved_id))
        else:
            saved_id = self.db.execute("INSERT INTO saved_queries(name, sql, bindings_json, folder_id, updated_at) "
                                       "VALUES (?, ?, ?, ?, ?)", (flow["name"], out["sql"], bindings, folder, now()))
        self.record(flow["flow_id"], saved_id, version, sql_hash(out["sql"]), out["status"], out["notes"])

    def record(self, flow_id: str, saved_id, version, digest, status: str, notes: list):
        prev = self.db.one("SELECT saved_id, sql_hash FROM etl_sql_files WHERE flow_id = ?", (flow_id,)) or {}
        self.db.execute("INSERT OR REPLACE INTO etl_sql_files VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (flow_id, saved_id or prev.get("saved_id"), version, digest or prev.get("sql_hash"), status,
                         json.dumps(notes, ensure_ascii=False), now()))

    def prune(self, dirs: set[str]):
        """Drop folders under 观远ETL whose Guandata directory is gone, once nothing is left in them."""
        root = self.db.one("SELECT id FROM sql_folders WHERE name = ? AND parent_id IS NULL", (ROOT_FOLDER,))
        if not root:
            return
        rows = self.db.all("SELECT id, parent_id, name FROM sql_folders")
        kids: dict[int, list[dict]] = {}
        for r in rows:
            kids.setdefault(r["parent_id"], []).append(r)
        used = {r["folder_id"] for r in self.db.all("SELECT DISTINCT folder_id FROM saved_queries")}

        def walk(fid: int, path: str) -> bool:  # whether the folder stays
            alive = [walk(k["id"], f"{path} / {k['name']}" if path else k["name"]) for k in kids.get(fid, [])]
            if fid == root["id"] or path in dirs or fid in used or any(alive):
                return True
            self.db.execute("DELETE FROM sql_folders WHERE id = ?", (fid,))
            return False

        walk(root["id"], "")

    def folder(self, dir_path: str) -> int:
        """The SQL folder 观远ETL / <dir path>, created as needed."""
        parent = None
        for name in [ROOT_FOLDER, *[p for p in dir_path.split(" / ") if p]]:
            cond = "parent_id IS NULL" if parent is None else "parent_id = ?"
            row = self.db.one(f"SELECT id FROM sql_folders WHERE name = ? AND {cond} ORDER BY id",
                              (name,) if parent is None else (name, parent))
            parent = row["id"] if row else self.db.execute(
                "INSERT INTO sql_folders(parent_id, name, created_at) VALUES (?, ?, ?)", (parent, name, now()))
        return parent


async def etl_dirs(client: GuanClient) -> list[str]:
    """Every Guandata ETL directory as a dir path (`a / b`), parents before children."""
    paths, level = [], [(None, "")]
    while level:
        async def children(dir_id, path):
            found, offset = [], 0
            while True:
                page = await client.json("GET", "/api/directory/ETL", params={
                    **({"dirId": dir_id} if dir_id else {}), "offset": offset, "limit": 500})
                contents = page.get("contents") or []
                found += [(d["dirId"], f"{path} / {d['dirName']}" if path else d["dirName"], d.get("hasChildDir"))
                          for d in contents if d.get("dirId") and d.get("dirName") and not d.get("dataFlowId")]
                offset += len(contents)
                if not contents or offset >= (page.get("count") or 0):
                    return found

        sem = asyncio.Semaphore(CONCURRENCY * 2)

        async def limited(dir_id, path):
            async with sem:
                return await children(dir_id, path)

        found = [d for ds in await asyncio.gather(*(limited(i, p) for i, p in level)) for d in ds]
        paths += [p for _, p, _ in found]
        level = [(i, p) for i, p, more in found if more]
    return paths


def under(dir_path: str, prefix: str) -> bool:
    return not prefix or dir_path == prefix or dir_path.startswith(prefix + " / ")
