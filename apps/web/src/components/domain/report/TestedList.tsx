'use client'

import React, { useState } from 'react'
import { ChevronDown, ChevronUp, Image as ImageIcon } from 'lucide-react'
import type { TestedItemView } from '@/lib/reportModel'
import { TechnicalDetails } from '@/components/domain/report/TechnicalDetails'
import { cn } from '@/lib/utils'

interface TestedListProps {
  items: TestedItemView[]
  expandedItemId?: string | null
  onToggleItem?: (id: string | null) => void
  forceExpandAll?: boolean
}

function formatMs(ms: number): string {
  if (!ms || ms <= 0) return '—'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

const STATUS_META: Record<
  TestedItemView['status'],
  { label: string; dotCls: string; pillCls: string }
> = {
  passed: {
    label: 'Passed',
    dotCls: 'bg-emerald-500',
    pillCls: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  },
  failed: {
    label: 'Failed',
    dotCls: 'bg-rose-500',
    pillCls: 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300',
  },
  blocked: {
    label: 'Could not be tested',
    dotCls: 'bg-amber-500',
    pillCls: 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300',
  },
  skipped: {
    label: 'Could not be tested',
    dotCls: 'bg-amber-500',
    pillCls: 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300',
  },
  pending: {
    label: 'Not started',
    dotCls: 'bg-neutral-400',
    pillCls: 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]',
  },
  in_progress: {
    label: 'Testing',
    dotCls: 'bg-sky-500 animate-pulse',
    pillCls: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  },
}

