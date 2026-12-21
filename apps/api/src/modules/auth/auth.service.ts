// Authenticates users, manages sessions, and signs access, refresh, and media-scoped tokens.
// Exports `authService` consumed by auth routes.
import crypto from 'node:crypto'
import argon2 from 'argon2'
import jwt from 'jsonwebtoken'
import { prisma } from '@testing-agent/db'
import { env } from '../../config/env'
import { hashToken } from '../../utils/crypto'
import { AppError } from '../../utils/errors'

// --- Token Helpers ---

const REFRESH_SECRET = () => env.JWT_REFRESH_SECRET || env.JWT_SECRET

function signAccessToken(user: { id: string; email: string; name: string; role: string }, sessionId: string) {
  return jwt.sign(
    { sub: user.id, sid: sessionId, email: user.email, name: user.name, role: user.role },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] }
  )
}

// Signs a media-scoped JWT tied to the DB session lifetime for browser <img> and <video> tags.
function signMediaToken(user: { id: string; email: string; name: string; role: string }, sessionId: string) {
  return jwt.sign(
    { sub: user.id, sid: sessionId, email: user.email, name: user.name, role: user.role, type: 'media' },
    env.JWT_SECRET,
    { expiresIn: env.SESSION_TTL_HOURS * 3600 }
  )
}

function signRefreshToken(userId: string, sessionId: string) {
  return jwt.sign(
    { sub: userId, sid: sessionId, type: 'refresh', jti: crypto.randomUUID() },
    REFRESH_SECRET(),
    { expiresIn: env.JWT_REFRESH_EXPIRES_IN as jwt.SignOptions['expiresIn'] }
  )
}

// --- Service ---

export const authService = {
  async login(email: string, password: string, meta: { ip?: string; userAgent?: string }) {
    const user = await prisma.user.findUnique({ where: { email } })
    if (!user || !user.isActive) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password')
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Account temporarily locked due to failed logins')
    }

    const valid = await argon2.verify(user.passwordHash, password)
    if (!valid) {
      const nextFails = user.failedLogins + 1
      await prisma.user.update({
        where: { id: user.id },
        data: {
          failedLogins: nextFails,
          lockedUntil: nextFails >= 5 ? new Date(Date.now() + 15 * 60_000) : null,
        },
      })
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password')
    }

    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3600_000)

    const [, session] = await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() },
      }),
      prisma.session.create({
        data: {
          userId: user.id,
          ip: meta.ip,
          userAgent: meta.userAgent?.slice(0, 255),
          expiresAt,
        },
      }),
      prisma.auditLog.create({
        data: {
          userId: user.id,
          actorName: user.name,
          actorRole: user.role,
          action: 'auth.login',
          entityType: 'user',
          entityId: user.id,
          ip: meta.ip,
        },
      }),
    ])

    const accessToken = signAccessToken(user, session.id)
    const refreshToken = signRefreshToken(user.id, session.id)
    const mediaToken = signMediaToken(user, session.id)

    await prisma.session.update({
      where: { id: session.id },
      data: { refreshTokenHash: hashToken(refreshToken) },
    })

    return {
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
      sessionId: session.id,
      accessToken,
      refreshToken,
      mediaToken,
    }
  },

  async refresh(rawRefreshToken: string) {
    let payload: { sub: string; sid: string; type?: string }
    try {
      payload = jwt.verify(rawRefreshToken, REFRESH_SECRET()) as { sub: string; sid: string; type?: string }
    } catch {
      throw new AppError(401, 'INVALID_REFRESH', 'Invalid or expired refresh token')
    }

    if (payload.type !== 'refresh' || !payload.sid) {
      throw new AppError(401, 'INVALID_REFRESH', 'Invalid refresh token')
    }

    const session = await prisma.session.findUnique({
      where: { id: payload.sid },
      include: { user: true },
    })

    if (
      !session ||
      session.revokedAt ||
      session.expiresAt < new Date() ||
      !session.user.isActive ||
      session.refreshTokenHash !== hashToken(rawRefreshToken)
    ) {
      throw new AppError(401, 'SESSION_REVOKED', 'Session expired or revoked')
    }

    const accessToken = signAccessToken(session.user, session.id)
    const nextRefreshToken = signRefreshToken(session.userId, session.id)
    const mediaToken = signMediaToken(session.user, session.id)

    await prisma.session.update({
      where: { id: session.id },
      data: {
        refreshTokenHash: hashToken(nextRefreshToken),
        lastActiveAt: new Date(),
      },
    })

    return {
      user: {
        id: session.user.id,
        name: session.user.name,
        email: session.user.email,
        role: session.user.role,
      },
      accessToken,
      refreshToken: nextRefreshToken,
      mediaToken,
    }
  },

  async logout(sessionId: string) {
    await prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), refreshTokenHash: null },
    })
  },

  async revokeAllUserSessions(userId: string) {
    await prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date(), refreshTokenHash: null },
    })
  },

  async getMe(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, role: true, isActive: true, lastLoginAt: true },
    })
    if (!user) throw new AppError(404, 'NOT_FOUND', 'User not found')
    return user
  },

  async listSessions(userId: string) {
    return prisma.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastActiveAt: 'desc' },
      select: { id: true, ip: true, userAgent: true, lastActiveAt: true, createdAt: true, expiresAt: true },
    })
  },
}
