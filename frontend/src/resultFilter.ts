/** Sentinel key for SQL NULL (distinct from literal "NULL" or empty string). */
export const NULL_KEY = '\0NULL'
/** Sentinel key for empty string "" (distinct from SQL NULL). */
export const EMPTY_KEY = '\0EMPTY'

/** Active column filters for a single query result, keyed by 0-based column index. */
export type ColumnFilters = Record<number, ReadonlySet<string>>

export type BucketSort = 'count_desc' | 'value_asc'

export interface ValueBucket {
  key: string
  label: string
  raw: unknown
  count: number
  isNull: boolean
  isEmpty: boolean
  searchText: string
}

export interface ColumnStats {
  buckets: ValueBucket[]
  totalRows: number
  nullCount: number
  maxCount: number
}

export function isNumericType(type: string): boolean {
  return /INT|LONG|SHORT|BYTE|DOUBLE|FLOAT|DECIMAL/i.test(type)
}

export function cellKey(value: unknown): string {
  if (value === null || value === undefined) return NULL_KEY
  if (value === '') return EMPTY_KEY
  return 'V:' + String(value)
}

export function keyLabel(key: string): string {
  if (key === NULL_KEY) return 'NULL'
  if (key === EMPTY_KEY) return '(空字符串)'
  return key.startsWith('V:') ? key.slice(2) : key
}

export function hasActiveFilters(filters: ColumnFilters): boolean {
  return Object.keys(filters).length > 0
}

/** Whether a row passes all active column filters (optionally ignoring one column for Excel-linked counts). */
export function rowMatchesFilters(row: unknown[], filters: ColumnFilters, excludeCol?: number): boolean {
  for (const colStr in filters) {
    const colIdx = Number(colStr)
    if (colIdx === excludeCol) continue
    const allowed = filters[colIdx]
    if (!allowed.has(cellKey(row[colIdx]))) return false
  }
  return true
}

export function countMatchingRows(rows: unknown[][], filters: ColumnFilters): number {
  if (!hasActiveFilters(filters)) return rows.length
  let matched = 0
  for (let i = 0; i < rows.length; i++) {
    if (rowMatchesFilters(rows[i], filters)) matched++
  }
  return matched
}

/** Compute value buckets for a column under Excel-style linked filtering (all OTHER columns' filters apply). */
export function computeColumnStats(rows: unknown[][], colIndex: number, filters: ColumnFilters): ColumnStats {
  const map = new Map<string, ValueBucket>()
  let totalRows = 0
  let nullCount = 0
  let maxCount = 0

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!rowMatchesFilters(row, filters, colIndex)) continue
    totalRows++
    const raw = row[colIndex]
    const key = cellKey(raw)
    if (key === NULL_KEY) nullCount++
    let bucket = map.get(key)
    if (!bucket) {
      const isNull = key === NULL_KEY
      const isEmpty = key === EMPTY_KEY
      const label = isNull ? 'NULL' : isEmpty ? '(空字符串)' : String(raw)
      bucket = {
        key,
        label,
        raw,
        count: 0,
        isNull,
        isEmpty,
        searchText: isEmpty ? '(空字符串) 空 empty' : label.toLowerCase(),
      }
      map.set(key, bucket)
    }
    bucket.count++
    if (bucket.count > maxCount) maxCount = bucket.count
  }

  return { buckets: Array.from(map.values()), totalRows, nullCount, maxCount }
}

function compareValueAsc(a: ValueBucket, b: ValueBucket, numeric: boolean): number {
  // Always keep NULL last, and empty string just before NULL.
  const rank = (x: ValueBucket) => (x.isNull ? 2 : x.isEmpty ? 1 : 0)
  const rDiff = rank(a) - rank(b)
  if (rDiff !== 0) return rDiff
  if (numeric) {
    const na = typeof a.raw === 'number' ? a.raw : Number(a.raw)
    const nb = typeof b.raw === 'number' ? b.raw : Number(b.raw)
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb
  }
  return a.label.localeCompare(b.label, 'zh-CN', { numeric: true })
}

export function sortBuckets(buckets: ValueBucket[], mode: BucketSort, colType: string): ValueBucket[] {
  const numeric = isNumericType(colType)
  return [...buckets].sort((a, b) => {
    if (mode === 'count_desc' && b.count !== a.count) return b.count - a.count
    return compareValueAsc(a, b, numeric)
  })
}

/** Compact label for the active filter bar chip. */
export function formatFilterSummary(selected: ReadonlySet<string>, maxShow = 2): string {
  if (selected.size === 0) return '无匹配'
  const labels: string[] = []
  let i = 0
  for (const key of selected) {
    if (i < maxShow) {
      const text = keyLabel(key)
      labels.push(text.length > 18 ? text.slice(0, 17) + '…' : text)
    }
    i++
  }
  const rest = selected.size - labels.length
  return rest > 0 ? `${labels.join(', ')} +${rest}` : labels.join(', ')
}
