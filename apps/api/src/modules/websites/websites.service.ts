import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'
import { resolvePageWindow, type PaginationMeta } from '../../utils/pagination'

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase()
}

export const websitesService = {
  async list(
    query: {
      environment?: string
      status?: string
      excludeArchived?: boolean
      search?: string
      page?: number
      limit?: number
    }
  ): Promise<any[] | { items: any[]; meta: PaginationMeta }> {
    const where: any = {
      ...(query.environment ? { environment: query.environment as any } : {}),
      ...(query.status
        ? { status: query.status as any }
        : query.excludeArchived
          ? { status: { not: 'archived' as any } }
          : {}),
      ...(query.search
        ? { OR: [{ name: { contains: query.search } }, { baseUrl: { contains: query.search } }] }
        : {}),
    }

    const isPaginated = query.page !== undefined || query.limit !== undefined
    let windowInfo: ReturnType<typeof resolvePageWindow> | null = null
    if (isPaginated) {
      const total = await prisma.website.count({ where })
      windowInfo = resolvePageWindow(total, query.page ?? 1, query.limit ?? 10)
    }

    const sites = await prisma.website.findMany({
      where,
      include: {
        _count: { select: { tasks: true, configs: true } },
        tasks: {
          take: 1,
          orderBy: { updatedAt: 'desc' },
          include: { runs: { take: 1, orderBy: { startedAt: 'desc' } } },
        },
      },
      orderBy: { createdAt: 'desc' },
      ...(windowInfo ? { skip: windowInfo.skip, take: windowInfo.take } : {}),
    })

    const siteIds = sites.map((s) => s.id)
    const reports = siteIds.length
      ? await prisma.report.findMany({
          where: { run: { task: { websiteId: { in: siteIds } } } },
          select: { run: { select: { task: { select: { websiteId: true } } } } },
        })
      : []
    const reportCounts = new Map<string, number>()
    for (const r of reports) {
      const wid = r.run?.task?.websiteId
      if (wid) reportCounts.set(wid, (reportCounts.get(wid) ?? 0) + 1)
    }

    const items = sites.map((s) => ({
      ...s,
      taskCount: s._count.tasks,
      reportCount: reportCounts.get(s.id) ?? 0,
      hasConfig: s._count.configs > 0,
      lastRunStatus: s.tasks[0]?.runs[0]?.status ?? null,
    }))

    return windowInfo ? { items, meta: windowInfo.meta } : items
  },

  async getById(id: string) {
    const site = await prisma.website.findUnique({
      where: { id },
      include: { _count: { select: { tasks: true } } },
    })
    if (!site) throw new AppError(404, 'NOT_FOUND', 'Website not found')
    return { ...site, taskCount: site._count.tasks }
  },

  async create(
    input: {
      name: string
      baseUrl: string
      loginUrl?: string | null
      environment: 'dev' | 'staging' | 'qa' | 'production'
      groupKey?: string
      isInternal?: boolean
    },
    actor: { sub: string; name: string; role: string }
  ) {
    const cleanName = input.name.trim()
    const cleanBaseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    const cleanLoginUrl = (input.loginUrl ?? '').trim()
    const normalized = normalizeBaseUrl(cleanBaseUrl)

    const allWebsites = await prisma.website.findMany({
      select: { id: true, baseUrl: true },
    })
    if (allWebsites.some((w) => normalizeBaseUrl(w.baseUrl) === normalized)) {
      throw new AppError(409, 'DUPLICATE_WEBSITE', 'A website with this URL already exists')
    }

    return prisma.$transaction(async (tx) => {
      const website = await tx.website.create({
        data: {
          ...input,
          name: cleanName,
          baseUrl: cleanBaseUrl,
          loginUrl: cleanLoginUrl,
          createdById: actor.sub,
        },
      })

      await tx.websiteConfig.create({
        data: {
          websiteId: website.id,
          version: 1,
          summary: 'Initial blank config',
          isCurrent: true,
          createdById: actor.sub,
          authFlow: {
            method: 'form',
            usernameSelector: 'input[name="username"]',
            passwordSelector: 'input[name="password"]',
            submitSelector: 'button[type="submit"]',
            successIndicatorSelector: 'body',
            redirectTarget: '/dashboard',
          },
        },
      })

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'website.created',
          entityType: 'website',
          entityId: website.id,
          after: website as any,
        },
      })

      return { ...website, taskCount: 0 }
    })
  },

  async update(id: string, updates: Record<string, any>, actor: { sub: string; name: string; role: string }) {
    const existing = await prisma.website.findUnique({ where: { id } })
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Website not found')

    const cleanUpdates = { ...updates }
    if (typeof cleanUpdates.name === 'string') cleanUpdates.name = cleanUpdates.name.trim()
    if (cleanUpdates.loginUrl === null) cleanUpdates.loginUrl = ''
    if (typeof cleanUpdates.loginUrl === 'string') cleanUpdates.loginUrl = cleanUpdates.loginUrl.trim()
    if (typeof cleanUpdates.baseUrl === 'string') {
      cleanUpdates.baseUrl = cleanUpdates.baseUrl.trim().replace(/\/+$/, '')
      const normalized = normalizeBaseUrl(cleanUpdates.baseUrl)
      const others = await prisma.website.findMany({
        where: { id: { not: id } },
        select: { id: true, baseUrl: true },
      })
      if (others.some((w) => normalizeBaseUrl(w.baseUrl) === normalized)) {
        throw new AppError(409, 'DUPLICATE_WEBSITE', 'A website with this URL already exists')
      }
    }

    const updated = await prisma.website.update({ where: { id }, data: cleanUpdates })
    await prisma.auditLog.create({
      data: {
        userId: actor.sub,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'website.updated',
        entityType: 'website',
        entityId: id,
        before: existing as any,
        after: updated as any,
      },
    })
    return updated
  },

  async remove(id: string, actor: { sub: string; name: string; role: string }) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.website.findUnique({ where: { id } })
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Website not found')

      const tasks = await tx.task.findMany({
        where: { websiteId: id },
        select: { id: true },
      })
      const taskIds = tasks.map((t) => t.id)

      const runs = taskIds.length
        ? await tx.run.findMany({ where: { taskId: { in: taskIds } }, select: { id: true } })
        : []
      const runIds = runs.map((r) => r.id)

      const plans = taskIds.length
        ? await tx.testPlan.findMany({ where: { taskId: { in: taskIds } }, select: { id: true } })
        : []
      const planIds = plans.map((p) => p.id)

      const cases = planIds.length
        ? await tx.testCase.findMany({ where: { planId: { in: planIds } }, select: { id: true } })
        : []
      const caseIds = cases.map((c) => c.id)

      const configs = await tx.websiteConfig.findMany({
        where: { websiteId: id },
        select: { id: true },
      })
      const configIds = configs.map((c) => c.id)

      let deletedReports = 0
      if (runIds.length > 0) {
        const stepLogs = await tx.stepLog.findMany({
          where: { runId: { in: runIds } },
          select: { id: true },
        })
        const stepLogIds = stepLogs.map((l) => l.id)
        if (stepLogIds.length > 0) {
          await tx.qaNote.deleteMany({ where: { stepLogId: { in: stepLogIds } } })
        }
        await tx.stepLog.deleteMany({ where: { runId: { in: runIds } } })
        await tx.runCaseResult.deleteMany({ where: { runId: { in: runIds } } })
        const repRes = await tx.report.deleteMany({ where: { runId: { in: runIds } } })
        deletedReports = repRes.count
        await tx.run.deleteMany({ where: { id: { in: runIds } } })
      }

      if (caseIds.length > 0) {
        await tx.testStep.deleteMany({ where: { caseId: { in: caseIds } } })
      }
      if (planIds.length > 0) {
        await tx.testCase.deleteMany({ where: { planId: { in: planIds } } })
        await tx.testPlan.deleteMany({ where: { id: { in: planIds } } })
      }
      if (taskIds.length > 0) {
        await tx.aiGeneration.deleteMany({ where: { taskId: { in: taskIds } } })
        await tx.task.deleteMany({ where: { id: { in: taskIds } } })
      }

      await tx.credential.deleteMany({ where: { websiteId: id } })
      if (configIds.length > 0) {
        await tx.businessRule.deleteMany({ where: { configId: { in: configIds } } })
        await tx.websiteModule.deleteMany({ where: { configId: { in: configIds } } })
        await tx.websiteRole.deleteMany({ where: { configId: { in: configIds } } })
      }
      await tx.websiteConfig.deleteMany({ where: { websiteId: id } })
      await tx.website.delete({ where: { id } })

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'website.deleted',
          entityType: 'website',
          entityId: id,
          before: existing as any,
        },
      })

      return {
        deleted: true,
        id,
        deletedTasks: taskIds.length,
        deletedReports,
      }
    })
  },
}

