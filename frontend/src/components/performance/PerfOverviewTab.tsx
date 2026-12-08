import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Flame,
  Radar,
  Wrench,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PerfDiagnostic, PerfRunDetail, PerfStepResult } from '../../api'
import PerfSqlSnippet from './PerfSqlSnippet'
import { CATEGORY_LABELS, fmtBytes, fmtMs, heatClass, SEV_RANK } from './perfFormat'

interface Props {
  run: PerfRunDetail
  computeSteps: PerfStepResult[]
  diagsByStep: Map<string, PerfDiagnostic[]>
  onSelectStep: (stepId: string) => void
  onOpenAllRisks: (severity?: 'all' | 'high' | 'medium' | 'info') => void
  onOpenAllSteps: () => void
  onOpenProbes: () => void
}

export default function PerfOverviewTab({
  run,
  computeSteps,
  diagsByStep,
  onSelectStep,
  onOpenAllRisks,
  onOpenAllSteps,
  onOpenProbes,
}: Props) {
  const [showAllPriority, setShowAllPriority] = useState(false)
  const [expandedSnippets, setExpandedSnippets] = useState<Set<number>>(() => new Set([0, 1]))

  const sortedDiags = useMemo(() => {
    return [...run.diagnostics].sort((a, b) => {
      const sr = (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3)
      if (sr !== 0) return sr
      return (b.impactScore ?? 0) - (a.impactScore ?? 0)
    })
  }, [run.diagnostics])

  const highDiags = useMemo(() => sortedDiags.filter((d) => d.severity === 'high'), [sortedDiags])
  const priorityPool = highDiags.length > 0 ? highDiags : sortedDiags
  const visibleCount = showAllPriority ? priorityPool.length : Math.min(5, priorityPool.length)
  const visibleActions = priorityPool.slice(0, visibleCount)
  const remainingCount = sortedDiags.length - visibleActions.length

  // Aggregate remaining issues by category/title so 30+ diagnostics never overwhelm the first screen
  const remainingSummary = useMemo(() => {
    if (remainingCount <= 0) return []
    const shownSet = new Set(visibleActions)
    const rest = sortedDiags.filter((d) => !shownSet.has(d))
    const byCat = new Map<string, number>()
    for (const d of rest) {
      const label = d.category ? CATEGORY_LABELS[d.category] || d.category : d.severity === 'medium' ? '警告' : '提示'
      byCat.set(label, (byCat.get(label) ?? 0) + 1)
    }
    return Array.from(byCat.entries()).sort((a, b) => b[1] - a[1])
  }, [remainingCount, sortedDiags, visibleActions])

  const topSteps = useMemo(() => {
    return [...computeSteps]
      .sort((a, b) => b.sharePct - a.sharePct || (b.durationMs ?? 0) - (a.durationMs ?? 0) || b.costWeight - a.costWeight)
      .slice(0, 5)
  }, [computeSteps])

  const probePlan = run.probePlan || []
  const probeDoneCnt = (run.probeResults || []).filter((p) => p.status === 'ok').length

  const toggleSnippet = (idx: number) => {
    setExpandedSnippets((prev) => {
      const next = new Set(prev)
      if (!next.delete(idx)) next.add(idx)
      return next
    })
  }

  return (
    <div className="perf-overview-tab">
      {/* Section 1: Priority Action List */}
      <section className="perf-section">
        <div className="perf-section-head">
          <div className="perf-section-title">
            <Wrench size={14} className="muted" />
            <span>{highDiags.length > 0 ? `优先整改清单（高危 ${highDiags.length} 项）` : '优化建议清单'}</span>
            {sortedDiags.length > 0 && (
              <span className="muted small" style={{ fontWeight: 400 }}>
                按风险等级与影响权重排序，建议从第 1 项开始处理
              </span>
            )}
          </div>
          {sortedDiags.length > 0 && (
            <button type="button" className="perf-link-btn" onClick={() => onOpenAllRisks('all')}>
              查看全部 {sortedDiags.length} 项风险 <ArrowRight size={12} />
            </button>
          )}
        </div>

        {sortedDiags.length === 0 ? (
          <div className="perf-empty-inline">
            <CheckCircle2 size={18} color="#16a34a" />
            <div>
              <strong>未检出明显性能风险</strong>
              <div className="small muted">
                执行计划结构健康；如需核查真实行数膨胀与 Task 倾斜，可运行「实跑深度剖析」。
              </div>
            </div>
          </div>
        ) : (
          <div className="perf-action-list">
            {visibleActions.map((d, idx) => {
              const snippetOpen = expandedSnippets.has(idx)
              return (
                <div key={`${d.code}_${d.stepId}_${idx}`} className={'perf-action-card ' + d.severity}>
                  <div className="perf-action-head">
                    <span className={'perf-action-rank ' + d.severity}>{idx + 1}</span>
                    <span className={'perf-sev-dot-label ' + d.severity}>
                      {d.severity === 'high' ? '高危' : d.severity === 'medium' ? '警告' : '提示'}
                    </span>
                    {d.category && (
                      <span className="perf-meta-tag">{CATEGORY_LABELS[d.category] || d.category}</span>
                    )}
                    <span className="perf-action-title">{d.title}</span>
                    <span className="grow" />
                    {d.dataScale && <span className="muted small">{d.dataScale}</span>}
                    {d.stepId ? (
                      <button
                        type="button"
                        className="perf-step-jump-btn"
                        onClick={() => onSelectStep(d.stepId!)}
                        title="在「步骤与风险」中定位该步骤并查看完整 SQL 与计划"
                      >
                        {d.stepName} <ArrowRight size={11} />
                      </button>
                    ) : (
                      <span className="perf-meta-tag">{d.stepName}</span>
                    )}
                  </div>

                  <div className="perf-action-body">
                    <div className="perf-action-plain">{d.plainExplanation}</div>
                    <div className="perf-action-suggest">
                      <strong>改写建议：</strong>
                      {d.suggestion}
                    </div>

                    {d.fragment && (
                      <div>
                        {!snippetOpen ? (
                          <button
                            type="button"
                            className="perf-snippet-toggle"
                            onClick={() => toggleSnippet(idx)}
                          >
                            <ChevronRight size={12} />
                            <Code2 size={12} />
                            展开定位 SQL 片段（{d.fragment.label}）
                          </button>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            <button
                              type="button"
                              className="perf-snippet-toggle"
                              onClick={() => toggleSnippet(idx)}
                            >
                              <ChevronDown size={12} />
                              <Code2 size={12} />
                              收起 SQL 片段
                            </button>
                            <PerfSqlSnippet
                              fragment={d.fragment}
                              severity={d.severity}
                              onJumpStep={d.stepId ? () => onSelectStep(d.stepId!) : undefined}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}

            {(priorityPool.length > 5 || remainingCount > 0) && (
              <div className="perf-rest-bar">
                <div className="small muted">
                  {remainingCount > 0 ? (
                    <>
                      其余 <b>{remainingCount}</b> 项风险已折叠：
                      {remainingSummary.map(([k, cnt]) => `${k} ×${cnt}`).join(' · ')}
                    </>
                  ) : (
                    <>已展示全部 {priorityPool.length} 项{highDiags.length > 0 ? '高危整改' : '优化建议'}</>
                  )}
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  {priorityPool.length > 5 && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setShowAllPriority((v) => !v)}
                    >
                      {showAllPriority
                        ? '收起至 Top 5'
                        : `展开其余 ${priorityPool.length - 5} 项${highDiags.length > 0 ? '高危' : '建议'}`}
                    </button>
                  )}
                  {remainingCount > 0 && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onOpenAllRisks('all')}
                    >
                      按维度筛选全部 ({sortedDiags.length})
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Section 2: Top 5 Bottleneck Steps */}
      {topSteps.length > 0 && (
        <section className="perf-section">
          <div className="perf-section-head">
            <div className="perf-section-title">
              <Flame size={14} className="muted" />
              <span>核心瓶颈步骤 Top {topSteps.length}</span>
              <span className="muted small" style={{ fontWeight: 400 }}>
                {run.mode === 'profile' ? '按本机实跑耗时占比降序' : '按物理计划算子规模加权降序'}（已隐藏 0% 输入表）
              </span>
            </div>
            <button type="button" className="perf-link-btn" onClick={onOpenAllSteps}>
              查看全部 {computeSteps.length} 个计算步骤 <ArrowRight size={12} />
            </button>
          </div>

          <div className="perf-table-box">
            <table className="perf-table perf-compact-table">
              <thead>
                <tr>
                  <th>计算步骤</th>
                  <th style={{ width: 190 }}>{run.mode === 'profile' ? '实跑占比 / 耗时' : '估算占比 / 权重'}</th>
                  <th style={{ width: 185 }}>行数变化</th>
                  <th style={{ width: 130 }}>Shuffle / 倾斜</th>
                  <th style={{ width: 110 }}>风险</th>
                  <th style={{ width: 64 }} />
                </tr>
              </thead>
              <tbody>
                {topSteps.map((st) => {
                  const sDiags = diagsByStep.get(st.id) ?? []
                  const hCnt = sDiags.filter((x) => x.severity === 'high').length
                  const mCnt = sDiags.filter((x) => x.severity === 'medium').length
                  const totalShuffle = (st.shuffleReadBytes || 0) + (st.shuffleWriteBytes || 0)
                  const heat = heatClass(st.sharePct)
                  return (
                    <tr key={st.id} className="perf-row-click" onClick={() => onSelectStep(st.id)}>
                      <td>
                        <div className="perf-step-cell-main">
                          <span className="perf-step-no small">{st.seq}</span>
                          <strong className="perf-step-cell-name">{st.name}</strong>
                          {st.scaleLabel && (
                            <span
                              className={
                                'perf-scale-text ' +
                                (st.scaleTier === 'huge' ? 'bad' : st.scaleTier === 'large' ? 'warn' : 'muted')
                              }
                            >
                              {st.scaleLabel}
                            </span>
                          )}
                          {st.isBranch && <span className="perf-meta-tag warn">复用</span>}
                          {st.error && <span className="perf-meta-tag bad">失败</span>}
                        </div>
                      </td>
                      <td>
                        <div className="perf-inline-share">
                          <div className="perf-inline-share-nums">
                            <strong style={{ color: heat === 'hot' ? '#dc2626' : undefined }}>
                              {st.sharePct.toFixed(1)}%
                            </strong>
                            <span className="muted">
                              {st.durationMs != null ? fmtMs(st.durationMs) : `权重 ${st.costWeight}`}
                            </span>
                          </div>
                          <div className="perf-share-track thin">
                            <div
                              className={'perf-share-fill ' + heat}
                              style={{ width: `${Math.max(3, Math.min(100, st.sharePct))}%` }}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="num">
                        {st.outputRows != null ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            <span>
                              {st.inputRows?.toLocaleString() ?? '—'} → {st.outputRows.toLocaleString()}
                            </span>
                            {st.rowRatio != null && st.rowRatio >= 2.0 && (
                              <strong style={{ color: st.rowRatio >= 5 ? '#dc2626' : '#d97706' }}>
                                ({st.rowRatio}x)
                              </strong>
                            )}
                          </div>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="num">
                        {totalShuffle > 0 || st.maxSkewRatio >= 3 ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {totalShuffle > 0 && <span>{fmtBytes(totalShuffle)}</span>}
                            {st.maxSkewRatio >= 3 && (
                              <strong style={{ color: st.maxSkewRatio >= 8 ? '#dc2626' : '#d97706' }}>
                                倾 {st.maxSkewRatio}x
                              </strong>
                            )}
                          </div>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <div className="perf-risk-dots">
                          {hCnt > 0 && <span className="perf-risk-count bad">高 {hCnt}</span>}
                          {mCnt > 0 && <span className="perf-risk-count warn">警 {mCnt}</span>}
                          {hCnt === 0 && mCnt === 0 && <span className="muted small">正常</span>}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <span className="perf-row-action">详情 →</span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Section 3: Compact Online Probe CTA */}
      {probePlan.length > 0 && (
        <div className="perf-probe-cta">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Radar size={15} color="#2563eb" style={{ flex: 'none' }} />
            <span className="small">
              {probeDoneCnt === 0 ? (
                <>
                  已为本 ETL 生成 <b>{probePlan.length} 项观远线上只读轻探针</b>，可一键实锤大表多对多发散、NULL 倾斜与真实过滤率。
                </>
              ) : (
                <>
                  已完成 <b>{probeDoneCnt}/{probePlan.length}</b> 项线上只读探针实测，结果已融合进上方健康分与诊断清单。
                </>
              )}
            </span>
          </div>
          <button type="button" className="btn" onClick={onOpenProbes}>
            {probeDoneCnt === 0 ? '前往运行探针' : '查看探针详情'} <ArrowRight size={12} />
          </button>
        </div>
      )}
    </div>
  )
}
