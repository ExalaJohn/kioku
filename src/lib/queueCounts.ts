import { State } from 'ts-fsrs'
import { getNextFourAmLocal } from './cardRenderer.ts'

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
  fsrs_state: unknown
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

function readFsrsBucketKind(fsrsState: unknown): CardQueueBucket {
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
 * Classifies a card into Anki's actionable queues ('new' | 'learn' | 'review'),
 * or returns `null` if suspended, buried, or not yet actionable.
 *
 * - Excludes cards where `suspended === true` or `buried_until > now`.
 * - New (`State.New`): unreviewed cards.
 * - Learn (`State.Learning` | `State.Relearning`): due before the next 4:00 AM local rollover.
 * - Review (`State.Review`): due at or before `now` (`due <= now`).
 */
export function classifyCardQueue(
  card: QueueCardLike,
  now: Date = new Date(),
): CardQueueBucket | null {
  if (card.suspended) {
    return null
  }

  const nowMs = now.getTime()
  const buriedUntilMs = toTimestampMs(card.buried_until)
  if (buriedUntilMs !== null && buriedUntilMs > nowMs) {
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

  if (bucket === 'learn') {
    const nextRolloverMs = getNextFourAmLocal(now).getTime()
    return dueMs < nextRolloverMs ? 'learn' : null
  }

  return dueMs <= nowMs ? 'review' : null
}

/**
 * Computes Anki's 3 actionable queue counters (New / Learn / Review) across a card list.
 */
export function computeQueueCounts(
  cards: readonly QueueCardLike[],
  now: Date = new Date(),
): QueueCounts {
  let newCount = 0
  let learnCount = 0
  let reviewCount = 0

  for (const card of cards) {
    const bucket = classifyCardQueue(card, now)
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
