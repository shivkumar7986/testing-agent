'use client'

import React, { useState } from 'react'
import Link from 'next/link'
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  XCircle,
  Radio,
  Monitor,
  Terminal,
  Sparkles,
  FileDown,
  Lock,
  CheckCircle2,
  Loader2,
  Clock,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  ValidationCoverageCard,
  isValidationCheckLog,
} from '@/components/domain/ValidationCoverageCard'
import { MinorSuggestionsCard } from '@/components/domain/MinorSuggestionsCard'
import type { Run, StepLog } from '@/mocks/data/runs.mock'
import { getApiBaseUrl } from '@/lib/apiBase'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'

export type FindingItem = {
  id: string
  stepId?: string | null
  category: string
  severity: string
  title: string
  detail: string
  evidence?: string | null
}

type BugCardView = {
  key: string
  code: string
  title: string
  severity: string
  expected: string
  actual: string
  pagePath: string
  stepLabel: string
  suggestedFix: string
  jumpLogId?: string
}

const SEV_RANK: Record<string, number> = { critical: 0, major: 1, minor: 2, info: 3 }

function extractAutoStepId(log: StepLog): string | null {
  const fromReq = (log as any)?.requestSummary?.autonomousStepId
  if (typeof fromReq === 'string' && fromReq) return fromReq
  const m = (log.action || '').match(/^(step_\d+):/i)
  return m ? m[1] : null
}

function stepNumberFromId(stepId?: string | null): number | null {
  if (!stepId) return null
  const m = stepId.match(/step_0*(\d+)/i)
  return m ? Number(m[1]) : null
}

function cleanStepTitle(raw?: string): string {
  return (raw || '')
    .replace(/^step_\d+:\s*/i, '')
    .replace(/\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i, '')
}

function inferActionKind(log: StepLog): string {
  const s = `${cleanStepTitle(log.action)} ${((log as any)?.requestSummary?.actions || []).join(' ')}`
  if (/^opened\b|^navigat|goto|route_check/i.test(s)) return 'Navigate'
  if (/^filled\b|\bfill\b|\btyped\b/i.test(s)) return 'Input'
  if (/^selected\b|\bselect\b/i.test(s)) return 'Select'
  if (/^checked\b|\bunchecked\b/i.test(s)) return 'Toggle'
  if (/^uploaded\b/i.test(s)) return 'Upload'
  if (/^scrolled\b|^pressed\b/i.test(s)) return 'Scroll'
  if (/^clicked\b|\bclick\b/i.test(s)) return 'Click'
  if (/standard\s*checks/i.test(s)) return 'Assert'
  return 'Action'
}

function formatSec(ms?: number | null): string {
  if (!ms || ms <= 0) return '—'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatClockTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function resolveScreenshotUrl(log: StepLog | null): string | null {
  if (!log) return null
  const rawShot = (log as any)?.responseSummary?.screenshot
  if (typeof rawShot !== 'string' || !rawShot) return null
  const shotRel = rawShot.includes('/sentinel-shots/')
    ? rawShot.split('/sentinel-shots/').pop()
    : rawShot.split('/').pop()
  if (!shotRel) return null
  return `${getApiBaseUrl()}/screenshots/${shotRel.split('/').map(encodeURIComponent).join('/')}`
}

function explainStepFailure(
  log: StepLog,
  stepFindings: FindingItem[]
): { headline: string; explanation: string } {
  const reqSummary = (log as any)?.requestSummary || {}
  const respSummary = (log as any)?.responseSummary || {}
  const actions: string[] = Array.isArray(reqSummary.actions) ? reqSummary.actions : []
  const blocked: string[] = Array.isArray(reqSummary.blockedReasons) ? reqSummary.blockedReasons : []
  const rawErr = log.errorMessage || (log as any).error || respSummary.detail || ''
  const actionBlob = `${log.action || ''} ${actions.join(' ')}`

  const disabledMatch = actionBlob.match(/Click "([^"]+)" skipped \(disabled\)/i)
  if (disabledMatch) {
    const btn = disabledMatch[1]
    const pageMsgs = stepFindings
      .filter((f) => f.severity !== 'info')
      .map((f) => f.detail || f.title)
    return {
      headline: `"${btn}" button was disabled`,
      explanation: pageMsgs.length
        ? `"${btn}" remained disabled — page displayed: ${pageMsgs.join(' · ')}`
        : `The "${btn}" button was disabled on the page (unresolved required fields or validation error).`,
    }
  }

  if (blocked.length > 0) {
    return {
      headline: 'Action skipped (no change on previous attempts)',
      explanation: blocked.join('; '),
    }
  }

  return {
    headline:
      (log as any).failureSource === 'config_or_tool'
        ? 'Setup / Configuration Issue'
        : 'Step verification failed',
    explanation: rawErr || 'Expected outcome was not confirmed after executing this step.',
  }
}

