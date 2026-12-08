import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  History,
  Loader2,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Settings2,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  errorText,
  type CommonTableItem,
  type CommonTableSettings,
  type CommonTableSyncLog,
  type CommonTablesOverview,
  type DatasetHit,
} from '../../api'
import RequestMonitor from '../RequestMonitor'
import TopNav from '../TopNav'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { CatalogSyncBar } from '../DatasetPicker'
import { IconButton } from '../Tooltip'
import './commonTables.css'

type FilterKind = 'all' | 'ready' | 'attention' | 'disabled'
type ViewTab = 'tables' | 'logs'

const TRIGGER_LABELS: Record<CommonTableSyncLog['triggerType'], string> = {
  manual: '手动同步',
  schedule: '定时触发',
  startup_catchup: '启动补更',
  auto_init: '首次同步',
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 19).replace('T', ' ')
}

function fmtShortTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(5, 16).replace('T', ' ')
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null) return '—'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function scheduleLabel(t: Pick<CommonTableItem, 'triggerType' | 'dailyTimes' | 'intervalMinutes'>): string {
  if (t.triggerType === 'interval') {
    const mins = t.intervalMinutes ?? 60
    if (mins % 60 === 0 && mins >= 60) return `每 ${mins / 60} 小时`
    return `每 ${mins} 分钟`
  }
  const times = t.dailyTimes?.length ? t.dailyTimes : ['08:00']
  return `每天 ${times.join('、')}`
}

function ScheduleFields({
  triggerType,
  dailyTimes,
  intervalMinutes,
  onTriggerType,
  onDailyTimes,
  onIntervalMinutes,
}: {
  triggerType: 'daily_times' | 'interval'
  dailyTimes: string[]
  intervalMinutes: number
  onTriggerType: (v: 'daily_times' | 'interval') => void
  onDailyTimes: (v: string[]) => void
  onIntervalMinutes: (v: number) => void
}) {
  const [timeInput, setTimeInput] = useState('08:00')

  const addTime = () => {
    const t = timeInput.trim()
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(t)) return
    if (!dailyTimes.includes(t)) {
      onDailyTimes([...dailyTimes, t].sort())
    }
  }

  const removeTime = (target: string) => {
    onDailyTimes(dailyTimes.filter((x) => x !== target))
  }

  return (
    <>
      <div className="ct-field">
        <span className="ct-field-label">更新周期模式</span>
        <div className="ct-radio-row">
          <label className={'ct-radio-opt' + (triggerType === 'daily_times' ? ' on' : '')}>
            <input
              type="radio"
              checked={triggerType === 'daily_times'}
              onChange={() => onTriggerType('daily_times')}
            />
            按日固定时间点
          </label>
          <label className={'ct-radio-opt' + (triggerType === 'interval' ? ' on' : '')}>
            <input
              type="radio"
              checked={triggerType === 'interval'}
              onChange={() => onTriggerType('interval')}
            />
            固定间隔分钟
          </label>
        </div>
      </div>

      {triggerType === 'daily_times' ? (
        <div className="ct-field">
          <span className="ct-field-label">每日更新时间点（24 小时制）</span>
          <div className="ct-time-chips">
            {dailyTimes.map((t) => (
              <span key={t} className="ct-time-chip">
                {t}
                <button type="button" title="移除时间点" onClick={() => removeTime(t)}>
                  <X size={12} />
                </button>
              </span>
            ))}
            <input
              type="time"
              className="ct-input"
              value={timeInput}
              onChange={(e) => setTimeInput(e.target.value)}
              style={{ width: 112 }}
            />
            <button type="button" className="btn" onClick={addTime}>
              <Plus size={12} />添加时间点
            </button>
          </div>
          <span className="ct-field-hint">
            系统后端运行时按时间点自动检查更新；若离线错过窗口，下次启动后端后将自动补更。
          </span>
        </div>
      ) : (
        <div className="ct-field">
          <span className="ct-field-label">间隔分钟数（5 ~ 10080）</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="number"
              className="ct-input"
              min={5}
              max={10080}
              value={intervalMinutes}
              onChange={(e) => onIntervalMinutes(Math.max(5, Number(e.target.value) || 60))}
              style={{ width: 130 }}
            />
            <span className="muted small">分钟（如 60 = 每小时，360 = 每 6 小时）</span>
          </div>
        </div>
      )}
    </>
  )
}

