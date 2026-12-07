'use client'

import { useEffect, useState } from 'react'
import { io } from 'socket.io-client'
import { mockSocket } from '@/mocks/mockSocket'
import type { Run, StepLog } from '@/mocks/data/runs.mock'
import { apiClient } from '@/lib/apiClient'
import { getWsUrl } from '@/lib/apiBase'
import { useAuthStore } from '@/stores/auth.store'
import type { RunOverviewSummary } from '@testing-agent/shared'

const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS !== 'false'
const isActiveRun = (status: string) => status === 'running' || status === 'queued'
type RunFinishedPayload = Omit<Run, 'overview'> & { overview?: RunOverviewSummary | null }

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
    let socket: ReturnType<typeof io> | null = null
    let unsubscribe: (() => void) | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let pollErrorLogged = false

    const stopRealtime = () => {
      if (poll) {
        clearInterval(poll)
        poll = null
      }
      if (unsubscribe) {
        unsubscribe()
        unsubscribe = null
      }
      if (socket) {
        socket.disconnect()
        socket = null
      }
    }

    const hydrateFinishedRun = () => {
      apiClient
        .getRunById(runId)
        .then((finishedRun) => {
          if (mounted && finishedRun) setRun({ ...finishedRun })
        })
        .catch((err) => {
          if (mounted) console.error('Failed to hydrate the finished run.', err)
        })
    }

    const startRealtime = () => {
      if (USE_MOCKS) {
        unsubscribe = mockSocket.subscribe(`run:${runId}`, (event, payload) => {
          if (!mounted) return
          if (event === 'run.started') {
            setIsLive(true)
            setRun((prev) => (prev ? { ...prev, status: 'running' } : prev))
          } else if (event === 'step.finished') {
            setRun((prev) => (prev ? { ...prev, stepLogs: [...prev.stepLogs, payload as StepLog] } : prev))
          } else if (event === 'run.finished') {
            setIsLive(false)
            setRun({ ...(payload as RunFinishedPayload) })
            stopRealtime()
          } else if (event === 'run.cancelled') {
            setIsLive(false)
            setRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev))
            hydrateFinishedRun()
            stopRealtime()
          }
        })
        return
      }

      socket = io(getWsUrl(), {
        auth: { token: accessToken },
        reconnectionAttempts: 5,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
      })

      socket.on('connect', () => socket?.emit('join:run', runId))
      socket.io.on('reconnect_failed', () => {
        console.warn('Run live updates could not connect; continuing with HTTP polling.')
      })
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
      socket.on('run.finished', (payload: RunFinishedPayload) => {
        if (mounted) {
          setIsLive(false)
          setLiveFrame(null)
          setRun((prev) => ({ ...(prev || {}), ...payload }))
          stopRealtime()
        }
      })
      socket.on('run.cancelled', () => {
        if (mounted) {
          setIsLive(false)
          setLiveFrame(null)
          setRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev))
          hydrateFinishedRun()
          stopRealtime()
        }
      })

      poll = setInterval(() => {
        apiClient
          .getRunById(runId)
          .then((r) => {
            if (!mounted || !r) return
            pollErrorLogged = false
            setRun({ ...r })
            const latestFrame = (r as Run & { latestFrame?: string | null }).latestFrame
            if (typeof latestFrame === 'string' && latestFrame) {
              setLiveFrame(latestFrame)
            }
            if (!isActiveRun(r.status)) {
              setIsLive(false)
              setLiveFrame(null)
              stopRealtime()
            }
          })
          .catch((err) => {
            if (!pollErrorLogged) {
              console.error('Run HTTP polling fallback failed.', err)
              pollErrorLogged = true
            }
          })
      }, 2000)
    }

    apiClient
      .getRunById(runId)
      .then((r) => {
        if (!mounted || !r) return
        setRun({ ...r })
        const latestFrame = (r as Run & { latestFrame?: string | null }).latestFrame
        if (typeof latestFrame === 'string' && latestFrame) {
          setLiveFrame(latestFrame)
        }
        if (isActiveRun(r.status)) {
          setIsLive(true)
          startRealtime()
        } else {
          setIsLive(false)
        }
      })
      .catch((err) => {
        if (mounted) console.error('Failed to load run before connecting live updates.', err)
      })

    return () => {
      mounted = false
      stopRealtime()
    }
  }, [runId, accessToken])

  return { run, isLive, setRun, liveFrame, pendingApproval, setPendingApproval }
}
