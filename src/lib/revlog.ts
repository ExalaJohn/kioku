import { State } from 'ts-fsrs'
import type {
  ManualResetFsrsLog,
  ManualResetRevlogRow,
  RevlogReviewType,
} from '../types/kioku'
import {
  compareRevlogRowsChronologically,
  extractSubMsNanos,
  getStudyDayNumber,
  isManualResetRevlogRow,
  isValidRatedRevlogRow,
  preprocessRevlogsForFsrs6,
  type FsrsRevlogInputRow,
  type PreprocessedCardReview,
  type PreprocessedFsrsHistory,
  type StudyDayRolloverOptions,
} from './fsrsRevlogCore.ts'

export {
  compareRevlogRowsChronologically,
  extractSubMsNanos,
  getStudyDayNumber,
  isManualResetRevlogRow,
  isValidRatedRevlogRow,
  preprocessRevlogsForFsrs6,
  type FsrsRevlogInputRow,
  type PreprocessedCardReview,
  type PreprocessedFsrsHistory,
  type StudyDayRolloverOptions,
}

export interface RevlogRowLike extends FsrsRevlogInputRow {
  review_type?: RevlogReviewType | string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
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
 * Groups `revlog` rows by `card_id`, sorts each card's history chronologically,
 * and applies Anki-parity Manual Reset truncation:
 * - Whenever a Manual Reset marker is encountered for a card, discards all
 *   earlier reviews for that card (`reviews = []`).
 * - Never emits Manual Reset markers (`rating = 0`) or invalid ratings outside `1..4`.
 */
export function extractPostResetReviewsByCard<T extends RevlogRowLike>(
  rows: readonly T[],
): Map<string, T[]> {
  const preprocessed = preprocessRevlogsForFsrs6(rows)
  const result = new Map<string, T[]>()
  for (const [cardId, entries] of preprocessed.byCard.entries()) {
    result.set(
      cardId,
      entries.map((entry) => entry.row),
    )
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
