import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import {
  closeSearchPanel,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
} from '@codemirror/search'
import CodeMirror, {
  EditorView,
  keymap,
  type ReactCodeMirrorRef,
} from '@uiw/react-codemirror'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react'

export interface CodeEditorProps {
  label: string
  language: 'html' | 'css'
  value: string
  onChange: (nextValue: string) => void
  defaultHeight?: number
  minHeight?: number
  placeholder?: string
  headerActions?: ReactNode
  onEditorViewChange?: (view: EditorView | null) => void
}

const DEFAULT_FONT_SIZE = 13
const MIN_FONT_SIZE = 6
const MAX_FONT_SIZE = 28
const HARD_MIN_HEIGHT = 100
const MAX_DRAG_VIEWPORT_RATIO = 0.7

function readDomDarkState(): boolean {
  if (typeof document === 'undefined') return false
  return document.documentElement.classList.contains('dark')
}

function useDocumentDarkMode(): boolean {
  const [isDark, setIsDark] = useState<boolean>(readDomDarkState)

  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => {
      setIsDark(root.classList.contains('dark'))
    })
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  return isDark
}

const KIOKU_BASE_THEME = EditorView.theme({
  '&': {
    height: '100%',
    maxHeight: '100%',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
  },
  '.cm-scroller': {
    overflow: 'auto',
  },
  '.cm-content': {
    caretColor: 'var(--accent)',
    padding: '8px 0',
  },
  '.cm-line': {
    padding: '0 10px',
  },
})

