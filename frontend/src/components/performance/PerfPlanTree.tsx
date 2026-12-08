import { Check, ChevronDown, ChevronRight, Copy } from 'lucide-react'
import { useState } from 'react'
import type { PerfPlanFormatted, PerfPlanNode } from '../../api'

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
    return <div className="perf-empty-state" style={{ padding: 20 }}>暂无可视化物理计划节点</div>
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
              className={'perf-plan-node' + (node.severity ? ` sev-${node.severity}` : '')}
              style={{ paddingLeft: 8 + Math.min(node.depth, 10) * 16 }}
              onClick={() => hasDetails && toggle(node.index)}
            >
              <span style={{ width: 14, display: 'inline-flex', flex: 'none', color: 'var(--muted)' }}>
                {hasDetails ? (isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : null}
              </span>
              <span className="perf-plan-op">{node.op}</span>
              {node.planId != null && <span className="muted" style={{ fontSize: 10.5 }}>({node.planId})</span>}
              <span className="perf-plan-label">{node.label}</span>
              {node.riskTag && (
                <span className={'perf-pill ' + (node.severity === 'high' ? 'bad' : node.severity === 'medium' ? 'warn' : 'info')}>
                  {node.riskTag}
                </span>
              )}
            </div>
            {isOpen && hasDetails && (
              <div className="perf-plan-details" style={{ marginLeft: 26 + Math.min(node.depth, 10) * 16 }}>
                {node.details.map((d, i) => (
                  <div key={i}>{d}</div>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
