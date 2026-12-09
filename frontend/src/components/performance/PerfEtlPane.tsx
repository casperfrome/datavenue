import {
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Gauge,
  History,
  Loader2,
  Pencil,
  Play,
  Radar,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  TriangleAlert,
  User,
  X,
  Zap,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  api,
  errorText,
  type PerfAuditHistory,
  type PerfDownstreamInfo,
  type PerfEtlDetail,
  type PerfInputReadiness,
  type PerfOnlineHistory,
  type PerfOwnerInfo,
  type PerfRunDetail,
} from '../../api'
import PerfHoverTip from './PerfHoverTip'
import PerfOwnerEditModal from './PerfOwnerEditModal'
import PerfReportView from './PerfReportView'
import {
  fmtTimeFull,
  fmtTimeShort,
  formatWritebackTooltip,
  formatWritebackTypeSummary,
  ownerStatusMeta,
} from './perfFormat'

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 19).replace('T', ' ')
}

function fmtRows(n: number | null | undefined): string {
  if (n == null) return '—'
  return n.toLocaleString()
}

const PREPARE_CONCURRENCY_STORE = 'dv.perf.prepare.concurrency.v1'

function loadPrepareConcurrency(): number {
  try {
    const raw = Number(localStorage.getItem(PREPARE_CONCURRENCY_STORE))
    if (Number.isInteger(raw) && raw >= 1 && raw <= 5) return raw
  } catch {
    // ignore storage errors
  }
  return 3
}

export interface PerfPrepareOutcome {
  ok: boolean
  datasetId: string
  datasetName: string
  sourceType?: 'monitor_full' | 'sample' | 'missing'
  rowCount?: number
  error?: string
}

export interface PerfTabMetaUpdate {
  title?: string
  dirPath?: string
  busy: boolean
}

interface Props {
  flowId: string
  fallbackTitle: string
  hidden: boolean
  pageActive: boolean
  refreshSeq: number
  requestedRun?: { runId: number; seq: number }
  inputsChanged?: { datasetId: string; seq: number }
  preparingIds: Set<string>
  onPrepareInput: (
    inp: PerfInputReadiness,
    mode: 'full' | 'sample',
    opts?: {
      sampleLimit?: number
      filterSql?: string
      forceRefresh?: boolean
      silent?: boolean
      skipRefresh?: boolean
    },
  ) => Promise<PerfPrepareOutcome>
  onBatchInputsChanged: () => void
  onOpenSampleModal: (inp: PerfInputReadiness) => void
  onTabMeta: (flowId: string, meta: PerfTabMetaUpdate) => void
  onDataChanged: () => void
}

