import { EventEmitter } from 'node:events'
import type { Server } from 'socket.io'

const emitter = new EventEmitter()
const latestFrames = new Map<string, string>()
const runOwners = new Map<string, string>()

export function registerRunOwner(runId: string, ownerUserId?: string | null) {
  if (ownerUserId) {
    runOwners.set(runId, ownerUserId)
  }
}

export function emitRunEvent(
  runId: string,
  event: string,
  payload: unknown,
  ownerUserId?: string | null
) {
  if (ownerUserId) {
    runOwners.set(runId, ownerUserId)
  }
  const resolvedOwnerUserId = ownerUserId || runOwners.get(runId) || undefined

  if (event === 'run.frame' && payload && typeof (payload as any).image === 'string') {
    latestFrames.set(runId, (payload as any).image)
  } else if (event === 'run.finished' || event === 'run.cancelled') {
    latestFrames.delete(runId)
    runOwners.delete(runId)
  }

  emitter.emit('run', { runId, event, payload, ownerUserId: resolvedOwnerUserId })
}

export function getLatestRunFrame(runId: string): string | undefined {
  return latestFrames.get(runId)
}

const GLOBAL_ALERT_EVENTS = new Set([
  'run.finished',
  'run.cancelled',
  'run.approval_required',
  'run.approval_resolved',
  'run.credential_required',
  'run.credential_resolved',
  'run.otp_required',
  'run.otp_resolved',
])

function compactAlertPayload(event: string, payload: any): unknown {
  if (event !== 'run.finished' && event !== 'run.cancelled') {
    return payload
  }
  return {
    id: payload?.id,
    runNumber: payload?.runNumber,
    taskId: payload?.taskId,
    taskTitle: payload?.taskTitle,
    websiteName: payload?.websiteName,
    status: payload?.status,
    passRate: payload?.passRate,
    overview: payload?.overview
      ? {
          verdict: payload.overview.verdict,
          headline: payload.overview.headline,
        }
      : undefined,
  }
}

export function startEventBridge(io: Server) {
  emitter.on('run', ({ runId, event, payload, ownerUserId }) => {
    io.to(`run:${runId}`).emit(event, payload)
    if (GLOBAL_ALERT_EVENTS.has(event) && ownerUserId) {
      io.to(`user:${ownerUserId}`).emit('alert.event', {
        runId,
        event,
        payload: compactAlertPayload(event, payload),
      })
    }
  })
}
