import {
  DefaultScheduler,
  State,
  type DefaultSchedulerCard,
  type DefaultSchedulerRevlog,
  type Grade,
  type PreviewItem,
  type ScheduleResult,
  type StepUnit,
} from 'ts-fsrs'
import { FSRS7_DEFAULT_WEIGHTS } from 'ts-fsrs/models/fsrs-7'
import type { EasyDayKey, EasyDaysMap } from '../types/kioku'

export type KiokuScheduler = Awaited<ReturnType<typeof DefaultScheduler<'FSRS-7'>>>
export type KiokuPreviewItem = PreviewItem<
  DefaultSchedulerCard<'FSRS-7'>,
  DefaultSchedulerRevlog<'FSRS-7'>
>
export type KiokuScheduleResult = ScheduleResult<
  DefaultSchedulerCard<'FSRS-7'>,
  DefaultSchedulerRevlog<'FSRS-7'>
>

export interface FsrsSchedulerOptionsInput {
  desiredRetention: number
  max_interval: number
  fsrs_params: readonly number[] | null
  learning_steps: string
  relearning_steps: string
  easy_days?: EasyDaysMap
}

let schedulerPromise: Promise<KiokuScheduler> | null = null
const optionsSchedulerCache = new Map<string, Promise<KiokuScheduler>>()

const STEP_PARSE_REGEX = /^(\d+(?:\.\d+)?)([smhd])$/i
const MS_PER_DAY = 86_400_000
const WEEKDAY_KEYS: readonly EasyDayKey[] = [
  'sun',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
]

/**
 * Parses an Anki steps string (e.g. `'1m 10m'`, `'30s 5m 1d'`, or `''`) into
 * normalized `ts-fsrs` `StepUnit[]`. Converts seconds (`s`) into fractional minutes (`m`).
 */
export function parseStepsForTsFsrs(raw: string): StepUnit[] {
  const trimmed = raw.trim()
  if (!trimmed) return []

  const result: StepUnit[] = []
  for (const token of trimmed.split(/\s+/)) {
    const match = STEP_PARSE_REGEX.exec(token)
    if (!match) continue
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount <= 0) continue
    const unit = match[2].toLowerCase()
    if (unit === 's') {
      const minutes = Number((amount / 60).toFixed(4))
      if (minutes > 0) {
        result.push(`${minutes}m` as StepUnit)
      }
    } else if (unit === 'm' || unit === 'h' || unit === 'd') {
      result.push(`${amount}${unit}` as StepUnit)
    }
  }
  return result
}

/**
 * Lazily initializes and caches a singleton ts-fsrs v6 DefaultScheduler (FSRS-7).
 */
export function getFsrsScheduler(): Promise<KiokuScheduler> {
  if (!schedulerPromise) {
    schedulerPromise = DefaultScheduler().catch((error: unknown) => {
      schedulerPromise = null
      throw error
    })
  }
  return schedulerPromise
}

/**
 * Builds and caches a `ts-fsrs` FSRS-7 scheduler configured with the card's
 * resolved deck options (`desiredRetention`, `maximumInterval`, `weights`,
 * `learningSteps`, `relearningSteps`).
 */
export function getSchedulerForOptions(
  options: FsrsSchedulerOptionsInput,
): Promise<KiokuScheduler> {
  const desiredRetention = Math.min(0.99, Math.max(0.7, options.desiredRetention))
  const maximumInterval = Math.max(1, Math.min(36500, Math.round(options.max_interval)))
  const learningSteps = parseStepsForTsFsrs(options.learning_steps)
  const relearningSteps = parseStepsForTsFsrs(options.relearning_steps)
  const validWeights =
    options.fsrs_params &&
    options.fsrs_params.length === FSRS7_DEFAULT_WEIGHTS.length &&
    options.fsrs_params.every((w) => Number.isFinite(w))
      ? [...options.fsrs_params]
      : undefined

  const hasExplicitSteps =
    learningSteps.length > 0 || relearningSteps.length > 0

  const cacheKey = JSON.stringify({
    r: desiredRetention,
    m: maximumInterval,
    ls: learningSteps,
    rls: relearningSteps,
    w: validWeights ?? null,
  })

  const existing = optionsSchedulerCache.get(cacheKey)
  if (existing) return existing

  const created = DefaultScheduler({
    version: 'FSRS-7',
    desiredRetention,
    maximumInterval,
    learningSteps,
    relearningSteps,
    enableShortTerm: hasExplicitSteps,
    allowModelOverride: !hasExplicitSteps,
    ...(validWeights ? { weights: validWeights } : {}),
  }).catch((error: unknown) => {
    optionsSchedulerCache.delete(cacheKey)
    throw error
  })

  optionsSchedulerCache.set(cacheKey, created)
  return created
}

