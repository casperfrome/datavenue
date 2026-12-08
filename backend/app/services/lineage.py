"""Column lineage inside one ETL, derived from its node configs; Guandata's own field graph (atlas.py) is one hop
between datasets with no transformations or conditions.

Every node gets an ordered column list and, per column, the upstream (node id, column) pairs it is computed
from plus how (`kind`). Columns used only to filter, join, group or dedupe rows are kept apart as node
`conditions`: they shape every value of a branch without being the source of any one of them.
"""
import re

import sqlglot
from sqlglot import exp
from sqlglot.lineage import Node, to_node
from sqlglot.optimizer.qualify import qualify
from sqlglot.optimizer.scope import Scope, build_scope
from sqlglot.schema import ensure_schema

from .catalog import ancestors, output_ids, topo_order

FIELD_REF = re.compile(r"\[([^\[\]]+)\]")
AGG_NAMES = {"SUM": "SUM", "CNT": "COUNT", "COUNT": "COUNT", "CNT_DISTINCT": "COUNT DISTINCT", "DISTINCT": "COUNT DISTINCT",
             "AVG": "AVG", "MAX": "MAX", "MIN": "MIN"}
EXPR_LIMIT = 400


def col(kind: str, refs=(), expr: str | None = None, **extra) -> dict:
    return {"kind": kind, "refs": [list(r) for r in refs], "expr": expr, **extra}


def same_name_refs(name: str, src: str, cols: dict) -> list:
    """The column of that name in a source node, matched case-insensitively like Spark does."""
    hit = next((c for c in cols.get(src) or [] if c.lower() == name.lower()), None)
    return [(src, hit)] if hit else []


def passthrough(n: dict, cols: dict) -> tuple[list, dict]:
    src = (n.get("sources") or [None])[0]
    names = list(cols.get(src) or [])
    return names, {c: col("direct", [(src, c)]) for c in names}


def formula_refs(expr: str, src: str, cols: dict, local: dict) -> tuple[list, bool]:
    """`[field]` references of a Guandata formula; earlier formulas of the same node are inlined."""
    refs, missing = [], False
    for name in dict.fromkeys(FIELD_REF.findall(expr or "")):
        if name in local:
            refs += [r for r in local[name]["refs"] if r not in refs]
            continue
        hit = same_name_refs(name, src, cols)
        refs += hit
        missing |= not hit
    return refs, missing


