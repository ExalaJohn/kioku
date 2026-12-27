import type { UserFont } from '../types/kioku'

export type FontFormat = UserFont['format']

export interface FontMeta {
  contentType: string
  format: FontFormat
}

const FONT_EXTENSION_MAP: Readonly<Record<string, FontMeta>> = {
  '.ttf': { contentType: 'font/ttf', format: 'truetype' },
  '.otf': { contentType: 'font/otf', format: 'opentype' },
  '.woff': { contentType: 'font/woff', format: 'woff' },
  '.woff2': { contentType: 'font/woff2', format: 'woff2' },
}

export const ACCEPTED_FONT_EXTENSIONS = '.ttf,.otf,.woff,.woff2'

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

/**
 * Generates `@font-face` rules for all uploaded user fonts using their public
 * Storage URLs and proper CSS `format(...)` strings.
 */
export function buildFontFaceCss(fonts: readonly UserFont[]): string {
  if (fonts.length === 0) return ''

  return fonts
    .map((font) => {
      const family = escapeCssSingleQuoted(font.family_name)
      const url = escapeCssSingleQuoted(font.public_url)
      return `@font-face {
  font-family: '${family}';
  src: url('${url}') format('${font.format}');
  font-display: swap;
}`
    })
    .join('\n')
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
 * (e.g. `url("_font.ttf")` or `url("font.ttf")`) to the matching uploaded font's
 * Supabase Storage public URL. External URLs (`https://`, `data:`, etc.) are untouched.
 */
export function rewriteRelativeFontUrls(
  css: string,
  fonts: readonly UserFont[],
): string {
  if (!css || fonts.length === 0) return css

  const byFileName = new Map<string, UserFont>()
  for (const font of fonts) {
    const names = [
      font.file_name,
      font.storage_path.split('/').pop() ?? '',
    ].filter(Boolean)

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
      if (!matched) {
        return fullMatch
      }

      const safeUrl = matched.public_url.replace(/"/g, '\\"')
      return `url("${safeUrl}")`
    },
  )
}
