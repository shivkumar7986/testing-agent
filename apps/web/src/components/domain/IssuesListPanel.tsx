'use client'

// Theme-aware minimalist cross-run tracked issues history panel with segmented filters and grouping.
// Main entry point: IssuesListPanel (scoped by taskId and/or websiteId).
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { EyeOff, Loader2, Plus, RotateCcw } from 'lucide-react'
import type { TrackedIssueDto, TrackedIssueStatus } from '@testing-agent/shared'
import {
  fetchIssueTaskDraft,
  fetchTrackedIssues,
  updateTrackedIssueStatus,
} from '@/lib/apiClient'
import { useUIStore } from '@/stores/ui.store'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'

// --- Types & Constants ---

type IssueFilterTab = 'all' | 'open' | 'regressed' | 'fixed' | 'ignored'

interface IssuesListPanelProps {
  taskId?: string
  websiteId?: string
  onCreateTaskFromIssue?: (issue: TrackedIssueDto) => void | Promise<void>
  creatingIssueId?: string | null
}

const FILTER_TABS: ReadonlyArray<{ id: IssueFilterTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'open', label: 'Open' },
  { id: 'regressed', label: 'Regressed' },
  { id: 'fixed', label: 'Fixed' },
  { id: 'ignored', label: 'Ignored' },
]

const STATUS_META: Record<TrackedIssueStatus, { label: string; textCls: string }> = {
  open: { label: 'Open', textCls: 'text-[var(--text)] font-medium' },
  regressed: { label: 'Regressed', textCls: 'text-rose-700 dark:text-rose-400 font-medium' },
  fixed: { label: 'Fixed', textCls: 'text-emerald-700 dark:text-emerald-400 font-medium' },
  ignored: { label: 'Ignored', textCls: 'text-[var(--text-muted)] font-medium' },
}

// --- Helpers ---

// Computes filter tab counts where Open includes both open and regressed issues.
function computeFilterCounts(issues: TrackedIssueDto[]): Record<IssueFilterTab, number> {
  const counts: Record<IssueFilterTab, number> = {
    all: issues.length,
    open: 0,
    regressed: 0,
    fixed: 0,
    ignored: 0,
  }

  for (const issue of issues) {
    if (issue.status === 'open') {
      counts.open += 1
    } else if (issue.status === 'regressed') {
      counts.open += 1
      counts.regressed += 1
    } else if (issue.status === 'fixed') {
      counts.fixed += 1
    } else if (issue.status === 'ignored') {
      counts.ignored += 1
    }
  }

  return counts
}

// Checks whether a tracked issue belongs in the selected filter tab.
function matchesFilterTab(issue: TrackedIssueDto, tab: IssueFilterTab): boolean {
  if (tab === 'all') return true
  if (tab === 'open') return issue.status === 'open' || issue.status === 'regressed'
  return issue.status === tab
}

// Picks the quiet 6px leading dot color from tracked issue status and severity.
function getIssueDotClass(issue: TrackedIssueDto): string {
  if (issue.status === 'fixed') return 'bg-emerald-500'
  if (issue.status === 'ignored') return 'bg-[var(--text-muted)]'
  const severity = (issue.severity || 'minor').trim().toLowerCase()
  if (issue.status === 'regressed' || severity === 'critical') {
    return 'bg-rose-600 dark:bg-rose-500'
  }
  if (severity === 'major') return 'bg-amber-500'
  return 'bg-[var(--text-muted)]'
}

