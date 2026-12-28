import type { CardTemplate, NoteType, NoteTypeKind } from '../types/kioku'

export const BASE_CARD_CSS = `.card {
  font-family: 'Noto Sans JP', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 20px;
  line-height: 1.6;
  text-align: center;
  color: var(--text);
  background-color: var(--surface);
  padding: 24px;
}

hr#answer {
  border: none;
  border-top: 1px solid var(--border);
  margin: 20px 0;
}`

export const CLOZE_CARD_CSS = `${BASE_CARD_CSS}

.cloze {
  font-weight: 700;
  color: #2B4C7E;
}

.nightMode .cloze {
  color: #749AD1;
}`

export interface DefaultNoteTypePreset {
  key:
    | 'basic'
    | 'basic-reversed'
    | 'basic-optional-reversed'
    | 'basic-type-answer'
    | 'cloze'
  name: string
  description: string
  kind: NoteTypeKind
  fields: string[]
  templates: Array<{
    name: string
    ord: number
    qfmt: string
    afmt: string
  }>
  css: string
}

export const DEFAULT_NOTE_TYPE_PRESETS: ReadonlyArray<DefaultNoteTypePreset> = [
  {
    key: 'basic',
    name: 'Basic',
    description: 'Standard front-to-back card.',
    kind: 'standard',
    fields: ['Front', 'Back'],
    templates: [
      {
        name: 'Card 1',
        ord: 0,
        qfmt: '{{Front}}',
        afmt: '{{FrontSide}}\n<hr id="answer">\n{{Back}}',
      },
    ],
    css: BASE_CARD_CSS,
  },
  {
    key: 'basic-reversed',
    name: 'Basic (and reversed card)',
    description: 'Generates both Front → Back and Back → Front cards.',
    kind: 'standard',
    fields: ['Front', 'Back'],
    templates: [
      {
        name: 'Card 1',
        ord: 0,
        qfmt: '{{Front}}',
        afmt: '{{FrontSide}}\n<hr id="answer">\n{{Back}}',
      },
      {
        name: 'Card 2',
        ord: 1,
        qfmt: '{{Back}}',
        afmt: '{{FrontSide}}\n<hr id="answer">\n{{Front}}',
      },
    ],
    css: BASE_CARD_CSS,
  },
  {
    key: 'basic-optional-reversed',
    name: 'Basic (optional reversed card)',
    description:
      'Generates a reversed card only when the "Add Reverse" field is non-empty.',
    kind: 'standard',
    fields: ['Front', 'Back', 'Add Reverse'],
    templates: [
      {
        name: 'Card 1',
        ord: 0,
        qfmt: '{{Front}}',
        afmt: '{{FrontSide}}\n<hr id="answer">\n{{Back}}',
      },
      {
        name: 'Card 2',
        ord: 1,
        qfmt: '{{#Add Reverse}}{{Back}}{{/Add Reverse}}',
        afmt: '{{FrontSide}}\n<hr id="answer">\n{{Front}}',
      },
    ],
    css: BASE_CARD_CSS,
  },
  {
    key: 'basic-type-answer',
    name: 'Basic (type in the answer)',
    description: 'Lets you type your answer and shows a character-level diff.',
    kind: 'standard',
    fields: ['Front', 'Back'],
    templates: [
      {
        name: 'Card 1',
        ord: 0,
        qfmt: '{{Front}}\n<br>\n{{type:Back}}',
        afmt: '{{FrontSide}}\n<hr id="answer">\n{{type:Back}}',
      },
    ],
    css: BASE_CARD_CSS,
  },
  {
    key: 'cloze',
    name: 'Cloze',
    description: 'Fill-in-the-blank deletions using {{c1::answer}} or {{c1::answer::hint}}.',
    kind: 'cloze',
    fields: ['Text', 'Back Extra'],
    templates: [
      {
        name: 'Cloze',
        ord: 0,
        qfmt: '{{cloze:Text}}',
        afmt: '{{cloze:Text}}<br>\n{{Back Extra}}',
      },
    ],
    css: CLOZE_CARD_CSS,
  },
]

export function generateTemplateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function suggestUniqueNoteTypeName(
  baseName: string,
  existingNames: readonly string[],
): string {
  const existingLower = new Set(existingNames.map((n) => n.trim().toLowerCase()))
  const cleanBase = baseName.trim() || 'Note Type'
  if (!existingLower.has(cleanBase.toLowerCase())) {
    return cleanBase
  }
  let counter = 2
  while (existingLower.has(`${cleanBase} (${counter})`.toLowerCase())) {
    counter += 1
  }
  return `${cleanBase} (${counter})`
}

export interface NoteTypeBuildPayload {
  name: string
  kind: NoteTypeKind
  fields: string[]
  templates: CardTemplate[]
  front_template: string
  back_template: string
  css: string
}

export function buildNoteTypeFromPreset(
  preset: DefaultNoteTypePreset,
  customName?: string,
): NoteTypeBuildPayload {
  const templates: CardTemplate[] = preset.templates.map((tpl, index) => ({
    id: generateTemplateId(),
    name: tpl.name,
    ord: index,
    qfmt: tpl.qfmt,
    afmt: tpl.afmt,
    deck_override_id: null,
  }))

  return {
    name: (customName ?? preset.name).trim(),
    kind: preset.kind,
    fields: [...preset.fields],
    templates,
    front_template: templates[0]?.qfmt ?? '',
    back_template: templates[0]?.afmt ?? '',
    css: preset.css,
  }
}

export function cloneNoteTypePayload(
  source: NoteType,
  newName: string,
): NoteTypeBuildPayload {
  const templates: CardTemplate[] = source.templates
    .slice()
    .sort((a, b) => a.ord - b.ord)
    .map((tpl, index) => ({
      id: generateTemplateId(),
      name: tpl.name,
      ord: index,
      qfmt: tpl.qfmt,
      afmt: tpl.afmt,
      deck_override_id: tpl.deck_override_id ?? null,
    }))

  return {
    name: newName.trim(),
    kind: source.kind,
    fields: [...source.fields],
    templates,
    front_template: templates[0]?.qfmt ?? source.front_template,
    back_template: templates[0]?.afmt ?? source.back_template,
    css: source.css,
  }
}
