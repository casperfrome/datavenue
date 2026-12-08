import { Plus, Waypoints } from 'lucide-react'
import { useState } from 'react'
import { linkIndex } from '../../metricLinks'
import { useMetricStore } from '../../metrics'
import { getOntology, objectOf, tableKey, useOntology, type OntologyState, type Selection } from '../../ontology'
import ObjectDialog from './ObjectDialog'
import { ObjectDetail, RelationDetail } from './ObjectDetail'
import SchemaGraph from './SchemaGraph'

interface Props {
  selection: Selection | null
  onSelect: (s: Selection | null) => void
  onOpenMaster: (id: string) => void
  /** An object another page asked to see opened down to its tables and columns; `seq` tells one request from the next. */
  reveal: { object: string; seq: number } | null
}

const flip = (set: Set<string>, id: string) => {
  const n = new Set(set)
  if (!n.delete(id)) n.add(id)
  return n
}
const allObjects = (s: OntologyState) => new Set(s.objects.map((o) => o.id))
const allTables = (s: OntologyState) => new Set(s.objects.flatMap((o) => o.tables.map((t) => tableKey(o.id, t.table))))

/** The business knowledge graph: the schema layer on a canvas, opening down to the warehouse tables and columns behind it. */
export default function GraphView({ selection, onSelect, onOpenMaster, reveal }: Props) {
  const s = useOntology()
  const index = linkIndex(useMetricStore(), s)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [openTables, setOpenTables] = useState<Set<string>>(new Set())
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState(false)

  /** Show an object type, whatever its domain's filter says. */
  const unhide = (id: string) => setHidden((h) => {
    const n = new Set(h)
    // Read the store directly: this render's snapshot may predate a new object.
    n.delete(objectOf(getOntology(), id)?.domain ?? '')
    return n
  })

  const [revealed, setRevealed] = useState(0)
  if (reveal && reveal.seq !== revealed) {
    setRevealed(reveal.seq)
    const o = objectOf(s, reveal.object)
    if (o) {
      unhide(o.id)
      setExpanded((e) => new Set(e).add(o.id))
      setOpenTables((t) => new Set([...t, ...o.tables.map((x) => tableKey(o.id, x.table))]))
    }
  }

  const toggleObject = (id: string) => {
    // Closing a card closes its tables too, so the level buttons keep telling the truth.
    if (expanded.has(id)) setOpenTables(new Set([...openTables].filter((k) => !k.startsWith(id + '|'))))
    setExpanded(flip(expanded, id))
  }

  const objects = s.objects.filter((o) => !hidden.has(o.domain))
  const everyObject = objects.length > 0 && objects.every((o) => expanded.has(o.id))
  const tableKeys = objects.flatMap((o) => o.tables.map((t) => tableKey(o.id, t.table)))
  const level = expanded.size === 0 ? 'schema'
    : !everyObject ? null
    : openTables.size === 0 ? 'tables'
    : tableKeys.every((k) => openTables.has(k)) ? 'fields' : null
  const object = selection?.type === 'object' ? objectOf(s, selection.id) : undefined
  const relation = selection?.type === 'relation' ? s.relations.find((r) => r.id === selection.id) : undefined
  const metricCount = new Map(s.objects.map((o) => [o.id, index.byObject.get(o.id)?.length ?? 0]))

  return (
    <div className="mws">
      <div className="tabs mtoolbar">
        <Waypoints size={14} className="muted" />
        <span className="mtoolbar-title">业务知识图谱</span>
        <div className="seg mini">
          <button className={level === 'schema' ? 'on' : ''} title="只看对象类型和关系"
            onClick={() => { setExpanded(new Set()); setOpenTables(new Set()) }}>模式层</button>
          <button className={level === 'tables' ? 'on' : ''} title="数据层：每个对象类型展开它绑定的数仓表"
            onClick={() => { setExpanded(allObjects(s)); setOpenTables(new Set()) }}>数据表</button>
          <button className={level === 'fields' ? 'on' : ''} title="数据层：每张数仓表再展开它的字段"
            onClick={() => { setExpanded(allObjects(s)); setOpenTables(allTables(s)) }}>字段</button>
        </div>
        {s.domains.map((d) => (
          <button key={d.id} className={'btn onto-domain' + (hidden.has(d.id) ? ' off' : '')} title={hidden.has(d.id) ? '显示这个业务域' : '隐藏这个业务域'}
            onClick={() => setHidden(flip(hidden, d.id))}>
            <span className={'onto-dot dom-' + d.id} />{d.name}
            <span className="muted">{s.objects.filter((o) => o.domain === d.id).length}</span>
          </button>
        ))}
        <span className="grow" />
        <span className="muted small nowrap">{s.objects.length} 个对象类型 · {s.relations.length} 条关系</span>
        <button className="btn primary" onClick={() => setAdding(true)}><Plus size={13} />新增对象类型</button>
      </div>
      <div className="mwork">
        {objects.length ? (
          <SchemaGraph objects={objects} relations={s.relations} domains={s.domains} expanded={expanded} onToggle={toggleObject}
            openTables={openTables} onToggleTable={(k) => setOpenTables(flip(openTables, k))} metricCount={metricCount}
            selection={selection} onSelect={onSelect} />
        ) : <div className="center muted">所有业务域都被隐藏了，点上方的业务域重新显示</div>}
        {object && <ObjectDetail key={object.id} object={object} onSelect={onSelect} onOpenMaster={onOpenMaster} />}
        {relation && <RelationDetail relation={relation} onSelect={onSelect} />}
      </div>
      {adding && (
        <ObjectDialog onClose={() => setAdding(false)} onCreated={(id) => {
          setAdding(false)
          unhide(id)
          onSelect({ type: 'object', id })
        }} />
      )}
    </div>
  )
}
