import { AlertTriangle, Code2, Eye, ShieldCheck, SlidersHorizontal } from 'lucide-react'
import type { EffectiveRatioThresholds, MonitorResultDetail } from '../../api'
import {
  DeltaBadge,
  HorizontalBarChart,
  KpiCard,
  TrendAreaChart,
  formatPct,
  type TrendPoint,
} from './BiCharts'
import type { DetailExternalFilter } from './DetailGrid'
import {
  DEFAULT_RATIO_THRESHOLDS,
  classifyRatioSeverity,
  classifySuspectedSeverity,
  formatRatioText,
  resolveAnomalyKind,
  severityVisual,
} from './ratioSeverity'
import { RatioThresholdPreviewBar } from './RatioThresholdControls'

export interface ChartFilterSelection {
  source: 'primary' | 'secondary'
  label: string
  key: string
}

export function buildDetailExternalFilter(
  chartFilter: ChartFilterSelection | null,
  resultDetail: MonitorResultDetail | null,
): DetailExternalFilter | null {
  if (!chartFilter || !resultDetail) return null
  const { source, label, key } = chartFilter
  const mod = resultDetail.module
  const meta = (resultDetail.summary?.meta as Record<string, unknown> | undefined) ?? {}

  if (mod === 'primary_key') {
    return {
      label,
      value: key,
      predicate: (row) => String(row.__anomaly_type ?? '').split(' + ').includes(key),
    }
  }
  if (mod === 'invalid_code') {
    return {
      label,
      value: key,
      predicate: (row) => String(row.__code_value ?? '') === key,
    }
  }
  if (mod === 'content_logic') {
    const field = String(meta.field || '')
    return {
      label,
      value: key,
      predicate: (row) => {
        if (!field) return true
        const v = row[field]
        if (key === '<NULL>') return v == null
        if (key === '<空串>' || key === '<空字符串>') return v === ''
        return v != null && String(v) === key
      },
    }
  }
  if (mod === 'format_spec') {
    if (source === 'secondary') {
      return {
        label,
        value: key,
        predicate: (row) => String(row.__matched_chars ?? '').split('、').includes(key),
      }
    }
    return {
      label,
      value: key,
      predicate: (row) => String(row.__field_name ?? '') === key,
    }
  }
  if (mod === 'multi_source_diff') {
    return {
      label,
      value: key,
      predicate: (row) => String(row.__field_name ?? '') === key,
    }
  }
  if (mod === 'custom_sql') {
    return null
  }
  return {
    label,
    value: key,
    predicate: (row) => String(row.__missing_fields ?? '').split('、').includes(key),
  }
}

