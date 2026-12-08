import { IconButton, IconLink } from './Tooltip'
import { Check, ChevronDown, ChevronRight, ExternalLink, LayoutDashboard, Loader2, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, errorText, useGuanOrigin, type FieldCards, type Impact, type ImpactCheck, type ImpactNode, type IndexStatus } from '../api'
import { useRequest } from '../requests'
import RequestStatus from './RequestStatus'

interface Props {
  dsId: string
  column: string
  onOpen: (dsId: string) => void
}

const KINDS: Record<string, string> = { direct: '直取', rename: '改名', expr: '计算', agg: '聚合' }
const COND_KINDS: Record<string, string> = {
  where: 'WHERE', having: 'HAVING', qualify: 'QUALIFY', group: '分组', join: '关联', filter: '筛选', dedupe: '去重', pivot: '行转列',
}
const CARD_TYPES: Record<string, string> = { CHART: '图表', SELECTOR: '筛选器', TABLE: '表格', RICH_TEXT: '文本' }
const time = (s?: string | null) => s?.slice(0, 16).replace('T', ' ') ?? '-'

function IndexBar({ status, onBuild }: { status: IndexStatus; onBuild: (full: boolean) => void }) {
  if (status.running) {
    const pct = status.total ? Math.round((status.done / status.total) * 100) : 0
    return (
      <div className="index-bar">
        <Loader2 size={12} className="spin" />
        <span>正在建立字段索引 {status.done} / {status.total || '…'}</span>
        <span className="index-progress"><i style={{ width: pct + '%' }} /></span>
      </div>
    )
  }
  return (
    <div className="index-bar muted small">
      <span>字段索引覆盖 {status.flows} 个 ETL 和视图{status.failed > 0 && `（${status.failed} 个解析失败未计入）`} · 更新于 {time(status.builtAt)}</span>
      <span className="grow" />
      <button className="link small" title="只重建版本有变化的 ETL" onClick={() => onBuild(false)}><RefreshCw size={11} /> 更新</button>
      <button className="link small" title="重新解析全部 ETL，也会反映输入数据集的字段变化" onClick={() => onBuild(true)}>全部重建</button>
      {status.error && <span className="bad-text">上次失败：{status.error}</span>}
    </div>
  )
}

/** Cards built on one dataset that use the field; loaded on demand since each card's config is fetched. */
function CardList({ data }: { data: FieldCards }) {
  const guanOrigin = useGuanOrigin()
  const count = data.pages.reduce((n, p) => n + p.cards.length, 0)
  return (
    <div className="impact-cards">
      {count === 0 && <div className="muted small">检查了 {data.checked} 张卡片，没有使用该字段</div>}
      {data.pages.map((p, i) => (
        <div key={`${p.pgId ?? i}:${p.draft ? 'draft' : 'pub'}`} className="impact-page">
          <div className="impact-page-head">
            <span className="muted small" title={p.path}>{p.path || '-'}</span>
            {p.draft && <span className="tag">草稿</span>}
            {p.pgId && guanOrigin && (
              <IconLink className="icon-btn" label="在观远中打开页面" href={`${guanOrigin}/page/${p.pgId}`} target="_blank"
                rel="noreferrer"><ExternalLink size={11} /></IconLink>
            )}
          </div>
          {p.cards.map((c) => (
            <div key={c.cdId} className="etl-row" title={c.cdId}>
              <span className="etl-row-name">{c.name}</span>
              {c.uses.map((u) => <span key={u} className="kind">{u}</span>)}
              {c.cdType && <span className="tag">{CARD_TYPES[c.cdType] ?? c.cdType}</span>}
            </div>
          ))}
        </div>
      ))}
      {(data.unreadable > 0 || data.failed > 0) && (
        <div className="muted small">
          {data.unreadable > 0 && `另有 ${data.unreadable} 张卡片无权限查看`}
          {data.failed > 0 && ` · ${data.failed} 张卡片配置读取失败`}
        </div>
      )}
    </div>
  )
}

