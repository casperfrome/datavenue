"""ETL SQL compiler, Spark EXPLAIN parser, and novice-friendly Chinese performance diagnostic engine."""
from __future__ import annotations

import math
import re
from typing import Any

from sqlglot import exp
from sqlglot.errors import SqlglotError
from sqlglot.tokens import TokenType

from .catalog import node_summary, output_ids, topo_order
from .etl_sql import SPARK, EtlScript, output_name, q
from .perf_ast import (
    HUGE_FULL_SCAN_ROWS,
    LARGE_FULL_SCAN_ROWS,
    LARGE_TABLE_ROWS,
    classify_scale,
    format_rows_cn,
    inspect_input_pushable_filters,
    volume_cost_multiplier,
)

NODE_TYPE_LABELS: dict[str, str] = {
    "INPUT_DATASET": "输入数据集",
    "OUTPUT_DATASET": "输出数据集",
    "SQL_SCRIPT": "SQL 脚本",
    "FILTER_ROWS": "筛选行",
    "CALCULATOR": "计算列",
    "SELECT_COLUMNS": "列编辑",
    "JOIN_DATA": "关联数据",
    "APPEND_ROWS": "纵向合并",
    "GROUP_BY": "分组聚合",
    "REMOVE_DUPLICATES": "去重",
    "VALUE_MAPPER": "值映射",
    "SINGLE_VALUE_MAPPER": "空值填充",
    "COLLAPSE_COLUMNS": "列转行",
    "UNCOLLAPSE_COLUMNS": "行转列",
    "DATA_EXPLORATION": "数据探索",
}

OP_WEIGHTS: dict[str, float] = {
    "CartesianProduct": 100.0,
    "BroadcastNestedLoopJoin": 75.0,
    "Window": 28.0,
    "WindowGroupLimit": 6.0,
    "Expand": 45.0,
    "SortMergeJoin": 42.0,
    "ShuffledHashJoin": 34.0,
    "BroadcastHashJoin": 16.0,
    "Exchange": 20.0,
    "BroadcastExchange": 10.0,
    "Sort": 15.0,
    "HashAggregate": 14.0,
    "ObjectHashAggregate": 18.0,
    "SortAggregate": 20.0,
    "Union": 8.0,
    "Generate": 22.0,
    "Scan": 6.0,
    "Filter": 2.0,
    "Project": 2.0,
}

RISKY_OPS: dict[str, tuple[str, str]] = {
    "CartesianProduct": ("high", "笛卡尔积"),
    "BroadcastNestedLoopJoin": ("high", "嵌套循环 Join"),
    "SortMergeJoin": ("medium", "大表 Shuffle Join"),
    "ShuffledHashJoin": ("medium", "Shuffle Hash Join"),
    "Exchange": ("medium", "Shuffle 重分布"),
    "Expand": ("medium", "数据膨胀 Expand"),
    "Window": ("medium", "窗口排序"),
    "Sort": ("info", "排序"),
    "Generate": ("info", "行展开"),
}

_TREE_LINE_RE = re.compile(r"^([\s|:\+\-]*)(?:\*\s*)?([A-Za-z][^\n]*?)(?:\s*\((\d+)\))?\s*$")
_DETAIL_HEADER_RE = re.compile(r"^\((\d+)\)\s+(.+?)\s*$")
_MARK_LINE_RE = re.compile(r"^(?:null)?(___DV_MARK_[A-Za-z0-9_:-]+___)\s+\1\s*$")
_PLAN_PREFIX_RE = re.compile(r"(?m)^(?:null)?plan\s{2,}")
_PLAN_ERROR_MARKER = "Error occurred during query planning:"
_FUNC_ON_COL_FILTER_RE = re.compile(
    r"\b(?:substr|substring|left|right|trim|ltrim|rtrim|lower|upper|coalesce|nvl|cast|date_format|to_date|regexp_replace)\s*\(",
    re.IGNORECASE,
)


def summarize_etl(etl: dict[str, Any], dataset_names: dict[str, str] | None = None) -> dict[str, Any]:
    """Build deterministic structural summary and ordered node metadata for one Guandata ETL."""
    dataset_names = dataset_names or {}
    actions = [a for a in (etl.get("actions") or []) if isinstance(a, dict) and a.get("id")]
    nodes_map = {a["id"]: a for a in actions}
    order = topo_order(nodes_map)
    consumers: dict[str, list[str]] = {k: [] for k in nodes_map}
    for k in order:
        for s in nodes_map[k].get("sources") or []:
            if s in consumers:
                consumers[s].append(k)

    names_by_node = {}
    for k, n in nodes_map.items():
        if n.get("type") == "INPUT_DATASET":
            ds_id = n.get("inputDsId")
            names_by_node[k] = dataset_names.get(ds_id) or n.get("name") or ds_id or k
        elif n.get("type") == "OUTPUT_DATASET":
            names_by_node[k] = output_name(n)
        else:
            names_by_node[k] = n.get("name") or NODE_TYPE_LABELS.get(n.get("type") or "", n.get("type") or k)

    input_ids_all: list[str] = []
    outputs: list[dict[str, Any]] = []
    ordered_nodes: list[dict[str, Any]] = []
    sql_cnt = join_cnt = agg_cnt = branch_cnt = 0

    for seq, k in enumerate(order, 1):
        n = nodes_map[k]
        ntype = str(n.get("type") or "")
        in_ds = n.get("inputDsId") if ntype == "INPUT_DATASET" else None
        out_ds = next(iter(output_ids(n)), None) if ntype == "OUTPUT_DATASET" else None
        if in_ds:
            input_ids_all.append(in_ds)
        if ntype == "OUTPUT_DATASET":
            ds_obj = n.get("dataSource") if isinstance(n.get("dataSource"), dict) else {}
            outputs.append(
                {
                    "nodeId": k,
                    "dsId": out_ds,
                    "name": output_name(n),
                    "updateMode": n.get("updateMode") or ds_obj.get("updateMode"),
                    "primaryKeys": n.get("primaryKeys") or [],
                }
            )
        if ntype == "SQL_SCRIPT":
            sql_cnt += 1
        if ntype == "JOIN_DATA":
            join_cnt += 1
        if ntype in ("GROUP_BY", "REMOVE_DUPLICATES", "UNCOLLAPSE_COLUMNS"):
            agg_cnt += 1
        is_branch = len(consumers.get(k) or []) > 1 and ntype != "INPUT_DATASET"
        if is_branch:
            branch_cnt += 1

        aliases = n.get("aliases") if n.get("enableInputAlias") and isinstance(n.get("aliases"), dict) else {}
        srcs = [
            {
                "id": s,
                "name": names_by_node.get(s, s),
                "alias": aliases.get(s) or f"input{i}",
            }
            for i, s in enumerate(n.get("sources") or [], 1)
            if s in nodes_map
        ]
        ordered_nodes.append(
            {
                "id": k,
                "seq": seq,
                "type": ntype,
                "typeLabel": NODE_TYPE_LABELS.get(ntype, ntype),
                "name": names_by_node.get(k) or k,
                "sources": srcs,
                "consumerIds": consumers.get(k) or [],
                "isBranch": is_branch,
                "inputDsId": in_ds,
                "outputDsId": out_ds,
                "sql": n.get("sql") if ntype == "SQL_SCRIPT" else None,
                "fieldCount": len(n["schema"]) if isinstance(n.get("schema"), list) else None,
                "summary": node_summary(n, names_by_node),
            }
        )

    counts_by_input: dict[str, int] = {}
    for ds_id in input_ids_all:
        counts_by_input[ds_id] = counts_by_input.get(ds_id, 0) + 1
    repeated_inputs = [ds_id for ds_id, c in counts_by_input.items() if c > 1]

    return {
        "nodeCount": len(ordered_nodes),
        "sqlNodeCount": sql_cnt,
        "joinNodeCount": join_cnt,
        "aggNodeCount": agg_cnt,
        "branchNodeCount": branch_cnt,
        "inputIds": list(dict.fromkeys(input_ids_all)),
        "repeatedInputIds": repeated_inputs,
        "outputs": outputs,
        "nodes": ordered_nodes,
    }


def inline_ctes_for_cache(sql: str) -> str:
    """Inline non-recursive WITH CTEs into derived subqueries for Track B `CACHE TABLE` views.

    In Spark 4.3.x, `CTESubstitution` hoists `WithCTE` nodes out of cached temp views whenever a downstream
    query also contains a `WITH` clause, breaking `CacheManager.useCachedData()` lookup and silently
    re-executing the entire upstream DAG. Inlining CTEs in the cached view definition eliminates `WithCTE`
    hoisting while preserving 100% identical SQL semantics (Spark's optimizer already inlines non-recursive
    CTEs and deduplicates shared shuffles via `ReusedExchange`).
    """
    if not sql or "with" not in sql.lower():
        return sql
    try:
        statements = SPARK.parse(sql)
    except SqlglotError:
        return sql
    if len(statements) != 1 or statements[0] is None:
        return sql
    tree = statements[0]
    with_nodes = list(tree.find_all(exp.With))
    if not with_nodes:
        return sql
    changed = False
    # Process innermost `WITH` scopes first so nested CTEs resolve cleanly before outer scopes.
    for with_clause in reversed(with_nodes):
        if with_clause.args.get("recursive"):
            continue
        owner = with_clause.parent
        if owner is None:
            continue
        ctes = list(with_clause.expressions or [])
        if not ctes:
            continue
        resolved: dict[str, tuple[exp.Expr, list[exp.Expr]]] = {}
        for cte in ctes:
            alias_expr = cte.args.get("alias")
            cname = (cte.alias or "").strip()
            if not cname or cte.this is None:
                continue
            cte_cols = list(alias_expr.args.get("columns") or []) if isinstance(alias_expr, exp.TableAlias) else []
            body = cte.this.copy()
            if resolved:
                for tbl in list(body.find_all(exp.Table)):
                    if tbl.db or tbl.catalog:
                        continue
                    key = tbl.name.lower()
                    if key not in resolved:
                        continue
                    ref_body, ref_cols = resolved[key]
                    alias_ident = tbl.args.get("alias")
                    if isinstance(alias_ident, exp.TableAlias):
                        sub_alias = alias_ident.copy()
                        if ref_cols and not sub_alias.args.get("columns"):
                            sub_alias.set("columns", [c.copy() for c in ref_cols])
                    else:
                        sub_alias = exp.TableAlias(
                            this=tbl.this.copy(),
                            columns=[c.copy() for c in ref_cols] if ref_cols else None,
                        )
                    tbl.replace(exp.Subquery(this=ref_body.copy(), alias=sub_alias))
            resolved[cname.lower()] = (body, cte_cols)

        if not resolved:
            continue
        owner.set("with_", None)
        for tbl in list(owner.find_all(exp.Table)):
            if tbl.db or tbl.catalog:
                continue
            key = tbl.name.lower()
            if key not in resolved:
                continue
            ref_body, ref_cols = resolved[key]
            alias_ident = tbl.args.get("alias")
            if isinstance(alias_ident, exp.TableAlias):
                sub_alias = alias_ident.copy()
                if ref_cols and not sub_alias.args.get("columns"):
                    sub_alias.set("columns", [c.copy() for c in ref_cols])
            else:
                sub_alias = exp.TableAlias(
                    this=tbl.this.copy(),
                    columns=[c.copy() for c in ref_cols] if ref_cols else None,
                )
            tbl.replace(exp.Subquery(this=ref_body.copy(), alias=sub_alias))
        changed = True
    return tree.sql(dialect=SPARK) if changed else sql


def inject_marker(sql: str, marker: str) -> str:
    """Inject a Spark SQL comment marker into a query so Spark UI REST `/sql` matches it cleanly."""
    clean = sql.strip().rstrip(";").strip()
    return f"/* {marker} */\n{clean}"


def _spark_distinct_count_windows(sql: str) -> str:
    """Compile COUNT(DISTINCT column) over an unordered window for local Spark."""
    if "distinct" not in sql.lower():
        return sql
    try:
        statements = SPARK.parse(sql)
        tokens = SPARK.tokenize(sql)
    except SqlglotError:
        return sql

    token_indices = {token.start: idx for idx, token in enumerate(tokens)}
    open_parens: list[int] = []
    closing_parens: dict[int, int] = {}
    for idx, token in enumerate(tokens):
        if token.token_type == TokenType.L_PAREN:
            open_parens.append(idx)
        elif token.token_type == TokenType.R_PAREN and open_parens:
            closing_parens[open_parens.pop()] = idx

    edits = []
    for statement in filter(None, statements):
        for window in statement.find_all(exp.Window):
            count = window.this
            if not isinstance(count, exp.Count) or window.args.get("order") or window.args.get("spec"):
                continue
            distinct = count.this
            if not isinstance(distinct, exp.Distinct) or len(distinct.expressions) != 1:
                continue
            if not isinstance(distinct.expressions[0], exp.Column):
                continue
            count_idx = token_indices.get(count.meta.get("start"))
            if count_idx is None:
                continue
            count_close = closing_parens.get(count_idx + 1)
            if count_close is None:
                continue
            window_close = closing_parens.get(count_close + 2)  # COUNT(...) OVER (...)
            if window_close is None or tokens[count_close + 1].token_type != TokenType.OVER:
                continue
            distinct_token = tokens[count_idx + 2]
            if distinct_token.token_type != TokenType.DISTINCT:
                continue
            # COLLECT_SET ignores NULL; BIGINT preserves the original COUNT result type.
            count_token = tokens[count_idx]
            end = tokens[window_close].end + 1
            edits.extend([
                (count_token.start, count_token.end + 1, "CAST(size(collect_set"),
                (distinct_token.start, distinct_token.end + 1, ""),
                (end, end, ") AS BIGINT)"),
            ])

    for start, end, replacement in sorted(edits, reverse=True):
        sql = sql[:start] + replacement + sql[end:]
    return sql


