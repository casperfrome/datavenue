import {
  themeQuartz,
  type ColDef,
  type GridApi,
  type ICellRendererParams,
  type IHeaderParams,
  type SortDirection,
} from 'ag-grid-community'
import { AgGridReact } from 'ag-grid-react'
import { ArrowDown, ArrowUp, Check, Code2, Copy, Download, Filter, Search, X } from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { MonitorResultDetail, MonitorSpecialChar } from '../../api'
import {
  formatFilterSummary,
  hasActiveFilters,
  rowMatchesFilters,
  type ColumnFilters,
} from '../../resultFilter'
import ColumnFilterPopover from '../ColumnFilterPopover'
import { IconButton } from '../Tooltip'

const gridTheme = themeQuartz.withParams({
  fontSize: 12.5,
  rowHeight: 32,
  headerHeight: 34,
  spacing: 5,
  borderRadius: 0,
  wrapperBorderRadius: 0,
  headerFontWeight: 600,
  headerBackgroundColor: '#f8fafc',
  headerTextColor: '#475569',
  oddRowBackgroundColor: '#fcfdff',
  rowHoverColor: '#f1f5f9',
  borderColor: '#eef2f7',
  accentColor: '#2563eb',
  wrapperBorder: false,
})

const ROWNUM_COL_ID = '__detail_rownum'

export interface DetailExternalFilter {
  label: string
  value: string
  predicate: (row: Record<string, unknown>) => boolean
}

interface HighlightRule {
  charValue: string
  isRegex: boolean
  displayToken: string
  matchMode: 'any' | 'edge' | 'smart'
  name: string
}

interface DetailFilterAnchor {
  colIndex: number
  rect: { left: number; right: number; top: number; bottom: number }
}

interface DetailFilterHeaderContextValue {
  filters: ColumnFilters
  openCol: number | null
  onToggleFilter: (colIndex: number, el: HTMLElement) => void
}

const DetailFilterHeaderContext = createContext<DetailFilterHeaderContextValue>({
  filters: {},
  openCol: null,
  onToggleFilter: () => {},
})

interface DetailHeaderProps extends IHeaderParams<Record<string, unknown>> {
  colIndex: number
}

function DetailColumnHeader(params: DetailHeaderProps) {
  const { filters, openCol, onToggleFilter } = useContext(DetailFilterHeaderContext)
  const [sort, setSort] = useState<SortDirection>(() => params.column.getSort() ?? null)
  const [sortIndex, setSortIndex] = useState<number | null>(() => params.column.getSortIndex() ?? null)

  useEffect(() => {
    const sync = () => {
      setSort(params.column.getSort() ?? null)
      setSortIndex(params.column.getSortIndex() ?? null)
    }
    sync()
    params.column.addEventListener('sortChanged', sync)
    return () => {
      params.column.removeEventListener('sortChanged', sync)
    }
  }, [params.column])

  const filtered = filters[params.colIndex] !== undefined
  const open = openCol === params.colIndex

  return (
    <div className="rf-header">
      <div
        className="rf-header-main"
        title={params.displayName}
        onClick={(e) => {
          if (params.enableSorting) params.progressSort(e.shiftKey)
        }}
      >
        <span className="rf-header-name">{params.displayName}</span>
        {sort && (
          <span className="rf-sort-ind" aria-hidden="true">
            {sort === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />}
            {sortIndex != null && sortIndex > 0 && <span className="rf-sort-idx">{sortIndex + 1}</span>}
          </span>
        )}
      </div>
      <button
        type="button"
        className={'rf-filter-btn' + (filtered ? ' active' : '') + (open ? ' open' : '')}
        aria-label={`筛选 ${params.displayName}`}
        aria-expanded={open}
        data-filter-trigger={params.colIndex}
        title={filtered ? `已筛选 ${params.displayName}（点击修改）` : `筛选 ${params.displayName}`}
        onClick={(e) => {
          e.stopPropagation()
          onToggleFilter(params.colIndex, e.currentTarget)
        }}
      >
        <Filter size={11} fill={filtered ? 'currentColor' : 'none'} />
      </button>
    </div>
  )
}

const SMART_WORD_RE = /^[A-Za-z0-9\u4e00-\u9fff]$/
const SMART_EN_RE = /^[A-Za-z]$/

function isAllowedSmartSpace(raw: string, idx: number): boolean {
  if (idx <= 0 || idx >= raw.length - 1) return false
  const prev = raw[idx - 1]
  const next = raw[idx + 1]
  return SMART_WORD_RE.test(prev) && SMART_WORD_RE.test(next) && (SMART_EN_RE.test(prev) || SMART_EN_RE.test(next))
}

