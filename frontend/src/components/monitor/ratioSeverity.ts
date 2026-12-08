import type {
  MonitorAnomalyKind,
  MonitorGroupCheck,
  MonitorModule,
  RatioSeverity,
  RatioThresholdConfig,
  RatioThresholdsSettings,
} from '../../api'

export type RatioModule = 'missing_value' | 'multi_source_diff'

export const DEFAULT_RATIO_THRESHOLDS: RatioThresholdsSettings = {
  missing_value: { warnRate: 0.25, criticalRate: 0.5 },
  multi_source_diff: { warnRate: 0.25, criticalRate: 0.5 },
}

export function isRatioModule(module: MonitorModule | string | null | undefined): module is RatioModule {
  return module === 'missing_value' || module === 'multi_source_diff'
}

export function resolveAnomalyKind(
  module: MonitorModule | string | null | undefined,
  explicitKind?: MonitorAnomalyKind | string | null,
  config?: Record<string, unknown> | null,
): MonitorAnomalyKind {
  if (module === 'primary_key') return 'definite'
  const raw = explicitKind ?? (config?.anomalyKind as string | undefined)
  return raw === 'suspected' ? 'suspected' : 'definite'
}

export function classifySuspectedSeverity(count: number | null | undefined): 'ok' | 'suspected' {
  return (count ?? 0) > 0 ? 'suspected' : 'ok'
}

export function normalizeGlobalRatioThresholds(
  raw?: Partial<RatioThresholdsSettings> | null,
): RatioThresholdsSettings {
  const pick = (mod: RatioModule): RatioThresholdConfig => {
    const src = raw?.[mod]
    const def = DEFAULT_RATIO_THRESHOLDS[mod]
    if (!src || !Number.isFinite(src.warnRate) || !Number.isFinite(src.criticalRate)) {
      return { ...def }
    }
    const warn = Math.max(0, Math.min(1, src.warnRate))
    const crit = Math.max(warn, Math.min(1, src.criticalRate))
    return { warnRate: warn, criticalRate: crit }
  }
  return {
    missing_value: pick('missing_value'),
    multi_source_diff: pick('multi_source_diff'),
  }
}

export function resolveThresholds(
  module: MonitorModule | string,
  config?: Record<string, unknown> | null,
  globalThresholds?: Partial<RatioThresholdsSettings> | null,
  explicit?: (RatioThresholdConfig & { isCustom?: boolean }) | null,
  anomalyKind?: MonitorAnomalyKind | null,
): (RatioThresholdConfig & { isCustom: boolean }) | null {
  if (!isRatioModule(module)) return null
  if (resolveAnomalyKind(module, anomalyKind, config) === 'suspected') return null
  if (explicit && Number.isFinite(explicit.warnRate) && Number.isFinite(explicit.criticalRate)) {
    return {
      warnRate: explicit.warnRate,
      criticalRate: explicit.criticalRate,
      isCustom: Boolean(explicit.isCustom),
    }
  }
  const customRaw = config?.severityThresholds as Partial<RatioThresholdConfig> | null | undefined
  if (
    customRaw &&
    typeof customRaw === 'object' &&
    typeof customRaw.warnRate === 'number' &&
    typeof customRaw.criticalRate === 'number' &&
    Number.isFinite(customRaw.warnRate) &&
    Number.isFinite(customRaw.criticalRate)
  ) {
    return {
      warnRate: Math.max(0, Math.min(1, customRaw.warnRate)),
      criticalRate: Math.max(0, Math.min(1, customRaw.criticalRate)),
      isCustom: true,
    }
  }
  const norm = normalizeGlobalRatioThresholds(globalThresholds)
  return { ...norm[module], isCustom: false }
}

export function classifyRatioSeverity(
  rate: number | null | undefined,
  thresholds?: RatioThresholdConfig | null,
  numerator?: number | null,
): RatioSeverity {
  if (numerator != null && numerator <= 0) return 'ok'
  const r = rate != null && Number.isFinite(rate) ? rate : 0
  if (r <= 0) return 'ok'
  const warn = thresholds?.warnRate ?? 0.25
  const crit = thresholds?.criticalRate ?? 0.5
  if (r >= crit) return 'critical'
  if (r >= warn) return 'warn'
  return 'low'
}

export function formatRatioPct(rate: number | null | undefined): string {
  if (rate == null || Number.isNaN(rate)) return '—'
  if (rate <= 0) return '0%'
  if (rate >= 1) return '100%'
  if (rate > 0 && rate < 0.0005) return '<0.1%'
  if (rate >= 0.9995 && rate < 1) return '>99.9%'
  const fixed = (rate * 100).toFixed(1)
  return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}%`
}

export function formatRatioText(
  numerator: number,
  denominator: number,
  rate?: number | null,
): string {
  const safeNum = Number.isFinite(numerator) ? numerator : 0
  const safeDen = Number.isFinite(denominator) ? denominator : 0
  const computedRate =
    rate != null && Number.isFinite(rate)
      ? rate
      : safeDen > 0
        ? safeNum / safeDen
        : 0
  return `${safeNum.toLocaleString()}/${safeDen.toLocaleString()}（${formatRatioPct(computedRate)}）`
}

export function formatThresholdPct(rate: number): string {
  const pct = rate * 100
  const rounded = Math.round(pct * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`
}

