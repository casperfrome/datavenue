import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Clock,
  Code2,
  Database,
  Download,
  Eye,
  History,
  KeyRound,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Table2,
  TriangleAlert,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type MonitorEngine,
  type MonitorResultDetail,
  type MonitorRule,
  type MonitorRuleHistoryItem,
  type MonitorRun,
  type MonitorSpecialChar,
  type MonitorSqlPreview,
} from '../../api'
import { withOwner } from '../../requests'
import { monitorRuleDashboardUrl, navigateToPath } from '../../route'
import { Elapsed } from '../RequestStatus'
import {
  AnomalyKindBadge,
  EngineBadge,
  StatusBadge,
  TrendAreaChart,
  formatShortTime,
  formatTime,
  type TrendPoint,
} from './BiCharts'
import DetailGrid from './DetailGrid'
import { MODULE_META, summarizeRuleConfig } from './monitorMeta'
import { classifySuspectedSeverity, formatRatioText, isRatioModule, resolveAnomalyKind } from './ratioSeverity'
import ResultAnalyticsView, {
  buildDetailExternalFilter,
  type ChartFilterSelection,
} from './ResultAnalyticsView'
import SqlPreviewModal from './SqlPreviewModal'
import './monitor.css'

export default function RuleDashboardPage({
  ruleId,
  initialResultId,
}: {
  ruleId: number
  initialResultId: number | null
}) {
  const [rule, setRule] = useState<MonitorRule | null>(null)
  const [history, setHistory] = useState<MonitorRuleHistoryItem[]>([])
  const [specialChars, setSpecialChars] = useState<MonitorSpecialChar[]>([])
  const [selectedResultId, setSelectedResultId] = useState<number | null>(initialResultId)
  const [resultDetail, setResultDetail] = useState<MonitorResultDetail | null>(null)
  const [loadingPage, setLoadingPage] = useState(true)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [activeRun, setActiveRun] = useState<MonitorRun | null>(null)
  const [chartFilter, setChartFilter] = useState<ChartFilterSelection | null>(null)
  const [sqlModal, setSqlModal] = useState<{ preview: MonitorSqlPreview; loading?: boolean } | null>(null)
  const detailSeqRef = useRef(0)
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    document.title = rule ? `${rule.name} · 数据监控看板` : '数据监控看板 · datavenue'
  }, [rule])

  const loadResultDetail = useCallback(async (resId: number | null) => {
    const seq = ++detailSeqRef.current
    if (!resId) {
      setResultDetail(null)
      setLoadingDetail(false)
      return
    }
    setLoadingDetail(true)
    try {
      const detail = await api.monitorResult(resId)
      if (seq !== detailSeqRef.current) return
      setResultDetail(detail)
      setError(null)
    } catch (e) {
      if (seq !== detailSeqRef.current) return
      setError(errorText(e))
    } finally {
      if (seq === detailSeqRef.current) setLoadingDetail(false)
    }
  }, [])

  const loadRuleContext = useCallback(
    async (preferLatest = false, explicitResultId?: number | null) => {
      try {
        const [rules, hist, chars, recentRuns] = await Promise.all([
          api.monitorRules(),
          api.monitorRuleHistory(ruleId, 30),
          api.monitorSpecialChars(),
          api.monitorRuns(10).catch(() => [] as MonitorRun[]),
        ])
        const found = rules.find((r) => r.id === ruleId) ?? null
        if (!found) {
          setNotFound(true)
          setRule(null)
          setHistory([])
          setResultDetail(null)
          return
        }
        setNotFound(false)
        setRule(found)
        setHistory(hist)
        setSpecialChars(chars)
        setError(null)

        const runningJob = recentRuns.find((r) => r.status === 'running') ?? null
        setActiveRun((cur) => {
          if (runningJob) return runningJob
          if (cur && cur.status === 'running') return null
          return cur
        })

        const latestId = found.latestResult?.resultId ?? hist[0]?.id ?? null
        let targetId: number | null
        if (explicitResultId !== undefined) {
          targetId = explicitResultId
        } else if (preferLatest) {
          targetId = latestId
        } else {
          targetId = selectedResultId ?? latestId
        }
        if (targetId != null && hist.length > 0 && !hist.some((h) => h.id === targetId) && targetId !== latestId) {
          // Keep explicit URL resultId even if older than the last 30 runs; otherwise fall back to latest.
          if (explicitResultId === undefined && initialResultId !== targetId) {
            targetId = latestId
          }
        }
        setSelectedResultId(targetId)
        await loadResultDetail(targetId)
      } catch (e) {
        setError(errorText(e))
      } finally {
        setLoadingPage(false)
      }
    },
    [ruleId, selectedResultId, initialResultId, loadResultDetail],
  )

  useEffect(() => {
    void loadRuleContext(false, initialResultId ?? undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ruleId])

  // Sync URL query ?resultId= when switching historical runs
  const selectSnapshot = useCallback(
    (nextResultId: number) => {
      if (nextResultId === selectedResultId && resultDetail?.id === nextResultId) return
      const latestId = rule?.latestResult?.resultId ?? history[0]?.id ?? null
      setChartFilter(null)
      setSelectedResultId(nextResultId)
      const isLatest = latestId != null && nextResultId === latestId
      navigateToPath(monitorRuleDashboardUrl(ruleId, isLatest ? null : nextResultId), true)
      void loadResultDetail(nextResultId)
    },
    [selectedResultId, resultDetail?.id, rule?.latestResult?.resultId, history, ruleId, loadResultDetail],
  )

  // Poll active run until completed, then reload latest snapshot
  const activeRunId = activeRun?.status === 'running' ? activeRun.id : null
  useEffect(() => {
    if (!activeRunId) return
    let stopped = false
    const tick = async () => {
      try {
        const latest = await withOwner({ quiet: true }, () => api.monitorRun(activeRunId))
        if (stopped) return
        setActiveRun(latest)
        if (latest.status !== 'running') {
          setChartFilter(null)
          navigateToPath(monitorRuleDashboardUrl(ruleId, null), true)
          await loadRuleContext(true)
          return
        }
      } catch {
        if (stopped) return
      }
      pollTimer.current = setTimeout(() => { void tick() }, 1200)
    }
    pollTimer.current = setTimeout(() => { void tick() }, 900)
    return () => {
      stopped = true
      clearTimeout(pollTimer.current)
    }
  }, [activeRunId, ruleId, loadRuleContext])

  const triggerRun = async (forceRefresh = false) => {
    if (!rule) return
    setError(null)
    try {
      const run = await api.startMonitorRun({ ruleIds: [rule.id], forceRefresh })
      setActiveRun(run)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const openSql = async (engine?: MonitorEngine) => {
    if (!rule) return
    setError(null)
    try {
      const preview = await api.previewMonitorSql({
        module: rule.module,
        tableId: rule.tableId,
        engineOverride: engine ?? resultDetail?.engineUsed ?? rule.effectiveEngine,
        config: rule.config,
      })
      setSqlModal({ preview })
    } catch (e) {
      setError(errorText(e))
    }
  }

  const latestResultId = rule?.latestResult?.resultId ?? history[0]?.id ?? null
  const isHistoricalSnapshot = resultDetail != null && latestResultId != null && resultDetail.id !== latestResultId
  const isRunning = activeRun?.status === 'running'
  const runPct = activeRun && activeRun.totalRules > 0
    ? Math.round((activeRun.doneRules / activeRun.totalRules) * 100)
    : 0

  // Compute delta vs previous non-error run relative to the currently viewed snapshot
  const currentDelta = useMemo(() => {
    if (!resultDetail || resultDetail.status === 'error') return null
    const idx = history.findIndex((h) => h.id === resultDetail.id)
    if (idx === -1) return rule?.latestResult?.resultId === resultDetail.id ? (rule.latestResult.deltaAnomalies ?? null) : null
    for (let i = idx + 1; i < history.length; i += 1) {
      if (history[i].status !== 'error') {
        return resultDetail.anomalyRows - history[i].anomalyRows
      }
    }
    return null
  }, [resultDetail, history, rule?.latestResult])

  const isRatioMod = isRatioModule(rule?.module)
  const ruleKind = resolveAnomalyKind(rule?.module, resultDetail?.anomalyKind ?? rule?.anomalyKind, rule?.config)
  const isSuspectedRule = ruleKind === 'suspected'

  const trendPoints = useMemo<TrendPoint[]>(
    () =>
      [...history]
        .reverse()
        .filter((h) => h.status !== 'error')
        .map((h) => ({
          key: String(h.id),
          label: formatShortTime(h.executedAt),
          value: h.anomalyRows,
          rate: h.anomalyRate,
          totalRows: h.totalRows,
          severity: isSuspectedRule
            ? classifySuspectedSeverity(h.anomalyRows)
            : isRatioMod && h.severity && h.severity !== 'error'
              ? h.severity
              : null,
          sub: h.engineUsed === 'spark_local' ? 'Spark Local' : '观远 Spark',
        })),
    [history, isRatioMod, isSuspectedRule],
  )

  // Map active chart click selection into an exact AG Grid row predicate
  const externalFilter = useMemo(
    () => buildDetailExternalFilter(chartFilter, resultDetail),
    [chartFilter, resultDetail],
  )

  const toggleChartFilter = useCallback((source: 'primary' | 'secondary', label: string, key: string) => {
    setChartFilter((cur) => (cur && cur.source === source && cur.key === key ? null : { source, label, key }))
  }, [])

  const goBack = (section?: string) => {
    navigateToPath(section ? `/monitor?section=${encodeURIComponent(section)}` : '/monitor')
  }

  if (loadingPage) {
    return (
      <div className="mon-standalone">
        <div className="center muted" style={{ gap: 8 }}>
          <Loader2 size={18} className="spin" />
          <span>正在加载规则看板…</span>
        </div>
      </div>
    )
  }

  if (notFound || !rule) {
    return (
      <div className="mon-standalone">
        <header className="mon-standalone-bar">
          <div className="mon-standalone-left">
            <img className="brand-icon" src="/icons/datavenue-64.png" alt="" width={24} height={24} />
            <button type="button" className="btn" onClick={() => goBack()}>
              <ArrowLeft size={13} />返回数据监控
            </button>
          </div>
        </header>
        <div className="mon-standalone-body">
          <div className="mon-empty" style={{ marginTop: 40 }}>
            <TriangleAlert size={28} />
            <div style={{ fontSize: 15, fontWeight: 600, color: '#0f172a' }}>未找到 ID 为 #{ruleId} 的监控规则</div>
            <div className="small muted">该规则可能已被删除，或链接参数无效。</div>
            <button type="button" className="btn primary" onClick={() => goBack()}>
              返回数据监控中心
            </button>
          </div>
        </div>
      </div>
    )
  }

  const modMeta = MODULE_META[rule.module]
  const ModIcon = modMeta.icon
  const snapshots = Object.values(resultDetail?.snapshotInfo || {})

  return (
    <div className="mon-standalone">
      {/* Dedicated Clean BI Topbar */}
      <header className="mon-standalone-bar">
        <div className="mon-standalone-left">
          <a
            href="/monitor"
            className="mon-standalone-brand"
            onClick={(e) => {
              if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                e.preventDefault()
                goBack()
              }
            }}
            title="返回数据监控"
          >
            <img className="brand-icon" src="/icons/datavenue-64.png" alt="" width={24} height={24} />
            <span>数据监控</span>
          </a>
          <ChevronRight size={14} className="mon-crumb-sep" />
          <a
            href={`/monitor?section=${rule.module}`}
            className="mon-crumb-link"
            onClick={(e) => {
              if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                e.preventDefault()
                goBack(rule.module)
              }
            }}
          >
            <ModIcon size={13} />
            <span>{modMeta.title}</span>
          </a>
          <ChevronRight size={14} className="mon-crumb-sep" />
          <h1 className="mon-standalone-title" title={rule.name}>{rule.name}</h1>
          <AnomalyKindBadge kind={ruleKind} module={rule.module} />
          <StatusBadge
            status={resultDetail?.status ?? rule.latestResult?.status}
            severity={
              isSuspectedRule || isRatioMod
                ? (resultDetail?.severity ?? rule.latestResult?.severity ?? null)
                : null
            }
          />
          {!rule.enabled && <span className="tag">已停用</span>}
        </div>

        <div className="mon-standalone-right">
          {history.length > 0 && (
            <label className="mon-history-picker" title="切换查看历史执行快照">
              <History size={13} />
              <select
                value={selectedResultId ?? ''}
                onChange={(e) => {
                  const id = Number(e.target.value)
                  if (Number.isFinite(id) && id > 0) selectSnapshot(id)
                }}
                aria-label="选择历史执行批次"
              >
                {history.map((h, i) => (
                  <option key={h.id} value={h.id}>
                    {formatShortTime(h.executedAt)} · {h.status === 'error'
                      ? '失败'
                      : isRatioMod
                        ? formatRatioText(h.anomalyRows, h.totalRows, h.anomalyRate)
                        : h.status === 'observed'
                          ? (h.anomalyRows > 0 ? `疑似 ${h.anomalyRows.toLocaleString()}` : h.emptyFailed ? '疑似空结果' : '正常')
                          : h.status === 'passed'
                            ? '通过'
                            : (h.anomalyRows > 0 ? `${h.anomalyRows.toLocaleString()} 异常` : '空结果异常')}{i === 0 ? '（最新）' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => { void openSql() }}
            title="查看底层生成的 Spark SQL"
          >
            <Code2 size={13} />SQL
          </button>
          {resultDetail && resultDetail.detailRows.length > 0 && (
            <a className="btn" href={`/api/monitor/results/${resultDetail.id}/csv`} download>
              <Download size={13} />导出 CSV
            </a>
          )}
          <button
            type="button"
            className="btn"
            disabled={isRunning}
            onClick={() => { void triggerRun(true) }}
            title="强制从观远拉取最新快照后重新执行"
          >
            <RotateCcw size={13} />强制刷新重跑
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={isRunning}
            onClick={() => { void triggerRun(false) }}
          >
            {isRunning ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
            {isRunning ? '执行中…' : '立即执行'}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => { void loadRuleContext(false) }}
            title="刷新当前看板数据"
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </header>

      {/* Live Run Progress */}
      {isRunning && activeRun && (
        <div className="mon-progress-bar" role="status" aria-live="polite">
          <Loader2 size={14} className="spin" />
          <span><strong>{activeRun.scopeLabel || rule.name}</strong> · {activeRun.currentStep}</span>
          <span className="num">
            已执行 <Elapsed startedAt={Number.isFinite(Date.parse(activeRun.startedAt)) ? Date.parse(activeRun.startedAt) : null} endedAt={null} />
          </span>
          <div className="mon-progress-track">
            <div className="mon-progress-fill" style={{ width: `${Math.max(10, runPct)}%` }} />
          </div>
          <span className="num">{activeRun.doneRules}/{activeRun.totalRules}</span>
        </div>
      )}

      {/* Main Standalone Canvas */}
      <main className="mon-standalone-body">
        <div className="mon-standalone-inner">
          {/* Metadata Context Strip */}
          <section className="mon-meta-strip">
            <EngineBadge engine={resultDetail?.engineUsed ?? rule.effectiveEngine} />
            <span className="mon-meta-pill">
              <Table2 size={12} />
              <span>被监控表</span>
              <strong>{rule.datasetName}</strong>
              {(rule.tableDescription || resultDetail?.tableDescription) && (
                <span className="mon-table-desc-inline" title={rule.tableDescription || resultDetail?.tableDescription}>
                  {rule.tableDescription || resultDetail?.tableDescription}
                </span>
              )}
            </span>
            {rule.primaryKeys.length > 0 && (
              <span className="mon-meta-pill">
                <KeyRound size={12} />
                <span>主键</span>
                <code>{rule.primaryKeys.join(' + ')}</code>
              </span>
            )}
            <span className="mon-meta-pill">
              <Layers size={12} />
              <span>规则口径</span>
              <strong>{summarizeRuleConfig(rule)}</strong>
            </span>
            {resultDetail && (
              <span className="mon-meta-pill muted-pill">
                <Clock size={12} />
                <span>执行于 {formatTime(resultDetail.executedAt)}（{resultDetail.elapsedMs}ms · 批次 #{resultDetail.runId}）</span>
              </span>
            )}
            {snapshots.length > 0 && (
              <span className="mon-meta-pill muted-pill">
                <Database size={12} />
                <span>
                  快照：{snapshots.map((s) => `${s.datasetName || s.sparkTable}(${s.action === 'reused' ? '复用' : '刷新'})`).join(' · ')}
                </span>
              </span>
            )}
          </section>

          {/* Historical Snapshot Banner */}
          {isHistoricalSnapshot && resultDetail && latestResultId != null && (
            <div className="mon-history-banner" role="status">
              <div className="mon-history-banner-left">
                <History size={15} />
                <span>
                  当前正在查看<strong>历史执行快照</strong>（执行时间：{formatTime(resultDetail.executedAt)} · 批次 #{resultDetail.runId}）
                </span>
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => selectSnapshot(latestResultId)}
              >
                切回最新结果
              </button>
            </div>
          )}

          {error && <div className="mon-inline-err" role="alert">{error}</div>}

          {/* Content Area */}
          {loadingDetail && !resultDetail ? (
            <div className="mon-card" style={{ padding: 56, alignItems: 'center' }}>
              <Loader2 size={22} className="spin muted" />
              <div className="small muted">正在加载监控结果与异常明细…</div>
            </div>
          ) : !resultDetail ? (
            <div className="mon-empty" style={{ padding: '56px 24px' }}>
              <Activity size={30} />
              <div style={{ fontSize: 15, fontWeight: 600, color: '#0f172a' }}>该规则尚未执行过监控</div>
              <div className="small muted">点击下方按钮立即运行一次规则，采集 KPI 指标、趋势图表与异常明细样本。</div>
              <button
                type="button"
                className="btn primary"
                disabled={isRunning}
                onClick={() => { void triggerRun(false) }}
              >
                {isRunning ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                立即执行此规则
              </button>
            </div>
          ) : resultDetail.status === 'error' ? (
            <>
              <div className="mon-card mon-error-panel">
                <div className="mon-error-panel-head">
                  <ShieldAlert size={18} />
                  <div>
                    <div className="mon-error-panel-title">本次执行失败</div>
                    <div className="small muted">执行时间：{formatTime(resultDetail.executedAt)} · 引擎：{resultDetail.engineUsed === 'spark_local' ? 'Spark Local' : '观远 Spark'}</div>
                  </div>
                  <div className="mon-actions" style={{ marginLeft: 'auto' }}>
                    <button type="button" className="btn" onClick={() => { void openSql(resultDetail.engineUsed) }}>
                      <Code2 size={13} />查看 Spark SQL
                    </button>
                    <button type="button" className="btn primary" disabled={isRunning} onClick={() => { void triggerRun(false) }}>
                      <Play size={13} />重新执行
                    </button>
                  </div>
                </div>
                <pre className="mon-error-pre">{resultDetail.error || '未知执行错误'}</pre>
              </div>

              {trendPoints.length > 0 && (
                <div className="mon-card">
                  <div className="mon-card-head">
                    <h2>历史有效执行趋势</h2>
                    <span className="mon-card-note">点击任意历史节点可回溯查看过往正常结果</span>
                  </div>
                  <TrendAreaChart
                    points={trendPoints}
                    activeKey={String(resultDetail.id)}
                    onSelect={(pt) => selectSnapshot(Number(pt.key))}
                  />
                </div>
              )}
            </>
          ) : (
            <div className={'mon-dashboard-content' + (loadingDetail ? ' is-loading' : '')}>
              <ResultAnalyticsView
                result={resultDetail}
                delta={currentDelta}
                trendPoints={trendPoints}
                activeResultKey={String(resultDetail.id)}
                chartFilter={chartFilter}
                effectiveThresholds={resultDetail.effectiveThresholds ?? rule.effectiveThresholds}
                onToggleFilter={toggleChartFilter}
                onSelectHistory={(pt) => selectSnapshot(Number(pt.key))}
              />

              <section className="mon-card">
                <div className="mon-card-head">
                  <h2>
                    异常明细探查
                    {resultDetail.status === 'observed' ? (
                      resultDetail.anomalyRows > 0 ? (
                        <span className="mon-badge suspected"><Eye size={11} />疑似异常 · 仅观察（已保留明细）</span>
                      ) : (
                        <span className="mon-badge passed"><CheckCircle2 size={11} />正常 · 无异常</span>
                      )
                    ) : resultDetail.status === 'passed' ? (
                      resultDetail.anomalyRows > 0 && isRatioMod ? (
                        <span className="mon-badge low"><CheckCircle2 size={11} />轻微 · 低于异常阈值（已保留明细）</span>
                      ) : (
                        <span className="mon-badge passed"><CheckCircle2 size={11} />全部通过</span>
                      )
                    ) : null}
                  </h2>
                  <span className="mon-card-note">
                    {chartFilter
                      ? `已联动筛选「${chartFilter.label}: ${chartFilter.key}」· 点击图表同项或清除芯片可还原`
                      : '支持关键词检索、分类芯片筛选、图表点击联动与 CSV 导出'}
                  </span>
                </div>
                <DetailGrid
                  key={resultDetail.id}
                  result={resultDetail}
                  csvFileBaseName={`${rule.name}_${resultDetail.id}`}
                  specialChars={specialChars}
                  externalFilter={externalFilter}
                  onClearExternalFilter={() => setChartFilter(null)}
                  height={480}
                  onOpenSql={() => { void openSql(resultDetail.engineUsed) }}
                />
              </section>
            </div>
          )}
        </div>
      </main>

      {sqlModal && (
        <SqlPreviewModal
          title={`${rule.name} · 底层 Spark SQL`}
          engine={sqlModal.preview.engine}
          summarySql={sqlModal.preview.summarySql}
          detailSql={sqlModal.preview.detailSql}
          extraSqls={sqlModal.preview.extraSqls}
          switchingEngine={sqlModal.loading}
          onSwitchEngine={async (nextEngine) => {
            setSqlModal((m) => (m ? { ...m, loading: true } : null))
            try {
              const next = await api.previewMonitorSql({
                module: rule.module,
                tableId: rule.tableId,
                engineOverride: nextEngine,
                config: rule.config,
              })
              setSqlModal({ preview: next, loading: false })
              return next
            } catch (e) {
              setError(errorText(e))
              setSqlModal((m) => (m ? { ...m, loading: false } : null))
              return null
            }
          }}
          onClose={() => setSqlModal(null)}
        />
      )}
    </div>
  )
}
