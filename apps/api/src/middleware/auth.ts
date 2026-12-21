// Verifies JWT access and media tokens against active database sessions.
// Exports `verifySessionToken`, `requireAuth`, `requireMediaAuth`, and `MEDIA_COOKIE`.
import type { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { prisma } from '@testing-agent/db'
import { env } from '../config/env'
import { AppError } from '../utils/errors'

// --- Types & Constants ---

export const MEDIA_COOKIE = 'media_token'

export interface AuthPayload {
  sub: string
  sid: string
  email: string
  name: string
  role: 'admin' | 'qa_lead' | 'qa_engineer'
}

type VerifiedJwtPayload = AuthPayload & { type?: string }

// --- Helpers ---

// Extracts a Bearer token from the Authorization header when present.
function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) return null
  return header.slice(7).trim() || null
}

// Extracts media auth token from Authorization header, `?token=` query param, or HttpOnly media cookie.
function extractMediaToken(req: Request): string | null {
  if (req.headers.authorization !== undefined) {
    return extractBearerToken(req)
  }
  if (req.query.token !== undefined) {
    return typeof req.query.token === 'string' ? req.query.token.trim() || null : null
  }
  const cookieToken = req.cookies?.[MEDIA_COOKIE]
  return typeof cookieToken === 'string' ? cookieToken.trim() || null : null
}

// --- Public API ---

// Verifies a signed JWT and enforces DB session revocation, expiry, and active user status.
export async function verifySessionToken(
  token: string,
  options: { allowMediaScope?: boolean } = {}
): Promise<AuthPayload> {
  const payload = jwt.verify(token, env.JWT_SECRET) as VerifiedJwtPayload
  if (!payload || typeof payload !== 'object' || typeof payload.sid !== 'string' || !payload.sid) {
    throw new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token')
  }
  if (payload.type === 'refresh') {
    throw new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token')
  }
  if (payload.type === 'media' && !options.allowMediaScope) {
    throw new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token')
  }
  if (payload.type && payload.type !== 'access' && payload.type !== 'media') {
    throw new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token')
  }

  const session = await prisma.session.findUnique({
    where: { id: payload.sid },
    include: { user: { select: { isActive: true, role: true } } },
  })

  if (!session || session.revokedAt || session.expiresAt < new Date() || !session.user.isActive) {
    throw new AppError(401, 'SESSION_REVOKED', 'Session expired or revoked')
  }
  if (session.userId && payload.sub && session.userId !== payload.sub) {
    throw new AppError(401, 'SESSION_REVOKED', 'Session expired or revoked')
  }

  const { type: _tokenType, ...authClaims } = payload
  return { ...authClaims, role: session.user.role }
}

// --- Middleware ---

// Enforces Bearer token authentication with live DB session validation on API routes.
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = extractBearerToken(req)
  if (!token) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing access token'))
  }
  try {
    req.user = await verifySessionToken(token)
    next()
  } catch (err) {
    if (err instanceof AppError) return next(err)
    next(new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token'))
  }
}

// Enforces authentication on media routes via Bearer header, `?token=` JWT, or HttpOnly media cookie.
export async function requireMediaAuth(req: Request, _res: Response, next: NextFunction) {
  const token = extractMediaToken(req)
  if (!token) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing access token'))
  }
  try {
    req.user = await verifySessionToken(token, { allowMediaScope: true })
    next()
  } catch (err) {
    if (err instanceof AppError) return next(err)
    next(new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token'))
  }
}