class PerfScript(EtlScript):
    """Subclass of EtlScript that maps inputs & upstream nodes to explicit Spark table/view identifiers."""

    def __init__(
        self,
        etl: dict[str, Any],
        fields: dict[str, list[dict] | None],
        meta: dict[str, dict],
        names: dict[str, str],
        *,
        input_table_map: dict[str, str],
        node_ref_map: dict[str, str],
    ):
        self._input_table_map = input_table_map
        self._node_ref_map = node_ref_map
        super().__init__(etl, fields, meta, names)

    def sql_node(self, n: dict) -> str:
        return _spark_distinct_count_windows(super().sql_node(n))

    def ref(self, k: str | None, alias: str | None = None, aliased: bool = False) -> str:
        n = self.nodes.get(k)
        if n is None:
            self.notes.append(f"引用了不存在的节点 {k}" if k else "有节点没有上游")
            return q(f"<缺失节点 {k}>") + (f" {q(alias)}" if alias else "")
        if n["type"] == "INPUT_DATASET":
            ds_id = n.get("inputDsId") or ""
            table = self._input_table_map.get(ds_id) or q(self.input_names.get(k) or ds_id)
            mapping = (self.lineage.get(k) or {}).get("mapping") or {}
            renamed = {c: m["column"] for c, m in mapping.items() if m.get("column")}
            if renamed:
                items = [f"{q(renamed[c])} AS {q(c)}" if c in renamed else q(c) for c in self.cols.get(k) or []]
                return f"(SELECT {', '.join(items)} FROM {table})" + ("" if aliased else f" {q(alias or 't')}")
            return table + (f" {q(alias)}" if alias else "")
        target = self._node_ref_map.get(k) or q(self.temp.get(k) or f"__perf_{k}")
        return target + (f" {q(alias)}" if alias else "")


