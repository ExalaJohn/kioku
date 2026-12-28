import type { CardTemplate, NoteType, NoteTypeKind } from '../types/kioku'
import { getDeckLeafName } from './deckTree.ts'

const SOUND_TAG_REGEX = /\[sound:[^\]]+\]/gi

export interface TemplateRenderContext {
  noteType: Pick<NoteType, 'name' | 'kind' | 'templates' | 'fields'>
  fields: Record<string, string>
  ord: number
  tags?: readonly string[]
  deckFullName?: string
  cardTypeName?: string
  typedAnswer?: string
}

export interface RenderedCardSides {
  frontHtml: string
  backHtml: string
  hasTypeAnswer: boolean
}

export function getCardTemplateForOrd(
  noteType: Pick<NoteType, 'kind' | 'templates'> & {
    front_template?: string
    back_template?: string
  },
  ord: number,
): CardTemplate {
  const templates = noteType.templates ?? []
  if (templates.length > 0) {
    if (noteType.kind === 'cloze') {
      return templates[0]
    }
    const byOrd = templates.find((t) => t.ord === ord)
    if (byOrd) return byOrd
    return templates[ord] ?? templates[0]
  }

  return {
    id: 'fallback-0',
    name: noteType.kind === 'cloze' ? 'Cloze' : 'Card 1',
    ord: 0,
    qfmt: noteType.front_template ?? '',
    afmt: noteType.back_template ?? '',
    deck_override_id: null,
  }
}

export function getCardTypeName(
  noteType: Pick<NoteType, 'kind' | 'templates'>,
  ord: number,
): string {
  if (noteType.kind === 'cloze') {
    return `Cloze ${ord + 1}`
  }
  const tpl = noteType.templates.find((t) => t.ord === ord) ?? noteType.templates[ord]
  return tpl?.name?.trim() || `Card ${ord + 1}`
}

export function stripSoundTags(html: string): string {
  return html.replace(SOUND_TAG_REGEX, '')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

export function stripHtmlToPlainText(html: string): string {
  if (!html) return ''
  const withoutSounds = stripSoundTags(html)
  const withLineSpaces = withoutSounds
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(div|p|li|tr|h[1-6])>/gi, ' ')
    .replace(/<[^>]*>/g, '')
  return decodeHtmlEntities(withLineSpaces).replace(/\s+/g, ' ').trim()
}

function isFieldTruthy(rawValue: string): boolean {
  if (!rawValue) return false
  if (/<img\b/i.test(rawValue) || SOUND_TAG_REGEX.test(rawValue)) {
    SOUND_TAG_REGEX.lastIndex = 0
    return true
  }
  SOUND_TAG_REGEX.lastIndex = 0
  return stripHtmlToPlainText(rawValue).length > 0
}

/**
 * Scans `text` for Anki cloze deletions `{{cN::answer}}` and `{{cN::answer::hint}}`.
 * Supports multiline content, HTML inside answer/hint, and nested single braces.
 */
interface ClozeMatch {
  start: number
  end: number
  ordinal: number
  answer: string
  hint: string
}

