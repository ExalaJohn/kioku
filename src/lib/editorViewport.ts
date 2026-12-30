import { useEffect, useState } from 'react'

export interface VisualViewportMetrics {
  height: number | null
  offsetTop: number
  keyboardOpen: boolean
}

function readViewportMetrics(): VisualViewportMetrics {
  if (typeof window === 'undefined') {
    return { height: null, offsetTop: 0, keyboardOpen: false }
  }
  const vv = window.visualViewport
  if (!vv) {
    return { height: null, offsetTop: 0, keyboardOpen: false }
  }
  const height = Math.round(vv.height)
  const offsetTop = Math.round(vv.offsetTop)
  const keyboardOpen = window.innerHeight - vv.height > 100
  return { height, offsetTop, keyboardOpen }
}

/**
 * Tracks `window.visualViewport` (`resize` & `scroll`) so modals/overlays stay
 * strictly above the Android/iOS soft keyboard without losing their sticky header.
 */
export function useVisualViewportMetrics(
  active: boolean,
): VisualViewportMetrics {
  const [metrics, setMetrics] = useState<VisualViewportMetrics>(() =>
    active ? readViewportMetrics() : { height: null, offsetTop: 0, keyboardOpen: false },
  )

  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    const vv = window.visualViewport
    if (!vv) return

    const sync = () => {
      const next = readViewportMetrics()
      setMetrics((prev) =>
        prev.height === next.height &&
        prev.offsetTop === next.offsetTop &&
        prev.keyboardOpen === next.keyboardOpen
          ? prev
          : next,
      )
    }

    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    window.addEventListener('resize', sync)

    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
      window.removeEventListener('resize', sync)
    }
  }, [active])

  return active
    ? metrics
    : { height: null, offsetTop: 0, keyboardOpen: false }
}

function getCaretOrFocusRect(activeEl: HTMLElement): DOMRect | null {
  // 1. CodeMirror primary cursor element if present inside active editor
  const cmEditor = activeEl.closest('.cm-editor')
  if (cmEditor) {
    const cursor = cmEditor.querySelector('.cm-cursor-primary')
    if (cursor) {
      const rect = cursor.getBoundingClientRect()
      if (rect.height > 0 || rect.top !== 0) {
        return rect
      }
    }
  }

  // 2. Active text selection / caret inside contenteditable or CodeMirror
  if (activeEl.isContentEditable || cmEditor) {
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0).cloneRange()
      range.collapse(false)
      const clientRects = range.getClientRects()
      if (clientRects.length > 0) {
        const rect = clientRects[clientRects.length - 1]
        if (rect.height > 0 || rect.top !== 0) {
          return rect
        }
      }
      const bounding = range.getBoundingClientRect()
      if (bounding.height > 0 || bounding.top !== 0) {
        return bounding
      }
    }
  }

  // 3. Fallback to the focused control itself (input / textarea / empty contenteditable)
  const elRect = activeEl.getBoundingClientRect()
  return elRect.height > 0 ? elRect : null
}

/**
 * Smoothly adjusts a scrollable editor container so the currently focused field
 * (or active caret line inside a tall multiline field) stays within the visible
 * band between the sticky header and the soft keyboard. Only scrolls if clipped.
 */
export function scrollFocusedFieldIntoContainer(
  scrollContainer: HTMLElement | null,
  options?: { topClearance?: number; bottomClearance?: number; behavior?: ScrollBehavior },
): void {
  if (!scrollContainer || typeof document === 'undefined') return
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return
  if (!scrollContainer.contains(active)) return

  const rect = getCaretOrFocusRect(active)
  if (!rect) return

  const containerRect = scrollContainer.getBoundingClientRect()
  const topClearance = options?.topClearance ?? 20
  const bottomClearance = options?.bottomClearance ?? 28

  const visibleTop = containerRect.top + topClearance
  const visibleBottom = containerRect.bottom - bottomClearance
  if (visibleBottom <= visibleTop) return

  let delta = 0
  if (rect.bottom > visibleBottom) {
    delta = rect.bottom - visibleBottom
  } else if (rect.top < visibleTop) {
    delta = rect.top - visibleTop
  }

  if (Math.abs(delta) >= 2) {
    scrollContainer.scrollBy({
      top: delta,
      behavior: options?.behavior ?? 'smooth',
    })
  }
}

/**
 * Same caret/field visibility helper for page-level scrolling (e.g. NoteEditorPage),
 * using `window.visualViewport` bounds and clearing any sticky header height.
 */
export function scrollFocusedFieldIntoWindow(
  scopeEl: HTMLElement | null,
  topClearancePx: number,
  bottomClearancePx = 28,
  behavior: ScrollBehavior = 'smooth',
): void {
  if (!scopeEl || typeof document === 'undefined' || typeof window === 'undefined') {
    return
  }
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return
  if (!scopeEl.contains(active)) return

  const rect = getCaretOrFocusRect(active)
  if (!rect) return

  const vv = window.visualViewport
  const viewportTop = vv ? vv.offsetTop : 0
  const viewportHeight = vv ? vv.height : window.innerHeight
  const visibleTop = viewportTop + topClearancePx
  const visibleBottom = viewportTop + viewportHeight - bottomClearancePx
  if (visibleBottom <= visibleTop) return

  let delta = 0
  if (rect.bottom > visibleBottom) {
    delta = rect.bottom - visibleBottom
  } else if (rect.top < visibleTop) {
    delta = rect.top - visibleTop
  }

  if (Math.abs(delta) >= 2) {
    window.scrollBy({ top: delta, behavior })
  }
}
