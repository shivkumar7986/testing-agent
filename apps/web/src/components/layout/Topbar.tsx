'use client'

import React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { PanelLeft } from 'lucide-react'
import { useUIStore } from '@/stores/ui.store'
import { UserRoleMenu } from '@/components/layout/UserRoleMenu'
import { apiClient } from "@/lib/apiClient"

function getRunTaskId(runId: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    const rawRuns = localStorage.getItem('testing_agent_mock_runs') || localStorage.getItem('sentinel_mock_runs')
    if (rawRuns) {
      const runs = JSON.parse(rawRuns)
      if (runs[runId]?.taskId) return runs[runId].taskId
    }
    const rawTasks = localStorage.getItem('testing_agent_mock_tasks') || localStorage.getItem('sentinel_mock_tasks')
    if (rawTasks) {
      const tasks = JSON.parse(rawTasks)
      const found = tasks.find((t: any) => t.lastRunId === runId || t.id === runId)
      if (found) return found.id
    }
  } catch {}
  return null
}

const PATH_LABELS: Record<string, string> = {
  dashboard: 'Dashboard',
  websites: 'Website',
  tasks: 'Tasks',
  runs: 'Run',
  reports: 'Reports',
  settings: 'Settings',
  new: 'New',
  config: 'Configuration',
  general: 'General',
  providers: 'AI Providers',
  themes: 'Themes',
  users: 'Users',
  audit: 'Audit Trail',
  compare: 'Compare',
}

interface BreadcrumbItem {
  label: string
  href?: string
}

function getBreadcrumbItems(pathname: string, dynamicParentId?: string | null): BreadcrumbItem[] {
  const rootItem: BreadcrumbItem = { label: 'Workspace', href: '/dashboard' }
  const segments = pathname.split('/').filter(Boolean)

  if (segments.length === 0 || (segments.length === 1 && segments[0] === 'dashboard')) {
    return [rootItem, { label: 'Dashboard' }]
  }

  const module = segments[0]

  // Module 1: Website
  // - /websites -> Workspace / Website
  // - /websites/new -> Workspace / Website / New Website
  // - /websites/[id]/config -> Workspace / Website / Configuration
  if (module === 'websites') {
    const items: BreadcrumbItem[] = [rootItem]
    items.push({ label: 'Website', href: segments.length > 1 ? '/websites' : undefined })

    if (segments[1]) {
      if (segments[1] === 'new') {
        items.push({ label: 'New Website' })
      } else if (segments[2]) {
        const subLabel = PATH_LABELS[segments[2]] || segments[2]
        items.push({ label: subLabel })
      }
    }
    return items
  }

  // Module 2: Tasks
  // - /tasks -> Workspace / Tasks
  // - /tasks/new -> Workspace / Tasks / New Task
  // - /tasks/[id] -> Workspace / Tasks / Task
  if (module === 'tasks') {
    const items: BreadcrumbItem[] = [rootItem]
    items.push({ label: 'Tasks', href: segments.length > 1 ? '/tasks' : undefined })

    if (segments[1]) {
      if (segments[1] === 'new') {
        items.push({ label: 'New Task' })
      } else {
        const taskId = segments[1]
        const hasSub = segments.length > 2
        items.push({
          label: 'Task',
          href: hasSub ? `/tasks/${taskId}` : undefined,
        })

        if (segments[2]) {
          const subLabel = PATH_LABELS[segments[2]] || segments[2]
          items.push({ label: subLabel })
        }
      }
    }
    return items
  }

  // Module 3: Runs (/runs/[id]) -> Workspace / Tasks / Task / Run
  if (module === 'runs' && segments[1]) {
    const runId = segments[1]
    const effectiveTaskId = dynamicParentId || getRunTaskId(runId)
    return [
      rootItem,
      { label: 'Tasks', href: '/tasks' },
      { label: 'Task', href: effectiveTaskId ? `/tasks/${effectiveTaskId}` : '/tasks' },
      { label: 'Run' },
    ]
  }

  // Module 4: Reports
  // - /reports -> Workspace / Reports
  // - /reports/compare -> Workspace / Reports / Compare
  // - /reports/[id] -> Workspace / Reports / Report
  if (module === 'reports') {
    const items: BreadcrumbItem[] = [rootItem]
    items.push({ label: 'Reports', href: segments.length > 1 ? '/reports' : undefined })

    if (segments[1]) {
      if (segments[1] === 'compare') {
        items.push({ label: 'Compare' })
      } else {
        items.push({ label: 'Report' })
      }
    }
    return items
  }

  // Module 5: Settings (/settings, /settings/general, /settings/providers, etc.)
  if (module === 'settings') {
    const items: BreadcrumbItem[] = [rootItem]
    items.push({ label: 'Settings', href: segments.length > 1 ? '/settings' : undefined })

    if (segments[1]) {
      const subLabel = PATH_LABELS[segments[1]] || segments[1]
      items.push({ label: subLabel })
    }
    return items
  }

  // Module 6: Users (/users)
  if (module === 'users') {
    return [rootItem, { label: 'Users' }]
  }

  // Generic fallback for any other nested route
  const items: BreadcrumbItem[] = [rootItem]
  let currentPath = ''
  segments.forEach((seg, i) => {
    currentPath += `/${seg}`
    const isLast = i === segments.length - 1
    const label = PATH_LABELS[seg] || seg
    items.push({
      label,
      href: isLast ? undefined : currentPath,
    })
  })
  return items
}

