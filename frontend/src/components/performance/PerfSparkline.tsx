import { fmtSec } from './perfFormat'

interface Props {
  values: number[]
  width?: number
  height?: number
  tone?: 'bad' | 'warn' | 'ok' | 'info'
}

export default function PerfSparkline({ values, width = 68, height = 20, tone = 'info' }: Props) {
  if (!values || values.length < 2) {
    return <span className="muted" style={{ fontSize: 10.5 }}>—</span>
  }
  const pad = 2
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = Math.max(max - min, 1)
  const stepX = (width - pad * 2) / Math.max(values.length - 1, 1)

  const pts = values.map((v, i) => {
    const x = pad + i * stepX
    const y = height - pad - ((v - min) / span) * (height - pad * 2)
    return { x, y, v }
  })
  const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const maxPt = pts.reduce((a, b) => (b.v > a.v ? b : a), pts[0])
  const lastPt = pts[pts.length - 1]

  const colorMap: Record<string, string> = {
    bad: '#dc2626',
    warn: '#d97706',
    ok: '#16a34a',
    info: '#2563eb',
  }
  const stroke = colorMap[tone] || '#2563eb'
  const title = `近 ${values.length} 次纯执行趋势：最小 ${fmtSec(min)} · 最高 ${fmtSec(max)} · 最新 ${fmtSec(lastPt.v)}`

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="perf-sparkline"
      aria-label={title}
    >
      <title>{title}</title>
      <path d={d} fill="none" stroke={stroke} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={maxPt.x} cy={maxPt.y} r={2} fill={stroke} />
      <circle cx={lastPt.x} cy={lastPt.y} r={1.8} fill="#fff" stroke={stroke} strokeWidth={1.3} />
    </svg>
  )
}
