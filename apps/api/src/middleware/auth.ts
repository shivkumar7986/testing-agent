import type { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { prisma } from '@testing-agent/db'
import { env } from '../config/env'
import { AppError } from '../utils/errors'

export interface AuthPayload {
  sub: string
  sid: string
  email: string
  name: string
  role: 'admin' | 'qa_lead' | 'qa_engineer'
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing access token'))
  }
  try {
    const token = header.slice(7)
    const payload = jwt.verify(token, env.JWT_SECRET) as AuthPayload

    const session = await prisma.session.findUnique({
      where: { id: payload.sid },
      include: { user: { select: { isActive: true, role: true } } },
    })

    if (!session || session.revokedAt || session.expiresAt < new Date() || !session.user.isActive) {
      return next(new AppError(401, 'SESSION_REVOKED', 'Session expired or revoked'))
    }

    req.user = { ...payload, role: session.user.role }
    next()
  } catch {
    next(new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token'))
  }
}
