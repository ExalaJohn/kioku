import DOMPurify from 'dompurify'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  createDeck,
  deleteCardAndOrphanNote,
  deleteDeck,
  fetchDeckCardsWithNotes,
} from '../lib/db'
import { formatFriendlyError } from '../lib/errors'
import type {
  CardWithNote,
  DeckWithCounts,
  EditingNoteTarget,
  NoteType,
} from '../types/kioku'
import { QueueCounters } from './QueueCounters'

interface DecksPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  loading: boolean
  onRefreshDecks: () => Promise<void>
  onStudyDeck: (deckId: string) => void
  onAddNoteInDeck: (deckId: string) => void
  onEditNote: (target: EditingNoteTarget) => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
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
    return { text: 'Due', isDue: true }
  }
  return {
    text: dueDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    isDue: false,
  }
}

function TrashIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M19 6l-1 14H6L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </svg>
  )
}

export function DecksPage({
  userId,
  decks,
  noteTypes,
  loading,
  onRefreshDecks,
  onStudyDeck,
  onAddNoteInDeck,
  onEditNote,
  onNotify,
}: DecksPageProps) {
  const [showNewDeckForm, setShowNewDeckForm] = useState(false)
  const [newDeckName, setNewDeckName] = useState('')
  const [creating, setCreating] = useState(false)
  const [deletingDeckId, setDeletingDeckId] = useState<string | null>(null)
  const [confirmDeleteDeckId, setConfirmDeleteDeckId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const newDeckInputRef = useRef<HTMLInputElement>(null)

  const [selectedDeckId, setSelectedDeckId] = useState<string | null>(null)
  const [loadedDeck, setLoadedDeck] = useState<{
    deckId: string
    cards: CardWithNote[]
    loadedAtMs: number
    error: string | null
  } | null>(null)
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState<string | null>(null)
  const [deletingCardId, setDeletingCardId] = useState<string | null>(null)

  const selectedDeck = decks.find((deck) => deck.id === selectedDeckId) ?? null
  const loadingCards =
    selectedDeckId !== null && loadedDeck?.deckId !== selectedDeckId
  const deckCards =
    selectedDeckId !== null && loadedDeck?.deckId === selectedDeckId
      ? loadedDeck.cards
      : []
  const cardsLoadedAtMs =
    selectedDeckId !== null && loadedDeck?.deckId === selectedDeckId
      ? loadedDeck.loadedAtMs
      : 0
  const cardsError =
    selectedDeckId !== null && loadedDeck?.deckId === selectedDeckId
      ? loadedDeck.error
      : null

  useEffect(() => {
    if (showNewDeckForm) {
      newDeckInputRef.current?.focus()
    }
  }, [showNewDeckForm])

  useEffect(() => {
    if (!selectedDeckId) {
      return
    }

    let cancelled = false

    fetchDeckCardsWithNotes(userId, selectedDeckId, noteTypes)
      .then((cards) => {
        if (!cancelled) {
          setLoadedDeck({
            deckId: selectedDeckId,
            cards,
            loadedAtMs: Date.now(),
            error: null,
          })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadedDeck({
            deckId: selectedDeckId,
            cards: [],
            loadedAtMs: Date.now(),
            error: formatFriendlyError(err, 'Unable to load cards for this deck.'),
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
      setError('Enter a name for the new deck.')
      return
    }

    setCreating(true)
    try {
      await createDeck(userId, trimmed)
      setNewDeckName('')
      setShowNewDeckForm(false)
      await onRefreshDecks()
      onNotify(`Deck "${trimmed}" created`)
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to create deck.'))
    } finally {
      setCreating(false)
    }
  }

  async function handleDeleteDeck(deck: DeckWithCounts) {
    setError(null)
    setDeletingDeckId(deck.id)
    try {
      await deleteDeck(userId, deck.id)
      if (selectedDeckId === deck.id) {
        setSelectedDeckId(null)
      }
      setConfirmDeleteDeckId(null)
      await onRefreshDecks()
      onNotify(`Deleted "${deck.name}"`, 'info')
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete deck.'))
    } finally {
      setDeletingDeckId(null)
    }
  }

  async function handleDeleteCard(card: CardWithNote) {
    setError(null)
    setDeletingCardId(card.id)
    try {
      await deleteCardAndOrphanNote(userId, card.id, card.note_id)
      setConfirmDeleteCardId(null)
      setLoadedDeck((prev) =>
        prev && prev.deckId === selectedDeckId
          ? { ...prev, cards: prev.cards.filter((item) => item.id !== card.id) }
          : prev,
      )
      await onRefreshDecks()
      onNotify('Card deleted', 'info')
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete card.'))
    } finally {
      setDeletingCardId(null)
    }
  }

  function handleStudyClick(deck: DeckWithCounts) {
    setConfirmDeleteDeckId(null)
    onStudyDeck(deck.id)
  }

  // Selected Deck Card Browser View
  if (selectedDeck) {
    return (
      <section className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                setSelectedDeckId(null)
                setConfirmDeleteCardId(null)
                setError(null)
              }}
              className="inline-flex min-h-[44px] items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px]"
            >
              ← Decks
            </button>
            <div>
              <h1 className="font-serif text-xl font-semibold tracking-tight text-text">
                {selectedDeck.name}
              </h1>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <QueueCounters counts={selectedDeck.queueCounts} compact />
                <span className="text-xs text-text-muted">
                  {selectedDeck.totalCount}{' '}
                  {selectedDeck.totalCount === 1 ? 'card' : 'cards'} total
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onAddNoteInDeck(selectedDeck.id)}
            className="min-h-[44px] rounded-md bg-accent px-3.5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
          >
            + Add Note
          </button>
        </div>

        {(error || cardsError) && (
          <div
            role="alert"
            className="rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
          >
            {error ?? cardsError}
          </div>
        )}

        {loadingCards ? (
          <div className="rounded-md border border-border bg-surface p-8 text-center text-sm text-text-muted">
            Loading cards…
          </div>
        ) : deckCards.length === 0 ? (
          <div className="rounded-md border border-border bg-surface p-8 text-center">
            <p className="font-serif text-base font-medium text-text">
              This deck is empty
            </p>
            <p className="mt-1.5 text-sm text-text-muted">
              Add your first note to schedule a card with FSRS.
            </p>
            <button
              type="button"
              onClick={() => onAddNoteInDeck(selectedDeck.id)}
              className="mt-4 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
            >
              + Add Note
            </button>
          </div>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-surface">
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
              const isConfirmingCard = confirmDeleteCardId === card.id

              return (
                <li key={card.id} className="px-4 py-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="rounded-xs border border-border bg-surface-subtle px-1.5 py-0.5 font-medium text-text-muted">
                          {card.noteTypeName}
                        </span>
                        {card.suspended ? (
                          <span className="font-medium text-stamp">Suspended</span>
                        ) : card.buried_until &&
                          new Date(card.buried_until).getTime() > cardsLoadedAtMs ? (
                          <span className="font-medium text-rating-hard">Buried</span>
                        ) : (
                          <span
                            className={
                              due.isDue
                                ? 'font-medium text-accent'
                                : 'text-text-muted'
                            }
                          >
                            {due.text}
                          </span>
                        )}
                      </div>

                      <p className="truncate text-sm font-medium text-text">
                        {primaryPreview || (
                          <span className="font-normal italic text-text-muted">
                            (Empty {primaryFieldName ?? 'field'})
                          </span>
                        )}
                      </p>
                      {secondaryFieldName && (
                        <p className="mt-0.5 truncate text-xs text-text-muted">
                          {secondaryPreview || '(Empty)'}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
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
                        className="min-h-[44px] rounded-md border border-border bg-surface px-3 text-xs font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[34px]"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        aria-label="Delete card"
                        onClick={() =>
                          setConfirmDeleteCardId(isConfirmingCard ? null : card.id)
                        }
                        className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-subtle hover:text-stamp sm:min-h-[34px] sm:min-w-[34px]"
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  </div>

                  {isConfirmingCard && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-stamp/35 bg-stamp/5 px-3 py-2 text-xs">
                      <span className="text-text">Delete this card permanently?</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteCardId(null)}
                          className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 font-medium text-text-muted hover:text-text"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={deletingCardId === card.id}
                          onClick={() => handleDeleteCard(card)}
                          className="min-h-[36px] rounded-md bg-stamp px-2.5 font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
                        >
                          {deletingCardId === card.id ? 'Deleting…' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    )
  }

  // Main Decks Ledger View (Home — Study First)
  return (
    <section className="space-y-5">
      <div className="flex items-end justify-between gap-3">
        <div>
          <div className="flex items-baseline gap-2.5">
            <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
              Decks
            </h1>
            <span className="text-xs tracking-wider text-text-muted">デッキ</span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            setError(null)
            setShowNewDeckForm((prev) => !prev)
          }}
          aria-expanded={showNewDeckForm}
          className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
        >
          {showNewDeckForm ? 'Close' : '+ New Deck'}
        </button>
      </div>

      {showNewDeckForm && (
        <form
          onSubmit={handleCreateDeck}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setShowNewDeckForm(false)
              setError(null)
            }
          }}
          className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3 sm:flex-row sm:items-center"
        >
          <input
            ref={newDeckInputRef}
            type="text"
            value={newDeckName}
            onChange={(e) => setNewDeckName(e.target.value)}
            placeholder="Deck name (e.g. Japanese Core 2k)"
            aria-label="New deck name"
            className="min-h-[44px] min-w-0 flex-1 rounded-md border border-border bg-bg px-3 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setShowNewDeckForm(false)
                setNewDeckName('')
                setError(null)
              }}
              className="min-h-[44px] rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating}
              className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
            >
              {creating ? 'Creating…' : 'Create'}
            </button>
          </div>
        </form>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-md border border-border bg-surface p-10 text-center text-sm text-text-muted">
          Loading decks…
        </div>
      ) : decks.length === 0 ? (
        <div className="rounded-md border border-border bg-surface px-6 py-10 text-center">
          <p className="font-serif text-base font-medium text-text">No decks yet</p>
          <p className="mx-auto mt-1.5 max-w-xs text-sm text-text-muted">
            Create your first deck to organize cards and begin daily spaced repetition.
          </p>
          <button
            type="button"
            onClick={() => setShowNewDeckForm(true)}
            className="mt-5 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
          >
            + New Deck
          </button>
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-surface">
          {decks.map((deck) => {
            const isConfirming = confirmDeleteDeckId === deck.id
            return (
              <li key={deck.id} className="px-4 py-3.5">
                <div className="flex items-center justify-between gap-2.5 sm:gap-3">
                  <button
                    type="button"
                    onClick={() => handleStudyClick(deck)}
                    className="group min-w-0 flex-1 py-1 text-left focus:outline-none"
                  >
                    <div className="truncate text-base font-medium text-text group-hover:text-accent">
                      {deck.name}
                    </div>
                    <div className="mt-0.5 text-xs text-text-muted">
                      {deck.totalCount} {deck.totalCount === 1 ? 'card' : 'cards'}
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
                    <QueueCounters counts={deck.queueCounts} />

                    <button
                      type="button"
                      onClick={() => handleStudyClick(deck)}
                      className={`min-h-[44px] rounded-md px-3 text-sm font-medium transition-opacity sm:min-h-[36px] sm:px-3.5 ${
                        deck.queueCounts.totalActionable > 0
                          ? 'bg-accent text-[#FCFBF8] hover:opacity-90'
                          : 'border border-border bg-surface-subtle text-text-muted hover:text-text'
                      }`}
                    >
                      Study
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDeleteDeckId(null)
                        setSelectedDeckId(deck.id)
                      }}
                      title={`Browse cards in ${deck.name}`}
                      className="min-h-[44px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px]"
                    >
                      Cards
                    </button>

                    <button
                      type="button"
                      aria-label={`Delete deck ${deck.name}`}
                      title={`Delete ${deck.name}`}
                      onClick={() =>
                        setConfirmDeleteDeckId(isConfirming ? null : deck.id)
                      }
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-subtle hover:text-stamp sm:min-h-[36px] sm:min-w-[36px]"
                    >
                      <TrashIcon />
                    </button>
                  </div>
                </div>

                {isConfirming && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-stamp/35 bg-stamp/5 px-3 py-2.5 text-xs">
                    <span className="text-text">
                      Delete <strong className="font-semibold">{deck.name}</strong> and its{' '}
                      {deck.totalCount} {deck.totalCount === 1 ? 'card' : 'cards'}?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteDeckId(null)}
                        className="min-h-[36px] rounded-md border border-border bg-surface px-3 font-medium text-text-muted hover:text-text"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={deletingDeckId === deck.id}
                        onClick={() => handleDeleteDeck(deck)}
                        className="min-h-[36px] rounded-md bg-stamp px-3 font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {deletingDeckId === deck.id ? 'Deleting…' : 'Delete Deck'}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
