import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type TouchEvent,
} from 'react'
import { Rating, State, type Grade } from 'ts-fsrs'
import {
  getCardTypeName,
  renderAnkiCardSides,
} from '../lib/ankiTemplates'
import {
  buildCardDocument,
  formatInterval,
  getNextFourAmLocal,
} from '../lib/cardRenderer'
import {
  addTagToNote,
  bulkSetCardsBuriedUntil,
  buryCard,
  burySiblingCards,
  fetchDueStudyCards,
  fetchUpcomingReviewLoadByDate,
  removeTagFromNote,
  saveCardReview,
  suspendCard,
  undoCardReview,
} from '../lib/db'
import {
  DEFAULT_AUTO_ADVANCE,
  DEFAULT_EASY_DAYS,
  DEFAULT_PRESET_VALUES,
  fetchResolvedDeckContext,
  type ResolvedDeckOptions,
} from '../lib/deckOptions'
import { getSubtreeDeckIds } from '../lib/deckTree'
import { formatFriendlyError } from '../lib/errors'
import { loadDriveFontBuffers, type DriveFontBuffer } from '../lib/fontCss'
import {
  getFsrsScheduler,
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
} from '../lib/queueCounts'
import { buildStudyQueue, pickNextReadyCardIndex } from '../lib/studyQueue'
import type {
  DeckWithCounts,
  StudyCard,
  StudyCommand,
  UndoReviewSnapshot,
  UserFont,
} from '../types/kioku'
import { QueueCounters } from './QueueCounters'
import { ThemeToggle } from './ThemeToggle'

interface StudyScreenProps {
  userId: string
  deck: DeckWithCounts
  allDecks: DeckWithCounts[]
  userFonts: UserFont[]
  isDark: boolean
  simpleGradingMode: boolean
  onToggleTheme: () => void
  onExit: () => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

type PreviewIntervals = Record<Grade, string>

interface SwipeHint {
  label: string
  toneClass: string
}

const SWIPE_THRESHOLD_PX = 56
const TAP_MAX_DISTANCE_PX = 12
const TAP_MAX_DURATION_MS = 350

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

function computeSwipeCommand(
  dx: number,
  dy: number,
  isFlipped: boolean,
  canUndo: boolean,
  simpleGradingMode: boolean,
): { command: StudyCommand; hint: SwipeHint } | null {
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)

  if (absX >= SWIPE_THRESHOLD_PX && absX > absY * 1.25) {
    if (!isFlipped) return null
    if (dx < 0) {
      return {
        command: 'rate-again',
        hint: {
          label: '← Again',
          toneClass: 'border-rating-again/50 text-rating-again',
        },
      }
    }
    return {
      command: 'rate-good',
      hint: {
        label: 'Good →',
        toneClass: 'border-rating-good/50 text-rating-good',
      },
    }
  }

  if (absY >= SWIPE_THRESHOLD_PX && absY > absX * 1.25) {
    if (dy < 0) {
      if (!isFlipped || simpleGradingMode) return null
      return {
        command: 'rate-easy',
        hint: {
          label: '↑ Easy',
          toneClass: 'border-rating-easy/50 text-rating-easy',
        },
      }
    }
    if (!canUndo) return null
    return {
      command: 'undo',
      hint: {
        label: '↓ Undo',
        toneClass: 'border-border text-text',
      },
    }
  }

