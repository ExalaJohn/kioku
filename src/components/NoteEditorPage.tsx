import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import { useUndo } from '../contexts/UndoContext'
import { computeExpectedCardOrds } from '../lib/ankiTemplates'
import {
  createNoteWithCards,
  deleteCreatedNoteForUndo,
  redoNoteEditSnapshot,
  restoreDeletedNotesSnapshot,
  restoreNoteEditSnapshot,
  updateNoteAndSyncCards,
} from '../lib/db'
import {
  formatHierarchicalDeckOptionLabel,
  getHierarchicalDeckOptions,
} from '../lib/deckTree'
import { DriveReauthError } from '../lib/driveBackup'
import {
  scrollFocusedFieldIntoWindow,
  useVisualViewportMetrics,
} from '../lib/editorViewport'
import { formatFriendlyError } from '../lib/errors'
import {
  isLocalFolderSupported,
  listLinkedFolders,
  pickAndLinkFolder,
  reconnectAllFolders,
  reconnectFolder,
  scanRecentCaptures,
  unlinkFolder,
  type LinkedFolderInfo,
  type RecentCaptureItem,
  type SkippedLargeFolder,
} from '../lib/localFolders'
import {
  autoIngestMissingMedia,
  DriveNotConnectedError,
  escapeHtmlAttribute,
  uploadMediaFile,
} from '../lib/mediaStore'
import type { DeckWithCounts, EditingNoteTarget, NoteType } from '../types/kioku'
import { FieldEditor, type FieldSnippetInserter } from './FieldEditor'

interface NoteEditorPageProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  lastNoteTypeId: string | null
  lastDeckId: string | null
  editingTarget: EditingNoteTarget | null
  onRememberSelection: (noteTypeId: string, deckId: string) => void
  onSaved: () => Promise<void>
  onNotify: (
    text: string,
    tone?: 'success' | 'info',
    options?: { canUndo?: boolean },
  ) => void
  onCancelEdit: () => void
  onGoToDecks: () => void
}

function hasVisibleContent(html: string): boolean {
  const stripped = html
    .replace(/<br\s*\/?>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .trim()
  return stripped.length > 0
}

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const token of raw.split(/\s+/)) {
    const clean = token.trim()
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    result.push(clean)
  }
  return result
}

function getCaptureKey(item: RecentCaptureItem): string {
  return `${item.folderId}:${item.name}:${item.lastModified}`
}

function formatRelativeAge(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 60) return 'just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return `${diffHours}h ago`
  const diffDays = Math.floor(diffHours / 24)
  return `${diffDays}d ago`
}

function revokeThumbUrls(urlMap: Record<string, string>): void {
  for (const url of Object.values(urlMap)) {
    URL.revokeObjectURL(url)
  }
}

