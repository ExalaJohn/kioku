import DOMPurify from 'dompurify'
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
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

const IMPORT_SEPARATORS: ReadonlyArray<SeparatorId> = [
  'tab',
  'comma',
  'semicolon',
  'pipe',
]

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

  const [fileName, setFileName] = useState<string | null>(null)
  const [rawText, setRawText] = useState<string | null>(null)
  const [separator, setSeparator] = useState<SeparatorId>('tab')
  const [selectedDeckId, setSelectedDeckId] = useState<string>(decks[0]?.id ?? '')
  const [selectedNoteTypeId, setSelectedNoteTypeId] = useState<string>(
    noteTypes[0]?.id ?? '',
  )
  const [allowHtml, setAllowHtml] = useState(true)
  const [duplicatePolicy, setDuplicatePolicy] = useState<DuplicatePolicy>('skip')
  const [columnMapping, setColumnMapping] = useState<Record<number, string>>({})

  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ImportNotesResult | null>(null)

  const effectiveDeckId = decks.some((d) => d.id === selectedDeckId)
    ? selectedDeckId
    : (decks[0]?.id ?? '')
  const effectiveNoteTypeId = noteTypes.some((nt) => nt.id === selectedNoteTypeId)
    ? selectedNoteTypeId
    : (noteTypes[0]?.id ?? '')

  const selectedNoteType =
    noteTypes.find((nt) => nt.id === effectiveNoteTypeId) ?? null

  const parsed: ParsedAnkiText | null = useMemo(() => {
    if (rawText === null) return null
    return parseAnkiText(rawText, separator)
  }, [rawText, separator])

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

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setError(null)
    setResult(null)

    try {
      const text = await file.text()
      const initialParsed = parseAnkiText(text)
      const detectedSep: SeparatorId = IMPORT_SEPARATORS.includes(
        initialParsed.separator,
      )
        ? initialParsed.separator
        : 'tab'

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
      if (initialParsed.headers.notetype) {
        const targetNtLower = initialParsed.headers.notetype.trim().toLowerCase()
        const matchedNt = noteTypes.find(
          (nt) => nt.name.trim().toLowerCase() === targetNtLower,
        )
        if (matchedNt) {
          nextNoteType = matchedNt
        }
      }

      const finalParsed = parseAnkiText(text, detectedSep)

      setFileName(file.name)
      setRawText(text)
      setSeparator(detectedSep)
      setSelectedDeckId(nextDeckId)
      if (nextNoteType) {
        setSelectedNoteTypeId(nextNoteType.id)
      }
      setAllowHtml(initialParsed.headers.html ?? true)
      setColumnMapping(computeDefaultMapping(finalParsed, nextNoteType))
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to read the selected file.'))
    }
  }

  function handleSeparatorChange(nextSep: SeparatorId) {
    setSeparator(nextSep)
    setResult(null)
    if (rawText !== null) {
      const reparsed = parseAnkiText(rawText, nextSep)
      setColumnMapping(computeDefaultMapping(reparsed, selectedNoteType))
    }
  }

  function handleNoteTypeChange(nextNoteTypeId: string) {
    setSelectedNoteTypeId(nextNoteTypeId)
    setResult(null)
    const nextNt = noteTypes.find((nt) => nt.id === nextNoteTypeId) ?? null
    if (parsed) {
      setColumnMapping(computeDefaultMapping(parsed, nextNt))
    }
  }

  async function handleRunImport() {
    if (!parsed || !selectedNoteType) return
    setError(null)
    setResult(null)

    if (!effectiveDeckId) {
      setError('Create and select a Target Deck before importing.')
      return
    }

    const activeMappings = Object.entries(columnMapping).filter(
      ([, fieldName]) => fieldName.length > 0,
    )
    if (activeMappings.length === 0) {
      setError('Map at least one column to a Note Type field.')
      return
    }

    if (parsed.rows.length === 0) {
      setError('This file contains no importable rows.')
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
          record[fieldName] = prepareImportedFieldValue(rawCell, allowHtml)
        }
        return record
      })

      const summary = await importNotesBatch({
        userId,
        deckId: effectiveDeckId,
        noteType: selectedNoteType,
        mappedRows,
        duplicatePolicy,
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
        Object.values(columnMapping).includes(field),
      )
    : []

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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-4"
    >
      <div className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-md border border-border bg-surface text-text">
        {/* Modal header */}
        <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
          <div className="flex items-baseline gap-2">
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
            className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-lg text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-4 sm:p-5">
          {decks.length === 0 ? (
            <div className="rounded-md border border-border bg-bg p-5 text-center text-sm text-text-muted">
              Create at least one deck before importing notes.
            </div>
          ) : (
            <>
              {/* 1. File Picker */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-bg p-3.5">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-text">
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
                          onChange={(e) => {
                            setSelectedDeckId(e.target.value)
                            setResult(null)
                          }}
                          className="min-h-[40px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none"
                        >
                          {decks.map((deck) => (
                            <option key={deck.id} value={deck.id}>
                              {deck.name}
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
                          className="min-h-[40px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none"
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
                          value={separator}
                          onChange={(e) =>
                            handleSeparatorChange(e.target.value as SeparatorId)
                          }
                          className="min-h-[40px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none"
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
                          className="min-h-[40px] w-full rounded-md border border-border bg-surface px-2.5 text-sm text-text focus:border-accent focus:outline-none"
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
                        checked={allowHtml}
                        onChange={(e) => {
                          setAllowHtml(e.target.checked)
                          setResult(null)
                        }}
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
                                value={columnMapping[colIdx] ?? ''}
                                onChange={(e) => {
                                  setColumnMapping((prev) => ({
                                    ...prev,
                                    [colIdx]: e.target.value,
                                  }))
                                  setResult(null)
                                }}
                                className="min-h-[38px] w-full shrink-0 rounded-md border border-border bg-surface px-2.5 text-xs text-text focus:border-accent focus:outline-none sm:w-48"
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
                        No data rows found in this file.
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
                                  const matchedEntry = Object.entries(columnMapping).find(
                                    ([, target]) => target === fieldName,
                                  )
                                  const rawVal = matchedEntry
                                    ? (row[Number(matchedEntry[0])] ?? '')
                                    : ''
                                  return (
                                    <td
                                      key={fieldName}
                                      className="max-w-[200px] truncate px-3 py-2 text-text"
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
        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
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
                !parsed ||
                parsed.rows.length === 0 ||
                mappedFieldsOrder.length === 0
              }
              onClick={() => void handleRunImport()}
              className="min-h-[44px] rounded-md bg-accent px-5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[38px]"
            >
              {importing ? 'Importing…' : `Import ${parsed?.rows.length ?? 0} Rows`}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
