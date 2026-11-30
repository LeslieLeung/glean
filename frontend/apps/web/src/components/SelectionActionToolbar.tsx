import { useLayoutEffect, useRef, useState, type RefObject, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { Highlighter, MessageSquarePlus } from 'lucide-react'
import { useTranslation } from '@glean/i18n'
import { Button } from '@glean/ui'
import { computeSelectionToolbarPosition, type SelectionRect } from '../lib/selectionPosition'

const DEFAULT_TOOLBAR_WIDTH = 200
const DEFAULT_TOOLBAR_HEIGHT = 40

export function SelectionActionToolbar({
  rect,
  scrollContainerRef,
  mobile = false,
  disabled = false,
  onHighlight,
  onAnnotate,
  onDismiss,
}: {
  rect: SelectionRect | null
  scrollContainerRef?: RefObject<HTMLElement | null>
  mobile?: boolean
  disabled?: boolean
  onHighlight: () => void
  onAnnotate: () => void
  onDismiss: () => void
}) {
  const { t } = useTranslation('bookmarks')
  const toolbarRef = useRef<HTMLDivElement>(null)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  const [size, setSize] = useState({
    width: DEFAULT_TOOLBAR_WIDTH,
    height: DEFAULT_TOOLBAR_HEIGHT,
  })

  useLayoutEffect(() => {
    const el = toolbarRef.current
    if (!el) return
    const width = el.offsetWidth
    const height = el.offsetHeight
    if (width > 0 && height > 0) {
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    }
  }, [rect, mobile])

  const hasRect = Boolean(rect)
  useLayoutEffect(() => {
    if (!hasRect) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onDismissRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [hasRect])

  if (!rect || typeof document === 'undefined') return null

  const position = computeSelectionToolbarPosition({
    rect,
    toolbarWidth: size.width,
    toolbarHeight: size.height,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    containerRect: scrollContainerRef?.current?.getBoundingClientRect() ?? null,
    mobile,
  })

  if (!position) return null

  const preventSelectionLoss = (event: SyntheticEvent) => {
    event.preventDefault()
  }

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t('knowledge.selectionActions')}
      data-placement={position.placement}
      style={{ top: position.top, left: position.left }}
      onPointerDown={preventSelectionLoss}
      onMouseDown={preventSelectionLoss}
      className="bg-popover text-popover-foreground border-border fixed z-50 flex items-center gap-0.5 rounded-lg border bg-clip-padding p-1 shadow-lg dark:bg-clip-border"
    >
      <Button
        variant="ghost"
        size="sm"
        disabled={disabled}
        onPointerDown={preventSelectionLoss}
        onMouseDown={preventSelectionLoss}
        onClick={onHighlight}
        className="action-btn text-popover-foreground h-7 gap-1.5 px-2.5 text-xs font-medium"
      >
        <Highlighter className="size-3.5" />
        <span>{t('knowledge.highlight')}</span>
      </Button>
      <span aria-hidden="true" className="bg-border mx-0.5 h-4 w-px shrink-0" />
      <Button
        variant="ghost"
        size="sm"
        disabled={disabled}
        onPointerDown={preventSelectionLoss}
        onMouseDown={preventSelectionLoss}
        onClick={onAnnotate}
        className="action-btn text-popover-foreground h-7 gap-1.5 px-2.5 text-xs font-medium"
      >
        <MessageSquarePlus className="size-3.5" />
        <span>{t('knowledge.annotate')}</span>
      </Button>
    </div>,
    document.body
  )
}
