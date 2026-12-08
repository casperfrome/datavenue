import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Database,
  Loader2,
  Play,
  Radar,
  RefreshCw,
  SplitSquareHorizontal,
  Wrench,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  PerfDiagnostic,
  PerfProbeCandidate,
  PerfProbeResult,
  PerfRunDetail,
  PerfStepResult,
} from '../../api'
import PerfMetricHelp from './PerfMetricHelp'
import { CopyBtn, PlanTree } from './PerfPlanTree'
import PerfSqlSnippet from './PerfSqlSnippet'
import { CATEGORY_LABELS, fmtRowsCn, SEV_RANK, translateStepMetrics } from './perfFormat'

const PROBE_KIND_LABELS: Record<string, string> = {
  join_key_health: '关联键重复/倾斜',
  window_skew: '窗口键倾斜',
  filter_selectivity: '过滤选择率',
}

interface Props {
  run: PerfRunDetail
  step: PerfStepResult | null
  stepDiags: PerfDiagnostic[]
  allProbeCandidates: PerfProbeCandidate[]
  allProbeResults: PerfProbeResult[]
  probing: boolean
  showAllProbes: boolean
  onToggleShowAllProbes: () => void
  onRunProbes: (probeIds: string[], forceRefresh: boolean) => Promise<void>
}

