'use client'

import React, { useState } from 'react'
import { ChevronDown, ChevronUp, Image as ImageIcon } from 'lucide-react'
import type { IssueView } from '@/lib/reportModel'
import { TechnicalDetails } from '@/components/domain/report/TechnicalDetails'
import { cn } from '@/lib/utils'

interface IssueCardProps {
  issue: IssueView
  onViewStep?: (logId: string) => void
  forceExpandScreenshots?: boolean
  defaultExpanded?: boolean
}

const SEVERITY_BADGES: Record<string, string> = {
  critical: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
  major: 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300',
  minor: 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]',
  info: 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]',
}

export function IssueCard({
  issue,
  onViewStep,
  forceExpandScreenshots = false,
  defaultExpanded = false,
}: IssueCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [showShot, setShowShot] = useState(false)
  const badgeCls = SEVERITY_BADGES[issue.severity] || SEVERITY_BADGES.minor
  const isOpen = forceExpandScreenshots || expanded

  const headerContent = (
    <>
      <div className="space-y-1 min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className={cn('px-2 py-0.5 rounded-full border font-semibold capitalize', badgeCls)}>
            {issue.severity}
          </span>
          <span className="mono-data text-[var(--text-muted)]">{issue.code}</span>
          <span className="mono-data text-[var(--text-muted)] truncate max-w-[200px]">
            {issue.pagePath}
          </span>
          <span className="text-[var(--text-muted)]">· {issue.stepLabel}</span>
          {issue.occurrenceCount > 1 && (
            <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[10.5px] font-medium text-[var(--text-muted)]">
              ×{issue.occurrenceCount} occurrences
            </span>
          )}
        </div>
        <h3 className="text-[14px] font-semibold text-[var(--text)] leading-snug break-words">
          {issue.title}
        </h3>
      </div>

      {!forceExpandScreenshots && (
        <span className="mt-1 shrink-0 text-[var(--text-muted)]">
          {isOpen ? (
            <ChevronUp className="h-4 w-4" />
          ) : (
            <ChevronDown className="h-4 w-4" />
          )}
        </span>
      )}
    </>
  )

  return (
    <article className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden print-avoid-break">
      {forceExpandScreenshots ? (
        <div className="px-4 py-3.5 sm:px-5 flex items-start justify-between gap-3">
          {headerContent}
        </div>
      ) : (
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setExpanded((v) => !v)}
          className="w-full px-4 py-3.5 sm:px-5 flex items-start justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
        >
          {headerContent}
        </button>
      )}

      {isOpen && (
        <div className="border-t border-[var(--border)] p-4 sm:p-5 space-y-3 bg-[var(--surface-elevated)]/20">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[12.5px]">
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 space-y-1">
              <div className="text-[10.5px] font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                What happened
              </div>
              <p className="text-[var(--text)] leading-relaxed break-words">
                {issue.whatHappened}
              </p>
            </div>

            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 space-y-1">
              <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Expected
              </div>
              <p className="text-[var(--text-muted)] leading-relaxed break-words">
                {issue.expected}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-[12px]">
            <p className="text-[var(--text-muted)] flex-1 min-w-[200px]">
              <strong className="text-[var(--text)]">Suggested fix: </strong>
              {issue.suggestedFix}
            </p>

            <div className="flex items-center gap-3 shrink-0 no-print">
              {issue.screenshotUrl && !forceExpandScreenshots && (
                <button
                  type="button"
                  onClick={() => setShowShot((v) => !v)}
                  className="inline-flex items-center gap-1 font-medium text-[var(--primary)] hover:underline cursor-pointer"
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                  {showShot ? 'Hide screenshot' : 'Screenshot'}
                </button>
              )}
              {issue.jumpLogId && onViewStep && (
                <button
                  type="button"
                  onClick={() => onViewStep(issue.jumpLogId!)}
                  className="font-semibold text-[var(--text)] hover:underline cursor-pointer"
                >
                  View in Activity →
                </button>
              )}
            </div>
          </div>

          {issue.screenshotUrl && (showShot || forceExpandScreenshots) && (
            <div className="rounded-lg border border-[var(--border)] bg-black/5 p-2">
              <img
                src={issue.screenshotUrl}
                alt={`Screenshot for ${issue.title}`}
                className="w-full max-h-[340px] object-contain rounded"
              />
            </div>
          )}

          {!forceExpandScreenshots && (
            <TechnicalDetails>
              <div>
                <span className="font-semibold text-[var(--text)]">Raw finding: </span>
                <span className="mono-data">{issue.technical.rawTitle}</span>
              </div>
              {issue.technical.rawDetail && (
                <div>
                  <span className="font-semibold text-[var(--text)]">Detail: </span>
                  {issue.technical.rawDetail}
                </div>
              )}
              {issue.technical.stepId && (
                <div>
                  <span className="font-semibold text-[var(--text)]">Step ID: </span>
                  <span className="mono-data">{issue.technical.stepId}</span>
                </div>
              )}
              {issue.technical.evidence && (
                <pre className="mt-1 p-2 rounded border border-[var(--border)] bg-[var(--surface)] overflow-x-auto text-[11px] mono-data whitespace-pre-wrap">
                  {issue.technical.evidence}
                </pre>
              )}
            </TechnicalDetails>
          )}
        </div>
      )}
    </article>
  )
}
