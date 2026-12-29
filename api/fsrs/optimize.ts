import {
  computeParameters,
  convertCsvToFsrsItemsWithCardIds,
  evaluateWithTimeSeriesSplits,
  FSRSBinding,
  type ComputeParametersOptions,
} from '@open-spaced-repetition/binding'
import { createClient } from '@supabase/supabase-js'
import { FSRS6_DEFAULT_WEIGHTS } from 'ts-fsrs/models/fsrs-6'

export const maxDuration = 60

const FSRS6_WEIGHT_COUNT = FSRS6_DEFAULT_WEIGHTS.length
const MIN_TRAINING_ITEMS = 100
const PAGE_SIZE = 1000
const CARD_IN_BATCH_THRESHOLD = 150

interface OptimizeRequestPayload {
  presetId?: unknown
  searchFilter?: unknown
  checkHealth?: unknown
  timezone?: unknown
  timezoneOffsetMinutes?: unknown
  nextDayStartsAt?: unknown
  numRelearningSteps?: unknown
}

export interface OptimizeEvalMetrics {
  logLoss: number
  rmse: number
}

export interface OptimizeHealthResult {
  /** Out-of-sample cross-validation from `evaluateWithTimeSeriesSplits`. */
  timeSeriesCv: OptimizeEvalMetrics
  /** Direct apples-to-apples evaluation of both weight vectors via `FSRSBinding.evaluate`. */
  comparison: {
    defaultMetrics: OptimizeEvalMetrics
    optimizedMetrics: OptimizeEvalMetrics
  }
}

export type OptimizeApiResponse =
  | {
      status: 'ok'
      parameters: number[]
      reviewCount: number
      itemCount: number
      health: OptimizeHealthResult | null
    }
  | {
      status: 'insufficient_data'
      reviewCount: number
      itemCount: number
      message: string
    }

interface ParsedSearchFilter {
  suspendedMode: 'exclude' | 'only' | 'all'
  includeDecks: string[]
  excludeDecks: string[]
  includePresets: string[]
  excludePresets: string[]
  includeTags: string[]
  excludeTags: string[]
}

interface PresetRow {
  id: string
  name: string
  is_default: boolean
  fsrs_search_filter: string | null
  check_health_on_optimize: boolean | null
  relearning_steps: string | null
}

interface DeckRow {
  id: string
  name: string
  preset_id: string | null
}

interface RevlogRow {
  id: string
  card_id: string
  rating: number
  review_type?: string | null
  fsrs_log: Record<string, unknown> | null
  reviewed_at: string
}

