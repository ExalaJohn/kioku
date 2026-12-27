import { useState, type FormEvent } from 'react'
import {
  createNoteType,
  DEFAULT_BASIC_NOTE_TYPE,
  deleteNoteType,
  updateNoteType,
} from '../lib/db'
import { formatFriendlyError } from '../lib/errors'
import type { NoteType } from '../types/kioku'

type EditorTab = 'fields' | 'templates' | 'css'

interface NoteTypesPageProps {
  userId: string
  noteTypes: NoteType[]
  loading: boolean
  onRefreshNoteTypes: () => Promise<void>
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

interface DraftNoteType {
  id: string | null
  name: string
  fields: string[]
  front_template: string
  back_template: string
  css: string
}

const EDITOR_TABS: ReadonlyArray<{ id: EditorTab; label: string }> = [
  { id: 'fields', label: 'Fields' },
  { id: 'templates', label: 'Templates' },
  { id: 'css', label: 'Styling (CSS)' },
]

function createEmptyDraft(): DraftNoteType {
  return {
    id: null,
    name: '',
    fields: ['Front', 'Back'],
    front_template: '{{Front}}',
    back_template: '{{FrontSide}}\n<hr id="answer">\n{{Back}}',
    css: DEFAULT_BASIC_NOTE_TYPE.css,
  }
}

function noteTypeToDraft(noteType: NoteType): DraftNoteType {
  return {
    id: noteType.id,
    name: noteType.name,
    fields: noteType.fields.length > 0 ? [...noteType.fields] : ['Front'],
    front_template: noteType.front_template,
    back_template: noteType.back_template,
    css: noteType.css,
  }
}

export function NoteTypesPage({
  userId,
  noteTypes,
  loading,
  onRefreshNoteTypes,
  onNotify,
}: NoteTypesPageProps) {
  const [selectedId, setSelectedId] = useState<string | 'new' | null>(null)
  const [draftOverride, setDraftOverride] = useState<DraftNoteType | null>(null)
  const [editorTab, setEditorTab] = useState<EditorTab>('fields')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isCreatingNew = selectedId === 'new'
  const activeNoteType = isCreatingNew
    ? null
    : (noteTypes.find((nt) => nt.id === selectedId) ?? noteTypes[0] ?? null)

  const currentDraft: DraftNoteType | null = isCreatingNew
    ? (draftOverride?.id === null ? draftOverride : createEmptyDraft())
    : activeNoteType
      ? (draftOverride?.id === activeNoteType.id
          ? draftOverride
          : noteTypeToDraft(activeNoteType))
      : null

  const isDirty =
    isCreatingNew ||
    (draftOverride !== null &&
      activeNoteType !== null &&
      draftOverride.id === activeNoteType.id)

  function selectExisting(noteTypeId: string) {
    setSelectedId(noteTypeId)
    setDraftOverride(null)
    setConfirmDelete(false)
    setError(null)
  }

  function startNewNoteType() {
    setSelectedId('new')
    setDraftOverride(createEmptyDraft())
    setEditorTab('fields')
    setConfirmDelete(false)
    setError(null)
  }

  function updateDraft(updater: (draft: DraftNoteType) => DraftNoteType) {
    if (!currentDraft) return
    setDraftOverride(updater(currentDraft))
    setError(null)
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
    if (!currentDraft) return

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

    setSaving(true)
    try {
      const payload = {
        name: trimmedName,
        fields: cleanedFields,
        front_template: currentDraft.front_template,
        back_template: currentDraft.back_template,
        css: currentDraft.css,
      }

      if (currentDraft.id) {
        await updateNoteType(userId, currentDraft.id, payload)
        await onRefreshNoteTypes()
        setDraftOverride(null)
        onNotify(`Saved "${trimmedName}"`)
      } else {
        const created = await createNoteType(userId, payload)
        await onRefreshNoteTypes()
        setSelectedId(created.id)
        setDraftOverride(null)
        onNotify(`Created "${trimmedName}"`)
      }
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to save Note Type.'))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!currentDraft?.id) return
    setError(null)
    setDeleting(true)
    try {
      const deletedName = currentDraft.name
      await deleteNoteType(userId, currentDraft.id)
      await onRefreshNoteTypes()
      setSelectedId(null)
      setDraftOverride(null)
      setConfirmDelete(false)
      onNotify(`Deleted "${deletedName}"`, 'info')
    } catch (err: unknown) {
      setError(
        formatFriendlyError(
          err,
          'This Note Type cannot be deleted while existing notes still use it.',
        ),
      )
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  const validFieldNames = currentDraft
    ? currentDraft.fields.map((f) => f.trim()).filter(Boolean)
    : []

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
          onClick={startNewNoteType}
          className="min-h-[44px] shrink-0 rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text transition-colors hover:bg-surface-subtle sm:min-h-[38px]"
        >
          + New Note Type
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
            onClick={startNewNoteType}
            className="mt-5 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px] dark:text-[#141413]"
          >
            + New Note Type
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
              const isSelected = !isCreatingNew && activeNoteType?.id === nt.id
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
                  {nt.name}
                  <span className="ml-2 text-xs text-text-muted">
                    {nt.fields.length}
                  </span>
                </button>
              )
            })}

