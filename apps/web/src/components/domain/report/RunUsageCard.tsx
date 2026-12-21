'use client'

// Collapsible read-only accordion displaying persisted per-run AI token and credit usage.
// Main entry point: RunUsageCard (collapsed by default; keeps all cost math in packages/shared).
import React, { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { RunUsageSummary } from '@testing-agent/shared'

// --- Types & Constants ---

interface RunUsageCardProps {
  usage: RunUsageSummary | null | undefined
}

const STAGE_ORDER = ['planner', 'executor', 'summary', 'other'] as const

const STAGE_LABELS: Record<string, string> = {
  planner: 'Planner',
  executor: 'Executor',
  summary: 'Summary',
  other: 'Other',
}

// --- Helpers ---

// Formats raw token counts into compact labels (e.g. 107197 -> 107.2k).
function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

// Formats persisted USD estimate without performing any pricing math in the UI.
function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.0000'
  return `$${usd.toFixed(4)}`
}

// --- Component ---

// Renders a quiet theme-aware collapsible accordion for AI usage, stage token breakdown, and models used.
export function RunUsageCard({ usage }: RunUsageCardProps) {
  const [expanded, setExpanded] = useState(false)

  if (!usage) return null

  // Sort known pipeline stages consistently while keeping any extra stage keys visible
  const stageEntries = Object.entries(usage.byStage || {}).sort(([a], [b]) => {
    const ia = STAGE_ORDER.indexOf(a as (typeof STAGE_ORDER)[number])
    const ib = STAGE_ORDER.indexOf(b as (typeof STAGE_ORDER)[number])
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
  })
  const modelEntries = Object.entries(usage.byModel || {})

  return (
    <section
      aria-label="AI usage and credits"
      className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] min-w-0">
          <span className="font-medium text-[var(--text)]">AI Usage &amp; Credits</span>
          <span className="text-[var(--text-muted)]/60">·</span>
          <span className="font-mono tabular-nums text-[var(--text)] font-medium">
            {usage.creditsUsed} {usage.creditsUsed === 1 ? 'credit' : 'credits'}
          </span>
          <span className="text-[var(--text-muted)]/60">·</span>
          <span className="font-mono tabular-nums text-[var(--text-muted)]">
            {formatTokens(usage.totalTokens)} tokens
          </span>
          <span className="text-[var(--text-muted)]/60">·</span>
          <span className="font-mono tabular-nums text-[var(--text-muted)]">
            {formatCostUsd(usage.estimatedCostUsd)}
          </span>
        </div>

        <span className="inline-flex items-center gap-1 text-[12px] text-[var(--text-muted)] shrink-0">
          <span>{expanded ? 'Hide' : 'Breakdown'}</span>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/40 px-5 py-4 space-y-4">
          {/* Token split summary row */}
          <div className="rounded-lg border border-[var(--border)] bg-[var(--border)] grid grid-cols-3 gap-px tabular-nums overflow-hidden">
            <div className="bg-[var(--surface)] px-3.5 py-2.5">
              <div className="text-[11px] text-[var(--text-muted)]">Input</div>
              <div className="font-mono text-[14px] font-semibold text-[var(--text)]">
                {formatTokens(usage.inputTokens)}
              </div>
            </div>
            <div className="bg-[var(--surface)] px-3.5 py-2.5">
              <div className="text-[11px] text-[var(--text-muted)]">Output</div>
              <div className="font-mono text-[14px] font-semibold text-[var(--text)]">
                {formatTokens(usage.outputTokens)}
              </div>
            </div>
            <div className="bg-[var(--surface)] px-3.5 py-2.5">
              <div className="text-[11px] text-[var(--text-muted)]">Cached</div>
              <div className="font-mono text-[14px] font-semibold text-[var(--text)]">
                {formatTokens(usage.cachedTokens)}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Stage breakdown table (strictly calls and totalTokens from real usage.byStage) */}
            {stageEntries.length > 0 && (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                <div className="px-3.5 py-2 border-b border-[var(--border)] text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                  By Stage
                </div>
                <table className="w-full text-[12.5px] tabular-nums">
                  <thead>
                    <tr className="!h-auto border-b border-[var(--border)] !bg-[var(--surface-elevated)]/50 text-[11px] text-[var(--text-muted)]">
                      <th className="!h-auto !py-2 px-3.5 text-left !font-medium !text-[var(--text-muted)]">
                        Stage
                      </th>
                      <th className="!h-auto !py-2 px-3 text-right !font-medium !text-[var(--text-muted)]">
                        Calls
                      </th>
                      <th className="!h-auto !py-2 px-3.5 text-right !font-medium !text-[var(--text-muted)]">
                        Tokens
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]/70">
                    {stageEntries.map(([stage, stats]) => (
                      <tr key={stage}>
                        <td className="py-2 px-3.5 text-[var(--text)]">
                          {STAGE_LABELS[stage] || stage}
                        </td>
                        <td className="py-2 px-3 text-right font-mono text-[var(--text-muted)]">
                          {stats.calls}
                        </td>
                        <td className="py-2 px-3.5 text-right font-mono text-[var(--text)]">
                          {formatTokens(stats.totalTokens)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Models used (strictly model key + totalTokens from real usage.byModel) */}
            {modelEntries.length > 0 && (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                <div className="px-3.5 py-2 border-b border-[var(--border)] text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                  Models Used
                </div>
                <ul className="divide-y divide-[var(--border)]/70">
                  {modelEntries.map(([model, stats]) => (
                    <li
                      key={model}
                      className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-[12.5px]"
                    >
                      <span className="font-mono text-[var(--text)] truncate">{model}</span>
                      <span className="font-mono tabular-nums text-[var(--text-muted)] shrink-0">
                        {formatTokens(stats.totalTokens)} tokens
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
