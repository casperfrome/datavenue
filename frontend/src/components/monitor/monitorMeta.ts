import { CheckSquare, FileCode2, FileWarning, GitCompareArrows, KeyRound, ShieldAlert, Sparkles } from 'lucide-react'
import type { MonitorModule, MonitorRule, RatioThresholdConfig } from '../../api'
import { formatThresholdPct } from './ratioSeverity'

export const MONITOR_MODULES_ORDER: MonitorModule[] = [
  'primary_key',
  'invalid_code',
  'format_spec',
  'content_logic',
  'multi_source_diff',
  'missing_value',
  'custom_sql',
]

export const MODULE_META: Record<MonitorModule, { title: string; shortTitle: string; subtitle: string; icon: typeof KeyRound }> = {
  primary_key: {
    title: '主键重复',
    shortTitle: '主键重复',
    subtitle: '校验被监控表非空主键的唯一性（仅判重，空主键由「异常空值」监控）。',
    icon: KeyRound,
  },
  invalid_code: {
    title: '异常编码',
    shortTitle: '异常编码',
    subtitle: '关联标准编码来源，校验指定字段编码是否合法存在（支持任意字段与单/组合编码映射）。',
    icon: ShieldAlert,
  },
  format_spec: {
    title: '填写规范',
    shortTitle: '填写规范',
    subtitle: '依据特殊字符表扫描全表（或指定字段），揪出首尾异常空格、换行、零宽字符等脏字符。',
    icon: Sparkles,
  },
  content_logic: {
    title: '内容逻辑',
    shortTitle: '内容逻辑',
    subtitle: '图形化配置指定字段的合法枚举值、格式规则或正则表达式，拦截非法业务值。',
    icon: CheckSquare,
  },
  multi_source_diff: {
    title: '多源差异',
    shortTitle: '多源差异',
    subtitle: '按主键关联其他数据源表，逐字段对比重合部分值差异，可选纳入目标表未匹配行。',
    icon: GitCompareArrows,
  },
  missing_value: {
    title: '异常空值',
    shortTitle: '异常空值',
    subtitle: '清洗首尾空格与勾选特殊字符后统计各字段异常空值行数与空值率，定位含空值明细行。',
    icon: FileWarning,
  },
  custom_sql: {
    title: '自定义校验',
    shortTitle: '自定义校验',
    subtitle: '编写自定义只读 Spark SQL 与行级通过条件，覆盖跨行聚合、函数依赖与多表守恒等复杂逻辑。',
    icon: FileCode2,
  },
}

