import { IconButton, SvgIconButton } from './Tooltip'
import { KeyRound, Minus, Plus, Scan } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { layerClass, type GEdge, type GNode } from '../models'
import { clip, displayWidth } from '../text'
import { useZoomPan } from '../zoomPan'

interface Props {
  nodes: GNode[]
  edges: GEdge[]
  expanded: Set<string>
  onToggle: (key: string) => void
  /** Show or hide a node's own upstreams from the Guandata lineage. */
  onToggleUp: (key: string) => void
  onRetryCols?: (dsId: string) => void
  selected: string | null
  onPick: (n: GNode, e: React.MouseEvent) => void
}

const W = 230, HEAD = 46, ROW = 20, GAP = 90, VGAP = 18, PAD = 44

const isOpen = (n: GNode, expanded: Set<string>) => expanded.has(n.key)
const nodeHeight = (n: GNode, expanded: Set<string>) =>
  isOpen(n, expanded) ? HEAD + Math.max(1, n.fields?.length ?? 1) * ROW + 6 : HEAD

const rowOf = (n: GNode, col: string) => {
  const c = col.toLowerCase()
  return n.fields?.findIndex((f) => f.name.toLowerCase() === c) ?? -1
}

/**
 * Upstreams on the left: each column is the longest chain of models from a source. Columns are ordered to cross less,
 * then each node sits level with what it reads (the mapped field rows of an expanded upstream), pushed down to not overlap.
 */
function layout(nodes: GNode[], edges: GEdge[], expanded: Set<string>) {
  const depth = new Map(nodes.map((n) => [n.key, 0]))
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false
    for (const e of edges) {
      const d = (depth.get(e.from) ?? 0) + 1
      if (depth.has(e.to) && depth.get(e.to)! < d) { depth.set(e.to, d); changed = true }
    }
    if (!changed) break
  }
  const max = Math.max(0, ...depth.values())
  const cols: GNode[][] = Array.from({ length: max + 1 }, () => [])
  for (const n of nodes) cols[depth.get(n.key)!].push(n)
  const h = new Map(nodes.map((n) => [n.key, nodeHeight(n, expanded)]))
  const y = new Map<string, number>()
  const stack = (c: GNode[]) => {
    let at = PAD
    for (const n of c) { y.set(n.key, at); at += h.get(n.key)! + VGAP }
  }
  cols.forEach(stack)
  const mid = (k: string) => y.get(k)! + h.get(k)! / 2
  const reorder = (d: number, near: (n: GNode) => string[]) => {
    const at = (n: GNode) => { const ks = near(n); return ks.length ? ks.reduce((a, k) => a + mid(k), 0) / ks.length : Infinity }
    cols[d] = cols[d].map((n, i) => ({ n, i, y: at(n) })).sort((a, b) => a.y - b.y || a.i - b.i).map((o) => o.n)
    stack(cols[d])
  }
  const ups = (n: GNode) => edges.filter((e) => e.to === n.key).map((e) => e.from)
  const downs = (n: GNode) => edges.filter((e) => e.from === n.key).map((e) => e.to)
  for (let d = 1; d <= max; d++) reorder(d, ups)
  for (let d = max - 1; d >= 0; d--) reorder(d, downs)
  for (let d = 1; d <= max; d++) reorder(d, ups)

  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const inputs = (n: GNode) => edges.filter((e) => e.to === n.key).flatMap((e) => {
    const u = byKey.get(e.from)!, top = y.get(e.from)!
    const rows = isOpen(u, expanded) ? e.cols.map(([c]) => rowOf(u, c)).filter((i) => i >= 0) : []
    return rows.length ? rows.map((i) => top + HEAD + i * ROW + ROW / 2) : [top + HEAD / 2]
  })
  for (let d = 1; d <= max; d++) {
    let floor = PAD
    for (const n of cols[d]) {
      const ys = inputs(n), hn = h.get(n.key)!
      const at = Math.max(floor, ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length - hn / 2 : floor)
      y.set(n.key, at)
      floor = at + hn + VGAP
    }
  }
  const pos = new Map(nodes.map((n) => [n.key, { x: PAD + depth.get(n.key)! * (W + GAP), y: y.get(n.key)!, h: h.get(n.key)! }]))
  const bottom = Math.max(...[...pos.values()].map((p) => p.y + p.h))
  return { pos, width: PAD * 2 + (max + 1) * W + max * GAP, height: bottom + PAD }
}

const fkey = (node: string, col: string) => node + '|' + col.toLowerCase()
const pairKey = (e: GEdge, a: string, b: string) => `${e.from}>${e.to}@${a.toLowerCase()}>${b.toLowerCase()}`

