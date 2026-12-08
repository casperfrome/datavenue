import json

import pytest
import respx

from backend.app.db import now
from backend.app.services import ai as ai_mod
from backend.app.services.ai_dashboard import parse_dashboard_code_output


def _build_sse_stream_body(chunks: list[dict]) -> bytes:
    lines = [f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks]
    lines.append("data: [DONE]\n\n")
    return "".join(lines).encode("utf-8")


def _parse_sse_response(raw_text: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    for block in raw_text.strip().split("\n\n"):
        if not block.strip():
            continue
        event_name = "message"
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].strip())
        if data_lines:
            events.append((event_name, json.loads("\n".join(data_lines))))
    return events


def _seed_group_with_results(client, mock):
    mock.get("/api/data-source/ds1").respond(json={
        "dsId": "ds1",
        "name": "订单表",
        "displayType": "SQLSERVER",
        "dirPath": [{"dirName": "根目录"}, {"dirName": "销售"}],
        "columns": [
            {"name": "order_no", "fdType": "STRING", "annotation": "订单号"},
            {"name": "channel", "fdType": "STRING", "annotation": "渠道"},
        ],
        "utime": "2026-12-01 09:00:00",
    })
    group = client.post("/api/monitor/groups", json={"name": "订单质量测试组", "description": "核心订单质量监控"}).json()
    tbl = client.post("/api/monitor/tables", json={"datasetId": "ds1", "primaryKeys": ["order_no"]}).json()
    group = client.post(f"/api/monitor/groups/{group['id']}/tables", json={"tableId": tbl["id"]}).json()
    gt_id = group["tables"][0]["id"]
    group = client.post(
        f"/api/monitor/groups/{group['id']}/tables/{gt_id}/checks",
        json={
            "module": "missing_value",
            "name": "订单表 · 缺失值监控",
            "anomalyKind": "definite",
            "config": {"selectedFields": ["channel"]},
        },
    ).json()
    check_id = group["tables"][0]["checks"][0]["id"]

    # Insert one finished group run + check result directly into SQLite for deterministic data verification.
    db = client.app.state.db
    stamp = now()
    run_id = db.execute(
        "INSERT INTO monitor_group_runs("
        "group_id, group_name, trigger_type, scope_label, status, total_checks, done_checks, "
        "passed_checks, failed_checks, error_checks, total_anomalies, started_at, finished_at, elapsed_ms"
        ") VALUES (?, ?, 'manual', '全组', 'succeeded', 1, 1, 0, 1, 0, 12, ?, ?, 150)",
        (group["id"], group["name"], stamp, stamp),
    )
    detail_rows = [
        {"__pk_value": f"ORD-{i:04d}", "__missing_count": 1, "__missing_fields": "channel", "channel": None}
        for i in range(1, 13)
    ]
    db.execute(
        "INSERT INTO monitor_group_check_results("
        "run_id, group_id, group_table_id, check_id, check_name, module, field_name, table_id, dataset_id, dataset_name, "
        "engine_used, status, total_rows, anomaly_rows, anomaly_rate, summary_json, detail_columns_json, detail_rows_json, "
        "detail_truncated, summary_sql, detail_sql, snapshot_info_json, elapsed_ms, executed_at"
        ") VALUES (?, ?, ?, ?, '订单表 · 缺失值监控', 'missing_value', '', ?, 'ds1', '订单表', "
        "'spark_local', 'anomaly', 40, 12, 0.30, ?, ?, ?, 0, '', '', '{}', 120, ?)",
        (
            run_id,
            group["id"],
            gt_id,
            check_id,
            tbl["id"],
            json.dumps({
                "totalRows": 40,
                "anomalyRows": 12,
                "completeRows": 28,
                "completeRate": 0.70,
                "fieldMissing": [{"field": "channel", "label": "channel", "count": 12, "rate": 0.30}],
            }, ensure_ascii=False),
            json.dumps([
                {"key": "__pk_value", "label": "主键值"},
                {"key": "__missing_fields", "label": "缺失字段"},
            ], ensure_ascii=False),
            json.dumps(detail_rows, ensure_ascii=False),
            stamp,
        ),
    )
    return group


