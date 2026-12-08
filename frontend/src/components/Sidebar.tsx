import { Boxes, ChevronDown, ChevronRight, Database, FileCode, Folder, FolderOpen, Loader2, Search, Star, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, errorText, type DatasetHit, type TreeNode } from '../api'
import { useRequest } from '../requests'
import RequestStatus from './RequestStatus'
import ModelList from './ModelList'
import SqlFiles from './SqlFiles'
import FavoriteButton from './FavoriteButton'
import { IconButton } from './Tooltip'
import { clearFavoriteError, refreshFavorites, useFavorites } from '../favorites'

interface Props {
  onOpen: (id: string) => void
  onInsert: (name: string) => void
  activeId: string | null
}

interface TreeProps extends Props {
  expanded: Set<string>
  onToggle: (id: string) => void
}

function DirNode({ node, depth, expanded, onToggle, ...props }: TreeProps & { node: TreeNode; depth: number }) {
  const open = expanded.has(node.id)
  const [requested, setRequested] = useState(false)
  const req = useRequest<TreeNode[]>(node.children === undefined && (open || requested) ? () => api.tree(node.id) : null, [node.id])
  const shown = node.children ?? req.data

  const Chevron = req.loading ? Loader2 : open ? ChevronDown : ChevronRight
  const Icon = open ? FolderOpen : Folder
  return (
    <>
      <div className="tree-row" style={{ paddingLeft: 6 + depth * 14 }} onClick={() => { setRequested(true); onToggle(node.id) }}>
        <Chevron size={14} className={req.loading ? 'spin muted' : 'muted'} />
        <Icon size={14} className="icon-dir" />
        <span className="tree-label">{node.name}</span>
      </div>
      {open && shown?.map((c) => <Node key={c.id} node={c} depth={depth + 1} expanded={expanded} onToggle={onToggle} {...props} />)}
      {open && shown?.length === 0 && <div className="tree-empty" style={{ paddingLeft: 26 + depth * 14 }}>—</div>}
      {open && req.error != null && <RequestStatus compact req={req} label="读取目录" onRetry={req.retry} />}
    </>
  )
}

function DatasetRow({ id, name, sub, depth, unavailable, onOpen, onInsert, activeId }: Props & {
  id: string; name: string; sub?: string; depth: number; unavailable?: boolean
}) {
  return (
    <div className={'tree-row' + (activeId === id ? ' active' : '')} style={{ paddingLeft: 20 + depth * 14 }}
      onClick={() => !unavailable && onOpen(id)} onDoubleClick={() => !unavailable && onInsert(name)} title={sub ? `${sub} / ${name}` : name}>
      <Database size={13} className="icon-ds" />
      <span className="tree-label">{name}</span>
      {unavailable && <span className="tag">暂不可用</span>}
      {sub && <span className="tree-sub">{sub}</span>}
      <FavoriteButton kind="dataset" id={id} row />
    </div>
  )
}

function Node(props: TreeProps & { node: TreeNode; depth: number }) {
  const { node, depth } = props
  return node.type === 'dir'
    ? <DirNode {...props} />
    : <DatasetRow {...props} id={node.id} name={node.name} unavailable={node.unavailable} depth={depth - 1} />
}

