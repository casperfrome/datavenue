import { IconButton } from './Tooltip'
import { ChevronLeft, ChevronRight, Download, FileCode2, GitBranch, ListChecks, Loader2, Play, Search, X } from 'lucide-react'
import { useEffect, useEffectEvent, useState } from 'react'
import { api, getGuanOrigin, type DatasetDetail, type SavedQuery } from '../api'
import { rememberColumns } from '../completion'
import { useRequest } from '../requests'
import RequestStatus from './RequestStatus'
import DownstreamView from './DownstreamView'
import EtlView from './EtlView'
import FieldLineage from './FieldLineage'
import FavoriteButton from './FavoriteButton'

interface Props {
  id: string
  onClose: () => void
  canBack: boolean
  canForward: boolean
  onBack: () => void
  onForward: () => void
  onPreview: (d: DatasetDetail) => void
  onProbe: (d: DatasetDetail, fields: string[]) => void
  onInsert: (text: string) => void
  onInsertSelect: (d: DatasetDetail) => void
  onOpen: (id: string) => void
  onOpenSql: (sql: string, title: string) => void
  onOpenSqlFile: (file: SavedQuery) => void
  onExport: (d: DatasetDetail) => void | Promise<void>
}

function ProbeFields({ dataset, onRun }: { dataset: DatasetDetail; onRun: (names: string[]) => void }) {
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const term = search.trim().toLowerCase()
  const visible = dataset.columns.filter(c => c.name.toLowerCase().includes(term) || c.comment?.toLowerCase().includes(term))
  const toggle = (name: string) => setSelected(names =>
    names.includes(name) ? names.filter(n => n !== name) : [...names, name])

  return <section className="probe-fields" aria-label="选择探查字段">
    <input type="search" aria-label="搜索字段名或注释" placeholder="搜索字段名或注释" value={search}
      onChange={e => setSearch(e.target.value)} />
    <div className="probe-list">
      {visible.map(c => <label key={c.name} title={[c.name, c.comment].filter(Boolean).join(' · ')}>
        <input type="checkbox" checked={selected.includes(c.name)} onChange={() => toggle(c.name)} />
        <span className="field-name">{c.name}</span>
        {c.comment && <small className="field-comment">{c.comment}</small>}
      </label>)}
      {!visible.length && <span className="muted small">{dataset.columns.length ? '没有匹配的字段' : '数据集没有字段'}</span>}
    </div>
    <div className="probe-footer"><span className="muted small">已选 {selected.length} 个字段</span>
      <button className="btn" disabled={!selected.length} onClick={() => onRun(selected)}>开始探查</button>
    </div>
  </section>
}

/** Keyed by dataset so navigation cancels a pending file lookup and clears its status. */
function DatasetActions({ d, onPreview, onProbe, onInsertSelect, onExport, onOpenSqlFile }:
  { d: DatasetDetail } & Pick<Props, 'onPreview' | 'onProbe' | 'onInsertSelect' | 'onExport' | 'onOpenSqlFile'>) {
  const [probing, setProbing] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [requested, setRequested] = useState(false)
  const sqlReq = useRequest<{ file: SavedQuery | null }>(requested ? () =>
    (d.dataFlowId ? api.etlSqlFile(d.dataFlowId) : Promise.resolve(null)).then((file) => ({ file })) : null,
  [d.dataFlowId])
  const openFile = useEffectEvent(onOpenSqlFile)
  useEffect(() => {
    if (sqlReq.data?.file) openFile(sqlReq.data.file)
  }, [sqlReq.data])
  const open = () => {
    if (requested) sqlReq.retry()
    else setRequested(true)
  }
  const runExport = async () => {
    if (exporting) return
    setExporting(true)
    try {
      await onExport(d)
    } finally {
      setExporting(false)
    }
  }
  const missing = !sqlReq.loading && !sqlReq.error && sqlReq.data?.file === null

  return (
    <>
      <div className="panel-actions">
        <button className="btn" onClick={() => onPreview(d)}><Play size={13} />预览</button>
        <button className="btn" aria-expanded={probing} onClick={() => setProbing(!probing)}><ListChecks size={13} />唯一字段探查</button>
        <button className="btn" title="插入列出全部字段的 SELECT 语句" onClick={() => onInsertSelect(d)}>
          <FileCode2 size={13} />插入 SELECT
        </button>
        <button className="btn" disabled={d.canExport === false || exporting} onClick={() => { void runExport() }}>
          {exporting ? <Loader2 size={13} className="spin" /> : <Download size={13} />}全量导出
        </button>
        <button className="btn" onClick={open} disabled={sqlReq.loading}>
          {sqlReq.loading ? <Loader2 size={13} className="spin" /> : <FileCode2 size={13} />}打开SQL
        </button>
      </div>
      {probing && <ProbeFields dataset={d} onRun={fields => { setProbing(false); onProbe(d, fields) }} />}
      {(sqlReq.loading || !!sqlReq.error || missing) && (
        <div className="panel-action-status" role="status">
          <RequestStatus req={sqlReq} label="打开 SQL 文件" onRetry={sqlReq.retry} compact />
          {missing && <div className="muted small">该数据集没有对应的 SQL 文件</div>}
        </div>
      )}
    </>
  )
}

