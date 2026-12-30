// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChartTip } from './ChartTip'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ChartTip', () => {
  it('positions immediately and follows pointer moves with one rAF-coalesced DOM write', () => {
    const pending: { frame: FrameRequestCallback | null } = { frame: null }
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      pending.frame = cb
      return 1
    })
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    render(<ChartTip x={100} y={100}><span>tip</span></ChartTip>)
    const tip = screen.getByRole('tooltip')
    expect(tip).toHaveStyle({ position: 'fixed' })
    expect(tip).toHaveClass('on')
    // jsdom has no layout; the fixed fallback size is 220×62.
    expect(tip.style.left).toBe('112px')
    expect(tip.style.top).toBe('26px')

    fireEvent.mouseMove(window, { clientX: 900, clientY: 500 })
    fireEvent.mouseMove(window, { clientX: 950, clientY: 520 })
    expect(raf).toHaveBeenCalledTimes(1)
    expect(tip.style.left).toBe('112px')
    pending.frame?.(0)
    expect(tip.style.left).toBe(`${950 - 220 - 12}px`)
    expect(tip.style.top).toBe(`${520 - 62 - 12}px`)

    fireEvent.mouseMove(window, { clientX: 300, clientY: 200 })
    expect(raf).toHaveBeenCalledTimes(2)
    pending.frame?.(16)
    expect(tip.style.left).toBe('312px')
    expect(tip.style.top).toBe('126px')
    expect(cancel).not.toHaveBeenCalled()
  })

  it('stops tracking after unmount', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    const { unmount } = render(<ChartTip x={10} y={10}><span>tip</span></ChartTip>)
    unmount()
    fireEvent.mouseMove(window, { clientX: 500, clientY: 400 })
    expect(raf).not.toHaveBeenCalled()
  })
  it('cancels a pending rAF and removes listeners on unmount', () => {
    const pending: { frame: FrameRequestCallback | null } = { frame: null }
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      pending.frame = cb
      return 7
    })
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const { unmount } = render(<ChartTip x={10} y={10}><span>tip</span></ChartTip>)
    fireEvent.mouseMove(window, { clientX: 100, clientY: 100 })
    expect(raf).toHaveBeenCalledTimes(1)
    unmount()
    expect(cancel).toHaveBeenCalledWith(7)
    fireEvent.mouseMove(window, { clientX: 200, clientY: 200 })
    expect(raf).toHaveBeenCalledTimes(1)
    expect(() => pending.frame?.(0)).not.toThrow()
  })

  it('remeasures the tooltip after a window resize instead of reusing stale dimensions', () => {
    render(<ChartTip x={900} y={700}><span>a longer tooltip</span></ChartTip>)
    const tip = screen.getByRole('tooltip')
    // jsdom fallback 220×62, clamped to the 1024×768 viewport.
    expect(tip.style.left).toBe(`${900 - 220 - 12}px`)
    expect(tip.style.top).toBe(`${700 - 62 - 12}px`)

    Object.defineProperty(tip, 'offsetWidth', { configurable: true, value: 500 })
    Object.defineProperty(tip, 'offsetHeight', { configurable: true, value: 100 })
    fireEvent(window, new Event('resize'))
    expect(tip.style.left).toBe(`${900 - 500 - 12}px`)
    expect(tip.style.top).toBe(`${700 - 100 - 12}px`)
  })

  it('clamps to the viewport gutters when the viewport is smaller than the tooltip', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(300)
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(100)
    render(<ChartTip x={200} y={20}><span>very long tooltip text</span></ChartTip>)
    const tip = screen.getByRole('tooltip')
    expect(tip.style.left).toBe('8px')
    expect(tip.style.top).toBe('30px')
  })

})
