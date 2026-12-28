import type { Session } from '@supabase/supabase-js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AccountMenu } from './components/AccountMenu'
import { AuthScreen } from './components/AuthScreen'
import {
  BackupsModal,
  type DriveOAuthModalState,
} from './components/BackupsModal'
import { BrowsePage } from './components/BrowsePage'
import { DecksPage } from './components/DecksPage'
import { HankoMark } from './components/HankoMark'
import { NoteEditorPage } from './components/NoteEditorPage'
import { NoteTypesPage } from './components/NoteTypesPage'
import { SettingsModal } from './components/SettingsModal'
import { StudyScreen } from './components/StudyScreen'
import { ThemeToggle } from './components/ThemeToggle'
import { Toast, type ToastMessage } from './components/Toast'
import {
  ensureDefaultBasicNoteType,
  fetchDecksWithCounts,
  fetchNoteTypes,
} from './lib/db'
import { ensureDefaultDeckPreset } from './lib/deckOptions'
import {
  clearDriveCallbackJob,
  getOrStartDriveCallbackJob,
  hasPendingDriveCallback,
  runBackgroundAutoBackupCheck,
} from './lib/driveBackup'
import { formatFriendlyError } from './lib/errors'
import { listUserFonts } from './lib/fonts'
import { getFsrsScheduler } from './lib/fsrs'
import { clearUserMediaCache, refreshUserMediaMap } from './lib/mediaStore'
import { supabase } from './lib/supabase'
import { useTheme } from './lib/theme'
import {
  fetchUserSettings,
  readCachedSimpleGradingMode,
  readTouchGesturesEnabled,
  writeTouchGesturesEnabled,
} from './lib/userSettings'
import type {
  AppTab,
  DeckWithCounts,
  EditingNoteTarget,
  NoteType,
  UserFont,
} from './types/kioku'

const NAV_ITEMS: ReadonlyArray<{
  id: AppTab
  desktopLabel: string
  mobileLabel: string
}> = [
  { id: 'decks', desktopLabel: 'Decks', mobileLabel: 'Decks' },
  { id: 'browse', desktopLabel: 'Browse', mobileLabel: 'Browse' },
  { id: 'add', desktopLabel: 'Add Note', mobileLabel: 'Add' },
  { id: 'note-types', desktopLabel: 'Note Types', mobileLabel: 'Types' },
]

function MobileTabIcon({ id }: { id: AppTab }) {
  if (id === 'decks') {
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
        <rect x="4" y="5" width="16" height="14" rx="1.5" />
        <path d="M8 9h8" />
        <path d="M8 13h5" />
      </svg>
    )
  }

  if (id === 'browse') {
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
        <circle cx="11" cy="11" r="6" />
        <path d="m20 20-3.5-3.5" />
      </svg>
    )
  }

  if (id === 'add') {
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
        <path d="M12 5v14" />
        <path d="M5 12h14" />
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
      <path d="M4 7h16" />
      <path d="M4 12h10" />
      <path d="M4 17h13" />
    </svg>
  )
}

interface AuthenticatedAppProps {
  session: Session
  isDark: boolean
  onToggleTheme: () => void
}

