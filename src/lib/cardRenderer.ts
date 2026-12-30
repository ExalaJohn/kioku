import type { CardTemplate, NoteType, UserFont } from '../types/kioku'
import { renderAnkiCardSides } from './ankiTemplates.ts'
import { buildFontFaceCss, rewriteRelativeFontUrls } from './fontCss.ts'
import { getNextStudyDayRollover } from './fsrs.ts'
import { buildIframeGestureScript } from './touchGestures.ts'

const THEME_PALETTES = {
  light: {
    colorScheme: 'light',
    surface: '#FCFBF8',
    surfaceSubtle: '#EDE9DF',
    text: '#1C1B18',
    textMuted: '#6E6A61',
    border: '#DFD9CD',
    accent: '#C83E2B',
    cloze: '#2B4C7E',
    typeGoodBg: 'rgba(70, 115, 85, 0.22)',
    typeBadBg: 'rgba(200, 62, 43, 0.24)',
    typeMissedBg: '#EDE9DF',
  },
  dark: {
    colorScheme: 'dark',
    surface: '#1E1D1B',
    surfaceSubtle: '#262522',
    text: '#EDE9E0',
    textMuted: '#9A9488',
    border: '#2F2D2A',
    accent: '#D94E3B',
    cloze: '#749AD1',
    typeGoodBg: 'rgba(102, 153, 119, 0.28)',
    typeBadBg: 'rgba(223, 90, 71, 0.30)',
    typeMissedBg: '#262522',
  },
} as const

export interface RenderCardTemplateOptions {
  ord?: number
  tags?: readonly string[]
  deckFullName?: string
  cardTypeName?: string
  typedAnswer?: string
  overrideTemplate?: Pick<CardTemplate, 'qfmt' | 'afmt'>
}

/**
 * Renders either the Front or Back HTML for a card using the full Anki template
 * engine (`{{Field}}`, `{{FrontSide}}`, conditionals, special fields, `{{cloze:...}}`, `{{type:...}}`).
 */
export function renderCardTemplate(
  noteType: Pick<
    NoteType,
    'name' | 'kind' | 'templates' | 'fields' | 'front_template' | 'back_template'
  >,
  fields: Record<string, string>,
  side: 'front' | 'back',
  options?: RenderCardTemplateOptions,
): string {
  const rendered = renderAnkiCardSides(
    {
      noteType,
      fields,
      ord: options?.ord ?? 0,
      tags: options?.tags,
      deckFullName: options?.deckFullName,
      cardTypeName: options?.cardTypeName,
      typedAnswer: options?.typedAnswer,
    },
    options?.overrideTemplate,
  )
  return side === 'front' ? rendered.frontHtml : rendered.backHtml
}

export interface BuildCardDocumentParams {
  noteType: Pick<
    NoteType,
    'name' | 'kind' | 'templates' | 'fields' | 'front_template' | 'back_template' | 'css'
  >
  fields: Record<string, string>
  side: 'front' | 'back'
  isDark: boolean
  frameId?: string
  userFonts?: readonly UserFont[]
  renderedHtml?: string
  renderOptions?: RenderCardTemplateOptions
  enableGestures?: boolean
}

/**
 * Builds a lightweight Anki-faithful `srcDoc` for the sandboxed card iframe.
 * - Matches Anki's DOM (`<html class="nightMode night_mode">` / `<body class="card ..."><div id="qa">`).
 * - Includes `@font-face` CSS ONLY for legacy Supabase Storage HTTPS URLs (never base64 Drive fonts/images).
 * - Posts `{ type: 'kioku-frame-ready', frameId }` when ready and listens for
 *   `{ type: 'kioku-inject-assets', fonts, images }` to register Drive `FontFace`s
 *   and populate `img[data-kioku-img]` elements without bloating `srcdoc`.
 * - Posts `{ type: 'kioku-play-sound', filename }` when `.kioku-sound-btn` is clicked.
 * - Posts `{ type: 'kioku-typeans-change' | 'kioku-typeans-submit' | 'kioku-typeans-focus' | 'kioku-typeans-blur' }`
 *   for `{{type:Field}}` inputs.
 */
