'use client'

// Theme-aware filterable checklist of tested scenarios with hairline rows, issue links, and lightbox triggers.
// Main entry point: TestedList.
import React, { useState } from 'react'
import { Camera, ChevronDown, ChevronUp } from 'lucide-react'
import type { TestedItemView } from '@/lib/reportModel'
import { TechnicalDetails } from '@/components/domain/report/TechnicalDetails'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

type TestedFilter = 'all' | 'passed' | 'blocked' | 'failed'

interface TestedListProps {
  items: TestedItemView[]
  expandedItemId?: string | null
  onToggleItem?: (id: string | null) => void
  onViewIssues?: () => void
  onOpenScreenshot?: (logId: string) => void
  forceExpandAll?: boolean
}

const STATUS_META: Record<
  TestedItemView['status'],
  { label: string; dotCls: string; textCls: string }
> = {
  passed: {
    label: 'Passed',
    dotCls: 'bg-emerald-500',
    textCls: 'text-[var(--text)]',
  },
  failed: {
    label: 'Failed',
    dotCls: 'bg-rose-600 dark:bg-rose-500',
    textCls: 'text-rose-700 dark:text-rose-400',
  },
  blocked: {
    label: 'Blocked',
    dotCls: 'bg-amber-500',
    textCls: 'text-amber-700 dark:text-amber-400',
  },
  skipped: {
    label: 'Skipped',
    dotCls: 'bg-[var(--text-muted)]',
    textCls: 'text-[var(--text-muted)]',
  },
  pending: {
    label: 'Pending',
    dotCls: 'bg-[var(--text-muted)]',
    textCls: 'text-[var(--text-muted)]',
  },
  in_progress: {
    label: 'Testing',
    dotCls: 'bg-sky-500 animate-pulse',
    textCls: 'text-[var(--text)]',
  },
}

// --- Helpers ---

