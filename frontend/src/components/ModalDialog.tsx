import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

interface DialogRect {
  left: number
  top: number
  width: number
  height: number
}

const VIEWPORT_PAD = 8
const HEADER_VISIBLE_MIN = 48
const DRAG_THRESHOLD_PX = 3
const DEFAULT_DRAG_HANDLES = '.panel-head, .mon-modal-head, .perf-modal-head, [data-modal-drag-handle]'
const INTERACTIVE_SELECTOR =
  'button, input, select, textarea, a, label, [role="button"], [contenteditable="true"], [data-no-drag]'

const RESIZE_HANDLES: { dir: ResizeDir; cursorClass: string }[] = [
  { dir: 'n', cursorClass: 'dv-modal-resize-ns' },
  { dir: 's', cursorClass: 'dv-modal-resize-ns' },
  { dir: 'e', cursorClass: 'dv-modal-resize-ew' },
  { dir: 'w', cursorClass: 'dv-modal-resize-ew' },
  { dir: 'ne', cursorClass: 'dv-modal-resize-nesw' },
  { dir: 'nw', cursorClass: 'dv-modal-resize-nwse' },
  { dir: 'se', cursorClass: 'dv-modal-resize-nwse' },
  { dir: 'sw', cursorClass: 'dv-modal-resize-nesw' },
]

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max)
}

function clampRectToViewport(rect: DialogRect, minWidth: number, minHeight: number): DialogRect {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const maxW = Math.max(240, vw - VIEWPORT_PAD * 2)
  const maxH = Math.max(160, vh - VIEWPORT_PAD * 2)
  const effMinW = Math.min(minWidth, maxW)
  const effMinH = Math.min(minHeight, maxH)
  const width = clamp(rect.width, effMinW, maxW)
  const height = clamp(rect.height, effMinH, maxH)
  const minLeft = width <= vw - VIEWPORT_PAD * 2 ? VIEWPORT_PAD : vw - width - VIEWPORT_PAD
  const maxLeft = width <= vw - VIEWPORT_PAD * 2 ? vw - width - VIEWPORT_PAD : VIEWPORT_PAD
  const left = clamp(rect.left, minLeft, maxLeft)
  const top = clamp(rect.top, VIEWPORT_PAD, Math.max(VIEWPORT_PAD, vh - HEADER_VISIBLE_MIN))
  return { left, top, width, height }
}

export interface ModalDialogProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
  minWidth?: number
  minHeight?: number
  dragHandleSelector?: string
  draggable?: boolean
  resizable?: boolean
}

/**
 * Shared floating dialog container that adds title-bar drag movement,
 * 8-direction edge/corner resizing, double-click header reset, and viewport clamping.
 * Resets to default centered layout each time it mounts.
 */
