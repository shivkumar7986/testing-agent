import crypto from 'node:crypto'
import { Router } from 'express'
import { prisma } from '@testing-agent/db'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { cancelJob, planQueue, runQueue } from '../../queues/producers'
import { hashToken } from '../../utils/crypto'
import { isPaginatedRequest, parsePagination, resolvePageWindow } from '../../utils/pagination'

export const miscRouter = Router()
miscRouter.use(requireAuth)

miscRouter.get('/audit', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    const scopeWhere: any =
      req.user!.role === 'qa_lead' ? { actorRole: { in: ['qa_lead', 'qa_engineer'] } } : {}
    const search = (req.query.search as string | undefined)?.trim()
    const roleFilter = req.query.role as string | undefined
    const actionFilter = req.query.action as string | undefined

    const where: any = {
      ...scopeWhere,
      ...(roleFilter && roleFilter !== 'all' ? { actorRole: roleFilter } : {}),
      ...(actionFilter && actionFilter !== 'all' ? { action: actionFilter } : {}),
      ...(search
        ? {
            OR: [
              { actorName: { contains: search } },
              { action: { contains: search } },
              { entityType: { contains: search } },
              { entityId: { contains: search } },
            ],
          }
        : {}),
    }

    const formatRow = (l: any) => ({
      ...l,
      actor: l.actorName,
      entity: `${l.entityType} (${l.entityId})`,
      timestamp: l.createdAt.toISOString().replace('T', ' ').slice(0, 19),
      diffPreview: l.diffPreview || (l.after ? JSON.stringify(l.after, null, 2) : ''),
    })

    if (isPaginatedRequest(req)) {
      const pg = parsePagination(req)
      const [total, actionRows] = await Promise.all([
        prisma.auditLog.count({ where }),
        prisma.auditLog.findMany({
          where: scopeWhere,
          distinct: ['action'],
          select: { action: true },
        }),
      ])
      const win = resolvePageWindow(total, pg.page, pg.limit)
      const logs = await prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: win.skip,
        take: win.take,
      })
      return res.json({
        data: logs.map(formatRow),
        meta: {
          ...win.meta,
          actions: actionRows.map((r) => r.action).filter(Boolean).sort(),
        },
      })
    }

    const logs = await prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 200,
    })
    res.json({ data: logs.map(formatRow) })
  } catch (err) {
    next(err)
  }
})

function serializeNotification(n: { id: string; type: string; payload: any; readAt: Date | null; createdAt: Date }) {
  const p = (n.payload || {}) as Record<string, any>
  const normalizedType = n.type.replace('.', '_')
  let title = p.notificationTitle || 'Workspace Notification'
  let message = p.message || p.title || ''
  let href = p.href || '/dashboard'

  if (normalizedType === 'plan_ready') {
    title = 'Test Plan Ready for Review'
    message = p.title ? `AI compiled a test plan for "${p.title}".` : 'A new test plan is ready for review.'
    if (p.planId) href = `/plans/${p.planId}`
  } else if (normalizedType === 'run_passed') {
    title = 'Test Run Passed'
    message = p.title ? `"${p.title}" passed all checks.` : 'Execution completed successfully.'
    if (p.runId) href = `/runs/${p.runId}`
  } else if (normalizedType === 'run_failed') {
    title = 'Test Run Failed'
    message = p.title ? `"${p.title}" failed one or more assertions.` : 'Execution failed.'
    if (p.runId) href = `/runs/${p.runId}`
  }

  return {
    id: n.id,
    type: normalizedType,
    title,
    message,
    href,
    read: Boolean(n.readAt),
    createdAt: n.createdAt.toISOString(),
  }
}

