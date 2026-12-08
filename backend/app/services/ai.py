"""Generic backend AI service powered by DeepSeek official API with RMB peak/off-peak billing and SQLite logging."""
from __future__ import annotations

import json
import re
import time
from collections.abc import AsyncIterator
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Literal
from zoneinfo import ZoneInfo

import httpx

from .. import deepseek
from ..db import Database, now
from .monitor_sql import MonitorError, validate_spark_regex

DEEPSEEK_CHAT_URL = "https://api.deepseek.com/chat/completions"
DEEPSEEK_FLASH_MODEL = "deepseek-flash"
DEEPSEEK_FLASH_DISPLAY_NAME = "DeepSeek-V4.1-Flash"
DEEPSEEK_PRO_MODEL = "deepseek-v4-pro"
DEEPSEEK_PRO_DISPLAY_NAME = "DeepSeek-V4-Pro"

MODEL_ALIASES: dict[str, str] = {
    "deepseek-flash": DEEPSEEK_FLASH_MODEL,
    "deepseek-pro": DEEPSEEK_PRO_MODEL,
    "deepseek-v4-pro": DEEPSEEK_PRO_MODEL,
}

MODEL_DISPLAY_NAMES: dict[str, str] = {
    DEEPSEEK_FLASH_MODEL: DEEPSEEK_FLASH_DISPLAY_NAME,
    DEEPSEEK_PRO_MODEL: DEEPSEEK_PRO_DISPLAY_NAME,
}

DEFAULT_TIMEOUT = 60.0
THINKING_TIMEOUT = 120.0
STREAM_DEFAULT_TIMEOUT = 180.0
STREAM_THINKING_TIMEOUT = 300.0
BEIJING_TZ = ZoneInfo("Asia/Shanghai")

PricingTier = Literal["peak", "off_peak"]
ReasoningEffort = Literal["none", "low", "high", "max"]
VALID_REASONING_EFFORTS: tuple[ReasoningEffort, ...] = ("none", "low", "high", "max")

REASONING_EFFORT_OPTIONS: list[dict[str, str]] = [
    {"value": "none", "label": "关闭思考", "description": "直接输出，速度最快、Token 消耗最低"},
    {"value": "low", "label": "低", "description": "轻量思考，适合常规布局或小幅修改"},
    {"value": "high", "label": "高（推荐）", "description": "DeepSeek 默认思考强度，兼顾复杂度与耗时"},
    {"value": "max", "label": "最高", "description": "深度推理，适合复杂交互看板或疑难排错"},
]

# DeepSeek official RMB (CNY) pricing per 1,000,000 tokens (api-docs.deepseek.com).
# Peak: Beijing time Mon-Fri 09:00-12:00 and 14:00-18:00 (excluding statutory holidays).
# Off-peak: all other hours (50% of peak rates).
MODEL_PRICING_CNY_PER_1M: dict[str, dict[PricingTier, dict[str, Decimal]]] = {
    DEEPSEEK_FLASH_MODEL: {
        "peak": {
            "cache_hit": Decimal("0.04"),
            "cache_miss": Decimal("2.00"),
            "output": Decimal("8.00"),
        },
        "off_peak": {
            "cache_hit": Decimal("0.02"),
            "cache_miss": Decimal("1.00"),
            "output": Decimal("4.00"),
        },
    },
    DEEPSEEK_PRO_MODEL: {
        "peak": {
            "cache_hit": Decimal("0.30"),
            "cache_miss": Decimal("9.00"),
            "output": Decimal("27.00"),
        },
        "off_peak": {
            "cache_hit": Decimal("0.15"),
            "cache_miss": Decimal("4.50"),
            "output": Decimal("13.50"),
        },
    },
}

