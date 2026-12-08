import { IconButton, IconLink } from './Tooltip'
import { themeQuartz, type ColDef, type GridApi, type IHeaderParams, type IRowNode, type SortDirection } from 'ag-grid-community'
import { AgGridReact } from 'ag-grid-react'
import { ArrowDown, ArrowUp, Cloud, Cpu, Download, FileDown, Filter, Loader2, RotateCw, Search, Trash2, TriangleAlert, X } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { api, errorText, httpText, type Column, type ExportJob, type HistoryItem, type QueryResult } from '../api'
import {
  countMatchingRows,
  formatFilterSummary,
  hasActiveFilters,
  isNumericType,
  rowMatchesFilters,
  type ColumnFilters,
} from '../resultFilter'
import ColumnFilterPopover from './ColumnFilterPopover'
import RequestStatus, { Elapsed } from './RequestStatus'

export type BottomTab = 'result' | 'history' | 'exports'

export interface RunState {
  result: QueryResult | null
  error: unknown
  running: boolean
  loadingMore: boolean
  /** A failed "加载更多"; the rows already loaded stay. */
  moreError: unknown
  startedAt: number | null
  endedAt: number | null
  method?: string
  path?: string
  filters: ColumnFilters
}

interface Props {
  active?: boolean
  tabId: string
  tab: BottomTab
  onTab: (t: BottomTab) => void
  run: RunState
  onFiltersChange: (filters: ColumnFilters) => void
  onLoadMore: () => void
  onRetry: () => void
  onCancel: () => void
  onPick: (sql: string) => void
  exportsKey: number
}

const columnSetIds = new WeakMap<Column[], number>()
let nextColumnSetId = 1
function columnSetId(cols: Column[]) {
  let id = columnSetIds.get(cols)
  if (!id) {
    id = nextColumnSetId++
    columnSetIds.set(cols, id)
  }
  return id
}

interface GridRow {
  __raw: unknown[]
  [col: string]: unknown
}

interface FilterAnchor {
  tabId: string
  columns: Column[]
  colIndex: number
  rect: { left: number; right: number; top: number; bottom: number }
}

interface FilterHeaderContextValue {
  filters: ColumnFilters
  openCol: number | null
  onToggleFilter: (colIndex: number, el: HTMLElement) => void
}

const FilterHeaderContext = createContext<FilterHeaderContextValue>({
  filters: {},
  openCol: null,
  onToggleFilter: () => {},
})

const gridTheme = themeQuartz.withParams({
  fontSize: 12, rowHeight: 26, headerHeight: 28, spacing: 4, borderRadius: 0, wrapperBorderRadius: 0,
  headerFontWeight: 600, accentColor: '#2563eb', wrapperBorder: false,
})

function toCsv(columns: Column[], rows: unknown[][]) {
  const cell = (v: unknown) => {
    if (v == null) return ''
    const s = String(v)
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
  }
  const lines = [columns.map((c) => cell(c.name)).join(',')]
  for (const r of rows) lines.push(r.map(cell).join(','))
  return '\ufeff' + lines.join('\r\n')
}

function downloadCsv(columns: Column[], rows: unknown[][]) {
  const url = URL.createObjectURL(new Blob([toCsv(columns, rows)], { type: 'text/csv;charset=utf-8' }))
  const a = Object.assign(document.createElement('a'), { href: url, download: `query_${Date.now()}.csv` })
  a.click()
  URL.revokeObjectURL(url)
}

const ROWNUM = '__rownum'

interface ResultHeaderProps extends IHeaderParams<GridRow> {
  colIndex: number
  colType: string
}

