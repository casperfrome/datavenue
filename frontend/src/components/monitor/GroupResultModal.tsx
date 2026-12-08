import {
  Activity,
  CheckCircle2,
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
  ShieldAlert,
  Table2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type MonitorEngine,
  type MonitorGroupCheck,
  type MonitorGroupResultDetail,
  type MonitorRuleHistoryItem,
  type MonitorSpecialChar,
  type MonitorSqlPreview,
} from '../../api'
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
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import SqlPreviewModal from './SqlPreviewModal'

export interface GroupResultModalRequest {
  checks?: MonitorGroupCheck[]
  checkId?: number
  resultId?: number | null
  initialFilter?: ChartFilterSelection | null
}

export default function GroupResultModal({
  request,
  specialChars,
  running = false,
  onTriggerRunCheck,
  onClose,
}: {
  request: GroupResultModalRequest
  specialChars: MonitorSpecialChar[]
  running?: boolean
  onTriggerRunCheck?: (groupId: number, checkId: number) => Promise<void> | void
  onClose: () => void
}) {
  const checks = request.checks ?? []
  const [activeCheckId, setActiveCheckId] = useState<number | null>(
    request.checkId ?? checks[0]?.id ?? null,
  )
  const [selectedResultId, setSelectedResultId] = useState<number | null>(request.resultId ?? null)
  const [history, setHistory] = useState<MonitorRuleHistoryItem[]>([])
  const [resultDetail, setResultDetail] = useState<MonitorGroupResultDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [chartFilter, setChartFilter] = useState<ChartFilterSelection | null>(request.initialFilter ?? null)
  const [sqlModal, setSqlModal] = useState<{ preview: MonitorSqlPreview; loading?: boolean } | null>(null)
  const seqRef = useRef(0)

  const activeCheck = useMemo(
    () => (activeCheckId != null ? checks.find((c) => c.id === activeCheckId) ?? null : null),
    [checks, activeCheckId],
  )

  const loadSnapshot = useCallback(async (resId: number | null, cid: number | null) => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    try {
      let resolvedCheckId = cid
      let detail: MonitorGroupResultDetail | null = null
      let hist: MonitorRuleHistoryItem[] = []

      if (resId != null) {
        detail = await api.monitorGroupResult(resId)
        if (seq !== seqRef.current) return
        resolvedCheckId = detail.checkId
        hist = await api.monitorGroupCheckHistory(resolvedCheckId, 30)
      } else if (resolvedCheckId != null) {
        hist = await api.monitorGroupCheckHistory(resolvedCheckId, 30)
        if (seq !== seqRef.current) return
        const latestId = hist[0]?.id ?? null
        if (latestId != null) {
          detail = await api.monitorGroupResult(latestId)
        }
      }
      if (seq !== seqRef.current) return
      setHistory(hist)
      setResultDetail(detail)
      setSelectedResultId(detail?.id ?? null)
      if (resolvedCheckId != null && activeCheckId == null) {
        setActiveCheckId(resolvedCheckId)
      }
    } catch (e) {
      if (seq !== seqRef.current) return
      setError(errorText(e))
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [activeCheckId])

  useEffect(() => {
    void loadSnapshot(selectedResultId, activeCheckId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCheckId])

  const switchCheck = (nextCheckId: number) => {
    if (nextCheckId === activeCheckId) return
    const next = checks.find((c) => c.id === nextCheckId)
    setChartFilter(null)
    setActiveCheckId(nextCheckId)
    setSelectedResultId(next?.latestResult?.resultId ?? null)
  }

  const selectHistorySnapshot = (nextResultId: number) => {
    if (nextResultId === selectedResultId && resultDetail?.id === nextResultId) return
    setChartFilter(null)
    setSelectedResultId(nextResultId)
    void loadSnapshot(nextResultId, activeCheckId)
  }

  const openSql = async (engine?: MonitorEngine) => {
    if (activeCheck) {
      setError(null)
      try {
        const preview = await api.previewMonitorGroupSql({
          groupId: activeCheck.groupId,
          groupTableId: activeCheck.groupTableId,
          module: activeCheck.module,
          engineOverride: engine ?? resultDetail?.engineUsed ?? activeCheck.effectiveEngine,
          config: activeCheck.config,
        })
        setSqlModal({ preview })
      } catch (e) {
        setError(errorText(e))
      }
      return
    }
    if (resultDetail) {
      setSqlModal({
        preview: {
          engine: resultDetail.engineUsed,
          datasetIds: [resultDetail.datasetId],
          summarySql: resultDetail.summarySql,
          detailSql: resultDetail.detailSql,
          extraSqls: {},
          meta: {},
        },
      })
    }
  }

  const currentDelta = useMemo(() => {
    if (!resultDetail || resultDetail.status === 'error') return null
    const idx = history.findIndex((h) => h.id === resultDetail.id)
    if (idx === -1) return null
    for (let i = idx + 1; i < history.length; i += 1) {
      if (history[i].status !== 'error') {
        return resultDetail.anomalyRows - history[i].anomalyRows
      }
    }
    return null
  }, [resultDetail, history])

  const modKey = activeCheck?.module ?? resultDetail?.module
  const isRatioMod = isRatioModule(modKey)
  const activeKind = resolveAnomalyKind(
    modKey,
    resultDetail?.anomalyKind ?? activeCheck?.anomalyKind,
    activeCheck?.config,
  )
  const isSuspectedCheck = activeKind === 'suspected'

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
          severity: isSuspectedCheck
            ? classifySuspectedSeverity(h.anomalyRows)
            : isRatioMod && h.severity && h.severity !== 'error'
              ? h.severity
              : null,
          sub: h.engineUsed === 'spark_local' ? 'Spark Local' : '观远 Spark',
        })),
    [history, isRatioMod, isSuspectedCheck],
  )

  const externalFilter = useMemo(
    () => buildDetailExternalFilter(chartFilter, resultDetail),
    [chartFilter, resultDetail],
  )

  const toggleChartFilter = useCallback((source: 'primary' | 'secondary', label: string, key: string) => {
    setChartFilter((cur) => (cur && cur.source === source && cur.key === key ? null : { source, label, key }))
  }, [])

  const modMeta = modKey ? MODULE_META[modKey] : null
  const ModIcon = modMeta?.icon ?? Layers
  const title = activeCheck?.name ?? resultDetail?.checkName ?? '校验结果详情'
  const snapshots = Object.values(resultDetail?.snapshotInfo || {})
  const latestResultId = history[0]?.id ?? null
  const isHistoricalSnapshot = resultDetail != null && latestResultId != null && resultDetail.id !== latestResultId
  const activeSeverity = isSuspectedCheck || isRatioMod
    ? (resultDetail?.severity ?? activeCheck?.latestResult?.severity ?? null)
    : null

  return (
    <>
      <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
        <ModalDialog
          className="mon-modal mon-modal-drawer"
          minWidth={560}
          minHeight={360}
          aria-label={`监控组校验结果：${title}`}
        >
          <div className="mon-modal-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <ModIcon size={16} style={{ color: 'var(--mon-primary)', flex: 'none' }} />
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 200, flexWrap: 'wrap' }}>
              <h3 style={{ flex: 'none', maxWidth: '100%' }}>{title}</h3>
              <AnomalyKindBadge kind={activeKind} module={modKey} />
              <StatusBadge status={resultDetail?.status ?? activeCheck?.latestResult?.status} severity={activeSeverity} />
              {modMeta && <span className="tag">{modMeta.title}</span>}
            </div>
            <div className="mon-actions">
              {history.length > 0 && (
                <label className="mon-history-picker" title="切换历史执行快照">
                  <History size={12} />
                  <select
                    value={selectedResultId ?? ''}
                    onChange={(e) => {
                      const id = Number(e.target.value)
                      if (Number.isFinite(id) && id > 0) selectHistorySnapshot(id)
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
              {(activeCheck || resultDetail) && (
                <button type="button" className="btn" onClick={() => { void openSql() }}>
                  <Code2 size={12} />SQL
                </button>
              )}
              {resultDetail && resultDetail.detailRows.length > 0 && (
                <a className="btn" href={`/api/monitor/group-results/${resultDetail.id}/csv`} download>
                  <Download size={12} />导出 CSV
                </a>
              )}
              {activeCheck && onTriggerRunCheck && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={running}
                  onClick={() => { void onTriggerRunCheck(activeCheck.groupId, activeCheck.id) }}
                >
                  {running ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                  重跑单项
                </button>
              )}
              <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭结果窗口">
                <X size={16} />
              </button>
            </div>
          </div>

          <div className="mon-modal-body" style={{ background: 'var(--mon-canvas)', gap: 14 }}>
            {/* Sibling check tabs when cell/table contains multiple checks */}
            {checks.length > 1 && (
              <div className="mon-chip-row" role="tablist" aria-label="切换校验项">
                {checks.map((c) => {
                  const lr = c.latestResult
                  const st = lr?.status
                  const ck = resolveAnomalyKind(c.module, c.anomalyKind, c.config)
                  const kindPrefix = c.module !== 'primary_key' ? (ck === 'suspected' ? '[疑似] ' : '[明确] ') : ''
                  const tabSuffix = st === 'error'
                    ? ' !'
                    : lr && isRatioModule(c.module)
                      ? ` · ${formatRatioText(lr.anomalyRows, lr.totalRows, lr.anomalyRate)}`
                      : st === 'observed'
                        ? ((lr?.anomalyRows ?? 0) > 0 ? ` (${lr?.anomalyRows})` : ' ✓')
                        : st === 'anomaly'
                          ? ` (${lr?.anomalyRows})`
                          : st === 'passed'
                            ? ' ✓'
                            : ''
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="tab"
                      aria-selected={c.id === activeCheckId}
                      className={'mon-filter-chip' + (c.id === activeCheckId ? ' on' : '')}
                      onClick={() => switchCheck(c.id)}
                    >
                      {kindPrefix}{c.fieldName ? `${c.fieldName} · ` : ''}{c.name}{tabSuffix}
                    </button>
                  )
                })}
              </div>
            )}

            {/* Metadata strip */}
            {(activeCheck || resultDetail) && (
              <div className="mon-meta-strip">
                <EngineBadge engine={resultDetail?.engineUsed ?? activeCheck?.effectiveEngine ?? 'spark_local'} />
                <span className="mon-meta-pill">
                  <Table2 size={12} />
                  <span>被监控表</span>
                  <strong>{activeCheck?.datasetName ?? resultDetail?.datasetName}</strong>
                  {(activeCheck?.tableDescription || resultDetail?.tableDescription) && (
                    <span
                      className="mon-table-desc-inline"
                      title={activeCheck?.tableDescription || resultDetail?.tableDescription}
                    >
                      {activeCheck?.tableDescription || resultDetail?.tableDescription}
                    </span>
                  )}
                </span>
                {activeCheck && activeCheck.primaryKeys.length > 0 && (
                  <span className="mon-meta-pill">
                    <KeyRound size={12} />
                    <span>主键</span>
                    <code>{activeCheck.primaryKeys.join(' + ')}</code>
                  </span>
                )}
                {activeCheck && (
                  <span className="mon-meta-pill">
                    <Layers size={12} />
                    <span>校验口径</span>
                    <strong>{summarizeRuleConfig(activeCheck)}</strong>
                  </span>
                )}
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
              </div>
            )}

            {isHistoricalSnapshot && resultDetail && latestResultId != null && (
              <div className="mon-history-banner" role="status">
                <div className="mon-history-banner-left">
                  <History size={14} />
                  <span>当前正在查看历史快照（{formatTime(resultDetail.executedAt)} · 批次 #{resultDetail.runId}）</span>
                </div>
                <button type="button" className="btn" onClick={() => selectHistorySnapshot(latestResultId)}>
                  切回最新结果
                </button>
              </div>
            )}

            {error && <div className="mon-inline-err" role="alert">{error}</div>}

            {loading && !resultDetail ? (
              <div className="mon-card" style={{ padding: 48, alignItems: 'center' }}>
                <Loader2 size={20} className="spin muted" />
                <div className="small muted">正在加载校验结果与异常明细…</div>
              </div>
            ) : !resultDetail ? (
              <div className="mon-empty" style={{ padding: '44px 24px' }}>
                <Activity size={26} />
                <div style={{ fontWeight: 600, color: 'var(--mon-ink)' }}>该校验项尚未执行</div>
                <div className="small muted">点击右上角「重跑单项」或执行整个监控组即可生成指标图表与异常明细。</div>
              </div>
            ) : resultDetail.status === 'error' ? (
              <>
                <div className="mon-card mon-error-panel">
                  <div className="mon-error-panel-head">
                    <ShieldAlert size={18} />
                    <div>
                      <div className="mon-error-panel-title">本次校验执行失败</div>
                      <div className="small muted">执行时间：{formatTime(resultDetail.executedAt)}</div>
                    </div>
                  </div>
                  <pre className="mon-error-pre">{resultDetail.error || '未知执行错误'}</pre>
                </div>
                {trendPoints.length > 0 && (
                  <div className="mon-card">
                    <div className="mon-card-head">
                      <h2>历史有效执行趋势</h2>
                      <span className="mon-card-note">点击历史节点可回溯查看过往结果</span>
                    </div>
                    <TrendAreaChart
                      points={trendPoints}
                      activeKey={String(resultDetail.id)}
                      onSelect={(pt) => selectHistorySnapshot(Number(pt.key))}
                    />
                  </div>
                )}
              </>
            ) : (
              <div className={'mon-dashboard-content' + (loading ? ' is-loading' : '')}>
                <ResultAnalyticsView
                  result={resultDetail}
                  delta={currentDelta}
                  trendPoints={trendPoints}
                  activeResultKey={String(resultDetail.id)}
                  chartFilter={chartFilter}
                  effectiveThresholds={resultDetail.effectiveThresholds ?? activeCheck?.effectiveThresholds}
                  onToggleFilter={toggleChartFilter}
                  onSelectHistory={(pt) => selectHistorySnapshot(Number(pt.key))}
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
                        ? `已联动筛选「${chartFilter.label}: ${chartFilter.key}」· 点击清除芯片可还原`
                        : '支持关键词检索、分类芯片筛选、图表点击联动与 CSV 导出'}
                    </span>
                  </div>
                  <DetailGrid
                    key={resultDetail.id}
                    result={resultDetail}
                    csvFileBaseName={`${title}_${resultDetail.id}`}
                    specialChars={specialChars}
                    externalFilter={externalFilter}
                    onClearExternalFilter={() => setChartFilter(null)}
                    height={380}
                    onOpenSql={() => { void openSql(resultDetail.engineUsed) }}
                  />
                </section>
              </div>
            )}
          </div>
        </ModalDialog>
      </ModalBackdrop>

      {sqlModal && (
        <SqlPreviewModal
          title={`${title} · 底层 Spark SQL`}
          engine={sqlModal.preview.engine}
          summarySql={sqlModal.preview.summarySql}
          detailSql={sqlModal.preview.detailSql}
          extraSqls={sqlModal.preview.extraSqls}
          switchingEngine={sqlModal.loading}
          onSwitchEngine={activeCheck ? async (nextEngine) => {
            setSqlModal((m) => (m ? { ...m, loading: true } : null))
            try {
              const next = await api.previewMonitorGroupSql({
                groupId: activeCheck.groupId,
                groupTableId: activeCheck.groupTableId,
                module: activeCheck.module,
                engineOverride: nextEngine,
                config: activeCheck.config,
              })
              setSqlModal({ preview: next, loading: false })
              return next
            } catch (e) {
              setError(errorText(e))
              setSqlModal((m) => (m ? { ...m, loading: false } : null))
              return null
            }
          } : undefined}
          onClose={() => setSqlModal(null)}
        />
      )}
    </>
  )
}
