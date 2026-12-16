'use client'

// Theme-aware chronological execution activity list with segmented filters and lightbox triggers.
// Main entry point: ActivityTimeline.
import React, { useEffect, useState } from 'react'
import { Camera, ChevronDown, ChevronUp } from 'lucide-react'
import type { HumanizedStep } from '@/lib/reportModel'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

type ActivityFilter = 'all' | 'screenshots' | 'errors'

interface ActivityTimelineProps {
  steps: HumanizedStep[]
  highlightedLogId?: string | null
  onOpenScreenshot?: (logId: string) => void
}

// --- Helpers ---

// Formats step durations in milliseconds to compact monospace strings.
function formatMs(ms: number): string {
  if (!ms || ms <= 0) return '—'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

// Checks whether a step encountered a failure or blocker for the Errors & Blocked filter.
function isErrorOrBlockedStep(step: HumanizedStep): boolean {
  return (
    step.status === 'failed' ||
    step.status === 'blocked' ||
    step.technical.blockedReasons.length > 0 ||
    Boolean(step.technical.errorMessage)
  )
}

// Maps step status to a quiet 6px semantic indicator dot class.
function getStepDotClass(status: string): string {
  if (status === 'passed') return 'bg-emerald-500'
  if (status === 'failed') return 'bg-rose-600 dark:bg-rose-500'
  return 'bg-amber-500'
}

// --- Component ---

// Renders the hairline-divided step activity timeline with real stepLogs detail expansion.
export function ActivityTimeline({
  steps,
  highlightedLogId,
  onOpenScreenshot,
}: ActivityTimelineProps) {
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const [showInternal, setShowInternal] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [inlineShotIds, setInlineShotIds] = useState<Record<string, boolean>>({})

  // When jumping from an Issue card, reveal and scroll to the referenced step automatically
  useEffect(() => {
    if (!highlightedLogId) return
    const targetStep = steps.find((s) => s.logId === highlightedLogId)
    if (targetStep?.internal) setShowInternal(true)
    setFilter('all')
    setExpandedIds((prev) => ({ ...prev, [highlightedLogId]: true }))
    const timer = setTimeout(() => {
      document
        .getElementById(`activity-step-${highlightedLogId}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 60)
    return () => clearTimeout(timer)
  }, [highlightedLogId, steps])

  const internalCount = steps.filter((s) => s.internal).length
  const baseSteps = showInternal ? steps : steps.filter((s) => !s.internal)
  const withScreenshotsCount = baseSteps.filter((s) => Boolean(s.screenshotUrl)).length
  const errorsBlockedCount = baseSteps.filter(isErrorOrBlockedStep).length

  const visibleSteps = baseSteps.filter((step) => {
    if (filter === 'screenshots') return Boolean(step.screenshotUrl)
    if (filter === 'errors') return isErrorOrBlockedStep(step)
    return true
  })

  const filterTabs: Array<{ id: ActivityFilter; label: string; count: number }> = [
    { id: 'all', label: 'All steps', count: baseSteps.length },
    { id: 'screenshots', label: 'With screenshots', count: withScreenshotsCount },
    { id: 'errors', label: 'Errors & Blocked', count: errorsBlockedCount },
  ]

  function toggleRow(logId: string) {
    setExpandedIds((prev) => ({ ...prev, [logId]: !prev[logId] }))
  }

  function handleScreenshotClick(logId: string) {
    if (onOpenScreenshot) {
      onOpenScreenshot(logId)
      return
    }
    setExpandedIds((prev) => ({ ...prev, [logId]: true }))
    setInlineShotIds((prev) => ({ ...prev, [logId]: !prev[logId] }))
  }

  return (
    <div className="space-y-3">
      {/* Top toolbar: segmented filters on left, self-correction toggle on right */}
      <div className="flex flex-wrap items-center justify-between gap-3 no-print">
        <div className="inline-flex flex-wrap items-center bg-[var(--surface-elevated)] border border-[var(--border)] rounded-lg p-0.5">
          {filterTabs.map((tab) => {
            const active = filter === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={cn(
                  'px-2.5 py-1 rounded-md text-[12px] transition-colors cursor-pointer inline-flex items-center gap-1.5',
                  active
                    ? 'bg-[var(--surface)] dark:bg-[#2A2A2A] text-[var(--text)] font-medium shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                )}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                  {tab.count}
                </span>
              </button>
            )
          })}
        </div>

        {internalCount > 0 && (
          <button
            type="button"
            onClick={() => setShowInternal((prev) => !prev)}
            className="text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
          >
            {showInternal
              ? `Hide self-corrections (${internalCount})`
              : `Show self-corrections (${internalCount})`}
          </button>
        )}
      </div>

      {visibleSteps.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] py-10 text-center text-[13px] text-[var(--text-muted)]">
          {baseSteps.length === 0
            ? 'No actions recorded for this run yet.'
            : 'No steps match the selected filter.'}
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 overflow-hidden">
          {visibleSteps.map((step) => {
            const isOpen = Boolean(expandedIds[step.logId])
            const isHighlighted = highlightedLogId === step.logId
            const hasScreenshot = Boolean(step.screenshotUrl)
            const stepNumLabel =
              step.stepNumber !== null ? String(step.stepNumber).padStart(2, '0') : '··'
            const displayUrl = step.technical.postUrl || step.technical.preUrl
            const showRawAction =
              Boolean(step.technical.rawAction) &&
              step.technical.rawAction.trim() !== step.summary.trim()

            return (
              <div
                key={step.logId}
                id={`activity-step-${step.logId}`}
                className={cn(
                  'transition-colors',
                  isHighlighted && 'bg-[var(--primary-tint)]/35'
                )}
              >
                <div className="px-5 py-3 flex items-center justify-between gap-3 hover:bg-[var(--hover-row)] transition-colors">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleRow(step.logId)}
                    className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <span className="font-mono text-[12px] tabular-nums text-[var(--text-muted)] w-6 shrink-0">
                      {stepNumLabel}
                    </span>
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full shrink-0',
                        getStepDotClass(step.status)
                      )}
                    />
                    <span className="text-[13.5px] font-medium text-[var(--text)] leading-snug break-words min-w-0">
                      {step.summary}
                      {step.internal && (
                        <span className="ml-1.5 font-normal text-[12px] text-[var(--text-muted)]">
                          · Self-correction
                        </span>
                      )}
                    </span>
                  </button>

                  <div className="flex items-center gap-3 shrink-0">
                    {hasScreenshot && (
                      <button
                        type="button"
                        onClick={() => handleScreenshotClick(step.logId)}
                        className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors cursor-pointer no-print"
                      >
                        <Camera className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span className="hidden sm:inline">Screenshot</span>
                      </button>
                    )}

                    <span className="font-mono text-[12px] tabular-nums text-[var(--text-muted)] w-12 text-right">
                      {formatMs(step.durationMs)}
                    </span>

                    <button
                      type="button"
                      aria-label={isOpen ? 'Collapse step details' : 'Expand step details'}
                      aria-expanded={isOpen}
                      onClick={() => toggleRow(step.logId)}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--text)] transition-colors cursor-pointer"
                    >
                      {isOpen ? (
                        <ChevronUp className="h-4 w-4" />
                      ) : (
                        <ChevronDown className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/40 px-5 py-4 sm:pl-14 space-y-3">
                    <dl className="rounded-lg border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 text-[12.5px]">
                      {step.technical.thought && (
                        <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                          <dt className="sm:col-span-2 text-[var(--text-muted)] font-medium">
                            Thought
                          </dt>
                          <dd className="sm:col-span-10 text-[var(--text)] leading-relaxed break-words">
                            {step.technical.thought}
                          </dd>
                        </div>
                      )}

                      {step.technical.resultDetail && (
                        <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                          <dt className="sm:col-span-2 text-[var(--text-muted)] font-medium">
                            Detail
                          </dt>
                          <dd className="sm:col-span-10 text-[var(--text)] leading-relaxed break-words">
                            {step.technical.resultDetail}
                          </dd>
                        </div>
                      )}

                      {step.technical.errorMessage && (
                        <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                          <dt className="sm:col-span-2 text-rose-700 dark:text-rose-400 font-medium">
                            Error
                          </dt>
                          <dd className="sm:col-span-10 font-mono text-[11.5px] leading-relaxed text-rose-700 dark:text-rose-400 whitespace-pre-wrap break-words">
                            {step.technical.errorMessage}
                          </dd>
                        </div>
                      )}

                      {showRawAction && (
                        <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                          <dt className="sm:col-span-2 text-[var(--text-muted)] font-medium">
                            Action
                          </dt>
                          <dd className="sm:col-span-10 font-mono text-[11.5px] text-[var(--text-muted)] break-words">
                            {step.technical.rawAction}
                          </dd>
                        </div>
                      )}

                      {step.technical.nonSensitiveValue && (
                        <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                          <dt className="sm:col-span-2 text-[var(--text-muted)] font-medium">
                            Value
                          </dt>
                          <dd className="sm:col-span-10 font-mono text-[11.5px] text-[var(--text)] break-words">
                            {step.technical.nonSensitiveValue}
                          </dd>
                        </div>
                      )}

                      {displayUrl && (
                        <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                          <dt className="sm:col-span-2 text-[var(--text-muted)] font-medium">
                            URL
                          </dt>
                          <dd className="sm:col-span-10 font-mono text-[11.5px] text-[var(--text-muted)] break-all">
                            {displayUrl}
                          </dd>
                        </div>
                      )}

                      {step.technical.verdict && (
                        <div className="px-3.5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-3">
                          <dt className="sm:col-span-2 text-[var(--text-muted)] font-medium">
                            Verdict
                          </dt>
                          <dd className="sm:col-span-10 font-mono text-[11.5px] text-[var(--text)] capitalize">
                            {step.technical.verdict}
                          </dd>
                        </div>
                      )}
                    </dl>

                    {hasScreenshot && (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 no-print">
                        <button
                          type="button"
                          onClick={() => handleScreenshotClick(step.logId)}
                          className="flex items-center gap-3 min-w-0 text-left group cursor-pointer"
                        >
                          <div className="h-12 w-20 rounded border border-[var(--border)] bg-[var(--surface-elevated)] overflow-hidden shrink-0">
                            <img
                              src={step.screenshotUrl!}
                              alt={`Step ${stepNumLabel} capture preview`}
                              className="h-full w-full object-cover object-top group-hover:scale-[1.03] transition-transform"
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="text-[12.5px] font-medium text-[var(--text)]">
                              Step capture
                            </div>
                            <div className="font-mono text-[11.5px] text-[var(--text-muted)] truncate">
                              {step.pagePath}
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleScreenshotClick(step.logId)}
                          className="text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] shrink-0 cursor-pointer"
                        >
                          Open capture →
                        </button>
                      </div>
                    )}

                    {hasScreenshot && !onOpenScreenshot && inlineShotIds[step.logId] && (
                      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2">
                        <img
                          src={step.screenshotUrl!}
                          alt={`Step ${stepNumLabel} screenshot`}
                          className="w-full max-h-[360px] object-contain rounded"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
