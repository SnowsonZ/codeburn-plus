import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/// The app's cursor-following chart tooltip. It renders into `document.body`
/// so no chart has to fight its own overflow, and it clamps to the viewport
/// so a bar at the right or top edge still shows its whole tip.
///
/// Pointer movement is handled here with a single rAF-coalesced DOM position
/// update, so a chart only re-renders when the hovered target changes — never
/// on every raw mousemove.
export function ChartTip({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  const tipRef = useRef<HTMLDivElement>(null)
  const pointerRef = useRef({ x, y })
  const sizeRef = useRef({ width: 220, height: 62 })
  const frameRef = useRef<number | null>(null)

  const measure = (): boolean => {
    const el = tipRef.current
    if (!el) return false
    // Fallback values keep jsdom/SSR-less unit renders and pre-layout mounts sane.
    sizeRef.current = { width: el.offsetWidth || 220, height: el.offsetHeight || 62 }
    return true
  }

  const place = () => {
    const el = tipRef.current
    if (!el) return
    const { width, height } = sizeRef.current
    const { x: px, y: py } = pointerRef.current
    const gutter = 8
    const cursorGap = 12
    let left = px + cursorGap
    if (left + width > window.innerWidth - gutter) left = px - width - cursorGap
    left = Math.max(gutter, Math.min(left, window.innerWidth - width - gutter))
    let top = py - height - cursorGap
    if (top < gutter) top = py + cursorGap
    top = Math.max(gutter, Math.min(top, window.innerHeight - height - gutter))
    el.style.left = `${left}px`
    el.style.top = `${top}px`
    el.classList.add('on')
  }

  // A new hovered target gives us a fresh entry coordinate; later pointer
  // movement updates only the ref, never React state.
  useLayoutEffect(() => {
    pointerRef.current = { x, y }
  }, [x, y])

  // Measure once per content update instead of reading layout on every move.
  useLayoutEffect(() => {
    if (measure()) place()
  }, [children])

  useLayoutEffect(() => {
    const onMove = (event: MouseEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY }
      if (frameRef.current != null) return
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        place()
      })
    }
    const onResize = () => {
      if (measure()) place()
    }
    window.addEventListener('mousemove', onMove, { passive: true })
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('resize', onResize)
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [])

  return createPortal(
    <div ref={tipRef} className="chart-tip" style={{ position: 'fixed' }} role="tooltip">
      {children}
    </div>,
    document.body,
  )
}
