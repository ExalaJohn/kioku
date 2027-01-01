import { State } from 'ts-fsrs'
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
import { normalizeCardFlag } from './flags'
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
import { createManualResetRevlogRow } from './revlog'
import { computeEffectiveDeckTreeCounts } from './studyQueue'
import { supabase } from './supabase'
import {
  applyRedo,
  applyUndo,
  clearUndoHistory,
  UNDO_BATCH_SIZE,
  withUndo,
  type Row,
  type UndoEntry,
  type UndoEntryMeta,
  type UndoTx,
} from './undoEngine'
import type {
  CardFlag,
  CardTemplate,
  CardWithNote,
  Deck,
  DeckWithCounts,
  KiokuFsrsCard,
  KiokuFsrsRevlog,
  ManualResetRevlogRow,
  Note,
  NoteType,
  NoteTypeKind,
  StudyCard,
} from '../types/kioku'

export {
  applyRedo,
  applyUndo,
  clearUndoHistory,
  withUndo,
  type UndoEntry,
  type UndoEntryMeta,
  type UndoTx,
}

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
const BULK_UPDATE_BATCH_SIZE = UNDO_BATCH_SIZE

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
): Promise<{
  deck: Deck
  createdAncestors: string[]
}> {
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

  return withUndo('Create deck', userId, async (tx) => {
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
        const [rawAnc] = await tx.insert('decks', {
          user_id: userId,
          name: candidatePath,
          preset_id: resolvedPresetId,
        })
        if (!rawAnc) {
          throw new Error(`Failed to create parent deck "${candidatePath}".`)
        }
        const createdAnc = normalizeDeckRow(rawAnc)
        existingByLower.set(createdAnc.name.toLowerCase(), createdAnc)
        createdAncestors.push(createdAnc.name)
      }
    }

    const finalFullName = canonicalSegments.join('::')
    const [rawDeck] = await tx.insert('decks', {
      user_id: userId,
      name: finalFullName,
      preset_id: resolvedPresetId,
    })

    if (!rawDeck) {
      throw new Error('Failed to create deck.')
    }

    return {
      deck: normalizeDeckRow(rawDeck),
      createdAncestors,
    }
  })
}

async function fetchAllUserRowsForTable(
  userId: string,
  table: 'decks' | 'cards',
): Promise<Row[]> {
  const rows: Row[] = []
  let offset = 0
  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)
    if (error) {
      throw new Error(error.message)
    }
    const batch = data ?? []
    for (const row of batch) {
      rows.push(row as unknown as Row)
    }
    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }
  return rows
}

/**
 * Atomically renames or moves a deck and all of its descendants via Postgres RPC,
 * recording exact inserted ancestor rows & updated subtree deck rows via `withUndo`.
 */
export async function renameDeckSubtree(
  userId: string,
  deckId: string,
  newName: string,
  label = 'Rename deck',
): Promise<{ new_name: string; renamed_count: number }> {
  const normalized = normalizeDeckName(newName)

  return withUndo(
    label,
    userId,
    async (tx) => {
      const beforeRows = await fetchAllUserRowsForTable(userId, 'decks')
      const beforeById = new Map<string, Row>()
      for (const row of beforeRows) {
        const id = String(row.id ?? '')
        if (id) beforeById.set(id, row)
      }

      const { data, error } = await supabase.rpc('rename_deck_subtree', {
        p_deck_id: deckId,
        p_new_name: normalized,
      })

      if (error) {
        throw new Error(error.message)
      }

      const payload = (data ?? {}) as {
        new_name?: unknown
        renamed_count?: unknown
      }
      const renamedCount =
        typeof payload.renamed_count === 'number' ? payload.renamed_count : 1

      if (renamedCount > 0) {
        const afterRows = await fetchAllUserRowsForTable(userId, 'decks')
        const inserted: Row[] = []
        const updated: Array<{ before: Row; after: Row }> = []

        for (const after of afterRows) {
          const id = String(after.id ?? '')
          if (!id) continue
          const before = beforeById.get(id)
          if (!before) {
            inserted.push(after)
          } else if (before.name !== after.name) {
            updated.push({ before, after })
          }
        }

        if (inserted.length > 0) tx.recordInserted('decks', inserted)
        if (updated.length > 0) tx.recordUpdated('decks', updated)
      }

      return {
        new_name:
          typeof payload.new_name === 'string' ? payload.new_name : normalized,
        renamed_count: renamedCount,
      }
    },
    { meta: { deckId } },
  )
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
  label = 'Create note type',
): Promise<NoteType> {
  const orderedTemplates = input.templates
    .slice()
    .sort((a, b) => a.ord - b.ord)
    .map((tpl, idx) => ({
      id: tpl.id || generateTemplateId(),
      name:
        tpl.name.trim() ||
        (input.kind === 'cloze' ? 'Cloze' : `Card ${idx + 1}`),
      ord: idx,
      qfmt: tpl.qfmt,
      afmt: tpl.afmt,
      deck_override_id: tpl.deck_override_id ?? null,
    }))

  return withUndo(label, userId, async (tx) => {
    const [inserted] = await tx.insert('note_types', {
      user_id: userId,
      name: input.name.trim(),
      kind: input.kind,
      fields: input.fields,
      templates: orderedTemplates,
      front_template: orderedTemplates[0]?.qfmt ?? '',
      back_template: orderedTemplates[0]?.afmt ?? '',
      css: input.css,
    })

    if (!inserted) {
      throw new Error('Failed to create note type.')
    }

    return normalizeNoteType(inserted)
  })
}

