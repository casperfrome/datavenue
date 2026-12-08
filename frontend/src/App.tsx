import { IconButton, IconHint } from './components/Tooltip'
import Editor, { type OnMount } from '@monaco-editor/react'
import { Cloud, Cpu, Gauge, Keyboard, Loader2, Play, Plus, RefreshCw, Save, Square, TriangleAlert, WandSparkles, X } from 'lucide-react'
import type * as Monaco from 'monaco-editor'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, api, errorText, httpText, ident, selectSql, uniqueProbeSql, type AuthStatus, type DatasetDetail, type DatasetHit, type QueryEngineOption, type SavedQuery } from './api'
import BottomPanel, { type BottomTab, type RunState } from './components/BottomPanel'
import DatasetPanel from './components/DatasetPanel'
import CategoryManager from './components/CategoryManager'
import ModelWorkspace from './components/ModelWorkspace'
import RequestMonitor from './components/RequestMonitor'
import { Elapsed } from './components/RequestStatus'
import TabContextMenu from './components/TabContextMenu'
import Sidebar, { type Mode } from './components/Sidebar'
import FavoriteButton from './components/FavoriteButton'
import TopNav from './components/TopNav'
import { forgetFavorites, refreshFavorites } from './favorites'
import { loadNames, registerCompletion, setBindingsProvider } from './completion'
import { installStarExpand } from './starExpand'
import { detachOwner, withOwner, type ReqState } from './requests'
import { useSqlTarget } from './links'
import ModalBackdrop from './components/ModalBackdrop'
import ModalDialog from './components/ModalDialog'
import { navigateToPath, performanceUrl } from './route'

interface Tab {
  id: string
  title: string
  sql: string
  bindings: Record<string, string>
  savedId?: number
  savedSql?: string
}

interface Pick {
  tabId: string
  sql?: string
  name: string
  candidates: DatasetHit[]
  action: 'run' | 'open'
}

const STORE = 'dv.tabs.v1'
const MODE_STORE = 'dv.sidebar.v1'
const FAVORITES_STORE = 'dv.favorites-only.v1'
/** A transient hint at a position in the editor. */
function editorMessage(ed: Monaco.editor.ICodeEditor, text: string, pos: Monaco.Position) {
  (ed.getContribution('editor.contrib.messageController') as unknown as
    { showMessage: (text: string, pos: Monaco.Position) => void } | null)?.showMessage(text, pos)
}

const SHORTCUTS = ['⌘Enter 执行', '⌘S 保存', '⇧⌥F 格式化 SQL', 'Tab（光标在 * 后）展开字段','⌘Z / ⌘⇧Z 撤销 / 重做', '⌘/ 注释', '⌘D 选中下一个相同词',
  '⌥↑↓ 移动行', '⇧⌥↓ 复制行', '⌘⇧K 删除行', '⌘F / ⌥⌘F 查找 / 替换'].join('\n')
const EMPTY_RUN: RunState = { result: null, error: null, running: false, loadingMore: false, moreError: null,
  startedAt: null, endedAt: null, filters: {} }
/** The table name under a position: a whole backtick-quoted name, else a run of identifier characters. */
function nameAt(line: string, column: number): string | null {
  const i = column - 1
  for (const m of line.matchAll(/`((?:[^`]|``)+)`/g)) {
    if (m.index <= i && i < m.index + m[0].length) return m[1].replace(/``/g, '`')
  }
  for (const m of line.matchAll(/[\w.一-鿿]+/g)) {
    if (m.index <= i && i <= m.index + m[0].length) return m[0]
  }
  return null
}

const newTab = (n: number, sql = ''): Tab => ({ id: crypto.randomUUID(), title: `查询 ${n}`, sql, bindings: {} })

function loadTabs(): { tabs: Tab[]; active: string } {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? '')
    if (s.tabs?.length) return s
  } catch { /* first run or blocked storage */ }
  const t = newTab(1)
  return { tabs: [t], active: t.id }
}

function loadMode(): Mode {
  try {
    const m = localStorage.getItem(MODE_STORE)
    return m === 'sql' || m === 'models' ? m : 'datasets'
  } catch {
    return 'datasets'
  }
}

