'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { apiClient } from '@/lib/apiClient'
import { formatStepDetails } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { Run } from '@/mocks/data/runs.mock'
import type { Task } from '@/mocks/data/tasks.mock'
import { Button } from '@/components/ui/button'
import { ValidationCoverageCard } from '@/components/domain/ValidationCoverageCard'
import { MinorSuggestionsCard } from '@/components/domain/MinorSuggestionsCard'

export default function ReportDetailPage({ params }: { params: { id: string } }) {
  const [run, setRun] = useState<Run | null>(null)
  const [task, setTask] = useState<Task | null>(null)
  const [showExportModal, setShowExportModal] = useState(false)
  const [includeMutating, setIncludeMutating] = useState(true)
  const [exportTaskName, setExportTaskName] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exportResult, setExportResult] = useState<{
    targetTaskId: string
    planId: string
    keptSteps: number
    droppedSteps: number
    healedSteps: number
    needsReview: boolean
  } | null>(null)

  async function handleExportPlan(e: React.FormEvent) {
    e.preventDefault()
    if (!run || exporting) return
    setExporting(true)
    setExportError(null)
    try {
      const res = await apiClient.exportRunPlan(run.id, {
        includeMutating,
        ...(exportTaskName.trim() ? { taskName: exportTaskName.trim() } : {}),
      })
      setExportResult(res)
    } catch (err: any) {
      setExportError(err?.message || 'Failed to export test plan')
    } finally {
      setExporting(false)
    }
  }
  const [loading, setLoading] = useState(true)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)

  useEffect(() => {
    loadRunData()
  }, [params.id])

  async function loadRunData() {
    setLoading(true)
    const data = await apiClient.getRunById(params.id)
    setRun(data)
    if (data?.taskId) {
      const taskData = await apiClient.getTaskById(data.taskId)
      setTask(taskData)
    } else {
      setTask(null)
    }
    setLoading(false)
  }

  if (loading) {
    return (
      <div className="space-y-5 animate-pulse">
        <div className="h-8 bg-[var(--surface-elevated)] rounded w-1/3" />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-24 bg-[var(--surface-elevated)] rounded-xl" />
          ))}
        </div>
        <div className="h-64 bg-[var(--surface-elevated)] rounded-xl" />
      </div>
    )
  }

  const isRunning = run ? run.status === 'running' || run.status === 'queued' : false
  const isFailed = run
    ? run.status === 'failed' || run.status === 'error' || run.status === 'cancelled'
    : false
  const isPassed = run ? run.status === 'passed' : false

  const targetTaskId = run?.taskId || task?.id || ''
  const targetTaskTitle = run?.taskTitle || task?.title || 'Test Execution Report'
  const targetWebsiteName = run?.websiteName || task?.websiteName || 'Target Website'

  const isAutonomous = run?.mode === 'autonomous'
  const checklistItems = run?.testScope?.items ?? []
  const passedChecklistItems = checklistItems.filter((i) => i.status === 'passed').length
  const totalChecklistItems = checklistItems.length
  const findingsList = [...(run?.findings || [])].sort((a, b) => {
    const order: Record<string, number> = { critical: 0, major: 1, minor: 2, info: 3 }
    return (order[a.severity] ?? 9) - (order[b.severity] ?? 9)
  })
  const actionableFindings = findingsList.filter((f) => f.severity !== 'info')
  const infoFindings = findingsList.filter((f) => f.severity === 'info')

  const passRateDisplay = run ? `${run.passRate ?? 0}%` : '0%'
  const totalCases = isAutonomous
    ? totalChecklistItems
    : (run?.totalCases ?? (run as any)?.caseResults?.length ?? 0)
  const passedCases = isAutonomous ? passedChecklistItems : (run?.passedCases ?? 0)
  const durationDisplay = run?.durationMs ? `${(run.durationMs / 1000).toFixed(2)}s` : '—'
  const totalSteps = run?.stepLogs?.length ?? 0
  const passedSteps = run?.stepLogs?.filter((s) => s.status === 'passed').length ?? 0

  const terminationLabel: Record<string, string> = {
    goal_complete: 'All checklist goals completed',
    budget_steps: 'Max step limit reached',
    budget_time: 'Max time limit reached',
    budget_tokens: 'Token budget reached',
    stuck: 'Agent stopped (no further progress)',
    auth_lost: 'Authentication session lost',
    llm_failure: 'AI step decision failed',
    cancelled: 'Stopped by user',
  }

  const rawVideoUrl =
    (run as any)?.report?.summary?.videoUrl ||
    (run as any)?.videoUrl
  const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1'
  const fullVideoUrl =
    typeof rawVideoUrl === 'string' && rawVideoUrl
      ? rawVideoUrl.startsWith('http')
        ? rawVideoUrl
        : `${apiBase}${rawVideoUrl}`
      : null

  return (
    <div className="space-y-6 animate-enter">
      {/* Clean Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-[22px] font-bold text-[var(--text)] tracking-tight">
              {targetTaskTitle}
            </h1>
            {isAutonomous && (
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-300 border border-emerald-500/25">
                Autonomous Agent
              </span>
            )}
            {isRunning ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[12px] font-medium bg-sky-500/10 text-sky-400 border border-sky-500/20">
                <span className="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" /> Running
              </span>
            ) : isFailed ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[12px] font-medium bg-rose-500/10 text-rose-400 border border-rose-500/20">
                ✕ Failed
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[12px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                ✓ Passed
              </span>
            )}
          </div>
          <p className="text-[13px] text-[var(--text-muted)] mt-1">
            {targetWebsiteName}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Button variant="secondary" size="sm" asChild>
            <Link href="/reports">← Reports</Link>
          </Button>
          {run?.id && (
            <Button variant="secondary" size="sm" asChild>
              <Link href={`/runs/${run.id}`}>View Run</Link>
            </Button>
          )}
          {targetTaskId && (
            <Button variant="secondary" size="sm" asChild>
              <Link href={`/tasks/${targetTaskId}`}>View Task</Link>
            </Button>
          )}
          {run?.mode === 'autonomous' &&
            Array.isArray((run as any)?.recordedSteps) &&
            (run as any).recordedSteps.length > 0 && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setExportResult(null)
                  setExportError(null)
                  setExportTaskName(`${targetTaskTitle} (Exported Plan)`)
                  setShowExportModal(true)
                }}
              >
                Export as Test Plan
              </Button>
            )}
        </div>
      </div>

      {/* 4 Clean KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
            PASS RATE
          </div>
          <div
            className={cn(
              'text-[24px] font-bold mt-1',
              isPassed ? 'text-[#16A34A]' : 'text-[#DC2626]'
            )}
          >
            {passRateDisplay}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
            {isAutonomous ? 'CHECKLIST ITEMS' : 'CASES'}
          </div>
          <div className="text-[24px] font-bold text-[var(--text)] mt-1">
            {passedCases} / {totalCases}
          </div>
          <div className="text-[11px] text-[var(--text-muted)] mt-0.5">Passed</div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
            STEPS
          </div>
          <div className="text-[24px] font-bold text-[var(--text)] mt-1">
            {passedSteps} / {totalSteps}
          </div>
          <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
            {Math.max(0, totalSteps - passedSteps)} Failed
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
            DURATION
          </div>
          <div className="text-[24px] font-bold text-[var(--text)] font-mono mt-1">
            {durationDisplay}
          </div>
          <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
            {isAutonomous && run?.budgetState
              ? `${run.budgetState.stepsUsed ?? totalSteps}/${run.budgetState.maxSteps ?? 25} agent steps`
              : 'Execution time'}
          </div>
        </div>
      </div>

      {/* Autonomous QA Summary, Checklist & Findings */}
      {isAutonomous && (
        <div className="space-y-4">
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1 max-w-3xl">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-500">
                  Autonomous QA Summary
                </div>
                <p className="text-[13.5px] font-medium text-[var(--text)] whitespace-pre-line">
                  {run?.goal || run?.testScope?.goal || targetTaskTitle}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                {run?.terminationReason && (
                  <span className="px-2.5 py-1 rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] font-medium text-[var(--text)]">
                    {terminationLabel[run.terminationReason] || run.terminationReason}
                  </span>
                )}
                {typeof run?.budgetState?.tokensUsed === 'number' && (
                  <span className="px-2.5 py-1 rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] font-mono text-[var(--text-muted)]">
                    {run.budgetState.tokensUsed.toLocaleString()} tokens
                  </span>
                )}
              </div>
            </div>

            {findingsList.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-1 text-[11.5px]">
                <span className="text-[var(--text-muted)] font-medium">Findings breakdown:</span>
                {(['critical', 'major', 'minor', 'info'] as const).map((sev) => {
                  const count = findingsList.filter((f) => f.severity === sev).length
                  if (!count) return null
                  const cls =
                    sev === 'critical'
                      ? 'bg-rose-500/10 text-rose-500 border-rose-500/25'
                      : sev === 'major'
                        ? 'bg-amber-500/10 text-amber-500 border-amber-500/25'
                        : sev === 'minor'
                          ? 'bg-sky-500/10 text-sky-500 border-sky-500/25'
                          : 'bg-neutral-500/10 text-[var(--text-muted)] border-[var(--border)]'
                  return (
                    <span key={sev} className={`px-2 py-0.5 rounded-full border font-semibold capitalize ${cls}`}>
                      {count} {sev}
                    </span>
                  )
                })}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Checklist Breakdown */}
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-[14px] font-semibold text-[var(--text)]">
                  Checklist Coverage ({passedChecklistItems}/{totalChecklistItems} Passed)
                </h2>
                {run?.testScope?.startPath && (
                  <span className="text-[11.5px] font-mono text-[var(--text-muted)]">
                    {run.testScope.startPath}
                  </span>
                )}
              </div>
              {checklistItems.length === 0 ? (
                <p className="text-[13px] text-[var(--text-muted)]">No checklist recorded.</p>
              ) : (
                <div className="space-y-2 max-h-[320px] overflow-y-auto pr-1">
                  {checklistItems.map((item) => {
                    const pill =
                      item.status === 'passed'
                        ? 'bg-emerald-500/15 text-emerald-500'
                        : item.status === 'failed'
                          ? 'bg-rose-500/15 text-rose-500'
                          : item.status === 'blocked'
                            ? 'bg-amber-500/15 text-amber-500'
                            : 'bg-[var(--surface-elevated)] text-[var(--text-muted)]'
                    return (
                      <div
                        key={item.id}
                        className="rounded-lg border border-[var(--border)] p-3 space-y-1.5 text-[12.5px]"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="font-semibold text-[var(--text)]">{item.title}</div>
                          <span className={`px-2 py-0.5 rounded text-[11px] font-semibold shrink-0 capitalize ${pill}`}>
                            {item.status}
                          </span>
                        </div>
                        <div className="text-[11px] font-mono text-[var(--text-muted)]">
                          {item.area} · {item.risk}
                        </div>
                        {Array.isArray(item.scenarios) && item.scenarios.length > 0 && (
                          <ul className="list-disc pl-4 space-y-0.5 text-[11.5px] text-[var(--text-muted)]">
                            {item.scenarios.map((sc, idx) => (
                              <li key={idx}>{sc}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {/* Findings Breakdown (Actionable Bugs Only — Info Suggestions Below) */}
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
              <h2 className="text-[14px] font-semibold text-[var(--text)]">
                Bugs to fix ({actionableFindings.length})
              </h2>
              {actionableFindings.length === 0 ? (
                <p className="text-[13px] text-[var(--text-muted)]">
                  No critical, major, or minor functional bugs were detected.
                </p>
              ) : (
                <div className="space-y-2 max-h-[320px] overflow-y-auto pr-1">
                  {actionableFindings.map((f) => {
                    const sevCls =
                      f.severity === 'critical'
                        ? 'bg-rose-500/15 text-rose-500'
                        : f.severity === 'major'
                          ? 'bg-amber-500/15 text-amber-500'
                          : 'bg-sky-500/15 text-sky-500'
                    return (
                      <div
                        key={f.id}
                        className="rounded-lg border border-[var(--border)] p-3 space-y-1 text-[12.5px]"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="font-semibold text-[var(--text)]">{f.title}</span>
                          <span className={`px-1.5 py-0.5 rounded text-[10.5px] font-semibold uppercase shrink-0 ${sevCls}`}>
                            {f.severity}
                          </span>
                        </div>
                        <p className="text-[11.5px] text-[var(--text-muted)]">{f.detail}</p>
                        <div className="text-[10.5px] font-mono text-[var(--text-muted)]">
                          {f.category}{f.stepId ? ` · ${f.stepId}` : ''}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

        </div>
      )}

      {/* Collapsible Minor Accessibility & UI Suggestions (collapsed by default) */}
      <MinorSuggestionsCard
        findings={infoFindings}
        logs={run?.stepLogs || []}
        fallbackPath={run?.testScope?.startPath || '/'}
      />

      {/* Collapsible Form Validation Coverage Matrix (collapsed by default) */}
      <ValidationCoverageCard
        logs={run?.stepLogs || []}
        fallbackPath={run?.testScope?.startPath || '/'}
        websiteName={targetWebsiteName}
      />

      {/* Separate Setup / Configuration Notice (not a target website bug) */}
      {(() => {
        const configErrors = (run?.stepLogs || []).filter(
          (s: any) => s.status === 'failed' && s.failureSource === 'config_or_tool'
        )
        if (configErrors.length === 0) return null
        return (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-1.5">
            <div className="text-[13px] font-semibold text-amber-700 dark:text-amber-300">
              Setup / Configuration Issue (Not a Target Website Error)
            </div>
            {configErrors.map((ce: any) => (
              <p key={ce.id} className="text-[12.5px] text-amber-800 dark:text-amber-200">
                • {ce.errorMessage || ce.checkPerformed}
              </p>
            ))}
          </div>
        )
      })()}

      {/* Target Website Failure Reason */}
      {isFailed && (() => {
        const websiteFailedStep = run?.stepLogs?.find(
          (s: any) => (s.status === 'failed' || s.status === 'error') && s.failureSource !== 'config_or_tool'
        ) as any
        const hasConfigOnlyError =
          !websiteFailedStep &&
          run?.stepLogs?.some((s: any) => s.status === 'failed' && s.failureSource === 'config_or_tool')
        if (hasConfigOnlyError) return null

        const stepTitle = (
          websiteFailedStep?.checkPerformed ||
          (run?.status === 'cancelled' ? 'Run stopped by user' : 'Execution error')
        ).replace(/\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i, '')
        const errorMsg =
          websiteFailedStep?.errorMessage ||
          (run?.status === 'cancelled'
            ? 'Execution was cancelled before completion.'
            : 'Target website did not match the expected behavior.')
        return (
          <div className="rounded-xl border border-rose-500/30 bg-[var(--surface)] p-4 space-y-1.5">
            <div className="text-[13px] font-semibold text-rose-500">
              Target Website Failure · {stepTitle}
            </div>
            <p className="text-[13px] text-[var(--text)] break-words">
              {errorMsg}
            </p>
          </div>
        )
      })()}

      {/* Execution Video (compact) */}
      {fullVideoUrl && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              Execution Video
            </h2>
            <a
              href={`${fullVideoUrl}?download=1`}
              download={`report-${run?.runNumber || 'run'}.webm`}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-[6px] text-[12px] font-medium bg-[var(--primary)] text-white hover:opacity-90 transition-opacity"
            >
              Save Video
            </a>
          </div>
          <div className="w-full max-w-[540px]">
            <video
              src={fullVideoUrl}
              controls
              playsInline
              className="w-full max-h-[300px] rounded-[8px] border border-[var(--border)] bg-black"
            />
          </div>
        </div>
      )}

      {/* 50/50 Split: Left Test Steps (Standards always #1) | Right Selected Step Details */}
      {(() => {
        const logs = run?.stepLogs || []
        const groups: Array<{
          key: string
          title: string
          expectedOutcome?: string | null
          logs: any[]
        }> = []
        const map = new Map<string, (typeof groups)[number]>()
        for (const log of logs) {
          const isStd = log.caseId === '00000000-0000-4000-8000-000000000001'
          const key = log.caseId || log.caseTitle || 'default'
          const title = isStd
            ? 'Form Validation Checks'
            : log.caseTitle && log.caseTitle !== 'Test Case'
              ? log.caseTitle
              : isAutonomous
                ? 'Autonomous Execution Steps'
                : 'Test Case'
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

        const selectedStep =
          logs.find((l: any) => l.id === selectedStepId) ||
          logs.find((l: any) => l.status === 'failed') ||
          logs[0] ||
          null

        const rawShot = (selectedStep as any)?.responseSummary?.screenshot
        const shotRel =
          typeof rawShot === 'string'
            ? rawShot.includes('/sentinel-shots/')
              ? rawShot.split('/sentinel-shots/').pop()
              : rawShot.split('/').pop()
            : undefined
        const shotUrl = shotRel
          ? `${apiBase}/screenshots/${shotRel.split('/').map(encodeURIComponent).join('/')}`
          : null

        return (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Left: Grouped Test Steps */}
            <div className="lg:col-span-6 rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
              <div className="px-4 py-3.5 border-b border-[var(--border)] flex items-center justify-between">
                <h2 className="text-[13.5px] font-semibold text-[var(--text)]">
                  Test Steps ({totalSteps})
                </h2>
                <span className="text-[12px] text-[var(--text-muted)]">
                  Select a step to view details
                </span>
              </div>

              {logs.length > 0 ? (
                <div className="divide-y divide-[var(--border)] max-h-[620px] overflow-y-auto">
                  {groups.map((group, gIdx) => {
                    const groupPassed = group.logs.filter((l) => l.status === 'passed').length
                    const groupFailed = group.logs.filter((l) => l.status === 'failed').length

                    return (
                      <div key={group.key}>
                        <div className="px-4 py-2.5 bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13px] font-semibold text-[var(--text)] truncate">
                              {gIdx + 1}. {group.title}
                            </span>
                            <span
                              className={`text-[11.5px] font-mono shrink-0 ${
                                groupFailed > 0 ? 'text-[var(--danger)]' : 'text-[var(--success)]'
                              }`}
                            >
                              {groupPassed}/{group.logs.length} passed
                            </span>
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
                          {group.logs.map((log: any, sIdx: number) => {
                            const num = `${gIdx + 1}.${sIdx + 1}`
                            const badgeCls =
                              log.status === 'passed'
                                ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                                : log.status === 'skipped'
                                ? 'bg-neutral-500/10 text-neutral-500 border-neutral-500/20'
                                : 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20'
                            const badgeLabel =
                              log.status === 'passed'
                                ? '✓ Passed'
                                : log.status === 'skipped'
                                ? 'Skipped'
                                : '✕ Failed'
                            const cleanStepTitle = (
                              log.checkPerformed ||
                              log.action ||
                              log.caseTitle ||
                              ''
                            ).replace(
                              /\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i,
                              ''
                            )
                            const isSelected = selectedStep?.id === log.id

                            return (
                              <button
                                key={log.id}
                                type="button"
                                onClick={() => setSelectedStepId(log.id)}
                                className={`w-full text-left px-4 py-2.5 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                                  isSelected
                                    ? 'bg-[var(--primary-tint)]/60 border-l-2 border-l-[var(--primary)]'
                                    : 'hover:bg-[var(--hover-row)]'
                                }`}
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <span className="font-mono text-[11.5px] font-semibold text-[var(--text-muted)] shrink-0">
                                    {num}
                                  </span>
                                  <span className="text-[13px] font-medium text-[var(--text)] truncate">
                                    {cleanStepTitle}
                                  </span>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  <span className="text-[11px] text-[var(--text-muted)] font-mono">
                                    {log.durationMs}ms
                                  </span>
                                  <span
                                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${badgeCls}`}
                                  >
                                    {badgeLabel}
                                  </span>
                                </div>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="text-[13px] text-[var(--text-muted)] py-8 text-center">
                  No step logs recorded for this run.
                </p>
              )}
            </div>

            {/* Right: Selected Step Details */}
            <div className="lg:col-span-6 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4 lg:sticky lg:top-20">
              {selectedStep ? (
                <>
                  <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] pb-3">
                    <div className="space-y-1 min-w-0">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        {selectedStep.caseTitle || 'Test Step Details'}
                      </span>
                      <h3 className="text-[15px] font-semibold text-[var(--text)]">
                        {(
                          selectedStep.checkPerformed ||
                          selectedStep.action ||
                          ''
                        ).replace(
                          /\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i,
                          ''
                        )}
                      </h3>
                    </div>
                    <span className="text-[12px] font-mono text-[var(--text-muted)] shrink-0">
                      {selectedStep.durationMs}ms
                    </span>
                  </div>

                  {(() => {
                    const reqSummary = (selectedStep as any)?.requestSummary
                    if (!reqSummary?.thought) return null
                    return (
                      <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)]/60 p-3 space-y-1.5 text-[12.5px]">
                        <div className="text-[var(--text)]">
                          <span className="font-semibold text-[var(--text-muted)]">Agent Thought: </span>
                          {reqSummary.thought}
                        </div>
                        {Array.isArray(reqSummary.actions) && reqSummary.actions.length > 0 && (
                          <div className="text-[var(--text)]">
                            <span className="font-semibold text-[var(--text-muted)]">Actions: </span>
                            {reqSummary.actions.join('; ')}
                          </div>
                        )}
                        {reqSummary.preUrl && reqSummary.postUrl && (
                          <div className="text-[11.5px] text-[var(--text-muted)] font-mono truncate">
                            {reqSummary.preUrl} → {reqSummary.postUrl}
                          </div>
                        )}
                      </div>
                    )
                  })()}

                  {(() => {
                    const stepTarget = (selectedStep as any).stepTarget
                    const stepExpected = (selectedStep as any).stepExpected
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

                  {selectedStep.status === 'passed' &&
                    ((selectedStep as any).verifiedSummary ||
                      (selectedStep as any).responseSummary?.detail) && (
                      <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-3.5 text-[13px] text-[var(--success)]">
                        ✓{' '}
                        {(selectedStep as any).verifiedSummary ||
                          (selectedStep as any).responseSummary?.detail}
                      </div>
                    )}

                  {selectedStep.status === 'failed' && selectedStep.errorMessage && (
                    <div
                      className={`rounded-lg border p-3.5 space-y-1 text-[13px] ${
                        (selectedStep as any).failureSource === 'config_or_tool'
                          ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                          : 'border-rose-500/30 bg-rose-500/10 text-rose-500'
                      }`}
                    >
                      <div className="font-semibold text-[12px] uppercase tracking-wider">
                        {(selectedStep as any).failureSource === 'config_or_tool'
                          ? 'Setup / Configuration Issue'
                          : 'Website Issue'}
                      </div>
                      <p className="break-words">{selectedStep.errorMessage}</p>
                      {(selectedStep as any).requestSummary?.detail &&
                        (selectedStep as any).requestSummary.detail !== selectedStep.errorMessage && (
                          <p className="text-[12px] opacity-85 whitespace-pre-line break-words pt-1 border-t border-current/15">
                            {(selectedStep as any).requestSummary.detail}
                          </p>
                        )}
                    </div>
                  )}

                  {shotUrl && (
                    <div className="space-y-1.5">
                      <div className="text-[12px] font-medium text-[var(--text-muted)]">
                        Failure Screenshot
                      </div>
                      <a href={shotUrl} target="_blank" rel="noreferrer" className="block">
                        <img
                          src={shotUrl}
                          alt="Step failure screenshot"
                          className="w-full max-h-64 object-contain rounded-lg border border-[var(--border)] bg-[var(--bg)]"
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
            </div>
          </div>
        )
      })()}
      {showExportModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-[var(--text)]">
                Export Verified Run to Playwright Plan
              </h3>
              <button
                type="button"
                onClick={() => setShowExportModal(false)}
                className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]"
              >
                Close
              </button>
            </div>

            {exportResult ? (
              <div className="space-y-3">
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-[var(--text)] space-y-1">
                  <div className="font-semibold text-emerald-500">Test Plan Created</div>
                  <div>
                    Kept Steps: <strong>{exportResult.keptSteps}</strong> · Dropped:{' '}
                    <strong>{exportResult.droppedSteps}</strong> · Healed:{' '}
                    <strong>{exportResult.healedSteps}</strong>
                  </div>
                  {exportResult.needsReview && (
                    <div className="text-amber-500 font-medium">
                      Multiple locators were healed automatically — please review steps before approving.
                    </div>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setShowExportModal(false)}>
                    Close
                  </Button>
                  <Button size="sm" asChild>
                    <Link href={`/tasks/${exportResult.targetTaskId}`}>Open Exported Task</Link>
                  </Button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleExportPlan} className="space-y-4">
                <div className="space-y-1">
                  <label className="block text-[12px] font-medium text-[var(--text-muted)]">
                    New Planned Task Name
                  </label>
                  <input
                    type="text"
                    required
                    minLength={3}
                    maxLength={120}
                    value={exportTaskName}
                    onChange={(e) => setExportTaskName(e.target.value)}
                    className="w-full h-9 px-3 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)]"
                  />
                </div>

                <label className="flex items-start gap-2.5 cursor-pointer text-[12px] text-[var(--text)]">
                  <input
                    type="checkbox"
                    checked={includeMutating}
                    onChange={(e) => setIncludeMutating(e.target.checked)}
                    className="mt-0.5 rounded border-[var(--border)]"
                  />
                  <span>
                    Include mutating actions (form submits, saves, creates) in the exported regression plan
                  </span>
                </label>

                {exportError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-500">
                    {exportError}
                  </div>
                )}

                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setShowExportModal(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={exporting}>
                    {exporting ? 'Exporting & Verifying...' : 'Export Plan'}
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