def visual_node(n: dict, cols: dict) -> tuple[list, dict, list, str]:
    """Columns, mapping, conditions and status of a non-SQL node."""
    t, srcs = n["type"], n.get("sources") or []
    src = srcs[0] if srcs else None
    status = "ok"
    if t in ("FILTER_ROWS", "REMOVE_DUPLICATES", "OUTPUT_DATASET"):
        names, mapping = passthrough(n, cols)
        conds = []
        if t == "FILTER_ROWS":
            for c in n.get("conditions") or []:
                vals = ", ".join(str(v.get("v")) for v in c.get("filterValue") or [] if isinstance(v, dict))
                conds.append({"kind": "filter", "text": f"{c.get('name')} {c.get('filterType')} {vals}".strip(),
                              "refs": same_name_refs(c.get("name") or "", src, cols)})
        elif t == "REMOVE_DUPLICATES":
            keys = n.get("columnNames") or []
            conds.append({"kind": "dedupe", "text": "按 " + (", ".join(keys) or "全部字段") + " 去重",
                          "refs": [r for k in keys for r in same_name_refs(k, src, cols)]})
        return names, mapping, conds, status
    if t == "CALCULATOR":
        names, mapping = passthrough(n, cols)
        for f in n.get("formulas") or []:
            name = f.get("name")
            if not name:
                continue
            local = {k: v for k, v in mapping.items() if v.get("formula")}
            refs, missing = formula_refs(f.get("expr") or "", src, cols, local)
            status = "partial" if missing else status
            if name not in mapping:
                names.append(name)
            mapping[name] = col("expr" if refs else "const", refs, (f.get("expr") or "").strip(), formula=True)
        return names, mapping, [], status
    if t in ("SELECT_COLUMNS", "JOIN_DATA"):
        fusion = n.get("dataFusion") or {}
        items = n.get("columns") if t == "SELECT_COLUMNS" else fusion.get("selectedColumns")
        names, mapping, conds = [], {}, []
        for c in items or []:
            if c.get("isIgnored"):
                continue
            out, key = c.get("newName") or c.get("name"), c.get("dsKey") or src
            refs = same_name_refs(c.get("name") or "", key, cols)
            status = status if refs else "partial"
            names.append(out)
            mapping[out] = col(("rename" if out != c.get("name") else "direct") if refs else "unresolved", refs)
        for j in fusion.get("columnFuses") or []:
            preds = j.get("predicates") or []
            refs = [r for p in preds for r in same_name_refs(p.get("leftColumn") or "", j.get("leftKey"), cols)
                    + same_name_refs(p.get("rightColumn") or "", j.get("rightKey"), cols)]
            on = " AND ".join(f"{p.get('leftColumn')} = {p.get('rightColumn')}" for p in preds)
            conds.append({"kind": "join", "text": f"{j.get('joinType')} JOIN ON {on}", "refs": refs})
        return names, mapping, conds, status
    if t == "APPEND_ROWS":
        shared = (n.get("dataFusion") or {}).get("unionType") == "INCLUDE_SHARED"
        lists = [cols.get(s) or [] for s in srcs]
        names = list(dict.fromkeys(c for cs in lists for c in cs))
        if shared:
            names = [c for c in names if all(any(x.lower() == c.lower() for x in cs) for cs in lists)]
        return names, {c: col("direct", [r for s in srcs for r in same_name_refs(c, s, cols)]) for c in names}, [], status
    if t == "GROUP_BY":
        zone = n.get("zoneData") or {}
        names, mapping = [], {}
        dims = [d for d in zone.get("row") or [] if d.get("name")]
        for d in dims:
            names.append(d["name"])
            mapping[d["name"]] = col("direct", same_name_refs(d["name"], src, cols))
        for m in zone.get("metric") or []:
            if not m.get("name"):
                continue
            out, agg = m.get("alias") or m["name"], m.get("aggrType")
            names.append(out)
            mapping[out] = col("agg" if agg else "direct", same_name_refs(m["name"], src, cols),
                               f"{AGG_NAMES.get(agg, agg)}({m['name']})" if agg else None)
        for extra in (n.get("newDim") or []) + (n.get("newMetric") or []):
            if isinstance(extra, dict) and extra.get("name"):
                refs, _ = formula_refs(extra.get("expr") or "", src, cols, {})
                names.append(extra["name"])
                mapping[extra["name"]] = col("expr", refs, extra.get("expr"))
        conds = [{"kind": "group", "text": "按 " + ", ".join(d["name"] for d in dims) + " 分组",
                  "refs": [r for d in dims for r in same_name_refs(d["name"], src, cols)]}] if dims else []
        return names, mapping, conds, status
    if t in ("VALUE_MAPPER", "SINGLE_VALUE_MAPPER"):
        names, mapping = passthrough(n, cols)
        if t == "VALUE_MAPPER":
            targets = {n.get("column"): "值映射：" + ", ".join(f"{m.get('from')} → {m.get('to')}"
                                                         for m in n.get("mappings") or [])}
        else:
            targets = {m.get("colName"): f"空值替换为 {m.get('toValue')}" for m in n.get("mappings") or []}
        for name, text in targets.items():
            if name in mapping:
                mapping[name] = {**mapping[name], "kind": "expr", "expr": text}
        return names, mapping, [], status
    if t == "COLLAPSE_COLUMNS":  # 列转行: listed columns become a name column and a value column
        folded = [c.get("name") for c in n.get("columns") or [] if c.get("name")]
        names, mapping = passthrough(n, cols)
        names = [c for c in names if c not in folded]
        mapping = {c: mapping[c] for c in names}
        refs = [r for c in folded for r in same_name_refs(c, src, cols)]
        dim, metric = n.get("dimName"), n.get("metricName")
        if dim:
            names.append(dim)
            mapping[dim] = col("const", expr="取值为原列名：" + ", ".join(c.get("newName") or c.get("name")
                                                                  for c in n.get("columns") or []))
        if metric:
            names.append(metric)
            mapping[metric] = col("expr", refs, f"列转行：合并 {len(folded)} 列的值")
        return names, mapping, [], status
    if t == "UNCOLLAPSE_COLUMNS":  # 行转列: one aggregated column per value of the pivot column
        keys, pivot, measure = n.get("groupBy") or [], n.get("column"), n.get("aggrColumn")
        names, mapping = list(keys), {k: col("direct", same_name_refs(k, src, cols)) for k in keys}
        agg = AGG_NAMES.get(n.get("aggrType"), n.get("aggrType"))
        for f in n.get("fields") or []:
            out = f.get("targetName")
            if out:
                names.append(out)
                mapping[out] = col("agg", same_name_refs(measure or "", src, cols),
                                   f"{agg}({measure}) WHERE {pivot} = '{f.get('keyValue')}'")
        conds = [{"kind": "group", "text": "按 " + ", ".join(keys) + " 分组",
                  "refs": [r for k in keys for r in same_name_refs(k, src, cols)]},
                 {"kind": "pivot", "text": f"按 {pivot} 的取值拆分为列", "refs": same_name_refs(pivot or "", src, cols)}]
        return names, mapping, conds, status
    names, mapping = passthrough(n, cols)
    return names, {c: {**m, "kind": "unknown"} for c, m in mapping.items()}, [], "unsupported"


