'use client'

import React, { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { RunExecutionView } from '@/components/domain/RunExecutionView'
import { useRunSocket } from '@/lib/socket'
import { apiClient } from '@/lib/apiClient'
import { mockSocket } from '@/mocks/mockSocket'
import { toast } from 'sonner'

export default function RunPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const { run, setRun, liveFrame, pendingApproval, setPendingApproval } = useRunSocket(params.id)
  const [approvalBusy, setApprovalBusy] = useState(false)

  useEffect(() => {
    if (
      process.env.NEXT_PUBLIC_USE_MOCKS !== 'false' &&
      run &&
      run.status === 'running' &&
      run.stepLogs.length === 0 &&
      run.planId
    ) {
      apiClient.getPlanById(run.planId).then((plan) => {
        if (plan) {
          mockSocket.startLiveRunSimulation(run.id, plan)
        }
      })
    }
  }, [run])

  if (!run) {
    return (
      <div className="py-12 text-center text-[var(--text-muted)]">
        Loading execution run...
      </div>
    )
  }

  async function handleApprovalDecision(approved: boolean) {
    if (!run || !pendingApproval || approvalBusy) return
    setApprovalBusy(true)
    try {
      await apiClient.respondToApproval(run.id, pendingApproval.approvalId, approved)
      setPendingApproval(null)
    } catch {
      setPendingApproval(null)
    } finally {
      setApprovalBusy(false)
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

  async function handleCancel() {
    if (!run) return
    if (process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
      try {
        const updated = await (apiClient as any).cancelRun(run.id)
        setRun((prev) => (prev ? { ...prev, ...updated, status: 'cancelled' } : prev))
        toast.info('Run execution stopped')
      } catch (err: any) {
        toast.error(err?.message || 'Failed to stop run')
      }
      return
    }
    mockSocket.stopRunSimulation(run.id)
    toast.info('Run execution stopped')
  }

  async function handleAddQaNote(logId: string, note: string) {
    if (!run) return
    await (apiClient as any).addQaNoteToStepLog(run.id, logId, note, 'QA User')
    const refreshed = await apiClient.getRunById(run.id)
    if (refreshed) setRun(refreshed)
    toast.success('Note added')
  }

  return (
    <RunExecutionView
      variant="run"
      run={run}
      liveFrame={liveFrame}
      pendingApproval={pendingApproval}
      approvalBusy={approvalBusy}
      onApprovalDecision={handleApprovalDecision}
      onCancel={handleCancel}
      onRerun={handleRerun}
      onAddQaNote={handleAddQaNote}
    />
  )
}
