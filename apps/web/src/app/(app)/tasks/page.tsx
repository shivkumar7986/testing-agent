'use client'

import React, { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import {
  Plus,
  Search,
  Check,
  Clock,
  FileEdit,
  ChevronDown,
  Layers,
  Trash2,
  AlertTriangle,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StateView } from '@/components/data/StateView'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import { apiClient } from "@/lib/apiClient"
import type { PaginationMeta } from '@/lib/pagination'
import type { Task } from '@/mocks/data/tasks.mock'
import type { Website } from '@/mocks/data/websites.mock'
import { useUIStore } from '@/stores/ui.store'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { usePermissions } from '@/lib/permissions'

function TasksPageContent() {
  const searchParams = useSearchParams()
  const { formDrawer, openFormDrawer } = useUIStore()
  const { can, meta: permMeta } = usePermissions()
  const canCreate = can('task.create')
  const [tasks, setTasks] = useState<Task[]>([])
  const [websites, setWebsites] = useState<Website[]>([])
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(10)
  const [pageMeta, setPageMeta] = useState<PaginationMeta>({ total: 0, page: 1, limit: 10, totalPages: 1 })
  const [reloadTick, setReloadTick] = useState(0)
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [selectedWebsite, setSelectedWebsite] = useState('all')
  const [selectedStatus, setSelectedStatus] = useState('all')
  const [deleteTarget, setDeleteTarget] = useState<Task | null>(null)
  const [deleting, setDeleting] = useState(false)

  async function handleConfirmDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await apiClient.deleteTask(deleteTarget.id)
      toast.success(`Deleted "${deleteTarget.title}"`)
      setDeleteTarget(null)
      setReloadTick((t) => t + 1)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('testing_agent_tasks_changed'))
      }
    } catch (err: any) {
      toast.error(err?.message || 'Failed to delete task')
    } finally {
      setDeleting(false)
    }
  }

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim())
      setPage(1)
    }, 250)
    return () => clearTimeout(t)
  }, [search])

  useEffect(() => {
    loadWebsites()
    if (searchParams.get('new') === 'true') {
      const webId = searchParams.get('websiteId')
      openFormDrawer('create-task', webId ? { websiteId: webId } : undefined)
    }

    const handleWebsitesChanged = () => loadWebsites()
    const handleTasksChanged = () => setReloadTick((t) => t + 1)

    window.addEventListener('testing_agent_websites_changed', handleWebsitesChanged)
    window.addEventListener('testing_agent_tasks_changed', handleTasksChanged)

    return () => {
      window.removeEventListener('testing_agent_websites_changed', handleWebsitesChanged)
      window.removeEventListener('testing_agent_tasks_changed', handleTasksChanged)
    }
  }, [searchParams, openFormDrawer])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    apiClient
      .getTasksPaginated({
        page,
        limit,
        search: debouncedSearch || undefined,
        websiteName: selectedWebsite !== 'all' ? selectedWebsite : undefined,
        status: selectedStatus !== 'all' ? selectedStatus : undefined,
      })
      .then((res) => {
        if (cancelled) return
        setTasks(res.items)
        setPageMeta(res.meta)
        if (res.meta.page !== page) setPage(res.meta.page)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [page, limit, debouncedSearch, selectedWebsite, selectedStatus, formDrawer, reloadTick])

  async function loadWebsites() {
    const data = await apiClient.getWebsites()
    setWebsites(data)
  }

  function handleCloneTask(task: Task) {
    apiClient
      .createTask({
        websiteId: task.websiteId,
        websiteName: task.websiteName,
        title: `${task.title} (Clone)`,
        instruction: task.prompt || 'Cloned task invariant suite',
        role: task.roleName || 'Dispatcher',
        engine: task.providerKind === 'gemini' ? 'gemini' : 'ollama',
        status: 'draft',
      })
      .then((created) => {
        toast.success(`Cloned as ${created.title}`)
        setReloadTick((t) => t + 1)
      })
  }

  const websiteOptions = Array.from(
    new Set(websites.filter((w) => w.status !== 'archived').map((w) => w.name))
  ).filter(Boolean).sort()

  return (
    <div className="space-y-5 animate-enter">
      {/* Header Row matching reference image */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-bold text-gray-900 dark:text-white tracking-tight">
            Tasks
          </h1>
          <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
            Natural-language testing goals compiled into versioned, human-approved test plans.
          </p>
        </div>

        <Button
          variant="primary"
          size="md"
          type="button"
          onClick={() => {
            if (!canCreate) {
              toast.error('Permission Denied', {
                description: `Role ${permMeta.label} is read-only. Switch to QA Engineer, QA Lead, or Admin in the topbar to create tasks.`,
              })
              return
            }
            openFormDrawer('create-task')
          }}
          className={`gap-1.5 font-medium shrink-0 self-start sm:self-auto ${
            canCreate
              ? ''
              : 'bg-[var(--surface-elevated)] hover:bg-[var(--surface-elevated)] border border-[var(--border)] text-[var(--text-muted)] cursor-not-allowed opacity-60'
          }`}
          title={!canCreate ? 'Viewer role is read-only' : undefined}
        >
          <Plus className="h-4 w-4" /> Create task {!canCreate && '(Read-only)'}
        </Button>
      </div>

      {/* Control / Filter Bar: [ Search input ] [ All websites ▾ ] [ All statuses ▾ ] */}
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        {/* Search input */}
        <div className="relative w-full sm:w-64">
          <input
            type="text"
            placeholder="Search testing goals..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 w-full px-3.5 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-hover)] transition-colors"
          />
        </div>

        {/* All websites dropdown */}
        <div className="relative">
          <select
            value={selectedWebsite}
            onChange={(e) => {
              setSelectedWebsite(e.target.value)
              setPage(1)
            }}
            className="h-10 px-3.5 pr-8 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
          >
            <option value="all">All websites</option>
            {websiteOptions.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)] pointer-events-none" />
        </div>

        <div className="ml-auto">
          <TableRowsSelect
            limit={limit}
            loading={loading}
            onLimitChange={(nextLimit) => {
              setLimit(nextLimit)
              setPage(1)
            }}
          />
        </div>
      </div>

      {/* Main Table Card */}
      <StateView
        isLoading={loading}
        isEmpty={tasks.length === 0}
        emptyMessage="No testing tasks match your filters."
        emptyAction={
          <Button variant="primary" size="sm" onClick={() => openFormDrawer('create-task')}>
            Create a task
          </Button>
        }
      >
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="text-left py-3.5 px-6 font-semibold w-20">ID</th>
                  <th className="text-left py-3.5 px-4 font-semibold">NAME</th>
                  <th className="text-left py-3.5 px-4 font-semibold">WEBSITE</th>
                  <th className="text-left py-3.5 px-4 font-semibold w-32">MODE</th>
                  <th className="text-left py-3.5 px-4 font-semibold w-36">STATUS</th>
                  <th className="text-right py-3.5 px-6 font-semibold w-48">ACTION</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {tasks.map((task, idx) => {
                  const isPlanReady = Boolean(task.currentPlanId) || task.status !== 'draft'

                  return (
                    <tr
                      key={task.id}
                      className="hover:bg-[var(--hover-row)] transition-colors"
                    >
                      {/* Column 1: ID */}
                      <td className="py-3.5 px-6 mono-data text-[12px] text-[var(--text-muted)]">
                        <Link
                          href={`/tasks/${task.id}`}
                          className="hover:text-[var(--primary)] transition-colors"
                        >
                          #{Math.max(1, pageMeta.total - ((pageMeta.page - 1) * pageMeta.limit + idx))}
                        </Link>
                      </td>

                      {/* Column 2: NAME */}
                      <td className="py-3.5 px-4">
                        <Link
                          href={`/tasks/${task.id}`}
                          className="font-semibold text-[13px] text-[var(--text)] hover:text-[var(--primary)] transition-colors block leading-snug"
                        >
                          {task.title}
                        </Link>
                      </td>

                      {/* Column 3: WEBSITE */}
                      <td className="py-3.5 px-4 text-[13px] font-medium text-[var(--text)]">
                        {task.websiteName}
                      </td>

                      {/* Column 4: MODE */}
                      <td className="py-3.5 px-4">
                        {task.mode === 'autonomous' ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 text-[11.5px] font-semibold text-emerald-600 dark:text-emerald-300">
                            Autonomous
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[11.5px] font-medium text-[var(--text-muted)]">
                            Planned
                          </span>
                        )}
                      </td>

                      {/* Column 5: STATUS */}
                      <td className="py-3.5 px-4">
                        {task.mode === 'autonomous' ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" /> Agent Ready
                          </span>
                        ) : isPlanReady ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" /> Plan Ready
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                            <span className="h-1.5 w-1.5 rounded-full bg-rose-500 shrink-0" /> Not Generated
                          </span>
                        )}
                      </td>

                      {/* Column 5: ACTION */}
                      <td className="py-3.5 px-6 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <Button variant="secondary" size="sm" asChild>
                            <Link href={`/tasks/${task.id}`}>Open</Link>
                          </Button>
                          {canCreate && (
                            <>
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                onClick={() => openFormDrawer('create-task', { task })}
                              >
                                Edit
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                onClick={() => setDeleteTarget(task)}
                                className="text-[var(--danger)] hover:bg-[var(--danger-tint)] px-2"
                                title="Delete task"
                                aria-label={`Delete ${task.title}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </>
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
            page={pageMeta.page}
            limit={pageMeta.limit}
            total={pageMeta.total}
            totalPages={pageMeta.totalPages}
            loading={loading}
            onPageChange={setPage}
          />
        </div>
      </StateView>

      {deleteTarget &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 z-[120] flex items-center justify-center p-4">
            <div
              className="fixed inset-0 bg-black/45 backdrop-blur-[5px] animate-fade-in"
              onClick={() => !deleting && setDeleteTarget(null)}
              aria-hidden="true"
            />
            <div
              role="dialog"
              aria-modal="true"
              className="relative z-10 w-full max-w-[440px] rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-2xl space-y-4 animate-fade-in"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="h-9 w-9 rounded-lg bg-[var(--danger-tint)] flex items-center justify-center text-[var(--danger)] shrink-0">
                    <AlertTriangle className="h-4 w-4" />
                  </div>
                  <div>
                    <h2 className="text-[16px] font-semibold text-[var(--text)]">
                      Delete Task
                    </h2>
                    <p className="text-[12px] text-[var(--text-muted)]">
                      This action cannot be undone.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => !deleting && setDeleteTarget(null)}
                  className="text-[var(--text-muted)] hover:text-[var(--text)] p-1 rounded cursor-pointer"
                  aria-label="Close modal"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/60 p-3.5 space-y-1.5 text-[13px]">
                <p className="text-[var(--text)]">
                  Are you sure you want to delete{' '}
                  <span className="font-semibold">{deleteTarget.title}</span>?
                </p>
                <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                  All associated test plans, execution runs, step logs, and reports for this task will also be permanently deleted.
                </p>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-1">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setDeleteTarget(null)}
                  disabled={deleting}
                >
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  type="button"
                  onClick={handleConfirmDelete}
                  disabled={deleting}
                >
                  {deleting ? 'Deleting...' : 'Delete Task'}
                </Button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}

export default function TasksPage() {
  return (
    <React.Suspense fallback={<div className="p-6">Loading tasks...</div>}>
      <TasksPageContent />
    </React.Suspense>
  )
}
