import {
  computeDeckRemainingAllowances,
  type DeckDailyAllowance,
  type ResolvedDeckOptions,
  type StudiedCountsToday,
} from './deckOptions.ts'
import {
  buildDeckTree,
  getAncestorDeckNames,
  getHierarchicalDeckOptions,
  type DeckTreeNode,
} from './deckTree.ts'
import {
  computeCardRetrievability,
  getLocalStudyDayNumber,
  type KiokuScheduler,
} from './fsrs.ts'
import {
  classifyCardQueue,
  getStudyDayWindow,
  isInterdayLearningCard,
  type QueueCounts,
} from './queueCounts.ts'
import type {
  Deck,
  NewGatherOrder,
  NewSortOrder,
  QueueMixOrder,
  ReviewSortOrder,
  StudyCard,
} from '../types/kioku'

const MS_PER_DAY = 86_400_000

function shuffleInPlace<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = items[i]
    items[i] = items[j]
    items[j] = tmp
  }
  return items
}

function getCardCreatedMs(card: StudyCard): number {
  const noteMs = Date.parse(card.note?.created_at ?? '')
  if (Number.isFinite(noteMs)) return noteMs
  const cardMs = Date.parse(card.created_at)
  return Number.isFinite(cardMs) ? cardMs : 0
}

function getCardPositionMs(card: StudyCard): number {
  const dueMs = Date.parse(card.due)
  if (Number.isFinite(dueMs)) return dueMs
  return getCardCreatedMs(card)
}

function compareNewCardCreationOrder(a: StudyCard, b: StudyCard): number {
  const aHasPos = typeof a.new_pos === 'number' && Number.isFinite(a.new_pos)
  const bHasPos = typeof b.new_pos === 'number' && Number.isFinite(b.new_pos)
  if (aHasPos && bHasPos && a.new_pos !== b.new_pos) {
    return (a.new_pos as number) - (b.new_pos as number)
  }
  if (aHasPos !== bHasPos) {
    return aHasPos ? -1 : 1
  }
  const createdDiff = getCardCreatedMs(a) - getCardCreatedMs(b)
  if (createdDiff !== 0) return createdDiff
  const posDiff = getCardPositionMs(a) - getCardPositionMs(b)
  if (posDiff !== 0) return posDiff
  if (a.ord !== b.ord) return a.ord - b.ord
  return a.id.localeCompare(b.id)
}

function compareNewCardPositionDesc(a: StudyCard, b: StudyCard): number {
  const aHasPos = typeof a.new_pos === 'number' && Number.isFinite(a.new_pos)
  const bHasPos = typeof b.new_pos === 'number' && Number.isFinite(b.new_pos)
  if (aHasPos && bHasPos && a.new_pos !== b.new_pos) {
    return (b.new_pos as number) - (a.new_pos as number)
  }
  if (aHasPos !== bHasPos) {
    return aHasPos ? -1 : 1
  }
  const createdDiff = getCardCreatedMs(b) - getCardCreatedMs(a)
  if (createdDiff !== 0) return createdDiff
  const posDiff = getCardPositionMs(b) - getCardPositionMs(a)
  if (posDiff !== 0) return posDiff
  if (a.ord !== b.ord) return a.ord - b.ord
  return a.id.localeCompare(b.id)
}

function getDueDayKey(card: StudyCard): number {
  const date = new Date(card.due)
  if (Number.isNaN(date.getTime())) return 0
  return getLocalStudyDayNumber(date)
}

/**
 * Evenly mixes `secondary` items into `primary` items when `order === 'mix'`,
 * or places `secondary` strictly before/after `primary`.
 */
export function interleaveLists<T>(
  primary: readonly T[],
  secondary: readonly T[],
  order: QueueMixOrder,
): T[] {
  if (secondary.length === 0) return [...primary]
  if (primary.length === 0) return [...secondary]

  if (order === 'before_reviews') {
    return [...secondary, ...primary]
  }
  if (order === 'after_reviews') {
    return [...primary, ...secondary]
  }

  // 'mix': distribute secondary evenly across total length
  const total = primary.length + secondary.length
  const result: T[] = []
  let pIdx = 0
  let sIdx = 0

  for (let i = 0; i < total; i += 1) {
    const targetSecondaryCount = Math.floor(((i + 1) * secondary.length) / total)
    if (sIdx < secondary.length && (sIdx < targetSecondaryCount || pIdx >= primary.length)) {
      result.push(secondary[sIdx])
      sIdx += 1
    } else if (pIdx < primary.length) {
      result.push(primary[pIdx])
      pIdx += 1
    }
  }

  return result
}

