import DOMPurify from 'dompurify'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type TouchEvent,
} from 'react'
import { State } from 'ts-fsrs'
import { formatInterval, getNextFourAmLocal } from '../lib/cardRenderer'
import {
  bulkChangeCardsDeck,
  bulkSetCardsBuriedUntil,
  bulkSetCardsSuspended,
  duplicateNoteFromCard,
  fetchBrowseCards,
} from '../lib/db'
import {
  formatHierarchicalDeckOptionLabel,
  getHierarchicalDeckOptions,
} from '../lib/deckTree'
import { deleteNotes } from '../lib/deleteService'
import { formatFriendlyError } from '../lib/errors'
import { isCardBuried } from '../lib/queueCounts'
import type {
  CardWithNote,
  DeckWithCounts,
  EditingNoteTarget,
  NoteType,
} from '../types/kioku'
import { EmptyCardsModal } from './EmptyCardsModal'

interface BrowsePageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  initialDeckId: string | 'all'
  onRefreshDecks: () => Promise<void>
  onAddNoteInDeck: (deckId: string) => void
  onEditNote: (target: EditingNoteTarget) => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

const LONG_PRESS_MS = 400
const LONG_PRESS_MOVE_LIMIT_PX = 10

function stripHtmlToPlainText(html: string): string {
  const cleaned = DOMPurify.sanitize(html, { ALLOWED_TAGS: [] })
  const doc = new DOMParser().parseFromString(cleaned, 'text/html')
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim()
}

type BrowseFsrsStateKind = 'new' | 'learning' | 'relearning' | 'review'

interface BrowseCardScheduleBadge {
  stateKind: BrowseFsrsStateKind
  stateLabel: 'New' | 'Learning' | 'Relearning' | 'Review'
  scheduleDetail: string | null
  badgeClass: string
}

function isSameLocalCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

function formatLocalClockTime(date: Date): string {
  return date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })
}

function formatShortLocalDate(date: Date, now: Date): string {
  const daysApart = Math.abs(date.getTime() - now.getTime()) / 86_400_000
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(daysApart > 300 ? { year: 'numeric' } : {}),
  })
}

function resolveCardFsrsStateKind(card: CardWithNote): BrowseFsrsStateKind {
  const fsrs = card.fsrs_state
  if (fsrs.state === State.New) return 'new'
  if (fsrs.state === State.Learning) return 'learning'
  if (fsrs.state === State.Relearning) return 'relearning'
  if (fsrs.state === State.Review) return 'review'
  if (fsrs.scheduleStatus === 'new') return 'new'
  if (fsrs.scheduleStatus === 'learning') return 'learning'
  if (fsrs.scheduleStatus === 'review') return 'review'
  return 'new'
}

