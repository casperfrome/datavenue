import { IconButton } from './Tooltip'
import { ArrowLeft, ChevronDown, ChevronRight, ChevronsLeft, ExternalLink, Loader2, Minus, Plus, TriangleAlert } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api, type Lineage, type LineageColumn, type LineageNode } from '../api'
import { NODE_TYPES } from '../etlStatus'
import { withOwner, type ReqState } from '../requests'
import FieldImpact from './FieldImpact'
import GraphLightbox from './GraphLightbox'
import RequestStatus from './RequestStatus'
import LineageGraph, { type GraphEdge, type GraphNode } from './LineageGraph'

interface Props {
  dsId: string
  dsName: string
  column: string
  /** Whether the dataset has upstream lineage at all (an ETL output or a 取数 SQL); impact applies to every dataset. */
  traceable: boolean
  onBack: () => void
  onOpen: (dsId: string) => void
  onOpenSql: (sql: string, title: string) => void
}

const KINDS: Record<string, string> = {
  direct: '直取', rename: '改名', expr: '计算', agg: '聚合', const: '常量', unresolved: '未解析', unknown: '未支持', source: '源字段',
}
const COND_KINDS: Record<string, string> = {
  where: 'WHERE', having: 'HAVING', qualify: 'QUALIFY', group: '分组', join: '关联', filter: '筛选', dedupe: '去重', pivot: '行转列',
}
// How much a path transforms a value; an edge between two datasets shows the strongest step on it.
const STRENGTH = ['direct', 'rename', 'expr', 'agg']
// "展开全部上游" stops after this many datasets; the rest can still be expanded one by one.
const EXPAND_LIMIT = 40

// One lineage serves every column of a dataset; keep it while the drawer moves between fields and datasets.
const cache = new Map<string, Promise<Lineage>>()
function load(dsId: string) {
  let p = cache.get(dsId)
  if (!p) {
    p = api.lineage(dsId)
    p.catch(() => cache.delete(dsId))
    cache.set(dsId, p)
  }
  return p
}

interface Hop {
  node: LineageNode
  column: string
  m: LineageColumn | undefined
  /** Names of pass-through nodes folded into this hop. */
  via: string[]
  repeat: boolean
  children: Hop[]
  /** Input hops of a traceable dataset: expanded into its own lineage, or loading it. */
  upstream?: { dsId: string; expanded: boolean; loading: boolean; title?: string }
}

interface Source { node: LineageNode; cols: Map<string, LineageColumn>; etl: string }

const findColumn = (n: LineageNode, col: string) =>
  n.columns.find((c) => c === col) ?? n.columns.find((c) => c.toLowerCase() === col.toLowerCase())
const canTraceInput = (n: LineageNode) => !!n.inputDsId && !!(n.upstream?.etl || n.upstream?.sql || n.upstream?.view)
const layerName = (d: Lineage) => d.kind === 'sql' ? '取数 SQL' : d.kind === 'view' ? `视图「${d.etl.name}」` : `ETL「${d.etl.name}」`

/**
 * Walk from a column to its sources, crossing into the lineage of every expanded input dataset. Collects the
 * chain, the outermost source fields, the conditions met on the way, and a dataset-level field graph.
 */
