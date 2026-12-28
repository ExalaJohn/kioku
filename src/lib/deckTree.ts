import type { Deck, DeckWithCounts } from '../types/kioku'
import type { QueueCounts } from './queueCounts'

export interface DeckCountsEntry {
  queueCounts: QueueCounts
  totalCount: number
  buriedCount?: number
}

export interface DeckTreeNode {
  deck: Deck
  id: string
  fullName: string
  leafName: string
  depth: number
  ownQueueCounts: QueueCounts
  ownTotalCount: number
  ownBuriedCount: number
  newCount: number
  learningCount: number
  reviewCount: number
  queueCounts: QueueCounts
  totalCount: number
  buriedCount: number
  descendantDeckCount: number
  children: DeckTreeNode[]
}

export interface HierarchicalDeckOption {
  id: string
  fullName: string
  leafName: string
  depth: number
}

const EMPTY_COUNTS: QueueCounts = {
  newCount: 0,
  learnCount: 0,
  reviewCount: 0,
  totalActionable: 0,
}

/**
 * Splits a deck name on `::`, trims each segment, rejects empty segments
 * (e.g. `A::::B`, leading/trailing `::`), and rejoins with `::`.
 */
export function normalizeDeckName(name: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('Deck name cannot be empty.')
  }

  const rawSegments = name.split('::')
  const cleaned: string[] = []

  for (const seg of rawSegments) {
    const trimmed = seg.trim()
    if (!trimmed) {
      throw new Error(
        'Deck name cannot contain empty segments (avoid leading/trailing "::" or "::::").',
      )
    }
    cleaned.push(trimmed)
  }

  return cleaned.join('::')
}

export function getDeckLeafName(fullName: string): string {
  const parts = fullName.split('::')
  return (parts[parts.length - 1] ?? fullName).trim()
}

export function getDeckParentName(fullName: string): string | null {
  const idx = fullName.lastIndexOf('::')
  if (idx === -1) return null
  return fullName.slice(0, idx)
}

/**
 * For `'Japanese::Grammar::Recall'`, returns `['Japanese', 'Japanese::Grammar']`.
 * For a top-level deck `'Japanese'`, returns `[]`.
 */
export function getAncestorDeckNames(fullName: string): string[] {
  const segments = fullName
    .split('::')
    .map((s) => s.trim())
    .filter(Boolean)

  if (segments.length <= 1) return []

  const ancestors: string[] = []
  let running = ''
  for (let i = 0; i < segments.length - 1; i += 1) {
    running = i === 0 ? segments[0] : `${running}::${segments[i]}`
    ancestors.push(running)
  }
  return ancestors
}

/**
 * Exact `::` prefix check (case-insensitive) so `'JP'` never matches `'JP2'`.
 */
export function isDescendantDeck(
  candidateFullName: string,
  parentFullName: string,
): boolean {
  const candidateLower = candidateFullName.toLowerCase()
  const prefixLower = `${parentFullName.toLowerCase()}::`
  return candidateLower.startsWith(prefixLower)
}

export function isSameOrDescendantDeck(
  candidateFullName: string,
  parentFullName: string,
): boolean {
  return (
    candidateFullName.toLowerCase() === parentFullName.toLowerCase() ||
    isDescendantDeck(candidateFullName, parentFullName)
  )
}

/**
 * Returns the deck's own ID plus the IDs of all descendant subdecks matching
 * the exact `parentName + '::'` prefix.
 */
export function getSubtreeDeckIds(
  deck: Pick<Deck, 'id' | 'name'>,
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): string[] {
  const ids = new Set<string>([deck.id])
  for (const other of allDecks) {
    if (other.id !== deck.id && isDescendantDeck(other.name, deck.name)) {
      ids.add(other.id)
    }
  }
  return Array.from(ids)
}

function compareSegments(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
}

/**
 * Builds a sorted nested Anki deck tree with rolled-up New / Learning / Review
 * counts and total card counts across every node's subtree.
 */
