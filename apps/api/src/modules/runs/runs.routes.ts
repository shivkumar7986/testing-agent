// Express routes for listing, inspecting, rerunning, cancelling, and responding to run prompts.
// Exports `runsRouter` mounted under the authenticated API v1 router.
import { Router } from 'express'
import { CredentialResponse, OtpResponse } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { assertRunAccess, assertStepLogAccess } from '../../middleware/runAccess'
import { validateBody } from '../../middleware/validate'
import { isPaginatedRequest, parsePagination } from '../../utils/pagination'
import { runsService } from './runs.service'

// --- Routes ---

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
    await assertRunAccess(req.user, String(req.params.id), 'read')
    res.json({ data: await runsService.getById(req.params.id) })
  } catch (err) {
    next(err)
  }
})

runsRouter.get('/runs/:id/steps', async (req, res, next) => {
  try {
    await assertRunAccess(req.user, String(req.params.id), 'read')
    const run = await runsService.getById(req.params.id)
    res.json({ data: run.stepLogs })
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
    await assertRunAccess(req.user, String(req.params.id), 'mutate')
    const prev = await runsService.getById(req.params.id)
    const prevTaskCfg = ((prev.task as any)?.autonomousConfig as Record<string, any> | null) || {}
    const prevBudget = (prev.budgetState as Record<string, any> | null) || {}
    const rerunOverrides = {
      goal: prev.goal ?? undefined,
      ...(prevTaskCfg.startPath ? { startUrl: prevTaskCfg.startPath } : {}),
      ...(typeof prevBudget.maxSteps === 'number' ? { maxSteps: prevBudget.maxSteps } : {}),
      ...(typeof prevBudget.maxWallMs === 'number' ? { maxWallMs: prevBudget.maxWallMs } : {}),
      ...(typeof prevBudget.allowDestructive === 'boolean'
        ? { allowDestructive: prevBudget.allowDestructive }
        : {}),
      ...(prevTaskCfg.vision ? { vision: prevTaskCfg.vision } : {}),
      ...(prevTaskCfg.recordVideo !== undefined ? { recordVideo: Boolean(prevTaskCfg.recordVideo) } : {}),
      ...(prevTaskCfg.viewport ? { viewport: prevTaskCfg.viewport } : {}),
      ...(prevBudget.formValidation || prevTaskCfg.formValidation
        ? { formValidation: prevBudget.formValidation || prevTaskCfg.formValidation }
        : {}),
      ...(prevTaskCfg.routing ? { routing: prevTaskCfg.routing } : {}),
      ...(prevTaskCfg.safety ? { safety: prevTaskCfg.safety } : {}),
    }
    const run = await runsService.triggerAutonomousRun(
      prev.taskId,
      rerunOverrides as any,
      undefined,
      req.user!,
      'rerun'
    )
    res.status(202).json({ data: run })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/runs/:id/cancel', async (req, res, next) => {
  try {
    await assertRunAccess(req.user, String(req.params.id), 'mutate')
    res.json({ data: await runsService.cancelRun(req.params.id) })
  } catch (err) {
    next(err)
  }
})

runsRouter.post('/runs/:id/approvals/:approvalId', async (req, res, next) => {
  try {
    await assertRunAccess(req.user, String(req.params.id), 'mutate')
    const approved = Boolean(req.body?.approved)
    res.json({ data: await runsService.respondToApproval(req.params.id, req.params.approvalId, approved) })
  } catch (err) {
    next(err)
  }
})

runsRouter.post(
  '/runs/:id/credentials/:requestId',
  validateBody(CredentialResponse),
  async (req, res, next) => {
    try {
      await assertRunAccess(req.user, String(req.params.id), 'mutate')
      res.json({
        data: await runsService.respondToCredentialRequest(
          String(req.params.id),
          String(req.params.requestId),
          req.body
        ),
      })
    } catch (err) {
      next(err)
    }
  }
)

runsRouter.post(
  '/runs/:id/otp/:requestId',
  validateBody(OtpResponse),
  async (req, res, next) => {
    try {
      await assertRunAccess(req.user, String(req.params.id), 'mutate')
      res.json({
        data: await runsService.respondToOtpRequest(
          String(req.params.id),
          String(req.params.requestId),
          req.body
        ),
      })
    } catch (err) {
      next(err)
    }
  }
)

runsRouter.post('/step-logs/:id/notes', async (req, res, next) => {
  try {
    await assertStepLogAccess(req.user, String(req.params.id), 'mutate')
    res.status(201).json({ data: await runsService.addQaNote(req.params.id, req.body.note, req.user!.sub) })
  } catch (err) {
    next(err)
  }
})

runsRouter.delete('/runs/:id', requireRole('admin', 'qa_lead', 'qa_engineer'), async (req, res, next) => {
  try {
    await assertRunAccess(req.user, String(req.params.id), 'mutate')
    res.json({ data: await runsService.deleteRun(String(req.params.id), req.user!) })
  } catch (err) {
    next(err)
  }
})