def test_parse_dashboard_code_output_variants():
    # 1. Standard XML tags
    xml_out = """
<dashboard_title>订单健康总览</dashboard_title>
<summary>生成 KPI 卡片与异常明细表。</summary>
<html_code>
<main class="dash"><h1>订单监控</h1><div id="kpi"></div></main>
</html_code>
<css_code>
.dash { padding: 16px; }
</css_code>
<js_code>
window.GDMonitor.onData(function(d){ document.getElementById('kpi').textContent = String(d.kpis.totalAnomalies); });
</js_code>
"""
    parsed = parse_dashboard_code_output(xml_out)
    assert parsed["title"] == "订单健康总览"
    assert parsed["summary"] == "生成 KPI 卡片与异常明细表。"
    assert "<main class=\"dash\">" in parsed["html"]
    assert ".dash { padding: 16px; }" == parsed["css"]
    assert "GDMonitor.onData" in parsed["js"]

    # 2. Strips accidental CDN tags and unwraps full HTML document + markdown fences
    wrapped = """
<html_code>
```html
<!DOCTYPE html><html><head><script src="https://cdn.example.com/echarts.min.js"></script><style>.x{color:red}</style></head>
<body><div id="app">hi</div></body></html>
```
</html_code>
<css_code></css_code>
<js_code>
```js
<script>console.log('ok')</script>
```
</js_code>
"""
    p2 = parse_dashboard_code_output(wrapped)
    assert p2["html"] == '<div id="app">hi</div>'
    assert p2["css"] == ".x{color:red}"
    assert p2["js"] == "console.log('ok')"
    assert p2["warnings"]

    # 3. Fallback fenced blocks without XML
    fenced = """
```html
<section id="root"></section>
```
```css
#root { display: grid; }
```
```javascript
window.GDMonitor.onData(() => {});
```
"""
    p3 = parse_dashboard_code_output(fenced)
    assert p3["html"] == '<section id="root"></section>'
    assert p3["css"] == "#root { display: grid; }"
    assert "GDMonitor" in p3["js"]

    # 4. Missing HTML fails with 422 AiError
    with pytest.raises(ai_mod.AiError) as exc:
        parse_dashboard_code_output("这里只有文字没有代码")
    assert exc.value.code == "AI_INVALID_DASHBOARD_OUTPUT"
    assert exc.value.status == 422


def test_ai_dashboard_models_and_group_data_endpoint(client, mock):
    models = client.get("/api/monitor/ai-dashboard/models").json()
    assert models["defaultModel"] == "deepseek-flash"
    assert models["defaultReasoningEffort"] == "high"
    assert len(models["models"]) == 2

    group = _seed_group_with_results(client, mock)
    data = client.get(f"/api/monitor/groups/{group['id']}/ai-dashboard-data?detailLimit=5").json()
    assert data["group"]["name"] == "订单质量测试组"
    assert data["kpis"]["totalAnomalies"] == 12
    assert len(data["byModule"]) == 7
    mod_labels = {m["module"]: m["label"] for m in data["byModule"]}
    assert mod_labels["primary_key"] == "主键重复"
    assert mod_labels["invalid_code"] == "异常编码"
    assert mod_labels["missing_value"] == "异常空值"
    assert mod_labels["custom_sql"] == "自定义校验"
    assert len(data["tables"]) == 1
    chk = data["tables"][0]["checks"][0]
    assert chk["anomalyKind"] == "definite"
    assert chk["severity"] == "warn"
    assert chk["anomalyRows"] == 12
    assert chk["detailTotalStored"] == 12
    assert chk["detailTotalReturned"] == 5
    assert chk["detailTruncated"] is True
    assert len(chk["detailRows"]) == 5