export function buildDeckTree(
  decks: readonly (Deck | DeckWithCounts)[],
  countsByDeckId?: ReadonlyMap<string, DeckCountsEntry>,
  options?: { preAggregatedQueueCounts?: boolean },
): DeckTreeNode[] {
  const nodeByLowerName = new Map<string, DeckTreeNode>()
  const allNodes: DeckTreeNode[] = []

  for (const deck of decks) {
    const provided = countsByDeckId?.get(deck.id)
    const ownQueueCounts: QueueCounts =
      provided?.queueCounts ??
      ('queueCounts' in deck ? deck.queueCounts : EMPTY_COUNTS)
    const ownTotalCount: number =
      provided?.totalCount ?? ('totalCount' in deck ? deck.totalCount : 0)
    const ownBuriedCount: number =
      provided?.buriedCount ?? ('buriedCount' in deck ? deck.buriedCount : 0)

    const node: DeckTreeNode = {
      deck,
      id: deck.id,
      fullName: deck.name,
      leafName: getDeckLeafName(deck.name),
      depth: 0,
      ownQueueCounts,
      ownTotalCount,
      ownBuriedCount,
      newCount: ownQueueCounts.newCount,
      learningCount: ownQueueCounts.learnCount,
      reviewCount: ownQueueCounts.reviewCount,
      queueCounts: { ...ownQueueCounts },
      totalCount: ownTotalCount,
      buriedCount: ownBuriedCount,
      descendantDeckCount: 0,
      children: [],
    }

    nodeByLowerName.set(deck.name.toLowerCase(), node)
    allNodes.push(node)
  }

  const roots: DeckTreeNode[] = []

  for (const node of allNodes) {
    const ancestors = getAncestorDeckNames(node.fullName)
    let parentNode: DeckTreeNode | null = null

    // Attach to nearest existing ancestor (handles normal full hierarchy and any legacy orphan gracefully)
    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      const candidate = nodeByLowerName.get(ancestors[i].toLowerCase())
      if (candidate && candidate.id !== node.id) {
        parentNode = candidate
        break
      }
    }

    if (parentNode) {
      parentNode.children.push(node)
    } else {
      roots.push(node)
    }
  }

  const preAggregated = Boolean(options?.preAggregatedQueueCounts)

  function finalizeNode(node: DeckTreeNode, depth: number): void {
    node.depth = depth
    node.children.sort((a, b) => compareSegments(a.leafName, b.leafName))

    let newSum = node.ownQueueCounts.newCount
    let learnSum = node.ownQueueCounts.learnCount
    let reviewSum = node.ownQueueCounts.reviewCount
    let totalSum = node.ownTotalCount
    let buriedSum = node.ownBuriedCount
    let descCount = 0

    for (const child of node.children) {
      finalizeNode(child, depth + 1)
      if (!preAggregated) {
        newSum += child.newCount
        learnSum += child.learningCount
        reviewSum += child.reviewCount
      }
      totalSum += child.totalCount
      buriedSum += child.buriedCount
      descCount += 1 + child.descendantDeckCount
    }

    node.newCount = newSum
    node.learningCount = learnSum
    node.reviewCount = reviewSum
    node.queueCounts = {
      newCount: newSum,
      learnCount: learnSum,
      reviewCount: reviewSum,
      totalActionable: newSum + learnSum + reviewSum,
    }
    node.totalCount = totalSum
    node.buriedCount = buriedSum
    node.descendantDeckCount = descCount
  }

  roots.sort((a, b) => compareSegments(a.leafName, b.leafName))
  for (const root of roots) {
    finalizeNode(root, 0)
  }

  return roots
}

/**
 * Returns a flat, depth-first sorted list of deck options for `<select>` dropdowns
 * (Deck Override, Add Note deck picker, Browse filter, Change Deck, Move Deck).
 */
export function getHierarchicalDeckOptions(
  decks: readonly Pick<Deck, 'id' | 'name'>[],
): HierarchicalDeckOption[] {
  const pseudoDecks: Deck[] = decks.map((d) => ({
    id: d.id,
    name: d.name,
    user_id: '',
    preset_id: null,
    new_limit_override: null,
    review_limit_override: null,
    desired_retention_override: null,
    created_at: '',
  }))
  const tree = buildDeckTree(pseudoDecks)
  const options: HierarchicalDeckOption[] = []

  function visit(nodes: readonly DeckTreeNode[]) {
    for (const node of nodes) {
      options.push({
        id: node.id,
        fullName: node.fullName,
        leafName: node.leafName,
        depth: node.depth,
      })
      if (node.children.length > 0) {
        visit(node.children)
      }
    }
  }

  visit(tree)
  return options
}

/**
 * Formats an option label for native `<select>` elements showing both tree
 * indentation and full path clarity.
 */
export function formatHierarchicalDeckOptionLabel(
  opt: HierarchicalDeckOption,
): string {
  if (opt.depth === 0) return opt.fullName
  return `${'\u00A0\u00A0'.repeat(opt.depth)}↳ ${opt.fullName}`
}