class SqlLineage:
    """Lineage of one SQL_SCRIPT node: `inputs` maps each SQL table alias (input1, custom aliases) to its node."""

    def __init__(self, sql: str, inputs: dict[str, str], cols: dict, out_names: list[str], dialect: str | None = "spark"):
        self.dialect = dialect
        self.inputs = {k.lower(): v for k, v in inputs.items()}
        self.cols = cols
        self.out_names = out_names
        self.schema = ensure_schema({a: {c: "string" for c in cols.get(nid) or []}
                                     for a, nid in inputs.items() if cols.get(nid)}, dialect=dialect)
        # Case-insensitive dialects fold identifiers to lower case; this restores the spelling users wrote.
        self.case = {}
        for names in [*(cols.get(nid) or [] for nid in inputs.values()), out_names]:
            self.case.update({c.lower(): c for c in names})
        statements = [s for s in sqlglot.parse(sql.strip().rstrip(";"), read=dialect) if s is not None]
        query = next((s for s in reversed(statements) if isinstance(s, exp.Query)), None)
        if query is None:
            raise ValueError("没有可解析的 SELECT 语句")
        self.case.update({i.name.lower(): i.name for i in query.find_all(exp.Identifier)})
        self.tree = qualify(query, dialect=dialect, schema=self.schema, validate_qualify_columns=False,
                            identify=False)
        self.scope = build_scope(self.tree)
        if self.scope is None:
            raise ValueError("无法分析查询结构")
        self.cache, self.meta = {}, {}
        self.conditions, self.scope_conds = [], {}
        for s in self.scope.traverse():
            self.collect_conditions(s)

    def show(self, e: exp.Expr) -> str:
        def restore(node):
            if isinstance(node, exp.Identifier) and node.name.lower() in self.case:
                return exp.to_identifier(self.case[node.name.lower()])
            return node
        text = e.copy().transform(restore).sql(dialect=self.dialect, comments=False)
        return text if len(text) <= EXPR_LIMIT else text[:EXPR_LIMIT] + " …"

    def trace(self, column, scope: Scope) -> Node:
        return to_node(column, scope, self.dialect, schema=self.schema, trim_selects=False, _cache=self.cache,
                       _scope_meta=self.meta)

    def table_ref(self, table: exp.Table, name: str):
        """(node id, column) of a column read from an ETL input table, else None."""
        nid = self.inputs.get(table.name.lower())
        hit = same_name_refs(name, nid, self.cols) if nid else []
        return hit[0] if hit else None

    def leaf_ref(self, leaf: Node):
        if not isinstance(leaf.source, exp.Table):
            return None
        return self.table_ref(leaf.source, leaf.name.rsplit(".", 1)[-1].strip('`"'))

    def unmatched(self, name: str) -> dict | None:
        """Mapping for an output column the query does not name; None leaves it unresolved."""
        return None

    def column_refs(self, c: exp.Column, scope: Scope) -> list:
        src = scope.sources.get(c.table)
        if isinstance(src, exp.Table):
            ref = self.table_ref(src, c.name)
            return [ref] if ref else []
        if isinstance(src, Scope):
            try:
                return [r for leaf in self.trace(c.name, src).walk() if not leaf.downstream
                        for r in [self.leaf_ref(leaf)] if r]
            except Exception:
                return []
        return []

    def collect_conditions(self, scope: Scope):
        sel = scope.expression
        if not isinstance(sel, exp.Select):
            return
        clauses = [("where", sel.args.get("where")), ("having", sel.args.get("having")), ("group", sel.args.get("group")),
                   ("qualify", sel.args.get("qualify"))]
        clauses = [(kind, c, None) for kind, c in clauses]
        # An outer join only matters to columns read from the joined table; an inner join filters every row.
        clauses += [("join", j.args.get("on"), j.alias_or_name if j.side else None) for j in sel.args.get("joins") or []]
        for kind, clause, outer in clauses:
            if clause is None:
                continue
            refs = []
            for c in clause.find_all(exp.Column):
                refs += [r for r in self.column_refs(c, scope) if r not in refs]
            # `x IN (SELECT y …)` or `x > (SELECT MAX(y) …)` compares against y, which lives in the subquery's scope.
            # EXISTS ignores what its subquery selects.
            for sub in scope.subquery_scopes:
                q, p = sub.expression, sub.expression.parent
                while p is not None and p is not clause and not isinstance(p, exp.Exists):
                    p = p.parent
                if p is not clause or not isinstance(q, exp.Select):
                    continue
                for c in (c for s in q.selects for c in s.find_all(exp.Column)):
                    refs += [r for r in self.column_refs(c, sub) if r not in refs]
            self.scope_conds.setdefault(id(sel), []).append((len(self.conditions), outer))
            self.conditions.append({"kind": kind, "text": self.show(clause), "refs": refs})

    def column(self, key, name: str) -> dict:
        root = self.trace(key, self.scope)
        refs, exprs, scopes = [], [], {}
        kinds, const = set(), False
        for node in root.walk():
            if not node.downstream:
                ref = self.leaf_ref(node)
                if ref:
                    refs += [ref] if ref not in refs else []
                elif isinstance(node.expression, exp.Placeholder) or isinstance(node.source, exp.Table):
                    kinds.add("unresolved")
                elif not isinstance(node.expression, exp.Table):
                    const = True
                if isinstance(node.source, exp.Table):
                    continue
            if isinstance(node.source, exp.SetOperation) or isinstance(node.expression, (exp.Table, exp.Placeholder)):
                continue
            scopes.setdefault(id(node.source), set()).update(c.table for c in node.expression.find_all(exp.Column))
            e = node.expression.unalias() if isinstance(node.expression, exp.Alias) else node.expression
            if isinstance(e, exp.Column):
                continue
            if e.find(exp.Column) is None and not e.find(exp.AggFunc):
                const = True  # a literal, such as one UNION branch filling NULL
            else:
                kinds.add("agg" if e.find(exp.AggFunc) else "expr")
            text = self.show(e)
            if text not in exprs:
                exprs.append(text)
        if not refs:
            kind = "unresolved" if "unresolved" in kinds or not const else "const"
        else:
            kind = next((k for k in ("agg", "expr") if k in kinds), None)
            if kind is None:
                kind = "direct" if all(r[1].lower() == name.lower() for r in refs) else "rename"
        conds = sorted({i for s, tables in scopes.items() for i, outer in self.scope_conds.get(s, [])
                        if outer is None or outer in tables})
        return col(kind, refs, "\n".join(exprs[:6]) or None, conds=conds, partial="unresolved" in kinds and bool(refs))

    def run(self) -> tuple[list, dict]:
        selects = [s.alias_or_name for s in self.tree.selects]
        names = self.out_names or [self.case.get(s, s) for s in selects]
        mapping = {}
        for i, name in enumerate(names):
            key = next((s for s in selects if s.lower() == name.lower()), None)
            # Spark names unaliased expressions itself (`count(x)`) where sqlglot says `_col_N`: match by position.
            if key is None and i < len(selects) and re.fullmatch(r"_col_\d+", selects[i]):
                key = i
            if key is None:
                mapping[name] = self.unmatched(name) or col("unresolved", error="SQL 中找不到该列")
                continue
            try:
                mapping[name] = self.column(key, name)
            except Exception as e:
                mapping[name] = col("unresolved", error=str(e)[:200])
        return names, mapping


