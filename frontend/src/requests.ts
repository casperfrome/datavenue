import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { Page } from './route'

/** Live record of API calls & backend async tasks, shown in the floating TaskDock, topbar RequestMonitor and inline views. */
export type ReqStatus = 'pending' | 'ok' | 'error' | 'aborted'

export interface BackendTask {
  id: string
  kind: string
  label: string
  method: string
  path: string
  status: 'pending' | 'ok' | 'error'
  startedAt: string | null
  endedAt: string | null
  elapsedMs: number
  progressText?: string | null
  done?: number | null
  total?: number | null
  error?: string | null
  page?: Page
}

export interface RequestEntry {
  id: number
  key: string | null
  source: 'http' | 'backend'
  backendId?: string
  kind?: string
  label: string
  method: string
  /** Always includes the `/api` prefix, matching FastAPI routes and browser DevTools. */
  path: string
  startedAt: number
  endedAt: number | null
  status: ReqStatus
  httpStatus: number | null
  error: string | null
  progressText?: string | null
  done?: number | null
  total?: number | null
  page?: Page
  /** Quiet polling / heartbeat / prefetch call: hidden by default unless "显示轮询" is toggled on. */
  quiet: boolean
  /** Async trigger POST that immediately hands off to a backend task on success. */
  asyncTrigger?: boolean
  /** Dismissed from the floating bottom-right TaskDock (kept in topbar RequestMonitor history). */
  dismissed?: boolean
  /** Failed entries the monitor has already shown. */
  seen: boolean
  retry?: () => void
  abort?: () => void
}

/** Who a call belongs to: lets the monitor retry or cancel it through the view that made it. */
export interface Owner {
  /** A new call with the same key replaces the owner's finished entries. */
  key?: string
  label?: string
  retry?: () => void
  abort?: () => void
  signal?: AbortSignal
  /** Keep a cancelled call in the monitor; otherwise one dropped by navigation just disappears. */
  keepAborted?: boolean
  /** Background refresh / polling that should not clutter the main list or TaskDock. */
  quiet?: boolean
  /** Internal callback used by `useRequest` to capture the endpoint being called. */
  onStart?: (method: string, path: string) => void
}

const MAX_NORMAL = 40
const MAX_QUIET = 30
let entries: RequestEntry[] = []
let nextId = 1
const listeners = new Set<() => void>()
const asyncTriggerListeners = new Set<() => void>()
const knownBackendIds = new Set<string>()
let hasSyncedBackend = false

