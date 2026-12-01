import { prisma } from '@testing-agent/db'
import { markRunCancelled, runQueue } from '../../queues/producers'
import { emitRunEvent } from '../../realtime/eventBridge'
import { AppError } from '../../utils/errors'
import { enrichStepLogsWithPlan } from '../../utils/formatStepVerification'

export const runsService = {
  async list(filters: { taskId?: string; websiteId?: string; status?: string }) {
    const runs = await prisma.run.findMany({
      where: {
        ...(filters.taskId ? { taskId: filters.taskId } : {}),
        ...(filters.status ? { status: filters.status as any } : {}),
        ...(filters.websiteId ? { task: { websiteId: filters.websiteId } } : {}),
      },
      include: {
        task: { include: { website: true } },
        triggeredBy: { select: { name: true } },
        report: { select: { passRate: true } },
        caseResults: true,
      },
      orderBy: { startedAt: 'desc' },
      take: 50,
    })

    return runs.map((r) => ({
      ...r,
      taskTitle: r.task.title,
      websiteName: r.task.website.name,
      environment: r.task.website.environment,
      triggeredByName: r.triggeredBy.name,
      passRate: r.report?.passRate ?? 0,
      totalCases: r.caseResults.length,
      passedCases: r.caseResults.filter((c) => c.status === 'passed').length,
      failedCases: r.caseResults.filter((c) => c.status === 'failed' || c.status === 'error').length,
    }))
  },

  async getById(id: string) {
    const run = await prisma.run.findUnique({
      where: { id },
      include: {
        task: { include: { website: true } },
        triggeredBy: { select: { name: true } },
        report: true,
        caseResults: true,
        findings: { orderBy: { createdAt: 'asc' } },
        plan: {
          include: {
            cases: {
              orderBy: { position: 'asc' },
              include: { steps: { orderBy: { position: 'asc' } } },
            },
          },
        },
        stepLogs: {
          orderBy: { startedAt: 'asc' },
          include: { notes: { orderBy: { createdAt: 'asc' } } },
        },
      },
    })
    if (!run) throw new AppError(404, 'NOT_FOUND', 'Run not found')
    const totalCases = run.caseResults.length
    const passedCases = run.caseResults.filter((c) => c.status === 'passed').length
    const failedCases = run.caseResults.filter((c) => c.status === 'failed' || c.status === 'error').length
    const computedPassRate =
      run.report?.passRate ??
      (totalCases > 0 ? Math.round((passedCases / totalCases) * 100) : 0)

    const reportSummary = (run.report?.summary as Record<string, any> | undefined) || undefined

    return {
      ...run,
      taskTitle: run.task.title,
      websiteName: run.task.website.name,
      environment: run.task.website.environment,
      triggeredByName: run.triggeredBy.name,
      passRate: computedPassRate,
      totalCases,
      passedCases,
      failedCases,
      videoUrl: reportSummary?.videoUrl ?? null,
      stepLogs: enrichStepLogsWithPlan(run.stepLogs, run.plan),
    }
  },

  async triggerRun(
    planId: string,
    idempotencyKey: string | undefined,
    actor: { sub: string; name: string; role: string },
    trigger: 'manual' | 'rerun' = 'manual'
  ) {
    if (idempotencyKey) {
      const existing = await prisma.run.findUnique({ where: { idempotencyKey } })
      if (existing) return existing
    }

    const plan = await prisma.testPlan.findUnique({ where: { id: planId }, include: { task: true } })
    if (!plan) throw new AppError(404, 'NOT_FOUND', 'Plan not found')
    if (plan.status !== 'approved') {
      throw new AppError(409, 'PLAN_NOT_APPROVED', 'Only approved plans can be executed')
    }

    const run = await prisma.$transaction(async (tx) => {
      const lastRun = await tx.run.findFirst({
        where: { taskId: plan.taskId },
        orderBy: { runNumber: 'desc' },
      })
      const runNumber = (lastRun?.runNumber ?? 0) + 1

      const created = await tx.run.create({
        data: {
          planId,
          taskId: plan.taskId,
          runNumber,
          idempotencyKey,
          trigger,
          status: 'queued',
          triggeredById: actor.sub,
        },
      })

      await tx.task.update({ where: { id: plan.taskId }, data: { status: 'running' } })
      return created
    })

    await runQueue.add('execute_run', { runId: run.id }, { jobId: `run-${run.id}` })
    return run
  },

  async triggerAutonomousRun(
    taskId: string,
    overrides:
      | {
          goal?: string
          startUrl?: string
          maxSteps?: number
          maxWallMs?: number
          allowDestructive?: boolean
        }
      | undefined,
    idempotencyKey: string | undefined,
    actor: { sub: string; name: string; role: string },
    trigger: 'manual' | 'rerun' = 'manual'
  ) {
    if (idempotencyKey) {
      const existing = await prisma.run.findUnique({ where: { idempotencyKey } })
      if (existing) return existing
    }

    const task = await prisma.task.findUnique({ where: { id: taskId }, include: { website: true } })
    if (!task) throw new AppError(404, 'NOT_FOUND', 'Task not found')

    const goal = overrides?.goal?.trim() || task.prompt || task.title
    const run = await prisma.$transaction(async (tx) => {
      const lastRun = await tx.run.findFirst({
        where: { taskId },
        orderBy: { runNumber: 'desc' },
      })
      const runNumber = (lastRun?.runNumber ?? 0) + 1

      const created = await tx.run.create({
        data: {
          planId: null,
          taskId,
          runNumber,
          idempotencyKey,
          trigger,
          mode: 'autonomous',
          goal,
          budgetState: overrides ? (overrides as any) : undefined,
          status: 'queued',
          triggeredById: actor.sub,
        },
      })

      await tx.task.update({ where: { id: taskId }, data: { status: 'running' } })
      return created
    })

    await runQueue.add('execute_run', { runId: run.id }, { jobId: `run-${run.id}` })
    return run
  },

  async cancelRun(runId: string) {
    const run = await prisma.run.findUnique({ where: { id: runId } })
    if (!run || run.finishedAt) {
      throw new AppError(409, 'RUN_ALREADY_FINISHED', 'Cannot cancel a completed run')
    }
    markRunCancelled(runId)
    const updated = await prisma.run.update({
      where: { id: runId },
      data: { status: 'cancelled', finishedAt: new Date() },
    })
    await prisma.task.update({ where: { id: run.taskId }, data: { status: 'failed' } })
    await prisma.report.upsert({
      where: { runId },
      update: { passRate: 0, summary: { stoppedByUser: true } },
      create: { runId, passRate: 0, summary: { stoppedByUser: true } },
    })
    emitRunEvent(runId, 'run.cancelled', updated)
    return updated
  },

  async addQaNote(stepLogId: string, note: string, userId: string) {
    return prisma.qaNote.create({ data: { stepLogId, note, userId } })
  },
}

