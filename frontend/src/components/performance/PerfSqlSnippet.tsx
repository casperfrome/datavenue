import { Check, Code2, Copy } from 'lucide-react'
import { useState } from 'react'
import type { PerfSqlFragment } from '../../api'

interface Props {
  fragment: PerfSqlFragment
  severity?: 'high' | 'medium' | 'info'
  onJumpStep?: () => void
}

export default function PerfSqlSnippet({ fragment, severity = 'high', onJumpStep }: Props) {
  const [copied, setCopied] = useState(false)
  const lines = (fragment.snippet || '').split('\n')
  const hlSet = new Set(fragment.highlightLines || [])

  return (
    <div className="perf-snippet">
      <div className="perf-snippet-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
          <Code2 size={12} />
          {fragment.label}
        </span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {onJumpStep && (
            <button
              type="button"
              className="btn"
              style={{ height: 20, padding: '0 7px', fontSize: 11 }}
              onClick={(e) => {
                e.stopPropagation()
                onJumpStep()
              }}
            >
              定位到步骤
            </button>
          )}
          <button
            type="button"
            className="btn"
            style={{ height: 20, padding: '0 7px', fontSize: 11 }}
            onClick={(e) => {
              e.stopPropagation()
              navigator.clipboard?.writeText(fragment.snippet).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1200)
              })
            }}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? '已复制' : '复制片段'}
          </button>
        </div>
      </div>
      <div className="perf-snippet-code">
        {lines.map((ln, idx) => {
          const lineNo = fragment.contextStartLine + idx
          const isOverflowMarker = ln.startsWith('-- ... (共 ')
          const isHl = !isOverflowMarker && hlSet.has(lineNo)
          return (
            <div
              key={idx}
              className={'perf-snippet-line' + (isHl ? ` hl ${severity}` : '')}
            >
              <span className="perf-snippet-ln">{isOverflowMarker ? '…' : lineNo}</span>
              <span>{ln || ' '}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
