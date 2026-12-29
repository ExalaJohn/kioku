import { State } from 'ts-fsrs'
import { getNextStudyDayRollover, getStudyDayStart } from './fsrs.ts'

/** Anki's default 20-minute learn-ahead limit for intraday learning/relearning steps. */
export const LEARN_AHEAD_LIMIT_MS = 20 * 60_000

export type CardQueueBucket = 'new' | 'learn' | 'review'

export interface QueueCounts {
  newCount: number
  learnCount: number
  reviewCount: number
  totalActionable: number
}

export interface QueueCardLike {
  due?: string | Date | null
  suspended?: boolean | null
  buried_until?: string | Date | null
  buried_until_date?: string | null
  fsrs_state: unknown
}

/**
 * Returns the local study date (`YYYY-MM-DD`) and `[start, end)` bounds using
 * Kioku's 4:00 AM local day rollover boundary.
 */
export function getStudyDayWindow(now: Date = new Date()): {
  studyDate: string
  start: Date
  end: Date
} {
  const end = getNextStudyDayRollover(now)
  const start = getStudyDayStart(now)
  const yyyy = start.getFullYear()
  const mm = String(start.getMonth() + 1).padStart(2, '0')
  const dd = String(start.getDate()).padStart(2, '0')
  return {
    studyDate: `${yyyy}-${mm}-${dd}`,
    start,
    end,
  }
}

function toTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isNaN(ms) ? null : ms
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const ms = new Date(value).getTime()
    return Number.isNaN(ms) ? null : ms
  }
  return null
}

export function readFsrsBucketKind(fsrsState: unknown): CardQueueBucket {
  if (typeof fsrsState !== 'object' || fsrsState === null || Array.isArray(fsrsState)) {
    return 'new'
  }

  const record = fsrsState as Record<string, unknown>
  const numericState = record.state

  if (numericState === State.New) {
    return 'new'
  }
  if (numericState === State.Learning || numericState === State.Relearning) {
    return 'learn'
  }
  if (numericState === State.Review) {
    return 'review'
  }

  const scheduleStatus = record.scheduleStatus
  if (scheduleStatus === 'new') return 'new'
  if (scheduleStatus === 'learning') return 'learn'
  if (scheduleStatus === 'review') return 'review'

  return 'new'
}

/**
 * Returns `true` when a card is buried for the current study day via either
 * `buried_until_date >= today` or `buried_until > now`.
 */
export function isCardBuried(
  card: Pick<QueueCardLike, 'buried_until' | 'buried_until_date'>,
  now: Date = new Date(),
  studyDate: string = getStudyDayWindow(now).studyDate,
): boolean {
  if (
    typeof card.buried_until_date === 'string' &&
    card.buried_until_date.trim().length > 0 &&
    card.buried_until_date >= studyDate
  ) {
    return true
  }

  const buriedUntilMs = toTimestampMs(card.buried_until)
  if (buriedUntilMs !== null && buriedUntilMs > now.getTime()) {
    return true
  }

  return false
}

/**
 * Distinguishes interday learning/relearning cards (`scheduledDays >= 1` or crossed a 4 AM
 * study day boundary) from intraday learning/relearning cards.
 */
export function isInterdayLearningCard(
  card: QueueCardLike,
  now: Date = new Date(),
): boolean {
  if (readFsrsBucketKind(card.fsrs_state) !== 'learn') {
    return false
  }

  const fsrsRecord =
    typeof card.fsrs_state === 'object' && card.fsrs_state !== null
      ? (card.fsrs_state as Record<string, unknown>)
      : null

  const scheduledDays = Number(fsrsRecord?.scheduledDays ?? 0)
  if (Number.isFinite(scheduledDays) && scheduledDays >= 1) {
    return true
  }

  const lastReviewMs = toTimestampMs(fsrsRecord?.lastReviewAt)
  if (lastReviewMs !== null) {
    const { start } = getStudyDayWindow(now)
    if (lastReviewMs < start.getTime()) {
      return true
    }
  }

  return false
}

