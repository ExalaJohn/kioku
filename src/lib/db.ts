import {
  computeExpectedCardOrds,
  getCardTemplateForOrd,
  getCardTypeName,
  stripHtmlToPlainText,
} from './ankiTemplates'
import { getNextFourAmLocal } from './cardRenderer'
import {
  getAncestorDeckNames,
  getSubtreeDeckIds,
  normalizeDeckName,
} from './deckTree'
import {
  ensureDefaultDeckPreset,
  fetchDeckPresets,
  fetchResolvedDeckContext,
  type ResolvedDeckOptions,
} from './deckOptions'
import {
  BASE_CARD_CSS,
  buildNoteTypeFromPreset,
  DEFAULT_NOTE_TYPE_PRESETS,
  generateTemplateId,
} from './defaultNoteTypes'
import { getFsrsScheduler, hydrateFsrsCard } from './fsrs'
import {
  classifyCardQueue,
  computeQueueCounts,
  getStudyDayWindow,
  isCardBuried,
  isInterdayLearningCard,
  readFsrsBucketKind,
  type QueueCardLike,
  type QueueCounts,
} from './queueCounts'
import { computeEffectiveDeckTreeCounts } from './studyQueue'
import { supabase } from './supabase'
import type {
  CardTemplate,
  CardWithNote,
  Deck,
  DeckWithCounts,
  KiokuFsrsCard,
  KiokuFsrsRevlog,
  Note,
  NoteType,
  NoteTypeKind,
  StudyCard,
} from '../types/kioku'

export const DEFAULT_BASIC_NOTE_TYPE = {
  name: 'Basic',
  fields: ['Front', 'Back'],
  front_template: '{{Front}}',
  back_template: '{{FrontSide}}\n<hr id="answer">\n{{Back}}',
  css: BASE_CARD_CSS,
} as const

const NOTE_TYPE_SELECT_COLS =
  'id, user_id, name, kind, fields, templates, front_template, back_template, css, created_at'

const DECK_SELECT_COLS =
  'id, user_id, name, preset_id, new_limit_override, review_limit_override, desired_retention_override, created_at'

const defaultNoteTypeBootstrapInFlight = new Map<string, Promise<NoteType[]>>()

const PAGE_SIZE = 1000
const BULK_UPDATE_BATCH_SIZE = 100
const IMPORT_INSERT_BATCH_SIZE = 100
const IMPORT_UPDATE_CONCURRENCY = 20

function normalizeFieldsArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function normalizeTagsArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((t) => t.trim())
    .filter(Boolean)
}

function normalizeNoteFields(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {}
  }
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    result[key] = typeof value === 'string' ? value : ''
  }
  return result
}

function normalizeTemplatesArray(
  raw: unknown,
  kind: NoteTypeKind,
  fallbackFront: string,
  fallbackBack: string,
): CardTemplate[] {
  if (Array.isArray(raw) && raw.length > 0) {
    const parsed: CardTemplate[] = raw
      .filter((item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && !Array.isArray(item),
      )
      .map((item, idx) => {
        const rawOrd =
          typeof item.ord === 'number' && Number.isInteger(item.ord)
            ? item.ord
            : idx
        const rawOverride =
          typeof item.deck_override_id === 'string' &&
          item.deck_override_id.trim().length > 0
            ? item.deck_override_id.trim()
            : null
        return {
          id:
            typeof item.id === 'string' && item.id.trim().length > 0
              ? item.id
              : generateTemplateId(),
          name:
            typeof item.name === 'string' && item.name.trim().length > 0
              ? item.name.trim()
              : kind === 'cloze'
                ? 'Cloze'
                : `Card ${idx + 1}`,
          ord: rawOrd,
          qfmt: typeof item.qfmt === 'string' ? item.qfmt : fallbackFront,
          afmt: typeof item.afmt === 'string' ? item.afmt : fallbackBack,
          deck_override_id: rawOverride,
        }
      })

    if (parsed.length > 0) {
      parsed.sort((a, b) => a.ord - b.ord)
      return parsed.map((tpl, idx) => ({ ...tpl, ord: idx }))
    }
  }

  return [
    {
      id: generateTemplateId(),
      name: kind === 'cloze' ? 'Cloze' : 'Card 1',
      ord: 0,
      qfmt: fallbackFront,
      afmt: fallbackBack,
      deck_override_id: null,
    },
  ]
}

export function normalizeNoteType(row: Record<string, unknown>): NoteType {
  const kind: NoteTypeKind = row.kind === 'cloze' ? 'cloze' : 'standard'
  const rawFront = typeof row.front_template === 'string' ? row.front_template : ''
  const rawBack = typeof row.back_template === 'string' ? row.back_template : ''
  const templates = normalizeTemplatesArray(row.templates, kind, rawFront, rawBack)

  return {
    id: String(row.id),
    user_id: String(row.user_id),
    name: String(row.name),
    kind,
    fields: normalizeFieldsArray(row.fields),
    templates,
    front_template: templates[0]?.qfmt ?? rawFront,
    back_template: templates[0]?.afmt ?? rawBack,
    css: typeof row.css === 'string' ? row.css : '',
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
  }
}

function unwrapSingleRelation<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

export function resolveCardDeckId(
  template: Pick<CardTemplate, 'deck_override_id'> | undefined,
  fallbackDeckId: string,
  validDeckIds: ReadonlySet<string>,
): { deckId: string; isOverride: boolean } {
  const overrideId = template?.deck_override_id ?? null
  if (overrideId && validDeckIds.has(overrideId)) {
    return { deckId: overrideId, isOverride: true }
  }
  return { deckId: fallbackDeckId, isOverride: false }
}

function normalizeDeckRow(row: Record<string, unknown>): Deck {
  const rawRetention = row.desired_retention_override
  const parsedRetention =
    rawRetention === null || rawRetention === undefined
      ? null
      : Number(rawRetention)
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    name: String(row.name),
    preset_id: typeof row.preset_id === 'string' ? row.preset_id : null,
    new_limit_override:
      typeof row.new_limit_override === 'number' ? row.new_limit_override : null,
    review_limit_override:
      typeof row.review_limit_override === 'number'
        ? row.review_limit_override
        : null,
    desired_retention_override:
      parsedRetention !== null && Number.isFinite(parsedRetention)
        ? parsedRetention
        : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
  }
}

export async function fetchDecksWithCounts(userId: string): Promise<DeckWithCounts[]> {
  const now = new Date()
  const { studyDate } = getStudyDayWindow(now)

  const [decksRes, cardsRes] = await Promise.all([
    supabase
      .from('decks')
      .select(DECK_SELECT_COLS)
      .eq('user_id', userId)
      .order('created_at', { ascending: true }),
    (async () => {
      const allCards: Array<{
        deck_id: string
        due: string | null
        suspended: boolean
        buried_until: string | null
        buried_until_date: string | null
        fsrs_state: unknown
      }> = []
      let offset = 0
      while (true) {
        const { data, error } = await supabase
          .from('cards')
          .select(
            'id, deck_id, due, suspended, buried_until, buried_until_date, fsrs_state',
          )
          .eq('user_id', userId)
          .order('id', { ascending: true })
          .range(offset, offset + PAGE_SIZE - 1)
        if (error) throw new Error(error.message)
        const batch = data ?? []
        for (const c of batch) {
          allCards.push({
            deck_id: String(c.deck_id),
            due: typeof c.due === 'string' ? c.due : null,
            suspended: Boolean(c.suspended),
            buried_until: typeof c.buried_until === 'string' ? c.buried_until : null,
            buried_until_date:
              typeof c.buried_until_date === 'string' ? c.buried_until_date : null,
            fsrs_state: c.fsrs_state,
          })
        }
        if (batch.length < PAGE_SIZE) break
        offset += PAGE_SIZE
      }
      return allCards
    })(),
  ])

  if (decksRes.error) {
    throw new Error(decksRes.error.message)
  }

  const normalizedDecks = (decksRes.data ?? []).map((deck) =>
    normalizeDeckRow(deck as unknown as Record<string, unknown>),
  )

  const cardsByDeck = new Map<string, QueueCardLike[]>()
  const buriedCountByDeck = new Map<string, number>()

  for (const card of cardsRes) {
    const list = cardsByDeck.get(card.deck_id) ?? []
    list.push({
      due: card.due,
      suspended: card.suspended,
      buried_until: card.buried_until,
      buried_until_date: card.buried_until_date,
      fsrs_state: card.fsrs_state,
    })
    cardsByDeck.set(card.deck_id, list)

    if (!card.suspended && isCardBuried(card, now, studyDate)) {
      buriedCountByDeck.set(
        card.deck_id,
        (buriedCountByDeck.get(card.deck_id) ?? 0) + 1,
      )
    }
  }

  const rawCountsByDeckId = new Map<string, QueueCounts>()
  for (const deck of normalizedDecks) {
    const deckCards = cardsByDeck.get(deck.id) ?? []
    rawCountsByDeckId.set(deck.id, computeQueueCounts(deckCards, now, studyDate))
  }

  let effectiveCountsByDeckId: Map<string, QueueCounts> | null = null
  if (normalizedDecks.length > 0) {
    try {
      const ctx = await fetchResolvedDeckContext(userId, normalizedDecks, now)
      effectiveCountsByDeckId = computeEffectiveDeckTreeCounts(
        normalizedDecks,
        rawCountsByDeckId,
        ctx.allowancesByDeckId,
      )
    } catch {
      // Even if preset context fails transiently, still roll up subdeck counts
      // cleanly so parent rows never display 0 for subdeck Learning/New/Review counts.
      effectiveCountsByDeckId = computeEffectiveDeckTreeCounts(
        normalizedDecks,
        rawCountsByDeckId,
        new Map(),
      )
    }
  }

  return normalizedDecks.map((deck) => {
    const deckCards = cardsByDeck.get(deck.id) ?? []
    const queueCounts =
      effectiveCountsByDeckId?.get(deck.id) ??
      rawCountsByDeckId.get(deck.id) ?? {
        newCount: 0,
        learnCount: 0,
        reviewCount: 0,
        totalActionable: 0,
      }
    return {
      ...deck,
      queueCounts,
      totalCount: deckCards.length,
      buriedCount: buriedCountByDeck.get(deck.id) ?? 0,
    }
  })
}

