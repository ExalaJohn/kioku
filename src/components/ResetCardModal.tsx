import { useEffect, useState, type FormEvent } from 'react'
import { formatFriendlyError } from '../lib/errors'

export interface ResetCardSubmitOptions {
  restoreOriginalPosition: boolean
  resetRepsAndLapses: boolean
}

interface ResetCardModalProps {
  cardCount: number
  onConfirm: (options: ResetCardSubmitOptions) => Promise<void>
  onClose: () => void
}

export function ResetCardModal({
  cardCount,
  onConfirm,
  onClose,
}: ResetCardModalProps) {
  const [restoreOriginalPosition, setRestoreOriginalPosition] = useState(true)
  const [resetRepsAndLapses, setResetRepsAndLapses] = useState(false)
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

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    setError(null)
    setSaving(true)
    try {
      await onConfirm({
        restoreOriginalPosition,
        resetRepsAndLapses,
      })
      onClose()
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to reset cards.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="reset-card-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose()
        }
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-md border-x border-t border-border bg-surface text-text pb-[env(safe-area-inset-bottom)] sm:max-w-md sm:rounded-md sm:border sm:pb-0"
      >
        <div
          aria-hidden="true"
          className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-border sm:hidden"
        />

        <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
          <div className="flex items-baseline gap-2">
            <h2
              id="reset-card-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Reset
            </h2>
            <span className="text-xs text-text-muted">リセット</span>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close Reset"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-xl leading-none text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto p-4 sm:p-5">
          <p className="text-xs leading-relaxed text-text-muted">
            Reset{' '}
            <span className="font-semibold text-text">
              {cardCount} {cardCount === 1 ? 'card' : 'cards'}
            </span>{' '}
            back to <span className="font-medium text-text">New</span>. Review
            history, flags, and suspended status are preserved.
          </p>

          <div className="space-y-2.5">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-bg p-3">
              <input
                type="checkbox"
                checked={restoreOriginalPosition}
                onChange={(e) => setRestoreOriginalPosition(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-text">
                  Restore original position where possible
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
                  Keep each card&apos;s existing New queue position when
                  available; otherwise place it at the end of the New queue.
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-bg p-3">
              <input
                type="checkbox"
                checked={resetRepsAndLapses}
                onChange={(e) => setResetRepsAndLapses(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-text">
                  Reset repetition and lapse counts
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
                  Sets reps and lapses back to 0. Leave unchecked to keep
                  existing counts.
                </p>
              </div>
            </label>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saving ? 'Resetting…' : 'Reset'}
          </button>
        </div>
      </form>
    </div>
  )
}
