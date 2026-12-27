import { useState, type FormEvent } from 'react'
import { createNoteWithCard, updateNoteAndCardDeck } from '../lib/db'
import { formatFriendlyError } from '../lib/errors'
import type { DeckWithCounts, EditingNoteTarget, NoteType } from '../types/kioku'
import { FieldEditor } from './FieldEditor'

interface NoteEditorPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  lastNoteTypeId: string | null
  lastDeckId: string | null
  editingTarget: EditingNoteTarget | null
  onRememberSelection: (noteTypeId: string, deckId: string) => void
  onSaved: () => Promise<void>
  onNotify: (text: string, tone?: 'success' | 'info') => void
  onCancelEdit: () => void
  onGoToDecks: () => void
}

function hasVisibleContent(html: string): boolean {
  const stripped = html
    .replace(/<br\s*\/?>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .trim()
  return stripped.length > 0
}

export function NoteEditorPage({
  userId,
  decks,
  noteTypes,
  lastNoteTypeId,
  lastDeckId,
  editingTarget,
  onRememberSelection,
  onSaved,
  onNotify,
  onCancelEdit,
  onGoToDecks,
}: NoteEditorPageProps) {
  const isEditing = editingTarget !== null

  const [selectedNoteTypeId, setSelectedNoteTypeId] = useState<string>(
    () => editingTarget?.noteTypeId ?? lastNoteTypeId ?? noteTypes[0]?.id ?? '',
  )
  const [selectedDeckId, setSelectedDeckId] = useState<string>(
    () => editingTarget?.deckId ?? lastDeckId ?? decks[0]?.id ?? '',
  )
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(
    () => (editingTarget ? { ...editingTarget.fields } : {}),
  )
  const [resetKey, setResetKey] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const effectiveNoteTypeId = noteTypes.some((nt) => nt.id === selectedNoteTypeId)
    ? selectedNoteTypeId
    : (noteTypes[0]?.id ?? '')

  const effectiveDeckId = decks.some((d) => d.id === selectedDeckId)
    ? selectedDeckId
    : (decks[0]?.id ?? '')

  const selectedNoteType =
    noteTypes.find((nt) => nt.id === effectiveNoteTypeId) ?? null

  function handleNoteTypeChange(nextNoteTypeId: string) {
    setSelectedNoteTypeId(nextNoteTypeId)
    if (!isEditing) {
      onRememberSelection(nextNoteTypeId, effectiveDeckId)
    }
  }

  function handleDeckChange(nextDeckId: string) {
    setSelectedDeckId(nextDeckId)
    if (!isEditing) {
      onRememberSelection(effectiveNoteTypeId, nextDeckId)
    }
  }

  function handleFieldChange(fieldName: string, nextHtml: string) {
    setFieldValues((prev) => ({
      ...prev,
      [fieldName]: nextHtml,
    }))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)

    if (!selectedNoteType) {
      setError('Select a Note Type first.')
      return
    }

    if (!effectiveDeckId) {
      setError('Create and select a Deck before saving a note.')
      return
    }

    const fieldsPayload: Record<string, string> = {}
    let anyContent = false
    for (const fieldName of selectedNoteType.fields) {
      const value = fieldValues[fieldName] ?? ''
      fieldsPayload[fieldName] = value
      if (hasVisibleContent(value)) {
        anyContent = true
      }
    }

    if (!anyContent) {
      setError('Fill in at least one field before saving.')
      return
    }

    setSaving(true)
    try {
      if (editingTarget) {
        await updateNoteAndCardDeck({
          userId,
          noteId: editingTarget.noteId,
          cardId: editingTarget.cardId,
          noteTypeId: selectedNoteType.id,
          deckId: effectiveDeckId,
          fields: fieldsPayload,
        })
        await onSaved()
        onNotify('Note updated')
        onCancelEdit()
      } else {
        await createNoteWithCard({
          userId,
          noteTypeId: selectedNoteType.id,
          deckId: effectiveDeckId,
          fields: fieldsPayload,
        })
        onRememberSelection(selectedNoteType.id, effectiveDeckId)
        setFieldValues({})
        setResetKey((prev) => prev + 1)
        onNotify('Note saved')
        await onSaved()
      }
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to save note. Please try again.'))
    } finally {
      setSaving(false)
    }
  }

  if (decks.length === 0) {
    return (
      <section className="space-y-5">
        <div className="flex items-baseline gap-2.5">
          <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
            Add Note
          </h1>
          <span className="text-xs tracking-wider text-text-muted">ノート追加</span>
        </div>

        <div className="rounded-md border border-border bg-surface px-6 py-10 text-center">
          <p className="font-serif text-base font-medium text-text">
            Create a deck first
          </p>
          <p className="mx-auto mt-1.5 max-w-xs text-sm text-text-muted">
            Every note generates a card inside a deck. Create a deck to start adding notes.
          </p>
          <button
            type="button"
            onClick={onGoToDecks}
            className="mt-5 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
          >
            Go to Decks
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="space-y-5">
      <div className="flex items-end justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
            {isEditing ? 'Edit Note' : 'Add Note'}
          </h1>
          <span className="text-xs tracking-wider text-text-muted">
            {isEditing ? 'ノート編集' : 'ノート追加'}
          </span>
        </div>

        {isEditing && (
          <button
            type="button"
            onClick={onCancelEdit}
            className="min-h-[44px] rounded-md border border-border bg-surface px-3 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px]"
          >
            Cancel
          </button>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        {/* Side-by-side Note Type + Deck bar */}
        <div className="grid grid-cols-2 gap-3 rounded-md border border-border bg-surface p-3.5">
          <div className="min-w-0">
            <label
              htmlFor="note-type-select"
              className="mb-1.5 block text-[11px] font-medium tracking-wide text-text-muted uppercase"
            >
              Note Type
            </label>
            <select
              id="note-type-select"
              value={effectiveNoteTypeId}
              onChange={(e) => handleNoteTypeChange(e.target.value)}
              className="min-h-[44px] w-full truncate rounded-md border border-border bg-bg px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px] sm:px-3"
            >
              {noteTypes.map((nt) => (
                <option key={nt.id} value={nt.id}>
                  {nt.name}
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="deck-select"
              className="mb-1.5 block text-[11px] font-medium tracking-wide text-text-muted uppercase"
            >
              Deck
            </label>
            <select
              id="deck-select"
              value={effectiveDeckId}
              onChange={(e) => handleDeckChange(e.target.value)}
              className="min-h-[44px] w-full truncate rounded-md border border-border bg-bg px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px] sm:px-3"
            >
              {decks.map((deck) => (
                <option key={deck.id} value={deck.id}>
                  {deck.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Stacked field editors */}
        {selectedNoteType && (
          <div className="space-y-3">
            {selectedNoteType.fields.map((fieldName) => (
              <FieldEditor
                key={`${selectedNoteType.id}:${fieldName}`}
                userId={userId}
                fieldName={fieldName}
                value={fieldValues[fieldName] ?? ''}
                resetKey={resetKey}
                onChange={(nextHtml) => handleFieldChange(fieldName, nextHtml)}
                onNotify={onNotify}
              />
            ))}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
          >
            {error}
          </div>
        )}

        {/* Anchored Save bar */}
        <div className="flex items-center justify-end gap-2 border-t border-border pt-4">
          {isEditing && (
            <button
              type="button"
              onClick={onCancelEdit}
              className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[40px]"
            >
              Cancel
            </button>
          )}
          <button
            type="submit"
            disabled={saving || !selectedNoteType}
            className="min-h-[44px] w-full rounded-md bg-accent px-6 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[40px] sm:w-auto"
          >
            {saving
              ? 'Saving…'
              : isEditing
                ? 'Save Changes'
                : 'Save Note'}
          </button>
        </div>
      </form>
    </section>
  )
}
