import {
  AlertTriangle,
  ArrowRight,
  Building2,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  Flame,
  Layers,
  Loader2,
  Pencil,
  Play,
  Radar,
  RefreshCw,
  Search,
  Sparkles,
  UserCog,
  Users,
  Zap,
} from 'lucide-react'
import {
  Fragment,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  api,
  errorText,
  type PerfBatchExplainStatus,
  type PerfDownstreamBatchStatus,
  type PerfDownstreamInfo,
  type PerfOnlineRunRow,
  type PerfOverview,
  type PerfOwnerInfo,
  type PerfOwnerSyncStatus,
  type PerfQuickAuditStatus,
  type PerfTaskErrorDetail,
  type PerfUnifiedItem,
  type PerfUnifiedRankingsResponse,
} from '../../api'
import PerfHourlyBanner from './PerfHourlyBanner'
import PerfHoverTip from './PerfHoverTip'
import PerfMetricHelp from './PerfMetricHelp'
import PerfOwnerEditModal from './PerfOwnerEditModal'
import {
  fmtCpuHours,
  fmtMs,
  fmtSec,
  fmtTimeShort,
  formatWritebackTooltip,
  formatWritebackTypeSummary,
  ownerStatusMeta,
  scoreTone,
} from './perfFormat'

type BoardFilter =
  | 'all'
  | 'core_slow'
  | 'zombie_confirmed'
  | 'card_pending'
  | 'high_freq_schedule'
  | 'high_risk'
  | 'failed'

type BoardSort =
  | 'totalCpuTimeSec'
  | 'avgCpuTimeSec'
  | 'p90ExecSec'
  | 'totalExecSec'
  | 'runsPerDay'
  | 'localScore'

const PRESET_DIRS = [
  { label: '全部目录', value: '' },
  { label: '数据仓库ETL', value: '数据仓库ETL' },
  { label: '原数据仓库ETL', value: '数据仓库ETL / 1、原数据仓库ETL' },
  { label: '销售业务线', value: '销售业务线' },
  { label: '业务部ETL', value: '业务部ETL' },
]

const FILTER_CHIP_TIPS: Record<BoardFilter, { title: string; what: string; when?: string }> = {
  all: {
    title: '全部上榜 ETL',
    what: '展示当前统计周期内有观远线上运行记录，或已完成本地快评/体检的全部 ETL。',
  },
  core_slow: {
    title: '核心慢链路（高 ROI 优化目标）',
    what: '已确认有真实下游消费（下游 ETL / BI 卡片 / 数据回写），且算力或 P90 耗时偏高的核心任务。',
    when: '优先点进详情做 SQL 改写、裁剪宽表或排查数据倾斜。',
  },
  zombie_confirmed: {
    title: '无消费僵尸表（优先止损）',
    what: '已实锤下游 ETL = 0、BI 卡片 = 0 且数据回写 = 0 的高耗能任务，基本没有业务消费。',
    when: '最省力的降本项，核对业务后可先改手动调度观察再灰度下线。',
  },
  card_pending: {
    title: '待核验卡片消费',
    what: '下游 ETL = 0 且无数据回写，但还没查过是否被 BI 看板卡片直接引用，暂时不能判定为僵尸。',
    when: '点顶部「核验前排卡片」批量查，或点行内「查卡片」单条核验。',
  },
  high_freq_schedule: {
    title: '高频调度 / 级联风暴',
    what: '日均运行 > 4 次（常见于多上游级联触发）或排队等待占比偏高的任务。',
    when: '改 SQL 收益有限，优先合并为定时 CRON、降频或错峰到夜间运行。',
  },
  high_risk: {
    title: '高危 / 低分（结构隐患）',
    what: '本地静态快评或 Spark 体检命中高危规则（如大表倾斜/笛卡尔积/宽表透传），或健康分低于 60 分。',
    when: '点进详情查看具体报错代码行与改写建议。',
  },
  failed: {
    title: '近期有失败 / 异常',
    what: '当前周期内出现过失败、取消或超时的任务。',
    when: '点行首箭头展开，可直接查看自动归类的报错指纹与修复建议。',
  },
}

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

function itemMatchesDeptFilter(it: PerfUnifiedItem, deptFilter: string): boolean {
  if (!deptFilter) return true
  const ow = it.owner
  if (deptFilter === '__none__') return !ow
  if (!ow) return false
  if (deptFilter === '__ambiguous__') return ow.matchStatus === 'ambiguous'
  if (deptFilter === '__unmatched__') {
    return ow.matchStatus === 'unmatched' || ow.matchStatus === 'dws_unavailable' || ow.matchStatus === 'pending'
  }
  if (deptFilter.startsWith('top:')) {
    const targetTop = deptFilter.slice(4)
    return (ow.depts || []).some((d) => d.topDept === targetTop)
  }
  if (deptFilter.startsWith('path:')) {
    const targetPath = deptFilter.slice(5)
    return (ow.depts || []).some((d) => (d.deptPathName || d.deptName) === targetPath)
  }
  return true
}

function formatOwnerTopDeptLabel(ow: PerfOwnerInfo): string {
  const uniqueTops = Array.from(
    new Set((ow.depts || []).map((d) => d.topDept || d.deptName).filter(Boolean)),
  )
  const primary = ow.primaryTopDept || uniqueTops[0] || ow.primaryLeafDept || ''
  if (!primary) return ''
  const extra = uniqueTops.length > 1 ? uniqueTops.length - 1 : 0
  return extra > 0 ? `${primary} +${extra}` : primary
}

