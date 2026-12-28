export interface ToastMessage {
  id: number
  text: string
  tone?: 'success' | 'info'
  actionLabel?: string
  onAction?: () => void
}

interface ToastProps {
  toast: ToastMessage | null
  onDismiss: () => void
}

export function Toast({ toast, onDismiss }: ToastProps) {
  if (!toast) return null

  const barColor =
    toast.tone === 'info' ? 'bg-accent' : 'bg-rating-good'

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-4 bottom-20 z-40 flex justify-center sm:inset-x-auto sm:right-6 sm:bottom-6 sm:justify-end"
    >
      <div className="pointer-events-auto flex max-w-full items-center gap-2.5 overflow-hidden rounded-md border border-border bg-surface pr-2.5 text-sm text-text">
        <span aria-hidden="true" className={`w-1 self-stretch ${barColor}`} />
        <span className="min-w-0 py-2.5 font-medium">{toast.text}</span>
        {toast.actionLabel && toast.onAction && (
          <button
            type="button"
            onClick={() => {
              const fn = toast.onAction
              onDismiss()
              fn?.()
            }}
            className="shrink-0 rounded-sm border border-accent/40 bg-bg px-2.5 py-1 text-xs font-semibold text-accent transition-colors hover:bg-surface-subtle"
          >
            {toast.actionLabel}
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notification"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-text-muted transition-colors hover:bg-surface-subtle hover:text-text"
        >
          ×
        </button>
      </div>
    </div>
  )
}