miscRouter.get('/notifications', async (req, res, next) => {
  try {
    const items = await prisma.notification.findMany({
      where: { userId: req.user!.sub },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    res.json({ data: items.map(serializeNotification) })
  } catch (err) {
    next(err)
  }
})

miscRouter.post('/notifications/read-all', async (req, res, next) => {
  try {
    await prisma.notification.updateMany({
      where: { userId: req.user!.sub, readAt: null },
      data: { readAt: new Date() },
    })
    const items = await prisma.notification.findMany({
      where: { userId: req.user!.sub },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    res.json({ data: items.map(serializeNotification) })
  } catch (err) {
    next(err)
  }
})

miscRouter.post('/notifications/:id/read', async (req, res, next) => {
  try {
    await prisma.notification.updateMany({
      where: { id: req.params.id, userId: req.user!.sub },
      data: { readAt: new Date() },
    })
    const items = await prisma.notification.findMany({
      where: { userId: req.user!.sub },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    res.json({ data: items.map(serializeNotification) })
  } catch (err) {
    next(err)
  }
})

miscRouter.get('/settings', requireRole('admin', 'qa_lead'), async (_req, res, next) => {
  try {
    const rows = await prisma.workspaceSetting.findMany()
    res.json({ data: Object.fromEntries(rows.map((r) => [r.key, r.value])) })
  } catch (err) {
    next(err)
  }
})

miscRouter.put('/settings', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    const entries = Object.entries(req.body || {})
    for (const [key, value] of entries) {
      await prisma.workspaceSetting.upsert({
        where: { key },
        update: { value: value as any },
        create: { key, value: value as any },
      })
    }
    await prisma.auditLog.create({
      data: {
        userId: req.user!.sub,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'settings.updated',
        entityType: 'workspace_setting',
        entityId: 'general',
        after: req.body,
      },
    })
    res.json({ data: { ok: true } })
  } catch (err) {
    next(err)
  }
})

miscRouter.get('/tokens', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    const tokens = await prisma.apiToken.findMany({
      where: { userId: req.user!.sub },
      orderBy: { id: 'desc' },
    })
    res.json({
      data: tokens.map((t) => ({
        id: t.id,
        label: t.name,
        prefix: `sqa_live_${t.id.slice(0, 4)}••••••••`,
        created: t.lastUsedAt ? t.lastUsedAt.toLocaleDateString() : 'Active',
      })),
    })
  } catch (err) {
    next(err)
  }
})

miscRouter.post('/tokens', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    const label = String(req.body?.label || '').trim()
    if (!label) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Token label is required' } })

    const rawToken = `sqa_live_${crypto.randomBytes(24).toString('hex')}`
    const created = await prisma.apiToken.create({
      data: {
        userId: req.user!.sub,
        name: label,
        tokenHash: hashToken(rawToken),
      },
    })
    await prisma.auditLog.create({
      data: {
        userId: req.user!.sub,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'token.created',
        entityType: 'api_token',
        entityId: created.id,
      },
    })
    res.status(201).json({
      data: {
        id: created.id,
        label: created.name,
        prefix: `${rawToken.slice(0, 13)}••••••••`,
        rawToken,
        created: 'Just now',
      },
    })
  } catch (err) {
    next(err)
  }
})

miscRouter.delete('/tokens/:id', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    await prisma.apiToken.deleteMany({
      where: { id: String(req.params.id), userId: req.user!.sub },
    })
    await prisma.auditLog.create({
      data: {
        userId: req.user!.sub,
        actorName: req.user!.name,
        actorRole: req.user!.role,
        action: 'token.revoked',
        entityType: 'api_token',
        entityId: String(req.params.id),
      },
    })
    res.json({ data: { revoked: true } })
  } catch (err) {
    next(err)
  }
})

miscRouter.post('/settings/kill-switch', requireRole('admin'), async (_req, res, next) => {
  try {
    await Promise.all([planQueue.obliterate({ force: true }), runQueue.obliterate({ force: true })])
    res.json({ data: { drained: true } })
  } catch (err) {
    next(err)
  }
})

miscRouter.get('/jobs/:id', async (req, res, next) => {
  try {
    const job = (await planQueue.getJob(req.params.id)) || (await runQueue.getJob(req.params.id))
    if (!job) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Job not found' } })
    if (job.ownerId && job.ownerId !== req.user!.sub && req.user!.role !== 'admin') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Not authorized to inspect this job' } })
    }
    const state = await job.getState()
    res.json({
      data: {
        id: job.id,
        name: job.name,
        state,
        stage: job.stage,
        progress: job.progress,
        returnvalue: job.returnvalue,
        error: job.error,
        errorCode: job.errorCode,
      },
    })
  } catch (err) {
    next(err)
  }
})

miscRouter.post('/jobs/:id/cancel', async (req, res) => {
  const job = (await planQueue.getJob(req.params.id)) || (await runQueue.getJob(req.params.id))
  if (job?.ownerId && job.ownerId !== req.user!.sub && req.user!.role !== 'admin') {
    return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Not authorized to cancel this job' } })
  }
  const cancelled = cancelJob(String(req.params.id))
  res.json({ data: { cancelled } })
})

