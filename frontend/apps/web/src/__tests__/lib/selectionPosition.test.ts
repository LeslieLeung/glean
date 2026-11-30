import { describe, expect, it } from 'vitest'
import { computeSelectionToolbarPosition } from '../../lib/selectionPosition'

describe('computeSelectionToolbarPosition', () => {
  it('places the toolbar above and centered over the selection on desktop', () => {
    const position = computeSelectionToolbarPosition({
      rect: { top: 300, bottom: 324, left: 400, right: 600, width: 200, height: 24 },
      toolbarWidth: 180,
      toolbarHeight: 40,
      viewportWidth: 1280,
      viewportHeight: 800,
      containerRect: { top: 120, bottom: 800, height: 680 },
      mobile: false,
    })

    expect(position).toEqual({
      top: 252,
      left: 410,
      placement: 'above',
    })
  })

  it('flips below on desktop when there is not enough space above the selection', () => {
    const position = computeSelectionToolbarPosition({
      rect: { top: 140, bottom: 164, left: 400, right: 600, width: 200, height: 24 },
      toolbarWidth: 180,
      toolbarHeight: 40,
      viewportWidth: 1280,
      viewportHeight: 800,
      containerRect: { top: 120, bottom: 800, height: 680 },
      mobile: false,
    })

    expect(position).toEqual({
      top: 172,
      left: 410,
      placement: 'below',
    })
  })

  it('prefers below on mobile and flips above when near the bottom bar', () => {
    const below = computeSelectionToolbarPosition({
      rect: { top: 240, bottom: 264, left: 80, right: 280, width: 200, height: 24 },
      toolbarWidth: 180,
      toolbarHeight: 40,
      viewportWidth: 390,
      viewportHeight: 844,
      containerRect: { top: 0, bottom: 844, height: 844 },
      mobile: true,
    })
    expect(below).toEqual({
      top: 272,
      left: 90,
      placement: 'below',
    })

    const above = computeSelectionToolbarPosition({
      rect: { top: 740, bottom: 764, left: 80, right: 280, width: 200, height: 24 },
      toolbarWidth: 180,
      toolbarHeight: 40,
      viewportWidth: 390,
      viewportHeight: 844,
      containerRect: { top: 0, bottom: 844, height: 844 },
      mobile: true,
    })
    expect(above).toEqual({
      top: 692,
      left: 90,
      placement: 'above',
    })
  })

  it('clamps horizontally within the viewport edges', () => {
    const leftEdge = computeSelectionToolbarPosition({
      rect: { top: 300, bottom: 324, left: 4, right: 40, width: 36, height: 24 },
      toolbarWidth: 200,
      toolbarHeight: 40,
      viewportWidth: 390,
      viewportHeight: 800,
    })
    expect(leftEdge?.left).toBe(12)

    const rightEdge = computeSelectionToolbarPosition({
      rect: { top: 300, bottom: 324, left: 350, right: 386, width: 36, height: 24 },
      toolbarWidth: 200,
      toolbarHeight: 40,
      viewportWidth: 390,
      viewportHeight: 800,
    })
    expect(rightEdge?.left).toBe(178)
  })

  it('returns null when the selection is scrolled outside the visible container', () => {
    expect(
      computeSelectionToolbarPosition({
        rect: { top: 60, bottom: 90, left: 200, right: 400, width: 200, height: 30 },
        toolbarWidth: 180,
        toolbarHeight: 40,
        viewportWidth: 1280,
        viewportHeight: 800,
        containerRect: { top: 120, bottom: 800, height: 680 },
      })
    ).toBeNull()

    expect(
      computeSelectionToolbarPosition({
        rect: { top: 820, bottom: 850, left: 200, right: 400, width: 200, height: 30 },
        toolbarWidth: 180,
        toolbarHeight: 40,
        viewportWidth: 1280,
        viewportHeight: 800,
        containerRect: { top: 120, bottom: 800, height: 680 },
      })
    ).toBeNull()
  })
})
