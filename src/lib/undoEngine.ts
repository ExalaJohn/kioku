import { supabase } from './supabase'

/**
 * Collection tables governed by the generic row-diff Undo/Redo engine.
 * Strictly excludes non-collection / preference / media / auth tables
 * (`user_settings`, `user_media`, `user_fonts`, `user_drive_tokens`).
 */
export const COLLECTION_TABLES_PARENT_FIRST = [
  'note_types',
  'deck_presets',
  'decks',
  'notes',
  'deck_daily_overrides',
  'cards',
  'revlog',
] as const

export const COLLECTION_TABLES_CHILD_FIRST = [
  'revlog',
  'cards',
  'deck_daily_overrides',
  'notes',
  'decks',
  'deck_presets',
  'note_types',
] as const

/** Parent tables (inserted before updates; deleted after updates). */
const PARENT_TABLES_ORDER: readonly CollectionTable[] = [
  'note_types',
  'deck_presets',
  'decks',
  'notes',
]

const PARENT_TABLES_DELETE_ORDER: readonly CollectionTable[] = [
  'decks',
  'deck_presets',
  'note_types',
]

/** Child tables (deleted before parent updates/deletes; inserted after updates). */
const CHILD_TABLES_DELETE_ORDER: readonly CollectionTable[] = [
  'revlog',
  'cards',
  'deck_daily_overrides',
  'notes',
]

const CHILD_TABLES_INSERT_ORDER: readonly CollectionTable[] = [
  'deck_daily_overrides',
  'cards',
  'revlog',
]

export type CollectionTable = (typeof COLLECTION_TABLES_PARENT_FIRST)[number]

export type Row = Record<string, unknown>

export interface RowUpdate {
  before: Row
  after: Row
}

export interface TableChange {
  table: CollectionTable
  inserted: Row[]
  updated: RowUpdate[]
  deleted: Row[]
}

export interface UndoEntryMeta {
  deckId?: string
  cardId?: string
}

export interface UndoEntry {
  id: string
  userId: string
  label: string
  timestamp: number
  changes: TableChange[]
  meta?: UndoEntryMeta
}

export interface UndoHistoryEvent {
  version: number
  direction: 'undo' | 'redo'
  entry: UndoEntry
  /**
   * Card ID to focus on StudyScreen when a DB Undo reverts a review (deletes an
   * inserted `revlog` row) or restores a specific card.
   */
  focusCardId: string | null
}

export interface UndoHistorySnapshot {
  undoStack: readonly UndoEntry[]
  redoStack: readonly UndoEntry[]
  canUndo: boolean
  topUndoLabel: string | null
  canRedo: boolean
  topRedoLabel: string | null
  isUndoing: boolean
  isRedoing: boolean
  isBusy: boolean
  undoVersion: number
  lastHistoryEvent: UndoHistoryEvent | null
}

export interface UndoDbAdapter {
  selectByIds(
    table: CollectionTable,
    userId: string,
    ids: readonly string[],
  ): Promise<Row[]>
  selectWhereIn(
    table: CollectionTable,
    userId: string,
    column: string,
    values: readonly string[],
  ): Promise<Row[]>
  insertRows(
    table: CollectionTable,
    userId: string,
    rows: readonly Row[],
  ): Promise<Row[]>
  upsertRows(
    table: CollectionTable,
    userId: string,
    rows: readonly Row[],
    options?: { onConflict?: string; ignoreDuplicates?: boolean },
  ): Promise<Row[]>
  updateRowById(
    table: CollectionTable,
    userId: string,
    id: string,
    patch: Row,
  ): Promise<Row>
  deleteByIds(
    table: CollectionTable,
    userId: string,
    ids: readonly string[],
  ): Promise<void>
}

export interface UndoTx {
  readonly userId: string
  insert(table: CollectionTable, rows: Row | readonly Row[]): Promise<Row[]>
  updateById(table: CollectionTable, id: string, patch: Row): Promise<Row>
  updateByIds(
    table: CollectionTable,
    ids: readonly string[],
    patch: Row,
  ): Promise<Row[]>
  updateMany(
    table: CollectionTable,
    updates: ReadonlyArray<{ id: string; patch: Row }>,
  ): Promise<Row[]>
  upsert(
    table: CollectionTable,
    rows: Row | readonly Row[],
    onConflict?: string,
  ): Promise<Row[]>
  deleteByIds(table: CollectionTable, ids: readonly string[]): Promise<Row[]>
  recordInserted(table: CollectionTable, rows: readonly Row[]): void
  recordUpdated(table: CollectionTable, updates: readonly RowUpdate[]): void
  recordDeleted(table: CollectionTable, rows: readonly Row[]): void
}

