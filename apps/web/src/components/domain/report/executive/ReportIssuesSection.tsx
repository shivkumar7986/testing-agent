'use client'

// Section 2 (Issues Found & Resolved): read-only active issues, fixed issues card, and collapsed info notices.
// Main entry point: ReportIssuesSection.
import React, { useState } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { IssueDeltaSummary } from '@testing-agent/shared'
import type { FindingLike, IssueView } from '@/lib/reportModel'
import { redactSensitiveText } from '@/lib/reportModel'
import { FixedIssuesCard } from '@/components/domain/report/FixedIssuesCard'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

interface ReportIssuesSectionProps {
  runId: string
  activeIssues: IssueView[]
  issueDelta?: IssueDeltaSummary
  infoFindings: FindingLike[]
  onOpenIssueScreenshot: (issue: IssueView) => void
}

const MAX_INLINE_OBSERVATIONS = 8

const SEVERITY_DOT_CLASS: Record<string, string> = {
  critical: 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600',
  major: 'bg-amber-500',
  minor: 'bg-[var(--text-muted)]',
  info: 'bg-[var(--text-muted)]',
}

// --- Helpers ---

// Formats severity and task status tokens into clean title-cased display text.
function toTitleWord(raw?: string | null): string {
  const clean = (raw || '').trim().replace(/[_-]+/g, ' ')
  if (!clean) return ''
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

// Formats cross-run lifecycle metadata with restrained rose emphasis only for regressions.
function resolveLifecycleLabel(
  issue: IssueView
): { label: string; toneCls: string } | null {
  const tag = issue.lifecycleTag
  if (!tag) return null

  const occurrences = issue.trackedIssue?.occurrenceCount ?? 0
  const reopenedCount = issue.trackedIssue?.reopenedCount ?? 0

  if (tag === 'regressed') {
    return {
      label: reopenedCount > 0 ? `Regressed (Reopened ${reopenedCount}x)` : 'Regressed',
      toneCls: 'text-rose-700 dark:text-rose-400 print:text-rose-700 font-medium',
    }
  }
  if (tag === 'recurring') {
    return {
      label: occurrences > 1 ? `Recurring ${occurrences}x` : 'Recurring',
      toneCls: 'text-[var(--text-muted)]',
    }
  }
  return {
    label: 'New',
    toneCls: 'text-[var(--text)] font-medium',
  }
}

// Renders one read-only active issue row with optional neutral linked-task badge and real screenshot thumbnail.
function ActiveIssueRow({
  issue,
  onOpenScreenshot,
}: {
  issue: IssueView
  onOpenScreenshot: (issue: IssueView) => void
}) {
  const dotCls = SEVERITY_DOT_CLASS[issue.severity] || SEVERITY_DOT_CLASS.minor
  const lifecycle = resolveLifecycleLabel(issue)
  const linkedTask = issue.trackedIssue?.linkedTasks?.[0] ?? null
  const linkedStatus = linkedTask?.status ? toTitleWord(linkedTask.status) : ''

  return (
    <li className="px-5 py-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3.5">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-start gap-2 min-w-0">
          <span className={cn('mt-[7px] h-1.5 w-1.5 rounded-full shrink-0', dotCls)} />
          <h3 className="text-[13.5px] font-semibold text-[var(--text)] leading-snug break-words">
            {issue.title}
          </h3>
        </div>

        {issue.whatHappened && (
          <p className="pl-3.5 text-[12.5px] text-[var(--text-muted)] leading-relaxed line-clamp-2 print:line-clamp-none break-words">
            {issue.whatHappened}
          </p>
        )}

        <div className="pl-3.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-[var(--text-muted)]">
          <span className="font-medium text-[var(--text)]/80">
            {toTitleWord(issue.severity || 'minor')}
          </span>

          {lifecycle && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className={lifecycle.toneCls}>{lifecycle.label}</span>
            </>
          )}

          {issue.pagePath && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="font-mono text-[11.5px] truncate max-w-[240px]">
                {issue.pagePath}
              </span>
            </>
          )}

          {issue.occurrenceCount > 1 && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="font-mono text-[11.5px] tabular-nums">
                ×{issue.occurrenceCount}
              </span>
            </>
          )}

          {linkedTask && (
            <span className="ml-1 inline-flex items-center px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] font-medium text-[var(--text-muted)] leading-tight">
              Task linked{linkedStatus ? ` · ${linkedStatus}` : ''}
            </span>
          )}
        </div>
      </div>

      {issue.screenshotUrl && (
        <button
          type="button"
          onClick={() => onOpenScreenshot(issue)}
          aria-label={`Inspect screenshot for ${issue.title}`}
          className="ml-3.5 sm:ml-0 w-24 h-16 sm:w-28 sm:h-[70px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] overflow-hidden shrink-0 transition-colors group cursor-pointer"
        >
          <img
            src={issue.screenshotUrl}
            alt={`Evidence for ${issue.title}`}
            loading="lazy"
            className="h-full w-full object-cover object-top group-hover:scale-[1.03] transition-transform"
          />
        </button>
      )}
    </li>
  )
}

// --- Component ---

