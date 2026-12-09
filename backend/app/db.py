import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS datasets (
    ds_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    display_type TEXT,
    description TEXT,
    row_count INTEGER,
    col_count INTEGER,
    utime TEXT,
    synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_datasets_name ON datasets(name);
CREATE TABLE IF NOT EXISTS etl_flows (
    flow_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    status TEXT,
    outputs_json TEXT NOT NULL DEFAULT '[]',
    synced_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS etl_inputs (
    ds_id TEXT NOT NULL,
    flow_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_etl_inputs_ds ON etl_inputs(ds_id);
CREATE TABLE IF NOT EXISTS dataset_columns (
    ds_id TEXT PRIMARY KEY,
    utime TEXT,
    columns_json TEXT NOT NULL,
    fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS query_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sql TEXT NOT NULL,
    ds_ids TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    row_count INTEGER,
    truncated INTEGER,
    elapsed_ms INTEGER,
    error TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS saved_queries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    sql TEXT NOT NULL,
    bindings_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    folder_id INTEGER
);
CREATE TABLE IF NOT EXISTS sql_folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS exports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ds_id TEXT NOT NULL,
    name TEXT NOT NULL,
    task_id TEXT,
    status TEXT NOT NULL,
    file_path TEXT,
    error TEXT,
    created_at TEXT NOT NULL
);
-- Reverse field index built from every ETL's lineage. Value rows map an input column to an output column;
-- condition rows (out_col NULL) record a column that filters, joins, groups or dedupes the output.
CREATE TABLE IF NOT EXISTS field_lineage (
    flow_id TEXT NOT NULL,
    in_ds TEXT NOT NULL,
    in_col TEXT NOT NULL,
    out_ds TEXT NOT NULL,
    out_col TEXT,
    kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_field_lineage_in ON field_lineage(in_ds, in_col COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_field_lineage_flow ON field_lineage(flow_id);
-- Output dataset names as ETLs record them, for datasets the catalog cannot see.
CREATE TABLE IF NOT EXISTS field_index_names (
    ds_id TEXT PRIMARY KEY,
    name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS field_index_flows (
    flow_id TEXT PRIMARY KEY,
    version INTEGER,
    status TEXT NOT NULL,
    error TEXT,
    built_at TEXT NOT NULL
);
-- 模型管理: 主题域 / 业务模块 / 数仓层级 (kind domain / module / layer; a module's parent is its domain).
CREATE TABLE IF NOT EXISTS model_categories (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    parent_id TEXT,
    sort INTEGER NOT NULL
);
-- One model is one table: a Guandata dataset (origin 'dataset') or a new structure built from upstreams.
CREATE TABLE IF NOT EXISTS data_models (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    table_name TEXT NOT NULL,
    origin TEXT NOT NULL,
    dataset_id TEXT,
    domain_id TEXT NOT NULL,
    module_id TEXT NOT NULL,
    layer_id TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    business_key_json TEXT NOT NULL DEFAULT '[]',
    upstreams_json TEXT NOT NULL DEFAULT '[]',
    description TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_data_models_table ON data_models(table_name COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS idx_data_models_dataset ON data_models(dataset_id) WHERE dataset_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS favorites (
    kind TEXT NOT NULL CHECK(kind IN ('dataset', 'sql', 'model')),
    resource_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(kind, resource_id)
);
-- Dataset catalog rows are replaced on sync, so only locally owned resources cascade.
CREATE TRIGGER IF NOT EXISTS saved_query_favorite_deleted AFTER DELETE ON saved_queries
BEGIN
    DELETE FROM favorites WHERE kind = 'sql' AND resource_id = CAST(OLD.id AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS model_favorite_deleted AFTER DELETE ON data_models
BEGIN
    DELETE FROM favorites WHERE kind = 'model' AND resource_id = OLD.id;
END;
-- SQL files generated from Guandata ETLs; sql_hash is the generated text, so a hand-edited file is left alone.
CREATE TABLE IF NOT EXISTS etl_sql_files (
    flow_id TEXT PRIMARY KEY,
    saved_id INTEGER,
    version INTEGER,
    sql_hash TEXT,
    status TEXT NOT NULL,
    notes_json TEXT NOT NULL DEFAULT '[]',
    converted_at TEXT NOT NULL
);
-- 文档: Markdown docs in folders at most three levels deep (enforced by DocService).
CREATE TABLE IF NOT EXISTS doc_folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder_id INTEGER,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    source_url TEXT,  -- set for a Feishu doc, which is read-only here and refreshed from this link
    synced_at TEXT
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
);
-- 数据监控: F2 被监控表集中配置（复用于全部监控模块）
CREATE TABLE IF NOT EXISTS monitor_tables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dataset_id TEXT NOT NULL UNIQUE,
    dataset_name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    display_type TEXT,
    primary_keys_json TEXT NOT NULL DEFAULT '[]',
    ignore_blank_rows INTEGER NOT NULL DEFAULT 1,
    filter_sql TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    columns_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- 数据监控: 标准主键来源集中配置（支持一表多配与自定义 SQL，落库前强制数据级校验）
CREATE TABLE IF NOT EXISTS monitor_standard_pks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    source_mode TEXT NOT NULL DEFAULT 'table',
    custom_sql TEXT NOT NULL DEFAULT '',
    source_datasets_json TEXT NOT NULL DEFAULT '[]',
    strict_unique INTEGER NOT NULL DEFAULT 0,
    dataset_id TEXT NOT NULL,
    dataset_name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    display_type TEXT,
    primary_keys_json TEXT NOT NULL DEFAULT '[]',
    ignore_blank_rows INTEGER NOT NULL DEFAULT 0,
    filter_sql TEXT NOT NULL DEFAULT '',
    engine_override TEXT,
    description TEXT NOT NULL DEFAULT '',
    columns_json TEXT NOT NULL DEFAULT '[]',
    last_validation_status TEXT NOT NULL DEFAULT 'pending',
    last_validation_json TEXT NOT NULL DEFAULT '{}',
    last_validated_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monitor_standard_pks_ds ON monitor_standard_pks(dataset_id);
-- 数据监控: F4 特殊字符表（后端启动时预置常见字符，前端可增删改启停）
CREATE TABLE IF NOT EXISTS monitor_special_chars (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    char_value TEXT NOT NULL,
    is_regex INTEGER NOT NULL DEFAULT 0,
    display_token TEXT NOT NULL,
    match_mode TEXT NOT NULL DEFAULT 'any',
    used_for_null_clean INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    is_builtin INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 100,
    updated_at TEXT NOT NULL
);
-- 数据监控: 七大监控模块规则配置
CREATE TABLE IF NOT EXISTS monitor_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    module TEXT NOT NULL CHECK(module IN (
        'primary_key', 'invalid_code', 'content_logic', 'format_spec', 'multi_source_diff', 'missing_value', 'custom_sql'
    )),
    name TEXT NOT NULL,
    table_id INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    engine_override TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monitor_rules_module ON monitor_rules(module);
CREATE INDEX IF NOT EXISTS idx_monitor_rules_table ON monitor_rules(table_id);
-- 数据监控: 定时调度计划（仅服务开启期间运行）
CREATE TABLE IF NOT EXISTS monitor_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    trigger_type TEXT NOT NULL CHECK(trigger_type IN ('daily_times', 'interval')),
    daily_times_json TEXT NOT NULL DEFAULT '[]',
    interval_minutes INTEGER,
    scope_type TEXT NOT NULL CHECK(scope_type IN ('all', 'modules', 'tables', 'rules', 'groups')),
    scope_ids_json TEXT NOT NULL DEFAULT '[]',
    force_refresh INTEGER NOT NULL DEFAULT 0,
    last_run_at TEXT,
    next_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- 数据监控: 批次执行记录
CREATE TABLE IF NOT EXISTS monitor_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trigger_type TEXT NOT NULL,
    schedule_id INTEGER,
    scope_label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    total_rules INTEGER NOT NULL DEFAULT 0,
    done_rules INTEGER NOT NULL DEFAULT 0,
    passed_rules INTEGER NOT NULL DEFAULT 0,
    failed_rules INTEGER NOT NULL DEFAULT 0,
    error_rules INTEGER NOT NULL DEFAULT 0,
    total_anomalies INTEGER NOT NULL DEFAULT 0,
    current_step TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    finished_at TEXT,
    elapsed_ms INTEGER
);
-- 数据监控: 单规则执行结果（BI 汇总、明细样本、生成 SQL）
CREATE TABLE IF NOT EXISTS monitor_rule_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL,
    rule_id INTEGER NOT NULL,
    rule_name TEXT NOT NULL,
    module TEXT NOT NULL,
    table_id INTEGER NOT NULL,
    dataset_id TEXT NOT NULL,
    dataset_name TEXT NOT NULL,
    engine_used TEXT NOT NULL,
    status TEXT NOT NULL,
    total_rows INTEGER NOT NULL DEFAULT 0,
    anomaly_rows INTEGER NOT NULL DEFAULT 0,
    anomaly_rate REAL NOT NULL DEFAULT 0,
    summary_json TEXT NOT NULL DEFAULT '{}',
    detail_columns_json TEXT NOT NULL DEFAULT '[]',
    detail_rows_json TEXT NOT NULL DEFAULT '[]',
    detail_truncated INTEGER NOT NULL DEFAULT 0,
    summary_sql TEXT NOT NULL DEFAULT '',
    detail_sql TEXT NOT NULL DEFAULT '',
    snapshot_info_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    executed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monitor_results_run ON monitor_rule_results(run_id);
CREATE INDEX IF NOT EXISTS idx_monitor_results_rule ON monitor_rule_results(rule_id, id DESC);
-- 数据监控: 本机 spark-local monitor_db 快照元数据
CREATE TABLE IF NOT EXISTS monitor_snapshots (
    dataset_id TEXT PRIMARY KEY,
    dataset_name TEXT NOT NULL,
    spark_table TEXT NOT NULL UNIQUE,
    source_utime TEXT,
    source_version TEXT,
    columns_hash TEXT,
    row_count INTEGER NOT NULL DEFAULT 0,
    parquet_dir TEXT NOT NULL,
    synced_at TEXT NOT NULL
);
-- 数据监控: 监控组（独立于五大独立模块与监控总览）
CREATE TABLE IF NOT EXISTS monitor_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    engine_override TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS monitor_group_tables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    table_id INTEGER NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    engine_override TEXT,
    filter_sql TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(group_id, table_id)
);
CREATE INDEX IF NOT EXISTS idx_monitor_group_tables_group ON monitor_group_tables(group_id, sort_order, id);
CREATE TABLE IF NOT EXISTS monitor_group_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    group_table_id INTEGER NOT NULL,
    table_id INTEGER NOT NULL,
    module TEXT NOT NULL CHECK(module IN (
        'primary_key', 'invalid_code', 'content_logic', 'format_spec', 'multi_source_diff', 'missing_value', 'custom_sql'
    )),
    field_name TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    engine_override TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monitor_group_checks_group ON monitor_group_checks(group_id);
CREATE INDEX IF NOT EXISTS idx_monitor_group_checks_gt ON monitor_group_checks(group_table_id);
CREATE TABLE IF NOT EXISTS monitor_group_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    group_name TEXT NOT NULL DEFAULT '',
    trigger_type TEXT NOT NULL,
    schedule_id INTEGER,
    scope_label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    total_checks INTEGER NOT NULL DEFAULT 0,
    done_checks INTEGER NOT NULL DEFAULT 0,
    passed_checks INTEGER NOT NULL DEFAULT 0,
    failed_checks INTEGER NOT NULL DEFAULT 0,
    error_checks INTEGER NOT NULL DEFAULT 0,
    total_anomalies INTEGER NOT NULL DEFAULT 0,
    current_step TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    finished_at TEXT,
    elapsed_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_monitor_group_runs_group ON monitor_group_runs(group_id, id DESC);
CREATE TABLE IF NOT EXISTS monitor_group_check_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL,
    group_id INTEGER NOT NULL,
    group_table_id INTEGER NOT NULL,
    check_id INTEGER NOT NULL,
    check_name TEXT NOT NULL,
    module TEXT NOT NULL,
    field_name TEXT NOT NULL DEFAULT '',
    table_id INTEGER NOT NULL,
    dataset_id TEXT NOT NULL,
    dataset_name TEXT NOT NULL,
    engine_used TEXT NOT NULL,
    status TEXT NOT NULL,
    total_rows INTEGER NOT NULL DEFAULT 0,
    anomaly_rows INTEGER NOT NULL DEFAULT 0,
    anomaly_rate REAL NOT NULL DEFAULT 0,
    summary_json TEXT NOT NULL DEFAULT '{}',
    detail_columns_json TEXT NOT NULL DEFAULT '[]',
    detail_rows_json TEXT NOT NULL DEFAULT '[]',
    detail_truncated INTEGER NOT NULL DEFAULT 0,
    summary_sql TEXT NOT NULL DEFAULT '',
    detail_sql TEXT NOT NULL DEFAULT '',
    snapshot_info_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    executed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monitor_group_results_run ON monitor_group_check_results(run_id);
CREATE INDEX IF NOT EXISTS idx_monitor_group_results_check ON monitor_group_check_results(check_id, id DESC);
CREATE TABLE IF NOT EXISTS ai_call_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scene TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'deepseek',
    model TEXT NOT NULL,
    thinking INTEGER NOT NULL DEFAULT 0,
    reasoning_effort TEXT,
    status TEXT NOT NULL,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
    cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    pricing_tier TEXT NOT NULL DEFAULT 'off_peak',
    cost_cny REAL NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_call_logs_created ON ai_call_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_call_logs_scene ON ai_call_logs(scene, id DESC);
-- 数据监控: 监控组 AI 生成看板（草稿与已保存看板、版本历史、多轮对话）
CREATE TABLE IF NOT EXISTS monitor_group_ai_dashboards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'saved')),
    draft_html TEXT NOT NULL DEFAULT '',
    draft_css TEXT NOT NULL DEFAULT '',
    draft_js TEXT NOT NULL DEFAULT '',
    draft_dirty INTEGER NOT NULL DEFAULT 0,
    current_version_id INTEGER,
    latest_version_no INTEGER NOT NULL DEFAULT 0,
    last_model TEXT NOT NULL DEFAULT 'deepseek-flash',
    last_reasoning_effort TEXT NOT NULL DEFAULT 'high',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mg_ai_dash_group ON monitor_group_ai_dashboards(group_id, updated_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS monitor_group_ai_dashboard_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dashboard_id INTEGER NOT NULL,
    version_no INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    html_code TEXT NOT NULL DEFAULT '',
    css_code TEXT NOT NULL DEFAULT '',
    js_code TEXT NOT NULL DEFAULT '',
    source_message_id INTEGER,
    model TEXT,
    reasoning_effort TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(dashboard_id, version_no)
);
CREATE INDEX IF NOT EXISTS idx_mg_ai_ver_dash ON monitor_group_ai_dashboard_versions(dashboard_id, version_no DESC);
CREATE TABLE IF NOT EXISTS monitor_group_ai_dashboard_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dashboard_id INTEGER NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL DEFAULT '',
    reasoning_content TEXT,
    model TEXT,
    reasoning_effort TEXT,
    html_code TEXT,
    css_code TEXT,
    js_code TEXT,
    elapsed_ms INTEGER,
    usage_json TEXT NOT NULL DEFAULT '{}',
    pricing_json TEXT NOT NULL DEFAULT '{}',
    ai_log_id INTEGER,
    status TEXT NOT NULL DEFAULT 'ok',
    error TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mg_ai_msg_dash ON monitor_group_ai_dashboard_messages(dashboard_id, id ASC);
-- 常用表管理: 配置需定期同步至本机 spark-local 的观远数据集，供数据开发与数据监控免观远接口直读
CREATE TABLE IF NOT EXISTS common_tables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dataset_id TEXT NOT NULL UNIQUE,
    dataset_name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    display_type TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    trigger_type TEXT NOT NULL DEFAULT 'daily_times' CHECK(trigger_type IN ('daily_times', 'interval')),
    daily_times_json TEXT NOT NULL DEFAULT '["08:00"]',
    interval_minutes INTEGER,
    last_sync_status TEXT NOT NULL DEFAULT 'pending',
    last_sync_action TEXT,
    last_sync_error TEXT,
    last_sync_at TEXT,
    last_sync_duration_ms INTEGER,
    next_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_common_tables_enabled ON common_tables(enabled, next_run_at);
CREATE TABLE IF NOT EXISTS common_table_sync_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    common_table_id INTEGER NOT NULL,
    dataset_id TEXT NOT NULL,
    dataset_name TEXT NOT NULL,
    trigger_type TEXT NOT NULL,
    force_refresh INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    action TEXT,
    row_count INTEGER,
    source_utime TEXT,
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    elapsed_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_common_table_logs_table ON common_table_sync_logs(common_table_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_common_table_logs_status ON common_table_sync_logs(status, id DESC);
-- 性能分析: 预同步的观远 ETL 完整结构与摘要缓存
CREATE TABLE IF NOT EXISTS perf_etl_catalog (
    flow_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    version INTEGER,
    utime TEXT,
    status TEXT,
    trigger_type TEXT,
    cron_json TEXT NOT NULL DEFAULT 'null',
    last_exec_json TEXT NOT NULL DEFAULT 'null',
    node_count INTEGER NOT NULL DEFAULT 0,
    sql_node_count INTEGER NOT NULL DEFAULT 0,
    join_node_count INTEGER NOT NULL DEFAULT 0,
    agg_node_count INTEGER NOT NULL DEFAULT 0,
    branch_node_count INTEGER NOT NULL DEFAULT 0,
    input_ids_json TEXT NOT NULL DEFAULT '[]',
    outputs_json TEXT NOT NULL DEFAULT '[]',
    etl_json TEXT NOT NULL DEFAULT '{}',
    summary_json TEXT NOT NULL DEFAULT '{}',
    sync_status TEXT NOT NULL DEFAULT 'ok',
    sync_error TEXT,
    synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perf_etl_dir ON perf_etl_catalog(dir_path, name);
-- 性能分析: 隔离样本库 perf_sample_db 的抽样快照元数据
CREATE TABLE IF NOT EXISTS perf_sample_snapshots (
    dataset_id TEXT PRIMARY KEY,
    dataset_name TEXT NOT NULL,
    spark_table TEXT NOT NULL UNIQUE,
    source_utime TEXT,
    sample_limit INTEGER NOT NULL DEFAULT 5000,
    filter_sql TEXT NOT NULL DEFAULT '',
    row_count INTEGER NOT NULL DEFAULT 0,
    parquet_dir TEXT NOT NULL,
    synced_at TEXT NOT NULL
);
-- 性能分析: 每次 EXPLAIN / 实跑剖析的持久化报告（含 Spark 执行计划与 Spark UI 指标）
CREATE TABLE IF NOT EXISTS perf_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    flow_id TEXT NOT NULL,
    flow_name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    etl_version INTEGER,
    mode TEXT NOT NULL CHECK(mode IN ('explain', 'profile')),
    status TEXT NOT NULL,
    current_step TEXT NOT NULL DEFAULT '',
    progress_done INTEGER NOT NULL DEFAULT 0,
    progress_total INTEGER NOT NULL DEFAULT 0,
    headline TEXT NOT NULL DEFAULT '',
    risk_score INTEGER NOT NULL DEFAULT 100,
    risk_counts_json TEXT NOT NULL DEFAULT '{}',
    total_local_ms INTEGER NOT NULL DEFAULT 0,
    online_stats_json TEXT NOT NULL DEFAULT '{}',
    input_sources_json TEXT NOT NULL DEFAULT '[]',
    steps_json TEXT NOT NULL DEFAULT '[]',
    chain_plan_json TEXT NOT NULL DEFAULT '{}',
    diagnostics_json TEXT NOT NULL DEFAULT '[]',
    spark_ui_json TEXT NOT NULL DEFAULT '{}',
    sub_scores_json TEXT NOT NULL DEFAULT '{}',
    probe_plan_json TEXT NOT NULL DEFAULT '[]',
    probe_results_json TEXT NOT NULL DEFAULT '[]',
    diff_json TEXT NOT NULL DEFAULT 'null',
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    elapsed_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_perf_runs_flow ON perf_runs(flow_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_perf_runs_status ON perf_runs(status, id DESC);
-- 性能分析: 观远线上运维历史与慢 ETL 巡检榜缓存
CREATE TABLE IF NOT EXISTS perf_online_cache (
    scope_key TEXT PRIMARY KEY,
    days INTEGER NOT NULL DEFAULT 7,
    payload_json TEXT NOT NULL DEFAULT '{}',
    fetched_at TEXT NOT NULL
);
-- 性能分析: P1 观远线上只读轻探针缓存（按表+探针类型+键+过滤+utime复用）
CREATE TABLE IF NOT EXISTS perf_probe_cache (
    cache_key TEXT PRIMARY KEY,
    dataset_id TEXT NOT NULL,
    probe_kind TEXT NOT NULL,
    source_utime TEXT NOT NULL DEFAULT '',
    sql TEXT NOT NULL DEFAULT '',
    result_json TEXT NOT NULL DEFAULT '{}',
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    probed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perf_probe_ds ON perf_probe_cache(dataset_id, probed_at DESC);
-- 性能分析: 目录批量静态快评结果（纯本地 AST + 真实规模传播）
CREATE TABLE IF NOT EXISTS perf_quick_scores (
    flow_id TEXT PRIMARY KEY,
    flow_name TEXT NOT NULL,
    dir_path TEXT NOT NULL DEFAULT '',
    etl_version INTEGER,
    risk_score INTEGER NOT NULL DEFAULT 100,
    sub_scores_json TEXT NOT NULL DEFAULT '{}',
    risk_counts_json TEXT NOT NULL DEFAULT '{}',
    headline TEXT NOT NULL DEFAULT '',
    top_issue TEXT NOT NULL DEFAULT '',
    top_step_name TEXT NOT NULL DEFAULT '',
    max_input_rows INTEGER NOT NULL DEFAULT 0,
    diagnostics_json TEXT NOT NULL DEFAULT '[]',
    evaluated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perf_quick_dir ON perf_quick_scores(dir_path, risk_score ASC);
CREATE INDEX IF NOT EXISTS idx_perf_quick_score ON perf_quick_scores(risk_score ASC);
-- 性能分析: 观远失败/取消任务过程报错明细与 Job-Engine 报错指纹永久缓存（按 task_id）
CREATE TABLE IF NOT EXISTS perf_task_error_cache (
    task_id TEXT PRIMARY KEY,
    flow_id TEXT NOT NULL DEFAULT '',
    task_status TEXT NOT NULL DEFAULT '',
    raw_message TEXT NOT NULL DEFAULT '',
    fingerprint_json TEXT NOT NULL DEFAULT '{}',
    fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perf_task_err_flow ON perf_task_error_cache(flow_id, fetched_at DESC);
-- 性能分析: ETL 输出表下游消费核验缓存（resource-atlas 看板/卡片数，24h TTL）
CREATE TABLE IF NOT EXISTS perf_downstream_cache (
    flow_id TEXT PRIMARY KEY,
    output_ds_ids_json TEXT NOT NULL DEFAULT '[]',
    downstream_etls INTEGER NOT NULL DEFAULT 0,
    downstream_datasets INTEGER NOT NULL DEFAULT 0,
    downstream_pages INTEGER NOT NULL DEFAULT 0,
    downstream_cards INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'atlas',
    fetched_at TEXT NOT NULL
);
-- 性能分析: 观远 ETL 任务责任人映射缓存（来自 global-search / ETL 详情）
CREATE TABLE IF NOT EXISTS perf_etl_owners (
    flow_id TEXT PRIMARY KEY,
    guan_uid TEXT NOT NULL DEFAULT '',
    guan_name TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'global_search',
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perf_etl_owners_uid ON perf_etl_owners(guan_uid);
CREATE INDEX IF NOT EXISTS idx_perf_etl_owners_name ON perf_etl_owners(guan_name);
-- 性能分析: 唯一责任人钉钉部门解析缓存与手工校准表（24h TTL，手工覆写跨同步保留）
CREATE TABLE IF NOT EXISTS perf_owner_directory (
    owner_key TEXT PRIMARY KEY,
    guan_uid TEXT NOT NULL DEFAULT '',
    guan_name TEXT NOT NULL DEFAULT '',
    normalized_name TEXT NOT NULL DEFAULT '',
    match_status TEXT NOT NULL DEFAULT 'pending',
    ding_user_id TEXT,
    ding_name TEXT,
    title TEXT NOT NULL DEFAULT '',
    supervisor_name TEXT NOT NULL DEFAULT '',
    depts_json TEXT NOT NULL DEFAULT '[]',
    candidates_json TEXT NOT NULL DEFAULT '[]',
    manual_override INTEGER NOT NULL DEFAULT 0,
    manual_display_name TEXT,
    manual_dept_path TEXT,
    manual_title TEXT,
    manual_note TEXT NOT NULL DEFAULT '',
    synced_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perf_owner_dir_name ON perf_owner_directory(guan_name);
-- 性能分析: 观远数据回写任务目录全量缓存（24h TTL，防僵尸误判）
CREATE TABLE IF NOT EXISTS perf_writeback_tasks (
    drb_id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    ds_id TEXT NOT NULL DEFAULT '',
    writeback_type TEXT NOT NULL DEFAULT '',
    raw_type TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    dir_path TEXT NOT NULL DEFAULT '',
    owner_uid TEXT NOT NULL DEFAULT '',
    utime TEXT,
    synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perf_wb_ds ON perf_writeback_tasks(ds_id);
-- 性能分析: 单 ETL 观远审计修改记录按需缓存（1h TTL + 随 ETL utime 失效）
CREATE TABLE IF NOT EXISTS perf_etl_audit_cache (
    flow_id TEXT PRIMARY KEY,
    etl_utime TEXT NOT NULL DEFAULT '',
    retention_days INTEGER NOT NULL DEFAULT 60,
    total_count INTEGER NOT NULL DEFAULT 0,
    latest_json TEXT NOT NULL DEFAULT 'null',
    records_json TEXT NOT NULL DEFAULT '[]',
    fetched_at TEXT NOT NULL
);
"""


def now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


class Database:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.conn() as c:
            c.executescript(SCHEMA)
            # Databases created before SQL folders existed lack saved_queries.folder_id.
            if "folder_id" not in {r["name"] for r in c.execute("PRAGMA table_info(saved_queries)")}:
                c.execute("ALTER TABLE saved_queries ADD COLUMN folder_id INTEGER")
            # Databases created before Feishu import lack the docs source columns.
            doc_cols = {r["name"] for r in c.execute("PRAGMA table_info(docs)")}
            for col in ("source_url", "synced_at"):
                if col not in doc_cols:
                    c.execute(f"ALTER TABLE docs ADD COLUMN {col} TEXT")
            # Databases created before custom SQL standard PKs lack source_mode / custom_sql / source_datasets_json / strict_unique.
            std_pk_cols = {r["name"] for r in c.execute("PRAGMA table_info(monitor_standard_pks)")}
            for col, ddl in (
                ("source_mode", "TEXT NOT NULL DEFAULT 'table'"),
                ("custom_sql", "TEXT NOT NULL DEFAULT ''"),
                ("source_datasets_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("strict_unique", "INTEGER NOT NULL DEFAULT 0"),
            ):
                if col not in std_pk_cols:
                    c.execute(f"ALTER TABLE monitor_standard_pks ADD COLUMN {col} {ddl}")
            # Upgrade monitor_schedules CHECK constraint to allow scope_type='groups'.
            sched_meta = c.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'monitor_schedules'"
            ).fetchone()
            if sched_meta and "'groups'" not in (sched_meta["sql"] or ""):
                c.execute(
                    """
                    CREATE TABLE monitor_schedules_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        name TEXT NOT NULL,
                        enabled INTEGER NOT NULL DEFAULT 1,
                        trigger_type TEXT NOT NULL CHECK(trigger_type IN ('daily_times', 'interval')),
                        daily_times_json TEXT NOT NULL DEFAULT '[]',
                        interval_minutes INTEGER,
                        scope_type TEXT NOT NULL CHECK(scope_type IN ('all', 'modules', 'tables', 'rules', 'groups')),
                        scope_ids_json TEXT NOT NULL DEFAULT '[]',
                        force_refresh INTEGER NOT NULL DEFAULT 0,
                        last_run_at TEXT,
                        next_run_at TEXT,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )
                    """
                )
                c.execute(
                    "INSERT INTO monitor_schedules_new("
                    "id, name, enabled, trigger_type, daily_times_json, interval_minutes, "
                    "scope_type, scope_ids_json, force_refresh, last_run_at, next_run_at, created_at, updated_at"
                    ") SELECT "
                    "id, name, enabled, trigger_type, daily_times_json, interval_minutes, "
                    "scope_type, scope_ids_json, force_refresh, last_run_at, next_run_at, created_at, updated_at "
                    "FROM monitor_schedules"
                )
                c.execute("DROP TABLE monitor_schedules")
                c.execute("ALTER TABLE monitor_schedules_new RENAME TO monitor_schedules")
            # Databases created before multi-level reasoning_effort lack ai_call_logs.reasoning_effort.
            ai_log_cols = {r["name"] for r in c.execute("PRAGMA table_info(ai_call_logs)")}
            if "reasoning_effort" not in ai_log_cols:
                c.execute("ALTER TABLE ai_call_logs ADD COLUMN reasoning_effort TEXT")
            # Databases created before common-table local Spark routing lack query_history.engine_used.
            qh_cols = {r["name"] for r in c.execute("PRAGMA table_info(query_history)")}
            if "engine_used" not in qh_cols:
                c.execute("ALTER TABLE query_history ADD COLUMN engine_used TEXT")
            # Upgrade monitor_rules & monitor_group_checks CHECK constraints to allow module='invalid_code' & 'custom_sql'.
            rules_meta = c.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'monitor_rules'"
            ).fetchone()
            rules_sql = (rules_meta["sql"] or "") if rules_meta else ""
            if rules_meta and ("'invalid_code'" not in rules_sql or "'custom_sql'" not in rules_sql):
                c.execute(
                    """
                    CREATE TABLE monitor_rules_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        module TEXT NOT NULL CHECK(module IN (
                            'primary_key', 'invalid_code', 'content_logic', 'format_spec', 'multi_source_diff', 'missing_value', 'custom_sql'
                        )),
                        name TEXT NOT NULL,
                        table_id INTEGER NOT NULL,
                        enabled INTEGER NOT NULL DEFAULT 1,
                        engine_override TEXT,
                        config_json TEXT NOT NULL DEFAULT '{}',
                        description TEXT NOT NULL DEFAULT '',
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )
                    """
                )
                c.execute(
                    "INSERT INTO monitor_rules_new("
                    "id, module, name, table_id, enabled, engine_override, config_json, description, created_at, updated_at"
                    ") SELECT "
                    "id, module, name, table_id, enabled, engine_override, config_json, description, created_at, updated_at "
                    "FROM monitor_rules"
                )
                c.execute("DROP TABLE monitor_rules")
                c.execute("ALTER TABLE monitor_rules_new RENAME TO monitor_rules")
                c.execute("CREATE INDEX IF NOT EXISTS idx_monitor_rules_module ON monitor_rules(module)")
                c.execute("CREATE INDEX IF NOT EXISTS idx_monitor_rules_table ON monitor_rules(table_id)")

            checks_meta = c.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'monitor_group_checks'"
            ).fetchone()
            checks_sql = (checks_meta["sql"] or "") if checks_meta else ""
            if checks_meta and ("'invalid_code'" not in checks_sql or "'custom_sql'" not in checks_sql):
                c.execute(
                    """
                    CREATE TABLE monitor_group_checks_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        group_id INTEGER NOT NULL,
                        group_table_id INTEGER NOT NULL,
                        table_id INTEGER NOT NULL,
                        module TEXT NOT NULL CHECK(module IN (
                            'primary_key', 'invalid_code', 'content_logic', 'format_spec', 'multi_source_diff', 'missing_value', 'custom_sql'
                        )),
                        field_name TEXT NOT NULL DEFAULT '',
                        name TEXT NOT NULL,
                        enabled INTEGER NOT NULL DEFAULT 1,
                        engine_override TEXT,
                        config_json TEXT NOT NULL DEFAULT '{}',
                        description TEXT NOT NULL DEFAULT '',
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )
                    """
                )
                c.execute(
                    "INSERT INTO monitor_group_checks_new("
                    "id, group_id, group_table_id, table_id, module, field_name, name, enabled, engine_override, "
                    "config_json, description, created_at, updated_at"
                    ") SELECT "
                    "id, group_id, group_table_id, table_id, module, field_name, name, enabled, engine_override, "
                    "config_json, description, created_at, updated_at "
                    "FROM monitor_group_checks"
                )
                c.execute("DROP TABLE monitor_group_checks")
                c.execute("ALTER TABLE monitor_group_checks_new RENAME TO monitor_group_checks")
                c.execute("CREATE INDEX IF NOT EXISTS idx_monitor_group_checks_group ON monitor_group_checks(group_id)")
                c.execute("CREATE INDEX IF NOT EXISTS idx_monitor_group_checks_gt ON monitor_group_checks(group_table_id)")
            # Databases created before per-group-table pre-filter lack monitor_group_tables.filter_sql.
            gt_cols = {r["name"] for r in c.execute("PRAGMA table_info(monitor_group_tables)")}
            if "filter_sql" not in gt_cols:
                c.execute("ALTER TABLE monitor_group_tables ADD COLUMN filter_sql TEXT NOT NULL DEFAULT ''")
            # Databases created before perf v2 lack sub_scores_json / probe_plan_json / probe_results_json / diff_json.
            pr_cols = {r["name"] for r in c.execute("PRAGMA table_info(perf_runs)")}
            for col, ddl in (
                ("sub_scores_json", "TEXT NOT NULL DEFAULT '{}'"),
                ("probe_plan_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("probe_results_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("diff_json", "TEXT NOT NULL DEFAULT 'null'"),
            ):
                if col not in pr_cols:
                    c.execute(f"ALTER TABLE perf_runs ADD COLUMN {col} {ddl}")

    @contextmanager
    def conn(self):
        c = sqlite3.connect(self.path, timeout=30.0)
        c.row_factory = sqlite3.Row
        try:
            yield c
            c.commit()
        finally:
            c.close()

    def all(self, sql: str, params=()) -> list[dict]:
        with self.conn() as c:
            return [dict(r) for r in c.execute(sql, params)]

    def one(self, sql: str, params=()) -> dict | None:
        rows = self.all(sql, params)
        return rows[0] if rows else None

    def execute(self, sql: str, params=()) -> int:
        with self.conn() as c:
            return c.execute(sql, params).lastrowid

    def get_meta(self, key: str):
        row = self.one("SELECT value FROM meta WHERE key = ?", (key,))
        return json.loads(row["value"]) if row else None

    def set_meta(self, key: str, value):
        self.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", (key, json.dumps(value)))