function buildDeckOrderIndexMap(
  allDecks: readonly Pick<Deck, 'id' | 'name'>[],
): Map<string, number> {
  const flat = getHierarchicalDeckOptions(allDecks)
  const map = new Map<string, number>()
  flat.forEach((opt, idx) => map.set(opt.id, idx))
  return map
}

function getAncestorDeckIdsInSubtree(
  deckId: string,
  deckById: ReadonlyMap<string, Pick<Deck, 'id' | 'name'>>,
  deckByLowerName: ReadonlyMap<string, Pick<Deck, 'id' | 'name'>>,
  rootDeckId: string,
): string[] {
  const deck = deckById.get(deckId)
  if (!deck) return [deckId]
  const chain: string[] = [deckId]
  const ancestors = getAncestorDeckNames(deck.name)
  // Walk upward from immediate parent to top
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = deckByLowerName.get(ancestors[i].toLowerCase())
    if (!anc) continue
    chain.push(anc.id)
    if (anc.id === rootDeckId) break
  }
  return chain
}

function gatherNewCards(
  candidates: readonly StudyCard[],
  gatherOrder: NewGatherOrder,
  deckOrderMap: ReadonlyMap<string, number>,
): StudyCard[] {
  const list = [...candidates]

  if (gatherOrder === 'random_cards') {
    return shuffleInPlace(list)
  }

  if (gatherOrder === 'ascending_position') {
    return list.sort(compareNewCardCreationOrder)
  }

  if (gatherOrder === 'descending_position') {
    return list.sort(compareNewCardPositionDesc)
  }

  if (gatherOrder === 'random_notes') {
    const noteOrder = new Map<string, number>()
    const uniqueNoteIds = Array.from(new Set(list.map((c) => c.note_id)))
    shuffleInPlace(uniqueNoteIds)
    uniqueNoteIds.forEach((id, idx) => noteOrder.set(id, idx))
    return list.sort((a, b) => {
      const diff = (noteOrder.get(a.note_id) ?? 0) - (noteOrder.get(b.note_id) ?? 0)
      return diff !== 0 ? diff : a.ord - b.ord
    })
  }

  if (gatherOrder === 'deck_then_random_notes') {
    const noteOrder = new Map<string, number>()
    const uniqueNoteIds = Array.from(new Set(list.map((c) => c.note_id)))
    shuffleInPlace(uniqueNoteIds)
    uniqueNoteIds.forEach((id, idx) => noteOrder.set(id, idx))
    return list.sort((a, b) => {
      const deckDiff =
        (deckOrderMap.get(a.deck_id) ?? 0) - (deckOrderMap.get(b.deck_id) ?? 0)
      if (deckDiff !== 0) return deckDiff
      const noteDiff =
        (noteOrder.get(a.note_id) ?? 0) - (noteOrder.get(b.note_id) ?? 0)
      return noteDiff !== 0 ? noteDiff : a.ord - b.ord
    })
  }

  // 'deck': hierarchical deck order, then strict creation/due position (created_at ASC, ord ASC, id ASC)
  return list.sort((a, b) => {
    const deckDiff =
      (deckOrderMap.get(a.deck_id) ?? 0) - (deckOrderMap.get(b.deck_id) ?? 0)
    if (deckDiff !== 0) return deckDiff
    return compareNewCardCreationOrder(a, b)
  })
}

