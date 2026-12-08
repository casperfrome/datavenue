import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  ExternalLink,
  GitCompareArrows,
  RefreshCw,
  TrendingUp,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PerfOnlineHistory, PerfRunDetail } from '../../api'
import EChart, { type MonitorChartOption } from '../monitor/EChart'
import { fmtMs, fmtSec, scoreTone } from './perfFormat'

interface Props {
  run: PerfRunDetail
  online: PerfOnlineHistory | null | undefined
  computeStepCount: number
  refreshingOnline?: boolean
  onRefreshOnline?: () => void
  onJumpStep?: (stepId: string | null) => void
}

export default function PerfSummaryHeader({
  run,
  online,
  computeStepCount,
  refreshingOnline,
  onRefreshOnline,
}: Props) {
  const [drawer, setDrawer] = useState<'none' | 'trend' | 'diff'>('none')

  const tone = scoreTone(run.riskScore)
  const highCnt = run.riskCounts?.high ?? 0
  const medCnt = run.riskCounts?.medium ?? 0
  const infoCnt = run.riskCounts?.info ?? 0
  const probeDoneCnt = (run.probeResults || []).filter((p) => p.status === 'ok').length
  const runDiff = run.diff

  const subScoreItems = useMemo(() => {
    const s = run.subScores
    if (!s || s.planStructure == null) return []
    return [
      { key: 'planStructure', label: '计划结构', val: s.planStructure },
      { key: 'skewRisk', label: '倾斜/发散', val: s.skewRisk ?? 100 },
      { key: 'shuffleScan', label: 'Shuffle/扫描', val: s.shuffleScan ?? 100 },
      { key: 'onlineHealth', label: '线上实况', val: s.onlineHealth ?? null },
    ]
  }, [run.subScores])

  const inputScopeBrief = useMemo(() => {
    if (run.mode === 'explain') {
      return run.chainPlan?.scaleAdjusted ? '0 数据 · 真实规模还原' : '0 数据 · 静态空表'
    }
    const fullCnt = run.inputSources.filter((s) => s.sourceType === 'monitor_full').length
    const smpCnt = run.inputSources.filter((s) => s.sourceType === 'sample').length
    const parts = []
    if (fullCnt > 0) parts.push(`${fullCnt} 完整`)
    if (smpCnt > 0) parts.push(`${smpCnt} 抽样`)
    const base = parts.length ? parts.join(' + ') : '本机实跑'
    return `${base} · 内存缓存零落盘`
  }, [run.mode, run.inputSources, run.chainPlan?.scaleAdjusted])

  const primarySkewRatio = useMemo(() => {
    const chainSkew = run.sparkUi?.chainSummary?.maxSkewRatio
    if (chainSkew != null && (run.sparkUi?.chainSummary?.stageCount ?? 0) > 0) {
      return chainSkew
    }
    return run.sparkUi?.summary?.maxSkewRatio ?? 1
  }, [run.sparkUi])

  const stepSkewRatio = run.sparkUi?.stepSummary?.maxSkewRatio

  const onlineTrendOption = useMemo<MonitorChartOption | null>(() => {
    const runs = (online?.runs || []).filter((r) => (r.execSec ?? r.durationSec) != null)
    if (runs.length < 2) return null
    return {
      tooltip: {
        trigger: 'axis',
        formatter: (params: unknown) => {
          const p = Array.isArray(params) ? params[0] : params
          const idx = (p as { dataIndex?: number })?.dataIndex ?? 0
          const row = runs[idx]
          if (!row) return ''
          const execVal = row.execSec ?? row.durationSec
          return (
            `${row.submitTime?.slice(5, 16) ?? ''}（${row.status ?? ''}）<br/>纯执行耗时：<b>${fmtSec(execVal)}</b>` +
            (row.queueSec != null ? `<br/>排队等待：${fmtSec(row.queueSec)}` : '') +
            (row.parallelism != null ? `<br/>平均并行度：${row.parallelism.toFixed(1)} 核` : '') +
            (row.cpuTimeSec != null ? `<br/>CPU 核时：${fmtSec(row.cpuTimeSec)}` : '')
          )
        },
      },
      grid: { left: 42, right: 14, top: 10, bottom: 22 },
      xAxis: { type: 'category', data: runs.map((r) => r.submitTime?.slice(5, 10) ?? ''), axisLabel: { fontSize: 10.5 } },
      yAxis: { type: 'value', axisLabel: { fontSize: 10.5, formatter: '{value}s' }, splitNumber: 3 },
      series: [
        {
          type: 'line',
          smooth: true,
          symbolSize: 5,
          data: runs.map((r) => r.execSec ?? r.durationSec),
          lineStyle: { width: 2, color: '#2563eb' },
          areaStyle: { color: 'rgba(37, 99, 235, 0.08)' },
        },
      ],
    }
  }, [online])

  const toggleDrawer = (target: 'trend' | 'diff') => {
    setDrawer((prev) => (prev === target ? 'none' : target))
  }

  const unstableCnt = (online?.failedCount ?? 0) + (online?.canceledCount ?? 0)
  const lowParallel =
    online?.avgParallelism != null && (online.avgExecSec ?? 0) >= 300 && online.avgParallelism <= 4

  return (
    <div className={'perf-summary-card ' + tone}>
      <div className="perf-summary-grid">
        {/* Left: Score + Headline + Compact 4D bars */}
        <div className="perf-summary-left">
          <div className="perf-summary-top">
            <div className={'perf-score-ring compact ' + tone}>
              <span className="perf-score-num">{run.riskScore}</span>
              <span className="perf-score-sub">健康分</span>
            </div>
            <div className="perf-summary-copy">
              <div className="perf-summary-meta">
                <span className="perf-mode-tag">
                  {run.mode === 'profile' ? '实跑剖析' : 'EXPLAIN 体检'}
                </span>
                {run.chainPlan?.scaleAdjusted && (
                  <span className="perf-mode-tag accent" title="已按观远真实表行数关闭大表误广播，还原真实 SortMergeJoin">
                    真实规模
                  </span>
                )}
                {probeDoneCnt > 0 && (
                  <span className="perf-mode-tag ok">已测 {probeDoneCnt} 探针</span>
                )}
                <span className="perf-severity-inline">
                  {highCnt > 0 && <b className="sev-bad">高危 {highCnt}</b>}
                  {medCnt > 0 && <b className="sev-warn">警告 {medCnt}</b>}
                  {infoCnt > 0 && <span className="muted">提示 {infoCnt}</span>}
                  {highCnt === 0 && medCnt === 0 && <b className="sev-ok">无高危/警告</b>}
                </span>
                <span className="muted small" style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' }}>
                  {(run.finishedAt ?? run.startedAt).slice(5, 16).replace('T', ' ')}
                </span>
              </div>
              <div className="perf-summary-headline">{run.headline || '分析已完成'}</div>
            </div>
          </div>

          {subScoreItems.length > 0 && (
            <div className="perf-subscores compact">
              {subScoreItems.map((it) => {
                const subTone = it.val == null ? 'good' : scoreTone(it.val)
                return (
                  <div key={it.key} className="perf-subscore-cell">
                    <div className="perf-subscore-row">
                      <span>{it.label}</span>
                      <strong
                        style={{
                          color:
                            it.val == null
                              ? 'var(--muted)'
                              : subTone === 'bad'
                                ? '#dc2626'
                                : subTone === 'warn'
                                  ? '#d97706'
                                  : '#16a34a',
                        }}
                      >
                        {it.val == null ? '—' : it.val}
                      </strong>
                    </div>
                    <div className="perf-subscore-track">
                      <div
                        className={'perf-subscore-fill ' + subTone}
                        style={{ width: `${it.val == null ? 0 : Math.max(4, it.val)}%` }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Right: Online Reality + Local Spark Metrics */}
        <div className="perf-summary-right">
          {/* Online Block */}
          <div className="perf-summary-block">
            <div className="perf-summary-block-head">
              <span className="perf-summary-block-title">
                <Clock size={12} className="muted" />
                观远线上（近 {online?.days ?? 14} 天）
                {online?.triage && (
                  <span
                    className={'perf-triage-tag ' + online.triage.tone}
                    title={online.triage.detail}
                  >
                    {online.triage.label}
                  </span>
                )}
              </span>
              {onRefreshOnline && (
                <button
                  type="button"
                  className="perf-mini-btn"
                  disabled={refreshingOnline}
                  onClick={onRefreshOnline}
                  title="刷新观远线上最近运行耗时"
                >
                  <RefreshCw size={11} className={refreshingOnline ? 'spin' : ''} />
                  刷新
                </button>
              )}
            </div>

            {online?.available && online.latest ? (
              <>
                <div className="perf-kv-row">
                  <div className="perf-kv">
                    <span className="k">纯执行均 / 峰</span>
                    <span className="v">
                      {fmtSec(online.avgExecSec ?? online.avgDurationSec)} / {fmtSec(online.maxExecSec ?? online.maxDurationSec)}
                    </span>
                  </div>
                  <div className="perf-kv">
                    <span className="k">排队占比</span>
                    <span className="v">
                      {fmtSec(online.avgQueueSec ?? online.latest.queueSec)}
                      {online.avgQueueRatio != null ? ` (${Math.round(online.avgQueueRatio * 100)}%)` : ''}
                    </span>
                  </div>
                  <div className="perf-kv">
                    <span className="k">平均并行度</span>
                    <span className="v" style={{ color: lowParallel ? '#dc2626' : undefined }}>
                      {online.avgParallelism != null ? `${online.avgParallelism.toFixed(1)} 核` : '—'}
                    </span>
                  </div>
                  <div className="perf-kv">
                    <span className="k">成功 / 异常</span>
                    <span className="v">
                      {online.successCount ?? online.runs.length}
                      {unstableCnt > 0 && <span style={{ color: '#dc2626' }}> / {unstableCnt}</span>}
                    </span>
                  </div>
                </div>
                {online.triage?.detail && (
                  <div className="perf-summary-triage-line" title={online.triage.detail}>
                    {online.triage.detail}
                  </div>
                )}
              </>
            ) : (
              <div className="muted small" style={{ padding: '2px 0' }}>
                {online?.error || '近 14 天未查到观远线上运行记录'}
              </div>
            )}
          </div>

          {/* Local Spark Block */}
          <div className="perf-summary-block local">
            <div className="perf-summary-block-head">
              <span className="perf-summary-block-title">
                <Cpu size={12} className="muted" />
                本机剖析 · <span className="muted" style={{ fontWeight: 400 }}>{inputScopeBrief}</span>
              </span>
              {run.sparkUi?.available && run.sparkUi.uiUrl && (
                <a
                  href={run.sparkUi.uiUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="perf-mini-btn"
                  style={{ textDecoration: 'none' }}
                >
                  <ExternalLink size={10} />Spark UI
                </a>
              )}
            </div>
            <div className="perf-kv-row">
              {run.chainPlan?.chainDurationMs != null && (
                <div className="perf-kv" title="整链 TEMP VIEW + 全列校验仿真耗时（贴近观远单次执行）">
                  <span className="k">整链实跑</span>
                  <span className="v">{fmtMs(run.chainPlan.chainDurationMs)}</span>
                </div>
              )}
              <div
                className="perf-kv"
                title={
                  run.mode === 'profile'
                    ? '单会话内存缓存分步隔离实跑耗时合计（用于定位单步瓶颈）'
                    : '0 数据 EXPLAIN 体检总耗时'
                }
              >
                <span className="k">{run.mode === 'profile' ? '分步合计' : '体检耗时'}</span>
                <span className="v">{fmtMs(run.mode === 'profile' ? run.totalLocalMs : run.elapsedMs)}</span>
              </div>
              <div className="perf-kv">
                <span className="k">计算步骤</span>
                <span className="v">{computeStepCount} 步</span>
              </div>
              {run.mode === 'profile' && (
                <div
                  className="perf-kv"
                  title={
                    stepSkewRatio != null && stepSkewRatio !== primarySkewRatio
                      ? `整链倾斜 ${primarySkewRatio.toFixed(1)}x · 分步最大倾斜 ${stepSkewRatio.toFixed(1)}x`
                      : '整链仿真最大 Task 耗时倾斜比（Max / Median）'
                  }
                >
                  <span className="k">整链倾斜比</span>
                  <span
                    className="v"
                    style={{ color: primarySkewRatio >= 3 ? '#dc2626' : undefined }}
                  >
                    {primarySkewRatio.toFixed(1)}x
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Collapsible Footer Bar: Trend & Diff (collapsed by default to keep above-the-fold crisp) */}
      {(onlineTrendOption || runDiff) && (
        <div className="perf-summary-footer">
          {runDiff && (
            <button
              type="button"
              className={'perf-drawer-trigger' + (drawer === 'diff' ? ' on' : '')}
              onClick={() => toggleDrawer('diff')}
            >
              {drawer === 'diff' ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <GitCompareArrows size={12} />
              <span>对比 #{runDiff.prevRunId}</span>
              <strong
                style={{
                  color: runDiff.scoreDelta > 0 ? '#16a34a' : runDiff.scoreDelta < 0 ? '#dc2626' : 'var(--muted)',
                }}
              >
                {runDiff.scoreDelta > 0 ? <ArrowUpRight size={11} style={{ verticalAlign: -1 }} /> : null}
                {runDiff.scoreDelta < 0 ? <ArrowDownRight size={11} style={{ verticalAlign: -1 }} /> : null}
                {runDiff.prevScore}→{run.riskScore} ({runDiff.scoreDelta > 0 ? `+${runDiff.scoreDelta}` : runDiff.scoreDelta})
              </strong>
              {runDiff.resolvedCount > 0 && <span className="sev-ok">消除 {runDiff.resolvedCount}</span>}
              {runDiff.newCount > 0 && <span className="sev-warn">新增 {runDiff.newCount}</span>}
            </button>
          )}

          {onlineTrendOption && (
            <button
              type="button"
              className={'perf-drawer-trigger' + (drawer === 'trend' ? ' on' : '')}
              onClick={() => toggleDrawer('trend')}
            >
              {drawer === 'trend' ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <TrendingUp size={12} />
              <span>近 {online?.days ?? 14} 天耗时趋势 ({online?.runs.length ?? 0} 次)</span>
            </button>
          )}

          {online?.latest && (
            <span className="muted small" style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' }}>
              最近线上：{online.latest.submitTime?.slice(5, 16).replace('T', ' ') ?? '—'}（{online.latest.status} · {fmtSec(online.latest.execSec ?? online.latest.durationSec)}）
            </span>
          )}
        </div>
      )}

      {drawer === 'trend' && onlineTrendOption && (
        <div className="perf-summary-drawer">
          <EChart option={onlineTrendOption} height={116} />
        </div>
      )}

      {drawer === 'diff' && runDiff && (
        <div className="perf-summary-drawer">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
            <span className="small muted">
              上次报告 #{runDiff.prevRunId}（{runDiff.prevFinishedAt?.slice(0, 16).replace('T', ' ') ?? '—'}）
            </span>
            {Object.entries(runDiff.operatorDeltas || {})
              .slice(0, 5)
              .map(([op, d]) => (
                <span key={op} className="perf-meta-tag">
                  {op}: {d.before}→{d.after} ({d.delta > 0 ? `+${d.delta}` : d.delta})
                </span>
              ))}
            {runDiff.versionUpgraded && (
              <span className="perf-mode-tag accent">评分口径已升级</span>
            )}
          </div>
          <div className="perf-diff-grid">
            <div>
              <div style={{ fontWeight: 600, color: '#166534', fontSize: 12, marginBottom: 4 }}>
                已消除风险 ({runDiff.resolvedCount})
              </div>
              {runDiff.resolvedIssues.length === 0 ? (
                <div className="small muted">无</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {runDiff.resolvedIssues.map((it, idx) => (
                    <div key={idx} className="small">
                      · <span className="muted">[{it.stepName}]</span> {it.title}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div>
              <div style={{ fontWeight: 600, color: '#991b1b', fontSize: 12, marginBottom: 4 }}>
                新增/变化风险 ({runDiff.newCount})
              </div>
              {runDiff.newIssues.length === 0 ? (
                <div className="small muted">无</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {runDiff.newIssues.map((it, idx) => (
                    <div key={idx} className="small">
                      · <span className="muted">[{it.stepName}]</span> {it.title}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
