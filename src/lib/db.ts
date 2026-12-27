import { createNewFsrsCard, hydrateFsrsCard } from './fsrs'
import { supabase } from './supabase'
import type {
  CardWithNote,
  Deck,
  DeckWithCounts,
  Note,
  NoteType,
} from '../types/kioku'

export const DEFAULT_BASIC_NOTE_TYPE = {
  name: 'Basic',
  fields: ['Front', 'Back'],
  front_template: '{{Front}}',
  back_template: '{{FrontSide}}\n<hr id="answer">\n{{Back}}',
  css: `.card {
  font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 20px;
  line-height: 1.5;
  text-align: center;
  color: #0f172a;
  background-color: #ffffff;
  padding: 24px;
}

hr#answer {
  border: none;
  border-top: 1px solid #e2e8f0;
  margin: 16px 0;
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

export async function fetchDecksWithCounts(userId: string): Promise<DeckWithCounts[]> {
  const [decksRes, cardsRes] = await Promise.all([
    supabase
      .from('decks')
      .select('id, user_id, name, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: true }),
    supabase
      .from('cards')
      .select('id, deck_id, due')
      .eq('user_id', userId),
  ])

  if (decksRes.error) {
    throw new Error(decksRes.error.message)
  }
  if (cardsRes.error) {
    throw new Error(cardsRes.error.message)
  }

  const nowMs = Date.now()
  const countsByDeck = new Map<string, { dueCount: number; totalCount: number }>()

  for (const card of cardsRes.data ?? []) {
    const deckId = String(card.deck_id)
    const entry = countsByDeck.get(deckId) ?? { dueCount: 0, totalCount: 0 }
    entry.totalCount += 1

    const dueMs = new Date(String(card.due)).getTime()
    if (!Number.isNaN(dueMs) && dueMs <= nowMs) {
      entry.dueCount += 1
    }

    countsByDeck.set(deckId, entry)
  }

  return (decksRes.data ?? []).map((deck) => {
    const counts = countsByDeck.get(String(deck.id)) ?? { dueCount: 0, totalCount: 0 }
    return {
      ...(deck as Deck),
      dueCount: counts.dueCount,
      totalCount: counts.totalCount,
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

export async function deleteDeck(userId: string, deckId: string): Promise<void> {
  // Delete cards belonging to the deck first so deletion succeeds even without ON DELETE CASCADE
  const { error: cardsError } = await supabase
    .from('cards')
    .delete()
    .eq('user_id', userId)
    .eq('deck_id', deckId)

  if (cardsError) {
    throw new Error(cardsError.message)
  }

  const { error: deckError } = await supabase
    .from('decks')
    .delete()
    .eq('user_id', userId)
    .eq('id', deckId)

  if (deckError) {
    throw new Error(deckError.message)
  }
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

export async function deleteNoteType(userId: string, noteTypeId: string): Promise<void> {
  const { error } = await supabase
    .from('note_types')
    .delete()
    .eq('user_id', userId)
    .eq('id', noteTypeId)

  if (error) {
    throw new Error(error.message)
  }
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
    })
    .eq('user_id', input.userId)
    .eq('id', input.cardId)

  if (cardError) {
    throw new Error(cardError.message)
  }
}

export async function fetchDeckCardsWithNotes(
  userId: string,
  deckId: string,
  noteTypes: NoteType[],
): Promise<CardWithNote[]> {
  const { data: cardsData, error: cardsError } = await supabase
    .from('cards')
    .select('id, user_id, note_id, deck_id, fsrs_state, due, created_at')
    .eq('user_id', userId)
    .eq('deck_id', deckId)
    .order('created_at', { ascending: false })

  if (cardsError) {
    throw new Error(cardsError.message)
  }

  if (!cardsData || cardsData.length === 0) {
    return []
  }

  const noteIds = Array.from(new Set(cardsData.map((card) => String(card.note_id))))

  const { data: notesData, error: notesError } = await supabase
    .from('notes')
    .select('id, user_id, note_type_id, fields, created_at')
    .eq('user_id', userId)
    .in('id', noteIds)

  if (notesError) {
    throw new Error(notesError.message)
  }

  const notesById = new Map<string, Note>()
  for (const row of notesData ?? []) {
    notesById.set(String(row.id), {
      id: String(row.id),
      user_id: String(row.user_id),
      note_type_id: String(row.note_type_id),
      fields: normalizeNoteFields(row.fields),
      created_at: typeof row.created_at === 'string' ? row.created_at : '',
    })
  }

  const noteTypesById = new Map(noteTypes.map((nt) => [nt.id, nt]))

  const results: CardWithNote[] = []
  for (const card of cardsData) {
    const note = notesById.get(String(card.note_id))
    if (!note) continue

    const noteType = noteTypesById.get(note.note_type_id)
    results.push({
      id: String(card.id),
      user_id: String(card.user_id),
      note_id: String(card.note_id),
      deck_id: String(card.deck_id),
      fsrs_state: hydrateFsrsCard(card.fsrs_state),
      due: String(card.due),
      created_at: typeof card.created_at === 'string' ? card.created_at : '',
      note,
      noteTypeName: noteType?.name ?? 'Unknown Type',
      noteTypeFields: noteType?.fields ?? Object.keys(note.fields),
    })
  }

  return results
}

export async function deleteCardAndOrphanNote(
  userId: string,
  cardId: string,
  noteId: string,
): Promise<void> {
  const { error: deleteCardError } = await supabase
    .from('cards')
    .delete()
    .eq('user_id', userId)
    .eq('id', cardId)

  if (deleteCardError) {
    throw new Error(deleteCardError.message)
  }

  const { count, error: countError } = await supabase
    .from('cards')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('note_id', noteId)

  if (countError) {
    throw new Error(countError.message)
  }

  if ((count ?? 0) === 0) {
    const { error: deleteNoteError } = await supabase
      .from('notes')
      .delete()
      .eq('user_id', userId)
      .eq('id', noteId)

    if (deleteNoteError) {
      throw new Error(deleteNoteError.message)
    }
  }
}