# Guandata display types of direct-connection datasets → sqlglot dialects.
DIALECTS = {"SQLSERVER": "tsql", "MYSQL": "mysql", "POSTGRESQL": "postgres", "ORACLE": "oracle",
            "CLICKHOUSE": "clickhouse", "HIVE": "hive", "IMPALA": "hive", "PRESTO": "presto", "TRINO": "trino",
            "DORIS": "doris", "STARROCKS": "starrocks", "SNOWFLAKE": "snowflake", "ODPS": "hive"}


class SourceSqlLineage(SqlLineage):
    """Lineage of a direct-connection dataset's 取数 SQL down to the database tables it reads (no schema known)."""

    def __init__(self, sql: str, dialect: str | None, out_names: list[str]):
        self.tables: dict[str, dict] = {}
        super().__init__(sql, {}, {}, out_names, dialect=dialect)

    def table_ref(self, table: exp.Table, name: str):
        parts = [self.case.get(p.lower(), p) for p in (table.catalog, table.db, table.name) if p]
        tid = "table:" + ".".join(parts).lower()
        cols = self.tables.setdefault(tid, {"name": ".".join(parts), "columns": []})["columns"]
        name = self.case.get(name.lower(), name)
        if name not in cols:
            cols.append(name)
        return (tid, name)

    def unmatched(self, name: str) -> dict | None:
        # Without a schema `SELECT *` stays unexpanded; with a single table it can only come from there.
        star = any(isinstance(s, exp.Star) or (isinstance(s, exp.Column) and s.is_star) for s in self.tree.selects)
        tables = [t for t in self.scope.sources.values() if isinstance(t, exp.Table)]
        if star and len(tables) == 1 and len(self.scope.sources) == 1:
            return col("direct", [self.table_ref(tables[0], name)])
        return None


