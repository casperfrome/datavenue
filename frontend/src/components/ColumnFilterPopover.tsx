import { ArrowDownWideNarrow, ArrowUpAZ, Search, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  computeColumnStats,
  sortBuckets,
  type BucketSort,
  type ColumnFilters,
} from '../resultFilter'
import { IconButton } from './Tooltip'

const ROW_HEIGHT = 26
const LIST_MAX_HEIGHT = 260
const OVERSCAN = 8

interface Props {
  colIndex: number
  colName: string
  colType: string
  rows: unknown[][]
  truncated: boolean
  filters: ColumnFilters
  anchor: { left: number; right: number; top: number; bottom: number }
  onApply: (colIndex: number, selected: Set<string> | null) => void
  onClose: () => void
}

export default function ColumnFilterPopover({
  colIndex,
  colName,
  colType,
  rows,
  truncated,
  filters,
  anchor,
  onApply,
  onClose,
}: Props) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const currentFilter = filters[colIndex]
  const hasFilter = currentFilter !== undefined

  const stats = useMemo(
    () => computeColumnStats(rows, colIndex, filters),
    [rows, colIndex, filters],
  )

  const [sortMode, setSortMode] = useState<BucketSort>('count_desc')
  const [query, setQuery] = useState('')
  const [scrollTop, setScrollTop] = useState(0)
  const [appendSearch, setAppendSearch] = useState(false)

  const sorted = useMemo(
    () => sortBuckets(stats.buckets, sortMode, colType),
    [stats.buckets, sortMode, colType],
  )

  const allKeys = useMemo(() => sorted.map((b) => b.key), [sorted])

  // Draft selection when no search is active (starts from current active filter or all values if unfiltered).
  const [draft, setDraft] = useState<Set<string>>(() => {
    if (!currentFilter) return new Set(allKeys)
    const next = new Set<string>()
    for (const k of allKeys) {
      if (currentFilter.has(k)) next.add(k)
    }
    return next
  })

  // Active selection among currently matched search items (Excel semantics: searching auto-checks matches).
  const [searchDraft, setSearchDraft] = useState<Set<string>>(() => new Set())

  const trimmedQuery = query.trim().toLowerCase()
  const visible = useMemo(() => {
    if (!trimmedQuery) return sorted
    return sorted.filter((b) => b.searchText.includes(trimmedQuery))
  }, [sorted, trimmedQuery])

  const resetScroll = () => {
    setScrollTop(0)
    if (listRef.current) listRef.current.scrollTop = 0
  }

  const updateQuery = (next: string) => {
    setQuery(next)
    const q = next.trim().toLowerCase()
    if (q) {
      const matched = sorted.filter((b) => b.searchText.includes(q))
      setSearchDraft(new Set(matched.map((b) => b.key)))
    } else {
      setSearchDraft(new Set())
      setAppendSearch(false)
    }
    resetScroll()
  }

  const updateSort = (next: BucketSort) => {
    setSortMode(next)
    resetScroll()
  }

  const activeSet = trimmedQuery ? searchDraft : draft

  const visibleSelectedCount = useMemo(() => {
    let n = 0
    for (let i = 0; i < visible.length; i++) {
      if (activeSet.has(visible[i].key)) n++
    }
    return n
  }, [visible, activeSet])

  const allVisibleSelected = visible.length > 0 && visibleSelectedCount === visible.length
  const someVisibleSelected = visibleSelectedCount > 0 && visibleSelectedCount < visible.length

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected
    }
  }, [someVisibleSelected])

  // Show "追加模式" whenever the current draft is a partial selection with items outside current search matches.
  const isPartialDraft = draft.size < allKeys.length
  const hiddenDraftCount = useMemo(() => {
    if (!trimmedQuery || !isPartialDraft || draft.size === 0) return 0
    const visSet = new Set(visible.map((b) => b.key))
    let count = 0
    for (const k of draft) {
      if (!visSet.has(k)) count++
    }
    return count
  }, [trimmedQuery, isPartialDraft, draft, visible])

  const effectiveSelected = useMemo(() => {
    if (!trimmedQuery) return draft
    const next = new Set<string>()
    const visSet = new Set(visible.map((b) => b.key))
    if (appendSearch && isPartialDraft) {
      for (const k of draft) {
        if (!visSet.has(k)) next.add(k)
      }
    }
    for (let i = 0; i < visible.length; i++) {
      const k = visible[i].key
      if (searchDraft.has(k)) next.add(k)
    }
    return next
  }, [trimmedQuery, draft, searchDraft, visible, appendSearch, isPartialDraft])

  const canConfirm = effectiveSelected.size > 0

  const handleConfirm = () => {
    if (!canConfirm) return
    // If every candidate in the current domain is selected, clear the column filter (exact Excel behavior).
    if (effectiveSelected.size >= allKeys.length && allKeys.every((k) => effectiveSelected.has(k))) {
      onApply(colIndex, null)
    } else {
      onApply(colIndex, new Set(effectiveSelected))
    }
    onClose()
  }

  const handleReset = () => {
    onApply(colIndex, null)
    onClose()
  }

  const updateSelection = (updater: (prev: Set<string>) => Set<string>) => {
    if (trimmedQuery) setSearchDraft(updater)
    else setDraft(updater)
  }

  const toggleAllVisible = () => {
    updateSelection((prev) => {
      const next = new Set(prev)
      if (allVisibleSelected) {
        for (const b of visible) next.delete(b.key)
      } else {
        for (const b of visible) next.add(b.key)
      }
      return next
    })
  }

  const invertVisible = () => {
    updateSelection((prev) => {
      const next = new Set(prev)
      for (const b of visible) {
        if (next.has(b.key)) next.delete(b.key)
        else next.add(b.key)
      }
      return next
    })
  }

  const toggleOne = (key: string) => {
    updateSelection((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const selectOnly = (key: string) => {
    setAppendSearch(false)
    if (trimmedQuery) setSearchDraft(new Set([key]))
    else setDraft(new Set([key]))
  }

  // Position popover anchored to the header filter button and keep it clamped on height/content changes.
  useLayoutEffect(() => {
    const el = popoverRef.current
    if (!el) return
    const position = () => {
      const rect = el.getBoundingClientRect()
      const pad = 8
      let left = anchor.left
      if (left + rect.width > window.innerWidth - pad) {
        left = Math.max(pad, anchor.right - rect.width)
      }
      if (left + rect.width > window.innerWidth - pad) {
        left = Math.max(pad, window.innerWidth - rect.width - pad)
      }
      const below = anchor.bottom + 4
      const fitsBelow = below + rect.height <= window.innerHeight - pad
      const top = fitsBelow
        ? below
        : Math.max(pad, Math.min(anchor.top - rect.height - 4, window.innerHeight - rect.height - pad))
      el.style.left = `${left}px`
      el.style.top = `${top}px`
    }
    position()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(position)
    ro.observe(el)
    return () => ro.disconnect()
  }, [anchor])

  // Focus search input and dismiss on outside pointerdown, external scroll, Escape, or window resize.
  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true })
    const onPointerDown = (e: PointerEvent) => {
      const el = popoverRef.current
      if (!el || el.contains(e.target as Node)) return
      const trigger = (e.target as Element | null)?.closest?.('[data-filter-trigger]')
      if (trigger?.getAttribute('data-filter-trigger') === String(colIndex)) return
      onClose()
    }
    const onScroll = (e: Event) => {
      const el = popoverRef.current
      if (!el || (e.target instanceof Node && el.contains(e.target))) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    const onResize = () => onClose()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [colIndex, onClose])

  // Virtual window for high-cardinality columns.
  const totalHeight = visible.length * ROW_HEIGHT
  const viewportHeight = Math.min(LIST_MAX_HEIGHT, Math.max(ROW_HEIGHT, totalHeight))
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const endIdx = Math.min(visible.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN)
  const slice = visible.slice(startIdx, endIdx)
  const topPad = startIdx * ROW_HEIGHT
  const bottomPad = (visible.length - endIdx) * ROW_HEIGHT

  return createPortal(
    <div
      ref={popoverRef}
      className="cf-popover"
      role="dialog"
      aria-label={`筛选字段 ${colName}`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing && canConfirm) {
          const tag = (e.target as HTMLElement).tagName
          if (tag === 'INPUT' || tag === 'DIV') {
            e.preventDefault()
            handleConfirm()
          }
        }
      }}
    >
      <div className="cf-head">
        <div className="cf-title-row">
          <span className="cf-title" title={colName}>{colName}</span>
          {colType && <span className="cf-type">{colType}</span>}
          <IconButton label="关闭" className="icon-btn cf-close" onClick={onClose}>
            <X size={13} />
          </IconButton>
        </div>
        <div className="cf-stats">
          <span>共 {stats.buckets.length.toLocaleString()} 个值</span>
          <span>·</span>
          <span>NULL {stats.nullCount.toLocaleString()} 条</span>
          {truncated && <span className="cf-trunc" title="当前统计范围仅包含已加载到前端的查询结果">仅统计已加载 {rows.length.toLocaleString()} 行</span>}
        </div>
      </div>

      <div className="cf-controls">
        <div className="search mini cf-search">
          <Search size={12} className="muted" />
          <input
            ref={searchRef}
            value={query}
            placeholder="搜索值..."
            spellCheck={false}
            onChange={(e) => updateQuery(e.target.value)}
          />
          {query && (
            <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => updateQuery('')}>
              <X size={12} />
            </IconButton>
          )}
        </div>
        <div className="cf-sort" role="group" aria-label="候选项排序方式">
          <IconButton
            label="按条数降序"
            className={'icon-btn cf-sort-btn' + (sortMode === 'count_desc' ? ' on' : '')}
            onClick={() => updateSort('count_desc')}
          >
            <ArrowDownWideNarrow size={13} />
          </IconButton>
          <IconButton
            label="按值升序"
            className={'icon-btn cf-sort-btn' + (sortMode === 'value_asc' ? ' on' : '')}
            onClick={() => updateSort('value_asc')}
          >
            <ArrowUpAZ size={13} />
          </IconButton>
        </div>
      </div>

      <div className="cf-actions-bar">
        <label className="cf-check-all">
          <input
            ref={selectAllRef}
            type="checkbox"
            checked={allVisibleSelected}
            disabled={visible.length === 0}
            onChange={toggleAllVisible}
          />
          <span>{trimmedQuery ? '全选匹配项' : '全选'}</span>
        </label>
        <button type="button" className="link" disabled={visible.length === 0} onClick={invertVisible}>
          反选
        </button>
        <span className="grow" />
        <span className="cf-sel-meta">
          {trimmedQuery
            ? `匹配 ${visibleSelectedCount}/${visible.length}`
            : `已选 ${visibleSelectedCount}/${sorted.length}`}
        </span>
      </div>

      {hiddenDraftCount > 0 && (
        <label className="cf-append">
          <input
            type="checkbox"
            checked={appendSearch}
            onChange={(e) => setAppendSearch(e.target.checked)}
          />
          <span>保留其他已选的 {hiddenDraftCount} 项（追加模式）</span>
        </label>
      )}

      <div
        ref={listRef}
        className="cf-list"
        style={{ maxHeight: LIST_MAX_HEIGHT }}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        {visible.length === 0 ? (
          <div className="cf-empty muted">
            {stats.buckets.length === 0 ? '当前筛选条件下无可选值' : '无匹配值'}
          </div>
        ) : (
          <div style={{ paddingTop: topPad, paddingBottom: bottomPad }}>
            {slice.map((b) => {
              const checked = activeSet.has(b.key)
              const pct = stats.maxCount > 0 ? Math.max(2, (b.count / stats.maxCount) * 100) : 0
              return (
                <div
                  key={b.key}
                  className={'cf-item' + (checked ? ' checked' : '')}
                  style={{ height: ROW_HEIGHT }}
                  onClick={() => toggleOne(b.key)}
                >
                  <span className="cf-bar" style={{ width: `${pct}%` }} aria-hidden="true" />
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleOne(b.key)}
                    onClick={(e) => e.stopPropagation()}
                    tabIndex={-1}
                  />
                  <span
                    className={'cf-val' + (b.isNull ? ' null-cell' : b.isEmpty ? ' cf-empty-val' : '')}
                    title={b.isNull ? 'NULL' : b.isEmpty ? '空字符串 ""' : b.label}
                  >
                    {b.label}
                  </span>
                  <button
                    type="button"
                    className="cf-only"
                    data-tooltip="仅选此项"
                    onClick={(e) => {
                      e.stopPropagation()
                      selectOnly(b.key)
                    }}
                  >
                    仅
                  </button>
                  <span className="cf-count">{b.count.toLocaleString()}</span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="cf-foot">
        <button
          type="button"
          className="link cf-reset"
          disabled={!hasFilter}
          onClick={handleReset}
        >
          清除本列筛选
        </button>
        <span className="grow" />
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn primary" disabled={!canConfirm} onClick={handleConfirm}>
          确定
        </button>
      </div>
    </div>,
    document.body,
  )
}