function resolveCardDueDate(card: CardWithNote): Date | null {
  const fromFsrs = card.fsrs_state.dueAt
  if (fromFsrs instanceof Date && !Number.isNaN(fromFsrs.getTime())) {
    return fromFsrs
  }
  const parsed = new Date(card.due)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * Formats an Anki-style state + next-show badge from the card's real hydrated
 * FSRS state and due timestamp in the user's local timezone.
 */
function buildCardScheduleBadge(
  card: CardWithNote,
  nowMs: number,
): BrowseCardScheduleBadge {
  const stateKind = resolveCardFsrsStateKind(card)

  if (stateKind === 'new') {
    return {
      stateKind: 'new',
      stateLabel: 'New',
      scheduleDetail: null,
      badgeClass:
        'border-queue-new/35 bg-queue-new/10 text-queue-new',
    }
  }

  const now = new Date(nowMs)
  const dueDate = resolveCardDueDate(card)

  if (stateKind === 'learning' || stateKind === 'relearning') {
    const stateLabel = stateKind === 'learning' ? 'Learning' : 'Relearning'
    const badgeClass =
      'border-queue-learn/35 bg-queue-learn/10 text-queue-learn'

    if (!dueDate) {
      return { stateKind, stateLabel, scheduleDetail: null, badgeClass }
    }

    const clockStr = formatLocalClockTime(dueDate)
    const timestampLabel = isSameLocalCalendarDay(dueDate, now)
      ? clockStr
      : `${formatShortLocalDate(dueDate, now)}, ${clockStr}`

    const scheduleDetail =
      dueDate.getTime() > nowMs
        ? `in ${formatInterval(now, dueDate)} (${timestampLabel})`
        : `Due now (${timestampLabel})`

    return { stateKind, stateLabel, scheduleDetail, badgeClass }
  }

  // Review state
  const badgeClass =
    'border-queue-review/35 bg-queue-review/10 text-queue-review'

  if (!dueDate) {
    return {
      stateKind: 'review',
      stateLabel: 'Review',
      scheduleDetail: null,
      badgeClass,
    }
  }

  const dateStr = formatShortLocalDate(dueDate, now)
  if (dueDate.getTime() > nowMs) {
    const clockStr = formatLocalClockTime(dueDate)
    return {
      stateKind: 'review',
      stateLabel: 'Review',
      scheduleDetail: `${dateStr}, ${clockStr} (in ${formatInterval(now, dueDate)})`,
      badgeClass,
    }
  }

  return {
    stateKind: 'review',
    stateLabel: 'Review',
    scheduleDetail: `Due now (${dateStr})`,
    badgeClass,
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  )
}

export function BrowsePage({
  userId,
  decks,
  noteTypes,
  initialDeckId,
  onRefreshDecks,
  onAddNoteInDeck,
  onEditNote,
  onNotify,
}: BrowsePageProps) {
  const [filterDeckId, setFilterDeckId] = useState<string | 'all'>(initialDeckId)
  const [searchQuery, setSearchQuery] = useState('')
  const [reloadTick, setReloadTick] = useState(0)

  const [loadedState, setLoadedState] = useState<{
    scopeKey: string
    cards: CardWithNote[]
    loadedAtMs: number
    error: string | null
  } | null>(null)
  const [clockTickMs, setClockTickMs] = useState<number>(0)

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [anchorId, setAnchorId] = useState<string | null>(null)
  const [selectMode, setSelectMode] = useState(false)

  const [busy, setBusy] = useState(false)
  const [duplicatingCardId, setDuplicatingCardId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [showChangeDeckModal, setShowChangeDeckModal] = useState(false)
  const [showEmptyCardsModal, setShowEmptyCardsModal] = useState(false)
  const [targetMoveDeckId, setTargetMoveDeckId] = useState<string>(decks[0]?.id ?? '')

  const deckOptions = useMemo(() => getHierarchicalDeckOptions(decks), [decks])

  const longPressTimerRef = useRef<number | null>(null)
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null)
  const suppressNextClickUntilRef = useRef<number>(0)

  const effectiveFilterDeckId =
    filterDeckId === 'all' || decks.some((d) => d.id === filterDeckId)
      ? filterDeckId
      : 'all'

  const scopeKey = `${effectiveFilterDeckId}:${reloadTick}`
  const loading = loadedState?.scopeKey !== scopeKey
  const allCards = useMemo(
    () => (loadedState?.scopeKey === scopeKey ? loadedState.cards : []),
    [loadedState, scopeKey],
  )
  const loadedAtMs =
    loadedState?.scopeKey === scopeKey ? loadedState.loadedAtMs : 0
  const effectiveNowMs = Math.max(loadedAtMs, clockTickMs)
  const loadError =
    loadedState?.scopeKey === scopeKey ? loadedState.error : null

  // Refresh relative countdown labels (`in 27m`, `Due now`) periodically while Browse stays open
  useEffect(() => {
    const timer = window.setInterval(() => {
      setClockTickMs(Date.now())
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    let cancelled = false

    fetchBrowseCards(userId, effectiveFilterDeckId, decks, noteTypes)
      .then((cards) => {
        if (!cancelled) {
          setLoadedState({
            scopeKey,
            cards,
            loadedAtMs: Date.now(),
            error: null,
          })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadedState({
            scopeKey,
            cards: [],
            loadedAtMs: Date.now(),
            error: formatFriendlyError(err, 'Unable to load cards.'),
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId, effectiveFilterDeckId, decks, noteTypes, scopeKey])

  // Clean up any pending long-press timer on unmount
  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current)
      }
    }
  }, [])

  const cardDisplayList = useMemo(() => {
    const nowDate = new Date(effectiveNowMs)
    return allCards.map((card) => {
      const primaryField = card.noteTypeFields[0]
      const secondaryField = card.noteTypeFields[1]
      const primaryText = primaryField
        ? stripHtmlToPlainText(card.note.fields[primaryField] ?? '')
        : ''
      const secondaryText = secondaryField
        ? stripHtmlToPlainText(card.note.fields[secondaryField] ?? '')
        : ''
      const isBuried = isCardBuried(card, nowDate)
      const scheduleBadge = buildCardScheduleBadge(card, effectiveNowMs)

      return {
        card,
        primaryField,
        secondaryField,
        primaryText,
        secondaryText,
        isBuried,
        scheduleBadge,
      }
    })
  }, [allCards, effectiveNowMs])

  const visibleEntries = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) return cardDisplayList

    return cardDisplayList.filter((entry) => {
      return (
        entry.primaryText.toLowerCase().includes(query) ||
        entry.secondaryText.toLowerCase().includes(query) ||
        entry.card.deckName.toLowerCase().includes(query) ||
        entry.card.noteTypeName.toLowerCase().includes(query) ||
        entry.card.cardTypeName.toLowerCase().includes(query) ||
        entry.scheduleBadge.stateKind === query ||
        (query === 'suspended' && entry.card.suspended) ||
        (query === 'buried' && entry.isBuried)
      )
    })
  }, [cardDisplayList, searchQuery])

  // Intersect selection with currently visible rows so bulk actions always match what is shown
  const visibleIdSet = useMemo(
    () => new Set(visibleEntries.map((entry) => entry.card.id)),
    [visibleEntries],
  )

  const activeSelectedEntries = useMemo(
    () => visibleEntries.filter((entry) => selectedIds.has(entry.card.id)),
    [visibleEntries, selectedIds],
  )

  const selectedCount = activeSelectedEntries.length
  const selectedUniqueNoteIds = useMemo(
    () => Array.from(new Set(activeSelectedEntries.map((e) => e.card.note_id))),
    [activeSelectedEntries],
  )

  const anySelectedSuspended = activeSelectedEntries.some(
    (e) => e.card.suspended,
  )
  const anySelectedUnsuspended = activeSelectedEntries.some(
    (e) => !e.card.suspended,
  )
  const anySelectedBuried = activeSelectedEntries.some((e) => e.isBuried)
  const anySelectedUnburied = activeSelectedEntries.some((e) => !e.isBuried)

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set())
    setAnchorId(null)
    setSelectMode(false)
  }, [])

  const selectAllVisible = useCallback(() => {
    setSelectedIds(new Set(visibleEntries.map((entry) => entry.card.id)))
    if (visibleEntries.length > 0) {
      setAnchorId(visibleEntries[0].card.id)
    }
  }, [visibleEntries])

  // Desktop keyboard shortcuts: Ctrl/Cmd+A, Escape, Delete / Ctrl+Delete
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (showEmptyCardsModal) {
        return
      }
      if (showDeleteModal || showChangeDeckModal) {
        if (event.key === 'Escape' && !busy) {
          setShowDeleteModal(false)
          setShowChangeDeckModal(false)
        }
        return
      }

      if (isEditableTarget(event.target)) {
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        if (visibleEntries.length > 0) {
          event.preventDefault()
          selectAllVisible()
        }
        return
      }

      if (event.key === 'Escape') {
        if (selectedCount > 0 || selectMode) {
          event.preventDefault()
          clearSelection()
        }
        return
      }

      if (event.key === 'Delete' && selectedCount > 0 && !busy) {
        event.preventDefault()
        setActionError(null)
        setShowDeleteModal(true)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [
    showEmptyCardsModal,
    showDeleteModal,
    showChangeDeckModal,
    busy,
    visibleEntries.length,
    selectedCount,
    selectMode,
    selectAllVisible,
    clearSelection,
  ])

  function toggleSingleId(cardId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(cardId)) {
        next.delete(cardId)
      } else {
        next.add(cardId)
      }
      return next
    })
    setAnchorId(cardId)
  }

  function handleRowClick(
    event: MouseEvent<HTMLLIElement>,
    cardId: string,
    rowIndex: number,
  ) {
    if (Date.now() < suppressNextClickUntilRef.current) {
      return
    }

    // Shift + Click: select contiguous range from anchor to clicked row
    if (event.shiftKey && anchorId && visibleIdSet.has(anchorId)) {
      const anchorIndex = visibleEntries.findIndex(
        (entry) => entry.card.id === anchorId,
      )
      if (anchorIndex !== -1) {
        const start = Math.min(anchorIndex, rowIndex)
        const end = Math.max(anchorIndex, rowIndex)
        const next = event.ctrlKey || event.metaKey ? new Set(selectedIds) : new Set<string>()
        for (let i = start; i <= end; i += 1) {
          next.add(visibleEntries[i].card.id)
        }
        setSelectedIds(next)
        return
      }
    }

    // Ctrl/Cmd + Click OR active mobile Select mode: toggle row without clearing others
    if (event.ctrlKey || event.metaKey || selectMode) {
      toggleSingleId(cardId)
      return
    }

    // Plain desktop Click: select only that row and set anchor
    setSelectedIds(new Set([cardId]))
    setAnchorId(cardId)
  }

  function clearLongPressTimer() {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  function handleRowTouchStart(event: TouchEvent<HTMLLIElement>, cardId: string) {
    if (event.touches.length !== 1) return
    const touch = event.touches[0]
    touchOriginRef.current = { x: touch.clientX, y: touch.clientY }

    clearLongPressTimer()
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null
      suppressNextClickUntilRef.current = Date.now() + 600
      setSelectMode(true)
      setSelectedIds((prev) => {
        const next = new Set(prev)
        next.add(cardId)
        return next
      })
      setAnchorId(cardId)
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(12)
      }
    }, LONG_PRESS_MS)
  }

  function handleRowTouchMove(event: TouchEvent<HTMLLIElement>) {
    const origin = touchOriginRef.current
    if (!origin || event.touches.length !== 1) return
    const touch = event.touches[0]
    if (
      Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) >
      LONG_PRESS_MOVE_LIMIT_PX
    ) {
      clearLongPressTimer()
    }
  }

  function handleRowTouchEnd() {
    clearLongPressTimer()
    touchOriginRef.current = null
  }

  async function refreshAfterBulkChange(toastText: string) {
    setReloadTick((prev) => prev + 1)
    await onRefreshDecks()
    onNotify(toastText, 'info')
  }

  async function handleBulkSuspend(suspend: boolean) {
    if (selectedCount === 0 || busy) return
    setActionError(null)
    setBusy(true)
    try {
      const cardIds = activeSelectedEntries.map((e) => e.card.id)
      await bulkSetCardsSuspended(userId, cardIds, suspend)
      await refreshAfterBulkChange(
        `${suspend ? 'Suspended' : 'Unsuspended'} ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'}`,
      )
    } catch (err: unknown) {
      setActionError(
        formatFriendlyError(
          err,
          `Unable to ${suspend ? 'suspend' : 'unsuspend'} selected cards.`,
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  async function handleBulkBury(bury: boolean) {
    if (selectedCount === 0 || busy) return
    setActionError(null)
    setBusy(true)
    try {
      const cardIds = activeSelectedEntries.map((e) => e.card.id)
      const until = bury ? getNextFourAmLocal(new Date()) : null
      await bulkSetCardsBuriedUntil(userId, cardIds, until)
      await refreshAfterBulkChange(
        bury
          ? `Buried ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'} until 4:00 AM`
          : `Unburied ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'}`,
      )
    } catch (err: unknown) {
      setActionError(
        formatFriendlyError(
          err,
          `Unable to ${bury ? 'bury' : 'unbury'} selected cards.`,
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  async function handleBulkChangeDeck() {
    const destinationDeckId = decks.some((d) => d.id === targetMoveDeckId)
      ? targetMoveDeckId
      : (decks[0]?.id ?? '')
    if (!destinationDeckId || selectedCount === 0 || busy) return

    setActionError(null)
    setBusy(true)
    try {
      const cardIds = activeSelectedEntries.map((e) => e.card.id)
      await bulkChangeCardsDeck(userId, cardIds, destinationDeckId)
      const targetName =
        decks.find((d) => d.id === destinationDeckId)?.name ?? 'deck'
      setShowChangeDeckModal(false)
      clearSelection()
      await refreshAfterBulkChange(
        `Moved ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'} to "${targetName}"`,
      )
    } catch (err: unknown) {
      setActionError(
        formatFriendlyError(err, 'Unable to change deck for selected cards.'),
      )
    } finally {
      setBusy(false)
    }
  }

  async function handleDuplicateNote(card: CardWithNote) {
    if (busy || duplicatingCardId) return
    const noteType = noteTypes.find((nt) => nt.id === card.note.note_type_id)
    if (!noteType) {
      setActionError('Unable to find the Note Type for this card.')
      return
    }
    setActionError(null)
    setDuplicatingCardId(card.id)
    try {
      const res = await duplicateNoteFromCard(userId, card, noteType, decks)
      const cardWord = res.createdCount === 1 ? 'card' : 'cards'
      const overrideSuffix =
        res.overriddenDeckNames.length > 0
          ? ` (override → ${res.overriddenDeckNames.join(', ')})`
          : ''
      await refreshAfterBulkChange(
        `Duplicated note · ${res.createdCount} ${cardWord} created${overrideSuffix}`,
      )
    } catch (err: unknown) {
      setActionError(formatFriendlyError(err, 'Unable to duplicate note.'))
    } finally {
      setDuplicatingCardId(null)
    }
  }

  async function handleConfirmBulkDeleteNotes() {
    if (selectedUniqueNoteIds.length === 0 || busy) return
    setActionError(null)
    setBusy(true)
    try {
      const noteCount = selectedUniqueNoteIds.length
      await deleteNotes(userId, selectedUniqueNoteIds)
      setShowDeleteModal(false)
      clearSelection()
      await refreshAfterBulkChange(
        `Deleted ${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`,
      )
    } catch (err: unknown) {
      setActionError(
        formatFriendlyError(err, 'Unable to delete selected notes.'),
      )
    } finally {
      setBusy(false)
    }
  }

  const effectiveMoveDeckId = decks.some((d) => d.id === targetMoveDeckId)
    ? targetMoveDeckId
    : (decks[0]?.id ?? '')

  return (
    <section className="space-y-4">
      {/* Page Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
            Browse
          </h1>
          <span className="text-xs tracking-wider text-text-muted">ブラウズ</span>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => setShowEmptyCardsModal(true)}
            className="min-h-[44px] rounded-md border border-border bg-surface px-3 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px]"
          >
            Empty Cards
          </button>

          <button
            type="button"
            aria-pressed={selectMode}
            onClick={() => {
              setSelectMode((prev) => {
                const next = !prev
                if (!next) {
                  setSelectedIds(new Set())
                  setAnchorId(null)
                }
                return next
              })
            }}
            className={`min-h-[44px] rounded-md border px-3 text-xs font-medium transition-colors sm:min-h-[36px] ${
              selectMode
                ? 'border-accent bg-accent text-[#FCFBF8]'
                : 'border-border bg-surface text-text-muted hover:bg-surface-subtle hover:text-text'
            }`}
          >
            {selectMode ? 'Done Selecting' : 'Select'}
          </button>

          {effectiveFilterDeckId !== 'all' && (
            <button
              type="button"
              onClick={() => onAddNoteInDeck(effectiveFilterDeckId)}
              className="min-h-[44px] rounded-md bg-accent px-3.5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[36px]"
            >
              + Add Note
            </button>
          )}
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="grid grid-cols-1 gap-2 rounded-md border border-border bg-surface p-3 sm:grid-cols-[200px_1fr]">
        <select
          aria-label="Filter by deck"
          value={effectiveFilterDeckId}
          onChange={(e) => {
            setFilterDeckId(e.target.value)
            clearSelection()
          }}
          className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
        >
          <option value="all">All Decks</option>
          {deckOptions.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {formatHierarchicalDeckOptionLabel(opt)}
            </option>
          ))}
        </select>

        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search cards, note types, or status (new, learning, review, suspended, buried)…"
          aria-label="Search cards"
          className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
        />
      </div>

      {/* Sticky Bulk Action Bar (shown when 1+ rows selected) */}
      {selectedCount > 0 && (
        <div
          role="region"
          aria-label="Bulk card actions"
          className="sticky top-14 z-10 flex flex-wrap items-center justify-between gap-2 rounded-md border border-accent/50 bg-surface px-3.5 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold tabular-nums text-text">
              {selectedCount} selected
            </span>
            <button
              type="button"
              onClick={selectAllVisible}
              className="min-h-[34px] rounded-sm px-2 font-medium text-text-muted hover:bg-surface-subtle hover:text-text"
            >
              Select All ({visibleEntries.length})
            </button>
            <button
              type="button"
              onClick={clearSelection}
              className="min-h-[34px] rounded-sm px-2 font-medium text-text-muted hover:bg-surface-subtle hover:text-text"
            >
              Clear
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {selectedCount === 1 && (
              <button
                type="button"
                disabled={busy || duplicatingCardId !== null}
                onClick={() =>
                  void handleDuplicateNote(activeSelectedEntries[0].card)
                }
                className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
              >
                {duplicatingCardId ? 'Duplicating…' : 'Duplicate Note'}
              </button>
            )}

            {decks.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setActionError(null)
                  setShowChangeDeckModal(true)
                }}
                className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
              >
                Change Deck
              </button>
            )}

            {anySelectedUnsuspended && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBulkSuspend(true)}
                className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
              >
                Suspend
              </button>
            )}

            {anySelectedSuspended && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBulkSuspend(false)}
                className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
              >
                Unsuspend
              </button>
            )}

            {anySelectedUnburied && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBulkBury(true)}
                className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
              >
                Bury
              </button>
            )}

            {anySelectedBuried && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBulkBury(false)}
                className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
              >
                Unbury
              </button>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setActionError(null)
                setShowDeleteModal(true)
              }}
              className="min-h-[36px] rounded-md bg-stamp px-3 text-xs font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              Delete Notes
            </button>
          </div>
        </div>
      )}

      {(loadError || actionError) && (
        <div
          role="alert"
          className="rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
        >
          {actionError ?? loadError}
        </div>
      )}

      {/* Card List */}
      {loading ? (
        <div className="rounded-md border border-border bg-surface p-10 text-center text-sm text-text-muted">
          Loading cards…
        </div>
      ) : visibleEntries.length === 0 ? (
        <div className="rounded-md border border-border bg-surface px-6 py-10 text-center">
          <p className="font-serif text-base font-medium text-text">
            {allCards.length === 0 ? 'No cards here yet' : 'No matching cards'}
          </p>
          <p className="mt-1.5 text-sm text-text-muted">
            {allCards.length === 0
              ? 'Add notes or import a text file to populate your collection.'
              : 'Try clearing or adjusting your search filter.'}
          </p>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between px-0.5 text-[11px] text-text-muted">
            <span>
              {visibleEntries.length}{' '}
              {visibleEntries.length === 1 ? 'card' : 'cards'}
            </span>
            <span className="hidden sm:inline">
              Click select · Shift+Click range · Ctrl+Click toggle · Ctrl+A all · Del delete
            </span>
            <span className="sm:hidden">Long-press a card to multi-select</span>
          </div>

          <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-surface select-none">
            {visibleEntries.map((entry, index) => {
              const {
                card,
                primaryField,
                secondaryField,
                primaryText,
                secondaryText,
                isBuried,
                scheduleBadge,
              } = entry
              const isSelected = selectedIds.has(card.id)

              return (
                <li
                  key={card.id}
                  onMouseDown={(event) => {
                    if (event.shiftKey) {
                      event.preventDefault()
                    }
                  }}
                  onClick={(event) => handleRowClick(event, card.id, index)}
                  onTouchStart={(event) => handleRowTouchStart(event, card.id)}
                  onTouchMove={handleRowTouchMove}
                  onTouchEnd={handleRowTouchEnd}
                  onTouchCancel={handleRowTouchEnd}
                  aria-selected={isSelected}
                  className={`cursor-pointer border-l-2 px-3.5 py-3 transition-colors sm:px-4 ${
                    isSelected
                      ? 'border-l-accent bg-accent/10'
                      : 'border-l-transparent hover:bg-surface-subtle/40'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      {(selectMode || selectedCount > 0) && (
                        <input
                          type="checkbox"
                          checked={isSelected}
                          aria-label={`Select card ${primaryText || card.id}`}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggleSingleId(card.id)}
                          className="mt-1 h-4 w-4 shrink-0 accent-accent"
                        />
                      )}

                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                          <span className="rounded-xs border border-border bg-bg px-1.5 py-0.5 font-medium text-text">
                            {card.deckName}
                          </span>
                          <span className="rounded-xs border border-border bg-surface-subtle px-1.5 py-0.5 font-medium text-text-muted">
                            {card.noteTypeName} · {card.cardTypeName}
                          </span>
                          <span
                            className={`rounded-xs border px-1.5 py-0.5 font-medium tabular-nums ${scheduleBadge.badgeClass}`}
                          >
                            {scheduleBadge.stateLabel}
                            {scheduleBadge.scheduleDetail
                              ? ` · ${scheduleBadge.scheduleDetail}`
                              : ''}
                          </span>
                          {card.suspended && (
                            <span className="rounded-xs border border-stamp/35 bg-stamp/10 px-1.5 py-0.5 font-medium text-stamp">
                              Suspended
                            </span>
                          )}
                          {isBuried && (
                            <span className="rounded-xs border border-rating-hard/40 bg-rating-hard/10 px-1.5 py-0.5 font-medium text-rating-hard">
                              Buried
                            </span>
                          )}
                        </div>

                        <p className="truncate text-sm font-medium text-text">
                          {primaryText || (
                            <span className="font-normal italic text-text-muted">
                              (Empty {primaryField ?? 'field'})
                            </span>
                          )}
                        </p>
                        {secondaryField && (
                          <p className="mt-0.5 truncate text-xs text-text-muted">
                            {secondaryText || '(Empty)'}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={duplicatingCardId === card.id || busy}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleDuplicateNote(card)
                        }}
                        title="Duplicate this note into new cards"
                        className="min-h-[38px] shrink-0 rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-45 sm:min-h-[32px]"
                      >
                        {duplicatingCardId === card.id ? '…' : 'Duplicate'}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          onEditNote({
                            noteId: card.note.id,
                            noteTypeId: card.note.note_type_id,
                            fields: card.note.fields,
                            tags: card.note.tags,
                          })
                        }}
                        className="min-h-[38px] shrink-0 rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[32px]"
                      >
                        Edit
                      </button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}

      {/* Change Deck Modal */}
      {showChangeDeckModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="change-deck-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) {
              setShowChangeDeckModal(false)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-sm rounded-md border border-border bg-surface p-5 text-text">
            <h2
              id="change-deck-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Change Deck
            </h2>
            <p className="mt-1.5 text-xs text-text-muted">
              Move {selectedCount} selected {selectedCount === 1 ? 'card' : 'cards'} to:
            </p>

            <select
              aria-label="Destination deck"
              value={effectiveMoveDeckId}
              onChange={(e) => setTargetMoveDeckId(e.target.value)}
              className="mt-4 min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
            >
              {deckOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {formatHierarchicalDeckOptionLabel(opt)}
                </option>
              ))}
            </select>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setShowChangeDeckModal(false)}
                className="min-h-[40px] rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy || !effectiveMoveDeckId}
                onClick={() => void handleBulkChangeDeck()}
                className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {busy ? 'Moving…' : 'Move Cards'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Notes Confirmation Modal */}
      {showDeleteModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-notes-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) {
              setShowDeleteModal(false)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-md rounded-md border border-border bg-surface p-6 text-text">
            <h2
              id="delete-notes-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Delete {selectedUniqueNoteIds.length}{' '}
              {selectedUniqueNoteIds.length === 1 ? 'Note' : 'Notes'}
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-text-muted">
              Permanently delete{' '}
              <strong className="font-medium text-text">
                {selectedUniqueNoteIds.length}{' '}
                {selectedUniqueNoteIds.length === 1 ? 'note' : 'notes'}
              </strong>{' '}
              and all associated cards? Your decks and review history will remain
              untouched.
            </p>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setShowDeleteModal(false)}
                className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleConfirmBulkDeleteNotes()}
                className="min-h-[44px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
              >
                {busy ? 'Deleting…' : 'Delete Notes'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Empty Cards Modal */}
      {showEmptyCardsModal && (
        <EmptyCardsModal
          userId={userId}
          decks={decks}
          noteTypes={noteTypes}
          onClose={() => setShowEmptyCardsModal(false)}
          onChanged={async () => {
            setReloadTick((prev) => prev + 1)
            await onRefreshDecks()
          }}
          onNotify={onNotify}
        />
      )}
    </section>
  )
}
