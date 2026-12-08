/**
 * Ontology page state: a schema-level business knowledge graph (object types and relations), the warehouse tables each
 * object type is bound to, the master data kept per grain, and the interfaces that expose both to AI clients.
 *
 * This is a front-end demo: everything starts from the sample in ontologyData.ts and edits live in memory only.
 */
import { useSyncExternalStore } from 'react'
import { sampleState } from './ontologyData'

export interface Domain { id: string; name: string }

export type ObjectKind = 'entity' | 'event'
export const KIND_LABEL: Record<ObjectKind, string> = { entity: '实体', event: '事件' }

export const PROP_TYPES = ['STRING', 'INT', 'DECIMAL', 'DATE', 'BOOLEAN']
export const CODE_RULE = /^[a-z][a-z0-9_]*$/

export interface Property {
  code: string
  name: string
  type: string
  /** Identifies one object of this type; the master data key. */
  key?: boolean
  required?: boolean
  /** Allowed values, when the property is an enumeration. */
  options?: string[]
  /** Offered as a filter above the master data table. */
  filter?: boolean
  /** The warehouse column that carries it, as `table.column`. */
  field?: string
}

export interface TableColumn {
  name: string
  type: string
  comment: string
  pk?: boolean
  /** The object property this column carries. */
  prop?: string
  /** The metric, by code, whose value this column stores. */
  metric?: string
}

export interface TableBinding {
  table: string
  layer: string
  role: string
  /** Columns beyond the ones the object's properties map to: redundant keys, measures, bookkeeping. */
  columns: TableColumn[]
}

export interface ObjectType {
  id: string
  code: string
  name: string
  domain: string
  kind: ObjectKind
  /** A grain is an object type whose instances are kept as master data, i.e. it has a dimension table. */
  grain: boolean
  desc: string
  /** Place on the graph canvas: a column, and a row in units of one collapsed card plus its gap. */
  col: number
  row: number
  props: Property[]
  tables: TableBinding[]
}

export const CARDS = ['N:1', '1:N', '1:1', 'N:N'] as const
export type Cardinality = typeof CARDS[number]

export interface Relation {
  id: string
  from: string
  to: string
  name: string
  card: Cardinality
  desc: string
  /** How the two join in the warehouse. */
  join: string
  /** The property of `from` that holds the reference. */
  via?: string
}

export type MasterRecord = Record<string, string>

export type Scope = 'all' | 'graph' | 'master'
export const SCOPE_LABEL: Record<Scope, string> = { all: '知识图谱 + 主数据', graph: '仅知识图谱', master: '仅主数据' }

export interface ApiKey { id: string; name: string; masked: string; scope: Scope; createdAt: string; lastUsed: string | null; revoked: boolean }
export interface CallLog { id: string; at: string; caller: string; endpoint: string; status: number; ms: number; summary: string }

export interface OntologyState {
  domains: Domain[]
  objects: ObjectType[]
  relations: Relation[]
  /** Master data rows by object type id; a grain without an entry has not been loaded. */
  records: Record<string, MasterRecord[]>
  syncedAt: string
  /** Endpoint ids switched off. */
  disabled: string[]
  keys: ApiKey[]
  logs: CallLog[]
}

export type Selection = { type: 'object'; id: string } | { type: 'relation'; id: string }

