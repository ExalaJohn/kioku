import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { Rating, State, type Grade } from 'ts-fsrs'
import { useUndo } from '../contexts/UndoContext'
import {
  getCardTypeName,
  renderAnkiCardSides,
} from '../lib/ankiTemplates'
import {
  buildCardThemeCss,
  buildPersistentStudyFrameSrcDoc,
  formatInterval,
  getNextFourAmLocal,
} from '../lib/cardRenderer'
import {
  addTagToNote,
  bulkSetCardsFlag,
  buryCard,
  burySiblingCards,
  countCardsForNote,
  fetchDueStudyCards,
  fetchUpcomingReviewLoadByDate,
  redoCardReviewSnapshot,
  redoCardsReset,
  redoNoteEditSnapshot,
  resetCards,
  restoreCardReviewSnapshot,
  restoreCardsBuriedSnapshots,
  restoreCardsFlagSnapshots,
  restoreCardsScheduleSnapshots,
  restoreCardsSuspendedSnapshots,
  restoreDeletedNotesSnapshot,
  restoreNoteEditSnapshot,
  saveCardReview,
  setCardsDueDate,
  snapshotNotesForDeletion,
  suspendCard,
  undoCardsReset,
} from '../lib/db'
import {
  DEFAULT_AUTO_ADVANCE,
  DEFAULT_EASY_DAYS,
  DEFAULT_PRESET_VALUES,
  fetchResolvedDeckContext,
  type ResolvedDeckOptions,
} from '../lib/deckOptions'
import { getSubtreeDeckIds } from '../lib/deckTree'
import { deleteNotes } from '../lib/deleteService'
import { formatFriendlyError } from '../lib/errors'
import { ACTIVE_CARD_FLAGS, CARD_FLAGS } from '../lib/flags'
import {
  buildFontFaceCss,
  loadDriveFontBuffers,
  rewriteRelativeFontUrls,
  type DriveFontBuffer,
} from '../lib/fontCss'
import {
  getFsrsScheduler,
  getNextStudyDayRollover,
  getSchedulerForOptions,
  previewCardWithOptions,
  reviewCardWithOptions,
  type KiokuScheduler,
} from '../lib/fsrs'
import {
  findMediaRecordInMap,
  getMediaBlob,
  loadUserMediaMap,
  resolveCardMedia,
  resolveImageDataUrls,
} from '../lib/mediaStore'
import {
  classifyCardQueue,
  computeQueueCounts,
  getStudyDayWindow,
  readFsrsBucketKind,
} from '../lib/queueCounts'
import {
  buildStudyQueue,
  pickNextReadyCardIndex,
} from '../lib/studyQueue'
import {
  computeRecentVelocityX,
  computeVisualDragOffset,
  EDGE_DEADZONE_PX,
  hasActiveTextSelection,
  isEditableActiveElement,
  isEditableTouchTarget,
  isHorizontalSwipeTriggered,
  isInteractiveTouchTarget,
  pushRecentTouchSample,
  resolveAxisLock,
  SWIPE_FEEDBACK_START_PX,
  SWIPE_THRESHOLD_PX,
  TAP_MAX_DISTANCE_PX,
  TAP_MAX_DURATION_MS,
  TWO_FINGER_MAX_DISTANCE_PX,
  TWO_FINGER_MAX_DURATION_MS,
  useIsTouchPrimary,
  type StudyGesture,
  type TouchAxisLock,
  type TouchVelocitySample,
} from '../lib/touchGestures'
import type {
  CardFlag,
  DeckWithCounts,
  StudyCard,
  StudyCommand,
  UserFont,
} from '../types/kioku'
import { ControlsGuideModal } from './ControlsGuideModal'
import { DeckOptionsModal } from './DeckOptionsModal'
import { EditNoteModal, type EditNoteSavedPayload } from './EditNoteModal'
import { QueueCounters } from './QueueCounters'
import {
  ResetCardModal,
  type ResetCardSubmitOptions,
} from './ResetCardModal'
import {
  SetDueDateModal,
  type SetDueDateSubmitOptions,
} from './SetDueDateModal'

interface StudyScreenProps {
  userId: string
  deck: DeckWithCounts
  allDecks: DeckWithCounts[]
  userFonts: UserFont[]
  isDark: boolean
  simpleGradingMode: boolean
  touchGesturesEnabled: boolean
  onTouchGesturesEnabledChange: (enabled: boolean) => void
  onToggleTheme: () => void
  onRefreshDecks: () => Promise<void>
  onBrowseDeck: (deckId: string) => void
  onExit: () => void
  onNotify: (
    text: string,
    tone?: 'success' | 'info',
    options?: { canUndo?: boolean },
  ) => void
}

type PreviewIntervals = Record<Grade, string>

interface DragFeedbackState {
  scope: string
  dx: number
  thresholdMet: boolean
  active: boolean
}

const IDLE_DRAG_FEEDBACK: DragFeedbackState = {
  scope: '',
  dx: 0,
  thresholdMet: false,
  active: false,
}

interface OuterSingleTouchState {
  id: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  startTime: number
  samples: TouchVelocitySample[]
  interactive: boolean
  editable: boolean
  editableFocusedAtStart: boolean
  hadSelectionAtStart: boolean
  inDeadzone: boolean
  axisLock: TouchAxisLock
  maxDist: number
}

interface OuterTwoFingerTouchState {
  startTime: number
  starts: Map<number, { x: number; y: number }>
  maxTouches: number
  invalid: boolean
}

const ALL_RATING_BUTTONS: ReadonlyArray<{
  command: 'rate-again' | 'rate-hard' | 'rate-good' | 'rate-easy'
  grade: Grade
  label: string
  shortcut: string
  accentBarClass: string
  textClass: string
  borderHoverClass: string
}> = [
  {
    command: 'rate-again',
    grade: Rating.Again,
    label: 'Again',
    shortcut: '1',
    accentBarClass: 'bg-rating-again',
    textClass: 'text-rating-again',
    borderHoverClass: 'hover:border-rating-again/60',
  },
  {
    command: 'rate-hard',
    grade: Rating.Hard,
    label: 'Hard',
    shortcut: '2',
    accentBarClass: 'bg-rating-hard',
    textClass: 'text-rating-hard',
    borderHoverClass: 'hover:border-rating-hard/60',
  },
  {
    command: 'rate-good',
    grade: Rating.Good,
    label: 'Good',
    shortcut: '3',
    accentBarClass: 'bg-rating-good',
    textClass: 'text-rating-good',
    borderHoverClass: 'hover:border-rating-good/60',
  },
  {
    command: 'rate-easy',
    grade: Rating.Easy,
    label: 'Easy',
    shortcut: '4',
    accentBarClass: 'bg-rating-easy',
    textClass: 'text-rating-easy',
    borderHoverClass: 'hover:border-rating-easy/60',
  },
]

function buildFallbackOptions(
  deckId: string,
  deckName: string,
  studyDate: string,
): ResolvedDeckOptions {
  return {
    ...DEFAULT_PRESET_VALUES,
    auto_advance: { ...DEFAULT_AUTO_ADVANCE },
    easy_days: { ...DEFAULT_EASY_DAYS },
    deckId,
    deckName,
    presetId: '',
    presetName: 'Default',
    studyDate,
    newLimit: DEFAULT_PRESET_VALUES.new_cards_per_day,
    reviewLimit: DEFAULT_PRESET_VALUES.max_reviews_per_day,
    desiredRetention: DEFAULT_PRESET_VALUES.desired_retention,
  }
}

