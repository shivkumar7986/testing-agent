'use client'

// Section 6 (Document Footer): generation timestamp, target metadata, and link to detailed run logs.
// Main entry point: ReportDocumentFooter.
import React from 'react'
import Link from 'next/link'
import type { Run } from '@/mocks/data/runs.mock'
import { formatEnvironmentLabel, formatReportDateTime } from './reportHelpers'

// --- Types & Constants ---

interface ReportDocumentFooterProps {
  run: Run
}

// --- Component ---

// Renders the calm document footer with generation metadata and non-printing run log navigation.
export function ReportDocumentFooter({ run }: ReportDocumentFooterProps) {
  const reportCreatedAt = (run.report as { createdAt?: string } | null | undefined)?.createdAt
  const generatedLabel = formatReportDateTime(
    reportCreatedAt || run.finishedAt || run.startedAt,
    run.dateLabel
  )
  const envLabel = formatEnvironmentLabel(run.environment)
  const siteSuffix = run.websiteName
    ? envLabel
      ? `${run.websiteName} (${envLabel})`
      : run.websiteName
    : envLabel

  const leftSegments = [
    generatedLabel ? `Generated on ${generatedLabel}` : null,
    `Run #${run.runNumber}`,
    siteSuffix || null,
  ].filter(Boolean)

  return (
    <footer className="pt-4 border-t border-[var(--border)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[12px] text-[var(--text-muted)]">
      <p className="tabular-nums">{leftSegments.join(' · ')}</p>

      <Link
        href={`/runs/${run.id}`}
        className="font-medium text-[var(--text)] hover:text-[var(--primary)] transition-colors shrink-0 print:hidden no-print"
      >
        Inspect full step-by-step logs in Run #{run.runNumber} →
      </Link>
    </footer>
  )
}
