import { KeyRound, Minus, Plus, Scan } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { layerClass } from '../../models'
import { KIND_LABEL, tableColumns, tableKey, type Domain, type ObjectType, type Relation, type Selection, type TableBinding, type TableColumn } from '../../ontology'
import { clip } from '../../text'
import { useZoomPan } from '../../zoomPan'
import { IconButton, SvgIconButton } from '../Tooltip'

interface Props {
  objects: ObjectType[]
  relations: Relation[]
  domains: Domain[]
  /** Object types showing the warehouse tables they are bound to. */
  expanded: Set<string>
  onToggle: (id: string) => void
  /** Tables showing their columns, by `tableKey`. */
  openTables: Set<string>
  onToggleTable: (key: string) => void
  /** How many metrics are about each object type. */
  metricCount: Map<string, number>
  selection: Selection | null
  onSelect: (s: Selection) => void
}

const W = 232, HEAD = 44, ROW = 20, FROW = 18, GAP = 96, PITCH = 74, VGAP = 22, PAD_L = 108, PAD = 36

const fieldKey = (table: string, column: string) => `${table}.${column}`.toLowerCase()

interface TableRows { table: TableBinding; y: number; columns: TableColumn[]; open: boolean }
interface Box {
  x: number
  y: number
  h: number
  tables: TableRows[]
  /** Where each visible column sits, as the middle of its row from the top of the card. */
  fields: Map<string, number>
}

/** A card's inside: its tables, and under each open one its columns. */
function body(o: ObjectType, expanded: Set<string>, openTables: Set<string>) {
  const tables: TableRows[] = [], fields = new Map<string, number>()
  if (!expanded.has(o.id)) return { h: HEAD, tables, fields }
  let y = HEAD + 3
  for (const table of o.tables) {
    const open = openTables.has(tableKey(o.id, table.table))
    const columns = tableColumns(o, table)
    tables.push({ table, y, columns, open })
    y += ROW
    if (open) {
      columns.forEach((c, i) => fields.set(fieldKey(table.table, c.name), y + i * FROW + FROW / 2))
      y += Math.max(1, columns.length) * FROW + 2
    }
  }
  return { h: (o.tables.length ? y : HEAD + ROW) + 4, tables, fields }
}

/** Columns come from the data; a card sits on its row unless an opened card above pushes it down. */
function layout(objects: ObjectType[], expanded: Set<string>, openTables: Set<string>) {
  const cols = [...new Set(objects.map((o) => o.col))].sort((a, b) => a - b)
  const pos = new Map<string, Box>()
  let bottom = 0
  cols.forEach((c, i) => {
    let floor = PAD
    for (const o of objects.filter((x) => x.col === c).sort((a, b) => a.row - b.row)) {
      const inside = body(o, expanded, openTables)
      const y = Math.max(floor, PAD + o.row * PITCH)
      pos.set(o.id, { x: PAD_L + i * (W + GAP), y, ...inside })
      floor = y + inside.h + VGAP
      bottom = Math.max(bottom, y + inside.h)
    }
  })
  return { pos, width: PAD_L + PAD + cols.length * W + Math.max(0, cols.length - 1) * GAP, height: bottom + PAD }
}

/** The two `table.column` ends of a join written as `a.x = b.y`. */
function joinEnds(join: string) {
  const m = /^\s*([\w$]+)\.([\w$]+)\s*=\s*([\w$]+)\.([\w$]+)\s*$/.exec(join)
  return m ? [fieldKey(m[1], m[2]), fieldKey(m[3], m[4])] : []
}

/**
 * The line of a relation and where its label goes. Across columns it runs side to side, from the join key's row when
 * that column is showing (`fa`, `fb`) and from the card's head otherwise; in one column it runs straight down or up
 * when nothing is in between, and bows out to the left otherwise. `shift` separates parallel relations.
 */
