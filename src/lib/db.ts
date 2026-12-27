import { getNextFourAmLocal } from './cardRenderer'
import { createNewFsrsCard, getFsrsScheduler, hydrateFsrsCard } from './fsrs'
import { classifyCardQueue, computeQueueCounts, type QueueCardLike } from './queueCounts'
import { supabase } from './supabase'
import type {
  CardWithNote,
  Deck,
  DeckWithCounts,
  KiokuFsrsCard,
  KiokuFsrsRevlog,
  Note,
  NoteType,
  StudyCard,
} from '../types/kioku'

export const DEFAULT_BASIC_NOTE_TYPE = {
  name: 'Basic',
  fields: ['Front', 'Back'],
  front_template: '{{Front}}',
  back_template: '{{FrontSide}}\n<hr id="answer">\n{{Back}}',
  css: `.card {
  font-family: 'Noto Sans JP', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 20px;
  line-height: 1.6;
  text-align: center;
  color: var(--text);
  background-color: var(--surface);
  padding: 24px;
}

hr#answer {
  border: none;
  border-top: 1px solid var(--border);
  margin: 20px 0;
}`,
} as const

const defaultNoteTypeBootstrapInFlight = new Map<string, Promise<NoteType[]>>()

function normalizeFieldsArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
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

function normalizeNoteType(row: Record<string, unknown>): NoteType {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    name: String(row.name),
    fields: normalizeFieldsArray(row.fields),
    front_template: typeof row.front_template === 'string' ? row.front_template : '',
    back_template: typeof row.back_template === 'string' ? row.back_template : '',
    css: typeof row.css === 'string' ? row.css : '',
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
  }
}

function unwrapSingleRelation<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

