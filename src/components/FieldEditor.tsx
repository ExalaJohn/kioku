import DOMPurify from 'dompurify'
import { useEffect, useRef, useState, type ClipboardEvent } from 'react'

interface FieldEditorProps {
  fieldName: string
  value: string
  resetKey: number
  onChange: (nextHtml: string) => void
}

export function FieldEditor({
  fieldName,
  value,
  resetKey,
  onChange,
}: FieldEditorProps) {
  const [rawMode, setRawMode] = useState(false)
  const visualRef = useRef<HTMLDivElement>(null)
  const lastEmittedRef = useRef<string | null>(null)

  // Always sanitize HTML with DOMPurify before writing into the Visual contenteditable DOM.
  useEffect(() => {
    if (rawMode) return
    const element = visualRef.current
    if (!element) return

    if (lastEmittedRef.current === value && element.innerHTML === value) {
      return
    }

    const sanitized = DOMPurify.sanitize(value)
    if (element.innerHTML !== sanitized) {
      element.innerHTML = sanitized
    }
    lastEmittedRef.current = sanitized
  }, [rawMode, value, resetKey])

  function handleVisualInput() {
    const element = visualRef.current
    if (!element) return
    const nextHtml = element.innerHTML
    lastEmittedRef.current = nextHtml
    onChange(nextHtml)
  }

  function handleVisualPaste(event: ClipboardEvent<HTMLDivElement>) {
    const htmlData = event.clipboardData.getData('text/html')
    if (!htmlData) {
      return
    }

    event.preventDefault()
    const sanitizedHtml = DOMPurify.sanitize(htmlData)
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return

    const range = selection.getRangeAt(0)
    range.deleteContents()
    const fragment = range.createContextualFragment(sanitizedHtml)
    const lastNode = fragment.lastChild
    range.insertNode(fragment)

    if (lastNode) {
      const nextRange = document.createRange()
      nextRange.setStartAfter(lastNode)
      nextRange.collapse(true)
      selection.removeAllRanges()
      selection.addRange(nextRange)
    }

    handleVisualInput()
  }

  function handleToggleMode() {
    lastEmittedRef.current = null
    setRawMode((prev) => !prev)
  }

  return (
    <div className="overflow-hidden rounded-md border border-border bg-surface transition-colors focus-within:border-accent">
      <div className="flex items-center justify-between border-b border-border bg-surface-subtle/60 px-3.5 py-1.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-text">{fieldName}</span>
          <span className="text-[11px] text-text-muted">
            {rawMode ? 'HTML' : 'Visual'}
          </span>
        </div>

        <button
          type="button"
          onClick={handleToggleMode}
          aria-pressed={rawMode}
          aria-label={`Toggle Raw HTML mode for ${fieldName}`}
          title={rawMode ? 'Switch to Visual editor' : 'Switch to Raw HTML editor'}
          className={`inline-flex min-h-[34px] min-w-[38px] items-center justify-center rounded-sm border px-2 font-mono text-xs font-semibold transition-colors ${
            rawMode
              ? 'border-accent bg-accent text-[#FCFBF8] dark:text-[#141413]'
              : 'border-border bg-surface text-text-muted hover:bg-surface-subtle hover:text-text'
          }`}
        >
          {'<>'}
        </button>
      </div>

      {rawMode ? (
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={4}
          spellCheck={false}
          aria-label={`${fieldName} Raw HTML`}
          placeholder={`Enter raw HTML for ${fieldName}…`}
          className="block w-full resize-y bg-surface-subtle px-3.5 py-3 font-mono text-xs leading-relaxed text-text placeholder:text-text-muted/60 focus:outline-none"
        />
      ) : (
        <div
          ref={visualRef}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={`${fieldName} Visual editor`}
          data-placeholder={`Write ${fieldName}…`}
          onInput={handleVisualInput}
          onPaste={handleVisualPaste}
          className="kioku-visual-editor min-h-[108px] w-full bg-surface px-3.5 py-3 text-sm leading-relaxed text-text focus:outline-none"
        />
      )}
    </div>
  )
}
