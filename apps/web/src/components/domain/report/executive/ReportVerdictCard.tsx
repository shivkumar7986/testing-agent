'use client'

// Executive verdict card with 3px status accent, headline, summary, and recommended next step footer.
// Main entry point: ReportVerdictCard.
import React from 'react'
import type { RunOverviewSummary } from '@testing-agent/shared'
import type { ReportVerdict } from '@/lib/reportModel'
import { redactSensitiveText } from '@/lib/reportModel'
import { cn } from '@/lib/utils'
import { VERDICT_THEME, formatEnvironmentLabel } from './reportHelpers'

// --- Types & Constants ---

interface ReportVerdictCardProps {
  verdict: ReportVerdict
  verdictLabel: string
  headline: string
  plainSummary: string
  websiteName?: string
  environment?: string
  overview?: RunOverviewSummary | null
  fallbackNextStep?: string
}

// --- Component ---

// Renders the executive verdict card with left status accent and optional recommended next step footer.
export function ReportVerdictCard({
  verdict,
  verdictLabel,
  headline,
  plainSummary,
  websiteName,
  environment,
  overview,
  fallbackNextStep,
}: ReportVerdictCardProps) {
  const accent = VERDICT_THEME[verdict] || VERDICT_THEME.partial
  const envLabel = formatEnvironmentLabel(environment)
  const nextStepText =
    redactSensitiveText(overview?.nextStep || fallbackNextStep || '').trim() || null

  return (
    <section
      aria-label="Executive verdict"
      className={cn(
        'rounded-xl border border-[var(--border)] border-l-[3px] bg-[var(--surface)] overflow-hidden print-avoid-break print:break-inside-avoid',
        accent.borderCls
      )}
    >
      <div className="p-5 sm:p-6 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', accent.dotCls)} />
            <span className={accent.textCls}>{verdictLabel}</span>
          </span>

          {websiteName && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="text-[var(--text-muted)]">{websiteName}</span>
            </>
          )}

          {envLabel && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] font-mono text-[10.5px] font-medium text-[var(--text-muted)] leading-none">
              {envLabel}
            </span>
          )}
        </div>

        <h2 className="text-[17px] sm:text-[18px] font-semibold tracking-tight text-[var(--text)] leading-snug">
          {headline}
        </h2>

        <p className="text-[13.5px] leading-relaxed text-[var(--text-muted)] max-w-3xl">
          {plainSummary}
        </p>
      </div>

      {nextStepText && (
        <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/40 px-5 sm:px-6 py-3 text-[12.5px] leading-relaxed text-[var(--text-muted)]">
          <span className="font-semibold text-[var(--text)]">Recommended Next Step: </span>
          <span>{nextStepText}</span>
        </div>
      )}
    </section>
  )
}