            {isCreatingNew && (
              <span className="inline-flex min-h-[40px] items-center rounded-md border border-accent bg-surface px-3.5 text-sm font-medium text-accent sm:min-h-[36px]">
                {currentDraft.name.trim() || 'New Note Type'}
              </span>
            )}
          </div>

          {/* 3-tab configuration card */}
          <form
            onSubmit={handleSave}
            className="overflow-hidden rounded-md border border-border bg-surface"
          >
            {/* Tab Bar: Fields | Templates | Styling (CSS) */}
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
                  <div>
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
                        updateDraft((draft) => ({ ...draft, name: e.target.value }))
                      }
                      placeholder="e.g. Basic, Vocabulary, Kanji"
                      className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none sm:min-h-[38px]"
                    />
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

              {/* TAB 2: TEMPLATES (FRONT / BACK) */}
              {editorTab === 'templates' && (
                <div className="space-y-4">
                  {validFieldNames.length > 0 && (
                    <div>
                      <p className="mb-1.5 text-xs text-text-muted">
                        Available placeholders:
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {validFieldNames.map((name) => (
                          <code
                            key={name}
                            className="rounded-xs border border-border bg-surface-subtle px-2 py-0.5 font-mono text-xs text-text"
                          >
                            {`{{${name}}}`}
                          </code>
                        ))}
                        <code className="rounded-xs border border-border bg-surface-subtle px-2 py-0.5 font-mono text-xs text-text-muted">
                          {'{{FrontSide}}'}
                        </code>
                      </div>
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="nt-front-template"
                      className="mb-1.5 block text-xs font-medium text-text-muted"
                    >
                      Front HTML Template
                    </label>
                    <textarea
                      id="nt-front-template"
                      rows={5}
                      spellCheck={false}
                      value={currentDraft.front_template}
                      onChange={(e) =>
                        updateDraft((draft) => ({
                          ...draft,
                          front_template: e.target.value,
                        }))
                      }
                      className="w-full rounded-md border border-border bg-surface-subtle px-3.5 py-2.5 font-mono text-xs leading-relaxed text-text focus:border-accent focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="nt-back-template"
                      className="mb-1.5 block text-xs font-medium text-text-muted"
                    >
                      Back HTML Template
                    </label>
                    <textarea
                      id="nt-back-template"
                      rows={6}
                      spellCheck={false}
                      value={currentDraft.back_template}
                      onChange={(e) =>
                        updateDraft((draft) => ({
                          ...draft,
                          back_template: e.target.value,
                        }))
                      }
                      className="w-full rounded-md border border-border bg-surface-subtle px-3.5 py-2.5 font-mono text-xs leading-relaxed text-text focus:border-accent focus:outline-none"
                    />
                  </div>
                </div>
              )}

              {/* TAB 3: STYLING (CSS) */}
              {editorTab === 'css' && (
                <div>
                  <label
                    htmlFor="nt-css"
                    className="mb-1.5 block text-xs font-medium text-text-muted"
                  >
                    Card Styling (CSS)
                  </label>
                  <p className="mb-3 text-xs text-text-muted">
                    Applied inside the sandboxed card view during study sessions.
                  </p>
                  <textarea
                    id="nt-css"
                    rows={11}
                    spellCheck={false}
                    value={currentDraft.css}
                    onChange={(e) =>
                      updateDraft((draft) => ({ ...draft, css: e.target.value }))
                    }
                    className="w-full rounded-md border border-border bg-surface-subtle px-3.5 py-2.5 font-mono text-xs leading-relaxed text-text focus:border-accent focus:outline-none"
                  />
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
                      <span className="text-text">Delete this Note Type?</span>
                      <button
                        type="button"
                        disabled={deleting}
                        onClick={handleDelete}
                        className="min-h-[36px] rounded-md bg-stamp px-3 font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {deleting ? 'Deleting…' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(false)}
                        className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 font-medium text-text-muted hover:text-text"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      className="min-h-[40px] rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:text-stamp sm:min-h-[36px]"
                    >
                      Delete Note Type
                    </button>
                  )
                )}
              </div>

              <div className="flex items-center gap-2">
                {isDirty && (
                  <button
                    type="button"
                    onClick={() => {
                      if (isCreatingNew) {
                        setSelectedId(noteTypes[0]?.id ?? null)
                      }
                      setDraftOverride(null)
                      setError(null)
                    }}
                    className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text sm:min-h-[38px]"
                  >
                    {isCreatingNew ? 'Cancel' : 'Reset'}
                  </button>
                )}

                <button
                  type="submit"
                  disabled={saving}
                  className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px] dark:text-[#141413]"
                >
                  {saving
                    ? 'Saving…'
                    : isCreatingNew
                      ? 'Create Note Type'
                      : 'Save Changes'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </section>
  )
}
