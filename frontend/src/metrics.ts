import { useSyncExternalStore } from 'react'
import { SAMPLE_METRICS, type SampleMetric } from './metricData'
import { identifiers, parseAtomic, parseDerived, type AtomicInfo, type DerivedInfo } from './metricSql'

/**
 * 业务口径 (name, type, 指标归属, definition, formula, unit, remark, the business objects it is about) is sample data
 * shipped with the page and read-only here. 技术实现 (code, SQL, …) starts from the sample too, is edited on the page
 * and kept in this browser's localStorage, keyed by the metric's name. A metric's status follows from the two: no SQL
 * yet, SQL written for an older definition, or SQL matching the current one.
 */
export type MetricKind = 'atomic' | 'derived'
export const KIND_LABEL: Record<MetricKind, string> = { atomic: '原子指标', derived: '派生指标' }
export const KIND_HINT: Record<MetricKind, string> = {
  atomic: '最基础的度量，如销量、库存量',
  derived: '在其它指标上计算得到，如售罄率、折扣率',
}

export type Additivity = 'additive' | 'semi' | 'non'
export const ADDITIVITY: Record<Additivity, { label: string; business: string; hint: string }> = {
  additive: { label: '可加', business: '能直接相加（如销量、金额）', hint: '任意维度、任意时间都能直接相加，如销量、金额' },
  semi: { label: '半可加', business: '不能跨日期相加，取期末值（如库存）', hint: '跨商品、门店可以相加，跨时间不能相加，统计周期内取期末快照，如库存' },
  non: { label: '不可加', business: '都不能直接相加（如单价、去重人数）', hint: '任何维度都不能直接相加，如单价、去重人数' },
}

/** 'create' and 'spec' are from when definitions were edited here; nothing writes them now. */
export type ChangeKind = 'create' | 'spec' | 'sql' | 'confirm'
export interface FieldChange { label: string; before: string; after: string }
export interface Change { at: string; kind: ChangeKind; note: string; fields: FieldChange[] }

/** 业务口径 of one metric. */
export interface Spec {
  /** Its place in the sample, which is the order metrics and groups are listed in. */
  row: number
  seq: number | null
  /** 指标归属 */
  group: string
  name: string
  formula: string
  definition: string
  unit: string
  remark: string
  /** The ontology object types the definition says it is about, by code. */
  objects: string[]
}

export const TECH_KEYS = ['code', 'timeField', 'additivity', 'sql', 'devOwner'] as const
export interface Tech {
  /** Lowercase snake case, unique across both kinds; required once there is SQL. */
  code: string
  /** Atomic only: the date column the statistical period filters on. */
  timeField: string
  /** Atomic only: how the SQL may add it up across dates. */
  additivity: Additivity
  sql: string
  devOwner: string
}

/** What this browser keeps for a metric. */
interface TechRecord extends Tech {
  /** The definition fingerprint the SQL was last saved or confirmed against; null before any SQL. */
  sqlBasis: string | null
  /** SQL saves and sync confirmations. */
  history: Change[]
  /** When the SQL side was last saved; empty before that. */
  updatedAt: string
}

export interface Metric extends Spec, TechRecord {
  /** Derived from the name, so it is safe in a Monaco model path. */
  id: string
  kind: MetricKind
}

const FIELD_LABEL: Record<keyof Tech, string> = {
  code: '英文编码', timeField: '时间字段', additivity: '跨日期能否相加', sql: 'SQL', devOwner: '开发负责人',
}

export const CODE_RULE = /^[a-z][a-z0-9_]*$/
const TECH_KEY = 'dv.metrics.demo.tech.v1'
const MAX_HISTORY = 30

export const blankTech = (): Tech => ({ code: '', timeField: '', additivity: 'additive', sql: '', devOwner: '' })
const blankRecord = (): TechRecord => ({ ...blankTech(), sqlBasis: null, history: [], updatedAt: '' })
export const pickTech = ({ code, timeField, additivity, sql, devOwner }: Tech): Tech => ({ code, timeField, additivity, sql, devOwner })

/** The definition fields that decide what the SQL computes; names, units and groups do not. */
export const specHash = (s: Pick<Spec, 'definition' | 'formula'>) => JSON.stringify([s.definition, s.formula])

