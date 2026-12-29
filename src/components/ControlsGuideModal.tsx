import { useEffect, useState } from 'react'

type ControlsTab = 'gestures' | 'keyboard'

interface ControlsGuideModalProps {
  isTouchPrimary: boolean
  touchGesturesEnabled: boolean
  simpleGradingMode: boolean
  autoAdvanceConfigured: boolean
  onToggleTouchGestures: (enabled: boolean) => void
  onClose: () => void
}

function GestureIcon({
  kind,
}: {
  kind: 'tap' | 'swipe-right' | 'swipe-left' | 'two-finger-tap'
}) {
  if (kind === 'tap') {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="3" />
        <circle cx="12" cy="12" r="7.5" strokeDasharray="3 3" />
      </svg>
    )
  }

  if (kind === 'swipe-right') {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M5 12h14" />
        <path d="m13 6 6 6-6 6" />
      </svg>
    )
  }

  if (kind === 'swipe-left') {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M19 12H5" />
        <path d="m11 6-6 6 6 6" />
      </svg>
    )
  }

  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8.5" cy="12" r="2.75" />
      <circle cx="15.5" cy="12" r="2.75" />
      <path d="M8.5 5.5v1.5" />
      <path d="M15.5 5.5v1.5" />
    </svg>
  )
}

function KeyCap({ children }: { children: string }) {
  return (
    <kbd className="inline-flex min-h-[24px] min-w-[24px] items-center justify-center rounded-[4px] border border-border bg-surface px-1.5 font-mono text-[11px] font-medium text-text">
      {children}
    </kbd>
  )
}

