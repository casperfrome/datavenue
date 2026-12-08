import { IconButton } from './Tooltip'
import {
  ArrowDown, ArrowLeft, ArrowUp, ChevronDown, Database, KeyRound, ListPlus, Loader2, Plus, RefreshCw, Save, Search, Table2, Trash2, X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, type Column, type DatasetHit } from '../api'
import {
  FIELD_TYPES, canUseUpstream, forgetDataset, layerPrefix, loadDataset, modelApi, modelOf, refKey, sameRef, sortedCategories,
  upstreamColumns, useModelStore, type DataModel, type FieldSource, type ModelField, type ModelInput, type ModelLineage, type ModelState,
  type UpstreamRef,
} from '../models'
import DatasetPicker, { Modal, ModelPicker } from './DatasetPicker'

interface Props {
  /** Null creates a model. */
  id: string | null
  active?: boolean
  onDirtyChange?: (dirty: boolean) => void
  onClose: () => void
  onSaved: (m: DataModel) => void
  onManage: () => void
}

/** An upstream with its columns: undefined while loading, a string when loading failed. */
interface Group {
  ref: UpstreamRef
  name: string
  table: string
  cols: Column[] | string | undefined
}

const blankField = (): ModelField => ({ name: '', type: 'STRING', comment: '', sources: [], expr: '' })
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The model with its upstreams and field sources replaced by what the lineage knows. */
const withLineage = (x: ModelInput, lin: ModelLineage): ModelInput => ({
  ...x, upstreams: lin.upstreams, fields: x.fields.map((f) => ({ ...f, sources: lin.sources[f.name.toLowerCase()] ?? [] })),
})

function lineageNote(lin: ModelLineage, fields: ModelField[]) {
  if (!lin.upstreams.length) return '该表不是 ETL 产出，未找到上游'
  const n = fields.filter((f) => lin.sources[f.name.toLowerCase()]).length
  return `已从观远血缘带出 ${lin.upstreams.length} 个上游` + (lin.indexed
    ? `，${n} / ${fields.length} 个字段有来源`
    : '。字段血缘索引还没建，建立后才能带出字段来源')
}

function initial(s: ModelState, id: string | null): ModelInput {
  const m = id ? s.models.find((x) => x.id === id) : null
  if (m) return structuredClone(m)
  const domains = sortedCategories(s, 'domain')
  return {
    name: '', table: '', origin: 'new', datasetId: null, domainId: domains.length === 1 ? domains[0].id : '', moduleId: '',
    layerId: '', fields: [], businessKey: [], upstreams: [], description: '',
  }
}