function ResultColumnHeader(params: ResultHeaderProps) {
  const { filters, openCol, onToggleFilter } = useContext(FilterHeaderContext)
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
        title={params.colType ? `${params.displayName} (${params.colType})` : params.displayName}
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
        data-tooltip={filtered ? `已筛选 ${params.displayName}（点击修改）` : `筛选 ${params.displayName}`}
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

interface ResultViewProps extends Pick<Props, 'tabId' | 'run' | 'onFiltersChange' | 'onLoadMore' | 'onRetry' | 'onCancel'> {
  visible: boolean
  onGridReady: (api: GridApi | null) => void
  hitCol: RefObject<string | null>
}

function ResultView({ visible, tabId, run, onFiltersChange, onLoadMore, onRetry, onCancel, onGridReady, hitCol }: ResultViewProps) {
  const { result, error, running, loadingMore, moreError, filters } = run
  const gridApiRef = useRef<GridApi<GridRow> | null>(null)
  const [openAnchor, setOpenAnchor] = useState<FilterAnchor | null>(null)

  useEffect(() => () => {
    gridApiRef.current = null
    onGridReady(null)
  }, [onGridReady])

  const activeAnchor = visible && openAnchor && openAnchor.tabId === tabId && openAnchor.columns === result?.columns
    ? openAnchor
    : null

  const handleToggleFilter = useCallback((colIndex: number, el: HTMLElement) => {
    const columns = result?.columns
    if (!columns) return
    const r = el.getBoundingClientRect()
    const rect = { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
    setOpenAnchor((prev) =>
      prev && prev.tabId === tabId && prev.columns === columns && prev.colIndex === colIndex
        ? null
        : { tabId, columns, colIndex, rect },
    )
  }, [tabId, result?.columns])

  const handleApplyFilter = useCallback((colIndex: number, selected: Set<string> | null) => {
    const next: ColumnFilters = { ...filters }
    if (selected === null) delete next[colIndex]
    else next[colIndex] = selected
    onFiltersChange(next)
  }, [filters, onFiltersChange])

  const handleRemoveFilter = useCallback((colIndex: number) => {
    const next: ColumnFilters = { ...filters }
    delete next[colIndex]
    onFiltersChange(next)
  }, [filters, onFiltersChange])

  const handleClearAll = useCallback(() => {
    onFiltersChange({})
    setOpenAnchor(null)
  }, [onFiltersChange])

  const headerCtx = useMemo<FilterHeaderContextValue>(() => ({
    filters,
    openCol: activeAnchor?.colIndex ?? null,
    onToggleFilter: handleToggleFilter,
  }), [filters, activeAnchor?.colIndex, handleToggleFilter])

  const columnDefs = useMemo<ColDef<GridRow>[]>(() => [
    {
      colId: ROWNUM, headerName: '', valueGetter: (p) => (p.node?.rowIndex ?? 0) + 1, width: 56, pinned: 'left',
      sortable: false, cellClass: 'rownum', resizable: false, suppressMovable: true,
    },
    ...(result?.columns ?? []).map((c, i): ColDef<GridRow> => ({
      headerName: c.name, field: String(i), minWidth: 96,
      headerComponent: ResultColumnHeader,
      headerComponentParams: { colIndex: i, colType: c.type },
      headerClass: (p) => (p.column && p.column.getColId() === hitCol.current ? 'col-hit' : undefined),
      cellClass: (p) => (p.value == null ? 'null-cell' : isNumericType(c.type) ? 'num' : undefined),
      valueFormatter: (p) => (p.value == null ? 'NULL' : String(p.value)),
    })),
  ], [result?.columns, hitCol])

  const rowData = useMemo<GridRow[]>(() => (result?.rows ?? []).map((r) => {
    const obj: GridRow = { __raw: r }
    for (let i = 0; i < r.length; i++) obj[String(i)] = r[i]
    return obj
  }), [result?.rows])

  const isExternalFilterPresent = useCallback(() => hasActiveFilters(filters), [filters])
  const doesExternalFilterPass = useCallback(
    (node: IRowNode<GridRow>) => !node.data || rowMatchesFilters(node.data.__raw, filters),
    [filters],
  )

  const filtered = hasActiveFilters(filters)
  const matchedCount = useMemo(
    () => (result ? countMatchingRows(result.rows, filters) : 0),
    [result, filters],
  )

  const activeChips = useMemo(() => {
    if (!result || !filtered) return []
    const cols = result.columns
    return Object.entries(filters)
      .map(([idxStr, selected]) => {
        const colIndex = Number(idxStr)
        const col = cols[colIndex]
        return col ? { colIndex, name: col.name, selected } : null
      })
      .filter((x): x is { colIndex: number; name: string; selected: ReadonlySet<string> } => x !== null)
      .sort((a, b) => a.colIndex - b.colIndex)
  }, [result, filters, filtered])

  const handleExportCsv = () => {
    if (!result) return
    const apiRef = gridApiRef.current
    if (apiRef && !apiRef.isDestroyed()) {
      const exportedRows: unknown[][] = []
      apiRef.forEachNodeAfterFilterAndSort((node) => {
        if (node.data) exportedRows.push(node.data.__raw)
      })
      downloadCsv(result.columns, exportedRows)
      return
    }
    const fallbackRows = filtered ? result.rows.filter((r) => rowMatchesFilters(r, filters)) : result.rows
    downloadCsv(result.columns, fallbackRows)
  }

  if (running || error) return (
    <div className="result-status" hidden={!visible}>
      <RequestStatus req={run} label="SQL 查询" onRetry={onRetry} onCancel={onCancel} />
    </div>
  )
  if (!result) return <div className="center muted" hidden={!visible}>⌘ Enter</div>

  const openColDef = activeAnchor ? result.columns[activeAnchor.colIndex] : null
  const gridKey = `${tabId}:${columnSetId(result.columns)}`

  return (
    <div className="result" hidden={!visible}>
      {activeChips.length > 0 && (
        <div className="rf-bar" role="region" aria-label="当前筛选条件">
          <Filter size={12} className="rf-bar-icon" />
          <div className="rf-chips">
            {activeChips.map((chip) => (
              <span key={chip.colIndex} className="rf-chip">
                <button
                  type="button"
                  className="rf-chip-btn"
                  data-filter-trigger={chip.colIndex}
                  title={`编辑 ${chip.name} 的筛选条件`}
                  onClick={(e) => {
                    gridApiRef.current?.ensureColumnVisible(String(chip.colIndex))
                    handleToggleFilter(chip.colIndex, e.currentTarget)
                  }}
                >
                  <span className="rf-chip-col">{chip.name}:</span>
                  <span className="rf-chip-val">{formatFilterSummary(chip.selected)}</span>
                </button>
                <IconButton
                  label={`移除 ${chip.name} 筛选`}
                  className="icon-btn chip-remove"
                  onClick={() => handleRemoveFilter(chip.colIndex)}
                >
                  <X size={11} />
                </IconButton>
              </span>
            ))}
          </div>
          <button type="button" className="link rf-clear-all" onClick={handleClearAll}>
            清除全部筛选
          </button>
        </div>
      )}
      <div className="grid">
        <FilterHeaderContext.Provider value={headerCtx}>
          <AgGridReact<GridRow>
            key={gridKey}
            theme={gridTheme}
            columnDefs={columnDefs}
            rowData={rowData}
            defaultColDef={{ sortable: true, resizable: true, filter: false }}
            autoSizeStrategy={{ type: 'fitCellContents', skipHeader: false, defaultMaxWidth: 360 }}
            enableCellTextSelection
            ensureDomOrder
            suppressDragLeaveHidesColumns
            isExternalFilterPresent={isExternalFilterPresent}
            doesExternalFilterPass={doesExternalFilterPass}
            overlayNoRowsTemplate={filtered ? '<span class="muted">没有符合当前筛选条件的数据</span>' : '<span class="muted">查询结果为空</span>'}
            onModelUpdated={(e) => {
              if (!e.api.isDestroyed()) e.api.refreshCells({ columns: [ROWNUM], force: true })
            }}
            onGridReady={(e) => {
              gridApiRef.current = e.api
              onGridReady(e.api)
            }}
          />
        </FilterHeaderContext.Provider>
      </div>
      {activeAnchor && openColDef && (
        <ColumnFilterPopover
          key={`${tabId}:${activeAnchor.colIndex}`}
          colIndex={activeAnchor.colIndex}
          colName={openColDef.name}
          colType={openColDef.type}
          rows={result.rows}
          truncated={result.truncated}
          filters={filters}
          anchor={activeAnchor.rect}
          onApply={handleApplyFilter}
          onClose={() => setOpenAnchor(null)}
        />
      )}
      <div className="statusbar">
        {result.engineUsed && (
          <span
            className={'engine-pill ' + (result.engineUsed === 'spark_local' ? 'spark' : 'guan')}
            title={
              result.engineUsed === 'spark_local'
                ? `已命中本地常用表，直接通过本机 spark-local 执行（未请求观远）${result.localTables?.length ? '\n' + result.localTables.map((t) => `${t.datasetName}（同步于 ${t.syncedAt.slice(0, 16).replace('T', ' ')}）`).join('\n') : ''}`
                : result.fallbackReason === 'manual'
                  ? '已开启「强制观远」，本次直查观远服务端 SQL'
                  : result.fallbackReason === 'mixed_tables'
                    ? 'SQL 包含非常用表，已自动回退观远服务端 SQL'
                    : result.fallbackReason === 'not_synced'
                      ? '常用表尚未完成本地快照同步，已回退观远服务端 SQL'
                      : result.fallbackReason === 'spark_unavailable'
                        ? '本机 spark-local 暂不可用，已回退观远服务端 SQL'
                        : '通过观远服务端 SQL 执行'
            }
          >
            {result.engineUsed === 'spark_local' ? <Cpu size={11} /> : <Cloud size={11} />}
            {result.engineUsed === 'spark_local' ? 'Spark Local' : '观远'}
          </span>
        )}
        {filtered ? (
          <span className="rf-status-count statusbar-meta">
            已筛选 <strong>{matchedCount.toLocaleString()}</strong> / {result.rows.length.toLocaleString()} 行
          </span>
        ) : (
          <span className="statusbar-meta">{result.rows.length.toLocaleString()} 行</span>
        )}
        <span className="statusbar-meta">{(result.elapsedMs / 1000).toFixed(1)}s</span>
        {result.truncated && !moreError ? (
          <button className="link statusbar-meta" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? <Loader2 size={12} className="spin" /> : '加载更多'}
          </button>
        ) : null}
        {moreError ? (
          <span className="bad-text more-error" title={errorText(moreError)}>
            <TriangleAlert size={12} />
            <span className="more-error-text">加载更多失败（{httpText(moreError)}）：{errorText(moreError)}</span>
            <button className="link" onClick={onLoadMore}><RotateCw size={11} /> 重试</button>
          </span>
        ) : null}
        <span className="grow" />
        <IconButton
          className="icon-btn"
          label={filtered ? `导出筛选结果 CSV（${matchedCount.toLocaleString()} 行）` : '导出 CSV'}
          onClick={handleExportCsv}
        >
          <Download size={14} />
        </IconButton>
      </div>
    </div>
  )
}

function HistoryView({ onPick, active }: Pick<Props, 'onPick'> & { active: boolean }) {
  const [items, setItems] = useState<HistoryItem[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [seq, setSeq] = useState(0)

  useEffect(() => {
    if (!active) return
    let alive = true
    setLoading(true)
    setError(null)
    api.history()
      .then((list) => { if (alive) setItems(list) })
      .catch((e) => { if (alive) setError(errorText(e)) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [active, seq])

  const clear = async () => {
    if (!window.confirm('确定清空全部查询历史吗？清空后无法恢复。')) return
    setError(null)
    try {
      await api.clearHistory()
      setItems([])
    } catch (e) {
      setError(`清空历史失败：${errorText(e)}`)
    }
  }

  return (
    <div className="list">
      {error && (
        <div className="error-box" role="alert">
          读取查询历史失败：{error} <button className="link" onClick={() => setSeq((n) => n + 1)}>重试</button>
        </div>
      )}
      {loading && items === null && <div className="center muted"><Loader2 size={14} className="spin" /></div>}
      {items && items.length > 0 && (
        <div className="list-tools">
          <IconButton className="icon-btn" label="清空查询历史" onClick={() => { void clear() }}>
            <Trash2 size={13} />
          </IconButton>
        </div>
      )}
      {items && items.length === 0 && !loading && !error && <div className="center muted">暂无查询历史</div>}
      {items?.map((h) => (
        <div key={h.id} className="list-row" onClick={() => onPick(h.sql)} title={h.error ?? h.sql}>
          <span className={'dot ' + (h.status === 'ok' ? 'ok' : 'bad')} />
          {h.engineUsed && (
            <span className={'engine-pill compact ' + (h.engineUsed === 'spark_local' ? 'spark' : 'guan')}>
              {h.engineUsed === 'spark_local' ? 'Local' : '观远'}
            </span>
          )}
          <code className="list-sql">{h.sql.replace(/\s+/g, ' ')}</code>
          <span className="list-meta">{h.status === 'ok' ? `${h.rowCount}${h.truncated ? '+' : ''} 行` : ''}</span>
          <span className="list-meta">{(h.elapsedMs / 1000).toFixed(1)}s</span>
          <span className="list-meta">{h.createdAt.slice(5, 16).replace('T', ' ')}</span>
        </div>
      ))}
    </div>
  )
}

function ExportsView({ active, exportsKey }: { active: boolean; exportsKey: number }) {
  const [items, setItems] = useState<ExportJob[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [seq, setSeq] = useState(0)

  useEffect(() => {
    if (!active) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const fetchOnce = async (initial: boolean) => {
      if (initial) setLoading(true)
      try {
        const list = await api.exports()
        if (!alive) return
        setItems(list)
        setError(null)
        if (list.some((x) => x.status === 'running')) {
          timer = setTimeout(() => { void fetchOnce(false) }, 2000)
        }
      } catch (e) {
        if (!alive) return
        setError(errorText(e))
      } finally {
        if (alive && initial) setLoading(false)
      }
    }
    void fetchOnce(true)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [active, exportsKey, seq])

  return (
    <div className="list">
      {error && (
        <div className="error-box" role="alert">
          读取导出任务失败：{error} <button className="link" onClick={() => setSeq((n) => n + 1)}>重试</button>
        </div>
      )}
      {loading && items === null && <div className="center muted"><Loader2 size={14} className="spin" /></div>}
      {items && items.length === 0 && !loading && !error && <div className="center muted">暂无导出任务</div>}
      {items?.map((x) => (
        <div key={x.id} className="list-row" title={x.error ?? ''}>
          {x.status === 'running' ? <Loader2 size={12} className="spin muted" /> : <span className={'dot ' + (x.status === 'done' ? 'ok' : 'bad')} />}
          <span className="list-name">{x.name}</span>
          {x.status === 'running' ? (
            <span className="list-sql muted">
              <code className="req-inline-path">POST /api/exports/{x.dsId}</code>
              {' · '}
              <Elapsed startedAt={Number.isFinite(Date.parse(x.createdAt)) ? Date.parse(x.createdAt) : null} endedAt={null} />
            </span>
          ) : (
            <span className="list-sql muted">{x.error ?? ''}</span>
          )}
          <span className="list-meta">{x.createdAt.slice(5, 16).replace('T', ' ')}</span>
          {x.hasFile ? (
            <IconLink className="icon-btn" href={`/api/exports/${x.id}/file`} label="下载"><FileDown size={14} /></IconLink>
          ) : <span className="icon-btn" />}
        </div>
      ))}
    </div>
  )
}

const TABS: [BottomTab, string][] = [['result', '结果'], ['history', '历史'], ['exports', '导出']]

/** Field search: Enter jumps to the next column whose name contains the text, Shift+Enter to the previous. */
function useColumnSearch(columns: unknown) {
  const [gridApi, setGridApi] = useState<GridApi | null>(null)
  const [text, setText] = useState('')
  const [pos, setPos] = useState<{ i: number; n: number } | null>(null)
  const last = useRef<{ q: string; i: number } | null>(null)
  const hitCol = useRef<string | null>(null)

  const clearHit = () => {
    last.current = null
    hitCol.current = null
    setPos(null)
    if (gridApi && !gridApi.isDestroyed()) gridApi.refreshHeader()
  }

  useEffect(() => {
    last.current = null
    hitCol.current = null
    setPos(null)
  }, [columns])

  const jump = (back: boolean) => {
    const q = text.trim().toLowerCase()
    if (!q || !gridApi || gridApi.isDestroyed()) return
    const hits = gridApi.getAllDisplayedColumns().filter((c) =>
      c.getColId() !== ROWNUM && (c.getColDef().headerName ?? '').toLowerCase().includes(q))
    if (!hits.length) {
      last.current = null
      hitCol.current = null
      setPos({ i: 0, n: 0 })
      gridApi.refreshHeader()
      return
    }
    const prev = last.current?.q === q ? last.current.i : null
    const i = prev == null ? (back ? hits.length - 1 : 0) : (prev + (back ? -1 : 1) + hits.length) % hits.length
    last.current = { q, i }
    const col = hits[i]
    hitCol.current = col.getColId()
    setPos({ i, n: hits.length })
    gridApi.ensureColumnVisible(col, 'start')
    gridApi.refreshHeader()
    gridApi.flashCells({ columns: [col] })
  }

  const onChange = (v: string) => {
    setText(v)
    if (pos) clearHit()
  }

  return { setGridApi, hitCol, text, pos, jump, onChange }
}

export default function BottomPanel(props: Props) {
  const { active = true, tabId, tab, onTab, run } = props
  const search = useColumnSearch(run.result?.columns)
  const showSearch = tab === 'result' && !!run.result?.columns.length && !run.running && !run.error
  return (
    <section className="bottom">
      <div className="tabs small">
        {TABS.map(([k, label]) => (
          <button key={k} className={'tab' + (tab === k ? ' on' : '')} onClick={() => onTab(k)}>{label}</button>
        ))}
        <span className="grow" />
        {showSearch && (
          <div className={'search mini' + (search.pos?.n === 0 ? ' miss' : '')}>
            <Search size={13} className="muted" />
            <input value={search.text} placeholder="搜索字段，回车跳转" spellCheck={false}
              onChange={(e) => search.onChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); search.jump(e.shiftKey) }
                else if (e.key === 'Escape') search.onChange('')
              }} />
            {search.pos && <span className="search-count">{search.pos.n ? search.pos.i + 1 : 0}/{search.pos.n}</span>}
            {search.text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => search.onChange('')}><X size={13} /></IconButton>}
          </div>
        )}
      </div>
      <div className="bottom-body">
        <ResultView
          visible={active && tab === 'result'}
          tabId={tabId}
          run={run}
          onFiltersChange={props.onFiltersChange}
          onLoadMore={props.onLoadMore}
          onRetry={props.onRetry}
          onCancel={props.onCancel}
          onGridReady={search.setGridApi}
          hitCol={search.hitCol}
        />
        {tab === 'history' && <HistoryView onPick={props.onPick} active={active} />}
        {tab === 'exports' && <ExportsView active={active} exportsKey={props.exportsKey} />}
      </div>
    </section>
  )
}