/**
 * Creates a deck or nested `::` subdeck, automatically creating any missing
 * ancestor deck rows first so every level is a real `decks` row with its own UUID,
 * and attaching the user's `Default` preset if none is provided.
 */
export async function createDeck(
  userId: string,
  rawName: string,
  presetId?: string | null,
): Promise<{ deck: Deck; createdAncestors: string[] }> {
  const normalized = normalizeDeckName(rawName)
  const resolvedPresetId =
    presetId ?? (await ensureDefaultDeckPreset(userId)).id

  const { data: existingRows, error: fetchError } = await supabase
    .from('decks')
    .select(DECK_SELECT_COLS)
    .eq('user_id', userId)

  if (fetchError) {
    throw new Error(fetchError.message)
  }

  const existingByLower = new Map<string, Deck>()
  for (const row of existingRows ?? []) {
    const normalizedRow = normalizeDeckRow(row as unknown as Record<string, unknown>)
    existingByLower.set(normalizedRow.name.toLowerCase(), normalizedRow)
  }

  if (existingByLower.has(normalized.toLowerCase())) {
    throw new Error(`A deck named "${normalized}" already exists.`)
  }

  // Canonicalize ancestor casing against existing decks and create any missing ancestors
  const segments = normalized.split('::')
  const canonicalSegments = [...segments]
  const createdAncestors: string[] = []

  const ancestors = getAncestorDeckNames(normalized)
  for (let i = 0; i < ancestors.length; i += 1) {
    const candidatePath = canonicalSegments.slice(0, i + 1).join('::')
    const existing = existingByLower.get(candidatePath.toLowerCase())
    if (existing) {
      const existingParts = existing.name.split('::')
      for (let j = 0; j < existingParts.length; j += 1) {
        canonicalSegments[j] = existingParts[j]
      }
    } else {
      const { data: ancRow, error: ancErr } = await supabase
        .from('decks')
        .insert({
          user_id: userId,
          name: candidatePath,
          preset_id: resolvedPresetId,
        })
        .select(DECK_SELECT_COLS)
        .single()

      if (ancErr || !ancRow) {
        throw new Error(ancErr?.message ?? `Failed to create parent deck "${candidatePath}".`)
      }

      const createdAnc = normalizeDeckRow(ancRow as unknown as Record<string, unknown>)
      existingByLower.set(createdAnc.name.toLowerCase(), createdAnc)
      createdAncestors.push(createdAnc.name)
    }
  }

  const finalFullName = canonicalSegments.join('::')

  const { data, error } = await supabase
    .from('decks')
    .insert({
      user_id: userId,
      name: finalFullName,
      preset_id: resolvedPresetId,
    })
    .select(DECK_SELECT_COLS)
    .single()

  if (error || !data) {
    throw new Error(error?.message ?? 'Failed to create deck.')
  }

  return {
    deck: normalizeDeckRow(data as unknown as Record<string, unknown>),
    createdAncestors,
  }
}

/**
 * Atomically renames or moves a deck and all of its descendants via Postgres RPC.
 * Preserves deck UUIDs so Card Type `deck_override_id` references remain intact.
 */
export async function renameDeckSubtree(
  deckId: string,
  newName: string,
): Promise<{ new_name: string; renamed_count: number }> {
  const normalized = normalizeDeckName(newName)

  const { data, error } = await supabase.rpc('rename_deck_subtree', {
    p_deck_id: deckId,
    p_new_name: normalized,
  })

  if (error) {
    throw new Error(error.message)
  }

  const payload = (data ?? {}) as { new_name?: unknown; renamed_count?: unknown }
  return {
    new_name:
      typeof payload.new_name === 'string' ? payload.new_name : normalized,
    renamed_count:
      typeof payload.renamed_count === 'number' ? payload.renamed_count : 1,
  }
}

export async function fetchNoteTypes(userId: string): Promise<NoteType[]> {
  const { data, error } = await supabase
    .from('note_types')
    .select(NOTE_TYPE_SELECT_COLS)
    .eq('user_id', userId)
    .order('created_at', { ascending: true })

  if (error) {
    throw new Error(error.message)
  }

  return (data ?? []).map((row) => normalizeNoteType(row as Record<string, unknown>))
}

/**
 * Ensures the user has at least one Note Type, auto-creating the default "Basic"
 * Note Type on first login. Guarded against concurrent invocations (e.g. StrictMode).
 */
export function ensureDefaultBasicNoteType(userId: string): Promise<NoteType[]> {
  const existingPromise = defaultNoteTypeBootstrapInFlight.get(userId)
  if (existingPromise) {
    return existingPromise
  }

  const run = (async () => {
    const existing = await fetchNoteTypes(userId)
    if (existing.length > 0) {
      return existing
    }

    const basicPreset = DEFAULT_NOTE_TYPE_PRESETS[0]
    const payload = buildNoteTypeFromPreset(basicPreset)

    const { data, error } = await supabase
      .from('note_types')
      .insert({
        user_id: userId,
        name: payload.name,
        kind: payload.kind,
        fields: payload.fields,
        templates: payload.templates,
        front_template: payload.front_template,
        back_template: payload.back_template,
        css: payload.css,
      })
      .select(NOTE_TYPE_SELECT_COLS)
      .single()

    if (error) {
      throw new Error(error.message)
    }

    return [normalizeNoteType(data as Record<string, unknown>)]
  })().finally(() => {
    defaultNoteTypeBootstrapInFlight.delete(userId)
  })

  defaultNoteTypeBootstrapInFlight.set(userId, run)
  return run
}

export interface NoteTypeInput {
  name: string
  kind: NoteTypeKind
  fields: string[]
  templates: CardTemplate[]
  css: string
}

export async function createNoteType(
  userId: string,
  input: NoteTypeInput,
): Promise<NoteType> {
  const orderedTemplates = input.templates
    .slice()
    .sort((a, b) => a.ord - b.ord)
    .map((tpl, idx) => ({
      id: tpl.id || generateTemplateId(),
      name: tpl.name.trim() || (input.kind === 'cloze' ? 'Cloze' : `Card ${idx + 1}`),
      ord: idx,
      qfmt: tpl.qfmt,
      afmt: tpl.afmt,
      deck_override_id: tpl.deck_override_id ?? null,
    }))

  const { data, error } = await supabase
    .from('note_types')
    .insert({
      user_id: userId,
      name: input.name.trim(),
      kind: input.kind,
      fields: input.fields,
      templates: orderedTemplates,
      front_template: orderedTemplates[0]?.qfmt ?? '',
      back_template: orderedTemplates[0]?.afmt ?? '',
      css: input.css,
    })
    .select(NOTE_TYPE_SELECT_COLS)
    .single()

  if (error) {
    throw new Error(error.message)
  }

  return normalizeNoteType(data as Record<string, unknown>)
}

export async function updateNoteType(
  userId: string,
  noteTypeId: string,
  input: NoteTypeInput,
): Promise<NoteType> {
  const orderedTemplates = input.templates
    .slice()
    .sort((a, b) => a.ord - b.ord)
    .map((tpl, idx) => ({
      id: tpl.id || generateTemplateId(),
      name: tpl.name.trim() || (input.kind === 'cloze' ? 'Cloze' : `Card ${idx + 1}`),
      ord: idx,
      qfmt: tpl.qfmt,
      afmt: tpl.afmt,
      deck_override_id: tpl.deck_override_id ?? null,
    }))

  const { data, error } = await supabase
    .from('note_types')
    .update({
      name: input.name.trim(),
      kind: input.kind,
      fields: input.fields,
      templates: orderedTemplates,
      front_template: orderedTemplates[0]?.qfmt ?? '',
      back_template: orderedTemplates[0]?.afmt ?? '',
      css: input.css,
    })
    .eq('user_id', userId)
    .eq('id', noteTypeId)
    .select(NOTE_TYPE_SELECT_COLS)
    .single()

  if (error) {
    throw new Error(error.message)
  }

  return normalizeNoteType(data as Record<string, unknown>)
}

/**
 * Counts existing cards for a specific Note Type and card `ord`.
 */
