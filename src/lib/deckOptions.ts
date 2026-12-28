import { State } from 'ts-fsrs'
import { FSRS6_DEFAULT_WEIGHTS } from 'ts-fsrs/models/fsrs-6'
import {
  getAncestorDeckNames,
  getSubtreeDeckIds,
  isDescendantDeck,
} from './deckTree.ts'
import { getStudyDayWindow } from './queueCounts.ts'
import { supabase } from './supabase'
import type {
  AutoAdvanceAnswerAction,
  AutoAdvanceConfig,
  AutoAdvanceQuestionAction,
  Deck,
  DeckDailyOverride,
  DeckPreset,
  DeckPresetValues,
  EasyDayKey,
  EasyDaysMap,
  EasyDayWeight,
  InsertionOrder,
  LeechAction,
  NewGatherOrder,
  NewSortOrder,
  QueueMixOrder,
  ReviewSortOrder,
} from '../types/kioku'

export const FSRS6_EXPECTED_WEIGHT_COUNT = FSRS6_DEFAULT_WEIGHTS.length

export const EASY_DAY_KEYS: ReadonlyArray<{ key: EasyDayKey; label: string }> = [
  { key: 'mon', label: 'Monday' },
  { key: 'tue', label: 'Tuesday' },
  { key: 'wed', label: 'Wednesday' },
  { key: 'thu', label: 'Thursday' },
  { key: 'fri', label: 'Friday' },
  { key: 'sat', label: 'Saturday' },
  { key: 'sun', label: 'Sunday' },
]

export const DEFAULT_EASY_DAYS: EasyDaysMap = {
  mon: 1,
  tue: 1,
  wed: 1,
  thu: 1,
  fri: 1,
  sat: 1,
  sun: 1,
}

export const DEFAULT_AUTO_ADVANCE: AutoAdvanceConfig = {
  questionSeconds: 0,
  answerSeconds: 0,
  waitForAudio: true,
  questionAction: 'show_answer',
  answerAction: 'bury_card',
}

export const DEFAULT_PRESET_VALUES: DeckPresetValues = {
  // Daily Limits
  new_cards_per_day: 20,
  max_reviews_per_day: 200,
  new_cards_ignore_review_limit: false,
  limits_start_from_top: false,

  // New Cards
  learning_steps: '1m 10m',
  insertion_order: 'sequential',

  // Lapses
  relearning_steps: '10m',
  leech_threshold: 8,
  leech_action: 'tag_only',

  // Display Order
  new_gather_order: 'deck',
  new_sort_order: 'card_type_then_order_gathered',
  new_review_order: 'mix',
  interday_learning_order: 'mix',
  review_sort_order: 'due_date_then_random',

  // FSRS
  desired_retention: 0.9,
  fsrs_params: null,
  fsrs_search_filter: '',
  reschedule_on_change: false,
  check_health_on_optimize: true,
  max_interval: 36500,

  // Burying
  bury_new_siblings: false,
  bury_review_siblings: false,
  bury_interday_learning_siblings: false,

  // Audio
  dont_play_audio_automatically: false,
  skip_question_on_replay: false,

  // Timers
  max_answer_seconds: 60,
  show_timer: false,
  stop_timer_on_answer: false,

  // Auto Advance (JSONB)
  auto_advance: { ...DEFAULT_AUTO_ADVANCE },

  // Easy Days (JSONB)
  easy_days: { ...DEFAULT_EASY_DAYS },
}

const DECK_PRESET_BASE_SELECT_COLS = [
  'id',
  'user_id',
  'name',
  'is_default',
  'new_cards_per_day',
  'max_reviews_per_day',
  'new_cards_ignore_review_limit',
  'limits_start_from_top',
  'learning_steps',
  'insertion_order',
  'relearning_steps',
  'leech_threshold',
  'leech_action',
  'new_gather_order',
  'new_sort_order',
  'new_review_order',
  'interday_learning_order',
  'review_sort_order',
  'desired_retention',
  'fsrs_params',
  'fsrs_search_filter',
  'reschedule_on_change',
  'check_health_on_optimize',
  'max_interval',
  'bury_new_siblings',
  'bury_review_siblings',
  'bury_interday_learning_siblings',
  'dont_play_audio_automatically',
  'skip_question_on_replay',
  'max_answer_seconds',
  'show_timer',
  'stop_timer_on_answer',
  'auto_advance',
  'easy_days',
  'created_at',
  'updated_at',
].join(', ')

const DECK_PRESET_TRACKING_SELECT_COLS = [
  DECK_PRESET_BASE_SELECT_COLS,
  'fsrs_last_optimized_at',
  'fsrs_last_optimized_reviews',
  'fsrs_optimize_dismissed_until',
].join(', ')

/**
 * Tracks whether the optional FSRS optimize-tracking migration columns exist on
 * `deck_presets`. Starts as `null` (unknown) and falls back cleanly to `false`
 * on missing-column PostgREST/Postgres errors so reads/writes never break before
 * the migration is applied.
 */
let optimizeTrackingColsSupported: boolean | null = null

const LOCAL_OPT_TRACKING_PREFIX = 'kioku-fsrs-opt-track:'

interface LocalOptimizeTrackingFallback {
  fsrs_last_optimized_at?: string | null
  fsrs_last_optimized_reviews?: number | null
  fsrs_optimize_dismissed_until?: string | null
}

function getPresetSelectCols(): string {
  return optimizeTrackingColsSupported === false
    ? DECK_PRESET_BASE_SELECT_COLS
    : DECK_PRESET_TRACKING_SELECT_COLS
}

function isMissingOptimizeColumnError(error: {
  code?: string
  message?: string
} | null): boolean {
  if (!error) return false
  const msg = error.message ?? ''
  if (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    /fsrs_last_optimized_at|fsrs_last_optimized_reviews|fsrs_optimize_dismissed_until/i.test(
      msg,
    )
  ) {
    return /does not exist|could not find|schema cache/i.test(msg) ||
      error.code === '42703' ||
      error.code === 'PGRST204'
  }
  return false
}

function readLocalOptimizeTracking(
  presetId: string,
): LocalOptimizeTrackingFallback | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(
      `${LOCAL_OPT_TRACKING_PREFIX}${presetId}`,
    )
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed as LocalOptimizeTrackingFallback
    }
  } catch {
    // Ignore storage access errors
  }
  return null
}