function formatOwnerTooltip(ow: PerfOwnerInfo): string {
  const lines = [`责任人：${ow.displayName}`]
  if (ow.guanName && ow.guanName !== ow.displayName) lines.push(`观远账号：${ow.guanName}`)
  if (ow.depts.length > 0) {
    lines.push(`所属部门：${ow.depts.map((d) => d.deptPathName || d.deptName).join('；')}`)
  } else {
    lines.push(`部门状态：${ownerStatusMeta(ow.matchStatus).label}`)
  }
  if (ow.title) lines.push(`岗位：${ow.title}`)
  if (ow.supervisorName) lines.push(`直属主管：${ow.supervisorName}`)
  if (ow.manualNote) lines.push(`备注：${ow.manualNote}`)
  return lines.join('\n')
}

interface StickyHScrollProps {
  scrollRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLTableElement | null>
  active: boolean
  contentVersion: string
}

function PerfStickyHScroll({ scrollRef, contentRef, active, contentVersion }: StickyHScrollProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [metrics, setMetrics] = useState({
    canScroll: false,
    scrollLeft: 0,
    maxScroll: 0,
    clientWidth: 0,
    scrollWidth: 0,
    trackWidth: 0,
  })
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startScrollLeft: number
    maxScroll: number
    maxThumbLeft: number
  } | null>(null)

  const syncMetrics = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const clientWidth = scroller.clientWidth
    const scrollWidth = scroller.scrollWidth
    const maxScroll = Math.max(0, scrollWidth - clientWidth)
    const canScroll = maxScroll > 1
    const scrollLeft = Math.max(0, Math.min(maxScroll, scroller.scrollLeft))
    const trackWidth = trackRef.current?.clientWidth ?? Math.max(0, clientWidth - 24)
    setMetrics((prev) =>
      prev.canScroll === canScroll &&
      prev.scrollLeft === scrollLeft &&
      prev.maxScroll === maxScroll &&
      prev.clientWidth === clientWidth &&
      prev.scrollWidth === scrollWidth &&
      prev.trackWidth === trackWidth
        ? prev
        : { canScroll, scrollLeft, maxScroll, clientWidth, scrollWidth, trackWidth },
    )
  }, [scrollRef])

  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const rafId = window.requestAnimationFrame(syncMetrics)
    const onScroll = () => syncMetrics()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', syncMetrics)

    const ro = new ResizeObserver(() => syncMetrics())
    ro.observe(scroller)
    if (contentRef.current) ro.observe(contentRef.current)

    return () => {
      window.cancelAnimationFrame(rafId)
      scroller.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', syncMetrics)
      ro.disconnect()
    }
  }, [scrollRef, contentRef, active, contentVersion, syncMetrics])

  useEffect(() => {
    if (!metrics.canScroll) return
    const track = trackRef.current
    if (!track) return
    syncMetrics()
    const ro = new ResizeObserver(() => syncMetrics())
    ro.observe(track)
    return () => ro.disconnect()
  }, [metrics.canScroll, syncMetrics])

  if (!metrics.canScroll) return null

  const { scrollLeft, maxScroll, clientWidth, scrollWidth, trackWidth } = metrics
  const effectiveTrackWidth = Math.max(1, trackWidth)
  const thumbWidth =
    scrollWidth > 0
      ? Math.max(40, Math.min(effectiveTrackWidth, (clientWidth / scrollWidth) * effectiveTrackWidth))
      : effectiveTrackWidth
  const maxThumbLeft = Math.max(0, effectiveTrackWidth - thumbWidth)
  const thumbLeft = maxScroll > 0 ? (scrollLeft / maxScroll) * maxThumbLeft : 0
  const scrollPct = maxScroll > 0 ? Math.round((scrollLeft / maxScroll) * 100) : 0

  const beginDrag = (e: PointerEvent<HTMLDivElement>, startScrollLeft: number) => {
    const track = trackRef.current
    if (!track) return
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startScrollLeft,
      maxScroll,
      maxThumbLeft,
    }
    track.setPointerCapture(e.pointerId)
    setDragging(true)
  }

  const handleThumbPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const scroller = scrollRef.current
    if (!scroller) return
    e.preventDefault()
    e.stopPropagation()
    beginDrag(e, scroller.scrollLeft)
  }

  const handleTrackPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const scroller = scrollRef.current
    const track = trackRef.current
    if (!scroller || !track) return
    e.preventDefault()
    const rect = track.getBoundingClientRect()
    const clickX = e.clientX - rect.left
    const targetThumbLeft = Math.max(0, Math.min(maxThumbLeft, clickX - thumbWidth / 2))
    const nextScrollLeft = maxThumbLeft > 0 ? (targetThumbLeft / maxThumbLeft) * maxScroll : 0
    scroller.scrollLeft = nextScrollLeft
    syncMetrics()
    beginDrag(e, nextScrollLeft)
  }

  const handleTrackPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const scroller = scrollRef.current
    if (!drag || !scroller || drag.pointerId !== e.pointerId) return
    const dx = e.clientX - drag.startX
    const deltaScroll = drag.maxThumbLeft > 0 ? (dx / drag.maxThumbLeft) * drag.maxScroll : 0
    scroller.scrollLeft = Math.max(0, Math.min(drag.maxScroll, drag.startScrollLeft + deltaScroll))
  }

  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    setDragging(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const scroller = scrollRef.current
    if (!scroller) return
    const step = 80
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      scroller.scrollLeft = Math.max(0, scroller.scrollLeft - step)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      scroller.scrollLeft = Math.min(maxScroll, scroller.scrollLeft + step)
    } else if (e.key === 'PageUp') {
      e.preventDefault()
      scroller.scrollLeft = Math.max(0, scroller.scrollLeft - Math.round(clientWidth * 0.8))
    } else if (e.key === 'PageDown') {
      e.preventDefault()
      scroller.scrollLeft = Math.min(maxScroll, scroller.scrollLeft + Math.round(clientWidth * 0.8))
    } else if (e.key === 'Home') {
      e.preventDefault()
      scroller.scrollLeft = 0
    } else if (e.key === 'End') {
      e.preventDefault()
      scroller.scrollLeft = maxScroll
    }
  }

  return (
    <div className={'perf-hscroll-bar' + (dragging ? ' dragging' : '')}>
      <div
        ref={trackRef}
        className="perf-hscroll-track"
        role="scrollbar"
        aria-label="性能主榜表格横向滚动条"
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={scrollPct}
        tabIndex={0}
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={() => {
          dragRef.current = null
          setDragging(false)
        }}
        onKeyDown={handleKeyDown}
      >
        <div
          className={'perf-hscroll-thumb' + (dragging ? ' dragging' : '')}
          style={{ width: `${thumbWidth}px`, transform: `translateX(${thumbLeft}px)` }}
          onPointerDown={handleThumbPointerDown}
        />
      </div>
    </div>
  )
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
  const [deptFilter, setDeptFilter] = useState<string>('')
  const [ownerFilter, setOwnerFilter] = useState<string>('')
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
  const [ownerSyncOverride, setOwnerSyncOverride] = useState<PerfOwnerSyncStatus | null>(null)
  const [ownerModal, setOwnerModal] = useState<{ open: boolean; ownerKey: string | null; seed: PerfOwnerInfo | null }>({
    open: false,
    ownerKey: null,
    seed: null,
  })
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null)

  const quickStatus = quickStatusOverride ?? overview?.quickAudit ?? null
  const batchStatus = batchStatusOverride ?? overview?.batchExplain ?? null
  const dsBatchStatus = dsBatchStatusOverride ?? data?.downstreamBatch ?? overview?.downstreamBatch ?? null
  const ownerSyncStatus = ownerSyncOverride ?? data?.ownerSync ?? overview?.ownerSync ?? null

  const loadedOnceRef = useRef(false)
  const tableScrollRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)

  const fetchRankings = useCallback(
    async (targetDays = days, forceRefresh = false) => {
      if (forceRefresh) setRefreshing(true)
      else setLoading(true)
      setError(null)
      try {
        const res = await api.perfRankings(targetDays, forceRefresh)
        setData(res)
        if (res.downstreamBatch) setDsBatchStatusOverride(res.downstreamBatch)
        if (res.ownerSync) setOwnerSyncOverride(res.ownerSync)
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

  // Poll running background jobs (quickAudit / batchExplain / downstreamBatch / ownerSync)
  const anyJobRunning = Boolean(
    quickStatus?.running || batchStatus?.running || dsBatchStatus?.running || ownerSyncStatus?.running,
  )
  useEffect(() => {
    if (!active || !anyJobRunning) return
    let cancelled = false
    const timer = window.setInterval(async () => {
      try {
        const [ov, dsb, ost] = await Promise.all([
          api.perfOverview(),
          api.perfDownstreamBatchStatus(),
          api.perfOwnerSyncStatus(),
        ])
        if (cancelled) return
        if (ov.quickAudit) setQuickStatusOverride(ov.quickAudit)
        if (ov.batchExplain) setBatchStatusOverride(ov.batchExplain)
        setDsBatchStatusOverride(dsb)
        setOwnerSyncOverride(ost)
        const stillRunning = Boolean(ov.quickAudit?.running || ov.batchExplain?.running || dsb.running || ost.running)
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

  const handleStartOwnerSync = async () => {
    try {
      const st = await api.perfOwnerSyncStart({ forceDingtalk: true })
      setOwnerSyncOverride(st)
      setNotice({
        kind: 'info',
        text: '正在后台拉取观远全部 ETL 责任人并结合钉钉解析所在部门（约 10–15 秒，完成后自动刷新）…',
      })
      onDataChanged()
    } catch (e) {
      setNotice({ kind: 'err', text: `同步责任人/部门失败：${errorText(e)}` })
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
        downstreamWritebacks: ov.downstreamWritebacks ?? it.downstreamWritebacks,
        writebackTypes: ov.writebackTypes ?? it.writebackTypes,
        writebackTasks: ov.writebackTasks ?? it.writebackTasks,
        cardVerified: ov.cardVerified,
        downstreamFetchedAt: ov.fetchedAt,
      }
    })
  }, [data, downstreamOverrides])

  // Build hierarchical Level-1 -> sub-department filter options from current board items
  const deptFacet = useMemo(() => {
    const groups = new Map<string, { count: number; paths: Map<string, { label: string; count: number }> }>()
    let ambiguousCount = 0
    let unmatchedCount = 0
    let noneCount = 0

    for (const it of items) {
      const ow = it.owner
      if (!ow) {
        noneCount++
        continue
      }
      if (ow.matchStatus === 'ambiguous') ambiguousCount++
      if (ow.matchStatus === 'unmatched' || ow.matchStatus === 'dws_unavailable' || ow.matchStatus === 'pending') {
        unmatchedCount++
      }
      const seenTop = new Set<string>()
      const seenPath = new Set<string>()
      for (const d of ow.depts || []) {
        const top = d.topDept || d.deptName
        const full = d.deptPathName || d.deptName
        if (!top || !full) continue
        let g = groups.get(top)
        if (!g) {
          g = { count: 0, paths: new Map() }
          groups.set(top, g)
        }
        if (!seenTop.has(top)) {
          seenTop.add(top)
          g.count++
        }
        if (full !== top && !seenPath.has(full)) {
          seenPath.add(full)
          const subLabel = full.startsWith(top + '-') ? full.slice(top.length + 1) : d.leafDept || full
          const existing = g.paths.get(full)
          if (existing) existing.count++
          else g.paths.set(full, { label: subLabel, count: 1 })
        }
      }
    }

    const sortedGroups = Array.from(groups.entries())
      .map(([top, g]) => ({
        top,
        count: g.count,
        children: Array.from(g.paths.entries())
          .map(([full, info]) => ({ full, label: info.label, count: info.count }))
          .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN')),
      }))
      .sort((a, b) => b.count - a.count || a.top.localeCompare(b.top, 'zh-CN'))

    return { groups: sortedGroups, ambiguousCount, unmatchedCount, noneCount }
  }, [items])

  // Cascading owner dropdown options scoped to the active department filter
  const ownerFacet = useMemo(() => {
    const map = new Map<string, { ownerKey: string; label: string; count: number; status: PerfOwnerInfo['matchStatus'] }>()
    for (const it of items) {
      if (!itemMatchesDeptFilter(it, deptFilter)) continue
      const ow = it.owner
      if (!ow) continue
      const cur = map.get(ow.ownerKey)
      if (cur) {
        cur.count++
      } else {
        const suffix =
          ow.matchStatus === 'ambiguous'
            ? ' [待确认]'
            : ow.matchStatus === 'unmatched'
              ? ' [未匹配]'
              : ''
        map.set(ow.ownerKey, {
          ownerKey: ow.ownerKey,
          label: `${ow.displayName}${suffix}`,
          count: 1,
          status: ow.matchStatus,
        })
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN'))
  }, [items, deptFilter])

  // Auto-reset ownerFilter if the selected owner doesn't belong to the newly chosen department
  const effectiveOwnerFilter = useMemo(() => {
    if (!ownerFilter) return ''
    return ownerFacet.some((o) => o.ownerKey === ownerFilter) ? ownerFilter : ''
  }, [ownerFilter, ownerFacet])

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = items.filter((it) => {
      if (dirFilter && !(it.dirPath || '').startsWith(dirFilter)) return false
      if (!itemMatchesDeptFilter(it, deptFilter)) return false
      if (effectiveOwnerFilter && it.owner?.ownerKey !== effectiveOwnerFilter) return false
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
      if (q) {
        const ow = it.owner
        const ownerHay = ow
          ? `${ow.displayName} ${ow.guanName} ${ow.primaryDeptPath} ${ow.title} ${(ow.depts || []).map((d) => d.deptPathName).join(' ')}`
          : ''
        const hay = `${it.name} ${it.dirPath} ${it.topIssue} ${it.topHotspot?.name || ''} ${it.flowId || ''} ${ownerHay}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    return [...list].sort((a, b) => {
      if (sortBy === 'avgCpuTimeSec') {
        return (
          (b.avgCpuTimeSec ?? -1) - (a.avgCpuTimeSec ?? -1) ||
          (b.totalCpuTimeSec || 0) - (a.totalCpuTimeSec || 0)
        )
      }
      if (sortBy === 'p90ExecSec') return (b.p90ExecSec || b.avgExecSec || 0) - (a.p90ExecSec || a.avgExecSec || 0)
      if (sortBy === 'totalExecSec') return (b.totalExecSec || 0) - (a.totalExecSec || 0)
      if (sortBy === 'runsPerDay') return (b.runsPerDay || 0) - (a.runsPerDay || 0)
      if (sortBy === 'localScore') {
        const sa = a.localScore ?? 999
        const sb = b.localScore ?? 999
        return sa - sb || (b.totalCpuTimeSec || 0) - (a.totalCpuTimeSec || 0)
      }
      return (b.totalCpuTimeSec || 0) - (a.totalCpuTimeSec || 0) || (b.p90ExecSec || 0) - (a.p90ExecSec || 0)
    })
  }, [items, boardFilter, dirFilter, deptFilter, effectiveOwnerFilter, search, sortBy])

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
          <PerfHoverTip
            title="本地 ETL 元数据与分析进度"
            whatLabel="含义"
            what="「已同步」指已把节点图和 SQL 拉到本地的 ETL 数；「已分析」指至少跑过一次极速体检或本地实跑的 ETL 数。"
            whenLabel="提示"
            when="「静态快评」只会扫描已同步的 ETL，想扩大快评范围可先点下方「预同步 ETL」。"
            maxWidth={310}
          >
            <span className="small muted">
              已同步 <b>{etlCounts.synced}</b>/{etlCounts.total} 个 ETL · 已分析 <b>{overview?.analyzedFlowCount ?? etlCounts.analyzed}</b>
            </span>
          </PerfHoverTip>
          <span className="perf-slim-sep" />
          <PerfHoverTip
            title={sparkOk ? '本机 Spark 服务就绪' : '本机 Spark 服务待机'}
            whatLabel="含义"
            what={
              sparkOk
                ? '本机 spark-local 正在运行，可直接执行极速体检（EXPLAIN）与本地实跑剖析。'
                : '本机 spark-local 尚未启动，不影响查看主榜与做纯本地「静态快评」。'
            }
            whenLabel="提示"
            when={sparkOk ? '无需手工重启；可点右侧 Spark UI 查看底层 Stage 与 Task。' : '当你点击「极速体检」或「实跑深度剖析」时系统会自动拉起 Spark。'}
            maxWidth={300}
          >
            <span className="perf-spark-dot-wrap">
              <span className={'perf-dot ' + (sparkOk ? 'ok' : 'off')} />
              <span className="small muted">Spark {sparkOk ? '就绪' : '待机'}</span>
            </span>
          </PerfHoverTip>
          {overview?.sparkUi.available && sparkUiUrl && (
            <PerfHoverTip
              title="打开本机 Spark UI"
              what="在新标签页打开本机 Spark Web UI（默认 4040 端口），查看底层 SQL DAG、Stage 耗时与 Task 倾斜明细。"
              when="做完「实跑深度剖析」后想看最原始的 Spark 执行明细时点击。"
              maxWidth={300}
            >
              <a
                href={sparkUiUrl}
                target="_blank"
                rel="noreferrer"
                className="perf-slim-link"
              >
                Spark UI <ExternalLink size={11} />
              </a>
            </PerfHoverTip>
          )}
          {data?.fetchedAt && (
            <PerfHoverTip
              title="观远线上运行快照时间"
              whatLabel="含义"
              what="当前榜单展示的 P90 耗时、CPU 核时、运行频次与 24h 高峰来自该时间点拉取的本地缓存快照。"
              whenLabel="提示"
              when={data.stale ? '当前缓存已偏旧，建议点击右侧蓝色「刷新线上」按钮拉取最新运行记录。' : '缓存仍较新，如需看刚跑完的任务变化可点「刷新线上」。'}
              maxWidth={300}
            >
              <span className="small muted" style={{ marginLeft: 4 }}>
                · 线上快照 {fmtTimeShort(data.fetchedAt)}
                {data.stale ? ' (缓存偏旧)' : ''}
              </span>
            </PerfHoverTip>
          )}
          {data?.writebackSync && data.writebackSync.taskCount > 0 && (
            <PerfHoverTip
              title="观远数据回写保护映射"
              whatLabel="含义"
              what="自动缓存的观远「数据回写」任务（回写数据库/飞书表格/多维表）与上游 ETL 的映射关系，用于防止把只做回写的表误判为无消费僵尸。"
              whenLabel="提示"
              when="后台自动维护（缓存 24 小时），无需手工操作；命中回写的任务会自动免查 BI 卡片。"
              status={
                `已缓存 ${data.writebackSync.taskCount} 个回写任务，覆盖 ${data.counts?.withWriteback ?? 0} 个上榜 ETL` +
                (data.writebackSync.lastSyncedAt ? ` · 同步于 ${fmtTimeShort(data.writebackSync.lastSyncedAt)}` : '')
              }
              maxWidth={330}
            >
              <span className="small muted" style={{ marginLeft: 4 }}>
                · 回写映射 <b>{data.counts?.withWriteback ?? 0}</b>
              </span>
            </PerfHoverTip>
          )}
        </div>

        <div className="perf-slim-actions">
          <PerfHoverTip
            title="预同步 ETL（拉取节点图与 SQL）"
            what="把观远 ETL 的节点结构、SQL 代码和上游表字段增量拉到本地数据库；只拉配置元数据，不拉真实业务数据。"
            when="首次使用、准备跑「静态快评」，或线上新增/改动了 ETL 需要更新本地代码时点击。"
            cost="弹窗选目录后后台执行，默认自动跳过已同步项，仅读观远不影响线上任务。"
            status={`当前已同步 ${etlCounts.synced}/${etlCounts.total} 个 ETL`}
          >
            <button type="button" className="btn" onClick={onOpenSyncModal}>
              <Layers size={12} />预同步 ETL
            </button>
          </PerfHoverTip>
          <div style={{ position: 'relative' }}>
            <PerfHoverTip
              title="静态快评（纯本地快速扫高危）"
              what="不启动 Spark，直接基于本地 SQL 语法树 + 观远真实表行数做规则体检，秒级给出风险分并汇入主榜。"
              when="先做完「预同步 ETL」后点击，用来几秒内先筛出一批有明显写法隐患（如宽表透传、大表连接）的任务。"
              cost="纯本地运行、零集群开销；仅扫描已预同步的 ETL，支持按目录范围选择。"
              status={
                quickStatus?.running
                  ? `后台快评进行中：${quickStatus.done}/${quickStatus.total}`
                  : `当前可扫描范围：已同步的 ${etlCounts.synced} 个 ETL`
              }
              suppressed={quickModalOpen}
            >
              <button
                type="button"
                className="btn"
                disabled={Boolean(quickStatus?.running)}
                onClick={() => setQuickModalOpen((v) => !v)}
              >
                {quickStatus?.running ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
                {quickStatus?.running ? `快评 ${quickStatus.done}/${quickStatus.total}` : '静态快评'}
              </button>
            </PerfHoverTip>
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
          <PerfHoverTip
            title="核验前排卡片（区分看板表与真僵尸）"
            what="批量检查榜单前 30 个「高算力、无下游 ETL 且无数据回写」的任务，确认输出表有没有被 BI 看板卡片直接引用。"
            when="想找「无消费僵尸表」下线止损前点一下，避免误杀直接供业务看板的核心表。"
            cost="后台并发 3 只读查观远血缘，结果缓存 24 小时（已在缓存内的会自动跳过）。"
            status={
              dsBatchStatus?.running
                ? `后台核验中：${dsBatchStatus.done}/${dsBatchStatus.total}`
                : counts?.cardCheckPending
                  ? `当前榜单有 ${counts.cardCheckPending} 个待核卡片任务，本次最多核验前 ${Math.min(30, counts.cardCheckPending)} 个`
                  : '当前前排待核验任务均已核验或在 24h 缓存期内'
            }
          >
            <button
              type="button"
              className="btn"
              disabled={Boolean(dsBatchStatus?.running)}
              onClick={() => void handleStartDownstreamBatch()}
            >
              {dsBatchStatus?.running ? <Loader2 size={12} className="spin" /> : <Radar size={12} />}
              {dsBatchStatus?.running
                ? `核验卡片 ${dsBatchStatus.done}/${dsBatchStatus.total}`
                : `核验前排卡片${counts?.cardCheckPending ? ` (${Math.min(30, counts.cardCheckPending)})` : ''}`}
            </button>
          </PerfHoverTip>
          <PerfHoverTip
            title="同步责任人 / 部门"
            what="从观远拉取全量 ETL 的创建/责任人，并调用本机钉钉 dws 解析其一级/子部门和岗位，供下方按部门与责任人筛选。"
            when="首次加载、人员调岗、或近期交接了大批 ETL 后点此更新归属关系。"
            cost="后台运行约 10–15 秒，结果缓存 24 小时；依赖本机钉钉 dws 登录态，不覆盖已手工校准的映射。"
            status={
              ownerSyncStatus?.running
                ? ownerSyncStatus.stage === 'guandata'
                  ? '正在从观远拉取全量 ETL 责任人…'
                  : '正在调用钉钉 dws 解析所属部门…'
                : ownerSyncStatus?.lastSyncedAt
                  ? `上次同步：${fmtTimeShort(ownerSyncStatus.lastSyncedAt)} · ${ownerSyncStatus.etlCount} 个 ETL · ${ownerSyncStatus.matchedCount + ownerSyncStatus.manualCount}/${ownerSyncStatus.ownerCount} 人已匹配部门`
                  : '尚未完成同步（空库首次进入时会自动后台触发）'
            }
          >
            <button
              type="button"
              className="btn"
              disabled={Boolean(ownerSyncStatus?.running)}
              onClick={() => void handleStartOwnerSync()}
            >
              {ownerSyncStatus?.running ? <Loader2 size={12} className="spin" /> : <Users size={12} />}
              {ownerSyncStatus?.running
                ? ownerSyncStatus.stage === 'guandata'
                  ? '拉取责任人…'
                  : '解析钉钉部门…'
                : '同步责任人/部门'}
            </button>
          </PerfHoverTip>
          {(ownerSyncStatus?.ownerCount ?? 0) > 0 && (
            <PerfHoverTip
              title="责任人 / 部门映射校准"
              what="手工处理「同名歧义」账号绑定，或为钉钉里查不到的账号（如已离职人员）指定归属部门。"
              when="按钮出现数字角标，或表格责任人列出现「待消歧 / 未匹配」时点击处理。"
              cost="弹窗保存后立即生效并持久保留，后续自动同步不会覆盖你的手工校准。"
              status={
                (ownerSyncStatus?.ambiguousCount || 0) + (ownerSyncStatus?.unmatchedCount || 0) > 0
                  ? `当前待处理：同名待消歧 ${ownerSyncStatus?.ambiguousCount || 0} 人 · 未匹配 ${ownerSyncStatus?.unmatchedCount || 0} 人`
                  : '当前全部责任人均已完成部门匹配或校准'
              }
            >
              <button
                type="button"
                className="btn"
                onClick={() => setOwnerModal({ open: true, ownerKey: null, seed: null })}
              >
                <UserCog size={12} />
                映射校准
                {(ownerSyncStatus?.ambiguousCount || 0) + (ownerSyncStatus?.unmatchedCount || 0) > 0 && (
                  <span className="perf-btn-badge">
                    {(ownerSyncStatus?.ambiguousCount || 0) + (ownerSyncStatus?.unmatchedCount || 0)}
                  </span>
                )}
              </button>
            </PerfHoverTip>
          )}
          <PerfHoverTip
            title="刷新线上运行快照"
            what={`向观远实时重新拉取近 ${days} 天运维运行历史，重算主榜的 P90 耗时、总 CPU 核时、频次与 24h 排队高峰。`}
            when="上方提示「缓存偏旧」，或刚优化完线上 ETL 想看最新一轮耗时变化时点击。"
            cost="实时请求观远只读接口，通常耗时数秒，刷新后会覆盖当前周期的本地快照缓存。"
            status={
              refreshing
                ? '正在向观远实时拉取最新运行历史…'
                : data?.fetchedAt
                  ? `当前快照时间：${fmtTimeShort(data.fetchedAt)}${data.stale ? '（缓存偏旧，建议刷新）' : ''}`
                  : null
            }
          >
            <button
              type="button"
              className="btn primary"
              disabled={refreshing || loading}
              onClick={() => void fetchRankings(days, true)}
            >
              <RefreshCw size={12} className={refreshing ? 'spin' : ''} />
              刷新线上
            </button>
          </PerfHoverTip>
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
      {ownerSyncStatus?.dwsAvailable === false && ownerSyncStatus.dwsError && (
        <div className="perf-notice info">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Building2 size={13} />
            钉钉部门解析暂不可用（{ownerSyncStatus.dwsError}），当前已展示观远责任人；可在终端登录 <code>dws</code> 后点「同步责任人/部门」或使用「映射校准」。
          </span>
        </div>
      )}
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
            ] as [BoardFilter, string, number][]
          ).map(([k, lbl, cnt]) => {
            const tip = FILTER_CHIP_TIPS[k]
            return (
              <PerfHoverTip
                key={k}
                title={tip.title}
                whatLabel="口径"
                what={tip.what}
                whenLabel="建议"
                when={tip.when}
                maxWidth={300}
              >
                <button
                  type="button"
                  className={'perf-chip' + (boardFilter === k ? ' on' : '') + (k === 'zombie_confirmed' && cnt > 0 ? ' danger' : '')}
                  onClick={() => setBoardFilter(k)}
                >
                  {lbl}
                  <span>{cnt}</span>
                </button>
              </PerfHoverTip>
            )
          })}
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
            className="perf-select perf-select-dept"
            value={deptFilter}
            onChange={(e) => {
              setDeptFilter(e.target.value)
              setOwnerFilter('')
            }}
            aria-label="按责任人部门筛选"
            title="按一级部门或具体子部门筛选（选一级部门包含其下全部子部门）"
          >
            <option value="">全部部门</option>
            {deptFacet.groups.map((g) => (
              <optgroup key={g.top} label={`${g.top} (${g.count})`}>
                <option value={`top:${g.top}`}>{`${g.top}（全部） (${g.count})`}</option>
                {g.children.map((ch) => (
                  <option key={ch.full} value={`path:${ch.full}`}>
                    {`　└ ${ch.label} (${ch.count})`}
                  </option>
                ))}
              </optgroup>
            ))}
            {(deptFacet.ambiguousCount > 0 || deptFacet.unmatchedCount > 0 || deptFacet.noneCount > 0) && (
              <optgroup label="待确认 / 未匹配">
                {deptFacet.ambiguousCount > 0 && (
                  <option value="__ambiguous__">{`同名待确认 (${deptFacet.ambiguousCount})`}</option>
                )}
                {deptFacet.unmatchedCount > 0 && (
                  <option value="__unmatched__">{`未匹配 / 可能已离职 (${deptFacet.unmatchedCount})`}</option>
                )}
                {deptFacet.noneCount > 0 && (
                  <option value="__none__">{`无责任人记录 (${deptFacet.noneCount})`}</option>
                )}
              </optgroup>
            )}
          </select>

          <select
            className="perf-select perf-select-owner"
            value={effectiveOwnerFilter}
            onChange={(e) => setOwnerFilter(e.target.value)}
            aria-label="按任务责任人筛选"
            title="按任务责任人筛选（随所选部门联动）"
          >
            <option value="">全部责任人{ownerFacet.length > 0 ? ` (${ownerFacet.length})` : ''}</option>
            {ownerFacet.map((o) => (
              <option key={o.ownerKey} value={o.ownerKey}>
                {`${o.label} (${o.count})`}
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
            <option value="avgCpuTimeSec">按单次平均 CPU 耗时</option>
            <option value="p90ExecSec">按 P90 纯执行耗时</option>
            <option value="totalExecSec">按周期累计耗时</option>
            <option value="runsPerDay">按日均运行频次</option>
            <option value="localScore">按风险分从低到高</option>
          </select>

          <div className="perf-search-inline">
            <Search size={12} className="muted" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索 ETL / 责任人 / 部门 / 热点…"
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
            <PerfHoverTip
              title="批量跑 Spark EXPLAIN（极速体检）"
              what="把勾选的 ETL（最多 20 个）加入后台队列，用本机 Spark 逐个生成执行计划与风险分。"
              when="想集中体检一批慢任务、又不想逐个点开详情页时使用。"
              cost="不拉真实业务数据；如果本机 Spark 未启动会自动拉起，完成后自动刷新榜单。"
              status={batchStatus?.running ? `后台队列运行中：${batchStatus.done}/${batchStatus.total}` : null}
            >
              <button
                type="button"
                className="btn primary"
                disabled={Boolean(batchStatus?.running)}
                onClick={() => void handleStartBatchExplain()}
              >
                <Zap size={12} />批量跑 Spark EXPLAIN ({selectedFlows.size})
              </button>
            </PerfHoverTip>
            <PerfHoverTip
              title="批量核查下游 BI 卡片"
              what="立即并发查询所勾选 ETL 的输出表是否被观远看板卡片直接引用，用于确认真实业务消费。"
              when="定向排查某几个疑似僵尸任务时使用，结果缓存 24 小时。"
              cost="并发 3 只读请求观远血缘接口，不改动任何线上配置。"
              status={dsBatchStatus?.running ? `后台核验中：${dsBatchStatus.done}/${dsBatchStatus.total}` : null}
            >
              <button
                type="button"
                className="btn"
                disabled={Boolean(dsBatchStatus?.running)}
                onClick={() => void handleStartDownstreamBatch(Array.from(selectedFlows))}
              >
                <Radar size={12} />批量核查下游卡片 ({selectedFlows.size})
              </button>
            </PerfHoverTip>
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
          <>
            <div className="perf-table-scroll perf-table-scroll-custom" ref={tableScrollRef}>
              <table className="perf-table perf-unified-table" ref={tableRef}>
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
                  <th>ETL 名称</th>
                  <th style={{ minWidth: 130 }}>责任人 / 部门</th>
                  <th>线上耗时</th>
                  <th>
                    <span className="perf-th-inline">
                      {sortBy === 'avgCpuTimeSec' ? '单次均算力 · 频次' : `${days}天总算力 · 频次`}
                      <PerfMetricHelp helpKey="total_cpu" />
                    </span>
                  </th>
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
                  const p90 = it.p90ExecSec || it.avgExecSec || 0
                  const ownerTopDept = it.owner ? formatOwnerTopDeptLabel(it.owner) : ''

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
                          </div>
                          <div className="perf-name-sub">
                            <span>{it.dirPath || (it.inLocalCatalog ? '根目录' : '未在本地目录中')}</span>
                            {it.outputCount >= 3 && (
                              <span className="perf-inline-warn">· {it.outputCount} 张输出表</span>
                            )}
                          </div>
                        </td>

                        {/* Owner & DingTalk Department */}
                        <td className="perf-owner-cell" onClick={(e) => e.stopPropagation()}>
                          {it.owner ? (
                            <div className="perf-cell-stack" title={formatOwnerTooltip(it.owner)}>
                              <div className="perf-cell-line">
                                <button
                                  type="button"
                                  className={
                                    'perf-owner-name-btn' + (effectiveOwnerFilter === it.owner.ownerKey ? ' on' : '')
                                  }
                                  onClick={() =>
                                    setOwnerFilter((prev) => (prev === it.owner!.ownerKey ? '' : it.owner!.ownerKey))
                                  }
                                  title={`点击按责任人「${it.owner.displayName}」筛选`}
                                >
                                  {it.owner.displayName}
                                </button>
                                {(it.owner.matchStatus === 'ambiguous' ||
                                  it.owner.matchStatus === 'unmatched' ||
                                  it.owner.matchStatus === 'manual') && (
                                  <span
                                    className={
                                      'perf-mini-tag' +
                                      (it.owner.matchStatus === 'ambiguous'
                                        ? ' warn'
                                        : it.owner.matchStatus === 'unmatched'
                                          ? ' bad'
                                          : '')
                                    }
                                  >
                                    {it.owner.matchStatus === 'ambiguous'
                                      ? '待消歧'
                                      : it.owner.matchStatus === 'unmatched'
                                        ? '未匹配'
                                        : '已校准'}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  className="perf-owner-edit-icon"
                                  title="校准责任人与钉钉部门映射"
                                  onClick={() =>
                                    setOwnerModal({
                                      open: true,
                                      ownerKey: it.owner!.ownerKey,
                                      seed: it.owner!,
                                    })
                                  }
                                >
                                  <Pencil size={11} />
                                </button>
                              </div>
                              <div className="perf-cell-sub perf-owner-dept-line">
                                {ownerTopDept ? (
                                  <span>{ownerTopDept}</span>
                                ) : it.owner.matchStatus === 'ambiguous' ? (
                                  <button
                                    type="button"
                                    className="perf-inline-btn"
                                    onClick={() =>
                                      setOwnerModal({
                                        open: true,
                                        ownerKey: it.owner!.ownerKey,
                                        seed: it.owner!,
                                      })
                                    }
                                  >
                                    去消歧 ({it.owner.candidates?.length || 2}人)
                                  </button>
                                ) : it.owner.matchStatus === 'unmatched' ? (
                                  <span style={{ color: '#94a3b8' }}>可能已离职</span>
                                ) : it.owner.matchStatus === 'dws_unavailable' ? (
                                  <span style={{ color: '#d97706' }}>需登录 dws</span>
                                ) : (
                                  <span>待同步部门</span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <span className="muted small">—</span>
                          )}
                        </td>

                        {/* Online Duration (P90 + Avg) */}
                        <td>
                          {it.hasOnline ? (
                            <div className="perf-cell-stack">
                              <div className="perf-cell-line">
                                <b className="perf-num">{fmtSec(p90)}</b>
                              </div>
                              <div className="perf-cell-sub">均 {fmtSec(it.avgExecSec)}</div>
                            </div>
                          ) : (
                            <span className="muted small">近{days}天未运行</span>
                          )}
                        </td>

                        {/* Total / Avg CPU Hours & Frequency */}
                        <td>
                          {it.hasOnline ? (
                            <div className="perf-cell-stack">
                              <div className="perf-cell-line">
                                {sortBy === 'avgCpuTimeSec' ? (
                                  <b className="perf-num" title="单次平均 CPU 耗时（已完成运行均值）">
                                    {fmtCpuHours(it.avgCpuTimeSec)}
                                  </b>
                                ) : (
                                  <b className="perf-num">{fmtCpuHours(it.totalCpuTimeSec)}</b>
                                )}
                              </div>
                              <div className="perf-cell-sub">
                                {sortBy === 'avgCpuTimeSec' ? (
                                  <>
                                    总 {fmtCpuHours(it.totalCpuTimeSec)}
                                    {' · '}
                                  </>
                                ) : it.avgCpuTimeSec != null && it.avgCpuTimeSec > 0 ? (
                                  <>
                                    均 {fmtCpuHours(it.avgCpuTimeSec)}
                                    {' · '}
                                  </>
                                ) : null}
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
                              {(it.downstreamWritebacks ?? 0) > 0 && (
                                <span
                                  className="perf-wb-pill"
                                  title={formatWritebackTooltip(
                                    it.downstreamWritebacks ?? 0,
                                    it.writebackTypes,
                                    it.writebackTasks,
                                  )}
                                >
                                  回写 {it.downstreamWritebacks}
                                  {formatWritebackTypeSummary(it.writebackTypes)
                                    ? ` (${formatWritebackTypeSummary(it.writebackTypes)})`
                                    : ''}
                                </span>
                              )}
                            </div>
                            <div className="perf-cell-sub">
                              {it.cardVerified ? (
                                <span
                                  style={{
                                    color:
                                      it.downstreamEtlCount === 0 &&
                                      (it.downstreamCards ?? 0) === 0 &&
                                      (it.downstreamWritebacks ?? 0) === 0
                                        ? '#dc2626'
                                        : '#166534',
                                    fontWeight: 600,
                                  }}
                                >
                                  卡片 {it.downstreamCards ?? 0}
                                  {it.downstreamPages ? ` (${it.downstreamPages}页)` : ''}
                                </span>
                              ) : it.flowId && it.downstreamEtlCount === 0 && (it.downstreamWritebacks ?? 0) === 0 ? (
                                <button
                                  type="button"
                                  className="perf-inline-btn"
                                  disabled={checkingDownstream.has(it.flowId)}
                                  onClick={() => void handleCheckSingleDownstream(it.flowId!, false)}
                                >
                                  {checkingDownstream.has(it.flowId) ? '核验中…' : '查卡片'}
                                </button>
                              ) : (it.downstreamWritebacks ?? 0) > 0 && it.downstreamEtlCount === 0 ? (
                                <span className="muted" style={{ color: '#166534' }}>已由回写确认消费</span>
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
                                {(it.writebackTasks?.length || 0) > 0 && (
                                  <span
                                    className="perf-wb-pill"
                                    title={formatWritebackTooltip(
                                      it.downstreamWritebacks ?? it.writebackTasks!.length,
                                      it.writebackTypes,
                                      it.writebackTasks,
                                    )}
                                  >
                                    回写任务：{it.writebackTasks!.slice(0, 3).map((t) => `${t.name}(${t.typeLabel})`).join('、')}
                                    {(it.downstreamWritebacks ?? 0) > 3 ? ` 等${it.downstreamWritebacks}个` : ''}
                                  </span>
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
          <PerfStickyHScroll
            scrollRef={tableScrollRef}
            contentRef={tableRef}
            active={active}
            contentVersion={`${filteredItems.length}:${expandedRows.size}:${days}`}
          />
          </>
        )}
      </div>

      {ownerModal.open && (
        <PerfOwnerEditModal
          initialOwnerKey={ownerModal.ownerKey}
          seedOwner={ownerModal.seed}
          onClose={() => setOwnerModal({ open: false, ownerKey: null, seed: null })}
          onSaved={() => {
            void fetchRankings(days, false)
            onDataChanged()
          }}
        />
      )}
    </div>
  )
}
