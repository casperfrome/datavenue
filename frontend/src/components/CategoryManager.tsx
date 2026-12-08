import { IconButton } from './Tooltip'
import { ArrowDown, ArrowUp, Check, Pencil, Plus, Search, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { CATEGORY_LABELS, layerClass, modelApi, sortedCategories, useModelStore, type Category, type CategoryKind } from '../models'
import { Modal } from './DatasetPicker'

/** A row being typed: `id` null adds one. */
interface Draft {
  id: string | null
  name: string
  parentId: string | null
}

export default function CategoryManager({ onClose }: { onClose: () => void }) {
  const s = useModelStore()
  const [kind, setKind] = useState<CategoryKind>('domain')
  const [text, setText] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const run = async (fn: () => Promise<unknown>) => {
    setError(null)
    try {
      await fn()
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return false
    }
  }
  const commit = async () => {
    if (!draft || saving) return
    setSaving(true)
    try {
      if (await run(() => modelApi.saveCategory({ kind, ...draft, id: draft.id ?? undefined }))) setDraft(null)
    } finally {
      setSaving(false)
    }
  }
  const switchKind = (k: CategoryKind) => { setKind(k); setDraft(null); setError(null); setText('') }

  const uses = (id: string) => s.models.filter((m) => [m.domainId, m.moduleId, m.layerId].includes(id)).length
  const children = (id: string) => s.categories.filter((c) => c.parentId === id).length
  const q = text.trim().toLowerCase()
  const match = (c: Category) => !q || c.name.toLowerCase().includes(q)
  const label = CATEGORY_LABELS[kind]

  const input = (
    <input autoFocus className="cell-input" value={draft?.name ?? ''} placeholder={`${label}名称`}
      disabled={saving}
      onChange={(e) => setDraft((d) => d && { ...d, name: e.target.value })}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter') { e.preventDefault(); void commit() }
        if (e.key === 'Escape') { e.stopPropagation(); setDraft(null) }
      }} />
  )
  const editActions = (
    <span className="cat-actions">
      <IconButton className="icon-btn" label="保存" disabled={saving} onClick={() => { void commit() }}><Check size={13} /></IconButton>
      <IconButton className="icon-btn" label="取消" disabled={saving} onClick={() => setDraft(null)}><X size={13} /></IconButton>
    </span>
  )

  const row = (c: Category, i: number, list: Category[], indent = false) => {
    if (draft?.id === c.id) {
      return <div key={c.id} className={'cat-row editing' + (indent ? ' indent' : '')}>{input}{editActions}</div>
    }
    const used = uses(c.id), kids = kind === 'domain' ? children(c.id) : 0
    const blocked = used ? `有 ${used} 个模型使用，不能删除` : kids ? `下面还有 ${kids} 个业务模块，不能删除` : ''
    return (
      <div key={c.id} className={'cat-row' + (indent ? ' indent' : '')} onDoubleClick={() => setDraft({ id: c.id, name: c.name, parentId: c.parentId })}>
        {kind === 'layer' ? <span className={'ltag ' + layerClass(c.name)}>{c.name}</span> : <span className="cat-name" title={c.name}>{c.name}</span>}
        {kind === 'module' && (
          <select value={c.parentId ?? ''} title="所属主题域"
            onChange={(e) => run(() => modelApi.saveCategory({ ...c, parentId: e.target.value }))}>
            {sortedCategories(s, 'domain').map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        )}
        <span className="grow" />
        {kind === 'domain' && <span className="muted small">{kids} 个业务模块</span>}
        <span className="muted small cat-uses">{used} 个模型</span>
        <span className="cat-actions">
          <IconButton className="icon-btn" label="上移" disabled={i === 0} onClick={() => run(() => modelApi.moveCategory(c.id, -1))}><ArrowUp size={12} /></IconButton>
          <IconButton className="icon-btn" label="下移" disabled={i === list.length - 1} onClick={() => run(() => modelApi.moveCategory(c.id, 1))}>
            <ArrowDown size={12} /></IconButton>
          <IconButton className="icon-btn" label="改名" onClick={() => setDraft({ id: c.id, name: c.name, parentId: c.parentId })}><Pencil size={12} /></IconButton>
          <IconButton className="icon-btn" label={blocked || '删除'} disabled={!!blocked}
            onClick={() => window.confirm(`删除${label}「${c.name}」？`) && run(() => modelApi.deleteCategory(c.id))}><Trash2 size={12} /></IconButton>
        </span>
      </div>
    )
  }

  const adding = (parentId: string | null, indent = false) => draft && draft.id === null && draft.parentId === parentId
    ? <div className={'cat-row editing' + (indent ? ' indent' : '')}>{input}{editActions}</div>
    : null

  let body: React.ReactNode
  if (kind === 'module') {
    const domains = sortedCategories(s, 'domain')
    const domainGroups = domains.map((d) => {
      const list = sortedCategories(s, 'module', d.id)
      const shown = list.filter(match)
      if (q && !shown.length) return null
      return (
        <div key={d.id} className="cat-group">
          <div className="cat-group-head">
            <span>{d.name}</span>
            <span className="muted small">{list.length}</span>
            <span className="grow" />
            <button className="link" onClick={() => setDraft({ id: null, name: '', parentId: d.id })}><Plus size={11} />新增业务模块</button>
          </div>
          {shown.map((c) => row(c, list.indexOf(c), list, true))}
          {adding(d.id, true)}
        </div>
      )
    }).filter(Boolean)
    body = domains.length === 0
      ? <div className="tree-empty">先在「主题域」里新增一个主题域</div>
      : domainGroups.length > 0 ? domainGroups : <div className="tree-empty">无匹配结果</div>
  } else {
    const list = sortedCategories(s, kind)
    const shown = list.filter(match)
    body = (
      <>
        {shown.map((c) => row(c, list.indexOf(c), list))}
        {adding(null)}
        {list.length === 0 && !draft && <div className="tree-empty">还没有{label}</div>}
        {list.length > 0 && shown.length === 0 && !draft && <div className="tree-empty">无匹配结果</div>}
      </>
    )
  }

  return (
    <Modal title="分类管理" onClose={onClose}>
      <div className="seg">
        {(Object.keys(CATEGORY_LABELS) as CategoryKind[]).map((k) => (
          <button key={k} className={kind === k ? 'on' : ''} onClick={() => switchKind(k)}>
            {CATEGORY_LABELS[k]} <span className="muted">{s.categories.filter((c) => c.kind === k).length}</span>
          </button>
        ))}
      </div>
      <div className="search-bar">
        <div className="search">
          <Search size={14} className="muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={`搜索${label}`} spellCheck={false} />
          {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={14} /></IconButton>}
        </div>
        {kind !== 'module' && (
          <button className="btn" onClick={() => setDraft({ id: null, name: '', parentId: null })}><Plus size={13} />新增{label}</button>
        )}
      </div>
      {error && <div className="error-box cat-error">{error}</div>}
      <div className="cat-list">{body}</div>
      <div className="modal-foot muted small">双击改名 · 被模型使用的分类不能删除 · 业务模块隶属于主题域</div>
    </Modal>
  )
}