function writeLocalOptimizeTracking(
  presetId: string,
  patch: LocalOptimizeTrackingFallback,
): void {
  if (typeof window === 'undefined') return
  try {
    const existing = readLocalOptimizeTracking(presetId) ?? {}
    window.localStorage.setItem(
      `${LOCAL_OPT_TRACKING_PREFIX}${presetId}`,
      JSON.stringify({ ...existing, ...patch }),
    )
  } catch {
    // Ignore storage access errors
  }
}

const DECK_DAILY_OVERRIDE_SELECT_COLS =
  'id, user_id, deck_id, study_date, new_limit, review_limit, updated_at'

const defaultPresetBootstrapInFlight = new Map<string, Promise<DeckPreset>>()

const STEP_TOKEN_REGEX = /^(\d+(?:\.\d+)?)([smhd])$/i

const VALID_NEW_GATHER_ORDERS = new Set<NewGatherOrder>([
  'deck',
  'deck_then_random_notes',
  'ascending_position',
  'descending_position',
  'random_notes',
  'random_cards',
])

const VALID_NEW_SORT_ORDERS = new Set<NewSortOrder>([
  'card_type_then_order_gathered',
  'order_gathered',
  'card_type_then_random',
  'random_note_then_card_type',
  'random',
])

const VALID_QUEUE_MIX_ORDERS = new Set<QueueMixOrder>([
  'mix',
  'after_reviews',
  'before_reviews',
])

const VALID_REVIEW_SORT_ORDERS = new Set<ReviewSortOrder>([
  'due_date_then_random',
  'due_date_then_deck',
  'deck_then_due_date',
  'ascending_intervals',
  'descending_intervals',
  'relative_overdueness',
  'descending_retrievability',
  'ascending_retrievability',
])

const VALID_AA_QUESTION_ACTIONS = new Set<AutoAdvanceQuestionAction>([
  'show_answer',
  'show_reminder',
  'bury_card',
])

const VALID_AA_ANSWER_ACTIONS = new Set<AutoAdvanceAnswerAction>([
  'bury_card',
  'answer_again',
  'answer_hard',
  'answer_good',
  'answer_easy',
  'show_reminder',
])

/**
 * Validates Anki learning/relearning step syntax (e.g. `1m 10m 1d`, `30s 5m`, or empty string for FSRS-managed steps).
 */
export function validateStepsInput(raw: string):
  | { ok: true; normalized: string }
  | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return { ok: true, normalized: '' }
  }

  const tokens = trimmed.split(/\s+/)
  const normalizedTokens: string[] = []

  for (const token of tokens) {
    const match = STEP_TOKEN_REGEX.exec(token)
    if (!match) {
      return {
        ok: false,
        error: `Invalid step "${token}". Use values like "1m 10m 1d" (units: s, m, h, d).`,
      }
    }
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount <= 0) {
      return {
        ok: false,
        error: `Step "${token}" must be greater than 0.`,
      }
    }
    normalizedTokens.push(`${match[1]}${match[2].toLowerCase()}`)
  }

  return { ok: true, normalized: normalizedTokens.join(' ') }
}

/**
 * Parses and validates comma- or whitespace-separated FSRS-6 parameters (21 weights).
 * Empty input means use Anki FSRS-6 defaults (`null`).
 */
export function parseAndValidateFsrsParameters(raw: string):
  | { ok: true; weights: number[] | null }
  | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return { ok: true, weights: null }
  }

  const parts = trimmed.split(/[\s,]+/).filter(Boolean)
  const parsed: number[] = []

  for (const part of parts) {
    const num = Number(part)
    if (!Number.isFinite(num)) {
      return {
        ok: false,
        error: `Invalid FSRS parameter "${part}". Enter numeric weights separated by commas.`,
      }
    }
    parsed.push(num)
  }

  if (parsed.length !== FSRS6_EXPECTED_WEIGHT_COUNT) {
    return {
      ok: false,
      error: `Expected exactly ${FSRS6_EXPECTED_WEIGHT_COUNT} FSRS-6 weights (got ${parsed.length}). Leave empty to use defaults.`,
    }
  }

  return { ok: true, weights: parsed }
}

export function formatFsrsParameters(weights: readonly number[] | null): string {
  if (!weights || weights.length === 0) return ''
  return weights.join(', ')
}

/**
 * Returns the local study date (`YYYY-MM-DD`) using Kioku's 4:00 AM rollover boundary.
 */
export function getLocalStudyDateString(now: Date = new Date()): string {
  return getStudyDayWindow(now).studyDate
}

function clampEasyDayWeight(raw: unknown): EasyDayWeight {
  const num = Number(raw)
  if (num === 0) return 0
  if (num === 0.5) return 0.5
  return 1
}

function normalizeEasyDays(raw: unknown): EasyDaysMap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_EASY_DAYS }
  }
  const rec = raw as Record<string, unknown>
  return {
    mon: clampEasyDayWeight(rec.mon),
    tue: clampEasyDayWeight(rec.tue),
    wed: clampEasyDayWeight(rec.wed),
    thu: clampEasyDayWeight(rec.thu),
    fri: clampEasyDayWeight(rec.fri),
    sat: clampEasyDayWeight(rec.sat),
    sun: clampEasyDayWeight(rec.sun),
  }
}

function normalizeAutoAdvance(raw: unknown): AutoAdvanceConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_AUTO_ADVANCE }
  }
  const rec = raw as Record<string, unknown>
  const rawQAction =
    typeof rec.questionAction === 'string' ? rec.questionAction : ''
  const rawAAction =
    typeof rec.answerAction === 'string' ? rec.answerAction : ''

  return {
    questionSeconds: Math.max(
      0,
      readNum(rec.questionSeconds, DEFAULT_AUTO_ADVANCE.questionSeconds),
    ),
    answerSeconds: Math.max(
      0,
      readNum(rec.answerSeconds, DEFAULT_AUTO_ADVANCE.answerSeconds),
    ),
    waitForAudio: readBool(
      rec.waitForAudio,
      DEFAULT_AUTO_ADVANCE.waitForAudio,
    ),
    questionAction: VALID_AA_QUESTION_ACTIONS.has(
      rawQAction as AutoAdvanceQuestionAction,
    )
      ? (rawQAction as AutoAdvanceQuestionAction)
      : DEFAULT_AUTO_ADVANCE.questionAction,
    answerAction: VALID_AA_ANSWER_ACTIONS.has(
      rawAAction as AutoAdvanceAnswerAction,
    )
      ? (rawAAction as AutoAdvanceAnswerAction)
      : DEFAULT_AUTO_ADVANCE.answerAction,
  }
}

