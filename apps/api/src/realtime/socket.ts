import type http from 'node:http'
import { Server } from 'socket.io'
import jwt from 'jsonwebtoken'
import { env } from '../config/env'
import { isAllowedWebOrigin } from '../config/cors'
import { getLatestRunFrame } from './eventBridge'
import type { AuthPayload } from '../middleware/auth'

export function initSocket(server: http.Server) {
  const io = new Server(server, {
    cors: {
      origin: (origin, cb) => cb(null, isAllowedWebOrigin(origin)),
      credentials: true,
    },
  })

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined
    if (!token) return next(new Error('Unauthorized'))
    try {
      const payload = jwt.verify(token, env.JWT_SECRET) as AuthPayload
      socket.data.user = payload
      next()
    } catch {
      next(new Error('Unauthorized'))
    }
  })

  io.on('connection', (socket) => {
    socket.on('join:run', (runId: string) => {
      socket.join(`run:${runId}`)
      const frame = getLatestRunFrame(runId)
      if (frame) {
        socket.emit('run.frame', { image: frame })
      }
    })
    socket.on('leave:run', (runId: string) => {
      socket.leave(`run:${runId}`)
    })
    socket.on('join:job', (jobId: string) => {
      socket.join(`job:${jobId}`)
    })
  })

  return io
}

