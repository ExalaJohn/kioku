import DOMPurify from 'dompurify'

export type SeparatorId = 'tab' | 'comma' | 'semicolon' | 'pipe' | 'space'

export const SEPARATOR_CHARS: Readonly<Record<SeparatorId, string>> = {
  tab: '\t',
  comma: ',',
  semicolon: ';',
  pipe: '|',
  space: ' ',
}

export const SEPARATOR_LABELS: Readonly<Record<SeparatorId, string>> = {
  tab: 'Tab',
  comma: 'Comma',
  semicolon: 'Semicolon',
  pipe: 'Pipe',
  space: 'Space',
}

export interface AnkiTextHeaders {
  separator?: SeparatorId
  separatorChar?: string
  html?: boolean
  notetype?: string
  deck?: string
  columnsRaw?: string
  columns?: string[]
}

export interface ParsedAnkiText {
  headers: AnkiTextHeaders
  separator: SeparatorId
  separatorChar: string
  rows: string[][]
  columnCount: number
  columns: string[]
  bodyText: string
}

function separatorIdFromHeaderValue(rawValue: string): {
  id: SeparatorId
  char: string
} | null {
  const trimmed = rawValue.trim()
  const lower = trimmed.toLowerCase()

  if (lower === 'tab' || trimmed === '\\t' || rawValue === '\t') {
    return { id: 'tab', char: '\t' }
  }
  if (lower === 'comma' || trimmed === ',') {
    return { id: 'comma', char: ',' }
  }
  if (lower === 'semicolon' || trimmed === ';') {
    return { id: 'semicolon', char: ';' }
  }
  if (lower === 'pipe' || trimmed === '|') {
    return { id: 'pipe', char: '|' }
  }
  if (lower === 'space' || rawValue === ' ') {
    return { id: 'space', char: ' ' }
  }

  return null
}

/**
 * Strips leading `#` Anki metadata / comment lines (case-insensitive) and returns
 * parsed headers plus the remaining body text.
 */
export function extractAnkiHeaders(rawText: string): {
  headers: AnkiTextHeaders
  bodyText: string
} {
  const withoutBom = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText
  const headers: AnkiTextHeaders = {}

  let offset = 0
  const len = withoutBom.length

  while (offset < len) {
    let lineEnd = offset
    while (
      lineEnd < len &&
      withoutBom[lineEnd] !== '\n' &&
      withoutBom[lineEnd] !== '\r'
    ) {
      lineEnd += 1
    }

    const line = withoutBom.slice(offset, lineEnd)
    const trimmed = line.trim()

    let nextOffset = lineEnd
    if (nextOffset < len && withoutBom[nextOffset] === '\r') nextOffset += 1
    if (nextOffset < len && withoutBom[nextOffset] === '\n') nextOffset += 1

    if (trimmed === '') {
      offset = nextOffset
      continue
    }

    if (!trimmed.startsWith('#')) {
      break
    }

    const colonIdx = line.indexOf(':')
    if (colonIdx !== -1) {
      const key = line.slice(0, colonIdx).trim().toLowerCase()
      const value = line.slice(colonIdx + 1)

      if (key === '#separator') {
        const parsedSep = separatorIdFromHeaderValue(value)
        if (parsedSep) {
          headers.separator = parsedSep.id
          headers.separatorChar = parsedSep.char
        }
      } else if (key === '#html') {
        const lowerVal = value.trim().toLowerCase()
        if (lowerVal === 'true') headers.html = true
        else if (lowerVal === 'false') headers.html = false
      } else if (key === '#notetype') {
        const trimmedVal = value.trim()
        if (trimmedVal) headers.notetype = trimmedVal
      } else if (key === '#deck') {
        const trimmedVal = value.trim()
        if (trimmedVal) headers.deck = trimmedVal
      } else if (key === '#columns') {
        const cleaned = value.replace(/^ /, '')
        if (cleaned.trim()) headers.columnsRaw = cleaned
      }
    }

    offset = nextOffset
  }

  return {
    headers,
    bodyText: withoutBom.slice(offset),
  }
}

function countUnquotedOccurrences(line: string, delimiter: string): number {
  let inQuotes = false
  let count = 0

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i += 1
      } else {
        inQuotes = !inQuotes
      }
    } else if (!inQuotes && ch === delimiter) {
      count += 1
    }
  }

  return count
}

/**
 * Auto-detects the field delimiter from the first non-empty body line
 * in priority order: Tab -> Comma -> Semicolon -> Pipe (fallback Tab).
 */
export function detectDelimiter(bodyText: string): SeparatorId {
  const lines = bodyText.split(/\r\n|\n|\r/)
  const firstLine = lines.find((line) => line.trim().length > 0) ?? ''

  if (countUnquotedOccurrences(firstLine, '\t') > 0) return 'tab'
  if (countUnquotedOccurrences(firstLine, ',') > 0) return 'comma'
  if (countUnquotedOccurrences(firstLine, ';') > 0) return 'semicolon'
  if (countUnquotedOccurrences(firstLine, '|') > 0) return 'pipe'
  return 'tab'
}

