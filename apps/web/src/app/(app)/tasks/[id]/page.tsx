'use client'

// Task detail view displaying instructions, autonomous run history, and tracked issues panel.
// Main entry point: TaskDetailPage.
import React, { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Loader2, Play } from 'lucide-react'
import type { TrackedIssueDto } from '@testing-agent/shared'
import { apiClient, fetchIssueTaskDraft } from '@/lib/apiClient'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import { IssuesListPanel } from '@/components/domain/IssuesListPanel'
import type { PaginationMeta } from '@/lib/pagination'
import type { Task } from '@/mocks/data/tasks.mock'
import type { Run } from '@/mocks/data/runs.mock'
import { useUIStore } from '@/stores/ui.store'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'

function formatTerminationReason(reason?: string | null, status?: string): string {
  if (!reason) return '—'
  switch (reason) {
    case 'goal_complete':
      return status === 'passed' ? 'Completed' : 'Finished (incomplete checks)'
    case 'finished_with_open_items':
      return 'Finished (incomplete checks)'
    case 'blocked_by_site_error':
      return 'Site server error'
    case 'llm_failure':
      return 'AI response error'
    case 'budget_steps':
      return 'Step limit reached'
    case 'budget_time':
      return 'Time limit reached'
    case 'stuck':
      return 'Stopped (no progress)'
    case 'auth_lost':
      return 'Session expired'
    case 'cancelled':
      return 'Stopped by user'
    default:
      return reason.replace(/_/g, ' ')
  }
}

