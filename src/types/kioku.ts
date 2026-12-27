import type { DefaultSchedulerCard, DefaultSchedulerRevlog } from 'ts-fsrs'
import type { QueueCounts } from '../lib/queueCounts'

export type AppTab = 'decks' | 'browse' | 'add' | 'note-types'

export type KiokuFsrsCard = DefaultSchedulerCard<'FSRS-7'>
export type KiokuFsrsRevlog = DefaultSchedulerRevlog<'FSRS-7'>

export interface Deck {
  id: string
  user_id: string
  name: string
  created_at: string
}

export interface DeckWithCounts extends Deck {
  queueCounts: QueueCounts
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
  suspended: boolean
  buried_until: string | null
  created_at: string
}

export interface CardWithNote extends CardRecord {
  note: Note
  deckName: string
  noteTypeName: string
  noteTypeFields: string[]
}

export interface StudyCard extends CardRecord {
  note: Note
  noteType: NoteType
}

export interface UserFont {
  id: string
  user_id: string
  family_name: string
  file_name: string
  storage_path: string | null
  drive_file_id: string | null
  public_url: string | null
  format: 'truetype' | 'opentype' | 'woff' | 'woff2'
  created_at: string
}

export type StudyCommand =
  | 'flip'
  | 'rate-again'
  | 'rate-hard'
  | 'rate-good'
  | 'rate-easy'
  | 'undo'
  | 'bury'
  | 'suspend'

export interface UndoReviewSnapshot {
  studyCard: StudyCard
  updatedFsrsCard: KiokuFsrsCard
  revlogId: string
  revlog: KiokuFsrsRevlog
  requeued: boolean
}

export interface EditingNoteTarget {
  cardId: string
  noteId: string
  noteTypeId: string
  deckId: string
  fields: Record<string, string>
}
