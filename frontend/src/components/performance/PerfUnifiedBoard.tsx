import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  Flame,
  Layers,
  Loader2,
  Play,
  Radar,
  RefreshCw,
  Search,
  Sparkles,
  Zap,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type PerfBatchExplainStatus,
  type PerfDownstreamBatchStatus,
  type PerfDownstreamInfo,
  type PerfOnlineRunRow,
  type PerfOverview,
  type PerfQuickAuditStatus,
  type PerfTaskErrorDetail,
  type PerfUnifiedItem,
  type PerfUnifiedRankingsResponse,
} from '../../api'
import PerfHourlyBanner from './PerfHourlyBanner'
import PerfMetricHelp from './PerfMetricHelp'
import PerfSparkline from './PerfSparkline'
import { fmtCpuHours, fmtMs, fmtSec, fmtTimeShort, scoreTone } from './perfFormat'

type BoardFilter =
  | 'all'
  | 'core_slow'
  | 'zombie_confirmed'
  | 'card_pending'
  | 'high_freq_schedule'
  | 'high_risk'
  | 'failed'
  | 'profiled'

type BoardSort =
  | 'totalCpuTimeSec'
  | 'p90ExecSec'
  | 'totalExecSec'
  | 'runsPerDay'
  | 'localScore'
  | 'localProfileMs'

const PRESET_DIRS = [
  { label: '全部目录', value: '' },
  { label: '数据仓库ETL', value: '数据仓库ETL' },
  { label: '原数据仓库ETL', value: '数据仓库ETL / 1、原数据仓库ETL' },
  { label: '销售业务线', value: '销售业务线' },
  { label: '业务部ETL', value: '业务部ETL' },
]

function scorePillCls(score: number): 'ok' | 'warn' | 'bad' {
  const t = scoreTone(score)
  return t === 'good' ? 'ok' : t
}

function kindTagLabel(kind: PerfUnifiedItem['localScoreKind']): string {
  if (kind === 'profile') return '实跑'
  if (kind === 'explain') return 'EXPLAIN'
  if (kind === 'quick') return '快评'
  return ''
}

function statusPill(status: string | null | undefined): { label: string; cls: string } {
  const s = (status || '').toUpperCase()
  if (s === 'FINISHED') return { label: '成功', cls: 'ok' }
  if (s === 'FAILED' || s === 'ERROR') return { label: '失败', cls: 'bad' }
  if (s === 'CANCELED' || s === 'CANCELLED' || s === 'KILLED' || s === 'TIMEOUT') {
    return { label: '取消/超时', cls: 'warn' }
  }
  return { label: s || '—', cls: 'muted' }
}

function isAbnormalStatus(status: string | null | undefined): boolean {
  const s = (status || '').toUpperCase()
  return s === 'FAILED' || s === 'ERROR' || s === 'CANCELED' || s === 'CANCELLED' || s === 'KILLED' || s === 'TIMEOUT'
}

interface Props {
  overview: PerfOverview | null
  etlCounts: { total: number; synced: number; analyzed: number; highRisk: number }
  active: boolean
  onOpenEtl: (flowId: string, title?: string, dirPath?: string, runId?: number) => void
  onOpenSyncModal: () => void
  onDataChanged: () => void
}

