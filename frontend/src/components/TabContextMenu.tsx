import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

export interface TabMenuItem {
  label: string
  disabled?: boolean
  separator?: boolean
  action: () => void
}

export default function TabContextMenu({ x, y, items, onClose }: {
  x: number; y: number; items: TabMenuItem[]; onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current!
    const previous = document.activeElement as HTMLElement | null
    const rect = menu.getBoundingClientRect()
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)) + 'px'
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)) + 'px'
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const outside = (e: Event) => { if (!menu.contains(e.target as Node)) onClose() }
    const close = () => onClose()
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', outside, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', outside, true)
      window.removeEventListener('resize', close)
      if (menu.contains(document.activeElement) && previous?.isConnected) previous.focus()
    }
  }, [x, y, onClose])

  return createPortal(
    <div ref={ref} className="tab-context-menu" role="menu" aria-label="标签页操作"
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); onClose(); return }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        const buttons = Array.from(ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
          : (i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
        buttons[next]?.focus()
      }}>
      {items.map((item) => <button key={item.label} type="button" role="menuitem"
        className={item.separator ? 'separator' : undefined} disabled={item.disabled}
        onClick={() => { onClose(); item.action() }}>{item.label}</button>)}
    </div>, document.body)
}
