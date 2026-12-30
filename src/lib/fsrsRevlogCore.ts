/**
 * Shared, zero-dependency FSRS-6 revlog preprocessing and trainable-review
 * counting module (single source of truth for client banner / Deck Options
 * AND Vercel Node.js `/api/fsrs/optimize` endpoint).
 *
 * Rules (strict Anki FSRS-6 parity):
 * - Manual Reset markers (`rating = 0`, `review_type = 'manual'`, or
 *   `fsrs_log.manual_reset === true` / `type === 'manual'`) truncate all earlier
 *   revlog entries for that card and are never emitted as FSRS reviews.
 * - Cards whose latest revlog row is a Manual Reset (or have no post-reset
 *   reviews) contribute 0 reviews.
 * - `delta_t` between consecutive post-reset reviews for a card is computed
 *   using the user's local 4:00 AM study-day rollover (or explicit IANA
 *   timezone + rollover hour on UTC servers like Vercel).
 * - Full post-reset sequences (including `delta_t === 0` same-day learning/
 *   relearning steps) are preserved for `@open-spaced-repetition/binding` so
 *   FSRS-6 can train short-term weights `w17–w19`.
 * - Trainable long-term reviews (`trainableReviewCount`) count ONLY post-reset
 *   reviews with `delta_t >= 1` study day.
 */

const MS_PER_DAY = 86_400_000
export const DEFAULT_STUDY_DAY_ROLLOVER_HOUR = 4

export interface FsrsRevlogInputRow {
  id?: string | null
  card_id?: string | null
  rating?: number | null
  review_type?: string | null
  fsrs_log?: Record<string, unknown> | null
  reviewed_at?: string | null
}

export interface StudyDayRolloverOptions {
  /** Optional IANA timezone (e.g. `'Asia/Manila'` or `'Etc/GMT-8'`). When omitted, uses local runtime timezone. */
  timezone?: string
  /** Local hour (0–23) when the next study day starts. Defaults to 4 (4:00 AM). */
  rolloverHour?: number
}

export interface PreprocessedCardReview<T extends FsrsRevlogInputRow = FsrsRevlogInputRow> {
  row: T
  id: string
  cardId: string
  rating: number
  timestampMs: number
  reviewedAt: string
  studyDay: number
  deltaT: number
}

