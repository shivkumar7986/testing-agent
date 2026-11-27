import * as React from 'react'
import { cn } from '@/lib/utils'

export type StatusValue =
  | 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'cancelled' | 'skipped'
  | 'pending' | 'in_review' | 'approved' | 'rejected' | 'draft'
  | 'plan_generated' | 'completed' | 'superseded'

type StatusCfg = {
  label: string
  dot: string
}

const STATUS_MAP: Record<StatusValue, StatusCfg> = {
  passed:         { label: 'Passed',      dot: 'bg-emerald-500' },
  completed:      { label: 'Completed',   dot: 'bg-emerald-500' },
  approved:       { label: 'Approved',    dot: 'bg-emerald-500' },
  failed:         { label: 'Failed',      dot: 'bg-rose-500' },
  rejected:       { label: 'Rejected',    dot: 'bg-rose-500' },
  cancelled:      { label: 'Cancelled',   dot: 'bg-rose-500' },
  error:          { label: 'Error',       dot: 'bg-rose-500' },
  in_review:      { label: 'In Review',   dot: 'bg-amber-500' },
  plan_generated: { label: 'Plan Ready',  dot: 'bg-emerald-500' },
  running:        { label: 'Running',     dot: 'bg-sky-500 animate-pulse' },
  queued:         { label: 'Queued',      dot: 'bg-neutral-400' },
  pending:        { label: 'Pending',     dot: 'bg-amber-500' },
  draft:          { label: 'Draft',       dot: 'bg-neutral-400' },
  skipped:        { label: 'Skipped',     dot: 'bg-neutral-400' },
  superseded:     { label: 'Superseded',  dot: 'bg-neutral-400' },
}

interface StatusBadgeProps {
  status: StatusValue
  label?: string
  className?: string
}

export function StatusBadge({ status, label, className }: StatusBadgeProps) {
  const cfg = STATUS_MAP[status] ?? STATUS_MAP.draft
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)] whitespace-nowrap',
        className
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', cfg.dot)} />
      <span>{label ?? cfg.label}</span>
    </span>
  )
}
