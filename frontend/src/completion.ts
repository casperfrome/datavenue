import type * as Monaco from 'monaco-editor'
import { api, ident, type Column } from './api'

const KEYWORDS = [
  // Query clauses and joins.
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'WITH', 'DISTINCT', 'AS',
  'JOIN', 'LEFT JOIN', 'INNER JOIN', 'RIGHT JOIN', 'FULL OUTER JOIN', 'CROSS JOIN', 'LEFT SEMI JOIN', 'LEFT ANTI JOIN',
  'ON', 'UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT', 'DESC', 'ASC',
  // Predicates and conditional expressions.
  'AND', 'OR', 'NOT', 'IN', 'EXISTS', 'IS NULL', 'IS NOT NULL', 'LIKE', 'BETWEEN',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  // Literals.
  'NULL', 'TRUE', 'FALSE',
  // Numeric types.
  'TINYINT', 'SMALLINT', 'INT', 'INTEGER', 'BIGINT', 'FLOAT', 'DOUBLE', 'DECIMAL',
  // Other Spark SQL types.
  'STRING', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'BINARY', 'ARRAY', 'MAP', 'STRUCT',
  // Functions and window expressions.
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CAST', 'COALESCE', 'DATE_FORMAT', 'TO_DATE', 'CURRENT_DATE',
  'ROW_NUMBER() OVER', 'OVER', 'PARTITION BY',
]

const allNames = new Set<string>()
const nameToId = new Map<string, string>()
const ambiguousNames = new Set<string>()
const columnsById = new Map<string, Column[]>()
const pending = new Map<string, Promise<void>>()
let registered = false
let bindingsProvider: (() => Record<string, string>) | null = null

export function setBindingsProvider(fn: () => Record<string, string>) {
  bindingsProvider = fn
}

/** Monaco model paths of metric editors start with this, then the metric kind. */
export const METRIC_MODEL = 'dv-metric-'

/** Monaco model paths of monitor Spark SQL WHERE editors start with this prefix. */
export const MONITOR_WHERE_MODEL = 'dv-monitor-where-'

const WHERE_KEYWORDS = [
  'AND', 'OR', 'NOT', 'IN', 'NOT IN', 'IS NULL', 'IS NOT NULL', 'LIKE', 'RLIKE', 'ILIKE', 'BETWEEN',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'NULL', 'TRUE', 'FALSE',
  'CAST', 'TRY_CAST', 'COALESCE', 'NVL', 'IF', 'NULLIF',
  'TRIM', 'LOWER', 'UPPER', 'LENGTH', 'CHAR_LENGTH', 'SUBSTRING', 'INSTR', 'STARTSWITH', 'ENDSWITH', 'CONTAINS',
  'REGEXP_REPLACE', 'REGEXP_EXTRACT', 'REGEXP_LIKE',
  'TO_DATE', 'TRY_TO_DATE', 'DATE_FORMAT', 'CURRENT_DATE', 'DATEDIFF', 'DATE_ADD', 'DATE_SUB',
  'SPLIT', 'SIZE', 'ARRAY_CONTAINS',
]

const monitorWhereColumns = new Map<string, Column[]>()

export function registerMonitorWhereColumns(modelPath: string, columns: Column[]): () => void {
  const key = modelPath.startsWith('/') ? modelPath : `/${modelPath}`
  monitorWhereColumns.set(key, columns)
  return () => {
    if (monitorWhereColumns.get(key) === columns) {
      monitorWhereColumns.delete(key)
    }
  }
}

/** What the metric page tells the editors: atomic metrics to suggest, and the fact tables a derived SQL reaches. */
interface MetricSource {
  atomics: () => { code: string; name: string; detail: string; doc: string }[]
  tables: (sql: string) => string[]
}
let metricSource: MetricSource | null = null
export function setMetricSource(source: MetricSource) {
  metricSource = source
}

const namesListeners = new Set<() => void>()

export async function loadNames() {
  const rows = await api.names()
  allNames.clear()
  nameToId.clear()
  ambiguousNames.clear()
  columnsById.clear()
  pending.clear()
  for (const r of rows) {
    allNames.add(r.name)
    if (ambiguousNames.has(r.name)) continue
    if (nameToId.has(r.name)) {
      nameToId.delete(r.name)
      ambiguousNames.add(r.name)
    } else {
      nameToId.set(r.name, r.id)
    }
  }
  namesListeners.forEach((f) => f())
}

/** Called whenever the catalog names are (re)loaded; returns an unsubscribe. */
export function onNamesLoaded(f: () => void) {
  namesListeners.add(f)
  return () => { namesListeners.delete(f) }
}

/** Whether a table name already maps to a unique dataset without asking the server. */
export function knownDataset(name: string, bindings: Record<string, string>) {
  return name in bindings || nameToId.has(name)
}

export function rememberColumns(id: string, columns: Column[]) {
  columnsById.set(id, columns)
}

/** Datasets mentioned in the text, matched against tab bindings first and then the catalog. */
function mentioned(text: string, bindings: Record<string, string>): string[] {
  const ids = new Set<string>()
  for (const m of text.matchAll(/`((?:[^`]|``)+)`|([\w一-鿿]+)/g)) {
    const name = m[1]?.replace(/``/g, '`') ?? m[2]
    const id = bindings[name] ?? nameToId.get(name)
    if (id) ids.add(id)
  }
  return [...ids]
}

