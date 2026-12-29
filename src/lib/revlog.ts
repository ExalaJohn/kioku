import { State } from 'ts-fsrs'
import type {
  ManualResetFsrsLog,
  ManualResetRevlogRow,
  RevlogReviewType,
} from '../types/kioku'

export interface RevlogRowLike {
  id?: string | null
  card_id?: string | null
  rating?: number | null
  review_type?: RevlogReviewType | string | null
  fsrs_log?: Record<string, unknown> | null
  reviewed_at?: string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Returns `true` if a `revlog` row represents an Anki-parity Manual Reset marker
 * (`rating === 0`, `review_type === 'manual'`, or `fsrs_log.type === 'manual'` / `manual_reset === true`).
 */
export function isManualResetRevlogRow(row: RevlogRowLike): boolean {
  if (row.rating === 0) return true
  if (typeof row.review_type === 'string' && row.review_type.toLowerCase() === 'manual') {
    return true
  }
  const fsrsLog = asRecord(row.fsrs_log)
  if (fsrsLog) {
    if (fsrsLog.manual_reset === true) return true
    if (typeof fsrsLog.type === 'string' && fsrsLog.type.toLowerCase() === 'manual') {
      return true
    }
    if (fsrsLog.rating === 0) return true
  }
  return false
}

/**
 * Returns `true` only for real FSRS rated reviews (`rating` integer in 1..4)
 * that are NOT manual reset markers.
 */
export function isValidRatedRevlogRow(row: RevlogRowLike): boolean {
  if (isManualResetRevlogRow(row)) return false
  const rating = Number(row.rating)
  return Number.isInteger(rating) && rating >= 1 && rating <= 4
}

/**
 * Formats a `revlog` row's rating label cleanly for history / Card Info views.
 * Renders manual reset markers (`rating = 0`) as `"Reset"` without crashing.
 */
export function formatRevlogRatingLabel(row: RevlogRowLike): string {
  if (isManualResetRevlogRow(row)) return 'Reset'
  switch (Number(row.rating)) {
    case 1:
      return 'Again'
    case 2:
      return 'Hard'
    case 3:
      return 'Good'
    case 4:
      return 'Easy'
    default:
      return 'Unknown'
  }
}

function generateRevlogUuid(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID()
  }
  throw new Error('crypto.randomUUID is unavailable in this environment.')
}

/**
 * Builds an Anki-parity Manual Reset `revlog` row with an explicit UUID.
 */
export function createManualResetRevlogRow(
  userId: string,
  cardId: string,
  nowIso: string,
  id: string = generateRevlogUuid(),
): ManualResetRevlogRow {
  const fsrsLog: ManualResetFsrsLog = {
    type: 'manual',
    manual_reset: true,
    rating: 0,
    state: 0,
    scheduledDays: 0,
    elapsedDays: 0,
    scheduled_days: 0,
    elapsed_days: 0,
    duration_ms: 0,
    review_ms: 0,
    reviewTime: nowIso,
    dueAt: nowIso,
    lastReviewAt: null,
  }

  return {
    id,
    user_id: userId,
    card_id: cardId,
    rating: 0,
    review_type: 'manual',
    fsrs_log: fsrsLog,
    reviewed_at: nowIso,
  }
}

/**
 * Extracts sub-millisecond fractional digits (up to 9 digits) from an ISO timestamp
 * so Postgres microsecond timestamps tie-break deterministically when `Date.parse`
 * resolves to the same millisecond.
 */
function extractSubMsNanos(iso: string | null | undefined): number {
  if (typeof iso !== 'string') return 0
  const match = /\.(\d+)/.exec(iso)
  if (!match) return 0
  const frac = match[1].padEnd(9, '0').slice(3, 9)
  const parsed = Number.parseInt(frac, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Chronological comparator for `revlog` rows (`reviewed_at` ascending,
 * sub-millisecond precision tie-break, then `id` ascending).
 */
export function compareRevlogRowsChronologically(
  a: Pick<RevlogRowLike, 'id' | 'reviewed_at'>,
  b: Pick<RevlogRowLike, 'id' | 'reviewed_at'>,
): number {
  const aMs = typeof a.reviewed_at === 'string' ? Date.parse(a.reviewed_at) : Number.NaN
  const bMs = typeof b.reviewed_at === 'string' ? Date.parse(b.reviewed_at) : Number.NaN
  const safeAMs = Number.isFinite(aMs) ? aMs : 0
  const safeBMs = Number.isFinite(bMs) ? bMs : 0
  if (safeAMs !== safeBMs) return safeAMs - safeBMs

  const subDiff = extractSubMsNanos(a.reviewed_at) - extractSubMsNanos(b.reviewed_at)
  if (subDiff !== 0) return subDiff

  const aId = typeof a.id === 'string' ? a.id : ''
  const bId = typeof b.id === 'string' ? b.id : ''
  return aId.localeCompare(bId)
}

/**
 * Groups `revlog` rows by `card_id`, sorts each card's history chronologically,
 * and applies Anki-parity Manual Reset truncation:
 * - Whenever a Manual Reset marker is encountered for a card, discards all
 *   earlier reviews for that card (`reviews = []`).
 * - Never emits Manual Reset markers (`rating = 0`) or invalid ratings outside `1..4`.
 */
export function extractPostResetReviewsByCard<T extends RevlogRowLike>(
  rows: readonly T[],
): Map<string, T[]> {
  const byCard = new Map<string, T[]>()
  for (const row of rows) {
    const cardId = typeof row.card_id === 'string' ? row.card_id : ''
    if (!cardId) continue
    const list = byCard.get(cardId)
    if (list) {
      list.push(row)
    } else {
      byCard.set(cardId, [row])
    }
  }

  const result = new Map<string, T[]>()
  for (const [cardId, cardRows] of byCard.entries()) {
    const sorted = [...cardRows].sort(compareRevlogRowsChronologically)
    let reviews: T[] = []
    for (const row of sorted) {
      if (isManualResetRevlogRow(row)) {
        reviews = []
        continue
      }
      if (!isValidRatedRevlogRow(row)) {
        continue
      }
      reviews.push(row)
    }
    if (reviews.length > 0) {
      result.set(cardId, reviews)
    }
  }

  return result
}

/**
 * Splits a study day's `revlog` rows into per-deck `newStudied` vs `reviewStudied`,
 * strictly ignoring Manual Reset markers (`rating = 0` / `review_type = 'manual'`)
 * and any non-rated entries so resetting cards never inflates daily limits or counts.
 */
export function countStudiedTodayFromRevlogs(
  logs: readonly RevlogRowLike[],
  deckIdByCardId: ReadonlyMap<string, string>,
): Map<string, { newStudied: number; reviewStudied: number }> {
  const counts = new Map<string, { newStudied: number; reviewStudied: number }>()

  for (const log of logs) {
    if (!isValidRatedRevlogRow(log)) continue
    const cardId = typeof log.card_id === 'string' ? log.card_id : ''
    if (!cardId) continue
    const deckId = deckIdByCardId.get(cardId)
    if (!deckId) continue

    const fsrsLog = asRecord(log.fsrs_log)
    const stateVal = fsrsLog?.state
    const scheduleStatus = fsrsLog?.scheduleStatus

    const entry = counts.get(deckId) ?? { newStudied: 0, reviewStudied: 0 }
    if (stateVal === State.New || scheduleStatus === 'new') {
      entry.newStudied += 1
    } else if (stateVal === State.Review || scheduleStatus === 'review') {
      entry.reviewStudied += 1
    }
    counts.set(deckId, entry)
  }

  return counts
}
