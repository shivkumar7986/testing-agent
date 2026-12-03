'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  ArrowLeft,
  RefreshCw,
  XCircle,
  Radio,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileText,
} from 'lucide-react'
import { PageHeader } from '@/components/layout/PageHeader'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { StatusBadge, type StatusValue } from '@/components/domain/StatusBadge'
import {
  ValidationCoverageCard,
  isValidationCheckLog,
} from '@/components/domain/ValidationCoverageCard'
import { MinorSuggestionsCard } from '@/components/domain/MinorSuggestionsCard'
import { useRunSocket } from '@/lib/socket'
import { apiClient } from '@/lib/apiClient'
import { mockSocket } from '@/mocks/mockSocket'
import type { StepLog } from '@/mocks/data/runs.mock'
import { formatDuration, formatStepDetails } from '@/lib/format'
import { toast } from 'sonner'

type FindingItem = {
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
  categoryLabel: string
  expected: string
  actual: string
  pagePath: string
  targetContext: string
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

function humanShortTermination(reason?: string | null, status?: string): string {
  switch (reason) {
    case 'stuck':
      return 'agent got stuck'
    case 'budget_steps':
      return 'max steps reached'
    case 'budget_wall_ms':
      return 'time limit reached'
    case 'auth_lost':
      return 'session expired'
    case 'llm_failure':
      return 'AI provider error'
    case 'goal_complete':
      return status === 'failed' ? 'completed with blockers' : 'completed'
    case 'cancelled':
      return 'stopped by user'
    default:
      return status === 'failed' ? 'failed' : status || 'completed'
  }
}

function humanizeCategory(cat?: string): string {
  switch (cat) {
    case 'console_network':
      return 'Console / Network'
    case 'form_validation':
      return 'Form validation'
    case 'functional':
      return 'Form / Page blocker'
    case 'ui_accessibility':
      return 'Accessibility'
    default:
      return (cat || 'Issue').replace(/_/g, ' ')
  }
}

function formatExpectSummary(exp: any): string {
  if (!exp || typeof exp !== 'object') return ''
  const txt = exp.text ? ` ("${exp.text}")` : ''
  switch (exp.kind) {
    case 'url_changes':
      return `Page URL should change${txt}`
    case 'dialog_opens':
      return `Modal / dialog should open${txt}`
    case 'dialog_closes':
      return `Modal / dialog should close${txt}`
    case 'text_appears':
      return `Expected text should appear${txt}`
    case 'text_disappears':
      return `Expected text should disappear${txt}`
    case 'rows_change':
      return `Table rows should update${txt}`
    case 'state_toggles':
      return `Page / control state should update${txt}`
    case 'validation_error':
      return `Validation error feedback should be shown${txt}`
    case 'no_change':
      return 'Page should remain on the same route'
    default:
      return exp.kind ? `${exp.kind}${txt}` : ''
  }
}

function explainStepFailure(
  log: StepLog,
  stepFindings: FindingItem[]
): { headline: string; explanation: string; detailNote?: string } {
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
      explanation: `The agent tried to click "${btn}", but the button is disabled on the page — usually because a required field or client-side validation error is still unresolved.`,
      detailNote: pageMsgs.length
        ? `Page error visible at this step: ${pageMsgs.join(' · ')}`
        : rawErr && !/disabled/i.test(rawErr)
          ? rawErr
          : undefined,
    }
  }

  if (blocked.length > 0) {
    return {
      headline: 'Action skipped (already attempted)',
      explanation: `${blocked.join('; ')}. The agent stopped repeating this action because earlier attempts did not change the page.`,
      detailNote: rawErr && rawErr !== blocked[0] ? rawErr : undefined,
    }
  }

  if (/UI state did not change/i.test(rawErr)) {
    return {
      headline: 'No UI state change detected after interaction',
      explanation:
        'The action executed on the element, but no input value, selection, URL, or DOM change occurred afterward.',
    }
  }

  if (/URL stayed at/i.test(rawErr)) {
    return {
      headline: 'Page did not navigate to the next step',
      explanation: `${rawErr}. Expected the action to advance to another route, but the browser stayed on the same page.`,
    }
  }

  return {
    headline:
      (log as any).failureSource === 'config_or_tool'
        ? 'Setup / Configuration Issue'
        : 'Step verification failed',
    explanation: rawErr || 'The expected outcome was not confirmed after executing this step.',
    detailNote:
      respSummary?.detail && respSummary.detail !== rawErr ? String(respSummary.detail) : undefined,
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
      title: 'JavaScript error in the browser console',
      severity: f.severity,
      categoryLabel: 'Console error',
      expected: 'No uncaught JavaScript errors when loading or interacting with the page.',
      actual,
      pagePath,
      targetContext: 'page script',
      stepLabel,
      suggestedFix: `Open DevTools Console on ${pagePath} and fix "${actual.slice(0, 80)}". Uncaught script errors often prevent form handlers and buttons from working.`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('Page error after action:')) {
    const actual = f.detail || f.title.replace(/^Page error after action:\s*/i, '')
    const actionTried = cleanStepTitle(matchedLog?.action)
    return {
      key: f.id,
      code,
      title: `Validation / error message blocked progress: "${actual}"`,
      severity: f.severity,
      categoryLabel: 'Form / Page error',
      expected:
        'Required fields should be clearly marked (*), accept valid input, and clear errors so the user can proceed.',
      actual: actionTried ? `After "${actionTried}", the page displayed "${actual}" and could not advance.` : actual,
      pagePath,
      targetContext: actionTried || 'form validation',
      stepLabel,
      suggestedFix: `Check the field associated with "${actual}" on ${pagePath}. Ensure required inputs are clearly marked and clear their error cleanly once filled.`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('HTTP ')) {
    let reqHint = 'network request'
    try {
      const parsed = f.evidence ? JSON.parse(f.evidence) : null
      if (parsed?.request?.url) reqHint = `${parsed.request.method || 'GET'} ${parsed.request.url}`
    } catch {
      // ignore malformed evidence
    }
    return {
      key: f.id,
      code,
      title: f.title,
      severity: f.severity,
      categoryLabel: 'Network / API',
      expected: 'Backend API and asset requests succeed with HTTP 2xx.',
      actual: f.detail,
      pagePath,
      targetContext: reqHint.slice(0, 70),
      stepLabel,
      suggestedFix: `Inspect the failing request (${reqHint.slice(0, 60)}) in Network tab and server logs.`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('Form validation failed:')) {
    return {
      key: f.id,
      code,
      title: f.title.replace(/^Form validation failed:\s*/i, 'Validation missing: '),
      severity: f.severity,
      categoryLabel: 'Form validation',
      expected: 'Form rejects empty/invalid input with a visible error and stays on the form.',
      actual: f.detail,
      pagePath,
      targetContext: 'form inputs',
      stepLabel,
      suggestedFix: `Add client-side and server-side validation for this rule on ${pagePath}.`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('No confirmation message shown after')) {
    return {
      key: f.id,
      code,
      title: f.title,
      severity: f.severity,
      categoryLabel: 'UX Feedback',
      expected:
        'After submitting and waiting for the loading screen to finish, show a visible confirmation/success message or dedicated summary screen.',
      actual: f.detail,
      pagePath,
      targetContext: 'post-submit feedback',
      stepLabel,
      suggestedFix: `Show a confirmation toast, banner, or dedicated confirmation view on ${pagePath} after the submit request finishes.`,
      jumpLogId: matchedLog?.id,
    }
  }

  return {
    key: f.id,
    code,
    title: f.title,
    severity: f.severity,
    categoryLabel: humanizeCategory(f.category),
    expected: 'Control behaves as intended without blocking the user flow.',
    actual: f.detail,
    pagePath,
    targetContext: f.category,
    stepLabel,
    suggestedFix: `Inspect ${pagePath} at ${stepLabel} and resolve the issue described above.`,
    jumpLogId: matchedLog?.id,
  }
}

export default function RunPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const { run, isLive, setRun, liveFrame, pendingApproval, setPendingApproval } = useRunSocket(params.id)
  const [approvalBusy, setApprovalBusy] = useState(false)
  const [showLiveView, setShowLiveView] = useState(true)
  const [activeTab, setActiveTab] = useState<'overview' | 'steps' | 'video'>('overview')
  const [selectedLogId, setSelectedLogId] = useState<string | null>(null)
  const [stepFilter, setStepFilter] = useState<'all' | 'failed'>('all')

  async function handleApprovalDecision(approved: boolean) {
    if (!run || !pendingApproval || approvalBusy) return
    setApprovalBusy(true)
    try {
      await apiClient.respondToApproval(run.id, pendingApproval.approvalId, approved)
      setPendingApproval(null)
    } catch {
      setPendingApproval(null)
    } finally {
      setApprovalBusy(false)
    }
  }

  // Start simulation only in mock mode
  useEffect(() => {
    if (
      process.env.NEXT_PUBLIC_USE_MOCKS !== 'false' &&
      run &&
      run.status === 'running' &&
      run.stepLogs.length === 0 &&
      run.planId
    ) {
      apiClient.getPlanById(run.planId).then((plan) => {
        if (plan) {
          mockSocket.startLiveRunSimulation(run.id, plan)
        }
      })
    }
  }, [run])

  if (!run) {
    return <div className="py-12 text-center text-[var(--text-muted)]">Loading execution run...</div>
  }

  const passedSteps = run.stepLogs.filter((s) => s.status === 'passed').length
  const failedSteps = run.stepLogs.filter((s) => s.status === 'failed').length
  const configErrors = run.stepLogs.filter(
    (s) => s.status === 'failed' && (s as any).failureSource === 'config_or_tool'
  )

  const sortedFindings: FindingItem[] = [...(run.findings || [])].sort(
    (a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9)
  )
  const actionableFindings = sortedFindings.filter((f) => f.severity !== 'info')
  const infoFindings = sortedFindings.filter((f) => f.severity === 'info')

  const stepByAutoId = new Map<string, StepLog>()
  const primarySteps: StepLog[] = []
  for (const log of run.stepLogs) {
    const autoId = extractAutoStepId(log)
    if (autoId) stepByAutoId.set(autoId, log)
    if (!(run.mode === 'autonomous' && isValidationCheckLog(log))) {
      primarySteps.push(log)
    }
  }
  const blockSteps = primarySteps.length > 0 ? primarySteps : run.stepLogs
  const stepNumberByLogId = new Map<string, number>()
  blockSteps.forEach((l, i) => stepNumberByLogId.set(l.id, i + 1))

  const checklistItems = run.testScope?.items ?? []
  const checklistBlocked = checklistItems.filter((i) => i.status === 'blocked' || i.status === 'failed')
  const failedLogs = run.stepLogs.filter((l) => l.status === 'failed')
  const firstFailedPrimaryIndex = blockSteps.findIndex((l) => l.status === 'failed')
  const primaryFailedLog =
    (firstFailedPrimaryIndex >= 0 ? blockSteps[firstFailedPrimaryIndex] : null) ||
    failedLogs[failedLogs.length - 1] ||
    null

  const fallbackPath = run.testScope?.startPath || '/'
  const bugCards: BugCardView[] = actionableFindings.map((f, idx) =>
    buildBugCardData(f, idx, stepByAutoId, stepNumberByLogId, fallbackPath)
  )

  // If run failed but no actionable detector findings exist, synthesize a clear bug card from the failed step
  if (bugCards.length === 0 && primaryFailedLog) {
    const stepNum = stepNumberByLogId.get(primaryFailedLog.id)
    const rel = extractAutoStepId(primaryFailedLog)
      ? sortedFindings.filter((f) => f.stepId === extractAutoStepId(primaryFailedLog))
      : []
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
      categoryLabel: 'Execution blocker',
      expected: formatExpectSummary(reqSummary?.expect) || 'Step completes and advances the flow.',
      actual: diag.detailNote || diag.explanation,
      pagePath: pPath,
      targetContext: cleanStepTitle(primaryFailedLog.action),
      stepLabel: stepNum ? `Step ${stepNum}` : 'Failed step',
      suggestedFix: `Inspect ${stepNum ? `Step ${stepNum}` : 'the failing step'} screenshot and verify why the target control remained disabled or unchanged.`,
      jumpLogId: primaryFailedLog.id,
    })
  }

  const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1'
  const rawVideoUrl = (run as any).videoUrl as string | undefined
  const fullVideoUrl = rawVideoUrl
    ? rawVideoUrl.startsWith('http')
      ? rawVideoUrl
      : `${apiBase}${rawVideoUrl}`
    : null
  const reportId = (run as any).report?.id as string | undefined

  function inspectStep(logId?: string | null) {
    if (!logId) return
    setSelectedLogId(logId)
    setStepFilter('all')
    setActiveTab('steps')
  }

  async function handleRerun() {
    try {
      const newRun = await apiClient.rerunRun(run!.id)
      toast.success('New run started!')
      router.push(`/runs/${newRun.id}`)
    } catch {
      toast.error('Failed to trigger re-run')
    }
  }

  async function handleCancel() {
    if (process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
      try {
        const updated = await (apiClient as any).cancelRun(run!.id)
        setRun((prev) => (prev ? { ...prev, ...updated, status: 'cancelled' } : prev))
        toast.info('Run execution stopped')
      } catch (err: any) {
        toast.error(err?.message || 'Failed to stop run')
      }
      return
    }
    mockSocket.stopRunSimulation(run!.id)
    toast.info('Run execution stopped')
  }

  // Hero summary phrasing
  const totalBlockSlots =
    run.mode === 'autonomous' && checklistBlocked.length > 0
      ? Math.max(blockSteps.length, blockSteps.length + checklistBlocked.length)
      : blockSteps.length
  const notRunCount = Math.max(0, totalBlockSlots - blockSteps.length)
  const blockPassed = blockSteps.filter((l) => l.status === 'passed').length
  const blockFailed = blockSteps.filter((l) => l.status === 'failed').length

  const heroStatusLine = isLive
    ? `Live execution running · ${blockSteps.length} step${blockSteps.length === 1 ? '' : 's'} completed`
    : run.status === 'passed'
      ? `All checks passed · ${blockPassed} of ${blockSteps.length} steps`
      : primaryFailedLog && stepNumberByLogId.get(primaryFailedLog.id)
        ? `Test ${run.status} · issue at step ${stepNumberByLogId.get(primaryFailedLog.id)} of ${blockSteps.length}`
        : `Test ${run.status} · ${blockSteps.length} steps executed`

  const heroHeadline = isLive
    ? `Testing ${run.websiteName || 'target application'} in real time...`
    : run.status === 'passed'
      ? `${run.taskTitle || 'Test run'} completed successfully.`
      : checklistBlocked.length > 0
        ? `"${checklistBlocked[0].title}" could not be completed.`
        : primaryFailedLog
          ? `${cleanStepTitle(primaryFailedLog.action)} did not succeed.`
          : 'The test run finished with errors.'

  const heroSubtitle = isLive
    ? run.goal || run.testScope?.goal || 'Observing the page and executing planned actions.'
    : run.status === 'passed'
      ? `Executed ${blockPassed} steps in ${formatDuration(run.durationMs)} with ${actionableFindings.length} actionable warnings.`
      : bugCards.length > 0
        ? `${bugCards[0].actual}${checklistBlocked.length > 0 ? ' Subsequent goals could not complete.' : ''}`
        : primaryFailedLog?.errorMessage || 'Check the steps below for exact failure evidence.'

  const heroAccent =
    isLive
      ? 'border-sky-500/35 bg-sky-500/[0.04]'
      : run.status === 'passed'
        ? 'border-emerald-500/35 bg-emerald-500/[0.04]'
        : 'border-rose-500/35 bg-rose-500/[0.04]'

  const heroDot =
    isLive
      ? 'bg-sky-500 animate-pulse'
      : run.status === 'passed'
        ? 'bg-emerald-500'
        : 'bg-rose-500'

  const heroToneText =
    isLive
      ? 'text-sky-600 dark:text-sky-400'
      : run.status === 'passed'
        ? 'text-[var(--success)]'
        : 'text-[var(--danger)]'

  return (
    <div className="animate-enter space-y-5">
      <PageHeader
        title={`Run #${run.runNumber} — ${run.taskTitle || run.taskId}`}
        description={`Target Website: ${run.websiteName || 'Target'} (${(run.environment || 'dev').toUpperCase()})`}
        action={
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" asChild>
              <Link href={`/tasks/${run.taskId}`}>
                <ArrowLeft className="h-4 w-4" /> Task
              </Link>
            </Button>
            {reportId && !isLive && (
              <Button variant="secondary" size="sm" asChild>
                <Link href={`/reports/${reportId}`}>
                  <FileText className="h-3.5 w-3.5" /> Report
                </Link>
              </Button>
            )}
            {isLive ? (
              <Button variant="danger" size="sm" onClick={handleCancel} className="gap-1.5">
                <XCircle className="h-3.5 w-3.5" /> Stop Run
              </Button>
            ) : (
              <Button variant="primary" size="sm" onClick={handleRerun} className="gap-1.5">
                <RefreshCw className="h-3.5 w-3.5" /> Re-run
              </Button>
            )}
          </div>
        }
      />

      {/* Compact Execution Meta Strip */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px] text-[var(--text-muted)]">
        <StatusBadge status={run.status as StatusValue} />
        {isLive && (
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 text-[11px] font-semibold mono-data uppercase tracking-wider">
            <Radio className="h-3 w-3 animate-ai-pulse" /> Live
          </span>
        )}
        <span>
          Duration <b className="mono-data text-[var(--text)]">{formatDuration(run.durationMs)}</b>
        </span>
        {run.mode === 'autonomous' && run.budgetState && (
          <>
            <span>
              Agent steps{' '}
              <b className="mono-data text-[var(--text)]">
                {run.budgetState.stepsUsed ?? 0} / {run.budgetState.maxSteps ?? 45}
              </b>
            </span>
            {typeof run.budgetState.tokensUsed === 'number' && (
              <span>
                Tokens{' '}
                <b className="mono-data text-[var(--text)]">
                  {run.budgetState.tokensUsed.toLocaleString()}
                </b>
              </span>
            )}
          </>
        )}
        {run.mode !== 'autonomous' && (
          <span>
            Pass rate{' '}
            <b className="mono-data text-[var(--text)]">{run.passRate}%</b>
          </span>
        )}
        {run.terminationReason && !isLive && (
          <span>
            Ended <b className="text-[var(--text)]">{humanShortTermination(run.terminationReason, run.status)}</b>
          </span>
        )}
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-6 border-b border-[var(--border)] text-[13px]">
        <button
          type="button"
          onClick={() => setActiveTab('overview')}
          className={`pb-2.5 font-medium transition-colors border-b-2 -mb-px cursor-pointer ${
            activeTab === 'overview'
              ? 'border-[var(--primary)] text-[var(--text)] font-semibold'
              : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
          }`}
        >
          Overview
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('steps')}
          className={`pb-2.5 font-medium transition-colors border-b-2 -mb-px cursor-pointer ${
            activeTab === 'steps'
              ? 'border-[var(--primary)] text-[var(--text)] font-semibold'
              : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
          }`}
        >
          All steps ({run.stepLogs.length})
        </button>
        {(isLive || fullVideoUrl) && (
          <button
            type="button"
            onClick={() => setActiveTab('video')}
            className={`pb-2.5 font-medium transition-colors border-b-2 -mb-px cursor-pointer inline-flex items-center gap-1.5 ${
              activeTab === 'video'
                ? 'border-[var(--primary)] text-[var(--text)] font-semibold'
                : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
            }`}
          >
            <span>{isLive ? 'Live stream' : 'Video'}</span>
            {isLive && <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />}
          </button>
        )}
      </div>

      {/* Live Approval Gate (Always pinned above active tab when waiting) */}
      {isLive && pendingApproval && (
        <div className="rounded-xl border-2 border-amber-400 bg-amber-50/90 dark:bg-amber-950/40 p-4 shadow-sm">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center rounded-full bg-amber-200/80 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-amber-900">
                  Approval Required
                </span>
                <span className="text-xs text-amber-800 dark:text-amber-200">
                  Action paused for human confirmation
                </span>
              </div>
              <p className="text-sm font-medium text-[var(--text)]">
                {pendingApproval.action?.type?.toUpperCase() || 'ACTION'} on &ldquo;{pendingApproval.elementLabel}&rdquo;
              </p>
              <p className="text-xs text-[var(--text-muted)]">{pendingApproval.reason}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                variant="secondary"
                size="sm"
                disabled={approvalBusy}
                onClick={() => handleApprovalDecision(false)}
              >
                Deny
              </Button>
              <Button
                size="sm"
                disabled={approvalBusy}
                onClick={() => handleApprovalDecision(true)}
              >
                {approvalBusy ? 'Submitting...' : 'Approve Once'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Setup / Configuration Error Notice */}
      {configErrors.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-1.5">
          <p className="text-[12.5px] font-semibold text-amber-700 dark:text-amber-300">
            Setup / Configuration Issue (Not a Target Website Error)
          </p>
          {configErrors.map((ce) => (
            <p key={ce.id} className="text-[12.5px] text-amber-800 dark:text-amber-200">
              • {ce.errorMessage || ce.action}
            </p>
          ))}
        </div>
      )}

      {/* ==================== TAB 1: OVERVIEW ==================== */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* Best-in-class Live Execution Panel while run is actively executing */}
          {isLive && (
            <Card className="p-4 space-y-3 border-sky-500/30">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                  <span className="text-[12.5px] font-semibold text-[var(--text)]">
                    Live Chromium Browser View
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowLiveView((v) => !v)}
                  className="text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
                >
                  {showLiveView ? 'Collapse' : 'Expand'}
                </button>
              </div>
              {showLiveView && (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                  <div className="lg:col-span-7">
                    {liveFrame ? (
                      <img
                        src={liveFrame}
                        alt="Live Chromium execution"
                        className="w-full max-h-[340px] object-contain rounded-lg border border-[var(--border)] bg-black"
                      />
                    ) : (
                      <div className="w-full h-48 rounded-lg border border-[var(--border)] bg-[var(--bg)] flex items-center justify-center text-[12px] text-[var(--text-muted)]">
                        Connecting to live Chromium stream...
                      </div>
                    )}
                  </div>
                  <div className="lg:col-span-5 space-y-2">
                    <div className="text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Latest Live Activity
                    </div>
                    <div className="space-y-1.5 max-h-[290px] overflow-y-auto pr-1">
                      {run.stepLogs.length === 0 ? (
                        <p className="text-[12.5px] text-[var(--text-muted)]">
                          Observing page and drafting checklist...
                        </p>
                      ) : (
                        [...run.stepLogs].reverse().slice(0, 8).map((l) => (
                          <button
                            key={l.id}
                            type="button"
                            onClick={() => inspectStep(l.id)}
                            className="w-full text-left flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-[12px] hover:bg-[var(--hover-row)] cursor-pointer"
                          >
                            <span className="truncate text-[var(--text)]">{cleanStepTitle(l.action)}</span>
                            <StatusBadge status={l.status as StatusValue} />
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}
            </Card>
          )}

          {/* Section A: Hero Diagnosis Card + Clickable Step Progress Strip */}
          <Card className={`p-5 space-y-4 ${heroAccent}`}>
            <div className="space-y-1.5">
              <div className={`inline-flex items-center gap-2 text-[12px] font-semibold ${heroToneText}`}>
                <span className={`h-2 w-2 rounded-full ${heroDot}`} />
                <span>{heroStatusLine}</span>
              </div>
              <h2 className="text-[17px] font-semibold text-[var(--text)] leading-snug">
                {heroHeadline}
              </h2>
              <p className="text-[13px] text-[var(--text-muted)] leading-relaxed">
                {heroSubtitle}
              </p>
            </div>

            {blockSteps.length > 0 && (
              <div className="space-y-2 pt-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {blockSteps.map((step, i) => {
                    const bg =
                      step.status === 'passed'
                        ? 'bg-emerald-500 hover:bg-emerald-400'
                        : step.status === 'failed'
                          ? 'bg-rose-500 hover:bg-rose-400 ring-2 ring-rose-500/25'
                          : 'bg-sky-500 animate-pulse'
                    return (
                      <button
                        key={step.id}
                        type="button"
                        onClick={() => inspectStep(step.id)}
                        title={`Step ${i + 1}: ${cleanStepTitle(step.action)} (${step.status})`}
                        className={`h-4 flex-1 min-w-[18px] max-w-[38px] rounded-[3px] transition-transform hover:scale-y-110 cursor-pointer ${bg}`}
                      />
                    )
                  })}
                  {Array.from({ length: Math.min(notRunCount, 12) }).map((_, i) => (
                    <span
                      key={`unrun-${i}`}
                      title="Not run (stopped earlier)"
                      className="h-4 flex-1 min-w-[18px] max-w-[38px] rounded-[3px] bg-[var(--border)]/60"
                    />
                  ))}
                </div>
                <div className="flex items-center gap-4 text-[11.5px] mono-data text-[var(--text-muted)]">
                  <span>{blockPassed} passed</span>
                  <span>{blockFailed} failed</span>
                  {notRunCount > 0 && <span>{notRunCount} not run</span>}
                </div>
              </div>
            )}
          </Card>

          {/* Section B: Bugs to Fix (Expected vs Actual) */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[14px] font-semibold text-[var(--text)]">
                Bugs to fix ({bugCards.length})
              </h3>
            </div>

            {bugCards.length === 0 ? (
              <Card className="p-4 flex items-center gap-2.5 text-[13px] text-[var(--success)]">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>No critical or major bugs were detected during this run.</span>
              </Card>
            ) : (
              <div className="space-y-3">
                {bugCards.map((bug) => {
                  const sevPill =
                    bug.severity === 'critical'
                      ? 'bg-rose-500/15 text-rose-500 border-rose-500/30'
                      : bug.severity === 'major'
                        ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30'
                        : 'bg-blue-500/10 text-blue-500 border-blue-500/20'
                  return (
                    <Card key={bug.key} className="p-4 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="mono-data text-[11.5px] font-semibold px-1.5 py-0.5 rounded bg-[var(--surface-elevated)] border border-[var(--border)] text-[var(--text-muted)] shrink-0">
                            {bug.code}
                          </span>
                          <h4 className="text-[14px] font-semibold text-[var(--text)] break-words">
                            {bug.title}
                          </h4>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className={`px-2 py-0.5 rounded-full border text-[11px] font-medium capitalize ${sevPill}`}>
                            {bug.severity}
                          </span>
                          <span className="px-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] text-[var(--text-muted)]">
                            {bug.categoryLabel}
                          </span>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[12.5px]">
                        <div className="rounded-lg border border-[var(--border)] border-l-2 border-l-emerald-500 bg-[var(--bg)]/60 p-3 space-y-1">
                          <div className="text-[11px] font-medium text-[var(--success)]">Expected</div>
                          <p className="text-[var(--text)] leading-relaxed">{bug.expected}</p>
                        </div>
                        <div className="rounded-lg border border-[var(--border)] border-l-2 border-l-rose-500 bg-[var(--bg)]/60 p-3 space-y-1">
                          <div className="text-[11px] font-medium text-[var(--danger)]">Actual</div>
                          <p className="text-[var(--text)] leading-relaxed break-words">{bug.actual}</p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--text-muted)]">
                        <span>
                          Page <code className="mono-data text-[var(--text)]">{bug.pagePath}</code>
                        </span>
                        <span>
                          Target <code className="mono-data text-[var(--text)]">{bug.targetContext}</code>
                        </span>
                        <span>
                          Happened at <b className="text-[var(--text)]">{bug.stepLabel}</b>
                        </span>
                      </div>

                      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/50 px-3 py-2 text-[12px] text-[var(--text)]">
                        <span className="font-semibold text-[var(--text-muted)]">Suggested fix: </span>
                        {bug.suggestedFix}
                      </div>

                      {bug.jumpLogId && (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => inspectStep(bug.jumpLogId)}
                            className="text-[12px]"
                          >
                            View {bug.stepLabel.toLowerCase()}
                          </Button>
                        </div>
                      )}
                    </Card>
                  )
                })}
              </div>
            )}

            {/* Collapsible Grouped Minor Suggestions (collapsed by default) */}
            <MinorSuggestionsCard
              findings={infoFindings}
              logs={run.stepLogs}
              fallbackPath={fallbackPath}
            />
          </div>

          {/* Section C: Collapsible Validation Coverage (collapsed by default) */}
          <ValidationCoverageCard
            logs={run.stepLogs}
            fallbackPath={fallbackPath}
            websiteName={run.websiteName}
          />

          {/* Section D: Checklist Summary Table */}
          {run.mode === 'autonomous' && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-[14px] font-semibold text-[var(--text)]">
                  Checklist ({checklistItems.length})
                </h3>
                {run.testScope?.startPath && (
                  <span className="mono-data text-[11.5px] text-[var(--text-muted)]">
                    {run.testScope.startPath}
                  </span>
                )}
              </div>
              {!checklistItems.length ? (
                <Card className="p-4 text-[12.5px] text-[var(--text-muted)]">
                  {isLive ? 'Observing page and drafting checklist…' : 'No checklist recorded.'}
                </Card>
              ) : (
                <Card className="divide-y divide-[var(--border)] overflow-hidden">
                  {checklistItems.map((item) => {
                    const evSteps = item.evidenceStepIds || []
                    const jumpTarget =
                      [...evSteps]
                        .reverse()
                        .map((sid) => stepByAutoId.get(sid))
                        .find((l) => l && l.status === 'failed') ||
                      [...evSteps]
                        .reverse()
                        .map((sid) => stepByAutoId.get(sid))
                        .find(Boolean)
                    const mappedStatus: StatusValue =
                      item.status === 'passed'
                        ? 'passed'
                        : item.status === 'failed'
                          ? 'failed'
                          : item.status === 'in_progress'
                            ? 'running'
                            : 'pending'
                    const badgeLabel =
                      item.status === 'blocked'
                        ? 'Not completed'
                        : item.status === 'in_progress'
                          ? 'In progress'
                          : undefined
                    return (
                      <div
                        key={item.id}
                        className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[12.5px]"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <StatusBadge status={mappedStatus} label={badgeLabel} />
                          <span className="font-medium text-[var(--text)]">{item.title}</span>
                        </div>
                        {jumpTarget && (
                          <button
                            type="button"
                            onClick={() => inspectStep(jumpTarget.id)}
                            className="text-[11.5px] text-[var(--primary)] hover:underline font-medium shrink-0 cursor-pointer"
                          >
                            View step →
                          </button>
                        )}
                      </div>
                    )
                  })}
                </Card>
              )}
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 2: ALL STEPS (50/50 Split) ==================== */}
      {activeTab === 'steps' &&
        (() => {
          const groups: Array<{
            key: string
            title: string
            expectedOutcome?: string | null
            logs: StepLog[]
          }> = []
          const map = new Map<string, (typeof groups)[number]>()
          for (const log of run.stepLogs) {
            const key = log.caseId || log.caseTitle || 'default'
            const title = log.caseTitle || 'Test Case'
            const expectedOutcome = (log as any).caseExpectedOutcome || null
            let g = map.get(key)
            if (!g) {
              g = { key, title, expectedOutcome, logs: [] }
              map.set(key, g)
              groups.push(g)
            }
            g.logs.push(log)
          }
          groups.sort((a, b) => {
            const aStd = a.key === '00000000-0000-4000-8000-000000000001' ? 0 : 1
            const bStd = b.key === '00000000-0000-4000-8000-000000000001' ? 0 : 1
            return aStd - bStd
          })

          const selectedLog =
            run.stepLogs.find((l) => l.id === selectedLogId) ||
            run.stepLogs.find((l) => l.status === 'failed') ||
            run.stepLogs[0] ||
            null

          const rawShot = (selectedLog as any)?.responseSummary?.screenshot
          const shotRel =
            typeof rawShot === 'string'
              ? rawShot.includes('/sentinel-shots/')
                ? rawShot.split('/sentinel-shots/').pop()
                : rawShot.split('/').pop()
              : undefined
          const shotUrl = shotRel
            ? `${apiBase}/screenshots/${shotRel.split('/').map(encodeURIComponent).join('/')}`
            : null

          const visibleGroups = groups
            .map((g) => ({
              ...g,
              logs: stepFilter === 'failed' ? g.logs.filter((l) => l.status === 'failed') : g.logs,
            }))
            .filter((g) => g.logs.length > 0)

          const selectedAutoId = selectedLog ? extractAutoStepId(selectedLog) : null
          const selectedStepFindings = selectedAutoId
            ? sortedFindings.filter((f) => f.stepId === selectedAutoId && f.severity !== 'info')
            : []
          const selectedFailureInfo =
            selectedLog?.status === 'failed'
              ? explainStepFailure(selectedLog, selectedStepFindings)
              : null

          return (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
              {/* Left: Grouped Test Steps */}
              <Card className="lg:col-span-6 p-0 overflow-hidden">
                <div className="px-4 py-3 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-semibold text-[var(--text)]">
                      Test Steps
                    </span>
                    <span className="text-[12px] text-[var(--text-muted)]">
                      ({run.stepLogs.length})
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11.5px]">
                    <button
                      type="button"
                      onClick={() => setStepFilter('all')}
                      className={`px-2 py-0.5 rounded-full font-medium transition-colors cursor-pointer ${
                        stepFilter === 'all'
                          ? 'bg-[var(--primary-tint)] text-[var(--primary)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                      }`}
                    >
                      All ({run.stepLogs.length})
                    </button>
                    {failedSteps > 0 && (
                      <button
                        type="button"
                        onClick={() => setStepFilter('failed')}
                        className={`px-2 py-0.5 rounded-full font-medium transition-colors cursor-pointer ${
                          stepFilter === 'failed'
                            ? 'bg-rose-500/15 text-[var(--danger)] border border-rose-500/30'
                            : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                        }`}
                      >
                        Failed Only ({failedSteps})
                      </button>
                    )}
                  </div>
                </div>

                {run.stepLogs.length === 0 ? (
                  <div className="py-8 text-center text-[13px] text-[var(--text-muted)]">
                    No step events recorded yet.
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border)] max-h-[640px] overflow-y-auto">
                    {visibleGroups.map((group, gIdx) => {
                      const groupPassed = group.logs.filter((l) => l.status === 'passed').length
                      const groupFailed = group.logs.filter((l) => l.status === 'failed').length
                      return (
                        <div key={group.key}>
                          <div className="px-4 py-2.5 bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] flex flex-col gap-1">
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-[13px] font-semibold text-[var(--text)] truncate">
                                {gIdx + 1}. {group.title}
                              </span>
                              <div className="flex items-center gap-2 text-[12px] text-[var(--text-muted)] shrink-0 mono-data">
                                <span>
                                  {group.logs.length} {group.logs.length === 1 ? 'step' : 'steps'}
                                </span>
                                <span>·</span>
                                <span
                                  className={
                                    groupFailed > 0
                                      ? 'text-[var(--danger)] font-medium'
                                      : 'text-[var(--success)] font-medium'
                                  }
                                >
                                  {groupPassed}/{group.logs.length} passed
                                </span>
                              </div>
                            </div>
                            {groupFailed === 0 &&
                              groupPassed === group.logs.length &&
                              group.expectedOutcome && (
                                <p className="text-[12px] text-[var(--success)]">
                                  ✓ {group.expectedOutcome}
                                </p>
                              )}
                          </div>

                          <div className="divide-y divide-[var(--border)]/60">
                            {group.logs.map((log, sIdx) => {
                              const autoId = extractAutoStepId(log)
                              const cleanAction = cleanStepTitle(log.action)
                              const isSelected = selectedLog?.id === log.id
                              const isFail = log.status === 'failed'
                              const shortErr = isFail
                                ? log.errorMessage || (log as any)?.responseSummary?.detail || ''
                                : ''
                              return (
                                <button
                                  key={log.id}
                                  type="button"
                                  onClick={() => setSelectedLogId(log.id)}
                                  className={`w-full text-left px-4 py-2.5 flex items-start justify-between gap-3 transition-colors cursor-pointer ${
                                    isSelected
                                      ? 'bg-[var(--primary-tint)]/60 border-l-2 border-l-[var(--primary)]'
                                      : isFail
                                        ? 'bg-rose-500/[0.03] hover:bg-rose-500/[0.06] border-l-2 border-l-rose-500/40'
                                        : 'hover:bg-[var(--hover-row)]'
                                  }`}
                                >
                                  <div className="flex items-start gap-2.5 min-w-0">
                                    <span className="mono-data text-[11.5px] text-[var(--text-muted)] shrink-0 mt-0.5">
                                      {autoId || `${gIdx + 1}.${sIdx + 1}`}
                                    </span>
                                    <div className="min-w-0">
                                      <div className="text-[13px] font-medium text-[var(--text)] truncate">
                                        {cleanAction}
                                      </div>
                                      {isFail && shortErr && (
                                        <div className="text-[11.5px] text-[var(--danger)] truncate mt-0.5">
                                          {shortErr}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-2.5 shrink-0">
                                    <span className="mono-data text-[11.5px] text-[var(--text-muted)]">
                                      {formatDuration(log.durationMs)}
                                    </span>
                                    <StatusBadge status={log.status as StatusValue} />
                                  </div>
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </Card>

              {/* Right: Selected Step Details */}
              <Card className="lg:col-span-6 p-5 space-y-4 lg:sticky lg:top-20">
                {selectedLog ? (
                  <>
                    <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] pb-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2">
                          {selectedAutoId && (
                            <span className="mono-data px-1.5 py-0.5 rounded bg-[var(--surface-elevated)] border border-[var(--border)] text-[10.5px] font-semibold text-[var(--text)]">
                              {selectedAutoId}
                            </span>
                          )}
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                            {selectedLog.caseTitle || 'Test Step Details'}
                          </span>
                        </div>
                        <h3 className="text-[15px] font-semibold text-[var(--text)] break-words">
                          {cleanStepTitle(selectedLog.action)}
                        </h3>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="mono-data text-[12px] text-[var(--text-muted)]">
                          {formatDuration(selectedLog.durationMs)}
                        </span>
                        <StatusBadge status={selectedLog.status as StatusValue} />
                      </div>
                    </div>

                    {(() => {
                      const reqSummary = (selectedLog as any)?.requestSummary
                      const respSummary = (selectedLog as any)?.responseSummary
                      if (!reqSummary && !respSummary) return null
                      const expectText = formatExpectSummary(reqSummary?.expect)
                      const actions: string[] = Array.isArray(reqSummary?.actions) ? reqSummary.actions : []
                      const blockedReasons: string[] = Array.isArray(reqSummary?.blockedReasons)
                        ? reqSummary.blockedReasons
                        : []
                      const detailText = respSummary?.detail
                      return (
                        <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)]/60 p-3.5 space-y-2 text-[12.5px]">
                          {reqSummary?.thought && (
                            <div className="text-[var(--text)]">
                              <span className="font-semibold text-[var(--text-muted)]">Goal / Reasoning: </span>
                              {reqSummary.thought}
                            </div>
                          )}
                          {actions.length > 0 && (
                            <div className="text-[var(--text)]">
                              <span className="font-semibold text-[var(--text-muted)]">Actions Performed: </span>
                              {actions.join('; ')}
                            </div>
                          )}
                          {blockedReasons.length > 0 && (
                            <div className="text-amber-700 dark:text-amber-300">
                              <span className="font-semibold">Skipped Because: </span>
                              {blockedReasons.join('; ')}
                            </div>
                          )}
                          {expectText && (
                            <div className="text-[var(--text)]">
                              <span className="font-semibold text-[var(--text-muted)]">Expected: </span>
                              {expectText}
                            </div>
                          )}
                          {detailText && (
                            <div className="text-[var(--text)]">
                              <span className="font-semibold text-[var(--text-muted)]">Actual Result: </span>
                              {detailText}
                            </div>
                          )}
                          {respSummary?.verifiedSummary && (
                            <div className="text-[var(--success)]">
                              <span className="font-semibold">Verified: </span>
                              {respSummary.verifiedSummary}
                            </div>
                          )}
                          {reqSummary?.preUrl && reqSummary?.postUrl && (
                            <div className="text-[11.5px] text-[var(--text-muted)] mono-data pt-1 border-t border-[var(--border)]/60 break-all">
                              {reqSummary.preUrl === reqSummary.postUrl
                                ? `URL: ${reqSummary.postUrl} (unchanged)`
                                : `${reqSummary.preUrl} → ${reqSummary.postUrl}`}
                            </div>
                          )}
                        </div>
                      )
                    })()}

                    {(() => {
                      const stepTarget = (selectedLog as any).stepTarget
                      const stepExpected = (selectedLog as any).stepExpected
                      if (!stepTarget && !stepExpected) return null
                      const details = formatStepDetails({ target: stepTarget, expected: stepExpected })
                      if (!details.actionText && !details.expectText) return null
                      return (
                        <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)]/60 p-3 space-y-1 text-[12.5px]">
                          {details.actionText && (
                            <div className="text-[var(--text)]">
                              <span className="font-semibold text-[var(--text-muted)]">Action: </span>
                              {details.actionText}
                            </div>
                          )}
                          {details.expectText && (
                            <div className="text-[var(--text)]">
                              <span className="font-semibold text-[var(--text-muted)]">Verify: </span>
                              {details.expectText}
                            </div>
                          )}
                        </div>
                      )
                    })()}

                    {selectedLog.status === 'passed' && (selectedLog as any).verifiedSummary && (
                      <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-3.5 text-[13px] text-[var(--success)] flex items-start gap-2">
                        <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                        <span>{(selectedLog as any).verifiedSummary}</span>
                      </div>
                    )}

                    {selectedLog.status === 'failed' && selectedFailureInfo && (
                      <div
                        className={`rounded-lg border p-3.5 space-y-1.5 text-[13px] ${
                          (selectedLog as any).failureSource === 'config_or_tool'
                            ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                            : 'border-rose-500/30 bg-rose-500/10 text-[var(--danger)]'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 font-semibold text-[12.5px]">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          <span>{selectedFailureInfo.headline}</span>
                        </div>
                        <p className="text-[12.5px] leading-relaxed text-[var(--text)]">
                          {selectedFailureInfo.explanation}
                        </p>
                        {selectedFailureInfo.detailNote && (
                          <p className="text-[12px] font-medium pt-1.5 border-t border-current/15 break-words">
                            {selectedFailureInfo.detailNote}
                          </p>
                        )}
                      </div>
                    )}

                    {selectedStepFindings.length > 0 && (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-1.5 text-[12.5px]">
                        <div className="font-semibold text-[11.5px] uppercase tracking-wider text-amber-700 dark:text-amber-300">
                          Page Errors Detected On This Step ({selectedStepFindings.length})
                        </div>
                        {selectedStepFindings.map((sf) => (
                          <div key={sf.id} className="text-[var(--text)]">
                            • <span className="font-medium">{sf.title}:</span> {sf.detail}
                          </div>
                        ))}
                      </div>
                    )}

                    {shotUrl && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[12px] font-medium text-[var(--text-muted)]">
                            Screenshot Evidence
                          </span>
                          <a
                            href={shotUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--primary)] hover:underline"
                          >
                            Open full size <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                        <a href={shotUrl} target="_blank" rel="noreferrer" className="block">
                          <img
                            src={shotUrl}
                            alt="Step screenshot"
                            className="w-full max-h-72 object-contain rounded-lg border border-[var(--border)] bg-[var(--bg)]"
                          />
                        </a>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="py-12 text-center text-[13px] text-[var(--text-muted)]">
                    Select any step on the left to inspect its details.
                  </div>
                )}
              </Card>
            </div>
          )
        })()}

      {/* ==================== TAB 3: VIDEO / LIVE STREAM ==================== */}
      {activeTab === 'video' && (isLive || fullVideoUrl) && (
        <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-[var(--text)]">
                {isLive ? 'Live Chromium Execution Stream' : 'Recorded Execution Video'}
              </span>
              {isLive && (
                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/15 text-rose-500 border border-rose-500/30">
                  <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
                  LIVE
                </span>
              )}
            </div>
            {!isLive && fullVideoUrl && (
              <a
                href={`${fullVideoUrl}?download=1`}
                download={`run-${run.runNumber}.webm`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[6px] text-[12px] font-medium bg-[var(--primary)] text-white hover:opacity-90 transition-opacity"
              >
                Save Video (.webm)
              </a>
            )}
          </div>

          {isLive ? (
            liveFrame ? (
              <img
                src={liveFrame}
                alt="Live Chromium execution"
                className="w-full max-w-[900px] max-h-[540px] object-contain rounded-lg border border-[var(--border)] bg-black"
              />
            ) : (
              <div className="w-full max-w-[900px] h-72 rounded-lg border border-[var(--border)] bg-[var(--bg)] flex items-center justify-center text-[12.5px] text-[var(--text-muted)]">
                Connecting to live Chromium stream...
              </div>
            )
          ) : fullVideoUrl ? (
            <video
              src={fullVideoUrl}
              controls
              playsInline
              className="w-full max-w-[900px] max-h-[540px] rounded-lg border border-[var(--border)] bg-black"
            />
          ) : null}
        </Card>
      )}
    </div>
  )
}
