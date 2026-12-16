'use client'

// Summary panel displaying tracked issues resolved during the current test run.
// Main entry point: FixedIssuesCard (returns null when no issues were fixed).
import React from 'react'
import type { FixedIssueSnapshot, IssueDeltaSummary } from '@testing-agent/shared'

// --- Types & Constants ---

interface FixedIssuesCardProps {
  issueDelta?: IssueDeltaSummary | null
}

// --- Helpers ---

// Renders one resolved issue row with quiet path and first-seen history metadata.
function FixedIssueRow({ item }: { item: FixedIssueSnapshot }) {
  return (
    <li className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
      <div className="min-w-0 space-y-0.5">
        <p className="text-[13.5px] font-medium text-[var(--text)] leading-snug break-words">
          {item.title}
        </p>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-[var(--text-muted)]">
          <span className="font-mono truncate max-w-[280px]">
            {item.normalizedPath || '/'}
          </span>
          {item.firstSeenRunNumber !== null && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span>First seen in Run #{item.firstSeenRunNumber}</span>
            </>
          )}
        </div>
      </div>

      <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-emerald-700 dark:text-emerald-400 print:text-emerald-700 shrink-0">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
        Fixed
      </span>
    </li>
  )
}

// --- Component ---

// Renders the resolved-issues card with a thin emerald left border when issues were fixed.
export function FixedIssuesCard({ issueDelta }: FixedIssuesCardProps) {
  if (!issueDelta || issueDelta.fixedIssues.length === 0) return null

  const fixedTotal = issueDelta.fixedCount || issueDelta.fixedIssues.length

  return (
    <section
      aria-label="Resolved in this run"
      className="rounded-xl border border-[var(--border)] border-l-[3px] border-l-emerald-500 bg-[var(--surface)] overflow-hidden print-avoid-break print:break-inside-avoid"
    >
      <div className="px-5 py-3 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
          <h3 className="text-[13px] font-semibold text-[var(--text)]">
            Resolved in this run{' '}
            <span className="font-mono font-normal text-[var(--text-muted)]">({fixedTotal})</span>
          </h3>
        </div>
        <span className="text-[12px] text-[var(--text-muted)]">
          No longer reproduced on visited paths
        </span>
      </div>

      <ul className="divide-y divide-[var(--border)]/70">
        {issueDelta.fixedIssues.map((item) => (
          <FixedIssueRow key={item.issueId} item={item} />
        ))}
      </ul>
    </section>
  )
}