/** `shown` is false while another page is on screen; the app stays mounted so tabs and results survive. */
export default function App({ shown = true }: { shown?: boolean }) {
  const shownRef = useRef(shown)
  shownRef.current = shown
  const [auth, setAuth] = useState<AuthStatus | null>(null)
  const [catalog, setCatalog] = useState<{ count: number; syncedAt: string | null } | null>(null)
  const [syncReq, setSyncReq] = useState<ReqState | null>(null)
  const syncing = !!syncReq && syncReq.endedAt === null
  const [reloadKey, setReloadKey] = useState(0)
  const [{ tabs, active }, setTabState] = useState(loadTabs)
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const dismissTabMenu = useCallback(() => setTabMenu(null), [])
  const [runs, setRuns] = useState<Record<string, RunState>>({})
  const [bottomTab, setBottomTab] = useState<BottomTab>('result')
  const [panelHist, setPanelHist] = useState<{ ids: string[]; i: number }>({ ids: [], i: -1 })
  const [pick, setPick] = useState<Pick | null>(null)
  const [editorHeight, setEditorHeight] = useState(() => Math.round(window.innerHeight * 0.42))
  const [savedKey, setSavedKey] = useState(0)
  const [exportsKey, setExportsKey] = useState(0)
  const [sqlFolder, setSqlFolder] = useState<number | null>(null)
  const [sqlFolderPath, setSqlFolderPath] = useState('')
  const [mode, setMode] = useState(loadMode)
  const [favoritesOnly, setFavoritesOnly] = useState(() => {
    try { return localStorage.getItem(FAVORITES_STORE) === 'true' } catch { return false }
  })
  const [modelId, setModelId] = useState<string | null>(null)
  /** The model being edited; `id: null` while creating one. */
  const [modelEdit, setModelEdit] = useState<{ id: string | null } | null>(null)
  const modelDirtyRef = useRef(false)
  const [managing, setManaging] = useState(false)
  const modeRef = useRef(mode)
  modeRef.current = mode
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<typeof Monaco | null>(null)
  const tabScrollRef = useRef<HTMLDivElement>(null)
  const stopDragRef = useRef<(() => void) | null>(null)
  const runRef = useRef<() => void>(() => {})
  const saveRef = useRef<() => void>(() => {})
  const formatRef = useRef<() => void>(() => {})
  const formatGeneration = useRef(0)
  const [formatting, setFormatting] = useState(false)
  const [formatError, setFormatError] = useState<string | null>(null)
  const [forceGuan, setForceGuan] = useState(false)
  const forceGuanRef = useRef(forceGuan)
  forceGuanRef.current = forceGuan
  useEffect(() => { formatGeneration.current++; setFormatting(false); setFormatError(null) }, [active, mode])
  const openNameRef = useRef<(pos: Monaco.Position) => void>(() => {})

  const tab = tabs.find((t) => t.id === active) ?? tabs[0]
  const run = runs[tab.id] ?? EMPTY_RUN
  const bindingsRef = useRef(tab.bindings)
  bindingsRef.current = tab.bindings
  // Retries started later from the request monitor must see the current tabs and results, not their own render's.
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const runsRef = useRef(runs)
  runsRef.current = runs
  const aborts = useRef<Record<string, AbortController>>({})
  const moreAborts = useRef<Record<string, AbortController>>({})
  const panelId = panelHist.ids[panelHist.i] ?? null

  // Browser-style history for the dataset drawer: opening a new table drops any forward entries.
  const openPanel = useCallback((id: string) => setPanelHist(({ ids, i }) =>
    ids[i] === id ? { ids, i } : { ids: [...ids.slice(0, i + 1), id], i: i + 1 }), [])
  const stepPanel = (d: number) => setPanelHist(({ ids, i }) => ({ ids, i: Math.min(ids.length - 1, Math.max(0, i + d)) }))

  useEffect(() => {
    try { localStorage.setItem(STORE, JSON.stringify({ tabs, active })) } catch { /* storage unavailable */ }
  }, [tabs, active])

  useEffect(() => {
    try { localStorage.setItem(MODE_STORE, mode) } catch { /* storage unavailable */ }
  }, [mode])
  useEffect(() => {
    try { localStorage.setItem(FAVORITES_STORE, String(favoritesOnly)) } catch { /* storage unavailable */ }
  }, [favoritesOnly])

  const refreshAuth = useCallback(() => api.authStatus().then(setAuth).catch(() => {}), [])
  const refreshCatalog = useCallback(() => api.catalogInfo().then(setCatalog).catch(() => {}), [])

  const sqlTarget = useSqlTarget()
  const followedSqlSeq = useRef(0)
  useEffect(() => {
    if (!sqlTarget || sqlTarget.seq === followedSqlSeq.current) return
    followedSqlSeq.current = sqlTarget.seq
    setTabState((s) => {
      const t: Tab = {
        id: crypto.randomUUID(),
        title: sqlTarget.title?.slice(0, 32) || `监控 SQL ${s.tabs.length + 1}`,
        sql: sqlTarget.sql,
        bindings: {},
      }
      return { tabs: [...s.tabs, t], active: t.id }
    })
    setMode((m) => (m === 'models' ? 'datasets' : m))
  }, [sqlTarget])

  useEffect(() => {
    refreshAuth()
    refreshCatalog()
    refreshFavorites()
    loadNames().catch(() => {})
  }, [refreshAuth, refreshCatalog])

  useEffect(() => {
    const onAuthChanged = () => { void refreshAuth() }
    window.addEventListener('dv:auth-changed', onAuthChanged)
    return () => window.removeEventListener('dv:auth-changed', onAuthChanged)
  }, [refreshAuth])

  useEffect(() => {
    if (shown && auth && !auth.valid) void refreshAuth()
  }, [shown, auth, refreshAuth])

  // Keep the editor height clamped if the viewport shrinks, and always release drag state on unmount.
  useEffect(() => {
    const clampHeight = () => setEditorHeight((h) => Math.max(80, Math.min(Math.max(80, window.innerHeight - 160), h)))
    window.addEventListener('resize', clampHeight)
    return () => {
      window.removeEventListener('resize', clampHeight)
      stopDragRef.current?.()
    }
  }, [])

  // Keep the newly activated SQL tab scrolled into view when the tab strip overflows.
  useEffect(() => {
    const el = tabScrollRef.current?.querySelector<HTMLElement>('.tab.on')
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active, tabs.length])

  // Close the disambiguation modal on Escape.
  useEffect(() => {
    if (!pick) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setPick(null)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [pick])

  // The backend syncs an empty catalog on startup; pick it up when it lands.
  useEffect(() => {
    if (!catalog || catalog.count > 0 || syncing) return
    let alive = true
    const t = setTimeout(async () => {
      try {
        const info = await api.catalogInfo()
        if (!alive) return
        setCatalog(info)
        if (info.count) loadNames().catch(() => {})
      } catch { /* retry on next manual sync */ }
    }, 2000)
    return () => { alive = false; clearTimeout(t) }
  }, [catalog, syncing])

  // Poll while the QR login browser is open.
  useEffect(() => {
    if (!auth?.loggingIn) return
    const t = setInterval(async () => {
      try {
        const next = await api.authStatus()
        setAuth(next)
        if (!next.loggingIn) window.dispatchEvent(new CustomEvent('dv:auth-changed'))
      } catch { /* keep polling */ }
    }, 2000)
    return () => clearInterval(t)
  }, [auth?.loggingIn])

  const setTabs = (fn: (tabs: Tab[]) => Tab[], nextActive?: string) =>
    setTabState((s) => ({ tabs: fn(s.tabs), active: nextActive ?? s.active }))
  const patchTab = (id: string, patch: Partial<Tab>) => setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)))
  const closedTabs = useRef(new Set<string>())
  const setRun = (id: string, patch: Partial<RunState>) =>
    !closedTabs.current.has(id) && setRuns((r) => ({ ...r, [id]: { ...(r[id] ?? EMPTY_RUN), ...patch } }))

  const lastSql = useRef<Record<string, string>>({})
  const lastEngine = useRef<Record<string, QueryEngineOption>>({})

  const execute = async (t: Tab, sql: string, bindings: Record<string, string>, engineOverride?: QueryEngineOption) => {
    const engine: QueryEngineOption = engineOverride ?? (forceGuanRef.current ? 'guan_sql' : 'auto')
    setBottomTab('result')
    lastSql.current[t.id] = sql
    lastEngine.current[t.id] = engine
    aborts.current[t.id]?.abort()
    moreAborts.current[t.id]?.abort()
    delete moreAborts.current[t.id]
    const ctl = new AbortController()
    aborts.current[t.id] = ctl
    const current = () => !closedTabs.current.has(t.id) && aborts.current[t.id] === ctl
    const startedAt = Date.now()
    setRun(t.id, { running: true, loadingMore: false, error: null, moreError: null, startedAt, endedAt: null, method: 'POST', path: '/api/query', filters: {} })
    const owner = {
      key: 'sql:' + t.id, label: `SQL 查询 · ${t.title}`, signal: ctl.signal, abort: () => ctl.abort(), keepAborted: true,
      retry: () => { const now = tabsRef.current.find((x) => x.id === t.id); if (now) execute(now, sql, now.bindings, engine) },
    }
    try {
      const result = await withOwner(owner, () => api.query(sql, bindings, 0, engine))
      if (current()) setRun(t.id, { result, running: false, endedAt: Date.now() })
    } catch (e) {
      if (!current()) return
      if (e instanceof ApiError && e.code === 'AMBIGUOUS') {
        setRun(t.id, { running: false, startedAt: null, endedAt: null })
        setPick({ tabId: t.id, sql, name: String(e.data.name), candidates: e.data.candidates as DatasetHit[], action: 'run' })
        return
      }
      if (e instanceof ApiError && e.status === 401) refreshAuth()
      setRun(t.id, { running: false, error: e, result: null, endedAt: Date.now() })
    } finally {
      if (current()) delete aborts.current[t.id]
    }
  }

  const cancel = () => aborts.current[tab.id]?.abort()
  const rerun = () => {
    const sql = lastSql.current[tab.id] ?? tab.sql.trim()
    if (sql) execute(tab, sql, tab.bindings)
  }
  runRef.current = () => {
    const ed = editorRef.current
    const sel = ed?.getSelection()
    const selected = sel && !sel.isEmpty() ? ed!.getModel()!.getValueInRange(sel) : ''
    const sql = (selected || tab.sql).trim()
    if (!sql || run.running) return
    execute(tab, sql, tab.bindings)
  }

  const loadMore = async (tabId: string) => {
    const t = tabsRef.current.find((x) => x.id === tabId)
    const r = runsRef.current[tabId]
    const prev = r?.result
    const sql = lastSql.current[tabId]
    const engine: QueryEngineOption = lastEngine.current[tabId] ?? (prev?.engineUsed === 'guan_sql' ? 'guan_sql' : 'auto')
    if (!t || !prev || !sql || r.loadingMore || r.running) return
    moreAborts.current[tabId]?.abort()
    const ctl = new AbortController()
    moreAborts.current[tabId] = ctl
    setRun(tabId, { loadingMore: true, moreError: null })
    try {
      const next = await withOwner(
        { key: 'sql-more:' + tabId, label: `加载更多结果 · ${t.title}`, signal: ctl.signal, retry: () => loadMore(tabId) },
        () => api.query(sql, t.bindings, prev.rows.length, engine),
      )
      if (closedTabs.current.has(tabId) || ctl.signal.aborted) return
      // A new run started meanwhile: these rows belong to the old result.
      if (runsRef.current[tabId]?.result !== prev) return setRun(tabId, { loadingMore: false })
      setRun(tabId, { loadingMore: false, result: { ...prev, rows: [...prev.rows, ...next.rows], truncated: next.truncated } })
    } catch (e) {
      if (closedTabs.current.has(tabId) || ctl.signal.aborted || runsRef.current[tabId]?.result !== prev) return
      setRun(tabId, { loadingMore: false, moreError: e })
    } finally {
      if (moreAborts.current[tabId] === ctl) delete moreAborts.current[tabId]
    }
  }

  saveRef.current = async () => {
    const dest = sqlFolderPath || '根目录'
    const name = tab.savedId ? tab.title : window.prompt(`保存 SQL 文件到「${dest}」，请输入名称`, tab.title)?.trim()
    if (!name) return
    const body = { name, sql: tab.sql, bindings: tab.bindings, folderId: sqlFolder }
    try {
      const s = tab.savedId ? await api.updateSaved(tab.savedId, body) : await api.createSaved(body)
      patchTab(tab.id, { savedId: s.id, savedSql: s.sql, title: s.name })
      setSavedKey((k) => k + 1)
    } catch (e) {
      window.alert(`保存 SQL 失败：${errorText(e)}`)
    }
  }

  openNameRef.current = async (pos) => {
    const ed = editorRef.current
    const name = ed && nameAt(ed.getModel()!.getLineContent(pos.lineNumber), pos.column)
    if (!ed || !name) return
    const say = (text: string) => editorMessage(ed, text, pos)
    if (tab.bindings[name]) return openPanel(tab.bindings[name])
    try {
      const hits = await api.lookup(name)
      if (hits.length === 1) openPanel(hits[0].id)
      else if (hits.length) setPick({ tabId: tab.id, name, candidates: hits, action: 'open' })
      else say('未找到数据集：' + name)
    } catch (e) {
      say(e instanceof Error ? e.message : String(e))
    }
  }

  formatRef.current = async () => {
    const ed = editorRef.current
    const model = ed?.getModel()
    if (!ed || !model) return
    const selection = ed.getSelection()
    const range = selection && !selection.isEmpty() ? selection : model.getFullModelRange()
    const source = model.getValueInRange(range)
    if (!source.trim()) return
    const version = model.getVersionId()
    const generation = ++formatGeneration.current
    const current = () => generation === formatGeneration.current && !model.isDisposed()
      && ed.getModel() === model && model.getVersionId() === version
    setFormatting(true)
    setFormatError(null)
    try {
      const result = await api.formatSql(source)
      if (!current()) return
      if (result.sql !== source) {
        ed.pushUndoStop()
        ed.executeEdits('format-sql', [{ range, text: result.sql, forceMoveMarkers: true }])
        ed.pushUndoStop()
      }
      ed.focus()
    } catch (e) {
      if (current()) setFormatError(errorText(e))
    } finally {
      if (generation === formatGeneration.current) setFormatting(false)
    }
  }

  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor
    monacoRef.current = monaco
    setBindingsProvider(() => bindingsRef.current)
    registerCompletion(monaco)
    installStarExpand(editor, monaco, {
      bindings: () => bindingsRef.current,
      say: (text, pos) => editorMessage(editor, text, pos),
    })
    editor.addAction({
      id: 'dv.formatSql', label: '格式化 SQL（选中优先，否则全文）',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
      contextMenuGroupId: '1_modification', contextMenuOrder: 1,
      run: () => formatRef.current(),
    })
    // Bind undo/redo explicitly so they never fall through to the browser's own edit handling.
    const { CtrlCmd, Shift, WinCtrl } = monaco.KeyMod
    const { KeyZ, KeyY } = monaco.KeyCode
    const undo = () => editor.trigger('keyboard', 'undo', null)
    const redo = () => editor.trigger('keyboard', 'redo', null)
    editor.addCommand(CtrlCmd | KeyZ, undo)
    editor.addCommand(CtrlCmd | Shift | KeyZ, redo)
    editor.addCommand(CtrlCmd | KeyY, redo)
    editor.addCommand(WinCtrl | KeyY, redo)
    editor.addAction({
      id: 'dv.openDataset', label: '在右侧查看数据集', contextMenuGroupId: 'navigation', contextMenuOrder: 0,
      run: (ed) => { const pos = ed.getPosition(); if (pos) openNameRef.current(pos) },
    })
  }

  // Capture-phase shortcuts so an open suggestion widget cannot swallow them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!shownRef.current || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || modeRef.current === 'models') return
      if (document.querySelector('.modal-bg, .lightbox-bg, .cf-popover')) return
      const key = e.key.toLowerCase()
      const action = e.key === 'Enter' ? runRef : key === 's' ? saveRef : null
      if (!action) return
      e.preventDefault()
      e.stopPropagation()
      editorRef.current?.trigger('shortcut', 'hideSuggestWidget', null)
      action.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const insert = (text: string) => {
    const ed = editorRef.current
    const model = ed?.getModel()
    if (!ed || !model) return
    const sel = ed.getSelection()
    const end = model.getFullModelRange()
    const range = sel ?? { startLineNumber: end.endLineNumber, startColumn: end.endColumn, endLineNumber: end.endLineNumber, endColumn: end.endColumn }
    ed.pushUndoStop()
    ed.executeEdits('insert', [{ range, text, forceMoveMarkers: true }])
    ed.pushUndoStop()
    requestAnimationFrame(() => ed.focus())
  }

  const addTab = (sql = '', extra: Partial<Tab> = {}) => {
    const t = { ...newTab(tabs.length + 1, sql), ...extra }
    setTabs((ts) => [...ts, t], t.id)
    return t
  }

  const closeTabs = (ids: string[]) => {
    const closing = new Set(ids)
    const dirtySaved = tabsRef.current.filter((t) => closing.has(t.id) && t.savedId && t.sql !== t.savedSql)
    if (dirtySaved.length) {
      const names = dirtySaved.slice(0, 3).map((t) => `「${t.title}」`).join('、')
      const suffix = dirtySaved.length > 3 ? `等 ${dirtySaved.length} 个已保存 SQL` : ''
      if (!window.confirm(`${names}${suffix}有未保存的修改，确定关闭并放弃修改吗？`)) return
    }
    for (const id of closing) {
      closedTabs.current.add(id)
      aborts.current[id]?.abort()
      delete aborts.current[id]
      moreAborts.current[id]?.abort()
      delete moreAborts.current[id]
      delete lastSql.current[id]
      detachOwner('sql:' + id)
      detachOwner('sql-more:' + id)
    }
    setPick((p) => (p && closing.has(p.tabId) ? null : p))
    setRuns((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !closing.has(id))))
    const fallback = newTab(1)
    setTabState((state) => {
      const rest = state.tabs.filter((t) => !closing.has(t.id))
      if (!rest.length) return { tabs: [fallback], active: fallback.id }
      if (rest.some((t) => t.id === state.active)) return { tabs: rest, active: state.active }
      const index = state.tabs.findIndex((t) => t.id === state.active)
      const left = state.tabs.slice(0, index).filter((t) => !closing.has(t.id)).at(-1)
      return { tabs: rest, active: (left ?? rest[0]).id }
    })
    // Dispose detached Monaco models after React switches active tab so closed SQL buffers do not leak.
    setTimeout(() => {
      const monaco = monacoRef.current
      if (!monaco) return
      for (const id of closing) {
        const model = monaco.editor.getModel(monaco.Uri.parse(id))
        if (model && editorRef.current?.getModel() !== model) model.dispose()
      }
    }, 0)
  }

  const renameTab = (t: Tab) => {
    const title = window.prompt('名称', t.title)?.trim()
    if (!title || title === t.title) return
    const prevTitle = t.title
    patchTab(t.id, { title })
    if (t.savedId) {
      api.patchSaved(t.savedId, { name: title })
        .then(() => setSavedKey((k) => k + 1))
        .catch((e) => {
          patchTab(t.id, { title: prevTitle })
          window.alert(`重命名失败：${errorText(e)}`)
        })
    }
  }

  const duplicateTab = (t: Tab) => {
    const copy = { ...newTab(1, t.sql), title: t.title + ' 副本', bindings: { ...t.bindings } }
    setTabs((ts) => ts.flatMap((item) => item.id === t.id ? [item, copy] : [item]), copy.id)
  }
  const menuIndex = tabs.findIndex((t) => t.id === tabMenu?.id)
  const menuTab = tabs[menuIndex]

  const runDatasetQuery = (d: DatasetDetail, sql: string, title: string) => {
    const t = addTab(sql, { title, bindings: { [d.name]: d.id } })
    execute(t, sql, t.bindings)
  }

  const insertSelect = (d: DatasetDetail) => {
    patchTab(tab.id, { bindings: { ...tab.bindings, [d.name]: d.id } })
    insert(selectSql(d))
  }

  const exportDataset = async (d: DatasetDetail) => {
    try {
      await api.startExport(d.id, d.name)
      setExportsKey((k) => k + 1)
      setBottomTab('exports')
    } catch (e) {
      window.alert(`启动导出失败：${errorText(e)}`)
    }
  }

  const sync = async () => {
    const startedAt = Date.now()
    setSyncReq({ startedAt, endedAt: null, error: null, method: 'POST', path: '/api/catalog/sync' })
    try {
      setCatalog(await withOwner({ key: 'sync', retry: sync }, () => api.sync()))
      setSyncReq(null)
      await loadNames().catch(() => {})
      setReloadKey((k) => k + 1)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) refreshAuth()
      setSyncReq({ startedAt, endedAt: Date.now(), error: e, method: 'POST', path: '/api/catalog/sync' })
    }
  }

  const choose = (id: string) => {
    if (!pick) return
    const target = tabsRef.current.find((t) => t.id === pick.tabId)
    const p = pick
    setPick(null)
    if (!target) {
      if (p.action === 'open') openPanel(id)
      return
    }
    const bindings = { ...target.bindings, [p.name]: id }
    patchTab(target.id, { bindings })
    if (p.action === 'open') openPanel(id)
    else execute({ ...target, bindings }, p.sql ?? lastSql.current[target.id] ?? target.sql, bindings)
  }

  const openFile = (f: SavedQuery) => {
    const id = crypto.randomUUID()
    setTabState((s) => {
      const existing = s.tabs.find((t) => t.savedId === f.id)
      if (existing) return { ...s, active: existing.id }
      const next: Tab = { id, title: f.name, sql: f.sql, bindings: f.bindings, savedId: f.id, savedSql: f.sql }
      return { tabs: [...s.tabs, next], active: id }
    })
  }

  // Tabs of deleted files stay open as unsaved drafts.
  const onFilesDeleted = (ids: number[]) => {
    forgetFavorites('sql', ids)
    setTabs((ts) => ts.map((t) => (t.savedId && ids.includes(t.savedId) ? { ...t, savedId: undefined, savedSql: undefined } : t)))
  }

  const startDrag = (e: React.MouseEvent) => {
    stopDragRef.current?.()
    const startY = e.clientY
    const startH = editorHeight
    const move = (ev: MouseEvent) => setEditorHeight(Math.max(80, Math.min(Math.max(80, window.innerHeight - 160), startH + ev.clientY - startY)))
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('blur', up)
      document.body.classList.remove('dragging')
      if (stopDragRef.current === up) stopDragRef.current = null
    }
    stopDragRef.current = up
    document.body.classList.add('dragging')
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    window.addEventListener('blur', up)
  }

  // The dataset drawer's editor actions land in the SQL area, so leave the model view for them.
  const toSql = <A extends unknown[], R>(fn: (...a: A) => R) => (...a: A): R => {
    setMode((m) => (m === 'models' ? 'datasets' : m))
    return fn(...a)
  }
  const leaveModelEditor = () => !modelDirtyRef.current || window.confirm('当前模型有未保存的修改，确定放弃吗？')
  const selectModel = (id: string | null) => {
    if (modelEdit && !leaveModelEditor()) return
    if (id !== null) setPanelHist({ ids: [], i: -1 })
    setModelId(id)
    setModelEdit(null)
  }
  const editModel = (id: string | null) => {
    if (modelEdit && modelEdit.id !== id && !leaveModelEditor()) return
    setMode('models')
    setModelEdit({ id })
  }

  const authTitle = auth === null ? '正在检查观远登录状态'
    : auth.loginError ? `登录失败：${auth.loginError}`
    : auth.valid ? `有效期至 ${auth.expiresAt?.slice(0, 16).replace('T', ' ') ?? '未知'}` : '点击扫码登录观远'

  return (
    <div className="app">
      {shown && tabMenu && menuTab && mode !== 'models' && <TabContextMenu key={tabMenu.id + ':' + tabMenu.x + ':' + tabMenu.y}
        x={tabMenu.x} y={tabMenu.y} onClose={dismissTabMenu} items={[
          { label: '新建查询', action: () => addTab() },
          { label: '复制标签页', action: () => duplicateTab(menuTab) },
          { label: '重命名', action: () => renameTab(menuTab) },
          { label: '关闭当前标签页', separator: true, action: () => closeTabs([menuTab.id]) },
          { label: '关闭其他标签页', disabled: tabs.length === 1, action: () => closeTabs(tabs.filter((t) => t.id !== menuTab.id).map((t) => t.id)) },
          { label: '关闭左侧标签页', disabled: menuIndex === 0, action: () => closeTabs(tabs.slice(0, menuIndex).map((t) => t.id)) },
          { label: '关闭右侧标签页', disabled: menuIndex === tabs.length - 1, action: () => closeTabs(tabs.slice(menuIndex + 1).map((t) => t.id)) },
          { label: '关闭全部标签页', separator: true, action: () => closeTabs(tabs.map((t) => t.id)) },
        ]} />}
      <header className="topbar">
        <TopNav page="home" />
        <span className="grow" />
        {catalog && <span className="muted small" title={catalog.syncedAt ?? ''}>{catalog.count.toLocaleString()} 个数据集</span>}
        <RequestMonitor />
        {syncing ? (
          <button className="btn sync-btn" disabled title="POST /api/catalog/sync · 正在从观远拉取全部数据集和 ETL">
            <RefreshCw size={13} className="spin" />同步中 <Elapsed startedAt={syncReq!.startedAt} endedAt={null} />
          </button>
        ) : syncReq?.error ? (
          <button className="btn sync-btn bad" onClick={sync}
            title={`同步目录失败（${httpText(syncReq.error)}）：${errorText(syncReq.error)}\n点击重试`}>
            <TriangleAlert size={13} />同步失败 · 重试
          </button>
        ) : (
          <IconButton className="icon-btn" label="同步目录" onClick={sync}><RefreshCw size={14} /></IconButton>
        )}
        <button className={'user' + (auth?.loginError ? ' bad-text' : '')} title={authTitle}
          onClick={() => auth && !auth.valid && api.login().then(refreshAuth).catch((e) => window.alert(`发起登录失败：${errorText(e)}`))}
          disabled={auth === null || auth.loggingIn}>
          {auth === null || auth.loggingIn ? <Loader2 size={12} className="spin" />
            : auth.loginError ? <TriangleAlert size={12} className="bad-text" />
            : <span className={'dot ' + (auth.valid ? 'ok' : 'bad')} />}
          {auth === null ? '检查中' : auth.valid ? auth.name : auth.loginError ? '登录失败 · 重试' : '登录'}
        </button>
      </header>
      <div className="main">
        <Sidebar onOpen={openPanel} onInsert={(n) => insert(ident(n))} activeId={panelId} reloadKey={reloadKey}
          favoritesOnly={favoritesOnly} onFavoritesOnly={() => setFavoritesOnly((v) => !v)}
          mode={mode} onMode={(next) => { dismissTabMenu(); setMode(next) }}
          models={{ selectedId: modelId, onSelect: (id) => selectModel(id), onEdit: editModel,
            onManage: () => setManaging(true) }}
          sql={{ reloadKey: savedKey, activeId: tab.savedId ?? null, folderId: sqlFolder, onSelectFolder: setSqlFolder,
            onFolderPath: setSqlFolderPath, onOpen: openFile, onDeleted: onFilesDeleted,
            onRenamed: (f) => setTabs((ts) => ts.map((t) => (t.savedId === f.id ? { ...t, title: f.name } : t))) }} />
        <div className="work" hidden={mode === 'models'}>
          <div className="sql-tab-bar">
            <div className="sql-tab-scroll" ref={tabScrollRef}>
            {tabs.map((t) => (
              <div key={t.id} className={'tab' + (t.id === tab.id ? ' on' : '')}
                onClick={() => setTabState((s) => ({ ...s, active: t.id }))}
                onContextMenu={(e) => { e.preventDefault(); setTabMenu({ id: t.id, x: e.clientX, y: e.clientY }) }}
                onDoubleClick={() => renameTab(t)}>
                {runs[t.id]?.running && <Loader2 size={11} className="spin" />}
                <span className="tab-title" title={t.title}>{t.title}</span>
                {t.savedId && t.sql !== t.savedSql && <span className="tab-dirty" title="未保存" />}
                <IconButton label="关闭标签页" className="icon-btn tab-close" onClick={(e) => { e.stopPropagation(); closeTabs([t.id]) }}><X size={12} /></IconButton>
              </div>
            ))}
            </div>
            <div className="sql-tab-actions">
            <IconButton className="icon-btn" label="新建" onClick={() => addTab()}><Plus size={14} /></IconButton>
            <IconButton label="格式化 SQL（选中优先，否则全文）" shortcut="Shift + Alt/Option + F"
              disabled={formatting} onClick={() => formatRef.current()}>
              {formatting ? <Loader2 size={14} className="spin" /> : <WandSparkles size={14} />}
            </IconButton>
            <IconHint label="快捷键" shortcut={SHORTCUTS}><Keyboard size={14} /></IconHint>
            <IconButton label="保存" shortcut="⌘S" onClick={() => saveRef.current()}><Save size={14} /></IconButton>
            {tab.savedId && <FavoriteButton kind="sql" id={tab.savedId} />}
            {(() => {
              const m = tab.sql.match(/^--\s*flow_id[：:]\s*([A-Za-z0-9_-]+)/m)
              return m ? (
                <button
                  type="button"
                  className="btn"
                  title={`在「性能分析」模块分析该观远 ETL（${m[1]}）的执行计划与步骤占比`}
                  onClick={() => navigateToPath(performanceUrl(m[1]))}
                >
                  <Gauge size={12} />性能分析
                </button>
              ) : null
            })()}
            <button
              type="button"
              className={'btn engine-toggle' + (forceGuan ? ' force-guan' : ' local-auto')}
              title={
                forceGuan
                  ? '当前已设为「强制走观远」，将跳过常用表本地 Spark 直查观远实时数据；点击切回「本地优先」'
                  : '当前为「本地优先」：SQL 全部引用已同步的常用表时自动走本机 Spark Local；点击可临时强制走观远'
              }
              onClick={() => setForceGuan((v) => !v)}
            >
              {forceGuan ? <Cloud size={12} /> : <Cpu size={12} />}
              {forceGuan ? '强制观远' : '本地优先'}
            </button>
            {run.running ? (
              <button className="btn" title="停止等待结果（观远端的查询可能仍会执行完）" onClick={cancel}>
                <Square size={12} />取消
              </button>
            ) : (
              <button className="btn primary" title="⌘ Enter" onClick={() => runRef.current()}>
                <Play size={13} />执行
              </button>
            )}
          </div>
          </div>
          {formatError && (
            <div role="alert" className="error-box format-error">
              <span className="format-error-text">格式化失败：{formatError}</span>
              <IconButton label="关闭" className="icon-btn" onClick={() => setFormatError(null)}><X size={13} /></IconButton>
            </div>
          )}
          <div className="editor" style={{ height: editorHeight }}>
            <Editor path={tab.id} defaultLanguage="sql" defaultValue={tab.sql} onMount={onMount}
              onChange={(v) => { setFormatError(null); patchTab(tab.id, { sql: v ?? '' }) }}
              options={{ minimap: { enabled: false }, fontSize: 13, lineNumbersMinChars: 3, scrollBeyondLastLine: false,
                automaticLayout: true, tabSize: 2, wordWrap: 'on', renderLineHighlight: 'line', padding: { top: 6 },
                quickSuggestions: { other: true, strings: false, comments: false }, fixedOverflowWidgets: true,
                editContext: false }} />
          </div>
          <div className="splitter" onMouseDown={startDrag} />
          <BottomPanel active={shown && mode !== 'models'} tabId={tab.id} tab={bottomTab} onTab={setBottomTab} run={run}
            onFiltersChange={(filters) => setRun(tab.id, { filters })}
            onLoadMore={() => loadMore(tab.id)} onPick={(sql) => addTab(sql)}
            onRetry={rerun} onCancel={cancel}
            exportsKey={exportsKey} />
        </div>
        <ModelWorkspace hidden={mode !== 'models'} active={shown && mode === 'models'} datasetOpen={!!panelId}
          onEditorDirtyChange={(dirty) => { modelDirtyRef.current = dirty }}
          selectedId={modelId} onSelect={(id) => { if (id !== null) setPanelHist({ ids: [], i: -1 }); setModelId(id) }}
          editing={modelEdit} onEdit={editModel} onCloseEditor={() => setModelEdit(null)} onOpenDataset={openPanel}
          onManage={() => setManaging(true)} />
        {panelId && <DatasetPanel id={panelId} onClose={() => setPanelHist({ ids: [], i: -1 })} onPreview={toSql((d: DatasetDetail) => runDatasetQuery(d, selectSql(d, 100), d.name))}
          onProbe={toSql((d: DatasetDetail, fields: string[]) => runDatasetQuery(d, uniqueProbeSql(d.name, fields), `唯一字段探查 · ${d.name}`))}
          canBack={panelHist.i > 0} canForward={panelHist.i < panelHist.ids.length - 1}
          onBack={() => stepPanel(-1)} onForward={() => stepPanel(1)}
          onInsert={toSql((n: string) => insert(ident(n)))} onInsertSelect={toSql(insertSelect)} onOpen={openPanel}
          onOpenSql={toSql((sql: string, title: string) => addTab(sql, { title }))}
          onOpenSqlFile={toSql(openFile)} onExport={toSql(exportDataset)} />}
      </div>
      {managing && <CategoryManager onClose={() => setManaging(false)} />}
      {pick && (
        <ModalBackdrop className="modal-bg" onClose={() => setPick(null)}>
          <ModalDialog className="modal" aria-label={`选择同名数据集 ${pick.name}`}>
            <div className="panel-head"><span className="panel-title">数据集「{pick.name}」重名，请选择要使用的表</span>
              <IconButton className="icon-btn" label="关闭" shortcut="Esc" onClick={() => setPick(null)}><X size={15} /></IconButton></div>
            <div className="modal-scroll">
              {pick.candidates.map((c) => (
                <div key={c.id} className="list-row" onClick={() => choose(c.id)}>
                  <span className="list-name">{c.dirPath || '/'}</span>
                  <span className="tag">{c.displayType}</span>
                  <code className="list-meta">{c.id}</code>
                </div>
              ))}
            </div>
          </ModalDialog>
        </ModalBackdrop>
      )}
    </div>
  )
}
