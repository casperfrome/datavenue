import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Layers,
  ListFilter,
  Search,
  ShieldAlert,
  SplitSquareHorizontal,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  PerfDiagnostic,
  PerfPlanFormatted,
  PerfPlanNode,
  PerfRunDetail,
  PerfStepResult,
} from '../../api'
import PerfSqlSnippet from './PerfSqlSnippet'
import { CATEGORY_LABELS, fmtBytes, fmtMs, heatClass, SEV_RANK } from './perfFormat'

export function CopyBtn({ text, label = '复制' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="btn"
      onClick={(e) => {
        e.stopPropagation()
        navigator.clipboard?.writeText(text).then(() => {
          setDone(true)
          setTimeout(() => setDone(false), 1200)
        })
      }}
    >
      {done ? <Check size={12} /> : <Copy size={12} />}
      {done ? '已复制' : label}
    </button>
  )
}

export function PlanTree({ plan }: { plan: PerfPlanFormatted | undefined | null }) {
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  if (!plan || plan.nodes.length === 0) {
    return <div className="perf-empty-state">暂无可视化物理计划节点</div>
  }
  const toggle = (idx: number) => {
    setExpanded((prev) => {
      const n = new Set(prev)
      if (!n.delete(idx)) n.add(idx)
      return n
    })
  }
  return (
    <div className="perf-plan-tree">
      {plan.nodes.map((node: PerfPlanNode) => {
        const isOpen = expanded.has(node.index)
        const hasDetails = node.details.length > 0
        return (
          <div key={node.index}>
            <div
              className={'perf-plan-node' + (node.severity ? ` ${node.severity}` : '')}
              style={{ paddingLeft: 8 + node.depth * 18 }}
              onClick={() => hasDetails && toggle(node.index)}
            >
              {hasDetails ? (
                isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />
              ) : (
                <span style={{ width: 12, display: 'inline-block' }} />
              )}
              <span>
                {node.label}
                {node.planId != null ? ` (${node.planId})` : ''}
              </span>
              {node.riskTag && (
                <span
                  className={
                    'perf-pill ' +
                    (node.severity === 'high' ? 'bad' : node.severity === 'medium' ? 'warn' : 'muted')
                  }
                >
                  {node.riskTag}
                </span>
              )}
            </div>
            {isOpen && hasDetails && (
              <div className="perf-plan-detail">{node.details.join('\n')}</div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function DiagAccordionItem({
  diag,
  defaultOpen,
  onJumpStep,
}: {
  diag: PerfDiagnostic
  defaultOpen: boolean
  onJumpStep?: () => void
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [showEv, setShowEv] = useState(false)

  return (
    <div className={'perf-diag-row ' + diag.severity + (open ? ' open' : '')}>
      <div className="perf-diag-row-head" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={13} className="muted" /> : <ChevronRight size={13} className="muted" />}
        <span className={'perf-sev-dot-label ' + diag.severity}>
          {diag.severity === 'high' ? '高危' : diag.severity === 'medium' ? '警告' : '提示'}
        </span>
        {diag.category && (
          <span className="perf-meta-tag">{CATEGORY_LABELS[diag.category] || diag.category}</span>
        )}
        <span className="perf-diag-row-title">{diag.title}</span>
        <span className="grow" />
        {diag.dataScale && <span className="muted small">{diag.dataScale}</span>}
        {onJumpStep && (
          <button
            type="button"
            className="perf-step-jump-btn"
            onClick={(e) => {
              e.stopPropagation()
              onJumpStep()
            }}
          >
            {diag.stepName} <ArrowRight size={10} />
          </button>
        )}
      </div>

      {open && (
        <div className="perf-diag-row-body">
          <div className="perf-action-plain">{diag.plainExplanation}</div>
          {diag.fragment && (
            <PerfSqlSnippet
              fragment={diag.fragment}
              severity={diag.severity}
              onJumpStep={onJumpStep}
            />
          )}
          <div className="perf-action-suggest">
            <strong>改写建议：</strong>
            {diag.suggestion}
          </div>
          {diag.evidence && (
            <div>
              <button
                type="button"
                className="perf-snippet-toggle"
                onClick={() => setShowEv((v) => !v)}
              >
                {showEv ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                {showEv ? '收起原始证据' : '查看原始证据'}
              </button>
              {showEv && <div className="perf-diag-ev" style={{ marginTop: 4 }}>{diag.evidence}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export type WorkspaceMode = 'steps' | 'risks'
export type RiskSeverityFilter = 'all' | 'high' | 'medium' | 'info'

interface Props {
  run: PerfRunDetail
  computeSteps: PerfStepResult[]
  diagsByStep: Map<string, PerfDiagnostic[]>
  mode: WorkspaceMode
  onModeChange: (m: WorkspaceMode) => void
  selectedStepId: string | null
  onSelectStepId: (id: string) => void
  focusTick: number
  riskSeverity: RiskSeverityFilter
  onRiskSeverityChange: (s: RiskSeverityFilter) => void
}

export default function PerfStepsWorkspace({
  run,
  computeSteps,
  diagsByStep,
  mode,
  onModeChange,
  selectedStepId,
  onSelectStepId,
  focusTick,
  riskSeverity,
  onRiskSeverityChange,
}: Props) {
  const [stepSort, setStepSort] = useState<'share' | 'seq'>('share')
  const [onlyRiskySteps, setOnlyRiskySteps] = useState(false)
  const [showInputs, setShowInputs] = useState(false)
  const [stepSearch, setStepSearch] = useState('')
  const [detailTab, setDetailTab] = useState<'diags' | 'sql' | 'plan'>('diags')

  // Risks view state
  const [riskCategory, setRiskCategory] = useState<string>('all')
  const [groupByStep, setGroupByStep] = useState(true)
  const [riskSearch, setRiskSearch] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())

  const rowRefs = useRef<Record<string, HTMLTableRowElement | null>>({})
  const inputCount = run.steps.length - computeSteps.length

  const visibleSteps = useMemo(() => {
    const base = showInputs ? run.steps : computeSteps
    const q = stepSearch.trim().toLowerCase()
    const filtered = base.filter((st) => {
      if (onlyRiskySteps) {
        const ds = diagsByStep.get(st.id) ?? []
        if (ds.length === 0 && !st.error) return false
      }
      if (q) {
        const hay = `${st.seq} ${st.name} ${st.typeLabel} ${st.sql ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    if (stepSort === 'seq') {
      return [...filtered].sort((a, b) => a.seq - b.seq)
    }
    return [...filtered].sort((a, b) => {
      const aInp = a.type === 'INPUT_DATASET' ? 1 : 0
      const bInp = b.type === 'INPUT_DATASET' ? 1 : 0
      if (aInp !== bInp) return aInp - bInp
      return (
        b.sharePct - a.sharePct ||
        (b.durationMs ?? 0) - (a.durationMs ?? 0) ||
        b.costWeight - a.costWeight ||
        a.seq - b.seq
      )
    })
  }, [run.steps, computeSteps, showInputs, onlyRiskySteps, stepSearch, stepSort, diagsByStep])

  const activeStep: PerfStepResult | null = useMemo(() => {
    if (selectedStepId) {
      const found = run.steps.find((s) => s.id === selectedStepId)
      if (found) return found
    }
    return visibleSteps[0] ?? computeSteps[0] ?? run.steps[0] ?? null
  }, [selectedStepId, run.steps, visibleSteps, computeSteps])

  // Smoothly bring externally jumped step row into view
  useEffect(() => {
    if (mode !== 'steps' || !selectedStepId || focusTick === 0) return
    const el = rowRefs.current[selectedStepId]
    if (el) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [mode, selectedStepId, focusTick])

  const activeStepDiags = useMemo(() => {
    if (!activeStep) return []
    const list = diagsByStep.get(activeStep.id) ?? []
    return [...list].sort(
      (a, b) => (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3) || (b.impactScore ?? 0) - (a.impactScore ?? 0),
    )
  }, [activeStep, diagsByStep])

  // Risks view filtering
  const filteredRisks = useMemo(() => {
    const q = riskSearch.trim().toLowerCase()
    return [...run.diagnostics]
      .filter((d) => {
        if (riskSeverity !== 'all' && d.severity !== riskSeverity) return false
        if (riskCategory !== 'all' && (d.category || 'other') !== riskCategory) return false
        if (q) {
          const hay = `${d.title} ${d.stepName} ${d.plainExplanation} ${d.suggestion}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
      .sort((a, b) => (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3) || (b.impactScore ?? 0) - (a.impactScore ?? 0))
  }, [run.diagnostics, riskSeverity, riskCategory, riskSearch])

  const groupedRisks = useMemo(() => {
    const groups = new Map<
      string,
      { key: string; stepId: string | null; stepName: string; high: number; medium: number; info: number; items: PerfDiagnostic[] }
    >()
    for (const d of filteredRisks) {
      const key = d.stepId || `__global__:${d.stepName}`
      let g = groups.get(key)
      if (!g) {
        g = { key, stepId: d.stepId, stepName: d.stepName, high: 0, medium: 0, info: 0, items: [] }
        groups.set(key, g)
      }
      if (d.severity === 'high') g.high++
      else if (d.severity === 'medium') g.medium++
      else g.info++
      g.items.push(d)
    }
    return Array.from(groups.values()).sort((a, b) => b.high - a.high || b.medium - a.medium || b.items.length - a.items.length)
  }, [filteredRisks])

  const jumpToStepMaster = (stepId: string | null) => {
    if (!stepId) return
    onSelectStepId(stepId)
    onModeChange('steps')
    setDetailTab('diags')
  }

  const toggleGroup = (key: string, defaultOpen: boolean) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      const currentlyClosed = prev.has(key) ? true : !defaultOpen
      if (currentlyClosed) {
        next.delete(key)
        // Track explicit open with a sentinel when defaultOpen is false
        if (!defaultOpen) next.add(`__open__:${key}`)
      } else {
        next.delete(`__open__:${key}`)
        next.add(key)
      }
      return next
    })
  }

  const isGroupOpen = (key: string, defaultOpen: boolean) => {
    if (collapsedGroups.has(`__open__:${key}`)) return true
    if (collapsedGroups.has(key)) return false
    return defaultOpen
  }

  const sevCounts = useMemo(() => {
    let high = 0
    let medium = 0
    let info = 0
    for (const d of run.diagnostics) {
      if (d.severity === 'high') high++
      else if (d.severity === 'medium') medium++
      else info++
    }
    return { high, medium, info }
  }, [run.diagnostics])

  return (
    <div className="perf-workspace">
      {/* Unified compact toolbar */}
      <div className="perf-ws-toolbar">
        <div className="perf-seg">
          <button
            type="button"
            className={'perf-seg-btn' + (mode === 'steps' ? ' on' : '')}
            onClick={() => onModeChange('steps')}
          >
            <SplitSquareHorizontal size={12} />
            按步骤拆解 ({computeSteps.length})
          </button>
          <button
            type="button"
            className={'perf-seg-btn' + (mode === 'risks' ? ' on' : '')}
            onClick={() => onModeChange('risks')}
          >
            <ListFilter size={12} />
            按风险筛选 ({run.diagnostics.length})
          </button>
        </div>

        {mode === 'steps' ? (
          <div className="perf-ws-controls">
            <div className="perf-filter-chips">
              <button
                type="button"
                className={'perf-chip' + (stepSort === 'share' ? ' on' : '')}
                onClick={() => setStepSort('share')}
              >
                按耗时/占比
              </button>
              <button
                type="button"
                className={'perf-chip' + (stepSort === 'seq' ? ' on' : '')}
                onClick={() => setStepSort('seq')}
              >
                按执行顺序
              </button>
              <button
                type="button"
                className={'perf-chip' + (onlyRiskySteps ? ' on' : '')}
                onClick={() => setOnlyRiskySteps((v) => !v)}
              >
                仅看有风险
              </button>
              {inputCount > 0 && (
                <button
                  type="button"
                  className={'perf-chip' + (showInputs ? ' on' : '')}
                  onClick={() => setShowInputs((v) => !v)}
                >
                  显示输入表 ({inputCount})
                </button>
              )}
            </div>
            <div className="perf-search perf-ws-search">
              <Search size={12} className="muted" />
              <input
                value={stepSearch}
                onChange={(e) => setStepSearch(e.target.value)}
                placeholder="筛选步骤名 / SQL…"
              />
              {stepSearch && (
                <button type="button" className="icon-btn" style={{ width: 16, height: 16 }} onClick={() => setStepSearch('')}>
                  <X size={11} />
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="perf-ws-controls">
            <div className="perf-filter-chips">
              {(
                [
                  ['all', `全部 ${run.diagnostics.length}`],
                  ['high', `高危 ${sevCounts.high}`],
                  ['medium', `警告 ${sevCounts.medium}`],
                  ['info', `提示 ${sevCounts.info}`],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  className={'perf-chip' + (riskSeverity === k ? ' on' : '')}
                  onClick={() => onRiskSeverityChange(k)}
                >
                  {lbl}
                </button>
              ))}
              <select
                className="perf-select perf-mini-select"
                value={riskCategory}
                onChange={(e) => setRiskCategory(e.target.value)}
                title="按诊断维度筛选"
              >
                <option value="all">全部维度</option>
                <option value="plan">计划结构</option>
                <option value="skew">倾斜/发散</option>
                <option value="shuffle">Shuffle/扫描</option>
                <option value="online">线上实况</option>
              </select>
              <button
                type="button"
                className={'perf-chip' + (groupByStep ? ' on' : '')}
                onClick={() => setGroupByStep((v) => !v)}
              >
                按步骤分组
              </button>
            </div>
            <div className="perf-search perf-ws-search">
              <Search size={12} className="muted" />
              <input
                value={riskSearch}
                onChange={(e) => setRiskSearch(e.target.value)}
                placeholder="搜索风险标题 / 步骤…"
              />
              {riskSearch && (
                <button type="button" className="icon-btn" style={{ width: 16, height: 16 }} onClick={() => setRiskSearch('')}>
                  <X size={11} />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Mode A: Master-Detail Steps Split View */}
      {mode === 'steps' && (
        <div className="perf-master-detail">
          {/* Left Master Table */}
          <div className="perf-master-pane">
            {visibleSteps.length === 0 ? (
              <div className="perf-empty-state" style={{ padding: 28 }}>
                <div className="small muted">当前筛选条件下无匹配步骤</div>
              </div>
            ) : (
              <table className="perf-table perf-compact-table perf-master-table">
                <thead>
                  <tr>
                    <th>步骤</th>
                    <th style={{ width: 118 }}>{run.mode === 'profile' ? '占比 / 耗时' : '占比 / 权重'}</th>
                    <th style={{ width: 116 }}>行数 / Shuffle</th>
                    <th style={{ width: 68 }}>风险</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleSteps.map((st) => {
                    const isInput = st.type === 'INPUT_DATASET'
                    const isSelected = activeStep?.id === st.id
                    const sDiags = diagsByStep.get(st.id) ?? []
                    const hCnt = sDiags.filter((x) => x.severity === 'high').length
                    const mCnt = sDiags.filter((x) => x.severity === 'medium').length
                    const heat = isInput ? 'cool' : heatClass(st.sharePct)
                    const totalShuffle = (st.shuffleReadBytes || 0) + (st.shuffleWriteBytes || 0)

                    return (
                      <tr
                        key={st.id}
                        ref={(el) => {
                          rowRefs.current[st.id] = el
                        }}
                        className={
                          'perf-master-row' +
                          (isSelected ? ' selected' : '') +
                          (isInput ? ' input-row' : '')
                        }
                        onClick={() => {
                          onSelectStepId(st.id)
                          if (isInput) setDetailTab('sql')
                        }}
                      >
                        <td>
                          <div className="perf-step-cell-main">
                            <span className="perf-step-no small">{st.seq}</span>
                            <div style={{ minWidth: 0 }}>
                              <div className="perf-step-cell-name" title={`${st.name}（${st.typeLabel}）`}>
                                {st.name}
                              </div>
                              <div className="perf-step-cell-sub">
                                <span>{st.typeLabel}</span>
                                {!isInput && st.scaleLabel && (
                                  <span
                                    className={
                                      'perf-scale-text ' +
                                      (st.scaleTier === 'huge' ? 'bad' : st.scaleTier === 'large' ? 'warn' : 'muted')
                                    }
                                  >
                                    · {st.scaleLabel}
                                  </span>
                                )}
                                {st.isBranch && <span className="sev-warn">· 复用</span>}
                                {st.error && <span className="sev-bad">· 失败</span>}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td>
                          {isInput ? (
                            <span className="muted small">输入表</span>
                          ) : (
                            <div className="perf-inline-share">
                              <div className="perf-inline-share-nums">
                                <strong style={{ color: heat === 'hot' ? '#dc2626' : undefined }}>
                                  {st.sharePct.toFixed(1)}%
                                </strong>
                                <span className="muted">
                                  {st.durationMs != null ? fmtMs(st.durationMs) : `w${st.costWeight}`}
                                </span>
                              </div>
                              <div className="perf-share-track thin">
                                <div
                                  className={'perf-share-fill ' + heat}
                                  style={{ width: `${Math.max(3, Math.min(100, st.sharePct))}%` }}
                                />
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="num">
                          <div className="perf-cell-stack">
                            <span>
                              {st.outputRows != null ? `${st.outputRows.toLocaleString()}行` : '—'}
                              {st.rowRatio != null && st.rowRatio >= 2.0 && (
                                <strong style={{ color: st.rowRatio >= 5 ? '#dc2626' : '#d97706', marginLeft: 3 }}>
                                  {st.rowRatio}x
                                </strong>
                              )}
                            </span>
                            {totalShuffle > 0 && (
                              <span className="muted" style={{ fontSize: 10.5 }}>
                                Shuf {fmtBytes(totalShuffle)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="perf-risk-dots">
                            {hCnt > 0 && <span className="perf-risk-count bad">高{hCnt}</span>}
                            {mCnt > 0 && <span className="perf-risk-count warn">警{mCnt}</span>}
                            {hCnt === 0 && mCnt === 0 && <span className="muted small">—</span>}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* Right Detail Pane (Sticky) */}
          <div className="perf-detail-pane">
            {!activeStep ? (
              <div className="perf-empty-state">请选择左侧步骤查看详情</div>
            ) : (
              <>
                <div className="perf-detail-head">
                  <div className="perf-detail-title-row">
                    <span className="perf-step-no">{activeStep.seq}</span>
                    <h3 className="perf-detail-title">{activeStep.name}</h3>
                    <span className="perf-meta-tag">{activeStep.typeLabel}</span>
                    {activeStep.scaleLabel && (
                      <span
                        className={
                          'perf-meta-tag ' +
                          (activeStep.scaleTier === 'huge'
                            ? 'bad'
                            : activeStep.scaleTier === 'large'
                              ? 'warn'
                              : '')
                        }
                      >
                        {activeStep.scaleLabel}
                      </span>
                    )}
                    {activeStep.scaleAdjusted && (
                      <span
                        className="perf-meta-tag"
                        title="已按观远真实表规模关闭大表自动广播，强制还原 SortMergeJoin Shuffle"
                      >
                        真实规模
                      </span>
                    )}
                    {activeStep.type !== 'INPUT_DATASET' && (
                      <span className="perf-detail-share" style={{ marginLeft: 'auto' }}>
                        <strong style={{ color: activeStep.sharePct >= 35 ? '#dc2626' : undefined }}>
                          {activeStep.sharePct.toFixed(1)}%
                        </strong>
                        <span className="muted small">
                          {activeStep.durationMs != null
                            ? fmtMs(activeStep.durationMs)
                            : `权重 ${activeStep.costWeight}`}
                        </span>
                      </span>
                    )}
                  </div>

                  {/* Compact Metrics & Lineage */}
                  <div className="perf-detail-meta-strip">
                    {activeStep.outputRows != null && (
                      <span>
                        行数：<b>{activeStep.inputRows?.toLocaleString() ?? '—'} → {activeStep.outputRows.toLocaleString()}</b>
                        {activeStep.rowRatio != null && activeStep.rowRatio >= 2.0 && (
                          <strong style={{ color: activeStep.rowRatio >= 5 ? '#dc2626' : '#d97706', marginLeft: 4 }}>
                            (膨胀 {activeStep.rowRatio}x)
                          </strong>
                        )}
                      </span>
                    )}
                    {(activeStep.shuffleReadBytes + activeStep.shuffleWriteBytes) > 0 && (
                      <span>
                        Shuffle：<b>{fmtBytes(activeStep.shuffleReadBytes)} / {fmtBytes(activeStep.shuffleWriteBytes)}</b>
                      </span>
                    )}
                    {activeStep.maxSkewRatio >= 3.0 && (
                      <span style={{ color: '#dc2626' }}>
                        倾斜：<b>{activeStep.maxSkewRatio}x</b>
                      </span>
                    )}
                    {activeStep.diskBytesSpilled > 0 && (
                      <span style={{ color: '#dc2626' }}>
                        磁盘 Spill：<b>{fmtBytes(activeStep.diskBytesSpilled)}</b>
                      </span>
                    )}
                    {activeStep.sources.length > 0 && (
                      <span className="muted">
                        上游：{activeStep.sources.map((x) => `${x.name}(${x.alias})`).join('、')}
                      </span>
                    )}
                  </div>

                  {activeStep.heavyOps.length > 0 && (
                    <div className="perf-detail-ops">
                      <span className="small muted">重算子：</span>
                      {activeStep.heavyOps.map((op) => (
                        <span key={op} className="perf-meta-tag warn">{op}</span>
                      ))}
                    </div>
                  )}

                  {activeStep.error && (
                    <div className="perf-notice err" style={{ marginTop: 6 }}>
                      <span>本步骤执行/解析失败：{activeStep.error}</span>
                    </div>
                  )}

                  {/* Inner Sub-tabs */}
                  <div className="perf-subtabs">
                    <button
                      type="button"
                      className={'perf-subtab-btn' + (detailTab === 'diags' ? ' on' : '')}
                      onClick={() => setDetailTab('diags')}
                    >
                      <ShieldAlert size={12} />
                      问题与改写 ({activeStepDiags.length})
                    </button>
                    <button
                      type="button"
                      className={'perf-subtab-btn' + (detailTab === 'sql' ? ' on' : '')}
                      onClick={() => setDetailTab('sql')}
                    >
                      <FileCode2 size={12} />
                      步骤 SQL
                    </button>
                    <button
                      type="button"
                      className={'perf-subtab-btn' + (detailTab === 'plan' ? ' on' : '')}
                      onClick={() => setDetailTab('plan')}
                    >
                      <Layers size={12} />
                      局部物理计划 ({activeStep.plan?.nodes?.length ?? 0})
                    </button>
                  </div>
                </div>

                <div className="perf-detail-body">
                  {detailTab === 'diags' && (
                    activeStepDiags.length === 0 ? (
                      <div className="perf-empty-inline">
                        <CheckCircle2 size={16} color="#16a34a" />
                        <span className="small muted">本步骤未检出性能风险项。</span>
                      </div>
                    ) : (
                      <div className="perf-diag-stack">
                        {activeStepDiags.map((d, i) => (
                          <DiagAccordionItem
                            key={`${activeStep.id}_${d.code}_${i}`}
                            diag={d}
                            defaultOpen={d.severity === 'high' || activeStepDiags.length <= 2}
                          />
                        ))}
                      </div>
                    )
                  )}

                  {detailTab === 'sql' && (
                    activeStep.sql ? (
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                          <span className="small muted">当前步骤完整编译 SQL</span>
                          <CopyBtn text={activeStep.sql} label="复制 SQL" />
                        </div>
                        <pre className="perf-code" style={{ maxHeight: 460 }}>{activeStep.sql}</pre>
                      </div>
                    ) : (
                      <div className="perf-empty-state" style={{ padding: 24 }}>
                        <div className="small muted">该步骤无 SQL 脚本（输入/输出或非 SQL 节点）</div>
                      </div>
                    )
                  )}

                  {detailTab === 'plan' && (
                    activeStep.plan && activeStep.plan.nodes.length > 0 ? (
                      <div style={{ border: '1px solid var(--line)', borderRadius: 6, padding: 8, background: 'var(--bg)' }}>
                        {run.mode === 'profile' && (
                          <div className="small muted" style={{ marginBottom: 6 }}>
                            单会话内存缓存隔离实跑（零物理临时表）；已自动隔离上游缓存子树算子，仅反映本步骤自身开销。
                          </div>
                        )}
                        <PlanTree plan={activeStep.plan} />
                      </div>
                    ) : (
                      <div className="perf-empty-state" style={{ padding: 24 }}>
                        <div className="small muted">该步骤无独立物理执行计划</div>
                      </div>
                    )
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Mode B: Risks Filterable / Groupable View */}
      {mode === 'risks' && (
        filteredRisks.length === 0 ? (
          <div className="perf-empty-state" style={{ padding: 32 }}>
            <CheckCircle2 size={24} color="#16a34a" />
            <div style={{ fontWeight: 600, color: 'var(--text)' }}>当前筛选条件下无匹配风险</div>
            <div className="small">可切换上方严重度、维度筛选或清空关键词。</div>
          </div>
        ) : groupByStep ? (
          <div className="perf-risk-groups">
            {groupedRisks.map((g) => {
              const defaultOpen = g.high > 0 || groupedRisks.length <= 3
              const open = isGroupOpen(g.key, defaultOpen)
              return (
                <div key={g.key} className="perf-risk-group">
                  <div className="perf-risk-group-head" onClick={() => toggleGroup(g.key, defaultOpen)}>
                    {open ? <ChevronDown size={13} className="muted" /> : <ChevronRight size={13} className="muted" />}
                    <strong style={{ fontSize: 13 }}>{g.stepName}</strong>
                    <div className="perf-risk-dots">
                      {g.high > 0 && <span className="perf-risk-count bad">高危 {g.high}</span>}
                      {g.medium > 0 && <span className="perf-risk-count warn">警告 {g.medium}</span>}
                      {g.info > 0 && <span className="muted small">提示 {g.info}</span>}
                    </div>
                    <span className="grow" />
                    {g.stepId && (
                      <button
                        type="button"
                        className="perf-step-jump-btn"
                        onClick={(e) => {
                          e.stopPropagation()
                          jumpToStepMaster(g.stepId)
                        }}
                      >
                        查看步骤详情 <ArrowRight size={11} />
                      </button>
                    )}
                  </div>
                  {open && (
                    <div className="perf-risk-group-body">
                      {g.items.map((d, idx) => (
                        <DiagAccordionItem
                          key={`${g.key}_${d.code}_${idx}`}
                          diag={d}
                          defaultOpen={d.severity === 'high'}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <div className="perf-diag-stack">
            {filteredRisks.map((d, idx) => (
              <DiagAccordionItem
                key={`flat_${d.code}_${d.stepId}_${idx}`}
                diag={d}
                defaultOpen={d.severity === 'high' && idx < 5}
                onJumpStep={d.stepId ? () => jumpToStepMaster(d.stepId) : undefined}
              />
            ))}
          </div>
        )
      )}
    </div>
  )
}
