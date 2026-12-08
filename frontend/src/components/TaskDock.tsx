import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Loader2,
  RotateCw,
  Square,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import {
  dismissDockEntry,
  dismissFinishedDock,
  onAsyncTaskTriggered,
  syncBackendTasks,
  useRequests,
  type RequestEntry,
} from '../requests'
import { navigate, usePage, type Page } from '../route'
import { Elapsed } from './RequestStatus'

const GET_SHOW_DELAY_MS = 250
const OK_LINGER_MS = 4000
const POLL_ACTIVE_MS = 1500
const POLL_IDLE_MS = 10_000

const PAGE_LABEL: Record<Page, string> = {
  home: '数据开发',
  metrics: '指标管理',
  ontology: 'Ontology',
  docs: '文档',
  credentials: '凭证管理',
  monitor: '数据监控',
  common_tables: '常用表管理',
  performance: '性能分析',
}

/** Clickable `METHOD /api/...` pill that copies the endpoint to the clipboard with brief feedback. */
export function CopyableEndpoint({ method, path, className = 'task-path-btn' }: { method: string; path: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const text = `${method} ${path}`

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const onCopy = (ev: React.MouseEvent) => {
    ev.stopPropagation()
    const mark = () => {
      setCopied(true)
      clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1200)
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(mark).catch(() => {})
    }
  }

  return (
    <button
      type="button"
      className={className + (copied ? ' copied' : '')}
      title={`点击复制接口：${text}`}
      onClick={onCopy}
    >
      <code className="task-path-code">{text}</code>
      {copied ? <span className="task-copied">已复制</span> : <Copy size={11} className="task-copy-icon" />}
    </button>
  )
}

function StatusIcon({ status }: { status: RequestEntry['status'] }) {
  if (status === 'pending') return <Loader2 size={13} className="spin req-icon" />
  if (status === 'ok') return <Check size={13} className="ok-text" />
  return <TriangleAlert size={13} className="bad-text" />
}