export function CodeEditor({
  label,
  language,
  value,
  onChange,
  defaultHeight = 260,
  minHeight = 100,
  placeholder,
  headerActions,
  onEditorViewChange,
}: CodeEditorProps) {
  const isDark = useDocumentDarkMode()

  const effectiveMinHeight = Math.max(HARD_MIN_HEIGHT, minHeight)

  const [fontSize, setFontSize] = useState(DEFAULT_FONT_SIZE)
  const [height, setHeight] = useState(() =>
    Math.max(effectiveMinHeight, defaultHeight),
  )
  const [isMinimized, setIsMinimized] = useState(false)
  const [isMaximized, setIsMaximized] = useState(false)

  const cmRef = useRef<ReactCodeMirrorRef>(null)
  const viewRef = useRef<EditorView | null>(null)
  const editorBodyRef = useRef<HTMLDivElement>(null)
  const pendingSearchOpenRef = useRef(false)
  const dragStateRef = useRef<{
    pointerId: number
    startY: number
    startHeight: number
  } | null>(null)

  const extensions = useMemo(
    () => [
      language === 'css' ? css() : html(),
      search({ top: true }),
      highlightSelectionMatches(),
      keymap.of(searchKeymap),
      EditorView.lineWrapping,
      KIOKU_BASE_THEME,
    ],
    [language],
  )

  // Non-passive wheel listener for Ctrl + Scroll zoom without zooming the browser page.
  useEffect(() => {
    if (isMinimized) return
    const container = editorBodyRef.current
    if (!container) return

    function handleWheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      setFontSize((prev) => {
        const delta = event.deltaY < 0 ? 1 : -1
        return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, prev + delta))
      })
    }

    container.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      container.removeEventListener('wheel', handleWheel)
    }
  }, [isMinimized, isMaximized])

  // Body scroll lock + two-step Esc precedence (close Find first, then exit Maximize) + Ctrl+F.
  useEffect(() => {
    if (!isMaximized) return

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDownCapture(event: KeyboardEvent) {
      const view = cmRef.current?.view ?? viewRef.current

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        if (view) {
          event.preventDefault()
          openSearchPanel(view)
        }
        return
      }

      if (event.key !== 'Escape') return

      if (view && searchPanelOpen(view.state)) {
        const target = event.target
        const insideEditor =
          target instanceof Node && view.dom.contains(target)
        if (!insideEditor) {
          event.preventDefault()
          event.stopPropagation()
          closeSearchPanel(view)
          view.focus()
        }
        // When focus is inside the editor/search panel, let CodeMirror close Find only.
        return
      }

      event.preventDefault()
      event.stopPropagation()
      setIsMaximized(false)
    }

    window.addEventListener('keydown', handleKeyDownCapture, true)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDownCapture, true)
    }
  }, [isMaximized])

  function handleOpenFind() {
    if (isMinimized) {
      pendingSearchOpenRef.current = true
      setIsMinimized(false)
      return
    }

    const view = cmRef.current?.view ?? viewRef.current
    if (view) {
      openSearchPanel(view)
    }
  }

  function handleToggleMinimize() {
    if (isMaximized) {
      setIsMaximized(false)
    }
    setIsMinimized((prev) => !prev)
  }

  function handleToggleMaximize() {
    setIsMinimized(false)
    setIsMaximized((prev) => !prev)
  }

  function stepFontSize(delta: -1 | 1) {
    setFontSize((prev) =>
      Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, prev + delta)),
    )
  }

  function handleResizePointerDown(event: PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragStateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: height,
    }
  }

  function handleResizePointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const maxDragHeight = Math.max(
      effectiveMinHeight,
      Math.round(window.innerHeight * MAX_DRAG_VIEWPORT_RATIO),
    )
    const nextHeight = Math.min(
      maxDragHeight,
      Math.max(
        effectiveMinHeight,
        Math.round(drag.startHeight + (event.clientY - drag.startY)),
      ),
    )
    setHeight(nextHeight)
  }

  function handleResizePointerEnd(event: PointerEvent<HTMLDivElement>) {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragStateRef.current = null
  }

  const editorStyle = {
    '--cm-font-size': `${fontSize}px`,
    height: isMaximized ? undefined : `${height}px`,
  } as CSSProperties

  return (
    <>
      {isMaximized && (
        <div
          aria-hidden="true"
          onClick={() => setIsMaximized(false)}
          className="fixed inset-0 z-40 bg-black/45"
        />
      )}

      <div
        className={
          isMaximized
            ? 'kioku-code-editor fixed inset-4 z-50 flex flex-col overflow-hidden rounded-md border border-border bg-surface focus-within:border-accent'
            : 'kioku-code-editor flex flex-col overflow-hidden rounded-md border border-border bg-surface transition-colors focus-within:border-accent'
        }
      >
        {/* Slim Stationery Header Toolbar — wraps cleanly on mobile without squishing */}
        <div className="flex flex-col gap-1.5 border-b border-border bg-surface-subtle/60 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2 sm:py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-xs font-medium text-text">{label}</span>
            <span className="shrink-0 rounded-xs border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] font-medium text-text-muted uppercase">
              {language}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="inline-flex shrink-0 items-center overflow-hidden rounded-sm border border-border bg-surface">
              <button
                type="button"
                disabled={fontSize <= MIN_FONT_SIZE}
                onClick={() => stepFontSize(-1)}
                aria-label={`Decrease ${label} font size`}
                title="Zoom out code font (Ctrl + Scroll)"
                className="min-h-[34px] min-w-[28px] px-1.5 font-mono text-xs text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-[30px] sm:min-w-[24px] sm:px-1"
              >
                -
              </button>
              <button
                type="button"
                onClick={() => setFontSize(DEFAULT_FONT_SIZE)}
                title="Click to reset font size to 13px (Ctrl + Scroll to zoom)"
                className="min-h-[34px] whitespace-nowrap border-x border-border px-1.5 font-mono text-[11px] tabular-nums text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[30px]"
              >
                {fontSize}px
              </button>
              <button
                type="button"
                disabled={fontSize >= MAX_FONT_SIZE}
                onClick={() => stepFontSize(1)}
                aria-label={`Increase ${label} font size`}
                title="Zoom in code font (Ctrl + Scroll)"
                className="min-h-[34px] min-w-[28px] px-1.5 font-mono text-xs text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-[30px] sm:min-w-[24px] sm:px-1"
              >
                +
              </button>
            </div>

            <button
              type="button"
              onClick={handleOpenFind}
              title="Find & Replace (Ctrl+F)"
              className="min-h-[34px] shrink-0 whitespace-nowrap rounded-sm border border-border bg-surface px-2.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[30px] sm:px-2"
            >
              Find
            </button>

            <button
              type="button"
              onClick={handleToggleMinimize}
              aria-expanded={!isMinimized}
              title={isMinimized ? 'Expand editor' : 'Minimize editor'}
              className="min-h-[34px] shrink-0 whitespace-nowrap rounded-sm border border-border bg-surface px-2.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[30px] sm:px-2"
            >
              {isMinimized ? 'Expand' : 'Min'}
            </button>

            <button
              type="button"
              onClick={handleToggleMaximize}
              title={isMaximized ? 'Restore editor (Esc)' : 'Maximize editor'}
              className={`min-h-[34px] shrink-0 whitespace-nowrap rounded-sm border px-2.5 text-[11px] font-medium transition-colors sm:min-h-[30px] sm:px-2 ${
                isMaximized
                  ? 'border-accent bg-accent text-[#FCFBF8] hover:opacity-90'
                  : 'border-border bg-surface text-text-muted hover:bg-surface-subtle hover:text-text'
              }`}
            >
              {isMaximized ? 'Restore' : 'Max'}
            </button>

            {headerActions}
          </div>
        </div>

        {/* CodeMirror Editor Body — fixed height with internal scrolling */}
        {!isMinimized && (
          <div
            ref={editorBodyRef}
            style={editorStyle}
            className={isMaximized ? 'flex-1 min-h-0 overflow-hidden' : 'overflow-hidden'}
          >
            <CodeMirror
              ref={cmRef}
              value={value}
              onChange={onChange}
              height="100%"
              className="h-full"
              theme={isDark ? 'dark' : 'light'}
              placeholder={placeholder}
              extensions={extensions}
              onCreateEditor={(view) => {
                viewRef.current = view
                onEditorViewChange?.(view)
                if (pendingSearchOpenRef.current) {
                  pendingSearchOpenRef.current = false
                  window.requestAnimationFrame(() => {
                    openSearchPanel(view)
                  })
                }
              }}
              basicSetup={{
                lineNumbers: true,
                highlightActiveLineGutter: true,
                highlightActiveLine: true,
                foldGutter: false,
                dropCursor: true,
                allowMultipleSelections: true,
                indentOnInput: true,
                bracketMatching: true,
                closeBrackets: true,
                autocompletion: false,
                highlightSelectionMatches: false,
                searchKeymap: false,
              }}
            />
          </div>
        )}

        {/* Bottom Drag-to-Resize Handle */}
        {!isMinimized && !isMaximized && (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={`Resize ${label} editor height`}
            title="Drag to resize editor height"
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerEnd}
            onPointerCancel={handleResizePointerEnd}
            className="flex h-3.5 cursor-row-resize items-center justify-center border-t border-border bg-surface-subtle/50 select-none touch-none transition-colors hover:bg-surface-subtle"
          >
            <span
              aria-hidden="true"
              className="h-[2px] w-10 rounded-xs bg-border"
            />
          </div>
        )}
      </div>
    </>
  )
}
