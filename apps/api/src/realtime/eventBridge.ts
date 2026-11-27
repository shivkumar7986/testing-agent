import { EventEmitter } from 'node:events'
import type { Server } from 'socket.io'

const emitter = new EventEmitter()

export function emitRunEvent(runId: string, event: string, payload: unknown) {
  emitter.emit('run', { runId, event, payload })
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
