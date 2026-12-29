import type { DefaultSchedulerCard, DefaultSchedulerRevlog } from 'ts-fsrs'
import type { QueueCounts } from '../lib/queueCounts'

export type AppTab = 'decks' | 'browse' | 'add' | 'note-types'

export type KiokuFsrsCard = DefaultSchedulerCard<'FSRS-6'>
export type KiokuFsrsRevlog = DefaultSchedulerRevlog<'FSRS-6'>

export type RevlogReviewType = 'review' | 'manual'

export interface ManualResetFsrsLog {
  type: 'manual'
  manual_reset: true
  rating: 0
  state: 0
  scheduledDays: 0
  elapsedDays: 0
  scheduled_days: 0
  elapsed_days: 0
  duration_ms: 0
  review_ms: 0
  reviewTime: string
  dueAt: string
  lastReviewAt: null
}

export interface ManualResetRevlogRow {
  id: string
  user_id: string
  card_id: string
  rating: 0
  review_type: 'manual'
  fsrs_log: ManualResetFsrsLog
  reviewed_at: string
}

export type NoteTypeKind = 'standard' | 'cloze'

export type CardFlag = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7

export interface CardTemplate {
  id: string
  name: string
  ord: number
  qfmt: string
  afmt: string
  deck_override_id: string | null
}

export interface Deck {
  id: string
  user_id: string
  name: string
  preset_id: string | null
  new_limit_override: number | null
  review_limit_override: number | null
  desired_retention_override: number | null
  created_at: string
}

export interface DeckWithCounts extends Deck {
  queueCounts: QueueCounts
  totalCount: number
  buriedCount: number
}

export interface NoteType {
  id: string
  user_id: string
  name: string
  kind: NoteTypeKind
  fields: string[]
  templates: CardTemplate[]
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
  tags: string[]
  created_at: string
}

/**
 * Cards link to BOTH a note_id and a deck_id, plus `ord` (0 = Card 1 / c1, 1 = Card 2 / c2, ...).
 */
export interface CardRecord {
  id: string
  user_id: string
  note_id: string
  deck_id: string
  ord: number
  fsrs_state: KiokuFsrsCard
  due: string
  suspended: boolean
  buried_until: string | null
  buried_until_date?: string | null
  flag: CardFlag
  new_pos: number | null
  created_at: string
}

export interface CardWithNote extends CardRecord {
  note: Note
  deckName: string
  noteTypeName: string
  noteTypeKind: NoteTypeKind
  noteTypeFields: string[]
  cardTypeName: string
}

export interface StudyCard extends CardRecord {
  deckName: string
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
  buriedSiblingIds?: string[]
  addedLeechTag?: boolean
  suspendedByLeech?: boolean
}

/**
 * Editing an existing note never edits a single "note deck" —
 * notes do not belong to a deck; per-card decks are changed in Browse.
 */
export interface EditingNoteTarget {
  noteId: string
  noteTypeId: string
  fields: Record<string, string>
  tags: string[]
}

export type InsertionOrder = 'sequential' | 'random'
export type LeechAction = 'tag_only' | 'suspend'
export type NewGatherOrder =
  | 'deck'
  | 'deck_then_random_notes'
  | 'ascending_position'
  | 'descending_position'
  | 'random_notes'
  | 'random_cards'
export type NewSortOrder =
  | 'card_type_then_order_gathered'
  | 'order_gathered'
  | 'card_type_then_random'
  | 'random_note_then_card_type'
  | 'random'
export type QueueMixOrder = 'mix' | 'after_reviews' | 'before_reviews'
export type ReviewSortOrder =
  | 'due_date_then_random'
  | 'due_date_then_deck'
  | 'deck_then_due_date'
  | 'ascending_intervals'
  | 'descending_intervals'
  | 'relative_overdueness'
  | 'descending_retrievability'
  | 'ascending_retrievability'
export type AutoAdvanceQuestionAction =
  | 'show_answer'
  | 'show_reminder'
  | 'bury_card'
export type AutoAdvanceAnswerAction =
  | 'bury_card'
  | 'answer_again'
  | 'answer_hard'
  | 'answer_good'
  | 'answer_easy'
  | 'show_reminder'

export interface AutoAdvanceConfig {
  questionSeconds: number
  answerSeconds: number
  waitForAudio: boolean
  questionAction: AutoAdvanceQuestionAction
  answerAction: AutoAdvanceAnswerAction
}

export type EasyDayKey = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'
export type EasyDayWeight = 0 | 0.5 | 1
export type EasyDaysMap = Record<EasyDayKey, EasyDayWeight>

export interface DeckPresetValues {
  // Daily Limits
  new_cards_per_day: number
  max_reviews_per_day: number
  new_cards_ignore_review_limit: boolean
  limits_start_from_top: boolean

  // New Cards
  learning_steps: string
  insertion_order: InsertionOrder

  // Lapses
  relearning_steps: string
  leech_threshold: number
  leech_action: LeechAction

  // Display Order
  new_gather_order: NewGatherOrder
  new_sort_order: NewSortOrder
  new_review_order: QueueMixOrder
  interday_learning_order: QueueMixOrder
  review_sort_order: ReviewSortOrder

  // FSRS
  desired_retention: number
  fsrs_params: number[] | null
  fsrs_search_filter: string
  reschedule_on_change: boolean
  check_health_on_optimize: boolean
  max_interval: number

  // Burying
  bury_new_siblings: boolean
  bury_review_siblings: boolean
  bury_interday_learning_siblings: boolean

  // Audio
  dont_play_audio_automatically: boolean
  skip_question_on_replay: boolean

  // Timers
  max_answer_seconds: number
  show_timer: boolean
  stop_timer_on_answer: boolean

  // Auto Advance (JSONB)
  auto_advance: AutoAdvanceConfig

  // Easy Days (JSONB)
  easy_days: EasyDaysMap
}

export interface DeckPreset extends DeckPresetValues {
  id: string
  user_id: string
  name: string
  is_default: boolean
  fsrs_last_optimized_at: string | null
  fsrs_last_optimized_reviews: number | null
  fsrs_optimize_dismissed_until: string | null
  created_at: string
  updated_at: string
}

export interface DeckDailyOverride {
  id: string
  user_id: string
  deck_id: string
  study_date: string
  new_limit: number | null
  review_limit: number | null
  updated_at: string
}

export interface UserSettings {
  user_id: string
  simple_grading_mode: boolean
}
