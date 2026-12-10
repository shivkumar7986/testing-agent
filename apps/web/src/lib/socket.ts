'use client'

import { useEffect, useState } from 'react'
import { io } from 'socket.io-client'
import { mockSocket } from '@/mocks/mockSocket'
import type { Run, StepLog } from '@/mocks/data/runs.mock'
import { apiClient } from '@/lib/apiClient'
import { getWsUrl } from '@/lib/apiBase'
import { useAuthStore } from '@/stores/auth.store'
import type { CredentialPrompt, OtpPrompt, RunOverviewSummary } from '@testing-agent/shared'

const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS === 'true'
const isActiveRun = (status: string) => status === 'running' || status === 'queued'
type RunFinishedPayload = Omit<Run, 'overview'> & { overview?: RunOverviewSummary | null }

export interface LivePointerEvent {
  xPct: number
  yPct: number
  kind: 'click' | 'fill' | 'select'
  label?: string
  ts: number
}

export interface LiveThoughtEvent {
  stepId: string
  thought: string
  actions: string[]
  checklistItemId?: string
  ts: number
}

export function useRunSocket(runId: string) {
  const accessToken = useAuthStore((s) => s.accessToken)
  const [run, setRun] = useState<Run | null>(null)
  const [isLive, setIsLive] = useState(false)
  const [liveFrame, setLiveFrame] = useState<string | null>(null)
  const [livePointer, setLivePointer] = useState<LivePointerEvent | null>(null)
  const [liveThoughts, setLiveThoughts] = useState<LiveThoughtEvent[]>([])
  const [pendingApproval, setPendingApproval] = useState<{
    approvalId: string
    runId: string
    action: any
    elementLabel: string
    reason: string
    expiresAt: string
    ttlMs?: number
  } | null>(null)
  const [pendingCredentialPrompt, setPendingCredentialPrompt] = useState<CredentialPrompt | null>(null)
  const [pendingOtpPrompt, setPendingOtpPrompt] = useState<OtpPrompt | null>(null)
  const [savedCredentialNotice, setSavedCredentialNotice] = useState<{
    websiteId: string
    roleName: string
    username: string
    receivedAt: number
  } | null>(null)

  useEffect(() => {
    let mounted = true
    let socket: ReturnType<typeof io> | null = null
    let unsubscribe: (() => void) | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let pollErrorLogged = false
    setLivePointer(null)
    setLiveThoughts([])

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

    const syncPendingPrompts = (
      r: Run & {
        pendingApproval?: {
          approvalId: string
          runId: string
          action: any
          elementLabel: string
          reason: string
          expiresAt: string
          ttlMs?: number
        } | null
        pendingCredentialPrompt?: CredentialPrompt | null
        pendingOtpPrompt?: OtpPrompt | null
      }
    ) => {
      if (!isActiveRun(r.status)) {
        setPendingApproval(null)
        setPendingCredentialPrompt(null)
        setPendingOtpPrompt(null)
        return
      }
      if ('pendingApproval' in r) {
        const nextApproval = r.pendingApproval ?? null
        setPendingApproval((prev) =>
          prev && nextApproval && prev.approvalId === nextApproval.approvalId ? prev : nextApproval
        )
      }
      if ('pendingCredentialPrompt' in r) {
        const nextCred = r.pendingCredentialPrompt ?? null
        setPendingCredentialPrompt((prev) =>
          prev && nextCred && prev.requestId === nextCred.requestId ? prev : nextCred
        )
      }
      if ('pendingOtpPrompt' in r) {
        const nextOtp = r.pendingOtpPrompt ?? null
        setPendingOtpPrompt((prev) =>
          prev && nextOtp && prev.requestId === nextOtp.requestId ? prev : nextOtp
        )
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
          } else if (event === 'run.pointer') {
            const p = payload as LivePointerEvent
            if (p && typeof p.xPct === 'number' && typeof p.yPct === 'number') {
              setLivePointer({ ...p })
            }
          } else if (event === 'run.thought') {
            const p = payload as LiveThoughtEvent
            if (p?.stepId) {
              setLiveThoughts((prev) => {
                const idx = prev.findIndex((t) => t.stepId === p.stepId)
                if (idx >= 0) {
                  const next = [...prev]
                  next[idx] = p
                  return next
                }
                return [...prev, p]
              })
            }
          } else if (event === 'run.credential_required') {
            const p = payload as CredentialPrompt
            if (p?.runId === runId || p?.requestId) setPendingCredentialPrompt(p)
          } else if (event === 'run.credential_resolved') {
            const p = payload as { requestId?: string }
            setPendingCredentialPrompt((prev) =>
              prev && (!p?.requestId || prev.requestId === p.requestId) ? null : prev
            )
          } else if (event === 'run.otp_required') {
            const p = payload as OtpPrompt
            if (p?.runId === runId || p?.requestId) setPendingOtpPrompt(p)
          } else if (event === 'run.otp_resolved') {
            const p = payload as { requestId?: string }
            setPendingOtpPrompt((prev) =>
              prev && (!p?.requestId || prev.requestId === p.requestId) ? null : prev
            )
          } else if (event === 'run.credential_saved') {
            const p = payload as { websiteId?: string; roleName?: string; username?: string }
            if (p?.username) {
              setSavedCredentialNotice({
                websiteId: p.websiteId || '',
                roleName: p.roleName || 'User',
                username: p.username,
                receivedAt: Date.now(),
              })
            }
          } else if (event === 'run.finished') {
            setIsLive(false)
            setLivePointer(null)
            setPendingApproval(null)
            setPendingCredentialPrompt(null)
            setPendingOtpPrompt(null)
            setRun({ ...(payload as RunFinishedPayload) })
            stopRealtime()
          } else if (event === 'run.cancelled') {
            setIsLive(false)
            setLivePointer(null)
            setPendingApproval(null)
            setPendingCredentialPrompt(null)
            setPendingOtpPrompt(null)
            setRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev))
            hydrateFinishedRun()
            stopRealtime()
          }
        })
        return
      }

      let socketConnected = false
      let lastPollAt = 0

      socket = io(getWsUrl(), {
        auth: { token: accessToken },
        reconnectionAttempts: 5,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
      })

      socket.on('connect', () => {
        socketConnected = true
        socket?.emit('join:run', runId)
      })
      socket.on('disconnect', () => {
        socketConnected = false
      })
      socket.on('connect_error', () => {
        socketConnected = false
      })
      socket.io.on('reconnect_failed', () => {
        socketConnected = false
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
      socket.on('run.pointer', (payload: LivePointerEvent) => {
        if (
          mounted &&
          payload &&
          typeof payload.xPct === 'number' &&
          typeof payload.yPct === 'number'
        ) {
          setLivePointer({ ...payload })
        }
      })
      socket.on('run.thought', (payload: LiveThoughtEvent) => {
        if (mounted && payload?.stepId) {
          setLiveThoughts((prev) => {
            const idx = prev.findIndex((t) => t.stepId === payload.stepId)
            if (idx >= 0) {
              const next = [...prev]
              next[idx] = payload
              return next
            }
            return [...prev, payload]
          })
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
      socket.on('run.credential_required', (payload: CredentialPrompt) => {
        if (mounted && (payload?.runId === runId || payload?.requestId)) {
          setPendingCredentialPrompt(payload)
        }
      })
      socket.on('run.credential_resolved', (payload: { requestId?: string }) => {
        if (mounted) {
          setPendingCredentialPrompt((prev) =>
            prev && (!payload?.requestId || prev.requestId === payload.requestId) ? null : prev
          )
        }
      })
      socket.on('run.otp_required', (payload: OtpPrompt) => {
        if (mounted && (payload?.runId === runId || payload?.requestId)) {
          setPendingOtpPrompt(payload)
        }
      })
      socket.on('run.otp_resolved', (payload: { requestId?: string }) => {
        if (mounted) {
          setPendingOtpPrompt((prev) =>
            prev && (!payload?.requestId || prev.requestId === payload.requestId) ? null : prev
          )
        }
      })
      socket.on(
        'run.credential_saved',
        (payload: { websiteId?: string; roleName?: string; username?: string }) => {
          if (mounted && payload?.username) {
            setSavedCredentialNotice({
              websiteId: payload.websiteId || '',
              roleName: payload.roleName || 'User',
              username: payload.username,
              receivedAt: Date.now(),
            })
          }
        }
      )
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
          setLivePointer(null)
          setPendingApproval(null)
          setPendingCredentialPrompt(null)
          setPendingOtpPrompt(null)
          setRun((prev) => ({ ...(prev || {}), ...payload }))
          stopRealtime()
        }
      })
      socket.on('run.cancelled', () => {
        if (mounted) {
          setIsLive(false)
          setLiveFrame(null)
          setLivePointer(null)
          setPendingApproval(null)
          setPendingCredentialPrompt(null)
          setPendingOtpPrompt(null)
          setRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev))
          hydrateFinishedRun()
          stopRealtime()
        }
      })

      poll = setInterval(() => {
        if (socketConnected && Date.now() - lastPollAt < 12_000) return
        lastPollAt = Date.now()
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
            syncPendingPrompts(r as any)
            if (!isActiveRun(r.status)) {
              setIsLive(false)
              setLiveFrame(null)
              setLivePointer(null)
              setPendingApproval(null)
              setPendingCredentialPrompt(null)
              setPendingOtpPrompt(null)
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
        syncPendingPrompts(r as any)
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

  return {
    run,
    isLive,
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
  }
}