function DockRow({ e, currentPage }: { e: RequestEntry; currentPage: Page }) {
  const pct = e.status === 'pending' && e.total && e.total > 0 && e.done != null
    ? Math.max(4, Math.min(100, Math.round((e.done / e.total) * 100)))
    : null
  const canJump = Boolean(e.page && e.page !== currentPage)

  return (
    <div className={'task-row ' + e.status}>
      <StatusIcon status={e.status} />
      <div className="task-row-main">
        <div className="task-row-head">
          <span className="task-row-label" title={e.label}>{e.label}</span>
          {e.source === 'backend' && <span className="task-tag">后台</span>}
          <span className="task-row-time">
            {e.httpStatus && e.status === 'error' ? `HTTP ${e.httpStatus} · ` : ''}
            <Elapsed startedAt={e.startedAt} endedAt={e.endedAt} />
          </span>
        </div>
        {e.progressText && (
          <div className="task-row-progress" title={e.progressText}>
            <span>{e.progressText}</span>
          </div>
        )}
        {pct !== null && (
          <div className="task-progress-track">
            <div className="task-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        )}
        <div className="task-row-foot">
          <CopyableEndpoint method={e.method} path={e.path} />
          <div className="task-row-actions">
            {canJump && e.page && (
              <button
                type="button"
                className="task-mini-btn"
                title={`前往「${PAGE_LABEL[e.page]}」`}
                onClick={() => navigate(e.page!)}
              >
                <ExternalLink size={10} />{PAGE_LABEL[e.page]}
              </button>
            )}
            {e.status === 'pending' && e.abort && (
              <button type="button" className="task-mini-btn" onClick={e.abort}>
                <Square size={10} />取消
              </button>
            )}
            {e.status === 'error' && e.retry && (
              <button type="button" className="task-mini-btn primary" onClick={e.retry}>
                <RotateCw size={10} />重试
              </button>
            )}
            {e.status !== 'pending' && (
              <button
                type="button"
                className="task-close-btn"
                title="关闭此条提示"
                aria-label="关闭此条提示"
                onClick={() => dismissDockEntry(e.id)}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
        {e.status === 'error' && e.error && (
          <div className="task-row-error" title={e.error}>{e.error}</div>
        )}
      </div>
    </div>
  )
}

/**
 * Floating bottom-right task dock mounted once in Root.
 * Polls `/api/tasks/active` for backend async tasks and displays every active HTTP/backend task
 * with its API endpoint and ticking elapsed duration (anti-flicker for fast GETs, 4s linger on ok, sticky on error).
 */
export default function TaskDock() {
  const entries = useRequests()
  const currentPage = usePage()
  const [collapsed, setCollapsed] = useState(false)
  const [now, setNow] = useState(Date.now)

  // Global poller for backend async tasks (monitor runs, product refresh, exports, lineage index, etl-sql, login).
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let inflight = false

    const schedule = (ms: number) => {
      clearTimeout(timer)
      if (!stopped && !document.hidden) {
        timer = setTimeout(() => { void poll() }, ms)
      }
    }

    const poll = async () => {
      if (stopped || inflight) return
      inflight = true
      let hasActive = false
      try {
        const res = await api.activeTasks()
        if (stopped) return
        hasActive = res.active.length > 0
        syncBackendTasks(res)
      } catch {
        // Ignore transient network errors; topbar and page views report real failures.
      } finally {
        inflight = false
        if (!stopped) schedule(hasActive ? POLL_ACTIVE_MS : POLL_IDLE_MS)
      }
    }

    const unsubTrigger = onAsyncTaskTriggered(() => {
      clearTimeout(timer)
      void poll()
    })

    const onVisibility = () => {
      if (document.hidden) {
        clearTimeout(timer)
      } else {
        void poll()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    void poll()

    return () => {
      stopped = true
      clearTimeout(timer)
      unsubTrigger()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Schedule exact wake-ups for the 250ms GET anti-flicker threshold and the 4s ok auto-dismiss.
  useEffect(() => {
    const tNow = Date.now()
    let nextWake: number | null = null
    const consider = (target: number) => {
      if (target <= now) return
      const wake = Math.max(tNow, target)
      if (nextWake === null || wake < nextWake) nextWake = wake
    }
    for (const e of entries) {
      if (e.quiet || e.dismissed) continue
      if (e.status === 'pending' && e.source === 'http' && e.method === 'GET') {
        consider(e.startedAt + GET_SHOW_DELAY_MS)
      } else if (e.status === 'ok' && !e.asyncTrigger && e.endedAt !== null) {
        if (e.source === 'http' && e.method === 'GET' && e.endedAt - e.startedAt < GET_SHOW_DELAY_MS) continue
        consider(e.endedAt + OK_LINGER_MS)
      }
    }
    if (nextWake === null) return
    const delay = Math.max(16, nextWake - tNow + 10)
    const id = setTimeout(() => setNow(Date.now()), delay)
    return () => clearTimeout(id)
  }, [entries, now])

  const visible = useMemo(() => {
    return entries.filter((e) => {
      if (e.quiet || e.dismissed) return false
      if (e.status === 'pending') {
        if (e.source === 'backend' || e.method !== 'GET') return true
        return now - e.startedAt >= GET_SHOW_DELAY_MS
      }
      if (e.status === 'ok') {
        if (e.asyncTrigger || e.endedAt === null) return false
        if (e.source === 'http' && e.method === 'GET' && e.endedAt - e.startedAt < GET_SHOW_DELAY_MS) return false
        return now - e.endedAt < OK_LINGER_MS
      }
      if (e.status === 'error') return true
      return false
    })
  }, [entries, now])

  if (visible.length === 0) return null

  const pending = visible.filter((e) => e.status === 'pending')
  const errors = visible.filter((e) => e.status === 'error')
  const finishedCount = visible.length - pending.length
  const oldestPending = pending.reduce<RequestEntry | null>(
    (best, cur) => (!best || cur.startedAt < best.startedAt ? cur : best),
    null,
  )

  if (collapsed) {
    return (
      <div className="task-dock-wrap">
        <button
          type="button"
          className={'task-dock-pill' + (errors.length > 0 ? ' has-error' : '')}
          onClick={() => setCollapsed(false)}
          title="展开查看正在执行的接口与时长"
        >
          {pending.length > 0 ? (
            <Loader2 size={13} className="spin req-icon" />
          ) : errors.length > 0 ? (
            <TriangleAlert size={13} className="bad-text" />
          ) : (
            <Check size={13} className="ok-text" />
          )}
          <span>
            {pending.length > 0
              ? `${pending.length} 个任务执行中`
              : errors.length > 0
                ? `${errors.length} 个任务失败`
                : `${visible.length} 个任务已完成`}
          </span>
          {oldestPending && (
            <span className="task-pill-time">
              <Elapsed startedAt={oldestPending.startedAt} endedAt={null} />
            </span>
          )}
          <ChevronUp size={13} className="muted" />
        </button>
      </div>
    )
  }

  return (
    <aside className="task-dock-wrap" aria-label="执行中任务监控">
      <div className="task-dock">
        <div className="task-dock-head">
          {pending.length > 0 ? (
            <Loader2 size={13} className="spin req-icon" />
          ) : errors.length > 0 ? (
            <TriangleAlert size={13} className="bad-text" />
          ) : (
            <Check size={13} className="ok-text" />
          )}
          <span className="task-dock-title">
            {pending.length > 0
              ? `执行中任务 (${pending.length})`
              : errors.length > 0
                ? `任务异常 (${errors.length})`
                : '任务已完成'}
          </span>
          <span className="grow" />
          {finishedCount > 0 && (
            <button
              type="button"
              className="link small"
              onClick={dismissFinishedDock}
              title="关闭已完成/失败的任务提示"
            >
              关闭已完成
            </button>
          )}
          <button
            type="button"
            className="task-close-btn"
            onClick={() => setCollapsed(true)}
            title="折叠为小胶囊"
            aria-label="折叠任务卡片"
          >
            <ChevronDown size={14} />
          </button>
        </div>
        <div className="task-dock-body">
          {visible.map((e) => <DockRow key={e.id} e={e} currentPage={currentPage} />)}
        </div>
      </div>
    </aside>
  )
}
