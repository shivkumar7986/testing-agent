'use client'

// Executive document cover card with quiet run metadata, goal subtitle, and integrated 5-column KPI strip.
// Main entry point: ReportCoverCard.
import React from 'react'
import type { IssueDeltaSummary } from '@testing-agent/shared'
import type { IssueView, ReportStats, ReportVerdict } from '@/lib/reportModel'
import { redactSensitiveText } from '@/lib/reportModel'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { Run } from '@/mocks/data/runs.mock'
import {
  VERDICT_THEME,
  formatEnvironmentLabel,
  formatReportDateTime,
} from './reportHelpers'

// --- Types & Constants ---

interface ReportCoverCardProps {
  run: Run
  verdict: ReportVerdict
  verdictLabel: string
  passRate: number
  startPath: string
  stats: ReportStats
  activeIssues: IssueView[]
  issueDelta?: IssueDeltaSummary
}

// --- Helpers ---

// Builds a concise 1-line issue subtitle prioritizing cross-run delta counts when available.
function buildIssuesSubtitle(
  activeIssues: IssueView[],
  issueDelta?: IssueDeltaSummary
): string {
  if (issueDelta) {
    const parts: string[] = []
    if (issueDelta.regressedCount > 0) parts.push(`${issueDelta.regressedCount} regressed`)
    if (issueDelta.newCount > 0) parts.push(`${issueDelta.newCount} new`)
    if (issueDelta.recurringCount > 0) parts.push(`${issueDelta.recurringCount} recurring`)
    if (issueDelta.fixedCount > 0) parts.push(`${issueDelta.fixedCount} fixed`)
    if (parts.length > 0) return parts.join(' · ')
  }

  if (activeIssues.length === 0) return 'No active issues'

  const critical = activeIssues.filter((i) => i.severity === 'critical').length
  const major = activeIssues.filter((i) => i.severity === 'major').length
  const minor = activeIssues.filter((i) => i.severity === 'minor').length
  const severities: string[] = []
  if (critical > 0) severities.push(`${critical} critical`)
  if (major > 0) severities.push(`${major} major`)
  if (minor > 0) severities.push(`${minor} minor`)
  return severities.join(' · ')
}

// --- Component ---