function sortGatheredNewCards(
  gathered: readonly StudyCard[],
  sortOrder: NewSortOrder,
): StudyCard[] {
  if (sortOrder === 'order_gathered') {
    return [...gathered]
  }

  if (sortOrder === 'random') {
    return shuffleInPlace([...gathered])
  }

  const gatheredIdx = new Map<string, number>()
  gathered.forEach((c, idx) => gatheredIdx.set(c.id, idx))

  if (sortOrder === 'card_type_then_order_gathered') {
    return [...gathered].sort((a, b) => {
      if (a.ord !== b.ord) return a.ord - b.ord
      return (gatheredIdx.get(a.id) ?? 0) - (gatheredIdx.get(b.id) ?? 0)
    })
  }

  if (sortOrder === 'card_type_then_random') {
    const randKey = new Map<string, number>()
    for (const c of gathered) randKey.set(c.id, Math.random())
    return [...gathered].sort((a, b) => {
      if (a.ord !== b.ord) return a.ord - b.ord
      return (randKey.get(a.id) ?? 0) - (randKey.get(b.id) ?? 0)
    })
  }

  // 'random_note_then_card_type'
  const noteOrder = new Map<string, number>()
  const uniqueNoteIds = Array.from(new Set(gathered.map((c) => c.note_id)))
  shuffleInPlace(uniqueNoteIds)
  uniqueNoteIds.forEach((id, idx) => noteOrder.set(id, idx))
  return [...gathered].sort((a, b) => {
    const noteDiff =
      (noteOrder.get(a.note_id) ?? 0) - (noteOrder.get(b.note_id) ?? 0)
    return noteDiff !== 0 ? noteDiff : a.ord - b.ord
  })
}

function sortReviewCards(
  reviews: readonly StudyCard[],
  sortOrder: ReviewSortOrder,
  deckOrderMap: ReadonlyMap<string, number>,
  schedulersByDeckId: ReadonlyMap<string, KiokuScheduler>,
  now: Date,
): StudyCard[] {
  const list = [...reviews]

  if (sortOrder === 'due_date_then_random') {
    const randKey = new Map<string, number>()
    for (const c of list) randKey.set(c.id, Math.random())
    return list.sort((a, b) => {
      const dayDiff = getDueDayKey(a) - getDueDayKey(b)
      if (dayDiff !== 0) return dayDiff
      return (randKey.get(a.id) ?? 0) - (randKey.get(b.id) ?? 0)
    })
  }

  if (sortOrder === 'due_date_then_deck') {
    return list.sort((a, b) => {
      const dayDiff = getDueDayKey(a) - getDueDayKey(b)
      if (dayDiff !== 0) return dayDiff
      const deckDiff =
        (deckOrderMap.get(a.deck_id) ?? 0) - (deckOrderMap.get(b.deck_id) ?? 0)
      if (deckDiff !== 0) return deckDiff
      return new Date(a.due).getTime() - new Date(b.due).getTime()
    })
  }

  if (sortOrder === 'deck_then_due_date') {
    return list.sort((a, b) => {
      const deckDiff =
        (deckOrderMap.get(a.deck_id) ?? 0) - (deckOrderMap.get(b.deck_id) ?? 0)
      if (deckDiff !== 0) return deckDiff
      return new Date(a.due).getTime() - new Date(b.due).getTime()
    })
  }

  if (sortOrder === 'ascending_intervals') {
    return list.sort(
      (a, b) => (a.fsrs_state.scheduledDays ?? 0) - (b.fsrs_state.scheduledDays ?? 0),
    )
  }

  if (sortOrder === 'descending_intervals') {
    return list.sort(
      (a, b) => (b.fsrs_state.scheduledDays ?? 0) - (a.fsrs_state.scheduledDays ?? 0),
    )
  }

  if (sortOrder === 'relative_overdueness') {
    const nowMs = now.getTime()
    const score = (c: StudyCard) => {
      const overdueDays = Math.max(0, (nowMs - new Date(c.due).getTime()) / MS_PER_DAY)
      const ivl = Math.max(1, c.fsrs_state.scheduledDays ?? 1)
      return overdueDays / ivl
    }
    return list.sort((a, b) => score(b) - score(a))
  }

  // 'ascending_retrievability' | 'descending_retrievability'
  const rCache = new Map<string, number>()
  for (const c of list) {
    const sched = schedulersByDeckId.get(c.deck_id)
    rCache.set(
      c.id,
      sched ? computeCardRetrievability(sched, c.fsrs_state, now) : 0,
    )
  }
  return list.sort((a, b) => {
    const rA = rCache.get(a.id) ?? 0
    const rB = rCache.get(b.id) ?? 0
    return sortOrder === 'ascending_retrievability' ? rA - rB : rB - rA
  })
}

