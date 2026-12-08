import { Loader2, RotateCw, Square, TriangleAlert } from 'lucide-react'
import { errorText, httpText, isAborted } from '../api'
import { formatDuration, useElapsed, type ReqState } from '../requests'

/** Live duration since a request started; frozen once it ends. */
export function Elapsed({ startedAt, endedAt }: { startedAt: number | null; endedAt: number | null }) {
  return <>{formatDuration(useElapsed(startedAt, endedAt))}</>
}

interface Props {
  req: ReqState
  /** What is being requested, e.g. "SQL 查询"; shown as "SQL 查询中…" / "SQL 查询失败". */
  label: string
  hint?: string
  onRetry?: () => void
  onCancel?: () => void
  /** One line inside a section instead of a centered block. */
  compact?: boolean
}

/** A request's live state: running with API endpoint & timer, or failed with its HTTP status and a retry button. */
export default function RequestStatus({ req, label, hint, onRetry, onCancel, compact }: Props) {
  const elapsed = useElapsed(req.startedAt, req.endedAt)
  const cls = 'req-status' + (compact ? ' compact' : '')
  const endpoint = req.method && req.path ? `${req.method} ${req.path}` : null
  if (req.startedAt !== null && req.endedAt === null) {
    return (
      <div className={cls}>
        <div className="req-line">
          <Loader2 size={14} className="spin req-icon" />
          <span>{label}中…</span>
          {endpoint && <code className="req-inline-path" title={endpoint}>{endpoint}</code>}
          <span className="req-meta">已等待 {formatDuration(elapsed)}</span>
          {onCancel && <button type="button" className="btn" onClick={onCancel}><Square size={11} />取消</button>}
        </div>
        {hint && <div className="req-hint">{hint}</div>}
      </div>
    )
  }
  if (!req.error) return null
  if (isAborted(req.error)) {
    return (
      <div className={cls}>
        <div className="req-line">
          <span>已取消</span>
          {endpoint && <code className="req-inline-path" title={endpoint}>{endpoint}</code>}
          <span className="req-meta">等待了 {formatDuration(elapsed)}，观远端的查询可能仍在执行</span>
          {onRetry && <button type="button" className="btn" onClick={onRetry}><RotateCw size={12} />重新执行</button>}
        </div>
      </div>
    )
  }
  return (
    <div className={cls + ' error'}>
      <div className="req-line">
        <TriangleAlert size={14} className="req-icon" />
        <span className="req-title">{label}失败</span>
        {endpoint && <code className="req-inline-path" title={endpoint}>{endpoint}</code>}
        <span className="req-meta">{httpText(req.error)} · 耗时 {formatDuration(elapsed)}</span>
        {onRetry && <button type="button" className="btn" onClick={onRetry}><RotateCw size={12} />重试</button>}
      </div>
      <pre className="req-detail">{errorText(req.error)}</pre>
    </div>
  )
}
