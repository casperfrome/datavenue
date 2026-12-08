import { BarChart3, CalendarClock, ChevronDown, ChevronRight, Cpu, Edit3, ExternalLink, FolderKanban, Loader2, Play, Plus, RefreshCw, RotateCcw, Settings2, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type MonitorEngine,
  type MonitorGroupRun,
  type MonitorGroupSummary,
  type MonitorRule,
  type MonitorRun,
  type MonitorSchedule,
  type MonitorSettings,
  type MonitorSparkStatus,
  type MonitorSpecialChar,
  type MonitorTable,
} from '../../api'
import { monitorRuleDashboardUrl } from '../../route'
import { AnomalyKindBadge, EngineBadge, StatusBadge, formatTime } from './BiCharts'
import GroupResultModal, { type GroupResultModalRequest } from './GroupResultModal'
import { MODULE_META, MONITOR_MODULES_ORDER } from './monitorMeta'
import {
  DEFAULT_RATIO_THRESHOLDS,
  classifyRatioSeverity,
  classifySuspectedSeverity,
  formatRatioText,
  isRatioModule,
  normalizeGlobalRatioThresholds,
  resolveAnomalyKind,
  severityVisual,
} from './ratioSeverity'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { RatioThresholdPreviewBar } from './RatioThresholdControls'

const ALL_MODULES = MONITOR_MODULES_ORDER.map((key) => ({
  key,
  label: MODULE_META[key].title,
}))

function scopeLabel(
  s: MonitorSchedule,
  tables: MonitorTable[],
  rules: MonitorRule[],
  groups: MonitorGroupSummary[],
): string {
  if (s.scopeType === 'all') return '全部启用规则'
  if (s.scopeType === 'modules') {
    const map = Object.fromEntries(ALL_MODULES.map((m) => [m.key, m.label]))
    return '模块：' + s.scopeIds.map((id) => map[String(id)] ?? String(id)).join('、')
  }
  if (s.scopeType === 'tables') {
    const map = Object.fromEntries(tables.map((t) => [t.id, t.datasetName]))
    return '表：' + s.scopeIds.map((id) => map[Number(id)] ?? `#${id}`).join('、')
  }
  if (s.scopeType === 'groups') {
    const map = Object.fromEntries(groups.map((g) => [g.id, g.name]))
    return '监控组：' + s.scopeIds.map((id) => map[Number(id)] ?? `#${id}`).join('、')
  }
  const map = Object.fromEntries(rules.map((r) => [r.id, r.name]))
  return '规则：' + s.scopeIds.map((id) => map[Number(id)] ?? `#${id}`).join('、')
}

type UnifiedRunItem =
  | { kind: 'rule'; key: string; run: MonitorRun; startedAt: string }
  | { kind: 'group'; key: string; run: MonitorGroupRun; startedAt: string }

