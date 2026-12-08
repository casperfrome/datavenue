import {
  Activity,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Layers,
  LayoutDashboard,
  Radar,
  SplitSquareHorizontal,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  PerfDiagnostic,
  PerfOnlineHistory,
  PerfRunDetail,
  PerfSparkExecution,
  PerfSparkStage,
  PerfSparkUiSummary,
} from '../../api'
import PerfOverviewTab from './PerfOverviewTab'
import PerfProbePanel from './PerfProbePanel'
import PerfStepsWorkspace, {
  CopyBtn,
  PlanTree,
  type RiskSeverityFilter,
  type WorkspaceMode,
} from './PerfStepsWorkspace'
import PerfSummaryHeader from './PerfSummaryHeader'
import { fmtBytes, fmtMs } from './perfFormat'

type ReportTab = 'overview' | 'steps' | 'probes' | 'deep'
type DeepSubTab = 'plan' | 'spark_ui'
type PlanViewMode = 'tree' | 'formatted' | 'extended' | 'runtime'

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
        <span
          style={{
            color: stage.skewRatio >= 3 ? '#dc2626' : undefined,
            fontWeight: stage.skewRatio >= 3 ? 600 : 400,
          }}
        >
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
  onlineOverride?: PerfOnlineHistory | null
  refreshingOnline?: boolean
  probing?: boolean
  onRefreshOnline?: () => void
  onRunProbes?: (probeIds: string[], forceRefresh: boolean) => Promise<void>
}

