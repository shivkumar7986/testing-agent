'use client'

import React, { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import type { CredentialResponse, OtpResponse } from '@testing-agent/shared'
import { RunExecutionView } from '@/components/domain/RunExecutionView'
import { Skeleton } from '@/components/ui/skeleton'
import { useRunSocket } from '@/lib/socket'
import { apiClient, fetchIssueTaskDraft } from '@/lib/apiClient'
import type { IssueView } from '@/lib/reportModel'
import { useUIStore } from '@/stores/ui.store'
import { mockSocket } from '@/mocks/mockSocket'
import { toast } from 'sonner'

export default function RunPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const openFormDrawer = useUIStore((s) => s.openFormDrawer)
  const {
    run,
    setRun,
    liveFrame,
    livePointer,
    liveThoughts,
    pendingApproval,
    setPendingApproval,
    pendingCredentialPrompt,
    setPendingCredentialPrompt,
    pendingOtpPrompt,
    setPendingOtpPrompt,
    savedCredentialNotice,
    setSavedCredentialNotice,
  } = useRunSocket(params.id)
  const [approvalBusy, setApprovalBusy] = useState(false)
  const [credentialBusy, setCredentialBusy] = useState(false)
  const [otpBusy, setOtpBusy] = useState(false)

  useEffect(() => {
    if (!savedCredentialNotice) return
    toast.success(
      `Auto-saved credentials for ${savedCredentialNotice.username} (${savedCredentialNotice.roleName}) to Website Config`
    )
  }, [savedCredentialNotice])

  if (!run) {
    return (
      <div className="animate-enter space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-4 w-14" />
              <Skeleton className="h-5 w-24" />
            </div>
            <Skeleton className="h-7 w-72" />
          </div>
          <div className="flex items-center gap-5">
            <Skeleton className="h-9 w-12" />
            <Skeleton className="h-9 w-12" />
            <Skeleton className="h-9 w-12" />
            <Skeleton className="h-9 w-16" />
            <Skeleton className="h-8 w-24 rounded-md" />
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-8 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
            <Skeleton className="h-7 w-full" />
            <Skeleton className="h-[320px] w-full rounded-lg" />
          </div>
          <div className="lg:col-span-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
            <Skeleton className="h-5 w-40" />
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="flex items-start gap-2.5 pt-2">
                <Skeleton className="h-4 w-4 rounded-full shrink-0" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-4/5" />
                  <Skeleton className="h-2.5 w-20" />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-3">
          <div className="flex items-center gap-6 border-b border-[var(--border)] pb-2.5">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-16" />
          </div>
          {[0, 1, 2].map((idx) => (
            <div
              key={idx}
              className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2"
            >
              <Skeleton className="h-3 w-48" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ))}
        </div>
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

  async function handleCredentialSubmit(payload: CredentialResponse) {
    if (!run || !pendingCredentialPrompt || credentialBusy) return
    setCredentialBusy(true)
    try {
      await apiClient.respondToRunCredential(run.id, pendingCredentialPrompt.requestId, payload)
      setPendingCredentialPrompt(null)
      if (payload.action === 'use_dummy') {
        toast.info('Skipped — continuing with dummy registration details')
      } else if (payload.action === 'cancel') {
        toast.info('Login credential prompt skipped')
      }
    } catch (err: any) {
      toast.error(err?.message || 'Credential request expired or could not be submitted')
      setPendingCredentialPrompt(null)
    } finally {
      setCredentialBusy(false)
    }
  }

  async function handleOtpSubmit(payload: OtpResponse) {
    if (!run || !pendingOtpPrompt || otpBusy) return
    setOtpBusy(true)
    try {
      await apiClient.respondToRunOtp(run.id, pendingOtpPrompt.requestId, payload)
      setPendingOtpPrompt(null)
      if (payload.action === 'cancel') {
        toast.info('OTP verification skipped')
      }
    } catch (err: any) {
      toast.error(err?.message || 'OTP request expired or could not be submitted')
      setPendingOtpPrompt(null)
    } finally {
      setOtpBusy(false)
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
    if (process.env.NEXT_PUBLIC_USE_MOCKS !== 'true') {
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

  async function handleCreateTaskFromIssue(issue: IssueView) {
    if (!issue.trackedIssueId) return
    const draft = await fetchIssueTaskDraft(issue.trackedIssueId)
    openFormDrawer('create-task', { initialDraft: draft })
  }

  return (
    <RunExecutionView
      variant="run"
      run={run}
      liveFrame={liveFrame}
      livePointer={livePointer}
      liveThoughts={liveThoughts}
      pendingApproval={pendingApproval}
      approvalBusy={approvalBusy}
      onApprovalDecision={handleApprovalDecision}
      pendingCredentialPrompt={pendingCredentialPrompt}
      credentialBusy={credentialBusy}
      onCredentialSubmit={handleCredentialSubmit}
      pendingOtpPrompt={pendingOtpPrompt}
      otpBusy={otpBusy}
      onOtpSubmit={handleOtpSubmit}
      savedCredentialNotice={savedCredentialNotice}
      onDismissSavedCredential={() => setSavedCredentialNotice(null)}
      onCancel={handleCancel}
      onRerun={handleRerun}
      onCreateTaskFromIssue={handleCreateTaskFromIssue}
    />
  )
}
