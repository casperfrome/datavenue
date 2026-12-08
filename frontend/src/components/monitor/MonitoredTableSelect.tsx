import { AlertTriangle, Check, ChevronDown, Database, FolderOpen, KeyRound, Search, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MonitorTable } from '../../api'

function highlightText(text: string, query: string): ReactNode {
  const q = query.trim()
  if (!q || !text) return text
  const lower = text.toLocaleLowerCase()
  const needle = q.toLocaleLowerCase()
  const parts: ReactNode[] = []
  let pos = 0
  let idx = lower.indexOf(needle, pos)
  let key = 0
  while (idx !== -1) {
    if (idx > pos) parts.push(text.slice(pos, idx))
    parts.push(<mark key={key++} className="mon-sel-hl">{text.slice(idx, idx + q.length)}</mark>)
    pos = idx + q.length
    idx = lower.indexOf(needle, pos)
  }
  if (pos < text.length) parts.push(text.slice(pos))
  return parts
}

export default function MonitoredTableSelect({
  tables,
  value,
  onChange,
  placeholder = '请选择被监控表…',
}: {
  tables: MonitorTable[]
  value: number
  onChange: (tableId: number) => void
  placeholder?: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()

  const selected = useMemo(() => tables.find((t) => t.id === value) ?? null, [tables, value])

  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase()
    if (!q) return tables
    return tables.filter((t) => {
      const hay = [
        t.datasetName,
        t.primaryKeys.join(' '),
        t.dirPath || '',
        t.displayType || '',
        t.description || '',
      ].join(' ').toLocaleLowerCase()
      return hay.includes(q)
    })
  }, [tables, query])

  const activeCursor = visible.length ? Math.min(cursor, visible.length - 1) : 0

  const choose = (tableId: number) => {
    onChange(tableId)
    setOpen(false)
    triggerRef.current?.focus()
  }

  useEffect(() => {
    if (!open || !visible.length) return
    document.getElementById(`${listId}-${activeCursor}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeCursor, listId, visible.length])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popupRef.current) return
    const position = () => {
      const btn = triggerRef.current
      const pop = popupRef.current
      if (!btn || !pop) return
      const anchor = btn.getBoundingClientRect()
      const pad = 10
      const desiredW = Math.min(Math.max(anchor.width, 400), window.innerWidth - pad * 2)
      pop.style.width = `${desiredW}px`
      const rect = pop.getBoundingClientRect()
      let left = anchor.left
      if (left + rect.width > window.innerWidth - pad) {
        left = Math.max(pad, anchor.right - rect.width)
      }
      if (left + rect.width > window.innerWidth - pad) {
        left = Math.max(pad, window.innerWidth - rect.width - pad)
      }
      const below = anchor.bottom + 6
      const fitsBelow = below + rect.height <= window.innerHeight - pad
      const top = fitsBelow
        ? below
        : Math.max(pad, Math.min(anchor.top - rect.height - 6, window.innerHeight - rect.height - pad))
      pop.style.left = `${left}px`
      pop.style.top = `${top}px`
    }
    position()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(position)
    ro.observe(popupRef.current)
    return () => ro.disconnect()
  }, [open, visible.length])

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus({ preventScroll: true })
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (rootRef.current?.contains(target) || popupRef.current?.contains(target)) return
      setOpen(false)
    }
    const onScroll = (e: Event) => {
      const target = e.target as Node | null
      if (target && popupRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    const onResize = () => setOpen(false)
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
  }, [open])

  const openDropdown = () => {
    setOpen((prev) => {
      const next = !prev
      if (next) {
        setQuery('')
        const idx = tables.findIndex((t) => t.id === value)
        setCursor(idx >= 0 ? idx : 0)
      }
      return next
    })
  }

  return (
    <div
      ref={rootRef}
      className="mon-table-select"
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null
        if (!next) return
        if (!rootRef.current?.contains(next) && !popupRef.current?.contains(next)) setOpen(false)
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={'mon-table-select-trigger' + (open ? ' open' : '')}
        aria-label="选择被监控表"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={tables.length === 0}
        title={selected ? `${selected.datasetName}${selected.primaryKeys.length ? `（主键: ${selected.primaryKeys.join(' + ')}）` : '（未设主键）'}` : placeholder}
        onClick={openDropdown}
      >
        <Database size={14} className="mon-table-select-icon" />
        {selected ? (
          <span className="mon-table-select-val">
            <span className="mon-table-select-name">{selected.datasetName}</span>
            {selected.primaryKeys.length > 0 ? (
              <span className="mon-table-select-pk">
                <KeyRound size={10} />
                {selected.primaryKeys.join(' + ')}
              </span>
            ) : (
              <span className="mon-table-select-pk warn">
                <AlertTriangle size={10} />
                未设主键
              </span>
            )}
          </span>
        ) : (
          <span className="mon-table-select-placeholder">
            {tables.length === 0 ? '暂无已配置的被监控表' : placeholder}
          </span>
        )}
        <ChevronDown size={14} className={'mon-table-select-arrow' + (open ? ' open' : '')} />
      </button>

      {open && createPortal(
        <div
          ref={popupRef}
          className="mon-table-select-popup"
          onMouseDown={(e) => {
            if (e.target !== inputRef.current) e.preventDefault()
          }}
        >
          <div className="mon-table-select-search">
            <Search size={13} className="muted" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-label="搜索被监控表"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={visible[activeCursor] ? `${listId}-${activeCursor}` : undefined}
              placeholder="搜索表名、主键、目录路径或备注…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setCursor(0)
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  if (!visible.length) return
                  setCursor((i) => Math.max(0, Math.min(visible.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))))
                } else if (e.key === 'Enter' && visible[activeCursor]) {
                  e.preventDefault()
                  choose(visible[activeCursor].id)
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="mon-table-select-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery('')
                  setCursor(0)
                  inputRef.current?.focus()
                }}
              >
                <X size={12} />
              </button>
            )}
            <span className="mon-table-select-count">
              {visible.length}/{tables.length}
            </span>
          </div>

          <div role="listbox" id={listId} className="mon-table-select-list" aria-label="被监控表列表">
            {visible.map((t, i) => {
              const isSelected = t.id === value
              const isHighlighted = i === activeCursor
              const pkText = t.primaryKeys.join(' + ')
              return (
                <button
                  key={t.id}
                  id={`${listId}-${i}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={
                    'mon-table-select-opt'
                    + (isSelected ? ' selected' : '')
                    + (isHighlighted ? ' highlighted' : '')
                  }
                  onMouseEnter={() => setCursor(i)}
                  onClick={() => choose(t.id)}
                >
                  <div className="mon-table-select-opt-main">
                    <Database size={13} className="mon-table-select-opt-icon" />
                    <span className="mon-table-select-opt-name">{highlightText(t.datasetName, query)}</span>
                    {isSelected && <Check size={14} className="mon-table-select-check" />}
                  </div>
                  <div className="mon-table-select-opt-sub">
                    {t.primaryKeys.length > 0 ? (
                      <span className="mon-table-select-pk">
                        <KeyRound size={10} />
                        {highlightText(pkText, query)}
                      </span>
                    ) : (
                      <span className="mon-table-select-pk warn">
                        <AlertTriangle size={10} />
                        未设主键
                      </span>
                    )}
                    {t.dirPath && (
                      <span className="mon-table-select-meta" title={t.dirPath}>
                        <FolderOpen size={10} />
                        <span>{highlightText(t.dirPath, query)}</span>
                      </span>
                    )}
                    <span className="mon-table-select-cols">{t.columns.length} 字段</span>
                  </div>
                  {t.description && (
                    <div className="mon-table-select-opt-desc" title={t.description}>
                      {highlightText(t.description, query)}
                    </div>
                  )}
                </button>
              )
            })}
            {visible.length === 0 && (
              <div className="mon-table-select-empty">
                未找到匹配「{query}」的被监控表
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
