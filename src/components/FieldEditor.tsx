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
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs transition focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-500/15">
      <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/80 px-3.5 py-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
            {fieldName}
          </span>
          <span className="text-[11px] text-slate-400">
            {rawMode ? 'Raw HTML' : 'Visual'}
          </span>
        </div>

        <button
          type="button"
          onClick={handleToggleMode}
          aria-pressed={rawMode}
          aria-label={`Toggle Raw HTML mode for ${fieldName}`}
          title={rawMode ? 'Switch to Visual editor' : 'Switch to Raw HTML editor'}
          className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-mono text-xs font-semibold transition ${
            rawMode
              ? 'bg-indigo-600 text-white shadow-2xs hover:bg-indigo-700'
              : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-900'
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
          className="block w-full resize-y bg-slate-950 px-3.5 py-3 font-mono text-xs leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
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
          className="kioku-visual-editor min-h-[104px] w-full px-3.5 py-3 text-sm leading-relaxed text-slate-900 focus:outline-none"
        />
      )}
    </div>
  )
}
