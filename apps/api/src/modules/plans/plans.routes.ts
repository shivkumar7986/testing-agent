import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { GeneratePlanBodySchema, UpdatePlanCasesBodySchema } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { planGenLimiter } from '../../middleware/rateLimit'
import { AppError } from '../../utils/errors'
import { plansService } from './plans.service'

export const plansRouter = Router()
plansRouter.use(requireAuth)

const validate =
  <T extends z.ZodTypeAny>(schema: T) =>
  (req: Request, _res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return next(new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', parsed.error.flatten()))
    }
    req.body = parsed.data
    next()
  }

const RejectBodySchema = z.object({
  reason: z.string().trim().min(3, 'Rejection reason must be at least 3 characters').max(1000).optional(),
})

plansRouter.get('/plans', async (req, res, next) => {
  try {
    const taskId = typeof req.query.taskId === 'string' ? req.query.taskId : undefined
    res.json({ data: await plansService.listByTask(taskId) })
  } catch (err) {
    next(err)
  }
})

plansRouter.get('/tasks/:id/plans', async (req, res, next) => {
  try {
    res.json({ data: await plansService.listByTask(String(req.params.id)) })
  } catch (err) {
    next(err)
  }
})

plansRouter.post(
  '/tasks/:id/plans/generate',
  requireRole('admin', 'qa_lead', 'qa_engineer'),
  planGenLimiter,
  validate(GeneratePlanBodySchema),
  async (req, res, next) => {
    try {
      const data = await plansService.enqueueGeneration(String(req.params.id), req.body.feedback, req.user!, {
        providerKind: req.body.providerKind,
        model: req.body.model,
        strategy: req.body.strategy,
      })
      res.setHeader('Location', `/api/v1/jobs/${data.jobId}`)
      res.status(202).json({ data })
    } catch (err) {
      next(err)
    }
  }
)

plansRouter.get('/plans/:id', async (req, res, next) => {
  try {
    res.json({ data: await plansService.getById(String(req.params.id)) })
  } catch (err) {
    next(err)
  }
})

plansRouter.get('/plans/:id/generations', async (req, res, next) => {
  try {
    res.json({ data: await plansService.listGenerations(String(req.params.id)) })
  } catch (err) {
    next(err)
  }
})

plansRouter.patch(
  '/plans/:id/cases',
  requireRole('admin', 'qa_lead', 'qa_engineer'),
  validate(UpdatePlanCasesBodySchema),
  async (req, res, next) => {
    try {
      res.json({ data: await plansService.updateCases(String(req.params.id), req.body.cases, req.user!) })
    } catch (err) {
      next(err)
    }
  }
)

plansRouter.post('/plans/:id/approve', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    res.json({ data: await plansService.approve(String(req.params.id), req.user!) })
  } catch (err) {
    next(err)
  }
})

plansRouter.post(
  '/plans/:id/reject',
  requireRole('admin', 'qa_lead'),
  validate(RejectBodySchema),
  async (req, res, next) => {
    try {
      res.json({
        data: await plansService.reject(String(req.params.id), req.body.reason || 'Rejected by reviewer', req.user!),
      })
    } catch (err) {
      next(err)
    }
  }
)

plansRouter.post(
  '/plans/:id/regenerate',
  requireRole('admin', 'qa_lead', 'qa_engineer'),
  planGenLimiter,
  validate(GeneratePlanBodySchema),
  async (req, res, next) => {
    try {
      const data = await plansService.regenerate(String(req.params.id), req.body.feedback, req.user!, {
        providerKind: req.body.providerKind,
        model: req.body.model,
        strategy: req.body.strategy,
      })
      res.setHeader('Location', `/api/v1/jobs/${data.jobId}`)
      res.status(202).json({ data })
    } catch (err) {
      next(err)
    }
  }
)

plansRouter.delete('/plans/:id', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    await plansService.remove(String(req.params.id), req.user!)
    res.status(204).end()
  } catch (err) {
    next(err)
  }
})
