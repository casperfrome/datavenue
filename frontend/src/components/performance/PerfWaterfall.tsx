import { ArrowDownWideNarrow, Flame, ListOrdered } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PerfDiagnostic, PerfStepDelta, PerfStepResult } from '../../api'
import { fmtBytes, fmtMs, heatClass } from './perfFormat'

interface Props {
  mode: 'explain' | 'profile'
  steps: PerfStepResult[]
  diagsByStep: Map<string, PerfDiagnostic[]>
  stepDeltas: PerfStepDelta[]
  selectedStepId: string | null
  onSelectStep: (stepId: string) => void
}

export default function PerfWaterfall({
  mode,
  steps,
  diagsByStep,
  stepDeltas,
  selectedStepId,
  onSelectStep,
}: Props) {
  const [sortMode, setSortMode] = useState<'seq' | 'cost'>('cost')

  const deltaById = useMemo(() => {
    const m = new Map<string, PerfStepDelta>()
    for (const d of stepDeltas || []) {
      if (d.stepId) m.set(d.stepId, d)
    }
    return m
  }, [stepDeltas])

  // Identify Top-N steps covering >= 80% of total cost/time
  const top80Ids = useMemo(() => {
    const ranked = [...steps].sort((a, b) => (b.sharePct || 0) - (a.sharePct || 0))
    const picked = new Set<string>()
    let acc = 0
    for (const st of ranked) {
      if ((st.sharePct || 0) <= 0) continue
      picked.add(st.id)
      acc += st.sharePct || 0
      if (acc >= 80 || picked.size >= 4) break
    }
    return { set: picked, sumPct: Math.min(100, Math.round(acc)) }
  }, [steps])

  const ordered = useMemo(() => {
    if (sortMode === 'seq') return [...steps].sort((a, b) => a.seq - b.seq)
    return [...steps].sort((a, b) => (b.sharePct || 0) - (a.sharePct || 0) || a.seq - b.seq)
  }, [steps, sortMode])

  const maxShare = useMemo(
    () => Math.max(...steps.map((s) => s.sharePct || 0), 1),
    [steps],
  )

  if (steps.length === 0) {
    return (
      <div className="perf-card perf-empty-state" style={{ padding: 28 }}>
        <div className="small muted">该 ETL 无计算步骤可展示</div>
      </div>
    )
  }

  return (
    <section className="perf-waterfall-card">
      <div className="perf-wf-head">
        <div className="perf-wf-title">
          <Flame size={15} color="#dc2626" />
          <span>步骤{mode === 'profile' ? '实测耗时' : '估算代价'}瀑布图</span>
          {top80Ids.set.size > 0 && (
            <span className="perf-wf-sub">
              前 <b>{top80Ids.set.size}</b> 个热点步骤占整体 <b>{top80Ids.sumPct}%</b> · 点击任意步骤查看原因与改法
            </span>
          )}
        </div>

        <div className="perf-seg-group">
          <button
            type="button"
            className={'perf-seg-btn' + (sortMode === 'cost' ? ' on' : '')}
            onClick={() => setSortMode('cost')}
          >
            <ArrowDownWideNarrow size={11} />按最重排
          </button>
          <button
            type="button"
            className={'perf-seg-btn' + (sortMode === 'seq' ? ' on' : '')}
            onClick={() => setSortMode('seq')}
          >
            <ListOrdered size={11} />按执行序
          </button>
        </div>
      </div>

      <div className="perf-wf-list">
        {ordered.map((st) => {
          const isSelected = st.id === selectedStepId
          const isHot = top80Ids.set.has(st.id)
          const diags = diagsByStep.get(st.id) || []
          const highCnt = diags.filter((d) => d.severity === 'high').length
          const medCnt = diags.filter((d) => d.severity === 'medium').length
          const barPct = Math.max(2, Math.min(100, ((st.sharePct || 0) / maxShare) * 100))
          const heat = heatClass(st.sharePct || 0)
          const delta = deltaById.get(st.id)

          const hasError = Boolean(st.error || st.plan?.planError)
          const fanout = mode === 'profile' && st.rowRatio != null && st.rowRatio >= 2 && (st.outputRows || 0) >= 500
          const skewed = mode === 'profile' && (st.maxSkewRatio || 1) >= 3 && (st.maxTaskDurationMs || 0) >= 300
          const spilled = mode === 'profile' && ((st.diskBytesSpilled || 0) > 0 || (st.memoryBytesSpilled || 0) > 50 * 1024 * 1024)
          const bigShuf = mode === 'profile' && (st.shuffleWriteBytes || 0) >= 10 * 1024 * 1024

          // Diff overlay label
          let diffChip: { text: string; tone: 'good' | 'bad' } | null = null
          if (delta) {
            if (mode === 'profile' && delta.durationDeltaPct != null && Math.abs(delta.durationDeltaPct) >= 10) {
              diffChip = {
                text: `${delta.durationDeltaPct > 0 ? '+' : ''}${Math.round(delta.durationDeltaPct)}%`,
                tone: delta.durationDeltaPct < 0 ? 'good' : 'bad',
              }
            } else if (Math.abs(delta.shareDeltaPct) >= 5) {
              diffChip = {
                text: `占比 ${delta.shareDeltaPct > 0 ? '+' : ''}${delta.shareDeltaPct.toFixed(0)}pp`,
                tone: delta.shareDeltaPct < 0 ? 'good' : 'bad',
              }
            }
          }

          return (
            <button
              key={st.id}
              type="button"
              className={'perf-wf-row' + (isSelected ? ' on' : '') + (isHot ? ' hot-top' : '') + (hasError ? ' err' : '')}
              onClick={() => onSelectStep(st.id)}
            >
              <div className="perf-wf-label">
                <span className="perf-wf-seq">#{st.seq}</span>
                <span className="perf-wf-name" title={`${st.name}（${st.typeLabel}）`}>
                  {st.name}
                </span>
                <span className="perf-wf-type">{st.typeLabel}</span>
              </div>

              <div className="perf-wf-bar-wrap">
                <div className="perf-wf-track">
                  <div
                    className={'perf-wf-fill ' + (hasError ? 'err' : heat)}
                    style={{ width: `${barPct}%` }}
                  />
                </div>
                <span className="perf-wf-metric">
                  {mode === 'profile' && st.durationMs != null ? (
                    <>
                      <b>{fmtMs(st.durationMs)}</b>
                      <span className="muted"> ({(st.sharePct || 0).toFixed(1)}%)</span>
                    </>
                  ) : (
                    <b>{(st.sharePct || 0).toFixed(1)}%</b>
                  )}
                </span>
              </div>

              <div className="perf-wf-badges">
                {hasError && <span className="perf-mini-tag bad">解析失败</span>}
                {fanout && <span className="perf-mini-tag bad">膨胀 {st.rowRatio!.toFixed(1)}x</span>}
                {skewed && <span className="perf-mini-tag bad">倾斜 {st.maxSkewRatio.toFixed(1)}x</span>}
                {spilled && <span className="perf-mini-tag warn">Spill</span>}
                {bigShuf && <span className="perf-mini-tag">Shuffle {fmtBytes(st.shuffleWriteBytes)}</span>}
                {highCnt > 0 && <span className="perf-mini-tag bad">高危 {highCnt}</span>}
                {highCnt === 0 && medCnt > 0 && <span className="perf-mini-tag warn">警 {medCnt}</span>}
                {diffChip && (
                  <span className={'perf-mini-tag ' + (diffChip.tone === 'good' ? 'ok' : 'bad')} title="较上一次分析报告变化">
                    {diffChip.text}
                  </span>
                )}
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )
}