export async function fetchDecksWithCounts(userId: string): Promise<DeckWithCounts[]> {
  const [decksRes, cardsRes] = await Promise.all([
    supabase
      .from('decks')
      .select('id, user_id, name, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: true }),
    supabase
      .from('cards')
      .select('id, deck_id, due, suspended, buried_until, fsrs_state')
      .eq('user_id', userId),
  ])

  if (decksRes.error) {
    throw new Error(decksRes.error.message)
  }
  if (cardsRes.error) {
    throw new Error(cardsRes.error.message)
  }

  const now = new Date()
  const cardsByDeck = new Map<string, QueueCardLike[]>()

  for (const card of cardsRes.data ?? []) {
    const deckId = String(card.deck_id)
    const list = cardsByDeck.get(deckId) ?? []
    list.push({
      due: typeof card.due === 'string' ? card.due : null,
      suspended: Boolean(card.suspended),
      buried_until: typeof card.buried_until === 'string' ? card.buried_until : null,
      fsrs_state: card.fsrs_state,
    })
    cardsByDeck.set(deckId, list)
  }

  return (decksRes.data ?? []).map((deck) => {
    const deckCards = cardsByDeck.get(String(deck.id)) ?? []
    return {
      ...(deck as Deck),
      queueCounts: computeQueueCounts(deckCards, now),
      totalCount: deckCards.length,
    }
  })
}

export async function createDeck(userId: string, name: string): Promise<Deck> {
  const trimmed = name.trim()
  if (!trimmed) {
    throw new Error('Deck name cannot be empty.')
  }

  const { data, error } = await supabase
    .from('decks')
    .insert({ user_id: userId, name: trimmed })
    .select('id, user_id, name, created_at')
    .single()

  if (error) {
    throw new Error(error.message)
  }

  return data as Deck
}

export async function fetchNoteTypes(userId: string): Promise<NoteType[]> {
  const { data, error } = await supabase
    .from('note_types')
    .select('id, user_id, name, fields, front_template, back_template, css, created_at')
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

    const { data, error } = await supabase
      .from('note_types')
      .insert({
        user_id: userId,
        name: DEFAULT_BASIC_NOTE_TYPE.name,
        fields: [...DEFAULT_BASIC_NOTE_TYPE.fields],
        front_template: DEFAULT_BASIC_NOTE_TYPE.front_template,
        back_template: DEFAULT_BASIC_NOTE_TYPE.back_template,
        css: DEFAULT_BASIC_NOTE_TYPE.css,
      })
      .select('id, user_id, name, fields, front_template, back_template, css, created_at')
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
  fields: string[]
  front_template: string
  back_template: string
  css: string
}

export async function createNoteType(
  userId: string,
  input: NoteTypeInput,
): Promise<NoteType> {
  const { data, error } = await supabase
    .from('note_types')
    .insert({
      user_id: userId,
      name: input.name.trim(),
      fields: input.fields,
      front_template: input.front_template,
      back_template: input.back_template,
      css: input.css,
    })
    .select('id, user_id, name, fields, front_template, back_template, css, created_at')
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
  const { data, error } = await supabase
    .from('note_types')
    .update({
      name: input.name.trim(),
      fields: input.fields,
      front_template: input.front_template,
      back_template: input.back_template,
      css: input.css,
    })
    .eq('user_id', userId)
    .eq('id', noteTypeId)
    .select('id, user_id, name, fields, front_template, back_template, css, created_at')
    .single()

  if (error) {
    throw new Error(error.message)
  }

  return normalizeNoteType(data as Record<string, unknown>)
}

export interface CreateNoteWithCardInput {
  userId: string
  noteTypeId: string
  deckId: string
  fields: Record<string, string>
}

/**
 * Strictly follows Anki data architecture:
 * 1. Inserts 1 row into `notes` linked ONLY to `note_type_id` (never `deck_id`).
 * 2. Inserts 1 row into `cards` linked to `note_id` and `deck_id`, with `fsrs_state`
 *    initialized via `scheduler.newCard({ now })` and `due` set to `now`.
 */
export async function createNoteWithCard(input: CreateNoteWithCardInput): Promise<{
  noteId: string
  cardId: string
}> {
  const now = new Date()
  const fsrsState = await createNewFsrsCard(now)

  const { data: noteRow, error: noteError } = await supabase
    .from('notes')
    .insert({
      user_id: input.userId,
      note_type_id: input.noteTypeId,
      fields: input.fields,
    })
    .select('id')
    .single()

  if (noteError || !noteRow) {
    throw new Error(noteError?.message ?? 'Failed to save note.')
  }

  const noteId = String(noteRow.id)

  const { data: cardRow, error: cardError } = await supabase
    .from('cards')
    .insert({
      user_id: input.userId,
      note_id: noteId,
      deck_id: input.deckId,
      fsrs_state: fsrsState,
      due: now.toISOString(),
    })
    .select('id')
    .single()

  if (cardError || !cardRow) {
    // Clean up orphaned note if card creation failed
    await supabase.from('notes').delete().eq('user_id', input.userId).eq('id', noteId)
    throw new Error(cardError?.message ?? 'Failed to create card for note.')
  }

  return {
    noteId,
    cardId: String(cardRow.id),
  }
}

export interface UpdateNoteAndCardInput {
  userId: string
  noteId: string
  cardId: string
  noteTypeId: string
  deckId: string
  fields: Record<string, string>
}

export async function updateNoteAndCardDeck(input: UpdateNoteAndCardInput): Promise<void> {
  const { error: noteError } = await supabase
    .from('notes')
    .update({
      note_type_id: input.noteTypeId,
      fields: input.fields,
    })
    .eq('user_id', input.userId)
    .eq('id', input.noteId)

  if (noteError) {
    throw new Error(noteError.message)
  }

  const { error: cardError } = await supabase
    .from('cards')
    .update({
      deck_id: input.deckId,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', input.userId)
    .eq('id', input.cardId)

  if (cardError) {
    throw new Error(cardError.message)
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
  const results: CardWithNote[] = []
  let offset = 0

  while (true) {
    let query = supabase
      .from('cards')
      .select(
        `
        id, user_id, note_id, deck_id, fsrs_state, due, suspended, buried_until, created_at,
        notes!inner (
          id, user_id, note_type_id, fields, created_at
        )
      `,
      )
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1)

    if (deckId !== 'all') {
      query = query.eq('deck_id', deckId)
    }

    const { data, error } = await query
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

      const note: Note = {
        id: String(noteRaw.id),
        user_id: String(noteRaw.user_id),
        note_type_id: String(noteRaw.note_type_id),
        fields: normalizeNoteFields(noteRaw.fields),
        created_at: typeof noteRaw.created_at === 'string' ? noteRaw.created_at : '',
      }

      const noteType = noteTypesById.get(note.note_type_id)
      const cardDeckId = String(row.deck_id)

      results.push({
        id: String(row.id),
        user_id: String(row.user_id),
        note_id: String(row.note_id),
        deck_id: cardDeckId,
        fsrs_state: hydrateFsrsCard(row.fsrs_state),
        due: String(row.due),
        suspended: Boolean(row.suspended),
        buried_until: typeof row.buried_until === 'string' ? row.buried_until : null,
        created_at: typeof row.created_at === 'string' ? row.created_at : '',
        note,
        deckName: decksById.get(cardDeckId) ?? 'Unknown Deck',
        noteTypeName: noteType?.name ?? 'Unknown Type',
        noteTypeFields: noteType?.fields ?? Object.keys(note.fields),
      })
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return results
}

const BULK_UPDATE_BATCH_SIZE = 100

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

  for (let i = 0; i < uniqueIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    const { error } = await supabase
      .from('cards')
      .update({ buried_until: buriedValue, updated_at: nowIso })
      .eq('user_id', userId)
      .in('id', chunk)

    if (error) {
      throw new Error(error.message)
    }
  }
}

/**
 * Queries actionable cards in the selected deck where `suspended` is false and
 * (`buried_until` is null or `buried_until <= now`), ordered by `due` ascending,
 * joined with their `notes` and `note_types`.
 * Includes New cards, Learning/Relearning cards due before next 4:00 AM local,
 * and Review cards with `due <= now`.
 */
export async function fetchDueStudyCards(
  userId: string,
  deckId: string,
): Promise<StudyCard[]> {
  const now = new Date()
  const nowIso = now.toISOString()
  const nextRolloverIso = getNextFourAmLocal(now).toISOString()

  const { data, error } = await supabase
    .from('cards')
    .select(
      `
      id, user_id, note_id, deck_id, fsrs_state, due, suspended, buried_until, created_at,
      notes!inner (
        id, user_id, note_type_id, fields, created_at,
        note_types!inner (
          id, user_id, name, fields, front_template, back_template, css, created_at
        )
      )
    `,
    )
    .eq('user_id', userId)
    .eq('deck_id', deckId)
    .eq('suspended', false)
    .or(`buried_until.is.null,buried_until.lte.${nowIso}`)
    .lt('due', nextRolloverIso)
    .order('due', { ascending: true })

  if (error) {
    throw new Error(error.message)
  }

  const studyCards: StudyCard[] = []

  for (const rawRow of data ?? []) {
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
      created_at: typeof noteRaw.created_at === 'string' ? noteRaw.created_at : '',
    }

    const noteType = normalizeNoteType(noteTypeRaw)
    const hydratedFsrs = hydrateFsrsCard(row.fsrs_state)
    const candidate: StudyCard = {
      id: String(row.id),
      user_id: String(row.user_id),
      note_id: String(row.note_id),
      deck_id: String(row.deck_id),
      fsrs_state: hydratedFsrs,
      due: String(row.due),
      suspended: Boolean(row.suspended),
      buried_until: typeof row.buried_until === 'string' ? row.buried_until : null,
      created_at: typeof row.created_at === 'string' ? row.created_at : '',
      note,
      noteType,
    }

    if (classifyCardQueue(candidate, now) !== null) {
      studyCards.push(candidate)
    }
  }

  return studyCards
}

export interface SaveCardReviewInput {
  userId: string
  cardId: string
  updatedCard: KiokuFsrsCard
  revlog: KiokuFsrsRevlog
}

/**
 * Updates `cards` (`due`, `fsrs_state`, `buried_until`, `updated_at`) and appends
 * a row into `revlog` (`card_id`, `rating`, `fsrs_log`, `reviewed_at`),
 * returning the newly inserted `revlog` row ID for Undo.
 */
export async function saveCardReview(input: SaveCardReviewInput): Promise<string> {
  const nowIso = new Date().toISOString()

  const { error: cardError } = await supabase
    .from('cards')
    .update({
      fsrs_state: input.updatedCard,
      due: input.updatedCard.dueAt.toISOString(),
      buried_until: null,
      updated_at: nowIso,
    })
    .eq('user_id', input.userId)
    .eq('id', input.cardId)

  if (cardError) {
    throw new Error(cardError.message)
  }

  const { data: revlogRow, error: revlogError } = await supabase
    .from('revlog')
    .insert({
      user_id: input.userId,
      card_id: input.cardId,
      rating: input.revlog.rating,
      fsrs_log: input.revlog,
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
}

/**
 * Restores the rolled-back card state in `cards` (`due`, `fsrs_state`, `updated_at`)
 * and deletes the single undone `revlog` row (the sole permitted deletion on `revlog`
 * per PROJECT_RULES.md).
 */
export async function undoCardReview(input: UndoCardReviewInput): Promise<void> {
  const { error: cardError } = await supabase
    .from('cards')
    .update({
      fsrs_state: input.restoredCard,
      due: input.restoredCard.dueAt.toISOString(),
      updated_at: new Date().toISOString(),
    })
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
): Promise<void> {
  const { error } = await supabase
    .from('cards')
    .update({
      buried_until: buriedUntil.toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', cardId)

  if (error) {
    throw new Error(error.message)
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

export type DuplicatePolicy = 'skip' | 'update' | 'allow'

export interface ImportNotesBatchInput {
  userId: string
  deckId: string
  noteType: NoteType
  mappedRows: Record<string, string>[]
  duplicatePolicy: DuplicatePolicy
}

export interface ImportNotesResult {
  added: number
  updated: number
  skipped: number
}

const IMPORT_INSERT_BATCH_SIZE = 100
const IMPORT_UPDATE_CONCURRENCY = 20
const PAGE_SIZE = 1000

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
 * and initializes matching `cards` rows with `ts-fsrs` `scheduler.newCard({ now })`
 * in batches of 100, respecting Skip / Update / Import anyway duplicate policies.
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

  const toInsert: Record<string, string>[] = []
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

    const key = firstFieldName ? (fullFields[firstFieldName] ?? '').trim() : ''

    if (input.duplicatePolicy === 'skip' && key) {
      if (existingByKey.has(key) || seenInsertKeys.has(key)) {
        skipped += 1
        continue
      }
      seenInsertKeys.add(key)
      toInsert.push(fullFields)
      continue
    }

    if (input.duplicatePolicy === 'update' && key) {
      const existingNoteId = existingByKey.get(key)
      if (existingNoteId) {
        toUpdate.set(existingNoteId, fullFields)
        continue
      }
      if (seenInsertKeys.has(key)) {
        // Later row with same key in the same import overwrites the queued insert
        const existingIdx = toInsert.findIndex(
          (item) => (item[firstFieldName] ?? '').trim() === key,
        )
        if (existingIdx !== -1) {
          toInsert[existingIdx] = fullFields
          continue
        }
      }
      seenInsertKeys.add(key)
      toInsert.push(fullFields)
      continue
    }

    toInsert.push(fullFields)
  }

  let added = 0
  if (toInsert.length > 0) {
    const scheduler = await getFsrsScheduler()

    for (let i = 0; i < toInsert.length; i += IMPORT_INSERT_BATCH_SIZE) {
      const batch = toInsert.slice(i, i + IMPORT_INSERT_BATCH_SIZE)
      const now = new Date()
      const nowIso = now.toISOString()

      const { data: insertedNotes, error: notesError } = await supabase
        .from('notes')
        .insert(
          batch.map((fields) => ({
            user_id: input.userId,
            note_type_id: input.noteType.id,
            fields,
          })),
        )
        .select('id')

      if (notesError || !insertedNotes) {
        throw new Error(notesError?.message ?? 'Failed to insert imported notes.')
      }

      const insertedIds = insertedNotes.map((row) => String(row.id))
      const cardRows = insertedIds.map((noteId) => ({
        user_id: input.userId,
        note_id: noteId,
        deck_id: input.deckId,
        fsrs_state: scheduler.newCard({ now }),
        due: nowIso,
      }))

      const { error: cardsError } = await supabase.from('cards').insert(cardRows)
      if (cardsError) {
        // Clean up orphaned notes from this failed batch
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
 * Returns the distinct `note_type_id` values present in `All Decks` or a specific deck.
 */
export async function fetchNoteTypeIdsInScope(
  userId: string,
  deckId: string | 'all',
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

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('notes!inner(note_type_id)')
      .eq('user_id', userId)
      .eq('deck_id', deckId)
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
 * Fetches notes for Export matching the selected scope (`All Decks` or a deck)
 * and `noteTypeId`, deduplicated by `note_id`.
 */
export async function fetchExportableNotes(
  userId: string,
  deckId: string | 'all',
  noteTypeId: string,
): Promise<Note[]> {
  const byId = new Map<string, Note>()
  let offset = 0

  if (deckId === 'all') {
    while (true) {
      const { data, error } = await supabase
        .from('notes')
        .select('id, user_id, note_type_id, fields, created_at')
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
            created_at: typeof row.created_at === 'string' ? row.created_at : '',
          })
        }
      }

      if (batch.length < PAGE_SIZE) break
      offset += PAGE_SIZE
    }

    return Array.from(byId.values())
  }

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, notes!inner(id, user_id, note_type_id, fields, created_at)')
      .eq('user_id', userId)
      .eq('deck_id', deckId)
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
          created_at: typeof noteRel.created_at === 'string' ? noteRel.created_at : '',
        })
      }
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return Array.from(byId.values())
}