export type Status = 'todo' | 'stale' | 'done'
export const STATUS_LABEL: Record<Status, string> = { todo: '待开发', stale: '待更新', done: '已开发' }
export const STATUS_HINT: Record<Status, string> = {
  todo: '还没有 SQL', stale: '写完 SQL 后口径又改了，SQL 可能需要同步', done: 'SQL 与当前口径一致',
}
export function statusOf(m: Metric): Status {
  if (!m.sql.trim()) return 'todo'
  return m.sqlBasis === specHash(m) ? 'done' : 'stale'
}

export interface MetricState {
  metrics: Metric[]
}

const idOf = (name: string) => 'm-' + Array.from(new TextEncoder().encode(name), (b) => b.toString(16).padStart(2, '0')).join('')

function readTech(): Record<string, TechRecord> {
  try {
    const t = JSON.parse(localStorage.getItem(TECH_KEY) ?? '')
    if (t && typeof t === 'object' && !Array.isArray(t)) return t
  } catch { /* nothing stored yet, or blocked storage */ }
  return {}
}

/** When the sample's own SQL counts as written. */
const SAMPLE_AT = '2026-11-03T10:00:00+08:00'

/** The warehouse side a sample metric ships with. */
function shipped(m: SampleMetric): TechRecord {
  const t = { ...blankTech(), ...m.tech }
  const written = !!t.sql.trim()
  return { ...t, sqlBasis: written ? specHash(m.basis ?? m) : null, history: [], updatedAt: written ? SAMPLE_AT : '' }
}

let tech = readTech()

const merged = (): Metric[] => SAMPLE_METRICS.map((m, i) => ({
  ...shipped(m), ...tech[m.name],
  row: i + 1, seq: i + 1, group: m.group, name: m.name, formula: m.formula, definition: m.definition, unit: m.unit, remark: m.remark ?? '',
  objects: m.objects, id: idOf(m.name), kind: m.kind,
}))

let state: MetricState = { metrics: merged() }
const listeners = new Set<() => void>()

