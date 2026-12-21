'use client'

// Theme-aware form-validation summarizer and 4-column validation audit table.
// Main entry points: ValidationCoverageCard, summarizeValidationCoverage, isValidationCheckLog.
import React, { useState } from 'react'
import { Camera, ChevronDown, ChevronRight } from 'lucide-react'
import { getApiBaseUrl } from '@/lib/apiBase'
import type { StepLog } from '@/mocks/data/runs.mock'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

export interface ValidationRuleRow {
  key: string
  rawRuleName: string
  ruleName: string
  status: 'passed' | 'failed'
  fields: string[]
  errors: string[]
  summaries: string[]
  screenshotUrl: string | null
  screenshotLogId: string | null
}

export interface ValidationFormGroup {
  key: string
  formName: string
  pageName: string
  requiredFields: string[]
  rows: ValidationRuleRow[]
  passedCount: number
  failedCount: number
}

export interface ValidationCoverageSummary {
  totalChecks: number
  totalPassed: number
  totalFailed: number
  groups: ValidationFormGroup[]
}

interface ValidationCoverageCardProps {
  logs: StepLog[]
  fallbackPath?: string
  websiteName?: string
  defaultOpen?: boolean
  standalone?: boolean
  onOpenScreenshot?: (logId: string) => void
}

const FRIENDLY_RULE_TITLES: Record<string, string> = {
  'Empty / Required field validation': 'Required fields (empty submit)',
  'Lowercase & uppercase input validation': 'Case handling (upper & lowercase)',
  'Min & max length validation': 'Character length limits',
  'Email, contact & URL format validation': 'Email, phone & URL format',
  'Number & date boundary validation': 'Number & date limits',
  'Whitespace-only input rejected': 'Spaces-only input rejected',
  'Semantic form controls & accessibility': 'Field labels & accessibility',
  'Password input masking': 'Password masking',
  'File upload type restriction check': 'File type restrictions',
  'Invalid credentials rejected': 'Invalid credentials blocked',
}

// --- Helpers ---

// Identifies form-validation suite step logs so they stay separated from autonomous actions.
export function isValidationCheckLog(log: StepLog): boolean {
  const resp = (log as any)?.responseSummary
  if ((log as any)?.requestSummary) return false
  const actionStr = log.action || (log as any)?.checkPerformed || ''
  if (/^(step_\d+):/i.test(actionStr)) return false
  return Boolean(
    resp?.inputName ||
      resp?.testedFields ||
      resp?.verifiedSummary ||
      log.caseId === '00000000-0000-4000-8000-000000000002'
  )
}

// Resolves a validation step screenshot path using the shared API base URL (avoids circular imports).
function resolveValidationScreenshotUrl(log: StepLog): string | null {
  const rawShot = (log as any)?.responseSummary?.screenshot
  if (typeof rawShot !== 'string' || !rawShot) return null
  if (
    rawShot.startsWith('http://') ||
    rawShot.startsWith('https://') ||
    rawShot.startsWith('data:')
  ) {
    return rawShot
  }
  const apiBase = getApiBaseUrl().replace(/\/+$/, '')
  if (rawShot.startsWith('/api/v1/screenshots/')) {
    return `${apiBase}${rawShot.replace(/^\/api\/v1/, '')}`
  }
  const parts = rawShot.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0) return null
  const shotRel = parts.length >= 2 ? parts.slice(-2).join('/') : parts[0]
  return `${apiBase}/screenshots/${shotRel.split('/').map(encodeURIComponent).join('/')}`
}

function toFriendlyRuleTitle(rawRuleName: string): string {
  return FRIENDLY_RULE_TITLES[rawRuleName] || rawRuleName
}

