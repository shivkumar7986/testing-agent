'use client'

// Report detail page fetching a completed run and wiring re-run and issue-to-task creation.
// Main entry point: ReportDetailPage.
import React, { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { apiClient, fetchIssueTaskDraft } from '@/lib/apiClient'
import type { IssueView } from '@/lib/reportModel'
import type { Run } from '@/mocks/data/runs.mock'
import { RunExecutionView } from '@/components/domain/RunExecutionView'
import { useUIStore } from '@/stores/ui.store'
import { toast } from 'sonner'

// --- Page Component ---

// Renders the report view for a run with re-run and Create Task from Issue support.
export default function ReportDetailPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const openFormDrawer = useUIStore((s) => s.openFormDrawer)
  const [run, setRun] = useState<Run | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    apiClient
      .getRunById(params.id)
      .then((data) => {
        if (!cancelled) setRun(data)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [params.id])

  async function handleRerun() {
    if (!run) return
    try {
      const newRun = await apiClient.rerunRun(run.id)
      toast.success('New autonomous run started!')
      router.push(`/runs/${newRun.id}`)
    } catch {
      toast.error('Failed to trigger re-run')
    }
  }

  // Fetches the verification draft for a tracked issue and opens the pre-filled task drawer.
  async function handleCreateTaskFromIssue(issue: IssueView) {
    if (!issue.trackedIssueId) return
    const draft = await fetchIssueTaskDraft(issue.trackedIssueId)
    openFormDrawer('create-task', { initialDraft: draft })
  }

  if (loading) {
    return (
      <div className="space-y-4 animate-pulse">
        <div className="h-10 bg-[var(--surface-elevated)] rounded w-1/3" />
        <div className="h-10 bg-[var(--surface-elevated)] rounded w-full" />
        <div className="h-64 bg-[var(--surface-elevated)] rounded-xl" />
      </div>
    )
  }

  if (!run) {
    return (
      <div className="py-12 text-center text-[var(--text-muted)]">
        Report not found.{' '}
        <Link href="/reports" className="text-[var(--primary)] underline ml-1">
          Back to Reports
        </Link>
      </div>
    )
  }

  return (
    <RunExecutionView
      variant="report"
      run={run}
      onRerun={handleRerun}
      onCreateTaskFromIssue={handleCreateTaskFromIssue}
    />
  )
}
