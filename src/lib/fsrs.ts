import {
  dateChrono,
  defineScheduler,
  schedulerDesiredRetentionMiddleware,
  schedulerFuzzingMiddleware,
  schedulerLearningStepsMiddleware,
  schedulerMaximumIntervalMiddleware,
  schedulerMonotonicIntervalMiddleware,
  schedulerScheduledDaysMiddleware,
  schedulerStatsMiddleware,
  State,
  type DefaultScheduler,
  type DefaultSchedulerCard,
  type DefaultSchedulerRevlog,
  type Grade,
  type PreviewItem,
  type ScheduleResult,
  type StepUnit,
} from 'ts-fsrs'
import {
  clipFSRS6Parameters,
  FSRS6_DEFAULT_WEIGHTS,
  FSRS6Model,
  migrateFSRS6Parameters,
} from 'ts-fsrs/models/fsrs-6'
import type { EasyDayKey, EasyDaysMap } from '../types/kioku'

export type KiokuScheduler = Awaited<ReturnType<typeof DefaultScheduler<'FSRS-6'>>>
export type KiokuPreviewItem = PreviewItem<
  DefaultSchedulerCard<'FSRS-6'>,
  DefaultSchedulerRevlog<'FSRS-6'>
>
export type KiokuScheduleResult = ScheduleResult<
  DefaultSchedulerCard<'FSRS-6'>,
  DefaultSchedulerRevlog<'FSRS-6'>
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
export const STUDY_DAY_ROLLOVER_HOUR = 4
const MIN_INTRADAY_INTERVAL_MS = 60_000
const MIN_INTRADAY_DAYS = 1 / 1440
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
 * Returns the next local `04:00:00.000` study-day rollover timestamp strictly
 * after `now` (matching Anki's default 4:00 AM day boundary).
 */
export function getNextStudyDayRollover(now: Date = new Date()): Date {
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    STUDY_DAY_ROLLOVER_HOUR,
    0,
    0,
    0,
  )
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1)
  }
  return target
}

/**
 * Returns the local `04:00:00.000` start timestamp of `now`'s current study day.
 */
export function getStudyDayStart(now: Date = new Date()): Date {
  const nextRollover = getNextStudyDayRollover(now)
  return new Date(
    nextRollover.getFullYear(),
    nextRollover.getMonth(),
    nextRollover.getDate() - 1,
    STUDY_DAY_ROLLOVER_HOUR,
    0,
    0,
    0,
  )
}

/**
 * Returns an integer local study-day number using Anki / Kioku's 4:00 AM local
 * day rollover boundary (`00:00–03:59` local belongs to the previous study day).
 * Using `Date.UTC(localY, localM, localD)` keeps day counting exact across DST.
 */
export function getLocalStudyDayNumber(date: Date): number {
  const year = date.getFullYear()
  const month = date.getMonth()
  const day =
    date.getHours() < STUDY_DAY_ROLLOVER_HOUR
      ? date.getDate() - 1
      : date.getDate()
  return Math.floor(Date.UTC(year, month, day) / MS_PER_DAY)
}

/**
 * Computes non-negative elapsed study days between `from` and `to` using local
 * 4:00 AM day rollover instead of `ts-fsrs` `dateChrono`'s UTC-midnight boundary.
 * This prevents same-session Learning reviews that cross 00:00 UTC (e.g. 07:55 ->
 * 08:05 in UTC+8) from jumping `elapsedDays` from 0 to 1 and bypassing FSRS-6
 * short-term stability.
 */
export function studyDayDiffInDays(from: Date, to: Date): number {
  return Math.max(0, getLocalStudyDayNumber(to) - getLocalStudyDayNumber(from))
}

const studyDayDateChrono: typeof dateChrono = {
  ...dateChrono,
  create(ctx) {
    const base = dateChrono.create(ctx)
    return {
      ...base,
      difference(from: Date, to: Date): number {
        if (ctx.config.fractionalDays) {
          return base.difference(from, to)
        }
        return studyDayDiffInDays(from, to)
      },
    }
  },
}

const kiokuFsrs6SchedulerDefinition = defineScheduler({
  model: FSRS6Model,
  chrono: studyDayDateChrono,
}).use(
  schedulerDesiredRetentionMiddleware,
  schedulerFuzzingMiddleware,
  schedulerStatsMiddleware,
  schedulerScheduledDaysMiddleware,
  schedulerLearningStepsMiddleware,
  schedulerMaximumIntervalMiddleware,
  schedulerMonotonicIntervalMiddleware,
)

