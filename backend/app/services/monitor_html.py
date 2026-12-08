"""Standalone offline interactive HTML report generator for Monitor Group Overview."""
from __future__ import annotations

import html
import json
import re
from datetime import datetime
from typing import Any

from ..db import now
from .monitor import MODULE_LABELS, MODULES, MonitorService

DEFAULT_EXPORT_DETAIL_LIMIT = 500
MAX_EXPORT_DETAIL_LIMIT = 2000

MODULE_SHORT_LABELS: dict[str, str] = {
    "primary_key": "主键重复",
    "invalid_code": "异常编码",
    "format_spec": "填写规范",
    "content_logic": "内容逻辑",
    "multi_source_diff": "多源差异",
    "missing_value": "异常空值",
    "custom_sql": "自定义校验",
}


def _safe_json_for_script(obj: Any) -> str:
    """Serialize JSON safe to embed inside an HTML <script> tag without XSS breakouts."""
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return (
        raw.replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def build_group_overview_export_payload(
    monitor: MonitorService,
    group_id: int,
    detail_limit: int = DEFAULT_EXPORT_DETAIL_LIMIT,
    include_history: bool = True,
) -> dict[str, Any]:
    """Assemble full Monitor Group Overview snapshot including embedded detail rows."""
    capped_limit = min(max(int(detail_limit), 0), MAX_EXPORT_DETAIL_LIMIT)
    group = monitor.get_group(group_id)

    result_ids: list[int] = []
    for gt in group.get("tables") or []:
        for chk in gt.get("checks") or []:
            lr = chk.get("latestResult")
            if lr and lr.get("resultId"):
                result_ids.append(int(lr["resultId"]))

    result_map: dict[int, dict[str, Any]] = {}
    if result_ids:
        marks = ",".join("?" * len(result_ids))
        rows = monitor.db.all(
            f"SELECT id, summary_json, detail_columns_json, detail_rows_json, detail_truncated "
            f"FROM monitor_group_check_results WHERE id IN ({marks})",
            tuple(result_ids),
        )
        result_map = {int(r["id"]): r for r in rows}

    tables_out: list[dict[str, Any]] = []
    for gt in group.get("tables") or []:
        tbl_meta = gt.get("table") or {}
        checks_out: list[dict[str, Any]] = []
        for chk in gt.get("checks") or []:
            lr = chk.get("latestResult")
            res_id = int(lr["resultId"]) if (lr and lr.get("resultId")) else None
            raw_row = result_map.get(res_id) if res_id is not None else None

            summary: dict[str, Any] = {}
            detail_columns: list[dict[str, Any]] = []
            detail_rows: list[dict[str, Any]] = []
            detail_total_stored = 0
            detail_truncated = False

            if raw_row is not None:
                try:
                    summary = json.loads(raw_row["summary_json"] or "{}")
                except ValueError:
                    summary = (lr.get("summary") if lr else {}) or {}
                try:
                    detail_columns = json.loads(raw_row["detail_columns_json"] or "[]")
                except ValueError:
                    detail_columns = []
                try:
                    all_rows = json.loads(raw_row["detail_rows_json"] or "[]")
                except ValueError:
                    all_rows = []
                if not isinstance(all_rows, list):
                    all_rows = []
                detail_total_stored = len(all_rows)
                detail_rows = all_rows[:capped_limit] if capped_limit > 0 else []
                detail_truncated = bool(raw_row["detail_truncated"]) or (detail_total_stored > len(detail_rows))
            elif lr is not None:
                summary = lr.get("summary") or {}

            mod = chk["module"]
            checks_out.append({
                "checkId": chk["id"],
                "name": chk["name"],
                "module": mod,
                "moduleLabel": MODULE_LABELS.get(mod, mod),
                "fieldName": chk.get("fieldName") or "",
                "enabled": bool(chk.get("enabled", True)),
                "anomalyKind": chk.get("anomalyKind") or "definite",
                "status": lr["status"] if lr else "pending",
                "severity": lr.get("severity") if lr else None,
                "emptyFailed": bool(lr.get("emptyFailed")) if lr else False,
                "totalRows": int(lr["totalRows"]) if lr else 0,
                "anomalyRows": int(lr["anomalyRows"]) if lr else 0,
                "anomalyRate": float(lr["anomalyRate"]) if lr else 0.0,
                "deltaAnomalies": lr.get("deltaAnomalies") if lr else None,
                "elapsedMs": int(lr["elapsedMs"]) if (lr and lr.get("elapsedMs") is not None) else None,
                "executedAt": lr.get("executedAt") if lr else None,
                "error": lr.get("error") if lr else None,
                "summary": summary,
                "detailColumns": detail_columns,
                "detailRows": detail_rows,
                "detailTotalReturned": len(detail_rows),
                "detailTotalStored": detail_total_stored,
                "detailTruncated": detail_truncated,
            })

        tables_out.append({
            "groupTableId": gt["id"],
            "tableId": gt["tableId"],
            "datasetId": tbl_meta.get("datasetId") or "",
            "datasetName": tbl_meta.get("datasetName") or f"表 #{gt['tableId']}",
            "description": tbl_meta.get("description") or "",
            "dirPath": tbl_meta.get("dirPath") or "",
            "primaryKeys": tbl_meta.get("primaryKeys") or [],
            "tableFilterSql": tbl_meta.get("filterSql") or "",
            "groupFilterSql": gt.get("filterSql") or "",
            "effectiveFilterSql": gt.get("effectiveFilterSql") or "",
            "enabled": bool(gt.get("enabled", True)),
            "totalAnomalies": int(gt.get("totalAnomalies") or 0),
            "suspectedAnomalies": int(gt.get("suspectedAnomalies") or 0),
            "modules": gt.get("modules") or {},
            "checks": checks_out,
        })

    include_hist = bool(include_history)
    return {
        "generatedAt": now(),
        "detailLimit": capped_limit,
        "includeHistory": include_hist,
        "modulesOrder": [{"key": m, "label": MODULE_SHORT_LABELS.get(m, MODULE_LABELS.get(m, m))} for m in MODULES],
        "group": {
            "id": group["id"],
            "name": group["name"],
            "description": group.get("description") or "",
            "enabled": bool(group.get("enabled", True)),
            "effectiveEngine": group.get("effectiveEngine") or "spark_local",
        },
        "kpis": group["kpis"],
        "byModule": group["byModule"],
        "trend": (group.get("trend") or []) if include_hist else [],
        "runs": (group.get("runs") or []) if include_hist else [],
        "tables": tables_out,
    }


def render_group_overview_html(payload: dict[str, Any]) -> tuple[str, str]:
    """Render a zero-dependency standalone interactive offline HTML report and filename."""
    grp = payload.get("group") or {}
    group_name = str(grp.get("name") or f"监控组_{grp.get('id', '')}").strip() or "监控组"
    stamp = datetime.now().strftime("%Y%m%d_%H%M")
    safe_base = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f\s]+', "_", f"{group_name}_监控概览_{stamp}")[:120].strip("_")
    filename = f"{safe_base or 'monitor_group_overview'}.html"

    page_title = html.escape(f"{group_name} · 监控概览报告")
    embedded_json = _safe_json_for_script(payload)

    doc = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{page_title}</title>
