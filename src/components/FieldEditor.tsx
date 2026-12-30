import type { EditorView } from '@uiw/react-codemirror'
import DOMPurify from 'dompurify'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react'
import { DriveReauthError } from '../lib/driveBackup'
import { formatFriendlyError } from '../lib/errors'
import { classifySupportedMediaFile } from '../lib/localFolders'
import {
  DriveNotConnectedError,
  escapeHtmlAttribute,
  extractMediaReferences,
  findMediaRecordInMap,
  getMediaDataUrl,
  loadUserMediaMap,
  uploadMediaFile,
} from '../lib/mediaStore'
import { CodeEditor } from './CodeEditor'

export type FieldSnippetInserter = (snippet: string, isImage: boolean) => void

interface FieldEditorProps {
  userId: string
  fieldName: string
  value: string
  resetKey: number
  mediaRevision?: number
  onChange: (nextHtml: string) => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
  onFocusField?: () => void
  onPastedMediaTags?: (pastedText: string) => void
  onRegisterInserter?: (
    fieldName: string,
    inserter: FieldSnippetInserter | null,
  ) => void
}

interface PendingUploadFile {
  file: File
  kind: 'image' | 'audio'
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

function normalizeClipboardMediaFile(
  file: File,
  kind: 'image' | 'audio',
  index: number,
): File {
  const existingName = file.name?.trim() ?? ''
  if (
    existingName &&
    !(kind === 'image' && existingName.toLowerCase() === 'image.png')
  ) {
    return file
  }

  const mime = (file.type || '').toLowerCase()
  const ext =
    kind === 'image'
      ? mime === 'image/jpeg'
        ? 'jpg'
        : mime === 'image/webp'
          ? 'webp'
          : mime === 'image/gif'
            ? 'gif'
            : mime === 'image/avif'
              ? 'avif'
              : 'png'
      : mime.includes('wav')
        ? 'wav'
        : mime.includes('ogg')
          ? 'ogg'
          : mime.includes('mp4') || mime.includes('m4a')
            ? 'm4a'
            : mime.includes('webm')
              ? 'webm'
              : 'mp3'

  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  const suffix = index > 0 ? `-${index + 1}` : ''
  return new File([file], `paste-${stamp}${suffix}.${ext}`, {
    type: file.type || (kind === 'image' ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : `audio/${ext}`),
  })
}

function extractMediaFilesFromDataTransfer(
  dataTransfer: DataTransfer | null,
  fromClipboard: boolean,
): PendingUploadFile[] {
  if (!dataTransfer) return []

  const results: PendingUploadFile[] = []
  const seenKeys = new Set<string>()

  const pushIfSupported = (rawFile: File | null) => {
    if (!rawFile) return
    const kind = classifySupportedMediaFile(rawFile)
    if (!kind) return
    const dedupeKey = `${rawFile.name}:${rawFile.size}:${rawFile.lastModified}:${rawFile.type}`
    if (seenKeys.has(dedupeKey)) return
    seenKeys.add(dedupeKey)
    const normalized = fromClipboard
      ? normalizeClipboardMediaFile(rawFile, kind, results.length)
      : rawFile
    results.push({ file: normalized, kind })
  }

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i]
      if (item.kind === 'file') {
        pushIfSupported(item.getAsFile())
      }
    }
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      pushIfSupported(dataTransfer.files[i])
    }
  }

  return results
}

function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  return Array.from(dataTransfer.types ?? []).includes('Files')
}

