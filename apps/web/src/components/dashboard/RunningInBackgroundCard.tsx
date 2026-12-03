'use client'

import React, { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { apiClient } from '@/lib/apiClient'
import { useRunSocket } from '@/lib/socket'
import type { Run } from '@/mocks/data/runs.mock'
import { toast } from 'sonner'

interface RunningInBackgroundCardProps {
  runs: Run[]
  onRunCompleted?: () => void
}

function formatElapsedMs(startedAt?: string, nowMs?: number): string {
  if (!startedAt) return '00:00'
  const start = new Date(startedAt).getTime()
  if (Number.isNaN(start)) return '00:00'
  const sec = Math.max(0, Math.floor(((nowMs ?? Date.now()) - start) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function cleanStepTitle(raw?: string): string {
  return (raw || 'Observing page and drafting test checklist...')
    .replace(/^step_\d+:\s*/i, '')
    .trim()
}

export function RunningNowKpiCard({ runs }: { runs: Run[] }) {
  const activeRuns = runs.filter((r) => r.status === 'running' || r.status === 'queued')
  const firstRun = activeRuns[0]
  const { run: liveFirst } = useRunSocket(firstRun?.id || '')
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (activeRuns.length === 0) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [activeRuns.length])

  if (activeRuns.length === 0 || !firstRun) return null

  const run = liveFirst || firstRun
  const budget = ((run as any).budgetState || {}) as { stepsUsed?: number; maxSteps?: number }
  const stepsUsed = typeof budget.stepsUsed === 'number' ? budget.stepsUsed : (run.stepLogs || []).length
  const maxSteps = typeof budget.maxSteps === 'number' && budget.maxSteps > 0 ? budget.maxSteps : 45

  return (
    <Link href={`/runs/${run.id}`} className="group block">
      <Card className="p-4 flex flex-col justify-between h-[105px] border-sky-400/80 hover:border-sky-500 hover:shadow-sm transition-all cursor-pointer">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2 h-2 rounded-full bg-sky-500 animate-pulse shrink-0" />
            <span className="text-[12px] font-semibold text-[var(--text)] truncate">
              Running Now
            </span>
          </div>
          <span className="px-2 py-0.5 rounded-full bg-[#415a77] text-white text-[10px] font-semibold tracking-wider uppercase shrink-0">
            LIVE
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 mt-2">
          <span className="mono-data text-[28px] font-bold text-[var(--text)] leading-none">
            {activeRuns.length}
          </span>
          <span className="mono-data text-[11.5px] font-medium text-[#2563eb] dark:text-sky-400 truncate">
            Step {stepsUsed}/{maxSteps} • {formatElapsedMs(run.startedAt, nowMs)}
          </span>
        </div>
      </Card>
    </Link>
  )
}

function ActiveRunStrip({
  initialRun,
  onRunCompleted,
}: {
  initialRun: Run
  onRunCompleted?: () => void
}) {
  const { run: socketRun, isLive } = useRunSocket(initialRun.id)
  const [stopping, setStopping] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const wasLiveRef = useRef(true)

  const run = socketRun || initialRun
  const active = isLive || run.status === 'running' || run.status === 'queued'

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])

  useEffect(() => {
    if (
      wasLiveRef.current &&
      socketRun &&
      !isLive &&
      socketRun.status !== 'running' &&
      socketRun.status !== 'queued'
    ) {
      wasLiveRef.current = false
      onRunCompleted?.()
    }
  }, [socketRun, isLive, onRunCompleted])

  const budget = ((run as any).budgetState || {}) as { stepsUsed?: number; maxSteps?: number }
  const stepLogs = run.stepLogs || []
  const stepsUsed = typeof budget.stepsUsed === 'number' ? budget.stepsUsed : stepLogs.length
  const maxSteps = typeof budget.maxSteps === 'number' && budget.maxSteps > 0 ? budget.maxSteps : 45
  const pct = Math.min(100, Math.round((stepsUsed / maxSteps) * 100))

  const latestStep = stepLogs.length > 0 ? stepLogs[stepLogs.length - 1] : null
  const statusHint = latestStep
    ? cleanStepTitle(latestStep.action)
    : run.status === 'queued'
      ? 'Queued and waiting for worker...'
      : 'Observing page and drafting test checklist...'

  async function handleStop() {
    if (stopping) return
    setStopping(true)
    try {
      await (apiClient as any).cancelRun(run.id)
      toast.info(`Stopping Run #${run.runNumber}...`)
      onRunCompleted?.()
    } catch (err: any) {
      toast.error('Failed to stop run', { description: err?.message })
    } finally {
      setStopping(false)
    }
  }

  return (
    <div className="rounded-[10px] border border-sky-300/80 dark:border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shadow-none">
      {/* Left: Live dot + #run + title + current activity */}
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <span className="w-2 h-2 rounded-full bg-sky-500 animate-pulse shrink-0" />
        <span className="mono-data text-[12px] font-semibold text-[#2563eb] dark:text-sky-400 shrink-0">
          #{run.runNumber}
        </span>
        <span className="text-[13px] font-semibold text-[var(--text)] shrink-0 max-w-[220px] truncate">
          {run.taskTitle || run.taskId}
        </span>
        {run.websiteName && (
          <span className="px-2 py-0.5 rounded-[5px] bg-[var(--primary-tint)] text-[var(--primary)] text-[11.5px] font-medium shrink-0">
            {run.websiteName}
          </span>
        )}
        <span className="text-[12.5px] text-[var(--text-muted)] truncate min-w-0">
          — {statusHint}
        </span>
      </div>

      {/* Right: Progress bar + step count + duration + Inspect Live + Stop */}
      <div className="flex items-center gap-3 shrink-0 ml-auto">
        <div className="hidden md:flex items-center gap-2.5">
          <div className="w-20 h-1.5 rounded-full bg-[#d1ddee] dark:bg-[var(--track-bg)] overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#415a77] to-[#2563eb] transition-all duration-300"
              style={{ width: `${Math.max(6, pct)}%` }}
            />
          </div>
          <span className="mono-data text-[12px] font-medium text-[var(--text)]">
            {stepsUsed}/{maxSteps}
          </span>
          <span className="mono-data text-[12px] text-[var(--text-muted)]">
            {formatElapsedMs(run.startedAt, nowMs)}
          </span>
        </div>

        <Button variant="primary" size="sm" asChild className="h-8 px-3 text-[12px] whitespace-nowrap">
          <Link href={`/runs/${run.id}`}>Inspect Live</Link>
        </Button>

        <Button
          type="button"
          variant="danger"
          size="sm"
          disabled={stopping}
          onClick={handleStop}
          className="h-8 px-3 text-[12px] whitespace-nowrap"
        >
          {stopping ? 'Stopping...' : 'Stop'}
        </Button>
      </div>
    </div>
  )
}

export function RunningInBackgroundCard({
  runs,
  onRunCompleted,
}: RunningInBackgroundCardProps) {
  const activeRuns = runs.filter((r) => r.status === 'running' || r.status === 'queued')
  if (activeRuns.length === 0) return null

  return (
    <div className="space-y-2">
      {activeRuns.map((run) => (
        <ActiveRunStrip
          key={run.id}
          initialRun={run}
          onRunCompleted={onRunCompleted}
        />
      ))}
    </div>
  )
}