export default function PerfUnifiedBoard({
  overview,
  etlCounts,
  active,
  onOpenEtl,
  onOpenSyncModal,
  onDataChanged,
}: Props) {
  const [days, setDays] = useState<number>(7)
  const [data, setData] = useState<PerfUnifiedRankingsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [boardFilter, setBoardFilter] = useState<BoardFilter>('all')
  const [sortBy, setSortBy] = useState<BoardSort>('totalCpuTimeSec')
  const [dirFilter, setDirFilter] = useState<string>('')
  const [search, setSearch] = useState<string>('')

  const [selectedFlows, setSelectedFlows] = useState<Set<string>>(() => new Set())
  const [expandedRows, setExpandedRows] = useState<Set<string>>(() => new Set())
  const [taskErrors, setTaskErrors] = useState<Record<string, PerfTaskErrorDetail>>({})
  const [loadingTasks, setLoadingTasks] = useState<Set<string>>(() => new Set())
  const [checkingDownstream, setCheckingDownstream] = useState<Set<string>>(() => new Set())
  const [downstreamOverrides, setDownstreamOverrides] = useState<Record<string, PerfDownstreamInfo>>({})

  const [quickModalOpen, setQuickModalOpen] = useState(false)
  const [quickDirPrefix, setQuickDirPrefix] = useState('')
  const [quickStatusOverride, setQuickStatusOverride] = useState<PerfQuickAuditStatus | null>(null)
  const [batchStatusOverride, setBatchStatusOverride] = useState<PerfBatchExplainStatus | null>(null)
  const [dsBatchStatusOverride, setDsBatchStatusOverride] = useState<PerfDownstreamBatchStatus | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null)

  const quickStatus = quickStatusOverride ?? overview?.quickAudit ?? null
  const batchStatus = batchStatusOverride ?? overview?.batchExplain ?? null
  const dsBatchStatus = dsBatchStatusOverride ?? data?.downstreamBatch ?? overview?.downstreamBatch ?? null

  const loadedOnceRef = useRef(false)

  const fetchRankings = useCallback(
    async (targetDays = days, forceRefresh = false) => {
      if (forceRefresh) setRefreshing(true)
      else setLoading(true)
      setError(null)
      try {
        const res = await api.perfRankings(targetDays, forceRefresh)
        setData(res)
        if (res.downstreamBatch) setDsBatchStatusOverride(res.downstreamBatch)
        if (forceRefresh) {
          setDownstreamOverrides({})
        }
      } catch (e) {
        setError(`加载统一性能榜单失败：${errorText(e)}`)
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [days],
  )

  useEffect(() => {
    if (!active) return
    if (!loadedOnceRef.current) {
      loadedOnceRef.current = true
      void fetchRankings(days, false)
    }
  }, [active, days, fetchRankings])

  // Poll running background jobs (quickAudit / batchExplain / downstreamBatch)
  const anyJobRunning = Boolean(quickStatus?.running || batchStatus?.running || dsBatchStatus?.running)
  useEffect(() => {
    if (!active || !anyJobRunning) return
    let cancelled = false
    const timer = window.setInterval(async () => {
      try {
        const [ov, dsb] = await Promise.all([api.perfOverview(), api.perfDownstreamBatchStatus()])
        if (cancelled) return
        if (ov.quickAudit) setQuickStatusOverride(ov.quickAudit)
        if (ov.batchExplain) setBatchStatusOverride(ov.batchExplain)
        setDsBatchStatusOverride(dsb)
        const stillRunning = Boolean(ov.quickAudit?.running || ov.batchExplain?.running || dsb.running)
        if (!stillRunning) {
          void fetchRankings(days, false)
          onDataChanged()
        }
      } catch {
        // ignore transient poll error
      }
    }, 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [active, anyJobRunning, days, fetchRankings, onDataChanged])

  const handleDaysChange = (nextDays: number) => {
    setDays(nextDays)
    void fetchRankings(nextDays, false)
  }

  const handleFetchTaskError = useCallback(
    async (taskId: string, flowId?: string | null, status?: string | null, force = false) => {
      if (!taskId) return
      setLoadingTasks((prev) => new Set(prev).add(taskId))
      try {
        const det = await api.perfTaskError(taskId, {
          flowId: flowId || '',
          status: status || '',
          refresh: force,
        })
        setTaskErrors((prev) => ({ ...prev, [taskId]: det }))
      } catch (e) {
        setNotice({ kind: 'err', text: `拉取任务报错日志失败：${errorText(e)}` })
      } finally {
        setLoadingTasks((prev) => {
          const next = new Set(prev)
          next.delete(taskId)
          return next
        })
      }
    },
    [],
  )

  const handleToggleExpand = useCallback(
    (item: PerfUnifiedItem) => {
      const key = item.flowId || item.objectId || item.name
      setExpandedRows((prev) => {
        const next = new Set(prev)
        if (next.has(key)) {
          next.delete(key)
        } else {
          next.add(key)
          // Auto-fetch newest abnormal run's error log if not already cached
          const newestAbnormal = (item.recentRuns || []).find(
            (r) => isAbnormalStatus(r.status) && r.taskId && !r.errorFingerprint && !taskErrors[r.taskId],
          )
          if (newestAbnormal?.taskId) {
            void handleFetchTaskError(newestAbnormal.taskId, item.flowId, newestAbnormal.status, false)
          }
        }
        return next
      })
    },
    [handleFetchTaskError, taskErrors],
  )

  const handleCheckSingleDownstream = useCallback(
    async (flowId: string, force = false) => {
      if (!flowId) return
      setCheckingDownstream((prev) => new Set(prev).add(flowId))
      try {
        const res = await api.perfEtlDownstream(flowId, force)
        if (res.error && !res.cardVerified) {
          setNotice({ kind: 'err', text: res.error })
        } else {
          setDownstreamOverrides((prev) => ({ ...prev, [flowId]: res }))
          // Re-read cached rankings lightly so governance quadrant updates accurately
          void fetchRankings(days, false)
        }
      } catch (e) {
        setNotice({ kind: 'err', text: `核验下游卡片消费失败：${errorText(e)}` })
      } finally {
        setCheckingDownstream((prev) => {
          const next = new Set(prev)
          next.delete(flowId)
          return next
        })
      }
    },
    [days, fetchRankings],
  )

  const handleStartBatchExplain = async () => {
    const ids = Array.from(selectedFlows).slice(0, 20)
    if (ids.length === 0) return
    try {
      const st = await api.perfBatchExplainStart(ids)
      setBatchStatusOverride(st)
      setSelectedFlows(new Set())
      setNotice({ kind: 'info', text: `已提交 ${ids.length} 个 ETL 进入后台批量 Spark EXPLAIN 队列` })
      onDataChanged()
    } catch (e) {
      setNotice({ kind: 'err', text: `启动批量 EXPLAIN 失败：${errorText(e)}` })
    }
  }

  const handleStartDownstreamBatch = async (explicitIds?: string[]) => {
    try {
      const st = await api.perfDownstreamBatchStart(
        explicitIds && explicitIds.length > 0 ? { flowIds: explicitIds.slice(0, 30) } : { days, limit: 30 },
      )
      setDsBatchStatusOverride(st)
      if (st.skippedAllCached) {
        setNotice({ kind: 'ok', text: '前排高算力无下游 ETL 的卡片消费均在 24 小时缓存期内，无需重复核验' })
      } else {
        setNotice({
          kind: 'info',
          text: `已启动后台核验 ${st.total} 个 ETL 的下游 BI 卡片消费（并发 3，结果缓存 24h）`,
        })
      }
      if (explicitIds && explicitIds.length > 0) setSelectedFlows(new Set())
      onDataChanged()
    } catch (e) {
      setNotice({ kind: 'err', text: `启动下游卡片核验失败：${errorText(e)}` })
    }
  }

  const handleStartQuickAudit = async () => {
    try {
      const st = await api.perfQuickAuditStart({ dirPrefix: quickDirPrefix })
      setQuickStatusOverride(st)
      setQuickModalOpen(false)
      setNotice({
        kind: 'info',
        text: `已启动纯本地目录静态快评（${quickDirPrefix || '全部已同步目录'}），结果将自动汇入统一榜单`,
      })
      onDataChanged()
    } catch (e) {
      setNotice({ kind: 'err', text: `启动目录静态快评失败：${errorText(e)}` })
    }
  }

  const items = useMemo(() => {
    const raw = data?.items || []
    return raw.map((it) => {
      const ov = it.flowId ? downstreamOverrides[it.flowId] : undefined
      if (!ov) return it
      return {
        ...it,
        downstreamEtlCount: ov.downstreamEtlCount,
        downstreamCards: ov.downstreamCards,
        downstreamPages: ov.downstreamPages,
        cardVerified: ov.cardVerified,
        downstreamFetchedAt: ov.fetchedAt,
      }
    })
  }, [data, downstreamOverrides])

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = items.filter((it) => {
      if (dirFilter && !(it.dirPath || '').startsWith(dirFilter)) return false
      if (boardFilter === 'core_slow' && it.governance.quadrant !== 'core_slow') return false
      if (boardFilter === 'zombie_confirmed' && it.governance.quadrant !== 'zombie_confirmed') return false
      if (boardFilter === 'card_pending' && !it.governance.cardCheckPending) return false
      if (boardFilter === 'high_freq_schedule' && it.governance.quadrant !== 'high_freq_schedule') return false
      if (
        boardFilter === 'high_risk' &&
        !((it.riskCounts?.high || 0) > 0 || (it.localScore != null && it.localScore < 60))
      ) {
        return false
      }
      if (boardFilter === 'failed' && (it.failedCount || 0) + (it.canceledCount || 0) === 0) return false
      if (boardFilter === 'profiled' && it.localProfileMs == null) return false
      if (q) {
        const hay = `${it.name} ${it.dirPath} ${it.topIssue} ${it.topHotspot?.name || ''} ${it.flowId || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    return [...list].sort((a, b) => {
      if (sortBy === 'p90ExecSec') return (b.p90ExecSec || b.avgExecSec || 0) - (a.p90ExecSec || a.avgExecSec || 0)
      if (sortBy === 'totalExecSec') return (b.totalExecSec || 0) - (a.totalExecSec || 0)
      if (sortBy === 'runsPerDay') return (b.runsPerDay || 0) - (a.runsPerDay || 0)
      if (sortBy === 'localScore') {
        const sa = a.localScore ?? 999
        const sb = b.localScore ?? 999
        return sa - sb || (b.totalCpuTimeSec || 0) - (a.totalCpuTimeSec || 0)
      }
      if (sortBy === 'localProfileMs') {
        return (b.localProfileMs ?? -1) - (a.localProfileMs ?? -1)
      }
      return (b.totalCpuTimeSec || 0) - (a.totalCpuTimeSec || 0) || (b.p90ExecSec || 0) - (a.p90ExecSec || 0)
    })
  }, [items, boardFilter, dirFilter, search, sortBy])

  const toggleSelect = (flowId: string) => {
    setSelectedFlows((prev) => {
      const next = new Set(prev)
      if (next.has(flowId)) next.delete(flowId)
      else if (next.size < 20) next.add(flowId)
      return next
    })
  }

  const toggleSelectVisible = () => {
    const selectable = filteredItems.filter((it) => Boolean(it.flowId)).slice(0, 20)
    if (selectable.length === 0) return
    const allChecked = selectable.every((it) => it.flowId && selectedFlows.has(it.flowId))
    if (allChecked) {
      setSelectedFlows(new Set())
    } else {
      setSelectedFlows(new Set(selectable.map((it) => it.flowId!)))
    }
  }

  const counts = data?.counts
  const sparkOk = Boolean(overview?.spark.listening)
  const sparkUiUrl = overview?.sparkUi.uiUrl

  return (
    <div className="perf-board">
      {/* Slim single-line operational summary strip (replaces 4 KPI cards) */}
      <div className="perf-slim-bar">
        <div className="perf-slim-stats">
          <span className="perf-slim-title">
            <Flame size={15} color="#dc2626" />
            性能消耗主榜
          </span>
          <span className="perf-slim-sep" />
          <span className="small muted">
            已同步 <b>{etlCounts.synced}</b>/{etlCounts.total} 个 ETL · 已分析 <b>{overview?.analyzedFlowCount ?? etlCounts.analyzed}</b>
          </span>
          <span className="perf-slim-sep" />
          <span className="perf-spark-dot-wrap" title={sparkOk ? '本机 Spark 服务运行中' : '本机 Spark 未启动（点击分析时自动拉起）'}>
            <span className={'perf-dot ' + (sparkOk ? 'ok' : 'off')} />
            <span className="small muted">Spark {sparkOk ? '就绪' : '待机'}</span>
          </span>
          {overview?.sparkUi.available && sparkUiUrl && (
            <a
              href={sparkUiUrl}
              target="_blank"
              rel="noreferrer"
              className="perf-slim-link"
              title="打开本机 Spark UI"
            >
              Spark UI <ExternalLink size={11} />
            </a>
          )}
          {data?.fetchedAt && (
            <span className="small muted" style={{ marginLeft: 4 }}>
              · 线上快照 {fmtTimeShort(data.fetchedAt)}
              {data.stale ? ' (缓存偏旧)' : ''}
            </span>
          )}
        </div>

        <div className="perf-slim-actions">
          <button type="button" className="btn" onClick={onOpenSyncModal} title="增量预同步观远 ETL 节点图与 SQL 元数据">
            <Layers size={12} />预同步 ETL
          </button>
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className="btn"
              disabled={Boolean(quickStatus?.running)}
              onClick={() => setQuickModalOpen((v) => !v)}
              title="零 Spark 纯本地 AST + 真实规模秒级快评，结果自动并入本榜"
            >
              {quickStatus?.running ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
              {quickStatus?.running ? `快评 ${quickStatus.done}/${quickStatus.total}` : '静态快评'}
            </button>
            {quickModalOpen && (
              <div className="perf-quick-popover">
                <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>选择快评目录范围</div>
                <select
                  className="perf-select"
                  style={{ width: '100%', marginBottom: 8 }}
                  value={quickDirPrefix}
                  onChange={(e) => setQuickDirPrefix(e.target.value)}
                >
                  {PRESET_DIRS.map((d) => (
                    <option key={d.value} value={d.value}>
                      {d.label}
                    </option>
                  ))}
                </select>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button type="button" className="btn" onClick={() => setQuickModalOpen(false)}>取消</button>
                  <button type="button" className="btn primary" onClick={() => void handleStartQuickAudit()}>
                    <Play size={11} />开始快评
                  </button>
                </div>
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn"
            disabled={Boolean(dsBatchStatus?.running)}
            onClick={() => void handleStartDownstreamBatch()}
            title="后台并发查前 30 个高算力且无下游 ETL 的 BI 卡片引用（缓存 24h），实锤区分看板核心表与真僵尸表"
          >
            {dsBatchStatus?.running ? <Loader2 size={12} className="spin" /> : <Radar size={12} />}
            {dsBatchStatus?.running
              ? `核验卡片 ${dsBatchStatus.done}/${dsBatchStatus.total}`
              : `核验前排卡片${counts?.cardCheckPending ? ` (${Math.min(30, counts.cardCheckPending)})` : ''}`}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={refreshing || loading}
            onClick={() => void fetchRankings(days, true)}
            title="向观远实时拉取最新运行历史并重新聚合 P90、总核时与 24h 高峰"
          >
            <RefreshCw size={12} className={refreshing ? 'spin' : ''} />
            刷新线上
          </button>
        </div>
      </div>

      {/* Notices & live background task banners */}
      {notice && (
        <div className={'perf-notice ' + notice.kind} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>{notice.text}</span>
          <button type="button" className="icon-btn" style={{ width: 20, height: 20 }} onClick={() => setNotice(null)}>×</button>
        </div>
      )}
      {data?.warning && <div className="perf-notice info">{data.warning}</div>}
      {error && <div className="perf-notice err">{error}</div>}
      {batchStatus?.running && (
        <div className="perf-notice info">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Loader2 size={13} className="spin" />
            后台批量 Spark EXPLAIN 进行中：{batchStatus.done}/{batchStatus.total}
            {batchStatus.currentFlowName ? `（当前：${batchStatus.currentFlowName}）` : ''}
          </span>
        </div>
      )}

      {/* Collapsible 24h Platform Queue & CPU Banner */}
      <PerfHourlyBanner hourlyProfile={data?.hourlyProfile || []} peakSummary={data?.peakSummary || null} />

      {/* Unified Filter, Search, Sort & Batch Toolbar */}
      <div className="perf-board-toolbar">
        <div className="perf-filter-chips">
          {(
            [
              ['all', '全部', counts?.total ?? items.length],
              ['core_slow', '核心慢链路', counts?.core_slow ?? 0],
              ['zombie_confirmed', '无消费僵尸', counts?.zombie_confirmed ?? 0],
              ['card_pending', '待核卡片', counts?.cardCheckPending ?? 0],
              ['high_freq_schedule', '高频/调度', counts?.high_freq_schedule ?? 0],
              ['high_risk', '高危/低分', counts?.highRisk ?? 0],
              ['failed', '有失败', counts?.failedOrUnstable ?? 0],
              ['profiled', '已实跑', counts?.profiled ?? 0],
            ] as [BoardFilter, string, number][]
          ).map(([k, lbl, cnt]) => (
            <button
              key={k}
              type="button"
              className={'perf-chip' + (boardFilter === k ? ' on' : '') + (k === 'zombie_confirmed' && cnt > 0 ? ' danger' : '')}
              onClick={() => setBoardFilter(k)}
            >
              {lbl}
              <span>{cnt}</span>
            </button>
          ))}
        </div>

        <div className="perf-board-controls">
          <div className="perf-seg-group">
            {[3, 7, 14].map((d) => (
              <button
                key={d}
                type="button"
                className={'perf-seg-btn' + (days === d ? ' on' : '')}
                onClick={() => handleDaysChange(d)}
              >
                近{d}天
              </button>
            ))}
          </div>

          <select
            className="perf-select"
            value={dirFilter}
            onChange={(e) => setDirFilter(e.target.value)}
            aria-label="按目录筛选"
          >
            {PRESET_DIRS.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </select>

          <select
            className="perf-select"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as BoardSort)}
            aria-label="排序方式"
          >
            <option value="totalCpuTimeSec">按周期总 CPU 核时</option>
            <option value="p90ExecSec">按 P90 纯执行耗时</option>
            <option value="totalExecSec">按周期累计耗时</option>
            <option value="runsPerDay">按日均运行频次</option>
            <option value="localScore">按风险分从低到高</option>
            <option value="localProfileMs">按本地实跑耗时</option>
          </select>

          <div className="perf-search-inline">
            <Search size={12} className="muted" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索 ETL / 目录 / 热点…"
            />
            {search && (
              <button type="button" className="icon-btn" style={{ width: 16, height: 16 }} onClick={() => setSearch('')}>×</button>
            )}
          </div>
        </div>
      </div>

      {/* Contextual batch action bar */}
      {selectedFlows.size > 0 && (
        <div className="perf-batch-bar">
          <span className="small">已勾选 <b>{selectedFlows.size}</b> 个 ETL（上限 20）</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="btn primary"
              disabled={Boolean(batchStatus?.running)}
              onClick={() => void handleStartBatchExplain()}
            >
              <Zap size={12} />批量跑 Spark EXPLAIN ({selectedFlows.size})
            </button>
            <button
              type="button"
              className="btn"
              disabled={Boolean(dsBatchStatus?.running)}
              onClick={() => void handleStartDownstreamBatch(Array.from(selectedFlows))}
            >
              <Radar size={12} />批量核查下游卡片 ({selectedFlows.size})
            </button>
            <button type="button" className="btn" onClick={() => setSelectedFlows(new Set())}>
              清空勾选
            </button>
          </div>
        </div>
      )}

      {/* Unified Ranking Table */}
      <div className="perf-card" style={{ padding: 0, overflow: 'visible' }}>
        {loading && !data ? (
          <div className="perf-empty-state" style={{ padding: 48 }}>
            <Loader2 size={22} className="spin" />
            <div className="small muted">正在聚合观远线上运行实况、本地快评与实跑报告…</div>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="perf-empty-state" style={{ padding: 48 }}>
            <Cpu size={24} className="muted" />
            <div style={{ fontWeight: 600 }}>当前筛选条件下暂无匹配的 ETL</div>
            <div className="small muted">可切换治理象限、放宽目录筛选，或点击右上角「刷新线上 / 静态快评」。</div>
          </div>
        ) : (
          <div className="perf-table-scroll">
            <table className="perf-table perf-unified-table">
              <thead>
                <tr>
                  <th style={{ width: 30, textAlign: 'center' }}>
                    <input
                      type="checkbox"
                      aria-label="全选前20项"
                      checked={
                        filteredItems.slice(0, 20).filter((it) => Boolean(it.flowId)).length > 0 &&
                        filteredItems.slice(0, 20).filter((it) => Boolean(it.flowId)).every((it) => selectedFlows.has(it.flowId!))
                      }
                      onChange={toggleSelectVisible}
                    />
                  </th>
                  <th style={{ width: 26 }} />
                  <th>
                    <span className="perf-th-inline">
                      ETL 名称与治理象限
                      <PerfMetricHelp helpKey="governance_roi" />
                    </span>
                  </th>
                  <th>
                    <span className="perf-th-inline">
                      线上耗时 · P90 & 趋势
                      <PerfMetricHelp helpKey="p90_volatility" />
                    </span>
                  </th>
                  <th>
                    <span className="perf-th-inline">
                      {days}天总算力 · 频次
                      <PerfMetricHelp helpKey="total_cpu" />
                    </span>
                  </th>
                  <th>本地复跑</th>
                  <th>风险分</th>
                  <th>头号热点片段</th>
                  <th>下游消费</th>
                  <th style={{ width: 76, textAlign: 'right' }}>诊断</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((it) => {
                  const rowKey = it.flowId || it.objectId || it.name
                  const isExpanded = expandedRows.has(rowKey)
                  const canOpen = Boolean(it.flowId)
                  const fp = it.latestErrorFingerprint
                  const p90 = it.p90ExecSec || it.avgExecSec || 0
                  const sparkTone =
                    it.triage?.tone === 'bad'
                      ? 'bad'
                      : it.triage?.tone === 'warn'
                        ? 'warn'
                        : it.triage?.tone === 'ok'
                          ? 'ok'
                          : 'info'

                  return (
                    <Fragment key={rowKey}>
                      <tr className={'perf-unified-row' + (isExpanded ? ' expanded' : '')}>
                        <td style={{ textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                          {it.flowId ? (
                            <input
                              type="checkbox"
                              checked={selectedFlows.has(it.flowId)}
                              onChange={() => toggleSelect(it.flowId!)}
                            />
                          ) : null}
                        </td>
                        <td
                          style={{ textAlign: 'center', cursor: 'pointer' }}
                          onClick={() => handleToggleExpand(it)}
                          title="展开近 10 次运行明细与报错指纹"
                        >
                          {isExpanded ? <ChevronDown size={14} className="muted" /> : <ChevronRight size={14} className="muted" />}
                        </td>
                        <td
                          className="perf-name-cell"
                          onClick={() => canOpen && onOpenEtl(it.flowId!, it.name, it.dirPath, it.latestRunId ?? undefined)}
                        >
                          <div className="perf-name-main">
                            <span className="perf-etl-link">{it.name}</span>
                            <span className={'perf-pill ' + it.governance.tone} title={it.governance.reason}>
                              {it.governance.label}
                            </span>
                            {it.triage && it.triage.kind !== 'healthy' && (
                              <span
                                className={'perf-pill ' + (it.triage.tone === 'info' ? 'sample' : it.triage.tone)}
                                title={it.triage.detail}
                              >
                                {it.triage.label}
                              </span>
                            )}
                            {fp && (
                              <span className={'perf-pill ' + fp.tone} title={`${fp.cause}\n建议：${fp.suggestion}`}>
                                {fp.label}
                              </span>
                            )}
                          </div>
                          <div className="perf-name-sub">
                            <span>{it.dirPath || (it.inLocalCatalog ? '根目录' : '未在本地目录中')}</span>
                            {it.outputCount >= 3 && (
                              <span className="perf-inline-warn">· {it.outputCount} 张输出表</span>
                            )}
                          </div>
                        </td>

                        {/* Online P90 + Sparkline + Volatility */}
                        <td>
                          {it.hasOnline ? (
                            <div className="perf-cell-stack">
                              <div className="perf-cell-line">
                                <b className="perf-num">{fmtSec(p90)}</b>
                                <PerfSparkline values={it.execTrend || []} tone={sparkTone} />
                                {it.volatilityRatio != null && it.volatilityRatio >= 2.2 && (
                                  <span className="perf-mini-tag warn" title={`P90 (${fmtSec(it.p90ExecSec)}) / P50 (${fmtSec(it.p50ExecSec)}) = ${it.volatilityRatio}x`}>
                                    波动 {it.volatilityRatio}x
                                  </span>
                                )}
                              </div>
                              <div className="perf-cell-sub">
                                均 {fmtSec(it.avgExecSec)}
                                {it.avgParallelism != null && (
                                  <span style={{ color: it.avgParallelism <= 4 && p90 >= 300 ? '#dc2626' : undefined }}>
                                    {' · '}{it.avgParallelism.toFixed(1)}核
                                  </span>
                                )}
                                {it.avgQueueRatio >= 0.25 && (
                                  <span style={{ color: '#d97706' }}>
                                    {' · '}排队{(it.avgQueueRatio * 100).toFixed(0)}%
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <span className="muted small">近{days}天未运行</span>
                          )}
                        </td>

                        {/* Total CPU Hours & Frequency */}
                        <td>
                          {it.hasOnline ? (
                            <div className="perf-cell-stack">
                              <div className="perf-cell-line">
                                <b className="perf-num">{fmtCpuHours(it.totalCpuTimeSec)}</b>
                              </div>
                              <div className="perf-cell-sub">
                                {it.runCount}次 ({it.runsPerDay.toFixed(1)}/天)
                                {it.failedCount + it.canceledCount > 0 && (
                                  <span style={{ color: '#dc2626', fontWeight: 600 }}>
                                    {' · '}异常 {it.failedCount + it.canceledCount}
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>

                        {/* Local Profile Duration */}
                        <td>
                          {it.localProfileMs != null ? (
                            <span className="perf-num" style={{ fontWeight: 600 }}>{fmtMs(it.localProfileMs)}</span>
                          ) : it.latestRunMode === 'explain' ? (
                            <span className="perf-pill muted">仅 EXPLAIN</span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>

                        {/* Unified Risk Score */}
                        <td>
                          {it.localScore != null ? (
                            <div className="perf-cell-stack">
                              <div className="perf-cell-line">
                                <span className={'perf-pill ' + scorePillCls(it.localScore)}>
                                  {it.localScore}
                                </span>
                                <span className="perf-mini-tag">{kindTagLabel(it.localScoreKind)}</span>
                                {it.scoreDelta != null && it.scoreDelta !== 0 && (
                                  <span
                                    className="small"
                                    style={{ fontWeight: 650, color: it.scoreDelta > 0 ? '#16a34a' : '#dc2626' }}
                                  >
                                    {it.scoreDelta > 0 ? `+${it.scoreDelta}` : it.scoreDelta}
                                  </span>
                                )}
                              </div>
                              {(it.riskCounts?.high || 0) > 0 && (
                                <div className="perf-cell-sub" style={{ color: '#dc2626' }}>
                                  高危 {it.riskCounts.high} · 警 {it.riskCounts.medium || 0}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="muted small">未评分</span>
                          )}
                        </td>

                        {/* Top Hotspot Fragment */}
                        <td className="perf-hotspot-cell">
                          {it.topHotspot ? (
                            <div className="perf-cell-stack">
                              <div className="perf-hotspot-name" title={it.topHotspot.name}>
                                {it.topHotspot.seq > 0 ? `#${it.topHotspot.seq} ` : ''}
                                {it.topHotspot.name}
                                {it.topHotspot.sharePct > 0 && (
                                  <b style={{ marginLeft: 4, color: it.topHotspot.sharePct >= 35 ? '#dc2626' : 'var(--text)' }}>
                                    {it.topHotspot.sharePct.toFixed(0)}%
                                  </b>
                                )}
                              </div>
                              <div className="perf-cell-sub">
                                {it.topHotspot.rowRatio != null && it.topHotspot.rowRatio >= 2 && (
                                  <span className="perf-mini-tag bad">膨胀 {it.topHotspot.rowRatio.toFixed(1)}x</span>
                                )}
                                {it.topHotspot.maxSkewRatio != null && it.topHotspot.maxSkewRatio >= 3 && (
                                  <span className="perf-mini-tag bad">倾斜 {it.topHotspot.maxSkewRatio.toFixed(1)}x</span>
                                )}
                                {it.topHotspot.diskBytesSpilled > 0 && (
                                  <span className="perf-mini-tag warn">Spill 落盘</span>
                                )}
                                {it.topHotspot.durationMs != null && (
                                  <span>{fmtMs(it.topHotspot.durationMs)}</span>
                                )}
                              </div>
                            </div>
                          ) : it.topIssue ? (
                            <div className="perf-hotspot-name muted" title={it.topIssue}>{it.topIssue}</div>
                          ) : (
                            <span className="muted small">—</span>
                          )}
                        </td>

                        {/* Downstream Consumption */}
                        <td onClick={(e) => e.stopPropagation()}>
                          <div className="perf-cell-stack">
                            <div className="perf-cell-line">
                              <span className="small">
                                下游 ETL <b>{it.downstreamEtlCount}</b>
                              </span>
                            </div>
                            <div className="perf-cell-sub">
                              {it.cardVerified ? (
                                <span
                                  style={{
                                    color:
                                      it.downstreamEtlCount === 0 && (it.downstreamCards ?? 0) === 0
                                        ? '#dc2626'
                                        : '#166534',
                                    fontWeight: 600,
                                  }}
                                >
                                  卡片 {it.downstreamCards ?? 0}
                                  {it.downstreamPages ? ` (${it.downstreamPages}页)` : ''}
                                </span>
                              ) : it.flowId && it.downstreamEtlCount === 0 ? (
                                <button
                                  type="button"
                                  className="perf-inline-btn"
                                  disabled={checkingDownstream.has(it.flowId)}
                                  onClick={() => void handleCheckSingleDownstream(it.flowId!, false)}
                                >
                                  {checkingDownstream.has(it.flowId) ? '核验中…' : '查卡片'}
                                </button>
                              ) : (
                                <span className="muted">输出 {it.outputCount} 表</span>
                              )}
                            </div>
                          </div>
                        </td>

                        <td style={{ textAlign: 'right' }}>
                          {canOpen ? (
                            <button
                              type="button"
                              className="btn"
                              onClick={() => onOpenEtl(it.flowId!, it.name, it.dirPath, it.latestRunId ?? undefined)}
                            >
                              排查 <ArrowRight size={11} />
                            </button>
                          ) : (
                            <span className="muted small">无目录</span>
                          )}
                        </td>
                      </tr>

                      {/* Inline expandable drawer: Governance reason + Recent <=10 runs + Job-Engine Error Fingerprint */}
                      {isExpanded && (
                        <tr className="perf-expand-row">
                          <td colSpan={10}>
                            <div className="perf-expand-box">
                              <div className="perf-expand-summary">
                                <span>
                                  <b>治理建议：</b>
                                  {it.governance.reason}
                                </span>
                                {it.triage?.detail && (
                                  <span className="muted"> · 线上归因：{it.triage.detail}</span>
                                )}
                                {it.flowId && (
                                  <button
                                    type="button"
                                    className="perf-inline-btn"
                                    style={{ marginLeft: 'auto' }}
                                    disabled={checkingDownstream.has(it.flowId)}
                                    onClick={() => void handleCheckSingleDownstream(it.flowId!, true)}
                                  >
                                    {checkingDownstream.has(it.flowId) ? '刷新卡片消费…' : '刷新下游卡片消费'}
                                  </button>
                                )}
                              </div>

                              {it.recentRuns && it.recentRuns.length > 0 ? (
                                <table className="perf-table perf-sub-table">
                                  <thead>
                                    <tr>
                                      <th>提交时间</th>
                                      <th>状态</th>
                                      <th>排队</th>
                                      <th>纯执行</th>
                                      <th>CPU 核时</th>
                                      <th>并行度</th>
                                      <th>
                                        <span className="perf-th-inline">
                                          报错指纹与诊断
                                          <PerfMetricHelp helpKey="error_fingerprint" />
                                        </span>
                                      </th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {it.recentRuns.map((rr: PerfOnlineRunRow, rIdx: number) => {
                                      const sp = statusPill(rr.status)
                                      const abnormal = isAbnormalStatus(rr.status)
                                      const fetched = rr.taskId ? taskErrors[rr.taskId] : undefined
                                      const rowFp = fetched?.fingerprint || rr.errorFingerprint
                                      const rowMsg = fetched?.rawMessage || rr.errorMessage
                                      const loadingThis = Boolean(rr.taskId && loadingTasks.has(rr.taskId))
                                      return (
                                        <tr key={rr.taskId || rIdx}>
                                          <td className="perf-num muted">{fmtTimeShort(rr.submitTime)}</td>
                                          <td>
                                            <span className={'perf-pill ' + sp.cls}>{sp.label}</span>
                                          </td>
                                          <td className="perf-num">{fmtSec(rr.queueSec)}</td>
                                          <td className="perf-num" style={{ fontWeight: 600 }}>{fmtSec(rr.execSec ?? rr.durationSec)}</td>
                                          <td className="perf-num">{fmtCpuHours(rr.cpuTimeSec)}</td>
                                          <td className="perf-num">{rr.parallelism != null ? `${rr.parallelism.toFixed(1)}核` : '—'}</td>
                                          <td>
                                            {abnormal ? (
                                              rowFp ? (
                                                <div className="perf-fp-inline">
                                                  <span className={'perf-pill ' + rowFp.tone}>
                                                    <AlertTriangle size={10} /> {rowFp.label}
                                                  </span>
                                                  <span className="small" title={rowMsg || rowFp.cause}>
                                                    {rowFp.suggestion}
                                                  </span>
                                                  {rowMsg && (
                                                    <span className="perf-fp-raw" title={rowMsg}>
                                                      日志：{rowMsg.slice(0, 90)}{rowMsg.length > 90 ? '…' : ''}
                                                    </span>
                                                  )}
                                                </div>
                                              ) : rr.taskId ? (
                                                <button
                                                  type="button"
                                                  className="perf-inline-btn"
                                                  disabled={loadingThis}
                                                  onClick={() => void handleFetchTaskError(rr.taskId!, it.flowId, rr.status, false)}
                                                >
                                                  {loadingThis ? '拉取日志中…' : '查报错指纹'}
                                                </button>
                                              ) : (
                                                <span className="muted small">无 taskId</span>
                                              )
                                            ) : (
                                              <span className="muted small">—</span>
                                            )}
                                          </td>
                                        </tr>
                                      )
                                    })}
                                  </tbody>
                                </table>
                              ) : (
                                <div className="small muted">近 {days} 天暂无观远线上运行记录（本项来自本地静态快评或历史分析报告）。</div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
