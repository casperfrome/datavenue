import json
from datetime import datetime
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import httpx
import respx

from backend.app.services import ai as ai_mod

BJ = ZoneInfo("Asia/Shanghai")


def test_pricing_tier_and_cost_calculation():
    # Weekday peak windows: 09:00-12:00 and 14:00-18:00 (Beijing time)
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 30, 9, 0, tzinfo=BJ)) == "peak"
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 30, 11, 59, tzinfo=BJ)) == "peak"
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 30, 14, 0, tzinfo=BJ)) == "peak"
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 30, 17, 59, tzinfo=BJ)) == "peak"

    # Weekday off-peak & weekend
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 30, 8, 59, tzinfo=BJ)) == "off_peak"
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 30, 12, 0, tzinfo=BJ)) == "off_peak"
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 30, 18, 0, tzinfo=BJ)) == "off_peak"
    assert ai_mod.resolve_pricing_tier(datetime(2026, 11, 29, 10, 30, tzinfo=BJ)) == "off_peak"  # Sunday

    usage = ai_mod.extract_usage({
        "prompt_tokens": 1000,
        "completion_tokens": 500,
        "total_tokens": 1500,
        "prompt_cache_hit_tokens": 600,
        "prompt_cache_miss_tokens": 400,
        "completion_tokens_details": {"reasoning_tokens": 200},
    })
    assert usage == {
        "promptTokens": 1000,
        "cacheHitTokens": 600,
        "cacheMissTokens": 400,
        "completionTokens": 500,
        "reasoningTokens": 200,
        "totalTokens": 1500,
    }

    # Peak: (600 * 0.04 + 400 * 2.00 + 500 * 8.00) / 1_000_000 = 0.004824
    peak = ai_mod.calculate_pricing(ai_mod.DEEPSEEK_FLASH_MODEL, usage, "peak")
    assert peak["tier"] == "peak"
    assert peak["tierLabel"] == "高峰时段"
    assert peak["costCny"] == 0.004824

    # Off-peak: exact half = 0.002412
    off_peak = ai_mod.calculate_pricing(ai_mod.DEEPSEEK_FLASH_MODEL, usage, "off_peak")
    assert off_peak["tier"] == "off_peak"
    assert off_peak["tierLabel"] == "空闲时段"
    assert off_peak["costCny"] == 0.002412

    # Pro model peak: (600 * 0.30 + 400 * 9.00 + 500 * 27.00) / 1_000_000 = 0.01728
    pro_peak = ai_mod.calculate_pricing(ai_mod.DEEPSEEK_PRO_MODEL, usage, "peak")
    assert pro_peak["costCny"] == 0.01728
    pro_off = ai_mod.calculate_pricing(ai_mod.DEEPSEEK_PRO_MODEL, usage, "off_peak")
    assert pro_off["costCny"] == 0.00864


def test_model_and_reasoning_effort_normalization():
    assert ai_mod.normalize_model("deepseek-flash") == "deepseek-flash"
    assert ai_mod.normalize_model("deepseek-pro") == "deepseek-v4-pro"
    assert ai_mod.normalize_model("deepseek-v4-pro") == "deepseek-v4-pro"

    assert ai_mod.normalize_reasoning_effort("none") == (False, "none")
    assert ai_mod.normalize_reasoning_effort("low") == (True, "low")
    assert ai_mod.normalize_reasoning_effort("high") == (True, "high")
    assert ai_mod.normalize_reasoning_effort("max") == (True, "max")
    assert ai_mod.normalize_reasoning_effort(None, thinking=True) == (True, "high")
    assert ai_mod.normalize_reasoning_effort(None, thinking=False) == (False, "none")

    meta = ai_mod.get_supported_models_meta(datetime(2026, 11, 30, 10, 0, tzinfo=BJ))
    assert meta["currentTier"] == "peak"
    assert [m["id"] for m in meta["models"]] == ["deepseek-flash", "deepseek-v4-pro"]
    assert [opt["value"] for opt in meta["reasoningEfforts"]] == ["none", "low", "high", "max"]