// Formats severity slug with clean title casing.
function formatSeverityLabel(severity: string): string {
  const clean = (severity || 'minor').trim().toLowerCase()
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

// Renders the mutually exclusive linked-task shortcut/label or Create Task button for an issue.
function TrackedIssueTaskAction({
  issue,
  currentTaskId,
  isActiveIssue,
  creatingTask,
  onCreateTask,
}: {
  issue: TrackedIssueDto
  currentTaskId?: string
  isActiveIssue: boolean
  creatingTask: boolean
  onCreateTask: (issue: TrackedIssueDto) => void
}) {
  const linkedTask = issue.linkedTasks?.[0] ?? null

  if (linkedTask) {
    // Avoid a redundant self-link when viewing the linked verification task's own page
    if (linkedTask.id === currentTaskId) {
      return (
        <span className="inline-flex items-center h-7 px-1 text-[12px] text-[var(--text-muted)]">
          Linked to this task
        </span>
      )
    }

    return (
      <Link
        href={`/tasks/${linkedTask.id}`}
        title={linkedTask.title}
        className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors"
      >
        <span>View Task</span>
        {linkedTask.status && (
          <span className="text-[11px] font-normal text-[var(--text-muted)] capitalize">
            · {linkedTask.status}
          </span>
        )}
        <span aria-hidden="true" className="text-[var(--text-muted)]">
          →
        </span>
      </Link>
    )
  }

  if (!isActiveIssue) return null

  return (
    <button
      type="button"
      disabled={creatingTask}
      onClick={() => onCreateTask(issue)}
      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
    >
      {creatingTask ? (
        <Loader2 className="h-3 w-3 animate-spin text-[var(--text-muted)]" />
      ) : (
        <Plus className="h-3 w-3 text-[var(--text-muted)]" />
      )}
      <span>Create Task</span>
    </button>
  )
}

// Renders one tracked issue row matching the 2-line Run Issues hierarchy and quiet right actions.
function TrackedIssueRow({
  issue,
  currentTaskId,
  updatingStatus,
  creatingTask,
  onCreateTask,
  onToggleStatus,
}: {
  issue: TrackedIssueDto
  currentTaskId?: string
  updatingStatus: boolean
  creatingTask: boolean
  onCreateTask: (issue: TrackedIssueDto) => void
  onToggleStatus: (issue: TrackedIssueDto, nextStatus: 'open' | 'ignored') => void
}) {
  const statusMeta = STATUS_META[issue.status] || STATUS_META.open
  const isActiveIssue = issue.status === 'open' || issue.status === 'regressed'

  return (
    <li className="px-5 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-[var(--hover-row)] transition-colors">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-start gap-2 min-w-0">
          <span
            className={cn(
              'mt-[7px] h-1.5 w-1.5 rounded-full shrink-0',
              getIssueDotClass(issue)
            )}
          />
          <p
            className={cn(
              'text-[13.5px] font-semibold leading-snug break-words',
              issue.status === 'ignored' ? 'text-[var(--text-muted)]' : 'text-[var(--text)]'
            )}
          >
            {issue.title}
          </p>
        </div>

        <div className="pl-3.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-[var(--text-muted)]">
          <span className={statusMeta.textCls}>{statusMeta.label}</span>
          <span className="text-[var(--text-muted)]/60">·</span>
          <span className="font-medium text-[var(--text)]/80">
            {formatSeverityLabel(issue.severity)}
          </span>
          <span className="text-[var(--text-muted)]/60">·</span>
          <span className="tabular-nums">Seen {issue.occurrenceCount}x</span>

          {issue.firstSeenRunNumber !== null && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span>First seen Run #{issue.firstSeenRunNumber}</span>
            </>
          )}

          {issue.status === 'fixed' && issue.fixedInRunNumber !== null && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                Fixed in Run #{issue.fixedInRunNumber}
              </span>
            </>
          )}

          {issue.status === 'regressed' && issue.reopenedCount > 0 && (
            <>
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="text-rose-700 dark:text-rose-400 font-medium">
                Reopened {issue.reopenedCount}x
              </span>
            </>
          )}

          <span className="text-[var(--text-muted)]/60">·</span>
          <span className="font-mono text-[11.5px] truncate max-w-[240px]">
            {issue.normalizedPath || '/'}
          </span>
        </div>
      </div>

      <div className="pl-3.5 lg:pl-0 flex flex-wrap items-center gap-2 shrink-0">
        <TrackedIssueTaskAction
          issue={issue}
          currentTaskId={currentTaskId}
          isActiveIssue={isActiveIssue}
          creatingTask={creatingTask}
          onCreateTask={onCreateTask}
        />

        <button
          type="button"
          disabled={updatingStatus}
          onClick={() => onToggleStatus(issue, isActiveIssue ? 'ignored' : 'open')}
          className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-transparent hover:border-[var(--border)] hover:bg-[var(--surface-elevated)] text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {updatingStatus ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : isActiveIssue ? (
            <EyeOff className="h-3 w-3" />
          ) : (
            <RotateCcw className="h-3 w-3" />
          )}
          <span>{isActiveIssue ? 'Ignore' : 'Reopen'}</span>
        </button>
      </div>
    </li>
  )
}

// --- Component ---