def source_sql(dataset: dict, sql: str) -> dict:
    """Lineage of a direct-connection dataset, shaped like an ETL's: its SQL node reading table nodes."""
    names = [c.get("name") for c in dataset.get("columns") or [] if c.get("name")]
    view = {"id": "sql", "type": "SOURCE_SQL", "name": "取数 SQL", "status": "ok", "error": None, "sql": sql,
            "columns": names, "conditions": []}
    nodes = {}
    try:
        lin = SourceSqlLineage(sql, DIALECTS.get(dataset.get("displayType") or ""), names)
        _, mapping = lin.run()
        bad = sum(m["kind"] == "unresolved" or bool(m.get("partial")) for m in mapping.values())
        view.update(mapping=mapping, conditions=lin.conditions, status="partial" if bad else "ok")
        for tid, t in lin.tables.items():
            nodes[tid] = {"id": tid, "type": "SOURCE_TABLE", "name": t["name"], "status": "ok", "error": None,
                          "columns": t["columns"], "mapping": {c: col("source") for c in t["columns"]},
                          "conditions": []}
    except Exception as e:
        view.update(mapping={c: col("unresolved") for c in names}, status="failed", error=str(e).split("\n")[0][:300])
    view["conditions"] = [{**c, "refs": [list(r) for r in c["refs"]]} for c in view["conditions"]]
    return {"kind": "sql", "etl": {"id": None, "name": dataset.get("name"), "version": None, "utime": dataset.get("utime")},
            "target": "sql", "nodes": {**nodes, "sql": view}}


