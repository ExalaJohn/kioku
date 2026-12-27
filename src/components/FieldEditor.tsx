import type { EditorView } from '@uiw/react-codemirror'
import DOMPurify from 'dompurify'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
} from 'react'
import { DriveReauthError } from '../lib/driveBackup'
import { formatFriendlyError } from '../lib/errors'
import {
  DriveNotConnectedError,
  escapeHtmlAttribute,
  findMediaRecordInMap,
  getMediaDataUrl,
  loadUserMediaMap,
  uploadMediaFile,
  type MediaKind,
} from '../lib/mediaStore'
import { CodeEditor } from './CodeEditor'

interface FieldEditorProps {
  userId: string
  fieldName: string
  value: string
  resetKey: number
  onChange: (nextHtml: string) => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

const EXTERNAL_OR_INLINE_URL = /^(?:https?:|data:|blob:|\/\/|#)/i

function serializeVisualDom(element: HTMLElement): string {
  const clone = element.cloneNode(true) as HTMLElement
  const resolvedImages = clone.querySelectorAll<HTMLImageElement>('img[data-kioku-src]')
  for (const img of resolvedImages) {
    const originalSrc = img.getAttribute('data-kioku-src')
    if (originalSrc) {
      img.setAttribute('src', originalSrc)
    }
    img.removeAttribute('data-kioku-src')
  }
  return clone.innerHTML
}

function normalizePastedImageFile(file: File): File {
  const existingName = file.name?.trim() ?? ''
  if (existingName && existingName.toLowerCase() !== 'image.png') {
    return file
  }
  const mime = file.type.toLowerCase()
  const ext =
    mime === 'image/jpeg'
      ? 'jpg'
      : mime === 'image/webp'
        ? 'webp'
        : mime === 'image/gif'
          ? 'gif'
          : 'png'
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  return new File([file], `paste-${stamp}.${ext}`, {
    type: file.type || `image/${ext === 'jpg' ? 'jpeg' : ext}`,
  })
}

function extractPastedImageFile(
  clipboardData: DataTransfer | null,
): File | null {
  if (!clipboardData) return null

  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i]
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) return normalizePastedImageFile(file)
      }
    }
  }

  if (clipboardData.files) {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const file = clipboardData.files[i]
      if (file && file.type.startsWith('image/')) {
        return normalizePastedImageFile(file)
      }
    }
  }

  return null
}