def test_extract_regex_pattern_sanitization():
    assert ai_mod.extract_regex_pattern("^DT[0-9]{2}$") == "^DT[0-9]{2}$"
    assert ai_mod.extract_regex_pattern("```regex\n^DT\\d{2}-[A-Z]{2}$\n```") == r"^DT\d{2}-[A-Z]{2}$"
    assert ai_mod.extract_regex_pattern("`^[A-Z]{3}$`") == "^[A-Z]{3}$"
    assert ai_mod.extract_regex_pattern('{"regex": "^[0-9]{4}-[0-9]{2}$"}') == "^[0-9]{4}-[0-9]{2}$"
    assert ai_mod.extract_regex_pattern("RLIKE '^202[0-9]$'") == "^202[0-9]$"


def test_generate_regex_requires_deepseek_key(client):
    res = client.post(
        "/api/monitor/content-logic/generate-regex",
        json={"prompt": "必须为4位年份"},
    )
    assert res.status_code == 400
    body = res.json()
    assert body["code"] == "DEEPSEEK_NOT_CONFIGURED"
    assert "凭证管理" in body["message"]


def test_generate_regex_success_non_thinking_and_thinking_and_logs(client):
    client.put("/api/credentials/deepseek", json={"apiKey": "sk-test-ai-key"})

    with respx.mock(assert_all_called=True) as ds_mock:
        route = ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).respond(
            status_code=200,
            json={
                "choices": [{"message": {"content": "```regex\n^DT[0-9]{2}-[A-Z]{2}[0-9]{3}$\n```"}}],
                "usage": {
                    "prompt_tokens": 300,
                    "completion_tokens": 20,
                    "total_tokens": 320,
                    "prompt_cache_hit_tokens": 200,
                    "prompt_cache_miss_tokens": 100,
                },
            },
        )
        res = client.post(
            "/api/monitor/content-logic/generate-regex",
            json={
                "prompt": "以 DT 开头，后接 2 位数字、短横线、2 位大写字母和 3 位数字",
                "field": "style_code",
                "fieldType": "STRING",
                "negate": False,
                "trimBeforeCheck": True,
                "thinking": False,
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["regex"] == "^DT[0-9]{2}-[A-Z]{2}[0-9]{3}$"
        assert body["model"] == "deepseek-flash"
        assert body["thinking"] is False
        assert isinstance(body["elapsedSeconds"], float)
        assert body["usage"]["totalTokens"] == 320
        assert body["usage"]["cacheHitTokens"] == 200
        assert body["usage"]["cacheMissTokens"] == 100
        assert body["pricing"]["currency"] == "CNY"
        assert body["pricing"]["costCny"] > 0
        assert body["logId"] > 0

        sent = json.loads(route.calls[0].request.content.decode("utf-8"))
        assert sent["model"] == "deepseek-flash"
        assert sent["thinking"] == {"type": "disabled"}
        assert sent["temperature"] == 0.0
        assert route.calls[0].request.headers["authorization"] == "Bearer sk-test-ai-key"

    # Thinking enabled omits temperature and passes thinking.type=enabled
    with respx.mock(assert_all_called=True) as ds_mock:
        route = ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).respond(
            status_code=200,
            json={
                "choices": [{
                    "message": {
                        "reasoning_content": "先分析位数和前缀...",
                        "content": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
                    }
                }],
                "usage": {
                    "prompt_tokens": 320,
                    "completion_tokens": 150,
                    "total_tokens": 470,
                    "prompt_cache_hit_tokens": 256,
                    "prompt_cache_miss_tokens": 64,
                    "completion_tokens_details": {"reasoning_tokens": 130},
                },
            },
        )
        res = client.post(
            "/api/monitor/content-logic/generate-regex",
            json={"prompt": "YYYY-MM-DD 日期格式", "thinking": True},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["regex"] == "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"
        assert body["thinking"] is True
        assert body["usage"]["reasoningTokens"] == 130

        sent = json.loads(route.calls[0].request.content.decode("utf-8"))
        assert sent["thinking"] == {"type": "enabled"}
        assert "temperature" not in sent

    logs = client.get("/api/ai/logs?scene=monitor_regex").json()
    assert logs["summary"]["calls"] == 2
    assert logs["summary"]["okCalls"] == 2
    assert logs["summary"]["totalTokens"] == 790
    assert logs["summary"]["totalCostCny"] > 0
    assert len(logs["items"]) == 2
    assert logs["items"][0]["thinking"] is True
    assert logs["items"][1]["thinking"] is False


def test_generate_regex_with_field_samples(client, mock, monkeypatch):
    client.put("/api/credentials/deepseek", json={"apiKey": "sk-test-ai-key"})
    mock.get("/api/data-source/ds1").respond(json={
        "dsId": "ds1",
        "name": "订单表",
        "displayType": "SQLSERVER",
        "dirPath": [{"dirName": "根目录"}, {"dirName": "销售"}],
        "columns": [
            {"name": "order_no", "fdType": "STRING", "annotation": "订单号"},
            {"name": "season", "fdType": "STRING", "annotation": "销售季"},
        ],
        "utime": "2026-11-30 12:00:00",
    })
    tbl = client.post("/api/monitor/tables", json={"datasetId": "ds1", "primaryKeys": ["order_no"]}).json()

    monkeypatch.setattr(
        client.app.state.monitor,
        "sample_field_values",
        AsyncMock(return_value=[{"value": "2026春", "count": 50}, {"value": "2026夏", "count": 30}]),
    )

    with respx.mock(assert_all_called=True) as ds_mock:
        route = ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).respond(
            status_code=200,
            json={
                "choices": [{"message": {"content": "^20[0-9]{2}[春夏秋冬]$"}}],
                "usage": {"prompt_tokens": 400, "completion_tokens": 15, "total_tokens": 415},
            },
        )
        res = client.post(
            "/api/monitor/content-logic/generate-regex",
            json={
                "prompt": "4位年份加春夏秋冬",
                "tableId": tbl["id"],
                "field": "season",
                "includeSamples": True,
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["regex"] == "^20[0-9]{2}[春夏秋冬]$"
        assert body["sampleCount"] == 2

        sent = json.loads(route.calls[0].request.content.decode("utf-8"))
        user_msg = sent["messages"][1]["content"]
        assert "订单表" in user_msg
        assert "销售季" in user_msg
        assert "2026春" in user_msg
        assert "2026夏" in user_msg


def test_generate_regex_invalid_pattern_and_upstream_errors(client):
    client.put("/api/credentials/deepseek", json={"apiKey": "sk-test-ai-key"})

    # Python-only regex syntax rejected by validate_spark_regex
    with respx.mock(assert_all_called=True) as ds_mock:
        ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).respond(
            status_code=200,
            json={
                "choices": [{"message": {"content": "(?P<yr>\\d{4})"}}],
                "usage": {"prompt_tokens": 200, "completion_tokens": 12, "total_tokens": 212},
            },
        )
        bad = client.post("/api/monitor/content-logic/generate-regex", json={"prompt": "年份"})
        assert bad.status_code == 422
        assert bad.json()["code"] == "AI_INVALID_REGEX"

    # Upstream auth failure & timeout both logged as error
    with respx.mock(assert_all_called=True) as ds_mock:
        ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).respond(
            status_code=401,
            json={"error": {"message": "Invalid API Key"}},
        )
        unauth = client.post("/api/monitor/content-logic/generate-regex", json={"prompt": "年份"})
        assert unauth.status_code == 401
        assert unauth.json()["code"] == "DEEPSEEK_AUTH_ERROR"

    with respx.mock(assert_all_called=True) as ds_mock:
        ds_mock.post(ai_mod.DEEPSEEK_CHAT_URL).mock(side_effect=httpx.ReadTimeout("timeout"))
        timed = client.post("/api/monitor/content-logic/generate-regex", json={"prompt": "年份"})
        assert timed.status_code == 504
        assert timed.json()["code"] == "DEEPSEEK_TIMEOUT"

    logs = client.get("/api/ai/logs").json()
    assert logs["summary"]["calls"] == 3
    assert logs["summary"]["okCalls"] == 1
    assert logs["items"][0]["status"] == "error"
    assert logs["items"][1]["status"] == "error"
