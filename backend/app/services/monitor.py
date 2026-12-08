"""Data-monitoring orchestration service, lightweight BI aggregation, and in-process scheduler."""
from __future__ import annotations

import asyncio
import csv
import io
import json
import logging
import math
import re
import time
from datetime import datetime, timedelta
from typing import Any

from ..db import Database, now
from ..guan.auth import CST
from ..guan.client import GuanClient, GuanError
from .catalog import Catalog, lookup as catalog_lookup
from .monitor_spark import MonitorSparkEngine
from .monitor_sql import (
    DEFAULT_SPECIAL_CHARS,
    MODULE_LABELS,
    MODULES,
    SPACE_CHAR_CODES,
    CompiledRule,
    MonitorError,
    combine_filter_sql,
    compile_rule,
    compile_sample_values_sql,
    compile_standard_pk_validation,
    normalize_code_field_mapping,
    normalize_standard_key_mapping,
    parse_and_resolve_custom_sql,
    parse_and_resolve_standard_pk_sql,
    validate_filter_sql,
    validate_filter_sql_with_info,
    validate_pass_condition_sql,
    validate_spark_regex,
)
from .query import QueryService

log = logging.getLogger("uvicorn.error")

RATIO_MODULES = ("missing_value", "multi_source_diff")
ANOMALY_KINDS = ("definite", "suspected")

DEFAULT_RATIO_THRESHOLDS: dict[str, dict[str, float]] = {
    "missing_value": {"warnRate": 0.25, "criticalRate": 0.50},
    "multi_source_diff": {"warnRate": 0.25, "criticalRate": 0.50},
}

DEFAULT_SETTINGS: dict[str, Any] = {
    "defaultEngine": "spark_local",
    "detailLimit": 2000,
    "autoStartSpark": True,
    "ratioThresholds": {k: dict(v) for k, v in DEFAULT_RATIO_THRESHOLDS.items()},
}

SEVERITY_RANK: dict[str, int] = {
    "ok": 0,
    "suspected": 1,
    "low": 1,
    "warn": 2,
    "critical": 3,
    "error": 4,
}

FEISHU_LIKE_TYPES = {"FEISHU_SPREADSHEET", "EXCEL", "GUAN_FORM", "CSV"}
HHMM_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")

DETAIL_COLUMN_LABELS = {
    "__anomaly_type": "异常类型",
    "__pk_value": "主键值",
    "__code_value": "校验编码值",
    "__dup_count": "重复次数",
    "__anomaly_reason": "异常原因",
    "__field_name": "字段名",
    "__matched_chars": "命中特殊字符",
    "__raw_value": "原始字段值",
    "__diff_type": "差异类型",
    "__source_value": "被监控表值",
    "__target_value": "对比目标值",
    "__missing_count": "空值字段数",
    "__missing_fields": "空值字段清单",
}

_LEGACY_MODULE_SUFFIX_MAP: dict[str, tuple[str, str]] = {
    "primary_key": ("· 主键校验", "· 主键重复"),
    "format_spec": ("· 填写规范校验", "· 填写规范"),
    "content_logic": ("· 内容逻辑校验", "· 内容逻辑"),
    "multi_source_diff": ("· 多源差异对比", "· 多源差异"),
    "missing_value": ("· 缺失值监控", "· 异常空值"),
}
_LEGACY_PK_AND_CODE_RE = re.compile(r"^(.+?)\s*·\s*(?:联合)?主键与(.+?)合法性$")


def _rename_legacy_module_suffix(name: str, module: str) -> str:
    pair = _LEGACY_MODULE_SUFFIX_MAP.get(module)
    if not pair or not name:
        return name
    old_sfx, new_sfx = pair
    if old_sfx in name:
        return name.replace(old_sfx, new_sfx)
    return name


def _split_legacy_pk_names(old_name: str, mapped_fields: list[str]) -> tuple[str, str]:
    m = _LEGACY_PK_AND_CODE_RE.match((old_name or "").strip())
    if m:
        prefix = m.group(1).strip()
        target = m.group(2).strip()
        return f"{prefix} · 主键重复", f"{prefix} · {target}异常编码"
    if "· 主键校验" in old_name:
        pk_name = old_name.replace("· 主键校验", "· 主键重复")
        code_sfx = f"· {mapped_fields[0]}异常编码" if len(mapped_fields) == 1 else "· 异常编码"
        return pk_name, old_name.replace("· 主键校验", code_sfx)
    pk_name = old_name.replace("主键校验", "主键重复")
    return pk_name, f"{old_name} · 异常编码"


def cst_now() -> datetime:
    return datetime.now(CST)


def to_int(val: Any) -> int:
    if val is None or val == "":
        return 0
    try:
        return int(float(val))
    except (TypeError, ValueError):
        return 0


def normalize_ratio_threshold_pair(raw: Any, label: str = "严重程度阈值") -> dict[str, float]:
    if not isinstance(raw, dict):
        raise MonitorError("INVALID_THRESHOLDS", f"{label}格式无效，需要包含 warnRate 与 criticalRate")
    raw_warn = raw.get("warnRate")
    raw_crit = raw.get("criticalRate")
    if raw_warn is None or raw_crit is None or isinstance(raw_warn, bool) or isinstance(raw_crit, bool):
        raise MonitorError("INVALID_THRESHOLDS", f"{label}必须同时提供有效的警告阈值与严重阈值（0 ~ 100%）")
    try:
        warn = float(raw_warn)
        crit = float(raw_crit)
    except (TypeError, ValueError):
        raise MonitorError("INVALID_THRESHOLDS", f"{label}必须为有效数字") from None
    if not (math.isfinite(warn) and math.isfinite(crit)):
        raise MonitorError("INVALID_THRESHOLDS", f"{label}必须为有限数值")
    if warn < 0 or warn > 1 or crit < 0 or crit > 1:
        raise MonitorError("INVALID_THRESHOLDS", f"{label}范围必须在 0% ~ 100% 之间")
    if warn > crit:
        raise MonitorError("INVALID_THRESHOLDS", f"{label}中的警告阈值不能大于严重阈值")
    return {"warnRate": round(warn, 6), "criticalRate": round(crit, 6)}


def merge_ratio_thresholds_settings(saved_raw: Any) -> dict[str, dict[str, float]]:
    out = {mod: dict(DEFAULT_RATIO_THRESHOLDS[mod]) for mod in RATIO_MODULES}
    if not isinstance(saved_raw, dict):
        return out
    for mod in RATIO_MODULES:
        item = saved_raw.get(mod)
        if isinstance(item, dict):
            try:
                out[mod] = normalize_ratio_threshold_pair(item)
            except MonitorError:
                pass
    return out


def resolve_anomaly_kind(module: str, config: dict[str, Any] | None) -> str:
    """Resolve effective anomalyKind ('definite' | 'suspected'). Primary key is always definite; legacy rows default to definite."""
    if module == "primary_key":
        return "definite"
    raw = (config or {}).get("anomalyKind")
    if raw == "suspected":
        return "suspected"
    return "definite"


def validate_anomaly_kind(module: str, raw: Any, *, required: bool = False) -> str:
    """Validate anomalyKind for rule/group-check writes."""
    if module == "primary_key":
        if raw not in (None, "", "definite"):
            raise MonitorError("INVALID_ANOMALY_KIND", "主键重复固定为「明确异常」，不支持设为「疑似异常」")
        return "definite"
    if raw is None or raw == "":
        if required:
            raise MonitorError("ANOMALY_KIND_REQUIRED", "请选择异常判定类型（「明确异常」或「疑似异常」）")
        return "definite"
    if raw not in ANOMALY_KINDS:
        raise MonitorError("INVALID_ANOMALY_KIND", "异常判定类型仅支持 definite（明确异常）或 suspected（疑似异常）")
    return str(raw)


def resolve_effective_thresholds(
    module: str,
    config: dict[str, Any] | None,
    settings: dict[str, Any],
) -> dict[str, Any] | None:
    if module not in RATIO_MODULES:
        return None
    if resolve_anomaly_kind(module, config) == "suspected":
        return None
    global_map = merge_ratio_thresholds_settings(settings.get("ratioThresholds"))
    base = global_map[module]
    custom_raw = (config or {}).get("severityThresholds")
    if isinstance(custom_raw, dict) and ("warnRate" in custom_raw or "criticalRate" in custom_raw):
        try:
            pair = normalize_ratio_threshold_pair(custom_raw)
            return {**pair, "isCustom": True}
        except MonitorError:
            pass
    return {**base, "isCustom": False}


def classify_ratio_severity(
    rate: float | None,
    thresholds: dict[str, Any],
    count: int | None = None,
) -> str:
    if count is not None and count <= 0:
        return "ok"
    r = float(rate or 0.0)
    if r <= 0.0:
        return "ok"
    warn = float(thresholds.get("warnRate", 0.25))
    crit = float(thresholds.get("criticalRate", 0.50))
    if r >= crit:
        return "critical"
    if r >= warn:
        return "warn"
    return "low"


def evaluate_ratio_status(
    module: str,
    stored_status: str,
    anomaly_rows: int,
    total_rows: int,
    anomaly_rate: float | None,
    thresholds: dict[str, Any] | None,
    anomaly_kind: str = "definite",
    *,
    empty_failed: bool = False,
) -> tuple[str, str]:
    if stored_status == "error":
        return "error", "error"
    is_empty_fail = module == "custom_sql" and bool(empty_failed)
    if module != "primary_key" and anomaly_kind == "suspected":
        if anomaly_rows > 0 or is_empty_fail:
            return "observed", "suspected"
        return "observed", "ok"
    if module not in RATIO_MODULES:
        if anomaly_rows > 0 or is_empty_fail:
            return "anomaly", "critical"
        return "passed", "ok"
    eff = thresholds or DEFAULT_RATIO_THRESHOLDS[module]
    rate = (anomaly_rows / total_rows) if total_rows > 0 else float(anomaly_rate or 0.0)
    sev = classify_ratio_severity(rate, eff, anomaly_rows)
    status = "anomaly" if sev in ("warn", "critical") else "passed"
    return status, sev


def pick_ratio_cell_summary(mod: str, executed_items: list[dict[str, Any]]) -> dict[str, Any]:
    """Select the representative ratio/severity summary for a table x module health matrix cell."""
    if mod not in RATIO_MODULES:
        return {}
    valid = [lr for lr in executed_items if lr and lr.get("status") != "error"]
    if not valid:
        return {}
    low_cnt = sum(1 for lr in valid if lr.get("severity") == "low")

    def sort_key(lr: dict[str, Any]) -> tuple[int, float, int]:
        sev = str(lr.get("severity") or "ok")
        total = to_int(lr.get("totalRows"))
        anom = to_int(lr.get("anomalyRows"))
        rate = (anom / total) if total > 0 else float(lr.get("anomalyRate") or 0.0)
        return (SEVERITY_RANK.get(sev, 0), rate, anom)

    worst = max(valid, key=sort_key)
    w_total = to_int(worst.get("totalRows"))
    w_anom = to_int(worst.get("anomalyRows"))
    w_rate = round(w_anom / w_total, 6) if w_total > 0 else float(worst.get("anomalyRate") or 0.0)
    return {
        "severity": worst.get("severity") or "ok",
        "displayAnomalyRows": w_anom,
        "displayTotalRows": w_total,
        "displayRate": w_rate,
        "lowCount": low_cnt,
    }


def build_matrix_module_cell(
    mod: str,
    items: list[dict[str, Any]],
    *,
    count_key: str = "ruleCount",
    include_check_ids: bool = False,
) -> tuple[dict[str, Any], int, int]:
    """Build a table x module health matrix cell separating definite vs suspected items.

    Returns (cell_obj, definite_anomaly_rows, suspected_anomaly_rows).
    """
    exec_all = [x for x in items if x.get("latestResult")]
    err_all = sum(1 for x in exec_all if x["latestResult"]["status"] == "error")

    def_items = [x for x in items if x.get("anomalyKind", "definite") != "suspected"]
    sus_items = [x for x in items if x.get("anomalyKind", "definite") == "suspected"]
    def_exec = [x for x in def_items if x.get("latestResult")]
    sus_exec = [x for x in sus_items if x.get("latestResult")]

    def_anom_cnt = sum(
        to_int(x["latestResult"].get("anomalyRows"))
        for x in def_exec
        if x["latestResult"]["status"] == "anomaly"
    )
    sus_valid = [x["latestResult"] for x in sus_exec if x["latestResult"]["status"] != "error"]
    sus_hit_cnt = sum(
        1 for lr in sus_valid
        if to_int(lr.get("anomalyRows")) > 0 or lr.get("severity") == "suspected" or bool(lr.get("emptyFailed"))
    )
    sus_anom_cnt = sum(to_int(lr.get("anomalyRows")) for lr in sus_valid if to_int(lr.get("anomalyRows")) > 0)

    if not items:
        status = "none"
    elif not exec_all:
        status = "pending"
    elif err_all > 0:
        status = "error"
    elif def_items:
        if not def_exec:
            status = "pending"
        elif any(x["latestResult"]["status"] == "anomaly" for x in def_exec):
            status = "anomaly"
        elif len(def_exec) < len(def_items):
            status = "pending"
        else:
            status = "passed"
    else:
        # Suspected-only cell
        if len(sus_exec) < len(sus_items):
            status = "pending"
        else:
            status = "observed"

    cell_obj: dict[str, Any] = {
        "status": status,
        count_key: len(items),
        "executedCount": len(exec_all),
        "errorCount": err_all,
        "anomalyRows": def_anom_cnt,
        "definiteCount": len(def_items),
        "suspectedCount": len(sus_items),
        "suspectedExecutedCount": len(sus_exec),
        "suspectedHitCount": sus_hit_cnt,
        "suspectedAnomalyRows": sus_anom_cnt,
    }
    if include_check_ids:
        cell_obj["checkIds"] = [x["id"] for x in items]

    if def_items and mod in RATIO_MODULES and status in ("passed", "anomaly"):
        cell_obj.update(pick_ratio_cell_summary(mod, [x["latestResult"] for x in def_exec]))
    elif not def_items and status == "observed":
        cell_obj["severity"] = "suspected" if sus_hit_cnt > 0 else "ok"
        if mod in RATIO_MODULES and sus_valid:
            sus_ratio = pick_ratio_cell_summary(mod, sus_valid)
            cell_obj.update(sus_ratio)
            cell_obj["severity"] = "suspected" if sus_hit_cnt > 0 else "ok"

    if sus_items and sus_valid and mod in RATIO_MODULES:
        sus_worst = pick_ratio_cell_summary(mod, sus_valid)
        if sus_worst:
            cell_obj["suspectedDisplayAnomalyRows"] = sus_worst.get("displayAnomalyRows", 0)
            cell_obj["suspectedDisplayTotalRows"] = sus_worst.get("displayTotalRows", 0)
            cell_obj["suspectedDisplayRate"] = sus_worst.get("displayRate", 0.0)

    return cell_obj, def_anom_cnt, sus_anom_cnt


def parse_daily_times(times: list[str]) -> list[str]:
    cleaned: list[str] = []
    for t in times or []:
        s = str(t).strip()
        if not HHMM_RE.fullmatch(s):
            raise MonitorError("INVALID_SCHEDULE", f"无效的每日执行时间「{s}」，请使用 HH:MM（24小时制）")
        if s not in cleaned:
            cleaned.append(s)
    cleaned.sort()
    return cleaned


def compute_next_run(
    enabled: bool,
    trigger_type: str,
    daily_times: list[str],
    interval_minutes: int | None,
    after: datetime | None = None,
) -> str | None:
    if not enabled:
        return None
    ref = (after or cst_now()).astimezone(CST)
    if trigger_type == "interval":
        if isinstance(interval_minutes, bool) or interval_minutes is None:
            raise MonitorError("INVALID_SCHEDULE", "定时间隔应在 1 ~ 10080 分钟之间")
        try:
            mins = int(interval_minutes)
        except (TypeError, ValueError):
            raise MonitorError("INVALID_SCHEDULE", "定时间隔必须为整数分钟") from None
        if not 1 <= mins <= 10080:
            raise MonitorError("INVALID_SCHEDULE", "定时间隔应在 1 ~ 10080 分钟之间")
        nxt = ref.replace(second=0, microsecond=0) + timedelta(minutes=mins)
        return nxt.isoformat(timespec="seconds")
    if trigger_type == "daily_times":
        times = parse_daily_times(daily_times)
        if not times:
            raise MonitorError("INVALID_SCHEDULE", "按日定时至少需要配置 1 个时间点（如 12:15）")
        candidates: list[datetime] = []
        for day_offset in (0, 1):
            day = (ref + timedelta(days=day_offset)).date()
            for hhmm in times:
                hh, mm = map(int, hhmm.split(":"))
                dt = datetime(day.year, day.month, day.day, hh, mm, 0, tzinfo=CST)
                if dt > ref:
                    candidates.append(dt)
        return min(candidates).isoformat(timespec="seconds") if candidates else None
    raise MonitorError("INVALID_SCHEDULE", f"不支持的触发类型：{trigger_type}")