function formatTimerMmSs(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function formatLocalDateYmd(date: Date): string {
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

function shouldTriggerLeech(lapses: number, threshold: number): boolean {
  if (threshold <= 0 || lapses < threshold) return false
  if (lapses === threshold) return true
  const step = Math.max(1, Math.floor(threshold / 2))
  return (lapses - threshold) % step === 0
}

interface ResolvedCardMediaState {
  cardId: string
  frontHtml: string
  backHtml: string
  frontImageFilenames: string[]
  backImageFilenames: string[]
  frontSounds: string[]
  backSounds: string[]
}

interface ResolvedCardImagesState {
  cardId: string
  front: Record<string, string>
  back: Record<string, string>
}

function getNewBackSounds(
  frontSounds: readonly string[],
  backSounds: readonly string[],
): string[] {
  if (backSounds.length === 0) return []
  if (
    frontSounds.length > 0 &&
    backSounds.length >= frontSounds.length &&
    frontSounds.every((sound, idx) => backSounds[idx] === sound)
  ) {
    return backSounds.slice(frontSounds.length)
  }
  return [...backSounds]
}

function hasPotentialMedia(html: string): boolean {
  return /\[sound:/i.test(html) || /<img\b/i.test(html)
}

function isEditableElement(target: EventTarget | null): boolean {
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

function promoteReadyCard(queue: StudyCard[], now: Date): StudyCard[] {
  const readyIdx = pickNextReadyCardIndex(queue, now)
  if (readyIdx <= 0) return queue
  const next = [...queue]
  const [promoted] = next.splice(readyIdx, 1)
  next.unshift(promoted)
  return next
}

export function StudyScreen({
  userId,
  deck,
  allDecks,
  userFonts,
  isDark,
  simpleGradingMode,
  touchGesturesEnabled,
  onTouchGesturesEnabledChange,
  onToggleTheme,
  onRefreshDecks,
  onBrowseDeck,
  onExit,
  onNotify,
}: StudyScreenProps) {
  const isTouchPrimary = useIsTouchPrimary()
  const {
    pushUndo,
    performUndo,
    performRedo,
    canUndo: canGlobalUndo,
    topUndoLabel,
    canRedo,
    topRedoLabel,
    isBusy: isHistoryBusy,
    registerLocalUndoHandler,
  } = useUndo()

  const [queue, setQueue] = useState<StudyCard[]>([])
  const [countsAnchor, setCountsAnchor] = useState<Date>(() => new Date())
  const [studyDate, setStudyDate] = useState<string>(
    () => getStudyDayWindow().studyDate,
  )
  const [defaultScheduler, setDefaultScheduler] = useState<KiokuScheduler | null>(
    null,
  )
  const [optionsByDeckId, setOptionsByDeckId] = useState<
    Map<string, ResolvedDeckOptions>
  >(() => new Map())
  const [schedulersByDeckId, setSchedulersByDeckId] = useState<
    Map<string, KiokuScheduler>
  >(() => new Map())
  const [sessionReloadTick, setSessionReloadTick] = useState(0)
  const [noteEditRev, setNoteEditRev] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [isFlipped, setIsFlipped] = useState(false)
  const [submittedTypedAnswer, setSubmittedTypedAnswer] = useState('')
  const [previewIntervals, setPreviewIntervals] =
    useState<PreviewIntervals | null>(null)
  const [reviewedCount, setReviewedCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [dragFeedback, setDragFeedback] =
    useState<DragFeedbackState>(IDLE_DRAG_FEEDBACK)
  const [undoFlashText, setUndoFlashText] = useState<string | null>(null)
  const [showControlsGuide, setShowControlsGuide] = useState(false)
  const [showMoreMenu, setShowMoreMenu] = useState(false)
  const [showEditNoteModal, setShowEditNoteModal] = useState(false)
  const [showSetDueDateModal, setShowSetDueDateModal] = useState(false)
  const [showResetModal, setShowResetModal] = useState(false)
  const [showDeckOptionsModal, setShowDeckOptionsModal] = useState(false)
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<{
    card: StudyCard
    cardCount: number
  } | null>(null)
  const [deletingNote, setDeletingNote] = useState(false)
  const [driveFontsState, setDriveFontsState] = useState<{
    key: string
    buffers: DriveFontBuffer[]
  }>({ key: '', buffers: [] })
  const [readyFontsKey, setReadyFontsKey] = useState('')
  const [frontShellBootSeq, setFrontShellBootSeq] = useState(0)
  const [backShellBootSeq, setBackShellBootSeq] = useState(0)
  const [frontShellSrcDoc] = useState(() =>
    buildPersistentStudyFrameSrcDoc({
      side: 'front',
      initialIsDark: isDark,
      initialLegacyFontCss: buildFontFaceCss(userFonts),
      enableGestures: true,
    }),
  )
  const [backShellSrcDoc] = useState(() =>
    buildPersistentStudyFrameSrcDoc({
      side: 'back',
      initialIsDark: isDark,
      initialLegacyFontCss: buildFontFaceCss(userFonts),
      enableGestures: true,
    }),
  )
  const [resolvedMedia, setResolvedMedia] =
    useState<ResolvedCardMediaState | null>(null)
  const [resolvedImages, setResolvedImages] =
    useState<ResolvedCardImagesState | null>(null)

  // Timer & Auto Advance state
  const [displayElapsedMs, setDisplayElapsedMs] = useState(0)
  const [autoAdvancePaused, setAutoAdvancePaused] = useState(false)

  const isMountedRef = useRef(true)
  const deckRef = useRef(deck)
  const allDecksRef = useRef(allDecks)
  const queueRef = useRef(queue)
  const outerSingleTouchRef = useRef<OuterSingleTouchState | null>(null)
  const outerTwoFingerTouchRef = useRef<OuterTwoFingerTouchState | null>(null)
  const lastTouchEndMsRef = useRef<number>(0)
  const undoFlashTimerRef = useRef<number | null>(null)
  const moreMenuRef = useRef<HTMLDivElement>(null)
  const touchGesturesEnabledRef = useRef(touchGesturesEnabled)
  const isFlippedRef = useRef(isFlipped)
  const anyModalOpen =
    showControlsGuide ||
    showEditNoteModal ||
    showSetDueDateModal ||
    showResetModal ||
    showDeckOptionsModal ||
    deleteConfirmTarget !== null
  const anyModalOpenRef = useRef(anyModalOpen)
  const studyMainRef = useRef<HTMLDivElement>(null)
  const cardClipRef = useRef<HTMLDivElement>(null)
  const frontIframeRef = useRef<HTMLIFrameElement | null>(null)
  const backIframeRef = useRef<HTMLIFrameElement | null>(null)
  const frontShellReadyRef = useRef(false)
  const backShellReadyRef = useRef(false)
  const sentFontsKeyBySideRef = useRef<{ front: string; back: string }>({
    front: '',
    back: '',
  })
  const lastRenderedCardIdBySideRef = useRef<{ front: string; back: string }>({
    front: '',
    back: '',
  })
  const lastRenderedPayloadBySideRef = useRef<{ front: string; back: string }>({
    front: '',
    back: '',
  })
  const resolvedImagesRef = useRef<ResolvedCardImagesState | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioObjectUrlRef = useRef<string | null>(null)
  const playRequestIdRef = useRef(0)
  const isAudioPlayingRef = useRef(false)
  const audioIdleCallbacksRef = useRef<Set<() => void>>(new Set())
  const lastAutoPlayedSideRef = useRef<string | null>(null)
  const typedAnswerRef = useRef('')
  const typeansFocusedRef = useRef(false)
  const reviewLoadByDateRef = useRef<Map<string, number>>(new Map())
  const questionStartedAtMsRef = useRef<number>(0)
  const frozenAnswerElapsedMsRef = useRef<number | null>(null)
  const dispatchCommandRef = useRef<(cmd: StudyCommand) => Promise<void>>(
    async () => undefined,
  )

  const currentCard = queue[0] ?? null
  const currentCardRef = useRef(currentCard)
  const canUndoAction = isFlipped || canGlobalUndo
  const currentDragScope = `${currentCard?.id ?? ''}:${isFlipped ? 'back' : 'front'}`
  const currentDragScopeRef = useRef(currentDragScope)

  useEffect(() => {
    currentCardRef.current = currentCard
  }, [currentCard])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  useEffect(() => {
    deckRef.current = deck
  }, [deck])

  useEffect(() => {
    allDecksRef.current = allDecks
  }, [allDecks])

  useEffect(() => {
    queueRef.current = queue
  }, [queue])

  useEffect(() => {
    touchGesturesEnabledRef.current = touchGesturesEnabled
  }, [touchGesturesEnabled])

  useEffect(() => {
    isFlippedRef.current = isFlipped
  }, [isFlipped])

  useEffect(() => {
    anyModalOpenRef.current = anyModalOpen
  }, [anyModalOpen])

  useEffect(() => {
    currentDragScopeRef.current = currentDragScope
  }, [currentDragScope])

  useEffect(() => {
    return () => {
      if (undoFlashTimerRef.current !== null) {
        window.clearTimeout(undoFlashTimerRef.current)
      }
    }
  }, [])

  // Close unified ⋮ menu on outside click or Escape
  useEffect(() => {
    if (!showMoreMenu) return

    function handlePointerDown(event: MouseEvent | globalThis.TouchEvent) {
      const target = event.target as Node | null
      if (
        moreMenuRef.current &&
        target &&
        !moreMenuRef.current.contains(target)
      ) {
        setShowMoreMenu(false)
      }
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setShowMoreMenu(false)
      }
    }

    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('touchstart', handlePointerDown)
    window.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('touchstart', handlePointerDown)
      window.removeEventListener('keydown', handleEscape)
    }
  }, [showMoreMenu])

  const triggerUndoFlash = useCallback((label: string) => {
    if (undoFlashTimerRef.current !== null) {
      window.clearTimeout(undoFlashTimerRef.current)
    }
    setUndoFlashText(label)
    undoFlashTimerRef.current = window.setTimeout(() => {
      setUndoFlashText(null)
      undoFlashTimerRef.current = null
    }, 900)
  }, [])

  // Register local Unflip handler so Ctrl+Z unflips Back -> Front before popping global Undo
  useEffect(() => {
    registerLocalUndoHandler(() => {
      if (typeansFocusedRef.current || anyModalOpenRef.current) {
        return true
      }
      if (isFlippedRef.current) {
        frozenAnswerElapsedMsRef.current = null
        setIsFlipped(false)
        setPreviewIntervals(null)
        triggerUndoFlash('Returned to question')
        onNotify('Returned to question', 'info')
        return true
      }
      return false
    })
    return () => {
      registerLocalUndoHandler(null)
    }
  }, [registerLocalUndoHandler, triggerUndoFlash, onNotify])

  const currentCardOptions = useMemo<ResolvedDeckOptions>(() => {
    if (currentCard) {
      const cardOpts = optionsByDeckId.get(currentCard.deck_id)
      if (cardOpts) return cardOpts
    }
    const deckOpts = optionsByDeckId.get(deck.id)
    if (deckOpts) return deckOpts
    return buildFallbackOptions(deck.id, deck.name, studyDate)
  }, [currentCard, optionsByDeckId, deck.id, deck.name, studyDate])

  const currentCardScheduler = useMemo<KiokuScheduler | null>(() => {
    if (currentCard) {
      return schedulersByDeckId.get(currentCard.deck_id) ?? defaultScheduler
    }
    return schedulersByDeckId.get(deck.id) ?? defaultScheduler
  }, [currentCard, schedulersByDeckId, deck.id, defaultScheduler])

  const autoAdvanceConfigured =
    currentCardOptions.auto_advance.questionSeconds > 0 ||
    currentCardOptions.auto_advance.answerSeconds > 0

  const ratingButtons = useMemo(() => {
    if (simpleGradingMode) {
      return [
        ALL_RATING_BUTTONS[0],
        { ...ALL_RATING_BUTTONS[2], shortcut: '2' },
      ]
    }
    return ALL_RATING_BUTTONS
  }, [simpleGradingMode])

  const queueCounts = useMemo(
    () => computeQueueCounts(queue, countsAnchor, studyDate),
    [queue, countsAnchor, studyDate],
  )

  // Initial session load (and explicit reload after Deck Options save)
  useEffect(() => {
    let cancelled = false
    const now = new Date()
    const activeDeck = deckRef.current
    const decksSnapshot = allDecksRef.current
    const subtreeIds = getSubtreeDeckIds(activeDeck, decksSnapshot)

    Promise.all([
      getFsrsScheduler(),
      fetchDueStudyCards(userId, activeDeck, decksSnapshot),
      fetchResolvedDeckContext(userId, decksSnapshot, now).catch(() => null),
      fetchUpcomingReviewLoadByDate(userId, subtreeIds, now).catch(
        () => new Map<string, number>(),
      ),
    ])
      .then(async ([baseScheduler, dueCards, resolvedCtx, reviewLoad]) => {
        if (cancelled) return

        const effectiveStudyDate =
          resolvedCtx?.studyDate ?? getStudyDayWindow(now).studyDate
        const resolvedOptsMap =
          resolvedCtx?.optionsByDeckId ?? new Map<string, ResolvedDeckOptions>()

        // Build per-deck FSRS-6 schedulers for every deck in this subtree
        const schedMap = new Map<string, KiokuScheduler>()
        const deckIdsNeeded = new Set<string>([
          activeDeck.id,
          ...subtreeIds,
          ...dueCards.map((c) => c.deck_id),
        ])

        await Promise.all(
          Array.from(deckIdsNeeded).map(async (dId) => {
            const opts = resolvedOptsMap.get(dId)
            if (opts) {
              const s = await getSchedulerForOptions(opts)
              schedMap.set(dId, s)
            } else {
              schedMap.set(dId, baseScheduler)
            }
          }),
        )

        if (cancelled) return

        const orderedQueue = resolvedCtx
          ? buildStudyQueue({
              cards: dueCards,
              selectedDeck: activeDeck,
              allDecks: decksSnapshot,
              optionsByDeckId: resolvedOptsMap,
              studiedTodayByDeckId: resolvedCtx.studiedTodayByDeckId,
              schedulersByDeckId: schedMap,
              now,
            })
          : dueCards

        reviewLoadByDateRef.current = reviewLoad
        setStudyDate(effectiveStudyDate)
        setDefaultScheduler(baseScheduler)
        setOptionsByDeckId(resolvedOptsMap)
        setSchedulersByDeckId(schedMap)
        setQueue(orderedQueue)
        setCountsAnchor(now)
        setIsFlipped(false)
        setPreviewIntervals(null)
        questionStartedAtMsRef.current = Date.now()
        frozenAnswerElapsedMsRef.current = null
        setDisplayElapsedMs(0)
        setError(null)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(
            formatFriendlyError(err, 'Unable to load due cards for this deck.'),
          )
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId, deck.id, sessionReloadTick])

  const notifyAudioIdle = useCallback(() => {
    isAudioPlayingRef.current = false
    const callbacks = Array.from(audioIdleCallbacksRef.current)
    audioIdleCallbacksRef.current.clear()
    for (const cb of callbacks) {
      cb()
    }
  }, [])

  const stopCurrentAudio = useCallback(() => {
    playRequestIdRef.current += 1
    const activeAudio = audioRef.current
    if (activeAudio) {
      activeAudio.pause()
      activeAudio.removeAttribute('src')
      activeAudio.load()
      audioRef.current = null
    }
    if (audioObjectUrlRef.current) {
      URL.revokeObjectURL(audioObjectUrlRef.current)
      audioObjectUrlRef.current = null
    }
    notifyAudioIdle()
  }, [notifyAudioIdle])

  const playSoundSequence = useCallback(
    async (filenames: readonly string[]) => {
      const cleaned = filenames.map((f) => f.trim()).filter(Boolean)
      if (cleaned.length === 0) return

      stopCurrentAudio()
      const requestId = playRequestIdRef.current
      isAudioPlayingRef.current = true

      try {
        const mediaMap = await loadUserMediaMap(userId)
        for (const filename of cleaned) {
          if (requestId !== playRequestIdRef.current) return
          const record = findMediaRecordInMap(mediaMap, filename)
          if (!record) continue

          const blob = await getMediaBlob(record.drive_file_id)
          if (requestId !== playRequestIdRef.current) return

          await new Promise<void>((resolve) => {
            const objectUrl = URL.createObjectURL(blob)
            const audio = new Audio(objectUrl)
            audioRef.current = audio
            audioObjectUrlRef.current = objectUrl

            const finish = () => {
              if (audioObjectUrlRef.current === objectUrl) {
                URL.revokeObjectURL(objectUrl)
                audioObjectUrlRef.current = null
              }
              if (audioRef.current === audio) {
                audioRef.current = null
              }
              resolve()
            }

            audio.addEventListener('ended', finish, { once: true })
            audio.addEventListener('error', finish, { once: true })

            audio.play().catch(() => {
              finish()
            })
          })
        }
      } catch {
        // Gracefully ignore browser autoplay rejections and transient playback errors
      } finally {
        if (requestId === playRequestIdRef.current) {
          notifyAudioIdle()
        }
      }
    },
    [userId, stopCurrentAudio, notifyAudioIdle],
  )

  const playSoundByFilename = useCallback(
    async (filename: string) => {
      await playSoundSequence([filename])
    },
    [playSoundSequence],
  )

  useEffect(() => {
    return () => {
      stopCurrentAudio()
    }
  }, [stopCurrentAudio])

  const driveFontsExpectedKey = useMemo(
    () =>
      userFonts
        .filter((f) => typeof f.drive_file_id === 'string' && f.drive_file_id.length > 0)
        .map((f) => `${f.drive_file_id}:${f.family_name}`)
        .join('|'),
    [userFonts],
  )

  const legacyFontCss = useMemo(() => buildFontFaceCss(userFonts), [userFonts])

  const activeFontsKey = useMemo(
    () => `${driveFontsExpectedKey}::${legacyFontCss}`,
    [driveFontsExpectedKey, legacyFontCss],
  )
  const activeFontsKeyRef = useRef(activeFontsKey)
  useEffect(() => {
    activeFontsKeyRef.current = activeFontsKey
  }, [activeFontsKey])

  const hasCustomFonts = userFonts.length > 0
  const driveFontsLoaded =
    driveFontsExpectedKey === '' || driveFontsState.key === driveFontsExpectedKey
  const fontsVisible = !hasCustomFonts || readyFontsKey === activeFontsKey

  // Load & cache raw ArrayBuffers for Google Drive-backed custom fonts in memory
  useEffect(() => {
    if (driveFontsExpectedKey === '') return
    let cancelled = false

    loadDriveFontBuffers(userFonts)
      .then((buffers) => {
        if (!cancelled) {
          setDriveFontsState({ key: driveFontsExpectedKey, buffers })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDriveFontsState({ key: driveFontsExpectedKey, buffers: [] })
        }
      })

    return () => {
      cancelled = true
    }
  }, [userFonts, driveFontsExpectedKey])

  // Safety timeout (350ms) so a missing/corrupt custom font never leaves the card blank
  useEffect(() => {
    if (!hasCustomFonts || readyFontsKey === activeFontsKey || frontShellBootSeq === 0) {
      return
    }
    const timerId = window.setTimeout(() => {
      setReadyFontsKey(activeFontsKey)
    }, 350)
    return () => {
      window.clearTimeout(timerId)
    }
  }, [hasCustomFonts, readyFontsKey, activeFontsKey, frontShellBootSeq])

  const setFrontIframeNode = useCallback((node: HTMLIFrameElement | null) => {
    frontIframeRef.current = node
    if (node === null) {
      frontShellReadyRef.current = false
      sentFontsKeyBySideRef.current.front = ''
      lastRenderedCardIdBySideRef.current.front = ''
      lastRenderedPayloadBySideRef.current.front = ''
    }
  }, [])

  const setBackIframeNode = useCallback((node: HTMLIFrameElement | null) => {
    backIframeRef.current = node
    if (node === null) {
      backShellReadyRef.current = false
      sentFontsKeyBySideRef.current.back = ''
      lastRenderedCardIdBySideRef.current.back = ''
      lastRenderedPayloadBySideRef.current.back = ''
    }
  }, [])

  const renderedSides = useMemo(() => {
    if (!currentCard) return null
    return renderAnkiCardSides({
      noteType: currentCard.noteType,
      fields: currentCard.note.fields,
      ord: currentCard.ord,
      tags: currentCard.note.tags,
      deckFullName: currentCard.deckName,
      typedAnswer: submittedTypedAnswer,
    })
  }, [currentCard, submittedTypedAnswer])

  // Prepare lightweight HTML (img placeholders + sound buttons) for the active card
  useEffect(() => {
    if (!currentCard || !renderedSides) return

    let cancelled = false
    const rawFront = renderedSides.frontHtml
    const rawBack = renderedSides.backHtml

    Promise.all([
      resolveCardMedia(userId, rawFront),
      resolveCardMedia(userId, rawBack),
    ])
      .then(([frontResolved, backResolved]) => {
        if (!cancelled) {
          setResolvedMedia({
            cardId: currentCard.id,
            frontHtml: frontResolved.html,
            backHtml: backResolved.html,
            frontImageFilenames: frontResolved.imageFilenames,
            backImageFilenames: backResolved.imageFilenames,
            frontSounds: frontResolved.soundFilenames,
            backSounds: backResolved.soundFilenames,
          })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedMedia({
            cardId: currentCard.id,
            frontHtml: rawFront,
            backHtml: rawBack,
            frontImageFilenames: [],
            backImageFilenames: [],
            frontSounds: [],
            backSounds: [],
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId, currentCard, renderedSides])

  const currentCardResolvedMedia =
    currentCard && resolvedMedia?.cardId === currentCard.id
      ? resolvedMedia
      : null

  // Resolve ONLY the Drive images referenced on the active card's front/back sides
  useEffect(() => {
    if (!currentCard || !currentCardResolvedMedia) return

    const { frontImageFilenames, backImageFilenames } = currentCardResolvedMedia
    if (frontImageFilenames.length === 0 && backImageFilenames.length === 0) {
      return
    }

    let cancelled = false
    const cardId = currentCard.id

    Promise.all([
      resolveImageDataUrls(userId, frontImageFilenames),
      resolveImageDataUrls(userId, backImageFilenames),
    ])
      .then(([frontImgs, backImgs]) => {
        if (!cancelled) {
          setResolvedImages({
            cardId,
            front: frontImgs,
            back: backImgs,
          })
        }
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [userId, currentCard, currentCardResolvedMedia])

  const sendGestureConfigToFrame = useCallback(
    (side: 'front' | 'back') => {
      const iframe =
        side === 'front' ? frontIframeRef.current : backIframeRef.current
      const targetWindow = iframe?.contentWindow
      if (!iframe || !targetWindow) return

      const rect = (cardClipRef.current ?? iframe).getBoundingClientRect()
      const viewportWidth = window.innerWidth || document.documentElement.clientWidth
      const leftDeadzonePx = Math.max(0, EDGE_DEADZONE_PX - rect.left)
      const rightDeadzonePx = Math.max(
        0,
        EDGE_DEADZONE_PX - (viewportWidth - rect.right),
      )

      targetWindow.postMessage(
        {
          type: 'kioku-gesture-config',
          enabled: touchGesturesEnabled,
          leftDeadzonePx,
          rightDeadzonePx,
        },
        '*',
      )
    },
    [touchGesturesEnabled],
  )

  const syncFontsToShell = useCallback(
    (side: 'front' | 'back') => {
      if (!driveFontsLoaded) return
      const isReady =
        side === 'front'
          ? frontShellReadyRef.current
          : backShellReadyRef.current
      if (!isReady) return
      if (sentFontsKeyBySideRef.current[side] === activeFontsKey) return

      const iframe =
        side === 'front' ? frontIframeRef.current : backIframeRef.current
      const targetWindow = iframe?.contentWindow
      if (!targetWindow) return

      const buffers =
        driveFontsExpectedKey === '' ? [] : driveFontsState.buffers

      targetWindow.postMessage(
        {
          type: 'kioku-set-fonts',
          fontsKey: activeFontsKey,
          legacyFontCss,
          driveFonts: buffers.map((font) => ({
            key: `${font.id}:${font.familyName}`,
            familyName: font.familyName,
            bytes: new Uint8Array(font.buffer),
          })),
        },
        '*',
      )
      sentFontsKeyBySideRef.current[side] = activeFontsKey
    },
    [
      driveFontsLoaded,
      activeFontsKey,
      legacyFontCss,
      driveFontsExpectedKey,
      driveFontsState.buffers,
    ],
  )

  // Sync theme into persistent Front & Back shells (no srcdoc reload)
  useEffect(() => {
    const themeCss = buildCardThemeCss(isDark)
    if (frontShellReadyRef.current && frontIframeRef.current?.contentWindow) {
      frontIframeRef.current.contentWindow.postMessage(
        { type: 'kioku-set-theme', isDark, themeCss },
        '*',
      )
    }
    if (backShellReadyRef.current && backIframeRef.current?.contentWindow) {
      backIframeRef.current.contentWindow.postMessage(
        { type: 'kioku-set-theme', isDark, themeCss },
        '*',
      )
    }
  }, [isDark, frontShellBootSeq, backShellBootSeq])

  // Sync fonts into persistent shells ONLY when fonts actually change or shell boots
  useEffect(() => {
    if (frontShellReadyRef.current) {
      syncFontsToShell('front')
      sendGestureConfigToFrame('front')
    }
    if (backShellReadyRef.current) {
      syncFontsToShell('back')
      sendGestureConfigToFrame('back')
    }
  }, [
    frontShellBootSeq,
    backShellBootSeq,
    syncFontsToShell,
    sendGestureConfigToFrame,
  ])

  useEffect(() => {
    resolvedImagesRef.current = resolvedImages
  }, [resolvedImages])

  // Render active card HTML + CSS into persistent Front & Back shells via postMessage
  useEffect(() => {
    if (!currentCard || !renderedSides) return

    const cardCss = rewriteRelativeFontUrls(currentCard.noteType.css, userFonts)
    const sideImages =
      resolvedImagesRef.current?.cardId === currentCard.id
        ? resolvedImagesRef.current
        : null

    const pushSide = (side: 'front' | 'back') => {
      const isReady =
        side === 'front'
          ? frontShellReadyRef.current
          : backShellReadyRef.current
      if (!isReady) return

      const rawHtml =
        side === 'front' ? renderedSides.frontHtml : renderedSides.backHtml
      if (!currentCardResolvedMedia && hasPotentialMedia(rawHtml)) {
        return
      }
      const html = currentCardResolvedMedia
        ? side === 'front'
          ? currentCardResolvedMedia.frontHtml
          : currentCardResolvedMedia.backHtml
        : rawHtml

      const renderSignature = `${currentCard.id}::${noteEditRev}::${cardCss}::${html}`
      if (lastRenderedPayloadBySideRef.current[side] === renderSignature) {
        return
      }

      const iframe =
        side === 'front' ? frontIframeRef.current : backIframeRef.current
      const targetWindow = iframe?.contentWindow
      if (!targetWindow) return

      const resetScroll =
        lastRenderedCardIdBySideRef.current[side] !== currentCard.id
      lastRenderedCardIdBySideRef.current[side] = currentCard.id
      lastRenderedPayloadBySideRef.current[side] = renderSignature

      targetWindow.postMessage(
        {
          type: 'kioku-render-card',
          cardId: currentCard.id,
          html,
          cardCss,
          images: sideImages ? sideImages[side] : undefined,
          resetScroll,
          focusTypeans: false,
        },
        '*',
      )
    }

    pushSide('front')
    pushSide('back')
  }, [
    currentCard,
    renderedSides,
    currentCardResolvedMedia,
    userFonts,
    noteEditRev,
    frontShellBootSeq,
    backShellBootSeq,
  ])

  // Inject Drive images once resolved asynchronously without re-rendering #qa
  useEffect(() => {
    if (!currentCard || resolvedImages?.cardId !== currentCard.id) return
    if (
      frontShellReadyRef.current &&
      frontIframeRef.current?.contentWindow &&
      Object.keys(resolvedImages.front).length > 0
    ) {
      frontIframeRef.current.contentWindow.postMessage(
        {
          type: 'kioku-inject-images',
          cardId: currentCard.id,
          images: resolvedImages.front,
        },
        '*',
      )
    }
    if (
      backShellReadyRef.current &&
      backIframeRef.current?.contentWindow &&
      Object.keys(resolvedImages.back).length > 0
    ) {
      backIframeRef.current.contentWindow.postMessage(
        {
          type: 'kioku-inject-images',
          cardId: currentCard.id,
          images: resolvedImages.back,
        },
        '*',
      )
    }
  }, [currentCard, resolvedImages])

  useEffect(() => {
    function handleResize() {
      if (frontShellReadyRef.current) {
        sendGestureConfigToFrame('front')
      }
      if (backShellReadyRef.current) {
        sendGestureConfigToFrame('back')
      }
    }

    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
    }
  }, [sendGestureConfigToFrame])

  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      const fromFront =
        Boolean(frontIframeRef.current?.contentWindow) &&
        event.source === frontIframeRef.current?.contentWindow
      const fromBack =
        Boolean(backIframeRef.current?.contentWindow) &&
        event.source === backIframeRef.current?.contentWindow
      if (!fromFront && !fromBack) return

      const payload = event.data as {
        type?: unknown
        side?: unknown
        fontsKey?: unknown
        frameId?: unknown
        filename?: unknown
        value?: unknown
        gesture?: unknown
        startX?: unknown
        phase?: unknown
        dx?: unknown
        thresholdMet?: unknown
      } | null
      if (!payload) return

      if (payload.type === 'kioku-shell-ready') {
        if (fromFront && !frontShellReadyRef.current) {
          frontShellReadyRef.current = true
          setFrontShellBootSeq((prev) => prev + 1)
        } else if (fromBack && !backShellReadyRef.current) {
          backShellReadyRef.current = true
          setBackShellBootSeq((prev) => prev + 1)
        }
        return
      }

      if (
        payload.type === 'kioku-fonts-ready' &&
        typeof payload.fontsKey === 'string'
      ) {
        if (fromFront && payload.fontsKey === activeFontsKeyRef.current) {
          setReadyFontsKey(payload.fontsKey)
        }
        return
      }

      if (payload.type === 'kioku:gesture-drag') {
        if (
          !fromBack ||
          !isFlippedRef.current ||
          !touchGesturesEnabledRef.current ||
          anyModalOpenRef.current
        ) {
          setDragFeedback(IDLE_DRAG_FEEDBACK)
          return
        }
        if (payload.phase === 'move' && typeof payload.dx === 'number') {
          setDragFeedback({
            scope: currentDragScopeRef.current,
            dx: payload.dx,
            thresholdMet: Boolean(payload.thresholdMet),
            active: true,
          })
        } else {
          setDragFeedback(IDLE_DRAG_FEEDBACK)
        }
        return
      }

      if (
        payload.type === 'kioku:gesture' &&
        typeof payload.gesture === 'string'
      ) {
        setDragFeedback(IDLE_DRAG_FEEDBACK)
        if (!touchGesturesEnabledRef.current || anyModalOpenRef.current) {
          return
        }
        const gesture = payload.gesture as StudyGesture

        if (gesture === 'tap') {
          if (fromFront && !isFlippedRef.current) {
            void dispatchCommandRef.current('flip')
          }
          return
        }

        if (gesture === 'swipe-left' || gesture === 'swipe-right') {
          if (!fromBack || !isFlippedRef.current) return
          if (typeof payload.startX === 'number') {
            const rect = (
              cardClipRef.current ?? backIframeRef.current
            )?.getBoundingClientRect()
            const viewportWidth =
              window.innerWidth || document.documentElement.clientWidth
            if (rect) {
              const viewportX = rect.left + payload.startX
              if (
                viewportX < EDGE_DEADZONE_PX ||
                viewportX > viewportWidth - EDGE_DEADZONE_PX
              ) {
                return
              }
            }
          }
          void dispatchCommandRef.current(
            gesture === 'swipe-right' ? 'rate-good' : 'rate-again',
          )
          return
        }

        if (gesture === 'two-finger-tap') {
          if (
            (fromFront && !isFlippedRef.current) ||
            (fromBack && isFlippedRef.current)
          ) {
            void dispatchCommandRef.current('undo')
          }
        }
        return
      }

      if (
        payload.type === 'kioku-play-sound' &&
        typeof payload.filename === 'string' &&
        payload.filename.trim()
      ) {
        void playSoundByFilename(payload.filename)
        return
      }

      if (fromFront && payload.type === 'kioku-typeans-focus') {
        typeansFocusedRef.current = true
        return
      }

      if (fromFront && payload.type === 'kioku-typeans-blur') {
        typeansFocusedRef.current = false
        return
      }

      if (
        fromFront &&
        payload.type === 'kioku-typeans-change' &&
        typeof payload.value === 'string'
      ) {
        typedAnswerRef.current = payload.value
        return
      }

      if (
        fromFront &&
        payload.type === 'kioku-typeans-submit' &&
        typeof payload.value === 'string'
      ) {
        typedAnswerRef.current = payload.value
        typeansFocusedRef.current = false
        void dispatchCommandRef.current('flip')
      }
    }

    window.addEventListener('message', handleMessage)
    return () => {
      window.removeEventListener('message', handleMessage)
    }
  }, [playSoundByFilename])

  // Replay sounds respecting `skip_question_on_replay`
  const currentSideReplaySounds = useMemo<string[]>(() => {
    if (!currentCardResolvedMedia) return []
    const { frontSounds, backSounds } = currentCardResolvedMedia
    if (!isFlipped) {
      return [...frontSounds]
    }
    const newBackSounds = getNewBackSounds(frontSounds, backSounds)
    if (currentCardOptions.skip_question_on_replay) {
      if (newBackSounds.length > 0) return newBackSounds
      if (backSounds.length > 0) return [...backSounds]
      return [...frontSounds]
    }
    if (frontSounds.length > 0 || newBackSounds.length > 0) {
      return [...frontSounds, ...newBackSounds]
    }
    return [...backSounds]
  }, [
    currentCardResolvedMedia,
    isFlipped,
    currentCardOptions.skip_question_on_replay,
  ])

  // Auto-play audio on card reveal unless `dont_play_audio_automatically` is true
  useEffect(() => {
    if (!currentCard || !currentCardResolvedMedia) return

    const sideKey = `${currentCard.id}:${isFlipped ? 'back' : 'front'}`
    if (lastAutoPlayedSideRef.current === sideKey) return
    lastAutoPlayedSideRef.current = sideKey

    if (currentCardOptions.dont_play_audio_automatically) {
      stopCurrentAudio()
      return
    }

    const soundsToAutoPlay = isFlipped
      ? getNewBackSounds(
          currentCardResolvedMedia.frontSounds,
          currentCardResolvedMedia.backSounds,
        )
      : currentCardResolvedMedia.frontSounds

    if (soundsToAutoPlay.length > 0) {
      void playSoundSequence(soundsToAutoPlay)
    } else {
      stopCurrentAudio()
    }
  }, [
    currentCard,
    currentCardResolvedMedia,
    isFlipped,
    currentCardOptions.dont_play_audio_automatically,
    playSoundSequence,
    stopCurrentAudio,
  ])

  // Live on-screen elapsed timer (`mm:ss`) when `show_timer` is enabled
  useEffect(() => {
    if (!currentCard || !currentCardOptions.show_timer) {
      return
    }

    const maxMs = currentCardOptions.max_answer_seconds * 1000
    const updateTick = () => {
      const rawMs =
        isFlipped &&
        currentCardOptions.stop_timer_on_answer &&
        frozenAnswerElapsedMsRef.current !== null
          ? frozenAnswerElapsedMsRef.current
          : Date.now() - questionStartedAtMsRef.current
      setDisplayElapsedMs(Math.min(Math.max(0, rawMs), maxMs))
    }

    updateTick()
    if (isFlipped && currentCardOptions.stop_timer_on_answer) {
      return
    }

    const timerId = window.setInterval(updateTick, 250)
    return () => window.clearInterval(timerId)
  }, [
    currentCard,
    isFlipped,
    currentCardOptions.show_timer,
    currentCardOptions.stop_timer_on_answer,
    currentCardOptions.max_answer_seconds,
  ])

  const resetCardTimer = useCallback(() => {
    questionStartedAtMsRef.current = Date.now()
    frozenAnswerElapsedMsRef.current = null
    setDisplayElapsedMs(0)
  }, [])

  /**
   * Central study command dispatcher shared by UI buttons, keyboard shortcuts,
   * touch gestures, and Auto Advance.
   */
  const dispatchCommand = useCallback(
    async (command: StudyCommand) => {
      if (loading || busy || !currentCardScheduler) return

      setError(null)

      if (command === 'flip') {
        if (!currentCard || isFlipped) return
        const now = new Date()

        if (currentCardOptions.stop_timer_on_answer) {
          frozenAnswerElapsedMsRef.current = Math.max(
            0,
            Date.now() - questionStartedAtMsRef.current,
          )
        }

        const intervals: PreviewIntervals = {
          [Rating.Again]: '',
          [Rating.Hard]: '',
          [Rating.Good]: '',
          [Rating.Easy]: '',
        }
        for (const item of previewCardWithOptions(
          currentCardScheduler,
          currentCard.fsrs_state,
          now,
          currentCardOptions,
          reviewLoadByDateRef.current,
        )) {
          intervals[item.grade] = formatInterval(now, item.card.dueAt)
        }
        typeansFocusedRef.current = false
        setSubmittedTypedAnswer(typedAnswerRef.current)
        setPreviewIntervals(intervals)
        setIsFlipped(true)
        return
      }

      if (command === 'undo') {
        // Step 1: If Answer is showing, unflip back to Question locally without touching DB.
        if (isFlipped) {
          frozenAnswerElapsedMsRef.current = null
          setIsFlipped(false)
          setPreviewIntervals(null)
          triggerUndoFlash('Returned to question')
          onNotify('Returned to question', 'info')
          return
        }

        // Step 2: On Question side (or completion screen), pop the global Undo stack.
        if (!canGlobalUndo || isHistoryBusy) return
        void performUndo()
        return
      }

      if (command === 'bury') {
        if (!currentCard) return
        setBusy(true)
        try {
          const now = new Date()
          const targetCard = currentCard
          const buriedSnapshot = {
            id: targetCard.id,
            buried_until: targetCard.buried_until,
            buried_until_date: targetCard.buried_until_date ?? null,
          }
          const buriedUntil = getNextFourAmLocal(now)
          const afterBuriedSnapshot = {
            id: targetCard.id,
            buried_until: buriedUntil.toISOString(),
            buried_until_date: studyDate,
          }
          await buryCard(userId, targetCard.id, buriedUntil, studyDate)

          setQueue((prev) =>
            promoteReadyCard(
              prev.filter((item) => item.id !== targetCard.id),
              now,
            ),
          )
          setCountsAnchor(now)
          typedAnswerRef.current = ''
          typeansFocusedRef.current = false
          setSubmittedTypedAnswer('')
          setIsFlipped(false)
          setPreviewIntervals(null)
          resetCardTimer()

          pushUndo({
            label: 'Bury',
            deckId: targetCard.deck_id,
            cardId: targetCard.id,
            undo: async () => {
              await restoreCardsBuriedSnapshots(userId, [buriedSnapshot])
              if (isMountedRef.current) {
                setQueue((prev) => [
                  targetCard,
                  ...prev.filter((item) => item.id !== targetCard.id),
                ])
                setCountsAnchor(new Date())
                typedAnswerRef.current = ''
                typeansFocusedRef.current = false
                setSubmittedTypedAnswer('')
                setIsFlipped(false)
                setPreviewIntervals(null)
                resetCardTimer()
                triggerUndoFlash('Undid bury')
              }
            },
            redo: async () => {
              await restoreCardsBuriedSnapshots(userId, [afterBuriedSnapshot])
              if (isMountedRef.current) {
                const redoNow = new Date()
                setQueue((prev) =>
                  promoteReadyCard(
                    prev.filter((item) => item.id !== targetCard.id),
                    redoNow,
                  ),
                )
                setCountsAnchor(redoNow)
                typedAnswerRef.current = ''
                typeansFocusedRef.current = false
                setSubmittedTypedAnswer('')
                setIsFlipped(false)
                setPreviewIntervals(null)
                resetCardTimer()
                triggerUndoFlash('Redid bury')
              }
            },
          })

          onNotify('Card buried until 4:00 AM', 'info', { canUndo: true })
        } catch (err: unknown) {
          setError(formatFriendlyError(err, 'Unable to bury this card.'))
        } finally {
          setBusy(false)
        }
        return
      }

      if (command === 'suspend') {
        if (!currentCard) return
        setBusy(true)
        try {
          const now = new Date()
          const targetCard = currentCard
          const suspendedSnapshot = {
            id: targetCard.id,
            suspended: targetCard.suspended,
          }
          await suspendCard(userId, targetCard.id)

          setQueue((prev) =>
            promoteReadyCard(
              prev.filter((item) => item.id !== targetCard.id),
              now,
            ),
          )
          setCountsAnchor(now)
          typedAnswerRef.current = ''
          typeansFocusedRef.current = false
          setSubmittedTypedAnswer('')
          setIsFlipped(false)
          setPreviewIntervals(null)
          resetCardTimer()

          pushUndo({
            label: 'Suspend',
            deckId: targetCard.deck_id,
            cardId: targetCard.id,
            undo: async () => {
              await restoreCardsSuspendedSnapshots(userId, [suspendedSnapshot])
              if (isMountedRef.current) {
                setQueue((prev) => [
                  targetCard,
                  ...prev.filter((item) => item.id !== targetCard.id),
                ])
                setCountsAnchor(new Date())
                typedAnswerRef.current = ''
                typeansFocusedRef.current = false
                setSubmittedTypedAnswer('')
                setIsFlipped(false)
                setPreviewIntervals(null)
                resetCardTimer()
                triggerUndoFlash('Undid suspend')
              }
            },
            redo: async () => {
              await suspendCard(userId, targetCard.id)
              if (isMountedRef.current) {
                const redoNow = new Date()
                setQueue((prev) =>
                  promoteReadyCard(
                    prev.filter((item) => item.id !== targetCard.id),
                    redoNow,
                  ),
                )
                setCountsAnchor(redoNow)
                typedAnswerRef.current = ''
                typeansFocusedRef.current = false
                setSubmittedTypedAnswer('')
                setIsFlipped(false)
                setPreviewIntervals(null)
                resetCardTimer()
                triggerUndoFlash('Redid suspend')
              }
            },
          })

          onNotify('Card suspended', 'info', { canUndo: true })
        } catch (err: unknown) {
          setError(formatFriendlyError(err, 'Unable to suspend this card.'))
        } finally {
          setBusy(false)
        }
        return
      }

      // Rating commands: Again / Hard / Good / Easy
      if (!currentCard || !isFlipped) return

      let grade: Grade
      switch (command) {
        case 'rate-again':
          grade = Rating.Again
          break
        case 'rate-hard':
          grade = Rating.Hard
          break
        case 'rate-good':
          grade = Rating.Good
          break
        case 'rate-easy':
          grade = Rating.Easy
          break
      }

      setBusy(true)
      try {
        const now = new Date()
        const reviewedCard = currentCard
        const wasReviewCard = reviewedCard.fsrs_state.state === State.Review

        const rawElapsedMs =
          frozenAnswerElapsedMsRef.current ??
          Math.max(0, Date.now() - questionStartedAtMsRef.current)
        const cappedDurationMs = Math.min(
          Math.max(0, Math.round(rawElapsedMs)),
          currentCardOptions.max_answer_seconds * 1000,
        )

        const result = reviewCardWithOptions(
          currentCardScheduler,
          reviewedCard.fsrs_state,
          grade,
          now,
          currentCardOptions,
          reviewLoadByDateRef.current,
        )

        const { revlogId, revlogRow } = await saveCardReview({
          userId,
          cardId: reviewedCard.id,
          updatedCard: result.card,
          revlog: result.revlog,
          durationMs: cappedDurationMs,
        })

        // Update local review load map for Easy Days tie-breaking in this session
        if (result.card.state === State.Review) {
          const dueKey = formatLocalDateYmd(result.card.dueAt)
          reviewLoadByDateRef.current.set(
            dueKey,
            (reviewLoadByDateRef.current.get(dueKey) ?? 0) + 1,
          )
        }

        // Lapses & Leech handling when a Review card is rated Again
        let addedLeechTag = false
        let suspendedByLeech = false
        if (wasReviewCard && grade === Rating.Again) {
          const newLapses = result.card.lapses ?? 0
          if (
            shouldTriggerLeech(newLapses, currentCardOptions.leech_threshold)
          ) {
            addedLeechTag = await addTagToNote(
              userId,
              reviewedCard.note.id,
              'leech',
            )
            if (currentCardOptions.leech_action === 'suspend') {
              await suspendCard(userId, reviewedCard.id)
              suspendedByLeech = true
              onNotify('Card marked as a leech and suspended', 'info', {
                canUndo: true,
              })
            } else {
              onNotify('Card marked as a leech', 'info', { canUndo: true })
            }
          }
        }

        // Sibling burying immediately after grading
        const buriedSiblingIds = await burySiblingCards(
          userId,
          reviewedCard.note_id,
          reviewedCard.id,
          studyDate,
          currentCardOptions,
          now,
        )
        const buriedSiblingIdSet = new Set(buriedSiblingIds)

        const updatedTags = addedLeechTag
          ? [...reviewedCard.note.tags, 'leech']
          : reviewedCard.note.tags

        const updatedStudyCard: StudyCard = {
          ...reviewedCard,
          fsrs_state: result.card,
          due: result.card.dueAt.toISOString(),
          buried_until: null,
          buried_until_date: null,
          suspended: suspendedByLeech,
          note: {
            ...reviewedCard.note,
            tags: updatedTags,
          },
        }

        // Keep Learning/Relearning cards due before next 4:00 AM rollover in the live session queue
        const requeued =
          !suspendedByLeech &&
          classifyCardQueue(updatedStudyCard, now, studyDate) !== null

        const removedSiblings =
          buriedSiblingIdSet.size > 0
            ? queueRef.current
                .slice(1)
                .filter((c) => buriedSiblingIdSet.has(c.id))
            : []

        setQueue((prev) => {
          const rest = prev.filter((c) => c.id !== reviewedCard.id)
          const filteredRest =
            buriedSiblingIdSet.size > 0
              ? rest.filter((c) => !buriedSiblingIdSet.has(c.id))
              : rest
          const nextQueue = requeued
            ? [...filteredRest, updatedStudyCard]
            : filteredRest
          return promoteReadyCard(nextQueue, now)
        })

        // Snapshot exact pre-review and post-review states so Undo & Redo work anywhere.
        // Track mutable `currentRevlogId` so repeated Undo -> Redo -> Undo updates cleanly
        // even if `revlog.id` is an identity column on re-insert.
        let currentRevlogId = revlogId

        const reviewRestoreBase = {
          cardId: reviewedCard.id,
          fsrs_state: reviewedCard.fsrs_state,
          due: reviewedCard.due,
          suspended: reviewedCard.suspended,
          buried_until: reviewedCard.buried_until,
          buried_until_date: reviewedCard.buried_until_date ?? null,
          noteId: reviewedCard.note.id,
          addedLeechTag,
          buriedSiblingIds,
        }

        const reviewRedoBase = {
          cardId: reviewedCard.id,
          fsrs_state: result.card,
          due: result.card.dueAt.toISOString(),
          suspended: suspendedByLeech,
          noteId: reviewedCard.note.id,
          addedLeechTag,
          buriedSiblingIds,
          studyDate,
        }

        pushUndo({
          label: 'Review',
          deckId: reviewedCard.deck_id,
          cardId: reviewedCard.id,
          meta: {
            deckId: reviewedCard.deck_id,
            cardId: reviewedCard.id,
          },
          undo: async () => {
            await restoreCardReviewSnapshot(userId, {
              ...reviewRestoreBase,
              revlogId: currentRevlogId,
            })
            if (isMountedRef.current) {
              setQueue((prev) => {
                const withoutCurrent = prev.filter(
                  (item) => item.id !== reviewedCard.id,
                )
                const existingIds = new Set(withoutCurrent.map((c) => c.id))
                const siblingsToRestore = removedSiblings.filter(
                  (s) => !existingIds.has(s.id),
                )
                return [reviewedCard, ...withoutCurrent, ...siblingsToRestore]
              })
              setCountsAnchor(new Date())
              typedAnswerRef.current = ''
              typeansFocusedRef.current = false
              setSubmittedTypedAnswer('')
              setIsFlipped(false)
              setPreviewIntervals(null)
              setReviewedCount((prev) => Math.max(0, prev - 1))
              resetCardTimer()
              triggerUndoFlash('Undid review')
            }
          },
          redo: async () => {
            currentRevlogId = await redoCardReviewSnapshot(userId, {
              ...reviewRedoBase,
              revlogRow: { ...revlogRow, id: currentRevlogId },
            })
            if (isMountedRef.current) {
              const redoNow = new Date()
              setQueue((prev) => {
                const rest = prev.filter((item) => item.id !== reviewedCard.id)
                const filteredRest =
                  buriedSiblingIdSet.size > 0
                    ? rest.filter((item) => !buriedSiblingIdSet.has(item.id))
                    : rest
                const shouldRequeue =
                  !suspendedByLeech &&
                  classifyCardQueue(updatedStudyCard, redoNow, studyDate) !==
                    null
                const nextQueue = shouldRequeue
                  ? [...filteredRest, updatedStudyCard]
                  : filteredRest
                return promoteReadyCard(nextQueue, redoNow)
              })
              setCountsAnchor(redoNow)
              typedAnswerRef.current = ''
              typeansFocusedRef.current = false
              setSubmittedTypedAnswer('')
              setIsFlipped(false)
              setPreviewIntervals(null)
              setReviewedCount((prev) => prev + 1)
              resetCardTimer()
              triggerUndoFlash('Redid review')
            }
          },
        })

        setCountsAnchor(now)
        typedAnswerRef.current = ''
        typeansFocusedRef.current = false
        setSubmittedTypedAnswer('')
        setIsFlipped(false)
        setPreviewIntervals(null)
        setReviewedCount((prev) => prev + 1)
        resetCardTimer()
      } catch (err: unknown) {
        setError(
          formatFriendlyError(err, 'Unable to save review. Please try again.'),
        )
      } finally {
        setBusy(false)
      }
    },
    [
      loading,
      busy,
      currentCardScheduler,
      currentCard,
      currentCardOptions,
      isFlipped,
      canGlobalUndo,
      isHistoryBusy,
      performUndo,
      pushUndo,
      studyDate,
      userId,
      resetCardTimer,
      triggerUndoFlash,
      onNotify,
    ],
  )

  useEffect(() => {
    dispatchCommandRef.current = dispatchCommand
  }, [dispatchCommand])

  // In-place Edit Note save handler (preserves study session + pushes global Undo)
  const handleEditNoteSaved = useCallback(
    (payload: EditNoteSavedPayload) => {
      setShowEditNoteModal(false)

      const applyNoteUpdate = (
        fields: Record<string, string>,
        tags: string[],
      ) => {
        setQueue((prev) =>
          prev.map((card) =>
            card.note_id === payload.noteId
              ? {
                  ...card,
                  note: {
                    ...card.note,
                    fields,
                    tags,
                  },
                }
              : card,
          ),
        )
        setResolvedMedia(null)
        setResolvedImages(null)
        setNoteEditRev((rev) => rev + 1)
      }

      applyNoteUpdate(payload.nextFields, payload.nextTags)

      pushUndo({
        label: 'Edit Note',
        deckId: deckRef.current.id,
        cardId: currentCard?.id,
        undo: async () => {
          await restoreNoteEditSnapshot(userId, {
            noteId: payload.noteId,
            previousFields: payload.previousFields,
            previousTags: payload.previousTags,
            addedCardIds: payload.addedCardIds,
          })
          if (isMountedRef.current) {
            applyNoteUpdate(payload.previousFields, payload.previousTags)
            triggerUndoFlash('Undid note edit')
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
            applyNoteUpdate(payload.nextFields, payload.nextTags)
            triggerUndoFlash('Redid note edit')
          }
        },
      })

      if (payload.emptyCardCount > 0) {
        onNotify(
          `Note updated · ${payload.emptyCardCount} empty ${payload.emptyCardCount === 1 ? 'card' : 'cards'} left`,
          'info',
          { canUndo: true },
        )
      } else if (payload.addedCount > 0) {
        onNotify(
          `Note updated · +${payload.addedCount} new ${payload.addedCount === 1 ? 'card' : 'cards'}`,
          'success',
          { canUndo: true },
        )
      } else {
        onNotify('Note updated', 'success', { canUndo: true })
      }
    },
    [userId, currentCard?.id, pushUndo, triggerUndoFlash, onNotify],
  )

  // Toggle or set card flag (0-7) with Global Undo
  const handleSetCardFlag = useCallback(
    async (requestedFlag: CardFlag, toggleIfSame = false) => {
      if (!currentCard || busy) return
      const targetCard = currentCard
      const previousFlag = targetCard.flag
      const nextFlag: CardFlag =
        toggleIfSame && previousFlag === requestedFlag ? 0 : requestedFlag
      if (nextFlag === previousFlag) return

      setError(null)
      setQueue((prev) =>
        prev.map((c) => (c.id === targetCard.id ? { ...c, flag: nextFlag } : c)),
      )

      try {
        await bulkSetCardsFlag(userId, [targetCard.id], nextFlag)
        pushUndo({
          label: 'Set Flag',
          deckId: targetCard.deck_id,
          cardId: targetCard.id,
          undo: async () => {
            await restoreCardsFlagSnapshots(userId, [
              { id: targetCard.id, flag: previousFlag },
            ])
            if (isMountedRef.current) {
              setQueue((prev) =>
                prev.map((c) =>
                  c.id === targetCard.id ? { ...c, flag: previousFlag } : c,
                ),
              )
              triggerUndoFlash('Undid flag')
            }
          },
          redo: async () => {
            await bulkSetCardsFlag(userId, [targetCard.id], nextFlag)
            if (isMountedRef.current) {
              setQueue((prev) =>
                prev.map((c) =>
                  c.id === targetCard.id ? { ...c, flag: nextFlag } : c,
                ),
              )
              triggerUndoFlash('Redid flag')
            }
          },
        })
        onNotify(
          nextFlag === 0
            ? 'Flag cleared'
            : `Flagged ${CARD_FLAGS[nextFlag].name}`,
          'info',
          { canUndo: true },
        )
      } catch (err: unknown) {
        setQueue((prev) =>
          prev.map((c) =>
            c.id === targetCard.id ? { ...c, flag: previousFlag } : c,
          ),
        )
        setError(formatFriendlyError(err, 'Unable to update card flag.'))
      }
    },
    [currentCard, busy, userId, pushUndo, triggerUndoFlash, onNotify],
  )

  // Reschedule active card via Set Due Date modal with Global Undo
  const handleConfirmSetDueDate = useCallback(
    async (options: SetDueDateSubmitOptions) => {
      if (!currentCard) return
      const targetCard = currentCard
      const now = new Date()

      const { results, snapshots } = await setCardsDueDate(
        userId,
        [targetCard],
        options,
        now,
      )
      const updated = results[0]
      if (!updated) return

      const isFuture =
        Date.parse(updated.due) >= getNextStudyDayRollover(now).getTime()
      if (isFuture) {
        setQueue((prev) =>
          promoteReadyCard(
            prev.filter((c) => c.id !== targetCard.id),
            now,
          ),
        )
        typedAnswerRef.current = ''
        typeansFocusedRef.current = false
        setSubmittedTypedAnswer('')
        setIsFlipped(false)
        setPreviewIntervals(null)
        resetCardTimer()
      } else {
        setQueue((prev) =>
          prev.map((c) =>
            c.id === targetCard.id
              ? { ...c, due: updated.due, fsrs_state: updated.fsrs_state }
              : c,
          ),
        )
      }
      setCountsAnchor(now)

      const afterScheduleSnapshots = [
        {
          id: updated.id,
          fsrs_state: updated.fsrs_state,
          due: updated.due,
        },
      ]

      pushUndo({
        label: 'Set Due Date',
        deckId: targetCard.deck_id,
        cardId: targetCard.id,
        undo: async () => {
          await restoreCardsScheduleSnapshots(userId, snapshots)
          if (isMountedRef.current) {
            setQueue((prev) => [
              targetCard,
              ...prev.filter((c) => c.id !== targetCard.id),
            ])
            setCountsAnchor(new Date())
            typedAnswerRef.current = ''
            typeansFocusedRef.current = false
            setSubmittedTypedAnswer('')
            setIsFlipped(false)
            setPreviewIntervals(null)
            resetCardTimer()
            triggerUndoFlash('Undid due date')
          }
        },
        redo: async () => {
          await restoreCardsScheduleSnapshots(userId, afterScheduleSnapshots)
          if (isMountedRef.current) {
            const redoNow = new Date()
            if (
              Date.parse(updated.due) >=
              getNextStudyDayRollover(redoNow).getTime()
            ) {
              setQueue((prev) =>
                promoteReadyCard(
                  prev.filter((c) => c.id !== targetCard.id),
                  redoNow,
                ),
              )
              typedAnswerRef.current = ''
              typeansFocusedRef.current = false
              setSubmittedTypedAnswer('')
              setIsFlipped(false)
              setPreviewIntervals(null)
              resetCardTimer()
            } else {
              setQueue((prev) =>
                prev.map((c) =>
                  c.id === targetCard.id
                    ? { ...c, due: updated.due, fsrs_state: updated.fsrs_state }
                    : c,
                ),
              )
            }
            setCountsAnchor(redoNow)
            triggerUndoFlash('Redid due date')
          }
        },
      })

      onNotify(
        updated.days === 0
          ? 'Due date set to today'
          : `Due date set to ${updated.days} ${updated.days === 1 ? 'day' : 'days'} from now`,
        'info',
        { canUndo: true },
      )
    },
    [currentCard, userId, pushUndo, resetCardTimer, triggerUndoFlash, onNotify],
  )

  // Reset active card back to New via ResetCardModal with Global Undo & Redo
  const handleConfirmReset = useCallback(
    async (options: ResetCardSubmitOptions) => {
      if (!currentCard) return
      const targetCard = currentCard
      const now = new Date()

      const res = await resetCards(userId, [targetCard], options, now)
      if (res.resetCount === 0) return

      setQueue((prev) =>
        promoteReadyCard(
          prev.filter((c) => c.id !== targetCard.id),
          now,
        ),
      )
      setCountsAnchor(now)
      typedAnswerRef.current = ''
      typeansFocusedRef.current = false
      setSubmittedTypedAnswer('')
      setIsFlipped(false)
      setPreviewIntervals(null)
      resetCardTimer()
      void onRefreshDecks()

      pushUndo({
        label: 'Reset',
        deckId: targetCard.deck_id,
        cardId: targetCard.id,
        meta: {
          deckId: targetCard.deck_id,
          cardId: targetCard.id,
        },
        undo: async () => {
          await undoCardsReset(
            userId,
            res.beforeSnapshots,
            res.manualResetRevlogs,
          )
          if (isMountedRef.current) {
            setQueue((prev) => [
              targetCard,
              ...prev.filter((c) => c.id !== targetCard.id),
            ])
            setCountsAnchor(new Date())
            typedAnswerRef.current = ''
            typeansFocusedRef.current = false
            setSubmittedTypedAnswer('')
            setIsFlipped(false)
            setPreviewIntervals(null)
            resetCardTimer()
            triggerUndoFlash('Undid reset')
            void onRefreshDecks()
          }
        },
        redo: async () => {
          await redoCardsReset(
            userId,
            res.afterSnapshots,
            res.manualResetRevlogs,
          )
          if (isMountedRef.current) {
            const redoNow = new Date()
            setQueue((prev) =>
              promoteReadyCard(
                prev.filter((c) => c.id !== targetCard.id),
                redoNow,
              ),
            )
            setCountsAnchor(redoNow)
            typedAnswerRef.current = ''
            typeansFocusedRef.current = false
            setSubmittedTypedAnswer('')
            setIsFlipped(false)
            setPreviewIntervals(null)
            resetCardTimer()
            triggerUndoFlash('Redid reset')
            void onRefreshDecks()
          }
        },
      })

      onNotify('Card reset to New', 'info', { canUndo: true })
    },
    [
      currentCard,
      userId,
      pushUndo,
      resetCardTimer,
      triggerUndoFlash,
      onRefreshDecks,
      onNotify,
    ],
  )

  // Open Delete Note confirmation modal with exact card count for this note
  const handleStartDeleteNote = useCallback(async () => {
    if (!currentCard || busy) return
    const target = currentCard
    setShowMoreMenu(false)
    setError(null)
    try {
      const cardCount = await countCardsForNote(userId, target.note_id)
      setDeleteConfirmTarget({ card: target, cardCount: Math.max(1, cardCount) })
    } catch {
      setDeleteConfirmTarget({ card: target, cardCount: 1 })
    }
  }, [currentCard, busy, userId])

  // Confirm Delete Note: snapshot notes + cards + revlog BEFORE deleting, push global Undo
  const handleConfirmDeleteNote = useCallback(async () => {
    if (!deleteConfirmTarget || deletingNote) return
    const targetCard = deleteConfirmTarget.card
    setDeletingNote(true)
    setError(null)

    try {
      const snapshot = await snapshotNotesForDeletion(userId, [
        targetCard.note_id,
      ])
      await deleteNotes(userId, [targetCard.note_id])

      const now = new Date()
      const removedFromQueue = queueRef.current.filter(
        (c) => c.note_id === targetCard.note_id,
      )
      const orderedRestored = [
        targetCard,
        ...removedFromQueue.filter((c) => c.id !== targetCard.id),
      ]

      setQueue((prev) =>
        promoteReadyCard(
          prev.filter((c) => c.note_id !== targetCard.note_id),
          now,
        ),
      )
      setCountsAnchor(now)
      setDeleteConfirmTarget(null)
      typedAnswerRef.current = ''
      typeansFocusedRef.current = false
      setSubmittedTypedAnswer('')
      setIsFlipped(false)
      setPreviewIntervals(null)
      resetCardTimer()

      pushUndo({
        label: 'Delete Note',
        deckId: targetCard.deck_id,
        cardId: targetCard.id,
        undo: async () => {
          await restoreDeletedNotesSnapshot(userId, snapshot)
          if (isMountedRef.current) {
            setQueue((prev) => {
              const existingIds = new Set(prev.map((c) => c.id))
              const toRestore = orderedRestored.filter(
                (c) => !existingIds.has(c.id),
              )
              return [...toRestore, ...prev]
            })
            setCountsAnchor(new Date())
            typedAnswerRef.current = ''
            typeansFocusedRef.current = false
            setSubmittedTypedAnswer('')
            setIsFlipped(false)
            setPreviewIntervals(null)
            resetCardTimer()
            triggerUndoFlash('Restored note')
          }
        },
        redo: async () => {
          await deleteNotes(userId, [targetCard.note_id])
          if (isMountedRef.current) {
            const redoNow = new Date()
            setQueue((prev) =>
              promoteReadyCard(
                prev.filter((c) => c.note_id !== targetCard.note_id),
                redoNow,
              ),
            )
            setCountsAnchor(redoNow)
            typedAnswerRef.current = ''
            typeansFocusedRef.current = false
            setSubmittedTypedAnswer('')
            setIsFlipped(false)
            setPreviewIntervals(null)
            resetCardTimer()
            triggerUndoFlash('Redid delete')
          }
        },
      })

      onNotify('Note deleted', 'info', { canUndo: true })
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete this note.'))
    } finally {
      setDeletingNote(false)
    }
  }, [
    deleteConfirmTarget,
    deletingNote,
    userId,
    pushUndo,
    resetCardTimer,
    triggerUndoFlash,
    onNotify,
  ])

  // Auto Advance engine (cleanly cancels on manual actions, pause, flip, card change, modal open, or unmount)
  useEffect(() => {
    if (
      loading ||
      busy ||
      !currentCard ||
      autoAdvancePaused ||
      anyModalOpen ||
      !autoAdvanceConfigured
    ) {
      return
    }

    const aa = currentCardOptions.auto_advance
    const delaySec = isFlipped ? aa.answerSeconds : aa.questionSeconds

    if (!delaySec || delaySec <= 0) {
      return
    }

    let cancelled = false
    let timeoutId: number | null = null

    const runAction = () => {
      if (cancelled) return
      if (!isFlipped) {
        if (aa.questionAction === 'show_answer') {
          void dispatchCommandRef.current('flip')
        } else if (aa.questionAction === 'bury_card') {
          void dispatchCommandRef.current('bury')
        } else {
          onNotify('Time to show answer', 'info')
        }
        return
      }

      switch (aa.answerAction) {
        case 'bury_card':
          void dispatchCommandRef.current('bury')
          break
        case 'answer_again':
          void dispatchCommandRef.current('rate-again')
          break
        case 'answer_hard':
          void dispatchCommandRef.current(
            simpleGradingMode ? 'rate-good' : 'rate-hard',
          )
          break
        case 'answer_good':
          void dispatchCommandRef.current('rate-good')
          break
        case 'answer_easy':
          void dispatchCommandRef.current(
            simpleGradingMode ? 'rate-good' : 'rate-easy',
          )
          break
        case 'show_reminder':
          onNotify('Time to rate card', 'info')
          break
      }
    }

    const startCountdown = () => {
      if (cancelled) return
      timeoutId = window.setTimeout(runAction, Math.round(delaySec * 1000))
    }

    const idleCallbacks = audioIdleCallbacksRef.current
    let idleCb: (() => void) | null = null
    if (aa.waitForAudio && isAudioPlayingRef.current) {
      idleCb = () => {
        startCountdown()
      }
      idleCallbacks.add(idleCb)
    } else {
      startCountdown()
    }

    return () => {
      cancelled = true
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId)
      }
      if (idleCb) {
        idleCallbacks.delete(idleCb)
      }
    }
  }, [
    loading,
    busy,
    currentCard,
    isFlipped,
    autoAdvancePaused,
    anyModalOpen,
    autoAdvanceConfigured,
    currentCardOptions.auto_advance,
    simpleGradingMode,
    onNotify,
  ])

  // Desktop keyboard shortcuts wired to the central command handler
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (anyModalOpen) {
        return
      }
      if (event.repeat) {
        return
      }
      if (typeansFocusedRef.current || isEditableElement(event.target)) {
        return
      }

      // Ctrl/Cmd shortcuts: Reset (Ctrl+Alt+N), Flags (0-7), Set Due Date (Ctrl+Shift+D)
      if (event.ctrlKey || event.metaKey) {
        if (
          event.altKey &&
          !event.shiftKey &&
          (event.key.toLowerCase() === 'n' || event.code === 'KeyN')
        ) {
          if (currentCard && !busy) {
            event.preventDefault()
            setShowMoreMenu(false)
            setShowResetModal(true)
          }
          return
        }

        if (event.altKey) {
          return
        }

        if (event.shiftKey && event.key.toLowerCase() === 'd') {
          if (currentCard && !busy) {
            event.preventDefault()
            setShowMoreMenu(false)
            setShowSetDueDateModal(true)
          }
          return
        }

        if (!event.shiftKey && event.key >= '0' && event.key <= '7') {
          if (currentCard && !busy) {
            event.preventDefault()
            const flagNum = Number(event.key) as CardFlag
            void handleSetCardFlag(flagNum, flagNum !== 0)
          }
          return
        }
        return
      }

      if (event.altKey) {
        return
      }

      if (event.key === '?') {
        event.preventDefault()
        setShowControlsGuide(true)
        return
      }

      // Shift+A toggles Auto Advance pause/resume when configured
      if (event.shiftKey && event.key.toLowerCase() === 'a') {
        if (autoAdvanceConfigured) {
          event.preventDefault()
          setAutoAdvancePaused((prev) => {
            const next = !prev
            onNotify(
              next ? 'Auto Advance paused' : 'Auto Advance resumed',
              'info',
            )
            return next
          })
        }
        return
      }

      if (event.shiftKey) return

      const isInteractiveControl =
        event.target instanceof HTMLButtonElement ||
        event.target instanceof HTMLAnchorElement

      if (
        (event.code === 'Space' || event.key === ' ' || event.key === 'Enter') &&
        !isInteractiveControl
      ) {
        event.preventDefault()
        if (!isFlipped) {
          void dispatchCommand('flip')
        } else {
          void dispatchCommand('rate-good')
        }
        return
      }

      switch (event.key.toLowerCase()) {
        case '1':
          void dispatchCommand('rate-again')
          break
        case '2':
          void dispatchCommand(simpleGradingMode ? 'rate-good' : 'rate-hard')
          break
        case '3':
          if (!simpleGradingMode) {
            void dispatchCommand('rate-good')
          }
          break
        case '4':
          if (!simpleGradingMode) {
            void dispatchCommand('rate-easy')
          }
          break
        case 'z':
          void dispatchCommand('undo')
          break
        case 'b':
          void dispatchCommand('bury')
          break
        case 's':
          void dispatchCommand('suspend')
          break
        case 'r':
          if (currentSideReplaySounds.length > 0) {
            void playSoundSequence(currentSideReplaySounds)
          }
          break
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [
    anyModalOpen,
    currentCard,
    busy,
    handleSetCardFlag,
    dispatchCommand,
    isFlipped,
    simpleGradingMode,
    autoAdvanceConfigured,
    currentSideReplaySounds,
    playSoundSequence,
    onNotify,
  ])

  // Native outer touch handlers on full study <main> canvas.
  // Uses `{ passive: false }` on `touchmove` so horizontal swipes call `preventDefault()`
  // and stop Android Chrome from hijacking the gesture with `touchcancel`, while keeping
  // vertical scrolling completely native.
  useEffect(() => {
    const el = studyMainRef.current
    if (!el) return

    function onTouchStart(event: globalThis.TouchEvent) {
      if (!touchGesturesEnabledRef.current || anyModalOpenRef.current) {
        outerSingleTouchRef.current = null
        outerTwoFingerTouchRef.current = null
        setDragFeedback(IDLE_DRAG_FEEDBACK)
        return
      }

      const count = event.touches.length

      if (count === 1) {
        const touch = event.touches[0]
        const now = Date.now()
        const viewportWidth =
          window.innerWidth || document.documentElement.clientWidth
        const inDeadzone =
          touch.clientX < EDGE_DEADZONE_PX ||
          (viewportWidth > 0 &&
            touch.clientX > viewportWidth - EDGE_DEADZONE_PX)

        outerSingleTouchRef.current = {
          id: touch.identifier,
          startX: touch.clientX,
          startY: touch.clientY,
          lastX: touch.clientX,
          lastY: touch.clientY,
          startTime: now,
          samples: [{ x: touch.clientX, t: now }],
          interactive: isInteractiveTouchTarget(event.target),
          editable: isEditableTouchTarget(event.target),
          editableFocusedAtStart: isEditableActiveElement(),
          hadSelectionAtStart: hasActiveTextSelection(),
          inDeadzone,
          axisLock: 'undecided',
          maxDist: 0,
        }
        outerTwoFingerTouchRef.current = null
        setDragFeedback(IDLE_DRAG_FEEDBACK)
        return
      }

      if (count === 2) {
        const prevSingle = outerSingleTouchRef.current
        const firstTime = prevSingle ? prevSingle.startTime : Date.now()
        const movedBeforeSecond = Boolean(
          prevSingle && prevSingle.maxDist > TWO_FINGER_MAX_DISTANCE_PX,
        )
        const editableInvolved =
          Boolean(
            prevSingle &&
              (prevSingle.editable || prevSingle.editableFocusedAtStart),
          ) ||
          isEditableTouchTarget(event.target) ||
          isEditableActiveElement()
        const selectionInvolved =
          Boolean(prevSingle?.hadSelectionAtStart) || hasActiveTextSelection()

        outerSingleTouchRef.current = null
        setDragFeedback(IDLE_DRAG_FEEDBACK)

        if (outerTwoFingerTouchRef.current?.invalid) return

        const starts = new Map<number, { x: number; y: number }>()
        for (let i = 0; i < event.touches.length; i += 1) {
          const pt = event.touches[i]
          if (prevSingle && pt.identifier === prevSingle.id) {
            starts.set(pt.identifier, {
              x: prevSingle.startX,
              y: prevSingle.startY,
            })
          } else {
            starts.set(pt.identifier, { x: pt.clientX, y: pt.clientY })
          }
        }

        outerTwoFingerTouchRef.current = {
          startTime: firstTime,
          starts,
          maxTouches: 2,
          invalid: movedBeforeSecond || editableInvolved || selectionInvolved,
        }
        return
      }

      // 3+ fingers: invalidate
      outerSingleTouchRef.current = null
      setDragFeedback(IDLE_DRAG_FEEDBACK)
      outerTwoFingerTouchRef.current = {
        startTime: Date.now(),
        starts: new Map(),
        maxTouches: count,
        invalid: true,
      }
    }

    function onTouchMove(event: globalThis.TouchEvent) {
      if (!touchGesturesEnabledRef.current || anyModalOpenRef.current) return

      const twoFinger = outerTwoFingerTouchRef.current
      if (twoFinger) {
        if (!twoFinger.invalid) {
          for (let i = 0; i < event.touches.length; i += 1) {
            const pt = event.touches[i]
            const orig = twoFinger.starts.get(pt.identifier)
            if (
              orig &&
              Math.hypot(pt.clientX - orig.x, pt.clientY - orig.y) >
                TWO_FINGER_MAX_DISTANCE_PX
            ) {
              twoFinger.invalid = true
              break
            }
          }
        }
        return
      }

      const single = outerSingleTouchRef.current
      if (!single || event.touches.length !== 1) return

      const touch = event.touches[0]
      if (touch.identifier !== single.id) return

      const now = Date.now()
      const dx = touch.clientX - single.startX
      const dy = touch.clientY - single.startY
      const absX = Math.abs(dx)
      const dist = Math.hypot(dx, dy)

      single.lastX = touch.clientX
      single.lastY = touch.clientY
      if (dist > single.maxDist) {
        single.maxDist = dist
      }
      pushRecentTouchSample(single.samples, touch.clientX, now)

      if (!currentCardRef.current || !isFlippedRef.current) return
      if (single.inDeadzone || single.interactive || single.hadSelectionAtStart) {
        return
      }

      single.axisLock = resolveAxisLock(single.axisLock, dx, dy)

      if (single.axisLock === 'horizontal') {
        if (hasActiveTextSelection()) {
          single.axisLock = 'vertical'
          setDragFeedback(IDLE_DRAG_FEEDBACK)
          return
        }
        if (event.cancelable) {
          event.preventDefault()
        }
        if (absX >= SWIPE_FEEDBACK_START_PX) {
          const vx = computeRecentVelocityX(single.samples, touch.clientX, now)
          const thresholdMet = isHorizontalSwipeTriggered(
            dx,
            dy,
            vx,
            'horizontal',
          )
          setDragFeedback({
            scope: currentDragScopeRef.current,
            dx,
            thresholdMet,
            active: true,
          })
        } else {
          setDragFeedback(IDLE_DRAG_FEEDBACK)
        }
      }
    }

    function onTouchEnd(event: globalThis.TouchEvent) {
      lastTouchEndMsRef.current = Date.now()

      if (!touchGesturesEnabledRef.current || anyModalOpenRef.current) {
        outerSingleTouchRef.current = null
        outerTwoFingerTouchRef.current = null
        setDragFeedback(IDLE_DRAG_FEEDBACK)
        return
      }

      const twoFinger = outerTwoFingerTouchRef.current
      if (twoFinger) {
        if (!twoFinger.invalid) {
          for (let i = 0; i < event.changedTouches.length; i += 1) {
            const ct = event.changedTouches[i]
            const orig = twoFinger.starts.get(ct.identifier)
            if (
              orig &&
              Math.hypot(ct.clientX - orig.x, ct.clientY - orig.y) >
                TWO_FINGER_MAX_DISTANCE_PX
            ) {
              twoFinger.invalid = true
            }
          }
        }

        if (event.touches.length === 0) {
          const valid =
            !twoFinger.invalid &&
            twoFinger.maxTouches === 2 &&
            Date.now() - twoFinger.startTime <= TWO_FINGER_MAX_DURATION_MS &&
            !hasActiveTextSelection()
          outerTwoFingerTouchRef.current = null
          if (valid) {
            void dispatchCommandRef.current('undo')
          }
        }
        return
      }

      const state = outerSingleTouchRef.current
      outerSingleTouchRef.current = null
      setDragFeedback(IDLE_DRAG_FEEDBACK)

      if (!state) return

      let ended: Touch | null = null
      for (let i = 0; i < event.changedTouches.length; i += 1) {
        if (event.changedTouches[i].identifier === state.id) {
          ended = event.changedTouches[i]
          break
        }
      }
      if (!ended) return

      const endT = Date.now()
      const dx = ended.clientX - state.startX
      const dy = ended.clientY - state.startY
      const duration = endT - state.startTime

      if (state.hadSelectionAtStart || hasActiveTextSelection()) return
      if (!currentCardRef.current) return

      if (isFlippedRef.current) {
        const vx = computeRecentVelocityX(state.samples, ended.clientX, endT)
        if (
          !state.inDeadzone &&
          !state.interactive &&
          isHorizontalSwipeTriggered(dx, dy, vx, state.axisLock)
        ) {
          void dispatchCommandRef.current(dx > 0 ? 'rate-good' : 'rate-again')
        }
        return
      }

      if (
        !state.interactive &&
        !state.editableFocusedAtStart &&
        state.maxDist <= TAP_MAX_DISTANCE_PX &&
        Math.hypot(dx, dy) <= TAP_MAX_DISTANCE_PX &&
        duration <= TAP_MAX_DURATION_MS
      ) {
        void dispatchCommandRef.current('flip')
      }
    }

    function onTouchCancel() {
      const state = outerSingleTouchRef.current
      outerSingleTouchRef.current = null
      outerTwoFingerTouchRef.current = null
      setDragFeedback(IDLE_DRAG_FEEDBACK)

      if (
        !touchGesturesEnabledRef.current ||
        anyModalOpenRef.current ||
        !state ||
        !currentCardRef.current ||
        !isFlippedRef.current ||
        state.axisLock !== 'horizontal' ||
        state.inDeadzone ||
        state.interactive ||
        state.hadSelectionAtStart ||
        hasActiveTextSelection()
      ) {
        return
      }

      const now = Date.now()
      const dx = state.lastX - state.startX
      const dy = state.lastY - state.startY
      const vx = computeRecentVelocityX(state.samples, state.lastX, now)
      if (isHorizontalSwipeTriggered(dx, dy, vx, 'horizontal')) {
        void dispatchCommandRef.current(dx > 0 ? 'rate-good' : 'rate-again')
      }
    }

    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: false })
    el.addEventListener('touchend', onTouchEnd, { passive: true })
    el.addEventListener('touchcancel', onTouchCancel, { passive: true })

    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchCancel)
    }
  }, [])

  function handleCanvasClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (Date.now() - lastTouchEndMsRef.current < 500) {
      return
    }
    if (
      isInteractiveTouchTarget(event.target) ||
      isEditableActiveElement() ||
      hasActiveTextSelection()
    ) {
      return
    }
    if (!isFlipped && currentCard) {
      void dispatchCommand('flip')
    }
  }

  const activeDragFeedback =
    touchGesturesEnabled &&
    !anyModalOpen &&
    dragFeedback.scope === currentDragScope
      ? dragFeedback
      : IDLE_DRAG_FEEDBACK

  const visualDragOffset = computeVisualDragOffset(activeDragFeedback.dx)
  const dragDirection: 'left' | 'right' | null =
    activeDragFeedback.active &&
    Math.abs(activeDragFeedback.dx) >= SWIPE_FEEDBACK_START_PX
      ? activeDragFeedback.dx < 0
        ? 'left'
        : 'right'
      : null
  const dragProgressOpacity =
    dragDirection !== null
      ? Math.min(
          1,
          0.4 +
            ((Math.abs(activeDragFeedback.dx) - SWIPE_FEEDBACK_START_PX) /
              Math.max(1, SWIPE_THRESHOLD_PX - SWIPE_FEEDBACK_START_PX)) *
              0.6,
        )
      : 0

  const undoTooltip = isFlipped
    ? 'Unflip (Z)'
    : canGlobalUndo
      ? `Undo ${topUndoLabel ?? 'Action'} (Ctrl+Z)`
      : 'Nothing to undo'

  const redoTooltip = canRedo
    ? `Redo ${topRedoLabel ?? 'Action'} (Ctrl+Y)`
    : 'Nothing to redo'

  const shortcutLegend = useMemo(() => {
    const parts: string[] = []
    if (isFlipped) {
      if (simpleGradingMode) {
        parts.push('1 Again', '2 / Space / Enter Good')
      } else {
        parts.push('1 Again', '2 Hard', '3 / Space / Enter Good', '4 Easy')
      }
    } else {
      parts.push('Space / Enter Show Answer')
    }
    parts.push('Z Undo', 'B Bury', 'S Suspend')
    if (currentSideReplaySounds.length > 0) {
      parts.push('R Replay Audio')
    }
    if (autoAdvanceConfigured) {
      parts.push('Shift+A Auto Advance')
    }
    parts.push('? Controls')
    return parts.join(' · ')
  }, [
    isFlipped,
    simpleGradingMode,
    currentSideReplaySounds.length,
    autoAdvanceConfigured,
  ])

  const cardBorderFeedbackClass =
    dragDirection === 'left' && activeDragFeedback.thresholdMet
      ? 'border-rating-again/70'
      : dragDirection === 'right' && activeDragFeedback.thresholdMet
        ? 'border-rating-good/70'
        : 'border-border'

  return (
    <div className="flex min-h-dvh flex-col bg-bg text-text">
      {/* Slim zero-distraction top bar */}
      <header className="sticky top-0 z-20 border-b border-border bg-surface">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-1.5 px-2 sm:gap-2 sm:px-4">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-3">
            <button
              type="button"
              onClick={onExit}
              aria-label="Back to Decks"
              title="Back to Decks"
              className="inline-flex min-h-[44px] min-w-[40px] shrink-0 items-center justify-center rounded-md border border-border bg-surface px-2 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px] sm:min-w-0 sm:px-3"
            >
              <span aria-hidden="true">←</span>
              <span className="ml-1 hidden sm:inline">Decks</span>
            </button>

            <div className="flex min-w-0 items-center gap-2">
              <span className="hidden truncate font-serif text-sm font-semibold text-text sm:inline sm:text-base">
                {deck.name}
              </span>
              <QueueCounters counts={queueCounts} compact />
            </div>
          </div>

          {/* Right side: optional quiet timer/auto pill + 4 clean icon buttons (Undo, Redo, Controls ?, More ⋮) */}
          <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
            {currentCard && currentCardOptions.show_timer && (
              <span
                aria-label="Elapsed answer time"
                className="mr-1 hidden rounded-sm border border-border bg-bg px-2 py-1 font-mono text-[11px] tabular-nums text-text-muted sm:inline-block"
              >
                {formatTimerMmSs(displayElapsedMs)}
              </span>
            )}

            {currentCard && autoAdvanceConfigured && (
              <button
                type="button"
                onClick={() => setAutoAdvancePaused((prev) => !prev)}
                title="Toggle Auto Advance (Shift+A)"
                className={`mr-0.5 hidden min-h-[34px] items-center gap-1 rounded-sm border px-2 text-[11px] font-medium transition-colors sm:inline-flex ${
                  autoAdvancePaused
                    ? 'border-border bg-bg text-text-muted hover:text-text'
                    : 'border-accent/45 bg-accent/10 text-accent hover:bg-accent/15'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    autoAdvancePaused ? 'bg-text-muted' : 'bg-accent'
                  }`}
                />
                <span>{autoAdvancePaused ? 'Auto Paused' : 'Auto'}</span>
              </button>
            )}

            {/* 1. Undo (↶) */}
            <button
              type="button"
              disabled={!canUndoAction || busy || isHistoryBusy}
              onClick={() => void dispatchCommand('undo')}
              aria-label={undoTooltip}
              title={undoTooltip}
              className="inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-md border border-transparent text-text-muted transition-colors hover:border-border hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35 sm:min-w-[44px]"
            >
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
                <path d="M9 14 4 9l5-5" />
                <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
              </svg>
            </button>

            {/* 2. Redo (↷) */}
            <button
              type="button"
              disabled={!canRedo || busy || isHistoryBusy}
              onClick={() => void performRedo()}
              aria-label={redoTooltip}
              title={redoTooltip}
              className="inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-md border border-transparent text-text-muted transition-colors hover:border-border hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35 sm:min-w-[44px]"
            >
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
                <path d="m15 14 5-5-5-5" />
                <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
              </svg>
            </button>

            {/* 3. Controls Guide (?) */}
            <button
              type="button"
              onClick={() => setShowControlsGuide(true)}
              aria-label="Open Controls Guide"
              title="Controls Guide (?)"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-transparent text-text-muted transition-colors hover:border-border hover:bg-surface-subtle hover:text-text"
            >
              <span
                aria-hidden="true"
                className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-current text-[11px] font-semibold leading-none"
              >
                ?
              </span>
            </button>

            {/* 4. Unified More Menu (⋮) */}
            <div ref={moreMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setShowMoreMenu((prev) => !prev)}
                aria-label="Study menu"
                title="More actions"
                aria-haspopup="menu"
                aria-expanded={showMoreMenu}
                className={`inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-md border transition-colors sm:min-w-[44px] ${
                  showMoreMenu
                    ? 'border-border bg-surface-subtle text-text'
                    : 'border-transparent text-text-muted hover:border-border hover:bg-surface-subtle hover:text-text'
                }`}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="5" r="1.75" />
                  <circle cx="12" cy="12" r="1.75" />
                  <circle cx="12" cy="19" r="1.75" />
                </svg>
              </button>

              {showMoreMenu && (
                <div
                  role="menu"
                  aria-label="Study actions"
                  className="absolute right-0 mt-1.5 w-56 overflow-hidden rounded-md border border-border bg-surface py-1.5 text-text"
                >
                  {/* Card Section */}
                  <div className="px-3 pt-1 pb-1 text-[10px] font-semibold tracking-wider text-text-muted uppercase">
                    Card
                  </div>

                  {/* Compact one-tap Flag dot picker (0-7) */}
                  <div className="px-3 py-1.5">
                    <div className="mb-1.5 flex items-center justify-between text-[11px] text-text-muted">
                      <span>Flag</span>
                      <span className="font-medium text-text">
                        {currentCard && currentCard.flag > 0
                          ? CARD_FLAGS[currentCard.flag].name
                          : 'None'}
                      </span>
                    </div>
                    <div
                      role="group"
                      aria-label="Set card flag"
                      className="flex items-center justify-between gap-1"
                    >
                      <button
                        type="button"
                        disabled={!currentCard || busy}
                        onClick={() => {
                          setShowMoreMenu(false)
                          void handleSetCardFlag(0, false)
                        }}
                        title="Clear flag (Ctrl+0)"
                        aria-label="Clear flag"
                        className={`inline-flex h-6 w-6 items-center justify-center rounded-full border text-[11px] leading-none transition-transform hover:scale-110 disabled:opacity-40 ${
                          currentCard?.flag === 0
                            ? 'border-text bg-surface-subtle text-text'
                            : 'border-border bg-bg text-text-muted'
                        }`}
                      >
                        ×
                      </button>
                      {ACTIVE_CARD_FLAGS.map((flagMeta) => {
                        const isActive = currentCard?.flag === flagMeta.value
                        return (
                          <button
                            key={flagMeta.value}
                            type="button"
                            disabled={!currentCard || busy}
                            onClick={() => {
                              setShowMoreMenu(false)
                              void handleSetCardFlag(flagMeta.value, true)
                            }}
                            title={`${flagMeta.name} flag (Ctrl+${flagMeta.value})`}
                            aria-label={`${flagMeta.name} flag`}
                            aria-pressed={isActive}
                            className={`inline-flex h-6 w-6 items-center justify-center rounded-full transition-transform hover:scale-110 disabled:opacity-40 ${flagMeta.dotClass} ${
                              isActive
                                ? 'ring-2 ring-text ring-offset-1 ring-offset-surface'
                                : ''
                            }`}
                          />
                        )
                      })}
                    </div>
                  </div>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={!currentCard || busy}
                    onClick={() => {
                      setShowMoreMenu(false)
                      setShowEditNoteModal(true)
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span>Edit Card</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!currentCard || busy}
                    onClick={() => {
                      setShowMoreMenu(false)
                      setShowSetDueDateModal(true)
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span>Set Due Date</span>
                    <span className="font-mono text-[10px] text-text-muted">
                      Ctrl+⇧+D
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!currentCard || busy}
                    onClick={() => {
                      setShowMoreMenu(false)
                      setShowResetModal(true)
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span>Reset</span>
                    <span className="font-mono text-[10px] text-text-muted">
                      Ctrl+Alt+N
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!currentCard || busy}
                    onClick={() => {
                      setShowMoreMenu(false)
                      void dispatchCommand('bury')
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span>Bury Card</span>
                    <span className="font-mono text-[11px] text-text-muted">
                      B
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!currentCard || busy}
                    onClick={() => {
                      setShowMoreMenu(false)
                      void dispatchCommand('suspend')
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span>Suspend Card</span>
                    <span className="font-mono text-[11px] text-text-muted">
                      S
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!currentCard || busy}
                    onClick={() => void handleStartDeleteNote()}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-stamp transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span>Delete Note</span>
                  </button>

                  <div className="my-1.5 border-t border-border" />

                  {/* Deck Section */}
                  <div className="px-3 pt-1 pb-1 text-[10px] font-semibold tracking-wider text-text-muted uppercase">
                    Deck
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false)
                      setShowDeckOptionsModal(true)
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle"
                  >
                    <span>Deck Options</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false)
                      onBrowseDeck(deck.id)
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle"
                  >
                    <span>Browse Cards</span>
                  </button>

                  <div className="my-1.5 border-t border-border" />

                  {/* Appearance Section */}
                  <div className="px-3 pt-1 pb-1 text-[10px] font-semibold tracking-wider text-text-muted uppercase">
                    Appearance
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMoreMenu(false)
                      onToggleTheme()
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between px-3 text-left text-sm text-text transition-colors hover:bg-surface-subtle"
                  >
                    <span>{isDark ? 'Light Mode' : 'Dark Mode'}</span>
                    <span className="text-[11px] text-text-muted">
                      {isDark ? 'Washi' : 'Sumi'}
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Full-width study gesture surface (covers empty side margins on tablets too) */}
      <div
        ref={studyMainRef}
        className="flex w-full flex-1 flex-col touch-pan-y overscroll-x-none"
      >
        {/* Center study canvas */}
        <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-3 py-4 sm:px-4 sm:py-6">
        {error && (
          <div
            role="alert"
            className="mb-3 rounded-md border border-stamp/40 bg-stamp/5 px-4 py-2.5 text-sm text-stamp"
          >
            {error}
          </div>
        )}

        {loading ? (
          <div className="flex flex-1 items-center justify-center rounded-md border border-border bg-surface p-10 text-sm text-text-muted">
            Loading due cards…
          </div>
        ) : !currentCard ? (
          <div className="flex flex-1 flex-col items-center justify-center rounded-md border border-border bg-surface px-6 py-12 text-center touch-pan-y overscroll-x-none">
            <span className="inline-flex h-10 w-10 items-center justify-center rounded-[2px] bg-rating-good font-serif text-base font-semibold text-[#FCFBF8]">
              完
            </span>
            <h1 className="mt-4 font-serif text-xl font-semibold text-text">
              {reviewedCount > 0 ? 'Session complete' : 'All caught up'}
            </h1>
            <p className="mt-1.5 max-w-xs text-sm text-text-muted">
              {reviewedCount > 0
                ? `You reviewed ${reviewedCount} ${reviewedCount === 1 ? 'card' : 'cards'} in ${deck.name}.`
                : `No cards are due right now in ${deck.name}.`}
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
              {canGlobalUndo && (
                <button
                  type="button"
                  disabled={busy || isHistoryBusy}
                  onClick={() => void dispatchCommand('undo')}
                  className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
                >
                  Undo {topUndoLabel ?? 'Last Action'}
                </button>
              )}
              {canRedo && (
                <button
                  type="button"
                  disabled={busy || isHistoryBusy}
                  onClick={() => void performRedo()}
                  className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
                >
                  Redo {topRedoLabel ?? 'Action'}
                </button>
              )}
              <button
                type="button"
                onClick={onExit}
                className="min-h-[44px] rounded-md bg-accent px-5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90"
              >
                Back to Decks
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-1 flex-col">
            {/* Quiet metadata outside the iframe border so card background stays uninterrupted */}
            <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5 text-[11px] text-text-muted">
              <span className="min-w-0 truncate">
                <span className="font-serif font-medium text-text sm:hidden">
                  {deck.name} ·{' '}
                </span>
                {currentCard.noteType.name} ·{' '}
                {getCardTypeName(currentCard.noteType, currentCard.ord)}
                {currentCard.deck_id !== deck.id
                  ? ` · ${currentCard.deckName}`
                  : ''}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {currentCardOptions.show_timer && (
                  <span
                    aria-label="Elapsed answer time"
                    className="rounded-sm border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-text-muted sm:hidden"
                  >
                    {formatTimerMmSs(displayElapsedMs)}
                  </span>
                )}
                {autoAdvanceConfigured && (
                  <button
                    type="button"
                    onClick={() => setAutoAdvancePaused((prev) => !prev)}
                    aria-label="Toggle Auto Advance"
                    className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[10px] font-medium sm:hidden ${
                      autoAdvancePaused
                        ? 'border-border bg-surface text-text-muted'
                        : 'border-accent/45 bg-accent/10 text-accent'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 rounded-full ${
                        autoAdvancePaused ? 'bg-text-muted' : 'bg-accent'
                      }`}
                    />
                    <span>{autoAdvancePaused ? 'Paused' : 'Auto'}</span>
                  </button>
                )}
                {currentCard.flag > 0 && (
                  <span
                    aria-label={`${CARD_FLAGS[currentCard.flag].name} flag`}
                    title={`${CARD_FLAGS[currentCard.flag].name} flag`}
                    className={`inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5 text-[10px] font-semibold ${CARD_FLAGS[currentCard.flag].badgeClass}`}
                  >
                    <svg
                      width="10"
                      height="10"
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path d="M5 3v18h2v-7h12l-2.5-4.5L19 5H7V3H5z" />
                    </svg>
                    <span>{CARD_FLAGS[currentCard.flag].name}</span>
                  </span>
                )}
                <span>{isFlipped ? 'Answer' : 'Question'}</span>
              </div>
            </div>

            {/* Stationary clip container holding swipe edge pills and the movable card */}
            <div
              ref={cardClipRef}
              className="relative flex min-h-[320px] flex-1 overflow-x-clip"
            >
              <div
                onClick={handleCanvasClick}
                style={{
                  transform: `translateX(${visualDragOffset}px)`,
                  transition: activeDragFeedback.active
                    ? 'none'
                    : 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
                }}
                className={`relative min-h-[320px] flex-1 overflow-hidden rounded-md border bg-surface touch-pan-y overscroll-x-none transition-colors ${cardBorderFeedbackClass} ${
                  !isFlipped ? 'cursor-pointer' : ''
                }`}
              >
                {/* Persistent sandboxed iframes — mounted ONCE per session so document.fonts stays warm with zero FOUT */}
                <div
                  className={`absolute inset-0 h-full w-full ${
                    fontsVisible ? 'opacity-100' : 'opacity-0'
                  }`}
                >
                  <iframe
                    ref={setFrontIframeNode}
                    key="study-front-shell"
                    sandbox="allow-scripts"
                    srcDoc={frontShellSrcDoc}
                    onLoad={() => {
                      if (!frontShellReadyRef.current) {
                        frontShellReadyRef.current = true
                        setFrontShellBootSeq((prev) => prev + 1)
                      }
                    }}
                    title="Flashcard question"
                    aria-hidden={isFlipped}
                    className={`absolute inset-0 h-full w-full border-0 bg-transparent ${
                      isFlipped
                        ? 'z-0 opacity-0 pointer-events-none'
                        : 'z-10 opacity-100 pointer-events-auto'
                    }`}
                  />
                  <iframe
                    ref={setBackIframeNode}
                    key="study-back-shell"
                    sandbox="allow-scripts"
                    srcDoc={backShellSrcDoc}
                    onLoad={() => {
                      if (!backShellReadyRef.current) {
                        backShellReadyRef.current = true
                        setBackShellBootSeq((prev) => prev + 1)
                      }
                    }}
                    title="Flashcard answer"
                    aria-hidden={!isFlipped}
                    className={`absolute inset-0 h-full w-full border-0 bg-transparent ${
                      isFlipped
                        ? 'z-10 opacity-100 pointer-events-auto'
                        : 'z-0 opacity-0 pointer-events-none'
                    }`}
                  />
                </div>
              </div>

              {/* Clean directional edge pills during horizontal swipe on Back side */}
              {dragDirection === 'left' && (
                <div
                  aria-live="polite"
                  style={{ opacity: dragProgressOpacity }}
                  className="pointer-events-none absolute top-1/2 left-3 z-20 -translate-y-1/2"
                >
                  <span
                    className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                      activeDragFeedback.thresholdMet
                        ? 'border-rating-again bg-rating-again text-[#FCFBF8]'
                        : 'border-rating-again/60 bg-surface text-rating-again'
                    }`}
                  >
                    <span aria-hidden="true">←</span>
                    <span>Again</span>
                  </span>
                </div>
              )}

              {dragDirection === 'right' && (
                <div
                  aria-live="polite"
                  style={{ opacity: dragProgressOpacity }}
                  className="pointer-events-none absolute top-1/2 right-3 z-20 -translate-y-1/2"
                >
                  <span
                    className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                      activeDragFeedback.thresholdMet
                        ? 'border-rating-good bg-rating-good text-[#FCFBF8]'
                        : 'border-rating-good/60 bg-surface text-rating-good'
                    }`}
                  >
                    <span>Good</span>
                    <span aria-hidden="true">→</span>
                  </span>
                </div>
              )}

              {/* Brief Undo flash indicator */}
              {undoFlashText && (
                <div
                  role="status"
                  aria-live="polite"
                  className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center"
                >
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1 text-xs font-medium text-text">
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full bg-accent"
                    />
                    <span>{undoFlashText}</span>
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Quiet desktop shortcut legend — hidden on touch-primary devices (phones & tablets) */}
        {currentCard && !isTouchPrimary && (
          <div className="mt-2.5 flex justify-center">
            <button
              type="button"
              onClick={() => setShowControlsGuide(true)}
              className="rounded-sm px-2 py-0.5 text-center text-[11px] text-text-muted transition-colors hover:bg-surface-subtle hover:text-text"
            >
              {shortcutLegend}
            </button>
          </div>
        )}
        </main>
      </div>

      {/* Bottom thumb zone */}
      {currentCard && (
        <footer className="sticky bottom-0 z-20 border-t border-border bg-surface px-3 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:px-4">
          <div className="mx-auto max-w-3xl">
            {!isFlipped ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void dispatchCommand('flip')}
                className="min-h-[52px] w-full rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                Show Answer
              </button>
            ) : (
              <div
                className={`grid gap-2 ${
                  simpleGradingMode ? 'grid-cols-2' : 'grid-cols-4'
                }`}
              >
                {ratingButtons.map((btn) => (
                  <button
                    key={btn.command}
                    type="button"
                    disabled={busy}
                    onClick={() => void dispatchCommand(btn.command)}
                    className={`relative flex min-h-[56px] flex-col items-center justify-center overflow-hidden rounded-md border border-border bg-bg px-1.5 pt-2.5 pb-2 transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-50 ${btn.borderHoverClass}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`absolute inset-x-0 top-0 h-[3px] ${btn.accentBarClass}`}
                    />
                    <span className={`text-sm font-semibold ${btn.textClass}`}>
                      {btn.label}
                    </span>
                    <span className="mt-0.5 text-[11px] tabular-nums text-text-muted">
                      {previewIntervals?.[btn.grade] ?? '—'}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </footer>
      )}

      {showControlsGuide && (
        <ControlsGuideModal
          isTouchPrimary={isTouchPrimary}
          touchGesturesEnabled={touchGesturesEnabled}
          simpleGradingMode={simpleGradingMode}
          autoAdvanceConfigured={autoAdvanceConfigured}
          onToggleTouchGestures={onTouchGesturesEnabledChange}
          onClose={() => setShowControlsGuide(false)}
        />
      )}

      {showEditNoteModal && currentCard && (
        <EditNoteModal
          userId={userId}
          note={currentCard.note}
          noteType={currentCard.noteType}
          allDecks={allDecks}
          onSaved={handleEditNoteSaved}
          onClose={() => setShowEditNoteModal(false)}
          onNotify={onNotify}
        />
      )}

      {showSetDueDateModal && currentCard && (
        <SetDueDateModal
          cardCount={1}
          newCardCount={readFsrsBucketKind(currentCard.fsrs_state) === 'new' ? 1 : 0}
          onConfirm={handleConfirmSetDueDate}
          onClose={() => setShowSetDueDateModal(false)}
        />
      )}

      {showResetModal && currentCard && (
        <ResetCardModal
          cardCount={1}
          onConfirm={handleConfirmReset}
          onClose={() => setShowResetModal(false)}
        />
      )}

      {showDeckOptionsModal && (
        <DeckOptionsModal
          userId={userId}
          deck={deck}
          allDecks={allDecks}
          onClose={() => setShowDeckOptionsModal(false)}
          onSaved={async () => {
            await onRefreshDecks()
            setSessionReloadTick((t) => t + 1)
          }}
          onNotify={(text, tone, options) => onNotify(text, tone, options)}
        />
      )}

      {deleteConfirmTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="study-delete-note-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deletingNote) {
              setDeleteConfirmTarget(null)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-sm rounded-md border border-border bg-surface p-5 text-text">
            <h2
              id="study-delete-note-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Delete note?
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-text-muted">
              {deleteConfirmTarget.cardCount > 1
                ? `This will delete this note and all ${deleteConfirmTarget.cardCount} cards generated from it. You can immediately undo this action.`
                : 'This will delete this note and its card. You can immediately undo this action.'}
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deletingNote}
                onClick={() => setDeleteConfirmTarget(null)}
                className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingNote}
                onClick={() => void handleConfirmDeleteNote()}
                className="min-h-[40px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {deletingNote ? 'Deleting…' : 'Delete Note'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
