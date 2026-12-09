'use client'

import React from 'react'
import { Bug, CheckSquare, Clock, Globe } from 'lucide-react'
import type { ReportStats } from '@/lib/reportModel'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'

interface ScorecardProps {
  stats: ReportStats
}

export function Scorecard({ stats }: ScorecardProps) {
  const {
    checksPassed,
    checksTotal,
    checksFailed,
    checksBlocked,
    checksSkipped,
    actionableIssueCount,
    issuesBySeverity,
    pagesVisitedCount,
    pagesVisited,
    durationMs,
    executedStepsCount,
  } = stats

  const unverified = checksBlocked + checksSkipped

  const checksTone =
    checksFailed > 0
      ? 'text-rose-600 dark:text-rose-400'
      : checksTotal > 0 && checksPassed === checksTotal
        ? 'text-emerald-600 dark:text-emerald-400'
        : unverified > 0
          ? 'text-amber-600 dark:text-amber-400'
          : 'text-[var(--text)]'

  const issueBreakdown: string[] = []
  if (issuesBySeverity.critical > 0) issueBreakdown.push(`${issuesBySeverity.critical} critical`)
  if (issuesBySeverity.major > 0) issueBreakdown.push(`${issuesBySeverity.major} major`)

  return (
    <section
      aria-label="Run scorecard"
      className="grid grid-cols-2 sm:grid-cols-4 gap-3"
    >
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span>Checks Passed</span>
          <CheckSquare className="h-3.5 w-3.5 shrink-0" />
        </div>
        <div className={cn('text-[20px] font-bold tabular-nums leading-tight', checksTone)}>
          {checksTotal > 0 ? `${checksPassed}/${checksTotal}` : '—'}
        </div>
        <div className="text-[11.5px] text-[var(--text-muted)] truncate">
          {checksFailed > 0
            ? `${checksFailed} failed${unverified > 0 ? ` · ${unverified} not tested` : ''}`
            : unverified > 0
              ? `${unverified} could not be tested`
              : checksTotal > 0
                ? 'All planned checks finished'
                : 'No checklist attached'}
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span>Issues Found</span>
          <Bug className="h-3.5 w-3.5 shrink-0" />
        </div>
        <div
          className={cn(
            'text-[20px] font-bold tabular-nums leading-tight',
            issuesBySeverity.critical > 0
              ? 'text-rose-600 dark:text-rose-400'
              : actionableIssueCount > 0
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
          )}
        >
          {actionableIssueCount}
        </div>
        <div className="text-[11.5px] text-[var(--text-muted)] truncate">
          {issueBreakdown.length > 0
            ? issueBreakdown.join(' · ')
            : 'No critical or major issues'}
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span>Pages Visited</span>
          <Globe className="h-3.5 w-3.5 shrink-0" />
        </div>
        <div className="text-[20px] font-bold tabular-nums text-[var(--text)] leading-tight">
          {pagesVisitedCount}
        </div>
        <div
          className="text-[11.5px] text-[var(--text-muted)] truncate mono-data"
          title={pagesVisited.join(', ')}
        >
          {pagesVisited.slice(0, 2).join(', ')}
          {pagesVisited.length > 2 ? ` +${pagesVisited.length - 2}` : ''}
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span>Duration</span>
          <Clock className="h-3.5 w-3.5 shrink-0" />
        </div>
        <div className="text-[20px] font-bold tabular-nums text-[var(--text)] leading-tight">
          {formatDuration(durationMs)}
        </div>
        <div className="text-[11.5px] text-[var(--text-muted)] truncate">
          {executedStepsCount} {executedStepsCount === 1 ? 'action taken' : 'actions taken'}
        </div>
      </div>
    </section>
  )
}
