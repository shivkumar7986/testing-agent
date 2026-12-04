'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { apiClient } from '@/lib/apiClient'
import type { Run } from '@/mocks/data/runs.mock'
import { Button } from '@/components/ui/button'
import { RunExecutionView } from '@/components/domain/RunExecutionView'
import { toast } from 'sonner'

export default function ReportDetailPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const [run, setRun] = useState<Run | null>(null)
  const [loading, setLoading] = useState(true)
  const [showExportModal, setShowExportModal] = useState(false)
  const [includeMutating, setIncludeMutating] = useState(true)
  const [exportTaskName, setExportTaskName] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exportResult, setExportResult] = useState<{
    targetTaskId: string
    planId: string
    keptSteps: number
    droppedSteps: number
    healedSteps: number
    needsReview: boolean
  } | null>(null)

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

  async function handleExportPlan(e: React.FormEvent) {
    e.preventDefault()
    if (!run || exporting) return
    setExporting(true)
    setExportError(null)
    try {
      const res = await apiClient.exportRunPlan(run.id, {
        includeMutating,
        ...(exportTaskName.trim() ? { taskName: exportTaskName.trim() } : {}),
      })
      setExportResult(res)
    } catch (err: any) {
      setExportError(err?.message || 'Failed to export test plan')
    } finally {
      setExporting(false)
    }
  }

  async function handleRerun() {
    if (!run) return
    try {
      const newRun = await apiClient.rerunRun(run.id)
      toast.success('New run started!')
      router.push(`/runs/${newRun.id}`)
    } catch {
      toast.error('Failed to trigger re-run')
    }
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
    <>
      <RunExecutionView
        variant="report"
        run={run}
        onRerun={handleRerun}
        onOpenExportModal={() => {
          setExportResult(null)
          setExportError(null)
          setExportTaskName(`${run.taskTitle || 'Test'} (Exported Plan)`)
          setShowExportModal(true)
        }}
      />

      {showExportModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-[var(--text)]">
                Export Verified Run to Playwright Plan
              </h3>
              <button
                type="button"
                onClick={() => setShowExportModal(false)}
                className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]"
              >
                Close
              </button>
            </div>

            {exportResult ? (
              <div className="space-y-3">
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-[var(--text)] space-y-1">
                  <div className="font-semibold text-emerald-500">Test Plan Created</div>
                  <div>
                    Kept Steps: <strong>{exportResult.keptSteps}</strong> · Dropped:{' '}
                    <strong>{exportResult.droppedSteps}</strong> · Healed:{' '}
                    <strong>{exportResult.healedSteps}</strong>
                  </div>
                  {exportResult.needsReview && (
                    <div className="text-amber-500 font-medium">
                      Multiple locators were healed automatically — please review steps before approving.
                    </div>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setShowExportModal(false)}>
                    Close
                  </Button>
                  <Button size="sm" asChild>
                    <Link href={`/tasks/${exportResult.targetTaskId}`}>Open Exported Task</Link>
                  </Button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleExportPlan} className="space-y-4">
                <div className="space-y-1">
                  <label className="block text-[12px] font-medium text-[var(--text-muted)]">
                    New Planned Task Name
                  </label>
                  <input
                    type="text"
                    required
                    minLength={3}
                    maxLength={120}
                    value={exportTaskName}
                    onChange={(e) => setExportTaskName(e.target.value)}
                    className="w-full h-9 px-3 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)]"
                  />
                </div>

                <label className="flex items-start gap-2.5 cursor-pointer text-[12px] text-[var(--text)]">
                  <input
                    type="checkbox"
                    checked={includeMutating}
                    onChange={(e) => setIncludeMutating(e.target.checked)}
                    className="mt-0.5 rounded border-[var(--border)]"
                  />
                  <span>
                    Include mutating actions (form submits, saves, creates) in the exported regression plan
                  </span>
                </label>

                {exportError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-500">
                    {exportError}
                  </div>
                )}

                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setShowExportModal(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={exporting}>
                    {exporting ? 'Exporting & Verifying...' : 'Export Plan'}
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  )
}
