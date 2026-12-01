import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { AnnotationAnchor, BookmarkAnnotation } from '@glean/types'
import { indexText, locateAnchor, selectionAnchor, textHash } from '../lib/textAnnotations'

import { annotationColors } from '../lib/annotationColors'
import type { SelectionRect } from '../lib/selectionPosition'

export type { SelectionRect }

function readSelectionRect(root: HTMLElement): SelectionRect | null {
  const selected = window.getSelection()
  if (
    !selected ||
    selected.isCollapsed ||
    !selected.rangeCount ||
    !root.contains(selected.anchorNode) ||
    !root.contains(selected.focusNode)
  ) {
    return null
  }
  const rect = selected.getRangeAt(0).getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
    width: rect.width,
    height: rect.height,
  }
}

function sameSelectionRect(a: SelectionRect | null, b: SelectionRect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.bottom - b.bottom) < 0.5 &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.right - b.right) < 0.5
  )
}

function clearMarks(root: HTMLElement) {
  root
    .querySelectorAll('mark[data-annotations]')
    .forEach((mark) => mark.replaceWith(...mark.childNodes))
  root.normalize()
}
export function useTextAnnotations(
  ref: RefObject<HTMLElement | null>,
  contentKey: string,
  annotations: BookmarkAnnotation[],
  onSelect: (id: string) => void,
  scrollContainerRef?: RefObject<HTMLElement | null>
) {
  const [selection, setSelection] = useState<AnnotationAnchor | null>(null)
  const [selectionRect, setSelectionRect] = useState<SelectionRect | null>(null)
  const [unresolved, setUnresolved] = useState<string[]>([])
  const selectRef = useRef(onSelect)
  selectRef.current = onSelect
  const isMouseDraggingRef = useRef(false)
  const selectionVersionRef = useRef(0)
  const updateSelectionRect = useCallback((next: SelectionRect | null) => {
    setSelectionRect((prev) => (sameSelectionRect(prev, next) ? prev : next))
  }, [])
  useEffect(() => {
    const root = ref.current
    if (!root) return
    let cancelled = false
    const capture = async () => {
      const version = ++selectionVersionRef.current
      const selected = window.getSelection()
      if (
        !selected ||
        selected.isCollapsed ||
        !root.contains(selected.anchorNode) ||
        !root.contains(selected.focusNode)
      ) {
        setSelection(null)
        updateSelectionRect(null)
        return
      }
      const anchor = await selectionAnchor(root, selected)
      if (!cancelled && version === selectionVersionRef.current) {
        setSelection(anchor)
        updateSelectionRect(anchor && !isMouseDraggingRef.current ? readSelectionRect(root) : null)
      }
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button === 0) {
        isMouseDraggingRef.current = true
        updateSelectionRect(null)
      }
    }
    const handlePointerEnd = () => {
      if (!isMouseDraggingRef.current) return
      isMouseDraggingRef.current = false
      void capture()
    }
    const click = (event: MouseEvent) => {
      const mark = (event.target as Element).closest('mark[data-annotations]') as HTMLElement | null
      if (mark && window.getSelection()?.isCollapsed)
        selectRef.current(mark.dataset.annotations!.split(' ')[0])
    }
    document.addEventListener('selectionchange', capture)
    root.addEventListener('pointerdown', handlePointerDown)
    root.addEventListener('pointerup', capture)
    window.addEventListener('pointerup', handlePointerEnd)
    window.addEventListener('pointercancel', handlePointerEnd)
    root.addEventListener('keyup', capture)
    root.addEventListener('click', click)
    return () => {
      cancelled = true
      isMouseDraggingRef.current = false
      setSelection(null)
      setSelectionRect(null)
      document.removeEventListener('selectionchange', capture)
      root.removeEventListener('pointerdown', handlePointerDown)
      root.removeEventListener('pointerup', capture)
      window.removeEventListener('pointerup', handlePointerEnd)
      window.removeEventListener('pointercancel', handlePointerEnd)
      root.removeEventListener('keyup', capture)
      root.removeEventListener('click', click)
    }
  }, [ref, contentKey, updateSelectionRect])
  useEffect(() => {
    if (!selection) return
    const root = ref.current
    if (!root) return
    let rafId = 0
    const syncRect = () => {
      if (rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        if (!isMouseDraggingRef.current) {
          updateSelectionRect(readSelectionRect(root))
        }
      })
    }
    const scrollContainer = scrollContainerRef?.current
    scrollContainer?.addEventListener('scroll', syncRect, { passive: true })
    window.addEventListener('scroll', syncRect, { passive: true, capture: true })
    window.addEventListener('resize', syncRect, { passive: true })
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      scrollContainer?.removeEventListener('scroll', syncRect)
      window.removeEventListener('scroll', syncRect, true)
      window.removeEventListener('resize', syncRect)
    }
  }, [selection, ref, scrollContainerRef, updateSelectionRect])
  useEffect(() => {
    const root = ref.current
    if (!root || annotations.length === 0) return
    let cancelled = false
    // Parent reader effects enhance code and images first; index the final text nodes.
    void Promise.resolve().then(async () => {
      if (cancelled) return
      clearMarks(root)
      const index = indexText(root)
      const hash = await textHash(index.text)
      if (cancelled) return
      const resolved = annotations.map((annotation) => ({
        annotation,
        position: locateAnchor(index.text, annotation, hash),
      }))
      setUnresolved(resolved.filter((item) => !item.position).map((item) => item.annotation.id))
      const segments = new Map<Text, { start: number; end: number; id: string; color: string }[]>()
      for (const { annotation, position } of resolved) {
        if (!position) continue
        for (let i = position.start; i < position.end; i++) {
          const point = index.points[i]
          if (!point || point.start === point.end) continue
          const list = segments.get(point.node) || []
          const previous = list[list.length - 1]
          if (previous?.id === annotation.id && previous.end === point.start)
            previous.end = point.end
          else
            list.push({
              start: point.start,
              end: point.end,
              id: annotation.id,
              color: annotationColors[annotation.color] + '66',
            })
          segments.set(point.node, list)
        }
      }
      for (const [node, parts] of segments) {
        const boundaries = [
          ...new Set([0, node.length, ...parts.flatMap((p) => [p.start, p.end])]),
        ].sort((a, b) => a - b)
        const fragment = document.createDocumentFragment()
        // Group adjacent characters with identical coverage to avoid a mark per character.
        let previous: HTMLElement | null = null
        for (let i = 0; i < boundaries.length - 1; i++) {
          const start = boundaries[i],
            end = boundaries[i + 1]
          const active = parts.filter((p) => p.start <= start && p.end >= end)
          const ids = [...new Set(active.map((p) => p.id))].join(' ')
          const text = node.data.slice(start, end)
          if (!ids) {
            fragment.append(document.createTextNode(text))
            previous = null
          } else if (previous?.dataset.annotations === ids)
            previous.append(document.createTextNode(text))
          else {
            const mark = document.createElement('mark')
            mark.dataset.annotations = ids
            mark.style.backgroundColor = active[0].color
            mark.style.color = 'inherit'
            mark.style.cursor = 'pointer'
            mark.textContent = text
            fragment.append(mark)
            previous = mark
          }
        }
        node.replaceWith(fragment)
      }
    })
    return () => {
      cancelled = true
      clearMarks(root)
    }
  }, [ref, contentKey, annotations])
  const jumpTo = (annotation: BookmarkAnnotation) => {
    const root = ref.current
    const mark =
      root &&
      Array.from(root.querySelectorAll<HTMLElement>('mark[data-annotations]')).find((item) =>
        item.dataset.annotations!.split(' ').includes(annotation.id)
      )
    mark?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  const clearSelection = useCallback(() => {
    selectionVersionRef.current++
    setSelection(null)
    setSelectionRect(null)
  }, [])
  return { selection, selectionRect, clearSelection, unresolved, jumpTo }
}
