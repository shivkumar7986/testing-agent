'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Play, RefreshCw, XCircle, Terminal, Radio } from 'lucide-react'
import { PageHeader } from '@/components/layout/PageHeader'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { StatusBadge, type StatusValue } from '@/components/domain/StatusBadge'
import { Timeline } from '@/components/domain/Timeline'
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
                <img
                  src={liveFrame}
                  alt="Live Chromium execution"
                  className="w-full max-h-[420px] object-contain rounded-[8px] border border-[var(--border)] bg-black"
                />
              ) : (
                <div className="h-48 rounded-[8px] border border-[var(--border)] bg-[var(--bg)] flex items-center justify-center text-[12px] text-[var(--text-muted)]">
                  Connecting to live Chromium stream...
                </div>
              )
            ) : fullVideoUrl ? (
              <video
                src={fullVideoUrl}
                controls
                playsInline
                className="w-full max-h-[460px] rounded-[8px] border border-[var(--border)] bg-black"
              />
            ) : null}
          </Card>
        )
      })()}

      {/* Split Run View: Timeline (Left 4 cols) & Step Table (Right 8 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-4">
          <Card>
            <div className="text-[12px] font-semibold text-[var(--text)] uppercase tracking-wider mb-4 flex items-center justify-between">
              <span>Chronological Timeline</span>
              <span className="mono-data text-[11px] text-[var(--text-muted)]">{run.stepLogs.length} events</span>
            </div>
            <Timeline
              logs={run.stepLogs}
              selectedLogId={selectedLog?.id}
              onSelectLog={setSelectedLog}
            />
          </Card>
        </div>

        <div className="lg:col-span-8">
          <Card className="p-0 overflow-hidden">
            <div className="p-4 border-b border-[var(--border)] flex items-center justify-between">
              <span className="text-[12px] font-semibold text-[var(--text)] uppercase tracking-wider">
                Step Execution Matrix
              </span>
              <span className="text-[12px] text-[var(--text-muted)]">
                Click any step to inspect request/response payloads
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[11px] text-[var(--text-muted)] uppercase tracking-wider">
                    <th className="text-left py-3 px-4 w-12">#</th>
                    <th className="text-left py-3 px-4">Status</th>
                    <th className="text-left py-3 px-4">Test Step Action</th>
                    <th className="text-left py-3 px-4">Validation Type</th>
                    <th className="text-right py-3 px-4">Duration</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {run.stepLogs.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-[var(--text-muted)]">
                        No step events recorded yet.
                      </td>
                    </tr>
                  ) : (
                    run.stepLogs.map((log, idx) => (
                      <tr
                        key={log.id}
                        onClick={() => setSelectedLog(log)}
                        className={`cursor-pointer transition-colors ${
                          selectedLog?.id === log.id
                            ? 'bg-[var(--surface-elevated)]'
                            : 'hover:bg-[var(--hover-row)]'
                        }`}
                      >
                        <td className="py-3 px-4 mono-data text-[12px] text-[var(--text-muted)]">
                          {idx + 1}
                        </td>
                        <td className="py-3 px-4">
                          <StatusBadge status={log.status as StatusValue} />
                        </td>
                        <td className="py-3 px-4 font-medium text-[var(--text)]">
                          {log.action}
                        </td>
                        <td className="py-3 px-4">
                          <span className="inline-block px-2 py-0.5 rounded text-[11px] font-mono bg-[var(--surface-elevated)] text-[var(--text-muted)] border border-[var(--border)]">
                            {log.validationType}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right mono-data text-[var(--text-muted)]">
                          {formatDuration(log.durationMs)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      </div>

      {/* Diagnostics Drawer */}
      <StepLogDrawer
        log={selectedLog}
        onClose={() => setSelectedLog(null)}
        onAddNote={handleAddNote}
      />
    </div>
  )
}