function normalizeFsrsParamsArray(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length !== FSRS6_EXPECTED_WEIGHT_COUNT) {
    // Safely ignore/reset legacy FSRS-7 (34-weight) or malformed arrays so presets fall back to FSRS-6 defaults
    return null
  }
  const nums = raw.map((item) => Number(item))
  if (nums.some((n) => !Number.isFinite(n))) return null
  return nums
}

function readNum(raw: unknown, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

function readBool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback
}

function readEnum<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  return typeof raw === 'string' && allowed.has(raw as T)
    ? (raw as T)
    : fallback
}

export function normalizeDeckPreset(row: Record<string, unknown>): DeckPreset {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    name: typeof row.name === 'string' ? row.name : 'Default',
    is_default: Boolean(row.is_default),

    new_cards_per_day: readNum(
      row.new_cards_per_day,
      DEFAULT_PRESET_VALUES.new_cards_per_day,
    ),
    max_reviews_per_day: readNum(
      row.max_reviews_per_day,
      DEFAULT_PRESET_VALUES.max_reviews_per_day,
    ),
    new_cards_ignore_review_limit: readBool(
      row.new_cards_ignore_review_limit,
      DEFAULT_PRESET_VALUES.new_cards_ignore_review_limit,
    ),
    limits_start_from_top: readBool(
      row.limits_start_from_top,
      DEFAULT_PRESET_VALUES.limits_start_from_top,
    ),

    learning_steps:
      typeof row.learning_steps === 'string'
        ? row.learning_steps
        : DEFAULT_PRESET_VALUES.learning_steps,
    insertion_order:
      row.insertion_order === 'random' ? 'random' : ('sequential' as InsertionOrder),

    relearning_steps:
      typeof row.relearning_steps === 'string'
        ? row.relearning_steps
        : DEFAULT_PRESET_VALUES.relearning_steps,
    leech_threshold: readNum(
      row.leech_threshold,
      DEFAULT_PRESET_VALUES.leech_threshold,
    ),
    leech_action:
      row.leech_action === 'suspend' ? 'suspend' : ('tag_only' as LeechAction),

    new_gather_order: readEnum<NewGatherOrder>(
      row.new_gather_order,
      VALID_NEW_GATHER_ORDERS,
      DEFAULT_PRESET_VALUES.new_gather_order,
    ),
    new_sort_order: readEnum<NewSortOrder>(
      row.new_sort_order,
      VALID_NEW_SORT_ORDERS,
      DEFAULT_PRESET_VALUES.new_sort_order,
    ),
    new_review_order: readEnum<QueueMixOrder>(
      row.new_review_order,
      VALID_QUEUE_MIX_ORDERS,
      DEFAULT_PRESET_VALUES.new_review_order,
    ),
    interday_learning_order: readEnum<QueueMixOrder>(
      row.interday_learning_order,
      VALID_QUEUE_MIX_ORDERS,
      DEFAULT_PRESET_VALUES.interday_learning_order,
    ),
    review_sort_order: readEnum<ReviewSortOrder>(
      row.review_sort_order,
      VALID_REVIEW_SORT_ORDERS,
      DEFAULT_PRESET_VALUES.review_sort_order,
    ),

    desired_retention: readNum(
      row.desired_retention,
      DEFAULT_PRESET_VALUES.desired_retention,
    ),
    fsrs_params: normalizeFsrsParamsArray(row.fsrs_params),
    fsrs_search_filter:
      typeof row.fsrs_search_filter === 'string' ? row.fsrs_search_filter : '',
    reschedule_on_change: readBool(
      row.reschedule_on_change,
      DEFAULT_PRESET_VALUES.reschedule_on_change,
    ),
    check_health_on_optimize: readBool(
      row.check_health_on_optimize,
      DEFAULT_PRESET_VALUES.check_health_on_optimize,
    ),
    max_interval: readNum(
      row.max_interval,
      DEFAULT_PRESET_VALUES.max_interval,
    ),

    bury_new_siblings: readBool(
      row.bury_new_siblings,
      DEFAULT_PRESET_VALUES.bury_new_siblings,
    ),
    bury_review_siblings: readBool(
      row.bury_review_siblings,
      DEFAULT_PRESET_VALUES.bury_review_siblings,
    ),
    bury_interday_learning_siblings: readBool(
      row.bury_interday_learning_siblings,
      DEFAULT_PRESET_VALUES.bury_interday_learning_siblings,
    ),

    dont_play_audio_automatically: readBool(
      row.dont_play_audio_automatically,
      DEFAULT_PRESET_VALUES.dont_play_audio_automatically,
    ),
    skip_question_on_replay: readBool(
      row.skip_question_on_replay,
      DEFAULT_PRESET_VALUES.skip_question_on_replay,
    ),

    max_answer_seconds: readNum(
      row.max_answer_seconds,
      DEFAULT_PRESET_VALUES.max_answer_seconds,
    ),
    show_timer: readBool(
      row.show_timer,
      DEFAULT_PRESET_VALUES.show_timer,
    ),
    stop_timer_on_answer: readBool(
      row.stop_timer_on_answer,
      DEFAULT_PRESET_VALUES.stop_timer_on_answer,
    ),

    auto_advance: normalizeAutoAdvance(row.auto_advance),
    easy_days: normalizeEasyDays(row.easy_days),

    ...(() => {
      const id = String(row.id)
      const hasDbTracking =
        'fsrs_last_optimized_at' in row ||
        'fsrs_last_optimized_reviews' in row ||
        'fsrs_optimize_dismissed_until' in row
      const localFallback = hasDbTracking ? null : readLocalOptimizeTracking(id)

      const rawLastAt = hasDbTracking
        ? row.fsrs_last_optimized_at
        : localFallback?.fsrs_last_optimized_at
      const rawLastReviews = hasDbTracking
        ? row.fsrs_last_optimized_reviews
        : localFallback?.fsrs_last_optimized_reviews
      const rawDismissed = hasDbTracking
        ? row.fsrs_optimize_dismissed_until
        : localFallback?.fsrs_optimize_dismissed_until

      const parsedReviews =
        typeof rawLastReviews === 'number' &&
        Number.isFinite(rawLastReviews) &&
        rawLastReviews >= 0
          ? Math.round(rawLastReviews)
          : null

      return {
        fsrs_last_optimized_at:
          typeof rawLastAt === 'string' && rawLastAt.trim().length > 0
            ? rawLastAt
            : null,
        fsrs_last_optimized_reviews: parsedReviews,
        fsrs_optimize_dismissed_until:
          typeof rawDismissed === 'string' && rawDismissed.trim().length > 0
            ? rawDismissed
            : null,
      }
    })(),

    created_at: typeof row.created_at === 'string' ? row.created_at : '',
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
  }
}

