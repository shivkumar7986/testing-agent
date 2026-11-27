import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'

export const websitesService = {
  async list(query: { environment?: string; status?: string; search?: string }) {
    const sites = await prisma.website.findMany({
      where: {
        ...(query.environment ? { environment: query.environment as any } : {}),
        ...(query.status ? { status: query.status as any } : {}),
        ...(query.search
          ? { OR: [{ name: { contains: query.search } }, { baseUrl: { contains: query.search } }] }
          : {}),
      },
      include: {
        _count: { select: { tasks: true, configs: true } },
        tasks: {
          take: 1,
          orderBy: { updatedAt: 'desc' },
          include: { runs: { take: 1, orderBy: { startedAt: 'desc' } } },
        },
      },
      orderBy: { updatedAt: 'desc' },
    })

    return sites.map((s) => ({
      ...s,
      taskCount: s._count.tasks,
      hasConfig: s._count.configs > 0,
      lastRunStatus: s.tasks[0]?.runs[0]?.status ?? null,
    }))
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
      loginUrl: string
      environment: 'dev' | 'staging' | 'qa' | 'production'
      groupKey?: string
      isInternal?: boolean
    },
    actor: { sub: string; name: string; role: string }
  ) {
    const existing = await prisma.website.findUnique({
      where: { baseUrl_environment: { baseUrl: input.baseUrl, environment: input.environment } },
    })
    if (existing) {
      throw new AppError(409, 'DUPLICATE_WEBSITE', 'Website URL already exists for this environment')
    }

    return prisma.$transaction(async (tx) => {
      const website = await tx.website.create({
        data: { ...input, createdById: actor.sub },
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

    const updated = await prisma.website.update({ where: { id }, data: updates })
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
}

