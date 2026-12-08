import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight, Database, KeyRound, Link2, ListTree, Plus, Sigma, Table2, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { ROLE_LABEL, columnUses, linkIndex } from '../../metricLinks'
import { useMetricStore } from '../../metrics'
import { layerClass } from '../../models'
import {
  CARDS, KIND_LABEL, PROP_TYPES, codeError, objectOf, ontology, relationsOf, tableColumns, useOntology,
  type Cardinality, type ObjectKind, type ObjectType, type Relation, type Selection,
} from '../../ontology'
import { IconButton } from '../Tooltip'
import { MetricChip } from './Chips'

interface Props {
  onSelect: (s: Selection | null) => void
  /** Open a grain's master data. */
  onOpenMaster: (id: string) => void
}

/** One object type: what it is, its properties with the columns behind them, its relations and its tables. */
export function ObjectDetail({ object: o, onSelect, onOpenMaster }: Props & { object: ObjectType }) {
  const s = useOntology()
  const index = linkIndex(useMetricStore(), s)
  const metrics = index.byObject.get(o.id) ?? []
  // Tables showing their columns; the first one starts open.
  const [openTables, setOpenTables] = useState<Set<string>>(() => new Set(o.tables.slice(0, 1).map((t) => t.table)))
  const [prop, setProp] = useState({ name: '', code: '', type: 'STRING' })
  const [rel, setRel] = useState({ to: '', name: '' })
  const patch = (p: Partial<ObjectType>) => ontology.updateObject(o.id, p)
  const rels = relationsOf(s, o.id)
  const propError = prop.code ? codeError(prop.code, o.props.map((p) => p.code)) : ''
  const table = o.tables[0]?.table

  const addProp = () => {
    ontology.updateObject(o.id, { props: [...o.props, { ...prop, field: table && `${table}.${prop.code}` }] })
    setProp({ name: '', code: '', type: 'STRING' })
  }
  const addRel = () => {
    const id = ontology.addRelation({ from: o.id, to: rel.to, name: rel.name.trim(), card: 'N:1', desc: '', join: '' })
    setRel({ to: '', name: '' })
    onSelect({ type: 'relation', id })
  }
  const remove = () => {
    const n = s.records[o.id]?.length ?? 0
    if (!window.confirm(`删除对象类型「${o.name}」？它的 ${rels.length} 条关系${n ? `和 ${n} 条主数据` : ''}会一起删除。`)) return
    ontology.removeObject(o.id)
    onSelect(null)
  }

  return (
    <aside className="panel mdetail">
      <div className="panel-head">
        <span className={'onto-dot dom-' + o.domain} />
        <span className="panel-title">{o.name}</span>
        <IconButton label="关闭" onClick={() => onSelect(null)}><X size={14} /></IconButton>
      </div>
      <div className="mdetail-body onto-detail">
        <div className="form-grid onto-form">
          <label>名称</label>
          <input value={o.name} onChange={(e) => patch({ name: e.target.value })} />
          <label>编码</label>
          <input className="mono" value={o.code} readOnly title="编码是对象类型的标识，创建后不能改" />
          <label>业务域</label>
          <select value={o.domain} onChange={(e) => patch({ domain: e.target.value })}>
            {s.domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          <label>类型</label>
          <select value={o.kind} onChange={(e) => patch({ kind: e.target.value as ObjectKind })}>
            {(['entity', 'event'] as const).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
          <label>粒度</label>
          <label className="onto-check">
            <input type="checkbox" checked={o.grain} onChange={(e) => patch({ grain: e.target.checked })} />
            作为主数据的维护粒度
          </label>
          <label>说明</label>
          <textarea rows={3} value={o.desc} onChange={(e) => patch({ desc: e.target.value })} />
        </div>
        {o.grain && (
          <button className="btn onto-wide" onClick={() => onOpenMaster(o.id)}>
            <Table2 size={13} />查看主数据{s.records[o.id] ? `（${s.records[o.id].length} 条）` : ''}
          </button>
        )}

        <div className="etl-section">
          <div className="etl-title"><ListTree size={13} />属性<span className="muted">{o.props.length}</span></div>
          <div className="mdetail-fields">
            {o.props.map((p) => (
              <div className="field onto-prop" key={p.code}>
                <span className="field-name">{p.key && <KeyRound size={11} className="mfield-pk" />}{p.name}</span>
                <span className="field-type">{p.type}</span>
                <IconButton label="删除属性" className="icon-btn onto-row-del" disabled={p.key}
                  onClick={() => ontology.updateObject(o.id, { props: o.props.filter((x) => x.code !== p.code) })}><Trash2 size={12} /></IconButton>
                <span className="field-comment mono">{p.code}{p.field ? ` → ${p.field}` : ' · 未映射字段'}</span>
              </div>
            ))}
          </div>
          <div className="onto-add">
            <input className="cell-input" placeholder="属性名称" value={prop.name} onChange={(e) => setProp({ ...prop, name: e.target.value })} />
            <input className={'cell-input mono' + (propError ? ' bad' : '')} placeholder="编码" value={prop.code} title={propError}
              onChange={(e) => setProp({ ...prop, code: e.target.value.trim() })} />
            <select value={prop.type} onChange={(e) => setProp({ ...prop, type: e.target.value })}>
              {PROP_TYPES.map((t) => <option key={t}>{t}</option>)}
            </select>
            <IconButton label={propError || '添加属性'} disabled={!prop.name.trim() || !prop.code || !!propError} onClick={addProp}><Plus size={14} /></IconButton>
          </div>
        </div>

        <div className="etl-section">
          <div className="etl-title"><Link2 size={13} />关系<span className="muted">{rels.length}</span></div>
          {rels.map((r) => {
            const out = r.from === o.id
            const other = objectOf(s, out ? r.to : r.from)
            const Arrow = out ? ArrowRight : ArrowLeft
            return (
              <div key={r.id} className="etl-row clickable" onClick={() => onSelect({ type: 'relation', id: r.id })}
                title={`${out ? o.name : other?.name} —${r.name}→ ${out ? other?.name : o.name}`}>
                <Arrow size={13} className="muted" />
                <span>{r.name}</span>
                <span className="clickable-text grow" onClick={(e) => { e.stopPropagation(); if (other) onSelect({ type: 'object', id: other.id }) }}>{other?.name}</span>
                <span className="tag">{r.card}</span>
              </div>
            )
          })}
          {!rels.length && <div className="muted small">还没有关系</div>}
          <div className="onto-add">
            <input className="cell-input" placeholder="关系名称，如「属于」" value={rel.name} onChange={(e) => setRel({ ...rel, name: e.target.value })} />
            <select value={rel.to} onChange={(e) => setRel({ ...rel, to: e.target.value })}>
              <option value="">指向…</option>
              {s.objects.filter((x) => x.id !== o.id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
            <IconButton label="添加关系" disabled={!rel.name.trim() || !rel.to} onClick={addRel}><Plus size={14} /></IconButton>
          </div>
        </div>

        <div className="etl-section">
          <div className="etl-title"><Database size={13} />数据层绑定<span className="muted">{o.tables.length}</span></div>
          {o.tables.map((t) => {
            const open = openTables.has(t.table)
            const columns = tableColumns(o, t)
            const Chevron = open ? ChevronDown : ChevronRight
            return (
              <div key={t.table} className="onto-table-block">
                <div className="etl-row clickable" title={`${t.role}，点击${open ? '收起' : '展开'}字段`} onClick={() => setOpenTables((x) => {
                  const n = new Set(x)
                  if (!n.delete(t.table)) n.add(t.table)
                  return n
                })}>
                  <Chevron size={13} className="muted" />
                  <span className={'ltag ' + layerClass(t.layer)}>{t.layer}</span>
                  <span className="etl-row-name">{t.table}</span>
                  <span className="muted">{t.role} · {columns.length} 个字段</span>
                </div>
                {open && (
                  <div className="mdetail-fields">
                    {columns.map((c) => {
                      const uses = columnUses(index, t.table, c.name)
                      const mapped = c.prop && o.props.find((p) => p.code === c.prop)
                      return (
                        <div className="field" key={c.name}>
                          <span className="field-name">{c.pk && <KeyRound size={11} className="mfield-pk" />}{c.name}</span>
                          <span className="field-type">{c.type}</span>
                          <span className="field-comment">{c.comment}{mapped && mapped.name !== c.comment ? ` · 属性「${mapped.name}」` : !c.prop && ' · 表自有字段'}</span>
                          {uses.length > 0 && (
                            <span className="onto-field-metrics">
                              {uses.map((u) => <MetricChip key={u.metric.id + u.role} metric={u.metric} note={ROLE_LABEL[u.role]} />)}
                            </span>
                          )}
                        </div>
                      )
                    })}
                    {!columns.length && <div className="muted small onto-no-fields">这张表还没有字段</div>}
                  </div>
                )}
              </div>
            )
          })}
          {!o.tables.length && <div className="muted small">还没有绑定数仓表</div>}
        </div>

        <div className="etl-section">
          <div className="etl-title"><Sigma size={13} />相关指标<span className="muted">{metrics.length}</span></div>
          {metrics.length
            ? <div className="chips">{metrics.map((m) => <MetricChip key={m.id} metric={m} />)}</div>
            : <div className="muted small">还没有指标的口径或 SQL 用到这个对象</div>}
        </div>

        <button className="btn onto-danger" onClick={remove}><Trash2 size={13} />删除对象类型</button>
      </div>
    </aside>
  )
}

/** One relation: the two ends, how many to how many, and the join that realises it in the warehouse. */
export function RelationDetail({ relation: r, onSelect }: Pick<Props, 'onSelect'> & { relation: Relation }) {
  const s = useOntology()
  const from = objectOf(s, r.from), to = objectOf(s, r.to)
  const patch = (p: Partial<Relation>) => ontology.updateRelation(r.id, p)
  const end = (o: ObjectType | undefined) => o && (
    <button className="onto-end" onClick={() => onSelect({ type: 'object', id: o.id })}>
      <span className={'onto-dot dom-' + o.domain} />{o.name}<code>{o.code}</code>
    </button>
  )
  return (
    <aside className="panel mdetail">
      <div className="panel-head">
        <Link2 size={14} className="muted" />
        <span className="panel-title">关系 · {r.name}</span>
        <IconButton label="关闭" onClick={() => onSelect(null)}><X size={14} /></IconButton>
      </div>
      <div className="mdetail-body onto-detail">
        <div className="onto-ends">
          {end(from)}
          <span className="onto-ends-arrow"><span>{r.name}</span><ArrowRight size={14} /></span>
          {end(to)}
        </div>
        <div className="form-grid onto-form">
          <label>名称</label>
          <input value={r.name} onChange={(e) => patch({ name: e.target.value })} />
          <label>基数</label>
          <select value={r.card} onChange={(e) => patch({ card: e.target.value as Cardinality })}>
            {CARDS.map((c) => <option key={c}>{c}</option>)}
          </select>
          <label>说明</label>
          <textarea rows={3} value={r.desc} onChange={(e) => patch({ desc: e.target.value })} />
          <label>关联键</label>
          <div>
            <textarea className="mono" rows={3} value={r.join} placeholder="dim_a.b_code = dim_b.b_code" spellCheck={false}
              onChange={(e) => patch({ join: e.target.value })} />
            <div className="hint muted">数据层里两张表怎么连；AI 用它推导 SQL 的 JOIN。</div>
          </div>
        </div>
        <button className="btn onto-danger" onClick={() => { ontology.removeRelation(r.id); onSelect(from ? { type: 'object', id: from.id } : null) }}>
          <Trash2 size={13} />删除关系
        </button>
      </div>
    </aside>
  )
}