function buildBugCardData(
  f: FindingItem,
  idx: number,
  stepByAutoId: Map<string, StepLog>,
  stepNumberByLogId: Map<string, number>,
  fallbackPath: string
): BugCardView {
  const code = `B${idx + 1}`
  const matchedLog = f.stepId ? stepByAutoId.get(f.stepId) : undefined
  const stepNum = matchedLog ? stepNumberByLogId.get(matchedLog.id) : stepNumberFromId(f.stepId)
  const reqSummary = (matchedLog as any)?.requestSummary
  const rawPage = reqSummary?.postUrl || reqSummary?.preUrl || fallbackPath
  let pagePath = fallbackPath
  try {
    pagePath = rawPage.startsWith('http') ? new URL(rawPage).pathname : rawPage
  } catch {
    pagePath = rawPage
  }
  const stepLabel =
    stepNum !== null && stepNum !== undefined
      ? `Step ${stepNum}`
      : f.stepId === 'init'
        ? 'Initial load'
        : f.stepId || 'During run'

  if (f.title.startsWith('Console error:')) {
    const actual = f.detail || f.title.replace(/^Console error:\s*/i, '')
    return {
      key: f.id,
      code,
      title: `JavaScript error in browser console (${actual.slice(0, 60)})`,
      severity: f.severity,
      expected: 'No uncaught JavaScript errors when loading or interacting with the page.',
      actual,
      pagePath,
      stepLabel,
      suggestedFix: `Open DevTools Console on ${pagePath} and fix "${actual.slice(0, 80)}".`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('Page error after action:')) {
    const actual = f.detail || f.title.replace(/^Page error after action:\s*/i, '')
    const actionTried = cleanStepTitle(matchedLog?.action)
    return {
      key: f.id,
      code,
      title: `Validation / error blocked progress: "${actual.slice(0, 65)}"`,
      severity: f.severity,
      expected: 'Required fields accept valid input and advance cleanly without blocking errors.',
      actual: actionTried ? `After "${actionTried}", page displayed "${actual}".` : actual,
      pagePath,
      stepLabel,
      suggestedFix: `Check the field associated with "${actual}" on ${pagePath}.`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('HTTP ')) {
    let reqHint = 'network request'
    try {
      const parsed = f.evidence ? JSON.parse(f.evidence) : null
      if (parsed?.request?.url) reqHint = `${parsed.request.method || 'GET'} ${parsed.request.url}`
    } catch {
      // ignore
    }
    return {
      key: f.id,
      code,
      title: f.title,
      severity: f.severity,
      expected: 'Backend API and asset requests succeed with HTTP 2xx.',
      actual: f.detail,
      pagePath,
      stepLabel,
      suggestedFix: `Inspect ${reqHint.slice(0, 70)} in Network tab and server logs.`,
      jumpLogId: matchedLog?.id,
    }
  }

  return {
    key: f.id,
    code,
    title: f.title,
    severity: f.severity,
    expected: 'Control behaves as intended without blocking the user flow.',
    actual: f.detail,
    pagePath,
    stepLabel,
    suggestedFix: `Inspect ${pagePath} at ${stepLabel} and resolve the issue described above.`,
    jumpLogId: matchedLog?.id,
  }
}

interface RunExecutionViewProps {
  variant: 'run' | 'report'
  run: Run
  liveFrame?: string | null
  pendingApproval?: {
    approvalId: string
    action?: { type?: string }
    elementLabel: string
    reason: string
  } | null
  approvalBusy?: boolean
  onApprovalDecision?: (approved: boolean) => void
  onCancel?: () => void
  onRerun?: () => void
  onOpenExportModal?: () => void
  onAddQaNote?: (logId: string, note: string) => Promise<void>
}

export function RunExecutionView({
  variant,
  run,
  liveFrame,
  pendingApproval,
  approvalBusy = false,
  onApprovalDecision,
  onCancel,
  onRerun,
  onOpenExportModal,
  onAddQaNote,
}: RunExecutionViewProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'cases' | 'bugs' | 'video'>('overview')
  const [caseFilter, setCaseFilter] = useState<'all' | 'failed' | 'passed'>('all')
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null)
  const [highlightedStepId, setHighlightedStepId] = useState<string | null>(null)
  const [caseSubTab, setCaseSubTab] = useState<'trace' | 'network' | 'screenshot'>('trace')
  const [checklistOpen, setChecklistOpen] = useState(true)
  const [casesOpen, setCasesOpen] = useState(true)
  const [expandedBugKeys, setExpandedBugKeys] = useState<Record<string, boolean>>({})
  const [expandedCaseIds, setExpandedCaseIds] = useState<Record<string, boolean>>({})
  const [showLiveStream, setShowLiveStream] = useState(true)
  const [qaNoteText, setQaNoteText] = useState('')
  const [savingNote, setSavingNote] = useState(false)

  const isLive = run.status === 'running' || run.status === 'queued'
  const isAutonomous = run.mode === 'autonomous'
  const fallbackPath = run.testScope?.startPath || '/'

  const sortedFindings: FindingItem[] = [...((run as any).findings || [])].sort(
    (a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9)
  )
  const actionableFindings = sortedFindings.filter((f) => f.severity !== 'info')
  const infoFindings = sortedFindings.filter((f) => f.severity === 'info')

  const stepByAutoId = new Map<string, StepLog>()
  const primarySteps: StepLog[] = []
  for (const log of run.stepLogs || []) {
    const autoId = extractAutoStepId(log)
    if (autoId) stepByAutoId.set(autoId, log)
    if (!(isAutonomous && isValidationCheckLog(log))) {
      primarySteps.push(log)
    }
  }
  const blockSteps = primarySteps.length > 0 ? primarySteps : run.stepLogs || []
  const stepNumberByLogId = new Map<string, number>()
  blockSteps.forEach((l, i) => stepNumberByLogId.set(l.id, i + 1))

  const passedCount = blockSteps.filter((l) => l.status === 'passed').length
  const failedCount = blockSteps.filter((l) => l.status === 'failed').length
  const skippedCount = blockSteps.filter((l) => l.status === 'skipped').length

  const bugCards: BugCardView[] = actionableFindings.map((f, idx) =>
    buildBugCardData(f, idx, stepByAutoId, stepNumberByLogId, fallbackPath)
  )

  const primaryFailedLog = blockSteps.find((l) => l.status === 'failed') || null
  if (bugCards.length === 0 && primaryFailedLog) {
    const stepNum = stepNumberByLogId.get(primaryFailedLog.id)
    const autoId = extractAutoStepId(primaryFailedLog)
    const rel = autoId ? sortedFindings.filter((f) => f.stepId === autoId) : []
    const diag = explainStepFailure(primaryFailedLog, rel)
    const reqSummary = (primaryFailedLog as any)?.requestSummary
    let pPath = fallbackPath
    try {
      const u = reqSummary?.postUrl || reqSummary?.preUrl || fallbackPath
      pPath = u.startsWith('http') ? new URL(u).pathname : u
    } catch {
      pPath = fallbackPath
    }
    bugCards.push({
      key: primaryFailedLog.id,
      code: 'B1',
      title: diag.headline,
      severity: 'major',
      expected: 'Step completes and advances the flow.',
      actual: diag.explanation,
      pagePath: pPath,
      stepLabel: stepNum ? `Step ${stepNum}` : 'Failed step',
      suggestedFix: `Inspect ${stepNum ? `Step ${stepNum}` : 'the failing step'} details and verify why the target control remained blocked or unchanged.`,
      jumpLogId: primaryFailedLog.id,
    })
  }

  const checklistItems = run.testScope?.items ?? []
  const chkPassed = checklistItems.filter((i) => i.status === 'passed').length
  const chkFailed = checklistItems.filter((i) => i.status === 'failed' || i.status === 'blocked').length
  const chkSkipped = checklistItems.filter((i) => i.status === 'skipped' || i.status === 'pending').length

  const configErrors = (run.stepLogs || []).filter(
    (s: any) => s.status === 'failed' && s.failureSource === 'config_or_tool'
  )

  const rawVideoUrl = (run as any)?.report?.summary?.videoUrl || (run as any)?.videoUrl
  const fullVideoUrl =
    typeof rawVideoUrl === 'string' && rawVideoUrl
      ? rawVideoUrl.startsWith('http')
        ? rawVideoUrl
        : `${getApiBaseUrl()}${rawVideoUrl}`
      : null

  const plannedCasesList = (run as any)?.plan?.cases || []
  const caseResultsList = (run as any)?.caseResults || []
  const caseStatusLookup = new Map<string, string>(
    caseResultsList.map((cr: any) => [cr.caseId, cr.status])
  )

  type TestCaseGroup = {
    id: string
    code: string
    title: string
    area: string
    risk: string
    status: 'passed' | 'failed' | 'skipped' | 'in_progress' | 'pending'
    rawStatus: string
    note?: string
    steps: StepLog[]
    durationMs: number
    findings: FindingItem[]
    screenshots: Array<{ stepId: string; stepNum: number; title: string; url: string; shotUrl: string }>
    failureInfo: { headline: string; explanation: string } | null
    suggestedFix: string | null
  }

  const assignedStepIds = new Set<string>()
  const rawTestCases: Array<{
    id: string
    title: string
    area: string
    risk: string
    status: TestCaseGroup['status']
    rawStatus: string
    note?: string
    steps: StepLog[]
    includeInit?: boolean
  }> = []

  if (isAutonomous && checklistItems.length > 0) {
    checklistItems.forEach((item, idx) => {
      const evIds = new Set(item.evidenceStepIds || [])
      const matchedSteps = blockSteps.filter((l) => {
        const aid = extractAutoStepId(l)
        return aid ? evIds.has(aid) : false
      })
      matchedSteps.forEach((l) => assignedStepIds.add(l.id))
      const mappedStatus: TestCaseGroup['status'] =
        item.status === 'passed'
          ? 'passed'
          : item.status === 'failed' || item.status === 'blocked'
            ? 'failed'
            : item.status === 'in_progress'
              ? 'in_progress'
              : item.status === 'skipped'
                ? 'skipped'
                : 'pending'
      rawTestCases.push({
        id: item.id,
        title: item.title,
        area: item.area || 'autonomous',
        risk: item.risk || 'safe',
        status: mappedStatus,
        rawStatus: item.status,
        note: item.note,
        steps: matchedSteps,
        includeInit: idx === 0,
      })
    })
    const unassigned = blockSteps.filter((l) => !assignedStepIds.has(l.id))
    if (unassigned.length > 0) {
      const hasFail = unassigned.some((l) => l.status === 'failed')
      rawTestCases.push({
        id: 'tc-unassigned',
        title: 'Additional Execution Steps',
        area: 'execution',
        risk: 'safe',
        status: hasFail ? 'failed' : 'passed',
        rawStatus: hasFail ? 'failed' : 'passed',
        steps: unassigned,
      })
    }
  } else if (!isAutonomous && plannedCasesList.length > 0) {
    plannedCasesList.forEach((c: any, idx: number) => {
      const cSteps = blockSteps.filter((s: any) => s.caseId === c.id)
      const st = caseStatusLookup.get(c.id) || (cSteps.some((s) => s.status === 'failed') ? 'failed' : cSteps.length ? 'passed' : 'pending')
      const mappedStatus: TestCaseGroup['status'] =
        st === 'passed' ? 'passed' : st === 'failed' || st === 'error' ? 'failed' : st === 'skipped' ? 'skipped' : 'pending'
      rawTestCases.push({
        id: c.id,
        title: c.title,
        area: c.isOptional ? 'optional' : 'planned',
        risk: c.isOptional ? 'optional' : 'required',
        status: mappedStatus,
        rawStatus: st,
        note: c.expectedOutcome || c.objective,
        steps: cSteps,
        includeInit: idx === 0,
      })
    })
  } else {
    const hasFail = blockSteps.some((l) => l.status === 'failed')
    rawTestCases.push({
      id: 'tc-default',
      title: run.goal || run.taskTitle || 'Test Execution',
      area: isAutonomous ? 'autonomous' : 'planned',
      risk: 'safe',
      status: isLive ? 'in_progress' : hasFail ? 'failed' : blockSteps.length > 0 ? 'passed' : 'pending',
      rawStatus: run.status,
      steps: blockSteps,
      includeInit: true,
    })
  }

  const testCasesList: TestCaseGroup[] = rawTestCases.map((tc, idx) => {
    const autoIds = new Set(tc.steps.map((s) => extractAutoStepId(s)).filter(Boolean) as string[])
    const tcFindings = sortedFindings.filter(
      (f) =>
        (f.stepId && autoIds.has(f.stepId)) ||
        (tc.includeInit && f.stepId === 'init')
    )
    const tcActionable = tcFindings.filter((f) => f.severity !== 'info')
    const tcShots = tc.steps
      .map((s) => {
        const shotUrl = resolveScreenshotUrl(s)
        if (!shotUrl) return null
        return {
          stepId: s.id,
          stepNum: stepNumberByLogId.get(s.id) || 1,
          title: cleanStepTitle(s.action),
          url: (s as any)?.requestSummary?.postUrl || (s as any)?.requestSummary?.preUrl || fallbackPath,
          shotUrl,
        }
      })
      .filter(Boolean) as TestCaseGroup['screenshots']

    const failedStep = tc.steps.find((s) => s.status === 'failed') || null
    const failureInfo = failedStep
      ? explainStepFailure(failedStep, tcActionable)
      : tc.status === 'failed' && tc.note
        ? { headline: 'Test case blocked / failed', explanation: tc.note }
        : null

    const matchingBug = bugCards.find((b) =>
      tc.steps.some((s) => s.id === b.jumpLogId)
    )
    const suggestedFix =
      matchingBug?.suggestedFix ||
      (failureInfo ? `Inspect ${fallbackPath} and verify the failing control or validation rule.` : null)

    return {
      ...tc,
      code: `TC-${idx + 1}`,
      durationMs: tc.steps.reduce((sum, s) => sum + (s.durationMs || 0), 0),
      findings: tcFindings,
      screenshots: tcShots,
      failureInfo,
      suggestedFix,
    }
  })

  const filteredCases = testCasesList.filter((tc) =>
    caseFilter === 'all' ? true : tc.status === caseFilter
  )

  const selectedCase =
    filteredCases.find((c) => c.id === selectedCaseId) ||
    testCasesList.find((c) => c.id === selectedCaseId) ||
    filteredCases.find((c) => c.status === 'failed') ||
    filteredCases[0] ||
    testCasesList[0] ||
    null

  const selectedCaseNoteTargetLog =
    selectedCase?.steps.find((s) => s.status === 'failed') ||
    selectedCase?.steps[selectedCase.steps.length - 1] ||
    null

  function jumpToStep(logId?: string | null) {
    if (logId) {
      setHighlightedStepId(logId)
      const ownerCase = testCasesList.find((tc) => tc.steps.some((s) => s.id === logId))
      if (ownerCase) setSelectedCaseId(ownerCase.id)
    }
    setCaseFilter('all')
    setCaseSubTab('trace')
    setActiveTab('cases')
  }

  function findStepLogForChecklistItem(item: { evidenceStepIds?: string[] }): StepLog | undefined {
    const ids = item.evidenceStepIds || []
    if (ids.length === 0) return undefined
    for (let i = ids.length - 1; i >= 0; i--) {
      const found = stepByAutoId.get(ids[i])
      if (found) return found
    }
    return undefined
  }

  const statusDotColor =
    run.status === 'passed'
      ? 'bg-emerald-500'
      : run.status === 'running' || run.status === 'queued'
        ? 'bg-sky-500 animate-pulse'
        : 'bg-rose-500'
  const statusLabelColor =
    run.status === 'passed'
      ? 'text-emerald-600 dark:text-emerald-400'
      : run.status === 'running' || run.status === 'queued'
        ? 'text-sky-600 dark:text-sky-400'
        : 'text-rose-600 dark:text-rose-400'
  const statusLabel =
    run.status === 'passed'
      ? 'Passed'
      : run.status === 'running' || run.status === 'queued'
        ? 'Running'
        : run.status === 'cancelled'
          ? 'Cancelled'
          : 'Failed'

  const plannedCases = (run as any)?.plan?.cases || []
  const caseResults = (run as any)?.caseResults || []
  const caseStatusMap = new Map<string, string>(
    caseResults.map((cr: any) => [cr.caseId, cr.status])
  )

  const latestLiveStep = blockSteps.length > 0 ? blockSteps[blockSteps.length - 1] : null
  const latestLiveUrl =
    (latestLiveStep as any)?.requestSummary?.postUrl ||
    (latestLiveStep as any)?.requestSummary?.preUrl ||
    fallbackPath
  const liveItems =
    isAutonomous && checklistItems.length > 0
      ? checklistItems.map((item) => {
          const matched = findStepLogForChecklistItem(item)
          const stepNum = matched ? stepNumberByLogId.get(matched.id) : null
          return {
            id: item.id,
            title: item.title,
            status: item.status,
            stepCount: item.evidenceStepIds?.length || 0,
            currentStepNum: stepNum,
          }
        })
      : plannedCases.map((c: any) => {
          const st = caseStatusMap.get(c.id) || 'pending'
          const cSteps = blockSteps.filter((s: any) => s.caseId === c.id)
          return {
            id: c.id,
            title: c.title,
            status: st,
            stepCount: cSteps.length,
            currentStepNum: cSteps.length > 0 ? stepNumberByLogId.get(cSteps[cSteps.length - 1].id) : null,
          }
        })
  const liveDoneCount = liveItems.filter(
    (it: any) => it.status === 'passed' || it.status === 'failed' || it.status === 'blocked' || it.status === 'skipped'
  ).length

  return (
    <div className="animate-enter space-y-5">
      {/* Top Compact Header (matches reference) */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <span className={cn('inline-flex items-center gap-1.5 font-semibold', statusLabelColor)}>
              <span className={cn('h-1.5 w-1.5 rounded-full', statusDotColor)} />
              {statusLabel}
            </span>
            <span className="mono-data text-[var(--text-muted)]">#run-{run.runNumber}</span>
            <span className="mono-data text-[var(--text-muted)]">· {fallbackPath}</span>
            {run.websiteName && (
              <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] font-medium text-[var(--text)]">
                {run.websiteName}
              </span>
            )}
            {isLive && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 text-[11px] font-semibold mono-data uppercase">
                <Radio className="h-3 w-3 animate-pulse" /> Live
              </span>
            )}
          </div>
          <h1 className="text-[20px] font-bold text-[var(--text)] tracking-tight">
            Run #{run.runNumber} — {run.taskTitle || run.taskId}
          </h1>
        </div>

        {/* Right Inline Metrics + Action Buttons */}
        <div className="flex flex-wrap items-center gap-6">
          <div className="flex items-center gap-5 text-[12px]">
            <div>
              <div className="text-[var(--text-muted)] text-[11px]">Passed</div>
              <div className="font-semibold text-[15px] text-emerald-600 dark:text-emerald-400 tabular-nums">
                {passedCount}
              </div>
            </div>
            <div>
              <div className="text-[var(--text-muted)] text-[11px]">Failed</div>
              <div className="font-semibold text-[15px] text-rose-600 dark:text-rose-400 tabular-nums">
                {failedCount}
              </div>
            </div>
            <div>
              <div className="text-[var(--text-muted)] text-[11px]">Skipped</div>
              <div className="font-semibold text-[15px] text-[var(--text-muted)] tabular-nums">
                {skippedCount}
              </div>
            </div>
            <div>
              <div className="text-[var(--text-muted)] text-[11px]">Bugs</div>
              <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                {bugCards.length}
              </div>
            </div>
            <div>
              <div className="text-[var(--text-muted)] text-[11px]">Duration</div>
              <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                {isLive && run.budgetState
                  ? `${run.budgetState.stepsUsed}/${run.budgetState.maxSteps}`
                  : formatDuration(run.durationMs)}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {variant === 'report' &&
              isAutonomous &&
              Array.isArray((run as any)?.recordedSteps) &&
              (run as any).recordedSteps.length > 0 &&
              onOpenExportModal && (
                <Button variant="secondary" size="sm" onClick={onOpenExportModal} className="gap-1.5">
                  <FileDown className="h-3.5 w-3.5" /> Export Plan
                </Button>
              )}
            {variant === 'run' && !isLive && (run as any)?.report?.id && (
              <Button variant="secondary" size="sm" asChild>
                <Link href={`/reports/${run.id}`}>View Report</Link>
              </Button>
            )}
            {variant === 'report' && (
              <Button variant="secondary" size="sm" asChild>
                <Link href={`/runs/${run.id}`}>View Run</Link>
              </Button>
            )}
            {isLive && onCancel ? (
              <Button variant="danger" size="sm" onClick={onCancel} className="gap-1.5">
                <XCircle className="h-3.5 w-3.5" /> Stop Run
              </Button>
            ) : onRerun ? (
              <Button variant="primary" size="sm" onClick={onRerun} className="gap-1.5">
                <RefreshCw className="h-3.5 w-3.5" /> Re-run
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Live Stream + What is being checked (Above Tabs while Running) */}
      {isLive && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          {/* Left: Live Browser Stream */}
          <div className="lg:col-span-8 rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)]/50 px-3 py-1">
                <Lock className="h-3 w-3 text-[var(--text-muted)] shrink-0" />
                <span className="text-[12px] mono-data text-[var(--text-muted)] truncate">
                  {latestLiveUrl}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowLiveStream((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 text-[11.5px] font-semibold text-emerald-600 dark:text-emerald-400 shrink-0 cursor-pointer"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Live
              </button>
            </div>

            {showLiveStream && (
              <div className="flex-1 bg-[var(--surface-elevated)]/30 p-3 flex items-center justify-center min-h-[320px]">
                {liveFrame ? (
                  <img
                    src={liveFrame}
                    alt="Live browser frame"
                    className="w-full max-h-[420px] object-contain rounded-lg border border-[var(--border)] bg-white"
                  />
                ) : (
                  <div className="flex flex-col items-center justify-center text-center gap-2 py-12 text-[var(--text-muted)]">
                    <Loader2 className="h-6 w-6 animate-spin text-sky-500" />
                    <div className="text-[13px] font-medium text-[var(--text)]">
                      Observing page and starting live stream...
                    </div>
                    <div className="text-[11.5px]">
                      {run.budgetState
                        ? `Agent step ${run.budgetState.stepsUsed} / ${run.budgetState.maxSteps}`
                        : 'Connecting to Playwright browser session'}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="px-4 py-2 border-t border-[var(--border)] flex items-center justify-between gap-3 text-[11.5px] text-[var(--text-muted)]">
              <span>Live view of the tested page. The run keeps going if you close this tab.</span>
              {fullVideoUrl && (
                <button
                  type="button"
                  onClick={() => setActiveTab('video')}
                  className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline shrink-0 cursor-pointer"
                >
                  Open recording so far
                </button>
              )}
            </div>
          </div>

          {/* Right: What is being checked */}
          <div className="lg:col-span-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-semibold text-[var(--text)]">
                What is being checked
              </span>
              <span className="text-[11.5px] text-[var(--text-muted)]">
                {liveItems.length > 0 ? `${liveDoneCount} of ${liveItems.length} done` : `${blockSteps.length} steps`}
              </span>
            </div>

            <div className="flex-1 max-h-[400px] overflow-y-auto divide-y divide-[var(--border)]">
              {liveItems.length === 0 ? (
                <div className="px-4 py-8 text-center text-[12px] text-[var(--text-muted)] space-y-1.5">
                  <Loader2 className="h-4 w-4 animate-spin mx-auto text-indigo-500" />
                  <div>Drafting test checklist from live page...</div>
                </div>
              ) : (
                liveItems.map((it: any) => {
                  const isPass = it.status === 'passed'
                  const isFail = it.status === 'failed' || it.status === 'blocked'
                  const isInProg = it.status === 'in_progress' || it.status === 'running'
                  return (
                    <div
                      key={it.id}
                      className={cn(
                        'px-4 py-2.5 flex items-start gap-2.5 transition-colors',
                        isInProg ? 'bg-indigo-500/[0.08]' : ''
                      )}
                    >
                      <div className="mt-0.5 shrink-0">
                        {isPass ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                        ) : isFail ? (
                          <XCircle className="h-4 w-4 text-rose-500" />
                        ) : isInProg ? (
                          <Loader2 className="h-4 w-4 text-indigo-500 animate-spin" />
                        ) : (
                          <Clock className="h-4 w-4 text-[var(--text-muted)]" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div
                          className={cn(
                            'text-[12.5px] leading-snug',
                            isInProg ? 'font-semibold text-[var(--text)]' : 'font-medium text-[var(--text)]'
                          )}
                        >
                          {it.title}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                          {isPass
                            ? `Passed · ${it.stepCount || 1} steps`
                            : isFail
                              ? `Failed · ${it.stepCount || 1} steps`
                              : isInProg
                                ? `Testing now${it.currentStepNum ? ` · step ${it.currentStepNum}` : ''}`
                                : 'Waiting'}
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Tab Bar */}
      <div className="flex items-center justify-between border-b border-[var(--border)]">
        <div className="flex items-center gap-6">
          {(
            [
              { id: 'overview', label: 'Overview' },
              { id: 'cases', label: `Test Cases (${testCasesList.length})` },
              { id: 'bugs', label: `Bugs (${bugCards.length})` },
              ...(fullVideoUrl ? [{ id: 'video' as const, label: 'Video' }] : []),
            ] satisfies Array<{ id: 'overview' | 'cases' | 'bugs' | 'video'; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={cn(
                'pb-2.5 text-[13px] font-medium border-b-2 transition-colors -mb-px cursor-pointer',
                activeTab === t.id
                  ? 'border-[var(--text)] text-[var(--text)] font-semibold'
                  : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
        <Link
          href={variant === 'report' ? '/reports' : `/tasks/${run.taskId}`}
          className="pb-2.5 text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {variant === 'report' ? 'Back to Reports' : 'Back to Task'}
        </Link>
      </div>

      {/* Approval Required Banner */}
      {pendingApproval && onApprovalDecision && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded-full bg-amber-200/80 text-[11px] font-semibold uppercase text-amber-900">
                Approval Required
              </span>
              <span className="text-[12px] font-medium text-[var(--text)]">
                {pendingApproval.action?.type?.toUpperCase() || 'ACTION'} on &ldquo;{pendingApproval.elementLabel}&rdquo;
              </span>
            </div>
            <p className="text-[12px] text-[var(--text-muted)]">{pendingApproval.reason}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button variant="secondary" size="sm" disabled={approvalBusy} onClick={() => onApprovalDecision(false)}>
              Deny
            </Button>
            <Button size="sm" disabled={approvalBusy} onClick={() => onApprovalDecision(true)}>
              {approvalBusy ? 'Submitting...' : 'Approve Once'}
            </Button>
          </div>
        </div>
      )}

      {/* Setup / Configuration Error Notice */}
      {configErrors.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-1">
          <p className="text-[12.5px] font-semibold text-amber-700 dark:text-amber-300">
            Setup / Configuration Issue (Not a Target Website Error)
          </p>
          {configErrors.map((ce: any) => (
            <p key={ce.id} className="text-[12px] text-amber-800 dark:text-amber-200">
              • {ce.errorMessage || ce.action}
            </p>
          ))}
        </div>
      )}

      {/* ==================== TAB 1: OVERVIEW (1-row stack) ==================== */}
      {activeTab === 'overview' && (
        <div className="space-y-3">
          {/* Goal Checklist (1-row stack) */}
          {isAutonomous && checklistItems.length > 0 && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
              <button
                type="button"
                onClick={() => setChecklistOpen((v) => !v)}
                className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2.5 flex-wrap">
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full shrink-0',
                      chkFailed > 0 ? 'bg-amber-500' : chkPassed > 0 ? 'bg-emerald-500' : 'bg-sky-500'
                    )}
                  />
                  <span className="text-[13.5px] font-semibold text-[var(--text)]">Goal Checklist</span>
                  <span className="px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] text-[11.5px] text-[var(--text-muted)]">
                    {chkPassed} passed · {chkFailed} failed · {chkSkipped} skipped
                  </span>
                </div>
                <span className="text-[12px] text-[var(--text-muted)] inline-flex items-center gap-1">
                  {checklistOpen ? 'Hide' : 'Show'}
                  {checklistOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                </span>
              </button>

              {checklistOpen && (
                <div className="border-t border-[var(--border)] divide-y divide-[var(--border)]">
                  {checklistItems.map((item) => {
                    const matchedLog = findStepLogForChecklistItem(item)
                    const stepNum = matchedLog ? stepNumberByLogId.get(matchedLog.id) : null
                    const isItemFail = item.status === 'failed' || item.status === 'blocked'
                    const dotCls =
                      item.status === 'passed'
                        ? 'bg-emerald-500'
                        : isItemFail
                          ? 'bg-rose-500'
                          : item.status === 'in_progress'
                            ? 'bg-sky-500 animate-pulse'
                            : 'bg-neutral-400'
                    return (
                      <div
                        key={item.id}
                        className="px-5 py-3 flex items-center justify-between gap-4 hover:bg-[var(--hover-row)] transition-colors"
                      >
                        <div className="flex items-start gap-2.5 min-w-0">
                          <span className={cn('h-1.5 w-1.5 rounded-full mt-2 shrink-0', dotCls)} />
                          <div className="min-w-0">
                            <div
                              className={cn(
                                'text-[13px] truncate',
                                isItemFail ? 'font-semibold text-[var(--text)]' : 'text-[var(--text)]'
                              )}
                            >
                              {item.title}
                            </div>
                            {item.note && (
                              <div className="text-[11.5px] text-[var(--text-muted)] truncate mt-0.5">
                                {item.note}
                              </div>
                            )}
                          </div>
                        </div>
                        {matchedLog && (
                          <button
                            type="button"
                            onClick={() => jumpToStep(matchedLog.id)}
                            className={cn(
                              'text-[12px] font-medium shrink-0 hover:underline cursor-pointer',
                              isItemFail ? 'text-rose-600 dark:text-rose-400' : 'text-[var(--text-muted)]'
                            )}
                          >
                            View Step {stepNum || ''} →
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Planned Test Cases (1-row stack — NOT 2-row grid) */}
          {!isAutonomous && plannedCases.length > 0 && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
              <button
                type="button"
                onClick={() => setCasesOpen((v) => !v)}
                className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2.5 flex-wrap">
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full shrink-0',
                      failedCount > 0 ? 'bg-rose-500' : 'bg-emerald-500'
                    )}
                  />
                  <span className="text-[13.5px] font-semibold text-[var(--text)]">Test Cases</span>
                  <span className="px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] text-[11.5px] text-[var(--text-muted)]">
                    {plannedCases.length} cases
                  </span>
                </div>
                <span className="text-[12px] text-[var(--text-muted)] inline-flex items-center gap-1">
                  {casesOpen ? 'Hide' : 'Show'}
                  {casesOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                </span>
              </button>

              {casesOpen && (
                <div className="border-t border-[var(--border)] divide-y divide-[var(--border)]">
                  {plannedCases.map((c: any) => {
                    const cStatus = caseStatusMap.get(c.id) || 'pending'
                    const isCaseFail = cStatus === 'failed' || cStatus === 'error'
                    const firstCaseStep = blockSteps.find((s: any) => s.caseId === c.id)
                    const isExpanded = Boolean(expandedCaseIds[c.id])
                    return (
                      <div key={c.id} className="px-5 py-3 space-y-2">
                        <div className="flex items-center justify-between gap-4">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedCaseIds((prev) => ({ ...prev, [c.id]: !prev[c.id] }))
                            }
                            className="flex items-center gap-2.5 text-left min-w-0 flex-1 cursor-pointer"
                          >
                            <span
                              className={cn(
                                'h-1.5 w-1.5 rounded-full shrink-0',
                                cStatus === 'passed'
                                  ? 'bg-emerald-500'
                                  : isCaseFail
                                    ? 'bg-rose-500'
                                    : 'bg-neutral-400'
                              )}
                            />
                            <span className="text-[13px] font-medium text-[var(--text)] truncate">
                              {c.title}
                            </span>
                            <span className="px-2 py-0.5 rounded text-[11px] bg-[var(--surface-elevated)] text-[var(--text-muted)] capitalize shrink-0">
                              {cStatus}
                            </span>
                          </button>
                          <div className="flex items-center gap-3 shrink-0">
                            {firstCaseStep && (
                              <button
                                type="button"
                                onClick={() => jumpToStep(firstCaseStep.id)}
                                className={cn(
                                  'text-[12px] font-medium hover:underline cursor-pointer',
                                  isCaseFail ? 'text-rose-600 dark:text-rose-400' : 'text-[var(--text-muted)]'
                                )}
                              >
                                View Step {stepNumberByLogId.get(firstCaseStep.id) || ''} →
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedCaseIds((prev) => ({ ...prev, [c.id]: !prev[c.id] }))
                              }
                              className="text-[12px] text-[var(--text-muted)] inline-flex items-center gap-1 cursor-pointer"
                            >
                              {isExpanded ? 'Hide' : 'Show'}
                              {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                            </button>
                          </div>
                        </div>
                        {isExpanded && (c.objective || c.expectedOutcome) && (
                          <div className="pl-4 text-[12px] text-[var(--text-muted)] space-y-1">
                            {c.objective && <div>Objective: {c.objective}</div>}
                            {c.expectedOutcome && <div>Expected: {c.expectedOutcome}</div>}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Collapsible Form Validation & Semantic HTML / Minor Suggestions */}
          <ValidationCoverageCard
            logs={run.stepLogs || []}
            fallbackPath={fallbackPath}
            websiteName={run.websiteName}
          />
          <MinorSuggestionsCard
            findings={infoFindings}
            logs={run.stepLogs || []}
            fallbackPath={fallbackPath}
          />
        </div>
      )}

      {/* ==================== TAB 2: TEST CASES (Master-Detail) ==================== */}
      {activeTab === 'cases' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left Test Case List */}
          <div className="lg:col-span-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {(['all', 'failed', 'passed'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setCaseFilter(f)}
                    className={cn(
                      'px-2.5 py-1 rounded-md text-[12px] font-medium capitalize transition-colors cursor-pointer',
                      caseFilter === f
                        ? 'bg-[var(--text)] text-[var(--surface)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                    )}
                  >
                    {f}
                  </button>
                ))}
              </div>
              <span className="text-[11.5px] text-[var(--text-muted)]">
                {filteredCases.length} cases
              </span>
            </div>

            <div className="max-h-[660px] overflow-y-auto divide-y divide-[var(--border)]">
              {filteredCases.length === 0 ? (
                <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
                  No test cases match this filter.
                </div>
              ) : (
                filteredCases.map((tc) => {
                  const active = selectedCase?.id === tc.id
                  const dotCls =
                    tc.status === 'passed'
                      ? 'bg-emerald-500'
                      : tc.status === 'failed'
                        ? 'bg-rose-500'
                        : tc.status === 'in_progress'
                          ? 'bg-sky-500 animate-pulse'
                          : 'bg-neutral-400'
                  return (
                    <button
                      key={tc.id}
                      type="button"
                      onClick={() => {
                        setSelectedCaseId(tc.id)
                        setHighlightedStepId(null)
                        setCaseSubTab('trace')
                      }}
                      className={cn(
                        'w-full text-left px-4 py-3 transition-colors cursor-pointer',
                        active ? 'bg-[var(--surface-elevated)]' : 'hover:bg-[var(--hover-row)]'
                      )}
                    >
                      <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                        <span className="inline-flex items-center gap-1.5 mono-data">
                          <span className={cn('h-1.5 w-1.5 rounded-full', dotCls)} />
                          {tc.code} · {tc.area}
                        </span>
                        <span className="mono-data">{formatSec(tc.durationMs)}</span>
                      </div>
                      <div className="text-[12.5px] font-medium text-[var(--text)] mt-1 line-clamp-2">
                        {tc.title}
                      </div>
                    </button>
                  )
                })
              )}
            </div>
          </div>

          {/* Right Test Case Detail */}
          <div className="lg:col-span-8 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-5">
            {!selectedCase ? (
              <div className="py-16 text-center text-[13px] text-[var(--text-muted)]">
                Select any test case on the left to inspect its steps, errors, and screenshots.
              </div>
            ) : (
              <>
                {/* Case Header */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1.5 font-semibold capitalize',
                        selectedCase.status === 'passed'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : selectedCase.status === 'failed'
                            ? 'text-rose-600 dark:text-rose-400'
                            : 'text-[var(--text-muted)]'
                      )}
                    >
                      <span
                        className={cn(
                          'h-1.5 w-1.5 rounded-full',
                          selectedCase.status === 'passed'
                            ? 'bg-emerald-500'
                            : selectedCase.status === 'failed'
                              ? 'bg-rose-500'
                              : 'bg-neutral-400'
                        )}
                      />
                      {selectedCase.rawStatus}
                    </span>
                    <span className="mono-data text-[var(--text-muted)]">{selectedCase.code}</span>
                    <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] font-medium text-[var(--text)] capitalize">
                      {selectedCase.area}
                    </span>
                    <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface)] text-[11px] text-[var(--text-muted)] capitalize">
                      {selectedCase.risk}
                    </span>
                  </div>

                  <h2 className="text-[17px] font-bold text-[var(--text)] leading-snug">
                    {selectedCase.title}
                  </h2>

                  <div className="text-[12px] mono-data text-[var(--text-muted)]">
                    {fallbackPath} · Chromium · {selectedCase.steps.length} steps · {formatSec(selectedCase.durationMs)}
                  </div>
                </div>

                {/* Case Detail Sub-tabs */}
                <div className="flex items-center gap-6 border-b border-[var(--border)]">
                  {(
                    [
                      {
                        id: 'trace',
                        label: selectedCase.status === 'failed' ? 'Failure & Trace' : 'Steps & Trace',
                      },
                      {
                        id: 'network',
                        label: `Network & Console (${selectedCase.findings.length})`,
                      },
                      {
                        id: 'screenshot',
                        label: `Screenshot (${selectedCase.screenshots.length})`,
                      },
                    ] satisfies Array<{ id: 'trace' | 'network' | 'screenshot'; label: string }>
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setCaseSubTab(st.id)}
                      className={cn(
                        'pb-2 text-[12.5px] font-medium border-b-2 transition-colors -mb-px cursor-pointer',
                        caseSubTab === st.id
                          ? 'border-[var(--text)] text-[var(--text)] font-semibold'
                          : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
                      )}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>

                {/* Sub-tab 1: Failure & Trace / Playwright Step Waterfall */}
                {caseSubTab === 'trace' && (
                  <div className="space-y-4">
                    {/* Error Banner when Failed */}
                    {selectedCase.failureInfo && (
                      <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.04] overflow-hidden">
                        <div className="px-4 py-2.5 border-b border-rose-500/20 flex items-center justify-between gap-3">
                          <span className="text-[12.5px] font-semibold text-rose-600 dark:text-rose-400">
                            {selectedCase.failureInfo.headline}
                          </span>
                          <span className="text-[11.5px] mono-data text-rose-500">
                            {fallbackPath}
                          </span>
                        </div>
                        <div className="px-4 py-3 text-[12.5px] mono-data text-[var(--text)] leading-relaxed">
                          {selectedCase.failureInfo.explanation}
                        </div>
                      </div>
                    )}

                    {/* Root Cause & Suggested Fix */}
                    {selectedCase.status === 'failed' && selectedCase.suggestedFix && (
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)]/30 overflow-hidden">
                        <div className="px-4 py-2.5 border-b border-[var(--border)] flex items-center gap-2 text-[12.5px] font-semibold text-[var(--text)]">
                          <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
                          Root Cause &amp; Suggested Fix
                        </div>
                        <div className="px-4 py-3 text-[12.5px] text-[var(--text-muted)] space-y-1.5">
                          {selectedCase.note && <p className="text-[var(--text)]">{selectedCase.note}</p>}
                          <p>{selectedCase.suggestedFix}</p>
                        </div>
                      </div>
                    )}

                    {/* Playwright Step Waterfall */}
                    <div className="rounded-xl border border-[var(--border)] overflow-hidden">
                      <div className="px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface-elevated)]/40 text-[12.5px] font-semibold text-[var(--text)]">
                        Playwright Step Waterfall
                      </div>

                      {selectedCase.steps.length === 0 ? (
                        <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
                          {selectedCase.note || 'No individual steps recorded for this test case yet.'}
                        </div>
                      ) : (
                        <div className="divide-y divide-[var(--border)]">
                          {selectedCase.steps.map((log, sIdx) => {
                            const isFail = log.status === 'failed'
                            const isHl = highlightedStepId === log.id
                            const dotCls =
                              log.status === 'passed'
                                ? 'bg-emerald-500'
                                : isFail
                                  ? 'bg-rose-500'
                                  : 'bg-neutral-400'
                            const stepShot = resolveScreenshotUrl(log)
                            const errMsg =
                              log.errorMessage ||
                              (log as any)?.responseSummary?.detail ||
                              ((log as any)?.requestSummary?.blockedReasons || []).join('; ')
                            return (
                              <div
                                key={log.id}
                                className={cn(
                                  'px-4 py-2.5 transition-colors',
                                  isHl ? 'bg-indigo-500/[0.06]' : ''
                                )}
                              >
                                <div className="flex items-center justify-between gap-3">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setHighlightedStepId((prev) => (prev === log.id ? null : log.id))
                                    }
                                    className="flex items-center gap-2.5 text-left min-w-0 flex-1 cursor-pointer"
                                  >
                                    <span className="text-[11.5px] mono-data text-[var(--text-muted)] w-5 shrink-0">
                                      {sIdx + 1}.
                                    </span>
                                    <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', dotCls)} />
                                    <span className="text-[12.5px] mono-data text-[var(--text)] truncate">
                                      {cleanStepTitle(log.action) || 'Executed step'}
                                    </span>
                                  </button>
                                  <div className="flex items-center gap-3 shrink-0">
                                    {stepShot && (
                                      <button
                                        type="button"
                                        onClick={() => setCaseSubTab('screenshot')}
                                        className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                                      >
                                        Screenshot
                                      </button>
                                    )}
                                    <span className="text-[11.5px] mono-data text-[var(--text-muted)]">
                                      {formatSec(log.durationMs)}
                                    </span>
                                  </div>
                                </div>

                                {(isFail || isHl) && (
                                  <div className="mt-1.5 pl-9 space-y-1 text-[11.5px]">
                                    {isFail && errMsg && (
                                      <div className="mono-data text-rose-600 dark:text-rose-400">
                                        {errMsg}
                                      </div>
                                    )}
                                    {isHl && !isFail && (
                                      <div className="text-[var(--text-muted)]">
                                        {(log as any)?.responseSummary?.detail ||
                                          (log as any).verifiedSummary ||
                                          'Verified cleanly.'}{' '}
                                        ({(log as any)?.requestSummary?.postUrl || (log as any)?.requestSummary?.preUrl || fallbackPath})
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

                    {/* QA Notes for Selected Test Case */}
                    {onAddQaNote && selectedCaseNoteTargetLog && (
                      <div className="pt-2 border-t border-[var(--border)] space-y-2">
                        {selectedCase.steps.some((s: any) => Array.isArray(s.notes) && s.notes.length > 0) && (
                          <div className="space-y-1">
                            {selectedCase.steps.flatMap((s: any) => s.notes || []).map((n: any) => (
                              <div
                                key={n.id}
                                className="text-[12px] text-[var(--text-muted)] bg-[var(--surface-elevated)]/50 px-3 py-1.5 rounded-md"
                              >
                                {n.note}
                              </div>
                            ))}
                          </div>
                        )}
                        <form
                          onSubmit={async (e) => {
                            e.preventDefault()
                            if (!qaNoteText.trim() || savingNote) return
                            setSavingNote(true)
                            try {
                              await onAddQaNote(selectedCaseNoteTargetLog.id, qaNoteText.trim())
                              setQaNoteText('')
                            } finally {
                              setSavingNote(false)
                            }
                          }}
                          className="flex items-center gap-2"
                        >
                          <input
                            type="text"
                            placeholder="Add QA triage note for this test case..."
                            value={qaNoteText}
                            onChange={(e) => setQaNoteText(e.target.value)}
                            className="flex-1 h-8 px-3 text-[12px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)]"
                          />
                          <Button type="submit" variant="secondary" size="sm" disabled={savingNote || !qaNoteText.trim()}>
                            {savingNote ? 'Saving...' : 'Add Note'}
                          </Button>
                        </form>
                      </div>
                    )}
                  </div>
                )}

                {/* Sub-tab 2: Network & Console */}
                {caseSubTab === 'network' && (
                  <div className="space-y-2.5">
                    {selectedCase.findings.length === 0 ? (
                      <div className="rounded-xl border border-[var(--border)] p-6 text-center text-[12.5px] text-[var(--text-muted)]">
                        No console errors, network failures, or warnings recorded for this test case.
                      </div>
                    ) : (
                      selectedCase.findings.map((f) => (
                        <div
                          key={f.id}
                          className="rounded-xl border border-[var(--border)] p-3.5 space-y-1 text-[12px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-[var(--text)]">{f.title}</span>
                            <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[10.5px] uppercase font-medium text-[var(--text-muted)]">
                              {f.severity}
                            </span>
                          </div>
                          <div className="text-[var(--text-muted)]">{f.detail}</div>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {/* Sub-tab 3: Screenshot */}
                {caseSubTab === 'screenshot' && (
                  <div className="space-y-4">
                    {selectedCase.screenshots.length === 0 ? (
                      <div className="rounded-xl border border-[var(--border)] p-8 text-center text-[12.5px] text-[var(--text-muted)]">
                        No failure screenshots captured for this test case.
                      </div>
                    ) : (
                      selectedCase.screenshots.map((sc) => (
                        <div
                          key={sc.stepId}
                          className="rounded-xl border border-[var(--border)] overflow-hidden"
                        >
                          <div className="px-4 py-2 bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] flex items-center justify-between gap-3 text-[11.5px] text-[var(--text-muted)]">
                            <span className="font-medium text-[var(--text)] truncate">
                              Step {sc.stepNum}: {sc.title}
                            </span>
                            <span className="mono-data truncate">{sc.url}</span>
                          </div>
                          <div className="p-3 bg-black/5">
                            <img
                              src={sc.shotUrl}
                              alt={`Step ${sc.stepNum} screenshot`}
                              className="w-full max-h-[460px] object-contain rounded-lg border border-[var(--border)] mx-auto"
                            />
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* ==================== TAB 3: BUGS (1-row Accordion Stack) ==================== */}
      {activeTab === 'bugs' && (
        <div className="space-y-3">
          {bugCards.length === 0 ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center text-[13px] text-[var(--text-muted)]">
              No critical, major, or minor bugs were detected in this run.
            </div>
          ) : (
            bugCards.map((b, idx) => {
              const isExpanded = expandedBugKeys[b.key] ?? idx === 0
              const sevDot =
                b.severity === 'critical' || b.severity === 'major' ? 'bg-rose-500' : 'bg-amber-500'
              const badgeCls =
                b.severity === 'critical'
                  ? 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                  : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]'
              return (
                <div
                  key={b.key}
                  className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedBugKeys((prev) => ({ ...prev, [b.key]: !isExpanded }))
                    }
                    className="w-full px-5 py-3.5 flex items-center justify-between gap-4 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 flex-wrap min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', sevDot)} />
                      <span className="text-[12px] mono-data text-[var(--text-muted)]">{b.code}</span>
                      <span className="text-[13px] font-semibold text-[var(--text)] truncate">
                        {b.title}
                      </span>
                      <span className={cn('px-2 py-0.5 rounded border text-[11px] font-medium capitalize', badgeCls)}>
                        {b.severity} · {b.stepLabel}
                      </span>
                    </div>
                    <span className="text-[12px] text-[var(--text-muted)] inline-flex items-center gap-1 shrink-0">
                      {isExpanded ? 'Hide' : 'Show'}
                      {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    </span>
                  </button>

                  {isExpanded && (
                    <div className="border-t border-[var(--border)] px-5 py-4 space-y-4">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-[12.5px]">
                        <div className="space-y-1">
                          <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                            Expected
                          </div>
                          <p className="text-[var(--text)] leading-relaxed">{b.expected}</p>
                        </div>
                        <div className="space-y-1">
                          <div className="text-[10.5px] font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                            Actual
                          </div>
                          <p className="text-[var(--text)] leading-relaxed">{b.actual}</p>
                        </div>
                      </div>

                      <div className="pt-3 border-t border-[var(--border)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[12px]">
                        <div className="text-[var(--text-muted)]">
                          <strong className="text-[var(--text)]">Suggested Fix:</strong> {b.suggestedFix}
                        </div>
                        {b.jumpLogId && (
                          <button
                            type="button"
                            onClick={() => jumpToStep(b.jumpLogId)}
                            className="text-[12px] font-semibold text-[var(--text)] hover:underline shrink-0 cursor-pointer"
                          >
                            View {b.stepLabel} →
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}

      {/* ==================== TAB 4: VIDEO ==================== */}
      {activeTab === 'video' && fullVideoUrl && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold text-[var(--text)]">Execution Recording</h2>
            <a
              href={`${fullVideoUrl}?download=1`}
              className="text-[12px] font-medium text-[var(--primary)] hover:underline"
            >
              Download .webm
            </a>
          </div>
          <video
            src={fullVideoUrl}
            controls
            className="w-full max-h-[540px] rounded-lg border border-[var(--border)] bg-black"
          />
        </div>
      )}
    </div>
  )
}
