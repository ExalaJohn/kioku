import { State } from 'ts-fsrs'
import {
  FSRS6_DEFAULT_WEIGHTS,
  FSRS6_MODEL_BOUNDS,
  FSRS6Algorithm,
} from 'ts-fsrs/models/fsrs-6'
import {
  applyEasyDaysPostPass,
  hydrateFsrsCard,
  parseStepsForTsFsrs,
  STUDY_DAY_ROLLOVER_HOUR,
} from './fsrs'
import {
  isManualResetRevlogRow,
  preprocessRevlogsForFsrs6,
  type RevlogRowLike,
} from './revlog'
import { supabase } from './supabase'
import { UNDO_BATCH_SIZE, withUndo, type UndoTx } from './undoEngine'
import type {
  Deck,
  DeckPreset,
  DeckPresetValues,
  EasyDaysMap,
  KiokuFsrsCard,
} from '../types/kioku'

const MS_PER_DAY = 86_400_000
const FETCH_PAGE_SIZE = 1000
const DECK_IN_BATCH_THRESHOLD = 150

export interface FsrsOptimizeHealthMetrics {
  logLoss: number
  rmse: number
}

export interface FsrsOptimizeHealthResult {
  /** Out-of-sample cross-validation metrics from `evaluateWithTimeSeriesSplits`. */
  timeSeriesCv: FsrsOptimizeHealthMetrics
  /** Direct evaluation of Default vs Optimized FSRS-6 weight vectors via `FSRSBinding.evaluate`. */
  comparison: {
    defaultMetrics: FsrsOptimizeHealthMetrics
    optimizedMetrics: FsrsOptimizeHealthMetrics
  }
}

export type FsrsOptimizeResponse =
  | {
      status: 'ok'
      parameters: number[]
      reviewCount: number
      itemCount: number
      health: FsrsOptimizeHealthResult | null
    }
  | {
      status: 'insufficient_data'
      reviewCount: number
      itemCount: number
      message: string
    }

export interface OptimizePresetApiInput {
  presetId: string
  searchFilter?: string
  checkHealth?: boolean
  relearningSteps?: string
  nextDayStartsAt?: number
}

export function formatOptimizedWeights(weights: readonly number[]): string {
  return weights.map((w) => w.toFixed(4)).join(', ')
}

export function roundWeightsTo4Decimals(weights: readonly number[]): number[] {
  return weights.map((w) => Number(w.toFixed(4)))
}

function getBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return tz && tz.trim().length > 0 ? tz : 'UTC'
  } catch {
    return 'UTC'
  }
}

/**
 * Calls `POST /api/fsrs/optimize` authenticated with the current Supabase session
 * Bearer token so the serverless optimizer runs strictly under the user's RLS scope.
 */
export async function optimizePresetViaApi(
  input: OptimizePresetApiInput,
): Promise<FsrsOptimizeResponse> {
  const { data: sessionData, error: sessionErr } =
    await supabase.auth.getSession()
  const accessToken = sessionData.session?.access_token
  if (sessionErr || !accessToken) {
    throw new Error('You must be signed in to optimize FSRS parameters.')
  }

  const numRelearningSteps =
    typeof input.relearningSteps === 'string'
      ? parseStepsForTsFsrs(input.relearningSteps).length
      : undefined

  const response = await fetch('/api/fsrs/optimize', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      presetId: input.presetId,
      searchFilter: input.searchFilter ?? '',
      checkHealth: input.checkHealth ?? true,
      timezone: getBrowserTimezone(),
      timezoneOffsetMinutes: new Date().getTimezoneOffset(),
      nextDayStartsAt: input.nextDayStartsAt ?? 4,
      ...(numRelearningSteps !== undefined ? { numRelearningSteps } : {}),
    }),
  })

  let parsedBody: unknown = null
  try {
    parsedBody = await response.json()
  } catch {
    parsedBody = null
  }

  if (!response.ok) {
    const errMsg =
      typeof parsedBody === 'object' &&
      parsedBody !== null &&
      'error' in parsedBody &&
      typeof (parsedBody as Record<string, unknown>).error === 'string'
        ? String((parsedBody as Record<string, unknown>).error)
        : `Optimizer request failed (HTTP ${response.status}).`
    throw new Error(errMsg)
  }

  if (typeof parsedBody !== 'object' || parsedBody === null) {
    throw new Error('Unexpected empty response from FSRS optimizer.')
  }

  const rec = parsedBody as Record<string, unknown>
  if (rec.status === 'insufficient_data') {
    return {
      status: 'insufficient_data',
      reviewCount: Number(rec.reviewCount) || 0,
      itemCount: Number(rec.itemCount) || 0,
      message:
        typeof rec.message === 'string'
          ? rec.message
          : 'Not enough review history to optimize FSRS parameters.',
    }
  }

  if (
    rec.status === 'ok' &&
    Array.isArray(rec.parameters) &&
    rec.parameters.length === FSRS6_DEFAULT_WEIGHTS.length &&
    rec.parameters.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    const rawHealth =
      typeof rec.health === 'object' && rec.health !== null
        ? (rec.health as FsrsOptimizeHealthResult)
        : null
    return {
      status: 'ok',
      parameters: rec.parameters as number[],
      reviewCount: Number(rec.reviewCount) || 0,
      itemCount: Number(rec.itemCount) || 0,
      health: rawHealth,
    }
  }

  throw new Error('Invalid payload returned from FSRS optimizer.')
}

