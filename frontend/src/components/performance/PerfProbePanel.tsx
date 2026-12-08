import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Loader2,
  Play,
  Radar,
  RefreshCw,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { PerfProbeCandidate, PerfProbeResult } from '../../api'

function fmtRowsCn(n: number | null | undefined): string {
  if (n == null) return '—'
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿行`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万行`
  return `${n.toLocaleString()} 行`
}

const KIND_LABELS: Record<string, string> = {
  join_key_health: '关联键重复/倾斜',
  window_skew: '窗口键倾斜',
  filter_selectivity: '过滤选择率',
}

interface Props {
  candidates: PerfProbeCandidate[]
  results: PerfProbeResult[]
  running: boolean
  onRunProbes: (probeIds: string[], forceRefresh: boolean) => Promise<void>
}

export default function PerfProbePanel({ candidates, results, running, onRunProbes }: Props) {
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(candidates.filter((c) => c.defaultSelected).map((c) => c.id)),
  )
  const [expandedSql, setExpandedSql] = useState<Set<string>>(() => new Set())

  const resById = useMemo(() => new Map(results.map((r) => [r.id, r])), [results])

  if (candidates.length === 0) {
    return (
      <div className="perf-empty-state">
        <Radar size={28} className="muted" />
        <div style={{ fontWeight: 600, color: 'var(--text)' }}>当前 ETL 暂无需要线上探测的大表键或过滤条件</div>
        <div className="small">仅当上游存在 ≥ 10 万行观远输入表并涉及大表关联键、窗口分区键或单表 WHERE 条件时，自动生成只读轻探针。</div>
      </div>
    )
  }

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) {
        if (next.size >= 8) return prev
        next.add(id)
      }
      return next
    })
  }

  const toggleSql = (id: string) => {
    setExpandedSql((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  const selectedIds = Array.from(selected)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="perf-notice info" style={{ alignItems: 'flex-start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ fontWeight: 600 }}>
            观远线上只读轻探针（P1）：无需拉取千万级明细，直接在线上表跑单趟聚合 SQL 实锤多对多发散、NULL 倾斜与真实过滤率
          </div>
          <div className="small">
            严格只读 SELECT 聚合（最多返回 5 行，单条超时 45s、单次最多勾选 8 条，按表+键+版本自动缓存）；运行后将自动回写当前报告并重算健康分与诊断清单。
          </div>
        </div>
        <div className="perf-actions" style={{ flex: 'none' }}>
          <button
            type="button"
            className="btn primary"
            disabled={running || selectedIds.length === 0}
            onClick={() => void onRunProbes(selectedIds, false)}
          >
            {running ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
            {running ? '探测中…' : `运行选中探针 (${selectedIds.length})`}
          </button>
          {results.length > 0 && (
            <button
              type="button"
              className="btn"
              disabled={running || selectedIds.length === 0}
              title="忽略缓存重新向观远执行选中探针"
              onClick={() => void onRunProbes(selectedIds, true)}
            >
              <RefreshCw size={12} />强刷
            </button>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {candidates.map((cand) => {
          const isChecked = selected.has(cand.id)
          const res = resById.get(cand.id)
          const sqlOpen = expandedSql.has(cand.id)
          const m = res?.metrics

          return (
            <div key={cand.id} className={'perf-probe-card' + (isChecked ? ' checked' : '')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <input
                  type="checkbox"
                  checked={isChecked}
                  disabled={running}
                  onChange={() => toggleSelect(cand.id)}
                />
                <span className="perf-pill sample">{KIND_LABELS[cand.probeKind] || cand.probeKind}</span>
                <strong style={{ fontSize: 13 }}>{cand.datasetName}</strong>
                <span className="perf-pill muted">
                  <Database size={10} />
                  {fmtRowsCn(cand.guanRowCount)}
                </span>
                {cand.columns.length > 0 && (
                  <span className="perf-pill muted">键：{cand.columns.join(', ')}</span>
                )}
                <span className="perf-pill muted">{cand.stepName}</span>
                {cand.tooLargeForAuto && (
                  <span className="perf-pill warn" title="超过 2 亿行默认不勾选，可按需手动勾选">超 2 亿行</span>
                )}
                <span className="grow" />
                {res && res.status === 'ok' && (
                  <span className="perf-pill ok">
                    <CheckCircle2 size={10} />
                    已实测{res.cached ? '（缓存）' : ` · ${(res.elapsedMs / 1000).toFixed(1)}s`}
                  </span>
                )}
                {res && res.status === 'error' && (
                  <span className="perf-pill bad">
                    <AlertTriangle size={10} />探测失败
                  </span>
                )}
                <button
                  type="button"
                  className="btn"
                  style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                  onClick={() => toggleSql(cand.id)}
                >
                  {sqlOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  探测 SQL
                </button>
              </div>

              <div className="small muted">{cand.reason}</div>

              {res && res.status === 'error' && (
                <div className="perf-notice err" style={{ fontSize: 12 }}>
                  <span>{res.error || '探测失败'}</span>
                </div>
              )}

              {res && res.status === 'ok' && m && cand.probeKind === 'filter_selectivity' && (
                <div className="perf-probe-metrics">
                  <span>全表行数：<b>{(m.totalRows ?? 0).toLocaleString()}</b></span>
                  <span>过滤后剩余：<b>{(m.matchedRows ?? 0).toLocaleString()}</b></span>
                  <span>
                    真实过滤选择率：
                    <b style={{ color: (m.selectivity ?? 0) >= 0.7 ? '#d97706' : '#16a34a' }}>
                      {((m.selectivity ?? 0) * 100).toFixed(1)}%
                    </b>
                  </span>
                </div>
              )}

              {res && res.status === 'ok' && m && cand.probeKind !== 'filter_selectivity' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="perf-probe-metrics">
                    <span>总行数：<b>{(m.totalRows ?? 0).toLocaleString()}</b></span>
                    <span>去重键数：<b>{(m.distinctKeys ?? 0).toLocaleString()}</b></span>
                    <span>
                      均值重复：
                      <b style={{ color: (m.avgDup ?? 1) >= 2 ? '#dc2626' : undefined }}>
                        {(m.avgDup ?? 1).toFixed(2)}x
                      </b>
                    </span>
                    <span>
                      最大单键重复：
                      <b style={{ color: (m.maxDup ?? 0) >= 200 ? '#dc2626' : undefined }}>
                        {(m.maxDup ?? 0).toLocaleString()} 行
                      </b>
                    </span>
                    <span>
                      NULL 占比：
                      <b style={{ color: (m.nullRatio ?? 0) >= 0.15 ? '#dc2626' : undefined }}>
                        {((m.nullRatio ?? 0) * 100).toFixed(1)}%
                      </b>
                    </span>
                    <span>
                      空串占比：
                      <b style={{ color: (m.emptyRatio ?? 0) >= 0.15 ? '#d97706' : undefined }}>
                        {((m.emptyRatio ?? 0) * 100).toFixed(1)}%
                      </b>
                    </span>
                  </div>
                  {(m.topKeys?.length ?? 0) > 0 && (
                    <div className="perf-topkeys">
                      <div className="muted" style={{ fontWeight: 600 }}>Top-5 热点键分布：</div>
                      {m.topKeys!.map((tk, idx) => {
                        const pct = Math.round(tk.ratio * 1000) / 10
                        const isHot = tk.ratio >= 0.15
                        return (
                          <div key={idx} className="perf-topkey-row">
                            <span style={{ minWidth: 150, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--mono)' }} title={tk.key}>
                              {tk.key || '<空字符串>'}
                            </span>
                            <div className="perf-topkey-bar">
                              <div className={'perf-topkey-fill' + (isHot ? ' hot' : '')} style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
                            </div>
                            <span style={{ fontVariantNumeric: 'tabular-nums', color: isHot ? '#dc2626' : 'var(--muted)', fontWeight: isHot ? 650 : 400 }}>
                              {tk.count.toLocaleString()} 行 ({pct.toFixed(1)}%)
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {sqlOpen && <pre className="perf-code" style={{ maxHeight: 200 }}>{cand.sql}</pre>}
            </div>
          )
        })}
      </div>
    </div>
  )
}
