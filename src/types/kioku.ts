import type { DefaultSchedulerCard } from 'ts-fsrs'

export type AppTab = 'decks' | 'add' | 'note-types'

export type KiokuFsrsCard = DefaultSchedulerCard<'FSRS-7'>

export interface Deck {
  id: string
  user_id: string
  name: string
  created_at: string
}

export interface DeckWithCounts extends Deck {
  dueCount: number
  totalCount: number
}

export interface NoteType {
  id: string
  user_id: string
  name: string
  fields: string[]
  front_template: string
  back_template: string
  css: string
  created_at: string
}

/**
 * Notes belong ONLY to a note_type_id (never deck_id).
 * `fields` maps each field name on the Note Type to a raw HTML string.
 */
export interface Note {
  id: string
  user_id: string
  note_type_id: string
  fields: Record<string, string>
  created_at: string
}

/**
 * Cards link to BOTH a note_id and a deck_id.
 */
export interface CardRecord {
  id: string
  user_id: string
  note_id: string
  deck_id: string
  fsrs_state: KiokuFsrsCard
  due: string
  created_at: string
}

export interface CardWithNote extends CardRecord {
  note: Note
  noteTypeName: string
  noteTypeFields: string[]
}

export interface EditingNoteTarget {
  cardId: string
  noteId: string
  noteTypeId: string
  deckId: string
  fields: Record<string, string>
}
