'use client'

// Flat hairline-divided checklist summary for Section 1 (What Was Tested) without accordions or raw logs.
// Main entry point: ReportTestedSection.
import React from 'react'
import type { ReportStats, TestedItemView } from '@/lib/reportModel'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

interface ReportTestedSectionProps {
  items: TestedItemView[]
  stats: ReportStats
}

const ITEM_STATUS_STYLE: Record<
  TestedItemView['status'],
  { label: string; dotCls: string; textCls: string }
> = {
  passed: {
    label: 'Passed',
    dotCls: 'bg-emerald-500',
    textCls: 'text-[var(--text)]',
  },
  failed: {
    label: 'Failed',
    dotCls: 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600',
    textCls: 'text-rose-700 dark:text-rose-400 print:text-rose-700',
  },
  blocked: {
    label: 'Blocked',
    dotCls: 'bg-amber-500',
    textCls: 'text-amber-700 dark:text-amber-400 print:text-amber-700',
  },
  skipped: {
    label: 'Skipped',
    dotCls: 'bg-[var(--text-muted)]',
    textCls: 'text-[var(--text-muted)]',
  },
  pending: {
    label: 'Pending',
    dotCls: 'bg-[var(--text-muted)]',
    textCls: 'text-[var(--text-muted)]',
  },
  in_progress: {
    label: 'In Progress',
    dotCls: 'bg-[var(--info)]',
    textCls: 'text-[var(--text-muted)]',
  },
}

// --- Helpers ---

// Builds ordered tabular count segments for the section header summary.
function buildSummarySegments(
  stats: ReportStats
): Array<{ key: string; label: string; toneCls: string }> {
  const segments: Array<{ key: string; label: string; toneCls: string }> = []
  if (stats.checksPassed > 0) {
    segments.push({
      key: 'passed',
      label: `${stats.checksPassed} passed`,
      toneCls: 'text-[var(--text)]',
    })
  }
  if (stats.checksFailed > 0) {
    segments.push({
      key: 'failed',
      label: `${stats.checksFailed} failed`,
      toneCls: 'text-rose-700 dark:text-rose-400 print:text-rose-700 font-medium',
    })
  }
  if (stats.checksBlocked > 0) {
    segments.push({
      key: 'blocked',
      label: `${stats.checksBlocked} blocked`,
      toneCls: 'text-amber-700 dark:text-amber-400 print:text-amber-700 font-medium',
    })
  }
  if (stats.checksSkipped > 0) {
    segments.push({
      key: 'skipped',
      label: `${stats.checksSkipped} skipped`,
      toneCls: 'text-[var(--text-muted)]',
    })
  }
  return segments
}

// --- Component ---

// Renders Section 1 (What Was Tested) as flat, read-only hairline rows.
export function ReportTestedSection({ items, stats }: ReportTestedSectionProps) {
  const segments = buildSummarySegments(stats)

  return (
    <section
      aria-labelledby="exec-section-tested"
      className="space-y-2.5 print-avoid-break print:break-inside-avoid"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="exec-section-tested"
          className="text-[15px] font-semibold tracking-tight text-[var(--text)]"
        >
          What Was Tested
        </h2>

        {segments.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
            {segments.map((seg, idx) => (
              <React.Fragment key={seg.key}>
                {idx > 0 && <span className="text-[var(--text-muted)]/60">·</span>}
                <span className={seg.toneCls}>{seg.label}</span>
              </React.Fragment>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
        {items.length === 0 ? (
          <div className="px-5 py-6 text-[13px] text-[var(--text-muted)]">
            No planned checks were recorded for this run.
          </div>
        ) : (
          <ul className="divide-y divide-[var(--border)]/70">
            {items.map((item) => {
              const statusStyle = ITEM_STATUS_STYLE[item.status] || ITEM_STATUS_STYLE.pending
              const outcomeNote = (item.note || item.plainResult || '').trim()

              return (
                <li
                  key={item.id}
                  className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-start justify-between gap-2 sm:gap-4"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-[13.5px] font-medium text-[var(--text)] leading-snug break-words">
                      {item.title}
                    </p>
                    {outcomeNote && (
                      <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed break-words">
                        {outcomeNote}
                      </p>
                    )}
                  </div>

                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 text-[12px] font-medium shrink-0 sm:pt-0.5',
                      statusStyle.textCls
                    )}
                  >
                    <span
                      className={cn('h-1.5 w-1.5 rounded-full shrink-0', statusStyle.dotCls)}
                    />
                    <span>{statusStyle.label}</span>
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
}
