import { ChevronRight, Database, Info, Sigma, TriangleAlert } from 'lucide-react'
import { openInOntology } from '../../links'
import { grainsOfColumns } from '../../metricLinks'
import {
  aggLabel, aliasWarning, isAgg, textOf, unwrap, type Alias, type AtomicInfo, type DerivedInfo, type Node, type Qualifier,
} from '../../metricSql'
import { ADDITIVITY, atomicInfo, type Additivity, type Metric, type MetricKind } from '../../metrics'
import { useOntology } from '../../ontology'
import { GrainChip } from '../ontology/Chips'
import { commentOf, hasColumn, useTables, type TableInfo } from './tables'

/** The fields of the metric being edited that the formula shows. */
export interface FormulaDraft {
  kind: MetricKind
  name: string
  code: string
  unit: string
  timeField: string
  additivity: Additivity
}

interface Ctx {
  sql: string
  kind: MetricKind
  /** The metric an id node names: by code in SQL, by `#id` in a business formula. */
  resolve: (name: string) => Metric | undefined
  comment: (col: string) => string | undefined
  onOpen: (id: string) => void
}

/** The first clause of a column comment: `订单交易类型，销售单、退货单…` reads as `订单交易类型`. */
const short = (comment: string | undefined) => comment?.split(/[，,。;；（(:：]/)[0].trim() || undefined

const OPS: Record<string, string> = {
  '*': '×', '-': '−', '+': '+', '%': 'mod', '||': '‖', AND: '且', OR: '或', '=': '=', '==': '=', '<>': '≠', '!=': '≠',
  '>=': '≥', '<=': '≤', '>': '>', '<': '<',
}
const isZero = (n: Node | undefined) => { const u = n && unwrap(n); return u?.k === 'num' && Number(u.v) === 0 }
const hasRatio = (n: Node): boolean => n.k === 'bin' ? n.op === '/' || n.op === 'DIV' || hasRatio(n.l) || hasRatio(n.r)
  : n.k === 'paren' ? hasRatio(n.x) : n.k === 'call' ? n.args.some(hasRatio) : false

function Expr({ n, ctx }: { n: Node; ctx: Ctx }) {
  switch (n.k) {
    case 'paren':
      return <><span className="f-paren">(</span><Expr n={n.x} ctx={ctx} /><span className="f-paren">)</span></>
    case 'bin':
      if (n.op === '/' || n.op === 'DIV') {
        return (
          <span className="f-frac">
            <span className="f-num"><Expr n={unwrap(n.l)} ctx={ctx} /></span>
            <span className="f-den"><Expr n={unwrap(n.r)} ctx={ctx} /></span>
          </span>
        )
      }
      return <><Expr n={n.l} ctx={ctx} /><span className="f-op">{OPS[n.op] ?? n.op}</span><Expr n={n.r} ctx={ctx} /></>
    case 'unary':
      return <><span className="f-op">{n.op === '-' ? '−' : n.op === 'NOT' ? '非' : n.op}</span><Expr n={n.x} ctx={ctx} /></>
    case 'call': {
      if (n.name === 'NULLIF' && n.args.length === 2 && isZero(n.args[1])) {
        return (
          <span className="f-guarded"><Expr n={unwrap(n.args[0])} ctx={ctx} />
            <sup className="f-guard" title="NULLIF(…, 0)：为 0 时结果为空，避免除零">防除零</sup></span>
        )
      }
      if (['COALESCE', 'NVL', 'IFNULL'].includes(n.name) && n.args.length === 2 && isZero(n.args[1])) {
        return (
          <span className="f-guarded"><Expr n={unwrap(n.args[0])} ctx={ctx} />
            <sup className="f-guard" title={`${n.name}(…, 0)：空值按 0 计`}>空→0</sup></span>
        )
      }
      const agg = isAgg(n)
      return (
        <span className="f-call">
          <span className={agg ? 'f-agg' : 'f-fn'} title={agg ? aggLabel(n.name, n.distinct) : undefined}>{n.name}</span>
          <span className="f-paren">(</span>
          {n.distinct && <span className="f-fn">DISTINCT</span>}
          {n.args.map((a, i) => <span key={i} className="f-arg">{i > 0 && <span className="f-op">,</span>}<Expr n={a} ctx={ctx} /></span>)}
          <span className="f-paren">)</span>
        </span>
      )
    }
    case 'id': {
      const name = n.parts.at(-1)!
      if (ctx.kind === 'derived') {
        const m = ctx.resolve(name)
        return m
          ? <button className="f-chip atomic" title={`${m.code || '还没有编码'}：点击查看原子指标`} onClick={() => ctx.onOpen(m.id)}>{m.name}</button>
          : <span className="f-chip unknown" title="不是已定义的原子指标">{name}</span>
      }
      const c = short(ctx.comment(name))
      return <span className="f-col" title={c ? `${name}：${ctx.comment(name)}` : name}>{c ?? name}</span>
    }
    case 'num':
      return <span className="f-lit">{n.v}</span>
    case 'str':
      return <span className="f-lit">'{n.v}'</span>
    case 'kw':
      return <span className="f-fn">{n.v}</span>
    case 'star':
      return <span className="f-fn">*</span>
    case 'cast':
      return <Expr n={n.x} ctx={ctx} />
    default:
      return <code className="f-raw">{textOf(ctx.sql, n)}</code>
  }
}

const OP_TEXT: Record<string, string> = {
  '=': '=', '<>': '≠', '>': '>', '<': '<', '>=': '≥', '<=': '≤', IN: '∈', 'NOT IN': '∉', LIKE: '匹配', 'NOT LIKE': '不匹配',
  RLIKE: '正则匹配', 'IS NULL': '为空', 'IS NOT NULL': '不为空',
}

function Col({ name, comment }: { name: string; comment?: string }) {
  return (
    <span className="part-pill" title={comment ? `${name}：${comment}` : name}>
      <code>{name}</code>{short(comment) && <span>{short(comment)}</span>}
    </span>
  )
}

function FactPill({ name, table }: { name: string; table: TableInfo | null | undefined }) {
  const body = (
    <>
      <Database size={12} className="icon-ds" /><code>{name}</code>
      {table && <span className="muted part-path">{table.dirPath}</span>}
      {table === null && <span className="warn">知识图谱和观远目录里都没有这张表</span>}
    </>
  )
  // A table the ontology knows opens there, down to its columns.
  return table?.objectId
    ? <button className="part-pill link" title="在知识图谱中查看这张表和它的字段" onClick={() => openInOntology({ object: table.objectId!, dataLayer: true })}>{body}</button>
    : <span className="part-pill" title={table ? `${table.dirPath} / ${table.name}` : name}>{body}</span>
}

function AtomicParts({ info, draft, tables }: { info: AtomicInfo; draft: FormulaDraft; tables: Record<string, TableInfo | null | undefined> }) {
  const all = Object.values(tables)
  const measures = [...new Set(info.aggs.flatMap((a) => a.cols))]
  const add = ADDITIVITY[draft.additivity]
  return (
    <dl className="parts">
      <dt>业务事实</dt>
      <dd>{info.facts.length ? info.facts.map((f) => <FactPill key={f} name={f} table={tables[f.toLowerCase()]} />) : <span className="muted">—</span>}</dd>
      <dt>度量</dt>
      <dd>{measures.length ? measures.map((c) => <Col key={c} name={c} comment={commentOf(all, c)} />) : <span className="muted">—</span>}</dd>
      <dt>聚合函数</dt>
      <dd>{info.aggs.length ? info.aggs.map((a, i) => (
        <span key={i} className="part-pill"><code>{a.distinct ? `${a.fn}(DISTINCT)` : a.fn}</code><span>{aggLabel(a.fn, a.distinct)}</span></span>
      )) : <span className="muted">—</span>}</dd>
      <dt>口径过滤</dt>
      <dd>{info.filters.length
        ? info.filters.map((f, i) => <span key={i} className="part-pill" title={f.text}><code>{f.text}</code></span>)
        : <span className="muted">无</span>}</dd>
      <dt>时间字段</dt>
      <dd>{draft.timeField ? <Col name={draft.timeField} comment={commentOf(all, draft.timeField)} />
        : <span className="muted">未设置，统计周期不作用于这个指标</span>}</dd>
      <dt>可加性</dt>
      <dd><span className="part-pill"><span>{add.label}</span></span><span className="part-note">{add.hint}</span></dd>
    </dl>
  )
}

function qualifierText(q: Qualifier, comment: (c: string) => string | undefined) {
  if (!q.col || !q.op) return <code>{q.text}</code>
  const values = q.op.endsWith('IN') ? `{${q.values!.join('、')}}` : q.values!.join('')
  return <><span>{short(comment(q.col)) ?? q.col}</span><span className="f-op">{OP_TEXT[q.op] ?? q.op}</span><span>{values}</span></>
}

function DerivedParts({ info, refs, tables, ctx }: {
  info: DerivedInfo
  refs: Metric[]
  tables: Record<string, TableInfo | null | undefined>
  ctx: Ctx
}) {
  const factsOf = (m: Metric) => atomicInfo(m).facts.map((f) => tables[f.toLowerCase()])
  /** The referenced metrics whose fact table has the column; null while any table is still loading. */
  const reach = (col: string) => {
    const known = refs.map((m) => factsOf(m).map((t) => hasColumn(t, col)))
    if (known.some((xs) => xs.some((x) => x === undefined))) return null
    return refs.filter((_, i) => known[i].some(Boolean))
  }
  const grains = grainsOfColumns(useOntology(), info.grain)
  return (
    <dl className="parts">
      <dt>原子指标</dt>
      <dd>{refs.length ? refs.map((m) => (
        <span key={m.id} className="part-ref">
          <button className="f-chip atomic small" title={m.code} onClick={() => ctx.onOpen(m.id)}>{m.name}</button>
          {m.additivity !== 'additive' && <span className="tag">{ADDITIVITY[m.additivity].label}</span>}
        </span>
      )) : <span className="muted">—</span>}</dd>
      <dt>统计周期</dt>
      <dd>
        {info.periods.length
          ? info.periods.map((p, i) => <span key={i} className="part-pill period" title={p.text}>{p.label ?? <code>{p.text}</code>}</span>)
          : <span className="muted">未限定（全部历史数据）</span>}
        {info.periods.length > 0 && refs.map((m) => (
          <span key={m.id} className="part-note">
            {m.name}：{!m.timeField ? '没有时间字段，不受统计周期影响'
              : m.additivity === 'semi' ? `半可加，取统计周期最后一天（${m.timeField}）的快照`
              : `按 ${m.timeField} 落在统计周期内汇总`}
          </span>
        ))}
      </dd>
      <dt>业务限定</dt>
      <dd>
        {info.qualifiers.length ? info.qualifiers.map((q, i) => {
          const col = q.col ?? q.cols[0]
          const hit = col && refs.length ? reach(col) : null
          return (
            <span key={i} className="part-qual">
              <span className="part-pill" title={q.text}>{qualifierText(q, ctx.comment)}</span>
              {hit && hit.length === 0 && <span className="part-note warn">引用的原子指标表里都没有 {col}</span>}
              {hit && hit.length > 0 && hit.length < refs.length && (
                <span className="part-note">仅作用于 {hit.map((m) => m.name).join('、')}（其余表没有 {col}）</span>
              )}
            </span>
          )
        }) : <span className="muted">无</span>}
      </dd>
      <dt>统计粒度</dt>
      <dd>
        {grains.map((g) => <GrainChip key={g.id} object={g} />)}
        {info.grain.length ? info.grain.map((g) => <Col key={g} name={g} comment={ctx.comment(g)} />) : <span className="muted">不分组（汇总成一个值）</span>}
      </dd>
    </dl>
  )
}

function lineCol(sql: string, pos: number) {
  const before = sql.slice(0, pos).split('\n')
  return `第 ${before.length} 行第 ${before.at(-1)!.length + 1} 列`
}

/** The metric's formula and parts, read from its SQL as the user types. */
export default function FormulaView({ draft, info, metrics, onOpen, onFixAlias, onJump }: {
  draft: FormulaDraft
  info: AtomicInfo | DerivedInfo
  metrics: Metric[]
  onOpen: (id: string) => void
  onFixAlias: (alias: Alias) => void
  onJump: (pos: number) => void
}) {
  const derived = draft.kind === 'derived'
  const byCode = new Map(metrics.filter((m) => m.kind === 'atomic' && m.code).map((m) => [m.code.toLowerCase(), m]))
  const refs = derived ? (info as DerivedInfo).refs.map((c) => byCode.get(c.toLowerCase())!).filter(Boolean) : []
  const tableNames = derived ? refs.flatMap((m) => atomicInfo(m).facts) : (info as AtomicInfo).facts
  const tables = useTables(tableNames)
  const ctx: Ctx = {
    sql: info.sql, kind: draft.kind, resolve: (n) => byCode.get(n.toLowerCase()), onOpen,
    comment: (c) => commentOf(Object.values(tables), c),
  }
  const empty = info.error && !info.sql.trim()
  const ratio = !!info.expr && hasRatio(info.expr)
  const fixable = info.alias && draft.code && aliasWarning(info.alias.name, draft.code)

  return (
    <div className="formula-card">
      <div className="pane-head"><Sigma size={13} />SQL 解析<span className="muted small">从 SQL 里读出的公式</span></div>
      {empty ? (
        <div className="formula-empty muted">写好 SQL 后，这里会显示公式和各组成部分</div>
      ) : info.error ? (
        <div className="formula-error">
          <TriangleAlert size={13} />
          <span>SQL 无法解析：{info.error.message}（{lineCol(info.sql, info.error.pos)}）</span>
          <button className="link" onClick={() => onJump(info.error!.pos)}>定位</button>
        </div>
      ) : (
        <>
          <div className="formula-main">
            {info.expr ? (
              <>
                <span className="f-lhs">{draft.name || draft.code || '未命名指标'}</span>
                <span className="f-eq">=</span>
                <span className="f-expr"><Expr n={info.expr} ctx={ctx} /></span>
                {draft.unit === '%' && <span className="f-op">× 100%</span>}
              </>
            ) : <span className="muted">还没有可以展示的公式</span>}
          </div>
          <details className="parts-more">
            <summary>
              <ChevronRight size={13} className="parts-chevron" />组成部分
              <span className="muted">{derived ? '原子指标、统计周期、业务限定、统计粒度' : '业务事实、度量、聚合函数、口径过滤'}</span>
            </summary>
            {derived
              ? <DerivedParts info={info as DerivedInfo} refs={refs} tables={tables} ctx={ctx} />
              : <AtomicParts info={info as AtomicInfo} draft={draft} tables={tables} />}
            {derived && info.expr && (
              <div className="formula-note">
                <Info size={12} />
                <span>
                  计算顺序：先按统计周期、业务限定、统计粒度分别汇总各原子指标，再代入公式。
                  {ratio && '比率用汇总后的分子 ÷ 分母，不能把明细行的比率求和或求平均。'}
                </span>
              </div>
            )}
          </details>
        </>
      )}
      {!info.error && info.warnings.length > 0 && (
        <ul className="formula-warn">
          {info.warnings.map((w) => (
            <li key={w}>
              {w}
              {w === fixable && <button className="link" onClick={() => onFixAlias(info.alias!)}>改为 AS {draft.code}</button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