function trace(lineages: Record<string, Lineage>, errors: Record<string, string>, expanded: Set<string>,
  rootDs: string, rootName: string, column: string) {
  const seen = new Set<string>()
  const sources = new Map<string, Source>()
  const conds = new Map<string, { etl: string; node: LineageNode; c: LineageNode['conditions'][number] }>()
  const issues = new Map<string, string>()
  const nodes = new Map<string, GraphNode>()
  const edges = new Map<string, GraphEdge>()
  const pending = new Set<string>()

  const visit = (data: Lineage, n: LineageNode, col: string, m: LineageColumn | undefined) => {
    const where = `${n.name || NODE_TYPES[n.type] || n.type}`
    if (n.status !== 'ok') issues.set(data.etl.name + n.id, `${where}：${
      { failed: 'SQL 解析失败', partial: '部分字段未能追溯', unsupported: '不支持的节点类型，按透传推测' }[n.status as string] ?? n.status
    }${n.error ? `（${n.error}）` : ''}`)
    if (!m) issues.set(data.etl.name + n.id + col, `${where}：找不到字段 ${col}`)
    for (const i of m?.conds ?? n.conditions.map((_, i) => i))
      conds.set(data.etl.name + n.id + ':' + i, { etl: layerName(data), node: n, c: n.conditions[i] })
  }

  const hop = (ds: string, nid: string, col: string, path: string[], out: string, strength: number): Hop | null => {
    const data = lineages[ds]
    let node = data.nodes[nid]
    if (!node) return null
    let m = node.mapping[col]
    let via: string[] = []
    visit(data, node, col, m)
    // Fold single-source pass-throughs (filters, dedupes, the output itself) into the next real step.
    while (m && m.kind === 'direct' && m.refs.length === 1 && data.nodes[m.refs[0][0]]) {
      // The output and a 取数 SQL node are already named by the hop or layer they belong to.
      if (node.type !== 'OUTPUT_DATASET' && node.type !== 'SOURCE_SQL') via = [...via, node.name || NODE_TYPES[node.type] || node.type]
      ;[nid, col] = m.refs[0]
      node = data.nodes[nid]
      m = node.mapping[col]
      visit(data, node, col, m)
    }
    if (m) strength = Math.max(strength, STRENGTH.indexOf(m.kind))
    const k = ds + '\u0000' + nid + '\u0000' + col
    const repeat = seen.has(k)
    seen.add(k)
    const h: Hop = { node, column: col, m, via, repeat, children: [] }
    if (!m) return h

    if (node.type === 'INPUT_DATASET' || node.type === 'SOURCE_TABLE') {
      // An input's field is the same field as the upstream dataset's output column, so the graph shares the node.
      const current = m.column ?? col
      const up = node.inputDsId ?? null
      const fid = up ? `${up}|${current.toLowerCase()}` : `${ds}|${nid}|${col}`
      const canExpand = canTraceInput(node) && !path.includes(up!)
      if (!nodes.has(fid)) nodes.set(fid, { id: fid, label: node.name, column: current, dsId: up ?? undefined,
        kind: node.type === 'SOURCE_TABLE' ? 'table' : 'dataset', expandable: canExpand, expanded: false })
      const e = edges.get(fid + '>' + out)
      edges.set(fid + '>' + out, { from: fid, to: out, via: layerName(data),
        kind: STRENGTH[Math.max(strength, e ? STRENGTH.indexOf(e.kind) : 0)] ?? 'direct' })

      const upData = up ? lineages[up] : undefined
      if (canExpand && expanded.has(up!)) {
        nodes.get(fid)!.expanded = true
        h.upstream = { dsId: up!, expanded: true, loading: !upData && !errors[up!], title: upData && layerName(upData) }
        if (errors[up!]) issues.set('load' + up, `${node.name}：上游血缘加载失败（${errors[up!]}）`)
        const target = upData?.target ? upData.nodes[upData.target] : null
        const name = target && findColumn(target, current)
        if (upData && !name) issues.set('miss' + up + current, `${node.name}：上游输出中找不到字段 ${current}`)
        if (target && name && !repeat) {
          const child = hop(up!, target.id, name, [...path, up!], fid, 0)
          if (child) h.children = [child]
        }
        if (upData && name) return h
      } else if (canExpand) {
        h.upstream = { dsId: up!, expanded: false, loading: false }
        pending.add(up!)
      }
      const s = sources.get(fid.split('|')[0] + nid) ?? { node, cols: new Map(), etl: layerName(data) }
      s.cols.set(col, m)
      sources.set(fid.split('|')[0] + nid, s)
      return h
    }
    if (!repeat) h.children = m.refs.map(([n, c]) => hop(ds, n, c, path, out, strength)).filter((x): x is Hop => x != null)
    return h
  }

  const data = lineages[rootDs]
  const target = data?.target ? data.nodes[data.target] : null
  const name = target && findColumn(target, column)
  const rootId = `${rootDs}|${column.toLowerCase()}`
  nodes.set(rootId, { id: rootId, label: rootName, column, dsId: rootDs, kind: 'target', expandable: false, expanded: true })
  const root = target && name ? hop(rootDs, target.id, name, [rootDs], rootId, 0) : null
  return { root, sources: [...sources.values()], conds: [...conds.values()], issues: [...issues.values()],
    graph: { nodes: [...nodes.values()], edges: [...edges.values()], root: rootId }, pending }
}

