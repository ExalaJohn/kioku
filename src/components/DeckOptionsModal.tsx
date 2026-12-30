import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import { useUndo } from '../contexts/UndoContext'
import {
  cloneDeckPreset,
  createDeckPreset,
  DEFAULT_AUTO_ADVANCE,
  DEFAULT_EASY_DAYS,
  DEFAULT_PRESET_VALUES,
  deleteDeckPreset,
  EASY_DAY_KEYS,
  extractPresetValues,
  fetchDeckDailyOverride,
  fetchDeckPresets,
  formatFsrsParameters,
  FSRS6_EXPECTED_WEIGHT_COUNT,
  getLocalStudyDateString,
  parseAndValidateFsrsParameters,
  renameDeckPreset,
  restoreDeckOptionsSnapshot,
  saveDeckOptions,
  updateDeckPreset,
  validateStepsInput,
  type DeckOptionsUndoSnapshot,
} from '../lib/deckOptions'
import { getSubtreeDeckIds } from '../lib/deckTree'
import { formatFriendlyError } from '../lib/errors'
import {
  detectSchedulingChanges,
  evaluatePresetOptimizeStatus,
  fetchValidReviewCountsByPreset,
  formatOptimizedWeights,
  FSRS_OPTIMIZE_MIN_REVIEWS,
  optimizePresetViaApi,
  rescheduleReviewCardsForDecks,
  roundWeightsTo4Decimals,
  type FsrsOptimizeHealthResult,
  type RescheduleProgress,
} from '../lib/fsrsOptimizer'
import type {
  AutoAdvanceAnswerAction,
  AutoAdvanceConfig,
  AutoAdvanceQuestionAction,
  DeckPreset,
  DeckPresetValues,
  DeckWithCounts,
  EasyDayKey,
  EasyDayWeight,
  InsertionOrder,
  LeechAction,
  NewGatherOrder,
  NewSortOrder,
  QueueMixOrder,
  ReviewSortOrder,
} from '../types/kioku'

interface DeckOptionsModalProps {
  userId: string
  deck: DeckWithCounts
  allDecks: DeckWithCounts[]
  initialFocusSection?: 'fsrs'
  onClose: () => void
  onSaved: () => Promise<void>
  onNotify: (
    text: string,
    tone?: 'success' | 'info',
    options?: { canUndo?: boolean },
  ) => void
}

type LimitTab = 'preset' | 'deck' | 'today'
type RetentionTab = 'preset' | 'deck'

interface DeckOverrideDraft {
  new_limit_override: number | null
  review_limit_override: number | null
  desired_retention_override: number | null
}

interface TodayOverrideDraft {
  new_limit: number | null
  review_limit: number | null
}

interface LoadedBaseline {
  presetId: string
  values: DeckPresetValues
  fsrsText: string
  deckOverrides: DeckOverrideDraft
  todayOverrides: TodayOverrideDraft
}

type PresetActionModal =
  | { mode: 'add' }
  | { mode: 'clone' }
  | { mode: 'rename' }
  | { mode: 'delete' }

type CurrentOptimizeFeedback =
  | {
      kind: 'ok'
      presetId: string
      reviewCount: number
      itemCount: number
      health: FsrsOptimizeHealthResult | null
    }
  | {
      kind: 'insufficient_data'
      presetId: string
      reviewCount: number
      itemCount: number
      message: string
    }
  | {
      kind: 'error'
      presetId: string
      message: string
    }

interface OptimizeAllProgress {
  currentIndex: number
  total: number
  presetName: string
}

interface OptimizeAllPresetSummaryRow {
  presetId: string
  presetName: string
  outcome: 'updated' | 'skipped_insufficient' | 'failed'
  reviewCount?: number
  itemCount?: number
  health?: FsrsOptimizeHealthResult | null
  message?: string
}

function ResetIconButton({
  visible,
  label,
  onReset,
}: {
  visible: boolean
  label: string
  onReset: () => void
}) {
  if (!visible) return null
  return (
    <button
      type="button"
      onClick={onReset}
      title={`Reset ${label} to default`}
      aria-label={`Reset ${label} to default`}
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-xs text-text-muted transition-colors hover:bg-surface-subtle hover:text-accent"
    >
      ↺
    </button>
  )
}

