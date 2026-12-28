import { useEffect, useState } from 'react'
import {
  SEPARATOR_LABELS,
  serializeAnkiText,
  slugifyFilename,
  type SeparatorId,
} from '../lib/ankiText'
import { fetchExportableNotes, fetchNoteTypeIdsInScope } from '../lib/db'
import {
  formatHierarchicalDeckOptionLabel,
  getHierarchicalDeckOptions,
} from '../lib/deckTree'
import { formatFriendlyError } from '../lib/errors'
import type { DeckWithCounts, NoteType } from '../types/kioku'

interface ExportModalProps {
  userId: string
  decks: DeckWithCounts[]
  noteTypes: NoteType[]
  onClose: () => void
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

const EXPORT_SEPARATORS: ReadonlyArray<SeparatorId> = ['tab', 'comma', 'semicolon']

export function ExportModal({
  userId,
  decks,
  noteTypes,
  onClose,
  onNotify,
}: ExportModalProps) {
  const [scopeDeckId, setScopeDeckId] = useState<string | 'all'>('all')
  const [scopeState, setScopeState] = useState<{
    scopeKey: string
    noteTypeIds: string[]
    error: string | null
  } | null>(null)
  const [selectedNoteTypeId, setSelectedNoteTypeId] = useState<string>('')
  const [separator, setSeparator] = useState<SeparatorId>('tab')
  const [includeHeaders, setIncludeHeaders] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  const loadingScope = scopeState?.scopeKey !== scopeDeckId
  const availableNoteTypes = filterNoteTypesInScope(noteTypes, scopeState, scopeDeckId)
  const scopeError =
    scopeState?.scopeKey === scopeDeckId ? scopeState.error : null

  const effectiveNoteTypeId = availableNoteTypes.some(
    (nt) => nt.id === selectedNoteTypeId,
  )
    ? selectedNoteTypeId
    : (availableNoteTypes[0]?.id ?? '')

  const selectedNoteType =
    availableNoteTypes.find((nt) => nt.id === effectiveNoteTypeId) ?? null

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !exporting) {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [exporting, onClose])

