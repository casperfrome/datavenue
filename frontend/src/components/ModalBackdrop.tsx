import { useRef, type HTMLAttributes, type PointerEvent, type ReactNode } from 'react'

export interface ModalBackdropProps extends Omit<HTMLAttributes<HTMLDivElement>, 'onClick'> {
  onClose: () => void
  /** Set false to temporarily suppress backdrop close (e.g. while saving). Defaults to true. */
  closeOnBackdrop?: boolean
  children: ReactNode
}

function isInsideClientBox(e: PointerEvent<HTMLDivElement>): boolean {
  const el = e.currentTarget
  const rect = el.getBoundingClientRect()
  return (
    e.clientX >= rect.left &&
    e.clientX < rect.left + el.clientWidth &&
    e.clientY >= rect.top &&
    e.clientY < rect.top + el.clientHeight
  )
}

/**
 * Shared modal backdrop that only invokes onClose when a primary-button press
 * both starts and ends directly on the backdrop itself. Dragging from inside a
 * modal/form out onto the backdrop (or vice versa) will not accidentally dismiss it.
 */
export default function ModalBackdrop({
  onClose,
  closeOnBackdrop = true,
  onPointerDownCapture,
  onPointerUpCapture,
  onPointerCancelCapture,
  children,
  ...rest
}: ModalBackdropProps) {
  const pointerDownOnBackdrop = useRef(false)
  const pointerUpOnBackdrop = useRef(false)

  const reset = () => {
    pointerDownOnBackdrop.current = false
    pointerUpOnBackdrop.current = false
  }

  return (
    <div
      {...rest}
      onPointerDownCapture={(e) => {
        pointerDownOnBackdrop.current =
          e.button === 0 && e.target === e.currentTarget && isInsideClientBox(e)
        pointerUpOnBackdrop.current = false
        onPointerDownCapture?.(e)
      }}
      onPointerUpCapture={(e) => {
        pointerUpOnBackdrop.current =
          e.button === 0 && e.target === e.currentTarget && isInsideClientBox(e)
        onPointerUpCapture?.(e)
      }}
      onPointerCancelCapture={(e) => {
        reset()
        onPointerCancelCapture?.(e)
      }}
      onClick={(e) => {
        const shouldClose =
          closeOnBackdrop &&
          pointerDownOnBackdrop.current &&
          pointerUpOnBackdrop.current &&
          e.target === e.currentTarget
        reset()
        if (shouldClose) onClose()
      }}
    >
      {children}
    </div>
  )
}