def spark_view_etl(dataset: dict) -> dict | None:
    """A Spark view as a one-SQL-node ETL: its query reads `input1`, `input2`… like an ETL's SQL node does."""
    tq = (dataset.get("config") or {}).get("tableQuery") or {}
    inputs = [i for i in tq.get("inputs") or [] if isinstance(i, str)]
    if not tq.get("query") or not inputs:
        return None
    ins = [{"id": f"in{i}", "type": "INPUT_DATASET", "name": f"input{i}", "inputDsId": d} for i, d in enumerate(inputs, 1)]
    return {"dataFlowId": None, "name": dataset.get("name"), "version": None, "utime": dataset.get("utime"), "actions": [
        *ins,
        {"id": "sql", "type": "SQL_SCRIPT", "name": "视图 SQL", "sources": [n["id"] for n in ins], "sql": tq["query"],
         "schema": [{"name": c.get("name")} for c in dataset.get("columns") or [] if c.get("name")]},
        {"id": "out", "type": "OUTPUT_DATASET", "name": dataset.get("name") or "", "sources": ["sql"],
         "dsId": dataset.get("dsId")}]}


def sql_node(n: dict, cols: dict) -> tuple[list, dict, list, str, str | None]:
    aliases = n.get("aliases") if n.get("enableInputAlias") and isinstance(n.get("aliases"), dict) else {}
    inputs = {aliases.get(s) or f"input{i}": s for i, s in enumerate(n.get("sources") or [], 1)}
    declared = [f["name"] for f in n["schema"] if f.get("name")] if isinstance(n.get("schema"), list) else []
    try:
        lin = SqlLineage(n.get("sql") or "", inputs, cols, declared)
        names, mapping = lin.run()
    except Exception as e:
        return declared, {c: col("unresolved") for c in declared}, [], "failed", str(e).split("\n")[0][:300]
    bad = sum(m["kind"] == "unresolved" or bool(m.get("partial")) for m in mapping.values())
    missing_inputs = [a for a, nid in inputs.items() if not cols.get(nid)]
    status = "ok" if not bad else "partial"
    error = ("输入 " + ", ".join(missing_inputs) + " 的字段未知") if missing_inputs else None
    return names, mapping, lin.conditions, status, error


def input_node(n: dict, fields: list[dict] | None) -> tuple[list, dict]:
    """Columns of an input as the ETL names them.

    `relativeFieldAlias` maps field ids to the names this ETL uses, which stay put when the dataset renames a
    column; the dataset's own field list gives the complete set in the order `SELECT *` expands to.
    """
    alias = n.get("relativeFieldAlias") or {}
    if not fields:
        return list(alias.values()), {c: col("source") for c in alias.values()}
    names, mapping = [], {}
    for f in fields:
        name = alias.get(f.get("fdId")) or f.get("name")
        if name and name not in mapping:
            names.append(name)
            mapping[name] = col("source", column=f.get("name") if f.get("name") != name else None)
    return names, mapping


def scope(etl: dict, ds_id: str) -> tuple[dict, str | None, set]:
    """Nodes of the ETL, the output node of `ds_id`, and the ids of the branch that feeds it."""
    actions = [a for a in etl.get("actions") or [] if isinstance(a, dict) and a.get("id")]
    nodes = {a["id"]: a for a in actions}
    target = next((a["id"] for a in actions if a.get("type") == "OUTPUT_DATASET" and ds_id in output_ids(a)), None)
    return nodes, target, ancestors(nodes, target) if target else set(nodes)


