import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react'
import { useUndo } from '../contexts/UndoContext'
import {
  createDeck,
  DELETE_DECK_UNDO_CARD_CAP,
  fetchBuriedCardsInDecks,
  fetchUserDeckRows,
  redoDeckSubtreeRenameSnapshot,
  reinsertDeckRows,
  renameDeckSubtree,
  restoreCardsBuriedSnapshots,
  restoreDeckSubtreeNamesSnapshot,
  restoreDeletedDeckSubtreeSnapshot,
  snapshotDeckSubtreeForDeletion,
  unburyDeckSubtree,
  undoCreateDecksSafely,
} from '../lib/db'
import {
  fetchDeckPresets,
  snoozePresetOptimizationReminder,
} from '../lib/deckOptions'
import {
  buildDeckTree,
  formatHierarchicalDeckOptionLabel,
  getDeckParentName,
  getHierarchicalDeckOptions,
  getSubtreeDeckIds,
  isDescendantDeck,
  isSameOrDescendantDeck,
  type DeckTreeNode,
} from '../lib/deckTree'
import { deleteDeckSubtree } from '../lib/deleteService'
import { formatFriendlyError } from '../lib/errors'
import {
  evaluatePresetOptimizeStatus,
  fetchValidReviewCountsByPreset,
} from '../lib/fsrsOptimizer'
import type { DeckWithCounts, NoteType } from '../types/kioku'
import { DeckOptionsModal } from './DeckOptionsModal'
import { ExportModal } from './ExportModal'
import { ImportModal } from './ImportModal'
import { QueueCounters } from './QueueCounters'

interface DecksPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  loading: boolean
  driveReauthNeeded?: boolean
  onRefreshDecks: () => Promise<void>
  onStudyDeck: (deckId: string) => void
  onBrowseDeck: (deckId: string) => void
  onOpenBackups: () => void
  onNotify: (
    text: string,
    tone?: 'success' | 'info',
    options?: { canUndo?: boolean },
  ) => void
}

const COLLAPSED_STORAGE_KEY = 'kioku-collapsed-decks'

function loadCollapsedIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === 'string'))
    }
  } catch {
    // Ignore storage read errors
  }
  return new Set()
}

function saveCollapsedIds(ids: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(
      COLLAPSED_STORAGE_KEY,
      JSON.stringify(Array.from(ids)),
    )
  } catch {
    // Ignore storage write errors
  }
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  )
}

function GripIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="9" cy="6" r="1.5" />
      <circle cx="15" cy="6" r="1.5" />
      <circle cx="9" cy="12" r="1.5" />
      <circle cx="15" cy="12" r="1.5" />
      <circle cx="9" cy="18" r="1.5" />
      <circle cx="15" cy="18" r="1.5" />
    </svg>
  )
}

function DotsIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="5" cy="12" r="1.75" />
      <circle cx="12" cy="12" r="1.75" />
      <circle cx="19" cy="12" r="1.75" />
    </svg>
  )
}

function GearIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  )
}

interface FlattenedRow {
  node: DeckTreeNode
  hasChildren: boolean
  isCollapsed: boolean
}

