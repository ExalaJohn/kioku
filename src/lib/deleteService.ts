import { supabase } from './supabase'
import { withUndo, type UndoTx } from './undoEngine'

const BATCH_SIZE = 150
const PAGE_SIZE = 1000

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

async function fetchCardIdsForNotes(
  userId: string,
  noteIds: readonly string[],
): Promise<string[]> {
  const cardIds: string[] = []
  for (const chunk of chunkArray(noteIds, BATCH_SIZE)) {
    let offset = 0
    while (true) {
      const { data, error } = await supabase
        .from('cards')
        .select('id')
        .eq('user_id', userId)
        .in('note_id', chunk)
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
  }
  return cardIds
}

async function deleteNotesInTx(
  tx: UndoTx,
  userId: string,
  uniqueNoteIds: readonly string[],
): Promise<void> {
  const cardIds = await fetchCardIdsForNotes(userId, uniqueNoteIds)
  if (cardIds.length > 0) {
    await tx.deleteByIds('cards', cardIds)
  }
  await tx.deleteByIds('notes', uniqueNoteIds)
}

/**
 * Deletes notes and all cards belonging to those notes via `withUndo`.
 * Strictly follows Anki behavior: NEVER touches `decks` or `note_types`.
 * Empty decks remain intact.
 */
export async function deleteNotes(
  userId: string,
  noteIds: readonly string[],
  tx?: UndoTx,
): Promise<void> {
  const uniqueNoteIds = Array.from(new Set(noteIds.filter(Boolean)))
  if (uniqueNoteIds.length === 0) return

  if (tx) {
    await deleteNotesInTx(tx, userId, uniqueNoteIds)
    return
  }

  const label =
    uniqueNoteIds.length === 1
      ? 'Delete note'
      : `Delete ${uniqueNoteIds.length} notes`

  await withUndo(label, userId, async (activeTx) => {
    await deleteNotesInTx(activeTx, userId, uniqueNoteIds)
  })
}

async function deleteDeckSubtreeInTx(
  tx: UndoTx,
  userId: string,
  uniqueDeckIds: readonly string[],
): Promise<void> {
  const cardIds: string[] = []
  const affectedNoteIdSet = new Set<string>()
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('id, note_id')
      .eq('user_id', userId)
      .in('deck_id', uniqueDeckIds)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      if (row.id) cardIds.push(String(row.id))
      if (row.note_id) affectedNoteIdSet.add(String(row.note_id))
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  if (cardIds.length > 0) {
    await tx.deleteByIds('cards', cardIds)
  }

  const affectedNoteIds = Array.from(affectedNoteIdSet)
  if (affectedNoteIds.length > 0) {
    const stillReferencedIds = new Set<string>()

    for (const chunk of chunkArray(affectedNoteIds, BATCH_SIZE)) {
      const { data: remainingCards, error: remainingError } = await supabase
        .from('cards')
        .select('note_id')
        .eq('user_id', userId)
        .in('note_id', chunk)

      if (remainingError) {
        throw new Error(remainingError.message)
      }

      for (const row of remainingCards ?? []) {
        if (row.note_id) {
          stillReferencedIds.add(String(row.note_id))
        }
      }
    }

    const orphanedNoteIds = affectedNoteIds.filter(
      (id) => !stillReferencedIds.has(id),
    )

    if (orphanedNoteIds.length > 0) {
      await tx.deleteByIds('notes', orphanedNoteIds)
    }
  }

  await tx.deleteByIds('decks', uniqueDeckIds)
}

/**
 * Deletes a deck and all descendant subdecks (`deckIds`) via `withUndo`
 * following strict Anki rules:
 * 1. Delete all `cards` in those decks.
 * 2. Delete only those `notes` that now have zero remaining `cards` across all decks.
 * 3. Delete all `decks` rows (and any child `deck_daily_overrides`) in the subtree.
 * NEVER touches `note_types`.
 */
export async function deleteDeckSubtree(
  userId: string,
  deckIds: readonly string[],
  tx?: UndoTx,
): Promise<void> {
  const uniqueDeckIds = Array.from(new Set(deckIds.filter(Boolean)))
  if (uniqueDeckIds.length === 0) return

  if (tx) {
    await deleteDeckSubtreeInTx(tx, userId, uniqueDeckIds)
    return
  }

  const label =
    uniqueDeckIds.length === 1
      ? 'Delete deck'
      : `Delete ${uniqueDeckIds.length} decks`

  await withUndo(
    label,
    userId,
    async (activeTx) => {
      await deleteDeckSubtreeInTx(activeTx, userId, uniqueDeckIds)
    },
    { meta: { deckId: uniqueDeckIds[0] } },
  )
}

export async function deleteDeck(
  userId: string,
  deckId: string,
  tx?: UndoTx,
): Promise<void> {
  await deleteDeckSubtree(userId, [deckId], tx)
}

async function fetchNoteIdsForNoteType(
  userId: string,
  noteTypeId: string,
): Promise<string[]> {
  const noteIds: string[] = []
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('notes')
      .select('id')
      .eq('user_id', userId)
      .eq('note_type_id', noteTypeId)
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      if (row.id) noteIds.push(String(row.id))
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  return noteIds
}

export interface NoteTypeDeleteImpact {
  noteCount: number
  cardCount: number
}

/**
 * Counts exact notes and cards that will be deleted when deleting a Note Type.
 */
export async function getNoteTypeDeleteImpact(
  userId: string,
  noteTypeId: string,
): Promise<NoteTypeDeleteImpact> {
  const noteIds = await fetchNoteIdsForNoteType(userId, noteTypeId)
  if (noteIds.length === 0) {
    return { noteCount: 0, cardCount: 0 }
  }

  let cardCount = 0
  for (const chunk of chunkArray(noteIds, BATCH_SIZE)) {
    const { count, error } = await supabase
      .from('cards')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .in('note_id', chunk)

    if (error) {
      throw new Error(error.message)
    }

    cardCount += count ?? 0
  }

  return { noteCount: noteIds.length, cardCount }
}

/**
 * Deletes a Note Type via `withUndo` following strict Anki rules:
 * 1. Fetch all `notes.id` for this `note_type_id`.
 * 2. Delete all `cards` for those `note_id`s, then delete those `notes`.
 * 3. Delete the `note_types` row.
 * NEVER touches `decks`.
 */
export async function deleteNoteType(
  userId: string,
  noteTypeId: string,
  tx?: UndoTx,
): Promise<void> {
  const run = async (activeTx: UndoTx) => {
    const noteIds = await fetchNoteIdsForNoteType(userId, noteTypeId)
    if (noteIds.length > 0) {
      await deleteNotesInTx(activeTx, userId, noteIds)
    }
    await activeTx.deleteByIds('note_types', [noteTypeId])
  }

  if (tx) {
    await run(tx)
    return
  }

  await withUndo('Delete note type', userId, run)
}

/**
 * Invokes the `delete-account` Edge Function and throws with the exact server
 * error if the response is not 200 OK.
 */
export async function deleteCurrentAccount(): Promise<void> {
  const { data, error } = await supabase.functions.invoke('delete-account', {
    method: 'POST',
  })

  if (error) {
    // Extract server-provided JSON error message if present on FunctionsHttpError
    const maybeContext = (error as { context?: Response }).context
    if (maybeContext && typeof maybeContext.json === 'function') {
      try {
        const body = (await maybeContext.clone().json()) as { error?: string }
        if (body?.error) {
          throw new Error(body.error)
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message !== error.message) {
          throw parseErr
        }
      }
    }
    throw new Error(error.message || 'Account deletion failed.')
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    typeof (data as { error?: unknown }).error === 'string'
  ) {
    throw new Error((data as { error: string }).error)
  }
}
