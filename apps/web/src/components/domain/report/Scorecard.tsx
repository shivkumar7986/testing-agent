'use client'

// Theme-aware run scorecard ribbon and quiet typographic cross-run issue delta summary.
// Main entry points: Scorecard, IssueDeltaPills, getIssueDeltaSegments, hasIssueDeltaChanges.
import React from 'react'
import type { IssueDeltaSummary } from '@testing-agent/shared'
import type { ReportStats } from '@/lib/reportModel'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'

// --- Types & Helpers ---

interface ScorecardProps {
  stats: ReportStats
  issueDelta?: IssueDeltaSummary | null
}

// Checks whether a run's issue delta contains any non-zero tracked issue activity.
export function hasIssueDeltaChanges(issueDelta?: IssueDeltaSummary | null): boolean {
  if (!issueDelta) return false
  return (
    issueDelta.newCount > 0 ||
    issueDelta.regressedCount > 0 ||
    issueDelta.recurringCount > 0 ||
    issueDelta.fixedCount > 0
  )
}

// Builds ordered quiet text segments from real non-zero IssueDeltaSummary counts.
export function getIssueDeltaSegments(
  issueDelta?: IssueDeltaSummary | null
): Array<{ key: string; label: string; toneCls: string }> {
  if (!issueDelta) return []

  const segments: Array<{ key: string; label: string; toneCls: string }> = []
  if (issueDelta.regressedCount > 0) {
    segments.push({
      key: 'regressed',
      label: `${issueDelta.regressedCount} regressed`,
      toneCls: 'text-rose-700 dark:text-rose-400 font-medium',
    })
  }
  if (issueDelta.newCount > 0) {
    segments.push({
      key: 'new',
      label: `${issueDelta.newCount} new`,
      toneCls: 'text-[var(--text)] font-medium',
    })
  }
  if (issueDelta.recurringCount > 0) {
    segments.push({
      key: 'recurring',
      label: `${issueDelta.recurringCount} recurring`,
      toneCls: 'text-[var(--text-muted)]',
    })
  }
  if (issueDelta.fixedCount > 0) {
    segments.push({
      key: 'fixed',
      label: `${issueDelta.fixedCount} fixed`,
      toneCls: 'text-emerald-700 dark:text-emerald-400 font-medium',
    })
  }
  return segments
}

// Renders middot-separated plain-text issue delta counts without filled badge pills.
export function IssueDeltaPills({
  issueDelta,
  compact = false,
  className,
}: {
  issueDelta?: IssueDeltaSummary | null
  compact?: boolean
  className?: string
}) {
  const segments = getIssueDeltaSegments(issueDelta)
  if (segments.length === 0) return null

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums',
        compact ? 'text-[11.5px]' : 'text-[12px]',
        className
      )}
    >
      {segments.map((seg, idx) => (
        <React.Fragment key={seg.key}>
          {idx > 0 && <span className="text-[var(--text-muted)]/60">·</span>}
          <span className={seg.toneCls}>{seg.label}</span>
        </React.Fragment>
      ))}
    </div>
  )
}

// --- Component ---

// Renders the hairline 4-column run scorecard used in print and compact summary layouts.
export function Scorecard({ stats, issueDelta }: ScorecardProps) {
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
  const checksDotCls =
    checksFailed > 0
      ? 'bg-rose-600 dark:bg-rose-500'
      : checksTotal > 0 && checksPassed === checksTotal
        ? 'bg-emerald-500'
        : unverified > 0
          ? 'bg-amber-500'
          : 'bg-[var(--text-muted)]'

  const issueDotCls =
    issuesBySeverity.critical > 0
      ? 'bg-rose-600 dark:bg-rose-500'
      : actionableIssueCount > 0
        ? 'bg-amber-500'
        : 'bg-[var(--text-muted)]'

  const issueBreakdown: string[] = []
  if (issuesBySeverity.critical > 0) issueBreakdown.push(`${issuesBySeverity.critical} critical`)
  if (issuesBySeverity.major > 0) issueBreakdown.push(`${issuesBySeverity.major} major`)

  return (
    <section
      aria-label="Run scorecard"
      className="rounded-xl border border-[var(--border)] bg-[var(--border)] grid grid-cols-2 sm:grid-cols-4 gap-px tabular-nums overflow-hidden print-avoid-break"
    >
      <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
        <div className="text-[11.5px] text-[var(--text-muted)]">Checks Passed</div>
        <div className="flex items-center gap-2">
          <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', checksDotCls)} />
          <span className="font-mono text-[18px] font-semibold text-[var(--text)] leading-tight">
            {checksTotal > 0 ? `${checksPassed}/${checksTotal}` : '—'}
          </span>
        </div>
        <div className="text-[11.5px] text-[var(--text-muted)] truncate">
          {checksFailed > 0
            ? `${checksFailed} failed${unverified > 0 ? ` · ${unverified} blocked` : ''}`
            : unverified > 0
              ? `${unverified} blocked`
              : checksTotal > 0
                ? 'All planned checks finished'
                : 'No checklist attached'}
        </div>
      </div>

      <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
        <div className="text-[11.5px] text-[var(--text-muted)]">Issues Found</div>
        <div className="flex items-center gap-2">
          <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', issueDotCls)} />
          <span
            className={cn(
              'font-mono text-[18px] font-semibold leading-tight',
              actionableIssueCount === 0 ? 'text-[var(--text-muted)]' : 'text-[var(--text)]'
            )}
          >
            {actionableIssueCount}
          </span>
        </div>
        <div className="text-[11.5px] text-[var(--text-muted)] truncate">
          {issueBreakdown.length > 0 ? issueBreakdown.join(' · ') : 'No critical or major issues'}
        </div>
        <IssueDeltaPills issueDelta={issueDelta} compact className="pt-0.5" />
      </div>

      <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
        <div className="text-[11.5px] text-[var(--text-muted)]">Pages Visited</div>
        <div className="font-mono text-[18px] font-semibold text-[var(--text)] leading-tight">
          {pagesVisitedCount}
        </div>
        <div
          className="font-mono text-[11.5px] text-[var(--text-muted)] truncate"
          title={pagesVisited.join(', ')}
        >
          {pagesVisited.slice(0, 2).join(', ')}
          {pagesVisited.length > 2 ? ` +${pagesVisited.length - 2}` : ''}
        </div>
      </div>

      <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
        <div className="text-[11.5px] text-[var(--text-muted)]">Duration</div>
        <div className="font-mono text-[18px] font-semibold text-[var(--text)] leading-tight">
          {formatDuration(durationMs)}
        </div>
        <div className="text-[11.5px] text-[var(--text-muted)] truncate">
          {executedStepsCount} {executedStepsCount === 1 ? 'step executed' : 'steps executed'}
        </div>
      </div>
    </section>
  )
}
