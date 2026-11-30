'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { apiClient } from '@/lib/apiClient'
import { cn } from '@/lib/utils'
import type { Run } from '@/mocks/data/runs.mock'
import type { Task } from '@/mocks/data/tasks.mock'
import { Button } from '@/components/ui/button'

export default function ReportDetailPage({ params }: { params: { id: string } }) {
  const [run, setRun] = useState<Run | null>(null)
  const [task, setTask] = useState<Task | null>(null)
  const [loading, setLoading] = useState(true)
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({})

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

  function toggleStep(num: string) {
    setExpandedSteps((prev) => ({
      ...prev,
      [num]: prev[num] === undefined ? false : !prev[num],
    }))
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

  const passRateDisplay = run ? `${run.passRate ?? 0}%` : '0%'
  const totalCases = run?.totalCases ?? (run as any)?.caseResults?.length ?? 0
  const passedCases = run?.passedCases ?? 0
  const durationDisplay = run?.durationMs ? `${(run.durationMs / 1000).toFixed(2)}s` : '—'
  const totalSteps = run?.stepLogs?.length ?? 0
  const passedSteps = run?.stepLogs?.filter((s) => s.status === 'passed').length ?? 0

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
          {targetTaskId && (
            <Button variant="secondary" size="sm" asChild>
              <Link href={`/tasks/${targetTaskId}`}>View Task</Link>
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
            CASES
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
          <div className="text-[11px] text-[var(--text-muted)] mt-0.5">Execution time</div>
        </div>
      </div>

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

      {/* Main 2-Column Section: Test Steps (left) & Execution Video (right) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Left: Test Steps */}
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
          <h2 className="text-[14px] font-semibold text-[var(--text)]">
            Test Steps ({totalSteps})
          </h2>

          {run?.stepLogs && run.stepLogs.length > 0 ? (
            <div className="space-y-4">
              {(() => {
                const groups: Array<{
                  key: string
                  title: string
                  expectedOutcome?: string | null
                  logs: any[]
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

                return groups.map((group, gIdx) => {
                  const groupPassed = group.logs.filter((l) => l.status === 'passed').length
                  const groupFailed = group.logs.filter((l) => l.status === 'failed').length

                  return (
                    <div
                      key={group.key}
                      className="rounded-lg border border-[var(--border)] overflow-hidden"
                    >
                      <div className="px-3.5 py-2.5 bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] space-y-0.5">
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
                          const isExpanded = expandedSteps[num] !== false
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
                          const rawShot = log.responseSummary?.screenshot
                          const shotRel =
                            typeof rawShot === 'string'
                              ? rawShot.includes('/sentinel-shots/')
                                ? rawShot.split('/sentinel-shots/').pop()
                                : rawShot.split('/').pop()
                              : undefined
                          const shotUrl =
                            log.status !== 'passed' && shotRel
                              ? `${apiBase}/screenshots/${shotRel.split('/').map(encodeURIComponent).join('/')}`
                              : null

                          return (
                            <div key={log.id} className="p-3 bg-[var(--bg)]/40">
                              <div
                                className="flex items-start justify-between gap-2 cursor-pointer"
                                onClick={() => toggleStep(num)}
                              >
                                <div className="flex items-start gap-2 min-w-0">
                                  {isExpanded ? (
                                    <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0 mt-0.5" />
                                  ) : (
                                    <ChevronRight className="h-4 w-4 text-[var(--text-muted)] shrink-0 mt-0.5" />
                                  )}
                                  <span className="font-mono text-[11px] font-semibold text-[var(--text-muted)] shrink-0 mt-0.5">
                                    {num}
                                  </span>
                                  <div className="min-w-0">
                                    <span className="text-[13px] font-medium text-[var(--text)] block">
                                      {cleanStepTitle}
                                    </span>
                                    {log.status === 'passed' && (log as any).verifiedSummary && (
                                      <span className="text-[12px] text-[var(--text-muted)] block mt-0.5">
                                        ✓ {(log as any).verifiedSummary}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2.5 shrink-0">
                                  <span className="text-[11px] text-[var(--text-muted)] font-mono">
                                    {log.durationMs}ms
                                  </span>
                                  <span
                                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${badgeCls}`}
                                  >
                                    {badgeLabel}
                                  </span>
                                </div>
                              </div>

                              {isExpanded && (log.errorMessage || shotUrl) && (
                                <div className="mt-2.5 pt-2.5 border-t border-[var(--border)] space-y-2 text-[12px]">
                                  {log.errorMessage && (
                                    <p
                                      className={`break-words ${
                                        log.failureSource === 'config_or_tool'
                                          ? 'text-amber-700 dark:text-amber-300'
                                          : 'text-rose-500'
                                      }`}
                                    >
                                      {log.failureSource === 'config_or_tool'
                                        ? `Setup / Config: ${log.errorMessage}`
                                        : `Website Issue: ${log.errorMessage}`}
                                    </p>
                                  )}
                                  {shotUrl && (
                                    <a
                                      href={shotUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="block"
                                    >
                                      <img
                                        src={shotUrl}
                                        alt={`Step ${num} screenshot`}
                                        className="w-full max-h-56 object-contain rounded-[6px] border border-[var(--border)] bg-[var(--bg)]"
                                      />
                                    </a>
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })
              })()}
            </div>
          ) : (
            <p className="text-[13px] text-[var(--text-muted)] py-6 text-center">
              No step logs recorded for this run.
            </p>
          )}
        </div>

        {/* Right: Execution Video */}
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3 self-start">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold text-[var(--text)]">
              Execution Video
            </h2>
            {fullVideoUrl && (
              <a
                href={`${fullVideoUrl}?download=1`}
                download={`report-${run?.runNumber || 'run'}.webm`}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-[6px] text-[12px] font-medium bg-[var(--primary)] text-white hover:opacity-90 transition-opacity"
              >
                Save Video
              </a>
            )}
          </div>
          {fullVideoUrl ? (
            <video
              src={fullVideoUrl}
              controls
              playsInline
              className="w-full max-h-[460px] rounded-[8px] border border-[var(--border)] bg-black"
            />
          ) : (
            <div className="py-12 text-center border border-dashed border-[var(--border)] rounded-lg text-[12.5px] text-[var(--text-muted)]">
              No video recorded for this run.
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