// Displays tracked issue history for a task or website with segmented filters and grouped All view.
export function IssuesListPanel({
  taskId,
  websiteId,
  onCreateTaskFromIssue,
  creatingIssueId,
}: IssuesListPanelProps) {
  const openFormDrawer = useUIStore((s) => s.openFormDrawer)
  const [issues, setIssues] = useState<TrackedIssueDto[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [activeFilter, setActiveFilter] = useState<IssueFilterTab>('all')
  const [updatingIssueId, setUpdatingIssueId] = useState<string | null>(null)
  const [internalCreatingId, setInternalCreatingId] = useState<string | null>(null)

  const effectiveCreatingId = creatingIssueId ?? internalCreatingId

  const loadIssues = useCallback(async () => {
    if (!taskId && !websiteId) {
      setIssues([])
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError(null)
    try {
      const data = await fetchTrackedIssues({
        ...(taskId ? { taskId } : {}),
        ...(websiteId ? { websiteId } : {}),
      })
      setIssues(Array.isArray(data) ? data : [])
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to load tracked issues')
    } finally {
      setLoading(false)
    }
  }, [taskId, websiteId])

  useEffect(() => {
    void loadIssues()
  }, [loadIssues])

  useEffect(() => {
    const handleIssuesChanged = () => {
      void loadIssues()
    }
    window.addEventListener('testing_agent_issues_changed', handleIssuesChanged)
    return () => {
      window.removeEventListener('testing_agent_issues_changed', handleIssuesChanged)
    }
  }, [loadIssues])

  const counts = useMemo(() => computeFilterCounts(issues), [issues])
  const filteredIssues = useMemo(
    () => issues.filter((issue) => matchesFilterTab(issue, activeFilter)),
    [issues, activeFilter]
  )

  const activeIssuesGroup = useMemo(
    () =>
      filteredIssues.filter(
        (issue) => issue.status === 'open' || issue.status === 'regressed'
      ),
    [filteredIssues]
  )
  const resolvedIssuesGroup = useMemo(
    () =>
      filteredIssues.filter(
        (issue) => issue.status === 'fixed' || issue.status === 'ignored'
      ),
    [filteredIssues]
  )

  async function handleToggleStatus(issue: TrackedIssueDto, nextStatus: 'open' | 'ignored') {
    if (updatingIssueId) return
    setUpdatingIssueId(issue.id)
    try {
      const updated = await updateTrackedIssueStatus(issue.id, nextStatus)
      setIssues((prev) =>
        prev.map((item) => (item.id === updated.id ? { ...item, ...updated } : item))
      )
      toast.success(nextStatus === 'ignored' ? 'Issue ignored' : 'Issue reopened')
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update issue status')
    } finally {
      setUpdatingIssueId(null)
    }
  }

  async function handleCreateTask(issue: TrackedIssueDto) {
    if (effectiveCreatingId) return
    if (onCreateTaskFromIssue) {
      await onCreateTaskFromIssue(issue)
      return
    }
    setInternalCreatingId(issue.id)
    try {
      const draft = await fetchIssueTaskDraft(issue.id)
      openFormDrawer('create-task', { initialDraft: draft })
    } catch (err: any) {
      toast.error(err?.message || 'Failed to prepare verification task draft')
    } finally {
      setInternalCreatingId(null)
    }
  }

  function renderIssueRows(list: TrackedIssueDto[]) {
    return (
      <ul className="divide-y divide-[var(--border)]/70">
        {list.map((issue) => (
          <TrackedIssueRow
            key={issue.id}
            issue={issue}
            currentTaskId={taskId}
            updatingStatus={updatingIssueId === issue.id}
            creatingTask={effectiveCreatingId === issue.id}
            onCreateTask={handleCreateTask}
            onToggleStatus={handleToggleStatus}
          />
        ))}
      </ul>
    )
  }

  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
      <div className="px-5 py-4 border-b border-[var(--border)] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="text-[14px] font-semibold text-[var(--text)]">Tracked Issues</h2>
          <span className="font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
            {counts.all}
          </span>
        </div>

        <div className="inline-flex flex-wrap items-center bg-[var(--surface-elevated)] border border-[var(--border)] rounded-lg p-0.5 self-start sm:self-auto">
          {FILTER_TABS.map((tab) => {
            const active = activeFilter === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveFilter(tab.id)}
                className={cn(
                  'px-2.5 py-1 rounded-md text-[12px] transition-colors cursor-pointer inline-flex items-center gap-1.5',
                  active
                    ? 'bg-[var(--surface)] dark:bg-[#2A2A2A] text-[var(--text)] font-medium shadow-sm'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                )}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                  {counts[tab.id]}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {loading ? (
        <div className="p-5 space-y-3 animate-pulse">
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="h-14 rounded-lg bg-[var(--surface-elevated)]" />
          ))}
        </div>
      ) : loadError ? (
        <div className="p-5 flex flex-wrap items-center justify-between gap-3 text-[13px] text-rose-700 dark:text-rose-400">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void loadIssues()}
            className="text-[12px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
          >
            Retry
          </button>
        </div>
      ) : filteredIssues.length === 0 ? (
        <div className="m-5 text-center py-8 border border-dashed border-[var(--border)] rounded-lg">
          <p className="text-[13px] text-[var(--text-muted)]">
            {issues.length === 0
              ? taskId
                ? 'No tracked issues detected for this task yet.'
                : 'No tracked issues detected for this website yet.'
              : `No ${activeFilter} tracked issues found.`}
          </p>
        </div>
      ) : activeFilter === 'all' ? (
        <div>
          {activeIssuesGroup.length > 0 && (
            <div>
              <div className="px-5 py-2 bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] flex items-center justify-between">
                <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                  Active
                </span>
                <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                  {activeIssuesGroup.length}
                </span>
              </div>
              {renderIssueRows(activeIssuesGroup)}
            </div>
          )}

          {resolvedIssuesGroup.length > 0 && (
            <div className={cn(activeIssuesGroup.length > 0 && 'border-t border-[var(--border)]')}>
              <div className="px-5 py-2 bg-[var(--surface-elevated)]/60 border-b border-[var(--border)] flex items-center justify-between">
                <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                  Resolved &amp; Ignored
                </span>
                <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                  {resolvedIssuesGroup.length}
                </span>
              </div>
              {renderIssueRows(resolvedIssuesGroup)}
            </div>
          )}
        </div>
      ) : (
        renderIssueRows(filteredIssues)
      )}
    </section>
  )
}
