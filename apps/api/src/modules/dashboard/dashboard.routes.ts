import { Router } from 'express'
import { prisma } from '@testing-agent/db'
import { requireAuth } from '../../middleware/auth'

export const dashboardRouter = Router()
dashboardRouter.use(requireAuth)

dashboardRouter.get('/summary', async (req, res, next) => {
  try {
    const websiteId = req.query.websiteId as string | undefined
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600_000)

    const [websitesCount, activeTasksCount, recentRuns, needsApproval] = await Promise.all([
      prisma.website.count({ where: { status: 'active' } }),
      prisma.task.count({ where: { status: { not: 'archived' }, ...(websiteId ? { websiteId } : {}) } }),
      prisma.run.findMany({
        where: {
          startedAt: { gte: sevenDaysAgo },
          ...(websiteId ? { task: { websiteId } } : {}),
        },
        select: { status: true },
      }),
      prisma.testPlan.findMany({
        where: { status: 'in_review' },
        include: { task: { include: { website: true } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ])

    const finished = recentRuns.filter((r) => r.status === 'passed' || r.status === 'failed')
    const passed = finished.filter((r) => r.status === 'passed').length
    const passRate = finished.length ? Math.round((passed / finished.length) * 100) : 0

    res.json({
      data: {
        websitesCount,
        activeTasksCount,
        runsLast7Days: recentRuns.length,
        passRate,
        needsApproval,
      },
    })
  } catch (err) {
    next(err)
  }
})

dashboardRouter.get('/trends', async (req, res, next) => {
  try {
    const days = Math.min(90, Math.max(7, Number(req.query.days) || 30))
    const rows = await prisma.$queryRaw<Array<{ day: string; passed: bigint; failed: bigint }>>`
      SELECT
        DATE_FORMAT(startedAt, '%Y-%m-%d') AS day,
        SUM(CASE WHEN status = 'passed' THEN 1 ELSE 0 END) AS passed,
        SUM(CASE WHEN status IN ('failed', 'error') THEN 1 ELSE 0 END) AS failed
      FROM Run
      WHERE startedAt >= DATE_SUB(NOW(), INTERVAL ${days} DAY)
      GROUP BY DATE_FORMAT(startedAt, '%Y-%m-%d')
      ORDER BY day ASC
    `
    res.json({
      data: rows.map((r) => ({
        day: r.day,
        passed: Number(r.passed),
        failed: Number(r.failed),
      })),
    })
  } catch (err) {
    next(err)
  }
})