export default function DatasetPanel({ id, onClose, canBack, canForward, onBack, onForward, onPreview, onProbe, onInsert, onInsertSelect, onOpen, onOpenSql, onOpenSqlFile, onExport }: Props) {
  const req = useRequest<DatasetDetail>(() => api.dataset(id).then((x) => {
    rememberColumns(x.id, x.columns)
    return x
  }), [id])
  const d = req.data?.id === id ? req.data : null
  const [tab, setTab] = useState<'fields' | 'etl' | 'downstream'>('fields')
  const [lineageOf, setLineageOf] = useState<string | null>(null)
  const [fieldQuery, setFieldQuery] = useState('')

  useEffect(() => { setLineageOf(null); setFieldQuery('') }, [id])

  const hasEtl = !!(d?.dataFlowId || d?.sourceSql)
  const view = tab === 'etl' && !hasEtl ? 'fields' : tab
  const lineage = view === 'fields' ? lineageOf : null
  const fq = fieldQuery.trim().toLowerCase()
  const filteredCols = d ? (fq
    ? d.columns.filter((c) => c.name.toLowerCase().includes(fq) || c.comment?.toLowerCase().includes(fq))
    : d.columns) : []

  return (
    <aside className={'panel' + (view !== 'fields' || lineage ? ' wide' : '')}>
      <div className="panel-head nav">
        <IconButton className="icon-btn" onClick={onBack} disabled={!canBack} label="后退"><ChevronLeft size={16} /></IconButton>
        <IconButton className="icon-btn" onClick={onForward} disabled={!canForward} label="前进"><ChevronRight size={16} /></IconButton>
        <span className="panel-title guan-link" title={d ? `${d.name}\n⌘+点击在观远中打开` : undefined}
          onClick={(e) => {
            if (d && (e.metaKey || e.ctrlKey)) {
              const origin = getGuanOrigin()
              if (origin) window.open(`${origin}/data-center/data-sets/x/${d.id}/details/data-model`, '_blank', 'noopener')
            }
          }}>{d?.name ?? ''}</span>
        {d && <FavoriteButton kind="dataset" id={d.id} />}
        <IconButton className="icon-btn" onClick={onClose} label="关闭"><X size={15} /></IconButton>
      </div>
      {!d && <RequestStatus req={req} label="读取数据集" onRetry={req.retry} />}
      {d && (
        <>
          <div className="meta">
            {d.dirPath && <div className="meta-path">{d.dirPath}</div>}
            <div className="meta-tags">
              <span className="tag">{d.displayType}</span>
              {d.rowCount != null && <span className="tag">{d.rowCount.toLocaleString()} 行</span>}
              <span className="tag">{d.columns.length} 列</span>
            </div>
            {d.description && <div className="meta-desc">{d.description}</div>}
          </div>
          <DatasetActions key={d.id} d={d} onPreview={onPreview} onProbe={onProbe} onInsertSelect={onInsertSelect}
            onExport={onExport} onOpenSqlFile={onOpenSqlFile} />
          <div className="seg">
            <button className={view === 'fields' ? 'on' : ''} onClick={() => { setTab('fields'); setLineageOf(null) }}>字段</button>
            <button className={view === 'etl' ? 'on' : ''} onClick={() => setTab('etl')} disabled={!hasEtl}>
              {d.dataFlowId || !d.sourceSql ? 'ETL 详情' : '取数 SQL'}
            </button>
            <button className={view === 'downstream' ? 'on' : ''} onClick={() => setTab('downstream')}>下游</button>
          </div>
          {view === 'downstream' ? (
            <DownstreamView dsId={d.id} onOpen={onOpen} />
          ) : lineage ? (
            <FieldLineage dsId={d.id} dsName={d.name} column={lineage} traceable={!!(d.dataFlowId || d.sourceSql)} onBack={() => setLineageOf(null)} onOpen={onOpen} onOpenSql={onOpenSql} />
          ) : view === 'fields' ? (
            <>
              {d.columns.length > 0 && (
                <div className="search fields-search">
                  <Search size={13} className="muted" />
                  <input value={fieldQuery} onChange={(e) => setFieldQuery(e.target.value)} placeholder="搜索字段名或注释" spellCheck={false} />
                  {fieldQuery && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setFieldQuery('')}><X size={13} /></IconButton>}
                </div>
              )}
              <div className="fields">
                {filteredCols.map((c) => (
                  <div key={c.name} className="field" onDoubleClick={() => onInsert(c.name)} title={c.comment || c.name}>
                    <span className="field-name">{c.name}</span>
                    <span className="field-type">{c.type}</span>
                    <IconButton className="icon-btn field-lineage" label="查看字段血缘与影响" onClick={() => setLineageOf(c.name)}
                      onDoubleClick={(e) => e.stopPropagation()}><GitBranch size={12} /></IconButton>
                    {c.comment && <span className="field-comment">{c.comment}</span>}
                  </div>
                ))}
                {!filteredCols.length && (
                  <div className="tree-empty">{d.columns.length ? '没有匹配的字段' : '数据集没有字段'}</div>
                )}
              </div>
            </>
          ) : (
            <EtlView dsId={d.id} dataFlowId={d.dataFlowId} sourceSql={d.sourceSql} onOpen={onOpen} onOpenSql={onOpenSql} />
          )}
        </>
      )}
    </aside>
  )
}