export async function updateNoteType(
  userId: string,
  noteTypeId: string,
  input: NoteTypeInput,
  tx?: UndoTx,
): Promise<NoteType> {
  const orderedTemplates = input.templates
    .slice()
    .sort((a, b) => a.ord - b.ord)
    .map((tpl, idx) => ({
      id: tpl.id || generateTemplateId(),
      name:
        tpl.name.trim() ||
        (input.kind === 'cloze' ? 'Cloze' : `Card ${idx + 1}`),
      ord: idx,
      qfmt: tpl.qfmt,
      afmt: tpl.afmt,
      deck_override_id: tpl.deck_override_id ?? null,
    }))

  const run = async (activeTx: UndoTx): Promise<NoteType> => {
    const updated = await activeTx.updateById('note_types', noteTypeId, {
      name: input.name.trim(),
      kind: input.kind,
      fields: input.fields,
      templates: orderedTemplates,
      front_template: orderedTemplates[0]?.qfmt ?? '',
      back_template: orderedTemplates[0]?.afmt ?? '',
      css: input.css,
    })
    return normalizeNoteType(updated)
  }

  if (tx) return run(tx)
  return withUndo('Edit note type', userId, run)
}

async function fetchFullCardsForNoteType(
  userId: string,
  noteTypeId: string,
): Promise<Row[]> {
  const noteIds: string[] = []
  let offset = 0
  while (true) {
    const { data, error } = await supabase
      .from('notes')
      .select('id')
      .eq('user_id', userId)
      .eq('note_type_id', noteTypeId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    const batch = data ?? []
    for (const row of batch) {
      if (row.id) noteIds.push(String(row.id))
    }
    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  if (noteIds.length === 0) return []

  const cards: Row[] = []
  for (let i = 0; i < noteIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = noteIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    let cOffset = 0
    while (true) {
      const { data, error } = await supabase
        .from('cards')
        .select('*')
        .eq('user_id', userId)
        .in('note_id', chunk)
        .order('id', { ascending: true })
        .range(cOffset, cOffset + PAGE_SIZE - 1)
      if (error) throw new Error(error.message)
      const batch = data ?? []
      for (const row of batch) {
        cards.push(row as unknown as Row)
      }
      if (batch.length < PAGE_SIZE) break
      cOffset += PAGE_SIZE
    }
  }
  return cards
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
 * Atomically deletes a Card Type (`ord`) and re-indexes remaining cards & templates,
 * capturing exact row diffs via `withUndo`.
 */
export async function deleteCardTypeAndReindex(
  userId: string,
  noteTypeId: string,
  deletedOrd: number,
): Promise<{ deleted_cards: number; templates: CardTemplate[] }> {
  return withUndo('Delete card type', userId, async (tx) => {
    const { data: beforeNt, error: beforeNtErr } = await supabase
      .from('note_types')
      .select('*')
      .eq('user_id', userId)
      .eq('id', noteTypeId)
      .single()
    if (beforeNtErr || !beforeNt) {
      throw new Error(beforeNtErr?.message ?? 'Note type not found.')
    }

    const beforeCards = await fetchFullCardsForNoteType(userId, noteTypeId)
    const beforeCardById = new Map<string, Row>()
    const deletedOrdCardIds: string[] = []
    for (const c of beforeCards) {
      const id = String(c.id ?? '')
      if (!id) continue
      beforeCardById.set(id, c)
      if (c.ord === deletedOrd) deletedOrdCardIds.push(id)
    }

    // Snapshot revlogs for cards being deleted in case Postgres cascades revlog
    const revlogsBefore: Row[] = []
    for (let i = 0; i < deletedOrdCardIds.length; i += BULK_UPDATE_BATCH_SIZE) {
      const chunk = deletedOrdCardIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
      const { data: rData, error: rErr } = await supabase
        .from('revlog')
        .select('*')
        .eq('user_id', userId)
        .in('card_id', chunk)
      if (rErr) throw new Error(rErr.message)
      for (const row of rData ?? []) {
        revlogsBefore.push(row as unknown as Row)
      }
    }

    const { data, error } = await supabase.rpc('delete_card_type_and_reindex', {
      p_note_type_id: noteTypeId,
      p_deleted_ord: deletedOrd,
    })

    if (error) {
      throw new Error(error.message)
    }

    const [{ data: afterNt }, afterCards] = await Promise.all([
      supabase
        .from('note_types')
        .select('*')
        .eq('user_id', userId)
        .eq('id', noteTypeId)
        .single(),
      fetchFullCardsForNoteType(userId, noteTypeId),
    ])

    if (afterNt) {
      tx.recordUpdated('note_types', [
        {
          before: beforeNt as unknown as Row,
          after: afterNt as unknown as Row,
        },
      ])
    }

    const afterCardById = new Map<string, Row>()
    const updatedCards: Array<{ before: Row; after: Row }> = []
    for (const after of afterCards) {
      const id = String(after.id ?? '')
      if (!id) continue
      afterCardById.set(id, after)
      const before = beforeCardById.get(id)
      if (before && before.ord !== after.ord) {
        updatedCards.push({ before, after })
      }
    }

    const deletedCards: Row[] = []
    for (const [id, before] of beforeCardById.entries()) {
      if (!afterCardById.has(id)) {
        deletedCards.push(before)
      }
    }

    if (deletedCards.length > 0) tx.recordDeleted('cards', deletedCards)
    if (updatedCards.length > 0) tx.recordUpdated('cards', updatedCards)

    if (revlogsBefore.length > 0) {
      const probeId = String(revlogsBefore[0].id ?? '')
      if (probeId) {
        const { data: probe } = await supabase
          .from('revlog')
          .select('id')
          .eq('user_id', userId)
          .eq('id', probeId)
          .maybeSingle()
        if (!probe) {
          tx.recordDeleted('revlog', revlogsBefore)
        }
      }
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
  })
}

/**
 * Atomically reorders Card Types and remaps `cards.ord` without unique key collisions,
 * capturing exact row diffs via `withUndo`.
 */
export async function reorderCardTypes(
  userId: string,
  noteTypeId: string,
  oldToNew: Record<number, number>,
): Promise<CardTemplate[]> {
  const jsonMap: Record<string, number> = {}
  for (const [oldOrd, newOrd] of Object.entries(oldToNew)) {
    jsonMap[String(oldOrd)] = newOrd
  }

  return withUndo('Reorder card types', userId, async (tx) => {
    const { data: beforeNt, error: beforeNtErr } = await supabase
      .from('note_types')
      .select('*')
      .eq('user_id', userId)
      .eq('id', noteTypeId)
      .single()
    if (beforeNtErr || !beforeNt) {
      throw new Error(beforeNtErr?.message ?? 'Note type not found.')
    }

    const beforeCards = await fetchFullCardsForNoteType(userId, noteTypeId)
    const beforeCardById = new Map<string, Row>()
    for (const c of beforeCards) {
      const id = String(c.id ?? '')
      if (id) beforeCardById.set(id, c)
    }

    const { data, error } = await supabase.rpc('reorder_card_types', {
      p_note_type_id: noteTypeId,
      p_old_to_new: jsonMap,
    })

    if (error) {
      throw new Error(error.message)
    }

    const [{ data: afterNt }, afterCards] = await Promise.all([
      supabase
        .from('note_types')
        .select('*')
        .eq('user_id', userId)
        .eq('id', noteTypeId)
        .single(),
      fetchFullCardsForNoteType(userId, noteTypeId),
    ])

    if (afterNt) {
      tx.recordUpdated('note_types', [
        {
          before: beforeNt as unknown as Row,
          after: afterNt as unknown as Row,
        },
      ])
    }

    const updatedCards: Array<{ before: Row; after: Row }> = []
    for (const after of afterCards) {
      const id = String(after.id ?? '')
      if (!id) continue
      const before = beforeCardById.get(id)
      if (before && before.ord !== after.ord) {
        updatedCards.push({ before, after })
      }
    }
    if (updatedCards.length > 0) tx.recordUpdated('cards', updatedCards)

    return normalizeTemplatesArray(data, 'standard', '', '')
  })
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
function normalizeNewPos(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    return raw
  }
  return null
}

/**
 * Returns the next sequential `new_pos` (`MAX(new_pos) + 1`, or `0` if none)
 * for newly created cards belonging to `userId`.
 */
export async function fetchNextNewCardPosition(userId: string): Promise<number> {
  const { data, error } = await supabase
    .from('cards')
    .select('new_pos')
    .eq('user_id', userId)
    .not('new_pos', 'is', null)
    .order('new_pos', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) {
    throw new Error(error.message)
  }

  const maxPos = normalizeNewPos(data?.new_pos)
  return maxPos !== null ? maxPos + 1 : 0
}

export async function generateMissingCardsForNoteType(
  userId: string,
  noteType: NoteType,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
  tx?: UndoTx,
): Promise<{ createdCount: number }> {
  if (allDecks.length === 0) {
    return { createdCount: 0 }
  }

  const validDeckIds = new Set(allDecks.map((d) => d.id))
  const fallbackDefaultDeckId = allDecks[0].id
  const [scheduler, initialNextNewPos] = await Promise.all([
    getFsrsScheduler(),
    fetchNextNewCardPosition(userId),
  ])
  let nextNewPos = initialNextNewPos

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
    new_pos: number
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
        new_pos: nextNewPos,
        created_at: cardIso,
      })
      nextNewPos += 1
    }
  }

  if (rowsToInsert.length === 0) {
    return { createdCount: 0 }
  }

  const insertCards = async (activeTx: UndoTx) => {
    const inserted = await activeTx.insert('cards', rowsToInsert)
    return { createdCount: inserted.length }
  }

  if (tx) return insertCards(tx)
  return withUndo('Generate missing cards', userId, insertCards)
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
  tx?: UndoTx,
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
  const [scheduler, insertionOrderByDeck, baseNewPos] = await Promise.all([
    getFsrsScheduler(),
    buildDeckInsertionOrderMap(input.userId, input.allDecks),
    fetchNextNewCardPosition(input.userId),
  ])

  const run = async (activeTx: UndoTx): Promise<CreateNoteWithCardsResult> => {
    const [rawNoteRow] = await activeTx.insert('notes', {
      user_id: input.userId,
      note_type_id: input.noteType.id,
      fields: input.fields,
      tags,
    })

    if (!rawNoteRow) {
      throw new Error('Failed to save note.')
    }

    const noteId = String(rawNoteRow.id)
    const overriddenNames = new Set<string>()

    const cardRows = expectedOrds.map((ord, idx) => {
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
        new_pos: baseNewPos + idx,
      }
    })

    let insertedCards: Row[]
    try {
      insertedCards = await activeTx.insert('cards', cardRows)
    } catch (err) {
      await supabase
        .from('notes')
        .delete()
        .eq('user_id', input.userId)
        .eq('id', noteId)
      throw err
    }

    return {
      noteId,
      cardIds: insertedCards.map((c) => String(c.id)),
      createdCount: insertedCards.length,
      overriddenDeckNames: Array.from(overriddenNames),
    }
  }

  if (tx) return run(tx)
  return withUndo('Add note', input.userId, run, {
    meta: { deckId: input.deckId },
  })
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
 * Updates an existing note (NO deck change — notes have no deck) via `withUndo` and:
 * - Inserts any newly valid cards (`ord` not yet present) routed to `deck_override_id`
 *   or the lowest-`ord` sibling card's `deck_id`.
 * - NEVER deletes existing cards whose Front became empty (preserving FSRS history),
 *   returning `emptyCardCount` so the UI can remind the user about Empty Cards.
 */
