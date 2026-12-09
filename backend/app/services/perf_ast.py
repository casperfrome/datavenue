"""Pure-Python sqlglot AST fragment analyzer, DAG real-scale volume propagator, and online probe planner."""
from __future__ import annotations

import hashlib
import math
import re
from typing import Any

import sqlglot
from sqlglot import exp
from sqlglot.errors import SqlglotError
from sqlglot.optimizer.scope import Scope, build_scope

from .etl_sql import SPARK

BROADCAST_THRESHOLD_BYTES = 10 * 1024 * 1024  # 10 MB (Spark default autoBroadcastJoinThreshold)
LARGE_TABLE_ROWS = 200_000
LARGE_FULL_SCAN_ROWS = 5_000_000
HUGE_FULL_SCAN_ROWS = 30_000_000
HUGE_PROBE_AUTO_LIMIT = 200_000_000
DEFAULT_BYTES_PER_COL = 24
MIN_ROW_BYTES = 32

_WRAP_FILTER_FUNCS = {
    "substr",
    "substring",
    "left",
    "right",
    "trim",
    "ltrim",
    "rtrim",
    "lower",
    "upper",
    "coalesce",
    "nvl",
    "cast",
    "date_format",
    "to_date",
    "to_timestamp",
    "from_unixtime",
    "regexp_replace",
    "regexp_extract",
    "year",
    "month",
    "day",
    "concat",
    "concat_ws",
    "split",
}

_JOIN_EXPR_FUNCS = {
    "concat",
    "concat_ws",
    "substr",
    "substring",
    "trim",
    "ltrim",
    "rtrim",
    "lower",
    "upper",
    "coalesce",
    "nvl",
    "regexp_replace",
    "date_format",
    "to_date",
    "cast",
    "split",
}

_RANK_WINDOW_TYPES = (exp.RowNumber, exp.Anonymous)


def format_rows_cn(rows: int | None) -> str:
    if rows is None:
        return "规模未知"
    if rows >= 100_000_000:
        return f"{rows / 100_000_000:.2f}亿行"
    if rows >= 10_000:
        return f"{rows / 10_000:.1f}万行"
    return f"{rows:,}行"


def classify_scale(est_rows: int | None, est_bytes: int | None = None) -> dict[str, Any]:
    """Classify data volume into a scale tier and penalty/cost weights."""
    if est_rows is None and est_bytes is None:
        return {"tier": "unknown", "label": "规模未知", "scaleWeight": 0.85}
    r = int(est_rows or 0)
    b = int(est_bytes or 0)
    if r >= 30_000_000 or b >= 5 * 1024**3:
        return {"tier": "huge", "label": f"超巨表({format_rows_cn(r)})", "scaleWeight": 1.6}
    if r >= 5_000_000 or b >= 500 * 1024**2:
        return {"tier": "large", "label": f"大表({format_rows_cn(r)})", "scaleWeight": 1.3}
    if r >= 500_000 or b >= 50 * 1024**2:
        return {"tier": "medium", "label": f"中大表({format_rows_cn(r)})", "scaleWeight": 1.0}
    if r >= 50_000 or b >= 5 * 1024**2:
        return {"tier": "small", "label": f"中小表({format_rows_cn(r)})", "scaleWeight": 0.65}
    return {"tier": "tiny", "label": f"小表({format_rows_cn(r)})", "scaleWeight": 0.30}


def volume_cost_multiplier(est_rows: int | None, col_count: int | None = None) -> float:
    """Smooth sub-linear cost multiplier so 80M-row steps clearly outweigh 1K-row steps."""
    if est_rows is None:
        base = 1.5
    elif est_rows <= 0:
        base = 0.4
    else:
        base = max(0.25, min(45.0, (max(est_rows, 100) / 10_000.0) ** 0.45))
    col_factor = max(0.8, min(2.2, (col_count or 20) / 30.0))
    return round(base * col_factor, 3)


def _estimate_bytes(rows: int | None, col_count: int | None) -> int | None:
    if rows is None:
        return None
    width = max(MIN_ROW_BYTES, int(col_count or 15) * DEFAULT_BYTES_PER_COL)
    return int(max(0, rows) * width)


def _merge_upstream_sources(lists: list[list[dict[str, Any]]]) -> list[dict[str, Any]]:
    by_id: dict[str, dict[str, Any]] = {}
    for items in lists:
        for it in items:
            ds_id = it.get("dsId")
            if not ds_id:
                continue
            prev = by_id.get(ds_id)
            if prev is None or int(it.get("rows") or 0) > int(prev.get("rows") or 0):
                by_id[ds_id] = dict(it)
    return sorted(by_id.values(), key=lambda x: int(x.get("rows") or 0), reverse=True)


def propagate_dag_volumes(
    etl_summary: dict[str, Any],
    input_meta: dict[str, dict[str, Any]],
    *,
    probe_selectivity: dict[str, float] | None = None,
) -> dict[str, dict[str, Any]]:
    """Propagate real Guandata input row/byte counts downstream along topological node order.

    Returns a mapping `node_id -> volume_info` containing estimated rows/bytes, transitive ancestor
    source datasets (`upstreamSources`), broadcast eligibility, and scale weights.
    """
    probe_selectivity = probe_selectivity or {}
    nodes = etl_summary.get("nodes") or []
    volumes: dict[str, dict[str, Any]] = {}

    for node in nodes:
        nid = node["id"]
        ntype = str(node.get("type") or "")
        col_count = node.get("fieldCount") or 15

        if ntype == "INPUT_DATASET":
            ds_id = node.get("inputDsId") or ""
            meta = input_meta.get(ds_id) or {}
            raw_rows = meta.get("guanRowCount")
            if raw_rows is None:
                raw_rows = meta.get("rowCount")
            est_rows = int(raw_rows) if isinstance(raw_rows, (int, float)) else None
            c_cnt = int(meta.get("colCount") or col_count or 15)
            est_bytes = _estimate_bytes(est_rows, c_cnt)
            src_list = (
                [{"dsId": ds_id, "name": node.get("name") or ds_id, "rows": est_rows or 0, "bytes": est_bytes or 0}]
                if ds_id
                else []
            )
            scale = classify_scale(est_rows, est_bytes)
            volumes[nid] = {
                "nodeId": nid,
                "estimatedRows": est_rows,
                "estimatedBytes": est_bytes,
                "columnCount": c_cnt,
                "upstreamMaxRows": est_rows or 0,
                "upstreamTotalRows": est_rows or 0,
                "upstreamSources": src_list,
                "directSourceVolumes": {},
                "largeSourceCount": 1 if (est_bytes or 0) >= BROADCAST_THRESHOLD_BYTES or (est_rows or 0) >= LARGE_TABLE_ROWS else 0,
                "hasLargeJoin": False,
                "smallSourceAliases": [],
                "isSmallBroadcastable": bool(est_rows is not None and est_rows < LARGE_TABLE_ROWS and (est_bytes or 0) < BROADCAST_THRESHOLD_BYTES),
                "scaleTier": scale["tier"],
                "scaleLabel": scale["label"],
                "scaleWeight": scale["scaleWeight"],
            }
            continue

        srcs = node.get("sources") or []
        direct_vols: dict[str, dict[str, Any]] = {}
        up_rows_known: list[int] = []
        up_source_lists: list[list[dict[str, Any]]] = []
        large_src_cnt = 0
        small_aliases: list[str] = []

        for src in srcs:
            sid = src["id"]
            alias = str(src.get("alias") or "").lower()
            sv = volumes.get(sid)
            if not sv:
                continue
            if sv["estimatedRows"] is not None:
                up_rows_known.append(int(sv["estimatedRows"]))
            up_source_lists.append(sv["upstreamSources"])
            is_large_src = (
                (sv["estimatedBytes"] or 0) >= BROADCAST_THRESHOLD_BYTES
                or (sv["estimatedRows"] or 0) >= LARGE_TABLE_ROWS
            )
            if is_large_src:
                large_src_cnt += 1
            elif sv.get("isSmallBroadcastable") and alias:
                small_aliases.append(alias)
            if alias:
                direct_vols[alias] = {
                    "nodeId": sid,
                    "name": src.get("name") or sid,
                    "estimatedRows": sv["estimatedRows"],
                    "estimatedBytes": sv["estimatedBytes"],
                    "upstreamMaxRows": sv["upstreamMaxRows"],
                    "upstreamSources": sv["upstreamSources"],
                    "isSmallBroadcastable": sv.get("isSmallBroadcastable", False),
                }

        merged_sources = _merge_upstream_sources(up_source_lists)
        upstream_max = max((int(s.get("rows") or 0) for s in merged_sources), default=0)
        upstream_total = sum(up_rows_known)

        # Estimate output rows of this node conservatively by node semantics
        est_rows: int | None = None
        if up_rows_known:
            base = max(up_rows_known)
            if ntype == "FILTER_ROWS":
                sel = probe_selectivity.get(nid, 0.45)
                est_rows = max(1, int(base * sel))
            elif ntype == "GROUP_BY":
                est_rows = max(1, int(base * 0.25))
            elif ntype == "REMOVE_DUPLICATES":
                est_rows = max(1, int(base * 0.75))
            elif ntype == "APPEND_ROWS":
                est_rows = sum(up_rows_known)
            elif ntype == "COLLAPSE_COLUMNS":
                est_rows = int(base * 3)
            elif ntype == "UNCOLLAPSE_COLUMNS":
                est_rows = max(1, int(base * 0.35))
            elif ntype == "JOIN_DATA":
                est_rows = base
            elif ntype == "SQL_SCRIPT":
                sql_l = (node.get("sql") or "").lower()
                if nid in probe_selectivity:
                    est_rows = max(1, int(base * probe_selectivity[nid]))
                elif "group by" in sql_l and "join" not in sql_l:
                    est_rows = max(1, int(base * 0.3))
                elif "where" in sql_l and "join" not in sql_l:
                    est_rows = max(1, int(base * 0.55))
                else:
                    est_rows = base
            else:
                est_rows = base

        est_bytes = _estimate_bytes(est_rows, col_count)
        # Effective scale for scoring reflects the larger of work-input volume and output volume
        work_rows = max(up_rows_known) if up_rows_known else est_rows
        work_bytes = _estimate_bytes(work_rows, col_count)
        scale = classify_scale(work_rows, work_bytes)

        # Detect whether this node joins >=2 large inputs (including self-join on a single large input in SQL)
        has_large_join = large_src_cnt >= 2
        if not has_large_join and ntype == "SQL_SCRIPT" and large_src_cnt == 1:
            sql_text = node.get("sql") or ""
            if re.search(r"\bJOIN\b", sql_text, re.I):
                # Check if the single large input alias appears >= 2 times in FROM/JOIN
                for alias, dv in direct_vols.items():
                    if (dv["estimatedRows"] or 0) >= LARGE_TABLE_ROWS or (dv["estimatedBytes"] or 0) >= BROADCAST_THRESHOLD_BYTES:
                        hits = re.findall(rf"\b(?:FROM|JOIN)\s+`?{re.escape(alias)}`?\b", sql_text, re.I)
                        if len(hits) >= 2:
                            has_large_join = True
                            break

        volumes[nid] = {
            "nodeId": nid,
            "estimatedRows": est_rows,
            "estimatedBytes": est_bytes,
            "workRows": work_rows,
            "workBytes": work_bytes,
            "columnCount": int(col_count),
            "upstreamMaxRows": upstream_max,
            "upstreamTotalRows": upstream_total,
            "upstreamSources": merged_sources,
            "directSourceVolumes": direct_vols,
            "largeSourceCount": large_src_cnt,
            "hasLargeJoin": has_large_join,
            "smallSourceAliases": small_aliases,
            "isSmallBroadcastable": bool(
                est_rows is not None and est_rows < LARGE_TABLE_ROWS and (est_bytes or 0) < BROADCAST_THRESHOLD_BYTES
            ),
            "scaleTier": scale["tier"],
            "scaleLabel": scale["label"],
            "scaleWeight": scale["scaleWeight"],
        }

    return volumes