SPARK_REGEX_SYSTEM_PROMPT = """你是一位资深数仓与 Spark SQL 正则表达式专家。
你的任务是根据用户的业务规则描述，生成可直接用于 Spark SQL `RLIKE`（底层基于 Java `java.util.regex.Pattern`）的正则表达式。

必须严格遵守以下输出与语法规则：
1. 只输出最终的原始正则表达式本身，不要包含 `RLIKE` 关键字、字段名、SQL 外层引号、Markdown 代码块（```）、反引号或任何解释文字。
2. 输出必须是单行纯正则模式，使用标准单反斜杠转义（如 `\\d`、`\\w`、`\\s`、`\\.`、`\\p{Cntrl}`），不要做 SQL 字符串字面量的双重反斜杠转义（系统会自动使用 `unhex` 编码原始正则字符）。
3. 严格遵守 Java / Spark SQL 正则语法，严禁使用 Python 专属语法（例如 `(?P<name>...)`）。
4. 当需求是「整个字段值必须符合某种格式」时，显式加上起止锚点 `^...$`；当需求是「包含/含有某特征」时，不要误加全串锚点。
5. 结合用户提供的匹配方向（正向：合法值需匹配；反向：命中即异常）以及「校验前是否去除首尾空白」设置生成精确表达式。"""


class AiError(Exception):
    def __init__(self, code: str, message: str, status: int = 400, **details: Any):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details


def normalize_model(model: str | None) -> str:
    raw = (model or DEEPSEEK_FLASH_MODEL).strip().lower()
    resolved = MODEL_ALIASES.get(raw)
    if not resolved:
        raise AiError(
            "UNSUPPORTED_MODEL",
            f"不支持的模型「{model}」，仅支持 deepseek-flash 或 deepseek-pro (deepseek-v4-pro)",
            status=400,
        )
    return resolved


def get_model_display_name(model: str) -> str:
    return MODEL_DISPLAY_NAMES.get(model, model)


def normalize_reasoning_effort(
    reasoning_effort: str | None = None,
    *,
    thinking: bool | None = None,
) -> tuple[bool, ReasoningEffort]:
    if reasoning_effort is not None:
        val = reasoning_effort.strip().lower()
        if val not in VALID_REASONING_EFFORTS:
            raise AiError(
                "INVALID_REASONING_EFFORT",
                f"不支持的思考强度「{reasoning_effort}」，可选值：none / low / high / max",
                status=400,
            )
        effort: ReasoningEffort = val  # type: ignore[assignment]
        return (effort != "none", effort)
    enabled = bool(thinking)
    return (enabled, "high" if enabled else "none")


def get_supported_models_meta(now_dt: datetime | None = None) -> dict[str, Any]:
    tier = resolve_pricing_tier(now_dt)

    def _rates(model_id: str, t: PricingTier) -> dict[str, float]:
        r = MODEL_PRICING_CNY_PER_1M[model_id][t]
        return {
            "cacheHit": float(r["cache_hit"]),
            "cacheMiss": float(r["cache_miss"]),
            "output": float(r["output"]),
        }

    return {
        "currentTier": tier,
        "currentTierLabel": "高峰时段" if tier == "peak" else "空闲时段",
        "defaultModel": DEEPSEEK_FLASH_MODEL,
        "defaultReasoningEffort": "high",
        "models": [
            {
                "id": DEEPSEEK_FLASH_MODEL,
                "label": "deepseek-flash",
                "displayName": DEEPSEEK_FLASH_DISPLAY_NAME,
                "description": "响应快、性价比高，适合日常看板生成与高频微调",
                "pricingPer1M": {
                    "peak": _rates(DEEPSEEK_FLASH_MODEL, "peak"),
                    "offPeak": _rates(DEEPSEEK_FLASH_MODEL, "off_peak"),
                },
            },
            {
                "id": DEEPSEEK_PRO_MODEL,
                "label": "deepseek-pro (deepseek-v4-pro)",
                "displayName": DEEPSEEK_PRO_DISPLAY_NAME,
                "description": "旗舰编码与推理模型，适合复杂布局、定制图表与精细交互",
                "pricingPer1M": {
                    "peak": _rates(DEEPSEEK_PRO_MODEL, "peak"),
                    "offPeak": _rates(DEEPSEEK_PRO_MODEL, "off_peak"),
                },
            },
        ],
        "reasoningEfforts": REASONING_EFFORT_OPTIONS,
    }


def _to_non_neg_int(value: Any) -> int:
    if isinstance(value, bool) or value is None:
        return 0
    try:
        n = int(value)
        return n if n > 0 else 0
    except (TypeError, ValueError):
        return 0


