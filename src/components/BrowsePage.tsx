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
import { useUndo } from '../contexts/UndoContext'
import {
  createDefaultBrowseViewState,
  readPersistedBrowseViewState,
  writePersistedBrowseViewState,
  type BrowseFlagFilter,
  type BrowseSortMode,
  type BrowseStatusChip,
} from '../lib/browseState'
import { formatInterval, getNextFourAmLocal } from '../lib/cardRenderer'
import {
  bulkChangeCardsDeck,
  bulkSetCardsBuriedUntil,
  bulkSetCardsFlag,
  bulkSetCardsSuspended,
  deleteCreatedNoteForUndo,
  duplicateNotesFromCards,
  fetchAllNotesForDuplicateDetection,
  fetchBrowseCards,
  redoCardsReset,
  redoNoteEditSnapshot,
  repositionNewCards,
  resetCards,
  restoreCardsBuriedSnapshots,
  restoreCardsDeckSnapshots,
  restoreCardsFlagSnapshots,
  restoreCardsNewPosSnapshots,
  restoreCardsScheduleSnapshots,
  restoreCardsSuspendedSnapshots,
  restoreDeletedNotesSnapshot,
  restoreNoteEditSnapshot,
  setCardsDueDate,
  snapshotNotesForDeletion,
  undoCardsReset,
} from '../lib/db'
import {
  formatHierarchicalDeckOptionLabel,
  getHierarchicalDeckOptions,
} from '../lib/deckTree'
import { deleteNotes } from '../lib/deleteService'
import {
  detectDuplicateNotes,
  type DuplicateNoteInput,
} from '../lib/duplicates'
import { formatFriendlyError } from '../lib/errors'
import {
  ACTIVE_CARD_FLAGS,
  CARD_FLAGS,
  parseFlagFilterToken,
} from '../lib/flags'
import {
  getNextStudyDayRollover,
  studyDayDiffInDays,
} from '../lib/fsrs'
import {
  getStudyDayWindow,
  isCardBuried,
  isCardDueForBrowse,
  isInterdayLearningCard,
} from '../lib/queueCounts'
import type {
  CardFlag,
  CardWithNote,
  DeckWithCounts,
  NoteType,
} from '../types/kioku'
import { EditNoteModal, type EditNoteSavedPayload } from './EditNoteModal'
import { EmptyCardsModal } from './EmptyCardsModal'
import {
  RepositionModal,
  type RepositionSubmitOptions,
} from './RepositionModal'
import {
  ResetCardModal,
  type ResetCardSubmitOptions,
} from './ResetCardModal'
import {
  SetDueDateModal,
  type SetDueDateSubmitOptions,
} from './SetDueDateModal'

interface BrowsePageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  onRefreshDecks: () => Promise<void>
  onAddNoteInDeck: (deckId: string) => void
  onNotify: (
    text: string,
    tone?: 'success' | 'info',
    options?: { canUndo?: boolean },
  ) => void
}

const LONG_PRESS_MS = 400
const LONG_PRESS_MOVE_LIMIT_PX = 10

function stripHtmlToPlainText(html: string): string {
  const cleaned = DOMPurify.sanitize(html, { ALLOWED_TAGS: [] })
  const doc = new DOMParser().parseFromString(cleaned, 'text/html')
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim()
}

type BrowseFsrsStateKind = 'new' | 'learning' | 'relearning' | 'review'

type BrowseSearchStateOp =
  | 'new'
  | 'learn'
  | 'review'
  | 'due'
  | 'suspended'
  | 'buried'
  | 'flagged'
  | 'dupe'

interface ParsedBrowseSearch {
  includeStates: Set<BrowseSearchStateOp>
  excludeStates: Set<BrowseSearchStateOp>
  includeFlags: Set<CardFlag>
  excludeFlags: Set<CardFlag>
  includeNoteTypes: string[]
  excludeNoteTypes: string[]
  includeTags: string[]
  excludeTags: string[]
  textTerms: string[]
}

const STATUS_CHIP_DEFS: ReadonlyArray<{ id: BrowseStatusChip; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'new', label: 'New' },
  { id: 'learning', label: 'Learning' },
  { id: 'review', label: 'Review' },
  { id: 'due', label: 'Due now' },
  { id: 'suspended', label: 'Suspended' },
  { id: 'buried', label: 'Buried' },
  { id: 'duplicates', label: 'Duplicates' },
]

function tokenizeBrowseQuery(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }

  if (current.length > 0) {
    tokens.push(current)
  }
  return tokens
}

function parseBrowseSearchQuery(raw: string): ParsedBrowseSearch {
  const parsed: ParsedBrowseSearch = {
    includeStates: new Set(),
    excludeStates: new Set(),
    includeFlags: new Set(),
    excludeFlags: new Set(),
    includeNoteTypes: [],
    excludeNoteTypes: [],
    includeTags: [],
    excludeTags: [],
    textTerms: [],
  }

  const trimmed = raw.trim()
  if (!trimmed) return parsed

  for (const token of tokenizeBrowseQuery(trimmed)) {
    const negated = token.startsWith('-') && token.length > 1
    const body = negated ? token.slice(1) : token
    const colonIdx = body.indexOf(':')

    if (colonIdx > 0) {
      const key = body.slice(0, colonIdx).toLowerCase()
      const val = body.slice(colonIdx + 1).trim().toLowerCase()

      if (key === 'is' && val) {
        const normalizedState =
          val === 'learning' || val === 'relearning'
            ? 'learn'
            : val === 'duplicate' || val === 'duplicates'
              ? 'dupe'
              : val
        if (
          normalizedState === 'new' ||
          normalizedState === 'learn' ||
          normalizedState === 'review' ||
          normalizedState === 'due' ||
          normalizedState === 'suspended' ||
          normalizedState === 'buried' ||
          normalizedState === 'flagged' ||
          normalizedState === 'dupe'
        ) {
          if (negated) parsed.excludeStates.add(normalizedState)
          else parsed.includeStates.add(normalizedState)
          continue
        }
      }

      if (key === 'flag' && val) {
        const parsedFlag = parseFlagFilterToken(val)
        if (parsedFlag !== null) {
          if (negated) parsed.excludeFlags.add(parsedFlag)
          else parsed.includeFlags.add(parsedFlag)
          continue
        }
      }

      if (key === 'note' && val) {
        if (negated) parsed.excludeNoteTypes.push(val)
        else parsed.includeNoteTypes.push(val)
        continue
      }

      if (key === 'tag' && val) {
        if (negated) parsed.excludeTags.push(val)
        else parsed.includeTags.push(val)
        continue
      }
    }

    parsed.textTerms.push(token.toLowerCase())
  }

  return parsed
}