function emit(patch: Partial<MetricState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

// Pick up SQL saved in another tab.
window.addEventListener('storage', (e) => {
  if (e.key !== TECH_KEY) return
  tech = readTech()
  emit({ metrics: merged() })
})

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const useMetricStore = () => useSyncExternalStore(subscribe, () => state)
export const getMetricState = () => state

/** In the sample's order. */
export const bySeq = (a: Metric, b: Metric) => ((a.seq ?? Infinity) - (b.seq ?? Infinity)) || a.row - b.row

/** The 指标归属 values, in the order they first appear. */
export function groupsOf(metrics: Metric[]) {
  return [...new Set([...metrics].sort((a, b) => a.row - b.row).map((m) => m.group))]
}

/** Atomic metrics a derived one's SQL uses. */
export const depsOf = (s: MetricState, derived: Pick<Metric, 'sql'>) => referencesOf(s, derived.sql)

/** Atomic metrics a SQL text mentions by code. */
export function referencesOf(s: MetricState, sql: string) {
  const ids = identifiers(sql)
  return s.metrics.filter((x) => x.kind === 'atomic' && !!x.code && ids.has(x.code.toLowerCase()))
}

const atomicCache = new Map<string, AtomicInfo>()
const derivedCache = new Map<string, DerivedInfo>()
const remember = <T>(cache: Map<string, T>, key: string, make: () => T) => {
  let v = cache.get(key)
  if (!v) {
    if (cache.size > 200) cache.clear()
    v = make()
    cache.set(key, v)
  }
  return v
}

/** A metric's parsed SQL, memoised by its text. */
export function atomicInfo(x: Pick<Metric, 'sql' | 'code' | 'timeField'>) {
  return remember(atomicCache, [x.code, x.timeField, x.sql].join('\u0000'),
    () => parseAtomic(x.sql, { code: x.code, timeField: x.timeField }))
}
export function derivedInfo(s: MetricState, x: Pick<Metric, 'sql' | 'code' | 'id'>) {
  const atomics = s.metrics.filter((a) => a.kind === 'atomic' && a.id !== x.id && a.code)
  const key = [x.code, x.sql, ...atomics.map((a) => a.code + ':' + a.timeField)].join('\u0000')
  return remember(derivedCache, key, () => parseDerived(x.sql, { code: x.code, metrics: atomics }))
}

/** The definition as plain text, for pasting into a chat. */
export function specText(x: Metric) {
  const lines = [`【${x.name}】${KIND_LABEL[x.kind]} · ${x.group}`, x.definition || '（还没有指标定义）']
  lines.push(`计算公式：${x.formula || '—'}`)
  if (x.unit) lines.push(`单位：${x.unit}`)
  if (x.remark) lines.push(`备注：${x.remark}`)
  if (x.devOwner) lines.push(`开发负责人：${x.devOwner}`)
  lines.push(`状态：${STATUS_LABEL[statusOf(x)]}${x.code ? `（${x.code}）` : ''}`)
  return lines.join('\n')
}

const fail = (message: string): never => { throw new Error(message) }
const names = (ms: Metric[]) => ms.map((x) => `「${x.name}」`).join('、')

function checkTech(s: MetricState, old: Metric, x: Tech) {
  const code = x.code.trim()
  if (x.sql.trim() && !code) fail('写了 SQL 就要填英文编码')
  if (code && !CODE_RULE.test(code)) fail('英文编码只能用小写字母、数字和下划线，并以字母开头')
  const dup = code && s.metrics.find((o) => o.id !== old.id && o.code.toLowerCase() === code.toLowerCase())
  if (dup) fail(`英文编码 ${code} 已被${KIND_LABEL[dup.kind]}「${dup.name}」使用`)
  if (old.kind === 'atomic' && old.code && old.code !== code) {
    const users = s.metrics.filter((o) => o.kind === 'derived' && identifiers(o.sql).has(old.code.toLowerCase()))
    if (users.length) fail(`编码 ${old.code} 被 ${users.length} 个派生指标的 SQL 引用（${names(users)}），先改这些 SQL 里的编码`)
  }
}

const fieldText = (key: keyof Tech, value: unknown) => (key === 'additivity' ? ADDITIVITY[value as Additivity].business : String(value ?? ''))

function diff(before: Tech, after: Tech) {
  return TECH_KEYS.filter((k) => before[k] !== after[k])
    .map((k) => ({ label: FIELD_LABEL[k], before: fieldText(k, before[k]), after: fieldText(k, after[k]) }))
}

const now = () => new Date().toISOString()

function find(id: string) {
  return state.metrics.find((x) => x.id === id) ?? fail('这个指标已经不存在了')
}

/** Store a metric's SQL side and show it; another tab's saves for other metrics are kept. */
function putTech(m: Metric, change: Change, patch: Partial<TechRecord>): Metric {
  tech = readTech()
  const record: TechRecord = { ...blankRecord(), ...pickTech(m), sqlBasis: m.sqlBasis, ...patch, updatedAt: change.at,
    history: [...m.history, change].slice(-MAX_HISTORY) }
  tech = { ...tech, [m.name]: record }
  try { localStorage.setItem(TECH_KEY, JSON.stringify(tech)) } catch { /* storage unavailable: keep it for this page load */ }
  emit({ metrics: merged() })
  return find(m.id)
}

export const metricApi = {
  /** Save the SQL side; the SQL now stands for the current definition. */
  async saveTech(id: string, input: Tech, note = ''): Promise<Metric> {
    const old = find(id)
    const x = { ...input, code: input.code.trim(), devOwner: input.devOwner.trim(), timeField: input.timeField.trim() }
    checkTech(state, old, x)
    const fields = diff(pickTech(old), x)
    if (!fields.length) return old
    const sqlBasis = x.sql.trim() ? specHash(old) : null
    return putTech(old, { at: now(), kind: 'sql', note: note.trim(), fields }, { ...x, sqlBasis })
  },

  /** The definition changed in a way the SQL already covers. */
  async confirmSync(id: string, note = ''): Promise<Metric> {
    const old = find(id)
    if (!old.sql.trim()) fail('还没有 SQL，不能标记为已同步')
    return putTech(old, { at: now(), kind: 'confirm', note: note.trim(), fields: [] }, { sqlBasis: specHash(old) })
  },

  /** Drop every SQL edit kept in this browser, back to the sample as shipped. */
  reset() {
    tech = {}
    try { localStorage.removeItem(TECH_KEY) } catch { /* storage unavailable */ }
    emit({ metrics: merged() })
  },
}

/** `11-05 14:30`, with the year when it is not this year. */
export function shortTime(iso: string) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  const md = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`
}