// Renders Section 2 with active non-info issues, conditional resolved card, and collapsed info observations.
export function ReportIssuesSection({
  runId,
  activeIssues,
  issueDelta,
  infoFindings,
  onOpenIssueScreenshot,
}: ReportIssuesSectionProps) {
  const [observationsOpen, setObservationsOpen] = useState(false)

  const activeCount = activeIssues.length
  const regressedCount = issueDelta?.regressedCount ?? 0
  const fixedIssues = issueDelta?.fixedIssues ?? []
  const fixedCount = fixedIssues.length > 0 ? issueDelta?.fixedCount || fixedIssues.length : 0

  const headerSegments: Array<{ key: string; label: string; toneCls: string }> = [
    {
      key: 'active',
      label: `${activeCount} active`,
      toneCls: activeCount > 0 ? 'text-[var(--text)]' : 'text-[var(--text-muted)]',
    },
  ]
  if (regressedCount > 0) {
    headerSegments.push({
      key: 'regressed',
      label: `${regressedCount} regressed`,
      toneCls: 'text-rose-700 dark:text-rose-400 print:text-rose-700 font-medium',
    })
  }
  if (fixedCount > 0) {
    headerSegments.push({
      key: 'fixed',
      label: `${fixedCount} fixed`,
      toneCls: 'text-emerald-700 dark:text-emerald-400 print:text-emerald-700 font-medium',
    })
  }

  const previewObservations = infoFindings.slice(0, MAX_INLINE_OBSERVATIONS)

  return (
    <section
      aria-labelledby="exec-section-issues"
      className="space-y-3 print-avoid-break print:break-inside-avoid"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="exec-section-issues"
          className="text-[15px] font-semibold tracking-tight text-[var(--text)]"
        >
          Issues Found &amp; Resolved
        </h2>

        <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
          {headerSegments.map((seg, idx) => (
            <React.Fragment key={seg.key}>
              {idx > 0 && <span className="text-[var(--text-muted)]/60">·</span>}
              <span className={seg.toneCls}>{seg.label}</span>
            </React.Fragment>
          ))}
        </div>
      </div>

      {/* Active Issues Card or calm empty state */}
      {activeCount === 0 && fixedCount === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-5 py-4 flex items-center gap-2.5 text-[13px] text-[var(--text-muted)]">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
          <span>No issues detected in this run.</span>
        </div>
      ) : activeCount > 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
          <ul className="divide-y divide-[var(--border)]/70">
            {activeIssues.map((issue) => (
              <ActiveIssueRow
                key={issue.key}
                issue={issue}
                onOpenScreenshot={onOpenIssueScreenshot}
              />
            ))}
          </ul>
        </div>
      ) : null}

      {/* Conditional Resolved in this run card */}
      {fixedIssues.length > 0 && <FixedIssuesCard issueDelta={issueDelta} />}

      {/* Conditional Other Observations disclosure (info-severity notices, collapsed by default) */}
      {infoFindings.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
          <button
            type="button"
            aria-expanded={observationsOpen}
            onClick={() => setObservationsOpen((prev) => !prev)}
            className="w-full px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
          >
            <div className="flex items-center gap-2 min-w-0 text-[12.5px]">
              {observationsOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0 print:hidden no-print" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0 print:hidden no-print" />
              )}
              <span className="font-medium text-[var(--text)] shrink-0">
                Other observations ({infoFindings.length})
              </span>
              <span className="text-[var(--text-muted)]/60 hidden sm:inline">·</span>
              <span className="text-[var(--text-muted)] truncate hidden sm:inline">
                Minor accessibility &amp; semantic markup notices
              </span>
            </div>

            <span className="text-[12px] font-medium text-[var(--text-muted)] shrink-0 print:hidden no-print">
              {observationsOpen ? 'Hide' : 'Show'}
            </span>
          </button>

          {observationsOpen && (
            <div className="border-t border-[var(--border)]">
              <ul className="divide-y divide-[var(--border)]/70">
                {previewObservations.map((finding) => {
                  const title = redactSensitiveText(finding.title)
                  const detail = redactSensitiveText(finding.detail)
                  return (
                    <li key={finding.id} className="px-5 py-2.5 space-y-0.5">
                      <div className="flex items-start gap-2 text-[12.5px]">
                        <span className="mt-[7px] h-1.5 w-1.5 rounded-full bg-[var(--text-muted)] shrink-0" />
                        <span className="font-medium text-[var(--text)] leading-snug break-words">
                          {title}
                        </span>
                      </div>
                      {detail && detail !== title && (
                        <p className="pl-3.5 text-[12px] text-[var(--text-muted)] leading-relaxed break-words">
                          {detail}
                        </p>
                      )}
                    </li>
                  )
                })}
              </ul>

              <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/40 px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px] print:hidden no-print">
                <span className="text-[var(--text-muted)]">
                  {infoFindings.length > MAX_INLINE_OBSERVATIONS
                    ? `Showing ${MAX_INLINE_OBSERVATIONS} of ${infoFindings.length} notices`
                    : `${infoFindings.length} ${infoFindings.length === 1 ? 'notice' : 'notices'} recorded`}
                </span>
                <Link
                  href={`/runs/${runId}`}
                  className="font-medium text-[var(--text)] hover:text-[var(--primary)] transition-colors"
                >
                  View in Run →
                </Link>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