function createKiokuFsrs6Scheduler(options: {
  desiredRetention: number
  maximumInterval: number
  learningSteps: readonly StepUnit[]
  relearningSteps: readonly StepUnit[]
  weights?: readonly number[]
}): KiokuScheduler {
  const enableShortTerm = true
  const migrated = migrateFSRS6Parameters(
    options.weights ? Array.from(options.weights) : undefined,
  )
  const clippedWeights = clipFSRS6Parameters(
    migrated,
    options.relearningSteps.length,
    enableShortTerm,
  )

  return kiokuFsrs6SchedulerDefinition.create({
    config: {
      fractionalDays: false,
      weights: clippedWeights,
      enableShortTerm,
      numRelearningSteps: options.relearningSteps.length,
      desiredRetention: options.desiredRetention,
      learningSteps: Array.from(options.learningSteps),
      relearningSteps: Array.from(options.relearningSteps),
      allowModelOverride: false,
      enableFuzz: false,
      maximumInterval: options.maximumInterval,
    },
  }) as unknown as KiokuScheduler
}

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
 * Lazily initializes and caches a singleton ts-fsrs v6 FSRS-6 scheduler
 * aligned with Anki's exact FSRS-6 defaults (`1m 10m` learning steps, `10m`
 * relearning step, `desiredRetention: 0.9`, `enableShortTerm: true`,
 * `allowModelOverride: false`, local 4:00 AM study-day rollover).
 */
export function getFsrsScheduler(): Promise<KiokuScheduler> {
  if (!schedulerPromise) {
    schedulerPromise = Promise.resolve().then(() =>
      createKiokuFsrs6Scheduler({
        desiredRetention: 0.9,
        maximumInterval: 36500,
        learningSteps: ['1m', '10m'],
        relearningSteps: ['10m'],
      }),
    ).catch((error: unknown) => {
      schedulerPromise = null
      throw error
    })
  }
  return schedulerPromise
}

/**
 * Builds and caches a `ts-fsrs` FSRS-6 scheduler configured with the card's
 * resolved deck options (`desiredRetention`, `maximumInterval`, `weights`,
 * `learningSteps`, `relearningSteps`) and local 4:00 AM study-day rollover.
 *
 * Legacy 34-weight FSRS-7 parameter arrays are ignored so the scheduler safely
 * falls back to FSRS-6's 21 default weights unless a valid 21-weight array is provided.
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
    options.fsrs_params.length === FSRS6_DEFAULT_WEIGHTS.length &&
    options.fsrs_params.every((w) => Number.isFinite(w))
      ? [...options.fsrs_params]
      : undefined

  const cacheKey = JSON.stringify({
    v: 'FSRS-6',
    r: desiredRetention,
    m: maximumInterval,
    ls: learningSteps,
    rls: relearningSteps,
    w: validWeights ?? null,
  })

  const existing = optionsSchedulerCache.get(cacheKey)
  if (existing) return existing

  const created = Promise.resolve().then(() =>
    createKiokuFsrs6Scheduler({
      desiredRetention,
      maximumInterval,
      learningSteps,
      relearningSteps,
      weights: validWeights,
    }),
  ).catch((error: unknown) => {
    optionsSchedulerCache.delete(cacheKey)
    throw error
  })

  optionsSchedulerCache.set(cacheKey, created)
  return created
}

/**
 * Creates a brand-new FSRS-6 card state at `now` using the singleton scheduler.
 */
export async function createNewFsrsCard(
  now: Date = new Date(),
): Promise<DefaultSchedulerCard<'FSRS-6'>> {
  const scheduler = await getFsrsScheduler()
  return scheduler.newCard({ now })
}

/**
 * Computes current retrievability (0..1) via `ts-fsrs` FSRS-6 forgetting curve.
 * Returns 0 for New cards or cards with no prior review.
 */