# ---- SQL fragment line extraction ----

def _line_span(expr: exp.Expr | None, total_lines: int) -> tuple[int, int] | None:
    if expr is None or total_lines <= 0:
        return None
    lines = [
        int(sub.meta["line"])
        for sub in expr.walk()
        if isinstance(getattr(sub, "meta", None), dict) and isinstance(sub.meta.get("line"), int)
    ]
    if not lines:
        return None
    lo = max(1, min(lines))
    hi = min(total_lines, max(lines))
    return lo, hi


def _build_fragment(
    sql_lines: list[str],
    span: tuple[int, int] | None,
    *,
    kind: str,
    label: str,
    context: int = 1,
    max_lines: int = 10,
) -> dict[str, Any] | None:
    if not sql_lines or not span:
        return None
    start_line, end_line = span
    display_end = min(end_line, start_line + max_lines - 1)
    ctx_start = max(1, start_line - context)
    ctx_end = min(len(sql_lines), display_end + context)
    snippet = "\n".join(sql_lines[ctx_start - 1 : ctx_end])
    if end_line > display_end:
        snippet += f"\n-- ... (共 {end_line - start_line + 1} 行，已截断显示)"
    loc = f"第 {start_line} 行" if start_line == end_line else f"第 {start_line}–{end_line} 行"
    return {
        "kind": kind,
        "label": f"{loc} · {label}",
        "startLine": start_line,
        "endLine": end_line,
        "highlightLines": list(range(start_line, display_end + 1)),
        "contextStartLine": ctx_start,
        "snippet": snippet,
    }


def _expr_has_column(expr: exp.Expr | None) -> bool:
    return expr is not None and any(True for _ in expr.find_all(exp.Column))


def _expr_tables(expr: exp.Expr | None) -> set[str]:
    if expr is None:
        return set()
    return {c.table.lower() for c in expr.find_all(exp.Column) if c.table}


def _collect_top_and_terms(expr: exp.Expr | None) -> list[exp.Expr]:
    if expr is None:
        return []
    if isinstance(expr, exp.Paren):
        return _collect_top_and_terms(expr.this)
    if isinstance(expr, exp.And):
        return _collect_top_and_terms(expr.this) + _collect_top_and_terms(expr.expression)
    return [expr]


def _where_filters_alias_not_null(where_expr: exp.Where | None, alias_lower: str, cols: set[str]) -> bool:
    """Return True if a top-level AND predicate in WHERE rejects NULL on any of `cols` from `alias_lower`."""
    if where_expr is None:
        return False
    for term in _collect_top_and_terms(where_expr.this):
        # `NOT (col IS NULL)` or `col IS NOT NULL`
        if isinstance(term, exp.Not) and isinstance(term.this, exp.Is):
            lhs = term.this.this
            if isinstance(lhs, exp.Column) and lhs.table.lower() == alias_lower:
                if not cols or lhs.name.lower() in cols:
                    return True
        if isinstance(term, (exp.EQ, exp.GT, exp.GTE, exp.LT, exp.LTE, exp.In, exp.Between, exp.Like, exp.ILike)):
            for c in term.find_all(exp.Column):
                if c.table.lower() == alias_lower and (not cols or c.name.lower() in cols):
                    # Comparison with non-null value in WHERE rejects NULLs
                    if not isinstance(term.parent, exp.Or):
                        return True
    return False


def _func_name_lower(fn: exp.Expr) -> str:
    if isinstance(fn, exp.Anonymous):
        return (fn.name or "").lower()
    if isinstance(fn, exp.Cast):
        return "cast"
    if isinstance(fn, exp.Substring):
        return "substring"
    if isinstance(fn, exp.Trim):
        return "trim"
    if isinstance(fn, exp.Lower):
        return "lower"
    if isinstance(fn, exp.Upper):
        return "upper"
    if isinstance(fn, exp.Coalesce):
        return "coalesce"
    if isinstance(fn, exp.TimeToStr):
        return "date_format"
    if isinstance(fn, exp.StrToDate):
        return "to_date"
    if isinstance(fn, exp.RegexpReplace):
        return "regexp_replace"
    if isinstance(fn, exp.RegexpExtract):
        return "regexp_extract"
    if isinstance(fn, exp.Concat):
        return "concat"
    if isinstance(fn, exp.ConcatWs):
        return "concat_ws"
    if isinstance(fn, exp.Split):
        return "split"
    if isinstance(fn, exp.Year):
        return "year"
    if isinstance(fn, exp.Month):
        return "month"
    if isinstance(fn, exp.Day):
        return "day"
    if isinstance(fn, exp.Func):
        return (fn.sql_name() or "").lower()
    return ""


def _resolve_scope_alias_rows(
    alias: str,
    scope: Scope,
    direct_source_volumes: dict[str, dict[str, Any]],
    cte_volumes: dict[str, int],
) -> int | None:
    a = alias.lower()
    src = scope.sources.get(alias) or scope.sources.get(a)
    if src is None:
        # Case-insensitive fallback over scope.sources
        for k, v in scope.sources.items():
            if k.lower() == a:
                src = v
                break
    if isinstance(src, exp.Table):
        tname = src.name.lower()
        if tname in direct_source_volumes:
            return direct_source_volumes[tname].get("estimatedRows")
        if tname in cte_volumes:
            return cte_volumes[tname]
    elif isinstance(src, Scope):
        if src.is_cte:
            # Find matching CTE name
            for cname, rows in cte_volumes.items():
                if cname == a:
                    return rows
        # Estimate from inner sources
        inner = [
            _resolve_scope_alias_rows(k, src, direct_source_volumes, cte_volumes)
            for k in src.sources
        ]
        known = [x for x in inner if x is not None]
        if known:
            return max(known)
    if a in direct_source_volumes:
        return direct_source_volumes[a].get("estimatedRows")
    if a in cte_volumes:
        return cte_volumes[a]
    return None


def _is_aggregated_source(alias: str, scope: Scope, agg_ctes: set[str]) -> bool:
    a = alias.lower()
    src = None
    for k, v in scope.sources.items():
        if k.lower() == a:
            src = v
            break
    if isinstance(src, exp.Table):
        return src.name.lower() in agg_ctes
    if isinstance(src, Scope):
        if isinstance(src.expression, exp.Select):
            if src.expression.args.get("group") or any(src.expression.find_all(exp.AggFunc)):
                return True
            if any(src.expression.find_all(exp.Window)):
                return True
    return a in agg_ctes