function isManualResetRevlogRow(row: {
  rating?: number | null
  review_type?: string | null
  fsrs_log?: Record<string, unknown> | null
}): boolean {
  if (row.rating === 0) return true
  if (
    typeof row.review_type === 'string' &&
    row.review_type.toLowerCase() === 'manual'
  ) {
    return true
  }
  const fsrsLog =
    typeof row.fsrs_log === 'object' &&
    row.fsrs_log !== null &&
    !Array.isArray(row.fsrs_log)
      ? row.fsrs_log
      : null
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

function extractSubMsNanos(iso: string): number {
  const match = /\.(\d+)/.exec(iso)
  if (!match) return 0
  const frac = match[1].padEnd(9, '0').slice(3, 9)
  const parsed = Number.parseInt(frac, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function compareRevlogRowsChronologically(
  a: Pick<RevlogRow, 'id' | 'reviewed_at'>,
  b: Pick<RevlogRow, 'id' | 'reviewed_at'>,
): number {
  const aMs = Date.parse(a.reviewed_at)
  const bMs = Date.parse(b.reviewed_at)
  const safeAMs = Number.isFinite(aMs) ? aMs : 0
  const safeBMs = Number.isFinite(bMs) ? bMs : 0
  if (safeAMs !== safeBMs) return safeAMs - safeBMs

  const subDiff = extractSubMsNanos(a.reviewed_at) - extractSubMsNanos(b.reviewed_at)
  if (subDiff !== 0) return subDiff

  return a.id.localeCompare(b.id)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('authorization')
  if (!header) return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  const token = match?.[1]?.trim()
  return token && token.length > 0 ? token : null
}

/**
 * Converts JS `Date.prototype.getTimezoneOffset()` (minutes west of UTC, e.g.
 * `-480` for UTC+8, `+300` for UTC-5) into a valid IANA `Etc/GMT±H` fallback
 * for `@open-spaced-repetition/binding` (POSIX sign matches `getTimezoneOffset`).
 */
function offsetMinutesToEtcGmtTimezone(rawOffset: unknown): string | null {
  if (typeof rawOffset !== 'number' || !Number.isFinite(rawOffset)) return null
  if (rawOffset < -840 || rawOffset > 720) return null
  const hours = Math.round(rawOffset / 60)
  if (hours === 0) return 'UTC'
  return hours > 0 ? `Etc/GMT+${hours}` : `Etc/GMT${hours}`
}

function resolveValidTimezone(
  rawTimezone: unknown,
  rawOffsetMinutes: unknown,
): { primary: string; fallback: string } {
  const offsetFallback = offsetMinutesToEtcGmtTimezone(rawOffsetMinutes) ?? 'UTC'

  if (typeof rawTimezone === 'string' && rawTimezone.trim().length > 0) {
    const candidate = rawTimezone.trim()
    // If browser reported generic 'UTC' despite a non-zero local offset, prefer offset fallback.
    if (
      candidate.toUpperCase() === 'UTC' &&
      offsetFallback !== 'UTC'
    ) {
      return { primary: offsetFallback, fallback: 'UTC' }
    }
    try {
      Intl.DateTimeFormat(undefined, { timeZone: candidate })
      return { primary: candidate, fallback: offsetFallback }
    } catch {
      return { primary: offsetFallback, fallback: 'UTC' }
    }
  }

  return { primary: offsetFallback, fallback: 'UTC' }
}

function parseStepsCount(raw: string | null | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return 0
  const count = trimmed
    .split(/\s+/)
    .filter((token) => /^(\d+(?:\.\d+)?)([smhd])$/i.test(token)).length
  return count
}

/**
 * Tokenizes Anki-style FSRS search filters, preserving double-quoted segments
 * such as `deck:"Japanese::Vocab"` or `preset:"Default"`.
 */
function tokenizeSearchFilter(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }

  if (current.length > 0) {
    tokens.push(current)
  }
  return tokens
}

function parseFsrsSearchFilter(raw: string): ParsedSearchFilter {
  const parsed: ParsedSearchFilter = {
    suspendedMode: 'exclude',
    includeDecks: [],
    excludeDecks: [],
    includePresets: [],
    excludePresets: [],
    includeTags: [],
    excludeTags: [],
  }

  const trimmed = raw.trim()
  if (!trimmed) return parsed

  let sawExplicitSuspended = false

  for (const token of tokenizeSearchFilter(trimmed)) {
    const negated = token.startsWith('-')
    const body = negated ? token.slice(1) : token
    const colonIdx = body.indexOf(':')
    if (colonIdx <= 0) continue

    const key = body.slice(0, colonIdx).toLowerCase()
    const value = body.slice(colonIdx + 1).trim()
    if (!value) continue

    if (key === 'is' && value.toLowerCase() === 'suspended') {
      if (negated) {
        parsed.suspendedMode = sawExplicitSuspended && parsed.suspendedMode === 'only'
          ? 'all'
          : 'exclude'
      } else {
        parsed.suspendedMode = sawExplicitSuspended && parsed.suspendedMode === 'exclude'
          ? 'all'
          : 'only'
      }
      sawExplicitSuspended = true
    } else if (key === 'deck') {
      if (negated) parsed.excludeDecks.push(value)
      else parsed.includeDecks.push(value)
    } else if (key === 'preset') {
      if (negated) parsed.excludePresets.push(value)
      else parsed.includePresets.push(value)
    } else if (key === 'tag') {
      if (negated) parsed.excludeTags.push(value.toLowerCase())
      else parsed.includeTags.push(value.toLowerCase())
    }
  }

  return parsed
}

function matchesDeckPath(deckName: string, filterDeck: string): boolean {
  const normalizedDeck = deckName.trim().toLowerCase()
  const normalizedFilter = filterDeck.trim().toLowerCase()
  if (!normalizedFilter) return false
  return (
    normalizedDeck === normalizedFilter ||
    normalizedDeck.startsWith(`${normalizedFilter}::`)
  )
}

function matchesTag(noteTags: readonly string[], filterTag: string): boolean {
  const target = filterTag.toLowerCase()
  for (const rawTag of noteTags) {
    const tag = rawTag.trim().toLowerCase()
    if (tag === target || tag.startsWith(`${target}::`)) {
      return true
    }
  }
  return false
}

function resolveReviewStateNumber(
  fsrsLog: Record<string, unknown> | null,
  isFirstReviewForCard: boolean,
): number {
  if (fsrsLog) {
    const rawState = fsrsLog.state
    if (
      typeof rawState === 'number' &&
      Number.isInteger(rawState) &&
      rawState >= 0 &&
      rawState <= 3
    ) {
      return rawState
    }
    const status = fsrsLog.scheduleStatus
    if (status === 'new') return 0
    if (status === 'learning') return 1
    if (status === 'review') return 2
    if (status === 'relearning') return 3
  }
  return isFirstReviewForCard ? 0 : 2
}

function sanitizeCsvField(value: string): string {
  if (value.includes(',') || value.includes('"') || value.includes('\n')) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

export async function POST(request: Request): Promise<Response> {
  const token = extractBearerToken(request)
  if (!token) {
    return jsonResponse({ error: 'Missing or invalid Authorization header.' }, 401)
  }

  const supabaseUrl =
    process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL ?? ''
  const supabaseAnonKey =
    process.env.SUPABASE_ANON_KEY ??
    process.env.SUPABASE_PUBLISHABLE_KEY ??
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ??
    ''

  if (!supabaseUrl || !supabaseAnonKey) {
    return jsonResponse(
      { error: 'Server Supabase configuration is missing.' },
      500,
    )
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  })

  const { data: userData, error: userError } = await supabase.auth.getUser(token)
  if (userError || !userData.user) {
    return jsonResponse(
      { error: 'Invalid or expired authentication token.' },
      401,
    )
  }
  const userId = userData.user.id

  let payload: OptimizeRequestPayload
  try {
    const parsed = (await request.json()) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400)
    }
    payload = parsed as OptimizeRequestPayload
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400)
  }

  const presetId =
    typeof payload.presetId === 'string' ? payload.presetId.trim() : ''
  if (!presetId) {
    return jsonResponse({ error: 'presetId is required.' }, 400)
  }

  const { primary: timezone, fallback: fallbackTimezone } = resolveValidTimezone(
    payload.timezone,
    payload.timezoneOffsetMinutes,
  )
  const rawRollover = Number(payload.nextDayStartsAt)
  const nextDayStartsAt = Number.isFinite(rawRollover)
    ? Math.max(0, Math.min(23, Math.floor(rawRollover)))
    : 4

  try {
    // 1. Load user presets
    const { data: presetRows, error: presetsError } = await supabase
      .from('deck_presets')
      .select(
        'id, name, is_default, fsrs_search_filter, check_health_on_optimize, relearning_steps',
      )
      .eq('user_id', userId)

    if (presetsError) {
      return jsonResponse(
        { error: `Failed to load deck presets: ${presetsError.message}` },
        500,
      )
    }

    const presets = (presetRows ?? []) as PresetRow[]
    const targetPreset = presets.find((p) => p.id === presetId)
    if (!targetPreset) {
      return jsonResponse({ error: 'Deck preset not found.' }, 404)
    }

    const defaultPresetId = presets.find((p) => p.is_default)?.id ?? null

    const searchFilter =
      typeof payload.searchFilter === 'string'
        ? payload.searchFilter
        : (targetPreset.fsrs_search_filter ?? '')
    const checkHealth =
      typeof payload.checkHealth === 'boolean'
        ? payload.checkHealth
        : (targetPreset.check_health_on_optimize ?? true)
    const numRelearningSteps =
      typeof payload.numRelearningSteps === 'number' &&
      Number.isInteger(payload.numRelearningSteps) &&
      payload.numRelearningSteps >= 0
        ? payload.numRelearningSteps
        : parseStepsCount(targetPreset.relearning_steps)

    // 2. Load all user decks (paginated)
    const allDecks: DeckRow[] = []
    let deckOffset = 0
    while (true) {
      const { data: deckBatch, error: deckError } = await supabase
        .from('decks')
        .select('id, name, preset_id')
        .eq('user_id', userId)
        .order('id', { ascending: true })
        .range(deckOffset, deckOffset + PAGE_SIZE - 1)

      if (deckError) {
        return jsonResponse(
          { error: `Failed to load decks: ${deckError.message}` },
          500,
        )
      }

      const rows = (deckBatch ?? []) as DeckRow[]
      allDecks.push(...rows)
      if (rows.length < PAGE_SIZE) break
      deckOffset += PAGE_SIZE
    }

    // 3. Resolve matching decks from preset + searchFilter
    const filter = parseFsrsSearchFilter(searchFilter)
    const presetIdsByLowerName = new Map<string, Set<string>>()
    for (const preset of presets) {
      const key = preset.name.trim().toLowerCase()
      const existing = presetIdsByLowerName.get(key) ?? new Set<string>()
      existing.add(preset.id)
      presetIdsByLowerName.set(key, existing)
    }

    const effectiveDeckPresetId = (deck: DeckRow): string | null =>
      deck.preset_id ?? defaultPresetId

    const hasExplicitDeckOrPresetScope =
      filter.includeDecks.length > 0 || filter.includePresets.length > 0

    let candidateDecks = hasExplicitDeckOrPresetScope
      ? [...allDecks]
      : allDecks.filter((d) => effectiveDeckPresetId(d) === targetPreset.id)

    if (filter.includePresets.length > 0) {
      const allowedPresetIds = new Set<string>()
      for (const name of filter.includePresets) {
        const matches = presetIdsByLowerName.get(name.trim().toLowerCase())
        if (matches) {
          for (const id of matches) allowedPresetIds.add(id)
        }
      }
      candidateDecks = candidateDecks.filter((d) => {
        const pid = effectiveDeckPresetId(d)
        return pid !== null && allowedPresetIds.has(pid)
      })
    }

    if (filter.excludePresets.length > 0) {
      const excludedPresetIds = new Set<string>()
      for (const name of filter.excludePresets) {
        const matches = presetIdsByLowerName.get(name.trim().toLowerCase())
        if (matches) {
          for (const id of matches) excludedPresetIds.add(id)
        }
      }
      candidateDecks = candidateDecks.filter((d) => {
        const pid = effectiveDeckPresetId(d)
        return pid === null || !excludedPresetIds.has(pid)
      })
    }

    if (filter.includeDecks.length > 0) {
      candidateDecks = candidateDecks.filter((d) =>
        filter.includeDecks.some((pattern) => matchesDeckPath(d.name, pattern)),
      )
    }

    if (filter.excludeDecks.length > 0) {
      candidateDecks = candidateDecks.filter(
        (d) =>
          !filter.excludeDecks.some((pattern) =>
            matchesDeckPath(d.name, pattern),
          ),
      )
    }

    const allowedDeckIds = candidateDecks.map((d) => d.id)
    const allowedDeckIdSet = new Set(allowedDeckIds)

    if (allowedDeckIds.length === 0) {
      const emptyResponse: OptimizeApiResponse = {
        status: 'insufficient_data',
        reviewCount: 0,
        itemCount: 0,
        message: 'No decks matched this preset and search filter.',
      }
      return jsonResponse(emptyResponse, 200)
    }

    // 4. Load matching cards (paginated in 1,000-row chunks)
    const needsTags =
      filter.includeTags.length > 0 || filter.excludeTags.length > 0
    const cardSelect = needsTags
      ? 'id, deck_id, suspended, notes(tags)'
      : 'id, deck_id, suspended'

    const matchingCardIds: string[] = []
    let cardOffset = 0

    while (true) {
      let query = supabase
        .from('cards')
        .select(cardSelect)
        .eq('user_id', userId)
        .order('id', { ascending: true })

      if (allowedDeckIds.length <= CARD_IN_BATCH_THRESHOLD) {
        query = query.in('deck_id', allowedDeckIds)
      }
      if (filter.suspendedMode === 'exclude') {
        query = query.eq('suspended', false)
      } else if (filter.suspendedMode === 'only') {
        query = query.eq('suspended', true)
      }

      const { data: cardBatch, error: cardError } = await query.range(
        cardOffset,
        cardOffset + PAGE_SIZE - 1,
      )

      if (cardError) {
        return jsonResponse(
          { error: `Failed to load cards: ${cardError.message}` },
          500,
        )
      }

      const rows = (cardBatch ?? []) as unknown as Array<{
        id: string
        deck_id: string
        suspended: boolean
        notes?: { tags?: string[] | null } | Array<{ tags?: string[] | null }> | null
      }>

      for (const row of rows) {
        if (!allowedDeckIdSet.has(row.deck_id)) continue

        if (needsTags) {
          const noteRel = Array.isArray(row.notes) ? row.notes[0] : row.notes
          const noteTags = Array.isArray(noteRel?.tags) ? noteRel.tags : []
          if (
            filter.includeTags.length > 0 &&
            !filter.includeTags.every((t) => matchesTag(noteTags, t))
          ) {
            continue
          }
          if (
            filter.excludeTags.length > 0 &&
            filter.excludeTags.some((t) => matchesTag(noteTags, t))
          ) {
            continue
          }
        }

        matchingCardIds.push(row.id)
      }

      if (rows.length < PAGE_SIZE) break
      cardOffset += PAGE_SIZE
    }

    if (matchingCardIds.length === 0) {
      const emptyResponse: OptimizeApiResponse = {
        status: 'insufficient_data',
        reviewCount: 0,
        itemCount: 0,
        message: 'No cards matched this preset and search filter.',
      }
      return jsonResponse(emptyResponse, 200)
    }

    // 5. Load all revlog rows for matching cards ordered by reviewed_at asc (paginated by 1,000)
    const matchingCardIdSet = new Set(matchingCardIds)
    const useCardInFilter = matchingCardIds.length <= CARD_IN_BATCH_THRESHOLD
    const revlogs: RevlogRow[] = []
    let revlogOffset = 0

    while (true) {
      let query = supabase
        .from('revlog')
        .select('id, card_id, rating, review_type, fsrs_log, reviewed_at')
        .eq('user_id', userId)
        .order('reviewed_at', { ascending: true })
        .order('id', { ascending: true })

      if (useCardInFilter) {
        query = query.in('card_id', matchingCardIds)
      }

      const { data: revlogBatch, error: revlogError } = await query.range(
        revlogOffset,
        revlogOffset + PAGE_SIZE - 1,
      )

      if (revlogError) {
        return jsonResponse(
          { error: `Failed to load review history: ${revlogError.message}` },
          500,
        )
      }

      const rows = (revlogBatch ?? []) as unknown as RevlogRow[]
      for (const row of rows) {
        if (!useCardInFilter && !matchingCardIdSet.has(row.card_id)) continue
        revlogs.push(row)
      }

      if (rows.length < PAGE_SIZE) break
      revlogOffset += PAGE_SIZE
    }

    // 6. Convert revlog history to FSRS-6 training items via binding CSV converter.
    //    Anki parity: sort each card's revlog rows chronologically, discard all
    //    earlier reviews whenever a Manual Reset marker is encountered so the
    //    first post-reset review starts fresh with delta_t = 0, and never emit
    //    Manual Reset markers (rating = 0) as FSRSReview items.
    const revlogsByCard = new Map<string, RevlogRow[]>()
    for (const row of revlogs) {
      if (!row.card_id) continue
      const existing = revlogsByCard.get(row.card_id)
      if (existing) {
        existing.push(row)
      } else {
        revlogsByCard.set(row.card_id, [row])
      }
    }

    const normalizedReviews: Array<{
      id: string
      cardId: string
      timestampMs: number
      reviewedAt: string
      rating: number
      fsrsLog: Record<string, unknown> | null
    }> = []

    for (const cardRows of revlogsByCard.values()) {
      const sortedCardRows = [...cardRows].sort(compareRevlogRowsChronologically)
      let cardReviews: typeof normalizedReviews = []

      for (const row of sortedCardRows) {
        if (isManualResetRevlogRow(row)) {
          cardReviews = []
          continue
        }

        const rating = Number(row.rating)
        if (!Number.isInteger(rating) || rating < 1 || rating > 4) continue

        const timestampMs = Date.parse(row.reviewed_at)
        if (!Number.isFinite(timestampMs)) continue

        const fsrsLog =
          typeof row.fsrs_log === 'object' &&
          row.fsrs_log !== null &&
          !Array.isArray(row.fsrs_log)
            ? row.fsrs_log
            : null

        cardReviews.push({
          id: row.id,
          cardId: row.card_id,
          timestampMs: Math.round(timestampMs),
          reviewedAt: row.reviewed_at,
          rating,
          fsrsLog,
        })
      }

      for (const entry of cardReviews) {
        normalizedReviews.push(entry)
      }
    }

    normalizedReviews.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs
      const subDiff =
        extractSubMsNanos(a.reviewedAt) - extractSubMsNanos(b.reviewedAt)
      if (subDiff !== 0) return subDiff
      return a.id.localeCompare(b.id)
    })

    const csvLines: string[] = [
      'card_id,review_time,review_rating,review_state,review_duration',
    ]
    const seenCardIds = new Set<string>()
    const validReviewCount = normalizedReviews.length

    for (const entry of normalizedReviews) {
      const isFirstForCard = !seenCardIds.has(entry.cardId)
      seenCardIds.add(entry.cardId)

      const reviewState = resolveReviewStateNumber(entry.fsrsLog, isFirstForCard)
      const rawDuration = Number(entry.fsrsLog?.duration_ms ?? 0)
      const durationMs =
        Number.isFinite(rawDuration) && rawDuration > 0
          ? Math.round(rawDuration)
          : 0

      csvLines.push(
        `${sanitizeCsvField(entry.cardId)},${entry.timestampMs},${entry.rating},${reviewState},${durationMs}`,
      )
    }

    if (validReviewCount < MIN_TRAINING_ITEMS) {
      const insufficientResponse: OptimizeApiResponse = {
        status: 'insufficient_data',
        reviewCount: validReviewCount,
        itemCount: 0,
        message: `Found ${validReviewCount} valid ${validReviewCount === 1 ? 'review' : 'reviews'}. At least ${MIN_TRAINING_ITEMS} training items are required to optimize FSRS-6 parameters.`,
      }
      return jsonResponse(insufficientResponse, 200)
    }

    const csvBytes = new TextEncoder().encode(csvLines.join('\n'))
    const convertWithFallback = () => {
      try {
        return convertCsvToFsrsItemsWithCardIds(
          csvBytes,
          nextDayStartsAt,
          timezone,
          'FSRS-6',
        )
      } catch (tzErr: unknown) {
        if (fallbackTimezone !== timezone) {
          return convertCsvToFsrsItemsWithCardIds(
            csvBytes,
            nextDayStartsAt,
            fallbackTimezone,
            'FSRS-6',
          )
        }
        throw tzErr
      }
    }
    const { items, cardIds } = convertWithFallback()

    if (items.length < MIN_TRAINING_ITEMS) {
      const insufficientResponse: OptimizeApiResponse = {
        status: 'insufficient_data',
        reviewCount: validReviewCount,
        itemCount: items.length,
        message: `Found ${validReviewCount} reviews (${items.length} training items). At least ${MIN_TRAINING_ITEMS} training items are required to optimize FSRS-6 parameters.`,
      }
      return jsonResponse(insufficientResponse, 200)
    }

    // 7. Compute optimal FSRS-6 parameters (21 weights, short-term enabled)
    const trainOptions: ComputeParametersOptions = {
      modelVersion: 'FSRS-6',
      cardIds,
      enableShortTerm: true,
      ...(numRelearningSteps !== undefined ? { numRelearningSteps } : {}),
    }

    let parameters: number[]
    try {
      parameters = await computeParameters(items, trainOptions)
    } catch (optErr: unknown) {
      const message =
        optErr instanceof Error ? optErr.message : String(optErr)
      if (/insufficient|not enough|too few|empty/i.test(message)) {
        const insufficientResponse: OptimizeApiResponse = {
          status: 'insufficient_data',
          reviewCount: validReviewCount,
          itemCount: items.length,
          message: `Not enough review history to optimize (${validReviewCount} reviews, ${items.length} training items).`,
        }
        return jsonResponse(insufficientResponse, 200)
      }
      throw optErr
    }

    if (
      !Array.isArray(parameters) ||
      parameters.length !== FSRS6_WEIGHT_COUNT ||
      !parameters.every((w) => Number.isFinite(w))
    ) {
      return jsonResponse(
        {
          error: `Optimizer produced invalid FSRS-6 weights (expected ${FSRS6_WEIGHT_COUNT} finite numbers).`,
        },
        500,
      )
    }

    // 8. Optional health check:
    //    - `timeSeriesCv`: out-of-sample cross-validation via `evaluateWithTimeSeriesSplits`
    //    - `comparison`: direct apples-to-apples evaluation of Default vs Optimized
    //      weight vectors on the exact same dataset via `FSRSBinding.evaluate`
    let health: OptimizeHealthResult | null = null
    if (checkHealth) {
      const [cvEval, defaultEval, optimizedEval] = await Promise.all([
        evaluateWithTimeSeriesSplits(items, trainOptions),
        Promise.resolve(
          new FSRSBinding(FSRS6_DEFAULT_WEIGHTS).evaluate(items, cardIds),
        ),
        Promise.resolve(new FSRSBinding(parameters).evaluate(items, cardIds)),
      ])

      const safeMetric = (value: number): number =>
        Number.isFinite(value) ? value : 0

      health = {
        timeSeriesCv: {
          logLoss: safeMetric(cvEval.logLoss),
          rmse: safeMetric(cvEval.rmseBins),
        },
        comparison: {
          defaultMetrics: {
            logLoss: safeMetric(defaultEval.logLoss),
            rmse: safeMetric(defaultEval.rmseBins),
          },
          optimizedMetrics: {
            logLoss: safeMetric(optimizedEval.logLoss),
            rmse: safeMetric(optimizedEval.rmseBins),
          },
        },
      }
    }

    const okResponse: OptimizeApiResponse = {
      status: 'ok',
      parameters,
      reviewCount: validReviewCount,
      itemCount: items.length,
      health,
    }
    return jsonResponse(okResponse, 200)
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Unexpected FSRS optimizer error.'
    return jsonResponse({ error: message }, 500)
  }
}
