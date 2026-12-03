import { Router } from 'express'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { isPaginatedRequest, parsePagination } from '../../utils/pagination'
import { runsService } from './runs.service'

export const runsRouter = Router()
runsRouter.use(requireAuth)

runsRouter.get('/runs', async (req, res, next) => {
  try {
    const paginated = isPaginatedRequest(req)
    const pg = paginated ? parsePagination(req) : null
    const result = await runsService.list({
      taskId: req.query.taskId as string | undefined,
      websiteId: req.query.websiteId as string | undefined,
      websiteName: req.query.websiteName as string | undefined,
      status: req.query.status as string | undefined,
      search: (req.query.search as string | undefined)?.trim() || undefined,
      groupBy: req.query.groupBy as string | undefined,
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

runsRouter.get('/runs/:id', async (req, res, next) => {
  try {
    res.json({ data: await runsService.getById(req.params.id) })
  } catch (err) {
    next(err)
  }
})

runsRouter.get('/runs/:id/steps', async (req, res, next) => {
  try {
    const run = await runsService.getById(req.params.id)
    res.json({ data: run.stepLogs })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/plans/:id/runs', async (req, res, next) => {
  try {
    const key = req.headers['idempotency-key'] as string | undefined
    const run = await runsService.triggerRun(req.params.id, key, req.user!, 'manual')
    res.status(202).json({ data: run })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/tasks/:id/autonomous-runs', async (req, res, next) => {
  try {
    const key = req.headers['idempotency-key'] as string | undefined
    const run = await runsService.triggerAutonomousRun(req.params.id, req.body, key, req.user!, 'manual')
    res.status(202).json({ data: run })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/runs/:id/rerun', async (req, res, next) => {
  try {
    const prev = await runsService.getById(req.params.id)
    const run =
      prev.mode === 'autonomous' || !prev.planId
        ? await runsService.triggerAutonomousRun(prev.taskId, { goal: prev.goal ?? undefined }, undefined, req.user!, 'rerun')
        : await runsService.triggerRun(prev.planId, undefined, req.user!, 'rerun')
    res.status(202).json({ data: run })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/runs/:id/cancel', async (req, res, next) => {
  try {
    res.json({ data: await runsService.cancelRun(req.params.id) })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/runs/:id/approvals/:approvalId', async (req, res, next) => {
  try {
    const approved = Boolean(req.body?.approved)
    res.json({ data: await runsService.respondToApproval(req.params.id, req.params.approvalId, approved) })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/runs/:id/export-plan', async (req, res, next) => {
  try {
    res.status(201).json({ data: await runsService.exportPlan(req.params.id, req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/step-logs/:id/notes', async (req, res, next) => {
  try {
    res.status(201).json({ data: await runsService.addQaNote(req.params.id, req.body.note, req.user!.sub) })
  } catch (err) {
    next(err)
  }
})

runsRouter.delete('/runs/:id', requireRole('admin', 'qa_lead', 'qa_engineer'), async (req, res, next) => {
  try {
    res.json({ data: await runsService.deleteRun(String(req.params.id), req.user!) })
  } catch (err) {
    next(err)
  }
})

