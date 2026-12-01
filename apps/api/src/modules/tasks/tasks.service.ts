import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'

export const tasksService = {
  async list(filters: { websiteId?: string; status?: string }) {
    const tasks = await prisma.task.findMany({
      where: {
        ...(filters.websiteId ? { websiteId: filters.websiteId } : {}),
        ...(filters.status ? { status: filters.status as any } : {}),
      },
      include: {
        website: { select: { name: true, environment: true } },
        plans: { take: 1, orderBy: { version: 'desc' }, select: { id: true, status: true } },
        runs: { take: 1, orderBy: { startedAt: 'desc' }, select: { id: true, status: true, report: { select: { passRate: true } } } },
      },
      orderBy: { updatedAt: 'desc' },
    })

    return tasks.map((t) => ({
      ...t,
      websiteName: t.website.name,
      currentPlanId: t.plans[0]?.id ?? null,
      lastRunId: t.runs[0]?.id ?? null,
      lastRunPassRate: t.runs[0]?.report?.passRate ?? null,
    }))
  },

  async getById(id: string) {
    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        website: true,
        plans: { orderBy: { version: 'desc' } },
        runs: { orderBy: { startedAt: 'desc' }, take: 20 },
      },
    })
    if (!task) throw new AppError(404, 'NOT_FOUND', 'Task not found')
    return { ...task, websiteName: task.website.name }
  },

  async create(input: any, actor: { sub: string; name: string; role: string }) {
    const config = await prisma.websiteConfig.findFirst({
      where: { websiteId: input.websiteId, isCurrent: true },
      include: { website: true, roles: true },
    })
    if (!config) throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website or active config not found')
    if (config.website.status === 'archived') {
      throw new AppError(400, 'WEBSITE_ARCHIVED', 'Cannot create tasks for an archived website')
    }

    let mappedProvider: 'ollama' | 'gemini' | undefined =
      input.providerKind || (input.engine === 'gemini' ? 'gemini' : input.engine === 'ollama' ? 'ollama' : undefined)
    if (!mappedProvider) {
      const defaultProvider =
        (await prisma.aiProvider.findFirst({ where: { isDefault: true, isEnabled: true } })) ||
        (await prisma.aiProvider.findFirst({ where: { isEnabled: true } }))
      mappedProvider = defaultProvider?.kind ?? 'ollama'
    }
    const mappedPriority: 'high' | 'medium' | 'low' =
      input.priority === 'P0' || input.priority === 'P1' || input.priority === 'high'
        ? 'high'
        : input.priority === 'P3' || input.priority === 'low'
          ? 'low'
          : 'medium'
    const resolvedRoleId =
      input.roleId ??
      (input.role
        ? config.roles.find((r) => r.name.toLowerCase() === String(input.role).toLowerCase())?.id ?? null
        : null)

    const task = await prisma.task.create({
      data: {
        websiteId: input.websiteId,
        configVersion: config.version,
        title: input.title,
        prompt: input.prompt || input.instruction || input.title,
        roleId: resolvedRoleId,
        providerKind: mappedProvider,
        model: input.model ?? null,
        priority: mappedPriority,
        tags: input.tags ?? [],
        mode: input.mode === 'autonomous' ? 'autonomous' : 'planned',
        ...(input.autonomousConfig ? { autonomousConfig: input.autonomousConfig } : {}),
        createdById: actor.sub,
      },
      include: { website: true },
    })

    await prisma.auditLog.create({
      data: {
        userId: actor.sub,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'task.created',
        entityType: 'task',
        entityId: task.id,
      },
    })

    return { ...task, websiteName: task.website.name }
  },

  async update(
    id: string,
    input: { title?: string; prompt?: string; instruction?: string; mode?: 'planned' | 'autonomous'; autonomousConfig?: Record<string, unknown> },
    actor: { sub: string; name: string; role: string }
  ) {
    const existing = await prisma.task.findUnique({ where: { id } })
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Task not found')

    const nextPrompt = input.prompt ?? input.instruction
    const updated = await prisma.task.update({
      where: { id },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.autonomousConfig !== undefined ? { autonomousConfig: input.autonomousConfig as any } : {}),
      },
      include: { website: true },
    })

    await prisma.auditLog.create({
      data: {
        userId: actor.sub,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'task.updated',
        entityType: 'task',
        entityId: id,
      },
    })

    return { ...updated, websiteName: updated.website.name }
  },

  async clone(id: string, actor: { sub: string; name: string; role: string }) {
    const src = await prisma.task.findUnique({ where: { id } })
    if (!src) throw new AppError(404, 'NOT_FOUND', 'Task not found')
    return tasksService.create(
      {
        websiteId: src.websiteId,
        title: `${src.title} (Copy)`,
        prompt: src.prompt,
        roleId: src.roleId,
        providerKind: src.providerKind,
        model: src.model,
        priority: src.priority,
        tags: src.tags,
      },
      actor
    )
  },

  async archive(id: string) {
    return prisma.task.update({ where: { id }, data: { status: 'archived' } })
  },
}

