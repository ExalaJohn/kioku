import type { Session } from '@supabase/supabase-js'
import { useCallback, useEffect, useState } from 'react'
import { AuthScreen } from './components/AuthScreen'
import { DecksPage } from './components/DecksPage'
import { NoteEditorPage } from './components/NoteEditorPage'
import { NoteTypesPage } from './components/NoteTypesPage'
import {
  ensureDefaultBasicNoteType,
  fetchDecksWithCounts,
  fetchNoteTypes,
} from './lib/db'
import { getFsrsScheduler } from './lib/fsrs'
import { supabase } from './lib/supabase'
import type {
  AppTab,
  DeckWithCounts,
  EditingNoteTarget,
  NoteType,
} from './types/kioku'

const NAV_ITEMS: ReadonlyArray<{ id: AppTab; label: string }> = [
  { id: 'decks', label: 'Decks' },
  { id: 'add', label: 'Add Note' },
  { id: 'note-types', label: 'Note Types' },
]

function AuthenticatedApp({ session }: { session: Session }) {
  const userId = session.user.id

  const [activeTab, setActiveTab] = useState<AppTab>('decks')
  const [decks, setDecks] = useState<DeckWithCounts[]>([])
  const [noteTypes, setNoteTypes] = useState<NoteType[]>([])
  const [loadingData, setLoadingData] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)

  const [preferredDeckId, setPreferredDeckId] = useState<string | null>(null)
  const [editingTarget, setEditingTarget] = useState<EditingNoteTarget | null>(null)

  const refreshDecks = useCallback(async () => {
    const nextDecks = await fetchDecksWithCounts(userId)
    setDecks(nextDecks)
  }, [userId])

  const refreshNoteTypes = useCallback(async () => {
    const nextNoteTypes = await fetchNoteTypes(userId)
    setNoteTypes(nextNoteTypes)
  }, [userId])

  useEffect(() => {
    let cancelled = false

    // Pre-warm singleton FSRS scheduler in background.
    void getFsrsScheduler().catch(() => undefined)

    Promise.all([
      ensureDefaultBasicNoteType(userId),
      fetchDecksWithCounts(userId),
    ])
      .then(([loadedNoteTypes, loadedDecks]) => {
        if (!cancelled) {
          setNoteTypes(loadedNoteTypes)
          setDecks(loadedDecks)
          setLoadError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : 'Failed to load your Kioku data.',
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

  function handleAddNoteInDeck(deckId: string) {
    setEditingTarget(null)
    setPreferredDeckId(deckId)
    setActiveTab('add')
  }

  function handleEditNote(target: EditingNoteTarget) {
    setEditingTarget(target)
    setActiveTab('add')
  }

  function handleCancelEdit() {
    setEditingTarget(null)
    setActiveTab('decks')
  }

  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-600 text-sm font-semibold text-white shadow-2xs">
              記
            </div>
            <span className="text-lg font-bold tracking-tight text-slate-900">
              Kioku
            </span>
          </div>

          {/* Desktop navigation */}
          <nav aria-label="Primary" className="hidden items-center gap-1 sm:flex">
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectTab(item.id)}
                  className={`rounded-xl px-3 py-1.5 text-sm font-medium transition ${
                    isActive
                      ? 'bg-indigo-50 text-indigo-700'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  {item.id === 'add' && editingTarget ? 'Edit Note' : item.label}
                </button>
              )
            })}
          </nav>

          <div className="flex items-center gap-2">
            <span className="hidden max-w-[140px] truncate text-xs text-slate-500 md:inline">
              {session.user.email}
            </span>
            <button
              type="button"
              disabled={signingOut}
              onClick={handleSignOut}
              className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
            >
              {signingOut ? 'Logging out…' : 'Log Out'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-2xl px-4 pt-5 pb-24 sm:pb-10">
        {loadError && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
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
            onRefreshDecks={refreshDecks}
            onAddNoteInDeck={handleAddNoteInDeck}
            onEditNote={handleEditNote}
          />
        )}

        {activeTab === 'add' && (
          <NoteEditorPage
            key={
              editingTarget
                ? `edit-${editingTarget.cardId}`
                : `add-${preferredDeckId ?? 'default'}`
            }
            userId={userId}
            decks={decks}
            noteTypes={noteTypes}
            preferredDeckId={preferredDeckId}
            editingTarget={editingTarget}
            onSaved={refreshDecks}
            onCancelEdit={handleCancelEdit}
            onGoToDecks={() => handleSelectTab('decks')}
          />
        )}

        {activeTab === 'note-types' && (
          <NoteTypesPage
            userId={userId}
            noteTypes={noteTypes}
            loading={loadingData}
            onRefreshNoteTypes={refreshNoteTypes}
          />
        )}
      </main>

      {/* Mobile bottom navigation */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed inset-x-0 bottom-0 z-20 border-t border-slate-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-xs sm:hidden"
      >
        <div className="mx-auto grid max-w-2xl grid-cols-3">
          {NAV_ITEMS.map((item) => {
            const isActive = activeTab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectTab(item.id)}
                className={`flex flex-col items-center justify-center py-3 text-xs font-semibold transition ${
                  isActive
                    ? 'text-indigo-600'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <span>
                  {item.id === 'add' && editingTarget ? 'Edit Note' : item.label}
                </span>
                <span
                  className={`mt-1 h-1 w-6 rounded-full transition ${
                    isActive ? 'bg-indigo-600' : 'bg-transparent'
                  }`}
                />
              </button>
            )
          })}
        </div>
      </nav>
    </div>
  )
}

export default function App() {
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
      <div className="flex min-h-dvh items-center justify-center bg-slate-50 px-4">
        <div className="text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-600 text-base font-semibold text-white shadow-sm">
            記
          </div>
          <p className="text-sm font-medium text-slate-500">Loading Kioku…</p>
        </div>
      </div>
    )
  }

  if (!session) {
    return <AuthScreen />
  }

  return <AuthenticatedApp key={session.user.id} session={session} />
}