export default function ModelGraph({ nodes, edges, expanded, onToggle, onToggleUp, onRetryCols, selected, onPick }: Props) {
  const { pos, width, height } = useMemo(() => layout(nodes, edges, expanded), [nodes, edges, expanded])
  const box = useRef<HTMLDivElement>(null)
  const view = useZoomPan(box, { width, height }, '.mnode, .medge-hit')
  const { zoom } = view
  const [hover, setHover] = useState<string | null>(null)
  // The line clicked to stand out, with its whole field chain unless double-clicked; click empty canvas / Esc / right-click clears it.
  const [picked, setPicked] = useState<{ seeds: string[]; only: boolean } | null>(null)
  const downPos = useRef<{ x: number; y: number } | null>(null)
  const byKey = useMemo(() => new Map(nodes.map((n) => [n.key, n])), [nodes])

  // The column pairs drawn red: the picked ones, then everything upstream of their sources and downstream of their
  // targets, which leaves out side branches. Worked out from the edges, so a level opened later joins the chain.
  const red = useMemo(() => {
    const out = new Set(picked?.seeds)
    if (!picked || picked.only) return out
    const ends = new Map<string, [string, string]>()
    const into = new Map<string, [string, string][]>(), outOf = new Map<string, [string, string][]>()
    for (const e of edges) {
      for (const [a, b] of e.cols) {
        const pair = pairKey(e, a, b), fa = fkey(e.from, a), fb = fkey(e.to, b)
        ends.set(pair, [fa, fb])
        into.set(fb, [...(into.get(fb) ?? []), [pair, fa]])
        outOf.set(fa, [...(outOf.get(fa) ?? []), [pair, fb]])
      }
    }
    const walk = (starts: string[], next: Map<string, [string, string][]>) => {
      const seen = new Set(starts), queue = [...starts]
      while (queue.length) {
        for (const [pair, f] of next.get(queue.shift()!) ?? []) {
          out.add(pair)
          if (!seen.has(f)) { seen.add(f); queue.push(f) }
        }
      }
    }
    const seeds = picked.seeds.flatMap((s) => ends.get(s) ?? [])
    walk(seeds.filter((_, i) => i % 2 === 0), into)
    walk(seeds.filter((_, i) => i % 2 === 1), outOf)
    return out
  }, [picked, edges])

  // Every field reachable from the hovered one, both ways, through the configured field sources.
  const lit = useMemo(() => {
    const out = new Set<string>()
    if (!hover) return out
    const up = new Map<string, string[]>(), down = new Map<string, string[]>()
    for (const e of edges) {
      for (const [a, b] of e.cols) {
        const fa = fkey(e.from, a), fb = fkey(e.to, b)
        up.set(fb, [...(up.get(fb) ?? []), fa])
        down.set(fa, [...(down.get(fa) ?? []), fb])
      }
    }
    for (const dir of [up, down]) {
      const queue = [hover]
      while (queue.length) {
        const k = queue.shift()!
        out.add(k)
        for (const next of dir.get(k) ?? []) if (!out.has(next)) queue.push(next)
      }
    }
    return out
  }, [hover, edges])

  // Bring a node picked elsewhere (the sidebar) into view, once per selection rather than on every relayout.
  const scrolledTo = useRef<string | null>(null)
  useEffect(() => {
    if (!selected) { scrolledTo.current = null; return }
    const p = pos.get(selected)
    const el = box.current
    if (!p || !el || scrolledTo.current === selected) return
    scrolledTo.current = selected
    const x = p.x * zoom, y = p.y * zoom
    if (x < el.scrollLeft || x + W * zoom > el.scrollLeft + el.clientWidth || y < el.scrollTop || y + HEAD * zoom > el.scrollTop + el.clientHeight) {
      el.scrollTo({ left: x - el.clientWidth / 2 + (W * zoom) / 2, top: y - el.clientHeight / 3, behavior: 'smooth' })
    }
  }, [selected, pos, zoom])

  const { fit, step, onMouseDown: pan } = view

  /** Where an edge meets a node: the field row when the node is expanded and has the field, else the header. */
  const anchor = (key: string, col: string | null) => {
    const n = byKey.get(key)!, p = pos.get(key)!
    const i = col != null && isOpen(n, expanded) ? rowOf(n, col) : -1
    return { y: i >= 0 ? p.y + HEAD + i * ROW + ROW / 2 : p.y + HEAD / 2, field: i >= 0 }
  }

  const isLit = (k: string) => lit.has(k)
  // `pairs` names a line by the column pairs it draws, which stay put when nodes open or close.
  const paths: { id: string; pairs: string[]; d: string; field: boolean; lit: boolean; near: boolean; title: string }[] = []
  for (const e of edges) {
    const a = pos.get(e.from), b = pos.get(e.to)
    if (!a || !b) continue
    const x1 = a.x + W, x2 = b.x, mx = (x1 + x2) / 2
    const near = selected === e.from || selected === e.to
    const curve = (y1: number, y2: number) => `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`
    const names = `${byKey.get(e.from)!.title} → ${byKey.get(e.to)!.title}`
    const open = isOpen(byKey.get(e.from)!, expanded) || isOpen(byKey.get(e.to)!, expanded)
    if (!e.cols.length || !open) {
      const lit = e.cols.some(([ca, cb]) => isLit(fkey(e.from, ca)) && isLit(fkey(e.to, cb)))
      const pairs = e.cols.length ? e.cols.map(([ca, cb]) => pairKey(e, ca, cb)) : [e.from + '>' + e.to]
      paths.push({ id: e.from + '>' + e.to, pairs, d: curve(a.y + HEAD / 2, b.y + HEAD / 2), field: false, lit, near,
        title: names + (e.cols.length ? `\n${e.cols.length} 个字段映射，展开节点查看` : '\n未配置字段映射') })
      continue
    }
    const seen = new Map<string, number>()
    for (const [ca, cb] of e.cols) {
      const p1 = anchor(e.from, ca), p2 = anchor(e.to, cb)
      const id = `${e.from}>${e.to}@${p1.y}:${p2.y}`
      const lit = isLit(fkey(e.from, ca)) && isLit(fkey(e.to, cb))
      const at = seen.get(id)
      if (at != null) {
        paths[at].lit ||= lit
        paths[at].pairs.push(pairKey(e, ca, cb))
        paths[at].title += `\n${ca} → ${cb}`
        continue
      }
      seen.set(id, paths.length)
      paths.push({ id, pairs: [pairKey(e, ca, cb)], d: curve(p1.y, p2.y), field: p1.field || p2.field, lit, near, title: `${names}\n${ca} → ${cb}` })
    }
  }
  const isRed = (p: (typeof paths)[number]) => p.pairs.some((k) => red.has(k))
  // Highlighted lines last, so they draw on top; the picked ones above all.
  const rank = (p: (typeof paths)[number]) => (isRed(p) ? 2 : Number(p.lit || p.near))
  paths.sort((p, q) => rank(p) - rank(q))
  const hasPick = paths.some(isRed)

  useEffect(() => {
    if (!hasPick) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPicked(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hasPick])

  const sameSeeds = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])

  return (
    <div className={'mgraph' + (hasPick ? ' has-pick' : '')}>
      <div className="mgraph-canvas">
        <div
          className="mgraph-scroll"
          ref={box}
          onMouseDown={(e) => {
            downPos.current = { x: e.clientX, y: e.clientY }
            pan(e)
          }}
          onClick={(e) => {
            if (!hasPick) return
            if ((e.target as Element).closest('.mnode, .medge-hit')) return
            const d = downPos.current
            if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) setPicked(null)
          }}
          onContextMenu={(e) => { if (hasPick) { e.preventDefault(); setPicked(null) } }}
        >
          <svg width={width * zoom} height={height * zoom}>
            <g transform={`scale(${zoom})`}>
              {paths.map((p) => (
                <g key={p.id}>
                  <path d={p.d} className={'medge' + (p.field ? ' field' : '') + (isRed(p) ? ' picked'
                    : (p.lit ? ' lit' : p.near ? ' near' : '') + (hover && !hasPick && !p.lit ? ' dim' : ''))} />
                  <path
                    d={p.d}
                    className="medge-hit"
                    onClick={() => setPicked((cur) => (cur && !cur.only && sameSeeds(cur.seeds, p.pairs) ? null : { seeds: p.pairs, only: false }))}
                    onDoubleClick={() => setPicked({ seeds: p.pairs, only: true })}
                  >
                    <title>{p.title}</title>
                  </path>
                </g>
              ))}
              {nodes.map((n) => {
                const p = pos.get(n.key)!
                const open = isOpen(n, expanded)
                const layerText = n.layer ? clip(n.layer, 6) : ''
                const layerW = layerText ? displayWidth(layerText) * 6.2 + 8 : 0
                return (
                  <g key={n.key} transform={`translate(${p.x},${p.y})`}
                    className={'mnode n-' + n.kind + (selected === n.key ? ' sel' : '') + (n.faded ? ' faded' : '')}>
                    <rect className="mnode-box" width={W} height={p.h} rx={6} />
                    <rect className={'mnode-bar ' + (n.layer ? layerClass(n.layer) : 'layer-none')} width={4} height={p.h} rx={2} />
                    <g className="mnode-head" onClick={(e) => onPick(n, e)}>
                      <title>{`${n.title}\n${n.sub}${n.dsId ? '\n⌘+点击在观远中打开' : ''}`}</title>
                      <rect width={W} height={HEAD} fill="transparent" />
                      <text x={14} y={19} className="mnode-title">{clip(n.title, n.layer ? 19 : 26)}</text>
                      <text x={14} y={36} className="mnode-sub">{clip(n.sub, 28)}</text>
                      {layerText && (
                        <g transform={`translate(${W - 26 - layerW},11)`}>
                          <rect className={'mnode-layer ' + layerClass(n.layer)} width={layerW} height={15} rx={3} />
                          <text x={4} y={11} className="mnode-layer-text">{layerText}</text>
                        </g>
                      )}
                    </g>
                    <SvgIconButton className="mnode-toggle" transform={`translate(${W - 14},${HEAD / 2})`}
                      label={open ? '收起字段' : '展开字段'} onActivate={() => onToggle(n.key)}>
                      <circle r={8} />
                      <path d={open ? 'M-3.5,-1.5 L0,2 L3.5,-1.5' : 'M-1.5,-3.5 L2,0 L-1.5,3.5'} />
                    </SvgIconButton>
                    {n.upCount > 0 && (() => {
                      const bw = n.upOpen ? 18 : 12 + String(n.upCount).length * 7
                      return (
                        <SvgIconButton className={'mnode-up' + (n.upOpen ? ' on' : '')} transform={`translate(${-bw - 4},${HEAD / 2 - 9})`}
                          label={n.upOpen ? '收起上游' : `展开 ${n.upCount} 个上游`} onActivate={() => onToggleUp(n.key)}>
                          <rect width={bw} height={18} rx={9} />
                          <text x={bw / 2} y={13} textAnchor="middle">{n.upOpen ? '−' : '+' + n.upCount}</text>
                        </SvgIconButton>
                      )
                    })()}
                    {open && <line className="mnode-sep" x1={0} x2={W} y1={HEAD} y2={HEAD} />}
                    {open && n.fieldsError && (
                      <text
                        x={14}
                        y={HEAD + 14}
                        className="mfield-type clickable"
                        fill="#dc2626"
                        onClick={(e) => { e.stopPropagation(); if (n.dsId) onRetryCols?.(n.dsId) }}
                      >
                        <title>{n.fieldsError}</title>
                        加载失败（点击重试）
                      </text>
                    )}
                    {open && !n.fieldsError && !n.fields && <text x={14} y={HEAD + 14} className="mfield-type">加载中…</text>}
                    {open && !n.fieldsError && n.fields?.length === 0 && <text x={14} y={HEAD + 14} className="mfield-type">无字段</text>}
                    {open && n.fields?.map((f, i) => {
                      const k = fkey(n.key, f.name)
                      return (
                        <g key={f.name + i} transform={`translate(0,${HEAD + i * ROW})`} className={'mfield' + (lit.has(k) ? ' lit' : '')}
                          onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
                          <title>{f.name + (f.comment ? `\n${f.comment}` : '') + (f.pk ? '\n业务主键' : '')}</title>
                          <rect x={4} width={W - 4} height={ROW} className="mfield-bg" />
                          {f.pk && <KeyRound x={12} y={4} size={11} className="mfield-pk" />}
                          <text x={28} y={14} className="mfield-name">{clip(f.name, 16)}</text>
                          <text x={W - 10} y={14} textAnchor="end" className="mfield-type">{clip(f.type, 9)}</text>
                        </g>
                      )
                    })}
                  </g>
                )
              })}
            </g>
          </svg>
        </div>
        <div className="mgraph-zoom">
          <IconButton className="icon-btn" label="缩小" onClick={() => step(-0.1)}><Minus size={13} /></IconButton>
          <span className="small muted num">{Math.round(zoom * 100)}%</span>
          <IconButton className="icon-btn" label="放大" onClick={() => step(0.1)}><Plus size={13} /></IconButton>
          <IconButton className="icon-btn" label="适应画布" onClick={fit}><Scan size={13} /></IconButton>
        </div>
      </div>
      <div className="lgraph-legend muted small">
        <span><i className="medge-key" />表级依赖</span>
        <span><i className="medge-key field" />字段映射</span>
        <span>上游在左 · 右侧箭头展开字段 · 左侧 +N 展开上游 · 单击连线高亮链路（双击仅该线，点空白/Esc/右键取消）· 悬停字段高亮血缘 · ⌘ 点击在观远打开 · 拖拽平移 / ⌘ 滚轮缩放</span>
      </div>
    </div>
  )
}