export function DecksPage({
  userId,
  decks,
  noteTypes,
  loading,
  driveReauthNeeded = false,
  onRefreshDecks,
  onStudyDeck,
  onBrowseDeck,
  onOpenBackups,
  onNotify,
}: DecksPageProps) {
  const { pushUndo, clearUndo } = useUndo()
  const [showNewDeckForm, setShowNewDeckForm] = useState(false)
  const [showImportModal, setShowImportModal] = useState(false)
  const [showExportModal, setShowExportModal] = useState(false)

  const [newDeckName, setNewDeckName] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(loadCollapsedIds)
  const [openMenuDeckId, setOpenMenuDeckId] = useState<string | null>(null)
  const [optionsDeckId, setOptionsDeckId] = useState<string | null>(null)
  const [optionsFocusSection, setOptionsFocusSection] = useState<'fsrs' | null>(null)

  // FSRS-6 Optimize Suggester banner state
  const [optimizeSuggestions, setOptimizeSuggestions] = useState<
    Array<{
      presetId: string
      presetName: string
      totalReviews: number
      targetDeckId: string
    }>
  >([])
  const [snoozingSuggestion, setSnoozingSuggestion] = useState(false)
  const [suggestionRefreshTick, setSuggestionRefreshTick] = useState(0)

  // Rename modal state
  const [renamingNode, setRenamingNode] = useState<DeckTreeNode | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)

  // Move modal state (Touch/Android + Desktop)
  const [movingNode, setMovingNode] = useState<DeckTreeNode | null>(null)
  const [moveTargetParentId, setMoveTargetParentId] = useState<string>('')
  const [moving, setMoving] = useState(false)

  // Delete confirmation modal state
  const [deletingNode, setDeletingNode] = useState<DeckTreeNode | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [unburyingDeckId, setUnburyingDeckId] = useState<string | null>(null)

  // Drag-and-drop state (Desktop)
  const [draggingDeckId, setDraggingDeckId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | 'root' | null>(null)
  const [dropping, setDropping] = useState(false)

  const newDeckInputRef = useRef<HTMLInputElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)

  const tree = useMemo(
    () => buildDeckTree(decks, undefined, { preAggregatedQueueCounts: true }),
    [decks],
  )

  const nodeById = useMemo(() => {
    const map = new Map<string, DeckTreeNode>()
    function walk(nodes: readonly DeckTreeNode[]) {
      for (const node of nodes) {
        map.set(node.id, node)
        walk(node.children)
      }
    }
    walk(tree)
    return map
  }, [tree])

  const visibleRows = useMemo<FlattenedRow[]>(() => {
    const rows: FlattenedRow[] = []
    function walk(nodes: readonly DeckTreeNode[]) {
      for (const node of nodes) {
        const hasChildren = node.children.length > 0
        const isCollapsed = hasChildren && collapsedIds.has(node.id)
        rows.push({ node, hasChildren, isCollapsed })
        if (hasChildren && !isCollapsed) {
          walk(node.children)
        }
      }
    }
    walk(tree)
    return rows
  }, [tree, collapsedIds])

  const hierarchicalOptions = useMemo(
    () => getHierarchicalDeckOptions(decks),
    [decks],
  )

  useEffect(() => {
    if (showNewDeckForm) {
      const input = newDeckInputRef.current
      if (input) {
        input.focus()
        const len = input.value.length
        input.setSelectionRange(len, len)
      }
    }
  }, [showNewDeckForm, newDeckName])

  useEffect(() => {
    if (renamingNode) {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [renamingNode])

  // Close row dropdown menu when clicking outside or pressing Escape
  useEffect(() => {
    if (!openMenuDeckId) return
    function handlePointerDown(event: MouseEvent) {
      const target = event.target as HTMLElement | null
      if (!target?.closest('[data-deck-menu-root]')) {
        setOpenMenuDeckId(null)
      }
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpenMenuDeckId(null)
      }
    }
    window.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKey)
    return () => {
      window.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKey)
    }
  }, [openMenuDeckId])

  function toggleCollapse(deckId: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(deckId)) {
        next.delete(deckId)
      } else {
        next.add(deckId)
      }
      saveCollapsedIds(next)
      return next
    })
  }

  function startNewSubdeck(parentNode: DeckTreeNode) {
    setOpenMenuDeckId(null)
    setError(null)
    setNewDeckName(`${parentNode.fullName}::`)
    setShowNewDeckForm(true)
    // Expand parent if collapsed so new subdeck will be immediately visible
    if (collapsedIds.has(parentNode.id)) {
      toggleCollapse(parentNode.id)
    }
  }

  function startRename(node: DeckTreeNode) {
    setOpenMenuDeckId(null)
    setError(null)
    setRenamingNode(node)
    setRenameValue(node.fullName)
  }

  function startMove(node: DeckTreeNode) {
    setOpenMenuDeckId(null)
    setError(null)
    setMovingNode(node)
    const currentParentName = getDeckParentName(node.fullName)
    const currentParent = currentParentName
      ? decks.find(
          (d) => d.name.toLowerCase() === currentParentName.toLowerCase(),
        )
      : null
    setMoveTargetParentId(currentParent?.id ?? '')
  }

  async function handleCreateDeck(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)

    const trimmed = newDeckName.trim()
    if (!trimmed) {
      setError('Enter a name for the new deck.')
      return
    }

    setCreating(true)
    try {
      const result = await createDeck(userId, trimmed)
      const createdDeckIds = [result.deck.id, ...result.createdAncestorIds]
      pushUndo({
        label: 'Create Deck',
        deckId: result.deck.id,
        undo: async () => {
          await undoCreateDecksSafely(userId, createdDeckIds)
        },
        redo: async () => {
          await reinsertDeckRows(userId, result.createdDeckRows)
        },
      })
      setNewDeckName('')
      setShowNewDeckForm(false)
      await onRefreshDecks()
      onNotify(`Deck "${result.deck.name}" created`, 'success', {
        canUndo: true,
      })
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to create deck.'))
    } finally {
      setCreating(false)
    }
  }

  async function renameSubtreeWithUndo(
    targetNode: DeckTreeNode,
    nextFullName: string,
    undoLabel: 'Rename Deck' | 'Move Deck',
  ) {
    const previousDeckIdSet = new Set(decks.map((d) => d.id))
    const subtreeIdSet = new Set(getSubtreeDeckIds(targetNode.deck, decks))
    const subtreeSnapshots = decks
      .filter((d) => subtreeIdSet.has(d.id))
      .map((d) => ({ id: d.id, name: d.name }))

    const res = await renameDeckSubtree(targetNode.id, nextFullName)
    if (res.renamed_count > 0) {
      const afterRows = await fetchUserDeckRows(userId)
      const autoCreatedParentRows = afterRows.filter(
        (row) => !previousDeckIdSet.has(String(row.id)),
      )
      const autoCreatedParentIds = autoCreatedParentRows.map((row) =>
        String(row.id),
      )
      const afterSubtreeSnapshots = afterRows
        .filter((row) => subtreeIdSet.has(String(row.id)))
        .map((row) => ({ id: String(row.id), name: String(row.name) }))

      pushUndo({
        label: undoLabel,
        deckId: targetNode.id,
        undo: async () => {
          await restoreDeckSubtreeNamesSnapshot(
            userId,
            subtreeSnapshots,
            autoCreatedParentIds,
          )
        },
        redo: async () => {
          await redoDeckSubtreeRenameSnapshot(
            userId,
            afterSubtreeSnapshots,
            autoCreatedParentRows,
          )
        },
      })
    }
    return res
  }

  async function handleSubmitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!renamingNode || renaming) return
    setError(null)

    const trimmed = renameValue.trim()
    if (!trimmed) {
      setError('Deck name cannot be empty.')
      return
    }

    setRenaming(true)
    try {
      const res = await renameSubtreeWithUndo(
        renamingNode,
        trimmed,
        'Rename Deck',
      )
      setRenamingNode(null)
      await onRefreshDecks()
      onNotify(
        res.renamed_count > 1
          ? `Renamed to "${res.new_name}" (+ ${res.renamed_count - 1} subdecks)`
          : `Renamed to "${res.new_name}"`,
        'success',
        res.renamed_count > 0 ? { canUndo: true } : undefined,
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to rename deck.'))
    } finally {
      setRenaming(false)
    }
  }

  async function handleSubmitMove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!movingNode || moving) return
    setError(null)

    const targetParent = moveTargetParentId
      ? (decks.find((d) => d.id === moveTargetParentId) ?? null)
      : null
    const nextFullName = targetParent
      ? `${targetParent.name}::${movingNode.leafName}`
      : movingNode.leafName

    if (nextFullName.toLowerCase() === movingNode.fullName.toLowerCase()) {
      setMovingNode(null)
      return
    }

    setMoving(true)
    try {
      const res = await renameSubtreeWithUndo(
        movingNode,
        nextFullName,
        'Move Deck',
      )
      setMovingNode(null)
      await onRefreshDecks()
      onNotify(
        targetParent
          ? `Moved "${movingNode.leafName}" under "${targetParent.name}"`
          : `Moved "${res.new_name}" to top level`,
        'success',
        res.renamed_count > 0 ? { canUndo: true } : undefined,
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to move deck.'))
    } finally {
      setMoving(false)
    }
  }

  async function handleUnburyDeck(node: DeckTreeNode) {
    if (unburyingDeckId) return
    setOpenMenuDeckId(null)
    setError(null)
    setUnburyingDeckId(node.id)
    try {
      const subtreeIds = getSubtreeDeckIds(node.deck, decks)
      const buriedSnapshots = await fetchBuriedCardsInDecks(userId, subtreeIds)
      const count = await unburyDeckSubtree(userId, subtreeIds)
      if (buriedSnapshots.length > 0) {
        const afterUnburiedSnapshots = buriedSnapshots.map((snap) => ({
          id: snap.id,
          buried_until: null,
          buried_until_date: null,
        }))
        pushUndo({
          label: 'Unbury All',
          deckId: node.id,
          undo: async () => {
            await restoreCardsBuriedSnapshots(userId, buriedSnapshots)
          },
          redo: async () => {
            await restoreCardsBuriedSnapshots(userId, afterUnburiedSnapshots)
          },
        })
      }
      await onRefreshDecks()
      onNotify(
        `Unburied ${count} ${count === 1 ? 'card' : 'cards'} in "${node.leafName}"`,
        'info',
        buriedSnapshots.length > 0 ? { canUndo: true } : undefined,
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to unbury cards.'))
    } finally {
      setUnburyingDeckId(null)
    }
  }

  async function handleConfirmDelete() {
    if (!deletingNode || deleting) return
    setError(null)
    setDeleting(true)
    try {
      const subtreeIds = getSubtreeDeckIds(deletingNode.deck, decks)
      const deletedName = deletingNode.fullName
      const snapResult = await snapshotDeckSubtreeForDeletion(
        userId,
        subtreeIds,
        DELETE_DECK_UNDO_CARD_CAP,
      )
      await deleteDeckSubtree(userId, subtreeIds)
      if (snapResult.exceedsCap) {
        clearUndo()
      } else {
        pushUndo({
          label: 'Delete Deck',
          deckId: deletingNode.id,
          undo: async () => {
            await restoreDeletedDeckSubtreeSnapshot(userId, snapResult.snapshot)
          },
          redo: async () => {
            await deleteDeckSubtree(userId, subtreeIds)
          },
        })
      }
      setDeletingNode(null)
      await onRefreshDecks()
      onNotify(
        subtreeIds.length > 1
          ? `Deleted "${deletedName}" and ${subtreeIds.length - 1} subdecks`
          : `Deleted "${deletedName}"`,
        'info',
        snapResult.exceedsCap ? undefined : { canUndo: true },
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete deck.'))
    } finally {
      setDeleting(false)
    }
  }

  // Drag-and-drop helpers
  const draggingNode = draggingDeckId ? (nodeById.get(draggingDeckId) ?? null) : null

  function isValidDropOnNode(
    dragged: DeckTreeNode | null,
    target: DeckTreeNode,
  ): boolean {
    if (!dragged) return false
    if (dragged.id === target.id) return false
    if (isDescendantDeck(target.fullName, dragged.fullName)) return false
    const currentParent = getDeckParentName(dragged.fullName)
    if (currentParent && currentParent.toLowerCase() === target.fullName.toLowerCase()) {
      return false
    }
    return true
  }

  function handleDragStart(event: DragEvent<HTMLLIElement>, node: DeckTreeNode) {
    const origin = event.target as HTMLElement | null
    if (origin?.closest('button, a, input, select, [data-deck-menu-root]')) {
      event.preventDefault()
      return
    }
    setOpenMenuDeckId(null)
    setDraggingDeckId(node.id)
    setDropTargetId(null)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', node.id)
  }

  function handleDragEnd() {
    setDraggingDeckId(null)
    setDropTargetId(null)
  }

  function handleRowDragOver(
    event: DragEvent<HTMLLIElement>,
    targetNode: DeckTreeNode,
  ) {
    if (!isValidDropOnNode(draggingNode, targetNode)) {
      if (dropTargetId === targetNode.id) {
        setDropTargetId(null)
      }
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (dropTargetId !== targetNode.id) {
      setDropTargetId(targetNode.id)
    }
  }

  async function handleRowDrop(
    event: DragEvent<HTMLLIElement>,
    targetNode: DeckTreeNode,
  ) {
    event.preventDefault()
    const dragged = draggingNode
    setDraggingDeckId(null)
    setDropTargetId(null)

    if (!dragged || dropping || !isValidDropOnNode(dragged, targetNode)) {
      return
    }

    const nextFullName = `${targetNode.fullName}::${dragged.leafName}`
    setError(null)
    setDropping(true)
    try {
      const res = await renameSubtreeWithUndo(
        dragged,
        nextFullName,
        'Move Deck',
      )
      if (collapsedIds.has(targetNode.id)) {
        toggleCollapse(targetNode.id)
      }
      await onRefreshDecks()
      onNotify(
        `Moved "${dragged.leafName}" under "${targetNode.fullName}"`,
        'success',
        res.renamed_count > 0 ? { canUndo: true } : undefined,
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to move deck.'))
    } finally {
      setDropping(false)
    }
  }

  async function handleRootDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    const dragged = draggingNode
    setDraggingDeckId(null)
    setDropTargetId(null)

    if (!dragged || dropping || dragged.depth === 0) {
      return
    }

    setError(null)
    setDropping(true)
    try {
      const res = await renameSubtreeWithUndo(
        dragged,
        dragged.leafName,
        'Move Deck',
      )
      await onRefreshDecks()
      onNotify(
        `Moved "${dragged.leafName}" to top level`,
        'success',
        res.renamed_count > 0 ? { canUndo: true } : undefined,
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to move deck to top level.'))
    } finally {
      setDropping(false)
    }
  }

  const validMoveParentOptions = useMemo(() => {
    if (!movingNode) return []
    return hierarchicalOptions.filter(
      (opt) => !isSameOrDescendantDeck(opt.fullName, movingNode.fullName),
    )
  }, [movingNode, hierarchicalOptions])

  // Check FSRS-6 optimization eligibility across user presets (non-blocking)
  useEffect(() => {
    if (loading || decks.length === 0) return

    let cancelled = false

    fetchDeckPresets(userId)
      .then(async (presets) => {
        if (cancelled || presets.length === 0) return
        const reviewCounts = await fetchValidReviewCountsByPreset(
          userId,
          presets,
          decks,
        )
        if (cancelled) return

        const defaultPresetId =
          presets.find((p) => p.is_default)?.id ?? presets[0]?.id ?? null
        const orderedDeckIds = hierarchicalOptions.map((o) => o.id)
        const deckById = new Map(decks.map((d) => [d.id, d]))

        const eligible: Array<{
          presetId: string
          presetName: string
          totalReviews: number
          targetDeckId: string
        }> = []

        for (const preset of presets) {
          const totalReviews = reviewCounts.get(preset.id) ?? 0
          const status = evaluatePresetOptimizeStatus(preset, totalReviews)
          if (!status.eligible) continue

          const matchingDeckId =
            orderedDeckIds.find((id) => {
              const d = deckById.get(id)
              if (!d) return false
              return (d.preset_id ?? defaultPresetId) === preset.id
            }) ?? null

          if (matchingDeckId) {
            eligible.push({
              presetId: preset.id,
              presetName: preset.name,
              totalReviews,
              targetDeckId: matchingDeckId,
            })
          }
        }

        if (!cancelled) {
          setOptimizeSuggestions(eligible)
        }
      })
      .catch(() => {
        // Non-intrusive suggester: silently ignore transient errors
      })

    return () => {
      cancelled = true
    }
  }, [userId, decks, loading, hierarchicalOptions, suggestionRefreshTick])

  async function handleSnoozeOptimizeSuggestions() {
    if (snoozingSuggestion || optimizeSuggestions.length === 0) return
    setSnoozingSuggestion(true)
    try {
      await Promise.all(
        optimizeSuggestions.map((s) =>
          snoozePresetOptimizationReminder(userId, s.presetId, 30),
        ),
      )
      setOptimizeSuggestions([])
      onNotify('Optimization reminder snoozed for 30 days', 'info')
    } catch (err: unknown) {
      setError(
        formatFriendlyError(err, 'Unable to snooze optimization reminder.'),
      )
    } finally {
      setSnoozingSuggestion(false)
    }
  }

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-baseline gap-2.5">
            <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
              Decks
            </h1>
            <span className="text-xs tracking-wider text-text-muted">デッキ</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => setShowImportModal(true)}
            className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
          >
            Import
          </button>

          <button
            type="button"
            onClick={() => setShowExportModal(true)}
            className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
          >
            Export
          </button>

          <button
            type="button"
            onClick={onOpenBackups}
            title={
              driveReauthNeeded
                ? 'Google Drive needs reconnection'
                : 'Backups'
            }
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
          >
            <span>Backups</span>
            {driveReauthNeeded && (
              <span
                aria-label="Google Drive reconnection needed"
                className="h-2 w-2 rounded-full bg-stamp"
              />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setError(null)
              setShowNewDeckForm((prev) => {
                if (prev) setNewDeckName('')
                return !prev
              })
            }}
            aria-expanded={showNewDeckForm}
            className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
          >
            {showNewDeckForm ? 'Close' : '+ New Deck'}
          </button>
        </div>
      </div>

      {!loading && optimizeSuggestions.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-accent/35 bg-surface px-3.5 py-2.5 text-xs"
        >
          <p className="min-w-0 flex-1 text-text">
            {optimizeSuggestions.length === 1 ? (
              <>
                <span className="font-medium">
                  {optimizeSuggestions[0].presetName}
                </span>{' '}
                preset is ready to optimize{' '}
                <span className="tabular-nums text-text-muted">
                  ({optimizeSuggestions[0].totalReviews.toLocaleString()} reviews)
                </span>
              </>
            ) : (
              <>
                <span className="font-medium">
                  {optimizeSuggestions[0].presetName}
                </span>{' '}
                and {optimizeSuggestions.length - 1} more{' '}
                {optimizeSuggestions.length - 1 === 1 ? 'preset' : 'presets'}{' '}
                ready to optimize{' '}
                <span className="tabular-nums text-text-muted">
                  (
                  {optimizeSuggestions
                    .reduce((sum, item) => sum + item.totalReviews, 0)
                    .toLocaleString()}{' '}
                  reviews)
                </span>
              </>
            )}
          </p>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={snoozingSuggestion}
              onClick={() => {
                setOptionsFocusSection('fsrs')
                setOptionsDeckId(optimizeSuggestions[0].targetDeckId)
              }}
              className="min-h-[34px] rounded-md border border-accent/60 bg-accent/10 px-3 text-xs font-medium text-accent transition-colors hover:bg-accent hover:text-[#FCFBF8] disabled:opacity-50"
            >
              Optimize
            </button>
            <button
              type="button"
              disabled={snoozingSuggestion}
              onClick={() => void handleSnoozeOptimizeSuggestions()}
              className="min-h-[34px] rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50"
            >
              {snoozingSuggestion ? 'Saving…' : 'Remind in 30d'}
            </button>
          </div>
        </div>
      )}

      {showNewDeckForm && (
        <form
          onSubmit={handleCreateDeck}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setShowNewDeckForm(false)
              setNewDeckName('')
              setError(null)
            }
          }}
          className="space-y-2 rounded-md border border-border bg-surface p-3"
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              ref={newDeckInputRef}
              type="text"
              value={newDeckName}
              onChange={(e) => setNewDeckName(e.target.value)}
              placeholder="Deck or subdeck name (e.g. Japanese::Recall)"
              aria-label="New deck name"
              className="min-h-[44px] min-w-0 flex-1 rounded-md border border-border bg-bg px-3 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowNewDeckForm(false)
                  setNewDeckName('')
                  setError(null)
                }}
                className="min-h-[44px] rounded-md border border-border bg-surface px-3 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creating}
                className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
              >
                {creating ? 'Creating…' : 'Create'}
              </button>
            </div>
          </div>
          <p className="text-[11px] text-text-muted">
            Use <code className="font-mono text-text">::</code> to nest subdecks (e.g.{' '}
            <code className="font-mono text-text">Japanese::Grammar::Recall</code>). Missing parent decks are created automatically.
          </p>
        </form>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
        >
          {error}
        </div>
      )}

      {/* Drag-to-root drop zone (revealed while dragging any subdeck) */}
      {draggingNode && draggingNode.depth > 0 && (
        <div
          onDragOver={(event) => {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            if (dropTargetId !== 'root') {
              setDropTargetId('root')
            }
          }}
          onDragLeave={() => {
            if (dropTargetId === 'root') setDropTargetId(null)
          }}
          onDrop={(event) => void handleRootDrop(event)}
          className={`rounded-md border border-dashed px-4 py-3 text-center text-xs font-medium transition-colors ${
            dropTargetId === 'root'
              ? 'border-accent bg-accent/10 text-accent'
              : 'border-border bg-surface text-text-muted'
          }`}
        >
          Drop here to move to top level
        </div>
      )}

      {loading ? (
        <div className="rounded-md border border-border bg-surface p-10 text-center text-sm text-text-muted">
          Loading decks…
        </div>
      ) : decks.length === 0 ? (
        <div className="rounded-md border border-border bg-surface px-6 py-10 text-center">
          <p className="font-serif text-base font-medium text-text">No decks yet</p>
          <p className="mx-auto mt-1.5 max-w-xs text-sm text-text-muted">
            Create your first deck to organize cards and begin daily spaced repetition.
          </p>
          <button
            type="button"
            onClick={() => setShowNewDeckForm(true)}
            className="mt-5 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
          >
            + New Deck
          </button>
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border bg-surface">
          {visibleRows.map(({ node, hasChildren, isCollapsed }) => {
            const isDragging = draggingDeckId === node.id
            const isValidDrop = dropTargetId === node.id && isValidDropOnNode(draggingNode, node)
            const isMenuOpen = openMenuDeckId === node.id
            const indentPx = Math.min(node.depth, 6) * 20

            return (
              <li
                key={node.id}
                draggable={!dropping}
                onDragStart={(e) => handleDragStart(e, node)}
                onDragEnd={handleDragEnd}
                onDragOver={(e) => handleRowDragOver(e, node)}
                onDragLeave={(e) => {
                  if (
                    dropTargetId === node.id &&
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    setDropTargetId(null)
                  }
                }}
                onDrop={(e) => void handleRowDrop(e, node)}
                className={`relative px-3.5 py-3 transition-colors sm:px-4 ${
                  isDragging
                    ? 'opacity-45'
                    : isValidDrop
                      ? 'bg-accent/10 ring-1 ring-inset ring-accent'
                      : ''
                }`}
              >
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  {/* Left: drag grip + tree indent + chevron + leaf name */}
                  <div
                    className="flex min-w-0 flex-1 items-center gap-1"
                    style={{ paddingLeft: `${indentPx}px` }}
                  >
                    <span
                      title="Drag to nest under another deck"
                      className="hidden cursor-grab items-center justify-center px-0.5 text-text-muted/45 hover:text-text-muted active:cursor-grabbing sm:inline-flex"
                    >
                      <GripIcon />
                    </span>

                    {hasChildren ? (
                      <button
                        type="button"
                        onClick={() => toggleCollapse(node.id)}
                        aria-label={
                          isCollapsed
                            ? `Expand ${node.leafName}`
                            : `Collapse ${node.leafName}`
                        }
                        aria-expanded={!isCollapsed}
                        className="inline-flex min-h-[34px] min-w-[28px] shrink-0 items-center justify-center rounded-sm text-text-muted transition-colors hover:bg-surface-subtle hover:text-text"
                      >
                        <ChevronIcon expanded={!isCollapsed} />
                      </button>
                    ) : (
                      <span
                        aria-hidden="true"
                        className="inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center text-border"
                      >
                        {node.depth > 0 ? '·' : ''}
                      </span>
                    )}

                    <button
                      type="button"
                      onClick={() => onStudyDeck(node.id)}
                      className="group min-w-0 flex-1 text-left focus:outline-none sm:py-0.5"
                    >
                      <div
                        title={node.fullName}
                        className="truncate text-base font-medium leading-snug text-text group-hover:text-accent"
                      >
                        {node.leafName}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-text-muted">
                        <span>
                          {node.totalCount} {node.totalCount === 1 ? 'card' : 'cards'}
                        </span>
                        {node.descendantDeckCount > 0 && (
                          <span>
                            · {node.descendantDeckCount}{' '}
                            {node.descendantDeckCount === 1 ? 'subdeck' : 'subdecks'}
                          </span>
                        )}
                        {node.buriedCount > 0 && (
                          <span className="text-rating-hard">
                            · {node.buriedCount} buried
                          </span>
                        )}
                      </div>
                    </button>
                  </div>

                  {/* Right: rolled-up counters + Study + Row actions */}
                  <div className="flex items-center justify-between gap-2 pl-7 sm:shrink-0 sm:justify-end sm:pl-0">
                    <QueueCounters counts={node.queueCounts} />

                    <div className="flex shrink-0 items-center gap-1.5">
                      {node.buriedCount > 0 && (
                        <button
                          type="button"
                          disabled={unburyingDeckId === node.id}
                          onClick={() => void handleUnburyDeck(node)}
                          title={`Unbury ${node.buriedCount} buried ${node.buriedCount === 1 ? 'card' : 'cards'} in ${node.fullName}`}
                          className="min-h-[44px] rounded-md border border-rating-hard/45 bg-surface px-2.5 text-xs font-medium text-rating-hard transition-colors hover:bg-rating-hard/10 disabled:opacity-50 sm:min-h-[36px]"
                        >
                          {unburyingDeckId === node.id ? 'Unburying…' : 'Unbury'}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => onStudyDeck(node.id)}
                        className={`min-h-[44px] rounded-md px-3.5 text-sm font-medium transition-opacity sm:min-h-[36px] ${
                          node.queueCounts.totalActionable > 0
                            ? 'bg-accent text-[#FCFBF8] hover:opacity-90'
                            : 'border border-border bg-surface-subtle text-text-muted hover:text-text'
                        }`}
                      >
                        Study
                      </button>

                      <button
                        type="button"
                        onClick={() => startNewSubdeck(node)}
                        title={`Add subdeck under ${node.fullName}`}
                        className="hidden min-h-[36px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text md:inline-flex md:items-center"
                      >
                        + Subdeck
                      </button>

                      <button
                        type="button"
                        aria-label={`Options for ${node.fullName}`}
                        title={`Options for ${node.fullName}`}
                        onClick={() => {
                          setOpenMenuDeckId(null)
                          setOptionsDeckId(node.id)
                        }}
                        className="inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-md border border-border bg-surface text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px] sm:min-w-[36px]"
                      >
                        <GearIcon />
                      </button>

                      <div className="relative" data-deck-menu-root>
                        <button
                          type="button"
                          aria-label={`More actions for ${node.fullName}`}
                          aria-expanded={isMenuOpen}
                          aria-haspopup="menu"
                          onClick={() =>
                            setOpenMenuDeckId(isMenuOpen ? null : node.id)
                          }
                          className="inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-md border border-border bg-surface text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px] sm:min-w-[36px]"
                        >
                          <DotsIcon />
                        </button>

                        {isMenuOpen && (
                          <div
                            role="menu"
                            aria-label={`Actions for ${node.fullName}`}
                            className="absolute right-0 z-30 mt-1.5 w-44 overflow-hidden rounded-md border border-border bg-surface py-1 text-sm"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setOpenMenuDeckId(null)
                                onBrowseDeck(node.id)
                              }}
                              className="flex min-h-[38px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle"
                            >
                              Browse Cards
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => startNewSubdeck(node)}
                              className="flex min-h-[38px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle"
                            >
                              + Subdeck
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => startRename(node)}
                              className="flex min-h-[38px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle"
                            >
                              Rename
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => startMove(node)}
                              className="flex min-h-[38px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle"
                            >
                              Move to Deck…
                            </button>
                            {node.buriedCount > 0 && (
                              <button
                                type="button"
                                role="menuitem"
                                disabled={unburyingDeckId === node.id}
                                onClick={() => void handleUnburyDeck(node)}
                                className="flex min-h-[38px] w-full items-center px-3 text-left text-xs font-medium text-rating-hard transition-colors hover:bg-rating-hard/10 disabled:opacity-50"
                              >
                                Unbury ({node.buriedCount})
                              </button>
                            )}
                            <div className="my-1 border-t border-border" />
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setOpenMenuDeckId(null)
                                setError(null)
                                setDeletingNode(node)
                              }}
                              className="flex min-h-[38px] w-full items-center px-3 text-left text-xs font-medium text-stamp transition-colors hover:bg-stamp/10"
                            >
                              Delete Deck
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {/* Rename Deck Modal */}
      {renamingNode && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="rename-deck-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !renaming) {
              setRenamingNode(null)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <form
            onSubmit={handleSubmitRename}
            className="w-full max-w-md rounded-md border border-border bg-surface p-5 text-text"
          >
            <h2
              id="rename-deck-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Rename / Move Deck
            </h2>
            <p className="mt-1 text-xs text-text-muted">
              {renamingNode.descendantDeckCount > 0
                ? `Also updates ${renamingNode.descendantDeckCount} nested ${renamingNode.descendantDeckCount === 1 ? 'subdeck' : 'subdecks'}. Card Type overrides stay linked.`
                : 'Use :: to change nesting path. Card Type overrides stay linked.'}
            </p>

            <input
              ref={renameInputRef}
              type="text"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              aria-label="New deck name"
              className="mt-4 min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
            />

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={renaming}
                onClick={() => setRenamingNode(null)}
                className="min-h-[40px] rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={renaming}
                className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {renaming ? 'Saving…' : 'Save Name'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Move to Deck Modal (Touch/Android + Desktop) */}
      {movingNode && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="move-deck-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !moving) {
              setMovingNode(null)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <form
            onSubmit={handleSubmitMove}
            className="w-full max-w-md rounded-md border border-border bg-surface p-5 text-text"
          >
            <h2
              id="move-deck-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Move &ldquo;{movingNode.leafName}&rdquo;
            </h2>
            <p className="mt-1 text-xs text-text-muted">
              Choose a new parent deck.
              {movingNode.descendantDeckCount > 0 &&
                ` All ${movingNode.descendantDeckCount} ${movingNode.descendantDeckCount === 1 ? 'subdeck' : 'subdecks'} will move along with it.`}
            </p>

            <label
              htmlFor="move-parent-select"
              className="mt-4 mb-1.5 block text-xs font-medium text-text-muted"
            >
              Parent Deck
            </label>
            <select
              id="move-parent-select"
              value={moveTargetParentId}
              onChange={(e) => setMoveTargetParentId(e.target.value)}
              className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
            >
              <option value="">Top level (no parent)</option>
              {validMoveParentOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {formatHierarchicalDeckOptionLabel(opt)}
                </option>
              ))}
            </select>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={moving}
                onClick={() => setMovingNode(null)}
                className="min-h-[40px] rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={moving}
                className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {moving ? 'Moving…' : 'Move Deck'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Deck Subtree Confirmation Modal */}
      {deletingNode && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-deck-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleting) {
              setDeletingNode(null)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-md rounded-md border border-border bg-surface p-6 text-text">
            <h2
              id="delete-deck-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Delete Deck
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-text-muted">
              Permanently delete{' '}
              <strong className="font-semibold text-text">
                {deletingNode.fullName}
              </strong>
              {deletingNode.descendantDeckCount > 0 ? (
                <>
                  , its{' '}
                  <strong className="font-semibold text-text">
                    {deletingNode.descendantDeckCount}{' '}
                    {deletingNode.descendantDeckCount === 1 ? 'subdeck' : 'subdecks'}
                  </strong>
                  , and all{' '}
                  <strong className="font-semibold text-text">
                    {deletingNode.totalCount}{' '}
                    {deletingNode.totalCount === 1 ? 'card' : 'cards'}
                  </strong>{' '}
                  across the subtree?
                </>
              ) : (
                <>
                  {' '}and its{' '}
                  <strong className="font-semibold text-text">
                    {deletingNode.totalCount}{' '}
                    {deletingNode.totalCount === 1 ? 'card' : 'cards'}
                  </strong>
                  ?
                </>
              )}{' '}
              Orphaned notes will be removed; review history &amp; note types stay untouched.
            </p>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeletingNode(null)}
                className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="min-h-[44px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
              >
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showImportModal && (
        <ImportModal
          userId={userId}
          decks={decks}
          noteTypes={noteTypes}
          onClose={() => setShowImportModal(false)}
          onImported={onRefreshDecks}
          onNotify={onNotify}
        />
      )}

      {showExportModal && (
        <ExportModal
          userId={userId}
          decks={decks}
          noteTypes={noteTypes}
          onClose={() => setShowExportModal(false)}
          onNotify={onNotify}
        />
      )}

      {optionsDeckId &&
        (() => {
          const targetDeck = decks.find((d) => d.id === optionsDeckId)
          if (!targetDeck) return null
          return (
            <DeckOptionsModal
              key={targetDeck.id}
              userId={userId}
              deck={targetDeck}
              allDecks={decks}
              initialFocusSection={optionsFocusSection ?? undefined}
              onClose={() => {
                setOptionsDeckId(null)
                setOptionsFocusSection(null)
              }}
              onSaved={async () => {
                await onRefreshDecks()
                setSuggestionRefreshTick((prev) => prev + 1)
              }}
              onNotify={onNotify}
            />
          )
        })()}
    </section>
  )
}
