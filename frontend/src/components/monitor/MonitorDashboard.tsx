import {
  Activity,
  AlertTriangle,
  BarChart3,
  ExternalLink,
  Filter,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Table2,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  MonitorAnomalyKind,
  MonitorDashboardData,
  MonitorModule,
  MonitorTable,
} from '../../api'
import { monitorRuleDashboardUrl } from '../../route'
import {
  AnomalyKindBadge,
  DeltaBadge,
  EngineBadge,
  HealthDonut,
  HorizontalBarChart,
  KpiCard,
  StatusBadge,
  TrendAreaChart,
  formatPct,
  formatShortTime,
  formatTime,
} from './BiCharts'
import { MODULE_META, MONITOR_MODULES_ORDER } from './monitorMeta'
import {
  classifyRatioSeverity,
  classifySuspectedSeverity,
  formatRatioPct,
  formatRatioText,
  isRatioModule,
  resolveAnomalyKind,
  resolveThresholds,
  severityVisual,
} from './ratioSeverity'
import { GlobalRatioThresholdsModal } from './RatioThresholdControls'

const MODULES_ORDER = MONITOR_MODULES_ORDER.map((key) => ({
  key,
  label: MODULE_META[key].shortTitle,
}))

export default function MonitorDashboard({
  dashboard,
  tables,
  running,
  onTriggerRun,
  onRefresh,
  onNavigateModule,
  onNavigateTables,
}: {
  dashboard: MonitorDashboardData | null
  tables: MonitorTable[]
  running: boolean
  onTriggerRun: (req: { ruleIds?: number[]; module?: MonitorModule; tableId?: number; forceRefresh?: boolean }) => Promise<void>
  onRefresh: () => Promise<void>
  onNavigateModule: (mod: MonitorModule) => void
  onNavigateTables: () => void
}) {
  const [tableFilter, setTableFilter] = useState<string>('')
  const [moduleFilter, setModuleFilter] = useState<MonitorModule | ''>('')
  const [kindFilter, setKindFilter] = useState<MonitorAnomalyKind | ''>('')
  const [onlyAnomaly, setOnlyAnomaly] = useState(false)
  const [thresholdModalOpen, setThresholdModalOpen] = useState(false)

  const tableScopedRules = useMemo(() => {
    if (!dashboard) return []
    return dashboard.rules.filter((r) => !tableFilter || String(r.tableId) === tableFilter)
  }, [dashboard, tableFilter])

  const scopedRules = useMemo(() => {
    return tableScopedRules.filter(
      (r) => (!moduleFilter || r.module === moduleFilter)
        && (!kindFilter || resolveAnomalyKind(r.module, r.anomalyKind, r.config) === kindFilter),
    )
  }, [tableScopedRules, moduleFilter, kindFilter])

  const filteredRules = useMemo(() => {
    return scopedRules.filter((r) => {
      if (onlyAnomaly && r.latestResult?.status !== 'anomaly' && r.latestResult?.status !== 'error') return false
      return true
    })
  }, [scopedRules, onlyAnomaly])

  const derivedKpis = useMemo(() => {
    if (!dashboard) return null
    if (!tableFilter && !moduleFilter && !kindFilter) return dashboard.kpis
    const executed = scopedRules.filter((r) => r.latestResult)
    const passedRules = executed.filter((r) => r.latestResult?.status === 'passed').length
    const anomalyRules = executed.filter((r) => r.latestResult?.status === 'anomaly').length
    const errorRules = executed.filter((r) => r.latestResult?.status === 'error').length
    const observedRules = executed.filter((r) => r.latestResult?.status === 'observed').length
    const suspectedRules = executed.filter(
      (r) => r.latestResult?.status === 'observed' && (r.latestResult?.anomalyRows ?? 0) > 0,
    ).length
    const totalAnomalies = executed
      .filter((r) => r.latestResult?.status === 'anomaly')
      .reduce((sum, r) => sum + (r.latestResult?.anomalyRows ?? 0), 0)
    const suspectedAnomalies = executed
      .filter((r) => r.latestResult?.status === 'observed' && (r.latestResult?.anomalyRows ?? 0) > 0)
      .reduce((sum, r) => sum + (r.latestResult?.anomalyRows ?? 0), 0)
    const deltas = executed
      .filter((r) => r.latestResult?.status !== 'observed')
      .map((r) => r.latestResult?.deltaAnomalies)
      .filter((d): d is number => d != null)
    const deltaAnomalies = deltas.length ? deltas.reduce((s, d) => s + d, 0) : null
    const judgedCount = passedRules + anomalyRules + errorRules
    const healthRate = judgedCount > 0 ? passedRules / judgedCount : null
    const lastRunAt = executed.reduce<string | null>(
      (max, r) => {
        const ts = r.latestResult?.executedAt ?? null
        if (!ts) return max
        return !max || ts > max ? ts : max
      },
      null,
    )
    const visibleTableCount = tableFilter ? tables.filter((t) => String(t.id) === tableFilter).length : dashboard.kpis.tableCount
    return {
      tableCount: visibleTableCount,
      enabledRuleCount: scopedRules.length,
      executedRuleCount: executed.length,
      passedRules,
      anomalyRules,
      errorRules,
      observedRules,
      suspectedRules,
      healthRate,
      totalAnomalies,
      suspectedAnomalies,
      deltaAnomalies,
      lastRunAt,
    }
  }, [dashboard, tableFilter, moduleFilter, kindFilter, scopedRules, tables])

  const moduleBarItems = useMemo(() => {
    if (!dashboard) return []
    return MODULES_ORDER.map((m) => {
      const mRules = tableScopedRules.filter((r) => r.module === m.key)
      const totalAnomalies = mRules
        .filter((r) => r.latestResult?.status === 'anomaly')
        .reduce((sum, r) => sum + (r.latestResult?.anomalyRows ?? 0), 0)
      return {
        key: m.key,
        label: `${m.label} (${mRules.length})`,
        value: totalAnomalies,
        color: totalAnomalies > 0 ? '#f43f5e' : '#10b981',
      }
    })
  }, [dashboard, tableScopedRules])

  const tableDescById = useMemo(() => {
    const m = new Map<number, string>()
    for (const t of tables) {
      if (t.description) m.set(t.id, t.description)
    }
    return m
  }, [tables])

  const visibleByTable = useMemo(() => {
    if (!dashboard) return []
    return dashboard.byTable.filter((row) => !tableFilter || String(row.tableId) === tableFilter)
  }, [dashboard, tableFilter])

  if (!dashboard || !derivedKpis) {
    return <div className="center muted"><Loader2 size={18} className="spin" /></div>
  }

  const k = derivedKpis
  const pendingRules = Math.max(0, k.enabledRuleCount - k.executedRuleCount)
  const trendPoints = dashboard.trend.map((t) => ({
    key: String(t.runId),
    label: formatShortTime(t.startedAt),
    value: t.totalAnomalies,
    sub: t.scopeLabel,
  }))

  return (
    <>
      <div className="mon-head">
        <div className="mon-head-title">
          <h1><BarChart3 size={19} />数据质量监控总览</h1>
          <span className="mon-head-sub">
            全局掌控被监控表与六大校验模块健康状态；如需排查具体异常分布与明细，点击任意规则的「查看看板」即可在新标签页打开。
            {k.lastRunAt ? ` 最近更新：${formatTime(k.lastRunAt)}` : ''}
          </span>
        </div>
        <div className="mon-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setThresholdModalOpen(true)}
            title="调整异常空值 / 多源差异的全局默认严重程度阈值"
          >
            <SlidersHorizontal size={13} />阈值设置
          </button>
          <button type="button" className="btn" onClick={() => { void onRefresh() }}>
            <RefreshCw size={13} />刷新
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={running || k.enabledRuleCount === 0}
            onClick={() => { void onTriggerRun({}) }}
          >
            {running ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
            执行全部启用监控
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="mon-filters">
        <span className="mon-filters-label"><Filter size={13} />筛选</span>
        <select value={tableFilter} onChange={(e) => setTableFilter(e.target.value)} aria-label="按被监控表筛选">
          <option value="">全部被监控表 ({tables.length})</option>
          {tables.map((t) => <option key={t.id} value={t.id}>{t.datasetName}</option>)}
        </select>
        <select value={moduleFilter} onChange={(e) => setModuleFilter(e.target.value as MonitorModule | '')} aria-label="按监控模块筛选">
          <option value="">全部监控模块</option>
          {MODULES_ORDER.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
        </select>
        <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value as MonitorAnomalyKind | '')} aria-label="按判定类型筛选">
          <option value="">全部判定类型</option>
          <option value="definite">仅明确异常</option>
          <option value="suspected">仅疑似异常</option>
        </select>
        <label className="mon-check-line">
          <input type="checkbox" checked={onlyAnomaly} onChange={(e) => setOnlyAnomaly(e.target.checked)} />
          仅看存在异常 / 失败的规则
        </label>
        {(tableFilter || moduleFilter || kindFilter || onlyAnomaly) && (
          <button type="button" className="link" onClick={() => { setTableFilter(''); setModuleFilter(''); setKindFilter(''); setOnlyAnomaly(false) }}>
            重置筛选
          </button>
        )}
      </div>

      {/* KPI Row */}
      <div className="mon-kpis">
        <KpiCard
          label="被监控表数量"
          value={k.tableCount}
          sub="纳管数据集集中监控"
          tone="primary"
          icon={<Table2 size={15} />}
        />
        <KpiCard
          label="启用监控规则"
          value={k.enabledRuleCount}
          sub={`已执行 ${k.executedRuleCount} · 待执行 ${pendingRules}${(k.observedRules ?? 0) > 0 ? ` · 疑似观察 ${k.observedRules}` : ''}`}
          icon={<Activity size={15} />}
        />
        <KpiCard
          label="规则健康通过率"
          value={formatPct(k.healthRate)}
          progress={k.healthRate}
          sub={`通过 ${k.passedRules} · 异常 ${k.anomalyRules} · 失败 ${k.errorRules}${(k.observedRules ?? 0) > 0 ? `（疑似 ${k.observedRules} 不计入）` : ''}`}
          tone={k.healthRate == null ? undefined : k.healthRate >= 0.99 ? 'ok' : k.healthRate >= 0.7 ? 'warn' : 'bad'}
          icon={<ShieldCheck size={15} />}
        />
        <KpiCard
          label="当前明确异常行数"
          value={k.totalAnomalies.toLocaleString()}
          delta={k.deltaAnomalies}
          sub={(k.suspectedAnomalies ?? 0) > 0 ? `另含疑似观察 ${(k.suspectedAnomalies ?? 0).toLocaleString()} 行（不计入）` : '汇总各明确异常规则最新异常数'}
          tone={k.totalAnomalies === 0 ? 'ok' : 'bad'}
          icon={<AlertTriangle size={15} />}
        />
      </div>

      {/* 3-Column ECharts BI Visuals */}
      <div className="mon-grid-3">
        <div className="mon-card">
          <div className="mon-card-head">
            <h2>规则健康分布</h2>
            <span className="mon-card-note">按规则维度</span>
          </div>
          <HealthDonut
            passed={k.passedRules}
            anomaly={k.anomalyRules}
            error={k.errorRules}
            suspected={k.observedRules ?? 0}
            pending={pendingRules}
          />
        </div>

        <div className="mon-card">
          <div className="mon-card-head">
            <h2>各监控模块异常分布</h2>
            <span className="mon-card-note">点击柱条筛选模块</span>
          </div>
          <HorizontalBarChart
            items={moduleBarItems}
            activeKey={moduleFilter || null}
            onSelect={(mod) => setModuleFilter((cur) => (cur === mod ? '' : (mod as MonitorModule)))}
          />
        </div>

        <div className="mon-card">
          <div className="mon-card-head">
            <h2>近期批次异常趋势</h2>
            <span className="mon-card-note">最近 {trendPoints.length} 次批次</span>
          </div>
          <TrendAreaChart points={trendPoints} height={186} />
        </div>
      </div>

      {/* Table x 7 Modules Matrix */}
      <div className="mon-card">
        <div className="mon-card-head">
          <h2>被监控表 × 七大模块健康矩阵</h2>
          <span className="mon-card-note">点击单元格联动筛选下方规则清单</span>
        </div>
        {dashboard.byTable.length === 0 ? (
          <div className="mon-empty" style={{ padding: 28 }}>
            <div>尚未配置被监控表，前往「被监控表管理」添加观远表后即可建立监控。</div>
            <button type="button" className="btn primary" onClick={onNavigateTables}>前往被监控表管理</button>
          </div>
        ) : (
          <div className="mon-table-wrap">
            <table className="mon-table">
              <thead>
                <tr>
                  <th>被监控表</th>
                  <th>主键</th>
                  {MODULES_ORDER.map((m) => <th key={m.key}>{m.label}</th>)}
                  <th style={{ textAlign: 'right' }}>合计异常行</th>
                </tr>
              </thead>
              <tbody>
                {visibleByTable.map((row) => {
                  const tblDesc = row.description || tableDescById.get(row.tableId) || ''
                  return (
                  <tr key={row.tableId}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{row.datasetName}</div>
                      {tblDesc && <div className="mon-table-desc" title={tblDesc}>{tblDesc}</div>}
                    </td>
                    <td><code className="mon-code-pill">{row.primaryKeys.join(' + ') || '—'}</code></td>
                    {MODULES_ORDER.map((m) => {
                      const cell = row.modules[m.key]
                      const execCnt = cell.executedCount ?? cell.ruleCount
                      const pendingCnt = Math.max(0, cell.ruleCount - execCnt)
                      const isActiveCell = tableFilter === String(row.tableId) && moduleFilter === m.key
                      const isRatio = isRatioModule(m.key)
                      const isSuspectedOnly = cell.status === 'observed'
                      const hasRatioDisplay = isRatio && (cell.status === 'passed' || cell.status === 'anomaly' || isSuspectedOnly) && cell.displayTotalRows != null
                      const ratioVis = hasRatioDisplay && cell.severity ? severityVisual(cell.severity) : null
                      const observedCls = isSuspectedOnly ? (cell.severity === 'suspected' ? 'sev-suspected' : 'sev-ok') : cell.status
                      const pillCls = ratioVis ? ratioVis.pillCls : observedCls
                      const ratioText = hasRatioDisplay
                        ? formatRatioText(cell.displayAnomalyRows ?? 0, cell.displayTotalRows ?? 0, cell.displayRate)
                        : ''
                      const hasSuspectedSub = !isSuspectedOnly && (cell.definiteCount ?? 0) > 0 && (cell.suspectedHitCount ?? 0) > 0
                      const susSubText = isRatio && cell.suspectedDisplayTotalRows != null
                        ? `疑似 ${formatRatioPct(cell.suspectedDisplayRate)}`
                        : `疑似 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()}`
                      const titleText = cell.status === 'none'
                        ? '未配置此模块规则'
                        : isSuspectedOnly
                          ? `${cell.ruleCount} 条疑似异常规则（已跑 ${execCnt}）· ${hasRatioDisplay ? ratioText : ((cell.suspectedAnomalyRows ?? 0) > 0 ? `疑似 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()} 行` : '全部正常')}`
                          : hasRatioDisplay
                            ? `${cell.ruleCount} 条规则（已跑 ${execCnt}）· ${cell.ruleCount > 1 ? '最严重明确项 ' : ''}${ratioText}${cell.lowCount ? ` · ${cell.lowCount} 条轻微` : ''}${(cell.suspectedCount ?? 0) > 0 ? ` · 含 ${cell.suspectedCount} 条疑似规则（命中 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()} 行）` : ''}${cell.errorCount ? ` · ${cell.errorCount} 失败` : ''}`
                            : `${cell.ruleCount} 条规则（已跑 ${execCnt}）· 明确异常 ${cell.anomalyRows}${(cell.suspectedCount ?? 0) > 0 ? ` · 疑似命中 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()}` : ''}${cell.errorCount ? ` · ${cell.errorCount} 失败` : ''}`
                      return (
                        <td key={m.key}>
                          <div className="mon-cell-stack">
                            <button
                              type="button"
                              className={`mon-cell-pill ${pillCls}` + (isActiveCell && kindFilter !== 'suspected' ? ' active' : '')}
                              disabled={cell.status === 'none'}
                              onClick={() => {
                                if (isActiveCell && kindFilter === '') {
                                  setTableFilter('')
                                  setModuleFilter('')
                                  return
                                }
                                setTableFilter(String(row.tableId))
                                setModuleFilter(m.key)
                                setKindFilter('')
                                if (cell.status === 'passed' || cell.status === 'pending' || cell.status === 'observed') {
                                  setOnlyAnomaly(false)
                                }
                              }}
                              title={titleText}
                            >
                              {cell.status === 'none' && '—'}
                              {cell.status === 'pending' && (execCnt > 0 ? `${pendingCnt}/${cell.ruleCount} 待跑` : `${cell.ruleCount} 待跑`)}
                              {hasRatioDisplay && ratioText}
                              {!hasRatioDisplay && cell.status === 'passed' && '✓ 通过'}
                              {!hasRatioDisplay && cell.status === 'anomaly' && (cell.anomalyRows > 0 ? `${cell.anomalyRows.toLocaleString()} 异常` : '空结果异常')}
                              {!hasRatioDisplay && isSuspectedOnly && (
                                cell.severity === 'suspected'
                                  ? ((cell.suspectedAnomalyRows ?? 0) > 0 ? `疑似 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()}` : '疑似空结果')
                                  : '✓ 正常'
                              )}
                              {cell.status === 'error' && (cell.anomalyRows > 0 ? `失败 · ${cell.anomalyRows.toLocaleString()} 异` : '执行失败')}
                            </button>
                            {hasSuspectedSub && (
                              <button
                                type="button"
                                className={'mon-cell-pill suspected-sub' + (isActiveCell && kindFilter === 'suspected' ? ' active' : '')}
                                onClick={() => {
                                  setTableFilter(String(row.tableId))
                                  setModuleFilter(m.key)
                                  setKindFilter('suspected')
                                  setOnlyAnomaly(false)
                                }}
                                title={`疑似异常：${cell.suspectedHitCount}/${cell.suspectedCount} 条有命中，共 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()} 行（仅观察不判对错）`}
                              >
                                {susSubText}
                              </button>
                            )}
                          </div>
                        </td>
                      )
                    })}
                    <td
                      className="num"
                      style={{
                        textAlign: 'right',
                        fontWeight: 650,
                        color: row.totalAnomalies > 0 ? 'var(--mon-bad)' : 'var(--mon-ok)',
                      }}
                    >
                      {row.totalAnomalies.toLocaleString()}
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Rule Results Directory (No auto-expanded detail grid; click 查看看板 to open standalone tab) */}
      <div className="mon-card">
        <div className="mon-card-head">
          <h2>监控规则结果清单</h2>
          <span className="mon-card-note">
            共 {filteredRules.length} 条规则 · 点击「查看看板」在新标签页打开该规则独立分析看板
          </span>
        </div>
        {filteredRules.length === 0 ? (
          <div className="mon-empty" style={{ padding: 24 }}>当前筛选条件下没有监控规则</div>
        ) : (
          <div className="mon-table-wrap">
            <table className="mon-table mon-table-directory">
              <thead>
                <tr>
                  <th>规则名称</th>
                  <th>所属模块</th>
                  <th>被监控表</th>
                  <th>状态</th>
                  <th style={{ textAlign: 'right' }}>有效行数</th>
                  <th style={{ textAlign: 'right' }}>异常行数（较上次）</th>
                  <th style={{ textAlign: 'right' }}>异常率</th>
                  <th>最近执行</th>
                  <th style={{ width: 158 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredRules.map((rule) => {
                  const lr = rule.latestResult
                  const dashUrl = monitorRuleDashboardUrl(rule.id)
                  const kind = resolveAnomalyKind(rule.module, rule.anomalyKind ?? lr?.anomalyKind, rule.config)
                  const isSuspected = kind === 'suspected'
                  const isRatio = isRatioModule(rule.module)
                  const effTh = resolveThresholds(rule.module, rule.config, dashboard.settings.ratioThresholds, rule.effectiveThresholds ?? lr?.effectiveThresholds, kind)
                  const activeSev = lr && lr.status !== 'error'
                    ? (isSuspected
                      ? classifySuspectedSeverity(lr.anomalyRows)
                      : isRatio
                        ? (lr.severity && lr.severity !== 'error' ? lr.severity : classifyRatioSeverity(lr.anomalyRate, effTh, lr.anomalyRows))
                        : null)
                    : null
                  const sevVis = activeSev ? severityVisual(activeSev) : null
                  return (
                    <tr key={rule.id}>
                      <td>
                        <div className="mon-rule-cell">
                          <a
                            href={dashUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mon-table-rule-link mon-trunc"
                            title={rule.name}
                          >
                            {rule.name}
                          </a>
                          <AnomalyKindBadge kind={kind} module={rule.module} compact />
                          <EngineBadge engine={lr?.engineUsed ?? rule.effectiveEngine} />
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="link"
                          style={{ whiteSpace: 'nowrap' }}
                          onClick={() => onNavigateModule(rule.module)}
                          title="进入该模块规则管理页"
                        >
                          {rule.moduleLabel} <ExternalLink size={10} />
                        </button>
                      </td>
                      <td>
                        <code className="mon-code-pill mon-trunc-code" title={rule.datasetName}>
                          {rule.datasetName}
                        </code>
                        {(rule.tableDescription || tableDescById.get(rule.tableId)) && (
                          <div
                            className="mon-table-desc"
                            title={rule.tableDescription || tableDescById.get(rule.tableId)}
                          >
                            {rule.tableDescription || tableDescById.get(rule.tableId)}
                          </div>
                        )}
                      </td>
                      <td><StatusBadge status={lr?.status} severity={activeSev} /></td>
                      <td className="num" style={{ textAlign: 'right' }}>{lr ? lr.totalRows.toLocaleString() : '—'}</td>
                      <td className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {lr ? (
                          <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: 5 }}>
                            {sevVis && (isRatio || isSuspected) ? (
                              <span className={`mon-ratio-pill ${sevVis.miniCls}`}>
                                {isRatio
                                  ? formatRatioText(lr.anomalyRows, lr.totalRows, lr.anomalyRate)
                                  : lr.emptyFailed
                                    ? '空结果'
                                    : lr.anomalyRows.toLocaleString()}
                              </span>
                            ) : lr.emptyFailed ? (
                              <strong style={{ color: 'var(--mon-bad)' }}>空结果</strong>
                            ) : (
                              <strong style={{ color: lr.anomalyRows > 0 ? 'var(--mon-bad)' : 'var(--mon-ok)' }}>
                                {lr.anomalyRows.toLocaleString()}
                              </strong>
                            )}
                            <DeltaBadge delta={lr.deltaAnomalies} />
                          </span>
                        ) : '—'}
                      </td>
                      <td
                        className="num"
                        style={{
                          textAlign: 'right',
                          color: sevVis ? sevVis.inkColor : undefined,
                          fontWeight: sevVis ? 600 : undefined,
                        }}
                      >
                        {lr ? formatPct(lr.anomalyRate) : '—'}
                      </td>
                      <td className="small muted" style={{ whiteSpace: 'nowrap' }}>{lr ? formatShortTime(lr.executedAt) : '未执行'}</td>
                      <td>
                        <div className="mon-actions" style={{ flexWrap: 'nowrap' }}>
                          <a
                            href={dashUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn mon-btn-dashboard"
                            title="在新标签页打开此规则的独立看板"
                          >
                            <BarChart3 size={11} />查看看板
                          </a>
                          <button
                            type="button"
                            className="btn"
                            disabled={running}
                            onClick={() => { void onTriggerRun({ ruleIds: [rule.id] }) }}
                          >
                            <Play size={11} />重跑
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {thresholdModalOpen && (
        <GlobalRatioThresholdsModal
          thresholds={dashboard.settings.ratioThresholds}
          onSaved={onRefresh}
          onClose={() => setThresholdModalOpen(false)}
        />
      )}
    </>
  )
}