/**
 * Classifies a card into Anki's actionable queues ('new' | 'learn' | 'review'),
 * or returns `null` if suspended, buried, or not yet actionable.
 *
 * - Excludes cards where `suspended === true`, `buried_until > now`, or `buried_until_date >= today`.
 * - New (`State.New`): unreviewed cards.
 * - Review (`State.Review`): due whenever `due < nextStudyDayRollover` (local 4:00 AM),
 *   so cards graduated late at night unlock at 4:00 AM on their due day.
 * - Interday Learning / Relearning (`scheduledDays >= 1` or crossed a 4:00 AM boundary):
 *   due whenever `due < nextStudyDayRollover` (aligned with Review cards).
 * - Intraday Learning / Relearning (`1m`, `10m` steps): due when `due <= now + LEARN_AHEAD_LIMIT_MS`
 *   (and `< nextStudyDayRollover`), keeping short steps in-session without unlocking multi-hour steps early.
 */
export function classifyCardQueue(
  card: QueueCardLike,
  now: Date = new Date(),
  studyDate: string = getStudyDayWindow(now).studyDate,
): CardQueueBucket | null {
  if (card.suspended) {
    return null
  }

  if (isCardBuried(card, now, studyDate)) {
    return null
  }

  const bucket = readFsrsBucketKind(card.fsrs_state)
  if (bucket === 'new') {
    return 'new'
  }

  const fsrsRecord =
    typeof card.fsrs_state === 'object' && card.fsrs_state !== null
      ? (card.fsrs_state as Record<string, unknown>)
      : null
  const dueMs = toTimestampMs(card.due) ?? toTimestampMs(fsrsRecord?.dueAt)
  if (dueMs === null) {
    return null
  }

  const nextRolloverMs = getNextStudyDayRollover(now).getTime()

  if (bucket === 'learn') {
    if (isInterdayLearningCard(card, now)) {
      return dueMs < nextRolloverMs ? 'learn' : null
    }
    const learnCutoffMs = Math.min(
      now.getTime() + LEARN_AHEAD_LIMIT_MS,
      nextRolloverMs,
    )
    return dueMs <= learnCutoffMs && dueMs < nextRolloverMs ? 'learn' : null
  }

  return dueMs < nextRolloverMs ? 'review' : null
}

/**
 * Returns `true` when a non-New card is currently due for Browse's `is:due` filter:
 * - Review & interday Learning/Relearning: `due < nextStudyDayRollover` (4:00 AM local).
 * - Intraday Learning/Relearning (`1m`, `10m`): strictly `due <= now`.
 */
export function isCardDueForBrowse(
  card: QueueCardLike,
  now: Date = new Date(),
  studyDate: string = getStudyDayWindow(now).studyDate,
): boolean {
  if (card.suspended || isCardBuried(card, now, studyDate)) {
    return false
  }
  const bucket = readFsrsBucketKind(card.fsrs_state)
  if (bucket === 'new') {
    return false
  }

  const fsrsRecord =
    typeof card.fsrs_state === 'object' && card.fsrs_state !== null
      ? (card.fsrs_state as Record<string, unknown>)
      : null
  const dueMs = toTimestampMs(card.due) ?? toTimestampMs(fsrsRecord?.dueAt)
  if (dueMs === null) {
    return false
  }

  if (bucket === 'learn' && !isInterdayLearningCard(card, now)) {
    return dueMs <= now.getTime()
  }

  return dueMs < getNextStudyDayRollover(now).getTime()
}

/**
 * Computes Anki's 3 actionable queue counters (New / Learn / Review) across a card list.
 */
export function computeQueueCounts(
  cards: readonly QueueCardLike[],
  now: Date = new Date(),
  studyDate: string = getStudyDayWindow(now).studyDate,
): QueueCounts {
  let newCount = 0
  let learnCount = 0
  let reviewCount = 0

  for (const card of cards) {
    const bucket = classifyCardQueue(card, now, studyDate)
    if (bucket === 'new') {
      newCount += 1
    } else if (bucket === 'learn') {
      learnCount += 1
    } else if (bucket === 'review') {
      reviewCount += 1
    }
  }

  return {
    newCount,
    learnCount,
    reviewCount,
    totalActionable: newCount + learnCount + reviewCount,
  }
}
