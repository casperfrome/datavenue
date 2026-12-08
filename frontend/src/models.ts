import { useSyncExternalStore } from 'react'
import { api, type Column, type DatasetDetail } from './api'
import { forgetFavorites } from './favorites'
import { withOwner } from './requests'

/** 主题域 / 业务模块 / 数仓层级. A 业务模块 belongs to one 主题域 through `parentId`. */
export type CategoryKind = 'domain' | 'module' | 'layer'
export const CATEGORY_LABELS: Record<CategoryKind, string> = { domain: '主题域', module: '业务模块', layer: '数仓层级' }

export interface Category {
  id: string
  kind: CategoryKind
  name: string
  parentId: string | null
  sort: number
}

export type UpstreamRef = { kind: 'dataset'; id: string; name: string } | { kind: 'model'; id: string }

/** A field this one is derived from: a column of one of the model's upstreams. */
export interface FieldSource {
  ref: UpstreamRef
  column: string
}

export interface ModelField {
  name: string
  type: string
  comment: string
  sources: FieldSource[]
  expr: string
}

/** One model is one table: either an existing Guandata dataset, or a new structure built from upstreams. */
export interface DataModel {
  id: string
  name: string
  table: string
  origin: 'dataset' | 'new'
  datasetId: string | null
  domainId: string
  moduleId: string
  layerId: string
  fields: ModelField[]
  /** Field names that together identify a row; empty when not set. */
  businessKey: string[]
  /** Only for `new` models; a dataset model is a source. */
  upstreams: UpstreamRef[]
  description: string
  updatedAt: string
}

/** What the local Guandata lineage knows of a dataset: its ETL's inputs and, keyed by lowercase column, field sources. */
export interface ModelLineage {
  upstreams: UpstreamRef[]
  sources: Record<string, FieldSource[]>
  /** Whether the field lineage index has been built; without it there are no field sources. */
  indexed: boolean
}

export type ModelInput = Omit<DataModel, 'id' | 'updatedAt'> & { id?: string }
export type CategoryInput = Pick<Category, 'kind' | 'name' | 'parentId'> & { id?: string }

export interface ModelState {
  categories: Category[]
  models: DataModel[]
}

export const FIELD_TYPES = ['STRING', 'LONG', 'INT', 'DOUBLE', 'DECIMAL', 'DATE', 'TIMESTAMP', 'BOOLEAN']

export interface StoreState extends ModelState {
  loading: boolean
  /** The last load failed; earlier data is kept. */
  error: string | null
}

let state: StoreState = { categories: [], models: [], loading: true, error: null }
const listeners = new Set<() => void>()

function commit(next: StoreState) {
  state = next
  listeners.forEach((l) => l())
}

let seq = 0

/** Fetch the whole store from the backend; when calls overlap, the last one started wins. */
async function load(quiet = false) {
  const n = ++seq
  try {
    const s = await withOwner({ key: 'models-load', label: '模型', quiet }, () => api.models())
    if (n === seq) commit({ ...s, loading: false, error: null })
  } catch (e) {
    if (n === seq) commit({ ...state, loading: false, error: e instanceof Error ? e.message : String(e) })
  }
}

load()
// Pick up changes made in another tab without cluttering the request monitor.
window.addEventListener('focus', () => { load(true) })

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const useModelStore = () => useSyncExternalStore(subscribe, () => state)

export const refKey = (r: UpstreamRef) => (r.kind === 'model' ? 'm:' : 'ds:') + r.id
export const sameRef = (a: UpstreamRef, b: UpstreamRef) => a.kind === b.kind && a.id === b.id

export function sortedCategories(s: ModelState, kind: CategoryKind, parentId?: string | null) {
  return s.categories.filter((c) => c.kind === kind && (parentId === undefined || c.parentId === parentId))
    .sort((a, b) => a.sort - b.sort)
}

export const categoryName = (s: ModelState, id: string | null) => s.categories.find((c) => c.id === id)?.name ?? ''

/** The model behind an upstream: a model ref, or a dataset that some model is bound to. */
export function modelOf(s: ModelState, r: UpstreamRef) {
  return r.kind === 'model' ? s.models.find((m) => m.id === r.id) : s.models.find((m) => m.datasetId === r.id)
}

