import { prisma } from '@testing-agent/db'
import { lintPlaywrightPlan } from '@testing-agent/ai'
import { deserializeStep, secretKey, serializeStep, type PlanStrategy, type PlaywrightPlan } from '@testing-agent/shared'
import { buildProvider, planQueue } from '../../queues/producers'
import { AppError } from '../../utils/errors'

const planDetailInclude = {
  cases: { orderBy: { position: 'asc' as const }, include: { steps: { orderBy: { position: 'asc' as const } } } },
}

export const plansService = {
  async listByTask(taskId?: string) {
    return prisma.testPlan.findMany({
      where: taskId ? { taskId } : undefined,
      include: planDetailInclude,
      orderBy: { createdAt: 'desc' },
    })
  },

  async getById(id: string) {
    const plan = await prisma.testPlan.findUnique({
      where: { id },
      include: {
        task: { include: { website: true } },
        ...planDetailInclude,
      },
    })
    if (!plan) throw new AppError(404, 'NOT_FOUND', 'Test plan not found')
    return plan
  },

  async listGenerations(planId: string) {
    const plan = await prisma.testPlan.findUnique({ where: { id: planId }, select: { taskId: true } })
    if (!plan) throw new AppError(404, 'NOT_FOUND', 'Test plan not found')
    return prisma.aiGeneration.findMany({
      where: { taskId: plan.taskId },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        planId: true,
        providerKind: true,
        model: true,
        status: true,
        tokensIn: true,
        tokensOut: true,
        latencyMs: true,
        error: true,
        createdAt: true,
      },
    })
  },

  async enqueueGeneration(
    taskId: string,
    feedback: string | undefined,
    actor: { sub: string },
    override?: { providerKind?: 'ollama' | 'gemini'; model?: string; strategy?: PlanStrategy; basePlanId?: string }
  ) {
    const task = await prisma.task.findUnique({ where: { id: taskId } })
    if (!task) throw new AppError(404, 'NOT_FOUND', 'Task not found')

    const existingActive = await prisma.aiGeneration.findFirst({
      where: { taskId, status: { in: ['queued', 'running'] } },
      orderBy: { createdAt: 'desc' },
    })
    if (existingActive) {
      throw new AppError(409, 'GENERATION_IN_PROGRESS', 'A plan generation is already in progress for this task')
    }

    const defaultProvider = !override?.providerKind
      ? (await prisma.aiProvider.findFirst({ where: { isDefault: true, isEnabled: true } })) ||
        (await prisma.aiProvider.findFirst({ where: { isEnabled: true } }))
      : null
    const providerKind = override?.providerKind || defaultProvider?.kind || task.providerKind
    const providerRow =
      defaultProvider && defaultProvider.kind === providerKind
        ? defaultProvider
        : await prisma.aiProvider.findUnique({ where: { kind: providerKind } })
    const resolvedModel = override?.model || providerRow?.defaultModel || task.model || 'default'

    // Fail fast on missing API key or disabled provider before queueing
    try {
      buildProvider(providerKind, providerRow, override?.model || task.model || undefined)
    } catch (err: any) {
      throw new AppError(400, err?.code || 'PROVIDER_AUTH', err?.message || 'AI provider is not configured')
    }

    const generation = await prisma.aiGeneration.create({
      data: {
        taskId,
        providerKind,
        model: resolvedModel,
        promptSnapshot: {
          prompt: task.prompt,
          feedback: feedback ?? null,
          strategy: override?.strategy ?? null,
          basePlanId: override?.basePlanId ?? null,
          configVersion: task.configVersion,
        },
        status: 'queued',
      },
    })

    try {
      const job = await planQueue.add(
        'generate_plan',
        {
          generationId: generation.id,
          taskId,
          feedback,
          providerKind,
          model: override?.model || task.model || undefined,
          strategy: override?.strategy,
          basePlanId: override?.basePlanId,
          actorId: actor.sub,
        },
        { ownerId: actor.sub }
      )
      return { jobId: job.id, generationId: generation.id }
    } catch (err: any) {
      await prisma.aiGeneration
        .update({
          where: { id: generation.id },
          data: { status: 'failed', error: String(err?.message || 'Failed to enqueue job').slice(0, 500) },
        })
        .catch(() => {})
      throw err
    }
  },

  async regenerate(
    planId: string,
    feedback: string | undefined,
    actor: { sub: string },
    override?: { providerKind?: 'ollama' | 'gemini'; model?: string; strategy?: PlanStrategy }
  ) {
    const plan = await prisma.testPlan.findUnique({ where: { id: planId }, select: { id: true, taskId: true } })
    if (!plan) throw new AppError(404, 'NOT_FOUND', 'Test plan not found')
    return this.enqueueGeneration(plan.taskId, feedback, actor, { ...override, basePlanId: plan.id })
  },

  async updateCases(planId: string, cases: any[], actor?: { sub: string; name: string; role: string }) {
    return prisma.$transaction(
      async (tx) => {
        const plan = await tx.testPlan.findUnique({
          where: { id: planId },
          include: { task: { include: { website: true } } },
        })
        if (!plan) throw new AppError(404, 'NOT_FOUND', 'Plan not found')
        if (plan.status === 'approved' || plan.status === 'superseded') {
          throw new AppError(
            409,
            'PLAN_IMMUTABLE',
            `Plan v${plan.version} is ${plan.status} and immutable. Generate a new plan version to make changes.`
          )
        }

        const role = plan.task.roleId
          ? await tx.websiteRole.findUnique({ where: { id: plan.task.roleId } })
          : null
        const fallbackCred = !role
          ? await tx.credential.findFirst({
              where: { websiteId: plan.task.websiteId },
              include: { role: true },
            })
          : null
        const roleSlug = secretKey(role?.name || fallbackCred?.role?.name || 'user')

        const rebuiltPlan: PlaywrightPlan = {
          summary: plan.summary || '',
          cases: cases.map((c, cIdx) => ({
            id: c.id || `case-${cIdx + 1}`,
            title: c.title,
            objective: c.objective ?? undefined,
            expected_outcome: c.expectedOutcome,
            is_optional: Boolean(c.isOptional),
            steps: (c.steps || []).map((s: any, sIdx: number) =>
              deserializeStep({
                id: s.id || `step-${cIdx + 1}-${sIdx + 1}`,
                action: s.action,
                target: s.target,
                expected: s.expected,
              })
            ),
          })),
        }

        const lintIssues = lintPlaywrightPlan(rebuiltPlan, {
          allowedHost: new URL(plan.task.website.baseUrl).host,
          readOnly: plan.task.website.environment === 'production',
          secretKeys: { username: `${roleSlug}.username`, password: `${roleSlug}.password` },
        })
        if (lintIssues.length > 0) {
          throw new AppError(400, 'PLAN_LINT_FAILED', `Plan validation failed: ${lintIssues[0]}`, {
            issues: lintIssues,
          })
        }

        await tx.testStep.deleteMany({ where: { testCase: { planId } } })
        await tx.testCase.deleteMany({ where: { planId } })

        for (const [cIdx, c] of rebuiltPlan.cases.entries()) {
          await tx.testCase.create({
            data: {
              planId,
              position: cIdx + 1,
              title: c.title,
              objective: c.objective,
              expectedOutcome: c.expected_outcome || c.title,
              isOptional: Boolean(c.is_optional),
              steps: {
                create: c.steps.map((s, sIdx) => ({
                  position: sIdx + 1,
                  action: s.title,
                  validationType: cases[cIdx]?.steps?.[sIdx]?.validationType || 'custom',
                  target: serializeStep(s) as any,
                  expected: s.expect as any,
                })),
              },
            },
          })
        }

        if (plan.status === 'rejected') {
          await tx.testPlan.update({
            where: { id: planId },
            data: { status: 'in_review', rejectionReason: null },
          })
        }

        if (actor) {
          await tx.auditLog.create({
            data: {
              userId: actor.sub,
              actorName: actor.name,
              actorRole: actor.role,
              action: 'plan.edited',
              entityType: 'test_plan',
              entityId: planId,
              diffPreview: `cases: ${rebuiltPlan.cases.length}, steps: ${rebuiltPlan.cases.reduce(
                (n, c) => n + c.steps.length,
                0
              )}`,
            },
          })
        }

        return tx.testPlan.findUnique({
          where: { id: planId },
          include: planDetailInclude,
        })
      },
      { timeout: 20_000, maxWait: 5_000 }
    )
  },

  async approve(planId: string, actor: { sub: string; name: string; role: string }) {
    return prisma.$transaction(async (tx) => {
      const plan = await tx.testPlan.findUnique({ where: { id: planId } })
      if (!plan) throw new AppError(404, 'NOT_FOUND', 'Plan not found')
      if (plan.status === 'approved' || plan.status === 'superseded') {
        throw new AppError(409, 'PLAN_IMMUTABLE', `Plan v${plan.version} is already ${plan.status} and locked.`)
      }

      const { count } = await tx.testPlan.updateMany({
        where: { id: planId, status: { in: ['in_review', 'draft'] } },
        data: { status: 'approved', approvedById: actor.sub, approvedAt: new Date() },
      })
      if (count === 0) {
        throw new AppError(409, 'INVALID_STATE', `Plan v${plan.version} cannot be approved from "${plan.status}"`)
      }

      await tx.testPlan.updateMany({
        where: { taskId: plan.taskId, status: 'approved', id: { not: planId } },
        data: { status: 'superseded' },
      })
      const updated = await tx.testPlan.findUnique({ where: { id: planId } })
      await tx.task.updateMany({
        where: { id: plan.taskId, status: { not: 'running' } },
        data: { status: 'approved' },
      })
      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'plan.approved',
          entityType: 'test_plan',
          entityId: planId,
        },
      })
      return updated
    })
  },

  async reject(planId: string, reason: string, actor: { sub: string; name: string; role: string }) {
    return prisma.$transaction(async (tx) => {
      const plan = await tx.testPlan.findUnique({ where: { id: planId } })
      if (!plan) throw new AppError(404, 'NOT_FOUND', 'Plan not found')
      if (plan.status === 'approved' || plan.status === 'superseded') {
        throw new AppError(
          409,
          'PLAN_IMMUTABLE',
          `Plan v${plan.version} is ${plan.status} and immutable. It cannot be rejected.`
        )
      }

      const { count } = await tx.testPlan.updateMany({
        where: { id: planId, status: { in: ['in_review', 'draft'] } },
        data: { status: 'rejected', rejectionReason: reason },
      })
      if (count === 0) {
        throw new AppError(409, 'INVALID_STATE', `Plan v${plan.version} cannot be rejected from "${plan.status}"`)
      }

      const updated = await tx.testPlan.findUnique({ where: { id: planId } })
      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'plan.rejected',
          entityType: 'test_plan',
          entityId: planId,
          diffPreview: JSON.stringify({ reason: reason.slice(0, 300) }),
        },
      })
      return updated
    })
  },

  async remove(planId: string, actor: { sub: string; name: string; role: string }) {
    return prisma.$transaction(async (tx) => {
      const plan = await tx.testPlan.findUnique({ where: { id: planId } })
      if (!plan) throw new AppError(404, 'NOT_FOUND', 'Plan not found')

      const runs = await tx.run.findMany({ where: { planId }, select: { id: true } })
      const runIds = runs.map((r) => r.id)
      if (runIds.length > 0) {
        await tx.qaNote.deleteMany({ where: { stepLog: { runId: { in: runIds } } } })
        await tx.stepLog.deleteMany({ where: { runId: { in: runIds } } })
        await tx.runCaseResult.deleteMany({ where: { runId: { in: runIds } } })
        await tx.report.deleteMany({ where: { runId: { in: runIds } } })
        await tx.run.deleteMany({ where: { id: { in: runIds } } })
      }

      await tx.aiGeneration.updateMany({ where: { planId }, data: { planId: null } })
      await tx.testStep.deleteMany({ where: { testCase: { planId } } })
      await tx.testCase.deleteMany({ where: { planId } })
      await tx.testPlan.delete({ where: { id: planId } })

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'plan.deleted',
          entityType: 'test_plan',
          entityId: planId,
          diffPreview: JSON.stringify({ version: plan.version, status: plan.status }),
        },
      })
    })
  },
}