def resolve_pricing_tier(at: datetime | None = None) -> PricingTier:
    """Determine DeepSeek Peak / Off-Peak tier by Beijing time (Mon-Fri 09:00-12:00, 14:00-18:00)."""
    dt = at or datetime.now(BEIJING_TZ)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=BEIJING_TZ)
    else:
        dt = dt.astimezone(BEIJING_TZ)
    if dt.weekday() < 5 and (9 <= dt.hour < 12 or 14 <= dt.hour < 18):
        return "peak"
    return "off_peak"


def extract_usage(raw_usage: dict[str, Any] | None) -> dict[str, int]:
    """Normalize DeepSeek / OpenAI-compatible usage payload including cache hit/miss & reasoning tokens."""
    u = raw_usage if isinstance(raw_usage, dict) else {}
    prompt_tokens = _to_non_neg_int(u.get("prompt_tokens"))
    completion_tokens = _to_non_neg_int(u.get("completion_tokens"))
    total_tokens = _to_non_neg_int(u.get("total_tokens"))

    prompt_details = u.get("prompt_tokens_details")
    cached_from_details = (
        _to_non_neg_int(prompt_details.get("cached_tokens"))
        if isinstance(prompt_details, dict)
        else 0
    )
    if u.get("prompt_cache_hit_tokens") is not None:
        cache_hit_tokens = _to_non_neg_int(u.get("prompt_cache_hit_tokens"))
    else:
        cache_hit_tokens = cached_from_details

    if u.get("prompt_cache_miss_tokens") is not None:
        cache_miss_tokens = _to_non_neg_int(u.get("prompt_cache_miss_tokens"))
    else:
        cache_miss_tokens = max(prompt_tokens - cache_hit_tokens, 0)

    if prompt_tokens == 0 and (cache_hit_tokens or cache_miss_tokens):
        prompt_tokens = cache_hit_tokens + cache_miss_tokens

    if total_tokens == 0 and (prompt_tokens or completion_tokens):
        total_tokens = prompt_tokens + completion_tokens

    comp_details = u.get("completion_tokens_details")
    reasoning_tokens = (
        _to_non_neg_int(comp_details.get("reasoning_tokens"))
        if isinstance(comp_details, dict)
        else 0
    )

    return {
        "promptTokens": prompt_tokens,
        "cacheHitTokens": cache_hit_tokens,
        "cacheMissTokens": cache_miss_tokens,
        "completionTokens": completion_tokens,
        "reasoningTokens": reasoning_tokens,
        "totalTokens": total_tokens,
    }


def calculate_pricing(model: str, usage: dict[str, int], tier: PricingTier) -> dict[str, Any]:
    """Calculate exact RMB cost using DeepSeek's per-1M-token cache-hit / cache-miss / output rates."""
    model_rates = MODEL_PRICING_CNY_PER_1M.get(model) or MODEL_PRICING_CNY_PER_1M[DEEPSEEK_FLASH_MODEL]
    rates = model_rates.get(tier) or model_rates["peak"]
    one_million = Decimal("1000000")
    cost = (
        Decimal(usage["cacheHitTokens"]) * rates["cache_hit"]
        + Decimal(usage["cacheMissTokens"]) * rates["cache_miss"]
        + Decimal(usage["completionTokens"]) * rates["output"]
    ) / one_million
    cost_cny = float(cost.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP))
    return {
        "tier": tier,
        "tierLabel": "高峰时段" if tier == "peak" else "空闲时段",
        "currency": "CNY",
        "costCny": cost_cny,
        "ratesPer1M": {
            "cacheHit": float(rates["cache_hit"]),
            "cacheMiss": float(rates["cache_miss"]),
            "output": float(rates["output"]),
        },
    }


def _extract_api_error(resp: httpx.Response) -> str:
    try:
        data = resp.json()
        err = data.get("error")
        if isinstance(err, dict) and err.get("message"):
            return str(err["message"])
        if data.get("message"):
            return str(data["message"])
    except ValueError:
        pass
    text = resp.text.strip()
    return text[:240] if text else f"HTTP {resp.status_code}"