export function Topbar() {
  const pathname = usePathname()
  const { toggleSidebar } = useUIStore()
  const [parentTaskId, setParentTaskId] = React.useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    const segments = pathname.split('/').filter(Boolean)
    if (segments[0] === 'runs' && segments[1]) {
      return getRunTaskId(segments[1])
    }
    return null
  })

  React.useEffect(() => {
    let mounted = true
    function resolveParent() {
      const segments = pathname.split('/').filter(Boolean)
      const module = segments[0]
      const id = segments[1]
      if (module === 'runs' && id) {
        const found = getRunTaskId(id)
        if (found) {
          if (mounted) setParentTaskId(found)
        } else {
          apiClient.getRunById(id).then((r) => {
            if (mounted && r?.taskId) setParentTaskId(r.taskId)
          })
        }
      } else {
        if (mounted) setParentTaskId(null)
      }
    }

    resolveParent()

    window.addEventListener('testing_agent_tasks_changed', resolveParent)
    window.addEventListener('testing_agent_runs_changed', resolveParent)
    return () => {
      mounted = false
      window.removeEventListener('testing_agent_tasks_changed', resolveParent)
      window.removeEventListener('testing_agent_runs_changed', resolveParent)
    }
  }, [pathname])

  const breadcrumbs = getBreadcrumbItems(pathname, parentTaskId)

  return (
    <header
      className="no-print sticky top-0 z-20 h-14 flex items-center justify-between px-6 border-b border-[var(--topbar-border)] shrink-0 gap-4"
      style={{ background: 'var(--topbar-bg)' }}
    >
      {/* Left: Breadcrumbs with Links */}
      <div className="flex items-center gap-3 min-w-0">
        <button
          onClick={toggleSidebar}
          className="h-8 w-8 rounded-[6px] border border-[var(--topbar-border)] flex items-center justify-center text-[var(--topbar-text)] hover:bg-[var(--topbar-hover)] transition-colors shrink-0 cursor-pointer"
          title="Toggle sidebar"
          aria-label="Toggle sidebar"
        >
          <PanelLeft className="h-4 w-4" />
        </button>

        <nav
          className="flex items-center gap-1.5 text-[13px] overflow-hidden whitespace-nowrap"
          aria-label="breadcrumb"
        >
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1

            return (
              <React.Fragment key={idx}>
                {idx > 0 && (
                  <span className="text-[var(--topbar-text-muted)] opacity-65 select-none shrink-0">/</span>
                )}

                {crumb.href && !isLast ? (
                  <Link
                    href={crumb.href}
                    className="text-[var(--topbar-text-muted)] hover:text-[var(--topbar-text)] hover:underline transition-colors shrink-0 flex items-center"
                  >
                    <span>{crumb.label}</span>
                  </Link>
                ) : (
                  <span className="text-[var(--topbar-text)] font-semibold shrink-0 flex items-center">
                    <span>{crumb.label}</span>
                  </span>
                )}
              </React.Fragment>
            )
          })}
        </nav>
      </div>

      {/* Right: User Account */}
      <div className="flex items-center gap-2 shrink-0">
        <UserRoleMenu />
      </div>
    </header>
  )
}
