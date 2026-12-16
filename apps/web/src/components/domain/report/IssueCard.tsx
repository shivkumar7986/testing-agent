'use client'

// Theme-aware minimalist expandable issue row with 6px severity dot, lightbox trigger, and task links.
// Main entry point: IssueCard.
import React, { useState } from 'react'
import Link from 'next/link'
import {
  Camera,
  ChevronDown,
  ChevronUp,
  Loader2,
  Plus,
} from 'lucide-react'
import type { FindingLifecycleTag } from '@testing-agent/shared'
import type { IssueView } from '@/lib/reportModel'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

interface IssueCardProps {
  issue: IssueView
  embedded?: boolean
  onViewStep?: (logId: string) => void
  onOpenScreenshot?: (issue: IssueView) => void
  onCreateTaskFromIssue?: (issue: IssueView) => void
  creatingTask?: boolean
  forceExpandScreenshots?: boolean
  defaultExpanded?: boolean
}

const SEVERITY_DOTS: Record<string, string> = {
  critical: 'bg-rose-600 dark:bg-rose-500',
  major: 'bg-amber-500',
  minor: 'bg-[var(--text-muted)]',
  info: 'bg-[var(--text-muted)]',
}

// --- Helpers ---

// Formats a finding's severity label with clean title casing.
function formatSeverityLabel(severity: string): string {
  const key = (severity || 'minor').trim().toLowerCase()
  return key.charAt(0).toUpperCase() + key.slice(1)
}

// Builds concise monochrome lifecycle metadata, tinting only Regressed states rose.
function getLifecycleText(issue: IssueView): {
  tag: FindingLifecycleTag
  label: string
  toneCls: string
} | null {
  const tag = issue.lifecycleTag
  if (!tag) return null

  const occurrences = issue.trackedIssue?.occurrenceCount ?? 0
  const reopenedCount = issue.trackedIssue?.reopenedCount ?? 0

  if (tag === 'new') {
    return { tag, label: 'New', toneCls: 'text-[var(--text)] font-medium' }
  }

  if (tag === 'recurring') {
    const label = occurrences > 1 ? `Recurring ${occurrences}x` : 'Recurring'
    return { tag, label, toneCls: 'text-[var(--text-muted)]' }
  }

  const label =
    reopenedCount > 0 ? `Regressed (Reopened ${reopenedCount}x)` : 'Regressed'
  return { tag, label, toneCls: 'text-rose-700 dark:text-rose-400 font-medium' }
}

// Renders either the linked verification task shortcut or Create Task so duplicate tasks are avoided.
function IssueTrackingActions({
  issue,
  onCreateTaskFromIssue,
  creatingTask,
}: {
  issue: IssueView
  onCreateTaskFromIssue?: (issue: IssueView) => void
  creatingTask: boolean
}) {
  const linkedTask = issue.trackedIssue?.linkedTasks?.[0] ?? null

  if (linkedTask) {
    return (
      <Link
        href={`/tasks/${linkedTask.id}`}
        title={linkedTask.title}
        className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors"
      >
        <span>View Task</span>
        {linkedTask.status && (
          <span className="text-[11px] font-normal text-[var(--text-muted)] capitalize">
            · {linkedTask.status}
          </span>
        )}
        <span aria-hidden="true" className="text-[var(--text-muted)]">
          →
        </span>
      </Link>
    )
  }

  if (!issue.trackedIssueId || !onCreateTaskFromIssue) return null

  return (
    <button
      type="button"
      disabled={creatingTask}
      onClick={() => onCreateTaskFromIssue(issue)}
      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
    >
      {creatingTask ? (
        <Loader2 className="h-3 w-3 animate-spin text-[var(--text-muted)]" />
      ) : (
        <Plus className="h-3 w-3 text-[var(--text-muted)]" />
      )}
      <span>Create Task</span>
    </button>
  )
}

// --- Component ---

