import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { IconButton } from './Tooltip'

interface Props {
  title: ReactNode
  /** Buttons shown in the header, left of the close button. */
  actions?: ReactNode
  onClose: () => void
  children: ReactNode
}

/** A full-window view over a dimmed page, like an opened picture. Escape or ✕ closes it. */
export default function GraphLightbox({ title, actions, onClose, children }: Props) {
  const titleId = useId()
  const closeRef = useRef(onClose)
  useEffect(() => { closeRef.current = onClose })
  useEffect(() => {
    document.body.classList.add('lightbox-open')
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeRef.current()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.body.classList.remove('lightbox-open')
      window.removeEventListener('keydown', onKey, true)
    }
  }, [])
  return createPortal(
    <div className="lightbox-bg">
      <div className="lightbox" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="lightbox-head">
          <div id={titleId} className="lightbox-title">{title}</div>
          <span className="grow" />
          {actions}
          <IconButton className="icon-btn" label="关闭" shortcut="Esc" onClick={onClose}><X size={16} /></IconButton>
        </div>
        <div className="lightbox-body">{children}</div>
      </div>
    </div>,
    document.body,
  )
}