export async function updateNoteAndSyncCards(
  input: UpdateNoteAndSyncCardsInput,
  tx?: UndoTx,
  meta?: UndoEntryMeta,
): Promise<UpdateNoteAndSyncCardsResult> {
  const tags = input.tags ?? []

  const run = async (
    activeTx: UndoTx,
  ): Promise<UpdateNoteAndSyncCardsResult> => {
    await activeTx.updateById('notes', input.noteId, {
      fields: input.fields,
      tags,
    })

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

    const expectedOrds = computeExpectedCardOrds(
      input.noteType,
      input.fields,
      tags,
    )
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
      const [scheduler, baseNewPos] = await Promise.all([
        getFsrsScheduler(),
        fetchNextNewCardPosition(input.userId),
      ])

      const newRows = missingOrds.map((ord, idx) => {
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
          new_pos: baseNewPos + idx,
        }
      })

      const insertedNewCards = await activeTx.insert('cards', newRows)
      addedCardIds = insertedNewCards.map((row) => String(row.id))
      addedCount = insertedNewCards.length
    }

    return {
      addedCount,
      addedCardIds,
      emptyCardCount,
      overriddenDeckNames: Array.from(overriddenNames),
    }
  }

  if (tx) return run(tx)
  return withUndo('Edit note', input.userId, run, { meta })
}