export interface RescheduleProgress {
  phase: 'loading' | 'updating'
  processed: number
  total: number
  rescheduled: number
}

export interface RescheduleCardsInput {
  userId: string
  affectedDecks: ReadonlyArray<
    Pick<Deck, 'id' | 'name' | 'desired_retention_override'>
  >
  presetValues: Pick<
    DeckPresetValues,
    'desired_retention' | 'fsrs_params' | 'max_interval' | 'easy_days'
  >
  onProgress?: (progress: RescheduleProgress) => void
}

export interface RescheduleCardsResult {
  scannedReviewCards: number
  rescheduledCount: number
}

function areWeightsEqual(
  a: readonly number[] | null,
  b: readonly number[] | null,
): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i] - b[i]) > 1e-9) return false
  }
  return true
}

function areEasyDaysEqual(a: EasyDaysMap, b: EasyDaysMap): boolean {
  return (
    a.mon === b.mon &&
    a.tue === b.tue &&
    a.wed === b.wed &&
    a.thu === b.thu &&
    a.fri === b.fri &&
    a.sat === b.sat &&
    a.sun === b.sun
  )
}

/**
 * Checks whether any scheduling parameter changed between baseline and saved
 * values, distinguishing preset-wide changes from a `This deck`-only retention change.
 */
export function detectSchedulingChanges(input: {
  prevPresetId: string
  nextPresetId: string
  prevPresetValues: Pick<
    DeckPresetValues,
    'desired_retention' | 'fsrs_params' | 'max_interval' | 'easy_days'
  >
  nextPresetValues: Pick<
    DeckPresetValues,
    'desired_retention' | 'fsrs_params' | 'max_interval' | 'easy_days'
  >
  prevDeckRetentionOverride: number | null
  nextDeckRetentionOverride: number | null
  applyToAllSubdecks: boolean
}): {
  anyChanged: boolean
  presetSchedulingChanged: boolean
  deckRetentionChanged: boolean
} {
  const presetSchedulingChanged =
    input.prevPresetId !== input.nextPresetId ||
    input.applyToAllSubdecks ||
    Math.abs(
      input.prevPresetValues.desired_retention -
        input.nextPresetValues.desired_retention,
    ) > 1e-9 ||
    !areWeightsEqual(
      input.prevPresetValues.fsrs_params,
      input.nextPresetValues.fsrs_params,
    ) ||
    input.prevPresetValues.max_interval !==
      input.nextPresetValues.max_interval ||
    !areEasyDaysEqual(
      input.prevPresetValues.easy_days,
      input.nextPresetValues.easy_days,
    )

  const deckRetentionChanged =
    input.prevDeckRetentionOverride !== input.nextDeckRetentionOverride

  return {
    anyChanged: presetSchedulingChanged || deckRetentionChanged,
    presetSchedulingChanged,
    deckRetentionChanged,
  }
}

/**
 * Recomputes next interval and `due` date from `lastReviewAt` for all
 * Review-state (non-new, non-suspended, non-intraday-learning) cards in the
 * affected deck(s) using their existing FSRS-6 memory state (`stability`,
 * `difficulty`) without altering memory state or inserting any `revlog` rows.
 */
