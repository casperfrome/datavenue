import Editor, { type OnMount } from '@monaco-editor/react'
import { BookOpen, ExternalLink, FileDown, FilePlus, FileText, Loader2, PencilLine, RefreshCw, Save, Trash2 } from 'lucide-react'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, errorText, type Doc, type DocFolder, type DocMeta } from '../../api'
import { renderMarkdown } from '../../markdown'
import RequestMonitor from '../RequestMonitor'
import { Elapsed } from '../RequestStatus'
import TopNav from '../TopNav'
import { IconButton } from '../Tooltip'
import DocTree, { folderPath, subtreeOf } from './DocTree'

const UI_STORE = 'dv.docs.ui.v1'
type Mode = 'read' | 'edit'

/** What the page shows, remembered per browser. The docs themselves live in the backend. */
interface Ui {
  docId: number | null
  folderId: number | null
  mode: Mode
  open: number[]
}

function loadUi(): Ui {
  const fallback: Ui = { docId: null, folderId: null, mode: 'read', open: [] }
  try {
    const u = JSON.parse(localStorage.getItem(UI_STORE) ?? '')
    if (u && typeof u === 'object') return { ...fallback, ...u }
  } catch { /* first visit or blocked storage */ }
  return fallback
}

const shortTime = (iso: string) => iso.replace('T', ' ').slice(0, 16)
const DISCARD = '当前文档有未保存的修改，确定放弃吗？'

function Markdown({ text, hint = '（空文档，点「编辑」开始写）' }: { text: string; hint?: string }) {
  const html = useMemo(() => renderMarkdown(text), [text])
  if (!text.trim()) return <div className="muted">{hint}</div>
  return <article className="md-body" dangerouslySetInnerHTML={{ __html: html }} />
}

