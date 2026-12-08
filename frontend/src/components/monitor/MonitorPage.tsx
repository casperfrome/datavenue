import {
  BarChart3,
  CalendarClock,
  Cloud,
  Cpu,
  FolderKanban,
  Loader2,
  Play,
  ShieldCheck,
  Sparkles,
  Table2,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  api,
  errorText,
  type MonitorDashboardData,
  type MonitorGroupSummary,
  type MonitorModule,
  type MonitorRule,
  type MonitorRun,
  type MonitorSettings,
  type MonitorSpecialChar,
  type MonitorStandardPk,
  type MonitorTable,
} from '../../api'
import { withOwner } from '../../requests'
import RequestMonitor from '../RequestMonitor'
import { Elapsed } from '../RequestStatus'
import TopNav from '../TopNav'
import ModuleWorkspace from './ModuleWorkspace'
import MonitorDashboard from './MonitorDashboard'
import MonitorGroupsView from './MonitorGroupsView'
import MonitoredTablesView from './MonitoredTablesView'
import SchedulesView from './SchedulesView'
import SpecialCharsView from './SpecialCharsView'
import StandardPksView from './StandardPksView'
import { MODULE_META, MONITOR_MODULES_ORDER } from './monitorMeta'
import './monitor.css'

type NavSection = 'groups' | 'dashboard' | MonitorModule | 'tables' | 'standard_pks' | 'special_chars' | 'schedules'

const VALID_SECTIONS: Set<NavSection> = new Set([
  'groups',
  'dashboard',
  ...MONITOR_MODULES_ORDER,
  'tables',
  'standard_pks',
  'special_chars',
  'schedules',
])

function initialSectionFromUrl(): NavSection {
  const qs = new URLSearchParams(location.search)
  const raw = qs.get('section') as NavSection | null
  return raw && VALID_SECTIONS.has(raw) ? raw : 'groups'
}