def compile_etl_for_perf(
    etl: dict[str, Any],
    fields: dict[str, list[dict] | None],
    meta: dict[str, dict],
    names: dict[str, str],
    *,
    input_table_map: dict[str, str],
    step_table_prefix: str,
    target_output_id: str | None = None,
    node_volumes: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Compile an ETL into both:
    1. `chainViews` + `chainOutputs`: TEMP VIEW DAG closely simulating Guandata's real Spark execution.
    2. `steps`: ordered executable steps with isolated upstream table references for per-step EXPLAIN / profiling.
    """
    summary = summarize_etl(etl, names)
    vols = node_volumes or {}
    actions = [a for a in (etl.get("actions") or []) if isinstance(a, dict) and a.get("id")]
    nodes_map = {a["id"]: a for a in actions}
    order = topo_order(nodes_map)

    # Optionally restrict to ancestors of a specific output node/dataset.
    keep: set[str] = set(order)
    if target_output_id:
        target_node = next(
            (
                k for k in order
                if nodes_map[k].get("type") == "OUTPUT_DATASET"
                and (k == target_output_id or target_output_id in output_ids(nodes_map[k]))
            ),
            None,
        )
        if target_node:
            keep = set()
            stack = [target_node]
            while stack:
                cur = stack.pop()
                if cur in nodes_map and cur not in keep:
                    keep.add(cur)
                    stack.extend(nodes_map[cur].get("sources") or [])

    filtered_order = [k for k in order if k in keep]

    view_ref_map: dict[str, str] = {}
    step_ref_map: dict[str, str] = {}
    step_seq = 0
    for k in filtered_order:
        ntype = nodes_map[k].get("type")
        if ntype == "INPUT_DATASET":
            continue
        step_seq += 1
        view_ref_map[k] = f"__perf_v_{step_seq:03d}"
        step_ref_map[k] = f"{step_table_prefix}_n{step_seq:03d}"

    chain_script = PerfScript(
        etl,
        fields,
        meta,
        names,
        input_table_map=input_table_map,
        node_ref_map=view_ref_map,
    )
    step_script = PerfScript(
        etl,
        fields,
        meta,
        names,
        input_table_map=input_table_map,
        node_ref_map=step_ref_map,
    )

    node_meta_by_id = {n["id"]: n for n in summary["nodes"]}
    compiled_steps: list[dict[str, Any]] = []
    chain_views: list[dict[str, Any]] = []
    chain_outputs: list[dict[str, Any]] = []

    for seq, k in enumerate(filtered_order, 1):
        n = nodes_map[k]
        ntype = str(n.get("type") or "")
        meta_row = node_meta_by_id.get(k) or {}
        if ntype == "INPUT_DATASET":
            ds_id = n.get("inputDsId") or ""
            compiled_steps.append(
                {
                    "id": k,
                    "seq": seq,
                    "type": ntype,
                    "typeLabel": NODE_TYPE_LABELS.get(ntype, ntype),
                    "name": meta_row.get("name") or ds_id or k,
                    "inputDsId": ds_id,
                    "outputDsId": None,
                    "sparkTable": input_table_map.get(ds_id, ""),
                    "viewName": None,
                    "workTable": None,
                    "sources": [],
                    "consumerIds": meta_row.get("consumerIds") or [],
                    "isBranch": False,
                    "summary": meta_row.get("summary") or [],
                    "sql": None,
                    "chainSql": None,
                    "stepSql": None,
                    "columnCount": len(chain_script.cols.get(k) or []),
                }
            )
            continue

        chain_select = chain_script.select(k).strip().rstrip(";").strip()
        step_select = step_script.select(k).strip().rstrip(";").strip()
        view_name = view_ref_map[k]
        work_table = step_ref_map[k]
        if ntype != "OUTPUT_DATASET":
            chain_views.append({"nodeId": k, "viewName": view_name, "sql": chain_select})
        else:
            chain_outputs.append(
                {
                    "nodeId": k,
                    "name": output_name(n),
                    "outputDsId": next(iter(output_ids(n)), None),
                    "sql": chain_select,
                    "hasLargeJoin": bool((vols.get(k) or {}).get("hasLargeJoin")),
                }
            )

        nv = vols.get(k) or {}
        compiled_steps.append(
            {
                "id": k,
                "seq": seq,
                "type": ntype,
                "typeLabel": NODE_TYPE_LABELS.get(ntype, ntype),
                "name": meta_row.get("name") or k,
                "inputDsId": None,
                "outputDsId": next(iter(output_ids(n)), None) if ntype == "OUTPUT_DATASET" else None,
                "sparkTable": None,
                "viewName": view_name if ntype != "OUTPUT_DATASET" else None,
                "workTable": work_table,
                "sources": meta_row.get("sources") or [],
                "consumerIds": meta_row.get("consumerIds") or [],
                "isBranch": bool(meta_row.get("isBranch")),
                "summary": meta_row.get("summary") or [],
                "sql": n.get("sql") if ntype == "SQL_SCRIPT" else step_select,
                "chainSql": chain_select,
                "stepSql": step_select,
                "columnCount": len(chain_script.cols.get(k) or []),
                "disableAutoBroadcast": bool(nv.get("hasLargeJoin")),
                "estimatedRows": nv.get("estimatedRows"),
                "estimatedBytes": nv.get("estimatedBytes"),
                "upstreamMaxRows": nv.get("upstreamMaxRows"),
                "scaleTier": nv.get("scaleTier"),
                "scaleLabel": nv.get("scaleLabel"),
            }
        )

    # If the ETL has no OUTPUT_DATASET node (e.g. draft), treat leaf non-input nodes as final outputs.
    if not chain_outputs:
        leaves = [
            s for s in compiled_steps
            if s["type"] != "INPUT_DATASET" and not any(c in keep for c in s["consumerIds"])
        ]
        for lf in leaves:
            chain_outputs.append(
                {
                    "nodeId": lf["id"],
                    "name": lf["name"],
                    "outputDsId": None,
                    "sql": lf["chainSql"] or "",
                }
            )

    notes = list(dict.fromkeys([*(chain_script.notes or []), *(step_script.notes or [])]))
    return {
        "summary": summary,
        "steps": compiled_steps,
        "chainViews": chain_views,
        "chainOutputs": chain_outputs,
        "notes": notes,
    }


def extract_marked_sections(vertical_output: str) -> dict[str, str]:
    """Extract sections delimited by `SELECT '___DV_MARK_<KEY>___';` from Beeline vertical stdout."""
    sections: dict[str, list[str]] = {}
    current_key: str | None = None
    for raw_line in (vertical_output or "").splitlines():
        m = _MARK_LINE_RE.match(raw_line.strip())
        if m:
            token = m.group(1)
            current_key = token.removeprefix("___DV_MARK_").removesuffix("___")
            sections[current_key] = []
            continue
        if current_key is None:
            continue
        sections[current_key].append(raw_line)

    cleaned: dict[str, str] = {}
    for key, lines in sections.items():
        filtered = [ln for ln in lines if ln.strip() != "null"]
        text = "\n".join(filtered).strip()
        text = _PLAN_PREFIX_RE.sub("", text).strip()
        cleaned[key] = text
    return cleaned


def extract_count_from_section(section_text: str) -> int | None:
    """Extract row count `_cnt` from vertical output (supports multi-column `_cnt` + `_chk` checksum output)."""
    if not section_text:
        return None
    m_named = re.search(r"(?:^|\n)\s*(?:null)?_cnt\s+(\d+)\b", section_text)
    if m_named:
        return int(m_named.group(1))
    # Fallback for single-column unnamed/legacy fixtures (ignore lines containing Error/Exception)
    for ln in reversed(section_text.splitlines()):
        s = ln.strip()
        if not s or "Error" in s or "Exception" in s:
            continue
        m_tail = re.search(r"(?:^|\s)(\d+)\s*$", s)
        if m_tail:
            return int(m_tail.group(1))
    return None


def _plan_line_col(ln: str) -> int:
    """Column offset of the tree node connector/text after leading whitespace and vertical bars/colons."""
    return len(ln) - len(ln.lstrip(" :|"))


def _strip_in_memory_relation_blocks(plan_text: str) -> str:
    """Remove nested cached sub-plans beneath `InMemoryRelation` so upstream operators are not attributed downstream."""
    if not plan_text or "InMemoryRelation" not in plan_text:
        return plan_text
    out: list[str] = []
    skip_below_col: int | None = None
    for ln in plan_text.splitlines():
        if not ln.strip():
            if skip_below_col is None:
                out.append(ln)
            continue
        col = _plan_line_col(ln)
        if skip_below_col is not None:
            if col > skip_below_col:
                continue
            skip_below_col = None
        if "InMemoryRelation" in ln:
            skip_below_col = col
            out.append(ln)
            continue
        out.append(ln)
    return "\n".join(out)


def extract_plan_error(raw_text: str) -> str | None:
    """Detect Spark `EXPLAIN` silent planning failures (exit code 0 with error text in plan output)."""
    if not raw_text or _PLAN_ERROR_MARKER not in raw_text:
        return None
    cleaned = _PLAN_PREFIX_RE.sub("", raw_text).strip()
    pos = cleaned.find(_PLAN_ERROR_MARKER)
    tail = cleaned[pos + len(_PLAN_ERROR_MARKER) :].strip()
    lines = [ln.strip() for ln in tail.splitlines() if ln.strip()]
    if not lines:
        return _PLAN_ERROR_MARKER.rstrip(":")
    summary: list[str] = []
    for ln in lines:
        if summary and (ln.startswith("+-") or ln.startswith(":-") or ln.startswith("'Project") or ln.startswith("== ")):
            break
        summary.append(ln)
        if len(summary) >= 4:
            break
    return "\n".join(summary)[:500]


def _normalize_op_name(raw_op: str) -> str:
    text = raw_op.strip()
    if not text:
        return "Unknown"
    first = text.split()[0]
    if first == "Scan":
        return "Scan"
    if first in OP_WEIGHTS or first in RISKY_OPS:
        return first
    known_ops = (
        "CartesianProduct",
        "BroadcastNestedLoopJoin",
        "SortMergeJoin",
        "ShuffledHashJoin",
        "BroadcastHashJoin",
        "BroadcastExchange",
        "Exchange",
        "HashAggregate",
        "ObjectHashAggregate",
        "SortAggregate",
        "WindowGroupLimit",
        "Window",
        "Expand",
        "Generate",
        "Sort",
        "Union",
        "Filter",
        "Project",
        "AdaptiveSparkPlan",
        "LocalTableScan",
        "Range",
        "TakeOrderedAndProject",
        "GlobalLimit",
        "LocalLimit",
        "SubqueryBroadcast",
        "ReusedExchange",
        "AQEShuffleRead",
        "ShuffleQueryStage",
        "BroadcastQueryStage",
    )
    for known in known_ops:
        if first == known:
            return known
    for known in known_ops:
        if text.startswith(known):
            return known
    return first


def parse_explain_formatted(text: str) -> dict[str, Any]:
    """Parse Spark `EXPLAIN FORMATTED` output into a structured tree, detail blocks, and operator stats."""
    raw = _PLAN_PREFIX_RE.sub("", (text or "").strip()).strip()
    if not raw:
        return {
            "raw": "",
            "nodes": [],
            "operatorCounts": {},
            "pushedFilters": [],
            "windowWithoutPartition": False,
            "planError": None,
        }
    plan_err = extract_plan_error(raw)
    if plan_err:
        return {
            "raw": raw,
            "nodes": [],
            "operatorCounts": {},
            "pushedFilters": [],
            "windowWithoutPartition": False,
            "planError": plan_err,
        }

    lines = raw.splitlines()
    tree_lines: list[str] = []
    detail_blocks: dict[str, list[str]] = {}
    in_details = False
    cur_detail_id: str | None = None

    for ln in lines:
        stripped = ln.strip()
        if stripped.startswith("== Physical Plan =="):
            continue
        dm = _DETAIL_HEADER_RE.match(stripped)
        if dm:
            in_details = True
            cur_detail_id = dm.group(1)
            detail_blocks[cur_detail_id] = [dm.group(2)]
            continue
        if in_details:
            if cur_detail_id is not None and stripped:
                detail_blocks[cur_detail_id].append(stripped)
        else:
            if stripped:
                tree_lines.append(ln)

    nodes: list[dict[str, Any]] = []
    op_counts: dict[str, int] = {}
    pushed_filters: list[dict[str, Any]] = []
    window_no_part = False

    def _extract_node_parts(line: str) -> tuple[str, str, str | None] | None:
        m_ln = _TREE_LINE_RE.match(line)
        if not m_ln:
            return None
        pfx, body, nid = m_ln.group(1), m_ln.group(2).strip(), m_ln.group(3)
        if not nid:
            # Handle Spark 4.x labels with trailing parenthesized metadata, e.g.
            # `Scan In-memory table __perf_s_1 (1) (columnarIn=false, columnarOut=true)`.
            m_mid = re.search(r"\s*\((\d+)\)(?:\s*\([^()\n]*\))+\s*$", body)
            if m_mid:
                nid = m_mid.group(1)
                body = body[: m_mid.start()].strip()
        return pfx, body, nid

    # Skip nested `InMemoryRelation` cached upstream sub-plans using Spark's post-order DFS `planId`
    # invariant: every node inside `InMemoryRelation (P_inmem)` whose direct child has `planId = P_child`
    # satisfies `planId <= max(P_inmem, P_child)` (including reused plans and dedented nested AQE blocks),
    # whereas the first outer sibling after `InMemoryRelation` always has `planId > max(P_inmem, P_child)`.
    # Fall back to indentation-based skipping only when synthetic test plans omit numeric `planId`s.
    inmem_max_id: int | None = None
    inmem_fallback_col: int | None = None
    initial_skip_col: int | None = None
    in_flat_initial_plan = False

    for idx, ln in enumerate(tree_lines):
        stripped = ln.strip()
        col = _plan_line_col(ln)

        if inmem_max_id is not None:
            if "== Final Plan ==" in stripped or "== Initial Plan ==" in stripped:
                continue
            parts_peek = _extract_node_parts(ln)
            if not parts_peek:
                continue
            peek_id = int(parts_peek[2]) if parts_peek[2] else None
            if peek_id is None or peek_id <= inmem_max_id:
                continue
            inmem_max_id = None

        if inmem_fallback_col is not None:
            if col > inmem_fallback_col:
                continue
            inmem_fallback_col = None

        if initial_skip_col is not None:
            if col > initial_skip_col:
                continue
            initial_skip_col = None

        if "== Final Plan ==" in stripped:
            in_flat_initial_plan = False
            continue
        if "== Initial Plan ==" in stripped:
            if stripped.startswith(("+-", ":-")):
                initial_skip_col = col
            else:
                in_flat_initial_plan = True
            continue
        if in_flat_initial_plan:
            continue

        parts = _extract_node_parts(ln)
        if not parts:
            continue
        prefix, label_body, num_id = parts
        op_name = _normalize_op_name(label_body)
        if op_name == "InMemoryRelation":
            if num_id:
                p_inmem = int(num_id)
                p_child = p_inmem
                for nxt_ln in tree_lines[idx + 1 :]:
                    nxt_parts = _extract_node_parts(nxt_ln)
                    if nxt_parts and nxt_parts[2]:
                        p_child = int(nxt_parts[2])
                        break
                inmem_max_id = max(p_inmem, p_child)
            else:
                inmem_fallback_col = col
            continue

        depth = max(0, len(prefix) // 3)
        details = detail_blocks.get(num_id, []) if num_id else []
        details_text = "\n".join(details)

        if op_name != "AdaptiveSparkPlan":
            op_counts[op_name] = op_counts.get(op_name, 0) + 1

        risk_info = RISKY_OPS.get(op_name)
        severity = risk_info[0] if risk_info else None
        risk_tag = risk_info[1] if risk_info else None

        if op_name == "Window":
            # In EXPLAIN FORMATTED: `Arguments: [...], [], [...]` — empty 2nd bracket indicates no PARTITION BY.
            arg_line = next((d for d in details if d.startswith("Arguments:")), "")
            if "], [], [" in arg_line or re.search(r"partitionSpec=\[\s*\]", details_text, re.I):
                window_no_part = True
                severity = "high"
                risk_tag = "无分区全局窗口"

        if op_name == "Scan":
            pf_line = next((d for d in details if d.startswith("PushedFilters:")), "")
            tbl_label = label_body.removeprefix("Scan parquet ").removeprefix("Scan In-memory table ").strip()
            pushed_filters.append(
                {
                    "table": tbl_label,
                    "pushedFilters": pf_line.removeprefix("PushedFilters:").strip() if pf_line else "",
                }
            )

        nodes.append(
            {
                "index": idx,
                "planId": int(num_id) if num_id else None,
                "depth": depth,
                "op": op_name,
                "label": label_body,
                "severity": severity,
                "riskTag": risk_tag,
                "details": details,
            }
        )

    return {
        "raw": raw,
        "nodes": nodes,
        "operatorCounts": op_counts,
        "pushedFilters": pushed_filters,
        "windowWithoutPartition": window_no_part,
        "planError": None,
    }


def parse_explain_extended(text: str) -> dict[str, str]:
    """Split Spark `EXPLAIN EXTENDED` into parsed / analyzed / optimized / physical sections."""
    raw = (text or "").strip()
    sections = {"parsed": "", "analyzed": "", "optimized": "", "physical": ""}
    if not raw:
        return sections
    markers = [
        ("parsed", "== Parsed Logical Plan =="),
        ("analyzed", "== Analyzed Logical Plan =="),
        ("optimized", "== Optimized Logical Plan =="),
        ("physical", "== Physical Plan =="),
    ]
    positions: list[tuple[int, str, int]] = []
    for key, header in markers:
        pos = raw.find(header)
        if pos >= 0:
            positions.append((pos, key, len(header)))
    positions.sort()
    for i, (pos, key, hlen) in enumerate(positions):
        end = positions[i + 1][0] if i + 1 < len(positions) else len(raw)
        sec_txt = raw[pos + hlen : end].strip()
        if key in ("analyzed", "optimized", "physical"):
            sec_txt = _strip_in_memory_relation_blocks(sec_txt)
        sections[key] = sec_txt
    if not any(sections.values()):
        sections["physical"] = _strip_in_memory_relation_blocks(raw)
    return sections


def estimate_step_cost(
    parsed_plan: dict[str, Any],
    node_type: str,
    volume_info: dict[str, Any] | None = None,
) -> tuple[float, list[str]]:
    """Compute a deterministic static complexity weight & heavy operator tags for one step's isolated plan.

    When `volume_info` (real Guandata row/byte propagation) is provided, scales the raw operator cost by
    the step's data volume multiplier so 80M-row fact operations dominate 1K-row dimension operations.
    """
    op_counts: dict[str, int] = parsed_plan.get("operatorCounts") or {}
    score = 0.0
    heavy_ops: list[str] = []

    for op, cnt in op_counts.items():
        w = OP_WEIGHTS.get(op, 1.5)
        if op == "Window" and parsed_plan.get("windowWithoutPartition"):
            w = 70.0
        score += w * cnt
        if op in RISKY_OPS:
            label = f"{op} ×{cnt}" if cnt > 1 else op
            heavy_ops.append(label)

    if score <= 0.0:
        fallback = {
            "JOIN_DATA": 25.0,
            "GROUP_BY": 18.0,
            "REMOVE_DUPLICATES": 24.0,
            "SQL_SCRIPT": 15.0,
            "APPEND_ROWS": 10.0,
            "COLLAPSE_COLUMNS": 12.0,
            "UNCOLLAPSE_COLUMNS": 18.0,
            "CALCULATOR": 6.0,
            "FILTER_ROWS": 4.0,
            "SELECT_COLUMNS": 2.0,
            "OUTPUT_DATASET": 4.0,
        }.get(node_type, 3.0)
        score = fallback

    if volume_info:
        work_rows = volume_info.get("workRows")
        if work_rows is None:
            work_rows = volume_info.get("estimatedRows")
        col_cnt = volume_info.get("columnCount")
        mult = volume_cost_multiplier(work_rows, col_cnt)
        # Boost multi-large-table joins even if Spark plan was absent (quick audit mode)
        if volume_info.get("hasLargeJoin") and not op_counts:
            score += 48.0 * max(1, int(volume_info.get("largeSourceCount") or 2) - 1)
        score *= mult

    return round(score, 2), heavy_ops


def _has_implicit_cast_in_join_or_filter(analyzed_plan: str) -> list[str]:
    """Detect implicit `cast(...)` inside Join or Filter conditions in Spark's Analyzed Logical Plan."""
    hits: list[str] = []
    if not analyzed_plan:
        return hits
    for ln in analyzed_plan.splitlines():
        stripped = ln.strip()
        if any(tok in stripped for tok in ("Join ", "Filter ")) and "cast(" in stripped.lower():
            # Ignore benign literal casts like `cast(0 as double)` when checking join/filter column casts.
            if re.search(r"cast\(\s*[A-Za-z_\u4e00-\u9fff`][^,()]*#\d+", stripped, re.I):
                hits.append(stripped[:220])
    return hits[:3]


def _has_order_by_without_limit(sql_text: str) -> bool:
    if not sql_text:
        return False
    # Strip single-line comments before matching.
    cleaned = re.sub(r"--[^\n]*", "", sql_text)
    if not re.search(r"\bORDER\s+BY\b", cleaned, re.I):
        return False
    # Check if there's a LIMIT after the last ORDER BY (excluding window OVER (... ORDER BY ...)).
    without_over = re.sub(r"\bOVER\s*\([^)]*\)", "", cleaned, flags=re.I | re.S)
    matches = list(re.finditer(r"\bORDER\s+BY\b", without_over, re.I))
    if not matches:
        return False
    tail = without_over[matches[-1].end() :]
    return not bool(re.search(r"\bLIMIT\b", tail, re.I))


def _has_func_wrapped_filter(sql_text: str, optimized_plan: str) -> str | None:
    """Fallback check against Spark Optimized Plan when AST analysis was not provided.

    Never runs cross-CTE greedy WHERE regexes (which false-positive on outer SELECT functions),
    and ignores post-aggregation arithmetic ratio filters.
    """
    if optimized_plan:
        for ln in optimized_plan.splitlines():
            s = ln.strip()
            if "Filter " not in s or not _FUNC_ON_COL_FILTER_RE.search(s):
                continue
            if "/" in s or "*" in s:
                continue
            if re.search(r"#\d+", s):
                return s[:200]
    return None


def _has_select_star(sql_text: str) -> bool:
    if not sql_text:
        return False
    cleaned = re.sub(r"--[^\n]*", "", sql_text)
    return bool(re.search(r"\bSELECT\s+(?:DISTINCT\s+)?(?:[A-Za-z0-9_`]+\.)?\*", cleaned, re.I))


def _normalize_spark_table_key(raw: str | None) -> str:
    text = str(raw or "").strip().replace("`", "").lower()
    if text.startswith("spark_catalog."):
        text = text[len("spark_catalog.") :]
    return text


def _split_top_level_commas(text: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    for ch in text:
        if ch in "([":
            depth += 1
            buf.append(ch)
        elif ch in ")]":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            item = "".join(buf).strip()
            if item:
                parts.append(item)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _is_non_effective_pushed_atom(atom: str) -> bool:
    s = (atom or "").strip()
    if not s:
        return True
    if re.fullmatch(r"isnotnull\s*\(.*\)", s, re.I | re.S):
        return True
    m = re.fullmatch(r"(?:and|or)\s*\((.*)\)", s, re.I | re.S)
    if m:
        inner_parts = _split_top_level_commas(m.group(1))
        return bool(inner_parts) and all(_is_non_effective_pushed_atom(p) for p in inner_parts)
    return False


def _has_effective_pushed_filter(pf_str: str | None) -> bool:
    """Return True iff Spark `PushedFilters` contains at least one non-IsNotNull business predicate."""
    raw = str(pf_str or "").strip()
    if not raw or raw == "[]":
        return False
    if raw.startswith("[") and raw.endswith("]"):
        raw = raw[1:-1].strip()
    if not raw:
        return False
    items = _split_top_level_commas(raw)
    if not items:
        return False
    return any(not _is_non_effective_pushed_atom(it) for it in items)


_BASE_PENALTY: dict[str, float] = {"high": 20.0, "medium": 8.0, "info": 2.0}
_CODE_CAP: dict[str, float] = {"high": 36.0, "medium": 18.0, "info": 6.0}
_TRACKED_DIFF_OPS = (
    "CartesianProduct",
    "BroadcastNestedLoopJoin",
    "SortMergeJoin",
    "ShuffledHashJoin",
    "BroadcastHashJoin",
    "Exchange",
    "Window",
    "Expand",
    "Scan",
)


def _compute_online_subscore(online_stats: dict[str, Any] | None) -> int | None:
    if not isinstance(online_stats, dict) or not online_stats.get("available"):
        return None
    runs = online_stats.get("runs") or []
    if not runs and not online_stats.get("runCount"):
        return None
    score = 100.0
    eff_exec = online_stats.get("p90ExecSec")
    if eff_exec is None:
        eff_exec = online_stats.get("avgExecSec")
    if eff_exec is None:
        eff_exec = online_stats.get("avgDurationSec")
    if isinstance(eff_exec, (int, float)):
        if eff_exec >= 3600:
            score -= 42
        elif eff_exec >= 1800:
            score -= 30
        elif eff_exec >= 600:
            score -= 18
        elif eff_exec >= 180:
            score -= 8
    vol = online_stats.get("volatilityRatio")
    if isinstance(vol, (int, float)) and isinstance(eff_exec, (int, float)) and eff_exec >= 300 and vol >= 2.5:
        score -= 6
    avg_par = online_stats.get("avgParallelism")
    if isinstance(avg_par, (int, float)) and isinstance(eff_exec, (int, float)) and eff_exec >= 300:
        if avg_par <= 2.5:
            score -= 22
        elif avg_par <= 4.0:
            score -= 12
    fail_rate = float(online_stats.get("unstableRate") or 0.0)
    if fail_rate >= 0.30:
        score -= 30
    elif fail_rate >= 0.10:
        score -= 15
    q_ratio = float(online_stats.get("avgQueueRatio") or 0.0)
    avg_q = float(online_stats.get("avgQueueSec") or 0.0)
    if q_ratio >= 0.35 and avg_q >= 180:
        score -= 10
    rpd = float(online_stats.get("runsPerDay") or 0.0)
    tot_exec = float(online_stats.get("totalExecSec") or 0.0)
    if rpd >= 4.0 and tot_exec >= 900:
        score -= 12 if rpd >= 8.0 else 8
    return max(0, min(100, int(round(score))))


def diagnose_etl_v2(
    *,
    mode: str,
    steps: list[dict[str, Any]],
    chain_plan: dict[str, Any],
    etl_summary: dict[str, Any],
    input_sources: list[dict[str, Any]],
    volumes: dict[str, dict[str, Any]] | None = None,
    ast_by_step: dict[str, dict[str, Any]] | None = None,
    online_stats: dict[str, Any] | None = None,
    probe_results: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Scale-weighted, fragment-aware, 4-dimensional performance diagnostic & scoring engine (v2)."""
    diags: list[dict[str, Any]] = []
    diag_index: dict[tuple[str, str], int] = {}
    vols = volumes or {}
    ast_map = ast_by_step or {}

    input_rows_by_id = {
        s["datasetId"]: s.get("guanRowCount") or s.get("localRowCount") or 0
        for s in input_sources
        if s.get("datasetId")
    }
    any_sampled = any(s.get("sourceType") == "sample" for s in input_sources)
    steps_by_id = {s["id"]: s for s in steps}

    def step_scale(step_id: str | None) -> tuple[float, str]:
        if step_id and step_id in vols:
            v = vols[step_id]
            return float(v.get("scaleWeight") or 1.0), str(v.get("scaleLabel") or "")
        if not vols:
            return 1.0, ""
        max_w = max((float(v.get("scaleWeight") or 1.0) for v in vols.values()), default=1.0)
        max_r = max((int(v.get("upstreamMaxRows") or 0) for v in vols.values()), default=0)
        return max_w, format_rows_cn(max_r) if max_r > 0 else ""

    def add(
        severity: str,
        code: str,
        title: str,
        step_id: str | None,
        step_name: str,
        plain: str,
        suggestion: str,
        evidence: str = "",
        *,
        category: str = "plan",
        fragment: dict[str, Any] | None = None,
        scale_override: float | None = None,
        scale_label_override: str | None = None,
    ):
        key = (code, step_id or "__global__")
        sw, slbl = step_scale(step_id)
        if scale_override is not None:
            sw = scale_override
        if scale_label_override is not None:
            slbl = scale_label_override
        impact = round(_BASE_PENALTY.get(severity, 2.0) * sw, 1)

        if key in diag_index:
            # Merge richer evidence/fragment or upgrade severity without duplicate penalties
            existing = diags[diag_index[key]]
            sev_order = {"high": 0, "medium": 1, "info": 2}
            if sev_order.get(severity, 2) < sev_order.get(existing["severity"], 2):
                existing["severity"] = severity
                existing["title"] = title
                existing["impactScore"] = max(existing["impactScore"], impact)
            if fragment and not existing.get("fragment"):
                existing["fragment"] = fragment
            if evidence and evidence not in (existing.get("evidence") or ""):
                existing["evidence"] = f"{existing['evidence']}；{evidence}" if existing.get("evidence") else evidence
            return

        diag_index[key] = len(diags)
        diags.append(
            {
                "severity": severity,
                "code": code,
                "category": category,
                "title": title,
                "stepId": step_id,
                "stepName": step_name,
                "plainExplanation": plain,
                "suggestion": suggestion,
                "evidence": evidence,
                "fragment": fragment,
                "impactScore": impact,
                "dataScale": slbl,
            }
        )

    # 1. Per-step AST, static plan & runtime checks
    for st in steps:
        if st.get("type") == "INPUT_DATASET":
            continue
        sid = st["id"]
        sname = f"第 {st['seq']} 步 · {st['name']}"
        plan = st.get("plan") or {}
        ops = plan.get("operatorCounts") or {}
        ext = st.get("extendedPlan") or {}
        sql_text = st.get("sql") or st.get("stepSql") or ""
        v_info = vols.get(sid) or {}
        ast_res = ast_map.get(sid)

        step_error = st.get("error") or plan.get("planError")
        if step_error:
            add(
                "high",
                "STEP_EXECUTION_FAILED",
                "步骤解析/执行失败（分析结果不完整）",
                sid,
                sname,
                "该步骤在本机 Spark 解析或执行阶段报错，无法产出完整物理执行计划，且其下游依赖节点也可能连带解析失败。",
                "展开该步骤查看 Spark 报错详情与编译后 SQL；常见原因为上游字段变更、方言函数差异或上游步骤失败连带缺表。",
                evidence=str(step_error)[:240],
                category="plan",
                scale_override=1.0,
            )
            continue

        # 1a. Merge pinpoint AST findings (carrying line numbers & SQL snippets)
        if ast_res and ast_res.get("parsed"):
            for af in ast_res.get("findings") or []:
                code = af["code"]
                if code == "NON_EQUI_OR_CARTESIAN_JOIN":
                    code = "NESTED_LOOP_OR_CARTESIAN"
                elif code == "FUNC_WRAPPED_SCAN_FILTER":
                    code = "FUNC_WRAPPED_FILTER"
                add(
                    af["severity"],
                    code,
                    af["title"],
                    sid,
                    sname,
                    af["plainExplanation"],
                    af["suggestion"],
                    evidence=af.get("evidence") or "",
                    category=af.get("category") or "plan",
                    fragment=af.get("fragment"),
                )

        # 1b. Spark Physical Plan rules
        # Rule 1: CartesianProduct / BroadcastNestedLoopJoin
        if ops.get("CartesianProduct", 0) > 0 or ops.get("BroadcastNestedLoopJoin", 0) > 0:
            op_hit = "CartesianProduct" if ops.get("CartesianProduct") else "BroadcastNestedLoopJoin"
            add(
                "high",
                "NESTED_LOOP_OR_CARTESIAN",
                f"存在高危关联算子（{op_hit}）",
                sid,
                sname,
                "这一步的关联没有走等值哈希连接，Spark 只能把左右两表两两嵌套比对（类似双重循环），数据量稍大耗时就会指数级飙升。",
                "检查 JOIN 的 ON 条件是否漏写等值键、是否使用了 OR / 不等号（>、<、LIKE、!=、BETWEEN）关联；尽量改写为等值 JOIN，或在关联前先过滤缩小双表规模。",
                evidence=f"物理计划检出 {op_hit} ×{ops.get(op_hit, 1)}",
                category="plan",
            )

        # Rule 2: Implicit CAST in Join / Filter
        cast_hits = _has_implicit_cast_in_join_or_filter(ext.get("analyzed") or "")
        if cast_hits:
            work_r = int(v_info.get("workRows") or v_info.get("upstreamMaxRows") or 0)
            sev_cast = "medium" if (not vols or work_r >= 50_000) else "info"
            add(
                sev_cast,
                "IMPLICIT_TYPE_CAST",
                "关联键或过滤条件存在隐式类型转换",
                sid,
                sname,
                "左右表的关联字段类型不一致（如文本 STRING 关联整数 BIGINT），Spark 必须对每一行做类型转换，不仅拖慢 CPU，还可能让过滤条件无法下推甚至引起数值精度串行。",
                "在上游或当前步骤中统一两边字段的数据类型（建议统一为 STRING 或同精度整数），避免混用类型做 JOIN / WHERE。",
                evidence=cast_hits[0],
                category="shuffle",
            )

        # Rule 3: Window without PARTITION BY
        if plan.get("windowWithoutPartition"):
            add(
                "high",
                "GLOBAL_WINDOW_NO_PARTITION",
                "窗口函数缺少 PARTITION BY（全局单分区排序）",
                sid,
                sname,
                "检测到 OVER(...) 窗口函数没有写 PARTITION BY，Spark 会被迫把全表数据拉到同一个 Task 里做全局排序，极易卡死在 99% 甚至内存溢出（OOM）。",
                "确认业务是否真的需要全表排序；如果按业务维度（如门店/品号/日期）分组计算，务必补上 PARTITION BY。",
                evidence="Window 算子 partitionSpec 为空",
                category="skew",
            )

        # Rule 4: Expand (multi COUNT DISTINCT / GROUPING SETS)
        if ops.get("Expand", 0) > 0:
            add(
                "medium",
                "EXPAND_DATA_BLOAT",
                "多重去重聚合触发 Expand 数据膨胀",
                sid,
                sname,
                "同一查询里写了多个不同的 COUNT(DISTINCT ...) 或 GROUPING SETS，Spark 会先用 Expand 算子把每行数据复制成多份再做 Shuffle，内存和网络开销成倍增加。",
                "若去重指标多且数据量大，可拆分为先按去重键 GROUP BY 去重后再聚合，或拆成多个轻量子汇总再关联。",
                evidence=f"物理计划检出 Expand ×{ops.get('Expand')}",
                category="shuffle",
            )

        # Rule 5: Heavy Shuffle / SortMergeJoin (volume-aware!)
        ex_cnt = ops.get("Exchange", 0)
        smj_cnt = ops.get("SortMergeJoin", 0)
        work_r = int(v_info.get("workRows") or v_info.get("upstreamMaxRows") or 0)
        if smj_cnt > 0 or (ex_cnt >= 3 and (not vols or work_r >= 50_000)):
            sev_shuf = "high" if (smj_cnt >= 3 and work_r >= 10_000_000) else "medium"
            add(
                sev_shuf,
                "HEAVY_SHUFFLE",
                f"大表 SortMergeJoin ×{smj_cnt} + 网络 Shuffle ×{ex_cnt}" if smj_cnt > 0 else f"触发多次网络 Shuffle（Exchange ×{ex_cnt}）",
                sid,
                sname,
                "Shuffle 是 Spark 最耗时的操作之一，需要把数据落盘、跨节点网络传输并重新排序。本步骤在真实表规模下产生了较重的 Shuffle 链路。",
                "尽量把 WHERE 过滤条件、列裁剪和单表预聚合前移到 JOIN / GROUP BY 之前；对确认较小的维表避免前置复杂运算以便走 BroadcastHashJoin。",
                evidence=f"Exchange={ex_cnt}, SortMergeJoin={smj_cnt}" + (f", 估算处理规模={format_rows_cn(work_r)}" if work_r else ""),
                category="shuffle",
            )

        # Rule 6: Intermediate ORDER BY without LIMIT (fallback when AST didn't parse)
        if not (ast_res and ast_res.get("parsed")):
            if st.get("type") != "OUTPUT_DATASET" and _has_order_by_without_limit(sql_text):
                add(
                    "medium",
                    "INTERMEDIATE_ORDER_BY",
                    "中间步骤存在无 LIMIT 的全局 ORDER BY",
                    sid,
                    sname,
                    "中间节点写 ORDER BY 会强制触发全局排序 Shuffle，但后续节点再做 JOIN 或 GROUP BY 时顺序会被完全打乱，属于白白浪费计算资源。",
                    "如果只是取 Top N，请补上 LIMIT；否则直接删掉中间步骤的 ORDER BY，仅在最终展示看板或最末输出按需排序。",
                    evidence="SQL 检测到无 LIMIT 的 ORDER BY",
                    category="plan",
                )

        # Rule 7: Multi-branch reuse (volume-aware!)
        if st.get("isBranch"):
            c_cnt = len(st.get("consumerIds") or [])
            est_r = int(v_info.get("estimatedRows") or v_info.get("upstreamMaxRows") or 0)
            sev_br = "high" if (c_cnt >= 3 and est_r >= 5_000_000) else ("medium" if (c_cnt >= 2 and est_r >= 500_000) else "info")
            scale_txt = f"（估算约 {format_rows_cn(est_r)}）" if est_r > 0 else ""
            add(
                sev_br,
                "MULTI_BRANCH_REUSE",
                f"中间节点被 {c_cnt} 个下游分支复用{scale_txt}",
                sid,
                sname,
                f"该节点同时连向 {c_cnt} 个下游节点{scale_txt}。如果观远未对该节点命中「中间结果缓存」，整段上游扫描与关联会被重复计算 {c_cnt} 次。",
                "对上游高开销的多分支节点，建议在观远拆出独立中间数据集物化落表，或确认开启中间缓存避免重复计算。",
                evidence=f"下游分支数 = {c_cnt}" + (f"，估算规模 = {format_rows_cn(est_r)}" if est_r else ""),
                category="plan",
            )

        # Rule 8: Function wrapped filter column (fallback only when AST wasn't available)
        if not (ast_res and ast_res.get("parsed")):
            fn_filter = _has_func_wrapped_filter(sql_text, ext.get("optimized") or "")
            if fn_filter:
                add(
                    "medium",
                    "FUNC_WRAPPED_FILTER",
                    "过滤条件对字段包裹了函数，可能影响下推与索引裁剪",
                    sid,
                    sname,
                    "在 WHERE 条件中直接对日期/编码字段套函数（如 substr、date_format、coalesce、cast），会导致 Spark 无法把过滤下推到 Parquet 文件读取层，必须先把整表读进内存再逐行过滤。",
                    "尽量把函数改写到等号右侧常量上（例如把 date_format(dt,'yyyy-MM')='2026-11' 改为 dt >= '2026-11-01' AND dt < '2026-12-01'）。",
                    evidence=fn_filter,
                    category="shuffle",
                )

        # Rule 9: Wide column passthrough (for visual nodes or fallback when AST didn't parse)
        col_cnt = int(st.get("columnCount") or 0)
        if not (ast_res and ast_res.get("parsed")):
            if _has_select_star(sql_text) or (st.get("type") in ("JOIN_DATA", "GROUP_BY", "APPEND_ROWS") and col_cnt >= 60):
                add(
                    "info",
                    "WIDE_COLUMN_PASSTHROUGH",
                    f"宽表字段透传（{col_cnt} 列）或存在 SELECT *" if col_cnt >= 60 else "SQL 节点包含 SELECT *",
                    sid,
                    sname,
                    "让大量用不到的宽表字段穿过 JOIN、GROUP BY 或 UNION，会显著增大 Shuffle 序列化与网络传输体积。",
                    "只显式 SELECT 下游真正需要的字段，在进入关联/聚合前尽早用「列编辑」或显式字段列表裁剪冗余列。",
                    evidence=f"输出列数={col_cnt}" + ("，含 SELECT *" if _has_select_star(sql_text) else ""),
                    category="shuffle",
                )
        elif st.get("type") in ("JOIN_DATA", "GROUP_BY", "APPEND_ROWS") and col_cnt >= 60:
            add(
                "medium" if work_r >= 5_000_000 else "info",
                "WIDE_COLUMN_PASSTHROUGH",
                f"宽表字段透传（{col_cnt} 列）进入 {st.get('typeLabel') or st.get('type')}",
                sid,
                sname,
                "让大量用不到的宽表字段穿过关联/聚合/合并算子，会显著增大 Shuffle 序列化与网络传输体积。",
                "在进入关联或聚合前尽早用「列编辑」裁剪冗余列。",
                evidence=f"输出列数={col_cnt}",
                category="shuffle",
            )

        # Rule 10: Transitive large-table join awareness (tracks through intermediate SQL/Filter nodes!)
        if st.get("type") in ("JOIN_DATA", "SQL_SCRIPT") and len(st.get("sources") or []) >= 2:
            large_inputs: list[str] = []
            max_join_rows = 0
            for src in st.get("sources") or []:
                src_v = vols.get(src["id"])
                if src_v:
                    sr = int(src_v.get("estimatedRows") or 0)
                    up_max = int(src_v.get("upstreamMaxRows") or 0)
                    eff = max(sr, up_max if sr == 0 else sr)
                    if eff >= LARGE_TABLE_ROWS:
                        origin_name = (src_v.get("upstreamSources") or [{}])[0].get("name") or src["name"]
                        label = f"{src['name']}({format_rows_cn(eff)})" if origin_name == src["name"] else f"{src['name']}[源:{origin_name}]({format_rows_cn(eff)})"
                        large_inputs.append(label)
                        max_join_rows = max(max_join_rows, eff)
                else:
                    src_node = steps_by_id.get(src["id"])
                    if src_node and src_node.get("inputDsId"):
                        rc = input_rows_by_id.get(src_node["inputDsId"], 0)
                        if rc >= LARGE_TABLE_ROWS:
                            large_inputs.append(f"{src_node['name']}({rc:,}行)")
                            max_join_rows = max(max_join_rows, rc)
            if len(large_inputs) >= 2:
                sev_lj = "high" if (len(large_inputs) >= 3 and max_join_rows >= 20_000_000) else "medium"
                add(
                    sev_lj,
                    "LARGE_TABLES_JOIN",
                    f"多张大规模表参与关联（{len(large_inputs)} 路大表）",
                    sid,
                    sname,
                    f"该步骤关联了 {len(large_inputs)} 路大规模数据流（{' × '.join(large_inputs[:4])}），线上无法走小表广播，必然触发大流量 SortMergeJoin Shuffle。",
                    "务必确认各路大表在关联前已完成日期/状态裁剪和冗余列过滤，且关联右表已按 Join Key 去重、无 NULL/空串热点。",
                    evidence=" × ".join(large_inputs[:4]),
                    category="shuffle",
                )

        # Rule 11: DAG-level Late Filter After Join (FILTER_ROWS downstream of multi-source JOIN/SQL)
        if st.get("type") == "FILTER_ROWS" and len(st.get("sources") or []) == 1:
            up_node = steps_by_id.get(st["sources"][0]["id"])
            if up_node and up_node.get("type") in ("JOIN_DATA", "SQL_SCRIPT") and len(up_node.get("sources") or []) >= 2:
                up_r = int((vols.get(up_node["id"]) or {}).get("upstreamMaxRows") or 0)
                if up_r >= 500_000:
                    add(
                        "medium",
                        "LATE_FILTER_AFTER_JOIN",
                        "过滤节点置于大表关联下游（建议过滤前移）",
                        sid,
                        sname,
                        f"上游「{up_node.get('name')}」涉及 {format_rows_cn(up_r)} 数据关联后再做行筛选，若过滤条件仅依赖单侧源表字段，前移到关联前可大幅缩减 Shuffle 数据量。",
                        "检查本筛选条件涉及的字段是否源自单一上游表，如是请将筛选节点移至关联之前。",
                        evidence=f"上游多源节点：{up_node.get('name')}（{format_rows_cn(up_r)}）",
                        category="shuffle",
                    )

        # ---- Runtime diagnostics (profile mode only) ----
        if mode == "profile":
            in_rows = st.get("inputRows")
            out_rows = st.get("outputRows")
            ratio = st.get("rowRatio")
            if ratio is not None and ratio >= 2.0 and (out_rows or 0) >= 500:
                add(
                    "high" if ratio >= 5.0 else "medium",
                    "ROW_EXPANSION_FANOUT",
                    f"输出行数异常膨胀 {ratio:.1f} 倍",
                    sid,
                    sname,
                    f"本步骤输入 {int(in_rows or 0):,} 行，输出暴涨到 {int(out_rows or 0):,} 行（放大 {ratio:.1f}x）。数仓里绝大多数慢 ETL 都是这一步 JOIN 关联键不唯一导致多对多发散。",
                    "立刻核查关联右表在 JOIN Key 上是否存在重复记录（可用「线上数据探针」或「数据监控-主键唯一性」核实），先去重/聚合再关联。",
                    evidence=f"inputRows={in_rows}, outputRows={out_rows}, ratio={ratio:.2f}x",
                    category="skew",
                )

            skew = float(st.get("maxSkewRatio") or 1.0)
            max_task_ms = int(st.get("maxTaskDurationMs") or 0)
            if skew >= 3.0 and max_task_ms >= 300:
                add(
                    "high" if skew >= 8.0 else "medium",
                    "DATA_SKEW_DETECTED",
                    f"检测到数据倾斜（最慢 Task 为中位数的 {skew:.1f} 倍）",
                    sid,
                    sname,
                    f"本步骤最慢单个 Task 耗时 {max_task_ms}ms，是中位数 Task 的 {skew:.1f} 倍，说明某些 Key 的数据量远大于其他 Key，导致整体进度被少数长尾 Task 拖住。",
                    "检查关联键/分组键中是否存在大量 NULL、空字符串或默认值（如 '0'、'未知'），可先过滤或对空值加随机后缀打散后再关联。",
                    evidence=f"Task max/median={skew:.2f}x, maxTask={max_task_ms}ms",
                    category="skew",
                )

            disk_spill = int(st.get("diskBytesSpilled") or 0)
            mem_spill = int(st.get("memoryBytesSpilled") or 0)
            if disk_spill > 0 or mem_spill > 50 * 1024 * 1024:
                add(
                    "high" if disk_spill > 0 else "medium",
                    "MEMORY_DISK_SPILL",
                    "发生内存溢写到磁盘（Spill）" if disk_spill > 0 else "发生较大内存溢写",
                    sid,
                    sname,
                    "Spark 执行内存不足以装下本步骤的排序/哈希表，被迫把中间数据溢写到磁盘，性能会断崖式下降。",
                    "排查是否伴随数据倾斜或行数膨胀；裁剪非必要字段并提前过滤数据量，减少单 Task 内存压力。",
                    evidence=f"memorySpilled={mem_spill}B, diskSpilled={disk_spill}B",
                    category="shuffle",
                )

            if any_sampled and st.get("type") in ("JOIN_DATA", "SQL_SCRIPT") and (in_rows or 0) > 0 and out_rows == 0:
                add(
                    "info",
                    "SAMPLE_JOIN_ZERO_ROWS",
                    "抽样样本关联输出 0 行",
                    sid,
                    sname,
                    "本步骤输入样本有数据，但执行后输出 0 行。通常是因为两张大表分别按无序 LIMIT 抽样，导致关联键没有交集。",
                    "建议在上方「输入表准备」中为关联的大表配置相同的业务日期范围（WHERE 条件）重新抽样，或直接使用「线上数据探针」核查真实键分布。",
                    evidence=f"inputRows={in_rows}, outputRows=0（样本模式）",
                    category="skew",
                )

    # 1c. Rule 12: Large-table full scan without effective Parquet pushdown filter
    input_filter_map = inspect_input_pushable_filters(etl_summary, steps, vols)
    input_nodes = [s for s in steps if s.get("type") == "INPUT_DATASET"]
    if not input_nodes:
        input_nodes = [n for n in (etl_summary.get("nodes") or []) if n.get("type") == "INPUT_DATASET"]

    # Gather Spark Scan PushedFilters across primary chain plan and any multi-output plans
    chain_scan_entries: list[dict[str, str]] = []
    chain_fmt_pfs = (chain_plan.get("formatted") or {}).get("pushedFilters") or []
    if isinstance(chain_fmt_pfs, list):
        chain_scan_entries.extend(x for x in chain_fmt_pfs if isinstance(x, dict))
    for out_item in chain_plan.get("outputs") or []:
        if not isinstance(out_item, dict):
            continue
        for pf_item in out_item.get("pushedFilters") or []:
            if isinstance(pf_item, dict) and pf_item not in chain_scan_entries:
                chain_scan_entries.append(pf_item)

    # Precompute bare table suffix uniqueness across input nodes for safe fallback matching
    input_norm_keys: dict[str, str] = {}
    bare_counts: dict[str, int] = {}
    for in_n in input_nodes:
        nk = _normalize_spark_table_key(in_n.get("sparkTable"))
        if nk:
            input_norm_keys[in_n["id"]] = nk
            bare = nk.rsplit(".", 1)[-1]
            bare_counts[bare] = bare_counts.get(bare, 0) + 1

    def _match_scans_for_key(entries: list[dict[str, str]], norm_key: str) -> list[dict[str, str]]:
        if not norm_key or not entries:
            return []
        exact = [e for e in entries if _normalize_spark_table_key(e.get("table")) == norm_key]
        if exact:
            return exact
        bare = norm_key.rsplit(".", 1)[-1]
        if bare and bare_counts.get(bare, 0) == 1:
            return [e for e in entries if _normalize_spark_table_key(e.get("table")).rsplit(".", 1)[-1] == bare]
        return []

    full_scan_by_target: dict[str | None, list[dict[str, Any]]] = {}
    sev_order_map = {"high": 0, "medium": 1, "info": 2}
    _HEAVY_PLAN_OPS = {
        "SortMergeJoin",
        "ShuffledHashJoin",
        "BroadcastHashJoin",
        "BroadcastNestedLoopJoin",
        "CartesianProduct",
        "Window",
    }

    for in_n in input_nodes:
        nid = in_n["id"]
        ds_id = in_n.get("inputDsId") or ""
        rows = int(input_rows_by_id.get(ds_id) or (vols.get(nid) or {}).get("estimatedRows") or 0)
        if rows < LARGE_FULL_SCAN_ROWS:
            continue

        ast_info = input_filter_map.get(nid) or {}
        target_step_id = ast_info.get("firstConsumerStepId")
        target_step = steps_by_id.get(target_step_id) if target_step_id else None
        norm_key = input_norm_keys.get(nid, "")

        matched_scans = _match_scans_for_key(chain_scan_entries, norm_key)
        scan_source = "chain"
        if not matched_scans and target_step is not None:
            step_pfs = ((target_step.get("plan") or {}).get("pushedFilters") or [])
            matched_scans = _match_scans_for_key(step_pfs, norm_key)
            scan_source = "step"

        if matched_scans:
            unfiltered = [sc for sc in matched_scans if not _has_effective_pushed_filter(sc.get("pushedFilters"))]
            if not unfiltered:
                continue
            pf_raw = str(unfiltered[0].get("pushedFilters") or "[]").strip() or "[]"
            blocked_by_func = bool(ast_info.get("blockedByFunc") or ast_info.get("hasWhere"))
            ev_detail = f"PushedFilters={pf_raw}" + ("（WHERE 未下推）" if blocked_by_func else "")
        else:
            if ast_info.get("hasPushableFilter"):
                continue
            blocked_by_func = bool(ast_info.get("blockedByFunc"))
            scan_source = "ast"
            ev_detail = "WHERE 套用函数无法下推至 Parquet" if blocked_by_func else "未检出有效过滤条件"

        is_huge = rows >= HUGE_FULL_SCAN_ROWS
        t_vol = vols.get(target_step_id) if target_step_id else None
        t_ops = ((target_step.get("plan") or {}).get("operatorCounts") or {}) if target_step else {}
        is_large_join = bool(
            ast_info.get("isLargeJoin")
            or (t_vol and (t_vol.get("hasLargeJoin") or int(t_vol.get("largeSourceCount") or 0) >= 2))
        )
        enters_heavy = bool(
            ast_info.get("entersHeavyOp")
            or is_large_join
            or any(t_ops.get(op, 0) > 0 for op in _HEAVY_PLAN_OPS)
            or (target_step and int(target_step.get("columnCount") or 0) >= 50)
        )

        if is_huge and is_large_join:
            sev = "high"
        elif is_huge or enters_heavy:
            sev = "medium"
        else:
            sev = "info"

        ds_name = (
            next((s.get("datasetName") for s in input_sources if s.get("datasetId") == ds_id and s.get("datasetName")), None)
            or in_n.get("name")
            or ds_id
            or nid
        )
        full_scan_by_target.setdefault(target_step_id, []).append(
            {
                "dsId": ds_id,
                "datasetName": ds_name,
                "rows": rows,
                "severity": sev,
                "blockedByFunc": blocked_by_func,
                "isLargeJoin": is_large_join,
                "entersHeavy": enters_heavy,
                "scanSource": scan_source,
                "evidenceDetail": ev_detail,
                "fragment": ast_info.get("fragment"),
            }
        )

    for target_step_id, items in full_scan_by_target.items():
        # Deduplicate repeated input nodes of the same dataset hitting the same consumer step
        dedup_by_ds: dict[str, dict[str, Any]] = {}
        for it in items:
            dk = it["dsId"] or it["datasetName"]
            prev_it = dedup_by_ds.get(dk)
            if prev_it is None or sev_order_map[it["severity"]] < sev_order_map[prev_it["severity"]]:
                dedup_by_ds[dk] = it
        hits = sorted(dedup_by_ds.values(), key=lambda x: (sev_order_map[x["severity"]], -x["rows"]))

        top_sev = hits[0]["severity"]
        max_rows = max(h["rows"] for h in hits)
        any_blocked = any(h["blockedByFunc"] for h in hits)
        any_large_join = any(h["isLargeJoin"] for h in hits)
        any_heavy = any(h["entersHeavy"] for h in hits)
        frag = next((h["fragment"] for h in hits if h.get("fragment")), None)

        tbl_labels = [f"{h['datasetName']}({format_rows_cn(h['rows'])})" for h in hits[:3]]
        more_txt = f" 等 {len(hits)} 张" if len(hits) > 3 else ""
        tbl_summary = "、".join(tbl_labels) + more_txt

        if len(hits) == 1:
            reason_tag = "过滤未能下推" if any_blocked else "无下推过滤全表扫描"
            title = f"大表{reason_tag}：{tbl_summary}"
        else:
            title = f"多张大表无有效下推全表扫描：{tbl_summary}"

        if any_blocked:
            plain = (
                f"输入大表「{tbl_summary}」虽写了 WHERE 条件，但未能下推到 Parquet 文件读取层（常见于列套函数/表达式），"
                "Spark 仍需全量扫描底层数据后再逐行过滤。"
            )
            suggestion = (
                "将过滤列上的函数改写到常量侧（如将 date_format/substr 改为日期区间 >= AND <），"
                "确认 Spark PushedFilters 出现有效日期或业务键下推条件。"
            )
        elif any_large_join:
            plain = (
                f"超大规模表「{tbl_summary}」未命中有效 Parquet 下推过滤（仅空值保护或无 WHERE），"
                "直接全量参与多路大表关联，I/O 扫描与 Shuffle 开销极大。"
            )
            suggestion = (
                "优先核实业务是否需要全历史周期；尽量在源表扫描侧补充业务日期/状态等可下推过滤条件，"
                "裁剪无关列后再进关联，或改用上游已聚合汇总表/按日期增量重算。"
            )
        elif any_heavy:
            plain = (
                f"大表「{tbl_summary}」未命中有效 Parquet 下推过滤，直接全量进入 JOIN / 窗口或宽表透传计算，"
                "容易显著拉高整体扫描与内存开销。"
            )
            suggestion = (
                "核实业务时间范围与状态边界，尽早补充可下推的 WHERE 过滤条件并显式裁剪冗余列；"
                "若确实需要全历史数据，建议评估增量更新或上游预聚合。"
            )
        else:
            plain = (
                f"大表「{tbl_summary}」当前未检出有效 Parquet 下推过滤（直接扫描全表历史数据）。"
                "若业务确实需要全周期累计则属正常，否则存在明显无效扫描浪费。"
            )
            suggestion = "请核实是否仅需近 N 天/指定业务状态数据；如是，建议补充可下推过滤条件或复用上游汇总层。"

        ev_parts = [f"{h['datasetName']}({format_rows_cn(h['rows'])}): {h['evidenceDetail']}" for h in hits[:3]]
        target_step = steps_by_id.get(target_step_id) if target_step_id else None
        if target_step is not None:
            t_step_name = f"第 {target_step['seq']} 步 · {target_step['name']}"
            scale_info = None
        else:
            t_step_name = "全局扫描"
            scale_info = classify_scale(max_rows)

        add(
            top_sev,
            "LARGE_TABLE_FULL_SCAN",
            title,
            target_step_id if target_step is not None else None,
            t_step_name,
            plain,
            suggestion,
            evidence="；".join(ev_parts),
            category="shuffle",
            fragment=frag,
            scale_override=scale_info["scaleWeight"] if scale_info else None,
            scale_label_override=scale_info["label"] if scale_info else None,
        )

    # 2. P1 Online Read-Only Probe findings (real production skew & fanout proof!)
    for pr in probe_results or []:
        if pr.get("status") != "ok":
            continue
        pkind = pr.get("probeKind")
        sid = pr.get("stepId")
        sname = pr.get("stepName") or "线上数据探针"
        ds_name = pr.get("datasetName") or pr.get("datasetId") or ""
        cols_txt = ", ".join(pr.get("columns") or [])
        m = pr.get("metrics") or {}
        total_r = int(m.get("totalRows") or 0)
        if total_r <= 0:
            continue

        if pkind == "join_key_health":
            avg_dup = float(m.get("avgDup") or 1.0)
            max_dup = int(m.get("maxDup") or 1)
            null_ratio = float(m.get("nullRatio") or 0.0)
            empty_ratio = float(m.get("emptyRatio") or 0.0)
            top1_ratio = float(m.get("top1Ratio") or 0.0)
            top1_key = str(m.get("top1Key") or "")

            if avg_dup >= 1.8 or max_dup >= 200:
                sev = "high" if (avg_dup >= 4.0 or max_dup >= 2000) else "medium"
                add(
                    sev,
                    "PROBE_KEY_FANOUT",
                    f"【线上实锤】关联表「{ds_name}」键 ({cols_txt}) 存在严重重复（最高 {max_dup:,} 倍）",
                    sid,
                    sname,
                    f"线上真实表共 {total_r:,} 行，但按 ({cols_txt}) 去重仅 {int(m.get('distinctKeys') or 0):,} 个键（均值重复 {avg_dup:.2f}x，最大单键重复 {max_dup:,} 行），关联时必然产生严重多对多发散或单键长尾。",
                    "在关联前对该表按关联键先做聚合或 ROW_NUMBER() 去重，确认业务粒度后再 JOIN。",
                    evidence=f"线上探针：total={total_r:,}, distinct={int(m.get('distinctKeys') or 0):,}, avgDup={avg_dup:.2f}x, maxDup={max_dup:,}",
                    category="skew",
                )
            if (null_ratio + empty_ratio) >= 0.15 or top1_ratio >= 0.15:
                sev = "high" if ((null_ratio + empty_ratio) >= 0.35 or top1_ratio >= 0.30) else "medium"
                add(
                    sev,
                    "PROBE_KEY_SKEW",
                    f"【线上实锤】关联键 ({cols_txt}) 存在严重热点/空值倾斜",
                    sid,
                    sname,
                    f"表「{ds_name}」的关联键中 NULL 占 {null_ratio * 100:.1f}%、空串占 {empty_ratio * 100:.1f}%，最大单键 `{top1_key}` 占总行数 {top1_ratio * 100:.1f}%，线上 Shuffle 极易触发长尾 Task 卡顿。",
                    "关联前过滤掉无效空值/默认值，或将 NULL/空串改写为带随机前缀的不可匹配值（避免海量 NULL 落入同一 Shuffle 分区）。",
                    evidence=f"线上探针：NULL={null_ratio * 100:.1f}%, empty={empty_ratio * 100:.1f}%, top1=`{top1_key}`({top1_ratio * 100:.1f}%)",
                    category="skew",
                )

        elif pkind == "window_skew":
            null_ratio = float(m.get("nullRatio") or 0.0)
            empty_ratio = float(m.get("emptyRatio") or 0.0)
            top1_ratio = float(m.get("top1Ratio") or 0.0)
            top1_key = str(m.get("top1Key") or "")
            if (null_ratio + empty_ratio) >= 0.15 or top1_ratio >= 0.15:
                sev = "high" if ((null_ratio + empty_ratio) >= 0.35 or top1_ratio >= 0.30) else "medium"
                add(
                    sev,
                    "PROBE_WINDOW_SKEW",
                    f"【线上实锤】窗口分区键 ({cols_txt}) 存在严重热点/NULL 倾斜",
                    sid,
                    sname,
                    f"表「{ds_name}」在窗口键 ({cols_txt}) 上 NULL 占 {null_ratio * 100:.1f}%、最大单键 `{top1_key}` 占 {top1_ratio * 100:.1f}%，该分区将被单核排序拖死。",
                    "开窗前先过滤空值或拆分热点键单独处理，避免亿级/千万级记录挤入单个窗口分区。",
                    evidence=f"线上探针：NULL={null_ratio * 100:.1f}%, top1=`{top1_key}`({top1_ratio * 100:.1f}%)",
                    category="skew",
                )

    # 3. Global topology & ETL config checks
    if etl_summary.get("repeatedInputIds"):
        ds_lookup = {s["datasetId"]: s["datasetName"] for s in input_sources}
        names_hit = [ds_lookup.get(i, i) for i in etl_summary["repeatedInputIds"]]
        max_rep_rows = max((int(input_rows_by_id.get(i) or 0) for i in etl_summary["repeatedInputIds"]), default=0)
        sev_rep = "high" if max_rep_rows >= 20_000_000 else ("medium" if max_rep_rows >= 1_000_000 else "info")
        add(
            sev_rep,
            "REPEATED_INPUT_SCAN",
            f"同一上游表在 ETL 内被重复引入（{len(names_hit)} 张）",
            None,
            "全局结构",
            f"源数据集「{'、'.join(names_hit[:4])}」在画布中被拖入了多个输入节点（最大单表 {format_rows_cn(max_rep_rows)}），可能导致大表被重复全量读取多次。",
            "合并为单一输入节点并在上游统一过滤/裁剪后，再分叉给下游使用。",
            evidence="重复输入数据集：" + ", ".join(names_hit),
            category="shuffle",
        )

    # Full-refresh check on massive ETLs
    max_in_rows = max((int(r or 0) for r in input_rows_by_id.values()), default=0)
    max_in_cols = max((int(s.get("colCount") or 0) for s in input_sources), default=0)
    outputs_meta = etl_summary.get("outputs") or []
    if max_in_rows >= 10_000_000:
        full_outputs = [
            o["name"]
            for o in outputs_meta
            if str(o.get("updateMode") or "REPLACE").upper() not in ("APPEND", "INCREMENTAL", "UPSERT", "MERGE")
        ]
        if full_outputs:
            add(
                "medium" if max_in_rows >= 50_000_000 else "info",
                "FULL_REFRESH_LARGE_ETL",
                f"千万级上游表每日全量覆盖重算（最大输入 {format_rows_cn(max_in_rows)}）",
                None,
                "全局配置",
                f"输出表「{'、'.join(full_outputs[:3])}」配置为全量替换模式，但上游单表已达 {format_rows_cn(max_in_rows)}，每次调度均需全量重扫历史全周期数据。",
                "评估是否可改造为按业务日期分区增量更新（如仅重算近 7–30 天变更数据）或拆出历史归档冷表与近期热表。",
                evidence=f"最大输入={format_rows_cn(max_in_rows)}，全量输出={', '.join(full_outputs[:3])}",
                category="plan",
            )

    # Guandata Cloud Patrol structural redline 1: Multi-output coupled ETL (>= 3 outputs)
    if len(outputs_meta) >= 3:
        out_names = [str(o.get("name") or o.get("outputDsId") or "") for o in outputs_meta if isinstance(o, dict)]
        sev_mo = "high" if (len(outputs_meta) >= 5 and max_in_rows >= 5_000_000) else "medium"
        add(
            sev_mo,
            "MULTI_OUTPUT_COUPLED_ETL",
            f"单 ETL 输出数据集过多（{len(outputs_meta)} 张输出表，存在单点耦合风险）",
            None,
            "全局结构",
            f"同一画布同时产出 {len(outputs_meta)} 张结果表（{'、'.join(out_names[:4])}），任一分支报错或变慢都会连带拖垮全部下游，且无法针对单张结果表独立做错峰调度或增量更新。",
            "按业务域/更新频次拆分为多个独立 ETL，将公共中间层沉淀为标准 DWD/DWM 数据集后再向下游分发。",
            evidence=f"输出表数量={len(outputs_meta)}：{', '.join(out_names[:5])}",
            category="plan",
            scale_override=max(0.7, step_scale(None)[0]),
        )

    # Guandata Cloud Patrol structural redline 2: Multi-source + large/wide table complexity
    unique_input_cnt = len({s.get("datasetId") for s in input_sources if s.get("datasetId")})
    if unique_input_cnt > 5 and (max_in_rows >= 10_000_000 or max_in_cols >= 50):
        reasons = [f"输入表 {unique_input_cnt} 张（>5）"]
        if max_in_rows >= 10_000_000:
            reasons.append(f"最大输入 {format_rows_cn(max_in_rows)}（≥1000万）")
        if max_in_cols >= 50:
            reasons.append(f"宽表 {max_in_cols} 列（≥50列）")
        sev_cx = "medium" if (max_in_rows >= 10_000_000 and max_in_cols >= 50) else "info"
        add(
            sev_cx,
            "COMPLEX_WIDE_MULTI_SOURCE_ETL",
            f"多源宽表复杂度超观远建议红线（{' · '.join(reasons)}）",
            None,
            "全局结构",
            "该 ETL 同时命中观远多源高复杂度阈值（输入表 > 5 且含千万级大表或 ≥50 列宽表），会显著拉高任务排队优先级成本与 Shuffle 内存压力。",
            "先在输入侧立即裁剪无用列（列编辑/显式 SELECT）并前置业务日期过滤，必要时将超长多源画布拆层物化。",
            evidence="，".join(reasons),
            category="shuffle",
        )

    # 4. Online execution triage & Job-Engine error fingerprint diagnostics
    if isinstance(online_stats, dict) and online_stats.get("available"):
        triage = online_stats.get("triage") or {}
        tkind = triage.get("kind")
        p90_exec = online_stats.get("p90ExecSec")
        avg_exec = online_stats.get("avgExecSec")
        eff_exec = p90_exec if p90_exec is not None else avg_exec
        avg_par = online_stats.get("avgParallelism")
        q_ratio = online_stats.get("avgQueueRatio")
        rpd = float(online_stats.get("runsPerDay") or 0.0)
        tot_exec = float(online_stats.get("totalExecSec") or 0.0)
        tot_cpu = float(online_stats.get("totalCpuTimeSec") or 0.0)
        daytime_ratio = float(online_stats.get("daytimePeakRatio") or 0.0)
        peak_label = str(online_stats.get("peakHoursLabel") or "").strip()
        latest_fp = online_stats.get("latestErrorFingerprint")

        # 4a. Job-Engine error fingerprint (if recent failures matched)
        if isinstance(latest_fp, dict) and latest_fp.get("code"):
            fp_code = str(latest_fp.get("code") or "")
            fp_cat = str(latest_fp.get("category") or "online")
            fp_sev = "high" if latest_fp.get("tone") == "bad" else "medium"
            add(
                fp_sev,
                "ONLINE_ERROR_FINGERPRINT",
                f"【线上报错指纹】{latest_fp.get('label') or fp_code}",
                None,
                "观远线上实况",
                str(latest_fp.get("cause") or "近期线上失败任务命中观远引擎报错指纹。"),
                str(latest_fp.get("suggestion") or "展开失败运行明细核对原始报错日志。"),
                evidence=f"指纹={fp_code}" + (f" · 日志：{str(latest_fp.get('rawMessage') or '')[:140]}" if latest_fp.get("rawMessage") else ""),
                category="online" if fp_cat in ("cluster", "data_error", "timeout", "unknown") else fp_cat,
                scale_override=1.0,
                scale_label_override="线上实测",
            )

        if tkind == "skew_or_serial":
            sev_on = "high" if (eff_exec or 0) >= 1800 else "medium"
            add(
                sev_on,
                "ONLINE_LOW_PARALLELISM_SKEW",
                f"【线上实况】执行久但平均并行度极低（仅 {avg_par:.1f} 核）",
                None,
                "观远线上实况",
                triage.get("detail") or f"近 {online_stats.get('days', 14)} 天 P90 纯执行 {(eff_exec or 0):.0f}s，但平均并行度仅 {avg_par:.1f} 核，高度指向数据倾斜、单分区窗口或嵌套循环瓶颈。",
                "优先排查报告中标注的「倾斜风险」与「非等值关联」SQL 片段，并用「线上数据探针」验证大表 Join/Window 键空值与热点。",
                evidence=f"p90Exec={(eff_exec or 0):.0f}s, avgParallelism={avg_par:.2f} cores",
                category="online",
                scale_override=1.0,
                scale_label_override="线上实测",
            )
        elif tkind == "timeout_or_unstable":
            add(
                "high",
                "ONLINE_TIMEOUT_UNSTABLE",
                "【线上实况】近期频繁超时取消或执行失败",
                None,
                "观远线上实况",
                triage.get("detail") or "该 ETL 近期多次触发取消/超时或运行失败，已直接影响下游数据产出稳定性。",
                "结合上方报错指纹与高危片段优先消除发散/倾斜/脏数据，必要时拆分超长 ETL 链路。",
                evidence=f"failed={online_stats.get('failedCount', 0)}, canceled={online_stats.get('canceledCount', 0)}",
                category="online",
                scale_override=1.0,
                scale_label_override="线上实测",
            )
        elif tkind == "queue_bound":
            peak_adv = f"平台实测高峰（{peak_label}）" if peak_label else "白天业务高峰"
            add(
                "medium",
                "ONLINE_QUEUE_BOUND",
                f"【线上实况】排队等待占比过高（{(q_ratio or 0) * 100:.0f}%）",
                None,
                "观远线上实况",
                triage.get("detail") or "该 ETL 总耗时中有较大比例消耗在调度排队，单纯改 SQL 无法消除排队时长。",
                f"建议避开{peak_adv}错峰至夜间低峰（22:00–08:00），或梳理上游级联依赖减少无效触发。",
                evidence=f"avgQueue={online_stats.get('avgQueueSec', 0):.0f}s ({(q_ratio or 0) * 100:.1f}%)" + (f", 白天占比={daytime_ratio * 100:.0f}%" if daytime_ratio > 0 else ""),
                category="online",
                scale_override=1.0,
                scale_label_override="线上实测",
            )
        elif tkind == "compute_scan_heavy" and ((eff_exec or 0) >= 600 or tot_cpu >= 14400):
            add(
                "medium" if ((eff_exec or 0) >= 1800 or tot_cpu >= 28800) else "info",
                "ONLINE_HEAVY_COMPUTE",
                f"【线上实况】高算力大扫描消耗（P90 {(eff_exec or 0):.0f}s / 周期 {tot_cpu / 3600:.1f} 核时）"
                if tot_cpu >= 360
                else f"【线上实况】高算力大扫描消耗（P90 {(eff_exec or 0):.0f}s / {(avg_par or 0):.1f} 核）",
                None,
                "观远线上实况",
                triage.get("detail") or "该 ETL 集群并行度正常但总体扫描和 Shuffle 体量巨大，消耗大量 CPU 核时。",
                "重点优化大表前置过滤、裁剪宽表列、消除重型 CTE/多分支重复扫描，并评估增量更新改造。",
                evidence=f"p90Exec={(eff_exec or 0):.0f}s, totalCpu={tot_cpu:.0f}s, avgParallelism={(avg_par or 0):.2f}",
                category="online",
                scale_override=1.0,
                scale_label_override="线上实测",
            )

        # 4b. High-frequency / cascade storm (independent of single-run triage!)
        if tkind == "high_frequency_cascade" or (rpd >= 4.0 and tot_exec >= 1200):
            add(
                "medium" if (rpd >= 6.0 or tot_cpu >= 14400) else "info",
                "ONLINE_HIGH_FREQ_CASCADE",
                f"【调度高频】日均触发 {rpd:.1f} 次，周期累计执行 {tot_exec / 60:.0f} 分钟",
                None,
                "观远线上实况",
                f"近 {online_stats.get('days', 14)} 天共运行 {online_stats.get('runCount', 0)} 次（日均 {rpd:.1f} 次，超过观远建议的 ≤4 次/天阈值），"
                f"周期累计消耗 {tot_cpu / 3600:.1f} CPU 核时，属于典型的「高频调度或上游级联风暴」。",
                "核查是否因多张上游表各自触发级联更新（AFTER_REFRESH）导致同日重复空跑；建议合并为固定 CRON 定时或降低刷新频率。",
                evidence=f"runsPerDay={rpd:.1f}, runCount={online_stats.get('runCount', 0)}, totalExec={tot_exec:.0f}s, totalCpu={tot_cpu:.0f}s",
                category="online",
                scale_override=1.0,
                scale_label_override="线上实测",
            )

        # 4c. Dynamic daytime peak scheduling advice for heavy ETLs
        if ((eff_exec or 0) >= 600 or tot_cpu >= 7200) and daytime_ratio >= 0.65 and tkind != "queue_bound":
            peak_txt = f"（当前平台实测高峰：{peak_label}）" if peak_label else ""
            add(
                "info",
                "ONLINE_DAYTIME_PEAK_HEAVY",
                f"【错峰建议】重型任务 {daytime_ratio * 100:.0f}% 运行落在白天时段（08:00–22:00）",
                None,
                "观远线上实况",
                f"该 ETL 单次或累计算力较高，但有 {daytime_ratio * 100:.0f}% 的提交落在白天业务时段{peak_txt}，容易与白天看板查询、其他高频 ETL 互相抢占集群资源。",
                "若业务无需白天实时更新，建议改排至夜间低峰窗口（22:00–08:00）执行。",
                evidence=f"daytimePeakRatio={daytime_ratio * 100:.0f}%, peakLabel={peak_label or '08:00–22:00'}",
                category="online",
                scale_override=1.0,
                scale_label_override="线上实测",
            )

    # 5. Chain plan global error & Cartesian checks
    chain_err = chain_plan.get("error") or (chain_plan.get("formatted") or {}).get("planError")
    if chain_err:
        add(
            "medium",
            "CHAIN_PLAN_FAILED",
            "整链执行计划解析失败",
            None,
            "整链执行计划",
            "TEMP VIEW 整链融合执行计划未成功生成，跨节点整体优化视图不可用。",
            "切换到「Spark 执行计划」Tab 查看整链报错详情，并优先排查对应报错步骤。",
            evidence=str(chain_err)[:240],
            category="plan",
            scale_override=1.0,
        )

    chain_ops = (chain_plan.get("formatted") or {}).get("operatorCounts") or {}
    if chain_ops.get("CartesianProduct", 0) > 0:
        add(
            "high",
            "CHAIN_CARTESIAN",
            "整链融合执行计划中存在笛卡尔积（CartesianProduct）",
            None,
            "整链执行计划",
            "跨节点合并优化后的整链物理计划里出现了 CartesianProduct，线上运行极易超时或爆内存。",
            "切换到「Spark 执行计划」Tab 搜索 CartesianProduct 定位具体关联条件并改写为等值 JOIN。",
            evidence=f"整链 CartesianProduct ×{chain_ops['CartesianProduct']}",
            category="plan",
        )

    sev_rank = {"high": 0, "medium": 1, "info": 2}
    diags.sort(key=lambda d: (sev_rank.get(d["severity"], 9), -float(d.get("impactScore") or 0.0), d.get("stepName") or ""))

    risk_counts = {
        "high": sum(1 for d in diags if d["severity"] == "high"),
        "medium": sum(1 for d in diags if d["severity"] == "medium"),
        "info": sum(1 for d in diags if d["severity"] == "info"),
    }

    # 6. Four-dimensional scale-weighted + per-code-capped scoring model
    cat_code_penalties: dict[str, dict[str, float]] = {"plan": {}, "skew": {}, "shuffle": {}}
    code_max_cap: dict[str, float] = {}
    for d in diags:
        cat = d.get("category") or "plan"
        if cat not in cat_code_penalties:
            continue
        code = d["code"]
        cap = _CODE_CAP.get(d["severity"], 10.0)
        code_max_cap[code] = max(code_max_cap.get(code, 0.0), cap)
        cat_code_penalties[cat][code] = min(
            code_max_cap[code],
            cat_code_penalties[cat].get(code, 0.0) + float(d.get("impactScore") or 0.0),
        )

    plan_pen = sum(cat_code_penalties["plan"].values())
    skew_pen = sum(cat_code_penalties["skew"].values())
    shuf_pen = sum(cat_code_penalties["shuffle"].values())
    plan_score = max(0, min(100, int(round(100.0 - plan_pen))))
    skew_score = max(0, min(100, int(round(100.0 - skew_pen))))
    shuf_score = max(0, min(100, int(round(100.0 - shuf_pen))))
    online_score = _compute_online_subscore(online_stats)

    if online_score is not None:
        weighted = 0.30 * plan_score + 0.30 * skew_score + 0.25 * shuf_score + 0.15 * online_score
        total_pen = plan_pen + skew_pen + shuf_pen + (100.0 - online_score) * 0.45
    else:
        weighted = 0.35 * plan_score + 0.35 * skew_score + 0.30 * shuf_score
        total_pen = plan_pen + skew_pen + shuf_pen

    # Blend weighted sub-scores with smooth exponential decay on capped total penalty
    # so catastrophic vs severe ETLs remain clearly separated instead of both collapsing to 0.
    decay_score = 100.0 * math.exp(-total_pen / 95.0)
    risk_score = max(0, min(100, int(round(min(weighted, decay_score)))))

    compute_steps = [s for s in steps if s.get("type") != "INPUT_DATASET"]
    failed_steps = [s for s in compute_steps if s.get("error") or (s.get("plan") or {}).get("planError")]
    failed_count = len(failed_steps)
    valid_steps = [s for s in compute_steps if s not in failed_steps]
    if failed_count > 0:
        risk_score = min(risk_score, 60)

    sub_scores = {
        "planStructure": plan_score,
        "skewRisk": skew_score,
        "shuffleScan": shuf_score,
        "onlineHealth": online_score,
        "scoreVersion": 2,
    }

    # 7. Actionable one-sentence headline
    top_step = max(valid_steps, key=lambda s: float(s.get("sharePct") or 0.0), default=None) or max(
        compute_steps, key=lambda s: float(s.get("sharePct") or 0.0), default=None
    )
    top_high = next((d for d in diags if d["severity"] == "high" and d["code"] != "STEP_EXECUTION_FAILED"), None)

    if failed_count > 0:
        prefix = f"有 {failed_count}/{len(compute_steps)} 个步骤解析/执行失败，分析结果不完整；"
        if not valid_steps:
            headline = f"{prefix}请展开各步骤查看具体 Spark 报错。"
        elif mode == "profile" and top_step:
            headline = (
                f"{prefix}已成功步骤中最耗时为「第 {top_step['seq']} 步 · {top_step['name']}」"
                f"（占 {top_step.get('sharePct', 0):.1f}% · {top_step.get('durationMs', 0) / 1000:.2f}s）。"
            )
        elif top_step:
            headline = (
                f"{prefix}已成功步骤中估算最重为「第 {top_step['seq']} 步 · {top_step['name']}」"
                f"（占 {top_step.get('sharePct', 0):.1f}%）。"
            )
        else:
            headline = f"{prefix}请检查失败步骤详情。"
    elif mode == "profile" and top_step:
        parts = [
            f"头号耗时步骤为「第 {top_step['seq']} 步 · {top_step['name']}」"
            f"（占 {top_step.get('sharePct', 0):.1f}% · {top_step.get('durationMs', 0) / 1000:.2f}s）"
        ]
        if top_step.get("rowRatio") and top_step["rowRatio"] >= 2.0:
            parts.append(f"行数膨胀 {top_step['rowRatio']:.1f}x")
        if top_step.get("maxSkewRatio") and top_step["maxSkewRatio"] >= 3.0:
            parts.append(f"存在 {top_step['maxSkewRatio']:.1f}x 数据倾斜")
        if risk_counts["high"] > 0:
            parts.append(f"共检出 {risk_counts['high']} 项高危风险")
        headline = "，".join(parts) + "。"
    elif top_step:
        if top_high:
            frag_loc = f"（{top_high['fragment']['label']}）" if top_high.get("fragment") else ""
            headline = (
                f"检出 {risk_counts['high']} 项高危、{risk_counts['medium']} 项警告（健康分 {risk_score}）；"
                f"头号病根在「{top_high['stepName']}」{frag_loc}：{top_high['title']}；"
                f"最重步骤为「第 {top_step['seq']} 步 · {top_step['name']}」（估算占 {top_step.get('sharePct', 0):.1f}%）。"
            )
        elif risk_counts["medium"] > 0:
            headline = (
                f"未发现高危阻断项，检出 {risk_counts['medium']} 项可优化项（健康分 {risk_score}）；"
                f"最重计算集中在「第 {top_step['seq']} 步 · {top_step['name']}」（估算占 {top_step.get('sharePct', 0):.1f}%）。"
            )
        else:
            headline = (
                f"执行计划与静态检查整体健康（评分 {risk_score}），"
                f"相对最重步骤为「第 {top_step['seq']} 步 · {top_step['name']}」（估算占 {top_step.get('sharePct', 0):.1f}%）。"
            )
    else:
        headline = "该 ETL 暂无可分析的计算节点。"

    return {
        "diagnostics": diags,
        "riskCounts": risk_counts,
        "riskScore": risk_score,
        "subScores": sub_scores,
        "headline": headline,
    }


def diagnose_etl(
    *,
    mode: str,
    steps: list[dict[str, Any]],
    chain_plan: dict[str, Any],
    etl_summary: dict[str, Any],
    input_sources: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, int], int, str]:
    """Backwards-compatible 4-tuple wrapper around `diagnose_etl_v2`."""
    res = diagnose_etl_v2(
        mode=mode,
        steps=steps,
        chain_plan=chain_plan,
        etl_summary=etl_summary,
        input_sources=input_sources,
    )
    return res["diagnostics"], res["riskCounts"], res["riskScore"], res["headline"]


def compute_run_diff(current: dict[str, Any], prev: dict[str, Any] | None) -> dict[str, Any] | None:
    """Compute a structured before/after diff against the previous completed run of the same ETL."""
    if not prev or prev.get("status") != "done":
        return None

    cur_score = int(current.get("riskScore") or 0)
    prev_score = int(prev.get("riskScore") or 0)
    cur_counts = current.get("riskCounts") or {}
    prev_counts = prev.get("riskCounts") or {}
    cur_subs = current.get("subScores") or {}
    prev_subs = prev.get("subScores") or {}

    sub_deltas: dict[str, int | None] = {}
    for k in ("planStructure", "skewRisk", "shuffleScan", "onlineHealth"):
        cv = cur_subs.get(k)
        pv = prev_subs.get(k)
        sub_deltas[k] = (int(cv) - int(pv)) if isinstance(cv, (int, float)) and isinstance(pv, (int, float)) else None

    def _issue_map(diags: list[dict[str, Any]]) -> dict[tuple[str, str], dict[str, Any]]:
        out: dict[tuple[str, str], dict[str, Any]] = {}
        for d in diags or []:
            key = (str(d.get("code") or ""), str(d.get("stepId") or "__global__"))
            out[key] = d
        return out

    cur_imap = _issue_map(current.get("diagnostics") or [])
    prev_imap = _issue_map(prev.get("diagnostics") or [])

    resolved = [
        {"code": d.get("code"), "severity": d.get("severity"), "stepName": d.get("stepName"), "title": d.get("title")}
        for k, d in prev_imap.items()
        if k not in cur_imap
    ]
    new_issues = [
        {"code": d.get("code"), "severity": d.get("severity"), "stepName": d.get("stepName"), "title": d.get("title")}
        for k, d in cur_imap.items()
        if k not in prev_imap
    ]

    # Compare aggregated step physical operators
    def _sum_ops(steps: list[dict[str, Any]]) -> dict[str, int]:
        acc: dict[str, int] = {}
        for s in steps or []:
            ops = (s.get("plan") or {}).get("operatorCounts") or {}
            for op, cnt in ops.items():
                if op in _TRACKED_DIFF_OPS:
                    acc[op] = acc.get(op, 0) + int(cnt or 0)
        return acc

    cur_ops = _sum_ops(current.get("steps") or [])
    prev_ops = _sum_ops(prev.get("steps") or [])
    op_deltas = {
        op: {"before": prev_ops.get(op, 0), "after": cur_ops.get(op, 0), "delta": cur_ops.get(op, 0) - prev_ops.get(op, 0)}
        for op in _TRACKED_DIFF_OPS
        if cur_ops.get(op, 0) != prev_ops.get(op, 0)
    }

    cur_on = current.get("onlineStats") or {}
    prev_on = prev.get("onlineStats") or {}
    cur_exec = (
        cur_on.get("p90ExecSec")
        if cur_on.get("p90ExecSec") is not None
        else (cur_on.get("avgExecSec") if cur_on.get("avgExecSec") is not None else cur_on.get("avgDurationSec"))
    )
    prev_exec = (
        prev_on.get("p90ExecSec")
        if prev_on.get("p90ExecSec") is not None
        else (prev_on.get("avgExecSec") if prev_on.get("avgExecSec") is not None else prev_on.get("avgDurationSec"))
    )
    online_exec_delta = (
        round(float(cur_exec) - float(prev_exec), 1)
        if isinstance(cur_exec, (int, float)) and isinstance(prev_exec, (int, float))
        else None
    )

    # Per-step duration & share deltas for waterfall bar overlays
    prev_steps_by_id: dict[str, dict[str, Any]] = {}
    prev_steps_by_name: dict[str, dict[str, Any]] = {}
    for ps in prev.get("steps") or []:
        if ps.get("type") == "INPUT_DATASET":
            continue
        if ps.get("id"):
            prev_steps_by_id[str(ps["id"])] = ps
        if ps.get("name"):
            prev_steps_by_name.setdefault(str(ps["name"]), ps)

    step_deltas: list[dict[str, Any]] = []
    for cs in current.get("steps") or []:
        if cs.get("type") == "INPUT_DATASET":
            continue
        sid = str(cs.get("id") or "")
        sname = str(cs.get("name") or "")
        ps = prev_steps_by_id.get(sid) or prev_steps_by_name.get(sname)
        if not ps:
            continue
        cur_ms = cs.get("durationMs")
        prev_ms = ps.get("durationMs")
        dur_delta_ms: int | None = None
        dur_delta_pct: float | None = None
        if isinstance(cur_ms, (int, float)) and isinstance(prev_ms, (int, float)) and (cur_ms > 0 or prev_ms > 0):
            dur_delta_ms = int(round(cur_ms - prev_ms))
            if prev_ms >= 50:
                dur_delta_pct = round(((cur_ms - prev_ms) / prev_ms) * 100.0, 1)
        cur_sh = float(cs.get("sharePct") or 0.0)
        prev_sh = float(ps.get("sharePct") or 0.0)
        sh_delta = round(cur_sh - prev_sh, 1)
        step_deltas.append(
            {
                "stepId": sid,
                "seq": int(cs.get("seq") or 0),
                "stepName": sname,
                "prevDurationMs": int(prev_ms) if isinstance(prev_ms, (int, float)) else None,
                "curDurationMs": int(cur_ms) if isinstance(cur_ms, (int, float)) else None,
                "durationDeltaMs": dur_delta_ms,
                "durationDeltaPct": dur_delta_pct,
                "prevSharePct": prev_sh,
                "curSharePct": cur_sh,
                "shareDeltaPct": sh_delta,
            }
        )

    version_upgraded = bool(cur_subs.get("scoreVersion", 1) != prev_subs.get("scoreVersion", 1))
    return {
        "prevRunId": prev.get("id"),
        "prevMode": prev.get("mode"),
        "prevFinishedAt": prev.get("finishedAt") or prev.get("startedAt"),
        "prevScore": prev_score,
        "scoreDelta": cur_score - prev_score,
        "subScoreDeltas": sub_deltas,
        "riskCountDeltas": {
            "high": int(cur_counts.get("high") or 0) - int(prev_counts.get("high") or 0),
            "medium": int(cur_counts.get("medium") or 0) - int(prev_counts.get("medium") or 0),
            "info": int(cur_counts.get("info") or 0) - int(prev_counts.get("info") or 0),
        },
        "resolvedIssues": resolved[:15],
        "newIssues": new_issues[:15],
        "resolvedCount": len(resolved),
        "newCount": len(new_issues),
        "operatorDeltas": op_deltas,
        "onlineExecDeltaSec": online_exec_delta,
        "stepDeltas": step_deltas,
        "versionUpgraded": version_upgraded,
    }
