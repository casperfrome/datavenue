import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

const MIN = 0.2, MAX = 2
const clamp = (z: number) => Math.max(MIN, Math.min(MAX, z))

/**
 * Zoom and pan for a scrolling graph canvas: ⌘/Ctrl + wheel (and trackpad pinch) zooms around the cursor, the
 * buttons zoom around the middle of the view, a plain wheel scrolls, and dragging the empty canvas pans.
 * `skip` names the elements a drag must not start on (nodes, edges, buttons).
 */
export function useZoomPan(box: RefObject<HTMLDivElement | null>, size: { width: number; height: number }, skip: string, enabled = true) {
  const [zoom, setZoom] = useState(1)
  const current = useRef(1)
  const committed = useRef(1)
  // The content point under (ox, oy) in the view before a zoom; put back under the same spot after it.
  const anchor = useRef<{ ox: number; oy: number; x: number; y: number } | null>(null)
  const stopPanRef = useRef<(() => void) | null>(null)

  const zoomTo = (next: number, ox?: number, oy?: number) => {
    const el = box.current
    const z = current.current, n = clamp(next)
    if (n === z) return
    if (el) {
      const ax = ox ?? el.clientWidth / 2, ay = oy ?? el.clientHeight / 2
      if (anchor.current) {
        // Project from the pending uncommitted zoom/scroll instead of reading stale DOM scroll.
        anchor.current = {
          ox: ax,
          oy: ay,
          x: anchor.current.x + (ax - anchor.current.ox) / z,
          y: anchor.current.y + (ay - anchor.current.oy) / z,
        }
      } else {
        anchor.current = { ox: ax, oy: ay, x: (el.scrollLeft + ax) / committed.current, y: (el.scrollTop + ay) / committed.current }
      }
    }
    current.current = n
    setZoom(n)
  }
  const zoomRef = useRef(zoomTo)
  useLayoutEffect(() => { zoomRef.current = zoomTo })

  useLayoutEffect(() => {
    committed.current = zoom
    const a = anchor.current, el = box.current
    anchor.current = null
    if (!a || !el) return
    el.scrollTo(a.x * zoom - a.ox, a.y * zoom - a.oy)
  }, [box, zoom])

  useEffect(() => {
    const el = box.current
    if (!el || !enabled) return
    const onWheel = (e: WheelEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.deltaY === 0) return
      e.preventDefault()
      const r = el.getBoundingClientRect()
      zoomRef.current(current.current * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX - r.left, e.clientY - r.top)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [box, enabled])

  useEffect(() => () => { stopPanRef.current?.() }, [])

  const fit = () => {
    const el = box.current
    if (!el || el.clientWidth <= 8 || el.clientHeight <= 8 || size.width <= 0 || size.height <= 0) return false
    zoomTo(Math.min(1, (el.clientWidth - 8) / size.width, (el.clientHeight - 8) / size.height))
    return true
  }
  const step = (d: number) => zoomTo(Math.round(clamp(current.current + d) * 10) / 10)

  const onMouseDown = (e: React.MouseEvent) => {
    const el = box.current
    if (!el || !enabled || e.button !== 0 || (e.target as Element).closest(skip)) return
    stopPanRef.current?.()
    const sx = e.clientX, sy = e.clientY, left = el.scrollLeft, top = el.scrollTop
    const move = (ev: MouseEvent) => { el.scrollLeft = left - (ev.clientX - sx); el.scrollTop = top - (ev.clientY - sy) }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('blur', up)
      document.body.classList.remove('panning')
      if (stopPanRef.current === up) stopPanRef.current = null
    }
    stopPanRef.current = up
    document.body.classList.add('panning')
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    window.addEventListener('blur', up)
  }

  return { zoom: enabled ? zoom : 1, step, fit, onMouseDown }
}
