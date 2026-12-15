'use client'

// Step 5 of 5 (Rule -> Capture -> Collect -> Save -> Show): read-only UI card displaying persisted run token & credit usage.
// Edit this file only for layout/formatting tweaks; keep all credit and USD cost math in packages/shared/src/credits.ts.
import React from 'react'
import { Cpu, Zap } from 'lucide-react'
import type { RunUsageSummary } from '@testing-agent/shared'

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

// Display-only formatter turning raw token counts into compact labels (e.g. 107197 -> 107.2k)
function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

// Display-only formatter for pre-calculated USD cost without doing any pricing math in the UI
function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.0000'
  return `$${usd.toFixed(4)}`
}

// Render the AI Token & Credit Usage summary card, or null on historical runs without usage data
export function RunUsageCard({ usage }: RunUsageCardProps) {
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
      aria-label="AI token and credit usage"
      className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4"
    >
      {/* Top row: Credits Used headline + Estimated Cost */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-muted)]">
            <Zap className="h-3.5 w-3.5 shrink-0" />
            <span>AI Usage &amp; Credits</span>
          </div>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-[20px] font-bold tabular-nums text-[var(--text)] leading-tight">
              {usage.creditsUsed} {usage.creditsUsed === 1 ? 'credit' : 'credits'}
            </span>
            <span className="text-[12px] mono-data tabular-nums text-[var(--text-muted)]">
              {formatTokens(usage.totalTokens)} tokens · {usage.totalCalls}{' '}
              {usage.totalCalls === 1 ? 'AI call' : 'AI calls'}
            </span>
          </div>
        </div>

        <div className="text-left sm:text-right shrink-0">
          <div className="text-[11px] text-[var(--text-muted)]">Est. Cost</div>
          <div className="text-[15px] font-semibold mono-data tabular-nums text-[var(--text)]">
            {formatCostUsd(usage.estimatedCostUsd)}
          </div>
        </div>
      </div>

      {/* Token split: Input, Output, and Cached counts */}
      <div className="grid grid-cols-3 gap-2.5">
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/40 px-3 py-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">Input</div>
          <div className="text-[14px] font-semibold mono-data tabular-nums text-[var(--text)]">
            {formatTokens(usage.inputTokens)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/40 px-3 py-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">Output</div>
          <div className="text-[14px] font-semibold mono-data tabular-nums text-[var(--text)]">
            {formatTokens(usage.outputTokens)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/40 px-3 py-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">Cached</div>
          <div className="text-[14px] font-semibold mono-data tabular-nums text-[var(--text)]">
            {formatTokens(usage.cachedTokens)}
          </div>
        </div>
      </div>

      {/* Stage & model breakdown */}
      {(stageEntries.length > 0 || modelEntries.length > 0) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1 border-t border-[var(--border)]">
          {stageEntries.length > 0 && (
            <div className="space-y-1.5 pt-2">
              <div className="text-[11.5px] font-medium text-[var(--text-muted)]">By Stage</div>
              <div className="space-y-1">
                {stageEntries.map(([stage, stats]) => (
                  <div
                    key={stage}
                    className="flex items-center justify-between gap-2 text-[12px]"
                  >
                    <span className="text-[var(--text)]">
                      {STAGE_LABELS[stage] || stage}
                    </span>
                    <span className="mono-data tabular-nums text-[var(--text-muted)]">
                      {formatTokens(stats.totalTokens)} · {stats.calls}{' '}
                      {stats.calls === 1 ? 'call' : 'calls'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {modelEntries.length > 0 && (
            <div className="space-y-1.5 pt-2">
              <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-muted)]">
                <Cpu className="h-3 w-3 shrink-0" />
                <span>Models Used</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {modelEntries.map(([model, stats]) => (
                  <span
                    key={model}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)]/60 px-2.5 py-0.5 text-[11.5px] mono-data text-[var(--text)]"
                  >
                    <span>{model}</span>
                    <span className="text-[var(--text-muted)]">
                      {formatTokens(stats.totalTokens)}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