function humanizeToken(raw: string): string {
  const cleaned = raw
    .replace(/^#/, '')
    .replace(/^input\[name=["']?([^"'\]]+)["']?\]$/i, '$1')
    .trim()
  if (/^c?confirm[_-]?pass(word)?$|^cpassword$/i.test(cleaned)) return 'Confirm Password'
  if (/^first[_-]?pass(word)?$|^pass(word)?$/i.test(cleaned)) return 'Password'
  return cleaned
    .replace(/^first_/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim()
}

function cleanRuleTitle(raw?: string): string {
  return (raw || '')
    .replace(/^step_\d+:\s*/i, '')
    .replace(/\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i, '')
}

function extractLegacyInputNames(log: StepLog): string[] {
  const resp = (log as any)?.responseSummary || {}
  if (Array.isArray(resp.testedFields) && resp.testedFields.length > 0) {
    return resp.testedFields.map((x: unknown) => String(x)).filter(Boolean)
  }
  if (typeof resp.inputName === 'string' && resp.inputName.trim()) {
    return resp.inputName
      .split(/\s*[|,]\s*/)
      .map((s: string) => s.trim())
      .filter(Boolean)
  }
  const rule = cleanRuleTitle(log.action || (log as any)?.checkPerformed)
  const raw = String(resp.verifiedSummary || log.errorMessage || '')
  if (/empty form/i.test(rule)) return ['All Required Fields']
  const selMatch = raw.match(/(?:#[a-z0-9_-]+|input\[name=[^\]]+\])/i)
  if (selMatch) return [humanizeToken(selMatch[0])]
  const hintMatch = raw.match(/\(([^)]+)\)/)
  if (hintMatch && /^(enter|type|select|please enter)\b/i.test(hintMatch[1])) {
    return [hintMatch[1].replace(/^(please\s+)?(enter|type|select)\s+(your\s+)?/i, '').trim()]
  }
  if (/email/i.test(rule)) return ['Email']
  if (/password/i.test(rule)) return ['Password']
  if (/max length/i.test(rule)) return ['Text Input']
  return ['Form Field']
}

function formatAccessibilityInventory(fields: string[], status: 'passed' | 'failed'): string {
  const raw = fields.join(', ').trim()
  const parts: string[] = []
  const tokenRe = /(Inputs|Dropdowns|Checkboxes|Radios|Textareas|Controls)\s*\((\d+)\)/gi
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(raw)) !== null) {
    const kindRaw = match[1].toLowerCase()
    const count = Number(match[2])
    const nounMap: Record<string, [string, string]> = {
      inputs: ['form input', 'form inputs'],
      dropdowns: ['dropdown', 'dropdowns'],
      checkboxes: ['checkbox', 'checkboxes'],
      radios: ['radio option', 'radio options'],
      textareas: ['text area', 'text areas'],
      controls: ['control', 'controls'],
    }
    const [singular, plural] = nounMap[kindRaw] || ['control', 'controls']
    parts.push(`${count} ${count === 1 ? singular : plural}`)
  }
  const summaryText = parts.length > 0 ? parts.join(', ') : raw || 'Form inputs'
  return status === 'passed' ? `${summaryText} — all properly labeled` : summaryText
}

function resolvePageAndForm(
  log: StepLog,
  allLogs: StepLog[],
  fallbackPath: string,
  websiteName?: string
): { pageName: string; formName: string } {
  const resp = (log as any)?.responseSummary || {}
  let pagePath = fallbackPath || '/'
  const idx = allLogs.findIndex((l) => l.id === log.id)
  for (let i = idx >= 0 ? idx - 1 : allLogs.length - 1; i >= 0; i--) {
    const req = (allLogs[i] as any)?.requestSummary
    const rawUrl = req?.postUrl || req?.preUrl
    if (typeof rawUrl === 'string' && rawUrl) {
      try {
        pagePath = rawUrl.startsWith('http') ? new URL(rawUrl).pathname : rawUrl
      } catch {
        pagePath = rawUrl
      }
      break
    }
  }
  const seg = pagePath.replace(/\/+$/, '').split('/').filter(Boolean).pop() || ''
  const derivedPage = seg ? humanizeToken(seg) : websiteName || 'Home'
  const pageName = resp.pageName || derivedPage
  const formName = resp.formName || (/form$/i.test(pageName) ? pageName : `${pageName} Form`)
  return { pageName, formName }
}

// Aggregates raw form-validation step logs into per-form coverage groups with optional screenshots.
export function summarizeValidationCoverage(
  logs: StepLog[],
  fallbackPath = '/',
  websiteName?: string
): ValidationCoverageSummary {
  const valLogs = logs.filter(isValidationCheckLog)
  if (valLogs.length === 0) {
    return { totalChecks: 0, totalPassed: 0, totalFailed: 0, groups: [] }
  }

  const groupsMap = new Map<string, ValidationFormGroup>()

  for (const v of valLogs) {
    const resp = (v as any)?.responseSummary || {}
    const { pageName, formName } = resolvePageAndForm(v, logs, fallbackPath, websiteName)
    const gKey = `${pageName}::${formName}`
    let group = groupsMap.get(gKey)
    if (!group) {
      group = {
        key: gKey,
        formName,
        pageName,
        requiredFields: [],
        rows: [],
        passedCount: 0,
        failedCount: 0,
      }
      groupsMap.set(gKey, group)
    }

    if (Array.isArray(resp.requiredFields)) {
      for (const rf of resp.requiredFields) {
        const name = String(rf).trim()
        if (name && !group.requiredFields.includes(name)) group.requiredFields.push(name)
      }
    }

    const rawRuleName = cleanRuleTitle(v.action || (v as any)?.checkPerformed) || 'Validation check'
    const ruleName = toFriendlyRuleTitle(rawRuleName)
    const inputs = extractLegacyInputNames(v)
    const status: 'passed' | 'failed' = v.status === 'failed' ? 'failed' : 'passed'
    const shotUrl = resolveValidationScreenshotUrl(v)

    let row = group.rows.find((r) => r.rawRuleName === rawRuleName)
    if (!row) {
      row = {
        key: `${gKey}::${rawRuleName}`,
        rawRuleName,
        ruleName,
        status,
        fields: [],
        errors: [],
        summaries: [],
        screenshotUrl: shotUrl,
        screenshotLogId: shotUrl ? v.id : null,
      }
      group.rows.push(row)
    } else {
      if (status === 'failed') row.status = 'failed'
      if (!row.screenshotUrl && shotUrl) {
        row.screenshotUrl = shotUrl
        row.screenshotLogId = v.id
      }
    }

    for (const inp of inputs) {
      if (inp && !row.fields.includes(inp)) row.fields.push(inp)
    }
    if (status === 'failed' && v.errorMessage && !row.errors.includes(v.errorMessage)) {
      row.errors.push(v.errorMessage)
    }
    if (
      status === 'passed' &&
      typeof resp.verifiedSummary === 'string' &&
      resp.verifiedSummary.trim()
    ) {
      const s = resp.verifiedSummary.trim()
      if (!row.summaries.includes(s)) row.summaries.push(s)
    }
  }

  const groups = Array.from(groupsMap.values()).map((g) => {
    const sortedRows = [...g.rows].sort((a, b) => {
      if (a.status === b.status) return 0
      return a.status === 'failed' ? -1 : 1
    })
    return {
      ...g,
      rows: sortedRows,
      passedCount: sortedRows.filter((r) => r.status === 'passed').length,
      failedCount: sortedRows.filter((r) => r.status === 'failed').length,
    }
  })

  const totalChecks = groups.reduce((acc, g) => acc + g.rows.length, 0)
  const totalPassed = groups.reduce((acc, g) => acc + g.passedCount, 0)
  const totalFailed = groups.reduce((acc, g) => acc + g.failedCount, 0)

  return { totalChecks, totalPassed, totalFailed, groups }
}

// --- Component ---

// Renders the minimalist theme-aware 4-column form validation table inside a single surface card.
export function ValidationCoverageCard({
  logs,
  fallbackPath = '/',
  websiteName,
  defaultOpen = false,
  standalone = false,
  onOpenScreenshot,
}: ValidationCoverageCardProps) {
  const [open, setOpen] = useState(defaultOpen || standalone)
  const { totalChecks, totalPassed, totalFailed, groups } = summarizeValidationCoverage(
    logs,
    fallbackPath,
    websiteName
  )

  if (totalChecks === 0) return null

  const headlineContext =
    groups.length === 1
      ? `${groups[0].formName} · ${groups[0].pageName}`
      : `${groups.length} forms audited`
  const isExpanded = standalone || open

  const groupsBody = (
    <div
      className={cn(
        'divide-y divide-[var(--border)]',
        !standalone && 'border-t border-[var(--border)]'
      )}
    >
      {groups.map((g) => {
        const groupTotal = g.rows.length || 1
        const passPct = Math.round((g.passedCount / groupTotal) * 100)
        const failPct = 100 - passPct

        return (
          <div key={g.key}>
            {/* Form header + 3px progress bar + quiet required fields line */}
            <div className="px-5 py-4 space-y-2.5 bg-[var(--surface)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13.5px]">
                  <h3 className="font-semibold text-[var(--text)]">{g.formName}</h3>
                  <span className="text-[var(--text-muted)]/60">·</span>
                  <span className="text-[12.5px] text-[var(--text-muted)]">{g.pageName}</span>
                </div>

                <div className="flex items-center gap-1.5 font-mono text-[12px] tabular-nums">
                  <span className="text-[var(--text)] font-medium">{g.passedCount} passed</span>
                  <span className="text-[var(--text-muted)]/60">·</span>
                  <span
                    className={cn(
                      g.failedCount > 0
                        ? 'text-rose-700 dark:text-rose-400 font-medium'
                        : 'text-[var(--text-muted)]'
                    )}
                  >
                    {g.failedCount} failed
                  </span>
                </div>
              </div>

              <div className="h-[3px] w-full rounded-full overflow-hidden bg-[var(--track-bg)] flex">
                {g.passedCount > 0 && (
                  <div
                    className="h-full bg-emerald-500 transition-all"
                    style={{ width: `${passPct}%` }}
                  />
                )}
                {g.failedCount > 0 && (
                  <div
                    className="h-full bg-rose-500 transition-all"
                    style={{ width: `${failPct}%` }}
                  />
                )}
              </div>

              {g.requiredFields.length > 0 && (
                <p className="text-[12px] text-[var(--text-muted)] leading-relaxed">
                  <span className="font-medium text-[var(--text)]">Required fields: </span>
                  {g.requiredFields.join(', ')}
                </p>
              )}
            </div>

            {/* 4-column table: Validation Check, Fields Tested, Result, Evidence */}
            <div className="overflow-x-auto border-t border-[var(--border)]">
              <table className="w-full min-w-[680px] text-left border-collapse">
                <thead>
                  <tr className="!h-auto !bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] text-[11px] uppercase tracking-wider">
                    <th className="!h-auto !py-2.5 px-5 w-[24%] !font-medium !text-[var(--text-muted)]">
                      Validation Check
                    </th>
                    <th className="!h-auto !py-2.5 px-4 w-[28%] !font-medium !text-[var(--text-muted)]">
                      Fields Tested
                    </th>
                    <th className="!h-auto !py-2.5 px-4 w-[36%] !font-medium !text-[var(--text-muted)]">
                      Result
                    </th>
                    <th className="!h-auto !py-2.5 px-5 w-[12%] text-right !font-medium !text-[var(--text-muted)]">
                      Evidence
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]/70 text-[13px]">
                  {g.rows.map((r) => {
                    const isSemanticCheck =
                      r.rawRuleName === 'Semantic form controls & accessibility'
                    const fieldsText = isSemanticCheck
                      ? formatAccessibilityInventory(r.fields, r.status)
                      : r.fields.join(', ')
                    const resultSummary =
                      r.status === 'failed'
                        ? r.errors.join(' · ') || 'Validation did not block invalid input'
                        : isSemanticCheck
                          ? 'All controls properly labeled'
                          : r.summaries[0] || 'Blocked invalid input cleanly'

                    return (
                      <tr
                        key={r.key}
                        className="align-top hover:bg-[var(--hover-row)] transition-colors"
                      >
                        <td className="py-3.5 px-5 font-medium text-[var(--text)] leading-snug">
                          {r.ruleName}
                        </td>
                        <td className="py-3.5 px-4 text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                          {fieldsText}
                        </td>
                        <td className="py-3.5 px-4 space-y-1">
                          <div className="inline-flex items-center gap-1.5 text-[12px] font-medium">
                            <span
                              className={cn(
                                'h-1.5 w-1.5 rounded-full shrink-0',
                                r.status === 'failed'
                                  ? 'bg-rose-600 dark:bg-rose-500'
                                  : 'bg-emerald-500'
                              )}
                            />
                            <span
                              className={
                                r.status === 'failed'
                                  ? 'text-rose-700 dark:text-rose-400'
                                  : 'text-[var(--text)]'
                              }
                            >
                              {r.status === 'failed' ? 'Failed' : 'Passed'}
                            </span>
                          </div>
                          <p
                            className={cn(
                              'text-[12px] leading-relaxed break-words',
                              r.status === 'failed'
                                ? 'text-rose-700 dark:text-rose-400'
                                : 'text-[var(--text-muted)]'
                            )}
                          >
                            {resultSummary}
                          </p>
                        </td>
                        <td className="py-3.5 px-5 text-right whitespace-nowrap">
                          {r.screenshotUrl && r.screenshotLogId && onOpenScreenshot ? (
                            <button
                              type="button"
                              onClick={() => onOpenScreenshot(r.screenshotLogId!)}
                              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer no-print"
                            >
                              <Camera className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                              <span>View capture</span>
                            </button>
                          ) : (
                            <span className="font-mono text-[12px] text-[var(--text-muted)]">—</span>
                          )}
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
  )

  if (standalone) {
    return (
      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
        {groupsBody}
      </section>
    )
  }

  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="w-full px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0 text-[13px]">
          {open ? (
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          ) : (
            <ChevronRight className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          )}
          <span className="font-semibold text-[var(--text)]">Form Validation</span>
          <span className="font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
            {totalPassed}/{totalChecks} passed
            {totalFailed > 0 && (
              <span className="text-rose-700 dark:text-rose-400"> · {totalFailed} failed</span>
            )}
          </span>
          <span className="text-[12px] text-[var(--text-muted)] truncate">
            · {headlineContext}
          </span>
        </div>
        <span className="text-[12px] font-medium text-[var(--text)] shrink-0">
          {open ? 'Hide' : 'Show'}
        </span>
      </button>

      {isExpanded && groupsBody}
    </section>
  )
}
