import DOMPurify from 'dompurify'
import { useEffect, useState, type FormEvent } from 'react'
import {
  createDeck,
  deleteCardAndOrphanNote,
  deleteDeck,
  fetchDeckCardsWithNotes,
} from '../lib/db'
import type {
  CardWithNote,
  DeckWithCounts,
  EditingNoteTarget,
  NoteType,
} from '../types/kioku'

interface DecksPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  loading: boolean
  onRefreshDecks: () => Promise<void>
  onAddNoteInDeck: (deckId: string) => void
  onEditNote: (target: EditingNoteTarget) => void
}

function stripHtmlToPlainText(html: string): string {
  const cleaned = DOMPurify.sanitize(html, { ALLOWED_TAGS: [] })
  const doc = new DOMParser().parseFromString(cleaned, 'text/html')
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function formatDueLabel(dueIso: string): { text: string; isDue: boolean } {
  const dueDate = new Date(dueIso)
  if (Number.isNaN(dueDate.getTime())) {
    return { text: 'Scheduled', isDue: false }
  }
  if (dueDate.getTime() <= Date.now()) {
    return { text: 'Due now', isDue: true }
  }
  return {
    text: `Due ${dueDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`,
    isDue: false,
  }
}

export function DecksPage({
  userId,
  decks,
  noteTypes,
  loading,
  onRefreshDecks,
  onAddNoteInDeck,
  onEditNote,
}: DecksPageProps) {
  const [newDeckName, setNewDeckName] = useState('')
  const [creating, setCreating] = useState(false)
  const [deletingDeckId, setDeletingDeckId] = useState<string | null>(null)
  const [confirmDeleteDeckId, setConfirmDeleteDeckId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [selectedDeckId, setSelectedDeckId] = useState<string | null>(null)
  const [loadedDeck, setLoadedDeck] = useState<{
    deckId: string
    cards: CardWithNote[]
    error: string | null
  } | null>(null)
  const [deletingCardId, setDeletingCardId] = useState<string | null>(null)

  const selectedDeck = decks.find((deck) => deck.id === selectedDeckId) ?? null
  const loadingCards =
    selectedDeckId !== null && loadedDeck?.deckId !== selectedDeckId
  const deckCards =
    selectedDeckId !== null && loadedDeck?.deckId === selectedDeckId
      ? loadedDeck.cards
      : []
  const cardsError =
    selectedDeckId !== null && loadedDeck?.deckId === selectedDeckId
      ? loadedDeck.error
      : null

  useEffect(() => {
    if (!selectedDeckId) {
      return
    }

    let cancelled = false

    fetchDeckCardsWithNotes(userId, selectedDeckId, noteTypes)
      .then((cards) => {
        if (!cancelled) {
          setLoadedDeck({ deckId: selectedDeckId, cards, error: null })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadedDeck({
            deckId: selectedDeckId,
            cards: [],
            error: err instanceof Error ? err.message : 'Failed to load deck cards.',
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId, selectedDeckId, noteTypes])

  async function handleCreateDeck(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)

    const trimmed = newDeckName.trim()
    if (!trimmed) {
      setError('Enter a deck name first.')
      return
    }

    setCreating(true)
    try {
      await createDeck(userId, trimmed)
      setNewDeckName('')
      await onRefreshDecks()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create deck.')
    } finally {
      setCreating(false)
    }
  }

  async function handleDeleteDeck(deckId: string) {
    setError(null)
    setDeletingDeckId(deckId)
    try {
      await deleteDeck(userId, deckId)
      if (selectedDeckId === deckId) {
        setSelectedDeckId(null)
      }
      setConfirmDeleteDeckId(null)
      await onRefreshDecks()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to delete deck.')
    } finally {
      setDeletingDeckId(null)
    }
  }

  async function handleDeleteCard(card: CardWithNote) {
    setError(null)
    setDeletingCardId(card.id)
    try {
      await deleteCardAndOrphanNote(userId, card.id, card.note_id)
      setLoadedDeck((prev) =>
        prev && prev.deckId === selectedDeckId
          ? { ...prev, cards: prev.cards.filter((item) => item.id !== card.id) }
          : prev,
      )
      await onRefreshDecks()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to delete card.')
    } finally {
      setDeletingCardId(null)
    }
  }

  if (selectedDeck) {
    return (
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setSelectedDeckId(null)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
            >
              ← Decks
            </button>
            <div>
              <h2 className="text-lg font-bold text-slate-900">{selectedDeck.name}</h2>
              <p className="text-xs text-slate-500">
                {selectedDeck.dueCount} due · {selectedDeck.totalCount}{' '}
                {selectedDeck.totalCount === 1 ? 'card' : 'cards'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onAddNoteInDeck(selectedDeck.id)}
            className="rounded-xl bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700"
          >
            + Add Note
          </button>
        </div>

        {(error || cardsError) && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {error ?? cardsError}
          </div>
        )}

        {loadingCards ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
            Loading cards…
          </div>
        ) : deckCards.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
            <p className="text-sm font-medium text-slate-700">No cards in this deck yet</p>
            <p className="mt-1 text-xs text-slate-500">
              Add your first note to generate a card scheduled with FSRS.
            </p>
            <button
              type="button"
              onClick={() => onAddNoteInDeck(selectedDeck.id)}
              className="mt-4 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-700"
            >
              Add Note
            </button>
          </div>
        ) : (
          <ul className="space-y-2.5">
            {deckCards.map((card) => {
              const primaryFieldName = card.noteTypeFields[0]
              const secondaryFieldName = card.noteTypeFields[1]
              const primaryPreview = primaryFieldName
                ? stripHtmlToPlainText(card.note.fields[primaryFieldName] ?? '')
                : ''
              const secondaryPreview = secondaryFieldName
                ? stripHtmlToPlainText(card.note.fields[secondaryFieldName] ?? '')
                : ''
              const due = formatDueLabel(card.due)

              return (
                <li
                  key={card.id}
                  className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="mb-1.5 flex flex-wrap items-center gap-2">
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                          {card.noteTypeName}
                        </span>
                        <span
                          className={`rounded-md px-2 py-0.5 text-xs font-medium ${
                            due.isDue
                              ? 'bg-indigo-50 text-indigo-700'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {due.text}
                        </span>
                      </div>

                      <p className="truncate text-sm font-semibold text-slate-900">
                        {primaryPreview || (
                          <span className="font-normal italic text-slate-400">
                            (Empty {primaryFieldName ?? 'field'})
                          </span>
                        )}
                      </p>
                      {secondaryFieldName && (
                        <p className="mt-0.5 truncate text-xs text-slate-500">
                          {secondaryPreview || '(Empty)'}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          onEditNote({
                            cardId: card.id,
                            noteId: card.note.id,
                            noteTypeId: card.note.note_type_id,
                            deckId: card.deck_id,
                            fields: card.note.fields,
                          })
                        }
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={deletingCardId === card.id}
                        onClick={() => handleDeleteCard(card)}
                        className="rounded-lg border border-red-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-600 transition hover:bg-red-50 disabled:opacity-50"
                      >
                        {deletingCardId === card.id ? '…' : 'Delete'}
                      </button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    )
  }

  return (
    <section className="space-y-5">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-slate-900">Decks</h2>
        <p className="mt-0.5 text-sm text-slate-500">
          Organize your flashcards and track due reviews.
        </p>
      </div>

      <form
        onSubmit={handleCreateDeck}
        className="flex gap-2 rounded-2xl border border-slate-200 bg-white p-3 shadow-2xs"
      >
        <input
          type="text"
          value={newDeckName}
          onChange={(e) => setNewDeckName(e.target.value)}
          placeholder="New deck name (e.g. Japanese Core)"
          aria-label="New deck name"
          className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
        />
        <button
          type="submit"
          disabled={creating}
          className="shrink-0 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {creating ? 'Adding…' : 'Create'}
        </button>
      </form>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading decks…
        </div>
      ) : decks.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
          <p className="text-sm font-medium text-slate-700">No decks yet</p>
          <p className="mt-1 text-xs text-slate-500">
            Create your first deck above to start adding notes.
          </p>
        </div>
      ) : (
        <ul className="space-y-3">
          {decks.map((deck) => {
            const isConfirming = confirmDeleteDeckId === deck.id
            return (
              <li
                key={deck.id}
                className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs transition hover:border-slate-300"
              >
                <div className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setSelectedDeckId(deck.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <h3 className="truncate text-base font-semibold text-slate-900">
                      {deck.name}
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {deck.totalCount} {deck.totalCount === 1 ? 'card' : 'cards'} total
                    </p>
                  </button>

                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ${
                        deck.dueCount > 0
                          ? 'bg-indigo-100 text-indigo-700'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {deck.dueCount} due
                    </span>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedDeckId(deck.id)}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
                    >
                      Browse Cards
                    </button>
                    <button
                      type="button"
                      onClick={() => onAddNoteInDeck(deck.id)}
                      className="rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
                    >
                      + Add Note
                    </button>
                  </div>

                  {isConfirming ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={deletingDeckId === deck.id}
                        onClick={() => handleDeleteDeck(deck.id)}
                        className="rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-red-700 disabled:opacity-50"
                      >
                        {deletingDeckId === deck.id ? 'Deleting…' : 'Confirm Delete'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteDeckId(null)}
                        className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteDeckId(deck.id)}
                      className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 transition hover:bg-red-50 hover:text-red-600"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
