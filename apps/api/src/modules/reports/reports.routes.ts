import { Router } from 'express'
import { requireAuth } from '../../middleware/auth'
import { assertReportAccess, assertRunAccess } from '../../middleware/runAccess'
import { reportsService } from './reports.service'

export const reportsRouter = Router()
reportsRouter.use(requireAuth)

reportsRouter.get('/reports', async (_req, res, next) => {
  try {
    res.json({ data: await reportsService.list() })
  } catch (err) {
    next(err)
  }
})

reportsRouter.get('/runs/:id/report', async (req, res, next) => {
  try {
    await assertRunAccess(req.user, String(req.params.id), 'read')
    res.json({ data: await reportsService.getByRunId(req.params.id) })
  } catch (err) {
    next(err)
  }
})

reportsRouter.post('/reports/compare', async (req, res, next) => {
  try {
    await assertRunAccess(req.user, String(req.body?.runAId || ''), 'read')
    await assertRunAccess(req.user, String(req.body?.runBId || ''), 'read')
    res.json({ data: await reportsService.compareRuns(req.body.runAId, req.body.runBId) })
  } catch (err) {
    next(err)
  }
})

reportsRouter.post('/reports/:id/share', async (req, res, next) => {
  try {
    await assertReportAccess(req.user, String(req.params.id), 'mutate')
    res.json({ data: await reportsService.createShareLink(req.params.id, req.body?.expiresInHours) })
  } catch (err) {
    next(err)
  }
})

reportsRouter.get('/reports/:id/export', async (req, res, next) => {
  try {
    await assertRunAccess(req.user, String(req.params.id), 'read')
    const format = (req.query.format as string) || 'json'
    const report = await reportsService.getByRunId(req.params.id)
    if (format === 'csv') {
      const header = 'stepId,status,durationMs,checkPerformed,errorCategory\n'
      const rows = report.run.stepLogs
        .map((s) => `${s.stepId},${s.status},${s.durationMs},"${s.checkPerformed.replace(/"/g, '""')}",${s.errorCategory ?? ''}`)
        .join('\n')
      res.setHeader('Content-Type', 'text/csv')
      return res.send(header + rows)
    }
    res.json({ data: report })
  } catch (err) {
    next(err)
  }
})

