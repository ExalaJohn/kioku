import type { CardFlag } from '../types/kioku'

export type BrowseStatusChip =
  | 'all'
  | 'new'
  | 'learning'
  | 'review'
  | 'due'
  | 'suspended'
  | 'buried'
  | 'duplicates'

export type BrowseSortMode =
  | 'added-asc'
  | 'added-desc'
  | 'note-type'
  | 'due-asc'
  | 'state'

export type BrowseFlagFilter = 'all' | 'flagged' | CardFlag

export interface PersistedBrowseViewState {
  filterDeckId: string | 'all'
  filterNoteTypeId: string | 'all'
  filterFlag: BrowseFlagFilter
  statusChip: BrowseStatusChip
  sortMode: BrowseSortMode
  sortExplicit?: boolean
  searchQuery: string
  scrollY: number
}

const VALID_STATUS_CHIPS = new Set<BrowseStatusChip>([
  'all',
  'new',
  'learning',
  'review',
  'due',
  'suspended',
  'buried',
  'duplicates',
])

const VALID_SORT_MODES = new Set<BrowseSortMode>([
  'added-asc',
  'added-desc',
  'note-type',
  'due-asc',
  'state',
])

function getBrowseStateStorageKey(userId: string): string {
  return `kioku-browse-view:${userId}`
}

export function createDefaultBrowseViewState(
  deckId: string | 'all' = 'all',
): PersistedBrowseViewState {
  return {
    filterDeckId: deckId,
    filterNoteTypeId: 'all',
    filterFlag: 'all',
    statusChip: 'all',
    sortMode: 'added-asc',
    sortExplicit: false,
    searchQuery: '',
    scrollY: 0,
  }
}

function isValidFlagFilter(value: unknown): value is BrowseFlagFilter {
  if (value === 'all' || value === 'flagged') return true
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 7
  )
}

export function readPersistedBrowseViewState(
  userId: string,
): PersistedBrowseViewState | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.sessionStorage.getItem(getBrowseStateStorageKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    const rec = parsed as Record<string, unknown>

    const filterDeckId =
      typeof rec.filterDeckId === 'string' && rec.filterDeckId.length > 0
        ? rec.filterDeckId
        : 'all'
    const filterNoteTypeId =
      typeof rec.filterNoteTypeId === 'string' && rec.filterNoteTypeId.length > 0
        ? rec.filterNoteTypeId
        : 'all'
    const filterFlag: BrowseFlagFilter = isValidFlagFilter(rec.filterFlag)
      ? rec.filterFlag
      : 'all'
    const statusChip: BrowseStatusChip =
      typeof rec.statusChip === 'string' &&
      VALID_STATUS_CHIPS.has(rec.statusChip as BrowseStatusChip)
        ? (rec.statusChip as BrowseStatusChip)
        : 'all'
    const sortMode: BrowseSortMode =
      typeof rec.sortMode === 'string' &&
      VALID_SORT_MODES.has(rec.sortMode as BrowseSortMode)
        ? (rec.sortMode as BrowseSortMode)
        : 'added-asc'
    const sortExplicit = rec.sortExplicit === true
    const searchQuery = typeof rec.searchQuery === 'string' ? rec.searchQuery : ''
    const scrollY =
      typeof rec.scrollY === 'number' &&
      Number.isFinite(rec.scrollY) &&
      rec.scrollY >= 0
        ? Math.round(rec.scrollY)
        : 0

    return {
      filterDeckId,
      filterNoteTypeId,
      filterFlag,
      statusChip,
      sortMode,
      sortExplicit,
      searchQuery,
      scrollY,
    }
  } catch {
    return null
  }
}

export function writePersistedBrowseViewState(
  userId: string,
  state: PersistedBrowseViewState,
): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(
      getBrowseStateStorageKey(userId),
      JSON.stringify(state),
    )
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function clearPersistedBrowseViewState(userId: string): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(getBrowseStateStorageKey(userId))
  } catch {
    // Ignore storage errors
  }
}
