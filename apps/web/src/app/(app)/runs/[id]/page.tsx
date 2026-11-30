'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Play, RefreshCw, XCircle, Terminal, Radio } from 'lucide-react'
import { PageHeader } from '@/components/layout/PageHeader'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { StatusBadge, type StatusValue } from '@/components/domain/StatusBadge'
import { StepLogDrawer } from '@/components/domain/StepLogDrawer'
import { useRunSocket } from '@/lib/socket'
import { apiClient } from "@/lib/apiClient"
import { mockSocket } from '@/mocks/mockSocket'
import type { StepLog } from '@/mocks/data/runs.mock'
import { formatDuration } from '@/lib/format'
import { toast } from 'sonner'

export default function RunPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const { run, isLive, setRun, liveFrame } = useRunSocket(params.id)
  const [selectedLog, setSelectedLog] = useState<StepLog | null>(null)

  // Start simulation only in mock mode
  useEffect(() => {
    if (
      process.env.NEXT_PUBLIC_USE_MOCKS !== 'false' &&
      run &&
      run.status === 'running' &&
      run.stepLogs.length === 0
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
  const totalSteps = run.stepLogs.length || 1
  const progressPercent = Math.min(100, Math.round((passedSteps / totalSteps) * 100))

  async function handleRerun() {
    try {
      const newRun = await apiClient.triggerRun(run!.planId)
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

  function handleAddNote(note: string) {
    if (!selectedLog) return
    apiClient.addQaNoteToStepLog(run!.id, selectedLog.id, note, 'QA Engineer').then((updated) => {
      setRun({ ...updated })
      const found = updated.stepLogs.find((l) => l.id === selectedLog.id)
      if (found) setSelectedLog(found)
      toast.success('Audit note saved')
    })
  }

  return (
    <div className="animate-enter space-y-6">
      <PageHeader
        title={`Run #${run.runNumber} — ${run.taskTitle || run.taskId}`}
        description={`Target Website: ${run.websiteName || 'Target'} (${(run.environment || 'dev').toUpperCase()})`}
        action={
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" asChild>
              <Link href={`/tasks/${run.taskId}`}>
                <ArrowLeft className="h-4 w-4" /> Back to Task
              </Link>
            </Button>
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

      {/* Progress & Live Badge Bar */}
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 text-[13px]">
          <div className="flex items-center gap-3">
            <StatusBadge status={run.status as StatusValue} />
            {isLive && (
              <span className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--info-tint)] text-[var(--info)] text-[11px] font-semibold mono-data uppercase tracking-wider">
                <Radio className="h-3 w-3 animate-ai-pulse" /> Live Execution
              </span>
            )}
            <span className="mono-data text-[var(--text-muted)]">
              Duration: <b className="text-[var(--text)]">{formatDuration(run.durationMs)}</b>
            </span>
          </div>

          <div className="flex items-center gap-4 mono-data text-[12px] text-[var(--text-muted)]">
            <span>Passed: <b className="text-[var(--success)]">{passedSteps}</b></span>
            <span>Failed: <b className="text-[var(--danger)]">{failedSteps}</b></span>
            <span>Pass Rate: <b className="text-[var(--text)]">{run.status === 'running' ? `${progressPercent}%` : `${run.passRate}%`}</b></span>
          </div>
        </div>

        {/* Progress track */}
        <div className="w-full h-1.5 bg-[var(--track-bg)] rounded-full overflow-hidden">
          <div
            className="h-full bg-[var(--success)] transition-all duration-300"
            style={{ width: `${run.status === 'running' ? progressPercent : run.passRate}%` }}
          />
        </div>
      </Card>

      {/* Separate Setup / Configuration Error Notice (not a target website bug) */}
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

      {/* Live Chromium View (while running) or Recorded Video Replay (after completion) */}
      {(isLive || (run as any).videoUrl) && (() => {
        const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1'
        const rawVideoUrl = (run as any).videoUrl as string | undefined
        const fullVideoUrl = rawVideoUrl
          ? rawVideoUrl.startsWith('http')
            ? rawVideoUrl
            : `${apiBase}${rawVideoUrl}`
          : null
        return (
          <Card className="p-4">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <span className="text-[12px] font-semibold text-[var(--text)] uppercase tracking-wider">
                  {isLive ? 'Live Chromium Execution' : 'Recorded Execution Video'}
                </span>
                {isLive && (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/15 text-rose-400 border border-rose-500/30">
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
                <div className="w-full max-w-[540px]">
                  <img
                    src={liveFrame}
                    alt="Live Chromium execution"
                    className="w-full max-h-[300px] object-contain rounded-[8px] border border-[var(--border)] bg-black"
                  />
                </div>
              ) : (
                <div className="w-full max-w-[540px] h-44 rounded-[8px] border border-[var(--border)] bg-[var(--bg)] flex items-center justify-center text-[12px] text-[var(--text-muted)]">
                  Connecting to live Chromium stream...
                </div>
              )
            ) : fullVideoUrl ? (
              <div className="w-full max-w-[540px]">
                <video
                  src={fullVideoUrl}
                  controls
                  playsInline
                  className="w-full max-h-[300px] rounded-[8px] border border-[var(--border)] bg-black"
                />
              </div>
            ) : null}
          </Card>
        )
      })()}

      {/* Test Steps Grouped by Test Case */}
      <Card className="p-0 overflow-hidden">
        <div className="px-4 py-3.5 border-b border-[var(--border)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-[var(--text)]">
              Test Steps
            </span>
            <span className="text-[12px] text-[var(--text-muted)]">
              ({run.stepLogs.length})
            </span>
          </div>
          <span className="text-[12px] text-[var(--text-muted)]">
            Click any step for details
          </span>
        </div>

        {run.stepLogs.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-[var(--text-muted)]">
            No step events recorded yet.
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)]">
            {(() => {
              const groups: Array<{ key: string; title: string; expectedOutcome?: string | null; logs: StepLog[] }> = []
              const map = new Map<string, { key: string; title: string; expectedOutcome?: string | null; logs: StepLog[] }>()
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
                  <div key={group.key}>
                    {/* Group Header */}
                    <div className="px-4 py-2.5 bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-[13px] font-semibold text-[var(--text)] truncate">
                          {gIdx + 1}. {group.title}
                        </span>
                        <div className="flex items-center gap-2 text-[12px] text-[var(--text-muted)] shrink-0 mono-data">
                          <span>{group.logs.length} {group.logs.length === 1 ? 'step' : 'steps'}</span>
                          <span>·</span>
                          <span className={groupFailed > 0 ? 'text-[var(--danger)] font-medium' : 'text-[var(--success)] font-medium'}>
                            {groupPassed}/{group.logs.length} passed
                          </span>
                        </div>
                      </div>
                      {groupFailed === 0 && groupPassed === group.logs.length && group.expectedOutcome && (
                        <p className="text-[12px] text-[var(--success)]">
                          ✓ {group.expectedOutcome}
                        </p>
                      )}
                    </div>

                    {/* Group Steps */}
                    <div className="overflow-x-auto">
                      <table className="w-full text-[13px]">
                        <tbody className="divide-y divide-[var(--border)]/60">
                          {group.logs.map((log, sIdx) => {
                            const cleanAction = (log.action || '').replace(
                              /\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i,
                              ''
                            )
                            const stepError = log.errorMessage || (log as any).error
                            const verifiedSummary = (log as any).verifiedSummary as string | undefined
                            return (
                              <tr
                                key={log.id}
                                onClick={() => setSelectedLog(log)}
                                className={`cursor-pointer transition-colors ${
                                  selectedLog?.id === log.id
                                    ? 'bg-[var(--surface-elevated)]'
                                    : 'hover:bg-[var(--hover-row)]'
                                }`}
                              >
                                <td className="py-2.5 px-4 mono-data text-[12px] text-[var(--text-muted)] w-14 align-top">
                                  {gIdx + 1}.{sIdx + 1}
                                </td>
                                <td className="py-2.5 px-4 w-32 align-top">
                                  <StatusBadge status={log.status as StatusValue} />
                                </td>
                                <td className="py-2.5 px-4">
                                  <div className="font-medium text-[var(--text)]">
                                    {cleanAction}
                                  </div>
                                  {log.status === 'passed' && verifiedSummary && (
                                    <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                                      ✓ {verifiedSummary}
                                    </p>
                                  )}
                                  {log.status === 'failed' && stepError && (
                                    <p
                                      className={`mt-1 text-[12px] line-clamp-2 ${
                                        (log as any).failureSource === 'config_or_tool'
                                          ? 'text-amber-700 dark:text-amber-300'
                                          : 'text-[var(--danger)]'
                                      }`}
                                    >
                                      {(log as any).failureSource === 'config_or_tool'
                                        ? `Setup / Config: ${stepError}`
                                        : `Website Issue: ${stepError}`}
                                    </p>
                                  )}
                                </td>
                                <td className="py-2.5 px-4 text-right mono-data text-[var(--text-muted)] w-28 align-top">
                                  {formatDuration(log.durationMs)}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )
              })
            })()}
          </div>
        )}
      </Card>

      {/* Diagnostics Drawer */}
      <StepLogDrawer
        log={selectedLog}
        onClose={() => setSelectedLog(null)}
        onAddNote={handleAddNote}
      />
    </div>
  )
}
