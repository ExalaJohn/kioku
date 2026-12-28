import type { CardFlag } from '../types/kioku'

export interface CardFlagMeta {
  value: CardFlag
  name: string
  slug: string
  /** Muted pigment swatch color in Light (Washi) & Dark (Sumi) via Tailwind classes */
  dotClass: string
  badgeClass: string
  textClass: string
}

export const CARD_FLAGS: Readonly<Record<CardFlag, CardFlagMeta>> = {
  0: {
    value: 0,
    name: 'None',
    slug: 'none',
    dotClass: 'bg-transparent border border-border',
    badgeClass: 'border-border bg-bg text-text-muted',
    textClass: 'text-text-muted',
  },
  1: {
    value: 1,
    name: 'Red',
    slug: 'red',
    dotClass: 'bg-[#C83E2B] dark:bg-[#DF5A47]',
    badgeClass:
      'border-[#C83E2B]/40 bg-[#C83E2B]/12 text-[#C83E2B] dark:border-[#DF5A47]/45 dark:bg-[#DF5A47]/15 dark:text-[#DF5A47]',
    textClass: 'text-[#C83E2B] dark:text-[#DF5A47]',
  },
  2: {
    value: 2,
    name: 'Orange',
    slug: 'orange',
    dotClass: 'bg-[#CC6D22] dark:bg-[#E58E45]',
    badgeClass:
      'border-[#CC6D22]/40 bg-[#CC6D22]/12 text-[#B85E18] dark:border-[#E58E45]/45 dark:bg-[#E58E45]/15 dark:text-[#E58E45]',
    textClass: 'text-[#B85E18] dark:text-[#E58E45]',
  },
  3: {
    value: 3,
    name: 'Green',
    slug: 'green',
    dotClass: 'bg-[#467355] dark:bg-[#669977]',
    badgeClass:
      'border-[#467355]/40 bg-[#467355]/12 text-[#3D654B] dark:border-[#669977]/45 dark:bg-[#669977]/15 dark:text-[#669977]',
    textClass: 'text-[#3D654B] dark:text-[#669977]',
  },
  4: {
    value: 4,
    name: 'Blue',
    slug: 'blue',
    dotClass: 'bg-[#2B5B8E] dark:bg-[#6D9BD1]',
    badgeClass:
      'border-[#2B5B8E]/40 bg-[#2B5B8E]/12 text-[#2B5B8E] dark:border-[#6D9BD1]/45 dark:bg-[#6D9BD1]/15 dark:text-[#6D9BD1]',
    textClass: 'text-[#2B5B8E] dark:text-[#6D9BD1]',
  },
  5: {
    value: 5,
    name: 'Pink',
    slug: 'pink',
    dotClass: 'bg-[#BE4F7B] dark:bg-[#DF77A0]',
    badgeClass:
      'border-[#BE4F7B]/40 bg-[#BE4F7B]/12 text-[#AE426D] dark:border-[#DF77A0]/45 dark:bg-[#DF77A0]/15 dark:text-[#DF77A0]',
    textClass: 'text-[#AE426D] dark:text-[#DF77A0]',
  },
  6: {
    value: 6,
    name: 'Turquoise',
    slug: 'turquoise',
    dotClass: 'bg-[#287F82] dark:bg-[#4FB4B8]',
    badgeClass:
      'border-[#287F82]/40 bg-[#287F82]/12 text-[#237174] dark:border-[#4FB4B8]/45 dark:bg-[#4FB4B8]/15 dark:text-[#4FB4B8]',
    textClass: 'text-[#237174] dark:text-[#4FB4B8]',
  },
  7: {
    value: 7,
    name: 'Purple',
    slug: 'purple',
    dotClass: 'bg-[#734E9B] dark:bg-[#A682CF]',
    badgeClass:
      'border-[#734E9B]/40 bg-[#734E9B]/12 text-[#67438E] dark:border-[#A682CF]/45 dark:bg-[#A682CF]/15 dark:text-[#A682CF]',
    textClass: 'text-[#67438E] dark:text-[#A682CF]',
  },
}

export const ACTIVE_CARD_FLAGS: readonly CardFlagMeta[] = [
  CARD_FLAGS[1],
  CARD_FLAGS[2],
  CARD_FLAGS[3],
  CARD_FLAGS[4],
  CARD_FLAGS[5],
  CARD_FLAGS[6],
  CARD_FLAGS[7],
]

const FLAG_BY_NAME: Readonly<Record<string, CardFlag>> = {
  '0': 0,
  none: 0,
  '1': 1,
  red: 1,
  '2': 2,
  orange: 2,
  '3': 3,
  green: 3,
  '4': 4,
  blue: 4,
  '5': 5,
  pink: 5,
  '6': 6,
  turquoise: 6,
  teal: 6,
  '7': 7,
  purple: 7,
}

export function normalizeCardFlag(raw: unknown): CardFlag {
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (Number.isInteger(num) && num >= 0 && num <= 7) {
    return num as CardFlag
  }
  return 0
}

export function parseFlagFilterToken(raw: string): CardFlag | null {
  const key = raw.trim().toLowerCase()
  if (Object.prototype.hasOwnProperty.call(FLAG_BY_NAME, key)) {
    return FLAG_BY_NAME[key]
  }
  return null
}