export function ControlsGuideModal({
  isTouchPrimary,
  touchGesturesEnabled,
  simpleGradingMode,
  autoAdvanceConfigured,
  onToggleTouchGestures,
  onClose,
}: ControlsGuideModalProps) {
  const [activeTab, setActiveTab] = useState<ControlsTab>(() =>
    isTouchPrimary ? 'gestures' : 'keyboard',
  )

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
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
  }, [onClose])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="controls-guide-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose()
        }
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4"
    >
      <div className="flex max-h-[86dvh] w-full flex-col overflow-hidden rounded-t-md border-x border-t border-border bg-surface text-text pb-[env(safe-area-inset-bottom)] sm:max-w-md sm:rounded-md sm:border sm:pb-0">
        {/* Subtle bottom-sheet handle bar on phones */}
        <div
          aria-hidden="true"
          className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-border sm:hidden"
        />

        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5 sm:px-5 sm:py-3">
          <div className="flex items-baseline gap-2">
            <h2
              id="controls-guide-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Controls Guide
            </h2>
            <span className="text-xs text-text-muted">操作ガイド</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close controls guide"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-xl leading-none text-text-muted transition-colors hover:bg-surface-subtle hover:text-text"
          >
            ×
          </button>
        </div>

        {/* Segmented tabs: Gestures | Keyboard */}
        <div className="border-b border-border bg-surface px-4 py-3 sm:px-5">
          <div
            role="tablist"
            aria-label="Control methods"
            className="grid grid-cols-2 gap-1 rounded-md border border-border bg-bg p-1"
          >
            <button
              type="button"
              role="tab"
              id="controls-tab-gestures"
              aria-selected={activeTab === 'gestures'}
              aria-controls="controls-panel-gestures"
              onClick={() => setActiveTab('gestures')}
              className={`min-h-[38px] rounded-[4px] px-3 text-xs font-semibold transition-colors ${
                activeTab === 'gestures'
                  ? 'bg-accent text-[#FCFBF8]'
                  : 'text-text-muted hover:text-text'
              }`}
            >
              Gestures
            </button>
            <button
              type="button"
              role="tab"
              id="controls-tab-keyboard"
              aria-selected={activeTab === 'keyboard'}
              aria-controls="controls-panel-keyboard"
              onClick={() => setActiveTab('keyboard')}
              className={`min-h-[38px] rounded-[4px] px-3 text-xs font-semibold transition-colors ${
                activeTab === 'keyboard'
                  ? 'bg-accent text-[#FCFBF8]'
                  : 'text-text-muted hover:text-text'
              }`}
            >
              Keyboard
            </button>
          </div>
        </div>

        {/* Tab content */}
        <div className="overflow-y-auto px-4 py-4 sm:px-5">
          {activeTab === 'gestures' ? (
            <div
              role="tabpanel"
              id="controls-panel-gestures"
              aria-labelledby="controls-tab-gestures"
              className="space-y-4"
            >
              {/* Inline Touch Gestures ON/OFF toggle */}
              <div className="rounded-md border border-border bg-bg p-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <label
                      htmlFor="controls-touch-gestures-toggle"
                      className="cursor-pointer text-sm font-medium text-text"
                    >
                      Touch Gestures
                    </label>
                    <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
                      {touchGesturesEnabled
                        ? 'Enabled on the study card canvas.'
                        : 'Disabled — use the bottom buttons to study.'}
                    </p>
                  </div>
                  <button
                    id="controls-touch-gestures-toggle"
                    type="button"
                    role="switch"
                    aria-checked={touchGesturesEnabled}
                    onClick={() => onToggleTouchGestures(!touchGesturesEnabled)}
                    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${
                      touchGesturesEnabled
                        ? 'border-accent bg-accent'
                        : 'border-border bg-surface-subtle'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-block h-4 w-4 rounded-full bg-[#FCFBF8] transition-transform ${
                        touchGesturesEnabled
                          ? 'translate-x-[22px]'
                          : 'translate-x-[3px]'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* Implemented gestures list */}
              <div
                className={`divide-y divide-border rounded-md border border-border bg-bg transition-opacity ${
                  touchGesturesEnabled ? 'opacity-100' : 'opacity-50'
                }`}
              >
                <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-text-muted">
                      <GestureIcon kind="tap" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-text">
                        Tap card
                      </div>
                      <div className="text-[11px] text-text-muted">
                        Front side
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs font-semibold text-text">
                    Show Answer
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-rating-good/35 bg-surface text-rating-good">
                      <GestureIcon kind="swipe-right" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-text">
                        Swipe Right
                      </div>
                      <div className="text-[11px] text-text-muted">
                        Back side
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs font-semibold text-rating-good">
                    Good
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-rating-again/35 bg-surface text-rating-again">
                      <GestureIcon kind="swipe-left" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-text">
                        Swipe Left
                      </div>
                      <div className="text-[11px] text-text-muted">
                        Back side
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs font-semibold text-rating-again">
                    Again
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-text-muted">
                      <GestureIcon kind="two-finger-tap" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-text">
                        Two-finger tap
                      </div>
                      <div className="text-[11px] text-text-muted">
                        Front or Back
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 text-xs font-semibold text-text">
                    Undo
                  </span>
                </div>
              </div>

              {/* Footnote about Hard/Easy buttons & edge safety */}
              <div className="space-y-1 text-xs leading-relaxed text-text-muted">
                <p>
                  {simpleGradingMode
                    ? 'Simple grading is on (Again / Good only). When Hard and Easy are enabled, use the bottom buttons to select them.'
                    : 'Hard and Easy ratings use the bottom buttons.'}
                </p>
                <p>
                  Taps on inputs, links, audio controls, or selected text are
                  ignored, and swipes near the screen edges stay reserved for
                  system Back navigation.
                </p>
              </div>
            </div>
          ) : (
            <div
              role="tabpanel"
              id="controls-panel-keyboard"
              aria-labelledby="controls-tab-keyboard"
              className="space-y-4"
            >
              {/* Review & Rating shortcuts */}
              <div className="space-y-1.5">
                <h3 className="text-[11px] font-semibold tracking-wide text-text-muted uppercase">
                  Review &amp; Rating
                </h3>
                <div className="divide-y divide-border rounded-md border border-border bg-bg">
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">
                      Show Answer / Good
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <KeyCap>Space</KeyCap>
                      <span className="text-[11px] text-text-muted">/</span>
                      <KeyCap>Enter</KeyCap>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm font-medium text-rating-again">
                      Again
                    </span>
                    <KeyCap>1</KeyCap>
                  </div>

                  {simpleGradingMode ? (
                    <>
                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <span className="text-sm font-medium text-rating-good">
                          Good
                        </span>
                        <KeyCap>2</KeyCap>
                      </div>

                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 opacity-45">
                        <span className="text-sm text-text-muted">
                          Hard &amp; Easy
                        </span>
                        <span className="text-[11px] font-medium text-text-muted">
                          Hidden (Simple grading)
                        </span>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <span className="text-sm font-medium text-rating-hard">
                          Hard
                        </span>
                        <KeyCap>2</KeyCap>
                      </div>

                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <span className="text-sm font-medium text-rating-good">
                          Good
                        </span>
                        <KeyCap>3</KeyCap>
                      </div>

                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <span className="text-sm font-medium text-rating-easy">
                          Easy
                        </span>
                        <KeyCap>4</KeyCap>
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* Card Actions */}
              <div className="space-y-1.5">
                <h3 className="text-[11px] font-semibold tracking-wide text-text-muted uppercase">
                  Card Actions
                </h3>
                <div className="divide-y divide-border rounded-md border border-border bg-bg">
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Undo</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <KeyCap>Z</KeyCap>
                      <span className="text-[11px] text-text-muted">/</span>
                      <KeyCap>Ctrl</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>Z</KeyCap>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Redo</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <KeyCap>Ctrl</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>Y</KeyCap>
                      <span className="text-[11px] text-text-muted">/</span>
                      <KeyCap>Ctrl</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>Shift</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>Z</KeyCap>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">
                      Bury until 4:00 AM
                    </span>
                    <KeyCap>B</KeyCap>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Suspend card</span>
                    <KeyCap>S</KeyCap>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Replay audio</span>
                    <KeyCap>R</KeyCap>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Flag card (Red–Purple)</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <KeyCap>Ctrl</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>1–7</KeyCap>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Clear card flag</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <KeyCap>Ctrl</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>0</KeyCap>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Set due date</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <KeyCap>Ctrl</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>Shift</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>D</KeyCap>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Reset</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <KeyCap>Ctrl</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>Alt</KeyCap>
                      <span className="text-[11px] text-text-muted">+</span>
                      <KeyCap>N</KeyCap>
                    </div>
                  </div>
                  {autoAdvanceConfigured && (
                    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <span className="text-sm text-text">
                        Pause / resume Auto Advance
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <KeyCap>Shift</KeyCap>
                        <span className="text-[11px] text-text-muted">+</span>
                        <KeyCap>A</KeyCap>
                      </div>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-sm text-text">Controls Guide</span>
                    <KeyCap>?</KeyCap>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end border-t border-border bg-surface-subtle/30 px-4 py-2.5 sm:px-5 sm:py-3">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
