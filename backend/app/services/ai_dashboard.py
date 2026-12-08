"""AI-generated native HTML/CSS/JS monitoring dashboards for monitor groups."""
from __future__ import annotations

import json
import re
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Any

from .. import deepseek
from ..db import Database, now
from .ai import (
    DEEPSEEK_FLASH_MODEL,
    AiError,
    AiService,
    get_model_display_name,
    normalize_model,
    normalize_reasoning_effort,
)
from .monitor import MODULE_LABELS, MonitorService
from .monitor_sql import MonitorError

SCENE_MONITOR_GROUP_DASHBOARD = "monitor_group_dashboard"
DEFAULT_DETAIL_LIMIT = 500
MAX_DETAIL_LIMIT = 2000
PROMPT_SAMPLE_ROWS_PER_CHECK = 3
PROMPT_CELL_MAX_CHARS = 120
MAX_RECENT_HISTORY_TURNS = 8

DASHBOARD_SYSTEM_PROMPT = """你是一位精通数据监控可视化与原生 Web 前端工程的资深架构师。
你的任务是根据用户需求和指定「监控组」的实时数据结构，生成**纯原生 HTML + CSS + JavaScript** 数据监控看板，要求三段代码严格分离、零外部依赖、视觉精致、交互流畅。

### 一、强约束（必须 100% 遵守）
1. **严格零外部依赖**：
   - 严禁引入任何第三方库或 CDN（严禁 React、Vue、ECharts、Chart.js、Tailwind CDN、FontAwesome、Google Fonts、jQuery 等）。
   - 严禁发起任何外部 HTTP/fetch 网络请求或加载外链图片/样式/脚本。
   - 所有图表（环形图、柱状图、折线/面积图、热力矩阵、进度条等）必须使用**原生 SVG、Canvas 或 CSS/DOM** 自主绘制，并具备悬浮 Tooltip、数值标注、清晰图例与交互筛选能力。
   - 该规范同时保证代码结构与观远原生 HTML 自定义卡片（HTML/CSS/JS 三文件分离、`libs: []`）保持高度一致。
2. **代码严格三分离**：
   - `HTML`：只写 `<body>` 内部语义化结构片段，禁止包含 `<!DOCTYPE>`、`<html>`、`<head>`、`<body>`、`<style>`、`<script>` 标签。
   - `CSS`：只写纯样式规则（不含 `<style>` 标签），使用现代 CSS 变量、Grid/Flex 自适应布局，桌面端与窄屏均可良好排布，避免横向溢出。
   - `JavaScript`：只写纯原生 ES6+ 代码（不含 `<script>` 标签），统一封装在 IIFE 或模块函数内避免污染全局命名空间。
3. **动态数据入口契约（禁止写死监控数据）**：
   - 运行时宿主会在执行你的脚本前注入 `window.GD_MONITOR_DATA` 和 `window.GDMonitor` 对象。
   - 你的 JS **必须**通过如下方式订阅并渲染数据（宿主在初始化及用户点击「刷新监控数据」时都会触发回调）：
     ```js
     (function () {
       function renderDashboard(data) {
         if (!data) return;
         // 使用 data 渲染全部 KPI、图表、健康矩阵与异常明细
       }
       if (window.GDMonitor && typeof window.GDMonitor.onData === 'function') {
         window.GDMonitor.onData(renderDashboard);
       } else if (window.GD_MONITOR_DATA) {
         renderDashboard(window.GD_MONITOR_DATA);
       }
     })();
     ```
   - 所有从数据读取的动态文本渲染到 DOM 时优先使用 `textContent` 或严格的 HTML 转义函数，严禁将未转义业务值直接拼进 `innerHTML`。
   - 必须健壮处理边界情况：0 异常全通过、`healthRate === null`、校验项尚未执行（`status === 'pending'`）、`status === 'error'`、`detailRows` 为空数组、`trend` 少于 2 个点、字段值为 `null` 或超长字符串、`detailTruncated === true` 时展示截断提示。
4. **视觉与交互品质**：
   - 默认采用清晰克制的现代浅色分析型 BI 风格（除非用户明确要求暗黑/大屏等主题）；数字统一使用 `font-variant-numeric: tabular-nums` 并做千分位/百分比格式化。
   - 若数据包含异常明细（`check.detailRows`），鼓励提供交互式筛选（按表、按校验类型、按状态、关键词搜索、点击图表/矩阵联动筛选异常明细表及客户端分页）。
   - 修改已有看板时，**保留用户已确认或手工微调的布局、样式与逻辑**，仅针对用户最新修改要求做精准迭代，并始终输出完整可独立运行的 `html_code`、`css_code`、`js_code`（不要输出省略号或 diff 片段）。

### 二、运行时数据结构说明（`data` / `window.GD_MONITOR_DATA`）
- `data.generatedAt`: string（数据装配时间 ISO 字符串）
- `data.group`: `{ id, name, description, enabled, effectiveEngine }`
- `data.kpis`: `{ tableCount, checkCount, enabledCheckCount, executedCheckCount, passedChecks, anomalyChecks, errorChecks, observedChecks, suspectedChecks, suspectedAnomalies, healthRate (0~1|null), totalAnomalies, deltaAnomalies (number|null), lastRunAt (string|null) }`（注意：`healthRate` 与 `totalAnomalies` 仅统计「明确异常」及执行报错项；「疑似异常」只看情况不判对错，单独统计于 `observedChecks` / `suspectedChecks` / `suspectedAnomalies`）
- `data.byModule`: 数组，每项 `{ module, label, checkCount, executedCount, passedCount, anomalyCount, errorCount, observedCount, suspectedCount, totalAnomalies, suspectedAnomalies }`
- `data.trend`: 历史执行趋势数组（按时间升序），每项 `{ runId, startedAt, scopeLabel, totalChecks, passedChecks, failedChecks, errorChecks, totalAnomalies }`
- `data.tables`: 数组，每张被监控表包含：
  - `groupTableId`, `tableId`, `datasetId`, `datasetName`, `description`, `dirPath`, `primaryKeys: string[]`, `tableFilterSql`, `groupFilterSql`, `effectiveFilterSql`, `enabled`, `totalAnomalies`, `suspectedAnomalies`
  - `modules`: 按 7 类校验键（`primary_key` 主键重复 / `invalid_code` 异常编码 / `format_spec` 填写规范 / `content_logic` 内容逻辑 / `multi_source_diff` 多源差异 / `missing_value` 异常空值 / `custom_sql` 自定义校验）聚合的状态 `{ status ('none'|'pending'|'passed'|'anomaly'|'observed'|'error'), severity ('ok'|'low'|'warn'|'critical'|'suspected'|'error'), checkCount, executedCount, errorCount, anomalyRows, suspectedCheckCount, suspectedHitCount, suspectedAnomalyRows, checkIds }`
  - `fieldStats`: 按字段名映射的规范/异常空值统计（含 `formatSpecKind` / `missingKind` 为 `'definite'|'suspected'`）
  - `checks`: 该表下校验项数组，每项包含：
    - `checkId`, `name`, `module`, `moduleLabel`, `fieldName`, `enabled`, `anomalyKind ('definite'|'suspected')`, `status ('pending'|'passed'|'anomaly'|'observed'|'error')`, `severity ('ok'|'low'|'warn'|'critical'|'suspected'|'error'|null)`（`anomalyKind === 'suspected'` 时只看情况不判对错：0 异常绿色，任何非零异常统一灰色展示）
    - `totalRows`, `anomalyRows`, `anomalyRate (0~1)`, `deltaAnomalies (number|null)`, `executedAt`, `error (string|null)`
    - `summary`: 该模块专属结构化聚合对象（例如 `primary_key` 含 `dupPkGroups`/`dupPkRows`/`nullPkRows`/`checkedRows`/`passRate`；`invalid_code` 含 `checkedRows`/`nullRows`/`invalidDistinct`/`topInvalid`/`passRate`；`format_spec` 含 `byField`/`byChar`/`totalHits`；`missing_value` 含 `fieldMissing`/`completeRate`；`content_logic` 含 `topInvalid`/`passRate`；`multi_source_diff` 含 `matchedRows`/`unmatchedRows`/`diffRows`/`fieldDiffs`；`custom_sql` 含 `totalRows`/`passedRows`/`anomalyRows`/`passRate`/`emptyFailed`）
    - `detailColumns`: `[{ key, label }, ...]`
    - `detailRows`: 对象数组（运行时注入最多 500 条真实异常明细，每条字段与 `detailColumns[].key` 对应；Prompt 上下文中仅展示少量样例行）
    - `detailTotalReturned`: number（当前注入的明细行数）
    - `detailTotalStored`: number（后端保存的总明细样本数）
    - `detailTruncated`: boolean（是否因上限截断）

### 三、输出格式（必须严格按以下 XML 标签输出，标签外不要写任何多余文字）
<dashboard_title>简短中文看板名称（首次生成或需改名时提供，不超过 24 字）</dashboard_title>
<summary>用 1-3 句简明说明本次生成或修改了哪些视图、指标与交互</summary>
<html_code>
<!-- 纯 body 内部 HTML -->
</html_code>
<css_code>
/* 纯 CSS */
</css_code>
<js_code>
// 纯原生 JavaScript
</js_code>"""


