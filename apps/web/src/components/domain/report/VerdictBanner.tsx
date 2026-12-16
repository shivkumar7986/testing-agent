'use client'

// Executive verdict card with semantic left accent, optional next step, print action, and key capture strip.
// Main entry point: VerdictBanner.
import React from 'react'
import { Printer } from 'lucide-react'
import type { ReportVerdict } from '@/lib/reportModel'
import type { ScreenshotCapture } from '@/components/domain/report/ScreenshotLightbox'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

export interface KeyCapturePreview {
  capture: ScreenshotCapture
  captureIndex: number
  totalCaptures: number
}

interface VerdictBannerProps {
  verdict: ReportVerdict
  label: string
  headline: string
  summary: string
  websiteName?: string
  nextStep?: string | null
  keyCapture?: KeyCapturePreview | null
  onOpenKeyCapture?: (index: number) => void
  showPrintButton?: boolean
}

const VERDICT_ACCENTS: Record<
  ReportVerdict,
  { borderCls: string; dotCls: string; labelCls: string }
> = {
  passed: {
    borderCls: 'border-l-emerald-500',
    dotCls: 'bg-emerald-500',
    labelCls: 'text-emerald-700 dark:text-emerald-400',
  },
  passed_with_issues: {
    borderCls: 'border-l-amber-500',
    dotCls: 'bg-amber-500',
    labelCls: 'text-amber-700 dark:text-amber-400',
  },
  partial: {
    borderCls: 'border-l-amber-500',
    dotCls: 'bg-amber-500',
    labelCls: 'text-amber-700 dark:text-amber-400',
  },
  blocked: {
    borderCls: 'border-l-amber-500',
    dotCls: 'bg-amber-500',
    labelCls: 'text-amber-700 dark:text-amber-400',
  },
  failed: {
    borderCls: 'border-l-rose-600 dark:border-l-rose-500',
    dotCls: 'bg-rose-600 dark:bg-rose-500',
    labelCls: 'text-rose-700 dark:text-rose-400',
  },
  stopped: {
    borderCls: 'border-l-[var(--border-hover)]',
    dotCls: 'bg-[var(--text-muted)]',
    labelCls: 'text-[var(--text-muted)]',
  },
  error: {
    borderCls: 'border-l-rose-600 dark:border-l-rose-500',
    dotCls: 'bg-rose-600 dark:bg-rose-500',
    labelCls: 'text-rose-700 dark:text-rose-400',
  },
}

// --- Component ---

// Renders the top-of-summary executive verdict card with optional next step and key screenshot preview.
export function VerdictBanner({
  verdict,
  label,
  headline,
  summary,
  websiteName,
  nextStep,
  keyCapture,
  onOpenKeyCapture,
  showPrintButton = true,
}: VerdictBannerProps) {
  const accent = VERDICT_ACCENTS[verdict] || VERDICT_ACCENTS.partial
  const cleanNextStep = nextStep?.trim() || ''

  return (
    <section
      aria-label="Run verdict"
      className={cn(
        'rounded-xl border border-[var(--border)] border-l-[3px] bg-[var(--surface)] overflow-hidden print-avoid-break',
        accent.borderCls
      )}
    >
      <div className="p-5 sm:p-6 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <span className="inline-flex items-center gap-2 font-medium">
              <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', accent.dotCls)} />
              <span className={accent.labelCls}>{label}</span>
            </span>
            {websiteName && (
              <>
                <span className="text-[var(--text-muted)]/60">·</span>
                <span className="text-[var(--text-muted)]">{websiteName}</span>
              </>
            )}
          </div>

          {showPrintButton && typeof window !== 'undefined' && (
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors cursor-pointer no-print"
            >
              <Printer className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span>Save as PDF</span>
            </button>
          )}
        </div>

        <h2 className="text-[18px] sm:text-[19px] font-semibold tracking-tight text-[var(--text)] leading-snug">
          {headline}
        </h2>

        <p className="max-w-3xl text-[13.5px] leading-relaxed text-[var(--text-muted)]">
          {summary}
        </p>

        {cleanNextStep && (
          <p className="pt-0.5 text-[12.5px] leading-relaxed text-[var(--text-muted)]">
            <span className="font-semibold text-[var(--text)]">Next step: </span>
            {cleanNextStep}
          </p>
        )}
      </div>

      {keyCapture && (
        <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/45 px-5 py-3 flex flex-wrap items-center justify-between gap-3 no-print">
          <button
            type="button"
            onClick={() => onOpenKeyCapture?.(keyCapture.captureIndex)}
            className="flex items-center gap-3 min-w-0 flex-1 text-left group cursor-pointer"
          >
            <div className="h-10 w-16 rounded border border-[var(--border)] bg-[var(--surface)] overflow-hidden shrink-0">
              <img
                src={keyCapture.capture.screenshotUrl}
                alt={`Preview of ${keyCapture.capture.title}`}
                className="h-full w-full object-cover object-top group-hover:scale-[1.03] transition-transform"
              />
            </div>
            <div className="min-w-0 space-y-0.5">
              <p className="text-[12.5px] font-medium text-[var(--text)] truncate">
                {keyCapture.capture.title}
              </p>
              <p className="font-mono text-[11.5px] tabular-nums text-[var(--text-muted)] truncate">
                Capture {keyCapture.captureIndex + 1} of {keyCapture.totalCaptures} ·{' '}
                {keyCapture.capture.stepRef} · {keyCapture.capture.pagePath}
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onOpenKeyCapture?.(keyCapture.captureIndex)}
            className="text-[12.5px] font-medium text-[var(--text)] hover:text-[var(--primary)] transition-colors shrink-0 cursor-pointer"
          >
            View screenshot →
          </button>
        </div>
      )}
    </section>
  )
}