interface HopProps {
  h: Hop
  depth: number
  onToggle: (dsId: string) => void
  onOpen: Props['onOpen']
  onOpenSql: Props['onOpenSql']
}

function HopView({ h, depth, onToggle, onOpen, onOpenSql }: HopProps) {
  const [open, setOpen] = useState(depth < 8)
  const { node, m, upstream } = h
  const input = node.type === 'INPUT_DATASET' || node.type === 'SOURCE_TABLE'
  return (
    <div className="hop">
      <div className="hop-head">
        {h.children.length > 0
          ? <IconButton className="icon-btn hop-toggle" label={open ? '收起字段来源' : '展开字段来源'} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</IconButton>
          : <span className="hop-toggle" />}
        <span className={'step-type t-' + node.type}>{NODE_TYPES[node.type] ?? node.type}</span>
        <span className={'hop-node' + (node.inputDsId ? ' clickable' : '')} title={node.name}
          onClick={() => node.inputDsId && onOpen(node.inputDsId)}>{node.name}</span>
        <code className="hop-col">{h.column}</code>
        {m && !input && <span className={'kind k-' + m.kind}>{KINDS[m.kind] ?? m.kind}</span>}
        {m?.partial && <span className="kind k-unresolved">部分</span>}
        {input && m?.column && <span className="muted small" title="数据集中该字段已改名，ETL 仍使用旧名">现名 {m.column}</span>}
        {node.sql && (
          <IconButton className="icon-btn" label="在新标签打开 SQL" onClick={() => onOpenSql(node.sql!, node.name || 'ETL SQL')}>
            <ExternalLink size={12} />
          </IconButton>
        )}
        {upstream && (upstream.loading
          ? <Loader2 size={12} className="spin muted" />
          : <button className="link small up-toggle" onClick={() => onToggle(upstream.dsId)}
            title={upstream.expanded ? '收起上游' : node.upstream?.etl ? '展开该数据集的 ETL'
              : node.upstream?.view ? '展开该视图的 SQL' : '展开该数据集的取数 SQL'}>
            {upstream.expanded ? <Minus size={11} /> : <Plus size={11} />}上游
          </button>)}
      </div>
      {h.via.length > 0 && <div className="hop-via muted small">经过 {h.via.join(' ← ')}</div>}
      {m?.expr && !h.repeat && <pre className="hop-expr">{m.expr}</pre>}
      {h.repeat && <div className="hop-via muted small">同上，已在前面展开</div>}
      {open && h.children.length > 0 && (
        <div className={'hop-children' + (upstream?.title ? ' up' : '')}>
          {upstream?.title && <div className="hop-layer">{upstream.title}</div>}
          {h.children.map((c, i) => <HopView key={i} h={c} depth={depth + 1} onToggle={onToggle} onOpen={onOpen} onOpenSql={onOpenSql} />)}
        </div>
      )}
    </div>
  )
}

