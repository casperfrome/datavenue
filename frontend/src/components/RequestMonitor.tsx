import { IconButton } from './Tooltip'
import { Activity, Ban, Check, Loader2, RotateCw, Square, TriangleAlert } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { clearFinished, markSeen, useRequests, type RequestEntry } from '../requests'
import { Elapsed } from './RequestStatus'
import { CopyableEndpoint } from './TaskDock'

function StatusIcon({ e }: { e: RequestEntry }) {
  if (e.status === 'pending') return <Loader2 size={13} className="spin req-icon" />
  if (e.status === 'ok') return <Check size={13} className="ok-text" />
  if (e.status === 'aborted') return <Ban size={13} className="muted" />
  return <TriangleAlert size={13} className="bad-text" />
}

function Row({ e }: { e: RequestEntry }) {
  return (
    <div className={'req-row ' + e.status + (e.quiet ? ' quiet' : '')}>
      <StatusIcon e={e} />
      <div className="req-row-main">
        <div className="req-row-head">
          <span className="req-row-label" title={e.label}>{e.label}</span>
          {e.source === 'backend' && <span className="task-tag">后台</span>}
          {e.quiet && <span className="task-tag quiet">轮询</span>}
          <span className="req-row-meta">
            {e.httpStatus ? `HTTP ${e.httpStatus} · ` : e.status === 'aborted' ? '已取消 · ' : ''}
            <Elapsed startedAt={e.startedAt} endedAt={e.endedAt} />
          </span>
        </div>
        {e.progressText && <div className="req-row-progress" title={e.progressText}>{e.progressText}</div>}
        <CopyableEndpoint method={e.method} path={e.path} className="task-path-btn req-path-btn" />
        {e.status === 'error' && e.error && <div className="req-row-error" title={e.error}>{e.error}</div>}
      </div>
      {e.status === 'error' && e.retry && (
        <button type="button" className="btn" onClick={e.retry}><RotateCw size={12} />重试</button>
      )}
      {e.status === 'pending' && e.abort && (
        <button type="button" className="btn" onClick={e.abort}><Square size={11} />取消</button>
      )}
    </div>
  )
}

/** Top-bar indicator of in-flight API calls & backend tasks; opens a history popover with optional polling filter. */
export default function RequestMonitor() {
  const entries = useRequests()
  const [open, setOpen] = useState(false)
  const [showQuiet, setShowQuiet] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const normalEntries = useMemo(() => entries.filter((e) => !e.quiet), [entries])
  const shownEntries = showQuiet ? entries : normalEntries
  const pendingList = useMemo(() => normalEntries.filter((e) => e.status === 'pending'), [normalEntries])
  const pending = pendingList.length
  const oldestPending = pendingList.reduce<RequestEntry | null>(
    (best, cur) => (!best || cur.startedAt < best.startedAt ? cur : best),
    null,
  )
  const failed = normalEntries.some((e) => e.status === 'error' && !e.seen)

  // Everything visible while the list is open counts as seen.
  useEffect(() => { if (open) markSeen() }, [open, entries])

  useEffect(() => {
    if (!open) return
    const onDown = (ev: MouseEvent) => { if (!ref.current?.contains(ev.target as Node)) setOpen(false) }
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setOpen(false) }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const title = pending ? `${pending} 个任务执行中（点击查看接口与时长）` : failed ? '有任务或请求失败' : '接口与任务记录'
  return (
    <div className="req-monitor" ref={ref}>
      <IconButton className={'icon-btn req-btn' + (open ? ' on' : '') + (pending ? ' busy' : '')} label={title} onClick={() => setOpen(!open)}>
        {pending ? <Loader2 size={14} className="spin" /> : <Activity size={14} />}
        {pending > 0 && (
          <span className="req-count">
            {pending}
            {oldestPending && (
              <span className="req-btn-elapsed">
                · <Elapsed startedAt={oldestPending.startedAt} endedAt={null} />
              </span>
            )}
          </span>
        )}
        {failed && <span className="req-dot" />}
      </IconButton>
      {open && (
        <div className="req-pop">
          <div className="req-pop-head">
            <span>接口与任务</span>
            <span className="muted small">{pending ? `${pending} 个进行中` : '空闲'}</span>
            <span className="grow" />
            <label className="req-quiet-toggle" title="包含后台心跳与状态轮询请求">
              <input type="checkbox" checked={showQuiet} onChange={(ev) => setShowQuiet(ev.target.checked)} />
              显示轮询
            </label>
            {shownEntries.some((e) => e.status !== 'pending') && (
              <button type="button" className="link" onClick={clearFinished}>清除已完成</button>
            )}
          </div>
          <div className="req-pop-body">
            {shownEntries.length === 0 && <div className="muted small req-empty">还没有任务或接口记录</div>}
            {shownEntries.map((e) => <Row key={e.id} e={e} />)}
          </div>
        </div>
      )}
    </div>
  )
}