export function extractPresetValues(preset: DeckPreset): DeckPresetValues {
  return {
    new_cards_per_day: preset.new_cards_per_day,
    max_reviews_per_day: preset.max_reviews_per_day,
    new_cards_ignore_review_limit: preset.new_cards_ignore_review_limit,
    limits_start_from_top: preset.limits_start_from_top,
    learning_steps: preset.learning_steps,
    insertion_order: preset.insertion_order,
    relearning_steps: preset.relearning_steps,
    leech_threshold: preset.leech_threshold,
    leech_action: preset.leech_action,
    new_gather_order: preset.new_gather_order,
    new_sort_order: preset.new_sort_order,
    new_review_order: preset.new_review_order,
    interday_learning_order: preset.interday_learning_order,
    review_sort_order: preset.review_sort_order,
    desired_retention: preset.desired_retention,
    fsrs_params: preset.fsrs_params ? [...preset.fsrs_params] : null,
    fsrs_search_filter: preset.fsrs_search_filter,
    reschedule_on_change: preset.reschedule_on_change,
    check_health_on_optimize: preset.check_health_on_optimize,
    max_interval: preset.max_interval,
    bury_new_siblings: preset.bury_new_siblings,
    bury_review_siblings: preset.bury_review_siblings,
    bury_interday_learning_siblings: preset.bury_interday_learning_siblings,
    dont_play_audio_automatically: preset.dont_play_audio_automatically,
    skip_question_on_replay: preset.skip_question_on_replay,
    max_answer_seconds: preset.max_answer_seconds,
    show_timer: preset.show_timer,
    stop_timer_on_answer: preset.stop_timer_on_answer,
    auto_advance: { ...preset.auto_advance },
    easy_days: { ...preset.easy_days },
  }
}

/**
 * Ensures the signed-in user has a `Default` preset (`is_default = true`).
 * Safe against concurrent React StrictMode invocations.
 */
export function ensureDefaultDeckPreset(userId: string): Promise<DeckPreset> {
  const existing = defaultPresetBootstrapInFlight.get(userId)
  if (existing) return existing

  const run = (async () => {
    let selectCols = getPresetSelectCols()
    let { data: found, error: selectErr } = await supabase
      .from('deck_presets')
      .select(selectCols)
      .eq('user_id', userId)
      .eq('is_default', true)
      .maybeSingle()

    if (selectErr && isMissingOptimizeColumnError(selectErr)) {
      optimizeTrackingColsSupported = false
      selectCols = DECK_PRESET_BASE_SELECT_COLS
      const retry = await supabase
        .from('deck_presets')
        .select(selectCols)
        .eq('user_id', userId)
        .eq('is_default', true)
        .maybeSingle()
      found = retry.data
      selectErr = retry.error
    } else if (!selectErr && selectCols === DECK_PRESET_TRACKING_SELECT_COLS) {
      optimizeTrackingColsSupported = true
    }

    if (selectErr) {
      throw new Error(selectErr.message)
    }
    if (found) {
      return normalizeDeckPreset(found as unknown as Record<string, unknown>)
    }

    const { data: inserted, error: insertErr } = await supabase
      .from('deck_presets')
      .insert({
        user_id: userId,
        name: 'Default',
        is_default: true,
        ...DEFAULT_PRESET_VALUES,
        auto_advance: { ...DEFAULT_AUTO_ADVANCE },
        easy_days: { ...DEFAULT_EASY_DAYS },
      })
      .select(selectCols)
      .single()

    if (insertErr) {
      const { data: retryFound } = await supabase
        .from('deck_presets')
        .select(selectCols)
        .eq('user_id', userId)
        .eq('is_default', true)
        .maybeSingle()

      if (retryFound) {
        return normalizeDeckPreset(retryFound as unknown as Record<string, unknown>)
      }
      throw new Error(insertErr.message)
    }

    return normalizeDeckPreset(inserted as unknown as Record<string, unknown>)
  })().finally(() => {
    defaultPresetBootstrapInFlight.delete(userId)
  })

  defaultPresetBootstrapInFlight.set(userId, run)
  return run
}

export async function fetchDeckPresets(userId: string): Promise<DeckPreset[]> {
  await ensureDefaultDeckPreset(userId)

  let selectCols = getPresetSelectCols()
  let { data, error } = await supabase
    .from('deck_presets')
    .select(selectCols)
    .eq('user_id', userId)
    .order('is_default', { ascending: false })
    .order('name', { ascending: true })

  if (error && isMissingOptimizeColumnError(error)) {
    optimizeTrackingColsSupported = false
    selectCols = DECK_PRESET_BASE_SELECT_COLS
    const retry = await supabase
      .from('deck_presets')
      .select(selectCols)
      .eq('user_id', userId)
      .order('is_default', { ascending: false })
      .order('name', { ascending: true })
    data = retry.data
    error = retry.error
  } else if (!error && selectCols === DECK_PRESET_TRACKING_SELECT_COLS) {
    optimizeTrackingColsSupported = true
  }

  if (error) {
    throw new Error(error.message)
  }

  return (data ?? []).map((row) =>
    normalizeDeckPreset(row as unknown as Record<string, unknown>),
  )
}