function route(a: Box, b: Box, blocked: boolean, shift: number, fa?: number, fb?: number) {
  if (a.x === b.x) {
    const ay = a.y + HEAD / 2 + shift, by = b.y + HEAD / 2 + shift
    if (!blocked) {
      const down = b.y > a.y, x = a.x + W / 2 + shift
      const y1 = down ? a.y + a.h : a.y, y2 = down ? b.y : b.y + b.h
      return { d: `M${x},${y1} L${x},${y2}`, lx: x + 7, ly: (y1 + y2) / 2 + 4, anchor: 'start' as const }
    }
    const bulge = 34 + Math.abs(by - ay) / 12
    return { d: `M${a.x},${ay} C${a.x - bulge},${ay} ${a.x - bulge},${by} ${a.x},${by}`, lx: a.x - bulge * 0.75 - 5, ly: (ay + by) / 2 + 4, anchor: 'end' as const }
  }
  const ay = a.y + (fa ?? HEAD / 2 + shift), by = b.y + (fb ?? HEAD / 2 + shift)
  const right = b.x > a.x
  const x1 = right ? a.x + W : a.x, x2 = right ? b.x : b.x + W, mx = (x1 + x2) / 2
  return { d: `M${x1},${ay} C${mx},${ay} ${mx},${by} ${x2},${by}`, lx: mx, ly: (ay + by) / 2 + 4, anchor: 'middle' as const }
}

const pairOf = (r: Relation) => [r.from, r.to].sort().join('|')

/**
 * The schema layer as a graph: object types as cards, relations as labelled arrows from the referring type. A card
 * opens down to the data layer: the warehouse tables it is bound to, and each table's columns.
 */