function toJsRegexSource(pattern: string): string {
  // Convert Java/Spark \uXXXX escapes or keep standard escapes; JS RegExp with 'u' handles \uXXXX and \p{...}.
  return pattern.replace(/\\p\{Cntrl\}/g, '[\\x00-\\x1F\\x7F]')
}

function compileSafeRegex(pattern: string, flags: string): RegExp | null {
  try {
    return new RegExp(toJsRegexSource(pattern), flags)
  } catch {
    try {
      return new RegExp(pattern, flags.replace('u', ''))
    } catch {
      return null
    }
  }
}

function renderHighlightedSpecialChars(raw: string, rules: HighlightRule[]): ReactNode {
  if (!raw || !rules.length) return <span>{raw}</span>
  type Span = { start: number; end: number; token: string; title: string }
  const spans: Span[] = []

  for (const r of rules) {
    if (!r.charValue) continue
    if (!r.isRegex) {
      const needle = r.charValue
      const n = needle.length
      if (r.matchMode === 'smart' && needle === ' ') {
        for (let idx = 0; idx < raw.length; idx++) {
          if (raw[idx] === ' ' && !isAllowedSmartSpace(raw, idx)) {
            spans.push({ start: idx, end: idx + 1, token: r.displayToken, title: r.name })
          }
        }
      } else if (r.matchMode === 'edge') {
        let pos = 0
        while (pos + n <= raw.length && raw.startsWith(needle, pos)) {
          spans.push({ start: pos, end: pos + n, token: r.displayToken, title: r.name })
          pos += n
        }
        let endPos = raw.length
        while (endPos - n >= pos && raw.startsWith(needle, endPos - n)) {
          spans.push({ start: endPos - n, end: endPos, token: r.displayToken, title: r.name })
          endPos -= n
        }
      } else {
        let pos = 0
        while (pos <= raw.length - n) {
          const idx = raw.indexOf(needle, pos)
          if (idx === -1) break
          spans.push({ start: idx, end: idx + n, token: r.displayToken, title: r.name })
          pos = idx + n
        }
      }
    } else if (r.matchMode === 'edge') {
      const leadRe = compileSafeRegex(`^(?:${r.charValue})`, 'u')
      const mLead = leadRe?.exec(raw)
      if (mLead && mLead[0].length > 0 && mLead.index === 0) {
        spans.push({ start: 0, end: mLead[0].length, token: r.displayToken, title: r.name })
      }
      const tailRe = compileSafeRegex(`(?:${r.charValue})$`, 'u')
      const mTail = tailRe?.exec(raw)
      if (mTail && mTail[0].length > 0 && mTail.index + mTail[0].length === raw.length) {
        spans.push({ start: mTail.index, end: raw.length, token: r.displayToken, title: r.name })
      }
    } else {
      const re = compileSafeRegex(r.charValue, 'gu')
      if (re) {
        let m: RegExpExecArray | null
        let guard = 0
        while ((m = re.exec(raw)) !== null && guard++ < 500) {
          if (m[0].length === 0) {
            re.lastIndex += 1
            continue
          }
          spans.push({ start: m.index, end: m.index + m[0].length, token: r.displayToken, title: r.name })
        }
      }
    }
  }

  if (!spans.length) return <span>{raw}</span>
  spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const nodes: ReactNode[] = []
  let cursor = 0
  let key = 0
  for (const sp of spans) {
    if (sp.start < cursor) continue
    if (sp.start > cursor) nodes.push(<span key={key++}>{raw.slice(cursor, sp.start)}</span>)
    const slice = raw.slice(sp.start, sp.end)
    const cp = [...slice].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ')
    nodes.push(
      <span key={key++} className="mon-sc-tok" title={`${sp.title} (${cp})`}>
        {sp.token}
      </span>,
    )
    cursor = sp.end
  }
  if (cursor < raw.length) nodes.push(<span key={key++}>{raw.slice(cursor)}</span>)
  return <span>{nodes}</span>
}