<style>
:root {{
  --canvas: #f4f6fa;
  --surface: #ffffff;
  --surface-2: #f8fafc;
  --surface-3: #eef2f7;
  --border: #e5eaf2;
  --border-strong: #d5dde8;
  --ink: #0f172a;
  --ink-2: #334155;
  --muted: #64748b;
  --primary: #2563eb;
  --primary-soft: #eff6ff;
  --primary-border: #bfdbfe;
  --ok: #059669;
  --ok-soft: #ecfdf5;
  --ok-border: #a7f3d0;
  --low: #2563eb;
  --low-soft: #eff6ff;
  --low-border: #bfdbfe;
  --warn: #d97706;
  --warn-soft: #fffbeb;
  --warn-border: #fde68a;
  --bad: #e11d48;
  --bad-soft: #fff1f2;
  --bad-border: #fecdd3;
  --suspected: #64748b;
  --suspected-strong: #475569;
  --suspected-soft: #f1f5f9;
  --suspected-border: #cbd5e1;
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04), 0 1px 3px rgba(15, 23, 42, 0.02);
  --shadow-md: 0 8px 24px rgba(15, 23, 42, 0.08);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}}
* {{ box-sizing: border-box; }}
body {{
  margin: 0;
  background: var(--canvas);
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}}
.wrap {{
  max-width: 1480px;
  margin: 0 auto;
  padding: 20px 24px 48px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}}
