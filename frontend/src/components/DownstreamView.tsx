import { IconButton, IconLink } from './Tooltip'
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, useGuanOrigin, type Atlas, type Downstream } from '../api'
import { STATUS } from '../etlStatus'
import { useRequest } from '../requests'
import RequestStatus from './RequestStatus'

interface Props {
  dsId: string
  onOpen: (dsId: string) => void
}

const CARD_TYPES: Record<string, string> = { CHART: '图表', SELECTOR: '筛选器', TABLE: '表格', RICH_TEXT: '文本' }
const DS_TYPES: Record<string, string> = { DATA_SET_SPARK_VIEW: '视图', DATA_SET_DB_EXTRACT: '抽取', DATA_SET_OTHERS: '其他' }
const SHOWN = 50

function More({ total, shown, onMore }: { total: number; shown: number; onMore: () => void }) {
  return total > shown
    ? <button className="link small" style={{ alignSelf: 'flex-start' }} onClick={onMore}>显示全部 {total} 个</button>
    : null
}

function AtlasPage({ p }: { p: Atlas['pages'][number] }) {
  const guanOrigin = useGuanOrigin()
  const [open, setOpen] = useState(false)
  return (
    <div className="step">
      <div className="step-head">
        <IconButton className="icon-btn hop-toggle" label={!p.cards.length ? '暂无卡片' : open ? '收起卡片' : '展开卡片'} onClick={() => setOpen(!open)} disabled={!p.cards.length}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</IconButton>
        <span className="step-name" title={p.dirPath}>{p.name}</span>
        {p.kind === 'report' && <span className="tag">报表</span>}
        {p.draft && <span className="tag" title="页面未发布的修改里引用了它">草稿</span>}
        <span className="muted small">第 {p.hop} 层 · {p.cards.length} 张卡片</span>
        {p.kind === 'page' && guanOrigin && (
          <IconLink className="icon-btn" label="在观远中打开页面" href={`${guanOrigin}/page/${p.pgId}`} target="_blank"
            rel="noreferrer"><ExternalLink size={13} /></IconLink>
        )}
      </div>
      {open && p.cards.map((c) => (
        <div key={c.cdId} className="etl-row" title={c.cdId}>
          <span className="etl-row-name">{c.name}</span>
          {c.cdType && <span className="tag">{CARD_TYPES[c.cdType] ?? c.cdType}</span>}
        </div>
      ))}
    </div>
  )
}

/** The whole downstream from Guandata's resource graph, which can take a while for a widely used table. */
function AtlasSection({ dsId, onOpen }: Props) {
  const req = useRequest<Atlas>(() => api.atlas(dsId), [dsId])
  const data = req.data
  const [all, setAll] = useState({ datasets: false, pages: false })

  useEffect(() => setAll({ datasets: false, pages: false }), [dsId])

  const head = <div className="etl-title">全部下游 <span className="muted small" style={{ fontWeight: 400 }}>观远血缘</span></div>
  if (!data) return (
    <div className="etl-section">{head}
      <RequestStatus compact req={req} label="读取观远血缘" hint="下游很多时可能要半分钟" onRetry={req.retry} />
    </div>
  )
  const { counts } = data
  const datasets = all.datasets ? data.datasets : data.datasets.slice(0, SHOWN)
  const pages = all.pages ? data.pages : data.pages.slice(0, SHOWN)
  return (
    <>
      <div className="etl-section">
        {head}
        <div className="muted small">
          {counts.datasets} 个数据集（{counts.views} 个视图）· {counts.etls} 个 ETL · {counts.pages} 个看板和报表，共 {counts.cards} 张卡片
          {counts.depth > 0 && ` · 最深 ${counts.depth} 层`}。包括草稿、测试和副本资源。
        </div>
      </div>
      {data.datasets.length > 0 && (
        <div className="etl-section">
          <div className="etl-title">下游数据集 <span className="muted small">{counts.datasets}</span></div>
          {datasets.map((d) => (
            <div key={d.id} className="etl-row clickable" onClick={() => onOpen(d.id)} title={d.dirPath}>
              <span className="muted small">第 {d.hop} 层</span>
              <span className="etl-row-name">{d.name}</span>
              {DS_TYPES[d.type] && <span className="tag">{DS_TYPES[d.type]}</span>}
              {d.via && d.via !== d.name && <span className="muted small down-path" title={`经 ETL「${d.via}」`}>经 {d.via}</span>}
            </div>
          ))}
          <More total={data.datasets.length} shown={datasets.length} onMore={() => setAll({ ...all, datasets: true })} />
        </div>
      )}
      {data.pages.length > 0 && (
        <div className="etl-section">
          <div className="etl-title">看板和报表 <span className="muted small">{counts.pages}</span></div>
          {pages.map((p) => <AtlasPage key={p.pgId + p.draft} p={p} />)}
          <More total={data.pages.length} shown={pages.length} onMore={() => setAll({ ...all, pages: true })} />
        </div>
      )}
    </>
  )
}

