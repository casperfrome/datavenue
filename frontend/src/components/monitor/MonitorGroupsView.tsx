import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Edit3,
  ExternalLink,
  FileCode2,
  Filter,
  FolderKanban,
  KeyRound,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type AiDashboardSummary,
  type Column,
  type DatasetHit,
  type MonitorAnomalyKind,
  type MonitorEngine,
  type MonitorGroupCheck,
  type MonitorGroupDetail,
  type MonitorGroupRun,
  type MonitorGroupSummary,
  type MonitorGroupTable,
  type MonitorModule,
  type MonitorSpecialChar,
  type MonitorStandardPk,
  type MonitorTable,
  type RatioThresholdsSettings,
} from '../../api'
import { withOwner } from '../../requests'
import { monitorGroupAiDashboardUrl, navigateToPath } from '../../route'
import DatasetPicker from '../DatasetPicker'
import { Elapsed } from '../RequestStatus'
import {
  AnomalyKindBadge,
  EngineBadge,
  HealthDonut,
  HorizontalBarChart,
  KpiCard,
  StatusBadge,
  TrendAreaChart,
  formatPct,
  formatShortTime,
  formatTime,
} from './BiCharts'
import GroupCheckModal from './GroupCheckModal'
import GroupResultModal, { type GroupResultModalRequest } from './GroupResultModal'
import { MODULE_META, MONITOR_MODULES_ORDER, summarizeRuleConfig } from './monitorMeta'
import {
  classifyRatioSeverity,
  classifySuspectedSeverity,
  formatRatioPct,
  formatRatioText,
  getMultiSourceFieldStat,
  isRatioModule,
  normalizeGlobalRatioThresholds,
  resolveAnomalyKind,
  resolveThresholds,
  severityVisual,
} from './ratioSeverity'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { GlobalRatioThresholdsModal } from './RatioThresholdControls'
import SparkWhereEditor from './SparkWhereEditor'

const FEISHU_LIKE = new Set(['FEISHU_SPREADSHEET', 'EXCEL', 'GUAN_FORM', 'CSV'])

function previewMergedFilterSql(tableFilterSql: string, groupFilterSql: string): string {
  const t = (tableFilterSql || '').trim()
  const g = (groupFilterSql || '').trim().replace(/^AND\s+/i, '').trim()
  if (t && g) return `(${t}) AND (${g})`
  return t || g
}

const MODULES_ORDER = MONITOR_MODULES_ORDER.map((key) => ({
  key,
  label: MODULE_META[key].shortTitle,
}))

