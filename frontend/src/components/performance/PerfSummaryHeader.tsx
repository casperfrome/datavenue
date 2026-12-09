import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Building2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  GitCompareArrows,
  History,
  Loader2,
  Radar,
  RefreshCw,
  ShieldAlert,
  TrendingUp,
  User,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PerfAuditHistory, PerfDiagnostic, PerfOnlineHistory, PerfOwnerInfo, PerfRunDetail } from '../../api'
import EChart, { type MonitorChartOption } from '../monitor/EChart'
import PerfMetricHelp from './PerfMetricHelp'
import { fmtCpuHours, fmtMs, fmtSec, fmtTimeFull, fmtTimeShort, ownerStatusMeta, scoreTone } from './perfFormat'

interface Props {
  run: PerfRunDetail
  owner?: PerfOwnerInfo | null
  auditHistory?: PerfAuditHistory | null
  auditLoading?: boolean
  online: PerfOnlineHistory | null | undefined
  computeStepCount: number
  globalDiags: PerfDiagnostic[]
  refreshingOnline?: boolean
  onRefreshOnline?: () => void
  onRefreshAudit?: () => void
  onEditOwner?: () => void
  onJumpProbe?: () => void
}

export default function PerfSummaryHeader({
  run,
  owner,
  auditHistory,
  auditLoading,
  online,
  computeStepCount,
  globalDiags,
  refreshingOnline,
  onRefreshOnline,
  onRefreshAudit,
  onEditOwner,
  onJumpProbe,
}: Props) {
  const [drawer, setDrawer] = useState<'none' | 'trend' | 'diff' | 'global' | 'audit'>('none')

  const tone = scoreTone(run.riskScore)
  const highCnt = run.riskCounts?.high ?? 0
  const medCnt = run.riskCounts?.medium ?? 0
  const runDiff = run.diff
  const fp = online?.latestErrorFingerprint

  const effOnlineSec = online?.p90ExecSec ?? online?.avgExecSec ?? online?.avgDurationSec ?? null

  const onlineTrendOption = useMemo<MonitorChartOption | null>(() => {
    if (!online?.available || !online.runs?.length) return null
    const runs = online.runs
    return {
      tooltip: {
        trigger: 'axis',
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : []
          const idx = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0
          const row = runs[idx]
          if (!row) return ''
          const lines = [
            `<b>${(row.submitTime || '').slice(0, 16)}</b>（${row.status || '—'}）`,
            `纯执行：<b>${fmtSec(row.execSec ?? row.durationSec)}</b>`,
            `排队等待：${fmtSec(row.queueSec)}`,
          ]
          if (row.parallelism != null) lines.push(`平均并行：${row.parallelism.toFixed(1)} 核`)
          if (row.errorFingerprint?.label) lines.push(`报错指纹：<b>${row.errorFingerprint.label}</b>`)
          return lines.join('<br/>')
        },
      },
      legend: { data: ['纯执行(秒)', '排队等待(秒)'], right: 8, top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 46, right: 16, top: 28, bottom: 26 },
      xAxis: {
        type: 'category',
        data: runs.map((r) => (r.submitTime || '').slice(5, 16)),
        axisLabel: { fontSize: 10.5 },
      },
      yAxis: { type: 'value', name: '秒', nameTextStyle: { fontSize: 10.5 }, axisLabel: { fontSize: 10.5 } },
      series: [
        {
          name: '纯执行(秒)',
          type: 'bar',
          stack: 'time',
          barMaxWidth: 20,
          itemStyle: { color: '#2563eb' },
          data: runs.map((r) => Math.round(r.execSec ?? r.durationSec ?? 0)),
        },
        {
          name: '排队等待(秒)',
          type: 'bar',
          stack: 'time',
          barMaxWidth: 20,
          itemStyle: { color: '#f59e0b' },
          data: runs.map((r) => Math.round(r.queueSec ?? 0)),
        },
      ],
    } as MonitorChartOption
  }, [online])

  const latestAudit = auditHistory?.latest ?? null
  const auditDiffersFromOwner = Boolean(
    latestAudit &&
      owner &&
      ((latestAudit.ownerKey && owner.ownerKey && latestAudit.ownerKey !== owner.ownerKey) ||
        (!latestAudit.ownerKey &&
          latestAudit.displayName &&
          owner.displayName &&
          latestAudit.displayName !== owner.displayName)),
  )

  const toggleDrawer = (target: 'trend' | 'diff' | 'global' | 'audit') => {
    setDrawer((prev) => (prev === target ? 'none' : target))
  }

  return (
    <div className="perf-funnel-head">
      {/* Main plain-language conclusion card */}
      <div className="perf-conclusion-card">
        <div className="perf-conclusion-left">
          <div className="perf-conclusion-top">
            <span className={'perf-score-pill ' + tone} title="综合健康分（0–100，按表规模加权四维评分）">
              {run.riskScore} 分
            </span>
            <span className="perf-mode-tag">
              {run.mode === 'profile' ? '实跑深度剖析' : '极速体检 EXPLAIN'} · #{run.id}
            </span>
            {run.chainPlan?.scaleAdjusted && (
              <span className="perf-mode-tag accent" title="已按观远真实表行数关闭大表误广播，还原真实 SortMergeJoin">
                真实规模防误广播
              </span>
            )}
            {highCnt > 0 && <span className="perf-pill bad">高危 {highCnt}</span>}
            {medCnt > 0 && <span className="perf-pill warn">警告 {medCnt}</span>}
            {highCnt === 0 && medCnt === 0 && <span className="perf-pill ok">无高危风险</span>}

            {runDiff && (
              <button
                type="button"
                className={'perf-inline-toggle' + (drawer === 'diff' ? ' on' : '')}
                onClick={() => toggleDrawer('diff')}
                title={`对比上一次报告 #${runDiff.prevRunId}`}
              >
                <GitCompareArrows size={12} />
                较 #{runDiff.prevRunId}
                {runDiff.scoreDelta !== 0 ? (
                  <b style={{ color: runDiff.scoreDelta > 0 ? '#16a34a' : '#dc2626' }}>
                    {runDiff.scoreDelta > 0 ? <ArrowUpRight size={12} style={{ verticalAlign: -2 }} /> : <ArrowDownRight size={12} style={{ verticalAlign: -2 }} />}
                    {runDiff.scoreDelta > 0 ? `+${runDiff.scoreDelta}` : runDiff.scoreDelta}
                  </b>
                ) : (
                  <span>持平</span>
                )}
              </button>
            )}
          </div>

          <div className="perf-conclusion-headline">
            {run.headline || '分析完成，请在下方瀑布条点击最重步骤查看原因与改法。'}
          </div>

          {/* Compact plain metrics strip */}
          <div className="perf-conclusion-metrics">
            {owner && (
              <span
                className={'perf-kv-pill perf-owner-summary-pill' + (onEditOwner ? ' clickable' : '')}
                onClick={onEditOwner}
                title={
                  `责任人：${owner.displayName}` +
                  (owner.guanName && owner.guanName !== owner.displayName ? `（观远：${owner.guanName}）` : '') +
                  (owner.depts.length > 0 ? `\n部门：${owner.depts.map((d) => d.deptPathName || d.deptName).join('；')}` : '') +
                  (owner.title ? `\n岗位：${owner.title}` : '') +
                  (onEditOwner ? '\n点击可校准责任人与部门映射' : '')
                }
              >
                <User size={12} className="muted" />
                <span>责任人</span>
                <b>{owner.displayName}</b>
                <Building2 size={11} className="muted" />
                {owner.depts.length > 0 ? (
                  <span>{owner.depts.map((d) => d.deptPathName || d.deptName).join('；')}</span>
                ) : (
                  <span className="muted">{ownerStatusMeta(owner.matchStatus).label}</span>
                )}
                {owner.title && <span className="muted">· {owner.title}</span>}
              </span>
            )}
            {auditLoading && !auditHistory ? (
              <span className="perf-kv-pill muted">
                <Loader2 size={11} className="spin" />
                查最近修改…
              </span>
            ) : latestAudit ? (
              <span
                className={
                  'perf-kv-pill perf-audit-summary-pill clickable' +
                  (drawer === 'audit' ? ' on' : '') +
                  (auditDiffersFromOwner ? ' differs' : '')
                }
                onClick={() => toggleDrawer('audit')}
                title={
                  `最近${latestAudit.actionLabel}：${latestAudit.displayName}` +
                  (latestAudit.userName && latestAudit.userName !== latestAudit.displayName
                    ? `（观远：${latestAudit.userName}）`
                    : '') +
                  (latestAudit.primaryDeptPath ? `\n部门：${latestAudit.primaryDeptPath}` : '') +
                  `\n时间：${fmtTimeFull(latestAudit.eventTime)}` +
                  (auditDiffersFromOwner ? '\n与任务初始责任人不同，点击展开近 10 条修改记录排查波动归因' : '\n点击展开近 10 条修改记录')
                }
              >
                <History size={12} className="muted" />
                <span>最近保存</span>
                <b>{latestAudit.displayName}</b>
                {latestAudit.primaryLeafDept && (
                  <span className="muted">({latestAudit.primaryLeafDept})</span>
                )}
                {auditDiffersFromOwner && <span className="perf-mini-tag warn">非责任人</span>}
                <span className="muted">{fmtTimeShort(latestAudit.eventTime)}</span>
              </span>
            ) : auditHistory?.available ? (
              <span
                className="perf-kv-pill muted clickable"
                onClick={() => onRefreshAudit?.()}
                title={`近 ${auditHistory.retentionDays} 天审计日志中暂无保存/编辑记录，点击重查`}
              >
                <History size={11} />
                近{auditHistory.retentionDays}天无修改记录
              </span>
            ) : auditHistory?.error ? (
              <span
                className="perf-kv-pill muted clickable"
                onClick={() => onRefreshAudit?.()}
                title={`${auditHistory.error}\n点击重试`}
              >
                <History size={11} />
                修改记录暂不可用（重试）
              </span>
            ) : null}
            {online?.available && (online.runCount || online.runs?.length) ? (
              <>
                <span className="perf-kv-pill">
                  <Clock size={12} className="muted" />
                  线上 P90 <b>{fmtSec(effOnlineSec)}</b>
                  {online.volatilityRatio != null && online.volatilityRatio >= 2.2 && (
                    <span className="perf-mini-tag warn">波动 {online.volatilityRatio}x</span>
                  )}
                  <PerfMetricHelp helpKey="p90_volatility" />
                </span>
                {online.totalCpuTimeSec != null && online.totalCpuTimeSec > 0 && (
                  <span className="perf-kv-pill">
                    <Cpu size={12} className="muted" />
                    近{online.days}天 <b>{fmtCpuHours(online.totalCpuTimeSec)}</b>
                    <span className="muted">({online.runCount ?? online.runs.length}次)</span>
                    <PerfMetricHelp helpKey="total_cpu" />
                  </span>
                )}
                {online.avgParallelism != null && (
                  <span className="perf-kv-pill">
                    并行 <b style={{ color: online.avgParallelism <= 4 && (effOnlineSec || 0) >= 300 ? '#dc2626' : undefined }}>{online.avgParallelism.toFixed(1)} 核</b>
                    <PerfMetricHelp helpKey="parallelism" />
                  </span>
                )}
                {online.avgQueueRatio != null && online.avgQueueRatio >= 0.15 && (
                  <span className="perf-kv-pill">
                    排队 <b style={{ color: online.avgQueueRatio >= 0.3 ? '#d97706' : undefined }}>{(online.avgQueueRatio * 100).toFixed(0)}%</b>
                    <PerfMetricHelp helpKey="queue_ratio" />
                  </span>
                )}
                {online.triage && online.triage.kind !== 'healthy' && (
                  <span className={'perf-pill ' + (online.triage.tone === 'info' ? 'sample' : online.triage.tone)} title={online.triage.detail}>
                    {online.triage.label}
                  </span>
                )}
              </>
            ) : (
              <span className="perf-kv-pill muted">
                <Clock size={12} /> 暂无观远近期运行记录
              </span>
            )}

            <span className="perf-kv-pill">
              {run.mode === 'profile' ? (
                <>
                  本地复跑 <b>{fmtMs(run.chainPlan?.chainDurationMs ?? run.totalLocalMs)}</b>
                  <span className="muted">({computeStepCount} 步)</span>
                </>
              ) : (
                <>共 <b>{computeStepCount}</b> 个计算步骤</>
              )}
            </span>

            <div className="perf-conclusion-links">
              {onlineTrendOption && (
                <button
                  type="button"
                  className={'perf-inline-toggle' + (drawer === 'trend' ? ' on' : '')}
                  onClick={() => toggleDrawer('trend')}
                >
                  <TrendingUp size={12} />
                  线上趋势
                  {drawer === 'trend' ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                </button>
              )}
              {globalDiags.length > 0 && (
                <button
                  type="button"
                  className={'perf-inline-toggle' + (drawer === 'global' ? ' on' : '')}
                  onClick={() => toggleDrawer('global')}
                >
                  <ShieldAlert size={12} />
                  全局与调度建议 ({globalDiags.length})
                  {drawer === 'global' ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                </button>
              )}
              {(auditHistory?.records?.length || 0) > 0 && (
                <button
                  type="button"
                  className={'perf-inline-toggle' + (drawer === 'audit' ? ' on' : '')}
                  onClick={() => toggleDrawer('audit')}
                >
                  <History size={12} />
                  近期修改 ({auditHistory!.records.length})
                  {drawer === 'audit' ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                </button>
              )}
              {onRefreshOnline && (
                <button
                  type="button"
                  className="perf-inline-toggle"
                  disabled={refreshingOnline}
                  onClick={onRefreshOnline}
                  title="刷新该 ETL 的观远线上运行记录与失败报错指纹"
                >
                  <RefreshCw size={11} className={refreshingOnline ? 'spin' : ''} />
                  刷新线上
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Prominent Job-Engine Error Fingerprint alert banner if recent failures matched */}
      {fp && (
        <div className={'perf-fp-banner ' + fp.tone}>
          <div className="perf-fp-banner-head">
            <AlertTriangle size={14} />
            <b>近期线上失败命中报错指纹：{fp.label}</b>
            <PerfMetricHelp helpKey="error_fingerprint" />
            {fp.submitTime && <span className="small muted">（发生于 {fp.submitTime.slice(0, 16)}）</span>}
            {fp.probeAction && onJumpProbe && (
              <button type="button" className="btn primary" style={{ marginLeft: 'auto' }} onClick={onJumpProbe}>
                <Radar size={12} />去跑线上探针核查重复键
              </button>
            )}
          </div>
          <div className="small" style={{ marginTop: 4, lineHeight: 1.55 }}>
            <div><b>原因：</b>{fp.cause}</div>
            <div><b>建议：</b>{fp.suggestion}</div>
            {fp.rawMessage && (
              <div className="perf-fp-raw-line" title={fp.rawMessage}>
                原始日志：{fp.rawMessage}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Collapsible Drawer A: Online Trend Chart */}
      {drawer === 'trend' && onlineTrendOption && (
        <div className="perf-sub-drawer">
          <div className="perf-sub-drawer-head">
            <span>近 {online?.days ?? 14} 天观远线上纯执行 vs 排队等待趋势</span>
            {online?.triage?.detail && <span className="small muted">{online.triage.detail}</span>}
          </div>
          <EChart option={onlineTrendOption} height={175} />
        </div>
      )}

      {/* Collapsible Drawer B: Diff vs Previous Run */}
      {drawer === 'diff' && runDiff && (
        <div className="perf-sub-drawer">
          <div className="perf-sub-drawer-head">
            <span>较上次报告 #{runDiff.prevRunId}（{runDiff.prevMode === 'profile' ? '实跑' : 'EXPLAIN'} · {runDiff.prevScore} 分）变化对照</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {runDiff.onlineExecDeltaSec != null && runDiff.onlineExecDeltaSec !== 0 && (
                <span className="perf-mini-tag">
                  线上 P90 {runDiff.onlineExecDeltaSec > 0 ? `+${fmtSec(runDiff.onlineExecDeltaSec)}` : `-${fmtSec(Math.abs(runDiff.onlineExecDeltaSec))}`}
                </span>
              )}
              {Object.entries(runDiff.operatorDeltas || {}).map(([op, d]) => (
                <span key={op} className="perf-mini-tag">
                  {op}: {d.before}→{d.after}
                </span>
              ))}
            </div>
          </div>
          <div className="perf-diff-grid">
            <div>
              <div style={{ fontWeight: 600, color: '#166534', fontSize: 12, marginBottom: 4 }}>
                已消除风险 ({runDiff.resolvedCount})
              </div>
              {runDiff.resolvedIssues.length === 0 ? (
                <div className="small muted">无</div>
              ) : (
                runDiff.resolvedIssues.map((it, idx) => (
                  <div key={idx} className="small">· <span className="muted">[{it.stepName}]</span> {it.title}</div>
                ))
              )}
            </div>
            <div>
              <div style={{ fontWeight: 600, color: '#991b1b', fontSize: 12, marginBottom: 4 }}>
                新增/变化风险 ({runDiff.newCount})
              </div>
              {runDiff.newIssues.length === 0 ? (
                <div className="small muted">无</div>
              ) : (
                runDiff.newIssues.map((it, idx) => (
                  <div key={idx} className="small">· <span className="muted">[{it.stepName}]</span> {it.title}</div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Collapsible Drawer C: Global / Schedule / Topology Diagnostics */}
      {drawer === 'global' && globalDiags.length > 0 && (
        <div className="perf-sub-drawer">
          <div className="perf-sub-drawer-head">
            <span>全局拓扑、调度策略与线上归因建议（{globalDiags.length} 项）</span>
          </div>
          <div className="perf-global-diag-list">
            {globalDiags.map((d, idx) => (
              <div key={`${d.code}-${idx}`} className={'perf-diag-mini sev-' + d.severity}>
                <div className="perf-diag-mini-head">
                  <span className={'perf-pill ' + (d.severity === 'high' ? 'bad' : d.severity === 'medium' ? 'warn' : 'info')}>
                    {d.severity === 'high' ? '高危' : d.severity === 'medium' ? '警告' : '提示'}
                  </span>
                  <b>{d.title}</b>
                </div>
                <div className="small" style={{ marginTop: 4 }}>{d.plainExplanation}</div>
                <div className="small perf-advice-line">建议：{d.suggestion}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Drawer D: Recent Audit Modification History (<= 10) */}
      {drawer === 'audit' && auditHistory && auditHistory.records.length > 0 && (
        <div className="perf-sub-drawer">
          <div className="perf-sub-drawer-head">
            <span>
              近 {auditHistory.retentionDays} 天观远审计修改记录（最近 {auditHistory.records.length} 条
              {auditHistory.totalCount > auditHistory.records.length ? ` / 共 ${auditHistory.totalCount} 条` : ''}）
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {auditHistory.warning && <span className="small muted">{auditHistory.warning}</span>}
              {auditHistory.fetchedAt && (
                <span className="small muted">
                  {auditHistory.cached ? '缓存于 ' : '拉取于 '}
                  {fmtTimeShort(auditHistory.fetchedAt)}
                </span>
              )}
              {onRefreshAudit && (
                <button
                  type="button"
                  className="perf-inline-btn"
                  disabled={auditLoading}
                  onClick={onRefreshAudit}
                >
                  <RefreshCw size={10} className={auditLoading ? 'spin' : ''} style={{ verticalAlign: -1, marginRight: 2 }} />
                  {auditLoading ? '刷新中…' : '强制刷新'}
                </button>
              )}
            </div>
          </div>
          <table className="perf-table perf-audit-table">
            <thead>
              <tr>
                <th style={{ width: 155 }}>操作时间</th>
                <th style={{ width: 95 }}>动作</th>
                <th style={{ width: 140 }}>修改人</th>
                <th>所属部门</th>
                <th style={{ width: 90 }}>来源端</th>
              </tr>
            </thead>
            <tbody>
              {auditHistory.records.map((rec, idx) => {
                const isDiffOwner = Boolean(
                  owner &&
                    ((rec.ownerKey && owner.ownerKey && rec.ownerKey !== owner.ownerKey) ||
                      (!rec.ownerKey && rec.displayName && owner.displayName && rec.displayName !== owner.displayName)),
                )
                return (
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
                    <td>
                      <span style={{ fontWeight: 600 }}>{rec.displayName}</span>
                      {rec.userName && rec.userName !== rec.displayName && (
                        <span className="small muted"> ({rec.userName})</span>
                      )}
                      {isDiffOwner && (
                        <span className="perf-mini-tag warn" style={{ marginLeft: 4 }}>非责任人</span>
                      )}
                    </td>
                    <td>
                      {rec.primaryDeptPath ? (
                        <span className="small">{rec.primaryDeptPath}</span>
                      ) : (
                        <span className="small muted">—</span>
                      )}
                    </td>
                    <td>
                      <span className="small muted">{rec.clientSource || '—'}</span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