export function buildCardSrcDoc(params: BuildCardDocumentParams): string {
  const palette = params.isDark ? THEME_PALETTES.dark : THEME_PALETTES.light
  const nightClasses = params.isDark ? 'nightMode night_mode' : ''
  const bodyClass = nightClasses ? `card ${nightClasses}` : 'card'
  const renderedHtml =
    params.renderedHtml ??
    renderCardTemplate(
      params.noteType,
      params.fields,
      params.side,
      params.renderOptions,
    )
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
  const gestureCss = params.enableGestures
    ? `
  html, body {
    touch-action: pan-y;
    overscroll-behavior-x: none;
  }`
    : ''
  const gestureScript = params.enableGestures
    ? buildIframeGestureScript(params.side).replace(/<\/script/gi, '<\\/script')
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
    --text-muted: ${palette.textMuted};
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
  }${gestureCss}
  img {
    max-width: 100%;
    height: auto;
  }
  img[data-kioku-img]:not([src]) {
    opacity: 0;
  }
  .cloze {
    font-weight: 700;
    color: ${palette.cloze};
  }
  .kioku-typeans-wrap {
    margin: 14px auto 4px;
    max-width: 380px;
  }
  input#typeans {
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text);
    font-family: inherit;
    font-size: 16px;
    line-height: 1.4;
    outline: none;
    transition: border-color 120ms ease;
  }
  input#typeans:focus {
    border-color: var(--accent);
  }
  code#typeans.kioku-typeans-diff {
    display: inline-block;
    margin: 10px 0;
    padding: 8px 14px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 17px;
    line-height: 1.7;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .typeGood {
    background: ${palette.typeGoodBg};
    color: var(--text);
    border-radius: 2px;
    padding: 0 1px;
  }
  .typeBad {
    background: ${palette.typeBadBg};
    color: var(--text);
    border-radius: 2px;
    padding: 0 1px;
  }
  .typeMissed {
    background: ${palette.typeMissedBg};
    color: var(--text-muted);
    border-radius: 2px;
    padding: 0 1px;
  }
  #typearrow {
    color: var(--text-muted);
    font-size: 13px;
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
    if (!data) return;

    if (data.type === 'kioku-focus-typeans') {
      var typeInput = document.getElementById('typeans');
      if (typeInput && typeInput.tagName === 'INPUT') {
        try { typeInput.focus(); } catch (_err) {}
      }
      return;
    }

    if (data.type !== 'kioku-inject-assets') return;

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

  var typeansWired = false;
  function wireTypeAnswerInput() {
    if (typeansWired) return;
    var input = document.getElementById('typeans');
    if (!input || input.tagName !== 'INPUT') return;
    typeansWired = true;

    input.addEventListener('input', function () {
      if (window.parent) {
        window.parent.postMessage({
          type: 'kioku-typeans-change',
          frameId: FRAME_ID,
          value: input.value
        }, '*');
      }
    });

    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (window.parent) {
          window.parent.postMessage({
            type: 'kioku-typeans-submit',
            frameId: FRAME_ID,
            value: input.value
          }, '*');
        }
      }
    });

    input.addEventListener('focus', function () {
      if (window.parent) {
        window.parent.postMessage({ type: 'kioku-typeans-focus', frameId: FRAME_ID }, '*');
      }
    });

    input.addEventListener('blur', function () {
      if (window.parent) {
        window.parent.postMessage({ type: 'kioku-typeans-blur', frameId: FRAME_ID }, '*');
      }
    });
  }

  function notifyReady() {
    wireTypeAnswerInput();
    if (window.parent) {
      window.parent.postMessage({ type: 'kioku-frame-ready', frameId: FRAME_ID }, '*');
    }
  }

  notifyReady();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', notifyReady, { once: true });
  }${gestureScript}
})();
</script>
</body>
</html>`
}

export function buildCardThemeCss(isDark: boolean): string {
  const palette = isDark ? THEME_PALETTES.dark : THEME_PALETTES.light
  return `:root {
    color-scheme: ${palette.colorScheme};
    --surface: ${palette.surface};
    --surface-subtle: ${palette.surfaceSubtle};
    --text: ${palette.text};
    --text-muted: ${palette.textMuted};
    --border: ${palette.border};
    --accent: ${palette.accent};
  }
  body {
    background: ${palette.surface};
    color: ${palette.text};
  }
  .cloze {
    font-weight: 700;
    color: ${palette.cloze};
  }
  .typeGood {
    background: ${palette.typeGoodBg};
    color: var(--text);
    border-radius: 2px;
    padding: 0 1px;
  }
  .typeBad {
    background: ${palette.typeBadBg};
    color: var(--text);
    border-radius: 2px;
    padding: 0 1px;
  }
  .typeMissed {
    background: ${palette.typeMissedBg};
    color: var(--text-muted);
    border-radius: 2px;
    padding: 0 1px;
  }`
}

export interface BuildPersistentStudyFrameParams {
  side: 'front' | 'back'
  initialIsDark: boolean
  initialLegacyFontCss?: string
  enableGestures?: boolean
}

/**
 * Builds a persistent sandboxed study `<iframe>` shell mounted ONCE per StudyScreen
 * session. Keeping this document alive across cards & Front/Back flips preserves
 * `document.fonts` in memory so custom fonts never flash (zero FOUT) between cards.
 *
 * Parent updates the shell via lightweight `postMessage` calls:
 * - `{ type: 'kioku-set-theme', isDark, themeCss }`
 * - `{ type: 'kioku-set-fonts', fontsKey, legacyFontCss, driveFonts }`
 * - `{ type: 'kioku-render-card', cardId, html, cardCss, images, resetScroll, focusTypeans }`
 * - `{ type: 'kioku-inject-images', cardId, images }`
 * - `{ type: 'kioku-focus-typeans' }`
 * - `{ type: 'kioku-gesture-config', enabled, leftDeadzonePx, rightDeadzonePx }`
 */
export function buildPersistentStudyFrameSrcDoc(
  params: BuildPersistentStudyFrameParams,
): string {
  const nightClasses = params.initialIsDark ? 'nightMode night_mode' : ''
  const bodyClass = nightClasses ? `card ${nightClasses}` : 'card'
  const initialThemeCss = buildCardThemeCss(params.initialIsDark).replace(
    /<\/style/gi,
    '<\\/style',
  )
  const initialLegacyFontCss = (params.initialLegacyFontCss ?? '').replace(
    /<\/style/gi,
    '<\\/style',
  )
  const serializedSide = JSON.stringify(params.side)
  const serializedInitialDark = JSON.stringify(params.initialIsDark)
  const serializedInitialLegacy = JSON.stringify(
    params.initialLegacyFontCss ?? '',
  ).replace(/<\/script/gi, '<\\/script')
  const gestureCss = params.enableGestures
    ? `
  html, body {
    touch-action: pan-y;
    overscroll-behavior-x: none;
  }`
    : ''
  const gestureScript = params.enableGestures
    ? buildIframeGestureScript(params.side).replace(/<\/script/gi, '<\\/script')
    : ''

  return `<!doctype html>