export default function PerfStepEvidence({
  run,
  step,
  stepDiags,
  allProbeCandidates,
  allProbeResults,
  probing,
  showAllProbes,
  onToggleShowAllProbes,
  onRunProbes,
}: Props) {
  const [probeSelectionByScope, setProbeSelectionByScope] = useState<Record<string, Set<string>>>({})
  const [expandedProbeSql, setExpandedProbeSql] = useState<Set<string>>(() => new Set())
  const [showStepSql, setShowStepSql] = useState(false)
  const [showStepPlan, setShowStepPlan] = useState(false)

  const stepProbes = useMemo(
    () => (step ? allProbeCandidates.filter((c) => c.stepId === step.id) : []),
    [allProbeCandidates, step],
  )
  const otherProbesCount = Math.max(0, allProbeCandidates.length - stepProbes.length)

  const visibleProbes = useMemo(
    () => (showAllProbes || stepProbes.length === 0 ? allProbeCandidates : stepProbes),
    [showAllProbes, stepProbes, allProbeCandidates],
  )
  const resById = useMemo(() => new Map(allProbeResults.map((r) => [r.id, r])), [allProbeResults])

  const scopeKey = `${step?.id ?? 'none'}:${showAllProbes ? 'all' : 'step'}`
  const defaultSelectedIds = useMemo(
    () => new Set(visibleProbes.filter((c) => c.defaultSelected || !c.tooLargeForAuto).slice(0, 6).map((c) => c.id)),
    [visibleProbes],
  )
  const selectedProbeIds = probeSelectionByScope[scopeKey] ?? defaultSelectedIds

  if (!step) {
    return (
      <div className="perf-card perf-empty-state" style={{ padding: 32 }}>
        <div className="small muted">请在上方瀑布图中点击任意步骤查看片段证据与优化建议</div>
      </div>
    )
  }

  const sortedDiags = [...stepDiags].sort((a, b) => {
    const sr = (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3)
    if (sr !== 0) return sr
    return (b.impactScore ?? 0) - (a.impactScore ?? 0)
  })
  const sentences = translateStepMetrics(step, run.mode)
  const sqlText = step.sql || step.stepSql || ''
  const stepErr = step.error || step.plan?.planError

  const toggleProbe = (id: string) => {
    setProbeSelectionByScope((prev) => {
      const base = prev[scopeKey] ?? defaultSelectedIds
      const next = new Set(base)
      if (next.has(id)) next.delete(id)
      else if (next.size < 8) next.add(id)
      return { ...prev, [scopeKey]: next }
    })
  }

  const toggleProbeSql = (id: string) => {
    setExpandedProbeSql((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  return (
    <section className="perf-evidence-card">
      {/* Header */}
      <div className="perf-ev-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="perf-wf-seq" style={{ fontSize: 12 }}>第 {step.seq} 步</span>
          <h3 className="perf-ev-title">{step.name}</h3>
          <span className="perf-pill muted">{step.typeLabel}</span>
          {step.scaleLabel && <span className="perf-mini-tag">规模 {step.scaleLabel}</span>}
          {step.isBranch && (
            <span className="perf-pill warn">被 {step.consumerIds.length} 个下游分支复用</span>
          )}
        </div>
        <div className="small muted">
          {step.sources.length > 0 && (
            <span>上游：{step.sources.map((s) => s.name).join('、')}</span>
          )}
        </div>
      </div>

      {stepErr && (
        <div className="perf-notice err" style={{ marginBottom: 12 }}>
          <AlertTriangle size={13} style={{ verticalAlign: -2, marginRight: 6 }} />
          本步骤 Spark 解析/执行失败：{stepErr}
        </div>
      )}

      {/* 1. Plain-language metric translation strip */}
      <div className="perf-plain-strip">
        {sentences.map((s, idx) => (
          <div key={idx} className={'perf-plain-item tone-' + s.tone}>
            <span className="perf-plain-lbl">
              {s.label}
              {s.helpKey && <PerfMetricHelp helpKey={s.helpKey} />}
            </span>
            <span className="perf-plain-txt">{s.text}</span>
          </div>
        ))}
      </div>

      {/* 2. Diagnostics & SQL Fragment Highlights for this step */}
      <div className="perf-ev-block">
        <div className="perf-ev-block-title">
          <Wrench size={13} color="#2563eb" />
          <span>为什么慢 & 怎么改（本步 {sortedDiags.length} 项诊断）</span>
        </div>

        {sortedDiags.length === 0 ? (
          <div className="perf-ev-clean">
            <CheckCircle2 size={15} color="#16a34a" />
            <span>本步骤未检出明显高危或告警问题。</span>
          </div>
        ) : (
          <div className="perf-ev-diag-list">
            {sortedDiags.map((d, idx) => (
              <div key={`${d.code}-${idx}`} className={'perf-ev-diag sev-' + d.severity}>
                <div className="perf-ev-diag-head">
                  <span className={'perf-pill ' + (d.severity === 'high' ? 'bad' : d.severity === 'medium' ? 'warn' : 'info')}>
                    {d.severity === 'high' ? '高危' : d.severity === 'medium' ? '警告' : '提示'}
                  </span>
                  <span className="perf-mini-tag">{CATEGORY_LABELS[d.category || 'plan'] || d.category}</span>
                  <b className="perf-ev-diag-title">{d.title}</b>
                  {d.dataScale && <span className="small muted" style={{ marginLeft: 'auto' }}>{d.dataScale}</span>}
                </div>
                <div className="perf-ev-diag-body">{d.plainExplanation}</div>
                <div className="perf-ev-diag-advice">
                  <b>建议改法：</b>{d.suggestion}
                </div>
                {d.fragment && (
                  <div style={{ marginTop: 8 }}>
                    <PerfSqlSnippet fragment={d.fragment} severity={d.severity} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Merged Online Probes (step-scoped first, expandable to all ETL probes) */}
      {allProbeCandidates.length > 0 && (
        <div className="perf-ev-block">
          <div className="perf-ev-block-head">
            <div className="perf-ev-block-title">
              <Radar size={13} color="#2563eb" />
              <span>
                线上真实数据探针（{stepProbes.length > 0 && !showAllProbes ? `本步 ${stepProbes.length} 项` : `全 ETL ${allProbeCandidates.length} 项`}）
              </span>
              <PerfMetricHelp helpKey="skew_ratio" />
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              {otherProbesCount > 0 && stepProbes.length > 0 && (
                <button
                  type="button"
                  className="perf-inline-toggle"
                  onClick={onToggleShowAllProbes}
                >
                  {showAllProbes ? `仅看本步 (${stepProbes.length})` : `展开全部探针 (${allProbeCandidates.length})`}
                </button>
              )}
              <button
                type="button"
                className="btn primary"
                disabled={probing || selectedProbeIds.size === 0}
                onClick={() => void onRunProbes(Array.from(selectedProbeIds), false)}
              >
                {probing ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                运行勾选探针 ({selectedProbeIds.size})
              </button>
              {allProbeResults.length > 0 && (
                <button
                  type="button"
                  className="btn"
                  disabled={probing || selectedProbeIds.size === 0}
                  onClick={() => void onRunProbes(Array.from(selectedProbeIds), true)}
                  title="跳过本地缓存强制重跑所选探针"
                >
                  <RefreshCw size={12} />强刷
                </button>
              )}
            </div>
          </div>

          <div className="perf-probe-compact-list">
            {visibleProbes.map((cand) => {
              const res = resById.get(cand.id)
              const m = res?.metrics
              const sqlOpen = expandedProbeSql.has(cand.id)
              const isChecked = selectedProbeIds.has(cand.id)
              return (
                <div key={cand.id} className="perf-probe-row-card">
                  <div className="perf-probe-row-head">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => toggleProbe(cand.id)}
                    />
                    <span className="perf-pill sample">{PROBE_KIND_LABELS[cand.probeKind] || cand.probeKind}</span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 600, fontSize: 12.5 }}>
                      <Database size={12} className="muted" />
                      {cand.datasetName}
                    </span>
                    <span className="small muted">({fmtRowsCn(cand.guanRowCount)})</span>
                    {cand.columns.length > 0 && (
                      <code className="perf-code-chip">{cand.columns.join(', ')}</code>
                    )}
                    {showAllProbes && cand.stepName && (
                      <span className="perf-mini-tag">{cand.stepName}</span>
                    )}
                    {cand.tooLargeForAuto && (
                      <span className="perf-pill warn">超 2 亿行 · 请谨慎勾选</span>
                    )}
                    <button
                      type="button"
                      className="perf-inline-toggle"
                      style={{ marginLeft: 'auto' }}
                      onClick={() => toggleProbeSql(cand.id)}
                    >
                      {sqlOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      SQL
                    </button>
                  </div>

                  <div className="small muted" style={{ marginLeft: 22 }}>{cand.reason}</div>

                  {res?.status === 'error' && (
                    <div className="small" style={{ color: '#dc2626', marginLeft: 22, marginTop: 4 }}>
                      <AlertTriangle size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                      探测失败：{res.error}
                    </div>
                  )}

                  {res?.status === 'ok' && m && (
                    <div className="perf-probe-res-box">
                      {cand.probeKind === 'filter_selectivity' ? (
                        <div className="small">
                          总行数 <b>{(m.totalRows ?? 0).toLocaleString()}</b> · 命中 <b>{(m.matchedRows ?? 0).toLocaleString()}</b> · 过滤后留存率{' '}
                          <b style={{ color: (m.selectivity ?? 1) <= 0.2 ? '#16a34a' : '#d97706' }}>
                            {((m.selectivity ?? 0) * 100).toFixed(1)}%
                          </b>
                        </div>
                      ) : (
                        <>
                          <div className="perf-probe-kv-line">
                            <span>总行 <b>{(m.totalRows ?? 0).toLocaleString()}</b></span>
                            <span>去重键 <b>{(m.distinctKeys ?? 0).toLocaleString()}</b></span>
                            <span>
                              均重复{' '}
                              <b style={{ color: (m.avgDup ?? 1) >= 2 ? '#dc2626' : undefined }}>
                                {(m.avgDup ?? 1).toFixed(2)}x
                              </b>
                            </span>
                            <span>
                              最大单键{' '}
                              <b style={{ color: (m.maxDup ?? 0) >= 200 ? '#dc2626' : undefined }}>
                                {(m.maxDup ?? 0).toLocaleString()}
                              </b>
                            </span>
                            <span>
                              NULL 占{' '}
                              <b style={{ color: (m.nullRatio ?? 0) >= 0.15 ? '#dc2626' : undefined }}>
                                {((m.nullRatio ?? 0) * 100).toFixed(1)}%
                              </b>
                            </span>
                            <span>
                              空串占{' '}
                              <b style={{ color: (m.emptyRatio ?? 0) >= 0.15 ? '#d97706' : undefined }}>
                                {((m.emptyRatio ?? 0) * 100).toFixed(1)}%
                              </b>
                            </span>
                          </div>
                          {(m.topKeys?.length ?? 0) > 0 && (
                            <div className="perf-topkeys" style={{ marginTop: 6 }}>
                              {m.topKeys!.map((tk, idx) => {
                                const pct = Math.round(tk.ratio * 1000) / 10
                                const isHot = tk.ratio >= 0.15
                                return (
                                  <div key={idx} className="perf-topkey-row">
                                    <span className="perf-topkey-lbl" title={tk.key}>
                                      {tk.key || '<空字符串>'}
                                    </span>
                                    <div className="perf-topkey-bar">
                                      <div
                                        className={'perf-topkey-fill' + (isHot ? ' hot' : '')}
                                        style={{ width: `${Math.max(2, Math.min(100, pct))}%` }}
                                      />
                                    </div>
                                    <span
                                      className="perf-num"
                                      style={{ color: isHot ? '#dc2626' : 'var(--muted)', fontWeight: isHot ? 650 : 400 }}
                                    >
                                      {tk.count.toLocaleString()} ({pct.toFixed(1)}%)
                                    </span>
                                  </div>
                                )
                              })}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {sqlOpen && <pre className="perf-code" style={{ maxHeight: 180, marginTop: 6 }}>{cand.sql}</pre>}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* 4. On-demand Step SQL & Filtered Step EXPLAIN Plan */}
      <div className="perf-ev-fold-bar">
        {sqlText && (
          <button
            type="button"
            className={'perf-inline-toggle' + (showStepSql ? ' on' : '')}
            onClick={() => setShowStepSql((v) => !v)}
          >
            <Code2 size={12} />
            {showStepSql ? '收起本步完整 SQL' : '查看本步完整 SQL'}
            {showStepSql ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        )}
        {step.plan && step.plan.nodes.length > 0 && (
          <button
            type="button"
            className={'perf-inline-toggle' + (showStepPlan ? ' on' : '')}
            onClick={() => setShowStepPlan((v) => !v)}
          >
            <SplitSquareHorizontal size={12} />
            {showStepPlan ? '收起本步 EXPLAIN 计划树' : `查看本步 EXPLAIN 计划树 (${step.plan.nodes.length} 算子)`}
            {showStepPlan ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        )}
      </div>

      {showStepSql && sqlText && (
        <div className="perf-ev-fold-body">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span className="small muted">本步骤编译/原始 SQL</span>
            <CopyBtn text={sqlText} label="复制 SQL" />
          </div>
          <pre className="perf-code" style={{ maxHeight: 320 }}>{sqlText}</pre>
        </div>
      )}

      {showStepPlan && step.plan && (
        <div className="perf-ev-fold-body">
          {run.mode === 'profile' && (
            <div className="small muted" style={{ marginBottom: 6 }}>
              已自动隔离上游内存缓存子树算子，下方计划树仅反映本步骤自身算子结构。
            </div>
          )}
          <PlanTree plan={step.plan} />
        </div>
      )}
    </section>
  )
}
