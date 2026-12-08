import { ChevronDown, ChevronRight, Folder, FolderOpen, LayoutList, Search, Sigma, SquareFunction, X } from 'lucide-react'
import { useState } from 'react'
import { KIND_HINT, KIND_LABEL, bySeq, groupsOf, statusOf, useMetricStore, type Metric, type MetricKind, type Status } from '../../metrics'
import { IconButton } from '../Tooltip'
import { StatusDot } from './Status'

interface Props {
  kind: MetricKind
  onKind: (k: MetricKind) => void
  selectedId: string | null
  onSelect: (id: string) => void
  /** Open the catalog, optionally filtered to one status. */
  onCatalog: (status?: Status) => void
  catalogOpen: boolean
}

const KINDS: MetricKind[] = ['atomic', 'derived']

/** The metrics of one kind, grouped by 指标归属. */
export default function MetricSidebar({ kind, onKind, selectedId, onSelect, onCatalog, catalogOpen }: Props) {
  const s = useMetricStore()
  const [text, setText] = useState('')
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const toggle = (id: string) => setClosed((c) => {
    const n = new Set(c)
    if (!n.delete(id)) n.add(id)
    return n
  })

  const mine = s.metrics.filter((m) => m.kind === kind).sort(bySeq)
  const Icon = kind === 'atomic' ? Sigma : SquareFunction
  const todo = s.metrics.filter((m) => statusOf(m) === 'todo').length
  const stale = s.metrics.filter((m) => statusOf(m) === 'stale').length

  const row = (m: Metric, depth: number, sub?: string) => (
    <div key={m.id} className={'tree-row mrow' + (selectedId === m.id ? ' active' : '')} style={{ paddingLeft: 6 + depth * 14 }}
      onClick={() => onSelect(m.id)} title={`${m.name}\n${m.definition}`}>
      <StatusDot status={statusOf(m)} />
      <Icon size={13} className={'icon-' + kind} />
      <span className="tree-label">{m.name}</span>
      <span className="tree-sub">{sub ?? m.code}</span>
    </div>
  )

  const group = (name: string, count: number) => {
    const open = !closed.has(name)
    const Chevron = open ? ChevronDown : ChevronRight
    const FolderIcon = open ? FolderOpen : Folder
    return (
      <div className="tree-row" style={{ paddingLeft: 6 }} onClick={() => toggle(name)}>
        <Chevron size={14} className="muted" />
        <FolderIcon size={14} className="icon-dir" />
        <span className="tree-label">{name}</span>
        <span className="tree-sub">{count}</span>
      </div>
    )
  }

  const q = text.trim().toLowerCase()
  const hits = q ? mine.filter((m) => [m.name, m.code, m.definition, m.formula].some((x) => x.toLowerCase().includes(q))) : null
  // Groups in the sheet's order, the same for both kinds.
  const tree = groupsOf(s.metrics).filter((g) => mine.some((m) => m.group === g)).map((g) => {
    const list = mine.filter((m) => m.group === g)
    return (
      <div key={g}>
        {group(g, list.length)}
        {!closed.has(g) && list.map((m) => row(m, 1))}
      </div>
    )
  })

  return (
    <aside className="sidebar">
      <div className={'catalog-entry' + (catalogOpen ? ' on' : '')} onClick={() => onCatalog()}>
        <LayoutList size={14} />
        <span className="catalog-entry-name">指标目录</span>
        <span className="grow" />
        <button className="catalog-count todo" title="还没有 SQL 的指标" onClick={(e) => { e.stopPropagation(); onCatalog('todo') }}>
          待开发 {todo}
        </button>
        <button className="catalog-count stale" title="口径改过、SQL 待同步的指标" onClick={(e) => { e.stopPropagation(); onCatalog('stale') }}>
          待更新 {stale}
        </button>
      </div>
      <div className="sidebar-nav">
        <div className="seg sidebar-modes">
          {KINDS.map((k) => (
            <button key={k} className={kind === k ? 'on' : ''} onClick={() => onKind(k)} title={KIND_HINT[k]}>
              {k === 'atomic' ? <Sigma size={13} /> : <SquareFunction size={13} />}{KIND_LABEL[k]}
              <span className="muted">{s.metrics.filter((m) => m.kind === k).length}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="search-bar">
        <div className="search">
          <Search size={14} className="muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={`搜索${KIND_LABEL[kind]}`} spellCheck={false} />
          {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={14} /></IconButton>}
        </div>
      </div>
      <div className="tree">
        {hits ? hits.map((m) => row(m, 0, m.group)) : tree}
        {hits?.length === 0 && <div className="tree-empty">无匹配结果</div>}
        {!hits && !mine.length && <div className="tree-empty">还没有{KIND_LABEL[kind]}</div>}
      </div>
    </aside>
  )
}
