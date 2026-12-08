import {
  Activity,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  SplitSquareHorizontal,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  PerfRunDetail,
  PerfSparkExecution,
  PerfSparkStage,
  PerfSparkUiSummary,
} from '../../api'
import { CopyBtn, PlanTree } from './PerfPlanTree'
import { fmtBytes, fmtMs } from './perfFormat'

type DrawerTab = 'plan' | 'spark_ui'
type PlanMode = 'tree' | 'formatted' | 'extended' | 'runtime'

function TaskSkewBar({ stage }: { stage: PerfSparkStage }) {
  const dist = stage.taskSummary?.durationMs
  if (!dist || dist.max <= 0) return <span className="muted">—</span>
  const max = Math.max(dist.max, 1)
  const leftPct = Math.min(100, (dist.min / max) * 100)
  const widthPct = Math.max(2, Math.min(100 - leftPct, ((dist.p75 - dist.min) / max) * 100))
  const medPct = Math.min(98, (dist.median / max) * 100)
  return (
    <div
      className="perf-skew-bar"
      title={`Min ${dist.min}ms · Med ${dist.median}ms · P75 ${dist.p75}ms · Max ${dist.max}ms`}
    >
      <div className="perf-skew-track">
        <div className="perf-skew-range" style={{ left: `${leftPct}%`, width: `${widthPct}%` }} />
        <div className="perf-skew-med" style={{ left: `${medPct}%` }} />
        <div className="perf-skew-max" style={{ left: '97%' }} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--muted)' }}>
        <span>中位 {fmtMs(Math.round(dist.median))}</span>
        <span style={{ color: stage.skewRatio >= 3 ? '#dc2626' : undefined, fontWeight: stage.skewRatio >= 3 ? 600 : 400 }}>
          最大 {fmtMs(Math.round(dist.max))} ({stage.skewRatio}x)
        </span>
      </div>
    </div>
  )
}

function aggregateSparkUiSummary(
  executions: PerfSparkExecution[],
  stages: PerfSparkStage[],
): PerfSparkUiSummary {
  return {
    executionCount: executions.length,
    stageCount: stages.length,
    totalDurationMs: executions.reduce((acc, e) => acc + (e.durationMs || 0), 0),
    totalExecutorRunTimeMs: stages.reduce((acc, s) => acc + (s.executorRunTimeMs || 0), 0),
    totalInputBytes: stages.reduce((acc, s) => acc + (s.inputBytes || 0), 0),
    totalInputRecords: stages.reduce((acc, s) => acc + (s.inputRecords || 0), 0),
    totalOutputBytes: stages.reduce((acc, s) => acc + (s.outputBytes || 0), 0),
    totalOutputRecords: stages.reduce((acc, s) => acc + (s.outputRecords || 0), 0),
    totalShuffleReadBytes: stages.reduce((acc, s) => acc + (s.shuffleReadBytes || 0), 0),
    totalShuffleWriteBytes: stages.reduce((acc, s) => acc + (s.shuffleWriteBytes || 0), 0),
    totalMemorySpilledBytes: stages.reduce((acc, s) => acc + (s.memoryBytesSpilled || 0), 0),
    totalDiskSpilledBytes: stages.reduce((acc, s) => acc + (s.diskBytesSpilled || 0), 0),
    maxSkewRatio: stages.reduce((acc, s) => Math.max(acc, s.skewRatio || 1), 1),
    maxTaskDurationMs: stages.reduce((acc, s) => Math.max(acc, s.maxTaskDurationMs || 0), 0),
  }
}

interface Props {
  run: PerfRunDetail
}

