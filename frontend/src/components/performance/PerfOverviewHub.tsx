import {
  Activity,
  Clock,
  Flame,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  TriangleAlert,
  Zap,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type PerfBatchExplainStatus,
  type PerfLeaderboardItem,
  type PerfLeaderboardResponse,
  type PerfOverview,
  type PerfQuickAuditResponse,
} from '../../api'

type HubTab = 'leaderboard' | 'quick_audit' | 'recent'
type LeaderSort = 'avgExecSec' | 'maxExecSec' | 'avgCpuTimeSec' | 'avgQueueRatio' | 'unstableRate'

const PRESET_DIRS = [
  { label: '全部已同步目录', value: '' },
  { label: '数据仓库ETL', value: '数据仓库ETL' },
  { label: '原数据仓库ETL', value: '数据仓库ETL / 1、原数据仓库ETL' },
  { label: '销售业务线', value: '销售业务线' },
  { label: '业务部ETL', value: '业务部ETL' },
]

function fmtSec(sec: number | null | undefined): string {
  if (sec == null) return '—'
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const r = Math.round(sec % 60)
  if (m < 60) return `${m}m ${r}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

function fmtRowsCn(n: number | null | undefined): string {
  if (!n || n <= 0) return '—'
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)}亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`
  return n.toLocaleString()
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 19).replace('T', ' ')
}

function scorePillClass(score: number): 'ok' | 'warn' | 'bad' {
  if (score >= 80) return 'ok'
  if (score >= 55) return 'warn'
  return 'bad'
}

interface Props {
  active: boolean
  overview: PerfOverview | null
  onOpenFlow: (flowId: string, opts?: { title?: string; dirPath?: string; runId?: number }) => void
  onRefreshAll: () => void
  onNotice: (n: { kind: 'ok' | 'err' | 'info'; text: string } | null) => void
}