export function FieldEditor({
  userId,
  fieldName,
  value,
  resetKey,
  mediaRevision = 0,
  onChange,
  onNotify,
  onFocusField,
  onPastedMediaTags,
  onRegisterInserter,
}: FieldEditorProps) {
  const [rawMode, setRawMode] = useState(false)
  const [uploadStatus, setUploadStatus] = useState<string | null>(null)
  const [isDragOver, setIsDragOver] = useState(false)

  const visualRef = useRef<HTMLDivElement>(null)
  const cmViewRef = useRef<EditorView | null>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)
  const lastEmittedRef = useRef<string | null>(null)
  const savedRangeRef = useRef<Range | null>(null)
  const latestValueRef = useRef(value)
  const dragDepthRef = useRef(0)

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
    if (lastEmittedRef.current !== value || currentCanonical !== value) {
      const sanitized = DOMPurify.sanitize(value)
      if (currentCanonical !== sanitized) {
        element.innerHTML = sanitized
      }
      lastEmittedRef.current = sanitized
    }

    void hydrateVisualImages(element)
  }, [rawMode, value, resetKey, mediaRevision, hydrateVisualImages])

  const saveCurrentSelection = useCallback(() => {
    const element = visualRef.current
    if (!element) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (element.contains(range.commonAncestorContainer)) {
      savedRangeRef.current = range.cloneRange()
    }
  }, [])

  const emitVisualChange = useCallback(() => {
    const element = visualRef.current
    if (!element) return
    const nextHtml = serializeVisualDom(element)
    lastEmittedRef.current = nextHtml
    onChange(nextHtml)
  }, [onChange])

  const insertSnippet = useCallback(
    (snippet: string, isImage: boolean) => {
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
    },
    [rawMode, onChange, emitVisualChange, hydrateVisualImages],
  )

  useEffect(() => {
    if (!onRegisterInserter) return
    onRegisterInserter(fieldName, insertSnippet)
    return () => {
      onRegisterInserter(fieldName, null)
    }
  }, [fieldName, insertSnippet, onRegisterInserter])

  async function handleAttachMediaBatch(items: readonly PendingUploadFile[]) {
    if (items.length === 0 || uploadStatus !== null) return

    let uploadedCount = 0
    let lastUploadedLabel = ''

    try {
      for (let i = 0; i < items.length; i += 1) {
        const { file, kind } = items[i]
        setUploadStatus(
          items.length > 1
            ? `Uploading ${i + 1}/${items.length}…`
            : 'Uploading…',
        )

        const uploaded = await uploadMediaFile(userId, file, kind)
        if (kind === 'image') {
          insertSnippet(
            `<img src="${escapeHtmlAttribute(uploaded.filename)}">`,
            true,
          )
        } else {
          insertSnippet(`[sound:${uploaded.filename}]`, false)
        }
        uploadedCount += 1
        lastUploadedLabel = uploaded.filename
      }

      if (uploadedCount === 1) {
        onNotify(`Attached ${lastUploadedLabel}`)
      } else if (uploadedCount > 1) {
        onNotify(`Attached ${uploadedCount} media files`)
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
          formatFriendlyError(err, 'Unable to upload media file.'),
          'info',
        )
      }
    } finally {
      setUploadStatus(null)
    }
  }

  function handleFileInputChange(
    event: ChangeEvent<HTMLInputElement>,
    kind: 'image' | 'audio',
  ) {
    const fileList = event.target.files
    if (!fileList || fileList.length === 0) return
    const items: PendingUploadFile[] = Array.from(fileList).map((file) => ({
      file,
      kind,
    }))
    event.target.value = ''
    void handleAttachMediaBatch(items)
  }

  function checkPastedTextForMediaTags(clipboardData: DataTransfer | null) {
    if (!clipboardData || !onPastedMediaTags) return
    const htmlData = clipboardData.getData('text/html')
    const plainData = clipboardData.getData('text/plain')
    const combined = [htmlData, plainData].filter(Boolean).join('\n')
    if (combined && extractMediaReferences(combined).length > 0) {
      onPastedMediaTags(combined)
    }
  }

  function handleVisualPaste(event: ClipboardEvent<HTMLDivElement>) {
    const mediaFiles = extractMediaFilesFromDataTransfer(
      event.clipboardData,
      true,
    )
    if (mediaFiles.length > 0) {
      event.preventDefault()
      saveCurrentSelection()
      void handleAttachMediaBatch(mediaFiles)
      return
    }

    const htmlData = event.clipboardData.getData('text/html')
    checkPastedTextForMediaTags(event.clipboardData)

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
    const mediaFiles = extractMediaFilesFromDataTransfer(
      event.clipboardData,
      true,
    )
    if (mediaFiles.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      void handleAttachMediaBatch(mediaFiles)
      return
    }

    checkPastedTextForMediaTags(event.clipboardData)
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDragOver(false)
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    dragDepthRef.current = 0
    setIsDragOver(false)
    onFocusField?.()

    const mediaFiles = extractMediaFilesFromDataTransfer(
      event.dataTransfer,
      false,
    )
    if (mediaFiles.length === 0) {
      onNotify(
        'Only image and audio files can be dropped into a field.',
        'info',
      )
      return
    }

    void handleAttachMediaBatch(mediaFiles)
  }

  function handleToggleMode() {
    lastEmittedRef.current = null
    savedRangeRef.current = null
    setRawMode((prev) => !prev)
  }

  const isUploading = uploadStatus !== null

  const toolbarActions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => handleFileInputChange(e, 'image')}
        className="sr-only"
        aria-label={`Attach image to ${fieldName}`}
      />
      <input
        ref={audioInputRef}
        type="file"
        accept="audio/*"
        multiple
        onChange={(e) => handleFileInputChange(e, 'audio')}
        className="sr-only"
        aria-label={`Attach audio to ${fieldName}`}
      />

      {uploadStatus && (
        <span className="shrink-0 px-1.5 text-[11px] font-medium text-accent">
          {uploadStatus}
        </span>
      )}

      <button
        type="button"
        disabled={isUploading}
        onMouseDown={(e) => {
          // Keep current visual selection intact before opening the file picker
          e.preventDefault()
          saveCurrentSelection()
        }}
        onClick={() => {
          onFocusField?.()
          imageInputRef.current?.click()
        }}
        aria-label={`Attach image to ${fieldName}`}
        title="Attach image (or paste / drag-and-drop)"
        className="inline-flex min-h-[34px] shrink-0 whitespace-nowrap items-center justify-center rounded-sm border border-border bg-surface px-2.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[30px] sm:px-2"
      >
        Image
      </button>

      <button
        type="button"
        disabled={isUploading}
        onMouseDown={(e) => {
          e.preventDefault()
          saveCurrentSelection()
        }}
        onClick={() => {
          onFocusField?.()
          audioInputRef.current?.click()
        }}
        aria-label={`Attach audio to ${fieldName}`}
        title="Attach audio clip (or paste / drag-and-drop)"
        className="inline-flex min-h-[34px] shrink-0 whitespace-nowrap items-center justify-center rounded-sm border border-border bg-surface px-2.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[30px] sm:px-2"
      >
        Audio
      </button>

      <button
        type="button"
        onClick={handleToggleMode}
        aria-pressed={rawMode}
        aria-label={`Toggle Raw HTML mode for ${fieldName}`}
        title={rawMode ? 'Switch to Visual editor' : 'Switch to Raw HTML editor'}
        className={`inline-flex min-h-[34px] min-w-[38px] shrink-0 whitespace-nowrap items-center justify-center rounded-sm border px-2.5 font-mono text-xs font-semibold transition-colors sm:min-h-[30px] sm:min-w-[36px] sm:px-2 ${
          rawMode
            ? 'border-accent bg-accent text-[#FCFBF8]'
            : 'border-border bg-surface text-text-muted hover:bg-surface-subtle hover:text-text'
        }`}
      >
        {'<>'}
      </button>
    </div>
  )

  const dropOverlay = isDragOver && (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md border-2 border-accent bg-surface/85">
      <span className="rounded-md border border-accent bg-surface px-3 py-1.5 text-xs font-medium text-accent">
        Drop image or audio into {fieldName}
      </span>
    </div>
  )

  if (rawMode) {
    return (
      <div
        onFocusCapture={onFocusField}
        onPasteCapture={handleRawContainerPaste}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="relative scroll-mt-24 scroll-mb-24"
      >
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
        {dropOverlay}
      </div>
    )
  }

  return (
    <div
      onFocusCapture={onFocusField}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative scroll-mt-24 scroll-mb-24 overflow-hidden rounded-md border bg-surface transition-colors focus-within:border-accent ${
        isDragOver ? 'border-accent' : 'border-border'
      }`}
    >
      <div className="flex flex-col gap-1.5 border-b border-border bg-surface-subtle/60 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2 sm:py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-xs font-medium text-text">
            {fieldName}
          </span>
          <span className="shrink-0 text-[11px] text-text-muted">Visual</span>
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
        className="kioku-visual-editor scroll-mt-24 scroll-mb-24 min-h-[108px] w-full bg-surface px-3.5 py-3 text-sm leading-relaxed text-text focus:outline-none"
      />

      {dropOverlay}
    </div>
  )
}
