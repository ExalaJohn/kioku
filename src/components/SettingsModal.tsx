import { useEffect, useState } from 'react'
import { formatFriendlyError } from '../lib/errors'
import { updateSimpleGradingMode } from '../lib/userSettings'

interface SettingsModalProps {
  userId: string
  simpleGradingMode: boolean
  onSimpleGradingModeChange: (enabled: boolean) => void
  touchGesturesEnabled: boolean
  onTouchGesturesEnabledChange: (enabled: boolean) => void
  onClose: () => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

export function SettingsModal({
  userId,
  simpleGradingMode,
  onSimpleGradingModeChange,
  touchGesturesEnabled,
  onTouchGesturesEnabledChange,
  onClose,
  onNotify,
}: SettingsModalProps) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !saving) {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [saving, onClose])

  async function handleToggleSimpleGrading() {
    if (saving) return
    const nextValue = !simpleGradingMode
    setError(null)
    setSaving(true)

    // Optimistically update local state so toggle feels instantaneous
    onSimpleGradingModeChange(nextValue)

    try {
      const saved = await updateSimpleGradingMode(userId, nextValue)
      onSimpleGradingModeChange(saved.simple_grading_mode)
      onNotify(
        saved.simple_grading_mode
          ? 'Simple grading enabled (Again / Good only)'
          : 'Standard 4-button grading enabled',
      )
    } catch (err: unknown) {
      // Revert optimistic state on failure
      onSimpleGradingModeChange(!nextValue)
      setError(formatFriendlyError(err, 'Unable to save setting.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="global-settings-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose()
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-4"
    >
      <div className="flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-md border border-border bg-surface text-text">
        <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
          <div className="flex items-baseline gap-2">
            <h2
              id="global-settings-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Settings
            </h2>
            <span className="text-xs text-text-muted">設定</span>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close settings"
            className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-lg text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto p-4 sm:p-5">
          {/* Review Section */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold tracking-wide text-text-muted uppercase">
              Review
            </h3>

            <div className="rounded-md border border-border bg-bg p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="setting-simple-grading"
                    className="cursor-pointer text-sm font-medium text-text"
                  >
                    Simple grading (Again / Good only)
                  </label>
                  <p className="mt-1 text-xs leading-relaxed text-text-muted">
                    Hide Hard and Easy buttons during review. Shortcuts: 1 =
                    Again, 2 / Space / Enter = Good.
                  </p>
                </div>

                <button
                  id="setting-simple-grading"
                  type="button"
                  role="switch"
                  aria-checked={simpleGradingMode}
                  disabled={saving}
                  onClick={() => void handleToggleSimpleGrading()}
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-50 ${
                    simpleGradingMode
                      ? 'border-accent bg-accent'
                      : 'border-border bg-surface-subtle'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-4 w-4 rounded-full bg-[#FCFBF8] transition-transform ${
                      simpleGradingMode ? 'translate-x-[22px]' : 'translate-x-[3px]'
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="rounded-md border border-border bg-bg p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="setting-touch-gestures"
                    className="cursor-pointer text-sm font-medium text-text"
                  >
                    Touch Gestures
                  </label>
                  <p className="mt-1 text-xs leading-relaxed text-text-muted">
                    Tap card to show answer, swipe right for Good, swipe left
                    for Again, and two-finger tap to Undo.
                  </p>
                </div>

                <button
                  id="setting-touch-gestures"
                  type="button"
                  role="switch"
                  aria-checked={touchGesturesEnabled}
                  disabled={saving}
                  onClick={() => {
                    const next = !touchGesturesEnabled
                    onTouchGesturesEnabledChange(next)
                    onNotify(
                      next ? 'Touch gestures enabled' : 'Touch gestures disabled',
                      'info',
                    )
                  }}
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-50 ${
                    touchGesturesEnabled
                      ? 'border-accent bg-accent'
                      : 'border-border bg-surface-subtle'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-4 w-4 rounded-full bg-[#FCFBF8] transition-transform ${
                      touchGesturesEnabled ? 'translate-x-[22px]' : 'translate-x-[3px]'
                    }`}
                  />
                </button>
              </div>
            </div>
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

        <div className="flex items-center justify-end border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
