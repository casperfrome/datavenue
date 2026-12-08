import { useEffect, useRef } from 'react'
import { Maximize2, Minus, Plus, Scan } from 'lucide-react'
import { IconButton, SvgIconButton } from './Tooltip'
import { clip } from '../text'
import { useZoomPan } from '../zoomPan'

export interface GraphNode {
  id: string
  label: string
  column: string
  dsId?: string
  kind: 'target' | 'dataset' | 'table'
  expandable: boolean
  expanded: boolean
}

/** `from` is a field that `to` is derived from, through one ETL (or 取数 SQL) named by `via`. */
export interface GraphEdge {
  from: string
  to: string
  via: string
  kind: string
}

interface Props {
  nodes: GraphNode[]
  edges: GraphEdge[]
  root: string
  onToggle: (dsId: string) => void
  onOpen: (dsId: string) => void
  /** Zoom controls, ⌘ + wheel zoom and drag-to-pan, for the enlarged view. */
  zoomable?: boolean
  /** Shows a button that opens the graph enlarged. */
  onEnlarge?: () => void
}

const W = 168, H = 40, GAP = 40, VGAP = 10, PAD = 12
const EDGE_KINDS: Record<string, string> = { direct: '直取', rename: '改名', expr: '计算', agg: '聚合' }

/** Sources on the left, the field on the right: each column is one more ETL away from it. */
function layout(nodes: GraphNode[], edges: GraphEdge[], root: string) {
  const depth = new Map<string, number>([[root, 0]])
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false
    for (const e of edges) {
      const d = depth.get(e.to)
      if (d == null || d + 1 > 30) continue
      if ((depth.get(e.from) ?? -1) < d + 1) {
        depth.set(e.from, d + 1)
        changed = true
      }
    }
    if (!changed) break
  }
  const max = Math.max(0, ...depth.values())
  const cols: string[][] = Array.from({ length: max + 1 }, () => [])
  for (const n of nodes) cols[depth.get(n.id) ?? 0].push(n.id)
  // Order each column by where its fields feed into the column before, so edges cross less.
  const row = new Map<string, number>(cols[0].map((id, i) => [id, i]))
  for (let d = 1; d <= max; d++) {
    const at = (id: string) => {
      const ys = edges.filter((e) => e.from === id && row.has(e.to)).map((e) => row.get(e.to)!)
      return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0
    }
    const order = cols[d].map((id, i) => ({ id, i, y: at(id) })).sort((a, b) => a.y - b.y || a.i - b.i)
    cols[d] = order.map((o) => o.id)
    cols[d].forEach((id, i) => row.set(id, i))
  }
  const tallest = Math.max(...cols.map((c) => c.length))
  const pos = new Map<string, { x: number; y: number }>()
  cols.forEach((c, d) => {
    const offset = ((tallest - c.length) * (H + VGAP)) / 2
    c.forEach((id, i) => pos.set(id, { x: PAD + (max - d) * (W + GAP), y: PAD + offset + i * (H + VGAP) }))
  })
  return { pos, width: PAD * 2 + (max + 1) * W + max * GAP, height: PAD * 2 + tallest * (H + VGAP) - VGAP }
}

export default function LineageGraph({ nodes, edges, root, onToggle, onOpen, zoomable = false, onEnlarge }: Props) {
  const { pos, width, height } = layout(nodes, edges, root)
  const box = useRef<HTMLDivElement>(null)
  const { zoom, step, fit, onMouseDown } = useZoomPan(box, { width, height }, '.lnode, .ledge-hit, .ledge', zoomable)
  const prevRef = useRef<{ root: string; width: number } | null>(null)

  // Start at the root field on the right; when expanding upstreams leftward, preserve current view position.
  useEffect(() => {
    const el = box.current
    if (!el) return
    const prev = prevRef.current
    if (!prev || prev.root !== root) {
      el.scrollLeft = el.scrollWidth
    } else if (width !== prev.width) {
      el.scrollLeft = Math.max(0, el.scrollLeft + (width - prev.width) * zoom)
    }
    prevRef.current = { root, width }
  }, [root, width, zoom])

  return (
    <div className={'lgraph' + (zoomable ? ' zoomable' : '')}>
      <div className="lgraph-canvas">
        {onEnlarge && (
          <IconButton className="icon-btn lgraph-enlarge" label="放大查看" onClick={onEnlarge}><Maximize2 size={13} /></IconButton>
        )}
        <div className="lgraph-scroll" ref={box} onMouseDown={onMouseDown}>
          <svg width={width * zoom} height={height * zoom}>
            <g transform={`scale(${zoom})`}>
              {edges.map((e) => {
                const a = pos.get(e.from), b = pos.get(e.to)
                if (!a || !b) return null
                const x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x, y2 = b.y + H / 2, mx = (x1 + x2) / 2
                const d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`
                const tip = `${e.via} · ${EDGE_KINDS[e.kind] ?? e.kind}`
                return (
                  <g key={e.from + '>' + e.to}>
                    <path className={'ledge e-' + e.kind} d={d} />
                    <path className="ledge-hit" d={d}><title>{tip}</title></path>
                  </g>
                )
              })}
              {nodes.map((n) => {
                const p = pos.get(n.id)
                if (!p) return null
                const toggle = n.kind !== 'target' && n.dsId && (n.expandable || n.expanded)
                return (
                  <g key={n.id} transform={`translate(${p.x},${p.y})`} className={'lnode n-' + n.kind + (n.dsId ? ' clickable' : '')}
                    onClick={() => n.dsId && n.kind !== 'target' && onOpen(n.dsId)}>
                    <title>{`${n.label}\n${n.column}${n.dsId && n.kind !== 'target' ? '\n点击打开数据集' : ''}`}</title>
                    <rect width={W} height={H} rx={6} />
                    <text x={10} y={15} className="lnode-ds">{clip(n.label, 25)}</text>
                    <text x={10} y={31} className="lnode-col">{clip(n.column, 23)}</text>
                    {toggle && (
                      <SvgIconButton className="lnode-toggle" transform={`translate(0,${H / 2})`}
                        label={n.expanded ? '收起上游' : '展开上游'} onActivate={() => onToggle(n.dsId!)}>
                        <circle r={7} />
                        <path d={n.expanded ? 'M-3.5,0 H3.5' : 'M-3.5,0 H3.5 M0,-3.5 V3.5'} />
                      </SvgIconButton>
                    )}
                  </g>
                )
              })}
            </g>
          </svg>
        </div>
        {zoomable && (
          <div className="mgraph-zoom">
            <IconButton className="icon-btn" label="缩小" onClick={() => step(-0.1)}><Minus size={13} /></IconButton>
            <span className="small muted num">{Math.round(zoom * 100)}%</span>
            <IconButton className="icon-btn" label="放大" onClick={() => step(0.1)}><Plus size={13} /></IconButton>
            <IconButton className="icon-btn" label="适应画布" onClick={fit}><Scan size={13} /></IconButton>
          </div>
        )}
      </div>
      <div className="lgraph-legend muted small">
        {Object.entries(EDGE_KINDS).map(([k, v]) => <span key={k}><i className={'e-' + k} />{v}</span>)}
        <span>悬停连线查看经过的 ETL · 左侧 ⊕ 展开上游{zoomable && ' · 拖动画布平移 · ⌘ 滚轮或双指捏合缩放'}</span>
      </div>
    </div>
  )
}
