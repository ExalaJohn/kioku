import type { QueueCounts } from '../lib/queueCounts'

interface QueueCountersProps {
  counts: QueueCounts
  compact?: boolean
}

export function QueueCounters({ counts, compact = false }: QueueCountersProps) {
  const newClass =
    counts.newCount > 0 ? 'text-queue-new font-semibold' : 'text-text-muted'
  const learnClass =
    counts.learnCount > 0 ? 'text-queue-learn font-semibold' : 'text-text-muted'
  const reviewClass =
    counts.reviewCount > 0 ? 'text-queue-review font-semibold' : 'text-text-muted'

  return (
    <div
      aria-label={`New: ${counts.newCount}, Learn: ${counts.learnCount}, Review: ${counts.reviewCount}`}
      title={`New: ${counts.newCount} · Learn: ${counts.learnCount} · Review: ${counts.reviewCount}`}
      className={`inline-flex shrink-0 items-center rounded-xs border border-border bg-bg tabular-nums ${
        compact ? 'gap-2 px-2 py-0.5 text-xs' : 'gap-2.5 px-2.5 py-1 text-xs'
      }`}
    >
      <span className={newClass}>{counts.newCount}</span>
      <span aria-hidden="true" className="text-border">
        ·
      </span>
      <span className={learnClass}>{counts.learnCount}</span>
      <span aria-hidden="true" className="text-border">
        ·
      </span>
      <span className={reviewClass}>{counts.reviewCount}</span>
    </div>
  )
}
