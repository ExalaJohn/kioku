export interface ToastMessage {
  id: number
  text: string
  tone?: 'success' | 'info'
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
      <div className="pointer-events-auto flex items-center gap-3 overflow-hidden rounded-md border border-border bg-surface pr-3 text-sm text-text">
        <span aria-hidden="true" className={`w-1 self-stretch ${barColor}`} />
        <span className="py-2.5 font-medium">{toast.text}</span>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notification"
          className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-sm text-text-muted transition-colors hover:bg-surface-subtle hover:text-text"
        >
          ×
        </button>
      </div>
    </div>
  )
}