class MonitorService:
    def __init__(
        self,
        client: GuanClient,
        db: Database,
        catalog: Catalog,
        query_service: QueryService,
        spark_engine: MonitorSparkEngine | None = None,
        common_tables: Any = None,
    ):
        self.client = client
        self.db = db
        self.catalog = catalog
        self.query_service = query_service
        self.spark = spark_engine or MonitorSparkEngine(client, db, query_service)
        self.common_tables = common_tables
        self.active_runs: dict[int, asyncio.Task] = {}
        self.active_group_runs: dict[int, asyncio.Task] = {}
        self._scheduler_task: asyncio.Task | None = None

    async def _ensure_spark_dataset(
        self,
        dataset_id: str,
        *,
        force_refresh: bool = False,
        auto_start: bool = True,
    ) -> dict[str, Any]:
        """Reuse local Spark snapshot without hitting Guandata when dataset is an enabled common table."""
        if not force_refresh and self.common_tables is not None:
            cached = await self.common_tables.get_ready_local_snapshot(dataset_id, auto_start=auto_start)
            if cached:
                return cached
        snap = await self.spark.sync_dataset(
            dataset_id,
            force_refresh=force_refresh,
            auto_start=auto_start,
        )
        if self.common_tables is not None:
            self.common_tables.record_external_sync(dataset_id, snap)
        return snap

    # ---- lifecycle & seed ----
    def seed(self):
        stamp = now()
        with self.db.conn() as c:
            for item in DEFAULT_SPECIAL_CHARS:
                c.execute(
                    "INSERT OR IGNORE INTO monitor_special_chars"
                    "(code, name, category, char_value, is_regex, display_token, match_mode, "
                    "used_for_null_clean, enabled, is_builtin, description, sort_order, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        item["code"],
                        item["name"],
                        item["category"],
                        item["charValue"],
                        int(item["isRegex"]),
                        item["displayToken"],
                        item["matchMode"],
                        int(item["usedForNullClean"]),
                        int(item["enabled"]),
                        int(item["isBuiltin"]),
                        item["description"],
                        item["sortOrder"],
                        stamp,
                    ),
                )
            # Interrupted runs from a previous server process cannot finish.
            c.execute(
                "UPDATE monitor_runs SET status = 'interrupted', current_step = '服务重启，执行中断', "
                "finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
                (stamp,),
            )
            c.execute(
                "UPDATE monitor_group_runs SET status = 'interrupted', current_step = '服务重启，执行中断', "
                "finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
                (stamp,),
            )

        if self.db.get_meta("monitor_settings") is None:
            self.db.set_meta("monitor_settings", DEFAULT_SETTINGS)

        # One-time migration: align builtin visible spaces (space / fullwidth_space / nbsp) to 'edge' mode.
        if not self.db.get_meta("monitor_spaces_edge_migrated"):
            defaults_by_code = {item["code"]: item for item in DEFAULT_SPECIAL_CHARS}
            with self.db.conn() as c:
                for sp_code in SPACE_CHAR_CODES:
                    spec = defaults_by_code.get(sp_code)
                    if spec is not None:
                        c.execute(
                            "UPDATE monitor_special_chars SET match_mode = ?, description = ?, updated_at = ? "
                            "WHERE code = ? AND is_builtin = 1",
                            (spec["matchMode"], spec["description"], stamp, sp_code),
                        )
            self.db.set_meta("monitor_space_smart_migrated", True)
            self.db.set_meta("monitor_spaces_edge_migrated", True)

        # One-time migration: split legacy primary_key(checkValidity=true) into primary_key + invalid_code
        # and align auto-generated legacy module name suffixes.
        if not self.db.get_meta("monitor_invalid_code_split_v1"):
            self._migrate_split_invalid_code(stamp)
            self.db.set_meta("monitor_invalid_code_split_v1", True)

        # Advance enabled schedule next_run_at to future so offline missed runs are never backfilled.
        ref = cst_now()
        for row in self.db.all("SELECT * FROM monitor_schedules WHERE enabled = 1"):
            try:
                nxt = compute_next_run(
                    True,
                    row["trigger_type"],
                    json.loads(row["daily_times_json"]),
                    row["interval_minutes"],
                    after=ref,
                )
                self.db.execute("UPDATE monitor_schedules SET next_run_at = ? WHERE id = ?", (nxt, row["id"]))
            except MonitorError:
                pass

    def _migrate_split_invalid_code(self, stamp: str):
        """Split legacy primary_key checks with checkValidity=True into primary_key + invalid_code and refresh default suffixes."""
        tables_by_id: dict[int, dict[str, Any]] = {}
        for t in self.db.all("SELECT id, dataset_name, primary_keys_json, columns_json FROM monitor_tables"):
            try:
                t_pks = json.loads(t["primary_keys_json"] or "[]")
            except ValueError:
                t_pks = []
            tables_by_id[t["id"]] = {"datasetName": t["dataset_name"], "primaryKeys": t_pks}

        std_by_id: dict[int, list[str]] = {}
        for s in self.db.all("SELECT id, primary_keys_json FROM monitor_standard_pks"):
            try:
                std_by_id[s["id"]] = [str(k).strip() for k in json.loads(s["primary_keys_json"] or "[]") if str(k).strip()]
            except ValueError:
                std_by_id[s["id"]] = []

        def derive_legacy_mapping(table_id: int, sid_int: int, cfg: dict[str, Any]) -> dict[str, str]:
            std_pks = std_by_id.get(sid_int) or []
            if not std_pks:
                return {}
            raw_map = None
            try:
                raw_map = normalize_standard_key_mapping(cfg.get("standardKeyMapping"))
            except MonitorError:
                raw_map = None
            if raw_map:
                valid = {k: v for k, v in raw_map.items() if v in std_pks}
                if set(valid.values()) == set(std_pks):
                    return valid
            tbl_pks = (tables_by_id.get(table_id) or {}).get("primaryKeys") or []
            custom_cols = [str(k).strip() for k in (cfg.get("standardKeyColumns") or []) if str(k).strip()]
            ref_cols = custom_cols if len(custom_cols) == len(std_pks) and sorted(custom_cols) == sorted(std_pks) else std_pks
            if len(tbl_pks) == len(ref_cols) and tbl_pks:
                return dict(zip(tbl_pks, ref_cols))
            return {}

        with self.db.conn() as c:
            # 1. Standalone rules
            rule_rows = [dict(r) for r in c.execute("SELECT * FROM monitor_rules ORDER BY id ASC")]
            for r in rule_rows:
                mod = r["module"]
                try:
                    cfg = json.loads(r["config_json"] or "{}")
                except ValueError:
                    cfg = {}
                if mod == "primary_key":
                    clean_flag = bool(cfg.get("cleanSpecialChars", cfg.get("trimBeforeCompare", True)))
                    new_pk_cfg = {"cleanSpecialChars": clean_flag}
                    check_valid = bool(cfg.get("checkValidity", False))
                    sid = cfg.get("standardPkId")
                    sid_int: int | None = None
                    if check_valid and sid not in (None, ""):
                        try:
                            sid_int = int(sid)
                        except (TypeError, ValueError):
                            sid_int = None
                    mapping = derive_legacy_mapping(r["table_id"], sid_int, cfg) if sid_int is not None else {}
                    if check_valid and sid_int is not None and mapping:
                        pk_name, code_name = _split_legacy_pk_names(r["name"], list(mapping.keys()))
                        c.execute(
                            "UPDATE monitor_rules SET name = ?, config_json = ?, updated_at = ? WHERE id = ?",
                            (pk_name, json.dumps(new_pk_cfg, ensure_ascii=False), stamp, r["id"]),
                        )
                        code_cfg = {
                            "anomalyKind": "definite",
                            "standardPkId": sid_int,
                            "fieldMapping": mapping,
                            "ignoreNull": True,
                            "cleanSpecialChars": clean_flag,
                        }
                        c.execute(
                            "INSERT INTO monitor_rules"
                            "(module, name, table_id, enabled, engine_override, config_json, description, created_at, updated_at) "
                            "VALUES ('invalid_code', ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                code_name,
                                r["table_id"],
                                r["enabled"],
                                r["engine_override"],
                                json.dumps(code_cfg, ensure_ascii=False),
                                r["description"],
                                stamp,
                                stamp,
                            ),
                        )
                    else:
                        new_name = _rename_legacy_module_suffix(r["name"], mod)
                        if new_name != r["name"] or cfg != new_pk_cfg:
                            c.execute(
                                "UPDATE monitor_rules SET name = ?, config_json = ?, updated_at = ? WHERE id = ?",
                                (new_name, json.dumps(new_pk_cfg, ensure_ascii=False), stamp, r["id"]),
                            )
                else:
                    new_name = _rename_legacy_module_suffix(r["name"], mod)
                    if new_name != r["name"]:
                        c.execute(
                            "UPDATE monitor_rules SET name = ?, updated_at = ? WHERE id = ?",
                            (new_name, stamp, r["id"]),
                        )

            # 2. Monitor group checks
            chk_rows = [dict(r) for r in c.execute("SELECT * FROM monitor_group_checks ORDER BY id ASC")]
            for r in chk_rows:
                mod = r["module"]
                try:
                    cfg = json.loads(r["config_json"] or "{}")
                except ValueError:
                    cfg = {}
                if mod == "primary_key":
                    clean_flag = bool(cfg.get("cleanSpecialChars", cfg.get("trimBeforeCompare", True)))
                    new_pk_cfg = {"cleanSpecialChars": clean_flag}
                    check_valid = bool(cfg.get("checkValidity", False))
                    sid = cfg.get("standardPkId")
                    sid_int = None
                    if check_valid and sid not in (None, ""):
                        try:
                            sid_int = int(sid)
                        except (TypeError, ValueError):
                            sid_int = None
                    mapping = derive_legacy_mapping(r["table_id"], sid_int, cfg) if sid_int is not None else {}
                    if check_valid and sid_int is not None and mapping:
                        mapped_fields = list(mapping.keys())
                        pk_name, code_name = _split_legacy_pk_names(r["name"], mapped_fields)
                        code_field_name = mapped_fields[0] if len(mapped_fields) == 1 else ""
                        c.execute(
                            "UPDATE monitor_group_checks SET name = ?, config_json = ?, updated_at = ? WHERE id = ?",
                            (pk_name, json.dumps(new_pk_cfg, ensure_ascii=False), stamp, r["id"]),
                        )
                        code_cfg = {
                            "anomalyKind": "definite",
                            "standardPkId": sid_int,
                            "fieldMapping": mapping,
                            "ignoreNull": True,
                            "cleanSpecialChars": clean_flag,
                        }
                        c.execute(
                            "INSERT INTO monitor_group_checks"
                            "(group_id, group_table_id, table_id, module, field_name, name, enabled, engine_override, "
                            "config_json, description, created_at, updated_at) "
                            "VALUES (?, ?, ?, 'invalid_code', ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                r["group_id"],
                                r["group_table_id"],
                                r["table_id"],
                                code_field_name,
                                code_name,
                                r["enabled"],
                                r["engine_override"],
                                json.dumps(code_cfg, ensure_ascii=False),
                                r["description"],
                                stamp,
                                stamp,
                            ),
                        )
                    else:
                        new_name = _rename_legacy_module_suffix(r["name"], mod)
                        if new_name != r["name"] or cfg != new_pk_cfg:
                            c.execute(
                                "UPDATE monitor_group_checks SET name = ?, config_json = ?, updated_at = ? WHERE id = ?",
                                (new_name, json.dumps(new_pk_cfg, ensure_ascii=False), stamp, r["id"]),
                            )
                else:
                    new_name = _rename_legacy_module_suffix(r["name"], mod)
                    if new_name != r["name"]:
                        c.execute(
                            "UPDATE monitor_group_checks SET name = ?, updated_at = ? WHERE id = ?",
                            (new_name, stamp, r["id"]),
                        )

    def start_scheduler(self):
        if self._scheduler_task is None or self._scheduler_task.done():
            self._scheduler_task = asyncio.create_task(self._scheduler_loop())

    async def stop(self):
        if self._scheduler_task and not self._scheduler_task.done():
            self._scheduler_task.cancel()
            await asyncio.gather(self._scheduler_task, return_exceptions=True)
        tasks = list(self.active_runs.values()) + list(self.active_group_runs.values())
        for t in tasks:
            if not t.done():
                t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _scheduler_loop(self):
        try:
            while True:
                await asyncio.sleep(15)
                try:
                    self._tick_schedules()
                except Exception:
                    log.exception("Monitor scheduler tick failed")
        except asyncio.CancelledError:
            raise

    def _tick_schedules(self, ref: datetime | None = None) -> list[int]:
        now_dt = (ref or cst_now()).astimezone(CST)
        triggered_runs: list[int] = []
        for row in self.db.all("SELECT * FROM monitor_schedules WHERE enabled = 1"):
            try:
                nxt_str = row.get("next_run_at")
                if not nxt_str:
                    continue
                try:
                    nxt_dt = datetime.fromisoformat(nxt_str).astimezone(CST)
                except ValueError:
                    continue
                if now_dt < nxt_dt:
                    continue

                new_next = compute_next_run(
                    True,
                    row["trigger_type"],
                    json.loads(row["daily_times_json"]),
                    row["interval_minutes"],
                    after=now_dt,
                )
                self.db.execute(
                    "UPDATE monitor_schedules SET next_run_at = ?, updated_at = ? WHERE id = ?",
                    (new_next, now(), row["id"]),
                )
                # Handle Monitor Group schedules separately from standalone rule schedules.
                if row["scope_type"] == "groups":
                    group_ids = self._resolve_schedule_groups(row)
                    if not group_ids:
                        continue
                    started_any = False
                    for gid in group_ids:
                        running_g = self.db.one(
                            "SELECT id FROM monitor_group_runs WHERE schedule_id = ? AND group_id = ? AND status = 'running'",
                            (row["id"], gid),
                        )
                        if running_g:
                            log.info(
                                "Monitor group schedule %s (group %s) skipped because run %s is still running",
                                row["id"],
                                gid,
                                running_g["id"],
                            )
                            continue
                        try:
                            grun = self.start_group_run(
                                gid,
                                trigger_type="schedule",
                                scope_label=f"定时计划：{row['name']}",
                                force_refresh=bool(row["force_refresh"]),
                                schedule_id=row["id"],
                            )
                            triggered_runs.append(grun["id"])
                            started_any = True
                        except MonitorError as e:
                            log.info("Monitor group schedule %s skipped group %s: %s", row["id"], gid, e.message)
                    if started_any:
                        self.db.execute("UPDATE monitor_schedules SET last_run_at = ? WHERE id = ?", (now(), row["id"]))
                    continue

                # Skip overlapping run of the same schedule.
                running = self.db.one(
                    "SELECT id FROM monitor_runs WHERE schedule_id = ? AND status = 'running'",
                    (row["id"],),
                )
                if running:
                    log.info("Monitor schedule %s skipped because run %s is still running", row["id"], running["id"])
                    continue
                rule_ids = self._resolve_schedule_rules(row)
                if not rule_ids:
                    continue
                run = self.start_run(
                    rule_ids=rule_ids,
                    trigger_type="schedule",
                    scope_label=f"定时计划：{row['name']}",
                    force_refresh=bool(row["force_refresh"]),
                    schedule_id=row["id"],
                )
                self.db.execute("UPDATE monitor_schedules SET last_run_at = ? WHERE id = ?", (now(), row["id"]))
                triggered_runs.append(run["id"])
            except Exception:
                log.exception("Monitor schedule %s tick failed", row.get("id"))
        return triggered_runs

    # ---- settings ----
    def get_settings(self) -> dict[str, Any]:
        saved = self.db.get_meta("monitor_settings") or {}
        merged = {**DEFAULT_SETTINGS, **saved}
        merged["ratioThresholds"] = merge_ratio_thresholds_settings(saved.get("ratioThresholds"))
        return merged

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        cur = self.get_settings()
        if "defaultEngine" in patch:
            if patch["defaultEngine"] not in ("spark_local", "guan_sql"):
                raise MonitorError("INVALID_ENGINE", "默认执行引擎必须是 spark_local 或 guan_sql")
            cur["defaultEngine"] = patch["defaultEngine"]
        if "detailLimit" in patch:
            raw_limit = patch["detailLimit"]
            if raw_limit is None or isinstance(raw_limit, bool):
                raise MonitorError("INVALID_DETAIL_LIMIT", "明细保存上限应在 50 ~ 10000 行之间")
            try:
                limit = int(raw_limit)
            except (TypeError, ValueError):
                raise MonitorError("INVALID_DETAIL_LIMIT", "明细保存上限必须为整数") from None
            if not 50 <= limit <= 10000:
                raise MonitorError("INVALID_DETAIL_LIMIT", "明细保存上限应在 50 ~ 10000 行之间")
            cur["detailLimit"] = limit
        if "autoStartSpark" in patch and patch["autoStartSpark"] is not None:
            cur["autoStartSpark"] = bool(patch["autoStartSpark"])
        if "ratioThresholds" in patch and patch["ratioThresholds"] is not None:
            raw_rt = patch["ratioThresholds"]
            if not isinstance(raw_rt, dict):
                raise MonitorError("INVALID_THRESHOLDS", "比例严重程度阈值配置格式无效")
            next_rt = merge_ratio_thresholds_settings(cur.get("ratioThresholds"))
            for mod, raw_pair in raw_rt.items():
                if mod not in RATIO_MODULES:
                    raise MonitorError("INVALID_THRESHOLDS", f"不支持为模块「{mod}」配置比例阈值")
                if raw_pair is None:
                    next_rt[mod] = dict(DEFAULT_RATIO_THRESHOLDS[mod])
                else:
                    next_rt[mod] = normalize_ratio_threshold_pair(raw_pair, f"「{MODULE_LABELS[mod]}」阈值")
            cur["ratioThresholds"] = next_rt
        self.db.set_meta("monitor_settings", cur)
        return cur

    def spark_status(self) -> dict[str, Any]:
        return self.spark.status()

    # ---- F4 special characters ----
    @staticmethod
    def _char_row(r: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": r["id"],
            "code": r["code"],
            "name": r["name"],
            "category": r["category"],
            "charValue": r["char_value"],
            "isRegex": bool(r["is_regex"]),
            "displayToken": r["display_token"],
            "matchMode": r["match_mode"],
            "usedForNullClean": bool(r["used_for_null_clean"]),
            "enabled": bool(r["enabled"]),
            "isBuiltin": bool(r["is_builtin"]),
            "description": r["description"],
            "sortOrder": r["sort_order"],
            "updatedAt": r["updated_at"],
        }

    def list_special_chars(self) -> list[dict[str, Any]]:
        rows = self.db.all("SELECT * FROM monitor_special_chars ORDER BY sort_order ASC, id ASC")
        return [self._char_row(r) for r in rows]

    def create_special_char(self, data: dict[str, Any]) -> dict[str, Any]:
        name = (data.get("name") or "").strip()
        char_value = data.get("charValue")
        if not name:
            raise MonitorError("INVALID_CHAR", "请填写特殊字符名称")
        if not isinstance(char_value, str) or char_value == "":
            raise MonitorError("INVALID_CHAR", "请填写要检测的字符或正则表达式")
        is_regex = bool(data.get("isRegex", False))
        if is_regex:
            validate_spark_regex(char_value, "特殊字符正则表达式")
        match_mode = data.get("matchMode") or "any"
        if match_mode not in ("any", "edge", "smart"):
            raise MonitorError("INVALID_MATCH_MODE", "匹配模式仅支持 any（任意位置）、smart（智能词间）或 edge（仅首尾）")
        if match_mode == "smart" and (is_regex or char_value != " "):
            raise MonitorError("INVALID_MATCH_MODE", "「智能词间」模式仅适用于半角空格")
        code = (data.get("code") or f"custom_{int(time.time() * 1000)}").strip()
        if not re.fullmatch(r"[A-Za-z0-9_]+", code):
            raise MonitorError("INVALID_CODE", "编码只能包含字母、数字和下划线")
        if self.db.one("SELECT 1 FROM monitor_special_chars WHERE code = ?", (code,)):
            raise MonitorError("DUPLICATE_CODE", f"特殊字符编码已存在：{code}", 409)
        display_token = (data.get("displayToken") or f"[{name[:4]}]").strip()
        category = (data.get("category") or "custom").strip()
        new_id = self.db.execute(
            "INSERT INTO monitor_special_chars"
            "(code, name, category, char_value, is_regex, display_token, match_mode, "
            "used_for_null_clean, enabled, is_builtin, description, sort_order, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
            (
                code,
                name,
                category,
                char_value,
                int(is_regex),
                display_token,
                match_mode,
                int(bool(data.get("usedForNullClean", False))),
                int(bool(data.get("enabled", True))),
                (data.get("description") or "").strip(),
                int(data.get("sortOrder", 200)),
                now(),
            ),
        )
        return self._char_row(self.db.one("SELECT * FROM monitor_special_chars WHERE id = ?", (new_id,)))

    def update_special_char(self, char_id: int, patch: dict[str, Any]) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM monitor_special_chars WHERE id = ?", (char_id,))
        if not row:
            raise MonitorError("NOT_FOUND", "特殊字符记录不存在", 404)
        cur = self._char_row(row)
        raw_name = patch["name"] if "name" in patch and patch["name"] is not None else cur["name"]
        name = str(raw_name).strip()
        if cur["isBuiltin"]:
            char_value = cur["charValue"]
            is_regex = cur["isRegex"]
        else:
            char_value = patch["charValue"] if "charValue" in patch and patch["charValue"] is not None else cur["charValue"]
            is_regex = bool(patch["isRegex"]) if "isRegex" in patch and patch["isRegex"] is not None else cur["isRegex"]
        match_mode = patch["matchMode"] if "matchMode" in patch and patch["matchMode"] is not None else cur["matchMode"]
        if not name or not isinstance(char_value, str) or char_value == "":
            raise MonitorError("INVALID_CHAR", "名称与检测字符不能为空")
        if is_regex:
            validate_spark_regex(char_value, "特殊字符正则表达式")
        if match_mode not in ("any", "edge", "smart"):
            raise MonitorError("INVALID_MATCH_MODE", "匹配模式仅支持 any、smart 或 edge")
        if match_mode == "smart" and (is_regex or char_value != " "):
            raise MonitorError("INVALID_MATCH_MODE", "「智能词间」模式仅适用于半角空格")
        category = str(patch["category"] if "category" in patch and patch["category"] is not None else cur["category"]).strip() or cur["category"]
        display_token = str(patch["displayToken"] if "displayToken" in patch and patch["displayToken"] is not None else cur["displayToken"]).strip() or cur["displayToken"]
        used_for_null = int(bool(patch["usedForNullClean"])) if "usedForNullClean" in patch and patch["usedForNullClean"] is not None else int(cur["usedForNullClean"])
        enabled = int(bool(patch["enabled"])) if "enabled" in patch and patch["enabled"] is not None else int(cur["enabled"])
        desc = str(patch["description"] if "description" in patch and patch["description"] is not None else cur["description"]).strip()
        self.db.execute(
            "UPDATE monitor_special_chars SET name = ?, category = ?, char_value = ?, is_regex = ?, "
            "display_token = ?, match_mode = ?, used_for_null_clean = ?, enabled = ?, description = ?, updated_at = ? "
            "WHERE id = ?",
            (
                name,
                category,
                char_value,
                int(is_regex),
                display_token,
                match_mode,
                used_for_null,
                enabled,
                desc,
                now(),
                char_id,
            ),
        )
        return self._char_row(self.db.one("SELECT * FROM monitor_special_chars WHERE id = ?", (char_id,)))

    def delete_special_char(self, char_id: int):
        row = self.db.one("SELECT * FROM monitor_special_chars WHERE id = ?", (char_id,))
        if not row:
            raise MonitorError("NOT_FOUND", "特殊字符记录不存在", 404)
        if row["is_builtin"]:
            raise MonitorError("BUILTIN_PROTECTED", "内置预置字符不可删除，可将其切换为停用", 400)
        self.db.execute("DELETE FROM monitor_special_chars WHERE id = ?", (char_id,))

    def reset_special_chars(self) -> list[dict[str, Any]]:
        stamp = now()
        with self.db.conn() as c:
            for item in DEFAULT_SPECIAL_CHARS:
                c.execute(
                    "INSERT INTO monitor_special_chars"
                    "(code, name, category, char_value, is_regex, display_token, match_mode, "
                    "used_for_null_clean, enabled, is_builtin, description, sort_order, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(code) DO UPDATE SET "
                    "name=excluded.name, category=excluded.category, char_value=excluded.char_value, "
                    "is_regex=excluded.is_regex, display_token=excluded.display_token, "
                    "match_mode=excluded.match_mode, used_for_null_clean=excluded.used_for_null_clean, "
                    "enabled=excluded.enabled, description=excluded.description, sort_order=excluded.sort_order, "
                    "updated_at=excluded.updated_at",
                    (
                        item["code"],
                        item["name"],
                        item["category"],
                        item["charValue"],
                        int(item["isRegex"]),
                        item["displayToken"],
                        item["matchMode"],
                        int(item["usedForNullClean"]),
                        int(item["enabled"]),
                        int(item["isBuiltin"]),
                        item["description"],
                        item["sortOrder"],
                        stamp,
                    ),
                )
        return self.list_special_chars()

    # ---- F2 monitored tables ----
    def _table_row(
        self,
        r: dict[str, Any],
        rule_counts: dict[int, int] | None = None,
        snaps: dict[str, Any] | None = None,
        group_counts: dict[int, int] | None = None,
        common_ids: set[str] | None = None,
    ) -> dict[str, Any]:
        return {
            "id": r["id"],
            "datasetId": r["dataset_id"],
            "datasetName": r["dataset_name"],
            "dirPath": r["dir_path"],
            "displayType": r["display_type"],
            "primaryKeys": json.loads(r["primary_keys_json"]),
            "ignoreBlankRows": bool(r["ignore_blank_rows"]),
            "filterSql": r["filter_sql"],
            "description": r["description"],
            "columns": json.loads(r["columns_json"]),
            "ruleCount": (rule_counts or {}).get(r["id"], 0),
            "groupCount": (group_counts or {}).get(r["id"], 0),
            "snapshot": (snaps or {}).get(r["dataset_id"]),
            "isCommonTable": r["dataset_id"] in (common_ids or set()),
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    def list_tables(self) -> list[dict[str, Any]]:
        rows = self.db.all("SELECT * FROM monitor_tables ORDER BY id ASC")
        counts = {
            r["table_id"]: r["cnt"]
            for r in self.db.all("SELECT table_id, COUNT(1) cnt FROM monitor_rules GROUP BY table_id")
        }
        g_counts = {
            r["table_id"]: r["cnt"]
            for r in self.db.all("SELECT table_id, COUNT(DISTINCT group_id) cnt FROM monitor_group_tables GROUP BY table_id")
        }
        snaps = self.spark.snapshot_map()
        common_ids = self.common_tables.enabled_dataset_ids() if self.common_tables is not None else set()
        return [self._table_row(r, counts, snaps, g_counts, common_ids) for r in rows]

    def get_table(self, table_id: int) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM monitor_tables WHERE id = ?", (table_id,))
        if not row:
            raise MonitorError("TABLE_NOT_FOUND", "被监控表不存在", 404)
        cnt = self.db.one("SELECT COUNT(1) cnt FROM monitor_rules WHERE table_id = ?", (table_id,))["cnt"]
        g_cnt = self.db.one(
            "SELECT COUNT(DISTINCT group_id) cnt FROM monitor_group_tables WHERE table_id = ?", (table_id,)
        )["cnt"]
        common_ids = self.common_tables.enabled_dataset_ids() if self.common_tables is not None else set()
        return self._table_row(row, {table_id: cnt}, self.spark.snapshot_map(), {table_id: g_cnt}, common_ids)

    async def _fetch_dataset_meta(self, dataset_id: str) -> dict[str, Any]:
        try:
            return await self.catalog.detail(dataset_id)
        except GuanError:
            ds = self.db.one("SELECT * FROM datasets WHERE ds_id = ?", (dataset_id,))
            if not ds:
                raise
            cached = self.catalog.cached_columns([dataset_id]).get(dataset_id, [])
            return {
                "id": ds["ds_id"],
                "name": ds["name"],
                "dirPath": ds["dir_path"],
                "displayType": ds["display_type"],
                "description": ds["description"] or "",
                "columns": cached,
            }

    async def create_table(self, data: dict[str, Any]) -> dict[str, Any]:
        dataset_id = (data.get("datasetId") or "").strip()
        if not dataset_id:
            raise MonitorError("INVALID_DATASET", "请选择观远数据集")
        if self.db.one("SELECT 1 FROM monitor_tables WHERE dataset_id = ?", (dataset_id,)):
            raise MonitorError("DUPLICATE_TABLE", "该观远数据集已在被监控表清单中", 409)

        meta = await self._fetch_dataset_meta(dataset_id)
        columns = meta.get("columns") or []
        pks = [str(k).strip() for k in (data.get("primaryKeys") or []) if str(k).strip()]
        if len(set(pks)) != len(pks):
            raise MonitorError("INVALID_PRIMARY_KEY", "主键字段不能重复选择")
        if columns and pks:
            valid = {c["name"] for c in columns}
            missing = [k for k in pks if k not in valid]
            if missing:
                raise MonitorError("INVALID_PRIMARY_KEY", f"主键字段不存在于表中：{'、'.join(missing)}")
        flt = validate_filter_sql(data.get("filterSql") or "", "被监控表前置过滤条件")
        display_type = meta.get("displayType")
        if "ignoreBlankRows" in data and data["ignoreBlankRows"] is not None:
            ignore_blank = bool(data["ignoreBlankRows"])
        else:
            ignore_blank = (display_type or "").upper() in FEISHU_LIKE_TYPES
        stamp = now()
        new_id = self.db.execute(
            "INSERT INTO monitor_tables"
            "(dataset_id, dataset_name, dir_path, display_type, primary_keys_json, ignore_blank_rows, "
            "filter_sql, description, columns_json, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                dataset_id,
                meta["name"],
                meta.get("dirPath") or "",
                display_type,
                json.dumps(pks, ensure_ascii=False),
                int(ignore_blank),
                flt,
                (data.get("description") or "").strip(),
                json.dumps(columns, ensure_ascii=False),
                stamp,
                stamp,
            ),
        )
        return self.get_table(new_id)

    def update_table(self, table_id: int, data: dict[str, Any]) -> dict[str, Any]:
        cur = self.get_table(table_id)
        raw_pks = data["primaryKeys"] if "primaryKeys" in data and data["primaryKeys"] is not None else cur["primaryKeys"]
        pks = [str(k).strip() for k in raw_pks if str(k).strip()]
        if len(set(pks)) != len(pks):
            raise MonitorError("INVALID_PRIMARY_KEY", "主键字段不能重复选择")
        if cur["columns"] and pks:
            valid = {c["name"] for c in cur["columns"]}
            missing = [k for k in pks if k not in valid]
            if missing:
                raise MonitorError("INVALID_PRIMARY_KEY", f"主键字段不存在于表中：{'、'.join(missing)}")
        if len(pks) != len(cur["primaryKeys"]):
            pk_dep_rules = self.db.all(
                "SELECT id, name, module, config_json FROM monitor_rules WHERE table_id = ? AND module IN ('primary_key', 'multi_source_diff') ORDER BY id ASC",
                (table_id,),
            )
            pk_dep_group_checks = self.db.all(
                "SELECT c.id, c.name, c.module, c.config_json, g.name AS group_name "
                "FROM monitor_group_checks c LEFT JOIN monitor_groups g ON g.id = c.group_id "
                "WHERE c.table_id = ? AND c.module IN ('primary_key', 'multi_source_diff') ORDER BY c.id ASC",
                (table_id,),
            )
            all_dep = [
                *pk_dep_rules,
                *[
                    {
                        "id": r["id"],
                        "name": f"[{r['group_name'] or '监控组'}] {r['name']}",
                        "module": r["module"],
                        "config_json": r["config_json"],
                    }
                    for r in pk_dep_group_checks
                ],
            ]
            if pks:
                blocking_rules = [r for r in all_dep if r["module"] == "multi_source_diff"]
            else:
                blocking_rules = all_dep
            if blocking_rules:
                names = "、".join(f"「{r['name']}」" for r in blocking_rules[:5]) + (" 等" if len(blocking_rules) > 5 else "")
                raise MonitorError(
                    "TABLE_PK_ARITY_LOCKED",
                    f"该表已被 {len(blocking_rules)} 条依赖主键的监控规则/监控组校验引用（{names}），不可更改主键字段数量或清空主键；请先调整或删除相关配置",
                    status=409,
                    referencingRules=[{"id": r["id"], "name": r["name"], "module": r["module"]} for r in blocking_rules],
                )
        raw_flt = data["filterSql"] if "filterSql" in data and data["filterSql"] is not None else cur["filterSql"]
        flt = validate_filter_sql(raw_flt, "被监控表前置过滤条件")
        ignore_blank = bool(data["ignoreBlankRows"]) if "ignoreBlankRows" in data and data["ignoreBlankRows"] is not None else cur["ignoreBlankRows"]
        raw_desc = data["description"] if "description" in data and data["description"] is not None else cur["description"]
        desc = str(raw_desc).strip()
        self.db.execute(
            "UPDATE monitor_tables SET primary_keys_json = ?, ignore_blank_rows = ?, filter_sql = ?, "
            "description = ?, updated_at = ? WHERE id = ?",
            (json.dumps(pks, ensure_ascii=False), int(ignore_blank), flt, desc, now(), table_id),
        )
        return self.get_table(table_id)

    def _prune_schedules(self, conn, scope_type: str, removed_ids: set[int]):
        if not removed_ids:
            return
        rows = [dict(r) for r in conn.execute("SELECT id, scope_ids_json, enabled FROM monitor_schedules WHERE scope_type = ?", (scope_type,))]
        stamp = now()
        for r in rows:
            try:
                ids = json.loads(r["scope_ids_json"])
            except ValueError:
                continue
            kept = [x for x in ids if not (isinstance(x, int) and x in removed_ids) and not (isinstance(x, str) and x.isdigit() and int(x) in removed_ids)]
            if len(kept) != len(ids):
                new_enabled = 0 if not kept else r["enabled"]
                new_next = None if not kept else None
                if not kept:
                    conn.execute(
                        "UPDATE monitor_schedules SET scope_ids_json = '[]', enabled = 0, next_run_at = NULL, updated_at = ? WHERE id = ?",
                        (stamp, r["id"]),
                    )
                else:
                    conn.execute(
                        "UPDATE monitor_schedules SET scope_ids_json = ?, updated_at = ? WHERE id = ?",
                        (json.dumps(kept, ensure_ascii=False), stamp, r["id"]),
                    )

    def delete_table(self, table_id: int, force: bool = False):
        self.get_table(table_id)
        rule_rows = self.db.all("SELECT id FROM monitor_rules WHERE table_id = ?", (table_id,))
        gt_rows = self.db.all("SELECT id, group_id FROM monitor_group_tables WHERE table_id = ?", (table_id,))
        cnt = len(rule_rows)
        g_cnt = len({int(r["group_id"]) for r in gt_rows})
        if (cnt > 0 or g_cnt > 0) and not force:
            parts = []
            if cnt > 0:
                parts.append(f"{cnt} 条独立规则")
            if g_cnt > 0:
                parts.append(f"{g_cnt} 个监控组")
            raise MonitorError(
                "TABLE_IN_USE",
                f"该被监控表已被 {'、'.join(parts)} 引用，请先移除相关配置（或确认强制删除）",
                409,
            )
        removed_rule_ids = {int(r["id"]) for r in rule_rows}
        with self.db.conn() as c:
            if force:
                c.execute("DELETE FROM monitor_rules WHERE table_id = ?", (table_id,))
                c.execute("DELETE FROM monitor_group_checks WHERE table_id = ?", (table_id,))
                c.execute("DELETE FROM monitor_group_tables WHERE table_id = ?", (table_id,))
                self._prune_schedules(c, "rules", removed_rule_ids)
            c.execute("DELETE FROM monitor_tables WHERE id = ?", (table_id,))
            self._prune_schedules(c, "tables", {table_id})

    async def refresh_table_schema(self, table_id: int) -> dict[str, Any]:
        cur = self.get_table(table_id)
        meta = await self.catalog.detail(cur["datasetId"])
        self.db.execute(
            "UPDATE monitor_tables SET dataset_name = ?, dir_path = ?, display_type = ?, columns_json = ?, updated_at = ? "
            "WHERE id = ?",
            (
                meta["name"],
                meta.get("dirPath") or "",
                meta.get("displayType"),
                json.dumps(meta.get("columns") or [], ensure_ascii=False),
                now(),
                table_id,
            ),
        )
        return self.get_table(table_id)

    async def sync_table_snapshot(self, table_id: int, force: bool = True) -> dict[str, Any]:
        cur = self.get_table(table_id)
        settings = self.get_settings()
        snap = await self._ensure_spark_dataset(
            cur["datasetId"],
            force_refresh=force,
            auto_start=settings["autoStartSpark"],
        )
        return {"table": self.get_table(table_id), "snapshot": snap}

    @staticmethod
    def _effective_group_table(table: dict[str, Any], gt_row: dict[str, Any] | None) -> dict[str, Any]:
        if not gt_row:
            return table
        group_flt = str(gt_row.get("filter_sql") or "").strip()
        if not group_flt:
            return table
        return {**table, "groupFilterSql": group_flt}

    def _resolve_table_with_optional_group(self, table_id: int, group_table_id: int | None) -> dict[str, Any]:
        table = self.get_table(table_id)
        if group_table_id is None:
            return table
        gt = self.db.one("SELECT * FROM monitor_group_tables WHERE id = ?", (int(group_table_id),))
        if not gt:
            raise MonitorError("GROUP_TABLE_NOT_FOUND", "监控组内不存在该表", 404)
        if int(gt["table_id"]) != int(table_id):
            raise MonitorError("GROUP_TABLE_MISMATCH", "监控组表与目标被监控表不匹配", 400)
        return self._effective_group_table(table, gt)

    async def sample_field_values(
        self,
        table_id: int,
        field_name: str,
        limit: int = 200,
        engine: str | None = None,
        group_table_id: int | None = None,
    ) -> list[dict[str, Any]]:
        if engine not in (None, "", "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持 spark_local 或 guan_sql")
        table = self._resolve_table_with_optional_group(table_id, group_table_id)
        settings = self.get_settings()
        eff_engine = self._effective_engine(engine or None)
        special_chars = self.list_special_chars()
        if eff_engine == "spark_local":
            await self._ensure_spark_dataset(table["datasetId"], force_refresh=False, auto_start=settings["autoStartSpark"])
            table = self._resolve_table_with_optional_group(table_id, group_table_id)
        sql, cols = compile_sample_values_sql(table, field_name, eff_engine, special_chars, limit=min(max(limit, 1), 500))
        rows = await self.spark.execute_query(
            sql,
            cols,
            eff_engine,
            [table["datasetId"]],
            auto_start_spark=settings["autoStartSpark"],
        )
        return [{"value": str(r["val"]), "count": to_int(r["cnt"])} for r in rows if r.get("val") is not None]

    # ---- standard codes (标准编码管理) ----
    def _standard_pk_rule_refs(self) -> dict[int, list[dict[str, Any]]]:
        refs: dict[int, list[dict[str, Any]]] = {}
        rows = self.db.all("SELECT id, name, config_json FROM monitor_rules WHERE module = 'invalid_code' ORDER BY id ASC")
        for r in rows:
            try:
                cfg = json.loads(r["config_json"])
            except ValueError:
                continue
            sid = cfg.get("standardPkId")
            if sid is None or sid == "":
                continue
            try:
                sid_int = int(sid)
            except (TypeError, ValueError):
                continue
            refs.setdefault(sid_int, []).append({"id": r["id"], "name": r["name"], "kind": "rule"})
        return refs

    def _standard_pk_group_refs(self) -> dict[int, list[dict[str, Any]]]:
        refs: dict[int, list[dict[str, Any]]] = {}
        rows = self.db.all(
            "SELECT c.id, c.name, c.group_id, c.config_json, g.name AS group_name "
            "FROM monitor_group_checks c LEFT JOIN monitor_groups g ON g.id = c.group_id "
            "WHERE c.module = 'invalid_code' ORDER BY c.id ASC"
        )
        for r in rows:
            try:
                cfg = json.loads(r["config_json"])
            except ValueError:
                continue
            sid = cfg.get("standardPkId")
            if sid is None or sid == "":
                continue
            try:
                sid_int = int(sid)
            except (TypeError, ValueError):
                continue
            gname = r.get("group_name") or f"监控组#{r['group_id']}"
            refs.setdefault(sid_int, []).append(
                {
                    "id": r["id"],
                    "groupId": r["group_id"],
                    "groupName": gname,
                    "name": f"[{gname}] {r['name']}",
                    "kind": "group_check",
                }
            )
        return refs

    def _standard_pk_row(
        self,
        r: dict[str, Any],
        refs_map: dict[int, list[dict[str, Any]]] | None = None,
        snaps: dict[str, Any] | None = None,
        group_refs_map: dict[int, list[dict[str, Any]]] | None = None,
    ) -> dict[str, Any]:
        refs = (refs_map or {}).get(r["id"], [])
        group_refs = (group_refs_map or {}).get(r["id"], [])
        all_refs = [*refs, *group_refs]
        try:
            last_val = json.loads(r["last_validation_json"]) if r["last_validation_json"] else {}
        except ValueError:
            last_val = {}
        source_mode = (r.get("source_mode") or "table").strip() or "table"
        custom_sql = r.get("custom_sql") or ""
        try:
            source_datasets = json.loads(r.get("source_datasets_json") or "[]")
        except ValueError:
            source_datasets = []
        if not isinstance(source_datasets, list):
            source_datasets = []
        if source_mode == "table" and r["dataset_id"] and not source_datasets:
            source_datasets = [{"datasetId": r["dataset_id"], "datasetName": r["dataset_name"]}]
        source_ds_ids = [s["datasetId"] for s in source_datasets if isinstance(s, dict) and s.get("datasetId")]
        snap_map = snaps or {}
        if source_mode == "sql":
            snap_list = [snap_map[d] for d in source_ds_ids if d in snap_map]
            primary_snap = snap_list[0] if snap_list else None
        else:
            primary_snap = snap_map.get(r["dataset_id"])
            snap_list = [primary_snap] if primary_snap else []
        return {
            "id": r["id"],
            "name": r["name"],
            "sourceMode": source_mode,
            "customSql": custom_sql,
            "sourceDatasets": source_datasets,
            "sourceDatasetIds": source_ds_ids,
            "strictUnique": bool(r.get("strict_unique", 0)),
            "datasetId": r["dataset_id"],
            "datasetName": r["dataset_name"],
            "dirPath": r["dir_path"],
            "displayType": r["display_type"],
            "primaryKeys": json.loads(r["primary_keys_json"]),
            "ignoreBlankRows": bool(r["ignore_blank_rows"]),
            "filterSql": r["filter_sql"],
            "engineOverride": r["engine_override"],
            "effectiveEngine": self._effective_engine(r["engine_override"]),
            "description": r["description"],
            "columns": json.loads(r["columns_json"]),
            "ruleCount": len(all_refs),
            "standaloneRuleCount": len(refs),
            "groupCheckCount": len(group_refs),
            "referencingRules": all_refs,
            "snapshot": primary_snap,
            "snapshots": snap_list,
            "lastValidationStatus": r["last_validation_status"],
            "lastValidation": last_val,
            "lastValidatedAt": r["last_validated_at"],
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    def list_standard_pks(self) -> list[dict[str, Any]]:
        rows = self.db.all("SELECT * FROM monitor_standard_pks ORDER BY id ASC")
        refs = self._standard_pk_rule_refs()
        g_refs = self._standard_pk_group_refs()
        snaps = self.spark.snapshot_map()
        return [self._standard_pk_row(r, refs, snaps, g_refs) for r in rows]

    def get_standard_pk(self, std_pk_id: int) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM monitor_standard_pks WHERE id = ?", (std_pk_id,))
        if not row:
            raise MonitorError("STANDARD_PK_NOT_FOUND", "标准编码配置不存在", 404)
        refs = self._standard_pk_rule_refs()
        g_refs = self._standard_pk_group_refs()
        return self._standard_pk_row(row, refs, self.spark.snapshot_map(), g_refs)

    def _enrich_standard_pk_for_compile(self, std_pk: dict[str, Any] | None) -> dict[str, Any] | None:
        if not std_pk or (std_pk.get("sourceMode") or "table") != "sql":
            return std_pk
        parsed = parse_and_resolve_standard_pk_sql(
            std_pk.get("customSql") or "",
            lambda name: catalog_lookup(self.db, name),
        )
        return {
            **std_pk,
            "customSql": parsed["normalizedSql"],
            "sparkLocalSql": parsed["sparkLocalSql"],
            "guanSql": parsed["guanSql"],
            "sourceDatasets": parsed["sourceDatasets"],
            "sourceDatasetIds": parsed["datasetIds"],
        }

    def _ensure_standard_pk_name_unique(self, name: str, exclude_id: int | None = None):
        if exclude_id is None:
            hit = self.db.one("SELECT id FROM monitor_standard_pks WHERE LOWER(name) = LOWER(?)", (name,))
        else:
            hit = self.db.one(
                "SELECT id FROM monitor_standard_pks WHERE LOWER(name) = LOWER(?) AND id <> ?",
                (name, exclude_id),
            )
        if hit:
            raise MonitorError("DUPLICATE_STANDARD_PK_NAME", f"标准编码名称已存在：「{name}」，请换一个区分名称", 409)

    async def probe_standard_pk_sql(self, data: dict[str, Any]) -> dict[str, Any]:
        custom_sql = str(data.get("customSql") or "")
        engine_override = data.get("engineOverride") or None
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        parsed = parse_and_resolve_standard_pk_sql(custom_sql, lambda name: catalog_lookup(self.db, name))
        engine = self._effective_engine(engine_override)
        settings = self.get_settings()
        force_refresh = bool(data.get("forceRefresh", False))
        if engine == "spark_local":
            for ds_id in parsed["datasetIds"]:
                await self._ensure_spark_dataset(
                    ds_id,
                    force_refresh=force_refresh,
                    auto_start=settings["autoStartSpark"],
                )
        sql_for_engine = parsed["sparkLocalSql"] if engine == "spark_local" else parsed["guanSql"]
        columns = await self.spark.probe_sql_columns(
            sql_for_engine,
            engine,
            parsed["datasetIds"],
            auto_start_spark=settings["autoStartSpark"],
        )
        if not columns:
            raise MonitorError("EMPTY_SCHEMA", "自定义 SQL 未返回任何字段，请检查 SELECT 列定义")
        return {
            "engineUsed": engine,
            "normalizedSql": parsed["normalizedSql"],
            "sparkLocalSql": parsed["sparkLocalSql"],
            "sourceDatasets": parsed["sourceDatasets"],
            "columns": columns,
            "suggestedPrimaryKeys": [columns[0]["name"]] if len(columns) == 1 else [],
        }

    async def validate_standard_pk_payload(
        self,
        data: dict[str, Any],
        *,
        meta: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        source_mode = (data.get("sourceMode") or "table").strip() or "table"
        if source_mode not in ("table", "sql"):
            raise MonitorError("INVALID_STANDARD_PK", "来源方式仅支持 table（单表）或 sql（自定义 SQL）")
        engine_override = data.get("engineOverride") or None
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        engine = self._effective_engine(engine_override)
        special_chars = self.list_special_chars()
        settings = self.get_settings()
        force_refresh = bool(data.get("forceRefresh", False))
        t0 = time.monotonic()

        if source_mode == "sql":
            custom_sql = str(data.get("customSql") or "")
            parsed = parse_and_resolve_standard_pk_sql(custom_sql, lambda name: catalog_lookup(self.db, name))
            snap_map: dict[str, Any] = {}
            if engine == "spark_local":
                for ds_id in parsed["datasetIds"]:
                    snap_map[ds_id] = await self._ensure_spark_dataset(
                        ds_id,
                        force_refresh=force_refresh,
                        auto_start=settings["autoStartSpark"],
                    )
            sql_for_engine = parsed["sparkLocalSql"] if engine == "spark_local" else parsed["guanSql"]
            columns = await self.spark.probe_sql_columns(
                sql_for_engine,
                engine,
                parsed["datasetIds"],
                auto_start_spark=settings["autoStartSpark"],
            )
            if not columns:
                raise MonitorError("EMPTY_SCHEMA", "自定义 SQL 未返回任何字段，请检查 SELECT 列定义")
            pks = [str(k).strip() for k in (data.get("primaryKeys") or []) if str(k).strip()]
            if not pks and len(columns) == 1:
                pks = [columns[0]["name"]]
            if not pks:
                raise MonitorError("INVALID_STANDARD_PK", "SQL 返回多列，请选择至少 1 个标准编码字段")
            if len(set(pks)) != len(pks):
                raise MonitorError("INVALID_STANDARD_PK", "标准编码字段不能重复选择")
            valid_cols = {c["name"] for c in columns}
            missing = [k for k in pks if k not in valid_cols]
            if missing:
                raise MonitorError("INVALID_PRIMARY_KEY", f"标准编码字段不存在于 SQL 输出列中：{'、'.join(missing)}")

            ignore_blank = bool(data["ignoreBlankRows"]) if "ignoreBlankRows" in data and data["ignoreBlankRows"] is not None else True
            strict_unique = bool(data.get("strictUnique", False))
            src_datasets = parsed["sourceDatasets"]
            primary_ds_id = src_datasets[0]["datasetId"] if src_datasets else ""
            ds_label = "、".join(s["datasetName"] for s in src_datasets) if src_datasets else "自定义 SQL"

            resolved = {
                "sourceMode": "sql",
                "customSql": parsed["normalizedSql"],
                "sparkLocalSql": parsed["sparkLocalSql"],
                "guanSql": parsed["guanSql"],
                "sourceDatasets": src_datasets,
                "sourceDatasetIds": parsed["datasetIds"],
                "strictUnique": strict_unique,
                "datasetId": primary_ds_id,
                "datasetName": ds_label,
                "dirPath": "",
                "displayType": "CUSTOM_SQL",
                "columns": columns,
                "primaryKeys": pks,
                "ignoreBlankRows": ignore_blank,
                "filterSql": "",
                "engineOverride": engine_override,
            }
            compiled = compile_standard_pk_validation(resolved, engine, special_chars, sample_limit=20)
            sum_rows = await self.spark.execute_query(
                compiled.summary_sql,
                compiled.summary_columns,
                engine,
                compiled.dataset_ids,
                auto_start_spark=settings["autoStartSpark"],
            )
            row = sum_rows[0] if sum_rows else {}
            raw_rows = to_int(row.get("raw_rows"))
            ignored_null_rows = to_int(row.get("ignored_null_rows"))
            total_rows = to_int(row.get("total_rows"))
            distinct_pk_count = to_int(row.get("distinct_pk_count"))
            null_pk_rows = to_int(row.get("null_pk_rows"))
            dup_pk_groups = to_int(row.get("dup_pk_groups"))
            dup_pk_rows = to_int(row.get("dup_pk_rows"))

            valid = (distinct_pk_count > 0) and (null_pk_rows == 0) and (not strict_unique or dup_pk_rows == 0)
            sample_rows: list[dict[str, Any]] = []
            if raw_rows > 0 and (not valid or dup_pk_rows > 0):
                sample_rows = await self.spark.execute_query(
                    compiled.sample_sql,
                    compiled.sample_columns,
                    engine,
                    compiled.dataset_ids,
                    auto_start_spark=settings["autoStartSpark"],
                )

            if valid:
                notes: list[str] = []
                if ignored_null_rows > 0:
                    notes.append(f"已自动忽略空编码 {ignored_null_rows:,} 行")
                if dup_pk_rows > 0:
                    notes.append(f"清洗归一化合并重复 {dup_pk_groups:,} 组（{dup_pk_rows:,} 行）")
                note_text = f"（{'，'.join(notes)}）" if notes else "（空值 0 行，重复 0 组）"
                message = f"校验通过：SQL 返回 {raw_rows:,} 行{note_text}，有效唯一标准编码 {distinct_pk_count:,} 个"
            elif distinct_pk_count == 0:
                message = "标准编码校验未通过：自定义 SQL 查询结果为空或全部为空编码（有效编码 0 个）"
            else:
                reasons: list[str] = []
                if null_pk_rows > 0:
                    reasons.append(f"存在 {null_pk_rows:,} 行编码为空")
                if strict_unique and dup_pk_rows > 0:
                    reasons.append(f"存在 {dup_pk_groups:,} 组（{dup_pk_rows:,} 行）编码重复或清洗后碰撞")
                message = f"标准编码校验未通过：SQL 返回 {raw_rows:,} 行，{'，'.join(reasons)}，请调整 SQL 或关闭严格零重复"

            elapsed_ms = int((time.monotonic() - t0) * 1000)
            validated_at = now()
            sample_columns = [{"key": c, "label": DETAIL_COLUMN_LABELS.get(c, c)} for c in compiled.sample_columns]
            validation = {
                "valid": valid,
                "status": "passed" if valid else "failed",
                "sourceMode": "sql",
                "engineUsed": engine,
                "rawRows": raw_rows,
                "ignoredNullRows": ignored_null_rows,
                "strictUnique": strict_unique,
                "totalRows": total_rows,
                "distinctPkCount": distinct_pk_count,
                "nullPkRows": null_pk_rows,
                "dupPkGroups": dup_pk_groups,
                "dupPkRows": dup_pk_rows,
                "normalizedFilterSql": "",
                "strippedLeadingAnd": False,
                "normalizedSql": parsed["normalizedSql"],
                "sourceDatasets": src_datasets,
                "columns": columns,
                "primaryKeys": pks,
                "message": message,
                "sampleColumns": sample_columns,
                "sampleRows": sample_rows,
                "summarySql": compiled.summary_sql,
                "snapshot": next(iter(snap_map.values()), None),
                "snapshots": list(snap_map.values()),
                "elapsedMs": elapsed_ms,
                "validatedAt": validated_at,
            }
            return validation, resolved

        dataset_id = (data.get("datasetId") or "").strip()
        if not dataset_id:
            raise MonitorError("INVALID_DATASET", "请选择标准编码来源数据集")

        ds_meta = meta or await self._fetch_dataset_meta(dataset_id)
        columns = ds_meta.get("columns") or []
        pks = [str(k).strip() for k in (data.get("primaryKeys") or []) if str(k).strip()]
        if not pks:
            raise MonitorError("INVALID_STANDARD_PK", "请至少选择 1 个标准编码字段")
        if len(set(pks)) != len(pks):
            raise MonitorError("INVALID_STANDARD_PK", "标准编码字段不能重复选择")
        if columns:
            valid_cols = {c["name"] for c in columns}
            missing = [k for k in pks if k not in valid_cols]
            if missing:
                raise MonitorError("INVALID_PRIMARY_KEY", f"标准编码字段不存在于表中：{'、'.join(missing)}")

        flt, stripped_and = validate_filter_sql_with_info(data.get("filterSql") or "", "标准编码前置过滤条件")
        display_type = ds_meta.get("displayType")
        if "ignoreBlankRows" in data and data["ignoreBlankRows"] is not None:
            ignore_blank = bool(data["ignoreBlankRows"])
        else:
            ignore_blank = (display_type or "").upper() in FEISHU_LIKE_TYPES

        src_datasets = [{"datasetId": dataset_id, "datasetName": ds_meta["name"]}]
        resolved = {
            "sourceMode": "table",
            "customSql": "",
            "sourceDatasets": src_datasets,
            "sourceDatasetIds": [dataset_id],
            "strictUnique": True,
            "datasetId": dataset_id,
            "datasetName": ds_meta["name"],
            "dirPath": ds_meta.get("dirPath") or "",
            "displayType": display_type,
            "columns": columns,
            "primaryKeys": pks,
            "ignoreBlankRows": ignore_blank,
            "filterSql": flt,
            "engineOverride": engine_override,
        }
        compiled = compile_standard_pk_validation(resolved, engine, special_chars, sample_limit=20)

        snap_info = None
        if engine == "spark_local":
            snap_info = await self._ensure_spark_dataset(
                dataset_id,
                force_refresh=force_refresh,
                auto_start=settings["autoStartSpark"],
            )

        sum_rows = await self.spark.execute_query(
            compiled.summary_sql,
            compiled.summary_columns,
            engine,
            [dataset_id],
            auto_start_spark=settings["autoStartSpark"],
        )
        row = sum_rows[0] if sum_rows else {}
        total_rows = to_int(row.get("total_rows"))
        distinct_pk_count = to_int(row.get("distinct_pk_count"))
        null_pk_rows = to_int(row.get("null_pk_rows"))
        dup_pk_groups = to_int(row.get("dup_pk_groups"))
        dup_pk_rows = to_int(row.get("dup_pk_rows"))

        valid = (total_rows > 0) and (null_pk_rows == 0) and (dup_pk_rows == 0)
        sample_rows = []
        if not valid and total_rows > 0:
            sample_rows = await self.spark.execute_query(
                compiled.sample_sql,
                compiled.sample_columns,
                engine,
                [dataset_id],
                auto_start_spark=settings["autoStartSpark"],
            )

        if valid:
            message = f"校验通过：过滤后共 {total_rows:,} 行，唯一标准编码 {distinct_pk_count:,} 个（空值 0 行，重复 0 组）"
        elif total_rows == 0:
            message = "标准编码校验未通过：前置过滤条件过滤后无任何数据（0 行），请检查过滤条件是否正确"
        else:
            reasons = []
            if null_pk_rows > 0:
                reasons.append(f"存在 {null_pk_rows:,} 行编码为空")
            if dup_pk_rows > 0:
                reasons.append(f"存在 {dup_pk_groups:,} 组（{dup_pk_rows:,} 行）编码重复")
            message = f"标准编码校验未通过：过滤后共 {total_rows:,} 行，{'，'.join(reasons)}，请调整编码字段或补充前置过滤条件"

        elapsed_ms = int((time.monotonic() - t0) * 1000)
        validated_at = now()
        sample_columns = [{"key": c, "label": DETAIL_COLUMN_LABELS.get(c, c)} for c in compiled.sample_columns]
        validation = {
            "valid": valid,
            "status": "passed" if valid else "failed",
            "sourceMode": "table",
            "engineUsed": engine,
            "rawRows": total_rows,
            "ignoredNullRows": 0,
            "strictUnique": True,
            "totalRows": total_rows,
            "distinctPkCount": distinct_pk_count,
            "nullPkRows": null_pk_rows,
            "dupPkGroups": dup_pk_groups,
            "dupPkRows": dup_pk_rows,
            "normalizedFilterSql": flt,
            "strippedLeadingAnd": stripped_and,
            "sourceDatasets": src_datasets,
            "columns": columns,
            "primaryKeys": pks,
            "message": message,
            "sampleColumns": sample_columns,
            "sampleRows": sample_rows,
            "summarySql": compiled.summary_sql,
            "snapshot": snap_info,
            "elapsedMs": elapsed_ms,
            "validatedAt": validated_at,
        }
        return validation, resolved

    @staticmethod
    def _compact_validation_for_storage(validation: dict[str, Any]) -> dict[str, Any]:
        keep_samples = (not validation["valid"]) or (validation.get("sourceMode") == "sql" and to_int(validation.get("dupPkRows")) > 0)
        return {
            "valid": validation["valid"],
            "status": validation["status"],
            "sourceMode": validation.get("sourceMode") or "table",
            "engineUsed": validation["engineUsed"],
            "rawRows": validation.get("rawRows", validation["totalRows"]),
            "ignoredNullRows": validation.get("ignoredNullRows", 0),
            "strictUnique": validation.get("strictUnique", True),
            "totalRows": validation["totalRows"],
            "distinctPkCount": validation["distinctPkCount"],
            "nullPkRows": validation["nullPkRows"],
            "dupPkGroups": validation["dupPkGroups"],
            "dupPkRows": validation["dupPkRows"],
            "message": validation["message"],
            "sampleColumns": validation["sampleColumns"] if keep_samples else [],
            "sampleRows": validation["sampleRows"][:20] if keep_samples else [],
            "elapsedMs": validation["elapsedMs"],
            "validatedAt": validation["validatedAt"],
        }

    async def create_standard_pk(self, data: dict[str, Any]) -> dict[str, Any]:
        raw_name = (data.get("name") or "").strip()
        if raw_name:
            self._ensure_standard_pk_name_unique(raw_name)
        validation, resolved = await self.validate_standard_pk_payload(data)
        name = raw_name or f"{resolved['datasetName']} · {' + '.join(resolved['primaryKeys'])}"
        self._ensure_standard_pk_name_unique(name)
        if not validation["valid"]:
            raise MonitorError(
                "STANDARD_PK_VALIDATION_FAILED",
                validation["message"],
                status=400,
                validation=validation,
            )
        stamp = now()
        compact = self._compact_validation_for_storage(validation)
        new_id = self.db.execute(
            "INSERT INTO monitor_standard_pks"
            "(name, source_mode, custom_sql, source_datasets_json, strict_unique, "
            "dataset_id, dataset_name, dir_path, display_type, primary_keys_json, ignore_blank_rows, "
            "filter_sql, engine_override, description, columns_json, last_validation_status, last_validation_json, "
            "last_validated_at, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                name,
                resolved["sourceMode"],
                resolved["customSql"],
                json.dumps(resolved["sourceDatasets"], ensure_ascii=False),
                int(bool(resolved.get("strictUnique", False))),
                resolved["datasetId"],
                resolved["datasetName"],
                resolved["dirPath"],
                resolved["displayType"],
                json.dumps(resolved["primaryKeys"], ensure_ascii=False),
                int(resolved["ignoreBlankRows"]),
                resolved["filterSql"],
                resolved["engineOverride"],
                (data.get("description") or "").strip(),
                json.dumps(resolved["columns"], ensure_ascii=False),
                "passed",
                json.dumps(compact, ensure_ascii=False),
                validation["validatedAt"],
                stamp,
                stamp,
            ),
        )
        return self.get_standard_pk(new_id)

    async def update_standard_pk(self, std_pk_id: int, data: dict[str, Any]) -> dict[str, Any]:
        cur = self.get_standard_pk(std_pk_id)
        source_mode = (data.get("sourceMode") or cur["sourceMode"] or "table").strip() or "table"
        if source_mode not in ("table", "sql"):
            raise MonitorError("INVALID_STANDARD_PK", "来源方式仅支持 table 或 sql")
        engine_override = (data["engineOverride"] or None) if "engineOverride" in data else cur["engineOverride"]
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        desc = (data["description"] if "description" in data and data["description"] is not None else cur["description"]).strip()

        if source_mode == "sql":
            custom_sql = str(data["customSql"] if "customSql" in data and data["customSql"] is not None else cur["customSql"])
            ignore_blank = bool(data["ignoreBlankRows"]) if "ignoreBlankRows" in data and data["ignoreBlankRows"] is not None else cur["ignoreBlankRows"]
            strict_unique = bool(data["strictUnique"]) if "strictUnique" in data and data["strictUnique"] is not None else cur["strictUnique"]
            pks_raw = data["primaryKeys"] if "primaryKeys" in data and data["primaryKeys"] is not None else cur["primaryKeys"]
            pks = [str(k).strip() for k in pks_raw if str(k).strip()]
            name_raw = data.get("name") if "name" in data and data["name"] is not None else cur["name"]
            needs_validation = (
                source_mode != cur["sourceMode"]
                or custom_sql.strip().rstrip(";").strip() != (cur["customSql"] or "").strip().rstrip(";").strip()
                or pks != cur["primaryKeys"]
                or ignore_blank != cur["ignoreBlankRows"]
                or strict_unique != cur["strictUnique"]
                or engine_override != cur["engineOverride"]
                or cur["lastValidationStatus"] != "passed"
                or bool(data.get("forceRefresh"))
            )
            if pks and len(pks) != len(cur["primaryKeys"]) and cur["referencingRules"]:
                names = "、".join(f"「{r['name']}」" for r in cur["referencingRules"][:5])
                raise MonitorError(
                    "STANDARD_PK_ARITY_LOCKED",
                    f"该标准编码已被 {len(cur['referencingRules'])} 条规则/监控组校验引用（{names}），不可更改编码字段数量；如需不同字段数请新建一条标准编码",
                    status=409,
                )
            if needs_validation:
                validation, resolved = await self.validate_standard_pk_payload(
                    {
                        "sourceMode": "sql",
                        "customSql": custom_sql,
                        "primaryKeys": pks,
                        "ignoreBlankRows": ignore_blank,
                        "strictUnique": strict_unique,
                        "engineOverride": engine_override,
                        "forceRefresh": bool(data.get("forceRefresh", False)),
                    }
                )
                pks = resolved["primaryKeys"]
                if len(pks) != len(cur["primaryKeys"]) and cur["referencingRules"]:
                    names = "、".join(f"「{r['name']}」" for r in cur["referencingRules"][:5])
                    raise MonitorError(
                        "STANDARD_PK_ARITY_LOCKED",
                        f"该标准编码已被 {len(cur['referencingRules'])} 条规则/监控组校验引用（{names}），不可更改编码字段数量",
                        status=409,
                    )
                if not validation["valid"]:
                    raise MonitorError(
                        "STANDARD_PK_VALIDATION_FAILED",
                        validation["message"],
                        status=400,
                        validation=validation,
                    )
                name = name_raw.strip() or f"{resolved['datasetName']} · {' + '.join(pks)}"
                self._ensure_standard_pk_name_unique(name, exclude_id=std_pk_id)
                compact = self._compact_validation_for_storage(validation)
                stamp = now()
                with self.db.conn() as c:
                    c.execute(
                        "UPDATE monitor_standard_pks SET name = ?, source_mode = 'sql', custom_sql = ?, "
                        "source_datasets_json = ?, strict_unique = ?, dataset_id = ?, dataset_name = ?, "
                        "dir_path = '', display_type = 'CUSTOM_SQL', columns_json = ?, primary_keys_json = ?, "
                        "ignore_blank_rows = ?, filter_sql = '', engine_override = ?, description = ?, "
                        "last_validation_status = 'passed', last_validation_json = ?, last_validated_at = ?, updated_at = ? "
                        "WHERE id = ?",
                        (
                            name,
                            resolved["customSql"],
                            json.dumps(resolved["sourceDatasets"], ensure_ascii=False),
                            int(strict_unique),
                            resolved["datasetId"],
                            resolved["datasetName"],
                            json.dumps(resolved["columns"], ensure_ascii=False),
                            json.dumps(pks, ensure_ascii=False),
                            int(ignore_blank),
                            engine_override,
                            desc,
                            json.dumps(compact, ensure_ascii=False),
                            validation["validatedAt"],
                            stamp,
                            std_pk_id,
                        ),
                    )
                    self._remap_standard_pk_references(c, cur["primaryKeys"], pks, cur["referencingRules"], stamp)
            else:
                name = name_raw.strip() or cur["name"]
                self._ensure_standard_pk_name_unique(name, exclude_id=std_pk_id)
                self.db.execute(
                    "UPDATE monitor_standard_pks SET name = ?, description = ?, updated_at = ? WHERE id = ?",
                    (name, desc, now(), std_pk_id),
                )
            return self.get_standard_pk(std_pk_id)

        pks_raw = data["primaryKeys"] if "primaryKeys" in data and data["primaryKeys"] is not None else cur["primaryKeys"]
        pks = [str(k).strip() for k in pks_raw if str(k).strip()]
        if not pks:
            raise MonitorError("INVALID_STANDARD_PK", "请至少选择 1 个标准编码字段")
        if len(set(pks)) != len(pks):
            raise MonitorError("INVALID_STANDARD_PK", "标准编码字段不能重复选择")
        if cur["columns"]:
            valid_cols = {c["name"] for c in cur["columns"]}
            missing = [k for k in pks if k not in valid_cols]
            if missing:
                raise MonitorError("INVALID_PRIMARY_KEY", f"标准编码字段不存在于表中：{'、'.join(missing)}")

        name_raw = data.get("name") if "name" in data and data["name"] is not None else cur["name"]
        name = name_raw.strip() or f"{cur['datasetName']} · {' + '.join(pks)}"
        self._ensure_standard_pk_name_unique(name, exclude_id=std_pk_id)

        ignore_blank = bool(data["ignoreBlankRows"]) if "ignoreBlankRows" in data and data["ignoreBlankRows"] is not None else cur["ignoreBlankRows"]
        flt_raw = data["filterSql"] if "filterSql" in data and data["filterSql"] is not None else cur["filterSql"]
        flt = validate_filter_sql(flt_raw, "标准编码前置过滤条件")

        needs_validation = (
            source_mode != cur["sourceMode"]
            or pks != cur["primaryKeys"]
            or ignore_blank != cur["ignoreBlankRows"]
            or flt != cur["filterSql"]
            or engine_override != cur["engineOverride"]
            or cur["lastValidationStatus"] != "passed"
            or bool(data.get("forceRefresh"))
        )

        # If referenced by rules with different key arity, reject key count change cleanly.
        if len(pks) != len(cur["primaryKeys"]) and cur["referencingRules"]:
            names = "、".join(f"「{r['name']}」" for r in cur["referencingRules"][:5])
            raise MonitorError(
                "STANDARD_PK_ARITY_LOCKED",
                f"该标准编码已被 {len(cur['referencingRules'])} 条规则/监控组校验引用（{names}），不可更改编码字段数量；如需不同字段数请新建一条标准编码",
                status=409,
            )

        if needs_validation:
            try:
                meta = await self._fetch_dataset_meta(cur["datasetId"])
            except GuanError:
                meta = {
                    "id": cur["datasetId"],
                    "name": cur["datasetName"],
                    "dirPath": cur["dirPath"],
                    "displayType": cur["displayType"],
                    "columns": cur["columns"],
                }
            validation, resolved = await self.validate_standard_pk_payload(
                {
                    "sourceMode": "table",
                    "datasetId": cur["datasetId"],
                    "primaryKeys": pks,
                    "ignoreBlankRows": ignore_blank,
                    "filterSql": flt,
                    "engineOverride": engine_override,
                    "forceRefresh": bool(data.get("forceRefresh", False)),
                },
                meta=meta,
            )
            if not validation["valid"]:
                raise MonitorError(
                    "STANDARD_PK_VALIDATION_FAILED",
                    validation["message"],
                    status=400,
                    validation=validation,
                )
            compact = self._compact_validation_for_storage(validation)
            stamp = now()
            with self.db.conn() as c:
                c.execute(
                    "UPDATE monitor_standard_pks SET name = ?, source_mode = 'table', custom_sql = '', "
                    "source_datasets_json = ?, strict_unique = 1, dataset_name = ?, dir_path = ?, display_type = ?, "
                    "columns_json = ?, primary_keys_json = ?, ignore_blank_rows = ?, "
                    "filter_sql = ?, engine_override = ?, description = ?, last_validation_status = 'passed', "
                    "last_validation_json = ?, last_validated_at = ?, updated_at = ? WHERE id = ?",
                    (
                        name,
                        json.dumps(resolved["sourceDatasets"], ensure_ascii=False),
                        resolved["datasetName"],
                        resolved["dirPath"],
                        resolved["displayType"],
                        json.dumps(resolved["columns"], ensure_ascii=False),
                        json.dumps(pks, ensure_ascii=False),
                        int(ignore_blank),
                        flt,
                        engine_override,
                        desc,
                        json.dumps(compact, ensure_ascii=False),
                        validation["validatedAt"],
                        stamp,
                        std_pk_id,
                    ),
                )
                self._remap_standard_pk_references(c, cur["primaryKeys"], pks, cur["referencingRules"], stamp)
        else:
            self.db.execute(
                "UPDATE monitor_standard_pks SET name = ?, description = ?, updated_at = ? WHERE id = ?",
                (name, desc, now(), std_pk_id),
            )
        return self.get_standard_pk(std_pk_id)

    @staticmethod
    def _remap_standard_pk_references(
        conn,
        old_pks: list[str],
        new_pks: list[str],
        refs: list[dict[str, Any]],
        stamp: str,
    ):
        if set(new_pks) == set(old_pks) or not refs:
            return
        rename = {old: new_pks[i] for i, old in enumerate(old_pks) if i < len(new_pks)}
        for ref in refs:
            table_name = "monitor_group_checks" if ref.get("kind") == "group_check" else "monitor_rules"
            rrow = conn.execute(f"SELECT config_json FROM {table_name} WHERE id = ?", (ref["id"],)).fetchone()
            if not rrow:
                continue
            try:
                rcfg = json.loads(rrow["config_json"])
            except ValueError:
                continue
            changed = False
            if "standardKeyColumns" in rcfg:
                rcfg.pop("standardKeyColumns", None)
                changed = True
            if isinstance(rcfg.get("standardKeyMapping"), dict):
                rcfg["standardKeyMapping"] = {k: rename.get(v, v) for k, v in rcfg["standardKeyMapping"].items()}
                changed = True
            if isinstance(rcfg.get("fieldMapping"), dict):
                rcfg["fieldMapping"] = {k: rename.get(v, v) for k, v in rcfg["fieldMapping"].items()}
                changed = True
            if changed:
                conn.execute(
                    f"UPDATE {table_name} SET config_json = ?, updated_at = ? WHERE id = ?",
                    (json.dumps(rcfg, ensure_ascii=False), stamp, ref["id"]),
                )

    async def revalidate_standard_pk(self, std_pk_id: int, force_refresh: bool = False) -> dict[str, Any]:
        cur = self.get_standard_pk(std_pk_id)
        if cur["sourceMode"] == "sql":
            validation, resolved = await self.validate_standard_pk_payload(
                {
                    "sourceMode": "sql",
                    "customSql": cur["customSql"],
                    "primaryKeys": cur["primaryKeys"],
                    "ignoreBlankRows": cur["ignoreBlankRows"],
                    "strictUnique": cur["strictUnique"],
                    "engineOverride": cur["engineOverride"],
                    "forceRefresh": force_refresh,
                }
            )
            compact = self._compact_validation_for_storage(validation)
            self.db.execute(
                "UPDATE monitor_standard_pks SET source_datasets_json = ?, dataset_id = ?, dataset_name = ?, "
                "columns_json = ?, last_validation_status = ?, last_validation_json = ?, last_validated_at = ?, updated_at = ? "
                "WHERE id = ?",
                (
                    json.dumps(resolved["sourceDatasets"], ensure_ascii=False),
                    resolved["datasetId"],
                    resolved["datasetName"],
                    json.dumps(resolved["columns"], ensure_ascii=False),
                    validation["status"],
                    json.dumps(compact, ensure_ascii=False),
                    validation["validatedAt"],
                    now(),
                    std_pk_id,
                ),
            )
            return {"standardPk": self.get_standard_pk(std_pk_id), "validation": validation}

        try:
            meta = await self._fetch_dataset_meta(cur["datasetId"])
        except GuanError:
            meta = {
                "id": cur["datasetId"],
                "name": cur["datasetName"],
                "dirPath": cur["dirPath"],
                "displayType": cur["displayType"],
                "columns": cur["columns"],
            }
        validation, resolved = await self.validate_standard_pk_payload(
            {
                "sourceMode": "table",
                "datasetId": cur["datasetId"],
                "primaryKeys": cur["primaryKeys"],
                "ignoreBlankRows": cur["ignoreBlankRows"],
                "filterSql": cur["filterSql"],
                "engineOverride": cur["engineOverride"],
                "forceRefresh": force_refresh,
            },
            meta=meta,
        )
        compact = self._compact_validation_for_storage(validation)
        self.db.execute(
            "UPDATE monitor_standard_pks SET dataset_name = ?, dir_path = ?, display_type = ?, columns_json = ?, "
            "last_validation_status = ?, last_validation_json = ?, last_validated_at = ?, updated_at = ? WHERE id = ?",
            (
                resolved["datasetName"],
                resolved["dirPath"],
                resolved["displayType"],
                json.dumps(resolved["columns"], ensure_ascii=False),
                validation["status"],
                json.dumps(compact, ensure_ascii=False),
                validation["validatedAt"],
                now(),
                std_pk_id,
            ),
        )
        return {"standardPk": self.get_standard_pk(std_pk_id), "validation": validation}

    async def refresh_standard_pk_schema(self, std_pk_id: int) -> dict[str, Any]:
        cur = self.get_standard_pk(std_pk_id)
        if cur["sourceMode"] == "sql":
            probed = await self.probe_standard_pk_sql(
                {
                    "customSql": cur["customSql"],
                    "engineOverride": cur["engineOverride"],
                    "forceRefresh": False,
                }
            )
            self.db.execute(
                "UPDATE monitor_standard_pks SET source_datasets_json = ?, dataset_name = ?, columns_json = ?, updated_at = ? "
                "WHERE id = ?",
                (
                    json.dumps(probed["sourceDatasets"], ensure_ascii=False),
                    "、".join(s["datasetName"] for s in probed["sourceDatasets"]) or "自定义 SQL",
                    json.dumps(probed["columns"], ensure_ascii=False),
                    now(),
                    std_pk_id,
                ),
            )
            return self.get_standard_pk(std_pk_id)
        meta = await self.catalog.detail(cur["datasetId"])
        self.db.execute(
            "UPDATE monitor_standard_pks SET dataset_name = ?, dir_path = ?, display_type = ?, columns_json = ?, updated_at = ? "
            "WHERE id = ?",
            (
                meta["name"],
                meta.get("dirPath") or "",
                meta.get("displayType"),
                json.dumps(meta.get("columns") or [], ensure_ascii=False),
                now(),
                std_pk_id,
            ),
        )
        return self.get_standard_pk(std_pk_id)

    async def sync_standard_pk_snapshot(self, std_pk_id: int, force: bool = True) -> dict[str, Any]:
        cur = self.get_standard_pk(std_pk_id)
        settings = self.get_settings()
        if cur["sourceMode"] == "sql":
            parsed = parse_and_resolve_standard_pk_sql(cur["customSql"], lambda name: catalog_lookup(self.db, name))
            snaps = []
            for ds_id in parsed["datasetIds"]:
                snaps.append(
                    await self._ensure_spark_dataset(
                        ds_id,
                        force_refresh=force,
                        auto_start=settings["autoStartSpark"],
                    )
                )
            return {
                "standardPk": self.get_standard_pk(std_pk_id),
                "snapshot": snaps[0] if snaps else None,
                "snapshots": snaps,
            }
        snap = await self._ensure_spark_dataset(
            cur["datasetId"],
            force_refresh=force,
            auto_start=settings["autoStartSpark"],
        )
        return {"standardPk": self.get_standard_pk(std_pk_id), "snapshot": snap}

    def delete_standard_pk(self, std_pk_id: int):
        cur = self.get_standard_pk(std_pk_id)
        refs = cur["referencingRules"]
        if refs:
            names = "、".join(f"「{r['name']}」" for r in refs[:5]) + (" 等" if len(refs) > 5 else "")
            raise MonitorError(
                "STANDARD_PK_IN_USE",
                f"该标准编码已被 {len(refs)} 条异常编码规则/监控组校验引用（{names}），请先修改或删除相关配置后再移除",
                status=409,
                referencingRules=refs,
            )
        self.db.execute("DELETE FROM monitor_standard_pks WHERE id = ?", (std_pk_id,))

    # ---- rules ----
    def _effective_engine(self, engine_override: str | None) -> str:
        if engine_override in ("spark_local", "guan_sql"):
            return engine_override
        return self.get_settings()["defaultEngine"]

    def _effective_rule_engine(
        self,
        engine_override: str | None,
        standard_pk: dict[str, Any] | None = None,
    ) -> str:
        if engine_override in ("spark_local", "guan_sql"):
            return engine_override
        if standard_pk and standard_pk.get("engineOverride") == "guan_sql":
            return "guan_sql"
        return self.get_settings()["defaultEngine"]

    def _cached_dataset_columns(self, dataset_id: str) -> list[dict[str, Any]]:
        if not dataset_id:
            return []
        mt = self.db.one("SELECT columns_json FROM monitor_tables WHERE dataset_id = ?", (dataset_id,))
        if mt and mt.get("columns_json"):
            try:
                cols = json.loads(mt["columns_json"])
                if cols:
                    return cols
            except ValueError:
                pass
        return self.catalog.cached_columns([dataset_id]).get(dataset_id, [])

    def _rule_latest_map(self) -> dict[int, dict[str, Any]]:
        """Return each rule's latest result + delta compared to its previous non-error run using SQL windowing."""
        latest_rows = self.db.all(
            "SELECT id, run_id, rule_id, engine_used, status, total_rows, anomaly_rows, anomaly_rate, "
            "summary_json, detail_truncated, error, elapsed_ms, executed_at "
            "FROM ("
            "  SELECT id, run_id, rule_id, engine_used, status, total_rows, anomaly_rows, anomaly_rate, "
            "  summary_json, detail_truncated, error, elapsed_ms, executed_at, "
            "  ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY id DESC) AS rn "
            "  FROM monitor_rule_results"
            ") WHERE rn = 1"
        )
        if not latest_rows:
            return {}
        prev_rows = self.db.all(
            "SELECT rule_id, anomaly_rows "
            "FROM ("
            "  SELECT rule_id, anomaly_rows, "
            "  ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY id DESC) AS rn "
            "  FROM monitor_rule_results WHERE status <> 'error'"
            ") WHERE rn = 2"
        )
        prev_valid = {r["rule_id"]: r["anomaly_rows"] for r in prev_rows}
        latest: dict[int, dict[str, Any]] = {}
        for r in latest_rows:
            rid = r["rule_id"]
            item = {
                "resultId": r["id"],
                "runId": r["run_id"],
                "engineUsed": r["engine_used"],
                "status": r["status"],
                "totalRows": r["total_rows"],
                "anomalyRows": r["anomaly_rows"],
                "anomalyRate": r["anomaly_rate"],
                "summary": json.loads(r["summary_json"]),
                "detailTruncated": bool(r["detail_truncated"]),
                "error": r["error"],
                "elapsedMs": r["elapsed_ms"],
                "executedAt": r["executed_at"],
                "deltaAnomalies": None,
            }
            if item["status"] != "error" and rid in prev_valid:
                item["deltaAnomalies"] = item["anomalyRows"] - prev_valid[rid]
            latest[rid] = item
        return latest

    @staticmethod
    def _apply_result_evaluation(
        module: str,
        item: dict[str, Any] | None,
        thresholds: dict[str, Any] | None,
        anomaly_kind: str = "definite",
    ) -> dict[str, Any] | None:
        if item is None:
            return None
        out = dict(item)
        eff_kind = "definite" if module == "primary_key" else (anomaly_kind or "definite")
        summary_obj = out.get("summary")
        empty_failed = bool(out.get("emptyFailed")) or (
            isinstance(summary_obj, dict) and bool(summary_obj.get("emptyFailed"))
        )
        status, severity = evaluate_ratio_status(
            module,
            str(out.get("status") or ""),
            to_int(out.get("anomalyRows")),
            to_int(out.get("totalRows")),
            out.get("anomalyRate"),
            thresholds,
            anomaly_kind=eff_kind,
            empty_failed=empty_failed,
        )
        out["status"] = status
        out["severity"] = severity
        out["anomalyKind"] = eff_kind
        if empty_failed:
            out["emptyFailed"] = True
        if thresholds is not None:
            out["effectiveThresholds"] = thresholds
        else:
            out.pop("effectiveThresholds", None)
        return out

    def _rule_row(
        self,
        r: dict[str, Any],
        tables_by_id: dict[int, dict[str, Any]],
        latest_map: dict[int, dict[str, Any]] | None = None,
        standard_pks_by_id: dict[int, dict[str, Any]] | None = None,
        settings: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        tbl = tables_by_id.get(r["table_id"])
        cfg = json.loads(r["config_json"])
        eff_settings = settings if settings is not None else self.get_settings()
        anomaly_kind = resolve_anomaly_kind(r["module"], cfg)
        eff_thresholds = resolve_effective_thresholds(r["module"], cfg, eff_settings)
        std_pk_summary = None
        std_pk_full = None
        if r["module"] == "invalid_code":
            sid = cfg.get("standardPkId")
            if sid is not None and sid != "":
                try:
                    sp = (standard_pks_by_id or {}).get(int(sid))
                except (TypeError, ValueError):
                    sp = None
                if sp:
                    std_pk_full = sp
                    std_pk_summary = {
                        "id": sp["id"],
                        "name": sp["name"],
                        "sourceMode": sp.get("sourceMode") or "table",
                        "customSql": sp.get("customSql") or "",
                        "sourceDatasets": sp.get("sourceDatasets") or [],
                        "datasetId": sp["datasetId"],
                        "datasetName": sp["datasetName"],
                        "primaryKeys": sp["primaryKeys"],
                        "filterSql": sp["filterSql"],
                        "lastValidationStatus": sp["lastValidationStatus"],
                        "distinctPkCount": sp["lastValidation"].get("distinctPkCount"),
                        "fieldMapping": cfg.get("fieldMapping"),
                    }
        latest_res = self._apply_result_evaluation(
            r["module"],
            (latest_map or {}).get(r["id"]),
            eff_thresholds,
            anomaly_kind=anomaly_kind,
        )
        return {
            "id": r["id"],
            "module": r["module"],
            "moduleLabel": MODULE_LABELS.get(r["module"], r["module"]),
            "name": r["name"],
            "tableId": r["table_id"],
            "datasetId": tbl["datasetId"] if tbl else None,
            "datasetName": tbl["datasetName"] if tbl else "(表已删除)",
            "tableDescription": tbl["description"] if tbl else "",
            "primaryKeys": tbl["primaryKeys"] if tbl else [],
            "enabled": bool(r["enabled"]),
            "engineOverride": r["engine_override"],
            "effectiveEngine": self._effective_rule_engine(r["engine_override"], std_pk_full),
            "anomalyKind": anomaly_kind,
            "effectiveThresholds": eff_thresholds,
            "config": cfg,
            "standardPk": std_pk_summary,
            "description": r["description"],
            "latestResult": latest_res,
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    def list_rules(self, module: str | None = None, table_id: int | None = None) -> list[dict[str, Any]]:
        clauses, params = [], []
        if module:
            clauses.append("module = ?")
            params.append(module)
        if table_id is not None:
            clauses.append("table_id = ?")
            params.append(table_id)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = self.db.all(f"SELECT * FROM monitor_rules{where} ORDER BY id DESC", params)
        tables = {t["id"]: t for t in self.list_tables()}
        standard_pks = {s["id"]: s for s in self.list_standard_pks()}
        latest = self._rule_latest_map()
        settings = self.get_settings()
        return [self._rule_row(r, tables, latest, standard_pks, settings) for r in rows]

    def get_rule(self, rule_id: int) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM monitor_rules WHERE id = ?", (rule_id,))
        if not row:
            raise MonitorError("RULE_NOT_FOUND", "监控规则不存在", 404)
        tables = {t["id"]: t for t in self.list_tables()}
        standard_pks = {s["id"]: s for s in self.list_standard_pks()}
        return self._rule_row(row, tables, self._rule_latest_map(), standard_pks, self.get_settings())

    def _resolve_standard_pk_for_rule(
        self,
        module: str,
        config: dict[str, Any],
        standard_pks_by_id: dict[int, dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        if module != "invalid_code":
            return None
        sid = config.get("standardPkId")
        if sid is None or sid == "":
            raise MonitorError(
                "STANDARD_PK_REQUIRED",
                "异常编码检测必须先在「标准编码管理」中配置并选择一个标准编码来源",
            )
        try:
            sid_int = int(sid)
        except (TypeError, ValueError):
            raise MonitorError("STANDARD_PK_NOT_FOUND", "所选标准编码 ID 无效") from None
        if standard_pks_by_id is not None:
            sp = standard_pks_by_id.get(sid_int)
            if not sp:
                raise MonitorError("STANDARD_PK_NOT_FOUND", f"关联的标准编码（#{sid_int}）不存在或已被删除", 404)
            return sp
        return self.get_standard_pk(sid_int)

    @staticmethod
    def _normalize_rule_config(
        module: str,
        config: dict[str, Any],
        standard_pk: dict[str, Any] | None,
        *,
        anomaly_kind: Any = None,
        require_anomaly_kind: bool = False,
    ) -> dict[str, Any]:
        raw_kind = anomaly_kind if anomaly_kind is not None else (config or {}).get("anomalyKind")
        kind = validate_anomaly_kind(module, raw_kind, required=require_anomaly_kind)
        if module in RATIO_MODULES:
            cleaned = dict(config or {})
            cleaned["anomalyKind"] = kind
            if module == "multi_source_diff" and "includeUnmatched" not in cleaned:
                cleaned["includeUnmatched"] = False
            raw_th = cleaned.get("severityThresholds")
            if raw_th is None or (isinstance(raw_th, dict) and not raw_th):
                cleaned.pop("severityThresholds", None)
            else:
                cleaned["severityThresholds"] = normalize_ratio_threshold_pair(
                    raw_th, f"「{MODULE_LABELS.get(module, module)}」自定义阈值"
                )
            return cleaned
        if module == "primary_key":
            return {
                "cleanSpecialChars": bool(config.get("cleanSpecialChars", config.get("trimBeforeCompare", True))),
            }
        if module == "invalid_code":
            std_pks = list(standard_pk.get("primaryKeys") or []) if standard_pk else []
            mapping = normalize_code_field_mapping(
                config.get("fieldMapping"),
                fallback_field=config.get("field"),
                std_pks=std_pks,
            )
            cleaned_code: dict[str, Any] = {
                "anomalyKind": kind,
                "standardPkId": standard_pk["id"] if standard_pk else config.get("standardPkId"),
                "fieldMapping": mapping,
                "ignoreNull": bool(config.get("ignoreNull", True)),
                "cleanSpecialChars": bool(config.get("cleanSpecialChars", config.get("trimBeforeCompare", True))),
            }
            return cleaned_code
        if module == "custom_sql":
            raw_sql = str(config.get("customSql") or "").strip().rstrip(";").strip()
            pass_cond, _ = validate_pass_condition_sql(str(config.get("passCondition") or ""))
            raw_bindings = config.get("tableBindings")
            bindings = (
                {str(k).strip(): str(v).strip() for k, v in raw_bindings.items() if str(k).strip() and str(v).strip()}
                if isinstance(raw_bindings, dict)
                else {}
            )
            raw_probed = config.get("probedColumns")
            probed_cols = (
                [
                    {
                        "name": str(c.get("name") or "").strip(),
                        "type": str(c.get("type") or "STRING").upper(),
                        "comment": str(c.get("comment") or ""),
                    }
                    for c in raw_probed
                    if isinstance(c, dict) and str(c.get("name") or "").strip()
                ]
                if isinstance(raw_probed, list)
                else []
            )
            cleaned_custom: dict[str, Any] = {
                "anomalyKind": kind,
                "customSql": raw_sql,
                "passCondition": pass_cond,
                "failOnEmpty": bool(config.get("failOnEmpty", False)),
            }
            if bindings:
                cleaned_custom["tableBindings"] = bindings
            if probed_cols:
                cleaned_custom["probedColumns"] = probed_cols
            return cleaned_custom
        cleaned = dict(config or {})
        cleaned["anomalyKind"] = kind
        return cleaned

    def _catalog_lookup(self, name: str) -> list[dict[str, Any]]:
        return catalog_lookup(self.db, name)

    def _custom_sql_dataset_ids(self, table: dict[str, Any], config: dict[str, Any], special_chars: list[dict[str, Any]]) -> list[str]:
        bindings = config.get("tableBindings") if isinstance(config.get("tableBindings"), dict) else None
        try:
            parsed = parse_and_resolve_custom_sql(
                str(config.get("customSql") or ""),
                table,
                lookup_fn=self._catalog_lookup,
                bindings=bindings,
                engine="spark_local",
                special_chars=special_chars,
            )
            return list(parsed["datasetIds"])
        except MonitorError:
            saved = config.get("sourceDatasetIds")
            if isinstance(saved, list):
                return [str(d).strip() for d in saved if str(d).strip()]
            return [table["datasetId"]] if table.get("datasetId") else []

    def _validate_rule_payload(
        self,
        module: str,
        table_id: int,
        engine_override: str | None,
        config: dict[str, Any],
        *,
        anomaly_kind: Any = None,
        require_anomaly_kind: bool = False,
    ) -> tuple[CompiledRule, dict[str, Any]]:
        if module not in MODULES:
            raise MonitorError("UNKNOWN_MODULE", f"未知监控模块：{module}")
        if engine_override not in (None, "", "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        table = self.get_table(table_id)
        std_pk = self._enrich_standard_pk_for_compile(self._resolve_standard_pk_for_rule(module, config))
        engine = self._effective_rule_engine(engine_override or None, std_pk)
        normalized_cfg = self._normalize_rule_config(
            module,
            config,
            std_pk,
            anomaly_kind=anomaly_kind,
            require_anomaly_kind=require_anomaly_kind,
        )
        target_cols = (
            self._cached_dataset_columns(str(normalized_cfg.get("targetDatasetId") or "").strip())
            if module == "multi_source_diff"
            else None
        )
        compiled = compile_rule(
            module,
            table,
            normalized_cfg,
            engine,
            self.list_special_chars(),
            self.get_settings()["detailLimit"],
            standard_pk=std_pk,
            target_columns=target_cols,
            lookup_fn=self._catalog_lookup if module == "custom_sql" else None,
        )
        if module == "custom_sql":
            normalized_cfg["sourceDatasets"] = compiled.meta.get("sourceDatasets") or []
            normalized_cfg["sourceDatasetIds"] = list(compiled.dataset_ids)
            normalized_cfg["usesTablePlaceholder"] = bool(compiled.meta.get("usesTablePlaceholder"))
        return compiled, normalized_cfg

    def create_rule(self, data: dict[str, Any]) -> dict[str, Any]:
        module = data["module"]
        table_id = int(data["tableId"])
        engine_override = data.get("engineOverride") or None
        config = dict(data.get("config") or {})
        raw_kind = data.get("anomalyKind") if "anomalyKind" in data else config.get("anomalyKind")
        _, normalized_cfg = self._validate_rule_payload(
            module,
            table_id,
            engine_override,
            config,
            anomaly_kind=raw_kind,
            require_anomaly_kind=(module != "primary_key"),
        )
        table = self.get_table(table_id)
        raw_name = (data.get("name") or "").strip()
        name = raw_name or f"{table['datasetName']} · {MODULE_LABELS[module]}"
        stamp = now()
        new_id = self.db.execute(
            "INSERT INTO monitor_rules"
            "(module, name, table_id, enabled, engine_override, config_json, description, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                module,
                name,
                table_id,
                int(bool(data.get("enabled", True))),
                engine_override,
                json.dumps(normalized_cfg, ensure_ascii=False),
                str(data.get("description") or "").strip(),
                stamp,
                stamp,
            ),
        )
        return self.get_rule(new_id)

    def update_rule(self, rule_id: int, data: dict[str, Any]) -> dict[str, Any]:
        cur = self.get_rule(rule_id)
        module = data["module"] if "module" in data and data["module"] is not None else cur["module"]
        table_id = int(data["tableId"]) if "tableId" in data and data["tableId"] is not None else cur["tableId"]
        engine_override = (data["engineOverride"] or None) if "engineOverride" in data else cur["engineOverride"]
        config = dict(data["config"]) if "config" in data and data["config"] is not None else dict(cur["config"])
        enabled = bool(data["enabled"]) if "enabled" in data and data["enabled"] is not None else cur["enabled"]
        explicit_kind = data.get("anomalyKind") if "anomalyKind" in data and data["anomalyKind"] is not None else None
        if explicit_kind is not None:
            raw_kind = explicit_kind
        elif "anomalyKind" in config and config["anomalyKind"] not in (None, ""):
            raw_kind = config["anomalyKind"]
        else:
            raw_kind = cur["anomalyKind"]
        spec_changed = any(k in data for k in ("module", "tableId", "engineOverride", "config", "anomalyKind"))
        if enabled or spec_changed:
            _, normalized_cfg = self._validate_rule_payload(
                module,
                table_id,
                engine_override,
                config,
                anomaly_kind=raw_kind,
                require_anomaly_kind=False,
            )
        else:
            normalized_cfg = config
        raw_name = data["name"] if "name" in data and data["name"] is not None else cur["name"]
        name = str(raw_name).strip() or cur["name"]
        raw_desc = data["description"] if "description" in data and data["description"] is not None else cur["description"]
        desc = str(raw_desc).strip()
        self.db.execute(
            "UPDATE monitor_rules SET module = ?, name = ?, table_id = ?, enabled = ?, engine_override = ?, "
            "config_json = ?, description = ?, updated_at = ? WHERE id = ?",
            (module, name, table_id, int(enabled), engine_override, json.dumps(normalized_cfg, ensure_ascii=False), desc, now(), rule_id),
        )
        return self.get_rule(rule_id)

    def delete_rule(self, rule_id: int):
        self.get_rule(rule_id)
        with self.db.conn() as c:
            c.execute("DELETE FROM monitor_rules WHERE id = ?", (rule_id,))
            self._prune_schedules(c, "rules", {rule_id})

    def preview_sql(self, data: dict[str, Any]) -> dict[str, Any]:
        module = data["module"]
        table_id = int(data["tableId"])
        engine_override = data.get("engineOverride") or None
        config = data.get("config") or {}
        compiled, _ = self._validate_rule_payload(module, table_id, engine_override, config)
        return {
            "engine": compiled.engine,
            "datasetIds": compiled.dataset_ids,
            "summarySql": compiled.summary_sql,
            "detailSql": compiled.detail_sql,
            "extraSqls": {k: v[0] for k, v in compiled.extra_queries.items()},
            "meta": compiled.meta,
        }

    async def probe_custom_sql(self, data: dict[str, Any]) -> dict[str, Any]:
        """Parse custom SQL, sync referenced local snapshots if needed, and probe output columns."""
        t0 = time.monotonic()
        table_id = int(data["tableId"])
        raw_gt_id = data.get("groupTableId")
        group_table_id = int(raw_gt_id) if raw_gt_id is not None and raw_gt_id != "" else None
        table = self._resolve_table_with_optional_group(table_id, group_table_id)
        engine_override = data.get("engineOverride") or None
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        engine = self._effective_engine(engine_override)
        force_refresh = bool(data.get("forceRefresh", False))
        bindings = data.get("tableBindings") if isinstance(data.get("tableBindings"), dict) else None
        special_chars = self.list_special_chars()
        settings = self.get_settings()

        parsed = parse_and_resolve_custom_sql(
            str(data.get("customSql") or ""),
            table,
            lookup_fn=self._catalog_lookup,
            bindings=bindings,
            engine=engine,
            special_chars=special_chars,
        )
        if engine == "spark_local":
            for ds_id in parsed["datasetIds"]:
                await self._ensure_spark_dataset(
                    ds_id,
                    force_refresh=force_refresh,
                    auto_start=settings["autoStartSpark"],
                )
        columns = await self.spark.probe_sql_columns(
            parsed["effectiveSql"],
            engine,
            parsed["datasetIds"],
            auto_start_spark=settings["autoStartSpark"],
            reject_duplicates=True,
        )
        if not columns:
            raise MonitorError("EMPTY_COLUMNS", "自定义 SQL 未返回任何有效输出列")

        pass_cond_raw = str(data.get("passCondition") or "").strip()
        pass_cond_valid: bool | None = None
        pass_cond_error: str | None = None
        normalized_pass_cond = ""
        if pass_cond_raw:
            try:
                normalized_pass_cond, _ = validate_pass_condition_sql(pass_cond_raw)
                pass_cond_valid = True
            except MonitorError as e:
                pass_cond_valid = False
                pass_cond_error = e.message

        return {
            "engineUsed": engine,
            "columns": columns,
            "sourceDatasets": parsed["sourceDatasets"],
            "datasetIds": parsed["datasetIds"],
            "usesTablePlaceholder": parsed["usesTablePlaceholder"],
            "normalizedSql": parsed["normalizedSql"],
            "passConditionValid": pass_cond_valid,
            "passConditionError": pass_cond_error,
            "normalizedPassCondition": normalized_pass_cond,
            "elapsedMs": int((time.monotonic() - t0) * 1000),
        }

    async def test_custom_sql(self, data: dict[str, Any]) -> dict[str, Any]:
        """Run a live dry-run of a custom SQL rule and return summary + up to sampleLimit failing rows."""
        t0 = time.monotonic()
        table_id = int(data["tableId"])
        raw_gt_id = data.get("groupTableId")
        group_table_id = int(raw_gt_id) if raw_gt_id is not None and raw_gt_id != "" else None
        table = self._resolve_table_with_optional_group(table_id, group_table_id)
        engine_override = data.get("engineOverride") or None
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        engine = self._effective_engine(engine_override)
        force_refresh = bool(data.get("forceRefresh", False))
        sample_limit = max(1, min(int(data.get("sampleLimit") or 20), 100))
        special_chars = self.list_special_chars()
        settings = self.get_settings()

        cfg = {
            "customSql": str(data.get("customSql") or ""),
            "passCondition": str(data.get("passCondition") or ""),
            "failOnEmpty": bool(data.get("failOnEmpty", False)),
            "tableBindings": data.get("tableBindings") if isinstance(data.get("tableBindings"), dict) else {},
        }
        compiled = compile_rule(
            "custom_sql",
            table,
            cfg,
            engine,
            special_chars,
            sample_limit,
            lookup_fn=self._catalog_lookup,
        )
        if engine == "spark_local":
            for ds_id in compiled.dataset_ids:
                await self._ensure_spark_dataset(
                    ds_id,
                    force_refresh=force_refresh,
                    auto_start=settings["autoStartSpark"],
                )

        parsed = parse_and_resolve_custom_sql(
            cfg["customSql"],
            table,
            lookup_fn=self._catalog_lookup,
            bindings=cfg["tableBindings"],
            engine=engine,
            special_chars=special_chars,
        )
        probed_cols = await self.spark.probe_sql_columns(
            parsed["effectiveSql"],
            engine,
            compiled.dataset_ids,
            auto_start_spark=settings["autoStartSpark"],
            reject_duplicates=True,
        )
        sum_rows = await self.spark.execute_query(
            compiled.summary_sql,
            compiled.summary_columns,
            engine,
            compiled.dataset_ids,
            auto_start_spark=settings["autoStartSpark"],
        )
        summary, total_rows, anomaly_rows, should_fetch_detail, _ = self._build_summary(
            compiled, sum_rows[0] if sum_rows else {}, {}
        )
        sample_col_names = [c["name"] for c in probed_cols]
        sample_rows: list[dict[str, Any]] = []
        if should_fetch_detail:
            sample_col_names, sample_rows = await self.spark.execute_dynamic_query(
                compiled.detail_sql,
                engine,
                compiled.dataset_ids,
                auto_start_spark=settings["autoStartSpark"],
            )
        sample_columns = [{"key": c, "label": DETAIL_COLUMN_LABELS.get(c, c)} for c in sample_col_names]
        return {
            "engineUsed": engine,
            "totalRows": total_rows,
            "passedRows": summary["passedRows"],
            "anomalyRows": anomaly_rows,
            "passRate": summary["passRate"],
            "emptyFailed": bool(summary.get("emptyFailed")),
            "columns": probed_cols,
            "sourceDatasets": compiled.meta.get("sourceDatasets") or [],
            "usesTablePlaceholder": bool(compiled.meta.get("usesTablePlaceholder")),
            "normalizedSql": compiled.meta.get("customSql") or "",
            "passCondition": compiled.meta.get("passCondition") or "",
            "sampleColumns": sample_columns,
            "sampleRows": sample_rows,
            "summarySql": compiled.summary_sql,
            "detailSql": compiled.detail_sql,
            "elapsedMs": int((time.monotonic() - t0) * 1000),
        }

    # ---- schedules ----
    @staticmethod
    def _schedule_row(r: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": r["id"],
            "name": r["name"],
            "enabled": bool(r["enabled"]),
            "triggerType": r["trigger_type"],
            "dailyTimes": json.loads(r["daily_times_json"]),
            "intervalMinutes": r["interval_minutes"],
            "scopeType": r["scope_type"],
            "scopeIds": json.loads(r["scope_ids_json"]),
            "forceRefresh": bool(r["force_refresh"]),
            "lastRunAt": r["last_run_at"],
            "nextRunAt": r["next_run_at"],
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    def list_schedules(self) -> list[dict[str, Any]]:
        return [self._schedule_row(r) for r in self.db.all("SELECT * FROM monitor_schedules ORDER BY id DESC")]

    def get_schedule(self, schedule_id: int) -> dict[str, Any]:
        r = self.db.one("SELECT * FROM monitor_schedules WHERE id = ?", (schedule_id,))
        if not r:
            raise MonitorError("SCHEDULE_NOT_FOUND", "定时计划不存在", 404)
        return self._schedule_row(r)

    @staticmethod
    def _validate_scope_ids(scope_type: str, raw_ids: list[Any]) -> list[Any]:
        if scope_type == "all":
            return []
        if not raw_ids:
            raise MonitorError("INVALID_SCHEDULE", "请选择定时监控覆盖的模块、表、规则或监控组")
        if scope_type == "modules":
            cleaned = list(dict.fromkeys(str(x).strip() for x in raw_ids if str(x).strip()))
            invalid = [m for m in cleaned if m not in MODULES]
            if invalid or not cleaned:
                raise MonitorError("INVALID_SCHEDULE", "包含无效的监控模块标识")
            return cleaned
        cleaned_ints: list[int] = []
        for x in raw_ids:
            if isinstance(x, bool):
                raise MonitorError("INVALID_SCHEDULE", "作用域 ID 必须为整数")
            try:
                v = int(x)
            except (TypeError, ValueError):
                raise MonitorError("INVALID_SCHEDULE", "作用域 ID 必须为整数") from None
            if v not in cleaned_ints:
                cleaned_ints.append(v)
        if not cleaned_ints:
            raise MonitorError("INVALID_SCHEDULE", "请选择定时监控覆盖的表、规则或监控组")
        return cleaned_ints

    def create_schedule(self, data: dict[str, Any]) -> dict[str, Any]:
        name = (data.get("name") or "").strip()
        if not name:
            raise MonitorError("INVALID_SCHEDULE", "请填写定时计划名称")
        trigger_type = data.get("triggerType") or "daily_times"
        daily_times = parse_daily_times(data.get("dailyTimes") or []) if trigger_type == "daily_times" else []
        raw_interval = data.get("intervalMinutes") if trigger_type == "interval" else None
        if trigger_type == "interval":
            if raw_interval is None or isinstance(raw_interval, bool):
                raise MonitorError("INVALID_SCHEDULE", "定时间隔应在 1 ~ 10080 分钟之间")
            try:
                interval_minutes = int(raw_interval)
            except (TypeError, ValueError):
                raise MonitorError("INVALID_SCHEDULE", "定时间隔必须为整数分钟") from None
            if not 1 <= interval_minutes <= 10080:
                raise MonitorError("INVALID_SCHEDULE", "定时间隔应在 1 ~ 10080 分钟之间")
        else:
            interval_minutes = None
        scope_type = data.get("scopeType") or "all"
        if scope_type not in ("all", "modules", "tables", "rules", "groups"):
            raise MonitorError("INVALID_SCHEDULE", "定时作用域无效")
        scope_ids = self._validate_scope_ids(scope_type, list(data.get("scopeIds") or []))
        enabled = bool(data.get("enabled", True))
        next_run = compute_next_run(enabled, trigger_type, daily_times, interval_minutes)
        stamp = now()
        new_id = self.db.execute(
            "INSERT INTO monitor_schedules"
            "(name, enabled, trigger_type, daily_times_json, interval_minutes, scope_type, scope_ids_json, "
            "force_refresh, last_run_at, next_run_at, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
            (
                name,
                int(enabled),
                trigger_type,
                json.dumps(daily_times, ensure_ascii=False),
                interval_minutes,
                scope_type,
                json.dumps(scope_ids, ensure_ascii=False),
                int(bool(data.get("forceRefresh", False))),
                next_run,
                stamp,
                stamp,
            ),
        )
        return self.get_schedule(new_id)

    def update_schedule(self, schedule_id: int, data: dict[str, Any]) -> dict[str, Any]:
        cur = self.get_schedule(schedule_id)
        name = str(data["name"] if "name" in data and data["name"] is not None else cur["name"]).strip()
        if not name:
            raise MonitorError("INVALID_SCHEDULE", "请填写定时计划名称")
        trigger_type = data["triggerType"] if "triggerType" in data and data["triggerType"] is not None else cur["triggerType"]
        daily_times = (
            parse_daily_times(data["dailyTimes"] if "dailyTimes" in data and data["dailyTimes"] is not None else cur["dailyTimes"])
            if trigger_type == "daily_times"
            else []
        )
        if trigger_type == "interval":
            raw_interval = data["intervalMinutes"] if "intervalMinutes" in data and data["intervalMinutes"] is not None else cur["intervalMinutes"]
            if raw_interval is None or isinstance(raw_interval, bool):
                raise MonitorError("INVALID_SCHEDULE", "定时间隔应在 1 ~ 10080 分钟之间")
            try:
                interval_minutes = int(raw_interval)
            except (TypeError, ValueError):
                raise MonitorError("INVALID_SCHEDULE", "定时间隔必须为整数分钟") from None
            if not 1 <= interval_minutes <= 10080:
                raise MonitorError("INVALID_SCHEDULE", "定时间隔应在 1 ~ 10080 分钟之间")
        else:
            interval_minutes = None
        scope_type = data["scopeType"] if "scopeType" in data and data["scopeType"] is not None else cur["scopeType"]
        if scope_type not in ("all", "modules", "tables", "rules", "groups"):
            raise MonitorError("INVALID_SCHEDULE", "定时作用域无效")
        raw_scope_ids = list(data["scopeIds"]) if "scopeIds" in data and data["scopeIds"] is not None else cur["scopeIds"]
        scope_ids = self._validate_scope_ids(scope_type, raw_scope_ids)
        enabled = bool(data["enabled"]) if "enabled" in data and data["enabled"] is not None else cur["enabled"]
        force_refresh = bool(data["forceRefresh"]) if "forceRefresh" in data and data["forceRefresh"] is not None else cur["forceRefresh"]
        next_run = compute_next_run(enabled, trigger_type, daily_times, interval_minutes)
        self.db.execute(
            "UPDATE monitor_schedules SET name = ?, enabled = ?, trigger_type = ?, daily_times_json = ?, "
            "interval_minutes = ?, scope_type = ?, scope_ids_json = ?, force_refresh = ?, next_run_at = ?, updated_at = ? "
            "WHERE id = ?",
            (
                name,
                int(enabled),
                trigger_type,
                json.dumps(daily_times, ensure_ascii=False),
                interval_minutes,
                scope_type,
                json.dumps(scope_ids, ensure_ascii=False),
                int(force_refresh),
                next_run,
                now(),
                schedule_id,
            ),
        )
        return self.get_schedule(schedule_id)

    def delete_schedule(self, schedule_id: int):
        self.get_schedule(schedule_id)
        self.db.execute("DELETE FROM monitor_schedules WHERE id = ?", (schedule_id,))

    def _resolve_schedule_groups(self, row: dict[str, Any]) -> list[int]:
        if row["scope_type"] != "groups":
            return []
        scope_ids = json.loads(row["scope_ids_json"])
        if not scope_ids:
            return []
        marks = ",".join("?" * len(scope_ids))
        return [
            r["id"]
            for r in self.db.all(
                f"SELECT id FROM monitor_groups WHERE enabled = 1 AND id IN ({marks}) ORDER BY id ASC",
                scope_ids,
            )
        ]

    def _resolve_schedule_rules(self, row: dict[str, Any]) -> list[int]:
        scope_type = row["scope_type"]
        scope_ids = json.loads(row["scope_ids_json"])
        if scope_type == "all":
            return [r["id"] for r in self.db.all("SELECT id FROM monitor_rules WHERE enabled = 1 ORDER BY id ASC")]
        if not scope_ids or scope_type == "groups":
            return []
        if scope_type == "modules":
            marks = ",".join("?" * len(scope_ids))
            return [r["id"] for r in self.db.all(f"SELECT id FROM monitor_rules WHERE enabled = 1 AND module IN ({marks}) ORDER BY id ASC", scope_ids)]
        if scope_type == "tables":
            marks = ",".join("?" * len(scope_ids))
            return [r["id"] for r in self.db.all(f"SELECT id FROM monitor_rules WHERE enabled = 1 AND table_id IN ({marks}) ORDER BY id ASC", scope_ids)]
        marks = ",".join("?" * len(scope_ids))
        return [r["id"] for r in self.db.all(f"SELECT id FROM monitor_rules WHERE enabled = 1 AND id IN ({marks}) ORDER BY id ASC", scope_ids)]

    def run_schedule_now(self, schedule_id: int) -> dict[str, Any]:
        row = self.db.one("SELECT * FROM monitor_schedules WHERE id = ?", (schedule_id,))
        if not row:
            raise MonitorError("SCHEDULE_NOT_FOUND", "定时计划不存在", 404)
        if row["scope_type"] == "groups":
            group_ids = self._resolve_schedule_groups(row)
            if not group_ids:
                raise MonitorError("NO_RULES_TO_RUN", "该计划作用域下没有已启用的监控组")
            runs: list[dict[str, Any]] = []
            for gid in group_ids:
                try:
                    runs.append(
                        self.start_group_run(
                            gid,
                            trigger_type="manual",
                            scope_label=f"手动触发计划：{row['name']}",
                            force_refresh=bool(row["force_refresh"]),
                            schedule_id=schedule_id,
                        )
                    )
                except MonitorError:
                    continue
            if not runs:
                raise MonitorError("NO_RULES_TO_RUN", "所选监控组下没有已启用的校验项")
            self.db.execute("UPDATE monitor_schedules SET last_run_at = ? WHERE id = ?", (now(), schedule_id))
            return {**runs[0], "runKind": "group", "groupRuns": runs}

        rule_ids = self._resolve_schedule_rules(row)
        if not rule_ids:
            raise MonitorError("NO_RULES_TO_RUN", "该计划作用域下没有已启用的监控规则")
        run = self.start_run(
            rule_ids=rule_ids,
            trigger_type="manual",
            scope_label=f"手动触发计划：{row['name']}",
            force_refresh=bool(row["force_refresh"]),
            schedule_id=schedule_id,
        )
        self.db.execute("UPDATE monitor_schedules SET last_run_at = ? WHERE id = ?", (now(), schedule_id))
        return {**run, "runKind": "rule"}

    # ---- execution orchestration ----
    def resolve_run_targets(
        self,
        *,
        rule_ids: list[int] | None = None,
        module: str | None = None,
        table_id: int | None = None,
    ) -> tuple[list[int], str]:
        if rule_ids is not None:
            unique_ids = list(dict.fromkeys(rule_ids))
            if not unique_ids:
                raise MonitorError("NO_RULES_TO_RUN", "未指定待执行的监控规则")
            marks = ",".join("?" * len(unique_ids))
            rows = self.db.all(f"SELECT id, name FROM monitor_rules WHERE id IN ({marks}) ORDER BY id ASC", unique_ids)
            if not rows:
                raise MonitorError("NO_RULES_TO_RUN", "未找到待执行的监控规则")
            label = rows[0]["name"] if len(rows) == 1 else f"自定义 {len(rows)} 条规则"
            return [r["id"] for r in rows], label
        if module and table_id is not None:
            tbl = self.get_table(table_id)
            rows = self.db.all(
                "SELECT id FROM monitor_rules WHERE enabled = 1 AND module = ? AND table_id = ? ORDER BY id ASC",
                (module, table_id),
            )
            if not rows:
                raise MonitorError(
                    "NO_RULES_TO_RUN",
                    f"表「{tbl['datasetName']}」在「{MODULE_LABELS.get(module, module)}」下没有已启用的规则",
                )
            return [r["id"] for r in rows], f"{MODULE_LABELS.get(module, module)} · {tbl['datasetName']}"
        if module:
            rows = self.db.all("SELECT id FROM monitor_rules WHERE enabled = 1 AND module = ? ORDER BY id ASC", (module,))
            if not rows:
                raise MonitorError("NO_RULES_TO_RUN", f"「{MODULE_LABELS.get(module, module)}」下没有已启用的规则")
            return [r["id"] for r in rows], f"模块：{MODULE_LABELS.get(module, module)}"
        if table_id is not None:
            tbl = self.get_table(table_id)
            rows = self.db.all("SELECT id FROM monitor_rules WHERE enabled = 1 AND table_id = ? ORDER BY id ASC", (table_id,))
            if not rows:
                raise MonitorError("NO_RULES_TO_RUN", f"被监控表「{tbl['datasetName']}」下没有已启用的规则")
            return [r["id"] for r in rows], f"表：{tbl['datasetName']}"
        rows = self.db.all("SELECT id FROM monitor_rules WHERE enabled = 1 ORDER BY id ASC")
        if not rows:
            raise MonitorError("NO_RULES_TO_RUN", "当前没有已启用的监控规则，请先配置至少一条规则")
        return [r["id"] for r in rows], "全部启用规则"

    def start_run(
        self,
        *,
        rule_ids: list[int],
        trigger_type: str = "manual",
        scope_label: str = "",
        force_refresh: bool = False,
        schedule_id: int | None = None,
    ) -> dict[str, Any]:
        unique_ids = list(dict.fromkeys(rule_ids or []))
        if not unique_ids:
            raise MonitorError("NO_RULES_TO_RUN", "没有可执行的监控规则")
        run_id = self.db.execute(
            "INSERT INTO monitor_runs"
            "(trigger_type, schedule_id, scope_label, status, total_rules, done_rules, passed_rules, "
            "failed_rules, error_rules, total_anomalies, current_step, started_at) "
            "VALUES (?, ?, ?, 'running', ?, 0, 0, 0, 0, 0, '准备执行监控任务…', ?)",
            (trigger_type, schedule_id, scope_label, len(unique_ids), now()),
        )
        task = asyncio.create_task(self._execute_run(run_id, unique_ids, force_refresh))
        self.active_runs[run_id] = task
        task.add_done_callback(lambda _: self.active_runs.pop(run_id, None))
        return self.get_run(run_id)

    def _update_run(self, run_id: int, **fields):
        cols = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(f"UPDATE monitor_runs SET {cols} WHERE id = ?", (*fields.values(), run_id))

    async def _execute_run(self, run_id: int, rule_ids: list[int], force_refresh: bool):
        started = time.monotonic()
        try:
            settings = self.get_settings()
            special_chars = self.list_special_chars()
            tables = {t["id"]: t for t in self.list_tables()}
            standard_pks = {s["id"]: s for s in self.list_standard_pks()}
            rules = [
                r for r in (self.db.one("SELECT * FROM monitor_rules WHERE id = ?", (rid,)) for rid in rule_ids)
                if r is not None
            ]
            if len(rules) != len(rule_ids):
                self._update_run(run_id, total_rules=len(rules))
            if not rules:
                self._update_run(
                    run_id,
                    status="failed",
                    current_step="未找到可执行的监控规则",
                    finished_at=now(),
                    elapsed_ms=int((time.monotonic() - started) * 1000),
                )
                return

            # Identify all datasets needed for spark_local syncing BEFORE compiling so schema refreshes apply to compiled SQL.
            local_ds_ids: list[str] = []
            for r in rules:
                tbl = tables.get(r["table_id"])
                if not tbl:
                    continue
                try:
                    cfg = json.loads(r["config_json"])
                except ValueError:
                    continue
                std_pk = None
                if r["module"] == "invalid_code":
                    try:
                        std_pk = self._resolve_standard_pk_for_rule(r["module"], cfg, standard_pks)
                    except MonitorError:
                        std_pk = None
                engine = self._effective_rule_engine(r["engine_override"], std_pk)
                if engine != "spark_local":
                    continue
                needed: list[str] = [tbl["datasetId"]]
                if std_pk:
                    if std_pk.get("sourceMode") == "sql":
                        try:
                            enriched = self._enrich_standard_pk_for_compile(std_pk)
                            needed.extend(enriched.get("sourceDatasetIds") or [])
                        except MonitorError:
                            needed.extend(std_pk.get("sourceDatasetIds") or [])
                    elif std_pk.get("datasetId"):
                        needed.append(std_pk["datasetId"])
                if r["module"] == "multi_source_diff":
                    tgt_id = str(cfg.get("targetDatasetId") or "").strip()
                    if tgt_id:
                        needed.append(tgt_id)
                if r["module"] == "custom_sql":
                    needed = self._custom_sql_dataset_ids(tbl, cfg, special_chars)
                for ds_id in needed:
                    if ds_id and ds_id not in local_ds_ids:
                        local_ds_ids.append(ds_id)

            # Sync required datasets to local spark `monitor_db` once per batch.
            sync_info: dict[str, dict[str, Any]] = {}
            sync_errors: dict[str, str] = {}
            for idx, ds_id in enumerate(local_ds_ids, 1):
                ds_row = self.db.one("SELECT name FROM datasets WHERE ds_id = ?", (ds_id,))
                ds_label = ds_row["name"] if ds_row else ds_id
                self._update_run(run_id, current_step=f"准备本地 Spark 快照（{idx}/{len(local_ds_ids)}）：{ds_label}")
                try:
                    sync_info[ds_id] = await self._ensure_spark_dataset(
                        ds_id,
                        force_refresh=force_refresh,
                        auto_start=settings["autoStartSpark"],
                    )
                except (MonitorError, GuanError) as e:
                    sync_errors[ds_id] = e.message
                except Exception as e:
                    sync_errors[ds_id] = f"快照同步异常：{type(e).__name__}: {e}"

            # Reload tables & standard PKs after syncing so compiled SQL uses up-to-date columns & dataset names.
            if local_ds_ids:
                tables = {t["id"]: t for t in self.list_tables()}
                standard_pks = {s["id"]: s for s in self.list_standard_pks()}

            plan: list[tuple[dict[str, Any], dict[str, Any] | None, CompiledRule | None, str | None]] = []
            for r in rules:
                tbl = tables.get(r["table_id"])
                if not tbl:
                    plan.append((r, None, None, "关联的被监控表已不存在"))
                    continue
                try:
                    cfg = json.loads(r["config_json"])
                    std_pk = self._enrich_standard_pk_for_compile(
                        self._resolve_standard_pk_for_rule(r["module"], cfg, standard_pks)
                    )
                    engine = self._effective_rule_engine(r["engine_override"], std_pk)
                    # Keep target dataset name current for guan_sql when catalog has a fresher name.
                    if r["module"] == "multi_source_diff":
                        tgt_id = str(cfg.get("targetDatasetId") or "").strip()
                        if tgt_id:
                            ds_row = self.db.one("SELECT name FROM datasets WHERE ds_id = ?", (tgt_id,))
                            if ds_row and ds_row.get("name"):
                                cfg = {**cfg, "targetDatasetName": ds_row["name"]}
                    compiled = compile_rule(
                        r["module"],
                        tbl,
                        cfg,
                        engine,
                        special_chars,
                        settings["detailLimit"],
                        standard_pk=std_pk,
                        lookup_fn=self._catalog_lookup if r["module"] == "custom_sql" else None,
                    )
                    plan.append((r, tbl, compiled, None))
                except (MonitorError, ValueError) as e:
                    plan.append((r, tbl, None, getattr(e, "message", str(e))))

            passed = failed = errored = total_anomalies = done = 0
            for idx, (r, tbl, compiled, compile_err) in enumerate(plan, 1):
                self._update_run(run_id, current_step=f"执行规则（{idx}/{len(plan)}）：{r['name']}")
                res = await self._execute_single_rule(
                    run_id,
                    r,
                    tbl,
                    compiled,
                    compile_err,
                    sync_info,
                    sync_errors,
                    settings,
                )
                done += 1
                if res["status"] == "passed":
                    passed += 1
                elif res["status"] == "anomaly":
                    failed += 1
                    total_anomalies += res["anomalyRows"]
                elif res["status"] == "observed":
                    pass
                else:
                    errored += 1
                self._update_run(
                    run_id,
                    done_rules=done,
                    passed_rules=passed,
                    failed_rules=failed,
                    error_rules=errored,
                    total_anomalies=total_anomalies,
                )

            final_status = (
                "succeeded" if errored == 0 else ("failed" if errored == len(plan) else "partial")
            )
            self._update_run(
                run_id,
                status=final_status,
                current_step="执行完成",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
        except asyncio.CancelledError:
            self._update_run(
                run_id,
                status="interrupted",
                current_step="任务已取消",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
            raise
        except Exception as e:
            log.exception("Monitor run %s failed unexpectedly", run_id)
            self._update_run(
                run_id,
                status="failed",
                current_step=f"批处理异常：{type(e).__name__}",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )

    async def _execute_single_rule(
        self,
        run_id: int,
        rule_row: dict[str, Any],
        table: dict[str, Any] | None,
        compiled: CompiledRule | None,
        compile_err: str | None,
        sync_info: dict[str, dict[str, Any]],
        sync_errors: dict[str, str],
        settings: dict[str, Any],
    ) -> dict[str, Any]:
        t0 = time.monotonic()
        engine = compiled.engine if compiled else self._effective_engine(rule_row["engine_override"])
        ds_id = table["datasetId"] if table else ""
        ds_name = table["datasetName"] if table else ""

        def save_error(msg: str) -> dict[str, Any]:
            elapsed = int((time.monotonic() - t0) * 1000)
            self.db.execute(
                "INSERT INTO monitor_rule_results"
                "(run_id, rule_id, rule_name, module, table_id, dataset_id, dataset_name, engine_used, "
                "status, total_rows, anomaly_rows, anomaly_rate, summary_json, detail_columns_json, "
                "detail_rows_json, detail_truncated, summary_sql, detail_sql, snapshot_info_json, error, elapsed_ms, executed_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'error', 0, 0, 0, '{}', '[]', '[]', 0, ?, ?, '{}', ?, ?, ?)",
                (
                    run_id,
                    rule_row["id"],
                    rule_row["name"],
                    rule_row["module"],
                    rule_row["table_id"],
                    ds_id,
                    ds_name,
                    engine,
                    compiled.summary_sql if compiled else "",
                    compiled.detail_sql if compiled else "",
                    msg,
                    elapsed,
                    now(),
                ),
            )
            return {"status": "error", "anomalyRows": 0}

        if compile_err or compiled is None:
            return save_error(compile_err or "规则编译失败")

        if engine == "spark_local":
            missing_sync = [sync_errors[d] for d in compiled.dataset_ids if d in sync_errors]
            if missing_sync:
                return save_error("；".join(missing_sync))

        try:
            sum_rows = await self.spark.execute_query(
                compiled.summary_sql,
                compiled.summary_columns,
                engine,
                compiled.dataset_ids,
                auto_start_spark=settings["autoStartSpark"],
            )
            extra_results: dict[str, list[dict[str, Any]]] = {}
            for key, (esql, ecols) in compiled.extra_queries.items():
                extra_results[key] = await self.spark.execute_query(
                    esql,
                    ecols,
                    engine,
                    compiled.dataset_ids,
                    auto_start_spark=settings["autoStartSpark"],
                )

            summary, total_rows, anomaly_rows, should_fetch_detail, expected_detail_rows = self._build_summary(
                compiled, sum_rows[0] if sum_rows else {}, extra_results
            )

            detail_rows: list[dict[str, Any]] = []
            resolved_detail_cols = list(compiled.detail_columns)
            if should_fetch_detail:
                if compiled.module == "custom_sql":
                    resolved_detail_cols, detail_rows = await self.spark.execute_dynamic_query(
                        compiled.detail_sql,
                        engine,
                        compiled.dataset_ids,
                        auto_start_spark=settings["autoStartSpark"],
                    )
                else:
                    detail_rows = await self.spark.execute_query(
                        compiled.detail_sql,
                        compiled.detail_columns,
                        engine,
                        compiled.dataset_ids,
                        auto_start_spark=settings["autoStartSpark"],
                    )
        except (MonitorError, GuanError) as e:
            return save_error(e.message)
        except Exception as e:
            log.exception("Rule %s execution error", rule_row["id"])
            return save_error(f"执行异常：{type(e).__name__}: {e}")

        detail_truncated = expected_detail_rows > len(detail_rows)
        anomaly_rate = round(anomaly_rows / total_rows, 6) if total_rows > 0 else 0.0
        try:
            rule_cfg = json.loads(rule_row["config_json"])
        except (TypeError, ValueError):
            rule_cfg = {}
        anomaly_kind = resolve_anomaly_kind(rule_row["module"], rule_cfg)
        eff_thresholds = resolve_effective_thresholds(rule_row["module"], rule_cfg, settings)
        status, _ = evaluate_ratio_status(
            rule_row["module"],
            "passed",
            anomaly_rows,
            total_rows,
            anomaly_rate,
            eff_thresholds,
            anomaly_kind=anomaly_kind,
            empty_failed=bool(summary.get("emptyFailed")),
        )
        detail_col_defs = [
            {"key": c, "label": DETAIL_COLUMN_LABELS.get(c, c)} for c in resolved_detail_cols
        ]
        snap_info = {d: sync_info[d] for d in compiled.dataset_ids if d in sync_info}
        elapsed = int((time.monotonic() - t0) * 1000)

        self.db.execute(
            "INSERT INTO monitor_rule_results"
            "(run_id, rule_id, rule_name, module, table_id, dataset_id, dataset_name, engine_used, "
            "status, total_rows, anomaly_rows, anomaly_rate, summary_json, detail_columns_json, "
            "detail_rows_json, detail_truncated, summary_sql, detail_sql, snapshot_info_json, error, elapsed_ms, executed_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
            (
                run_id,
                rule_row["id"],
                rule_row["name"],
                rule_row["module"],
                rule_row["table_id"],
                ds_id,
                ds_name,
                engine,
                status,
                total_rows,
                anomaly_rows,
                anomaly_rate,
                json.dumps(summary, ensure_ascii=False),
                json.dumps(detail_col_defs, ensure_ascii=False),
                json.dumps(detail_rows, ensure_ascii=False),
                int(detail_truncated),
                compiled.summary_sql,
                compiled.detail_sql,
                json.dumps(snap_info, ensure_ascii=False),
                elapsed,
                now(),
            ),
        )
        return {"status": status, "anomalyRows": anomaly_rows}

    @staticmethod
    def _build_summary(
        compiled: CompiledRule,
        row: dict[str, Any],
        extra: dict[str, list[dict[str, Any]]],
    ) -> tuple[dict[str, Any], int, int, bool, int]:
        total = to_int(row.get("total_rows"))
        mod = compiled.module

        if mod == "primary_key":
            null_pk = to_int(row.get("null_pk_rows"))
            checked = to_int(row.get("checked_rows")) if "checked_rows" in row else max(0, total - null_pk)
            dup_groups = to_int(row.get("dup_pk_groups"))
            dup_rows = to_int(row.get("dup_pk_rows"))
            anom = dup_rows
            pass_rate = round(max(0, checked - anom) / checked, 6) if checked > 0 else 1.0
            breakdown = [
                {"label": "主键重复", "count": dup_rows},
            ]
            summary = {
                "totalRows": total,
                "nullPkRows": null_pk,
                "checkedRows": checked,
                "dupPkGroups": dup_groups,
                "dupPkRows": dup_rows,
                "anomalyRows": anom,
                "passRate": pass_rate,
                "breakdown": breakdown,
                "meta": compiled.meta,
            }
            return summary, total, anom, anom > 0, anom

        if mod == "invalid_code":
            null_rows = to_int(row.get("null_rows"))
            checked = to_int(row.get("checked_rows"))
            anom = to_int(row.get("anomaly_rows"))
            inv_distinct = to_int(row.get("invalid_distinct"))
            valid = max(0, checked - anom)
            pass_rate = round(valid / checked, 6) if checked > 0 else 1.0
            top_invalid = []
            for r in extra.get("topInvalid", []):
                raw_val = r.get("value")
                lbl = "<空值>" if raw_val is None or str(raw_val) == "" else str(raw_val)
                top_invalid.append({"label": lbl, "count": to_int(r.get("cnt"))})
            summary = {
                "totalRows": total,
                "nullRows": null_rows,
                "checkedRows": checked,
                "validRows": valid,
                "anomalyRows": anom,
                "invalidDistinct": inv_distinct,
                "passRate": pass_rate,
                "topInvalid": top_invalid,
                "meta": compiled.meta,
            }
            return summary, total, anom, anom > 0, anom

        if mod == "content_logic":
            null_rows = to_int(row.get("null_rows"))
            checked = to_int(row.get("checked_rows"))
            anom = to_int(row.get("anomaly_rows"))
            valid = max(0, checked - anom)
            pass_rate = round(valid / checked, 6) if checked > 0 else 1.0
            top_invalid = []
            for r in extra.get("topInvalid", []):
                raw_val = r.get("value")
                if raw_val is None:
                    lbl = "<NULL>"
                elif str(raw_val) == "":
                    lbl = "<空串>"
                else:
                    lbl = str(raw_val)
                top_invalid.append({"label": lbl, "count": to_int(r.get("cnt"))})
            summary = {
                "totalRows": total,
                "nullRows": null_rows,
                "checkedRows": checked,
                "validRows": valid,
                "anomalyRows": anom,
                "passRate": pass_rate,
                "topInvalid": top_invalid,
                "meta": compiled.meta,
            }
            return summary, total, anom, anom > 0, anom

        if mod == "format_spec":
            anom = to_int(row.get("anomaly_rows"))
            total_hits = to_int(row.get("total_hits"))
            affected_fields = to_int(row.get("affected_fields"))
            pass_rate = round((total - anom) / total, 6) if total > 0 else 1.0
            by_field = [
                {"label": str(r.get("field") or ""), "count": to_int(r.get("cnt"))}
                for r in extra.get("byField", [])
            ]
            code_to_name = {
                str(c.get("code") or ""): str(c.get("name") or c.get("code") or "")
                for c in (compiled.meta.get("activeChars") or [])
            }
            by_char = []
            for r in extra.get("byChar", []):
                code = str(r.get("char_code") or "")
                lbl = code_to_name.get(code) or str(r.get("char_name") or code)
                by_char.append({"label": lbl, "count": to_int(r.get("cnt"))})
            summary = {
                "totalRows": total,
                "anomalyRows": anom,
                "totalHits": total_hits,
                "affectedFields": affected_fields,
                "passRate": pass_rate,
                "byField": by_field,
                "byChar": by_char,
                "meta": compiled.meta,
            }
            return summary, total, anom, total_hits > 0, total_hits

        if mod == "multi_source_diff":
            matched = to_int(row.get("matched_rows"))
            unmatched = to_int(row.get("unmatched_rows"))
            tgt_dup = to_int(row.get("target_dup_rows"))
            diff_rows = to_int(row.get("diff_rows"))
            include_unmatched = bool(compiled.meta.get("includeUnmatched", True))
            # Count rows with field diffs or target duplicate PKs (plus unmatched only as separate metric, or anomaly if enabled).
            anom = diff_rows + tgt_dup + (unmatched if include_unmatched else 0)
            pass_rate = round((matched - diff_rows) / matched, 6) if matched > 0 else (1.0 if total == 0 else None)
            mappings = compiled.meta.get("fieldMappings") or []
            field_diffs = []
            total_field_diff_cells = 0
            for i, m in enumerate(mappings):
                dc = to_int(row.get(f"diff_{i}"))
                total_field_diff_cells += dc
                field_diffs.append({
                    "sourceField": m["sourceField"],
                    "targetField": m["targetField"],
                    "label": f"{m['sourceField']} ↔ {m['targetField']}",
                    "count": dc,
                    "rate": round(dc / matched, 6) if matched > 0 else 0.0,
                })
            field_diffs.sort(key=lambda x: (-x["count"], x["label"]))
            summary = {
                "totalRows": total,
                "matchedRows": matched,
                "unmatchedRows": unmatched,
                "targetDupRows": tgt_dup,
                "diffRows": diff_rows,
                "anomalyRows": anom,
                "passRate": pass_rate,
                "fieldDiffs": field_diffs,
                "meta": compiled.meta,
            }
            expected_detail = total_field_diff_cells + tgt_dup + (unmatched if include_unmatched else 0)
            should_fetch = expected_detail > 0
            return summary, total, anom, should_fetch, expected_detail

        if mod == "custom_sql":
            passed = to_int(row.get("passed_rows"))
            anom = to_int(row.get("anomaly_rows"))
            fail_on_empty = bool(compiled.meta.get("failOnEmpty", False))
            empty_failed = fail_on_empty and total == 0
            pass_rate = 0.0 if empty_failed else (round(passed / total, 6) if total > 0 else 1.0)
            summary = {
                "totalRows": total,
                "passedRows": passed,
                "anomalyRows": anom,
                "passRate": pass_rate,
                "emptyFailed": empty_failed,
                "meta": compiled.meta,
            }
            return summary, total, anom, anom > 0, anom

        # missing_value
        anom = to_int(row.get("anomaly_rows"))
        complete = max(0, total - anom)
        complete_rate = round(complete / total, 6) if total > 0 else 1.0
        fields = compiled.meta.get("monitoredFields") or []
        field_missing = []
        for i, fname in enumerate(fields):
            mc = to_int(row.get(f"miss_{i}"))
            field_missing.append({
                "field": fname,
                "label": fname,
                "count": mc,
                "rate": round(mc / total, 6) if total > 0 else 0.0,
            })
        field_missing.sort(key=lambda x: (-x["count"], x["field"]))
        summary = {
            "totalRows": total,
            "anomalyRows": anom,
            "completeRows": complete,
            "completeRate": complete_rate,
            "fieldMissing": field_missing,
            "meta": compiled.meta,
        }
        return summary, total, anom, anom > 0, anom

    # ---- runs, results & lightweight BI dashboard ----
    @staticmethod
    def _run_row(r: dict[str, Any]) -> dict[str, Any]:
        observed = max(0, r["done_rules"] - r["passed_rules"] - r["failed_rules"] - r["error_rules"])
        return {
            "id": r["id"],
            "triggerType": r["trigger_type"],
            "scheduleId": r["schedule_id"],
            "scopeLabel": r["scope_label"],
            "status": r["status"],
            "totalRules": r["total_rules"],
            "doneRules": r["done_rules"],
            "passedRules": r["passed_rules"],
            "failedRules": r["failed_rules"],
            "errorRules": r["error_rules"],
            "observedRules": observed,
            "totalAnomalies": r["total_anomalies"],
            "currentStep": r["current_step"],
            "startedAt": r["started_at"],
            "finishedAt": r["finished_at"],
            "elapsedMs": r["elapsed_ms"],
        }

    def list_runs(self, limit: int = 50) -> list[dict[str, Any]]:
        rows = self.db.all("SELECT * FROM monitor_runs ORDER BY id DESC LIMIT ?", (min(limit, 200),))
        return [self._run_row(r) for r in rows]

    def _rule_config_map(self, rule_ids: list[int]) -> dict[int, dict[str, Any]]:
        if not rule_ids:
            return {}
        unique = sorted(set(rule_ids))
        placeholders = ",".join("?" for _ in unique)
        rows = self.db.all(f"SELECT id, config_json FROM monitor_rules WHERE id IN ({placeholders})", unique)
        out: dict[int, dict[str, Any]] = {}
        for r in rows:
            try:
                out[r["id"]] = json.loads(r["config_json"])
            except (TypeError, ValueError):
                out[r["id"]] = {}
        return out

    def _group_check_config_map(self, check_ids: list[int]) -> dict[int, dict[str, Any]]:
        if not check_ids:
            return {}
        unique = sorted(set(check_ids))
        placeholders = ",".join("?" for _ in unique)
        rows = self.db.all(f"SELECT id, config_json FROM monitor_group_checks WHERE id IN ({placeholders})", unique)
        out: dict[int, dict[str, Any]] = {}
        for r in rows:
            try:
                out[r["id"]] = json.loads(r["config_json"])
            except (TypeError, ValueError):
                out[r["id"]] = {}
        return out

    def _table_description_map(self, table_ids: list[int]) -> dict[int, str]:
        ids = sorted({int(i) for i in table_ids if i is not None})
        if not ids:
            return {}
        marks = ",".join("?" * len(ids))
        rows = self.db.all(
            f"SELECT id, description FROM monitor_tables WHERE id IN ({marks})",
            tuple(ids),
        )
        return {int(r["id"]): str(r["description"] or "") for r in rows}

    def get_run(self, run_id: int) -> dict[str, Any]:
        r = self.db.one("SELECT * FROM monitor_runs WHERE id = ?", (run_id,))
        if not r:
            raise MonitorError("RUN_NOT_FOUND", "监控执行记录不存在", 404)
        results = self.db.all(
            "SELECT id, run_id, rule_id, rule_name, module, table_id, dataset_id, dataset_name, "
            "engine_used, status, total_rows, anomaly_rows, anomaly_rate, summary_json, detail_truncated, "
            "error, elapsed_ms, executed_at FROM monitor_rule_results WHERE run_id = ? ORDER BY id ASC",
            (run_id,),
        )
        settings = self.get_settings()
        cfg_map = self._rule_config_map([x["rule_id"] for x in results])
        desc_map = self._table_description_map([x["table_id"] for x in results])
        evaluated_results = []
        for x in results:
            rcfg = cfg_map.get(x["rule_id"])
            ak = resolve_anomaly_kind(x["module"], rcfg)
            eff_th = resolve_effective_thresholds(x["module"], rcfg, settings)
            base = {
                "id": x["id"],
                "runId": x["run_id"],
                "ruleId": x["rule_id"],
                "ruleName": x["rule_name"],
                "module": x["module"],
                "moduleLabel": MODULE_LABELS.get(x["module"], x["module"]),
                "tableId": x["table_id"],
                "datasetId": x["dataset_id"],
                "datasetName": x["dataset_name"],
                "tableDescription": desc_map.get(x["table_id"], ""),
                "engineUsed": x["engine_used"],
                "status": x["status"],
                "totalRows": x["total_rows"],
                "anomalyRows": x["anomaly_rows"],
                "anomalyRate": x["anomaly_rate"],
                "summary": json.loads(x["summary_json"]),
                "detailTruncated": bool(x["detail_truncated"]),
                "error": x["error"],
                "elapsedMs": x["elapsed_ms"],
                "executedAt": x["executed_at"],
            }
            evaluated_results.append(self._apply_result_evaluation(x["module"], base, eff_th, anomaly_kind=ak))
        run_dict = self._run_row(r)
        if evaluated_results and r["status"] != "running":
            run_dict["passedRules"] = sum(1 for item in evaluated_results if item["status"] == "passed")
            run_dict["failedRules"] = sum(1 for item in evaluated_results if item["status"] == "anomaly")
            run_dict["errorRules"] = sum(1 for item in evaluated_results if item["status"] == "error")
            run_dict["observedRules"] = sum(1 for item in evaluated_results if item["status"] == "observed")
            run_dict["totalAnomalies"] = sum(
                int(item.get("anomalyRows") or 0) for item in evaluated_results if item["status"] == "anomaly"
            )
        return {
            **run_dict,
            "results": evaluated_results,
        }

    def get_result(self, result_id: int) -> dict[str, Any]:
        x = self.db.one("SELECT * FROM monitor_rule_results WHERE id = ?", (result_id,))
        if not x:
            raise MonitorError("RESULT_NOT_FOUND", "监控结果记录不存在", 404)
        settings = self.get_settings()
        cfg_map = self._rule_config_map([x["rule_id"]])
        desc_map = self._table_description_map([x["table_id"]])
        rcfg = cfg_map.get(x["rule_id"])
        ak = resolve_anomaly_kind(x["module"], rcfg)
        eff_th = resolve_effective_thresholds(x["module"], rcfg, settings)
        base = {
            "id": x["id"],
            "runId": x["run_id"],
            "ruleId": x["rule_id"],
            "ruleName": x["rule_name"],
            "module": x["module"],
            "moduleLabel": MODULE_LABELS.get(x["module"], x["module"]),
            "tableId": x["table_id"],
            "datasetId": x["dataset_id"],
            "datasetName": x["dataset_name"],
            "tableDescription": desc_map.get(x["table_id"], ""),
            "engineUsed": x["engine_used"],
            "status": x["status"],
            "totalRows": x["total_rows"],
            "anomalyRows": x["anomaly_rows"],
            "anomalyRate": x["anomaly_rate"],
            "summary": json.loads(x["summary_json"]),
            "detailColumns": json.loads(x["detail_columns_json"]),
            "detailRows": json.loads(x["detail_rows_json"]),
            "detailTruncated": bool(x["detail_truncated"]),
            "summarySql": x["summary_sql"],
            "detailSql": x["detail_sql"],
            "snapshotInfo": json.loads(x["snapshot_info_json"]),
            "error": x["error"],
            "elapsedMs": x["elapsed_ms"],
            "executedAt": x["executed_at"],
        }
        return self._apply_result_evaluation(x["module"], base, eff_th, anomaly_kind=ak)

    def rule_history(self, rule_id: int, limit: int = 30) -> list[dict[str, Any]]:
        rows = self.db.all(
            "SELECT id, run_id, module, engine_used, status, total_rows, anomaly_rows, anomaly_rate, "
            "summary_json, elapsed_ms, error, executed_at FROM monitor_rule_results "
            "WHERE rule_id = ? ORDER BY id DESC LIMIT ?",
            (rule_id, min(limit, 100)),
        )
        settings = self.get_settings()
        cfg = self._rule_config_map([rule_id]).get(rule_id)
        out = []
        for r in rows:
            ak = resolve_anomaly_kind(r["module"], cfg)
            eff_th = resolve_effective_thresholds(r["module"], cfg, settings)
            try:
                s_obj = json.loads(r["summary_json"] or "{}")
            except ValueError:
                s_obj = {}
            base = {
                "id": r["id"],
                "runId": r["run_id"],
                "engineUsed": r["engine_used"],
                "status": r["status"],
                "totalRows": r["total_rows"],
                "anomalyRows": r["anomaly_rows"],
                "anomalyRate": r["anomaly_rate"],
                "emptyFailed": bool(isinstance(s_obj, dict) and s_obj.get("emptyFailed")),
                "elapsedMs": r["elapsed_ms"],
                "error": r["error"],
                "executedAt": r["executed_at"],
            }
            out.append(self._apply_result_evaluation(r["module"], base, eff_th, anomaly_kind=ak))
        return out

    def export_result_csv(self, result_id: int) -> tuple[str, str]:
        res = self.get_result(result_id)
        cols = res["detailColumns"]
        rows = res["detailRows"]
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow([c["label"] for c in cols])
        keys = [c["key"] for c in cols]
        for row in rows:
            writer.writerow(["" if row.get(k) is None else str(row.get(k)) for k in keys])
        safe = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', "_", f"{res['ruleName']}_{res['id']}")[:120]
        return "\ufeff" + buf.getvalue(), f"{safe}.csv"

    def dashboard(self, table_id: int | None = None, module: str | None = None) -> dict[str, Any]:
        tables = self.list_tables()
        all_rules = self.list_rules()
        enabled_rules = [r for r in all_rules if r["enabled"]]

        filtered_rules = [
            r for r in enabled_rules
            if (table_id is None or r["tableId"] == table_id)
            and (not module or r["module"] == module)
        ]

        executed = [r for r in filtered_rules if r["latestResult"]]
        passed = sum(1 for r in executed if r["latestResult"]["status"] == "passed")
        anomaly = sum(1 for r in executed if r["latestResult"]["status"] == "anomaly")
        errored = sum(1 for r in executed if r["latestResult"]["status"] == "error")
        observed = sum(1 for r in executed if r["latestResult"]["status"] == "observed")
        suspected_hit = sum(
            1 for r in executed
            if r["latestResult"]["status"] == "observed"
            and (to_int(r["latestResult"].get("anomalyRows")) > 0 or bool(r["latestResult"].get("emptyFailed")))
        )
        total_anomalies = sum(
            r["latestResult"]["anomalyRows"]
            for r in executed
            if r["latestResult"]["status"] == "anomaly"
        )
        suspected_anomalies = sum(
            r["latestResult"]["anomalyRows"]
            for r in executed
            if r["latestResult"]["status"] == "observed" and to_int(r["latestResult"].get("anomalyRows")) > 0
        )
        deltas = [
            r["latestResult"]["deltaAnomalies"]
            for r in executed
            if r["latestResult"]["status"] != "observed" and r["latestResult"]["deltaAnomalies"] is not None
        ]
        delta_anomalies = sum(deltas) if deltas else None
        judged_count = passed + anomaly + errored
        health_rate = round(passed / judged_count, 6) if judged_count > 0 else None
        last_run_at = max((r["latestResult"]["executedAt"] for r in executed), default=None)

        by_module = []
        for mod in MODULES:
            m_rules = [r for r in filtered_rules if r["module"] == mod]
            m_exec = [r for r in m_rules if r["latestResult"]]
            by_module.append({
                "module": mod,
                "label": MODULE_LABELS[mod],
                "ruleCount": len(m_rules),
                "executedCount": len(m_exec),
                "passedCount": sum(1 for r in m_exec if r["latestResult"]["status"] == "passed"),
                "anomalyCount": sum(1 for r in m_exec if r["latestResult"]["status"] == "anomaly"),
                "errorCount": sum(1 for r in m_exec if r["latestResult"]["status"] == "error"),
                "observedCount": sum(1 for r in m_exec if r["latestResult"]["status"] == "observed"),
                "suspectedCount": sum(
                    1 for r in m_exec
                    if r["latestResult"]["status"] == "observed"
                    and (to_int(r["latestResult"].get("anomalyRows")) > 0 or bool(r["latestResult"].get("emptyFailed")))
                ),
                "totalAnomalies": sum(
                    r["latestResult"]["anomalyRows"]
                    for r in m_exec
                    if r["latestResult"]["status"] == "anomaly"
                ),
                "suspectedAnomalies": sum(
                    r["latestResult"]["anomalyRows"]
                    for r in m_exec
                    if r["latestResult"]["status"] == "observed" and to_int(r["latestResult"].get("anomalyRows")) > 0
                ),
            })

        by_table = []
        for t in tables:
            if table_id is not None and t["id"] != table_id:
                continue
            t_rules = [r for r in filtered_rules if r["tableId"] == t["id"]]
            mod_cells: dict[str, dict[str, Any]] = {}
            t_anom = 0
            t_sus_anom = 0
            for mod in MODULES:
                mr = [r for r in t_rules if r["module"] == mod]
                cell_obj, def_anom, sus_anom = build_matrix_module_cell(mod, mr, count_key="ruleCount")
                t_anom += def_anom
                t_sus_anom += sus_anom
                mod_cells[mod] = cell_obj
            by_table.append({
                "tableId": t["id"],
                "datasetId": t["datasetId"],
                "datasetName": t["datasetName"],
                "description": t["description"],
                "primaryKeys": t["primaryKeys"],
                "ruleCount": len(t_rules),
                "totalAnomalies": t_anom,
                "suspectedAnomalies": t_sus_anom,
                "modules": mod_cells,
            })

        # Trend over last 25 completed runs (chronological order)
        run_rows = self.db.all(
            "SELECT * FROM monitor_runs WHERE status IN ('succeeded', 'partial', 'failed') "
            "ORDER BY id DESC LIMIT 25"
        )
        trend = [
            {
                "runId": r["id"],
                "startedAt": r["started_at"],
                "scopeLabel": r["scope_label"],
                "totalRules": r["total_rules"],
                "passedRules": r["passed_rules"],
                "failedRules": r["failed_rules"],
                "errorRules": r["error_rules"],
                "totalAnomalies": r["total_anomalies"],
            }
            for r in reversed(run_rows)
        ]

        active_runs = [
            self._run_row(r)
            for r in self.db.all("SELECT * FROM monitor_runs WHERE status = 'running' ORDER BY id DESC LIMIT 5")
        ]

        return {
            "settings": self.get_settings(),
            "spark": {"listening": self.spark.cli.is_listening()},
            "activeRuns": active_runs,
            "kpis": {
                "tableCount": len(by_table),
                "enabledRuleCount": len(filtered_rules),
                "executedRuleCount": len(executed),
                "passedRules": passed,
                "anomalyRules": anomaly,
                "errorRules": errored,
                "observedRules": observed,
                "suspectedRules": suspected_hit,
                "healthRate": health_rate,
                "totalAnomalies": total_anomalies,
                "suspectedAnomalies": suspected_anomalies,
                "deltaAnomalies": delta_anomalies,
                "lastRunAt": last_run_at,
            },
            "byModule": by_module,
            "byTable": by_table,
            "trend": trend,
            "rules": filtered_rules,
        }

    # ---- monitor groups (监控组：独立规则配置、执行批次与结果) ----
    def _ensure_group_name_unique(self, name: str, exclude_id: int | None = None):
        if exclude_id is None:
            hit = self.db.one("SELECT id FROM monitor_groups WHERE LOWER(name) = LOWER(?)", (name,))
        else:
            hit = self.db.one(
                "SELECT id FROM monitor_groups WHERE LOWER(name) = LOWER(?) AND id <> ?",
                (name, exclude_id),
            )
        if hit:
            raise MonitorError("DUPLICATE_GROUP_NAME", f"监控组名称已存在：「{name}」，请换一个名称", 409)

    def _effective_group_check_engine(
        self,
        group_engine: str | None,
        gt_engine: str | None,
        check_engine: str | None,
        standard_pk: dict[str, Any] | None = None,
    ) -> str:
        for cand in (check_engine, gt_engine, group_engine):
            if cand in ("spark_local", "guan_sql"):
                return cand
        if standard_pk and standard_pk.get("engineOverride") == "guan_sql":
            return "guan_sql"
        return self.get_settings()["defaultEngine"]

    @staticmethod
    def _derive_group_check_field(module: str, config: dict[str, Any], explicit_field: str | None = None) -> str:
        if module == "custom_sql":
            return ""
        if explicit_field and str(explicit_field).strip():
            return str(explicit_field).strip()
        if module == "content_logic":
            return str(config.get("field") or "").strip()
        if module == "invalid_code":
            fm = config.get("fieldMapping")
            if isinstance(fm, dict) and len(fm) == 1:
                return str(next(iter(fm.keys())) or "").strip()
            return str(config.get("field") or "").strip()
        if module == "multi_source_diff":
            maps = config.get("fieldMappings") or []
            if isinstance(maps, list) and len(maps) == 1 and isinstance(maps[0], dict):
                return str(maps[0].get("sourceField") or "").strip()
        return ""

    @staticmethod
    def _default_group_check_name(
        dataset_name: str,
        module: str,
        field_name: str,
        config: dict[str, Any],
    ) -> str:
        mod_lbl = MODULE_LABELS.get(module, module)
        if module in ("content_logic", "invalid_code") and field_name:
            return f"{dataset_name}.{field_name} · {mod_lbl}"
        if module == "multi_source_diff":
            tgt = str(config.get("targetDatasetName") or "").strip()
            if field_name and tgt:
                return f"{dataset_name}.{field_name} ↔ {tgt}"
            if field_name:
                return f"{dataset_name}.{field_name} · {mod_lbl}"
        if module in ("format_spec", "missing_value"):
            kind = resolve_anomaly_kind(module, config)
            suffix = "（疑似）" if kind == "suspected" else "（明确）"
            return f"{dataset_name} · {mod_lbl}{suffix}"
        return f"{dataset_name} · {mod_lbl}"

    def _group_check_latest_map(self, group_id: int | None = None) -> dict[int, dict[str, Any]]:
        where = "WHERE group_id = ?" if group_id is not None else ""
        params = (group_id,) if group_id is not None else ()
        latest_rows = self.db.all(
            "SELECT id, run_id, check_id, engine_used, status, total_rows, anomaly_rows, anomaly_rate, "
            "summary_json, detail_truncated, error, elapsed_ms, executed_at "
            "FROM ("
            "  SELECT id, run_id, check_id, engine_used, status, total_rows, anomaly_rows, anomaly_rate, "
            "  summary_json, detail_truncated, error, elapsed_ms, executed_at, "
            f"  ROW_NUMBER() OVER (PARTITION BY check_id ORDER BY id DESC) AS rn FROM monitor_group_check_results {where}"
            ") WHERE rn = 1",
            params,
        )
        if not latest_rows:
            return {}
        prev_where = "WHERE status <> 'error' AND group_id = ?" if group_id is not None else "WHERE status <> 'error'"
        prev_rows = self.db.all(
            "SELECT check_id, anomaly_rows "
            "FROM ("
            "  SELECT check_id, anomaly_rows, "
            f"  ROW_NUMBER() OVER (PARTITION BY check_id ORDER BY id DESC) AS rn FROM monitor_group_check_results {prev_where}"
            ") WHERE rn = 2",
            params,
        )
        prev_valid = {r["check_id"]: r["anomaly_rows"] for r in prev_rows}
        latest: dict[int, dict[str, Any]] = {}
        for r in latest_rows:
            cid = r["check_id"]
            item = {
                "resultId": r["id"],
                "runId": r["run_id"],
                "engineUsed": r["engine_used"],
                "status": r["status"],
                "totalRows": r["total_rows"],
                "anomalyRows": r["anomaly_rows"],
                "anomalyRate": r["anomaly_rate"],
                "summary": json.loads(r["summary_json"]),
                "detailTruncated": bool(r["detail_truncated"]),
                "error": r["error"],
                "elapsedMs": r["elapsed_ms"],
                "executedAt": r["executed_at"],
                "deltaAnomalies": None,
            }
            if item["status"] != "error" and cid in prev_valid:
                item["deltaAnomalies"] = item["anomalyRows"] - prev_valid[cid]
            latest[cid] = item
        return latest

    def _group_check_row(
        self,
        r: dict[str, Any],
        tables_by_id: dict[int, dict[str, Any]],
        latest_map: dict[int, dict[str, Any]],
        standard_pks_by_id: dict[int, dict[str, Any]],
        group_engine: str | None = None,
        gt_engine: str | None = None,
        settings: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        tbl = tables_by_id.get(r["table_id"])
        cfg = json.loads(r["config_json"])
        eff_settings = settings if settings is not None else self.get_settings()
        anomaly_kind = resolve_anomaly_kind(r["module"], cfg)
        eff_thresholds = resolve_effective_thresholds(r["module"], cfg, eff_settings)
        std_pk_summary = None
        std_pk_full = None
        if r["module"] == "invalid_code":
            sid = cfg.get("standardPkId")
            if sid is not None and sid != "":
                try:
                    sp = standard_pks_by_id.get(int(sid))
                except (TypeError, ValueError):
                    sp = None
                if sp:
                    std_pk_full = sp
                    std_pk_summary = {
                        "id": sp["id"],
                        "name": sp["name"],
                        "sourceMode": sp.get("sourceMode") or "table",
                        "customSql": sp.get("customSql") or "",
                        "sourceDatasets": sp.get("sourceDatasets") or [],
                        "datasetId": sp["datasetId"],
                        "datasetName": sp["datasetName"],
                        "primaryKeys": sp["primaryKeys"],
                        "filterSql": sp["filterSql"],
                        "lastValidationStatus": sp["lastValidationStatus"],
                        "distinctPkCount": sp["lastValidation"].get("distinctPkCount"),
                        "fieldMapping": cfg.get("fieldMapping"),
                    }
        latest_res = self._apply_result_evaluation(
            r["module"],
            latest_map.get(r["id"]),
            eff_thresholds,
            anomaly_kind=anomaly_kind,
        )
        return {
            "id": r["id"],
            "groupId": r["group_id"],
            "groupTableId": r["group_table_id"],
            "tableId": r["table_id"],
            "datasetId": tbl["datasetId"] if tbl else None,
            "datasetName": tbl["datasetName"] if tbl else "(表已删除)",
            "tableDescription": tbl["description"] if tbl else "",
            "primaryKeys": tbl["primaryKeys"] if tbl else [],
            "module": r["module"],
            "moduleLabel": MODULE_LABELS.get(r["module"], r["module"]),
            "fieldName": r["field_name"] or "",
            "name": r["name"],
            "enabled": bool(r["enabled"]),
            "engineOverride": r["engine_override"],
            "effectiveEngine": self._effective_group_check_engine(group_engine, gt_engine, r["engine_override"], std_pk_full),
            "anomalyKind": anomaly_kind,
            "effectiveThresholds": eff_thresholds,
            "config": cfg,
            "standardPk": std_pk_summary,
            "description": r["description"],
            "latestResult": latest_res,
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
        }

    @staticmethod
    def _group_run_row(r: dict[str, Any]) -> dict[str, Any]:
        observed = max(0, r["done_checks"] - r["passed_checks"] - r["failed_checks"] - r["error_checks"])
        return {
            "id": r["id"],
            "runKind": "group",
            "groupId": r["group_id"],
            "groupName": r["group_name"],
            "triggerType": r["trigger_type"],
            "scheduleId": r["schedule_id"],
            "scopeLabel": r["scope_label"],
            "status": r["status"],
            "totalChecks": r["total_checks"],
            "doneChecks": r["done_checks"],
            "passedChecks": r["passed_checks"],
            "failedChecks": r["failed_checks"],
            "errorChecks": r["error_checks"],
            "observedChecks": observed,
            "totalAnomalies": r["total_anomalies"],
            "currentStep": r["current_step"],
            "startedAt": r["started_at"],
            "finishedAt": r["finished_at"],
            "elapsedMs": r["elapsed_ms"],
        }

    def list_groups(self) -> list[dict[str, Any]]:
        groups = self.db.all("SELECT * FROM monitor_groups ORDER BY id ASC")
        if not groups:
            return []
        gt_counts = {
            r["group_id"]: r["cnt"]
            for r in self.db.all("SELECT group_id, COUNT(1) cnt FROM monitor_group_tables GROUP BY group_id")
        }
        all_checks = self.db.all("SELECT id, group_id, module, enabled, config_json FROM monitor_group_checks")
        latest_map = self._group_check_latest_map()
        settings = self.get_settings()
        active_runs_by_group: dict[int, dict[str, Any]] = {}
        for r in self.db.all("SELECT * FROM monitor_group_runs WHERE status = 'running' ORDER BY id DESC"):
            active_runs_by_group.setdefault(r["group_id"], self._group_run_row(r))

        checks_by_group: dict[int, list[dict[str, Any]]] = {}
        for c in all_checks:
            checks_by_group.setdefault(c["group_id"], []).append(c)

        out: list[dict[str, Any]] = []
        for g in groups:
            gid = g["id"]
            g_checks = checks_by_group.get(gid, [])
            enabled_checks = [c for c in g_checks if c["enabled"]]
            executed = []
            for c in enabled_checks:
                raw_lr = latest_map.get(c["id"])
                if not raw_lr:
                    continue
                try:
                    cfg = json.loads(c["config_json"])
                except (TypeError, ValueError):
                    cfg = {}
                ak = resolve_anomaly_kind(c["module"], cfg)
                eff_th = resolve_effective_thresholds(c["module"], cfg, settings)
                executed.append(self._apply_result_evaluation(c["module"], raw_lr, eff_th, anomaly_kind=ak))
            passed = sum(1 for lr in executed if lr["status"] == "passed")
            anomaly = sum(1 for lr in executed if lr["status"] == "anomaly")
            errored = sum(1 for lr in executed if lr["status"] == "error")
            observed = sum(1 for lr in executed if lr["status"] == "observed")
            suspected_hit = sum(
                1 for lr in executed
                if lr["status"] == "observed" and (to_int(lr.get("anomalyRows")) > 0 or bool(lr.get("emptyFailed")))
            )
            total_anom = sum(lr["anomalyRows"] for lr in executed if lr["status"] == "anomaly")
            suspected_anom = sum(
                lr["anomalyRows"]
                for lr in executed
                if lr["status"] == "observed" and to_int(lr.get("anomalyRows")) > 0
            )
            judged_count = passed + anomaly + errored
            health_rate = round(passed / judged_count, 6) if judged_count > 0 else None
            last_run_at = max((lr["executedAt"] for lr in executed), default=None)
            out.append({
                "id": gid,
                "name": g["name"],
                "description": g["description"],
                "enabled": bool(g["enabled"]),
                "engineOverride": g["engine_override"],
                "effectiveEngine": self._effective_engine(g["engine_override"]),
                "tableCount": gt_counts.get(gid, 0),
                "checkCount": len(g_checks),
                "enabledCheckCount": len(enabled_checks),
                "executedCheckCount": len(executed),
                "passedChecks": passed,
                "anomalyChecks": anomaly,
                "errorChecks": errored,
                "observedChecks": observed,
                "suspectedChecks": suspected_hit,
                "healthRate": health_rate,
                "totalAnomalies": total_anom,
                "suspectedAnomalies": suspected_anom,
                "lastRunAt": last_run_at,
                "runningRun": active_runs_by_group.get(gid),
                "createdAt": g["created_at"],
                "updatedAt": g["updated_at"],
            })
        return out

    def get_group(self, group_id: int) -> dict[str, Any]:
        g = self.db.one("SELECT * FROM monitor_groups WHERE id = ?", (group_id,))
        if not g:
            raise MonitorError("GROUP_NOT_FOUND", "监控组不存在", 404)
        tables_by_id = {t["id"]: t for t in self.list_tables()}
        standard_pks = {s["id"]: s for s in self.list_standard_pks()}
        latest_map = self._group_check_latest_map(group_id)

        gt_rows = self.db.all(
            "SELECT * FROM monitor_group_tables WHERE group_id = ? ORDER BY sort_order ASC, id ASC",
            (group_id,),
        )
        check_rows = self.db.all(
            "SELECT * FROM monitor_group_checks WHERE group_id = ? ORDER BY id ASC",
            (group_id,),
        )
        checks_by_gt: dict[int, list[dict[str, Any]]] = {}
        gt_engine_map = {gt["id"]: gt["engine_override"] for gt in gt_rows}
        settings = self.get_settings()
        all_checks_serialized: list[dict[str, Any]] = []
        for cr in check_rows:
            ser = self._group_check_row(
                cr,
                tables_by_id,
                latest_map,
                standard_pks,
                group_engine=g["engine_override"],
                gt_engine=gt_engine_map.get(cr["group_table_id"]),
                settings=settings,
            )
            checks_by_gt.setdefault(cr["group_table_id"], []).append(ser)
            all_checks_serialized.append(ser)

        group_tables: list[dict[str, Any]] = []
        for gt in gt_rows:
            tbl = tables_by_id.get(gt["table_id"])
            t_checks = checks_by_gt.get(gt["id"], [])
            enabled_t_checks = [c for c in t_checks if c["enabled"]]
            mod_cells: dict[str, dict[str, Any]] = {}
            t_anom = 0
            t_sus_anom = 0
            for mod in MODULES:
                mc = [c for c in enabled_t_checks if c["module"] == mod]
                cell_obj, def_anom, sus_anom = build_matrix_module_cell(
                    mod, mc, count_key="checkCount", include_check_ids=True
                )
                t_anom += def_anom
                t_sus_anom += sus_anom
                mod_cells[mod] = cell_obj

            # Per-field stats from all enabled format_spec and missing_value checks (definite + suspected)
            field_stats: dict[str, dict[str, Any]] = {}
            for fmt_check in (c for c in t_checks if c["module"] == "format_spec" and c["enabled"]):
                if not fmt_check["latestResult"] or fmt_check["latestResult"]["status"] == "error":
                    continue
                lr = fmt_check["latestResult"]
                fmt_kind = fmt_check.get("anomalyKind") or "definite"
                by_field_map = {
                    str(item.get("label") or ""): to_int(item.get("count"))
                    for item in (lr["summary"].get("byField") or [])
                }
                mon_fields = (lr["summary"].get("meta") or {}).get("monitoredFields") or (
                    fmt_check["config"].get("selectedFields") or []
                )
                for fn in mon_fields:
                    field_stats.setdefault(fn, {}).update({
                        "formatSpecHits": by_field_map.get(fn, 0),
                        "formatSpecKind": fmt_kind,
                        "formatSpecCheckId": fmt_check["id"],
                        "formatSpecResultId": lr["resultId"],
                    })
            for miss_check in (c for c in t_checks if c["module"] == "missing_value" and c["enabled"]):
                if not miss_check["latestResult"] or miss_check["latestResult"]["status"] == "error":
                    continue
                lr = miss_check["latestResult"]
                miss_kind = miss_check.get("anomalyKind") or "definite"
                miss_total = to_int(lr.get("totalRows") or lr["summary"].get("totalRows"))
                miss_th = miss_check.get("effectiveThresholds") or DEFAULT_RATIO_THRESHOLDS["missing_value"]
                for item in (lr["summary"].get("fieldMissing") or []):
                    fn = str(item.get("field") or item.get("label") or "")
                    if not fn:
                        continue
                    mc_cnt = to_int(item.get("count"))
                    mc_rate = float(item.get("rate") or 0.0)
                    if miss_kind == "suspected":
                        mc_sev = "suspected" if mc_cnt > 0 else "ok"
                    else:
                        mc_sev = classify_ratio_severity(mc_rate, miss_th, mc_cnt)
                    field_stats.setdefault(fn, {}).update({
                        "missingCount": mc_cnt,
                        "missingTotalRows": miss_total,
                        "missingRate": mc_rate,
                        "missingKind": miss_kind,
                        "missingSeverity": mc_sev,
                        "missingCheckId": miss_check["id"],
                        "missingResultId": lr["resultId"],
                    })

            gt_filter = gt.get("filter_sql") or ""
            tbl_filter = (tbl.get("filterSql") or "") if tbl else ""
            group_tables.append({
                "id": gt["id"],
                "groupId": group_id,
                "tableId": gt["table_id"],
                "sortOrder": gt["sort_order"],
                "enabled": bool(gt["enabled"]),
                "engineOverride": gt["engine_override"],
                "filterSql": gt_filter,
                "effectiveFilterSql": combine_filter_sql(tbl_filter, gt_filter),
                "table": tbl,
                "checks": t_checks,
                "modules": mod_cells,
                "totalAnomalies": t_anom,
                "suspectedAnomalies": t_sus_anom,
                "fieldStats": field_stats,
                "createdAt": gt["created_at"],
                "updatedAt": gt["updated_at"],
            })

        enabled_checks = [c for c in all_checks_serialized if c["enabled"]]
        executed = [c for c in enabled_checks if c["latestResult"]]
        passed = sum(1 for c in executed if c["latestResult"]["status"] == "passed")
        anomaly = sum(1 for c in executed if c["latestResult"]["status"] == "anomaly")
        errored = sum(1 for c in executed if c["latestResult"]["status"] == "error")
        observed = sum(1 for c in executed if c["latestResult"]["status"] == "observed")
        suspected_hit = sum(
            1 for c in executed
            if c["latestResult"]["status"] == "observed"
            and (to_int(c["latestResult"].get("anomalyRows")) > 0 or bool(c["latestResult"].get("emptyFailed")))
        )
        total_anomalies = sum(
            c["latestResult"]["anomalyRows"]
            for c in executed
            if c["latestResult"]["status"] == "anomaly"
        )
        suspected_anomalies = sum(
            c["latestResult"]["anomalyRows"]
            for c in executed
            if c["latestResult"]["status"] == "observed" and to_int(c["latestResult"].get("anomalyRows")) > 0
        )
        deltas = [
            c["latestResult"]["deltaAnomalies"]
            for c in executed
            if c["latestResult"]["status"] != "observed" and c["latestResult"]["deltaAnomalies"] is not None
        ]
        delta_anomalies = sum(deltas) if deltas else None
        judged_count = passed + anomaly + errored
        health_rate = round(passed / judged_count, 6) if judged_count > 0 else None
        last_run_at = max((c["latestResult"]["executedAt"] for c in executed), default=None)

        by_module = []
        for mod in MODULES:
            mc = [c for c in enabled_checks if c["module"] == mod]
            mc_exec = [c for c in mc if c["latestResult"]]
            by_module.append({
                "module": mod,
                "label": MODULE_LABELS[mod],
                "checkCount": len(mc),
                "executedCount": len(mc_exec),
                "passedCount": sum(1 for c in mc_exec if c["latestResult"]["status"] == "passed"),
                "anomalyCount": sum(1 for c in mc_exec if c["latestResult"]["status"] == "anomaly"),
                "errorCount": sum(1 for c in mc_exec if c["latestResult"]["status"] == "error"),
                "observedCount": sum(1 for c in mc_exec if c["latestResult"]["status"] == "observed"),
                "suspectedCount": sum(
                    1 for c in mc_exec
                    if c["latestResult"]["status"] == "observed"
                    and (to_int(c["latestResult"].get("anomalyRows")) > 0 or bool(c["latestResult"].get("emptyFailed")))
                ),
                "totalAnomalies": sum(
                    c["latestResult"]["anomalyRows"]
                    for c in mc_exec
                    if c["latestResult"]["status"] == "anomaly"
                ),
                "suspectedAnomalies": sum(
                    c["latestResult"]["anomalyRows"]
                    for c in mc_exec
                    if c["latestResult"]["status"] == "observed" and to_int(c["latestResult"].get("anomalyRows")) > 0
                ),
            })

        run_rows = self.db.all(
            "SELECT * FROM monitor_group_runs WHERE group_id = ? ORDER BY id DESC LIMIT 30",
            (group_id,),
        )
        completed_runs = [r for r in run_rows if r["status"] in ("succeeded", "partial", "failed")][:25]
        trend = [
            {
                "runId": r["id"],
                "startedAt": r["started_at"],
                "scopeLabel": r["scope_label"],
                "totalChecks": r["total_checks"],
                "passedChecks": r["passed_checks"],
                "failedChecks": r["failed_checks"],
                "errorChecks": r["error_checks"],
                "totalAnomalies": r["total_anomalies"],
            }
            for r in reversed(completed_runs)
        ]
        active_runs = [self._group_run_row(r) for r in run_rows if r["status"] == "running"]

        return {
            "id": g["id"],
            "name": g["name"],
            "description": g["description"],
            "enabled": bool(g["enabled"]),
            "engineOverride": g["engine_override"],
            "effectiveEngine": self._effective_engine(g["engine_override"]),
            "activeRuns": active_runs,
            "kpis": {
                "tableCount": len(group_tables),
                "checkCount": len(all_checks_serialized),
                "enabledCheckCount": len(enabled_checks),
                "executedCheckCount": len(executed),
                "passedChecks": passed,
                "anomalyChecks": anomaly,
                "errorChecks": errored,
                "observedChecks": observed,
                "suspectedChecks": suspected_hit,
                "healthRate": health_rate,
                "totalAnomalies": total_anomalies,
                "suspectedAnomalies": suspected_anomalies,
                "deltaAnomalies": delta_anomalies,
                "lastRunAt": last_run_at,
            },
            "byModule": by_module,
            "tables": group_tables,
            "trend": trend,
            "runs": [self._group_run_row(r) for r in run_rows],
            "createdAt": g["created_at"],
            "updatedAt": g["updated_at"],
        }

    def create_group(self, data: dict[str, Any]) -> dict[str, Any]:
        name = (data.get("name") or "").strip()
        if not name:
            raise MonitorError("INVALID_GROUP", "请填写监控组名称")
        self._ensure_group_name_unique(name)
        engine_override = data.get("engineOverride") or None
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        stamp = now()
        new_id = self.db.execute(
            "INSERT INTO monitor_groups(name, description, enabled, engine_override, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (
                name,
                str(data.get("description") or "").strip(),
                int(bool(data.get("enabled", True))),
                engine_override,
                stamp,
                stamp,
            ),
        )
        return self.get_group(new_id)

    def update_group(self, group_id: int, data: dict[str, Any]) -> dict[str, Any]:
        g = self.db.one("SELECT * FROM monitor_groups WHERE id = ?", (group_id,))
        if not g:
            raise MonitorError("GROUP_NOT_FOUND", "监控组不存在", 404)
        name = str(data["name"] if "name" in data and data["name"] is not None else g["name"]).strip()
        if not name:
            raise MonitorError("INVALID_GROUP", "请填写监控组名称")
        self._ensure_group_name_unique(name, exclude_id=group_id)
        engine_override = (data["engineOverride"] or None) if "engineOverride" in data else g["engine_override"]
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        desc = str(data["description"] if "description" in data and data["description"] is not None else g["description"]).strip()
        enabled = bool(data["enabled"]) if "enabled" in data and data["enabled"] is not None else bool(g["enabled"])
        self.db.execute(
            "UPDATE monitor_groups SET name = ?, description = ?, enabled = ?, engine_override = ?, updated_at = ? WHERE id = ?",
            (name, desc, int(enabled), engine_override, now(), group_id),
        )
        return self.get_group(group_id)

    def delete_group(self, group_id: int):
        if not self.db.one("SELECT id FROM monitor_groups WHERE id = ?", (group_id,)):
            raise MonitorError("GROUP_NOT_FOUND", "监控组不存在", 404)
        with self.db.conn() as c:
            ai_ids = [
                r["id"]
                for r in c.execute("SELECT id FROM monitor_group_ai_dashboards WHERE group_id = ?", (group_id,))
            ]
            if ai_ids:
                marks = ",".join("?" * len(ai_ids))
                c.execute(f"DELETE FROM monitor_group_ai_dashboard_messages WHERE dashboard_id IN ({marks})", ai_ids)
                c.execute(f"DELETE FROM monitor_group_ai_dashboard_versions WHERE dashboard_id IN ({marks})", ai_ids)
                c.execute(f"DELETE FROM monitor_group_ai_dashboards WHERE id IN ({marks})", ai_ids)
            c.execute("DELETE FROM monitor_group_check_results WHERE group_id = ?", (group_id,))
            c.execute("DELETE FROM monitor_group_runs WHERE group_id = ?", (group_id,))
            c.execute("DELETE FROM monitor_group_checks WHERE group_id = ?", (group_id,))
            c.execute("DELETE FROM monitor_group_tables WHERE group_id = ?", (group_id,))
            c.execute("DELETE FROM monitor_groups WHERE id = ?", (group_id,))
            self._prune_schedules(c, "groups", {group_id})

    async def add_group_table(self, group_id: int, data: dict[str, Any]) -> dict[str, Any]:
        if not self.db.one("SELECT id FROM monitor_groups WHERE id = ?", (group_id,)):
            raise MonitorError("GROUP_NOT_FOUND", "监控组不存在", 404)
        table_id = data.get("tableId")
        if table_id is not None and table_id != "":
            tbl = self.get_table(int(table_id))
        else:
            dataset_id = (data.get("datasetId") or "").strip()
            if not dataset_id:
                raise MonitorError("INVALID_TABLE", "请选择已配置的被监控表，或选择观远数据集快捷添加")
            existing = self.db.one("SELECT id FROM monitor_tables WHERE dataset_id = ?", (dataset_id,))
            if existing:
                tbl = self.get_table(existing["id"])
            else:
                tbl = await self.create_table(
                    {
                        "datasetId": dataset_id,
                        "primaryKeys": data.get("primaryKeys") or [],
                        "ignoreBlankRows": data.get("ignoreBlankRows"),
                        "filterSql": data.get("filterSql") or "",
                        "description": data.get("description") or "",
                    }
                )
        if self.db.one(
            "SELECT 1 FROM monitor_group_tables WHERE group_id = ? AND table_id = ?",
            (group_id, tbl["id"]),
        ):
            raise MonitorError("DUPLICATE_GROUP_TABLE", f"表「{tbl['datasetName']}」已在该监控组中", 409)
        engine_override = data.get("engineOverride") or None
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        group_flt = validate_filter_sql(data.get("groupFilterSql") or "", "监控组表前置过滤条件")
        max_sort = self.db.one(
            "SELECT COALESCE(MAX(sort_order), -1) AS mx FROM monitor_group_tables WHERE group_id = ?",
            (group_id,),
        )["mx"]
        stamp = now()
        self.db.execute(
            "INSERT INTO monitor_group_tables(group_id, table_id, sort_order, enabled, engine_override, filter_sql, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (group_id, tbl["id"], int(max_sort) + 1, int(bool(data.get("enabled", True))), engine_override, group_flt, stamp, stamp),
        )
        return self.get_group(group_id)

    def update_group_table(self, group_id: int, group_table_id: int, data: dict[str, Any]) -> dict[str, Any]:
        gt = self.db.one(
            "SELECT * FROM monitor_group_tables WHERE id = ? AND group_id = ?",
            (group_table_id, group_id),
        )
        if not gt:
            raise MonitorError("GROUP_TABLE_NOT_FOUND", "监控组内不存在该表", 404)
        engine_override = (data["engineOverride"] or None) if "engineOverride" in data else gt["engine_override"]
        if engine_override not in (None, "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        enabled = bool(data["enabled"]) if "enabled" in data and data["enabled"] is not None else bool(gt["enabled"])
        sort_order = int(data["sortOrder"]) if "sortOrder" in data and data["sortOrder"] is not None else int(gt["sort_order"])
        raw_flt = data["filterSql"] if "filterSql" in data and data["filterSql"] is not None else (gt.get("filter_sql") or "")
        group_flt = validate_filter_sql(raw_flt, "监控组表前置过滤条件")
        self.db.execute(
            "UPDATE monitor_group_tables SET enabled = ?, engine_override = ?, sort_order = ?, filter_sql = ?, updated_at = ? WHERE id = ?",
            (int(enabled), engine_override, sort_order, group_flt, now(), group_table_id),
        )
        return self.get_group(group_id)

    def remove_group_table(self, group_id: int, group_table_id: int) -> dict[str, Any]:
        gt = self.db.one(
            "SELECT * FROM monitor_group_tables WHERE id = ? AND group_id = ?",
            (group_table_id, group_id),
        )
        if not gt:
            raise MonitorError("GROUP_TABLE_NOT_FOUND", "监控组内不存在该表", 404)
        with self.db.conn() as c:
            c.execute("DELETE FROM monitor_group_check_results WHERE group_table_id = ?", (group_table_id,))
            c.execute("DELETE FROM monitor_group_checks WHERE group_table_id = ?", (group_table_id,))
            c.execute("DELETE FROM monitor_group_tables WHERE id = ?", (group_table_id,))
        return self.get_group(group_id)

    def _validate_group_check_payload(
        self,
        *,
        group_row: dict[str, Any],
        gt_row: dict[str, Any],
        module: str,
        engine_override: str | None,
        config: dict[str, Any],
        anomaly_kind: Any = None,
        require_anomaly_kind: bool = False,
    ) -> tuple[CompiledRule, dict[str, Any], dict[str, Any]]:
        if module not in MODULES:
            raise MonitorError("UNKNOWN_MODULE", f"未知监控模块：{module}")
        if engine_override not in (None, "", "spark_local", "guan_sql"):
            raise MonitorError("INVALID_ENGINE", "执行引擎仅支持跟随全局、spark_local 或 guan_sql")
        table = self._effective_group_table(self.get_table(gt_row["table_id"]), gt_row)
        std_pk = self._enrich_standard_pk_for_compile(self._resolve_standard_pk_for_rule(module, config))
        engine = self._effective_group_check_engine(
            group_row["engine_override"], gt_row["engine_override"], engine_override or None, std_pk
        )
        normalized_cfg = self._normalize_rule_config(
            module,
            config,
            std_pk,
            anomaly_kind=anomaly_kind,
            require_anomaly_kind=require_anomaly_kind,
        )
        target_cols = (
            self._cached_dataset_columns(str(normalized_cfg.get("targetDatasetId") or "").strip())
            if module == "multi_source_diff"
            else None
        )
        compiled = compile_rule(
            module,
            table,
            normalized_cfg,
            engine,
            self.list_special_chars(),
            self.get_settings()["detailLimit"],
            standard_pk=std_pk,
            target_columns=target_cols,
            lookup_fn=self._catalog_lookup if module == "custom_sql" else None,
        )
        if module == "custom_sql":
            normalized_cfg["sourceDatasets"] = compiled.meta.get("sourceDatasets") or []
            normalized_cfg["sourceDatasetIds"] = list(compiled.dataset_ids)
            normalized_cfg["usesTablePlaceholder"] = bool(compiled.meta.get("usesTablePlaceholder"))
        return compiled, normalized_cfg, table

    def _require_group_and_table(self, group_id: int, group_table_id: int) -> tuple[dict[str, Any], dict[str, Any]]:
        g = self.db.one("SELECT * FROM monitor_groups WHERE id = ?", (group_id,))
        if not g:
            raise MonitorError("GROUP_NOT_FOUND", "监控组不存在", 404)
        gt = self.db.one(
            "SELECT * FROM monitor_group_tables WHERE id = ? AND group_id = ?",
            (group_table_id, group_id),
        )
        if not gt:
            raise MonitorError("GROUP_TABLE_NOT_FOUND", "监控组内不存在该表", 404)
        return g, gt

    def _find_group_table_module_by_kind(
        self,
        group_table_id: int,
        module: str,
        anomaly_kind: str,
        *,
        exclude_id: int | None = None,
    ) -> dict[str, Any] | None:
        rows = self.db.all(
            "SELECT * FROM monitor_group_checks WHERE group_table_id = ? AND module = ? ORDER BY id ASC",
            (group_table_id, module),
        )
        for r in rows:
            if exclude_id is not None and r["id"] == exclude_id:
                continue
            try:
                cfg = json.loads(r["config_json"])
            except ValueError:
                cfg = {}
            if resolve_anomaly_kind(module, cfg) == anomaly_kind:
                return r
        return None

    def create_group_check(self, group_id: int, group_table_id: int, data: dict[str, Any]) -> dict[str, Any]:
        g, gt = self._require_group_and_table(group_id, group_table_id)
        module = data["module"]
        engine_override = data.get("engineOverride") or None
        config = dict(data.get("config") or {})
        raw_kind = data.get("anomalyKind") if "anomalyKind" in data else config.get("anomalyKind")
        eff_kind = validate_anomaly_kind(module, raw_kind, required=(module != "primary_key"))
        if module == "primary_key":
            if self.db.one(
                "SELECT id FROM monitor_group_checks WHERE group_table_id = ? AND module = 'primary_key'",
                (group_table_id,),
            ):
                raise MonitorError(
                    "DUPLICATE_GROUP_CHECK",
                    f"该表在监控组内已存在「{MODULE_LABELS[module]}」配置，请直接编辑原配置",
                    409,
                )
        elif module in ("format_spec", "missing_value"):
            if self._find_group_table_module_by_kind(group_table_id, module, eff_kind):
                kind_lbl = "疑似异常" if eff_kind == "suspected" else "明确异常"
                raise MonitorError(
                    "DUPLICATE_GROUP_CHECK",
                    f"该表在监控组内已存在「{MODULE_LABELS[module]}（{kind_lbl}）」配置，请直接编辑原配置",
                    409,
                )
        _, normalized_cfg, table = self._validate_group_check_payload(
            group_row=g,
            gt_row=gt,
            module=module,
            engine_override=engine_override,
            config=config,
            anomaly_kind=eff_kind,
            require_anomaly_kind=(module != "primary_key"),
        )
        field_name = self._derive_group_check_field(module, normalized_cfg, data.get("fieldName"))
        raw_name = (data.get("name") or "").strip()
        name = raw_name or self._default_group_check_name(table["datasetName"], module, field_name, normalized_cfg)
        stamp = now()
        self.db.execute(
            "INSERT INTO monitor_group_checks"
            "(group_id, group_table_id, table_id, module, field_name, name, enabled, engine_override, config_json, description, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                group_id,
                group_table_id,
                gt["table_id"],
                module,
                field_name,
                name,
                int(bool(data.get("enabled", True))),
                engine_override,
                json.dumps(normalized_cfg, ensure_ascii=False),
                str(data.get("description") or "").strip(),
                stamp,
                stamp,
            ),
        )
        return self.get_group(group_id)

    def update_group_check(self, check_id: int, data: dict[str, Any]) -> dict[str, Any]:
        cur = self.db.one("SELECT * FROM monitor_group_checks WHERE id = ?", (check_id,))
        if not cur:
            raise MonitorError("GROUP_CHECK_NOT_FOUND", "监控组校验项不存在", 404)
        g, gt = self._require_group_and_table(cur["group_id"], cur["group_table_id"])
        module = cur["module"]
        cur_cfg = json.loads(cur["config_json"])
        cur_kind = resolve_anomaly_kind(module, cur_cfg)
        engine_override = (data["engineOverride"] or None) if "engineOverride" in data else cur["engine_override"]
        config = dict(data["config"]) if "config" in data and data["config"] is not None else dict(cur_cfg)
        enabled = bool(data["enabled"]) if "enabled" in data and data["enabled"] is not None else bool(cur["enabled"])
        explicit_kind = data.get("anomalyKind") if "anomalyKind" in data and data["anomalyKind"] is not None else None
        if explicit_kind is not None:
            raw_kind = explicit_kind
        elif "anomalyKind" in config and config["anomalyKind"] not in (None, ""):
            raw_kind = config["anomalyKind"]
        else:
            raw_kind = cur_kind
        eff_kind = validate_anomaly_kind(module, raw_kind, required=False)
        if module in ("format_spec", "missing_value") and eff_kind != cur_kind:
            if self._find_group_table_module_by_kind(cur["group_table_id"], module, eff_kind, exclude_id=check_id):
                kind_lbl = "疑似异常" if eff_kind == "suspected" else "明确异常"
                raise MonitorError(
                    "DUPLICATE_GROUP_CHECK",
                    f"该表已存在「{MODULE_LABELS[module]}（{kind_lbl}）」校验项，请在字段配置矩阵中逐字段切换",
                    409,
                )
        spec_changed = any(k in data for k in ("engineOverride", "config", "anomalyKind"))
        if enabled or spec_changed:
            _, normalized_cfg, table = self._validate_group_check_payload(
                group_row=g,
                gt_row=gt,
                module=module,
                engine_override=engine_override,
                config=config,
                anomaly_kind=eff_kind,
                require_anomaly_kind=False,
            )
        else:
            normalized_cfg = config
            table = self.get_table(gt["table_id"])
        field_name = self._derive_group_check_field(
            module, normalized_cfg, data.get("fieldName") if "fieldName" in data else cur["field_name"]
        )
        raw_name = data["name"] if "name" in data and data["name"] is not None else cur["name"]
        name = str(raw_name).strip() or self._default_group_check_name(table["datasetName"], module, field_name, normalized_cfg)
        raw_desc = data["description"] if "description" in data and data["description"] is not None else cur["description"]
        desc = str(raw_desc).strip()
        self.db.execute(
            "UPDATE monitor_group_checks SET field_name = ?, name = ?, enabled = ?, engine_override = ?, "
            "config_json = ?, description = ?, updated_at = ? WHERE id = ?",
            (field_name, name, int(enabled), engine_override, json.dumps(normalized_cfg, ensure_ascii=False), desc, now(), check_id),
        )
        return self.get_group(cur["group_id"])

    def delete_group_check(self, check_id: int) -> dict[str, Any]:
        cur = self.db.one("SELECT * FROM monitor_group_checks WHERE id = ?", (check_id,))
        if not cur:
            raise MonitorError("GROUP_CHECK_NOT_FOUND", "监控组校验项不存在", 404)
        gid = cur["group_id"]
        with self.db.conn() as c:
            c.execute("DELETE FROM monitor_group_check_results WHERE check_id = ?", (check_id,))
            c.execute("DELETE FROM monitor_group_checks WHERE id = ?", (check_id,))
        return self.get_group(gid)

    def save_group_table_batch_fields(self, group_id: int, group_table_id: int, data: dict[str, Any]) -> dict[str, Any]:
        """Atomically save format_spec & missing_value per-field definite/suspected selections for one table in a monitor group."""
        g, gt = self._require_group_and_table(group_id, group_table_id)
        table = self.get_table(gt["table_id"])
        valid_col_names = [c["name"] for c in (table.get("columns") or [])]
        valid_col_set = set(valid_col_names)
        stamp = now()

        def clean_field_list(raw: Any) -> list[str]:
            if not isinstance(raw, list):
                return []
            cleaned = [str(f).strip() for f in raw if str(f).strip()]
            if valid_col_set:
                return [f for f in valid_col_names if f in set(cleaned)]
            return list(dict.fromkeys(cleaned))

        planned_ops: list[tuple[str, str, dict[str, Any] | None, int | None, str | None]] = []
        for key, module in (("formatSpec", "format_spec"), ("missingValue", "missing_value")):
            if key not in data or data[key] is None:
                continue
            spec = data[key]
            existing_rows = self.db.all(
                "SELECT * FROM monitor_group_checks WHERE group_table_id = ? AND module = ? ORDER BY id ASC",
                (group_table_id, module),
            )
            existing_by_kind: dict[str, dict[str, Any]] = {}
            for row in existing_rows:
                try:
                    rcfg = json.loads(row["config_json"])
                except ValueError:
                    rcfg = {}
                rk = resolve_anomaly_kind(module, rcfg)
                existing_by_kind.setdefault(rk, row)

            has_split_fields = ("definiteFields" in spec) or ("suspectedFields" in spec)
            if has_split_fields:
                def_fields = clean_field_list(spec.get("definiteFields"))
                sus_fields = clean_field_list(spec.get("suspectedFields"))
                overlap = [f for f in def_fields if f in set(sus_fields)]
                if overlap:
                    raise MonitorError(
                        "DUPLICATE_FIELD_KIND",
                        f"「{MODULE_LABELS[module]}」中以下字段不能同时设为明确异常与疑似异常：{'、'.join(overlap)}",
                    )
                fields_by_kind = {"definite": def_fields, "suspected": sus_fields}
            else:
                # Backward compatible payload: { selectedFields: [...] } (+ optional anomalyKind)
                legacy_kind = validate_anomaly_kind(module, spec.get("anomalyKind"), required=False)
                other_kind = "suspected" if legacy_kind == "definite" else "definite"
                raw_fields = spec.get("selectedFields")
                if raw_fields is None:
                    cur_ex = existing_by_kind.get(legacy_kind)
                    cur_sel = list((json.loads(cur_ex["config_json"]) if cur_ex else {}).get("selectedFields") or [])
                else:
                    cur_sel = clean_field_list(raw_fields)
                other_ex = existing_by_kind.get(other_kind)
                other_sel = list((json.loads(other_ex["config_json"]) if other_ex else {}).get("selectedFields") or [])
                other_sel = [f for f in other_sel if f not in set(cur_sel)]
                fields_by_kind = {legacy_kind: cur_sel, other_kind: other_sel}

            # Fallback shared options from any existing check of this module on the table
            any_existing = existing_by_kind.get("definite") or existing_by_kind.get("suspected")
            any_cfg = json.loads(any_existing["config_json"]) if any_existing else {}

            for kind in ANOMALY_KINDS:
                selected = fields_by_kind[kind]
                existing = existing_by_kind.get(kind)
                cur_cfg = json.loads(existing["config_json"]) if existing else {}
                if not selected:
                    planned_ops.append((module, kind, None, existing["id"] if existing else None, None))
                    continue
                if module == "format_spec":
                    char_codes = (
                        spec["charCodes"]
                        if "charCodes" in spec and spec["charCodes"] is not None
                        else (cur_cfg.get("charCodes") if existing else any_cfg.get("charCodes")) or []
                    )
                    next_cfg: dict[str, Any] = {
                        "anomalyKind": kind,
                        "fieldScope": "selected",
                        "selectedFields": selected,
                        "excludedFields": [],
                        "charCodes": list(char_codes),
                    }
                else:
                    clean_ws = (
                        bool(spec["cleanWhitespace"])
                        if "cleanWhitespace" in spec and spec["cleanWhitespace"] is not None
                        else bool((cur_cfg if existing else any_cfg).get("cleanWhitespace", True))
                    )
                    next_cfg = {
                        "anomalyKind": kind,
                        "fieldScope": "selected",
                        "selectedFields": selected,
                        "excludedFields": [],
                        "cleanWhitespace": clean_ws,
                    }
                    if kind == "definite":
                        if "severityThresholds" in spec:
                            if spec["severityThresholds"] is not None:
                                next_cfg["severityThresholds"] = spec["severityThresholds"]
                        elif cur_cfg.get("severityThresholds") is not None:
                            next_cfg["severityThresholds"] = cur_cfg["severityThresholds"]
                eng_override = (
                    (spec["engineOverride"] or None)
                    if "engineOverride" in spec
                    else (existing["engine_override"] if existing else (any_existing["engine_override"] if any_existing else None))
                )
                _, normalized_cfg, _ = self._validate_group_check_payload(
                    group_row=g,
                    gt_row=gt,
                    module=module,
                    engine_override=eng_override,
                    config=next_cfg,
                    anomaly_kind=kind,
                    require_anomaly_kind=True,
                )
                planned_ops.append((module, kind, normalized_cfg, existing["id"] if existing else None, eng_override))

        with self.db.conn() as c:
            for module, _kind, cfg, existing_id, eng_override in planned_ops:
                if cfg is None:
                    if existing_id is not None:
                        c.execute("DELETE FROM monitor_group_check_results WHERE check_id = ?", (existing_id,))
                        c.execute("DELETE FROM monitor_group_checks WHERE id = ?", (existing_id,))
                elif existing_id is not None:
                    c.execute(
                        "UPDATE monitor_group_checks SET enabled = 1, engine_override = ?, config_json = ?, updated_at = ? WHERE id = ?",
                        (eng_override, json.dumps(cfg, ensure_ascii=False), stamp, existing_id),
                    )
                else:
                    c.execute(
                        "INSERT INTO monitor_group_checks"
                        "(group_id, group_table_id, table_id, module, field_name, name, enabled, engine_override, config_json, description, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, '', ?, 1, ?, ?, '', ?, ?)",
                        (
                            group_id,
                            group_table_id,
                            gt["table_id"],
                            module,
                            self._default_group_check_name(table["datasetName"], module, "", cfg),
                            eng_override,
                            json.dumps(cfg, ensure_ascii=False),
                            stamp,
                            stamp,
                        ),
                    )
        return self.get_group(group_id)

    def save_group_table_matrix(self, group_id: int, group_table_id: int, data: dict[str, Any]) -> dict[str, Any]:
        """Full declarative matrix sync for one table inside a monitor group (validates all checks before commit)."""
        g, gt = self._require_group_and_table(group_id, group_table_id)
        table = self.get_table(gt["table_id"])
        existing_rows = self.db.all(
            "SELECT * FROM monitor_group_checks WHERE group_table_id = ? ORDER BY id ASC",
            (group_table_id,),
        )
        existing_by_id = {r["id"]: r for r in existing_rows}
        existing_pk = next((r for r in existing_rows if r["module"] == "primary_key"), None)
        existing_by_mod_kind: dict[tuple[str, str], dict[str, Any]] = {}
        for r in existing_rows:
            if r["module"] in ("format_spec", "missing_value"):
                try:
                    rcfg = json.loads(r["config_json"])
                except ValueError:
                    rcfg = {}
                existing_by_mod_kind.setdefault((r["module"], resolve_anomaly_kind(r["module"], rcfg)), r)

        desired: list[dict[str, Any]] = []

        # 1. primary_key
        pk_spec = data.get("primaryKeyCheck")
        if pk_spec and pk_spec.get("enabled", True):
            pk_src = pk_spec.get("config") if isinstance(pk_spec.get("config"), dict) else pk_spec
            pk_cfg = {
                "cleanSpecialChars": bool(pk_src.get("cleanSpecialChars", pk_src.get("trimBeforeCompare", True))),
            }
            desired.append({
                "id": existing_pk["id"] if existing_pk else None,
                "module": "primary_key",
                "fieldName": "",
                "name": (pk_spec.get("name") or "").strip(),
                "enabled": True,
                "engineOverride": pk_spec.get("engineOverride") or None,
                "config": pk_cfg,
                "description": str(pk_spec.get("description") or "").strip(),
            })

        # 1b. invalid_code
        for ic in data.get("invalidCodeChecks") or []:
            cfg = dict(ic.get("config") or {})
            if not cfg.get("field") and ic.get("field"):
                cfg["field"] = ic["field"]
            cid = ic.get("id")
            cid = int(cid) if cid is not None and int(cid) in existing_by_id else None
            desired.append({
                "id": cid,
                "module": "invalid_code",
                "fieldName": self._derive_group_check_field("invalid_code", cfg, ic.get("fieldName") or ic.get("field")),
                "name": (ic.get("name") or "").strip(),
                "enabled": bool(ic.get("enabled", True)),
                "engineOverride": ic.get("engineOverride") or None,
                "config": cfg,
                "description": str(ic.get("description") or "").strip(),
            })

        # 2. format_spec (definite + suspected)
        fmt_spec = data.get("formatSpec")
        if fmt_spec:
            has_split = ("definiteFields" in fmt_spec) or ("suspectedFields" in fmt_spec)
            fmt_groups = (
                [("definite", list(dict.fromkeys(fmt_spec.get("definiteFields") or []))),
                 ("suspected", list(dict.fromkeys(fmt_spec.get("suspectedFields") or [])))]
                if has_split
                else [(validate_anomaly_kind("format_spec", fmt_spec.get("anomalyKind"), required=False),
                       list(dict.fromkeys(fmt_spec.get("selectedFields") or [])))]
            )
            if has_split and set(fmt_groups[0][1]) & set(fmt_groups[1][1]):
                raise MonitorError("DUPLICATE_FIELD_KIND", "「填写规范」的明确异常字段与疑似异常字段不能重复")
            for kind, flds in fmt_groups:
                if not flds:
                    continue
                ex = existing_by_mod_kind.get(("format_spec", kind))
                desired.append({
                    "id": ex["id"] if ex else None,
                    "module": "format_spec",
                    "fieldName": "",
                    "name": (fmt_spec.get("name") or "").strip() if not has_split else "",
                    "enabled": bool(fmt_spec.get("enabled", True)),
                    "engineOverride": fmt_spec.get("engineOverride") or None,
                    "config": {
                        "anomalyKind": kind,
                        "fieldScope": "selected",
                        "selectedFields": flds,
                        "excludedFields": [],
                        "charCodes": list(fmt_spec.get("charCodes") or []),
                    },
                    "description": str(fmt_spec.get("description") or "").strip(),
                })

        # 3. missing_value (definite + suspected)
        miss_spec = data.get("missingValue")
        if miss_spec:
            has_split = ("definiteFields" in miss_spec) or ("suspectedFields" in miss_spec)
            miss_groups = (
                [("definite", list(dict.fromkeys(miss_spec.get("definiteFields") or []))),
                 ("suspected", list(dict.fromkeys(miss_spec.get("suspectedFields") or [])))]
                if has_split
                else [(validate_anomaly_kind("missing_value", miss_spec.get("anomalyKind"), required=False),
                       list(dict.fromkeys(miss_spec.get("selectedFields") or [])))]
            )
            if has_split and set(miss_groups[0][1]) & set(miss_groups[1][1]):
                raise MonitorError("DUPLICATE_FIELD_KIND", "「异常空值」的明确异常字段与疑似异常字段不能重复")
            for kind, flds in miss_groups:
                if not flds:
                    continue
                ex = existing_by_mod_kind.get(("missing_value", kind))
                ex_cfg = json.loads(ex["config_json"]) if ex else {}
                miss_cfg: dict[str, Any] = {
                    "anomalyKind": kind,
                    "fieldScope": "selected",
                    "selectedFields": flds,
                    "excludedFields": [],
                    "cleanWhitespace": bool(miss_spec.get("cleanWhitespace", True)),
                }
                if kind == "definite":
                    if "severityThresholds" in miss_spec:
                        if miss_spec["severityThresholds"] is not None:
                            miss_cfg["severityThresholds"] = miss_spec["severityThresholds"]
                    elif ex_cfg.get("severityThresholds") is not None:
                        miss_cfg["severityThresholds"] = ex_cfg["severityThresholds"]
                desired.append({
                    "id": ex["id"] if ex else None,
                    "module": "missing_value",
                    "fieldName": "",
                    "name": (miss_spec.get("name") or "").strip() if not has_split else "",
                    "enabled": bool(miss_spec.get("enabled", True)),
                    "engineOverride": miss_spec.get("engineOverride") or None,
                    "config": miss_cfg,
                    "description": str(miss_spec.get("description") or "").strip(),
                })

        # 4. content_logic
        for cl in data.get("contentLogicChecks") or []:
            cfg = dict(cl.get("config") or {})
            if not cfg.get("field") and cl.get("field"):
                cfg["field"] = cl["field"]
            cid = cl.get("id")
            cid = int(cid) if cid is not None and int(cid) in existing_by_id else None
            desired.append({
                "id": cid,
                "module": "content_logic",
                "fieldName": str(cfg.get("field") or "").strip(),
                "name": (cl.get("name") or "").strip(),
                "enabled": bool(cl.get("enabled", True)),
                "engineOverride": cl.get("engineOverride") or None,
                "config": cfg,
                "description": str(cl.get("description") or "").strip(),
            })

        # 5. multi_source_diff
        for ms in data.get("multiSourceDiffChecks") or []:
            cfg = dict(ms.get("config") or {})
            cid = ms.get("id")
            cid = int(cid) if cid is not None and int(cid) in existing_by_id else None
            desired.append({
                "id": cid,
                "module": "multi_source_diff",
                "fieldName": self._derive_group_check_field("multi_source_diff", cfg, ms.get("fieldName") or ms.get("field")),
                "name": (ms.get("name") or "").strip(),
                "enabled": bool(ms.get("enabled", True)),
                "engineOverride": ms.get("engineOverride") or None,
                "config": cfg,
                "description": str(ms.get("description") or "").strip(),
            })

        # 6. custom_sql (preserve existing checks if caller omits `customSqlChecks` field)
        raw_custom_checks = data.get("customSqlChecks")
        if raw_custom_checks is None:
            for ex in existing_rows:
                if ex["module"] == "custom_sql":
                    try:
                        ex_cfg = json.loads(ex["config_json"])
                    except ValueError:
                        ex_cfg = {}
                    desired.append({
                        "id": ex["id"],
                        "module": "custom_sql",
                        "fieldName": "",
                        "name": ex["name"],
                        "enabled": bool(ex["enabled"]),
                        "engineOverride": ex["engine_override"] or None,
                        "config": ex_cfg,
                        "description": ex["description"] or "",
                    })
        else:
            for cs in raw_custom_checks:
                cfg = dict(cs.get("config") or {})
                cid = cs.get("id")
                cid = int(cid) if cid is not None and int(cid) in existing_by_id else None
                desired.append({
                    "id": cid,
                    "module": "custom_sql",
                    "fieldName": "",
                    "name": (cs.get("name") or "").strip(),
                    "enabled": bool(cs.get("enabled", True)),
                    "engineOverride": cs.get("engineOverride") or None,
                    "config": cfg,
                    "description": str(cs.get("description") or "").strip(),
                })

        # Validate every check before touching DB
        validated: list[dict[str, Any]] = []
        for item in desired:
            _, normalized_cfg, _ = self._validate_group_check_payload(
                group_row=g,
                gt_row=gt,
                module=item["module"],
                engine_override=item["engineOverride"],
                config=item["config"],
            )
            fn = self._derive_group_check_field(item["module"], normalized_cfg, item["fieldName"])
            nm = item["name"] or self._default_group_check_name(table["datasetName"], item["module"], fn, normalized_cfg)
            validated.append({**item, "fieldName": fn, "name": nm, "config": normalized_cfg})

        kept_ids = {v["id"] for v in validated if v["id"] is not None}
        removed_ids = [r["id"] for r in existing_rows if r["id"] not in kept_ids]
        stamp = now()
        with self.db.conn() as c:
            for rid in removed_ids:
                c.execute("DELETE FROM monitor_group_check_results WHERE check_id = ?", (rid,))
                c.execute("DELETE FROM monitor_group_checks WHERE id = ?", (rid,))
            for v in validated:
                if v["id"] is not None:
                    c.execute(
                        "UPDATE monitor_group_checks SET field_name = ?, name = ?, enabled = ?, engine_override = ?, "
                        "config_json = ?, description = ?, updated_at = ? WHERE id = ?",
                        (
                            v["fieldName"],
                            v["name"],
                            int(v["enabled"]),
                            v["engineOverride"],
                            json.dumps(v["config"], ensure_ascii=False),
                            v["description"],
                            stamp,
                            v["id"],
                        ),
                    )
                else:
                    c.execute(
                        "INSERT INTO monitor_group_checks"
                        "(group_id, group_table_id, table_id, module, field_name, name, enabled, engine_override, config_json, description, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            group_id,
                            group_table_id,
                            gt["table_id"],
                            v["module"],
                            v["fieldName"],
                            v["name"],
                            int(v["enabled"]),
                            v["engineOverride"],
                            json.dumps(v["config"], ensure_ascii=False),
                            v["description"],
                            stamp,
                            stamp,
                        ),
                    )
        return self.get_group(group_id)

    def preview_group_check_sql(self, data: dict[str, Any]) -> dict[str, Any]:
        group_id = int(data["groupId"])
        group_table_id = int(data["groupTableId"])
        g, gt = self._require_group_and_table(group_id, group_table_id)
        compiled, _, _ = self._validate_group_check_payload(
            group_row=g,
            gt_row=gt,
            module=data["module"],
            engine_override=data.get("engineOverride") or None,
            config=data.get("config") or {},
        )
        return {
            "engine": compiled.engine,
            "datasetIds": compiled.dataset_ids,
            "summarySql": compiled.summary_sql,
            "detailSql": compiled.detail_sql,
            "extraSqls": {k: v[0] for k, v in compiled.extra_queries.items()},
            "meta": compiled.meta,
        }

    def start_group_run(
        self,
        group_id: int,
        *,
        check_ids: list[int] | None = None,
        group_table_id: int | None = None,
        trigger_type: str = "manual",
        scope_label: str | None = None,
        force_refresh: bool = False,
        schedule_id: int | None = None,
    ) -> dict[str, Any]:
        g = self.db.one("SELECT * FROM monitor_groups WHERE id = ?", (group_id,))
        if not g:
            raise MonitorError("GROUP_NOT_FOUND", "监控组不存在", 404)
        if check_ids is not None:
            unique_ids = list(dict.fromkeys(int(x) for x in check_ids))
            if not unique_ids:
                raise MonitorError("NO_CHECKS_TO_RUN", "未指定待执行的校验项")
            marks = ",".join("?" * len(unique_ids))
            rows = self.db.all(
                f"SELECT id, name FROM monitor_group_checks WHERE group_id = ? AND id IN ({marks}) ORDER BY id ASC",
                (group_id, *unique_ids),
            )
            if not rows:
                raise MonitorError("NO_CHECKS_TO_RUN", "未找到待执行的监控组校验项")
            target_ids = [r["id"] for r in rows]
            auto_label = f"{g['name']} · {rows[0]['name']}" if len(rows) == 1 else f"{g['name']} · {len(rows)} 项校验"
        elif group_table_id is not None:
            gt = self.db.one(
                "SELECT * FROM monitor_group_tables WHERE id = ? AND group_id = ?",
                (group_table_id, group_id),
            )
            if not gt:
                raise MonitorError("GROUP_TABLE_NOT_FOUND", "监控组内不存在该表", 404)
            tbl = self.get_table(gt["table_id"])
            rows = self.db.all(
                "SELECT id FROM monitor_group_checks WHERE group_id = ? AND group_table_id = ? AND enabled = 1 ORDER BY id ASC",
                (group_id, group_table_id),
            )
            if not rows:
                raise MonitorError("NO_CHECKS_TO_RUN", f"表「{tbl['datasetName']}」在该监控组内没有已启用的校验项")
            target_ids = [r["id"] for r in rows]
            auto_label = f"{g['name']} · 表：{tbl['datasetName']}"
        else:
            rows = self.db.all(
                "SELECT c.id FROM monitor_group_checks c "
                "JOIN monitor_group_tables gt ON gt.id = c.group_table_id "
                "WHERE c.group_id = ? AND c.enabled = 1 AND gt.enabled = 1 "
                "ORDER BY gt.sort_order ASC, gt.id ASC, c.id ASC",
                (group_id,),
            )
            if not rows:
                raise MonitorError("NO_CHECKS_TO_RUN", f"监控组「{g['name']}」内没有已启用的校验项，请先配置表与字段校验")
            target_ids = [r["id"] for r in rows]
            auto_label = f"监控组：{g['name']}"

        run_id = self.db.execute(
            "INSERT INTO monitor_group_runs"
            "(group_id, group_name, trigger_type, schedule_id, scope_label, status, total_checks, done_checks, "
            "passed_checks, failed_checks, error_checks, total_anomalies, current_step, started_at) "
            "VALUES (?, ?, ?, ?, ?, 'running', ?, 0, 0, 0, 0, 0, '准备执行监控组任务…', ?)",
            (group_id, g["name"], trigger_type, schedule_id, scope_label or auto_label, len(target_ids), now()),
        )
        task = asyncio.create_task(self._execute_group_run(run_id, group_id, target_ids, force_refresh))
        self.active_group_runs[run_id] = task
        task.add_done_callback(lambda _: self.active_group_runs.pop(run_id, None))
        return self.get_group_run(run_id)

    def _update_group_run(self, run_id: int, **fields):
        cols = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(f"UPDATE monitor_group_runs SET {cols} WHERE id = ?", (*fields.values(), run_id))

    async def _execute_group_run(self, run_id: int, group_id: int, check_ids: list[int], force_refresh: bool):
        started = time.monotonic()
        try:
            g = self.db.one("SELECT * FROM monitor_groups WHERE id = ?", (group_id,))
            if not g:
                self._update_group_run(
                    run_id,
                    status="failed",
                    current_step="监控组已被删除",
                    finished_at=now(),
                    elapsed_ms=int((time.monotonic() - started) * 1000),
                )
                return
            settings = self.get_settings()
            special_chars = self.list_special_chars()
            tables = {t["id"]: t for t in self.list_tables()}
            standard_pks = {s["id"]: s for s in self.list_standard_pks()}
            gt_map = {
                gt["id"]: gt
                for gt in self.db.all("SELECT * FROM monitor_group_tables WHERE group_id = ?", (group_id,))
            }
            checks = [
                r
                for r in (self.db.one("SELECT * FROM monitor_group_checks WHERE id = ?", (cid,)) for cid in check_ids)
                if r is not None
            ]
            if len(checks) != len(check_ids):
                self._update_group_run(run_id, total_checks=len(checks))
            if not checks:
                self._update_group_run(
                    run_id,
                    status="failed",
                    current_step="未找到可执行的监控组校验项",
                    finished_at=now(),
                    elapsed_ms=int((time.monotonic() - started) * 1000),
                )
                return

            # Collect all datasets required for spark_local batch syncing once per group run.
            local_ds_ids: list[str] = []
            for c in checks:
                tbl = tables.get(c["table_id"])
                if not tbl:
                    continue
                try:
                    cfg = json.loads(c["config_json"])
                except ValueError:
                    continue
                std_pk = None
                if c["module"] == "invalid_code":
                    try:
                        std_pk = self._resolve_standard_pk_for_rule(c["module"], cfg, standard_pks)
                    except MonitorError:
                        std_pk = None
                gt = gt_map.get(c["group_table_id"])
                engine = self._effective_group_check_engine(
                    g["engine_override"], gt["engine_override"] if gt else None, c["engine_override"], std_pk
                )
                if engine != "spark_local":
                    continue
                needed: list[str] = [tbl["datasetId"]]
                if std_pk:
                    if std_pk.get("sourceMode") == "sql":
                        try:
                            enriched = self._enrich_standard_pk_for_compile(std_pk)
                            needed.extend(enriched.get("sourceDatasetIds") or [])
                        except MonitorError:
                            needed.extend(std_pk.get("sourceDatasetIds") or [])
                    elif std_pk.get("datasetId"):
                        needed.append(std_pk["datasetId"])
                if c["module"] == "multi_source_diff":
                    tgt_id = str(cfg.get("targetDatasetId") or "").strip()
                    if tgt_id:
                        needed.append(tgt_id)
                if c["module"] == "custom_sql":
                    eff_tbl = self._effective_group_table(tbl, gt)
                    needed = self._custom_sql_dataset_ids(eff_tbl, cfg, special_chars)
                for ds_id in needed:
                    if ds_id and ds_id not in local_ds_ids:
                        local_ds_ids.append(ds_id)

            sync_info: dict[str, dict[str, Any]] = {}
            sync_errors: dict[str, str] = {}
            for idx, ds_id in enumerate(local_ds_ids, 1):
                ds_row = self.db.one("SELECT name FROM datasets WHERE ds_id = ?", (ds_id,))
                ds_label = ds_row["name"] if ds_row else ds_id
                self._update_group_run(run_id, current_step=f"准备本地 Spark 快照（{idx}/{len(local_ds_ids)}）：{ds_label}")
                try:
                    sync_info[ds_id] = await self._ensure_spark_dataset(
                        ds_id,
                        force_refresh=force_refresh,
                        auto_start=settings["autoStartSpark"],
                    )
                except (MonitorError, GuanError) as e:
                    sync_errors[ds_id] = e.message
                except Exception as e:
                    sync_errors[ds_id] = f"快照同步异常：{type(e).__name__}: {e}"

            if local_ds_ids:
                tables = {t["id"]: t for t in self.list_tables()}
                standard_pks = {s["id"]: s for s in self.list_standard_pks()}

            plan: list[tuple[dict[str, Any], dict[str, Any] | None, CompiledRule | None, str | None]] = []
            for c in checks:
                tbl = tables.get(c["table_id"])
                if not tbl:
                    plan.append((c, None, None, "关联的被监控表已不存在"))
                    continue
                try:
                    cfg = json.loads(c["config_json"])
                    std_pk = self._enrich_standard_pk_for_compile(
                        self._resolve_standard_pk_for_rule(c["module"], cfg, standard_pks)
                    )
                    gt = gt_map.get(c["group_table_id"])
                    engine = self._effective_group_check_engine(
                        g["engine_override"], gt["engine_override"] if gt else None, c["engine_override"], std_pk
                    )
                    if c["module"] == "multi_source_diff":
                        tgt_id = str(cfg.get("targetDatasetId") or "").strip()
                        if tgt_id:
                            ds_row = self.db.one("SELECT name FROM datasets WHERE ds_id = ?", (tgt_id,))
                            if ds_row and ds_row.get("name"):
                                cfg = {**cfg, "targetDatasetName": ds_row["name"]}
                    eff_tbl = self._effective_group_table(tbl, gt)
                    compiled = compile_rule(
                        c["module"],
                        eff_tbl,
                        cfg,
                        engine,
                        special_chars,
                        settings["detailLimit"],
                        standard_pk=std_pk,
                        lookup_fn=self._catalog_lookup if c["module"] == "custom_sql" else None,
                    )
                    plan.append((c, tbl, compiled, None))
                except (MonitorError, ValueError) as e:
                    plan.append((c, tbl, None, getattr(e, "message", str(e))))

            passed = failed = errored = total_anomalies = done = 0
            for idx, (c, tbl, compiled, compile_err) in enumerate(plan, 1):
                self._update_group_run(run_id, current_step=f"执行校验（{idx}/{len(plan)}）：{c['name']}")
                res = await self._execute_single_group_check(
                    run_id,
                    group_id,
                    c,
                    tbl,
                    compiled,
                    compile_err,
                    sync_info,
                    sync_errors,
                    settings,
                )
                done += 1
                if res["status"] == "passed":
                    passed += 1
                elif res["status"] == "anomaly":
                    failed += 1
                    total_anomalies += res["anomalyRows"]
                elif res["status"] == "observed":
                    pass
                else:
                    errored += 1
                self._update_group_run(
                    run_id,
                    done_checks=done,
                    passed_checks=passed,
                    failed_checks=failed,
                    error_checks=errored,
                    total_anomalies=total_anomalies,
                )

            final_status = (
                "succeeded" if errored == 0 else ("failed" if errored == len(plan) else "partial")
            )
            self._update_group_run(
                run_id,
                status=final_status,
                current_step="执行完成",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
        except asyncio.CancelledError:
            self._update_group_run(
                run_id,
                status="interrupted",
                current_step="任务已取消",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )
            raise
        except Exception as e:
            log.exception("Monitor group run %s failed unexpectedly", run_id)
            self._update_group_run(
                run_id,
                status="failed",
                current_step=f"批处理异常：{type(e).__name__}",
                finished_at=now(),
                elapsed_ms=int((time.monotonic() - started) * 1000),
            )

    async def _execute_single_group_check(
        self,
        run_id: int,
        group_id: int,
        check_row: dict[str, Any],
        table: dict[str, Any] | None,
        compiled: CompiledRule | None,
        compile_err: str | None,
        sync_info: dict[str, dict[str, Any]],
        sync_errors: dict[str, str],
        settings: dict[str, Any],
    ) -> dict[str, Any]:
        t0 = time.monotonic()
        engine = compiled.engine if compiled else self._effective_engine(check_row["engine_override"])
        ds_id = table["datasetId"] if table else ""
        ds_name = table["datasetName"] if table else ""

        def save_error(msg: str) -> dict[str, Any]:
            elapsed = int((time.monotonic() - t0) * 1000)
            self.db.execute(
                "INSERT INTO monitor_group_check_results"
                "(run_id, group_id, group_table_id, check_id, check_name, module, field_name, table_id, dataset_id, dataset_name, "
                "engine_used, status, total_rows, anomaly_rows, anomaly_rate, summary_json, detail_columns_json, "
                "detail_rows_json, detail_truncated, summary_sql, detail_sql, snapshot_info_json, error, elapsed_ms, executed_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'error', 0, 0, 0, '{}', '[]', '[]', 0, ?, ?, '{}', ?, ?, ?)",
                (
                    run_id,
                    group_id,
                    check_row["group_table_id"],
                    check_row["id"],
                    check_row["name"],
                    check_row["module"],
                    check_row["field_name"] or "",
                    check_row["table_id"],
                    ds_id,
                    ds_name,
                    engine,
                    compiled.summary_sql if compiled else "",
                    compiled.detail_sql if compiled else "",
                    msg,
                    elapsed,
                    now(),
                ),
            )
            return {"status": "error", "anomalyRows": 0}

        if compile_err or compiled is None:
            return save_error(compile_err or "校验项编译失败")

        if engine == "spark_local":
            missing_sync = [sync_errors[d] for d in compiled.dataset_ids if d in sync_errors]
            if missing_sync:
                return save_error("；".join(missing_sync))

        try:
            sum_rows = await self.spark.execute_query(
                compiled.summary_sql,
                compiled.summary_columns,
                engine,
                compiled.dataset_ids,
                auto_start_spark=settings["autoStartSpark"],
            )
            extra_results: dict[str, list[dict[str, Any]]] = {}
            for key, (esql, ecols) in compiled.extra_queries.items():
                extra_results[key] = await self.spark.execute_query(
                    esql,
                    ecols,
                    engine,
                    compiled.dataset_ids,
                    auto_start_spark=settings["autoStartSpark"],
                )
            summary, total_rows, anomaly_rows, should_fetch_detail, expected_detail_rows = self._build_summary(
                compiled, sum_rows[0] if sum_rows else {}, extra_results
            )
            detail_rows: list[dict[str, Any]] = []
            resolved_detail_cols = list(compiled.detail_columns)
            if should_fetch_detail:
                if compiled.module == "custom_sql":
                    resolved_detail_cols, detail_rows = await self.spark.execute_dynamic_query(
                        compiled.detail_sql,
                        engine,
                        compiled.dataset_ids,
                        auto_start_spark=settings["autoStartSpark"],
                    )
                else:
                    detail_rows = await self.spark.execute_query(
                        compiled.detail_sql,
                        compiled.detail_columns,
                        engine,
                        compiled.dataset_ids,
                        auto_start_spark=settings["autoStartSpark"],
                    )
        except (MonitorError, GuanError) as e:
            return save_error(e.message)
        except Exception as e:
            log.exception("Group check %s execution error", check_row["id"])
            return save_error(f"执行异常：{type(e).__name__}: {e}")

        detail_truncated = expected_detail_rows > len(detail_rows)
        anomaly_rate = round(anomaly_rows / total_rows, 6) if total_rows > 0 else 0.0
        try:
            check_cfg = json.loads(check_row["config_json"])
        except (TypeError, ValueError):
            check_cfg = {}
        anomaly_kind = resolve_anomaly_kind(check_row["module"], check_cfg)
        eff_thresholds = resolve_effective_thresholds(check_row["module"], check_cfg, settings)
        status, _ = evaluate_ratio_status(
            check_row["module"],
            "passed",
            anomaly_rows,
            total_rows,
            anomaly_rate,
            eff_thresholds,
            anomaly_kind=anomaly_kind,
            empty_failed=bool(summary.get("emptyFailed")),
        )
        detail_col_defs = [
            {"key": c, "label": DETAIL_COLUMN_LABELS.get(c, c)} for c in resolved_detail_cols
        ]
        snap_info = {d: sync_info[d] for d in compiled.dataset_ids if d in sync_info}
        elapsed = int((time.monotonic() - t0) * 1000)

        self.db.execute(
            "INSERT INTO monitor_group_check_results"
            "(run_id, group_id, group_table_id, check_id, check_name, module, field_name, table_id, dataset_id, dataset_name, "
            "engine_used, status, total_rows, anomaly_rows, anomaly_rate, summary_json, detail_columns_json, "
            "detail_rows_json, detail_truncated, summary_sql, detail_sql, snapshot_info_json, error, elapsed_ms, executed_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
            (
                run_id,
                group_id,
                check_row["group_table_id"],
                check_row["id"],
                check_row["name"],
                check_row["module"],
                check_row["field_name"] or "",
                check_row["table_id"],
                ds_id,
                ds_name,
                engine,
                status,
                total_rows,
                anomaly_rows,
                anomaly_rate,
                json.dumps(summary, ensure_ascii=False),
                json.dumps(detail_col_defs, ensure_ascii=False),
                json.dumps(detail_rows, ensure_ascii=False),
                int(detail_truncated),
                compiled.summary_sql,
                compiled.detail_sql,
                json.dumps(snap_info, ensure_ascii=False),
                elapsed,
                now(),
            ),
        )
        return {"status": status, "anomalyRows": anomaly_rows}

    def list_group_runs(self, group_id: int | None = None, limit: int = 50) -> list[dict[str, Any]]:
        if group_id is not None:
            rows = self.db.all(
                "SELECT * FROM monitor_group_runs WHERE group_id = ? ORDER BY id DESC LIMIT ?",
                (group_id, min(limit, 200)),
            )
        else:
            rows = self.db.all("SELECT * FROM monitor_group_runs ORDER BY id DESC LIMIT ?", (min(limit, 200),))
        return [self._group_run_row(r) for r in rows]

    def get_group_run(self, run_id: int) -> dict[str, Any]:
        r = self.db.one("SELECT * FROM monitor_group_runs WHERE id = ?", (run_id,))
        if not r:
            raise MonitorError("GROUP_RUN_NOT_FOUND", "监控组执行记录不存在", 404)
        results = self.db.all(
            "SELECT id, run_id, group_id, group_table_id, check_id, check_name, module, field_name, table_id, "
            "dataset_id, dataset_name, engine_used, status, total_rows, anomaly_rows, anomaly_rate, summary_json, "
            "detail_truncated, error, elapsed_ms, executed_at FROM monitor_group_check_results "
            "WHERE run_id = ? ORDER BY id ASC",
            (run_id,),
        )
        settings = self.get_settings()
        cfg_map = self._group_check_config_map([x["check_id"] for x in results])
        desc_map = self._table_description_map([x["table_id"] for x in results])
        evaluated_results = []
        for x in results:
            ccfg = cfg_map.get(x["check_id"])
            ak = resolve_anomaly_kind(x["module"], ccfg)
            eff_th = resolve_effective_thresholds(x["module"], ccfg, settings)
            base = {
                "id": x["id"],
                "runId": x["run_id"],
                "groupId": x["group_id"],
                "groupTableId": x["group_table_id"],
                "checkId": x["check_id"],
                "checkName": x["check_name"],
                "module": x["module"],
                "moduleLabel": MODULE_LABELS.get(x["module"], x["module"]),
                "fieldName": x["field_name"] or "",
                "tableId": x["table_id"],
                "datasetId": x["dataset_id"],
                "datasetName": x["dataset_name"],
                "tableDescription": desc_map.get(x["table_id"], ""),
                "engineUsed": x["engine_used"],
                "status": x["status"],
                "totalRows": x["total_rows"],
                "anomalyRows": x["anomaly_rows"],
                "anomalyRate": x["anomaly_rate"],
                "summary": json.loads(x["summary_json"]),
                "detailTruncated": bool(x["detail_truncated"]),
                "error": x["error"],
                "elapsedMs": x["elapsed_ms"],
                "executedAt": x["executed_at"],
            }
            evaluated_results.append(self._apply_result_evaluation(x["module"], base, eff_th, anomaly_kind=ak))
        run_dict = self._group_run_row(r)
        if evaluated_results and r["status"] != "running":
            run_dict["passedChecks"] = sum(1 for item in evaluated_results if item["status"] == "passed")
            run_dict["failedChecks"] = sum(1 for item in evaluated_results if item["status"] == "anomaly")
            run_dict["errorChecks"] = sum(1 for item in evaluated_results if item["status"] == "error")
            run_dict["observedChecks"] = sum(1 for item in evaluated_results if item["status"] == "observed")
            run_dict["totalAnomalies"] = sum(
                int(item.get("anomalyRows") or 0) for item in evaluated_results if item["status"] == "anomaly"
            )
        return {
            **run_dict,
            "results": evaluated_results,
        }

    def get_group_result(self, result_id: int) -> dict[str, Any]:
        x = self.db.one("SELECT * FROM monitor_group_check_results WHERE id = ?", (result_id,))
        if not x:
            raise MonitorError("GROUP_RESULT_NOT_FOUND", "监控组校验结果不存在", 404)
        settings = self.get_settings()
        cfg_map = self._group_check_config_map([x["check_id"]])
        desc_map = self._table_description_map([x["table_id"]])
        ccfg = cfg_map.get(x["check_id"])
        ak = resolve_anomaly_kind(x["module"], ccfg)
        eff_th = resolve_effective_thresholds(x["module"], ccfg, settings)
        base = {
            "id": x["id"],
            "runId": x["run_id"],
            "groupId": x["group_id"],
            "groupTableId": x["group_table_id"],
            "checkId": x["check_id"],
            "checkName": x["check_name"],
            "ruleId": x["check_id"],
            "ruleName": x["check_name"],
            "module": x["module"],
            "moduleLabel": MODULE_LABELS.get(x["module"], x["module"]),
            "fieldName": x["field_name"] or "",
            "tableId": x["table_id"],
            "datasetId": x["dataset_id"],
            "datasetName": x["dataset_name"],
            "tableDescription": desc_map.get(x["table_id"], ""),
            "engineUsed": x["engine_used"],
            "status": x["status"],
            "totalRows": x["total_rows"],
            "anomalyRows": x["anomaly_rows"],
            "anomalyRate": x["anomaly_rate"],
            "summary": json.loads(x["summary_json"]),
            "detailColumns": json.loads(x["detail_columns_json"]),
            "detailRows": json.loads(x["detail_rows_json"]),
            "detailTruncated": bool(x["detail_truncated"]),
            "summarySql": x["summary_sql"],
            "detailSql": x["detail_sql"],
            "snapshotInfo": json.loads(x["snapshot_info_json"]),
            "error": x["error"],
            "elapsedMs": x["elapsed_ms"],
            "executedAt": x["executed_at"],
        }
        return self._apply_result_evaluation(x["module"], base, eff_th, anomaly_kind=ak)

    def group_check_history(self, check_id: int, limit: int = 30) -> list[dict[str, Any]]:
        rows = self.db.all(
            "SELECT id, run_id, module, engine_used, status, total_rows, anomaly_rows, anomaly_rate, "
            "summary_json, elapsed_ms, error, executed_at FROM monitor_group_check_results "
            "WHERE check_id = ? ORDER BY id DESC LIMIT ?",
            (check_id, min(limit, 100)),
        )
        settings = self.get_settings()
        cfg = self._group_check_config_map([check_id]).get(check_id)
        out = []
        for r in rows:
            ak = resolve_anomaly_kind(r["module"], cfg)
            eff_th = resolve_effective_thresholds(r["module"], cfg, settings)
            try:
                s_obj = json.loads(r["summary_json"] or "{}")
            except ValueError:
                s_obj = {}
            base = {
                "id": r["id"],
                "runId": r["run_id"],
                "engineUsed": r["engine_used"],
                "status": r["status"],
                "totalRows": r["total_rows"],
                "anomalyRows": r["anomaly_rows"],
                "anomalyRate": r["anomaly_rate"],
                "emptyFailed": bool(isinstance(s_obj, dict) and s_obj.get("emptyFailed")),
                "elapsedMs": r["elapsed_ms"],
                "error": r["error"],
                "executedAt": r["executed_at"],
            }
            out.append(self._apply_result_evaluation(r["module"], base, eff_th, anomaly_kind=ak))
        return out

    def export_group_result_csv(self, result_id: int) -> tuple[str, str]:
        res = self.get_group_result(result_id)
        cols = res["detailColumns"]
        rows = res["detailRows"]
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow([c["label"] for c in cols])
        keys = [c["key"] for c in cols]
        for row in rows:
            writer.writerow(["" if row.get(k) is None else str(row.get(k)) for k in keys])
        safe = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', "_", f"{res['checkName']}_{res['id']}")[:120]
        return "\ufeff" + buf.getvalue(), f"{safe}.csv"