/** 文档: Markdown docs in folders, read and edited in place. */
export default function DocsPage({ active }: { active: boolean }) {
  const [docs, setDocs] = useState<DocMeta[] | null>(null)
  const [folders, setFolders] = useState<DocFolder[]>([])
  const [listError, setListError] = useState<string | null>(null)
  const [ui, setUi] = useState(loadUi)
  const set = (patch: Partial<Ui>) => setUi((u) => ({ ...u, ...patch }))
  const [current, setCurrent] = useState<Doc | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [importingStartedAt, setImportingStartedAt] = useState<number | null>(null)
  const importing = importingStartedAt !== null
  const [syncing, setSyncing] = useState(false)
  const [loadSeq, setLoadSeq] = useState(0)

  const reload = useCallback(() => Promise.all([api.docs(), api.docFolders()])
    .then(([d, f]) => { setDocs(d); setFolders(f); setListError(null) })
    .catch((e) => { setDocs((d) => d ?? []); setListError(errorText(e)) }), [])
  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    try { localStorage.setItem(UI_STORE, JSON.stringify(ui)) } catch { /* storage unavailable */ }
  }, [ui])

  // The remembered doc may be gone (deleted here or elsewhere): fall back to the first one and anchor ui.docId.
  const docId = docs?.some((d) => d.id === ui.docId) ? ui.docId : docs?.[0]?.id ?? null
  const docIdRef = useRef<number | null>(docId)
  docIdRef.current = docId
  const meta = docs?.find((d) => d.id === docId) ?? null
  const folderId = ui.folderId !== null && folders.some((f) => f.id === ui.folderId) ? ui.folderId : null

  useEffect(() => {
    if (docs !== null && docId !== null && ui.docId !== docId) {
      setUi((u) => (u.docId === docId ? u : { ...u, docId }))
    }
  }, [docs, docId, ui.docId])

  useEffect(() => {
    if (docId === null) { setCurrent(null); return }
    let alive = true
    setError(null)
    api.doc(docId).then((d) => { if (alive) { setCurrent(d); setDraft(d.content) } })
      .catch((e) => { if (alive) setError(errorText(e)) })
    return () => { alive = false }
  }, [docId, loadSeq])

  // Open the folders above the shown doc once, so it is visible in the tree; the user may fold them again.
  const [revealed, setRevealed] = useState<number | null>(null)
  if (meta && revealed !== meta.id) {
    setRevealed(meta.id)
    const up: number[] = []
    for (let f = folders.find((x) => x.id === meta.folderId); f && up.length <= folders.length; f = folders.find((x) => x.id === f!.parentId)) up.push(f.id)
    if (up.some((id) => !ui.open.includes(id))) setUi((u) => ({ ...u, open: [...new Set([...u.open, ...up])] }))
  }

  const doc = current?.id === docId ? current : null
  const dirty = !!doc && draft !== doc.content
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty

  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => { if (dirtyRef.current) e.preventDefault() }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [])

  const leave = () => !dirtyRef.current || window.confirm(DISCARD)
  const open = (id: number) => {
    if (id === docId) {
      if (!doc && error) setLoadSeq((n) => n + 1)
      return
    }
    if (leave()) set({ docId: id })
  }

  const save = async () => {
    if (!doc || !dirty || saving) return
    const targetId = doc.id
    const content = draft
    setSaving(true)
    setError(null)
    try {
      const d = await api.patchDoc(targetId, { content })
      if (docIdRef.current === targetId) setCurrent(d)
      void reload()
    } catch (e) {
      if (docIdRef.current === targetId) setError('保存失败：' + errorText(e))
    } finally {
      setSaving(false)
    }
  }
  const saveRef = useRef(save)
  saveRef.current = save

  // Capture phase, so Monaco's own handling and the browser's "save page" never see it.
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 's') return
      e.preventDefault()
      e.stopPropagation()
      void saveRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [active])

  // A Feishu doc lands in the given folder and opens; its text stays read-only here.
  const importFeishu = async (folder: number | null) => {
    if (importing || !leave()) return
    const url = window.prompt('粘贴飞书文档链接（/docx/ 或 /wiki/）')?.trim()
    if (!url) return
    setImportingStartedAt(Date.now())
    try {
      const d = await api.importFeishu(url, folder)
      setDocs((ds) => [...(ds ?? []), d])
      const shouldSwitch = !dirtyRef.current || window.confirm('飞书文档已导入完成。当前文档有未保存的修改，是否放弃并打开导入的文档？')
      setUi((u) => ({
        ...u,
        ...(shouldSwitch ? { docId: d.id, mode: 'read' as Mode } : {}),
        folderId: folder,
        open: folder === null || u.open.includes(folder) ? u.open : [...u.open, folder],
      }))
    } catch (e) {
      const same = e instanceof ApiError && e.code === 'DUPLICATE' ? docs?.find((d) => d.sourceUrl === url) : undefined
      if (same && window.confirm(errorText(e) + '\n\n现在打开它吗？') && leave()) set({ docId: same.id })
      else if (!same) window.alert('导入失败：' + errorText(e))
    } finally {
      setImportingStartedAt(null)
      void reload()
    }
  }

  const sync = async () => {
    if (!doc || syncing) return
    const targetId = doc.id
    setSyncing(true)
    setError(null)
    try {
      const d = await api.syncDoc(targetId)
      if (docIdRef.current === targetId) {
        setCurrent(d)
        setDraft(d.content)
      }
      void reload()
    } catch (e) {
      if (docIdRef.current === targetId) setError('同步失败：' + errorText(e))
    } finally {
      setSyncing(false)
    }
  }

  const onEditorMount: OnMount = (editor, monaco) => {
    const { CtrlCmd, Shift, WinCtrl } = monaco.KeyMod
    const { KeyZ, KeyY } = monaco.KeyCode
    const undo = () => editor.trigger('keyboard', 'undo', null)
    const redo = () => editor.trigger('keyboard', 'redo', null)
    editor.addCommand(CtrlCmd | KeyZ, undo)
    editor.addCommand(CtrlCmd | Shift | KeyZ, redo)
    editor.addCommand(CtrlCmd | KeyY, redo)
    editor.addCommand(WinCtrl | KeyY, redo)
  }

  const newDoc = async (folder: number | null) => {
    if (!leave()) return
    const title = window.prompt('文档标题', '未命名文档')?.trim()
    if (!title) return
    try {
      const d = await api.createDoc({ title, content: '', folderId: folder })
      setDocs((ds) => [...(ds ?? []), d])
      setUi((u) => ({ ...u, docId: d.id, folderId: folder, mode: 'edit', open: folder === null || u.open.includes(folder) ? u.open : [...u.open, folder] }))
      void reload()
    } catch (e) {
      window.alert(errorText(e))
    }
  }

  const deleteDoc = async (d: DocMeta) => {
    if (!window.confirm(`删除「${d.title}」？此操作不可恢复。`)) return
    try {
      await api.deleteDoc(d.id)
      if (d.id === docId) setDraft('')
    } catch (e) {
      window.alert(errorText(e))
    }
    void reload()
  }

  const deleteFolder = async (f: DocFolder) => {
    const ids = subtreeOf(folders, f.id)
    const n = (docs ?? []).filter((d) => d.folderId !== null && ids.includes(d.folderId)).length
    if (!window.confirm(`删除文件夹「${f.name}」${n ? `及其中 ${n} 篇文档` : ''}？此操作不可恢复。`)) return
    try {
      await api.deleteDocFolder(f.id)
      if (folderId !== null && ids.includes(folderId)) set({ folderId: f.parentId })
    } catch (e) {
      window.alert(errorText(e))
    }
    void reload()
  }

  const rename = async () => {
    const title = renaming?.trim()
    setRenaming(null)
    if (!meta || !title || title === meta.title) return
    try {
      await api.patchDoc(meta.id, { title })
    } catch (e) {
      window.alert(errorText(e))
    }
    void reload()
  }

  const openSet = useMemo(() => new Set(ui.open), [ui.open])
  const toggle = (id: number) => setUi((u) => ({ ...u, open: u.open.includes(id) ? u.open.filter((x) => x !== id) : [...u.open, id] }))
  const expand = (id: number | null) => {
    if (id !== null) setUi((u) => (u.open.includes(id) ? u : { ...u, open: [...u.open, id] }))
  }

  const preview = useDeferredValue(draft)
  const feishu = meta?.source === 'feishu'
  const mode: Mode = feishu ? 'read' : ui.mode
  const path = meta ? folderPath(folders, meta.folderId) : ''

  let body: React.ReactNode
  if (!docs) body = <div className="center muted"><Loader2 size={16} className="spin" /></div>
  else if (!meta) {
    body = (
      <div className="center docs-empty">
        <FileText size={32} className="muted" />
        <div className="muted">
          {listError ? <>读取文档列表失败：{listError} <button className="link" onClick={() => { void reload() }}>重试</button></> : '还没有文档'}
        </div>
        <div className="docs-empty-actions">
          <button className="btn primary" onClick={() => newDoc(folderId)}><FilePlus size={13} />新建文档</button>
          <button className="btn" onClick={() => importFeishu(folderId)}><FileDown size={13} />导入飞书文档</button>
        </div>
      </div>
    )
  } else {
    body = (
      <>
        <div className="docs-head">
          <div className="docs-title-col">
            <div className="docs-path muted small">{path || '根目录'}</div>
            <div className="docs-title-row">
              {renaming !== null ? (
                <input className="docs-title-input" autoFocus value={renaming} maxLength={200}
                  onChange={(e) => setRenaming(e.target.value)} onBlur={rename}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Enter') e.currentTarget.blur()
                    if (e.key === 'Escape') setRenaming(null)
                  }} />
              ) : feishu ? (
                <h1 className="docs-title static" title={meta.title}>{meta.title}</h1>
              ) : (
                <h1 className="docs-title" title="点击修改标题" onClick={() => setRenaming(meta.title)}>{meta.title}</h1>
              )}
              {feishu && <span className="feishu-tag" title="飞书文档在这里只读，请在飞书修改后重新同步">飞书 · 只读</span>}
              {dirty && <span className="docs-dirty" title="有未保存的修改" />}
            </div>
          </div>
          {feishu ? (
            <>
              <span className="muted small docs-time" title={`内容更新于 ${shortTime(meta.updatedAt)}`}>同步于 {shortTime(meta.syncedAt ?? meta.updatedAt)}</span>
              <a className="btn" href={meta.sourceUrl ?? undefined} target="_blank" rel="noreferrer"><ExternalLink size={13} />在飞书打开</a>
              <button className="btn primary" disabled={syncing} onClick={sync} title="从飞书拉取最新内容">
                <RefreshCw size={13} className={syncing ? 'spin' : undefined} />重新同步
              </button>
            </>
          ) : (
            <>
              <span className="muted small docs-time">更新于 {shortTime(meta.updatedAt)}</span>
              <div className="seg docs-modes">
                <button className={ui.mode === 'read' ? 'on' : ''} onClick={() => set({ mode: 'read' })}><BookOpen size={13} />阅读</button>
                <button className={ui.mode === 'edit' ? 'on' : ''} onClick={() => set({ mode: 'edit' })}><PencilLine size={13} />编辑</button>
              </div>
              <button className="btn primary" disabled={!dirty || saving} onClick={save} title="⌘S">
                {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}保存
              </button>
            </>
          )}
          <IconButton label="删除文档" onClick={() => deleteDoc(meta)}><Trash2 size={14} /></IconButton>
        </div>
        {error && (
          <div role="alert" className="error-box docs-error">
            {error}{' '}
            {!doc && <button className="link" onClick={() => setLoadSeq((n) => n + 1)}>重试</button>}
          </div>
        )}
        {!doc ? <div className="center muted">{error ? null : <Loader2 size={16} className="spin" />}</div>
          : feishu ? (
            <div className="docs-scroll"><Markdown text={draft} hint="（这篇飞书文档没有正文）" /></div>
          ) : (
            <div className="docs-split">
              <div className="docs-editor" hidden={mode === 'read'}>
                <Editor key={doc.id} defaultLanguage="markdown" defaultValue={draft} onMount={onEditorMount} onChange={(v) => setDraft(v ?? '')}
                  options={{ minimap: { enabled: false }, fontSize: 13, lineNumbersMinChars: 3, scrollBeyondLastLine: false,
                    automaticLayout: true, tabSize: 2, wordWrap: 'on', renderLineHighlight: 'line', padding: { top: 10 },
                    quickSuggestions: false, fixedOverflowWidgets: true, editContext: false }} />
              </div>
              <div className={'docs-scroll docs-preview' + (mode === 'read' ? ' full' : '')}>
                <Markdown text={mode === 'read' ? draft : preview}
                  hint={mode === 'read' ? '（空文档，点「编辑」开始写）' : '（在左边写 Markdown，这里实时预览）'} />
              </div>
            </div>
          )}
      </>
    )
  }

  return (
    <div className="app">
      <header className="topbar">
        <TopNav page="docs" />
        <span className="grow" />
        <RequestMonitor />
      </header>
      <div className="main">
        <DocTree docs={docs} folders={folders} activeId={docId} folderId={folderId} onSelectFolder={(id) => set({ folderId: id })}
          open={openSet} onToggle={toggle} onExpand={expand} onOpen={open} onNewDoc={newDoc} onChanged={reload}
          onImport={importFeishu} onDeleteDoc={deleteDoc} onDeleteFolder={deleteFolder} />
        <div className="work docs-work">
          {importing && (
            <div className="docs-importing">
              <Loader2 size={13} className="spin" />
              <span>正在从飞书导入…</span>
              <code className="req-inline-path">POST /api/docs/import-feishu</code>
              <span className="muted num"><Elapsed startedAt={importingStartedAt} endedAt={null} /></span>
            </div>
          )}
          {body}
        </div>
      </div>
    </div>
  )
}
