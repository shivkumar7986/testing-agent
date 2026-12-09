'use client'

import React, { useState } from 'react'
import { Image as ImageIcon } from 'lucide-react'
import type { HumanizedStep } from '@/lib/reportModel'
import { TechnicalDetails } from '@/components/domain/report/TechnicalDetails'
import { cn } from '@/lib/utils'

interface ActivityTimelineProps {
  steps: HumanizedStep[]
  highlightedLogId?: string | null
}

function formatMs(ms: number): string {
  if (!ms || ms <= 0) return '—'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function ActivityTimeline({ steps, highlightedLogId }: ActivityTimelineProps) {
  const [showInternal, setShowInternal] = useState(false)
  const [openShots, setOpenShots] = useState<Record<string, boolean>>({})

  const internalCount = steps.filter((s) => s.internal).length
  const visibleSteps = showInternal ? steps : steps.filter((s) => !s.internal)

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12.5px] font-medium text-[var(--text)]">
          {visibleSteps.length} {visibleSteps.length === 1 ? 'action recorded' : 'actions recorded'}
        </span>

        {internalCount > 0 && (
          <button
            type="button"
            onClick={() => setShowInternal((v) => !v)}
            className="text-[12px] font-medium text-[var(--primary)] hover:underline cursor-pointer no-print"
          >
            {showInternal
              ? `Hide agent self-corrections (${internalCount})`
              : `Show agent self-corrections (${internalCount})`}
          </button>
        )}
      </div>

      {visibleSteps.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] py-10 text-center text-[13px] text-[var(--text-muted)]">
          No actions recorded for this run yet.
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)] overflow-hidden">
          {visibleSteps.map((step, idx) => {
            const shotOpen = Boolean(openShots[step.logId])
            const isHighlighted = highlightedLogId === step.logId
            const dotCls =
              step.status === 'passed'
                ? 'bg-emerald-500'
                : step.status === 'failed'
                  ? 'bg-rose-500'
                  : 'bg-amber-500'

            return (
              <div
                key={step.logId}
                id={`activity-step-${step.logId}`}
                className={cn(
                  'p-4 space-y-2 transition-colors',
                  isHighlighted ? 'bg-[var(--primary-tint)]/35' : ''
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <span className="text-[11.5px] mono-data text-[var(--text-muted)] w-6 shrink-0">
                      {step.stepNumber ? `${step.stepNumber}.` : '·'}
                    </span>
                    <span className={cn('h-2 w-2 rounded-full shrink-0', dotCls)} />
                    <span className="text-[13.5px] font-medium text-[var(--text)] break-words">
                      {step.summary}
                    </span>
                    {step.internal && (
                      <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[10.5px] text-[var(--text-muted)] shrink-0">
                        Self-correction
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-3 shrink-0 text-[11.5px] text-[var(--text-muted)]">
                    <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)]/50 mono-data truncate max-w-[150px]">
                      {step.pagePath}
                    </span>
                    <span className="mono-data tabular-nums">{formatMs(step.durationMs)}</span>
                    {step.screenshotUrl && (
                      <button
                        type="button"
                        onClick={() =>
                          setOpenShots((p) => ({ ...p, [step.logId]: !p[step.logId] }))
                        }
                        className="inline-flex items-center gap-1 font-medium text-[var(--primary)] hover:underline cursor-pointer no-print"
                      >
                        <ImageIcon className="h-3.5 w-3.5" />
                        {shotOpen ? 'Hide' : 'Screenshot'}
                      </button>
                    )}
                  </div>
                </div>

                {step.screenshotUrl && shotOpen && (
                  <div className="ml-8 rounded-lg border border-[var(--border)] bg-black/5 p-1.5">
                    <img
                      src={step.screenshotUrl}
                      alt={`Step ${step.stepNumber ?? idx + 1} screenshot`}
                      className="w-full max-h-[360px] object-contain rounded"
                    />
                  </div>
                )}

                <div className="ml-0 sm:ml-8">
                  <TechnicalDetails>
                    <div>
                      <span className="font-semibold text-[var(--text)]">Action: </span>
                      <span className="mono-data">{step.technical.rawAction}</span>
                    </div>
                    {step.technical.nonSensitiveValue && (
                      <div>
                        <span className="font-semibold text-[var(--text)]">Entered value: </span>
                        <span className="mono-data">{step.technical.nonSensitiveValue}</span>
                      </div>
                    )}
                    {step.technical.thought && (
                      <div>
                        <span className="font-semibold text-[var(--text)]">Agent reasoning: </span>
                        {step.technical.thought}
                      </div>
                    )}
                    {step.technical.expectText && (
                      <div>
                        <span className="font-semibold text-[var(--text)]">Expected: </span>
                        {step.technical.expectText}
                      </div>
                    )}
                    <div>
                      <span className="font-semibold text-[var(--text)]">Result: </span>
                      {step.technical.resultDetail}
                    </div>
                    {(step.technical.postUrl || step.technical.preUrl) && (
                      <div>
                        <span className="font-semibold text-[var(--text)]">URL: </span>
                        <span className="mono-data">
                          {step.technical.postUrl || step.technical.preUrl}
                        </span>
                      </div>
                    )}
                  </TechnicalDetails>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