export default function MonitorGroupsView({
  active = true,
  initialGroupId = null,
  resetSeq = 0,
  groups,
  tables,
  standardPks,
  specialChars,
  defaultEngine,
  ratioThresholds,
  onDataChanged,
  onGoStandardPks,
  onBusyChange,
}: {
  active?: boolean
  initialGroupId?: number | null
  resetSeq?: number
  groups: MonitorGroupSummary[]
  tables: MonitorTable[]
  standardPks: MonitorStandardPk[]
  specialChars: MonitorSpecialChar[]
  defaultEngine: MonitorEngine
  ratioThresholds?: RatioThresholdsSettings
  onDataChanged: () => Promise<void>
  onGoStandardPks: () => void
  onBusyChange?: (busyCount: number) => void
}) {
  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(initialGroupId)
  const [detail, setDetail] = useState<MonitorGroupDetail | null>(null)
  const [aiDashboards, setAiDashboards] = useState<AiDashboardSummary[]>([])
  const [aiDashMenuOpen, setAiDashMenuOpen] = useState(false)
  const [loadingAiDashboards, setLoadingAiDashboards] = useState(false)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [subTab, setSubTab] = useState<'overview' | 'config'>('overview')
  const [activeRun, setActiveRun] = useState<MonitorGroupRun | null>(null)
  const [expandedRun, setExpandedRun] = useState<MonitorGroupRun | null>(null)
  const [collapsedTables, setCollapsedTables] = useState<Record<number, boolean>>({})
  const [fieldSearch, setFieldSearch] = useState('')
  const [exportingHtml, setExportingHtml] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const aiMenuRef = useRef<HTMLDivElement | null>(null)
  const appliedInitialGroupRef = useRef<number | null>(initialGroupId)

  // Modals
  const [groupModal, setGroupModal] = useState<MonitorGroupDetail | 'new' | null>(null)
  const [addTableOpen, setAddTableOpen] = useState(false)
  const [filterModal, setFilterModal] = useState<MonitorGroupTable | null>(null)
  const [checkModal, setCheckModal] = useState<{
    groupTable: MonitorGroupTable
    module: MonitorModule
    presetField?: string
    initial: MonitorGroupCheck | null
  } | null>(null)
  const [resultModal, setResultModal] = useState<GroupResultModalRequest | null>(null)
  const [thresholdModalOpen, setThresholdModalOpen] = useState(false)
  const [exportHtmlModalOpen, setExportHtmlModalOpen] = useState(false)
  const normGlobalThresholds = useMemo(() => normalizeGlobalRatioThresholds(ratioThresholds), [ratioThresholds])

  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const loadSeqRef = useRef(0)
  const prevResetSeqRef = useRef(resetSeq)

  const openGroup = useCallback((gid: number, nextTab: 'overview' | 'config' = 'overview') => {
    setSelectedGroupId(gid)
    setSubTab(nextTab)
    setDetail((cur) => (cur?.id === gid ? cur : null))
    setExpandedRun(null)
    setCollapsedTables({})
    setFieldSearch('')
    setNotice(null)
    setError(null)
  }, [])

  const backToList = useCallback(() => {
    setSelectedGroupId(null)
    setExpandedRun(null)
    setCollapsedTables({})
    setFieldSearch('')
    setNotice(null)
    setError(null)
  }, [])

  // Return to group list when clicking the left sidebar "监控组" nav again
  useEffect(() => {
    if (prevResetSeqRef.current === resetSeq) return
    prevResetSeqRef.current = resetSeq
    setAiDashMenuOpen(false)
    backToList()
  }, [resetSeq, backToList])

  // Apply explicit ?groupId= navigation target when returning from standalone AI dashboard workbench
  useEffect(() => {
    if (initialGroupId != null && initialGroupId !== appliedInitialGroupRef.current) {
      appliedInitialGroupRef.current = initialGroupId
      openGroup(initialGroupId, 'overview')
    }
  }, [initialGroupId, openGroup])

  const loadAiDashboards = useCallback(async (gid: number) => {
    setLoadingAiDashboards(true)
    try {
      const list = await api.monitorGroupAiDashboards(gid)
      setAiDashboards(list)
    } catch {
      // Keep UI usable even if auxiliary list fails
    } finally {
      setLoadingAiDashboards(false)
    }
  }, [])

  // Close AI dashboard dropdown on outside click or Escape
  useEffect(() => {
    if (!aiDashMenuOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (aiMenuRef.current && !aiMenuRef.current.contains(e.target as Node)) {
        setAiDashMenuOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAiDashMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [aiDashMenuOpen])

  // Clear selection only if the currently viewed group no longer exists
  useEffect(() => {
    if (selectedGroupId != null && groups.length > 0 && !groups.some((g) => g.id === selectedGroupId)) {
      setSelectedGroupId(null)
      setDetail(null)
      setAiDashboards([])
    }
  }, [groups, selectedGroupId])

  const loadGroupDetail = useCallback(async (gid: number) => {
    const seq = ++loadSeqRef.current
    setLoadingDetail(true)
    try {
      const d = await api.monitorGroup(gid)
      if (seq !== loadSeqRef.current) return
      setDetail(d)
      setActiveRun((cur) => {
        if (d.activeRuns.length > 0) return d.activeRuns[0]
        if (cur && cur.groupId === gid && cur.status === 'running') return null
        return cur && cur.status === 'running' ? cur : (cur && cur.groupId === gid ? cur : null)
      })
      setError(null)
    } catch (e) {
      if (seq !== loadSeqRef.current) return
      setError(errorText(e))
    } finally {
      if (seq === loadSeqRef.current) setLoadingDetail(false)
    }
  }, [])

  useEffect(() => {
    if (active && selectedGroupId != null) {
      void loadGroupDetail(selectedGroupId)
      void loadAiDashboards(selectedGroupId)
    } else if (selectedGroupId == null) {
      setAiDashboards([])
      setAiDashMenuOpen(false)
    }
  }, [active, selectedGroupId, loadGroupDetail, loadAiDashboards])

  // Poll running group run (either active in detail or reported by groups summary)
  const listRunningId = useMemo(() => groups.find((g) => g.runningRun)?.runningRun?.id ?? null, [groups])
  const runningId = activeRun?.status === 'running' ? activeRun.id : listRunningId
  useEffect(() => {
    onBusyChange?.(runningId ? 1 : 0)
  }, [runningId, onBusyChange])

  useEffect(() => {
    if (!active || !runningId) return
    let stopped = false
    const tick = async () => {
      try {
        const latest = await withOwner({ quiet: true }, () => api.monitorGroupRun(runningId))
        if (stopped) return
        setActiveRun(latest)
        if (latest.status !== 'running') {
          await Promise.all([
            selectedGroupId != null ? loadGroupDetail(selectedGroupId) : Promise.resolve(),
            onDataChanged(),
          ])
          return
        }
      } catch {
        if (stopped) return
      }
      pollTimer.current = setTimeout(() => { void tick() }, 1200)
    }
    pollTimer.current = setTimeout(() => { void tick() }, 900)
    return () => {
      stopped = true
      clearTimeout(pollTimer.current)
    }
  }, [active, runningId, selectedGroupId, loadGroupDetail, onDataChanged])

  const triggerGroupRun = async (
    gid: number,
    req: { checkIds?: number[]; groupTableId?: number; forceRefresh?: boolean } = {},
  ) => {
    setError(null)
    setNotice(null)
    try {
      const run = await api.startMonitorGroupRun(gid, req)
      setActiveRun(run)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const exportOverviewHtml = async (g: MonitorGroupDetail, includeHistory: boolean) => {
    if (exportingHtml) return
    setExportingHtml(true)
    setError(null)
    setNotice(null)
    try {
      const { blob, filename } = await api.exportMonitorGroupOverviewHtml(g.id, 500, includeHistory)
      const url = URL.createObjectURL(blob)
      const a = Object.assign(document.createElement('a'), { href: url, download: filename })
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setNotice(`已导出监控概览离线 HTML（${includeHistory ? '含历史批次' : '不含历史批次'}）：${filename}`)
    } catch (e) {
      setError(errorText(e))
      throw e
    } finally {
      setExportingHtml(false)
    }
  }

  const removeGroup = async (g: MonitorGroupDetail) => {
    if (!window.confirm(`确定删除监控组「${g.name}」及其全部组内校验配置与历史结果？（不会删除「被监控表管理」中的基础表）`)) return
    try {
      await api.deleteMonitorGroup(g.id)
      setDetail(null)
      setSelectedGroupId(null)
      await onDataChanged()
      setNotice(`已删除监控组「${g.name}」`)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const removeGroupTable = async (gt: MonitorGroupTable) => {
    const tname = gt.table?.datasetName ?? `#${gt.tableId}`
    if (!window.confirm(`确定将表「${tname}」从当前监控组移出？（该表在组内的校验配置与结果将一并移除）`)) return
    try {
      const updated = await api.removeMonitorGroupTable(gt.groupId, gt.id)
      setDetail(updated)
      await onDataChanged()
      setNotice(`已将「${tname}」移出监控组`)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const toggleExpandRun = async (runId: number) => {
    if (expandedRun?.id === runId) {
      setExpandedRun(null)
      return
    }
    try {
      const r = await api.monitorGroupRun(runId)
      setExpandedRun(r)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const isRunning = activeRun?.status === 'running'
  const isCurrentGroupRunning = Boolean(
    activeRun && activeRun.status === 'running' && selectedGroupId != null && activeRun.groupId === selectedGroupId,
  )
  const runPct = activeRun && activeRun.totalChecks > 0
    ? Math.round((activeRun.doneChecks / activeRun.totalChecks) * 100)
    : 0
  const currentGroupSummary = useMemo(
    () => (selectedGroupId != null ? groups.find((g) => g.id === selectedGroupId) ?? null : null),
    [groups, selectedGroupId],
  )
  const visibleDetail = detail && detail.id === selectedGroupId ? detail : null

  const allCollapsed = useMemo(() => {
    if (!visibleDetail || visibleDetail.tables.length === 0) return false
    return visibleDetail.tables.every((gt) => collapsedTables[gt.id])
  }, [visibleDetail, collapsedTables])

  const toggleCollapseAll = () => {
    if (!visibleDetail) return
    const nextVal = !allCollapsed
    const map: Record<number, boolean> = {}
    visibleDetail.tables.forEach((gt) => { map[gt.id] = nextVal })
    setCollapsedTables(map)
  }

  const jumpToTableConfig = (groupTableId: number) => {
    setSubTab('config')
    setCollapsedTables((cur) => ({ ...cur, [groupTableId]: false }))
    requestAnimationFrame(() => {
      document.getElementById(`mon-gt-card-${groupTableId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  const renderGroupStatus = (g: MonitorGroupSummary) => {
    const rowRunning = Boolean(g.runningRun) || (activeRun?.status === 'running' && activeRun.groupId === g.id)
    if (rowRunning) {
      return (
        <span className="mon-badge running">
          <Loader2 size={11} className="spin" />执行中
        </span>
      )
    }
    if (g.enabledCheckCount === 0) return <span className="mon-badge pending">未配置</span>
    if (g.errorChecks > 0) return <StatusBadge status="error" />
    if (g.totalAnomalies > 0 || g.anomalyChecks > 0) return <StatusBadge status="anomaly" />
    if (g.passedChecks > 0) return <StatusBadge status="passed" />
    if ((g.suspectedChecks ?? 0) > 0) return <StatusBadge status="observed" severity="suspected" />
    if ((g.observedChecks ?? 0) > 0) return <StatusBadge status="observed" severity="ok" />
    if (g.executedCheckCount > 0) return <StatusBadge status="passed" />
    return <StatusBadge status="pending" />
  }

  return (
    <>
      {selectedGroupId == null ? (
        <>
          <div className="mon-head">
            <div className="mon-head-title">
              <h1><FolderKanban size={19} />监控组</h1>
              <span className="mon-head-sub">
                按业务主题组织多张被监控表，点击任意监控组进入查看监控概览与字段配置。
              </span>
            </div>
            <div className="mon-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setThresholdModalOpen(true)}
                title="调整异常空值 / 多源差异的全局默认严重程度阈值"
              >
                <SlidersHorizontal size={13} />阈值设置
              </button>
              <button type="button" className="btn" onClick={() => { void onDataChanged() }}>
                <RefreshCw size={13} />刷新
              </button>
              <button type="button" className="btn primary" onClick={() => setGroupModal('new')}>
                <Plus size={14} />新建监控组
              </button>
            </div>
          </div>

          {error && <div className="mon-inline-err" role="alert">{error}</div>}
          {notice && <div className="mon-inline-ok" role="status">{notice}</div>}

          {groups.length === 0 ? (
            <div className="mon-empty">
              <FolderKanban size={28} />
              <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--mon-ink)' }}>还没有创建监控组</div>
              <div className="small muted">创建一个监控组，将多张相关业务表纳管在一起，按字段统一配置多类校验并一键执行。</div>
              <button type="button" className="btn primary" onClick={() => setGroupModal('new')}>
                <Plus size={14} />新建第一个监控组
              </button>
            </div>
          ) : (
            <div className="mon-card mon-group-list-card">
              <div className="mon-table-wrap">
                <table className="mon-table mon-group-list-table">
                  <thead>
                    <tr>
                      <th>监控组</th>
                      <th style={{ width: 112 }}>状态</th>
                      <th style={{ width: 144 }}>表 / 校验项</th>
                      <th style={{ width: 100, textAlign: 'right' }}>通过率</th>
                      <th style={{ width: 116, textAlign: 'right' }}>异常行数</th>
                      <th style={{ width: 168 }}>最近更新</th>
                      <th style={{ width: 36 }} aria-label="进入" />
                    </tr>
                  </thead>
                  <tbody>
                    {groups.map((g) => {
                      const rateColor = g.healthRate == null
                        ? 'var(--mon-muted)'
                        : g.healthRate >= 0.99
                          ? 'var(--mon-ok)'
                          : g.healthRate >= 0.7
                            ? 'var(--mon-warn)'
                            : 'var(--mon-bad)'
                      const hasExecuted = g.executedCheckCount > 0
                      return (
                        <tr
                          key={g.id}
                          className={'mon-group-list-row' + (!g.enabled ? ' is-disabled' : '')}
                          tabIndex={0}
                          role="button"
                          aria-label={`进入监控组 ${g.name}`}
                          onClick={() => openGroup(g.id, 'overview')}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              openGroup(g.id, 'overview')
                            }
                          }}
                        >
                          <td>
                            <div className="mon-group-name-cell">
                              <div className="mon-group-name-line">
                                <FolderKanban size={15} className="mon-group-row-icon" />
                                <span className="mon-group-row-name">{g.name}</span>
                                {!g.enabled && <span className="tag">已停用</span>}
                              </div>
                              {g.description && (
                                <div className="mon-group-row-desc" title={g.description}>{g.description}</div>
                              )}
                            </div>
                          </td>
                          <td>{renderGroupStatus(g)}</td>
                          <td className="num">
                            <span>{g.tableCount} 表</span>
                            <span className="muted"> · {g.enabledCheckCount} 项</span>
                          </td>
                          <td className="num" style={{ textAlign: 'right', fontWeight: 600, color: rateColor }}>
                            {formatPct(g.healthRate)}
                          </td>
                          <td
                            className="num"
                            style={{
                              textAlign: 'right',
                              fontWeight: 650,
                              color: g.totalAnomalies > 0
                                ? 'var(--mon-bad)'
                                : hasExecuted
                                  ? 'var(--mon-ok)'
                                  : 'var(--mon-muted)',
                            }}
                          >
                            {hasExecuted || g.totalAnomalies > 0 ? g.totalAnomalies.toLocaleString() : '—'}
                          </td>
                          <td className="small muted">{g.lastRunAt ? formatTime(g.lastRunAt) : '尚未执行'}</td>
                          <td style={{ textAlign: 'right' }}>
                            <ChevronRight size={15} className="mon-group-row-arrow" />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          {/* Detail Top Navigation: Back Breadcrumb + Lightweight Group Switcher */}
          <div className="mon-group-nav-bar">
            <div className="mon-group-nav-left">
              <button type="button" className="btn mon-group-back-btn" onClick={backToList}>
                <ArrowLeft size={14} />
                返回监控组列表
              </button>
              <span className="mon-group-crumb-sep" aria-hidden="true">/</span>
              {groups.length > 1 ? (
                <select
                  className="mon-group-switcher"
                  aria-label="切换监控组"
                  value={selectedGroupId}
                  onChange={(e) => openGroup(Number(e.target.value), subTab)}
                >
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                      {g.totalAnomalies > 0 ? `（${g.totalAnomalies.toLocaleString()} 异常）` : `（${g.tableCount} 表）`}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="mon-group-crumb-current">{currentGroupSummary?.name ?? visibleDetail?.name ?? '监控组详情'}</span>
              )}
            </div>
            <div className="mon-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setThresholdModalOpen(true)}
                title="调整异常空值 / 多源差异的全局默认严重程度阈值"
              >
                <SlidersHorizontal size={13} />阈值设置
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void onDataChanged()
                  void loadGroupDetail(selectedGroupId)
                }}
              >
                <RefreshCw size={13} />刷新
              </button>
            </div>
          </div>

          {error && <div className="mon-inline-err" role="alert">{error}</div>}
          {notice && <div className="mon-inline-ok" role="status">{notice}</div>}

          {loadingDetail && (!detail || detail.id !== selectedGroupId) ? (
            <div className="mon-card" style={{ padding: 48, alignItems: 'center' }}>
              <Loader2 size={20} className="spin muted" />
              <div className="small muted">正在加载监控组配置与结果…</div>
            </div>
          ) : detail && detail.id === selectedGroupId ? (
            <>
              {/* Selected Group Header & Actions */}
              <div className="mon-card mon-group-header-card">
                <div className="mon-group-header-top">
                  <div className="mon-group-title-wrap">
                    <div className="mon-group-title-row">
                      <h1><FolderKanban size={18} />{detail.name}</h1>
                      <EngineBadge engine={detail.effectiveEngine} />
                      {!detail.enabled && <span className="tag">已停用</span>}
                      {detail.kpis.lastRunAt && (
                        <span className="small muted">最近更新：{formatTime(detail.kpis.lastRunAt)}</span>
                      )}
                    </div>
                    {detail.description && <div className="small muted">{detail.description}</div>}
                  </div>

                  <div className="mon-actions">
                    <div className="mon-ai-dash-menu-wrap" ref={aiMenuRef}>
                      <button
                        type="button"
                        className={'btn mon-btn-dashboard' + (aiDashMenuOpen ? ' on' : '')}
                        onClick={() => {
                          const next = !aiDashMenuOpen
                          setAiDashMenuOpen(next)
                          if (next) void loadAiDashboards(detail.id)
                        }}
                        aria-expanded={aiDashMenuOpen}
                        aria-haspopup="menu"
                      >
                        <Sparkles size={12} />
                        <span>AI 看板</span>
                        {aiDashboards.length > 0 && (
                          <span className="mon-ai-dash-count">{aiDashboards.length}</span>
                        )}
                        <ChevronDown size={12} />
                      </button>

                      {aiDashMenuOpen && (
                        <div className="mon-ai-dash-popover" role="menu">
                          <div className="mon-ai-dash-pop-head">
                            <div className="mon-ai-dash-pop-title">
                              <Sparkles size={13} />
                              <span>AI 监控看板</span>
                            </div>
                            <span className="small muted">原生 HTML / CSS / JS</span>
                          </div>

                          <div className="mon-ai-dash-pop-create">
                            <button
                              type="button"
                              className="btn primary"
                              style={{ flex: 1, justifyContent: 'center' }}
                              onClick={() => {
                                setAiDashMenuOpen(false)
                                navigateToPath(monitorGroupAiDashboardUrl(detail.id, 'new'))
                              }}
                            >
                              <Plus size={13} />
                              AI 生成监控看板
                            </button>
                            <a
                              href={monitorGroupAiDashboardUrl(detail.id, 'new')}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="btn"
                              title="在新标签页新建 AI 监控看板"
                              onClick={() => setAiDashMenuOpen(false)}
                            >
                              <ExternalLink size={12} />
                            </a>
                          </div>

                          <div className="mon-ai-dash-pop-body">
                            {loadingAiDashboards && aiDashboards.length === 0 ? (
                              <div className="mon-ai-dash-pop-empty">
                                <Loader2 size={14} className="spin muted" />
                                <span>正在加载看板列表…</span>
                              </div>
                            ) : aiDashboards.length === 0 ? (
                              <div className="mon-ai-dash-pop-empty">
                                <FileCode2 size={16} className="muted" />
                                <span>暂未生成 AI 看板，点击上方按钮按需生成</span>
                              </div>
                            ) : (
                              <>
                                {aiDashboards.some((d) => d.status === 'saved') && (
                                  <div className="mon-ai-dash-group">
                                    <div className="mon-ai-dash-group-label">已保存看板</div>
                                    {aiDashboards
                                      .filter((d) => d.status === 'saved')
                                      .map((d) => {
                                        const href = monitorGroupAiDashboardUrl(detail.id, d.id)
                                        return (
                                          <div key={d.id} className="mon-ai-dash-item">
                                            <button
                                              type="button"
                                              className="mon-ai-dash-item-main"
                                              onClick={() => {
                                                setAiDashMenuOpen(false)
                                                navigateToPath(href)
                                              }}
                                            >
                                              <div className="mon-ai-dash-item-row">
                                                <span className="mon-ai-dash-item-name" title={d.name}>{d.name}</span>
                                                <span className="mon-ai-dash-ver-pill">v{d.latestVersionNo}</span>
                                                {d.draftDirty && (
                                                  <span className="mon-ai-dash-dirty-dot" title="有未保存草稿修改">未保存</span>
                                                )}
                                              </div>
                                              <div className="mon-ai-dash-item-meta">
                                                <span>{d.lastModel === 'deepseek-v4-pro' ? 'deepseek-pro' : d.lastModel}</span>
                                                <span>·</span>
                                                <span>{formatShortTime(d.updatedAt)}</span>
                                              </div>
                                            </button>
                                            <a
                                              href={href}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="icon-btn"
                                              title="在新标签页打开"
                                              onClick={() => setAiDashMenuOpen(false)}
                                            >
                                              <ExternalLink size={12} />
                                            </a>
                                            <button
                                              type="button"
                                              className="icon-btn"
                                              title="删除看板"
                                              onClick={async (e) => {
                                                e.stopPropagation()
                                                if (!window.confirm(`确定删除 AI 看板「${d.name}」及其全部版本历史？`)) return
                                                try {
                                                  await api.deleteMonitorAiDashboard(d.id)
                                                  await loadAiDashboards(detail.id)
                                                  setNotice(`已删除 AI 看板「${d.name}」`)
                                                } catch (err) {
                                                  setError(errorText(err))
                                                }
                                              }}
                                            >
                                              <Trash2 size={12} />
                                            </button>
                                          </div>
                                        )
                                      })}
                                  </div>
                                )}

                                {aiDashboards.some((d) => d.status === 'draft') && (
                                  <div className="mon-ai-dash-group">
                                    <div className="mon-ai-dash-group-label">临时草稿（未保存版本）</div>
                                    {aiDashboards
                                      .filter((d) => d.status === 'draft')
                                      .map((d) => {
                                        const href = monitorGroupAiDashboardUrl(detail.id, d.id)
                                        return (
                                          <div key={d.id} className="mon-ai-dash-item is-draft">
                                            <button
                                              type="button"
                                              className="mon-ai-dash-item-main"
                                              onClick={() => {
                                                setAiDashMenuOpen(false)
                                                navigateToPath(href)
                                              }}
                                            >
                                              <div className="mon-ai-dash-item-row">
                                                <span className="mon-ai-dash-item-name" title={d.name}>{d.name}</span>
                                                <span className="mon-ai-dash-draft-pill">草稿</span>
                                              </div>
                                              <div className="mon-ai-dash-item-meta">
                                                <span>{d.lastModel === 'deepseek-v4-pro' ? 'deepseek-pro' : d.lastModel}</span>
                                                <span>·</span>
                                                <span>{formatShortTime(d.updatedAt)}</span>
                                              </div>
                                            </button>
                                            <a
                                              href={href}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="icon-btn"
                                              title="在新标签页继续编辑"
                                              onClick={() => setAiDashMenuOpen(false)}
                                            >
                                              <ExternalLink size={12} />
                                            </a>
                                            <button
                                              type="button"
                                              className="icon-btn"
                                              title="丢弃草稿"
                                              onClick={async (e) => {
                                                e.stopPropagation()
                                                if (!window.confirm(`确定丢弃临时草稿「${d.name}」？`)) return
                                                try {
                                                  await api.deleteMonitorAiDashboard(d.id)
                                                  await loadAiDashboards(detail.id)
                                                  setNotice(`已丢弃草稿「${d.name}」`)
                                                } catch (err) {
                                                  setError(errorText(err))
                                                }
                                              }}
                                            >
                                              <Trash2 size={12} />
                                            </button>
                                          </div>
                                        )
                                      })}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    <button type="button" className="btn" onClick={() => setGroupModal(detail)}>
                      <Edit3 size={12} />编辑组
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={isRunning || detail.kpis.enabledCheckCount === 0}
                      onClick={() => { void triggerGroupRun(detail.id, { forceRefresh: true }) }}
                      title="强制从观远重拉本地快照后再执行本组全部校验"
                    >
                      <RotateCcw size={12} />强制刷新重跑
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={isRunning || detail.kpis.enabledCheckCount === 0}
                      onClick={() => { void triggerGroupRun(detail.id) }}
                    >
                      {isCurrentGroupRunning ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                      {isCurrentGroupRunning ? '监控组执行中…' : '执行监控组'}
                    </button>
                    <button type="button" className="btn mon-btn-danger" onClick={() => { void removeGroup(detail) }} title="删除监控组">
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                {isCurrentGroupRunning && activeRun && (
                  <div className="mon-progress-bar" style={{ borderRadius: 8, border: '1px solid #bfdbfe' }} role="status">
                    <Loader2 size={14} className="spin" />
                    <span><strong>{activeRun.scopeLabel || detail.name}</strong> · {activeRun.currentStep}</span>
                    <span className="num">
                      已执行 <Elapsed startedAt={Number.isFinite(Date.parse(activeRun.startedAt)) ? Date.parse(activeRun.startedAt) : null} endedAt={null} />
                    </span>
                    <div className="mon-progress-track">
                      <div className="mon-progress-fill" style={{ width: `${Math.max(8, runPct)}%` }} />
                    </div>
                    <span className="num">{activeRun.doneChecks}/{activeRun.totalChecks}</span>
                  </div>
                )}
              </div>

              {/* High-Contrast Prominent Mode Switcher: 监控概览 / 字段配置 */}
              <div className="mon-group-mode-bar">
                <div className="mon-group-mode-switch" role="tablist" aria-label="监控组视图切换">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={subTab === 'overview'}
                    className={'mon-group-mode-btn' + (subTab === 'overview' ? ' on' : '')}
                    onClick={() => setSubTab('overview')}
                  >
                    <BarChart3 size={16} />
                    <span>监控概览</span>
                    {detail.kpis.totalAnomalies > 0 ? (
                      <span className="mon-group-mode-badge bad">{detail.kpis.totalAnomalies.toLocaleString()} 异常</span>
                    ) : detail.kpis.errorChecks > 0 ? (
                      <span className="mon-group-mode-badge warn">{detail.kpis.errorChecks} 失败</span>
                    ) : detail.kpis.passedChecks > 0 ? (
                      <span className="mon-group-mode-badge ok">✓ 通过</span>
                    ) : (detail.kpis.suspectedChecks ?? 0) > 0 ? (
                      <span className="mon-group-mode-badge">疑似 {(detail.kpis.suspectedAnomalies ?? 0).toLocaleString()}</span>
                    ) : detail.kpis.executedCheckCount > 0 ? (
                      <span className="mon-group-mode-badge ok">✓ 正常</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={subTab === 'config'}
                    className={'mon-group-mode-btn' + (subTab === 'config' ? ' on' : '')}
                    onClick={() => setSubTab('config')}
                  >
                    <SlidersHorizontal size={16} />
                    <span>字段配置</span>
                    <span className="mon-group-mode-badge">
                      {detail.tables.length} 表 · {detail.kpis.checkCount} 项
                    </span>
                  </button>
                </div>
                {subTab === 'overview' && (
                  <div className="mon-actions">
                    <button
                      type="button"
                      className="btn"
                      disabled={exportingHtml}
                      onClick={() => setExportHtmlModalOpen(true)}
                      title="导出当前监控组「监控概览」为单文件交互式离线 HTML 报告（可选择是否导出历史批次）"
                    >
                      {exportingHtml ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                      {exportingHtml ? '正在导出 HTML…' : '导出 HTML'}
                    </button>
                  </div>
                )}
              </div>

              {/* ---- Sub-Tab 1: Overview & Results ---- */}
              {subTab === 'overview' && (
                <>
                  <div className="mon-kpis">
                    <KpiCard
                      label="组内纳管表数"
                      value={detail.kpis.tableCount}
                      sub="点击表名直达字段配置"
                      tone="primary"
                      icon={<Table2 size={15} />}
                    />
                <KpiCard
                  label="启用校验项"
                  value={detail.kpis.enabledCheckCount}
                  sub={`已执行 ${detail.kpis.executedCheckCount} · 待执行 ${Math.max(0, detail.kpis.enabledCheckCount - detail.kpis.executedCheckCount)}${(detail.kpis.observedChecks ?? 0) > 0 ? ` · 疑似观察 ${detail.kpis.observedChecks}` : ''}`}
                  icon={<Activity size={15} />}
                />
                <KpiCard
                  label="组内校验通过率"
                  value={formatPct(detail.kpis.healthRate)}
                  progress={detail.kpis.healthRate}
                  sub={`通过 ${detail.kpis.passedChecks} · 异常 ${detail.kpis.anomalyChecks} · 失败 ${detail.kpis.errorChecks}${(detail.kpis.observedChecks ?? 0) > 0 ? `（疑似 ${detail.kpis.observedChecks} 不计入）` : ''}`}
                  tone={detail.kpis.healthRate == null ? undefined : detail.kpis.healthRate >= 0.99 ? 'ok' : detail.kpis.healthRate >= 0.7 ? 'warn' : 'bad'}
                  icon={<ShieldCheck size={15} />}
                />
                <KpiCard
                  label="组内明确异常行数"
                  value={detail.kpis.totalAnomalies.toLocaleString()}
                  delta={detail.kpis.deltaAnomalies}
                  sub={(detail.kpis.suspectedAnomalies ?? 0) > 0 ? `另含疑似观察 ${(detail.kpis.suspectedAnomalies ?? 0).toLocaleString()} 行（不计入）` : '汇总本组明确校验项最新异常'}
                  tone={detail.kpis.totalAnomalies === 0 ? 'ok' : 'bad'}
                  icon={<AlertTriangle size={15} />}
                />
              </div>

              {/* Group Table x 7 Modules Matrix */}
              <div className="mon-card">
                <div className="mon-card-head">
                  <h2>组内表 × 七类校验健康矩阵</h2>
                  <span className="mon-card-note">点击状态胶囊直接弹出该校验的图表、异常明细与底层 SQL</span>
                </div>
                {detail.tables.length === 0 ? (
                  <div className="mon-empty" style={{ padding: 26 }}>
                    <div>该监控组尚未添加被监控表</div>
                    <button type="button" className="btn primary" onClick={() => { setSubTab('config'); setAddTableOpen(true) }}>
                      <Plus size={14} />添加第一张监控表
                    </button>
                  </div>
                ) : (
                  <div className="mon-table-wrap">
                    <table className="mon-table">
                      <thead>
                        <tr>
                          <th>被监控表</th>
                          <th>主键</th>
                          {MODULES_ORDER.map((m) => <th key={m.key}>{m.label}</th>)}
                          <th style={{ textAlign: 'right' }}>合计异常行</th>
                          <th style={{ width: 92 }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.tables.map((gt) => {
                          const tbl = gt.table
                          return (
                            <tr key={gt.id}>
                              <td>
                                <button
                                  type="button"
                                  className="link"
                                  style={{ fontWeight: 650, textAlign: 'left' }}
                                  onClick={() => jumpToTableConfig(gt.id)}
                                  title="点击跳转到该表的字段校验配置"
                                >
                                  {tbl?.datasetName ?? `#${gt.tableId}`}
                                </button>
                                {tbl?.description && (
                                  <div className="mon-table-desc" title={tbl.description}>
                                    {tbl.description}
                                  </div>
                                )}
                                {(tbl?.filterSql || gt.filterSql) && (
                                  <div className="mon-table-filter-row">
                                    {tbl?.filterSql && (
                                      <span
                                        className="mon-filter-chip"
                                        title={`公共前置过滤：WHERE ${tbl.filterSql}`}
                                      >
                                        公共 WHERE {tbl.filterSql}
                                      </span>
                                    )}
                                    {gt.filterSql && (
                                      <span
                                        className="mon-filter-chip group"
                                        title={`本组追加过滤（AND 合并）：WHERE ${gt.filterSql}${gt.effectiveFilterSql ? `\n最终生效：WHERE ${gt.effectiveFilterSql}` : ''}`}
                                      >
                                        组内 AND {gt.filterSql}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td className="mon-pk-cell">
                                {tbl?.primaryKeys.length ? (
                                  <div className="mon-pk-stack">
                                    {tbl.primaryKeys.map((pk, idx) => (
                                      <code
                                        key={`${pk}-${idx}`}
                                        className={`mon-pk-pill mon-pk-tone-${idx % 5}`}
                                        title={pk}
                                      >
                                        {pk}
                                      </code>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="muted">—</span>
                                )}
                              </td>
                              {MODULES_ORDER.map((m) => {
                                const cell = gt.modules[m.key]
                                const cellChecks = gt.checks.filter((c) => c.enabled && c.module === m.key)
                                const defChecks = cellChecks.filter((c) => resolveAnomalyKind(c.module, c.anomalyKind, c.config) !== 'suspected')
                                const susChecks = cellChecks.filter((c) => resolveAnomalyKind(c.module, c.anomalyKind, c.config) === 'suspected')
                                const pendingCnt = Math.max(0, cell.checkCount - cell.executedCount)
                                const isRatio = isRatioModule(m.key)
                                const isSuspectedOnly = cell.status === 'observed'
                                const hasRatioDisplay = isRatio && (cell.status === 'passed' || cell.status === 'anomaly' || isSuspectedOnly) && cell.displayTotalRows != null
                                const ratioVis = hasRatioDisplay && cell.severity ? severityVisual(cell.severity) : null
                                const observedCls = isSuspectedOnly ? (cell.severity === 'suspected' ? 'sev-suspected' : 'sev-ok') : cell.status
                                const pillCls = ratioVis ? ratioVis.pillCls : observedCls
                                const ratioText = hasRatioDisplay
                                  ? formatRatioText(cell.displayAnomalyRows ?? 0, cell.displayTotalRows ?? 0, cell.displayRate)
                                  : ''
                                const hasSuspectedSub = !isSuspectedOnly && (cell.definiteCount ?? 0) > 0 && (cell.suspectedHitCount ?? 0) > 0
                                const susSubText = isRatio && cell.suspectedDisplayTotalRows != null
                                  ? `疑似 ${formatRatioPct(cell.suspectedDisplayRate)}`
                                  : `疑似 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()}`
                                const titleText = cell.status === 'none'
                                  ? '未配置此校验'
                                  : isSuspectedOnly
                                    ? `${cell.checkCount} 项疑似异常校验（已跑 ${cell.executedCount}）· ${hasRatioDisplay ? ratioText : ((cell.suspectedAnomalyRows ?? 0) > 0 ? `疑似 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()} 行` : '全部正常')}`
                                    : hasRatioDisplay
                                      ? `${cell.checkCount} 项校验（已跑 ${cell.executedCount}）· ${cell.checkCount > 1 ? '最严重明确项 ' : ''}${ratioText}${cell.lowCount ? ` · ${cell.lowCount} 项轻微` : ''}${(cell.suspectedCount ?? 0) > 0 ? ` · 含 ${cell.suspectedCount} 项疑似（命中 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()} 行）` : ''}${cell.errorCount ? ` · ${cell.errorCount} 失败` : ''}`
                                      : `${cell.checkCount} 项校验（已跑 ${cell.executedCount}）· 明确异常 ${cell.anomalyRows}${(cell.suspectedCount ?? 0) > 0 ? ` · 疑似命中 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()}` : ''}${cell.errorCount ? ` · ${cell.errorCount} 失败` : ''}`
                                return (
                                  <td key={m.key}>
                                    <div className="mon-cell-stack">
                                      <button
                                        type="button"
                                        className={`mon-cell-pill ${pillCls}`}
                                        disabled={cell.status === 'none'}
                                        onClick={() => {
                                          if (cellChecks.length === 0) return
                                          const preferPool = defChecks.length > 0 ? defChecks : cellChecks
                                          const firstInteresting =
                                            preferPool.find((c) => c.latestResult?.status === 'anomaly' || c.latestResult?.status === 'error')
                                            ?? preferPool.find((c) => c.latestResult?.severity === 'low' || c.latestResult?.severity === 'suspected')
                                            ?? preferPool[0]
                                          setResultModal({
                                            checks: cellChecks,
                                            checkId: firstInteresting.id,
                                            resultId: firstInteresting.latestResult?.resultId ?? null,
                                          })
                                        }}
                                        title={titleText}
                                      >
                                        {cell.status === 'none' && '—'}
                                        {cell.status === 'pending' && (cell.executedCount > 0 ? `${pendingCnt}/${cell.checkCount} 待跑` : `${cell.checkCount} 待跑`)}
                                        {hasRatioDisplay && ratioText}
                                        {!hasRatioDisplay && cell.status === 'passed' && '✓ 通过'}
                                        {!hasRatioDisplay && cell.status === 'anomaly' && (cell.anomalyRows > 0 ? `${cell.anomalyRows.toLocaleString()} 异常` : '空结果异常')}
                                        {!hasRatioDisplay && isSuspectedOnly && (
                                          cell.severity === 'suspected'
                                            ? ((cell.suspectedAnomalyRows ?? 0) > 0 ? `疑似 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()}` : '疑似空结果')
                                            : '✓ 正常'
                                        )}
                                        {cell.status === 'error' && '执行失败'}
                                      </button>
                                      {hasSuspectedSub && (
                                        <button
                                          type="button"
                                          className="mon-cell-pill suspected-sub"
                                          onClick={() => {
                                            const hitSus = susChecks.find((c) => (c.latestResult?.anomalyRows ?? 0) > 0 || Boolean(c.latestResult?.emptyFailed)) ?? susChecks[0]
                                            if (!hitSus) return
                                            setResultModal({
                                              checks: cellChecks,
                                              checkId: hitSus.id,
                                              resultId: hitSus.latestResult?.resultId ?? null,
                                            })
                                          }}
                                          title={`疑似异常：${cell.suspectedHitCount}/${cell.suspectedCount} 项有命中，共 ${(cell.suspectedAnomalyRows ?? 0).toLocaleString()} 行（点击直接查看疑似明细）`}
                                        >
                                          {susSubText}
                                        </button>
                                      )}
                                    </div>
                                  </td>
                                )
                              })}
                              <td
                                className="num"
                                style={{ textAlign: 'right', fontWeight: 650, color: gt.totalAnomalies > 0 ? 'var(--mon-bad)' : 'var(--mon-ok)' }}
                              >
                                {gt.totalAnomalies.toLocaleString()}
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={isRunning || gt.checks.filter((c) => c.enabled).length === 0}
                                  onClick={() => { void triggerGroupRun(detail.id, { groupTableId: gt.id }) }}
                                >
                                  <Play size={11} />跑此表
                                </button>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* 3-Column Group BI Visuals */}
              <div className="mon-grid-3">
                <div className="mon-card">
                  <div className="mon-card-head">
                    <h2>校验健康分布</h2>
                    <span className="mon-card-note">按校验项</span>
                  </div>
                  <HealthDonut
                    passed={detail.kpis.passedChecks}
                    anomaly={detail.kpis.anomalyChecks}
                    error={detail.kpis.errorChecks}
                    suspected={detail.kpis.observedChecks ?? 0}
                    pending={Math.max(0, detail.kpis.enabledCheckCount - detail.kpis.executedCheckCount)}
                  />
                </div>
                <div className="mon-card">
                  <div className="mon-card-head">
                    <h2>各校验类型异常分布</h2>
                    <span className="mon-card-note">按最新结果汇总</span>
                  </div>
                  <HorizontalBarChart
                    items={detail.byModule.map((m) => ({
                      key: m.module,
                      label: `${m.label} (${m.checkCount})`,
                      value: m.totalAnomalies,
                      color: m.totalAnomalies > 0 ? '#f43f5e' : '#10b981',
                    }))}
                  />
                </div>
                <div className="mon-card">
                  <div className="mon-card-head">
                    <h2>本组批次异常趋势</h2>
                    <span className="mon-card-note">近 {detail.trend.length} 次批次</span>
                  </div>
                  <TrendAreaChart
                    points={detail.trend.map((t) => ({
                      key: String(t.runId),
                      label: formatShortTime(t.startedAt),
                      value: t.totalAnomalies,
                      sub: t.scopeLabel,
                    }))}
                    height={186}
                  />
                </div>
              </div>

              {/* Group Run History */}
              <div className="mon-card">
                <div className="mon-card-head">
                  <h2>本组历史执行批次</h2>
                  <span className="mon-card-note">点击批次行展开各校验结果，点击「查看结果」打开明细抽屉</span>
                </div>
                {detail.runs.length === 0 ? (
                  <div className="mon-empty" style={{ padding: 20 }}>暂无历史执行记录</div>
                ) : (
                  <div className="mon-table-wrap">
                    <table className="mon-table">
                      <thead>
                        <tr>
                          <th style={{ width: 28 }} />
                          <th>批次</th>
                          <th>触发</th>
                          <th>范围</th>
                          <th>状态</th>
                          <th>校验统计（通/异/错）</th>
                          <th>总异常行</th>
                          <th>耗时</th>
                          <th>开始时间</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.runs.map((r) => {
                          const open = expandedRun?.id === r.id
                          return (
                            <Fragment key={r.id}>
                              <tr style={{ cursor: 'pointer' }} onClick={() => { void toggleExpandRun(r.id) }}>
                                <td>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</td>
                                <td className="num">#{r.id}</td>
                                <td><span className="tag">{r.triggerType === 'schedule' ? '定时' : '手动'}</span></td>
                                <td>{r.scopeLabel}</td>
                                <td>
                                  <StatusBadge
                                    status={
                                      r.status === 'running' ? 'running'
                                        : r.status === 'interrupted' ? 'interrupted'
                                          : r.status === 'failed' ? 'error'
                                            : r.status === 'partial' || r.errorChecks > 0 ? 'partial'
                                              : r.failedChecks > 0 ? 'anomaly' : 'passed'
                                    }
                                  />
                                </td>
                                <td className="num">
                                  <span style={{ color: '#15803d' }}>{r.passedChecks}</span> /{' '}
                                  <span style={{ color: '#dc2626' }}>{r.failedChecks}</span> /{' '}
                                  <span style={{ color: '#d97706' }}>{r.errorChecks}</span>
                                  {(r.observedChecks ?? 0) > 0 && (
                                    <span style={{ color: 'var(--mon-suspected-strong)' }}> · 疑 {r.observedChecks}</span>
                                  )}
                                  {' '}（共 {r.totalChecks}）
                                </td>
                                <td className="num" style={{ fontWeight: 600, color: r.totalAnomalies > 0 ? '#dc2626' : '#15803d' }}>
                                  {r.totalAnomalies.toLocaleString()}
                                </td>
                                <td className="num small muted">{r.elapsedMs != null ? `${(r.elapsedMs / 1000).toFixed(1)}s` : '—'}</td>
                                <td className="small muted">{formatTime(r.startedAt)}</td>
                              </tr>
                              {open && expandedRun?.results && (
                                <tr>
                                  <td colSpan={9} style={{ background: 'var(--bg-2)', padding: '10px 14px' }}>
                                    <table className="mon-table">
                                      <thead>
                                        <tr><th>校验项</th><th>类型</th><th>表</th><th>状态</th><th>异常 / 总行</th><th>耗时 / 错误</th><th style={{ width: 98 }}>结果</th></tr>
                                      </thead>
                                      <tbody>
                                        {expandedRun.results.map((res) => {
                                          const resKind = resolveAnomalyKind(res.module, res.anomalyKind)
                                          const isSus = resKind === 'suspected'
                                          const sev = res.status !== 'error'
                                            ? (isSus
                                              ? classifySuspectedSeverity(res.anomalyRows)
                                              : isRatioModule(res.module)
                                                ? (res.severity && res.severity !== 'error'
                                                  ? res.severity
                                                  : classifyRatioSeverity(res.anomalyRate, res.effectiveThresholds ?? normGlobalThresholds[res.module], res.anomalyRows))
                                                : null)
                                            : null
                                          const vis = sev ? severityVisual(sev) : null
                                          return (
                                            <tr key={res.id}>
                                              <td style={{ fontWeight: 600 }}>
                                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                                  <span>{res.checkName}</span>
                                                  <AnomalyKindBadge kind={resKind} module={res.module} compact />
                                                </span>
                                              </td>
                                              <td>{res.moduleLabel}</td>
                                              <td>
                                                <code className="mon-code-pill">{res.datasetName}</code>
                                                {(res.tableDescription || detail.tables.find((t) => t.tableId === res.tableId)?.table?.description) && (
                                                  <div
                                                    className="mon-table-desc"
                                                    title={res.tableDescription || detail.tables.find((t) => t.tableId === res.tableId)?.table?.description}
                                                  >
                                                    {res.tableDescription || detail.tables.find((t) => t.tableId === res.tableId)?.table?.description}
                                                  </div>
                                                )}
                                              </td>
                                              <td><StatusBadge status={res.status} severity={sev} /></td>
                                              <td className="num">
                                                {vis && (isRatioModule(res.module) || isSus) ? (
                                                  <span className={`mon-ratio-pill ${vis.miniCls}`}>
                                                    {isRatioModule(res.module)
                                                      ? formatRatioText(res.anomalyRows, res.totalRows, res.anomalyRate)
                                                      : `${res.anomalyRows.toLocaleString()} / ${res.totalRows.toLocaleString()}`}
                                                  </span>
                                                ) : (
                                                  `${res.anomalyRows.toLocaleString()} / ${res.totalRows.toLocaleString()}`
                                                )}
                                              </td>
                                              <td className="small">
                                                {res.error ? <span style={{ color: 'var(--mon-bad)' }}>{res.error}</span> : `${res.elapsedMs}ms`}
                                              </td>
                                              <td>
                                                <button
                                                  type="button"
                                                  className="btn mon-btn-dashboard"
                                                  onClick={() => {
                                                    const checkObj = detail.tables.flatMap((t) => t.checks).find((c) => c.id === res.checkId)
                                                    setResultModal({
                                                      checks: checkObj ? [checkObj] : [],
                                                      checkId: res.checkId,
                                                      resultId: res.id,
                                                    })
                                                  }}
                                                >
                                                  <BarChart3 size={11} />查看结果
                                                </button>
                                              </td>
                                            </tr>
                                          )
                                        })}
                                      </tbody>
                                    </table>
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}

          {/* ---- Sub-Tab 2: Multi-Table x Field x Validation Matrix ---- */}
          {subTab === 'config' && (
            <>
              <div className="mon-filters">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 200 }}>
                  <Search size={13} className="muted" />
                  <input
                    type="text"
                    value={fieldSearch}
                    onChange={(e) => setFieldSearch(e.target.value)}
                    placeholder="按表名或字段名筛选…"
                    style={{ maxWidth: 280 }}
                  />
                  {fieldSearch && (
                    <button type="button" className="link" onClick={() => setFieldSearch('')}>清空</button>
                  )}
                </div>
                {detail.tables.length > 0 && (
                  <button type="button" className="btn" onClick={toggleCollapseAll}>
                    {allCollapsed ? '展开全部表' : '收起全部表'}
                  </button>
                )}
                <button type="button" className="btn primary" onClick={() => setAddTableOpen(true)}>
                  <Plus size={13} />添加监控表
                </button>
              </div>

              {detail.tables.length === 0 ? (
                <div className="mon-empty">
                  <Table2 size={26} />
                  <div>当前监控组内还没有添加表</div>
                  <div className="small muted">可从「被监控表管理」选择已有表，或直接检索观远目录快捷添加。</div>
                  <button type="button" className="btn primary" onClick={() => setAddTableOpen(true)}>
                    <Plus size={14} />添加第一张监控表
                  </button>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {detail.tables.map((gt) => (
                    <GroupTableCard
                      key={gt.id}
                      groupId={detail.id}
                      groupTable={gt}
                      ratioThresholds={ratioThresholds}
                      collapsed={Boolean(collapsedTables[gt.id])}
                      fieldSearch={fieldSearch}
                      running={isRunning}
                      onToggleCollapse={() => setCollapsedTables((cur) => ({ ...cur, [gt.id]: !cur[gt.id] }))}
                      onEditFilter={() => setFilterModal(gt)}
                      onRunTable={() => { void triggerGroupRun(detail.id, { groupTableId: gt.id }) }}
                      onRemoveTable={() => { void removeGroupTable(gt) }}
                      onOpenCheckModal={(module, initial, presetField) => setCheckModal({ groupTable: gt, module, initial, presetField })}
                      onDeleteCheck={async (check) => {
                        if (!window.confirm(`确定移除校验项「${check.name}」？`)) return
                        try {
                          const updated = await api.deleteMonitorGroupCheck(check.id)
                          setDetail(updated)
                          await onDataChanged()
                        } catch (e) {
                          setError(errorText(e))
                        }
                      }}
                      onOpenResult={(req) => setResultModal(req)}
                      onSavedDetail={async (updated) => {
                        setDetail(updated)
                        await onDataChanged()
                      }}
                      onError={setError}
                    />
                  ))}
                </div>
              )}
            </>
          )}
            </>
          ) : null}
        </>
      )}

      {/* Create / Edit Group Modal */}
      {groupModal && (
        <GroupFormModal
          initial={groupModal === 'new' ? null : groupModal}
          defaultEngine={defaultEngine}
          onSaved={async (saved) => {
            const isNew = groupModal === 'new'
            setGroupModal(null)
            setSelectedGroupId(saved.id)
            setDetail(saved)
            if (isNew) {
              setSubTab('config')
              setExpandedRun(null)
              setCollapsedTables({})
              setFieldSearch('')
            }
            await onDataChanged()
            setNotice(isNew ? `已创建监控组「${saved.name}」` : `已更新监控组「${saved.name}」`)
          }}
          onClose={() => setGroupModal(null)}
        />
      )}

      {/* Add Table to Group Modal */}
      {addTableOpen && detail && (
        <AddGroupTableModal
          groupId={detail.id}
          existingTableIds={new Set(detail.tables.map((t) => t.tableId))}
          tables={tables}
          onAdded={async (updated) => {
            setAddTableOpen(false)
            setDetail(updated)
            await onDataChanged()
            setNotice('已添加监控表到当前监控组')
          }}
          onClose={() => setAddTableOpen(false)}
        />
      )}

      {/* Edit Group Table Pre-Filter Modal */}
      {filterModal && detail && (
        <GroupTableFilterModal
          groupId={detail.id}
          groupTable={filterModal}
          onSaved={async (updated) => {
            setFilterModal(null)
            setDetail(updated)
            await onDataChanged()
            setNotice(`已更新表「${filterModal.table?.datasetName ?? `#${filterModal.tableId}`}」的组内前置过滤条件`)
          }}
          onClose={() => setFilterModal(null)}
        />
      )}

      {/* Create / Edit Group Check Modal */}
      {checkModal && detail && checkModal.groupTable.table && (
        <GroupCheckModal
          groupId={detail.id}
          groupTableId={checkModal.groupTable.id}
          groupFilterSql={checkModal.groupTable.filterSql}
          table={checkModal.groupTable.table}
          module={checkModal.module}
          presetField={checkModal.presetField}
          initial={checkModal.initial}
          standardPks={standardPks}
          specialChars={specialChars}
          defaultEngine={detail.effectiveEngine}
          globalThresholds={ratioThresholds}
          onSaved={async (updated) => {
            setCheckModal(null)
            setDetail(updated)
            await onDataChanged()
          }}
          onClose={() => setCheckModal(null)}
          onGoStandardPks={onGoStandardPks}
        />
      )}

      {/* Group Result Drawer/Modal */}
      {resultModal && (
        <GroupResultModal
          request={resultModal}
          specialChars={specialChars}
          running={isRunning}
          onTriggerRunCheck={async (gid, checkId) => {
            await triggerGroupRun(gid, { checkIds: [checkId] })
          }}
          onClose={() => setResultModal(null)}
        />
      )}

      {thresholdModalOpen && (
        <GlobalRatioThresholdsModal
          thresholds={ratioThresholds}
          onSaved={async () => {
            await onDataChanged()
            if (selectedGroupId != null) await loadGroupDetail(selectedGroupId)
          }}
          onClose={() => setThresholdModalOpen(false)}
        />
      )}

      {exportHtmlModalOpen && detail && (
        <ExportGroupHtmlModal
          group={detail}
          exporting={exportingHtml}
          onConfirm={async (includeHistory) => {
            await exportOverviewHtml(detail, includeHistory)
            setExportHtmlModalOpen(false)
          }}
          onClose={() => {
            if (!exportingHtml) setExportHtmlModalOpen(false)
          }}
        />
      )}
    </>
  )
}

function GroupTableCard({
  groupId,
  groupTable,
  ratioThresholds,
  collapsed,
  fieldSearch,
  running,
  onToggleCollapse,
  onEditFilter,
  onRunTable,
  onRemoveTable,
  onOpenCheckModal,
  onDeleteCheck,
  onOpenResult,
  onSavedDetail,
  onError,
}: {
  groupId: number
  groupTable: MonitorGroupTable
  ratioThresholds?: RatioThresholdsSettings
  collapsed: boolean
  fieldSearch: string
  running: boolean
  onToggleCollapse: () => void
  onEditFilter: () => void
  onRunTable: () => void
  onRemoveTable: () => void
  onOpenCheckModal: (module: MonitorModule, initial: MonitorGroupCheck | null, presetField?: string) => void
  onDeleteCheck: (check: MonitorGroupCheck) => Promise<void>
  onOpenResult: (req: GroupResultModalRequest) => void
  onSavedDetail: (detail: MonitorGroupDetail) => Promise<void>
  onError: (msg: string | null) => void
}) {
  const tbl = groupTable.table
  const columns = tbl?.columns ?? []
  const pkCheck = useMemo(() => groupTable.checks.find((c) => c.module === 'primary_key') ?? null, [groupTable.checks])
  const customChecks = useMemo(() => groupTable.checks.filter((c) => c.module === 'custom_sql'), [groupTable.checks])
  const fmtChecks = useMemo(
    () => groupTable.checks.filter((c) => c.module === 'format_spec'),
    [groupTable.checks],
  )
  const missChecks = useMemo(
    () => groupTable.checks.filter((c) => c.module === 'missing_value'),
    [groupTable.checks],
  )
  const fmtDefCheck = useMemo(
    () => fmtChecks.find((c) => resolveAnomalyKind(c.module, c.anomalyKind, c.config) === 'definite') ?? null,
    [fmtChecks],
  )
  const fmtSusCheck = useMemo(
    () => fmtChecks.find((c) => resolveAnomalyKind(c.module, c.anomalyKind, c.config) === 'suspected') ?? null,
    [fmtChecks],
  )
  const missDefCheck = useMemo(
    () => missChecks.find((c) => resolveAnomalyKind(c.module, c.anomalyKind, c.config) === 'definite') ?? null,
    [missChecks],
  )
  const missSusCheck = useMemo(
    () => missChecks.find((c) => resolveAnomalyKind(c.module, c.anomalyKind, c.config) === 'suspected') ?? null,
    [missChecks],
  )

  const savedFmtKinds = useMemo<Record<string, MonitorAnomalyKind>>(() => {
    const out: Record<string, MonitorAnomalyKind> = {}
    for (const chk of fmtChecks) {
      if (!chk.enabled) continue
      const k = resolveAnomalyKind(chk.module, chk.anomalyKind, chk.config)
      const flds = (chk.config.selectedFields as string[] | undefined) ?? []
      for (const f of flds) out[f] = k
    }
    return out
  }, [fmtChecks])

  const savedMissKinds = useMemo<Record<string, MonitorAnomalyKind>>(() => {
    const out: Record<string, MonitorAnomalyKind> = {}
    for (const chk of missChecks) {
      if (!chk.enabled) continue
      const k = resolveAnomalyKind(chk.module, chk.anomalyKind, chk.config)
      const flds = (chk.config.selectedFields as string[] | undefined) ?? []
      for (const f of flds) out[f] = k
    }
    return out
  }, [missChecks])

  const [fmtDraft, setFmtDraft] = useState<Record<string, MonitorAnomalyKind>>(savedFmtKinds)
  const [missDraft, setMissDraft] = useState<Record<string, MonitorAnomalyKind>>(savedMissKinds)
  const [savingBatch, setSavingBatch] = useState(false)

  useEffect(() => {
    setFmtDraft(savedFmtKinds)
  }, [savedFmtKinds])

  useEffect(() => {
    setMissDraft(savedMissKinds)
  }, [savedMissKinds])

  const sameKindMap = (a: Record<string, MonitorAnomalyKind>, b: Record<string, MonitorAnomalyKind>) => {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    return ka.length === kb.length && ka.every((k) => a[k] === b[k])
  }
  const batchDirty = !sameKindMap(fmtDraft, savedFmtKinds) || !sameKindMap(missDraft, savedMissKinds)

  const setFmtField = (col: string, next: MonitorAnomalyKind | '') => {
    setFmtDraft((cur) => {
      const copy = { ...cur }
      if (!next) delete copy[col]
      else copy[col] = next
      return copy
    })
  }
  const setMissField = (col: string, next: MonitorAnomalyKind | '') => {
    setMissDraft((cur) => {
      const copy = { ...cur }
      if (!next) delete copy[col]
      else copy[col] = next
      return copy
    })
  }

  const allColNames = useMemo(() => columns.map((c) => c.name), [columns])
  const allFmtDef = allColNames.length > 0 && allColNames.every((n) => fmtDraft[n] === 'definite')
  const allFmtSus = allColNames.length > 0 && allColNames.every((n) => fmtDraft[n] === 'suspected')
  const allMissDef = allColNames.length > 0 && allColNames.every((n) => missDraft[n] === 'definite')
  const allMissSus = allColNames.length > 0 && allColNames.every((n) => missDraft[n] === 'suspected')

  const fmtDefCount = Object.values(fmtDraft).filter((v) => v === 'definite').length
  const fmtSusCount = Object.values(fmtDraft).filter((v) => v === 'suspected').length
  const missDefCount = Object.values(missDraft).filter((v) => v === 'definite').length
  const missSusCount = Object.values(missDraft).filter((v) => v === 'suspected').length

  const setAllKind = (
    setter: React.Dispatch<React.SetStateAction<Record<string, MonitorAnomalyKind>>>,
    kind: MonitorAnomalyKind | '',
  ) => {
    if (!kind) {
      setter({})
      return
    }
    const next: Record<string, MonitorAnomalyKind> = {}
    for (const n of allColNames) next[n] = kind
    setter(next)
  }

  const saveBatch = async () => {
    setSavingBatch(true)
    onError(null)
    try {
      const fmtDef = allColNames.filter((n) => fmtDraft[n] === 'definite')
      const fmtSus = allColNames.filter((n) => fmtDraft[n] === 'suspected')
      const missDef = allColNames.filter((n) => missDraft[n] === 'definite')
      const missSus = allColNames.filter((n) => missDraft[n] === 'suspected')
      const updated = await api.saveMonitorGroupBatchFields(groupId, groupTable.id, {
        formatSpec: { definiteFields: fmtDef, suspectedFields: fmtSus },
        missingValue: { definiteFields: missDef, suspectedFields: missSus },
      })
      await onSavedDetail(updated)
    } catch (e) {
      onError(errorText(e))
    } finally {
      setSavingBatch(false)
    }
  }

  const q = fieldSearch.trim().toLocaleLowerCase()
  const tableMatches = !q || (tbl?.datasetName ?? '').toLocaleLowerCase().includes(q)
  const visibleColumns = useMemo(() => {
    if (!q || tableMatches) return columns
    return columns.filter((c) => c.name.toLocaleLowerCase().includes(q) || (c.comment || '').toLocaleLowerCase().includes(q))
  }, [columns, q, tableMatches])

  if (q && !tableMatches && visibleColumns.length === 0) return null

  const pkSet = new Set(tbl?.primaryKeys ?? [])
  const icByField = new Map<string, MonitorGroupCheck[]>()
  const clByField = new Map<string, MonitorGroupCheck[]>()
  const msByField = new Map<string, MonitorGroupCheck[]>()
  for (const c of groupTable.checks) {
    if (c.module === 'invalid_code') {
      const rawMap = (c.config.fieldMapping ?? c.standardPk?.fieldMapping) as Record<string, string> | undefined
      const fields = rawMap && typeof rawMap === 'object' ? Object.keys(rawMap).filter(Boolean) : []
      const targets = fields.length > 0 ? fields : (c.fieldName ? [c.fieldName] : [])
      for (const f of targets) {
        icByField.set(f, [...(icByField.get(f) ?? []), c])
      }
    } else if (c.module === 'content_logic') {
      const f = String(c.config.field || c.fieldName || '')
      if (f) clByField.set(f, [...(clByField.get(f) ?? []), c])
    } else if (c.module === 'multi_source_diff') {
      const maps = (c.config.fieldMappings as { sourceField: string }[] | undefined) ?? []
      const fields = maps.length > 0 ? maps.map((m) => m.sourceField) : (c.fieldName ? [c.fieldName] : [])
      for (const f of fields) {
        if (f) msByField.set(f, [...(msByField.get(f) ?? []), c])
      }
    }
  }

  return (
    <section id={`mon-gt-card-${groupTable.id}`} className="mon-card mon-gt-card">
      <div className="mon-gt-head">
        <button type="button" className="icon-btn" onClick={onToggleCollapse} aria-label={collapsed ? '展开表' : '收起表'}>
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
        </button>
        <Database size={14} className="icon-ds" style={{ flex: 'none' }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 200 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 14 }}>{tbl?.datasetName ?? `表 #${groupTable.tableId}`}</strong>
            {tbl?.primaryKeys.length ? (
              <span className="tag" style={{ background: '#eff6ff', color: '#1d4ed8', fontFamily: 'var(--mono)' }}>
                <KeyRound size={10} style={{ marginRight: 3, verticalAlign: '-1px' }} />
                {tbl.primaryKeys.join(' + ')}
              </span>
            ) : (
              <span className="tag" style={{ background: '#fef3c7', color: '#92400e' }}>未设主键</span>
            )}
            <span className="small muted">{columns.length} 字段 · {groupTable.checks.filter((c) => c.enabled).length} 项启用校验</span>
            {groupTable.totalAnomalies > 0 ? (
              <span className="mon-badge anomaly">{groupTable.totalAnomalies.toLocaleString()} 异常</span>
            ) : groupTable.checks.some((c) => c.latestResult?.status === 'passed') ? (
              <span className="mon-badge passed">✓ 通过</span>
            ) : (groupTable.suspectedAnomalies ?? 0) > 0 ? (
              <span className="mon-badge suspected">疑似 {(groupTable.suspectedAnomalies ?? 0).toLocaleString()}</span>
            ) : groupTable.checks.some((c) => c.latestResult?.status === 'observed') ? (
              <span className="mon-badge passed">✓ 正常</span>
            ) : null}
          </div>
          {tbl?.description && (
            <div className="mon-table-desc" style={{ maxWidth: 'none' }} title={tbl.description}>
              {tbl.description}
            </div>
          )}
          {tbl && (
            <div className="mon-gt-meta-row">
              <span className="small muted">{tbl.ignoreBlankRows ? '自动忽略全空行' : '保留原表全量行'}</span>
              {tbl.filterSql && (
                <span className="mon-filter-chip" title={`被监控表公共前置过滤：WHERE ${tbl.filterSql}`}>
                  公共 WHERE {tbl.filterSql}
                </span>
              )}
              {groupTable.filterSql && (
                <button
                  type="button"
                  className="mon-filter-chip group clickable"
                  onClick={onEditFilter}
                  title={`本组追加过滤（AND 合并）：WHERE ${groupTable.filterSql}${groupTable.effectiveFilterSql ? `\n最终生效：WHERE ${groupTable.effectiveFilterSql}` : ''}\n点击修改`}
                >
                  <Filter size={10} />
                  组内 AND {groupTable.filterSql}
                </button>
              )}
            </div>
          )}
        </div>
        <div className="mon-actions">
          <button
            type="button"
            className={'btn' + (groupTable.filterSql ? ' mon-btn-filter-active' : '')}
            onClick={onEditFilter}
            title="配置仅对当前监控组生效的前置过滤条件（与公共过滤以 AND 合并）"
          >
            <Filter size={11} />{groupTable.filterSql ? '组内过滤（已设）' : '组内过滤'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={running || groupTable.checks.filter((c) => c.enabled).length === 0}
            onClick={onRunTable}
          >
            <Play size={11} />仅执行此表
          </button>
          <button type="button" className="btn mon-btn-danger" onClick={onRemoveTable} title="从当前监控组移出">
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      {!collapsed && tbl && (
        <>
          {/* Primary Key Check Bar */}
          <div className="mon-gt-pk-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 1 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600, fontSize: 12.5 }}>
                <KeyRound size={13} style={{ color: 'var(--mon-primary)' }} />
                主键重复：
              </span>
              {pkCheck ? (
                <>
                  <span className="small">{summarizeRuleConfig(pkCheck)}</span>
                  {pkCheck.latestResult && (
                    <button
                      type="button"
                      className={`mon-cell-pill ${pkCheck.latestResult.status}`}
                      onClick={() => onOpenResult({ checks: [pkCheck], checkId: pkCheck.id, resultId: pkCheck.latestResult?.resultId ?? null })}
                    >
                      {pkCheck.latestResult.status === 'passed'
                        ? '✓ 通过'
                        : pkCheck.latestResult.status === 'anomaly'
                          ? `${pkCheck.latestResult.anomalyRows.toLocaleString()} 异常`
                          : '执行失败'}
                    </button>
                  )}
                </>
              ) : (
                <span className="small muted">未启用（点击右侧配置非空主键判重；标准编码校验请在下方字段矩阵「异常编码」列配置）</span>
              )}
            </div>
            <div className="mon-actions">
              <button
                type="button"
                className="btn"
                disabled={tbl.primaryKeys.length === 0}
                onClick={() => onOpenCheckModal('primary_key', pkCheck)}
              >
                <Settings2 size={11} />{pkCheck ? '配置主键重复' : '启用主键重复'}
              </button>
              {pkCheck && (
                <button type="button" className="btn mon-btn-danger" onClick={() => { void onDeleteCheck(pkCheck) }} title="移除主键重复校验">
                  <Trash2 size={11} />
                </button>
              )}
            </div>
          </div>

          {/* Custom SQL Checks Bar (Table-level, supports multiple checks per table) */}
          <div className="mon-gt-custom-bar">
            <div className="mon-gt-custom-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 1 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600, fontSize: 12.5 }}>
                  <FileCode2 size={13} style={{ color: 'var(--mon-primary)' }} />
                  自定义校验：
                </span>
                {customChecks.length === 0 ? (
                  <span className="small muted">未配置（点击右侧新增表级/跨表自定义 Spark SQL 与行级通过条件校验）</span>
                ) : (
                  <span className="small muted">共 {customChecks.length} 项表级自定义 SQL 校验</span>
                )}
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => onOpenCheckModal('custom_sql', null)}
              >
                <Plus size={11} />添加自定义校验
              </button>
            </div>
            {customChecks.length > 0 && (
              <div className="mon-gt-custom-list">
                {customChecks.map((chk) => {
                  const lr = chk.latestResult
                  const ck = resolveAnomalyKind(chk.module, chk.anomalyKind, chk.config)
                  const isSus = ck === 'suspected'
                  const pillCls = !lr
                    ? 'pending'
                    : lr.status === 'observed'
                      ? (lr.severity === 'suspected' ? 'sev-suspected' : 'sev-ok')
                      : lr.status
                  const pillText = !lr
                    ? '待跑'
                    : lr.status === 'error'
                      ? '执行失败'
                      : lr.status === 'passed'
                        ? '✓ 通过'
                        : lr.status === 'observed'
                          ? (lr.anomalyRows > 0 ? `疑似 ${lr.anomalyRows.toLocaleString()}` : lr.emptyFailed ? '疑似空结果' : '✓ 正常')
                          : (lr.anomalyRows > 0 ? `${lr.anomalyRows.toLocaleString()} 异常` : '空结果异常')
                  return (
                    <div key={chk.id} className={'mon-gt-custom-item' + (!chk.enabled ? ' disabled' : '')}>
                      <AnomalyKindBadge kind={ck} module={chk.module} compact />
                      <button
                        type="button"
                        className="mon-matrix-rule-label"
                        style={{ fontWeight: 600 }}
                        onClick={() => onOpenCheckModal('custom_sql', chk)}
                        title={String(chk.config.customSql || chk.name)}
                      >
                        {chk.name}
                      </button>
                      {!chk.enabled && <span className="tag">已停用</span>}
                      <span className="small muted mon-gt-custom-summary" title={summarizeRuleConfig(chk)}>
                        {summarizeRuleConfig(chk)}
                      </span>
                      <div className="mon-actions" style={{ marginLeft: 'auto', flex: 'none' }}>
                        {lr ? (
                          <button
                            type="button"
                            className={`mon-cell-pill ${pillCls}`}
                            onClick={() => onOpenResult({ checks: customChecks, checkId: chk.id, resultId: lr.resultId })}
                            title={lr.error || (isSus ? '点击查看疑似明细' : '点击查看校验结果与明细')}
                          >
                            {pillText}
                          </button>
                        ) : (
                          <span className="small muted">未执行</span>
                        )}
                        <button
                          type="button"
                          className="btn"
                          onClick={() => onOpenCheckModal('custom_sql', chk)}
                          title="编辑该自定义校验"
                        >
                          <Edit3 size={11} />
                        </button>
                        <button
                          type="button"
                          className="btn mon-btn-danger"
                          onClick={() => { void onDeleteCheck(chk) }}
                          title="删除该自定义校验"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Unsaved Batch Selection Notice */}
          {batchDirty && (
            <div className="mon-gt-dirty-bar" role="status">
              <span>
                「填写规范 / 异常空值」有未保存修改（规范：明确 {fmtDefCount} / 疑似 {fmtSusCount} 列；异常空值：明确 {missDefCount} / 疑似 {missSusCount} 列）
              </span>
              <div className="mon-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={savingBatch}
                  onClick={() => { setFmtDraft(savedFmtKinds); setMissDraft(savedMissKinds) }}
                >
                  <Undo2 size={11} />撤销
                </button>
                <button type="button" className="btn primary" disabled={savingBatch} onClick={() => { void saveBatch() }}>
                  {savingBatch ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
                  保存配置修改
                </button>
              </div>
            </div>
          )}

          {/* Field x Validation Matrix */}
          <div className="mon-table-wrap">
            <table className="mon-table mon-matrix-table">
              <thead>
                <tr>
                  <th style={{ minWidth: 170 }}>字段名 / 类型</th>
                  <th style={{ width: 84 }}>是否主键</th>
                  <th style={{ minWidth: 205 }}>
                    <div className="mon-matrix-th-stack">
                      <div className="mon-matrix-th">
                        <span style={{ fontWeight: 600 }}>填写规范</span>
                        {fmtDefCheck && (
                          <button
                            type="button"
                            className="mon-th-gear-btn"
                            title="配置「明确异常」填写规范的字符集与引擎"
                            onClick={() => onOpenCheckModal('format_spec', fmtDefCheck)}
                          >
                            <Settings2 size={10} />{fmtSusCheck ? '明确' : ''}
                          </button>
                        )}
                        {fmtSusCheck && (
                          <button
                            type="button"
                            className="mon-th-gear-btn"
                            title="配置「疑似异常」填写规范的字符集与引擎"
                            onClick={() => onOpenCheckModal('format_spec', fmtSusCheck)}
                          >
                            <Settings2 size={10} />{fmtDefCheck ? '疑似' : ''}
                          </button>
                        )}
                      </div>
                      <div className="mon-matrix-th-actions">
                        <button
                          type="button"
                          className={'mon-th-mini-btn definite' + (allFmtDef ? ' active' : '')}
                          onClick={() => setAllKind(setFmtDraft, 'definite')}
                        >
                          全明确
                        </button>
                        <button
                          type="button"
                          className={'mon-th-mini-btn suspected' + (allFmtSus ? ' active' : '')}
                          onClick={() => setAllKind(setFmtDraft, 'suspected')}
                        >
                          全疑似
                        </button>
                        {(fmtDefCount > 0 || fmtSusCount > 0) && (
                          <button type="button" className="mon-th-mini-btn" onClick={() => setAllKind(setFmtDraft, '')}>
                            清空
                          </button>
                        )}
                      </div>
                    </div>
                  </th>
                  <th style={{ minWidth: 225 }}>
                    <div className="mon-matrix-th-stack">
                      <div className="mon-matrix-th">
                        <span style={{ fontWeight: 600 }}>异常空值</span>
                        {missDefCheck && (
                          <button
                            type="button"
                            className="mon-th-gear-btn"
                            title="配置「明确异常」异常空值的清洗规则、比例阈值与引擎"
                            onClick={() => onOpenCheckModal('missing_value', missDefCheck)}
                          >
                            <Settings2 size={10} />{missSusCheck ? '明确' : ''}
                          </button>
                        )}
                        {missSusCheck && (
                          <button
                            type="button"
                            className="mon-th-gear-btn"
                            title="配置「疑似异常」异常空值的清洗规则与引擎"
                            onClick={() => onOpenCheckModal('missing_value', missSusCheck)}
                          >
                            <Settings2 size={10} />{missDefCheck ? '疑似' : ''}
                          </button>
                        )}
                      </div>
                      <div className="mon-matrix-th-actions">
                        <button
                          type="button"
                          className={'mon-th-mini-btn definite' + (allMissDef ? ' active' : '')}
                          onClick={() => setAllKind(setMissDraft, 'definite')}
                        >
                          全明确
                        </button>
                        <button
                          type="button"
                          className={'mon-th-mini-btn suspected' + (allMissSus ? ' active' : '')}
                          onClick={() => setAllKind(setMissDraft, 'suspected')}
                        >
                          全疑似
                        </button>
                        {(missDefCount > 0 || missSusCount > 0) && (
                          <button type="button" className="mon-th-mini-btn" onClick={() => setAllKind(setMissDraft, '')}>
                            清空
                          </button>
                        )}
                      </div>
                    </div>
                  </th>
                  <th style={{ minWidth: 195 }}>异常编码</th>
                  <th style={{ minWidth: 190 }}>内容逻辑</th>
                  <th style={{ minWidth: 210 }}>多源差异</th>
                </tr>
              </thead>
              <tbody>
                {visibleColumns.map((col) => {
                  const isPk = pkSet.has(col.name)
                  const pkOrder = tbl.primaryKeys.indexOf(col.name)
                  const fStat = groupTable.fieldStats[col.name]
                  const fmtKind = fmtDraft[col.name] ?? ''
                  const missKind = missDraft[col.name] ?? ''
                  const fmtMatchedCheck = fStat?.formatSpecCheckId != null
                    ? fmtChecks.find((c) => c.id === fStat.formatSpecCheckId) ?? null
                    : null
                  const missMatchedCheck = fStat?.missingCheckId != null
                    ? missChecks.find((c) => c.id === fStat.missingCheckId) ?? null
                    : null
                  const icList = icByField.get(col.name) ?? []
                  const clList = clByField.get(col.name) ?? []
                  const msList = msByField.get(col.name) ?? []
                  return (
                    <tr key={col.name}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontWeight: isPk ? 650 : 500 }} title={col.comment || undefined}>{col.name}</span>
                          <span className="small muted" style={{ fontFamily: 'var(--mono)', fontSize: 10.5 }}>{col.type}</span>
                        </div>
                      </td>
                      <td>
                        {isPk ? (
                          <span className="tag" style={{ background: '#eff6ff', color: '#1d4ed8' }}>
                            {tbl.primaryKeys.length > 1 ? `主键 ${pkOrder + 1}` : '主键'}
                          </span>
                        ) : (
                          <span className="small muted">否</span>
                        )}
                      </td>
                      <td>
                        <div className="mon-matrix-cell-inline">
                          <div className="mon-tri-seg" role="group" aria-label={`${col.name} 填写规范`}>
                            <button
                              type="button"
                              className={!fmtKind ? 'on off' : ''}
                              onClick={() => setFmtField(col.name, '')}
                            >
                              关
                            </button>
                            <button
                              type="button"
                              className={fmtKind === 'definite' ? 'on definite' : ''}
                              onClick={() => setFmtField(col.name, 'definite')}
                            >
                              明确
                            </button>
                            <button
                              type="button"
                              className={fmtKind === 'suspected' ? 'on suspected' : ''}
                              onClick={() => setFmtField(col.name, 'suspected')}
                            >
                              疑似
                            </button>
                          </div>
                          {fmtKind && fmtMatchedCheck && fStat?.formatSpecResultId != null && (() => {
                            const hits = fStat.formatSpecHits ?? 0
                            const effFmtKind = fStat.formatSpecKind ?? fmtKind
                            const cls = hits > 0 ? (effFmtKind === 'suspected' ? 'suspected' : 'bad') : 'ok'
                            return (
                              <button
                                type="button"
                                className={`mon-mini-stat ${cls}`}
                                onClick={() => onOpenResult({
                                  checks: [fmtMatchedCheck],
                                  checkId: fmtMatchedCheck.id,
                                  resultId: fStat.formatSpecResultId,
                                  initialFilter: hits > 0
                                    ? { source: 'primary', label: '字段名', key: col.name }
                                    : null,
                                })}
                                title={effFmtKind === 'suspected'
                                  ? '疑似异常 · 点击查看该字段的填写规范命中明细'
                                  : '点击查看该字段的填写规范命中明细'}
                              >
                                {hits > 0 ? `${hits} 命中` : '✓ 0'}
                              </button>
                            )
                          })()}
                        </div>
                      </td>
                      <td>
                        <div className="mon-matrix-cell-inline">
                          <div className="mon-tri-seg" role="group" aria-label={`${col.name} 异常空值`}>
                            <button
                              type="button"
                              className={!missKind ? 'on off' : ''}
                              onClick={() => setMissField(col.name, '')}
                            >
                              关
                            </button>
                            <button
                              type="button"
                              className={missKind === 'definite' ? 'on definite' : ''}
                              onClick={() => setMissField(col.name, 'definite')}
                            >
                              明确
                            </button>
                            <button
                              type="button"
                              className={missKind === 'suspected' ? 'on suspected' : ''}
                              onClick={() => setMissField(col.name, 'suspected')}
                            >
                              疑似
                            </button>
                          </div>
                          {missKind && missMatchedCheck && fStat?.missingResultId != null && (() => {
                            const missCnt = fStat.missingCount ?? 0
                            const missTotal = fStat.missingTotalRows ?? missMatchedCheck.latestResult?.totalRows ?? 0
                            const missRate = fStat.missingRate ?? (missTotal > 0 ? missCnt / missTotal : 0)
                            const effMissKind = fStat.missingKind ?? missKind
                            const missTh = resolveThresholds('missing_value', missMatchedCheck.config, ratioThresholds, missMatchedCheck.effectiveThresholds, effMissKind)
                            const missSev = effMissKind === 'suspected'
                              ? classifySuspectedSeverity(missCnt)
                              : (fStat.missingSeverity ?? classifyRatioSeverity(missRate, missTh, missCnt))
                            const missVis = severityVisual(missSev)
                            return (
                              <button
                                type="button"
                                className={`mon-mini-stat ${missVis.miniCls}`}
                                onClick={() => onOpenResult({
                                  checks: [missMatchedCheck],
                                  checkId: missMatchedCheck.id,
                                  resultId: fStat.missingResultId,
                                  initialFilter: missCnt > 0
                                    ? { source: 'primary', label: '空值字段', key: col.name }
                                    : null,
                                })}
                                title={`空值比例：${formatRatioText(missCnt, missTotal, missRate)}（${missVis.label}）· 点击查看该字段的空值行明细`}
                              >
                                {formatRatioText(missCnt, missTotal, missRate)}
                              </button>
                            )
                          })()}
                        </div>
                      </td>
                      <td>
                        <div className="mon-matrix-chips">
                          {icList.map((chk) => {
                            const lr = chk.latestResult
                            const ck = resolveAnomalyKind(chk.module, chk.anomalyKind, chk.config)
                            const isSus = ck === 'suspected'
                            const statCls = !lr
                              ? ''
                              : lr.status === 'error'
                                ? 'warn'
                                : isSus
                                  ? (lr.anomalyRows > 0 ? 'suspected' : 'ok')
                                  : (lr.status === 'passed' ? 'ok' : 'bad')
                            const spName = chk.standardPk?.name || '标准编码'
                            const rawMap = (chk.config.fieldMapping ?? chk.standardPk?.fieldMapping) as Record<string, string> | undefined
                            const stdField = rawMap && typeof rawMap === 'object' ? rawMap[col.name] : ''
                            const labelText = stdField && stdField !== col.name ? `${spName} (${stdField})` : spName
                            return (
                              <span key={chk.id} className="mon-matrix-rule-chip">
                                <AnomalyKindBadge kind={ck} module={chk.module} compact />
                                <button
                                  type="button"
                                  className="mon-matrix-rule-label"
                                  onClick={() => onOpenCheckModal('invalid_code', chk, col.name)}
                                  title={summarizeRuleConfig(chk)}
                                >
                                  {labelText}
                                </button>
                                {lr && (
                                  <button
                                    type="button"
                                    className={`mon-mini-stat ${statCls}`}
                                    onClick={() => onOpenResult({ checks: [chk], checkId: chk.id, resultId: lr.resultId })}
                                    title={lr.error || (lr.anomalyRows > 0 ? `${lr.anomalyRows} 行异常编码` : '编码全部合法')}
                                  >
                                    {lr.status === 'error' ? '!' : lr.anomalyRows === 0 ? '✓' : lr.anomalyRows}
                                  </button>
                                )}
                                <button type="button" className="mon-matrix-chip-del" onClick={() => { void onDeleteCheck(chk) }} title="删除">
                                  <X size={10} />
                                </button>
                              </span>
                            )
                          })}
                          <button
                            type="button"
                            className="mon-matrix-add-btn"
                            onClick={() => onOpenCheckModal('invalid_code', null, col.name)}
                          >
                            <Plus size={10} />{icList.length > 0 ? '' : '配置'}
                          </button>
                        </div>
                      </td>
                      <td>
                        <div className="mon-matrix-chips">
                          {clList.map((chk) => {
                            const lr = chk.latestResult
                            const ck = resolveAnomalyKind(chk.module, chk.anomalyKind, chk.config)
                            const isSus = ck === 'suspected'
                            const statCls = !lr
                              ? ''
                              : lr.status === 'error'
                                ? 'warn'
                                : isSus
                                  ? (lr.anomalyRows > 0 ? 'suspected' : 'ok')
                                  : (lr.status === 'passed' ? 'ok' : 'bad')
                            return (
                              <span key={chk.id} className="mon-matrix-rule-chip">
                                <AnomalyKindBadge kind={ck} module={chk.module} compact />
                                <button
                                  type="button"
                                  className="mon-matrix-rule-label"
                                  onClick={() => onOpenCheckModal('content_logic', chk, col.name)}
                                  title="点击编辑该内容逻辑校验"
                                >
                                  {summarizeRuleConfig(chk).replace(`字段 ${col.name} · `, '')}
                                </button>
                                {lr && (
                                  <button
                                    type="button"
                                    className={`mon-mini-stat ${statCls}`}
                                    onClick={() => onOpenResult({ checks: [chk], checkId: chk.id, resultId: lr.resultId })}
                                  >
                                    {lr.status === 'error' ? '!' : lr.anomalyRows === 0 ? '✓' : lr.anomalyRows}
                                  </button>
                                )}
                                <button type="button" className="mon-matrix-chip-del" onClick={() => { void onDeleteCheck(chk) }} title="删除">
                                  <X size={10} />
                                </button>
                              </span>
                            )
                          })}
                          <button
                            type="button"
                            className="mon-matrix-add-btn"
                            onClick={() => onOpenCheckModal('content_logic', null, col.name)}
                          >
                            <Plus size={10} />{clList.length > 0 ? '' : '配置'}
                          </button>
                        </div>
                      </td>
                      <td>
                        <div className="mon-matrix-chips">
                          {msList.map((chk) => {
                            const lr = chk.latestResult
                            const ck = resolveAnomalyKind(chk.module, chk.anomalyKind, chk.config)
                            const tgt = String(chk.config.targetDatasetName || '目标表')
                            const maps = (chk.config.fieldMappings as { sourceField: string; targetField: string }[] | undefined) ?? []
                            const pair = maps.find((m) => m.sourceField === col.name)
                            const fieldStat = getMultiSourceFieldStat(chk, col.name, ratioThresholds)
                            const statVis = fieldStat ? severityVisual(fieldStat.severity) : null
                            return (
                              <span key={chk.id} className="mon-matrix-rule-chip">
                                <AnomalyKindBadge kind={ck} module={chk.module} compact />
                                <button
                                  type="button"
                                  className="mon-matrix-rule-label"
                                  onClick={() => onOpenCheckModal('multi_source_diff', chk, col.name)}
                                  title={`${tgt}${pair ? `.${pair.targetField}` : ''}`}
                                >
                                  ↔ {tgt}{pair?.targetField ? `.${pair.targetField}` : ''}
                                </button>
                                {lr && (
                                  lr.status === 'error' ? (
                                    <button
                                      type="button"
                                      className="mon-mini-stat warn"
                                      onClick={() => onOpenResult({ checks: [chk], checkId: chk.id, resultId: lr.resultId })}
                                      title={lr.error || '执行失败'}
                                    >
                                      !
                                    </button>
                                  ) : fieldStat && statVis ? (
                                    <button
                                      type="button"
                                      className={`mon-mini-stat ${statVis.miniCls}`}
                                      onClick={() => onOpenResult({
                                        checks: [chk],
                                        checkId: chk.id,
                                        resultId: lr.resultId,
                                        initialFilter: !fieldStat.isFallbackOverall && fieldStat.count > 0 && pair
                                          ? { source: 'primary', label: '对比字段', key: `${pair.sourceField} ↔ ${pair.targetField}` }
                                          : null,
                                      })}
                                      title={fieldStat.tooltip}
                                    >
                                      {fieldStat.text}
                                    </button>
                                  ) : null
                                )}
                                <button type="button" className="mon-matrix-chip-del" onClick={() => { void onDeleteCheck(chk) }} title="删除">
                                  <X size={10} />
                                </button>
                              </span>
                            )
                          })}
                          <button
                            type="button"
                            className="mon-matrix-add-btn"
                            onClick={() => onOpenCheckModal('multi_source_diff', null, col.name)}
                          >
                            <Plus size={10} />{msList.length > 0 ? '' : '配置'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}

function ExportGroupHtmlModal({
  group,
  exporting,
  onConfirm,
  onClose,
}: {
  group: MonitorGroupDetail
  exporting: boolean
  onConfirm: (includeHistory: boolean) => Promise<void>
  onClose: () => void
}) {
  const [includeHistory, setIncludeHistory] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const handleConfirm = async () => {
    if (exporting) return
    setErr(null)
    try {
      await onConfirm(includeHistory)
    } catch (e) {
      setErr(errorText(e))
    }
  }

  return (
    <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
      <ModalDialog className="mon-modal" style={{ maxWidth: 460 }}>
        <div className="mon-modal-head">
          <Download size={16} />
          <h3>导出监控概览 HTML</h3>
          <button type="button" className="icon-btn" disabled={exporting} onClick={onClose}><X size={15} /></button>
        </div>
        <div className="mon-modal-body">
          {err && <div className="mon-inline-err">{err}</div>}
          <div className="mon-help" style={{ marginTop: 0 }}>
            将监控组「<strong>{group.name}</strong>」当前概览导出为单文件离线交互报告（含 KPI、健康矩阵、分布图表与异常明细抽屉）。
          </div>
          <label className="mon-check-line" style={{ marginTop: 4 }}>
            <input
              type="checkbox"
              checked={includeHistory}
              disabled={exporting}
              onChange={(e) => setIncludeHistory(e.target.checked)}
            />
            导出历史批次（包含「本组批次异常趋势」图与「本组历史执行批次」表）
          </label>
          <div className="mon-help" style={{ marginTop: -2 }}>
            {includeHistory
              ? `当前监控组共有 ${group.runs.length} 条近期批次记录，将一并写入离线 HTML 报告。`
              : '未勾选时仅导出当前最新结果快照，离线 HTML 中不写入历史批次与趋势数据，图表区自动两列铺满。'}
          </div>
        </div>
        <div className="mon-modal-foot">
          <button type="button" className="btn" disabled={exporting} onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={exporting} onClick={() => { void handleConfirm() }}>
            {exporting ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
            {exporting ? '正在导出…' : '确认导出 HTML'}
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}

function GroupFormModal({
  initial,
  defaultEngine,
  onSaved,
  onClose,
}: {
  initial: MonitorGroupDetail | null
  defaultEngine: MonitorEngine
  onSaved: (detail: MonitorGroupDetail) => Promise<void>
  onClose: () => void
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [engineOverride, setEngineOverride] = useState<MonitorEngine | ''>(initial?.engineOverride ?? '')
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (!name.trim()) {
      setError('请填写监控组名称')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        enabled,
        engineOverride: engineOverride || null,
      }
      const saved = initial
        ? await api.updateMonitorGroup(initial.id, payload)
        : await api.createMonitorGroup(payload)
      await onSaved(saved)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
      <ModalDialog className="mon-modal" style={{ maxWidth: 520 }}>
        <div className="mon-modal-head">
          <FolderKanban size={16} />
          <h3>{initial ? `编辑监控组 · ${initial.name}` : '新建监控组'}</h3>
          <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="mon-modal-body">
          {error && <div className="mon-inline-err">{error}</div>}
          <div className="mon-form-row">
            <label>监控组名称</label>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：飞书主数据监控组" />
          </div>
          <div className="mon-form-row">
            <label>默认执行引擎覆盖</label>
            <select value={engineOverride} onChange={(e) => setEngineOverride(e.target.value as MonitorEngine | '')}>
              <option value="">跟随全局默认（当前：{defaultEngine === 'spark_local' ? 'Spark Local' : '观远 Spark'}）</option>
              <option value="spark_local">强制使用本机 Spark Local</option>
              <option value="guan_sql">强制使用观远服务端 Spark SQL</option>
            </select>
          </div>
          <div className="mon-form-row">
            <label>说明备注</label>
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="可选：业务范围、同步频次说明" />
          </div>
          <label className="mon-check-line">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            启用该监控组（纳入按监控组定时调度）
          </label>
        </div>
        <div className="mon-modal-foot">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => { void submit() }}>
            {saving && <Loader2 size={13} className="spin" />}
            {initial ? '保存修改' : '创建监控组'}
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}

function AddGroupTableModal({
  groupId,
  existingTableIds,
  tables,
  onAdded,
  onClose,
}: {
  groupId: number
  existingTableIds: Set<number>
  tables: MonitorTable[]
  onAdded: (detail: MonitorGroupDetail) => Promise<void>
  onClose: () => void
}) {
  const availableTables = useMemo(
    () => tables.filter((t) => !existingTableIds.has(t.id)),
    [tables, existingTableIds],
  )
  const [mode, setMode] = useState<'existing' | 'new'>(availableTables.length > 0 ? 'existing' : 'new')
  const [search, setSearch] = useState('')
  const [pickedTableId, setPickedTableId] = useState<number | null>(availableTables[0]?.id ?? null)
  const [groupFilterSql, setGroupFilterSql] = useState('')

  // Quick-add new dataset state
  const [pickingDs, setPickingDs] = useState(false)
  const [datasetId, setDatasetId] = useState('')
  const [datasetName, setDatasetName] = useState('')
  const [columns, setColumns] = useState<Column[]>([])
  const [primaryKeys, setPrimaryKeys] = useState<string[]>([])
  const [description, setDescription] = useState('')
  const [ignoreBlankRows, setIgnoreBlankRows] = useState(true)
  const [filterSql, setFilterSql] = useState('')
  const [loadingCols, setLoadingCols] = useState(false)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const pickedTable = useMemo(
    () => (pickedTableId != null ? availableTables.find((t) => t.id === pickedTableId) ?? null : null),
    [availableTables, pickedTableId],
  )

  const filteredExisting = useMemo(() => {
    const q = search.trim().toLocaleLowerCase()
    if (!q) return availableTables
    return availableTables.filter(
      (t) =>
        t.datasetName.toLocaleLowerCase().includes(q)
        || (t.description || '').toLocaleLowerCase().includes(q)
        || t.primaryKeys.join(' ').toLocaleLowerCase().includes(q),
    )
  }, [availableTables, search])

  const pickDataset = async (hit: DatasetHit) => {
    setPickingDs(false)
    setDatasetId(hit.id)
    setDatasetName(hit.name)
    setPrimaryKeys([])
    setIgnoreBlankRows(FEISHU_LIKE.has((hit.displayType ?? '').toUpperCase()))
    setLoadingCols(true)
    setError(null)
    try {
      const d = await api.dataset(hit.id)
      setColumns(d.columns)
      setIgnoreBlankRows(FEISHU_LIKE.has((d.displayType ?? '').toUpperCase()))
    } catch (e) {
      setError(`读取数据集字段失败：${errorText(e)}`)
      setColumns([])
    } finally {
      setLoadingCols(false)
    }
  }

  const submit = async () => {
    setSaving(true)
    setError(null)
    try {
      if (mode === 'existing') {
        if (!pickedTableId) {
          setError('请先选择一张被监控表')
          setSaving(false)
          return
        }
        const updated = await api.addMonitorGroupTable(groupId, {
          tableId: pickedTableId,
          groupFilterSql,
        })
        await onAdded(updated)
      } else {
        if (!datasetId) {
          setError('请先选择观远数据集')
          setSaving(false)
          return
        }
        const updated = await api.addMonitorGroupTable(groupId, {
          datasetId,
          primaryKeys,
          ignoreBlankRows,
          filterSql,
          groupFilterSql,
          description: description.trim(),
        })
        await onAdded(updated)
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
        <ModalDialog className="mon-modal" style={{ maxWidth: 660 }}>
          <div className="mon-modal-head">
            <Table2 size={16} />
            <h3>添加表到监控组</h3>
            <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
          </div>
          <div className="mon-modal-body">
            {error && <div className="mon-inline-err">{error}</div>}
            <div className="seg" style={{ margin: 0 }}>
              <button type="button" className={mode === 'existing' ? 'on' : ''} onClick={() => setMode('existing')}>
                从已有被监控表选择 ({availableTables.length})
              </button>
              <button type="button" className={mode === 'new' ? 'on' : ''} onClick={() => setMode('new')}>
                从观远目录快捷添加（同步登记到被监控表）
              </button>
            </div>

            {mode === 'existing' ? (
              availableTables.length === 0 ? (
                <div className="mon-empty" style={{ padding: 24 }}>
                  <div>「被监控表管理」中的全部表均已在当前监控组中，可切换右侧标签直接添加新的观远数据集。</div>
                </div>
              ) : (
                <>
                <div className="mon-form-row">
                  <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索被监控表名或主键…" />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 280, overflowY: 'auto', marginTop: 4 }}>
                    {filteredExisting.map((t) => {
                      const on = pickedTableId === t.id
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className={'mon-table-select-opt' + (on ? ' selected' : '')}
                          onClick={() => setPickedTableId(t.id)}
                        >
                          <div className="mon-table-select-opt-main">
                            <Database size={13} className="mon-table-select-opt-icon" />
                            <span className="mon-table-select-opt-name">{t.datasetName}</span>
                            {on && <Check size={14} className="mon-table-select-check" />}
                          </div>
                          <div className="mon-table-select-opt-sub">
                            <span className="mon-table-select-pk">
                              <KeyRound size={10} />
                              {t.primaryKeys.join(' + ') || '未设主键'}
                            </span>
                            <span className="mon-table-select-cols">{t.columns.length} 字段</span>
                          </div>
                          {t.description && (
                            <div className="mon-table-select-opt-desc" title={t.description}>
                              {t.description}
                            </div>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>
                {pickedTable && (
                  <>
                    {pickedTable.filterSql && (
                      <div className="mon-form-row">
                        <label>该表已有公共前置过滤条件（只读）</label>
                        <pre className="mon-spk-where-preview">WHERE {pickedTable.filterSql}</pre>
                      </div>
                    )}
                    <div className="mon-form-row">
                      <label>可选：仅当前监控组追加过滤条件（与公共过滤 AND 合并，省略 WHERE）</label>
                      <SparkWhereEditor
                        value={groupFilterSql}
                        onChange={setGroupFilterSql}
                        columns={pickedTable.columns}
                        label="监控组表前置过滤条件"
                        tag="AND"
                        hint="仅对当前监控组生效，省略 WHERE（自动与公共过滤以 AND 合并）"
                        emptyHint="留空表示不追加本组过滤（仅沿用被监控表公共过滤）"
                        defaultHeight={96}
                      />
                    </div>
                  </>
                )}
              </>
              )
            ) : (
              <>
                <div className="mon-form-row">
                  <label>观远数据集</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input type="text" readOnly value={datasetName ? `${datasetName} (${datasetId})` : ''} placeholder="点击检索观远数据集" />
                    <button type="button" className="btn primary" onClick={() => setPickingDs(true)}>选择数据集</button>
                  </div>
                </div>
                <div className="mon-form-row">
                  <label>表描述</label>
                  <input
                    type="text"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="可选：说明该表的业务含义、粒度、数据来源或更新频次"
                  />
                </div>
                <div className="mon-form-row">
                  <label>主键字段（点击按顺序组合） {loadingCols && <Loader2 size={12} className="spin" />}</label>
                  {columns.length === 0 ? (
                    <div className="small muted">选择观远数据集后自动加载字段</div>
                  ) : (
                    <div className="mon-field-chips">
                      {columns.map((c) => {
                        const idx = primaryKeys.indexOf(c.name)
                        const on = idx >= 0
                        return (
                          <button
                            key={c.name}
                            type="button"
                            className={'mon-field-chip' + (on ? ' on' : '')}
                            onClick={() => setPrimaryKeys((cur) => (cur.includes(c.name) ? cur.filter((x) => x !== c.name) : [...cur, c.name]))}
                          >
                            {on && <span className="mon-pk-order">{idx + 1}</span>}
                            <span>{c.name}</span>
                            <span className="small muted">{c.type}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
                <label className="mon-check-line">
                  <input type="checkbox" checked={ignoreBlankRows} onChange={(e) => setIgnoreBlankRows(e.target.checked)} />
                  自动忽略全空行（飞书表格推荐开启）
                </label>
                <div className="mon-form-row">
                  <label>可选公共前置过滤条件（同步写入被监控表，省略 WHERE）</label>
                  <SparkWhereEditor value={filterSql} onChange={setFilterSql} columns={columns} label="被监控表前置过滤条件" defaultHeight={96} />
                </div>
                <div className="mon-form-row">
                  <label>可选：仅当前监控组追加过滤条件（与公共过滤 AND 合并，省略 WHERE）</label>
                  <SparkWhereEditor
                    value={groupFilterSql}
                    onChange={setGroupFilterSql}
                    columns={columns}
                    label="监控组表前置过滤条件"
                    tag="AND"
                    hint="仅对当前监控组生效，省略 WHERE（自动与公共过滤以 AND 合并）"
                    emptyHint="留空表示不追加本组过滤（仅沿用被监控表公共过滤）"
                    defaultHeight={96}
                  />
                </div>
              </>
            )}
          </div>
          <div className="mon-modal-foot">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn primary" disabled={saving || loadingCols} onClick={() => { void submit() }}>
              {saving && <Loader2 size={13} className="spin" />}
              添加到监控组
            </button>
          </div>
        </ModalDialog>
      </ModalBackdrop>

      {pickingDs && (
        <DatasetPicker
          title="选择要添加到监控组的观远数据集"
          onPick={(hit) => { void pickDataset(hit) }}
          onClose={() => setPickingDs(false)}
        />
      )}
    </>
  )
}

function GroupTableFilterModal({
  groupId,
  groupTable,
  onSaved,
  onClose,
}: {
  groupId: number
  groupTable: MonitorGroupTable
  onSaved: (detail: MonitorGroupDetail) => Promise<void>
  onClose: () => void
}) {
  const tbl = groupTable.table
  const tableFilterSql = tbl?.filterSql ?? ''
  const [filterSql, setFilterSql] = useState(groupTable.filterSql ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const effectivePreview = useMemo(
    () => previewMergedFilterSql(tableFilterSql, filterSql),
    [tableFilterSql, filterSql],
  )

  const submit = async () => {
    setSaving(true)
    setError(null)
    try {
      const updated = await api.updateMonitorGroupTable(groupId, groupTable.id, { filterSql })
      await onSaved(updated)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
      <ModalDialog className="mon-modal" style={{ maxWidth: 680 }}>
        <div className="mon-modal-head">
          <Filter size={16} />
          <h3>组内表前置过滤条件</h3>
          <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="mon-modal-body">
          {error && <div className="mon-inline-err">{error}</div>}
          <div className="mon-card" style={{ background: 'var(--bg-2)', padding: '10px 12px', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <Database size={13} className="icon-ds" />
              <strong style={{ fontSize: 13.5 }}>{tbl?.datasetName ?? `表 #${groupTable.tableId}`}</strong>
              <span className="small muted">
                {tbl?.ignoreBlankRows ? '自动忽略全空行' : '保留原表全量行'}
              </span>
            </div>
            <div className="small muted">
              本组追加条件仅对当前监控组内该表的全部校验生效，与「被监控表管理」中的公共过滤条件以 <code>AND</code> 合并（各自加括号隔离），不影响其他监控组与单模块规则。
            </div>
          </div>

          <div className="mon-form-row">
            <label>被监控表公共前置过滤条件（只读，可在「被监控表管理」中修改）</label>
            {tableFilterSql ? (
              <pre className="mon-spk-where-preview">WHERE {tableFilterSql}</pre>
            ) : (
              <div className="small muted">当前未配置公共前置过滤条件</div>
            )}
          </div>

          <div className="mon-form-row">
            <label>本监控组追加前置过滤条件（省略 WHERE，自动以 AND 合并）</label>
            <SparkWhereEditor
              value={filterSql}
              onChange={setFilterSql}
              columns={tbl?.columns ?? []}
              label="监控组表前置过滤条件"
              tag="AND"
              hint="仅对当前监控组生效，省略 WHERE（自动兼容开头 AND）"
              emptyHint="留空表示不追加本组过滤（仅沿用被监控表公共过滤）"
              placeholder="例如：season = '2026Q4'\n  AND channel <> '测试'（留空表示不追加组内过滤）"
            />
          </div>

          <div className="mon-form-row">
            <label>最终生效前置过滤预览（不含全空行清洗）</label>
            {effectivePreview ? (
              <pre className="mon-spk-where-preview mon-merged-where-preview">WHERE {effectivePreview}</pre>
            ) : (
              <div className="small muted">无前置过滤条件（该表全量记录参与当前监控组校验）</div>
            )}
          </div>
        </div>
        <div className="mon-modal-foot">
          {filterSql.trim() !== '' && (
            <button
              type="button"
              className="btn"
              style={{ marginRight: 'auto' }}
              disabled={saving}
              onClick={() => setFilterSql('')}
            >
              <RotateCcw size={12} />清空本组过滤
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => { void submit() }}>
            {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
            保存过滤条件
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}
