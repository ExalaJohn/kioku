import {
  DefaultScheduler,
  type DefaultSchedulerCard,
  type DefaultSchedulerRevlog,
} from 'ts-fsrs'

export type KiokuScheduler = Awaited<ReturnType<typeof DefaultScheduler<'FSRS-7'>>>

let schedulerPromise: Promise<KiokuScheduler> | null = null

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
 * Creates a brand-new FSRS card state at `now` using the singleton scheduler.
 */
export async function createNewFsrsCard(
  now: Date = new Date(),
): Promise<DefaultSchedulerCard<'FSRS-7'>> {
  const scheduler = await getFsrsScheduler()
  return scheduler.newCard({ now })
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
