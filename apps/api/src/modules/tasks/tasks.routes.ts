import { Router } from 'express'
import { z } from 'zod'
import { CreateTaskSchema } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { validateBody } from '../../middleware/validate'
import { tasksService } from './tasks.service'

const UpdateTaskBodySchema = z.object({
  title: z.string().min(2).max(200).optional(),
  prompt: z.string().min(5).max(4000).optional(),
  instruction: z.string().min(5).max(4000).optional(),
  mode: z.enum(['planned', 'autonomous']).optional(),
  autonomousConfig: z.record(z.unknown()).optional(),
})

export const tasksRouter = Router()
tasksRouter.use(requireAuth)

tasksRouter.get('/', async (req, res, next) => {
  try {
    res.json({
      data: await tasksService.list({
        websiteId: req.query.websiteId as string | undefined,
        status: req.query.status as string | undefined,
      }),
    })
  } catch (err) {
    next(err)
  }
})

tasksRouter.get('/:id', async (req, res, next) => {
  try {
    res.json({ data: await tasksService.getById(req.params.id) })
  } catch (err) {
    next(err)
  }
})

tasksRouter.post('/', validateBody(CreateTaskSchema), async (req, res, next) => {
  try {
    res.status(201).json({ data: await tasksService.create(req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

tasksRouter.patch('/:id', validateBody(UpdateTaskBodySchema), async (req, res, next) => {
  try {
    res.json({ data: await tasksService.update(String(req.params.id), req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

tasksRouter.post('/:id/clone', async (req, res, next) => {
  try {
    res.status(201).json({ data: await tasksService.clone(req.params.id, req.user!) })
  } catch (err) {
    next(err)
  }
})

tasksRouter.post('/:id/archive', async (req, res, next) => {
  try {
    res.json({ data: await tasksService.archive(req.params.id) })
  } catch (err) {
    next(err)
  }
})