export function FieldEditor({
  userId,
  fieldName,
  value,
  resetKey,
  onChange,
  onNotify,
}: FieldEditorProps) {
  const [rawMode, setRawMode] = useState(false)
  const [uploadingKind, setUploadingKind] = useState<'image' | 'audio' | null>(
    null,
  )

  const visualRef = useRef<HTMLDivElement>(null)
  const cmViewRef = useRef<EditorView | null>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)
  const lastEmittedRef = useRef<string | null>(null)
  const savedRangeRef = useRef<Range | null>(null)
  const latestValueRef = useRef(value)

  useEffect(() => {
    latestValueRef.current = value
  }, [value])

  const hydrateVisualImages = useCallback(
    async (container: HTMLElement) => {
      const images = Array.from(container.querySelectorAll<HTMLImageElement>('img'))
      const relativeImgs = images.filter((img) => {
        if (img.hasAttribute('data-kioku-src')) return false
        const rawSrc = img.getAttribute('src')?.trim() ?? ''
        return rawSrc.length > 0 && !EXTERNAL_OR_INLINE_URL.test(rawSrc)
      })
      if (relativeImgs.length === 0) return

      let mediaMap
      try {
        mediaMap = await loadUserMediaMap(userId)
      } catch {
        return
      }

      await Promise.all(
        relativeImgs.map(async (img) => {
          const rawSrc = img.getAttribute('src')?.trim() ?? ''
          if (!rawSrc || img.hasAttribute('data-kioku-src')) return
          const record = findMediaRecordInMap(mediaMap, rawSrc)
          if (!record) return
          try {
            const dataUrl = await getMediaDataUrl(record.drive_file_id)
            if (img.isConnected && img.getAttribute('src')?.trim() === rawSrc) {
              img.setAttribute('data-kioku-src', rawSrc)
              img.src = dataUrl
            }
          } catch {
            // Leave original relative src untouched on error
          }
        }),
      )
    },
    [userId],
  )

  // Always sanitize HTML with DOMPurify before writing into the Visual contenteditable DOM.
  useEffect(() => {
    if (rawMode) return
    const element = visualRef.current
    if (!element) return

    const currentCanonical = serializeVisualDom(element)
    if (lastEmittedRef.current === value && currentCanonical === value) {
      return
    }

    const sanitized = DOMPurify.sanitize(value)
    if (currentCanonical !== sanitized) {
      element.innerHTML = sanitized
    }
    lastEmittedRef.current = sanitized
    void hydrateVisualImages(element)
  }, [rawMode, value, resetKey, hydrateVisualImages])

  function saveCurrentSelection() {
    const element = visualRef.current
    if (!element) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (element.contains(range.commonAncestorContainer)) {
      savedRangeRef.current = range.cloneRange()
    }
  }

  function emitVisualChange() {
    const element = visualRef.current
    if (!element) return
    const nextHtml = serializeVisualDom(element)
    lastEmittedRef.current = nextHtml
    onChange(nextHtml)
  }

  function insertSnippet(snippet: string, isImage: boolean) {
    if (rawMode) {
      const view = cmViewRef.current
      if (view) {
        const { from, to } = view.state.selection.main
        view.dispatch({
          changes: { from, to, insert: snippet },
          selection: { anchor: from + snippet.length },
        })
        view.focus()
        return
      }
      const prev = latestValueRef.current
      const separator = prev.length > 0 && !prev.endsWith('\n') ? '\n' : ''
      onChange(`${prev}${separator}${snippet}`)
      return
    }

    const element = visualRef.current
    if (!element) {
      onChange(`${latestValueRef.current}${snippet}`)
      return
    }

    element.focus()
    const selection = window.getSelection()
    let range: Range | null = null

    if (
      savedRangeRef.current &&
      element.contains(savedRangeRef.current.commonAncestorContainer)
    ) {
      range = savedRangeRef.current
    } else if (selection && selection.rangeCount > 0) {
      const current = selection.getRangeAt(0)
      if (element.contains(current.commonAncestorContainer)) {
        range = current
      }
    }

    const node: Node = isImage
      ? (() => {
          const temp = document.createElement('div')
          temp.innerHTML = DOMPurify.sanitize(snippet)
          return temp.firstChild ?? document.createTextNode(snippet)
        })()
      : document.createTextNode(snippet)

    if (range) {
      range.deleteContents()
      range.insertNode(node)
      const nextRange = document.createRange()
      nextRange.setStartAfter(node)
      nextRange.collapse(true)
      selection?.removeAllRanges()
      selection?.addRange(nextRange)
      savedRangeRef.current = nextRange.cloneRange()
    } else {
      element.appendChild(node)
    }

    emitVisualChange()
    if (isImage) {
      void hydrateVisualImages(element)
    }
  }

  async function handleAttachMedia(file: File, kind: Exclude<MediaKind, 'font'>) {
    if (uploadingKind) return
    setUploadingKind(kind)
    try {
      const uploaded = await uploadMediaFile(userId, file, kind)
      if (kind === 'image') {
        insertSnippet(
          `<img src="${escapeHtmlAttribute(uploaded.filename)}">`,
          true,
        )
        onNotify(`Attached image ${uploaded.filename}`)
      } else {
        insertSnippet(`[sound:${uploaded.filename}]`, false)
        onNotify(`Attached audio ${uploaded.filename}`)
      }
    } catch (err: unknown) {
      if (err instanceof DriveNotConnectedError) {
        onNotify(
          'Connect Google Drive in Backups first to attach media.',
          'info',
        )
      } else if (err instanceof DriveReauthError) {
        onNotify(
          'Google Drive needs reconnection. Open Backups to reconnect.',
          'info',
        )
      } else {
        onNotify(
          formatFriendlyError(err, `Unable to upload ${kind} file.`),
          'info',
        )
      }
    } finally {
      setUploadingKind(null)
    }
  }

  function handleFileInputChange(
    event: ChangeEvent<HTMLInputElement>,
    kind: 'image' | 'audio',
  ) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    void handleAttachMedia(file, kind)
  }

  function handleVisualPaste(event: ClipboardEvent<HTMLDivElement>) {
    const pastedImage = extractPastedImageFile(event.clipboardData)
    if (pastedImage) {
      event.preventDefault()
      saveCurrentSelection()
      void handleAttachMedia(pastedImage, 'image')
      return
    }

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
      savedRangeRef.current = nextRange.cloneRange()
    }

    emitVisualChange()
  }

  function handleRawContainerPaste(event: ClipboardEvent<HTMLDivElement>) {
    const pastedImage = extractPastedImageFile(event.clipboardData)
    if (pastedImage) {
      event.preventDefault()
      event.stopPropagation()
      void handleAttachMedia(pastedImage, 'image')
    }
  }

  function handleToggleMode() {
    lastEmittedRef.current = null
    savedRangeRef.current = null
    setRawMode((prev) => !prev)
  }

  const toolbarActions = (
    <div className="flex shrink-0 items-center gap-1">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        onChange={(e) => handleFileInputChange(e, 'image')}
        className="sr-only"
        aria-label={`Attach image to ${fieldName}`}
      />
      <input
        ref={audioInputRef}
        type="file"
        accept="audio/*"
        onChange={(e) => handleFileInputChange(e, 'audio')}
        className="sr-only"
        aria-label={`Attach audio to ${fieldName}`}
      />

      <button
        type="button"
        disabled={uploadingKind !== null}
        onMouseDown={(e) => {
          // Keep current visual selection intact before opening the file picker
          e.preventDefault()
          saveCurrentSelection()
        }}
        onClick={() => imageInputRef.current?.click()}
        aria-label={`Attach image to ${fieldName}`}
        title="Attach image (or paste image from clipboard)"
        className="inline-flex min-h-[30px] items-center justify-center rounded-sm border border-border bg-surface px-2 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-45"
      >
        {uploadingKind === 'image' ? 'Uploading…' : 'Image'}
      </button>

      <button
        type="button"
        disabled={uploadingKind !== null}
        onMouseDown={(e) => {
          e.preventDefault()
          saveCurrentSelection()
        }}
        onClick={() => audioInputRef.current?.click()}
        aria-label={`Attach audio to ${fieldName}`}
        title="Attach audio clip ([sound:filename])"
        className="inline-flex min-h-[30px] items-center justify-center rounded-sm border border-border bg-surface px-2 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-45"
      >
        {uploadingKind === 'audio' ? 'Uploading…' : 'Audio'}
      </button>

      <button
        type="button"
        onClick={handleToggleMode}
        aria-pressed={rawMode}
        aria-label={`Toggle Raw HTML mode for ${fieldName}`}
        title={rawMode ? 'Switch to Visual editor' : 'Switch to Raw HTML editor'}
        className={`inline-flex min-h-[30px] min-w-[36px] items-center justify-center rounded-sm border px-2 font-mono text-xs font-semibold transition-colors ${
          rawMode
            ? 'border-accent bg-accent text-[#FCFBF8]'
            : 'border-border bg-surface text-text-muted hover:bg-surface-subtle hover:text-text'
        }`}
      >
        {'<>'}
      </button>
    </div>
  )

  if (rawMode) {
    return (
      <div onPasteCapture={handleRawContainerPaste}>
        <CodeEditor
          label={fieldName}
          language="html"
          value={value}
          onChange={onChange}
          defaultHeight={140}
          minHeight={100}
          placeholder={`Enter raw HTML for ${fieldName}…`}
          headerActions={toolbarActions}
          onEditorViewChange={(view) => {
            cmViewRef.current = view
          }}
        />
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-md border border-border bg-surface transition-colors focus-within:border-accent">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/60 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-xs font-medium text-text">
            {fieldName}
          </span>
          <span className="text-[11px] text-text-muted">Visual</span>
        </div>

        {toolbarActions}
      </div>

      <div
        ref={visualRef}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={`${fieldName} Visual editor`}
        data-placeholder={`Write ${fieldName}…`}
        onInput={emitVisualChange}
        onPaste={handleVisualPaste}
        onKeyUp={saveCurrentSelection}
        onMouseUp={saveCurrentSelection}
        onBlur={saveCurrentSelection}
        className="kioku-visual-editor min-h-[108px] w-full bg-surface px-3.5 py-3 text-sm leading-relaxed text-text focus:outline-none"
      />
    </div>
  )
}
