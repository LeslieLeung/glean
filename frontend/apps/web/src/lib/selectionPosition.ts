export interface SelectionRect {
  top: number
  bottom: number
  left: number
  right: number
  width: number
  height: number
}

export interface ToolbarPosition {
  top: number
  left: number
  placement: 'above' | 'below'
}

const TOOLBAR_GAP = 8
const VIEWPORT_PADDING = 12
const MOBILE_TOP_INSET = 56
const MOBILE_BOTTOM_INSET = 64

export function computeSelectionToolbarPosition({
  rect,
  toolbarWidth,
  toolbarHeight,
  viewportWidth,
  viewportHeight,
  containerRect,
  mobile = false,
}: {
  rect: SelectionRect
  toolbarWidth: number
  toolbarHeight: number
  viewportWidth: number
  viewportHeight: number
  containerRect?: Pick<DOMRect, 'top' | 'bottom' | 'height'> | null
  mobile?: boolean
}): ToolbarPosition | null {
  const hasContainer = Boolean(containerRect && containerRect.height > 0)
  const rawTop = hasContainer && containerRect ? Math.max(0, containerRect.top) : 0
  const rawBottom =
    hasContainer && containerRect ? Math.min(viewportHeight, containerRect.bottom) : viewportHeight

  const useMobileInsets = mobile && rawBottom - rawTop > MOBILE_TOP_INSET + MOBILE_BOTTOM_INSET + 40
  const visibleTop = rawTop + (useMobileInsets ? MOBILE_TOP_INSET : TOOLBAR_GAP)
  const visibleBottom = rawBottom - (useMobileInsets ? MOBILE_BOTTOM_INSET : TOOLBAR_GAP)

  if (rect.bottom <= visibleTop || rect.top >= visibleBottom) {
    return null
  }

  const aboveTop = rect.top - TOOLBAR_GAP - toolbarHeight
  const belowTop = rect.bottom + TOOLBAR_GAP
  const fitsAbove = aboveTop >= visibleTop
  const fitsBelow = belowTop + toolbarHeight <= visibleBottom

  let top: number
  let placement: 'above' | 'below'

  if (mobile) {
    if (fitsBelow) {
      top = belowTop
      placement = 'below'
    } else if (fitsAbove) {
      top = aboveTop
      placement = 'above'
    } else {
      top = Math.min(
        Math.max(visibleTop, belowTop),
        Math.max(visibleTop, visibleBottom - toolbarHeight)
      )
      placement = 'below'
    }
  } else {
    if (fitsAbove) {
      top = aboveTop
      placement = 'above'
    } else if (fitsBelow) {
      top = belowTop
      placement = 'below'
    } else {
      top = Math.min(
        Math.max(visibleTop, aboveTop),
        Math.max(visibleTop, visibleBottom - toolbarHeight)
      )
      placement = 'above'
    }
  }

  const centerX = (rect.left + rect.right) / 2
  const maxLeft = Math.max(VIEWPORT_PADDING, viewportWidth - toolbarWidth - VIEWPORT_PADDING)
  const left = Math.min(Math.max(VIEWPORT_PADDING, centerX - toolbarWidth / 2), maxLeft)

  return {
    top: Math.round(top),
    left: Math.round(left),
    placement,
  }
}
