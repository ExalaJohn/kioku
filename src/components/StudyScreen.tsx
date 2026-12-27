import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type TouchEvent,
} from 'react'
import { Rating, type Grade } from 'ts-fsrs'
import {
  buildCardDocument,
  formatInterval,
  getNextFourAmLocal,
  renderCardTemplate,
} from '../lib/cardRenderer'
import {
  buryCard,
  fetchDueStudyCards,
  saveCardReview,
  suspendCard,
  undoCardReview,
} from '../lib/db'
import { formatFriendlyError } from '../lib/errors'
import { loadDriveFontBuffers, type DriveFontBuffer } from '../lib/fontCss'
import { getFsrsScheduler, type KiokuScheduler } from '../lib/fsrs'
import {
  findMediaRecordInMap,
  getMediaBlob,
  loadUserMediaMap,
  resolveCardMedia,
  resolveImageDataUrls,
} from '../lib/mediaStore'
import { classifyCardQueue, computeQueueCounts } from '../lib/queueCounts'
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
  userFonts: UserFont[]
  isDark: boolean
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

const RATING_BUTTONS: ReadonlyArray<{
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

function computeSwipeCommand(
  dx: number,
  dy: number,
  isFlipped: boolean,
  canUndo: boolean,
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
      if (!isFlipped) return null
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

export function StudyScreen({
  userId,
  deck,
  userFonts,
  isDark,
  onToggleTheme,
  onExit,
  onNotify,
}: StudyScreenProps) {
  const [queue, setQueue] = useState<StudyCard[]>([])
  const [countsAnchor, setCountsAnchor] = useState<Date>(() => new Date())
  const [scheduler, setScheduler] = useState<KiokuScheduler | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [isFlipped, setIsFlipped] = useState(false)
  const [previewIntervals, setPreviewIntervals] = useState<PreviewIntervals | null>(null)
  const [lastUndo, setLastUndo] = useState<UndoReviewSnapshot | null>(null)
  const [reviewedCount, setReviewedCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [swipeHint, setSwipeHint] = useState<SwipeHint | null>(null)
  const [driveFontBuffers, setDriveFontBuffers] = useState<DriveFontBuffer[]>([])
  const [resolvedMedia, setResolvedMedia] =
    useState<ResolvedCardMediaState | null>(null)
  const [resolvedImages, setResolvedImages] =
    useState<ResolvedCardImagesState | null>(null)

  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null)
  const lastTouchEndMsRef = useRef<number>(0)
  const frontIframeRef = useRef<HTMLIFrameElement>(null)
  const backIframeRef = useRef<HTMLIFrameElement>(null)
  const readyFramesRef = useRef<Set<string>>(new Set())
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioObjectUrlRef = useRef<string | null>(null)
  const playRequestIdRef = useRef(0)
  const lastAutoPlayedSideRef = useRef<string | null>(null)

  const currentCard = queue[0] ?? null
  const canUndoAction = isFlipped || lastUndo !== null

  const queueCounts = useMemo(
    () => computeQueueCounts(queue, countsAnchor),
    [queue, countsAnchor],
  )

  useEffect(() => {
    let cancelled = false

    Promise.all([getFsrsScheduler(), fetchDueStudyCards(userId, deck.id)])
      .then(([loadedScheduler, dueCards]) => {
        if (!cancelled) {
          setScheduler(loadedScheduler)
          setQueue(dueCards)
          setCountsAnchor(new Date())
          setError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(formatFriendlyError(err, 'Unable to load due cards for this deck.'))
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
  }, [userId, deck.id])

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
  }, [])

  const playSoundByFilename = useCallback(
    async (filename: string) => {
      const trimmed = filename.trim()
      if (!trimmed) return

      stopCurrentAudio()
      const requestId = playRequestIdRef.current

      try {
        const mediaMap = await loadUserMediaMap(userId)
        const record = findMediaRecordInMap(mediaMap, trimmed)
        if (!record) return

        const blob = await getMediaBlob(record.drive_file_id)
        if (requestId !== playRequestIdRef.current) return

        const objectUrl = URL.createObjectURL(blob)
        const audio = new Audio(objectUrl)
        audioRef.current = audio
        audioObjectUrlRef.current = objectUrl

        const cleanupUrl = () => {
          if (audioObjectUrlRef.current === objectUrl) {
            URL.revokeObjectURL(objectUrl)
            audioObjectUrlRef.current = null
          }
          if (audioRef.current === audio) {
            audioRef.current = null
          }
        }

        audio.addEventListener('ended', cleanupUrl, { once: true })
        audio.addEventListener('error', cleanupUrl, { once: true })

        await audio.play()
      } catch {
        // Gracefully ignore browser autoplay rejections and transient playback errors
      }
    },
    [userId, stopCurrentAudio],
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

  // Prepare lightweight HTML (img placeholders + sound buttons) for the active card
  useEffect(() => {
    if (!currentCard) return

    let cancelled = false
    const rawFront = renderCardTemplate(
      currentCard.noteType,
      currentCard.note.fields,
      'front',
    )
    const rawBack = renderCardTemplate(
      currentCard.noteType,
      currentCard.note.fields,
      'back',
    )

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
  }, [userId, currentCard])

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
        resolvedImages?.cardId === currentCard.id
          ? resolvedImages[side]
          : {}
      const hasImages = Object.keys(sideImages).length > 0
      const hasFonts = driveFontBuffers.length > 0
      if (!hasFonts && !hasImages) return

      // Clone via Uint8Array view without transferring so cached parent ArrayBuffers never detach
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

  // Re-inject assets into any already-ready iframe whenever fonts or card images finish loading
  useEffect(() => {
    if (!currentCard) return
    if (readyFramesRef.current.has(frontFrameId)) {
      injectAssetsIntoFrame('front')
    }
    if (readyFramesRef.current.has(backFrameId)) {
      injectAssetsIntoFrame('back')
    }
  }, [currentCard, frontFrameId, backFrameId, injectAssetsIntoFrame])

  // Listen for iframe messages: kioku-frame-ready (asset injection) and kioku-play-sound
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
      }
    }

    window.addEventListener('message', handleMessage)
    return () => {
      window.removeEventListener('message', handleMessage)
    }
  }, [frontFrameId, backFrameId, injectAssetsIntoFrame, playSoundByFilename])

  const currentSideReplaySound = useMemo(() => {
    if (!currentCardResolvedMedia) return null
    if (!isFlipped) {
      return currentCardResolvedMedia.frontSounds[0] ?? null
    }
    const newBackSounds = getNewBackSounds(
      currentCardResolvedMedia.frontSounds,
      currentCardResolvedMedia.backSounds,
    )
    return newBackSounds[0] ?? currentCardResolvedMedia.backSounds[0] ?? null
  }, [currentCardResolvedMedia, isFlipped])

  // Auto-play the first sound on each newly revealed card side
  useEffect(() => {
    if (!currentCard || !currentCardResolvedMedia) return

    const sideKey = `${currentCard.id}:${isFlipped ? 'back' : 'front'}`
    if (lastAutoPlayedSideRef.current === sideKey) return
    lastAutoPlayedSideRef.current = sideKey

    const soundToAutoPlay = isFlipped
      ? (getNewBackSounds(
          currentCardResolvedMedia.frontSounds,
          currentCardResolvedMedia.backSounds,
        )[0] ?? null)
      : (currentCardResolvedMedia.frontSounds[0] ?? null)

    if (soundToAutoPlay) {
      void playSoundByFilename(soundToAutoPlay)
    } else {
      stopCurrentAudio()
    }
  }, [
    currentCard,
    currentCardResolvedMedia,
    isFlipped,
    playSoundByFilename,
    stopCurrentAudio,
  ])

  // Only legacy Supabase Storage fonts belong in the iframe key (Drive fonts inject via postMessage)
  const legacyFontsKey = useMemo(
    () =>
      userFonts
        .filter((f) => !f.drive_file_id && Boolean(f.public_url))
        .map((f) => `${f.id}:${f.family_name}:${f.public_url ?? ''}`)
        .join('|'),
    [userFonts],
  )

  const frontSrcDoc = useMemo(() => {
    if (!currentCard) return ''
    const rawFront = renderCardTemplate(
      currentCard.noteType,
      currentCard.note.fields,
      'front',
    )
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
  }, [currentCard, currentCardResolvedMedia, isDark, frontFrameId, userFonts])

  const backSrcDoc = useMemo(() => {
    if (!currentCard) return ''
    const rawBack = renderCardTemplate(
      currentCard.noteType,
      currentCard.note.fields,
      'back',
    )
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
  }, [currentCard, currentCardResolvedMedia, isDark, backFrameId, userFonts])

  /**
   * Central study command dispatcher shared by UI buttons, desktop keyboard
   * shortcuts, and mobile touch gestures.
   */
  const dispatchCommand = useCallback(
    async (command: StudyCommand) => {
      if (loading || busy || !scheduler) return

      setError(null)

      if (command === 'flip') {
        if (!currentCard || isFlipped) return
        const now = new Date()
        const intervals: PreviewIntervals = {
          [Rating.Again]: '',
          [Rating.Hard]: '',
          [Rating.Good]: '',
          [Rating.Easy]: '',
        }
        for (const item of scheduler.preview({
          card: currentCard.fsrs_state,
          now,
        })) {
          intervals[item.grade] = formatInterval(now, item.card.dueAt)
        }
        setPreviewIntervals(intervals)
        setIsFlipped(true)
        return
      }

      if (command === 'undo') {
        // Step 1: If the Answer side is showing, unflip back to Question without touching Supabase or rollback stack.
        if (isFlipped) {
          setIsFlipped(false)
          setPreviewIntervals(null)
          return
        }

        // Step 2: On the Question side, roll back the last reviewed card if one exists.
        if (!lastUndo) return
        setBusy(true)
        try {
          const rolledBackCard = scheduler.rollback({
            card: lastUndo.updatedFsrsCard,
            revlog: lastUndo.revlog,
          })

          await undoCardReview({
            userId,
            cardId: lastUndo.studyCard.id,
            restoredCard: rolledBackCard,
            revlogId: lastUndo.revlogId,
          })

          const restoredStudyCard: StudyCard = {
            ...lastUndo.studyCard,
            fsrs_state: rolledBackCard,
            due: rolledBackCard.dueAt.toISOString(),
          }

          setQueue((prev) => {
            const withoutRequeued = lastUndo.requeued
              ? prev.filter((item) => item.id !== lastUndo.studyCard.id)
              : prev
            return [restoredStudyCard, ...withoutRequeued]
          })
          setCountsAnchor(new Date())
          setLastUndo(null)
          setIsFlipped(false)
          setPreviewIntervals(null)
          setReviewedCount((prev) => Math.max(0, prev - 1))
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
          await buryCard(userId, currentCard.id, buriedUntil)
          setQueue((prev) => prev.slice(1))
          setCountsAnchor(now)
          setIsFlipped(false)
          setPreviewIntervals(null)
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
          await suspendCard(userId, currentCard.id)
          setQueue((prev) => prev.slice(1))
          setCountsAnchor(new Date())
          setIsFlipped(false)
          setPreviewIntervals(null)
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
        const result = scheduler.review({
          card: currentCard.fsrs_state,
          grade,
          now,
        })

        const revlogId = await saveCardReview({
          userId,
          cardId: currentCard.id,
          updatedCard: result.card,
          revlog: result.revlog,
        })

        const updatedStudyCard: StudyCard = {
          ...currentCard,
          fsrs_state: result.card,
          due: result.card.dueAt.toISOString(),
          buried_until: null,
        }

        // Keep Learning/Relearning cards due before next 4:00 AM rollover in the live session queue
        const requeued = classifyCardQueue(updatedStudyCard, now) !== null

        setLastUndo({
          studyCard: currentCard,
          updatedFsrsCard: result.card,
          revlogId,
          revlog: result.revlog,
          requeued,
        })

        setQueue((prev) => {
          const rest = prev.slice(1)
          return requeued ? [...rest, updatedStudyCard] : rest
        })
        setCountsAnchor(now)
        setIsFlipped(false)
        setPreviewIntervals(null)
        setReviewedCount((prev) => prev + 1)
      } catch (err: unknown) {
        setError(formatFriendlyError(err, 'Unable to save review. Please try again.'))
      } finally {
        setBusy(false)
      }
    },
    [loading, busy, scheduler, currentCard, isFlipped, lastUndo, userId, onNotify],
  )

  // Desktop keyboard shortcuts wired to the central command handler
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
        return
      }
      if (isEditableElement(event.target)) {
        return
      }

      if (event.code === 'Space' || event.key === ' ') {
        event.preventDefault()
        void dispatchCommand('flip')
        return
      }

      switch (event.key.toLowerCase()) {
        case '1':
          void dispatchCommand('rate-again')
          break
        case '2':
          void dispatchCommand('rate-hard')
          break
        case '3':
          void dispatchCommand('rate-good')
          break
        case '4':
          void dispatchCommand('rate-easy')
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
          if (currentSideReplaySound) {
            void playSoundByFilename(currentSideReplaySound)
          }
          break
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [dispatchCommand, currentSideReplaySound, playSoundByFilename])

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

    const detected = computeSwipeCommand(dx, dy, isFlipped, canUndoAction)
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

    const detected = computeSwipeCommand(dx, dy, isFlipped, canUndoAction)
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
    // Prevent duplicate trigger after mobile touch tap
    if (Date.now() - lastTouchEndMsRef.current < 500) {
      return
    }
    if (!isFlipped && currentCard) {
      void dispatchCommand('flip')
    }
  }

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
            <button
              type="button"
              disabled={!canUndoAction || busy}
              onClick={() => void dispatchCommand('undo')}
              title={isFlipped ? 'Flip back to question (Z)' : 'Undo last review (Z)'}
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
            <div className="mb-1.5 flex items-center justify-between px-0.5 text-[11px] text-text-muted">
              <span>{currentCard.noteType.name}</span>
              <span>{isFlipped ? 'Answer' : 'Question'}</span>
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
            {isFlipped
              ? `1 Again · 2 Hard · 3 Good · 4 Easy · Z Undo · B Bury · S Suspend${currentSideReplaySound ? ' · R Replay Audio' : ''}`
              : `Space Show Answer · Z Undo · B Bury · S Suspend${currentSideReplaySound ? ' · R Replay Audio' : ''}`}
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
              <div className="grid grid-cols-4 gap-2">
                {RATING_BUTTONS.map((btn) => (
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
