'use client'

import React from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  PauseCircle,
  Printer,
  ShieldAlert,
  XCircle,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { ReportVerdict } from '@/lib/reportModel'
import { cn } from '@/lib/utils'

interface VerdictBannerProps {
  verdict: ReportVerdict
  label: string
  headline: string
  summary: string
  websiteName?: string
  showPrintButton?: boolean
}

const VERDICT_STYLES: Record<
  ReportVerdict,
  {
    badgeCls: string
    borderCls: string
    iconCls: string
    Icon: React.ComponentType<{ className?: string }>
  }
> = {
  passed: {
    badgeCls:
      'border-emerald-700/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    borderCls: 'border-emerald-500/25',
    iconCls: 'text-emerald-600 dark:text-emerald-400',
    Icon: CheckCircle2,
  },
  passed_with_issues: {
    badgeCls:
      'border-amber-700/20 bg-amber-500/10 text-amber-800 dark:text-amber-300',
    borderCls: 'border-amber-500/30',
    iconCls: 'text-amber-600 dark:text-amber-400',
    Icon: AlertTriangle,
  },
  partial: {
    badgeCls:
      'border-amber-700/20 bg-amber-500/10 text-amber-800 dark:text-amber-300',
    borderCls: 'border-amber-500/30',
    iconCls: 'text-amber-600 dark:text-amber-400',
    Icon: PauseCircle,
  },
  blocked: {
    badgeCls:
      'border-amber-700/20 bg-amber-500/10 text-amber-800 dark:text-amber-300',
    borderCls: 'border-amber-500/30',
    iconCls: 'text-amber-600 dark:text-amber-400',
    Icon: ShieldAlert,
  },
  failed: {
    badgeCls: 'border-rose-700/20 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    borderCls: 'border-rose-500/30',
    iconCls: 'text-rose-600 dark:text-rose-400',
    Icon: XCircle,
  },
  stopped: {
    badgeCls:
      'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]',
    borderCls: 'border-[var(--border)]',
    iconCls: 'text-[var(--text-muted)]',
    Icon: PauseCircle,
  },
  error: {
    badgeCls: 'border-rose-700/20 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    borderCls: 'border-rose-500/30',
    iconCls: 'text-rose-600 dark:text-rose-400',
    Icon: XCircle,
  },
}

export function VerdictBanner({
  verdict,
  label,
  headline,
  summary,
  websiteName,
  showPrintButton = true,
}: VerdictBannerProps) {
  const cfg = VERDICT_STYLES[verdict] || VERDICT_STYLES.partial
  const { Icon } = cfg

  return (
    <section
      className={cn(
        'rounded-xl border bg-[var(--surface)] p-5 sm:p-6 space-y-3',
        cfg.borderCls
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-semibold',
              cfg.badgeCls
            )}
          >
            <Icon className={cn('h-3.5 w-3.5 shrink-0', cfg.iconCls)} />
            {label}
          </span>
          {websiteName && (
            <span className="text-[12px] text-[var(--text-muted)]">
              {websiteName}
            </span>
          )}
        </div>

        {showPrintButton && typeof window !== 'undefined' && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => window.print()}
            className="gap-1.5 no-print"
          >
            <Printer className="h-3.5 w-3.5" />
            Save as PDF
          </Button>
        )}
      </div>

      <h2 className="text-[19px] sm:text-[21px] font-semibold tracking-tight text-[var(--text)] leading-snug">
        {headline}
      </h2>

      <p className="max-w-3xl text-[13.5px] sm:text-[14px] leading-6 text-[var(--text-muted)]">
        {summary}
      </p>
    </section>
  )
}
