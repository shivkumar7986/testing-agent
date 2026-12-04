import { EventEmitter } from 'node:events'
import type { Server } from 'socket.io'

const emitter = new EventEmitter()
const latestFrames = new Map<string, string>()

export function emitRunEvent(runId: string, event: string, payload: unknown) {
  if (event === 'run.frame' && payload && typeof (payload as any).image === 'string') {
    latestFrames.set(runId, (payload as any).image)
  } else if (event === 'run.finished' || event === 'run.cancelled') {
    latestFrames.delete(runId)
  }
  emitter.emit('run', { runId, event, payload })
}

export function getLatestRunFrame(runId: string): string | undefined {
  return latestFrames.get(runId)
}

export function emitJobEvent(jobId: string, event: string, payload: unknown) {
  emitter.emit('job', { jobId, event, payload })
}

export function startEventBridge(io: Server) {
  emitter.on('run', ({ runId, event, payload }) => {
    io.to(`run:${runId}`).emit(event, payload)
  })
  emitter.on('job', ({ jobId, event, payload }) => {
    io.to(`job:${jobId}`).emit(event, payload)
  })
}
