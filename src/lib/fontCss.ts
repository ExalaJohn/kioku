import type { UserFont } from '../types/kioku'
import { getMediaBlob } from './mediaStore'

export type FontFormat = UserFont['format']

export interface FontMeta {
  contentType: string
  format: FontFormat
}

export interface DriveFontBuffer {
  id: string
  familyName: string
  buffer: ArrayBuffer
}

const FONT_EXTENSION_MAP: Readonly<Record<string, FontMeta>> = {
  '.ttf': { contentType: 'font/ttf', format: 'truetype' },
  '.otf': { contentType: 'font/otf', format: 'opentype' },
  '.woff': { contentType: 'font/woff', format: 'woff' },
  '.woff2': { contentType: 'font/woff2', format: 'woff2' },
}

export const ACCEPTED_FONT_EXTENSIONS = '.ttf,.otf,.woff,.woff2'

const driveFontBufferCache = new Map<string, ArrayBuffer>()
const inFlightFontBufferLoads = new Map<string, Promise<ArrayBuffer>>()

function getExtension(fileName: string): string {
  const clean = fileName.split(/[?#]/)[0]
  const dotIndex = clean.lastIndexOf('.')
  if (dotIndex === -1) return ''
  return clean.slice(dotIndex).toLowerCase()
}

export function getFontFormat(fileNameOrPath: string): FontFormat {
  const ext = getExtension(fileNameOrPath)
  return FONT_EXTENSION_MAP[ext]?.format ?? 'truetype'
}

export function getFontMeta(fileName: string): FontMeta | null {
  const ext = getExtension(fileName)
  return FONT_EXTENSION_MAP[ext] ?? null
}

/**
 * Produces a storage-safe filename while preserving Anki's leading `_` convention.
 */
export function sanitizeFontFileName(rawName: string): string {
  const baseName = rawName.split(/[/\\]/).pop() ?? rawName
  const ext = getExtension(baseName)
  const stem = ext ? baseName.slice(0, baseName.length - ext.length) : baseName

  const cleanedStem = stem
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/^\.+/, '')

  const finalStem = cleanedStem || 'custom_font'
  return `${finalStem}${ext}`
}

export function deriveDefaultFamilyName(fileName: string): string {
  const ext = getExtension(fileName)
  const stem = ext ? fileName.slice(0, fileName.length - ext.length) : fileName
  const cleaned = stem.replace(/^_+/, '').replace(/[_-]+/g, ' ').trim()
  return cleaned || 'Custom Font'
}

function escapeCssSingleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

async function loadSingleDriveFontBuffer(driveFileId: string): Promise<ArrayBuffer> {
  const cached = driveFontBufferCache.get(driveFileId)
  if (cached) {
    return cached
  }

  const inFlight = inFlightFontBufferLoads.get(driveFileId)
  if (inFlight) {
    return inFlight
  }

  const promise = (async () => {
    const blob = await getMediaBlob(driveFileId)
    const buffer = await blob.arrayBuffer()
    driveFontBufferCache.set(driveFileId, buffer)
    return buffer
  })().finally(() => {
    inFlightFontBufferLoads.delete(driveFileId)
  })

  inFlightFontBufferLoads.set(driveFileId, promise)
  return promise
}

/**
 * Loads raw ArrayBuffers for all Google Drive-backed custom fonts via IndexedDB/Drive
 * and caches each ArrayBuffer in memory by `drive_file_id` so card flips do zero extra reads.
 */
export async function loadDriveFontBuffers(
  fonts: readonly UserFont[],
): Promise<DriveFontBuffer[]> {
  const driveFonts = fonts.filter(
    (font): font is UserFont & { drive_file_id: string } =>
      typeof font.drive_file_id === 'string' && font.drive_file_id.length > 0,
  )
  if (driveFonts.length === 0) return []

  const results = await Promise.all(
    driveFonts.map(async (font): Promise<DriveFontBuffer | null> => {
      try {
        const buffer = await loadSingleDriveFontBuffer(font.drive_file_id)
        return {
          id: font.drive_file_id,
          familyName: font.family_name,
          buffer,
        }
      } catch {
        return null
      }
    }),
  )

  return results.filter((item): item is DriveFontBuffer => item !== null)
}

export function evictDriveFontBuffer(driveFileId: string): void {
  driveFontBufferCache.delete(driveFileId)
}

/**
 * Generates `@font-face` CSS ONLY for legacy Supabase Storage fonts (short HTTPS URLs
 * where `drive_file_id` is null). Drive-backed fonts are injected via `postMessage` +
 * `FontFace` so `iframe.srcdoc` stays lightweight.
 */
export function buildFontFaceCss(fonts: readonly UserFont[]): string {
  if (fonts.length === 0) return ''

  const rules: string[] = []
  for (const font of fonts) {
    if (font.drive_file_id || !font.public_url) continue
    const family = escapeCssSingleQuoted(font.family_name)
    const url = escapeCssSingleQuoted(font.public_url)
    rules.push(`@font-face {
  font-family: '${family}';
  src: url('${url}') format('${font.format}');
  font-display: block;
}`)
  }

  return rules.join('\n')
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Rewrites Anki-style relative font references inside Note Type CSS
 * (e.g. `url("_font.ttf")` or `url("font.ttf")`) for legacy Supabase Storage fonts
 * (`drive_file_id` is null). Drive fonts are loaded via `FontFace` injection.
 */
export function rewriteRelativeFontUrls(
  css: string,
  fonts: readonly UserFont[],
): string {
  if (!css || fonts.length === 0) return css

  const byFileName = new Map<string, UserFont>()
  for (const font of fonts) {
    if (font.drive_file_id || !font.public_url) continue
    const storageBase = font.storage_path
      ? (font.storage_path.split('/').pop() ?? '')
      : ''
    const names = [font.file_name, storageBase].filter(Boolean)

    for (const name of names) {
      const lower = name.toLowerCase()
      byFileName.set(lower, font)
      if (lower.startsWith('_')) {
        const withoutLeading = lower.slice(1)
        if (!byFileName.has(withoutLeading)) {
          byFileName.set(withoutLeading, font)
        }
      } else {
        const withLeading = `_${lower}`
        if (!byFileName.has(withLeading)) {
          byFileName.set(withLeading, font)
        }
      }
    }
  }

  if (byFileName.size === 0) return css

  return css.replace(
    /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi,
    (fullMatch, _quote: string, rawTarget: string) => {
      const trimmed = rawTarget.trim()
      if (!trimmed || /^(?:https?:|data:|blob:|\/\/|#)/i.test(trimmed)) {
        return fullMatch
      }

      const cleanPath = safeDecodeUriComponent(trimmed.split(/[?#]/)[0])
      const baseName = (cleanPath.split('/').pop() ?? cleanPath).toLowerCase()
      const matched = byFileName.get(baseName)
      if (!matched || !matched.public_url) {
        return fullMatch
      }

      const safeUrl = matched.public_url.replace(/"/g, '\\"')
      return `url("${safeUrl}")`
    },
  )
}