export default function ModalDialog({
  children,
  className,
  style,
  minWidth = 360,
  minHeight = 220,
  dragHandleSelector = DEFAULT_DRAG_HANDLES,
  draggable = true,
  resizable = true,
  role = 'dialog',
  'aria-modal': ariaModal = true,
  onClick,
  onPointerDown,
  onDoubleClick,
  ...rest
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)
  const [rect, setRect] = useState<DialogRect | null>(null)

  useEffect(() => {
    return () => {
      cleanupRef.current?.()
      cleanupRef.current = null
    }
  }, [])

  const positioned = rect !== null

  useEffect(() => {
    if (!positioned) return
    const onResize = () => {
      setRect((cur) => (cur ? clampRectToViewport(cur, minWidth, minHeight) : null))
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [positioned, minWidth, minHeight])

  const findDragHandle = (target: EventTarget | null): HTMLElement | null => {
    const dialogEl = dialogRef.current
    if (!dialogEl || !(target instanceof HTMLElement)) return null
    const handle = target.closest(dragHandleSelector)
    if (!(handle instanceof HTMLElement) || !dialogEl.contains(handle)) return null
    const interactive = target.closest(INTERACTIVE_SELECTOR)
    if (interactive instanceof HTMLElement && handle.contains(interactive)) return null
    return handle
  }

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    onPointerDown?.(e)
    if (e.defaultPrevented || !draggable || e.button !== 0) return
    const dialogEl = dialogRef.current
    if (!dialogEl || !findDragHandle(e.target)) return

    const startRect = dialogEl.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    let moved = false

    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      document.body.classList.remove('dv-modal-interacting', 'dv-modal-grabbing')
      cleanupRef.current = null
    }

    const onMove = (ev: globalThis.PointerEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!moved) {
        if (Math.abs(dx) < DRAG_THRESHOLD_PX && Math.abs(dy) < DRAG_THRESHOLD_PX) return
        moved = true
        document.body.classList.add('dv-modal-interacting', 'dv-modal-grabbing')
      }
      const vw = window.innerWidth
      const vh = window.innerHeight
      const minLeft =
        startRect.width <= vw - VIEWPORT_PAD * 2 ? VIEWPORT_PAD : vw - startRect.width - VIEWPORT_PAD
      const maxLeft =
        startRect.width <= vw - VIEWPORT_PAD * 2 ? vw - startRect.width - VIEWPORT_PAD : VIEWPORT_PAD
      const left = clamp(startRect.left + dx, minLeft, maxLeft)
      const top = clamp(startRect.top + dy, VIEWPORT_PAD, Math.max(VIEWPORT_PAD, vh - HEADER_VISIBLE_MIN))
      setRect({ left, top, width: startRect.width, height: startRect.height })
    }

    cleanupRef.current?.()
    cleanupRef.current = finish
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }

  const handleDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    onDoubleClick?.(e)
    if (e.defaultPrevented || (!draggable && !resizable)) return
    if (!findDragHandle(e.target)) return
    setRect(null)
  }

  const startResize = (dir: ResizeDir, cursorClass: string, e: PointerEvent<HTMLDivElement>) => {
    if (!resizable || e.button !== 0) return
    const dialogEl = dialogRef.current
    if (!dialogEl) return
    e.preventDefault()
    e.stopPropagation()

    const startRect = dialogEl.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const right = startRect.left + startRect.width
    const bottom = startRect.top + startRect.height

    document.body.classList.add('dv-modal-interacting', cursorClass)

    setRect({
      left: startRect.left,
      top: startRect.top,
      width: startRect.width,
      height: startRect.height,
    })

    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      document.body.classList.remove('dv-modal-interacting', cursorClass)
      cleanupRef.current = null
    }

    const onMove = (ev: globalThis.PointerEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      const vw = window.innerWidth
      const vh = window.innerHeight
      const maxW = Math.max(240, vw - VIEWPORT_PAD * 2)
      const maxH = Math.max(160, vh - VIEWPORT_PAD * 2)
      const effMinW = Math.min(minWidth, maxW)
      const effMinH = Math.min(minHeight, maxH)

      let left = startRect.left
      let top = startRect.top
      let width = startRect.width
      let height = startRect.height

      if (dir.includes('e')) {
        width = clamp(startRect.width + dx, effMinW, Math.max(effMinW, vw - startRect.left - VIEWPORT_PAD))
      }
      if (dir.includes('w')) {
        const maxRightW = Math.max(effMinW, right - VIEWPORT_PAD)
        width = clamp(startRect.width - dx, effMinW, maxRightW)
        left = right - width
      }
      if (dir.includes('s')) {
        height = clamp(startRect.height + dy, effMinH, Math.max(effMinH, vh - startRect.top - VIEWPORT_PAD))
      }
      if (dir.includes('n')) {
        const maxBottomH = Math.max(effMinH, bottom - VIEWPORT_PAD)
        height = clamp(startRect.height - dy, effMinH, maxBottomH)
        top = bottom - height
      }

      setRect({ left, top, width, height })
    }

    cleanupRef.current?.()
    cleanupRef.current = finish
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }

  const mergedStyle: CSSProperties = rect
    ? {
        ...style,
        position: 'fixed',
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        maxWidth: 'none',
        maxHeight: 'none',
        margin: 0,
      }
    : { ...style }

  const classes = [
    'dv-modal-dialog',
    draggable ? 'dv-modal-draggable' : '',
    resizable ? 'dv-modal-resizable' : '',
    rect ? 'dv-modal-positioned' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      ref={dialogRef}
      {...rest}
      role={role}
      aria-modal={ariaModal}
      className={classes}
      style={mergedStyle}
      onClick={(e) => {
        e.stopPropagation()
        onClick?.(e)
      }}
      onPointerDown={handlePointerDown}
      onDoubleClick={handleDoubleClick}
    >
      {children}
      {resizable &&
        RESIZE_HANDLES.map(({ dir, cursorClass }) => (
          <div
            key={dir}
            className={`dv-modal-resize dv-resize-${dir}`}
            data-no-drag="true"
            aria-hidden="true"
            onPointerDown={(e) => startResize(dir, cursorClass, e)}
          />
        ))}
    </div>
  )
}
