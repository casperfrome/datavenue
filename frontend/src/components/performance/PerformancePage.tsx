import {
  Activity,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Gauge,
  Loader2,
  PanelLeftOpen,
  RefreshCw,
  Workflow,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  api,
  errorText,
  type PerfEtlItem,
  type PerfInputReadiness,
  type PerfOverview,
  type PerfSyncStatus,
} from '../../api'
import { navigateToPath, performanceUrl, usePerformanceFlowId } from '../../route'
import RequestMonitor from '../RequestMonitor'
import TabContextMenu, { type TabMenuItem } from '../TabContextMenu'
import { IconButton } from '../Tooltip'
import TopNav from '../TopNav'
import PerfEtlPane, { type PerfPrepareOutcome, type PerfTabMetaUpdate } from './PerfEtlPane'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import PerfEtlTree, { type PerfFilter } from './PerfEtlTree'
import PerfOverviewHub from './PerfOverviewHub'
import './performance.css'

const PERF_TABS_STORE = 'dv.perf.tabs.v1'
const PERF_SIDEBAR_STORE = 'dv.perf.sidebar.collapsed.v1'
const OVERVIEW_TAB_ID = '__overview__'

interface PerfTab {
  flowId: string
  title: string
  dirPath?: string
}

interface PerfTabState {
  tabs: PerfTab[]
  active: string
}

const PRESET_DIRS = [
  { label: '全部观远 ETL', value: '' },
  { label: '数据仓库ETL', value: '数据仓库ETL' },
  { label: '原数据仓库ETL', value: '数据仓库ETL / 1、原数据仓库ETL' },
  { label: '销售业务线', value: '销售业务线' },
  { label: '业务部ETL', value: '业务部ETL' },
]

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 19).replace('T', ' ')
}

function fmtRows(n: number | null | undefined): string {
  if (n == null) return '—'
  return n.toLocaleString()
}

function loadPerfTabs(initialRouteFlowId: string | null): PerfTabState {
  let tabs: PerfTab[] = []
  let active: string = OVERVIEW_TAB_ID

  try {
    const raw = JSON.parse(localStorage.getItem(PERF_TABS_STORE) ?? '')
    if (Array.isArray(raw?.tabs)) {
      const seen = new Set<string>()
      for (const item of raw.tabs) {
        const flowId = typeof item?.flowId === 'string' ? item.flowId.trim() : ''
        if (!flowId || seen.has(flowId)) continue
        seen.add(flowId)
        const title = typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : flowId
        const dirPath = typeof item?.dirPath === 'string' ? item.dirPath : undefined
        tabs.push({ flowId, title, dirPath })
      }
    }
    if (typeof raw?.active === 'string') {
      if (raw.active === OVERVIEW_TAB_ID || tabs.some((t) => t.flowId === raw.active)) {
        active = raw.active
      }
    }
  } catch {
    // first run or storage unavailable
  }

  if (initialRouteFlowId) {
    if (!tabs.some((t) => t.flowId === initialRouteFlowId)) {
      tabs = [...tabs, { flowId: initialRouteFlowId, title: initialRouteFlowId }]
    }
    active = initialRouteFlowId
  }

  return { tabs, active }
}