export interface SeverityVisual {
  label: string
  shortLabel: string
  miniCls: 'ok' | 'low' | 'warn' | 'bad' | 'suspected'
  pillCls: 'sev-ok' | 'sev-low' | 'sev-warn' | 'sev-critical' | 'sev-suspected'
  kpiTone: 'ok' | 'low' | 'warn' | 'bad' | 'neutral'
  chartColor: string
  inkColor: string
}

export function severityVisual(sev: RatioSeverity): SeverityVisual {
  if (sev === 'ok') {
    return {
      label: '正常',
      shortLabel: '正常',
      miniCls: 'ok',
      pillCls: 'sev-ok',
      kpiTone: 'ok',
      chartColor: '#10b981',
      inkColor: 'var(--mon-ok)',
    }
  }
  if (sev === 'suspected') {
    return {
      label: '疑似异常',
      shortLabel: '疑似',
      miniCls: 'suspected',
      pillCls: 'sev-suspected',
      kpiTone: 'neutral',
      chartColor: '#94a3b8',
      inkColor: 'var(--mon-suspected-strong)',
    }
  }
  if (sev === 'low') {
    return {
      label: '轻微',
      shortLabel: '轻微',
      miniCls: 'low',
      pillCls: 'sev-low',
      kpiTone: 'low',
      chartColor: '#3b82f6',
      inkColor: 'var(--mon-low)',
    }
  }
  if (sev === 'warn') {
    return {
      label: '警告',
      shortLabel: '警告',
      miniCls: 'warn',
      pillCls: 'sev-warn',
      kpiTone: 'warn',
      chartColor: '#f59e0b',
      inkColor: 'var(--mon-warn)',
    }
  }
  return {
    label: '严重',
    shortLabel: '严重',
    miniCls: 'bad',
    pillCls: 'sev-critical',
    kpiTone: 'bad',
    chartColor: '#f43f5e',
    inkColor: 'var(--mon-bad)',
  }
}

export interface MultiSourceFieldStat {
  count: number
  total: number
  rate: number
  severity: RatioSeverity
  text: string
  tooltip: string
  isFallbackOverall: boolean
}

export function getMultiSourceFieldStat(
  check: MonitorGroupCheck,
  colName: string,
  globalThresholds?: Partial<RatioThresholdsSettings> | null,
): MultiSourceFieldStat | null {
  const lr = check.latestResult
  if (!lr || lr.status === 'error') return null
  const kind = resolveAnomalyKind(check.module, check.anomalyKind ?? lr.anomalyKind, check.config)
  const isSuspected = kind === 'suspected'
  const th = isSuspected
    ? null
    : resolveThresholds('multi_source_diff', check.config, globalThresholds, check.effectiveThresholds ?? lr.effectiveThresholds, kind)
  const summary = (lr.summary ?? {}) as Record<string, unknown>
  const matchedRows = Number(summary.matchedRows ?? 0)
  const unmatchedRows = Number(summary.unmatchedRows ?? 0)
  const targetDupRows = Number(summary.targetDupRows ?? 0)
  const fieldDiffs = (summary.fieldDiffs as { sourceField?: string; targetField?: string; label?: string; count: number; rate: number }[] | undefined) ?? []
  const matchedDiff = fieldDiffs.find((fd) => fd.sourceField === colName)
  const modeSuffix = isSuspected ? ' · 疑似异常（仅观察）' : ''

  // If 0 rows matched in target while check has unmatched/dup anomalies, fall back to check-level ratio so it isn't misread as green 0/0.
  if (matchedDiff && (matchedRows > 0 || lr.anomalyRows === 0)) {
    const count = Number(matchedDiff.count ?? 0)
    const rate = matchedRows > 0 ? count / matchedRows : Number(matchedDiff.rate ?? 0)
    const severity = isSuspected ? classifySuspectedSeverity(count) : classifyRatioSeverity(rate, th, count)
    const text = formatRatioText(count, matchedRows, rate)
    const extraNotes: string[] = []
    if (unmatchedRows > 0) extraNotes.push(`目标表未匹配 ${unmatchedRows.toLocaleString()} 行`)
    if (targetDupRows > 0) extraNotes.push(`目标表主键重复 ${targetDupRows.toLocaleString()} 行`)
    const tooltip = `字段值不一致：${text}（分母为双边匹配行数）${extraNotes.length ? `；${extraNotes.join('，')}` : ''}${modeSuffix}`
    return { count, total: matchedRows, rate, severity, text, tooltip, isFallbackOverall: false }
  }

  const total = Number(lr.totalRows ?? 0)
  const count = Number(lr.anomalyRows ?? 0)
  const rate = total > 0 ? count / total : Number(lr.anomalyRate ?? 0)
  const severity = isSuspected ? classifySuspectedSeverity(count) : classifyRatioSeverity(rate, th, count)
  const text = formatRatioText(count, total, rate)
  const tooltip = matchedRows === 0 && unmatchedRows > 0
    ? `双边匹配 0 行，整体异常 ${text}（目标表未匹配 ${unmatchedRows.toLocaleString()} 行）${modeSuffix}`
    : `整体不一致：${text}${modeSuffix}`
  return { count, total, rate, severity, text, tooltip, isFallbackOverall: true }
}