export async function rescheduleReviewCardsForDecks(
  input: RescheduleCardsInput,
  tx?: UndoTx,
): Promise<RescheduleCardsResult> {
  if (input.affectedDecks.length === 0) {
    return { scannedReviewCards: 0, rescheduledCount: 0 }
  }

  const deckById = new Map(input.affectedDecks.map((d) => [d.id, d]))
  const deckIds = Array.from(deckById.keys())
  const useDeckInFilter = deckIds.length <= DECK_IN_BATCH_THRESHOLD

  const weights =
    input.presetValues.fsrs_params &&
    input.presetValues.fsrs_params.length === FSRS6_DEFAULT_WEIGHTS.length &&
    input.presetValues.fsrs_params.every((w) => Number.isFinite(w))
      ? [...input.presetValues.fsrs_params]
      : [...FSRS6_DEFAULT_WEIGHTS]

  const maxInterval = Math.max(
    1,
    Math.min(36500, Math.round(input.presetValues.max_interval)),
  )
  const algorithm = new FSRS6Algorithm(weights, true, FSRS6_MODEL_BOUNDS)

  const updatesToApply: Array<{ id: string; patch: Record<string, unknown> }> = []
  let scannedReviewCards = 0
  let offset = 0
  const nowIso = new Date().toISOString()

  input.onProgress?.({
    phase: 'loading',
    processed: 0,
    total: 0,
    rescheduled: 0,
  })

  while (true) {
    let query = supabase
      .from('cards')
      .select('*')
      .eq('user_id', input.userId)
      .eq('suspended', false)
      .order('id', { ascending: true })

    if (useDeckInFilter) {
      query = query.in('deck_id', deckIds)
    }

    const { data, error } = await query.range(
      offset,
      offset + FETCH_PAGE_SIZE - 1,
    )

    if (error) {
      throw new Error(error.message)
    }

    const batch = (data ?? []) as Array<Record<string, unknown>>

    for (const row of batch) {
      const deckId = typeof row.deck_id === 'string' ? row.deck_id : ''
      const deck = deckById.get(deckId)
      if (!deck) continue

      let fsrsCard: KiokuFsrsCard
      try {
        fsrsCard = hydrateFsrsCard(row.fsrs_state)
      } catch {
        continue
      }

      // Only reschedule Review-state cards (exclude New, Learning, Relearning)
      if (fsrsCard.state !== State.Review || !fsrsCard.lastReviewAt) {
        continue
      }
      if (
        !Number.isFinite(fsrsCard.stability) ||
        fsrsCard.stability <= 0 ||
        !Number.isFinite(fsrsCard.difficulty)
      ) {
        continue
      }

      scannedReviewCards += 1

      const effectiveRetention = Math.min(
        0.99,
        Math.max(
          0.7,
          deck.desired_retention_override ??
            input.presetValues.desired_retention,
        ),
      )

      const rawInterval = algorithm.next_interval(
        fsrsCard.stability,
        effectiveRetention,
      )

      if (!Number.isFinite(rawInterval)) continue

      const baseDays = Math.max(
        1,
        Math.min(maxInterval, Math.round(rawInterval)),
      )
      const baseDueAt = new Date(
        fsrsCard.lastReviewAt.getTime() + baseDays * MS_PER_DAY,
      )

      // Apply Easy Days post-pass without mutating stability/difficulty/reps/lapses
      const candidateCard: KiokuFsrsCard = {
        ...fsrsCard,
        dueAt: baseDueAt,
        scheduledDays: baseDays,
      }
      const adjustedCard = applyEasyDaysPostPass(
        candidateCard,
        fsrsCard.lastReviewAt,
        input.presetValues.easy_days,
        maxInterval,
      )

      const nextDueIso = adjustedCard.dueAt.toISOString()
      const prevDueIso =
        typeof row.due === 'string' ? row.due : fsrsCard.dueAt.toISOString()

      const dueChanged =
        Math.abs(adjustedCard.dueAt.getTime() - Date.parse(prevDueIso)) >=
        60_000
      const intervalChanged =
        adjustedCard.scheduledDays !== fsrsCard.scheduledDays

      if (!dueChanged && !intervalChanged) {
        continue
      }

      const cardId = typeof row.id === 'string' ? row.id : String(row.id ?? '')
      if (!cardId) continue
      updatesToApply.push({
        id: cardId,
        patch: {
          due: nextDueIso,
          fsrs_state: adjustedCard,
          updated_at: nowIso,
        },
      })
    }

    input.onProgress?.({
      phase: 'loading',
      processed: scannedReviewCards,
      total: updatesToApply.length,
      rescheduled: 0,
    })

    if (batch.length < FETCH_PAGE_SIZE) break
    offset += FETCH_PAGE_SIZE
  }

  let rescheduledCount = 0
  const totalToUpdate = updatesToApply.length

  const applyUpdates = async (activeTx: UndoTx) => {
    for (let i = 0; i < totalToUpdate; i += UNDO_BATCH_SIZE) {
      const chunk = updatesToApply.slice(i, i + UNDO_BATCH_SIZE)
      await activeTx.updateMany('cards', chunk)
      rescheduledCount += chunk.length
      input.onProgress?.({
        phase: 'updating',
        processed: rescheduledCount,
        total: totalToUpdate,
        rescheduled: rescheduledCount,
      })
    }
  }

  if (totalToUpdate > 0) {
    if (tx) {
      await applyUpdates(tx)
    } else {
      await withUndo('Reschedule cards', input.userId, applyUpdates)
    }
  }

  return {
    scannedReviewCards,
    rescheduledCount,
  }
}