/** Guandata's own one-hop field graph next to the index: confirms it, or shows what the index lacks. */
function NativeCheck({ check, indexed, onOpen }: { check: ImpactCheck; indexed: boolean } & Pick<Props, 'onOpen'>) {
  if (check.error) return <div className="muted small">观远字段血缘核对失败：{check.error}</div>
  const rows = indexed ? check.missing : check.native.map((f) => ({ ...f, cond: false }))
  if (!check.native.length) return indexed ? null : <div className="muted small">观远原生字段血缘也没有记录直接下游</div>
  return (
    <div className="native-check">
      <div className="muted small">
        {!indexed ? `观远原生字段血缘记录的直接下游 ${check.native.length} 个（没有加工方式和条件，也不含视图）：`
          : rows.length ? `观远原生字段血缘记录了 ${check.native.length} 个直接下游，其中 ${rows.length} 个索引里没有：`
            : <><Check size={11} className="ok-text" /> 已与观远原生字段血缘核对：它记录的 {check.native.length} 个直接下游，索引里都有</>}
      </div>
      {rows.map((f) => (
        <div key={f.dsId + f.column} className="hop-head native-row">
          <span className="hop-node clickable" onClick={() => onOpen(f.dsId)}>{f.name}</span>
          <code className="hop-col">{f.column}</code>
          {indexed && <span className="kind" title={f.cond ? '索引记录该 ETL 把这个字段用作条件，没有记为取值来源'
            : '索引中没有：可能是无权限的 ETL、解析失败，或索引已过时'}>{f.cond ? '索引记为条件' : '仅观远记录'}</span>}
        </div>
      ))}
    </div>
  )
}

function useCards(dsId: string, column: string, auto: boolean) {
  const [want, setWant] = useState(auto)
  const req = useRequest<FieldCards>(want ? () => api.fieldCards(dsId, column) : null, [dsId, column, want])
  const load = () => (want ? req.retry() : setWant(true))
  return { data: req.data, error: req.error, loading: req.loading, load, req }
}