export function computeCardRetrievability(
  scheduler: KiokuScheduler,
  card: DefaultSchedulerCard<'FSRS-6'>,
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
  card: DefaultSchedulerCard<'FSRS-6'>,
  now: Date,
  easyDays: EasyDaysMap | undefined,
  maxInterval: number,
  reviewLoadByDate?: ReadonlyMap<string, number>,
): DefaultSchedulerCard<'FSRS-6'> {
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
 * Harmless 1-minute (`60s`) fallback floor when a user explicitly clears
 * learning/relearning steps and an intraday interval would fall below 60s.
 */
export function applyMinIntradayFloor(
  card: DefaultSchedulerCard<'FSRS-6'>,
  now: Date,
  options?: Partial<
    Pick<FsrsSchedulerOptionsInput, 'learning_steps' | 'relearning_steps'>
  >,
): DefaultSchedulerCard<'FSRS-6'> {
  const diffMs = card.dueAt.getTime() - now.getTime()
  if (diffMs >= MIN_INTRADAY_INTERVAL_MS) {
    return card
  }

  const isIntradayOrLearning =
    card.state === State.Learning ||
    card.state === State.Relearning ||
    diffMs < MS_PER_DAY

  if (!isIntradayOrLearning) {
    return card
  }

  const hasCustomStepsForState =
    card.state === State.Relearning
      ? parseStepsForTsFsrs(options?.relearning_steps ?? '').length > 0
      : parseStepsForTsFsrs(options?.learning_steps ?? '').length > 0

  if (hasCustomStepsForState) {
    return card
  }

  return {
    ...card,
    dueAt: new Date(now.getTime() + MIN_INTRADAY_INTERVAL_MS),
    scheduledDays: Math.max(card.scheduledDays ?? 0, MIN_INTRADAY_DAYS),
  }
}

/**
 * Runs `scheduler.preview`, applies the blank-step intraday floor if needed,
 * and applies the Easy Days post-pass so rating button intervals match the
 * exact scheduled intervals.
 */
export function previewCardWithOptions(
  scheduler: KiokuScheduler,
  card: DefaultSchedulerCard<'FSRS-6'>,
  now: Date,
  options: Pick<FsrsSchedulerOptionsInput, 'easy_days' | 'max_interval'> &
    Partial<
      Pick<FsrsSchedulerOptionsInput, 'learning_steps' | 'relearning_steps'>
    >,
  reviewLoadByDate?: ReadonlyMap<string, number>,
): KiokuPreviewItem[] {
  const items = Array.from(scheduler.preview({ card, now }))
  return items.map((item) => ({
    ...item,
    card: applyEasyDaysPostPass(
      applyMinIntradayFloor(item.card, now, options),
      now,
      options.easy_days,
      options.max_interval,
      reviewLoadByDate,
    ),
  }))
}

/**
 * Runs `scheduler.review`, applies the blank-step intraday floor if needed,
 * and applies the Easy Days post-pass to the resulting card.
 */
export function reviewCardWithOptions(
  scheduler: KiokuScheduler,
  card: DefaultSchedulerCard<'FSRS-6'>,
  grade: Grade,
  now: Date,
  options: Pick<FsrsSchedulerOptionsInput, 'easy_days' | 'max_interval'> &
    Partial<
      Pick<FsrsSchedulerOptionsInput, 'learning_steps' | 'relearning_steps'>
    >,
  reviewLoadByDate?: ReadonlyMap<string, number>,
): KiokuScheduleResult {
  const res = scheduler.review({ card, grade, now })
  const flooredCard = applyMinIntradayFloor(res.card, now, options)
  const adjustedCard = applyEasyDaysPostPass(
    flooredCard,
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
 * Safely hydrates Date fields (`dueAt`, `lastReviewAt`) and normalizes
 * `learningStep` when reading `fsrs_state` from Supabase JSONB before passing
 * the card into `ts-fsrs`.
 */
export function hydrateFsrsCard(raw: unknown): DefaultSchedulerCard<'FSRS-6'> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid fsrs_state payload: expected an object')
  }

  const record = raw as Record<string, unknown>
  const dueAt = parseRequiredDate(record.dueAt, 'dueAt')
  const lastReviewAt = parseOptionalDate(record.lastReviewAt, 'lastReviewAt')
  const learningStep =
    typeof record.learningStep === 'number' &&
    Number.isInteger(record.learningStep) &&
    record.learningStep >= 0
      ? record.learningStep
      : 0

  return {
    ...(record as unknown as DefaultSchedulerCard<'FSRS-6'>),
    dueAt,
    lastReviewAt,
    learningStep,
  }
}

/**
 * Safely hydrates Date fields (`dueAt`, `lastReviewAt`, `reviewTime`) when reading
 * a serialized FSRS revlog entry back from JSONB (e.g. for `scheduler.rollback`).
 */
export function hydrateFsrsRevlog(raw: unknown): DefaultSchedulerRevlog<'FSRS-6'> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid fsrs revlog payload: expected an object')
  }

  const record = raw as Record<string, unknown>
  const dueAt = parseRequiredDate(record.dueAt, 'dueAt')
  const lastReviewAt = parseOptionalDate(record.lastReviewAt, 'lastReviewAt')
  const reviewTime = parseRequiredDate(record.reviewTime, 'reviewTime')

  return {
    ...(record as unknown as DefaultSchedulerRevlog<'FSRS-6'>),
    dueAt,
    lastReviewAt,
    reviewTime,
  }
}
