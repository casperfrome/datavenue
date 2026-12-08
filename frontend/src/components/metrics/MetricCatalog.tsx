import { ArrowDown, ArrowUp, LayoutList, Search, Sigma, SquareFunction, X } from 'lucide-react'
import { useState } from 'react'
import {
  KIND_LABEL, STATUS_HINT, STATUS_LABEL, bySeq, depsOf, groupsOf, shortTime, statusOf, useMetricStore, type MetricKind, type Status,
} from '../../metrics'
import { IconButton } from '../Tooltip'
import { StatusBadge } from './Status'

export interface CatalogFilter {
  type: 'all' | MetricKind
  status: 'all' | Status
  text: string
}

type SortKey = 'seq' | 'name' | 'group' | 'status' | 'updated'
const STATUS_ORDER: Record<Status, number> = { stale: 0, todo: 1, done: 2 }
const STATUSES: Status[] = ['todo', 'stale', 'done']

/** Every metric in one table; filtered by status it doubles as the warehouse's to-do list. */
export default function MetricCatalog({ filter, onFilter, onOpen }: {
  filter: CatalogFilter
  onFilter: (f: CatalogFilter) => void
  onOpen: (id: string) => void
}) {
  const s = useMetricStore()
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'group', dir: 1 })
  const set = (patch: Partial<CatalogFilter>) => onFilter({ ...filter, ...patch })

  const groupOrder = new Map(groupsOf(s.metrics).map((g, i) => [g, i]))
  const all = s.metrics.filter((m) => filter.type === 'all' || m.kind === filter.type).map((m) => ({
    m, status: statusOf(m),
    blocked: m.kind === 'derived' && depsOf(s, m).some((d) => statusOf(d) === 'todo'),
  }))
  const count = (st: Status) => all.filter((r) => r.status === st).length
  const q = filter.text.trim().toLowerCase()
  const rows = all.filter((r) => (filter.status === 'all' || r.status === filter.status)
    && (!q || [r.m.name, r.m.code, r.m.definition, r.m.formula, r.m.group].some((x) => x.toLowerCase().includes(q))))
  type Row = typeof rows[number]
  const cmp: Record<SortKey, (a: Row, b: Row) => number> = {
    seq: (a, b) => bySeq(a.m, b.m),
    name: (a, b) => a.m.name.localeCompare(b.m.name, 'zh'),
    group: (a, b) => (groupOrder.get(a.m.group) ?? 0) - (groupOrder.get(b.m.group) ?? 0) || bySeq(a.m, b.m),
    status: (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || bySeq(a.m, b.m),
    updated: (a, b) => a.m.updatedAt.localeCompare(b.m.updatedAt) || bySeq(a.m, b.m),
  }
  rows.sort((a, b) => cmp[sort.key](a, b) * sort.dir)

  const th = (key: SortKey, label: string) => (
    <th className="sortable" onClick={() => setSort((x) => ({ key, dir: x.key === key ? (-x.dir as 1 | -1) : key === 'updated' ? -1 : 1 }))}>
      {label}{sort.key === key && (sort.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
    </th>
  )

  return (
    <div className="mws">
      <div className="tabs mtoolbar">
        <LayoutList size={14} className="muted" />
        <span className="mtoolbar-title">指标目录</span>
        <div className="seg mini catalog-seg">
          {(['all', 'atomic', 'derived'] as const).map((t) => (
            <button key={t} className={filter.type === t ? 'on' : ''} onClick={() => set({ type: t })}>{t === 'all' ? '全部' : KIND_LABEL[t]}</button>
          ))}
        </div>
        <div className="seg mini catalog-seg">
          <button className={filter.status === 'all' ? 'on' : ''} onClick={() => set({ status: 'all' })}>全部状态 {all.length}</button>
          {STATUSES.map((st) => (
            <button key={st} className={filter.status === st ? 'on' : ''} title={STATUS_HINT[st]} onClick={() => set({ status: st })}>
              {STATUS_LABEL[st]} {count(st)}
            </button>
          ))}
        </div>
        <div className="search mini">
          <Search size={13} className="muted" />
          <input value={filter.text} onChange={(e) => set({ text: e.target.value })} placeholder="名称、编码、定义、公式、归属" spellCheck={false} />
          {filter.text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => set({ text: '' })}><X size={13} /></IconButton>}
        </div>
      </div>
      <div className="mws-body catalog-body">
        <div className="catalog-legend muted small">
          {STATUSES.map((st) => <span key={st}><StatusBadge status={st} />{STATUS_HINT[st]}</span>)}
        </div>
        <div className="catalog-wrap">
          <table className="catalog">
            <thead>
              <tr>
                {th('seq', '序号')}
                {th('name', '指标')}
                <th>类型</th>
                {th('group', '指标归属')}
                <th>指标定义</th>
                {th('status', '状态')}
                <th>开发负责人</th>
                {th('updated', 'SQL 更新')}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ m, status, blocked }) => {
                const Icon = m.kind === 'atomic' ? Sigma : SquareFunction
                return (
                  <tr key={m.id} className="clickable" onClick={() => onOpen(m.id)}>
                    <td className="muted small nowrap">{m.seq ?? ''}</td>
                    <td>
                      <div className="catalog-name"><Icon size={13} className={'icon-' + m.kind} />{m.name}</div>
                      {m.code && <code className="muted small">{m.code}</code>}
                    </td>
                    <td><span className={'kind-tag ' + m.kind}>{KIND_LABEL[m.kind]}</span></td>
                    <td className="muted nowrap">{m.group}</td>
                    <td><div className="clamp2" title={m.definition}>{m.definition}</div></td>
                    <td className="nowrap">
                      <StatusBadge status={status} />
                      {blocked && <div className="small warn">依赖未开发</div>}
                    </td>
                    <td className="small">{m.devOwner}</td>
                    <td className="muted small nowrap">{shortTime(m.updatedAt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {!rows.length && <div className="tree-empty catalog-empty">{s.metrics.length ? '没有符合条件的指标' : '还没有指标'}</div>}
        </div>
      </div>
    </div>
  )
}