function initialGroupIdFromUrl(): number | null {
  const qs = new URLSearchParams(location.search)
  const raw = qs.get('groupId')
  const parsed = raw ? Number(raw) : NaN
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

const MODULE_NAV = MONITOR_MODULES_ORDER.map((key) => ({
  key,
  label: MODULE_META[key].title,
  icon: MODULE_META[key].icon,
}))

const DEFAULT_SETTINGS: MonitorSettings = {
  defaultEngine: 'spark_local',
  detailLimit: 2000,
  autoStartSpark: true,
}

/** 数据监控: 七大监控模块独立管理 + F2 被监控表 + 标准编码 + F4 特殊字符表 + 定时调度 + 轻量化 BI 看板。 */
export default function MonitorPage({ active = true }: { active?: boolean }) {
  const [section, setSection] = useState<NavSection>(initialSectionFromUrl)
  const [initialGroupId, setInitialGroupId] = useState<number | null>(initialGroupIdFromUrl)
  const [groupsResetSeq, setGroupsResetSeq] = useState(0)
  // Sync ?section=&groupId= when returning from a standalone monitor subpage while MonitorPage stayed mounted.
  useEffect(() => {
    if (!active) return
    const qs = new URLSearchParams(location.search)
    const rawSec = qs.get('section') as NavSection | null
    if (rawSec && VALID_SECTIONS.has(rawSec)) {
      setSection(rawSec)
    }
    const rawGid = qs.get('groupId')
    const parsedGid = rawGid ? Number(rawGid) : NaN
    if (Number.isSafeInteger(parsedGid) && parsedGid > 0) {
      setInitialGroupId(parsedGid)
    }
  }, [active])
  // Keep every visited section mounted so switching tabs preserves in-flight requests, busy spinners, notices and modals.
  const [seen, setSeen] = useState<NavSection[]>(() => [initialSectionFromUrl()])
  if (!seen.includes(section)) setSeen([...seen, section])
  const [busySections, setBusySections] = useState<Partial<Record<NavSection, number>>>({})
  const setSectionBusy = useCallback((key: NavSection, count: number) => {
    setBusySections((cur) => ((cur[key] ?? 0) === count ? cur : { ...cur, [key]: count }))
  }, [])
  const onGroupsBusy = useCallback((count: number) => setSectionBusy('groups', count), [setSectionBusy])
  const onTablesBusy = useCallback((count: number) => setSectionBusy('tables', count), [setSectionBusy])
  const onStandardPksBusy = useCallback((count: number) => setSectionBusy('standard_pks', count), [setSectionBusy])
  const onSpecialCharsBusy = useCallback((count: number) => setSectionBusy('special_chars', count), [setSectionBusy])
  const onSchedulesBusy = useCallback((count: number) => setSectionBusy('schedules', count), [setSectionBusy])
  const [dashboard, setDashboard] = useState<MonitorDashboardData | null>(null)
  const [groups, setGroups] = useState<MonitorGroupSummary[]>([])
  const [tables, setTables] = useState<MonitorTable[]>([])
  const [standardPks, setStandardPks] = useState<MonitorStandardPk[]>([])
  const [rules, setRules] = useState<MonitorRule[]>([])
  const [specialChars, setSpecialChars] = useState<MonitorSpecialChar[]>([])
  const [settings, setSettings] = useState<MonitorSettings>(DEFAULT_SETTINGS)
  const [activeRun, setActiveRun] = useState<MonitorRun | null>(null)
  const [syncSeq, setSyncSeq] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const loadAll = useCallback(async () => {
    try {
      const [dash, grps, tbls, spks, rls, chars] = await Promise.all([
        api.monitorDashboard(),
        api.monitorGroups(),
        api.monitorTables(),
        api.monitorStandardPks(),
        api.monitorRules(),
        api.monitorSpecialChars(),
      ])
      setDashboard(dash)
      setGroups(grps)
      setTables(tbls)
      setStandardPks(spks)
      setRules(rls)
      setSpecialChars(chars)
      setSettings(dash.settings)
      setActiveRun((cur) => {
        if (dash.activeRuns.length > 0) return dash.activeRuns[0]
        if (cur && cur.status === 'running') return null
        return cur
      })
      setSyncSeq((n) => n + 1)
      setError(null)
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  useEffect(() => {
    if (active) void loadAll()
  }, [active, loadAll])

  // Poll active run progress every 1.2s while a batch is running.
  const activeRunId = activeRun?.status === 'running' ? activeRun.id : null
  useEffect(() => {
    if (!active || !activeRunId) return
    let stopped = false
    const tick = async () => {
      try {
        const latest = await withOwner({ quiet: true }, () => api.monitorRun(activeRunId))
        if (stopped) return
        setActiveRun(latest)
        if (latest.status !== 'running') {
          await loadAll()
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
  }, [active, activeRunId, loadAll])

  const triggerRun = async (req: { ruleIds?: number[]; module?: MonitorModule; tableId?: number; forceRefresh?: boolean }) => {
    setError(null)
    try {
      const run = await api.startMonitorRun(req)
      setActiveRun(run)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const isRunning = activeRun?.status === 'running'
  const pct = activeRun && activeRun.totalRules > 0
    ? Math.round((activeRun.doneRules / activeRun.totalRules) * 100)
    : 0

  const moduleCount = (mod: MonitorModule) => rules.filter((r) => r.module === mod).length
  const moduleAnomalies = (mod: MonitorModule) =>
    rules
      .filter((r) => r.module === mod && r.enabled && r.latestResult?.status === 'anomaly')
      .reduce((sum, r) => sum + (r.latestResult?.anomalyRows ?? 0), 0)
  const moduleAnomalyRules = (mod: MonitorModule) =>
    rules.filter((r) => r.module === mod && r.enabled && r.latestResult?.status === 'anomaly').length
  const moduleErrors = (mod: MonitorModule) =>
    rules.filter((r) => r.module === mod && r.enabled && r.latestResult?.status === 'error').length

  const totalAnom = dashboard?.kpis.totalAnomalies ?? 0
  const totalGroupAnom = groups.reduce((s, g) => s + (g.enabled ? g.totalAnomalies : 0), 0)
  const totalGroupErr = groups.reduce((s, g) => s + (g.enabled ? g.errorChecks : 0), 0)
  const anyGroupRunning = groups.some((g) => Boolean(g.runningRun))

  return (
    <div className="mon-page">
      <header className="topbar">
        <TopNav page="monitor" />
        <span className="grow" />
        <span
          className={'mon-engine-pill ' + (settings.defaultEngine === 'spark_local' ? 'local' : 'remote')}
          title="默认 Spark SQL 执行引擎（可在定时调度与全局设置或单条规则中切换）"
        >
          {settings.defaultEngine === 'spark_local' ? <Cpu size={12} /> : <Cloud size={12} />}
          默认：{settings.defaultEngine === 'spark_local' ? '本机 Spark Local' : '观远服务端 Spark'}
        </span>
        <RequestMonitor />
        {section !== 'groups' && (
          <button
            type="button"
            className="btn primary"
            disabled={isRunning || (dashboard?.kpis.enabledRuleCount ?? 0) === 0}
            onClick={() => { void triggerRun({}) }}
          >
            {isRunning ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
            {isRunning ? '监控执行中…' : '执行全部监控'}
          </button>
        )}
      </header>

      {isRunning && activeRun && (
        <div className="mon-progress-bar" role="status" aria-live="polite">
          <Loader2 size={14} className="spin" />
          <span><strong>{activeRun.scopeLabel || '数据监控'}</strong> · {activeRun.currentStep}</span>
          <code className="mon-progress-api">
            POST {activeRun.scheduleId ? `/api/monitor/schedules/${activeRun.scheduleId}/run` : '/api/monitor/runs'}
          </code>
          <span className="num">
            已执行 <Elapsed startedAt={Number.isFinite(Date.parse(activeRun.startedAt)) ? Date.parse(activeRun.startedAt) : null} endedAt={null} />
          </span>
          <div className="mon-progress-track">
            <div className="mon-progress-fill" style={{ width: `${Math.max(8, pct)}%` }} />
          </div>
          <span className="num">{activeRun.doneRules}/{activeRun.totalRules}</span>
        </div>
      )}

      <div className="mon-body">
        <aside className="mon-nav" aria-label="数据监控导航">
          <div className="mon-nav-group">
            <div className="mon-nav-title">监控组</div>
            <button
              type="button"
              className={'mon-nav-item' + (section === 'groups' ? ' on' : '')}
              onClick={() => {
                if (section === 'groups') setGroupsResetSeq((n) => n + 1)
                else setSection('groups')
              }}
            >
              <FolderKanban size={15} />
              <span className="mon-nav-label">监控组</span>
              {((busySections.groups ?? 0) > 0 || anyGroupRunning) && <Loader2 size={12} className="spin" aria-label="执行中" />}
              {totalGroupAnom > 0
                ? <span className="mon-nav-badge bad" title={`${totalGroupAnom} 条异常`}>{totalGroupAnom}</span>
                : totalGroupErr > 0
                  ? <span className="mon-nav-badge warn" title={`${totalGroupErr} 项执行失败`}>!{totalGroupErr}</span>
                  : <span className="mon-nav-badge">{groups.length}</span>}
            </button>
          </div>

          <div className="mon-nav-group">
            <div className="mon-nav-title">轻量化 BI 看板</div>
            <button
              type="button"
              className={'mon-nav-item' + (section === 'dashboard' ? ' on' : '')}
              onClick={() => setSection('dashboard')}
            >
              <BarChart3 size={15} />
              <span className="mon-nav-label">监控总览</span>
              {totalAnom > 0 && <span className="mon-nav-badge bad">{totalAnom}</span>}
            </button>
          </div>

          <div className="mon-nav-group">
            <div className="mon-nav-title">监控模块（独立管理）</div>
            {MODULE_NAV.map((m) => {
              const Icon = m.icon
              const anom = moduleAnomalies(m.key)
              const anomRules = moduleAnomalyRules(m.key)
              const errs = moduleErrors(m.key)
              const cnt = moduleCount(m.key)
              return (
                <button
                  key={m.key}
                  type="button"
                  className={'mon-nav-item' + (section === m.key ? ' on' : '')}
                  onClick={() => setSection(m.key)}
                >
                  <Icon size={15} />
                  <span className="mon-nav-label">{m.label}</span>
                  {anom > 0
                    ? <span className="mon-nav-badge bad" title={`${anom} 条异常`}>{anom}</span>
                    : anomRules > 0
                      ? <span className="mon-nav-badge bad" title={`${anomRules} 条规则空结果异常`}>空</span>
                      : errs > 0
                        ? <span className="mon-nav-badge warn" title={`${errs} 条规则执行失败`}>!{errs}</span>
                        : cnt > 0 && <span className="mon-nav-badge">{cnt}</span>}
                </button>
              )
            })}
          </div>

          <div className="mon-nav-group">
            <div className="mon-nav-title">系统基础配置</div>
            <button
              type="button"
              className={'mon-nav-item' + (section === 'tables' ? ' on' : '')}
              onClick={() => setSection('tables')}
            >
              <Table2 size={15} />
              <span className="mon-nav-label">被监控表管理</span>
              {(busySections.tables ?? 0) > 0 && <Loader2 size={12} className="spin" aria-label="执行中" />}
              <span className="mon-nav-badge">{tables.length}</span>
            </button>
            <button
              type="button"
              className={'mon-nav-item' + (section === 'standard_pks' ? ' on' : '')}
              onClick={() => setSection('standard_pks')}
            >
              <ShieldCheck size={15} />
              <span className="mon-nav-label">标准编码管理</span>
              {(busySections.standard_pks ?? 0) > 0 && <Loader2 size={12} className="spin" aria-label="执行中" />}
              <span className={'mon-nav-badge' + (standardPks.some((s) => s.lastValidationStatus === 'failed') ? ' bad' : '')}>
                {standardPks.length}
              </span>
            </button>
            <button
              type="button"
              className={'mon-nav-item' + (section === 'special_chars' ? ' on' : '')}
              onClick={() => setSection('special_chars')}
            >
              <Sparkles size={15} />
              <span className="mon-nav-label">特殊字符表</span>
              {(busySections.special_chars ?? 0) > 0 && <Loader2 size={12} className="spin" aria-label="执行中" />}
              <span className="mon-nav-badge">{specialChars.filter((c) => c.enabled).length}</span>
            </button>
          </div>

          <div className="mon-nav-group">
            <div className="mon-nav-title">调度与运维</div>
            <button
              type="button"
              className={'mon-nav-item' + (section === 'schedules' ? ' on' : '')}
              onClick={() => setSection('schedules')}
            >
              <CalendarClock size={15} />
              <span className="mon-nav-label">定时调度与日志</span>
              {(busySections.schedules ?? 0) > 0 && <Loader2 size={12} className="spin" aria-label="执行中" />}
            </button>
          </div>
        </aside>

        <main className="mon-work">
          {error && <div className="mon-inline-err" role="alert">{error}</div>}

          {seen.includes('groups') && (
            <div className="mon-section" hidden={section !== 'groups'}>
              <MonitorGroupsView
                active={active && section === 'groups'}
                initialGroupId={initialGroupId}
                resetSeq={groupsResetSeq}
                groups={groups}
                tables={tables}
                standardPks={standardPks}
                specialChars={specialChars}
                defaultEngine={settings.defaultEngine}
                ratioThresholds={settings.ratioThresholds}
                onDataChanged={loadAll}
                onGoStandardPks={() => setSection('standard_pks')}
                onBusyChange={onGroupsBusy}
              />
            </div>
          )}

          {seen.includes('dashboard') && (
            <div className="mon-section" hidden={section !== 'dashboard'}>
              <MonitorDashboard
                dashboard={dashboard}
                tables={tables}
                running={isRunning}
                onTriggerRun={triggerRun}
                onRefresh={loadAll}
                onNavigateModule={(mod) => setSection(mod)}
                onNavigateTables={() => setSection('tables')}
              />
            </div>
          )}

          {MODULE_NAV.map((m) => (
            seen.includes(m.key) ? (
              <div key={m.key} className="mon-section" hidden={section !== m.key}>
                <ModuleWorkspace
                  module={m.key}
                  tables={tables}
                  standardPks={standardPks}
                  rules={rules}
                  specialChars={specialChars}
                  defaultEngine={settings.defaultEngine}
                  ratioThresholds={settings.ratioThresholds}
                  running={isRunning}
                  onTriggerRun={triggerRun}
                  onDataChanged={loadAll}
                  onGoTables={() => setSection('tables')}
                  onGoStandardPks={() => setSection('standard_pks')}
                />
              </div>
            ) : null
          ))}

          {seen.includes('tables') && (
            <div className="mon-section" hidden={section !== 'tables'}>
              <MonitoredTablesView tables={tables} onChanged={loadAll} onBusyChange={onTablesBusy} />
            </div>
          )}

          {seen.includes('standard_pks') && (
            <div className="mon-section" hidden={section !== 'standard_pks'}>
              <StandardPksView
                standardPks={standardPks}
                defaultEngine={settings.defaultEngine}
                onChanged={loadAll}
                onBusyChange={onStandardPksBusy}
              />
            </div>
          )}

          {seen.includes('special_chars') && (
            <div className="mon-section" hidden={section !== 'special_chars'}>
              <SpecialCharsView chars={specialChars} onChanged={loadAll} onBusyChange={onSpecialCharsBusy} />
            </div>
          )}

          {seen.includes('schedules') && (
            <div className="mon-section" hidden={section !== 'schedules'}>
              <SchedulesView
                active={active && section === 'schedules'}
                settings={settings}
                tables={tables}
                rules={rules}
                groups={groups}
                specialChars={specialChars}
                running={isRunning}
                refreshSeq={syncSeq}
                onSettingsChanged={loadAll}
                onRunStarted={(run) => setActiveRun(run)}
                onGroupRunStarted={() => { void loadAll() }}
                onBusyChange={onSchedulesBusy}
              />
            </div>
          )}
        </main>
      </div>
    </div>
  )
}