export default function PerformancePage({ active }: { active: boolean }) {
  const routeFlowId = usePerformanceFlowId()
  const [overview, setOverview] = useState<PerfOverview | null>(null)
  const [etlItems, setEtlItems] = useState<PerfEtlItem[]>([])
  const [etlCounts, setEtlCounts] = useState({ total: 0, synced: 0, analyzed: 0, highRisk: 0 })
  const [syncState, setSyncState] = useState<PerfSyncStatus | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<PerfFilter>('all')

  const [{ tabs, active: activeTab }, setTabState] = useState<PerfTabState>(() => loadPerfTabs(routeFlowId))
  const [tabBusy, setTabBusy] = useState<Record<string, boolean>>({})
  const [refreshSeqs, setRefreshSeqs] = useState<Record<string, number>>({})
  const [requestedRuns, setRequestedRuns] = useState<Record<string, { runId: number; seq: number }>>({})
  const [tabMenu, setTabMenu] = useState<{ target: string; x: number; y: number } | null>(null)
  const dismissTabMenu = useCallback(() => setTabMenu(null), [])

  const [notice, setNotice] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null)
  const [preparingIds, setPreparingIds] = useState<Set<string>>(() => new Set())
  const [inputsChanged, setInputsChanged] = useState<{ datasetId: string; seq: number }>({ datasetId: '', seq: 0 })
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(PERF_SIDEBAR_STORE) === '1'
    } catch {
      return false
    }
  })

  const toggleSidebar = useCallback((collapsed: boolean) => {
    setSidebarCollapsed(collapsed)
    try {
      localStorage.setItem(PERF_SIDEBAR_STORE, collapsed ? '1' : '0')
    } catch {
      // ignore storage quota errors
    }
  }, [])

  // Sync modal
  const [syncModalOpen, setSyncModalOpen] = useState(false)
  const [syncPrefix, setSyncPrefix] = useState('')
  const [syncForce, setSyncForce] = useState(false)

  // Sample modal
  const [sampleTarget, setSampleTarget] = useState<PerfInputReadiness | null>(null)
  const [sampleLimit, setSampleLimit] = useState(5000)
  const [sampleFilter, setSampleFilter] = useState('')

  const mountedRef = useRef(true)
  const tabScrollRef = useRef<HTMLDivElement>(null)
  const etlItemsRef = useRef<PerfEtlItem[]>(etlItems)
  const runReqCounterRef = useRef(0)

  // Track last handled route state using React's derived-state-on-prop-change pattern
  const [routeSync, setRouteSync] = useState<{ active: boolean; flowId: string | null }>(() => ({
    active,
    flowId: routeFlowId,
  }))
  if (active !== routeSync.active || routeFlowId !== routeSync.flowId) {
    const wasActive = routeSync.active
    const prevFlowId = routeSync.flowId
    setRouteSync({ active, flowId: routeFlowId })
    if (!active && tabMenu) {
      setTabMenu(null)
    } else if (active && routeFlowId !== prevFlowId) {
      if (routeFlowId) {
        const found = etlItems.find((it) => it.flowId === routeFlowId)
        setTabState((s) => {
          if (s.tabs.some((t) => t.flowId === routeFlowId)) {
            return s.active === routeFlowId ? s : { ...s, active: routeFlowId }
          }
          return {
            tabs: [
              ...s.tabs,
              {
                flowId: routeFlowId,
                title: found?.name || routeFlowId,
                dirPath: found?.dirPath,
              },
            ],
            active: routeFlowId,
          }
        })
      } else if (wasActive) {
        setTabState((s) => (s.active === OVERVIEW_TAB_ID ? s : { ...s, active: OVERVIEW_TAB_ID }))
      }
    }
  }

  useEffect(() => {
    etlItemsRef.current = etlItems
  }, [etlItems])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Persist open ETL tabs & active tab
  useEffect(() => {
    try {
      localStorage.setItem(PERF_TABS_STORE, JSON.stringify({ tabs, active: activeTab }))
    } catch {
      // storage unavailable
    }
  }, [tabs, activeTab])

  // Keep browser address bar aligned with the active tab when page is visible
  useEffect(() => {
    if (!active) return
    const targetFlow = activeTab === OVERVIEW_TAB_ID ? null : activeTab
    if (routeFlowId !== targetFlow) {
      navigateToPath(performanceUrl(targetFlow), true)
    }
  }, [active, activeTab, routeFlowId])

  // Keep active ETL tab scrolled into view when the strip overflows
  useEffect(() => {
    if (activeTab === OVERVIEW_TAB_ID) return
    const el = tabScrollRef.current?.querySelector<HTMLElement>('.tab.on')
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab, tabs.length])

  const openFlow = useCallback(
    (
      flowId: string | null,
      opts: { title?: string; dirPath?: string; runId?: number } = {},
    ) => {
      const { title, dirPath, runId } = opts
      if (!flowId) {
        setRouteSync((prev) => ({ ...prev, flowId: null }))
        setTabState((s) => (s.active === OVERVIEW_TAB_ID ? s : { ...s, active: OVERVIEW_TAB_ID }))
        navigateToPath(performanceUrl(null), true)
        return
      }

      const found = etlItemsRef.current.find((it) => it.flowId === flowId)
      const resolvedTitle = title || found?.name || flowId
      const resolvedDir = dirPath ?? found?.dirPath

      setRouteSync((prev) => ({ ...prev, flowId }))
      setTabState((s) => {
        const existing = s.tabs.find((t) => t.flowId === flowId)
        if (existing) {
          const needsMeta =
            (existing.title === existing.flowId && resolvedTitle !== flowId) ||
            (resolvedDir && !existing.dirPath)
          const nextTabs = needsMeta
            ? s.tabs.map((t) =>
                t.flowId === flowId
                  ? { ...t, title: resolvedTitle || t.title, dirPath: resolvedDir ?? t.dirPath }
                  : t,
              )
            : s.tabs
          if (!needsMeta && s.active === flowId) return s
          return { tabs: nextTabs, active: flowId }
        }
        return {
          tabs: [...s.tabs, { flowId, title: resolvedTitle, dirPath: resolvedDir }],
          active: flowId,
        }
      })

      if (runId != null && runId > 0) {
        const seq = ++runReqCounterRef.current
        setRequestedRuns((prev) => ({ ...prev, [flowId]: { runId, seq } }))
      }

      navigateToPath(performanceUrl(flowId), true)
    },
    [],
  )

  const closeTabs = useCallback((flowIds: string[]) => {
    const closing = new Set(flowIds)
    if (closing.size === 0) return

    setTabState((state) => {
      const rest = state.tabs.filter((t) => !closing.has(t.flowId))
      let nextActive = state.active
      if (state.active !== OVERVIEW_TAB_ID && closing.has(state.active)) {
        if (rest.length === 0) {
          nextActive = OVERVIEW_TAB_ID
        } else {
          const index = state.tabs.findIndex((t) => t.flowId === state.active)
          const left = state.tabs.slice(0, index).filter((t) => !closing.has(t.flowId)).at(-1)
          nextActive = (left ?? rest[0]).flowId
        }
      }
      return { tabs: rest, active: nextActive }
    })

    setTabBusy((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !closing.has(k))))
    setRefreshSeqs((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !closing.has(k))))
    setRequestedRuns((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !closing.has(k))))
  }, [])

  const triggerTabRefresh = useCallback((flowId: string) => {
    setRefreshSeqs((prev) => ({ ...prev, [flowId]: (prev[flowId] ?? 0) + 1 }))
  }, [])

  const handleTabMeta = useCallback((flowId: string, meta: PerfTabMetaUpdate) => {
    setTabBusy((prev) => (prev[flowId] === meta.busy ? prev : { ...prev, [flowId]: meta.busy }))
    if (meta.title || meta.dirPath !== undefined) {
      setTabState((s) => {
        const idx = s.tabs.findIndex((t) => t.flowId === flowId)
        if (idx < 0) return s
        const cur = s.tabs[idx]
        const nextTitle = meta.title || cur.title
        const nextDir = meta.dirPath !== undefined ? meta.dirPath : cur.dirPath
        if (cur.title === nextTitle && cur.dirPath === nextDir) return s
        const nextTabs = s.tabs.slice()
        nextTabs[idx] = { ...cur, title: nextTitle, dirPath: nextDir }
        return { ...s, tabs: nextTabs }
      })
    }
  }, [])

  const loadOverview = useCallback(async () => {
    try {
      const ov = await api.perfOverview()
      if (!mountedRef.current) return
      setOverview(ov)
      setSyncState(ov.sync)
    } catch {
      // handled gracefully
    }
  }, [])

  const syncTabLabelsFromItems = useCallback((items: PerfEtlItem[]) => {
    if (items.length === 0) return
    const byId = new Map(items.map((it) => [it.flowId, it]))
    setTabState((s) => {
      let changed = false
      const nextTabs = s.tabs.map((t) => {
        const it = byId.get(t.flowId)
        if (!it) return t
        const nextTitle = it.name || t.title
        const nextDir = it.dirPath || t.dirPath
        if (nextTitle === t.title && nextDir === t.dirPath) return t
        changed = true
        return { ...t, title: nextTitle, dirPath: nextDir }
      })
      return changed ? { ...s, tabs: nextTabs } : s
    })
  }, [])

  const loadEtls = useCallback(
    async (qStr = search, f = filter) => {
      setListLoading(true)
      try {
        const res = await api.perfEtls({ q: qStr, filter: f })
        if (!mountedRef.current) return
        setEtlItems(res.items)
        setEtlCounts(res.counts)
        setSyncState(res.sync)
        syncTabLabelsFromItems(res.items)
      } catch (e) {
        if (mountedRef.current) setNotice({ kind: 'err', text: `加载 ETL 列表失败：${errorText(e)}` })
      } finally {
        if (mountedRef.current) setListLoading(false)
      }
    },
    [search, filter, syncTabLabelsFromItems],
  )

  const refreshAllSummary = useCallback(() => {
    void loadOverview()
    void loadEtls(search, filter)
  }, [loadOverview, loadEtls, search, filter])

  // Initial & filter-triggered load when page is active
  useEffect(() => {
    if (!active) return
    let cancelled = false
    const run = async () => {
      try {
        const [ov, res] = await Promise.all([
          api.perfOverview(),
          api.perfEtls({ q: search, filter }),
        ])
        if (cancelled || !mountedRef.current) return
        setOverview(ov)
        setEtlItems(res.items)
        setEtlCounts(res.counts)
        setSyncState(res.sync)
        syncTabLabelsFromItems(res.items)
      } catch (e) {
        if (!cancelled && mountedRef.current) {
          setNotice({ kind: 'err', text: `加载 ETL 列表失败：${errorText(e)}` })
        }
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [active, search, filter, syncTabLabelsFromItems])

  // Poll pre-sync status while running
  const isSyncing = Boolean(syncState?.running)
  useEffect(() => {
    if (!active || !isSyncing) return
    const timer = setInterval(async () => {
      try {
        const st = await api.perfSyncStatus()
        if (!mountedRef.current) return
        setSyncState(st)
        if (!st.running) {
          void loadOverview()
          void loadEtls(search, filter)
          setNotice({
            kind: st.error ? 'err' : 'ok',
            text: st.error
              ? `ETL 预同步异常：${st.error}`
              : `ETL 预同步完成：处理 ${st.done}/${st.total}（新增同步 ${st.synced}，增量跳过 ${st.skipped}${st.failed > 0 ? `，失败 ${st.failed}` : ''}）`,
          })
        }
      } catch {
        // ignore transient poll error
      }
    }, 1500)
    return () => clearInterval(timer)
  }, [active, isSyncing, loadOverview, loadEtls, search, filter])

  const handleStartSync = async () => {
    setSyncModalOpen(false)
    setNotice(null)
    try {
      const st = await api.perfStartSync({ dirPrefix: syncPrefix.trim(), force: syncForce })
      setSyncState(st)
      setNotice({
        kind: 'info',
        text: syncPrefix.trim()
          ? `已启动目录「${syncPrefix.trim()}」的 ETL 预同步…`
          : '已启动全部观远 ETL 预同步…',
      })
    } catch (e) {
      setNotice({ kind: 'err', text: `启动预同步失败：${errorText(e)}` })
    }
  }

  const handlePrepareInput = useCallback(
    async (
      inp: PerfInputReadiness,
      mode: 'full' | 'sample',
      opts: { sampleLimit?: number; filterSql?: string; forceRefresh?: boolean; silent?: boolean; skipRefresh?: boolean } = {},
    ): Promise<PerfPrepareOutcome> => {
      setPreparingIds((prev) => new Set(prev).add(inp.datasetId))
      if (!opts.silent) setNotice(null)
      try {
        const res = await api.perfPrepareInput(inp.datasetId, {
          mode,
          sampleLimit: opts.sampleLimit ?? 5000,
          filterSql: opts.filterSql ?? '',
          forceRefresh: opts.forceRefresh ?? false,
        })
        if (mountedRef.current) {
          if (!opts.silent) {
            setNotice({
              kind: 'ok',
              text: `已准备「${res.datasetName}」（${res.sourceType === 'monitor_full' ? '完整快照' : '抽样样本'}，${res.rowCount.toLocaleString()} 行）`,
            })
          }
          if (!opts.skipRefresh) {
            setInputsChanged((prev) => ({ datasetId: inp.datasetId, seq: prev.seq + 1 }))
            void loadOverview()
          }
        }
        return {
          ok: true,
          datasetId: inp.datasetId,
          datasetName: res.datasetName || inp.datasetName,
          sourceType: res.sourceType,
          rowCount: res.rowCount,
        }
      } catch (e) {
        const errMsg = errorText(e)
        if (mountedRef.current && !opts.silent) {
          setNotice({ kind: 'err', text: `准备「${inp.datasetName}」失败：${errMsg}` })
        }
        return {
          ok: false,
          datasetId: inp.datasetId,
          datasetName: inp.datasetName,
          error: errMsg,
        }
      } finally {
        if (mountedRef.current) {
          setPreparingIds((prev) => {
            const n = new Set(prev)
            n.delete(inp.datasetId)
            return n
          })
        }
      }
    },
    [loadOverview],
  )

  const handleBatchInputsChanged = useCallback(() => {
    setInputsChanged((prev) => ({ datasetId: '*', seq: prev.seq + 1 }))
    void loadOverview()
  }, [loadOverview])

  const handleOpenSampleModal = useCallback((inp: PerfInputReadiness) => {
    setSampleTarget(inp)
    setSampleLimit(inp.sampleLimit || 5000)
    setSampleFilter(inp.sampleFilterSql || '')
  }, [])

  const getMenuItems = (): TabMenuItem[] | null => {
    if (!tabMenu) return null
    if (tabMenu.target === OVERVIEW_TAB_ID) {
      return [
        { label: '刷新总览数据', action: () => refreshAllSummary() },
        {
          label: '关闭全部 ETL 标签页',
          separator: true,
          disabled: tabs.length === 0,
          action: () => closeTabs(tabs.map((t) => t.flowId)),
        },
      ]
    }
    const menuIndex = tabs.findIndex((t) => t.flowId === tabMenu.target)
    const menuTab = tabs[menuIndex]
    if (!menuTab) return null
    return [
      { label: '刷新 ETL 配置', action: () => triggerTabRefresh(menuTab.flowId) },
      { label: '关闭当前标签页', separator: true, action: () => closeTabs([menuTab.flowId]) },
      {
        label: '关闭其他标签页',
        disabled: tabs.length <= 1,
        action: () => closeTabs(tabs.filter((t) => t.flowId !== menuTab.flowId).map((t) => t.flowId)),
      },
      {
        label: '关闭左侧标签页',
        disabled: menuIndex <= 0,
        action: () => closeTabs(tabs.slice(0, menuIndex).map((t) => t.flowId)),
      },
      {
        label: '关闭右侧标签页',
        disabled: menuIndex === tabs.length - 1,
        action: () => closeTabs(tabs.slice(menuIndex + 1).map((t) => t.flowId)),
      },
      {
        label: '关闭全部标签页',
        separator: true,
        action: () => closeTabs(tabs.map((t) => t.flowId)),
      },
    ]
  }
  const menuItems = getMenuItems()

  const syncCoverage =
    syncState && syncState.catalogTotalFlows > 0
      ? Math.round((syncState.syncedOkCount / syncState.catalogTotalFlows) * 100)
      : 0

  const selectedFlowId = activeTab === OVERVIEW_TAB_ID ? null : activeTab

  return (
    <div className="perf-page">
      {active && tabMenu && menuItems && (
        <TabContextMenu
          key={tabMenu.target + ':' + tabMenu.x + ':' + tabMenu.y}
          x={tabMenu.x}
          y={tabMenu.y}
          onClose={dismissTabMenu}
          items={menuItems}
        />
      )}

      <header className="topbar">
        <TopNav page="performance" />
        <span className="grow" />
        {overview?.sparkUi?.available ? (
          <a
            href={overview.sparkUi.uiUrl}
            target="_blank"
            rel="noreferrer"
            className="btn"
            style={{ textDecoration: 'none' }}
            title={`本机 Spark UI 在线（${overview.sparkUi.appId ?? ''}）`}
          >
            <span className="dot ok" />Spark UI ({overview.sparkUi.sparkVersion || '4040'}) <ExternalLink size={11} />
          </a>
        ) : (
          <span className="muted small" title="本机 Spark UI（127.0.0.1:4040）未检测到">
            <span className="dot bad" style={{ marginRight: 5 }} />Spark UI 未连接
          </span>
        )}
        <RequestMonitor />
      </header>

      <div className="perf-shell">
        {!sidebarCollapsed && (
          <PerfEtlTree
            items={etlItems}
            counts={etlCounts}
            sync={syncState}
            selectedFlowId={selectedFlowId}
            search={search}
            filter={filter}
            loading={listLoading}
            onSearch={setSearch}
            onFilter={setFilter}
            onSelect={(flowId) => openFlow(flowId)}
            onOpenSyncModal={() => setSyncModalOpen(true)}
            onCollapse={() => toggleSidebar(true)}
          />
        )}

        <div className="perf-work">
          {/* ---- Fixed Tab Bar (Pinned Overview + Scrollable ETL Tabs) ---- */}
          <div className="sql-tab-bar perf-tab-bar">
            <div className="perf-tab-pinned">
              {sidebarCollapsed && (
                <button
                  type="button"
                  className="icon-btn perf-sidebar-expand-btn"
                  title="展开左侧观远 ETL 目录树"
                  onClick={() => toggleSidebar(false)}
                >
                  <PanelLeftOpen size={14} />
                </button>
              )}
              <div
                className={'tab perf-tab-overview' + (activeTab === OVERVIEW_TAB_ID ? ' on' : '')}
                title="性能分析总览（固定首标签）"
                onClick={() => openFlow(null)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setTabMenu({ target: OVERVIEW_TAB_ID, x: e.clientX, y: e.clientY })
                }}
              >
                <Gauge size={13} />
                <span className="tab-title">总览</span>
              </div>
            </div>

            <div className="sql-tab-scroll" ref={tabScrollRef}>
              {tabs.map((t) => {
                const isOn = t.flowId === activeTab
                const isBusy = Boolean(tabBusy[t.flowId])
                const tooltip = t.dirPath ? `${t.title}\n目录：${t.dirPath}\nflow_id：${t.flowId}` : `${t.title}\nflow_id：${t.flowId}`
                return (
                  <div
                    key={t.flowId}
                    className={'tab' + (isOn ? ' on' : '')}
                    onClick={() => openFlow(t.flowId)}
                    onMouseDown={(e) => {
                      if (e.button === 1) e.preventDefault()
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault()
                        closeTabs([t.flowId])
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      setTabMenu({ target: t.flowId, x: e.clientX, y: e.clientY })
                    }}
                  >
                    {isBusy ? <Loader2 size={11} className="spin" /> : <Workflow size={12} className="muted" />}
                    <span className="tab-title" title={tooltip}>
                      {t.title}
                    </span>
                    <IconButton
                      label="关闭标签页"
                      className="icon-btn tab-close"
                      onClick={(e) => {
                        e.stopPropagation()
                        closeTabs([t.flowId])
                      }}
                    >
                      <X size={12} />
                    </IconButton>
                  </div>
                )
              })}
            </div>
          </div>

          {notice && (
            <div className="perf-global-notice">
              <div className={'perf-notice ' + notice.kind}>
                <span>{notice.text}</span>
                <button type="button" className="icon-btn" style={{ width: 20, height: 20 }} onClick={() => setNotice(null)}>
                  <X size={13} />
                </button>
              </div>
            </div>
          )}

          {/* ---- Pinned Overview Dashboard ---- */}
          <main className="perf-main" hidden={activeTab !== OVERVIEW_TAB_ID}>
            <div className="perf-banner">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Gauge size={18} />
                <div>
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>观远 ETL Spark 性能分析中心</div>
                  <div style={{ fontSize: 12, opacity: 0.88 }}>
                    线上慢 ETL 巡检榜 + 目录秒级烂分快评锁定目标 → 真实规模 Spark EXPLAIN 与 SQL 行号片段诊断定位病根 → 线上只读轻探针实锤倾斜与发散。
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="btn primary"
                disabled={isSyncing}
                onClick={() => setSyncModalOpen(true)}
              >
                {isSyncing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                {isSyncing ? `预同步中 ${syncState?.done}/${syncState?.total}` : '预同步观远 ETL'}
              </button>
            </div>

            <div className="perf-kpi-grid">
              <div className="perf-kpi">
                <span className="perf-kpi-label"><Workflow size={13} />观远 ETL 总数</span>
                <span className="perf-kpi-val">{(syncState?.catalogTotalFlows ?? etlCounts.total).toLocaleString()}</span>
                <span className="perf-kpi-sub">来源于目录同步 etl_flows</span>
              </div>
              <div className="perf-kpi">
                <span className="perf-kpi-label"><CheckCircle2 size={13} />已预同步节点图</span>
                <span className="perf-kpi-val">
                  {(syncState?.syncedOkCount ?? etlCounts.synced).toLocaleString()}
                  <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--muted)', marginLeft: 6 }}>({syncCoverage}%)</span>
                </span>
                <span className="perf-kpi-sub">最近同步：{fmtTime(syncState?.lastSyncedAt)}</span>
              </div>
              <div className="perf-kpi">
                <span className="perf-kpi-label"><Activity size={13} />已完成性能分析</span>
                <span className="perf-kpi-val">{overview?.analyzedFlowCount ?? etlCounts.analyzed}</span>
                <span className="perf-kpi-sub">存在高危项 ETL：{etlCounts.highRisk} 个</span>
              </div>
              <div className="perf-kpi">
                <span className="perf-kpi-label"><Cpu size={13} />本机 Spark & UI</span>
                <span className="perf-kpi-val" style={{ fontSize: 15 }}>
                  {overview?.spark.listening ? 'HiveServer2 在线' : '未启动'} · {overview?.sparkUi.available ? 'UI 4040 在线' : 'UI 离线'}
                </span>
                <span className="perf-kpi-sub">
                  常用表快照 {overview?.spark.snapshotCount ?? 0} 张 · 隔离样本 {overview?.spark.sampleCount ?? 0} 张
                </span>
              </div>
            </div>

            <PerfOverviewHub
              active={active && activeTab === OVERVIEW_TAB_ID}
              overview={overview}
              onOpenFlow={(flowId, opts) => openFlow(flowId, opts)}
              onRefreshAll={refreshAllSummary}
              onNotice={setNotice}
            />
          </main>

          {/* ---- Opened ETL Tabs (Each Kept Mounted for State & Background Polling Isolation) ---- */}
          {tabs.map((t) => (
            <PerfEtlPane
              key={t.flowId}
              flowId={t.flowId}
              fallbackTitle={t.title}
              hidden={activeTab !== t.flowId}
              pageActive={active}
              refreshSeq={refreshSeqs[t.flowId] ?? 0}
              requestedRun={requestedRuns[t.flowId]}
              inputsChanged={inputsChanged}
              preparingIds={preparingIds}
              onPrepareInput={handlePrepareInput}
              onBatchInputsChanged={handleBatchInputsChanged}
              onOpenSampleModal={handleOpenSampleModal}
              onTabMeta={handleTabMeta}
              onDataChanged={refreshAllSummary}
            />
          ))}
        </div>
      </div>

      {/* ---- Pre-sync ETL Modal ---- */}
      {syncModalOpen && (
        <ModalBackdrop className="perf-modal-mask" onClose={() => setSyncModalOpen(false)}>
          <ModalDialog className="perf-modal" aria-label="预同步观远 ETL 信息">
            <div className="perf-modal-head">
              <span>预同步观远 ETL 信息</span>
              <button type="button" className="icon-btn" onClick={() => setSyncModalOpen(false)}><X size={14} /></button>
            </div>
            <div className="perf-modal-body">
              <div className="small muted" style={{ lineHeight: 1.55 }}>
                像「数据开发 - SQL」一样将观远 ETL 的完整节点图、SQL 配置与上游表字段元数据预同步到本地 SQLite。
                默认增量跳过已成功同步的 ETL，支持留空全量同步或只同步指定目录前缀。
              </div>
              <div className="perf-field">
                <label>观远 ETL 目录前缀（留空 = 同步全部 {syncState?.catalogTotalFlows ?? etlCounts.total} 个 ETL）</label>
                <input
                  className="perf-input"
                  value={syncPrefix}
                  onChange={(e) => setSyncPrefix(e.target.value)}
                  placeholder="留空同步全部，例如：数据仓库ETL"
                />
                <div className="perf-filter-chips" style={{ marginTop: 4 }}>
                  {PRESET_DIRS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      className={'perf-chip' + (syncPrefix === p.value ? ' on' : '')}
                      onClick={() => setSyncPrefix(p.value)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
                <input type="checkbox" checked={syncForce} onChange={(e) => setSyncForce(e.target.checked)} />
                强制重新拉取已同步过的 ETL（用于更新线上已修改的 ETL 版本）
              </label>
            </div>
            <div className="perf-modal-foot">
              <button type="button" className="btn" onClick={() => setSyncModalOpen(false)}>取消</button>
              <button type="button" className="btn primary" onClick={() => void handleStartSync()}>
                <RefreshCw size={12} />开始后台预同步
              </button>
            </div>
          </ModalDialog>
        </ModalBackdrop>
      )}

      {/* ---- Sample Input Modal ---- */}
      {sampleTarget && (
        <ModalBackdrop className="perf-modal-mask" onClose={() => setSampleTarget(null)}>
          <ModalDialog className="perf-modal" aria-label="抽样拉取输入表到隔离样本库">
            <div className="perf-modal-head">
              <span>抽样拉取输入表到隔离样本库</span>
              <button type="button" className="icon-btn" onClick={() => setSampleTarget(null)}><X size={14} /></button>
            </div>
            <div className="perf-modal-body">
              <div className="small">
                目标数据集：<b>{sampleTarget.datasetName}</b>（观远约 {fmtRows(sampleTarget.guanRowCount)} 行）
              </div>
              <div className="perf-field">
                <label>抽样行数上限（100 ~ 50,000，写入 perf_sample_db，不污染常用表）</label>
                <input
                  type="number"
                  className="perf-input"
                  min={100}
                  max={50000}
                  step={1000}
                  value={sampleLimit}
                  onChange={(e) => setSampleLimit(Number(e.target.value) || 5000)}
                />
                <div className="perf-filter-chips" style={{ marginTop: 4 }}>
                  {[2000, 5000, 10000, 20000, 50000].map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={'perf-chip' + (sampleLimit === n ? ' on' : '')}
                      onClick={() => setSampleLimit(n)}
                    >
                      {n.toLocaleString()} 行
                    </button>
                  ))}
                </div>
              </div>
              <div className="perf-field">
                <label>可选 WHERE 过滤条件（建议多表 JOIN 时填相同的业务日期范围，保证关联命中）</label>
                <input
                  className="perf-input"
                  value={sampleFilter}
                  onChange={(e) => setSampleFilter(e.target.value)}
                  placeholder="例如：order_date >= '2026-11-01' AND order_date < '2026-11-08'"
                />
              </div>
            </div>
            <div className="perf-modal-foot">
              <button type="button" className="btn" onClick={() => setSampleTarget(null)}>取消</button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  const target = sampleTarget
                  setSampleTarget(null)
                  void handlePrepareInput(target, 'sample', {
                    sampleLimit,
                    filterSql: sampleFilter,
                    forceRefresh: true,
                  })
                }}
              >
                开始抽样拉取
              </button>
            </div>
          </ModalDialog>
        </ModalBackdrop>
      )}
    </div>
  )
}