def test_ai_dashboard_full_lifecycle_stream_manual_edit_versions_and_cascade(client, mock):
    group = _seed_group_with_results(client, mock)

    # Create draft dashboard
    draft = client.post(
        f"/api/monitor/groups/{group['id']}/ai-dashboards",
        json={"model": "deepseek-flash", "reasoningEffort": "low"},
    ).json()
    did = draft["id"]
    assert draft["status"] == "draft"
    assert draft["latestVersionNo"] == 0

    # Without DeepSeek API key -> clean HTTP 400 before SSE stream opens
    no_key = client.post(
        f"/api/monitor/ai-dashboards/{did}/generate",
        json={"prompt": "生成订单质量看板", "model": "deepseek-flash", "reasoningEffort": "low"},
    )
    assert no_key.status_code == 400
    assert no_key.json()["code"] == "DEEPSEEK_NOT_CONFIGURED"

    # Configure key
    client.put("/api/credentials/deepseek", json={"apiKey": "sk-test-dash-key"})

    # Turn 1: initial generation with deepseek-flash + low thinking
    turn1_content = (
        "<dashboard_title>订单质量总览 v1</dashboard_title>"
        "<summary>构建了订单缺失值 KPI 与异常明细列表。</summary>"
        "<html_code><main id=\"app\"><h1 id=\"t\"></h1><ul id=\"list\"></ul></main></html_code>"
        "<css_code>#app { padding: 20px; background: #fff; }</css_code>"
        "<js_code>window.GDMonitor.onData(function(d){ document.getElementById('t').textContent = d.group.name; });</js_code>"
    )
    sse_bytes_1 = _build_sse_stream_body([
        {"choices": [{"delta": {"reasoning_content": "先分析监控组指标与字段..."}}]},
        {"choices": [{"delta": {"content": turn1_content[:90]}}]},
        {"choices": [{"delta": {"content": turn1_content[90:]}}]},
        {
            "choices": [],
            "usage": {
                "prompt_tokens": 1200,
                "completion_tokens": 400,
                "total_tokens": 1600,
                "prompt_cache_hit_tokens": 200,
                "prompt_cache_miss_tokens": 1000,
                "completion_tokens_details": {"reasoning_tokens": 120},
            },
        },
    ])

    with respx.mock(assert_all_called=True) as ds_mock:
        route1 = ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).respond(
            status_code=200,
            headers={"content-type": "text/event-stream"},
            content=sse_bytes_1,
        )
        resp1 = client.post(
            f"/api/monitor/ai-dashboards/{did}/generate",
            json={"prompt": "帮我生成一个简洁的订单监控总览看板", "model": "deepseek-flash", "reasoningEffort": "low"},
        )
        assert resp1.status_code == 200
        events1 = _parse_sse_response(resp1.text)
        event_names = [e[0] for e in events1]
        assert "status" in event_names
        assert "reasoning" in event_names
        assert event_names[-1] == "done"

        done_payload = events1[-1][1]
        d1 = done_payload["dashboard"]
        assert d1["status"] == "draft"
        assert d1["name"] == "订单质量总览 v1"
        assert d1["draftDirty"] is True
        assert "<main id=\"app\">" in d1["draftHtml"]
        assert "#app { padding: 20px;" in d1["draftCss"]
        assert "GDMonitor.onData" in d1["draftJs"]
        assert len(d1["messages"]) == 2
        assert d1["messages"][1]["reasoningContent"] == "先分析监控组指标与字段..."
        assert d1["messages"][1]["usage"]["totalTokens"] == 1600
        assert d1["messages"][1]["pricing"]["costCny"] > 0

        sent1 = json.loads(route1.calls[0].request.content.decode("utf-8"))
        assert sent1["model"] == "deepseek-flash"
        assert sent1["thinking"] == {"type": "enabled"}
        assert sent1["reasoning_effort"] == "low"
        assert sent1["stream"] is True
        assert "temperature" not in sent1

    # Confirm and save as Version 1
    saved_v1 = client.post(
        f"/api/monitor/ai-dashboards/{did}/versions",
        json={"name": "订单质量正式看板", "note": "首版确认"},
    ).json()
    assert saved_v1["status"] == "saved"
    assert saved_v1["name"] == "订单质量正式看板"
    assert saved_v1["latestVersionNo"] == 1
    assert saved_v1["currentVersionNo"] == 1
    assert saved_v1["draftDirty"] is False
    v1_id = saved_v1["versions"][0]["id"]

    # Manual edit in Monaco -> marks draftDirty = True
    manual_css = "#app { padding: 28px; background: #f8fafc; /* user-tweak */ }"
    patched = client.patch(
        f"/api/monitor/ai-dashboards/{did}",
        json={"draftCss": manual_css},
    ).json()
    assert patched["draftDirty"] is True
    assert patched["draftCss"] == manual_css

    # Turn 2: natural-language modification using deepseek-pro (normalized to deepseek-v4-pro) + max thinking
    turn2_content = (
        "<summary>已保留手改背景色并增加异常筛选按钮。</summary>"
        "<html_code><main id=\"app\"><button id=\"filter\">仅看异常</button><h1 id=\"t\"></h1></main></html_code>"
        "<css_code>#app { padding: 28px; background: #f8fafc; } #filter { color: #2563eb; }</css_code>"
        "<js_code>window.GDMonitor.onData(function(d){ document.getElementById('t').textContent = d.group.name + ' (filtered)'; });</js_code>"
    )
    sse_bytes_2 = _build_sse_stream_body([
        {"choices": [{"delta": {"content": turn2_content}}]},
        {
            "choices": [],
            "usage": {
                "prompt_tokens": 1500,
                "completion_tokens": 500,
                "total_tokens": 2000,
                "prompt_cache_hit_tokens": 1000,
                "prompt_cache_miss_tokens": 500,
            },
        },
    ])

    with respx.mock(assert_all_called=True) as ds_mock:
        route2 = ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).respond(
            status_code=200,
            headers={"content-type": "text/event-stream"},
            content=sse_bytes_2,
        )
        resp2 = client.post(
            f"/api/monitor/ai-dashboards/{did}/generate",
            json={
                "prompt": "增加仅看异常按钮，保留我改的背景色",
                "model": "deepseek-pro",
                "reasoningEffort": "max",
            },
        )
        assert resp2.status_code == 200
        events2 = _parse_sse_response(resp2.text)
        assert events2[-1][0] == "done"
        d2 = events2[-1][1]["dashboard"]
        assert d2["draftDirty"] is True
        assert d2["lastModel"] == "deepseek-v4-pro"
        assert d2["lastReasoningEffort"] == "max"
        assert "仅看异常" in d2["draftHtml"]

        sent2 = json.loads(route2.calls[0].request.content.decode("utf-8"))
        assert sent2["model"] == "deepseek-v4-pro"
        assert sent2["thinking"] == {"type": "enabled"}
        assert sent2["reasoning_effort"] == "max"
        # Ensure user's manual CSS edit was included in prompt context
        assert "/* user-tweak */" in sent2["messages"][-1]["content"]

    # Save Version 2
    saved_v2 = client.post(
        f"/api/monitor/ai-dashboards/{did}/versions",
        json={"note": "加入仅看异常筛选"},
    ).json()
    assert saved_v2["latestVersionNo"] == 2
    assert saved_v2["currentVersionNo"] == 2
    assert saved_v2["draftDirty"] is False
    assert len(saved_v2["versions"]) == 2

    # Inspect v1 code and restore back to v1
    ver1_detail = client.get(f"/api/monitor/ai-dashboards/{did}/versions/{v1_id}").json()
    assert "<ul id=\"list\"></ul>" in ver1_detail["html"]
    restored = client.post(f"/api/monitor/ai-dashboards/{did}/versions/{v1_id}/restore").json()
    assert restored["currentVersionNo"] == 1
    assert restored["draftDirty"] is False
    assert "<ul id=\"list\"></ul>" in restored["draftHtml"]

    # Check AI logs recorded both flash and v4-pro calls with reasoning_effort
    logs = client.get("/api/ai/logs?scene=monitor_group_dashboard").json()
    assert logs["summary"]["calls"] == 2
    assert logs["summary"]["okCalls"] == 2
    assert logs["items"][0]["model"] == "deepseek-v4-pro"
    assert logs["items"][0]["reasoningEffort"] == "max"
    assert logs["items"][1]["model"] == "deepseek-flash"
    assert logs["items"][1]["reasoningEffort"] == "low"

    # List group AI dashboards
    listed = client.get(f"/api/monitor/groups/{group['id']}/ai-dashboards").json()
    assert len(listed) == 1
    assert listed[0]["latestVersionNo"] == 2

    # Deleting the monitor group cascades and cleans up AI dashboards, versions, and messages
    del_res = client.delete(f"/api/monitor/groups/{group['id']}")
    assert del_res.status_code == 200
    assert client.get(f"/api/monitor/ai-dashboards/{did}").status_code == 404
    db = client.app.state.db
    assert db.one("SELECT COUNT(1) c FROM monitor_group_ai_dashboards")["c"] == 0
    assert db.one("SELECT COUNT(1) c FROM monitor_group_ai_dashboard_versions")["c"] == 0
    assert db.one("SELECT COUNT(1) c FROM monitor_group_ai_dashboard_messages")["c"] == 0
