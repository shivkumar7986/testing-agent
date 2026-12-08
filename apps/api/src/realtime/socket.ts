import type http from 'node:http'
import { Server } from 'socket.io'
import jwt from 'jsonwebtoken'
import { prisma } from '@testing-agent/db'
import { env } from '../config/env'
import { isAllowedWebOrigin } from '../config/cors'
import { getLatestRunFrame } from './eventBridge'
import {
  getPendingApprovalPrompt,
  getPendingCredentialPrompt,
  getPendingOtpPrompt,
} from '../queues/producers'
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
    socket.join('alerts:global')
    if (socket.data.user?.sub) {
      socket.join(`user:${socket.data.user.sub}`)
    }
    socket.on('join:run', async (runId: string) => {
      if (typeof runId !== 'string' || !runId || runId.length > 64 || !socket.data.user) {
        return
      }
      const exists = await prisma.run
        .findUnique({ where: { id: runId }, select: { id: true } })
        .catch(() => null)
      if (!exists) return
      socket.join(`run:${runId}`)
      const frame = getLatestRunFrame(runId)
      if (frame) {
        socket.emit('run.frame', { image: frame })
      }
      const pendingApproval = getPendingApprovalPrompt(runId)
      if (pendingApproval) {
        socket.emit('run.approval_required', pendingApproval)
      }
      const pendingCredential = getPendingCredentialPrompt(runId)
      if (pendingCredential) {
        socket.emit('run.credential_required', pendingCredential)
      }
      const pendingOtp = getPendingOtpPrompt(runId)
      if (pendingOtp) {
        socket.emit('run.otp_required', pendingOtp)
      }
    })
    socket.on('leave:run', (runId: string) => {
      socket.leave(`run:${runId}`)
    })
  })

  return io
}