export default function ModelEditor({ id, active = true, onDirtyChange, onClose, onSaved, onManage }: Props) {
  const s = useModelStore()
  const [start] = useState(() => initial(s, id))
  const [d, setD] = useState(start)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [loadingDs, setLoadingDs] = useState(false)
  const [picker, setPicker] = useState<null | 'origin' | 'up-dataset' | 'up-model' | 'import'>(null)
  const [dsCols, setDsCols] = useState<Record<string, Column[] | string>>({})
  const [note, setNote] = useState<string | null>(null)
  const patch = (p: Partial<ModelInput>) => setD((x) => ({ ...x, ...p }))
  const isNew = d.origin === 'new'
  const dirty = JSON.stringify(d) !== JSON.stringify(start)

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])
  useEffect(() => () => { onDirtyChange?.(false) }, [onDirtyChange])

  // Dataset upstreams' columns come from Guandata; a model upstream's are its fields, always current.
  useEffect(() => {
    for (const u of d.upstreams) {
      if (u.kind !== 'dataset' || dsCols[u.id]) continue
      upstreamColumns(s, u).then((c) => setDsCols((x) => ({ ...x, [u.id]: c })))
        .catch((e) => setDsCols((x) => ({ ...x, [u.id]: message(e) })))
    }
  }, [d.upstreams, dsCols, s])

  const groups: Group[] = d.upstreams.map((u) => {
    const m = modelOf(s, u)
    return u.kind === 'model'
      ? { ref: u, name: m?.name ?? '（已删除的模型）', table: m?.table ?? '', cols: m?.fields ?? [] }
      : { ref: u, name: u.name, table: u.name, cols: dsCols[u.id] }
  })
  const tableOf = (r: UpstreamRef) => groups.find((g) => sameRef(g.ref, r))?.table ?? ''

  const savingRef = useRef(false)
  const save = async () => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      onSaved(await modelApi.saveModel(d))
    } catch (e) {
      setError(message(e))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  const saveRef = useRef(save)
  saveRef.current = save
  const activeRef = useRef(active)
  activeRef.current = active
  const pickerRef = useRef(picker)
  pickerRef.current = picker
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!activeRef.current || pickerRef.current) return
      if (document.querySelector('.modal-bg, .lightbox-bg')) return
      if (!((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's')) return
      e.preventDefault()
      saveRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const close = () => {
    if (dirty && !window.confirm('放弃未保存的修改？')) return
    onClose()
  }

  const setOrigin = (origin: ModelInput['origin']) => {
    if (origin === d.origin) return
    if ((d.fields.length || d.upstreams.length) && !window.confirm('切换来源会清空当前的表名、字段和上游，继续？')) return
    patch({ origin, datasetId: null, table: '', fields: [], businessKey: [], upstreams: [] })
    if (origin === 'dataset') setPicker('origin')
  }

  const fieldsFrom = (cols: Column[], old: ModelField[] = []): ModelField[] => {
    const before = new Map(old.map((f) => [f.name, f]))
    return cols.map((c) => {
      const f = before.get(c.name)
      return { name: c.name, type: c.type ?? '', comment: f?.comment || c.comment || '', sources: f?.sources ?? [], expr: f?.expr ?? '' }
    })
  }

  const chooseDataset = async (hit: DatasetHit) => {
    setPicker(null)
    setLoadingDs(true)
    setError(null)
    setNote(null)
    try {
      // Upstreams come along with the dataset; a lineage failure leaves them to be added by hand.
      const [ds, lin] = await Promise.all([loadDataset(hit.id), api.modelLineage(hit.id).catch(() => null)])
      const fields = fieldsFrom(ds.columns)
      setD((x) => {
        const y: ModelInput = {
          ...x, origin: 'dataset', datasetId: ds.id, table: ds.name, name: !x.name || x.name === x.table ? ds.name : x.name,
          description: x.description || ds.description || '', fields, businessKey: [], upstreams: [],
        }
        return lin ? withLineage(y, lin) : y
      })
      setNote(lin ? lineageNote(lin, fields) : '读取观远血缘失败，可手动添加上游')
    } catch (e) {
      setError(message(e))
    } finally {
      setLoadingDs(false)
    }
  }

  // Keep the comments written here; everything else follows Guandata.
  const refresh = async () => {
    if (!d.datasetId) return
    forgetDataset(d.datasetId)
    setLoadingDs(true)
    setError(null)
    try {
      const ds = await loadDataset(d.datasetId)
      setD((x) => {
        const fields = fieldsFrom(ds.columns, x.fields)
        const names = new Set(fields.map((f) => f.name))
        return { ...x, table: ds.name, fields, businessKey: x.businessKey.filter((k) => names.has(k)) }
      })
    } catch (e) {
      setError(message(e))
    } finally {
      setLoadingDs(false)
    }
  }

  const readLineage = async () => {
    if (!d.datasetId) return
    if ((d.upstreams.length || d.fields.some((f) => f.sources.length))
      && !window.confirm('用观远血缘替换当前的上游和字段来源，继续？')) return
    setError(null)
    try {
      const lin = await api.modelLineage(d.datasetId)
      setD((x) => withLineage(x, lin))
      setNote(lineageNote(lin, d.fields))
    } catch (e) {
      setError(message(e))
    }
  }

  const addUpstream = (ref: UpstreamRef) => {
    setPicker(null)
    if (d.upstreams.some((u) => sameRef(u, ref))) return
    if (!canUseUpstream(s, d.id, ref)) {
      setError('该模型依赖当前模型，作为上游会形成环')
      return
    }
    patch({ upstreams: [...d.upstreams, ref] })
  }
  // A dataset that already backs a model joins as that model, so the graph and lineage meet at one node.
  const addDataset = (hit: DatasetHit) => {
    const m = s.models.find((x) => x.datasetId === hit.id)
    if (hit.id === d.datasetId || (m && m.id === d.id)) { setPicker(null); setError('不能把当前模型自己的数据集作为上游'); return }
    addUpstream(m ? { kind: 'model', id: m.id } : { kind: 'dataset', id: hit.id, name: hit.name })
  }
  const removeUpstream = (u: UpstreamRef) => {
    const used = d.fields.filter((f) => f.sources.some((x) => sameRef(x.ref, u))).length
    if (used && !window.confirm(`有 ${used} 个字段的来源引用了它，移除上游会一并清掉这些来源，继续？`)) return
    setD((x) => ({
      ...x, upstreams: x.upstreams.filter((y) => !sameRef(y, u)),
      fields: x.fields.map((f) => ({ ...f, sources: f.sources.filter((z) => !sameRef(z.ref, u)) })),
    }))
  }

  const setField = (i: number, p: Partial<ModelField>) => setD((x) => {
    const old = x.fields[i].name
    let businessKey = x.businessKey
    if (p.name !== undefined && old) {
      if (!p.name.trim()) {
        businessKey = x.businessKey.filter((k) => k !== old)
      } else {
        businessKey = [...new Set(x.businessKey.map((k) => (k === old ? p.name! : k)))]
      }
    }
    return {
      ...x,
      fields: x.fields.map((f, j) => (j === i ? { ...f, ...p } : f)),
      businessKey,
    }
  })
  const removeField = (i: number) => setD((x) => ({
    ...x, fields: x.fields.filter((_, j) => j !== i), businessKey: x.businessKey.filter((k) => k !== x.fields[i].name),
  }))
  const moveField = (i: number, delta: number) => setD((x) => {
    const j = i + delta
    if (j < 0 || j >= x.fields.length) return x
    const fields = [...x.fields]
    ;[fields[i], fields[j]] = [fields[j], fields[i]]
    return { ...x, fields }
  })
  const toggleKey = (name: string) => name && setD((x) => ({
    ...x, businessKey: x.businessKey.includes(name) ? x.businessKey.filter((k) => k !== name) : [...x.businessKey, name],
  }))

  const importFields = (picked: { ref: UpstreamRef; col: Column }[]) => {
    setPicker(null)
    setD((x) => {
      const fields = x.fields.map((f) => ({ ...f, sources: [...f.sources] }))
      for (const { ref, col } of picked) {
        const src = { ref, column: col.name }
        const f = fields.find((y) => y.name.toLowerCase() === col.name.toLowerCase())
        if (!f) fields.push({ name: col.name, type: col.type || 'STRING', comment: col.comment ?? '', sources: [src], expr: '' })
        else if (!f.sources.some((z) => sameRef(z.ref, ref) && z.column === col.name)) f.sources.push(src)
      }
      return { ...x, fields }
    })
  }

  const prefix = layerPrefix(s, d.layerId)
  const sameTable = s.models.find((m) => m.id !== d.id && d.table.trim() && m.table.toLowerCase() === d.table.trim().toLowerCase())
  const domainModules = d.domainId ? sortedCategories(s, 'module', d.domainId) : []
  const dupNames = new Set(d.fields.map((f) => f.name.trim().toLowerCase())
    .filter((n, i, a) => n && a.indexOf(n) !== i))

  return (
    <div className="meditor">
      <div className="tabs mtoolbar">
        <IconButton className="icon-btn" label="返回" onClick={close}><ArrowLeft size={15} /></IconButton>
        <span className="mtoolbar-title">{id ? `编辑模型 · ${start.name}` : '新建模型'}</span>
        <span className="grow" />
        <button className="btn" onClick={close}>取消</button>
        <button className="btn primary" onClick={save} disabled={saving} title="⌘S">
          {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}保存
        </button>
      </div>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="meditor-body">

        <section className="msec">
          <h3>来源</h3>
          <div className="origin">
            <button className={'origin-opt' + (d.origin === 'dataset' ? ' on' : '')} onClick={() => setOrigin('dataset')}>
              <Database size={16} className="icon-ds" />
              <b>读取观远数据集</b>
              <span className="muted small">把一个已有的数据集登记为模型表，字段从观远读取</span>
            </button>
            <button className={'origin-opt' + (isNew ? ' on' : '')} onClick={() => setOrigin('new')}>
              <Table2 size={16} className="icon-ds" />
              <b>新建模型结构</b>
              <span className="muted small">定义表名和字段，以观远数据集或其他模型为上游</span>
            </button>
          </div>
          {d.origin === 'dataset' && (
            <div className="origin-ds">
              {loadingDs ? <Loader2 size={14} className="spin muted" /> : <Database size={14} className="icon-ds" />}
              {d.datasetId ? <code>{d.table}</code> : <span className="muted">尚未选择数据集</span>}
              <button className="btn" onClick={() => setPicker('origin')}>{d.datasetId ? '更换' : '选择数据集'}</button>
              {d.datasetId && <button className="btn" onClick={refresh} disabled={loadingDs}><RefreshCw size={13} />从观远刷新字段</button>}
            </div>
          )}
        </section>

        <section className="msec">
          <h3>基本信息 <button className="link" onClick={onManage}>管理分类</button></h3>
          <div className="form-grid">
            <label>模型名<i>*</i></label>
            <input value={d.name} onChange={(e) => patch({ name: e.target.value })} placeholder="如：商品SPU主数据" />
            <label>表名<i>*</i></label>
            <div>
              <input className="mono" value={d.table} onChange={(e) => patch({ table: e.target.value })} readOnly={!isNew}
                placeholder={isNew ? `${prefix || 'dwd_'}xxx_df` : '选择数据集后自动填入'} spellCheck={false} />
              {sameTable && <div className="hint bad-text">表名已对应模型「{sameTable.name}」，一个表只能对应一个模型</div>}
              {isNew && d.table && !TABLE_NAME.test(d.table.trim()) && <div className="hint warn">表名建议只用字母、数字和下划线</div>}
              {isNew && prefix && d.table && !d.table.toLowerCase().startsWith(prefix) && (
                <div className="hint muted">建议以 <code>{prefix}</code> 开头，与数仓层级一致</div>
              )}
            </div>
            <label>主题域<i>*</i></label>
            <select value={d.domainId} onChange={(e) => {
              const domainId = e.target.value
              const keep = s.categories.some((c) => c.id === d.moduleId && c.parentId === domainId)
              patch({ domainId, moduleId: keep ? d.moduleId : '' })
            }}>
              <option value="">请选择</option>
              {sortedCategories(s, 'domain').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <label>业务模块<i>*</i></label>
            <select value={d.moduleId} onChange={(e) => patch({ moduleId: e.target.value })} disabled={!d.domainId}>
              <option value="">{d.domainId ? '请选择' : '先选主题域'}</option>
              {domainModules.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <label>数仓层级<i>*</i></label>
            <select value={d.layerId} onChange={(e) => patch({ layerId: e.target.value })}>
              <option value="">请选择</option>
              {sortedCategories(s, 'layer').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <label>描述</label>
            <textarea value={d.description} rows={2} onChange={(e) => patch({ description: e.target.value })}
              placeholder="模型的用途、口径、粒度等" />
          </div>
        </section>

        {(isNew || d.datasetId) && (
          <section className="msec">
            <h3>
              上游 <span className="muted">{d.upstreams.length}</span>
              <span className="grow" />
              {!isNew && <button className="btn" onClick={readLineage}><RefreshCw size={13} />从观远血缘读取</button>}
            </h3>
            {note && <div className="hint muted">{note}</div>}
            <div className="chips">
              {groups.map((g) => (
                <span key={refKey(g.ref)} className="chip" title={g.table}>
                  {g.ref.kind === 'model' ? <Table2 size={12} className="icon-ds" /> : <Database size={12} className="icon-ds" />}
                  {g.name}
                  {typeof g.cols === 'string' && <span className="bad-text" title={g.cols}>!</span>}
                  {g.cols === undefined && <Loader2 size={11} className="spin muted" />}
                  <IconButton label="移除上游" className="icon-btn chip-remove" onClick={() => removeUpstream(g.ref)}><X size={12} /></IconButton>
                </span>
              ))}
              <button className="btn" onClick={() => setPicker('up-dataset')}><Plus size={13} />添加观远数据集</button>
              <button className="btn" onClick={() => setPicker('up-model')}><Plus size={13} />添加模型</button>
            </div>
          </section>
        )}

        <section className="msec">
          <h3>
            字段 <span className="muted">{d.fields.length}</span>
            <span className="grow" />
            {isNew && <button className="btn" onClick={() => setPicker('import')} disabled={!groups.length}
              title={groups.length ? '' : '先添加上游'}><ListPlus size={13} />从上游导入字段</button>}
            {isNew && <button className="btn" onClick={() => patch({ fields: [...d.fields, blankField()] })}><Plus size={13} />添加字段</button>}
          </h3>
          <div className="pk-line">
            <KeyRound size={12} className="mfield-pk" />唯一业务主键<span className="muted">（可选）</span>：
            {d.businessKey.length ? <code>{d.businessKey.join(' + ')}</code> : <span className="muted">未设置，在下表「主键」列勾选，可多选组成联合主键</span>}
          </div>
          {d.fields.length === 0 ? (
            <div className="index-empty muted">
              {isNew ? '还没有字段。添加字段，或添加上游后从上游导入。' : '选择数据集后自动读取字段。'}
            </div>
          ) : (
            <div className="ftable-wrap">
              <table className="ftable">
                <thead>
                  <tr>
                    <th className="num">#</th><th>字段名</th><th>类型</th><th>中文名 / 注释</th><th>主键</th>
                    <th>来源字段</th>
                    <th>加工逻辑</th>
                    {isNew && <th />}
                  </tr>
                </thead>
                <tbody>
                  {d.fields.map((f, i) => (
                    <tr key={i}>
                      <td className="num muted">{i + 1}</td>
                      <td>
                        {isNew
                          ? <input className={'cell-input mono' + (dupNames.has(f.name.trim().toLowerCase()) ? ' bad' : '')} value={f.name}
                            onChange={(e) => setField(i, { name: e.target.value })} placeholder="field_name" spellCheck={false} />
                          : <code>{f.name}</code>}
                      </td>
                      <td>
                        {isNew
                          ? <input className="cell-input mono type" list="dv-field-types" value={f.type}
                            onChange={(e) => setField(i, { type: e.target.value })} spellCheck={false} />
                          : <span className="muted">{f.type}</span>}
                      </td>
                      <td><input className="cell-input" value={f.comment} onChange={(e) => setField(i, { comment: e.target.value })} /></td>
                      <td className="center-cell">
                        <input type="checkbox" checked={d.businessKey.includes(f.name)} disabled={!f.name.trim()}
                          onChange={() => toggleKey(f.name)} />
                      </td>
                      <td className="src-cell">
                        <SourceCell value={f.sources} groups={groups} tableOf={tableOf}
                          onChange={(sources) => setField(i, { sources })} />
                      </td>
                      <td><input className="cell-input mono" value={f.expr} onChange={(e) => setField(i, { expr: e.target.value })}
                        placeholder={f.sources.length > 1 ? '如 COALESCE(a, b)' : ''} spellCheck={false} /></td>
                      {isNew && (
                        <td className="row-ops">
                          <IconButton className="icon-btn" label="上移" onClick={() => moveField(i, -1)} disabled={i === 0}><ArrowUp size={12} /></IconButton>
                          <IconButton className="icon-btn" label="下移" onClick={() => moveField(i, 1)} disabled={i === d.fields.length - 1}>
                            <ArrowDown size={12} /></IconButton>
                          <IconButton className="icon-btn" label="删除" onClick={() => removeField(i)}><Trash2 size={12} /></IconButton>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
              <datalist id="dv-field-types">{FIELD_TYPES.map((t) => <option key={t} value={t} />)}</datalist>
            </div>
          )}
        </section>
      </div>

      {picker === 'origin' && <DatasetPicker title="读取观远数据集作为模型表" blockTaken exceptModel={d.id}
        onPick={chooseDataset} onClose={() => setPicker(null)} />}
      {picker === 'up-dataset' && <DatasetPicker title="添加上游数据集" onPick={addDataset} onClose={() => setPicker(null)} />}
      {picker === 'up-model' && (
        <ModelPicker onClose={() => setPicker(null)} onPick={(m) => addUpstream({ kind: 'model', id: m.id })}
          allow={(m) => m.id !== d.id && !d.upstreams.some((u) => modelOf(s, u)?.id === m.id)
            && canUseUpstream(s, d.id, { kind: 'model', id: m.id })} />
      )}
      {picker === 'import' && (
        <ImportFields groups={groups} existing={new Set(d.fields.map((f) => f.name.toLowerCase()))}
          onImport={importFields} onClose={() => setPicker(null)} />
      )}
    </div>
  )
}

/** The upstream columns a field comes from, picked from a dropdown grouped by upstream. */
function SourceCell({ value, groups, tableOf, onChange }: {
  value: FieldSource[]
  groups: Group[]
  tableOf: (r: UpstreamRef) => string
  onChange: (v: FieldSource[]) => void
}) {
  const [at, setAt] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number; width: number } | null>(null)
  const [q, setQ] = useState('')
  const btn = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!at) return
    const outside = (e: Event) => !pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)
    const onDown = (e: Event) => outside(e) && setAt(null)
    const onScroll = (e: Event) => !pop.current?.contains(e.target as Node) && setAt(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setAt(null) } }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [at])

  const open = () => {
    if (at) return setAt(null)
    const r = btn.current!.getBoundingClientRect()
    const width = Math.min(Math.max(r.width, 320), window.innerWidth - 16)
    const spaceBelow = window.innerHeight - r.bottom - 10
    const spaceAbove = r.top - 10
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow
    setQ('')
    setAt({
      left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
      ...(openUp
        ? { bottom: window.innerHeight - r.top + 2, maxHeight: Math.max(120, Math.min(320, spaceAbove)) }
        : { top: r.bottom + 2, maxHeight: Math.max(120, Math.min(320, spaceBelow)) }),
      width,
    })
  }
  const has = (ref: UpstreamRef, c: string) => value.some((v) => sameRef(v.ref, ref) && v.column === c)
  const flip = (ref: UpstreamRef, c: string) =>
    onChange(has(ref, c) ? value.filter((v) => !(sameRef(v.ref, ref) && v.column === c)) : [...value, { ref, column: c }])
  const label = value.map((v) => `${tableOf(v.ref)}.${v.column}`).join('，')
  const needle = q.trim().toLowerCase()

  return (
    <>
      <button ref={btn} className="cell-btn" onClick={open} disabled={!groups.length} title={label || (groups.length ? '选择来源字段' : '先添加上游')}>
        <span className="cell-btn-text mono">{label || <span className="muted">—</span>}</span>
        <ChevronDown size={12} className="muted" />
      </button>
      {at && (
        <div ref={pop} className="popover" style={at}>
          <div className="search mini">
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索上游字段" spellCheck={false} />
          </div>
          <div className="popover-list">
            {groups.map((g) => (
              <div key={refKey(g.ref)}>
                <div className="popover-group">{g.name} <code className="muted">{g.table !== g.name ? g.table : ''}</code></div>
                {g.cols === undefined && <div className="popover-row muted"><Loader2 size={12} className="spin" /></div>}
                {typeof g.cols === 'string' && <div className="popover-row bad-text">{g.cols}</div>}
                {Array.isArray(g.cols) && g.cols
                  .filter((c) => !needle || c.name.toLowerCase().includes(needle) || (c.comment ?? '').toLowerCase().includes(needle))
                  .map((c) => (
                    <label key={c.name} className="popover-row">
                      <input type="checkbox" checked={has(g.ref, c.name)} onChange={() => flip(g.ref, c.name)} />
                      <span className="mono">{c.name}</span>
                      <span className="muted small popover-comment">{c.comment}</span>
                    </label>
                  ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

/** Pick upstream columns to add as fields, each mapped to the column it came from. */
function ImportFields({ groups, existing, onImport, onClose }: {
  groups: Group[]
  existing: Set<string>
  onImport: (picked: { ref: UpstreamRef; col: Column }[]) => void
  onClose: () => void
}) {
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const key = (g: Group, c: Column) => refKey(g.ref) + '|' + c.name
  const flip = (ks: string[], on: boolean) => setSel((x) => {
    const n = new Set(x)
    ks.forEach((k) => (on ? n.add(k) : n.delete(k)))
    return n
  })
  const picked = groups.flatMap((g) => (Array.isArray(g.cols) ? g.cols.filter((c) => sel.has(key(g, c))).map((col) => ({ ref: g.ref, col })) : []))
  const filteredGroups = groups.map((g) => {
    const allCols = Array.isArray(g.cols) ? g.cols : []
    const cols = needle
      ? allCols.filter((c) => c.name.toLowerCase().includes(needle) || (c.comment ?? '').toLowerCase().includes(needle))
      : allCols
    return { g, cols }
  })
  const hasAny = filteredGroups.some(({ g, cols }) => cols.length > 0 || (!needle && (g.cols === undefined || typeof g.cols === 'string')))

  return (
    <Modal title="从上游导入字段" onClose={onClose}>
      <div className="search">
        <Search size={14} className="muted" />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索上游字段名或注释" spellCheck={false} />
        {q && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setQ('')}><X size={14} /></IconButton>}
      </div>
      <div className="picker-list import">
        {!hasAny && <div className="tree-empty">没有匹配的上游字段</div>}
        {filteredGroups.map(({ g, cols }) => {
          if (needle && !cols.length) return null
          const all = cols.length > 0 && cols.every((c) => sel.has(key(g, c)))
          return (
            <div key={refKey(g.ref)} className="import-group">
              <label className="popover-group">
                <input type="checkbox" checked={all} disabled={!cols.length} onChange={() => flip(cols.map((c) => key(g, c)), !all)} />
                {g.name} <span className="muted">{cols.length}</span>
              </label>
              {g.cols === undefined && <div className="popover-row muted"><Loader2 size={12} className="spin" /></div>}
              {typeof g.cols === 'string' && <div className="popover-row bad-text">{g.cols}</div>}
              {cols.map((c) => (
                <label key={c.name} className="popover-row">
                  <input type="checkbox" checked={sel.has(key(g, c))} onChange={(e) => flip([key(g, c)], e.target.checked)} />
                  <span className="mono">{c.name}</span>
                  <span className="muted small">{c.type}</span>
                  <span className="muted small popover-comment">{c.comment}</span>
                  {existing.has(c.name.toLowerCase()) && <span className="tag" title="已有同名字段，导入会把它加为该字段的来源">已有</span>}
                </label>
              ))}
            </div>
          )
        })}
      </div>
      <div className="modal-foot">
        <span className="muted small">已选 {picked.length} 个；同名字段只追加来源</span>
        <span className="grow" />
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={!picked.length} onClick={() => onImport(picked)}>导入</button>
      </div>
    </Modal>
  )
}
