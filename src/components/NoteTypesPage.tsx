import { useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  createNoteType,
  DEFAULT_BASIC_NOTE_TYPE,
  updateNoteType,
} from '../lib/db'
import {
  deleteNoteType,
  getNoteTypeDeleteImpact,
  type NoteTypeDeleteImpact,
} from '../lib/deleteService'
import { formatFriendlyError } from '../lib/errors'
import {
  ACCEPTED_FONT_EXTENSIONS,
  deleteUserFont,
  updateUserFontFamily,
  uploadUserFont,
} from '../lib/fonts'
import type { NoteType, UserFont } from '../types/kioku'
import { CodeEditor } from './CodeEditor'

type EditorTab = 'fields' | 'templates' | 'css'

interface NoteTypesPageProps {
  userId: string
  noteTypes: NoteType[]
  userFonts: UserFont[]
  loading: boolean
  onRefreshNoteTypes: () => Promise<void>
  onRefreshDecks: () => Promise<void>
  onRefreshFonts: () => Promise<void>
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
  userFonts,
  loading,
  onRefreshNoteTypes,
  onRefreshDecks,
  onRefreshFonts,
  onNotify,
}: NoteTypesPageProps) {
  const [selectedId, setSelectedId] = useState<string | 'new' | null>(null)
  const [draftOverride, setDraftOverride] = useState<DraftNoteType | null>(null)
  const [editorTab, setEditorTab] = useState<EditorTab>('fields')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [loadingDeleteImpact, setLoadingDeleteImpact] = useState(false)
  const [deleteImpact, setDeleteImpact] = useState<NoteTypeDeleteImpact | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Custom Fonts panel state
  const fontInputRef = useRef<HTMLInputElement>(null)
  const [uploadingFont, setUploadingFont] = useState(false)
  const [fontError, setFontError] = useState<string | null>(null)
  const [familyDrafts, setFamilyDrafts] = useState<Record<string, string>>({})
  const [savingFontId, setSavingFontId] = useState<string | null>(null)
  const [confirmDeleteFontId, setConfirmDeleteFontId] = useState<string | null>(null)
  const [deletingFontId, setDeletingFontId] = useState<string | null>(null)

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
    setDeleteImpact(null)
    setError(null)
  }

  function startNewNoteType() {
    setSelectedId('new')
    setDraftOverride(createEmptyDraft())
    setEditorTab('fields')
    setConfirmDelete(false)
    setDeleteImpact(null)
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
            className="mt-5 min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 sm:min-h-[38px]"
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

                  <CodeEditor
                    label="Front Template"
                    language="html"
                    value={currentDraft.front_template}
                    defaultHeight={260}
                    placeholder="{{Front}}"
                    onChange={(nextValue) =>
                      updateDraft((draft) => ({
                        ...draft,
                        front_template: nextValue,
                      }))
                    }
                  />

                  <CodeEditor
                    label="Back Template"
                    language="html"
                    value={currentDraft.back_template}
                    defaultHeight={260}
                    placeholder={'{{FrontSide}}\n<hr id="answer">\n{{Back}}'}
                    onChange={(nextValue) =>
                      updateDraft((draft) => ({
                        ...draft,
                        back_template: nextValue,
                      }))
                    }
                  />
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
                        {deleteImpact && (deleteImpact.noteCount > 0 || deleteImpact.cardCount > 0)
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
                  className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px]"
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
