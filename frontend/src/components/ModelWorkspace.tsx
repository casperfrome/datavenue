import { IconButton } from './Tooltip'
import { Boxes, ChevronsDownUp, ChevronsUpDown, Database, Focus, KeyRound, Pencil, Plus, Search, Table2, Tags, Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api, errorText, getGuanOrigin, type Column } from '../api'
import {
  buildGraph, categoryName, directDownstream, downstreamClosure, forgetDataset, layerClass, loadDataset, modelApi, modelOf, refName,
  sortedCategories, upstreamClosure, useModelStore, type DataModel, type GNode, type ModelLineage,
} from '../models'
import ModelEditor from './ModelEditor'
import ModelGraph from './ModelGraph'
import FavoriteButton from './FavoriteButton'

interface Props {
  hidden: boolean
  active?: boolean
  datasetOpen?: boolean
  onEditorDirtyChange?: (dirty: boolean) => void
  selectedId: string | null
  onSelect: (id: string | null) => void
  editing: { id: string | null } | null
  onEdit: (id: string | null) => void
  onCloseEditor: () => void
  onOpenDataset: (dsId: string) => void
  onManage: () => void
}

const openInGuan = (dsId: string) => {
  const origin = getGuanOrigin()
  if (origin) window.open(`${origin}/data-center/data-sets/x/${dsId}/details/data-model`, '_blank', 'noopener')
}