function findClozeMatches(text: string): ClozeMatch[] {
  const matches: ClozeMatch[] = []
  const openRegex = /\{\{c([1-9]\d*)::/g
  let searchFrom = 0

  while (searchFrom < text.length) {
    openRegex.lastIndex = searchFrom
    const openMatch = openRegex.exec(text)
    if (!openMatch) break

    const start = openMatch.index
    const ordinal = Number.parseInt(openMatch[1], 10)
    const bodyStart = openMatch.index + openMatch[0].length
    const closeIdx = text.indexOf('}}', bodyStart)
    if (closeIdx === -1) break

    const body = text.slice(bodyStart, closeIdx)
    const hintSepIdx = body.indexOf('::')
    const answer = hintSepIdx === -1 ? body : body.slice(0, hintSepIdx)
    const hint = hintSepIdx === -1 ? '' : body.slice(hintSepIdx + 2)

    matches.push({
      start,
      end: closeIdx + 2,
      ordinal,
      answer,
      hint,
    })

    searchFrom = closeIdx + 2
  }

  return matches
}

/**
 * Extracts all unique positive cloze ordinals (1-based `N` from `{{cN::...}}`)
 * present in a field value.
 */
export function extractClozeNumbers(text: string): number[] {
  const nums = new Set<number>()
  for (const m of findClozeMatches(text)) {
    if (m.ordinal >= 1) {
      nums.add(m.ordinal)
    }
  }
  return Array.from(nums).sort((a, b) => a - b)
}

/**
 * Renders `{{cloze:Field}}` for the active card `ord` (`N = ord + 1`).
 * - Front: active `cN` renders `<span class="cloze">[hint]</span>` or `[...]`;
 *   all other `cM` (`M !== N`) render plain `answer`.
 * - Back: active `cN` renders `<span class="cloze">answer</span>`;
 *   all other `cM` render plain `answer`.
 */
export function renderClozeField(
  rawText: string,
  activeOrdinal: number,
  side: 'front' | 'back',
): string {
  const matches = findClozeMatches(rawText)
  if (matches.length === 0) return rawText

  let out = ''
  let cursor = 0

  for (const m of matches) {
    out += rawText.slice(cursor, m.start)
    if (m.ordinal === activeOrdinal) {
      if (side === 'front') {
        const displayHint = m.hint.trim() ? m.hint : '...'
        out += `<span class="cloze" data-ordinal="${m.ordinal}">[${displayHint}]</span>`
      } else {
        out += `<span class="cloze" data-ordinal="${m.ordinal}">${m.answer}</span>`
      }
    } else {
      out += m.answer
    }
    cursor = m.end
  }

  out += rawText.slice(cursor)
  return out
}

/**
 * Extracts the plain-text answer(s) of the active cloze ordinal for `{{type:cloze:Field}}`.
 */
function extractActiveClozePlainAnswer(
  rawText: string,
  activeOrdinal: number,
): string {
  const answers = findClozeMatches(rawText)
    .filter((m) => m.ordinal === activeOrdinal)
    .map((m) => stripHtmlToPlainText(m.answer))
    .filter(Boolean)
  if (answers.length > 0) {
    return answers.join(', ')
  }
  return stripHtmlToPlainText(rawText)
}

type DiffOp =
  | { kind: 'equal'; ch: string }
  | { kind: 'bad'; ch: string }
  | { kind: 'missed'; ch: string }

/**
 * Computes Anki-style character-level LCS diff between `typed` and `expected`.
 */
function computeCharacterDiff(typed: string, expected: string): DiffOp[] {
  const a = Array.from(typed)
  const b = Array.from(expected)
  const m = a.length
  const n = b.length

  // Guard pathological huge field lengths so diff stays instant
  if (m * n > 250_000) {
    if (typed === expected) {
      return a.map((ch) => ({ kind: 'equal', ch }))
    }
    return [
      ...a.map((ch): DiffOp => ({ kind: 'bad', ch })),
      ...b.map((ch): DiffOp => ({ kind: 'missed', ch })),
    ]
  }

  // dp table of size (m + 1) x (n + 1) using flat Int32Array
  const cols = n + 1
  const dp = new Int32Array((m + 1) * cols)

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1
      } else {
        const down = dp[(i + 1) * cols + j]
        const right = dp[i * cols + (j + 1)]
        dp[i * cols + j] = down >= right ? down : right
      }
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'equal', ch: a[i] })
      i += 1
      j += 1
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      ops.push({ kind: 'bad', ch: a[i] })
      i += 1
    } else {
      ops.push({ kind: 'missed', ch: b[j] })
      j += 1
    }
  }
  while (i < m) {
    ops.push({ kind: 'bad', ch: a[i] })
    i += 1
  }
  while (j < n) {
    ops.push({ kind: 'missed', ch: b[j] })
    j += 1
  }

  return ops
}

function wrapRuns(parts: Array<{ cls: string; text: string }>): string {
  const merged: Array<{ cls: string; text: string }> = []
  for (const part of parts) {
    const last = merged[merged.length - 1]
    if (last && last.cls === part.cls) {
      last.text += part.text
    } else {
      merged.push({ ...part })
    }
  }
  return merged
    .map((p) => `<span class="${p.cls}">${escapeHtml(p.text)}</span>`)
    .join('')
}

/**
 * Renders Anki's `{{type:Field}}` diff HTML on the Answer side using
 * `.typeGood`, `.typeBad`, and `.typeMissed`.
 */
