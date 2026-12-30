import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import { updateNoteAndSyncCards } from '../lib/db'
import { DriveReauthError } from '../lib/driveBackup'
import {
  scrollFocusedFieldIntoContainer,
  useVisualViewportMetrics,
} from '../lib/editorViewport'
import { formatFriendlyError } from '../lib/errors'
import { autoIngestMissingMedia, DriveNotConnectedError } from '../lib/mediaStore'
import type { DeckWithCounts, Note, NoteType } from '../types/kioku'
import { FieldEditor } from './FieldEditor'

export interface EditNoteSavedPayload {
  noteId: string
  previousFields: Record<string, string>
  previousTags: string[]
  nextFields: Record<string, string>
  nextTags: string[]
  addedCardIds: string[]
  addedCardRows: Record<string, unknown>[]
  addedCount: number
  emptyCardCount: number
  overriddenDeckNames: string[]
}

interface EditNoteModalProps {
  userId: string
  note: Note
  noteType: NoteType
  allDecks: DeckWithCounts[]
  onSaved: (payload: EditNoteSavedPayload) => void
  onClose: () => void
  onNotify: (
    text: string,
    tone?: 'success' | 'info',
    options?: { canUndo?: boolean },
  ) => void
}

function hasVisibleContent(html: string): boolean {
  const stripped = html
    .replace(/<br\s*\/?>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .trim()
  return stripped.length > 0
}

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const token of raw.split(/\s+/)) {
    const clean = token.trim()
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    result.push(clean)
  }
  return result
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function EditNoteModal({
  userId,
  note,
  noteType,
  allDecks,
  onSaved,
  onClose,
  onNotify,
}: EditNoteModalProps) {
  const initialFields = useMemo(() => {
    const snapshot: Record<string, string> = {}
    for (const fieldName of noteType.fields) {
      snapshot[fieldName] = note.fields[fieldName] ?? ''
    }
    return snapshot
  }, [note.fields, noteType.fields])

  const initialTags = useMemo(() => parseTagsInput(note.tags.join(' ')), [note.tags])

  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => ({
    ...initialFields,
  }))
  const [tagsText, setTagsText] = useState<string>(() => note.tags.join(' '))
  const [mediaRevision, setMediaRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false)

  const scrollBodyRef = useRef<HTMLDivElement>(null)
  const prevViewportHeightRef = useRef<number | null>(null)
  const viewport = useVisualViewportMetrics(true)

  const isDirty = useMemo(() => {
    for (const fieldName of noteType.fields) {
      if ((fieldValues[fieldName] ?? '') !== (initialFields[fieldName] ?? '')) {
        return true
      }
    }
    const currentTags = parseTagsInput(tagsText)
    return !areStringArraysEqual(currentTags, initialTags)
  }, [noteType.fields, fieldValues, initialFields, tagsText, initialTags])

  const requestClose = useCallback(() => {
    if (saving) return
    if (!isDirty) {
      onClose()
      return
    }
    setShowDiscardConfirm(true)
  }, [saving, isDirty, onClose])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || saving) return
      event.preventDefault()
      event.stopPropagation()
      if (showDiscardConfirm) {
        setShowDiscardConfirm(false)
      } else {
        requestClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [saving, showDiscardConfirm, requestClose])

  // Keep focused field / caret visible when keyboard opens (visualViewport shrinks)
  useEffect(() => {
    const prevHeight = prevViewportHeightRef.current
    prevViewportHeightRef.current = viewport.height
    if (
      prevHeight !== null &&
      viewport.height !== null &&
      viewport.height < prevHeight - 40
    ) {
      const rafId = window.requestAnimationFrame(() => {
        scrollFocusedFieldIntoContainer(scrollBodyRef.current, {
          topClearance: 16,
          bottomClearance: 28,
          behavior: 'smooth',
        })
      })
      return () => window.cancelAnimationFrame(rafId)
    }
  }, [viewport.height])

  // Adjust scroll on focusin or when typing pushes the active caret out of the visible band
  useEffect(() => {
    const container = scrollBodyRef.current
    if (!container) return

    let settleTimer: number | null = null

    const handleFocusIn = () => {
      window.requestAnimationFrame(() => {
        scrollFocusedFieldIntoContainer(container, {
          topClearance: 16,
          bottomClearance: 28,
          behavior: 'smooth',
        })
      })
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer)
      }
      settleTimer = window.setTimeout(() => {
        scrollFocusedFieldIntoContainer(container, {
          topClearance: 16,
          bottomClearance: 28,
          behavior: 'smooth',
        })
      }, 220)
    }

    const handleInput = () => {
      window.requestAnimationFrame(() => {
        scrollFocusedFieldIntoContainer(container, {
          topClearance: 16,
          bottomClearance: 28,
          behavior: 'auto',
        })
      })
    }

    container.addEventListener('focusin', handleFocusIn)
    container.addEventListener('input', handleInput)
    return () => {
      container.removeEventListener('focusin', handleFocusIn)
      container.removeEventListener('input', handleInput)
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer)
      }
    }
  }, [])

  async function runAutoIngest(texts: readonly string[]) {
    try {
      const result = await autoIngestMissingMedia(userId, texts)
      if (result.uploaded.length > 0) {
        setMediaRevision((prev) => prev + 1)
        onNotify(
          `Uploaded ${result.uploaded.length} local ${result.uploaded.length === 1 ? 'file' : 'files'} to Drive`,
        )
      }
    } catch (err: unknown) {
      if (err instanceof DriveNotConnectedError) {
        onNotify('Connect Google Drive in Backups first to attach media.', 'info')
      } else if (err instanceof DriveReauthError) {
        onNotify(
          'Google Drive needs reconnection. Open Backups to reconnect.',
          'info',
        )
      }
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setError(null)

    const fieldsPayload: Record<string, string> = {}
    let anyContent = false
    for (const fieldName of noteType.fields) {
      const val = fieldValues[fieldName] ?? ''
      fieldsPayload[fieldName] = val
      if (hasVisibleContent(val)) {
        anyContent = true
      }
    }

    if (!anyContent) {
      setError('Fill in at least one field before saving.')
      return
    }

    const nextTags = parseTagsInput(tagsText)
    const previousFields = { ...note.fields }
    const previousTags = [...note.tags]

    setSaving(true)
    try {
      await runAutoIngest(Object.values(fieldsPayload))

      const res = await updateNoteAndSyncCards({
        userId,
        noteId: note.id,
        noteType,
        fields: fieldsPayload,
        tags: nextTags,
        allDecks,
      })

      onSaved({
        noteId: note.id,
        previousFields,
        previousTags,
        nextFields: fieldsPayload,
        nextTags,
        addedCardIds: res.addedCardIds,
        addedCardRows: res.addedCardRows,
        addedCount: res.addedCount,
        emptyCardCount: res.emptyCardCount,
        overriddenDeckNames: res.overriddenDeckNames,
      })
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to save note changes.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-note-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          requestClose()
        }
      }}
      style={
        viewport.height !== null
          ? { top: `${viewport.offsetTop}px`, height: `${viewport.height}px` }
          : undefined
      }
      className="fixed inset-x-0 top-0 z-50 flex h-dvh items-stretch justify-center bg-black/45 p-0 sm:items-center sm:p-4"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex h-full max-h-full w-full flex-col overflow-hidden bg-surface text-text sm:h-auto sm:max-h-full sm:max-w-xl sm:rounded-md sm:border sm:border-border"
      >
        {/* Sticky Top Header: Back/Close on left, Title in center, Primary Save on right */}
        <div className="sticky top-0 z-20 flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2 sm:px-4">
          <button
            type="button"
            disabled={saving}
            onClick={requestClose}
            aria-label="Close edit note"
            title="Close (Esc)"
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md text-xl leading-none text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-40 sm:min-h-[38px] sm:min-w-[38px]"
          >
            ×
          </button>

          <div className="min-w-0 flex-1 text-center">
            <div className="flex items-baseline justify-center gap-1.5">
              <h2
                id="edit-note-modal-title"
                className="truncate font-serif text-base font-semibold text-text sm:text-lg"
              >
                Edit Note
              </h2>
              <span className="hidden text-xs text-text-muted sm:inline">
                ノート編集
              </span>
            </div>
            <p className="truncate text-[11px] text-text-muted">
              {noteType.name}
            </p>
          </div>

          <button
            type="submit"
            disabled={saving}
            className="min-h-[40px] shrink-0 rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[36px]"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>

        {/* Scrollable Fields Body — generous pb-32 so bottom-most Tags scrolls cleanly above keyboard */}
        <div
          ref={scrollBodyRef}
          className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pt-4 pb-32 sm:px-5 sm:pt-5"
        >
          {error && (
            <div
              role="alert"
              className="rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
            >
              {error}
            </div>
          )}

          {noteType.fields.map((fieldName) => (
            <FieldEditor
              key={`${note.id}:${fieldName}`}
              userId={userId}
              fieldName={fieldName}
              value={fieldValues[fieldName] ?? ''}
              resetKey={0}
              mediaRevision={mediaRevision}
              onChange={(nextHtml) =>
                setFieldValues((prev) => ({ ...prev, [fieldName]: nextHtml }))
              }
              onNotify={(text, tone) => onNotify(text, tone)}
              onPastedMediaTags={(pasted) => void runAutoIngest([pasted])}
            />
          ))}

          {/* Tags */}
          <div className="scroll-mt-24 scroll-mb-24 space-y-1.5">
            <label
              htmlFor="edit-note-tags"
              className="block text-xs font-medium text-text-muted"
            >
              Tags (space-separated)
            </label>
            <input
              id="edit-note-tags"
              type="text"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder="e.g. jlpt-n3 grammar"
              className="min-h-[44px] w-full scroll-mt-24 scroll-mb-24 rounded-md border border-border bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
            />
          </div>
        </div>
      </form>

      {/* Unsaved Changes Confirmation Dialog (DESIGN.md styled) */}
      {showDiscardConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="discard-note-changes-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowDiscardConfirm(false)
            }
          }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
        >
          <div className="w-full max-w-sm rounded-md border border-border bg-surface p-5 text-text">
            <h3
              id="discard-note-changes-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Discard changes?
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-text-muted">
              You have unsaved edits to this note. If you leave now, your
              changes will be lost.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDiscardConfirm(false)}
                className="min-h-[42px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
              >
                Keep editing
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowDiscardConfirm(false)
                  onClose()
                }}
                className="min-h-[42px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
              >
                Discard
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