export interface PreprocessedFsrsHistory<T extends FsrsRevlogInputRow = FsrsRevlogInputRow> {
  /** Per-card post-reset reviews in chronological order (includes `deltaT === 0` for FSRS-6 short-term training). */
  byCard: Map<string, PreprocessedCardReview<T>[]>
  /** Per-card count of trainable long-term reviews (`deltaT >= 1` study day). */
  trainableCountByCard: Map<string, number>
  /** Total trainable long-term reviews (`deltaT >= 1` study day) across all cards. */
  trainableReviewCount: number
  /** Total raw post-reset rated reviews (including `deltaT === 0`). */
  postResetReviewCount: number
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>()

function getTimezonePartsFormatter(timezone: string): Intl.DateTimeFormat {
  const existing = tzFormatterCache.get(timezone)
  if (existing) return existing
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  })
  tzFormatterCache.set(timezone, formatter)
  return formatter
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
export function isManualResetRevlogRow(row: FsrsRevlogInputRow): boolean {
  if (row.rating === 0) return true
  if (
    typeof row.review_type === 'string' &&
    row.review_type.toLowerCase() === 'manual'
  ) {
    return true
  }
  const fsrsLog = asRecord(row.fsrs_log)
  if (fsrsLog) {
    if (fsrsLog.manual_reset === true) return true
    if (
      typeof fsrsLog.type === 'string' &&
      fsrsLog.type.toLowerCase() === 'manual'
    ) {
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
export function isValidRatedRevlogRow(row: FsrsRevlogInputRow): boolean {
  if (isManualResetRevlogRow(row)) return false
  const rating = Number(row.rating)
  return Number.isInteger(rating) && rating >= 1 && rating <= 4
}

/**
 * Extracts sub-millisecond fractional digits (up to 9 digits) from an ISO timestamp
 * so Postgres microsecond timestamps tie-break deterministically when `Date.parse`
 * resolves to the same millisecond.
 */
export function extractSubMsNanos(iso: string | null | undefined): number {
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
  a: Pick<FsrsRevlogInputRow, 'id' | 'reviewed_at'>,
  b: Pick<FsrsRevlogInputRow, 'id' | 'reviewed_at'>,
): number {
  const aMs =
    typeof a.reviewed_at === 'string' ? Date.parse(a.reviewed_at) : Number.NaN
  const bMs =
    typeof b.reviewed_at === 'string' ? Date.parse(b.reviewed_at) : Number.NaN
  const safeAMs = Number.isFinite(aMs) ? aMs : 0
  const safeBMs = Number.isFinite(bMs) ? bMs : 0
  if (safeAMs !== safeBMs) return safeAMs - safeBMs

  const subDiff =
    extractSubMsNanos(a.reviewed_at) - extractSubMsNanos(b.reviewed_at)
  if (subDiff !== 0) return subDiff

  const aId = typeof a.id === 'string' ? a.id : ''
  const bId = typeof b.id === 'string' ? b.id : ''
  return aId.localeCompare(bId)
}

/**
 * Computes an integer study-day number for `timestampMs` using the configured
 * timezone (or local runtime timezone when omitted) and rollover hour (default 4 AM).
 * Using `Date.UTC(y, m - 1, d)` makes the day index immune to 23h/25h DST transitions.
 */
export function getStudyDayNumber(
  timestampMs: number,
  options?: StudyDayRolloverOptions,
): number {
  const rawRollover = options?.rolloverHour ?? DEFAULT_STUDY_DAY_ROLLOVER_HOUR
  const rolloverHour = Number.isFinite(rawRollover)
    ? Math.max(0, Math.min(23, Math.floor(rawRollover)))
    : DEFAULT_STUDY_DAY_ROLLOVER_HOUR

  const date = new Date(timestampMs)
  const tz = options?.timezone?.trim()

  if (tz) {
    const formatter = getTimezonePartsFormatter(tz)
    const parts = formatter.formatToParts(date)
    let year = 0
    let month = 1
    let day = 1
    let hour = 0
    for (const part of parts) {
      if (part.type === 'year') year = Number(part.value)
      else if (part.type === 'month') month = Number(part.value)
      else if (part.type === 'day') day = Number(part.value)
      else if (part.type === 'hour') hour = Number(part.value) % 24
    }
    const adjustedDay = hour < rolloverHour ? day - 1 : day
    return Math.floor(Date.UTC(year, month - 1, adjustedDay) / MS_PER_DAY)
  }

  const year = date.getFullYear()
  const month = date.getMonth()
  const day = date.getHours() < rolloverHour ? date.getDate() - 1 : date.getDate()
  return Math.floor(Date.UTC(year, month, day) / MS_PER_DAY)
}

/**
 * Shared FSRS-6 revlog preprocessor:
 * 1. Groups rows by `card_id` and sorts chronologically.
 * 2. Applies Manual Reset (`rating = 0` / `review_type = 'manual'`) truncation,
 *    dropping the reset marker and all earlier reviews for that card.
 * 3. Computes per-review study-day `deltaT` using the 4:00 AM rollover boundary.
 * 4. Keeps all post-reset reviews (`deltaT === 0` and `deltaT >= 1`) in `byCard`
 *    for `@open-spaced-repetition/binding`, while counting only `deltaT >= 1`
 *    long-term recall reviews in `trainableReviewCount` and `trainableCountByCard`.
 */
export function preprocessRevlogsForFsrs6<T extends FsrsRevlogInputRow>(
  rows: readonly T[],
  options?: StudyDayRolloverOptions,
): PreprocessedFsrsHistory<T> {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    const cardId = typeof row.card_id === 'string' ? row.card_id : ''
    if (!cardId) continue
    const list = grouped.get(cardId)
    if (list) {
      list.push(row)
    } else {
      grouped.set(cardId, [row])
    }
  }

  const byCard = new Map<string, PreprocessedCardReview<T>[]>()
  const trainableCountByCard = new Map<string, number>()
  let trainableReviewCount = 0
  let postResetReviewCount = 0

  for (const [cardId, cardRows] of grouped.entries()) {
    const sorted = [...cardRows].sort(compareRevlogRowsChronologically)
    let kept: T[] = []

    for (const row of sorted) {
      if (isManualResetRevlogRow(row)) {
        kept = []
        continue
      }
      if (!isValidRatedRevlogRow(row)) {
        continue
      }
      const timestampMs =
        typeof row.reviewed_at === 'string' ? Date.parse(row.reviewed_at) : Number.NaN
      if (!Number.isFinite(timestampMs)) {
        continue
      }
      kept.push(row)
    }

    if (kept.length === 0) {
      continue
    }

    const processed: PreprocessedCardReview<T>[] = []
    let prevStudyDay: number | null = null
    let cardTrainable = 0

    for (const row of kept) {
      const reviewedAt = String(row.reviewed_at)
      const timestampMs = Math.round(Date.parse(reviewedAt))
      const studyDay = getStudyDayNumber(timestampMs, options)
      const deltaT =
        prevStudyDay === null ? 0 : Math.max(0, studyDay - prevStudyDay)
      prevStudyDay = studyDay

      if (deltaT >= 1) {
        cardTrainable += 1
      }

      processed.push({
        row,
        id: typeof row.id === 'string' ? row.id : '',
        cardId,
        rating: Number(row.rating),
        timestampMs,
        reviewedAt,
        studyDay,
        deltaT,
      })
    }

    byCard.set(cardId, processed)
    trainableCountByCard.set(cardId, cardTrainable)
    trainableReviewCount += cardTrainable
    postResetReviewCount += processed.length
  }

  return {
    byCard,
    trainableCountByCard,
    trainableReviewCount,
    postResetReviewCount,
  }
}