export default function TaskDetailPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const openFormDrawer = useUIStore((s) => s.openFormDrawer)
  const [task, setTask] = useState<Task | null>(null)
  const [loading, setLoading] = useState(true)
  const [editingPrompt, setEditingPrompt] = useState(false)
  const [draftPrompt, setDraftPrompt] = useState('')
  const [savingPrompt, setSavingPrompt] = useState(false)
  const [running, setRunning] = useState(false)
  const [creatingIssueId, setCreatingIssueId] = useState<string | null>(null)
  const [runsPage, setRunsPage] = useState(1)
  const [runsLimit, setRunsLimit] = useState(10)
  const [taskRuns, setTaskRuns] = useState<Run[]>([])
  const [runsMeta, setRunsMeta] = useState<PaginationMeta>({
    total: 0,
    page: 1,
    limit: 10,
    totalPages: 1,
  })
  const [runsLoading, setRunsLoading] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    apiClient
      .getTaskById(params.id)
      .then((data) => {
        if (!cancelled) setTask(data)
      })
      .catch((err) => {
        toast.error(err?.message || 'Failed to load task')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [params.id])

  useEffect(() => {
    if (!task?.id) return
    let cancelled = false
    setRunsLoading(true)
    apiClient
      .getRunsPaginated({ taskId: task.id, page: runsPage, limit: runsLimit })
      .then((result) => {
        if (cancelled) return
        setTaskRuns(result.items)
        setRunsMeta(result.meta)
        if (result.meta.page !== runsPage) setRunsPage(result.meta.page)
      })
      .catch((err) => {
        if (!cancelled) toast.error(err?.message || 'Failed to load task runs')
      })
      .finally(() => {
        if (!cancelled) setRunsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [task?.id, runsPage, runsLimit, running])

  const promptText = task?.prompt || task?.instruction || 'No instructions provided.'

  async function handleRun() {
    if (!task || running) return
    setRunning(true)
    try {
      const config = task.autonomousConfig || {}
      const run = await apiClient.triggerAutonomousRun(task.id, {
        goal: task.prompt || task.instruction || task.title,
        ...(config.startPath ? { startUrl: config.startPath } : {}),
        ...(config.budget?.maxSteps ? { maxSteps: config.budget.maxSteps } : {}),
        ...(config.recordVideo !== undefined ? { recordVideo: Boolean(config.recordVideo) } : {}),
        ...(config.formValidation ? { formValidation: config.formValidation } : {}),
      })
      toast.success('Autonomous run started!')
      router.push(`/runs/${run.id}`)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to start autonomous run')
    } finally {
      setRunning(false)
    }
  }

  async function handleSavePrompt() {
    if (!task || draftPrompt.trim().length < 5 || savingPrompt) return
    setSavingPrompt(true)
    try {
      const updated = await apiClient.updateTask(task.id, {
        prompt: draftPrompt.trim(),
        instruction: draftPrompt.trim(),
      })
      setTask((previous) =>
        previous
          ? {
              ...previous,
              ...(updated || {}),
              prompt: draftPrompt.trim(),
              instruction: draftPrompt.trim(),
            }
          : previous
      )
      setEditingPrompt(false)
      toast.success('Task instructions updated')
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update task instructions')
    } finally {
      setSavingPrompt(false)
    }
  }

  // Fetches a verification task draft for the selected issue and opens the Create Task drawer.
  async function handleCreateTaskFromIssue(issue: TrackedIssueDto) {
    if (creatingIssueId) return
    setCreatingIssueId(issue.id)
    try {
      const draft = await fetchIssueTaskDraft(issue.id)
      openFormDrawer('create-task', { initialDraft: draft })
    } catch (err: any) {
      toast.error(err?.message || 'Failed to prepare verification task draft')
    } finally {
      setCreatingIssueId(null)
    }
  }

  if (loading) {
    return (
      <div className="space-y-5 animate-pulse">
        <div className="h-10 bg-[var(--surface-elevated)] rounded-lg w-1/3" />
        <div className="h-44 bg-[var(--surface-elevated)] rounded-xl" />
        <div className="h-56 bg-[var(--surface-elevated)] rounded-xl" />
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

  return (
    <div className="space-y-6 animate-enter">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <h1 className="text-[22px] font-bold text-[var(--text)] tracking-tight">{task.title}</h1>
          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30">
            Autonomous Agent
          </span>
          {(task.autonomousConfig?.formValidation === 'always' ||
            task.autonomousConfig?.formValidation === 'off') && (
            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]">
              Validation: {task.autonomousConfig.formValidation === 'always' ? 'Always' : 'Off'}
            </span>
          )}
        </div>
        <Button
          variant="primary"
          size="sm"
          disabled={running}
          onClick={handleRun}
          className="gap-1.5 self-start sm:self-auto"
        >
          {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
          {running ? 'Starting…' : 'Run Autonomous Test'}
        </Button>
      </div>

      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold text-[var(--text)]">Goal / What to Test</h2>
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
              onChange={(event) => setDraftPrompt(event.target.value)}
              rows={5}
              className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-3 text-[13px] text-[var(--text)] focus:outline-none focus:border-[var(--primary)]"
            />
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={() => setEditingPrompt(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={savingPrompt || draftPrompt.trim().length < 5}
                onClick={handleSavePrompt}
              >
                {savingPrompt ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-[13px] text-[var(--text)] leading-relaxed mt-3 whitespace-pre-wrap">{promptText}</p>
        )}
      </section>

      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[14px] font-semibold text-[var(--text)]">Autonomous Runs ({runsMeta.total})</h2>
          <TableRowsSelect
            limit={runsLimit}
            pageSizeOptions={[5, 10, 20]}
            loading={runsLoading}
            onLimitChange={(limit) => {
              setRunsLimit(limit)
              setRunsPage(1)
            }}
          />
        </div>
        {taskRuns.length ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] table-fixed text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                    <th className="text-left py-3 px-6 w-28">Run</th>
                    <th className="text-left py-3 px-4">Status</th>
                    <th className="text-left py-3 px-4">Outcome</th>
                    <th className="text-left py-3 px-4">Duration</th>
                    <th className="text-right py-3 px-6">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {taskRuns.map((run) => {
                    const statusClass =
                      run.status === 'passed'
                        ? 'bg-emerald-500/15 text-emerald-500'
                        : run.status === 'running' || run.status === 'queued'
                          ? 'bg-sky-500/15 text-sky-500'
                          : 'bg-rose-500/15 text-rose-500'
                    return (
                      <tr key={run.id} className="hover:bg-[var(--hover-row)] transition-colors">
                        <td className="py-3.5 px-6 font-mono font-semibold text-[var(--text)]">Run #{run.runNumber}</td>
                        <td className="py-3.5 px-4">
                          <span className={`px-2 py-0.5 rounded text-[11px] font-semibold capitalize ${statusClass}`}>
                            {run.status}
                          </span>
                        </td>
                        <td className="py-3.5 px-4 text-[12.5px] text-[var(--text-muted)]">
                          {formatTerminationReason(run.terminationReason, run.status)}
                        </td>
                        <td className="py-3.5 px-4 font-mono text-[12px] text-[var(--text-muted)]">
                          {run.durationMs ? `${(run.durationMs / 1000).toFixed(1)}s` : 'In progress'}
                        </td>
                        <td className="py-3.5 px-6 text-right">
                          <div className="inline-flex items-center justify-end gap-2">
                            <Button variant="secondary" size="sm" asChild>
                              <Link href={`/runs/${run.id}`}>Open Run</Link>
                            </Button>
                            {run.finishedAt && (
                              <Button variant="secondary" size="sm" asChild>
                                <Link href={`/reports/${run.id}`}>Report</Link>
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
            <p className="text-[13px] text-[var(--text-muted)] font-medium">No autonomous runs executed yet.</p>
            <Button variant="primary" size="sm" disabled={running} onClick={handleRun} className="mt-3.5 gap-1.5">
              <Play className="h-3.5 w-3.5" /> Run Autonomous Test
            </Button>
          </div>
        )}
      </section>

      <IssuesListPanel
        taskId={task.id}
        websiteId={task.websiteId}
        onCreateTaskFromIssue={handleCreateTaskFromIssue}
        creatingIssueId={creatingIssueId}
      />
    </div>
  )
}
