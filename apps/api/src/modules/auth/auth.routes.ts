// Express routes for login, token refresh, logout, and active session inspection.
// Exports `authRouter` mounted under `/api/v1/auth`.
import { Router, type Response } from 'express'
import { LoginBodySchema } from '@testing-agent/shared'
import { env } from '../../config/env'
import { validateBody } from '../../middleware/validate'
import { MEDIA_COOKIE, requireAuth } from '../../middleware/auth'
import { loginLimiter } from '../../middleware/rateLimit'
import { AppError } from '../../utils/errors'
import { authService } from './auth.service'

// --- Constants & Helpers ---

const REFRESH_COOKIE = 'refresh_token'

function setRefreshCookie(res: Response, token: string) {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/v1/auth',
    maxAge: env.SESSION_TTL_HOURS * 3600_000,
  })
}

// Sets an HttpOnly media cookie so browser <img>/<video> requests authenticate without Bearer headers.
function setMediaCookie(res: Response, token: string) {
  res.cookie(MEDIA_COOKIE, token, {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/v1',
    maxAge: env.SESSION_TTL_HOURS * 3600_000,
  })
}

// --- Routes ---

export const authRouter = Router()

authRouter.post('/login', loginLimiter, validateBody(LoginBodySchema), async (req, res, next) => {
  try {
    const { user, sessionId, accessToken, refreshToken, mediaToken } = await authService.login(
      req.body.email,
      req.body.password,
      { ip: req.ip, userAgent: req.headers['user-agent'] }
    )
    setRefreshCookie(res, refreshToken)
    setMediaCookie(res, mediaToken)
    res.json({ data: { user, sessionId, accessToken } })
  } catch (err) {
    next(err)
  }
})

authRouter.post('/refresh', async (req, res, next) => {
  try {
    const rawRefresh = req.cookies?.[REFRESH_COOKIE] || req.body?.refreshToken
    if (!rawRefresh) {
      throw new AppError(401, 'MISSING_REFRESH', 'Missing refresh token')
    }
    const { user, accessToken, refreshToken, mediaToken } = await authService.refresh(rawRefresh)
    setRefreshCookie(res, refreshToken)
    setMediaCookie(res, mediaToken)
    res.json({ data: { user, accessToken } })
  } catch (err) {
    next(err)
  }
})

authRouter.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await authService.logout(req.user!.sid)
    res.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' })
    res.clearCookie(MEDIA_COOKIE, { path: '/api/v1' })
    res.json({ data: { ok: true } })
  } catch (err) {
    next(err)
  }
})

authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    const user = await authService.getMe(req.user!.sub)
    res.json({ data: user })
  } catch (err) {
    next(err)
  }
})

authRouter.get('/sessions', requireAuth, async (req, res, next) => {
  try {
    const sessions = await authService.listSessions(req.user!.sub)
    res.json({ data: sessions })
  } catch (err) {
    next(err)
  }
})
