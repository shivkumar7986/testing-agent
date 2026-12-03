'use client'

import React, { useState, useEffect } from 'react'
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
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StateView } from '@/components/data/StateView'
import { apiClient } from "@/lib/apiClient"
import type { Task } from '@/mocks/data/tasks.mock'
import type { Website } from '@/mocks/data/websites.mock'
import { useUIStore } from '@/stores/ui.store'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { usePermissions } from '@/lib/permissions'

function TasksPageContent() {
  const searchParams = useSearchParams()
  const { formDrawer, openFormDrawer } = useUIStore()
  const { can, meta } = usePermissions()
  const canCreate = can('task.create')
  const [tasks, setTasks] = useState<Task[]>([])
  const [websites, setWebsites] = useState<Website[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [selectedWebsite, setSelectedWebsite] = useState('all')
  const [selectedStatus, setSelectedStatus] = useState('all')

  useEffect(() => {
    loadTasks()
    loadWebsites()
    if (searchParams.get('new') === 'true') {
      const webId = searchParams.get('websiteId')
      openFormDrawer('create-task', webId ? { websiteId: webId } : undefined)
    }

    const handleWebsitesChanged = () => loadWebsites()
    const handleTasksChanged = () => loadTasks()

    window.addEventListener('testing_agent_websites_changed', handleWebsitesChanged)
    window.addEventListener('testing_agent_tasks_changed', handleTasksChanged)

    return () => {
      window.removeEventListener('testing_agent_websites_changed', handleWebsitesChanged)
      window.removeEventListener('testing_agent_tasks_changed', handleTasksChanged)
    }
  }, [searchParams, formDrawer])

  async function loadTasks() {
    setLoading(true)
    const data = await apiClient.getTasks()
    const sorted = [...data].sort(
      (a, b) => new Date(b.createdAt || b.updatedAt || 0).getTime() - new Date(a.createdAt || a.updatedAt || 0).getTime()
    )
    setTasks(sorted)
    setLoading(false)
  }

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
        loadTasks()
      })
  }

  // Unique websites list for the dropdown filter (includes all registered websites + tasks)
  const websiteOptions = Array.from(
    new Set([
      ...websites.filter((w) => w.status !== 'archived').map((w) => w.name),
      ...tasks.map((t) => t.websiteName),
    ])
  ).filter(Boolean).sort()

  const filtered = tasks.filter((t) => {
    const matchesSearch =
      t.title.toLowerCase().includes(search.toLowerCase()) ||
      (t.displayId || t.id).toLowerCase().includes(search.toLowerCase())
    const matchesWebsite =
      selectedWebsite === 'all' ||
      t.websiteName === selectedWebsite ||
      t.websiteId === selectedWebsite
    const matchesStatus =
      selectedStatus === 'all' ||
      (selectedStatus === 'approved' && t.status === 'approved') ||
      (selectedStatus === 'completed' && t.status === 'completed') ||
      (selectedStatus === 'in_review' && (t.status === 'in_review' || t.status === 'plan_generated')) ||
      (selectedStatus === 'draft' && t.status === 'draft')

    return matchesSearch && matchesWebsite && matchesStatus
  })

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
                description: `Role ${meta.label} is read-only. Switch to QA Engineer, QA Lead, or Admin in the topbar to create tasks.`,
              })
              return
            }
            openFormDrawer('create-task')
          }}
          className={`gap-1.5 font-medium shrink-0 self-start sm:self-auto rounded-[8px] px-4 py-2 text-[13px] shadow-none ${
            canCreate
              ? 'bg-[#047857] hover:bg-[#065F46] text-white cursor-pointer'
              : 'bg-[var(--surface-elevated)] border border-[var(--border)] text-[var(--text-muted)] cursor-not-allowed opacity-60'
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
            onChange={(e) => setSelectedWebsite(e.target.value)}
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
      </div>

      {/* Main Table Card */}
      <StateView
        isLoading={loading}
        isEmpty={filtered.length === 0}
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
                  <th className="text-right py-3.5 px-6 font-semibold w-40">ACTION</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {filtered.map((task, idx) => {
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
                          #{filtered.length - idx}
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
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => openFormDrawer('create-task', { task })}
                            >
                              Edit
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
        </div>
      </StateView>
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