export default function PerfReportView({
  run,
  onlineOverride,
  refreshingOnline,
  probing = false,
  onRefreshOnline,
  onRunProbes,
}: Props) {
  const [tab, setTab] = useState<ReportTab>('overview')
  const [wsMode, setWsMode] = useState<WorkspaceMode>('steps')
  const [riskSeverity, setRiskSeverity] = useState<RiskSeverityFilter>('all')
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [focusTick, setFocusTick] = useState(0)

  // Deep inspection tab state
  const hasChainData = useMemo(() => {
    const execs = run.sparkUi?.executions || []
    const stgs = run.sparkUi?.stages || []
    return execs.some((e) => e.scope === 'chain') || stgs.some((s) => s.scope === 'chain')
  }, [run.sparkUi])

  const [deepSub, setDeepSub] = useState<DeepSubTab>(
    run.mode === 'profile' && (run.sparkUi?.stages?.length ?? 0) > 0 ? 'spark_ui' : 'plan',
  )
  const [planModePref, setPlanModePref] = useState<{ runId: number; mode: PlanViewMode } | null>(null)
  const [stageScopePref, setStageScopePref] = useState<{ runId: number; scope: 'chain' | 'step' | 'all' } | null>(null)
  const [expandedExecs, setExpandedExecs] = useState<Set<number>>(() => new Set())

  const planMode: PlanViewMode =
    planModePref && planModePref.runId === run.id
      ? planModePref.mode
      : run.chainPlan?.runtimePlan
        ? 'runtime'
        : 'tree'
  const setPlanMode = (mode: PlanViewMode) => setPlanModePref({ runId: run.id, mode })

  const stageScope: 'chain' | 'step' | 'all' =
    stageScopePref && stageScopePref.runId === run.id
      ? stageScopePref.scope
      : hasChainData
        ? 'chain'
        : 'step'
  const setStageScope = (scope: 'chain' | 'step' | 'all') => setStageScopePref({ runId: run.id, scope })

  const online = onlineOverride ?? run.onlineStats
  const computeSteps = useMemo(() => run.steps.filter((s) => s.type !== 'INPUT_DATASET'), [run.steps])

  const diagsByStep = useMemo(() => {
    const m = new Map<string, PerfDiagnostic[]>()
    for (const d of run.diagnostics) {
      if (!d.stepId) continue
      const arr = m.get(d.stepId) ?? []
      arr.push(d)
      m.set(d.stepId, arr)
    }
    return m
  }, [run.diagnostics])

  const highCnt = run.riskCounts?.high ?? 0
  const probePlan = run.probePlan || []
  const probeResults = run.probeResults || []
  const probeDoneCnt = probeResults.filter((p) => p.status === 'ok').length

  const filteredStages = useMemo(() => {
    const all = run.sparkUi?.stages || []
    if (stageScope === 'all') return all
    return all.filter((s) => s.scope === stageScope)
  }, [run.sparkUi, stageScope])

  const filteredExecutions = useMemo(() => {
    const all = run.sparkUi?.executions || []
    if (stageScope === 'all') return all
    return all.filter((e) => e.scope === stageScope)
  }, [run.sparkUi, stageScope])

  const activeSparkSummary = useMemo<PerfSparkUiSummary>(() => {
    if (stageScope === 'chain' && run.sparkUi?.chainSummary) return run.sparkUi.chainSummary
    if (stageScope === 'step' && run.sparkUi?.stepSummary) return run.sparkUi.stepSummary
    return aggregateSparkUiSummary(filteredExecutions, filteredStages)
  }, [stageScope, run.sparkUi, filteredExecutions, filteredStages])

  const stageCount = useMemo(() => {
    if (run.sparkUi?.chainSummary && (run.sparkUi.chainSummary.stageCount > 0 || run.sparkUi.chainSummary.executionCount > 0)) {
      return run.sparkUi.chainSummary.stageCount
    }
    if (hasChainData) {
      return (run.sparkUi?.stages || []).filter((s) => s.scope === 'chain').length
    }
    return run.sparkUi?.stages?.length ?? 0
  }, [run.sparkUi, hasChainData])

  const jumpToStep = (stepId: string | null) => {
    if (!stepId) return
    setSelectedStepId(stepId)
    setWsMode('steps')
    setTab('steps')
    setFocusTick((n) => n + 1)
  }

  const openAllRisks = (severity: RiskSeverityFilter = 'all') => {
    setRiskSeverity(severity)
    setWsMode('risks')
    setTab('steps')
  }

  const openAllSteps = () => {
    setWsMode('steps')
    setTab('steps')
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* 1. Compact Dual-Column Summary Header */}
      <PerfSummaryHeader
        run={run}
        online={online}
        computeStepCount={computeSteps.length}
        refreshingOnline={refreshingOnline}
        onRefreshOnline={onRefreshOnline}
        onJumpStep={jumpToStep}
      />

      {/* 2. Main Layered Report Card (4 Focused Tabs) */}
      <div className="perf-card perf-report-shell">
        <div className="perf-tabs">
          <button
            type="button"
            className={'perf-tab-btn' + (tab === 'overview' ? ' on' : '')}
            onClick={() => setTab('overview')}
          >
            <LayoutDashboard size={14} />
            诊断总览
            {highCnt > 0 && <span className="perf-tab-badge bad">{highCnt}</span>}
          </button>

          <button
            type="button"
            className={'perf-tab-btn' + (tab === 'steps' ? ' on' : '')}
            onClick={() => setTab('steps')}
          >
            <SplitSquareHorizontal size={14} />
            步骤与风险
            <span className="perf-tab-badge">
              {computeSteps.length} 步 · {run.diagnostics.length} 项
            </span>
          </button>

          <button
            type="button"
            className={'perf-tab-btn' + (tab === 'probes' ? ' on' : '')}
            onClick={() => setTab('probes')}
          >
            <Radar size={14} />
            线上探针
            <span className={'perf-tab-badge' + (probeDoneCnt > 0 ? ' ok' : '')}>
              {probeDoneCnt}/{probePlan.length}
            </span>
          </button>

          <button
            type="button"
            className={'perf-tab-btn' + (tab === 'deep' ? ' on' : '')}
            onClick={() => setTab('deep')}
          >
            <Layers size={14} />
            底层排查
            {stageCount > 0 && <span className="perf-tab-badge">{stageCount} Stages</span>}
          </button>
        </div>

        {/* ---- Tab 1: Diagnostic Overview ---- */}
        {tab === 'overview' && (
          <div className="perf-tab-panel">
            <PerfOverviewTab
              run={run}
              computeSteps={computeSteps}
              diagsByStep={diagsByStep}
              onSelectStep={(id) => jumpToStep(id)}
              onOpenAllRisks={openAllRisks}
              onOpenAllSteps={openAllSteps}
              onOpenProbes={() => setTab('probes')}
            />
          </div>
        )}

        {/* ---- Tab 2: Steps & Risks Master-Detail Workspace ---- */}
        {tab === 'steps' && (
          <div className="perf-tab-panel">
            <PerfStepsWorkspace
              run={run}
              computeSteps={computeSteps}
              diagsByStep={diagsByStep}
              mode={wsMode}
              onModeChange={setWsMode}
              selectedStepId={selectedStepId}
              onSelectStepId={(id) => setSelectedStepId(id)}
              focusTick={focusTick}
              riskSeverity={riskSeverity}
              onRiskSeverityChange={setRiskSeverity}
            />
          </div>
        )}

        {/* ---- Tab 3: P1 Online Read-Only Probes ---- */}
        {tab === 'probes' && (
          <div className="perf-tab-panel">
            <PerfProbePanel
              candidates={probePlan}
              results={probeResults}
              running={probing}
              onRunProbes={async (ids, forceRefresh) => {
                if (onRunProbes) await onRunProbes(ids, forceRefresh)
              }}
            />
          </div>
        )}

        {/* ---- Tab 4: Deep Inspection (Execution Plan + Spark UI) ---- */}
        {tab === 'deep' && (
          <div className="perf-tab-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="perf-ws-toolbar">
              <div className="perf-seg">
                <button
                  type="button"
                  className={'perf-seg-btn' + (deepSub === 'plan' ? ' on' : '')}
                  onClick={() => setDeepSub('plan')}
                >
                  <Layers size={12} />
                  Spark 执行计划
                </button>
                <button
                  type="button"
                  className={'perf-seg-btn' + (deepSub === 'spark_ui' ? ' on' : '')}
                  onClick={() => setDeepSub('spark_ui')}
                >
                  <Activity size={12} />
                  Spark UI 指标 ({stageCount} Stages)
                </button>
              </div>

              {deepSub === 'plan' ? (
                <div className="perf-ws-controls">
                  <div className="perf-filter-chips">
                    {run.chainPlan?.runtimePlan && (
                      <button
                        type="button"
                        className={'perf-chip' + (planMode === 'runtime' ? ' on' : '')}
                        onClick={() => setPlanMode('runtime')}
                      >
                        AQE 运行时计划
                      </button>
                    )}
                    <button
                      type="button"
                      className={'perf-chip' + (planMode === 'tree' ? ' on' : '')}
                      onClick={() => setPlanMode('tree')}
                    >
                      可视化计划树
                    </button>
                    <button
                      type="button"
                      className={'perf-chip' + (planMode === 'formatted' ? ' on' : '')}
                      onClick={() => setPlanMode('formatted')}
                    >
                      FORMATTED 原文
                    </button>
                    <button
                      type="button"
                      className={'perf-chip' + (planMode === 'extended' ? ' on' : '')}
                      onClick={() => setPlanMode('extended')}
                    >
                      EXTENDED（4 阶段）
                    </button>
                  </div>
                  {run.chainPlan?.formatted?.raw && (
                    <CopyBtn text={run.chainPlan.formatted.raw} label="复制计划" />
                  )}
                </div>
              ) : (
                <div className="perf-ws-controls">
                  {run.mode === 'profile' && (
                    <div className="perf-filter-chips">
                      {(
                        [
                          ['chain', '整链仿真（推荐）'],
                          ['step', '分步剖面'],
                          ['all', '全部（叠加）'],
                        ] as const
                      ).map(([k, lbl]) => (
                        <button
                          key={k}
                          type="button"
                          className={'perf-chip' + (stageScope === k ? ' on' : '')}
                          onClick={() => setStageScope(k)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  )}
                  {run.sparkUi?.uiUrl && (
                    <a
                      href={run.sparkUi.uiUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn"
                      style={{ textDecoration: 'none' }}
                    >
                      <ExternalLink size={12} />原生 Spark UI ({run.sparkUi.appId || '4040'})
                    </a>
                  )}
                </div>
              )}
            </div>

            {deepSub === 'plan' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {run.chainPlan?.error && (
                  <div className="perf-notice err">整链计划解析异常：{run.chainPlan.error}</div>
                )}

                {run.chainPlan?.notes?.length > 0 && (
                  <div className="perf-notice info">
                    编译提示：{run.chainPlan.notes.join('；')}
                  </div>
                )}

                {(run.chainPlan?.outputs?.length ?? 0) > 1 && (
                  <div className="perf-notice info" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
                    <div style={{ fontWeight: 600 }}>
                      多输出 ETL 全分支物理算子汇总（共 {run.chainPlan.outputs!.length} 个输出）：
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {run.chainPlan.outputs!.map((o, i) => (
                        <span key={i} className={'perf-pill ' + (o.planError ? 'bad' : 'muted')}>
                          {o.name}：SMJ×{o.operatorCounts.SortMergeJoin ?? 0} · Exchange×{o.operatorCounts.Exchange ?? 0} · Scan×{o.operatorCounts.Scan ?? 0}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {planMode === 'runtime' && run.chainPlan?.runtimePlan && (
                  <div style={{ border: '1px solid var(--line)', borderRadius: 6, padding: 10 }}>
                    <div className="small muted" style={{ marginBottom: 8 }}>
                      来自本机 Spark UI 实跑后的 AQE Final Plan（含实际运行时 Statistics）：点击算子展开详情
                    </div>
                    <PlanTree plan={run.chainPlan.runtimePlan} />
                  </div>
                )}

                {planMode === 'tree' && (
                  <div style={{ border: '1px solid var(--line)', borderRadius: 6, padding: 10 }}>
                    <div className="small muted" style={{ marginBottom: 8 }}>
                      输出目标：{run.chainPlan?.outputName || '默认输出'}（通过 TEMP VIEW 串联所有中间节点，模拟观远真实跨节点优化）
                    </div>
                    <PlanTree plan={run.chainPlan?.formatted} />
                  </div>
                )}

                {planMode === 'formatted' && (
                  <pre className="perf-code">{run.chainPlan?.formatted?.raw || '暂无 EXPLAIN FORMATTED 输出'}</pre>
                )}

                {planMode === 'extended' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {(
                      [
                        ['parsed', '1. Parsed Logical Plan（语法解析树）'],
                        ['analyzed', '2. Analyzed Logical Plan（字段绑定与隐式 CAST 检查重点）'],
                        ['optimized', '3. Optimized Logical Plan（Catalyst 谓词下推 / 列裁剪结果）'],
                        ['physical', '4. Physical Plan（物理执行算子）'],
                      ] as const
                    ).map(([key, title]) => (
                      <div key={key}>
                        <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>{title}</div>
                        <pre className="perf-code">{run.chainPlan?.extended?.[key] || '（空）'}</pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {deepSub === 'spark_ui' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {run.mode === 'explain' ? (
                  <div className="perf-empty-state">
                    <Activity size={26} className="muted" />
                    <div style={{ fontWeight: 600, color: 'var(--text)' }}>
                      当前报告为 0 数据 EXPLAIN 体检，未触发 Spark Job/Stage 执行
                    </div>
                    <div className="small">
                      准备好输入表后运行「实跑深度剖析」，即可自动采集并持久化 Spark UI 的 Stage、Shuffle、Spill 与 Task 倾斜分布。
                    </div>
                  </div>
                ) : (
                  <>
                    {stageScope === 'all' && (
                      <div className="perf-notice info">
                        当前为「整链仿真 + 分步剖面」叠加视图，汇总数值包含两次实跑之和；评估观远单次执行真实开销请切回「整链仿真」。
                      </div>
                    )}

                    <div className="perf-kpi-grid">
                      <div className="perf-kpi">
                        <span className="perf-kpi-label">
                          {stageScope === 'chain'
                            ? '整链 SQL / Stages'
                            : stageScope === 'step'
                              ? '分步 SQL / Stages'
                              : '叠加 SQL / Stages'}
                        </span>
                        <span className="perf-kpi-val">
                          {activeSparkSummary.executionCount} / {activeSparkSummary.stageCount}
                        </span>
                      </div>
                      <div className="perf-kpi">
                        <span className="perf-kpi-label">总 Shuffle 读 / 写</span>
                        <span className="perf-kpi-val" style={{ fontSize: 16 }}>
                          {fmtBytes(activeSparkSummary.totalShuffleReadBytes)} / {fmtBytes(activeSparkSummary.totalShuffleWriteBytes)}
                        </span>
                      </div>
                      <div className="perf-kpi">
                        <span className="perf-kpi-label">总溢写（内存 / 磁盘）</span>
                        <span
                          className="perf-kpi-val"
                          style={{
                            fontSize: 16,
                            color: activeSparkSummary.totalDiskSpilledBytes > 0 ? '#dc2626' : undefined,
                          }}
                        >
                          {fmtBytes(activeSparkSummary.totalMemorySpilledBytes)} / {fmtBytes(activeSparkSummary.totalDiskSpilledBytes)}
                        </span>
                      </div>
                      <div className="perf-kpi">
                        <span className="perf-kpi-label">最大 Task 倾斜比</span>
                        <span
                          className="perf-kpi-val"
                          style={{ color: activeSparkSummary.maxSkewRatio >= 3 ? '#dc2626' : undefined }}
                        >
                          {activeSparkSummary.maxSkewRatio.toFixed(1)}x
                        </span>
                        <span className="perf-kpi-sub">
                          最长单 Task：{fmtMs(activeSparkSummary.maxTaskDurationMs)}
                        </span>
                      </div>
                    </div>

                    <div>
                      <div style={{ fontWeight: 650, fontSize: 13, marginBottom: 6 }}>Stages 明细与 Task 倾斜分布</div>
                      {filteredStages.length === 0 ? (
                        <div className="muted small" style={{ padding: 12 }}>当前筛选范围下无 Stage 记录</div>
                      ) : (
                        <div style={{ overflowX: 'auto', border: '1px solid var(--line)', borderRadius: 6 }}>
                          <table className="perf-table">
                            <thead>
                              <tr>
                                <th>Stage</th>
                                <th>归属步骤</th>
                                <th>Tasks</th>
                                <th>耗时</th>
                                <th>输入</th>
                                <th>Shuffle 读 / 写</th>
                                <th>Spill (Mem/Disk)</th>
                                <th>Task 耗时分布（Min / Med / Max）</th>
                              </tr>
                            </thead>
                            <tbody>
                              {filteredStages.map((stg) => (
                                <tr key={`${stg.stageId}_${stg.attemptId}`}>
                                  <td>
                                    <a
                                      href={stg.uiUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      style={{ color: 'var(--accent)', textDecoration: 'none', fontWeight: 600 }}
                                    >
                                      #{stg.stageId}
                                    </a>
                                  </td>
                                  <td>
                                    <span className={'perf-pill ' + (stg.scope === 'chain' ? 'sample' : 'muted')}>
                                      {stg.stepName || (stg.scope === 'chain' ? '整链仿真' : '分步')}
                                    </span>
                                  </td>
                                  <td>{stg.numCompleteTasks}/{stg.numTasks}</td>
                                  <td style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtMs(stg.durationMs)}</td>
                                  <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                                    {stg.inputRecords > 0 ? `${stg.inputRecords.toLocaleString()}行` : fmtBytes(stg.inputBytes)}
                                  </td>
                                  <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                                    {fmtBytes(stg.shuffleReadBytes)} / {fmtBytes(stg.shuffleWriteBytes)}
                                  </td>
                                  <td
                                    style={{
                                      fontVariantNumeric: 'tabular-nums',
                                      color: stg.diskBytesSpilled > 0 ? '#dc2626' : undefined,
                                    }}
                                  >
                                    {fmtBytes(stg.memoryBytesSpilled)} / {fmtBytes(stg.diskBytesSpilled)}
                                  </td>
                                  <td><TaskSkewBar stage={stg} /></td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>

                    {filteredExecutions.length > 0 && (
                      <div>
                        <div style={{ fontWeight: 650, fontSize: 13, marginBottom: 6 }}>
                          SQL Executions 与算子级运行时指标（{filteredExecutions.length} 条）
                        </div>
                        <div className="perf-step-list">
                          {filteredExecutions.map((ex) => {
                            const open = expandedExecs.has(ex.id)
                            const toggleExec = () =>
                              setExpandedExecs((prev) => {
                                const n = new Set(prev)
                                if (!n.delete(ex.id)) n.add(ex.id)
                                return n
                              })
                            const metricNodes = ex.nodes.filter((n) => n.metrics.length > 0)
                            return (
                              <div key={ex.id} className="perf-step-card">
                                <div className="perf-step-head" onClick={toggleExec}>
                                  {open ? <ChevronDown size={14} className="muted" /> : <ChevronRight size={14} className="muted" />}
                                  <span className={'perf-pill ' + (ex.scope === 'chain' ? 'sample' : 'muted')}>
                                    SQL #{ex.id}
                                  </span>
                                  <span style={{ fontWeight: 600 }}>{ex.stepName || `Execution #${ex.id}`}</span>
                                  <span className="muted small">
                                    Jobs: [{ex.jobIds.join(', ')}] · Stages: [{ex.stageIds.join(', ')}]
                                  </span>
                                  <span className="grow" />
                                  <strong className="small">{fmtMs(ex.durationMs)}</strong>
                                  <a
                                    href={ex.uiUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="btn"
                                    style={{ textDecoration: 'none' }}
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <ExternalLink size={11} />UI
                                  </a>
                                </div>
                                {open && (
                                  <div className="perf-step-body">
                                    {metricNodes.length > 0 ? (
                                      <table className="perf-table">
                                        <thead>
                                          <tr>
                                            <th>物理算子</th>
                                            <th>运行时指标（Metrics）</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {metricNodes.map((n) => (
                                            <tr key={n.nodeId}>
                                              <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{n.nodeName}</td>
                                              <td>
                                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                                                  {n.metrics.map((m, mi) => (
                                                    <span key={mi} className="perf-pill muted" title={m.value}>
                                                      {m.name}: {m.value.split('\n')[0]}
                                                    </span>
                                                  ))}
                                                </div>
                                              </td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    ) : (
                                      <div className="muted small">该执行记录无额外算子指标</div>
                                    )}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
