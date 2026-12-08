import { ArrowDown, ArrowUp, KeyRound, Plus, RefreshCw, Search, Table2, Waypoints, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { linkIndex, metricsOfGrain } from '../../metricLinks'
import { shortTime, useMetricStore } from '../../metrics'
import { layerClass } from '../../models'
import { completeness, dimTable, domainName, keyProp, ontology, useOntology, type MasterRecord, type ObjectType, type Property } from '../../ontology'
import { IconButton } from '../Tooltip'
import { MetricChip } from './Chips'
import RecordPanel, { RecordDialog } from './RecordPanel'

const NUMERIC = ['INT', 'DECIMAL']

function cell(p: Property, v: string | undefined) {
  if (!v?.trim()) return <span className="onto-missing">缺失</span>
  if (p.key) return <code>{v}</code>
  return p.type === 'DECIMAL' && !Number.isNaN(Number(v)) ? Number(v).toLocaleString('zh-CN') : v
}

/** The master data of one grain: the rows of its dimension table, with columns taken from the object type's properties. */
export default function MasterDataView({ object, onOpenObject }: { object: ObjectType; onOpenObject: (id: string) => void }) {
  const s = useOntology()
  const index = linkIndex(useMetricStore(), s)
  const counted = new Set(index.byGrain.get(object.id))
  const metrics = metricsOfGrain(index, object.id)
  const [text, setText] = useState('')
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [sort, setSort] = useState<{ code: string; dir: 1 | -1 } | null>(null)
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  const key = keyProp(object)
  const all = s.records[object.id] ?? []
  const table = dimTable(object)
  const filterProps = object.props.filter((p) => p.filter && p.options)
  const q = text.trim().toLowerCase()
  const rows = all.filter((r) => filterProps.every((p) => !filters[p.code] || r[p.code] === filters[p.code])
    && (!q || object.props.some((p) => r[p.code]?.toLowerCase().includes(q))))
  if (sort) {
    const numeric = NUMERIC.includes(object.props.find((p) => p.code === sort.code)?.type ?? '')
    rows.sort((a, b) => {
      const x = a[sort.code] ?? '', y = b[sort.code] ?? ''
      // Missing values last, whichever way the column is sorted.
      if (!x || !y) return x ? -1 : y ? 1 : 0
      return (numeric ? Number(x) - Number(y) : x.localeCompare(y, 'zh')) * sort.dir
    })
  }
  const filled = completeness(object, all)
  const opened = key && all.find((r) => r[key.code] === openKey)
  const filtering = !!q || filterProps.some((p) => filters[p.code])

  const sync = () => {
    setSyncing(true)
    timer.current = setTimeout(() => { ontology.markSynced(); setSyncing(false) }, 900)
  }
  const stat = (label: string, value: React.ReactNode, hint?: string) => (
    <div className="onto-stat" title={hint}>
      <div className="onto-stat-label">{label}</div>
      <div className="onto-stat-value">{value}</div>
    </div>
  )

  return (
    <div className="mws">
      <div className="tabs mtoolbar">
        <Table2 size={14} className="muted" />
        <span className="mtoolbar-title">主数据 · {object.name}</span>
        {filterProps.map((p) => (
          <select key={p.code} value={filters[p.code] ?? ''} onChange={(e) => setFilters({ ...filters, [p.code]: e.target.value })}>
            <option value="">全部{p.name}</option>
            {p.options!.map((x) => <option key={x}>{x}</option>)}
          </select>
        ))}
        <div className="search mini">
          <Search size={13} className="muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="搜索任意属性" spellCheck={false} />
          {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={13} /></IconButton>}
        </div>
        <span className="grow" />
        <span className="muted small nowrap">{filtering ? `${rows.length} / ${all.length} 条` : `${all.length} 条`}</span>
        <button className="btn" title={`在知识图谱中查看「${object.name}」`} onClick={() => onOpenObject(object.id)}><Waypoints size={13} />图谱定义</button>
        <button className="btn primary" disabled={!key} onClick={() => setAdding(true)}><Plus size={13} />新增记录</button>
      </div>
      <div className="mwork">
        <div className="mws-body onto-master">
          <div className="onto-stats">
            {stat('粒度', <>{object.name}<span className="muted small"> · {domainName(s, object.domain)}</span></>, object.desc)}
            {stat('绑定维表', table ? <><span className={'ltag ' + layerClass(table.layer)}>{table.layer}</span><code>{table.table}</code></> : <span className="muted">未绑定</span>, table?.role)}
            {stat('主键', key ? <><KeyRound size={12} className="mfield-pk" /><code>{key.code}</code></> : <span className="muted">未定义</span>)}
            {stat('记录数', <span className="num">{all.length}</span>)}
            {stat('属性完整率', filled == null ? <span className="muted">—</span> : <span className={'num' + (filled < 1 ? ' warn' : '')}>{(filled * 100).toFixed(1)}%</span>,
              '已填写的单元格占全部单元格的比例')}
            {stat('最近同步', <>
              <span className="num">{shortTime(s.syncedAt)}</span>
              <IconButton label="从维表重新同步（示例）" className="icon-btn onto-sync" disabled={syncing} onClick={sync}>
                <RefreshCw size={12} className={syncing ? 'spin' : undefined} />
              </IconButton>
            </>)}
          </div>
          {metrics.length > 0 && (
            <div className="onto-related">
              <span className="muted" title="按这个粒度统计的指标，以及口径或 SQL 用到它的指标">相关指标</span>
              {metrics.map((m) => <MetricChip key={m.id} metric={m} note={counted.has(m) ? '按此粒度统计' : undefined} />)}
            </div>
          )}
          {all.length ? (
            <div className="catalog-wrap">
              <table className="catalog onto-table">
                <thead>
                  <tr>
                    {object.props.map((p) => (
                      <th key={p.code} className="sortable" title={p.code + (p.field ? `\n${p.field}` : '')}
                        onClick={() => setSort((x) => (x?.code === p.code ? (x.dir === 1 ? { code: p.code, dir: -1 } : null) : { code: p.code, dir: 1 }))}>
                        {p.name}{sort?.code === p.code && (sort.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r[key!.code]} className={'clickable' + (openKey === r[key!.code] ? ' on' : '')} onClick={() => setOpenKey(r[key!.code])}>
                      {object.props.map((p) => <td key={p.code} className={NUMERIC.includes(p.type) ? 'num' : undefined}>{cell(p, r[p.code])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
              {!rows.length && <div className="tree-empty catalog-empty">没有符合条件的记录</div>}
            </div>
          ) : (
            <div className="onto-empty">
              <Table2 size={22} className="muted" />
              <div><b>「{object.name}」暂未接入示例数据</b></div>
              <div className="muted">
                这个粒度来自知识图谱，主数据{table ? <>对应维表 <code>{table.table}</code></> : '还没有绑定维表'}。
                表格的列会按它的 {object.props.length} 个属性生成，可以先手动新增记录。
              </div>
              <div className="chips">
                {object.props.map((p) => <span key={p.code} className="tag" title={p.code}>{p.key && <KeyRound size={10} className="mfield-pk" />}{p.name}</span>)}
              </div>
            </div>
          )}
        </div>
        {opened && <RecordPanel key={openKey} object={object} record={opened as MasterRecord} onClose={() => setOpenKey(null)} onOpenObject={onOpenObject} />}
      </div>
      {adding && <RecordDialog object={object} onClose={() => setAdding(false)} onCreated={(k) => { setAdding(false); setOpenKey(k) }} />}
    </div>
  )
}
