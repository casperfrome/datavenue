import { ChevronDown, ChevronRight, FileDown, FilePlus, FileText, Folder, FolderOpen, FolderPlus, Pencil, Search, Trash2, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { api, errorText, type DocFolder, type DocMeta } from '../../api'
import { IconButton } from '../Tooltip'

/** Folders go at most this many levels deep; the backend enforces the same limit. */
export const MAX_DEPTH = 3

/** Level of a folder: 0 for the root, 1 for a folder directly under it. */
export function depthOf(folders: DocFolder[], id: number | null): number {
  let n = 0
  for (let f = folders.find((x) => x.id === id); f && n <= folders.length; f = folders.find((x) => x.id === f!.parentId)) n++
  return n
}

/** Levels a folder spans with the folders under it: 1 when it has none. */
function heightOf(folders: DocFolder[], id: number): number {
  return 1 + Math.max(0, ...folders.filter((f) => f.parentId === id).map((f) => heightOf(folders, f.id)))
}

/** `数仓规范 / 订单`: the folder and the folders above it. */
export function folderPath(folders: DocFolder[], id: number | null): string {
  const names: string[] = []
  for (let f = folders.find((x) => x.id === id); f && names.length <= folders.length; f = folders.find((x) => x.id === f!.parentId)) names.unshift(f.name)
  return names.join(' / ')
}

/** Ids of the folder and every folder nested under it. */
export function subtreeOf(folders: DocFolder[], id: number): number[] {
  return [id, ...folders.filter((f) => f.parentId === id).flatMap((f) => subtreeOf(folders, f.id))]
}

type Drag = { kind: 'doc' | 'folder'; id: number }
const DRAG_TYPE = 'application/x-dv-doc'
const DEPTH_HINT = `文件夹最多 ${MAX_DEPTH} 层`

interface Props {
  docs: DocMeta[] | null
  folders: DocFolder[]
  activeId: number | null
  /** Where a new doc or folder goes; clicking a folder or a doc sets it. */
  folderId: number | null
  onSelectFolder: (id: number | null) => void
  open: Set<number>
  onToggle: (id: number) => void
  onExpand: (id: number | null) => void
  onOpen: (id: number) => void
  onNewDoc: (folderId: number | null) => void
  /** Import a Feishu doc into the folder. */
  onImport: (folderId: number | null) => void
  /** Something changed on the backend: list again. */
  onChanged: () => void
  onDeleteDoc: (doc: DocMeta) => void
  onDeleteFolder: (folder: DocFolder) => void
}

/** The doc tree in the sidebar: folders up to three levels deep, with create, rename, delete and drag to move. */
export default function DocTree(props: Props) {
  const { docs, folders, activeId, folderId, onSelectFolder, open, onToggle, onExpand, onOpen, onNewDoc, onImport, onChanged, onDeleteDoc, onDeleteFolder } = props
  const [text, setText] = useState('')
  const [dropOn, setDropOn] = useState<number | 'root' | null>(null)
  const draggingRef = useRef<Drag | null>(null)

  const attempt = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (e) {
      window.alert(errorText(e))
    }
    onChanged()
  }

  const newFolder = (parent: number | null) => {
    if (depthOf(folders, parent) >= MAX_DEPTH) return window.alert(DEPTH_HINT)
    const name = window.prompt('文件夹名')?.trim()
    if (!name) return
    void attempt(async () => {
      const d = await api.createDocFolder(name, parent)
      onExpand(parent)
      onSelectFolder(d.id)
    })
  }

  const renameDoc = (d: DocMeta) => {
    const title = window.prompt('文档标题', d.title)?.trim()
    if (title && title !== d.title) void attempt(() => api.patchDoc(d.id, { title }))
  }

  const renameFolder = (d: DocFolder) => {
    const name = window.prompt('文件夹名', d.name)?.trim()
    if (name && name !== d.name) void attempt(() => api.patchDocFolder(d.id, { name }))
  }

  /** Why the dragged item cannot go into `target`, or null when it can. */
  const blocked = (d: Drag, target: number | null) => {
    if (d.kind === 'doc') return null
    if (target !== null && subtreeOf(folders, d.id).includes(target)) return '不能移动到自身或其子文件夹'
    if (depthOf(folders, target) + heightOf(folders, d.id) > MAX_DEPTH) return DEPTH_HINT
    return null
  }

  // Drag docs and folders onto a folder (or a doc inside it) to move them; blank space is the root.
  const canDropOn = (d: Drag, target: number | null) => {
    const current = d.kind === 'doc' ? docs?.find((x) => x.id === d.id)?.folderId : folders.find((x) => x.id === d.id)?.parentId
    if (current === target || (d.kind === 'folder' && d.id === target)) return false
    return !blocked(d, target)
  }
  const dropProps = (target: number | null) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
      const d = draggingRef.current
      if (d && !canDropOn(d, target)) {
        e.dataTransfer.dropEffect = 'none'
        setDropOn(null)
        return
      }
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      setDropOn(target ?? 'root')
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setDropOn(null)
      draggingRef.current = null
      const raw = e.dataTransfer.getData(DRAG_TYPE)
      if (!raw) return
      let d: Drag
      try {
        d = JSON.parse(raw) as Drag
      } catch {
        return
      }
      const current = d.kind === 'doc' ? docs?.find((x) => x.id === d.id)?.folderId : folders.find((x) => x.id === d.id)?.parentId
      if (current === target || (d.kind === 'folder' && d.id === target)) return
      const why = blocked(d, target)
      if (why) return window.alert(why)
      void attempt(async () => {
        await (d.kind === 'doc' ? api.patchDoc(d.id, { folderId: target }) : api.patchDocFolder(d.id, { parentId: target }))
        onExpand(target)
      })
    },
  })
  const dragProps = (d: Drag) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      draggingRef.current = d
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(d))
      e.dataTransfer.effectAllowed = 'move'
    },
    onDragEnd: () => {
      draggingRef.current = null
      setDropOn(null)
    },
  })

  const stop = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); fn() }

  const docRow = (d: DocMeta, depth: number, sub?: string, enableDnd = true) => (
    <div key={'d' + d.id} className={'tree-row' + (activeId === d.id ? ' active' : '')} style={{ paddingLeft: 20 + depth * 14 }}
      title={sub ? `${sub} / ${d.title}` : d.title}
      {...(enableDnd ? { ...dragProps({ kind: 'doc', id: d.id }), ...dropProps(d.folderId) } : {})}
      onClick={stop(() => { onSelectFolder(d.folderId); onOpen(d.id) })}>
      <FileText size={13} className={d.source ? 'icon-feishu' : 'icon-ds'} />
      <span className="tree-label">{d.title}</span>
      {d.source && <span className="feishu-tag">飞书</span>}
      {sub && <span className="tree-sub">{sub}</span>}
      <span className="row-actions">
        {!d.source && <IconButton className="icon-btn" label="重命名" onClick={stop(() => renameDoc(d))}><Pencil size={12} /></IconButton>}
        <IconButton className="icon-btn" label="删除" onClick={stop(() => onDeleteDoc(d))}><Trash2 size={12} /></IconButton>
      </span>
    </div>
  )

  const level = (parent: number | null, depth: number): React.ReactNode[] => [
    ...folders.filter((f) => f.parentId === parent).flatMap((f) => {
      const isOpen = open.has(f.id)
      const Chevron = isOpen ? ChevronDown : ChevronRight
      const Icon = isOpen ? FolderOpen : Folder
      const full = depth + 1 >= MAX_DEPTH
      const cls = 'tree-row' + (folderId === f.id ? ' selected' : '') + (dropOn === f.id ? ' drop' : '')
      return [
        <div key={'f' + f.id} className={cls} style={{ paddingLeft: 6 + depth * 14 }} title={f.name}
          {...dragProps({ kind: 'folder', id: f.id })} {...dropProps(f.id)}
          onClick={stop(() => { onToggle(f.id); onSelectFolder(f.id) })}>
          <Chevron size={14} className="muted" />
          <Icon size={14} className="icon-dir" />
          <span className="tree-label">{f.name}</span>
          <span className="row-actions">
            <IconButton className="icon-btn" label="在这里新建文档" onClick={stop(() => onNewDoc(f.id))}><FilePlus size={12} /></IconButton>
            <IconButton className="icon-btn" label={full ? DEPTH_HINT : '新建子文件夹'} disabled={full}
              onClick={stop(() => newFolder(f.id))}><FolderPlus size={12} /></IconButton>
            <IconButton className="icon-btn" label="重命名" onClick={stop(() => renameFolder(f))}><Pencil size={12} /></IconButton>
            <IconButton className="icon-btn" label="删除" onClick={stop(() => onDeleteFolder(f))}><Trash2 size={12} /></IconButton>
          </span>
        </div>,
        ...(isOpen ? level(f.id, depth + 1) : []),
      ]
    }),
    ...(docs ?? []).filter((d) => d.folderId === parent).map((d) => docRow(d, depth - 1)),
  ]

  const q = text.trim().toLowerCase()
  const hits = q ? (docs ?? []).filter((d) => d.title.toLowerCase().includes(q)) : null
  const here = folderPath(folders, folderId) || '根目录'
  const full = depthOf(folders, folderId) >= MAX_DEPTH

  return (
    <aside className="sidebar">
      <div className="search-bar">
        <div className="search">
          <Search size={14} className="muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="搜索文档标题" spellCheck={false} />
          {text && <IconButton label="清空搜索" className="icon-btn search-clear" onClick={() => setText('')}><X size={14} /></IconButton>}
        </div>
        <IconButton className="icon-btn" label={`新建文档（${here}）`} onClick={() => onNewDoc(folderId)}><FilePlus size={14} /></IconButton>
        <IconButton className="icon-btn" label={`导入飞书文档（${here}）`} onClick={() => onImport(folderId)}><FileDown size={14} /></IconButton>
        <IconButton className="icon-btn" label={full ? DEPTH_HINT : `新建文件夹（${here}）`} disabled={full}
          onClick={() => newFolder(folderId)}><FolderPlus size={14} /></IconButton>
      </div>
      <div className={'tree' + (dropOn === 'root' ? ' drop' : '')} onClick={() => onSelectFolder(null)}
        {...(hits ? {} : dropProps(null))}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropOn(null)}>
        {hits ? hits.map((d) => docRow(d, -1, folderPath(folders, d.folderId), false)) : level(null, 0)}
        {hits?.length === 0 && <div className="tree-empty">无匹配结果</div>}
        {!hits && docs && !docs.length && !folders.length && <div className="tree-empty">还没有文档，点右上角新建</div>}
      </div>
      <div className="docs-side-note muted small">文件夹最多 {MAX_DEPTH} 层；拖动文档或文件夹可以移动。</div>
    </aside>
  )
}
