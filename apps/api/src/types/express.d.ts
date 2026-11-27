import type { AuthPayload } from '../middleware/auth'

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload
      requestId?: string
    }
  }
}

export {}