export default function PerfEtlPane({
  flowId,
  fallbackTitle,
  hidden,
  pageActive,
  refreshSeq,
  requestedRun,
  inputsChanged,
  preparingIds,
  onPrepareInput,
  onBatchInputsChanged,
  onOpenSampleModal,
  onTabMeta,
  onDataChanged,
}: Props) {
  const [detail, setDetail] = useState<PerfEtlDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(true)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [activeRunId, setActiveRunId] = useState<number | null>(requestedRun?.runId ?? null)
  const [activeRun, setActiveRun] = useState<PerfRunDetail | null>(null)
  const [onlineHistory, setOnlineHistory] = useState<PerfOnlineHistory | null>(null)
  const [refreshingOnline, setRefreshingOnline] = useState(false)
  const [probing, setProbing] = useState(false)
  const [downstream, setDownstream] = useState<PerfDownstreamInfo | null>(null)
  const [checkingDownstream, setCheckingDownstream] = useState(false)
  const [auditHistory, setAuditHistory] = useState<PerfAuditHistory | null>(null)
  const [auditLoading, setAuditLoading] = useState(false)
  const [showHeaderAuditDrawer, setShowHeaderAuditDrawer] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null)
  const [startingMode, setStartingMode] = useState<'explain' | 'profile' | null>(null)
  const [ownerModalOpen, setOwnerModalOpen] = useState(false)
  const [showInputsPanel, setShowInputsPanel] = useState(false)
  const inputsTouchedRef = useRef(false)
  const [prepareConcurrency, setPrepareConcurrency] = useState<number>(loadPrepareConcurrency)
  const [batchPrep, setBatchPrep] = useState<{
    total: number
    done: number
    succeeded: number
    failed: number
    concurrency: number
  } | null>(null)

  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  const runSeqRef = useRef(0)
  const auditSeqRef = useRef(0)
  const detailRef = useRef<PerfEtlDetail | null>(null)
  const activeRunIdRef = useRef<number | null>(activeRunId)
  const lastRefreshSeqRef = useRef(refreshSeq)
  const lastRequestedRunSeqRef = useRef(requestedRun?.seq ?? 0)
  const initialRequestedRunIdRef = useRef<number | null>(requestedRun?.runId ?? null)
  const lastInputsSeqRef = useRef(inputsChanged?.seq ?? 0)

  useEffect(() => {
    detailRef.current = detail
  }, [detail])

  useEffect(() => {
    activeRunIdRef.current = activeRunId
  }, [activeRunId])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadRunDetail = useCallback(async (runId: number) => {
    const seq = ++runSeqRef.current
    try {
      const r = await api.perfRunDetail(runId)
      if (!mountedRef.current || seq !== runSeqRef.current) return null
      setActiveRun(r)
      return r
    } catch (e) {
      if (mountedRef.current && seq === runSeqRef.current) {
        setNotice({ kind: 'err', text: `读取分析报告失败：${errorText(e)}` })
      }
      return null
    }
  }, [])

  const loadAuditHistory = useCallback(
    async (forceRefresh = false) => {
      const seq = ++auditSeqRef.current
      setAuditLoading(true)
      try {
        const res = await api.perfEtlAuditHistory(flowId, forceRefresh)
        if (!mountedRef.current || seq !== auditSeqRef.current) return
        setAuditHistory(res)
      } catch (e) {
        if (!mountedRef.current || seq !== auditSeqRef.current) return
        setAuditHistory({
          available: false,
          flowId,
          retentionDays: 60,
          totalCount: 0,
          latest: null,
          records: [],
          cached: false,
          fetchedAt: null,
          error: `查询最近修改记录失败：${errorText(e)}`,
        })
      } finally {
        if (mountedRef.current && seq === auditSeqRef.current) {
          setAuditLoading(false)
        }
      }
    },
    [flowId],
  )

  const loadDetail = useCallback(
    async (opts: { refresh?: boolean; preferredRunId?: number | null; preserveRun?: boolean } = {}) => {
      const { refresh = false, preferredRunId = null, preserveRun = false } = opts
      const seq = ++loadSeqRef.current
      if (!preserveRun) {
        setDetailLoading(true)
        setDetailError(null)
        setOnlineHistory(null)
      }
      try {
        const d = await api.perfEtlDetail(flowId, refresh)
        if (!mountedRef.current || seq !== loadSeqRef.current) return
        setDetail(d)
        if (d.downstream) setDownstream(d.downstream)
        if (!preserveRun) {
          // Non-blocking async lookup of recent ETL save/edit audit log (1h + utime cached)
          void loadAuditHistory(refresh)
        }
        if (!inputsTouchedRef.current) {
          setShowInputsPanel(d.runs.length === 0 && d.inputs.length > 0)
        }
        setDetailError(null)
        const currentRunId = activeRunIdRef.current
        if (preserveRun && currentRunId != null && d.runs.some((r) => r.id === currentRunId)) {
          return
        }
        const targetRunId =
          preferredRunId != null && d.runs.some((r) => r.id === preferredRunId)
            ? preferredRunId
            : preferredRunId ?? (d.runs.length > 0 ? d.runs[0].id : null)
        if (targetRunId != null) {
          setActiveRunId(targetRunId)
          await loadRunDetail(targetRunId)
        } else {
          setActiveRunId(null)
          setActiveRun(null)
        }
      } catch (e) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return
        const msg = `加载 ETL 详情失败：${errorText(e)}`
        if (!detailRef.current) {
          setDetailError(msg)
        } else {
          setNotice({ kind: 'err', text: msg })
        }
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current && !preserveRun) {
          setDetailLoading(false)
        }
      }
    },
    [flowId, loadRunDetail, loadAuditHistory],
  )

  // Initial load on mount
  useEffect(() => {
    const preferredRunId = initialRequestedRunIdRef.current
    initialRequestedRunIdRef.current = null
    void loadDetail({ refresh: false, preferredRunId })
  }, [loadDetail])

  // Trigger refresh from tab context menu
  useEffect(() => {
    if (refreshSeq === lastRefreshSeqRef.current) return
    lastRefreshSeqRef.current = refreshSeq
    void loadDetail({ refresh: true })
  }, [refreshSeq, loadDetail])

  // Jump to a specific historical run requested from Overview
  useEffect(() => {
    if (!requestedRun || requestedRun.seq === lastRequestedRunSeqRef.current) return
    lastRequestedRunSeqRef.current = requestedRun.seq
    setActiveRunId(requestedRun.runId)
    void loadRunDetail(requestedRun.runId)
  }, [requestedRun, loadRunDetail])

  // Refresh input readiness silently when an upstream dataset finishes preparing
  useEffect(() => {
    if (!inputsChanged || inputsChanged.seq === lastInputsSeqRef.current) return
    lastInputsSeqRef.current = inputsChanged.seq
    const cur = detailRef.current
    if (!cur) return
    if (inputsChanged.datasetId === '*' || cur.inputs.some((i) => i.datasetId === inputsChanged.datasetId)) {
      void loadDetail({ refresh: false, preserveRun: true })
    }
  }, [inputsChanged, loadDetail])

  // Report busy/title state up to the tab bar
  const isRunActive = activeRun?.status === 'running'
  const busy = detailLoading || Boolean(isRunActive) || startingMode !== null
  useEffect(() => {
    onTabMeta(flowId, {
      title: detail?.name,
      dirPath: detail?.dirPath,
      busy,
    })
  }, [flowId, detail?.name, detail?.dirPath, busy, onTabMeta])

  // Poll active analysis run while running (continues even when switched to another ETL tab)
  useEffect(() => {
    if (!pageActive || !isRunActive || !activeRunId) return
    const timer = setInterval(async () => {
      const r = await loadRunDetail(activeRunId)
      if (r && r.status !== 'running' && mountedRef.current) {
        onDataChanged()
        const d = await api.perfEtlDetail(flowId, false).catch(() => null)
        if (d && mountedRef.current) setDetail(d)
      }
    }, 1200)
    return () => clearInterval(timer)
  }, [pageActive, isRunActive, activeRunId, loadRunDetail, onDataChanged, flowId])

  const updateConcurrency = (val: number) => {
    const clamped = Math.max(1, Math.min(5, Math.round(val) || 3))
    setPrepareConcurrency(clamped)
    try {
      localStorage.setItem(PREPARE_CONCURRENCY_STORE, String(clamped))
    } catch {
      // ignore storage errors
    }
  }

  const handlePrepareAllMissing = async () => {
    if (!detail || batchPrep) return
    const missing = detail.inputs.filter((i) => i.sourceType === 'missing')
    if (missing.length === 0) return

    const workers = Math.max(1, Math.min(prepareConcurrency, missing.length))
    setNotice(null)
    setBatchPrep({ total: missing.length, done: 0, succeeded: 0, failed: 0, concurrency: workers })

    let cursor = 0
    let succeeded = 0
    let failed = 0
    let sampled = 0
    const failedItems: string[] = []

    const worker = async () => {
      while (true) {
        const idx = cursor++
        if (idx >= missing.length) break
        const inp = missing[idx]
        const mode: 'full' | 'sample' = inp.exceedsFullLimit ? 'sample' : 'full'
        const outcome = await onPrepareInput(inp, mode, {
          sampleLimit: 5000,
          silent: true,
          skipRefresh: true,
        })
        if (outcome.ok) {
          succeeded++
          if (outcome.sourceType === 'sample') sampled++
          if (mountedRef.current) {
            setDetail((prev) => {
              if (!prev) return prev
              const nextInputs = prev.inputs.map((item) =>
                item.datasetId === inp.datasetId
                  ? {
                      ...item,
                      sourceType: outcome.sourceType ?? (mode === 'full' ? 'monitor_full' : 'sample'),
                      localRowCount: outcome.rowCount ?? item.localRowCount,
                    }
                  : item,
              )
              return {
                ...prev,
                inputs: nextInputs,
                allInputsReady: nextInputs.every((item) => item.sourceType !== 'missing'),
              }
            })
          }
        } else {
          failed++
          failedItems.push(`${outcome.datasetName}（${outcome.error || '未知错误'}）`)
        }
        if (mountedRef.current) {
          setBatchPrep((prev) =>
            prev
              ? {
                  ...prev,
                  done: prev.done + 1,
                  succeeded,
                  failed,
                }
              : null,
          )
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: workers }, () => worker()))
    } finally {
      if (mountedRef.current) {
        setBatchPrep(null)
        if (failed === 0) {
          setNotice({
            kind: 'ok',
            text: `批量准备完成（并发 ${workers}）：共就绪 ${succeeded} 张表${sampled > 0 ? `（含 ${sampled} 张大表抽样）` : ''}，可直接运行「实跑深度剖析」。`,
          })
        } else {
          const previewErrs = failedItems.slice(0, 3).join('；')
          const more = failedItems.length > 3 ? ` 等 ${failedItems.length} 张` : ''
          setNotice({
            kind: succeeded > 0 ? 'info' : 'err',
            text: `批量准备结束（并发 ${workers}）：成功 ${succeeded} 张，失败 ${failed} 张 — ${previewErrs}${more}`,
          })
        }
        onBatchInputsChanged()
        void loadDetail({ refresh: false, preserveRun: true })
      }
    }
  }

  const handleStartAnalysis = async (mode: 'explain' | 'profile') => {
    if (mode === 'profile' && detail && !detail.allInputsReady) {
      setShowInputsPanel(true)
      setNotice({
        kind: 'err',
        text: '实跑深度剖析需要全部输入表在本地 Spark 就绪，请先在下方点击「一键准备全部缺失表」或逐表同步/抽样。',
      })
      return
    }
    setStartingMode(mode)
    setNotice(null)
    try {
      const r = await api.perfStartRun({
        flowId,
        mode,
        includeOnlineHistory: true,
      })
      if (!mountedRef.current) return
      setActiveRunId(r.id)
      setActiveRun(r)
      setOnlineHistory(null)
      onDataChanged()
    } catch (e) {
      if (mountedRef.current) setNotice({ kind: 'err', text: `启动性能分析失败：${errorText(e)}` })
    } finally {
      if (mountedRef.current) setStartingMode(null)
    }
  }

  const handleRefreshOnline = async () => {
    setRefreshingOnline(true)
    try {
      const hist = await api.perfOnlineHistory(flowId, 14, true)
      if (mountedRef.current) setOnlineHistory(hist)
    } catch (e) {
      if (mountedRef.current) setNotice({ kind: 'err', text: `刷新线上耗时失败：${errorText(e)}` })
    } finally {
      if (mountedRef.current) setRefreshingOnline(false)
    }
  }

  const handleRunProbes = async (probeIds: string[], forceRefresh: boolean) => {
    if (!activeRun || activeRun.status !== 'done') return
    setProbing(true)
    setNotice(null)
    try {
      const updated = await api.perfRunProbes(activeRun.id, { probeIds, forceRefresh })
      if (!mountedRef.current) return
      setActiveRun(updated)
      onDataChanged()
      const okCnt = (updated.probeResults || []).filter((r) => r.status === 'ok').length
      const errCnt = (updated.probeResults || []).filter((r) => r.status === 'error').length
      setNotice({
        kind: errCnt > 0 && okCnt === 0 ? 'err' : 'ok',
        text: `线上只读轻探针完成：成功 ${okCnt} 项${errCnt > 0 ? `，失败 ${errCnt} 项` : ''}，已按实测分布重算健康分（当前 ${updated.riskScore} 分）。`,
      })
    } catch (e) {
      if (mountedRef.current) setNotice({ kind: 'err', text: `运行线上探针失败：${errorText(e)}` })
    } finally {
      if (mountedRef.current) setProbing(false)
    }
  }

  const handleDeleteRun = async (runId: number) => {
    if (!window.confirm(`确定删除性能分析报告 #${runId} 吗？`)) return
    try {
      await api.perfDeleteRun(runId)
      await loadDetail({ refresh: false })
      onDataChanged()
    } catch (e) {
      setNotice({ kind: 'err', text: `删除报告失败：${errorText(e)}` })
    }
  }

  const handleCheckDownstream = async (force = false) => {
    setCheckingDownstream(true)
    try {
      const res = await api.perfEtlDownstream(flowId, force)
      if (!mountedRef.current) return
      if (res.error && !res.cardVerified) {
        setNotice({ kind: 'err', text: res.error })
      } else {
        setDownstream(res)
        onDataChanged()
      }
    } catch (e) {
      if (mountedRef.current) setNotice({ kind: 'err', text: `查询下游卡片失败：${errorText(e)}` })
    } finally {
      if (mountedRef.current) setCheckingDownstream(false)
    }
  }

  const handleToggleInputs = () => {
    inputsTouchedRef.current = true
    setShowInputsPanel((v) => !v)
  }

  const anyInputPreparing = Boolean(batchPrep) || (detail ? detail.inputs.some((i) => preparingIds.has(i.datasetId)) : false)
  const missingInputsCount = detail ? detail.inputs.filter((i) => i.sourceType === 'missing').length : 0
  const readyInputsCount = detail ? detail.inputs.length - missingInputsCount : 0
  const hasDoneRun = activeRun?.status === 'done'
  const dsInfo = downstream ?? detail?.downstream ?? null
  const effOwner: PerfOwnerInfo | null = detail?.owner ?? activeRun?.owner ?? null

  const handleOwnerCalibrated = (updated?: PerfOwnerInfo) => {
    if (updated) {
      setDetail((prev) => (prev ? { ...prev, owner: updated } : prev))
      setActiveRun((prev) => (prev ? { ...prev, owner: updated } : prev))
    }
    onDataChanged()
  }

  return (
    <div className="perf-main" hidden={hidden}>
      {notice && (
        <div className={'perf-notice ' + notice.kind}>
          <span>{notice.text}</span>
          <button type="button" className="icon-btn" style={{ width: 20, height: 20 }} onClick={() => setNotice(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {detailLoading && !detail ? (
        <div className="perf-card perf-empty-state">
          <Loader2 size={22} className="spin" />
          <div>正在加载观远 ETL「{fallbackTitle}」的节点图与输入表状态…</div>
        </div>
      ) : detailError && !detail ? (
        <div className="perf-card perf-empty-state">
          <TriangleAlert size={26} color="#dc2626" />
          <div style={{ fontWeight: 600, color: 'var(--text)' }}>加载观远 ETL「{fallbackTitle}」失败</div>
          <div className="small" style={{ color: '#991b1b', maxWidth: 560 }}>{detailError}</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
            <button type="button" className="btn primary" onClick={() => void loadDetail({ refresh: false })}>
              <RefreshCw size={12} />重试加载
            </button>
            <button type="button" className="btn" onClick={() => void loadDetail({ refresh: true })}>
              <RefreshCw size={12} />从观远强制拉取
            </button>
          </div>
        </div>
      ) : detail ? (
        <>
          {/* ETL Header Card (Slim) */}
          <div className="perf-card perf-etl-header-card">
            <div className="perf-etl-head">
              <div style={{ minWidth: 0 }}>
                <h2 className="perf-etl-title">
                  <span>{detail.name}</span>
                  {detail.version != null && <span className="perf-meta-tag">v{detail.version}</span>}
                  <span className="perf-meta-tag">{detail.summary.nodeCount} 节点</span>
                  {detail.summary.branchNodeCount > 0 && (
                    <span className="perf-pill warn">分叉复用 ×{detail.summary.branchNodeCount}</span>
                  )}
                </h2>
                <div className="perf-etl-sub">
                  <span>{detail.dirPath || '根目录'}</span>
                  <span className="perf-dot-sep">·</span>
                  <span title={`flow_id: ${detail.flowId}`}>输出：{detail.summary.outputs.map((o) => o.name).join('、') || '无'}</span>
                  {dsInfo && (
                    <>
                      <span className="perf-dot-sep">·</span>
                      <span>
                        下游 ETL <b>{dsInfo.downstreamEtlCount}</b>
                        {(dsInfo.downstreamWritebacks ?? 0) > 0 && (
                          <span
                            className="perf-wb-pill"
                            style={{ marginLeft: 5 }}
                            title={formatWritebackTooltip(
                              dsInfo.downstreamWritebacks ?? 0,
                              dsInfo.writebackTypes,
                              dsInfo.writebackTasks,
                            )}
                          >
                            回写 {dsInfo.downstreamWritebacks}
                            {formatWritebackTypeSummary(dsInfo.writebackTypes)
                              ? ` (${formatWritebackTypeSummary(dsInfo.writebackTypes)})`
                              : ''}
                          </span>
                        )}
                        {dsInfo.cardVerified ? (
                          <span
                            style={{
                              marginLeft: 5,
                              color:
                                dsInfo.downstreamEtlCount === 0 &&
                                dsInfo.downstreamCards === 0 &&
                                (dsInfo.downstreamWritebacks ?? 0) === 0
                                  ? '#dc2626'
                                  : '#166534',
                              fontWeight: 600,
                            }}
                          >
                            · 卡片 {dsInfo.downstreamCards}{dsInfo.downstreamPages ? ` (${dsInfo.downstreamPages}页)` : ''}
                          </span>
                        ) : (
                          <PerfHoverTip
                            title="核验下游 BI 卡片消费"
                            what="查询观远血缘（resource-atlas），确认当前 ETL 输出表是否被 BI 看板卡片直接引用。"
                            when="下游 ETL 为 0 时点一下，确认它是直接供看板的表还是无消费僵尸表。"
                            cost="只读查询，结果缓存 24 小时。"
                            maxWidth={300}
                          >
                            <button
                              type="button"
                              className="perf-inline-btn"
                              style={{ marginLeft: 5 }}
                              disabled={checkingDownstream}
                              onClick={() => void handleCheckDownstream(false)}
                            >
                              <Radar size={10} style={{ verticalAlign: -1, marginRight: 2 }} />
                              {checkingDownstream ? '核验中…' : '查卡片消费'}
                            </button>
                          </PerfHoverTip>
                        )}
                      </span>
                    </>
                  )}
                  <span className="perf-dot-sep">·</span>
                  <span>同步于 {fmtTime(detail.syncedAt)}</span>
                </div>
                {(effOwner || (!hasDoneRun && (auditLoading || auditHistory))) && (
                  <div className="perf-etl-owner-bar">
                    {effOwner && (
                      <>
                        <span className="perf-etl-owner-pill">
                          <User size={12} className="muted" />
                          <span>责任人：</span>
                          <b>{effOwner.displayName}</b>
                          {effOwner.guanName && effOwner.guanName !== effOwner.displayName && (
                            <span className="muted">（{effOwner.guanName}）</span>
                          )}
                        </span>
                        <span className="perf-etl-owner-pill">
                          <Building2 size={12} className="muted" />
                          {effOwner.depts.length > 0 ? (
                            <span>{effOwner.depts.map((d) => d.deptPathName || d.deptName).join('；')}</span>
                          ) : (
                            <span className={'perf-pill ' + ownerStatusMeta(effOwner.matchStatus).cls}>
                              {ownerStatusMeta(effOwner.matchStatus).label}
                            </span>
                          )}
                        </span>
                        {effOwner.title && <span className="perf-meta-tag">{effOwner.title}</span>}
                        {effOwner.supervisorName && (
                          <span className="small muted">主管：{effOwner.supervisorName}</span>
                        )}
                        {effOwner.manualOverride && <span className="perf-mini-tag">已校准</span>}
                        <button
                          type="button"
                          className="perf-inline-btn"
                          onClick={() => setOwnerModalOpen(true)}
                          title="修改或消歧责任人与钉钉部门映射"
                        >
                          <Pencil size={10} style={{ verticalAlign: -1, marginRight: 2 }} />
                          校准
                        </button>
                      </>
                    )}
                    {!hasDoneRun && (
                      auditLoading && !auditHistory ? (
                        <span className="perf-etl-owner-pill muted">
                          <Loader2 size={11} className="spin" />
                          查最近修改…
                        </span>
                      ) : auditHistory?.latest ? (
                        <button
                          type="button"
                          className="perf-etl-owner-pill perf-audit-summary-pill clickable"
                          onClick={() => setShowHeaderAuditDrawer((v) => !v)}
                          title="点击展开/收起近 10 条观远审计修改记录"
                        >
                          <History size={11} className="muted" />
                          <span>最近保存：</span>
                          <b>{auditHistory.latest.displayName}</b>
                          {auditHistory.latest.primaryLeafDept && (
                            <span className="muted">({auditHistory.latest.primaryLeafDept})</span>
                          )}
                          <span className="muted">{fmtTimeShort(auditHistory.latest.eventTime)}</span>
                          {showHeaderAuditDrawer ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        </button>
                      ) : auditHistory?.available ? (
                        <span className="small muted">近{auditHistory.retentionDays}天无保存记录</span>
                      ) : null
                    )}
                  </div>
                )}
                {!hasDoneRun && showHeaderAuditDrawer && auditHistory && auditHistory.records.length > 0 && (
                  <div className="perf-sub-drawer" style={{ marginTop: 8 }}>
                    <div className="perf-sub-drawer-head">
                      <span>近 {auditHistory.retentionDays} 天审计修改记录（最近 {auditHistory.records.length} 条）</span>
                      <button
                        type="button"
                        className="perf-inline-btn"
                        disabled={auditLoading}
                        onClick={() => void loadAuditHistory(true)}
                      >
                        <RefreshCw size={10} className={auditLoading ? 'spin' : ''} style={{ verticalAlign: -1, marginRight: 2 }} />
                        强制刷新
                      </button>
                    </div>
                    <table className="perf-table perf-audit-table">
                      <thead>
                        <tr>
                          <th style={{ width: 155 }}>操作时间</th>
                          <th style={{ width: 95 }}>动作</th>
                          <th style={{ width: 140 }}>修改人</th>
                          <th>所属部门</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditHistory.records.map((rec, idx) => (
                          <tr key={`${rec.eventTime}-${rec.action}-${idx}`}>
                            <td style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtTimeFull(rec.eventTime)}</td>
                            <td>
                              <span
                                className={
                                  'perf-pill ' +
                                  (rec.action === 'saveEtl' || rec.action === '保存ETL' ? 'sample' : 'muted')
                                }
                              >
                                {rec.actionLabel}
                              </span>
                            </td>
                            <td><b>{rec.displayName}</b></td>
                            <td><span className="small">{rec.primaryDeptPath || '—'}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="perf-actions">
                {detail.inputs.length > 0 && (
                  <PerfHoverTip
                    title="上游输入表本地就绪状态"
                    what="展开或收起上游输入表准备面板，可查看每张表是否已在本地 Spark 准备好完整快照或隔离抽样。"
                    when="准备运行「实跑深度剖析」前点此检查或补齐缺失表；只跑「极速体检」则不需要准备输入表。"
                    status={
                      detail.allInputsReady
                        ? `全部 ${detail.inputs.length} 张输入表已就绪，可直接点击「实跑深度剖析」`
                        : `已就绪 ${readyInputsCount}/${detail.inputs.length}，还缺 ${missingInputsCount} 张输入表`
                    }
                  >
                    <button
                      type="button"
                      className={'perf-inputs-pill' + (detail.allInputsReady ? ' ready' : ' missing') + (showInputsPanel ? ' on' : '')}
                      onClick={handleToggleInputs}
                    >
                      <Database size={12} />
                      <span>
                        输入表 {readyInputsCount}/{detail.inputs.length}
                        {!detail.allInputsReady ? ` · 缺 ${missingInputsCount}` : ''}
                      </span>
                      {showInputsPanel ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    </button>
                  </PerfHoverTip>
                )}
                {detail.runs.length > 0 && (
                  <select
                    className="perf-select"
                    value={activeRunId ?? ''}
                    onChange={(e) => {
                      const id = Number(e.target.value)
                      if (id > 0) {
                        setActiveRunId(id)
                        void loadRunDetail(id)
                      }
                    }}
                  >
                    {detail.runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        #{r.id} [{r.mode === 'profile' ? '实跑' : 'EXPLAIN'}] {r.startedAt.slice(5, 16).replace('T', ' ')} ({r.status === 'done' ? `${r.riskScore}分` : r.status})
                      </option>
                    ))}
                  </select>
                )}
                {activeRun && activeRun.status !== 'running' && (
                  <button type="button" className="btn" title="删除当前报告" onClick={() => void handleDeleteRun(activeRun.id)}>
                    <Trash2 size={12} />
                  </button>
                )}
                <PerfHoverTip
                  title="刷新 ETL 配置"
                  what="向观远实时重新拉取该 ETL 的最新节点图、SQL 代码与上游表元数据，覆盖本地缓存。"
                  when="线上刚刚改完这个 ETL 的 SQL 或增删了节点，准备复测优化效果前点击。"
                  cost="只读拉取配置元数据，几秒完成，不拉取业务表数据。"
                  status={detail.syncedAt ? `本地配置同步于 ${fmtTime(detail.syncedAt)}` : null}
                >
                  <button
                    type="button"
                    className="btn"
                    disabled={detailLoading}
                    onClick={() => void loadDetail({ refresh: true })}
                  >
                    <RefreshCw size={12} className={detailLoading ? 'spin' : ''} />刷新配置
                  </button>
                </PerfHoverTip>
                <PerfHoverTip
                  title="极速体检（Spark EXPLAIN）"
                  what="无需同步任何业务数据，用本机 Spark 结合观远真实表行数生成整链/逐节点执行计划与中文风险诊断。"
                  when="刚打开一个慢 ETL、想几秒钟先定位可疑节点和 SQL 写法隐患时首选。"
                  cost="0 数据同步、秒级出报告；不产出真实每步耗时与实际数据倾斜比。"
                >
                  <button
                    type="button"
                    className="btn"
                    disabled={startingMode !== null || isRunActive}
                    onClick={() => void handleStartAnalysis('explain')}
                  >
                    {startingMode === 'explain' ? <Loader2 size={12} className="spin" /> : <Zap size={12} />}
                    极速体检
                  </button>
                </PerfHoverTip>
                <PerfHoverTip
                  title="实跑深度剖析（本地 Spark 实跑）"
                  what="基于本地已准备的快照/抽样表真实跑一遍 ETL（不落物理结果表），采集每步真实耗时占比、行数膨胀倍率、Shuffle 溢写与数据倾斜。"
                  when="「极速体检」不足以判断瓶颈，需要看具体哪一步最慢、是否发生多对多膨胀或倾斜时使用。"
                  cost="要求全部输入表在本地就绪；耗时取决于输入表规模，全程在本机 Spark 运行不影响观远线上。"
                  status={
                    detail.allInputsReady
                      ? '输入表已全部就绪，可直接启动实跑'
                      : `当前尚缺 ${missingInputsCount} 张输入表，点击将自动展开输入表准备区`
                  }
                >
                  <button
                    type="button"
                    className="btn primary"
                    disabled={startingMode !== null || isRunActive}
                    onClick={() => void handleStartAnalysis('profile')}
                  >
                    {startingMode === 'profile' ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                    实跑深度剖析
                  </button>
                </PerfHoverTip>
              </div>
            </div>

            {/* Collapsible Input Readiness Drawer (hidden as top pill when a report exists; expanded on demand or when no report yet) */}
            {detail.inputs.length > 0 && (showInputsPanel || Boolean(batchPrep) || !hasDoneRun) && (
              <div className="perf-inputs-inline">
                <div className="perf-inputs-head">
                  <div
                    className="clickable"
                    style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 12.5 }}
                    onClick={handleToggleInputs}
                  >
                    {showInputsPanel ? <ChevronDown size={13} className="muted" /> : <ChevronRight size={13} className="muted" />}
                    <Database size={13} className="muted" />
                    <span>
                      输入表就绪 {readyInputsCount}/{detail.inputs.length}
                    </span>
                    {detail.allInputsReady ? (
                      <span className="perf-inline-ok">
                        <CheckCircle2 size={12} />全部就绪，可直接实跑
                      </span>
                    ) : (
                      <span className="perf-pill warn">
                        缺少 {missingInputsCount} 张（不影响 EXPLAIN）
                      </span>
                    )}
                    {batchPrep && (
                      <span className="perf-pill sample">
                        并发 {batchPrep.concurrency} · 已完成 {batchPrep.done}/{batchPrep.total}
                        {batchPrep.failed > 0 ? ` · 失败 ${batchPrep.failed}` : ''}
                      </span>
                    )}
                  </div>
                  <div className="perf-actions">
                    {!detail.allInputsReady && (
                      <>
                        <label
                          className="perf-concurrency-wrap"
                          title="同时向观远拉取并写入本地 Spark 的最大并发数（默认 3）"
                        >
                          <span>并发</span>
                          <select
                            className="perf-select perf-concurrency-select"
                            value={prepareConcurrency}
                            disabled={anyInputPreparing}
                            onChange={(e) => updateConcurrency(Number(e.target.value))}
                          >
                            {[1, 2, 3, 4, 5].map((n) => (
                              <option key={n} value={n}>
                                {n}
                              </option>
                            ))}
                          </select>
                        </label>
                        <PerfHoverTip
                          title="一键准备全部缺失输入表"
                          what="按左侧所选并发度并行把所有未就绪的上游输入表拉到本地 Spark，准备好后即可运行「实跑深度剖析」。"
                          when="需要做本地实跑但输入表还没齐时点击，省去逐张表手动点同步。"
                          cost="中小表拉取完整快照（写入常用表缓存）；超限大表自动抽样 5,000 行到隔离样本库，不污染常用表。"
                          status={
                            batchPrep
                              ? `准备中（并发 ${batchPrep.concurrency}）：已完成 ${batchPrep.done}/${batchPrep.total}`
                              : `本次将并行准备 ${missingInputsCount} 张缺失表（并发 ${prepareConcurrency}）`
                          }
                        >
                          <button
                            type="button"
                            className="btn primary"
                            disabled={anyInputPreparing}
                            onClick={() => void handlePrepareAllMissing()}
                          >
                            {anyInputPreparing ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
                            {batchPrep
                              ? `准备中 ${batchPrep.done}/${batchPrep.total}…`
                              : '一键准备全部缺失表'}
                          </button>
                        </PerfHoverTip>
                      </>
                    )}
                    <button type="button" className="btn" onClick={handleToggleInputs}>
                      {showInputsPanel ? '收起清单' : '展开明细'}
                    </button>
                  </div>
                </div>

                {batchPrep && (
                  <div className="perf-progress-track" style={{ marginTop: 2 }}>
                    <div
                      className="perf-progress-fill"
                      style={{
                        width: `${Math.max(8, Math.round((batchPrep.done / Math.max(1, batchPrep.total)) * 100))}%`,
                      }}
                    />
                  </div>
                )}

                {showInputsPanel && (
                  <table className="perf-table" style={{ marginTop: 4 }}>
                    <thead>
                      <tr>
                        <th>输入数据集</th>
                        <th>观远行数</th>
                        <th>本地 Spark 状态</th>
                        <th>本机行数</th>
                        <th>准备操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.inputs.map((inp) => {
                        const inpBusy = preparingIds.has(inp.datasetId)
                        return (
                          <tr key={inp.datasetId}>
                            <td>
                              <div style={{ fontWeight: 550 }}>{inp.datasetName}</div>
                              <div className="muted" style={{ fontSize: 11 }}>{inp.dirPath || inp.datasetId}</div>
                            </td>
                            <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                              {fmtRows(inp.guanRowCount)}
                              {inp.exceedsFullLimit && (
                                <span className="perf-pill warn" style={{ marginLeft: 6 }} title={`超过单表全量上限 ${inp.maxLocalRows.toLocaleString()} 行，建议抽样`}>
                                  大表建议抽样
                                </span>
                              )}
                            </td>
                            <td>
                              {inpBusy ? (
                                <span className="perf-pill sample">
                                  <Loader2 size={10} className="spin" />准备中…
                                </span>
                              ) : inp.sourceType === 'monitor_full' ? (
                                <span className="perf-pill ok">常用表完整快照</span>
                              ) : inp.sourceType === 'sample' ? (
                                <span className="perf-pill sample" title={inp.sampleFilterSql ? `WHERE ${inp.sampleFilterSql}` : ''}>
                                  隔离样本{inp.sampleFilterSql ? '（含过滤）' : ''}
                                </span>
                              ) : (
                                <span className="perf-pill muted">未就绪</span>
                              )}
                            </td>
                            <td style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtRows(inp.localRowCount)}</td>
                            <td>
                              <div style={{ display: 'flex', gap: 6 }}>
                                {!inp.exceedsFullLimit && (
                                  <button
                                    type="button"
                                    className="btn"
                                    disabled={inpBusy}
                                    onClick={() => void onPrepareInput(inp, 'full', { forceRefresh: inp.sourceType === 'monitor_full' })}
                                  >
                                    {inpBusy ? <Loader2 size={11} className="spin" /> : null}
                                    {inp.sourceType === 'monitor_full' ? '刷新完整表' : '同步完整表'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={inpBusy}
                                  onClick={() => onOpenSampleModal(inp)}
                                >
                                  <SlidersHorizontal size={11} />抽样拉取
                                </button>
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>

          {/* Active Run Status / Report */}
          {activeRun?.status === 'running' && (
            <div className="perf-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 650 }}>
                <Loader2 size={16} className="spin" color="#2563eb" />
                <span>
                  正在执行 {activeRun.mode === 'profile' ? '实跑深度剖析（含 Spark UI 采集）' : '极速 EXPLAIN 体检'}…
                </span>
                <span className="muted small" style={{ marginLeft: 'auto' }}>
                  {activeRun.progressDone}/{activeRun.progressTotal}
                </span>
              </div>
              <div className="perf-progress-track">
                <div
                  className="perf-progress-fill"
                  style={{
                    width: `${activeRun.progressTotal > 0 ? Math.max(8, Math.round((activeRun.progressDone / activeRun.progressTotal) * 100)) : 12}%`,
                  }}
                />
              </div>
              <div className="small muted">{activeRun.currentStep || '正在初始化本机 Spark…'}</div>
            </div>
          )}

          {activeRun && (activeRun.status === 'failed' || activeRun.status === 'interrupted') && (
            <div className="perf-notice err">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <TriangleAlert size={14} />分析 #{activeRun.id} {activeRun.status === 'failed' ? '执行失败' : '已中断'}：{activeRun.error || '未知错误'}
              </span>
            </div>
          )}

          {activeRun && activeRun.status === 'done' && (
            <PerfReportView
              key={activeRun.id}
              run={activeRun}
              ownerOverride={effOwner}
              auditHistory={auditHistory}
              auditLoading={auditLoading}
              onlineOverride={onlineHistory}
              refreshingOnline={refreshingOnline}
              probing={probing}
              onRefreshOnline={() => void handleRefreshOnline()}
              onRefreshAudit={() => void loadAuditHistory(true)}
              onRunProbes={handleRunProbes}
              onEditOwner={effOwner ? () => setOwnerModalOpen(true) : undefined}
            />
          )}

          {!activeRun && (
            <div className="perf-card perf-empty-state">
              <Gauge size={30} className="muted" />
              <div style={{ fontWeight: 650, color: 'var(--text)' }}>该 ETL 尚未运行过性能分析</div>
              <div className="small" style={{ maxWidth: 520, lineHeight: 1.6 }}>
                推荐先点击右上角「<b>极速体检（EXPLAIN）</b>」秒出 Spark 执行计划与中文风险诊断；
                如需查看每个步骤的<b>真实耗时占比、行数膨胀倍率、Shuffle 与数据倾斜</b>，准备好上方输入表后点击「<b>实跑深度剖析</b>」。
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <button type="button" className="btn primary" onClick={() => void handleStartAnalysis('explain')}>
                  <Zap size={13} />立即运行极速体检
                </button>
              </div>
            </div>
          )}
        </>
      ) : null}

      {ownerModalOpen && effOwner && (
        <PerfOwnerEditModal
          initialOwnerKey={effOwner.ownerKey}
          seedOwner={effOwner}
          onClose={() => setOwnerModalOpen(false)}
          onSaved={handleOwnerCalibrated}
        />
      )}
    </div>
  )
}