function AuthenticatedApp({
  session,
  isDark,
  onToggleTheme,
}: AuthenticatedAppProps) {
  const userId = session.user.id

  const [activeTab, setActiveTab] = useState<AppTab>('decks')
  const [decks, setDecks] = useState<DeckWithCounts[]>([])
  const [noteTypes, setNoteTypes] = useState<NoteType[]>([])
  const [userFonts, setUserFonts] = useState<UserFont[]>([])
  const [loadingData, setLoadingData] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)

  // Session memory for Add Note dropdowns & Browse filter
  const [lastNoteTypeId, setLastNoteTypeId] = useState<string | null>(null)
  const [lastDeckId, setLastDeckId] = useState<string | null>(null)
  const [browseInitialDeckId, setBrowseInitialDeckId] = useState<string | 'all'>('all')
  const [browseNavKey, setBrowseNavKey] = useState(0)
  const [editingTarget, setEditingTarget] = useState<EditingNoteTarget | null>(null)
  const [studyingDeckId, setStudyingDeckId] = useState<string | null>(null)
  const [showSettingsModal, setShowSettingsModal] = useState(false)
  const [simpleGradingMode, setSimpleGradingMode] = useState<boolean>(() =>
    readCachedSimpleGradingMode(userId),
  )
  const [touchGesturesEnabled, setTouchGesturesEnabled] = useState<boolean>(
    () => readTouchGesturesEnabled(userId),
  )

  const handleTouchGesturesEnabledChange = useCallback(
    (enabled: boolean) => {
      setTouchGesturesEnabled(enabled)
      writeTouchGesturesEnabled(userId, enabled)
    },
    [userId],
  )
  const [showBackupsModal, setShowBackupsModal] = useState<boolean>(() =>
    hasPendingDriveCallback(),
  )
  const [driveOAuthState, setDriveOAuthState] = useState<DriveOAuthModalState>(
    () =>
      hasPendingDriveCallback() ? { status: 'exchanging' } : { status: 'idle' },
  )
  const [driveReauthNeeded, setDriveReauthNeeded] = useState(false)

  const [toast, setToast] = useState<ToastMessage | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const showToast = useCallback((text: string, tone: 'success' | 'info' = 'success') => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    setToast({ id: Date.now(), text, tone })
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
      toastTimerRef.current = null
    }, 2600)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    }
  }, [])

  const refreshDecks = useCallback(async () => {
    const nextDecks = await fetchDecksWithCounts(userId)
    setDecks(nextDecks)
  }, [userId])

  const refreshNoteTypes = useCallback(async () => {
    const nextNoteTypes = await fetchNoteTypes(userId)
    setNoteTypes(nextNoteTypes)
  }, [userId])

  const refreshFonts = useCallback(async () => {
    const nextFonts = await listUserFonts(userId)
    setUserFonts(nextFonts)
  }, [userId])

  const refreshAllAfterRestore = useCallback(async () => {
    const [loadedNoteTypes, loadedDecks, loadedFonts] = await Promise.all([
      ensureDefaultBasicNoteType(userId),
      fetchDecksWithCounts(userId),
      listUserFonts(userId).catch(() => [] as UserFont[]),
      refreshUserMediaMap(userId).catch(() => undefined),
    ])
    setNoteTypes(loadedNoteTypes)
    setDecks(loadedDecks)
    setUserFonts(loadedFonts)
    setEditingTarget(null)
    setLastNoteTypeId(null)
    setLastDeckId(null)
    setBrowseInitialDeckId('all')
    setBrowseNavKey((prev) => prev + 1)
    setLoadError(null)
  }, [userId])

  useEffect(() => {
    const job = getOrStartDriveCallbackJob()
    if (!job) return

    let cancelled = false

    job.promise.then((res) => {
      if (cancelled) return
      clearDriveCallbackJob()
      if (res.ok) {
        setDriveReauthNeeded(false)
        setDriveOAuthState({ status: 'connected' })
        showToast('Google Drive connected')
      } else {
        setDriveOAuthState({ status: 'error', message: res.error })
      }
    })

    return () => {
      cancelled = true
    }
  }, [showToast])

  // Silent once-per-session daily auto-backup check after initial app data loads
  useEffect(() => {
    if (loadingData || driveOAuthState.status === 'exchanging') {
      return
    }

    const job = runBackgroundAutoBackupCheck(userId)
    if (!job) {
      return
    }

    let cancelled = false

    job.then((res) => {
      if (!cancelled && res.reauthRequired) {
        setDriveReauthNeeded(true)
      }
    })

    return () => {
      cancelled = true
    }
  }, [loadingData, driveOAuthState.status, userId])

  useEffect(() => {
    let cancelled = false

    // Pre-warm singleton FSRS scheduler in background.
    void getFsrsScheduler().catch(() => undefined)

    Promise.all([
      ensureDefaultBasicNoteType(userId),
      ensureDefaultDeckPreset(userId).catch(() => null),
      fetchDecksWithCounts(userId),
      listUserFonts(userId).catch(() => [] as UserFont[]),
      fetchUserSettings(userId).catch(() => null),
    ])
      .then(([loadedNoteTypes, _defaultPreset, loadedDecks, loadedFonts, loadedSettings]) => {
        if (!cancelled) {
          setNoteTypes(loadedNoteTypes)
          setDecks(loadedDecks)
          setUserFonts(loadedFonts)
          if (loadedSettings) {
            setSimpleGradingMode(loadedSettings.simple_grading_mode)
          }
          setLoadError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(
            formatFriendlyError(err, 'Unable to load your decks and note types.'),
          )
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingData(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId])

  async function handleSignOut() {
    setSigningOut(true)
    try {
      clearUserMediaCache()
      await supabase.auth.signOut()
    } finally {
      setSigningOut(false)
    }
  }

  function handleSelectTab(tab: AppTab) {
    if (tab !== 'add') {
      setEditingTarget(null)
    }
    setActiveTab(tab)
  }

  function handleBrowseDeck(deckId: string) {
    setEditingTarget(null)
    setBrowseInitialDeckId(deckId)
    setBrowseNavKey((prev) => prev + 1)
    setActiveTab('browse')
  }

  function handleAddNoteInDeck(deckId: string) {
    setEditingTarget(null)
    setLastDeckId(deckId)
    setActiveTab('add')
  }

  function handleEditNote(target: EditingNoteTarget) {
    setEditingTarget(target)
    setActiveTab('add')
  }

  function handleCancelEdit() {
    setEditingTarget(null)
    setActiveTab('browse')
  }

  const handleRememberSelection = useCallback(
    (noteTypeId: string, deckId: string) => {
      if (noteTypeId) setLastNoteTypeId(noteTypeId)
      if (deckId) setLastDeckId(deckId)
    },
    [],
  )

  const handleExitStudy = useCallback(() => {
    setStudyingDeckId(null)
    void refreshDecks()
  }, [refreshDecks])

  const studyingDeck = studyingDeckId
    ? (decks.find((deck) => deck.id === studyingDeckId) ?? null)
    : null

  if (studyingDeck) {
    return (
      <>
        <StudyScreen
          key={studyingDeck.id}
          userId={userId}
          deck={studyingDeck}
          allDecks={decks}
          userFonts={userFonts}
          isDark={isDark}
          simpleGradingMode={simpleGradingMode}
          touchGesturesEnabled={touchGesturesEnabled}
          onTouchGesturesEnabledChange={handleTouchGesturesEnabledChange}
          onToggleTheme={onToggleTheme}
          onExit={handleExitStudy}
          onNotify={showToast}
        />
        {showSettingsModal && (
        <SettingsModal
          userId={userId}
          simpleGradingMode={simpleGradingMode}
          onSimpleGradingModeChange={setSimpleGradingMode}
          touchGesturesEnabled={touchGesturesEnabled}
          onTouchGesturesEnabledChange={handleTouchGesturesEnabledChange}
          onClose={() => setShowSettingsModal(false)}
          onNotify={showToast}
        />
      )}

      {showBackupsModal && (
          <BackupsModal
            userId={userId}
            oauthState={driveOAuthState}
            initialReauthRequired={driveReauthNeeded}
            onReauthStateChange={setDriveReauthNeeded}
            onClearOAuthState={() => setDriveOAuthState({ status: 'idle' })}
            onClose={() => {
              setShowBackupsModal(false)
              setDriveOAuthState({ status: 'idle' })
            }}
            onRestored={refreshAllAfterRestore}
            onNotify={showToast}
          />
        )}

        <Toast toast={toast} onDismiss={() => setToast(null)} />
      </>
    )
  }

  return (
    <div className="min-h-dvh bg-bg text-text">
      <header className="sticky top-0 z-20 border-b border-border bg-surface">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-3 px-4">
          <button
            type="button"
            onClick={() => handleSelectTab('decks')}
            className="inline-flex min-h-[44px] items-center focus:outline-none"
          >
            <HankoMark size="sm" />
          </button>

          {/* Desktop navigation: underline active indicator */}
          <nav
            aria-label="Primary"
            className="hidden h-full items-stretch gap-6 sm:flex"
          >
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectTab(item.id)}
                  className={`inline-flex items-center border-b-2 px-1 text-sm font-medium transition-colors ${
                    isActive
                      ? 'border-accent text-text'
                      : 'border-transparent text-text-muted hover:text-text'
                  }`}
                >
                  {item.id === 'add' && editingTarget
                    ? 'Edit Note'
                    : item.desktopLabel}
                </button>
              )
            })}
          </nav>

          {/* Right controls: Theme toggle + Account menu */}
          <div className="flex items-center gap-1.5 sm:gap-2">
            <ThemeToggle isDark={isDark} onToggle={onToggleTheme} />
            <AccountMenu
              email={session.user.email}
              signingOut={signingOut}
              onSignOut={handleSignOut}
              onOpenSettings={() => setShowSettingsModal(true)}
              onOpenBackups={() => setShowBackupsModal(true)}
            />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 pt-6 pb-24 sm:pt-8 sm:pb-12">
        {loadError && (
          <div
            role="alert"
            className="mb-5 rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
          >
            {loadError}
          </div>
        )}

        {activeTab === 'decks' && (
          <DecksPage
            userId={userId}
            decks={decks}
            noteTypes={noteTypes}
            loading={loadingData}
            driveReauthNeeded={driveReauthNeeded}
            onRefreshDecks={refreshDecks}
            onStudyDeck={(deckId) => setStudyingDeckId(deckId)}
            onBrowseDeck={handleBrowseDeck}
            onOpenBackups={() => setShowBackupsModal(true)}
            onNotify={showToast}
          />
        )}

        {activeTab === 'browse' && (
          <BrowsePage
            key={`browse-${browseNavKey}`}
            userId={userId}
            decks={decks}
            noteTypes={noteTypes}
            initialDeckId={browseInitialDeckId}
            onRefreshDecks={refreshDecks}
            onAddNoteInDeck={handleAddNoteInDeck}
            onEditNote={handleEditNote}
            onNotify={showToast}
          />
        )}

        {activeTab === 'add' && (
          <NoteEditorPage
            key={editingTarget ? `edit-${editingTarget.noteId}` : 'add-mode'}
            userId={userId}
            decks={decks}
            noteTypes={noteTypes}
            lastNoteTypeId={lastNoteTypeId}
            lastDeckId={lastDeckId}
            editingTarget={editingTarget}
            onRememberSelection={handleRememberSelection}
            onSaved={refreshDecks}
            onNotify={showToast}
            onCancelEdit={handleCancelEdit}
            onGoToDecks={() => handleSelectTab('decks')}
          />
        )}

        {activeTab === 'note-types' && (
          <NoteTypesPage
            userId={userId}
            decks={decks}
            noteTypes={noteTypes}
            userFonts={userFonts}
            isDark={isDark}
            loading={loadingData}
            onRefreshNoteTypes={refreshNoteTypes}
            onRefreshDecks={refreshDecks}
            onRefreshFonts={refreshFonts}
            onNotify={showToast}
          />
        )}
      </main>

      {showSettingsModal && (
        <SettingsModal
          userId={userId}
          simpleGradingMode={simpleGradingMode}
          onSimpleGradingModeChange={setSimpleGradingMode}
          touchGesturesEnabled={touchGesturesEnabled}
          onTouchGesturesEnabledChange={handleTouchGesturesEnabledChange}
          onClose={() => setShowSettingsModal(false)}
          onNotify={showToast}
        />
      )}

      {showBackupsModal && (
        <BackupsModal
          userId={userId}
          oauthState={driveOAuthState}
          initialReauthRequired={driveReauthNeeded}
          onReauthStateChange={setDriveReauthNeeded}
          onClearOAuthState={() => setDriveOAuthState({ status: 'idle' })}
          onClose={() => {
            setShowBackupsModal(false)
            setDriveOAuthState({ status: 'idle' })
          }}
          onRestored={refreshAllAfterRestore}
          onNotify={showToast}
        />
      )}

      <Toast toast={toast} onDismiss={() => setToast(null)} />

      {/* Mobile bottom tab bar (< 640px) */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] sm:hidden"
      >
        <div className="mx-auto grid max-w-3xl grid-cols-4">
          {NAV_ITEMS.map((item) => {
            const isActive = activeTab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectTab(item.id)}
                className={`relative flex min-h-[52px] flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors ${
                  isActive ? 'text-accent' : 'text-text-muted hover:text-text'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`absolute inset-x-6 top-0 h-[2px] transition-colors ${
                    isActive ? 'bg-accent' : 'bg-transparent'
                  }`}
                />
                <MobileTabIcon id={item.id} />
                <span>
                  {item.id === 'add' && editingTarget ? 'Edit' : item.mobileLabel}
                </span>
              </button>
            )
          })}
        </div>
      </nav>
    </div>
  )
}

export default function App() {
  const { isDark, toggleTheme } = useTheme()
  const [session, setSession] = useState<Session | null>(null)
  const [authReady, setAuthReady] = useState(false)

  useEffect(() => {
    let mounted = true

    supabase.auth.getSession().then(({ data }) => {
      if (mounted) {
        setSession(data.session)
        setAuthReady(true)
      }
    })

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (mounted) {
        setSession(nextSession)
        setAuthReady(true)
      }
    })

    return () => {
      mounted = false
      subscription.unsubscribe()
    }
  }, [])

  if (!authReady) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-bg px-4 text-text">
        <div className="flex flex-col items-center gap-3">
          <HankoMark size="md" showWordmark={false} />
          <p className="text-xs tracking-wide text-text-muted">Loading Kioku…</p>
        </div>
      </div>
    )
  }

  if (!session) {
    return <AuthScreen isDark={isDark} onToggleTheme={toggleTheme} />
  }

  return (
    <AuthenticatedApp
      key={session.user.id}
      session={session}
      isDark={isDark}
      onToggleTheme={toggleTheme}
    />
  )
}