export async function countCardsForCardType(
  userId: string,
  noteTypeId: string,
  ord: number,
): Promise<number> {
  const { count, error } = await supabase
    .from('cards')
    .select('id, notes!inner(note_type_id)', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('ord', ord)
    .eq('notes.note_type_id', noteTypeId)

  if (error) {
    throw new Error(error.message)
  }

  return count ?? 0
}

/**
 * Atomically deletes a Card Type (`ord`) and re-indexes remaining cards & templates.
 */
export async function deleteCardTypeAndReindex(
  noteTypeId: string,
  deletedOrd: number,
): Promise<{ deleted_cards: number; templates: CardTemplate[] }> {
  const { data, error } = await supabase.rpc('delete_card_type_and_reindex', {
    p_note_type_id: noteTypeId,
    p_deleted_ord: deletedOrd,
  })

  if (error) {
    throw new Error(error.message)
  }

  const payload = (data ?? {}) as {
    deleted_cards?: unknown
    templates?: unknown
  }

  return {
    deleted_cards:
      typeof payload.deleted_cards === 'number' ? payload.deleted_cards : 0,
    templates: normalizeTemplatesArray(payload.templates, 'standard', '', ''),
  }
}

/**
 * Atomically reorders Card Types and remaps `cards.ord` without unique key collisions.
 */
export async function reorderCardTypes(
  noteTypeId: string,
  oldToNew: Record<number, number>,
): Promise<CardTemplate[]> {
  const jsonMap: Record<string, number> = {}
  for (const [oldOrd, newOrd] of Object.entries(oldToNew)) {
    jsonMap[String(oldOrd)] = newOrd
  }

  const { data, error } = await supabase.rpc('reorder_card_types', {
    p_note_type_id: noteTypeId,
    p_old_to_new: jsonMap,
  })

  if (error) {
    throw new Error(error.message)
  }

  return normalizeTemplatesArray(data, 'standard', '', '')
}

/**
 * Moves all existing cards of a given Note Type + `ord` to `targetDeckId`.
 */
export async function moveCardTypeCardsToDeck(
  userId: string,
  noteTypeId: string,
  ord: number,
  targetDeckId: string,
): Promise<number> {
  const cardIds: string[] = []
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, notes!inner(note_type_id)')
      .eq('user_id', userId)
      .eq('ord', ord)
      .eq('notes.note_type_id', noteTypeId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      if (row.id) cardIds.push(String(row.id))
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  if (cardIds.length === 0) return 0

  await bulkChangeCardsDeck(userId, cardIds, targetDeckId)
  return cardIds.length
}

/**
 * Retroactively scans all existing notes of `noteType` (paginated) and generates
 * any missing cards whose Front template now evaluates non-empty.
 * Routing rule (Anki parity):
 * 1. If the Card Type has a valid `deck_override_id`, route there.
 * 2. Otherwise, use the `deck_id` of the note's existing sibling card with the lowest `ord`.
 * 3. Only if the note has 0 cards, fall back to the first available deck.
 */
export async function generateMissingCardsForNoteType(
  userId: string,
  noteType: NoteType,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<{ createdCount: number }> {
  if (allDecks.length === 0) {
    return { createdCount: 0 }
  }

  const validDeckIds = new Set(allDecks.map((d) => d.id))
  const fallbackDefaultDeckId = allDecks[0].id
  const scheduler = await getFsrsScheduler()

  // Fetch all notes of this note type in creation order
  const notes: Note[] = []
  let offset = 0
  while (true) {
    const { data, error } = await supabase
      .from('notes')
      .select('id, user_id, note_type_id, fields, tags, created_at')
      .eq('user_id', userId)
      .eq('note_type_id', noteType.id)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) throw new Error(error.message)
    const batch = data ?? []
    for (const row of batch) {
      notes.push({
        id: String(row.id),
        user_id: String(row.user_id),
        note_type_id: String(row.note_type_id),
        fields: normalizeNoteFields(row.fields),
        tags: normalizeTagsArray(row.tags),
        created_at: typeof row.created_at === 'string' ? row.created_at : '',
      })
    }
    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  if (notes.length === 0) {
    return { createdCount: 0 }
  }

  // Fetch existing cards for these notes
  const existingByNote = new Map<
    string,
    Array<{ ord: number; deck_id: string }>
  >()
  const noteIds = notes.map((n) => n.id)
  for (let i = 0; i < noteIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = noteIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { data, error } = await supabase
      .from('cards')
      .select('note_id, ord, deck_id')
      .eq('user_id', userId)
      .in('note_id', chunk)

    if (error) throw new Error(error.message)
    for (const row of data ?? []) {
      const nId = String(row.note_id)
      const list = existingByNote.get(nId) ?? []
      list.push({
        ord: typeof row.ord === 'number' ? row.ord : 0,
        deck_id: String(row.deck_id),
      })
      existingByNote.set(nId, list)
    }
  }

  const baseMs = Date.now() - notes.length
  const rowsToInsert: Array<{
    user_id: string
    note_id: string
    deck_id: string
    ord: number
    fsrs_state: KiokuFsrsCard
    due: string
    created_at: string
  }> = []

  for (let noteIdx = 0; noteIdx < notes.length; noteIdx += 1) {
    const note = notes[noteIdx]
    const existingCards = existingByNote.get(note.id) ?? []
    const existingOrds = new Set(existingCards.map((c) => c.ord))

    // Sibling card with the lowest ord determines fallback deck for non-overridden cards
    existingCards.sort((a, b) => a.ord - b.ord)
    const siblingDeckId =
      existingCards[0]?.deck_id && validDeckIds.has(existingCards[0].deck_id)
        ? existingCards[0].deck_id
        : fallbackDefaultDeckId

    const parsedNoteMs = Date.parse(note.created_at)
    const cardDate = new Date(
      Number.isFinite(parsedNoteMs) ? parsedNoteMs : baseMs + noteIdx,
    )
    const cardIso = cardDate.toISOString()

    const expectedOrds = computeExpectedCardOrds(noteType, note.fields, note.tags)
    for (const ord of expectedOrds) {
      if (existingOrds.has(ord)) continue
      const tpl = getCardTemplateForOrd(noteType, ord)
      const { deckId } = resolveCardDeckId(tpl, siblingDeckId, validDeckIds)
      rowsToInsert.push({
        user_id: userId,
        note_id: note.id,
        deck_id: deckId,
        ord,
        fsrs_state: scheduler.newCard({ now: cardDate }),
        due: cardIso,
        created_at: cardIso,
      })
    }
  }

  let createdCount = 0
  for (let i = 0; i < rowsToInsert.length; i += IMPORT_INSERT_BATCH_SIZE) {
    const batch = rowsToInsert.slice(i, i + IMPORT_INSERT_BATCH_SIZE)
    const { error } = await supabase.from('cards').insert(batch)
    if (error) throw new Error(error.message)
    createdCount += batch.length
  }

  return { createdCount }
}

/**
 * Fetches one sample existing note for a Note Type (for live preview in Note Types editor).
 */
export async function fetchSampleNoteForNoteType(
  userId: string,
  noteTypeId: string,
): Promise<Note | null> {
  const { data, error } = await supabase
    .from('notes')
    .select('id, user_id, note_type_id, fields, tags, created_at')
    .eq('user_id', userId)
    .eq('note_type_id', noteTypeId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error || !data) return null

  return {
    id: String(data.id),
    user_id: String(data.user_id),
    note_type_id: String(data.note_type_id),
    fields: normalizeNoteFields(data.fields),
    tags: normalizeTagsArray(data.tags),
    created_at: typeof data.created_at === 'string' ? data.created_at : '',
  }
}

export interface CreateNoteWithCardsInput {
  userId: string
  noteType: NoteType
  deckId: string
  fields: Record<string, string>
  tags?: string[]
  allDecks: readonly Pick<Deck, 'id' | 'name'>[]
}

export interface CreateNoteWithCardsResult {
  noteId: string
  cardIds: string[]
  createdCount: number
  overriddenDeckNames: string[]
}

/**
 * Strictly follows Anki data architecture:
 * 1. Evaluates `computeExpectedCardOrds` and blocks save if 0 cards would be generated.
 * 2. Inserts 1 row into `notes` linked ONLY to `note_type_id` (never `deck_id`).
 * 3. Inserts 1 row into `cards` per valid `ord`, routing each card to its template's
 *    `deck_override_id` (if set and deck exists) or the chosen `deckId`.
 */
const RANDOM_INSERTION_SPAN_MS = 365 * 86_400_000

async function buildDeckInsertionOrderMap(
  userId: string,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<Map<string, 'sequential' | 'random'>> {
  const map = new Map<string, 'sequential' | 'random'>()
  try {
    const presets = await fetchDeckPresets(userId)
    const presetsById = new Map(presets.map((p) => [p.id, p]))
    const defaultPreset = presets.find((p) => p.is_default) ?? presets[0] ?? null
    for (const d of allDecks) {
      const presetId = 'preset_id' in d ? (d as Deck).preset_id : null
      const preset = (presetId ? presetsById.get(presetId) : undefined) ?? defaultPreset
      map.set(d.id, preset?.insertion_order === 'random' ? 'random' : 'sequential')
    }
  } catch {
    // Default safely to sequential if presets aren't available
  }
  return map
}

function computeNewCardDueIso(
  now: Date,
  insertionOrder: 'sequential' | 'random' | undefined,
): string {
  if (insertionOrder === 'random') {
    const offsetMs = Math.floor(Math.random() * RANDOM_INSERTION_SPAN_MS)
    return new Date(now.getTime() - offsetMs).toISOString()
  }
  return now.toISOString()
}

export async function createNoteWithCards(
  input: CreateNoteWithCardsInput,
): Promise<CreateNoteWithCardsResult> {
  const tags = input.tags ?? []
  const expectedOrds = computeExpectedCardOrds(
    input.noteType,
    input.fields,
    tags,
  )

  if (expectedOrds.length === 0) {
    if (input.noteType.kind === 'cloze') {
      throw new Error(
        'No cloze 1 found on note. Wrap text like {{c1::answer}} or {{c1::answer::hint}}.',
      )
    }
    throw new Error('Front template is empty — no cards would be generated.')
  }

  const validDeckIds = new Set(input.allDecks.map((d) => d.id))
  const deckNameById = new Map(input.allDecks.map((d) => [d.id, d.name]))
  const now = new Date()
  const [scheduler, insertionOrderByDeck] = await Promise.all([
    getFsrsScheduler(),
    buildDeckInsertionOrderMap(input.userId, input.allDecks),
  ])

  const { data: noteRow, error: noteError } = await supabase
    .from('notes')
    .insert({
      user_id: input.userId,
      note_type_id: input.noteType.id,
      fields: input.fields,
      tags,
    })
    .select('id')
    .single()

  if (noteError || !noteRow) {
    throw new Error(noteError?.message ?? 'Failed to save note.')
  }

  const noteId = String(noteRow.id)
  const overriddenNames = new Set<string>()

  const cardRows = expectedOrds.map((ord) => {
    const tpl = getCardTemplateForOrd(input.noteType, ord)
    const resolved = resolveCardDeckId(tpl, input.deckId, validDeckIds)
    if (resolved.isOverride && resolved.deckId !== input.deckId) {
      const name = deckNameById.get(resolved.deckId)
      if (name) overriddenNames.add(name)
    }
    return {
      user_id: input.userId,
      note_id: noteId,
      deck_id: resolved.deckId,
      ord,
      fsrs_state: scheduler.newCard({ now }),
      due: computeNewCardDueIso(now, insertionOrderByDeck.get(resolved.deckId)),
    }
  })

  const { data: insertedCards, error: cardsError } = await supabase
    .from('cards')
    .insert(cardRows)
    .select('id')

  if (cardsError || !insertedCards) {
    await supabase.from('notes').delete().eq('user_id', input.userId).eq('id', noteId)
    throw new Error(cardsError?.message ?? 'Failed to create cards for note.')
  }

  return {
    noteId,
    cardIds: insertedCards.map((c) => String(c.id)),
    createdCount: insertedCards.length,
    overriddenDeckNames: Array.from(overriddenNames),
  }
}

export interface UpdateNoteAndSyncCardsInput {
  userId: string
  noteId: string
  noteType: NoteType
  fields: Record<string, string>
  tags?: string[]
  allDecks: readonly Pick<Deck, 'id' | 'name'>[]
}

export interface UpdateNoteAndSyncCardsResult {
  addedCount: number
  addedCardIds: string[]
  emptyCardCount: number
  overriddenDeckNames: string[]
}

/**
 * Updates an existing note (NO deck change — notes have no deck) and:
 * - Inserts any newly valid cards (`ord` not yet present) routed to `deck_override_id`
 *   or the lowest-`ord` sibling card's `deck_id`.
 * - NEVER deletes existing cards whose Front became empty (preserving FSRS history),
 *   returning `emptyCardCount` so the UI can remind the user about Empty Cards.
 */
export async function updateNoteAndSyncCards(
  input: UpdateNoteAndSyncCardsInput,
): Promise<UpdateNoteAndSyncCardsResult> {
  const tags = input.tags ?? []

  const { error: noteError } = await supabase
    .from('notes')
    .update({
      fields: input.fields,
      tags,
    })
    .eq('user_id', input.userId)
    .eq('id', input.noteId)

  if (noteError) {
    throw new Error(noteError.message)
  }

  const { data: existingCardsData, error: existingErr } = await supabase
    .from('cards')
    .select('id, ord, deck_id')
    .eq('user_id', input.userId)
    .eq('note_id', input.noteId)
    .order('ord', { ascending: true })

  if (existingErr) {
    throw new Error(existingErr.message)
  }

  const existingCards = (existingCardsData ?? []).map((row) => ({
    id: String(row.id),
    ord: typeof row.ord === 'number' ? row.ord : 0,
    deck_id: String(row.deck_id),
  }))

  const expectedOrds = computeExpectedCardOrds(input.noteType, input.fields, tags)
  const expectedOrdSet = new Set(expectedOrds)
  const existingOrdSet = new Set(existingCards.map((c) => c.ord))

  const emptyCardCount = existingCards.filter(
    (c) => !expectedOrdSet.has(c.ord),
  ).length

  const missingOrds = expectedOrds.filter((ord) => !existingOrdSet.has(ord))
  const overriddenNames = new Set<string>()
  let addedCount = 0
  let addedCardIds: string[] = []

  if (missingOrds.length > 0 && input.allDecks.length > 0) {
    const validDeckIds = new Set(input.allDecks.map((d) => d.id))
    const deckNameById = new Map(input.allDecks.map((d) => [d.id, d.name]))

    existingCards.sort((a, b) => a.ord - b.ord)
    const siblingDeckId =
      existingCards[0]?.deck_id && validDeckIds.has(existingCards[0].deck_id)
        ? existingCards[0].deck_id
        : input.allDecks[0].id

    const now = new Date()
    const nowIso = now.toISOString()
    const scheduler = await getFsrsScheduler()

    const newRows = missingOrds.map((ord) => {
      const tpl = getCardTemplateForOrd(input.noteType, ord)
      const resolved = resolveCardDeckId(tpl, siblingDeckId, validDeckIds)
      if (resolved.isOverride && resolved.deckId !== siblingDeckId) {
        const name = deckNameById.get(resolved.deckId)
        if (name) overriddenNames.add(name)
      }
      return {
        user_id: input.userId,
        note_id: input.noteId,
        deck_id: resolved.deckId,
        ord,
        fsrs_state: scheduler.newCard({ now }),
        due: nowIso,
      }
    })

    const { data: insertedNewCards, error: insertErr } = await supabase
      .from('cards')
      .insert(newRows)
      .select('id')
    if (insertErr) {
      throw new Error(insertErr.message)
    }
    addedCardIds = (insertedNewCards ?? []).map((row) => String(row.id))
    addedCount = newRows.length
  }

  return {
    addedCount,
    addedCardIds,
    emptyCardCount,
    overriddenDeckNames: Array.from(overriddenNames),
  }
}

/**
 * Duplicates a note from Browse: copies note type, fields, and tags, and
 * generates fresh New cards — routing overridden Card Types to `deck_override_id`
 * and non-overridden cards to the clicked card's `deck_id`.
 */
export async function duplicateNoteFromCard(
  userId: string,
  sourceCard: CardWithNote,
  noteType: NoteType,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<CreateNoteWithCardsResult> {
  return createNoteWithCards({
    userId,
    noteType,
    deckId: sourceCard.deck_id,
    fields: { ...sourceCard.note.fields },
    tags: [...sourceCard.note.tags],
    allDecks,
  })
}

export interface EmptyCardEntry {
  cardId: string
  noteId: string
  ord: number
  deckId: string
  deckName: string
  noteTypeName: string
  cardTypeName: string
  snippet: string
}

/**
 * Scans all notes and cards in paginated batches to find any existing cards
 * whose `ord` is no longer in `computeExpectedCardOrds(noteType, note.fields)`.
 */
export async function scanEmptyCards(
  userId: string,
  decks: readonly Pick<Deck, 'id' | 'name'>[],
  noteTypes: readonly NoteType[],
): Promise<EmptyCardEntry[]> {
  const deckNameById = new Map(decks.map((d) => [d.id, d.name]))
  const noteTypeById = new Map(noteTypes.map((nt) => [nt.id, nt]))

  const notesById = new Map<string, Note>()
  let offset = 0
  while (true) {
    const { data, error } = await supabase
      .from('notes')
      .select('id, user_id, note_type_id, fields, tags, created_at')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) throw new Error(error.message)
    const batch = data ?? []
    for (const row of batch) {
      const note: Note = {
        id: String(row.id),
        user_id: String(row.user_id),
        note_type_id: String(row.note_type_id),
        fields: normalizeNoteFields(row.fields),
        tags: normalizeTagsArray(row.tags),
        created_at: typeof row.created_at === 'string' ? row.created_at : '',
      }
      notesById.set(note.id, note)
    }
    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  // Precompute expected ord sets per note
  const expectedOrdsByNoteId = new Map<string, Set<number>>()
  for (const note of notesById.values()) {
    const nt = noteTypeById.get(note.note_type_id)
    if (!nt) continue
    expectedOrdsByNoteId.set(
      note.id,
      new Set(computeExpectedCardOrds(nt, note.fields, note.tags)),
    )
  }

  const emptyEntries: EmptyCardEntry[] = []
  offset = 0
  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, note_id, deck_id, ord')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) throw new Error(error.message)
    const batch = data ?? []

    for (const row of batch) {
      const noteId = String(row.note_id)
      const note = notesById.get(noteId)
      if (!note) continue
      const nt = noteTypeById.get(note.note_type_id)
      if (!nt) continue

      const ord = typeof row.ord === 'number' ? row.ord : 0
      const expectedSet = expectedOrdsByNoteId.get(noteId)
      if (expectedSet && expectedSet.has(ord)) continue

      const firstField = nt.fields[0]
      const rawSnippet =
        (firstField ? note.fields[firstField] : Object.values(note.fields)[0]) ?? ''
      const snippet = stripHtmlToPlainText(rawSnippet).slice(0, 80) || '(Empty note)'
      const deckId = String(row.deck_id)

      emptyEntries.push({
        cardId: String(row.id),
        noteId,
        ord,
        deckId,
        deckName: deckNameById.get(deckId) ?? 'Unknown Deck',
        noteTypeName: nt.name,
        cardTypeName: getCardTypeName(nt, ord),
        snippet,
      })
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return emptyEntries
}

/**
 * Deletes the specified empty cards, and optionally deletes any affected notes
 * that have zero remaining cards across all decks. Never touches `revlog`.
 */
export async function deleteEmptyCards(
  userId: string,
  entries: readonly Pick<EmptyCardEntry, 'cardId' | 'noteId'>[],
  deleteOrphanedNotes: boolean,
): Promise<{ deletedCards: number; deletedNotes: number }> {
  const uniqueCardIds = Array.from(new Set(entries.map((e) => e.cardId).filter(Boolean)))
  if (uniqueCardIds.length === 0) {
    return { deletedCards: 0, deletedNotes: 0 }
  }

  for (let i = 0; i < uniqueCardIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueCardIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { error } = await supabase
      .from('cards')
      .delete()
      .eq('user_id', userId)
      .in('id', chunk)
    if (error) throw new Error(error.message)
  }

  let deletedNotes = 0
  if (deleteOrphanedNotes) {
    const affectedNoteIds = Array.from(new Set(entries.map((e) => e.noteId).filter(Boolean)))
    const stillReferenced = new Set<string>()

    for (let i = 0; i < affectedNoteIds.length; i += BULK_UPDATE_BATCH_SIZE) {
      const chunk = affectedNoteIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
      const { data, error } = await supabase
        .from('cards')
        .select('note_id')
        .eq('user_id', userId)
        .in('note_id', chunk)
      if (error) throw new Error(error.message)
      for (const row of data ?? []) {
        if (row.note_id) stillReferenced.add(String(row.note_id))
      }
    }

    const orphaned = affectedNoteIds.filter((id) => !stillReferenced.has(id))
    for (let i = 0; i < orphaned.length; i += BULK_UPDATE_BATCH_SIZE) {
      const chunk = orphaned.slice(i, i + BULK_UPDATE_BATCH_SIZE)
      const { error } = await supabase
        .from('notes')
        .delete()
        .eq('user_id', userId)
        .in('id', chunk)
      if (error) throw new Error(error.message)
      deletedNotes += chunk.length
    }
  }

  return {
    deletedCards: uniqueCardIds.length,
    deletedNotes,
  }
}

export async function fetchBrowseCards(
  userId: string,
  deckId: string | 'all',
  decks: DeckWithCounts[],
  noteTypes: NoteType[],
): Promise<CardWithNote[]> {
  const decksById = new Map(decks.map((d) => [d.id, d.name]))
  const noteTypesById = new Map(noteTypes.map((nt) => [nt.id, nt]))
  const filterDeckIds =
    deckId === 'all'
      ? null
      : (() => {
          const target = decks.find((d) => d.id === deckId)
          return target ? getSubtreeDeckIds(target, decks) : [deckId]
        })()

  const results: CardWithNote[] = []
  const seenCardIds = new Set<string>()
  let offset = 0

  while (true) {
    let query = supabase
      .from('cards')
      .select(
        `
        id, user_id, note_id, deck_id, ord, fsrs_state, due, suspended, buried_until, buried_until_date, created_at,
        notes!inner (
          id, user_id, note_type_id, fields, tags, created_at
        )
      `,
      )
      .eq('user_id', userId)
      .order('created_at', { ascending: true })
      .order('ord', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (filterDeckIds !== null) {
      query = query.in('deck_id', filterDeckIds)
    }

    const { data, error } = await query
    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const rawRow of batch) {
      const row = rawRow as Record<string, unknown>
      const cardId = String(row.id)
      if (seenCardIds.has(cardId)) continue
      seenCardIds.add(cardId)

      const noteRaw = unwrapSingleRelation(
        row.notes as Record<string, unknown> | Record<string, unknown>[] | null,
      )
      if (!noteRaw) continue

      const note: Note = {
        id: String(noteRaw.id),
        user_id: String(noteRaw.user_id),
        note_type_id: String(noteRaw.note_type_id),
        fields: normalizeNoteFields(noteRaw.fields),
        tags: normalizeTagsArray(noteRaw.tags),
        created_at: typeof noteRaw.created_at === 'string' ? noteRaw.created_at : '',
      }

      const noteType = noteTypesById.get(note.note_type_id)
      const cardDeckId = String(row.deck_id)
      const ord = typeof row.ord === 'number' ? row.ord : 0

      results.push({
        id: cardId,
        user_id: String(row.user_id),
        note_id: String(row.note_id),
        deck_id: cardDeckId,
        ord,
        fsrs_state: hydrateFsrsCard(row.fsrs_state),
        due: String(row.due),
        suspended: Boolean(row.suspended),
        buried_until: typeof row.buried_until === 'string' ? row.buried_until : null,
        buried_until_date:
          typeof row.buried_until_date === 'string' ? row.buried_until_date : null,
        created_at: typeof row.created_at === 'string' ? row.created_at : '',
        note,
        deckName: decksById.get(cardDeckId) ?? 'Unknown Deck',
        noteTypeName: noteType?.name ?? 'Unknown Type',
        noteTypeKind: noteType?.kind ?? 'standard',
        noteTypeFields: noteType?.fields ?? Object.keys(note.fields),
        cardTypeName: noteType
          ? getCardTypeName(noteType, ord)
          : `Card ${ord + 1}`,
      })
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return results
}

export async function bulkChangeCardsDeck(
  userId: string,
  cardIds: readonly string[],
  targetDeckId: string,
): Promise<void> {
  const uniqueIds = Array.from(new Set(cardIds.filter(Boolean)))
  const nowIso = new Date().toISOString()

  for (let i = 0; i < uniqueIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { error } = await supabase
      .from('cards')
      .update({ deck_id: targetDeckId, updated_at: nowIso })
      .eq('user_id', userId)
      .in('id', chunk)

    if (error) {
      throw new Error(error.message)
    }
  }
}

export async function bulkSetCardsSuspended(
  userId: string,
  cardIds: readonly string[],
  suspended: boolean,
): Promise<void> {
  const uniqueIds = Array.from(new Set(cardIds.filter(Boolean)))
  const nowIso = new Date().toISOString()

  for (let i = 0; i < uniqueIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { error } = await supabase
      .from('cards')
      .update({ suspended, updated_at: nowIso })
      .eq('user_id', userId)
      .in('id', chunk)

    if (error) {
      throw new Error(error.message)
    }
  }
}

export async function bulkSetCardsBuriedUntil(
  userId: string,
  cardIds: readonly string[],
  buriedUntil: Date | null,
): Promise<void> {
  const uniqueIds = Array.from(new Set(cardIds.filter(Boolean)))
  const nowIso = new Date().toISOString()
  const buriedValue = buriedUntil ? buriedUntil.toISOString() : null
  const buriedDateValue = buriedUntil ? getStudyDayWindow().studyDate : null

  for (let i = 0; i < uniqueIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { error } = await supabase
      .from('cards')
      .update({
        buried_until: buriedValue,
        buried_until_date: buriedDateValue,
        updated_at: nowIso,
      })
      .eq('user_id', userId)
      .in('id', chunk)

    if (error) {
      throw new Error(error.message)
    }
  }
}

/**
 * Queries actionable cards across `selectedDeck` AND all of its descendant subdecks
 * (`deck_id IN getSubtreeDeckIds(selectedDeck, allDecks)`).
 * Each returned `StudyCard` carries its actual `deckName` from `card.deck_id`
 * so `{{Deck}}` and `{{Subdeck}}` always resolve accurately.
 */
export async function fetchDueStudyCards(
  userId: string,
  selectedDeck: Pick<Deck, 'id' | 'name'>,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<StudyCard[]> {
  const now = new Date()
  const nowIso = now.toISOString()
  const { studyDate } = getStudyDayWindow(now)
  const nextRolloverIso = getNextFourAmLocal(now).toISOString()
  const subtreeDeckIds = getSubtreeDeckIds(selectedDeck, allDecks)
  const deckNameById = new Map(allDecks.map((d) => [d.id, d.name]))

  const studyCards: StudyCard[] = []
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select(
        `
        id, user_id, note_id, deck_id, ord, fsrs_state, due, suspended, buried_until, buried_until_date, created_at,
        notes!inner (
          id, user_id, note_type_id, fields, tags, created_at,
          note_types!inner (
            id, user_id, name, kind, fields, templates, front_template, back_template, css, created_at
          )
        )
      `,
      )
      .eq('user_id', userId)
      .in('deck_id', subtreeDeckIds)
      .eq('suspended', false)
      .or(`buried_until.is.null,buried_until.lte.${nowIso}`)
      .lt('due', nextRolloverIso)
      .order('due', { ascending: true })
      .order('created_at', { ascending: true })
      .order('ord', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const rawRow of batch) {
      const row = rawRow as Record<string, unknown>
      const noteRaw = unwrapSingleRelation(
        row.notes as Record<string, unknown> | Record<string, unknown>[] | null,
      )
      if (!noteRaw) continue

      const noteTypeRaw = unwrapSingleRelation(
        noteRaw.note_types as Record<string, unknown> | Record<string, unknown>[] | null,
      )
      if (!noteTypeRaw) continue

      const note: Note = {
        id: String(noteRaw.id),
        user_id: String(noteRaw.user_id),
        note_type_id: String(noteRaw.note_type_id),
        fields: normalizeNoteFields(noteRaw.fields),
        tags: normalizeTagsArray(noteRaw.tags),
        created_at: typeof noteRaw.created_at === 'string' ? noteRaw.created_at : '',
      }

      const noteType = normalizeNoteType(noteTypeRaw)
      const hydratedFsrs = hydrateFsrsCard(row.fsrs_state)
      const cardDeckId = String(row.deck_id)
      const ord = typeof row.ord === 'number' ? row.ord : 0

      const candidate: StudyCard = {
        id: String(row.id),
        user_id: String(row.user_id),
        note_id: String(row.note_id),
        deck_id: cardDeckId,
        deckName: deckNameById.get(cardDeckId) ?? selectedDeck.name,
        ord,
        fsrs_state: hydratedFsrs,
        due: String(row.due),
        suspended: Boolean(row.suspended),
        buried_until: typeof row.buried_until === 'string' ? row.buried_until : null,
        buried_until_date:
          typeof row.buried_until_date === 'string' ? row.buried_until_date : null,
        created_at: typeof row.created_at === 'string' ? row.created_at : '',
        note,
        noteType,
      }

      if (classifyCardQueue(candidate, now, studyDate) !== null) {
        studyCards.push(candidate)
      }
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return studyCards
}

/**
 * Counts existing Review cards scheduled per local `YYYY-MM-DD` over the next
 * year so Easy Days can break ties toward lighter review days.
 */
export async function fetchUpcomingReviewLoadByDate(
  userId: string,
  deckIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, number>> {
  const load = new Map<string, number>()
  if (deckIds.length === 0) return load

  const startIso = now.toISOString()
  const endIso = new Date(now.getTime() + 365 * 86_400_000).toISOString()
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, due, fsrs_state')
      .eq('user_id', userId)
      .in('deck_id', [...deckIds])
      .eq('suspended', false)
      .gte('due', startIso)
      .lte('due', endIso)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      if (readFsrsBucketKind(row.fsrs_state) !== 'review') continue
      const dueDate = new Date(String(row.due))
      if (Number.isNaN(dueDate.getTime())) continue
      const key = `${dueDate.getFullYear()}-${String(dueDate.getMonth() + 1).padStart(2, '0')}-${String(dueDate.getDate()).padStart(2, '0')}`
      load.set(key, (load.get(key) ?? 0) + 1)
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return load
}

export interface SaveCardReviewInput {
  userId: string
  cardId: string
  updatedCard: KiokuFsrsCard
  revlog: KiokuFsrsRevlog
  durationMs?: number
}

export async function saveCardReview(input: SaveCardReviewInput): Promise<string> {
  const nowIso = new Date().toISOString()

  const { error: cardError } = await supabase
    .from('cards')
    .update({
      fsrs_state: input.updatedCard,
      due: input.updatedCard.dueAt.toISOString(),
      buried_until: null,
      buried_until_date: null,
      updated_at: nowIso,
    })
    .eq('user_id', input.userId)
    .eq('id', input.cardId)

  if (cardError) {
    throw new Error(cardError.message)
  }

  const fsrsLogPayload =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? { ...input.revlog, duration_ms: Math.max(0, Math.round(input.durationMs)) }
      : input.revlog

  const { data: revlogRow, error: revlogError } = await supabase
    .from('revlog')
    .insert({
      user_id: input.userId,
      card_id: input.cardId,
      rating: input.revlog.rating,
      fsrs_log: fsrsLogPayload,
      reviewed_at: input.revlog.reviewTime.toISOString(),
    })
    .select('id')
    .single()

  if (revlogError || !revlogRow) {
    throw new Error(revlogError?.message ?? 'Failed to record review log.')
  }

  return String(revlogRow.id)
}

export interface UndoCardReviewInput {
  userId: string
  cardId: string
  restoredCard: KiokuFsrsCard
  revlogId: string
  unsuspend?: boolean
}

export async function undoCardReview(input: UndoCardReviewInput): Promise<void> {
  const updatePayload: Record<string, unknown> = {
    fsrs_state: input.restoredCard,
    due: input.restoredCard.dueAt.toISOString(),
    updated_at: new Date().toISOString(),
  }
  if (input.unsuspend) {
    updatePayload.suspended = false
  }

  const { error: cardError } = await supabase
    .from('cards')
    .update(updatePayload)
    .eq('user_id', input.userId)
    .eq('id', input.cardId)

  if (cardError) {
    throw new Error(cardError.message)
  }

  const { error: revlogError } = await supabase
    .from('revlog')
    .delete()
    .eq('user_id', input.userId)
    .eq('id', input.revlogId)

  if (revlogError) {
    throw new Error(revlogError.message)
  }
}

export async function buryCard(
  userId: string,
  cardId: string,
  buriedUntil: Date,
  studyDate: string = getStudyDayWindow().studyDate,
): Promise<void> {
  const { error } = await supabase
    .from('cards')
    .update({
      buried_until: buriedUntil.toISOString(),
      buried_until_date: studyDate,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', cardId)

  if (error) {
    throw new Error(error.message)
  }
}

/**
 * Buries eligible sibling cards sharing `noteId` (`id !== excludeCardId`) by setting
 * `buried_until_date = studyDate` according to the resolved preset's burying options.
 * Returns the IDs of cards that were buried so the live queue can remove them immediately.
 */
export async function burySiblingCards(
  userId: string,
  noteId: string,
  excludeCardId: string,
  studyDate: string,
  options: Pick<
    ResolvedDeckOptions,
    | 'bury_new_siblings'
    | 'bury_review_siblings'
    | 'bury_interday_learning_siblings'
  >,
  now: Date = new Date(),
): Promise<string[]> {
  if (
    !options.bury_new_siblings &&
    !options.bury_review_siblings &&
    !options.bury_interday_learning_siblings
  ) {
    return []
  }

  const { data, error } = await supabase
    .from('cards')
    .select('id, suspended, buried_until, buried_until_date, due, fsrs_state')
    .eq('user_id', userId)
    .eq('note_id', noteId)
    .neq('id', excludeCardId)
    .eq('suspended', false)

  if (error) {
    throw new Error(error.message)
  }

  const idsToBury: string[] = []
  for (const row of data ?? []) {
    const like: QueueCardLike = {
      due: typeof row.due === 'string' ? row.due : null,
      suspended: Boolean(row.suspended),
      buried_until: typeof row.buried_until === 'string' ? row.buried_until : null,
      buried_until_date:
        typeof row.buried_until_date === 'string' ? row.buried_until_date : null,
      fsrs_state: row.fsrs_state,
    }
    if (isCardBuried(like, now, studyDate)) continue

    const bucket = readFsrsBucketKind(like.fsrs_state)
    const shouldBury =
      (bucket === 'new' && options.bury_new_siblings) ||
      (bucket === 'review' && options.bury_review_siblings) ||
      (bucket === 'learn' &&
        options.bury_interday_learning_siblings &&
        isInterdayLearningCard(like, now))

    if (shouldBury) {
      idsToBury.push(String(row.id))
    }
  }

  if (idsToBury.length === 0) return []

  const { error: updateErr } = await supabase
    .from('cards')
    .update({
      buried_until_date: studyDate,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .in('id', idsToBury)

  if (updateErr) {
    throw new Error(updateErr.message)
  }

  return idsToBury
}

/**
 * Unburies all buried cards across a deck subtree (`buried_until_date = null, buried_until = null`).
 */
export async function unburyDeckSubtree(
  userId: string,
  deckIds: readonly string[],
): Promise<number> {
  const uniqueIds = Array.from(new Set(deckIds.filter(Boolean)))
  if (uniqueIds.length === 0) return 0

  const nowIso = new Date().toISOString()
  let unburiedCount = 0

  for (let i = 0; i < uniqueIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { data, error } = await supabase
      .from('cards')
      .update({
        buried_until_date: null,
        buried_until: null,
        updated_at: nowIso,
      })
      .eq('user_id', userId)
      .in('deck_id', chunk)
      .or('buried_until_date.not.is.null,buried_until.not.is.null')
      .select('id')

    if (error) {
      throw new Error(error.message)
    }
    unburiedCount += (data ?? []).length
  }

  return unburiedCount
}

/**
 * Appends `tag` to `notes.tags` (case-insensitive deduplicated), returning `true`
 * if the tag was newly added.
 */
export async function addTagToNote(
  userId: string,
  noteId: string,
  tag: string,
): Promise<boolean> {
  const cleanTag = tag.trim()
  if (!cleanTag) return false

  const { data, error } = await supabase
    .from('notes')
    .select('tags')
    .eq('user_id', userId)
    .eq('id', noteId)
    .single()

  if (error) {
    throw new Error(error.message)
  }

  const existing = normalizeTagsArray(data?.tags)
  if (existing.some((t) => t.toLowerCase() === cleanTag.toLowerCase())) {
    return false
  }

  const nextTags = [...existing, cleanTag]
  const { error: updateErr } = await supabase
    .from('notes')
    .update({ tags: nextTags })
    .eq('user_id', userId)
    .eq('id', noteId)

  if (updateErr) {
    throw new Error(updateErr.message)
  }

  return true
}

export async function removeTagFromNote(
  userId: string,
  noteId: string,
  tag: string,
): Promise<void> {
  const cleanTag = tag.trim().toLowerCase()
  if (!cleanTag) return

  const { data, error } = await supabase
    .from('notes')
    .select('tags')
    .eq('user_id', userId)
    .eq('id', noteId)
    .single()

  if (error) {
    throw new Error(error.message)
  }

  const existing = normalizeTagsArray(data?.tags)
  const nextTags = existing.filter((t) => t.toLowerCase() !== cleanTag)
  if (nextTags.length === existing.length) return

  const { error: updateErr } = await supabase
    .from('notes')
    .update({ tags: nextTags })
    .eq('user_id', userId)
    .eq('id', noteId)

  if (updateErr) {
    throw new Error(updateErr.message)
  }
}

export async function suspendCard(userId: string, cardId: string): Promise<void> {
  const { error } = await supabase
    .from('cards')
    .update({
      suspended: true,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', cardId)

  if (error) {
    throw new Error(error.message)
  }
}

// ---------------------------------------------------------------------------
// Global Undo snapshot & restore helpers (NO SQL schema changes)
// ---------------------------------------------------------------------------

export interface CardBuriedSnapshot {
  id: string
  buried_until: string | null
  buried_until_date: string | null
}

export interface CardSuspendedSnapshot {
  id: string
  suspended: boolean
}

export interface CardDeckSnapshot {
  id: string
  deck_id: string
}

export interface CardReviewRestoreSnapshot {
  cardId: string
  fsrs_state: KiokuFsrsCard
  due: string
  suspended: boolean
  buried_until: string | null
  buried_until_date: string | null
  revlogId: string
  noteId?: string
  addedLeechTag?: boolean
  buriedSiblingIds?: string[]
}

export interface NoteEditRestoreSnapshot {
  noteId: string
  previousFields: Record<string, string>
  previousTags: string[]
  addedCardIds: string[]
}

export interface DeletedNotesSnapshot {
  notes: Record<string, unknown>[]
  cards: Record<string, unknown>[]
  revlog: Record<string, unknown>[]
}

/**
 * Restores a card's exact pre-review row fields (`fsrs_state`, `due`,
 * `suspended`, `buried_until`, `buried_until_date`), deletes the inserted
 * `revlog` row, and reverses any leech tag or sibling burying performed during
 * the review.
 */
export async function restoreCardReviewSnapshot(
  userId: string,
  snapshot: CardReviewRestoreSnapshot,
): Promise<void> {
  const { error: cardError } = await supabase
    .from('cards')
    .update({
      fsrs_state: snapshot.fsrs_state,
      due: snapshot.due,
      suspended: snapshot.suspended,
      buried_until: snapshot.buried_until,
      buried_until_date: snapshot.buried_until_date,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', snapshot.cardId)

  if (cardError) {
    throw new Error(cardError.message)
  }

  const { error: revlogError } = await supabase
    .from('revlog')
    .delete()
    .eq('user_id', userId)
    .eq('id', snapshot.revlogId)

  if (revlogError) {
    throw new Error(revlogError.message)
  }

  if (snapshot.addedLeechTag && snapshot.noteId) {
    await removeTagFromNote(userId, snapshot.noteId, 'leech')
  }

  if (snapshot.buriedSiblingIds && snapshot.buriedSiblingIds.length > 0) {
    await bulkSetCardsBuriedUntil(userId, snapshot.buriedSiblingIds, null)
  }
}

/**
 * Fetches currently buried cards across a deck subtree so `unburyDeckSubtree`
 * can be cleanly undone.
 */
export async function fetchBuriedCardsInDecks(
  userId: string,
  deckIds: readonly string[],
): Promise<CardBuriedSnapshot[]> {
  const uniqueIds = Array.from(new Set(deckIds.filter(Boolean)))
  if (uniqueIds.length === 0) return []

  const snapshots: CardBuriedSnapshot[] = []
  for (let i = 0; i < uniqueIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { data, error } = await supabase
      .from('cards')
      .select('id, buried_until, buried_until_date')
      .eq('user_id', userId)
      .in('deck_id', chunk)
      .or('buried_until_date.not.is.null,buried_until.not.is.null')

    if (error) {
      throw new Error(error.message)
    }

    for (const row of data ?? []) {
      snapshots.push({
        id: String(row.id),
        buried_until:
          typeof row.buried_until === 'string' ? row.buried_until : null,
        buried_until_date:
          typeof row.buried_until_date === 'string'
            ? row.buried_until_date
            : null,
      })
    }
  }

  return snapshots
}

/**
 * Restores previous `buried_until` and `buried_until_date` fields for cards,
 * grouping identical values into batched updates.
 */
export async function restoreCardsBuriedSnapshots(
  userId: string,
  snapshots: readonly CardBuriedSnapshot[],
): Promise<void> {
  if (snapshots.length === 0) return

  const groups = new Map<
    string,
    { buried_until: string | null; buried_until_date: string | null; ids: string[] }
  >()

  for (const snap of snapshots) {
    const key = `${snap.buried_until ?? ''}|${snap.buried_until_date ?? ''}`
    const existing = groups.get(key)
    if (existing) {
      existing.ids.push(snap.id)
    } else {
      groups.set(key, {
        buried_until: snap.buried_until,
        buried_until_date: snap.buried_until_date,
        ids: [snap.id],
      })
    }
  }

  const nowIso = new Date().toISOString()
  for (const group of groups.values()) {
    for (let i = 0; i < group.ids.length; i += BULK_UPDATE_BATCH_SIZE) {
      const chunk = group.ids.slice(i, i + BULK_UPDATE_BATCH_SIZE)
      const { error } = await supabase
        .from('cards')
        .update({
          buried_until: group.buried_until,
          buried_until_date: group.buried_until_date,
          updated_at: nowIso,
        })
        .eq('user_id', userId)
        .in('id', chunk)

      if (error) {
        throw new Error(error.message)
      }
    }
  }
}

/**
 * Restores previous `suspended` flags for cards.
 */
export async function restoreCardsSuspendedSnapshots(
  userId: string,
  snapshots: readonly CardSuspendedSnapshot[],
): Promise<void> {
  if (snapshots.length === 0) return
  const toSuspend = snapshots.filter((s) => s.suspended).map((s) => s.id)
  const toUnsuspend = snapshots.filter((s) => !s.suspended).map((s) => s.id)

  if (toSuspend.length > 0) {
    await bulkSetCardsSuspended(userId, toSuspend, true)
  }
  if (toUnsuspend.length > 0) {
    await bulkSetCardsSuspended(userId, toUnsuspend, false)
  }
}

/**
 * Restores each card to its previous `deck_id`, batched per deck.
 */
export async function restoreCardsDeckSnapshots(
  userId: string,
  snapshots: readonly CardDeckSnapshot[],
): Promise<void> {
  if (snapshots.length === 0) return

  const byDeck = new Map<string, string[]>()
  for (const snap of snapshots) {
    const list = byDeck.get(snap.deck_id) ?? []
    list.push(snap.id)
    byDeck.set(snap.deck_id, list)
  }

  for (const [deckId, cardIds] of byDeck.entries()) {
    await bulkChangeCardsDeck(userId, cardIds, deckId)
  }
}

/**
 * Restores a note's previous `fields` and `tags`, and removes any newly
 * generated sibling cards created during the undone edit.
 */
export async function restoreNoteEditSnapshot(
  userId: string,
  snapshot: NoteEditRestoreSnapshot,
): Promise<void> {
  const { error: noteError } = await supabase
    .from('notes')
    .update({
      fields: snapshot.previousFields,
      tags: snapshot.previousTags,
    })
    .eq('user_id', userId)
    .eq('id', snapshot.noteId)

  if (noteError) {
    throw new Error(noteError.message)
  }

  if (snapshot.addedCardIds.length > 0) {
    for (
      let i = 0;
      i < snapshot.addedCardIds.length;
      i += BULK_UPDATE_BATCH_SIZE
    ) {
      const chunk = snapshot.addedCardIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
      const { error: delErr } = await supabase
        .from('cards')
        .delete()
        .eq('user_id', userId)
        .in('id', chunk)
      if (delErr) {
        throw new Error(delErr.message)
      }
    }
  }
}

/**
 * Counts how many cards belong to a specific note (for Delete Note confirmation).
 */
export async function countCardsForNote(
  userId: string,
  noteId: string,
): Promise<number> {
  const { count, error } = await supabase
    .from('cards')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('note_id', noteId)

  if (error) {
    throw new Error(error.message)
  }
  return count ?? 0
}

/**
 * Queries full `notes`, child `cards`, and `revlog` rows BEFORE deleting notes
 * so a Delete Note action can be completely restored with exact original IDs
 * and columns (preserving `ord`, `deck_id`, FSRS state, and review history).
 */
export async function snapshotNotesForDeletion(
  userId: string,
  noteIds: readonly string[],
): Promise<DeletedNotesSnapshot> {
  const uniqueNoteIds = Array.from(new Set(noteIds.filter(Boolean)))
  if (uniqueNoteIds.length === 0) {
    return { notes: [], cards: [], revlog: [] }
  }

  const notes: Record<string, unknown>[] = []
  const cards: Record<string, unknown>[] = []
  const revlog: Record<string, unknown>[] = []

  for (let i = 0; i < uniqueNoteIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueNoteIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { data, error } = await supabase
      .from('notes')
      .select('*')
      .eq('user_id', userId)
      .in('id', chunk)
    if (error) throw new Error(error.message)
    for (const row of data ?? []) {
      notes.push(row as Record<string, unknown>)
    }
  }

  for (let i = 0; i < uniqueNoteIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueNoteIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { data, error } = await supabase
      .from('cards')
      .select('*')
      .eq('user_id', userId)
      .in('note_id', chunk)
    if (error) throw new Error(error.message)
    for (const row of data ?? []) {
      cards.push(row as Record<string, unknown>)
    }
  }

  const cardIds = cards
    .map((c) => (typeof c.id === 'string' ? c.id : ''))
    .filter(Boolean)

  for (let i = 0; i < cardIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = cardIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    let offset = 0
    while (true) {
      const { data, error } = await supabase
        .from('revlog')
        .select('*')
        .eq('user_id', userId)
        .in('card_id', chunk)
        .order('id', { ascending: true })
        .range(offset, offset + PAGE_SIZE - 1)
      if (error) throw new Error(error.message)
      const batch = data ?? []
      for (const row of batch) {
        revlog.push(row as Record<string, unknown>)
      }
      if (batch.length < PAGE_SIZE) break
      offset += PAGE_SIZE
    }
  }

  return { notes, cards, revlog }
}

/**
 * Re-inserts snapshotted `notes`, `cards`, and `revlog` rows in FK-safe order
 * with their exact original IDs and columns. Uses `upsert` on `id` so `revlog`
 * restores cleanly whether FK deletion cascaded or set `card_id = NULL`.
 */
export async function restoreDeletedNotesSnapshot(
  userId: string,
  snapshot: DeletedNotesSnapshot,
): Promise<void> {
  if (snapshot.notes.length > 0) {
    for (
      let i = 0;
      i < snapshot.notes.length;
      i += IMPORT_INSERT_BATCH_SIZE
    ) {
      const chunk = snapshot.notes
        .slice(i, i + IMPORT_INSERT_BATCH_SIZE)
        .map((row) => ({ ...row, user_id: userId }))
      const { error } = await supabase
        .from('notes')
        .upsert(chunk, { onConflict: 'id' })
      if (error) throw new Error(error.message)
    }
  }

  if (snapshot.cards.length > 0) {
    for (
      let i = 0;
      i < snapshot.cards.length;
      i += IMPORT_INSERT_BATCH_SIZE
    ) {
      const chunk = snapshot.cards
        .slice(i, i + IMPORT_INSERT_BATCH_SIZE)
        .map((row) => ({ ...row, user_id: userId }))
      const { error } = await supabase
        .from('cards')
        .upsert(chunk, { onConflict: 'id' })
      if (error) throw new Error(error.message)
    }
  }

  if (snapshot.revlog.length > 0) {
    for (
      let i = 0;
      i < snapshot.revlog.length;
      i += IMPORT_INSERT_BATCH_SIZE
    ) {
      const chunk = snapshot.revlog
        .slice(i, i + IMPORT_INSERT_BATCH_SIZE)
        .map((row) => ({ ...row, user_id: userId }))
      const { error } = await supabase
        .from('revlog')
        .upsert(chunk, { onConflict: 'id' })
      if (error) throw new Error(error.message)
    }
  }
}

export type DuplicatePolicy = 'skip' | 'update' | 'allow'

export interface ImportNotesBatchInput {
  userId: string
  deckId: string
  noteType: NoteType
  mappedRows: Record<string, string>[]
  duplicatePolicy: DuplicatePolicy
  allDecks?: readonly Pick<Deck, 'id' | 'name'>[]
}

export interface ImportNotesResult {
  added: number
  updated: number
  skipped: number
}

async function fetchExistingNoteKeyMap(
  userId: string,
  noteTypeId: string,
  firstFieldName: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('notes')
      .select('id, fields')
      .eq('user_id', userId)
      .eq('note_type_id', noteTypeId)
      .order('created_at', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      const normalized = normalizeNoteFields(row.fields)
      const key = (normalized[firstFieldName] ?? '').trim()
      if (key && !map.has(key)) {
        map.set(key, String(row.id))
      }
    }

    if (batch.length < PAGE_SIZE) {
      break
    }
    offset += PAGE_SIZE
  }

  return map
}

/**
 * Batch-imports mapped note rows into `notes` (linked ONLY to `note_type_id`)
 * and initializes all valid `cards` per note via `computeExpectedCardOrds`
 * (routing overridden Card Types to `deck_override_id`).
 */
export async function importNotesBatch(
  input: ImportNotesBatchInput,
): Promise<ImportNotesResult> {
  const firstFieldName = input.noteType.fields[0] ?? ''
  const existingByKey =
    firstFieldName && input.duplicatePolicy !== 'allow'
      ? await fetchExistingNoteKeyMap(
          input.userId,
          input.noteType.id,
          firstFieldName,
        )
      : new Map<string, string>()

  const validDeckIds = new Set(
    (input.allDecks ?? [{ id: input.deckId, name: '' }]).map((d) => d.id),
  )
  validDeckIds.add(input.deckId)

  const toInsert: Array<{ fields: Record<string, string>; ords: number[] }> = []
  const toUpdate = new Map<string, Record<string, string>>()
  const seenInsertKeys = new Set<string>()
  let skipped = 0

  for (const rowFields of input.mappedRows) {
    const fullFields: Record<string, string> = {}
    let hasContent = false
    for (const fieldName of input.noteType.fields) {
      const val = rowFields[fieldName] ?? ''
      fullFields[fieldName] = val
      if (val.trim().length > 0) {
        hasContent = true
      }
    }

    if (!hasContent) {
      skipped += 1
      continue
    }

    const expectedOrds = computeExpectedCardOrds(input.noteType, fullFields)
    if (expectedOrds.length === 0) {
      skipped += 1
      continue
    }

    const key = firstFieldName ? (fullFields[firstFieldName] ?? '').trim() : ''

    if (input.duplicatePolicy === 'skip' && key) {
      if (existingByKey.has(key) || seenInsertKeys.has(key)) {
        skipped += 1
        continue
      }
      seenInsertKeys.add(key)
      toInsert.push({ fields: fullFields, ords: expectedOrds })
      continue
    }

    if (input.duplicatePolicy === 'update' && key) {
      const existingNoteId = existingByKey.get(key)
      if (existingNoteId) {
        toUpdate.set(existingNoteId, fullFields)
        continue
      }
      if (seenInsertKeys.has(key)) {
        const existingIdx = toInsert.findIndex(
          (item) => (item.fields[firstFieldName] ?? '').trim() === key,
        )
        if (existingIdx !== -1) {
          toInsert[existingIdx] = { fields: fullFields, ords: expectedOrds }
          continue
        }
      }
      seenInsertKeys.add(key)
      toInsert.push({ fields: fullFields, ords: expectedOrds })
      continue
    }

    toInsert.push({ fields: fullFields, ords: expectedOrds })
  }

  let added = 0
  if (toInsert.length > 0) {
    const [scheduler, insertionOrderByDeck] = await Promise.all([
      getFsrsScheduler(),
      buildDeckInsertionOrderMap(
        input.userId,
        input.allDecks ?? [{ id: input.deckId, name: '' }],
      ),
    ])

    // Assign strictly increasing timestamps (<= now) in exact file order so
    // Postgres batch INSERT never gives multiple imported notes identical created_at.
    const baseMs = Date.now() - toInsert.length

    for (let i = 0; i < toInsert.length; i += IMPORT_INSERT_BATCH_SIZE) {
      const batch = toInsert.slice(i, i + IMPORT_INSERT_BATCH_SIZE)
      const batchTimestamps = batch.map((_, idx) => {
        const dt = new Date(baseMs + i + idx)
        return { date: dt, iso: dt.toISOString() }
      })

      const { data: insertedNotes, error: notesError } = await supabase
        .from('notes')
        .insert(
          batch.map((item, idx) => ({
            user_id: input.userId,
            note_type_id: input.noteType.id,
            fields: item.fields,
            tags: [],
            created_at: batchTimestamps[idx].iso,
          })),
        )
        .select('id')

      if (notesError || !insertedNotes) {
        throw new Error(notesError?.message ?? 'Failed to insert imported notes.')
      }

      const insertedIds = insertedNotes.map((row) => String(row.id))
      const cardRows: Array<{
        user_id: string
        note_id: string
        deck_id: string
        ord: number
        fsrs_state: KiokuFsrsCard
        due: string
        created_at: string
      }> = []

      for (let idx = 0; idx < insertedIds.length; idx += 1) {
        const noteId = insertedIds[idx]
        const ords = batch[idx]?.ords ?? [0]
        const { date: noteDate, iso: noteIso } = batchTimestamps[idx]
        for (const ord of ords) {
          const tpl = getCardTemplateForOrd(input.noteType, ord)
          const { deckId } = resolveCardDeckId(tpl, input.deckId, validDeckIds)
          const insertionOrder = insertionOrderByDeck.get(deckId)
          const dueIso =
            insertionOrder === 'random'
              ? computeNewCardDueIso(noteDate, 'random')
              : noteIso
          cardRows.push({
            user_id: input.userId,
            note_id: noteId,
            deck_id: deckId,
            ord,
            fsrs_state: scheduler.newCard({ now: noteDate }),
            due: dueIso,
            created_at: noteIso,
          })
        }
      }

      const { error: cardsError } = await supabase.from('cards').insert(cardRows)
      if (cardsError) {
        await supabase
          .from('notes')
          .delete()
          .eq('user_id', input.userId)
          .in('id', insertedIds)
        throw new Error(cardsError.message)
      }

      added += insertedIds.length
    }
  }

  let updated = 0
  const updateEntries = Array.from(toUpdate.entries())
  for (let i = 0; i < updateEntries.length; i += IMPORT_UPDATE_CONCURRENCY) {
    const chunk = updateEntries.slice(i, i + IMPORT_UPDATE_CONCURRENCY)
    const results = await Promise.all(
      chunk.map(([noteId, fields]) =>
        supabase
          .from('notes')
          .update({ fields })
          .eq('user_id', input.userId)
          .eq('id', noteId),
      ),
    )

    const failed = results.find((res) => res.error)
    if (failed?.error) {
      throw new Error(failed.error.message)
    }

    updated += chunk.length
  }

  return { added, updated, skipped }
}

/**
 * Returns the distinct `note_type_id` values present in `All Decks` or a deck subtree.
 */
export async function fetchNoteTypeIdsInScope(
  userId: string,
  deckId: string | 'all',
  allDecks?: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<string[]> {
  const ids = new Set<string>()
  let offset = 0

  if (deckId === 'all') {
    while (true) {
      const { data, error } = await supabase
        .from('notes')
        .select('note_type_id')
        .eq('user_id', userId)
        .range(offset, offset + PAGE_SIZE - 1)

      if (error) {
        throw new Error(error.message)
      }

      const batch = data ?? []
      for (const row of batch) {
        if (row.note_type_id) ids.add(String(row.note_type_id))
      }

      if (batch.length < PAGE_SIZE) break
      offset += PAGE_SIZE
    }

    return Array.from(ids)
  }

  const targetDeck = allDecks?.find((d) => d.id === deckId)
  const deckIds =
    targetDeck && allDecks
      ? getSubtreeDeckIds(targetDeck, allDecks)
      : [deckId]

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('notes!inner(note_type_id)')
      .eq('user_id', userId)
      .in('deck_id', deckIds)
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const rawRow of batch) {
      const row = rawRow as Record<string, unknown>
      const noteRel = unwrapSingleRelation(
        row.notes as Record<string, unknown> | Record<string, unknown>[] | null,
      )
      if (noteRel?.note_type_id) {
        ids.add(String(noteRel.note_type_id))
      }
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return Array.from(ids)
}

/**
 * Fetches notes for Export matching the selected scope (`All Decks` or a deck subtree)
 * and `noteTypeId`, deduplicated by `note_id`.
 */
export async function fetchExportableNotes(
  userId: string,
  deckId: string | 'all',
  noteTypeId: string,
  allDecks?: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<Note[]> {
  const byId = new Map<string, Note>()
  let offset = 0

  if (deckId === 'all') {
    while (true) {
      const { data, error } = await supabase
        .from('notes')
        .select('id, user_id, note_type_id, fields, tags, created_at')
        .eq('user_id', userId)
        .eq('note_type_id', noteTypeId)
        .order('created_at', { ascending: true })
        .range(offset, offset + PAGE_SIZE - 1)

      if (error) {
        throw new Error(error.message)
      }

      const batch = data ?? []
      for (const row of batch) {
        const id = String(row.id)
        if (!byId.has(id)) {
          byId.set(id, {
            id,
            user_id: String(row.user_id),
            note_type_id: String(row.note_type_id),
            fields: normalizeNoteFields(row.fields),
            tags: normalizeTagsArray(row.tags),
            created_at: typeof row.created_at === 'string' ? row.created_at : '',
          })
        }
      }

      if (batch.length < PAGE_SIZE) break
      offset += PAGE_SIZE
    }

    return Array.from(byId.values())
  }

  const targetDeck = allDecks?.find((d) => d.id === deckId)
  const deckIds =
    targetDeck && allDecks
      ? getSubtreeDeckIds(targetDeck, allDecks)
      : [deckId]

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, notes!inner(id, user_id, note_type_id, fields, tags, created_at)')
      .eq('user_id', userId)
      .in('deck_id', deckIds)
      .eq('notes.note_type_id', noteTypeId)
      .order('created_at', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const rawRow of batch) {
      const row = rawRow as Record<string, unknown>
      const noteRel = unwrapSingleRelation(
        row.notes as Record<string, unknown> | Record<string, unknown>[] | null,
      )
      if (!noteRel) continue

      const id = String(noteRel.id)
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          user_id: String(noteRel.user_id),
          note_type_id: String(noteRel.note_type_id),
          fields: normalizeNoteFields(noteRel.fields),
          tags: normalizeTagsArray(noteRel.tags),
          created_at: typeof noteRel.created_at === 'string' ? noteRel.created_at : '',
        })
      }
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return Array.from(byId.values())
}
