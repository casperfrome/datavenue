import { useEffect, useId, useLayoutEffect, useRef, useState, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type HTMLAttributes, type SVGProps } from 'react'
import { createPortal } from 'react-dom'

/** Delegated listeners also receive hover events on disabled native buttons and SVG controls. */
export default function TooltipLayer() {
  const id = useId()
  const [shown, setShown] = useState<{ target: Element; label: string; shortcut: string | null } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const targetRef = useRef<Element | null>(null)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const closest = (node: EventTarget | null) => node instanceof Element ? node.closest('[data-tooltip]') : null
    const hide = () => {
      clearTimeout(timer)
      targetRef.current = null
      setShown(null)
    }
    const show = (next: Element | null, delay: number) => {
      if (!next) return hide()
      if (next === targetRef.current) return
      hide()
      targetRef.current = next
      const reveal = () => {
        const label = next.getAttribute('data-tooltip')
        if (next.isConnected && label) setShown({ target: next, label, shortcut: next.getAttribute('data-shortcut') })
        else if (targetRef.current === next) targetRef.current = null
      }
      if (delay) timer = setTimeout(reveal, delay)
      else reveal()
    }
    const over = (e: PointerEvent) => show(closest(e.target), 300)
    const out = (e: PointerEvent) => {
      if (closest(e.relatedTarget) !== targetRef.current) hide()
    }
    const focus = (e: FocusEvent) => {
      const next = closest(e.target)
      if (next?.matches(':focus-visible')) show(next, 0)
    }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') hide() }
    document.addEventListener('pointerover', over)
    document.addEventListener('pointerout', out)
    document.addEventListener('focusin', focus)
    document.addEventListener('focusout', hide)
    document.addEventListener('pointerdown', hide, true)
    document.addEventListener('keydown', key)
    document.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    window.addEventListener('blur', hide)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('pointerover', over)
      document.removeEventListener('pointerout', out)
      document.removeEventListener('focusin', focus)
      document.removeEventListener('focusout', hide)
      document.removeEventListener('pointerdown', hide, true)
      document.removeEventListener('keydown', key)
      document.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
      window.removeEventListener('blur', hide)
    }
  }, [])

  useLayoutEffect(() => {
    if (!shown || !ref.current) return
    const { target } = shown
    const tip = ref.current
    const rect = target.getBoundingClientRect()
    const bounds = tip.getBoundingClientRect()
    tip.style.left = Math.max(8, Math.min(rect.left + rect.width / 2 - bounds.width / 2, window.innerWidth - bounds.width - 8)) + 'px'
    const below = rect.bottom + 7
    tip.style.top = Math.max(8, below + bounds.height <= window.innerHeight - 8 ? below : rect.top - bounds.height - 7) + 'px'
    const previous = target.getAttribute('aria-describedby')
    target.setAttribute('aria-describedby', [previous, id].filter(Boolean).join(' '))
    // Controls can disappear after an async delete or navigation without producing pointerout.
    let raf = 0
    const check = () => {
      raf = 0
      const label = target.getAttribute('data-tooltip') ?? ''
      if (!target.isConnected || !label || !target.getClientRects().length) {
        if (targetRef.current === target) targetRef.current = null
        setShown(null)
        return
      }
      const shortcut = target.getAttribute('data-shortcut')
      if (label !== shown.label || shortcut !== shown.shortcut) setShown({ target, label, shortcut })
    }
    const observer = new MutationObserver(() => {
      if (!raf) raf = requestAnimationFrame(check)
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['hidden', 'data-tooltip', 'data-shortcut'] })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      observer.disconnect()
      if (previous) target.setAttribute('aria-describedby', previous)
      else target.removeAttribute('aria-describedby')
    }
  }, [shown, id])

  return shown && createPortal(
    <div ref={ref} id={id} role="tooltip" className="tooltip">
      <span>{shown.label}</span>{shown.shortcut && <span className="tooltip-shortcut">{shown.shortcut}</span>}
    </div>, document.body,
  )
}

type Description = { label: string; shortcut?: string }
const description = ({ label, shortcut }: Description) => ({ 'aria-label': label, 'data-tooltip': label, 'data-shortcut': shortcut })

export function IconButton({ label, shortcut, className = 'icon-btn', type = 'button', ...props }:
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & Description) {
  return <button {...props} {...description({ label, shortcut })} title="" type={type} className={className} />
}

export function IconLink({ label, shortcut, className = 'icon-btn', ...props }:
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'title'> & Description) {
  return <a {...props} {...description({ label, shortcut })} title="" className={className} />
}

export function IconHint({ label, shortcut, className = 'icon-btn help', ...props }:
  Omit<HTMLAttributes<HTMLSpanElement>, 'title'> & Description) {
  return <span {...props} {...description({ label, shortcut })} title="" tabIndex={0} className={className} />
}

export function SvgIconButton({ label, onActivate, ...props }:
  Omit<SVGProps<SVGGElement>, 'onClick' | 'onKeyDown'> & { label: string; onActivate: () => void }) {
  return <g {...props} {...description({ label })} role="button" tabIndex={0}
    onClick={(e) => { e.stopPropagation(); onActivate() }} onKeyDown={(e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onActivate() }
    }} />
}
