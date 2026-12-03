'use client'

import React, { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { StatusBadge, type StatusValue } from '@/components/domain/StatusBadge'
import type { StepLog } from '@/mocks/data/runs.mock'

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

interface MergedCategoryRow {
  key: string
  ruleName: string
  status: 'passed' | 'failed'
  fields: string[]
  errors: string[]
}

interface FormGroup {
  key: string
  formName: string
  pageName: string
  requiredFields: string[]
  rows: MergedCategoryRow[]
  passedCount: number
  failedCount: number
}

interface ValidationCoverageCardProps {
  logs: StepLog[]
  fallbackPath?: string
  websiteName?: string
  defaultOpen?: boolean
}

export function ValidationCoverageCard({
  logs,
  fallbackPath = '/',
  websiteName,
  defaultOpen = false,
}: ValidationCoverageCardProps) {
  const [open, setOpen] = useState(defaultOpen)
  const valLogs = logs.filter(isValidationCheckLog)
  if (valLogs.length === 0) return null

  const groupsMap = new Map<string, FormGroup>()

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

    const ruleName = cleanRuleTitle(v.action || (v as any)?.checkPerformed) || 'Validation check'
    const inputs = extractLegacyInputNames(v)
    const status: 'passed' | 'failed' = v.status === 'failed' ? 'failed' : 'passed'
    let row = group.rows.find((r) => r.ruleName === ruleName)
    if (!row) {
      row = {
        key: `${gKey}::${ruleName}`,
        ruleName,
        status,
        fields: [],
        errors: [],
      }
      group.rows.push(row)
    } else if (status === 'failed') {
      row.status = 'failed'
    }

    for (const inp of inputs) {
      if (inp && !row.fields.includes(inp)) row.fields.push(inp)
    }
    if (status === 'failed' && v.errorMessage && !row.errors.includes(v.errorMessage)) {
      row.errors.push(v.errorMessage)
    }
  }

  const groups = Array.from(groupsMap.values()).map((g) => ({
    ...g,
    passedCount: g.rows.filter((r) => r.status === 'passed').length,
    failedCount: g.rows.filter((r) => r.status === 'failed').length,
  }))

  const totalChecks = groups.reduce((acc, g) => acc + g.rows.length, 0)
  const totalPassed = groups.reduce((acc, g) => acc + g.passedCount, 0)
  const totalFailed = groups.reduce((acc, g) => acc + g.failedCount, 0)
  const headlineContext =
    groups.length === 1
      ? `${groups[0].formName} · Page: ${groups[0].pageName}`
      : `${groups.length} forms audited`

  return (
    <Card className="overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          {open ? (
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          ) : (
            <ChevronRight className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          )}
          <span className="text-[13.5px] font-semibold text-[var(--text)]">
            Validation coverage
          </span>
          <span className="text-[12px] mono-data text-[var(--text-muted)]">
            ({totalPassed}/{totalChecks} passed{totalFailed > 0 ? ` · ${totalFailed} failed` : ''})
          </span>
          <span className="text-[12px] text-[var(--text-muted)] truncate">
            — {headlineContext}
          </span>
        </div>
        <span className="text-[12px] font-medium text-[var(--primary)] shrink-0">
          {open ? 'Hide' : 'Show'}
        </span>
      </button>

      {open && (
        <div className="border-t border-[var(--border)] divide-y divide-[var(--border)]">
          {groups.map((g) => (
            <div key={g.key} className="divide-y divide-[var(--border)]">
              {/* Form & Page Summary Header */}
              <div className="px-4 py-3 bg-[var(--surface-elevated)]/40 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span>
                      <span className="text-[var(--text-muted)]">Form: </span>
                      <b className="text-[var(--text)]">{g.formName}</b>
                    </span>
                    <span>
                      <span className="text-[var(--text-muted)]">Page: </span>
                      <b className="text-[var(--text)]">{g.pageName}</b>
                    </span>
                  </div>
                  <span className="text-[11.5px] mono-data text-[var(--text-muted)]">
                    {g.passedCount} passed · {g.failedCount} failed
                  </span>
                </div>

                {g.requiredFields.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                    <span className="font-medium text-[var(--text-muted)] mr-1">
                      Required fields ({g.requiredFields.length}):
                    </span>
                    {g.requiredFields.map((rf) => (
                      <span
                        key={rf}
                        className="px-2 py-0.5 rounded bg-[var(--bg)] border border-[var(--border)] text-[var(--text)]"
                      >
                        {rf}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Validation Category Table */}
              <div className="hidden md:grid grid-cols-12 gap-3 px-4 py-2 bg-[var(--surface-elevated)]/20 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                <div className="col-span-5">Validation Check</div>
                <div className="col-span-7">Inputs / Controls Tested</div>
              </div>

              {g.rows.map((r) => (
                <div
                  key={r.key}
                  className="px-4 py-2.5 grid grid-cols-1 md:grid-cols-12 gap-2 md:gap-3 items-start text-[12.5px]"
                >
                  <div className="md:col-span-5 flex items-center gap-2.5 min-w-0">
                    <StatusBadge status={r.status as StatusValue} />
                    <span className="font-medium text-[var(--text)]">{r.ruleName}</span>
                  </div>
                  <div className="md:col-span-7 space-y-1 min-w-0">
                    <div className="flex flex-wrap gap-1.5">
                      {r.fields.map((fld) => (
                        <span
                          key={fld}
                          className="inline-flex items-center px-2 py-0.5 rounded text-[11.5px] bg-[var(--surface-elevated)] border border-[var(--border)] text-[var(--text)]"
                        >
                          {fld}
                        </span>
                      ))}
                    </div>
                    {r.errors.length > 0 && (
                      <p className="text-[11.5px] text-[var(--danger)]">{r.errors.join(' · ')}</p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