// Formats step or item durations in milliseconds to compact monospace text.
function formatMs(ms: number): string {
  if (!ms || ms <= 0) return '—'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

// Identifies blocked, skipped, or pending checks grouped under the Blocked filter.
function isBlockedOrUntested(status: TestedItemView['status']): boolean {
  return status === 'blocked' || status === 'skipped' || status === 'pending'
}

// --- Component ---

// Renders the What Was Tested tab list with segmented filtering and expandable linked steps.
export function TestedList({
  items,
  expandedItemId,
  onToggleItem,
  onViewIssues,
  onOpenScreenshot,
  forceExpandAll = false,
}: TestedListProps) {
  const [filter, setFilter] = useState<TestedFilter>('all')
  const [localExpandedId, setLocalExpandedId] = useState<string | null>(null)
  const [openInlineShots, setOpenInlineShots] = useState<Record<string, boolean>>({})
  const [showInternalByItem, setShowInternalByItem] = useState<Record<string, boolean>>({})

  const activeExpanded = expandedItemId !== undefined ? expandedItemId : localExpandedId

  const passedCount = items.filter((item) => item.status === 'passed').length
  const blockedCount = items.filter((item) => isBlockedOrUntested(item.status)).length
  const failedCount = items.filter((item) => item.status === 'failed').length

  const filterOptions: Array<{ id: TestedFilter; label: string; count: number }> = [
    { id: 'all', label: 'All', count: items.length },
    { id: 'passed', label: 'Passed', count: passedCount },
    ...(blockedCount > 0 ? [{ id: 'blocked' as const, label: 'Blocked', count: blockedCount }] : []),
    ...(failedCount > 0 ? [{ id: 'failed' as const, label: 'Failed', count: failedCount }] : []),
  ]

  const effectiveFilter = filterOptions.some((opt) => opt.id === filter) ? filter : 'all'

  const filtered = forceExpandAll
    ? items
    : items.filter((item) => {
        if (effectiveFilter === 'all') return true
        if (effectiveFilter === 'passed') return item.status === 'passed'
        if (effectiveFilter === 'failed') return item.status === 'failed'
        return isBlockedOrUntested(item.status)
      })

  function handleToggle(id: string, currentlyOpen: boolean) {
    const next = currentlyOpen ? null : id
    if (onToggleItem) onToggleItem(next)
    else setLocalExpandedId(next)
  }

  return (
    <div className="space-y-3">
      {!forceExpandAll && items.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 no-print">
          <div className="inline-flex flex-wrap items-center bg-[var(--surface-elevated)] border border-[var(--border)] rounded-lg p-0.5">
            {filterOptions.map((opt) => {
              const active = effectiveFilter === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFilter(opt.id)}
                  className={cn(
                    'px-2.5 py-1 rounded-md text-[12px] transition-colors cursor-pointer inline-flex items-center gap-1.5',
                    active
                      ? 'bg-[var(--surface)] dark:bg-[#2A2A2A] text-[var(--text)] font-medium shadow-sm'
                      : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                  )}
                >
                  <span>{opt.label}</span>
                  <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                    {opt.count}
                  </span>
                </button>
              )
            })}
          </div>

          <span className="font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
            {filtered.length} {filtered.length === 1 ? 'check' : 'checks'}
          </span>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] py-10 text-center text-[13px] text-[var(--text-muted)]">
          No checks match this filter.
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 overflow-hidden">
          {filtered.map((item) => {
            const isOpen = forceExpandAll ? true : activeExpanded === item.id
            const meta = STATUS_META[item.status] || STATUS_META.pending
            const showInternal = Boolean(showInternalByItem[item.id])
            const visibleSteps = showInternal
              ? item.steps
              : item.steps.filter((s) => !s.internal)

            return (
              <section key={item.id} className="print-avoid-break">
                <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3 hover:bg-[var(--hover-row)] transition-colors">
                  <div className="min-w-0 flex-1 space-y-1">
                    {forceExpandAll ? (
                      <h3 className="text-[13.5px] font-semibold text-[var(--text)] leading-snug">
                        {item.title}
                      </h3>
                    ) : (
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => handleToggle(item.id, isOpen)}
                        className="w-full text-left cursor-pointer"
                      >
                        <h3 className="text-[13.5px] font-semibold text-[var(--text)] leading-snug">
                          {item.title}
                        </h3>
                        <p className="mt-0.5 text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                          {item.plainResult}
                        </p>
                      </button>
                    )}

                    {forceExpandAll && (
                      <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                        {item.plainResult}
                      </p>
                    )}

                    {/* Keep related issue jump link outside the title button to avoid nested buttons */}
                    <div className="pt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11.5px] tabular-nums text-[var(--text-muted)]">
                      <span>{item.code}</span>
                      {item.visibleStepsCount > 0 && (
                        <>
                          <span className="text-[var(--text-muted)]/60">·</span>
                          <span>
                            {item.visibleStepsCount}{' '}
                            {item.visibleStepsCount === 1 ? 'step' : 'steps'}
                          </span>
                        </>
                      )}
                      {item.durationMs > 0 && (
                        <>
                          <span className="text-[var(--text-muted)]/60">·</span>
                          <span>{formatMs(item.durationMs)}</span>
                        </>
                      )}
                      {item.issueCount > 0 && (
                        <>
                          <span className="text-[var(--text-muted)]/60">·</span>
                          {onViewIssues && !forceExpandAll ? (
                            <button
                              type="button"
                              onClick={onViewIssues}
                              className="font-sans text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] underline decoration-[var(--border-hover)] underline-offset-2 cursor-pointer no-print"
                            >
                              {item.issueCount} related{' '}
                              {item.issueCount === 1 ? 'issue' : 'issues'}
                            </button>
                          ) : (
                            <span className="font-sans text-[12px] font-medium text-[var(--text)]">
                              {item.issueCount} related{' '}
                              {item.issueCount === 1 ? 'issue' : 'issues'}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-3 shrink-0 pt-0.5">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1.5 text-[12px] font-medium',
                        meta.textCls
                      )}
                    >
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', meta.dotCls)} />
                      <span>{meta.label}</span>
                    </span>

                    {!forceExpandAll && (
                      <button
                        type="button"
                        aria-label={isOpen ? 'Collapse check steps' : 'Expand check steps'}
                        aria-expanded={isOpen}
                        onClick={() => handleToggle(item.id, isOpen)}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--text)] transition-colors cursor-pointer"
                      >
                        {isOpen ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </button>
                    )}
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/40 px-5 py-4 space-y-3">
                    {visibleSteps.length === 0 && item.internalStepsCount === 0 ? (
                      <p className="text-[12.5px] text-[var(--text-muted)]">
                        {item.note || 'No browser actions were executed for this check.'}
                      </p>
                    ) : (
                      <>
                        <ol className="rounded-lg border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 overflow-hidden">
                          {visibleSteps.map((step, idx) => {
                            const shotInlineOpen =
                              forceExpandAll || Boolean(openInlineShots[step.logId])
                            const stepDot =
                              step.status === 'passed'
                                ? 'bg-emerald-500'
                                : step.status === 'failed'
                                  ? 'bg-rose-600 dark:bg-rose-500'
                                  : 'bg-amber-500'
                            const stepNum = step.stepNumber ?? idx + 1

                            return (
                              <li key={step.logId} className="px-4 py-3 space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                    <span className="font-mono text-[11.5px] tabular-nums text-[var(--text-muted)] w-5 shrink-0">
                                      {String(stepNum).padStart(2, '0')}
                                    </span>
                                    <span
                                      className={cn(
                                        'h-1.5 w-1.5 rounded-full shrink-0',
                                        stepDot
                                      )}
                                    />
                                    <span className="text-[13px] font-medium text-[var(--text)] break-words">
                                      {step.summary}
                                    </span>
                                    {step.internal && (
                                      <span className="text-[11.5px] text-[var(--text-muted)] shrink-0">
                                        · Self-correction
                                      </span>
                                    )}
                                  </div>

                                  <div className="flex items-center gap-3 shrink-0 text-[11.5px] text-[var(--text-muted)]">
                                    <span className="font-mono truncate max-w-[160px]">
                                      {step.pagePath}
                                    </span>
                                    {step.screenshotUrl && !forceExpandAll && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (onOpenScreenshot) {
                                            onOpenScreenshot(step.logId)
                                            return
                                          }
                                          setOpenInlineShots((prev) => ({
                                            ...prev,
                                            [step.logId]: !prev[step.logId],
                                          }))
                                        }}
                                        className="inline-flex items-center gap-1 h-6 px-2 rounded border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[11.5px] font-medium text-[var(--text)] transition-colors cursor-pointer no-print"
                                      >
                                        <Camera className="h-3 w-3 text-[var(--text-muted)]" />
                                        <span>Screenshot</span>
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {step.screenshotUrl &&
                                  (forceExpandAll || (!onOpenScreenshot && shotInlineOpen)) && (
                                    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/40 p-1.5">
                                      <img
                                        src={step.screenshotUrl}
                                        alt={`Screenshot for ${step.summary}`}
                                        className="w-full max-h-[340px] object-contain rounded"
                                      />
                                    </div>
                                  )}

                                {!forceExpandAll && (
                                  <div className="pl-7">
                                    <TechnicalDetails>
                                      <div>
                                        <span className="font-medium text-[var(--text)]">
                                          Action:{' '}
                                        </span>
                                        <span className="font-mono">{step.technical.rawAction}</span>
                                      </div>
                                      {step.technical.nonSensitiveValue && (
                                        <div>
                                          <span className="font-medium text-[var(--text)]">
                                            Entered value:{' '}
                                          </span>
                                          <span className="font-mono">
                                            {step.technical.nonSensitiveValue}
                                          </span>
                                        </div>
                                      )}
                                      {step.technical.expectText && (
                                        <div>
                                          <span className="font-medium text-[var(--text)]">
                                            Expected:{' '}
                                          </span>
                                          {step.technical.expectText}
                                        </div>
                                      )}
                                      <div>
                                        <span className="font-medium text-[var(--text)]">
                                          Outcome:{' '}
                                        </span>
                                        {step.technical.resultDetail}
                                      </div>
                                      {(step.technical.postUrl || step.technical.preUrl) && (
                                        <div>
                                          <span className="font-medium text-[var(--text)]">
                                            URL:{' '}
                                          </span>
                                          <span className="font-mono break-all">
                                            {step.technical.postUrl || step.technical.preUrl}
                                          </span>
                                        </div>
                                      )}
                                    </TechnicalDetails>
                                  </div>
                                )}
                              </li>
                            )
                          })}
                        </ol>

                        {item.internalStepsCount > 0 && !forceExpandAll && (
                          <button
                            type="button"
                            onClick={() =>
                              setShowInternalByItem((prev) => ({
                                ...prev,
                                [item.id]: !prev[item.id],
                              }))
                            }
                            className="text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer no-print"
                          >
                            {showInternal
                              ? `Hide self-corrections (${item.internalStepsCount})`
                              : `Show self-corrections (${item.internalStepsCount})`}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