export default function ModelWorkspace({ hidden, active = true, datasetOpen = false, onEditorDirtyChange, selectedId, onSelect, editing, onEdit, onCloseEditor, onOpenDataset, onManage }: Props) {
  const s = useModelStore()
  const [domain, setDomain] = useState('')
  const [module, setModule] = useState('')
  const [layer, setLayer] = useState('')
  const [text, setText] = useState('')
  const [focus, setFocus] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [dsCols, setDsCols] = useState<Record<string, Column[] | string>>({})
  // Lineage of upstream datasets, which opens their own upstreams one level at a time.
  const [ups, setUps] = useState<Record<string, ModelLineage>>({})
  const [upOpen, setUpOpen] = useState<Set<string>>(new Set())

  const selected = s.models.find((m) => m.id === selectedId) ?? null
  useEffect(() => {
    if (!selected && focus) setFocus(false)
  }, [selected, focus])

  const validDomain = domain && s.categories.some((c) => c.id === domain && c.kind === 'domain') ? domain : ''
  const validModule = module && s.categories.some((c) => c.id === module && c.kind === 'module' && (!validDomain || c.parentId === validDomain)) ? module : ''
  const validLayer = layer && s.categories.some((c) => c.id === layer && c.kind === 'layer') ? layer : ''
  const focusOn = focus && selected

  const shown = useMemo(() => {
    const rank = (id: string) => s.categories.find((c) => c.id === id)?.sort ?? 1e9
    let list: DataModel[]
    if (focusOn) {
      const ups = upstreamClosure(s, focusOn.id), downs = downstreamClosure(s, focusOn.id)
      list = s.models.filter((m) => m.id === focusOn.id || ups.has('m:' + m.id) || downs.has(m.id))
    } else {
      const q = text.trim().toLowerCase()
      list = s.models.filter((m) => (!validDomain || m.domainId === validDomain) && (!validModule || m.moduleId === validModule)
        && (!validLayer || m.layerId === validLayer) && (!q || m.name.toLowerCase().includes(q) || m.table.toLowerCase().includes(q)))
    }
    return list.sort((a, b) => rank(a.domainId) - rank(b.domainId) || rank(a.moduleId) - rank(b.moduleId)
      || rank(a.layerId) - rank(b.layerId) || a.name.localeCompare(b.name, 'zh'))
  }, [s, focusOn, validDomain, validModule, validLayer, text])

  const { nodes, edges } = useMemo(() => buildGraph(s, shown, dsCols, ups, (key) => upOpen.has(key)),
    [s, shown, dsCols, ups, upOpen])

  // Each upstream's lineage loads once it is drawn, so its +N shows how many upstreams it has in turn.
  const asked = useRef(new Set<string>())
  useEffect(() => {
    for (const n of nodes) {
      const id = n.dsId
      if (!id || !(n.kind === 'dataset' || n.faded) || asked.current.has(id)) continue
      asked.current.add(id)
      api.modelLineage(id).then((lin) => setUps((x) => ({ ...x, [id]: lin })))
        .catch(() => asked.current.delete(id))
    }
  }, [nodes])

  // Columns of plain datasets load when their node is first expanded.
  useEffect(() => {
    for (const k of expanded) {
      const id = k.startsWith('ds:') ? k.slice(3) : null
      if (!id || id in dsCols) continue
      loadDataset(id).then((d) => setDsCols((c) => ({ ...c, [id]: d.columns })))
        .catch((e) => setDsCols((c) => ({ ...c, [id]: errorText(e) })))
    }
  }, [expanded, dsCols])

  const retryCols = (dsId: string) => {
    forgetDataset(dsId)
    setDsCols((c) => {
      if (!(dsId in c)) return c
      const next = { ...c }
      delete next[dsId]
      return next
    })
  }

  const flip = (key: string) => (x: Set<string>) => {
    const n = new Set(x)
    if (!n.delete(key)) n.add(key)
    return n
  }
  const toggle = (key: string) => setExpanded(flip(key))
  const allOpen = nodes.length > 0 && nodes.every((n) => expanded.has(n.key))

  const pick = (n: GNode, e: React.MouseEvent) => {
    if ((e.metaKey || e.ctrlKey) && n.dsId) openInGuan(n.dsId)
    else if (n.modelId) onSelect(n.modelId === selectedId ? null : n.modelId)
    else if (n.dsId) onOpenDataset(n.dsId)
  }

  if (editing) {
    return (
      <div className="work" hidden={hidden}>
        <ModelEditor key={editing.id ?? 'new'} id={editing.id} active={active && !hidden} onDirtyChange={onEditorDirtyChange}
          onClose={onCloseEditor} onManage={onManage}
          onSaved={(m) => { onSelect(m.id); onCloseEditor() }} />
      </div>
    )
  }

  const modules = sortedCategories(s, 'module', validDomain || undefined)
  return (
    <div className="work" hidden={hidden}>
      <div className="tabs mtoolbar">
        <Boxes size={14} className="muted" />
        <span className="mtoolbar-title">模型管理</span>
        <select value={validDomain} onChange={(e) => { setDomain(e.target.value); setModule('') }} disabled={!!focusOn}>
          <option value="">全部主题域</option>
          {sortedCategories(s, 'domain').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select value={validModule} onChange={(e) => setModule(e.target.value)} disabled={!!focusOn}>
          <option value="">全部业务模块</option>
          {modules.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select value={validLayer} onChange={(e) => setLayer(e.target.value)} disabled={!!focusOn}>
          <option value="">全部层级</option>
          {sortedCategories(s, 'layer').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <div className="search mini">
          <Search size={13} className="muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="模型名 / 表名" spellCheck={false} disabled={!!focusOn} />
          {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={13} /></IconButton>}
        </div>
        <button className={'btn' + (focusOn ? ' on' : '')} disabled={!selected} onClick={() => setFocus(!focus)}
          title={selected ? `只显示「${selected.name}」的上下游` : '先选中一个模型'}>
          <Focus size={13} />只看相关
        </button>
        <button className="btn" disabled={!nodes.length}
          onClick={() => setExpanded(allOpen ? new Set() : new Set(nodes.map((n) => n.key)))}>
          {allOpen ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />}{allOpen ? '收起字段' : '展开字段'}
        </button>
        <span className="grow" />
        <span className="muted small mtoolbar-count">{shown.length} / {s.models.length} 个模型</span>
        <button className="btn" onClick={onManage}><Tags size={13} />分类管理</button>
        <button className="btn primary" onClick={() => onEdit(null)}><Plus size={13} />新建模型</button>
      </div>
      <div className="mwork">
        {nodes.length ? (
          <ModelGraph nodes={nodes} edges={edges} expanded={expanded} onToggle={toggle}
            onToggleUp={(key) => setUpOpen(flip(key))} onRetryCols={retryCols}
            selected={selected ? 'm:' + selected.id : null} onPick={pick} />
        ) : (
          <div className="center muted">
            {s.loading ? '加载中…'
              : s.error && !s.models.length ? <span className="error-box">模型加载失败：{s.error}</span>
              : s.models.length ? '没有符合筛选的模型'
              : <span>还没有模型。<button className="link" onClick={() => onEdit(null)}>新建模型</button>，可读取观远数据集或新建模型结构</span>}
          </div>
        )}
        {selected && !datasetOpen && <ModelDetail model={selected} onClose={() => onSelect(null)} onEdit={() => onEdit(selected.id)}
          onSelect={onSelect} onOpenDataset={onOpenDataset} />}
      </div>
    </div>
  )
}

function ModelDetail({ model: m, onClose, onEdit, onSelect, onOpenDataset }: {
  model: DataModel
  onClose: () => void
  onEdit: () => void
  onSelect: (id: string) => void
  onOpenDataset: (dsId: string) => void
}) {
  const s = useModelStore()
  const layer = categoryName(s, m.layerId)
  const downs = directDownstream(s, m.id)

  const remove = async () => {
    if (!window.confirm(`删除模型「${m.name}」？`)) return
    try {
      await modelApi.deleteModel(m.id)
      onClose()
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <aside className="panel mdetail">
      <div className="panel-head">
        <Table2 size={14} className="icon-ds" />
        <span className={'panel-title' + (m.datasetId ? ' guan-link' : '')}
          title={m.datasetId ? `${m.name}\n⌘+点击在观远中打开` : m.name}
          onClick={(e) => m.datasetId && (e.metaKey || e.ctrlKey) && openInGuan(m.datasetId)}>{m.name}</span>
        <FavoriteButton kind="model" id={m.id} />
        <IconButton className="icon-btn" onClick={onEdit} label="编辑"><Pencil size={13} /></IconButton>
        <IconButton className="icon-btn" onClick={onClose} label="关闭"><X size={15} /></IconButton>
      </div>
      <div className="meta">
        <code className="mdetail-table">{m.table}</code>
        <div className="meta-tags">
          <span className="tag">{categoryName(s, m.domainId) || '未分类'}</span>
          <span className="tag">{categoryName(s, m.moduleId) || '未分类'}</span>
          {layer && <span className={'ltag ' + layerClass(layer)}>{layer}</span>}
          <span className="tag">{m.origin === 'dataset' ? '观远数据集' : '新建模型'}</span>
        </div>
        {m.description && <div className="meta-desc">{m.description}</div>}
      </div>
      <div className="panel-actions">
        <button className="btn" onClick={onEdit}><Pencil size={13} />编辑</button>
        {m.datasetId && <button className="btn" onClick={() => onOpenDataset(m.datasetId!)}><Database size={13} />查看数据集</button>}
        <button className="btn" onClick={remove}><Trash2 size={13} />删除</button>
      </div>
      <div className="mdetail-body">
        <div className="etl-section">
          <div className="etl-title">唯一业务主键</div>
          {m.businessKey.length
            ? <div className="meta-tags">{m.businessKey.map((k) => <span key={k} className="tag mono"><KeyRound size={10} /> {k}</span>)}</div>
            : <span className="muted small">未设置</span>}
        </div>
        <div className="etl-section">
          <div className="etl-title">上游 <span className="muted">{m.upstreams.length}</span></div>
          {m.upstreams.length === 0 && <span className="muted small">无</span>}
          {m.upstreams.map((u) => {
            const um = modelOf(s, u)
            return (
              <div key={u.kind + u.id} className="etl-row clickable"
                onClick={() => (um ? onSelect(um.id) : u.kind === 'dataset' && onOpenDataset(u.id))}>
                {um ? <Table2 size={13} className="icon-ds" /> : <Database size={13} className="icon-ds" />}
                <span className="etl-row-name">{um?.name ?? refName(s, u)}</span>
                <span className="tag">{um ? '模型' : '观远数据集'}</span>
              </div>
            )
          })}
        </div>
        <div className="etl-section">
          <div className="etl-title">下游 <span className="muted">{downs.length}</span></div>
          {downs.length === 0 && <span className="muted small">无</span>}
          {downs.map((d) => (
            <div key={d.id} className="etl-row clickable" onClick={() => onSelect(d.id)}>
              <Table2 size={13} className="icon-ds" />
              <span className="etl-row-name">{d.name}</span>
              <code className="muted small">{d.table}</code>
            </div>
          ))}
        </div>
        <div className="etl-section">
          <div className="etl-title">字段 <span className="muted">{m.fields.length}</span></div>
          <div className="mdetail-fields">
            {m.fields.map((f) => (
              <div key={f.name} className="field">
                <span className="field-name">
                  {m.businessKey.includes(f.name) && <KeyRound size={10} className="mfield-pk" />} {f.name}
                </span>
                <span className="field-type">{f.type}</span>
                <span />
                {f.comment && <span className="field-comment" title={f.comment}>{f.comment}</span>}
                {f.sources.length > 0 && (() => {
                  const srcText = f.sources.map((x) => `${refName(s, x.ref)}.${x.column}`).join('，')
                  return <span className="field-comment" title={srcText}>← {srcText}</span>
                })()}
                {f.expr && <code className="field-expr">{f.expr}</code>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </aside>
  )
}
