import type { NoteType, UserFont } from '../types/kioku'
import { buildFontFaceCss, rewriteRelativeFontUrls } from './fontCss.ts'

const THEME_PALETTES = {
  light: {
    colorScheme: 'light',
    surface: '#FCFBF8',
    surfaceSubtle: '#EDE9DF',
    text: '#1C1B18',
    border: '#DFD9CD',
    accent: '#C83E2B',
  },
  dark: {
    colorScheme: 'dark',
    surface: '#1E1D1B',
    surfaceSubtle: '#262522',
    text: '#EDE9E0',
    border: '#2F2D2A',
    accent: '#D94E3B',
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

export interface BuildCardDocumentParams {
  noteType: Pick<NoteType, 'front_template' | 'back_template' | 'css'>
  fields: Record<string, string>
  side: 'front' | 'back'
  isDark: boolean
  frameId?: string
  userFonts?: readonly UserFont[]
  renderedHtml?: string
}

/**
 * Builds a lightweight Anki-faithful `srcDoc` for the sandboxed card iframe.
 * - Matches Anki's DOM (`<html class="nightMode night_mode">` / `<body class="card ..."><div id="qa">`).
 * - Includes `@font-face` CSS ONLY for legacy Supabase Storage HTTPS URLs (never base64 Drive fonts/images).
 * - Posts `{ type: 'kioku-frame-ready', frameId }` when ready and listens for
 *   `{ type: 'kioku-inject-assets', fonts, images }` to register Drive `FontFace`s
 *   and populate `img[data-kioku-img]` elements without bloating `srcdoc`.
 * - Posts `{ type: 'kioku-play-sound', filename }` when `.kioku-sound-btn` is clicked.
 */
export function buildCardSrcDoc(params: BuildCardDocumentParams): string {
  const palette = params.isDark ? THEME_PALETTES.dark : THEME_PALETTES.light
  const nightClasses = params.isDark ? 'nightMode night_mode' : ''
  const bodyClass = nightClasses ? `card ${nightClasses}` : 'card'
  const renderedHtml =
    params.renderedHtml ??
    renderCardTemplate(params.noteType, params.fields, params.side)
  const fonts = params.userFonts ?? []
  const fontFaceCss = buildFontFaceCss(fonts).replace(/<\/style/gi, '<\\/style')
  const rewrittenCustomCss = rewriteRelativeFontUrls(
    params.noteType.css,
    fonts,
  ).replace(/<\/style/gi, '<\\/style')
  const serializedFrameId = JSON.stringify(params.frameId ?? params.side).replace(
    /<\/script/gi,
    '<\\/script',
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
    --surface-subtle: ${palette.surfaceSubtle};
    --text: ${palette.text};
    --border: ${palette.border};
    --accent: ${palette.accent};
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
  img {
    max-width: 100%;
    height: auto;
  }
  img[data-kioku-img]:not([src]) {
    opacity: 0;
  }
  .kioku-sound-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 34px;
    min-height: 34px;
    margin: 0 3px;
    padding: 0 9px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text);
    font-size: 13px;
    line-height: 1;
    cursor: pointer;
    vertical-align: middle;
    transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
  }
  .kioku-sound-btn:hover {
    border-color: var(--accent);
    background: var(--surface-subtle);
    color: var(--accent);
  }
  .kioku-sound-btn:active {
    opacity: 0.8;
  }
</style>${fontFaceStyleTag}
<style>
${rewrittenCustomCss}
</style>
</head>
<body class="${bodyClass}"><div id="qa">${renderedHtml}</div>
<script>
(function () {
  var FRAME_ID = ${serializedFrameId};
  var registeredFonts = Object.create(null);

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.type !== 'kioku-inject-assets') return;

    if (Array.isArray(data.fonts) && typeof FontFace === 'function' && document.fonts) {
      for (var i = 0; i < data.fonts.length; i += 1) {
        var entry = data.fonts[i];
        if (!entry || typeof entry.familyName !== 'string' || !entry.bytes) continue;
        if (registeredFonts[entry.familyName]) continue;
        registeredFonts[entry.familyName] = true;
        try {
          (function (familyName, bytes) {
            var face = new FontFace(familyName, bytes);
            face.load().then(function (loaded) {
              document.fonts.add(loaded);
            }).catch(function () {
              delete registeredFonts[familyName];
            });
          })(entry.familyName, entry.bytes);
        } catch (_err) {
          delete registeredFonts[entry.familyName];
        }
      }
    }

    if (data.images && typeof data.images === 'object') {
      var imgs = document.querySelectorAll('img[data-kioku-img]');
      for (var j = 0; j < imgs.length; j += 1) {
        var img = imgs[j];
        var key = img.getAttribute('data-kioku-img');
        if (key && Object.prototype.hasOwnProperty.call(data.images, key)) {
          var dataUrl = data.images[key];
          if (typeof dataUrl === 'string' && img.getAttribute('src') !== dataUrl) {
            img.setAttribute('src', dataUrl);
          }
        }
      }
    }
  });

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    var btn = target.closest('.kioku-sound-btn');
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    var filename = btn.getAttribute('data-kioku-sound');
    if (filename && window.parent) {
      window.parent.postMessage({ type: 'kioku-play-sound', filename: filename }, '*');
    }
  });

  function notifyReady() {
    if (window.parent) {
      window.parent.postMessage({ type: 'kioku-frame-ready', frameId: FRAME_ID }, '*');
    }
  }

  notifyReady();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', notifyReady, { once: true });
  }
})();
</script>
</body>
</html>`
}

export const buildCardDocument = buildCardSrcDoc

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
