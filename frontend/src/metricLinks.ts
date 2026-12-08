/**
 * How metrics and the ontology meet. Nothing is stored: the links are read off each metric's SQL and the ontology as
 * they stand, so editing either side moves them.
 *
 * A metric is about the object types its definition names, plus the ones whose warehouse tables its SQL reads (for a
 * derived metric, the tables of the atomic metrics it uses). It touches the columns it measures and filters time on,
 * and any column declared to store it. A derived metric grouped by a grain's key is counted at that grain.
 */
import { atomicInfo, derivedInfo, type Metric, type MetricState } from './metrics'
import { keyProp, tableColumns, tableOf, type ObjectType, type OntologyState, type TableBinding } from './ontology'

export interface BoundTable { object: ObjectType; table: TableBinding }
export type ColumnRole = 'measure' | 'time' | 'stored'
export const ROLE_LABEL: Record<ColumnRole, string> = { measure: '度量', time: '时间字段', stored: '落地字段' }

export interface MetricLinks {
  objects: ObjectType[]
  tables: BoundTable[]
  grains: ObjectType[]
}

export interface ColumnUse { metric: Metric; role: ColumnRole }

export interface LinkIndex {
  byMetric: Map<string, MetricLinks>
  byObject: Map<string, Metric[]>
  byGrain: Map<string, Metric[]>
  /** Keyed by `table.column`, lowercase. */
  byColumn: Map<string, ColumnUse[]>
}

const columnKey = (table: string, column: string) => `${table}.${column}`.toLowerCase()
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => { map.set(key, [...(map.get(key) ?? []), value]) }
const uniq = <T,>(xs: T[]) => [...new Set(xs)]

/** The grains whose key the columns include, e.g. `spu_code` for SPU. */
export function grainsOfColumns(os: OntologyState, cols: string[]) {
  const lower = new Set(cols.map((c) => c.toLowerCase()))
  return os.objects.filter((o) => o.grain && lower.has(keyProp(o)?.code.toLowerCase() ?? ''))
}

function build(ms: MetricState, os: OntologyState): LinkIndex {
  const index: LinkIndex = { byMetric: new Map(), byObject: new Map(), byGrain: new Map(), byColumn: new Map() }
  const byCode = new Map(ms.metrics.filter((m) => m.code).map((m) => [m.code.toLowerCase(), m]))
  const byObjectCode = new Map(os.objects.map((o) => [o.code, o]))

  for (const m of ms.metrics) {
    const atomics = m.kind === 'atomic' ? [m]
      : derivedInfo(ms, m).refs.map((c) => byCode.get(c.toLowerCase())).filter((x): x is Metric => !!x)
    const tables: BoundTable[] = []
    for (const a of atomics) {
      const info = atomicInfo(a)
      for (const bound of info.facts.map((f) => tableOf(os, f)).filter((x): x is BoundTable => !!x)) {
        if (!tables.some((t) => t.table === bound.table)) tables.push(bound)
        // Only the metric that owns the SQL measures a column; a derived metric reaches it through that one.
        if (a !== m) continue
        const has = new Set(tableColumns(bound.object, bound.table).map((c) => c.name.toLowerCase()))
        const mark = (col: string, role: ColumnRole) => {
          if (has.has(col.toLowerCase())) push(index.byColumn, columnKey(bound.table.table, col), { metric: m, role })
        }
        uniq(info.aggs.flatMap((g) => g.cols)).forEach((c) => mark(c, 'measure'))
        if (a.timeField) mark(a.timeField, 'time')
      }
    }
    const declared = m.objects.map((c) => byObjectCode.get(c)).filter((x): x is ObjectType => !!x)
    const grains = m.kind === 'derived' ? grainsOfColumns(os, derivedInfo(ms, m).grain) : []
    const objects = uniq([...declared, ...tables.map((t) => t.object)])
    index.byMetric.set(m.id, { objects, tables, grains })
    for (const o of objects) push(index.byObject, o.id, m)
    for (const g of grains) push(index.byGrain, g.id, m)
  }

  for (const o of os.objects) {
    for (const t of o.tables) {
      for (const c of t.columns) {
        const m = c.metric && byCode.get(c.metric.toLowerCase())
        if (m) push(index.byColumn, columnKey(t.table, c.name), { metric: m, role: 'stored' })
      }
    }
  }
  return index
}

let last: { ms: MetricState; os: OntologyState; index: LinkIndex } | null = null

/** Every link between the two stores, rebuilt only when one of them changes. */
export function linkIndex(ms: MetricState, os: OntologyState): LinkIndex {
  if (last?.ms !== ms || last.os !== os) last = { ms, os, index: build(ms, os) }
  return last.index
}

export const NO_LINKS: MetricLinks = { objects: [], tables: [], grains: [] }

/** What uses a column, by `table` and column name. */
export const columnUses = (index: LinkIndex, table: string, column: string) => index.byColumn.get(columnKey(table, column)) ?? []

/** The metrics counted at a grain or about it, without repeats. */
export const metricsOfGrain = (index: LinkIndex, objectId: string) =>
  uniq([...(index.byGrain.get(objectId) ?? []), ...(index.byObject.get(objectId) ?? [])])
