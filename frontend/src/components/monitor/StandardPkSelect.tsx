import { AlertTriangle, Check, CheckCircle2, ChevronDown, Code2, Database, KeyRound, Search, ShieldCheck, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MonitorStandardPk } from '../../api'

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

export default function StandardPkSelect({
  standardPks,
  value,
  onChange,
  expectedKeyCount = 0,
  placeholder = '请选择已配置的标准编码来源…',
}: {
  standardPks: MonitorStandardPk[]
  value: number | null
  onChange: (standardPkId: number) => void
  expectedKeyCount?: number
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

  const selected = useMemo(() => standardPks.find((s) => s.id === value) ?? null, [standardPks, value])

  // A standard code source is usable when the monitored table has enough fields to map it.
  const isCompatible = (s: MonitorStandardPk) =>
    expectedKeyCount <= 0 || s.primaryKeys.length <= expectedKeyCount

  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase()
    const list = !q
      ? standardPks
      : standardPks.filter((s) => {
          const hay = [
            s.name,
            s.sourceMode === 'sql' ? 'sql 自定义sql' : '',
            s.customSql || '',
            s.datasetName,
            s.primaryKeys.join(' '),
            s.filterSql || '',
            s.dirPath || '',
            s.description || '',
          ].join(' ').toLocaleLowerCase()
          return hay.includes(q)
        })
    // Put compatible items first while preserving relative order.
    if (expectedKeyCount > 0) {
      return [...list].sort((a, b) => Number(isCompatible(b)) - Number(isCompatible(a)))
    }
    return list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [standardPks, query, expectedKeyCount])

  const activeCursor = visible.length ? Math.min(cursor, visible.length - 1) : 0

  const choose = (item: MonitorStandardPk) => {
    if (!isCompatible(item)) return
    onChange(item.id)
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
      const desiredW = Math.min(Math.max(anchor.width, 440), window.innerWidth - pad * 2)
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
        const sortedAll = expectedKeyCount > 0
          ? [...standardPks].sort((a, b) => Number(isCompatible(b)) - Number(isCompatible(a)))
          : standardPks
        const idx = sortedAll.findIndex((s) => s.id === value && isCompatible(s))
        const firstCompat = sortedAll.findIndex((s) => isCompatible(s))
        setCursor(idx >= 0 ? idx : (firstCompat >= 0 ? firstCompat : 0))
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
        aria-label="选择标准编码来源"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={standardPks.length === 0}
        title={selected ? `${selected.name}（${selected.datasetName}.${selected.primaryKeys.join(' + ')}）` : placeholder}
        onClick={openDropdown}
      >
        <ShieldCheck size={14} className="mon-table-select-icon" />
        {selected ? (
          <span className="mon-table-select-val">
            <span className="mon-table-select-name">{selected.name}</span>
            <span className="mon-table-select-pk">
              <KeyRound size={10} />
              {selected.primaryKeys.join(' + ')}
            </span>
          </span>
        ) : (
          <span className="mon-table-select-placeholder">
            {standardPks.length === 0 ? '暂无已配置的标准编码来源' : placeholder}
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
              aria-label="搜索标准编码来源"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={visible[activeCursor] ? `${listId}-${activeCursor}` : undefined}
              placeholder="搜索标准编码名称、来源表、编码字段或过滤条件…"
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
                  const step = e.key === 'ArrowDown' ? 1 : -1
                  setCursor((cur) => {
                    let next = cur
                    for (let k = 0; k < visible.length; k++) {
                      const cand = next + step
                      if (cand < 0 || cand >= visible.length) break
                      next = cand
                      if (isCompatible(visible[next])) return next
                    }
                    return cur
                  })
                } else if (e.key === 'Enter' && visible[activeCursor]) {
                  e.preventDefault()
                  choose(visible[activeCursor])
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
              {visible.length}/{standardPks.length}
            </span>
          </div>

          <div role="listbox" id={listId} className="mon-table-select-list" aria-label="标准编码列表">
            {visible.map((s, i) => {
              const isSelected = s.id === value
              const isHighlighted = i === activeCursor
              const compat = isCompatible(s)
              const pkText = s.primaryKeys.join(' + ')
              const count = s.lastValidation?.distinctPkCount
              return (
                <button
                  key={s.id}
                  id={`${listId}-${i}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={!compat}
                  className={
                    'mon-table-select-opt'
                    + (isSelected ? ' selected' : '')
                    + (isHighlighted && compat ? ' highlighted' : '')
                  }
                  onMouseEnter={() => { if (compat) setCursor(i) }}
                  onClick={() => choose(s)}
                >
                  <div className="mon-table-select-opt-main">
                    <ShieldCheck size={13} className="mon-table-select-opt-icon" />
                    <span className="mon-table-select-opt-name">{highlightText(s.name, query)}</span>
                    {s.sourceMode === 'sql' && (
                      <span className="mon-sql-mode-badge"><Code2 size={10} />SQL</span>
                    )}
                    {!compat && (
                      <span className="mon-table-select-pk warn">
                        <AlertTriangle size={10} />
                        需 ≤ {expectedKeyCount} 字段，当前 {s.primaryKeys.length} 字段
                      </span>
                    )}
                    {isSelected && <Check size={14} className="mon-table-select-check" />}
                  </div>
                  <div className="mon-table-select-opt-sub">
                    <span className="mon-table-select-pk">
                      <KeyRound size={10} />
                      {highlightText(pkText, query)}
                    </span>
                    <span className="mon-table-select-meta" title={s.datasetName}>
                      {s.sourceMode === 'sql' ? <Code2 size={10} /> : <Database size={10} />}
                      <span>{highlightText(s.datasetName, query)}</span>
                    </span>
                    {s.lastValidationStatus === 'passed' && count != null && (
                      <span className="mon-table-select-cols" style={{ color: '#15803d', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <CheckCircle2 size={10} />
                        {Number(count).toLocaleString()} 编码
                      </span>
                    )}
                    {s.lastValidationStatus === 'failed' && (
                      <span className="mon-table-select-cols" style={{ color: '#dc2626' }}>
                        上次校验异常
                      </span>
                    )}
                  </div>
                  {(s.sourceMode === 'sql' ? (s.customSql || s.description) : (s.filterSql || s.description)) && (
                    <div
                      className="mon-table-select-opt-desc"
                      title={s.sourceMode === 'sql' ? (s.customSql || s.description) : (s.filterSql ? `WHERE ${s.filterSql}` : s.description)}
                    >
                      {s.sourceMode === 'sql' && s.customSql
                        ? highlightText(s.customSql.replace(/\s+/g, ' '), query)
                        : s.filterSql
                          ? <>WHERE {highlightText(s.filterSql.replace(/\s+/g, ' '), query)}</>
                          : highlightText(s.description, query)}
                    </div>
                  )}
                </button>
              )
            })}
            {visible.length === 0 && (
              <div className="mon-table-select-empty">
                未找到匹配「{query}」的标准编码来源
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
