import { useEffect, useRef, useState, type FormEvent } from 'react'
import { deleteCurrentAccount } from '../lib/deleteService'
import { formatFriendlyError } from '../lib/errors'
import { supabase } from '../lib/supabase'

interface AccountMenuProps {
  email: string | undefined
  signingOut: boolean
  onSignOut: () => Promise<void>
  onOpenSettings: () => void
  onOpenBackups: () => void
}

export function AccountMenu({
  email,
  signingOut,
  onSignOut,
  onOpenSettings,
  onOpenBackups,
}: AccountMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const menuContainerRef = useRef<HTMLDivElement>(null)
  const confirmInputRef = useRef<HTMLInputElement>(null)

  // Close dropdown on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return

    function handlePointerDown(event: PointerEvent) {
      if (
        menuContainerRef.current &&
        event.target instanceof Node &&
        !menuContainerRef.current.contains(event.target)
      ) {
        setMenuOpen(false)
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenuOpen(false)
      }
    }

    window.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [menuOpen])

  // Lock body scroll and focus confirm input while modal is open
  useEffect(() => {
    if (!deleteModalOpen) return

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    confirmInputRef.current?.focus()

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !deleting) {
        setDeleteModalOpen(false)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [deleteModalOpen, deleting])

  function openDeleteModal() {
    setMenuOpen(false)
    setConfirmText('')
    setDeleteError(null)
    setDeleteModalOpen(true)
  }

  function closeDeleteModal() {
    if (deleting) return
    setDeleteModalOpen(false)
    setConfirmText('')
    setDeleteError(null)
  }

  async function handleConfirmDelete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (confirmText !== 'DELETE' || deleting) return

    setDeleteError(null)
    setDeleting(true)
    try {
      await deleteCurrentAccount()

      // Only AFTER a 200 OK response: clear local session + browser storage and route to AuthScreen.
      try {
        await supabase.auth.signOut({ scope: 'local' })
      } catch {
        // Ignore signOut errors once the server already confirmed account deletion.
      }

      try {
        const savedTheme = localStorage.getItem('kioku-theme')
        localStorage.clear()
        sessionStorage.clear()
        if (savedTheme === 'light' || savedTheme === 'dark') {
          localStorage.setItem('kioku-theme', savedTheme)
        }
      } catch {
        // Ignore storage errors in restricted environments.
      }
    } catch (err: unknown) {
      setDeleteError(
        formatFriendlyError(
          err,
          'Unable to delete your account right now. Please try again.',
        ),
      )
    } finally {
      setDeleting(false)
    }
  }

  const displayLabel = email || 'Account'

  return (
    <>
      <div ref={menuContainerRef} className="relative">
        <button
          type="button"
          onClick={() => setMenuOpen((prev) => !prev)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px] sm:px-3"
        >
          <span className="max-w-[110px] truncate sm:max-w-[165px]">
            {displayLabel}
          </span>
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={`shrink-0 transition-transform ${menuOpen ? 'rotate-180' : ''}`}
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        {menuOpen && (
          <div
            role="menu"
            aria-label="Account menu"
            className="absolute right-0 z-30 mt-1.5 w-56 overflow-hidden rounded-md border border-border bg-surface py-1"
          >
            {email && (
              <div className="border-b border-border px-3 py-2">
                <p className="text-[11px] text-text-muted">Signed in as</p>
                <p className="truncate text-xs font-medium text-text">{email}</p>
              </div>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false)
                onOpenSettings()
              }}
              className="flex min-h-[44px] w-full items-center px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
            >
              Settings
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false)
                onOpenBackups()
              }}
              className="flex min-h-[44px] w-full items-center px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
            >
              Backups
            </button>

            <button
              type="button"
              role="menuitem"
              disabled={signingOut}
              onClick={() => {
                setMenuOpen(false)
                void onSignOut()
              }}
              className="flex min-h-[44px] w-full items-center px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle disabled:opacity-50 sm:min-h-[38px]"
            >
              {signingOut ? 'Logging out…' : 'Log Out'}
            </button>

            <div className="my-1 border-t border-border" />

            <button
              type="button"
              role="menuitem"
              onClick={openDeleteModal}
              className="flex min-h-[44px] w-full items-center px-3 text-left text-sm text-stamp transition-colors hover:bg-stamp/5 sm:min-h-[38px]"
            >
              Delete Account
            </button>
          </div>
        )}
      </div>

      {deleteModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-account-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeDeleteModal()
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-md rounded-md border border-border bg-surface p-6 text-text">
            <h2
              id="delete-account-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Delete Account
            </h2>

            <p className="mt-2.5 text-sm leading-relaxed text-text-muted">
              This action cannot be undone. It will permanently delete all of your{' '}
              <strong className="font-medium text-text">
                decks, notes, cards, review history, custom fonts, and your Kioku account
              </strong>
              .
            </p>

            <form onSubmit={handleConfirmDelete} className="mt-5 space-y-4">
              <div>
                <label
                  htmlFor="delete-account-confirm"
                  className="mb-1.5 block text-xs font-medium text-text-muted"
                >
                  Type <span className="font-mono font-semibold text-text">DELETE</span>{' '}
                  to confirm
                </label>
                <input
                  ref={confirmInputRef}
                  id="delete-account-confirm"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  placeholder="DELETE"
                  className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 font-mono text-sm text-text placeholder:text-text-muted/50 focus:border-stamp focus:outline-none"
                />
              </div>

              {deleteError && (
                <div
                  role="alert"
                  className="rounded-md border border-stamp/40 bg-stamp/5 px-3 py-2.5 text-sm text-stamp"
                >
                  {deleteError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={closeDeleteModal}
                  className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50 sm:min-h-[38px]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={confirmText !== 'DELETE' || deleting}
                  className="min-h-[44px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-[38px]"
                >
                  {deleting ? 'Deleting…' : 'Delete My Account'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  )
}
