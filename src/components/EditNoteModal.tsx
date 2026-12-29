import { useEffect, useState, type FormEvent } from 'react'
import { updateNoteAndSyncCards } from '../lib/db'
import { DriveReauthError } from '../lib/driveBackup'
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

export function EditNoteModal({
  userId,
  note,
  noteType,
  allDecks,
  onSaved,
  onClose,
  onNotify,
}: EditNoteModalProps) {
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => ({
    ...note.fields,
  }))
  const [tagsText, setTagsText] = useState<string>(() => note.tags.join(' '))
  const [mediaRevision, setMediaRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !saving) {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [saving, onClose])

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
          onClose()
        }
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-md border-x border-t border-border bg-surface text-text pb-[env(safe-area-inset-bottom)] sm:max-w-xl sm:rounded-md sm:border sm:pb-0"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2">
              <h2
                id="edit-note-modal-title"
                className="font-serif text-lg font-semibold text-text"
              >
                Edit Note
              </h2>
              <span className="text-xs text-text-muted">ノート編集</span>
            </div>
            <p className="mt-0.5 truncate text-xs text-text-muted">
              {noteType.name}
            </p>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close edit note"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-xl leading-none text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        {/* Fields */}
        <div className="space-y-4 overflow-y-auto p-4 sm:p-5">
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
          <div className="space-y-1.5">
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
              className="w-full rounded-md border border-border bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50 sm:min-h-[38px]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="min-h-[44px] rounded-md bg-accent px-5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
          >
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </form>
    </div>
  )
}
