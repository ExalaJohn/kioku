import { useState, type FormEvent } from 'react'
import {
  createNoteType,
  DEFAULT_BASIC_NOTE_TYPE,
  deleteNoteType,
  updateNoteType,
} from '../lib/db'
import type { NoteType } from '../types/kioku'

interface NoteTypesPageProps {
  userId: string
  noteTypes: NoteType[]
  loading: boolean
  onRefreshNoteTypes: () => Promise<void>
}

interface DraftNoteType {
  id: string | null
  name: string
  fields: string[]
  front_template: string
  back_template: string
  css: string
}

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

export function NoteTypesPage({
  userId,
  noteTypes,
  loading,
  onRefreshNoteTypes,
}: NoteTypesPageProps) {
  const [draft, setDraft] = useState<DraftNoteType | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedMessage, setSavedMessage] = useState<string | null>(null)

  function openNewForm() {
    setError(null)
    setSavedMessage(null)
    setConfirmDelete(false)
    setDraft(createEmptyDraft())
  }

  function openEditForm(noteType: NoteType) {
    setError(null)
    setSavedMessage(null)
    setConfirmDelete(false)
    setDraft({
      id: noteType.id,
      name: noteType.name,
      fields: noteType.fields.length > 0 ? [...noteType.fields] : ['Front'],
      front_template: noteType.front_template,
      back_template: noteType.back_template,
      css: noteType.css,
    })
  }

  function updateFieldName(index: number, value: string) {
    setDraft((prev) => {
      if (!prev) return prev
      const nextFields = [...prev.fields]
      nextFields[index] = value
      return { ...prev, fields: nextFields }
    })
  }

  function addField() {
    setDraft((prev) => {
      if (!prev) return prev
      return { ...prev, fields: [...prev.fields, `Field ${prev.fields.length + 1}`] }
    })
  }

  function removeField(index: number) {
    setDraft((prev) => {
      if (!prev || prev.fields.length <= 1) return prev
      return {
        ...prev,
        fields: prev.fields.filter((_, idx) => idx !== index),
      }
    })
  }

  function moveField(index: number, direction: -1 | 1) {
    setDraft((prev) => {
      if (!prev) return prev
      const targetIndex = index + direction
      if (targetIndex < 0 || targetIndex >= prev.fields.length) return prev
      const nextFields = [...prev.fields]
      const current = nextFields[index]
      nextFields[index] = nextFields[targetIndex]
      nextFields[targetIndex] = current
      return { ...prev, fields: nextFields }
    })
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft) return

    setError(null)
    setSavedMessage(null)

    const trimmedName = draft.name.trim()
    if (!trimmedName) {
      setError('Note Type name is required.')
      return
    }

    const cleanedFields = draft.fields.map((field) => field.trim())
    if (cleanedFields.length === 0 || cleanedFields.some((field) => field.length === 0)) {
      setError('Every field must have a non-empty name.')
      return
    }

    const seen = new Set<string>()
    for (const field of cleanedFields) {
      const normalized = field.toLowerCase()
      if (seen.has(normalized)) {
        setError(`Duplicate field name: "${field}". Field names must be unique.`)
        return
      }
      seen.add(normalized)
    }

    setSaving(true)
    try {
      const payload = {
        name: trimmedName,
        fields: cleanedFields,
        front_template: draft.front_template,
        back_template: draft.back_template,
        css: draft.css,
      }

      if (draft.id) {
        await updateNoteType(userId, draft.id, payload)
        setSavedMessage(`Updated "${trimmedName}".`)
      } else {
        await createNoteType(userId, payload)
        setSavedMessage(`Created "${trimmedName}".`)
      }

      await onRefreshNoteTypes()
      setDraft(null)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save Note Type.')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!draft?.id) return
    setError(null)
    setDeleting(true)
    try {
      await deleteNoteType(userId, draft.id)
      await onRefreshNoteTypes()
      setDraft(null)
      setSavedMessage('Note Type deleted.')
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not delete Note Type (it may still be used by existing notes).',
      )
    } finally {
      setDeleting(false)
      setConfirmDelete(false)
    }
  }

  if (draft) {
    const validFieldNames = draft.fields.map((f) => f.trim()).filter(Boolean)

    return (
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              setDraft(null)
              setError(null)
            }}
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
          >
            ← Note Types
          </button>
          <h2 className="text-base font-bold text-slate-900">
            {draft.id ? 'Edit Note Type' : 'New Note Type'}
          </h2>
        </div>

        <form onSubmit={handleSave} className="space-y-4">
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs space-y-4">
            <div>
              <label
                htmlFor="nt-name"
                className="mb-1.5 block text-sm font-semibold text-slate-700"
              >
                Name
              </label>
              <input
                id="nt-name"
                type="text"
                required
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="e.g. Basic, Vocabulary, Cloze"
                className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
            </div>

            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-700">Fields</span>
                <button
                  type="button"
                  onClick={addField}
                  className="rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
                >
                  + Add Field
                </button>
              </div>

              <div className="space-y-2">
                {draft.fields.map((field, index) => (
                  <div key={index} className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={field}
                      onChange={(e) => updateFieldName(index, e.target.value)}
                      placeholder={`Field ${index + 1}`}
                      aria-label={`Field ${index + 1} name`}
                      className="min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => moveField(index, -1)}
                      title="Move up"
                      className="rounded-lg border border-slate-200 px-2 py-2 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-35"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={index === draft.fields.length - 1}
                      onClick={() => moveField(index, 1)}
                      title="Move down"
                      className="rounded-lg border border-slate-200 px-2 py-2 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-35"
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      disabled={draft.fields.length <= 1}
                      onClick={() => removeField(index)}
                      title="Remove field"
                      className="rounded-lg border border-red-200 px-2.5 py-2 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-35"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs space-y-4">
            {validFieldNames.length > 0 && (
              <div>
                <p className="mb-1.5 text-xs font-medium text-slate-500">
                  Available field placeholders:
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {validFieldNames.map((name) => (
                    <code
                      key={name}
                      className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-700"
                    >
                      {`{{${name}}}`}
                    </code>
                  ))}
                  <code className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-500">
                    {'{{FrontSide}}'}
                  </code>
                </div>
              </div>
            )}

            <div>
              <label
                htmlFor="nt-front-template"
                className="mb-1.5 block text-sm font-semibold text-slate-700"
              >
                Front HTML Template
              </label>
              <textarea
                id="nt-front-template"
                rows={4}
                spellCheck={false}
                value={draft.front_template}
                onChange={(e) => setDraft({ ...draft, front_template: e.target.value })}
                className="w-full rounded-xl border border-slate-300 bg-slate-950 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-slate-100 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="nt-back-template"
                className="mb-1.5 block text-sm font-semibold text-slate-700"
              >
                Back HTML Template
              </label>
              <textarea
                id="nt-back-template"
                rows={5}
                spellCheck={false}
                value={draft.back_template}
                onChange={(e) => setDraft({ ...draft, back_template: e.target.value })}
                className="w-full rounded-xl border border-slate-300 bg-slate-950 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-slate-100 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="nt-css"
                className="mb-1.5 block text-sm font-semibold text-slate-700"
              >
                Styling (CSS)
              </label>
              <textarea
                id="nt-css"
                rows={6}
                spellCheck={false}
                value={draft.css}
                onChange={(e) => setDraft({ ...draft, css: e.target.value })}
                className="w-full rounded-xl border border-slate-300 bg-slate-950 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-slate-100 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            {draft.id && noteTypes.length > 1 ? (
              confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={handleDelete}
                    className="rounded-xl bg-red-600 px-3 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-60"
                  >
                    {deleting ? 'Deleting…' : 'Confirm Delete'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="rounded-xl px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50"
                >
                  Delete Note Type
                </button>
              )
            ) : (
              <span />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setDraft(null)
                  setError(null)
                }}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {saving ? 'Saving…' : 'Save Note Type'}
              </button>
            </div>
          </div>
        </form>
      </section>
    )
  }

  return (
    <section className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-900">Note Types</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Define custom fields, Front/Back HTML templates, and card CSS.
          </p>
        </div>

        <button
          type="button"
          onClick={openNewForm}
          className="shrink-0 rounded-xl bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700"
        >
          + New Type
        </button>
      </div>

      {savedMessage && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
        >
          {savedMessage}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading note types…
        </div>
      ) : noteTypes.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
          No note types found. Create one above to get started.
        </div>
      ) : (
        <ul className="space-y-3">
          {noteTypes.map((noteType) => (
            <li
              key={noteType.id}
              className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h3 className="text-base font-semibold text-slate-900">
                    {noteType.name}
                  </h3>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {noteType.fields.map((field) => (
                      <span
                        key={field}
                        className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600"
                      >
                        {field}
                      </span>
                    ))}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => openEditForm(noteType)}
                  className="shrink-0 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
                >
                  Edit
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
