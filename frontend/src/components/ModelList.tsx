import { IconButton } from './Tooltip'
import { ChevronDown, ChevronRight, Folder, FolderOpen, Pencil, Plus, Search, Table2, Tags, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { categoryName, layerClass, modelApi, sortedCategories, useModelStore, type DataModel } from '../models'
import { isFavorite, useFavorites } from '../favorites'
import FavoriteButton from './FavoriteButton'

interface Props {
  selectedId: string | null
  onSelect: (id: string) => void
  /** Open the editor; null creates a model. */
  onEdit: (id: string | null) => void
  onManage: () => void
  favoritesOnly?: boolean
}

export default function ModelList({ selectedId, onSelect, onEdit, onManage, favoritesOnly = false }: Props) {
  const s = useModelStore()
  const favorites = useFavorites()
  const [text, setText] = useState('')
  const [collapsed, setCollapsed] = useState<{ all: Set<string>; favorites: Set<string> }>({ all: new Set(), favorites: new Set() })
  const groupKey = favoritesOnly ? 'favorites' : 'all'
  const closed = collapsed[groupKey]

  const toggle = (id: string) => setCollapsed((c) => {
    const n = new Set(c[groupKey])
    if (!n.delete(id)) n.add(id)
    return { ...c, [groupKey]: n }
  })

  const remove = async (m: DataModel) => {
    if (!window.confirm(`删除模型「${m.name}」？`)) return
    try {
      await modelApi.deleteModel(m.id)
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e))
    }
  }

  const row = (m: DataModel, depth: number, sub?: string) => {
    const layer = categoryName(s, m.layerId)
    return (
      <div key={m.id} className={'tree-row mrow' + (selectedId === m.id ? ' active' : '')} style={{ paddingLeft: 6 + depth * 14 }}
        onClick={() => onSelect(m.id)} onDoubleClick={() => onEdit(m.id)} title={`${m.name}\n${m.table}`}>
        <Table2 size={13} className="icon-ds" />
        <span className="tree-label">{m.name}</span>
        {layer && <span className={'ltag ' + layerClass(layer)}>{layer}</span>}
        <span className="tree-sub">{sub ?? m.table}</span>
        <FavoriteButton kind="model" id={m.id} row />
        <span className="row-actions">
          <IconButton className="icon-btn" label="编辑" onClick={(e) => { e.stopPropagation(); onEdit(m.id) }}><Pencil size={12} /></IconButton>
          <IconButton className="icon-btn" label="删除" onClick={(e) => { e.stopPropagation(); remove(m) }}><Trash2 size={12} /></IconButton>
        </span>
      </div>
    )
  }

  const group = (id: string, name: string, count: number, depth: number) => {
    const open = !closed.has(id)
    const Chevron = open ? ChevronDown : ChevronRight
    const Icon = open ? FolderOpen : Folder
    return (
      <div className="tree-row" style={{ paddingLeft: 6 + depth * 14 }} onClick={() => toggle(id)}>
        <Chevron size={14} className="muted" />
        <Icon size={14} className="icon-dir" />
        <span className="tree-label">{name}</span>
        <span className="tree-sub">{count}</span>
      </div>
    )
  }

  const q = text.trim().toLowerCase()
  const visibleModels = favoritesOnly ? s.models.filter((m) => isFavorite(favorites, 'model', m.id)) : s.models
  const hits = q ? visibleModels.filter((m) => m.name.toLowerCase().includes(q) || m.table.toLowerCase().includes(q)) : null
  const byName = (a: DataModel, b: DataModel) => a.name.localeCompare(b.name, 'zh')
  const domains = sortedCategories(s, 'domain')

  const tree = domains.map((d) => {
    const modules = sortedCategories(s, 'module', d.id)
    const inDomain = visibleModels.filter((m) => m.domainId === d.id)
    if (favoritesOnly && !inDomain.length) return null
    return (
      <div key={d.id}>
        {group(d.id, d.name, inDomain.length, 0)}
        {!closed.has(d.id) && modules.map((mod) => {
          const models = inDomain.filter((m) => m.moduleId === mod.id).sort(byName)
          if (favoritesOnly && !models.length) return null
          return (
            <div key={mod.id}>
              {group(mod.id, mod.name, models.length, 1)}
              {!closed.has(mod.id) && models.map((m) => row(m, 2))}
            </div>
          )
        })}
      </div>
    )
  })
  // A model shows under its 业务模块 only while that module still belongs to its 主题域.
  const orphans = visibleModels.filter((m) => !s.categories.some((c) => c.id === m.moduleId && c.parentId === m.domainId))
    .sort(byName)

  return (
    <>
      <div className="search-bar">
        <div className="search">
          <Search size={14} className="muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="搜索模型名或表名" spellCheck={false} />
          {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={14} /></IconButton>}
        </div>
        <IconButton className="icon-btn" label="新建模型" onClick={() => onEdit(null)}><Plus size={15} /></IconButton>
        <IconButton className="icon-btn" label="分类管理" onClick={onManage}><Tags size={14} /></IconButton>
      </div>
      <div className="tree">
        {hits
          ? hits.sort(byName).map((m) => row(m, 0, [categoryName(s, m.domainId), categoryName(s, m.moduleId)].filter(Boolean).join(' / ')))
          : tree}
        {!hits && orphans.length > 0 && (
          <div>
            {group('__none', '未分类', orphans.length, 0)}
            {!closed.has('__none') && orphans.map((m) => row(m, 1))}
          </div>
        )}
        {hits?.length === 0 && <div className="tree-empty">无匹配结果</div>}
        {!hits && !s.models.length && s.loading && <div className="tree-empty">加载中…</div>}
        {!hits && !s.models.length && !s.loading && s.error && <div className="tree-empty bad-text">加载失败：{s.error}</div>}
        {!hits && !s.loading && !s.error && favoritesOnly && favorites.loaded && !visibleModels.length && <div className="tree-empty">暂无收藏</div>}
        {!hits && !s.loading && !s.error && !favoritesOnly && !s.models.length && (
          <div className="tree-empty">还没有模型，<button className="link" onClick={() => onEdit(null)}>新建一个</button></div>
        )}
      </div>
    </>
  )
}