function buildNullCleanRegex(specialChars: MonitorSpecialChar[]): RegExp {
  const parts: string[] = []
  for (const ch of specialChars) {
    if (!ch.enabled || !ch.usedForNullClean || !ch.charValue) continue
    if (ch.isRegex) {
      parts.push(`(?:${toJsRegexSource(ch.charValue)})`)
    } else {
      parts.push(ch.charValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    }
  }
  if (!parts.length) return /[ \t\r\n\u3000\u00a0\u200b\ufeff]+/g
  return compileSafeRegex(`(?:${parts.join('|')})+`, 'gu') ?? /[ \t\r\n\u3000\u00a0\u200b\ufeff]+/g
}

function toDetailCsv(columns: { key: string; label: string }[], rows: Record<string, unknown>[]): string {
  const cell = (v: unknown) => {
    if (v == null) return ''
    const s = String(v)
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [columns.map((c) => cell(c.label)).join(',')]
  for (const row of rows) {
    lines.push(columns.map((c) => cell(row[c.key])).join(','))
  }
  return '\ufeff' + lines.join('\r\n')
}

function toDetailTsv(columns: { key: string; label: string }[], rows: Record<string, unknown>[]): string {
  const cell = (v: unknown) => {
    if (v == null) return ''
    return String(v).replace(/\r?\n/g, ' ').replace(/\t/g, ' ')
  }
  const lines = [columns.map((c) => cell(c.label)).join('\t')]
  for (const row of rows) {
    lines.push(columns.map((c) => cell(row[c.key])).join('\t'))
  }
  return lines.join('\n')
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // fall through to textarea fallback
    }
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  const ok = document.execCommand('copy')
  document.body.removeChild(ta)
  if (!ok) throw new Error('浏览器禁止剪贴板写入')
}

function sanitizeFileBase(raw: string): string {
  const cleaned = raw.replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, '_').trim().slice(0, 110)
  return cleaned || 'monitor_detail'
}

