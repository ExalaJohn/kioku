import DOMPurify from 'dompurify'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react'
import {
  parseAnkiText,
  prepareImportedFieldValue,
  SEPARATOR_LABELS,
  type ParsedAnkiText,
  type SeparatorId,
} from '../lib/ankiText'
import {
  importNotesBatch,
  type DuplicatePolicy,
  type ImportNotesResult,
} from '../lib/db'
import {
  formatHierarchicalDeckOptionLabel,
  getHierarchicalDeckOptions,
} from '../lib/deckTree'
import { formatFriendlyError } from '../lib/errors'
import type { DeckWithCounts, NoteType } from '../types/kioku'

interface ImportModalProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  onClose: () => void
  onImported: () => Promise<void>
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

type ImportSource = 'file' | 'paste'

interface SourceParseState {
  rawText: string | null
  separator: SeparatorId
  allowHtml: boolean
  columnMapping: Record<number, string>
}

interface ManualOverrides {
  separator: boolean
  allowHtml: boolean
  deck: boolean
  noteType: boolean
  columnMapping: boolean
}

const IMPORT_SOURCE_STORAGE_KEY = 'kioku-import-source'
const PASTE_DEBOUNCE_MS = 250

const IMPORT_SEPARATORS: ReadonlyArray<SeparatorId> = [
  'tab',
  'comma',
  'semicolon',
  'pipe',
]

const PASTE_PLACEHOLDER = `#separator:tab
#html:true
Front\tBack
猫\tcat

Or without headers:
Field1;Field2`

function createInitialSourceState(): SourceParseState {
  return {
    rawText: null,
    separator: 'tab',
    allowHtml: true,
    columnMapping: {},
  }
}

function createInitialOverrides(): ManualOverrides {
  return {
    separator: false,
    allowHtml: false,
    deck: false,
    noteType: false,
    columnMapping: false,
  }
}

function readSavedImportSource(): ImportSource {
  try {
    const saved = window.localStorage.getItem(IMPORT_SOURCE_STORAGE_KEY)
    if (saved === 'file' || saved === 'paste') {
      return saved
    }
  } catch {
    // Ignore storage access errors
  }
  return 'file'
}

function saveImportSource(source: ImportSource): void {
  try {
    window.localStorage.setItem(IMPORT_SOURCE_STORAGE_KEY, source)
  } catch {
    // Ignore storage access errors
  }
}

function resolveSupportedSeparator(detected: SeparatorId): SeparatorId {
  return IMPORT_SEPARATORS.includes(detected) ? detected : 'tab'
}

function computeDefaultMapping(
  parsed: ParsedAnkiText,
  noteType: NoteType | null,
): Record<number, string> {
  const mapping: Record<number, string> = {}
  if (!noteType || parsed.columnCount === 0) return mapping

  const fields = noteType.fields
  const fieldByLower = new Map(fields.map((f) => [f.toLowerCase(), f]))
  const usedFields = new Set<string>()

  // First pass: match `#columns:` header names when present
  if (parsed.headers.columns && parsed.headers.columns.length > 0) {
    for (let i = 0; i < parsed.columnCount; i += 1) {
      const colName = (parsed.headers.columns[i] ?? '').trim().toLowerCase()
      const matched = colName ? fieldByLower.get(colName) : undefined
      if (matched && !usedFields.has(matched)) {
        mapping[i] = matched
        usedFields.add(matched)
      }
    }
  }

  // Second pass: map remaining columns in order to unused fields
  let nextFieldIdx = 0
  for (let i = 0; i < parsed.columnCount; i += 1) {
    if (mapping[i]) continue
    while (nextFieldIdx < fields.length && usedFields.has(fields[nextFieldIdx])) {
      nextFieldIdx += 1
    }
    if (nextFieldIdx < fields.length) {
      mapping[i] = fields[nextFieldIdx]
      usedFields.add(fields[nextFieldIdx])
      nextFieldIdx += 1
    } else {
      mapping[i] = ''
    }
  }

  return mapping
}