export default function SchedulesView({
  active = true,
  settings,
  tables,
  rules,
  groups,
  specialChars,
  running = false,
  refreshSeq = 0,
  onSettingsChanged,
  onRunStarted,
  onGroupRunStarted,
  onBusyChange,
}: {
  active?: boolean
  settings: MonitorSettings
  tables: MonitorTable[]
  rules: MonitorRule[]
  groups: MonitorGroupSummary[]
  specialChars: MonitorSpecialChar[]
  running?: boolean
  refreshSeq?: number
  onSettingsChanged: () => Promise<void>
  onRunStarted: (run: MonitorRun) => void
  onGroupRunStarted?: (runs: MonitorGroupRun[]) => void
  onBusyChange?: (busyCount: number) => void
}) {
  const [schedules, setSchedules] = useState<MonitorSchedule[]>([])
  const [runs, setRuns] = useState<MonitorRun[]>([])
  const [groupRuns, setGroupRuns] = useState<MonitorGroupRun[]>([])
  const [spark, setSpark] = useState<MonitorSparkStatus | null>(null)
  const [expandedRun, setExpandedRun] = useState<MonitorRun | null>(null)
  const [expandedGroupRun, setExpandedGroupRun] = useState<MonitorGroupRun | null>(null)
  const [groupResultModal, setGroupResultModal] = useState<GroupResultModalRequest | null>(null)
  const [editing, setEditing] = useState<MonitorSchedule | 'new' | null>(null)
  const [savingSettings, setSavingSettings] = useState(false)
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const busyRef = useRef<Set<string>>(new Set())
  const [detailLimitDraft, setDetailLimitDraft] = useState(String(settings.detailLimit))
  const normThresholds = useMemo(
    () => normalizeGlobalRatioThresholds(settings.ratioThresholds),
    [settings.ratioThresholds],
  )
  const pctStr = (rate: number) => {
    const v = Math.round(rate * 1000) / 10
    return Number.isInteger(v) ? String(v) : v.toFixed(1)
  }
  const [mvWarnDraft, setMvWarnDraft] = useState(() => pctStr(normThresholds.missing_value.warnRate))
  const [mvCritDraft, setMvCritDraft] = useState(() => pctStr(normThresholds.missing_value.criticalRate))
  const [msWarnDraft, setMsWarnDraft] = useState(() => pctStr(normThresholds.multi_source_diff.warnRate))
  const [msCritDraft, setMsCritDraft] = useState(() => pctStr(normThresholds.multi_source_diff.criticalRate))
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const expandSeqRef = useRef(0)
  const expandedRuleRunIdRef = useRef<number | null>(null)
  const expandedGroupRunIdRef = useRef<number | null>(null)
  expandedRuleRunIdRef.current = expandedRun?.id ?? null
  expandedGroupRunIdRef.current = expandedGroupRun?.id ?? null

  useEffect(() => {
    onBusyChange?.(busyKeys.size + (savingSettings ? 1 : 0))
  }, [busyKeys.size, savingSettings, onBusyChange])

  const runBusy = async (key: string, fn: () => Promise<void>) => {
    if (busyRef.current.has(key)) return
    busyRef.current.add(key)
    setBusyKeys((cur) => {
      const next = new Set(cur)
      next.add(key)
      return next
    })
    try {
      await fn()
    } finally {
      busyRef.current.delete(key)
      setBusyKeys((cur) => {
        if (!cur.has(key)) return cur
        const next = new Set(cur)
        next.delete(key)
        return next
      })
    }
  }

  useEffect(() => { setDetailLimitDraft(String(settings.detailLimit)) }, [settings.detailLimit])
  useEffect(() => {
    setMvWarnDraft(pctStr(normThresholds.missing_value.warnRate))
    setMvCritDraft(pctStr(normThresholds.missing_value.criticalRate))
    setMsWarnDraft(pctStr(normThresholds.multi_source_diff.warnRate))
    setMsCritDraft(pctStr(normThresholds.multi_source_diff.criticalRate))
  }, [normThresholds])

  const saveRatioThresholds = async (resetDefault = false) => {
    if (resetDefault) {
      await updateSettings({ ratioThresholds: DEFAULT_RATIO_THRESHOLDS })
      return
    }
    const parse = (s: string) => {
      const n = Number(s.trim())
      if (s.trim() === '' || !Number.isFinite(n) || n < 0 || n > 100) return null
      return Math.round((n / 100) * 1_000_000) / 1_000_000
    }
    const mvW = parse(mvWarnDraft)
    const mvC = parse(mvCritDraft)
    const msW = parse(msWarnDraft)
    const msC = parse(msCritDraft)
    if (mvW == null || mvC == null || msW == null || msC == null) {
      setNotice({ ok: false, text: '比例阈值必须为 0 ~ 100 之间的有效数字' })
      return
    }
    if (mvW > mvC) {
      setNotice({ ok: false, text: '「异常空值」的警告阈值不能大于严重阈值' })
      return
    }
    if (msW > msC) {
      setNotice({ ok: false, text: '「多源差异」的警告阈值不能大于严重阈值' })
      return
    }
    await updateSettings({
      ratioThresholds: {
        missing_value: { warnRate: mvW, criticalRate: mvC },
        multi_source_diff: { warnRate: msW, criticalRate: msC },
      },
    })
  }

  const load = useCallback(async () => {
    try {
      const expRuleId = expandedRuleRunIdRef.current
      const expGroupId = expandedGroupRunIdRef.current
      const [sc, rn, grn, sp, expRuleDetail, expGroupDetail] = await Promise.all([
        api.monitorSchedules(),
        api.monitorRuns(40),
        api.monitorGroupRuns({ limit: 40 }),
        api.monitorSparkStatus(),
        expRuleId != null ? api.monitorRun(expRuleId).catch(() => null) : Promise.resolve(null),
        expGroupId != null ? api.monitorGroupRun(expGroupId).catch(() => null) : Promise.resolve(null),
      ])
      setSchedules(sc)
      setRuns(rn)
      setGroupRuns(grn)
      setSpark(sp)
      if (expRuleId != null && expRuleDetail && expandedRuleRunIdRef.current === expRuleId) {
        setExpandedRun(expRuleDetail)
      }
      if (expGroupId != null && expGroupDetail && expandedGroupRunIdRef.current === expGroupId) {
        setExpandedGroupRun(expGroupDetail)
      }
    } catch (e) {
      setNotice({ ok: false, text: errorText(e) })
    }
  }, [])

  useEffect(() => {
    if (active) void load()
  }, [active, load, refreshSeq])

  const unifiedRuns = useMemo<UnifiedRunItem[]>(() => {
    const items: UnifiedRunItem[] = [
      ...runs.map((run) => ({ kind: 'rule' as const, key: `rule:${run.id}`, run, startedAt: run.startedAt })),
      ...groupRuns.map((run) => ({ kind: 'group' as const, key: `group:${run.id}`, run, startedAt: run.startedAt })),
    ]
    items.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''))
    return items.slice(0, 60)
  }, [runs, groupRuns])

  const updateSettings = async (patch: Partial<MonitorSettings>) => {
    setSavingSettings(true)
    setNotice(null)
    try {
      await api.updateMonitorSettings(patch)
      await onSettingsChanged()
      setNotice({ ok: true, text: '全局监控设置已保存' })
    } catch (e) {
      setNotice({ ok: false, text: errorText(e) })
    } finally {
      setSavingSettings(false)
    }
  }

  const toggleSchedule = async (s: MonitorSchedule) => {
    await runBusy(`toggle:${s.id}`, async () => {
      try {
        await api.updateMonitorSchedule(s.id, { enabled: !s.enabled })
        await load()
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const removeSchedule = async (s: MonitorSchedule) => {
    if (!window.confirm(`确定删除定时计划「${s.name}」？`)) return
    await runBusy(`del:${s.id}`, async () => {
      try {
        await api.deleteMonitorSchedule(s.id)
        await load()
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const runNow = async (s: MonitorSchedule) => {
    await runBusy(`run:${s.id}`, async () => {
      setNotice(null)
      try {
        const res = await api.runMonitorSchedule(s.id)
        if (res.runKind === 'group' || 'groupId' in res) {
          const startedList = res.groupRuns && res.groupRuns.length > 0 ? res.groupRuns : [res as MonitorGroupRun]
          onGroupRunStarted?.(startedList)
          setNotice({
            ok: true,
            text: `已启动 ${startedList.length} 个监控组定时执行批次（${startedList.map((r) => r.groupName || `监控组#${r.groupId}`).join('、')}）`,
          })
        } else {
          onRunStarted(res as MonitorRun)
        }
        await load()
      } catch (e) {
        setNotice({ ok: false, text: errorText(e) })
      }
    })
  }

  const toggleExpandRun = async (runId: number) => {
    if (expandedRun?.id === runId) {
      expandSeqRef.current += 1
      setExpandedRun(null)
      return
    }
    const seq = ++expandSeqRef.current
    setExpandedGroupRun(null)
    try {
      const detail = await api.monitorRun(runId)
      if (seq !== expandSeqRef.current) return
      setExpandedRun(detail)
    } catch (e) {
      if (seq !== expandSeqRef.current) return
      setNotice({ ok: false, text: errorText(e) })
    }
  }

  const toggleExpandGroupRun = async (runId: number) => {
    if (expandedGroupRun?.id === runId) {
      expandSeqRef.current += 1
      setExpandedGroupRun(null)
      return
    }
    const seq = ++expandSeqRef.current
    setExpandedRun(null)
    try {
      const detail = await api.monitorGroupRun(runId)
      if (seq !== expandSeqRef.current) return
      setExpandedGroupRun(detail)
    } catch (e) {
      if (seq !== expandSeqRef.current) return
      setNotice({ ok: false, text: errorText(e) })
    }
  }

  return (
    <>
      <div className="mon-head">
        <div className="mon-head-title">
          <h1><CalendarClock size={18} />定时调度、执行引擎与运行日志</h1>
          <span className="mon-head-sub">
            定时计划仅在 datavenue 本机服务运行期间生效；关闭服务期间不会后台执行，重启后也不会补跑历史错过批次。
          </span>
        </div>
        <div className="mon-actions">
          <button type="button" className="btn" onClick={() => { void load() }}>
            <RefreshCw size={13} />刷新状态
          </button>
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            <Plus size={14} />新建定时计划
          </button>
        </div>
      </div>

      {notice && (
        <div className={notice.ok ? 'mon-inline-ok' : 'mon-inline-err'}>{notice.text}</div>
      )}

      {/* Global Settings + Spark Local Status */}
      <div className="mon-grid-2">
        <div className="mon-card">
          <div className="mon-card-head">
            <h2><Settings2 size={15} />全局默认执行设置</h2>
          </div>
          <div className="mon-form-row">
            <label>默认 Spark SQL 执行引擎（单条规则仍可单独覆盖）</label>
            <div className="seg" style={{ margin: 0 }}>
              <button
                type="button"
                disabled={savingSettings}
                className={settings.defaultEngine === 'spark_local' ? 'on' : ''}
                onClick={() => { void updateSettings({ defaultEngine: 'spark_local' }) }}
              >
                本机 Spark Local (monitor_db)（默认）
              </button>
              <button
                type="button"
                disabled={savingSettings}
                className={settings.defaultEngine === 'guan_sql' ? 'on' : ''}
                onClick={() => { void updateSettings({ defaultEngine: 'guan_sql' }) }}
              >
                观远服务端 Spark SQL
              </button>
            </div>
          </div>
          <div className="mon-form-2">
            <div className="mon-form-row">
              <label>单规则异常明细落库上限（行）</label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="number"
                  min={50}
                  max={10000}
                  value={detailLimitDraft}
                  onChange={(e) => setDetailLimitDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={savingSettings || detailLimitDraft.trim() === '' || Number(detailLimitDraft) === settings.detailLimit}
                  onClick={() => { void updateSettings({ detailLimit: Number(detailLimitDraft) }) }}
                >
                  保存
                </button>
              </div>
            </div>
            <div className="mon-form-row" style={{ justifyContent: 'flex-end' }}>
              <label className="mon-check-line">
                <input
                  type="checkbox"
                  checked={settings.autoStartSpark}
                  disabled={savingSettings}
                  onChange={(e) => { void updateSettings({ autoStartSpark: e.target.checked }) }}
                />
                执行时若 spark-local 未启动则自动拉起
              </label>
            </div>
          </div>
          <div style={{ borderTop: '1px solid var(--mon-border)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="mon-threshold-head">
              <span className="mon-threshold-title">
                <SlidersHorizontal size={13} />
                异常空值 / 多源差异严重程度默认阈值（立即生效）
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn"
                  disabled={savingSettings}
                  onClick={() => { void saveRatioThresholds(true) }}
                  title="恢复系统内置默认阈值 25% / 50%"
                >
                  <RotateCcw size={11} />恢复默认
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={savingSettings}
                  onClick={() => { void saveRatioThresholds(false) }}
                >
                  保存阈值
                </button>
              </div>
            </div>
            <div className="mon-form-2">
              <div className="mon-threshold-card" style={{ padding: '8px 10px', gap: 6 }}>
                <strong style={{ fontSize: 12 }}>异常空值</strong>
                <div className="mon-threshold-inputs" style={{ gap: 8 }}>
                  <label className="mon-threshold-field">
                    <span>警告（异常起点）</span>
                    <div className="mon-pct-input">
                      <input type="number" min={0} max={100} step={1} value={mvWarnDraft} onChange={(e) => setMvWarnDraft(e.target.value)} />
                      <span>%</span>
                    </div>
                  </label>
                  <label className="mon-threshold-field">
                    <span>严重（红色）</span>
                    <div className="mon-pct-input">
                      <input type="number" min={0} max={100} step={1} value={mvCritDraft} onChange={(e) => setMvCritDraft(e.target.value)} />
                      <span>%</span>
                    </div>
                  </label>
                </div>
                <RatioThresholdPreviewBar thresholds={normThresholds.missing_value} compact />
              </div>
              <div className="mon-threshold-card" style={{ padding: '8px 10px', gap: 6 }}>
                <strong style={{ fontSize: 12 }}>多源差异</strong>
                <div className="mon-threshold-inputs" style={{ gap: 8 }}>
                  <label className="mon-threshold-field">
                    <span>警告（异常起点）</span>
                    <div className="mon-pct-input">
                      <input type="number" min={0} max={100} step={1} value={msWarnDraft} onChange={(e) => setMsWarnDraft(e.target.value)} />
                      <span>%</span>
                    </div>
                  </label>
                  <label className="mon-threshold-field">
                    <span>严重（红色）</span>
                    <div className="mon-pct-input">
                      <input type="number" min={0} max={100} step={1} value={msCritDraft} onChange={(e) => setMsCritDraft(e.target.value)} />
                      <span>%</span>
                    </div>
                  </label>
                </div>
                <RatioThresholdPreviewBar thresholds={normThresholds.multi_source_diff} compact />
              </div>
            </div>
          </div>
        </div>

        <div className="mon-card">
          <div className="mon-card-head">
            <h2><Cpu size={15} />本机 Spark Local 状态</h2>
            <span className={'mon-badge ' + (spark?.listening ? 'passed' : 'error')}>
              {spark?.listening ? '端口 10000 在线' : '未监听'}
            </span>
          </div>
          <div className="small muted">
            独立 Hive 库：<code>{spark?.database ?? 'monitor_db'}</code> · 已缓存快照表：<strong>{spark?.snapshotCount ?? 0}</strong> 张
          </div>
          {spark && spark.snapshots.length > 0 ? (
            <div className="mon-table-wrap" style={{ maxHeight: 132, overflowY: 'auto' }}>
              <table className="mon-table">
                <thead>
                  <tr><th>观远数据集</th><th>本地表</th><th>行数</th><th>同步时间</th></tr>
                </thead>
                <tbody>
                  {spark.snapshots.map((sn) => (
                    <tr key={sn.datasetId}>
                      <td>{sn.datasetName}</td>
                      <td><code className="small">{sn.sparkTable}</code></td>
                      <td className="num">{sn.rowCount.toLocaleString()}</td>
                      <td className="small muted">{formatTime(sn.syncedAt).slice(5, 16)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="small muted">尚未缓存本地快照；首次执行本机 Spark 监控时按观远 utime 自动拉取并复用。</div>
          )}
        </div>
      </div>

      {/* Schedules Table */}
      <div className="mon-card">
        <div className="mon-card-head">
          <h2>定时监控计划</h2>
          <span className="mon-card-note">北京时间触发 · 服务运行期间自动巡检</span>
        </div>
        {schedules.length === 0 ? (
          <div className="mon-empty" style={{ padding: 24 }}>
            <div>暂未配置定时计划（仍可随时在总览或各模块页面手动执行监控）。</div>
            <button type="button" className="btn primary" onClick={() => setEditing('new')}>
              <Plus size={14} />新建定时计划（如每日 12:15、23:15）
            </button>
          </div>
        ) : (
          <div className="mon-table-wrap">
            <table className="mon-table">
              <thead>
                <tr>
                  <th>计划名称</th>
                  <th>触发周期</th>
                  <th>监控范围</th>
                  <th>快照策略</th>
                  <th>上次执行 / 下次预计</th>
                  <th>状态</th>
                  <th style={{ width: 190 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((s) => (
                  <tr key={s.id} style={s.enabled ? undefined : { opacity: 0.6 }}>
                    <td style={{ fontWeight: 600 }}>{s.name}</td>
                    <td className="num">
                      {s.triggerType === 'daily_times'
                        ? `每日 ${s.dailyTimes.join('、')}`
                        : `每隔 ${s.intervalMinutes} 分钟`}
                    </td>
                    <td className="small">{scopeLabel(s, tables, rules, groups)}</td>
                    <td className="small">{s.forceRefresh ? '强制重拉' : '按 utime 智能复用'}</td>
                    <td className="small muted">
                      <div>上次：{formatTime(s.lastRunAt)}</div>
                      <div>下次：{s.enabled ? formatTime(s.nextRunAt) : '已停用'}</div>
                    </td>
                    <td>
                      <label className="onto-switch">
                        <input
                          type="checkbox"
                          disabled={busyKeys.has(`toggle:${s.id}`)}
                          checked={s.enabled}
                          onChange={() => { void toggleSchedule(s) }}
                        />
                        <i />
                        <span>{s.enabled ? '启用' : '停用'}</span>
                      </label>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          className="btn primary"
                          disabled={running || busyKeys.has(`run:${s.id}`)}
                          onClick={() => { void runNow(s) }}
                        >
                          {busyKeys.has(`run:${s.id}`) ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                          立即跑
                        </button>
                        <button type="button" className="btn" onClick={() => setEditing(s)}>
                          <Edit3 size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn mon-btn-danger"
                          disabled={busyKeys.has(`del:${s.id}`)}
                          onClick={() => { void removeSchedule(s) }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Run History (Unified standalone rules + Monitor Groups) */}
      <div className="mon-card">
        <div className="mon-card-head">
          <h2>执行批次历史日志</h2>
          <span className="mon-card-note">合并展示独立规则与监控组执行记录；点击批次行展开各校验明细结果</span>
        </div>
        {unifiedRuns.length === 0 ? (
          <div className="mon-empty" style={{ padding: 20 }}>暂无历史执行记录</div>
        ) : (
          <div className="mon-table-wrap">
            <table className="mon-table">
              <thead>
                <tr>
                  <th style={{ width: 28 }} />
                  <th>批次</th>
                  <th>类型 / 触发</th>
                  <th>范围</th>
                  <th>状态</th>
                  <th>规则统计（通/异/错）</th>
                  <th>总异常行</th>
                  <th>耗时</th>
                  <th>开始时间</th>
                </tr>
              </thead>
              <tbody>
                {unifiedRuns.map((item) => {
                  if (item.kind === 'rule') {
                    const r = item.run
                    const open = expandedRun?.id === r.id
                    return (
                      <Fragment key={item.key}>
                        <tr style={{ cursor: 'pointer' }} onClick={() => { void toggleExpandRun(r.id) }}>
                          <td>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</td>
                          <td className="num">#{r.id}</td>
                          <td>
                            <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                              <span className="tag">独立规则</span>
                              <span className="tag">{r.triggerType === 'schedule' ? '定时' : '手动'}</span>
                            </div>
                          </td>
                          <td>{r.scopeLabel}</td>
                          <td>
                            <StatusBadge
                              status={
                                r.status === 'running' ? 'running'
                                  : r.status === 'interrupted' ? 'interrupted'
                                    : r.status === 'failed' ? 'error'
                                      : r.status === 'partial' || r.errorRules > 0 ? 'partial'
                                        : r.failedRules > 0 ? 'anomaly' : 'passed'
                              }
                            />
                          </td>
                          <td className="num">
                            <span style={{ color: '#15803d' }}>{r.passedRules}</span> /{' '}
                            <span style={{ color: '#dc2626' }}>{r.failedRules}</span> /{' '}
                            <span style={{ color: '#d97706' }}>{r.errorRules}</span>
                            {(r.observedRules ?? 0) > 0 && (
                              <span style={{ color: 'var(--mon-suspected-strong)' }}> · 疑 {r.observedRules}</span>
                            )}
                            {' '}（共 {r.totalRules}）
                          </td>
                          <td className="num" style={{ fontWeight: 600, color: r.totalAnomalies > 0 ? '#dc2626' : '#15803d' }}>
                            {r.totalAnomalies.toLocaleString()}
                          </td>
                          <td className="num small muted">{r.elapsedMs != null ? `${(r.elapsedMs / 1000).toFixed(1)}s` : '—'}</td>
                          <td className="small muted">{formatTime(r.startedAt)}</td>
                        </tr>
                        {open && expandedRun?.results && (
                          <tr key={`exp-rule-${r.id}`}>
                            <td colSpan={9} style={{ background: 'var(--bg-2)', padding: '10px 14px' }}>
                              <table className="mon-table">
                                <thead>
                                  <tr><th>规则</th><th>模块</th><th>表</th><th>引擎</th><th>状态</th><th>异常 / 总行</th><th>耗时 / 错误</th><th style={{ width: 112 }}>看板</th></tr>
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
                                            : classifyRatioSeverity(res.anomalyRate, res.effectiveThresholds ?? normThresholds[res.module], res.anomalyRows))
                                          : null)
                                      : null
                                    const vis = sev ? severityVisual(sev) : null
                                    return (
                                      <tr key={res.id}>
                                        <td style={{ fontWeight: 600 }}>
                                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                            <span className="mon-trunc" style={{ maxWidth: 200 }} title={res.ruleName}>{res.ruleName}</span>
                                            <AnomalyKindBadge kind={resKind} module={res.module} compact />
                                          </span>
                                        </td>
                                        <td style={{ whiteSpace: 'nowrap' }}>{res.moduleLabel}</td>
                                        <td>
                                          <code className="mon-code-pill mon-trunc-code" title={res.datasetName}>{res.datasetName}</code>
                                          {res.tableDescription && (
                                            <div className="mon-table-desc" title={res.tableDescription}>{res.tableDescription}</div>
                                          )}
                                        </td>
                                        <td><EngineBadge engine={res.engineUsed as MonitorEngine} /></td>
                                        <td><StatusBadge status={res.status} severity={sev} /></td>
                                        <td className="num" style={{ whiteSpace: 'nowrap' }}>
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
                                          <a
                                            href={monitorRuleDashboardUrl(res.ruleId, res.id)}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="btn mon-btn-dashboard"
                                            title="在新标签页查看此次历史执行快照的看板"
                                          >
                                            <BarChart3 size={11} />查看看板<ExternalLink size={10} />
                                          </a>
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
                  }

                  const gr = item.run
                  const open = expandedGroupRun?.id === gr.id
                  return (
                    <Fragment key={item.key}>
                      <tr style={{ cursor: 'pointer' }} onClick={() => { void toggleExpandGroupRun(gr.id) }}>
                        <td>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</td>
                        <td className="num">G#{gr.id}</td>
                        <td>
                          <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span className="mon-sql-mode-badge" style={{ gap: 3 }}>
                              <FolderKanban size={10} />监控组
                            </span>
                            <span className="tag">{gr.triggerType === 'schedule' ? '定时' : '手动'}</span>
                          </div>
                        </td>
                        <td>
                          <strong>{gr.groupName || `监控组#${gr.groupId}`}</strong>
                          {gr.scopeLabel && <span className="small muted"> · {gr.scopeLabel}</span>}
                        </td>
                        <td>
                          <StatusBadge
                            status={
                              gr.status === 'running' ? 'running'
                                : gr.status === 'interrupted' ? 'interrupted'
                                  : gr.status === 'failed' ? 'error'
                                    : gr.status === 'partial' || gr.errorChecks > 0 ? 'partial'
                                      : gr.failedChecks > 0 ? 'anomaly' : 'passed'
                            }
                          />
                        </td>
                        <td className="num">
                          <span style={{ color: '#15803d' }}>{gr.passedChecks}</span> /{' '}
                          <span style={{ color: '#dc2626' }}>{gr.failedChecks}</span> /{' '}
                          <span style={{ color: '#d97706' }}>{gr.errorChecks}</span>
                          {(gr.observedChecks ?? 0) > 0 && (
                            <span style={{ color: 'var(--mon-suspected-strong)' }}> · 疑 {gr.observedChecks}</span>
                          )}
                          {' '}（共 {gr.totalChecks}）
                        </td>
                        <td className="num" style={{ fontWeight: 600, color: gr.totalAnomalies > 0 ? '#dc2626' : '#15803d' }}>
                          {gr.totalAnomalies.toLocaleString()}
                        </td>
                        <td className="num small muted">{gr.elapsedMs != null ? `${(gr.elapsedMs / 1000).toFixed(1)}s` : '—'}</td>
                        <td className="small muted">{formatTime(gr.startedAt)}</td>
                      </tr>
                      {open && expandedGroupRun?.results && (
                        <tr key={`exp-group-${gr.id}`}>
                          <td colSpan={9} style={{ background: 'var(--bg-2)', padding: '10px 14px' }}>
                            <table className="mon-table">
                              <thead>
                                <tr><th>表</th><th>校验项</th><th>模块</th><th>引擎</th><th>状态</th><th>异常 / 总行</th><th>耗时 / 错误</th><th style={{ width: 96 }}>结果</th></tr>
                              </thead>
                              <tbody>
                                {expandedGroupRun.results.map((res) => {
                                  const resKind = resolveAnomalyKind(res.module, res.anomalyKind)
                                  const isSus = resKind === 'suspected'
                                  const sev = res.status !== 'error'
                                    ? (isSus
                                      ? classifySuspectedSeverity(res.anomalyRows)
                                      : isRatioModule(res.module)
                                        ? (res.severity && res.severity !== 'error'
                                          ? res.severity
                                          : classifyRatioSeverity(res.anomalyRate, res.effectiveThresholds ?? normThresholds[res.module], res.anomalyRows))
                                        : null)
                                    : null
                                  const vis = sev ? severityVisual(sev) : null
                                  return (
                                    <tr key={res.id}>
                                      <td>
                                        <code className="mon-code-pill mon-trunc-code" title={res.datasetName}>{res.datasetName}</code>
                                        {res.tableDescription && (
                                          <div className="mon-table-desc" title={res.tableDescription}>{res.tableDescription}</div>
                                        )}
                                      </td>
                                      <td style={{ fontWeight: 600 }}>
                                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                          <span className="mon-trunc" style={{ maxWidth: 200 }} title={res.checkName}>{res.checkName}</span>
                                          <AnomalyKindBadge kind={resKind} module={res.module} compact />
                                        </span>
                                      </td>
                                      <td style={{ whiteSpace: 'nowrap' }}>{res.moduleLabel}</td>
                                      <td><EngineBadge engine={res.engineUsed as MonitorEngine} /></td>
                                      <td><StatusBadge status={res.status} severity={sev} /></td>
                                      <td className="num" style={{ whiteSpace: 'nowrap' }}>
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
                                          onClick={() => setGroupResultModal({ checkId: res.checkId, resultId: res.id })}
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

      {editing && (
        <ScheduleModal
          initial={editing === 'new' ? null : editing}
          tables={tables}
          rules={rules}
          groups={groups}
          onSaved={async () => {
            setEditing(null)
            await load()
          }}
          onClose={() => setEditing(null)}
        />
      )}

      {groupResultModal && (
        <GroupResultModal
          request={groupResultModal}
          specialChars={specialChars}
          onClose={() => setGroupResultModal(null)}
        />
      )}
    </>
  )
}

function ScheduleModal({
  initial,
  tables,
  rules,
  groups,
  onSaved,
  onClose,
}: {
  initial: MonitorSchedule | null
  tables: MonitorTable[]
  rules: MonitorRule[]
  groups: MonitorGroupSummary[]
  onSaved: () => Promise<void>
  onClose: () => void
}) {
  const [name, setName] = useState(initial?.name ?? '主数据日常巡检')
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)
  const [triggerType, setTriggerType] = useState<'daily_times' | 'interval'>(initial?.triggerType ?? 'daily_times')
  const [dailyTimes, setDailyTimes] = useState<string[]>(initial?.dailyTimes.length ? initial.dailyTimes : ['12:15', '23:15'])
  const [timeInput, setTimeInput] = useState('09:30')
  const [intervalDraft, setIntervalDraft] = useState<string>(String(initial?.intervalMinutes ?? 60))
  const [scopeType, setScopeType] = useState<'all' | 'modules' | 'tables' | 'rules' | 'groups'>(initial?.scopeType ?? 'all')
  const [scopeIds, setScopeIds] = useState<(string | number)[]>(initial?.scopeIds ?? [])
  const [forceRefresh, setForceRefresh] = useState(initial?.forceRefresh ?? false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const addTime = () => {
    const t = timeInput.trim().slice(0, 5)
    if (!t || dailyTimes.includes(t)) return
    setDailyTimes([...dailyTimes, t].sort())
  }

  const toggleScopeId = (val: string | number) => {
    setScopeIds((cur) => (cur.includes(val) ? cur.filter((x) => x !== val) : [...cur, val]))
  }

  const submit = async () => {
    setSaving(true)
    setError(null)
    try {
      const parsedInterval = intervalDraft.trim() === '' ? null : Number(intervalDraft)
      const payload = {
        name: name.trim(),
        enabled,
        triggerType,
        dailyTimes: triggerType === 'daily_times' ? dailyTimes : [],
        intervalMinutes: triggerType === 'interval' ? parsedInterval : null,
        scopeType,
        scopeIds: scopeType === 'all' ? [] : scopeIds,
        forceRefresh,
      }
      if (initial) await api.updateMonitorSchedule(initial.id, payload)
      else await api.createMonitorSchedule(payload)
      await onSaved()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalBackdrop className="mon-modal-bg" onClose={onClose}>
      <ModalDialog className="mon-modal" style={{ maxWidth: 620 }}>
        <div className="mon-modal-head">
          <CalendarClock size={16} />
          <h3>{initial ? `编辑定时计划 · ${initial.name}` : '新建定时监控计划'}</h3>
          <button type="button" className="icon-btn" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="mon-modal-body">
          {error && <div className="mon-inline-err">{error}</div>}
          <div className="mon-form-row">
            <label>计划名称</label>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：飞书主数据午晚自动巡检" />
          </div>
          <div className="mon-form-row">
            <label>触发模式</label>
            <div className="seg" style={{ margin: 0 }}>
              <button type="button" className={triggerType === 'daily_times' ? 'on' : ''} onClick={() => setTriggerType('daily_times')}>
                每日指定时间点
              </button>
              <button type="button" className={triggerType === 'interval' ? 'on' : ''} onClick={() => setTriggerType('interval')}>
                固定间隔（每隔 N 分钟）
              </button>
            </div>
          </div>

          {triggerType === 'daily_times' ? (
            <div className="mon-form-row">
              <label>执行时间点（北京时间，可添加多个，如配合飞书 12:00/23:00 更新设为 12:15、23:15）</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input type="time" value={timeInput} onChange={(e) => setTimeInput(e.target.value)} style={{ width: 140 }} />
                <button type="button" className="btn" onClick={addTime}><Plus size={12} />添加时间点</button>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                {dailyTimes.map((t) => (
                  <span key={t} className="mon-time-chip">
                    {t}
                    <button type="button" onClick={() => setDailyTimes(dailyTimes.filter((x) => x !== t))}>×</button>
                  </span>
                ))}
              </div>
            </div>
          ) : (
            <div className="mon-form-row">
              <label>执行间隔（分钟，1 ~ 10080）</label>
              <input
                type="number"
                min={1}
                max={10080}
                value={intervalDraft}
                onChange={(e) => setIntervalDraft(e.target.value)}
              />
            </div>
          )}

          <div className="mon-form-row">
            <label>监控覆盖范围</label>
            <select
              value={scopeType}
              onChange={(e) => { setScopeType(e.target.value as 'all' | 'modules' | 'tables' | 'rules' | 'groups'); setScopeIds([]) }}
            >
              <option value="all">全部已启用独立规则</option>
              <option value="groups">按监控组选择</option>
              <option value="modules">按监控模块选择</option>
              <option value="tables">按被监控表选择</option>
              <option value="rules">自定义勾选规则</option>
            </select>
            {scopeType === 'groups' && (
              groups.length === 0 ? (
                <div className="small muted">暂无可选择的监控组，请先在左侧「监控组」中新建。</div>
              ) : (
                <div className="mon-field-chips">
                  {groups.map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      className={'mon-field-chip' + (scopeIds.includes(g.id) ? ' on' : '')}
                      onClick={() => toggleScopeId(g.id)}
                    >
                      {g.name}{!g.enabled ? '（已停用）' : ''}（{g.tableCount}表 / {g.checkCount}项）
                    </button>
                  ))}
                </div>
              )
            )}
            {scopeType === 'modules' && (
              <div className="mon-field-chips">
                {ALL_MODULES.map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    className={'mon-field-chip' + (scopeIds.includes(m.key) ? ' on' : '')}
                    onClick={() => toggleScopeId(m.key)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}
            {scopeType === 'tables' && (
              <div className="mon-field-chips">
                {tables.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={'mon-field-chip' + (scopeIds.includes(t.id) ? ' on' : '')}
                    onClick={() => toggleScopeId(t.id)}
                  >
                    {t.datasetName}
                  </button>
                ))}
              </div>
            )}
            {scopeType === 'rules' && (
              <div className="mon-field-chips">
                {rules.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className={'mon-field-chip' + (scopeIds.includes(r.id) ? ' on' : '')}
                    onClick={() => toggleScopeId(r.id)}
                  >
                    {r.name}{!r.enabled ? '（已停用）' : ''}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
            <label className="mon-check-line">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              启用该定时计划
            </label>
            <label className="mon-check-line">
              <input type="checkbox" checked={forceRefresh} onChange={(e) => setForceRefresh(e.target.checked)} />
              每次触发强制重拉本地快照（不勾选则自动按观远 utime 判断）
            </label>
          </div>
        </div>
        <div className="mon-modal-foot">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => { void submit() }}>
            {saving && <Loader2 size={13} className="spin" />}
            保存计划
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}