export interface WithUndoOptions {
  meta?: UndoEntryMeta
  adapter?: UndoDbAdapter
  /** When true, runs the transaction without pushing to the global undo stack (internal/test use). */
  skipHistoryPush?: boolean
}

export const UNDO_BATCH_SIZE = 150
export const MAX_HISTORY_ENTRIES = 25

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const OPTIONAL_PRESET_TRACKING_COLS = [
  'fsrs_last_optimized_at',
  'fsrs_last_optimized_reviews',
  'fsrs_optimize_dismissed_until',
] as const

function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value)
}

function isMissingOptimizeColumnError(error: {
  code?: string
  message?: string
} | null): boolean {
  if (!error) return false
  const msg = error.message ?? ''
  if (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    /fsrs_last_optimized_at|fsrs_last_optimized_reviews|fsrs_optimize_dismissed_until/i.test(
      msg,
    )
  ) {
    return (
      /does not exist|could not find|schema cache/i.test(msg) ||
      error.code === '42703' ||
      error.code === 'PGRST204'
    )
  }
  return false
}

function stripOptionalPresetTrackingCols(row: Row): Row {
  const copy: Row = { ...row }
  for (const col of OPTIONAL_PRESET_TRACKING_COLS) {
    delete copy[col]
  }
  return copy
}