export function refName(s: ModelState, r: UpstreamRef) {
  return r.kind === 'model' ? s.models.find((m) => m.id === r.id)?.name ?? '（已删除的模型）' : r.name
}

/** Models that read `id`, directly. */
export function directDownstream(s: ModelState, id: string) {
  return s.models.filter((m) => m.upstreams.some((u) => modelOf(s, u)?.id === id))
}

/** Every model that reads `id`, directly or through other models. */
export function downstreamClosure(s: ModelState, id: string) {
  const seen = new Set<string>()
  const queue = [id]
  while (queue.length) {
    for (const m of directDownstream(s, queue.shift()!)) {
      if (!seen.has(m.id)) { seen.add(m.id); queue.push(m.id) }
    }
  }
  return seen
}

/** Every upstream of `id` as `refKey`s of models (`m:`) and unbound datasets (`ds:`). */
export function upstreamClosure(s: ModelState, id: string) {
  const seen = new Set<string>()
  const queue = [id]
  while (queue.length) {
    const cur = queue.shift()
    const m = s.models.find((x) => x.id === cur)
    for (const u of m?.upstreams ?? []) {
      const um = modelOf(s, u)
      const key = um ? 'm:' + um.id : refKey(u)
      if (seen.has(key)) continue
      seen.add(key)
      if (um) queue.push(um.id)
    }
  }
  return seen
}

/** Whether `ref` may be an upstream of model `id` (undefined while creating) without forming a cycle. */
export function canUseUpstream(s: ModelState, id: string | undefined, ref: UpstreamRef) {
  const m = modelOf(s, ref)
  if (!m || !id) return true
  return m.id !== id && !downstreamClosure(s, id).has(m.id)
}

const datasets = new Map<string, Promise<DatasetDetail>>()

/** A Guandata dataset's detail, fetched once per page load. */
export function loadDataset(id: string) {
  let p = datasets.get(id)
  if (!p) {
    p = api.dataset(id)
    p.catch(() => datasets.delete(id))
    datasets.set(id, p)
  }
  return p
}

export function forgetDataset(id: string) {
  datasets.delete(id)
}

/** Columns of an upstream: a model's fields, or the dataset's columns from Guandata. */
export async function upstreamColumns(s: ModelState, r: UpstreamRef): Promise<Column[]> {
  if (r.kind === 'model') {
    return s.models.find((m) => m.id === r.id)?.fields.map((f) => ({ name: f.name, type: f.type, comment: f.comment })) ?? []
  }
  return (await loadDataset(r.id)).columns
}

// The backend validates and answers rule violations with an ApiError carrying a Chinese message; each change reloads the store.
export const modelApi = {
  async saveModel(input: ModelInput): Promise<DataModel> {
    const saved = await (input.id ? api.updateModel(input.id, input) : api.createModel(input))
    await load()
    return saved
  },

  async deleteModel(id: string): Promise<void> {
    await api.deleteModel(id)
    forgetFavorites('model', [id])
    await load()
  },

  async saveCategory(input: CategoryInput): Promise<Category> {
    const saved = await (input.id ? api.updateCategory(input.id, input) : api.createCategory(input))
    await load()
    return saved
  },

  async deleteCategory(id: string): Promise<void> {
    await api.deleteCategory(id)
    await load()
  },

  /** Swap with the previous (-1) or next (1) sibling. */
  async moveCategory(id: string, delta: -1 | 1): Promise<void> {
    await api.moveCategory(id, delta)
    await load()
  },
}

/** A suggested table-name prefix for a layer, e.g. `dwd_`. */
export const layerPrefix = (s: ModelState, layerId: string) => {
  const name = categoryName(s, layerId)
  return /^[A-Za-z]+$/.test(name) ? name.toLowerCase() + '_' : ''
}

/** CSS class for a layer's colour; layers outside the seeded ones share a neutral one. */
export const layerClass = (name: string) => 'layer-' + (['DIM', 'DWD', 'DWM', 'DWS', 'ADS', 'ODS'].includes(name.toUpperCase()) ? name.toLowerCase() : 'other')

