import type { Request, Response, NextFunction } from 'express'
import type { AuthPayload } from './auth'
import { AppError } from '../utils/errors'

export function requireRole(...allowed: AuthPayload['role'][]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user || !allowed.includes(req.user.role)) {
      return next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions'))
    }
    next()
  }
}
