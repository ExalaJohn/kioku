import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  fetchNewCardPositionBounds,
  type NewCardPositionBounds,
} from '../lib/db'
import { formatFriendlyError } from '../lib/errors'

export interface RepositionSubmitOptions {
  startPosition: number
  step: number
  randomize: boolean
  shiftExisting: boolean
}

interface RepositionModalProps {
  userId: string
  newCardCount: number
  ignoredNonNewCount: number
  onConfirm: (options: RepositionSubmitOptions) => Promise<void>
  onClose: () => void
}

export function RepositionModal({
  userId,
  newCardCount,
  ignoredNonNewCount,
  onConfirm,
  onClose,
}: RepositionModalProps) {
  const [startText, setStartText] = useState('0')
  const [stepText, setStepText] = useState('1')
  const [randomize, setRandomize] = useState(false)
  const [shiftExisting, setShiftExisting] = useState(true)
  const [bounds, setBounds] = useState<NewCardPositionBounds | null>(null)
  const [loadingBounds, setLoadingBounds] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const startInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    startInputRef.current?.focus()
    startInputRef.current?.select()
  }, [])

  useEffect(() => {
    let cancelled = false
    fetchNewCardPositionBounds(userId)
      .then((res) => {
        if (!cancelled) setBounds(res)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingBounds(false)
      })
    return () => {
      cancelled = true
    }
  }, [userId])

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

  const parsedStart = Number(startText.trim())
  const parsedStep = Number(stepText.trim())
  const isValid =
    startText.trim() !== '' &&
    stepText.trim() !== '' &&
    Number.isInteger(parsedStart) &&
    parsedStart >= 0 &&
    Number.isInteger(parsedStep) &&
    parsedStep >= 1

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || newCardCount === 0) return

    if (!isValid) {
      setError('Start position must be >= 0 and step must be >= 1.')
      return
    }

    setError(null)
    setSaving(true)
    try {
      await onConfirm({
        startPosition: parsedStart,
        step: parsedStep,
        randomize,
        shiftExisting,
      })
      onClose()
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to reposition New cards.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="reposition-modal-title"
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
              id="reposition-modal-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Reposition New Cards
            </h2>
            <span className="text-xs text-text-muted">順序変更</span>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close Reposition New Cards"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-xl leading-none text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto p-4 sm:p-5">
          <div className="rounded-md border border-border bg-bg px-3 py-2.5 text-xs text-text-muted">
            <div className="flex items-center justify-between gap-2">
              <span>Selected New cards</span>
              <span className="font-semibold tabular-nums text-text">
                {newCardCount}
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span>Current New queue range</span>
              <span className="font-mono tabular-nums text-text">
                {loadingBounds
                  ? '…'
                  : bounds
                    ? `#${bounds.min} – #${bounds.max}`
                    : '—'}
              </span>
            </div>
            {ignoredNonNewCount > 0 && (
              <p className="mt-1.5 border-t border-border/70 pt-1.5 text-[11px] text-text-muted">
                {ignoredNonNewCount}{' '}
                {ignoredNonNewCount === 1
                  ? 'non-New card is'
                  : 'non-New cards are'}{' '}
                selected and will be ignored.
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label
                htmlFor="reposition-start-input"
                className="block text-xs font-medium text-text-muted"
              >
                Start position
              </label>
              <input
                ref={startInputRef}
                id="reposition-start-input"
                type="number"
                min={0}
                step={1}
                value={startText}
                onChange={(e) => {
                  setStartText(e.target.value)
                  setError(null)
                }}
                className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 font-mono text-sm tabular-nums text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="reposition-step-input"
                className="block text-xs font-medium text-text-muted"
              >
                Step
              </label>
              <input
                id="reposition-step-input"
                type="number"
                min={1}
                step={1}
                value={stepText}
                onChange={(e) => {
                  setStepText(e.target.value)
                  setError(null)
                }}
                className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 font-mono text-sm tabular-nums text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-bg p-3">
              <input
                type="checkbox"
                checked={randomize}
                onChange={(e) => setRandomize(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-text">
                  Randomize order
                </div>
                <p className="mt-0.5 text-xs text-text-muted">
                  Shuffle the selected New cards before assigning positions.
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-bg p-3">
              <input
                type="checkbox"
                checked={shiftExisting}
                onChange={(e) => setShiftExisting(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-text">
                  Shift position of existing cards
                </div>
                <p className="mt-0.5 text-xs text-text-muted">
                  Move other New cards at or above the start position upward so
                  these slot ahead of them.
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
            disabled={saving || !isValid || newCardCount === 0}
            className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saving ? 'Repositioning…' : 'Reposition'}
          </button>
        </div>
      </form>
    </div>
  )
}
