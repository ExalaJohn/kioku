import { DriveReauthError } from './driveBackup'
import { evictDriveFontBuffer } from './fontCss'
import {
  deleteMediaFile,
  extractMediaReferences,
  type MediaKind,
} from './mediaStore'
import { supabase } from './supabase'

const PAGE_SIZE = 1000
const DELETE_CONCURRENCY = 3
const EXTERNAL_OR_INLINE_URL = /^(?:https?:|data:|blob:|\/\/|#)/i
const CSS_URL_REGEX = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi

export interface AuditNoteRow {
  id: string
  fields: Record<string, unknown> | null
}

export interface AuditNoteTypeRow {
  id: string
  name: string
  front_template: string | null
  back_template: string | null
  templates?: unknown
  css: string | null
}

export interface AuditUserFontRow {
  id: string
  file_name: string
  drive_file_id: string | null
}

export interface AuditUserMediaRow {
  id: string
  filename: string
  drive_file_id: string
  mime_type: string | null
  size_bytes: number | null
  kind: string | null
  created_at: string | null
}

export interface UnusedMediaItem {
  id: string
  filename: string
  drive_file_id: string
  mime_type: string
  size_bytes: number
  kind: MediaKind
  created_at: string
}

export interface MissingMediaItem {
  filename: string
  kind: 'image' | 'audio' | 'other'
  noteIds: string[]
  noteTypeNames: string[]
}

export interface MediaCheckReport {
  unused: UnusedMediaItem[]
  totalUnusedBytes: number
  missing: MissingMediaItem[]
  totals: {
    mediaCount: number
    totalBytes: number
    notesScanned: number
    noteTypesScanned: number
  }
}

export interface DeleteUnusedMediaResult {
  deletedIds: string[]
  failed: Array<{ filename: string; error: string }>
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

function normalizeCandidateNames(raw: string, includeUnderscoreVariant = false): string[] {
  const decodedHtml = decodeBasicHtmlEntities(raw).trim()
  if (!decodedHtml) return []

  const withoutQuery = decodedHtml.split(/[?#]/)[0]
  const rawBase = (withoutQuery.split(/[/\\]/).pop() ?? withoutQuery).trim()
  const decodedBase = safeDecodeUri(rawBase).trim()

  const candidates = new Set<string>()
  const addVariants = (name: string) => {
    if (!name) return
    const nfc = name.normalize('NFC')
    candidates.add(nfc)
    if (includeUnderscoreVariant) {
      if (nfc.startsWith('_')) {
        candidates.add(nfc.slice(1))
      } else {
        candidates.add(`_${nfc}`)
      }
    }
  }

  addVariants(rawBase)
  addVariants(decodedBase)
  return Array.from(candidates)
}

function extractCssUrlReferences(css: string): string[] {
  if (!css) return []
  const results: string[] = []
  CSS_URL_REGEX.lastIndex = 0
  let match = CSS_URL_REGEX.exec(css)
  while (match !== null) {
    const target = (match[2] ?? '').trim()
    if (target && !EXTERNAL_OR_INLINE_URL.test(target)) {
      results.push(target)
    }
    match = CSS_URL_REGEX.exec(css)
  }
  return results
}

function normalizeKind(raw: string | null): MediaKind {
  if (raw === 'audio' || raw === 'font') return raw
  return 'image'
}

/**
 * Pure audit computation so pagination/fetch and audit logic remain cleanly separated
 * and directly testable.
 */
export function buildMediaCheckReportFromData(input: {
  notes: readonly AuditNoteRow[]
  noteTypes: readonly AuditNoteTypeRow[]
  userFonts: readonly AuditUserFontRow[]
  userMedia: readonly AuditUserMediaRow[]
}): MediaCheckReport {
  const { notes, noteTypes, userFonts, userMedia } = input

  // Index user_media by exact NFC name and lowercase NFC fallback
  const mediaByNfc = new Map<string, AuditUserMediaRow[]>()
  const mediaByLowerNfc = new Map<string, AuditUserMediaRow[]>()

  for (const row of userMedia) {
    const names = normalizeCandidateNames(row.filename)
    for (const name of names) {
      const exactList = mediaByNfc.get(name) ?? []
      exactList.push(row)
      mediaByNfc.set(name, exactList)

      const lower = name.toLowerCase()
      const lowerList = mediaByLowerNfc.get(lower) ?? []
      lowerList.push(row)
      mediaByLowerNfc.set(lower, lowerList)
    }
  }

  // Protect ALL user_fonts by BOTH drive_file_id AND normalized file_name
  const protectedDriveFileIds = new Set<string>()
  const protectedFontNamesLower = new Set<string>()

  for (const font of userFonts) {
    if (font.drive_file_id) {
      protectedDriveFileIds.add(font.drive_file_id)
    }
    for (const variant of normalizeCandidateNames(font.file_name, true)) {
      protectedFontNamesLower.add(variant.toLowerCase())
    }
  }

  const usedMediaIds = new Set<string>()
  for (const row of userMedia) {
    if (protectedDriveFileIds.has(row.drive_file_id)) {
      usedMediaIds.add(row.id)
      continue
    }
    const rowVariants = normalizeCandidateNames(row.filename, false)
    if (rowVariants.some((v) => protectedFontNamesLower.has(v.toLowerCase()))) {
      usedMediaIds.add(row.id)
    }
  }

  const missingByKey = new Map<
    string,
    {
      filename: string
      kind: 'image' | 'audio' | 'other'
      noteIds: Set<string>
      noteTypeNames: Set<string>
    }
  >()

  function recordReference(
    rawFilename: string,
    kind: 'image' | 'audio' | 'other',
    source: { noteId?: string; noteTypeName?: string },
    allowUnderscoreVariant = false,
  ) {
    const candidates = normalizeCandidateNames(rawFilename, allowUnderscoreVariant)
    if (candidates.length === 0) return

    let matchedAny = false
    for (const candidate of candidates) {
      const exactMatches = mediaByNfc.get(candidate)
      if (exactMatches && exactMatches.length > 0) {
        for (const m of exactMatches) usedMediaIds.add(m.id)
        matchedAny = true
      }
    }

    if (!matchedAny) {
      for (const candidate of candidates) {
        const lowerMatches = mediaByLowerNfc.get(candidate.toLowerCase())
        if (lowerMatches && lowerMatches.length > 0) {
          for (const m of lowerMatches) usedMediaIds.add(m.id)
          matchedAny = true
        }
      }
    }

    if (matchedAny) return

    // Legacy Supabase Storage fonts referenced via CSS url(...) are valid and not missing
    if (
      allowUnderscoreVariant &&
      candidates.some((c) => protectedFontNamesLower.has(c.toLowerCase()))
    ) {
      return
    }

    const displayFilename = candidates[0]
    const missingKey = displayFilename.toLowerCase()
    let entry = missingByKey.get(missingKey)
    if (!entry) {
      entry = {
        filename: displayFilename,
        kind,
        noteIds: new Set<string>(),
        noteTypeNames: new Set<string>(),
      }
      missingByKey.set(missingKey, entry)
    } else if (entry.kind === 'other' && kind !== 'other') {
      entry.kind = kind
    }

    if (source.noteId) {
      entry.noteIds.add(source.noteId)
    }
    if (source.noteTypeName) {
      entry.noteTypeNames.add(source.noteTypeName)
    }
  }

  // 1. Scan every field value of every note
  for (const note of notes) {
    const fields = note.fields
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) continue
    for (const val of Object.values(fields)) {
      if (typeof val !== 'string' || !val) continue
      for (const ref of extractMediaReferences(val)) {
        recordReference(ref.filename, ref.kind, { noteId: note.id }, false)
      }
    }
  }

  // 2. Scan every Note Type's templates (qfmt/afmt), legacy front/back_template, and css
  for (const nt of noteTypes) {
    const templateStrings: Array<string | null> = [
      nt.front_template,
      nt.back_template,
    ]
    if (Array.isArray(nt.templates)) {
      for (const item of nt.templates) {
        if (item && typeof item === 'object') {
          const rec = item as { qfmt?: unknown; afmt?: unknown }
          if (typeof rec.qfmt === 'string') templateStrings.push(rec.qfmt)
          if (typeof rec.afmt === 'string') templateStrings.push(rec.afmt)
        }
      }
    }
    for (const tpl of templateStrings) {
      if (!tpl) continue
      for (const ref of extractMediaReferences(tpl)) {
        recordReference(ref.filename, ref.kind, { noteTypeName: nt.name }, false)
      }
    }

    if (nt.css) {
      for (const ref of extractMediaReferences(nt.css)) {
        recordReference(ref.filename, ref.kind, { noteTypeName: nt.name }, false)
      }
      for (const cssTarget of extractCssUrlReferences(nt.css)) {
        recordReference(cssTarget, 'other', { noteTypeName: nt.name }, true)
      }
    }
  }

  const unused: UnusedMediaItem[] = []
  let totalBytes = 0
  let totalUnusedBytes = 0

  for (const row of userMedia) {
    const size = typeof row.size_bytes === 'number' && row.size_bytes > 0 ? row.size_bytes : 0
    totalBytes += size
    if (!usedMediaIds.has(row.id)) {
      totalUnusedBytes += size
      unused.push({
        id: row.id,
        filename: row.filename,
        drive_file_id: row.drive_file_id,
        mime_type: row.mime_type || 'application/octet-stream',
        size_bytes: size,
        kind: normalizeKind(row.kind),
        created_at: row.created_at ?? '',
      })
    }
  }

  unused.sort((a, b) => b.size_bytes - a.size_bytes)

  const missing: MissingMediaItem[] = Array.from(missingByKey.values())
    .map((entry) => ({
      filename: entry.filename,
      kind: entry.kind,
      noteIds: Array.from(entry.noteIds),
      noteTypeNames: Array.from(entry.noteTypeNames),
    }))
    .sort((a, b) => {
      const refsA = a.noteIds.length + a.noteTypeNames.length
      const refsB = b.noteIds.length + b.noteTypeNames.length
      if (refsB !== refsA) return refsB - refsA
      return a.filename.localeCompare(b.filename)
    })

  return {
    unused,
    totalUnusedBytes,
    missing,
    totals: {
      mediaCount: userMedia.length,
      totalBytes,
      notesScanned: notes.length,
      noteTypesScanned: noteTypes.length,
    },
  }
}

async function fetchAllUserPages<T>(
  table: string,
  columns: string,
  userId: string,
): Promise<T[]> {
  const rows: T[] = []
  let offset = 0

  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (error) {
      throw new Error(`Failed scanning ${table}: ${error.message}`)
    }

    const batch = (data ?? []) as T[]
    rows.push(...batch)

    if (batch.length < PAGE_SIZE) {
      break
    }
    offset += PAGE_SIZE
  }

  return rows
}

/**
 * Audits all notes, note types, custom fonts, and tracked Drive media for a user
 * using complete paginated fetches (aborts if any page errors so "unused" is never
 * computed from a partial scan).
 */
export async function runMediaCheck(userId: string): Promise<MediaCheckReport> {
  const [notes, noteTypes, userFonts, userMedia] = await Promise.all([
    fetchAllUserPages<AuditNoteRow>('notes', 'id, fields', userId),
    fetchAllUserPages<AuditNoteTypeRow>(
      'note_types',
      'id, name, front_template, back_template, templates, css',
      userId,
    ),
    fetchAllUserPages<AuditUserFontRow>(
      'user_fonts',
      'id, file_name, drive_file_id',
      userId,
    ),
    fetchAllUserPages<AuditUserMediaRow>(
      'user_media',
      'id, filename, drive_file_id, mime_type, size_bytes, kind, created_at',
      userId,
    ),
  ])

  return buildMediaCheckReportFromData({
    notes,
    noteTypes,
    userFonts,
    userMedia,
  })
}

/**
 * Deletes unused media files from Google Drive, Supabase `user_media`, IndexedDB
 * `kioku-media-cache`, and the in-memory `mediaStore` index with controlled concurrency.
 */
export async function deleteUnusedMedia(
  userId: string,
  items: readonly UnusedMediaItem[],
  onProgress?: (done: number, total: number) => void,
): Promise<DeleteUnusedMediaResult> {
  const total = items.length
  if (total === 0) {
    return { deletedIds: [], failed: [] }
  }

  const deletedIds: string[] = []
  const failed: Array<{ filename: string; error: string }> = []
  let nextIndex = 0
  let completed = 0
  let reauthError: DriveReauthError | null = null

  const workerCount = Math.min(DELETE_CONCURRENCY, total)

  async function runWorker(): Promise<void> {
    while (true) {
      if (reauthError) return
      const currentIdx = nextIndex
      if (currentIdx >= total) return
      nextIndex += 1

      const item = items[currentIdx]
      try {
        await deleteMediaFile(userId, {
          driveFileId: item.drive_file_id,
          filename: item.filename,
          mediaId: item.id,
        })
        evictDriveFontBuffer(item.drive_file_id)
        deletedIds.push(item.id)
      } catch (err: unknown) {
        if (err instanceof DriveReauthError) {
          reauthError = err
          return
        }
        failed.push({
          filename: item.filename,
          error: err instanceof Error ? err.message : 'Unable to delete file.',
        })
      } finally {
        completed += 1
        onProgress?.(completed, total)
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))

  if (reauthError) {
    throw reauthError
  }

  return { deletedIds, failed }
}