function set(next: RequestEntry[]) {
  entries = next
  listeners.forEach((l) => l())
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

export const useRequests = () => useSyncExternalStore(subscribe, () => entries)

export function onAsyncTaskTriggered(listener: () => void) {
  asyncTriggerListeners.add(listener)
  return () => { asyncTriggerListeners.delete(listener) }
}

export function notifyAsyncTaskTriggered() {
  asyncTriggerListeners.forEach((l) => l())
}

// Polling, as-you-type and background prefetch calls would bury real tasks if shown by default.
const QUIET = [
  /^\/tasks\/active$/,
  /^\/auth\/status$/,
  /^\/lineage-index$/,
  /^\/exports$/,
  /^\/etl-sql$/,
  /^\/catalog$/,
  /^\/catalog\/search$/,
  /^\/catalog\/names$/,
  /^\/models\/lineage$/,
  /^\/perf\/sync$/,
  /^\/perf\/overview$/,
  /^\/perf\/quick-audit$/,
  /^\/perf\/batch-explain$/,
  /^\/perf\/downstream\/batch$/,
  /^\/perf\/runs\/[^/]+$/,
]

const ASYNC_TRIGGERS = [
  /^\/monitor\/runs$/,
  /^\/monitor\/groups\/[^/]+\/runs$/,
  /^\/monitor\/schedules\/[^/]+\/run$/,
  /^\/common-tables\/sync-all$/,
  /^\/common-tables\/[^/]+\/sync$/,
  /^\/exports\/[^/]+$/,
  /^\/lineage-index$/,
  /^\/etl-sql$/,
  /^\/perf\/sync$/,
  /^\/perf\/quick-audit$/,
  /^\/perf\/batch-explain$/,
  /^\/perf\/downstream\/batch$/,
  /^\/perf\/runs$/,
  /^\/auth\/login$/,
]

const LABELS: [RegExp, string][] = [
  [/^\/tasks\/active$/, '同步后台任务状态'],
  [/^\/sql\/format$/, '格式化 SQL'],
  [/^\/auth\/status$/, '检查登录状态'],
  [/^\/auth\/login$/, '观远扫码登录'],
  [/^\/favorites(\/|$)/, '收藏'],
  [/^\/query$/, 'SQL 查询'],
  [/^\/catalog\/sync$/, '同步目录'],
  [/^\/catalog\/tree$/, '目录树'],
  [/^\/catalog\/search$/, '搜索数据集'],
  [/^\/catalog\/names$/, '数据集名称表'],
  [/^\/catalog\/lookup$/, '查找数据集'],
  [/^\/catalog$/, '目录概览'],
  [/^\/datasets\/columns$/, '读取字段'],
  [/^\/datasets\/[^/]+\/etl$/, '读取 ETL'],
  [/^\/datasets\/[^/]+\/lineage$/, '字段血缘'],
  [/^\/datasets\/[^/]+\/impact$/, '下游字段'],
  [/^\/datasets\/[^/]+\/impact-check$/, '观远字段校验'],
  [/^\/datasets\/[^/]+\/field-cards$/, '字段卡片'],
  [/^\/datasets\/[^/]+\/atlas$/, '观远血缘'],
  [/^\/datasets\/[^/]+\/downstream$/, '下游依赖'],
  [/^\/datasets\/[^/]+$/, '数据集详情'],
  [/^\/lineage-index$/, '下游字段索引'],
  [/^\/etl-sql\/[^/]+\/file$/, '打开 SQL 文件'],
  [/^\/etl-sql$/, 'ETL 批量转 SQL'],
  [/^\/history$/, '查询历史'],
  [/^\/models\/lineage$/, '模型血缘'],
  [/^\/models(\/|$)/, '数据模型'],
  [/^\/model-categories(\/|$)/, '模型分类'],
  [/^\/(saved|folders)(\/|$)/, 'SQL 文件'],
  [/^\/exports\/[^/]+$/, '发起导出数据集'],
  [/^\/exports$/, '导出任务列表'],
  [/^\/docs\/import-feishu$/, '导入飞书文档'],
  [/^\/docs\/[^/]+\/sync$/, '重同步飞书文档'],
  [/^\/docs(\/|$)/, '文档'],
  [/^\/doc-folders(\/|$)/, '文档目录'],
  [/^\/credentials\/deepseek\/test$/, '测试 DeepSeek 凭证'],
  [/^\/credentials\/deepseek$/, '保存 DeepSeek 凭证'],
  [/^\/credentials\/feishu\/test$/, '测试飞书凭证'],
  [/^\/credentials$/, '凭证状态'],
  [/^\/monitor\/settings$/, '监控全局设置'],
  [/^\/monitor\/spark\/status$/, '本机 Spark 状态'],
  [/^\/monitor\/dashboard$/, '监控总览'],
  [/^\/monitor\/groups\/[^/]+\/runs$/, '执行监控组'],
  [/^\/monitor\/groups\/preview-sql$/, '预览监控组 SQL'],
  [/^\/monitor\/groups(\/|$)/, '监控组'],
  [/^\/monitor\/group-runs(\/|$)/, '监控组运行记录'],
  [/^\/monitor\/group-results(\/|$)/, '监控组校验结果'],
  [/^\/monitor\/group-checks(\/|$)/, '监控组校验项'],
  [/^\/monitor\/standard-pks\/probe-sql$/, '解析标准编码 SQL'],
  [/^\/monitor\/tables\/[^/]+\/refresh-schema$/, '刷新表字段结构'],
  [/^\/monitor\/tables\/[^/]+\/sync-snapshot$/, '同步表 Spark 快照'],
  [/^\/monitor\/tables\/[^/]+\/sample-values$/, '采样字段值'],
  [/^\/monitor\/tables(\/|$)/, '被监控表'],
  [/^\/monitor\/standard-pks\/validate$/, '校验标准编码'],
  [/^\/monitor\/standard-pks\/[^/]+\/validate$/, '重新校验标准编码'],
  [/^\/monitor\/standard-pks\/[^/]+\/refresh-schema$/, '刷新标准编码字段'],
  [/^\/monitor\/standard-pks\/[^/]+\/sync-snapshot$/, '同步标准编码快照'],
  [/^\/monitor\/standard-pks(\/|$)/, '标准编码'],
  [/^\/monitor\/special-chars\/reset-defaults$/, '重置默认特殊字符'],
  [/^\/monitor\/special-chars(\/|$)/, '特殊字符表'],
  [/^\/monitor\/rules\/preview-sql$/, '预览监控 Spark SQL'],
  [/^\/monitor\/rules\/[^/]+\/history$/, '规则历史趋势'],
  [/^\/monitor\/rules(\/|$)/, '监控规则'],
  [/^\/monitor\/validate-filter$/, '校验过滤条件'],
  [/^\/monitor\/content-logic\/generate-regex$/, 'AI 生成正则'],
  [/^\/ai\/logs$/, 'AI 调用日志'],
  [/^\/monitor\/schedules\/[^/]+\/run$/, '执行定时监控计划'],
  [/^\/monitor\/schedules(\/|$)/, '定时监控计划'],
  [/^\/monitor\/runs\/[^/]+$/, '监控批次详情'],
  [/^\/monitor\/runs$/, '监控批次'],
  [/^\/monitor\/results\/[^/]+$/, '监控异常明细'],
  [/^\/perf\/overview$/, '性能分析概览'],
  [/^\/perf\/rankings$/, '统一性能主榜'],
  [/^\/perf\/tasks\/[^/]+\/error$/, '拉取任务报错日志'],
  [/^\/perf\/etls\/[^/]+\/downstream$/, '核验下游卡片消费'],
  [/^\/perf\/downstream\/batch$/, '批量核验下游卡片'],
  [/^\/perf\/leaderboard$/, '观远线上慢 ETL 巡检榜'],
  [/^\/perf\/quick-audit$/, '目录静态快评'],
  [/^\/perf\/batch-explain$/, '批量 Spark EXPLAIN'],
  [/^\/perf\/sync$/, '预同步观远 ETL 元数据'],
  [/^\/perf\/etls\/[^/]+\/online-history$/, '查询观远线上耗时'],
  [/^\/perf\/etls\/[^/]+$/, '读取 ETL 性能详情'],
  [/^\/perf\/etls$/, '加载 ETL 目录'],
  [/^\/perf\/inputs\/[^/]+\/prepare$/, '准备本机分析输入表'],
  [/^\/perf\/runs\/[^/]+\/probes$/, '运行观远线上轻探针'],
  [/^\/perf\/runs\/[^/]+$/, '性能分析报告'],
  [/^\/perf\/runs$/, '发起 ETL 性能分析'],
]

let ambient: Owner | null = null

/** Run `fn`, attributing the API calls it starts synchronously to `owner`. */
export function withOwner<T>(owner: Owner, fn: () => T): T {
  const prev = ambient
  ambient = owner
  try {
    return fn()
  } finally {
    ambient = prev
  }
}

export const currentOwner = () => ambient

function prune(list: RequestEntry[]) {
  let next = list
  for (const isQuiet of [false, true]) {
    const cap = isQuiet ? MAX_QUIET : MAX_NORMAL
    while (next.filter((x) => x.quiet === isQuiet).length > cap) {
      const idx = next.findLastIndex((x) => x.quiet === isQuiet && x.status !== 'pending')
      if (idx < 0) break
      next = next.filter((_, j) => j !== idx)
    }
  }
  return next
}

export function isAsyncTriggerPath(method: string, rawPath: string) {
  const path = rawPath.split('?')[0]
  return method === 'POST' && ASYNC_TRIGGERS.some((r) => r.test(path))
}

/** Register an HTTP call; returns how to settle it. Quiet calls are still recorded for optional debugging. */
export function track(method: string, fullPath: string, owner: Owner | null) {
  const rawPath = fullPath.split('?')[0]
  const quiet = Boolean(owner?.quiet || (method === 'GET' && QUIET.some((r) => r.test(rawPath))))
  const asyncTrigger = isAsyncTriggerPath(method, rawPath)
  let shown = fullPath
  try { shown = decodeURIComponent(fullPath) } catch { /* keep it encoded */ }
  const apiPath = shown.startsWith('/api') ? shown : '/api' + shown
  const label = owner?.label ?? LABELS.find(([r]) => r.test(rawPath))?.[1] ?? `${method} ${apiPath}`
  owner?.onStart?.(method, apiPath)

  const e: RequestEntry = {
    id: nextId++,
    key: owner?.key ?? null,
    source: 'http',
    label,
    method,
    path: apiPath,
    startedAt: Date.now(),
    endedAt: null,
    status: 'pending',
    httpStatus: null,
    error: null,
    quiet,
    asyncTrigger,
    dismissed: false,
    seen: quiet,
    retry: owner?.retry,
    abort: owner?.abort,
  }
  const next = prune([e, ...entries.filter((x) => !(e.key && x.key === e.key && x.status !== 'pending'))])
  set(next)

  return (status: Exclude<ReqStatus, 'pending'>, httpStatus: number | null, error: string | null) => {
    if (status === 'aborted' && !owner?.keepAborted) {
      set(entries.filter((x) => x.id !== e.id))
      return
    }
    set(entries.map((x) => (x.id === e.id
      ? {
          ...x,
          status,
          httpStatus,
          error,
          endedAt: Date.now(),
          // When an async trigger POST succeeds, hide it from TaskDock so the backend task takes over cleanly.
          dismissed: x.dismissed || (status === 'ok' && Boolean(x.asyncTrigger)),
          seen: x.seen || (status === 'error' && x.quiet),
        }
      : x)))
  }
}

/** Merge backend async task snapshot (`GET /api/tasks/active`) into the unified store. */
export function syncBackendTasks(payload: { active: BackendTask[]; recent: BackendTask[] }) {
  const now = Date.now()
  const activeMap = new Map(payload.active.map((t) => [t.id, t]))
  const recentMap = new Map(payload.recent.map((t) => [t.id, t]))

  let changed = false
  const handledActive = new Set<string>()

  let next = entries.map((e) => {
    if (e.source !== 'backend' || !e.backendId) return e
    const activeTask = activeMap.get(e.backendId)
    if (activeTask) {
      handledActive.add(e.backendId)
      const expectedStart = Math.max(0, now - Math.max(0, activeTask.elapsedMs || 0))
      // Keep client start monotonic to avoid jitter; only re-anchor on large drift (>3s).
      const nextStart = Math.abs(expectedStart - e.startedAt) > 3000 ? expectedStart : e.startedAt
      if (
        e.status !== 'pending'
        || e.label !== activeTask.label
        || e.path !== activeTask.path
        || e.progressText !== (activeTask.progressText ?? null)
        || e.done !== (activeTask.done ?? null)
        || e.total !== (activeTask.total ?? null)
        || e.startedAt !== nextStart
      ) {
        changed = true
        return {
          ...e,
          label: activeTask.label,
          method: activeTask.method,
          path: activeTask.path,
          status: 'pending' as const,
          startedAt: nextStart,
          endedAt: null,
          error: null,
          progressText: activeTask.progressText ?? null,
          done: activeTask.done ?? null,
          total: activeTask.total ?? null,
          page: activeTask.page ?? e.page,
          dismissed: false,
        }
      }
      return e
    }
    if (e.status === 'pending') {
      changed = true
      const fin = recentMap.get(e.backendId)
      if (fin) {
        const finalElapsed = Math.max(0, fin.elapsedMs || 0)
        return {
          ...e,
          label: fin.label,
          status: fin.status === 'error' ? ('error' as const) : ('ok' as const),
          error: fin.error ?? null,
          progressText: fin.progressText ?? e.progressText,
          done: fin.done ?? e.done,
          total: fin.total ?? e.total,
          startedAt: now - finalElapsed,
          endedAt: now,
          seen: fin.status === 'error' ? false : e.seen,
          dismissed: false,
        }
      }
      return { ...e, status: 'ok' as const, endedAt: now, dismissed: false }
    }
    return e
  })

  const added: RequestEntry[] = []

  // Add newly observed active backend tasks.
  for (const t of payload.active) {
    knownBackendIds.add(t.id)
    if (handledActive.has(t.id)) continue
    changed = true
    added.push({
      id: nextId++,
      key: `backend:${t.id}`,
      source: 'backend',
      backendId: t.id,
      kind: t.kind,
      label: t.label,
      method: t.method,
      path: t.path,
      startedAt: Math.max(0, now - Math.max(0, t.elapsedMs || 0)),
      endedAt: null,
      status: 'pending',
      httpStatus: null,
      error: null,
      progressText: t.progressText ?? null,
      done: t.done ?? null,
      total: t.total ?? null,
      page: t.page,
      quiet: false,
      dismissed: false,
      seen: false,
    })
  }

  // Handle tasks that both started and finished between two polls (skip pre-existing history on initial load).
  for (const t of payload.recent) {
    if (knownBackendIds.has(t.id)) continue
    knownBackendIds.add(t.id)
    if (!hasSyncedBackend) continue
    changed = true
    const finalElapsed = Math.max(0, t.elapsedMs || 0)
    added.push({
      id: nextId++,
      key: `backend:${t.id}`,
      source: 'backend',
      backendId: t.id,
      kind: t.kind,
      label: t.label,
      method: t.method,
      path: t.path,
      startedAt: Math.max(0, now - finalElapsed),
      endedAt: now,
      status: t.status === 'error' ? 'error' : 'ok',
      httpStatus: null,
      error: t.error ?? null,
      progressText: t.progressText ?? null,
      done: t.done ?? null,
      total: t.total ?? null,
      page: t.page,
      quiet: false,
      dismissed: false,
      seen: t.status !== 'error',
    })
  }

  hasSyncedBackend = true

  if (added.length > 0) {
    next = prune([...added, ...next])
  }
  if (changed) set(next)
}

export const markSeen = () => {
  if (entries.some((x) => x.status === 'error' && !x.seen && !x.quiet)) {
    set(entries.map((x) => (x.status === 'error' && !x.quiet ? { ...x, seen: true } : x)))
  }
}

export const clearFinished = () => set(entries.filter((x) => x.status === 'pending'))

export const dismissDockEntry = (id: number) => {
  if (entries.some((x) => x.id === id && !x.dismissed)) {
    set(entries.map((x) => (x.id === id ? { ...x, dismissed: true, seen: true } : x)))
  }
}

export const dismissFinishedDock = () => {
  if (entries.some((x) => x.status !== 'pending' && !x.dismissed)) {
    set(entries.map((x) => (x.status !== 'pending' ? { ...x, dismissed: true, seen: true } : x)))
  }
}

/** Remove stale retry callbacks once the owning view or tab has closed. */
export function detachOwner(key: string) {
  if (entries.some((x) => x.key === key && (x.retry || x.abort))) {
    set(entries.map((x) => (x.key === key ? { ...x, retry: undefined } : x)))
  }
}

/** Timing, endpoint and outcome of one request, as status lines show it. */
export interface ReqState {
  startedAt: number | null
  endedAt: number | null
  error: unknown
  method?: string
  path?: string
}

export interface Req<T> extends ReqState {
  data: T | null
  loading: boolean
  retry: () => void
}

/**
 * Load `fn()` whenever `deps` change (pass `null` to stay idle), cancelling the previous call so a late answer
 * never overwrites a newer one. `fn` must start its API call synchronously so the call is attributed to this view.
 */
export function useRequest<T>(fn: (() => Promise<T>) | null, deps: unknown[], opts: { keepData?: boolean } = {}): Req<T> {
  const [state, setState] = useState<{ data: T | null } & ReqState>({ data: null, startedAt: null, endedAt: null, error: null })
  const [nonce, setNonce] = useState(0)
  const retry = useCallback(() => setNonce((n) => n + 1), [])
  const fnRef = useRef(fn)
  fnRef.current = fn
  const key = 'req-' + useId()
  const lastNonce = useRef(nonce)
  const keep = useRef(opts.keepData)
  keep.current = opts.keepData
  const idle = fn === null

  useEffect(() => {
    const f = fnRef.current
    const isRetry = lastNonce.current !== nonce
    lastNonce.current = nonce
    if (!f) {
      setState({ data: null, startedAt: null, endedAt: null, error: null })
      return
    }
    const ctl = new AbortController()
    const startedAt = Date.now()
    let capturedMethod: string | undefined
    let capturedPath: string | undefined
    let p: Promise<T>
    try {
      p = withOwner({
        key,
        retry,
        signal: ctl.signal,
        onStart: (method, path) => {
          if (!capturedPath) {
            capturedMethod = method
            capturedPath = path
          }
        },
      }, f)
    } catch (e) {
      p = Promise.reject(e)
    }
    setState((s) => ({
      data: isRetry || keep.current ? s.data : null,
      startedAt,
      endedAt: null,
      error: null,
      method: capturedMethod,
      path: capturedPath,
    }))
    p.then(
      (data) => {
        if (!ctl.signal.aborted) {
          setState({ data, startedAt, endedAt: Date.now(), error: null, method: capturedMethod, path: capturedPath })
        }
      },
      (error) => {
        if (!ctl.signal.aborted) {
          setState((s) => ({ data: s.data, startedAt, endedAt: Date.now(), error, method: capturedMethod, path: capturedPath }))
        }
      },
    )
    return () => ctl.abort()
  }, [...deps, nonce, idle, key, retry])

  useEffect(() => () => detachOwner(key), [key])

  return { ...state, loading: state.startedAt !== null && state.endedAt === null, retry }
}

/** Milliseconds since `startedAt`, ticking while the request is still running. */
export function useElapsed(startedAt: number | null, endedAt: number | null) {
  const running = startedAt !== null && endedAt === null
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(t)
  }, [running, startedAt])
  if (startedAt === null) return 0
  return Math.max(0, (endedAt ?? now) - startedAt)
}

/** Format duration cleanly: `0.8s`, `12.4s`, `1m 05s`, `1h 02m 05s`. */
export function formatDuration(ms: number) {
  const safe = Math.max(0, ms)
  if (safe < 60_000) return (safe / 1000).toFixed(1) + 's'
  const totalSec = Math.floor(safe / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`
  return `${m}m ${String(s).padStart(2, '0')}s`
}

export const seconds = formatDuration
