import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react'
import { renderAnkiCardSides } from '../lib/ankiTemplates'
import { useUndo } from '../contexts/UndoContext'
import { buildCardSrcDoc } from '../lib/cardRenderer'
import {
  countCardsForCardType,
  createNoteType,
  deleteCardTypeAndReindex,
  fetchSampleNoteForNoteType,
  generateMissingCardsForNoteType,
  moveCardTypeCardsToDeck,
  reinsertNoteTypeRow,
  reorderCardTypes,
  undoCloneNoteTypeSafely,
  updateNoteType,
} from '../lib/db'
import {
  formatHierarchicalDeckOptionLabel,
  getHierarchicalDeckOptions,
} from '../lib/deckTree'
import {
  buildNoteTypeFromPreset,
  cloneNoteTypePayload,
  DEFAULT_NOTE_TYPE_PRESETS,
  generateTemplateId,
  suggestUniqueNoteTypeName,
  type DefaultNoteTypePreset,
} from '../lib/defaultNoteTypes'
import {
  deleteNoteType,
  getNoteTypeDeleteImpact,
  type NoteTypeDeleteImpact,
} from '../lib/deleteService'
import { formatFriendlyError } from '../lib/errors'
import { loadDriveFontBuffers, type DriveFontBuffer } from '../lib/fontCss'
import {
  ACCEPTED_FONT_EXTENSIONS,
  deleteUserFont,
  updateUserFontFamily,
  uploadUserFont,
} from '../lib/fonts'
import type {
  CardTemplate,
  DeckWithCounts,
  Note,
  NoteType,
  NoteTypeKind,
  UserFont,
} from '../types/kioku'
import { CodeEditor } from './CodeEditor'

type EditorTab = 'fields' | 'templates' | 'css'

interface NoteTypesPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  userFonts: UserFont[]
  isDark: boolean
  loading: boolean
  onRefreshNoteTypes: () => Promise<void>
  onRefreshDecks: () => Promise<void>
  onRefreshFonts: () => Promise<void>
  onNotify: (
    text: string,
    tone?: 'success' | 'info',
    options?: { canUndo?: boolean },
  ) => void
}

interface DraftNoteType {
  id: string
  name: string
  kind: NoteTypeKind
  fields: string[]
  templates: CardTemplate[]
  css: string
}

const EDITOR_TABS: ReadonlyArray<{ id: EditorTab; label: string }> = [
  { id: 'fields', label: 'Fields' },
  { id: 'templates', label: 'Card Templates' },
  { id: 'css', label: 'Styling (CSS)' },
]

function noteTypeToDraft(noteType: NoteType): DraftNoteType {
  return {
    id: noteType.id,
    name: noteType.name,
    kind: noteType.kind,
    fields: noteType.fields.length > 0 ? [...noteType.fields] : ['Front'],
    templates: noteType.templates
      .slice()
      .sort((a, b) => a.ord - b.ord)
      .map((tpl, idx) => ({ ...tpl, ord: idx })),
    css: noteType.css,
  }
}

function buildSamplePreviewFields(
  fields: readonly string[],
  kind: NoteTypeKind,
): Record<string, string> {
  const sample: Record<string, string> = {}
  for (let i = 0; i < fields.length; i += 1) {
    const fieldName = fields[i]
    if (!fieldName) continue
    if (kind === 'cloze' && i === 0) {
      sample[fieldName] =
        'Tokyo is the capital of {{c1::Japan::country}} and {{c2::Kyoto}} was the former capital.'
    } else if (fieldName.toLowerCase() === 'add reverse') {
      sample[fieldName] = 'y'
    } else if (i === 0) {
      sample[fieldName] = `Sample ${fieldName} (猫)`
    } else if (i === 1) {
      sample[fieldName] = `Sample ${fieldName} (cat)`
    } else {
      sample[fieldName] = `Sample ${fieldName}`
    }
  }
  return sample
}

type AddModalChoice =
  | { mode: 'preset'; preset: DefaultNoteTypePreset }
  | { mode: 'clone'; source: NoteType }