def extract_regex_pattern(content: str) -> str:
    """Clean accidental markdown fences, JSON wrappers, or SQL RLIKE wrappers from model output."""
    text = (content or "").strip("\r\n")
    stripped = text.strip()
    if not stripped:
        return ""

    # Unwrap markdown fenced code block if model included one.
    fence = re.match(r"^```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$", stripped)
    if fence:
        text = fence.group(1).strip("\r\n")
        stripped = text.strip()

    # Unwrap accidental JSON object such as {"regex": "..."}.
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict) and isinstance(obj.get("regex"), str):
                text = obj["regex"]
                stripped = text.strip()
        except ValueError:
            pass

    # Unwrap single-line inline backticks `...`.
    if len(stripped) >= 2 and stripped.startswith("`") and stripped.endswith("`") and "\n" not in stripped:
        text = stripped[1:-1]
        stripped = text.strip()

    # Unwrap accidental SQL snippet such as `RLIKE '^...$'` or `col RLIKE '^...$'`.
    rlike_match = re.match(r"^(?:[\w`.\s]+\s+)?RLIKE\s+(['\"])(.*)\1\s*;?$", stripped, flags=re.IGNORECASE)
    if rlike_match:
        text = rlike_match.group(2)

    return text.strip("\r\n")


class AiService:
    """Reusable DeepSeek AI client service with billing calculation and SQLite audit logging."""

    def __init__(self, db: Database, *, chat_url: str = DEEPSEEK_CHAT_URL):
        self.db = db
        self.chat_url = chat_url

    def _insert_log(
        self,
        *,
        scene: str,
        model: str,
        thinking: bool,
        reasoning_effort: str | None = None,
        status: str,
        elapsed_ms: int,
        usage: dict[str, int],
        pricing_tier: str,
        cost_cny: float,
        error: str | None = None,
    ) -> int:
        effort_val = reasoning_effort if reasoning_effort is not None else ("high" if thinking else "none")
        return self.db.execute(
            "INSERT INTO ai_call_logs("
            "scene, provider, model, thinking, reasoning_effort, status, elapsed_ms, "
            "prompt_tokens, cache_hit_tokens, cache_miss_tokens, completion_tokens, reasoning_tokens, total_tokens, "
            "pricing_tier, cost_cny, error, created_at"
            ") VALUES (?, 'deepseek', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                scene,
                model,
                int(thinking),
                effort_val,
                status,
                max(int(elapsed_ms), 0),
                usage["promptTokens"],
                usage["cacheHitTokens"],
                usage["cacheMissTokens"],
                usage["completionTokens"],
                usage["reasoningTokens"],
                usage["totalTokens"],
                pricing_tier,
                cost_cny,
                error,
                now(),
            ),
        )

    def _build_payload(
        self,
        messages: list[dict[str, str]],
        *,
        model: str,
        thinking: bool,
        reasoning_effort: ReasoningEffort,
        temperature: float | None,
        max_tokens: int | None,
        stream: bool,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "thinking": {"type": "enabled" if thinking else "disabled"},
        }
        if thinking:
            payload["reasoning_effort"] = reasoning_effort
        elif temperature is not None:
            payload["temperature"] = temperature
        if max_tokens is not None:
            payload["max_tokens"] = max_tokens
        if stream:
            payload["stream"] = True
            payload["stream_options"] = {"include_usage": True}
        return payload

    def _classify_http_error(self, resp: httpx.Response) -> tuple[str, int, str]:
        detail = _extract_api_error(resp)
        if resp.status_code in (401, 403):
            return (
                "DEEPSEEK_AUTH_ERROR",
                401,
                f"DeepSeek API Key 认证失败，请在「凭证管理」检查 Key 是否有效（{detail}）",
            )
        if resp.status_code == 402:
            return ("DEEPSEEK_INSUFFICIENT_BALANCE", 402, f"DeepSeek 账号余额不足（{detail}）")
        if resp.status_code == 429:
            return ("DEEPSEEK_RATE_LIMIT", 429, f"DeepSeek 接口请求过于频繁，请稍后重试（{detail}）")
        return (
            "DEEPSEEK_API_ERROR",
            502,
            f"DeepSeek 接口返回异常（HTTP {resp.status_code}）：{detail}",
        )

    async def chat_completion(
        self,
        messages: list[dict[str, str]],
        *,
        scene: str,
        model: str = DEEPSEEK_FLASH_MODEL,
        thinking: bool = False,
        reasoning_effort: str | None = None,
        temperature: float | None = 0.0,
        max_tokens: int | None = None,
        timeout: float | None = None,
        now_dt: datetime | None = None,
    ) -> dict[str, Any]:
        cred = deepseek.get_credentials(self.db)
        api_key = cred.get("apiKey")
        if not api_key:
            raise AiError(
                "DEEPSEEK_NOT_CONFIGURED",
                "尚未配置 DeepSeek API Key，请先前往顶部「凭证管理」页面配置并保存",
                status=400,
            )

        resolved_model = normalize_model(model)
        thinking_enabled, effort = normalize_reasoning_effort(reasoning_effort, thinking=thinking)
        tier = resolve_pricing_tier(now_dt)
        payload = self._build_payload(
            messages,
            model=resolved_model,
            thinking=thinking_enabled,
            reasoning_effort=effort,
            temperature=temperature,
            max_tokens=max_tokens,
            stream=False,
        )

        req_timeout = timeout if timeout is not None else (THINKING_TIMEOUT if thinking_enabled else DEFAULT_TIMEOUT)
        empty_usage = extract_usage(None)
        started = time.perf_counter()

        try:
            async with httpx.AsyncClient(timeout=req_timeout) as client:
                resp = await client.post(
                    self.chat_url,
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Content-Type": "application/json",
                    },
                    json=payload,
                )
        except httpx.TimeoutException:
            elapsed_ms = int(round((time.perf_counter() - started) * 1000))
            msg = "调用 DeepSeek 接口超时，请稍后重试" + ("（思考模式耗时较长，可尝试调低思考强度或切换 deepseek-flash）" if thinking_enabled else "")
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=empty_usage,
                pricing_tier=tier,
                cost_cny=0.0,
                error=msg,
            )
            raise AiError("DEEPSEEK_TIMEOUT", msg, status=504) from None
        except httpx.HTTPError as e:
            elapsed_ms = int(round((time.perf_counter() - started) * 1000))
            msg = f"请求 DeepSeek 接口失败：{e}"
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=empty_usage,
                pricing_tier=tier,
                cost_cny=0.0,
                error=msg,
            )
            raise AiError("DEEPSEEK_NETWORK_ERROR", msg, status=502) from None

        elapsed_ms = int(round((time.perf_counter() - started) * 1000))

        if resp.status_code != 200:
            code, status, msg = self._classify_http_error(resp)
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=empty_usage,
                pricing_tier=tier,
                cost_cny=0.0,
                error=msg,
            )
            raise AiError(code, msg, status=status)

        try:
            data = resp.json()
        except ValueError:
            msg = "DeepSeek 返回了无法解析的非 JSON 响应"
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=empty_usage,
                pricing_tier=tier,
                cost_cny=0.0,
                error=msg,
            )
            raise AiError("DEEPSEEK_BAD_RESPONSE", msg, status=502) from None

        choices = data.get("choices")
        message = choices[0].get("message") if isinstance(choices, list) and choices and isinstance(choices[0], dict) else None
        content = message.get("content") if isinstance(message, dict) else None
        reasoning_content = message.get("reasoning_content") if isinstance(message, dict) else None
        usage = extract_usage(data.get("usage"))
        pricing = calculate_pricing(resolved_model, usage, tier)

        if not isinstance(content, str) or not content.strip():
            msg = "DeepSeek 未返回有效内容，请调整描述后重试"
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=usage,
                pricing_tier=tier,
                cost_cny=pricing["costCny"],
                error=msg,
            )
            raise AiError("DEEPSEEK_EMPTY_CONTENT", msg, status=502)

        log_id = self._insert_log(
            scene=scene,
            model=resolved_model,
            thinking=thinking_enabled,
            reasoning_effort=effort,
            status="ok",
            elapsed_ms=elapsed_ms,
            usage=usage,
            pricing_tier=tier,
            cost_cny=pricing["costCny"],
        )

        return {
            "content": content,
            "reasoningContent": reasoning_content if isinstance(reasoning_content, str) else None,
            "model": resolved_model,
            "modelDisplayName": get_model_display_name(resolved_model),
            "thinking": thinking_enabled,
            "reasoningEffort": effort,
            "elapsedMs": elapsed_ms,
            "elapsedSeconds": round(elapsed_ms / 1000.0, 1),
            "usage": usage,
            "pricing": pricing,
            "logId": log_id,
        }

    async def stream_chat_completion(
        self,
        messages: list[dict[str, str]],
        *,
        scene: str,
        model: str = DEEPSEEK_FLASH_MODEL,
        reasoning_effort: str = "high",
        temperature: float | None = 0.2,
        max_tokens: int | None = None,
        timeout: float | None = None,
        now_dt: datetime | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Stream DeepSeek chat completions SSE chunks, yielding reasoning/content deltas and final metrics."""
        cred = deepseek.get_credentials(self.db)
        api_key = cred.get("apiKey")
        if not api_key:
            raise AiError(
                "DEEPSEEK_NOT_CONFIGURED",
                "尚未配置 DeepSeek API Key，请先前往顶部「凭证管理」页面配置并保存",
                status=400,
            )

        resolved_model = normalize_model(model)
        thinking_enabled, effort = normalize_reasoning_effort(reasoning_effort)
        tier = resolve_pricing_tier(now_dt)
        payload = self._build_payload(
            messages,
            model=resolved_model,
            thinking=thinking_enabled,
            reasoning_effort=effort,
            temperature=temperature,
            max_tokens=max_tokens,
            stream=True,
        )

        req_timeout = timeout if timeout is not None else (
            STREAM_THINKING_TIMEOUT
            if (thinking_enabled and effort in ("high", "max")) or resolved_model == DEEPSEEK_PRO_MODEL
            else STREAM_DEFAULT_TIMEOUT
        )
        client_timeout = httpx.Timeout(connect=20.0, read=req_timeout, write=30.0, pool=20.0)
        empty_usage = extract_usage(None)
        started = time.perf_counter()

        reasoning_parts: list[str] = []
        content_parts: list[str] = []
        raw_usage: dict[str, Any] | None = None

        try:
            async with httpx.AsyncClient(timeout=client_timeout) as client:
                async with client.stream(
                    "POST",
                    self.chat_url,
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Content-Type": "application/json",
                        "Accept": "text/event-stream",
                    },
                    json=payload,
                ) as resp:
                    if resp.status_code != 200:
                        await resp.aread()
                        elapsed_ms = int(round((time.perf_counter() - started) * 1000))
                        code, status, msg = self._classify_http_error(resp)
                        self._insert_log(
                            scene=scene,
                            model=resolved_model,
                            thinking=thinking_enabled,
                            reasoning_effort=effort,
                            status="error",
                            elapsed_ms=elapsed_ms,
                            usage=empty_usage,
                            pricing_tier=tier,
                            cost_cny=0.0,
                            error=msg,
                        )
                        raise AiError(code, msg, status=status)

                    async for raw_line in resp.aiter_lines():
                        line = raw_line.strip()
                        if not line or line.startswith(":"):
                            continue
                        if not line.startswith("data:"):
                            continue
                        chunk_str = line[5:].strip()
                        if not chunk_str or chunk_str == "[DONE]":
                            continue
                        try:
                            chunk = json.loads(chunk_str)
                        except ValueError:
                            continue
                        if isinstance(chunk.get("usage"), dict):
                            raw_usage = chunk["usage"]
                        choices = chunk.get("choices")
                        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
                            continue
                        delta = choices[0].get("delta")
                        if not isinstance(delta, dict):
                            continue
                        r_delta = delta.get("reasoning_content")
                        if isinstance(r_delta, str) and r_delta:
                            reasoning_parts.append(r_delta)
                            yield {"type": "reasoning_delta", "delta": r_delta}
                        c_delta = delta.get("content")
                        if isinstance(c_delta, str) and c_delta:
                            content_parts.append(c_delta)
                            yield {"type": "content_delta", "delta": c_delta}
        except AiError:
            raise
        except httpx.TimeoutException:
            elapsed_ms = int(round((time.perf_counter() - started) * 1000))
            msg = "调用 DeepSeek 流式接口超时，请稍后重试" + ("（可尝试调低思考强度或切换 deepseek-flash）" if thinking_enabled else "")
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=extract_usage(raw_usage),
                pricing_tier=tier,
                cost_cny=0.0,
                error=msg,
            )
            raise AiError("DEEPSEEK_TIMEOUT", msg, status=504) from None
        except httpx.HTTPError as e:
            elapsed_ms = int(round((time.perf_counter() - started) * 1000))
            msg = f"请求 DeepSeek 流式接口失败：{e}"
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=extract_usage(raw_usage),
                pricing_tier=tier,
                cost_cny=0.0,
                error=msg,
            )
            raise AiError("DEEPSEEK_NETWORK_ERROR", msg, status=502) from None

        elapsed_ms = int(round((time.perf_counter() - started) * 1000))
        content = "".join(content_parts)
        reasoning_content = "".join(reasoning_parts) or None
        usage = extract_usage(raw_usage)
        pricing = calculate_pricing(resolved_model, usage, tier)

        if not content.strip():
            msg = "DeepSeek 未返回有效内容，请调整描述后重试"
            self._insert_log(
                scene=scene,
                model=resolved_model,
                thinking=thinking_enabled,
                reasoning_effort=effort,
                status="error",
                elapsed_ms=elapsed_ms,
                usage=usage,
                pricing_tier=tier,
                cost_cny=pricing["costCny"],
                error=msg,
            )
            raise AiError("DEEPSEEK_EMPTY_CONTENT", msg, status=502)

        log_id = self._insert_log(
            scene=scene,
            model=resolved_model,
            thinking=thinking_enabled,
            reasoning_effort=effort,
            status="ok",
            elapsed_ms=elapsed_ms,
            usage=usage,
            pricing_tier=tier,
            cost_cny=pricing["costCny"],
        )

        yield {
            "type": "completed",
            "result": {
                "content": content,
                "reasoningContent": reasoning_content,
                "model": resolved_model,
                "modelDisplayName": get_model_display_name(resolved_model),
                "thinking": thinking_enabled,
                "reasoningEffort": effort,
                "elapsedMs": elapsed_ms,
                "elapsedSeconds": round(elapsed_ms / 1000.0, 1),
                "usage": usage,
                "pricing": pricing,
                "logId": log_id,
            },
        }

    async def generate_spark_regex(
        self,
        *,
        prompt: str,
        table_name: str = "",
        field: str = "",
        field_type: str = "",
        field_comment: str = "",
        negate: bool = False,
        trim_before_check: bool = True,
        current_regex: str = "",
        samples: list[dict[str, Any]] | None = None,
        thinking: bool = False,
        now_dt: datetime | None = None,
    ) -> dict[str, Any]:
        req_text = (prompt or "").strip()
        if not req_text:
            raise AiError("INVALID_PROMPT", "请先输入需要生成的正则规则描述", status=400)

        context_lines = [f"规则需求：{req_text}"]
        if table_name:
            context_lines.append(f"所属数据集：{table_name}")
        if field:
            field_desc = field
            extras = [x for x in (field_type, field_comment) if x]
            if extras:
                field_desc += f"（{'，'.join(extras)}）"
            context_lines.append(f"监控字段：{field_desc}")
        context_lines.append(
            "匹配方向："
            + ("反向匹配（命中该正则的数据视为异常，未命中视为合法）" if negate else "正向匹配（匹配该正则的数据视为合法，不匹配视为异常）")
        )
        context_lines.append(
            "空白预处理："
            + ("校验前已对字段值执行 TRIM 去除首尾空白" if trim_before_check else "保留字段原始首尾空白，不做 TRIM")
        )
        if current_regex.strip():
            context_lines.append(f"当前已有正则（可在此基础上修改或重写）：{current_regex.strip()}")

        sample_count = 0
        if samples:
            formatted_samples: list[str] = []
            for item in samples[:20]:
                raw_val = str(item.get("value", ""))
                if len(raw_val) > 120:
                    raw_val = raw_val[:120] + "…"
                cnt = item.get("count")
                formatted_samples.append(f"- {json.dumps(raw_val, ensure_ascii=False)} (出现 {cnt} 次)" if cnt is not None else f"- {json.dumps(raw_val, ensure_ascii=False)}")
            if formatted_samples:
                sample_count = len(formatted_samples)
                context_lines.append("字段真实样例值（去重高频采样，仅供参考数据形态）：\n" + "\n".join(formatted_samples))

        context_lines.append("请仅直接输出对应的 Spark SQL RLIKE 原始正则表达式：")

        result = await self.chat_completion(
            [
                {"role": "system", "content": SPARK_REGEX_SYSTEM_PROMPT},
                {"role": "user", "content": "\n".join(context_lines)},
            ],
            scene="monitor_regex",
            model=DEEPSEEK_FLASH_MODEL,
            thinking=thinking,
            temperature=0.0,
            now_dt=now_dt,
        )

        pattern = extract_regex_pattern(result["content"])
        if not pattern:
            raise AiError(
                "AI_INVALID_REGEX",
                "AI 未能提取出有效的正则表达式，请补充更明确的规则描述后重试",
                status=422,
                elapsedSeconds=result["elapsedSeconds"],
                usage=result["usage"],
                pricing=result["pricing"],
                logId=result["logId"],
            )

        try:
            validate_spark_regex(pattern, "AI 生成的正则表达式")
        except MonitorError as e:
            raise AiError(
                "AI_INVALID_REGEX",
                f"AI 返回的表达式未通过 Spark 正则校验（{e.message}），原始输出：{pattern}",
                status=422,
                rawRegex=pattern,
                elapsedSeconds=result["elapsedSeconds"],
                usage=result["usage"],
                pricing=result["pricing"],
                logId=result["logId"],
            ) from None

        return {
            "regex": pattern,
            "model": result["model"],
            "modelDisplayName": result["modelDisplayName"],
            "thinking": result["thinking"],
            "elapsedMs": result["elapsedMs"],
            "elapsedSeconds": result["elapsedSeconds"],
            "usage": result["usage"],
            "pricing": result["pricing"],
            "sampleCount": sample_count,
            "logId": result["logId"],
        }

    def list_logs(self, *, scene: str | None = None, limit: int = 50) -> dict[str, Any]:
        capped = min(max(int(limit), 1), 200)
        where = "WHERE scene = ?" if scene else ""
        params = (scene,) if scene else ()

        rows = self.db.all(
            f"SELECT id, scene, provider, model, thinking, reasoning_effort, status, elapsed_ms, "
            f"prompt_tokens, cache_hit_tokens, cache_miss_tokens, completion_tokens, reasoning_tokens, total_tokens, "
            f"pricing_tier, cost_cny, error, created_at "
            f"FROM ai_call_logs {where} ORDER BY id DESC LIMIT ?",
            (*params, capped),
        )
        agg = self.db.one(
            f"SELECT COUNT(1) AS calls, "
            f"COALESCE(SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls, "
            f"COALESCE(SUM(total_tokens), 0) AS total_tokens, "
            f"COALESCE(SUM(cost_cny), 0) AS total_cost_cny "
            f"FROM ai_call_logs {where}",
            params,
        ) or {}

        items = [
            {
                "id": r["id"],
                "scene": r["scene"],
                "provider": r["provider"],
                "model": r["model"],
                "thinking": bool(r["thinking"]),
                "reasoningEffort": r["reasoning_effort"] or ("high" if r["thinking"] else "none"),
                "status": r["status"],
                "elapsedMs": r["elapsed_ms"],
                "elapsedSeconds": round((r["elapsed_ms"] or 0) / 1000.0, 1),
                "usage": {
                    "promptTokens": r["prompt_tokens"],
                    "cacheHitTokens": r["cache_hit_tokens"],
                    "cacheMissTokens": r["cache_miss_tokens"],
                    "completionTokens": r["completion_tokens"],
                    "reasoningTokens": r["reasoning_tokens"],
                    "totalTokens": r["total_tokens"],
                },
                "pricing": {
                    "tier": r["pricing_tier"],
                    "tierLabel": "高峰时段" if r["pricing_tier"] == "peak" else "空闲时段",
                    "currency": "CNY",
                    "costCny": round(float(r["cost_cny"] or 0), 6),
                },
                "error": r["error"],
                "createdAt": r["created_at"],
            }
            for r in rows
        ]
        return {
            "items": items,
            "summary": {
                "calls": int(agg.get("calls") or 0),
                "okCalls": int(agg.get("ok_calls") or 0),
                "totalTokens": int(agg.get("total_tokens") or 0),
                "totalCostCny": round(float(agg.get("total_cost_cny") or 0), 6),
            },
        }