export interface BuildStudyQueueInput {
  cards: readonly StudyCard[]
  selectedDeck: Pick<Deck, 'id' | 'name'>
  allDecks: readonly Pick<Deck, 'id' | 'name'>[]
  optionsByDeckId: ReadonlyMap<string, ResolvedDeckOptions>
  studiedTodayByDeckId: ReadonlyMap<string, StudiedCountsToday>
  schedulersByDeckId: ReadonlyMap<string, KiokuScheduler>
  now?: Date
}

/**
 * Builds the ordered study queue for `selectedDeck` (and its subdecks),
 * enforcing daily limits down the deck tree, Display Order settings,
 * queue interleaving, and intraday learning priority.
 */
export function buildStudyQueue(input: BuildStudyQueueInput): StudyCard[] {
  const now = input.now ?? new Date()
  const { studyDate } = getStudyDayWindow(now)
  const deckOrderMap = buildDeckOrderIndexMap(input.allDecks)
  const deckById = new Map(input.allDecks.map((d) => [d.id, d]))
  const deckByLowerName = new Map(
    input.allDecks.map((d) => [d.name.toLowerCase(), d]),
  )

  const allowances = computeDeckRemainingAllowances(
    input.allDecks,
    input.optionsByDeckId,
    input.studiedTodayByDeckId,
  )

  // Mutable remaining budgets per deck while gathering across the subtree
  const remNewByDeck = new Map<string, number>()
  const remRevByDeck = new Map<string, number>()
  for (const d of input.allDecks) {
    const a = allowances.get(d.id)
    remNewByDeck.set(d.id, a?.remainingNew ?? 0)
    remRevByDeck.set(d.id, a?.remainingReviews ?? 0)
  }

  const rootOptions = input.optionsByDeckId.get(input.selectedDeck.id)

  const rawIntradayLearning: StudyCard[] = []
  const rawInterdayLearning: StudyCard[] = []
  const rawNew: StudyCard[] = []
  const rawReviews: StudyCard[] = []

  for (const card of input.cards) {
    const bucket = classifyCardQueue(card, now, studyDate)
    if (bucket === null) continue
    if (bucket === 'learn') {
      if (isInterdayLearningCard(card, now)) {
        rawInterdayLearning.push(card)
      } else {
        rawIntradayLearning.push(card)
      }
    } else if (bucket === 'new') {
      rawNew.push(card)
    } else {
      rawReviews.push(card)
    }
  }

  // Intraday learning: sorted by due ascending; due <= now go to front, future-today stay in queue
  rawIntradayLearning.sort(
    (a, b) => new Date(a.due).getTime() - new Date(b.due).getTime(),
  )
  const dueIntradayLearning = rawIntradayLearning.filter(
    (c) => new Date(c.due).getTime() <= now.getTime(),
  )
  const upcomingIntradayLearning = rawIntradayLearning.filter(
    (c) => new Date(c.due).getTime() > now.getTime(),
  )

  // Interday learning: sorted by due ascending (not capped by daily limits)
  rawInterdayLearning.sort(
    (a, b) => new Date(a.due).getTime() - new Date(b.due).getTime(),
  )

  // Gather & cap Review cards respecting subdeck AND parent deck limits
  const sortedAllReviews = sortReviewCards(
    rawReviews,
    rootOptions?.review_sort_order ?? 'due_date_then_random',
    deckOrderMap,
    input.schedulersByDeckId,
    now,
  )

  const cappedReviews: StudyCard[] = []
  for (const card of sortedAllReviews) {
    const chain = getAncestorDeckIdsInSubtree(
      card.deck_id,
      deckById,
      deckByLowerName,
      input.selectedDeck.id,
    )
    const allowed = chain.every((id) => (remRevByDeck.get(id) ?? 0) > 0)
    if (!allowed) continue
    for (const id of chain) {
      remRevByDeck.set(id, (remRevByDeck.get(id) ?? 0) - 1)
    }
    cappedReviews.push(card)
  }

  // Gather & cap New cards respecting subdeck AND parent deck limits
  const gatheredAllNew = gatherNewCards(
    rawNew,
    rootOptions?.new_gather_order ?? 'deck',
    deckOrderMap,
  )

  const cappedNew: StudyCard[] = []
  for (const card of gatheredAllNew) {
    const chain = getAncestorDeckIdsInSubtree(
      card.deck_id,
      deckById,
      deckByLowerName,
      input.selectedDeck.id,
    )
    const allowed = chain.every((id) => (remNewByDeck.get(id) ?? 0) > 0)
    if (!allowed) continue
    for (const id of chain) {
      remNewByDeck.set(id, (remNewByDeck.get(id) ?? 0) - 1)
    }
    cappedNew.push(card)
  }

  const sortedNew = sortGatheredNewCards(
    cappedNew,
    rootOptions?.new_sort_order ?? 'card_type_then_order_gathered',
  )

  // Interleave reviews & new cards, then interleave interday learning
  const reviewsAndNew = interleaveLists(
    cappedReviews,
    sortedNew,
    rootOptions?.new_review_order ?? 'mix',
  )

  const mainStream = interleaveLists(
    reviewsAndNew,
    rawInterdayLearning,
    rootOptions?.interday_learning_order ?? 'mix',
  )

  return [...dueIntradayLearning, ...mainStream, ...upcomingIntradayLearning]
}