export function NoteTypesPage({
  userId,
  decks,
  noteTypes,
  userFonts,
  isDark,
  loading,
  onRefreshNoteTypes,
  onRefreshDecks,
  onRefreshFonts,
  onNotify,
}: NoteTypesPageProps) {
  const { pushUndo, clearUndo } = useUndo()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draftOverride, setDraftOverride] = useState<DraftNoteType | null>(null)
  const [editorTab, setEditorTab] = useState<EditorTab>('templates')
  const [activeTemplateIndex, setActiveTemplateIndex] = useState(0)

  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [loadingDeleteImpact, setLoadingDeleteImpact] = useState(false)
  const [deleteImpact, setDeleteImpact] = useState<NoteTypeDeleteImpact | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Card Type actions state (delete / reorder / move existing)
  const [reordering, setReordering] = useState(false)
  const [checkingCardTypeDelete, setCheckingCardTypeDelete] = useState(false)
  const [pendingDeleteCardType, setPendingDeleteCardType] = useState<{
    ord: number
    name: string
    cardCount: number
  } | null>(null)
  const [deletingCardType, setDeletingCardType] = useState(false)
  const [movingOverrideCards, setMovingOverrideCards] = useState(false)

  // Add / Clone Note Type modal state
  const [showAddModal, setShowAddModal] = useState(false)
  const [addChoice, setAddChoice] = useState<AddModalChoice>(() => ({
    mode: 'preset',
    preset: DEFAULT_NOTE_TYPE_PRESETS[0],
  }))
  const [newTypeName, setNewTypeName] = useState('')
  const [creatingType, setCreatingType] = useState(false)
  const [addModalError, setAddModalError] = useState<string | null>(null)

  // Live Preview state
  const [previewSide, setPreviewSide] = useState<'front' | 'back'>('front')
  const [previewSource, setPreviewSource] = useState<'sample' | 'note'>('sample')
  const [sampleNoteState, setSampleNoteState] = useState<{
    noteTypeId: string
    note: Note | null
  } | null>(null)
  const [previewTypedAnswer, setPreviewTypedAnswer] = useState('')
  const [driveFontBuffers, setDriveFontBuffers] = useState<DriveFontBuffer[]>([])
  const previewIframeRef = useRef<HTMLIFrameElement>(null)

  // Custom Fonts panel state
  const fontInputRef = useRef<HTMLInputElement>(null)
  const [uploadingFont, setUploadingFont] = useState(false)
  const [fontError, setFontError] = useState<string | null>(null)
  const [familyDrafts, setFamilyDrafts] = useState<Record<string, string>>({})
  const [savingFontId, setSavingFontId] = useState<string | null>(null)
  const [confirmDeleteFontId, setConfirmDeleteFontId] = useState<string | null>(null)
  const [deletingFontId, setDeletingFontId] = useState<string | null>(null)

  const activeNoteType =
    noteTypes.find((nt) => nt.id === selectedId) ?? noteTypes[0] ?? null

  const currentDraft: DraftNoteType | null = activeNoteType
    ? draftOverride?.id === activeNoteType.id
      ? draftOverride
      : noteTypeToDraft(activeNoteType)
    : null

  const isDirty =
    draftOverride !== null &&
    activeNoteType !== null &&
    draftOverride.id === activeNoteType.id

  const safeTemplateIndex = currentDraft
    ? Math.min(activeTemplateIndex, Math.max(0, currentDraft.templates.length - 1))
    : 0
  const activeTemplate: CardTemplate | null =
    currentDraft?.templates[safeTemplateIndex] ?? null

  const deckOptions = useMemo(() => getHierarchicalDeckOptions(decks), [decks])
  const validDeckIdSet = useMemo(() => new Set(decks.map((d) => d.id)), [decks])
  const deckNameById = useMemo(
    () => new Map(decks.map((d) => [d.id, d.name])),
    [decks],
  )

  // Load Drive font buffers for live preview iframe
  useEffect(() => {
    let cancelled = false
    loadDriveFontBuffers(userFonts)
      .then((buffers) => {
        if (!cancelled) setDriveFontBuffers(buffers)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [userFonts])

  const activeNoteTypeId = activeNoteType?.id ?? null
  const sampleNote =
    activeNoteTypeId && sampleNoteState?.noteTypeId === activeNoteTypeId
      ? sampleNoteState.note
      : null
  const loadingSampleNote =
    activeNoteTypeId !== null && sampleNoteState?.noteTypeId !== activeNoteTypeId

  // Fetch one existing note for the selected Note Type for live preview
  useEffect(() => {
    if (!activeNoteTypeId) {
      return
    }
    let cancelled = false
    fetchSampleNoteForNoteType(userId, activeNoteTypeId)
      .then((note) => {
        if (!cancelled) {
          setSampleNoteState({ noteTypeId: activeNoteTypeId, note })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSampleNoteState({ noteTypeId: activeNoteTypeId, note: null })
        }
      })
    return () => {
      cancelled = true
    }
  }, [userId, activeNoteTypeId])

  const injectFontsIntoPreview = useCallback(() => {
    const win = previewIframeRef.current?.contentWindow
    if (!win || driveFontBuffers.length === 0) return
    const fontsPayload = driveFontBuffers.map((font) => ({
      familyName: font.familyName,
      bytes: new Uint8Array(font.buffer),
    }))
    win.postMessage(
      {
        type: 'kioku-inject-assets',
        fonts: fontsPayload,
        images: {},
      },
      '*',
    )
  }, [driveFontBuffers])

  // Listen to preview iframe messages (ready + typeans input)
  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      if (
        !previewIframeRef.current?.contentWindow ||
        event.source !== previewIframeRef.current.contentWindow
      ) {
        return
      }
      const data = event.data as { type?: unknown; value?: unknown } | null
      if (!data) return
      if (data.type === 'kioku-frame-ready') {
        injectFontsIntoPreview()
      } else if (
        data.type === 'kioku-typeans-change' &&
        typeof data.value === 'string'
      ) {
        setPreviewTypedAnswer(data.value)
      } else if (
        data.type === 'kioku-typeans-submit' &&
        typeof data.value === 'string'
      ) {
        setPreviewTypedAnswer(data.value)
        setPreviewSide('back')
      }
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [injectFontsIntoPreview])

  const previewFields = useMemo(() => {
    if (!currentDraft) return {}
    if (previewSource === 'note' && sampleNote) {
      return sampleNote.fields
    }
    return buildSamplePreviewFields(currentDraft.fields, currentDraft.kind)
  }, [currentDraft, previewSource, sampleNote])

  const previewDeckFullName = useMemo(() => {
    if (
      activeTemplate?.deck_override_id &&
      validDeckIdSet.has(activeTemplate.deck_override_id)
    ) {
      return deckNameById.get(activeTemplate.deck_override_id) ?? 'Default'
    }
    return decks[0]?.name ?? 'Default'
  }, [activeTemplate, validDeckIdSet, deckNameById, decks])

  const previewRendered = useMemo(() => {
    if (!currentDraft || !activeTemplate) return null
    const draftAsNoteType = {
      name: currentDraft.name || 'Preview',
      kind: currentDraft.kind,
      fields: currentDraft.fields,
      templates: currentDraft.templates,
    }
    return renderAnkiCardSides(
      {
        noteType: draftAsNoteType,
        fields: previewFields,
        ord: currentDraft.kind === 'cloze' ? 0 : activeTemplate.ord,
        tags: previewSource === 'note' && sampleNote ? sampleNote.tags : ['sample'],
        deckFullName: previewDeckFullName,
        cardTypeName:
          currentDraft.kind === 'cloze' ? 'Cloze 1' : activeTemplate.name,
        typedAnswer: previewTypedAnswer,
      },
      { qfmt: activeTemplate.qfmt, afmt: activeTemplate.afmt },
    )
  }, [
    currentDraft,
    activeTemplate,
    previewFields,
    previewSource,
    sampleNote,
    previewDeckFullName,
    previewTypedAnswer,
  ])

  const previewSrcDoc = useMemo(() => {
    if (!currentDraft || !activeTemplate || !previewRendered) return ''
    return buildCardSrcDoc({
      noteType: {
        name: currentDraft.name,
        kind: currentDraft.kind,
        fields: currentDraft.fields,
        templates: currentDraft.templates,
        front_template: activeTemplate.qfmt,
        back_template: activeTemplate.afmt,
        css: currentDraft.css,
      },
      fields: previewFields,
      side: previewSide,
      isDark,
      frameId: `preview:${currentDraft.id}:${activeTemplate.id}:${previewSide}`,
      userFonts,
      renderedHtml:
        previewSide === 'front'
          ? previewRendered.frontHtml
          : previewRendered.backHtml,
    })
  }, [
    currentDraft,
    activeTemplate,
    previewRendered,
    previewFields,
    previewSide,
    isDark,
    userFonts,
  ])

  function selectExisting(noteTypeId: string) {
    setSelectedId(noteTypeId)
    setDraftOverride(null)
    setActiveTemplateIndex(0)
    setConfirmDelete(false)
    setDeleteImpact(null)
    setPendingDeleteCardType(null)
    setError(null)
    setPreviewSide('front')
    setPreviewTypedAnswer('')
  }

  function openAddModal() {
    const existingNames = noteTypes.map((nt) => nt.name)
    const defaultPreset = DEFAULT_NOTE_TYPE_PRESETS[0]
    setAddChoice({ mode: 'preset', preset: defaultPreset })
    setNewTypeName(suggestUniqueNoteTypeName(defaultPreset.name, existingNames))
    setAddModalError(null)
    setShowAddModal(true)
  }

  function handleSelectAddChoice(choice: AddModalChoice) {
    setAddChoice(choice)
    const existingNames = noteTypes.map((nt) => nt.name)
    const baseName =
      choice.mode === 'preset' ? choice.preset.name : choice.source.name
    setNewTypeName(suggestUniqueNoteTypeName(baseName, existingNames))
    setAddModalError(null)
  }

  async function handleConfirmAddNoteType(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAddModalError(null)

    const trimmed = newTypeName.trim()
    if (!trimmed) {
      setAddModalError('Enter a name for the new Note Type.')
      return
    }

    if (
      noteTypes.some((nt) => nt.name.trim().toLowerCase() === trimmed.toLowerCase())
    ) {
      setAddModalError(`A Note Type named "${trimmed}" already exists.`)
      return
    }

    setCreatingType(true)
    try {
      const payload =
        addChoice.mode === 'preset'
          ? buildNoteTypeFromPreset(addChoice.preset, trimmed)
          : cloneNoteTypePayload(addChoice.source, trimmed)

      const created = await createNoteType(userId, {
        name: payload.name,
        kind: payload.kind,
        fields: payload.fields,
        templates: payload.templates,
        css: payload.css,
      })

      if (addChoice.mode === 'clone') {
        pushUndo({
          label: 'Clone Note Type',
          undo: async () => {
            await undoCloneNoteTypeSafely(userId, created.id)
          },
          redo: async () => {
            await reinsertNoteTypeRow(userId, created)
          },
        })
      }

      await onRefreshNoteTypes()
      setShowAddModal(false)
      setSelectedId(created.id)
      setDraftOverride(null)
      setActiveTemplateIndex(0)
      onNotify(
        addChoice.mode === 'clone'
          ? `Cloned "${addChoice.source.name}" as "${created.name}"`
          : `Created "${created.name}"`,
        'success',
        addChoice.mode === 'clone' ? { canUndo: true } : undefined,
      )
    } catch (err: unknown) {
      setAddModalError(formatFriendlyError(err, 'Unable to create Note Type.'))
    } finally {
      setCreatingType(false)
    }
  }

  function updateDraft(updater: (draft: DraftNoteType) => DraftNoteType) {
    if (!currentDraft) return
    setDraftOverride(updater(currentDraft))
    setError(null)
  }

  function updateActiveTemplate(
    updater: (tpl: CardTemplate) => CardTemplate,
  ) {
    updateDraft((draft) => {
      const nextTemplates = draft.templates.map((tpl, idx) =>
        idx === safeTemplateIndex ? updater(tpl) : tpl,
      )
      return { ...draft, templates: nextTemplates }
    })
  }

  function handleAddCardType() {
    if (!currentDraft || currentDraft.kind === 'cloze') return
    const nextIdx = currentDraft.templates.length
    const firstField = currentDraft.fields[0] ?? 'Front'
    const secondField = currentDraft.fields[1] ?? firstField
    const newTpl: CardTemplate = {
      id: generateTemplateId(),
      name: `Card ${nextIdx + 1}`,
      ord: nextIdx,
      qfmt: `{{${secondField}}}`,
      afmt: `{{FrontSide}}\n<hr id="answer">\n{{${firstField}}}`,
      deck_override_id: null,
    }
    updateDraft((draft) => ({
      ...draft,
      templates: [...draft.templates, newTpl],
    }))
    setActiveTemplateIndex(nextIdx)
    setPendingDeleteCardType(null)
  }

  async function handleReorderCardType(direction: -1 | 1) {
    if (
      !activeNoteType ||
      !currentDraft ||
      currentDraft.kind === 'cloze' ||
      isDirty ||
      reordering
    ) {
      return
    }
    const fromIdx = safeTemplateIndex
    const toIdx = fromIdx + direction
    if (toIdx < 0 || toIdx >= currentDraft.templates.length) return

    const oldToNew: Record<number, number> = {}
    for (let i = 0; i < currentDraft.templates.length; i += 1) {
      if (i === fromIdx) oldToNew[i] = toIdx
      else if (i === toIdx) oldToNew[i] = fromIdx
      else oldToNew[i] = i
    }

    setError(null)
    setReordering(true)
    try {
      await reorderCardTypes(activeNoteType.id, oldToNew)
      clearUndo()
      await onRefreshNoteTypes()
      setActiveTemplateIndex(toIdx)
      onNotify('Reordered card types and updated cards', 'info')
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to reorder card types.'))
    } finally {
      setReordering(false)
    }
  }

  async function handleRequestDeleteCardType() {
    if (
      !activeNoteType ||
      !currentDraft ||
      !activeTemplate ||
      currentDraft.kind === 'cloze' ||
      currentDraft.templates.length <= 1 ||
      isDirty
    ) {
      return
    }
    setError(null)
    setCheckingCardTypeDelete(true)
    try {
      const cardCount = await countCardsForCardType(
        userId,
        activeNoteType.id,
        activeTemplate.ord,
      )
      setPendingDeleteCardType({
        ord: activeTemplate.ord,
        name: activeTemplate.name,
        cardCount,
      })
    } catch (err: unknown) {
      setError(
        formatFriendlyError(err, 'Unable to check cards for this Card Type.'),
      )
    } finally {
      setCheckingCardTypeDelete(false)
    }
  }

  async function handleConfirmDeleteCardType() {
    if (!activeNoteType || !pendingDeleteCardType || deletingCardType) return
    setError(null)
    setDeletingCardType(true)
    try {
      const res = await deleteCardTypeAndReindex(
        activeNoteType.id,
        pendingDeleteCardType.ord,
      )
      clearUndo()
      await Promise.all([onRefreshNoteTypes(), onRefreshDecks()])
      setPendingDeleteCardType(null)
      setActiveTemplateIndex((prev) => Math.max(0, prev - 1))
      onNotify(
        `Deleted "${pendingDeleteCardType.name}" (${res.deleted_cards} ${res.deleted_cards === 1 ? 'card' : 'cards'} removed)`,
        'info',
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete Card Type.'))
    } finally {
      setDeletingCardType(false)
    }
  }

  async function handleMoveExistingToOverrideDeck() {
    if (
      !activeNoteType ||
      !activeTemplate ||
      !activeTemplate.deck_override_id ||
      !validDeckIdSet.has(activeTemplate.deck_override_id) ||
      movingOverrideCards
    ) {
      return
    }
    const targetDeckId = activeTemplate.deck_override_id
    const targetDeckName = deckNameById.get(targetDeckId) ?? 'override deck'

    setError(null)
    setMovingOverrideCards(true)
    try {
      const movedCount = await moveCardTypeCardsToDeck(
        userId,
        activeNoteType.id,
        activeTemplate.ord,
        targetDeckId,
      )
      if (movedCount > 0) {
        clearUndo()
      }
      await onRefreshDecks()
      if (movedCount === 0) {
        onNotify(`No existing "${activeTemplate.name}" cards to move`, 'info')
      } else {
        onNotify(
          `Moved ${movedCount} existing "${activeTemplate.name}" ${movedCount === 1 ? 'card' : 'cards'} to "${targetDeckName}"`,
        )
      }
    } catch (err: unknown) {
      setError(
        formatFriendlyError(err, 'Unable to move existing cards to override deck.'),
      )
    } finally {
      setMovingOverrideCards(false)
    }
  }

  function updateFieldName(index: number, value: string) {
    updateDraft((draft) => {
      const nextFields = [...draft.fields]
      nextFields[index] = value
      return { ...draft, fields: nextFields }
    })
  }

  function addField() {
    updateDraft((draft) => ({
      ...draft,
      fields: [...draft.fields, `Field ${draft.fields.length + 1}`],
    }))
  }

  function removeField(index: number) {
    updateDraft((draft) => {
      if (draft.fields.length <= 1) return draft
      return {
        ...draft,
        fields: draft.fields.filter((_, idx) => idx !== index),
      }
    })
  }

  function moveField(index: number, direction: -1 | 1) {
    updateDraft((draft) => {
      const targetIndex = index + direction
      if (targetIndex < 0 || targetIndex >= draft.fields.length) return draft
      const nextFields = [...draft.fields]
      const current = nextFields[index]
      nextFields[index] = nextFields[targetIndex]
      nextFields[targetIndex] = current
      return { ...draft, fields: nextFields }
    })
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!currentDraft || !activeNoteType) return

    setError(null)

    const trimmedName = currentDraft.name.trim()
    if (!trimmedName) {
      setError('Note Type name is required.')
      setEditorTab('fields')
      return
    }

    const cleanedFields = currentDraft.fields.map((field) => field.trim())
    if (cleanedFields.length === 0 || cleanedFields.some((field) => field.length === 0)) {
      setError('Every field must have a non-empty name.')
      setEditorTab('fields')
      return
    }

    const seen = new Set<string>()
    for (const field of cleanedFields) {
      const normalized = field.toLowerCase()
      if (seen.has(normalized)) {
        setError(`Duplicate field name: "${field}". Field names must be unique.`)
        setEditorTab('fields')
        return
      }
      seen.add(normalized)
    }

    const cleanedTemplates: CardTemplate[] = currentDraft.templates.map(
      (tpl, idx) => ({
        ...tpl,
        name:
          tpl.name.trim() ||
          (currentDraft.kind === 'cloze' ? 'Cloze' : `Card ${idx + 1}`),
        ord: idx,
        deck_override_id:
          tpl.deck_override_id && validDeckIdSet.has(tpl.deck_override_id)
            ? tpl.deck_override_id
            : null,
      }),
    )

    if (cleanedTemplates.length === 0) {
      setError('A Note Type must have at least one Card Type.')
      return
    }

    const previousNoteTypeSnapshot = {
      id: activeNoteType.id,
      name: activeNoteType.name,
      kind: activeNoteType.kind,
      fields: [...activeNoteType.fields],
      templates: activeNoteType.templates.map((t) => ({ ...t })),
      css: activeNoteType.css,
    }

    const templateCountChanged =
      cleanedTemplates.length !== activeNoteType.templates.length
    const hadNewTemplatesOrQfmtChange =
      cleanedTemplates.length > activeNoteType.templates.length ||
      cleanedTemplates.some((tpl, idx) => {
        const prev = activeNoteType.templates[idx]
        return !prev || prev.qfmt !== tpl.qfmt
      })
    const fieldsChanged =
      cleanedFields.length !== activeNoteType.fields.length ||
      cleanedFields.some((f, idx) => f !== activeNoteType.fields[idx])

    setSaving(true)
    try {
      const saved = await updateNoteType(userId, currentDraft.id, {
        name: trimmedName,
        kind: currentDraft.kind,
        fields: cleanedFields,
        templates: cleanedTemplates,
        css: currentDraft.css,
      })

      let generatedCount = 0
      if (hadNewTemplatesOrQfmtChange && decks.length > 0) {
        const gen = await generateMissingCardsForNoteType(userId, saved, decks)
        generatedCount = gen.createdCount
      }

      const isStructuralEdit =
        templateCountChanged || fieldsChanged || generatedCount > 0

      if (isStructuralEdit) {
        clearUndo()
      } else {
        const afterNoteTypeSnapshot = {
          id: saved.id,
          name: saved.name,
          kind: saved.kind,
          fields: [...saved.fields],
          templates: saved.templates.map((t) => ({ ...t })),
          css: saved.css,
        }
        pushUndo({
          label: 'Edit Template',
          undo: async () => {
            await updateNoteType(userId, previousNoteTypeSnapshot.id, {
              name: previousNoteTypeSnapshot.name,
              kind: previousNoteTypeSnapshot.kind,
              fields: previousNoteTypeSnapshot.fields,
              templates: previousNoteTypeSnapshot.templates,
              css: previousNoteTypeSnapshot.css,
            })
          },
          redo: async () => {
            await updateNoteType(userId, afterNoteTypeSnapshot.id, {
              name: afterNoteTypeSnapshot.name,
              kind: afterNoteTypeSnapshot.kind,
              fields: afterNoteTypeSnapshot.fields,
              templates: afterNoteTypeSnapshot.templates,
              css: afterNoteTypeSnapshot.css,
            })
          },
        })
      }

      await Promise.all([
        onRefreshNoteTypes(),
        generatedCount > 0 ? onRefreshDecks() : Promise.resolve(),
      ])
      setDraftOverride(null)

      if (generatedCount > 0) {
        onNotify(
          `Saved "${trimmedName}" · Generated ${generatedCount} new ${generatedCount === 1 ? 'card' : 'cards'}`,
        )
      } else {
        onNotify(
          `Saved "${trimmedName}"`,
          'success',
          isStructuralEdit ? undefined : { canUndo: true },
        )
      }
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to save Note Type.'))
    } finally {
      setSaving(false)
    }
  }

  async function handleRequestDelete() {
    if (!currentDraft?.id) return
    setError(null)
    setLoadingDeleteImpact(true)
    try {
      const impact = await getNoteTypeDeleteImpact(userId, currentDraft.id)
      setDeleteImpact(impact)
      setConfirmDelete(true)
    } catch (err: unknown) {
      setError(
        formatFriendlyError(
          err,
          'Unable to check notes using this Note Type.',
        ),
      )
    } finally {
      setLoadingDeleteImpact(false)
    }
  }

  async function handleDelete() {
    if (!currentDraft?.id) return
    setError(null)
    setDeleting(true)
    try {
      const deletedName = currentDraft.name
      await deleteNoteType(userId, currentDraft.id)
      clearUndo()
      await Promise.all([onRefreshNoteTypes(), onRefreshDecks()])
      setSelectedId(null)
      setDraftOverride(null)
      setConfirmDelete(false)
      setDeleteImpact(null)
      onNotify(`Deleted "${deletedName}"`, 'info')
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to delete Note Type.'))
      setConfirmDelete(false)
      setDeleteImpact(null)
    } finally {
      setDeleting(false)
    }
  }

  async function handleFontFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setFontError(null)
    setUploadingFont(true)
    try {
      const uploaded = await uploadUserFont(userId, file)
      await onRefreshFonts()
      onNotify(`Uploaded font "${uploaded.family_name}"`)
    } catch (err: unknown) {
      setFontError(formatFriendlyError(err, 'Unable to upload font file.'))
    } finally {
      setUploadingFont(false)
    }
  }

  async function handleSaveFontFamily(font: UserFont) {
    const nextFamily = (familyDrafts[font.id] ?? font.family_name).trim()
    if (!nextFamily) {
      setFontError('Font family name cannot be empty.')
      return
    }

    setFontError(null)
    setSavingFontId(font.id)
    try {
      await updateUserFontFamily(userId, font.id, nextFamily)
      setFamilyDrafts((prev) => {
        const next = { ...prev }
        delete next[font.id]
        return next
      })
      await onRefreshFonts()
      onNotify(`Renamed font to "${nextFamily}"`)
    } catch (err: unknown) {
      setFontError(formatFriendlyError(err, 'Unable to rename font family.'))
    } finally {
      setSavingFontId(null)
    }
  }

  async function handleCopyFontFamily(fontFamily: string) {
    const snippet = `font-family: '${fontFamily}';`
    try {
      await navigator.clipboard.writeText(snippet)
      onNotify(`Copied ${snippet}`, 'info')
    } catch {
      onNotify(snippet, 'info')
    }
  }

  async function handleDeleteFont(font: UserFont) {
    setFontError(null)
    setDeletingFontId(font.id)
    try {
      await deleteUserFont(userId, font)
      setConfirmDeleteFontId(null)
      await onRefreshFonts()
      onNotify(`Deleted font "${font.family_name}"`, 'info')
    } catch (err: unknown) {
      setFontError(formatFriendlyError(err, 'Unable to delete font.'))
    } finally {
      setDeletingFontId(null)
    }
  }

  const validFieldNames = currentDraft
    ? currentDraft.fields.map((f) => f.trim()).filter(Boolean)
    : []

  const effectiveOverrideDeckId =
    activeTemplate?.deck_override_id &&
    validDeckIdSet.has(activeTemplate.deck_override_id)
      ? activeTemplate.deck_override_id
      : ''

  return (
    <section className="space-y-5">
      <div className="flex items-end justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
            Note Types
          </h1>
          <span className="text-xs tracking-wider text-text-muted">ノートタイプ</span>
        </div>

        <button
          type="button"
          onClick={openAddModal}
          className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
        >
          + Add Note Type
        </button>
      </div>

      {loading ? (
        <div className="rounded-md border border-border bg-surface p-10 text-center text-sm text-text-muted">
          Loading note types…
        </div>
      ) : !currentDraft ? (
        <div className="rounded-md border border-border bg-surface px-6 py-10 text-center">
          <p className="font-serif text-base font-medium text-text">
            No note types yet
          </p>
          <p className="mt-1.5 text-sm text-text-muted">
            Create a Note Type to define custom fields, card templates, and styling.
          </p>
          <button
            type="button"
            onClick={openAddModal}
            className="mt-5 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
          >
            + Add Note Type
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Note Type selector strip */}
          <div
            role="list"
            aria-label="Select a Note Type"
            className="flex flex-wrap items-center gap-2"
          >
            {noteTypes.map((nt) => {
              const isSelected = activeNoteType?.id === nt.id
              return (
                <button
                  key={nt.id}
                  type="button"
                  onClick={() => selectExisting(nt.id)}
                  className={`min-h-[40px] rounded-md border px-3.5 text-sm font-medium transition-colors sm:min-h-[36px] ${
                    isSelected
                      ? 'border-accent bg-surface text-text'
                      : 'border-border bg-surface-subtle/60 text-text-muted hover:bg-surface hover:text-text'
                  }`}
                >
                  <span>{nt.name}</span>
                  <span className="ml-2 text-xs text-text-muted">
                    {nt.kind === 'cloze'
                      ? 'Cloze'
                      : `${nt.templates.length} ${nt.templates.length === 1 ? 'card' : 'cards'}`}
                  </span>
                </button>
              )
            })}
          </div>

          {/* 3-tab configuration card */}
          <form
            onSubmit={handleSave}
            className="overflow-hidden rounded-md border border-border bg-surface"
          >
            {/* Tab Bar: Fields | Card Templates | Styling (CSS) */}
            <div
              role="tablist"
              aria-label="Note Type settings"
              className="grid grid-cols-3 border-b border-border bg-surface-subtle/40"
            >
              {EDITOR_TABS.map((tab) => {
                const isActive = editorTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setEditorTab(tab.id)}
                    className={`min-h-[44px] border-b-2 px-2 text-xs font-medium transition-colors sm:text-sm ${
                      isActive
                        ? 'border-accent bg-surface text-text'
                        : 'border-transparent text-text-muted hover:text-text'
                    }`}
                  >
                    {tab.label}
                  </button>
                )
              })}
            </div>

            <div className="p-4 sm:p-5">
              {/* TAB 1: FIELDS */}
              {editorTab === 'fields' && (
                <div className="space-y-5">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="min-w-0 flex-1">
                      <label
                        htmlFor="nt-name"
                        className="mb-1.5 block text-xs font-medium text-text-muted"
                      >
                        Note Type Name
                      </label>
                      <input
                        id="nt-name"
                        type="text"
                        required
                        value={currentDraft.name}
                        onChange={(e) =>
                          updateDraft((draft) => ({
                            ...draft,
                            name: e.target.value,
                          }))
                        }
                        placeholder="e.g. Basic, Vocabulary, Kanji"
                        className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
                      />
                    </div>

                    <div className="shrink-0">
                      <span className="mb-1.5 block text-xs font-medium text-text-muted">
                        Kind
                      </span>
                      <span className="inline-flex min-h-[38px] items-center rounded-md border border-border bg-surface-subtle/60 px-3 text-xs font-medium text-text">
                        {currentDraft.kind === 'cloze'
                          ? 'Cloze Deletion'
                          : 'Standard'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-medium text-text-muted">
                        Custom Fields
                      </span>
                      <button
                        type="button"
                        onClick={addField}
                        className="min-h-[36px] rounded-md border border-border bg-surface-subtle/60 px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle"
                      >
                        + Add Field
                      </button>
                    </div>

                    <div className="space-y-2">
                      {currentDraft.fields.map((field, index) => (
                        <div key={index} className="flex items-center gap-1.5">
                          <span className="w-5 text-center text-xs tabular-nums text-text-muted">
                            {index + 1}
                          </span>
                          <input
                            type="text"
                            value={field}
                            onChange={(e) => updateFieldName(index, e.target.value)}
                            placeholder={`Field ${index + 1}`}
                            aria-label={`Field ${index + 1} name`}
                            className="min-h-[44px] min-w-0 flex-1 rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
                          />
                          <button
                            type="button"
                            disabled={index === 0}
                            onClick={() => moveField(index, -1)}
                            title="Move up"
                            aria-label={`Move field ${index + 1} up`}
                            className="inline-flex min-h-[44px] min-w-[38px] items-center justify-center rounded-md border border-border bg-surface text-xs text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-30 sm:min-h-[38px]"
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            disabled={index === currentDraft.fields.length - 1}
                            onClick={() => moveField(index, 1)}
                            title="Move down"
                            aria-label={`Move field ${index + 1} down`}
                            className="inline-flex min-h-[44px] min-w-[38px] items-center justify-center rounded-md border border-border bg-surface text-xs text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-30 sm:min-h-[38px]"
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            disabled={currentDraft.fields.length <= 1}
                            onClick={() => removeField(index)}
                            title="Remove field"
                            aria-label={`Remove field ${index + 1}`}
                            className="inline-flex min-h-[44px] min-w-[38px] items-center justify-center rounded-md border border-border bg-surface text-sm text-text-muted transition-colors hover:border-stamp/40 hover:text-stamp disabled:opacity-30 sm:min-h-[38px]"
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 2: CARD TEMPLATES (FRONT / BACK + CARD TYPE SWITCHER + LIVE PREVIEW) */}
              {editorTab === 'templates' && activeTemplate && (
                <div className="space-y-4">
                  {/* Card Type Switcher Bar */}
                  <div className="space-y-2.5 rounded-md border border-border bg-bg p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {currentDraft.templates.map((tpl, idx) => {
                          const isSelected = idx === safeTemplateIndex
                          const hasOverride =
                            Boolean(tpl.deck_override_id) &&
                            validDeckIdSet.has(tpl.deck_override_id ?? '')
                          return (
                            <button
                              key={tpl.id}
                              type="button"
                              onClick={() => {
                                setActiveTemplateIndex(idx)
                                setPendingDeleteCardType(null)
                                setPreviewSide('front')
                              }}
                              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors ${
                                isSelected
                                  ? 'border-accent bg-surface text-text'
                                  : 'border-border bg-surface-subtle/50 text-text-muted hover:bg-surface hover:text-text'
                              }`}
                            >
                              <span>
                                {idx + 1}. {tpl.name || `Card ${idx + 1}`}
                              </span>
                              {hasOverride && (
                                <span
                                  title={`Deck Override: ${deckNameById.get(tpl.deck_override_id ?? '')}`}
                                  className="h-1.5 w-1.5 rounded-full bg-accent"
                                />
                              )}
                            </button>
                          )
                        })}
                      </div>

                      {currentDraft.kind === 'cloze' ? (
                        <span className="text-[11px] text-text-muted">
                          Cloze note types always use 1 template
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={handleAddCardType}
                          className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle"
                        >
                          + Add Card Type
                        </button>
                      )}
                    </div>

                    {/* Selected Card Type Controls: Rename, Reorder, Delete */}
                    <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-[1fr_auto]">
                      <div className="flex flex-wrap items-center gap-2">
                        <label
                          htmlFor="card-type-name"
                          className="text-xs font-medium text-text-muted"
                        >
                          Card Type Name
                        </label>
                        <input
                          id="card-type-name"
                          type="text"
                          value={activeTemplate.name}
                          onChange={(e) =>
                            updateActiveTemplate((tpl) => ({
                              ...tpl,
                              name: e.target.value,
                            }))
                          }
                          placeholder={`Card ${safeTemplateIndex + 1}`}
                          className="min-h-[36px] min-w-[160px] flex-1 rounded-md border border-border bg-surface px-2.5 text-xs text-text focus:border-accent focus:outline-none"
                        />
                      </div>

                      {currentDraft.kind === 'standard' && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={
                              safeTemplateIndex === 0 || isDirty || reordering
                            }
                            onClick={() => void handleReorderCardType(-1)}
                            title={
                              isDirty
                                ? 'Save changes before reordering card types'
                                : 'Move Card Type left'
                            }
                            className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35"
                          >
                            ← Move Left
                          </button>
                          <button
                            type="button"
                            disabled={
                              safeTemplateIndex >=
                                currentDraft.templates.length - 1 ||
                              isDirty ||
                              reordering
                            }
                            onClick={() => void handleReorderCardType(1)}
                            title={
                              isDirty
                                ? 'Save changes before reordering card types'
                                : 'Move Card Type right'
                            }
                            className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-35"
                          >
                            Move Right →
                          </button>
                          <button
                            type="button"
                            disabled={
                              currentDraft.templates.length <= 1 ||
                              isDirty ||
                              checkingCardTypeDelete
                            }
                            onClick={() => void handleRequestDeleteCardType()}
                            title={
                              currentDraft.templates.length <= 1
                                ? 'Cannot delete the last remaining Card Type'
                                : isDirty
                                  ? 'Save changes before deleting a Card Type'
                                  : 'Delete this Card Type'
                            }
                            className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:border-stamp/40 hover:text-stamp disabled:cursor-not-allowed disabled:opacity-35"
                          >
                            {checkingCardTypeDelete ? 'Checking…' : 'Delete Card Type'}
                          </button>
                        </div>
                      )}
                    </div>

                    {isDirty && currentDraft.kind === 'standard' && (
                      <p className="text-[11px] text-text-muted">
                        Save changes first to reorder or delete card types (ensures existing cards re-index atomically).
                      </p>
                    )}

                    {/* Confirm Delete Card Type banner */}
                    {pendingDeleteCardType && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-stamp/40 bg-stamp/5 px-3 py-2.5 text-xs">
                        <span className="text-text">
                          Delete{' '}
                          <strong className="font-semibold">
                            {pendingDeleteCardType.name}
                          </strong>
                          ? This will permanently delete{' '}
                          <strong className="font-semibold text-stamp">
                            {pendingDeleteCardType.cardCount}{' '}
                            {pendingDeleteCardType.cardCount === 1
                              ? 'existing card'
                              : 'existing cards'}
                          </strong>{' '}
                          and re-index remaining card types.
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={deletingCardType}
                            onClick={() => setPendingDeleteCardType(null)}
                            className="min-h-[34px] rounded-md border border-border bg-surface px-2.5 font-medium text-text-muted hover:text-text"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={deletingCardType}
                            onClick={() => void handleConfirmDeleteCardType()}
                            className="min-h-[34px] rounded-md bg-stamp px-3 font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
                          >
                            {deletingCardType ? 'Deleting…' : 'Confirm Delete'}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Deck Override selector per Card Type */}
                    <div className="flex flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:items-end sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <label
                          htmlFor="deck-override-select"
                          className="mb-1 block text-xs font-medium text-text-muted"
                        >
                          Deck Override
                        </label>
                        <select
                          id="deck-override-select"
                          value={effectiveOverrideDeckId}
                          onChange={(e) =>
                            updateActiveTemplate((tpl) => ({
                              ...tpl,
                              deck_override_id: e.target.value || null,
                            }))
                          }
                          className="min-h-[40px] w-full rounded-md border border-border bg-surface px-2.5 text-xs text-text focus:border-accent focus:outline-none sm:min-h-[36px]"
                        >
                          <option value="">
                            Off (use deck chosen when adding)
                          </option>
                          {deckOptions.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {formatHierarchicalDeckOptionLabel(opt)}
                            </option>
                          ))}
                        </select>
                      </div>

                      {effectiveOverrideDeckId && (
                        <button
                          type="button"
                          disabled={movingOverrideCards}
                          onClick={() => void handleMoveExistingToOverrideDeck()}
                          className="min-h-[40px] shrink-0 rounded-md border border-border bg-surface px-3 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50 sm:min-h-[36px]"
                        >
                          {movingOverrideCards
                            ? 'Moving…'
                            : 'Move existing cards of this type to override deck'}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Available placeholders */}
                  {validFieldNames.length > 0 && (
                    <div>
                      <p className="mb-1.5 text-xs text-text-muted">
                        Available tags:
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {validFieldNames.map((name) => (
                          <code
                            key={name}
                            className="rounded-xs border border-border bg-surface-subtle px-2 py-0.5 font-mono text-xs text-text"
                          >
                            {currentDraft.kind === 'cloze' &&
                            name === validFieldNames[0]
                              ? `{{cloze:${name}}}`
                              : `{{${name}}}`}
                          </code>
                        ))}
                        {['FrontSide', 'Deck', 'Subdeck', 'Card', 'Type', 'Tags'].map(
                          (special) => (
                            <code
                              key={special}
                              className="rounded-xs border border-border bg-surface-subtle px-2 py-0.5 font-mono text-xs text-text-muted"
                            >
                              {`{{${special}}}`}
                            </code>
                          ),
                        )}
                      </div>
                    </div>
                  )}

                  {/* Preserved resizable/searchable CodeEditors */}
                  <CodeEditor
                    key={`qfmt-${currentDraft.id}-${activeTemplate.id}`}
                    label={`Front Template · ${activeTemplate.name}`}
                    language="html"
                    value={activeTemplate.qfmt}
                    defaultHeight={210}
                    placeholder={
                      currentDraft.kind === 'cloze'
                        ? '{{cloze:Text}}'
                        : '{{Front}}'
                    }
                    onChange={(nextValue) =>
                      updateActiveTemplate((tpl) => ({
                        ...tpl,
                        qfmt: nextValue,
                      }))
                    }
                  />

                  <CodeEditor
                    key={`afmt-${currentDraft.id}-${activeTemplate.id}`}
                    label={`Back Template · ${activeTemplate.name}`}
                    language="html"
                    value={activeTemplate.afmt}
                    defaultHeight={210}
                    placeholder={'{{FrontSide}}\n<hr id="answer">\n{{Back}}'}
                    onChange={(nextValue) =>
                      updateActiveTemplate((tpl) => ({
                        ...tpl,
                        afmt: nextValue,
                      }))
                    }
                  />

                  {/* Live Front / Back Preview */}
                  <div className="overflow-hidden rounded-md border border-border bg-bg">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/50 px-3 py-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-text">
                          Live Preview
                        </span>
                        <div className="inline-flex overflow-hidden rounded-sm border border-border bg-surface">
                          <button
                            type="button"
                            onClick={() => setPreviewSide('front')}
                            className={`min-h-[28px] px-2.5 text-[11px] font-medium transition-colors ${
                              previewSide === 'front'
                                ? 'bg-accent text-[#FCFBF8]'
                                : 'text-text-muted hover:text-text'
                            }`}
                          >
                            Front
                          </button>
                          <button
                            type="button"
                            onClick={() => setPreviewSide('back')}
                            className={`min-h-[28px] px-2.5 text-[11px] font-medium transition-colors ${
                              previewSide === 'back'
                                ? 'bg-accent text-[#FCFBF8]'
                                : 'text-text-muted hover:text-text'
                            }`}
                          >
                            Back
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setPreviewSource('sample')}
                          className={`min-h-[28px] rounded-sm border px-2 text-[11px] font-medium transition-colors ${
                            previewSource === 'sample'
                              ? 'border-accent bg-surface text-text'
                              : 'border-border bg-surface text-text-muted hover:text-text'
                          }`}
                        >
                          Sample Data
                        </button>
                        <button
                          type="button"
                          disabled={!sampleNote || loadingSampleNote}
                          onClick={() => setPreviewSource('note')}
                          title={
                            sampleNote
                              ? 'Preview using an existing note'
                              : 'No existing notes for this Note Type yet'
                          }
                          className={`min-h-[28px] rounded-sm border px-2 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                            previewSource === 'note'
                              ? 'border-accent bg-surface text-text'
                              : 'border-border bg-surface text-text-muted hover:text-text'
                          }`}
                        >
                          {loadingSampleNote
                            ? 'Loading…'
                            : sampleNote
                              ? 'Existing Note'
                              : 'No Notes Yet'}
                        </button>
                      </div>
                    </div>

                    {previewRendered?.hasTypeAnswer && (
                      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-2 text-xs">
                        <label
                          htmlFor="preview-typeans-input"
                          className="text-text-muted"
                        >
                          Test typed answer:
                        </label>
                        <input
                          id="preview-typeans-input"
                          type="text"
                          value={previewTypedAnswer}
                          onChange={(e) => setPreviewTypedAnswer(e.target.value)}
                          placeholder="Type here to test Back diff…"
                          className="min-h-[30px] min-w-[180px] flex-1 rounded-sm border border-border bg-bg px-2 text-xs text-text focus:border-accent focus:outline-none"
                        />
                      </div>
                    )}

                    <div className="h-[220px] w-full bg-surface">
                      <iframe
                        ref={previewIframeRef}
                        sandbox="allow-scripts"
                        srcDoc={previewSrcDoc}
                        onLoad={injectFontsIntoPreview}
                        title={`Live ${previewSide} preview`}
                        className="h-full w-full border-0 bg-transparent"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 3: STYLING (CSS) + CUSTOM FONTS */}
              {editorTab === 'css' && (
                <div className="space-y-6">
                  <div className="space-y-2.5">
                    <p className="text-xs text-text-muted">
                      Applied inside the sandboxed card view during study sessions.
                      Uploaded custom fonts can be referenced by{' '}
                      <code className="rounded-xs bg-surface-subtle px-1 py-0.5 font-mono text-[11px] text-text">
                        font-family
                      </code>{' '}
                      or Anki-style{' '}
                      <code className="rounded-xs bg-surface-subtle px-1 py-0.5 font-mono text-[11px] text-text">
                        url(&quot;_font.ttf&quot;)
                      </code>
                      .
                    </p>
                    <CodeEditor
                      key={`css-${currentDraft.id}`}
                      label="Styling (CSS)"
                      language="css"
                      value={currentDraft.css}
                      defaultHeight={260}
                      placeholder=".card { font-size: 20px; }"
                      onChange={(nextValue) =>
                        updateDraft((draft) => ({ ...draft, css: nextValue }))
                      }
                    />
                  </div>

                  {/* Custom Fonts Panel */}
                  <div className="rounded-md border border-border bg-bg p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold text-text">Custom Fonts</h2>
                        <p className="mt-0.5 text-xs text-text-muted">
                          Upload .ttf, .otf, .woff, or .woff2 fonts for your cards.
                        </p>
                      </div>

                      <div>
                        <input
                          ref={fontInputRef}
                          type="file"
                          accept={ACCEPTED_FONT_EXTENSIONS}
                          onChange={handleFontFileChange}
                          className="sr-only"
                          aria-label="Upload custom font file"
                        />
                        <button
                          type="button"
                          disabled={uploadingFont}
                          onClick={() => fontInputRef.current?.click()}
                          className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50 sm:min-h-[36px]"
                        >
                          {uploadingFont ? 'Uploading…' : '+ Upload Font'}
                        </button>
                      </div>
                    </div>

                    {fontError && (
                      <div
                        role="alert"
                        className="mt-3 rounded-md border border-stamp/40 bg-stamp/5 px-3 py-2 text-xs text-stamp"
                      >
                        {fontError}
                      </div>
                    )}

                    {userFonts.length === 0 ? (
                      <p className="mt-3 border-t border-border pt-3 text-xs text-text-muted">
                        No custom fonts uploaded yet. Uploaded fonts are automatically
                        loaded via{' '}
                        <code className="font-mono text-text">@font-face</code> during
                        study.
                      </p>
                    ) : (
                      <ul className="mt-3 divide-y divide-border overflow-hidden rounded-md border border-border bg-surface">
                        {userFonts.map((font) => {
                          const draftFamily =
                            familyDrafts[font.id] ?? font.family_name
                          const isFamilyDirty =
                            draftFamily.trim() !== font.family_name
                          const isConfirmingFont = confirmDeleteFontId === font.id

                          return (
                            <li key={font.id} className="p-3">
                              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex items-center gap-1.5">
                                    <input
                                      type="text"
                                      value={draftFamily}
                                      onChange={(e) =>
                                        setFamilyDrafts((prev) => ({
                                          ...prev,
                                          [font.id]: e.target.value,
                                        }))
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault()
                                          if (isFamilyDirty) {
                                            void handleSaveFontFamily(font)
                                          }
                                        }
                                      }}
                                      aria-label={`CSS font-family for ${font.file_name}`}
                                      className="min-h-[38px] min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text focus:border-accent focus:outline-none"
                                    />
                                    {isFamilyDirty && (
                                      <button
                                        type="button"
                                        disabled={savingFontId === font.id}
                                        onClick={() => void handleSaveFontFamily(font)}
                                        className="min-h-[38px] shrink-0 rounded-md bg-accent px-2.5 text-xs font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
                                      >
                                        {savingFontId === font.id ? '…' : 'Save'}
                                      </button>
                                    )}
                                  </div>
                                  <p className="truncate font-mono text-[11px] text-text-muted">
                                    {font.file_name} · {font.format}
                                    {font.drive_file_id ? ' · Google Drive' : ''}
                                  </p>
                                </div>

                                <div className="flex shrink-0 items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopyFontFamily(font.family_name)
                                    }
                                    className="min-h-[38px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text"
                                  >
                                    Copy CSS
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setConfirmDeleteFontId(
                                        isConfirmingFont ? null : font.id,
                                      )
                                    }
                                    className="min-h-[38px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:border-stamp/40 hover:text-stamp"
                                  >
                                    Delete
                                  </button>
                                </div>
                              </div>

                              {isConfirmingFont && (
                                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-stamp/35 bg-stamp/5 px-3 py-2 text-xs">
                                  <span className="text-text">
                                    Remove{' '}
                                    <strong className="font-semibold">
                                      {font.family_name}
                                    </strong>{' '}
                                    from storage?
                                  </span>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteFontId(null)}
                                      className="min-h-[34px] rounded-md border border-border bg-surface px-2.5 font-medium text-text-muted hover:text-text"
                                    >
                                      Cancel
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletingFontId === font.id}
                                      onClick={() => void handleDeleteFont(font)}
                                      className="min-h-[34px] rounded-md bg-stamp px-2.5 font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
                                    >
                                      {deletingFontId === font.id
                                        ? 'Deleting…'
                                        : 'Delete'}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="mt-4 rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
                >
                  {error}
                </div>
              )}
            </div>

            {/* Footer action strip */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
              <div>
                {currentDraft.id && noteTypes.length > 1 && (
                  confirmDelete ? (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-text">
                        Delete <strong className="font-semibold">{currentDraft.name}</strong>
                        {deleteImpact &&
                        (deleteImpact.noteCount > 0 || deleteImpact.cardCount > 0)
                          ? ` along with ${deleteImpact.noteCount} ${deleteImpact.noteCount === 1 ? 'note' : 'notes'} and ${deleteImpact.cardCount} ${deleteImpact.cardCount === 1 ? 'card' : 'cards'}?`
                          : '? (0 notes affected.)'}{' '}
                        <span className="text-text-muted">
                          Decks &amp; review history stay untouched.
                        </span>
                      </span>
                      <button
                        type="button"
                        disabled={deleting}
                        onClick={() => void handleDelete()}
                        className="min-h-[36px] rounded-md bg-stamp px-3 font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {deleting ? 'Deleting…' : 'Confirm Delete'}
                      </button>
                      <button
                        type="button"
                        disabled={deleting}
                        onClick={() => {
                          setConfirmDelete(false)
                          setDeleteImpact(null)
                        }}
                        className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 font-medium text-text-muted hover:text-text"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={loadingDeleteImpact}
                      onClick={() => void handleRequestDelete()}
                      className="min-h-[40px] rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:text-stamp disabled:opacity-50 sm:min-h-[36px]"
                    >
                      {loadingDeleteImpact ? 'Checking…' : 'Delete Note Type'}
                    </button>
                  )
                )}
              </div>

              <div className="flex items-center gap-2">
                {isDirty && (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftOverride(null)
                      setError(null)
                    }}
                    className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
                  >
                    Reset
                  </button>
                )}

                <button
                  type="submit"
                  disabled={saving}
                  className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px]"
                >
                  {saving ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Add / Clone Note Type Modal (Anki Parity) */}
      {showAddModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-notetype-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creatingType) {
              setShowAddModal(false)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-4"
        >
          <form
            onSubmit={handleConfirmAddNoteType}
            className="flex max-h-[88dvh] w-full max-w-lg flex-col overflow-hidden rounded-md border border-border bg-surface text-text"
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
              <div>
                <h2
                  id="add-notetype-title"
                  className="font-serif text-lg font-semibold text-text"
                >
                  Add Note Type
                </h2>
                <p className="mt-0.5 text-xs text-text-muted">
                  Start from an Anki default preset or clone an existing Note Type.
                </p>
              </div>
              <button
                type="button"
                disabled={creatingType}
                onClick={() => setShowAddModal(false)}
                aria-label="Close add note type modal"
                className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-lg text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-40"
              >
                ×
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-5">
              {/* Section 1: Add (Default Presets) */}
              <div className="space-y-2">
                <h3 className="text-[11px] font-semibold tracking-wider text-text-muted uppercase">
                  Add (Default Presets)
                </h3>
                <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-bg">
                  {DEFAULT_NOTE_TYPE_PRESETS.map((preset) => {
                    const isSelected =
                      addChoice.mode === 'preset' &&
                      addChoice.preset.key === preset.key
                    return (
                      <button
                        key={preset.key}
                        type="button"
                        onClick={() =>
                          handleSelectAddChoice({ mode: 'preset', preset })
                        }
                        className={`flex w-full items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors ${
                          isSelected
                            ? 'bg-accent/10 text-text'
                            : 'hover:bg-surface-subtle/60'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-text">
                            Add: {preset.name}
                          </p>
                          <p className="mt-0.5 text-xs text-text-muted">
                            {preset.description}
                          </p>
                        </div>
                        <span
                          className={`mt-0.5 shrink-0 rounded-xs border px-1.5 py-0.5 text-[10px] font-medium ${
                            isSelected
                              ? 'border-accent bg-accent text-[#FCFBF8]'
                              : 'border-border bg-surface text-text-muted'
                          }`}
                        >
                          {preset.kind === 'cloze'
                            ? 'Cloze'
                            : `${preset.templates.length} ${preset.templates.length === 1 ? 'card' : 'cards'}`}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Section 2: Clone (Existing Note Types) */}
              {noteTypes.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wider text-text-muted uppercase">
                    Clone (Existing Note Types)
                  </h3>
                  <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-bg">
                    {noteTypes.map((nt) => {
                      const isSelected =
                        addChoice.mode === 'clone' &&
                        addChoice.source.id === nt.id
                      return (
                        <button
                          key={nt.id}
                          type="button"
                          onClick={() =>
                            handleSelectAddChoice({ mode: 'clone', source: nt })
                          }
                          className={`flex w-full items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors ${
                            isSelected
                              ? 'bg-accent/10 text-text'
                              : 'hover:bg-surface-subtle/60'
                          }`}
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-text">
                              Clone: {nt.name}
                            </p>
                            <p className="mt-0.5 truncate text-xs text-text-muted">
                              Copies {nt.fields.length}{' '}
                              {nt.fields.length === 1 ? 'field' : 'fields'},{' '}
                              {nt.templates.length}{' '}
                              {nt.templates.length === 1 ? 'template' : 'templates'},
                              deck overrides, and CSS
                            </p>
                          </div>
                          <span
                            className={`mt-0.5 shrink-0 rounded-xs border px-1.5 py-0.5 text-[10px] font-medium ${
                              isSelected
                                ? 'border-accent bg-accent text-[#FCFBF8]'
                                : 'border-border bg-surface text-text-muted'
                            }`}
                          >
                            {nt.kind === 'cloze' ? 'Cloze' : 'Clone'}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              <div>
                <label
                  htmlFor="new-notetype-name"
                  className="mb-1.5 block text-xs font-medium text-text-muted"
                >
                  New Note Type Name
                </label>
                <input
                  id="new-notetype-name"
                  type="text"
                  required
                  value={newTypeName}
                  onChange={(e) => setNewTypeName(e.target.value)}
                  placeholder="Enter Note Type name"
                  className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
                />
              </div>

              {addModalError && (
                <div
                  role="alert"
                  className="rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
                >
                  {addModalError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
              <button
                type="button"
                disabled={creatingType}
                onClick={() => setShowAddModal(false)}
                className="min-h-[40px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingType}
                className="min-h-[40px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {creatingType ? 'Creating…' : 'Create Note Type'}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  )
}