def analyze_sql_ast(
    sql: str,
    *,
    node_type: str = "SQL_SCRIPT",
    is_output_node: bool = False,
    column_count: int = 0,
    volume_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Deep AST inspection of a single Spark SQL node, yielding pinpoint line-numbered findings.

    Returns `{
        "parsed": bool,
        "findings": list[dict],   # Each finding has code, severity, category, title, plain, suggestion, evidence, fragment
        "cteSummary": list[dict],
        "hasSelfLargeJoin": bool,
    }`.
    """
    vol = volume_info or {}
    direct_vols: dict[str, dict[str, Any]] = vol.get("directSourceVolumes") or {}
    work_rows = vol.get("workRows")
    if work_rows is None:
        work_rows = vol.get("estimatedRows")
    upstream_max = int(vol.get("upstreamMaxRows") or 0)
    effective_rows = max(int(work_rows or 0), upstream_max)

    if not sql or not sql.strip():
        return {"parsed": False, "findings": [], "cteSummary": [], "hasSelfLargeJoin": False}

    sql_lines = sql.splitlines()
    try:
        statements = [s for s in SPARK.parse(sql.strip().rstrip(";")) if s is not None]
    except SqlglotError:
        return {"parsed": False, "findings": [], "cteSummary": [], "hasSelfLargeJoin": False}

    query = next((s for s in reversed(statements) if isinstance(s, exp.Query)), None)
    if query is None:
        return {"parsed": False, "findings": [], "cteSummary": [], "hasSelfLargeJoin": False}

    try:
        root_scope = build_scope(query)
    except Exception:
        root_scope = None

    findings: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, int]] = set()

    def add_finding(
        code: str,
        severity: str,
        category: str,
        title: str,
        plain: str,
        suggestion: str,
        evidence: str,
        expr: exp.Expr | None,
        *,
        frag_kind: str,
        frag_label: str,
        override_rows: int | None = None,
    ):
        span = _line_span(expr, len(sql_lines))
        line_key = span[0] if span else 0
        key = (code, line_key)
        if key in seen_keys:
            return
        seen_keys.add(key)
        frag = _build_fragment(sql_lines, span, kind=frag_kind, label=frag_label)
        findings.append(
            {
                "code": code,
                "severity": severity,
                "category": category,
                "title": title,
                "plainExplanation": plain,
                "suggestion": suggestion,
                "evidence": evidence,
                "fragment": frag,
                "affectedRows": override_rows if override_rows is not None else work_rows,
            }
        )

    # 1. CTE inventory, volumes, and repeated-heavy-CTE detection
    cte_defs: dict[str, exp.CTE] = {}
    cte_volumes: dict[str, int] = {}
    agg_ctes: set[str] = set()
    cte_is_heavy: dict[str, bool] = {}

    for cte in query.find_all(exp.CTE):
        cname = (cte.alias_or_name or "").lower()
        if not cname:
            continue
        cte_defs[cname] = cte
        body = cte.this
        has_join = any(body.find_all(exp.Join)) if body else False
        has_group = bool(body.args.get("group")) if isinstance(body, exp.Select) else (any(body.find_all(exp.Group)) if body else False)
        has_win = any(body.find_all(exp.Window)) if body else False
        has_distinct = bool(body.args.get("distinct")) if isinstance(body, exp.Select) else False
        if has_group or has_win:
            agg_ctes.add(cname)
        # Estimate CTE rows from referenced tables
        ref_rows = []
        if body:
            for t in body.find_all(exp.Table):
                tn = t.name.lower()
                if tn in direct_vols and direct_vols[tn].get("estimatedRows") is not None:
                    ref_rows.append(int(direct_vols[tn]["estimatedRows"]))
                elif tn in cte_volumes:
                    ref_rows.append(cte_volumes[tn])
        cte_max_r = max(ref_rows) if ref_rows else (effective_rows if not direct_vols else 0)
        cte_volumes[cname] = cte_max_r
        cte_is_heavy[cname] = bool(
            (has_join or has_group or has_win or has_distinct) and (cte_max_r >= LARGE_TABLE_ROWS or not ref_rows)
            or cte_max_r >= 500_000
        )

    cte_refs: dict[str, list[exp.Table]] = {c: [] for c in cte_defs}
    for tbl in query.find_all(exp.Table):
        if tbl.db:
            continue
        tn = tbl.name.lower()
        if tn in cte_refs:
            cte_refs[tn].append(tbl)

    cte_summary: list[dict[str, Any]] = []
    for cname, cte in cte_defs.items():
        refs = cte_refs.get(cname) or []
        ref_lines = sorted({(_line_span(r, len(sql_lines)) or (0, 0))[0] for r in refs} - {0})
        cte_summary.append(
            {
                "name": cte.alias_or_name,
                "refCount": len(refs),
                "refLines": ref_lines,
                "estimatedRows": cte_volumes.get(cname, 0),
                "isHeavy": cte_is_heavy.get(cname, False),
            }
        )
        if len(refs) >= 2 and cte_is_heavy.get(cname):
            r_est = cte_volumes.get(cname, 0)
            sev = "high" if r_est >= 5_000_000 or (len(refs) >= 3 and r_est >= LARGE_TABLE_ROWS) else "medium"
            ref_txt = "、".join(f"第{ln}行" for ln in ref_lines[:6]) if ref_lines else f"{len(refs)} 处"
            add_finding(
                "REPEATED_HEAVY_CTE",
                sev,
                "plan",
                f"重型 CTE「{cte.alias_or_name}」被重复引用 {len(refs)} 次（反复重算）",
                f"Spark SQL 默认不会自动缓存 WITH CTE；「{cte.alias_or_name}」上游涉及 {format_rows_cn(r_est)} 数据且包含重计算，"
                f"在当前 SQL 中被引用了 {len(refs)} 次（{ref_txt}），导致整段扫描和关联被成倍重复执行。",
                "将重型 CTE 拆出为独立上游节点（并在观远开启中间结果缓存），或合并下游逻辑用条件聚合（CASE WHEN）一次扫描算出多组指标。",
                f"CTE `{cte.alias_or_name}` 引用 {len(refs)} 次（{ref_txt}），估算上游 {format_rows_cn(r_est)}",
                cte,
                frag_kind="cte",
                frag_label=f"重复引用 ×{len(refs)} 的 CTE `{cte.alias_or_name}`",
                override_rows=r_est or work_rows,
            )

    # 2. Traverse scopes for JOIN / WINDOW / WHERE / DISTINCT / ORDER BY / UNION checks
    scopes: list[Scope] = list(root_scope.traverse()) if root_scope is not None else []
    for scope in scopes:
        sel = scope.expression
        if not isinstance(sel, exp.Select):
            continue
        where_expr = sel.args.get("where")
        joins = list(sel.args.get("joins") or [])

        # Identify LEFT JOIN right-table aliases & driving table rows
        left_join_right_aliases: dict[str, tuple[exp.Join, int | None]] = {}
        driving_rows: int | None = None
        from_expr = sel.args.get("from_") or sel.args.get("from")
        if from_expr is not None and isinstance(from_expr.this, exp.Expr):
            drv_alias = from_expr.this.alias_or_name
            if drv_alias:
                driving_rows = _resolve_scope_alias_rows(drv_alias, scope, direct_vols, cte_volumes)

        for j in joins:
            side = (j.side or "").upper()
            kind = (j.kind or "").upper()
            r_alias = (j.this.alias_or_name or "").lower() if isinstance(j.this, exp.Expr) else ""
            r_rows = _resolve_scope_alias_rows(r_alias, scope, direct_vols, cte_volumes) if r_alias else None
            if side == "LEFT" and r_alias:
                left_join_right_aliases[r_alias] = (j, r_rows)

            # Check Cartesian / Non-equi JOIN
            on_expr = j.args.get("on")
            using_expr = j.args.get("using")
            if kind == "CROSS" or (on_expr is None and using_expr is None):
                add_finding(
                    "NON_EQUI_OR_CARTESIAN_JOIN",
                    "high",
                    "plan",
                    f"存在无关联条件的笛卡尔积（{j.this.alias_or_name or 'JOIN'}）",
                    "该 JOIN 缺少 ON/USING 等值关联条件，Spark 只能将左右两表做笛卡尔积两两组合，行数按 N × M 爆炸。",
                    "确认是否漏写 ON 等值关联条件；如确实需要广播维度组合，请先严格过滤缩小两表规模。",
                    f"{kind or side or 'INNER'} JOIN `{j.this.alias_or_name}` 无 ON 条件",
                    j,
                    frag_kind="join",
                    frag_label="无 ON 条件笛卡尔积 JOIN",
                    override_rows=max(int(driving_rows or 0), int(r_rows or 0)) or work_rows,
                )
            elif on_expr is not None:
                terms = _collect_top_and_terms(on_expr)
                has_cross_eq = False
                for term in terms:
                    if isinstance(term, exp.EQ):
                        lt = _expr_tables(term.this)
                        rt = _expr_tables(term.expression)
                        if (lt and rt and lt != rt) or (
                            _expr_has_column(term.this) and _expr_has_column(term.expression) and (not lt or not rt)
                        ):
                            has_cross_eq = True
                            # Check function-wrapped join key on large tables
                            max_join_r = max(int(driving_rows or 0), int(r_rows or 0), effective_rows)
                            if max_join_r >= LARGE_TABLE_ROWS:
                                for side_expr in (term.this, term.expression):
                                    for fn in side_expr.find_all(exp.Func):
                                        fname = _func_name_lower(fn)
                                        if fname in _JOIN_EXPR_FUNCS and _expr_has_column(fn):
                                            add_finding(
                                                "JOIN_KEY_EXPRESSION",
                                                "medium",
                                                "shuffle",
                                                f"大表关联键包裹函数（{fname}）",
                                                f"在 {format_rows_cn(max_join_r)} 规模的 JOIN ON 条件里直接对字段做 `{fname}(...)` 计算，每行都需实时运算且阻断哈希预分区与统计估算。",
                                                "将关联键的拼接/格式清洗前移到上游或子查询生成标准列，并确保左右表关联键类型完全一致。",
                                                f"ON 条件含 `{term.sql('spark')[:140]}`",
                                                term,
                                                frag_kind="join",
                                                frag_label=f"JOIN ON 表达式 `{fname}(...)`",
                                                override_rows=max_join_r,
                                            )
                                            break
                if not has_cross_eq:
                    max_join_r = max(int(driving_rows or 0), int(r_rows or 0))
                    prod_hint = ""
                    if driving_rows and r_rows:
                        prod_hint = f"（左表约 {format_rows_cn(driving_rows)} × 右表约 {format_rows_cn(r_rows)}）"
                    add_finding(
                        "NON_EQUI_OR_CARTESIAN_JOIN",
                        "high",
                        "plan",
                        f"非等值范围/OR 关联触发嵌套循环（{j.this.alias_or_name or 'JOIN'}）",
                        f"该 JOIN 的 ON 条件不包含跨表等值键（例如仅使用 BETWEEN / >= / <= / OR），Spark 无法走哈希连接，只能退化为 BroadcastNestedLoopJoin 或 CartesianProduct{prod_hint}。",
                        "尽量补充等值关联键（如商品编码、日期桶、组织ID）；如果是日期区间展开，先按等值维度切分或将区间拆成日粒度后再等值关联。",
                        f"ON 条件无跨表等值键：`{on_expr.sql('spark')[:160]}`",
                        j,
                        frag_kind="join",
                        frag_label="非等值范围关联（触发 NestedLoop）",
                        override_rows=max_join_r or work_rows,
                    )

        # Check Window functions inside this Select
        select_windows = [w for s_expr in sel.expressions for w in s_expr.find_all(exp.Window)]
        has_rank_win = False
        for w in select_windows:
            if isinstance(w.this, exp.RowNumber) or (
                isinstance(w.this, exp.Anonymous) and (w.this.name or "").lower() in ("row_number", "rank", "dense_rank")
            ):
                has_rank_win = True
            part_by = w.args.get("partition_by") or []
            if not part_by:
                add_finding(
                    "GLOBAL_WINDOW_NO_PARTITION",
                    "high",
                    "skew",
                    "窗口函数缺少 PARTITION BY（全表单分区排序）",
                    "检测到 OVER(...) 窗口函数未指定 PARTITION BY，Spark 会把所有数据拉入单个 Task 全局排序，数据量大时极易卡死在 99% 或 OOM。",
                    "确认业务是否真的需要全表排序；如按业务维度分组，务必补上 PARTITION BY。",
                    f"`{w.sql('spark')[:160]}`",
                    w,
                    frag_kind="window",
                    frag_label="无 PARTITION BY 全局窗口",
                    override_rows=driving_rows or work_rows,
                )
            elif left_join_right_aliases:
                # CRITICAL REAL-WORLD KILLER: PARTITION BY uses LEFT JOIN right-table column(s)
                part_cols_by_alias: dict[str, set[str]] = {}
                for p_expr in part_by:
                    for c in p_expr.find_all(exp.Column):
                        if c.table:
                            part_cols_by_alias.setdefault(c.table.lower(), set()).add(c.name.lower())
                for r_alias, (j_node, _r_rows) in left_join_right_aliases.items():
                    hit_cols = part_cols_by_alias.get(r_alias)
                    if not hit_cols:
                        continue
                    # If ALL partition keys come from LEFT JOIN right table(s), unmatched left rows all hash to (NULL,...)!
                    all_from_right = all(
                        al in left_join_right_aliases for al in part_cols_by_alias
                    )
                    if all_from_right and not _where_filters_alias_not_null(where_expr, r_alias, hit_cols):
                        drv_r = int(driving_rows or effective_rows)
                        sev = "high" if drv_r >= LARGE_TABLE_ROWS or drv_r == 0 else "medium"
                        cols_str = ", ".join(f"{r_alias}.{c}" for c in sorted(hit_cols))
                        add_finding(
                            "LEFT_JOIN_RIGHT_KEY_SKEW",
                            sev,
                            "skew",
                            f"LEFT JOIN 右表字段直接做窗口 PARTITION BY（灾难性 NULL 倾斜）",
                            f"左表（约 {format_rows_cn(drv_r) if drv_r else '未知规模'}）LEFT JOIN `{r_alias}` 后，未命中行的右表字段全为 NULL；"
                            f"随后直接按右表列（{cols_str}）做窗口分区排序，所有未匹配行会全部涌入单个 Task 造成严重单核卡死！",
                            f"先在子查询中对右表 `{r_alias}` 独立过滤并完成 ROW_NUMBER() 去重后再 LEFT JOIN，或在开窗前过滤掉右表为 NULL 的记录（仅对命中子集开窗）。",
                            f"LEFT JOIN `{r_alias}` 后直接 `PARTITION BY {cols_str}` 且 WHERE 未过滤 IS NOT NULL",
                            w,
                            frag_kind="window",
                            frag_label="LEFT JOIN 右表 NULL 键开窗（严重数据倾斜）",
                            override_rows=drv_r or work_rows,
                        )

        # Check LEFT JOIN right table columns used in GROUP BY without IS NOT NULL guard
        grp = sel.args.get("group")
        if grp is not None and left_join_right_aliases:
            grp_by_alias: dict[str, set[str]] = {}
            for g_expr in grp.expressions:
                for c in g_expr.find_all(exp.Column):
                    if c.table:
                        grp_by_alias.setdefault(c.table.lower(), set()).add(c.name.lower())
            if grp_by_alias and all(al in left_join_right_aliases for al in grp_by_alias):
                first_alias = next(iter(grp_by_alias))
                hit_cols = grp_by_alias[first_alias]
                drv_r = int(driving_rows or effective_rows)
                if drv_r >= 500_000 and not _where_filters_alias_not_null(where_expr, first_alias, hit_cols):
                    add_finding(
                        "LEFT_JOIN_RIGHT_KEY_SKEW",
                        "medium",
                        "skew",
                        "大表 LEFT JOIN 后仅按右表字段 GROUP BY（NULL 倾斜风险）",
                        f"左表（约 {format_rows_cn(drv_r)}）LEFT JOIN `{first_alias}` 后直接按右表字段分组，未匹配行会大量汇聚到 NULL 分组引发单核热点。",
                        "先对右表独立聚合或过滤右表非空后再分组。",
                        f"GROUP BY 仅依赖 LEFT JOIN 右表 `{first_alias}` 列：{', '.join(sorted(hit_cols))}",
                        grp,
                        frag_kind="group",
                        frag_label="LEFT JOIN 右表列 GROUP BY（NULL 倾斜）",
                        override_rows=drv_r,
                    )

        # Check SELECT DISTINCT combined with ROW_NUMBER() in the same SELECT
        if sel.args.get("distinct") and has_rank_win and max(int(driving_rows or 0), effective_rows) >= 100_000:
            add_finding(
                "REDUNDANT_DISTINCT_AND_WINDOW",
                "medium",
                "shuffle",
                "同层混用 SELECT DISTINCT 与 ROW_NUMBER() 窗口（双重全量 Shuffle）",
                "同一条 SELECT 同时写了 DISTINCT 和 ROW_NUMBER() 窗口排序，Spark 必须先按窗口键做一次全量 Shuffle 排序，再按全部输出列做一次全量 HashAggregate 去重，开销翻倍。",
                "若 ROW_NUMBER() 目的就是按业务键去重，可直接去掉外层 SELECT DISTINCT；若上游确有完全重复行，优先在 Join 前对单表先裁剪去重。",
                "同层 SELECT 同时存在 DISTINCT 与 ROW_NUMBER()/RANK()",
                select_windows[0],
                frag_kind="window",
                frag_label="SELECT DISTINCT + ROW_NUMBER() 双重 Shuffle",
                override_rows=driving_rows or work_rows,
            )

        # Check high-cardinality collect_set / collect_list on large tables (Guandata Job-Engine hard limit)
        collect_hits: list[tuple[exp.Expr, str]] = []
        for sel_e in sel.expressions:
            for node in sel_e.find_all((exp.ArrayUniqueAgg, exp.ArrayAgg, exp.Anonymous)):
                if isinstance(node, exp.ArrayUniqueAgg):
                    cname = "collect_set"
                elif isinstance(node, exp.ArrayAgg):
                    cname = "collect_list"
                else:
                    nm = _func_name_lower(node)
                    if nm not in ("collect_set", "collect_list"):
                        continue
                    cname = nm
                # Ignore aggregates belonging to nested subqueries
                parent_sel = node.find_ancestor(exp.Select)
                if parent_sel is not None and parent_sel is not sel:
                    continue
                collect_hits.append((node, cname))
        if collect_hits:
            ref_r = max(int(driving_rows or 0), effective_rows)
            if ref_r >= LARGE_TABLE_ROWS:
                c_node, c_name = collect_hits[0]
                sev_col = "high" if ref_r >= 5_000_000 else "medium"
                add_finding(
                    "COLLECT_HIGH_CARDINALITY",
                    sev_col,
                    "skew",
                    f"大表使用 `{c_name}()` 聚合，存在单 Task 内存/元素数超限风险",
                    f"当前输入规模约 {format_rows_cn(ref_r)}，直接调用 `{c_name}()` 会把同组明细全部装入单个内存数组；"
                    "若分组粒度过粗或存在 NULL/热点键，极易触发观远 Job-Engine `Too many elements in collect_set/collect_list` 报错或 Executor OOM。",
                    "先在聚合前过滤无效/空值记录、确认分组键不存在超级大组，必要时先去重裁剪或避免对高基数明细做全量数组收集。",
                    f"`{c_node.sql('spark')[:160]}`（规模约 {format_rows_cn(ref_r)}）",
                    c_node,
                    frag_kind="select",
                    frag_label=f"大表高基数 `{c_name}()` 集合聚合",
                    override_rows=ref_r,
                )

        # Check WHERE clause for zero-false-positive FUNC_WRAPPED_SCAN_FILTER
        if where_expr is not None:
            for term in _collect_top_and_terms(where_expr.this):
                # Skip simple IS NULL / IS NOT NULL checks or arithmetic ratio expressions (e.g. a/b = 0)
                if isinstance(term, exp.Is) or (isinstance(term, exp.Not) and isinstance(term.this, exp.Is)):
                    continue
                if any(isinstance(sub, (exp.Div, exp.Mul)) for sub in term.walk()):
                    continue
                hit_fn: exp.Expr | None = None
                hit_fname = ""
                hit_col_alias = ""
                for fn in term.find_all(exp.Func):
                    fname = _func_name_lower(fn)
                    if fname not in _WRAP_FILTER_FUNCS:
                        continue
                    cols_in_fn = list(fn.find_all(exp.Column))
                    if not cols_in_fn:
                        continue
                    # Ignore filters on columns coming from aggregated/windowed CTEs (cannot push to Parquet anyway)
                    c0 = cols_in_fn[0]
                    c_alias = (c0.table or "").lower()
                    if c_alias and _is_aggregated_source(c_alias, scope, agg_ctes):
                        continue
                    if not c_alias and len(scope.sources) == 1:
                        only_alias = next(iter(scope.sources))
                        if _is_aggregated_source(only_alias, scope, agg_ctes):
                            continue
                        c_alias = only_alias.lower()
                    hit_fn = fn
                    hit_fname = fname
                    hit_col_alias = c_alias
                    break
                if hit_fn is not None:
                    src_rows = _resolve_scope_alias_rows(hit_col_alias, scope, direct_vols, cte_volumes) if hit_col_alias else None
                    ref_r = int(src_rows or driving_rows or effective_rows)
                    if ref_r == 0 or ref_r >= 50_000:
                        add_finding(
                            "FUNC_WRAPPED_SCAN_FILTER",
                            "medium",
                            "shuffle",
                            f"WHERE 条件对源表字段套用函数 `{hit_fname}()`，阻断谓词下推",
                            f"在 WHERE 中直接对扫描列调用 `{hit_fname}(...)`，Spark 无法把过滤下推到 Parquet 文件读取层，必须先全量读取再逐行计算过滤。",
                            "将函数转换改写到右侧常量（例如将 `date_format(dt,'yyyy-MM')='2026-11'` 改为 `dt >= '2026-11-01' AND dt < '2026-12-01'`，或把类型转换做到常量侧）。",
                            f"WHERE 片段：`{term.sql('spark')[:180]}`",
                            term,
                            frag_kind="where",
                            frag_label=f"WHERE 源列套函数 `{hit_fname}(...)`",
                            override_rows=ref_r or work_rows,
                        )
                        break  # At most 1 per scope to keep report focused

        # Check WIDE_SELECT_STAR (only when wide or large table enters Shuffle ops; at most 1 per step)
        has_star = any(
            isinstance(e, exp.Star) or (isinstance(e, exp.Column) and isinstance(e.this, exp.Star))
            for e in sel.expressions
        )
        if has_star and not any(f["code"] == "WIDE_COLUMN_PASSTHROUGH" for f in findings):
            has_shuffle_op = bool(joins or sel.args.get("group") or sel.args.get("distinct") or select_windows)
            star_rows = int(driving_rows or effective_rows)
            if has_shuffle_op and (column_count >= 30 or star_rows >= 500_000):
                star_expr = next(
                    (e for e in sel.expressions if isinstance(e, exp.Star) or (isinstance(e, exp.Column) and isinstance(e.this, exp.Star))),
                    sel,
                )
                add_finding(
                    "WIDE_COLUMN_PASSTHROUGH",
                    "medium" if (column_count >= 60 and star_rows >= 5_000_000) else "info",
                    "shuffle",
                    f"宽表 SELECT * 穿过 Shuffle 算子（{column_count} 列 / {format_rows_cn(star_rows)}）",
                    "大量下游用不到的宽表字段随 SELECT * 穿过 JOIN / GROUP BY / DISTINCT / 窗口 Shuffle，会成倍增大序列化与网络传输体积。",
                    "显式列出下游真正需要的字段，在进入关联或聚合前尽早裁剪冗余列。",
                    f"输出 {column_count} 列，规模约 {format_rows_cn(star_rows)}，含 `SELECT *`",
                    star_expr,
                    frag_kind="select",
                    frag_label="宽表 SELECT * 透传",
                    override_rows=star_rows or work_rows,
                )

    # 3. Check UNION (without ALL) across the query
    for u in query.find_all(exp.Union):
        if u.args.get("distinct", True):
            add_finding(
                "UNION_WITHOUT_ALL",
                "medium" if effective_rows >= LARGE_TABLE_ROWS else "info",
                "shuffle",
                "使用 UNION（隐式全局去重）而非 UNION ALL",
                "不带 ALL 的 UNION 会对合并后的全部记录做全字段 Hash 去重 Shuffle，在千万级宽表上开销极高。",
                "若各分支本身互斥或上游已保证不重，请改为 `UNION ALL`；确实需要去重则先按主键字段局部去重。",
                "检测到 `UNION`（未写 `ALL`）",
                u,
                frag_kind="union",
                frag_label="UNION 隐式全局去重",
                override_rows=effective_rows or work_rows,
            )

    # 4. Check intermediate ORDER BY without LIMIT (root query level)
    if not is_output_node:
        root_order = query.args.get("order")
        root_limit = query.args.get("limit")
        if root_order is not None and root_limit is None:
            add_finding(
                "INTERMEDIATE_ORDER_BY",
                "medium",
                "plan",
                "中间步骤存在无 LIMIT 的全局 ORDER BY",
                "中间节点写 ORDER BY 会触发全局排序 Shuffle，但下游节点再做 JOIN 或 GROUP BY 时顺序会被完全打乱，属于白白消耗资源。",
                "如果只是取 Top N 请补上 LIMIT；否则删除中间步骤的 ORDER BY。",
                f"`{root_order.sql('spark')[:140]}`（无 LIMIT）",
                root_order,
                frag_kind="order_by",
                frag_label="中间节点无 LIMIT 全局排序",
                override_rows=work_rows,
            )

    return {
        "parsed": True,
        "findings": findings,
        "cteSummary": cte_summary,
        "hasSelfLargeJoin": bool(vol.get("hasLargeJoin")),
    }


# ---- Input-level Pushable Filter / Full-Scan AST & DAG Inspector ----

def _is_pure_is_not_null(expr: exp.Expr) -> bool:
    if isinstance(expr, exp.Paren):
        return _is_pure_is_not_null(expr.this)
    if isinstance(expr, exp.Not) and isinstance(expr.this, exp.Is):
        return True
    if isinstance(expr, exp.And):
        return _is_pure_is_not_null(expr.this) and _is_pure_is_not_null(expr.expression)
    if isinstance(expr, exp.Or):
        return _is_pure_is_not_null(expr.this) and _is_pure_is_not_null(expr.expression)
    return False


def _expr_has_wrapped_col_func(expr: exp.Expr) -> bool:
    for fn in expr.find_all(exp.Func):
        if _func_name_lower(fn) in _WRAP_FILTER_FUNCS and _expr_has_column(fn):
            return True
    return False


def _term_targets_aliases(term: exp.Expr, target_aliases: set[str], single_source: bool) -> bool:
    cols = list(term.find_all(exp.Column))
    if not cols:
        return False
    tables = {c.table.lower() for c in cols if c.table}
    if tables:
        return tables.issubset(target_aliases)
    return single_source


def _is_pushable_predicate_term(term: exp.Expr) -> tuple[bool, bool]:
    """Return `(is_pushable, blocked_by_func)` for a single top-level WHERE AND term."""
    if isinstance(term, exp.Paren):
        return _is_pushable_predicate_term(term.this)
    if not _expr_has_column(term):
        return False, False
    if _is_pure_is_not_null(term):
        return False, False
    # Subqueries cannot be pushed to Parquet file scan
    if any(term.find_all((exp.Subquery, exp.Select))):
        return False, False
    if isinstance(term, exp.Or):
        lp, lb = _is_pushable_predicate_term(term.this)
        rp, rb = _is_pushable_predicate_term(term.expression)
        if lp and rp:
            return True, False
        return False, bool(lb or rb)
    if _expr_has_wrapped_col_func(term):
        return False, True
    # Arithmetic expressions on columns (e.g. col + 1 > 10) cannot be pushed to Parquet
    if any(isinstance(sub, (exp.Add, exp.Sub, exp.Mul, exp.Div, exp.Mod)) and _expr_has_column(sub) for sub in term.walk()):
        return False, True
    # Standard comparisons / IN / BETWEEN / LIKE prefix / IS NULL
    if isinstance(
        term,
        (
            exp.EQ,
            exp.NEQ,
            exp.GT,
            exp.GTE,
            exp.LT,
            exp.LTE,
            exp.In,
            exp.Between,
            exp.Like,
            exp.ILike,
            exp.Is,
            exp.Not,
        ),
    ):
        return True, False
    return False, False


def _inspect_sql_alias_filter(
    sql_text: str,
    input_alias: str,
) -> dict[str, Any]:
    """Inspect a SQL_SCRIPT node for pushable filters, heavy ops, and passthrough status wrt `input_alias`."""
    res: dict[str, Any] = {
        "parsed": False,
        "hasPushableFilter": False,
        "blockedByFunc": False,
        "hasWhere": False,
        "isPassthrough": False,
        "hasJoin": False,
        "hasWindow": False,
        "hasSelectStar": False,
        "fragment": None,
    }
    if not sql_text or not sql_text.strip():
        return res
    sql_lines = sql_text.splitlines()
    try:
        stmts = [s for s in SPARK.parse(sql_text.strip().rstrip(";")) if s is not None]
        query = next((s for s in reversed(stmts) if isinstance(s, exp.Query)), None)
        if query is None:
            return res
        root_scope = build_scope(query)
        if root_scope is None:
            return res
    except Exception:
        return res

    res["parsed"] = True
    target_src = input_alias.lower()

    # Track pure-projection CTEs that directly pass through `target_src` so outer WHERE counts as pushable.
    passthrough_ctes: set[str] = set()
    for cte in query.find_all(exp.CTE):
        cname = (cte.alias_or_name or "").lower()
        body = cte.this
        if not cname or not isinstance(body, exp.Select):
            continue
        if (
            not body.args.get("joins")
            and not body.args.get("group")
            and not body.args.get("distinct")
            and not body.args.get("limit")
            and not any(body.find_all(exp.Window))
            and not any(body.find_all(exp.AggFunc))
        ):
            tbls = [t.name.lower() for t in body.find_all(exp.Table) if not t.db]
            if len(tbls) == 1 and (tbls[0] == target_src or tbls[0] in passthrough_ctes):
                if body.args.get("where") is None:
                    passthrough_ctes.add(cname)

    valid_source_names = {target_src} | passthrough_ctes
    first_table_expr: exp.Expr | None = None
    first_blocked_expr: exp.Expr | None = None
    any_ref = False
    all_refs_filtered = True
    any_pushable = False
    any_blocked = False
    any_where = False
    root_is_simple_passthrough = False

    for scope in root_scope.traverse():
        sel = scope.expression
        if not isinstance(sel, exp.Select):
            continue
        local_aliases: set[str] = set()
        for al, src_obj in scope.sources.items():
            if isinstance(src_obj, exp.Table) and not src_obj.db:
                if src_obj.name.lower() in valid_source_names:
                    local_aliases.add(al.lower())
                    if first_table_expr is None and src_obj.name.lower() == target_src:
                        first_table_expr = src_obj
        if not local_aliases:
            continue

        # Pure passthrough CTE definition itself is evaluated at its outer consumer scope(s)
        if scope.is_cte and (scope.expression.parent and getattr(scope.expression.parent, "alias_or_name", "").lower() in passthrough_ctes):
            continue

        any_ref = True
        joins = list(sel.args.get("joins") or [])
        has_win = any(w for s_e in sel.expressions for w in s_e.find_all(exp.Window))
        has_star = any(
            isinstance(e, exp.Star) or (isinstance(e, exp.Column) and isinstance(e.this, exp.Star))
            for e in sel.expressions
        )
        if joins:
            res["hasJoin"] = True
        if has_win:
            res["hasWindow"] = True
        if has_star:
            res["hasSelectStar"] = True

        single_src = len(scope.sources) == 1
        scope_pushable = False
        where_expr = sel.args.get("where")
        if where_expr is not None:
            for term in _collect_top_and_terms(where_expr.this):
                if not _term_targets_aliases(term, local_aliases, single_src):
                    continue
                if not _is_pure_is_not_null(term) and _expr_has_column(term):
                    any_where = True
                is_push, is_blk = _is_pushable_predicate_term(term)
                if is_push:
                    scope_pushable = True
                    any_pushable = True
                elif is_blk:
                    any_blocked = True
                    if first_blocked_expr is None:
                        first_blocked_expr = term

        # Also check single-table constant filters in JOIN ON when pushable (INNER JOIN any side; LEFT JOIN right side only)
        if not scope_pushable and joins:
            for j in joins:
                on_expr = j.args.get("on")
                if on_expr is None:
                    continue
                side = (j.side or "").upper()
                r_alias = (j.this.alias_or_name or "").lower() if isinstance(j.this, exp.Expr) else ""
                for term in _collect_top_and_terms(on_expr):
                    t_tabs = _expr_tables(term)
                    if len(t_tabs) != 1:
                        continue
                    only_t = next(iter(t_tabs))
                    if only_t not in local_aliases:
                        continue
                    if side == "LEFT" and only_t != r_alias:
                        continue
                    if side == "RIGHT" and only_t == r_alias:
                        continue
                    if side == "FULL":
                        continue
                    if not _is_pure_is_not_null(term) and _expr_has_column(term):
                        any_where = True
                    is_push, is_blk = _is_pushable_predicate_term(term)
                    if is_push:
                        scope_pushable = True
                        any_pushable = True
                    elif is_blk:
                        any_blocked = True
                        if first_blocked_expr is None:
                            first_blocked_expr = term

        if not scope_pushable:
            all_refs_filtered = False

        if (
            scope is root_scope
            and single_src
            and not joins
            and not has_win
            and not sel.args.get("group")
            and not sel.args.get("distinct")
            and not sel.args.get("limit")
            and not any(sel.find_all(exp.AggFunc))
            and not scope_pushable
            and not any_blocked
        ):
            root_is_simple_passthrough = True

    res["hasPushableFilter"] = bool(any_ref and all_refs_filtered and any_pushable)
    res["blockedByFunc"] = bool(any_blocked and not res["hasPushableFilter"])
    res["hasWhere"] = any_where
    res["isPassthrough"] = root_is_simple_passthrough
    frag_target = first_blocked_expr if res["blockedByFunc"] else first_table_expr
    if frag_target is not None:
        span = _line_span(frag_target, len(sql_lines))
        res["fragment"] = _build_fragment(
            sql_lines,
            span,
            kind="where" if res["blockedByFunc"] else "scan",
            label="过滤条件未能下推至 Parquet" if res["blockedByFunc"] else f"大表无过滤全表扫描 `{input_alias}`",
        )
    return res


def _inspect_filter_rows_node(node: dict[str, Any]) -> tuple[bool, bool]:
    """Return `(has_pushable_filter, blocked_by_func)` for a visual `FILTER_ROWS` node."""
    step_sql = (node.get("stepSql") or node.get("sql") or "").strip()
    if step_sql:
        try:
            stmts = [s for s in SPARK.parse(step_sql.rstrip(";")) if s is not None]
            query = next((s for s in reversed(stmts) if isinstance(s, exp.Query)), None)
            if isinstance(query, exp.Select) and query.args.get("where") is not None:
                where_expr = query.args["where"]
                any_push = False
                any_blk = False
                for term in _collect_top_and_terms(where_expr.this):
                    is_push, is_blk = _is_pushable_predicate_term(term)
                    if is_push:
                        any_push = True
                    elif is_blk:
                        any_blk = True
                return any_push, bool(any_blk and not any_push)
        except Exception:
            pass
    # Fallback in quick mode (no compiled stepSql): inspect node_summary text if available
    summary_lines = [str(x) for x in (node.get("summary") or []) if x]
    if summary_lines:
        joined = " ".join(summary_lines).lower()
        if ("is not null" in joined or "不为空" in joined or "非空" in joined) and not re.search(
            r"=|!=|<>|>|<|\bin\b|between|包含|等于|大于|小于|介于", joined
        ):
            return False, False
    return True, False


def inspect_input_pushable_filters(
    etl_summary: dict[str, Any],
    steps: list[dict[str, Any]],
    volumes: dict[str, dict[str, Any]] | None = None,
) -> dict[str, dict[str, Any]]:
    """Inspect each `INPUT_DATASET` node via AST & DAG to determine pushable filtering and first consumer context."""
    vols = volumes or {}
    steps_by_id: dict[str, dict[str, Any]] = {s["id"]: s for s in (steps or []) if isinstance(s, dict) and s.get("id")}
    # Merge any missing metadata from etl_summary["nodes"]
    for n in etl_summary.get("nodes") or []:
        nid = n.get("id")
        if nid and nid not in steps_by_id:
            steps_by_id[nid] = n

    consumers_by_id: dict[str, list[str]] = {nid: [] for nid in steps_by_id}
    for nid, st in steps_by_id.items():
        for src in st.get("sources") or []:
            sid = src["id"] if isinstance(src, dict) else src
            if sid in consumers_by_id and nid not in consumers_by_id[sid]:
                consumers_by_id[sid].append(nid)
    for nid, st in steps_by_id.items():
        for cid in st.get("consumerIds") or []:
            if cid in steps_by_id and cid not in consumers_by_id.setdefault(nid, []):
                consumers_by_id[nid].append(cid)

    # Sort consumer lists by step seq for deterministic first-consumer attribution
    for nid in consumers_by_id:
        consumers_by_id[nid].sort(key=lambda cid: int(steps_by_id[cid].get("seq") or 999999))

    def _alias_for(parent_id: str, child_node: dict[str, Any]) -> str:
        for idx, src in enumerate(child_node.get("sources") or [], 1):
            if isinstance(src, dict) and src.get("id") == parent_id:
                return str(src.get("alias") or f"input{idx}")
            if isinstance(src, str) and src == parent_id:
                return f"input{idx}"
        return "input1"

    def _trace_from(
        parent_id: str,
        visited: set[str],
    ) -> dict[str, Any]:
        cids = consumers_by_id.get(parent_id) or []
        if not cids:
            return {
                "hasPushableFilter": False,
                "blockedByFunc": False,
                "hasWhere": False,
                "firstConsumerStepId": None,
                "entersHeavyOp": False,
                "isLargeJoin": False,
                "fragment": None,
            }

        all_paths_filtered = True
        any_blocked = False
        any_where = False
        any_heavy = False
        any_large_join = False
        first_unfiltered_step: str | None = None
        first_fragment: dict[str, Any] | None = None

        for cid in cids:
            if cid in visited:
                continue
            child = steps_by_id.get(cid)
            if not child:
                continue
            ctype = str(child.get("type") or "")
            cvol = vols.get(cid) or {}
            col_cnt = int(child.get("columnCount") or cvol.get("columnCount") or 0)
            c_large_join = bool(cvol.get("hasLargeJoin")) or (
                ctype in ("JOIN_DATA", "SQL_SCRIPT") and int(cvol.get("largeSourceCount") or 0) >= 2
            )

            if ctype == "FILTER_ROWS":
                is_push, is_blk = _inspect_filter_rows_node(child)
                if is_push:
                    continue
                all_paths_filtered = False
                any_blocked = any_blocked or is_blk
                if first_unfiltered_step is None:
                    first_unfiltered_step = cid
                continue

            if ctype in ("SELECT_COLUMNS", "CALCULATOR", "VALUE_MAPPER", "SINGLE_VALUE_MAPPER"):
                sub = _trace_from(cid, visited | {cid})
                if sub["hasPushableFilter"]:
                    continue
                all_paths_filtered = False
                any_blocked = any_blocked or sub["blockedByFunc"]
                any_where = any_where or sub["hasWhere"]
                any_heavy = any_heavy or sub["entersHeavyOp"] or (col_cnt >= 50)
                any_large_join = any_large_join or sub["isLargeJoin"]
                if first_unfiltered_step is None:
                    first_unfiltered_step = sub["firstConsumerStepId"] or cid
                if first_fragment is None and sub.get("fragment"):
                    first_fragment = sub["fragment"]
                continue

            if ctype == "SQL_SCRIPT":
                alias = _alias_for(parent_id, child)
                sql_info = _inspect_sql_alias_filter(child.get("sql") or child.get("stepSql") or "", alias)
                if sql_info["hasPushableFilter"]:
                    continue
                if sql_info["isPassthrough"] and (consumers_by_id.get(cid) or []):
                    sub = _trace_from(cid, visited | {cid})
                    if sub["hasPushableFilter"]:
                        continue
                    all_paths_filtered = False
                    any_blocked = any_blocked or sql_info["blockedByFunc"] or sub["blockedByFunc"]
                    any_where = any_where or sql_info["hasWhere"] or sub["hasWhere"]
                    wide_star = bool(sql_info["hasSelectStar"] and col_cnt >= 30) or col_cnt >= 50
                    any_heavy = any_heavy or sub["entersHeavyOp"] or wide_star
                    any_large_join = any_large_join or c_large_join or sub["isLargeJoin"]
                    if first_unfiltered_step is None:
                        first_unfiltered_step = cid
                    if first_fragment is None:
                        first_fragment = sql_info.get("fragment") or sub.get("fragment")
                    continue

                all_paths_filtered = False
                any_blocked = any_blocked or sql_info["blockedByFunc"]
                any_where = any_where or sql_info["hasWhere"]
                wide_star = bool(sql_info["hasSelectStar"] and col_cnt >= 30) or col_cnt >= 50
                heavy_here = bool(sql_info["hasJoin"] or sql_info["hasWindow"] or wide_star or c_large_join)
                any_heavy = any_heavy or heavy_here
                any_large_join = any_large_join or c_large_join
                if first_unfiltered_step is None:
                    first_unfiltered_step = cid
                if first_fragment is None and sql_info.get("fragment"):
                    first_fragment = sql_info["fragment"]
                continue

            # Other compute / output nodes (JOIN_DATA, GROUP_BY, APPEND_ROWS, REMOVE_DUPLICATES, OUTPUT_DATASET...)
            all_paths_filtered = False
            heavy_here = bool(
                ctype in ("JOIN_DATA", "COLLAPSE_COLUMNS", "UNCOLLAPSE_COLUMNS")
                or c_large_join
                or col_cnt >= 50
            )
            any_heavy = any_heavy or heavy_here
            any_large_join = any_large_join or c_large_join
            if first_unfiltered_step is None and ctype != "INPUT_DATASET":
                first_unfiltered_step = cid

        return {
            "hasPushableFilter": all_paths_filtered,
            "blockedByFunc": any_blocked,
            "hasWhere": any_where,
            "firstConsumerStepId": first_unfiltered_step,
            "entersHeavyOp": any_heavy,
            "isLargeJoin": any_large_join,
            "fragment": first_fragment,
        }

    results: dict[str, dict[str, Any]] = {}
    for nid, st in steps_by_id.items():
        if st.get("type") != "INPUT_DATASET":
            continue
        tr = _trace_from(nid, {nid})
        results[nid] = {
            "nodeId": nid,
            "dsId": st.get("inputDsId") or "",
            "datasetName": st.get("name") or st.get("inputDsId") or nid,
            "sparkTable": st.get("sparkTable") or "",
            **tr,
        }
    return results


# ---- P1 Online Read-Only Probe Candidate Generator ----

def _q_col(name: str) -> str:
    return "`" + str(name).replace("`", "``") + "`"


def _build_key_probe_sql(ds_name: str, cols: list[str]) -> str:
    """Build a single-pass read-only Spark SQL returning <= 5 rows with total, distinct, NULL/empty, and Top-5 keys."""
    tbl = _q_col(ds_name)
    if len(cols) == 1:
        c = _q_col(cols[0])
        key_expr = f"CAST({c} AS STRING)"
        null_cond = "_k IS NULL"
        empty_cond = "_k IS NOT NULL AND TRIM(_k) = ''"
    else:
        parts = [f"COALESCE(CAST({_q_col(c)} AS STRING), '<NULL>')" for c in cols]
        all_null = " AND ".join(f"{_q_col(c)} IS NULL" for c in cols)
        any_null = " OR ".join(f"{_q_col(c)} IS NULL" for c in cols)
        key_expr = f"CASE WHEN {all_null} THEN NULL ELSE CONCAT_WS(' | ', {', '.join(parts)}) END"
        # Track rows where ANY key column is NULL via sentinel prefix or separate grouping flag
        return (
            "SELECT\n"
            "  COALESCE(_k, '<NULL>') AS _key_val,\n"
            "  _cnt,\n"
            "  SUM(_cnt) OVER () AS total_rows,\n"
            "  COUNT(*) OVER () AS distinct_keys,\n"
            "  SUM(_null_cnt) OVER () AS null_rows,\n"
            "  SUM(_empty_cnt) OVER () AS empty_rows\n"
            "FROM (\n"
            "  SELECT\n"
            f"    {key_expr} AS _k,\n"
            "    COUNT(*) AS _cnt,\n"
            f"    SUM(CASE WHEN {any_null} THEN 1 ELSE 0 END) AS _null_cnt,\n"
            f"    SUM(CASE WHEN NOT ({any_null}) AND TRIM(CONCAT_WS('', {', '.join(f'CAST({_q_col(c)} AS STRING)' for c in cols)})) = '' THEN 1 ELSE 0 END) AS _empty_cnt\n"
            f"  FROM {tbl}\n"
            f"  GROUP BY {key_expr}\n"
            ") _probe_agg\n"
            "ORDER BY _cnt DESC\n"
            "LIMIT 5"
        )

    return (
        "SELECT\n"
        "  COALESCE(_k, '<NULL>') AS _key_val,\n"
        "  _cnt,\n"
        "  SUM(_cnt) OVER () AS total_rows,\n"
        "  COUNT(*) OVER () AS distinct_keys,\n"
        f"  SUM(CASE WHEN {null_cond} THEN _cnt ELSE 0 END) OVER () AS null_rows,\n"
        f"  SUM(CASE WHEN {empty_cond} THEN _cnt ELSE 0 END) OVER () AS empty_rows\n"
        "FROM (\n"
        f"  SELECT {key_expr} AS _k, COUNT(*) AS _cnt\n"
        f"  FROM {tbl}\n"
        f"  GROUP BY {key_expr}\n"
        ") _probe_agg\n"
        "ORDER BY _cnt DESC\n"
        "LIMIT 5"
    )


def _build_selectivity_probe_sql(ds_name: str, where_sql: str) -> str:
    tbl = _q_col(ds_name)
    return (
        "SELECT\n"
        "  COUNT(*) AS total_rows,\n"
        f"  SUM(CASE WHEN ({where_sql}) THEN 1 ELSE 0 END) AS matched_rows\n"
        f"FROM {tbl}"
    )


def _probe_id(ds_id: str, kind: str, key_sig: str) -> str:
    raw = f"{ds_id}|{kind}|{key_sig.lower()}"
    return "prb_" + hashlib.sha1(raw.encode("utf-8")).hexdigest()[:12]


def _resolve_direct_input_for_node(
    node_id: str,
    nodes_by_id: dict[str, dict[str, Any]],
) -> str | None:
    """Resolve a node_id to its underlying INPUT_DATASET dsId if it is direct or a 1-hop passthrough."""
    cur = nodes_by_id.get(node_id)
    if not cur:
        return None
    if cur.get("type") == "INPUT_DATASET":
        return cur.get("inputDsId")
    if cur.get("type") in ("FILTER_ROWS", "SELECT_COLUMNS"):
        srcs = cur.get("sources") or []
        if len(srcs) == 1:
            parent = nodes_by_id.get(srcs[0]["id"] if isinstance(srcs[0], dict) else srcs[0])
            if parent and parent.get("type") == "INPUT_DATASET":
                return parent.get("inputDsId")
    return None


def _strip_alias_prefix(expr: exp.Expr, alias_lower: str) -> exp.Expr:
    def _xform(node: exp.Expr) -> exp.Expr:
        if isinstance(node, exp.Column) and node.table.lower() == alias_lower:
            return exp.column(node.name, quoted=True)
        return node

    return expr.copy().transform(_xform)


def extract_probe_candidates(
    etl_summary: dict[str, Any],
    steps: list[dict[str, Any]],
    volumes: dict[str, dict[str, Any]],
    input_meta: dict[str, dict[str, Any]],
    input_columns: dict[str, list[dict[str, Any]]] | None = None,
    *,
    max_candidates: int = 12,
    default_select_limit: int = 6,
) -> list[dict[str, Any]]:
    """Extract prioritized, safe read-only online probe candidates for large Guandata input tables."""
    nodes_by_id = {n["id"]: n for n in (etl_summary.get("nodes") or [])}
    col_names_by_ds: dict[str, dict[str, str]] = {}
    for ds_id, cols in (input_columns or {}).items():
        col_names_by_ds[ds_id] = {str(c["name"]).lower(): str(c["name"]) for c in cols if isinstance(c, dict) and c.get("name")}

    candidates: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    def canonical_cols(ds_id: str, raw_cols: list[str]) -> list[str] | None:
        known = col_names_by_ds.get(ds_id)
        out: list[str] = []
        for rc in raw_cols:
            if not rc:
                continue
            if known:
                hit = known.get(rc.lower())
                if not hit:
                    return None
                if hit not in out:
                    out.append(hit)
            else:
                if rc not in out:
                    out.append(rc)
        return out or None

    def add_candidate(
        *,
        ds_id: str,
        kind: str,
        step_id: str,
        step_seq: int,
        step_name: str,
        keys: list[str],
        sql: str,
        reason: str,
        priority: int,
        filter_sig: str = "",
    ):
        meta = input_meta.get(ds_id) or {}
        ds_name = meta.get("datasetName") or meta.get("name") or ds_id
        rows = int(meta.get("guanRowCount") or meta.get("rowCount") or 0)
        if rows < 100_000:
            return
        key_sig = ",".join(k.lower() for k in keys) + (f"|{filter_sig}" if filter_sig else "")
        pid = _probe_id(ds_id, kind, key_sig)
        if pid in seen_ids:
            return
        seen_ids.add(pid)
        candidates.append(
            {
                "id": pid,
                "probeKind": kind,
                "datasetId": ds_id,
                "datasetName": ds_name,
                "guanRowCount": rows,
                "stepId": step_id,
                "stepSeq": step_seq,
                "stepName": step_name,
                "columns": keys,
                "filterSql": filter_sig,
                "sql": sql,
                "reason": reason,
                "priority": priority,
                "defaultSelected": False,
                "tooLargeForAuto": rows > HUGE_PROBE_AUTO_LIMIT,
            }
        )

    for st in steps:
        if st.get("type") == "INPUT_DATASET":
            continue
        sid = st["id"]
        sseq = int(st.get("seq") or 0)
        sname = f"第 {sseq} 步 · {st.get('name') or sid}"
        sources = st.get("sources") or []
        alias_to_ds: dict[str, str] = {}
        for src in sources:
            ds_id = _resolve_direct_input_for_node(src["id"], nodes_by_id)
            if ds_id and src.get("alias"):
                alias_to_ds[str(src["alias"]).lower()] = ds_id

        # 1. Visual JOIN_DATA / GROUP_BY / FILTER_ROWS nodes
        raw_node = nodes_by_id.get(sid) or {}
        sql_text = st.get("sql") or ""
        if not sql_text or st.get("type") != "SQL_SCRIPT":
            # Also handle FILTER_ROWS via compiled stepSql if direct input
            if st.get("type") == "FILTER_ROWS" and len(sources) == 1:
                ds_id = _resolve_direct_input_for_node(sources[0]["id"], nodes_by_id)
                if ds_id:
                    step_sql = st.get("stepSql") or ""
                    m_where = re.search(r"\bWHERE\s+(.+)$", step_sql, re.I | re.S)
                    if m_where:
                        w_sql = m_where.group(1).strip().rstrip(";")
                        meta = input_meta.get(ds_id) or {}
                        ds_name = meta.get("datasetName") or meta.get("name") or ds_id
                        add_candidate(
                            ds_id=ds_id,
                            kind="filter_selectivity",
                            step_id=sid,
                            step_seq=sseq,
                            step_name=sname,
                            keys=[],
                            sql=_build_selectivity_probe_sql(ds_name, w_sql),
                            reason=f"测算筛选节点对大表「{ds_name}」的真实过滤选择率",
                            priority=40,
                            filter_sig=w_sql[:180],
                        )
            continue

        # 2. SQL_SCRIPT AST extraction
        try:
            stmts = [s for s in SPARK.parse(sql_text.strip().rstrip(";")) if s is not None]
            query = next((s for s in reversed(stmts) if isinstance(s, exp.Query)), None)
            if query is None:
                continue
            root = build_scope(query)
            if root is None:
                continue
        except Exception:
            continue

        for scope in root.traverse():
            sel = scope.expression
            if not isinstance(sel, exp.Select):
                continue

            # Map local table aliases inside this scope to direct INPUT_DATASET ds_id
            local_alias_ds: dict[str, str] = {}
            for al, src_obj in scope.sources.items():
                if isinstance(src_obj, exp.Table) and not src_obj.db:
                    ds_id = alias_to_ds.get(src_obj.name.lower())
                    if ds_id:
                        local_alias_ds[al.lower()] = ds_id

            if not local_alias_ds:
                continue

            # 2a. Join Key Health probes (especially right-side tables and large-table joins)
            for j in sel.args.get("joins") or []:
                on_expr = j.args.get("on")
                if on_expr is None:
                    continue
                keys_by_alias: dict[str, list[str]] = {}
                for term in _collect_top_and_terms(on_expr):
                    if not isinstance(term, exp.EQ):
                        continue
                    # Only cross-table column equalities are Join Keys; ignore constant filters like `input3.QT_From = 1`.
                    if not (_expr_has_column(term.this) and _expr_has_column(term.expression)):
                        continue
                    lt = _expr_tables(term.this)
                    rt = _expr_tables(term.expression)
                    if lt and rt and lt == rt:
                        continue
                    for side_e in (term.this, term.expression):
                        if isinstance(side_e, exp.Column) and side_e.table:
                            al = side_e.table.lower()
                            if al in local_alias_ds:
                                keys_by_alias.setdefault(al, []).append(side_e.name)
                r_alias = (j.this.alias_or_name or "").lower() if isinstance(j.this, exp.Expr) else ""
                for al, raw_cols in keys_by_alias.items():
                    ds_id = local_alias_ds[al]
                    ccols = canonical_cols(ds_id, raw_cols[:3])
                    if not ccols:
                        continue
                    meta = input_meta.get(ds_id) or {}
                    ds_name = meta.get("datasetName") or meta.get("name") or ds_id
                    is_right = al == r_alias
                    prio = 95 if is_right else 75
                    add_candidate(
                        ds_id=ds_id,
                        kind="join_key_health",
                        step_id=sid,
                        step_seq=sseq,
                        step_name=sname,
                        keys=ccols,
                        sql=_build_key_probe_sql(ds_name, ccols),
                        reason=(
                            f"探测关联{'右表' if is_right else '左表'}「{ds_name}」在键 ({', '.join(ccols)}) 上的重复倍率、NULL 占比与 Top-5 热点倾斜"
                        ),
                        priority=prio,
                    )

            # 2b. Window PARTITION BY skew probes
            for w in sel.find_all(exp.Window):
                part_by = w.args.get("partition_by") or []
                if not part_by:
                    continue
                part_by_alias: dict[str, list[str]] = {}
                for pe in part_by:
                    for c in pe.find_all(exp.Column):
                        al = c.table.lower() if c.table else (next(iter(local_alias_ds)) if len(local_alias_ds) == 1 else "")
                        if al in local_alias_ds:
                            part_by_alias.setdefault(al, []).append(c.name)
                for al, raw_cols in part_by_alias.items():
                    ds_id = local_alias_ds[al]
                    ccols = canonical_cols(ds_id, raw_cols[:3])
                    if not ccols:
                        continue
                    meta = input_meta.get(ds_id) or {}
                    ds_name = meta.get("datasetName") or meta.get("name") or ds_id
                    add_candidate(
                        ds_id=ds_id,
                        kind="window_skew",
                        step_id=sid,
                        step_seq=sseq,
                        step_name=sname,
                        keys=ccols,
                        sql=_build_key_probe_sql(ds_name, ccols),
                        reason=f"探测窗口函数 PARTITION BY ({', '.join(ccols)}) 在「{ds_name}」上的 NULL 占比与 Top-5 热点倾斜",
                        priority=90,
                    )

            # 2c. Single-table WHERE selectivity probes
            where_expr = sel.args.get("where")
            if where_expr is not None:
                terms_by_alias: dict[str, list[exp.Expr]] = {}
                for term in _collect_top_and_terms(where_expr.this):
                    # Ignore trivial `1 = 1`
                    if not _expr_has_column(term):
                        continue
                    # Skip subqueries in WHERE
                    if any(term.find_all(exp.Subquery)) or any(term.find_all(exp.Select)):
                        continue
                    tset = _expr_tables(term)
                    if len(tset) == 1:
                        al = next(iter(tset))
                        if al in local_alias_ds:
                            terms_by_alias.setdefault(al, []).append(term)
                    elif not tset and len(local_alias_ds) == 1:
                        al = next(iter(local_alias_ds))
                        terms_by_alias.setdefault(al, []).append(term)
                for al, tlist in terms_by_alias.items():
                    ds_id = local_alias_ds[al]
                    col_list = list({c.name for t in tlist for c in t.find_all(exp.Column)})
                    if not canonical_cols(ds_id, col_list):
                        continue
                    stripped = [_strip_alias_prefix(t, al).sql("spark") for t in tlist]
                    cond_sql = " AND ".join(f"({s})" for s in stripped)
                    meta = input_meta.get(ds_id) or {}
                    ds_name = meta.get("datasetName") or meta.get("name") or ds_id
                    add_candidate(
                        ds_id=ds_id,
                        kind="filter_selectivity",
                        step_id=sid,
                        step_seq=sseq,
                        step_name=sname,
                        keys=col_list[:4],
                        sql=_build_selectivity_probe_sql(ds_name, cond_sql),
                        reason=f"测算 WHERE 条件对大表「{ds_name}」的真实过滤后剩余比例",
                        priority=60,
                        filter_sig=cond_sql[:180],
                    )

    candidates.sort(key=lambda x: (-int(x["priority"]), -int(x["guanRowCount"])))
    trimmed = candidates[:max_candidates]
    selected_cnt = 0
    for item in trimmed:
        if not item["tooLargeForAuto"] and selected_cnt < default_select_limit:
            item["defaultSelected"] = True
            selected_cnt += 1
    return trimmed
