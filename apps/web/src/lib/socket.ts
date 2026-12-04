'use client'

import { useEffect, useState } from 'react'
import { io } from 'socket.io-client'
import { mockSocket } from '@/mocks/mockSocket'
import type { Run, StepLog } from '@/mocks/data/runs.mock'
import { apiClient } from '@/lib/apiClient'
import { getWsUrl } from '@/lib/apiBase'
import { useAuthStore } from '@/stores/auth.store'

const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS !== 'false'

export function useRunSocket(runId: string) {
  const accessToken = useAuthStore((s) => s.accessToken)
  const [run, setRun] = useState<Run | null>(null)
  const [isLive, setIsLive] = useState(false)
  const [liveFrame, setLiveFrame] = useState<string | null>(null)
  const [pendingApproval, setPendingApproval] = useState<{
    approvalId: string
    runId: string
    action: any
    elementLabel: string
    reason: string
    expiresAt: string
  } | null>(null)

  useEffect(() => {
    let mounted = true

    apiClient.getRunById(runId).then((r) => {
      if (mounted && r) {
        setRun({ ...r })
        if (typeof (r as any).latestFrame === 'string' && (r as any).latestFrame) {
          setLiveFrame((r as any).latestFrame)
        }
        if (r.status === 'running' || r.status === 'queued') {
          setIsLive(true)
        }
      }
    })

    if (USE_MOCKS) {
      const unsubscribe = mockSocket.subscribe(`run:${runId}`, (event, payload) => {
        if (!mounted) return
        if (event === 'run.started') {
          setIsLive(true)
          setRun((prev) => (prev ? { ...prev, status: 'running' } : prev))
        } else if (event === 'step.finished') {
          setRun((prev) => (prev ? { ...prev, stepLogs: [...prev.stepLogs, payload as StepLog] } : prev))
        } else if (event === 'run.finished') {
          setIsLive(false)
          setRun({ ...(payload as Run) })
        } else if (event === 'run.cancelled') {
          setIsLive(false)
          setRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev))
        }
      })

      return () => {
        mounted = false
        unsubscribe()
      }
    }

    const socket = io(getWsUrl(), {
      auth: { token: accessToken },
      transports: ['polling'],
    })

    socket.on('connect', () => socket.emit('join:run', runId))
    socket.on('run.started', () => {
      if (mounted) {
        setIsLive(true)
        setRun((prev) => (prev ? { ...prev, status: 'running' } : prev))
      }
    })
    socket.on('step.finished', (payload: StepLog) => {
      if (mounted) {
        setRun((prev) => {
          if (!prev) return prev
          const exists = (prev.stepLogs || []).some((s) => s.id === payload.id)
          if (exists) return prev
          return { ...prev, stepLogs: [...(prev.stepLogs || []), payload] }
        })
      }
    })
    socket.on('run.frame', (payload: { image?: string }) => {
      if (mounted && payload?.image) {
        setLiveFrame(payload.image)
      }
    })
    socket.on('run.scope', (payload: any) => {
      if (mounted) {
        setRun((prev) => (prev ? { ...prev, testScope: payload } : prev))
      }
    })
    socket.on('run.approval_required', (payload: any) => {
      if (payload?.runId === runId || payload?.approvalId) {
        setPendingApproval(payload)
      }
    })
    socket.on('run.approval_resolved', (payload: any) => {
      setPendingApproval((prev) =>
        prev && (!payload?.approvalId || prev.approvalId === payload.approvalId) ? null : prev
      )
    })
    socket.on('run.checklist', (payload: any) => {
      if (mounted) {
        setRun((prev) => (prev ? { ...prev, testScope: payload } : prev))
      }
    })
    socket.on('run.budget', (payload: any) => {
      if (mounted) {
        setRun((prev) => (prev ? { ...prev, budgetState: payload } : prev))
      }
    })
    socket.on('run.finding', (payload: any) => {
      if (mounted && payload) {
        setRun((prev) => {
          if (!prev) return prev
          const existing = prev.findings || []
          if (payload.id && existing.some((f) => f.id === payload.id)) return prev
          return { ...prev, findings: [...existing, payload] }
        })
      }
    })
    socket.on('run.finished', (payload: Run) => {
      if (mounted) {
        setIsLive(false)
        setLiveFrame(null)
        setRun((prev) => ({ ...(prev || {}), ...payload }))
      }
    })
    socket.on('run.cancelled', () => {
      if (mounted) {
        setIsLive(false)
        setLiveFrame(null)
        setRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev))
      }
    })

    // Fallback polling while queued/running so steps and live frames never get missed
    const poll = setInterval(() => {
      apiClient.getRunById(runId).then((r) => {
        if (!mounted || !r) return
        setRun({ ...r })
        if (typeof (r as any).latestFrame === 'string' && (r as any).latestFrame) {
          setLiveFrame((r as any).latestFrame)
        }
        if (r.status !== 'running' && r.status !== 'queued') {
          setIsLive(false)
          setLiveFrame(null)
          clearInterval(poll)
        }
      }).catch(() => {})
    }, 2000)

    return () => {
      mounted = false
      clearInterval(poll)
      socket.emit('leave:run', runId)
      socket.disconnect()
    }
  }, [runId, accessToken])

  return { run, isLive, setRun, liveFrame, pendingApproval, setPendingApproval }
}