/**
 * Duplicates a note from Browse: copies note type, fields, and tags, and
 * generates fresh New cards — routing overridden Card Types to `deck_override_id`
 * and non-overridden cards to the source card's `deck_id`.
 */
export async function duplicateNoteFromCard(
  userId: string,
  sourceCard: CardWithNote,
  noteType: NoteType,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
  tx?: UndoTx,
): Promise<CreateNoteWithCardsResult> {
  const input: CreateNoteWithCardsInput = {
    userId,
    noteType,
    deckId: sourceCard.deck_id,
    fields: { ...sourceCard.note.fields },
    tags: [...sourceCard.note.tags],
    allDecks,
  }
  if (tx) return createNoteWithCards(input, tx)
  return withUndo(
    'Duplicate note',
    userId,
    (activeTx) => createNoteWithCards(input, activeTx),
    { meta: { deckId: sourceCard.deck_id } },
  )
}

export interface DuplicateNotesBatchResult {
  duplicatedNoteCount: number
  createdCardCount: number
  overriddenDeckNames: string[]
  createdNoteIds: string[]
}

/**
 * Duplicates one or more selected Browse cards in ONE atomic `withUndo` entry,
 * deduplicating by `note_id` so each selected note is cloned at most once.
 * Runs sequentially so every newly generated card receives a distinct global `New #`.
 */
export async function duplicateNotesFromCards(
  userId: string,
  selectedCards: readonly CardWithNote[],
  noteTypes: readonly NoteType[],
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): Promise<DuplicateNotesBatchResult> {
  const noteTypeById = new Map(noteTypes.map((nt) => [nt.id, nt]))
  const uniqueCardsByNote: CardWithNote[] = []
  const seenNoteIds = new Set<string>()

  for (const card of selectedCards) {
    if (!card.note_id || seenNoteIds.has(card.note_id)) continue
    seenNoteIds.add(card.note_id)
    uniqueCardsByNote.push(card)
  }

  return withUndo(
    (res) =>
      res.duplicatedNoteCount === 1
        ? 'Duplicate note'
        : `Duplicate ${res.duplicatedNoteCount} notes`,
    userId,
    async (tx) => {
      const createdNoteIds: string[] = []
      const overriddenNames = new Set<string>()
      let createdCardCount = 0

      for (const sourceCard of uniqueCardsByNote) {
        const noteType = noteTypeById.get(sourceCard.note.note_type_id)
        if (!noteType) continue
        const res = await duplicateNoteFromCard(
          userId,
          sourceCard,
          noteType,
          allDecks,
          tx,
        )
        createdNoteIds.push(res.noteId)
        createdCardCount += res.createdCount
        for (const name of res.overriddenDeckNames) {
          overriddenNames.add(name)
        }
      }

      return {
        duplicatedNoteCount: createdNoteIds.length,
        createdCardCount,
        overriddenDeckNames: Array.from(overriddenNames),
        createdNoteIds,
      }
    },
    { meta: { deckId: uniqueCardsByNote[0]?.deck_id } },
  )
}

/**
 * Fetches lightweight note records (`id, note_type_id, fields`) across ALL decks
 * for Anki-parity duplicate detection (`notes` has no `deck_id`).
 */