export function renderTypeAnswerDiff(
  typedRaw: string,
  expectedPlainText: string,
): string {
  const typed = typedRaw.trim()
  const expected = expectedPlainText.trim()

  if (!expected) {
    return ''
  }

  if (!typed) {
    return `<code id="typeans" class="kioku-typeans-diff"><span class="typeMissed">${escapeHtml(expected)}</span></code>`
  }

  if (typed === expected) {
    return `<code id="typeans" class="kioku-typeans-diff"><span class="typeGood">${escapeHtml(expected)}</span></code>`
  }

  const ops = computeCharacterDiff(typed, expected)
  const givenRuns: Array<{ cls: string; text: string }> = []
  const expectedRuns: Array<{ cls: string; text: string }> = []

  for (const op of ops) {
    if (op.kind === 'equal') {
      givenRuns.push({ cls: 'typeGood', text: op.ch })
      expectedRuns.push({ cls: 'typeGood', text: op.ch })
    } else if (op.kind === 'bad') {
      givenRuns.push({ cls: 'typeBad', text: op.ch })
    } else {
      givenRuns.push({ cls: 'typeMissed', text: '-' })
      expectedRuns.push({ cls: 'typeMissed', text: op.ch })
    }
  }

  return `<code id="typeans" class="kioku-typeans-diff">${wrapRuns(givenRuns)}<br><span id="typearrow">↓</span><br>${wrapRuns(expectedRuns)}</code>`
}

function lookupFieldValue(
  fields: Record<string, string>,
  fieldName: string,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(fields, fieldName)) {
    return fields[fieldName] ?? ''
  }
  const lower = fieldName.toLowerCase()
  for (const [k, v] of Object.entries(fields)) {
    if (k.toLowerCase() === lower) {
      return v ?? ''
    }
  }
  return undefined
}

function resolveSpecialOrFieldValue(
  key: string,
  ctx: TemplateRenderContext,
): string {
  switch (key) {
    case 'Tags':
      return (ctx.tags ?? []).join(' ')
    case 'Type':
      return ctx.noteType.name
    case 'Deck':
      return ctx.deckFullName ?? ''
    case 'Subdeck':
      return ctx.deckFullName ? getDeckLeafName(ctx.deckFullName) : ''
    case 'Card':
      return ctx.cardTypeName ?? getCardTypeName(ctx.noteType, ctx.ord)
    default:
      return lookupFieldValue(ctx.fields, key) ?? ''
  }
}

interface Token {
  type: 'text' | 'tag'
  raw: string
  prefix?: '#' | '^' | '/'
  body?: string
}