export default function PerfOverviewHub({
  active,
  overview,
  onOpenFlow,
  onRefreshAll,
  onNotice,
}: Props) {
  const [hubTab, setHubTab] = useState<HubTab>('leaderboard')

  // Slow-ETL Leaderboard state
  const [days, setDays] = useState(7)
  const [lb, setLb] = useState<PerfLeaderboardResponse | null>(null)
  const [lbLoading, setLbLoading] = useState(false)
  const [lbSearch, setLbSearch] = useState('')
  const [lbTriage, setLbTriage] = useState<string>('all')
  const [lbSort, setLbSort] = useState<LeaderSort>('avgExecSec')

  // Directory Quick Audit state
  const [qaPrefix, setQaPrefix] = useState('')
  const [qaFilter, setQaFilter] = useState<'all' | 'high_risk' | 'poor'>('all')
  const [qaSearch, setQaSearch] = useState('')
  const [qa, setQa] = useState<PerfQuickAuditResponse | null>(null)
  const [qaLoading, setQaLoading] = useState(false)

  // Shared checkbox selection for batch Spark EXPLAIN (max 20)
  const [selectedFlows, setSelectedFlows] = useState<Set<string>>(() => new Set())
  const [batchState, setBatchState] = useState<PerfBatchExplainStatus | null>(overview?.batchExplain ?? null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadLeaderboard = useCallback(
    async (targetDays = days, refresh = false) => {
      setLbLoading(true)
      try {
        const res = await api.perfLeaderboard(targetDays, refresh)
        if (!mountedRef.current) return
        setLb(res)
        if (res.warning) onNotice({ kind: 'info', text: res.warning })
      } catch (e) {
        if (mountedRef.current) onNotice({ kind: 'err', text: `加载观远慢 ETL 榜失败：${errorText(e)}` })
      } finally {
        if (mountedRef.current) setLbLoading(false)
      }
    },
    [days, onNotice],
  )

  const loadQuickAudit = useCallback(
    async (prefix = qaPrefix, filter = qaFilter, qStr = qaSearch) => {
      setQaLoading(true)
      try {
        const res = await api.perfQuickAuditList({ dirPrefix: prefix, filter, q: qStr })
        if (!mountedRef.current) return
        setQa(res)
        setBatchState(res.batchExplain)
      } catch (e) {
        if (mountedRef.current) onNotice({ kind: 'err', text: `加载目录快评失败：${errorText(e)}` })
      } finally {
        if (mountedRef.current) setQaLoading(false)
      }
    },
    [qaPrefix, qaFilter, qaSearch, onNotice],
  )

  // Load current hub tab data when overview becomes active
  useEffect(() => {
    if (!active) return
    let cancelled = false
    if (hubTab === 'leaderboard' && !lb) {
      const run = async () => {
        try {
          const res = await api.perfLeaderboard(days, false)
          if (cancelled || !mountedRef.current) return
          setLb(res)
          if (res.warning) onNotice({ kind: 'info', text: res.warning })
        } catch (e) {
          if (!cancelled && mountedRef.current) onNotice({ kind: 'err', text: `加载观远慢 ETL 榜失败：${errorText(e)}` })
        }
      }
      void run()
    } else if (hubTab === 'quick_audit') {
      const run = async () => {
        try {
          const res = await api.perfQuickAuditList({ dirPrefix: qaPrefix, filter: qaFilter, q: qaSearch })
          if (cancelled || !mountedRef.current) return
          setQa(res)
          setBatchState(res.batchExplain)
        } catch (e) {
          if (!cancelled && mountedRef.current) onNotice({ kind: 'err', text: `加载目录快评失败：${errorText(e)}` })
        }
      }
      void run()
    }
    return () => {
      cancelled = true
    }
  }, [active, hubTab, days, lb, qaPrefix, qaFilter, qaSearch, onNotice])

  // Poll quick-audit progress while running
  const qaRunning = Boolean(qa?.status?.running || overview?.quickAudit?.running)
  useEffect(() => {
    if (!active || !qaRunning) return
    const timer = setInterval(async () => {
      try {
        const res = await api.perfQuickAuditList({ dirPrefix: qaPrefix, filter: qaFilter, q: qaSearch })
        if (!mountedRef.current) return
        setQa(res)
        if (!res.status.running) {
          onRefreshAll()
          onNotice({
            kind: res.status.error ? 'err' : 'ok',
            text: res.status.error
              ? `目录快评异常：${res.status.error}`
              : `目录静态快评完成：已评分 ${res.status.scored}/${res.status.total} 个 ETL${res.status.unsynced > 0 ? `（另有 ${res.status.unsynced} 个尚未预同步）` : ''}`,
          })
        }
      } catch {
        // ignore transient poll error
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [active, qaRunning, qaPrefix, qaFilter, qaSearch, onRefreshAll, onNotice])

  // Poll batch Spark EXPLAIN queue while running
  const batchRunning = Boolean(batchState?.running || overview?.batchExplain?.running)
  useEffect(() => {
    if (!active || !batchRunning) return
    const timer = setInterval(async () => {
      try {
        const st = await api.perfBatchExplainStatus()
        if (!mountedRef.current) return
        setBatchState(st)
        if (!st.running) {
          onRefreshAll()
          if (hubTab === 'quick_audit') void loadQuickAudit(qaPrefix, qaFilter, qaSearch)
          if (hubTab === 'leaderboard' && lb?.available) void loadLeaderboard(days, false)
          onNotice({
            kind: st.error ? 'err' : 'ok',
            text: st.error
              ? `批量 Spark EXPLAIN 异常：${st.error}`
              : `批量 Spark EXPLAIN 完成：成功 ${st.succeeded}/${st.total}${st.failed > 0 ? `（失败 ${st.failed}）` : ''}`,
          })
        }
      } catch {
        // ignore transient poll error
      }
    }, 1800)
    return () => clearInterval(timer)
  }, [active, batchRunning, hubTab, lb?.available, days, qaPrefix, qaFilter, qaSearch, loadLeaderboard, loadQuickAudit, onRefreshAll, onNotice])

  const handleStartQuickAudit = async () => {
    try {
      const st = await api.perfQuickAuditStart({ dirPrefix: qaPrefix.trim() })
      setQa((prev) => (prev ? { ...prev, status: st } : prev))
      onNotice({
        kind: 'info',
        text: qaPrefix.trim()
          ? `正在对目录「${qaPrefix.trim()}」执行纯本地 AST + 规模快评…`
          : '正在对全部已预同步 ETL 执行纯本地 AST + 规模快评…',
      })
      void loadQuickAudit(qaPrefix, qaFilter, qaSearch)
    } catch (e) {
      onNotice({ kind: 'err', text: `启动目录快评失败：${errorText(e)}` })
    }
  }

  const toggleSelect = (flowId: string) => {
    setSelectedFlows((prev) => {
      const next = new Set(prev)
      if (!next.delete(flowId)) {
        if (next.size >= 20) return prev
        next.add(flowId)
      }
      return next
    })
  }

  const handleStartBatchExplain = async () => {
    const ids = Array.from(selectedFlows)
    if (ids.length === 0) return
    try {
      const st = await api.perfBatchExplainStart(ids)
      setBatchState(st)
      setSelectedFlows(new Set())
      onNotice({ kind: 'info', text: `已提交 ${ids.length} 个 ETL 进入后台真实规模 Spark EXPLAIN 队列…` })
    } catch (e) {
      onNotice({ kind: 'err', text: `启动批量 EXPLAIN 失败：${errorText(e)}` })
    }
  }

  const filteredLeaderboard = useMemo<PerfLeaderboardItem[]>(() => {
    const items = lb?.items || []
    const needle = lbSearch.trim().toLowerCase()
    const out = items.filter((it) => {
      if (lbTriage !== 'all' && it.triage?.kind !== lbTriage) return false
      if (needle) {
        const hay = `${it.objectName} ${it.dirPath} ${it.flowId || ''}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
    return out.slice().sort((a, b) => {
      const av = Number(a[lbSort] ?? -1)
      const bv = Number(b[lbSort] ?? -1)
      return bv - av
    })
  }, [lb, lbSearch, lbTriage, lbSort])

  const activeBatch = batchState?.running ? batchState : overview?.batchExplain?.running ? overview.batchExplain : null

  return (
    <div className="perf-card" style={{ paddingTop: 6, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div className="perf-tabs" style={{ borderBottom: 0 }}>
          <button
            type="button"
            className={'perf-tab-btn' + (hubTab === 'leaderboard' ? ' on' : '')}
            onClick={() => setHubTab('leaderboard')}
          >
            <Clock size={14} />观远线上慢 ETL 巡检榜 {lb?.available ? `(${lb.etlCount})` : ''}
          </button>
          <button
            type="button"
            className={'perf-tab-btn' + (hubTab === 'quick_audit' ? ' on' : '')}
            onClick={() => setHubTab('quick_audit')}
          >
            <Flame size={14} />目录静态烂分榜（快评） {qa ? `(${qa.counts.total})` : ''}
          </button>
          <button
            type="button"
            className={'perf-tab-btn' + (hubTab === 'recent' ? ' on' : '')}
            onClick={() => setHubTab('recent')}
          >
            <Activity size={14} />最近分析报告 ({overview?.recentRuns.length ?? 0})
          </button>
        </div>

        <div className="perf-actions">
          {selectedFlows.size > 0 && (
            <button
              type="button"
              className="btn primary"
              disabled={Boolean(activeBatch)}
              onClick={() => void handleStartBatchExplain()}
              title="对勾选的重点 ETL 后台串行跑完整真实规模 Spark EXPLAIN（上限 20 个）"
            >
              <Zap size={12} />批量跑 Spark EXPLAIN ({selectedFlows.size})
            </button>
          )}
          {selectedFlows.size > 0 && (
            <button type="button" className="btn" onClick={() => setSelectedFlows(new Set())}>
              清空勾选
            </button>
          )}
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--line)', marginTop: -12 }} />

      {activeBatch && (
        <div className="perf-notice info">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Loader2 size={13} className="spin" />
            正在后台批量执行 Spark EXPLAIN：{activeBatch.done}/{activeBatch.total}
            {activeBatch.currentFlowName ? `（当前：${activeBatch.currentFlowName}）` : ''}
          </span>
        </div>
      )}

      {/* ---- Tab 1: Guandata Online Slow-ETL Leaderboard ---- */}
      {hubTab === 'leaderboard' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="perf-filter-chips">
              {[1, 3, 7, 14].map((d) => (
                <button
                  key={d}
                  type="button"
                  className={'perf-chip' + (days === d ? ' on' : '')}
                  disabled={lbLoading}
                  onClick={() => {
                    setDays(d)
                    void loadLeaderboard(d, false)
                  }}
                >
                  近 {d} 天
                </button>
              ))}
            </div>

            <div className="perf-search" style={{ width: 220 }}>
              <Search size={12} className="muted" />
              <input
                value={lbSearch}
                onChange={(e) => setLbSearch(e.target.value)}
                placeholder="筛选 ETL 名称或目录"
              />
            </div>

            <select
              className="perf-select"
              value={lbTriage}
              onChange={(e) => setLbTriage(e.target.value)}
            >
              <option value="all">全部归因类型</option>
              <option value="skew_or_serial">疑似倾斜/单核</option>
              <option value="timeout_or_unstable">易超时/失败</option>
              <option value="queue_bound">排队主导</option>
              <option value="compute_scan_heavy">高算力扫描</option>
              <option value="healthy">执行平稳</option>
            </select>

            <select
              className="perf-select"
              value={lbSort}
              onChange={(e) => setLbSort(e.target.value as LeaderSort)}
            >
              <option value="avgExecSec">按平均纯执行时长</option>
              <option value="maxExecSec">按峰值纯执行时长</option>
              <option value="avgCpuTimeSec">按平均 CPU 核时</option>
              <option value="avgQueueRatio">按排队占比</option>
              <option value="unstableRate">按超时/失败率</option>
            </select>

            <span className="grow" />
            {lb?.fetchedAt && (
              <span className="small muted">
                {lb.cached ? '缓存于 ' : '刷新于 '}
                {fmtTime(lb.fetchedAt)}
              </span>
            )}
            <button
              type="button"
              className="btn"
              disabled={lbLoading}
              onClick={() => void loadLeaderboard(days, true)}
            >
              {lbLoading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
              刷新线上榜单
            </button>
          </div>

          {lbLoading && !lb ? (
            <div className="perf-empty-state">
              <Loader2 size={22} className="spin" />
              <div>正在从观远运维历史聚合近 {days} 天全量慢 ETL 排行（最多等待 60s）…</div>
            </div>
          ) : lb && !lb.available ? (
            <div className="perf-empty-state">
              <TriangleAlert size={24} color="#dc2626" />
              <div style={{ fontWeight: 600, color: 'var(--text)' }}>{lb.error || '线上榜单暂不可用'}</div>
              <button type="button" className="btn primary" onClick={() => void loadLeaderboard(days, true)}>
                <RefreshCw size={12} />重试拉取
              </button>
            </div>
          ) : filteredLeaderboard.length === 0 ? (
            <div className="perf-empty-state">
              <Clock size={24} className="muted" />
              <div>近 {days} 天当前筛选条件下暂无 ETL 运行记录</div>
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="perf-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }} />
                    <th>观远 ETL</th>
                    <th>线上归因</th>
                    <th>均值 / 峰值纯执行</th>
                    <th>排队（占比）</th>
                    <th>CPU 核时 / 并行度</th>
                    <th>稳定性</th>
                    <th>本地健康分</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredLeaderboard.slice(0, 100).map((it) => {
                    const canOpen = Boolean(it.flowId)
                    const checked = Boolean(it.flowId && selectedFlows.has(it.flowId))
                    const qPct = Math.round((it.avgQueueRatio || 0) * 100)
                    return (
                      <tr
                        key={`${it.objectId || it.objectName}`}
                        className={canOpen ? 'clickable' : ''}
                        onClick={() =>
                          it.flowId &&
                          onOpenFlow(it.flowId, {
                            title: it.objectName,
                            dirPath: it.dirPath,
                            runId: it.latestRunId ?? undefined,
                          })
                        }
                      >
                        <td onClick={(e) => e.stopPropagation()}>
                          {it.flowId && (
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleSelect(it.flowId!)}
                            />
                          )}
                        </td>
                        <td>
                          <div style={{ fontWeight: 600 }}>{it.objectName}</div>
                          <div className="muted" style={{ fontSize: 11 }}>
                            {it.dirPath || (it.inLocalCatalog ? '根目录' : '未在本地目录')}
                            {it.nodeCount > 0 ? ` · ${it.nodeCount} 节点` : ''}
                          </div>
                        </td>
                        <td>
                          <span
                            className={'perf-pill ' + (it.triage?.tone === 'info' ? 'sample' : it.triage?.tone || 'muted')}
                            title={it.triage?.detail || ''}
                          >
                            {it.triage?.label || '—'}
                          </span>
                        </td>
                        <td style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          <strong style={{ color: it.avgExecSec >= 1200 ? '#dc2626' : it.avgExecSec >= 300 ? '#d97706' : undefined }}>
                            {fmtSec(it.avgExecSec)}
                          </strong>
                          <span className="muted"> / {fmtSec(it.maxExecSec)}</span>
                        </td>
                        <td style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          {fmtSec(it.avgQueueSec)}
                          <span className="muted"> ({qPct}%)</span>
                        </td>
                        <td style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          {fmtSec(it.avgCpuTimeSec)}
                          {it.avgParallelism != null && (
                            <span
                              className="perf-pill muted"
                              style={{
                                marginLeft: 6,
                                color: it.avgExecSec >= 300 && it.avgParallelism <= 4 ? '#dc2626' : undefined,
                              }}
                            >
                              {it.avgParallelism.toFixed(1)} 核
                            </span>
                          )}
                        </td>
                        <td style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          <span>{it.runCount} 次</span>
                          {(it.failedCount + it.canceledCount) > 0 && (
                            <span className="perf-pill bad" style={{ marginLeft: 5 }}>
                              异常 {it.failedCount + it.canceledCount}
                            </span>
                          )}
                        </td>
                        <td>
                          {it.localScore != null ? (
                            <span className={'perf-pill ' + scorePillClass(it.localScore)}>
                              {it.localScoreKind === 'quick' ? '快评 ' : ''}
                              {it.localScore}分
                            </span>
                          ) : (
                            <span className="muted small">未体检</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ---- Tab 2: Directory Pure-Python AST + Scale Quick Audit Leaderboard ---- */}
      {hubTab === 'quick_audit' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <select
              className="perf-select"
              value={qaPrefix}
              onChange={(e) => setQaPrefix(e.target.value)}
            >
              {PRESET_DIRS.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>

            <div className="perf-filter-chips">
              {(
                [
                  ['all', '全部', qa?.counts.total ?? 0],
                  ['high_risk', '含高危', qa?.counts.highRisk ?? 0],
                  ['poor', '60分以下', qa?.counts.poor ?? 0],
                ] as const
              ).map(([k, lbl, n]) => (
                <button
                  key={k}
                  type="button"
                  className={'perf-chip' + (qaFilter === k ? ' on' : '')}
                  onClick={() => setQaFilter(k)}
                >
                  {lbl} ({n})
                </button>
              ))}
            </div>

            <div className="perf-search" style={{ width: 200 }}>
              <Search size={12} className="muted" />
              <input
                value={qaSearch}
                onChange={(e) => setQaSearch(e.target.value)}
                placeholder="筛选 ETL 或病根关键词"
              />
            </div>

            <span className="grow" />
            <button
              type="button"
              className="btn primary"
              disabled={qaRunning}
              onClick={() => void handleStartQuickAudit()}
              title="不启动 Spark，纯本地 AST + 真实表规模秒级批量扫描已预同步 ETL 并按烂分排序"
            >
              {qaRunning ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
              {qaRunning
                ? `快评中 ${qa?.status.done ?? 0}/${qa?.status.total ?? 0}`
                : '秒级批量快评打分'}
            </button>
          </div>

          {qa && qa.counts.totalInDir > qa.counts.syncedInDir && (
            <div className="small muted">
              当前目录下共 {qa.counts.totalInDir} 个 ETL，已预同步 {qa.counts.syncedInDir} 个（未预同步的 ETL 需先点击右上角「预同步观远 ETL」才会纳入快评）。
            </div>
          )}

          {qaLoading && !qa ? (
            <div className="perf-empty-state">
              <Loader2 size={22} className="spin" />
              <div>加载目录静态快评结果…</div>
            </div>
          ) : !qa || qa.items.length === 0 ? (
            <div className="perf-empty-state">
              <Sparkles size={26} className="muted" />
              <div style={{ fontWeight: 600, color: 'var(--text)' }}>暂无目录静态快评记录</div>
              <div className="small">点击右上角「秒级批量快评打分」，几秒即可用新版 AST + 真实表规模算法给目录下全部已同步 ETL 打出烂分榜。</div>
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="perf-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }} />
                    <th>ETL（按最烂优先）</th>
                    <th>快评健康分</th>
                    <th>计划 / 倾斜 / Shuffle</th>
                    <th>最大源表规模</th>
                    <th>头号病根</th>
                    <th>正式体检</th>
                  </tr>
                </thead>
                <tbody>
                  {qa.items.slice(0, 120).map((it) => {
                    const checked = selectedFlows.has(it.flowId)
                    const subs = it.subScores || {}
                    return (
                      <tr
                        key={it.flowId}
                        className="clickable"
                        onClick={() =>
                          onOpenFlow(it.flowId, {
                            title: it.flowName,
                            dirPath: it.dirPath,
                            runId: it.latestRunId ?? undefined,
                          })
                        }
                      >
                        <td onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSelect(it.flowId)}
                          />
                        </td>
                        <td>
                          <div style={{ fontWeight: 600 }}>{it.flowName}</div>
                          <div className="muted" style={{ fontSize: 11 }}>{it.dirPath || '根目录'}</div>
                        </td>
                        <td>
                          <span className={'perf-pill ' + scorePillClass(it.riskScore)}>
                            {it.riskScore}分
                            {(it.riskCounts.high ?? 0) > 0 ? ` · 高危${it.riskCounts.high}` : ''}
                          </span>
                        </td>
                        <td style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }} className="small">
                          <span>{subs.planStructure ?? '—'}</span>
                          <span className="muted"> / </span>
                          <span style={{ color: (subs.skewRisk ?? 100) < 60 ? '#dc2626' : undefined, fontWeight: (subs.skewRisk ?? 100) < 60 ? 650 : 400 }}>
                            {subs.skewRisk ?? '—'}
                          </span>
                          <span className="muted"> / </span>
                          <span>{subs.shuffleScan ?? '—'}</span>
                        </td>
                        <td style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          {fmtRowsCn(it.maxInputRows)}
                        </td>
                        <td style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={it.topIssue}>
                          {it.topIssue || '—'}
                        </td>
                        <td>
                          {it.latestRunScore != null ? (
                            <span className={'perf-pill ' + scorePillClass(it.latestRunScore)}>
                              {it.latestRunMode === 'profile' ? '实跑' : 'EXPLAIN'} {it.latestRunScore}分
                            </span>
                          ) : (
                            <span className="muted small">未跑 Spark</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ---- Tab 3: Recent Runs ---- */}
      {hubTab === 'recent' && (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
            <span className="small muted">最近 15 次单 ETL 完整 Spark EXPLAIN / 实跑剖析记录</span>
            <button type="button" className="btn" onClick={onRefreshAll}>
              <RefreshCw size={12} />刷新
            </button>
          </div>
          {!overview || overview.recentRuns.length === 0 ? (
            <div className="perf-empty-state">
              <Sparkles size={26} className="muted" />
              <div style={{ fontWeight: 600, color: 'var(--text)' }}>还没有性能分析记录</div>
              <div className="small">请从上方慢 ETL 巡检榜或左侧目录树选择任意观远 ETL，点击「极速体检（EXPLAIN）」秒出执行计划与中文诊断。</div>
            </div>
          ) : (
            <table className="perf-table">
              <thead>
                <tr>
                  <th>观远 ETL</th>
                  <th>模式</th>
                  <th>健康分 / 较上次</th>
                  <th>线上纯执行 / 归因</th>
                  <th>本机耗时</th>
                  <th>瓶颈结论</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {overview.recentRuns.map((r) => (
                  <tr
                    key={r.id}
                    className="clickable"
                    onClick={() =>
                      onOpenFlow(r.flowId, {
                        title: r.flowName,
                        dirPath: r.dirPath,
                        runId: r.id,
                      })
                    }
                  >
                    <td>
                      <div style={{ fontWeight: 600 }}>{r.flowName}</div>
                      <div className="muted" style={{ fontSize: 11 }}>{r.dirPath || '根目录'}</div>
                    </td>
                    <td>
                      <span className={'perf-pill ' + (r.mode === 'profile' ? 'sample' : 'muted')}>
                        {r.mode === 'profile' ? '实跑剖析' : 'EXPLAIN'}
                      </span>
                    </td>
                    <td>
                      {r.status === 'running' ? (
                        <span className="perf-pill sample"><Loader2 size={10} className="spin" />分析中</span>
                      ) : r.status !== 'done' ? (
                        <span className="perf-pill bad">{r.status === 'failed' ? '失败' : '中断'}</span>
                      ) : (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <span className={'perf-pill ' + ((r.riskCounts?.high ?? 0) > 0 ? 'bad' : r.riskScore >= 80 ? 'ok' : 'warn')}>
                            {r.riskScore}分{(r.riskCounts?.high ?? 0) > 0 ? ` · 高危${r.riskCounts.high}` : ''}
                          </span>
                          {r.scoreDelta != null && r.scoreDelta !== 0 && (
                            <span
                              className="small"
                              style={{
                                fontWeight: 650,
                                color: r.scoreDelta > 0 ? '#16a34a' : '#dc2626',
                              }}
                            >
                              {r.scoreDelta > 0 ? `+${r.scoreDelta}` : r.scoreDelta}
                            </span>
                          )}
                        </span>
                      )}
                    </td>
                    <td>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <span>{fmtSec(r.onlineExecSec ?? r.onlineDurationSec)}</span>
                        {r.onlineTriage && (
                          <span className={'perf-pill ' + (r.onlineTriage.tone === 'info' ? 'sample' : r.onlineTriage.tone)}>
                            {r.onlineTriage.label}
                          </span>
                        )}
                      </span>
                    </td>
                    <td>{r.mode === 'profile' ? `${(r.totalLocalMs / 1000).toFixed(2)}s` : `${((r.elapsedMs ?? 0) / 1000).toFixed(1)}s`}</td>
                    <td style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.headline || r.error || ''}>
                      {r.error || r.headline || '—'}
                    </td>
                    <td className="muted" style={{ whiteSpace: 'nowrap' }}>{fmtTime(r.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  )
}
