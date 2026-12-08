/** ETL run status → [label, css modifier]. */
export const STATUS: Record<string, [string, string]> = {
  FINISHED: ['成功', 'ok'], SUCCESS: ['成功', 'ok'], FAILED: ['失败', 'bad'], RUNNING: ['运行中', 'run'],
  PROCESSING: ['运行中', 'run'],
  PENDING: ['等待中', 'run'], CANCELLED: ['已取消', 'bad'], CREATED: ['未运行', ''],
}

/** ETL node type → short label. */
export const NODE_TYPES: Record<string, string> = {
  INPUT_DATASET: '输入', OUTPUT_DATASET: '输出', SQL_SCRIPT: 'SQL', FILTER_ROWS: '筛选', CALCULATOR: '计算列',
  GROUP_BY: '分组聚合', JOIN_DATA: '关联', APPEND_ROWS: '合并', SELECT_COLUMNS: '选择列', RENAME_COLUMNS: '重命名',
  REMOVE_DUPLICATES: '去重', VALUE_MAPPER: '值替换', SINGLE_VALUE_MAPPER: '空值替换', COLLAPSE_COLUMNS: '列转行',
  UNCOLLAPSE_COLUMNS: '行转列', SOURCE_SQL: '取数 SQL', SOURCE_TABLE: '源表',
}