// ============================================================================
// FSRS-6 Optimize Suggester
// ============================================================================

/** Anki's traditional minimum trainable long-term reviews before suggesting full optimization. */
export const FSRS_OPTIMIZE_MIN_REVIEWS = 400
export const FSRS_OPTIMIZE_STALE_DAYS = 30

export interface PresetOptimizeSuggestion {
  presetId: string
  presetName: string
  totalReviews: number
  hasOptimizedWeights: boolean
  isSnoozed: boolean
  eligible: boolean
  newReviewsSinceLast: number
  daysSinceLastOptimized: number | null
}

/**
 * Counts FSRS-6 **trainable long-term reviews** per preset across all active
 * (non-suspended) cards assigned to that preset (decks with `preset_id === null`
 * map to the Default preset):
 * - Uses the shared `preprocessRevlogsForFsrs6` pipeline (Manual Reset `rating = 0`
 *   truncation + local 4:00 AM study-day rollover).
 * - Counts ONLY post-reset reviews with `delta_t >= 1` study day (excluding Day-1
 *   New taps and same-day `delta_t === 0` learning/relearning steps).
 */
export async function fetchValidReviewCountsByPreset(
  userId: string,
  presets: readonly Pick<DeckPreset, 'id' | 'is_default'>[],
  allDecks: readonly Pick<Deck, 'id' | 'preset_id'>[],
): Promise<Map<string, number>> {
  const countsByPreset = new Map<string, number>()
  for (const p of presets) {
    countsByPreset.set(p.id, 0)
  }

  const defaultPresetId =
    presets.find((p) => p.is_default)?.id ?? presets[0]?.id ?? null
  if (!defaultPresetId || allDecks.length === 0) {
    return countsByPreset
  }

  const presetIdByDeckId = new Map<string, string>()
  for (const d of allDecks) {
    presetIdByDeckId.set(d.id, d.preset_id ?? defaultPresetId)
  }

  // 1. Map each active (non-suspended) card_id -> effective preset_id (paginated),
  //    matching the optimizer API's default scope.
  const presetIdByCardId = new Map<string, string>()
  let cardOffset = 0
  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, deck_id')
      .eq('user_id', userId)
      .eq('suspended', false)
      .order('id', { ascending: true })
      .range(cardOffset, cardOffset + FETCH_PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      const cardId = typeof row.id === 'string' ? row.id : ''
      const deckId = typeof row.deck_id === 'string' ? row.deck_id : ''
      const presetId = presetIdByDeckId.get(deckId)
      if (cardId && presetId) {
        presetIdByCardId.set(cardId, presetId)
      }
    }

    if (batch.length < FETCH_PAGE_SIZE) break
    cardOffset += FETCH_PAGE_SIZE
  }

  if (presetIdByCardId.size === 0) {
    return countsByPreset
  }

  // 2. Collect revlog rows for active cards and run the shared FSRS-6 preprocessor
  //    (Manual Reset truncation + local 4:00 AM study-day delta_t >= 1 counting).
  const relevantRevlogs: Array<{
    id: string
    card_id: string
    rating: number
    review_type: 'review' | 'manual'
    reviewed_at: string
  }> = []

  let revOffset = 0
  while (true) {
    const { data, error } = await supabase
      .from('revlog')
      .select('id, card_id, rating, review_type, fsrs_log, reviewed_at')
      .eq('user_id', userId)
      .order('reviewed_at', { ascending: true })
      .order('id', { ascending: true })
      .range(revOffset, revOffset + FETCH_PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const rawRow of batch) {
      const row = rawRow as unknown as RevlogRowLike
      const cardId = typeof row.card_id === 'string' ? row.card_id : ''
      if (!cardId || !presetIdByCardId.has(cardId)) continue

      const isManual = isManualResetRevlogRow(row)
      const rating = Number(row.rating)
      if (!isManual && (!Number.isInteger(rating) || rating < 1 || rating > 4)) {
        continue
      }

      relevantRevlogs.push({
        id: typeof row.id === 'string' ? row.id : '',
        card_id: cardId,
        rating: isManual ? 0 : rating,
        review_type: isManual ? 'manual' : 'review',
        reviewed_at: typeof row.reviewed_at === 'string' ? row.reviewed_at : '',
      })
    }

    if (batch.length < FETCH_PAGE_SIZE) break
    revOffset += FETCH_PAGE_SIZE
  }

  const preprocessed = preprocessRevlogsForFsrs6(relevantRevlogs, {
    rolloverHour: STUDY_DAY_ROLLOVER_HOUR,
  })
  for (const [cardId, trainableCount] of preprocessed.trainableCountByCard.entries()) {
    if (trainableCount <= 0) continue
    const presetId = presetIdByCardId.get(cardId)
    if (!presetId) continue
    countsByPreset.set(
      presetId,
      (countsByPreset.get(presetId) ?? 0) + trainableCount,
    )
  }

  return countsByPreset
}