export default function ResultAnalyticsView({
  result,
  delta,
  trendPoints,
  activeResultKey,
  chartFilter,
  effectiveThresholds,
  onToggleFilter,
  onSelectHistory,
}: {
  result: MonitorResultDetail
  delta: number | null
  trendPoints: TrendPoint[]
  activeResultKey: string
  chartFilter: ChartFilterSelection | null
  effectiveThresholds?: EffectiveRatioThresholds | null
  onToggleFilter: (source: 'primary' | 'secondary', label: string, key: string) => void
  onSelectHistory: (point: TrendPoint) => void
}) {
  const s = result.summary as Record<string, unknown>
  const isSuspected = resolveAnomalyKind(result.module, result.anomalyKind) === 'suspected'
  const suspectedBanner = isSuspected ? (
    <div className="mon-suspected-note">
      <Eye size={13} style={{ flex: 'none' }} />
      <span>
        <strong>疑似异常模式（仅观察、不判对错）</strong>：不计入健康通过率与总异常统计；完全无异常显绿色「正常」，任意非零结果统一灰色展示。
      </span>
    </div>
  ) : null

  if (result.module === 'primary_key') {
    const breakdown = (s.breakdown as { label: string; count: number }[] | undefined) ?? []
    const meta = (s.meta as Record<string, unknown> | undefined) ?? {}
    const checkValidity = Boolean(meta.checkValidity)
    const isLegacySnapshot = checkValidity
      || Number(s.invalidPkRows ?? 0) > 0
      || breakdown.some((b) => b.label === '标准源不存在' || b.label === '主键为空')
    const visibleBreakdown = isLegacySnapshot
      ? (checkValidity ? breakdown : breakdown.filter((b) => b.label !== '标准源不存在'))
      : breakdown
    const stdName = String(meta.standardPkName || '')
    const stdSourceMode = String(meta.standardPkSourceMode || 'table')
    const stdCustomSql = String(meta.standardPkCustomSql || '')
    const refDs = String(meta.referenceDatasetName || '')
    const refKeys = (meta.referenceKeyColumns as string[] | undefined) ?? []
    const refMapping = (meta.referenceKeyMapping as { field: string; standardField: string | null }[] | undefined) ?? []
    const mappedItems = refMapping.filter((m) => Boolean(m.standardField))
    const skippedItems = refMapping.filter((m) => !m.standardField)
    const mappedFieldLabel = mappedItems.length > 0 ? mappedItems.map((m) => m.field).join(' + ') : ''
    const refFilter = String(meta.referenceFilterSql || '')
    const passRate = Number(s.passRate ?? 1)
    const anom = Number(s.anomalyRows ?? 0)
    const nullPk = Number(s.nullPkRows ?? 0)
    const dupGroups = Number(s.dupPkGroups ?? 0)
    const dupRows = Number(s.dupPkRows ?? 0)
    const invRows = Number(s.invalidPkRows ?? 0)
    const invDistinct = Number(s.invalidPkDistinct ?? 0)

    return (
      <>
        {checkValidity && (stdName || refDs) && (
          <div className="mon-ref-callout">
            <ShieldCheck size={14} />
            <span>
              标准编码来源（历史快照）：
              {stdSourceMode === 'sql' && (
                <span className="mon-sql-mode-badge" style={{ marginRight: 5 }}>
                  <Code2 size={10} />SQL
                </span>
              )}
              <strong>{stdName || refDs}</strong>
              {refDs && (
                <>
                  （
                  <code>{refDs}</code>
                  {mappedItems.length > 0 ? (
                    <>
                      {' · '}
                      {mappedItems.map((m) => `${m.field} → ${m.standardField}`).join('、')}
                      {skippedItems.length > 0 && `；${skippedItems.map((m) => m.field).join('、')} 不校验`}
                    </>
                  ) : refKeys.length > 0 ? (
                    <code>.{refKeys.join(' + ')}</code>
                  ) : null}
                  ）
                </>
              )}
            </span>
            {stdSourceMode === 'sql' && stdCustomSql ? (
              <code className="mon-filter-snippet" title={stdCustomSql}>
                {stdCustomSql.replace(/\s+/g, ' ')}
              </code>
            ) : refFilter ? (
              <code className="mon-filter-snippet" title={`WHERE ${refFilter}`}>
                WHERE {refFilter.replace(/\s+/g, ' ')}
              </code>
            ) : null}
          </div>
        )}

        <div className="mon-kpis">
          <KpiCard label="有效总行数" value={Number(s.totalRows ?? 0).toLocaleString()} tone="primary" />
          <KpiCard
            label={isLegacySnapshot ? '主键通过率' : '主键不重复率'}
            value={formatPct(passRate)}
            progress={passRate}
            sub={
              anom === 0 ? (
                isLegacySnapshot ? '全部主键合法唯一' : '全部非空主键唯一'
              ) : (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span>{isLegacySnapshot ? `累计异常 ${anom.toLocaleString()} 行` : `累计重复 ${anom.toLocaleString()} 行`}</span>
                  <DeltaBadge delta={delta} />
                </span>
              )
            }
            subTitle={anom === 0 ? '全部非空主键唯一' : `累计重复 ${anom.toLocaleString()} 行`}
            tone={anom === 0 ? 'ok' : 'bad'}
          />
          <KpiCard
            label="主键重复"
            value={`${dupGroups.toLocaleString()} 组`}
            sub={`涉及 ${dupRows.toLocaleString()} 行重复记录`}
            tone={dupRows > 0 ? 'bad' : 'ok'}
          />
          {isLegacySnapshot ? (
            <KpiCard label="主键为空" value={nullPk.toLocaleString()} sub="主键字段为 NULL 或空白" tone={nullPk > 0 ? 'bad' : 'ok'} />
          ) : (
            <KpiCard
              label="跳过空主键（参考）"
              value={nullPk.toLocaleString()}
              sub="空主键不计入重复异常，交由「异常空值」监控"
              tone="neutral"
            />
          )}
          {checkValidity && (
            <KpiCard
              label="标准源不存在"
              value={invRows.toLocaleString()}
              sub={`去重 ${invDistinct.toLocaleString()} 个异常${mappedFieldLabel ? ` ${mappedFieldLabel}` : '编码'}`}
              tone={invRows > 0 ? 'bad' : 'ok'}
            />
          )}
        </div>

        <div className="mon-grid-2">
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>异常类型分布</h2>
              <span className="mon-card-note">点击柱条联动筛选下方明细</span>
            </div>
            <HorizontalBarChart
              items={visibleBreakdown.map((b) => ({ key: b.label, label: b.label, value: b.count }))}
              activeKey={chartFilter?.source === 'primary' ? chartFilter.key : null}
              onSelect={(k) => onToggleFilter('primary', '异常类型', k)}
            />
          </div>
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>历史异常趋势</h2>
              <span className="mon-card-note">点击节点回溯历史快照（近 {trendPoints.length} 次）</span>
            </div>
            <TrendAreaChart points={trendPoints} activeKey={activeResultKey} onSelect={onSelectHistory} />
          </div>
        </div>
      </>
    )
  }

  if (result.module === 'invalid_code') {
    const topInvalid = (s.topInvalid as { label: string; count: number }[] | undefined) ?? []
    const meta = (s.meta as Record<string, unknown> | undefined) ?? {}
    const stdName = String(meta.standardPkName || '')
    const stdSourceMode = String(meta.standardPkSourceMode || 'table')
    const stdCustomSql = String(meta.standardPkCustomSql || '')
    const refDs = String(meta.referenceDatasetName || '')
    const refKeys = (meta.referenceKeyColumns as string[] | undefined) ?? []
    const fieldMapping = (meta.fieldMapping as { field: string; standardField: string }[] | undefined) ?? []
    const mappedFieldLabel = fieldMapping.length > 0 ? fieldMapping.map((m) => m.field).join(' + ') : ''
    const refFilter = String(meta.referenceFilterSql || '')
    const ignoreNull = meta.ignoreNull !== false
    const totalRows = Number(s.totalRows ?? result.totalRows ?? 0)
    const checkedRows = Number(s.checkedRows ?? 0)
    const nullRows = Number(s.nullRows ?? 0)
    const validRows = Number(s.validRows ?? Math.max(0, checkedRows - Number(s.anomalyRows ?? 0)))
    const passRate = Number(s.passRate ?? 1)
    const anom = Number(s.anomalyRows ?? result.anomalyRows ?? 0)
    const invDistinct = Number(s.invalidDistinct ?? 0)
    const anomTone = anom === 0 ? 'ok' : isSuspected ? 'neutral' : 'bad'

    return (
      <>
        {suspectedBanner}
        {(stdName || refDs) && (
          <div className="mon-ref-callout">
            <ShieldCheck size={14} />
            <span>
              标准编码来源：
              {stdSourceMode === 'sql' && (
                <span className="mon-sql-mode-badge" style={{ marginRight: 5 }}>
                  <Code2 size={10} />SQL
                </span>
              )}
              <strong>{stdName || refDs}</strong>
              {refDs && (
                <>
                  （
                  <code>{refDs}</code>
                  {fieldMapping.length > 0 ? (
                    <>
                      {' · '}
                      {fieldMapping.map((m) => `${m.field} → ${m.standardField}`).join('、')}
                    </>
                  ) : refKeys.length > 0 ? (
                    <code>.{refKeys.join(' + ')}</code>
                  ) : null}
                  ）
                </>
              )}
            </span>
            {stdSourceMode === 'sql' && stdCustomSql ? (
              <code className="mon-filter-snippet" title={stdCustomSql}>
                {stdCustomSql.replace(/\s+/g, ' ')}
              </code>
            ) : refFilter ? (
              <code className="mon-filter-snippet" title={`WHERE ${refFilter}`}>
                WHERE {refFilter.replace(/\s+/g, ' ')}
              </code>
            ) : null}
          </div>
        )}

        <div className="mon-kpis">
          <KpiCard label="有效总行数" value={totalRows.toLocaleString()} tone="primary" />
          <KpiCard
            label="参与校验行数"
            value={checkedRows.toLocaleString()}
            sub={
              ignoreNull
                ? `空值跳过 ${nullRows.toLocaleString()} 行（交由异常空值监控）`
                : `含空值 ${nullRows.toLocaleString()} 行（计为异常）`
            }
          />
          <KpiCard
            label={isSuspected ? '编码匹配占比' : '编码合规率'}
            value={formatPct(passRate)}
            progress={passRate}
            sub={`合法 ${validRows.toLocaleString()} 行`}
            tone={anomTone}
          />
          <KpiCard
            label={isSuspected ? '疑似异常编码行数' : '异常编码行数'}
            value={anom.toLocaleString()}
            delta={delta}
            sub={`去重 ${invDistinct.toLocaleString()} 个异常编码${mappedFieldLabel ? `（${mappedFieldLabel}）` : ''}`}
            tone={anomTone}
          />
        </div>

        <div className="mon-grid-2">
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>{isSuspected ? 'Top 疑似异常编码分布' : 'Top 异常编码分布'}</h2>
              <span className="mon-card-note">点击编码联动筛选下方明细</span>
            </div>
            <HorizontalBarChart
              defaultColor={isSuspected ? '#94a3b8' : '#f43f5e'}
              items={topInvalid.slice(0, 12).map((b) => ({ key: b.label, label: b.label, value: b.count }))}
              activeKey={chartFilter?.source === 'primary' ? chartFilter.key : null}
              onSelect={(k) => onToggleFilter('primary', '异常编码', k)}
            />
          </div>
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>历史异常趋势</h2>
              <span className="mon-card-note">点击节点回溯历史快照（近 {trendPoints.length} 次）</span>
            </div>
            <TrendAreaChart points={trendPoints} activeKey={activeResultKey} onSelect={onSelectHistory} neutralLine={isSuspected} />
          </div>
        </div>
      </>
    )
  }

  if (result.module === 'content_logic') {
    const topInvalid = (s.topInvalid as { label: string; count: number }[] | undefined) ?? []
    const meta = (s.meta as Record<string, unknown> | undefined) ?? {}
    const ignoreNull = meta.ignoreNull !== false
    const passRate = Number(s.passRate ?? 1)
    const anom = Number(s.anomalyRows ?? 0)
    const anomTone = anom === 0 ? 'ok' : isSuspected ? 'neutral' : 'bad'
    return (
      <>
        {suspectedBanner}
        <div className="mon-kpis">
          <KpiCard label="有效总行数" value={Number(s.totalRows ?? 0).toLocaleString()} tone="primary" />
          <KpiCard
            label="参与校验行数"
            value={Number(s.checkedRows ?? 0).toLocaleString()}
            sub={
              ignoreNull
                ? `空值跳过 ${Number(s.nullRows ?? 0).toLocaleString()} 行`
                : `含空值 ${Number(s.nullRows ?? 0).toLocaleString()} 行（计为命中）`
            }
          />
          <KpiCard
            label={isSuspected ? '常规值占比' : '合规通过率'}
            value={formatPct(passRate)}
            progress={passRate}
            sub={`常规 ${Number(s.validRows ?? 0).toLocaleString()} 行`}
            tone={anomTone}
          />
          <KpiCard
            label={isSuspected ? '疑似命中行数' : '非法值行数'}
            value={anom.toLocaleString()}
            delta={delta}
            sub={`校验字段：${String(meta.field || '—')}`}
            tone={anomTone}
          />
        </div>
        <div className="mon-grid-2">
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>{isSuspected ? 'Top 疑似值分布' : 'Top 非法值分布'}</h2>
              <span className="mon-card-note">点击条目联动筛选下方明细</span>
            </div>
            <HorizontalBarChart
              defaultColor={isSuspected ? '#94a3b8' : '#f43f5e'}
              items={topInvalid.slice(0, 12).map((b) => ({ key: b.label, label: b.label, value: b.count }))}
              activeKey={chartFilter?.source === 'primary' ? chartFilter.key : null}
              onSelect={(k) => onToggleFilter('primary', String(meta.field || '非法值'), k)}
            />
          </div>
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>历史趋势</h2>
              <span className="mon-card-note">点击节点回溯历史快照（近 {trendPoints.length} 次）</span>
            </div>
            <TrendAreaChart points={trendPoints} activeKey={activeResultKey} onSelect={onSelectHistory} neutralLine={isSuspected} />
          </div>
        </div>
      </>
    )
  }

  if (result.module === 'format_spec') {
    const byField = (s.byField as { label: string; count: number }[] | undefined) ?? []
    const byChar = (s.byChar as { label: string; count: number }[] | undefined) ?? []
    const passRate = Number(s.passRate ?? 1)
    const anom = Number(s.anomalyRows ?? 0)
    const anomTone = anom === 0 ? 'ok' : isSuspected ? 'neutral' : 'bad'
    const affectedTone = Number(s.affectedFields ?? 0) > 0 ? (isSuspected ? 'neutral' : 'warn') : 'ok'
    return (
      <>
        {suspectedBanner}
        <div className="mon-kpis">
          <KpiCard label="有效总行数" value={Number(s.totalRows ?? 0).toLocaleString()} tone="primary" />
          <KpiCard
            label={isSuspected ? '无脏字符占比' : '规范通过率'}
            value={formatPct(passRate)}
            progress={passRate}
            sub={anom === 0 ? '未检出特殊脏字符' : `命中率 ${formatPct(1 - passRate)}`}
            tone={anomTone}
          />
          <KpiCard
            label="含脏字符行数"
            value={anom.toLocaleString()}
            delta={delta}
            sub={`共命中 ${Number(s.totalHits ?? 0).toLocaleString()} 个单元格`}
            tone={anomTone}
          />
          <KpiCard
            label="波及字段数"
            value={Number(s.affectedFields ?? 0).toLocaleString()}
            sub={`命中 ${byChar.filter((c) => c.count > 0).length} 类特殊字符`}
            tone={affectedTone}
          />
        </div>
        <div className="mon-grid-3-equal">
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>按字段命中分布</h2>
              <span className="mon-card-note">点击字段筛选明细</span>
            </div>
            <HorizontalBarChart
              defaultColor={isSuspected ? '#94a3b8' : '#f43f5e'}
              items={byField.slice(0, 14).map((b) => ({ key: b.label, label: b.label, value: b.count }))}
              activeKey={chartFilter?.source === 'primary' ? chartFilter.key : null}
              onSelect={(k) => onToggleFilter('primary', '字段名', k)}
            />
          </div>
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>按特殊字符类型分布</h2>
              <span className="mon-card-note">点击字符筛选明细</span>
            </div>
            <HorizontalBarChart
              defaultColor={isSuspected ? '#94a3b8' : '#f59e0b'}
              items={byChar.map((b) => ({ key: b.label, label: b.label, value: b.count, color: isSuspected ? '#94a3b8' : '#f59e0b' }))}
              activeKey={chartFilter?.source === 'secondary' ? chartFilter.key : null}
              onSelect={(k) => onToggleFilter('secondary', '特殊字符', k)}
            />
          </div>
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>历史脏字符趋势</h2>
              <span className="mon-card-note">点击节点回溯快照</span>
            </div>
            <TrendAreaChart points={trendPoints} activeKey={activeResultKey} onSelect={onSelectHistory} neutralLine={isSuspected} />
          </div>
        </div>
      </>
    )
  }

  if (result.module === 'multi_source_diff') {
    const fieldDiffs = (s.fieldDiffs as { label: string; count: number; rate: number }[] | undefined) ?? []
    const meta = (s.meta as Record<string, unknown> | undefined) ?? {}
    const includeUnmatched = meta.includeUnmatched !== false
    const totalRows = Number(s.totalRows ?? result.totalRows ?? 0)
    const matchedRows = Number(s.matchedRows ?? 0)
    const unmatchedRows = Number(s.unmatchedRows ?? 0)
    const targetDupRows = Number(s.targetDupRows ?? 0)
    const diffRows = Number(s.diffRows ?? 0)
    const anomRows = Number(s.anomalyRows ?? result.anomalyRows ?? 0)
    const overallRate = totalRows > 0 ? anomRows / totalRows : result.anomalyRate
    const diffRate = matchedRows > 0 ? diffRows / matchedRows : 0
    const passRate = s.passRate == null ? null : Number(s.passRate)
    const th = effectiveThresholds ?? result.effectiveThresholds ?? { ...DEFAULT_RATIO_THRESHOLDS.multi_source_diff, isCustom: false }
    const overallSev = isSuspected ? classifySuspectedSeverity(anomRows) : classifyRatioSeverity(overallRate, th, anomRows)
    const overallVis = severityVisual(overallSev)
    const diffSev = isSuspected ? classifySuspectedSeverity(diffRows) : classifyRatioSeverity(diffRate, th, diffRows)
    const diffVis = severityVisual(diffSev)
    const unmatchedSev = includeUnmatched
      ? (isSuspected ? classifySuspectedSeverity(unmatchedRows) : classifyRatioSeverity(totalRows > 0 ? unmatchedRows / totalRows : 0, th, unmatchedRows))
      : 'ok'
    const unmatchedVis = severityVisual(unmatchedSev)
    return (
      <>
        {isSuspected ? (
          suspectedBanner
        ) : (
          <div className="mon-threshold-banner">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
              <SlidersHorizontal size={13} style={{ color: 'var(--mon-primary)' }} />
              生效比例阈值（{th.isCustom ? '本项自定义' : '全局默认'}）
            </span>
            <RatioThresholdPreviewBar thresholds={th} compact />
          </div>
        )}
        <div className="mon-kpis">
          <KpiCard
            label={isSuspected ? '整体不一致比例（观察）' : '整体不一致 / 异常比例'}
            value={formatRatioText(anomRows, totalRows, overallRate)}
            delta={delta}
            sub={`源表有效 ${totalRows.toLocaleString()} 行 · ${isSuspected ? (anomRows > 0 ? '疑似异常' : '正常') : `严重度：${overallVis.label}`}`}
            tone={overallVis.kpiTone}
          />
          <KpiCard
            label="双边主键匹配"
            value={matchedRows.toLocaleString()}
            sub={`目标表未匹配 ${formatRatioText(unmatchedRows, totalRows, totalRows > 0 ? unmatchedRows / totalRows : 0)}${includeUnmatched ? '' : '（仅参考）'}`}
            tone={includeUnmatched ? unmatchedVis.kpiTone : 'ok'}
          />
          <KpiCard
            label="字段一致率"
            value={formatPct(passRate)}
            progress={passRate}
            sub={passRate == null ? '无可比对匹配行' : `一致 ${Math.max(0, matchedRows - diffRows).toLocaleString()} / ${matchedRows.toLocaleString()} 匹配行`}
            tone={passRate == null ? undefined : diffVis.kpiTone}
          />
          <KpiCard
            label="字段值差异比例"
            value={formatRatioText(diffRows, matchedRows, diffRate)}
            sub={targetDupRows > 0 ? `目标表主键重复 ${targetDupRows.toLocaleString()} 行` : '分母为双边匹配行数 · 目标表主键无重复'}
            tone={targetDupRows > 0 && diffSev === 'ok' ? overallVis.kpiTone : diffVis.kpiTone}
          />
        </div>
        <div className="mon-grid-2">
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>各对比字段差异排行</h2>
              <span className="mon-card-note">分母为双边匹配行数（{matchedRows.toLocaleString()}）· 点击字段联动筛选明细</span>
            </div>
            <HorizontalBarChart
              showRate
              items={fieldDiffs.map((f) => {
                const fRate = matchedRows > 0 ? f.count / matchedRows : f.rate
                const fSev = isSuspected ? classifySuspectedSeverity(f.count) : classifyRatioSeverity(fRate, th, f.count)
                return {
                  key: f.label,
                  label: f.label,
                  value: f.count,
                  total: matchedRows,
                  rate: fRate,
                  color: severityVisual(fSev).chartColor,
                }
              })}
              activeKey={chartFilter?.source === 'primary' ? chartFilter.key : null}
              onSelect={(k) => onToggleFilter('primary', '对比字段', k)}
            />
          </div>
          <div className="mon-card">
            <div className="mon-card-head">
              <h2>历史差异趋势</h2>
              <span className="mon-card-note">点击节点回溯历史快照（近 {trendPoints.length} 次）</span>
            </div>
            <TrendAreaChart points={trendPoints} activeKey={activeResultKey} onSelect={onSelectHistory} neutralLine={isSuspected} />
          </div>
        </div>
      </>
    )
  }

  if (result.module === 'custom_sql') {
    const meta = (s.meta as Record<string, unknown> | undefined) ?? {}
    const totalRows = Number(s.totalRows ?? result.totalRows ?? 0)
    const passedRows = Number(s.passedRows ?? Math.max(0, totalRows - Number(s.anomalyRows ?? result.anomalyRows ?? 0)))
    const anom = Number(s.anomalyRows ?? result.anomalyRows ?? 0)
    const emptyFailed = Boolean(s.emptyFailed ?? result.emptyFailed)
    const passRate = Number(s.passRate ?? (emptyFailed ? 0 : totalRows > 0 ? passedRows / totalRows : 1))
    const passCondition = String(meta.passCondition || '')
    const customSql = String(meta.customSql || '')
    const usesPlaceholder = Boolean(meta.usesTablePlaceholder)
    const srcDatasets = (meta.sourceDatasets as { datasetId?: string; datasetName?: string }[] | undefined) ?? []
    const isAbnormal = anom > 0 || emptyFailed
    const anomTone = !isAbnormal ? 'ok' : isSuspected ? 'neutral' : 'bad'

    return (
      <>
        {suspectedBanner}
        {emptyFailed && (
          <div className={isSuspected ? 'mon-suspected-note' : 'mon-inline-err'} role="status">
            <AlertTriangle size={14} style={{ flex: 'none' }} />
            <span>
              <strong>空结果异常</strong>：自定义 SQL 本次返回 0 行数据，已触发「空结果（0 行）视为异常」规则。
            </span>
          </div>
        )}
        {(passCondition || srcDatasets.length > 0) && (
          <div className="mon-ref-callout" style={{ flexWrap: 'wrap' }}>
            <Code2 size={14} style={{ flex: 'none' }} />
            <span>
              通过条件：
              <code className="mon-filter-snippet" title={passCondition}>
                {passCondition.replace(/\s+/g, ' ')}
              </code>
            </span>
            {srcDatasets.length > 0 && (
              <span className="small muted">
                来源表：{srcDatasets.map((d) => d.datasetName || d.datasetId).join('、')}
                {usesPlaceholder ? '（含 {{table}} 前置过滤）' : ''}
              </span>
            )}
            {customSql && (
              <code className="mon-filter-snippet" title={customSql}>
                {customSql.replace(/\s+/g, ' ').slice(0, 140)}
                {customSql.replace(/\s+/g, ' ').length > 140 ? '…' : ''}
              </code>
            )}
          </div>
        )}

        <div className="mon-kpis">
          <KpiCard
            label="总校验行数"
            value={totalRows.toLocaleString()}
            sub={totalRows === 0 ? (emptyFailed ? '空结果已判定异常' : 'SQL 返回 0 行') : '自定义 SQL 输出行'}
            tone={emptyFailed ? anomTone : 'primary'}
          />
          <KpiCard
            label="通过行数"
            value={passedRows.toLocaleString()}
            sub="显式满足行级通过条件"
            tone={passedRows > 0 && !isAbnormal ? 'ok' : 'neutral'}
          />
          <KpiCard
            label={isSuspected ? '条件匹配率' : '校验通过率'}
            value={formatPct(passRate)}
            progress={passRate}
            sub={emptyFailed ? '触发空结果异常' : isAbnormal ? `不通过 ${anom.toLocaleString()} 行` : '全部行满足通过条件'}
            tone={anomTone}
          />
          <KpiCard
            label={isSuspected ? '疑似不通过行数' : '不通过行数'}
            value={emptyFailed ? '空结果异常' : anom.toLocaleString()}
            delta={emptyFailed ? null : delta}
            sub={emptyFailed ? '已开启「空结果视为异常」' : '包含求值为 FALSE 或 NULL 的行'}
            tone={anomTone}
          />
        </div>

        <div className="mon-card">
          <div className="mon-card-head">
            <h2>历史异常趋势</h2>
            <span className="mon-card-note">点击节点回溯历史快照（近 {trendPoints.length} 次）</span>
          </div>
          <TrendAreaChart points={trendPoints} activeKey={activeResultKey} onSelect={onSelectHistory} neutralLine={isSuspected} />
        </div>
      </>
    )
  }

  // missing_value
  const fieldMissing = (s.fieldMissing as { field: string; count: number; rate: number }[] | undefined) ?? []
  const totalRows = Number(s.totalRows ?? result.totalRows ?? 0)
  const completeRate = Number(s.completeRate ?? 1)
  const anom = Number(s.anomalyRows ?? result.anomalyRows ?? 0)
  const missRate = totalRows > 0 ? anom / totalRows : result.anomalyRate
  const missingFieldCount = fieldMissing.filter((f) => f.count > 0).length
  const th = effectiveThresholds ?? result.effectiveThresholds ?? { ...DEFAULT_RATIO_THRESHOLDS.missing_value, isCustom: false }
  const overallSev = isSuspected ? classifySuspectedSeverity(anom) : classifyRatioSeverity(missRate, th, anom)
  const overallVis = severityVisual(overallSev)
  const worstFieldSev = isSuspected
    ? classifySuspectedSeverity(missingFieldCount)
    : fieldMissing.reduce<'ok' | 'low' | 'warn' | 'critical'>((acc, f) => {
        const fRate = totalRows > 0 ? f.count / totalRows : f.rate
        const sev = classifyRatioSeverity(fRate, th, f.count) as 'ok' | 'low' | 'warn' | 'critical'
        const rank = { ok: 0, low: 1, warn: 2, critical: 3 }
        return rank[sev] > rank[acc] ? sev : acc
      }, 'ok')
  return (
    <>
      {isSuspected ? (
        suspectedBanner
      ) : (
        <div className="mon-threshold-banner">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
            <SlidersHorizontal size={13} style={{ color: 'var(--mon-primary)' }} />
            生效空值比例阈值（{th.isCustom ? '本项自定义' : '全局默认'}）
          </span>
          <RatioThresholdPreviewBar thresholds={th} compact />
        </div>
      )}
      <div className="mon-kpis">
        <KpiCard label="有效总行数" value={totalRows.toLocaleString()} tone="primary" />
        <KpiCard
          label="整行完整率"
          value={formatPct(completeRate)}
          progress={completeRate}
          sub={`完整 ${Math.max(0, totalRows - anom).toLocaleString()} / ${totalRows.toLocaleString()} 行`}
          tone={overallVis.kpiTone}
        />
        <KpiCard
          label="含异常空值比例"
          value={formatRatioText(anom, totalRows, missRate)}
          delta={delta}
          sub={`清洗特殊字符后至少 1 字段为空 · ${isSuspected ? (anom > 0 ? '疑似异常' : '正常') : `严重度：${overallVis.label}`}`}
          tone={overallVis.kpiTone}
        />
        <KpiCard
          label="存在空值的字段数"
          value={`${missingFieldCount}/${fieldMissing.length}`}
          sub={`共监控 ${fieldMissing.length} 个字段`}
          tone={severityVisual(worstFieldSev).kpiTone}
        />
      </div>
      <div className="mon-grid-2">
        <div className="mon-card">
          <div className="mon-card-head">
            <h2>各字段空值率排行</h2>
            <span className="mon-card-note">
              {isSuspected
                ? '疑似异常模式：0% 绿色，非零统一灰色 · 点击字段联动筛选明细'
                : '按各字段空值比例自动分级着色 · 点击字段联动筛选明细'}
            </span>
          </div>
          <HorizontalBarChart
            showRate
            items={fieldMissing.slice(0, 16).map((f) => {
              const fRate = totalRows > 0 ? f.count / totalRows : f.rate
              const fSev = isSuspected ? classifySuspectedSeverity(f.count) : classifyRatioSeverity(fRate, th, f.count)
              return {
                key: f.field,
                label: f.field,
                value: f.count,
                total: totalRows,
                rate: fRate,
                color: severityVisual(fSev).chartColor,
              }
            })}
            activeKey={chartFilter?.source === 'primary' ? chartFilter.key : null}
            onSelect={(k) => onToggleFilter('primary', '空值字段', k)}
          />
        </div>
        <div className="mon-card">
          <div className="mon-card-head">
            <h2>历史空值行数趋势</h2>
            <span className="mon-card-note">点击节点回溯历史快照（近 {trendPoints.length} 次）</span>
          </div>
          <TrendAreaChart points={trendPoints} activeKey={activeResultKey} onSelect={onSelectHistory} neutralLine={isSuspected} />
        </div>
      </div>
    </>
  )
}
