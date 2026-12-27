import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createDeck } from '../lib/db'
import { deleteDeck } from '../lib/deleteService'
import { formatFriendlyError } from '../lib/errors'
import type { DeckWithCounts, NoteType } from '../types/kioku'
import { ExportModal } from './ExportModal'
import { ImportModal } from './ImportModal'
import { QueueCounters } from './QueueCounters'

interface DecksPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  loading: boolean
  driveReauthNeeded?: boolean
  onRefreshDecks: () => Promise<void>
  onStudyDeck: (deckId: string) => void
  onBrowseDeck: (deckId: string) => void
  onOpenBackups: () => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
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
  driveReauthNeeded = false,
  onRefreshDecks,
  onStudyDeck,
  onBrowseDeck,
  onOpenBackups,
  onNotify,
}: DecksPageProps) {
  const [showNewDeckForm, setShowNewDeckForm] = useState(false)
  const [showImportModal, setShowImportModal] = useState(false)
  const [showExportModal, setShowExportModal] = useState(false)
  const [newDeckName, setNewDeckName] = useState('')
  const [creating, setCreating] = useState(false)
  const [deletingDeckId, setDeletingDeckId] = useState<string | null>(null)
  const [confirmDeleteDeckId, setConfirmDeleteDeckId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const newDeckInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (showNewDeckForm) {
      newDeckInputRef.current?.focus()
    }
  }, [showNewDeckForm])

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
      setConfirmDeleteDeckId(null)
      await onRefreshDecks()
      onNotify(`Deleted "${deck.name}"`, 'info')
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete deck.'))
    } finally {
      setDeletingDeckId(null)
    }
  }

  function handleStudyClick(deck: DeckWithCounts) {
    setConfirmDeleteDeckId(null)
    onStudyDeck(deck.id)
  }

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-baseline gap-2.5">
            <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
              Decks
            </h1>
            <span className="text-xs tracking-wider text-text-muted">デッキ</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => setShowImportModal(true)}
            className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
          >
            Import
          </button>

          <button
            type="button"
            onClick={() => setShowExportModal(true)}
            className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
          >
            Export
          </button>

          <button
            type="button"
            onClick={onOpenBackups}
            title={
              driveReauthNeeded
                ? 'Google Drive needs reconnection'
                : 'Backups'
            }
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
          >
            <span>Backups</span>
            {driveReauthNeeded && (
              <span
                aria-label="Google Drive reconnection needed"
                className="h-2 w-2 rounded-full bg-stamp"
              />
            )}
          </button>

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
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <button
                    type="button"
                    onClick={() => handleStudyClick(deck)}
                    className="group min-w-0 flex-1 text-left focus:outline-none sm:py-0.5"
                  >
                    <div className="line-clamp-2 break-words text-base font-medium leading-snug text-text group-hover:text-accent sm:line-clamp-1">
                      {deck.name}
                    </div>
                    <div className="mt-0.5 text-xs text-text-muted">
                      {deck.totalCount} {deck.totalCount === 1 ? 'card' : 'cards'}
                    </div>
                  </button>

                  <div className="flex items-center justify-between gap-2 sm:shrink-0 sm:justify-end">
                    <QueueCounters counts={deck.queueCounts} />

                    <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
                      <button
                        type="button"
                        onClick={() => handleStudyClick(deck)}
                        className={`min-h-[44px] rounded-md px-3.5 text-sm font-medium transition-opacity sm:min-h-[36px] ${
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
                          onBrowseDeck(deck.id)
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
                        className="inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-subtle hover:text-stamp sm:min-h-[36px] sm:min-w-[36px]"
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  </div>
                </div>

                {isConfirming && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-stamp/35 bg-stamp/5 px-3 py-2.5 text-xs">
                    <span className="text-text">
                      Delete <strong className="font-semibold">{deck.name}</strong> and its{' '}
                      {deck.totalCount} {deck.totalCount === 1 ? 'card' : 'cards'}?{' '}
                      <span className="text-text-muted">
                        Orphaned notes will be removed; review history &amp; note types stay untouched.
                      </span>
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={deletingDeckId === deck.id}
                        onClick={() => setConfirmDeleteDeckId(null)}
                        className="min-h-[36px] rounded-md border border-border bg-surface px-3 font-medium text-text-muted hover:text-text"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={deletingDeckId === deck.id}
                        onClick={() => void handleDeleteDeck(deck)}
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

      {showImportModal && (
        <ImportModal
          userId={userId}
          decks={decks}
          noteTypes={noteTypes}
          onClose={() => setShowImportModal(false)}
          onImported={onRefreshDecks}
          onNotify={onNotify}
        />
      )}

      {showExportModal && (
        <ExportModal
          userId={userId}
          decks={decks}
          noteTypes={noteTypes}
          onClose={() => setShowExportModal(false)}
          onNotify={onNotify}
        />
      )}
    </section>
  )
}