function ToggleSwitch({
  id,
  checked,
  onChange,
}: {
  id: string
  checked: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${
        checked
          ? 'border-accent bg-accent'
          : 'border-border bg-surface-subtle'
      }`}
    >
      <span
        aria-hidden="true"
        className={`inline-block h-4 w-4 rounded-full bg-[#FCFBF8] transition-transform ${
          checked ? 'translate-x-[22px]' : 'translate-x-[3px]'
        }`}
      />
    </button>
  )
}

function SectionCard({
  title,
  subtitle,
  children,
}: {
  title: string
  subtitle?: string
  children: ReactNode
}) {
  return (
    <section className="rounded-md border border-border bg-surface p-4 sm:p-5">
      <div className="mb-4 flex items-baseline justify-between gap-2 border-b border-border pb-2.5">
        <h2 className="font-serif text-base font-semibold text-text">{title}</h2>
        {subtitle && (
          <span className="text-[11px] text-text-muted">{subtitle}</span>
        )}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  )
}

function ToggleRow({
  id,
  label,
  hint,
  checked,
  isModified,
  onChange,
  onReset,
}: {
  id: string
  label: string
  hint?: string
  checked: boolean
  isModified: boolean
  onChange: (next: boolean) => void
  onReset: () => void
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1">
          <label
            htmlFor={id}
            className="cursor-pointer text-sm font-medium text-text"
          >
            {label}
          </label>
          <ResetIconButton visible={isModified} label={label} onReset={onReset} />
        </div>
        {hint && <p className="mt-0.5 text-xs text-text-muted">{hint}</p>}
      </div>
      <ToggleSwitch id={id} checked={checked} onChange={onChange} />
    </div>
  )
}

function retentionToPercentString(value: number | null): string {
  if (value === null) return ''
  return String(Math.round(value * 1000) / 10)
}

function percentToRetention(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return null
  return Math.round((num / 100) * 1000) / 1000
}

function easyWeightToStop(weight: EasyDayWeight): number {
  if (weight === 0) return 0
  if (weight === 0.5) return 1
  return 2
}

function stopToEasyWeight(stop: number): EasyDayWeight {
  if (stop <= 0) return 0
  if (stop === 1) return 0.5
  return 1
}

function easyWeightLabel(weight: EasyDayWeight): string {
  if (weight === 0) return 'Minimum'
  if (weight === 0.5) return 'Reduced'
  return 'Normal'
}

function serializeDraftState(
  presetId: string,
  values: DeckPresetValues,
  fsrsText: string,
  deckOverrides: DeckOverrideDraft,
  todayOverrides: TodayOverrideDraft,
): string {
  return JSON.stringify({
    presetId,
    values,
    fsrsText: fsrsText.trim(),
    deckOverrides,
    todayOverrides,
  })
}

export function DeckOptionsModal({
  userId,
  deck,
  allDecks,
  initialFocusSection,
  onClose,
  onSaved,
  onNotify,
}: DeckOptionsModalProps) {
  const { pushUndo, clearUndo } = useUndo()
  const studyDate = useMemo(() => getLocalStudyDateString(), [])

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [rescheduleProgress, setRescheduleProgress] =
    useState<RescheduleProgress | null>(null)

  // Optimizer states (Pass 3)
  const [optimizingCurrent, setOptimizingCurrent] = useState(false)
  const [currentOptimizeFeedback, setCurrentOptimizeFeedback] =
    useState<CurrentOptimizeFeedback | null>(null)
  const [optimizingAllProgress, setOptimizingAllProgress] =
    useState<OptimizeAllProgress | null>(null)
  const [optimizeAllSummary, setOptimizeAllSummary] = useState<
    OptimizeAllPresetSummaryRow[] | null
  >(null)
  const [reviewCountsByPreset, setReviewCountsByPreset] = useState<
    Map<string, number>
  >(() => new Map())

  const pendingOptimizedMetaRef = useRef<{
    presetId: string
    reviewCount: number
  } | null>(null)
  const fsrsSectionRef = useRef<HTMLDivElement>(null)
  const optimizeCurrentBtnRef = useRef<HTMLButtonElement>(null)
  const didInitialFocusRef = useRef(false)

  const [presets, setPresets] = useState<DeckPreset[]>([])
  const [selectedPresetId, setSelectedPresetId] = useState<string>('')
  const [values, setValues] = useState<DeckPresetValues>(DEFAULT_PRESET_VALUES)
  const [fsrsText, setFsrsText] = useState<string>('')
  const [deckOverrides, setDeckOverrides] = useState<DeckOverrideDraft>({
    new_limit_override: deck.new_limit_override,
    review_limit_override: deck.review_limit_override,
    desired_retention_override: deck.desired_retention_override,
  })
  const [todayOverrides, setTodayOverrides] = useState<TodayOverrideDraft>({
    new_limit: null,
    review_limit: null,
  })
  const [baseline, setBaseline] = useState<LoadedBaseline | null>(null)

  // Local string drafts for percentage inputs so typing decimals feels smooth
  const [presetRetentionDraft, setPresetRetentionDraft] = useState('90')
  const [deckRetentionDraft, setDeckRetentionDraft] = useState(
    retentionToPercentString(deck.desired_retention_override),
  )

  // Tab states
  const [newLimitTab, setNewLimitTab] = useState<LimitTab>('preset')
  const [reviewLimitTab, setReviewLimitTab] = useState<LimitTab>('preset')
  const [retentionTab, setRetentionTab] = useState<RetentionTab>('preset')

  // Menus & dialogs
  const [splitMenuOpen, setSplitMenuOpen] = useState(false)
  const [presetModal, setPresetModal] = useState<PresetActionModal | null>(null)
  const [presetNameInput, setPresetNameInput] = useState('')
  const [presetModalBusy, setPresetModalBusy] = useState(false)
  const [presetModalError, setPresetModalError] = useState<string | null>(null)
  const [showUnsavedConfirm, setShowUnsavedConfirm] = useState(false)

  const splitMenuRef = useRef<HTMLDivElement>(null)
  const presetNameInputRef = useRef<HTMLInputElement>(null)

  const applyPresetToForm = useCallback((preset: DeckPreset) => {
    const extracted = extractPresetValues(preset)
    const formattedFsrs = formatFsrsParameters(preset.fsrs_params)
    setSelectedPresetId(preset.id)
    setValues(extracted)
    setFsrsText(formattedFsrs)
    setPresetRetentionDraft(retentionToPercentString(extracted.desired_retention))
  }, [])

  // Initial load: presets + today's daily override
  useEffect(() => {
    let cancelled = false

    Promise.all([
      fetchDeckPresets(userId),
      fetchDeckDailyOverride(userId, deck.id, studyDate),
    ])
      .then(([loadedPresets, dailyOverride]) => {
        if (cancelled) return

        const defaultPreset =
          loadedPresets.find((p) => p.is_default) ?? loadedPresets[0]
        const activePreset =
          loadedPresets.find((p) => p.id === deck.preset_id) ?? defaultPreset

        const nextDeckOverrides: DeckOverrideDraft = {
          new_limit_override: deck.new_limit_override,
          review_limit_override: deck.review_limit_override,
          desired_retention_override: deck.desired_retention_override,
        }
        const nextTodayOverrides: TodayOverrideDraft = {
          new_limit: dailyOverride?.new_limit ?? null,
          review_limit: dailyOverride?.review_limit ?? null,
        }

        setPresets(loadedPresets)
        void fetchValidReviewCountsByPreset(userId, loadedPresets, allDecks)
          .then((counts) => {
            if (!cancelled) {
              setReviewCountsByPreset(counts)
            }
          })
          .catch(() => undefined)
        if (activePreset) {
          const extracted = extractPresetValues(activePreset)
          const formattedFsrs = formatFsrsParameters(activePreset.fsrs_params)
          setSelectedPresetId(activePreset.id)
          setValues(extracted)
          setFsrsText(formattedFsrs)
          setPresetRetentionDraft(
            retentionToPercentString(extracted.desired_retention),
          )
          setDeckOverrides(nextDeckOverrides)
          setDeckRetentionDraft(
            retentionToPercentString(nextDeckOverrides.desired_retention_override),
          )
          setTodayOverrides(nextTodayOverrides)
          setBaseline({
            presetId: activePreset.id,
            values: extracted,
            fsrsText: formattedFsrs,
            deckOverrides: nextDeckOverrides,
            todayOverrides: nextTodayOverrides,
          })
        }
        setLoadError(null)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(
            formatFriendlyError(err, 'Unable to load deck options.'),
          )
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [
    userId,
    deck.id,
    deck.preset_id,
    deck.new_limit_override,
    deck.review_limit_override,
    deck.desired_retention_override,
    studyDate,
    allDecks,
  ])

  // When opened from the Decks optimize suggester banner, scroll & focus the FSRS section
  useEffect(() => {
    if (
      loading ||
      initialFocusSection !== 'fsrs' ||
      didInitialFocusRef.current
    ) {
      return
    }
    didInitialFocusRef.current = true
    const timer = window.setTimeout(() => {
      fsrsSectionRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      })
      optimizeCurrentBtnRef.current?.focus({ preventScroll: true })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [loading, initialFocusSection])

  // Lock background scroll
  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [])

  // Close split menu on outside click
  useEffect(() => {
    if (!splitMenuOpen) return
    function handlePointerDown(event: MouseEvent) {
      if (
        splitMenuRef.current &&
        event.target instanceof Node &&
        !splitMenuRef.current.contains(event.target)
      ) {
        setSplitMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', handlePointerDown)
    return () => window.removeEventListener('mousedown', handlePointerDown)
  }, [splitMenuOpen])

  // Focus preset modal input
  useEffect(() => {
    if (presetModal && presetModal.mode !== 'delete') {
      presetNameInputRef.current?.focus()
      presetNameInputRef.current?.select()
    }
  }, [presetModal])

  const isDirty = useMemo(() => {
    if (!baseline) return false
    const currentSig = serializeDraftState(
      selectedPresetId,
      values,
      fsrsText,
      deckOverrides,
      todayOverrides,
    )
    const baseSig = serializeDraftState(
      baseline.presetId,
      baseline.values,
      baseline.fsrsText,
      baseline.deckOverrides,
      baseline.todayOverrides,
    )
    return currentSig !== baseSig
  }, [baseline, selectedPresetId, values, fsrsText, deckOverrides, todayOverrides])

  const isOptimizerBusy = optimizingCurrent || optimizingAllProgress !== null

  const requestClose = useCallback(() => {
    if (saving || presetModalBusy || isOptimizerBusy) return
    if (isDirty) {
      setShowUnsavedConfirm(true)
      return
    }
    onClose()
  }, [saving, presetModalBusy, isOptimizerBusy, isDirty, onClose])

  // Escape key handling
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (optimizeAllSummary) {
        setOptimizeAllSummary(null)
        return
      }
      if (showUnsavedConfirm) {
        setShowUnsavedConfirm(false)
        return
      }
      if (presetModal) {
        if (!presetModalBusy) setPresetModal(null)
        return
      }
      if (splitMenuOpen) {
        setSplitMenuOpen(false)
        return
      }
      requestClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    optimizeAllSummary,
    showUnsavedConfirm,
    presetModal,
    presetModalBusy,
    splitMenuOpen,
    requestClose,
  ])

  const defaultPreset = useMemo(
    () => presets.find((p) => p.is_default) ?? presets[0] ?? null,
    [presets],
  )
  const selectedPreset = useMemo(
    () => presets.find((p) => p.id === selectedPresetId) ?? defaultPreset,
    [presets, selectedPresetId, defaultPreset],
  )

  const selectedPresetOptimizeStatus = useMemo(() => {
    if (!selectedPreset) return null
    const totalReviews = reviewCountsByPreset.get(selectedPreset.id) ?? 0
    return evaluatePresetOptimizeStatus(selectedPreset, totalReviews)
  }, [selectedPreset, reviewCountsByPreset])

  // Compute usage count per preset across all decks
  const presetUsageCount = useMemo(() => {
    const counts = new Map<string, number>()
    const fallbackDefaultId = defaultPreset?.id ?? ''
    for (const d of allDecks) {
      const assignedId = d.preset_id ?? fallbackDefaultId
      counts.set(assignedId, (counts.get(assignedId) ?? 0) + 1)
    }
    return counts
  }, [allDecks, defaultPreset])

  // Inline validations
  const learningStepsValidation = useMemo(
    () => validateStepsInput(values.learning_steps),
    [values.learning_steps],
  )
  const relearningStepsValidation = useMemo(
    () => validateStepsInput(values.relearning_steps),
    [values.relearning_steps],
  )
  const fsrsParamsValidation = useMemo(
    () => parseAndValidateFsrsParameters(fsrsText),
    [fsrsText],
  )

  const retentionError = useMemo(() => {
    if (values.desired_retention < 0.7 || values.desired_retention > 0.99) {
      return 'Desired retention must be between 70% and 99%.'
    }
    if (
      deckOverrides.desired_retention_override !== null &&
      (deckOverrides.desired_retention_override < 0.7 ||
        deckOverrides.desired_retention_override > 0.99)
    ) {
      return 'Deck desired retention override must be between 70% and 99%.'
    }
    return null
  }, [values.desired_retention, deckOverrides.desired_retention_override])

  const hasValidationErrors =
    !learningStepsValidation.ok ||
    !relearningStepsValidation.ok ||
    !fsrsParamsValidation.ok ||
    retentionError !== null

  function updateValue<K extends keyof DeckPresetValues>(
    key: K,
    nextVal: DeckPresetValues[K],
  ) {
    setValues((prev) => ({ ...prev, [key]: nextVal }))
    setSaveError(null)
  }

  function updateAutoAdvance<K extends keyof AutoAdvanceConfig>(
    key: K,
    nextVal: AutoAdvanceConfig[K],
  ) {
    setValues((prev) => ({
      ...prev,
      auto_advance: { ...prev.auto_advance, [key]: nextVal },
    }))
    setSaveError(null)
  }

  function handlePresetDropdownChange(nextPresetId: string) {
    const found = presets.find((p) => p.id === nextPresetId)
    if (!found) return
    applyPresetToForm(found)
    setCurrentOptimizeFeedback(null)
    setSaveError(null)
  }

  async function handleOptimizeCurrentPreset() {
    if (!selectedPreset || saving || isOptimizerBusy) return
    setSaveError(null)
    setCurrentOptimizeFeedback(null)
    setOptimizingCurrent(true)

    try {
      const result = await optimizePresetViaApi({
        presetId: selectedPreset.id,
        searchFilter: values.fsrs_search_filter,
        checkHealth: values.check_health_on_optimize,
        relearningSteps: values.relearning_steps,
      })

      if (result.status === 'insufficient_data') {
        setCurrentOptimizeFeedback({
          kind: 'insufficient_data',
          presetId: selectedPreset.id,
          reviewCount: result.reviewCount,
          itemCount: result.itemCount,
          message: result.message,
        })
        return
      }

      const formatted = formatOptimizedWeights(result.parameters)
      setFsrsText(formatted)
      pendingOptimizedMetaRef.current = {
        presetId: selectedPreset.id,
        reviewCount: result.reviewCount,
      }
      if (!values.fsrs_search_filter.trim()) {
        setReviewCountsByPreset((prev) => {
          const next = new Map(prev)
          next.set(selectedPreset.id, result.reviewCount)
          return next
        })
      }
      setCurrentOptimizeFeedback({
        kind: 'ok',
        presetId: selectedPreset.id,
        reviewCount: result.reviewCount,
        itemCount: result.itemCount,
        health: result.health,
      })
    } catch (err: unknown) {
      setCurrentOptimizeFeedback({
        kind: 'error',
        presetId: selectedPreset.id,
        message: formatFriendlyError(
          err,
          'Unable to optimize FSRS parameters.',
        ),
      })
    } finally {
      setOptimizingCurrent(false)
    }
  }

  async function handleOptimizeAllPresets() {
    if (presets.length === 0 || saving || isOptimizerBusy) return
    setSaveError(null)
    setOptimizeAllSummary(null)

    const targetPresets = [...presets]
    const summaryRows: OptimizeAllPresetSummaryRow[] = []
    const previousOptimizedPresets: Array<{
      id: string
      beforeValues: DeckPresetValues
      beforeTracking: {
        fsrs_last_optimized_at: string | null
        fsrs_last_optimized_reviews: number | null
        fsrs_optimize_dismissed_until: string | null
      }
      afterValues: DeckPresetValues
      afterTracking: {
        fsrs_last_optimized_at: string | null
        fsrs_last_optimized_reviews: number | null
        fsrs_optimize_dismissed_until: string | null
      }
    }> = []
    let updatedCount = 0

    try {
      for (let i = 0; i < targetPresets.length; i += 1) {
        const preset = targetPresets[i]
        setOptimizingAllProgress({
          currentIndex: i + 1,
          total: targetPresets.length,
          presetName: preset.name,
        })

        try {
          const result = await optimizePresetViaApi({
            presetId: preset.id,
            searchFilter: preset.fsrs_search_filter,
            checkHealth: preset.check_health_on_optimize,
            relearningSteps: preset.relearning_steps,
          })

          if (result.status === 'insufficient_data') {
            summaryRows.push({
              presetId: preset.id,
              presetName: preset.name,
              outcome: 'skipped_insufficient',
              reviewCount: result.reviewCount,
              itemCount: result.itemCount,
              message: result.message,
            })
            continue
          }

          const roundedWeights = roundWeightsTo4Decimals(result.parameters)
          const nowIso = new Date().toISOString()
          const updatedPreset = await updateDeckPreset(
            userId,
            preset.id,
            {
              ...extractPresetValues(preset),
              fsrs_params: roundedWeights,
            },
            {
              fsrs_last_optimized_at: nowIso,
              fsrs_last_optimized_reviews: result.reviewCount,
              fsrs_optimize_dismissed_until: null,
            },
          )

          if (!preset.fsrs_search_filter.trim()) {
            setReviewCountsByPreset((prev) => {
              const next = new Map(prev)
              next.set(preset.id, result.reviewCount)
              return next
            })
          }

          updatedCount += 1
          previousOptimizedPresets.push({
            id: preset.id,
            beforeValues: extractPresetValues(preset),
            beforeTracking: {
              fsrs_last_optimized_at: preset.fsrs_last_optimized_at,
              fsrs_last_optimized_reviews: preset.fsrs_last_optimized_reviews,
              fsrs_optimize_dismissed_until:
                preset.fsrs_optimize_dismissed_until,
            },
            afterValues: extractPresetValues(updatedPreset),
            afterTracking: {
              fsrs_last_optimized_at: updatedPreset.fsrs_last_optimized_at,
              fsrs_last_optimized_reviews:
                updatedPreset.fsrs_last_optimized_reviews,
              fsrs_optimize_dismissed_until:
                updatedPreset.fsrs_optimize_dismissed_until,
            },
          })
          setPresets((prev) =>
            prev.map((p) => (p.id === updatedPreset.id ? updatedPreset : p)),
          )

          if (preset.id === selectedPresetId) {
            const formatted = formatOptimizedWeights(roundedWeights)
            setValues((prev) => ({
              ...prev,
              fsrs_params: roundedWeights,
            }))
            setFsrsText(formatted)
            setBaseline((prev) =>
              prev && prev.presetId === updatedPreset.id
                ? {
                    ...prev,
                    values: {
                      ...prev.values,
                      fsrs_params: roundedWeights,
                    },
                    fsrsText: formatted,
                  }
                : prev,
            )
          }

          summaryRows.push({
            presetId: preset.id,
            presetName: preset.name,
            outcome: 'updated',
            reviewCount: result.reviewCount,
            itemCount: result.itemCount,
            health: result.health,
          })
        } catch (err: unknown) {
          summaryRows.push({
            presetId: preset.id,
            presetName: preset.name,
            outcome: 'failed',
            message: formatFriendlyError(err, 'Optimization failed.'),
          })
        }
      }

      if (updatedCount > 0) {
        pushUndo({
          label: 'Deck Options',
          deckId: deck.id,
          undo: async () => {
            for (const snap of previousOptimizedPresets) {
              await updateDeckPreset(
                userId,
                snap.id,
                snap.beforeValues,
                snap.beforeTracking,
              )
            }
          },
          redo: async () => {
            for (const snap of previousOptimizedPresets) {
              await updateDeckPreset(
                userId,
                snap.id,
                snap.afterValues,
                snap.afterTracking,
              )
            }
          },
        })
        await onSaved()
        onNotify(
          `Optimized and saved ${updatedCount} ${updatedCount === 1 ? 'preset' : 'presets'}`,
          'success',
          { canUndo: true },
        )
      }
      setOptimizeAllSummary(summaryRows)
    } finally {
      setOptimizingAllProgress(null)
    }
  }

  async function handleSave(applyToAllSubdecks = false) {
    if (!selectedPreset || saving || isOptimizerBusy) return
    setSplitMenuOpen(false)
    setSaveError(null)

    if (!learningStepsValidation.ok) {
      setSaveError(learningStepsValidation.error)
      return
    }
    if (!relearningStepsValidation.ok) {
      setSaveError(relearningStepsValidation.error)
      return
    }
    if (!fsrsParamsValidation.ok) {
      setSaveError(fsrsParamsValidation.error)
      return
    }
    if (retentionError) {
      setSaveError(retentionError)
      return
    }

    const sanitizedValues: DeckPresetValues = {
      ...values,
      new_cards_per_day: Math.max(0, Math.min(9999, Math.round(values.new_cards_per_day))),
      max_reviews_per_day: Math.max(0, Math.min(9999, Math.round(values.max_reviews_per_day))),
      learning_steps: learningStepsValidation.normalized,
      relearning_steps: relearningStepsValidation.normalized,
      leech_threshold: Math.max(0, Math.min(999, Math.round(values.leech_threshold))),
      fsrs_params: fsrsParamsValidation.weights,
      max_interval: Math.max(1, Math.min(36500, Math.round(values.max_interval))),
      max_answer_seconds: Math.max(1, Math.min(3600, Math.round(values.max_answer_seconds))),
      auto_advance: {
        ...values.auto_advance,
        questionSeconds: Math.max(
          0,
          Math.min(3600, Number(values.auto_advance.questionSeconds) || 0),
        ),
        answerSeconds: Math.max(
          0,
          Math.min(3600, Number(values.auto_advance.answerSeconds) || 0),
        ),
      },
    }

    const schedulingChanges = baseline
      ? detectSchedulingChanges({
          prevPresetId: baseline.presetId,
          nextPresetId: selectedPreset.id,
          prevPresetValues: baseline.values,
          nextPresetValues: sanitizedValues,
          prevDeckRetentionOverride:
            baseline.deckOverrides.desired_retention_override,
          nextDeckRetentionOverride: deckOverrides.desired_retention_override,
          applyToAllSubdecks,
        })
      : {
          anyChanged: false,
          presetSchedulingChanged: false,
          deckRetentionChanged: false,
        }

    const shouldReschedule =
      sanitizedValues.reschedule_on_change && schedulingChanges.anyChanged

    const shouldRecordOptimized =
      sanitizedValues.fsrs_params !== null &&
      (pendingOptimizedMetaRef.current?.presetId === selectedPreset.id ||
        JSON.stringify(baseline?.values.fsrs_params ?? null) !==
          JSON.stringify(sanitizedValues.fsrs_params))

    const optimizeTrackingPatch = shouldRecordOptimized
      ? {
          fsrs_last_optimized_at: new Date().toISOString(),
          fsrs_last_optimized_reviews:
            pendingOptimizedMetaRef.current?.presetId === selectedPreset.id
              ? pendingOptimizedMetaRef.current.reviewCount
              : (reviewCountsByPreset.get(selectedPreset.id) ?? 0),
          fsrs_optimize_dismissed_until: null,
        }
      : undefined

    const affectedDeckIdsForUndo = applyToAllSubdecks
      ? new Set(getSubtreeDeckIds(deck, allDecks))
      : new Set([deck.id])

    const previousDeckStates = allDecks
      .filter((d) => affectedDeckIdsForUndo.has(d.id))
      .map((d) => ({
        id: d.id,
        preset_id: d.preset_id,
        new_limit_override: d.new_limit_override,
        review_limit_override: d.review_limit_override,
        desired_retention_override: d.desired_retention_override,
      }))

    const optionsUndoSnapshot: DeckOptionsUndoSnapshot = {
      editedPresetId: selectedPreset.id,
      previousPresetValues: extractPresetValues(selectedPreset),
      previousOptimizeTracking: {
        fsrs_last_optimized_at: selectedPreset.fsrs_last_optimized_at,
        fsrs_last_optimized_reviews: selectedPreset.fsrs_last_optimized_reviews,
        fsrs_optimize_dismissed_until:
          selectedPreset.fsrs_optimize_dismissed_until,
      },
      deckId: deck.id,
      previousDeckStates,
      previousTodayOverride: {
        studyDate,
        new_limit: baseline?.todayOverrides.new_limit ?? null,
        review_limit: baseline?.todayOverrides.review_limit ?? null,
      },
    }

    setSaving(true)
    setRescheduleProgress(null)
    try {
      const { updatedPreset, subdecksUpdated } = await saveDeckOptions({
        userId,
        deck,
        allDecks,
        presetId: selectedPreset.id,
        presetValues: sanitizedValues,
        deckOverrides,
        todayOverrides: {
          studyDate,
          new_limit: todayOverrides.new_limit,
          review_limit: todayOverrides.review_limit,
        },
        applyToAllSubdecks,
        optimizeTrackingPatch,
      })

      if (pendingOptimizedMetaRef.current?.presetId === selectedPreset.id) {
        pendingOptimizedMetaRef.current = null
      }

      let finalPreset = updatedPreset
      let rescheduledCount: number | null = null

      if (shouldReschedule) {
        const subtreeIdSet = applyToAllSubdecks
          ? new Set(getSubtreeDeckIds(deck, allDecks))
          : null
        const fallbackDefaultId = defaultPreset?.id ?? ''

        const updatedDeckSnapshots = allDecks.map((d) => {
          if (d.id === deck.id) {
            return {
              ...d,
              preset_id: selectedPreset.id,
              desired_retention_override:
                deckOverrides.desired_retention_override,
            }
          }
          if (subtreeIdSet?.has(d.id)) {
            return {
              ...d,
              preset_id: selectedPreset.id,
            }
          }
          return d
        })

        const affectedDecks =
          !schedulingChanges.presetSchedulingChanged &&
          schedulingChanges.deckRetentionChanged
            ? updatedDeckSnapshots.filter((d) => d.id === deck.id)
            : updatedDeckSnapshots.filter(
                (d) => (d.preset_id ?? fallbackDefaultId) === selectedPreset.id,
              )

        const rescheduleRes = await rescheduleReviewCardsForDecks({
          userId,
          affectedDecks,
          presetValues: sanitizedValues,
          onProgress: setRescheduleProgress,
        })
        rescheduledCount = rescheduleRes.rescheduledCount
        clearUndo()

        // Reset reschedule_on_change back to false (Anki parity)
        finalPreset = await updateDeckPreset(userId, updatedPreset.id, {
          ...extractPresetValues(updatedPreset),
          reschedule_on_change: false,
        })
      } else {
        const afterDeckStates = previousDeckStates.map((d) =>
          d.id === deck.id
            ? {
                id: d.id,
                preset_id: finalPreset.id,
                new_limit_override: deckOverrides.new_limit_override,
                review_limit_override: deckOverrides.review_limit_override,
                desired_retention_override:
                  deckOverrides.desired_retention_override,
              }
            : {
                ...d,
                preset_id: finalPreset.id,
              },
        )
        const afterOptionsSnapshot: DeckOptionsUndoSnapshot = {
          editedPresetId: finalPreset.id,
          previousPresetValues: extractPresetValues(finalPreset),
          previousOptimizeTracking: {
            fsrs_last_optimized_at: finalPreset.fsrs_last_optimized_at,
            fsrs_last_optimized_reviews: finalPreset.fsrs_last_optimized_reviews,
            fsrs_optimize_dismissed_until:
              finalPreset.fsrs_optimize_dismissed_until,
          },
          deckId: deck.id,
          previousDeckStates: afterDeckStates,
          previousTodayOverride: {
            studyDate,
            new_limit: todayOverrides.new_limit,
            review_limit: todayOverrides.review_limit,
          },
        }
        pushUndo({
          label: 'Deck Options',
          deckId: deck.id,
          undo: async () => {
            await restoreDeckOptionsSnapshot(userId, optionsUndoSnapshot)
          },
          redo: async () => {
            await restoreDeckOptionsSnapshot(userId, afterOptionsSnapshot)
          },
        })
      }

      const formattedFsrs = formatFsrsParameters(finalPreset.fsrs_params)
      const finalValues = extractPresetValues(finalPreset)
      setPresets((prev) =>
        prev.map((p) => (p.id === finalPreset.id ? finalPreset : p)),
      )
      setValues(finalValues)
      setFsrsText(formattedFsrs)
      setBaseline({
        presetId: finalPreset.id,
        values: finalValues,
        fsrsText: formattedFsrs,
        deckOverrides: { ...deckOverrides },
        todayOverrides: { ...todayOverrides },
      })

      await onSaved()

      if (rescheduledCount !== null) {
        onNotify(
          `Rescheduled ${rescheduledCount} ${rescheduledCount === 1 ? 'card' : 'cards'}`,
        )
      } else if (applyToAllSubdecks) {
        onNotify(
          `Saved "${finalPreset.name}" and applied to ${subdecksUpdated} ${subdecksUpdated === 1 ? 'deck' : 'decks'}`,
          'success',
          { canUndo: true },
        )
      } else {
        onNotify(`Saved options for "${deck.name}"`, 'success', {
          canUndo: true,
        })
      }
    } catch (err: unknown) {
      setSaveError(formatFriendlyError(err, 'Unable to save deck options.'))
    } finally {
      setRescheduleProgress(null)
      setSaving(false)
    }
  }

  function openPresetAction(mode: PresetActionModal['mode']) {
    setSplitMenuOpen(false)
    setPresetModalError(null)
    if (mode === 'add') {
      setPresetNameInput('')
    } else if (mode === 'clone') {
      setPresetNameInput(
        selectedPreset ? `${selectedPreset.name} (Copy)` : 'New Preset',
      )
    } else if (mode === 'rename') {
      setPresetNameInput(selectedPreset?.name ?? '')
    }
    setPresetModal({ mode })
  }

  async function handlePresetActionSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!presetModal || presetModalBusy) return
    setPresetModalError(null)

    if (presetModal.mode === 'delete') {
      if (!selectedPreset || selectedPreset.is_default) return
      setPresetModalBusy(true)
      try {
        const res = await deleteDeckPreset(userId, selectedPreset.id)
        const refreshed = await fetchDeckPresets(userId)
        setPresets(refreshed)
        const fallback =
          refreshed.find((p) => p.id === res.defaultPresetId) ??
          refreshed.find((p) => p.is_default) ??
          refreshed[0]
        if (fallback) {
          applyPresetToForm(fallback)
          setBaseline((prev) =>
            prev
              ? {
                  ...prev,
                  presetId: fallback.id,
                  values: extractPresetValues(fallback),
                  fsrsText: formatFsrsParameters(fallback.fsrs_params),
                }
              : null,
          )
        }
        await onSaved()
        setPresetModal(null)
        onNotify(
          res.reassignedDecks > 0
            ? `Deleted "${selectedPreset.name}" (${res.reassignedDecks} ${res.reassignedDecks === 1 ? 'deck' : 'decks'} moved to Default)`
            : `Deleted "${selectedPreset.name}"`,
          'info',
        )
      } catch (err: unknown) {
        setPresetModalError(
          formatFriendlyError(err, 'Unable to delete preset.'),
        )
      } finally {
        setPresetModalBusy(false)
      }
      return
    }

    const trimmed = presetNameInput.trim()
    if (!trimmed) {
      setPresetModalError('Enter a preset name.')
      return
    }

    setPresetModalBusy(true)
    try {
      if (presetModal.mode === 'add') {
        const created = await createDeckPreset(userId, trimmed)
        const refreshed = await fetchDeckPresets(userId)
        setPresets(refreshed)
        applyPresetToForm(created)
        setPresetModal(null)
        onNotify(`Created preset "${created.name}"`)
      } else if (presetModal.mode === 'clone' && selectedPreset) {
        const cloned = await cloneDeckPreset(userId, selectedPreset, trimmed)
        const refreshed = await fetchDeckPresets(userId)
        setPresets(refreshed)
        applyPresetToForm(cloned)
        setPresetModal(null)
        onNotify(`Cloned "${selectedPreset.name}" as "${cloned.name}"`)
      } else if (presetModal.mode === 'rename' && selectedPreset) {
        const renamed = await renameDeckPreset(userId, selectedPreset.id, trimmed)
        setPresets((prev) =>
          prev.map((p) => (p.id === renamed.id ? renamed : p)),
        )
        setPresetModal(null)
        onNotify(`Renamed preset to "${renamed.name}"`)
      }
    } catch (err: unknown) {
      setPresetModalError(
        formatFriendlyError(err, 'Unable to update preset.'),
      )
    } finally {
      setPresetModalBusy(false)
    }
  }

  // Helpers for 3-tab Daily Limits inputs
  function renderLimitControl(params: {
    label: string
    idPrefix: string
    tab: LimitTab
    onTabChange: (t: LimitTab) => void
    presetValue: number
    defaultPresetValue: number
    deckValue: number | null
    todayValue: number | null
    onPresetChange: (n: number) => void
    onDeckChange: (n: number | null) => void
    onTodayChange: (n: number | null) => void
  }) {
    const activeTab = params.tab
    const inputValue =
      activeTab === 'preset'
        ? String(params.presetValue)
        : activeTab === 'deck'
          ? params.deckValue === null
            ? ''
            : String(params.deckValue)
          : params.todayValue === null
            ? ''
            : String(params.todayValue)

    const isModified =
      activeTab === 'preset'
        ? params.presetValue !== params.defaultPresetValue
        : activeTab === 'deck'
          ? params.deckValue !== null
          : params.todayValue !== null

    function handleReset() {
      if (activeTab === 'preset') {
        params.onPresetChange(params.defaultPresetValue)
      } else if (activeTab === 'deck') {
        params.onDeckChange(null)
      } else {
        params.onTodayChange(null)
      }
    }

    function handleInputChange(raw: string) {
      if (activeTab === 'preset') {
        const num = raw === '' ? 0 : Math.max(0, Math.min(9999, Number(raw)))
        if (Number.isFinite(num)) params.onPresetChange(Math.round(num))
        return
      }
      if (raw.trim() === '') {
        if (activeTab === 'deck') params.onDeckChange(null)
        else params.onTodayChange(null)
        return
      }
      const num = Math.max(0, Math.min(9999, Number(raw)))
      if (Number.isFinite(num)) {
        const rounded = Math.round(num)
        if (activeTab === 'deck') params.onDeckChange(rounded)
        else params.onTodayChange(rounded)
      }
    }

    const inheritedDisplay =
      activeTab === 'today'
        ? (params.deckValue ?? params.presetValue)
        : params.presetValue

    const tabs: ReadonlyArray<{ id: LimitTab; label: string; hasDot: boolean }> = [
      { id: 'preset', label: 'Preset', hasDot: false },
      { id: 'deck', label: 'This deck', hasDot: params.deckValue !== null },
      { id: 'today', label: 'Today only', hasDot: params.todayValue !== null },
    ]

    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <label
              htmlFor={`${params.idPrefix}-input`}
              className="text-sm font-medium text-text"
            >
              {params.label}
            </label>
            <ResetIconButton
              visible={isModified}
              label={params.label}
              onReset={handleReset}
            />
          </div>

          <div
            role="tablist"
            aria-label={`${params.label} scope`}
            className="inline-flex overflow-hidden rounded-sm border border-border bg-bg p-0.5"
          >
            {tabs.map((t) => {
              const active = activeTab === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => params.onTabChange(t.id)}
                  className={`inline-flex min-h-[28px] items-center gap-1 rounded-[3px] px-2 text-[11px] font-medium transition-colors ${
                    active
                      ? 'bg-accent text-[#FCFBF8]'
                      : 'text-text-muted hover:text-text'
                  }`}
                >
                  <span>{t.label}</span>
                  {t.hasDot && (
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 rounded-full ${
                        active ? 'bg-[#FCFBF8]' : 'bg-accent'
                      }`}
                    />
                  )}
                </button>
              )
            })}
          </div>
        </div>

        <input
          id={`${params.idPrefix}-input`}
          type="number"
          min={0}
          max={9999}
          step={1}
          value={inputValue}
          onChange={(e) => handleInputChange(e.target.value)}
          placeholder={
            activeTab === 'preset'
              ? String(params.defaultPresetValue)
              : `Inherit (${inheritedDisplay})`
          }
          className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm tabular-nums text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[36px]"
        />
        {activeTab === 'today' && (
          <p className="text-[11px] text-text-muted">
            Applies to <span className="font-mono">{studyDate}</span> only. Leave
            empty to inherit ({inheritedDisplay}).
          </p>
        )}
      </div>
    )
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="deck-options-title"
      className="fixed inset-0 z-50 flex flex-col bg-bg text-text"
    >
      {/* Sticky Top Bar */}
      <header className="sticky top-0 z-30 border-b border-border bg-surface">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={requestClose}
              className="inline-flex min-h-[40px] shrink-0 items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[36px]"
            >
              ← Back
            </button>
            <div className="min-w-0">
              <h1
                id="deck-options-title"
                className="truncate font-serif text-base font-semibold text-text sm:text-lg"
              >
                Options for {deck.name}
              </h1>
            </div>
          </div>

          <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
            {/* Preset Selector */}
            <div className="min-w-[200px] flex-1 sm:flex-initial">
              <select
                aria-label="Deck preset"
                disabled={loading || saving || isOptimizerBusy || presets.length === 0}
                value={selectedPresetId}
                onChange={(e) => handlePresetDropdownChange(e.target.value)}
                className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none disabled:opacity-50 sm:min-h-[36px]"
              >
                {presets.map((preset) => {
                  const count = presetUsageCount.get(preset.id) ?? 0
                  return (
                    <option key={preset.id} value={preset.id}>
                      {preset.name} (used by {count}{' '}
                      {count === 1 ? 'deck' : 'decks'})
                    </option>
                  )
                })}
              </select>
            </div>

            {/* Split Save + Preset Actions Button */}
            <div ref={splitMenuRef} className="relative inline-flex shrink-0">
              <button
                type="button"
                disabled={
                  loading ||
                  !isDirty ||
                  saving ||
                  isOptimizerBusy ||
                  hasValidationErrors
                }
                onClick={() => void handleSave(false)}
                className="min-h-[40px] rounded-l-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[36px]"
              >
                {rescheduleProgress
                  ? rescheduleProgress.phase === 'updating'
                    ? `Rescheduling ${rescheduleProgress.processed}/${rescheduleProgress.total}…`
                    : 'Rescheduling…'
                  : saving
                    ? 'Saving…'
                    : 'Save'}
              </button>
              <button
                type="button"
                disabled={loading || saving || isOptimizerBusy}
                aria-label="Preset actions and save options"
                aria-haspopup="menu"
                aria-expanded={splitMenuOpen}
                onClick={() => setSplitMenuOpen((prev) => !prev)}
                className="inline-flex min-h-[40px] min-w-[36px] items-center justify-center rounded-r-md border-l border-[#FCFBF8]/25 bg-accent px-2 text-xs text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[36px]"
              >
                ▾
              </button>

              {splitMenuOpen && (
                <div
                  role="menu"
                  aria-label="Preset options"
                  className="absolute right-0 top-full z-40 mt-1.5 w-52 overflow-hidden rounded-md border border-border bg-surface py-1 text-sm"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={hasValidationErrors}
                    onClick={() => void handleSave(true)}
                    className="flex min-h-[40px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-40 sm:min-h-[36px]"
                  >
                    Save to All Subdecks
                  </button>
                  <div className="my-1 border-t border-border" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => openPresetAction('add')}
                    className="flex min-h-[40px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[36px]"
                  >
                    Add Preset
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => openPresetAction('clone')}
                    className="flex min-h-[40px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[36px]"
                  >
                    Clone Preset
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => openPresetAction('rename')}
                    className="flex min-h-[40px] w-full items-center px-3 text-left text-xs font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[36px]"
                  >
                    Rename Preset
                  </button>
                  <div className="my-1 border-t border-border" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!selectedPreset || selectedPreset.is_default}
                    title={
                      selectedPreset?.is_default
                        ? 'The Default preset cannot be deleted'
                        : 'Delete current preset'
                    }
                    onClick={() => openPresetAction('delete')}
                    className="flex min-h-[40px] w-full items-center px-3 text-left text-xs font-medium text-stamp transition-colors hover:bg-stamp/10 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-[36px]"
                  >
                    Delete Preset
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Scrollable Body */}
      <main className="min-h-0 flex-1 overflow-y-auto px-4 py-5 pb-14">
        <div className="mx-auto max-w-6xl space-y-4">
          {(loadError || saveError) && (
            <div
              role="alert"
              className="rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
            >
              {saveError ?? loadError}
            </div>
          )}

          {loading ? (
            <div className="rounded-md border border-border bg-surface p-12 text-center text-sm text-text-muted">
              Loading deck options…
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {/* LEFT COLUMN */}
              <div className="space-y-4">
                {/* 1. Daily Limits */}
                <SectionCard title="Daily Limits">
                  {renderLimitControl({
                    label: 'New cards/day',
                    idPrefix: 'opt-new-limit',
                    tab: newLimitTab,
                    onTabChange: setNewLimitTab,
                    presetValue: values.new_cards_per_day,
                    defaultPresetValue: DEFAULT_PRESET_VALUES.new_cards_per_day,
                    deckValue: deckOverrides.new_limit_override,
                    todayValue: todayOverrides.new_limit,
                    onPresetChange: (n) => updateValue('new_cards_per_day', n),
                    onDeckChange: (n) =>
                      setDeckOverrides((prev) => ({
                        ...prev,
                        new_limit_override: n,
                      })),
                    onTodayChange: (n) =>
                      setTodayOverrides((prev) => ({ ...prev, new_limit: n })),
                  })}

                  {renderLimitControl({
                    label: 'Maximum reviews/day',
                    idPrefix: 'opt-review-limit',
                    tab: reviewLimitTab,
                    onTabChange: setReviewLimitTab,
                    presetValue: values.max_reviews_per_day,
                    defaultPresetValue: DEFAULT_PRESET_VALUES.max_reviews_per_day,
                    deckValue: deckOverrides.review_limit_override,
                    todayValue: todayOverrides.review_limit,
                    onPresetChange: (n) => updateValue('max_reviews_per_day', n),
                    onDeckChange: (n) =>
                      setDeckOverrides((prev) => ({
                        ...prev,
                        review_limit_override: n,
                      })),
                    onTodayChange: (n) =>
                      setTodayOverrides((prev) => ({ ...prev, review_limit: n })),
                  })}

                  <div className="space-y-3 border-t border-border pt-3">
                    <ToggleRow
                      id="opt-ignore-review-limit"
                      label="New cards ignore review limit"
                      checked={values.new_cards_ignore_review_limit}
                      isModified={
                        values.new_cards_ignore_review_limit !==
                        DEFAULT_PRESET_VALUES.new_cards_ignore_review_limit
                      }
                      onChange={(next) =>
                        updateValue('new_cards_ignore_review_limit', next)
                      }
                      onReset={() =>
                        updateValue(
                          'new_cards_ignore_review_limit',
                          DEFAULT_PRESET_VALUES.new_cards_ignore_review_limit,
                        )
                      }
                    />

                    <ToggleRow
                      id="opt-limits-from-top"
                      label="Limits start from top"
                      checked={values.limits_start_from_top}
                      isModified={
                        values.limits_start_from_top !==
                        DEFAULT_PRESET_VALUES.limits_start_from_top
                      }
                      onChange={(next) =>
                        updateValue('limits_start_from_top', next)
                      }
                      onReset={() =>
                        updateValue(
                          'limits_start_from_top',
                          DEFAULT_PRESET_VALUES.limits_start_from_top,
                        )
                      }
                    />
                  </div>
                </SectionCard>

                {/* 2. New Cards */}
                <SectionCard title="New Cards">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-learning-steps"
                        className="text-sm font-medium text-text"
                      >
                        Learning steps
                      </label>
                      <ResetIconButton
                        visible={
                          values.learning_steps !==
                          DEFAULT_PRESET_VALUES.learning_steps
                        }
                        label="Learning steps"
                        onReset={() =>
                          updateValue(
                            'learning_steps',
                            DEFAULT_PRESET_VALUES.learning_steps,
                          )
                        }
                      />
                    </div>
                    <input
                      id="opt-learning-steps"
                      type="text"
                      value={values.learning_steps}
                      onChange={(e) =>
                        updateValue('learning_steps', e.target.value)
                      }
                      placeholder="e.g. 1m 10m"
                      className={`min-h-[40px] w-full rounded-md border bg-bg px-3 font-mono text-sm text-text placeholder:font-sans placeholder:text-text-muted/60 focus:outline-none sm:min-h-[36px] ${
                        learningStepsValidation.ok
                          ? 'border-border focus:border-accent'
                          : 'border-stamp focus:border-stamp'
                      }`}
                    />
                    {learningStepsValidation.ok ? (
                      <p className="text-[11px] leading-relaxed text-text-muted">
                        Space-separated steps under 1 day (e.g. 1m 10m).
                      </p>
                    ) : (
                      <p className="text-xs text-stamp">
                        {learningStepsValidation.error}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-insertion-order"
                        className="text-sm font-medium text-text"
                      >
                        Insertion order
                      </label>
                      <ResetIconButton
                        visible={
                          values.insertion_order !==
                          DEFAULT_PRESET_VALUES.insertion_order
                        }
                        label="Insertion order"
                        onReset={() =>
                          updateValue(
                            'insertion_order',
                            DEFAULT_PRESET_VALUES.insertion_order,
                          )
                        }
                      />
                    </div>
                    <select
                      id="opt-insertion-order"
                      value={values.insertion_order}
                      onChange={(e) =>
                        updateValue(
                          'insertion_order',
                          e.target.value as InsertionOrder,
                        )
                      }
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    >
                      <option value="sequential">
                        Sequential (oldest cards first)
                      </option>
                      <option value="random">Random</option>
                    </select>
                  </div>
                </SectionCard>

                {/* 3. Lapses */}
                <SectionCard title="Lapses">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-relearning-steps"
                        className="text-sm font-medium text-text"
                      >
                        Relearning steps
                      </label>
                      <ResetIconButton
                        visible={
                          values.relearning_steps !==
                          DEFAULT_PRESET_VALUES.relearning_steps
                        }
                        label="Relearning steps"
                        onReset={() =>
                          updateValue(
                            'relearning_steps',
                            DEFAULT_PRESET_VALUES.relearning_steps,
                          )
                        }
                      />
                    </div>
                    <input
                      id="opt-relearning-steps"
                      type="text"
                      value={values.relearning_steps}
                      onChange={(e) =>
                        updateValue('relearning_steps', e.target.value)
                      }
                      placeholder="e.g. 10m"
                      className={`min-h-[40px] w-full rounded-md border bg-bg px-3 font-mono text-sm text-text placeholder:font-sans placeholder:text-text-muted/60 focus:outline-none sm:min-h-[36px] ${
                        relearningStepsValidation.ok
                          ? 'border-border focus:border-accent'
                          : 'border-stamp focus:border-stamp'
                      }`}
                    />
                    {relearningStepsValidation.ok ? (
                      <p className="text-[11px] leading-relaxed text-text-muted">
                        Space-separated steps under 1 day (e.g. 10m).
                      </p>
                    ) : (
                      <p className="text-xs text-stamp">
                        {relearningStepsValidation.error}
                      </p>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1">
                        <label
                          htmlFor="opt-leech-threshold"
                          className="text-sm font-medium text-text"
                        >
                          Leech threshold
                        </label>
                        <ResetIconButton
                          visible={
                            values.leech_threshold !==
                            DEFAULT_PRESET_VALUES.leech_threshold
                          }
                          label="Leech threshold"
                          onReset={() =>
                            updateValue(
                              'leech_threshold',
                              DEFAULT_PRESET_VALUES.leech_threshold,
                            )
                          }
                        />
                      </div>
                      <input
                        id="opt-leech-threshold"
                        type="number"
                        min={0}
                        max={999}
                        step={1}
                        value={values.leech_threshold}
                        onChange={(e) => {
                          const num = Number(e.target.value)
                          if (Number.isFinite(num)) {
                            updateValue(
                              'leech_threshold',
                              Math.max(0, Math.min(999, Math.round(num))),
                            )
                          }
                        }}
                        className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm tabular-nums text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1">
                        <label
                          htmlFor="opt-leech-action"
                          className="text-sm font-medium text-text"
                        >
                          Leech action
                        </label>
                        <ResetIconButton
                          visible={
                            values.leech_action !==
                            DEFAULT_PRESET_VALUES.leech_action
                          }
                          label="Leech action"
                          onReset={() =>
                            updateValue(
                              'leech_action',
                              DEFAULT_PRESET_VALUES.leech_action,
                            )
                          }
                        />
                      </div>
                      <select
                        id="opt-leech-action"
                        value={values.leech_action}
                        onChange={(e) =>
                          updateValue(
                            'leech_action',
                            e.target.value as LeechAction,
                          )
                        }
                        className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                      >
                        <option value="tag_only">Tag Only</option>
                        <option value="suspend">Suspend</option>
                      </select>
                    </div>
                  </div>
                </SectionCard>

                {/* 4. Display Order */}
                <SectionCard title="Display Order">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-gather-order"
                        className="text-sm font-medium text-text"
                      >
                        New card gather order
                      </label>
                      <ResetIconButton
                        visible={
                          values.new_gather_order !==
                          DEFAULT_PRESET_VALUES.new_gather_order
                        }
                        label="New card gather order"
                        onReset={() =>
                          updateValue(
                            'new_gather_order',
                            DEFAULT_PRESET_VALUES.new_gather_order,
                          )
                        }
                      />
                    </div>
                    <select
                      id="opt-gather-order"
                      value={values.new_gather_order}
                      onChange={(e) =>
                        updateValue(
                          'new_gather_order',
                          e.target.value as NewGatherOrder,
                        )
                      }
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    >
                      <option value="deck">Deck</option>
                      <option value="deck_then_random_notes">
                        Deck, then random notes
                      </option>
                      <option value="ascending_position">
                        Ascending position
                      </option>
                      <option value="descending_position">
                        Descending position
                      </option>
                      <option value="random_notes">Random notes</option>
                      <option value="random_cards">Random cards</option>
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-new-sort-order"
                        className="text-sm font-medium text-text"
                      >
                        New card sort order
                      </label>
                      <ResetIconButton
                        visible={
                          values.new_sort_order !==
                          DEFAULT_PRESET_VALUES.new_sort_order
                        }
                        label="New card sort order"
                        onReset={() =>
                          updateValue(
                            'new_sort_order',
                            DEFAULT_PRESET_VALUES.new_sort_order,
                          )
                        }
                      />
                    </div>
                    <select
                      id="opt-new-sort-order"
                      value={values.new_sort_order}
                      onChange={(e) =>
                        updateValue(
                          'new_sort_order',
                          e.target.value as NewSortOrder,
                        )
                      }
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    >
                      <option value="card_type_then_order_gathered">
                        Card type, then order gathered
                      </option>
                      <option value="order_gathered">Order gathered</option>
                      <option value="card_type_then_random">
                        Card type, then random
                      </option>
                      <option value="random_note_then_card_type">
                        Random note, then card type
                      </option>
                      <option value="random">Random</option>
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-new-review-order"
                        className="text-sm font-medium text-text"
                      >
                        New/review order
                      </label>
                      <ResetIconButton
                        visible={
                          values.new_review_order !==
                          DEFAULT_PRESET_VALUES.new_review_order
                        }
                        label="New/review order"
                        onReset={() =>
                          updateValue(
                            'new_review_order',
                            DEFAULT_PRESET_VALUES.new_review_order,
                          )
                        }
                      />
                    </div>
                    <select
                      id="opt-new-review-order"
                      value={values.new_review_order}
                      onChange={(e) =>
                        updateValue(
                          'new_review_order',
                          e.target.value as QueueMixOrder,
                        )
                      }
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    >
                      <option value="mix">Mix with reviews</option>
                      <option value="after_reviews">Show after reviews</option>
                      <option value="before_reviews">Show before reviews</option>
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-interday-order"
                        className="text-sm font-medium text-text"
                      >
                        Interday learning/review order
                      </label>
                      <ResetIconButton
                        visible={
                          values.interday_learning_order !==
                          DEFAULT_PRESET_VALUES.interday_learning_order
                        }
                        label="Interday learning/review order"
                        onReset={() =>
                          updateValue(
                            'interday_learning_order',
                            DEFAULT_PRESET_VALUES.interday_learning_order,
                          )
                        }
                      />
                    </div>
                    <select
                      id="opt-interday-order"
                      value={values.interday_learning_order}
                      onChange={(e) =>
                        updateValue(
                          'interday_learning_order',
                          e.target.value as QueueMixOrder,
                        )
                      }
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    >
                      <option value="mix">Mix with reviews</option>
                      <option value="after_reviews">Show after reviews</option>
                      <option value="before_reviews">Show before reviews</option>
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-review-sort-order"
                        className="text-sm font-medium text-text"
                      >
                        Review sort order
                      </label>
                      <ResetIconButton
                        visible={
                          values.review_sort_order !==
                          DEFAULT_PRESET_VALUES.review_sort_order
                        }
                        label="Review sort order"
                        onReset={() =>
                          updateValue(
                            'review_sort_order',
                            DEFAULT_PRESET_VALUES.review_sort_order,
                          )
                        }
                      />
                    </div>
                    <select
                      id="opt-review-sort-order"
                      value={values.review_sort_order}
                      onChange={(e) =>
                        updateValue(
                          'review_sort_order',
                          e.target.value as ReviewSortOrder,
                        )
                      }
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    >
                      <option value="due_date_then_random">
                        Due date, then random
                      </option>
                      <option value="due_date_then_deck">
                        Due date, then deck
                      </option>
                      <option value="deck_then_due_date">
                        Deck, then due date
                      </option>
                      <option value="ascending_intervals">
                        Ascending intervals
                      </option>
                      <option value="descending_intervals">
                        Descending intervals
                      </option>
                      <option value="relative_overdueness">
                        Relative overdueness
                      </option>
                      <option value="descending_retrievability">
                        Descending retrievability
                      </option>
                      <option value="ascending_retrievability">
                        Ascending retrievability
                      </option>
                    </select>
                  </div>
                </SectionCard>

                {/* 5. FSRS */}
                <div ref={fsrsSectionRef}>
                <SectionCard title="FSRS" subtitle="FSRS-6">
                  {/* Desired retention (Preset | This deck) */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1">
                        <label
                          htmlFor="opt-desired-retention"
                          className="text-sm font-medium text-text"
                        >
                          Desired retention
                        </label>
                        <ResetIconButton
                          visible={
                            retentionTab === 'preset'
                              ? values.desired_retention !==
                                DEFAULT_PRESET_VALUES.desired_retention
                              : deckOverrides.desired_retention_override !== null
                          }
                          label="Desired retention"
                          onReset={() => {
                            if (retentionTab === 'preset') {
                              updateValue(
                                'desired_retention',
                                DEFAULT_PRESET_VALUES.desired_retention,
                              )
                              setPresetRetentionDraft(
                                retentionToPercentString(
                                  DEFAULT_PRESET_VALUES.desired_retention,
                                ),
                              )
                            } else {
                              setDeckOverrides((prev) => ({
                                ...prev,
                                desired_retention_override: null,
                              }))
                              setDeckRetentionDraft('')
                            }
                          }}
                        />
                      </div>

                      <div
                        role="tablist"
                        aria-label="Desired retention scope"
                        className="inline-flex overflow-hidden rounded-sm border border-border bg-bg p-0.5"
                      >
                        {(
                          [
                            { id: 'preset', label: 'Preset', hasDot: false },
                            {
                              id: 'deck',
                              label: 'This deck',
                              hasDot:
                                deckOverrides.desired_retention_override !== null,
                            },
                          ] as const
                        ).map((t) => {
                          const active = retentionTab === t.id
                          return (
                            <button
                              key={t.id}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              onClick={() => setRetentionTab(t.id)}
                              className={`inline-flex min-h-[28px] items-center gap-1 rounded-[3px] px-2 text-[11px] font-medium transition-colors ${
                                active
                                  ? 'bg-accent text-[#FCFBF8]'
                                  : 'text-text-muted hover:text-text'
                              }`}
                            >
                              <span>{t.label}</span>
                              {t.hasDot && (
                                <span
                                  aria-hidden="true"
                                  className={`h-1.5 w-1.5 rounded-full ${
                                    active ? 'bg-[#FCFBF8]' : 'bg-accent'
                                  }`}
                                />
                              )}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <div className="relative flex items-center">
                      <input
                        id="opt-desired-retention"
                        type="number"
                        min={70}
                        max={99}
                        step={0.5}
                        value={
                          retentionTab === 'preset'
                            ? presetRetentionDraft
                            : deckRetentionDraft
                        }
                        onChange={(e) => {
                          const raw = e.target.value
                          if (retentionTab === 'preset') {
                            setPresetRetentionDraft(raw)
                            const converted = percentToRetention(raw)
                            if (converted !== null) {
                              updateValue('desired_retention', converted)
                            }
                          } else {
                            setDeckRetentionDraft(raw)
                            const converted = percentToRetention(raw)
                            setDeckOverrides((prev) => ({
                              ...prev,
                              desired_retention_override: converted,
                            }))
                          }
                        }}
                        placeholder={
                          retentionTab === 'preset'
                            ? '90'
                            : `Inherit (${retentionToPercentString(values.desired_retention)}%)`
                        }
                        className={`min-h-[40px] w-full rounded-md border bg-bg py-2 pr-8 pl-3 text-sm tabular-nums text-text placeholder:text-text-muted/60 focus:outline-none sm:min-h-[36px] ${
                          retentionError
                            ? 'border-stamp focus:border-stamp'
                            : 'border-border focus:border-accent'
                        }`}
                      />
                      <span className="pointer-events-none absolute right-3 text-sm text-text-muted">
                        %
                      </span>
                    </div>
                    {retentionError && (
                      <p className="text-xs text-stamp">{retentionError}</p>
                    )}
                  </div>

                  {/* FSRS Parameters */}
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-fsrs-params"
                        className="text-sm font-medium text-text"
                      >
                        FSRS parameters
                      </label>
                      <ResetIconButton
                        visible={fsrsText.trim().length > 0}
                        label="FSRS parameters"
                        onReset={() => {
                          setFsrsText('')
                          updateValue('fsrs_params', null)
                        }}
                      />
                    </div>
                    <textarea
                      id="opt-fsrs-params"
                      rows={3}
                      spellCheck={false}
                      value={fsrsText}
                      onChange={(e) => {
                        setFsrsText(e.target.value)
                        setSaveError(null)
                      }}
                      placeholder={`Leave empty to use Anki FSRS-6 defaults (${FSRS6_EXPECTED_WEIGHT_COUNT} weights)`}
                      className={`w-full rounded-md border bg-bg p-2.5 font-mono text-xs leading-relaxed text-text placeholder:font-sans placeholder:text-text-muted/60 focus:outline-none ${
                        fsrsParamsValidation.ok
                          ? 'border-border focus:border-accent'
                          : 'border-stamp focus:border-stamp'
                      }`}
                    />
                    {!fsrsParamsValidation.ok && (
                      <p className="text-xs text-stamp">
                        {fsrsParamsValidation.error}
                      </p>
                    )}
                  </div>

                  {/* FSRS search filter */}
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-fsrs-filter"
                        className="text-sm font-medium text-text"
                      >
                        FSRS search filter
                      </label>
                      <ResetIconButton
                        visible={values.fsrs_search_filter !== ''}
                        label="FSRS search filter"
                        onReset={() => updateValue('fsrs_search_filter', '')}
                      />
                    </div>
                    <input
                      id="opt-fsrs-filter"
                      type="text"
                      value={values.fsrs_search_filter}
                      onChange={(e) =>
                        updateValue('fsrs_search_filter', e.target.value)
                      }
                      placeholder='e.g. -is:suspended'
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 font-mono text-xs text-text placeholder:font-sans placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[36px]"
                    />
                  </div>

                  <div className="space-y-3 border-t border-border pt-3">
                    <ToggleRow
                      id="opt-reschedule-change"
                      label="Reschedule cards on change"
                      checked={values.reschedule_on_change}
                      isModified={
                        values.reschedule_on_change !==
                        DEFAULT_PRESET_VALUES.reschedule_on_change
                      }
                      onChange={(next) =>
                        updateValue('reschedule_on_change', next)
                      }
                      onReset={() =>
                        updateValue(
                          'reschedule_on_change',
                          DEFAULT_PRESET_VALUES.reschedule_on_change,
                        )
                      }
                    />

                    <ToggleRow
                      id="opt-check-health"
                      label="Check health when optimizing"
                      checked={values.check_health_on_optimize}
                      isModified={
                        values.check_health_on_optimize !==
                        DEFAULT_PRESET_VALUES.check_health_on_optimize
                      }
                      onChange={(next) =>
                        updateValue('check_health_on_optimize', next)
                      }
                      onReset={() =>
                        updateValue(
                          'check_health_on_optimize',
                          DEFAULT_PRESET_VALUES.check_health_on_optimize,
                        )
                      }
                    />
                  </div>

                  {/* FSRS Optimizer Controls */}
                  <div className="space-y-3 border-t border-border pt-3">
                    {selectedPresetOptimizeStatus && (
                      selectedPresetOptimizeStatus.eligible ? (
                        <p className="rounded-sm border border-accent/35 bg-accent/5 px-2.5 py-1.5 text-[11px] font-medium tabular-nums text-accent">
                          {selectedPresetOptimizeStatus.hasOptimizedWeights
                            ? `Ready to optimize (${selectedPresetOptimizeStatus.newReviewsSinceLast.toLocaleString()} trainable reviews since last run).`
                            : `Ready to optimize (${selectedPresetOptimizeStatus.totalReviews.toLocaleString()} trainable reviews).`}
                        </p>
                      ) : !selectedPresetOptimizeStatus.hasOptimizedWeights &&
                        selectedPresetOptimizeStatus.totalReviews <
                          FSRS_OPTIMIZE_MIN_REVIEWS ? (
                        <p className="text-[11px] tabular-nums text-text-muted">
                          {selectedPresetOptimizeStatus.totalReviews.toLocaleString()}{' '}
                          / {FSRS_OPTIMIZE_MIN_REVIEWS} trainable reviews —
                          optimize becomes recommended at{' '}
                          {FSRS_OPTIMIZE_MIN_REVIEWS} reviews.
                        </p>
                      ) : selectedPresetOptimizeStatus.hasOptimizedWeights &&
                        selectedPresetOptimizeStatus.daysSinceLastOptimized !==
                          null ? (
                        <p className="text-[11px] tabular-nums text-text-muted">
                          {selectedPresetOptimizeStatus.daysSinceLastOptimized ===
                          0
                            ? 'Optimized today'
                            : selectedPresetOptimizeStatus.daysSinceLastOptimized ===
                                1
                              ? 'Optimized 1 day ago'
                              : `Optimized ${selectedPresetOptimizeStatus.daysSinceLastOptimized} days ago`}{' '}
                          (
                          {selectedPresetOptimizeStatus.newReviewsSinceLast.toLocaleString()}{' '}
                          {selectedPresetOptimizeStatus.newReviewsSinceLast === 1
                            ? 'review'
                            : 'reviews'}{' '}
                          logged since).
                        </p>
                      ) : selectedPresetOptimizeStatus.isSnoozed ? (
                        <p className="text-[11px] tabular-nums text-text-muted">
                          Optimization reminder snoozed (
                          {selectedPresetOptimizeStatus.totalReviews.toLocaleString()}{' '}
                          reviews logged).
                        </p>
                      ) : (
                        <p className="text-[11px] tabular-nums text-text-muted">
                          Using custom FSRS-6 parameters (
                          {selectedPresetOptimizeStatus.totalReviews.toLocaleString()}{' '}
                          reviews logged).
                        </p>
                      )
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        ref={optimizeCurrentBtnRef}
                        type="button"
                        disabled={
                          loading || saving || isOptimizerBusy || !selectedPreset
                        }
                        onClick={() => void handleOptimizeCurrentPreset()}
                        className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-2 rounded-md border border-border bg-bg px-3 text-xs font-medium text-text transition-colors hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[36px]"
                      >
                        {optimizingCurrent && (
                          <span
                            aria-hidden="true"
                            className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
                          />
                        )}
                        <span>
                          {optimizingCurrent
                            ? 'Optimizing…'
                            : 'Optimize Current Preset'}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={
                          loading ||
                          saving ||
                          isOptimizerBusy ||
                          presets.length === 0
                        }
                        onClick={() => void handleOptimizeAllPresets()}
                        className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-2 rounded-md border border-border bg-bg px-3 text-xs font-medium text-text transition-colors hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[36px]"
                      >
                        {optimizingAllProgress && (
                          <span
                            aria-hidden="true"
                            className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
                          />
                        )}
                        <span className="truncate">
                          {optimizingAllProgress
                            ? `Optimizing ${optimizingAllProgress.currentIndex}/${optimizingAllProgress.total}: ${optimizingAllProgress.presetName}…`
                            : 'Optimize All Presets'}
                        </span>
                      </button>
                    </div>

                    {/* Inline Result Card for Optimize Current Preset */}
                    {currentOptimizeFeedback &&
                      currentOptimizeFeedback.presetId === selectedPresetId && (
                        <>
                          {currentOptimizeFeedback.kind === 'insufficient_data' && (
                            <div
                              role="status"
                              className="rounded-md border border-border bg-bg p-3 text-xs leading-relaxed text-text-muted"
                            >
                              <p className="font-medium text-text">
                                Optimization skipped — not enough review history
                              </p>
                              <p className="mt-1">
                                {currentOptimizeFeedback.message}
                              </p>
                              <p className="mt-1 tabular-nums text-[11px] text-text-muted">
                                Trainable reviews:{' '}
                                {currentOptimizeFeedback.reviewCount.toLocaleString()}{' '}
                                · Training items:{' '}
                                {currentOptimizeFeedback.itemCount.toLocaleString()}
                              </p>
                            </div>
                          )}

                          {currentOptimizeFeedback.kind === 'error' && (
                            <div
                              role="alert"
                              className="rounded-md border border-stamp/40 bg-stamp/5 p-3 text-xs text-stamp"
                            >
                              {currentOptimizeFeedback.message}
                            </div>
                          )}

                          {currentOptimizeFeedback.kind === 'ok' && (
                            <div
                              role="status"
                              className="space-y-2.5 rounded-md border border-border bg-bg p-3 text-xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium text-text">
                                  Optimized FSRS-6 parameters ready
                                </span>
                                <span className="rounded-sm border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-accent">
                                  Click Save to apply
                                </span>
                              </div>

                              <p className="tabular-nums text-[11px] text-text-muted">
                                Analyzed{' '}
                                <span className="font-medium text-text">
                                  {currentOptimizeFeedback.reviewCount.toLocaleString()}
                                </span>{' '}
                                trainable reviews (
                                {currentOptimizeFeedback.itemCount.toLocaleString()}{' '}
                                training items)
                              </p>

                              {currentOptimizeFeedback.health && (
                                <div className="space-y-2.5">
                                  {/* Health Check: Time-Series Cross-Validation */}
                                  <div className="rounded-sm border border-border bg-surface p-2.5">
                                    <div className="flex items-baseline justify-between gap-2">
                                      <span className="text-[11px] font-medium text-text">
                                        Health Check (Time-Series CV)
                                      </span>
                                      <span className="text-[10px] text-text-muted">
                                        Out-of-sample
                                      </span>
                                    </div>
                                    <div className="mt-1.5 grid grid-cols-2 gap-2 tabular-nums text-[11px]">
                                      <div>
                                        <span className="text-text-muted">
                                          CV Log Loss:{' '}
                                        </span>
                                        <span className="font-medium text-text">
                                          {currentOptimizeFeedback.health.timeSeriesCv.logLoss.toFixed(
                                            4,
                                          )}
                                        </span>
                                      </div>
                                      <div>
                                        <span className="text-text-muted">
                                          CV RMSE:{' '}
                                        </span>
                                        <span className="font-medium text-text">
                                          {currentOptimizeFeedback.health.timeSeriesCv.rmse.toFixed(
                                            4,
                                          )}
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  {/* Direct Default vs Optimized Parameter Comparison */}
                                  <div className="overflow-hidden rounded-sm border border-border bg-surface">
                                    <table className="w-full text-left text-[11px]">
                                      <thead>
                                        <tr className="border-b border-border text-text-muted">
                                          <th className="px-2.5 py-1.5 font-medium">
                                            Default vs Optimized
                                          </th>
                                          <th className="px-2.5 py-1.5 text-right font-medium">
                                            Default
                                          </th>
                                          <th className="px-2.5 py-1.5 text-right font-medium">
                                            Optimized
                                          </th>
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-border tabular-nums">
                                        <tr>
                                          <td className="px-2.5 py-1.5 text-text-muted">
                                            Log Loss
                                          </td>
                                          <td className="px-2.5 py-1.5 text-right text-text">
                                            {currentOptimizeFeedback.health.comparison.defaultMetrics.logLoss.toFixed(
                                              4,
                                            )}
                                          </td>
                                          <td className="px-2.5 py-1.5 text-right font-medium text-text">
                                            {currentOptimizeFeedback.health.comparison.optimizedMetrics.logLoss.toFixed(
                                              4,
                                            )}
                                          </td>
                                        </tr>
                                        <tr>
                                          <td className="px-2.5 py-1.5 text-text-muted">
                                            RMSE
                                          </td>
                                          <td className="px-2.5 py-1.5 text-right text-text">
                                            {currentOptimizeFeedback.health.comparison.defaultMetrics.rmse.toFixed(
                                              4,
                                            )}
                                          </td>
                                          <td className="px-2.5 py-1.5 text-right font-medium text-text">
                                            {currentOptimizeFeedback.health.comparison.optimizedMetrics.rmse.toFixed(
                                              4,
                                            )}
                                          </td>
                                        </tr>
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}
                  </div>
                </SectionCard>
                </div>
              </div>

              {/* RIGHT COLUMN */}
              <div className="space-y-4">
                {/* 6. Burying */}
                <SectionCard title="Burying">
                  <ToggleRow
                    id="opt-bury-new"
                    label="Bury new siblings"
                    checked={values.bury_new_siblings}
                    isModified={
                      values.bury_new_siblings !==
                      DEFAULT_PRESET_VALUES.bury_new_siblings
                    }
                    onChange={(next) => updateValue('bury_new_siblings', next)}
                    onReset={() =>
                      updateValue(
                        'bury_new_siblings',
                        DEFAULT_PRESET_VALUES.bury_new_siblings,
                      )
                    }
                  />

                  <ToggleRow
                    id="opt-bury-review"
                    label="Bury review siblings"
                    checked={values.bury_review_siblings}
                    isModified={
                      values.bury_review_siblings !==
                      DEFAULT_PRESET_VALUES.bury_review_siblings
                    }
                    onChange={(next) =>
                      updateValue('bury_review_siblings', next)
                    }
                    onReset={() =>
                      updateValue(
                        'bury_review_siblings',
                        DEFAULT_PRESET_VALUES.bury_review_siblings,
                      )
                    }
                  />

                  <ToggleRow
                    id="opt-bury-interday"
                    label="Bury interday learning siblings"
                    checked={values.bury_interday_learning_siblings}
                    isModified={
                      values.bury_interday_learning_siblings !==
                      DEFAULT_PRESET_VALUES.bury_interday_learning_siblings
                    }
                    onChange={(next) =>
                      updateValue('bury_interday_learning_siblings', next)
                    }
                    onReset={() =>
                      updateValue(
                        'bury_interday_learning_siblings',
                        DEFAULT_PRESET_VALUES.bury_interday_learning_siblings,
                      )
                    }
                  />
                </SectionCard>

                {/* 7. Audio */}
                <SectionCard title="Audio">
                  <ToggleRow
                    id="opt-dont-autoplay"
                    label="Don't play audio automatically"
                    checked={values.dont_play_audio_automatically}
                    isModified={
                      values.dont_play_audio_automatically !==
                      DEFAULT_PRESET_VALUES.dont_play_audio_automatically
                    }
                    onChange={(next) =>
                      updateValue('dont_play_audio_automatically', next)
                    }
                    onReset={() =>
                      updateValue(
                        'dont_play_audio_automatically',
                        DEFAULT_PRESET_VALUES.dont_play_audio_automatically,
                      )
                    }
                  />

                  <ToggleRow
                    id="opt-skip-question-audio"
                    label="Skip question when replaying answer"
                    checked={values.skip_question_on_replay}
                    isModified={
                      values.skip_question_on_replay !==
                      DEFAULT_PRESET_VALUES.skip_question_on_replay
                    }
                    onChange={(next) =>
                      updateValue('skip_question_on_replay', next)
                    }
                    onReset={() =>
                      updateValue(
                        'skip_question_on_replay',
                        DEFAULT_PRESET_VALUES.skip_question_on_replay,
                      )
                    }
                  />
                </SectionCard>

                {/* 8. Timers */}
                <SectionCard title="Timers">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-max-answer-secs"
                        className="text-sm font-medium text-text"
                      >
                        Maximum answer seconds
                      </label>
                      <ResetIconButton
                        visible={
                          values.max_answer_seconds !==
                          DEFAULT_PRESET_VALUES.max_answer_seconds
                        }
                        label="Maximum answer seconds"
                        onReset={() =>
                          updateValue(
                            'max_answer_seconds',
                            DEFAULT_PRESET_VALUES.max_answer_seconds,
                          )
                        }
                      />
                    </div>
                    <input
                      id="opt-max-answer-secs"
                      type="number"
                      min={1}
                      max={3600}
                      step={1}
                      value={values.max_answer_seconds}
                      onChange={(e) => {
                        const num = Number(e.target.value)
                        if (Number.isFinite(num)) {
                          updateValue(
                            'max_answer_seconds',
                            Math.max(1, Math.min(3600, Math.round(num))),
                          )
                        }
                      }}
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm tabular-nums text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    />
                    <p className="rounded-sm border border-border bg-bg px-2.5 py-2 text-[11px] leading-relaxed text-text-muted">
                      Caps recorded answer duration per card so stepping away
                      from a review does not skew your statistics.
                    </p>
                  </div>

                  <div className="space-y-3 border-t border-border pt-3">
                    <ToggleRow
                      id="opt-show-timer"
                      label="Show on-screen timer"
                      checked={values.show_timer}
                      isModified={
                        values.show_timer !== DEFAULT_PRESET_VALUES.show_timer
                      }
                      onChange={(next) => updateValue('show_timer', next)}
                      onReset={() =>
                        updateValue(
                          'show_timer',
                          DEFAULT_PRESET_VALUES.show_timer,
                        )
                      }
                    />

                    <ToggleRow
                      id="opt-stop-timer"
                      label="Stop on-screen timer on answer"
                      checked={values.stop_timer_on_answer}
                      isModified={
                        values.stop_timer_on_answer !==
                        DEFAULT_PRESET_VALUES.stop_timer_on_answer
                      }
                      onChange={(next) =>
                        updateValue('stop_timer_on_answer', next)
                      }
                      onReset={() =>
                        updateValue(
                          'stop_timer_on_answer',
                          DEFAULT_PRESET_VALUES.stop_timer_on_answer,
                        )
                      }
                    />
                  </div>
                </SectionCard>

                {/* 9. Auto Advance */}
                <SectionCard title="Auto Advance">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1">
                        <label
                          htmlFor="opt-aa-question-secs"
                          className="text-sm font-medium text-text"
                        >
                          Seconds to show question for
                        </label>
                        <ResetIconButton
                          visible={
                            values.auto_advance.questionSeconds !==
                            DEFAULT_AUTO_ADVANCE.questionSeconds
                          }
                          label="Seconds to show question for"
                          onReset={() =>
                            updateAutoAdvance(
                              'questionSeconds',
                              DEFAULT_AUTO_ADVANCE.questionSeconds,
                            )
                          }
                        />
                      </div>
                      <input
                        id="opt-aa-question-secs"
                        type="number"
                        min={0}
                        max={3600}
                        step={0.5}
                        value={values.auto_advance.questionSeconds}
                        onChange={(e) => {
                          const num = Number(e.target.value)
                          if (Number.isFinite(num)) {
                            updateAutoAdvance(
                              'questionSeconds',
                              Math.max(0, Math.min(3600, num)),
                            )
                          }
                        }}
                        className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm tabular-nums text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1">
                        <label
                          htmlFor="opt-aa-answer-secs"
                          className="text-sm font-medium text-text"
                        >
                          Seconds to show answer for
                        </label>
                        <ResetIconButton
                          visible={
                            values.auto_advance.answerSeconds !==
                            DEFAULT_AUTO_ADVANCE.answerSeconds
                          }
                          label="Seconds to show answer for"
                          onReset={() =>
                            updateAutoAdvance(
                              'answerSeconds',
                              DEFAULT_AUTO_ADVANCE.answerSeconds,
                            )
                          }
                        />
                      </div>
                      <input
                        id="opt-aa-answer-secs"
                        type="number"
                        min={0}
                        max={3600}
                        step={0.5}
                        value={values.auto_advance.answerSeconds}
                        onChange={(e) => {
                          const num = Number(e.target.value)
                          if (Number.isFinite(num)) {
                            updateAutoAdvance(
                              'answerSeconds',
                              Math.max(0, Math.min(3600, num)),
                            )
                          }
                        }}
                        className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm tabular-nums text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                      />
                    </div>
                  </div>

                  <ToggleRow
                    id="opt-aa-wait-audio"
                    label="Wait for audio"
                    checked={values.auto_advance.waitForAudio}
                    isModified={
                      values.auto_advance.waitForAudio !==
                      DEFAULT_AUTO_ADVANCE.waitForAudio
                    }
                    onChange={(next) => updateAutoAdvance('waitForAudio', next)}
                    onReset={() =>
                      updateAutoAdvance(
                        'waitForAudio',
                        DEFAULT_AUTO_ADVANCE.waitForAudio,
                      )
                    }
                  />

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1">
                        <label
                          htmlFor="opt-aa-question-action"
                          className="text-sm font-medium text-text"
                        >
                          Question action
                        </label>
                        <ResetIconButton
                          visible={
                            values.auto_advance.questionAction !==
                            DEFAULT_AUTO_ADVANCE.questionAction
                          }
                          label="Question action"
                          onReset={() =>
                            updateAutoAdvance(
                              'questionAction',
                              DEFAULT_AUTO_ADVANCE.questionAction,
                            )
                          }
                        />
                      </div>
                      <select
                        id="opt-aa-question-action"
                        value={values.auto_advance.questionAction}
                        onChange={(e) =>
                          updateAutoAdvance(
                            'questionAction',
                            e.target.value as AutoAdvanceQuestionAction,
                          )
                        }
                        className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                      >
                        <option value="show_answer">Show Answer</option>
                        <option value="show_reminder">Show Reminder</option>
                        <option value="bury_card">Bury Card</option>
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1">
                        <label
                          htmlFor="opt-aa-answer-action"
                          className="text-sm font-medium text-text"
                        >
                          Answer action
                        </label>
                        <ResetIconButton
                          visible={
                            values.auto_advance.answerAction !==
                            DEFAULT_AUTO_ADVANCE.answerAction
                          }
                          label="Answer action"
                          onReset={() =>
                            updateAutoAdvance(
                              'answerAction',
                              DEFAULT_AUTO_ADVANCE.answerAction,
                            )
                          }
                        />
                      </div>
                      <select
                        id="opt-aa-answer-action"
                        value={values.auto_advance.answerAction}
                        onChange={(e) =>
                          updateAutoAdvance(
                            'answerAction',
                            e.target.value as AutoAdvanceAnswerAction,
                          )
                        }
                        className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                      >
                        <option value="bury_card">Bury Card</option>
                        <option value="answer_again">Rate Again</option>
                        <option value="answer_hard">Rate Hard</option>
                        <option value="answer_good">Rate Good</option>
                        <option value="answer_easy">Rate Easy</option>
                        <option value="show_reminder">Show Reminder</option>
                      </select>
                    </div>
                  </div>
                </SectionCard>

                {/* 10. Easy Days */}
                <SectionCard
                  title="Easy Days"
                  subtitle="Minimum (0) · Reduced (0.5) · Normal (1)"
                >
                  <div className="space-y-3">
                    {EASY_DAY_KEYS.map(({ key, label }) => {
                      const weight = values.easy_days[key]
                      const stop = easyWeightToStop(weight)
                      const isModified = weight !== DEFAULT_EASY_DAYS[key]

                      const setDayWeight = (nextWeight: EasyDayWeight) => {
                        updateValue('easy_days', {
                          ...values.easy_days,
                          [key as EasyDayKey]: nextWeight,
                        })
                      }

                      return (
                        <div
                          key={key}
                          className="grid grid-cols-[96px_1fr_76px] items-center gap-3"
                        >
                          <div className="flex items-center gap-1">
                            <label
                              htmlFor={`opt-easy-${key}`}
                              className="text-xs font-medium text-text"
                            >
                              {label}
                            </label>
                            <ResetIconButton
                              visible={isModified}
                              label={label}
                              onReset={() => setDayWeight(1)}
                            />
                          </div>

                          <div className="flex flex-col">
                            <input
                              id={`opt-easy-${key}`}
                              type="range"
                              min={0}
                              max={2}
                              step={1}
                              value={stop}
                              onChange={(e) =>
                                setDayWeight(
                                  stopToEasyWeight(Number(e.target.value)),
                                )
                              }
                              className="h-2 w-full cursor-pointer accent-accent"
                            />
                            <div className="mt-1 flex justify-between text-[10px] text-text-muted">
                              <button
                                type="button"
                                onClick={() => setDayWeight(0)}
                                className={
                                  weight === 0 ? 'font-medium text-accent' : ''
                                }
                              >
                                Min
                              </button>
                              <button
                                type="button"
                                onClick={() => setDayWeight(0.5)}
                                className={
                                  weight === 0.5 ? 'font-medium text-accent' : ''
                                }
                              >
                                Reduced
                              </button>
                              <button
                                type="button"
                                onClick={() => setDayWeight(1)}
                                className={
                                  weight === 1 ? 'font-medium text-text' : ''
                                }
                              >
                                Normal
                              </button>
                            </div>
                          </div>

                          <span
                            className={`text-right text-xs tabular-nums ${
                              isModified
                                ? 'font-medium text-accent'
                                : 'text-text-muted'
                            }`}
                          >
                            {easyWeightLabel(weight)}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </SectionCard>

                {/* 11. Advanced */}
                <SectionCard title="Advanced">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1">
                      <label
                        htmlFor="opt-max-interval"
                        className="text-sm font-medium text-text"
                      >
                        Maximum interval (days)
                      </label>
                      <ResetIconButton
                        visible={
                          values.max_interval !==
                          DEFAULT_PRESET_VALUES.max_interval
                        }
                        label="Maximum interval"
                        onReset={() =>
                          updateValue(
                            'max_interval',
                            DEFAULT_PRESET_VALUES.max_interval,
                          )
                        }
                      />
                    </div>
                    <input
                      id="opt-max-interval"
                      type="number"
                      min={1}
                      max={36500}
                      step={1}
                      value={values.max_interval}
                      onChange={(e) => {
                        const num = Number(e.target.value)
                        if (Number.isFinite(num)) {
                          updateValue(
                            'max_interval',
                            Math.max(1, Math.min(36500, Math.round(num))),
                          )
                        }
                      }}
                      className="min-h-[40px] w-full rounded-md border border-border bg-bg px-3 text-sm tabular-nums text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                    />
                  </div>
                </SectionCard>
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Preset Add / Clone / Rename / Delete Modal */}
      {presetModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="preset-action-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !presetModalBusy) {
              setPresetModal(null)
            }
          }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
        >
          <form
            onSubmit={handlePresetActionSubmit}
            className="w-full max-w-md rounded-md border border-border bg-surface p-5 text-text"
          >
            <h2
              id="preset-action-title"
              className="font-serif text-lg font-semibold text-text"
            >
              {presetModal.mode === 'add'
                ? 'Add Preset'
                : presetModal.mode === 'clone'
                  ? 'Clone Preset'
                  : presetModal.mode === 'rename'
                    ? 'Rename Preset'
                    : 'Delete Preset'}
            </h2>

            {presetModal.mode === 'delete' ? (
              <p className="mt-2 text-sm leading-relaxed text-text-muted">
                Delete preset{' '}
                <strong className="font-semibold text-text">
                  {selectedPreset?.name}
                </strong>
                ? Any decks currently using it (
                {selectedPreset
                  ? (presetUsageCount.get(selectedPreset.id) ?? 0)
                  : 0}
                ) will be reassigned to{' '}
                <strong className="font-semibold text-text">Default</strong>.
              </p>
            ) : (
              <div className="mt-3">
                <label
                  htmlFor="preset-name-field"
                  className="mb-1.5 block text-xs font-medium text-text-muted"
                >
                  Preset Name
                </label>
                <input
                  ref={presetNameInputRef}
                  id="preset-name-field"
                  type="text"
                  required
                  value={presetNameInput}
                  onChange={(e) => setPresetNameInput(e.target.value)}
                  placeholder="e.g. Japanese Intensive"
                  className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
                />
              </div>
            )}

            {presetModalError && (
              <div
                role="alert"
                className="mt-3 rounded-md border border-stamp/40 bg-stamp/5 px-3 py-2 text-xs text-stamp"
              >
                {presetModalError}
              </div>
            )}

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={presetModalBusy}
                onClick={() => setPresetModal(null)}
                className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={presetModalBusy}
                className={`min-h-[40px] rounded-md px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 ${
                  presetModal.mode === 'delete' ? 'bg-stamp' : 'bg-accent'
                }`}
              >
                {presetModalBusy
                  ? 'Working…'
                  : presetModal.mode === 'add'
                    ? 'Create Preset'
                    : presetModal.mode === 'clone'
                      ? 'Clone Preset'
                      : presetModal.mode === 'rename'
                        ? 'Rename'
                        : 'Delete Preset'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Optimize All Presets Summary Modal */}
      {optimizeAllSummary && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="optimize-all-summary-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setOptimizeAllSummary(null)
            }
          }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
        >
          <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-md border border-border bg-surface p-5 text-text">
            <h2
              id="optimize-all-summary-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Optimize All Presets Summary
            </h2>
            <p className="mt-1 text-xs text-text-muted">
              Results across {optimizeAllSummary.length}{' '}
              {optimizeAllSummary.length === 1 ? 'preset' : 'presets'}.
            </p>

            <div className="mt-4 min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
              {optimizeAllSummary.map((row) => {
                const badgeLabel =
                  row.outcome === 'updated'
                    ? 'Updated'
                    : row.outcome === 'failed'
                      ? 'Failed'
                      : 'Skipped'
                const badgeClass =
                  row.outcome === 'updated'
                    ? 'border-accent/40 bg-accent/10 text-accent'
                    : row.outcome === 'failed'
                      ? 'border-stamp/40 bg-stamp/10 text-stamp'
                      : 'border-border bg-surface-subtle text-text-muted'

                return (
                  <div
                    key={row.presetId}
                    className="rounded-md border border-border bg-bg p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-text">
                        {row.presetName}
                      </span>
                      <span
                        className={`shrink-0 rounded-sm border px-1.5 py-0.5 text-[11px] font-medium ${badgeClass}`}
                      >
                        {badgeLabel}
                      </span>
                    </div>

                    {typeof row.reviewCount === 'number' && (
                      <p className="mt-1 tabular-nums text-[11px] text-text-muted">
                        Reviews: {row.reviewCount.toLocaleString()}
                        {typeof row.itemCount === 'number'
                          ? ` · Items: ${row.itemCount.toLocaleString()}`
                          : ''}
                      </p>
                    )}

                    {row.health && (
                      <div className="mt-1.5 space-y-0.5 tabular-nums text-[11px] text-text-muted">
                        <p>
                          Health Check (Time-Series CV): Log Loss{' '}
                          <span className="text-text">
                            {row.health.timeSeriesCv.logLoss.toFixed(4)}
                          </span>{' '}
                          · RMSE{' '}
                          <span className="text-text">
                            {row.health.timeSeriesCv.rmse.toFixed(4)}
                          </span>
                        </p>
                        <p>
                          Default → Optimized: Log Loss{' '}
                          <span className="text-text">
                            {row.health.comparison.defaultMetrics.logLoss.toFixed(
                              4,
                            )}{' '}
                            →{' '}
                            {row.health.comparison.optimizedMetrics.logLoss.toFixed(
                              4,
                            )}
                          </span>{' '}
                          · RMSE{' '}
                          <span className="text-text">
                            {row.health.comparison.defaultMetrics.rmse.toFixed(
                              4,
                            )}{' '}
                            →{' '}
                            {row.health.comparison.optimizedMetrics.rmse.toFixed(
                              4,
                            )}
                          </span>
                        </p>
                      </div>
                    )}

                    {row.message && (
                      <p
                        className={`mt-1 text-[11px] leading-relaxed ${
                          row.outcome === 'failed'
                            ? 'text-stamp'
                            : 'text-text-muted'
                        }`}
                      >
                        {row.message}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setOptimizeAllSummary(null)}
                className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Unsaved Changes Confirmation Modal */}
      {showUnsavedConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unsaved-options-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowUnsavedConfirm(false)
            }
          }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-sm rounded-md border border-border bg-surface p-5 text-text">
            <h2
              id="unsaved-options-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Discard unsaved changes?
            </h2>
            <p className="mt-2 text-sm text-text-muted">
              You have unsaved changes to{' '}
              <strong className="font-medium text-text">{deck.name}</strong>{' '}
              options. Leave without saving?
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowUnsavedConfirm(false)}
                className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text"
              >
                Keep Editing
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowUnsavedConfirm(false)
                  onClose()
                }}
                className="min-h-[40px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90"
              >
                Discard
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