function Datasets(props: Props & { reloadKey: number; favoritesOnly: boolean }) {
  const favorites = useFavorites()
  const { favoritesOnly } = props
  const [expanded, setExpanded] = useState<{ all: Set<string>; favorites: Set<string> }>({ all: new Set(), favorites: new Set() })
  const group = favoritesOnly ? 'favorites' : 'all'
  const toggle = (id: string) => setExpanded((s) => {
    const next = new Set(s[group])
    if (!next.delete(id)) next.add(id)
    return { ...s, [group]: next }
  })
  // Expansion belongs to the mode, so it survives search and catalog refreshes.
  const rootReq = useRequest<TreeNode[]>(() => api.tree(undefined, favoritesOnly),
    [props.reloadKey, favoritesOnly, favoritesOnly ? favorites.revision : 0])
  const root = rootReq.data
  const [text, setText] = useState('')
  const [searchSeq, setSearchSeq] = useState(0)
  const [searchResult, setSearchResult] = useState<{ key: string; items: DatasetHit[] | null; error: string | null } | null>(null)
  const [searching, setSearching] = useState(false)
  const trimmed = text.trim()
  const searchKey = JSON.stringify([trimmed, favoritesOnly, favoritesOnly ? favorites.revision : 0, props.reloadKey, searchSeq])
  const currentSearch = trimmed && searchResult?.key === searchKey ? searchResult : null
  const hits = trimmed ? (currentSearch ? currentSearch.items : searchResult?.items ?? null) : null
  const searchError = currentSearch?.error ?? null

  useEffect(() => {
    if (!trimmed) {
      setSearching(false)
      return
    }
    let alive = true
    setSearching(true)
    const t = setTimeout(() => {
      api.search(trimmed, favoritesOnly)
        .then((items) => { if (alive) setSearchResult({ key: searchKey, items, error: null }) })
        .catch((e) => { if (alive) setSearchResult({ key: searchKey, items: null, error: errorText(e) }) })
        .finally(() => { if (alive) setSearching(false) })
    }, 150)
    return () => { alive = false; clearTimeout(t) }
  }, [trimmed, favoritesOnly, searchKey])

  return (
    <>
      <div className="search">
        {searching ? <Loader2 size={14} className="muted spin" /> : <Search size={14} className="muted" />}
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="搜索数据集" spellCheck={false} />
        {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={14} /></IconButton>}
      </div>
      <div className="tree">
        {trimmed ? (
          searchError ? (
            <div className="error-box" role="alert">
              搜索失败：{searchError} <button className="link" onClick={() => setSearchSeq((n) => n + 1)}>重试</button>
            </div>
          ) : hits ? (
            hits.length > 0
              ? hits.map((h) => <DatasetRow key={h.id} {...props} id={h.id} name={h.name} sub={h.dirPath} unavailable={h.unavailable} depth={-1} />)
              : <div className="tree-empty">无匹配结果</div>
          ) : (
            <div className="tree-empty"><Loader2 size={14} className="spin" /></div>
          )
        ) : (
          <>
            {root?.map((n) => <Node key={group + n.id} {...props} node={n} depth={0} expanded={expanded[group]} onToggle={toggle} />)}
            {favoritesOnly && root?.length === 0 && <div className="tree-empty">暂无收藏</div>}
            {!root && <RequestStatus compact req={rootReq} label="读取目录" onRetry={rootReq.retry} />}
          </>
        )}
      </div>
    </>
  )
}

export type Mode = 'datasets' | 'sql' | 'models'

export default function Sidebar({ mode, onMode, sql, models, favoritesOnly, onFavoritesOnly, ...props }: Props & {
  reloadKey: number
  mode: Mode
  onMode: (m: Mode) => void
  favoritesOnly: boolean
  onFavoritesOnly: () => void
  sql: React.ComponentProps<typeof SqlFiles>
  models: React.ComponentProps<typeof ModelList>
}) {
  const favorites = useFavorites()
  // All views stay mounted so switching keeps each tree's expansion and search text.
  return (
    <aside className="sidebar">
      <div className="sidebar-nav">
      <IconButton label={favoritesOnly ? '显示全部' : '只看收藏'} aria-pressed={favoritesOnly}
        className={'icon-btn favorite-filter' + (favoritesOnly ? ' on' : '')} onClick={onFavoritesOnly}>
        <Star size={16} fill={favoritesOnly ? 'currentColor' : 'none'} />
      </IconButton>
      <div className="seg sidebar-modes">
        <button className={mode === 'datasets' ? 'on' : ''} onClick={() => onMode('datasets')}><Database size={13} />数据集</button>
        <button className={mode === 'sql' ? 'on' : ''} onClick={() => onMode('sql')}><FileCode size={13} />SQL</button>
        <button className={mode === 'models' ? 'on' : ''} onClick={() => onMode('models')}><Boxes size={13} />模型</button>
      </div>
      </div>
      {favorites.error && (
        <div className="favorites-error" role="alert">
          <span>收藏更新失败：{favorites.error}</span>
          <button className="link" onClick={() => (favorites.retry ?? refreshFavorites)()}>重试</button>
          <IconButton label="关闭" className="icon-btn" onClick={clearFavoriteError}><X size={12} /></IconButton>
        </div>
      )}
      <div className="sidebar-view" hidden={mode !== 'datasets'}><Datasets {...props} favoritesOnly={favoritesOnly} /></div>
      <div className="sidebar-view" hidden={mode !== 'sql'}><SqlFiles {...sql} favoritesOnly={favoritesOnly} /></div>
      <div className="sidebar-view" hidden={mode !== 'models'}><ModelList {...models} favoritesOnly={favoritesOnly} /></div>
    </aside>
  )
}