export default function PerfRawDrawer({ run }: Props) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<DrawerTab>(() => (run.mode === 'profile' ? 'spark_ui' : 'plan'))
  const [planMode, setPlanMode] = useState<PlanMode>('tree')
  const [scope, setScope] = useState<'chain' | 'step' | 'all'>('chain')
  const [expandedExecs, setExpandedExecs] = useState<Set<number>>(() => new Set())

  const sparkUi = run.sparkUi
  const hasScopedSplit = useMemo(() => {
    const stages = sparkUi?.stages || []
    return stages.some((s) => s.scope === 'chain') && stages.some((s) => s.scope === 'step')
  }, [sparkUi])

  const filteredStages = useMemo(() => {
    const all = sparkUi?.stages || []
    if (!hasScopedSplit || scope === 'all') return all
    return all.filter((s) => s.scope === scope)
  }, [sparkUi, hasScopedSplit, scope])

  const filteredExecs = useMemo(() => {
    const all = sparkUi?.executions || []
    if (!hasScopedSplit || scope === 'all') return all
    return all.filter((e) => e.scope === scope)
  }, [sparkUi, hasScopedSplit, scope])

  const activeSummary = useMemo(() => {
    if (!sparkUi) return null
    if (!hasScopedSplit) return sparkUi.summary
    if (scope === 'chain' && sparkUi.chainSummary) return sparkUi.chainSummary
    if (scope === 'step' && sparkUi.stepSummary) return sparkUi.stepSummary
    return aggregateSparkUiSummary(filteredExecs, filteredStages)
  }, [sparkUi, hasScopedSplit, scope, filteredExecs, filteredStages])

  const toggleExec = (eid: number) => {
    setExpandedExecs((prev) => {
      const next = new Set(prev)
      if (!next.delete(eid)) next.add(eid)
      return next
    })
  }

  const stageCount = sparkUi?.summary?.stageCount ?? sparkUi?.stages?.length ?? 0
  const planOpCount = run.chainPlan?.formatted?.nodes?.length ?? 0

  return (
    <section className="perf-raw-drawer">
      <div className="perf-raw-head" onClick={() => setOpen((v) => !v)}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {open ? <ChevronDown size={14} className="muted" /> : <ChevronRight size={14} className="muted" />}
          <b>底层执行计划与原始 Spark UI 数据</b>
          <span className="small muted">
            整链算子 {planOpCount} 个
            {run.mode === 'profile' ? ` · Spark Stages ${stageCount} 个` : ''}
          </span>
        </div>
        <span className="perf-hourly-toggle">{open ? '收起原始数据' : '按需展开排查'}</span>
      </div>

      {open && (
        <div className="perf-raw-body">
          <div className="perf-raw-tabs">
            <button
              type="button"
              className={'perf-tab-btn' + (tab === 'plan' ? ' on' : '')}
              onClick={() => setTab('plan')}
            >
              <SplitSquareHorizontal size={13} />整链 Spark 执行计划
            </button>
            <button
              type="button"
              className={'perf-tab-btn' + (tab === 'spark_ui' ? ' on' : '')}
              onClick={() => setTab('spark_ui')}
            >
              <Activity size={13} />Spark UI 原始 Stages ({stageCount})
            </button>
            {sparkUi?.uiUrl && (
              <a
                href={sparkUi.uiUrl}
                target="_blank"
                rel="noreferrer"
                className="perf-slim-link"
                style={{ marginLeft: 'auto' }}
              >
                打开本机 Spark UI <ExternalLink size={11} />
              </a>
            )}
          </div>

          {tab === 'plan' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div className="perf-seg-group">
                  <button type="button" className={'perf-seg-btn' + (planMode === 'tree' ? ' on' : '')} onClick={() => setPlanMode('tree')}>
                    可视化算子树
                  </button>
                  <button type="button" className={'perf-seg-btn' + (planMode === 'formatted' ? ' on' : '')} onClick={() => setPlanMode('formatted')}>
                    FORMATTED 原文
                  </button>
                  <button type="button" className={'perf-seg-btn' + (planMode === 'extended' ? ' on' : '')} onClick={() => setPlanMode('extended')}>
                    四阶段优化对比
                  </button>
                  {run.chainPlan?.runtimePlan?.raw && (
                    <button type="button" className={'perf-seg-btn' + (planMode === 'runtime' ? ' on' : '')} onClick={() => setPlanMode('runtime')}>
                      实跑物理计划
                    </button>
                  )}
                </div>
                {run.chainPlan?.sql && <CopyBtn text={run.chainPlan.sql} label="复制整链 SQL" />}
              </div>

              {run.chainPlan?.error && <div className="perf-notice err">整链计划报错：{run.chainPlan.error}</div>}
              {run.chainPlan?.notes?.length > 0 && (
                <div className="small muted">编译备注：{run.chainPlan.notes.join('；')}</div>
              )}

              {planMode === 'tree' && <PlanTree plan={run.chainPlan?.formatted} />}
              {planMode === 'formatted' && (
                <pre className="perf-code" style={{ maxHeight: 460 }}>{run.chainPlan?.formatted?.raw || '暂无 FORMATTED 输出'}</pre>
              )}
              {planMode === 'extended' && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  {(['parsed', 'analyzed', 'optimized', 'physical'] as const).map((k) => (
                    <div key={k} className="perf-ext-box">
                      <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>{k.toUpperCase()}</div>
                      <pre className="perf-code" style={{ maxHeight: 240 }}>{run.chainPlan?.extended?.[k] || '—'}</pre>
                    </div>
                  ))}
                </div>
              )}
              {planMode === 'runtime' && <PlanTree plan={run.chainPlan?.runtimePlan} />}
            </div>
          )}

          {tab === 'spark_ui' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {run.mode !== 'profile' ? (
                <div className="small muted" style={{ padding: 12 }}>
                  当前为 EXPLAIN 极速体检模式，未实际运行 Spark Stage；如需采集 Stages、Shuffle、Spill 与 Task 倾斜分布，请运行「实跑深度剖析」。
                </div>
              ) : !sparkUi?.available ? (
                <div className="small muted" style={{ padding: 12 }}>
                  本次实跑未采集到本机 Spark UI 数据（确认 `{sparkUi?.uiUrl || 'http://127.0.0.1:4040'}` 可访问）。
                </div>
              ) : (
                <>
                  {hasScopedSplit && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="small muted">统计口径：</span>
                      <div className="perf-seg-group">
                        <button type="button" className={'perf-seg-btn' + (scope === 'chain' ? ' on' : '')} onClick={() => setScope('chain')}>
                          整链仿真（贴近线上）
                        </button>
                        <button type="button" className={'perf-seg-btn' + (scope === 'step' ? ' on' : '')} onClick={() => setScope('step')}>
                          分步内存剖面
                        </button>
                        <button type="button" className={'perf-seg-btn' + (scope === 'all' ? ' on' : '')} onClick={() => setScope('all')}>
                          全部（叠加）
                        </button>
                      </div>
                    </div>
                  )}

                  {activeSummary && (
                    <div className="perf-raw-kpi-row">
                      <span>Executions <b>{activeSummary.executionCount}</b></span>
                      <span>Stages <b>{activeSummary.stageCount}</b></span>
                      <span>Shuffle 读/写 <b>{fmtBytes(activeSummary.totalShuffleReadBytes)} / {fmtBytes(activeSummary.totalShuffleWriteBytes)}</b></span>
                      <span>Spill 内存/落盘 <b>{fmtBytes(activeSummary.totalMemorySpilledBytes)} / {fmtBytes(activeSummary.totalDiskSpilledBytes)}</b></span>
                      <span>最大倾斜 <b>{activeSummary.maxSkewRatio}x</b></span>
                    </div>
                  )}

                  {filteredStages.length > 0 && (
                    <div className="perf-table-scroll" style={{ maxHeight: 340 }}>
                      <table className="perf-table perf-sub-table">
                        <thead>
                          <tr>
                            <th>Stage</th>
                            <th>步骤</th>
                            <th>耗时</th>
                            <th>Tasks</th>
                            <th>Shuffle 读 / 写</th>
                            <th>Spill 落盘</th>
                            <th>Task 耗时分布与倾斜</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredStages.map((st) => (
                            <tr key={`${st.stageId}-${st.attemptId}`}>
                              <td className="perf-num">#{st.stageId}</td>
                              <td style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={st.stepName || st.name}>
                                {st.stepName || st.name}
                              </td>
                              <td className="perf-num">{fmtMs(st.durationMs)}</td>
                              <td className="perf-num">{st.numCompleteTasks}/{st.numTasks}</td>
                              <td className="perf-num">{fmtBytes(st.shuffleReadBytes)} / {fmtBytes(st.shuffleWriteBytes)}</td>
                              <td className="perf-num" style={{ color: st.diskBytesSpilled > 0 ? '#dc2626' : undefined }}>
                                {fmtBytes(st.diskBytesSpilled)}
                              </td>
                              <td><TaskSkewBar stage={st} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {filteredExecs.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div className="small" style={{ fontWeight: 600 }}>SQL Executions ({filteredExecs.length})</div>
                      {filteredExecs.map((ex) => {
                        const isOpen = expandedExecs.has(ex.id)
                        const metricNodes = (ex.nodes || []).filter((n) => n.metrics && n.metrics.length > 0)
                        return (
                          <div key={ex.id} className="perf-exec-item">
                            <div className="perf-exec-head" onClick={() => toggleExec(ex.id)}>
                              {isOpen ? <ChevronDown size={12} className="muted" /> : <ChevronRight size={12} className="muted" />}
                              <span className="perf-num" style={{ fontWeight: 600 }}>SQL #{ex.id}</span>
                              <span>{ex.stepName || ex.description}</span>
                              <span className="perf-num muted" style={{ marginLeft: 'auto' }}>{fmtMs(ex.durationMs)}</span>
                            </div>
                            {isOpen && (
                              <div style={{ padding: '6px 10px 8px' }}>
                                {metricNodes.length === 0 ? (
                                  <div className="small muted">无额外算子指标</div>
                                ) : (
                                  <table className="perf-table perf-sub-table">
                                    <thead>
                                      <tr>
                                        <th>算子</th>
                                        <th>Metrics</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {metricNodes.map((n) => (
                                        <tr key={n.nodeId}>
                                          <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{n.nodeName}</td>
                                          <td>
                                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                                              {n.metrics.map((m, mi) => (
                                                <span key={mi} className="perf-mini-tag" title={m.value}>
                                                  {m.name}: {m.value.split('\n')[0]}
                                                </span>
                                              ))}
                                            </div>
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