function matchesNoteTag(noteTags: readonly string[], targetLower: string): boolean {
  for (const rawTag of noteTags) {
    const normalized = rawTag.trim().toLowerCase()
    if (normalized === targetLower || normalized.startsWith(`${targetLower}::`)) {
      return true
    }
  }
  return false
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function getStateSortRank(kind: BrowseFsrsStateKind): number {
  if (kind === 'new') return 0
  if (kind === 'learning') return 1
  if (kind === 'relearning') return 2
  return 3
}

interface BrowseCardScheduleBadge {
  stateKind: BrowseFsrsStateKind
  stateLabel: string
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
      stateLabel:
        typeof card.new_pos === 'number' ? `New #${card.new_pos}` : 'New',
      scheduleDetail: null,
      badgeClass:
        'border-queue-new/35 bg-queue-new/10 text-queue-new',
    }
  }

  const now = new Date(nowMs)
  const nextRolloverMs = getNextStudyDayRollover(now).getTime()
  const dueDate = resolveCardDueDate(card)

  if (stateKind === 'learning' || stateKind === 'relearning') {
    const stateLabel = stateKind === 'learning' ? 'Learning' : 'Relearning'
    const badgeClass =
      'border-queue-learn/35 bg-queue-learn/10 text-queue-learn'

    if (!dueDate) {
      return { stateKind, stateLabel, scheduleDetail: null, badgeClass }
    }

    if (isInterdayLearningCard(card, now)) {
      const dateStr = formatShortLocalDate(dueDate, now)
      if (dueDate.getTime() < nextRolloverMs) {
        return {
          stateKind,
          stateLabel,
          scheduleDetail:
            dueDate.getTime() <= nowMs
              ? `Due now (${dateStr})`
              : `Due today (${dateStr})`,
          badgeClass,
        }
      }
      const studyDays = Math.max(1, studyDayDiffInDays(now, dueDate))
      return {
        stateKind,
        stateLabel,
        scheduleDetail: `${dateStr} (in ${studyDays}d)`,
        badgeClass,
      }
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

  // Review state (4:00 AM local study-day rollover)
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
  if (dueDate.getTime() >= nextRolloverMs) {
    const studyDays = Math.max(1, studyDayDiffInDays(now, dueDate))
    return {
      stateKind: 'review',
      stateLabel: 'Review',
      scheduleDetail: `${dateStr} (in ${studyDays}d)`,
      badgeClass,
    }
  }

  return {
    stateKind: 'review',
    stateLabel: 'Review',
    scheduleDetail:
      dueDate.getTime() <= nowMs
        ? `Due now (${dateStr})`
        : `Due today (${dateStr})`,
    badgeClass,
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], .cm-editor, .cm-content, .kioku-code-editor',
    )
  ) {
    return true
  }
  return target instanceof HTMLElement && target.isContentEditable
}

