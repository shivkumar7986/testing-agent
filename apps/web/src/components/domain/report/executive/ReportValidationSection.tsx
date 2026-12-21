'use client'

// Section 3 (Form Validation Coverage): conditional 3-column validation table with 3px proportional progress bar.
// Main entry point: ReportValidationSection.
import React from 'react'
import type { ValidationCoverageSummary } from '@/components/domain/ValidationCoverageCard'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

interface ReportValidationSectionProps {
  summary: ValidationCoverageSummary
}

// --- Helpers ---

// Formats accessibility inventory strings into plain human-readable copy.
function formatFieldsTested(rawRuleName: string, fields: string[], status: 'passed' | 'failed'): string {
  if (rawRuleName !== 'Semantic form controls & accessibility') {
    return fields.join(', ') || 'Form fields'
  }

  const raw = fields.join(', ').trim()
  const parts: string[] = []
  const tokenRe = /(Inputs|Dropdowns|Checkboxes|Radios|Textareas|Controls)\s*\((\d+)\)/gi
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(raw)) !== null) {
    const kind = match[1].toLowerCase()
    const count = Number(match[2])
    const nouns: Record<string, [string, string]> = {
      inputs: ['form input', 'form inputs'],
      dropdowns: ['dropdown', 'dropdowns'],
      checkboxes: ['checkbox', 'checkboxes'],
      radios: ['radio option', 'radio options'],
      textareas: ['text area', 'text areas'],
      controls: ['control', 'controls'],
    }
    const [singular, plural] = nouns[kind] || ['control', 'controls']
    parts.push(`${count} ${count === 1 ? singular : plural}`)
  }
  const base = parts.length > 0 ? parts.join(', ') : raw || 'Form inputs'
  return status === 'passed' ? `${base} — all properly labeled` : base
}

// --- Component ---

// Renders Section 3 conditionally when form standard validation checks exist for the run.
export function ReportValidationSection({ summary }: ReportValidationSectionProps) {
  if (summary.totalChecks === 0 || summary.groups.length === 0) return null

  return (
    <section
      aria-labelledby="exec-section-validation"
      className="space-y-2.5 print-avoid-break print:break-inside-avoid"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="exec-section-validation"
          className="text-[15px] font-semibold tracking-tight text-[var(--text)]"
        >
          Form Validation Coverage
        </h2>

        <div className="flex items-center gap-1.5 font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
          <span className="text-[var(--text)]">{summary.totalPassed} passed</span>
          <span className="text-[var(--text-muted)]/60">·</span>
          <span
            className={cn(
              summary.totalFailed > 0
                ? 'text-rose-700 dark:text-rose-400 print:text-rose-700 font-medium'
                : 'text-[var(--text-muted)]'
            )}
          >
            {summary.totalFailed} failed
          </span>
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)] overflow-hidden">
        {summary.groups.map((group) => {
          const total = group.rows.length || 1
          const passPct = Math.round((group.passedCount / total) * 100)
          const failPct = 100 - passPct

          return (
            <div key={group.key}>
              <div className="px-5 py-4 space-y-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <h3 className="text-[13.5px] font-semibold text-[var(--text)]">
                      {group.formName}
                    </h3>
                    {group.pageName && (
                      <>
                        <span className="text-[var(--text-muted)]/60">·</span>
                        <span className="text-[12px] text-[var(--text-muted)]">
                          {group.pageName}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 font-mono text-[12px] tabular-nums">
                    <span className="text-[var(--text)] font-medium">
                      {group.passedCount} passed
                    </span>
                    <span className="text-[var(--text-muted)]/60">·</span>
                    <span
                      className={cn(
                        group.failedCount > 0
                          ? 'text-rose-700 dark:text-rose-400 print:text-rose-700 font-medium'
                          : 'text-[var(--text-muted)]'
                      )}
                    >
                      {group.failedCount} failed
                    </span>
                  </div>
                </div>

                {/* Thin 3px emerald/rose proportional pass bar */}
                <div className="h-[3px] w-full rounded-full overflow-hidden bg-[var(--track-bg)] flex">
                  {group.passedCount > 0 && (
                    <div className="h-full bg-emerald-500" style={{ width: `${passPct}%` }} />
                  )}
                  {group.failedCount > 0 && (
                    <div className="h-full bg-rose-500" style={{ width: `${failPct}%` }} />
                  )}
                </div>

                {group.requiredFields.length > 0 && (
                  <p className="text-[12px] text-[var(--text-muted)] leading-relaxed">
                    <span className="font-medium text-[var(--text)]">Required fields: </span>
                    {group.requiredFields.join(', ')}
                  </p>
                )}
              </div>

              <div className="overflow-x-auto border-t border-[var(--border)]">
                <table className="w-full min-w-[600px] text-left border-collapse">
                  <thead>
                    {/* Override global 57px thead height from globals.css for crisp compact density */}
                    <tr className="!h-auto !bg-[var(--surface-elevated)]/65 border-b border-[var(--border)] text-[11px] uppercase tracking-wider">
                      <th className="!h-auto !py-2.5 px-5 w-[28%] !font-medium !text-[var(--text-muted)]">
                        Validation Check
                      </th>
                      <th className="!h-auto !py-2.5 px-4 w-[32%] !font-medium !text-[var(--text-muted)]">
                        Fields Tested
                      </th>
                      <th className="!h-auto !py-2.5 px-5 w-[40%] !font-medium !text-[var(--text-muted)]">
                        Result
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]/70 text-[12.5px]">
                    {group.rows.map((row) => {
                      const isSemantic =
                        row.rawRuleName === 'Semantic form controls & accessibility'
                      const fieldsText = formatFieldsTested(
                        row.rawRuleName,
                        row.fields,
                        row.status
                      )
                      const resultDetail =
                        row.status === 'failed'
                          ? row.errors.join(' · ') || 'Validation did not block invalid input'
                          : isSemantic
                            ? 'All controls properly labeled'
                            : row.summaries[0] || 'Blocked invalid input cleanly'

                      return (
                        <tr
                          key={row.key}
                          className="align-top hover:bg-[var(--hover-row)] transition-colors"
                        >
                          <td className="py-3 px-5 font-medium text-[var(--text)] leading-snug">
                            {row.ruleName}
                          </td>
                          <td className="py-3 px-4 text-[var(--text-muted)] leading-relaxed break-words">
                            {fieldsText}
                          </td>
                          <td className="py-3 px-5 space-y-0.5">
                            <div className="inline-flex items-center gap-1.5 text-[12px] font-medium">
                              <span
                                className={cn(
                                  'h-1.5 w-1.5 rounded-full shrink-0',
                                  row.status === 'failed'
                                    ? 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'
                                    : 'bg-emerald-500'
                                )}
                              />
                              <span
                                className={
                                  row.status === 'failed'
                                    ? 'text-rose-700 dark:text-rose-400 print:text-rose-700'
                                    : 'text-[var(--text)]'
                                }
                              >
                                {row.status === 'failed' ? 'Failed' : 'Passed'}
                              </span>
                            </div>
                            <p
                              className={cn(
                                'text-[12px] leading-relaxed break-words',
                                row.status === 'failed'
                                  ? 'text-rose-700 dark:text-rose-400 print:text-rose-700'
                                  : 'text-[var(--text-muted)]'
                              )}
                            >
                              {resultDetail}
                            </p>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