export function TestedList({
  items,
  expandedItemId,
  onToggleItem,
  forceExpandAll = false,
}: TestedListProps) {
  const [filter, setFilter] = useState<'all' | 'failed' | 'untested' | 'passed'>('all')
  const [localExpandedId, setLocalExpandedId] = useState<string | null | undefined>(undefined)
  const [openShots, setOpenShots] = useState<Record<string, boolean>>({})
  const [showInternalByItem, setShowInternalByItem] = useState<Record<string, boolean>>({})

  const activeExpanded =
    expandedItemId !== undefined ? expandedItemId : localExpandedId

  const hasFailed = items.some((i) => i.status === 'failed')
  const hasUntested = items.some(
    (i) => i.status === 'blocked' || i.status === 'skipped' || i.status === 'pending'
  )

  const filtered = forceExpandAll
    ? items
    : items.filter((it) => {
        if (filter === 'all') return true
        if (filter === 'failed') return it.status === 'failed'
        if (filter === 'untested') {
          return it.status === 'blocked' || it.status === 'skipped' || it.status === 'pending'
        }
        return it.status === 'passed'
      })

  const defaultExpandedId = (
    filtered.find((i) => i.status === 'failed' || i.status === 'blocked') || filtered[0]
  )?.id

  const handleToggle = (id: string, currentlyOpen: boolean) => {
    const next = currentlyOpen ? null : id
    if (onToggleItem) onToggleItem(next)
    else setLocalExpandedId(next)
  }

  return (
    <div className="space-y-3">
      {!forceExpandAll && items.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 no-print">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: 'all', label: 'All' },
                ...(hasFailed ? [{ id: 'failed' as const, label: 'Failed' }] : []),
                ...(hasUntested
                  ? [{ id: 'untested' as const, label: 'Could not be tested' }]
                  : []),
                { id: 'passed', label: 'Passed' },
              ] as Array<{ id: typeof filter; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFilter(opt.id)}
                className={cn(
                  'px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer',
                  filter === opt.id
                    ? 'bg-[var(--text)] text-[var(--surface)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <span className="text-[11.5px] text-[var(--text-muted)]">
            {filtered.length} {filtered.length === 1 ? 'check' : 'checks'}
          </span>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] py-10 text-center text-[13px] text-[var(--text-muted)]">
          No checks match this filter.
        </div>
      ) : (
        filtered.map((item) => {
          const isOpen = forceExpandAll
            ? true
            : activeExpanded === undefined
              ? item.id === defaultExpandedId
              : activeExpanded === item.id
          const meta = STATUS_META[item.status] || STATUS_META.pending
          const showInternal = Boolean(showInternalByItem[item.id])
          const visibleSteps = showInternal
            ? item.steps
            : item.steps.filter((s) => !s.internal)

          return (
            <section
              key={item.id}
              className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden print-avoid-break"
            >
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => handleToggle(item.id, isOpen)}
                className="w-full px-4 py-3.5 flex items-start justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
              >
                <div className="min-w-0 space-y-1.5 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-semibold',
                        meta.pillCls
                      )}
                    >
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', meta.dotCls)} />
                      {meta.label}
                    </span>
                    <span className="mono-data text-[var(--text-muted)]">{item.code}</span>
                    {item.visibleStepsCount > 0 && (
                      <span className="text-[var(--text-muted)]">
                        {item.visibleStepsCount}{' '}
                        {item.visibleStepsCount === 1 ? 'step' : 'steps'}
                        {item.durationMs > 0 ? ` · ${formatMs(item.durationMs)}` : ''}
                      </span>
                    )}
                    {item.issueCount > 0 && (
                      <span className="px-2 py-0.5 rounded-full border border-rose-500/30 bg-rose-500/10 text-[10.5px] font-semibold text-rose-700 dark:text-rose-300">
                        {item.issueCount} {item.issueCount === 1 ? 'issue' : 'issues'}
                      </span>
                    )}
                  </div>
                  <div className="text-[14px] font-semibold text-[var(--text)] leading-snug">
                    {item.title}
                  </div>
                  <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                    {item.plainResult}
                  </p>
                </div>

                {!forceExpandAll && (
                  <span className="mt-1 shrink-0 text-[var(--text-muted)]">
                    {isOpen ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </span>
                )}
              </button>

              {isOpen && (
                <div className="border-t border-[var(--border)] p-4 space-y-3 bg-[var(--surface-elevated)]/20">
                  {visibleSteps.length === 0 && item.internalStepsCount === 0 ? (
                    <p className="text-[12.5px] text-[var(--text-muted)]">
                      {item.note || 'No browser actions were executed for this check.'}
                    </p>
                  ) : (
                    <>
                      <ol className="space-y-2">
                        {visibleSteps.map((step, idx) => {
                          const shotOpen = forceExpandAll || Boolean(openShots[step.logId])
                          const stepDot =
                            step.status === 'passed'
                              ? 'bg-emerald-500'
                              : step.status === 'failed'
                                ? 'bg-rose-500'
                                : 'bg-amber-500'

                          return (
                            <li
                              key={step.logId}
                              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 space-y-2"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  <span className="text-[11.5px] mono-data text-[var(--text-muted)] shrink-0">
                                    {step.stepNumber ?? idx + 1}.
                                  </span>
                                  <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', stepDot)} />
                                  <span className="text-[13px] font-medium text-[var(--text)] break-words">
                                    {step.summary}
                                  </span>
                                  {step.internal && (
                                    <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[10px] text-[var(--text-muted)]">
                                      Self-correction
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2.5 shrink-0 text-[11.5px] text-[var(--text-muted)]">
                                  <span className="mono-data truncate max-w-[140px]">
                                    {step.pagePath}
                                  </span>
                                  {step.screenshotUrl && !forceExpandAll && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setOpenShots((p) => ({
                                          ...p,
                                          [step.logId]: !p[step.logId],
                                        }))
                                      }
                                      className="inline-flex items-center gap-1 font-medium text-[var(--primary)] hover:underline cursor-pointer no-print"
                                    >
                                      <ImageIcon className="h-3 w-3" />
                                      {shotOpen ? 'Hide' : 'Screenshot'}
                                    </button>
                                  )}
                                </div>
                              </div>

                              {step.screenshotUrl && shotOpen && (
                                <div className="rounded-md border border-[var(--border)] bg-black/5 p-1.5">
                                  <img
                                    src={step.screenshotUrl}
                                    alt={`Screenshot for ${step.summary}`}
                                    className="w-full max-h-[340px] object-contain rounded"
                                  />
                                </div>
                              )}

                              {!forceExpandAll && (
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
                                  {step.technical.expectText && (
                                    <div>
                                      <span className="font-semibold text-[var(--text)]">Expected: </span>
                                      {step.technical.expectText}
                                    </div>
                                  )}
                                  <div>
                                    <span className="font-semibold text-[var(--text)]">Outcome: </span>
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
                              )}
                            </li>
                          )
                        })}
                      </ol>

                      {item.internalStepsCount > 0 && !forceExpandAll && (
                        <button
                          type="button"
                          onClick={() =>
                            setShowInternalByItem((p) => ({
                              ...p,
                              [item.id]: !p[item.id],
                            }))
                          }
                          className="text-[11.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] underline cursor-pointer no-print"
                        >
                          {showInternal
                            ? `Hide agent self-corrections (${item.internalStepsCount})`
                            : `Show agent self-corrections (${item.internalStepsCount})`}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          )
        })
      )}
    </div>
  )
}
