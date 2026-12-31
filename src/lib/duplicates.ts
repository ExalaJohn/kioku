import type { NoteType } from '../types/kioku'

export interface DuplicateNoteInput {
  id: string
  note_type_id: string
  fields: Record<string, string>
}

export interface DuplicateDetectionResult {
  /** Distinct `note_id`s that belong to a duplicate group (2+ notes with same note_type_id & normalized first field). */
  duplicateNoteIds: Set<string>
  /** Map from duplicate `note_id` -> `${note_type_id}::${normalizedFirstField}`. */
  groupKeyByNoteId: Map<string, string>
  /** Map from duplicate `note_id` -> normalized first field (for adjacent sorting). */
  normalizedFirstFieldByNoteId: Map<string, string>
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  yen: '¥',
  euro: '€',
  pound: '£',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
}

let cachedDecoderTextarea: HTMLTextAreaElement | null = null

function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text

  let decoded = text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g,
    (fullMatch, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const codePoint = Number.parseInt(entity.slice(2), 16)
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
          return fullMatch
        }
        return codePoint === 0xa0 ? ' ' : String.fromCodePoint(codePoint)
      }
      if (entity.startsWith('#')) {
        const codePoint = Number.parseInt(entity.slice(1), 10)
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
          return fullMatch
        }
        return codePoint === 0xa0 ? ' ' : String.fromCodePoint(codePoint)
      }
      const lower = entity.toLowerCase()
      if (Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, lower)) {
        return NAMED_HTML_ENTITIES[lower]
      }
      return fullMatch
    },
  )

  // In browser environments, decode any remaining uncommon named HTML entities via a detached textarea.
  if (
    decoded.includes('&') &&
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function'
  ) {
    if (!cachedDecoderTextarea) {
      cachedDecoderTextarea = document.createElement('textarea')
    }
    cachedDecoderTextarea.innerHTML = decoded
    decoded = cachedDecoderTextarea.value
  }

  return decoded
}

/**
 * Normalizes a note's first field following Anki's `strip_html_media` + `csum` rules:
 * - Removes `<style>...</style>`, `<script>...</script>`, HTML comments, HTML tags (including `<img>`), and `[sound:...]` tags.
 * - Decodes HTML entities (mapping `&nbsp;` / U+00A0 to a regular space).
 * - Applies Unicode NFC normalization.
 * - Collapses internal whitespace runs and trims leading/trailing whitespace.
 * - Preserves case sensitivity (matching Anki).
 */
export function normalizeDuplicateKeyField(rawHtml: string): string {
  if (!rawHtml) return ''

  let text = rawHtml
    // Remove style & script blocks completely (including their contents)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    // Remove HTML comments
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Remove Anki [sound:...] media tags
    .replace(/\[sound:[^\]]*\]/gi, ' ')
    // Turn line-breaking / block tags into spaces so words don't concatenate
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(?:div|p|li|tr|td|th|h[1-6]|blockquote|pre|hr)\b[^>]*>/gi, ' ')
    // Strip all remaining HTML tags (including <img>, <b>, <span>, etc.)
    .replace(/<[^>]*>/g, '')

  text = decodeHtmlEntities(text)

  return text
    .replace(/\u00A0/g, ' ')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Detects duplicate notes across ALL decks using strict Anki parity:
 * - Scoped to notes sharing the same `note_type_id` and the same case-sensitive
 *   normalized first field (`noteType.fields[0]`).
 * - Requires 2 or more DISTINCT `note_id`s (multiple cards from one note are never duplicates).
 * - Ignores notes whose normalized first field is empty (`""`).
 */
export function detectDuplicateNotes(
  notes: readonly DuplicateNoteInput[],
  noteTypes: readonly Pick<NoteType, 'id' | 'fields'>[],
): DuplicateDetectionResult {
  const firstFieldByNoteTypeId = new Map<string, string>()
  for (const nt of noteTypes) {
    if (nt.fields.length > 0 && nt.fields[0]) {
      firstFieldByNoteTypeId.set(nt.id, nt.fields[0])
    }
  }

  const seenNoteIds = new Set<string>()
  const groups = new Map<
    string,
    { noteIds: string[]; normalizedFirstField: string }
  >()

  for (const note of notes) {
    if (!note.id || seenNoteIds.has(note.id)) continue
    seenNoteIds.add(note.id)

    const firstFieldName = firstFieldByNoteTypeId.get(note.note_type_id)
    if (!firstFieldName) continue

    const rawValue = note.fields[firstFieldName] ?? ''
    const normalized = normalizeDuplicateKeyField(rawValue)
    if (!normalized) continue

    const groupKey = `${note.note_type_id}::${normalized}`
    const existing = groups.get(groupKey)
    if (existing) {
      existing.noteIds.push(note.id)
    } else {
      groups.set(groupKey, {
        noteIds: [note.id],
        normalizedFirstField: normalized,
      })
    }
  }

  const duplicateNoteIds = new Set<string>()
  const groupKeyByNoteId = new Map<string, string>()
  const normalizedFirstFieldByNoteId = new Map<string, string>()

  for (const [groupKey, group] of groups.entries()) {
    if (group.noteIds.length < 2) continue
    for (const noteId of group.noteIds) {
      duplicateNoteIds.add(noteId)
      groupKeyByNoteId.set(noteId, groupKey)
      normalizedFirstFieldByNoteId.set(noteId, group.normalizedFirstField)
    }
  }

  return {
    duplicateNoteIds,
    groupKeyByNoteId,
    normalizedFirstFieldByNoteId,
  }
}
