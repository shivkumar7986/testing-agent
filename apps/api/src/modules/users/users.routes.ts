import { Router } from 'express'
import { z } from 'zod'
import { PlatformRoleSchema } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { validateBody } from '../../middleware/validate'
import { isPaginatedRequest, parsePagination } from '../../utils/pagination'
import { usersService } from './users.service'

const CreateUserBody = z.object({
  name: z.string().min(2).max(120),
  email: z.string().email(),
  password: z.string().min(8).default('Welcome@123'),
  role: PlatformRoleSchema.default('qa_engineer'),
})

const UpdateUserBody = z.object({
  name: z.string().min(2).max(120).optional(),
  role: PlatformRoleSchema.optional(),
  isActive: z.boolean().optional(),
})

export const usersRouter = Router()
usersRouter.use(requireAuth, requireRole('admin', 'qa_lead'))

usersRouter.get('/', async (req, res, next) => {
  try {
    const paginated = isPaginatedRequest(req)
    const pg = paginated ? parsePagination(req) : null
    const result = await usersService.list({
      actorRole: req.user?.role,
      role: req.query.role as string | undefined,
      search: (req.query.search as string | undefined)?.trim() || undefined,
      ...(pg ? { page: pg.page, limit: pg.limit } : {}),
    })
    if (!Array.isArray(result)) {
      return res.json({ data: result.items, meta: result.meta })
    }
    res.json({ data: result })
  } catch (err) {
    next(err)
  }
})

usersRouter.post('/', validateBody(CreateUserBody), async (req, res, next) => {
  try {
    res.status(201).json({ data: await usersService.create(req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

usersRouter.patch('/:id', validateBody(UpdateUserBody), async (req, res, next) => {
  try {
    res.json({ data: await usersService.update(String(req.params.id), req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

