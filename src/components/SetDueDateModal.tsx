import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { computeTargetDueDate, parseDueDateSpec } from '../lib/db'
import { formatFriendlyError } from '../lib/errors'

export interface SetDueDateSubmitOptions {
  minDays: number
  maxDays: number
  updateInterval: boolean
}

interface SetDueDateModalProps {
  cardCount: number
  newCardCount: number
  onConfirm: (options: SetDueDateSubmitOptions) => Promise<void>
  onClose: () => void
}

function formatPreviewDate(days: number): string {
  const target = computeTargetDueDate(days, new Date())
  return target.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(days > 300 ? { year: 'numeric' } : {}),
  })
}

export function SetDueDateModal({
  cardCount,
  newCardCount,
  onConfirm,
  onClose,
}: SetDueDateModalProps) {
  const [rawInput, setRawInput] = useState('0')
  const [updateInterval, setUpdateInterval] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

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

  const parsed = useMemo(() => parseDueDateSpec(rawInput), [rawInput])
  const effectiveUpdateInterval = updateInterval || Boolean(parsed?.hasBang)

  function handleInputChange(nextValue: string) {
    setRawInput(nextValue)
    setError(null)
    if (nextValue.trim().endsWith('!')) {
      setUpdateInterval(true)
    }
  }

  function handleToggleUpdateInterval(checked: boolean) {
    setUpdateInterval(checked)
    if (!checked && rawInput.trim().endsWith('!')) {
      setRawInput((prev) => prev.replace(/!\s*$/, ''))
    }
  }

  const previewSummary = useMemo(() => {
    if (!parsed) return null
    const { minDays, maxDays } = parsed
    if (minDays === maxDays) {
      if (minDays === 0) {
        return effectiveUpdateInterval
          ? 'Due today · interval & stability set to 1d'
          : 'Due today'
      }
      const dateStr = formatPreviewDate(minDays)
      const dayWord = minDays === 1 ? 'day' : 'days'
      return effectiveUpdateInterval
        ? `Due in ${minDays} ${dayWord} (${dateStr}) · interval & stability set to ${minDays}d`
        : `Due in ${minDays} ${dayWord} (${dateStr})`
    }
    const minStr = formatPreviewDate(minDays)
    const maxStr = formatPreviewDate(maxDays)
    return effectiveUpdateInterval
      ? `Spread randomly across ${minDays}–${maxDays} days (${minStr} – ${maxStr}) · interval & stability updated`
      : `Spread randomly across ${minDays}–${maxDays} days (${minStr} – ${maxStr})`
  }, [parsed, effectiveUpdateInterval])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    if (!parsed) {
      setError('Enter days like 0, 5, 1-7, or add ! (e.g. 5!).')
      return
    }

    setError(null)
    setSaving(true)
    try {
      await onConfirm({
        minDays: parsed.minDays,
        maxDays: parsed.maxDays,
        updateInterval: effectiveUpdateInterval,
      })
      onClose()
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to update due date.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="set-due-date-title"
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
              id="set-due-date-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Set Due Date
            </h2>
            <span className="text-xs text-text-muted">期限変更</span>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close Set Due Date"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-xl leading-none text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto p-4 sm:p-5">
          <p className="text-xs leading-relaxed text-text-muted">
            Reschedule{' '}
            <span className="font-semibold text-text">
              {cardCount} {cardCount === 1 ? 'card' : 'cards'}
            </span>
            . Enter <code className="rounded-xs bg-bg px-1 py-0.5 text-text">0</code>{' '}
            for today, <code className="rounded-xs bg-bg px-1 py-0.5 text-text">5</code>{' '}
            for 5 days from now, or a range like{' '}
            <code className="rounded-xs bg-bg px-1 py-0.5 text-text">1-7</code>.
          </p>

          <div className="space-y-1.5">
            <label
              htmlFor="set-due-date-input"
              className="block text-xs font-medium text-text-muted"
            >
              Days from today
            </label>
            <input
              ref={inputRef}
              id="set-due-date-input"
              type="text"
              inputMode="text"
              value={rawInput}
              onChange={(e) => handleInputChange(e.target.value)}
              placeholder="e.g. 0, 5, 1-7, 5!"
              className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 font-mono text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
            />
            {previewSummary && (
              <p className="text-xs text-text-muted">{previewSummary}</p>
            )}
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-bg p-3">
            <input
              type="checkbox"
              checked={effectiveUpdateInterval}
              onChange={(e) => handleToggleUpdateInterval(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
            />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-text">
                Also update interval / stability
              </div>
              <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
                Same as adding <code className="text-text">!</code> at the end.
                Sets FSRS stability and scheduled interval to the chosen days.
              </p>
            </div>
          </label>

          {newCardCount > 0 && (
            <p className="rounded-md border border-border bg-surface-subtle/40 px-3 py-2 text-xs leading-relaxed text-text-muted">
              {newCardCount === 1
                ? '1 New card will be promoted to Review state with initial stability and interval.'
                : `${newCardCount} New cards will be promoted to Review state with initial stability and interval.`}
            </p>
          )}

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
            disabled={saving || !parsed}
            className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saving ? 'Updating…' : 'Set Due Date'}
          </button>
        </div>
      </form>
    </div>
  )
}
