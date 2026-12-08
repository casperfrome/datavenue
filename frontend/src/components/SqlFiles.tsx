import { IconButton } from './Tooltip'
import { ChevronDown, ChevronRight, FileCode, FilePlus, Folder, FolderOpen, FolderPlus, Loader2, Pencil, Search, Trash2, Workflow, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api, errorText, type SavedQuery, type SqlFolder } from '../api'
import { isFavorite, useFavorites } from '../favorites'
import FavoriteButton from './FavoriteButton'

interface Props {
  reloadKey: number
  activeId: number | null
  folderId: number | null
  onSelectFolder: (id: number | null) => void
  onFolderPath?: (path: string) => void
  onOpen: (file: SavedQuery) => void
  onRenamed: (file: SavedQuery) => void
  onDeleted: (fileIds: number[]) => void
  favoritesOnly?: boolean
}

type Drag = { kind: 'file' | 'folder'; id: number }
const DRAG_TYPE = 'application/x-dv-sql'
const ETL_DIR = '数据仓库ETL / 1、原数据仓库ETL'
const STATUS_LABELS: Record<string, string> = { ok: '完成', partial: '需核对', parse_error: '自检失败', failed: '失败', edited: '手改过已跳过' }

export default function SqlFiles(props: Props) {
  const { reloadKey, activeId, folderId, onSelectFolder, onFolderPath, onOpen, onRenamed, onDeleted, favoritesOnly = false } = props
  const favorites = useFavorites()
  const [files, setFiles] = useState<SavedQuery[] | null>(null)
  const [folders, setFolders] = useState<SqlFolder[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [expansion, setExpansion] = useState<{ all: Set<number>; favorites: Set<number> }>({ all: new Set(), favorites: new Set() })
  const group = favoritesOnly ? 'favorites' : 'all'
  const open = expansion[group]
  const setOpen = (fn: (s: Set<number>) => Set<number>) => setExpansion((s) => ({ ...s, [group]: fn(s[group]) }))
  const [text, setText] = useState('')
  const [dropOn, setDropOn] = useState<number | 'root' | null>(null)
  const [gen, setGen] = useState<{ done: number; total: number } | null>(null)

  const reload = useCallback(() => Promise.all([api.saved(), api.folders()])
    .then(([f, d]) => { setFiles(f); setFolders(d); setLoadError(null) })
    .catch((e) => setLoadError(errorText(e))), [])
  useEffect(() => { reload() }, [reload, reloadKey])

  const expand = (id: number | null) => id != null && setOpen((s) => new Set(s).add(id))
  const toggle = (id: number) => setOpen((s) => {
    const n = new Set(s)
    if (!n.delete(id)) n.add(id)
    return n
  })

  const folderPath = useCallback((id: number | null): string => {
    const names: string[] = []
    for (let f = folders.find((x) => x.id === id); f && names.length <= folders.length; f = folders.find((x) => x.id === f!.parentId)) {
      names.unshift(f.name)
    }
    return names.join(' / ')
  }, [folders])

  const selectedFolderPath = folderPath(folderId)
  useEffect(() => {
    onFolderPath?.(selectedFolderPath)
  }, [onFolderPath, selectedFolderPath])

  const newFile = async () => {
    const dest = selectedFolderPath || '根目录'
    const name = window.prompt(`新建 SQL 文件（保存到「${dest}」）`)?.trim()
    if (!name) return
    try {
      const f = await api.createSaved({ name, sql: '', bindings: {}, folderId })
      expand(folderId)
      await reload()
      onOpen(f)
    } catch (err) {
      window.alert(`新建 SQL 失败：${errorText(err)}`)
    }
  }

  const newFolder = async () => {
    const dest = selectedFolderPath || '根目录'
    const name = window.prompt(`新建文件夹（在「${dest}」下）`)?.trim()
    if (!name) return
    try {
      const d = await api.createFolder(name, folderId)
      expand(folderId)
      await reload()
      onSelectFolder(d.id)
    } catch (err) {
      window.alert(`新建文件夹失败：${errorText(err)}`)
    }
  }

  // Converts the ETLs under a Guandata directory into SQL files under 观远ETL, polling until the job ends.
  const generate = async () => {
    const dir = window.prompt('观远 ETL 目录（含子目录，留空转换全部），生成到「观远ETL」文件夹', ETL_DIR)?.trim()
    if (dir === undefined) return
    setGen({ done: 0, total: 0 })
    try {
      let s = await api.startEtlSql(dir)
      while (s.running) {
        setGen({ done: s.done, total: s.total })
        await new Promise((r) => setTimeout(r, 1500))
        s = await api.etlSql()
      }
      await reload()
      const counts = Object.entries(s.counts).map(([k, n]) => `${STATUS_LABELS[k] ?? k} ${n}`).join('，')
      const scope = dir || '全部目录'
      window.alert(s.error ? `生成失败：${s.error}` : `${scope}：共 ${s.total} 个 ETL。${counts || '没有找到 ETL'}\n需核对的地方写在每个文件开头的注释里。`)
    } catch (err) {
      window.alert(`生成 SQL 失败：${errorText(err)}`)
    } finally {
      setGen(null)
    }
  }

  const renameFile = async (f: SavedQuery) => {
    const name = window.prompt('名称', f.name)?.trim()
    if (!name || name === f.name) return
    try {
      onRenamed(await api.patchSaved(f.id, { name }))
      reload()
    } catch (err) {
      window.alert(`重命名失败：${errorText(err)}`)
    }
  }

  const renameFolder = async (d: SqlFolder) => {
    const name = window.prompt('名称', d.name)?.trim()
    if (!name || name === d.name) return
    try {
      await api.patchFolder(d.id, { name })
      reload()
    } catch (err) {
      window.alert(`重命名失败：${errorText(err)}`)
    }
  }

  const deleteFile = async (f: SavedQuery) => {
    if (!window.confirm(`删除「${f.name}」？`)) return
    try {
      await api.deleteSaved(f.id)
      onDeleted([f.id])
      reload()
    } catch (err) {
      window.alert(`删除失败：${errorText(err)}`)
    }
  }

  const deleteFolder = async (d: SqlFolder) => {
    if (!window.confirm(`删除文件夹「${d.name}」及其中所有 SQL？`)) return
    try {
      const { deletedFiles } = await api.deleteFolder(d.id)
      onDeleted(deletedFiles)
      onSelectFolder(d.parentId)
      reload()
    } catch (err) {
      window.alert(`删除失败：${errorText(err)}`)
    }
  }

  // Drag files and folders onto a folder (or a file inside it) to move them; blank space is the root.
  const dropProps = (target: number | null) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
      e.preventDefault()
      e.stopPropagation()
      setDropOn(target ?? 'root')
    },
    onDrop: async (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setDropOn(null)
      const raw = e.dataTransfer.getData(DRAG_TYPE)
      if (!raw) return
      let d: Drag
      try {
        d = JSON.parse(raw) as Drag
      } catch {
        return
      }
      try {
        if (d.kind === 'file') await api.patchSaved(d.id, { folderId: target })
        else if (d.id !== target) await api.patchFolder(d.id, { parentId: target })
      } catch (err) {
        window.alert(errorText(err))
      }
      expand(target)
      reload()
    },
  })
  const dragProps = (d: Drag) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(d))
      e.dataTransfer.effectAllowed = 'move'
    },
    onDragEnd: () => setDropOn(null),
  })

  const actions = (onRename: () => void, onDelete: () => void) => (
    <span className="row-actions">
      <IconButton className="icon-btn" label="重命名" onClick={(e) => { e.stopPropagation(); onRename() }}><Pencil size={12} /></IconButton>
      <IconButton className="icon-btn" label="删除" onClick={(e) => { e.stopPropagation(); onDelete() }}><Trash2 size={12} /></IconButton>
    </span>
  )

  const fileRow = (f: SavedQuery, depth: number, sub?: string) => (
    <div key={'f' + f.id} className={'tree-row' + (activeId === f.id ? ' active' : '')} style={{ paddingLeft: 20 + depth * 14 }}
      title={sub ? `${sub} / ${f.name}` : f.name} {...dragProps({ kind: 'file', id: f.id })} {...dropProps(f.folderId)}
      onClick={(e) => { e.stopPropagation(); onSelectFolder(f.folderId); onOpen(f) }}>
      <FileCode size={13} className="icon-ds" />
      <span className="tree-label">{f.name}</span>
      {sub && <span className="tree-sub">{sub}</span>}
      <FavoriteButton kind="sql" id={f.id} row />
      {actions(() => renameFile(f), () => deleteFile(f))}
    </div>
  )

  const visibleFiles = favoritesOnly ? (files ?? []).filter((f) => isFavorite(favorites, 'sql', f.id)) : files ?? []
  const ancestorIds = new Set<number>()
  if (favoritesOnly) for (const file of visibleFiles) {
    let id = file.folderId
    while (id !== null && !ancestorIds.has(id)) {
      ancestorIds.add(id)
      id = folders.find((f) => f.id === id)?.parentId ?? null
    }
  }
  const visibleFolders = favoritesOnly ? folders.filter((f) => ancestorIds.has(f.id)) : folders

  const level = (parent: number | null, depth: number): React.ReactNode[] => [
    ...visibleFolders.filter((d) => d.parentId === parent).map((d) => {
      const isOpen = open.has(d.id)
      const Chevron = isOpen ? ChevronDown : ChevronRight
      const Icon = isOpen ? FolderOpen : Folder
      const cls = 'tree-row' + (folderId === d.id ? ' selected' : '') + (dropOn === d.id ? ' drop' : '')
      return [
        <div key={'d' + d.id} className={cls} style={{ paddingLeft: 6 + depth * 14 }}
          {...dragProps({ kind: 'folder', id: d.id })} {...dropProps(d.id)}
          onClick={(e) => { e.stopPropagation(); toggle(d.id); onSelectFolder(d.id) }}>
          <Chevron size={14} className="muted" />
          <Icon size={14} className="icon-dir" />
          <span className="tree-label">{d.name}</span>
          {actions(() => renameFolder(d), () => deleteFolder(d))}
        </div>,
        ...(isOpen ? level(d.id, depth + 1) : []),
      ]
    }).flat(),
    ...visibleFiles.filter((f) => f.folderId === parent).map((f) => fileRow(f, depth - 1)),
  ]

  const q = text.trim().toLowerCase()
  const hits = q ? visibleFiles.filter((f) => f.name.toLowerCase().includes(q)) : null
  const empty = files && !folders.length && !files.length

  return (
    <>
      <div className="search-bar">
        <div className="search">
          <Search size={14} className="muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="搜索 SQL 文件" spellCheck={false} />
          {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={14} /></IconButton>}
        </div>
        <IconButton className="icon-btn" label={`新建 SQL（${selectedFolderPath || '根目录'}）`} onClick={newFile}><FilePlus size={14} /></IconButton>
        <IconButton className="icon-btn" label={`新建文件夹（${selectedFolderPath || '根目录'}）`} onClick={newFolder}><FolderPlus size={14} /></IconButton>
        <IconButton className={'icon-btn etl-gen-btn' + (gen ? ' running' : '')} label={gen ? `正在从观远 ETL 生成 ${gen.done}/${gen.total}` : '从观远 ETL 生成 SQL'}
          onClick={generate} disabled={!!gen}>
          {gen ? <><Loader2 size={12} className="spin" /><span>{gen.done}/{gen.total}</span></> : <Workflow size={14} />}
        </IconButton>
      </div>
      {folderId !== null && selectedFolderPath && (
        <div className="sql-folder-bar">
          <span>当前目录：</span>
          <span className="sql-folder-name" title={selectedFolderPath}>{selectedFolderPath}</span>
          <button type="button" className="link" onClick={() => onSelectFolder(null)}>回根目录</button>
        </div>
      )}
      {loadError && (
        <div className="error-box" role="alert">
          读取 SQL 列表失败：{loadError} <button type="button" className="link" onClick={reload}>重试</button>
        </div>
      )}
      <div className={'tree' + (dropOn === 'root' ? ' drop' : '')} onClick={() => onSelectFolder(null)}
        {...dropProps(null)} onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropOn(null)}>
        {hits ? hits.map((f) => fileRow(f, -1, folderPath(f.folderId))) : level(null, 0)}
        {hits?.length === 0 && <div className="tree-empty">无匹配结果</div>}
        {!hits && !loadError && favoritesOnly && favorites.loaded && !visibleFiles.length && <div className="tree-empty">暂无收藏</div>}
        {!hits && !loadError && !favoritesOnly && empty && <div className="tree-empty">⌘S 保存当前查询，或点右上角新建</div>}
      </div>
    </>
  )
}
