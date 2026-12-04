'use client'

import React, { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { apiClient } from '@/lib/apiClient'
import type { Run } from '@/mocks/data/runs.mock'
import { RunExecutionView } from '@/components/domain/RunExecutionView'
import { toast } from 'sonner'

export default function ReportDetailPage({ params }: { params: { id: string } }) {
  const router = useRouter()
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

  return <RunExecutionView variant="report" run={run} onRerun={handleRerun} />
}