function tokenizeTemplate(template: string): Token[] {
  const tokens: Token[] = []
  const tagRegex = /\{\{([#^/])?\s*([^{}]+?)\s*\}\}/g
  let lastIndex = 0
  let match: RegExpExecArray | null = tagRegex.exec(template)

  while (match !== null) {
    if (match.index > lastIndex) {
      tokens.push({
        type: 'text',
        raw: template.slice(lastIndex, match.index),
      })
    }

    const prefix = match[1] as '#' | '^' | '/' | undefined
    const body = (match[2] ?? '').trim()
    tokens.push({
      type: 'tag',
      raw: match[0],
      prefix,
      body,
    })

    lastIndex = match.index + match[0].length
    match = tagRegex.exec(template)
  }

  if (lastIndex < template.length) {
    tokens.push({
      type: 'text',
      raw: template.slice(lastIndex),
    })
  }

  return tokens
}

interface EvalState {
  hasTypeAnswer: boolean
  hasActiveNonEmptyTypeField: boolean
  suppressTypeInput: boolean
}

function evaluateTokens(
  tokens: readonly Token[],
  startIdx: number,
  endIdx: number,
  ctx: TemplateRenderContext,
  side: 'front' | 'back',
  frontSideHtml: string | undefined,
  state: EvalState,
): string {
  let out = ''
  let i = startIdx

  while (i < endIdx) {
    const token = tokens[i]
    if (token.type === 'text') {
      out += token.raw
      i += 1
      continue
    }

    const body = token.body ?? ''

    // Conditional open: {{#Field}} or {{^Field}}
    if (token.prefix === '#' || token.prefix === '^') {
      const condKey = body
      const isPositive = token.prefix === '#'
      let depth = 1
      let closeIdx = -1

      for (let j = i + 1; j < endIdx; j += 1) {
        const inner = tokens[j]
        if (inner.type !== 'tag') continue
        const innerBody = inner.body ?? ''
        if (
          (inner.prefix === '#' || inner.prefix === '^') &&
          innerBody === condKey
        ) {
          depth += 1
        } else if (inner.prefix === '/' && innerBody === condKey) {
          depth -= 1
          if (depth === 0) {
            closeIdx = j
            break
          }
        }
      }

      if (closeIdx === -1) {
        // Unclosed conditional: ignore the opening tag and continue
        i += 1
        continue
      }

      const condVal = resolveSpecialOrFieldValue(condKey, ctx)
      const truthy = isFieldTruthy(condVal)
      const shouldRender = isPositive ? truthy : !truthy

      if (shouldRender) {
        out += evaluateTokens(
          tokens,
          i + 1,
          closeIdx,
          ctx,
          side,
          frontSideHtml,
          state,
        )
      }

      i = closeIdx + 1
      continue
    }

    // Stray closing tag
    if (token.prefix === '/') {
      i += 1
      continue
    }

    // Regular or filtered tag: {{Field}}, {{FrontSide}}, {{cloze:Text}}, {{type:Back}}, etc.
    if (body === 'FrontSide') {
      if (side === 'back' && frontSideHtml !== undefined) {
        out += stripSoundTags(frontSideHtml)
      }
      i += 1
      continue
    }

    const parts = body.split(':').map((p) => p.trim())
    const fieldName = parts[parts.length - 1] ?? ''
    const filters = parts.slice(0, -1).map((f) => f.toLowerCase())

    const hasTypeFilter = filters.includes('type')
    const hasClozeFilter = filters.includes('cloze')
    const hasTextFilter = filters.includes('text')

    if (hasTypeFilter) {
      const rawFieldVal = resolveSpecialOrFieldValue(fieldName, ctx)
      const expectedText = hasClozeFilter
        ? extractActiveClozePlainAnswer(rawFieldVal, ctx.ord + 1)
        : stripHtmlToPlainText(rawFieldVal)

      state.hasTypeAnswer = true
      if (expectedText.length > 0) {
        state.hasActiveNonEmptyTypeField = true
      }

      if (side === 'front') {
        if (!state.suppressTypeInput) {
          out += `<div class="kioku-typeans-wrap"><input id="typeans" type="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="Type answer…" data-kioku-typeans="1" /></div>`
        }
      } else {
        out += renderTypeAnswerDiff(ctx.typedAnswer ?? '', expectedText)
      }
      i += 1
      continue
    }

    let value = resolveSpecialOrFieldValue(fieldName, ctx)

    if (hasClozeFilter) {
      value = renderClozeField(value, ctx.ord + 1, side)
    }

    if (hasTextFilter) {
      value = escapeHtml(stripHtmlToPlainText(value))
    }

    out += value
    i += 1
  }

  return out
}

/**
 * Renders both Front and Back HTML for a specific card (`ctx.ord`) using exact
 * Anki template semantics.
 */
export function renderAnkiCardSides(
  ctx: TemplateRenderContext,
  overrideTemplate?: Pick<CardTemplate, 'qfmt' | 'afmt'>,
): RenderedCardSides {
  const tpl = overrideTemplate ?? getCardTemplateForOrd(ctx.noteType, ctx.ord)
  const frontTokens = tokenizeTemplate(tpl.qfmt)
  const backTokens = tokenizeTemplate(tpl.afmt)

  const frontState: EvalState = {
    hasTypeAnswer: false,
    hasActiveNonEmptyTypeField: false,
    suppressTypeInput: false,
  }
  const frontHtml = evaluateTokens(
    frontTokens,
    0,
    frontTokens.length,
    ctx,
    'front',
    undefined,
    frontState,
  )

  // On Back, {{FrontSide}} should NOT re-render the editable <input id="typeans">
  // when Back itself has {{type:...}} (matches Anki's behavior where FrontSide strips type input).
  const backContainsType = /\{\{\s*(?:[^{}:]+:)*type:/i.test(tpl.afmt)
  let frontSideForBack = frontHtml
  if (backContainsType && frontState.hasTypeAnswer) {
    const cleanFrontState: EvalState = {
      hasTypeAnswer: false,
      hasActiveNonEmptyTypeField: false,
      suppressTypeInput: true,
    }
    frontSideForBack = evaluateTokens(
      frontTokens,
      0,
      frontTokens.length,
      ctx,
      'front',
      undefined,
      cleanFrontState,
    )
  }

  const backState: EvalState = {
    hasTypeAnswer: frontState.hasTypeAnswer,
    hasActiveNonEmptyTypeField: frontState.hasActiveNonEmptyTypeField,
    suppressTypeInput: false,
  }
  const backHtml = evaluateTokens(
    backTokens,
    0,
    backTokens.length,
    ctx,
    'back',
    frontSideForBack,
    backState,
  )

  return {
    frontHtml,
    backHtml,
    hasTypeAnswer: frontState.hasTypeAnswer || backState.hasTypeAnswer,
  }
}

/**
 * Extracts all field names referenced via `{{cloze:FieldName}}` (or `{{type:cloze:FieldName}}`)
 * in a template string.
 */
export function extractClozeFieldNames(template: string): string[] {
  const names = new Set<string>()
  const tokens = tokenizeTemplate(template)
  for (const token of tokens) {
    if (token.type !== 'tag' || token.prefix) continue
    const body = token.body ?? ''
    const parts = body.split(':').map((p) => p.trim())
    if (parts.length < 2) continue
    const filters = parts.slice(0, -1).map((f) => f.toLowerCase())
    if (filters.includes('cloze')) {
      const fieldName = parts[parts.length - 1]
      if (fieldName) names.add(fieldName)
    }
  }
  return Array.from(names)
}

function isRenderedFrontNonEmpty(
  renderedHtml: string,
  hasActiveNonEmptyTypeField: boolean,
): boolean {
  if (hasActiveNonEmptyTypeField) return true
  if (/<img\b/i.test(renderedHtml)) return true
  if (/\[sound:[^\]]+\]/i.test(renderedHtml)) return true
  return stripHtmlToPlainText(renderedHtml).length > 0
}

/**
 * Computes the exact sorted list of valid 0-indexed card `ord`s that should exist
 * for a note with the given `noteType` and `fields`:
 * - `standard`: renders each template's `qfmt`; valid iff output has visible text,
 *   `<img`, `[sound:`, or active `{{type:Field}}` referencing a non-empty field.
 * - `cloze`: inspects all fields referenced by `{{cloze:FieldName}}` in `templates[0].qfmt`,
 *   extracts unique positive integers `N` from `{{cN::...}}`, returns sorted `N - 1`.
 */
export function computeExpectedCardOrds(
  noteType: Pick<NoteType, 'name' | 'kind' | 'templates' | 'fields'> & {
    front_template?: string
    back_template?: string
  },
  fields: Record<string, string>,
  tags?: readonly string[],
): number[] {
  const kind: NoteTypeKind = noteType.kind ?? 'standard'

  if (kind === 'cloze') {
    const qfmt = noteType.templates[0]?.qfmt ?? noteType.front_template ?? ''
    const clozeFields = extractClozeFieldNames(qfmt)
    const ordSet = new Set<number>()

    for (const fieldName of clozeFields) {
      const raw = lookupFieldValue(fields, fieldName) ?? ''
      for (const n of extractClozeNumbers(raw)) {
        ordSet.add(n - 1)
      }
    }

    return Array.from(ordSet).sort((a, b) => a - b)
  }

  const sortedTemplates = [...noteType.templates].sort((a, b) => a.ord - b.ord)
  const validOrds: number[] = []

  for (const tpl of sortedTemplates) {
    const tokens = tokenizeTemplate(tpl.qfmt)
    const state: EvalState = {
      hasTypeAnswer: false,
      hasActiveNonEmptyTypeField: false,
      suppressTypeInput: true,
    }
    const rendered = evaluateTokens(
      tokens,
      0,
      tokens.length,
      {
        noteType,
        fields,
        ord: tpl.ord,
        tags,
        cardTypeName: tpl.name,
      },
      'front',
      undefined,
      state,
    )

    if (isRenderedFrontNonEmpty(rendered, state.hasActiveNonEmptyTypeField)) {
      validOrds.push(tpl.ord)
    }
  }

  return validOrds
}