export interface GNode {
  /** `m:<model id>`, or `ds:<dataset id>` for a Guandata dataset no model is bound to. */
  key: string
  kind: 'model' | 'dataset'
  title: string
  sub: string
  layer: string
  /** Null while a dataset's columns load. */
  fields: { name: string; type: string; comment: string; pk: boolean }[] | null
  /** Non-empty when loading a dataset's columns failed. */
  fieldsError?: string | null
  /** Shown only as the upstream of a model that matches the filter. */
  faded: boolean
  modelId: string | null
  dsId: string | null
  /** How many upstreams the Guandata lineage knows beyond those drawn by default, and whether they are drawn. */
  upCount: number
  upOpen: boolean
}

/** `from` feeds `to`; `cols` pairs each source column with the field it feeds. */
export interface GEdge {
  from: string
  to: string
  cols: [string, string][]
}

/**
 * The shown models, plus the direct upstreams they read (faded when they are outside `shown`), plus the Guandata
 * upstreams of every upstream whose own upstreams are open, level by level.
 */
export function buildGraph(s: ModelState, shown: DataModel[], dsCols: Record<string, Column[] | string>,
  ups: Record<string, ModelLineage>, isUpOpen: (key: string) => boolean) {
  const nodes = new Map<string, GNode>()
  const keyOf = (r: UpstreamRef) => { const m = modelOf(s, r); return m ? 'm:' + m.id : 'ds:' + r.id }
  const addModel = (m: DataModel, faded: boolean) => {
    const n = nodes.get('m:' + m.id)
    if (n) { n.faded &&= faded; return }
    nodes.set('m:' + m.id, {
      key: 'm:' + m.id, kind: 'model', title: m.name, sub: m.table, layer: categoryName(s, m.layerId), faded,
      fields: m.fields.map((f) => ({ name: f.name, type: f.type, comment: f.comment, pk: m.businessKey.includes(f.name) })),
      modelId: m.id, dsId: m.datasetId, upCount: 0, upOpen: false,
    })
  }
  const addDataset = (id: string, title: string, sub: string) => {
    const colState = dsCols[id]
    if (!nodes.has('ds:' + id)) nodes.set('ds:' + id, {
      key: 'ds:' + id, kind: 'dataset', title, sub, layer: '', faded: false,
      fields: Array.isArray(colState) ? colState.map((c) => ({ name: c.name, type: c.type, comment: c.comment ?? '', pk: false })) : null,
      fieldsError: typeof colState === 'string' ? colState : null,
      modelId: null, dsId: id, upCount: 0, upOpen: false,
    })
  }
  shown.forEach((m) => addModel(m, false))
  const edges = new Map<string, GEdge>()
  for (const m of shown) {
    for (const u of m.upstreams) {
      const um = modelOf(s, u)
      if (um) addModel(um, true)
      else if (u.kind === 'dataset') addDataset(u.id, u.name, '观远数据集')
      else continue // a model deleted since
      const from = keyOf(u), to = 'm:' + m.id
      const e = edges.get(from + '>' + to) ?? { from, to, cols: [] }
      for (const f of m.fields) {
        for (const src of f.sources) if (sameRef(src.ref, u)) e.cols.push([src.column, f.name])
      }
      edges.set(from + '>' + to, e)
    }
  }

  // Upstreams beyond the models' own: an upstream dataset (or faded model) opens the inputs of the ETL that outputs it,
  // and those can open theirs in turn, down to the source tables. The node map stops cycles.
  const queue = [...nodes.values()]
  while (queue.length) {
    const n = queue.shift()!
    const lin = n.dsId && (n.kind === 'dataset' || n.faded) ? ups[n.dsId] : undefined
    const refs = lin?.upstreams.filter((u) => keyOf(u) !== n.key) ?? []
    n.upCount = refs.length
    n.upOpen = refs.length > 0 && isUpOpen(n.key)
    if (!n.upOpen) continue
    for (const u of refs) {
      const um = modelOf(s, u)
      const key = keyOf(u), fresh = !nodes.has(key)
      if (um) addModel(um, true)
      else if (u.kind === 'dataset') addDataset(u.id, u.name, '观远数据集')
      else continue
      if (fresh) queue.push(nodes.get(key)!)
      const e = edges.get(key + '>' + n.key) ?? { from: key, to: n.key, cols: [] }
      if (!e.cols.length) {
        for (const [col, srcs] of Object.entries(lin!.sources)) {
          for (const src of srcs) if (sameRef(src.ref, u)) e.cols.push([src.column, col])
        }
      }
      edges.set(key + '>' + n.key, e)
    }
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] }
}
