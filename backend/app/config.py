import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _load_dotenv(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return values
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            values[key] = val
    return values


def _env(key: str, default: str, dotenv: dict[str, str]) -> str:
    val = os.environ.get(key)
    if val is None or not val.strip():
        val = dotenv.get(key, default)
    return val.strip() or default


_DOTENV = _load_dotenv(ROOT / ".env")

DATA_DIR = ROOT / "data"
DB_PATH = DATA_DIR / "datavenue.db"
EXPORT_DIR = DATA_DIR / "exports"
MONITOR_SPARK_DIR = DATA_DIR / "monitor_spark"
PERF_SPARK_DIR = DATA_DIR / "perf_spark"
FRONTEND_DIST = ROOT / "frontend" / "dist"

BASE_URL = _env("DATAVENUE_GUAN_BASE_URL", "https://guandata.example.com", _DOTENV).rstrip("/")
SPARK_UI_URL = _env("DATAVENUE_SPARK_UI_URL", "http://127.0.0.1:4040", _DOTENV).rstrip("/")
CREDENTIALS = Path.home() / ".guandata-credentials.json"
SPARK_LOCAL_BIN = Path.home() / ".local" / "bin" / "spark-local"
DWS_BIN = _env("DATAVENUE_DWS_BIN", shutil.which("dws") or str(Path.home() / ".local" / "bin" / "dws"), _DOTENV)
# Reuse the guandata-inspect skill's DingTalk QR login instead of reimplementing it.
LOGIN_SCRIPT = Path.home() / ".claude/skills/guandata-inspect/scripts/read_dataset.py"

MAX_ROWS = 1000
# Feishu docs are read with the lark-api skill's scripts and its app credentials (FEISHU_APP_ID / FEISHU_APP_SECRET).
LARK_SCRIPTS = Path.home() / ".claude/skills/lark-api/scripts"
SHELL_RC = Path.home() / ".zshrc"