export default function FieldLineage({ dsId, dsName, column, traceable, onBack, onOpen, onOpenSql }: Props) {
  const [dir, setDir] = useState<'up' | 'down'>(traceable ? 'up' : 'down')
  const [lineages, setLineages] = useState<Record<string, Lineage>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<'tree' | 'graph'>('tree')
  const [showConds, setShowConds] = useState(true)
  const [rootReq, setRootReq] = useState<ReqState>({ startedAt: null, endedAt: null, error: null })
  const [attempt, setAttempt] = useState(0)
  // The enlarged graph belongs to the field it was opened on; moving to another field closes it.
  const [bigOf, setBigOf] = useState<string | null>(null)
  const big = bigOf === dsId + '|' + column
  const setBig = (on: boolean) => setBigOf(on ? dsId + '|' + column : null)

  const runSeqRef = useRef(0)

  useEffect(() => {
    let live = true
    runSeqRef.current++
    setLineages({})
    setErrors({})
    setExpanded(new Set())
    setBusy(false)
    if (!traceable) return
    const startedAt = Date.now()
    const path = `/api/datasets/${dsId}/lineage`
    setRootReq({ startedAt, endedAt: null, error: null, method: 'GET', path })
    withOwner({ key: 'lineage:' + dsId, retry: () => setAttempt((n) => n + 1) }, () => load(dsId))
      .then((d) => {
        if (!live) return
        setLineages({ [dsId]: d })
        setRootReq({ startedAt, endedAt: Date.now(), error: null, method: 'GET', path })
      }, (e) => {
        if (!live) return
        setErrors({ [dsId]: e.message })
        setRootReq({ startedAt, endedAt: Date.now(), error: e, method: 'GET', path })
      })
    return () => { live = false; runSeqRef.current++ }
  }, [dsId, traceable, attempt])

  const t = useMemo(() => lineages[dsId] && trace(lineages, errors, expanded, dsId, dsName, column),
    [lineages, errors, expanded, dsId, dsName, column])

  const fetchInto = async (ids: string[], into: Record<string, Lineage>, errs: Record<string, string>) => {
    const got = await Promise.allSettled(ids.map(load))
    got.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        into[ids[i]] = r.value
        delete errs[ids[i]]
      } else {
        errs[ids[i]] = r.reason?.message ?? String(r.reason)
      }
    })
  }

  const toggle = async (up: string) => {
    if (busy) return
    if (expanded.has(up)) {
      setExpanded((s) => { const n = new Set(s); n.delete(up); return n })
      return
    }
    const seq = runSeqRef.current
    setExpanded((s) => new Set(s).add(up))
    if (lineages[up]) return
    setErrors((e) => {
      if (!(up in e)) return e
      const next = { ...e }
      delete next[up]
      return next
    })
    const into: Record<string, Lineage> = {}, errs: Record<string, string> = {}
    await fetchInto([up], into, errs)
    if (runSeqRef.current !== seq) return
    if (Object.keys(into).length) setLineages((l) => ({ ...l, ...into }))
    setErrors((e) => {
      const next = { ...e, ...errs }
      for (const okId of Object.keys(into)) delete next[okId]
      return next
    })
  }

  /** Breadth-first: every round expands all datasets the previous round revealed. */
  const expandAll = async () => {
    if (busy) return
    const seq = ++runSeqRef.current
    setBusy(true)
    const all = { ...lineages }, errs = { ...errors }, exp = new Set(expanded)
    try {
      for (let round = 0; round < 12 && exp.size < EXPAND_LIMIT; round++) {
        const todo = [...trace(all, errs, exp, dsId, dsName, column).pending].filter((d) => !exp.has(d))
          .slice(0, EXPAND_LIMIT - exp.size)
        if (todo.length === 0) break
        await fetchInto(todo.filter((d) => !all[d]), all, errs)
        if (runSeqRef.current !== seq) return
        todo.forEach((d) => exp.add(d))
        setLineages({ ...all })
        setErrors({ ...errs })
        setExpanded(new Set(exp))
      }
    } finally {
      if (runSeqRef.current === seq) setBusy(false)
    }
  }

  const data = lineages[dsId]
  const sourceCount = t ? t.sources.reduce((n, s) => n + s.cols.size, 0) : 0
  const expandAllButton = t?.root && (busy
    ? <span className="muted small"><Loader2 size={12} className="spin" /> 展开中…</span>
    : t.pending.size > 0 && (
      <button className="btn" title={`逐层展开所有可追溯的上游数据集（最多 ${EXPAND_LIMIT} 个）`} onClick={expandAll}>
        <ChevronsLeft size={13} />展开全部上游
      </button>
    ))
  return (
    <div className={'etl lineage' + (dir === 'down' ? ' impact' : '')}>
      <div className="lineage-head">
        <IconButton className="icon-btn" label="返回字段列表" onClick={onBack}><ArrowLeft size={14} /></IconButton>
        <code className="lineage-col">{column}</code>
        <div className="seg mini">
          <button className={dir === 'up' ? 'on' : ''} disabled={!traceable} onClick={() => setDir('up')}
            title={traceable ? '这个字段从哪里来' : '该数据集不是 ETL 输出，也没有取数 SQL'}>来源</button>
          <button className={dir === 'down' ? 'on' : ''} onClick={() => setDir('down')} title="改这个字段会影响哪里">影响</button>
        </div>
        <span className="grow" />
        {dir === 'up' && expandAllButton}
        {dir === 'up' && t?.root && (
          <div className="seg mini">
            <button className={mode === 'tree' ? 'on' : ''} onClick={() => setMode('tree')}>链路</button>
            <button className={mode === 'graph' ? 'on' : ''} onClick={() => setMode('graph')}>图</button>
          </div>
        )}
      </div>
      {dir === 'down' ? <FieldImpact dsId={dsId} column={column} onOpen={onOpen} /> : <>
      {!data && <RequestStatus req={rootReq} label="读取字段血缘" onRetry={() => setAttempt((n) => n + 1)} />}
      {data && t && !t.root && (
        <div className="muted small">
          {data.target ? `输出中没有字段 ${column}` : '未能在 ETL 中定位本数据集的输出节点'}
        </div>
      )}
      {data && t?.root && (
        <>
          <div className="etl-section">
            <div className="etl-title">
              最上游来源 <span className="muted small">{sourceCount}</span>
              {expanded.size > 0 && <span className="muted small" style={{ fontWeight: 400 }}>已展开 {expanded.size} 个上游数据集</span>}
            </div>
            {t.sources.length === 0 && <div className="muted small">没有追溯到来源字段（常量或未能解析）</div>}
            {t.sources.map(({ node, cols, etl }) => (
              <div key={node.id + etl} className="src-group">
                <div className={'etl-row' + (node.inputDsId ? ' clickable' : '')} title={node.inputDsId ?? node.name}
                  onClick={() => node.inputDsId && onOpen(node.inputDsId)}>
                  <span className={'step-type t-' + node.type}>{NODE_TYPES[node.type] ?? node.type}</span>
                  <span className="etl-row-name">{node.name}</span>
                  {node.upstream?.displayType && <span className="tag">{node.upstream.displayType}</span>}
                  {canTraceInput(node) && !expanded.has(node.inputDsId!) && (
                    <button className="link small up-toggle" onClick={(e) => { e.stopPropagation(); toggle(node.inputDsId!) }}>
                      <Plus size={11} />上游
                    </button>
                  )}
                </div>
                <div className="step-inputs">
                  {[...cols].map(([c, m]) => (
                    <span key={c} className="tag" title={m.column ? `数据集现名 ${m.column}` : c}><b>{c}</b>{m.column && ` → ${m.column}`}</span>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div className="etl-section">
            <div className="etl-title">{mode === 'tree' ? '加工链路' : '字段关系图'}</div>
            {mode === 'tree'
              ? <HopView h={t.root} depth={0} onToggle={toggle} onOpen={onOpen} onOpenSql={onOpenSql} />
              : <LineageGraph {...t.graph} onToggle={toggle} onOpen={onOpen} onEnlarge={() => setBig(true)} />}
          </div>
          {big && mode === 'graph' && (
            <GraphLightbox onClose={() => setBig(false)} actions={expandAllButton}
              title={<>字段关系图 <span className="muted">{dsName}</span> <code className="lineage-col">{column}</code>
                {expanded.size > 0 && <span className="muted small">已展开 {expanded.size} 个上游数据集</span>}</>}>
              <LineageGraph {...t.graph} onToggle={toggle} zoomable
                onOpen={(id) => { setBig(false); onOpen(id) }} />
            </GraphLightbox>
          )}

          <div className="etl-section">
            <div className="etl-title">
              <button className="link small step-raw" onClick={() => setShowConds(!showConds)}>
                {showConds ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
              影响条件 <span className="muted small">{t.conds.length}</span>
              <span className="muted small" style={{ fontWeight: 400 }}>不提供取值，但决定哪些行参与计算</span>
            </div>
            {showConds && t.conds.length === 0 && <div className="muted small">路径上没有筛选、关联或分组</div>}
            {showConds && t.conds.map(({ etl, node, c }, i) => (
              <div key={i} className="cond">
                <span className="kind">{COND_KINDS[c.kind] ?? c.kind}</span>
                <span className="muted small cond-node" title={`${etl} · ${node.name}`}>
                  {expanded.size > 0 && `${etl} · `}{node.name}
                </span>
                <code className="cond-text">{c.text}</code>
              </div>
            ))}
          </div>

          {t.issues.length > 0 && (
            <div className="etl-section">
              <div className="etl-title"><TriangleAlert size={13} className="warn" />解析不完整</div>
              <ul className="issues">{t.issues.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </div>
          )}
          <div className="muted small">
            按{data.kind === 'sql' ? '取数 SQL' : ` ${layerName(data)}`}当前配置实时解析
            {data.etl.version != null && ` · v${data.etl.version}`}
            {data.etl.utime && ` · 更新于 ${data.etl.utime.slice(0, 16)}`}
          </div>
        </>
      )}
      </>}
    </div>
  )
}
