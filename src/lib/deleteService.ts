import { supabase } from './supabase'

const DELETE_BATCH_SIZE = 100
const PAGE_SIZE = 1000

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

/**
 * Deletes notes and all cards belonging to those notes in batches of 100.
 * Strictly follows Anki behavior: NEVER touches `revlog`, `decks`, or `note_types`.
 * Empty decks remain intact.
 */
export async function deleteNotes(
  userId: string,
  noteIds: readonly string[],
): Promise<void> {
  const uniqueNoteIds = Array.from(new Set(noteIds.filter(Boolean)))
  if (uniqueNoteIds.length === 0) return

  for (const chunk of chunkArray(uniqueNoteIds, DELETE_BATCH_SIZE)) {
    const { error: cardsError } = await supabase
      .from('cards')
      .delete()
      .eq('user_id', userId)
      .in('note_id', chunk)

    if (cardsError) {
      throw new Error(cardsError.message)
    }

    const { error: notesError } = await supabase
      .from('notes')
      .delete()
      .eq('user_id', userId)
      .in('id', chunk)

    if (notesError) {
      throw new Error(notesError.message)
    }
  }
}

/**
 * Deletes a deck and all descendant subdecks (`deckIds`) following strict Anki rules:
 * 1. Fetch distinct `note_id` values from `cards` across the entire deck subtree.
 * 2. Delete all `cards` in those decks.
 * 3. Delete only those `notes` that now have zero remaining `cards` across all decks.
 * 4. Delete all `decks` rows in the subtree.
 * NEVER touches `revlog` or `note_types`.
 */
export async function deleteDeckSubtree(
  userId: string,
  deckIds: readonly string[],
): Promise<void> {
  const uniqueDeckIds = Array.from(new Set(deckIds.filter(Boolean)))
  if (uniqueDeckIds.length === 0) return

  const affectedNoteIdSet = new Set<string>()
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from('cards')
      .select('note_id')
      .eq('user_id', userId)
      .in('deck_id', uniqueDeckIds)
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(error.message)
    }

    const batch = data ?? []
    for (const row of batch) {
      if (row.note_id) {
        affectedNoteIdSet.add(String(row.note_id))
      }
    }

    if (batch.length < PAGE_SIZE) break
    offset += PAGE_SIZE
  }

  for (const chunk of chunkArray(uniqueDeckIds, DELETE_BATCH_SIZE)) {
    const { error: deleteCardsError } = await supabase
      .from('cards')
      .delete()
      .eq('user_id', userId)
      .in('deck_id', chunk)

    if (deleteCardsError) {
      throw new Error(deleteCardsError.message)
    }
  }

  const affectedNoteIds = Array.from(affectedNoteIdSet)
  if (affectedNoteIds.length > 0) {
    const stillReferencedIds = new Set<string>()

    for (const chunk of chunkArray(affectedNoteIds, DELETE_BATCH_SIZE)) {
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

    for (const chunk of chunkArray(orphanedNoteIds, DELETE_BATCH_SIZE)) {
      const { error: deleteOrphansError } = await supabase
        .from('notes')
        .delete()
        .eq('user_id', userId)
        .in('id', chunk)

      if (deleteOrphansError) {
        throw new Error(deleteOrphansError.message)
      }
    }
  }

  for (const chunk of chunkArray(uniqueDeckIds, DELETE_BATCH_SIZE)) {
    const { error: deleteDeckError } = await supabase
      .from('decks')
      .delete()
      .eq('user_id', userId)
      .in('id', chunk)

    if (deleteDeckError) {
      throw new Error(deleteDeckError.message)
    }
  }
}

export async function deleteDeck(userId: string, deckId: string): Promise<void> {
  await deleteDeckSubtree(userId, [deckId])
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
 * Counts exact notes and cards that will be permanently deleted when deleting a Note Type.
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
  for (const chunk of chunkArray(noteIds, DELETE_BATCH_SIZE)) {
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
 * Deletes a Note Type following strict Anki rules:
 * 1. Fetch all `notes.id` for this `note_type_id`.
 * 2. Delete all `cards` for those `note_id`s, then delete those `notes`.
 * 3. Delete the `note_types` row.
 * NEVER touches `revlog` or `decks`.
 */
export async function deleteNoteType(
  userId: string,
  noteTypeId: string,
): Promise<void> {
  const noteIds = await fetchNoteIdsForNoteType(userId, noteTypeId)
  if (noteIds.length > 0) {
    await deleteNotes(userId, noteIds)
  }

  const { error } = await supabase
    .from('note_types')
    .delete()
    .eq('user_id', userId)
    .eq('id', noteTypeId)

  if (error) {
    throw new Error(error.message)
  }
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