export async function fetchAllNotesForDuplicateDetection(
  userId: string,
): Promise<Array<{ id: string; note_type_id: string; fields: Record<string, string> }>> {
  const results: Array<{
    id: string
    note_type_id: string
    fields: Record<string, string>
  }> = []
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('notes')
      .select('id, note_type_id, fields')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      results.push({
        id: String(row.id),
        note_type_id: String(row.note_type_id),
        fields: normalizeNoteFields(row.fields),
      })
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return results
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
 * Deletes the specified empty cards via `withUndo`, and optionally deletes any
 * affected notes that have zero remaining cards across all decks.
 */
export async function deleteEmptyCards(
  userId: string,
  entries: readonly Pick<EmptyCardEntry, 'cardId' | 'noteId'>[],
  deleteOrphanedNotes: boolean,
): Promise<{ deletedCards: number; deletedNotes: number }> {
  const uniqueCardIds = Array.from(
    new Set(entries.map((e) => e.cardId).filter(Boolean)),
  )
  if (uniqueCardIds.length === 0) {
    return { deletedCards: 0, deletedNotes: 0 }
  }

  return withUndo('Delete empty cards', userId, async (tx) => {
    const deletedCards = await tx.deleteByIds('cards', uniqueCardIds)

    let deletedNotes = 0
    if (deleteOrphanedNotes) {
      const affectedNoteIds = Array.from(
        new Set(entries.map((e) => e.noteId).filter(Boolean)),
      )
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
      if (orphaned.length > 0) {
        const removedNotes = await tx.deleteByIds('notes', orphaned)
        deletedNotes = removedNotes.length
      }
    }

    return {
      deletedCards: deletedCards.length,
      deletedNotes,
    }
  })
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
        id, user_id, note_id, deck_id, ord, fsrs_state, due, suspended, buried_until, buried_until_date, flag, new_pos, created_at,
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
        flag: normalizeCardFlag(row.flag),
        new_pos: normalizeNewPos(row.new_pos),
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
  tx?: UndoTx,
): Promise<void> {
  const uniqueIds = Array.from(new Set(cardIds.filter(Boolean)))
  if (uniqueIds.length === 0) return
  const patch = { deck_id: targetDeckId, updated_at: new Date().toISOString() }
  if (tx) {
    await tx.updateByIds('cards', uniqueIds, patch)
    return
  }
  await withUndo(
    'Move cards',
    userId,
    async (activeTx) => {
      await activeTx.updateByIds('cards', uniqueIds, patch)
    },
    { meta: { deckId: targetDeckId } },
  )
}

export async function bulkSetCardsSuspended(
  userId: string,
  cardIds: readonly string[],
  suspended: boolean,
  tx?: UndoTx,
  meta?: UndoEntryMeta,
): Promise<void> {
  const uniqueIds = Array.from(new Set(cardIds.filter(Boolean)))
  if (uniqueIds.length === 0) return
  const patch = { suspended, updated_at: new Date().toISOString() }
  if (tx) {
    await tx.updateByIds('cards', uniqueIds, patch)
    return
  }
  await withUndo(
    suspended ? 'Suspend' : 'Unsuspend',
    userId,
    async (activeTx) => {
      await activeTx.updateByIds('cards', uniqueIds, patch)
    },
    { meta },
  )
}

export async function bulkSetCardsBuriedUntil(
  userId: string,
  cardIds: readonly string[],
  buriedUntil: Date | null,
  tx?: UndoTx,
  meta?: UndoEntryMeta,
): Promise<void> {
  const uniqueIds = Array.from(new Set(cardIds.filter(Boolean)))
  if (uniqueIds.length === 0) return
  const patch = {
    buried_until: buriedUntil ? buriedUntil.toISOString() : null,
    buried_until_date: buriedUntil ? getStudyDayWindow().studyDate : null,
    updated_at: new Date().toISOString(),
  }
  if (tx) {
    await tx.updateByIds('cards', uniqueIds, patch)
    return
  }
  await withUndo(
    buriedUntil ? 'Bury' : 'Unbury',
    userId,
    async (activeTx) => {
      await activeTx.updateByIds('cards', uniqueIds, patch)
    },
    { meta },
  )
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
        id, user_id, note_id, deck_id, ord, fsrs_state, due, suspended, buried_until, buried_until_date, flag, new_pos, created_at,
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
      .order('new_pos', { ascending: true, nullsFirst: false })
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
        flag: normalizeCardFlag(row.flag),
        new_pos: normalizeNewPos(row.new_pos),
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

export interface SaveCardReviewResult {
  revlogId: string
  revlogRow: Record<string, unknown>
}

export async function saveCardReview(
  input: SaveCardReviewInput,
  tx?: UndoTx,
): Promise<SaveCardReviewResult> {
  const nowIso = new Date().toISOString()
  const fsrsLogPayload =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? {
          ...input.revlog,
          duration_ms: Math.max(0, Math.round(input.durationMs)),
        }
      : input.revlog

  const run = async (activeTx: UndoTx): Promise<SaveCardReviewResult> => {
    await activeTx.updateById('cards', input.cardId, {
      fsrs_state: input.updatedCard,
      due: input.updatedCard.dueAt.toISOString(),
      buried_until: null,
      buried_until_date: null,
      updated_at: nowIso,
    })

    const [revlogRow] = await activeTx.insert('revlog', {
      user_id: input.userId,
      card_id: input.cardId,
      rating: input.revlog.rating,
      review_type: 'review',
      fsrs_log: fsrsLogPayload,
      reviewed_at: input.revlog.reviewTime.toISOString(),
    })

    if (!revlogRow) {
      throw new Error('Failed to record review log.')
    }

    return {
      revlogId: String(revlogRow.id),
      revlogRow,
    }
  }

  if (tx) return run(tx)
  return withUndo('Review card', input.userId, run, {
    meta: { cardId: input.cardId },
  })
}

export async function buryCard(
  userId: string,
  cardId: string,
  buriedUntil: Date,
  studyDate: string = getStudyDayWindow().studyDate,
  tx?: UndoTx,
  meta?: UndoEntryMeta,
): Promise<void> {
  const patch = {
    buried_until: buriedUntil.toISOString(),
    buried_until_date: studyDate,
    updated_at: new Date().toISOString(),
  }
  if (tx) {
    await tx.updateById('cards', cardId, patch)
    return
  }
  await withUndo(
    'Bury',
    userId,
    async (activeTx) => {
      await activeTx.updateById('cards', cardId, patch)
    },
    { meta: meta ?? { cardId } },
  )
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
  tx?: UndoTx,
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

  const patch = {
    buried_until_date: studyDate,
    updated_at: new Date().toISOString(),
  }

  if (tx) {
    await tx.updateByIds('cards', idsToBury, patch)
  } else {
    await withUndo('Bury siblings', userId, async (activeTx) => {
      await activeTx.updateByIds('cards', idsToBury, patch)
    })
  }

  return idsToBury
}

/**
 * Unburies all buried cards across a deck subtree (`buried_until_date = null, buried_until = null`).
 */
export async function unburyDeckSubtree(
  userId: string,
  deckIds: readonly string[],
  meta?: UndoEntryMeta,
): Promise<number> {
  const uniqueDeckIds = Array.from(new Set(deckIds.filter(Boolean)))
  if (uniqueDeckIds.length === 0) return 0

  const buriedCardIds: string[] = []
  for (let i = 0; i < uniqueDeckIds.length; i += BULK_UPDATE_BATCH_SIZE) {
    const chunk = uniqueDeckIds.slice(i, i + BULK_UPDATE_BATCH_SIZE)
    let offset = 0
    while (true) {
      const { data, error } = await supabase
        .from('cards')
        .select('id')
        .eq('user_id', userId)
        .in('deck_id', chunk)
        .or('buried_until_date.not.is.null,buried_until.not.is.null')
        .order('id', { ascending: true })
        .range(offset, offset + PAGE_SIZE - 1)

      if (error) {
        throw new Error(error.message)
      }

      const batch = data ?? []
      for (const row of batch) {
        if (row.id) buriedCardIds.push(String(row.id))
      }
      if (batch.length < PAGE_SIZE) break
      offset += PAGE_SIZE
    }
  }

  if (buriedCardIds.length === 0) return 0

  const nowIso = new Date().toISOString()
  await withUndo(
    'Unbury all',
    userId,
    async (tx) => {
      await tx.updateByIds('cards', buriedCardIds, {
        buried_until_date: null,
        buried_until: null,
        updated_at: nowIso,
      })
    },
    { meta },
  )

  return buriedCardIds.length
}

/**
 * Appends `tag` to `notes.tags` (case-insensitive deduplicated), returning `true`
 * if the tag was newly added.
 */
export async function addTagToNote(
  userId: string,
  noteId: string,
  tag: string,
  tx?: UndoTx,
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
  if (tx) {
    await tx.updateById('notes', noteId, { tags: nextTags })
  } else {
    await withUndo('Add tag', userId, async (activeTx) => {
      await activeTx.updateById('notes', noteId, { tags: nextTags })
    })
  }

  return true
}

export async function suspendCard(
  userId: string,
  cardId: string,
  tx?: UndoTx,
  meta?: UndoEntryMeta,
): Promise<void> {
  const patch = {
    suspended: true,
    updated_at: new Date().toISOString(),
  }
  if (tx) {
    await tx.updateById('cards', cardId, patch)
    return
  }
  await withUndo(
    'Suspend',
    userId,
    async (activeTx) => {
      await activeTx.updateById('cards', cardId, patch)
    },
    { meta: meta ?? { cardId } },
  )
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

// ---------------------------------------------------------------------------
// Card Flags (0-7), Set Due Date, and Reposition New Cards
// ---------------------------------------------------------------------------

export async function bulkSetCardsFlag(
  userId: string,
  cardIds: readonly string[],
  flag: CardFlag,
  tx?: UndoTx,
  meta?: UndoEntryMeta,
): Promise<void> {
  const uniqueIds = Array.from(new Set(cardIds.filter(Boolean)))
  if (uniqueIds.length === 0) return

  const safeFlag = normalizeCardFlag(flag)
  const patch = { flag: safeFlag, updated_at: new Date().toISOString() }
  if (tx) {
    await tx.updateByIds('cards', uniqueIds, patch)
    return
  }
  await withUndo(
    'Set flag',
    userId,
    async (activeTx) => {
      await activeTx.updateByIds('cards', uniqueIds, patch)
    },
    { meta },
  )
}

export interface ParsedDueDateSpec {
  minDays: number
  maxDays: number
  hasBang: boolean
}

const DUE_SPEC_REGEX = /^(\d+)(?:\s*-\s*(\d+))?(!)?$/

/**
 * Parses Anki-style Set Due Date syntax: `0`, `5`, `1-7`, `5!`, `1-7!`.
 * Returns `null` if invalid.
 */
export function parseDueDateSpec(raw: string): ParsedDueDateSpec | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const match = DUE_SPEC_REGEX.exec(trimmed)
  if (!match) return null

  const minDays = Number(match[1])
  const maxDays = match[2] !== undefined ? Number(match[2]) : minDays
  const hasBang = Boolean(match[3])

  if (
    !Number.isInteger(minDays) ||
    !Number.isInteger(maxDays) ||
    minDays < 0 ||
    maxDays < minDays ||
    maxDays > 36500
  ) {
    return null
  }

  return { minDays, maxDays, hasBang }
}

/**
 * Computes the target due `Date` for `days` study-days from `now` using
 * Kioku's 4:00 AM local day rollover convention, anchored at local `04:00:00.000`
 * of the target study day (`days === 0` anchors to today's 4:00 AM study day start).
 */
export function computeTargetDueDate(
  days: number,
  now: Date = new Date(),
): Date {
  const { start } = getStudyDayWindow(now)
  const safeDays = Math.max(0, Math.round(days))
  return new Date(
    start.getFullYear(),
    start.getMonth(),
    start.getDate() + safeDays,
    4,
    0,
    0,
    0,
  )
}

export interface SetDueDateCardInput {
  id: string
  fsrs_state: KiokuFsrsCard
  due: string
}

export interface SetDueDateCardResult {
  id: string
  days: number
  due: string
  fsrs_state: KiokuFsrsCard
}

/**
 * Computes the updated FSRS-6 state for a card under Anki's Set Due Date rules:
 * - New -> promoted to Review (`reps >= 1`, `scheduledDays = max(1, days)`,
 *   `stability = max(1, days)`, default initial `difficulty = 5` if 0/null).
 * - Review / Learning / Relearning -> Review state with new `dueAt`; when
 *   `updateInterval` is true, also updates `scheduledDays` and `stability`.
 */
export function buildRescheduledFsrsState(
  fsrs: KiokuFsrsCard,
  days: number,
  updateInterval: boolean,
  now: Date = new Date(),
): { dueDate: Date; nextFsrs: KiokuFsrsCard } {
  const targetDue = computeTargetDueDate(days, now)
  const intervalDays = Math.max(1, days)
  const isNew = readFsrsBucketKind(fsrs) === 'new'
  const safeDifficulty =
    typeof fsrs.difficulty === 'number' &&
    Number.isFinite(fsrs.difficulty) &&
    fsrs.difficulty > 0
      ? fsrs.difficulty
      : 5

  if (isNew) {
    return {
      dueDate: targetDue,
      nextFsrs: {
        ...fsrs,
        state: State.Review,
        scheduleStatus: 'review',
        dueAt: targetDue,
        lastReviewAt: now,
        reps: Math.max(fsrs.reps ?? 0, 1),
        lapses: fsrs.lapses ?? 0,
        scheduledDays: intervalDays,
        stability: intervalDays,
        difficulty: safeDifficulty,
        learningStep: 0,
      },
    }
  }

  const existingStability =
    typeof fsrs.stability === 'number' &&
    Number.isFinite(fsrs.stability) &&
    fsrs.stability > 0
      ? fsrs.stability
      : Math.max(1, fsrs.scheduledDays || 1)
  const existingScheduledDays =
    typeof fsrs.scheduledDays === 'number' &&
    Number.isFinite(fsrs.scheduledDays) &&
    fsrs.scheduledDays > 0
      ? fsrs.scheduledDays
      : intervalDays

  return {
    dueDate: targetDue,
    nextFsrs: {
      ...fsrs,
      state: State.Review,
      scheduleStatus: 'review',
      dueAt: targetDue,
      lastReviewAt: fsrs.lastReviewAt ?? now,
      reps: Math.max(fsrs.reps ?? 0, 1),
      lapses: fsrs.lapses ?? 0,
      scheduledDays: updateInterval ? intervalDays : existingScheduledDays,
      stability: updateInterval ? intervalDays : existingStability,
      difficulty: safeDifficulty,
      learningStep: 0,
    },
  }
}

/**
 * Reschedules one or more cards via `withUndo` to a target day or random day range
 * without touching `revlog`.
 */
export async function setCardsDueDate(
  userId: string,
  cards: readonly SetDueDateCardInput[],
  options: { minDays: number; maxDays: number; updateInterval: boolean },
  now: Date = new Date(),
  meta?: UndoEntryMeta,
): Promise<{
  results: SetDueDateCardResult[]
}> {
  if (cards.length === 0) {
    return { results: [] }
  }

  const nowIso = now.toISOString()
  const span = Math.max(0, options.maxDays - options.minDays)

  const results: SetDueDateCardResult[] = cards.map((card) => {
    const days =
      span === 0
        ? options.minDays
        : options.minDays + Math.floor(Math.random() * (span + 1))
    const { dueDate, nextFsrs } = buildRescheduledFsrsState(
      card.fsrs_state,
      days,
      options.updateInterval,
      now,
    )
    return {
      id: card.id,
      days,
      due: dueDate.toISOString(),
      fsrs_state: nextFsrs,
    }
  })

  await withUndo(
    'Set due date',
    userId,
    async (tx) => {
      await tx.updateMany(
        'cards',
        results.map((item) => ({
          id: item.id,
          patch: {
            fsrs_state: item.fsrs_state,
            due: item.due,
            updated_at: nowIso,
          },
        })),
      )
    },
    { meta },
  )

  return { results }
}

export interface NewCardPositionBounds {
  min: number
  max: number
  count: number
}

/**
 * Returns the current min/max `new_pos` across all New cards for `userId`
 * (displayed as reference bounds in the Reposition New Cards modal).
 */
export async function fetchNewCardPositionBounds(
  userId: string,
): Promise<NewCardPositionBounds | null> {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  let count = 0
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, new_pos, fsrs_state')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      if (readFsrsBucketKind(row.fsrs_state) !== 'new') continue
      count += 1
      const pos = normalizeNewPos(row.new_pos)
      if (pos !== null) {
        if (pos < min) min = pos
        if (pos > max) max = pos
      }
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  if (count === 0) return null
  return {
    min: Number.isFinite(min) ? min : 0,
    max: Number.isFinite(max) ? max : 0,
    count,
  }
}

export interface RepositionNewCardsInput {
  userId: string
  cards: ReadonlyArray<{ id: string; new_pos: number | null }>
  startPosition: number
  step: number
  randomize: boolean
  shiftExisting: boolean
}

/**
 * Repositions selected New cards starting at `startPosition` with increment `step`
 * via `withUndo`, optionally randomizing their order and shifting other existing New
 * cards with `new_pos >= startPosition` upward by `cards.length * step`.
 */
export async function repositionNewCards(
  input: RepositionNewCardsInput,
): Promise<{
  repositionedCount: number
  shiftedCount: number
}> {
  if (input.cards.length === 0) {
    return {
      repositionedCount: 0,
      shiftedCount: 0,
    }
  }

  const safeStart = Math.max(0, Math.round(input.startPosition))
  const safeStep = Math.max(1, Math.round(input.step))
  const ordered = [...input.cards]
  if (input.randomize) {
    for (let i = ordered.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = ordered[i]
      ordered[i] = ordered[j]
      ordered[j] = tmp
    }
  }

  const selectedIdSet = new Set(ordered.map((c) => c.id))
  const nowIso = new Date().toISOString()
  const updates: Array<{ id: string; patch: Row }> = []

  let shiftedCount = 0
  if (input.shiftExisting) {
    const shiftDelta = ordered.length * safeStep
    let offset = 0

    while (true) {
      const { data, error } = await supabase
        .from('cards')
        .select('id, new_pos, fsrs_state')
        .eq('user_id', input.userId)
        .gte('new_pos', safeStart)
        .order('id', { ascending: true })
        .range(offset, offset + PAGE_SIZE - 1)

      if (error) {
        throw new Error(error.message)
      }

      const batch = data ?? []
      for (const row of batch) {
        const cardId = String(row.id)
        if (selectedIdSet.has(cardId)) continue
        if (readFsrsBucketKind(row.fsrs_state) !== 'new') continue
        const prevPos = normalizeNewPos(row.new_pos)
        if (prevPos === null || prevPos < safeStart) continue

        updates.push({
          id: cardId,
          patch: { new_pos: prevPos + shiftDelta, updated_at: nowIso },
        })
        shiftedCount += 1
      }

      if (batch.length < PAGE_SIZE) break
      offset += PAGE_SIZE
    }
  }

  ordered.forEach((card, idx) => {
    updates.push({
      id: card.id,
      patch: { new_pos: safeStart + idx * safeStep, updated_at: nowIso },
    })
  })

  await withUndo('Reposition cards', input.userId, async (tx) => {
    await tx.updateMany('cards', updates)
  })

  return {
    repositionedCount: ordered.length,
    shiftedCount,
  }
}

export interface ResetCardInput {
  id: string
  fsrs_state: KiokuFsrsCard
  due: string
  buried_until: string | null
  buried_until_date?: string | null
  new_pos: number | null
}

export interface ResetCardsOptions {
  restoreOriginalPosition: boolean
  resetRepsAndLapses: boolean
}

export interface ResetCardsResult {
  resetCount: number
}

/**
 * Resets one or more cards back to New via `withUndo` (Anki-parity Reset):
 * - Initializes fresh FSRS-6 New scheduling fields via `scheduler.newCard({ now })`
 * - Sets `due` to `now` (never null), clears `buried_until` / `buried_until_date`
 * - Preserves `flag`, `suspended`, and all prior `revlog` rows untouched
 * - Inserts one Anki-parity Manual Reset marker row (`rating = 0`, `review_type = 'manual'`)
 *   in `revlog` per reset card so FSRS-6 optimization ignores pre-reset reviews
 * - Respects `restoreOriginalPosition` and `resetRepsAndLapses`.
 */
export async function resetCards(
  userId: string,
  cards: readonly ResetCardInput[],
  options: ResetCardsOptions,
  now: Date = new Date(),
  meta?: UndoEntryMeta,
): Promise<ResetCardsResult> {
  if (cards.length === 0) {
    return { resetCount: 0 }
  }

  const uniqueCards: ResetCardInput[] = []
  const seenIds = new Set<string>()
  for (const card of cards) {
    if (!card.id || seenIds.has(card.id)) continue
    seenIds.add(card.id)
    uniqueCards.push(card)
  }

  if (uniqueCards.length === 0) {
    return { resetCount: 0 }
  }

  const [scheduler, initialNextNewPos] = await Promise.all([
    getFsrsScheduler(),
    fetchNextNewCardPosition(userId),
  ])

  const nowIso = now.toISOString()
  let nextNewPos = initialNextNewPos

  const cardUpdates: Array<{ id: string; patch: Row }> = []
  const manualResetRevlogs: ManualResetRevlogRow[] = []

  for (const card of uniqueCards) {
    const existingNewPos = normalizeNewPos(card.new_pos)
    const assignedNewPos =
      options.restoreOriginalPosition && existingNewPos !== null
        ? existingNewPos
        : nextNewPos++

    const freshFsrs = scheduler.newCard({ now })
    const existingReps =
      typeof card.fsrs_state.reps === 'number' &&
      Number.isFinite(card.fsrs_state.reps)
        ? card.fsrs_state.reps
        : 0
    const existingLapses =
      typeof card.fsrs_state.lapses === 'number' &&
      Number.isFinite(card.fsrs_state.lapses)
        ? card.fsrs_state.lapses
        : 0

    const nextFsrs: KiokuFsrsCard = options.resetRepsAndLapses
      ? { ...freshFsrs, reps: 0, lapses: 0 }
      : { ...freshFsrs, reps: existingReps, lapses: existingLapses }

    cardUpdates.push({
      id: card.id,
      patch: {
        fsrs_state: nextFsrs,
        due: nowIso,
        buried_until: null,
        buried_until_date: null,
        new_pos: assignedNewPos,
        updated_at: nowIso,
      },
    })

    manualResetRevlogs.push(
      createManualResetRevlogRow(userId, card.id, nowIso),
    )
  }

  const updatedCount = await withUndo(
    'Reset',
    userId,
    async (tx) => {
      const updatedRows = await tx.updateMany('cards', cardUpdates)
      const updatedIdSet = new Set(updatedRows.map((r) => String(r.id)))
      const validMarkers = manualResetRevlogs.filter((m) =>
        updatedIdSet.has(m.card_id),
      )
      if (validMarkers.length > 0) {
        await tx.insert(
          'revlog',
          validMarkers as unknown as Row[],
        )
      }
      return updatedRows.length
    },
    { meta },
  )

  return { resetCount: updatedCount }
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

  if (toInsert.length === 0 && toUpdate.size === 0) {
    return { added: 0, updated: 0, skipped }
  }

  return withUndo(
    (res) => {
      const plural = (n: number) => `${n} ${n === 1 ? 'note' : 'notes'}`
      if (res.added > 0 && res.updated > 0) {
        return `Import ${plural(res.added)} & update ${res.updated}`
      }
      if (res.added > 0) return `Import ${plural(res.added)}`
      return `Update ${plural(res.updated)}`
    },
    input.userId,
    async (tx) => {
      let added = 0
      if (toInsert.length > 0) {
        const [scheduler, insertionOrderByDeck, initialNewPos] =
          await Promise.all([
            getFsrsScheduler(),
            buildDeckInsertionOrderMap(
              input.userId,
              input.allDecks ?? [{ id: input.deckId, name: '' }],
            ),
            fetchNextNewCardPosition(input.userId),
          ])
        let nextNewPos = initialNewPos

        // Assign strictly increasing timestamps (<= now) in exact file order so
        // Postgres batch INSERT never gives multiple imported notes identical created_at.
        const baseMs = Date.now() - toInsert.length
        const timestamps = toInsert.map((_, idx) => {
          const dt = new Date(baseMs + idx)
          return { date: dt, iso: dt.toISOString() }
        })

        const notePayloads = toInsert.map((item, idx) => ({
          user_id: input.userId,
          note_type_id: input.noteType.id,
          fields: item.fields,
          tags: [],
          created_at: timestamps[idx].iso,
        }))

        const insertedNotes = await tx.insert('notes', notePayloads)
        const insertedIds = insertedNotes.map((row) => String(row.id))

        const cardRows: Row[] = []
        for (let idx = 0; idx < insertedIds.length; idx += 1) {
          const noteId = insertedIds[idx]
          const ords = toInsert[idx]?.ords ?? [0]
          const { date: noteDate, iso: noteIso } = timestamps[idx]
          for (const ord of ords) {
            const tpl = getCardTemplateForOrd(input.noteType, ord)
            const { deckId } = resolveCardDeckId(
              tpl,
              input.deckId,
              validDeckIds,
            )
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
              new_pos: nextNewPos,
              created_at: noteIso,
            })
            nextNewPos += 1
          }
        }

        if (cardRows.length > 0) {
          try {
            await tx.insert('cards', cardRows)
          } catch (cardsErr) {
            // Roll back inserted notes on card-insert failure before rethrowing
            for (let i = 0; i < insertedIds.length; i += UNDO_BATCH_SIZE) {
              await supabase
                .from('notes')
                .delete()
                .eq('user_id', input.userId)
                .in('id', insertedIds.slice(i, i + UNDO_BATCH_SIZE))
            }
            throw cardsErr
          }
        }

        added = insertedIds.length
      }

      let updated = 0
      if (toUpdate.size > 0) {
        const updatedNotes = await tx.updateMany(
          'notes',
          Array.from(toUpdate.entries()).map(([noteId, fields]) => ({
            id: noteId,
            patch: { fields },
          })),
        )
        updated = updatedNotes.length
      }

      return { added, updated, skipped }
    },
    { meta: { deckId: input.deckId } },
  )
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