/**
 * RFC-4180 compliant delimited text parser that supports:
 * - Double-quoted fields containing embedded newlines, delimiters, and `""` escapes.
 * - Unquoted HTML fields containing attribute quotes (e.g. `<div class="a">`).
 * - Empty lines and rows with varying column counts.
 */
export function parseDelimitedRows(bodyText: string, delimiter: string): string[][] {
  if (!bodyText || bodyText.trim().length === 0) {
    return []
  }

  const rows: string[][] = []
  let currentRow: string[] = []
  let currentField = ''
  let inQuotes = false
  let atFieldStart = true

  for (let i = 0; i < bodyText.length; i += 1) {
    const ch = bodyText[i]

    if (inQuotes) {
      if (ch === '"') {
        if (bodyText[i + 1] === '"') {
          currentField += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        currentField += ch
      }
      continue
    }

    if (atFieldStart && ch === '"') {
      inQuotes = true
      atFieldStart = false
      continue
    }

    if (ch === delimiter) {
      currentRow.push(currentField)
      currentField = ''
      atFieldStart = true
      continue
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && bodyText[i + 1] === '\n') {
        i += 1
      }
      currentRow.push(currentField)
      if (currentRow.some((cell) => cell.trim().length > 0)) {
        rows.push(currentRow)
      }
      currentRow = []
      currentField = ''
      atFieldStart = true
      continue
    }

    currentField += ch
    atFieldStart = false
  }

  // Flush final row
  if (currentRow.length > 0 || currentField.length > 0) {
    currentRow.push(currentField)
    if (currentRow.some((cell) => cell.trim().length > 0)) {
      rows.push(currentRow)
    }
  }

  return rows
}

/**
 * Parses an Anki plain-text (.txt / .tsv / .csv) file, optionally overriding
 * the detected separator.
 */
export function parseAnkiText(
  rawText: string,
  separatorOverride?: SeparatorId,
): ParsedAnkiText {
  const { headers, bodyText } = extractAnkiHeaders(rawText)

  const separator: SeparatorId =
    separatorOverride ?? headers.separator ?? detectDelimiter(bodyText)
  const separatorChar = SEPARATOR_CHARS[separator]

  const parsedColumns = headers.columnsRaw
    ? (parseDelimitedRows(headers.columnsRaw, separatorChar)[0] ?? [])
        .map((col) => col.trim())
        .filter((col) => col.length > 0)
    : []

  if (parsedColumns.length > 0) {
    headers.columns = parsedColumns
  }

  const rows = parseDelimitedRows(bodyText, separatorChar)
  const maxRowCols = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const columnCount = Math.max(maxRowCols, parsedColumns.length)

  const columns: string[] = []
  for (let i = 0; i < columnCount; i += 1) {
    columns.push(parsedColumns[i] || `Column ${i + 1}`)
  }

  return {
    headers,
    separator,
    separatorChar,
    rows,
    columnCount,
    columns,
    bodyText,
  }
}

/**
 * Escapes HTML special characters and converts newlines to `<br>` for plain-text imports.
 */
export function escapePlainTextToHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r\n|\r|\n/g, '<br>')
}

/**
 * Prepares a single imported field value according to the Allow HTML setting.
 * Uses the same DOMPurify sanitization config as FieldEditor when HTML is enabled.
 */
export function prepareImportedFieldValue(raw: string, allowHtml: boolean): string {
  if (allowHtml) {
    return DOMPurify.sanitize(raw)
  }
  return escapePlainTextToHtml(raw)
}

function escapeFieldForExport(value: string, separatorChar: string): string {
  const needsQuotes =
    value.includes(separatorChar) ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r')

  if (!needsQuotes) {
    return value
  }

  return `"${value.replace(/"/g, '""')}"`
}

export interface SerializeAnkiTextOptions {
  separator: SeparatorId
  includeHeaders: boolean
  noteTypeName: string
  fieldNames: string[]
  rows: string[][]
}

/**
 * Serializes note rows into Anki's plain-text export format with RFC-4180 quoting.
 */
export function serializeAnkiText(options: SerializeAnkiTextOptions): string {
  const sepChar = SEPARATOR_CHARS[options.separator]
  const lines: string[] = []

  if (options.includeHeaders) {
    lines.push(`#separator:${options.separator}`)
    lines.push('#html:true')
    lines.push(`#notetype:${options.noteTypeName}`)
    const headerColumns = options.fieldNames
      .map((name) => escapeFieldForExport(name, sepChar))
      .join(sepChar)
    lines.push(`#columns:${headerColumns}`)
  }

  for (const row of options.rows) {
    const serialized = options.fieldNames
      .map((_, index) => escapeFieldForExport(row[index] ?? '', sepChar))
      .join(sepChar)
    lines.push(serialized)
  }

  return lines.join('\n')
}

export function slugifyFilename(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/gi, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'export'
}