export function summarizeRuleConfig(
  rule: Pick<MonitorRule, 'module' | 'config' | 'primaryKeys' | 'standardPk'>,
): string {
  const c = rule.config
  if (rule.module === 'primary_key') {
    const clean = (c.cleanSpecialChars ?? c.trimBeforeCompare ?? true) !== false
    const pkText = rule.primaryKeys.length > 0 ? rule.primaryKeys.join(' + ') : '未配置主键'
    return `非空主键判重（${pkText}${clean ? ' · 清洗特殊字符' : ' · 原始值'}）`
  }
  if (rule.module === 'invalid_code') {
    const sp = rule.standardPk
    const rawMap = (c.fieldMapping ?? sp?.fieldMapping) as Record<string, string> | undefined
    const pairs = rawMap && typeof rawMap === 'object'
      ? Object.entries(rawMap).filter(([k, v]) => Boolean(k && v))
      : []
    const mapDesc = pairs.length > 0
      ? pairs.map(([src, dst]) => (src === dst ? src : `${src}→${dst}`)).join('、')
      : ''
    if (!sp) return mapDesc ? `字段 ${mapDesc} → 未选标准编码` : '标准编码未配置'
    const prefix = sp.sourceMode === 'sql' ? '[SQL] ' : ''
    const nullTag = c.ignoreNull === false ? ' · 含空值' : ''
    if (mapDesc) {
      return `字段 ${mapDesc} → ${prefix}${sp.name}${nullTag}`
    }
    const srcDesc = sp.datasetName ? `${sp.datasetName}.${sp.primaryKeys.join('+')}` : sp.primaryKeys.join('+')
    return `标准编码 → ${prefix}${sp.name} (${srcDesc})${nullTag}`
  }
  if (rule.module === 'content_logic') {
    const field = String(c.field || '未选字段')
    if ((c.mode || 'enum') === 'enum') {
      const vals = (c.allowedValues as string[] | undefined) ?? []
      return `字段 ${field} · 枚举 (${vals.length} 项)`
    }
    if (c.mode === 'regex') return `字段 ${field} · 正则 ${String(c.regex || '')}`
    return `字段 ${field} · 格式 (${String(c.patternType || '')})`
  }
  if (rule.module === 'format_spec') {
    const scope = String(c.fieldScope || 'all')
    const fieldDesc = scope === 'selected'
      ? `指定 ${((c.selectedFields as string[] | undefined) ?? []).length} 个字段`
      : (((c.excludedFields as string[] | undefined) ?? []).length
        ? `全表排除 ${((c.excludedFields as string[]) ?? []).length} 字段`
        : '全表所有字段')
    const codes = (c.charCodes as string[] | undefined) ?? []
    return `${fieldDesc} × ${codes.length ? `限定 ${codes.length} 类字符` : '全部启用特殊字符'}`
  }
  if (rule.module === 'multi_source_diff') {
    const maps = (c.fieldMappings as unknown[] | undefined) ?? []
    const isSus = c.anomalyKind === 'suspected'
    const th = c.severityThresholds as RatioThresholdConfig | undefined
    const thSuffix = !isSus && th && typeof th.warnRate === 'number' && typeof th.criticalRate === 'number'
      ? ` · 自定义阈值 ${formatThresholdPct(th.warnRate)}/${formatThresholdPct(th.criticalRate)}`
      : ''
    const scopeTag = c.includeUnmatched ? ' · 含未匹配' : ''
    return `对比 ${String(c.targetDatasetName || '未选目标表')} · ${maps.length} 个字段${scopeTag}${thSuffix}`
  }
  if (rule.module === 'custom_sql') {
    const cond = String(c.passCondition || '').replace(/\s+/g, ' ').trim()
    const shortCond = cond.length > 52 ? `${cond.slice(0, 52)}…` : cond
    const tags: string[] = []
    if (c.usesTablePlaceholder) tags.push('{{table}}')
    const srcs = (c.sourceDatasets as { datasetName?: string }[] | undefined) ?? []
    if (srcs.length > 1) tags.push(`${srcs.length} 表联查`)
    if (c.failOnEmpty) tags.push('空结果异常')
    const tagStr = tags.length > 0 ? ` · ${tags.join(' · ')}` : ''
    return shortCond ? `通过条件：${shortCond}${tagStr}` : `自定义 SQL${tagStr}`
  }
  const scope = String(c.fieldScope || 'all')
  const fieldDesc = scope === 'selected'
    ? `指定 ${((c.selectedFields as string[] | undefined) ?? []).length} 个字段`
    : (((c.excludedFields as string[] | undefined) ?? []).length
      ? `全表排除 ${((c.excludedFields as string[]) ?? []).length} 字段`
      : '全表所有字段')
  const isSus = c.anomalyKind === 'suspected'
  const th = c.severityThresholds as RatioThresholdConfig | undefined
  const thSuffix = !isSus && th && typeof th.warnRate === 'number' && typeof th.criticalRate === 'number'
    ? ` · 自定义阈值 ${formatThresholdPct(th.warnRate)}/${formatThresholdPct(th.criticalRate)}`
    : ''
  return `${fieldDesc}（${c.cleanWhitespace === false ? '严格判空' : '清洗特殊字符判空'}）${thSuffix}`
}