export function NoteEditorPage({
  userId,
  decks,
  noteTypes,
  lastNoteTypeId,
  lastDeckId,
  editingTarget,
  onRememberSelection,
  onSaved,
  onNotify,
  onCancelEdit,
  onGoToDecks,
}: NoteEditorPageProps) {
  const { pushUndo } = useUndo()
  const isEditing = editingTarget !== null
  const localFoldersSupported = isLocalFolderSupported()

  const [selectedNoteTypeId, setSelectedNoteTypeId] = useState<string>(
    () => editingTarget?.noteTypeId ?? lastNoteTypeId ?? noteTypes[0]?.id ?? '',
  )
  const [selectedDeckId, setSelectedDeckId] = useState<string>(
    () => lastDeckId ?? decks[0]?.id ?? '',
  )
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(
    () => (editingTarget ? { ...editingTarget.fields } : {}),
  )
  const [tagsText, setTagsText] = useState<string>(() =>
    editingTarget ? editingTarget.tags.join(' ') : '',
  )
  const [activeFieldName, setActiveFieldName] = useState<string>('')
  const [resetKey, setResetKey] = useState(0)
  const [mediaRevision, setMediaRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false)
  const formContainerRef = useRef<HTMLFormElement>(null)
  const prevViewportHeightRef = useRef<number | null>(null)
  const viewport = useVisualViewportMetrics(true)

  // Linked Local Folders & Recent Captures state (desktop Chromium only)
  const [localStripExpanded, setLocalStripExpanded] = useState(true)
  const [linkedFolders, setLinkedFolders] = useState<LinkedFolderInfo[]>([])
  const [captures, setCaptures] = useState<RecentCaptureItem[]>([])
  const [captureThumbUrls, setCaptureThumbUrls] = useState<Record<string, string>>(
    {},
  )
  const [captureScanTimeMs, setCaptureScanTimeMs] = useState<number>(() =>
    Date.now(),
  )
  const [skippedFolders, setSkippedFolders] = useState<SkippedLargeFolder[]>([])
  const [scanningCaptures, setScanningCaptures] = useState(false)
  const [linkingFolder, setLinkingFolder] = useState(false)
  const [reconnectingFolders, setReconnectingFolders] = useState(false)
  const [insertingCaptureKey, setInsertingCaptureKey] = useState<string | null>(
    null,
  )

  const fieldInsertersRef = useRef<Map<string, FieldSnippetInserter>>(new Map())
  const thumbUrlsRef = useRef<Record<string, string>>({})
  const latestFieldValuesRef = useRef(fieldValues)

  useEffect(() => {
    latestFieldValuesRef.current = fieldValues
  }, [fieldValues])

  useEffect(() => {
    return () => {
      revokeThumbUrls(thumbUrlsRef.current)
      thumbUrlsRef.current = {}
    }
  }, [])

  const effectiveNoteTypeId = noteTypes.some((nt) => nt.id === selectedNoteTypeId)
    ? selectedNoteTypeId
    : (noteTypes[0]?.id ?? '')

  const effectiveDeckId = decks.some((d) => d.id === selectedDeckId)
    ? selectedDeckId
    : (decks[0]?.id ?? '')

  const selectedNoteType =
    noteTypes.find((nt) => nt.id === effectiveNoteTypeId) ?? null

  const isDirty = useMemo(() => {
    if (!selectedNoteType) return false
    if (editingTarget) {
      for (const fieldName of selectedNoteType.fields) {
        if (
          (fieldValues[fieldName] ?? '') !==
          (editingTarget.fields[fieldName] ?? '')
        ) {
          return true
        }
      }
      const nextTags = parseTagsInput(tagsText)
      const prevTags = parseTagsInput(editingTarget.tags.join(' '))
      if (nextTags.length !== prevTags.length) return true
      return nextTags.some((t, idx) => t !== prevTags[idx])
    }
    for (const fieldName of selectedNoteType.fields) {
      if (hasVisibleContent(fieldValues[fieldName] ?? '')) {
        return true
      }
    }
    return parseTagsInput(tagsText).length > 0
  }, [selectedNoteType, editingTarget, fieldValues, tagsText])

  const requestCloseOrBack = useCallback(() => {
    if (saving) return
    if (!isDirty) {
      if (isEditing) {
        onCancelEdit()
      } else {
        onGoToDecks()
      }
      return
    }
    setShowDiscardConfirm(true)
  }, [saving, isDirty, isEditing, onCancelEdit, onGoToDecks])

  // Keep active field / caret visible above Android virtual keyboard
  useEffect(() => {
    const prevHeight = prevViewportHeightRef.current
    prevViewportHeightRef.current = viewport.height
    if (
      prevHeight !== null &&
      viewport.height !== null &&
      viewport.height < prevHeight - 40
    ) {
      const rafId = window.requestAnimationFrame(() => {
        scrollFocusedFieldIntoWindow(formContainerRef.current, 128, 28, 'smooth')
      })
      return () => window.cancelAnimationFrame(rafId)
    }
  }, [viewport.height])

  useEffect(() => {
    const formEl = formContainerRef.current
    if (!formEl) return

    let settleTimer: number | null = null

    const handleFocusIn = () => {
      window.requestAnimationFrame(() => {
        scrollFocusedFieldIntoWindow(formEl, 128, 28, 'smooth')
      })
      if (settleTimer !== null) window.clearTimeout(settleTimer)
      settleTimer = window.setTimeout(() => {
        scrollFocusedFieldIntoWindow(formEl, 128, 28, 'smooth')
      }, 220)
    }

    const handleInput = () => {
      window.requestAnimationFrame(() => {
        scrollFocusedFieldIntoWindow(formEl, 128, 28, 'auto')
      })
    }

    formEl.addEventListener('focusin', handleFocusIn)
    formEl.addEventListener('input', handleInput)
    return () => {
      formEl.removeEventListener('focusin', handleFocusIn)
      formEl.removeEventListener('input', handleInput)
      if (settleTimer !== null) window.clearTimeout(settleTimer)
    }
  }, [])

  useEffect(() => {
    if (!showDiscardConfirm) return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setShowDiscardConfirm(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [showDiscardConfirm])

  const effectiveActiveFieldName =
    selectedNoteType && selectedNoteType.fields.includes(activeFieldName)
      ? activeFieldName
      : (selectedNoteType?.fields[0] ?? '')

  const handleRegisterInserter = useCallback(
    (fieldName: string, inserter: FieldSnippetInserter | null) => {
      if (inserter) {
        fieldInsertersRef.current.set(fieldName, inserter)
      } else {
        fieldInsertersRef.current.delete(fieldName)
      }
    },
    [],
  )

  const applyScannedCaptures = useCallback(
    (
      nextFolders: LinkedFolderInfo[],
      nextItems: RecentCaptureItem[],
      nextSkipped: SkippedLargeFolder[],
    ) => {
      const nextThumbMap: Record<string, string> = {}
      for (const item of nextItems) {
        if (item.kind === 'image') {
          nextThumbMap[getCaptureKey(item)] = URL.createObjectURL(item.file)
        }
      }
      revokeThumbUrls(thumbUrlsRef.current)
      thumbUrlsRef.current = nextThumbMap

      setLinkedFolders(nextFolders)
      setCaptures(nextItems)
      setSkippedFolders(nextSkipped)
      setCaptureThumbUrls(nextThumbMap)
      setCaptureScanTimeMs(Date.now())
    },
    [],
  )

  const refreshLocalMedia = useCallback(async () => {
    if (!localFoldersSupported) return
    setScanningCaptures(true)
    try {
      const folders = await listLinkedFolders()
      const scan = await scanRecentCaptures(16)
      applyScannedCaptures(folders, scan.items, scan.skippedFolders)
    } catch {
      // Ignore transient folder scan errors
    } finally {
      setScanningCaptures(false)
    }
  }, [localFoldersSupported, applyScannedCaptures])

  useEffect(() => {
    if (!localFoldersSupported) return
    let cancelled = false

    Promise.all([listLinkedFolders(), scanRecentCaptures(16)])
      .then(([folders, scan]) => {
        if (!cancelled) {
          applyScannedCaptures(folders, scan.items, scan.skippedFolders)
        }
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [localFoldersSupported, applyScannedCaptures])

  const runAutoIngest = useCallback(
    async (texts: readonly string[]) => {
      try {
        const result = await autoIngestMissingMedia(userId, texts)
        if (result.uploaded.length > 0) {
          setMediaRevision((prev) => prev + 1)
          onNotify(
            `Uploaded ${result.uploaded.length} local ${result.uploaded.length === 1 ? 'file' : 'files'} to Drive`,
          )
        } else if (result.needsReconnect) {
          onNotify('Missing local media — click Reconnect Folders', 'info')
        }
      } catch (err: unknown) {
        if (err instanceof DriveNotConnectedError) {
          onNotify(
            'Connect Google Drive in Backups first to attach media.',
            'info',
          )
        } else if (err instanceof DriveReauthError) {
          onNotify(
            'Google Drive needs reconnection. Open Backups to reconnect.',
            'info',
          )
        } else {
          onNotify(
            formatFriendlyError(err, 'Unable to auto-upload local media.'),
            'info',
          )
        }
      }
    },
    [userId, onNotify],
  )

  const handlePastedMediaTags = useCallback(
    (pastedText: string) => {
      void runAutoIngest([pastedText])
    },
    [runAutoIngest],
  )

  async function handleLinkFolder() {
    if (linkingFolder) return
    setLinkingFolder(true)
    try {
      const res = await pickAndLinkFolder()
      if (res.cancelled) return
      const scan = await scanRecentCaptures(16)
      applyScannedCaptures(res.folders, scan.items, scan.skippedFolders)
      setLocalStripExpanded(true)
      if (res.added) {
        onNotify('Linked local folder')
      } else {
        onNotify('Folder is already linked', 'info')
      }
      const currentTexts = Object.values(latestFieldValuesRef.current)
      if (currentTexts.some((t) => t.trim().length > 0)) {
        void runAutoIngest(currentTexts)
      }
    } catch (err: unknown) {
      onNotify(
        formatFriendlyError(err, 'Unable to link local folder.'),
        'info',
      )
    } finally {
      setLinkingFolder(false)
    }
  }

  async function handleReconnectAll() {
    if (reconnectingFolders) return
    setReconnectingFolders(true)
    try {
      const folders = await reconnectAllFolders()
      const scan = await scanRecentCaptures(16)
      applyScannedCaptures(folders, scan.items, scan.skippedFolders)
      const currentTexts = Object.values(latestFieldValuesRef.current)
      if (currentTexts.some((t) => t.trim().length > 0)) {
        await runAutoIngest(currentTexts)
      }
    } catch (err: unknown) {
      onNotify(
        formatFriendlyError(err, 'Unable to reconnect local folders.'),
        'info',
      )
    } finally {
      setReconnectingFolders(false)
    }
  }

  async function handleReconnectSingle(folderId: string) {
    if (reconnectingFolders) return
    setReconnectingFolders(true)
    try {
      await reconnectFolder(folderId)
      const folders = await listLinkedFolders()
      const scan = await scanRecentCaptures(16)
      applyScannedCaptures(folders, scan.items, scan.skippedFolders)
      const currentTexts = Object.values(latestFieldValuesRef.current)
      if (currentTexts.some((t) => t.trim().length > 0)) {
        await runAutoIngest(currentTexts)
      }
    } finally {
      setReconnectingFolders(false)
    }
  }

  async function handleUnlinkFolder(folderId: string, folderName: string) {
    try {
      const folders = await unlinkFolder(folderId)
      const scan = await scanRecentCaptures(16)
      applyScannedCaptures(folders, scan.items, scan.skippedFolders)
      onNotify(`Unlinked "${folderName}"`, 'info')
    } catch (err: unknown) {
      onNotify(
        formatFriendlyError(err, 'Unable to unlink folder.'),
        'info',
      )
    }
  }

  async function handleInsertCapture(item: RecentCaptureItem) {
    if (insertingCaptureKey || !effectiveActiveFieldName) return
    const key = getCaptureKey(item)
    setInsertingCaptureKey(key)

    try {
      const freshFile = await item.getFile().catch(() => item.file)
      const uploaded = await uploadMediaFile(userId, freshFile, item.kind)
      const snippet =
        item.kind === 'image'
          ? `<img src="${escapeHtmlAttribute(uploaded.filename)}">`
          : `[sound:${uploaded.filename}]`

      const inserter = fieldInsertersRef.current.get(effectiveActiveFieldName)
      if (inserter) {
        inserter(snippet, item.kind === 'image')
      } else {
        setFieldValues((prev) => ({
          ...prev,
          [effectiveActiveFieldName]: `${prev[effectiveActiveFieldName] ?? ''}${snippet}`,
        }))
        setMediaRevision((prev) => prev + 1)
      }
      onNotify(`Inserted ${uploaded.filename} into ${effectiveActiveFieldName}`)
    } catch (err: unknown) {
      if (err instanceof DriveNotConnectedError) {
        onNotify(
          'Connect Google Drive in Backups first to attach media.',
          'info',
        )
      } else if (err instanceof DriveReauthError) {
        onNotify(
          'Google Drive needs reconnection. Open Backups to reconnect.',
          'info',
        )
      } else {
        onNotify(
          formatFriendlyError(err, `Unable to upload ${item.name}.`),
          'info',
        )
      }
    } finally {
      setInsertingCaptureKey(null)
    }
  }

  function handleNoteTypeChange(nextNoteTypeId: string) {
    setSelectedNoteTypeId(nextNoteTypeId)
    if (!isEditing) {
      onRememberSelection(nextNoteTypeId, effectiveDeckId)
    }
  }

  function handleDeckChange(nextDeckId: string) {
    setSelectedDeckId(nextDeckId)
    if (!isEditing) {
      onRememberSelection(effectiveNoteTypeId, nextDeckId)
    }
  }

  function handleFieldChange(fieldName: string, nextHtml: string) {
    setFieldValues((prev) => ({
      ...prev,
      [fieldName]: nextHtml,
    }))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)

    if (!selectedNoteType) {
      setError('Select a Note Type first.')
      return
    }

    if (!isEditing && !effectiveDeckId) {
      setError('Create and select a Deck before saving a note.')
      return
    }

    const fieldsPayload: Record<string, string> = {}
    let anyContent = false
    for (const fieldName of selectedNoteType.fields) {
      const value = fieldValues[fieldName] ?? ''
      fieldsPayload[fieldName] = value
      if (hasVisibleContent(value)) {
        anyContent = true
      }
    }

    if (!anyContent) {
      setError('Fill in at least one field before saving.')
      return
    }

    if (!isEditing) {
      const expectedOrds = computeExpectedCardOrds(selectedNoteType, fieldsPayload)
      if (expectedOrds.length === 0) {
        setError(
          selectedNoteType.kind === 'cloze'
            ? 'No cloze 1 found on note. Wrap text like {{c1::answer}} or {{c1::answer::hint}}.'
            : 'Front template is empty — no cards would be generated.',
        )
        return
      }
    }

    setSaving(true)
    try {
      // Auto-ingest any missing local media tags before saving the note
      await runAutoIngest(Object.values(fieldsPayload))

      const nextTags = parseTagsInput(tagsText)

      if (editingTarget) {
        const previousFields = { ...editingTarget.fields }
        const previousTags = [...editingTarget.tags]
        const res = await updateNoteAndSyncCards({
          userId,
          noteId: editingTarget.noteId,
          noteType: selectedNoteType,
          fields: fieldsPayload,
          tags: nextTags,
          allDecks: decks,
        })
        pushUndo({
          label: 'Edit Note',
          undo: async () => {
            await restoreNoteEditSnapshot(userId, {
              noteId: editingTarget.noteId,
              previousFields,
              previousTags,
              addedCardIds: res.addedCardIds,
            })
          },
          redo: async () => {
            await redoNoteEditSnapshot(userId, {
              noteId: editingTarget.noteId,
              nextFields: fieldsPayload,
              nextTags,
              addedCardRows: res.addedCardRows,
            })
          },
        })
        await onSaved()
        if (res.emptyCardCount > 0 && res.addedCount > 0) {
          onNotify(
            `Note updated · +${res.addedCount} new ${res.addedCount === 1 ? 'card' : 'cards'} · ${res.emptyCardCount} empty ${res.emptyCardCount === 1 ? 'card' : 'cards'} (open Browse → Empty Cards to clean up)`,
            'info',
            { canUndo: true },
          )
        } else if (res.emptyCardCount > 0) {
          onNotify(
            `Note updated · ${res.emptyCardCount} empty ${res.emptyCardCount === 1 ? 'card' : 'cards'} left (open Browse → Empty Cards to clean up)`,
            'info',
            { canUndo: true },
          )
        } else if (res.addedCount > 0) {
          const overrideSuffix =
            res.overriddenDeckNames.length > 0
              ? ` (override → ${res.overriddenDeckNames.join(', ')})`
              : ''
          onNotify(
            `Note updated · Generated ${res.addedCount} new ${res.addedCount === 1 ? 'card' : 'cards'}${overrideSuffix}`,
            'success',
            { canUndo: true },
          )
        } else {
          onNotify('Note updated', 'success', { canUndo: true })
        }
        onCancelEdit()
      } else {
        const res = await createNoteWithCards({
          userId,
          noteType: selectedNoteType,
          deckId: effectiveDeckId,
          fields: fieldsPayload,
          tags: nextTags,
          allDecks: decks,
        })
        pushUndo({
          label: 'Add Note',
          deckId: effectiveDeckId,
          undo: async () => {
            await deleteCreatedNoteForUndo(userId, res.noteId)
          },
          redo: async () => {
            await restoreDeletedNotesSnapshot(userId, res.createdSnapshot)
          },
        })
        onRememberSelection(selectedNoteType.id, effectiveDeckId)
        setFieldValues({})
        setTagsText('')
        setResetKey((prev) => prev + 1)
        const cardWord = res.createdCount === 1 ? 'card' : 'cards'
        const overrideSuffix =
          res.overriddenDeckNames.length > 0
            ? ` (override → ${res.overriddenDeckNames.join(', ')})`
            : ''
        onNotify(
          `Note saved · ${res.createdCount} ${cardWord} created${overrideSuffix}`,
          'success',
          { canUndo: true },
        )
        await onSaved()
      }
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to save note. Please try again.'))
    } finally {
      setSaving(false)
    }
  }

  if (decks.length === 0) {
    return (
      <section className="space-y-5">
        <div className="flex items-baseline gap-2.5">
          <h1 className="font-serif text-2xl font-semibold tracking-tight text-text">
            Add Note
          </h1>
          <span className="text-xs tracking-wider text-text-muted">ノート追加</span>
        </div>

        <div className="rounded-md border border-border bg-surface px-6 py-10 text-center">
          <p className="font-serif text-base font-medium text-text">
            Create a deck first
          </p>
          <p className="mx-auto mt-1.5 max-w-xs text-sm text-text-muted">
            Every note generates a card inside a deck. Create a deck to start adding notes.
          </p>
          <button
            type="button"
            onClick={onGoToDecks}
            className="mt-5 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
          >
            Go to Decks
          </button>
        </div>
      </section>
    )
  }

  const hasPromptFolders = linkedFolders.some((f) => f.permission === 'prompt')
  const hasGrantedFolders = linkedFolders.some((f) => f.permission === 'granted')
  const skippedFolderIdSet = new Set(skippedFolders.map((s) => s.id))

  return (
    <section className="space-y-4">
      <form
        ref={formContainerRef}
        onSubmit={handleSubmit}
        className="space-y-4 pb-32"
      >
        {/* Sticky Top Header Bar — Back on left, Title in center, Save on right (stays visible above soft keyboard) */}
        <div className="sticky top-14 z-10 -mx-4 flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2 sm:mx-0 sm:rounded-md sm:border sm:px-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={requestCloseOrBack}
            aria-label={isEditing ? 'Cancel edit' : 'Back to Decks'}
            title={isEditing ? 'Cancel' : 'Back to Decks'}
            className="inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-md border border-border bg-bg px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-45 sm:min-h-[36px]"
          >
            <span aria-hidden="true">←</span>
            <span className="ml-1 hidden sm:inline">
              {isEditing ? 'Back' : 'Decks'}
            </span>
          </button>

          <div className="flex min-w-0 flex-1 items-baseline justify-center gap-2">
            <h1 className="truncate font-serif text-lg font-semibold tracking-tight text-text sm:text-xl">
              {isEditing ? 'Edit Note' : 'Add Note'}
            </h1>
            <span className="hidden text-xs tracking-wider text-text-muted sm:inline">
              {isEditing ? 'ノート編集' : 'ノート追加'}
            </span>
          </div>

          <button
            type="submit"
            disabled={saving || !selectedNoteType}
            className="min-h-[40px] shrink-0 rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[36px]"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
        {/* Top Control Bar: Add Note shows Note Type + Deck; Edit Note hides Deck (Anki parity) */}
        {isEditing ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface px-3.5 py-3">
            <div>
              <span className="block text-[11px] font-medium tracking-wide text-text-muted uppercase">
                Note Type
              </span>
              <span className="text-sm font-medium text-text">
                {selectedNoteType?.name ?? 'Unknown Type'}
              </span>
            </div>
            <p className="text-xs text-text-muted">
              Card decks are managed per card in Browse → Change Deck.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5 rounded-md border border-border bg-surface p-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <label
                  htmlFor="note-type-select"
                  className="mb-1.5 block text-[11px] font-medium tracking-wide text-text-muted uppercase"
                >
                  Note Type
                </label>
                <select
                  id="note-type-select"
                  value={effectiveNoteTypeId}
                  onChange={(e) => handleNoteTypeChange(e.target.value)}
                  className="min-h-[44px] w-full truncate rounded-md border border-border bg-bg px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px] sm:px-3"
                >
                  {noteTypes.map((nt) => (
                    <option key={nt.id} value={nt.id}>
                      {nt.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="min-w-0">
                <label
                  htmlFor="deck-select"
                  className="mb-1.5 block text-[11px] font-medium tracking-wide text-text-muted uppercase"
                >
                  Deck
                </label>
                <select
                  id="deck-select"
                  value={effectiveDeckId}
                  onChange={(e) => handleDeckChange(e.target.value)}
                  className="min-h-[44px] w-full truncate rounded-md border border-border bg-bg px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px] sm:px-3"
                >
                  {getHierarchicalDeckOptions(decks).map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {formatHierarchicalDeckOptionLabel(opt)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {selectedNoteType &&
              (() => {
                const decksById = new Map(decks.map((d) => [d.id, d.name]))
                const overrides = selectedNoteType.templates
                  .filter(
                    (tpl) =>
                      tpl.deck_override_id && decksById.has(tpl.deck_override_id),
                  )
                  .map(
                    (tpl) =>
                      `${tpl.name} → ${decksById.get(tpl.deck_override_id!)}`,
                  )
                if (overrides.length === 0) return null
                return (
                  <p className="text-[11px] text-text-muted">
                    Deck Override active: {overrides.join(' · ')}
                  </p>
                )
              })()}
          </div>
        )}

        {/* Desktop Linked Local Folders & Recent Captures Strip */}
        {localFoldersSupported && (
          <div className="rounded-md border border-border bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <button
                type="button"
                onClick={() => setLocalStripExpanded((prev) => !prev)}
                aria-expanded={localStripExpanded}
                className="inline-flex min-h-[30px] items-center gap-1.5 text-left text-xs font-medium text-text focus:outline-none"
              >
                <span className="text-[10px] text-text-muted">
                  {localStripExpanded ? '▾' : '▸'}
                </span>
                <span>Local Media</span>
                {linkedFolders.length > 0 && (
                  <span className="text-[11px] font-normal text-text-muted">
                    ({linkedFolders.length})
                  </span>
                )}
                {effectiveActiveFieldName &&
                  hasGrantedFolders &&
                  captures.length > 0 && (
                    <span className="hidden text-[11px] font-normal text-text-muted sm:inline">
                      · insert → {effectiveActiveFieldName}
                    </span>
                  )}
              </button>

              <div className="flex flex-wrap items-center gap-1.5">
                {hasPromptFolders && (
                  <button
                    type="button"
                    disabled={reconnectingFolders}
                    onClick={() => void handleReconnectAll()}
                    className="min-h-[30px] rounded-sm border border-accent bg-accent/10 px-2.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent hover:text-[#FCFBF8] disabled:opacity-50"
                  >
                    {reconnectingFolders ? 'Reconnecting…' : 'Reconnect Folders'}
                  </button>
                )}

                {linkedFolders.length > 0 && (
                  <button
                    type="button"
                    disabled={scanningCaptures}
                    onClick={() => void refreshLocalMedia()}
                    className="min-h-[30px] rounded-sm border border-border bg-bg px-2 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-45"
                  >
                    {scanningCaptures ? 'Scanning…' : 'Refresh'}
                  </button>
                )}

                <button
                  type="button"
                  disabled={linkingFolder}
                  onClick={() => void handleLinkFolder()}
                  className="min-h-[30px] rounded-sm border border-border bg-bg px-2.5 text-[11px] font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-45"
                >
                  {linkingFolder ? 'Linking…' : '+ Link Folder'}
                </button>
              </div>
            </div>

            {localStripExpanded && linkedFolders.length > 0 && (
              <div className="space-y-2.5 border-t border-border px-3 py-2.5">
                {/* Linked folder chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {linkedFolders.map((folder) => {
                    const isLarge = skippedFolderIdSet.has(folder.id)
                    return (
                      <span
                        key={folder.id}
                        className="inline-flex items-center gap-1.5 rounded-sm border border-border bg-bg px-2 py-0.5 text-[11px] text-text"
                      >
                        <span className="max-w-[160px] truncate font-medium">
                          {folder.name}
                        </span>
                        {folder.permission === 'prompt' && (
                          <button
                            type="button"
                            disabled={reconnectingFolders}
                            onClick={() => void handleReconnectSingle(folder.id)}
                            className="text-[10px] font-medium text-accent underline underline-offset-2 hover:opacity-80"
                          >
                            reconnect
                          </button>
                        )}
                        {folder.permission === 'denied' && (
                          <span className="text-[10px] text-stamp">denied</span>
                        )}
                        {folder.permission === 'granted' && isLarge && (
                          <span
                            title="More than 500 files — skipped in Recent Captures, active for instant pasted-tag lookup"
                            className="text-[10px] text-text-muted"
                          >
                            lookup only
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            void handleUnlinkFolder(folder.id, folder.name)
                          }
                          aria-label={`Unlink ${folder.name}`}
                          title={`Unlink ${folder.name}`}
                          className="ml-0.5 text-text-muted transition-colors hover:text-stamp"
                        >
                          ×
                        </button>
                      </span>
                    )
                  })}
                </div>

                {/* Recent Captures horizontal scrollable strip */}
                {hasGrantedFolders && captures.length > 0 && (
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {captures.map((item) => {
                      const key = getCaptureKey(item)
                      const thumbUrl = captureThumbUrls[key]
                      const isInserting = insertingCaptureKey === key
                      const ageLabel = formatRelativeAge(
                        item.lastModified,
                        captureScanTimeMs,
                      )

                      if (item.kind === 'image') {
                        return (
                          <button
                            key={key}
                            type="button"
                            disabled={insertingCaptureKey !== null}
                            onClick={() => void handleInsertCapture(item)}
                            title={`Insert ${item.name} into ${effectiveActiveFieldName} (${item.folderName})`}
                            className="group flex w-24 shrink-0 flex-col overflow-hidden rounded-sm border border-border bg-bg text-left transition-colors hover:border-accent disabled:opacity-50"
                          >
                            <div className="relative h-14 w-full overflow-hidden bg-surface-subtle">
                              {thumbUrl && (
                                <img
                                  src={thumbUrl}
                                  alt={item.name}
                                  className="h-full w-full object-cover"
                                />
                              )}
                              {isInserting && (
                                <div className="absolute inset-0 flex items-center justify-center bg-surface/80 text-[10px] font-medium text-accent">
                                  Uploading…
                                </div>
                              )}
                            </div>
                            <div className="px-1.5 py-1">
                              <p className="truncate text-[10px] font-medium text-text group-hover:text-accent">
                                {item.name}
                              </p>
                              <p className="text-[9px] text-text-muted">
                                {ageLabel}
                              </p>
                            </div>
                          </button>
                        )
                      }

                      return (
                        <button
                          key={key}
                          type="button"
                          disabled={insertingCaptureKey !== null}
                          onClick={() => void handleInsertCapture(item)}
                          title={`Insert [sound:${item.name}] into ${effectiveActiveFieldName} (${item.folderName})`}
                          className="group flex w-36 shrink-0 flex-col justify-between rounded-sm border border-border bg-bg px-2.5 py-2 text-left transition-colors hover:border-accent disabled:opacity-50"
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              aria-hidden="true"
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-xs border border-border bg-surface text-[10px] text-text-muted group-hover:border-accent group-hover:text-accent"
                            >
                              ▶
                            </span>
                            <span className="truncate text-[11px] font-medium text-text group-hover:text-accent">
                              {isInserting ? 'Uploading…' : item.name}
                            </span>
                          </div>
                          <p className="mt-1.5 truncate text-[10px] text-text-muted">
                            {ageLabel} · {item.folderName}
                          </p>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Stacked field editors */}
        {selectedNoteType && (
          <div className="space-y-3">
            {selectedNoteType.fields.map((fieldName) => (
              <FieldEditor
                key={`${selectedNoteType.id}:${fieldName}`}
                userId={userId}
                fieldName={fieldName}
                value={fieldValues[fieldName] ?? ''}
                resetKey={resetKey}
                mediaRevision={mediaRevision}
                onChange={(nextHtml) => handleFieldChange(fieldName, nextHtml)}
                onNotify={onNotify}
                onFocusField={() => setActiveFieldName(fieldName)}
                onPastedMediaTags={handlePastedMediaTags}
                onRegisterInserter={handleRegisterInserter}
              />
            ))}
          </div>
        )}

        {/* Tags */}
        {selectedNoteType && (
          <div className="scroll-mt-28 scroll-mb-24 space-y-1.5 rounded-md border border-border bg-surface p-3.5">
            <label
              htmlFor="note-editor-tags"
              className="block text-xs font-medium text-text-muted"
            >
              Tags (space-separated)
            </label>
            <input
              id="note-editor-tags"
              type="text"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder="e.g. jlpt-n3 grammar"
              className="min-h-[44px] w-full scroll-mt-28 scroll-mb-24 rounded-md border border-border bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
            />
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-md border border-stamp/40 bg-stamp/5 px-4 py-3 text-sm text-stamp"
          >
            {error}
          </div>
        )}
      </form>

      {/* Unsaved Changes Confirmation Dialog */}
      {showDiscardConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="note-editor-discard-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowDiscardConfirm(false)
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <div className="w-full max-w-sm rounded-md border border-border bg-surface p-5 text-text">
            <h2
              id="note-editor-discard-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Discard changes?
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-text-muted">
              You have unsaved edits in this note. If you leave now, your
              changes will be lost.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDiscardConfirm(false)}
                className="min-h-[42px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
              >
                Keep editing
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowDiscardConfirm(false)
                  if (isEditing) {
                    onCancelEdit()
                  } else {
                    setFieldValues({})
                    setTagsText('')
                    setResetKey((prev) => prev + 1)
                    onGoToDecks()
                  }
                }}
                className="min-h-[42px] rounded-md bg-stamp px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
              >
                Discard
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
