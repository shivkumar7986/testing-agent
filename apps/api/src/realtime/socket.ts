// Configures the Socket.IO server with strict CORS, active DB session verification, and run room joins.
// Exports `initSocket`.
import type http from 'node:http'
import { Server } from 'socket.io'
import { isAllowedWebOrigin } from '../config/cors'
import { verifySessionToken, type AuthPayload } from '../middleware/auth'
import { assertRunAccess } from '../middleware/runAccess'
import { getLatestRunFrame } from './eventBridge'
import {
  getPendingApprovalPrompt,
  getPendingCredentialPrompt,
  getPendingOtpPrompt,
} from '../queues/producers'

// --- Socket Initialization ---

// Initializes the authenticated Socket.IO server on the given HTTP server.
export function initSocket(server: http.Server) {
  const io = new Server(server, {
    cors: {
      origin: (origin, cb) => cb(null, isAllowedWebOrigin(origin)),
      credentials: true,
    },
  })

  io.use(async (socket, next) => {
    const token =
      typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token.trim() : ''
    if (!token) return next(new Error('Unauthorized'))
    try {
      socket.data.user = await verifySessionToken(token)
      next()
    } catch {
      next(new Error('Unauthorized'))
    }
  })

  io.on('connection', (socket) => {
    if (socket.data.user?.sub) {
      socket.join(`user:${socket.data.user.sub}`)
    }
    socket.on('join:run', async (runId: string) => {
      try {
        await assertRunAccess(socket.data.user as AuthPayload | undefined, runId, 'read')
      } catch {
        return
      }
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