// Renders an issue row with 2-line hierarchy, optional screenshot lightbox trigger, and expandable technical trace.
export function IssueCard({
  issue,
  embedded = false,
  onViewStep,
  onOpenScreenshot,
  onCreateTaskFromIssue,
  creatingTask = false,
  forceExpandScreenshots = false,
  defaultExpanded = false,
}: IssueCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [inlineShotOpen, setInlineShotOpen] = useState(false)

  const dotCls = SEVERITY_DOTS[issue.severity] || SEVERITY_DOTS.minor
  const lifecycle = getLifecycleText(issue)
  const firstSeenRunNumber =
    issue.lifecycleTag !== 'new' ? issue.trackedIssue?.firstSeenRunNumber ?? null : null
  const isOpen = forceExpandScreenshots || expanded
  const hasRealScreenshot = Boolean(issue.screenshotUrl)

  function handleScreenshotTrigger() {
    if (!hasRealScreenshot) return
    if (onOpenScreenshot) {
      onOpenScreenshot(issue)
      return
    }
    setExpanded(true)
    setInlineShotOpen((prev) => !prev)
  }

  const leftSummary = (
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex items-start gap-2 min-w-0">
        <span className={cn('mt-[7px] h-1.5 w-1.5 rounded-full shrink-0', dotCls)} />
        <h3 className="text-[13.5px] font-semibold text-[var(--text)] leading-snug break-words">
          {issue.title}
        </h3>
      </div>

      <div className="pl-3.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-[var(--text-muted)]">
        <span className="font-medium text-[var(--text)]/80">
          {formatSeverityLabel(issue.severity)}
        </span>

        {lifecycle && (
          <>
            <span className="text-[var(--text-muted)]/60">·</span>
            <span className={lifecycle.toneCls}>{lifecycle.label}</span>
          </>
        )}

        {firstSeenRunNumber !== null && (
          <>
            <span className="text-[var(--text-muted)]/60">·</span>
            <span>First seen Run #{firstSeenRunNumber}</span>
          </>
        )}

        <span className="text-[var(--text-muted)]/60">·</span>
        <span>{issue.stepLabel}</span>

        {issue.pagePath && (
          <>
            <span className="text-[var(--text-muted)]/60">·</span>
            <span className="font-mono text-[11.5px] truncate max-w-[200px]">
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
      </div>
    </div>
  )

  return (
    <article
      className={cn(
        'bg-[var(--surface)] print-avoid-break',
        !embedded && 'rounded-xl border border-[var(--border)] overflow-hidden'
      )}
    >
      {forceExpandScreenshots ? (
        <div className="px-5 py-3.5 flex items-start justify-between gap-3">
          {leftSummary}
        </div>
      ) : (
        <div className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[var(--hover-row)] transition-colors">
          {/* Keep row toggle separate from action buttons/links to avoid nested interactive elements */}
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={() => setExpanded((prev) => !prev)}
            className="min-w-0 flex-1 text-left cursor-pointer"
          >
            {leftSummary}
          </button>

          <div className="flex flex-wrap items-center justify-end gap-2 shrink-0 pl-3.5 sm:pl-0 no-print">
            {hasRealScreenshot && (
              <button
                type="button"
                onClick={handleScreenshotTrigger}
                className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors cursor-pointer"
              >
                <Camera className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>Screenshot</span>
              </button>
            )}

            <IssueTrackingActions
              issue={issue}
              onCreateTaskFromIssue={onCreateTaskFromIssue}
              creatingTask={creatingTask}
            />

            <button
              type="button"
              aria-label={isOpen ? 'Collapse issue details' : 'Expand issue details'}
              aria-expanded={isOpen}
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--text)] transition-colors cursor-pointer"
            >
              {isOpen ? (
                <ChevronUp className="h-4 w-4" />
              ) : (
                <ChevronDown className="h-4 w-4" />
              )}
            </button>
          </div>
        </div>
      )}

      {isOpen && (
        <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/40 px-5 py-4 space-y-3">
          <dl className="rounded-lg border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 text-[12.5px]">
            <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
              <dt className="sm:col-span-3 text-[var(--text-muted)] font-medium">What happened</dt>
              <dd className="sm:col-span-9 text-[var(--text)] leading-relaxed break-words">
                {issue.whatHappened}
              </dd>
            </div>

            <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
              <dt className="sm:col-span-3 text-[var(--text-muted)] font-medium">Expected</dt>
              <dd className="sm:col-span-9 text-[var(--text-muted)] leading-relaxed break-words">
                {issue.expected}
              </dd>
            </div>

            <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
              <dt className="sm:col-span-3 text-[var(--text-muted)] font-medium">Suggested fix</dt>
              <dd className="sm:col-span-9 text-[var(--text)] leading-relaxed break-words">
                {issue.suggestedFix}
              </dd>
            </div>

            {issue.technical.rawTitle && issue.technical.rawTitle !== issue.title && (
              <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                <dt className="sm:col-span-3 text-[var(--text-muted)] font-medium">Raw finding</dt>
                <dd className="sm:col-span-9 font-mono text-[11.5px] text-[var(--text-muted)] break-words">
                  {issue.technical.rawTitle}
                </dd>
              </div>
            )}

            {issue.technical.stepId && (
              <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                <dt className="sm:col-span-3 text-[var(--text-muted)] font-medium">Location</dt>
                <dd className="sm:col-span-9 font-mono text-[11.5px] text-[var(--text-muted)] break-all">
                  {issue.pagePath} · {issue.technical.stepId}
                </dd>
              </div>
            )}
          </dl>

          {issue.technical.evidence && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                Trace / Evidence
              </div>
              <pre className="p-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] overflow-x-auto text-[11.5px] font-mono leading-relaxed text-[var(--text)] whitespace-pre-wrap break-words">
                {issue.technical.evidence}
              </pre>
            </div>
          )}

          {hasRealScreenshot && forceExpandScreenshots && (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2">
              <img
                src={issue.screenshotUrl!}
                alt={`Screenshot for ${issue.title}`}
                className="w-full max-h-[340px] object-contain rounded"
              />
            </div>
          )}

          {hasRealScreenshot && !forceExpandScreenshots && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 no-print">
              <button
                type="button"
                onClick={handleScreenshotTrigger}
                className="flex items-center gap-3 min-w-0 text-left group cursor-pointer"
              >
                <div className="h-12 w-20 rounded border border-[var(--border)] bg-[var(--surface-elevated)] overflow-hidden shrink-0">
                  <img
                    src={issue.screenshotUrl!}
                    alt={`Capture thumbnail for ${issue.title}`}
                    className="h-full w-full object-cover object-top group-hover:scale-[1.03] transition-transform"
                  />
                </div>
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[var(--text)]">
                    Captured screenshot
                  </div>
                  <div className="font-mono text-[11.5px] text-[var(--text-muted)] truncate">
                    {issue.stepLabel} · {issue.pagePath}
                  </div>
                </div>
              </button>

              <button
                type="button"
                onClick={handleScreenshotTrigger}
                className="text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] shrink-0 cursor-pointer"
              >
                Open capture →
              </button>
            </div>
          )}

          {hasRealScreenshot && !onOpenScreenshot && inlineShotOpen && !forceExpandScreenshots && (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2">
              <img
                src={issue.screenshotUrl!}
                alt={`Screenshot for ${issue.title}`}
                className="w-full max-h-[340px] object-contain rounded"
              />
            </div>
          )}

          {!forceExpandScreenshots && issue.jumpLogId && onViewStep && (
            <div className="flex justify-end pt-0.5 no-print">
              <button
                type="button"
                onClick={() => onViewStep(issue.jumpLogId!)}
                className="text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] cursor-pointer"
              >
                View in Activity →
              </button>
            </div>
          )}
        </div>
      )}
    </article>
  )
}