export function BrowsePage({
  userId,
  decks,
  noteTypes,
  onRefreshDecks,
  onAddNoteInDeck,
  onNotify,
}: BrowsePageProps) {
  const { pushUndo, clearUndo, undoVersion } = useUndo()
  const [initialView] = useState(
    () =>
      readPersistedBrowseViewState(userId) ??
      createDefaultBrowseViewState('all'),
  )
  const [filterDeckId, setFilterDeckId] = useState<string | 'all'>(
    initialView.filterDeckId,
  )
  const [filterNoteTypeId, setFilterNoteTypeId] = useState<string | 'all'>(
    initialView.filterNoteTypeId,
  )
  const [filterFlag, setFilterFlag] = useState<BrowseFlagFilter>(
    initialView.filterFlag,
  )
  const [statusChip, setStatusChip] = useState<BrowseStatusChip>(
    initialView.statusChip,
  )
  const [sortMode, setSortMode] = useState<BrowseSortMode>(initialView.sortMode)
  const [sortExplicit, setSortExplicit] = useState<boolean>(
    initialView.sortExplicit ?? false,
  )
  const [searchQuery, setSearchQuery] = useState<string>(
    initialView.searchQuery,
  )
  const [reloadTick, setReloadTick] = useState(0)

  const [loadedState, setLoadedState] = useState<{
    deckScope: string
    cards: CardWithNote[]
    allNotes: DuplicateNoteInput[]
    loadedAtMs: number
    error: string | null
  } | null>(null)
  const [clockTickMs, setClockTickMs] = useState<number>(0)

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [anchorId, setAnchorId] = useState<string | null>(null)
  const [selectMode, setSelectMode] = useState(false)

  const [busy, setBusy] = useState(false)
  const [duplicatingNotes, setDuplicatingNotes] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [editingCard, setEditingCard] = useState<CardWithNote | null>(null)
  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [showChangeDeckModal, setShowChangeDeckModal] = useState(false)
  const [showEmptyCardsModal, setShowEmptyCardsModal] = useState(false)
  const [showSetDueDateModal, setShowSetDueDateModal] = useState(false)
  const [showRepositionModal, setShowRepositionModal] = useState(false)
  const [showResetModal, setShowResetModal] = useState(false)
  const [showFlagMenu, setShowFlagMenu] = useState(false)
  const [targetMoveDeckId, setTargetMoveDeckId] = useState<string>(decks[0]?.id ?? '')

  const flagMenuRef = useRef<HTMLDivElement>(null)
  const scrollYRef = useRef<number>(initialView.scrollY)
  const pendingInitialScrollRestoreRef = useRef<boolean>(
    initialView.scrollY > 0,
  )
  const editSavedScrollYRef = useRef<number>(0)
  const pushedEditHistoryRef = useRef<boolean>(false)
  const ignoringSyntheticPopRef = useRef<boolean>(false)
  const isMountedRef = useRef<boolean>(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const deckOptions = useMemo(() => getHierarchicalDeckOptions(decks), [decks])

  const longPressTimerRef = useRef<number | null>(null)
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null)
  const suppressNextClickUntilRef = useRef<number>(0)

  const effectiveFilterDeckId =
    filterDeckId === 'all' ||
    decks.length === 0 ||
    decks.some((d) => d.id === filterDeckId)
      ? filterDeckId
      : 'all'

  // Only show full-page loading placeholder on initial mount or deck-scope switch.
  // Refreshes from Edit/Undo/bulk actions keep the current card list mounted so
  // scroll position never collapses back to 0.
  const loading =
    loadedState === null || loadedState.deckScope !== effectiveFilterDeckId
  const allCards = useMemo(
    () =>
      loadedState && loadedState.deckScope === effectiveFilterDeckId
        ? loadedState.cards
        : [],
    [loadedState, effectiveFilterDeckId],
  )
  const allNotes = useMemo(
    () =>
      loadedState && loadedState.deckScope === effectiveFilterDeckId
        ? loadedState.allNotes
        : [],
    [loadedState, effectiveFilterDeckId],
  )
  const loadedAtMs =
    loadedState && loadedState.deckScope === effectiveFilterDeckId
      ? loadedState.loadedAtMs
      : 0
  const effectiveNowMs = Math.max(loadedAtMs, clockTickMs)
  const loadError =
    loadedState && loadedState.deckScope === effectiveFilterDeckId
      ? loadedState.error
      : null

  // Persist filters, sort order, search query, and scroll position in sessionStorage
  const persistCurrentViewState = useCallback(
    (scrollOverride?: number) => {
      const nextScroll =
        typeof scrollOverride === 'number'
          ? Math.max(0, Math.round(scrollOverride))
          : scrollYRef.current
      scrollYRef.current = nextScroll
      writePersistedBrowseViewState(userId, {
        filterDeckId: effectiveFilterDeckId,
        filterNoteTypeId,
        filterFlag,
        statusChip,
        sortMode,
        sortExplicit,
        searchQuery,
        scrollY: nextScroll,
      })
    },
    [
      userId,
      effectiveFilterDeckId,
      filterNoteTypeId,
      filterFlag,
      statusChip,
      sortMode,
      sortExplicit,
      searchQuery,
    ],
  )

  useEffect(() => {
    persistCurrentViewState()
  }, [persistCurrentViewState])

  // Track window scroll position passively while Browse is interactive (not while modal is open)
  useEffect(() => {
    if (loading || editingCard !== null) return
    let rafId: number | null = null

    function handleScroll() {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        persistCurrentViewState(window.scrollY)
      })
    }

    window.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', handleScroll)
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
      }
    }
  }, [loading, editingCard, persistCurrentViewState])

  // Restore persisted scroll position once initial cards finish rendering
  useEffect(() => {
    if (loading || !pendingInitialScrollRestoreRef.current) return
    pendingInitialScrollRestoreRef.current = false
    const targetY = scrollYRef.current
    if (targetY <= 0) return

    let raf2 = 0
    const raf1 = window.requestAnimationFrame(() => {
      window.scrollTo({ top: targetY, behavior: 'instant' })
      raf2 = window.requestAnimationFrame(() => {
        window.scrollTo({ top: targetY, behavior: 'instant' })
      })
    })
    return () => {
      window.cancelAnimationFrame(raf1)
      if (raf2) window.cancelAnimationFrame(raf2)
    }
  }, [loading])

  // Refresh relative countdown labels (`in 27m`, `Due now`) periodically while Browse stays open
  useEffect(() => {
    const timer = window.setInterval(() => {
      setClockTickMs(Date.now())
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    let cancelled = false

    Promise.all([
      fetchBrowseCards(userId, effectiveFilterDeckId, decks, noteTypes),
      fetchAllNotesForDuplicateDetection(userId),
    ])
      .then(([cards, notesForDuplicates]) => {
        if (!cancelled) {
          setLoadedState({
            deckScope: effectiveFilterDeckId,
            cards,
            allNotes: notesForDuplicates,
            loadedAtMs: Date.now(),
            error: null,
          })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadedState((prev) => ({
            deckScope: effectiveFilterDeckId,
            cards: prev?.deckScope === effectiveFilterDeckId ? prev.cards : [],
            allNotes:
              prev?.deckScope === effectiveFilterDeckId ? prev.allNotes : [],
            loadedAtMs: Date.now(),
            error: formatFriendlyError(err, 'Unable to load cards.'),
          }))
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId, effectiveFilterDeckId, decks, noteTypes, reloadTick, undoVersion])

  // Clean up any pending long-press timer on unmount
  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current)
      }
    }
  }, [])

  const duplicateInfo = useMemo(
    () => detectDuplicateNotes(allNotes, noteTypes),
    [allNotes, noteTypes],
  )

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
      const dueDate = resolveCardDueDate(card)
      const dueMs = dueDate ? dueDate.getTime() : null
      const isDueNow = isCardDueForBrowse(card, nowDate)
      const noteCreatedIso = card.note.created_at || card.created_at
      const noteCreatedMs = parseTimestampMs(noteCreatedIso)
      const isDuplicate = duplicateInfo.duplicateNoteIds.has(card.note_id)
      const duplicateGroupKey =
        duplicateInfo.groupKeyByNoteId.get(card.note_id) ?? ''
      const duplicateNormalizedFirstField =
        duplicateInfo.normalizedFirstFieldByNoteId.get(card.note_id) ?? ''

      return {
        card,
        primaryField,
        secondaryField,
        primaryText,
        secondaryText,
        isBuried,
        isDueNow,
        isDuplicate,
        duplicateGroupKey,
        duplicateNormalizedFirstField,
        dueMs,
        noteCreatedIso,
        noteCreatedMs,
        scheduleBadge,
      }
    })
  }, [allCards, effectiveNowMs, duplicateInfo])

  const deckNoteTypeOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>()
    for (const entry of cardDisplayList) {
      const id = entry.card.note.note_type_id
      const existing = map.get(id)
      if (existing) {
        existing.count += 1
      } else {
        map.set(id, { id, name: entry.card.noteTypeName, count: 1 })
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    )
  }, [cardDisplayList])

  const effectiveFilterNoteTypeId =
    filterNoteTypeId === 'all' ||
    deckNoteTypeOptions.some((opt) => opt.id === filterNoteTypeId)
      ? filterNoteTypeId
      : 'all'

  const parsedSearch = useMemo(
    () => parseBrowseSearchQuery(searchQuery),
    [searchQuery],
  )

  const flaggedTotalCount = useMemo(
    () => cardDisplayList.filter((entry) => entry.card.flag > 0).length,
    [cardDisplayList],
  )

  const isDuplicateGroupingActive =
    (statusChip === 'duplicates' || parsedSearch.includeStates.has('dupe')) &&
    !sortExplicit

  // Apply Note Type, Flag, and Search filters first so all status chip counts
  // (including Duplicates) consistently reflect active non-status filters.
  const entriesMatchingNonStatusFilters = useMemo(() => {
    const matchesStateOp = (
      entry: (typeof cardDisplayList)[number],
      op: BrowseSearchStateOp,
    ): boolean => {
      switch (op) {
        case 'new':
          return entry.scheduleBadge.stateKind === 'new'
        case 'learn':
          return (
            entry.scheduleBadge.stateKind === 'learning' ||
            entry.scheduleBadge.stateKind === 'relearning'
          )
        case 'review':
          return entry.scheduleBadge.stateKind === 'review'
        case 'due':
          return entry.isDueNow
        case 'suspended':
          return entry.card.suspended
        case 'buried':
          return entry.isBuried
        case 'flagged':
          return entry.card.flag > 0
        case 'dupe':
          return entry.isDuplicate
      }
    }

    return cardDisplayList.filter((entry) => {
      // 1. Note type & flag dropdowns
      if (
        effectiveFilterNoteTypeId !== 'all' &&
        entry.card.note.note_type_id !== effectiveFilterNoteTypeId
      ) {
        return false
      }

      if (filterFlag === 'flagged' && entry.card.flag === 0) {
        return false
      }
      if (
        typeof filterFlag === 'number' &&
        entry.card.flag !== filterFlag
      ) {
        return false
      }

      // 2. Anki-style search operators (`is:*`, `-is:*`, `flag:*`, `-flag:*`, `note:*`, `-note:*`)
      for (const op of parsedSearch.includeStates) {
        if (!matchesStateOp(entry, op)) return false
      }
      for (const op of parsedSearch.excludeStates) {
        if (matchesStateOp(entry, op)) return false
      }
      if (
        parsedSearch.includeFlags.size > 0 &&
        !parsedSearch.includeFlags.has(entry.card.flag)
      ) {
        return false
      }
      if (parsedSearch.excludeFlags.has(entry.card.flag)) {
        return false
      }

      const lowerNoteType = entry.card.noteTypeName.toLowerCase()
      if (
        parsedSearch.includeNoteTypes.length > 0 &&
        !parsedSearch.includeNoteTypes.some((target) =>
          lowerNoteType.includes(target),
        )
      ) {
        return false
      }
      if (
        parsedSearch.excludeNoteTypes.some((target) =>
          lowerNoteType.includes(target),
        )
      ) {
        return false
      }

      if (
        parsedSearch.includeTags.length > 0 &&
        !parsedSearch.includeTags.every((target) =>
          matchesNoteTag(entry.card.note.tags, target),
        )
      ) {
        return false
      }
      if (
        parsedSearch.excludeTags.some((target) =>
          matchesNoteTag(entry.card.note.tags, target),
        )
      ) {
        return false
      }

      // 3. Plain text search terms (all terms must match)
      if (parsedSearch.textTerms.length > 0) {
        const haystackPrimary = entry.primaryText.toLowerCase()
        const haystackSecondary = entry.secondaryText.toLowerCase()
        const haystackDeck = entry.card.deckName.toLowerCase()
        const haystackCardType = entry.card.cardTypeName.toLowerCase()
        const haystackTags = entry.card.note.tags.join(' ').toLowerCase()

        for (const term of parsedSearch.textTerms) {
          const matchesTerm =
            haystackPrimary.includes(term) ||
            haystackSecondary.includes(term) ||
            haystackDeck.includes(term) ||
            lowerNoteType.includes(term) ||
            haystackCardType.includes(term) ||
            haystackTags.includes(term) ||
            entry.scheduleBadge.stateKind === term ||
            (term === 'suspended' && entry.card.suspended) ||
            (term === 'buried' && entry.isBuried)
          if (!matchesTerm) return false
        }
      }

      return true
    })
  }, [
    cardDisplayList,
    effectiveFilterNoteTypeId,
    filterFlag,
    parsedSearch,
  ])

  const statusChipCounts = useMemo<Record<BrowseStatusChip, number>>(() => {
    const counts: Record<BrowseStatusChip, number> = {
      all: entriesMatchingNonStatusFilters.length,
      new: 0,
      learning: 0,
      review: 0,
      due: 0,
      suspended: 0,
      buried: 0,
      duplicates: 0,
    }
    for (const entry of entriesMatchingNonStatusFilters) {
      const kind = entry.scheduleBadge.stateKind
      if (kind === 'new') counts.new += 1
      else if (kind === 'learning' || kind === 'relearning') counts.learning += 1
      else if (kind === 'review') counts.review += 1
      if (entry.isDueNow) counts.due += 1
      if (entry.card.suspended) counts.suspended += 1
      if (entry.isBuried) counts.buried += 1
      if (entry.isDuplicate) counts.duplicates += 1
    }
    return counts
  }, [entriesMatchingNonStatusFilters])

  const visibleEntries = useMemo(() => {
    const filtered = entriesMatchingNonStatusFilters.filter((entry) => {
      if (statusChip === 'new' && entry.scheduleBadge.stateKind !== 'new') {
        return false
      }
      if (
        statusChip === 'learning' &&
        entry.scheduleBadge.stateKind !== 'learning' &&
        entry.scheduleBadge.stateKind !== 'relearning'
      ) {
        return false
      }
      if (statusChip === 'review' && entry.scheduleBadge.stateKind !== 'review') {
        return false
      }
      if (statusChip === 'due' && !entry.isDueNow) {
        return false
      }
      if (statusChip === 'suspended' && !entry.card.suspended) {
        return false
      }
      if (statusChip === 'buried' && !entry.isBuried) {
        return false
      }
      if (statusChip === 'duplicates' && !entry.isDuplicate) {
        return false
      }
      return true
    })

    // Deterministic sorting:
    //   Duplicates active (unless user explicitly overrode sort):
    //     note_type_id -> normalized first field -> note created ASC -> card.ord ASC -> card.id ASC
    //   Added (Oldest first): (note.created_at ?? card.created_at) ASC, card.ord ASC, card.id ASC
    //   Added (Newest first): (note.created_at ?? card.created_at) DESC, card.ord ASC, card.id ASC
    const compareCreatedAsc = (
      a: (typeof cardDisplayList)[number],
      b: (typeof cardDisplayList)[number],
    ): number => {
      if (a.noteCreatedMs !== b.noteCreatedMs) {
        return a.noteCreatedMs - b.noteCreatedMs
      }
      if (a.noteCreatedIso !== b.noteCreatedIso) {
        return a.noteCreatedIso.localeCompare(b.noteCreatedIso)
      }
      if (a.card.ord !== b.card.ord) return a.card.ord - b.card.ord
      return a.card.id.localeCompare(b.card.id)
    }

    const sorted = [...filtered]
    sorted.sort((a, b) => {
      if (isDuplicateGroupingActive) {
        const ntIdCmp = a.card.note.note_type_id.localeCompare(
          b.card.note.note_type_id,
        )
        if (ntIdCmp !== 0) return ntIdCmp
        if (a.duplicateNormalizedFirstField !== b.duplicateNormalizedFirstField) {
          const fieldCmp = a.duplicateNormalizedFirstField.localeCompare(
            b.duplicateNormalizedFirstField,
          )
          if (fieldCmp !== 0) return fieldCmp
          return a.duplicateNormalizedFirstField < b.duplicateNormalizedFirstField
            ? -1
            : 1
        }
        return compareCreatedAsc(a, b)
      }

      if (sortMode === 'added-asc') {
        return compareCreatedAsc(a, b)
      }

      if (sortMode === 'added-desc') {
        if (a.noteCreatedMs !== b.noteCreatedMs) {
          return b.noteCreatedMs - a.noteCreatedMs
        }
        if (a.noteCreatedIso !== b.noteCreatedIso) {
          return b.noteCreatedIso.localeCompare(a.noteCreatedIso)
        }
        if (a.card.ord !== b.card.ord) return a.card.ord - b.card.ord
        return a.card.id.localeCompare(b.card.id)
      }

      if (sortMode === 'note-type') {
        const ntCmp = a.card.noteTypeName.localeCompare(
          b.card.noteTypeName,
          undefined,
          { sensitivity: 'base' },
        )
        if (ntCmp !== 0) return ntCmp
        return compareCreatedAsc(a, b)
      }

      if (sortMode === 'due-asc') {
        const aIsNew = a.scheduleBadge.stateKind === 'new'
        const bIsNew = b.scheduleBadge.stateKind === 'new'
        if (aIsNew !== bIsNew) return aIsNew ? 1 : -1
        if (aIsNew && bIsNew) {
          const aPos = a.card.new_pos
          const bPos = b.card.new_pos
          if (aPos !== null && bPos !== null && aPos !== bPos) {
            return aPos - bPos
          }
          if ((aPos !== null) !== (bPos !== null)) {
            return aPos !== null ? -1 : 1
          }
          return compareCreatedAsc(a, b)
        }
        const aDue = a.dueMs ?? Number.POSITIVE_INFINITY
        const bDue = b.dueMs ?? Number.POSITIVE_INFINITY
        if (aDue !== bDue) return aDue - bDue
        return compareCreatedAsc(a, b)
      }

      // 'state': New -> Learning -> Relearning -> Review
      const rankDiff =
        getStateSortRank(a.scheduleBadge.stateKind) -
        getStateSortRank(b.scheduleBadge.stateKind)
      if (rankDiff !== 0) return rankDiff
      if (a.scheduleBadge.stateKind !== 'new') {
        const aDue = a.dueMs ?? Number.POSITIVE_INFINITY
        const bDue = b.dueMs ?? Number.POSITIVE_INFINITY
        if (aDue !== bDue) return aDue - bDue
      }
      return compareCreatedAsc(a, b)
    })

    return sorted
  }, [
    entriesMatchingNonStatusFilters,
    statusChip,
    isDuplicateGroupingActive,
    sortMode,
  ])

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
  const selectedNewEntries = useMemo(
    () =>
      activeSelectedEntries.filter(
        (entry) => entry.scheduleBadge.stateKind === 'new',
      ),
    [activeSelectedEntries],
  )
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

  const hasActiveFilters =
    effectiveFilterDeckId !== 'all' ||
    effectiveFilterNoteTypeId !== 'all' ||
    filterFlag !== 'all' ||
    statusChip !== 'all' ||
    searchQuery.trim().length > 0

  const handleClearFilters = useCallback(() => {
    setFilterDeckId('all')
    setFilterNoteTypeId('all')
    setFilterFlag('all')
    setStatusChip('all')
    setSortExplicit(false)
    setSearchQuery('')
    clearSelection()
    scrollYRef.current = 0
    writePersistedBrowseViewState(userId, {
      ...createDefaultBrowseViewState('all'),
      sortMode,
      sortExplicit: false,
    })
  }, [clearSelection, userId, sortMode])

  const restoreScrollPosition = useCallback((targetY: number) => {
    const safeY = Math.max(0, Math.round(targetY))
    window.requestAnimationFrame(() => {
      window.scrollTo({ top: safeY, behavior: 'instant' })
      window.requestAnimationFrame(() => {
        window.scrollTo({ top: safeY, behavior: 'instant' })
      })
    })
  }, [])

  const closeEditModal = useCallback(
    (fromPopState = false) => {
      const targetY = editSavedScrollYRef.current
      setEditingCard(null)
      if (!fromPopState && pushedEditHistoryRef.current) {
        pushedEditHistoryRef.current = false
        ignoringSyntheticPopRef.current = true
        window.history.back()
      } else {
        pushedEditHistoryRef.current = false
      }
      restoreScrollPosition(targetY)
    },
    [restoreScrollPosition],
  )

  const openEditModal = useCallback(
    (card: CardWithNote) => {
      const matchingNoteType = noteTypes.find(
        (nt) => nt.id === card.note.note_type_id,
      )
      if (!matchingNoteType) {
        setActionError('Unable to open editor: Note Type not found.')
        return
      }
      setActionError(null)
      const currentY = window.scrollY
      editSavedScrollYRef.current = currentY
      persistCurrentViewState(currentY)
      if (!pushedEditHistoryRef.current) {
        try {
          window.history.pushState(
            { ...(window.history.state ?? {}), kiokuBrowseEdit: true },
            '',
          )
          pushedEditHistoryRef.current = true
        } catch {
          pushedEditHistoryRef.current = false
        }
      }
      setEditingCard(card)
    },
    [noteTypes, persistCurrentViewState],
  )

  // Support Android PWA / browser Back button to close Edit Note overlay cleanly
  useEffect(() => {
    function handlePopState() {
      if (ignoringSyntheticPopRef.current) {
        ignoringSyntheticPopRef.current = false
        restoreScrollPosition(editSavedScrollYRef.current)
        return
      }
      if (pushedEditHistoryRef.current) {
        closeEditModal(true)
      }
    }

    window.addEventListener('popstate', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
    }
  }, [closeEditModal, restoreScrollPosition])

  const patchNoteInLoadedCards = useCallback(
    (noteId: string, fields: Record<string, string>, tags: string[]) => {
      setLoadedState((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          cards: prev.cards.map((c) =>
            c.note_id === noteId
              ? {
                  ...c,
                  note: {
                    ...c.note,
                    fields,
                    tags,
                  },
                }
              : c,
          ),
          allNotes: prev.allNotes.map((n) =>
            n.id === noteId
              ? {
                  ...n,
                  fields,
                }
              : n,
          ),
        }
      })
    },
    [],
  )

  const handleEditNoteSaved = useCallback(
    (payload: EditNoteSavedPayload) => {
      closeEditModal(false)
      patchNoteInLoadedCards(payload.noteId, payload.nextFields, payload.nextTags)

      pushUndo({
        label: 'Edit Note',
        undo: async () => {
          await restoreNoteEditSnapshot(userId, {
            noteId: payload.noteId,
            previousFields: payload.previousFields,
            previousTags: payload.previousTags,
            addedCardIds: payload.addedCardIds,
          })
          if (isMountedRef.current) {
            patchNoteInLoadedCards(
              payload.noteId,
              payload.previousFields,
              payload.previousTags,
            )
          }
        },
        redo: async () => {
          await redoNoteEditSnapshot(userId, {
            noteId: payload.noteId,
            nextFields: payload.nextFields,
            nextTags: payload.nextTags,
            addedCardRows: payload.addedCardRows,
          })
          if (isMountedRef.current) {
            patchNoteInLoadedCards(
              payload.noteId,
              payload.nextFields,
              payload.nextTags,
            )
          }
        },
      })

      if (payload.addedCount > 0) {
        setReloadTick((prev) => prev + 1)
        void onRefreshDecks()
      }

      if (payload.emptyCardCount > 0 && payload.addedCount > 0) {
        onNotify(
          `Note updated · +${payload.addedCount} new ${payload.addedCount === 1 ? 'card' : 'cards'} · ${payload.emptyCardCount} empty ${payload.emptyCardCount === 1 ? 'card' : 'cards'} (open Browse → Empty Cards to clean up)`,
          'info',
          { canUndo: true },
        )
      } else if (payload.emptyCardCount > 0) {
        onNotify(
          `Note updated · ${payload.emptyCardCount} empty ${payload.emptyCardCount === 1 ? 'card' : 'cards'} left (open Browse → Empty Cards to clean up)`,
          'info',
          { canUndo: true },
        )
      } else if (payload.addedCount > 0) {
        const overrideSuffix =
          payload.overriddenDeckNames.length > 0
            ? ` (override → ${payload.overriddenDeckNames.join(', ')})`
            : ''
        onNotify(
          `Note updated · Generated ${payload.addedCount} new ${payload.addedCount === 1 ? 'card' : 'cards'}${overrideSuffix}`,
          'success',
          { canUndo: true },
        )
      } else {
        onNotify('Note updated', 'success', { canUndo: true })
      }
    },
    [
      closeEditModal,
      patchNoteInLoadedCards,
      pushUndo,
      userId,
      onRefreshDecks,
      onNotify,
    ],
  )

  const selectAllVisible = useCallback(() => {
    setSelectedIds(new Set(visibleEntries.map((entry) => entry.card.id)))
    if (visibleEntries.length > 0) {
      setAnchorId(visibleEntries[0].card.id)
    }
  }, [visibleEntries])

  // Close bulk Set Flag popover on outside click or Escape
  useEffect(() => {
    if (!showFlagMenu) return

    function handleOutside(event: globalThis.MouseEvent | globalThis.TouchEvent) {
      const target = event.target as Node | null
      if (flagMenuRef.current && target && !flagMenuRef.current.contains(target)) {
        setShowFlagMenu(false)
      }
    }

    function handleEsc(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setShowFlagMenu(false)
      }
    }

    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('touchstart', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('touchstart', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [showFlagMenu])

  const refreshAfterBulkChange = useCallback(
    async (toastText: string, options?: { canUndo?: boolean }) => {
      setReloadTick((prev) => prev + 1)
      await onRefreshDecks()
      onNotify(toastText, 'info', options)
    },
    [onRefreshDecks, onNotify],
  )

  const handleBulkSetFlag = useCallback(
    async (flag: CardFlag) => {
      if (selectedCount === 0 || busy) return
      setShowFlagMenu(false)
      setActionError(null)
      setBusy(true)
      try {
        const snapshots = activeSelectedEntries.map((e) => ({
          id: e.card.id,
          flag: e.card.flag,
        }))
        const cardIds = snapshots.map((s) => s.id)
        await bulkSetCardsFlag(userId, cardIds, flag)
        pushUndo({
          label: 'Set Flag',
          undo: async () => {
            await restoreCardsFlagSnapshots(userId, snapshots)
          },
          redo: async () => {
            await bulkSetCardsFlag(userId, cardIds, flag)
          },
        })
        await refreshAfterBulkChange(
          flag === 0
            ? `Cleared flag on ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'}`
            : `Flagged ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'} ${CARD_FLAGS[flag].name}`,
          { canUndo: true },
        )
      } catch (err: unknown) {
        setActionError(
          formatFriendlyError(err, 'Unable to update flag for selected cards.'),
        )
      } finally {
        setBusy(false)
      }
    },
    [
      selectedCount,
      busy,
      activeSelectedEntries,
      userId,
      pushUndo,
      refreshAfterBulkChange,
    ],
  )

  // Desktop keyboard shortcuts: Ctrl/Cmd+A, Escape, Delete, Ctrl+0..7 (Flag), Ctrl+Shift+D (Due), Ctrl+Shift+S (Reposition), Ctrl+Alt+N (Reset)
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (
        editingCard !== null ||
        showEmptyCardsModal ||
        showSetDueDateModal ||
        showRepositionModal ||
        showResetModal
      ) {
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

      if (event.ctrlKey || event.metaKey) {
        if (
          event.altKey &&
          !event.shiftKey &&
          (event.key.toLowerCase() === 'n' || event.code === 'KeyN')
        ) {
          if (selectedCount > 0 && !busy) {
            event.preventDefault()
            setActionError(null)
            setShowResetModal(true)
          }
          return
        }

        if (event.altKey) {
          return
        }

        if (event.shiftKey && event.key.toLowerCase() === 'd') {
          if (selectedCount > 0 && !busy) {
            event.preventDefault()
            setActionError(null)
            setShowSetDueDateModal(true)
          }
          return
        }

        if (event.shiftKey && event.key.toLowerCase() === 's') {
          if (selectedNewEntries.length > 0 && !busy) {
            event.preventDefault()
            setActionError(null)
            setShowRepositionModal(true)
          }
          return
        }

        if (!event.shiftKey && event.key >= '0' && event.key <= '7') {
          if (selectedCount > 0 && !busy) {
            event.preventDefault()
            void handleBulkSetFlag(Number(event.key) as CardFlag)
          }
          return
        }

        if (!event.shiftKey && event.key.toLowerCase() === 'a') {
          if (visibleEntries.length > 0) {
            event.preventDefault()
            selectAllVisible()
          }
          return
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
    editingCard,
    showEmptyCardsModal,
    showSetDueDateModal,
    showRepositionModal,
    showResetModal,
    showDeleteModal,
    showChangeDeckModal,
    busy,
    visibleEntries.length,
    selectedCount,
    selectedNewEntries.length,
    selectMode,
    selectAllVisible,
    clearSelection,
    handleBulkSetFlag,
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

  async function handleConfirmSetDueDate(options: SetDueDateSubmitOptions) {
    if (selectedCount === 0) return
    const targetCards = activeSelectedEntries.map((e) => ({
      id: e.card.id,
      fsrs_state: e.card.fsrs_state,
      due: e.card.due,
    }))
    const { results, snapshots } = await setCardsDueDate(userId, targetCards, options)
    const afterSnapshots = results.map((r) => ({
      id: r.id,
      fsrs_state: r.fsrs_state,
      due: r.due,
    }))
    pushUndo({
      label: 'Set Due Date',
      undo: async () => {
        await restoreCardsScheduleSnapshots(userId, snapshots)
      },
      redo: async () => {
        await restoreCardsScheduleSnapshots(userId, afterSnapshots)
      },
    })
    const rangeLabel =
      options.minDays === options.maxDays
        ? options.minDays === 0
          ? 'today'
          : `${options.minDays} ${options.minDays === 1 ? 'day' : 'days'} from now`
        : `${options.minDays}–${options.maxDays} days from now`
    await refreshAfterBulkChange(
      `Rescheduled ${targetCards.length} ${targetCards.length === 1 ? 'card' : 'cards'} to ${rangeLabel}`,
      { canUndo: true },
    )
  }

  async function handleConfirmReposition(options: RepositionSubmitOptions) {
    if (selectedNewEntries.length === 0) return
    const newCards = selectedNewEntries.map((e) => ({
      id: e.card.id,
      new_pos: e.card.new_pos,
    }))
    const res = await repositionNewCards({
      userId,
      cards: newCards,
      startPosition: options.startPosition,
      step: options.step,
      randomize: options.randomize,
      shiftExisting: options.shiftExisting,
    })
    if (res.exceedsUndoCap) {
      clearUndo()
    } else {
      pushUndo({
        label: 'Reposition',
        undo: async () => {
          await restoreCardsNewPosSnapshots(userId, res.snapshots)
        },
        redo: async () => {
          await restoreCardsNewPosSnapshots(userId, res.afterSnapshots)
        },
      })
    }
    const shiftSuffix =
      res.shiftedCount > 0 ? ` · shifted ${res.shiftedCount} existing` : ''
    await refreshAfterBulkChange(
      `Repositioned ${res.repositionedCount} New ${res.repositionedCount === 1 ? 'card' : 'cards'} from #${options.startPosition}${shiftSuffix}`,
      res.exceedsUndoCap ? undefined : { canUndo: true },
    )
  }

  async function handleConfirmReset(options: ResetCardSubmitOptions) {
    if (selectedCount === 0) return
    const targetCards = activeSelectedEntries.map((e) => ({
      id: e.card.id,
      fsrs_state: e.card.fsrs_state,
      due: e.card.due,
      buried_until: e.card.buried_until,
      buried_until_date: e.card.buried_until_date ?? null,
      new_pos: e.card.new_pos,
    }))
    const res = await resetCards(userId, targetCards, options)
    if (res.exceedsUndoCap) {
      clearUndo()
    } else {
      pushUndo({
        label: 'Reset',
        undo: async () => {
          await undoCardsReset(
            userId,
            res.beforeSnapshots,
            res.manualResetRevlogs,
          )
        },
        redo: async () => {
          await redoCardsReset(
            userId,
            res.afterSnapshots,
            res.manualResetRevlogs,
          )
        },
      })
    }
    await refreshAfterBulkChange(
      `Reset ${res.resetCount} ${res.resetCount === 1 ? 'card' : 'cards'} to New`,
      res.exceedsUndoCap ? undefined : { canUndo: true },
    )
  }

  async function handleBulkSuspend(suspend: boolean) {
    if (selectedCount === 0 || busy) return
    setActionError(null)
    setBusy(true)
    try {
      const snapshots = activeSelectedEntries.map((e) => ({
        id: e.card.id,
        suspended: e.card.suspended,
      }))
      const cardIds = snapshots.map((s) => s.id)
      await bulkSetCardsSuspended(userId, cardIds, suspend)
      pushUndo({
        label: suspend ? 'Suspend' : 'Unsuspend',
        undo: async () => {
          await restoreCardsSuspendedSnapshots(userId, snapshots)
        },
        redo: async () => {
          await bulkSetCardsSuspended(userId, cardIds, suspend)
        },
      })
      await refreshAfterBulkChange(
        `${suspend ? 'Suspended' : 'Unsuspended'} ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'}`,
        { canUndo: true },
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
      const snapshots = activeSelectedEntries.map((e) => ({
        id: e.card.id,
        buried_until: e.card.buried_until,
        buried_until_date: e.card.buried_until_date ?? null,
      }))
      const cardIds = snapshots.map((s) => s.id)
      const until = bury ? getNextFourAmLocal(new Date()) : null
      const afterBuriedUntil = until ? until.toISOString() : null
      const afterBuriedDate = bury
        ? getStudyDayWindow().studyDate
        : null
      const afterSnapshots = cardIds.map((id) => ({
        id,
        buried_until: afterBuriedUntil,
        buried_until_date: afterBuriedDate,
      }))
      await bulkSetCardsBuriedUntil(userId, cardIds, until)
      pushUndo({
        label: bury ? 'Bury' : 'Unbury',
        undo: async () => {
          await restoreCardsBuriedSnapshots(userId, snapshots)
        },
        redo: async () => {
          await restoreCardsBuriedSnapshots(userId, afterSnapshots)
        },
      })
      await refreshAfterBulkChange(
        bury
          ? `Buried ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'} until 4:00 AM`
          : `Unburied ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'}`,
        { canUndo: true },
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
      const snapshots = activeSelectedEntries.map((e) => ({
        id: e.card.id,
        deck_id: e.card.deck_id,
      }))
      const cardIds = snapshots.map((s) => s.id)
      await bulkChangeCardsDeck(userId, cardIds, destinationDeckId)
      pushUndo({
        label: 'Move Cards',
        deckId: destinationDeckId,
        undo: async () => {
          await restoreCardsDeckSnapshots(userId, snapshots)
        },
        redo: async () => {
          await bulkChangeCardsDeck(userId, cardIds, destinationDeckId)
        },
      })
      const targetName =
        decks.find((d) => d.id === destinationDeckId)?.name ?? 'deck'
      setShowChangeDeckModal(false)
      clearSelection()
      await refreshAfterBulkChange(
        `Moved ${cardIds.length} ${cardIds.length === 1 ? 'card' : 'cards'} to "${targetName}"`,
        { canUndo: true },
      )
    } catch (err: unknown) {
      setActionError(
        formatFriendlyError(err, 'Unable to change deck for selected cards.'),
      )
    } finally {
      setBusy(false)
    }
  }

  async function handleBulkDuplicateNotes() {
    if (selectedCount === 0 || busy || duplicatingNotes) return
    setActionError(null)
    setDuplicatingNotes(true)
    try {
      const selectedCards = activeSelectedEntries.map((e) => e.card)
      const res = await duplicateNotesFromCards(
        userId,
        selectedCards,
        noteTypes,
        decks,
      )
      if (res.duplicatedNoteCount === 0) {
        setActionError('Unable to find the Note Type for the selected cards.')
        return
      }
      pushUndo({
        label:
          res.duplicatedNoteCount === 1 ? 'Duplicate Note' : 'Duplicate Notes',
        deckId: selectedCards[0]?.deck_id,
        undo: async () => {
          for (const noteId of res.createdNoteIds) {
            await deleteCreatedNoteForUndo(userId, noteId)
          }
        },
        redo: async () => {
          await restoreDeletedNotesSnapshot(userId, res.createdSnapshot)
        },
      })
      const cardWord = res.createdCardCount === 1 ? 'card' : 'cards'
      const overrideSuffix =
        res.overriddenDeckNames.length > 0
          ? ` (override → ${res.overriddenDeckNames.join(', ')})`
          : ''
      const noteLabel =
        res.duplicatedNoteCount === 1
          ? 'Duplicated note'
          : `Duplicated ${res.duplicatedNoteCount} notes`
      await refreshAfterBulkChange(
        `${noteLabel} · ${res.createdCardCount} ${cardWord} created${overrideSuffix}`,
        { canUndo: true },
      )
    } catch (err: unknown) {
      setActionError(formatFriendlyError(err, 'Unable to duplicate selected notes.'))
    } finally {
      setDuplicatingNotes(false)
    }
  }

  async function handleConfirmBulkDeleteNotes() {
    if (selectedUniqueNoteIds.length === 0 || busy) return
    setActionError(null)
    setBusy(true)
    try {
      const noteIdsToDelete = [...selectedUniqueNoteIds]
      const noteCount = noteIdsToDelete.length
      const snapshot = await snapshotNotesForDeletion(userId, noteIdsToDelete)
      await deleteNotes(userId, noteIdsToDelete)
      pushUndo({
        label: 'Delete Note',
        undo: async () => {
          await restoreDeletedNotesSnapshot(userId, snapshot)
        },
        redo: async () => {
          await deleteNotes(userId, noteIdsToDelete)
        },
      })
      setShowDeleteModal(false)
      clearSelection()
      await refreshAfterBulkChange(
        `Deleted ${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`,
        { canUndo: true },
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
      <div className="space-y-2.5 rounded-md border border-border bg-surface p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[200px_1fr]">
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
            placeholder="Search cards or filters (is:new, is:dupe, flag:red, tag:jlpt, note:Recall)…"
            aria-label="Search cards"
            className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
          />
        </div>

        {/* Quick Status Filter Chips + Note Type & Sort Dropdowns */}
        <div className="flex flex-col gap-2 border-t border-border/70 pt-2.5 lg:flex-row lg:items-center lg:justify-between">
          <div
            role="group"
            aria-label="Filter cards by status"
            className="flex flex-wrap items-center gap-1.5"
          >
            {STATUS_CHIP_DEFS.map((chip) => {
              const active = statusChip === chip.id
              const count = statusChipCounts[chip.id]
              return (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setStatusChip(chip.id)
                    if (chip.id === 'duplicates') {
                      setSortExplicit(false)
                    }
                  }}
                  className={`inline-flex min-h-[32px] items-center gap-1.5 rounded-sm border px-2.5 text-xs font-medium transition-colors sm:min-h-[28px] ${
                    active
                      ? 'border-accent/60 bg-accent/10 text-accent'
                      : 'border-border bg-bg text-text-muted hover:bg-surface-subtle hover:text-text'
                  }`}
                >
                  <span>{chip.label}</span>
                  <span
                    className={`tabular-nums text-[11px] ${
                      active ? 'text-accent/90' : 'text-text-muted/80'
                    }`}
                  >
                    {count}
                  </span>
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by flag"
              value={String(filterFlag)}
              onChange={(e) => {
                const raw = e.target.value
                if (raw === 'all' || raw === 'flagged') {
                  setFilterFlag(raw)
                } else {
                  setFilterFlag(Number(raw) as CardFlag)
                }
              }}
              className="min-h-[38px] flex-1 rounded-md border border-border bg-bg px-2.5 text-xs text-text focus:border-accent focus:outline-none sm:min-h-[32px] sm:flex-initial"
            >
              <option value="all">All flags</option>
              <option value="flagged">Flagged ({flaggedTotalCount})</option>
              <option value="0">No flag</option>
              {ACTIVE_CARD_FLAGS.map((flagMeta) => (
                <option key={flagMeta.value} value={String(flagMeta.value)}>
                  {flagMeta.name} ({flagMeta.value})
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by note type"
              value={effectiveFilterNoteTypeId}
              onChange={(e) => setFilterNoteTypeId(e.target.value)}
              className="min-h-[38px] flex-1 rounded-md border border-border bg-bg px-2.5 text-xs text-text focus:border-accent focus:outline-none sm:min-h-[32px] sm:flex-initial"
            >
              <option value="all">
                All note types ({cardDisplayList.length})
              </option>
              {deckNoteTypeOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.name} ({opt.count})
                </option>
              ))}
            </select>

            <select
              aria-label="Sort cards"
              value={isDuplicateGroupingActive ? 'duplicates-group' : sortMode}
              onChange={(e) => {
                const next = e.target.value
                if (next === 'duplicates-group') return
                setSortMode(next as BrowseSortMode)
                setSortExplicit(true)
              }}
              className="min-h-[38px] flex-1 rounded-md border border-border bg-bg px-2.5 text-xs text-text focus:border-accent focus:outline-none sm:min-h-[32px] sm:flex-initial"
            >
              {isDuplicateGroupingActive && (
                <option value="duplicates-group">Duplicates (Grouped)</option>
              )}
              <option value="added-asc">Added (Oldest first)</option>
              <option value="added-desc">Added (Newest first)</option>
              <option value="note-type">Note type (A–Z)</option>
              <option value="due-asc">Due (Soonest first)</option>
              <option value="state">State (New → Learning → Review)</option>
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleClearFilters}
                className="min-h-[38px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[32px]"
              >
                Clear filters
              </button>
            )}
          </div>
        </div>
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
            {/* Set Flag popover (0-7) */}
            <div ref={flagMenuRef} className="relative">
              <button
                type="button"
                disabled={busy}
                aria-haspopup="menu"
                aria-expanded={showFlagMenu}
                onClick={() => setShowFlagMenu((prev) => !prev)}
                className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
              >
                Set Flag
              </button>

              {showFlagMenu && (
                <div
                  role="menu"
                  aria-label="Choose flag color"
                  className="absolute left-0 z-20 mt-1.5 w-44 overflow-hidden rounded-md border border-border bg-surface py-1 text-text sm:right-0 sm:left-auto"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleBulkSetFlag(0)}
                    className="flex min-h-[36px] w-full items-center justify-between px-3 text-left text-xs text-text transition-colors hover:bg-surface-subtle"
                  >
                    <span className="flex items-center gap-2">
                      <span className="inline-block h-3 w-3 rounded-full border border-border bg-bg" />
                      <span>Clear Flag</span>
                    </span>
                    <span className="font-mono text-[10px] text-text-muted">
                      0
                    </span>
                  </button>
                  {ACTIVE_CARD_FLAGS.map((flagMeta) => (
                    <button
                      key={flagMeta.value}
                      type="button"
                      role="menuitem"
                      onClick={() => void handleBulkSetFlag(flagMeta.value)}
                      className="flex min-h-[36px] w-full items-center justify-between px-3 text-left text-xs text-text transition-colors hover:bg-surface-subtle"
                    >
                      <span className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={`inline-block h-3 w-3 rounded-full ${flagMeta.dotClass}`}
                        />
                        <span>{flagMeta.name}</span>
                      </span>
                      <span className="font-mono text-[10px] text-text-muted">
                        {flagMeta.value}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={busy}
              title="Set Due Date (Ctrl+Shift+D)"
              onClick={() => {
                setActionError(null)
                setShowSetDueDateModal(true)
              }}
              className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
            >
              Set Due Date
            </button>

            <button
              type="button"
              disabled={busy}
              title="Reset to New (Ctrl+Alt+N)"
              onClick={() => {
                setActionError(null)
                setShowResetModal(true)
              }}
              className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
            >
              Reset
            </button>

            <button
              type="button"
              disabled={busy || selectedNewEntries.length === 0}
              title={
                selectedNewEntries.length > 0
                  ? 'Reposition selected New cards (Ctrl+Shift+S)'
                  : 'Select at least one New card to reposition'
              }
              onClick={() => {
                setActionError(null)
                setShowRepositionModal(true)
              }}
              className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-40"
            >
              Reposition…
            </button>

            <button
              type="button"
              disabled={busy || duplicatingNotes}
              title={`Duplicate ${selectedUniqueNoteIds.length} selected ${selectedUniqueNoteIds.length === 1 ? 'note' : 'notes'}`}
              onClick={() => void handleBulkDuplicateNotes()}
              className="min-h-[36px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
            >
              {duplicatingNotes ? 'Duplicating…' : 'Duplicate'}
            </button>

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
          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleClearFilters}
              className="mt-4 min-h-[40px] rounded-md border border-border bg-bg px-4 text-xs font-medium text-text transition-colors hover:bg-surface-subtle"
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between px-0.5 text-[11px] text-text-muted">
            <span className="tabular-nums">
              {visibleEntries.length === allCards.length
                ? `${visibleEntries.length} ${visibleEntries.length === 1 ? 'card' : 'cards'}`
                : `${visibleEntries.length} of ${allCards.length} cards`}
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
                          {card.flag > 0 && (
                            <span
                              title={`${CARD_FLAGS[card.flag].name} flag`}
                              aria-label={`${CARD_FLAGS[card.flag].name} flag`}
                              className={`inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5 font-medium ${CARD_FLAGS[card.flag].badgeClass}`}
                            >
                              <span
                                aria-hidden="true"
                                className={`h-2 w-2 rounded-full ${CARD_FLAGS[card.flag].dotClass}`}
                              />
                              <span>{CARD_FLAGS[card.flag].name}</span>
                            </span>
                          )}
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
                          {card.note.tags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded-xs border border-border/80 bg-bg px-1.5 py-0.5 text-text-muted"
                            >
                              #{tag}
                            </span>
                          ))}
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

                    <div className="flex shrink-0 items-center">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          openEditModal(card)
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

      {/* Edit Note Modal (preserves Browse mount, filters, sort, and scroll) */}
      {editingCard &&
        (() => {
          const editingNoteType = noteTypes.find(
            (nt) => nt.id === editingCard.note.note_type_id,
          )
          if (!editingNoteType) return null
          return (
            <EditNoteModal
              userId={userId}
              note={editingCard.note}
              noteType={editingNoteType}
              allDecks={decks}
              onSaved={handleEditNoteSaved}
              onClose={() => closeEditModal(false)}
              onNotify={onNotify}
            />
          )
        })()}

      {/* Set Due Date Modal */}
      {showSetDueDateModal && selectedCount > 0 && (
        <SetDueDateModal
          cardCount={selectedCount}
          newCardCount={selectedNewEntries.length}
          onConfirm={handleConfirmSetDueDate}
          onClose={() => setShowSetDueDateModal(false)}
        />
      )}

      {/* Reposition New Cards Modal */}
      {showRepositionModal && selectedNewEntries.length > 0 && (
        <RepositionModal
          userId={userId}
          newCardCount={selectedNewEntries.length}
          ignoredNonNewCount={selectedCount - selectedNewEntries.length}
          onConfirm={handleConfirmReposition}
          onClose={() => setShowRepositionModal(false)}
        />
      )}

      {/* Reset Cards Modal */}
      {showResetModal && selectedCount > 0 && (
        <ResetCardModal
          cardCount={selectedCount}
          onConfirm={handleConfirmReset}
          onClose={() => setShowResetModal(false)}
        />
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