/**
 * Evaluates whether a preset is ready for FSRS-6 optimization:
 * - Not snoozed (`fsrs_optimize_dismissed_until` is null or in the past), AND
 * - Never optimized (`fsrs_params` null/empty): `totalReviews >= 400` trainable long-term reviews
 * - Already optimized (21 weights):
 *   - `totalReviews >= Math.max((lastReviews ?? 400) * 2, (lastReviews ?? 0) + 400)` (doubling milestone), OR
 *   - `daysSinceLastOptimized >= 30 && newReviewsSinceLast >= 400`.
 */
export function evaluatePresetOptimizeStatus(
  preset: Pick<
    DeckPreset,
    | 'id'
    | 'name'
    | 'fsrs_params'
    | 'fsrs_last_optimized_at'
    | 'fsrs_last_optimized_reviews'
    | 'fsrs_optimize_dismissed_until'
  >,
  totalReviews: number,
  now: Date = new Date(),
): PresetOptimizeSuggestion {
  const nowMs = now.getTime()
  const safeTotal = Math.max(0, Math.floor(totalReviews))
  const hasOptimizedWeights =
    Array.isArray(preset.fsrs_params) &&
    preset.fsrs_params.length === FSRS6_DEFAULT_WEIGHTS.length &&
    preset.fsrs_params.every((w) => Number.isFinite(w))

  const dismissedMs = preset.fsrs_optimize_dismissed_until
    ? Date.parse(preset.fsrs_optimize_dismissed_until)
    : Number.NaN
  const isSnoozed = Number.isFinite(dismissedMs) && dismissedMs > nowMs

  const lastReviews = preset.fsrs_last_optimized_reviews
  const newReviewsSinceLast = Math.max(0, safeTotal - (lastReviews ?? 0))

  const lastOptMs = preset.fsrs_last_optimized_at
    ? Date.parse(preset.fsrs_last_optimized_at)
    : Number.NaN
  const daysSinceLastOptimized = Number.isFinite(lastOptMs)
    ? Math.max(0, Math.floor((nowMs - lastOptMs) / MS_PER_DAY))
    : null

  let meetsThreshold = false
  if (!hasOptimizedWeights) {
    meetsThreshold = safeTotal >= FSRS_OPTIMIZE_MIN_REVIEWS
  } else {
    const doublingMilestone = Math.max(
      (lastReviews ?? FSRS_OPTIMIZE_MIN_REVIEWS) * 2,
      (lastReviews ?? 0) + FSRS_OPTIMIZE_MIN_REVIEWS,
    )
    const hitDoubling = safeTotal >= doublingMilestone
    const hitStaleWindow =
      daysSinceLastOptimized !== null &&
      daysSinceLastOptimized >= FSRS_OPTIMIZE_STALE_DAYS &&
      newReviewsSinceLast >= FSRS_OPTIMIZE_MIN_REVIEWS
    meetsThreshold = hitDoubling || hitStaleWindow
  }

  return {
    presetId: preset.id,
    presetName: preset.name,
    totalReviews: safeTotal,
    hasOptimizedWeights,
    isSnoozed,
    eligible: !isSnoozed && meetsThreshold,
    newReviewsSinceLast,
    daysSinceLastOptimized,
  }
}