def input_ids(etl: dict, ds_id: str) -> set:
    nodes, _, keep = scope(etl, ds_id)
    return {nodes[k]["inputDsId"] for k in keep if nodes[k].get("type") == "INPUT_DATASET" and nodes[k].get("inputDsId")}


def build(etl: dict, ds_id: str, input_columns: dict[str, list[dict]], input_meta: dict[str, dict] | None = None) -> dict:
    """Lineage of the branch that produces `ds_id`, given the current columns of the ETL's input datasets.

    `input_meta` says per input dataset whether it can be traced further (an ETL output or 取数 SQL).
    """
    nodes, target, keep = scope(etl, ds_id)
    cols, out = {}, {}
    for k in topo_order(nodes):
        if k not in keep:
            continue
        n = nodes[k]
        view = {"id": k, "type": n["type"], "name": n.get("name") or "", "status": "ok", "error": None,
                "conditions": []}
        if n["type"] == "INPUT_DATASET":
            names, mapping = input_node(n, input_columns.get(n.get("inputDsId")))
            view.update(inputDsId=n.get("inputDsId"), upstream=(input_meta or {}).get(n.get("inputDsId")), mapping=mapping,
                        status="ok" if names else "failed", error=None if names else "输入数据集字段未知")
        elif n["type"] == "SQL_SCRIPT":
            names, mapping, conds, status, error = sql_node(n, cols)
            view.update(mapping=mapping, conditions=conds, status=status, error=error, sql=n.get("sql"))
        else:
            names, mapping, conds, status = visual_node(n, cols)
            view.update(mapping=mapping, conditions=conds, status=status)
        cols[k] = names
        view["columns"] = names
        view["conditions"] = [{**c, "refs": [list(r) for r in c["refs"]]} for c in view["conditions"]]
        out[k] = view
    return {"kind": "etl", "etl": {"id": etl.get("dataFlowId"), "name": etl.get("name"), "version": etl.get("version"),
                    "utime": etl.get("utime")},
            "target": target, "nodes": out}


STRENGTH = {"direct": 0, "rename": 1, "expr": 2, "agg": 3}


def field_edges(lin: dict) -> tuple[list, list]:
    """Dataset-level edges of one output's lineage, for the reverse index.

    Value edges: (input dataset, its column, output column, kind) with the strongest transformation on the path.
    Condition edges: (input dataset, its column, condition kind) for every column a filter, join, grouping or
    dedupe on the branch reads; they shape the whole output rather than one column of it.
    """
    nodes, memo = lin["nodes"], {}

    def leaves(nid: str, col: str, stack: frozenset) -> dict:
        key = (nid, col)
        if key in memo:
            return memo[key]
        n = nodes.get(nid)
        m = n["mapping"].get(col) if n else None
        out = {}
        if m is None or key in stack:
            pass
        elif n["type"] == "INPUT_DATASET":
            if n.get("inputDsId"):
                out[(n["inputDsId"], m.get("column") or col)] = 0
        else:
            s = STRENGTH.get(m["kind"], 0)
            for ref in m["refs"]:
                for k, v in leaves(*ref, stack | {key}).items():
                    out[k] = max(out.get(k, 0), v, s)
        memo[key] = out
        return out

    target = nodes.get(lin.get("target") or "")
    values = []
    names = {v: k for k, v in STRENGTH.items()}
    for c in (target or {}).get("columns") or []:
        for (ds, col), s in leaves(target["id"], c, frozenset()).items():
            values.append((ds, col, c, names[s]))
    conds = {(ds, col, cond["kind"]) for n in nodes.values() for cond in n.get("conditions") or []
             for ref in cond["refs"] for ds, col in leaves(*ref, frozenset())}
    return values, sorted(conds)
