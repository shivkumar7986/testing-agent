'use client'

import React, { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Play, Sparkles, CheckCircle2, Loader2, X } from 'lucide-react'
import { apiClient } from '@/lib/apiClient'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import type { PaginationMeta } from '@/lib/pagination'
import { formatStepDetails } from '@/lib/format'
import type { Task } from '@/mocks/data/tasks.mock'
import type { Run } from '@/mocks/data/runs.mock'
import type { TestPlan } from '@/mocks/data/plans.mock'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

const STAGE_LABEL: Record<string, string> = {
  queued: 'Queued…',
  inspecting: 'Inspecting live DOM…',
  generating: 'Compiling test plan…',
  verifying: 'Verifying selectors…',
  saving: 'Saving plan…',
}

export default function TaskDetailPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const [task, setTask] = useState<Task | null>(null)
  const [plans, setPlans] = useState<TestPlan[]>([])
  const [loading, setLoading] = useState(true)
  const [editingPrompt, setEditingPrompt] = useState(false)
  const [draftPrompt, setDraftPrompt] = useState('')
  const [savingPrompt, setSavingPrompt] = useState(false)
  const [busyPlanId, setBusyPlanId] = useState<string | null>(null)
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null)
  const [generatingStage, setGeneratingStage] = useState<string | null>(null)
  const [runningAutonomous, setRunningAutonomous] = useState(false)
  const [runsPage, setRunsPage] = useState(1)
  const [runsLimit, setRunsLimit] = useState(10)
  const [taskRuns, setTaskRuns] = useState<Run[]>([])
  const [runsMeta, setRunsMeta] = useState<PaginationMeta>({ total: 0, page: 1, limit: 10, totalPages: 1 })
  const [runsLoading, setRunsLoading] = useState(false)
  const genAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!task?.id || task.mode !== 'autonomous') return
    let cancelled = false
    setRunsLoading(true)
    apiClient
      .getRunsPaginated({ taskId: task.id, page: runsPage, limit: runsLimit })
      .then((res) => {
        if (cancelled) return
        setTaskRuns(res.items)
        setRunsMeta(res.meta)
        if (res.meta.page !== runsPage) setRunsPage(res.meta.page)
      })
      .finally(() => {
        if (!cancelled) setRunsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [task?.id, task?.mode, runsPage, runsLimit, runningAutonomous])

  useEffect(() => {
    loadData()

    function handleUpdate() {
      loadData()
    }
    window.addEventListener('testing_agent_plans_changed', handleUpdate)
    window.addEventListener('testing_agent_tasks_changed', handleUpdate)
    return () => {
      window.removeEventListener('testing_agent_plans_changed', handleUpdate)
      window.removeEventListener('testing_agent_tasks_changed', handleUpdate)
    }
  }, [params.id])

  async function loadData() {
    setLoading(true)
    const t = await apiClient.getTaskById(params.id)
    if (t) {
      setTask(t)
      const allPlans = await apiClient.getPlans()
      const taskPlans = allPlans
        .filter((p) => p.taskId === params.id || (t.currentPlanId && p.id === t.currentPlanId))
        .sort((a, b) => b.version - a.version)
      setPlans(taskPlans)
    }
    setLoading(false)
  }

  async function handleApprovePlan(planId: string) {
    setBusyPlanId(planId)
    try {
      await apiClient.approvePlan(planId)
      toast.success('Plan approved')
      await loadData()
    } catch (err: any) {
      toast.error(err?.message || 'Failed to approve plan')
    } finally {
      setBusyPlanId(null)
    }
  }

  async function handleRunPlan(planId: string) {
    setBusyPlanId(planId)
    try {
      const newRun = await apiClient.triggerRun(planId)
      toast.success('Test execution initiated!')
      router.push(`/runs/${newRun.id}`)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to trigger run')
    } finally {
      setBusyPlanId(null)
    }
  }

  async function handleGeneratePlan(opts?: { mode?: 'regenerate'; planId?: string }) {
    if (!task || generatingStage) return
    const controller = new AbortController()
    genAbortRef.current = controller
    setGeneratingStage('queued')
    try {
      const client = apiClient as any
      const newPlan =
        opts?.mode === 'regenerate' && opts.planId && typeof client.regeneratePlan === 'function'
          ? await client.regeneratePlan(opts.planId, undefined, {
              signal: controller.signal,
              onStage: (s: string) => setGeneratingStage(s),
            })
          : await client.generatePlan(task.id, undefined, {
              signal: controller.signal,
              onStage: (s: string) => setGeneratingStage(s),
            })
      toast.success(`Plan v${newPlan.version} generated!`)
      setSelectedPlanId(newPlan.id)
      await loadData()
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        toast.error('Failed to generate plan', {
          description: err?.message || 'Unexpected error',
        })
      }
    } finally {
      genAbortRef.current = null
      setGeneratingStage(null)
    }
  }

  async function handleRunAutonomous() {
    if (!task || runningAutonomous) return
    setRunningAutonomous(true)
    try {
      const cfg = (task.autonomousConfig as any) || {}
      const newRun = await apiClient.triggerAutonomousRun(task.id, {
        goal: task.prompt || task.instruction || task.title,
        ...(cfg.startPath ? { startUrl: cfg.startPath } : {}),
        ...(cfg.budget?.maxSteps ? { maxSteps: cfg.budget.maxSteps } : {}),
        ...(cfg.recordVideo !== undefined ? { recordVideo: Boolean(cfg.recordVideo) } : {}),
      })
      toast.success('Autonomous agent run started!')
      router.push(`/runs/${newRun.id}`)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to start autonomous run')
    } finally {
      setRunningAutonomous(false)
    }
  }

  async function handleDeletePlan(planId: string) {
    setBusyPlanId(planId)
    try {
      await apiClient.deletePlan(planId)
      toast.success('Plan deleted')
      if (selectedPlanId === planId) setSelectedPlanId(null)
      await loadData()
    } catch (err: any) {
      toast.error(err?.message || 'Failed to delete plan')
    } finally {
      setBusyPlanId(null)
    }
  }

  if (loading) {
    return (
      <div className="space-y-5 animate-pulse">
        <div className="h-10 bg-[var(--surface-elevated)] rounded-lg w-1/3" />
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 space-y-5">
            <div className="h-44 bg-[var(--surface-elevated)] rounded-xl" />
            <div className="h-56 bg-[var(--surface-elevated)] rounded-xl" />
          </div>
          <div className="lg:col-span-1">
            <div className="h-64 bg-[var(--surface-elevated)] rounded-xl" />
          </div>
        </div>
      </div>
    )
  }

  if (!task) {
    return (
      <div className="py-16 text-center text-[var(--text-muted)]">
        Task not found.{' '}
        <Link href="/tasks" className="text-[var(--primary)] underline ml-1">
          Return to Tasks
        </Link>
      </div>
    )
  }

  const promptText = task.prompt || task.instruction || 'No instructions provided.'
  const approvedPlan = plans.find((p) => p.status === 'approved')
  const selectedPlan =
    plans.find((p) => p.id === selectedPlanId) || approvedPlan || plans[0] || null

  return (
    <div className="space-y-6 animate-enter">
      {/* Top Header: Task Title + 1-Click Generate Plan or Run Autonomous */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <h1 className="text-[22px] font-bold text-[var(--text)] tracking-tight">
            {task.title}
          </h1>
          {task.mode === 'autonomous' && (
            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30">
              Autonomous Agent
            </span>
          )}
        </div>

        {task.mode === 'autonomous' ? (
          <Button
            variant="primary"
            size="sm"
            disabled={runningAutonomous}
            onClick={handleRunAutonomous}
            className="gap-1.5 self-start sm:self-auto"
          >
            {runningAutonomous ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            {runningAutonomous ? 'Starting…' : 'Run Autonomous Test'}
          </Button>
        ) : generatingStage ? (
          <div className="flex items-center gap-2 self-start sm:self-auto">
            <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--primary)]" />
              {STAGE_LABEL[generatingStage] || 'Generating…'}
            </span>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => genAbortRef.current?.abort()}
              className="gap-1"
            >
              <X className="h-3.5 w-3.5" /> Cancel
            </Button>
          </div>
        ) : plans.length === 0 ? (
          <Button
            variant="primary"
            size="sm"
            onClick={() => handleGeneratePlan()}
            className="gap-1.5 self-start sm:self-auto"
          >
            <Sparkles className="h-3.5 w-3.5" /> Generate plan
          </Button>
        ) : null}
      </div>

      {/* Card 1: Full-width Goal / Instructions */}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-none">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold text-[var(--text)]">
            {task.mode === 'autonomous' ? 'Goal / What to Test' : 'Instructions'}
          </h2>
          {!editingPrompt && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 px-2.5 text-[12px]"
              onClick={() => {
                setDraftPrompt(promptText)
                setEditingPrompt(true)
              }}
            >
              Edit
            </Button>
          )}
        </div>

        {editingPrompt ? (
          <div className="mt-3 space-y-2.5">
            <textarea
              value={draftPrompt}
              onChange={(e) => setDraftPrompt(e.target.value)}
              rows={5}
              className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-3 text-[13px] text-[var(--text)] focus:outline-none focus:border-[var(--primary)]"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={savingPrompt}
                onClick={() => setEditingPrompt(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={savingPrompt || draftPrompt.trim().length < 5}
                onClick={async () => {
                  if (!task) return
                  setSavingPrompt(true)
                  try {
                    const updated = await apiClient.updateTask(task.id, {
                      prompt: draftPrompt.trim(),
                      instruction: draftPrompt.trim(),
                    })
                    setTask((prev) =>
                      prev
                        ? {
                            ...prev,
                            ...(updated || {}),
                            prompt: draftPrompt.trim(),
                            instruction: draftPrompt.trim(),
                          }
                        : prev
                    )
                    setEditingPrompt(false)
                    toast.success('Instructions updated')
                  } catch (err: any) {
                    toast.error('Failed to update instructions', { description: err?.message })
                  } finally {
                    setSavingPrompt(false)
                  }
                }}
              >
                {savingPrompt ? 'Saving...' : 'Save'}
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-[13px] text-[var(--text)] leading-relaxed mt-3 whitespace-pre-wrap">
            {promptText}
          </p>
        )}
      </div>

      {/* Autonomous Mode: Full-width Autonomous Runs Table */}
      {task.mode === 'autonomous' ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          <div className="px-6 py-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-[14px] font-semibold text-[var(--text)]">
              Autonomous Runs ({runsMeta.total || ((task as any).runs || []).length})
            </h2>
            <TableRowsSelect
              limit={runsLimit}
              pageSizeOptions={[5, 10, 20]}
              loading={runsLoading}
              onLimitChange={(nextLimit) => {
                setRunsLimit(nextLimit)
                setRunsPage(1)
              }}
            />
          </div>
          {taskRuns.length > 0 ? (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] table-fixed text-[13px]">
                  <thead>
                    <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                      <th className="text-left py-3 px-6 font-semibold w-28">Run</th>
                      <th className="text-left py-3 px-4 font-semibold">Status</th>
                      <th className="text-left py-3 px-4 font-semibold">Outcome</th>
                      <th className="text-left py-3 px-4 font-semibold">Duration</th>
                      <th className="text-right py-3 px-6 font-semibold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {taskRuns.map((r: any) => {
                      const pill =
                        r.status === 'passed'
                          ? 'bg-emerald-500/15 text-emerald-500'
                          : r.status === 'running' || r.status === 'queued'
                            ? 'bg-sky-500/15 text-sky-500'
                            : 'bg-rose-500/15 text-rose-500'
                      return (
                        <tr key={r.id} className="hover:bg-[var(--hover-row)] transition-colors">
                          <td className="py-3.5 px-6 font-mono font-semibold text-[var(--text)]">
                            Run #{r.runNumber}
                          </td>
                          <td className="py-3.5 px-4">
                            <span className={`px-2 py-0.5 rounded text-[11px] font-semibold capitalize ${pill}`}>
                              {r.status}
                            </span>
                          </td>
                          <td className="py-3.5 px-4 font-mono text-[12px] text-[var(--text-muted)]">
                            {r.terminationReason || '—'}
                          </td>
                          <td className="py-3.5 px-4 font-mono text-[12px] text-[var(--text-muted)]">
                            {r.durationMs ? `${(r.durationMs / 1000).toFixed(1)}s` : 'In progress'}
                          </td>
                          <td className="py-3.5 px-6 text-right">
                            <div className="inline-flex items-center justify-end gap-2">
                              <Button variant="secondary" size="sm" asChild className="min-w-[88px] whitespace-nowrap">
                                <Link href={`/runs/${r.id}`}>Open Run</Link>
                              </Button>
                              {r.finishedAt && (
                                <Button variant="secondary" size="sm" asChild className="min-w-[88px] whitespace-nowrap">
                                  <Link href={`/reports/${r.id}`}>Report</Link>
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <Pagination
                page={runsMeta.page}
                limit={runsMeta.limit}
                total={runsMeta.total}
                totalPages={runsMeta.totalPages}
                loading={runsLoading}
                pageSizeOptions={[5, 10, 20]}
                onPageChange={setRunsPage}
              />
            </>
          ) : (
            <div className="m-5 text-center py-8 border border-dashed border-[var(--border)] rounded-lg">
              <p className="text-[13px] text-[var(--text-muted)] font-medium">
                No autonomous runs executed yet.
              </p>
              <Button
                variant="primary"
                size="sm"
                disabled={runningAutonomous}
                onClick={handleRunAutonomous}
                className="mt-3.5 gap-1.5"
              >
                <Play className="h-3.5 w-3.5" /> Run Autonomous Test
              </Button>
            </div>
          )}
        </div>
      ) : (
      /* Planned Mode: Equal 50/50 Width for Plans & Plan Steps */
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Left Column: Plans */}
        <div className="space-y-5">
          {/* Card 2: Plans (Planned mode only) */}
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-none">
            <div className="flex items-center justify-between mb-3.5">
              <div className="flex items-center gap-2">
                <h2 className="text-[14px] font-semibold text-[var(--text)]">
                  Plans
                </h2>
                <span className="text-[12px] text-[var(--text-muted)] font-mono">({plans.length})</span>
              </div>
              {plans.length > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={Boolean(generatingStage)}
                  onClick={() => handleGeneratePlan()}
                >
                  + New plan
                </Button>
              )}
            </div>

            {plans.length > 0 ? (
              <div className="space-y-3">
                {plans.map((p) => {
                  const isApproved = p.status === 'approved'
                  const isSupersededOrLocked = p.status === 'superseded' || p.status === 'rejected'
                  const isSelected = selectedPlan?.id === p.id
                  const totalSteps =
                    p.cases?.reduce((acc, c) => acc + (c.steps?.length || 0), 0) || 0
                  const isBusy = busyPlanId === p.id

                  return (
                    <div
                      key={p.id}
                      onClick={() => setSelectedPlanId(p.id)}
                      className={cn(
                        'rounded-lg border p-3.5 transition-colors cursor-pointer',
                        isSelected
                          ? 'border-[var(--primary)] bg-[var(--primary-tint)]/30'
                          : 'border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)]'
                      )}
                    >
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <div className="flex items-center gap-2.5 flex-wrap">
                          <span className="font-mono font-bold text-[11px] text-[var(--text)] px-1.5 py-0.5 border border-[var(--border)] rounded bg-[var(--hover-subtle)]">
                            v{p.version}
                          </span>
                          <span
                            className={cn(
                              'text-[12px] font-medium flex items-center gap-1',
                              isApproved
                                ? 'text-[var(--success)]'
                                : p.status === 'rejected'
                                ? 'text-[var(--danger)]'
                                : p.status === 'superseded'
                                ? 'text-[var(--text-muted)]'
                                : 'text-amber-500'
                            )}
                          >
                            {isApproved
                              ? '✓ Approved'
                              : p.status === 'rejected'
                              ? '✕ Rejected'
                              : p.status === 'superseded'
                              ? 'Superseded'
                              : 'In review'}
                          </span>
                          <span className="text-[12px] text-[var(--text-muted)]">
                            {p.cases?.length || 0} cases · {totalSteps} steps
                          </span>
                        </div>

                        <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                          {isSupersededOrLocked ? (
                            <Button
                              variant="danger"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => handleDeletePlan(p.id)}
                            >
                              Delete
                            </Button>
                          ) : (
                            <>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={isBusy || Boolean(generatingStage)}
                                onClick={() =>
                                  handleGeneratePlan({ mode: 'regenerate', planId: p.id })
                                }
                              >
                                Regenerate
                              </Button>
                              {!isApproved && (
                                <>
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => handleApprovePlan(p.id)}
                                  >
                                    Approve plan
                                  </Button>
                                  <Button
                                    variant="danger"
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => handleDeletePlan(p.id)}
                                  >
                                    Delete
                                  </Button>
                                </>
                              )}
                              {isApproved && (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => handleRunPlan(p.id)}
                                  className="gap-1.5"
                                >
                                  <Play className="h-3 w-3 fill-current" /> Run plan
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="text-center py-8 border border-dashed border-[var(--border)] rounded-lg">
                <p className="text-[13px] text-[var(--text-muted)] font-medium">
                  No test plans generated yet for this task.
                </p>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={Boolean(generatingStage)}
                  onClick={() => handleGeneratePlan()}
                  className="mt-3.5 gap-1.5"
                >
                  <Sparkles className="h-3.5 w-3.5" /> Generate First Plan
                </Button>
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Selected Plan Steps */}
        <div className="lg:col-span-1 space-y-5">
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-none">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-[14px] font-semibold text-[var(--text)]">
                {selectedPlan?.status === 'approved' ? 'Approved Plan' : 'Plan Steps'}
              </h2>
              {selectedPlan && (
                <span
                  className={cn(
                    'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium',
                    selectedPlan.status === 'approved'
                      ? 'bg-[#DCFCE7] text-[#16A34A] dark:bg-emerald-950/40 dark:text-emerald-400'
                      : selectedPlan.status === 'rejected'
                      ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400'
                      : 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400'
                  )}
                >
                  {selectedPlan.status === 'approved' && <CheckCircle2 className="h-3 w-3" />}
                  v{selectedPlan.version}
                </span>
              )}
            </div>

            {selectedPlan ? (
              <div className="space-y-4">
                <div className="space-y-2">
                  <p className="text-[13px] text-[var(--text)] leading-relaxed">
                    {selectedPlan.summary || `Test plan v${selectedPlan.version}`}
                  </p>
                  <p className="text-[12px] text-[var(--text-muted)] mono-data">
                    {selectedPlan.cases?.length || 0} cases ·{' '}
                    {selectedPlan.cases?.reduce((acc, c) => acc + (c.steps?.length || 0), 0) || 0} steps
                  </p>
                </div>

                {selectedPlan.cases?.length > 0 && (
                  <div className="space-y-3 border-t border-[var(--border)] pt-3 max-h-[420px] overflow-y-auto pr-1">
                    {selectedPlan.cases.map((c, idx) => (
                      <div key={c.id || idx} className="space-y-1.5">
                        <div className="text-[12px] font-semibold text-[var(--text)] flex items-center justify-between gap-2">
                          <span className="truncate">
                            {idx + 1}. {c.title}
                          </span>
                          <span className="text-[11px] mono-data text-[var(--text-muted)] shrink-0">
                            {c.steps?.length || 0} steps
                          </span>
                        </div>
                        <div className="space-y-2 pl-2.5 border-l border-[var(--border)]">
                          {(c.steps || []).map((s: any, sIdx: number) => {
                            const info = formatStepDetails(s)
                            return (
                              <div
                                key={s.id || sIdx}
                                className="rounded-lg border border-[var(--border)] bg-[var(--bg)]/60 p-2.5 space-y-1"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="mono-data text-[11px] text-[var(--text-muted)] shrink-0">
                                      {idx + 1}.{sIdx + 1}
                                    </span>
                                    <span className="text-[12.5px] font-medium text-[var(--text)] leading-snug truncate">
                                      {s.action || s.title}
                                    </span>
                                  </div>
                                  <span
                                    className={cn(
                                      'text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded shrink-0',
                                      info.opTone
                                    )}
                                  >
                                    {info.opLabel}
                                  </span>
                                </div>
                                {info.actionText && (
                                  <p className="text-[11.5px] text-[var(--text-muted)] leading-snug">
                                    <span className="font-medium text-[var(--text)]/80">Action:</span>{' '}
                                    {info.actionText}
                                  </p>
                                )}
                                {info.expectText && (
                                  <p className="text-[11.5px] text-[var(--text-muted)] leading-snug">
                                    <span className="font-medium text-[var(--text)]/80">Verify:</span>{' '}
                                    {info.expectText}
                                  </p>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="pt-2 border-t border-[var(--border)]">
                  {selectedPlan.status === 'approved' ? (
                    <Button
                      variant="primary"
                      size="sm"
                      className="w-full gap-1.5"
                      disabled={busyPlanId === selectedPlan.id}
                      onClick={() => handleRunPlan(selectedPlan.id)}
                    >
                      <Play className="h-3.5 w-3.5 fill-current" /> Run plan
                    </Button>
                  ) : selectedPlan.status !== 'rejected' ? (
                    <Button
                      variant="primary"
                      size="sm"
                      className="w-full"
                      disabled={busyPlanId === selectedPlan.id}
                      onClick={() => handleApprovePlan(selectedPlan.id)}
                    >
                      Approve plan
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="text-center py-8 border border-dashed border-[var(--border)] rounded-lg px-3">
                <p className="text-[13px] text-[var(--text-muted)] font-medium">
                  No plan selected
                </p>
                <p className="text-[12px] text-[var(--text-muted)] mt-1">
                  Generate a plan version to view its test steps here.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
      )}
    </div>
  )
}