function reconcileManualMapping(
  existingMapping: Record<number, string>,
  columnCount: number,
  noteType: NoteType | null,
): Record<number, string> {
  const validFields = new Set(noteType?.fields ?? [])
  const nextMapping: Record<number, string> = {}
  for (let i = 0; i < columnCount; i += 1) {
    const existing = existingMapping[i] ?? ''
    nextMapping[i] = validFields.has(existing) ? existing : ''
  }
  return nextMapping
}

function toPlainPreview(raw: string): string {
  const stripped = DOMPurify.sanitize(raw, { ALLOWED_TAGS: [] })
  const text = stripped.replace(/\s+/g, ' ').trim()
  if (text.length <= 64) return text
  return `${text.slice(0, 64)}…`
}

export function ImportModal({
  userId,
  decks,
  noteTypes,
  onClose,
  onImported,
  onNotify,
}: ImportModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const [inputSource, setInputSource] = useState<ImportSource>(readSavedImportSource)
  const [fileName, setFileName] = useState<string | null>(null)
  const [fileState, setFileState] = useState<SourceParseState>(createInitialSourceState)

  const [pastedText, setPastedText] = useState<string>('')
  const [debouncedPastedText, setDebouncedPastedText] = useState<string>('')
  const [pasteState, setPasteState] = useState<SourceParseState>(
    createInitialSourceState,
  )
  const [readingClipboard, setReadingClipboard] = useState(false)

  const [selectedDeckId, setSelectedDeckId] = useState<string>(decks[0]?.id ?? '')
  const [selectedNoteTypeId, setSelectedNoteTypeId] = useState<string>(
    noteTypes[0]?.id ?? '',
  )
  const [duplicatePolicy, setDuplicatePolicy] = useState<DuplicatePolicy>('skip')

  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ImportNotesResult | null>(null)

  const pasteOverridesRef = useRef<ManualOverrides>(createInitialOverrides())
  const lastAppliedPasteRef = useRef<string>('')

  const effectiveDeckId = decks.some((d) => d.id === selectedDeckId)
    ? selectedDeckId
    : (decks[0]?.id ?? '')
  const effectiveNoteTypeId = noteTypes.some((nt) => nt.id === selectedNoteTypeId)
    ? selectedNoteTypeId
    : (noteTypes[0]?.id ?? '')

  const selectedNoteType =
    noteTypes.find((nt) => nt.id === effectiveNoteTypeId) ?? null

  const activeState = inputSource === 'file' ? fileState : pasteState
  const isPasteParsing =
    inputSource === 'paste' && pastedText !== debouncedPastedText

  const latestRef = useRef({
    decks,
    noteTypes,
    effectiveDeckId,
    selectedNoteType,
    pasteState,
  })

  useEffect(() => {
    latestRef.current = {
      decks,
      noteTypes,
      effectiveDeckId,
      selectedNoteType,
      pasteState,
    }
  }, [decks, noteTypes, effectiveDeckId, selectedNoteType, pasteState])

  const parsed: ParsedAnkiText | null = useMemo(() => {
    if (activeState.rawText === null) return null
    return parseAnkiText(activeState.rawText, activeState.separator)
  }, [activeState.rawText, activeState.separator])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !importing) {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [importing, onClose])

  const applyPastedText = useCallback((text: string, isFreshPaste: boolean) => {
    lastAppliedPasteRef.current = text
    setDebouncedPastedText(text)
    setResult(null)

    if (text.trim().length === 0) {
      pasteOverridesRef.current = createInitialOverrides()
      setPasteState(createInitialSourceState())
      return
    }

    if (isFreshPaste) {
      pasteOverridesRef.current = createInitialOverrides()
    }

    const {
      decks: currentDecks,
      noteTypes: currentNoteTypes,
      selectedNoteType: currentNoteType,
      pasteState: currentPasteState,
    } = latestRef.current
    const overrides = pasteOverridesRef.current

    const initialParsed = parseAnkiText(text)

    const nextSeparator: SeparatorId = overrides.separator
      ? currentPasteState.separator
      : resolveSupportedSeparator(initialParsed.separator)

    const nextAllowHtml = overrides.allowHtml
      ? currentPasteState.allowHtml
      : (initialParsed.headers.html ?? true)

    if (!overrides.deck && initialParsed.headers.deck) {
      const targetDeckLower = initialParsed.headers.deck.trim().toLowerCase()
      const matchedDeck = currentDecks.find(
        (d) => d.name.trim().toLowerCase() === targetDeckLower,
      )
      if (matchedDeck) {
        setSelectedDeckId(matchedDeck.id)
      }
    }

    let nextNoteType = currentNoteType
    let noteTypeChangedByHeader = false
    if (!overrides.noteType && initialParsed.headers.notetype) {
      const targetNtLower = initialParsed.headers.notetype.trim().toLowerCase()
      const matchedNt = currentNoteTypes.find(
        (nt) => nt.name.trim().toLowerCase() === targetNtLower,
      )
      if (matchedNt) {
        noteTypeChangedByHeader = matchedNt.id !== currentNoteType?.id
        nextNoteType = matchedNt
        setSelectedNoteTypeId(matchedNt.id)
      }
    }

    const finalParsed = parseAnkiText(text, nextSeparator)
    const nextMapping =
      overrides.columnMapping && !noteTypeChangedByHeader
        ? reconcileManualMapping(
            currentPasteState.columnMapping,
            finalParsed.columnCount,
            nextNoteType,
          )
        : computeDefaultMapping(finalParsed, nextNoteType)

    setPasteState({
      rawText: text,
      separator: nextSeparator,
      allowHtml: nextAllowHtml,
      columnMapping: nextMapping,
    })

    if (noteTypeChangedByHeader && nextNoteType) {
      setFileState((prev) => {
        if (prev.rawText === null) return prev
        const reparsedFile = parseAnkiText(prev.rawText, prev.separator)
        return {
          ...prev,
          columnMapping: computeDefaultMapping(reparsedFile, nextNoteType),
        }
      })
    }
  }, [])

  useEffect(() => {
    if (pastedText === lastAppliedPasteRef.current) {
      return
    }

    const timer = window.setTimeout(() => {
      applyPastedText(pastedText, false)
    }, PASTE_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
    }
  }, [pastedText, applyPastedText])

  function handleSourceChange(nextSource: ImportSource) {
    if (importing || nextSource === inputSource) return
    setInputSource(nextSource)
    saveImportSource(nextSource)
    setError(null)
    setResult(null)
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setError(null)
    setResult(null)

    try {
      const text = await file.text()
      const initialParsed = parseAnkiText(text)
      const detectedSep = resolveSupportedSeparator(initialParsed.separator)

      // Auto-select Deck if `#deck:` header matches an existing deck name
      let nextDeckId = effectiveDeckId
      if (initialParsed.headers.deck) {
        const targetDeckLower = initialParsed.headers.deck.trim().toLowerCase()
        const matchedDeck = decks.find(
          (d) => d.name.trim().toLowerCase() === targetDeckLower,
        )
        if (matchedDeck) {
          nextDeckId = matchedDeck.id
        }
      }

      // Auto-select Note Type if `#notetype:` header matches an existing Note Type
      let nextNoteType = selectedNoteType
      let noteTypeChanged = false
      if (initialParsed.headers.notetype) {
        const targetNtLower = initialParsed.headers.notetype.trim().toLowerCase()
        const matchedNt = noteTypes.find(
          (nt) => nt.name.trim().toLowerCase() === targetNtLower,
        )
        if (matchedNt) {
          noteTypeChanged = matchedNt.id !== selectedNoteType?.id
          nextNoteType = matchedNt
        }
      }

      const finalParsed = parseAnkiText(text, detectedSep)

      setFileName(file.name)
      setSelectedDeckId(nextDeckId)
      if (nextNoteType) {
        setSelectedNoteTypeId(nextNoteType.id)
      }
      setFileState({
        rawText: text,
        separator: detectedSep,
        allowHtml: initialParsed.headers.html ?? true,
        columnMapping: computeDefaultMapping(finalParsed, nextNoteType),
      })

      if (noteTypeChanged && nextNoteType) {
        pasteOverridesRef.current.columnMapping = false
        setPasteState((prev) => {
          if (prev.rawText === null) return prev
          const reparsedPaste = parseAnkiText(prev.rawText, prev.separator)
          return {
            ...prev,
            columnMapping: computeDefaultMapping(reparsedPaste, nextNoteType),
          }
        })
      }
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to read the selected file.'))
    }
  }

  async function handlePasteFromClipboard() {
    if (importing || readingClipboard) return
    setError(null)
    setResult(null)

    if (!navigator.clipboard?.readText) {
      setError(
        'Clipboard access is unavailable in this browser. Paste directly into the box below.',
      )
      textareaRef.current?.focus()
      return
    }

    setReadingClipboard(true)
    try {
      const clipText = await navigator.clipboard.readText()
      if (clipText.trim().length === 0) {
        setError('Clipboard is empty.')
        return
      }
      const isFresh = clipText !== lastAppliedPasteRef.current
      setPastedText(clipText)
      applyPastedText(clipText, isFresh)
    } catch (err: unknown) {
      if (
        err instanceof DOMException &&
        (err.name === 'NotAllowedError' || err.name === 'SecurityError')
      ) {
        setError(
          'Clipboard permission was denied. Paste directly into the box below with Ctrl+V or Cmd+V.',
        )
      } else {
        setError(
          formatFriendlyError(
            err,
            'Unable to read from the clipboard. Paste directly into the box below.',
          ),
        )
      }
      textareaRef.current?.focus()
    } finally {
      setReadingClipboard(false)
    }
  }

  function handleClearPaste() {
    if (importing) return
    setError(null)
    setResult(null)
    setPastedText('')
    applyPastedText('', true)
    textareaRef.current?.focus()
  }

  function handleDeckChange(nextDeckId: string) {
    setSelectedDeckId(nextDeckId)
    pasteOverridesRef.current.deck = true
    setResult(null)
  }

  function handleNoteTypeChange(nextNoteTypeId: string) {
    setSelectedNoteTypeId(nextNoteTypeId)
    pasteOverridesRef.current.noteType = true
    pasteOverridesRef.current.columnMapping = false
    setResult(null)

    const nextNt = noteTypes.find((nt) => nt.id === nextNoteTypeId) ?? null
    setFileState((prev) => {
      if (prev.rawText === null) return prev
      const reparsed = parseAnkiText(prev.rawText, prev.separator)
      return {
        ...prev,
        columnMapping: computeDefaultMapping(reparsed, nextNt),
      }
    })
    setPasteState((prev) => {
      if (prev.rawText === null) return prev
      const reparsed = parseAnkiText(prev.rawText, prev.separator)
      return {
        ...prev,
        columnMapping: computeDefaultMapping(reparsed, nextNt),
      }
    })
  }

  function handleSeparatorChange(nextSep: SeparatorId) {
    setResult(null)

    const updateSource = (prev: SourceParseState): SourceParseState => {
      if (prev.rawText === null) {
        return { ...prev, separator: nextSep }
      }
      const reparsed = parseAnkiText(prev.rawText, nextSep)
      return {
        ...prev,
        separator: nextSep,
        columnMapping: computeDefaultMapping(reparsed, selectedNoteType),
      }
    }

    if (inputSource === 'file') {
      setFileState(updateSource)
    } else {
      pasteOverridesRef.current.separator = true
      pasteOverridesRef.current.columnMapping = false
      setPasteState(updateSource)
    }
  }

  function handleAllowHtmlChange(nextAllowHtml: boolean) {
    setResult(null)
    if (inputSource === 'file') {
      setFileState((prev) => ({ ...prev, allowHtml: nextAllowHtml }))
    } else {
      pasteOverridesRef.current.allowHtml = true
      setPasteState((prev) => ({ ...prev, allowHtml: nextAllowHtml }))
    }
  }

  function handleColumnMappingChange(colIdx: number, fieldName: string) {
    setResult(null)
    if (inputSource === 'file') {
      setFileState((prev) => ({
        ...prev,
        columnMapping: { ...prev.columnMapping, [colIdx]: fieldName },
      }))
    } else {
      pasteOverridesRef.current.columnMapping = true
      setPasteState((prev) => ({
        ...prev,
        columnMapping: { ...prev.columnMapping, [colIdx]: fieldName },
      }))
    }
  }

  async function handleRunImport() {
    if (!parsed || !selectedNoteType || isPasteParsing) return
    setError(null)
    setResult(null)

    if (!effectiveDeckId) {
      setError('Create and select a Target Deck before importing.')
      return
    }

    const activeMappings = Object.entries(activeState.columnMapping).filter(
      ([, fieldName]) => fieldName.length > 0,
    )
    if (activeMappings.length === 0) {
      setError('Map at least one column to a Note Type field.')
      return
    }

    if (parsed.rows.length === 0) {
      setError(
        inputSource === 'file'
          ? 'This file contains no importable rows.'
          : 'The pasted text contains no importable rows.',
      )
      return
    }

    setImporting(true)
    try {
      const mappedRows: Record<string, string>[] = parsed.rows.map((row) => {
        const record: Record<string, string> = {}
        for (const fieldName of selectedNoteType.fields) {
          record[fieldName] = ''
        }
        for (const [colIdxStr, fieldName] of activeMappings) {
          const colIdx = Number(colIdxStr)
          const rawCell = row[colIdx] ?? ''
          record[fieldName] = prepareImportedFieldValue(
            rawCell,
            activeState.allowHtml,
          )
        }
        return record
      })

      const summary = await importNotesBatch({
        userId,
        deckId: effectiveDeckId,
        noteType: selectedNoteType,
        mappedRows,
        duplicatePolicy,
        allDecks: decks,
      })

      setResult(summary)
      await onImported()
      onNotify(
        `Imported: ${summary.added} added · ${summary.updated} updated · ${summary.skipped} skipped`,
      )
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to complete import.'))
    } finally {
      setImporting(false)
    }
  }

  const previewRows = parsed ? parsed.rows.slice(0, 3) : []
  const mappedFieldsOrder = selectedNoteType
    ? selectedNoteType.fields.filter((field) =>
        Object.values(activeState.columnMapping).includes(field),
      )
    : []

  const pasteStatusText =
    pastedText.trim().length === 0
      ? 'Tab, comma, semicolon, or pipe-separated rows with optional # headers'
      : isPasteParsing
        ? 'Parsing…'
        : parsed
          ? `${parsed.rows.length} ${parsed.rows.length === 1 ? 'row' : 'rows'} · ${parsed.columnCount} ${parsed.columnCount === 1 ? 'column' : 'columns'} detected`
          : 'No rows detected'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-modal-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && !importing) {
          onClose()
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-2.5 sm:p-4"
    >
      <div className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-md border border-border bg-surface text-text">
        {/* Modal header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-3 sm:px-5">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h2
              id="import-modal-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Import Plain Text
            </h2>
            <span className="text-xs text-text-muted">.txt / .tsv / .csv</span>
          </div>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            aria-label="Close import modal"
            className="inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-md text-lg text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-40 sm:min-h-[36px] sm:min-w-[36px]"
          >
            ×
          </button>
        </div>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3.5 sm:space-y-5 sm:p-5">
          {decks.length === 0 ? (
            <div className="rounded-md border border-border bg-bg p-5 text-center text-sm text-text-muted">
              Create at least one deck before importing notes.
            </div>
          ) : (
            <>
              {/* 0. Input Source Segmented Control */}
              <div
                role="tablist"
                aria-label="Import source"
                className="grid grid-cols-2 gap-1 rounded-md border border-border bg-bg p-1"
              >
                <button
                  type="button"
                  role="tab"
                  id="import-tab-file"
                  aria-selected={inputSource === 'file'}
                  aria-controls="import-panel-file"
                  disabled={importing}
                  onClick={() => handleSourceChange('file')}
                  className={`min-h-[40px] rounded-[4px] border px-3 text-xs font-medium transition-colors disabled:opacity-50 sm:min-h-[34px] ${
                    inputSource === 'file'
                      ? 'border-border bg-surface text-text'
                      : 'border-transparent text-text-muted hover:text-text'
                  }`}
                >
                  Upload File
                </button>
                <button
                  type="button"
                  role="tab"
                  id="import-tab-paste"
                  aria-selected={inputSource === 'paste'}
                  aria-controls="import-panel-paste"
                  disabled={importing}
                  onClick={() => handleSourceChange('paste')}
                  className={`min-h-[40px] rounded-[4px] border px-3 text-xs font-medium transition-colors disabled:opacity-50 sm:min-h-[34px] ${
                    inputSource === 'paste'
                      ? 'border-border bg-surface text-text'
                      : 'border-transparent text-text-muted hover:text-text'
                  }`}
                >
                  Paste Text
                </button>
              </div>

              {/* 1. Input Source Area */}
              {inputSource === 'file' ? (
                <div
                  role="tabpanel"
                  id="import-panel-file"
                  aria-labelledby="import-tab-file"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-bg p-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-text">
                      {fileName ?? 'Choose an Anki text, TSV, or CSV file'}
                    </p>
                    <p className="mt-0.5 text-[11px] text-text-muted">
                      {parsed
                        ? `${parsed.rows.length} ${parsed.rows.length === 1 ? 'row' : 'rows'} · ${parsed.columnCount} ${parsed.columnCount === 1 ? 'column' : 'columns'} detected`
                        : 'UTF-8 plain text with optional #separator, #html, #notetype, #deck, #columns headers'}
                    </p>
                  </div>

                  <div>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".txt,.tsv,.csv,text/plain,text/tab-separated-values,text/csv"
                      onChange={handleFileChange}
                      className="sr-only"
                      aria-label="Choose text file to import"
                    />
                    <button
                      type="button"
                      disabled={importing}
                      onClick={() => fileInputRef.current?.click()}
                      className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50 sm:min-h-[36px]"
                    >
                      {fileName ? 'Change File' : 'Choose File'}
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  role="tabpanel"
                  id="import-panel-paste"
                  aria-labelledby="import-tab-paste"
                  className="space-y-2.5 rounded-md border border-border bg-bg p-3.5"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <label
                        htmlFor="import-paste-textarea"
                        className="block text-xs font-medium text-text"
                      >
                        Raw Anki Text
                      </label>
                      <p className="mt-0.5 text-[11px] text-text-muted">
                        {pasteStatusText}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={importing || readingClipboard}
                        onClick={() => void handlePasteFromClipboard()}
                        className="min-h-[44px] rounded-md border border-border bg-surface px-3 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-50 sm:min-h-[32px]"
                      >
                        {readingClipboard ? 'Reading…' : 'Paste from Clipboard'}
                      </button>
                      <button
                        type="button"
                        disabled={importing || pastedText.length === 0}
                        onClick={handleClearPaste}
                        className="min-h-[44px] rounded-md border border-border bg-surface px-3 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[32px]"
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  <textarea
                    ref={textareaRef}
                    id="import-paste-textarea"
                    value={pastedText}
                    disabled={importing}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder={PASTE_PLACEHOLDER}
                    onChange={(event) => {
                      setPastedText(event.target.value)
                      setError(null)
                      setResult(null)
                    }}
                    className="min-h-[160px] w-full resize-none rounded-md border border-border bg-surface p-3 font-mono text-sm leading-relaxed text-text placeholder:text-text-muted/70 focus:border-accent focus:outline-none disabled:opacity-60 sm:min-h-[200px] sm:resize-y"
                  />
                </div>
              )}

              {parsed && (
                <>
                  {/* 2. Import Options */}
                  <div className="space-y-3 rounded-md border border-border bg-bg p-3.5">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="import-deck"
                          className="mb-1 block text-[11px] font-medium text-text-muted uppercase"
                        >
                          Target Deck
                        </label>
                        <select
                          id="import-deck"
                          value={effectiveDeckId}
                          onChange={(e) => handleDeckChange(e.target.value)}
                          className="min-h-[44px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[40px]"
                        >
                          {getHierarchicalDeckOptions(decks).map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {formatHierarchicalDeckOptionLabel(opt)}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor="import-notetype"
                          className="mb-1 block text-[11px] font-medium text-text-muted uppercase"
                        >
                          Note Type
                        </label>
                        <select
                          id="import-notetype"
                          value={effectiveNoteTypeId}
                          onChange={(e) => handleNoteTypeChange(e.target.value)}
                          className="min-h-[44px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[40px]"
                        >
                          {noteTypes.map((nt) => (
                            <option key={nt.id} value={nt.id}>
                              {nt.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor="import-separator"
                          className="mb-1 block text-[11px] font-medium text-text-muted uppercase"
                        >
                          Field Separator
                        </label>
                        <select
                          id="import-separator"
                          value={activeState.separator}
                          onChange={(e) =>
                            handleSeparatorChange(e.target.value as SeparatorId)
                          }
                          className="min-h-[44px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[40px]"
                        >
                          {IMPORT_SEPARATORS.map((sep) => (
                            <option key={sep} value={sep}>
                              {SEPARATOR_LABELS[sep]}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor="import-duplicates"
                          className="mb-1 block text-[11px] font-medium text-text-muted uppercase"
                        >
                          Duplicates ({selectedNoteType?.fields[0] ?? 'First field'})
                        </label>
                        <select
                          id="import-duplicates"
                          value={duplicatePolicy}
                          onChange={(e) => {
                            setDuplicatePolicy(e.target.value as DuplicatePolicy)
                            setResult(null)
                          }}
                          className="min-h-[44px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[40px]"
                        >
                          <option value="skip">Skip existing notes</option>
                          <option value="update">Update existing notes</option>
                          <option value="allow">Import anyway</option>
                        </select>
                      </div>
                    </div>

                    <label className="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-text">
                      <input
                        type="checkbox"
                        checked={activeState.allowHtml}
                        onChange={(e) => handleAllowHtmlChange(e.target.checked)}
                        className="h-4 w-4 accent-accent"
                      />
                      <span>Allow HTML in fields (sanitized with DOMPurify)</span>
                    </label>
                  </div>

                  {/* 3. Field Mapping */}
                  {parsed.columnCount > 0 && selectedNoteType && (
                    <div className="space-y-2">
                      <h3 className="text-xs font-semibold tracking-wide text-text-muted uppercase">
                        Field Mapping
                      </h3>
                      <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-bg">
                        {parsed.columns.map((colLabel, colIdx) => {
                          const sampleRaw = parsed.rows[0]?.[colIdx] ?? ''
                          const sampleText = toPlainPreview(sampleRaw)
                          return (
                            <div
                              key={colIdx}
                              className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div className="min-w-0 flex-1">
                                <p className="text-xs font-medium text-text">
                                  {colLabel}
                                </p>
                                <p className="truncate text-[11px] text-text-muted">
                                  {sampleText || '(Empty in row 1)'}
                                </p>
                              </div>

                              <select
                                aria-label={`Map ${colLabel} to field`}
                                value={activeState.columnMapping[colIdx] ?? ''}
                                onChange={(e) =>
                                  handleColumnMappingChange(colIdx, e.target.value)
                                }
                                className="min-h-[44px] w-full shrink-0 rounded-md border border-border bg-surface px-2.5 text-xs text-text focus:border-accent focus:outline-none sm:min-h-[38px] sm:w-48"
                              >
                                <option value="">(Ignore)</option>
                                {selectedNoteType.fields.map((fieldName) => (
                                  <option key={fieldName} value={fieldName}>
                                    {fieldName}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {/* 4. Compact 3-Row Preview */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold tracking-wide text-text-muted uppercase">
                        Preview (First {previewRows.length} of {parsed.rows.length})
                      </h3>
                    </div>

                    {previewRows.length === 0 ? (
                      <div className="rounded-md border border-border bg-bg p-4 text-center text-xs text-text-muted">
                        {inputSource === 'file'
                          ? 'No data rows found in this file.'
                          : 'No data rows found in the pasted text.'}
                      </div>
                    ) : mappedFieldsOrder.length === 0 ? (
                      <div className="rounded-md border border-border bg-bg p-4 text-center text-xs text-text-muted">
                        Select at least one field mapping above to preview rows.
                      </div>
                    ) : (
                      <div className="overflow-x-auto rounded-md border border-border bg-bg">
                        <table className="w-full border-collapse text-left text-xs">
                          <thead>
                            <tr className="border-b border-border bg-surface-subtle/60">
                              {mappedFieldsOrder.map((fieldName) => (
                                <th
                                  key={fieldName}
                                  className="px-3 py-2 font-medium text-text-muted"
                                >
                                  {fieldName}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {previewRows.map((row, rowIdx) => (
                              <tr key={rowIdx}>
                                {mappedFieldsOrder.map((fieldName) => {
                                  const matchedEntry = Object.entries(
                                    activeState.columnMapping,
                                  ).find(([, target]) => target === fieldName)
                                  const rawVal = matchedEntry
                                    ? (row[Number(matchedEntry[0])] ?? '')
                                    : ''
                                  return (
                                    <td
                                      key={fieldName}
                                      className="max-w-[160px] truncate px-3 py-2 text-text sm:max-w-[200px]"
                                    >
                                      {toPlainPreview(rawVal) || (
                                        <span className="italic text-text-muted">
                                          (Empty)
                                        </span>
                                      )}
                                    </td>
                                  )
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )}

              {error && (
                <div
                  role="alert"
                  className="rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
                >
                  {error}
                </div>
              )}

              {result && (
                <div
                  role="status"
                  className="rounded-md border border-rating-good/40 bg-rating-good/5 px-3.5 py-2.5 text-sm font-medium text-rating-good"
                >
                  Added: {result.added} · Updated: {result.updated} · Skipped:{' '}
                  {result.skipped}
                </div>
              )}
            </>
          )}
        </div>

        {/* Modal footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-surface-subtle/30 px-3.5 py-3 sm:px-5">
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50 sm:min-h-[38px]"
          >
            {result ? 'Done' : 'Cancel'}
          </button>
          {decks.length > 0 && (
            <button
              type="button"
              disabled={
                importing ||
                isPasteParsing ||
                !parsed ||
                parsed.rows.length === 0 ||
                mappedFieldsOrder.length === 0
              }
              onClick={() => void handleRunImport()}
              className="min-h-[44px] rounded-md bg-accent px-5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[38px]"
            >
              {importing
                ? 'Importing…'
                : isPasteParsing
                  ? 'Parsing…'
                  : `Import ${parsed?.rows.length ?? 0} Rows`}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