function fetchMissing(ids: string[]): Promise<unknown> {
  const missing = ids.filter((id) => !columnsById.has(id) && !pending.has(id))
  if (missing.length) {
    const batch = api.columns(missing).catch(() => null)
    for (const id of missing) {
      pending.set(id, batch.then(async (cached) => {
        const cols = cached && (cached[id] ?? (await api.dataset(id).catch(() => null))?.columns)
        if (cols) columnsById.set(id, cols)
        pending.delete(id)
      }))
    }
  }
  return Promise.all(ids.map((id) => pending.get(id)))
}

/** A dataset's columns, from the cache or fetched; null when they cannot be loaded. */
export async function columnsOf(id: string): Promise<Column[] | null> {
  await fetchMissing([id])
  return columnsById.get(id) ?? null
}

export type Resolved = { id: string } | { error: 'missing' | 'ambiguous' }

/** The dataset a table name in SQL means: the tab's own binding first, then the catalog. */
export async function resolveDataset(name: string, bindings: Record<string, string>): Promise<Resolved> {
  if (name in bindings) return { id: bindings[name] }
  if (ambiguousNames.has(name)) return { error: 'ambiguous' }
  const id = nameToId.get(name)
  if (id) return { id }
  const hits = await api.lookup(name)
  return hits.length === 1 ? { id: hits[0].id } : { error: hits.length ? 'ambiguous' : 'missing' }
}

export function registerCompletion(monaco: typeof Monaco) {
  if (registered) return
  registered = true
  monaco.languages.registerCompletionItemProvider('sql', {
    triggerCharacters: ['.', '`'],
    async provideCompletionItems(model, position, _context, token) {
      const word = model.getWordUntilPosition(position)
      const line = model.getLineContent(position.lineNumber)
      const hasOpenBacktick = word.startColumn > 1 && line[word.startColumn - 2] === '`'
      const hasCloseBacktick = hasOpenBacktick && line[word.endColumn - 1] === '`'
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
      const identRange = hasOpenBacktick
        ? new monaco.Range(position.lineNumber, word.startColumn - 1, position.lineNumber, word.endColumn + (hasCloseBacktick ? 1 : 0))
        : range
      const K = monaco.languages.CompletionItemKind
      if (model.uri.path.includes(MONITOR_WHERE_MODEL)) {
        const cols = monitorWhereColumns.get(model.uri.path) ?? []
        const items: Monaco.languages.CompletionItem[] = cols.map((c) => ({
          label: { label: c.name, description: c.type },
          kind: K.Field,
          insertText: ident(c.name),
          filterText: hasOpenBacktick ? '`' + c.name : c.name,
          detail: c.comment,
          range: identRange,
          sortText: '0' + c.name,
        }))
        if (!hasOpenBacktick) {
          for (const k of WHERE_KEYWORDS) {
            items.push({ label: k, kind: K.Keyword, insertText: k, range, sortText: '1' + k })
          }
        }
        return { suggestions: items }
      }
      // Derived metric SQL has no FROM: offer metric codes and the columns of the referenced metrics' fact tables.
      const derived = model.uri.path.includes(METRIC_MODEL + 'derived')
      const bindings = derived ? {} : (bindingsProvider?.() ?? {})
      const text = derived ? (metricSource?.tables(model.getValue()) ?? []).map(ident).join(' ') : model.getValue()
      const ids = mentioned(text, bindings)
      if (ids.length) {
        await fetchMissing(ids)
        if (token.isCancellationRequested) return { suggestions: [] }
      }
      const items: Monaco.languages.CompletionItem[] = []
      for (const id of ids) {
        for (const c of columnsById.get(id) ?? []) {
          items.push({
            label: { label: c.name, description: c.type },
            kind: K.Field,
            insertText: ident(c.name),
            filterText: hasOpenBacktick ? '`' + c.name : c.name,
            detail: c.comment,
            range: identRange,
            sortText: '0' + c.name,
          })
        }
      }
      if (derived) {
        for (const m of metricSource?.atomics() ?? []) {
          items.push({ label: { label: m.code, description: m.name }, kind: K.Variable, insertText: m.code, detail: m.detail,
            documentation: { value: m.doc }, filterText: m.code + ' ' + m.name, range, sortText: '00' + m.code })
        }
      }
      const prefix = word.word.toLowerCase()
      if ((prefix.length >= 1 || hasOpenBacktick) && !derived) {
        let n = 0
        for (const name of allNames) {
          if (prefix && !name.toLowerCase().includes(prefix)) continue
          items.push({
            label: name,
            kind: K.Class,
            insertText: ident(name),
            filterText: hasOpenBacktick ? '`' + name : name,
            range: identRange,
            sortText: '1' + name,
          })
          if (++n >= 200) break
        }
      }
      if (!hasOpenBacktick) {
        for (const k of KEYWORDS) items.push({ label: k, kind: K.Keyword, insertText: k, range, sortText: '2' + k })
      }
      return { suggestions: items }
    },
  })
  monaco.languages.registerHoverProvider('sql', {
    provideHover(model, position) {
      if (!model.uri.path.includes(METRIC_MODEL) || !metricSource) return null
      const w = model.getWordAtPosition(position)
      const m = w && metricSource.atomics().find((x) => x.code.toLowerCase() === w.word.toLowerCase())
      if (!w || !m) return null
      return {
        range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn),
        contents: [{ value: `**${m.name}** \`${m.code}\` · ${m.detail}` }, { value: m.doc }],
      }
    },
  })
}