// Renders the executive report cover block with an integrated 5-column hairline KPI strip.
export function ReportCoverCard({
  run,
  verdict,
  verdictLabel,
  passRate,
  startPath,
  stats,
  activeIssues,
  issueDelta,
}: ReportCoverCardProps) {
  const accent = VERDICT_THEME[verdict] || VERDICT_THEME.partial
  const envLabel = formatEnvironmentLabel(run.environment)
  const formattedDate = formatReportDateTime(run.finishedAt || run.startedAt, run.dateLabel)
  const goalText = redactSensitiveText((run.goal || run.testScope?.goal || '').trim())

  const activeIssueCount = activeIssues.length
  const hasCritical = activeIssues.some((i) => i.severity === 'critical')
  const hasMajor = activeIssues.some((i) => i.severity === 'major')
  const issueDotCls = hasCritical
    ? 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'
    : hasMajor
      ? 'bg-amber-500'
      : 'bg-[var(--text-muted)]'

  const totalChecks = stats.checksTotal > 0 ? stats.checksTotal : run.totalCases || 0
  const passedChecks = stats.checksTotal > 0 ? stats.checksPassed : run.passedCases || 0
  const failedChecks = stats.checksTotal > 0 ? stats.checksFailed : run.failedCases || 0

  const blockedSubtext =
    stats.checksBlocked > 0
      ? stats.checksSkipped > 0
        ? `${stats.checksSkipped} skipped`
        : 'Could not verify'
      : stats.checksSkipped > 0
        ? `${stats.checksSkipped} skipped`
        : 'None blocked'

  const durationSubtext = [
    `${stats.executedStepsCount} ${stats.executedStepsCount === 1 ? 'step' : 'steps'}`,
    `${stats.pagesVisitedCount} ${stats.pagesVisitedCount === 1 ? 'page' : 'pages'}`,
  ].join(' · ')

  return (
    <section
      aria-label="Report cover summary"
      className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden print-avoid-break print:break-inside-avoid"
    >
      {/* Top body: metadata line, title + quiet verdict, and 1-line goal */}
      <div className="px-5 py-5 sm:px-6 sm:py-6 space-y-2.5">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-[var(--text-muted)]">
          <span className="font-mono font-medium text-[var(--text)]/80">
            #run-{run.runNumber}
          </span>

          {run.websiteName && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span>{run.websiteName}</span>
            </>
          )}

          {envLabel && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] font-mono text-[10.5px] font-medium text-[var(--text-muted)] leading-none">
                {envLabel}
              </span>
            </>
          )}

          {startPath && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="font-mono text-[11.5px]">{startPath}</span>
            </>
          )}

          {formattedDate && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="tabular-nums">{formattedDate}</span>
            </>
          )}

          {run.triggeredByName && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span>Run by {run.triggeredByName}</span>
            </>
          )}
        </div>

        <div className="flex flex-col sm:flex-row sm:items-baseline justify-between gap-2 sm:gap-4">
          <h1 className="text-[20px] sm:text-[22px] font-semibold tracking-tight text-[var(--text)] leading-snug min-w-0 break-words">
            Run #{run.runNumber} — {run.taskTitle || run.taskId}
          </h1>

          <div className="inline-flex items-center gap-2 text-[12.5px] shrink-0 tabular-nums">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', accent.dotCls)} />
              <span className={accent.textCls}>{verdictLabel}</span>
            </span>
            <span className="text-[var(--text-muted)]/60">·</span>
            <span className="font-mono text-[12px] text-[var(--text-muted)]">
              {passRate}% pass rate
            </span>
          </div>
        </div>

        {goalText && (
          <p className="text-[13px] text-[var(--text-muted)] leading-relaxed line-clamp-2 sm:line-clamp-1 print:line-clamp-none">
            {goalText}
          </p>
        )}
      </div>

      {/* Integrated 5-column hairline KPI strip */}
      <div className="border-t border-[var(--border)] bg-[var(--border)] grid grid-cols-2 sm:grid-cols-5 gap-px tabular-nums">
        <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
          <div className="text-[11.5px] text-[var(--text-muted)]">Pass Rate</div>
          <div className="font-mono text-[18px] font-semibold text-[var(--text)] leading-tight">
            {passRate}%
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">
            {totalChecks > 0
              ? `${passedChecks} of ${totalChecks} checks`
              : 'No checklist recorded'}
          </div>
        </div>

        <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
          <div className="text-[11.5px] text-[var(--text-muted)]">Failed</div>
          <div className="flex items-center gap-2">
            {failedChecks > 0 && (
              <span className="h-1.5 w-1.5 rounded-full bg-rose-600 dark:bg-rose-500 print:bg-rose-600 shrink-0" />
            )}
            <span
              className={cn(
                'font-mono text-[18px] font-semibold leading-tight',
                failedChecks > 0 ? 'text-[var(--text)]' : 'text-[var(--text-muted)]'
              )}
            >
              {failedChecks}
            </span>
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">
            {failedChecks > 0 ? 'Requires attention' : 'All executed checks ok'}
          </div>
        </div>

        <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
          <div className="text-[11.5px] text-[var(--text-muted)]">Blocked</div>
          <div className="flex items-center gap-2">
            {stats.checksBlocked > 0 && (
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
            )}
            <span
              className={cn(
                'font-mono text-[18px] font-semibold leading-tight',
                stats.checksBlocked > 0 ? 'text-[var(--text)]' : 'text-[var(--text-muted)]'
              )}
            >
              {stats.checksBlocked}
            </span>
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">
            {blockedSubtext}
          </div>
        </div>

        <div className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
          <div className="text-[11.5px] text-[var(--text-muted)]">Issues</div>
          <div className="flex items-center gap-2">
            {activeIssueCount > 0 && (
              <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', issueDotCls)} />
            )}
            <span
              className={cn(
                'font-mono text-[18px] font-semibold leading-tight',
                activeIssueCount > 0 ? 'text-[var(--text)]' : 'text-[var(--text-muted)]'
              )}
            >
              {activeIssueCount}
            </span>
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">
            {buildIssuesSubtitle(activeIssues, issueDelta)}
          </div>
        </div>

        <div className="col-span-2 sm:col-span-1 bg-[var(--surface)] px-4 py-3.5 space-y-1">
          <div className="text-[11.5px] text-[var(--text-muted)]">Duration</div>
          <div className="font-mono text-[18px] font-semibold text-[var(--text)] leading-tight">
            {formatDuration(stats.durationMs)}
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">
            {durationSubtext}
          </div>
        </div>
      </div>
    </section>
  )
}