  useEffect(() => {
    let cancelled = false

    fetchNoteTypeIdsInScope(userId, scopeDeckId, decks)
      .then((ids) => {
        if (!cancelled) {
          setScopeState({ scopeKey: scopeDeckId, noteTypeIds: ids, error: null })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setScopeState({
            scopeKey: scopeDeckId,
            noteTypeIds: [],
            error: formatFriendlyError(
              err,
              'Unable to check note types in this deck.',
            ),
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [userId, scopeDeckId, decks])

  async function handleExport() {
    if (!selectedNoteType) return
    setExportError(null)
    setExporting(true)

    try {
      const notes = await fetchExportableNotes(
        userId,
        scopeDeckId,
        selectedNoteType.id,
        decks,
      )

      if (notes.length === 0) {
        setExportError('No notes found to export for this selection.')
        return
      }

      const rows = notes.map((note) =>
        selectedNoteType.fields.map((fieldName) => note.fields[fieldName] ?? ''),
      )

      const content = serializeAnkiText({
        separator,
        includeHeaders,
        noteTypeName: selectedNoteType.name,
        fieldNames: selectedNoteType.fields,
        rows,
      })

      const selectedDeck =
        scopeDeckId === 'all'
          ? null
          : (decks.find((d) => d.id === scopeDeckId) ?? null)
      const slug = selectedDeck
        ? slugifyFilename(selectedDeck.name)
        : 'all-decks'
      const extension = separator === 'comma' ? 'csv' : 'txt'
      const downloadName = `kioku-${slug}.${extension}`

      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = downloadName
      document.body.appendChild(anchor)
      anchor.click()
      document.body.removeChild(anchor)
      URL.revokeObjectURL(url)

      onNotify(
        `Exported ${notes.length} ${notes.length === 1 ? 'note' : 'notes'} to ${downloadName}`,
      )
      onClose()
    } catch (err: unknown) {
      setExportError(formatFriendlyError(err, 'Unable to export notes.'))
    } finally {
      setExporting(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && !exporting) {
          onClose()
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-4"
    >
      <div className="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-md border border-border bg-surface text-text">
        <div className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
          <div className="flex items-baseline gap-2">
            <h2
              id="export-modal-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Export Plain Text
            </h2>
            <span className="text-xs text-text-muted">Anki format</span>
          </div>
          <button
            type="button"
            disabled={exporting}
            onClick={onClose}
            aria-label="Close export modal"
            className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-lg text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-40"
          >
            ×
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto p-4 sm:p-5">
          <div>
            <label
              htmlFor="export-scope"
              className="mb-1.5 block text-xs font-medium text-text-muted"
            >
              Scope
            </label>
            <select
              id="export-scope"
              value={scopeDeckId}
              onChange={(e) => {
                setScopeDeckId(e.target.value)
                setExportError(null)
              }}
              className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
            >
              <option value="all">All Decks</option>
              {getHierarchicalDeckOptions(decks).map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {formatHierarchicalDeckOptionLabel(opt)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="export-notetype"
              className="mb-1.5 block text-xs font-medium text-text-muted"
            >
              Note Type
            </label>
            {loadingScope ? (
              <div className="min-h-[38px] rounded-md border border-border bg-bg px-3 py-2 text-xs text-text-muted">
                Checking available note types…
              </div>
            ) : availableNoteTypes.length === 0 ? (
              <div className="rounded-md border border-border bg-bg px-3 py-2.5 text-xs text-text-muted">
                No notes found in this scope yet.
              </div>
            ) : (
              <select
                id="export-notetype"
                value={effectiveNoteTypeId}
                onChange={(e) => {
                  setSelectedNoteTypeId(e.target.value)
                  setExportError(null)
                }}
                className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
              >
                {availableNoteTypes.map((nt) => (
                  <option key={nt.id} value={nt.id}>
                    {nt.name} ({nt.fields.join(', ')})
                  </option>
                ))}
              </select>
            )}
          </div>

          <div>
            <label
              htmlFor="export-separator"
              className="mb-1.5 block text-xs font-medium text-text-muted"
            >
              Field Separator
            </label>
            <select
              id="export-separator"
              value={separator}
              onChange={(e) => setSeparator(e.target.value as SeparatorId)}
              className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text focus:border-accent focus:outline-none sm:min-h-[38px]"
            >
              {EXPORT_SEPARATORS.map((sep) => (
                <option key={sep} value={sep}>
                  {SEPARATOR_LABELS[sep]} ({sep === 'comma' ? '.csv' : '.txt'})
                </option>
              ))}
            </select>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-text">
            <input
              type="checkbox"
              checked={includeHeaders}
              onChange={(e) => setIncludeHeaders(e.target.checked)}
              className="h-4 w-4 accent-accent"
            />
            <span>Include Anki headers (#separator, #html, #columns)</span>
          </label>

          {(scopeError || exportError) && (
            <div
              role="alert"
              className="rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
            >
              {exportError ?? scopeError}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-subtle/30 px-4 py-3 sm:px-5">
          <button
            type="button"
            disabled={exporting}
            onClick={onClose}
            className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50 sm:min-h-[38px]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={exporting || loadingScope || !selectedNoteType}
            onClick={() => void handleExport()}
            className="min-h-[44px] rounded-md bg-accent px-5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[38px]"
          >
            {exporting ? 'Exporting…' : 'Export'}
          </button>
        </div>
      </div>
    </div>
  )
}

function filterNoteTypesInScope(
  noteTypes: NoteType[],
  scopeState: { scopeKey: string; noteTypeIds: string[]; error: string | null } | null,
  scopeDeckId: string | 'all',
): NoteType[] {
  if (!scopeState || scopeState.scopeKey !== scopeDeckId) {
    return []
  }
  const idSet = new Set(scopeState.noteTypeIds)
  return noteTypes.filter((nt) => idSet.has(nt.id))
}