/**
 * Creates a brand-new FSRS card state at `now` using the singleton scheduler.
 */
export async function createNewFsrsCard(
  now: Date = new Date(),
): Promise<DefaultSchedulerCard<'FSRS-7'>> {
  const scheduler = await getFsrsScheduler()
  return scheduler.newCard({ now })
}

/**
 * Computes current retrievability (0..1) via `ts-fsrs` FSRS-7 forgetting curve.
 * Returns 0 for New cards or cards with no prior review.
 */
export function computeCardRetrievability(
  scheduler: KiokuScheduler,
  card: DefaultSchedulerCard<'FSRS-7'>,
  now: Date = new Date(),
): number {
  if (card.state === State.New || !card.lastReviewAt) {
    return 0
  }
  const elapsedDays = Math.max(
    0,
    (now.getTime() - card.lastReviewAt.getTime()) / MS_PER_DAY,
  )
  try {
    const r = scheduler.model.forgettingCurve(card, elapsedDays)
    return Number.isFinite(r) ? r : 0
  } catch {
    return 0
  }
}

function formatLocalDateYmd(date: Date): string {
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

function areEasyDaysAllEqual(easyDays: EasyDaysMap): boolean {
  const first = easyDays.mon
  return (
    easyDays.tue === first &&
    easyDays.wed === first &&
    easyDays.thu === first &&
    easyDays.fri === first &&
    easyDays.sat === first &&
    easyDays.sun === first
  )
}

/**
 * Easy Days post-pass:
 * - Only applies when scheduling a card to `State.Review` with an interval `>= 2` days,
 *   and when the weekday weights in `easyDays` are not all equal.
 * - Searches candidate fuzz window `±Math.max(1, Math.round(interval * 0.05))`,
 *   clamped to `[1, maxInterval]`.
 * - Prefers days with the highest weekday multiplier (`1 > 0.5 > 0`), breaking ties
 *   by distance to the original target interval (and lighter existing review load).
 */
export function applyEasyDaysPostPass(
  card: DefaultSchedulerCard<'FSRS-7'>,
  now: Date,
  easyDays: EasyDaysMap | undefined,
  maxInterval: number,
  reviewLoadByDate?: ReadonlyMap<string, number>,
): DefaultSchedulerCard<'FSRS-7'> {
  if (!easyDays || card.state !== State.Review || areEasyDaysAllEqual(easyDays)) {
    return card
  }

  const rawIntervalDays =
    typeof card.scheduledDays === 'number' && card.scheduledDays > 0
      ? card.scheduledDays
      : (card.dueAt.getTime() - now.getTime()) / MS_PER_DAY

  if (!Number.isFinite(rawIntervalDays) || rawIntervalDays < 2) {
    return card
  }

  const baseDays = Math.max(2, Math.round(rawIntervalDays))
  const windowRadius = Math.max(1, Math.round(baseDays * 0.05))
  const minCandidate = Math.max(1, baseDays - windowRadius)
  const maxCandidate = Math.min(
    Math.max(1, Math.round(maxInterval)),
    baseDays + windowRadius,
  )

  let bestDays = baseDays
  let bestWeight = -1
  let bestDistance = Number.POSITIVE_INFINITY
  let bestLoad = Number.POSITIVE_INFINITY

  for (let d = minCandidate; d <= maxCandidate; d += 1) {
    const candidateDate = new Date(now.getTime() + d * MS_PER_DAY)
    const weekdayKey = WEEKDAY_KEYS[candidateDate.getDay()] ?? 'mon'
    const weight = easyDays[weekdayKey] ?? 1
    const distance = Math.abs(d - baseDays)
    const load = reviewLoadByDate?.get(formatLocalDateYmd(candidateDate)) ?? 0

    const isBetter =
      weight > bestWeight ||
      (weight === bestWeight &&
        (load < bestLoad || (load === bestLoad && distance < bestDistance)))

    if (isBetter) {
      bestWeight = weight
      bestLoad = load
      bestDistance = distance
      bestDays = d
    }
  }

  if (bestDays === baseDays) {
    return card
  }

  const deltaDays = bestDays - baseDays
  const adjustedDueAt = new Date(card.dueAt.getTime() + deltaDays * MS_PER_DAY)

  return {
    ...card,
    dueAt: adjustedDueAt,
    scheduledDays: bestDays,
  }
}

/**
 * Runs `scheduler.preview` and applies the Easy Days post-pass so rating button
 * intervals match the exact scheduled intervals.
 */
export function previewCardWithOptions(
  scheduler: KiokuScheduler,
  card: DefaultSchedulerCard<'FSRS-7'>,
  now: Date,
  options: Pick<FsrsSchedulerOptionsInput, 'easy_days' | 'max_interval'>,
  reviewLoadByDate?: ReadonlyMap<string, number>,
): KiokuPreviewItem[] {
  const items = Array.from(scheduler.preview({ card, now }))
  return items.map((item) => ({
    ...item,
    card: applyEasyDaysPostPass(
      item.card,
      now,
      options.easy_days,
      options.max_interval,
      reviewLoadByDate,
    ),
  }))
}

/**
 * Runs `scheduler.review` and applies the Easy Days post-pass to the resulting card.
 */
export function reviewCardWithOptions(
  scheduler: KiokuScheduler,
  card: DefaultSchedulerCard<'FSRS-7'>,
  grade: Grade,
  now: Date,
  options: Pick<FsrsSchedulerOptionsInput, 'easy_days' | 'max_interval'>,
  reviewLoadByDate?: ReadonlyMap<string, number>,
): KiokuScheduleResult {
  const res = scheduler.review({ card, grade, now })
  const adjustedCard = applyEasyDaysPostPass(
    res.card,
    now,
    options.easy_days,
    options.max_interval,
    reviewLoadByDate,
  )
  return {
    ...res,
    card: adjustedCard,
  }
}

function parseRequiredDate(value: unknown, fieldName: string): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`Invalid Date instance in fsrs_state.${fieldName}`)
    }
    return new Date(value.getTime())
  }

  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid date value in fsrs_state.${fieldName}: ${String(value)}`)
    }
    return parsed
  }

  throw new Error(`Missing or invalid fsrs_state.${fieldName}`)
}

function parseOptionalDate(value: unknown, fieldName: string): Date | null {
  if (value === null || value === undefined || value === '') {
    return null
  }
  return parseRequiredDate(value, fieldName)
}

/**
 * Safely hydrates Date fields (`dueAt`, `lastReviewAt`) when reading `fsrs_state`
 * from Supabase JSONB before passing the card into `ts-fsrs`.
 */
export function hydrateFsrsCard(raw: unknown): DefaultSchedulerCard<'FSRS-7'> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid fsrs_state payload: expected an object')
  }

  const record = raw as Record<string, unknown>
  const dueAt = parseRequiredDate(record.dueAt, 'dueAt')
  const lastReviewAt = parseOptionalDate(record.lastReviewAt, 'lastReviewAt')

  return {
    ...(record as unknown as DefaultSchedulerCard<'FSRS-7'>),
    dueAt,
    lastReviewAt,
  }
}

/**
 * Safely hydrates Date fields (`dueAt`, `lastReviewAt`, `reviewTime`) when reading
 * a serialized FSRS revlog entry back from JSONB (e.g. for `scheduler.rollback`).
 */
export function hydrateFsrsRevlog(raw: unknown): DefaultSchedulerRevlog<'FSRS-7'> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid fsrs revlog payload: expected an object')
  }

  const record = raw as Record<string, unknown>
  const dueAt = parseRequiredDate(record.dueAt, 'dueAt')
  const lastReviewAt = parseOptionalDate(record.lastReviewAt, 'lastReviewAt')
  const reviewTime = parseRequiredDate(record.reviewTime, 'reviewTime')

  return {
    ...(record as unknown as DefaultSchedulerRevlog<'FSRS-7'>),
    dueAt,
    lastReviewAt,
    reviewTime,
  }
}