/**
 * Finds the next card index in the live study queue, giving immediate priority
 * to any intraday learning/relearning card whose `due <= now`.
 */
export function pickNextReadyCardIndex(
  queue: readonly StudyCard[],
  now: Date = new Date(),
): number {
  if (queue.length === 0) return -1
  const nowMs = now.getTime()

  let earliestDueIntradayIdx = -1
  let earliestDueMs = Number.POSITIVE_INFINITY

  for (let i = 0; i < queue.length; i += 1) {
    const card = queue[i]
    const bucket = classifyCardQueue(card, now)
    if (bucket === 'learn' && !isInterdayLearningCard(card, now)) {
      const dueMs = new Date(card.due).getTime()
      if (dueMs <= nowMs && dueMs < earliestDueMs) {
        earliestDueMs = dueMs
        earliestDueIntradayIdx = i
      }
    }
  }

  if (earliestDueIntradayIdx !== -1) {
    return earliestDueIntradayIdx
  }

  return 0
}

/**
 * Computes effective (daily-limit-capped) New / Learning / Review counts for
 * every deck node in the tree, matching Anki v3's parent/subdeck limit rollup.
 */
export function computeEffectiveDeckTreeCounts(
  decks: readonly Pick<Deck, 'id' | 'name'>[],
  rawCountsByDeckId: ReadonlyMap<string, QueueCounts>,
  allowancesByDeckId: ReadonlyMap<string, DeckDailyAllowance>,
): Map<string, QueueCounts> {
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
  const effectiveByDeckId = new Map<string, QueueCounts>()

  function visit(node: DeckTreeNode): QueueCounts {
    const ownRaw = rawCountsByDeckId.get(node.id) ?? {
      newCount: 0,
      learnCount: 0,
      reviewCount: 0,
      totalActionable: 0,
    }

    let sumNew = ownRaw.newCount
    let sumLearn = ownRaw.learnCount
    let sumReview = ownRaw.reviewCount

    for (const child of node.children) {
      const childEff = visit(child)
      sumNew += childEff.newCount
      sumLearn += childEff.learnCount
      sumReview += childEff.reviewCount
    }

    const allowance = allowancesByDeckId.get(node.id)
    const effNew = allowance
      ? Math.min(sumNew, allowance.remainingNew)
      : sumNew
    const effReview = allowance
      ? Math.min(sumReview, allowance.remainingReviews)
      : sumReview
    const effLearn = sumLearn

    const result: QueueCounts = {
      newCount: effNew,
      learnCount: effLearn,
      reviewCount: effReview,
      totalActionable: effNew + effLearn + effReview,
    }
    effectiveByDeckId.set(node.id, result)
    return result
  }

  for (const root of tree) {
    visit(root)
  }

  return effectiveByDeckId
}