.card {{
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px 18px;
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}}
.card-head {{
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}}
.card-head h2 {{
  margin: 0;
  font-size: 14.5px;
  font-weight: 700;
  color: var(--ink);
}}
.card-note {{
  font-size: 11.5px;
  color: var(--muted);
}}
.header-top {{
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}}
.header-title-row {{
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}}
.header-title-row h1 {{
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.01em;
}}
.header-meta {{
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--muted);
  margin-top: 4px;
}}
.btn {{
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 29px;
  padding: 0 11px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  color: var(--ink-2);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.12s, border-color 0.12s, color 0.12s;
}}
.btn:hover {{ background: var(--surface-2); border-color: #94a3b8; color: var(--ink); }}
.btn.primary {{ background: var(--primary); border-color: var(--primary); color: #fff; }}
.btn.primary:hover {{ background: #1d4ed8; }}
.btn:disabled {{ opacity: 0.45; cursor: not-allowed; }}
.badge {{
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  border: 1px solid transparent;
}}
.badge.engine-local {{ background: #eff6ff; color: #1d4ed8; border-color: #dbeafe; font-weight: 500; }}
.badge.engine-remote {{ background: #f5f3ff; color: #6d28d9; border-color: #e9d5ff; font-weight: 500; }}
.badge.passed, .badge.ok {{ background: var(--ok-soft); color: var(--ok); border-color: var(--ok-border); }}
.badge.low {{ background: var(--low-soft); color: var(--low); border-color: var(--low-border); }}
.badge.warn {{ background: var(--warn-soft); color: #b45309; border-color: var(--warn-border); }}
.badge.anomaly, .badge.critical {{ background: var(--bad-soft); color: var(--bad); border-color: var(--bad-border); }}
.badge.suspected {{ background: var(--suspected-soft); color: var(--suspected-strong); border-color: var(--suspected-border); }}
.badge.error, .badge.partial {{ background: var(--warn-soft); color: #b45309; border-color: var(--warn-border); }}
.badge.pending {{ background: var(--surface-3); color: var(--muted); border-color: var(--border); }}
.badge.kind-definite {{ background: #fff7ed; color: #c2410c; border-color: #fed7aa; font-weight: 500; }}
.badge.kind-suspected {{ background: var(--suspected-soft); color: var(--suspected-strong); border-color: var(--suspected-border); font-weight: 500; }}
.tag {{
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 11px;
  background: var(--surface-3);
  color: var(--ink-2);
}}
.kpis {{
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 12px;
}}
.kpi {{
  position: relative;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 15px 18px;
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow: hidden;
}}
.kpi::before {{
  content: "";
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 3px;
  background: transparent;
}}
.kpi.tone-primary::before {{ background: linear-gradient(90deg, #3b82f6, #6366f1); }}
.kpi.tone-ok::before {{ background: linear-gradient(90deg, #10b981, #34d399); }}
.kpi.tone-warn::before {{ background: linear-gradient(90deg, #f59e0b, #fbbf24); }}
.kpi.tone-bad::before {{ background: linear-gradient(90deg, #f43f5e, #fb7185); }}
.kpi.tone-neutral::before {{ background: linear-gradient(90deg, #94a3b8, #cbd5e1); }}
.kpi-label {{ font-size: 12px; font-weight: 500; color: var(--muted); }}
.kpi-val-row {{ display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }}
.kpi-val {{
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
  color: var(--ink);
}}
.kpi-val.primary {{ color: #1d4ed8; }}
.kpi-val.ok {{ color: var(--ok); }}
.kpi-val.warn {{ color: var(--warn); }}
.kpi-val.bad {{ color: var(--bad); }}
.kpi-val.neutral {{ color: var(--suspected-strong); }}
.kpi-bar {{ height: 5px; width: 100%; border-radius: 99px; background: var(--surface-3); overflow: hidden; margin-top: 2px; }}
.kpi-bar-fill {{ height: 100%; border-radius: 99px; background: var(--primary); }}
.kpi-bar-fill.ok {{ background: linear-gradient(90deg, #10b981, #34d399); }}
.kpi-bar-fill.warn {{ background: linear-gradient(90deg, #f59e0b, #fbbf24); }}
.kpi-bar-fill.bad {{ background: linear-gradient(90deg, #f43f5e, #fb7185); }}
.kpi-sub {{ font-size: 11.5px; color: var(--muted); }}
.delta {{
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}}
.delta.up {{ background: var(--bad-soft); color: var(--bad); }}
.delta.down {{ background: var(--ok-soft); color: var(--ok); }}
.delta.flat {{ background: var(--surface-3); color: var(--muted); }}
.table-wrap {{
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
}}
table.mon-table {{
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}}
table.mon-table th, table.mon-table td {{
  padding: 9px 10px;
  border-bottom: 1px solid var(--surface-3);
  text-align: left;
  vertical-align: middle;
}}
table.mon-table th {{
  background: var(--surface-2);
  font-weight: 600;
  font-size: 11.5px;
  color: var(--muted);
  white-space: nowrap;
}}
table.mon-table tbody tr:last-child td {{ border-bottom: 0; }}
table.mon-table tbody tr:hover td {{ background: #f8fafc; }}
.num {{ font-variant-numeric: tabular-nums; }}
.muted {{ color: var(--muted); }}
.small {{ font-size: 11.5px; }}
.table-name {{ font-weight: 650; color: var(--ink); }}
.table-desc {{
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.4;
  max-width: 340px;
  word-break: break-word;
}}
.table-filter-row {{
  margin-top: 3px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-width: 360px;
}}
.filter-chip {{
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10.5px;
  font-family: var(--mono);
  background: var(--surface-2);
  color: var(--ink-2);
  border: 1px solid var(--border);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}}
.filter-chip.group {{
  background: var(--primary-soft);
  color: #1d4ed8;
  border-color: var(--primary-border);
}}
.code-pill {{
  display: inline-block;
  font: 11.5px var(--mono);
  color: var(--ink-2);
  background: var(--surface-2);
  border: 1px solid var(--border);
  padding: 1px 7px;
  border-radius: 5px;
}}
.cell-stack {{ display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }}
.pill {{
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: 99px;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  border: 1px solid transparent;
  cursor: pointer;
  background: transparent;
  white-space: nowrap;
  font-family: inherit;
  transition: border-color 0.12s, transform 0.1s;
}}
.pill:not(:disabled):hover {{ border-color: currentColor; transform: translateY(-0.5px); }}
.pill:disabled {{ cursor: default; }}
.pill.passed, .pill.sev-ok {{ background: var(--ok-soft); color: var(--ok); font-weight: 500; }}
.pill.sev-low {{ background: var(--low-soft); color: var(--low); font-weight: 600; }}
.pill.sev-warn, .pill.error {{ background: var(--warn-soft); color: #b45309; font-weight: 600; }}
.pill.anomaly, .pill.sev-critical {{ background: var(--bad-soft); color: var(--bad); font-weight: 600; }}
.pill.sev-suspected {{ background: var(--suspected-soft); color: var(--suspected-strong); border-color: var(--suspected-border); font-weight: 600; }}
.pill.suspected-sub {{ padding: 2px 7px; font-size: 10.5px; background: var(--suspected-soft); color: var(--suspected-strong); border-color: var(--suspected-border); font-weight: 600; }}
.pill.pending {{ background: var(--surface-3); color: var(--muted); }}
.pill.none {{ color: #cbd5e1; }}
.grid-3 {{
  display: grid;
  grid-template-columns: minmax(280px, 1.05fr) minmax(280px, 1.05fr) minmax(300px, 1.1fr);
  gap: 14px;
}}
.grid-2 {{
  display: grid;
  grid-template-columns: repeat(2, minmax(280px, 1fr));
  gap: 14px;
}}
@media (max-width: 1120px) {{
  .grid-3, .grid-2 {{ grid-template-columns: 1fr; }}
}}
.donut-wrap {{ display: flex; align-items: center; gap: 14px; min-height: 170px; }}
.donut-legend {{ display: flex; flex-direction: column; gap: 7px; flex: 1; min-width: 130px; font-size: 12px; }}
.legend-row {{ display: grid; grid-template-columns: 8px 1fr auto auto; align-items: center; gap: 6px; padding: 3px 4px; border-radius: 5px; }}
.legend-dot {{ width: 8px; height: 8px; border-radius: 50%; }}
.bar-list {{ display: flex; flex-direction: column; gap: 9px; padding: 4px 0; }}
.bar-item {{ display: flex; flex-direction: column; gap: 3px; }}
.bar-item-head {{ display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }}
.bar-track {{ height: 9px; border-radius: 99px; background: var(--surface-3); overflow: hidden; }}
.bar-fill {{ height: 100%; border-radius: 99px; transition: width 0.25s ease; }}
.chart-empty {{
  display: flex; align-items: center; justify-content: center; min-height: 160px;
  color: var(--muted); font-size: 12.5px; border: 1px dashed var(--border);
  border-radius: 8px; background: var(--surface-2);
}}
.svg-tip {{
  position: fixed;
  z-index: 200;
  pointer-events: none;
  background: rgba(15, 23, 42, 0.94);
  color: #f8fafc;
  font-size: 12px;
  padding: 7px 11px;
  border-radius: 7px;
  box-shadow: 0 8px 20px rgba(15, 23, 42, 0.25);
  display: none;
  max-width: 280px;
}}
/* Modal */
.modal-bg {{
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(15, 23, 42, 0.48);
  display: none;
  align-items: flex-start;
  justify-content: center;
  padding: 4vh 16px;
  overflow-y: auto;
}}
.modal-bg.open {{ display: flex; }}
.modal {{
  width: min(1180px, 100%);
  max-height: 92vh;
  background: var(--surface);
  border-radius: 14px;
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.22);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}}
.modal-head {{
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 18px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  flex-wrap: wrap;
}}
.modal-title-group {{ display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }}
.modal-title-group h3 {{ margin: 0; font-size: 15px; font-weight: 700; }}
.modal-body {{
  padding: 16px 18px 20px;
  background: var(--canvas);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}}
.chip-row {{ display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }}
.chip {{
  height: 26px;
  padding: 0 10px;
  border-radius: 99px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink-2);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}}
.chip:hover {{ border-color: var(--primary); color: var(--primary); }}
.chip.on {{ background: var(--primary); border-color: var(--primary); color: #fff; font-weight: 600; }}
.meta-strip {{
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  font-size: 12px;
}}
.meta-pill {{
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--ink-2);
}}
.detail-toolbar {{
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}}
.search-input {{
  height: 29px;
  width: 240px;
  padding: 0 10px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  font: inherit;
  font-size: 12px;
  color: var(--ink);
}}
.search-input:focus {{ outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.1); }}
.detail-table-wrap {{
  max-height: 430px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
}}
table.detail-table {{
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}}
table.detail-table th {{
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--surface-2);
  border-bottom: 1px solid var(--border);
  padding: 7px 9px;
  text-align: left;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
}}
table.detail-table th:hover {{ color: var(--ink); background: #eef2f7; }}
table.detail-table td {{
  padding: 6px 9px;
  border-bottom: 1px solid var(--surface-3);
  max-width: 360px;
  word-break: break-word;
  user-select: text;
}}
table.detail-table tbody tr:hover td {{ background: #f8fafc; }}
.null-val {{ color: #94a3b8; font-style: italic; font-family: var(--mono); font-size: 11px; }}
.err-pre {{
  margin: 0;
  padding: 12px;
  border-radius: 8px;
  background: var(--bad-soft);
  border: 1px solid var(--bad-border);
  color: #991b1b;
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}}
.pager {{
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--muted);
}}
.footer-note {{
  text-align: center;
  font-size: 11.5px;
  color: var(--muted);
  padding-top: 6px;
}}
@media print {{
  body {{ background: #fff; }}
  .no-print {{ display: none !important; }}
  .card, .kpi {{ box-shadow: none; break-inside: avoid; }}
}}
</style>
</head>
<body>
<div class="wrap" id="app"></div>
<div class="modal-bg" id="detail-modal" role="dialog" aria-modal="true" aria-label="异常明细抽屉">
  <div class="modal" id="detail-modal-card"></div>
</div>
<div class="svg-tip" id="svg-tip"></div>
<script id="gd-monitor-report-data" type="application/json">{embedded_json}</script>
<script>
(function () {{
  const dataEl = document.getElementById('gd-monitor-report-data');
  const REPORT = JSON.parse(dataEl ? dataEl.textContent || '{{}}' : '{{}}');
  const app = document.getElementById('app');
  const modalBg = document.getElementById('detail-modal');
  const modalCard = document.getElementById('detail-modal-card');
  const tipEl = document.getElementById('svg-tip');

  const RATIO_MODS = new Set(['missing_value', 'multi_source_diff']);

  function esc(v) {{
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }}

  function fmtTime(iso) {{
    if (!iso) return '—';
    return String(iso).replace('T', ' ').slice(0, 19);
  }}

  function fmtShortTime(iso) {{
    if (!iso) return '—';
    return String(iso).replace('T', ' ').slice(5, 16);
  }}

  function fmtPct(rate) {{
    if (rate == null || Number.isNaN(Number(rate))) return '—';
    const r = Number(rate);
    if (r === 0) return '0%';
    if (r === 1) return '100%';
    if (r > 0 && r < 0.0005) return '<0.1%';
    if (r >= 0.9995 && r < 1) return '>99.9%';
    return (r * 100).toFixed(1) + '%';
  }}

  function fmtRatioText(anom, total, rate) {{
    const r = rate != null ? Number(rate) : (total > 0 ? anom / total : 0);
    return fmtPct(r) + ' (' + Number(anom || 0).toLocaleString() + '/' + Number(total || 0).toLocaleString() + ')';
  }}

  function deltaHtml(delta) {{
    if (delta == null) return '';
    const d = Number(delta);
    if (d === 0) return '<span class="delta flat">持平</span>';
    if (d > 0) return '<span class="delta up">+' + d.toLocaleString() + '</span>';
    return '<span class="delta down">' + d.toLocaleString() + '</span>';
  }}

  function statusBadgeHtml(status, severity) {{
    if (status === 'observed') {{
      if (severity === 'ok') return '<span class="badge passed">正常</span>';
      return '<span class="badge suspected">疑似异常</span>';
    }}
    if (status === 'passed') {{
      if (severity === 'low') return '<span class="badge low">通过 · 轻微</span>';
      return '<span class="badge passed">通过</span>';
    }}
    if (status === 'anomaly') {{
      if (severity === 'warn') return '<span class="badge warn">警告</span>';
      if (severity === 'critical') return '<span class="badge critical">严重</span>';
      return '<span class="badge anomaly">有异常</span>';
    }}
    if (status === 'partial') return '<span class="badge partial">部分失败</span>';
    if (status === 'interrupted') return '<span class="badge error">已中断</span>';
    if (status === 'error' || status === 'failed') return '<span class="badge error">执行失败</span>';
    return '<span class="badge pending">未执行</span>';
  }}

  function kindBadgeHtml(kind, mod) {{
    if (mod === 'primary_key') return '';
    if (kind === 'suspected') return '<span class="badge kind-suspected">疑似异常</span>';
    return '<span class="badge kind-definite">明确异常</span>';
  }}

  function showTip(evt, htmlContent) {{
    tipEl.innerHTML = htmlContent;
    tipEl.style.display = 'block';
    const pad = 12;
    const w = tipEl.offsetWidth || 180;
    const h = tipEl.offsetHeight || 48;
    let left = evt.clientX + 12;
    let top = evt.clientY - h - 10;
    if (left + w > window.innerWidth - pad) left = Math.max(pad, evt.clientX - w - 12);
    if (top < pad) top = evt.clientY + 14;
    tipEl.style.left = left + 'px';
    tipEl.style.top = top + 'px';
  }}

  function hideTip() {{
    tipEl.style.display = 'none';
  }}

  function buildDonutSvg(kpis) {{
    const pending = Math.max(0, (kpis.enabledCheckCount || 0) - (kpis.executedCheckCount || 0));
    const segments = [
      {{ name: '通过', value: kpis.passedChecks || 0, color: '#10b981' }},
      {{ name: '有异常', value: kpis.anomalyChecks || 0, color: '#f43f5e' }},
      {{ name: '执行失败', value: kpis.errorChecks || 0, color: '#f59e0b' }},
    ];
    if ((kpis.observedChecks || 0) > 0) segments.push({{ name: '疑似观察', value: kpis.observedChecks, color: '#94a3b8' }});
    if (pending > 0) segments.push({{ name: '未执行', value: pending, color: '#cbd5e1' }});

    const total = segments.reduce((s, x) => s + x.value, 0);
    const judged = (kpis.passedChecks || 0) + (kpis.anomalyChecks || 0) + (kpis.errorChecks || 0);
    const rateText = judged > 0 ? fmtPct((kpis.passedChecks || 0) / judged) : '—';

    const r = 52;
    const c = 2 * Math.PI * r;
    let offset = 0;
    let arcs = '';
    if (total === 0) {{
      arcs = '<circle cx="68" cy="68" r="' + r + '" fill="none" stroke="#e2e8f0" stroke-width="18" />';
    }} else {{
      for (const seg of segments) {{
        if (seg.value <= 0) continue;
        const dash = (seg.value / total) * c;
        const pct = Math.round((seg.value / total) * 100);
        arcs += '<circle cx="68" cy="68" r="' + r + '" fill="none" stroke="' + seg.color + '" stroke-width="18" '
          + 'stroke-dasharray="' + dash.toFixed(2) + ' ' + (c - dash).toFixed(2) + '" '
          + 'stroke-dashoffset="' + (-offset).toFixed(2) + '" '
          + 'transform="rotate(-90 68 68)" '
          + 'data-tip="' + esc(seg.name + '：' + seg.value.toLocaleString() + ' 项（' + pct + '%）') + '" style="cursor:pointer" />';
        offset += dash;
      }}
    }}

    const legend = segments.map((s) => {{
      const pct = total > 0 ? Math.round((s.value / total) * 100) + '%' : '0%';
      return '<div class="legend-row">'
        + '<span class="legend-dot" style="background:' + s.color + '"></span>'
        + '<span>' + esc(s.name) + '</span>'
        + '<strong class="num">' + s.value.toLocaleString() + '</strong>'
        + '<span class="muted num" style="min-width:32px;text-align:right">' + pct + '</span>'
        + '</div>';
    }}).join('');

    return '<div class="donut-wrap">'
      + '<svg width="136" height="136" viewBox="0 0 136 136" style="flex:none">'
      + arcs
      + '<text x="68" y="64" text-anchor="middle" font-size="18" font-weight="700" fill="#0f172a">' + esc(rateText) + '</text>'
      + '<text x="68" y="81" text-anchor="middle" font-size="11" fill="#64748b">通过率</text>'
      + '</svg>'
      + '<div class="donut-legend">' + legend + '</div>'
      + '</div>';
  }}

  function buildModuleBarsHtml(byModule) {{
    const items = (byModule || []).filter((m) => (m.checkCount || 0) > 0 || (m.totalAnomalies || 0) > 0);
    if (!items.length) return '<div class="chart-empty">暂无已配置校验项</div>';
    const maxVal = Math.max(1, ...items.map((m) => m.totalAnomalies || 0));
    return '<div class="bar-list">' + items.map((m) => {{
      const v = m.totalAnomalies || 0;
      const pct = v > 0 ? Math.max(4, Math.round((v / maxVal) * 100)) : 2;
      const color = v > 0 ? '#f43f5e' : '#10b981';
      return '<div class="bar-item">'
        + '<div class="bar-item-head">'
        + '<span>' + esc(m.label) + ' <span class="muted">(' + (m.checkCount || 0) + ')</span></span>'
        + '<strong class="num" style="color:' + (v > 0 ? '#e11d48' : '#059669') + '">' + v.toLocaleString() + '</strong>'
        + '</div>'
        + '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;background:' + color + '"></div></div>'
        + '</div>';
    }}).join('') + '</div>';
  }}

  function buildTrendSvg(trend) {{
    const pts = trend || [];
    if (!pts.length) return '<div class="chart-empty">暂无历史批次趋势数据</div>';
    const W = 420, H = 186, padL = 44, padR = 16, padT = 18, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxVal = Math.max(1, ...pts.map((p) => Number(p.totalAnomalies || 0)));
    const coords = pts.map((p, i) => {{
      const x = pts.length === 1 ? padL + plotW / 2 : padL + (i / (pts.length - 1)) * plotW;
      const y = padT + plotH - (Number(p.totalAnomalies || 0) / maxVal) * plotH;
      return {{ x, y, p }};
    }});
    const linePath = coords.map((c, i) => (i === 0 ? 'M' : 'L') + c.x.toFixed(1) + ',' + c.y.toFixed(1)).join(' ');
    const areaPath = linePath + ' L' + coords[coords.length - 1].x.toFixed(1) + ',' + (padT + plotH)
      + ' L' + coords[0].x.toFixed(1) + ',' + (padT + plotH) + ' Z';

    const gridLines = [0, 0.5, 1].map((f) => {{
      const y = padT + plotH * (1 - f);
      const val = Math.round(maxVal * f);
      return '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="#e2e8f0" stroke-dasharray="3 3" />'
        + '<text x="' + (padL - 6) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-size="10" fill="#94a3b8">' + val.toLocaleString() + '</text>';
    }}).join('');

    const step = Math.max(1, Math.ceil(coords.length / 5));
    const xLabels = coords.filter((_, i) => i === 0 || i === coords.length - 1 || i % step === 0).map((c) => (
      '<text x="' + c.x.toFixed(1) + '" y="' + (H - 10) + '" text-anchor="middle" font-size="10" fill="#94a3b8">'
      + esc(fmtShortTime(c.p.startedAt)) + '</text>'
    )).join('');

    const dots = coords.map((c) => {{
      const tip = '批次 #' + c.p.runId + ' · ' + fmtShortTime(c.p.startedAt)
        + '<br/>范围：' + (c.p.scopeLabel || '—')
        + '<br/>总异常行：<strong>' + Number(c.p.totalAnomalies || 0).toLocaleString() + '</strong>';
      return '<circle cx="' + c.x.toFixed(1) + '" cy="' + c.y.toFixed(1) + '" r="4" fill="#2563eb" stroke="#fff" stroke-width="2" '
        + 'data-tip="' + esc(tip) + '" style="cursor:pointer" />';
    }}).join('');

    return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:186px;display:block">'
      + '<defs><linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">'
      + '<stop offset="0%" stop-color="#2563eb" stop-opacity="0.22" />'
      + '<stop offset="100%" stop-color="#2563eb" stop-opacity="0.01" />'
      + '</linearGradient></defs>'
      + gridLines
      + (coords.length > 1 ? '<path d="' + areaPath + '" fill="url(#trendGrad)" />' : '')
      + (coords.length > 1 ? '<path d="' + linePath + '" fill="none" stroke="#2563eb" stroke-width="2.2" stroke-linejoin="round" />' : '')
      + dots
      + xLabels
      + '</svg>';
  }}

  function renderMain() {{
    const g = REPORT.group || {{}};
    const k = REPORT.kpis || {{}};
    const mods = REPORT.modulesOrder || [];
    const tables = REPORT.tables || [];
    const includeHistory = REPORT.includeHistory !== false;
    const runs = includeHistory ? (REPORT.runs || []) : [];

    const healthTone = k.healthRate == null ? '' : k.healthRate >= 0.99 ? 'ok' : k.healthRate >= 0.7 ? 'warn' : 'bad';
    const progressW = k.healthRate == null ? 0 : Math.max(0, Math.min(100, Number(k.healthRate) * 100));
    const pendingCnt = Math.max(0, (k.enabledCheckCount || 0) - (k.executedCheckCount || 0));

    const matrixRows = tables.map((t, ti) => {{
      const pks = (t.primaryKeys || []).length ? t.primaryKeys.join(' + ') : '—';
      const cells = mods.map((m) => {{
        const cell = (t.modules || {{}})[m.key] || {{ status: 'none' }};
        const isRatio = RATIO_MODS.has(m.key);
        const isSusOnly = cell.status === 'observed';
        const hasRatio = isRatio && (cell.status === 'passed' || cell.status === 'anomaly' || isSusOnly) && cell.displayTotalRows != null;
        let pillCls = cell.status || 'none';
        if (hasRatio && cell.severity) pillCls = 'sev-' + cell.severity;
        else if (isSusOnly) pillCls = cell.severity === 'suspected' ? 'sev-suspected' : 'sev-ok';

        let text = '—';
        if (cell.status === 'pending') {{
          const pend = Math.max(0, (cell.checkCount || 0) - (cell.executedCount || 0));
          text = (cell.executedCount || 0) > 0 ? pend + '/' + cell.checkCount + ' 待跑' : (cell.checkCount || 0) + ' 待跑';
        }} else if (hasRatio) {{
          text = fmtRatioText(cell.displayAnomalyRows || 0, cell.displayTotalRows || 0, cell.displayRate);
        }} else if (cell.status === 'passed') {{
          text = '✓ 通过';
        }} else if (cell.status === 'anomaly') {{
          text = (cell.anomalyRows || 0) > 0 ? Number(cell.anomalyRows).toLocaleString() + ' 异常' : '空结果异常';
        }} else if (isSusOnly) {{
          text = cell.severity === 'suspected'
            ? ((cell.suspectedAnomalyRows || 0) > 0 ? '疑似 ' + Number(cell.suspectedAnomalyRows).toLocaleString() : '疑似空结果')
            : '✓ 正常';
        }} else if (cell.status === 'error') {{
          text = '执行失败';
        }}

        const hasSusSub = !isSusOnly && (cell.definiteCount || 0) > 0 && (cell.suspectedHitCount || 0) > 0;
        const susSubText = isRatio && cell.suspectedDisplayTotalRows != null
          ? '疑似 ' + fmtPct(cell.suspectedDisplayRate)
          : '疑似 ' + Number(cell.suspectedAnomalyRows || 0).toLocaleString();

        return '<td><div class="cell-stack">'
          + '<button type="button" class="pill ' + esc(pillCls) + '"'
          + (cell.status === 'none' ? ' disabled' : ' data-open-cell="' + ti + ':' + esc(m.key) + ':main"')
          + '>' + esc(text) + '</button>'
          + (hasSusSub
            ? '<button type="button" class="pill suspected-sub" data-open-cell="' + ti + ':' + esc(m.key) + ':sus">' + esc(susSubText) + '</button>'
            : '')
          + '</div></td>';
      }}).join('');

      const fltChips = [];
      if (t.tableFilterSql) fltChips.push('<span class="filter-chip" title="公共前置过滤：WHERE ' + esc(t.tableFilterSql) + '">公共 WHERE ' + esc(t.tableFilterSql) + '</span>');
      if (t.groupFilterSql) fltChips.push('<span class="filter-chip group" title="本组追加过滤（AND 合并）：WHERE ' + esc(t.groupFilterSql) + (t.effectiveFilterSql ? '&#10;最终生效：WHERE ' + esc(t.effectiveFilterSql) : '') + '">组内 AND ' + esc(t.groupFilterSql) + '</span>');

      return '<tr>'
        + '<td>'
        + '<div class="table-name">' + esc(t.datasetName) + '</div>'
        + (t.description ? '<div class="table-desc" title="' + esc(t.description) + '">' + esc(t.description) + '</div>' : '')
        + (fltChips.length ? '<div class="table-filter-row">' + fltChips.join('') + '</div>' : '')
        + '</td>'
        + '<td><code class="code-pill">' + esc(pks) + '</code></td>'
        + cells
        + '<td class="num" style="text-align:right;font-weight:650;color:' + ((t.totalAnomalies || 0) > 0 ? 'var(--bad)' : 'var(--ok)') + '">'
        + Number(t.totalAnomalies || 0).toLocaleString()
        + '</td>'
        + '</tr>';
    }}).join('');

    const runRows = runs.map((r) => {{
      const st = r.status === 'running' ? 'running'
        : r.status === 'interrupted' ? 'interrupted'
        : r.status === 'failed' ? 'error'
        : (r.status === 'partial' || (r.errorChecks || 0) > 0) ? 'partial'
        : (r.failedChecks || 0) > 0 ? 'anomaly' : 'passed';
      const dur = r.elapsedMs != null ? (Number(r.elapsedMs) / 1000).toFixed(1) + 's' : '—';
      return '<tr>'
        + '<td class="num">#' + esc(r.id) + '</td>'
        + '<td><span class="tag">' + (r.triggerType === 'schedule' ? '定时' : '手动') + '</span></td>'
        + '<td>' + esc(r.scopeLabel || '—') + '</td>'
        + '<td>' + statusBadgeHtml(st) + '</td>'
        + '<td class="num">'
        + '<span style="color:#15803d">' + Number(r.passedChecks || 0) + '</span> / '
        + '<span style="color:#dc2626">' + Number(r.failedChecks || 0) + '</span> / '
        + '<span style="color:#d97706">' + Number(r.errorChecks || 0) + '</span>'
        + ((r.observedChecks || 0) > 0 ? ' <span class="muted">· 疑 ' + Number(r.observedChecks) + '</span>' : '')
        + ' （共 ' + Number(r.totalChecks || 0) + '）'
        + '</td>'
        + '<td class="num" style="font-weight:600;color:' + ((r.totalAnomalies || 0) > 0 ? '#dc2626' : '#15803d') + '">'
        + Number(r.totalAnomalies || 0).toLocaleString() + '</td>'
        + '<td class="num small muted">' + esc(dur) + '</td>'
        + '<td class="small muted">' + esc(fmtTime(r.startedAt)) + '</td>'
        + '</tr>';
    }}).join('');

    app.innerHTML = ''
      + '<div class="card">'
      + '  <div class="header-top">'
      + '    <div>'
      + '      <div class="header-title-row">'
      + '        <h1>' + esc(g.name || '监控组概览') + '</h1>'
      + '        <span class="badge ' + (g.effectiveEngine === 'spark_local' ? 'engine-local' : 'engine-remote') + '">'
      +            (g.effectiveEngine === 'spark_local' ? 'Spark Local' : '观远 Spark') + '</span>'
      +          (g.enabled === false ? '<span class="tag">已停用</span>' : '')
      + '      </div>'
      +        (g.description ? '<div class="small muted" style="margin-top:4px">' + esc(g.description) + '</div>' : '')
      + '      <div class="header-meta">'
      + '        <span>最近更新：' + esc(fmtTime(k.lastRunAt)) + '</span>'
      + '        <span>·</span>'
      + '        <span>报告导出时间：' + esc(fmtTime(REPORT.generatedAt)) + '</span>'
      + '        <span>·</span>'
      + '        <span>离线交互报告（每项最多内嵌 ' + Number(REPORT.detailLimit || 0).toLocaleString() + ' 条异常明细）</span>'
      +          (!includeHistory ? '<span>·</span><span>不含历史批次</span>' : '')
      + '      </div>'
      + '    </div>'
      + '    <div class="no-print" style="display:flex;gap:8px">'
      + '      <button type="button" class="btn" id="btn-print">打印 / 存为 PDF</button>'
      + '    </div>'
      + '  </div>'
      + '</div>'
      + '<div class="kpis">'
      + '  <div class="kpi tone-primary">'
      + '    <span class="kpi-label">组内纳管表数</span>'
      + '    <div class="kpi-val-row"><span class="kpi-val primary">' + Number(k.tableCount || 0).toLocaleString() + '</span></div>'
      + '    <div class="kpi-sub">本监控组纳入校验的数据集</div>'
      + '  </div>'
      + '  <div class="kpi">'
      + '    <span class="kpi-label">启用校验项</span>'
      + '    <div class="kpi-val-row"><span class="kpi-val">' + Number(k.enabledCheckCount || 0).toLocaleString() + '</span></div>'
      + '    <div class="kpi-sub">已执行 ' + Number(k.executedCheckCount || 0) + ' · 待执行 ' + pendingCnt + ((k.observedChecks || 0) > 0 ? ' · 疑似观察 ' + k.observedChecks : '') + '</div>'
      + '  </div>'
      + '  <div class="kpi ' + (healthTone ? 'tone-' + healthTone : '') + '">'
      + '    <span class="kpi-label">组内校验通过率</span>'
      + '    <div class="kpi-val-row"><span class="kpi-val ' + healthTone + '">' + esc(fmtPct(k.healthRate)) + '</span></div>'
      +      (k.healthRate != null ? '<div class="kpi-bar"><div class="kpi-bar-fill ' + healthTone + '" style="width:' + progressW.toFixed(1) + '%"></div></div>' : '')
      + '    <div class="kpi-sub">通过 ' + Number(k.passedChecks || 0) + ' · 异常 ' + Number(k.anomalyChecks || 0) + ' · 失败 ' + Number(k.errorChecks || 0) + ((k.observedChecks || 0) > 0 ? '（疑似 ' + k.observedChecks + ' 不计入）' : '') + '</div>'
      + '  </div>'
      + '  <div class="kpi ' + ((k.totalAnomalies || 0) === 0 ? 'tone-ok' : 'tone-bad') + '">'
      + '    <span class="kpi-label">组内明确异常行数</span>'
      + '    <div class="kpi-val-row"><span class="kpi-val ' + ((k.totalAnomalies || 0) === 0 ? 'ok' : 'bad') + '">' + Number(k.totalAnomalies || 0).toLocaleString() + '</span>' + deltaHtml(k.deltaAnomalies) + '</div>'
      + '    <div class="kpi-sub">' + ((k.suspectedAnomalies || 0) > 0 ? '另含疑似观察 ' + Number(k.suspectedAnomalies).toLocaleString() + ' 行（不计入）' : '汇总本组明确校验项最新异常') + '</div>'
      + '  </div>'
      + '</div>'
      + '<div class="card">'
      + '  <div class="card-head">'
      + '    <h2>组内表 × 七类校验健康矩阵</h2>'
      + '    <span class="card-note">点击任意状态胶囊直接在离线报告内查看该校验的异常明细、搜索、复制或导出 CSV</span>'
      + '  </div>'
      +    (tables.length === 0
            ? '<div class="chart-empty">该监控组暂未配置被监控表</div>'
            : '<div class="table-wrap"><table class="mon-table"><thead><tr>'
              + '<th>被监控表</th><th>主键</th>'
              + mods.map((m) => '<th>' + esc(m.label) + '</th>').join('')
              + '<th style="text-align:right">合计异常行</th></tr></thead><tbody>' + matrixRows + '</tbody></table></div>')
      + '</div>'
      + '<div class="' + (includeHistory ? 'grid-3' : 'grid-2') + '">'
      + '  <div class="card"><div class="card-head"><h2>校验健康分布</h2><span class="card-note">按校验项</span></div>' + buildDonutSvg(k) + '</div>'
      + '  <div class="card"><div class="card-head"><h2>各校验类型异常分布</h2><span class="card-note">按最新结果汇总</span></div>' + buildModuleBarsHtml(REPORT.byModule) + '</div>'
      +    (includeHistory
            ? '  <div class="card"><div class="card-head"><h2>本组批次异常趋势</h2><span class="card-note">近 ' + (REPORT.trend || []).length + ' 次批次</span></div>' + buildTrendSvg(REPORT.trend) + '</div>'
            : '')
      + '</div>'
      + (includeHistory
          ? '<div class="card">'
            + '  <div class="card-head"><h2>本组历史执行批次</h2><span class="card-note">共 ' + runs.length + ' 条近期执行记录</span></div>'
            +    (runs.length === 0
                  ? '<div class="chart-empty">暂无历史执行记录</div>'
                  : '<div class="table-wrap"><table class="mon-table"><thead><tr>'
                    + '<th>批次</th><th>触发</th><th>范围</th><th>状态</th><th>校验统计（通/异/错）</th><th>总异常行</th><th>耗时</th><th>开始时间</th>'
                    + '</tr></thead><tbody>' + runRows + '</tbody></table></div>')
            + '</div>'
          : '')
      + '<div class="footer-note">由 datavenue 数据监控导出 · 单文件离线交互报告</div>';

    const printBtn = document.getElementById('btn-print');
    if (printBtn) printBtn.addEventListener('click', () => window.print());

    app.querySelectorAll('[data-tip]').forEach((el) => {{
      el.addEventListener('mousemove', (e) => showTip(e, el.getAttribute('data-tip') || ''));
      el.addEventListener('mouseleave', hideTip);
    }});

    app.querySelectorAll('[data-open-cell]').forEach((btn) => {{
      btn.addEventListener('click', () => {{
        const parts = (btn.getAttribute('data-open-cell') || '').split(':');
        const ti = Number(parts[0]);
        const mod = parts[1];
        const mode = parts[2];
        const tbl = tables[ti];
        if (!tbl) return;
        const cellChecks = (tbl.checks || []).filter((c) => c.enabled && c.module === mod);
        if (!cellChecks.length) return;
        let pick = cellChecks[0];
        if (mode === 'sus') {{
          const sus = cellChecks.filter((c) => c.anomalyKind === 'suspected');
          pick = sus.find((c) => (c.anomalyRows || 0) > 0 || c.emptyFailed) || sus[0] || pick;
        }} else {{
          const defs = cellChecks.filter((c) => c.anomalyKind !== 'suspected');
          const pool = defs.length ? defs : cellChecks;
          pick = pool.find((c) => c.status === 'anomaly' || c.status === 'error')
            || pool.find((c) => c.severity === 'low' || c.severity === 'suspected')
            || pool[0];
        }}
        openDetailModal(tbl, cellChecks, pick.checkId);
      }});
    }});
  }}

  let modalState = null;

  function closeModal() {{
    modalBg.classList.remove('open');
    modalState = null;
  }}

  modalBg.addEventListener('click', (e) => {{
    if (e.target === modalBg) closeModal();
  }});
  document.addEventListener('keydown', (e) => {{
    if (e.key === 'Escape' && modalBg.classList.contains('open')) closeModal();
  }});

  function csvCell(v) {{
    if (v == null) return '';
    const s = String(v);
    return /["\\n\\r,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }}

  function tsvCell(v) {{
    if (v == null) return '';
    return String(v).replace(/\\r?\\n/g, ' ').replace(/\\t/g, ' ');
  }}

  function copyText(text) {{
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {{
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }}
    return fallbackCopy(text);
  }}

  function fallbackCopy(text) {{
    return new Promise((resolve, reject) => {{
      try {{
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) resolve(); else reject(new Error('copy failed'));
      }} catch (err) {{
        reject(err);
      }}
    }});
  }}

  function openDetailModal(tbl, checks, activeCheckId) {{
    modalState = {{
      tbl,
      checks,
      activeCheckId,
      search: '',
      facet: '',
      sortKey: '',
      sortDir: 'asc',
      page: 1,
      pageSize: 100,
    }};
    renderModal();
    modalBg.classList.add('open');
  }}

  function renderModal() {{
    if (!modalState) return;
    const {{ tbl, checks, activeCheckId, search, facet, sortKey, sortDir, pageSize }} = modalState;
    const chk = checks.find((c) => c.checkId === activeCheckId) || checks[0];
    if (!chk) return;

    const cols = chk.detailColumns || [];
    const allRows = chk.detailRows || [];
    const colKeys = cols.map((c) => c.key);
    const facetKey = colKeys.includes('__anomaly_type') ? '__anomaly_type'
      : colKeys.includes('__diff_type') ? '__diff_type'
      : colKeys.includes('__field_name') ? '__field_name'
      : null;

    const facetCounts = new Map();
    if (facetKey) {{
      for (const r of allRows) {{
        const v = String(r[facetKey] == null ? '' : r[facetKey]);
        if (v) facetCounts.set(v, (facetCounts.get(v) || 0) + 1);
      }}
    }}
    const facetEntries = Array.from(facetCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12);

    const q = search.trim().toLowerCase();
    let filtered = allRows.filter((r) => {{
      if (facet && facetKey && String(r[facetKey] == null ? '' : r[facetKey]) !== facet) return false;
      if (!q) return true;
      return Object.values(r).some((v) => v != null && String(v).toLowerCase().includes(q));
    }});

    if (sortKey) {{
      const dir = sortDir === 'desc' ? -1 : 1;
      filtered = filtered.slice().sort((a, b) => {{
        const va = a[sortKey];
        const vb = b[sortKey];
        if (va == null && vb == null) return 0;
        if (va == null) return 1;
        if (vb == null) return -1;
        const na = Number(va), nb = Number(vb);
        if (va !== '' && vb !== '' && Number.isFinite(na) && Number.isFinite(nb)) return (na - nb) * dir;
        return String(va).localeCompare(String(vb), 'zh-CN', {{ numeric: true }}) * dir;
      }});
    }}

    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const curPage = Math.min(Math.max(1, modalState.page), totalPages);
    modalState.page = curPage;
    const slice = filtered.slice((curPage - 1) * pageSize, curPage * pageSize);

    const tabsHtml = checks.length > 1
      ? '<div class="chip-row">' + checks.map((c) => (
          '<button type="button" class="chip' + (c.checkId === chk.checkId ? ' on' : '') + '" data-tab-check="' + c.checkId + '">'
          + esc((c.fieldName ? c.fieldName + ' · ' : '') + c.name)
          + (c.status === 'anomaly' ? ' (' + Number(c.anomalyRows || 0).toLocaleString() + ')' : c.status === 'passed' ? ' ✓' : '')
          + '</button>'
        )).join('') + '</div>'
      : '';

    const facetHtml = facetEntries.length > 1
      ? '<div class="chip-row">'
        + '<button type="button" class="chip' + (!facet ? ' on' : '') + '" data-facet="">全部 (' + allRows.length + ')</button>'
        + facetEntries.map(([val, cnt]) => (
            '<button type="button" class="chip' + (facet === val ? ' on' : '') + '" data-facet="' + esc(val) + '">'
            + esc(val) + ' (' + cnt + ')</button>'
          )).join('')
        + '</div>'
      : '';

    let bodyContent = '';
    if (chk.status === 'error') {{
      bodyContent = '<div class="card"><div class="card-head"><h2>本次校验执行失败</h2></div><pre class="err-pre">' + esc(chk.error || '未知错误') + '</pre></div>';
    }} else if (chk.status === 'pending') {{
      bodyContent = '<div class="card"><div class="chart-empty">该校验项尚未执行</div></div>';
    }} else {{
      const isSus = chk.anomalyKind === 'suspected';
      const detailSection = allRows.length === 0
        ? '<div class="chart-empty">' + (chk.status === 'passed' ? '本次检测全部通过，无异常明细。' : '当前无异常明细样本。') + '</div>'
        : '<div class="detail-toolbar">'
          + '<input type="text" class="search-input" id="modal-search" value="' + esc(search) + '" placeholder="搜索异常明细（主键 / 字段 / 值）" />'
          + '<span class="small muted num" style="margin-left:auto">显示 ' + filtered.length.toLocaleString() + ' / ' + allRows.length.toLocaleString() + ' 条'
          + (chk.detailTruncated ? '（已按导出上限截断，总存储 ' + Number(chk.detailTotalStored || allRows.length).toLocaleString() + ' 条）' : '') + '</span>'
          + '<button type="button" class="btn" id="btn-copy-tsv">复制表格</button>'
          + '<button type="button" class="btn" id="btn-export-csv">导出 CSV</button>'
          + '</div>'
          + facetHtml
          + '<div class="detail-table-wrap"><table class="detail-table"><thead><tr>'
          + '<th style="width:46px">#</th>'
          + cols.map((c) => {{
              const mark = sortKey === c.key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '';
              return '<th data-sort-col="' + esc(c.key) + '">' + esc(c.label) + mark + '</th>';
            }}).join('')
          + '</tr></thead><tbody>'
          + (slice.length === 0
            ? '<tr><td colspan="' + (cols.length + 1) + '" class="muted" style="text-align:center;padding:24px">无符合筛选条件的明细</td></tr>'
            : slice.map((row, idx) => (
                '<tr><td class="num muted">' + ((curPage - 1) * pageSize + idx + 1) + '</td>'
                + cols.map((c) => {{
                    const v = row[c.key];
                    return v == null ? '<td><span class="null-val">NULL</span></td>' : '<td>' + esc(v) + '</td>';
                  }}).join('')
                + '</tr>'
              )).join(''))
          + '</tbody></table></div>'
          + (totalPages > 1
            ? '<div class="pager"><span>第 ' + curPage + ' / ' + totalPages + ' 页</span>'
              + '<div style="display:flex;gap:6px">'
              + '<button type="button" class="btn" id="btn-prev-page"' + (curPage <= 1 ? ' disabled' : '') + '>上一页</button>'
              + '<button type="button" class="btn" id="btn-next-page"' + (curPage >= totalPages ? ' disabled' : '') + '>下一页</button>'
              + '</div></div>'
            : '');

      bodyContent = ''
        + '<div class="kpis">'
        + '  <div class="kpi tone-primary"><span class="kpi-label">有效总行数</span><div class="kpi-val-row"><span class="kpi-val primary">' + Number(chk.totalRows || 0).toLocaleString() + '</span></div></div>'
        + '  <div class="kpi ' + ((chk.anomalyRows || 0) === 0 && !chk.emptyFailed ? 'tone-ok' : isSus ? 'tone-neutral' : 'tone-bad') + '"><span class="kpi-label">' + (isSus ? '疑似命中行数' : '异常行数') + '</span><div class="kpi-val-row"><span class="kpi-val ' + ((chk.anomalyRows || 0) === 0 && !chk.emptyFailed ? 'ok' : isSus ? 'neutral' : 'bad') + '">' + (chk.emptyFailed ? '空结果异常' : Number(chk.anomalyRows || 0).toLocaleString()) + '</span>' + deltaHtml(chk.deltaAnomalies) + '</div></div>'
        + '  <div class="kpi"><span class="kpi-label">异常率</span><div class="kpi-val-row"><span class="kpi-val">' + esc(fmtPct(chk.anomalyRate)) + '</span></div></div>'
        + '</div>'
        + '<div class="card">'
        + '  <div class="card-head"><h2>异常明细探查</h2><span class="card-note">单元格文本支持直接划选复制，或一键复制 TSV 粘贴至 Excel / 飞书</span></div>'
        +    detailSection
        + '</div>';
    }}

    modalCard.innerHTML = ''
      + '<div class="modal-head">'
      + '  <div class="modal-title-group">'
      + '    <h3>' + esc(chk.name) + '</h3>'
      +      kindBadgeHtml(chk.anomalyKind, chk.module)
      +      statusBadgeHtml(chk.status, chk.severity)
      + '    <span class="tag">' + esc(chk.moduleLabel) + '</span>'
      + '  </div>'
      + '  <button type="button" class="btn" id="btn-close-modal">关闭</button>'
      + '</div>'
      + '<div class="modal-body">'
      +    tabsHtml
      + '  <div class="meta-strip">'
      + '    <span class="meta-pill"><span>被监控表</span><strong>' + esc(tbl.datasetName) + '</strong>'
      +        (tbl.description ? '<span class="muted">· ' + esc(tbl.description) + '</span>' : '') + '</span>'
      +      ((tbl.primaryKeys || []).length ? '<span class="meta-pill"><span>主键</span><code class="code-pill">' + esc(tbl.primaryKeys.join(' + ')) + '</code></span>' : '')
      +      (tbl.effectiveFilterSql ? '<span class="meta-pill" title="WHERE ' + esc(tbl.effectiveFilterSql) + '"><span>过滤口径</span><code class="code-pill">WHERE ' + esc(tbl.effectiveFilterSql) + '</code></span>' : '')
      +      (chk.executedAt ? '<span class="meta-pill muted">执行于 ' + esc(fmtTime(chk.executedAt)) + (chk.elapsedMs != null ? '（' + chk.elapsedMs + 'ms）' : '') + '</span>' : '')
      + '  </div>'
      +    bodyContent
      + '</div>';

    const closeBtn = document.getElementById('btn-close-modal');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);

    modalCard.querySelectorAll('[data-tab-check]').forEach((btn) => {{
      btn.addEventListener('click', () => {{
        modalState.activeCheckId = Number(btn.getAttribute('data-tab-check'));
        modalState.search = '';
        modalState.facet = '';
        modalState.sortKey = '';
        modalState.page = 1;
        renderModal();
      }});
    }});

    modalCard.querySelectorAll('[data-facet]').forEach((btn) => {{
      btn.addEventListener('click', () => {{
        const val = btn.getAttribute('data-facet') || '';
        modalState.facet = modalState.facet === val ? '' : val;
        modalState.page = 1;
        renderModal();
      }});
    }});

    modalCard.querySelectorAll('[data-sort-col]').forEach((th) => {{
      th.addEventListener('click', () => {{
        const k = th.getAttribute('data-sort-col') || '';
        if (modalState.sortKey === k) {{
          modalState.sortDir = modalState.sortDir === 'asc' ? 'desc' : 'asc';
        }} else {{
          modalState.sortKey = k;
          modalState.sortDir = 'asc';
        }}
        modalState.page = 1;
        renderModal();
      }});
    }});

    const searchInput = document.getElementById('modal-search');
    if (searchInput) {{
      searchInput.addEventListener('input', (e) => {{
        modalState.search = e.target.value;
        modalState.page = 1;
        const pos = e.target.selectionStart;
        renderModal();
        const nextInput = document.getElementById('modal-search');
        if (nextInput) {{
          nextInput.focus();
          if (pos != null) nextInput.setSelectionRange(pos, pos);
        }}
      }});
    }}

    const copyBtn = document.getElementById('btn-copy-tsv');
    if (copyBtn) {{
      copyBtn.addEventListener('click', () => {{
        const lines = [cols.map((c) => tsvCell(c.label)).join('\\t')];
        for (const row of filtered) lines.push(cols.map((c) => tsvCell(row[c.key])).join('\\t'));
        copyText(lines.join('\\n')).then(() => {{
          copyBtn.textContent = '已复制 ' + filtered.length + ' 行';
          setTimeout(() => {{ copyBtn.textContent = '复制表格'; }}, 1800);
        }}).catch(() => {{
          copyBtn.textContent = '复制失败';
          setTimeout(() => {{ copyBtn.textContent = '复制表格'; }}, 1800);
        }});
      }});
    }}

    const csvBtn = document.getElementById('btn-export-csv');
    if (csvBtn) {{
      csvBtn.addEventListener('click', () => {{
        const lines = [cols.map((c) => csvCell(c.label)).join(',')];
        for (const row of filtered) lines.push(cols.map((c) => csvCell(row[c.key])).join(','));
        const blob = new Blob(['\\ufeff' + lines.join('\\r\\n')], {{ type: 'text/csv;charset=utf-8' }});
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = (chk.name || 'monitor_detail').replace(/[\\\\/:*?"<>|]/g, '_') + '.csv';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }});
    }}

    const prevBtn = document.getElementById('btn-prev-page');
    if (prevBtn) prevBtn.addEventListener('click', () => {{ modalState.page -= 1; renderModal(); }});
    const nextBtn = document.getElementById('btn-next-page');
    if (nextBtn) nextBtn.addEventListener('click', () => {{ modalState.page += 1; renderModal(); }});
  }}

  renderMain();
}})();
</script>
</body>
</html>
"""
    return doc, filename


def export_group_overview_html(
    monitor: MonitorService,
    group_id: int,
    detail_limit: int = DEFAULT_EXPORT_DETAIL_LIMIT,
    include_history: bool = True,
) -> tuple[str, str]:
    payload = build_group_overview_export_payload(
        monitor,
        group_id,
        detail_limit=detail_limit,
        include_history=include_history,
    )
    return render_group_overview_html(payload)