function Row({ n, names, depth, onOpen }: { n: ImpactNode; names: Record<string, string> } & Pick<Props, 'onOpen'> & { depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  const [showCards, setShowCards] = useState(false)
  const cards = useCards(n.dsId, n.column, false)
  const toggleCards = () => {
    if (!cards.data && !cards.loading) cards.load()
    setShowCards(!showCards)
  }
  const cardCount = cards.data?.pages.reduce((k, p) => k + p.cards.length, 0)
  return (
    <div className="hop">
      <div className="hop-head">
        {n.children.length > 0
          ? <IconButton className="icon-btn hop-toggle" label={open ? '收起下游' : '展开下游'} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</IconButton>
          : <span className="hop-toggle" />}
        <span className="hop-node clickable" title={`${names[n.dsId] ?? n.dsId}\n${n.flowId?.startsWith('view:') ? 'Spark 视图' : `经 ETL「${n.flowName}」`}`}
          onClick={() => onOpen(n.dsId)}>{names[n.dsId] ?? n.dsId}</span>
        <code className="hop-col">{n.column}</code>
        {n.kind && <span className={'kind k-' + n.kind}>{KINDS[n.kind] ?? n.kind}</span>}
        {!n.repeat && (
          <button className="link small up-toggle" title="查看使用该字段的卡片" onClick={toggleCards}>
            {cards.loading ? <Loader2 size={11} className="spin" /> : <LayoutDashboard size={11} />}
            卡片{cardCount != null && ` ${cardCount}`}
          </button>
        )}
      </div>
      {/* An ETL is usually named after its output; mention it only when that is not the case. */}
      {n.flowName && n.flowName !== names[n.dsId] && <div className="hop-via muted small">经 ETL「{n.flowName}」</div>}
      {n.repeat && <div className="hop-via muted small">同上，已在前面展开</div>}
      {n.conds && n.conds.length > 0 && (
        <div className="hop-via muted small">
          作为条件：{n.conds.map((c) => `${c.flowName} → ${names[c.dsId] ?? c.dsId}（${c.kinds.map((k) => COND_KINDS[k] ?? k).join('、')}）`).join('；')}
        </div>
      )}
      {showCards && (cards.error
        ? <div className="hop-via"><RequestStatus compact req={cards.req} label="读取卡片" onRetry={cards.load} /></div>
        : cards.data && <div className="hop-via"><CardList data={cards.data} /></div>)}
      {open && n.children.length > 0 && (
        <div className="hop-children">
          {n.children.map((c, i) => <Row key={`${c.dsId}:${c.column}:${c.flowId ?? i}`} n={c} names={names} depth={depth + 1} onOpen={onOpen} />)}
        </div>
      )}
    </div>
  )
}

export default function FieldImpact({ dsId, column, onOpen }: Props) {
  const req = useRequest<Impact>(() => api.impact(dsId, column), [dsId, column])
  const data = req.data
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const cards = useCards(dsId, column, true)
  const checkReq = useRequest<ImpactCheck>(() => api.impactCheck(dsId, column), [dsId, column, status?.builtAt])
  const check: ImpactCheck | null = checkReq.data ?? (checkReq.error ? { native: [], missing: [], error: errorText(checkReq.error) } : null)

  useEffect(() => { if (data) setStatus(data.index) }, [data])
  const reload = req.retry
  const retryCheck = checkReq.retry

  // While the index builds, follow its progress and show the result once it is done.
  const running = status?.running
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => {
      api.indexStatus().then((s) => {
        setStatus(s)
        if (!s.running) {
          reload()
          retryCheck()
        }
      }).catch(() => {})
    }, 1500)
    return () => clearInterval(t)
  }, [running, reload, retryCheck])

  const buildIndex = (full: boolean) => {
    setError(null)
    api.buildIndex(full).then(setStatus).catch((e) => setError(errorText(e)))
  }

  const root = data?.root
  const datasets = new Set<string>()
  const walk = (n: ImpactNode) => n.children.forEach((c) => { datasets.add(c.dsId); walk(c) })
  if (root) walk(root)
  const cardCount = cards.data?.pages.reduce((n, p) => n + p.cards.length, 0)

  return (
    <>
      {error && <div className="error-box">{error}</div>}
      <div className="etl-section">
        <div className="etl-title">
          使用该字段的卡片 {cardCount != null && <span className="muted small">{cardCount}</span>}
        </div>
        {!cards.data && <RequestStatus compact req={cards.req} label="读取卡片" onRetry={cards.load} />}
        {cards.data && <CardList data={cards.data} />}
      </div>

      <div className="etl-section">
        <div className="etl-title">
          下游字段 {root && <span className="muted small">{data!.fields}</span>}
          {root && data!.fields > 0 && <span className="muted small" style={{ fontWeight: 400 }}>涉及 {datasets.size} 个数据集</span>}
        </div>
        {status && (status.builtAt || status.running) && <IndexBar status={status} onBuild={buildIndex} />}
        {!data && <RequestStatus req={req} label="读取下游字段" onRetry={req.retry} />}
        {status && !status.builtAt && !status.running && (
          <div className="index-empty">
            <div>下游字段要先建立字段索引：逐个解析全部 ETL 的字段血缘（只读，首次需几分钟）。之后每次同步目录会自动增量更新。</div>
            <button className="btn primary" onClick={() => buildIndex(false)}>建立字段索引</button>
          </div>
        )}
        {root && status?.builtAt && root.children.length === 0 && (
          <div className="muted small">
            索引中没有 ETL 以该字段为来源。索引只包含你有权限查看的 ETL，不代表没有其他下游。
          </div>
        )}
        {check && status && !status.running && <NativeCheck check={check} indexed={!!status.builtAt} onOpen={onOpen} />}
        {root && root.children.map((c, i) => <Row key={`${c.dsId}:${c.column}:${c.flowId ?? i}`} n={c} names={data!.names} depth={0} onOpen={onOpen} />)}
        {data?.truncated && <div className="muted small">下游字段过多，只展示前 {data.fields} 个</div>}
      </div>

      {root && root.conds && root.conds.length > 0 && (
        <div className="etl-section">
          <div className="etl-title">作为条件被使用 <span className="muted small">{root.conds.length}</span>
            <span className="muted small" style={{ fontWeight: 400 }}>决定这些 ETL 输出哪些行</span>
          </div>
          {root.conds.map((c, i) => (
            <div key={i} className="cond">
              <span className="kind">{c.kinds.map((k) => COND_KINDS[k] ?? k).join('、')}</span>
              <span className="muted small cond-node" title={c.flowName}>{c.flowName}</span>
              <span className="cond-text clickable-text" onClick={() => onOpen(c.dsId)}>{data!.names[c.dsId] ?? c.dsId}</span>
            </div>
          ))}
        </div>
      )}
    </>
  )
}