export default function SchemaGraph({ objects, relations, domains, expanded, onToggle, openTables, onToggleTable, metricCount, selection, onSelect }: Props) {
  const { pos, width, height } = useMemo(() => layout(objects, expanded, openTables), [objects, expanded, openTables])
  const box = useRef<HTMLDivElement>(null)
  const { zoom, fit, step, onMouseDown } = useZoomPan(box, { width, height }, '.onode, .oedge-hit')
  const byId = useMemo(() => new Map(objects.map((o) => [o.id, o])), [objects])

  // Start with the whole graph in view.
  const fitted = useRef(false)
  useEffect(() => {
    if (fitted.current) return
    fitted.current = true
    fit()
  })

  const shown = relations.filter((r) => pos.has(r.from) && pos.has(r.to) && r.from !== r.to)
  const selObject = selection?.type === 'object' ? selection.id : null
  const selRelation = selection?.type === 'relation' ? shown.find((r) => r.id === selection.id) : undefined
  const litEdge = (r: Relation) => (selObject ? r.from === selObject || r.to === selObject : r.id === selRelation?.id)
  const litNodes = new Set<string>()
  if (selObject && pos.has(selObject)) litNodes.add(selObject)
  for (const r of shown) if (litEdge(r)) { litNodes.add(r.from); litNodes.add(r.to) }
  const focused = litNodes.size > 0

  // Bring an object picked elsewhere (the sidebar, a relation's end) into view, once per selection.
  const scrolledTo = useRef<string | null>(null)
  useEffect(() => {
    const p = selObject && pos.get(selObject)
    const el = box.current
    if (!p || !el || scrolledTo.current === selObject) { if (!selObject) scrolledTo.current = null; return }
    scrolledTo.current = selObject
    const x = p.x * zoom, y = p.y * zoom
    if (x < el.scrollLeft || x + W * zoom > el.scrollLeft + el.clientWidth || y < el.scrollTop || y + HEAD * zoom > el.scrollTop + el.clientHeight) {
      el.scrollTo({ left: x - el.clientWidth / 2 + (W * zoom) / 2, top: y - el.clientHeight / 3, behavior: 'smooth' })
    }
  }, [selObject, pos, zoom])

  const groups = new Map<string, Relation[]>()
  for (const r of shown) groups.set(pairOf(r), [...(groups.get(pairOf(r)) ?? []), r])
  // Columns a shown relation joins on, to mark them in the cards.
  const joined = new Set<string>()
  const edges = shown.map((r) => {
    const a = pos.get(r.from)!, b = pos.get(r.to)!
    const twins = groups.get(pairOf(r))!
    const shift = (twins.indexOf(r) - (twins.length - 1) / 2) * 14
    const lo = Math.min(a.y, b.y), hi = Math.max(a.y, b.y)
    const blocked = a.x === b.x && [...pos.values()].some((p) => p.x === a.x && p.y > lo && p.y < hi)
    const ends = joinEnds(r.join)
    ends.forEach((k) => joined.add(k))
    const at = (p: Box) => ends.map((k) => p.fields.get(k)).find((y) => y != null)
    return { r, lit: litEdge(r), ...route(a, b, blocked, shift, at(a), at(b)) }
  }).sort((p, q) => Number(p.lit) - Number(q.lit))

  return (
    <div className="mgraph">
      <div className="mgraph-scroll" ref={box} onMouseDown={onMouseDown}>
        <svg width={width * zoom} height={height * zoom}>
          <defs>
            {['', '-lit'].map((k) => (
              <marker key={k} id={'onto-arrow' + k} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,1 L9,5 L0,9 z" className={'oarrow' + k} />
              </marker>
            ))}
          </defs>
          <g transform={`scale(${zoom})`}>
            {edges.map(({ r, lit, d, lx, ly, anchor }) => (
              <g key={r.id} className={'oedge-g' + (lit ? ' lit' : focused ? ' dim' : '')}>
                <path d={d} className="oedge" markerEnd={`url(#onto-arrow${lit ? '-lit' : ''})`} />
                <text x={lx} y={ly} textAnchor={anchor} className="oedge-label">{r.name}</text>
                <path d={d} className="oedge-hit" onClick={() => onSelect({ type: 'relation', id: r.id })}>
                  <title>{`${byId.get(r.from)!.name} —${r.name}→ ${byId.get(r.to)!.name}（${r.card}）\n${r.join}`}</title>
                </path>
              </g>
            ))}
            {objects.map((o) => {
              const p = pos.get(o.id)!
              const open = expanded.has(o.id)
              const badge = o.grain ? '粒度' : o.kind === 'event' ? KIND_LABEL.event : ''
              const code = clip(o.code, 22), metrics = metricCount.get(o.id) ?? 0
              const pick = () => onSelect({ type: 'object', id: o.id })
              return (
                <g key={o.id} transform={`translate(${p.x},${p.y})`}
                  className={`onode dom-${o.domain}` + (selObject === o.id ? ' sel' : '') + (focused && !litNodes.has(o.id) ? ' faded' : '')}>
                  <rect className="onode-box" width={W} height={p.h} rx={8} />
                  <rect className="onode-bar" width={4} height={p.h} rx={2} />
                  <g className="onode-head" onClick={pick}>
                    <title>{`${o.name} · ${o.code}\n${o.desc}${metrics ? `\n${metrics} 个相关指标` : ''}`}</title>
                    <rect width={W} height={HEAD} fill="transparent" />
                    <text x={14} y={19} className="onode-title">{clip(o.name, badge ? 20 : 26)}</text>
                    <text x={14} y={35} className="onode-sub">{code}</text>
                    {metrics > 0 && <text x={14 + code.length * 6.62 + 9} y={35} className="onode-metrics">Σ {metrics}</text>}
                    {badge && (
                      <g transform={`translate(${W - 62},8)`} className={'onode-badge' + (o.grain ? ' grain' : '')}>
                        <rect width={30} height={16} rx={8} />
                        <text x={15} y={11.5} textAnchor="middle">{badge}</text>
                      </g>
                    )}
                  </g>
                  <SvgIconButton className="mnode-toggle" transform={`translate(${W - 15},${HEAD / 2})`}
                    label={open ? '收起数据层' : '展开到数据层'} onActivate={() => onToggle(o.id)}>
                    <circle r={8} />
                    <path d={open ? 'M-3.5,-1.5 L0,2 L3.5,-1.5' : 'M-1.5,-3.5 L2,0 L-1.5,3.5'} />
                  </SvgIconButton>
                  {open && <line className="mnode-sep" x1={0} x2={W} y1={HEAD} y2={HEAD} />}
                  {open && !o.tables.length && <text x={14} y={HEAD + 15} className="mfield-type">未绑定数仓表</text>}
                  {p.tables.map(({ table: t, y, columns, open: opened }) => (
                    <g key={t.table}>
                      <g transform={`translate(0,${y})`} className="onode-table" role="button" tabIndex={0}
                        onClick={() => onToggleTable(tableKey(o.id, t.table))}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggleTable(tableKey(o.id, t.table)) } }}>
                        <title>{`${t.table}\n${t.layer} · ${t.role}\n${columns.length} 个字段，点击${opened ? '收起' : '展开'}`}</title>
                        <rect x={4} width={W - 4} height={ROW} className="mfield-bg" />
                        <path className="onode-caret" d={opened ? 'M9,8 L15,8 L12,12.5 z' : 'M10.5,6.5 L15,10 L10.5,13.5 z'} />
                        <rect x={20} y={3} className={'mnode-layer ' + layerClass(t.layer)} width={30} height={14} rx={3} />
                        <text x={35} y={13.5} textAnchor="middle" className="mnode-layer-text">{clip(t.layer, 4)}</text>
                        <text x={56} y={14} className="mfield-name">{clip(t.table, 22)}</text>
                        <text x={W - 9} y={14} textAnchor="end" className="mfield-type">{columns.length}</text>
                      </g>
                      {opened && !columns.length && <text x={34} y={y + ROW + 13} className="mfield-type">还没有字段</text>}
                      {opened && columns.map((c, i) => (
                        <g key={c.name} transform={`translate(0,${y + ROW + i * FROW})`}
                          className={'onode-field' + (joined.has(fieldKey(t.table, c.name)) ? ' key' : '')} onClick={pick}>
                          <title>{`${t.table}.${c.name}  ${c.type}\n${c.comment}${c.pk ? '\n主键' : ''}${c.prop ? `\n对应属性 ${c.prop}` : ''}${c.metric ? `\n指标 ${c.metric} 的落地字段` : ''}`}</title>
                          <rect x={4} width={W - 4} height={FROW} className="mfield-bg" />
                          {c.pk && <KeyRound x={21} y={4} size={10} className="mfield-pk" />}
                          <text x={34} y={12.5} className="onode-field-name">{clip(c.name, 19)}</text>
                          <text x={W - 9} y={12.5} textAnchor="end" className="onode-field-note">{clip(c.comment || c.type, 10)}</text>
                        </g>
                      ))}
                    </g>
                  ))}
                </g>
              )
            })}
          </g>
        </svg>
      </div>
      <div className="mgraph-zoom">
        <IconButton label="缩小" onClick={() => step(-0.1)}><Minus size={13} /></IconButton>
        <span className="small muted num">{Math.round(zoom * 100)}%</span>
        <IconButton label="放大" onClick={() => step(0.1)}><Plus size={13} /></IconButton>
        <IconButton label="适应画布" onClick={fit}><Scan size={13} /></IconButton>
      </div>
      <div className="lgraph-legend muted small">
        {domains.map((d) => <span key={d.id}><i className={'onto-dot dom-' + d.id} />{d.name}</span>)}
        <span>箭头从引用方指向被引用方 · 点对象或连线看详情 · 点卡片右侧箭头展开数仓表，点表名展开字段 · 字段展开后连线落在关联键上 · Σ 是相关指标数 · 拖动画布平移 · ⌘ 滚轮缩放</span>
      </div>
    </div>
  )
}