let state: OntologyState = sampleState()
let seq = 0
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
function set(patch: Partial<OntologyState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}
const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${seq++}`

export const useOntology = () => useSyncExternalStore(subscribe, () => state)
export const getOntology = () => state

export const objectOf = (s: OntologyState, id: string | null | undefined) => s.objects.find((o) => o.id === id)
export const domainName = (s: OntologyState, id: string) => s.domains.find((d) => d.id === id)?.name ?? id
export const keyProp = (o: ObjectType): Property | undefined => o.props.find((p) => p.key) ?? o.props[0]
export const grainsOf = (s: OntologyState) => s.objects.filter((o) => o.grain)
export const relationsOf = (s: OntologyState, id: string) => s.relations.filter((r) => r.from === id || r.to === id)
/** The dimension table a grain's master data lives in. */
export const dimTable = (o: ObjectType) => o.tables.find((t) => t.layer.toUpperCase() === 'DIM') ?? o.tables[0]

/** A bound table's columns: the properties mapped to it, in property order, then the table's own. */
export function tableColumns(o: ObjectType, t: TableBinding): TableColumn[] {
  const prefix = t.table + '.'
  const mapped = o.props.filter((p) => p.field?.startsWith(prefix))
    .map((p): TableColumn => ({ name: p.field!.slice(prefix.length), type: p.type, comment: p.name, pk: p.key, prop: p.code }))
  const names = new Set(mapped.map((c) => c.name.toLowerCase()))
  return [...mapped, ...t.columns.filter((c) => !names.has(c.name.toLowerCase()))]
}

/** Names one bound table of one object type, for sets of opened tables. */
export const tableKey = (objectId: string, table: string) => `${objectId}|${table}`

/** The warehouse table of that name and the object type it is bound to. */
export function tableOf(s: OntologyState, name: string) {
  const n = name.split('.').at(-1)!.toLowerCase()
  for (const object of s.objects) {
    const table = object.tables.find((t) => t.table.toLowerCase() === n)
    if (table) return { object, table }
  }
  return undefined
}

/** Share of filled cells, or null when there is nothing to measure. */
export function completeness(o: ObjectType, rows: MasterRecord[]) {
  const cells = rows.length * o.props.length
  if (!cells) return null
  return rows.reduce((n, r) => n + o.props.filter((p) => r[p.code]?.trim()).length, 0) / cells
}

export interface PathStep { relation: Relation; forward: boolean }

/** The shortest chain of relations between two object types, followed in either direction. */
export function findPath(s: OntologyState, from: string, to: string): PathStep[] | null {
  if (from === to) return []
  const prev = new Map<string, { at: string; step: PathStep }>()
  const seen = new Set([from]), queue = [from]
  while (queue.length) {
    const at = queue.shift()!
    for (const relation of relationsOf(s, at)) {
      const forward = relation.from === at
      const next = forward ? relation.to : relation.from
      if (seen.has(next)) continue
      seen.add(next)
      prev.set(next, { at, step: { relation, forward } })
      if (next === to) {
        const path: PathStep[] = []
        for (let k = to; k !== from; k = prev.get(k)!.at) path.unshift(prev.get(k)!.step)
        return path
      }
      queue.push(next)
    }
  }
  return null
}

export type ObjectInput = Pick<ObjectType, 'code' | 'name' | 'domain' | 'kind' | 'grain' | 'desc'>

/** What stops a code from being used, if anything. */
export function codeError(code: string, taken: string[]) {
  if (!code) return '编码必填'
  if (!CODE_RULE.test(code)) return '编码只能用小写字母、数字和下划线，并以字母开头'
  return taken.includes(code) ? `编码 ${code} 已存在` : ''
}

export const ontology = {
  reset() { state = sampleState(); listeners.forEach((l) => l()) },

  /** Adds an object type below the others of its domain, with a key and a name property to start from. */
  addObject(input: ObjectInput) {
    const peers = state.objects.filter((o) => o.domain === input.domain)
    const counts = new Map<number, number>()
    for (const o of peers) counts.set(o.col, (counts.get(o.col) ?? 0) + 1)
    const col = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
    const row = Math.max(-1.25, ...state.objects.filter((o) => o.col === col).map((o) => o.row)) + 1.25
    const table: TableBinding[] = input.grain ? [{ table: 'dim_' + input.code, layer: 'DIM', role: '主数据维表（待建）', columns: [] }] : []
    const field = (c: string) => (table.length ? `dim_${input.code}.${c}` : undefined)
    const props: Property[] = [
      { code: input.code + '_code', name: input.name + '编码', type: 'STRING', key: true, required: true, field: field(input.code + '_code') },
      { code: input.code + '_name', name: input.name + '名称', type: 'STRING', required: true, field: field(input.code + '_name') },
    ]
    set({ objects: [...state.objects, { ...input, id: input.code, col, row, props, tables: table }] })
    return input.code
  },
  updateObject(id: string, patch: Partial<Omit<ObjectType, 'id'>>) {
    set({ objects: state.objects.map((o) => (o.id === id ? { ...o, ...patch } : o)) })
  },
  removeObject(id: string) {
    const records = { ...state.records }
    delete records[id]
    set({ objects: state.objects.filter((o) => o.id !== id), relations: state.relations.filter((r) => r.from !== id && r.to !== id), records })
  },

  addRelation(r: Omit<Relation, 'id'>) {
    const id = newId('r')
    set({ relations: [...state.relations, { ...r, id }] })
    return id
  },
  updateRelation(id: string, patch: Partial<Omit<Relation, 'id'>>) {
    set({ relations: state.relations.map((r) => (r.id === id ? { ...r, ...patch } : r)) })
  },
  removeRelation(id: string) { set({ relations: state.relations.filter((r) => r.id !== id) }) },

  addRecord(objectId: string, rec: MasterRecord) {
    set({ records: { ...state.records, [objectId]: [...(state.records[objectId] ?? []), rec] } })
  },
  saveRecord(objectId: string, key: string, rec: MasterRecord) {
    const k = keyProp(objectOf(state, objectId)!)!.code
    set({ records: { ...state.records, [objectId]: (state.records[objectId] ?? []).map((r) => (r[k] === key ? rec : r)) } })
  },
  removeRecord(objectId: string, key: string) {
    const k = keyProp(objectOf(state, objectId)!)!.code
    set({ records: { ...state.records, [objectId]: (state.records[objectId] ?? []).filter((r) => r[k] !== key) } })
  },
  markSynced() { set({ syncedAt: new Date().toISOString() }) },

  setEndpoint(id: string, enabled: boolean) {
    set({ disabled: enabled ? state.disabled.filter((x) => x !== id) : [...state.disabled.filter((x) => x !== id), id] })
  },
  /** Creates a demo key and returns it in full; only the masked form is kept. */
  addKey(name: string, scope: Scope) {
    const bytes = crypto.getRandomValues(new Uint8Array(12))
    const key = 'gdw_demo_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
    const entry: ApiKey = { id: newId('k'), name, masked: key.slice(0, 13) + '…' + key.slice(-4), scope, createdAt: new Date().toISOString(), lastUsed: null, revoked: false }
    set({ keys: [entry, ...state.keys] })
    return key
  },
  revokeKey(id: string) { set({ keys: state.keys.map((k) => (k.id === id ? { ...k, revoked: true } : k)) }) },
  log(entry: Omit<CallLog, 'id' | 'at'>) {
    set({ logs: [{ ...entry, id: newId('l'), at: new Date().toISOString() }, ...state.logs].slice(0, 100) })
  },
}