export default function DownstreamView({ dsId, onOpen }: Props) {
  const guanOrigin = useGuanOrigin()
  const req = useRequest<Downstream>(() => api.downstream(dsId), [dsId])
  const data = req.data
  if (!data) return <RequestStatus req={req} label="读取下游" onRetry={req.retry} />

  const { etls, cards } = data
  const cardCount = cards.pages.reduce((n, p) => n + p.cards.length, 0)

  return (
    <div className="etl">
      <div className="etl-section">
        <div className="etl-title">ETL <span className="muted small">{etls.length}</span></div>
        {etls.length === 0 && <div className="muted small">没有 ETL 以该数据集为输入</div>}
        {etls.map((e) => {
          const [statusText, statusCls] = STATUS[e.status ?? ''] ?? [e.status ?? '-', '']
          return (
            <div key={e.id} className="step">
              <div className="step-head">
                <span className="step-name" title={e.id}>{e.name}</span>
                <span className={'status ' + statusCls}>{statusText}</span>
                {e.dirPath && <span className="muted small down-path" title={e.dirPath}>{e.dirPath}</span>}
              </div>
              {e.outputs.map((o) => (
                <div key={o.dsId} className={'etl-row' + (o.dsId === dsId ? ' current' : ' clickable')}
                  onClick={() => o.dsId !== dsId && onOpen(o.dsId)} title={o.dsId}>
                  <span className="muted small">输出</span>
                  <span className="etl-row-name">{o.name}</span>
                </div>
              ))}
            </div>
          )
        })}
      </div>

      <div className="etl-section">
        <div className="etl-title">卡片 <span className="muted small">{cardCount}</span></div>
        {cardCount === 0 && !cards.unreadable && <div className="muted small">没有卡片使用该数据集</div>}
        {cards.pages.map((p, i) => (
          <div key={`${p.pgId ?? i}:${p.draft ? 'draft' : 'pub'}`} className="step">
            <div className="step-head">
              <span className="step-name" title={p.path}>{p.path || '-'}</span>
              {p.draft && <span className="tag" title="页面有未发布的修改，这些卡片在草稿里">草稿</span>}
              {p.pgId && guanOrigin && (
                <IconLink className="icon-btn" label="在观远中打开页面" href={`${guanOrigin}/page/${p.pgId}`}
                  target="_blank" rel="noreferrer"><ExternalLink size={13} /></IconLink>
              )}
            </div>
            {p.cards.map((c) => (
              <div key={c.cdId} className="etl-row" title={c.cdId}>
                <span className="etl-row-name">{c.name}</span>
                {c.cdType && <span className="tag">{CARD_TYPES[c.cdType] ?? c.cdType}</span>}
              </div>
            ))}
          </div>
        ))}
        {cards.unreadable > 0 && <div className="muted small">另有 {cards.unreadable} 张卡片无权限查看</div>}
      </div>

      <AtlasSection dsId={dsId} onOpen={onOpen} />

      <div className="muted small">
        ETL 索引同步于 {data.etlSyncedAt?.slice(0, 16).replace('T', ' ') ?? '-'}，点击顶部同步按钮可刷新
      </div>
    </div>
  )
}
