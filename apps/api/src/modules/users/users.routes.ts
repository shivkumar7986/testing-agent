import { Router } from 'express'
import { z } from 'zod'
import { PlatformRoleSchema } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { validateBody } from '../../middleware/validate'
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

usersRouter.get('/', async (_req, res, next) => {
  try {
    res.json({ data: await usersService.list() })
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

