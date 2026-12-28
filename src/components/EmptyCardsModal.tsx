import { useEffect, useState } from 'react'
import { useUndo } from '../contexts/UndoContext'
import {
  deleteEmptyCards,
  scanEmptyCards,
  type EmptyCardEntry,
} from '../lib/db'
import { formatFriendlyError } from '../lib/errors'
import type { DeckWithCounts, NoteType } from '../types/kioku'

interface EmptyCardsModalProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  onClose: () => void
  onChanged: () => Promise<void>
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

export function EmptyCardsModal({
  userId,
  decks,
  noteTypes,
  onClose,
  onChanged,
  onNotify,
}: EmptyCardsModalProps) {
  const { clearUndo } = useUndo()
  const [scanning, setScanning] = useState(true)
  const [deleting, setDeleting] = useState(false)
  const [entries, setEntries] = useState<EmptyCardEntry[]>([])
  const [deleteOrphanedNotes, setDeleteOrphanedNotes] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !deleting) {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [deleting, onClose])

  useEffect(() => {
    let cancelled = false
    scanEmptyCards(userId, decks, noteTypes)
      .then((found) => {
        if (!cancelled) {
          setEntries(found)
          setError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(formatFriendlyError(err, 'Unable to scan for empty cards.'))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setScanning(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId, decks, noteTypes])

  async function handleDeleteAll() {
    if (entries.length === 0 || deleting) return
    setError(null)
    setDeleting(true)
    try {
      const result = await deleteEmptyCards(userId, entries, deleteOrphanedNotes)
      clearUndo()
      await onChanged()
      const parts = [
        `Deleted ${result.deletedCards} empty ${result.deletedCards === 1 ? 'card' : 'cards'}`,
      ]
      if (result.deletedNotes > 0) {
        parts.push(
          `${result.deletedNotes} empty ${result.deletedNotes === 1 ? 'note' : 'notes'}`,
        )
      }
      onNotify(parts.join(' and '), 'info')
      onClose()
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete empty cards.'))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="empty-cards-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !deleting) {
          onClose()
        }
      }}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-3 sm:p-4"
    >
      <div className="flex max-h-[85dvh] w-full max-w-xl flex-col overflow-hidden rounded-md border border-border bg-surface text-text">
        <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
          <div>
            <h2
              id="empty-cards-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Empty Cards
            </h2>
            <p className="mt-0.5 text-xs text-text-muted">
              Cards whose Front template or cloze deletion is now empty.
            </p>
          </div>
          <button
            type="button"
            disabled={deleting}
            onClick={onClose}
            aria-label="Close empty cards dialog"
            className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-lg text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
          {error && (
            <div
              role="alert"
              className="rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
            >
              {error}
            </div>
          )}

          {scanning ? (
            <div className="rounded-md border border-border bg-bg p-8 text-center text-sm text-text-muted">
              Scanning notes and cards…
            </div>
          ) : entries.length === 0 ? (
            <div className="rounded-md border border-border bg-bg px-5 py-8 text-center">
              <p className="font-serif text-base font-medium text-text">
                No empty cards found
              </p>
              <p className="mt-1 text-xs text-text-muted">
                All existing cards currently match their note type templates.
              </p>
            </div>
          ) : (
            <>
              <p className="text-xs text-text-muted">
                Found{' '}
                <strong className="font-semibold text-text">
                  {entries.length}
                </strong>{' '}
                empty {entries.length === 1 ? 'card' : 'cards'}. Deleting them
                leaves review history untouched.
              </p>

              <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-bg">
                {entries.map((item) => (
                  <li key={item.cardId} className="px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="rounded-xs border border-border bg-surface px-1.5 py-0.5 font-medium text-text">
                        {item.deckName}
                      </span>
                      <span className="rounded-xs border border-border bg-surface-subtle px-1.5 py-0.5 font-medium text-text-muted">
                        {item.noteTypeName} · {item.cardTypeName}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-sm text-text">
                      {item.snippet}
                    </p>
                  </li>
                ))}
              </ul>

              <label className="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-text">
                <input
                  type="checkbox"
                  checked={deleteOrphanedNotes}
                  onChange={(e) => setDeleteOrphanedNotes(e.target.checked)}
                  className="h-4 w-4 accent-accent"
                />
                <span>Delete notes with no remaining cards</span>
              </label>
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
          <button
            type="button"
            disabled={deleting}
            onClick={onClose}
            className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50"
          >
            Close
          </button>
          {entries.length > 0 && (
            <button
              type="button"
              disabled={deleting || scanning}
              onClick={() => void handleDeleteAll()}
              className="min-h-[40px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {deleting
                ? 'Deleting…'
                : `Delete ${entries.length} Empty ${entries.length === 1 ? 'Card' : 'Cards'}`}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
