interface HankoMarkProps {
  size?: 'sm' | 'md'
  showWordmark?: boolean
}

export function HankoMark({ size = 'sm', showWordmark = true }: HankoMarkProps) {
  const stampClasses =
    size === 'md'
      ? 'h-10 w-10 text-lg'
      : 'h-7 w-7 text-sm'

  const wordmarkClasses =
    size === 'md'
      ? 'text-2xl font-semibold tracking-tight'
      : 'text-lg font-semibold tracking-tight'

  return (
    <span className="inline-flex items-center gap-2.5 select-none">
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 items-center justify-center rounded-[2px] bg-stamp font-serif font-semibold leading-none text-[#FCFBF8] ${stampClasses}`}
      >
        記
      </span>
      {showWordmark && (
        <span className={`font-serif text-text ${wordmarkClasses}`}>Kioku</span>
      )}
    </span>
  )
}
