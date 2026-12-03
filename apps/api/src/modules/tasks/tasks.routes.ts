import { Router } from 'express'
import { z } from 'zod'
import { CreateTaskSchema } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { validateBody } from '../../middleware/validate'
import { isPaginatedRequest, parsePagination } from '../../utils/pagination'
import { tasksService } from './tasks.service'

const UpdateTaskBodySchema = z.object({
  title: z.string().min(2).max(200).optional(),
  prompt: z.string().min(5).max(4000).optional(),
  instruction: z.string().min(5).max(4000).optional(),
  mode: z.enum(['planned', 'autonomous']).optional(),
  autonomousConfig: z.record(z.unknown()).optional(),
})

const SuggestGoalBodySchema = z.object({
  websiteId: z.string().min(1).optional(),
  title: z.string().trim().min(2).max(200),
  startPath: z.string().trim().max(500).optional(),
  currentGoal: z.string().max(4000).optional(),
})

export const tasksRouter = Router()
tasksRouter.use(requireAuth)

tasksRouter.get('/', async (req, res, next) => {
  try {
    const paginated = isPaginatedRequest(req)
    const pg = paginated ? parsePagination(req) : null
    const result = await tasksService.list({
      websiteId: req.query.websiteId as string | undefined,
      websiteName: req.query.websiteName as string | undefined,
      status: req.query.status as string | undefined,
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

tasksRouter.post('/suggest-goal', validateBody(SuggestGoalBodySchema), async (req, res, next) => {
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  try {
    res.json({ data: await tasksService.suggestGoal(req.body, controller.signal) })
  } catch (err) {
    if (controller.signal.aborted) return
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

tasksRouter.delete('/:id', requireRole('admin', 'qa_lead', 'qa_engineer'), async (req, res, next) => {
  try {
    res.json({ data: await tasksService.delete(String(req.params.id), req.user!) })
  } catch (err) {
    next(err)
  }
})