def format_sse(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _strip_markdown_fence(text: str) -> str:
    stripped = (text or "").strip()
    m = re.match(r"^```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$", stripped)
    if m:
        return m.group(1).strip()
    return stripped


def _extract_xml_tag(text: str, tag: str) -> str | None:
    m = re.search(rf"<{tag}>([\s\S]*?)</{tag}>", text, flags=re.IGNORECASE)
    if not m:
        return None
    return m.group(1).strip()


def _sanitize_html_fragment(html: str) -> tuple[str, str, str, list[str]]:
    """Ensure HTML contains body-inner markup only; rescue stray inline style/script and strip external CDN tags."""
    cleaned = _strip_markdown_fence(html)
    warnings: list[str] = []
    rescued_css = ""
    rescued_js = ""

    # Strip external CDN scripts/stylesheets to keep dashboard strictly zero-dependency native.
    ext_script_re = re.compile(r"<script\b[^>]*\bsrc\s*=\s*['\"]https?://[^'\"]+['\"][^>]*>[\s\S]*?</script>", re.IGNORECASE)
    if ext_script_re.search(cleaned):
        cleaned = ext_script_re.sub("", cleaned)
        warnings.append("已自动移除外部 CDN script 引用以保持纯原生无依赖")

    ext_link_re = re.compile(r"<link\b[^>]*\bhref\s*=\s*['\"]https?://[^'\"]+['\"][^>]*>", re.IGNORECASE)
    if ext_link_re.search(cleaned):
        cleaned = ext_link_re.sub("", cleaned)
        warnings.append("已自动移除外部 CDN link 引用以保持纯原生无依赖")

    body_match = re.search(r"<body\b[^>]*>([\s\S]*?)</body>", cleaned, flags=re.IGNORECASE)
    if body_match:
        # Also rescue <style> from <head> if model emitted full HTML doc.
        head_match = re.search(r"<head\b[^>]*>([\s\S]*?)</head>", cleaned, flags=re.IGNORECASE)
        if head_match:
            head_styles = re.findall(r"<style\b[^>]*>([\s\S]*?)</style>", head_match.group(1), flags=re.IGNORECASE)
            if head_styles:
                rescued_css = "\n\n".join(s.strip() for s in head_styles if s.strip())
        cleaned = body_match.group(1).strip()

    inline_styles = re.findall(r"<style\b[^>]*>([\s\S]*?)</style>", cleaned, flags=re.IGNORECASE)
    if inline_styles:
        extra_css = "\n\n".join(s.strip() for s in inline_styles if s.strip())
        rescued_css = f"{rescued_css}\n\n{extra_css}".strip() if rescued_css else extra_css
        cleaned = re.sub(r"<style\b[^>]*>[\s\S]*?</style>", "", cleaned, flags=re.IGNORECASE).strip()

    inline_scripts = re.findall(r"<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)</script>", cleaned, flags=re.IGNORECASE)
    if inline_scripts:
        rescued_js = "\n\n".join(s.strip() for s in inline_scripts if s.strip())
        cleaned = re.sub(r"<script\b[^>]*>[\s\S]*?</script>", "", cleaned, flags=re.IGNORECASE).strip()

    return cleaned, rescued_css, rescued_js, warnings


def _sanitize_css(css: str) -> tuple[str, list[str]]:
    cleaned = _strip_markdown_fence(css)
    warnings: list[str] = []
    m = re.match(r"^<style\b[^>]*>([\s\S]*?)</style>$", cleaned, flags=re.IGNORECASE)
    if m:
        cleaned = m.group(1).strip()
    import_re = re.compile(r"@import\s+(?:url\()?['\"]?https?://[^;]+;?", re.IGNORECASE)
    if import_re.search(cleaned):
        cleaned = import_re.sub("", cleaned).strip()
        warnings.append("已自动移除外部 CSS @import 引用")
    return cleaned, warnings


def _sanitize_js(js: str) -> str:
    cleaned = _strip_markdown_fence(js)
    m = re.match(r"^<script\b[^>]*>([\s\S]*?)</script>$", cleaned, flags=re.IGNORECASE)
    if m:
        cleaned = m.group(1).strip()
    return cleaned


def parse_dashboard_code_output(raw_text: str) -> dict[str, Any]:
    """Parse AI response into separated html, css, js, summary, and optional title."""
    text = (raw_text or "").strip()
    if not text:
        raise AiError("AI_INVALID_DASHBOARD_OUTPUT", "AI 返回为空，未能解析看板代码", status=422)

    title = (_extract_xml_tag(text, "dashboard_title") or "").strip()
    summary = (_extract_xml_tag(text, "summary") or "").strip()
    html_raw = _extract_xml_tag(text, "html_code")
    css_raw = _extract_xml_tag(text, "css_code")
    js_raw = _extract_xml_tag(text, "js_code")

    # Fallback 1: fenced markdown code blocks (```html, ```css, ```js / ```javascript)
    if html_raw is None and css_raw is None and js_raw is None:
        html_m = re.search(r"```html\s*\r?\n([\s\S]*?)\r?\n```", text, flags=re.IGNORECASE)
        css_m = re.search(r"```css\s*\r?\n([\s\S]*?)\r?\n```", text, flags=re.IGNORECASE)
        js_m = re.search(r"```(?:javascript|js)\s*\r?\n([\s\S]*?)\r?\n```", text, flags=re.IGNORECASE)
        if html_m:
            html_raw = html_m.group(1)
        if css_m:
            css_raw = css_m.group(1)
        if js_m:
            js_raw = js_m.group(1)

    # Fallback 2: JSON object {"html": "...", "css": "...", "js": "..."}
    if html_raw is None and css_raw is None and js_raw is None:
        candidate = _strip_markdown_fence(text)
        if candidate.startswith("{") and candidate.endswith("}"):
            try:
                obj = json.loads(candidate)
                if isinstance(obj, dict):
                    html_raw = obj.get("html") or obj.get("htmlCode") or obj.get("html_code")
                    css_raw = obj.get("css") or obj.get("cssCode") or obj.get("css_code") or ""
                    js_raw = obj.get("js") or obj.get("javascript") or obj.get("jsCode") or obj.get("js_code") or ""
                    if not summary and isinstance(obj.get("summary"), str):
                        summary = obj["summary"].strip()
                    if not title and isinstance(obj.get("title"), str):
                        title = obj["title"].strip()
            except ValueError:
                pass

    if html_raw is None:
        raise AiError(
            "AI_INVALID_DASHBOARD_OUTPUT",
            "AI 输出缺少 <html_code> 代码块，无法解析为分离的 HTML/CSS/JS 看板，请重试或调高思考强度",
            status=422,
        )

    html, rescued_css, rescued_js, html_warnings = _sanitize_html_fragment(str(html_raw))
    css, css_warnings = _sanitize_css(str(css_raw or ""))
    js = _sanitize_js(str(js_raw or ""))

    if not css and rescued_css:
        css = rescued_css
    if not js and rescued_js:
        js = rescued_js

    if not html.strip():
        raise AiError(
            "AI_INVALID_DASHBOARD_OUTPUT",
            "解析后的 HTML 内容为空，请重新描述需求后再试",
            status=422,
        )

    warnings = html_warnings + css_warnings
    if warnings:
        note = "（" + "；".join(warnings) + "）"
        summary = f"{summary} {note}".strip() if summary else note
    if not summary:
        summary = "已完成看板 HTML / CSS / JavaScript 生成与更新。"
    if title:
        title = re.sub(r"\s+", " ", title).strip()[:60]

    return {
        "title": title or None,
        "summary": summary,
        "html": html,
        "css": css,
        "js": js,
        "warnings": warnings,
    }


def _truncate_cell(value: Any, max_chars: int = PROMPT_CELL_MAX_CHARS) -> Any:
    if isinstance(value, str) and len(value) > max_chars:
        return value[:max_chars] + "…"
    return value


def build_ai_prompt_context(data: dict[str, Any]) -> dict[str, Any]:
    """Create a token-efficient monitor group snapshot for LLM prompting (full summaries + 3 sample detail rows/check)."""
    tables_out: list[dict[str, Any]] = []
    for tbl in data.get("tables") or []:
        checks_out: list[dict[str, Any]] = []
        for chk in tbl.get("checks") or []:
            sample_rows = []
            for row in (chk.get("detailRows") or [])[:PROMPT_SAMPLE_ROWS_PER_CHECK]:
                if isinstance(row, dict):
                    sample_rows.append({k: _truncate_cell(v) for k, v in row.items()})
            checks_out.append({
                "checkId": chk["checkId"],
                "name": chk["name"],
                "module": chk["module"],
                "moduleLabel": chk["moduleLabel"],
                "fieldName": chk["fieldName"],
                "enabled": chk["enabled"],
                "anomalyKind": chk.get("anomalyKind", "definite"),
                "status": chk["status"],
                "severity": chk.get("severity"),
                "totalRows": chk["totalRows"],
                "anomalyRows": chk["anomalyRows"],
                "anomalyRate": chk["anomalyRate"],
                "deltaAnomalies": chk["deltaAnomalies"],
                "executedAt": chk["executedAt"],
                "error": chk["error"],
                "summary": chk["summary"],
                "detailColumns": chk["detailColumns"],
                "detailSampleRows": sample_rows,
                "detailTotalReturnedAtRuntime": chk["detailTotalReturned"],
                "detailTotalStored": chk["detailTotalStored"],
                "detailTruncated": chk["detailTruncated"],
            })
        tables_out.append({
            "groupTableId": tbl["groupTableId"],
            "tableId": tbl["tableId"],
            "datasetId": tbl["datasetId"],
            "datasetName": tbl["datasetName"],
            "description": tbl.get("description") or "",
            "dirPath": tbl["dirPath"],
            "primaryKeys": tbl["primaryKeys"],
            "tableFilterSql": tbl.get("tableFilterSql") or "",
            "groupFilterSql": tbl.get("groupFilterSql") or "",
            "effectiveFilterSql": tbl.get("effectiveFilterSql") or "",
            "enabled": tbl["enabled"],
            "totalAnomalies": tbl["totalAnomalies"],
            "suspectedAnomalies": tbl.get("suspectedAnomalies", 0),
            "modules": tbl["modules"],
            "fieldStats": tbl["fieldStats"],
            "checks": checks_out,
        })

    return {
        "generatedAt": data.get("generatedAt"),
        "group": data.get("group"),
        "kpis": data.get("kpis"),
        "byModule": data.get("byModule"),
        "trend": (data.get("trend") or [])[-15:],
        "tables": tables_out,
    }


def _default_dashboard_name(group_name: str, prompt: str = "") -> str:
    clean_prompt = re.sub(r"\s+", " ", (prompt or "").strip())
    if clean_prompt:
        snippet = clean_prompt[:18] + ("…" if len(clean_prompt) > 18 else "")
        return snippet
    base = (group_name or "监控组").strip()
    return f"{base} · AI 看板"[:60]


class AiDashboardService:
    """Manages AI-generated dashboards, versions, multi-turn chat history, and streaming generation."""

    def __init__(self, db: Database, monitor: MonitorService, ai: AiService):
        self.db = db
        self.monitor = monitor
        self.ai = ai

    def _require_group_row(self, group_id: int) -> dict[str, Any]:
        g = self.db.one("SELECT * FROM monitor_groups WHERE id = ?", (group_id,))
        if not g:
            raise MonitorError("GROUP_NOT_FOUND", "监控组不存在", 404)
        return g

    def _require_dashboard_row(self, dashboard_id: int) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM monitor_group_ai_dashboards WHERE id = ?", (dashboard_id,))
        if not row:
            raise MonitorError("AI_DASHBOARD_NOT_FOUND", "AI 看板不存在", 404)
        return row

    def _compute_dirty(self, row: dict[str, Any], html: str, css: str, js: str) -> bool:
        cur_ver_id = row.get("current_version_id")
        if not cur_ver_id:
            return bool(html.strip() or css.strip() or js.strip())
        ver = self.db.one(
            "SELECT html_code, css_code, js_code FROM monitor_group_ai_dashboard_versions WHERE id = ?",
            (cur_ver_id,),
        )
        if not ver:
            return True
        return (html != ver["html_code"]) or (css != ver["css_code"]) or (js != ver["js_code"])

    def _serialize_summary(self, r: dict[str, Any], version_counts: dict[int, int] | None = None) -> dict[str, Any]:
        did = r["id"]
        v_count = version_counts.get(did, int(r["latest_version_no"] or 0)) if version_counts is not None else int(r["latest_version_no"] or 0)
        return {
            "id": did,
            "groupId": r["group_id"],
            "name": r["name"],
            "description": r["description"],
            "status": r["status"],
            "draftDirty": bool(r["draft_dirty"]),
            "currentVersionId": r["current_version_id"],
            "latestVersionNo": int(r["latest_version_no"] or 0),
            "versionCount": v_count,
            "lastModel": r["last_model"] or DEEPSEEK_FLASH_MODEL,
            "lastModelDisplayName": get_model_display_name(r["last_model"] or DEEPSEEK_FLASH_MODEL),
            "lastReasoningEffort": r["last_reasoning_effort"] or "high",
            "hasCode": bool((r["draft_html"] or "").strip() or (r["draft_css"] or "").strip() or (r["draft_js"] or "").strip()),
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    def _serialize_version(self, r: dict[str, Any], *, include_code: bool = False) -> dict[str, Any]:
        out: dict[str, Any] = {
            "id": r["id"],
            "dashboardId": r["dashboard_id"],
            "versionNo": int(r["version_no"]),
            "note": r["note"],
            "sourceMessageId": r["source_message_id"],
            "model": r["model"],
            "modelDisplayName": get_model_display_name(r["model"]) if r["model"] else None,
            "reasoningEffort": r["reasoning_effort"],
            "htmlLength": len(r["html_code"] or ""),
            "cssLength": len(r["css_code"] or ""),
            "jsLength": len(r["js_code"] or ""),
            "createdAt": r["created_at"],
        }
        if include_code:
            out["html"] = r["html_code"]
            out["css"] = r["css_code"]
            out["js"] = r["js_code"]
        return out

    def _serialize_message(self, r: dict[str, Any]) -> dict[str, Any]:
        try:
            usage = json.loads(r["usage_json"] or "{}")
        except ValueError:
            usage = {}
        try:
            pricing = json.loads(r["pricing_json"] or "{}")
        except ValueError:
            pricing = {}
        elapsed_ms = r["elapsed_ms"]
        return {
            "id": r["id"],
            "dashboardId": r["dashboard_id"],
            "role": r["role"],
            "content": r["content"],
            "reasoningContent": r["reasoning_content"],
            "model": r["model"],
            "modelDisplayName": get_model_display_name(r["model"]) if r["model"] else None,
            "reasoningEffort": r["reasoning_effort"],
            "hasCodeSnapshot": bool((r["html_code"] or "").strip()),
            "elapsedMs": elapsed_ms,
            "elapsedSeconds": round(elapsed_ms / 1000.0, 1) if elapsed_ms is not None else None,
            "usage": usage or None,
            "pricing": pricing or None,
            "aiLogId": r["ai_log_id"],
            "status": r["status"],
            "error": r["error"],
            "createdAt": r["created_at"],
        }

    def build_group_dashboard_data(self, group_id: int, detail_limit: int = DEFAULT_DETAIL_LIMIT) -> dict[str, Any]:
        """Build full live runtime dataset for a monitor group (KPIs, matrix, trends, check summaries & detail rows)."""
        capped_limit = min(max(int(detail_limit), 0), MAX_DETAIL_LIMIT)
        group = self.monitor.get_group(group_id)

        result_ids: list[int] = []
        for gt in group.get("tables") or []:
            for chk in gt.get("checks") or []:
                lr = chk.get("latestResult")
                if lr and lr.get("resultId"):
                    result_ids.append(int(lr["resultId"]))

        result_map: dict[int, dict[str, Any]] = {}
        if result_ids:
            marks = ",".join("?" * len(result_ids))
            rows = self.db.all(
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
                        summary = lr.get("summary") if lr else {}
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
                    "totalRows": int(lr["totalRows"]) if lr else 0,
                    "anomalyRows": int(lr["anomalyRows"]) if lr else 0,
                    "anomalyRate": float(lr["anomalyRate"]) if lr else 0.0,
                    "deltaAnomalies": lr.get("deltaAnomalies") if lr else None,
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
                "fieldStats": gt.get("fieldStats") or {},
                "checks": checks_out,
            })

        return {
            "generatedAt": now(),
            "detailLimit": capped_limit,
            "group": {
                "id": group["id"],
                "name": group["name"],
                "description": group["description"],
                "enabled": group["enabled"],
                "effectiveEngine": group["effectiveEngine"],
            },
            "kpis": group["kpis"],
            "byModule": group["byModule"],
            "trend": group["trend"],
            "tables": tables_out,
        }

    def list_dashboards(self, group_id: int) -> list[dict[str, Any]]:
        self._require_group_row(group_id)
        rows = self.db.all(
            "SELECT * FROM monitor_group_ai_dashboards WHERE group_id = ? "
            "ORDER BY CASE WHEN status = 'saved' THEN 0 ELSE 1 END, updated_at DESC, id DESC",
            (group_id,),
        )
        if not rows:
            return []
        ids = [r["id"] for r in rows]
        marks = ",".join("?" * len(ids))
        v_counts = {
            int(r["dashboard_id"]): int(r["cnt"])
            for r in self.db.all(
                f"SELECT dashboard_id, COUNT(1) AS cnt FROM monitor_group_ai_dashboard_versions "
                f"WHERE dashboard_id IN ({marks}) GROUP BY dashboard_id",
                tuple(ids),
            )
        }
        return [self._serialize_summary(r, v_counts) for r in rows]

    def get_dashboard(self, dashboard_id: int) -> dict[str, Any]:
        row = self._require_dashboard_row(dashboard_id)
        group = self.db.one("SELECT id, name, description FROM monitor_groups WHERE id = ?", (row["group_id"],))
        versions = [
            self._serialize_version(v, include_code=False)
            for v in self.db.all(
                "SELECT * FROM monitor_group_ai_dashboard_versions WHERE dashboard_id = ? ORDER BY version_no DESC",
                (dashboard_id,),
            )
        ]
        messages = [
            self._serialize_message(m)
            for m in self.db.all(
                "SELECT * FROM monitor_group_ai_dashboard_messages WHERE dashboard_id = ? ORDER BY id ASC",
                (dashboard_id,),
            )
        ]
        summary = self._serialize_summary(row, {dashboard_id: len(versions)})
        current_ver = next((v for v in versions if v["id"] == row["current_version_id"]), None)
        return {
            **summary,
            "groupName": group["name"] if group else f"监控组 #{row['group_id']}",
            "currentVersionNo": current_ver["versionNo"] if current_ver else None,
            "draftHtml": row["draft_html"],
            "draftCss": row["draft_css"],
            "draftJs": row["draft_js"],
            "versions": versions,
            "messages": messages,
        }

    def create_dashboard(
        self,
        group_id: int,
        *,
        name: str | None = None,
        description: str = "",
        model: str = DEEPSEEK_FLASH_MODEL,
        reasoning_effort: str = "high",
    ) -> dict[str, Any]:
        g = self._require_group_row(group_id)
        resolved_model = normalize_model(model)
        _, effort = normalize_reasoning_effort(reasoning_effort)
        clean_name = (name or "").strip() or _default_dashboard_name(g["name"])
        stamp = now()
        new_id = self.db.execute(
            "INSERT INTO monitor_group_ai_dashboards("
            "group_id, name, description, status, draft_html, draft_css, draft_js, draft_dirty, "
            "current_version_id, latest_version_no, last_model, last_reasoning_effort, created_at, updated_at"
            ") VALUES (?, ?, ?, 'draft', '', '', '', 0, NULL, 0, ?, ?, ?, ?)",
            (group_id, clean_name[:80], description.strip(), resolved_model, effort, stamp, stamp),
        )
        return self.get_dashboard(new_id)

    def update_dashboard(self, dashboard_id: int, data: dict[str, Any]) -> dict[str, Any]:
        row = self._require_dashboard_row(dashboard_id)
        name = row["name"]
        if "name" in data and data["name"] is not None:
            cleaned_name = str(data["name"]).strip()
            if not cleaned_name:
                raise MonitorError("INVALID_NAME", "看板名称不能为空", 400)
            name = cleaned_name[:80]
        description = str(data["description"]).strip() if "description" in data and data["description"] is not None else row["description"]
        html = str(data["draftHtml"]) if "draftHtml" in data and data["draftHtml"] is not None else row["draft_html"]
        css = str(data["draftCss"]) if "draftCss" in data and data["draftCss"] is not None else row["draft_css"]
        js = str(data["draftJs"]) if "draftJs" in data and data["draftJs"] is not None else row["draft_js"]

        last_model = row["last_model"]
        if "lastModel" in data and data["lastModel"] is not None:
            last_model = normalize_model(str(data["lastModel"]))
        last_effort = row["last_reasoning_effort"]
        if "lastReasoningEffort" in data and data["lastReasoningEffort"] is not None:
            _, last_effort = normalize_reasoning_effort(str(data["lastReasoningEffort"]))

        dirty = self._compute_dirty(row, html, css, js)
        self.db.execute(
            "UPDATE monitor_group_ai_dashboards SET "
            "name = ?, description = ?, draft_html = ?, draft_css = ?, draft_js = ?, draft_dirty = ?, "
            "last_model = ?, last_reasoning_effort = ?, updated_at = ? WHERE id = ?",
            (name, description, html, css, js, int(dirty), last_model, last_effort, now(), dashboard_id),
        )
        return self.get_dashboard(dashboard_id)

    def delete_dashboard(self, dashboard_id: int) -> None:
        self._require_dashboard_row(dashboard_id)
        with self.db.conn() as c:
            c.execute("DELETE FROM monitor_group_ai_dashboard_messages WHERE dashboard_id = ?", (dashboard_id,))
            c.execute("DELETE FROM monitor_group_ai_dashboard_versions WHERE dashboard_id = ?", (dashboard_id,))
            c.execute("DELETE FROM monitor_group_ai_dashboards WHERE id = ?", (dashboard_id,))

    def save_version(
        self,
        dashboard_id: int,
        *,
        name: str | None = None,
        note: str = "",
        html: str | None = None,
        css: str | None = None,
        js: str | None = None,
    ) -> dict[str, Any]:
        row = self._require_dashboard_row(dashboard_id)
        final_html = row["draft_html"] if html is None else str(html)
        final_css = row["draft_css"] if css is None else str(css)
        final_js = row["draft_js"] if js is None else str(js)

        if not (final_html.strip() or final_css.strip() or final_js.strip()):
            raise MonitorError("EMPTY_DASHBOARD", "当前看板还没有生成代码，无法保存版本", 400)

        final_name = row["name"]
        if name is not None:
            cleaned = name.strip()
            if not cleaned:
                raise MonitorError("INVALID_NAME", "看板名称不能为空", 400)
            final_name = cleaned[:80]

        latest_assistant = self.db.one(
            "SELECT id, model, reasoning_effort FROM monitor_group_ai_dashboard_messages "
            "WHERE dashboard_id = ? AND role = 'assistant' AND status = 'ok' ORDER BY id DESC LIMIT 1",
            (dashboard_id,),
        )
        next_version_no = int(row["latest_version_no"] or 0) + 1
        stamp = now()

        with self.db.conn() as c:
            cur = c.execute(
                "INSERT INTO monitor_group_ai_dashboard_versions("
                "dashboard_id, version_no, note, html_code, css_code, js_code, source_message_id, model, reasoning_effort, created_at"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    dashboard_id,
                    next_version_no,
                    (note or "").strip()[:300],
                    final_html,
                    final_css,
                    final_js,
                    latest_assistant["id"] if latest_assistant else None,
                    (latest_assistant["model"] if latest_assistant else None) or row["last_model"],
                    (latest_assistant["reasoning_effort"] if latest_assistant else None) or row["last_reasoning_effort"],
                    stamp,
                ),
            )
            ver_id = cur.lastrowid
            c.execute(
                "UPDATE monitor_group_ai_dashboards SET "
                "name = ?, status = 'saved', draft_html = ?, draft_css = ?, draft_js = ?, draft_dirty = 0, "
                "current_version_id = ?, latest_version_no = ?, updated_at = ? WHERE id = ?",
                (final_name, final_html, final_css, final_js, ver_id, next_version_no, stamp, dashboard_id),
            )

        return self.get_dashboard(dashboard_id)

    def get_version(self, dashboard_id: int, version_id: int) -> dict[str, Any]:
        self._require_dashboard_row(dashboard_id)
        ver = self.db.one(
            "SELECT * FROM monitor_group_ai_dashboard_versions WHERE id = ? AND dashboard_id = ?",
            (version_id, dashboard_id),
        )
        if not ver:
            raise MonitorError("VERSION_NOT_FOUND", "指定看板版本不存在", 404)
        return self._serialize_version(ver, include_code=True)

    def restore_version(self, dashboard_id: int, version_id: int) -> dict[str, Any]:
        self._require_dashboard_row(dashboard_id)
        ver = self.db.one(
            "SELECT * FROM monitor_group_ai_dashboard_versions WHERE id = ? AND dashboard_id = ?",
            (version_id, dashboard_id),
        )
        if not ver:
            raise MonitorError("VERSION_NOT_FOUND", "指定看板版本不存在", 404)
        self.db.execute(
            "UPDATE monitor_group_ai_dashboards SET "
            "draft_html = ?, draft_css = ?, draft_js = ?, draft_dirty = 0, current_version_id = ?, updated_at = ? "
            "WHERE id = ?",
            (ver["html_code"], ver["css_code"], ver["js_code"], version_id, now(), dashboard_id),
        )
        return self.get_dashboard(dashboard_id)

    def restore_message(self, dashboard_id: int, message_id: int) -> dict[str, Any]:
        row = self._require_dashboard_row(dashboard_id)
        msg = self.db.one(
            "SELECT * FROM monitor_group_ai_dashboard_messages WHERE id = ? AND dashboard_id = ? AND role = 'assistant'",
            (message_id, dashboard_id),
        )
        if not msg or not (msg["html_code"] or "").strip():
            raise MonitorError("MESSAGE_SNAPSHOT_NOT_FOUND", "该对话轮次没有可恢复的代码快照", 404)
        html = msg["html_code"] or ""
        css = msg["css_code"] or ""
        js = msg["js_code"] or ""
        dirty = self._compute_dirty(row, html, css, js)
        self.db.execute(
            "UPDATE monitor_group_ai_dashboards SET "
            "draft_html = ?, draft_css = ?, draft_js = ?, draft_dirty = ?, updated_at = ? WHERE id = ?",
            (html, css, js, int(dirty), now(), dashboard_id),
        )
        return self.get_dashboard(dashboard_id)

    def _build_generation_messages(
        self,
        dashboard_row: dict[str, Any],
        prompt: str,
        prompt_context: dict[str, Any],
        current_html: str,
        current_css: str,
        current_js: str,
    ) -> list[dict[str, str]]:
        # Stable prefix: system prompt + monitor group snapshot -> maximizes DeepSeek prefix cache hits across turns.
        context_json = json.dumps(prompt_context, ensure_ascii=False)
        messages: list[dict[str, str]] = [
            {"role": "system", "content": DASHBOARD_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": (
                    "以下是当前监控组的实时数据结构与最新监控结果上下文（运行时 `window.GD_MONITOR_DATA` 完整包含全部表、校验汇总、"
                    "趋势和最多 500 条/项的 `detailRows`；本上下文为节省 Token 仅展示每项校验前 3 条 `detailSampleRows` 样例）：\n"
                    f"```json\n{context_json}\n```"
                ),
            },
            {
                "role": "assistant",
                "content": "已理解该监控组的表结构、校验模块、汇总指标与明细字段契约，将严格基于 `window.GDMonitor.onData(renderDashboard)` 编写纯原生分离的 HTML / CSS / JavaScript 看板代码。",
            },
        ]

        # Compact conversation history (exclude bulky historical code to avoid context bloat)
        history_rows = self.db.all(
            "SELECT role, content, status FROM monitor_group_ai_dashboard_messages "
            "WHERE dashboard_id = ? AND status = 'ok' ORDER BY id ASC",
            (dashboard_row["id"],),
        )
        if history_rows:
            recent = history_rows[-(MAX_RECENT_HISTORY_TURNS * 2):]
            for h in recent:
                content = (h["content"] or "").strip()
                if content:
                    messages.append({"role": h["role"], "content": content[:800]})

        has_existing_code = bool(current_html.strip() or current_css.strip() or current_js.strip())
        if has_existing_code:
            user_turn = (
                "以下是当前工作区最新的三段代码（可能包含用户手工微调，请在此基础上精准修改，保持未要求改动的部分稳定，并输出修改后的完整三段代码）：\n"
                f"<current_html>\n{current_html}\n</current_html>\n"
                f"<current_css>\n{current_css}\n</current_css>\n"
                f"<current_js>\n{current_js}\n</current_js>\n\n"
                f"用户最新修改需求：\n{prompt}"
            )
        else:
            user_turn = (
                f"请根据上述监控组数据和以下用户需求，首次生成一套完整的原生 HTML + CSS + JavaScript 监控看板：\n{prompt}"
            )

        messages.append({"role": "user", "content": user_turn})
        return messages

    def validate_generate_request(
        self,
        dashboard_id: int,
        *,
        prompt: str,
        model: str,
        reasoning_effort: str,
    ) -> tuple[dict[str, Any], str, str]:
        row = self._require_dashboard_row(dashboard_id)
        if not (prompt or "").strip():
            raise AiError("INVALID_PROMPT", "请输入看板生成或修改需求", status=400)
        resolved_model = normalize_model(model)
        _, effort = normalize_reasoning_effort(reasoning_effort)
        if not deepseek.get_credentials(self.db).get("apiKey"):
            raise AiError(
                "DEEPSEEK_NOT_CONFIGURED",
                "尚未配置 DeepSeek API Key，请先前往顶部「凭证管理」页面配置并保存",
                status=400,
            )
        return row, resolved_model, effort

    async def stream_generate(
        self,
        dashboard_id: int,
        *,
        prompt: str,
        model: str = DEEPSEEK_FLASH_MODEL,
        reasoning_effort: str = "high",
        current_html: str | None = None,
        current_css: str | None = None,
        current_js: str | None = None,
        now_dt: datetime | None = None,
    ) -> AsyncIterator[str]:
        """SSE async generator for creating or iterating a monitor group AI dashboard."""
        row, resolved_model, effort = self.validate_generate_request(
            dashboard_id,
            prompt=prompt,
            model=model,
            reasoning_effort=reasoning_effort,
        )
        clean_prompt = prompt.strip()

        # Sync any unsaved manual Monaco edits before running AI iteration.
        working_html = row["draft_html"] if current_html is None else str(current_html)
        working_css = row["draft_css"] if current_css is None else str(current_css)
        working_js = row["draft_js"] if current_js is None else str(current_js)
        is_first_gen = not bool(working_html.strip() or working_css.strip() or working_js.strip())

        stamp = now()
        self.db.execute(
            "UPDATE monitor_group_ai_dashboards SET "
            "draft_html = ?, draft_css = ?, draft_js = ?, last_model = ?, last_reasoning_effort = ?, updated_at = ? "
            "WHERE id = ?",
            (working_html, working_css, working_js, resolved_model, effort, stamp, dashboard_id),
        )

        # Record user turn before calling LLM so the prompt stays traceable even on error.
        self.db.execute(
            "INSERT INTO monitor_group_ai_dashboard_messages("
            "dashboard_id, role, content, model, reasoning_effort, status, created_at"
            ") VALUES (?, 'user', ?, ?, ?, 'ok', ?)",
            (dashboard_id, clean_prompt, resolved_model, effort, stamp),
        )

        yield format_sse("status", {
            "stage": "preparing",
            "message": "正在汇总监控组最新结果并构造上下文…",
            "sections": {"html": False, "css": False, "js": False},
        })

        try:
            full_data = self.build_group_dashboard_data(row["group_id"])
            prompt_context = build_ai_prompt_context(full_data)
            llm_messages = self._build_generation_messages(
                row,
                clean_prompt,
                prompt_context,
                working_html,
                working_css,
                working_js,
            )

            stage_sent = "preparing"
            content_buf: list[str] = []
            reasoning_chars = 0
            content_chars = 0
            last_progress_chars = 0
            sections = {"html": False, "css": False, "js": False}
            final_result: dict[str, Any] | None = None

            async for evt in self.ai.stream_chat_completion(
                llm_messages,
                scene=SCENE_MONITOR_GROUP_DASHBOARD,
                model=resolved_model,
                reasoning_effort=effort,
                temperature=0.2,
                now_dt=now_dt,
            ):
                etype = evt["type"]
                if etype == "reasoning_delta":
                    delta = evt["delta"]
                    reasoning_chars += len(delta)
                    if stage_sent != "thinking":
                        stage_sent = "thinking"
                        yield format_sse("status", {
                            "stage": "thinking",
                            "message": f"{get_model_display_name(resolved_model)} 深度思考中…",
                            "sections": sections,
                        })
                    yield format_sse("reasoning", {"delta": delta})
                elif etype == "content_delta":
                    delta = evt["delta"]
                    content_buf.append(delta)
                    content_chars += len(delta)
                    joined = "".join(content_buf)
                    new_sections = {
                        "html": "<html_code>" in joined.lower() or "```html" in joined.lower(),
                        "css": "<css_code>" in joined.lower() or "```css" in joined.lower(),
                        "js": "<js_code>" in joined.lower() or "```js" in joined.lower() or "```javascript" in joined.lower(),
                    }
                    section_changed = new_sections != sections
                    sections = new_sections
                    if stage_sent != "generating" or section_changed:
                        stage_sent = "generating"
                        active_part = "JavaScript" if sections["js"] else "CSS" if sections["css"] else "HTML" if sections["html"] else "看板结构"
                        yield format_sse("status", {
                            "stage": "generating",
                            "message": f"正在生成 {active_part} 代码…",
                            "sections": sections,
                        })
                    if section_changed or (content_chars - last_progress_chars >= 260):
                        last_progress_chars = content_chars
                        yield format_sse("progress", {
                            "contentChars": content_chars,
                            "reasoningChars": reasoning_chars,
                            "sections": sections,
                        })
                elif etype == "completed":
                    final_result = evt["result"]

            if final_result is None:
                raise AiError("DEEPSEEK_EMPTY_CONTENT", "DeepSeek 流式响应未正常结束", status=502)

            yield format_sse("status", {
                "stage": "parsing",
                "message": "正在解析分离 HTML / CSS / JavaScript 代码…",
                "sections": {"html": True, "css": True, "js": True},
            })

            parsed = parse_dashboard_code_output(final_result["content"])

            yield format_sse("status", {
                "stage": "saving",
                "message": "正在保存工作区草稿…",
                "sections": {"html": True, "css": True, "js": True},
            })

            # Auto-name untitled draft on first generation if AI suggested a clean title.
            next_name = row["name"]
            if is_first_gen and row["status"] == "draft":
                if parsed["title"]:
                    next_name = parsed["title"][:80]
                elif row["name"].endswith("· AI 看板"):
                    next_name = _default_dashboard_name("", clean_prompt)

            dirty = self._compute_dirty(row, parsed["html"], parsed["css"], parsed["js"])
            done_stamp = now()
            with self.db.conn() as c:
                cur = c.execute(
                    "INSERT INTO monitor_group_ai_dashboard_messages("
                    "dashboard_id, role, content, reasoning_content, model, reasoning_effort, "
                    "html_code, css_code, js_code, elapsed_ms, usage_json, pricing_json, ai_log_id, status, created_at"
                    ") VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?)",
                    (
                        dashboard_id,
                        parsed["summary"],
                        final_result.get("reasoningContent"),
                        final_result["model"],
                        final_result["reasoningEffort"],
                        parsed["html"],
                        parsed["css"],
                        parsed["js"],
                        final_result["elapsedMs"],
                        json.dumps(final_result["usage"], ensure_ascii=False),
                        json.dumps(final_result["pricing"], ensure_ascii=False),
                        final_result["logId"],
                        done_stamp,
                    ),
                )
                assistant_msg_id = cur.lastrowid
                c.execute(
                    "UPDATE monitor_group_ai_dashboards SET "
                    "name = ?, draft_html = ?, draft_css = ?, draft_js = ?, draft_dirty = ?, "
                    "last_model = ?, last_reasoning_effort = ?, updated_at = ? WHERE id = ?",
                    (
                        next_name,
                        parsed["html"],
                        parsed["css"],
                        parsed["js"],
                        int(dirty),
                        final_result["model"],
                        final_result["reasoningEffort"],
                        done_stamp,
                        dashboard_id,
                    ),
                )

            updated_dashboard = self.get_dashboard(dashboard_id)
            assistant_msg = next((m for m in updated_dashboard["messages"] if m["id"] == assistant_msg_id), None)
            yield format_sse("done", {
                "dashboard": updated_dashboard,
                "message": assistant_msg,
                "result": {
                    "model": final_result["model"],
                    "modelDisplayName": final_result["modelDisplayName"],
                    "reasoningEffort": final_result["reasoningEffort"],
                    "elapsedMs": final_result["elapsedMs"],
                    "elapsedSeconds": final_result["elapsedSeconds"],
                    "usage": final_result["usage"],
                    "pricing": final_result["pricing"],
                    "logId": final_result["logId"],
                },
            })
        except (AiError, MonitorError) as e:
            self.db.execute(
                "INSERT INTO monitor_group_ai_dashboard_messages("
                "dashboard_id, role, content, model, reasoning_effort, status, error, created_at"
                ") VALUES (?, 'assistant', ?, ?, ?, 'error', ?, ?)",
                (dashboard_id, e.message, resolved_model, effort, e.message, now()),
            )
            yield format_sse("error", {
                "code": e.code,
                "message": e.message,
                "dashboard": self.get_dashboard(dashboard_id),
            })
        except Exception as e:
            msg = f"生成 AI 看板时发生未预期错误：{e}"
            self.db.execute(
                "INSERT INTO monitor_group_ai_dashboard_messages("
                "dashboard_id, role, content, model, reasoning_effort, status, error, created_at"
                ") VALUES (?, 'assistant', ?, ?, ?, 'error', ?, ?)",
                (dashboard_id, msg, resolved_model, effort, msg, now()),
            )
            yield format_sse("error", {
                "code": "AI_DASHBOARD_INTERNAL_ERROR",
                "message": msg,
                "dashboard": self.get_dashboard(dashboard_id),
            })
