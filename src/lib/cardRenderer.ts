import type { NoteType, UserFont } from '../types/kioku'
import { buildFontFaceCss, rewriteRelativeFontUrls } from './fontCss.ts'

const THEME_PALETTES = {
  light: {
    colorScheme: 'light',
    surface: '#FCFBF8',
    text: '#1C1B18',
    border: '#DFD9CD',
  },
  dark: {
    colorScheme: 'dark',
    surface: '#1E1D1B',
    text: '#EDE9E0',
    border: '#2F2D2A',
  },
} as const

function interpolateFields(
  template: string,
  fields: Record<string, string>,
  frontSideHtml?: string,
): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, rawKey: string) => {
    const key = rawKey.trim()
    if (key === 'FrontSide' && frontSideHtml !== undefined) {
      return frontSideHtml
    }
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      return fields[key] ?? ''
    }
    return ''
  })
}

/**
 * Replaces `{{FieldName}}` and `{{FrontSide}}` placeholders with the note's HTML fields.
 */
export function renderCardTemplate(
  noteType: Pick<NoteType, 'front_template' | 'back_template'>,
  fields: Record<string, string>,
  side: 'front' | 'back',
): string {
  const frontHtml = interpolateFields(noteType.front_template, fields)
  if (side === 'front') {
    return frontHtml
  }
  return interpolateFields(noteType.back_template, fields, frontHtml)
}

/**
 * Builds an Anki-faithful `srcDoc` for the sealed `<iframe sandbox="" srcDoc={...} />`.
 * Matches Anki's DOM (`<html class="nightMode night_mode">` / `<body class="card ..."><div id="qa">`),
 * injects minimal-specificity Kioku fallback styles first, then uploaded `@font-face` rules,
 * and places the Note Type's custom CSS (with relative `url(...)` rewritten) LAST inside `<head>`.
 */
export function buildCardSrcDoc(params: {
  noteType: Pick<NoteType, 'front_template' | 'back_template' | 'css'>
  fields: Record<string, string>
  side: 'front' | 'back'
  isDark: boolean
  userFonts?: readonly UserFont[]
}): string {
  const palette = params.isDark ? THEME_PALETTES.dark : THEME_PALETTES.light
  const nightClasses = params.isDark ? 'nightMode night_mode' : ''
  const bodyClass = nightClasses ? `card ${nightClasses}` : 'card'
  const renderedHtml = renderCardTemplate(params.noteType, params.fields, params.side)
  const fonts = params.userFonts ?? []
  const fontFaceCss = buildFontFaceCss(fonts).replace(/<\/style/gi, '<\\/style')
  const rewrittenCustomCss = rewriteRelativeFontUrls(params.noteType.css, fonts).replace(
    /<\/style/gi,
    '<\\/style',
  )

  const fontFaceStyleTag = fontFaceCss
    ? `\n<style>\n${fontFaceCss}\n</style>`
    : ''

  return `<!doctype html>
<html class="${nightClasses}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;500;600;700&family=Noto+Serif+JP:wght@500;600;700&display=swap" rel="stylesheet" />
<style>
  :root {
    color-scheme: ${palette.colorScheme};
    --surface: ${palette.surface};
    --text: ${palette.text};
    --border: ${palette.border};
  }
  *, *::before, *::after {
    box-sizing: border-box;
  }
  html {
    height: 100%;
    background: transparent;
  }
  body {
    margin: 0;
    min-height: 100%;
    background: ${palette.surface};
    color: ${palette.text};
    font-family: "Noto Sans JP", sans-serif;
  }
</style>${fontFaceStyleTag}
<style>
${rewrittenCustomCss}
</style>
</head>
<body class="${bodyClass}"><div id="qa">${renderedHtml}</div></body>
</html>`
}

/**
 * Formats an FSRS predicted interval cleanly for rating button labels.
 */
export function formatInterval(now: Date, dueAt: Date): string {
  const diffMs = Math.max(0, dueAt.getTime() - now.getTime())
  const diffMinutes = diffMs / 60_000

  if (diffMinutes < 1) {
    return '<1m'
  }
  if (diffMinutes < 60) {
    return `${Math.round(diffMinutes)}m`
  }

  const diffHours = diffMinutes / 60
  if (diffHours < 24) {
    return `${Math.round(diffHours)}h`
  }

  const diffDays = diffHours / 24
  if (diffDays < 30) {
    return `${Math.round(diffDays)}d`
  }

  if (diffDays < 365) {
    const months = diffDays / 30
    return `${months.toFixed(1).replace(/\.0$/, '')}mo`
  }

  const years = diffDays / 365
  return `${years.toFixed(1).replace(/\.0$/, '')}y`
}

/**
 * Returns the next 4:00 AM in local time for burying a card.
 */
export function getNextFourAmLocal(now: Date = new Date()): Date {
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    4,
    0,
    0,
    0,
  )
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1)
  }
  return target
}
