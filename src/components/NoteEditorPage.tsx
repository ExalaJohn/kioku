import { useState, type FormEvent } from 'react'
import { createNoteWithCard, updateNoteAndCardDeck } from '../lib/db'
import type { DeckWithCounts, EditingNoteTarget, NoteType } from '../types/kioku'
import { FieldEditor } from './FieldEditor'

interface NoteEditorPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  preferredDeckId: string | null
  editingTarget: EditingNoteTarget | null
  onSaved: () => Promise<void>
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
  preferredDeckId,
  editingTarget,
  onSaved,
  onCancelEdit,
  onGoToDecks,
}: NoteEditorPageProps) {
  const isEditing = editingTarget !== null

  const [selectedNoteTypeId, setSelectedNoteTypeId] = useState<string>(
    () => editingTarget?.noteTypeId ?? noteTypes[0]?.id ?? '',
  )
  const [selectedDeckId, setSelectedDeckId] = useState<string>(
    () => editingTarget?.deckId ?? preferredDeckId ?? decks[0]?.id ?? '',
  )
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(
    () => (editingTarget ? { ...editingTarget.fields } : {}),
  )
  const [resetKey, setResetKey] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedBanner, setSavedBanner] = useState<string | null>(null)

  const effectiveNoteTypeId = noteTypes.some((nt) => nt.id === selectedNoteTypeId)
    ? selectedNoteTypeId
    : (noteTypes[0]?.id ?? '')

  const effectiveDeckId = decks.some((d) => d.id === selectedDeckId)
    ? selectedDeckId
    : (decks[0]?.id ?? '')

  const selectedNoteType =
    noteTypes.find((nt) => nt.id === effectiveNoteTypeId) ?? null

  function handleFieldChange(fieldName: string, nextHtml: string) {
    setFieldValues((prev) => ({
      ...prev,
      [fieldName]: nextHtml,
    }))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setSavedBanner(null)

    if (!selectedNoteType) {
      setError('Please select a Note Type.')
      return
    }

    if (!effectiveDeckId) {
      setError('Please create and select a Deck first.')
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
      setError('Enter content in at least one field before saving.')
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
        onCancelEdit()
      } else {
        await createNoteWithCard({
          userId,
          noteTypeId: selectedNoteType.id,
          deckId: effectiveDeckId,
          fields: fieldsPayload,
        })
        setFieldValues({})
        setResetKey((prev) => prev + 1)
        setSavedBanner('Note saved and card scheduled with FSRS.')
        await onSaved()
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save note.')
    } finally {
      setSaving(false)
    }
  }

  if (decks.length === 0) {
    return (
      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-900">Add Note</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Create a deck first so your new card has a place to live.
          </p>
        </div>

        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
          <p className="text-sm font-medium text-slate-700">No decks available yet</p>
          <p className="mt-1 text-xs text-slate-500">
            Head to Decks to create your first deck, then come back to add notes.
          </p>
          <button
            type="button"
            onClick={onGoToDecks}
            className="mt-4 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-700"
          >
            Go to Decks
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-900">
            {isEditing ? 'Edit Note' : 'Add Note'}
          </h2>
          <p className="mt-0.5 text-sm text-slate-500">
            {isEditing
              ? 'Update note fields or move this card to another deck.'
              : 'Use <> on any field to toggle Visual and Raw HTML editing.'}
          </p>
        </div>

        {isEditing && (
          <button
            type="button"
            onClick={onCancelEdit}
            className="shrink-0 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Cancel
          </button>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        {/* Top selectors: Note Type + Deck */}
        <div className="grid grid-cols-1 gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs sm:grid-cols-2">
          <div>
            <label
              htmlFor="note-type-select"
              className="mb-1.5 block text-xs font-semibold tracking-wide text-slate-600 uppercase"
            >
              Note Type
            </label>
            <select
              id="note-type-select"
              value={effectiveNoteTypeId}
              onChange={(e) => {
                setSelectedNoteTypeId(e.target.value)
                setSavedBanner(null)
              }}
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
            >
              {noteTypes.map((nt) => (
                <option key={nt.id} value={nt.id}>
                  {nt.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="deck-select"
              className="mb-1.5 block text-xs font-semibold tracking-wide text-slate-600 uppercase"
            >
              Deck
            </label>
            <select
              id="deck-select"
              value={effectiveDeckId}
              onChange={(e) => {
                setSelectedDeckId(e.target.value)
                setSavedBanner(null)
              }}
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
            >
              {decks.map((deck) => (
                <option key={deck.id} value={deck.id}>
                  {deck.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Dynamic field editors */}
        {selectedNoteType && (
          <div className="space-y-3">
            {selectedNoteType.fields.map((fieldName) => (
              <FieldEditor
                key={`${selectedNoteType.id}:${fieldName}`}
                fieldName={fieldName}
                value={fieldValues[fieldName] ?? ''}
                resetKey={resetKey}
                onChange={(nextHtml) => handleFieldChange(fieldName, nextHtml)}
              />
            ))}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {error}
          </div>
        )}

        {savedBanner && (
          <div
            role="status"
            className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
          >
            {savedBanner}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          {isEditing && (
            <button
              type="button"
              onClick={onCancelEdit}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
            >
              Cancel
            </button>
          )}
          <button
            type="submit"
            disabled={saving || !selectedNoteType}
            className="w-full rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
          >
            {saving
              ? 'Saving…'
              : isEditing
                ? 'Save Changes'
                : 'Add Note'}
          </button>
        </div>
      </form>
    </section>
  )
}