export async function createDeckPreset(
  userId: string,
  name: string,
  values: DeckPresetValues = DEFAULT_PRESET_VALUES,
): Promise<DeckPreset> {
  const trimmed = name.trim()
  if (!trimmed) {
    throw new Error('Preset name cannot be empty.')
  }

  const selectCols = getPresetSelectCols()
  const { data, error } = await supabase
    .from('deck_presets')
    .insert({
      user_id: userId,
      name: trimmed,
      is_default: false,
      ...values,
      auto_advance: { ...values.auto_advance },
      easy_days: { ...values.easy_days },
    })
    .select(selectCols)
    .single()

  if (error || !data) {
    throw new Error(error?.message ?? 'Failed to create preset.')
  }

  return normalizeDeckPreset(data as unknown as Record<string, unknown>)
}

export async function cloneDeckPreset(
  userId: string,
  source: DeckPreset,
  newName: string,
): Promise<DeckPreset> {
  return createDeckPreset(userId, newName, extractPresetValues(source))
}

export async function renameDeckPreset(
  userId: string,
  presetId: string,
  newName: string,
): Promise<DeckPreset> {
  const trimmed = newName.trim()
  if (!trimmed) {
    throw new Error('Preset name cannot be empty.')
  }

  const selectCols = getPresetSelectCols()
  const { data, error } = await supabase
    .from('deck_presets')
    .update({
      name: trimmed,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', presetId)
    .select(selectCols)
    .single()

  if (error || !data) {
    throw new Error(error?.message ?? 'Failed to rename preset.')
  }

  return normalizeDeckPreset(data as unknown as Record<string, unknown>)
}

export interface DeckPresetOptimizeTrackingPatch {
  fsrs_last_optimized_at?: string | null
  fsrs_last_optimized_reviews?: number | null
  fsrs_optimize_dismissed_until?: string | null
}

export async function updateDeckPreset(
  userId: string,
  presetId: string,
  values: DeckPresetValues,
  trackingPatch?: DeckPresetOptimizeTrackingPatch,
): Promise<DeckPreset> {
  const basePayload = {
    ...values,
    auto_advance: { ...values.auto_advance },
    easy_days: { ...values.easy_days },
    updated_at: new Date().toISOString(),
  }

  const canWriteTracking =
    Boolean(trackingPatch) && optimizeTrackingColsSupported !== false

  const payloadWithTracking = canWriteTracking
    ? { ...basePayload, ...trackingPatch }
    : basePayload

  let selectCols = getPresetSelectCols()
  let { data, error } = await supabase
    .from('deck_presets')
    .update(payloadWithTracking)
    .eq('user_id', userId)
    .eq('id', presetId)
    .select(selectCols)
    .single()

  if (error && isMissingOptimizeColumnError(error)) {
    optimizeTrackingColsSupported = false
    selectCols = DECK_PRESET_BASE_SELECT_COLS
    const retry = await supabase
      .from('deck_presets')
      .update(basePayload)
      .eq('user_id', userId)
      .eq('id', presetId)
      .select(selectCols)
      .single()
    data = retry.data
    error = retry.error
  } else if (!error && selectCols === DECK_PRESET_TRACKING_SELECT_COLS) {
    optimizeTrackingColsSupported = true
  }

  if (trackingPatch && optimizeTrackingColsSupported === false) {
    writeLocalOptimizeTracking(presetId, trackingPatch)
  }

  if (error || !data) {
    throw new Error(error?.message ?? 'Failed to update preset.')
  }

  return normalizeDeckPreset(data as unknown as Record<string, unknown>)
}

/**
 * Snoozes FSRS optimization reminders for a preset for `days` (default 30 days).
 * Degrades cleanly to localStorage if the tracking columns aren't migrated yet.
 */
export async function snoozePresetOptimizationReminder(
  userId: string,
  presetId: string,
  days = 30,
): Promise<string> {
  const dismissedUntilIso = new Date(
    Date.now() + Math.max(1, days) * 86_400_000,
  ).toISOString()

  if (optimizeTrackingColsSupported === false) {
    writeLocalOptimizeTracking(presetId, {
      fsrs_optimize_dismissed_until: dismissedUntilIso,
    })
    return dismissedUntilIso
  }

  const { error } = await supabase
    .from('deck_presets')
    .update({
      fsrs_optimize_dismissed_until: dismissedUntilIso,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', presetId)

  if (error) {
    if (isMissingOptimizeColumnError(error)) {
      optimizeTrackingColsSupported = false
      writeLocalOptimizeTracking(presetId, {
        fsrs_optimize_dismissed_until: dismissedUntilIso,
      })
      return dismissedUntilIso
    }
    throw new Error(error.message)
  }

  optimizeTrackingColsSupported = true
  return dismissedUntilIso
}

/**
 * Deletes a non-default preset and reassigns all decks using it to `Default`.
 */
export async function deleteDeckPreset(
  userId: string,
  presetId: string,
): Promise<{ defaultPresetId: string; reassignedDecks: number }> {
  const { data: target, error: targetErr } = await supabase
    .from('deck_presets')
    .select('id, is_default')
    .eq('user_id', userId)
    .eq('id', presetId)
    .maybeSingle()

  if (targetErr) {
    throw new Error(targetErr.message)
  }
  if (!target) {
    throw new Error('Preset not found.')
  }
  if (target.is_default) {
    throw new Error('The Default preset cannot be deleted.')
  }

  const defaultPreset = await ensureDefaultDeckPreset(userId)

  const { data: reassignedRows, error: reassignErr } = await supabase
    .from('decks')
    .update({ preset_id: defaultPreset.id })
    .eq('user_id', userId)
    .eq('preset_id', presetId)
    .select('id')

  if (reassignErr) {
    throw new Error(reassignErr.message)
  }

  const { error: deleteErr } = await supabase
    .from('deck_presets')
    .delete()
    .eq('user_id', userId)
    .eq('id', presetId)

  if (deleteErr) {
    throw new Error(deleteErr.message)
  }

  return {
    defaultPresetId: defaultPreset.id,
    reassignedDecks: (reassignedRows ?? []).length,
  }
}

/**
 * Applies `presetId` to `targetDeck` and all descendant subdecks matching `deckName::%`.
 */
export async function applyPresetToSubdecks(
  userId: string,
  targetDeck: Pick<Deck, 'id' | 'name'>,
  presetId: string,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<{ updatedDecks: number }> {
  const subtreeIds = getSubtreeDeckIds(targetDeck, allDecks)
  if (subtreeIds.length === 0) {
    return { updatedDecks: 0 }
  }

  const { data, error } = await supabase
    .from('decks')
    .update({ preset_id: presetId })
    .eq('user_id', userId)
    .in('id', subtreeIds)
    .select('id')

  if (error) {
    throw new Error(error.message)
  }

  return {
    updatedDecks: (data ?? []).length,
  }
}

export async function fetchDeckDailyOverride(
  userId: string,
  deckId: string,
  studyDate: string = getLocalStudyDateString(),
): Promise<DeckDailyOverride | null> {
  const { data, error } = await supabase
    .from('deck_daily_overrides')
    .select(DECK_DAILY_OVERRIDE_SELECT_COLS)
    .eq('user_id', userId)
    .eq('deck_id', deckId)
    .eq('study_date', studyDate)
    .maybeSingle()

  if (error) {
    throw new Error(error.message)
  }

  if (!data) return null

  return {
    id: String(data.id),
    user_id: String(data.user_id),
    deck_id: String(data.deck_id),
    study_date: String(data.study_date),
    new_limit: typeof data.new_limit === 'number' ? data.new_limit : null,
    review_limit: typeof data.review_limit === 'number' ? data.review_limit : null,
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : '',
  }
}

export interface SaveDeckOptionsInput {
  userId: string
  deck: Pick<Deck, 'id' | 'name'>
  allDecks: readonly Pick<Deck, 'id' | 'name'>[]
  presetId: string
  presetValues: DeckPresetValues
  deckOverrides: {
    new_limit_override: number | null
    review_limit_override: number | null
    desired_retention_override: number | null
  }
  todayOverrides: {
    studyDate: string
    new_limit: number | null
    review_limit: number | null
  }
  applyToAllSubdecks?: boolean
  optimizeTrackingPatch?: DeckPresetOptimizeTrackingPatch
}

/**
 * Persists preset edits, per-deck (`This deck`) overrides + preset assignment,
 * and `Today only` daily overrides (and optionally applies the preset to all subdecks).
 */
export async function saveDeckOptions(
  input: SaveDeckOptionsInput,
): Promise<{ updatedPreset: DeckPreset; subdecksUpdated: number }> {
  const updatedPreset = await updateDeckPreset(
    input.userId,
    input.presetId,
    input.presetValues,
    input.optimizeTrackingPatch,
  )

  const { error: deckErr } = await supabase
    .from('decks')
    .update({
      preset_id: input.presetId,
      new_limit_override: input.deckOverrides.new_limit_override,
      review_limit_override: input.deckOverrides.review_limit_override,
      desired_retention_override: input.deckOverrides.desired_retention_override,
    })
    .eq('user_id', input.userId)
    .eq('id', input.deck.id)

  if (deckErr) {
    throw new Error(deckErr.message)
  }

  const hasTodayOverride =
    input.todayOverrides.new_limit !== null ||
    input.todayOverrides.review_limit !== null

  if (hasTodayOverride) {
    const { error: dailyErr } = await supabase
      .from('deck_daily_overrides')
      .upsert(
        {
          user_id: input.userId,
          deck_id: input.deck.id,
          study_date: input.todayOverrides.studyDate,
          new_limit: input.todayOverrides.new_limit,
          review_limit: input.todayOverrides.review_limit,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'deck_id,study_date' },
      )
    if (dailyErr) {
      throw new Error(dailyErr.message)
    }
  } else {
    const { error: delErr } = await supabase
      .from('deck_daily_overrides')
      .delete()
      .eq('user_id', input.userId)
      .eq('deck_id', input.deck.id)
      .eq('study_date', input.todayOverrides.studyDate)
    if (delErr) {
      throw new Error(delErr.message)
    }
  }

  let subdecksUpdated = 0
  if (input.applyToAllSubdecks) {
    const res = await applyPresetToSubdecks(
      input.userId,
      input.deck,
      input.presetId,
      input.allDecks,
    )
    subdecksUpdated = res.updatedDecks
  }

  return { updatedPreset, subdecksUpdated }
}

export interface DeckOptionDeckStateSnapshot {
  id: string
  preset_id: string | null
  new_limit_override: number | null
  review_limit_override: number | null
  desired_retention_override: number | null
}

export interface DeckOptionsUndoSnapshot {
  editedPresetId: string
  previousPresetValues: DeckPresetValues
  previousOptimizeTracking: DeckPresetOptimizeTrackingPatch
  deckId: string
  previousDeckStates: DeckOptionDeckStateSnapshot[]
  previousTodayOverride: {
    studyDate: string
    new_limit: number | null
    review_limit: number | null
  }
}

/**
 * Restores a Deck Options save snapshot: reverts the edited preset row
 * (including FSRS params & optimize tracking), restores affected deck rows
 * (`preset_id` and per-deck overrides), and restores the `Today only` daily override.
 */
export async function restoreDeckOptionsSnapshot(
  userId: string,
  snapshot: DeckOptionsUndoSnapshot,
): Promise<void> {
  await updateDeckPreset(
    userId,
    snapshot.editedPresetId,
    snapshot.previousPresetValues,
    snapshot.previousOptimizeTracking,
  )

  for (const deckState of snapshot.previousDeckStates) {
    const { error: deckErr } = await supabase
      .from('decks')
      .update({
        preset_id: deckState.preset_id,
        new_limit_override: deckState.new_limit_override,
        review_limit_override: deckState.review_limit_override,
        desired_retention_override: deckState.desired_retention_override,
      })
      .eq('user_id', userId)
      .eq('id', deckState.id)

    if (deckErr) {
      throw new Error(deckErr.message)
    }
  }

  const hasTodayOverride =
    snapshot.previousTodayOverride.new_limit !== null ||
    snapshot.previousTodayOverride.review_limit !== null

  if (hasTodayOverride) {
    const { error: dailyErr } = await supabase
      .from('deck_daily_overrides')
      .upsert(
        {
          user_id: userId,
          deck_id: snapshot.deckId,
          study_date: snapshot.previousTodayOverride.studyDate,
          new_limit: snapshot.previousTodayOverride.new_limit,
          review_limit: snapshot.previousTodayOverride.review_limit,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'deck_id,study_date' },
      )
    if (dailyErr) {
      throw new Error(dailyErr.message)
    }
  } else {
    const { error: delErr } = await supabase
      .from('deck_daily_overrides')
      .delete()
      .eq('user_id', userId)
      .eq('deck_id', snapshot.deckId)
      .eq('study_date', snapshot.previousTodayOverride.studyDate)
    if (delErr) {
      throw new Error(delErr.message)
    }
  }
}

// ============================================================================
// Effective Options Resolver & Daily Limit Engine
// ============================================================================

export interface ResolvedDeckOptions extends DeckPresetValues {
  deckId: string
  deckName: string
  presetId: string
  presetName: string
  studyDate: string
  /** Effective daily new card limit (Today only > This deck > Preset). */
  newLimit: number
  /** Effective daily review limit (Today only > This deck > Preset). */
  reviewLimit: number
  /** Effective desired retention (This deck > Preset). */
  desiredRetention: number
}

export interface StudiedCountsToday {
  newStudied: number
  reviewStudied: number
}

export interface DeckDailyAllowance {
  remainingNew: number
  remainingReviews: number
  ownSubtreeRemainingNew: number
  ownSubtreeRemainingReviews: number
}

/**
 * Resolves the effective options for a single deck on `studyDate`:
 * - Limits priority: `deck_daily_overrides` (Today only) > `decks.*_override` (This deck) > `deck_presets` (Preset).
 * - Retention priority: `decks.desired_retention_override` (This deck) > `deck_presets.desired_retention` (Preset).
 */
export function resolveEffectiveDeckOptions(
  deck: Pick<
    Deck,
    | 'id'
    | 'name'
    | 'preset_id'
    | 'new_limit_override'
    | 'review_limit_override'
    | 'desired_retention_override'
  >,
  presetsById: ReadonlyMap<string, DeckPreset>,
  defaultPreset: DeckPreset | null,
  dailyOverridesByDeckId: ReadonlyMap<
    string,
    Pick<DeckDailyOverride, 'new_limit' | 'review_limit'>
  >,
  studyDate: string = getLocalStudyDateString(),
): ResolvedDeckOptions {
  const preset =
    (deck.preset_id ? presetsById.get(deck.preset_id) : undefined) ??
    defaultPreset

  const baseValues: DeckPresetValues = preset
    ? extractPresetValues(preset)
    : {
        ...DEFAULT_PRESET_VALUES,
        auto_advance: { ...DEFAULT_AUTO_ADVANCE },
        easy_days: { ...DEFAULT_EASY_DAYS },
      }

  const daily = dailyOverridesByDeckId.get(deck.id)

  const newLimit =
    daily?.new_limit ??
    deck.new_limit_override ??
    baseValues.new_cards_per_day

  const reviewLimit =
    daily?.review_limit ??
    deck.review_limit_override ??
    baseValues.max_reviews_per_day

  const desiredRetention =
    deck.desired_retention_override ?? baseValues.desired_retention

  return {
    ...baseValues,
    deckId: deck.id,
    deckName: deck.name,
    presetId: preset?.id ?? '',
    presetName: preset?.name ?? 'Default',
    studyDate,
    newLimit: Math.max(0, newLimit),
    reviewLimit: Math.max(0, reviewLimit),
    desiredRetention: Math.min(0.99, Math.max(0.7, desiredRetention)),
  }
}

/**
 * Fetches all `deck_daily_overrides` rows for `studyDate` owned by `userId`.
 */
export async function fetchAllDeckDailyOverridesForDate(
  userId: string,
  studyDate: string = getLocalStudyDateString(),
): Promise<Map<string, DeckDailyOverride>> {
  const { data, error } = await supabase
    .from('deck_daily_overrides')
    .select(DECK_DAILY_OVERRIDE_SELECT_COLS)
    .eq('user_id', userId)
    .eq('study_date', studyDate)

  if (error) {
    throw new Error(error.message)
  }

  const map = new Map<string, DeckDailyOverride>()
  for (const row of data ?? []) {
    const deckId = String(row.deck_id)
    map.set(deckId, {
      id: String(row.id),
      user_id: String(row.user_id),
      deck_id: deckId,
      study_date: String(row.study_date),
      new_limit: typeof row.new_limit === 'number' ? row.new_limit : null,
      review_limit:
        typeof row.review_limit === 'number' ? row.review_limit : null,
      updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
    })
  }
  return map
}

/**
 * Queries `revlog` for the current local study day (4:00 AM rollover) and splits
 * studied counts into `newStudied` vs `reviewStudied` per `deck_id`.
 *
 * Looks up `cards.deck_id` in batched queries rather than relying on a PostgREST
 * foreign-key join (since `revlog` may intentionally outlive deleted cards).
 */
export async function fetchStudiedCountsTodayByDeck(
  userId: string,
  now: Date = new Date(),
): Promise<Map<string, StudiedCountsToday>> {
  const { start, end } = getStudyDayWindow(now)
  const startIso = start.toISOString()
  const endIso = end.toISOString()
  const pageSize = 1000
  const cardLookupChunkSize = 150

  const todayLogs: Array<{ cardId: string; fsrsLog: Record<string, unknown> | null }> = []
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('revlog')
      .select('id, card_id, fsrs_log')
      .eq('user_id', userId)
      .gte('reviewed_at', startIso)
      .lt('reviewed_at', endIso)
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const rawRow of batch) {
      const row = rawRow as Record<string, unknown>
      if (typeof row.card_id !== 'string' || !row.card_id) continue
      const fsrsLog =
        typeof row.fsrs_log === 'object' &&
        row.fsrs_log !== null &&
        !Array.isArray(row.fsrs_log)
          ? (row.fsrs_log as Record<string, unknown>)
          : null
      todayLogs.push({ cardId: row.card_id, fsrsLog })
    }

    if (batch.length < pageSize) break
    offset += pageSize
  }

  const counts = new Map<string, StudiedCountsToday>()
  if (todayLogs.length === 0) {
    return counts
  }

  const uniqueCardIds = Array.from(new Set(todayLogs.map((l) => l.cardId)))
  const deckIdByCardId = new Map<string, string>()

  for (let i = 0; i < uniqueCardIds.length; i += cardLookupChunkSize) {
    const chunk = uniqueCardIds.slice(i, i + cardLookupChunkSize)
    const { data: cardRows, error: cardsErr } = await supabase
      .from('cards')
      .select('id, deck_id')
      .eq('user_id', userId)
      .in('id', chunk)

    if (cardsErr) {
      throw new Error(cardsErr.message)
    }

    for (const row of cardRows ?? []) {
      if (typeof row.id === 'string' && typeof row.deck_id === 'string') {
        deckIdByCardId.set(row.id, row.deck_id)
      }
    }
  }

  for (const log of todayLogs) {
    const deckId = deckIdByCardId.get(log.cardId)
    if (!deckId) continue

    const stateVal = log.fsrsLog?.state
    const scheduleStatus = log.fsrsLog?.scheduleStatus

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

/**
 * Computes effective remaining New and Review allowances for every deck,
 * respecting subtree studied counts, `new_cards_ignore_review_limit`,
 * and `limits_start_from_top`.
 */
export function computeDeckRemainingAllowances(
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
  optionsByDeckId: ReadonlyMap<string, ResolvedDeckOptions>,
  studiedTodayByDeckId: ReadonlyMap<string, StudiedCountsToday>,
): Map<string, DeckDailyAllowance> {
  const deckByLowerName = new Map<string, Pick<Deck, 'id' | 'name'>>()
  for (const d of allDecks) {
    deckByLowerName.set(d.name.toLowerCase(), d)
  }

  const subtreeStudiedByDeckId = new Map<string, StudiedCountsToday>()
  for (const d of allDecks) {
    const own = studiedTodayByDeckId.get(d.id) ?? {
      newStudied: 0,
      reviewStudied: 0,
    }
    let newSum = own.newStudied
    let revSum = own.reviewStudied
    for (const other of allDecks) {
      if (other.id !== d.id && isDescendantDeck(other.name, d.name)) {
        const sub = studiedTodayByDeckId.get(other.id)
        if (sub) {
          newSum += sub.newStudied
          revSum += sub.reviewStudied
        }
      }
    }
    subtreeStudiedByDeckId.set(d.id, {
      newStudied: newSum,
      reviewStudied: revSum,
    })
  }

  const baseRemaining = new Map<string, { newRem: number; revRem: number }>()
  for (const d of allDecks) {
    const opts = optionsByDeckId.get(d.id)
    const studied = subtreeStudiedByDeckId.get(d.id) ?? {
      newStudied: 0,
      reviewStudied: 0,
    }
    const newLimit = opts?.newLimit ?? DEFAULT_PRESET_VALUES.new_cards_per_day
    const reviewLimit =
      opts?.reviewLimit ?? DEFAULT_PRESET_VALUES.max_reviews_per_day
    const ignoreRevLimit =
      opts?.new_cards_ignore_review_limit ??
      DEFAULT_PRESET_VALUES.new_cards_ignore_review_limit

    const revRem = Math.max(0, reviewLimit - studied.reviewStudied)
    const rawNewRem = Math.max(0, newLimit - studied.newStudied)
    const newRem = ignoreRevLimit ? rawNewRem : Math.min(rawNewRem, revRem)

    baseRemaining.set(d.id, { newRem, revRem })
  }

  const result = new Map<string, DeckDailyAllowance>()
  for (const d of allDecks) {
    const base = baseRemaining.get(d.id) ?? { newRem: 0, revRem: 0 }
    const opts = optionsByDeckId.get(d.id)
    let effNew = base.newRem
    let effRev = base.revRem

    const ancestors = getAncestorDeckNames(d.name)
    const deckUsesTopLimits = Boolean(opts?.limits_start_from_top)
    for (const ancName of ancestors) {
      const ancDeck = deckByLowerName.get(ancName.toLowerCase())
      if (!ancDeck) continue
      const ancOpts = optionsByDeckId.get(ancDeck.id)
      if (deckUsesTopLimits || ancOpts?.limits_start_from_top) {
        const ancBase = baseRemaining.get(ancDeck.id)
        if (ancBase) {
          effNew = Math.min(effNew, ancBase.newRem)
          effRev = Math.min(effRev, ancBase.revRem)
        }
      }
    }

    result.set(d.id, {
      remainingNew: effNew,
      remainingReviews: effRev,
      ownSubtreeRemainingNew: base.newRem,
      ownSubtreeRemainingReviews: base.revRem,
    })
  }

  return result
}

/**
 * Fetches presets, today's overrides, and today's studied counts in parallel and
 * returns a complete resolved context for all user decks.
 */
export async function fetchResolvedDeckContext(
  userId: string,
  allDecks: readonly Deck[],
  now: Date = new Date(),
): Promise<{
  studyDate: string
  presets: DeckPreset[]
  optionsByDeckId: Map<string, ResolvedDeckOptions>
  studiedTodayByDeckId: Map<string, StudiedCountsToday>
  allowancesByDeckId: Map<string, DeckDailyAllowance>
}> {
  const { studyDate } = getStudyDayWindow(now)
  const [presets, dailyOverridesByDeckId, studiedTodayByDeckId] =
    await Promise.all([
      fetchDeckPresets(userId),
      fetchAllDeckDailyOverridesForDate(userId, studyDate).catch(
        () => new Map<string, DeckDailyOverride>(),
      ),
      fetchStudiedCountsTodayByDeck(userId, now).catch(
        () => new Map<string, StudiedCountsToday>(),
      ),
    ])

  const presetsById = new Map(presets.map((p) => [p.id, p]))
  const defaultPreset = presets.find((p) => p.is_default) ?? presets[0] ?? null
  const optionsByDeckId = new Map<string, ResolvedDeckOptions>()

  for (const deck of allDecks) {
    optionsByDeckId.set(
      deck.id,
      resolveEffectiveDeckOptions(
        deck,
        presetsById,
        defaultPreset,
        dailyOverridesByDeckId,
        studyDate,
      ),
    )
  }

  const allowancesByDeckId = computeDeckRemainingAllowances(
    allDecks,
    optionsByDeckId,
    studiedTodayByDeckId,
  )

  return {
    studyDate,
    presets,
    optionsByDeckId,
    studiedTodayByDeckId,
    allowancesByDeckId,
  }
}