function cloneRow<T extends Row>(row: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(row)
    } catch {
      // Fall through to JSON clone for non-cloneable values
    }
  }
  return JSON.parse(JSON.stringify(row)) as T
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function generateEntryId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID()
  }
  return `undo-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

// ============================================================================
// Default Supabase DB Adapter (all operations chunked by UNDO_BATCH_SIZE)
// ============================================================================

export const supabaseUndoAdapter: UndoDbAdapter = {
  async selectByIds(table, userId, ids) {
    const uniqueIds = Array.from(new Set(ids.filter(Boolean)))
    if (uniqueIds.length === 0) return []
    const rows: Row[] = []
    for (const chunk of chunkArray(uniqueIds, UNDO_BATCH_SIZE)) {
      const { data, error } = await supabase
        .from(table)
        .select('*')
        .eq('user_id', userId)
        .in('id', chunk)
      if (error) {
        throw new Error(error.message)
      }
      for (const row of data ?? []) {
        rows.push(row as unknown as Row)
      }
    }
    return rows
  },

  async selectWhereIn(table, userId, column, values) {
    const uniqueValues = Array.from(new Set(values.filter(Boolean)))
    if (uniqueValues.length === 0) return []
    const rows: Row[] = []
    for (const chunk of chunkArray(uniqueValues, UNDO_BATCH_SIZE)) {
      const { data, error } = await supabase
        .from(table)
        .select('*')
        .eq('user_id', userId)
        .in(column, chunk)
      if (error) {
        throw new Error(error.message)
      }
      for (const row of data ?? []) {
        rows.push(row as unknown as Row)
      }
    }
    return rows
  },

  async insertRows(table, userId, rows) {
    if (rows.length === 0) return []
    const inserted: Row[] = []
    for (const chunk of chunkArray(rows, UNDO_BATCH_SIZE)) {
      const payload = chunk.map((r) => ({ ...r, user_id: userId }))
      let { data, error } = await supabase
        .from(table)
        .insert(payload)
        .select('*')

      if (
        error &&
        table === 'deck_presets' &&
        isMissingOptimizeColumnError(error)
      ) {
        const retry = await supabase
          .from(table)
          .insert(payload.map(stripOptionalPresetTrackingCols))
          .select('*')
        data = retry.data
        error = retry.error
      }

      if (error) {
        throw new Error(error.message)
      }
      for (const row of data ?? []) {
        inserted.push(row as unknown as Row)
      }
    }
    return inserted
  },

  async upsertRows(table, userId, rows, options) {
    if (rows.length === 0) return []
    const onConflict = options?.onConflict ?? 'id'
    const ignoreDuplicates = options?.ignoreDuplicates ?? false
    const result: Row[] = []

    for (const chunk of chunkArray(rows, UNDO_BATCH_SIZE)) {
      const payload = chunk.map((r) => ({ ...r, user_id: userId }))
      if (ignoreDuplicates) {
        const { error } = await supabase
          .from(table)
          .upsert(payload, { onConflict, ignoreDuplicates: true })
        if (error) {
          throw new Error(error.message)
        }
        result.push(...payload)
        continue
      }

      let { data, error } = await supabase
        .from(table)
        .upsert(payload, { onConflict })
        .select('*')

      if (
        error &&
        table === 'deck_presets' &&
        isMissingOptimizeColumnError(error)
      ) {
        const retry = await supabase
          .from(table)
          .upsert(payload.map(stripOptionalPresetTrackingCols), { onConflict })
          .select('*')
        data = retry.data
        error = retry.error
      }

      if (error) {
        throw new Error(error.message)
      }
      for (const row of data ?? []) {
        result.push(row as unknown as Row)
      }
    }
    return result
  },

  async updateRowById(table, userId, id, patch) {
    let { data, error } = await supabase
      .from(table)
      .update(patch)
      .eq('user_id', userId)
      .eq('id', id)
      .select('*')
      .single()

    if (
      error &&
      table === 'deck_presets' &&
      isMissingOptimizeColumnError(error)
    ) {
      const retry = await supabase
        .from(table)
        .update(stripOptionalPresetTrackingCols(patch))
        .eq('user_id', userId)
        .eq('id', id)
        .select('*')
        .single()
      data = retry.data
      error = retry.error
    }

    if (error || !data) {
      throw new Error(error?.message ?? `Failed to update ${table} row ${id}.`)
    }
    return data as unknown as Row
  },

  async deleteByIds(table, userId, ids) {
    const uniqueIds = Array.from(new Set(ids.filter(Boolean)))
    if (uniqueIds.length === 0) return
    for (const chunk of chunkArray(uniqueIds, UNDO_BATCH_SIZE)) {
      const { error } = await supabase
        .from(table)
        .delete()
        .eq('user_id', userId)
        .in('id', chunk)
      if (error) {
        throw new Error(error.message)
      }
    }
  },
}

// ============================================================================
// Multi-step Row Coalescer (ensures repeated edits to the same row in one
// `withUndo` block always revert cleanly to the true pre-action state)
// ============================================================================

type CoalescedRowOp =
  | { kind: 'inserted'; row: Row }
  | { kind: 'updated'; before: Row; after: Row }
  | { kind: 'deleted'; row: Row }

export class UndoChangeAccumulator {
  private readonly byTable = new Map<CollectionTable, Map<string, CoalescedRowOp>>()

  private getTableMap(table: CollectionTable): Map<string, CoalescedRowOp> {
    let map = this.byTable.get(table)
    if (!map) {
      map = new Map<string, CoalescedRowOp>()
      this.byTable.set(table, map)
    }
    return map
  }

  recordInserted(table: CollectionTable, rows: readonly Row[]): void {
    const map = this.getTableMap(table)
    for (const row of rows) {
      const id = String(row.id ?? '')
      if (!id) continue
      const cloned = cloneRow(row)
      const existing = map.get(id)
      if (!existing) {
        map.set(id, { kind: 'inserted', row: cloned })
      } else if (existing.kind === 'deleted') {
        map.set(id, { kind: 'updated', before: existing.row, after: cloned })
      } else if (existing.kind === 'inserted') {
        map.set(id, { kind: 'inserted', row: cloned })
      } else {
        map.set(id, { kind: 'updated', before: existing.before, after: cloned })
      }
    }
  }

  recordUpdated(table: CollectionTable, updates: readonly RowUpdate[]): void {
    const map = this.getTableMap(table)
    for (const { before, after } of updates) {
      const id = String(after.id ?? before.id ?? '')
      if (!id) continue
      const clonedBefore = cloneRow(before)
      const clonedAfter = cloneRow(after)
      const existing = map.get(id)
      if (!existing) {
        map.set(id, { kind: 'updated', before: clonedBefore, after: clonedAfter })
      } else if (existing.kind === 'inserted') {
        map.set(id, { kind: 'inserted', row: clonedAfter })
      } else if (existing.kind === 'updated') {
        map.set(id, {
          kind: 'updated',
          before: existing.before,
          after: clonedAfter,
        })
      } else {
        map.set(id, { kind: 'updated', before: existing.row, after: clonedAfter })
      }
    }
  }

  recordDeleted(table: CollectionTable, rows: readonly Row[]): void {
    const map = this.getTableMap(table)
    for (const row of rows) {
      const id = String(row.id ?? '')
      if (!id) continue
      const cloned = cloneRow(row)
      const existing = map.get(id)
      if (!existing) {
        map.set(id, { kind: 'deleted', row: cloned })
      } else if (existing.kind === 'inserted') {
        // Insert followed by delete in the same transaction is a net no-op
        map.delete(id)
      } else if (existing.kind === 'updated') {
        // Preserve original pre-transaction state as the deleted row
        map.set(id, { kind: 'deleted', row: existing.before })
      }
    }
  }

  buildChanges(): TableChange[] {
    const changes: TableChange[] = []
    for (const table of COLLECTION_TABLES_PARENT_FIRST) {
      const map = this.byTable.get(table)
      if (!map || map.size === 0) continue

      const inserted: Row[] = []
      const updated: RowUpdate[] = []
      const deleted: Row[] = []

      for (const op of map.values()) {
        if (op.kind === 'inserted') {
          inserted.push(op.row)
        } else if (op.kind === 'updated') {
          updated.push({ before: op.before, after: op.after })
        } else {
          deleted.push(op.row)
        }
      }

      if (inserted.length > 0 || updated.length > 0 || deleted.length > 0) {
        changes.push({ table, inserted, updated, deleted })
      }
    }
    return changes
  }
}

// ============================================================================
// Transaction Wrapper (`withUndo`)
// ============================================================================

async function applyCardUpdatesWithOrdSafety(
  userId: string,
  targetRows: readonly Row[],
  beforeById: ReadonlyMap<string, Row>,
  adapter: UndoDbAdapter,
): Promise<Row[]> {
  if (targetRows.length === 0) return []

  const ordChangingRows = targetRows.filter((target) => {
    const prev = beforeById.get(String(target.id ?? ''))
    return (
      prev !== undefined &&
      typeof target.ord === 'number' &&
      typeof prev.ord === 'number' &&
      target.ord !== prev.ord
    )
  })

  // Two-phase negative-ord shift prevents UNIQUE (note_id, ord) collisions
  // when swapping or shifting card ordinals on the same note.
  if (ordChangingRows.length > 0) {
    const tempRows = ordChangingRows.map((row) => ({
      ...row,
      ord: -(Number(row.ord) + 1_000_000),
    }))
    await adapter.upsertRows('cards', userId, tempRows, { onConflict: 'id' })
  }

  return adapter.upsertRows('cards', userId, targetRows, { onConflict: 'id' })
}

function createUndoTx(
  userId: string,
  acc: UndoChangeAccumulator,
  adapter: UndoDbAdapter,
): UndoTx {
  const tx: UndoTx = {
    userId,

    async insert(table, rowsInput) {
      const rows = Array.isArray(rowsInput) ? rowsInput : [rowsInput]
      if (rows.length === 0) return []
      const inserted = await adapter.insertRows(table, userId, rows)
      acc.recordInserted(table, inserted)
      return inserted
    },

    async updateById(table, id, patch) {
      const existing = await adapter.selectByIds(table, userId, [id])
      const before = existing[0]
      if (!before) {
        throw new Error(`Row ${id} not found in ${table}.`)
      }
      const after = await adapter.updateRowById(table, userId, id, patch)
      acc.recordUpdated(table, [{ before, after }])
      return after
    },

    async updateByIds(table, ids, patch) {
      const uniqueIds = Array.from(new Set(ids.filter(Boolean)))
      if (uniqueIds.length === 0) return []
      return tx.updateMany(
        table,
        uniqueIds.map((id) => ({ id, patch })),
      )
    },

    async updateMany(table, updates) {
      if (updates.length === 0) return []

      // Merge repeated patches for the same id in order
      const mergedPatches = new Map<string, Row>()
      const orderedIds: string[] = []
      for (const item of updates) {
        if (!item.id) continue
        const prevPatch = mergedPatches.get(item.id)
        if (prevPatch) {
          mergedPatches.set(item.id, { ...prevPatch, ...item.patch })
        } else {
          orderedIds.push(item.id)
          mergedPatches.set(item.id, { ...item.patch })
        }
      }

      if (orderedIds.length === 0) return []

      const beforeRows = await adapter.selectByIds(table, userId, orderedIds)
      const beforeById = new Map<string, Row>()
      for (const row of beforeRows) {
        const id = String(row.id ?? '')
        if (id) beforeById.set(id, row)
      }

      const targetRows: Row[] = []
      for (const id of orderedIds) {
        const before = beforeById.get(id)
        if (!before) continue
        const patch = mergedPatches.get(id)
        targetRows.push({ ...before, ...patch, id, user_id: userId })
      }

      if (targetRows.length === 0) return []

      const afterRows =
        table === 'cards'
          ? await applyCardUpdatesWithOrdSafety(
              userId,
              targetRows,
              beforeById,
              adapter,
            )
          : await adapter.upsertRows(table, userId, targetRows, {
              onConflict: 'id',
            })

      const rowUpdates: RowUpdate[] = []
      for (const after of afterRows) {
        const id = String(after.id ?? '')
        const before = beforeById.get(id)
        if (before) {
          rowUpdates.push({ before, after })
        }
      }
      acc.recordUpdated(table, rowUpdates)
      return afterRows
    },

    async upsert(table, rowsInput, onConflict = 'id') {
      const rows = Array.isArray(rowsInput) ? rowsInput : [rowsInput]
      if (rows.length === 0) return []

      const idsToCheck = rows
        .map((r) => (typeof r.id === 'string' && r.id ? r.id : ''))
        .filter(Boolean)
      const beforeRows =
        idsToCheck.length > 0
          ? await adapter.selectByIds(table, userId, idsToCheck)
          : []
      const beforeById = new Map<string, Row>()
      for (const row of beforeRows) {
        const id = String(row.id ?? '')
        if (id) beforeById.set(id, row)
      }

      const afterRows = await adapter.upsertRows(table, userId, rows, {
        onConflict,
      })

      const newlyInserted: Row[] = []
      const updatedPairs: RowUpdate[] = []
      for (const after of afterRows) {
        const id = String(after.id ?? '')
        const before = beforeById.get(id)
        if (before) {
          updatedPairs.push({ before, after })
        } else {
          newlyInserted.push(after)
        }
      }
      if (newlyInserted.length > 0) acc.recordInserted(table, newlyInserted)
      if (updatedPairs.length > 0) acc.recordUpdated(table, updatedPairs)
      return afterRows
    },

    async deleteByIds(table, ids) {
      const uniqueIds = Array.from(new Set(ids.filter(Boolean)))
      if (uniqueIds.length === 0) return []

      const beforeRows = await adapter.selectByIds(table, userId, uniqueIds)
      if (beforeRows.length === 0) return []

      const foundIds = beforeRows.map((r) => String(r.id))

      // If deleting decks, explicitly delete any child `deck_daily_overrides`
      // first (FK ON DELETE CASCADE) so Undo restores them cleanly.
      if (table === 'decks') {
        const childOverrides = await adapter.selectWhereIn(
          'deck_daily_overrides',
          userId,
          'deck_id',
          foundIds,
        )
        if (childOverrides.length > 0) {
          await tx.deleteByIds(
            'deck_daily_overrides',
            childOverrides.map((r) => String(r.id)),
          )
        }
      }

      // If deleting cards, snapshot any associated revlog rows before deleting
      // so we can detect & record them if Postgres has ON DELETE CASCADE on revlog.card_id.
      let revlogsBeforeCardDelete: Row[] = []
      if (table === 'cards') {
        revlogsBeforeCardDelete = await adapter.selectWhereIn(
          'revlog',
          userId,
          'card_id',
          foundIds,
        )
      }

      await adapter.deleteByIds(table, userId, foundIds)
      acc.recordDeleted(table, beforeRows)

      if (table === 'cards' && revlogsBeforeCardDelete.length > 0) {
        const probeId = String(revlogsBeforeCardDelete[0].id ?? '')
        if (probeId) {
          const probe = await adapter.selectByIds('revlog', userId, [probeId])
          if (probe.length === 0) {
            acc.recordDeleted('revlog', revlogsBeforeCardDelete)
          }
        }
      }

      return beforeRows
    },

    recordInserted(table, rows) {
      acc.recordInserted(table, rows)
    },

    recordUpdated(table, updates) {
      acc.recordUpdated(table, updates)
    },

    recordDeleted(table, rows) {
      acc.recordDeleted(table, rows)
    },
  }

  return tx
}

// ============================================================================
// Generic `applyUndo` and `applyRedo` Executors
// ============================================================================

async function reinsertTableRows(
  table: CollectionTable,
  userId: string,
  rows: Row[],
  adapter: UndoDbAdapter,
): Promise<void> {
  if (rows.length === 0) return

  if (table === 'revlog') {
    const uuidRows: Row[] = []
    const identityRows: Row[] = []

    for (const row of rows) {
      if (isUuidString(row.id)) {
        uuidRows.push(row)
      } else {
        identityRows.push(row)
      }
    }

    if (uuidRows.length > 0) {
      // Use ignoreDuplicates so revlog re-insert never needs an UPDATE RLS policy
      await adapter.upsertRows('revlog', userId, uuidRows, {
        onConflict: 'id',
        ignoreDuplicates: true,
      })
    }

    if (identityRows.length > 0) {
      const stripped = identityRows.map((row) => {
        const copy: Row = { ...row }
        delete copy['id']
        return copy
      })
      const inserted = await adapter.insertRows('revlog', userId, stripped)
      // Mutate stored row IDs in place so a subsequent Undo deletes the new identity IDs
      for (let i = 0; i < identityRows.length && i < inserted.length; i += 1) {
        if (inserted[i]?.id !== undefined) {
          identityRows[i].id = inserted[i].id
        }
      }
    }
    return
  }

  await adapter.upsertRows(table, userId, rows, { onConflict: 'id' })
}

async function applyUpdatesForTable(
  table: CollectionTable,
  userId: string,
  updates: readonly RowUpdate[],
  direction: 'undo' | 'redo',
  adapter: UndoDbAdapter,
): Promise<void> {
  if (updates.length === 0) return

  const targetRows = updates.map((u) =>
    direction === 'undo' ? u.before : u.after,
  )

  if (table === 'cards') {
    const sourceById = new Map<string, Row>()
    for (const u of updates) {
      const source = direction === 'undo' ? u.after : u.before
      const id = String(source.id ?? '')
      if (id) sourceById.set(id, source)
    }
    await applyCardUpdatesWithOrdSafety(userId, targetRows, sourceById, adapter)
    return
  }

  await adapter.upsertRows(table, userId, targetRows, { onConflict: 'id' })
}

/**
 * Applies the exact inverse of `entry.changes` in strict FK-safe order:
 * 1. Delete `inserted` child rows (child-first: revlog -> cards -> deck_daily_overrides -> notes)
 * 2. Re-insert `deleted` parent rows (parent-first: note_types -> deck_presets -> decks -> notes)
 * 3. Restore `updated` rows back to `before` (parent-first, with 2-phase `cards.ord` safety)
 * 4. Delete `inserted` parent rows (child-first: decks -> deck_presets -> note_types)
 * 5. Re-insert `deleted` child rows (parent-first: deck_daily_overrides -> cards -> revlog)
 */
export async function applyUndo(
  entry: UndoEntry,
  adapter: UndoDbAdapter = supabaseUndoAdapter,
): Promise<void> {
  const byTable = new Map<CollectionTable, TableChange>()
  for (const change of entry.changes) {
    byTable.set(change.table, change)
  }

  // 1. Delete inserted child rows (child-first)
  for (const table of CHILD_TABLES_DELETE_ORDER) {
    const change = byTable.get(table)
    if (!change || change.inserted.length === 0) continue
    await adapter.deleteByIds(
      table,
      entry.userId,
      change.inserted.map((r) => String(r.id)),
    )
  }

  // 2. Re-insert deleted parent rows (parent-first)
  for (const table of PARENT_TABLES_ORDER) {
    const change = byTable.get(table)
    if (!change || change.deleted.length === 0) continue
    await reinsertTableRows(table, entry.userId, change.deleted, adapter)
  }

  // 3. Restore updated rows to `before` (parent-first)
  for (const table of COLLECTION_TABLES_PARENT_FIRST) {
    const change = byTable.get(table)
    if (!change || change.updated.length === 0) continue
    await applyUpdatesForTable(table, entry.userId, change.updated, 'undo', adapter)
  }

  // 4. Delete inserted parent rows (child-first)
  for (const table of PARENT_TABLES_DELETE_ORDER) {
    const change = byTable.get(table)
    if (!change || change.inserted.length === 0) continue
    await adapter.deleteByIds(
      table,
      entry.userId,
      change.inserted.map((r) => String(r.id)),
    )
  }

  // 5. Re-insert deleted child rows (parent-first)
  for (const table of CHILD_TABLES_INSERT_ORDER) {
    const change = byTable.get(table)
    if (!change || change.deleted.length === 0) continue
    await reinsertTableRows(table, entry.userId, change.deleted, adapter)
  }
}

/**
 * Replays `entry.changes` in strict FK-safe order:
 * 1. Delete `deleted` child rows (child-first: revlog -> cards -> deck_daily_overrides -> notes)
 * 2. Re-insert `inserted` parent rows (parent-first: note_types -> deck_presets -> decks -> notes)
 * 3. Apply `updated` rows to `after` (parent-first, with 2-phase `cards.ord` safety)
 * 4. Delete `deleted` parent rows (child-first: decks -> deck_presets -> note_types)
 * 5. Re-insert `inserted` child rows (parent-first: deck_daily_overrides -> cards -> revlog)
 */
export async function applyRedo(
  entry: UndoEntry,
  adapter: UndoDbAdapter = supabaseUndoAdapter,
): Promise<void> {
  const byTable = new Map<CollectionTable, TableChange>()
  for (const change of entry.changes) {
    byTable.set(change.table, change)
  }

  // 1. Delete deleted child rows (child-first)
  for (const table of CHILD_TABLES_DELETE_ORDER) {
    const change = byTable.get(table)
    if (!change || change.deleted.length === 0) continue
    await adapter.deleteByIds(
      table,
      entry.userId,
      change.deleted.map((r) => String(r.id)),
    )
  }

  // 2. Re-insert inserted parent rows (parent-first)
  for (const table of PARENT_TABLES_ORDER) {
    const change = byTable.get(table)
    if (!change || change.inserted.length === 0) continue
    await reinsertTableRows(table, entry.userId, change.inserted, adapter)
  }

  // 3. Apply updated rows to `after` (parent-first)
  for (const table of COLLECTION_TABLES_PARENT_FIRST) {
    const change = byTable.get(table)
    if (!change || change.updated.length === 0) continue
    await applyUpdatesForTable(table, entry.userId, change.updated, 'redo', adapter)
  }

  // 4. Delete deleted parent rows (child-first)
  for (const table of PARENT_TABLES_DELETE_ORDER) {
    const change = byTable.get(table)
    if (!change || change.deleted.length === 0) continue
    await adapter.deleteByIds(
      table,
      entry.userId,
      change.deleted.map((r) => String(r.id)),
    )
  }

  // 5. Re-insert inserted child rows (parent-first)
  for (const table of CHILD_TABLES_INSERT_ORDER) {
    const change = byTable.get(table)
    if (!change || change.inserted.length === 0) continue
    await reinsertTableRows(table, entry.userId, change.inserted, adapter)
  }
}

// ============================================================================
// Global Reactive Undo/Redo Store (shared by DB layer & React UndoContext)
// ============================================================================

export interface UndoHistoryCallbacks {
  onUndoSuccess?: (entry: UndoEntry) => void
  onRedoSuccess?: (entry: UndoEntry) => void
  onUndoError?: (entry: UndoEntry, error: unknown) => void
  onRedoError?: (entry: UndoEntry, error: unknown) => void
}

let undoStack: UndoEntry[] = []
let redoStack: UndoEntry[] = []
let isUndoing = false
let isRedoing = false
let undoVersion = 0
let lastHistoryEvent: UndoHistoryEvent | null = null
let activeCallbacks: UndoHistoryCallbacks = {}
let activeAdapter: UndoDbAdapter = supabaseUndoAdapter

const listeners = new Set<() => void>()
const eventListeners = new Set<(event: UndoHistoryEvent) => void>()

let cachedSnapshot: UndoHistorySnapshot = buildSnapshot()

function buildSnapshot(): UndoHistorySnapshot {
  return {
    undoStack,
    redoStack,
    canUndo: undoStack.length > 0,
    topUndoLabel:
      undoStack.length > 0 ? undoStack[undoStack.length - 1].label : null,
    canRedo: redoStack.length > 0,
    topRedoLabel:
      redoStack.length > 0 ? redoStack[redoStack.length - 1].label : null,
    isUndoing,
    isRedoing,
    isBusy: isUndoing || isRedoing,
    undoVersion,
    lastHistoryEvent,
  }
}

function emitChange(): void {
  cachedSnapshot = buildSnapshot()
  for (const listener of listeners) {
    listener()
  }
}

export function subscribeUndoHistory(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function subscribeUndoHistoryEvent(
  listener: (event: UndoHistoryEvent) => void,
): () => void {
  eventListeners.add(listener)
  return () => {
    eventListeners.delete(listener)
  }
}

function emitHistoryEvent(event: UndoHistoryEvent): void {
  for (const listener of eventListeners) {
    listener(event)
  }
}

export function getUndoHistorySnapshot(): UndoHistorySnapshot {
  return cachedSnapshot
}

export function setUndoHistoryCallbacks(callbacks: UndoHistoryCallbacks): void {
  activeCallbacks = callbacks
}

/** Internal test helper to inject a mock DB adapter for `performGlobalUndo`/`performGlobalRedo`. */
export function setUndoDbAdapterForTesting(adapter: UndoDbAdapter): void {
  activeAdapter = adapter
}

export function pushUndoEntry(entry: UndoEntry): void {
  if (entry.changes.length === 0) return
  undoStack = [...undoStack, entry].slice(-MAX_HISTORY_ENTRIES)
  if (redoStack.length > 0) {
    redoStack = []
  }
  emitChange()
}

export function clearUndoHistory(): void {
  if (undoStack.length === 0 && redoStack.length === 0) return
  undoStack = []
  redoStack = []
  emitChange()
}

/**
 * Executes a collection mutation inside a tracked row-diff transaction and
 * pushes a single atomic `UndoEntry` onto the Global Undo stack (clearing Redo).
 *
 * If the callback throws, nothing is pushed to the Undo stack.
 * If the callback makes zero collection-table row changes, no empty entry is pushed.
 */
export async function withUndo<T>(
  label: string | ((result: T) => string),
  userId: string,
  fn: (tx: UndoTx) => Promise<T>,
  options?: WithUndoOptions,
): Promise<T> {
  const adapter = options?.adapter ?? activeAdapter
  const acc = new UndoChangeAccumulator()
  const tx = createUndoTx(userId, acc, adapter)

  const result = await fn(tx)

  if (!options?.skipHistoryPush) {
    const changes = acc.buildChanges()
    if (changes.length > 0) {
      const resolvedLabel =
        typeof label === 'function' ? label(result) : label
      pushUndoEntry({
        id: generateEntryId(),
        userId,
        label: resolvedLabel,
        timestamp: Date.now(),
        changes,
        meta: options?.meta,
      })
    }
  }

  return result
}

/**
 * Extracts the card ID that StudyScreen should pin to the front of the queue
 * after a DB Undo. Prioritizes the `card_id` of any reverted `revlog` row
 * (preferring rated reviews with `rating > 0`), then falls back to `entry.meta?.cardId`.
 */
export function extractFocusCardIdForUndo(entry: UndoEntry): string | null {
  const revlogChange = entry.changes.find(
    (c) => c.table === 'revlog' && c.inserted.length > 0,
  )
  if (revlogChange) {
    const ratedRow = revlogChange.inserted.find(
      (r) => Number(r.rating ?? 0) > 0 && typeof r.card_id === 'string' && r.card_id,
    )
    if (ratedRow && typeof ratedRow.card_id === 'string') {
      return ratedRow.card_id
    }
    const firstWithCard = revlogChange.inserted.find(
      (r) => typeof r.card_id === 'string' && r.card_id,
    )
    if (firstWithCard && typeof firstWithCard.card_id === 'string') {
      return firstWithCard.card_id
    }
  }
  return entry.meta?.cardId ?? null
}

export async function performGlobalUndo(
  adapter: UndoDbAdapter = activeAdapter,
): Promise<UndoEntry | null> {
  if (isUndoing || isRedoing || undoStack.length === 0) return null

  const top = undoStack[undoStack.length - 1]
  undoStack = undoStack.slice(0, -1)
  isUndoing = true
  emitChange()

  try {
    await applyUndo(top, adapter)
    redoStack = [...redoStack, top].slice(-MAX_HISTORY_ENTRIES)
    undoVersion += 1
    const event: UndoHistoryEvent = {
      version: undoVersion,
      direction: 'undo',
      entry: top,
      focusCardId: extractFocusCardIdForUndo(top),
    }
    lastHistoryEvent = event
    isUndoing = false
    emitChange()
    emitHistoryEvent(event)
    activeCallbacks.onUndoSuccess?.(top)
    return top
  } catch (err: unknown) {
    undoStack = [...undoStack, top].slice(-MAX_HISTORY_ENTRIES)
    isUndoing = false
    emitChange()
    activeCallbacks.onUndoError?.(top, err)
    return null
  }
}

export async function performGlobalRedo(
  adapter: UndoDbAdapter = activeAdapter,
): Promise<UndoEntry | null> {
  if (isUndoing || isRedoing || redoStack.length === 0) return null

  const top = redoStack[redoStack.length - 1]
  redoStack = redoStack.slice(0, -1)
  isRedoing = true
  emitChange()

  try {
    await applyRedo(top, adapter)
    undoStack = [...undoStack, top].slice(-MAX_HISTORY_ENTRIES)
    undoVersion += 1
    const event: UndoHistoryEvent = {
      version: undoVersion,
      direction: 'redo',
      entry: top,
      focusCardId: null,
    }
    lastHistoryEvent = event
    isRedoing = false
    emitChange()
    emitHistoryEvent(event)
    activeCallbacks.onRedoSuccess?.(top)
    return top
  } catch (err: unknown) {
    redoStack = [...redoStack, top].slice(-MAX_HISTORY_ENTRIES)
    isRedoing = false
    emitChange()
    activeCallbacks.onRedoError?.(top, err)
    return null
  }
}