function AddCommonTablesModal({
  existingIds,
  settings,
  onClose,
  onAdded,
  onCatalogSynced,
}: {
  existingIds: Set<string>
  settings: CommonTableSettings
  onClose: () => void
  onAdded: (msg: string) => Promise<void>
  onCatalogSynced?: () => void
}) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<DatasetHit[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [searchErr, setSearchErr] = useState<string | null>(null)
  const [searchSeq, setSearchSeq] = useState(0)
  const [selected, setSelected] = useState<DatasetHit[]>([])
  const [triggerType, setTriggerType] = useState<'daily_times' | 'interval'>(settings.defaultTriggerType)
  const [dailyTimes, setDailyTimes] = useState<string[]>(
    settings.defaultDailyTimes?.length ? settings.defaultDailyTimes : ['08:00'],
  )
  const [intervalMinutes, setIntervalMinutes] = useState<number>(settings.defaultIntervalMinutes || 60)
  const [syncNow, setSyncNow] = useState(true)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setHits(null)
      setSearching(false)
      setSearchErr(null)
      return
    }
    let alive = true
    setSearching(true)
    setSearchErr(null)
    const timer = setTimeout(() => {
      api
        .search(q)
        .then((res) => {
          if (alive) setHits(res)
        })
        .catch((e) => {
          if (alive) {
            setSearchErr(errorText(e))
            setHits(null)
          }
        })
        .finally(() => {
          if (alive) setSearching(false)
        })
    }, 160)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [query, searchSeq])

  const selectedIds = useMemo(() => new Set(selected.map((s) => s.id)), [selected])

  const toggleHit = (h: DatasetHit) => {
    if (existingIds.has(h.id)) return
    setSelected((cur) => (cur.some((x) => x.id === h.id) ? cur.filter((x) => x.id !== h.id) : [...cur, h]))
  }

  const submit = async () => {
    if (selected.length === 0) {
      setErr('请至少选择 1 个观远数据集')
      return
    }
    if (triggerType === 'daily_times' && dailyTimes.length === 0) {
      setErr('请至少保留 1 个每日更新时间点')
      return
    }
    setSaving(true)
    setErr(null)
    try {
      const res = await api.createCommonTables({
        datasetIds: selected.map((s) => s.id),
        enabled: true,
        triggerType,
        dailyTimes: triggerType === 'daily_times' ? dailyTimes : undefined,
        intervalMinutes: triggerType === 'interval' ? intervalMinutes : undefined,
        syncNow,
      })
      const msg =
        `已添加 ${res.created.length} 张常用表` +
        (syncNow && res.created.length > 0 ? '，正在后台同步至本机 Spark Local' : '') +
        (res.skipped.length > 0 ? `（跳过 ${res.skipped.length} 张已存在）` : '')
      await onAdded(msg)
      onClose()
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalBackdrop className="modal-bg" onClose={onClose}>
      <ModalDialog
        className="modal ct-modal ct-add-modal"
        minWidth={460}
        minHeight={380}
        aria-label="添加常用表"
      >
        <div className="panel-head">
          <span className="panel-title">添加常用表</span>
          <IconButton className="icon-btn" label="关闭" onClick={onClose}>
            <X size={15} />
          </IconButton>
        </div>
        <div className="ct-modal-body">
          {err && (
            <div className="ct-notice err">
              <span>{err}</span>
            </div>
          )}
          <div className="ct-field ct-picker-field">
            <div className="ct-field-head">
              <span className="ct-field-label">搜索并勾选观远数据集（支持多选）</span>
              {selected.length > 0 && (
                <span className="ct-selected-meta">
                  <span>已选 {selected.length} 张</span>
                  <button type="button" className="link" onClick={() => setSelected([])}>
                    清空已选
                  </button>
                </span>
              )}
            </div>
            <CatalogSyncBar
              compact
              onSynced={() => {
                setSearchSeq((n) => n + 1)
                onCatalogSynced?.()
              }}
            />
            <div className="search" style={{ margin: 0 }}>
              <Search size={14} className="muted" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入数据集名称搜索，如 dwd_product_product_info_df"
                spellCheck={false}
              />
              {query && (
                <IconButton label="清空" className="icon-btn" onClick={() => setQuery('')}>
                  <X size={13} />
                </IconButton>
              )}
            </div>
            {selected.length > 0 && (
              <div className="ct-selected-chips">
                {selected.map((s) => (
                  <span key={s.id} className="ct-selected-chip">
                    <Database size={11} />
                    {s.name}
                    <button type="button" onClick={() => toggleHit(s)}>
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="ct-picker-list">
              {searchErr && <div className="tree-empty">搜索失败：{searchErr}</div>}
              {!searchErr && searching && (
                <div className="tree-empty">
                  <Loader2 size={13} className="spin" /> 搜索中…
                </div>
              )}
              {!searchErr && !searching && !hits && (
                <div className="tree-empty">输入名称关键字搜索观远目录数据集</div>
              )}
              {!searchErr && !searching && hits?.length === 0 && <div className="tree-empty">未找到匹配数据集</div>}
              {!searchErr &&
                hits?.map((h) => {
                  const already = existingIds.has(h.id)
                  const picked = selectedIds.has(h.id)
                  return (
                    <div
                      key={h.id}
                      className={'ct-picker-row' + (already ? ' disabled' : picked ? ' selected' : '')}
                      onClick={() => toggleHit(h)}
                    >
                      <input type="checkbox" checked={already || picked} disabled={already} readOnly />
                      <Database size={13} className="icon-ds" />
                      <span className="list-name">{h.name}</span>
                      <span className="picker-path">{h.dirPath || '/'}</span>
                      {already ? (
                        <span className="tag">已添加</span>
                      ) : h.displayType ? (
                        <span className="tag">{h.displayType}</span>
                      ) : null}
                    </div>
                  )
                })}
            </div>
          </div>

          <ScheduleFields
            triggerType={triggerType}
            dailyTimes={dailyTimes}
            intervalMinutes={intervalMinutes}
            onTriggerType={setTriggerType}
            onDailyTimes={setDailyTimes}
            onIntervalMinutes={setIntervalMinutes}
          />

          <label className="ct-checkbox">
            <input type="checkbox" checked={syncNow} onChange={(e) => setSyncNow(e.target.checked)} />
            保存后立即同步到本地 Spark Local
          </label>
        </div>
        <div className="ct-modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving || selected.length === 0}
            onClick={() => void submit()}
          >
            {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            确认添加{selected.length > 0 ? `（${selected.length}）` : ''}
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}

function EditScheduleModal({
  item,
  onClose,
  onSaved,
}: {
  item: CommonTableItem
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const [enabled, setEnabled] = useState(item.enabled)
  const [triggerType, setTriggerType] = useState<'daily_times' | 'interval'>(item.triggerType)
  const [dailyTimes, setDailyTimes] = useState<string[]>(item.dailyTimes.length ? item.dailyTimes : ['08:00'])
  const [intervalMinutes, setIntervalMinutes] = useState<number>(item.intervalMinutes ?? 60)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const submit = async () => {
    if (triggerType === 'daily_times' && dailyTimes.length === 0) {
      setErr('请至少保留 1 个每日更新时间点')
      return
    }
    setSaving(true)
    setErr(null)
    try {
      await api.updateCommonTable(item.id, {
        enabled,
        triggerType,
        dailyTimes: triggerType === 'daily_times' ? dailyTimes : [],
        intervalMinutes: triggerType === 'interval' ? intervalMinutes : null,
      })
      await onSaved(`已更新「${item.datasetName}」的定时配置`)
      onClose()
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalBackdrop className="modal-bg" onClose={onClose}>
      <ModalDialog className="modal ct-modal" aria-label={`编辑定时策略 · ${item.datasetName}`}>
        <div className="panel-head">
          <span className="panel-title">编辑定时策略 · {item.datasetName}</span>
          <IconButton className="icon-btn" label="关闭" onClick={onClose}>
            <X size={15} />
          </IconButton>
        </div>
        <div className="ct-modal-body">
          {err && (
            <div className="ct-notice err">
              <span>{err}</span>
            </div>
          )}
          <label className="ct-checkbox">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            启用该常用表（启用后自动按计划同步，并在数据开发与数据监控中优先直读本机 Spark Local）
          </label>
          <ScheduleFields
            triggerType={triggerType}
            dailyTimes={dailyTimes}
            intervalMinutes={intervalMinutes}
            onTriggerType={setTriggerType}
            onDailyTimes={setDailyTimes}
            onIntervalMinutes={setIntervalMinutes}
          />
        </div>
        <div className="ct-modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void submit()}>
            {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            保存
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}

function SettingsModal({
  settings,
  onClose,
  onSaved,
}: {
  settings: CommonTableSettings
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const [maxRows, setMaxRows] = useState(String(settings.maxLocalRows))
  const [autoStart, setAutoStart] = useState(settings.autoStartSpark)
  const [triggerType, setTriggerType] = useState<'daily_times' | 'interval'>(settings.defaultTriggerType)
  const [dailyTimes, setDailyTimes] = useState<string[]>(
    settings.defaultDailyTimes?.length ? settings.defaultDailyTimes : ['08:00'],
  )
  const [intervalMinutes, setIntervalMinutes] = useState<number>(settings.defaultIntervalMinutes || 60)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const submit = async () => {
    const parsedRows = Number(maxRows)
    if (!Number.isInteger(parsedRows) || parsedRows < 10_000 || parsedRows > 5_000_000) {
      setErr('单表行数上限必须为 10,000 ~ 5,000,000 之间的整数')
      return
    }
    if (triggerType === 'daily_times' && dailyTimes.length === 0) {
      setErr('默认按日定时至少保留 1 个时间点')
      return
    }
    setSaving(true)
    setErr(null)
    try {
      await api.updateCommonTableSettings({
        maxLocalRows: parsedRows,
        autoStartSpark: autoStart,
        defaultTriggerType: triggerType,
        defaultDailyTimes: triggerType === 'daily_times' ? dailyTimes : settings.defaultDailyTimes,
        defaultIntervalMinutes: triggerType === 'interval' ? intervalMinutes : settings.defaultIntervalMinutes,
      })
      await onSaved('已保存常用表同步设置')
      onClose()
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalBackdrop className="modal-bg" onClose={onClose}>
      <ModalDialog className="modal ct-modal" aria-label="常用表同步设置">
        <div className="panel-head">
          <span className="panel-title">常用表同步设置</span>
          <IconButton className="icon-btn" label="关闭" onClick={onClose}>
            <X size={15} />
          </IconButton>
        </div>
        <div className="ct-modal-body">
          {err && (
            <div className="ct-notice err">
              <span>{err}</span>
            </div>
          )}
          <div className="ct-field">
            <span className="ct-field-label">本机 Spark 单表行数上限</span>
            <input
              type="number"
              className="ct-input"
              min={10000}
              max={5000000}
              step={10000}
              value={maxRows}
              onChange={(e) => setMaxRows(e.target.value)}
              style={{ width: 180 }}
            />
            <span className="ct-field-hint">
              默认 500,000 行（范围 10,000 ~ 5,000,000）。全局共享给常用表管理与数据监控的本机同步引擎。
            </span>
          </div>
          <label className="ct-checkbox">
            <input type="checkbox" checked={autoStart} onChange={(e) => setAutoStart(e.target.checked)} />
            同步或查询时自动拉起本机 spark-local
          </label>
          <ScheduleFields
            triggerType={triggerType}
            dailyTimes={dailyTimes}
            intervalMinutes={intervalMinutes}
            onTriggerType={setTriggerType}
            onDailyTimes={setDailyTimes}
            onIntervalMinutes={setIntervalMinutes}
          />
        </div>
        <div className="ct-modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void submit()}>
            {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            保存设置
          </button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}

export default function CommonTablesPage({ active = true }: { active?: boolean }) {
  const [data, setData] = useState<CommonTablesOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [viewTab, setViewTab] = useState<ViewTab>('tables')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<FilterKind>('all')
  const [showAdd, setShowAdd] = useState(false)
  const [editing, setEditing] = useState<CommonTableItem | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [busyBatch, setBusyBatch] = useState(false)
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const res = await api.commonTables()
      setData(res)
      setLoadErr(null)
    } catch (e) {
      setLoadErr(errorText(e))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (active) void load(data !== null)
  }, [active, load])

  const anySyncing = useMemo(() => {
    if (!data) return false
    return data.tables.some((t) => t.syncing) || data.recentLogs.some((l) => l.status === 'running')
  }, [data])

  useEffect(() => {
    clearTimeout(pollTimer.current)
    if (!active || !anySyncing) return
    pollTimer.current = setTimeout(() => {
      void load(true)
    }, 2000)
    return () => clearTimeout(pollTimer.current)
  }, [active, anySyncing, data, load])

  const tables = data?.tables ?? []
  const logs = data?.recentLogs ?? []
  const existingIds = useMemo(() => new Set(tables.map((t) => t.datasetId)), [tables])

  const stats = useMemo(() => {
    const enabled = tables.filter((t) => t.enabled)
    const ready = enabled.filter((t) => t.localReady)
    const attention = enabled.filter(
      (t) => !t.localReady || t.dueForSync || t.lastSyncStatus === 'failed',
    )
    const syncingCount = tables.filter((t) => t.syncing).length
    return {
      total: tables.length,
      enabled: enabled.length,
      ready: ready.length,
      attention: attention.length,
      syncingCount,
    }
  }, [tables])

  const filteredTables = useMemo(() => {
    const q = search.trim().toLowerCase()
    return tables.filter((t) => {
      if (filter === 'ready' && !(t.enabled && t.localReady)) return false
      if (filter === 'attention' && !(t.enabled && (!t.localReady || t.dueForSync || t.lastSyncStatus === 'failed')))
        return false
      if (filter === 'disabled' && t.enabled) return false
      if (!q) return true
      return (
        t.datasetName.toLowerCase().includes(q) ||
        t.dirPath.toLowerCase().includes(q) ||
        t.datasetId.toLowerCase().includes(q)
      )
    })
  }, [tables, filter, search])

  const handleToggleEnabled = async (item: CommonTableItem) => {
    try {
      await api.updateCommonTable(item.id, { enabled: !item.enabled })
      setNotice({
        ok: true,
        text: item.enabled ? `已停用「${item.datasetName}」，查询将恢复走观远接口` : `已启用「${item.datasetName}」`,
      })
      await load(true)
    } catch (e) {
      setNotice({ ok: false, text: `切换启停失败：${errorText(e)}` })
    }
  }

  const handleSyncOne = async (item: CommonTableItem, forceRefresh: boolean) => {
    try {
      const res = await api.syncCommonTable(item.id, forceRefresh)
      setNotice({
        ok: true,
        text: res.alreadyRunning
          ? `「${item.datasetName}」正在同步中`
          : forceRefresh
            ? `已触发「${item.datasetName}」强制重导至本机 Spark`
            : `已触发「${item.datasetName}」检查并同步`,
      })
      await load(true)
    } catch (e) {
      setNotice({ ok: false, text: `触发同步失败：${errorText(e)}` })
    }
  }

  const handleSyncAll = async (forceRefresh: boolean) => {
    if (busyBatch) return
    setBusyBatch(true)
    try {
      const res = await api.syncAllCommonTables({ forceRefresh })
      setNotice({
        ok: true,
        text:
          res.startedIds.length > 0
            ? `已启动 ${res.startedIds.length} 张常用表的${forceRefresh ? '强制重导' : '检查同步'}任务`
            : res.alreadyRunningIds.length > 0
              ? '所有启用常用表均已在同步中'
              : '当前没有已启用的常用表',
      })
      await load(true)
    } catch (e) {
      setNotice({ ok: false, text: `批量同步失败：${errorText(e)}` })
    } finally {
      setBusyBatch(false)
    }
  }

  const handleDelete = async (item: CommonTableItem) => {
    if (!window.confirm(`确定将「${item.datasetName}」移出常用表管理吗？（移出后不再定期同步，数据开发将改回走观远接口）`)) {
      return
    }
    try {
      await api.deleteCommonTable(item.id, false)
      setNotice({ ok: true, text: `已移除「${item.datasetName}」` })
      await load(true)
    } catch (e) {
      setNotice({ ok: false, text: `移除失败：${errorText(e)}` })
    }
  }

  return (
    <div className="ct-page">
      <header className="topbar">
        <TopNav page="common_tables" />
        <span className="grow" />
        {data && (
          <span
            className={'ct-spark-badge ' + (data.sparkStatus.listening ? 'on' : 'off')}
            title={`本机数据库：${data.sparkStatus.database} · 当前本地快照 ${data.sparkStatus.snapshotCount} 张`}
          >
            <Cpu size={12} />
            spark-local {data.sparkStatus.listening ? '在线' : '未启动'}
          </span>
        )}
        <RequestMonitor />
      </header>

      <div className="ct-body">
        <div className="ct-page-head">
          <div className="ct-page-title-wrap">
            <h1 className="ct-page-title">常用表管理</h1>
            <span className="ct-page-sub">
              定期同步观远常用数据集至本机 <code>spark-local</code>（<code>monitor_db</code>），数据开发与数据监控自动免观远直读
            </span>
          </div>
          <div className="ct-page-actions">
            <button type="button" className="btn" onClick={() => setShowSettings(true)} disabled={!data}>
              <Settings2 size={13} />同步设置
            </button>
            <button
              type="button"
              className="btn"
              disabled={busyBatch || stats.enabled === 0}
              title="逐一检查观远 utime/版本，有变更才导出更新"
              onClick={() => void handleSyncAll(false)}
            >
              {busyBatch ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
              全部检查更新
            </button>
            <button
              type="button"
              className="btn"
              disabled={busyBatch || stats.enabled === 0}
              title="忽略观远 utime 缓存，强制重新导出全部启用常用表"
              onClick={() => void handleSyncAll(true)}
            >
              <RotateCw size={13} />全部强制重导
            </button>
            <button type="button" className="btn primary" onClick={() => setShowAdd(true)} disabled={!data}>
              <Plus size={13} />添加常用表
            </button>
          </div>
        </div>
        {loadErr && (
          <div className="ct-notice err">
            <span>加载常用表管理失败：{loadErr}</span>
            <button type="button" className="link" onClick={() => void load()}>
              重试
            </button>
          </div>
        )}

        {notice && (
          <div className={'ct-notice ' + (notice.ok ? 'ok' : 'err')}>
            <span>{notice.text}</span>
            <IconButton className="icon-btn" label="关闭" onClick={() => setNotice(null)}>
              <X size={13} />
            </IconButton>
          </div>
        )}

        <div className="ct-banner">
          <div className="ct-banner-main">
            <Zap size={15} style={{ color: '#0f766e', flex: 'none' }} />
            <span>
              <strong>全局本地加速已生效：</strong>
              已启用且同步就绪的常用表，在「数据开发」（全命中常用表时）与「数据监控」（常规执行免查观远）中自动改走本机{' '}
              <code>spark-local</code>；后端离线错过更新时间时，下次启动会自动检测补更。
            </span>
          </div>
          {data?.startupCheck.checkedAt && (
            <span className="ct-banner-sub">
              最近启动检查：{fmtShortTime(data.startupCheck.checkedAt)}
              {data.startupCheck.triggeredIds.length > 0
                ? `（补更 ${data.startupCheck.triggeredIds.length} 张）`
                : '（均为最新）'}
            </span>
          )}
        </div>

        <div className="ct-stats">
          <div className="ct-stat-card">
            <span className="ct-stat-label">
              <Database size={12} />已配置常用表
            </span>
            <span className="ct-stat-val">{stats.total}</span>
            <span className="ct-stat-sub">其中 {stats.enabled} 张已启用自动加速</span>
          </div>
          <div className="ct-stat-card">
            <span className="ct-stat-label">
              <CheckCircle2 size={12} style={{ color: '#0f766e' }} />本地 Spark 已就绪
            </span>
            <span className="ct-stat-val" style={{ color: '#0f766e' }}>
              {stats.ready}
            </span>
            <span className="ct-stat-sub">
              {stats.syncingCount > 0 ? `正在同步 ${stats.syncingCount} 张…` : '数据开发/监控可直接免观远读取'}
            </span>
          </div>
          <div className="ct-stat-card">
            <span className="ct-stat-label">
              <AlertTriangle size={12} style={{ color: stats.attention > 0 ? '#b45309' : undefined }} />待更新 / 异常
            </span>
            <span className="ct-stat-val" style={{ color: stats.attention > 0 ? '#b45309' : undefined }}>
              {stats.attention}
            </span>
            <span className="ct-stat-sub">包含未同步、错过窗口待补更或上次失败</span>
          </div>
          <div className="ct-stat-card">
            <span className="ct-stat-label">
              <Cpu size={12} />单表同步行数上限
            </span>
            <span className="ct-stat-val">
              {data ? data.settings.maxLocalRows.toLocaleString() : '—'}
            </span>
            <span className="ct-stat-sub">
              默认定时：
              {data
                ? scheduleLabel({
                    triggerType: data.settings.defaultTriggerType,
                    dailyTimes: data.settings.defaultDailyTimes,
                    intervalMinutes: data.settings.defaultIntervalMinutes,
                  })
                : '—'}
            </span>
          </div>
        </div>

        <div className="ct-card">
          <div className="ct-toolbar">
            <div className="ct-tabs">
              <button
                type="button"
                className={viewTab === 'tables' ? 'on' : ''}
                onClick={() => setViewTab('tables')}
              >
                <Database size={13} />常用表列表（{tables.length}）
              </button>
              <button
                type="button"
                className={viewTab === 'logs' ? 'on' : ''}
                onClick={() => setViewTab('logs')}
              >
                <History size={13} />同步日志（{logs.length}）
              </button>
            </div>

            {viewTab === 'tables' && (
              <>
                <div className="ct-search">
                  <Search size={13} className="muted" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="筛选表名 / 目录 / ID"
                    spellCheck={false}
                  />
                  {search && (
                    <IconButton className="icon-btn" label="清空" onClick={() => setSearch('')}>
                      <X size={12} />
                    </IconButton>
                  )}
                </div>
                <div className="ct-filter-pills">
                  {(
                    [
                      ['all', '全部'],
                      ['ready', '已就绪'],
                      ['attention', '待更新/异常'],
                      ['disabled', '已停用'],
                    ] as [FilterKind, string][]
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={'ct-filter-pill' + (filter === k ? ' on' : '')}
                      onClick={() => setFilter(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </>
            )}

            <span className="grow" />
            <IconButton className="icon-btn" label="刷新状态" onClick={() => void load(true)}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} />
            </IconButton>
          </div>

          {loading && !data ? (
            <div className="ct-empty">
              <Loader2 size={18} className="spin" />
              <span>加载常用表配置中…</span>
            </div>
          ) : viewTab === 'tables' ? (
            filteredTables.length === 0 ? (
              <div className="ct-empty">
                <Database size={26} />
                <div>{tables.length === 0 ? '尚未配置任何常用表' : '没有符合筛选条件的常用表'}</div>
                {tables.length === 0 && (
                  <button type="button" className="btn primary" onClick={() => setShowAdd(true)}>
                    <Plus size={13} />添加第一张常用表
                  </button>
                )}
              </div>
            ) : (
              <div className="ct-table-wrap">
                <table className="ct-table">
                  <thead>
                    <tr>
                      <th style={{ width: 52 }}>启用</th>
                      <th>观远数据集 / 本地 Spark 表</th>
                      <th>定时更新计划</th>
                      <th>本地快照状态</th>
                      <th>最近同步 / 下次计划</th>
                      <th style={{ width: 220 }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredTables.map((t) => (
                      <tr key={t.id} className={t.enabled ? '' : 'disabled-row'}>
                        <td>
                          <button
                            type="button"
                            className={'ct-switch' + (t.enabled ? ' on' : '')}
                            role="switch"
                            aria-checked={t.enabled}
                            title={t.enabled ? '点击停用' : '点击启用'}
                            onClick={() => void handleToggleEnabled(t)}
                          />
                        </td>
                        <td>
                          <div className="ct-ds-name">
                            <span>{t.datasetName}</span>
                            {t.displayType && <span className="tag">{t.displayType}</span>}
                          </div>
                          <div className="ct-ds-meta">
                            {t.dirPath && <span>{t.dirPath}</span>}
                            <code className="ct-code">{t.sparkTable}</code>
                          </div>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="ct-sched-btn"
                            title="点击修改该表的定时更新规则"
                            onClick={() => setEditing(t)}
                          >
                            <CalendarClock size={12} />
                            {scheduleLabel(t)}
                          </button>
                        </td>
                        <td>
                          {t.syncing ? (
                            <span className="ct-pill running">
                              <Loader2 size={11} className="spin" />同步中…
                            </span>
                          ) : t.lastSyncStatus === 'failed' ? (
                            <span className="ct-pill err" title={t.lastSyncError ?? ''}>
                              <AlertTriangle size={11} />
                              {t.localReady ? '上次更新失败（保留旧快照）' : '同步失败'}
                            </span>
                          ) : t.localReady ? (
                            <span className="ct-pill ready">
                              <CheckCircle2 size={11} />
                              本地就绪 · {(t.snapshot?.rowCount ?? 0).toLocaleString()} 行
                            </span>
                          ) : (
                            <span className="ct-pill warn">
                              <Clock size={11} />待首次同步
                            </span>
                          )}
                          <div className="ct-ds-meta">
                            {t.snapshot?.sourceUtime && <span>观远更新：{t.snapshot.sourceUtime.slice(0, 16)}</span>}
                            {t.dueForSync && !t.syncing && (
                              <span style={{ color: '#b45309', fontWeight: 600 }}>待补更</span>
                            )}
                          </div>
                          {t.lastSyncError && (
                            <div className="ct-err-text" title={t.lastSyncError}>
                              {t.lastSyncError}
                            </div>
                          )}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <div style={{ fontSize: 12 }}>
                            最近：{fmtShortTime(t.lastSyncAt)}
                            {t.lastSyncAction === 'reused' && <span className="muted">（无变更复用）</span>}
                            {t.lastSyncAction === 'refreshed' && <span className="muted">（已刷新）</span>}
                            {t.lastSyncDurationMs != null && (
                              <span className="muted"> · {fmtDuration(t.lastSyncDurationMs)}</span>
                            )}
                          </div>
                          <div className="ct-ds-meta">
                            下次：{t.enabled ? fmtShortTime(t.nextRunAt) : '已停用'}
                          </div>
                        </td>
                        <td>
                          <div className="ct-actions">
                            <button
                              type="button"
                              className="btn"
                              disabled={t.syncing}
                              title="检查观远是否有变更，有变更则更新本地 Spark"
                              onClick={() => void handleSyncOne(t, false)}
                            >
                              <RefreshCw size={11} className={t.syncing ? 'spin' : ''} />检查更新
                            </button>
                            <button
                              type="button"
                              className="btn"
                              disabled={t.syncing}
                              title="强制从观远重新导出并覆盖本地 Parquet"
                              onClick={() => void handleSyncOne(t, true)}
                            >
                              <RotateCw size={11} />强导
                            </button>
                            <button
                              type="button"
                              className="btn danger"
                              title="移出常用表管理"
                              onClick={() => void handleDelete(t)}
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : logs.length === 0 ? (
            <div className="ct-empty">
              <History size={24} />
              <span>暂无同步历史记录</span>
            </div>
          ) : (
            <div className="ct-table-wrap">
              <table className="ct-table">
                <thead>
                  <tr>
                    <th>开始时间</th>
                    <th>数据集</th>
                    <th>触发方式</th>
                    <th>结果</th>
                    <th>行数</th>
                    <th>耗时</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((l) => (
                    <tr key={l.id}>
                      <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                        {fmtTime(l.startedAt)}
                      </td>
                      <td>
                        <strong>{l.datasetName}</strong>
                      </td>
                      <td>
                        <span className="tag">
                          {TRIGGER_LABELS[l.triggerType] ?? l.triggerType}
                          {l.forceRefresh ? ' · 强导' : ''}
                        </span>
                      </td>
                      <td>
                        {l.status === 'running' ? (
                          <span className="ct-pill running">
                            <Loader2 size={11} className="spin" />同步中
                          </span>
                        ) : l.status === 'succeeded' ? (
                          <span className="ct-pill ready">已刷新</span>
                        ) : l.status === 'reused' ? (
                          <span className="ct-pill neutral">无变更复用</span>
                        ) : (
                          <span className="ct-pill err">
                            {l.status === 'interrupted' ? '中断' : '失败'}
                          </span>
                        )}
                      </td>
                      <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {l.rowCount != null ? l.rowCount.toLocaleString() : '—'}
                      </td>
                      <td style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtDuration(l.elapsedMs)}</td>
                      <td style={{ maxWidth: 320 }}>
                        {l.error ? (
                          <span className="bad-text" title={l.error}>
                            {l.error}
                          </span>
                        ) : l.sourceUtime ? (
                          <span className="muted small">源更新：{l.sourceUtime}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {showAdd && data && (
        <AddCommonTablesModal
          existingIds={existingIds}
          settings={data.settings}
          onClose={() => setShowAdd(false)}
          onCatalogSynced={() => void load(true)}
          onAdded={async (msg) => {
            setNotice({ ok: true, text: msg })
            await load(true)
          }}
        />
      )}

      {editing && (
        <EditScheduleModal
          item={editing}
          onClose={() => setEditing(null)}
          onSaved={async (msg) => {
            setNotice({ ok: true, text: msg })
            await load(true)
          }}
        />
      )}

      {showSettings && data && (
        <SettingsModal
          settings={data.settings}
          onClose={() => setShowSettings(false)}
          onSaved={async (msg) => {
            setNotice({ ok: true, text: msg })
            await load(true)
          }}
        />
      )}
    </div>
  )
}