<html class="${nightClasses}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;500;600;700&family=Noto+Serif+JP:wght@500;600;700&display=swap" rel="stylesheet" />
<style id="kioku-base-styles">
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
    font-family: "Noto Sans JP", sans-serif;
  }${gestureCss}
  img {
    max-width: 100%;
    height: auto;
  }
  img[data-kioku-img]:not([src]) {
    opacity: 0;
  }
  .kioku-typeans-wrap {
    margin: 14px auto 4px;
    max-width: 380px;
  }
  input#typeans {
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text);
    font-family: inherit;
    font-size: 16px;
    line-height: 1.4;
    outline: none;
    transition: border-color 120ms ease;
  }
  input#typeans:focus {
    border-color: var(--accent);
  }
  code#typeans.kioku-typeans-diff {
    display: inline-block;
    margin: 10px 0;
    padding: 8px 14px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 17px;
    line-height: 1.7;
    white-space: pre-wrap;
    word-break: break-word;
  }
  #typearrow {
    color: var(--text-muted);
    font-size: 13px;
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
</style>
<style id="kioku-theme-styles">
${initialThemeCss}
</style>
<style id="kioku-legacy-fonts">
${initialLegacyFontCss}
</style>
<style id="kioku-card-css"></style>
</head>
<body class="${bodyClass}"><div id="qa"></div>
<script>
(function () {
  var SIDE = ${serializedSide};
  var FRAME_ID = SIDE;
  var lastIsDark = ${serializedInitialDark};
  var lastLegacyFontCss = ${serializedInitialLegacy};
  var lastCardCss = '';
  var currentCardId = '';
  var registeredFontKeys = Object.create(null);

  var themeStyleEl = document.getElementById('kioku-theme-styles');
  var legacyFontStyleEl = document.getElementById('kioku-legacy-fonts');
  var cardCssStyleEl = document.getElementById('kioku-card-css');
  var qaEl = document.getElementById('qa');

  function applyImages(images) {
    if (!images || typeof images !== 'object' || !qaEl) return;
    var imgs = qaEl.querySelectorAll('img[data-kioku-img]');
    for (var j = 0; j < imgs.length; j += 1) {
      var img = imgs[j];
      var key = img.getAttribute('data-kioku-img');
      if (key && Object.prototype.hasOwnProperty.call(images, key)) {
        var dataUrl = images[key];
        if (typeof dataUrl === 'string' && img.getAttribute('src') !== dataUrl) {
          img.setAttribute('src', dataUrl);
        }
      }
    }
  }

  function runInlineScripts(container) {
    if (!container) return;
    var scripts = container.querySelectorAll('script');
    for (var i = 0; i < scripts.length; i += 1) {
      var oldScript = scripts[i];
      var newScript = document.createElement('script');
      for (var a = 0; a < oldScript.attributes.length; a += 1) {
        var attr = oldScript.attributes[a];
        newScript.setAttribute(attr.name, attr.value);
      }
      newScript.textContent = oldScript.textContent || '';
      if (oldScript.parentNode) {
        oldScript.parentNode.replaceChild(newScript, oldScript);
      }
    }
  }

  function wireTypeAnswerInput() {
    var input = document.getElementById('typeans');
    if (!input || input.tagName !== 'INPUT') return;
    if (input.getAttribute('data-kioku-wired') === '1') return;
    input.setAttribute('data-kioku-wired', '1');

    input.addEventListener('input', function () {
      if (window.parent) {
        window.parent.postMessage({
          type: 'kioku-typeans-change',
          frameId: FRAME_ID,
          value: input.value
        }, '*');
      }
    });

    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (window.parent) {
          window.parent.postMessage({
            type: 'kioku-typeans-submit',
            frameId: FRAME_ID,
            value: input.value
          }, '*');
        }
      }
    });

    input.addEventListener('focus', function () {
      if (window.parent) {
        window.parent.postMessage({ type: 'kioku-typeans-focus', frameId: FRAME_ID }, '*');
      }
    });

    input.addEventListener('blur', function () {
      if (window.parent) {
        window.parent.postMessage({ type: 'kioku-typeans-blur', frameId: FRAME_ID }, '*');
      }
    });
  }

  function notifyFontsReady(fontsKey) {
    if (window.parent) {
      window.parent.postMessage({
        type: 'kioku-fonts-ready',
        side: SIDE,
        fontsKey: fontsKey
      }, '*');
    }
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'kioku-focus-typeans') {
      var typeInput = document.getElementById('typeans');
      if (typeInput && typeInput.tagName === 'INPUT') {
        try { typeInput.focus(); } catch (_err) {}
      }
      return;
    }

    if (data.type === 'kioku-set-theme') {
      var nextDark = Boolean(data.isDark);
      if (nextDark !== lastIsDark) {
        lastIsDark = nextDark;
        if (themeStyleEl && typeof data.themeCss === 'string') {
          themeStyleEl.textContent = data.themeCss;
        }
        var nightCls = nextDark ? 'nightMode night_mode' : '';
        document.documentElement.className = nightCls;
        document.body.className = nightCls ? ('card ' + nightCls) : 'card';
      }
      return;
    }

    if (data.type === 'kioku-set-fonts') {
      var fontsKey = typeof data.fontsKey === 'string' ? data.fontsKey : '';
      var legacyChanged = false;
      if (typeof data.legacyFontCss === 'string' && data.legacyFontCss !== lastLegacyFontCss) {
        lastLegacyFontCss = data.legacyFontCss;
        if (legacyFontStyleEl) {
          legacyFontStyleEl.textContent = data.legacyFontCss;
        }
        legacyChanged = true;
      }

      var pendingLoads = [];
      if (Array.isArray(data.driveFonts) && typeof FontFace === 'function' && document.fonts) {
        for (var i = 0; i < data.driveFonts.length; i += 1) {
          var entry = data.driveFonts[i];
          if (!entry || typeof entry.familyName !== 'string' || !entry.bytes) continue;
          var key = typeof entry.key === 'string' ? entry.key : entry.familyName;
          if (registeredFontKeys[key]) continue;
          registeredFontKeys[key] = true;
          try {
            (function (fontKey, familyName, bytes) {
              var face = new FontFace(familyName, bytes, { display: 'block' });
              var p = face.load().then(function (loaded) {
                document.fonts.add(loaded);
              }).catch(function () {
                delete registeredFontKeys[fontKey];
              });
              pendingLoads.push(p);
            })(key, entry.familyName, entry.bytes);
          } catch (_err) {
            delete registeredFontKeys[key];
          }
        }
      }

      if (pendingLoads.length === 0 && !legacyChanged) {
        if (!document.fonts || document.fonts.status === 'loaded') {
          notifyFontsReady(fontsKey);
          return;
        }
      }

      var settled = false;
      var finish = function () {
        if (settled) return;
        settled = true;
        notifyFontsReady(fontsKey);
      };
      var timeoutId = window.setTimeout(finish, 350);
      Promise.all(pendingLoads).then(function () {
        if (document.fonts && document.fonts.ready) {
          return document.fonts.ready;
        }
      }).catch(function () {}).then(function () {
        window.clearTimeout(timeoutId);
        finish();
      });
      return;
    }

    if (data.type === 'kioku-render-card') {
      if (typeof data.cardCss === 'string' && data.cardCss !== lastCardCss) {
        lastCardCss = data.cardCss;
        if (cardCssStyleEl) {
          cardCssStyleEl.textContent = data.cardCss;
        }
      }
      currentCardId = typeof data.cardId === 'string' ? data.cardId : '';
      if (qaEl && typeof data.html === 'string') {
        qaEl.innerHTML = data.html;
        runInlineScripts(qaEl);
      }
      if (data.images) {
        applyImages(data.images);
      }
      wireTypeAnswerInput();
      if (data.resetScroll) {
        try {
          window.scrollTo(0, 0);
          document.documentElement.scrollTop = 0;
          document.body.scrollTop = 0;
        } catch (_err) {}
      }
      if (data.focusTypeans) {
        var inp = document.getElementById('typeans');
        if (inp && inp.tagName === 'INPUT') {
          try { inp.focus(); } catch (_err) {}
        }
      }
      return;
    }

    if (data.type === 'kioku-inject-images') {
      if (typeof data.cardId === 'string' && data.cardId === currentCardId) {
        applyImages(data.images);
      }
      return;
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

  function notifyShellReady() {
    if (window.parent) {
      window.parent.postMessage({ type: 'kioku-shell-ready', side: SIDE }, '*');
    }
  }

  notifyShellReady();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', notifyShellReady, { once: true });
  }${gestureScript}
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
  const roundedMinutes = Math.round(diffMinutes)
  if (roundedMinutes < 60) {
    return `${roundedMinutes}m`
  }

  const diffHours = diffMinutes / 60
  const roundedHours = Math.round(diffHours)
  if (roundedHours < 24) {
    return `${roundedHours}h`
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
 * Returns the next 4:00 AM in local time for burying a card / study-day rollover.
 */
export function getNextFourAmLocal(now: Date = new Date()): Date {
  return getNextStudyDayRollover(now)
}
