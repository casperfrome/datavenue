import { useEffect, useState } from 'react'
import { api, type Column } from '../../api'
import { loadDataset } from '../../models'
import { getOntology, tableColumns, tableOf, useOntology, type OntologyState } from '../../ontology'

/** A fact table named in metric SQL, as the ontology or the local Guandata catalogue knows it. */
export interface TableInfo {
  id: string
  name: string
  dirPath: string
  columns: Column[]
  /** The ontology object type the table is bound to, when it is one of the ontology's tables. */
  objectId?: string
}

/** A table the ontology binds to an object type, with the columns it lists there. */
function ontologyTable(os: OntologyState, name: string): TableInfo | undefined {
  const hit = tableOf(os, name)
  return hit && {
    id: 'ontology:' + hit.table.table, name: hit.table.table, dirPath: `Ontology / ${hit.object.name}`, objectId: hit.object.id,
    columns: tableColumns(hit.object, hit.table).map(({ name: n, type, comment }) => ({ name: n, type, comment })),
  }
}

const cache = new Map<string, Promise<TableInfo | null>>()

/** Resolve a dataset by name and read its columns: the local column cache first, then Guandata. Null when unknown. */
function loadTable(name: string): Promise<TableInfo | null> {
  const key = name.toLowerCase()
  let p = cache.get(key)
  if (!p) {
    p = (async () => {
      const short = name.split('.').at(-1)!
      const hits = await api.lookup(short)
      const hit = hits.find((h) => h.name === short) ?? hits.find((h) => h.name.toLowerCase() === short.toLowerCase())
      if (!hit) return null
      const cached = (await api.columns([hit.id]).catch(() => ({} as Record<string, Column[]>)))[hit.id]
      const columns = cached ?? (await loadDataset(hit.id)).columns
      return { id: hit.id, name: hit.name, dirPath: hit.dirPath, columns }
    })()
    p.catch(() => cache.delete(key))
    cache.set(key, p)
  }
  return p
}

/**
 * Tables by lowercase name: undefined while loading, null when not found or unreachable. The ontology's tables are
 * answered from the ontology as it stands; only the others are looked up in Guandata.
 */
export function useTables(names: string[]): Record<string, TableInfo | null | undefined> {
  const os = useOntology()
  const key = [...new Set(names)].sort().join('\n')
  const [info, setInfo] = useState<Record<string, TableInfo | null>>({})
  useEffect(() => {
    let alive = true
    for (const n of key ? key.split('\n') : []) {
      if (tableOf(getOntology(), n)) continue
      const done = (t: TableInfo | null) => { if (alive) setInfo((x) => ({ ...x, [n.toLowerCase()]: t })) }
      loadTable(n).then(done, () => done(null))
    }
    return () => { alive = false }
  }, [key])
  const own = names.map((n) => [n.toLowerCase(), ontologyTable(os, n)] as const).filter(([, t]) => t)
  return own.length ? { ...info, ...Object.fromEntries(own) } : info
}

/** A column's Guandata comment, searching the given tables. */
export function commentOf(tables: (TableInfo | null | undefined)[], col: string) {
  const c = col.toLowerCase()
  for (const t of tables) {
    const hit = t?.columns.find((x) => x.name.toLowerCase() === c)
    if (hit?.comment) return hit.comment
  }
  return undefined
}

/** Whether a loaded table has a column; undefined while it is unknown. */
export function hasColumn(t: TableInfo | null | undefined, col: string) {
  return t ? t.columns.some((x) => x.name.toLowerCase() === col.toLowerCase()) : undefined
}
