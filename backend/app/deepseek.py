"""DeepSeek API key storage (in local SQLite meta table) and connectivity test."""
import httpx

from .db import Database, now

META_KEY = "deepseek_credentials"
MODELS_URL = "https://api.deepseek.com/models"
TIMEOUT = 15.0


def get_credentials(db: Database) -> dict:
    raw = db.get_meta(META_KEY)
    api_key = raw.get("apiKey") if isinstance(raw, dict) else None
    updated_at = raw.get("updatedAt") if isinstance(raw, dict) else None
    api_key = api_key.strip() if isinstance(api_key, str) and api_key.strip() else None
    return {
        "configured": bool(api_key),
        "apiKey": api_key,
        "updatedAt": updated_at if api_key else None,
        "storage": str(db.path),
    }


def save_credentials(db: Database, api_key: str) -> dict:
    cleaned = api_key.strip()
    if cleaned:
        db.set_meta(META_KEY, {"apiKey": cleaned, "updatedAt": now()})
    else:
        db.set_meta(META_KEY, None)
    return get_credentials(db)


def _extract_error(resp: httpx.Response) -> str:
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
    return text[:200] if text else f"HTTP {resp.status_code}"


async def test_connection(api_key: str | None) -> tuple[bool, str]:
    key = api_key.strip() if isinstance(api_key, str) else ""
    if not key:
        return False, "尚未配置 DeepSeek API Key"
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            resp = await client.get(MODELS_URL, headers={"Authorization": f"Bearer {key}"})
    except httpx.TimeoutException:
        return False, "连接 DeepSeek 接口超时，请检查网络"
    except httpx.HTTPError as e:
        return False, f"请求 DeepSeek 接口失败：{e}"

    if resp.status_code == 200:
        try:
            models = resp.json().get("data")
            if isinstance(models, list):
                return True, f"连接正常，可用模型 {len(models)} 个"
        except ValueError:
            pass
        return True, "连接正常，API Key 有效"

    detail = _extract_error(resp)
    if resp.status_code in (401, 403):
        return False, f"认证失败，请检查 DeepSeek API Key 是否正确（{detail}）"
    return False, f"DeepSeek 接口返回异常（HTTP {resp.status_code}）：{detail}"
