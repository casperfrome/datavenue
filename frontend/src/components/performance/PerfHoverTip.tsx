import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface PerfHoverTipProps {
  title: string
  what: string
  whatLabel?: string
  when?: string
  whenLabel?: string
  cost?: string
  costLabel?: string
  status?: string | null
  suppressed?: boolean
  maxWidth?: number
  delayMs?: number
  className?: string
  children: ReactNode
}

/**
 * Structured hover tooltip card rendered via Portal to document.body.
 * Wraps children in an inline-flex anchor so pointer events still fire even
 * when an inner <button> is disabled (e.g. while a background job is running).
 */
export default function PerfHoverTip({
  title,
  what,
  whatLabel = '用途',
  when,
  whenLabel = '何时点',
  cost,
  costLabel = '耗时/影响',
  status,
  suppressed = false,
  maxWidth = 330,
  delayMs = 180,
  className,
  children,
}: PerfHoverTipProps) {
  const tipId = useId()
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)
  const timerRef = useRef<number | null>(null)
  const [open, setOpen] = useState(false)

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  useEffect(() => clearTimer, [])

  const visible = open && !suppressed

  useEffect(() => {
    if (!visible) return
    const dismiss = () => {
      clearTimer()
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss()
    }
    document.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
      document.removeEventListener('keydown', onKey)
    }
  }, [visible])

  useLayoutEffect(() => {
    if (!visible || !anchorRef.current || !tipRef.current) return
    const rect = anchorRef.current.getBoundingClientRect()
    const tip = tipRef.current
    const bounds = tip.getBoundingClientRect()
    const gap = 8
    const margin = 8

    const centeredLeft = rect.left + rect.width / 2 - bounds.width / 2
    const clampedLeft = Math.max(margin, Math.min(centeredLeft, window.innerWidth - bounds.width - margin))

    const belowTop = rect.bottom + gap
    const top =
      belowTop + bounds.height <= window.innerHeight - margin
        ? belowTop
        : Math.max(margin, rect.top - bounds.height - gap)

    tip.style.left = `${clampedLeft}px`
    tip.style.top = `${top}px`
  }, [visible, title, what, when, cost, status, maxWidth])

  const handleEnter = () => {
    if (suppressed) return
    clearTimer()
    if (delayMs <= 0) {
      setOpen(true)
    } else {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        setOpen(true)
      }, delayMs)
    }
  }

  const handleLeave = () => {
    clearTimer()
    setOpen(false)
  }

  const handleFocus = (e: React.FocusEvent<HTMLSpanElement>) => {
    if (suppressed) return
    const target = e.target
    if (target instanceof HTMLElement && target.matches(':focus-visible')) {
      clearTimer()
      setOpen(true)
    }
  }

  return (
    <span
      ref={anchorRef}
      className={'perf-tip-anchor' + (className ? ` ${className}` : '')}
      aria-describedby={visible ? tipId : undefined}
      onPointerEnter={handleEnter}
      onPointerLeave={handleLeave}
      onPointerDown={handleLeave}
      onFocus={handleFocus}
      onBlur={handleLeave}
    >
      {children}
      {visible &&
        createPortal(
          <div
            ref={tipRef}
            id={tipId}
            role="tooltip"
            className="perf-hover-card"
            style={{ maxWidth: `min(${maxWidth}px, calc(100vw - 16px))` }}
          >
            <div className="perf-hover-card-title">{title}</div>
            <div className="perf-hover-row">
              <span className="perf-hover-tag what">{whatLabel}</span>
              <span className="perf-hover-text">{what}</span>
            </div>
            {when && (
              <div className="perf-hover-row">
                <span className="perf-hover-tag when">{whenLabel}</span>
                <span className="perf-hover-text">{when}</span>
              </div>
            )}
            {cost && (
              <div className="perf-hover-row">
                <span className="perf-hover-tag cost">{costLabel}</span>
                <span className="perf-hover-text">{cost}</span>
              </div>
            )}
            {status && <div className="perf-hover-status">{status}</div>}
          </div>,
          document.body,
        )}
    </span>
  )
}