export default function DetailGrid({
  result,
  csvFileBaseName,
  specialChars = [],
  externalFilter = null,
  onClearExternalFilter,
  height = 380,
  onOpenSql,
}: {
  result: MonitorResultDetail
  csvFileBaseName?: string
  specialChars?: MonitorSpecialChar[]
  externalFilter?: DetailExternalFilter | null
  onClearExternalFilter?: () => void
  height?: number
  onOpenSql?: () => void
}) {
  const [search, setSearch] = useState('')
  const [tagFilter, setTagFilter] = useState<string>('')
  const [colFilters, setColFilters] = useState<ColumnFilters>({})
  const [openAnchor, setOpenAnchor] = useState<DetailFilterAnchor | null>(null)
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null)
  const gridApiRef = useRef<GridApi<Record<string, unknown>> | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    setSearch('')
    setTagFilter('')
    setColFilters({})
    setOpenAnchor(null)
    setCopyFeedback(null)
  }, [result.id])

  useEffect(() => () => {
    clearTimeout(copyTimerRef.current)
  }, [])

  const highlightRules = useMemo<HighlightRule[]>(() => {
    const byCode = new Map(specialChars.map((c) => [c.code, c]))
    const meta = (result.summary?.meta as Record<string, unknown> | undefined) ?? {}
    const metaActive = meta.activeChars as { code?: string; name?: string; displayToken?: string; matchMode?: 'any' | 'edge' | 'smart' }[] | undefined
    if (metaActive && metaActive.length > 0) {
      const list: HighlightRule[] = []
      for (const a of metaActive) {
        const full = a.code ? byCode.get(a.code) : undefined
        if (full) {
          list.push({
            charValue: full.charValue,
            isRegex: full.isRegex,
            displayToken: a.displayToken || full.displayToken,
            matchMode: a.matchMode || full.matchMode,
            name: a.name || full.name,
          })
        }
      }
      if (list.length > 0) return list
    }
    return specialChars
      .filter((c) => c.enabled)
      .map((c) => ({
        charValue: c.charValue,
        isRegex: c.isRegex,
        displayToken: c.displayToken,
        matchMode: c.matchMode,
        name: c.name,
      }))
  }, [result.summary, specialChars])

  const cleanWhitespace = useMemo(() => {
    const meta = (result.summary?.meta as Record<string, unknown> | undefined) ?? {}
    return meta.cleanWhitespace !== false
  }, [result.summary])

  const nullCleanRegex = useMemo(() => buildNullCleanRegex(specialChars), [specialChars])

  // Determine a natural quick-filter column per module (e.g., anomaly type / field name / diff type).
  const facetKey = useMemo(() => {
    const keys = result.detailColumns.map((c) => c.key)
    if (keys.includes('__anomaly_type')) return '__anomaly_type'
    if (keys.includes('__diff_type')) return '__diff_type'
    if (keys.includes('__field_name')) return '__field_name'
    return null
  }, [result.detailColumns])

  const facetValues = useMemo(() => {
    if (!facetKey) return []
    const counts = new Map<string, number>()
    for (const r of result.detailRows) {
      const v = String(r[facetKey] ?? '')
      if (!v) continue
      counts.set(v, (counts.get(v) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
  }, [facetKey, result.detailRows])

  const preFilteredRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return result.detailRows.filter((row) => {
      if (externalFilter && !externalFilter.predicate(row)) return false
      if (tagFilter && facetKey && String(row[facetKey] ?? '') !== tagFilter) return false
      if (!q) return true
      return Object.values(row).some((v) => v != null && String(v).toLowerCase().includes(q))
    })
  }, [result.detailRows, search, tagFilter, facetKey, externalFilter])

  const colKeys = useMemo(() => result.detailColumns.map((c) => c.key), [result.detailColumns])

  // Matrix aligned with detailColumns for Excel-style ColumnFilterPopover stats & matching.
  const preFilteredMatrix = useMemo(
    () => preFilteredRows.map((row) => colKeys.map((k) => row[k])),
    [preFilteredRows, colKeys],
  )

  const hasColFilter = hasActiveFilters(colFilters)

  const filteredRows = useMemo(() => {
    if (!hasColFilter) return preFilteredRows
    const out: Record<string, unknown>[] = []
    for (let i = 0; i < preFilteredRows.length; i++) {
      if (rowMatchesFilters(preFilteredMatrix[i], colFilters)) {
        out.push(preFilteredRows[i])
      }
    }
    return out
  }, [preFilteredRows, preFilteredMatrix, colFilters, hasColFilter])

  const isFiltered = Boolean(search.trim() || tagFilter || externalFilter || hasColFilter)

  const handleToggleFilter = useCallback((colIndex: number, el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    const rect = { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
    setOpenAnchor((prev) => (prev && prev.colIndex === colIndex ? null : { colIndex, rect }))
  }, [])

  const handleApplyColFilter = useCallback((colIndex: number, selected: Set<string> | null) => {
    setColFilters((cur) => {
      const next: ColumnFilters = { ...cur }
      if (selected === null) delete next[colIndex]
      else next[colIndex] = selected
      return next
    })
  }, [])

  const handleRemoveColFilter = useCallback((colIndex: number) => {
    setColFilters((cur) => {
      const next: ColumnFilters = { ...cur }
      delete next[colIndex]
      return next
    })
  }, [])

  const handleClearAllColFilters = useCallback(() => {
    setColFilters({})
    setOpenAnchor(null)
  }, [])

  const headerCtx = useMemo<DetailFilterHeaderContextValue>(
    () => ({
      filters: colFilters,
      openCol: openAnchor?.colIndex ?? null,
      onToggleFilter: handleToggleFilter,
    }),
    [colFilters, openAnchor?.colIndex, handleToggleFilter],
  )

  const activeColChips = useMemo(() => {
    if (!hasColFilter) return []
    return Object.entries(colFilters)
      .map(([idxStr, selected]) => {
        const colIndex = Number(idxStr)
        const col = result.detailColumns[colIndex]
        return col ? { colIndex, key: col.key, label: col.label, selected } : null
      })
      .filter((x): x is { colIndex: number; key: string; label: string; selected: ReadonlySet<string> } => x !== null)
      .sort((a, b) => a.colIndex - b.colIndex)
  }, [colFilters, hasColFilter, result.detailColumns])

  const colDefs = useMemo<ColDef<Record<string, unknown>>[]>(() => {
    const cols: ColDef<Record<string, unknown>>[] = [
      {
        colId: ROWNUM_COL_ID,
        headerName: '#',
        valueGetter: (p) => (p.node?.rowIndex ?? 0) + 1,
        width: 52,
        pinned: 'left',
        sortable: false,
        resizable: false,
        suppressMovable: true,
        cellClass: 'rownum num',
      },
    ]
    result.detailColumns.forEach((c, idx) => {
      const col: ColDef<Record<string, unknown>> = {
        colId: c.key,
        field: c.key,
        headerName: c.label,
        headerComponent: DetailColumnHeader,
        headerComponentParams: { colIndex: idx },
        sortable: true,
        resizable: true,
        minWidth: c.key === '__dup_count' || c.key === '__missing_count' ? 96 : 124,
        flex: c.key === '__raw_value' || c.key === '__missing_fields' ? 1.4 : 1,
      }
      if (c.key === '__raw_value' && result.module === 'format_spec') {
        col.cellRenderer = (p: ICellRendererParams) =>
          p.value == null ? <span className="mon-null-badge">NULL</span> : renderHighlightedSpecialChars(String(p.value), highlightRules)
      } else if (c.key === '__source_value' && result.module === 'multi_source_diff') {
        col.cellRenderer = (p: ICellRendererParams) =>
          p.value == null || p.value === ''
            ? <span className="mon-null-badge">空</span>
            : <span className="mon-diff-src">{String(p.value)}</span>
      } else if (c.key === '__target_value' && result.module === 'multi_source_diff') {
        col.cellRenderer = (p: ICellRendererParams) =>
          p.value == null || p.value === ''
            ? <span className="mon-null-badge">空</span>
            : <span className="mon-diff-tgt">{String(p.value)}</span>
      } else if (result.module === 'missing_value' && !c.key.startsWith('__')) {
        col.cellRenderer = (p: ICellRendererParams) => {
          if (p.value == null) return <span className="mon-null-badge">空值</span>
          const str = String(p.value)
          const isBlank = cleanWhitespace ? str.replace(nullCleanRegex, '') === '' : str === ''
          return isBlank ? <span className="mon-null-badge">空值</span> : str
        }
      } else {
        col.cellRenderer = (p: ICellRendererParams) =>
          p.value == null ? <span className="null-cell">NULL</span> : String(p.value)
      }
      cols.push(col)
    })
    return cols
  }, [result.detailColumns, result.module, highlightRules, cleanWhitespace, nullCleanRegex])

  const getOrderedVisibleRows = useCallback((): Record<string, unknown>[] => {
    const apiRef = gridApiRef.current
    if (apiRef && !apiRef.isDestroyed()) {
      const rows: Record<string, unknown>[] = []
      apiRef.forEachNodeAfterFilterAndSort((node) => {
        if (node.data) rows.push(node.data)
      })
      return rows
    }
    return filteredRows
  }, [filteredRows])

  const handleExportCsv = () => {
    const rows = getOrderedVisibleRows()
    if (rows.length === 0) return
    const csv = toDetailCsv(result.detailColumns, rows)
    const base = sanitizeFileBase(csvFileBaseName || `${result.ruleName || 'monitor_result'}_${result.id}`)
    const suffix = isFiltered ? '_筛选' : ''
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const a = Object.assign(document.createElement('a'), { href: url, download: `${base}${suffix}.csv` })
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const handleCopyTable = async () => {
    const rows = getOrderedVisibleRows()
    if (rows.length === 0) return
    try {
      await copyTextToClipboard(toDetailTsv(result.detailColumns, rows))
      setCopyFeedback(`已复制 ${rows.length.toLocaleString()} 行`)
    } catch {
      setCopyFeedback('复制失败')
    }
    clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopyFeedback(null), 2000)
  }

  const openColDef = openAnchor ? result.detailColumns[openAnchor.colIndex] : null

  return (
    <div className="mon-detail-box">
      <div className="mon-detail-bar">
        <div className="search" style={{ margin: 0, width: 240, height: 26 }}>
          <Search size={13} className="muted" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索异常明细（主键 / 字段 / 值）"
          />
          {search && (
            <button type="button" className="icon-btn" style={{ width: 18, height: 18 }} onClick={() => setSearch('')}>
              <X size={12} />
            </button>
          )}
        </div>
        {externalFilter && (
          <span className="mon-chart-filter-pill">
            <Filter size={11} />
            <span>{externalFilter.label}：<strong>{externalFilter.value}</strong></span>
            {onClearExternalFilter && (
              <button type="button" onClick={onClearExternalFilter} title="清除图表联动筛选" aria-label="清除图表联动筛选">
                <X size={11} />
              </button>
            )}
          </span>
        )}
        {facetValues.length > 1 && (
          <div className="mon-chip-row">
            <button
              type="button"
              className={'mon-filter-chip' + (!tagFilter ? ' on' : '')}
              onClick={() => setTagFilter('')}
            >
              全部 ({result.detailRows.length})
            </button>
            {facetValues.map(([val, cnt]) => (
              <button
                key={val}
                type="button"
                className={'mon-filter-chip' + (tagFilter === val ? ' on' : '')}
                onClick={() => setTagFilter(tagFilter === val ? '' : val)}
              >
                {val} ({cnt})
              </button>
            ))}
          </div>
        )}
        <span className="grow" />
        <span className="small muted num">
          显示 {filteredRows.length.toLocaleString()} / {result.detailRows.length.toLocaleString()} 条
          {result.detailTruncated ? '（已按明细上限截断，汇总为全量精确值）' : ''}
        </span>
        {onOpenSql && (
          <button type="button" className="btn" onClick={onOpenSql}>
            <Code2 size={13} />查看 Spark SQL
          </button>
        )}
        {result.detailRows.length > 0 && (
          <>
            <button
              type="button"
              className="btn"
              disabled={filteredRows.length === 0}
              onClick={() => { void handleCopyTable() }}
              title="将当前筛选并排序后的异常明细复制为制表符分隔（TSV），可直接粘贴到 Excel 或飞书表格"
            >
              {copyFeedback ? <Check size={13} style={{ color: 'var(--mon-ok)' }} /> : <Copy size={13} />}
              {copyFeedback || (isFiltered ? `复制筛选 (${filteredRows.length.toLocaleString()})` : '复制表格')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={filteredRows.length === 0}
              onClick={handleExportCsv}
              title={isFiltered ? `导出当前筛选并排序后的 ${filteredRows.length.toLocaleString()} 条异常明细为 CSV` : '导出全部异常明细为 CSV'}
            >
              <Download size={13} />
              {isFiltered ? `导出筛选 CSV (${filteredRows.length.toLocaleString()})` : '导出 CSV'}
            </button>
          </>
        )}
      </div>

      {activeColChips.length > 0 && (
        <div className="rf-bar mon-detail-rf-bar" role="region" aria-label="当前列筛选条件">
          <Filter size={12} className="rf-bar-icon" />
          <div className="rf-chips">
            {activeColChips.map((chip) => (
              <span key={chip.colIndex} className="rf-chip">
                <button
                  type="button"
                  className="rf-chip-btn"
                  data-filter-trigger={chip.colIndex}
                  title={`编辑 ${chip.label} 的筛选条件`}
                  onClick={(e) => {
                    gridApiRef.current?.ensureColumnVisible(chip.key)
                    handleToggleFilter(chip.colIndex, e.currentTarget)
                  }}
                >
                  <span className="rf-chip-col">{chip.label}:</span>
                  <span className="rf-chip-val">{formatFilterSummary(chip.selected)}</span>
                </button>
                <IconButton
                  label={`移除 ${chip.label} 筛选`}
                  className="icon-btn chip-remove"
                  onClick={() => handleRemoveColFilter(chip.colIndex)}
                >
                  <X size={11} />
                </IconButton>
              </span>
            ))}
          </div>
          <button type="button" className="link rf-clear-all" onClick={handleClearAllColFilters}>
            清除全部筛选
          </button>
        </div>
      )}

      {result.detailRows.length === 0 ? (
        <div className="mon-empty" style={{ padding: '28px 16px' }}>
          {result.status === 'passed' ? '本次检测全部通过，无异常明细。' : '当前无异常明细样本。'}
        </div>
      ) : (
        <div className="mon-detail-grid" style={{ height }}>
          <DetailFilterHeaderContext.Provider value={headerCtx}>
            <AgGridReact<Record<string, unknown>>
              theme={gridTheme}
              rowData={filteredRows}
              columnDefs={colDefs}
              defaultColDef={{ sortable: true, resizable: true, filter: false }}
              enableCellTextSelection
              ensureDomOrder
              suppressDragLeaveHidesColumns
              animateRows={false}
              overlayNoRowsTemplate={
                isFiltered
                  ? '<span class="muted">没有符合当前筛选条件的异常明细</span>'
                  : '<span class="muted">当前无异常明细</span>'
              }
              onModelUpdated={(e) => {
                if (!e.api.isDestroyed()) e.api.refreshCells({ columns: [ROWNUM_COL_ID], force: true })
              }}
              onGridReady={(e) => {
                gridApiRef.current = e.api
              }}
            />
          </DetailFilterHeaderContext.Provider>
        </div>
      )}

      {openAnchor && openColDef && (
        <ColumnFilterPopover
          key={`${result.id}:${openAnchor.colIndex}`}
          colIndex={openAnchor.colIndex}
          colName={openColDef.label}
          colType=""
          rows={preFilteredMatrix}
          truncated={result.detailTruncated}
          filters={colFilters}
          anchor={openAnchor.rect}
          onApply={handleApplyColFilter}
          onClose={() => setOpenAnchor(null)}
        />
      )}
    </div>
  )
}