  return null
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

interface ExtendedUndoSnapshot extends UndoReviewSnapshot {
  removedSiblingCards?: StudyCard[]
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
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  )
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
  onToggleTheme,
  onExit,
  onNotify,
}: StudyScreenProps) {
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
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [isFlipped, setIsFlipped] = useState(false)
  const [submittedTypedAnswer, setSubmittedTypedAnswer] = useState('')
  const [previewIntervals, setPreviewIntervals] =
    useState<PreviewIntervals | null>(null)
  const [lastUndo, setLastUndo] = useState<ExtendedUndoSnapshot | null>(null)
  const [reviewedCount, setReviewedCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [swipeHint, setSwipeHint] = useState<SwipeHint | null>(null)
  const [driveFontBuffers, setDriveFontBuffers] = useState<DriveFontBuffer[]>([])
  const [resolvedMedia, setResolvedMedia] =
    useState<ResolvedCardMediaState | null>(null)
  const [resolvedImages, setResolvedImages] =
    useState<ResolvedCardImagesState | null>(null)

  // Timer & Auto Advance state
  const [displayElapsedMs, setDisplayElapsedMs] = useState(0)
  const [autoAdvancePaused, setAutoAdvancePaused] = useState(false)

  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(
    null,
  )
  const lastTouchEndMsRef = useRef<number>(0)
  const frontIframeRef = useRef<HTMLIFrameElement>(null)
  const backIframeRef = useRef<HTMLIFrameElement>(null)
  const readyFramesRef = useRef<Set<string>>(new Set())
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
  const canUndoAction = isFlipped || lastUndo !== null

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

  // Initial session load: resolve options, daily limits, per-deck FSRS-6 schedulers, and build ordered queue
  useEffect(() => {
    let cancelled = false
    const now = new Date()
    const subtreeIds = getSubtreeDeckIds(deck, allDecks)

    Promise.all([
      getFsrsScheduler(),
      fetchDueStudyCards(userId, deck, allDecks),
      fetchResolvedDeckContext(userId, allDecks, now).catch(() => null),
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
          deck.id,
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
              selectedDeck: deck,
              allDecks,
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
  }, [userId, deck, allDecks])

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

  // Load & cache raw ArrayBuffers for Google Drive-backed custom fonts in memory
  useEffect(() => {
    let cancelled = false

    loadDriveFontBuffers(userFonts)
      .then((buffers) => {
        if (!cancelled) {
          setDriveFontBuffers(buffers)
        }
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [userFonts])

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

  const frontFrameId = currentCard
    ? `front:${currentCard.id}:${isDark ? 'dark' : 'light'}`
    : 'front'
  const backFrameId = currentCard
    ? `back:${currentCard.id}:${isDark ? 'dark' : 'light'}`
    : 'back'

  const injectAssetsIntoFrame = useCallback(
    (side: 'front' | 'back') => {
      if (!currentCard) return
      const iframe =
        side === 'front' ? frontIframeRef.current : backIframeRef.current
      const targetWindow = iframe?.contentWindow
      if (!targetWindow) return

      const sideImages =
        resolvedImages?.cardId === currentCard.id ? resolvedImages[side] : {}
      const hasImages = Object.keys(sideImages).length > 0
      const hasFonts = driveFontBuffers.length > 0
      if (!hasFonts && !hasImages) return

      const fontsPayload = driveFontBuffers.map((font) => ({
        familyName: font.familyName,
        bytes: new Uint8Array(font.buffer),
      }))

      targetWindow.postMessage(
        {
          type: 'kioku-inject-assets',
          fonts: fontsPayload,
          images: sideImages,
        },
        '*',
      )
    },
    [currentCard, driveFontBuffers, resolvedImages],
  )

  useEffect(() => {
    if (!currentCard) return
    if (readyFramesRef.current.has(frontFrameId)) {
      injectAssetsIntoFrame('front')
    }
    if (readyFramesRef.current.has(backFrameId)) {
      injectAssetsIntoFrame('back')
    }
  }, [currentCard, frontFrameId, backFrameId, injectAssetsIntoFrame])

  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      const fromFront =
        frontIframeRef.current?.contentWindow !== null &&
        event.source === frontIframeRef.current?.contentWindow
      const fromBack =
        backIframeRef.current?.contentWindow !== null &&
        event.source === backIframeRef.current?.contentWindow
      if (!fromFront && !fromBack) return

      const payload = event.data as {
        type?: unknown
        frameId?: unknown
        filename?: unknown
        value?: unknown
      } | null
      if (!payload) return

      if (
        payload.type === 'kioku-frame-ready' &&
        typeof payload.frameId === 'string'
      ) {
        if (fromFront && payload.frameId === frontFrameId) {
          readyFramesRef.current.add(frontFrameId)
          injectAssetsIntoFrame('front')
        } else if (fromBack && payload.frameId === backFrameId) {
          readyFramesRef.current.add(backFrameId)
          injectAssetsIntoFrame('back')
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
  }, [frontFrameId, backFrameId, injectAssetsIntoFrame, playSoundByFilename])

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

  // Only legacy Supabase Storage fonts belong in the iframe key
  const legacyFontsKey = useMemo(
    () =>
      userFonts
        .filter((f) => !f.drive_file_id && Boolean(f.public_url))
        .map((f) => `${f.id}:${f.family_name}:${f.public_url ?? ''}`)
        .join('|'),
    [userFonts],
  )

  const frontSrcDoc = useMemo(() => {
    if (!currentCard || !renderedSides) return ''
    const rawFront = renderedSides.frontHtml
    if (!currentCardResolvedMedia && hasPotentialMedia(rawFront)) {
      return ''
    }
    const renderedHtml = currentCardResolvedMedia?.frontHtml ?? rawFront
    return buildCardDocument({
      noteType: currentCard.noteType,
      fields: currentCard.note.fields,
      side: 'front',
      isDark,
      frameId: frontFrameId,
      userFonts,
      renderedHtml,
    })
  }, [
    currentCard,
    renderedSides,
    currentCardResolvedMedia,
    isDark,
    frontFrameId,
    userFonts,
  ])

  const backSrcDoc = useMemo(() => {
    if (!currentCard || !renderedSides) return ''
    const rawBack = renderedSides.backHtml
    if (!currentCardResolvedMedia && hasPotentialMedia(rawBack)) {
      return ''
    }
    const renderedHtml = currentCardResolvedMedia?.backHtml ?? rawBack
    return buildCardDocument({
      noteType: currentCard.noteType,
      fields: currentCard.note.fields,
      side: 'back',
      isDark,
      frameId: backFrameId,
      userFonts,
      renderedHtml,
    })
  }, [
    currentCard,
    renderedSides,
    currentCardResolvedMedia,
    isDark,
    backFrameId,
    userFonts,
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
        // Step 1: If Answer is showing, unflip back to Question without touching DB.
        if (isFlipped) {
          frozenAnswerElapsedMsRef.current = null
          setIsFlipped(false)
          setPreviewIntervals(null)
          return
        }

        // Step 2: On Question side, roll back the last reviewed card if one exists.
        if (!lastUndo) return
        setBusy(true)
        try {
          const undoScheduler =
            schedulersByDeckId.get(lastUndo.studyCard.deck_id) ??
            defaultScheduler ??
            currentCardScheduler

          const rolledBackCard = undoScheduler.rollback({
            card: lastUndo.updatedFsrsCard,
            revlog: lastUndo.revlog,
          })

          await undoCardReview({
            userId,
            cardId: lastUndo.studyCard.id,
            restoredCard: rolledBackCard,
            revlogId: lastUndo.revlogId,
            unsuspend: Boolean(lastUndo.suspendedByLeech),
          })

          if (lastUndo.addedLeechTag) {
            await removeTagFromNote(userId, lastUndo.studyCard.note.id, 'leech')
          }

          if (
            lastUndo.buriedSiblingIds &&
            lastUndo.buriedSiblingIds.length > 0
          ) {
            await bulkSetCardsBuriedUntil(
              userId,
              lastUndo.buriedSiblingIds,
              null,
            )
          }

          const restoredStudyCard: StudyCard = {
            ...lastUndo.studyCard,
            fsrs_state: rolledBackCard,
            due: rolledBackCard.dueAt.toISOString(),
            suspended: false,
            note: lastUndo.addedLeechTag
              ? {
                  ...lastUndo.studyCard.note,
                  tags: lastUndo.studyCard.note.tags.filter(
                    (t) => t.toLowerCase() !== 'leech',
                  ),
                }
              : lastUndo.studyCard.note,
          }

          setQueue((prev) => {
            const withoutRequeued = lastUndo.requeued
              ? prev.filter((item) => item.id !== lastUndo.studyCard.id)
              : prev
            const restoredSiblings = lastUndo.removedSiblingCards ?? []
            return [restoredStudyCard, ...withoutRequeued, ...restoredSiblings]
          })
          setCountsAnchor(new Date())
          setLastUndo(null)
          typedAnswerRef.current = ''
          typeansFocusedRef.current = false
          setSubmittedTypedAnswer('')
          setIsFlipped(false)
          setPreviewIntervals(null)
          setReviewedCount((prev) => Math.max(0, prev - 1))
          resetCardTimer()
          onNotify('Undid last review', 'info')
        } catch (err: unknown) {
          setError(formatFriendlyError(err, 'Unable to undo the last review.'))
        } finally {
          setBusy(false)
        }
        return
      }

      if (command === 'bury') {
        if (!currentCard) return
        setBusy(true)
        try {
          const now = new Date()
          const buriedUntil = getNextFourAmLocal(now)
          await buryCard(userId, currentCard.id, buriedUntil, studyDate)
          setQueue((prev) => promoteReadyCard(prev.slice(1), now))
          setCountsAnchor(now)
          typedAnswerRef.current = ''
          typeansFocusedRef.current = false
          setSubmittedTypedAnswer('')
          setIsFlipped(false)
          setPreviewIntervals(null)
          resetCardTimer()
          onNotify('Card buried until 4:00 AM', 'info')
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
          await suspendCard(userId, currentCard.id)
          setQueue((prev) => promoteReadyCard(prev.slice(1), now))
          setCountsAnchor(now)
          typedAnswerRef.current = ''
          typeansFocusedRef.current = false
          setSubmittedTypedAnswer('')
          setIsFlipped(false)
          setPreviewIntervals(null)
          resetCardTimer()
          onNotify('Card suspended', 'info')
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
        const wasReviewCard = currentCard.fsrs_state.state === State.Review

        const rawElapsedMs =
          frozenAnswerElapsedMsRef.current ??
          Math.max(0, Date.now() - questionStartedAtMsRef.current)
        const cappedDurationMs = Math.min(
          Math.max(0, Math.round(rawElapsedMs)),
          currentCardOptions.max_answer_seconds * 1000,
        )

        const result = reviewCardWithOptions(
          currentCardScheduler,
          currentCard.fsrs_state,
          grade,
          now,
          currentCardOptions,
          reviewLoadByDateRef.current,
        )

        const revlogId = await saveCardReview({
          userId,
          cardId: currentCard.id,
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
              currentCard.note.id,
              'leech',
            )
            if (currentCardOptions.leech_action === 'suspend') {
              await suspendCard(userId, currentCard.id)
              suspendedByLeech = true
              onNotify('Card marked as a leech and suspended', 'info')
            } else {
              onNotify('Card marked as a leech', 'info')
            }
          }
        }

        // Sibling burying immediately after grading
        const buriedSiblingIds = await burySiblingCards(
          userId,
          currentCard.note_id,
          currentCard.id,
          studyDate,
          currentCardOptions,
          now,
        )
        const buriedSiblingIdSet = new Set(buriedSiblingIds)

        const updatedTags = addedLeechTag
          ? [...currentCard.note.tags, 'leech']
          : currentCard.note.tags

        const updatedStudyCard: StudyCard = {
          ...currentCard,
          fsrs_state: result.card,
          due: result.card.dueAt.toISOString(),
          buried_until: null,
          buried_until_date: null,
          suspended: suspendedByLeech,
          note: {
            ...currentCard.note,
            tags: updatedTags,
          },
        }

        // Keep Learning/Relearning cards due before next 4:00 AM rollover in the live session queue
        const requeued =
          !suspendedByLeech &&
          classifyCardQueue(updatedStudyCard, now, studyDate) !== null

        let removedSiblings: StudyCard[] = []
        setQueue((prev) => {
          const rest = prev.slice(1)
          if (buriedSiblingIdSet.size > 0) {
            removedSiblings = rest.filter((c) => buriedSiblingIdSet.has(c.id))
          }
          const filteredRest =
            buriedSiblingIdSet.size > 0
              ? rest.filter((c) => !buriedSiblingIdSet.has(c.id))
              : rest
          const nextQueue = requeued
            ? [...filteredRest, updatedStudyCard]
            : filteredRest
          return promoteReadyCard(nextQueue, now)
        })

        setLastUndo({
          studyCard: currentCard,
          updatedFsrsCard: result.card,
          revlogId,
          revlog: result.revlog,
          requeued,
          buriedSiblingIds,
          removedSiblingCards: removedSiblings,
          addedLeechTag,
          suspendedByLeech,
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
      lastUndo,
      schedulersByDeckId,
      defaultScheduler,
      studyDate,
      userId,
      resetCardTimer,
      onNotify,
    ],
  )

  useEffect(() => {
    dispatchCommandRef.current = dispatchCommand
  }, [dispatchCommand])

  // Auto Advance engine (cleanly cancels on manual actions, pause, flip, card change, or unmount)
  useEffect(() => {
    if (
      loading ||
      busy ||
      !currentCard ||
      autoAdvancePaused ||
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
    autoAdvanceConfigured,
    currentCardOptions.auto_advance,
    simpleGradingMode,
    onNotify,
  ])

  // Desktop keyboard shortcuts wired to the central command handler
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
        return
      }
      if (typeansFocusedRef.current || isEditableElement(event.target)) {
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
    dispatchCommand,
    isFlipped,
    simpleGradingMode,
    autoAdvanceConfigured,
    currentSideReplaySounds,
    playSoundSequence,
    onNotify,
  ])

  // Mobile touch gesture handlers wired to the central command handler
  function handleTouchStart(event: TouchEvent<HTMLDivElement>) {
    if (event.touches.length !== 1) {
      touchStartRef.current = null
      setSwipeHint(null)
      return
    }
    const touch = event.touches[0]
    touchStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      time: Date.now(),
    }
  }

  function handleTouchMove(event: TouchEvent<HTMLDivElement>) {
    const start = touchStartRef.current
    if (!start || event.touches.length !== 1) return

    const touch = event.touches[0]
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y

    const detected = computeSwipeCommand(
      dx,
      dy,
      isFlipped,
      canUndoAction,
      simpleGradingMode,
    )
    setSwipeHint(detected?.hint ?? null)
  }

  function handleTouchEnd(event: TouchEvent<HTMLDivElement>) {
    const start = touchStartRef.current
    touchStartRef.current = null
    setSwipeHint(null)
    lastTouchEndMsRef.current = Date.now()

    if (!start || event.changedTouches.length === 0) return

    const touch = event.changedTouches[0]
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    const duration = Date.now() - start.time

    const detected = computeSwipeCommand(
      dx,
      dy,
      isFlipped,
      canUndoAction,
      simpleGradingMode,
    )
    if (detected) {
      void dispatchCommand(detected.command)
      return
    }

    if (
      Math.hypot(dx, dy) <= TAP_MAX_DISTANCE_PX &&
      duration <= TAP_MAX_DURATION_MS &&
      !isFlipped
    ) {
      void dispatchCommand('flip')
    }
  }

  function handleCanvasClick() {
    if (Date.now() - lastTouchEndMsRef.current < 500) {
      return
    }
    if (!isFlipped && currentCard) {
      void dispatchCommand('flip')
    }
  }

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
    return parts.join(' · ')
  }, [
    isFlipped,
    simpleGradingMode,
    currentSideReplaySounds.length,
    autoAdvanceConfigured,
  ])

  return (
    <div className="flex min-h-dvh flex-col bg-bg text-text">
      {/* Slim zero-distraction top bar */}
      <header className="sticky top-0 z-20 border-b border-border bg-surface">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-2 px-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={onExit}
              className="inline-flex min-h-[44px] shrink-0 items-center rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px] sm:px-3"
            >
              ← Decks
            </button>

            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate font-serif text-sm font-semibold text-text sm:text-base">
                {deck.name}
              </span>
              <QueueCounters counts={queueCounts} compact />
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {currentCard && currentCardOptions.show_timer && (
              <span
                aria-label="Elapsed answer time"
                className="mr-1 rounded-sm border border-border bg-bg px-2 py-1 font-mono text-[11px] tabular-nums text-text-muted"
              >
                {formatTimerMmSs(displayElapsedMs)}
              </span>
            )}

            {currentCard && autoAdvanceConfigured && (
              <button
                type="button"
                onClick={() => setAutoAdvancePaused((prev) => !prev)}
                title="Toggle Auto Advance (Shift+A)"
                className={`mr-0.5 inline-flex min-h-[34px] items-center gap-1 rounded-sm border px-2 text-[11px] font-medium transition-colors ${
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
                <span className="hidden sm:inline">
                  {autoAdvancePaused ? 'Auto Paused' : 'Auto'}
                </span>
              </button>
            )}

            <button
              type="button"
              disabled={!canUndoAction || busy}
              onClick={() => void dispatchCommand('undo')}
              title={
                isFlipped ? 'Flip back to question (Z)' : 'Undo last review (Z)'
              }
              className="min-h-[44px] rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-[36px] sm:px-2.5"
            >
              Undo
            </button>
            <button
              type="button"
              disabled={!currentCard || busy}
              onClick={() => void dispatchCommand('bury')}
              title="Bury until 4:00 AM (B)"
              className="min-h-[44px] rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-[36px] sm:px-2.5"
            >
              Bury
            </button>
            <button
              type="button"
              disabled={!currentCard || busy}
              onClick={() => void dispatchCommand('suspend')}
              title="Suspend card (S)"
              className="min-h-[44px] rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-stamp disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-[36px] sm:px-2.5"
            >
              Suspend
            </button>
            <ThemeToggle isDark={isDark} onToggle={onToggleTheme} />
          </div>
        </div>
      </header>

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
          <div
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            className="flex flex-1 flex-col items-center justify-center rounded-md border border-border bg-surface px-6 py-12 text-center touch-none"
          >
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
              {lastUndo && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void dispatchCommand('undo')}
                  className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50"
                >
                  Undo Last Review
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
              <span className="truncate">
                {currentCard.noteType.name} ·{' '}
                {getCardTypeName(currentCard.noteType, currentCard.ord)}
                {currentCard.deck_id !== deck.id
                  ? ` · ${currentCard.deckName}`
                  : ''}
              </span>
              <span className="shrink-0">
                {isFlipped ? 'Answer' : 'Question'}
              </span>
            </div>

            <div
              onClick={handleCanvasClick}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              className={`relative min-h-[320px] flex-1 overflow-hidden rounded-md border border-border bg-surface select-none touch-none ${
                !isFlipped ? 'cursor-pointer' : ''
              }`}
            >
              {/* Stacked sandboxed iframes — Back is pre-mounted behind Front so flip/unflip never reloads */}
              {frontSrcDoc && (
                <iframe
                  ref={frontIframeRef}
                  key={`front-${currentCard.id}-${isDark ? 'dark' : 'light'}-${legacyFontsKey}`}
                  sandbox="allow-scripts"
                  srcDoc={frontSrcDoc}
                  onLoad={() => {
                    readyFramesRef.current.add(frontFrameId)
                    injectAssetsIntoFrame('front')
                  }}
                  title="Flashcard question"
                  aria-hidden={isFlipped}
                  className={`absolute inset-0 h-full w-full border-0 bg-transparent ${
                    isFlipped
                      ? 'z-0 opacity-0 pointer-events-none'
                      : 'z-10 opacity-100 pointer-events-auto'
                  }`}
                />
              )}
              {backSrcDoc && (
                <iframe
                  ref={backIframeRef}
                  key={`back-${currentCard.id}-${isDark ? 'dark' : 'light'}-${legacyFontsKey}`}
                  sandbox="allow-scripts"
                  srcDoc={backSrcDoc}
                  onLoad={() => {
                    readyFramesRef.current.add(backFrameId)
                    injectAssetsIntoFrame('back')
                  }}
                  title="Flashcard answer"
                  aria-hidden={!isFlipped}
                  className={`absolute inset-0 h-full w-full border-0 bg-transparent ${
                    isFlipped
                      ? 'z-10 opacity-100 pointer-events-auto'
                      : 'z-0 opacity-0 pointer-events-none'
                  }`}
                />
              )}

              {/* Live touch swipe feedback indicator */}
              {swipeHint && (
                <div className="pointer-events-none absolute inset-x-0 top-4 z-20 flex justify-center">
                  <span
                    className={`rounded-md border bg-surface px-3 py-1 text-xs font-semibold ${swipeHint.toneClass}`}
                  >
                    {swipeHint.label}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Quiet desktop shortcut legend */}
        {currentCard && (
          <p className="mt-2.5 hidden text-center text-[11px] text-text-muted sm:block">
            {shortcutLegend}
          </p>
        )}
      </main>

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
    </div>
  )
}
