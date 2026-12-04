import { z } from 'zod'
import { prisma } from '@testing-agent/db'
import { exportRunToPlaywrightPlan } from '@testing-agent/executor'
import { ExportPlanOptions, RecordedStep, type ModelRoutingConfig } from '@testing-agent/shared'
import {
  buildWebsiteExecutionContext,
  insertTestPlanTx,
  markRunCancelled,
  resolveRunApproval,
  runQueue,
} from '../../queues/producers'
import { emitRunEvent, getLatestRunFrame } from '../../realtime/eventBridge'
import { AppError } from '../../utils/errors'
import { resolvePageWindow, type PaginationMeta } from '../../utils/pagination'
import { enrichStepLogsWithPlan } from '../../utils/formatStepVerification'

export const runsService = {
  async list(filters: {
    taskId?: string
    websiteId?: string
    websiteName?: string
    status?: string
    search?: string
    groupBy?: string
    page?: number
    limit?: number
  }): Promise<any[] | { items: any[]; meta: PaginationMeta }> {
    const statusFilter =
      filters.status && filters.status !== 'all'
        ? filters.status === 'error'
          ? { in: ['error', 'failed'] as any[] }
          : (filters.status as any)
        : undefined

    const where: any = {
      ...(filters.taskId ? { taskId: filters.taskId } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...((filters.websiteId && filters.websiteId !== 'all') ||
      (filters.websiteName && filters.websiteName !== 'all')
        ? {
            task: {
              ...(filters.websiteId && filters.websiteId !== 'all'
                ? { websiteId: filters.websiteId }
                : {}),
              ...(filters.websiteName && filters.websiteName !== 'all'
                ? { website: { name: filters.websiteName } }
                : {}),
            },
          }
        : {}),
      ...(filters.search
        ? {
            OR: [
              { id: { contains: filters.search } },
              { task: { title: { contains: filters.search } } },
              { task: { website: { name: { contains: filters.search } } } },
            ],
          }
        : {}),
    }

    const isPaginated = filters.page !== undefined || filters.limit !== undefined
    let windowInfo: ReturnType<typeof resolvePageWindow> | null = null
    if (isPaginated) {
      const total = await prisma.run.count({ where })
      windowInfo = resolvePageWindow(total, filters.page ?? 1, filters.limit ?? 10)
    }

    const runs = await prisma.run.findMany({
      where,
      include: {
        task: { include: { website: true } },
        triggeredBy: { select: { name: true } },
        report: { select: { passRate: true, summary: true } },
        caseResults: true,
      },
      orderBy:
        filters.groupBy === 'task'
          ? [{ task: { title: 'asc' } }, { startedAt: 'desc' }]
          : { startedAt: 'desc' },
      ...(windowInfo ? { skip: windowInfo.skip } : {}),
      take: windowInfo ? windowInfo.take : 50,
    })

    const items = runs.map((r) => {
      const repSum = (r.report?.summary as any) || null
      const isAuto = r.mode === 'autonomous'
      const totalCases = isAuto && typeof repSum?.totalItems === 'number'
        ? repSum.totalItems
        : r.caseResults.length
      const passedCases = isAuto && typeof repSum?.passedItems === 'number'
        ? repSum.passedItems
        : r.caseResults.filter((c) => c.status === 'passed').length
      const failedCases = isAuto && typeof repSum?.failedItems === 'number'
        ? repSum.failedItems
        : r.caseResults.filter((c) => c.status === 'failed' || c.status === 'error').length
      return {
        ...r,
        taskTitle: r.task.title,
        websiteName: r.task.website.name,
        environment: r.task.website.environment,
        triggeredByName: r.triggeredBy.name,
        passRate: r.report?.passRate ?? 0,
        totalCases,
        passedCases,
        failedCases,
      }
    })

    return windowInfo ? { items, meta: windowInfo.meta } : items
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
      latestFrame:
        run.status === 'running' || run.status === 'queued'
          ? getLatestRunFrame(run.id) ?? null
          : null,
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
          vision?: 'off' | 'on_demand'
          recordVideo?: boolean
          routing?: ModelRoutingConfig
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

  async respondToApproval(runId: string, approvalId: string, approved: boolean) {
    const ok = resolveRunApproval(runId, approvalId, approved)
    if (!ok) {
      throw new AppError(404, 'APPROVAL_NOT_FOUND', 'Approval request expired or was already handled')
    }
    return { runId, approvalId, approved }
  },

  async exportPlan(
    runId: string,
    rawOptions: unknown,
    actor: { sub: string; name: string; role: string }
  ) {
    const parsedOpts = ExportPlanOptions.safeParse(rawOptions || {})
    if (!parsedOpts.success) {
      throw new AppError(400, 'VALIDATION_ERROR', parsedOpts.error.issues[0]?.message || 'Invalid export options')
    }
    const options = parsedOpts.data

    const run = await prisma.run.findUnique({
      where: { id: runId },
      include: { task: { include: { website: true } } },
    })
    if (!run) throw new AppError(404, 'NOT_FOUND', 'Run not found')

    const parsedSteps = z.array(RecordedStep).safeParse(run.recordedSteps)
    if (!parsedSteps.success || parsedSteps.data.length === 0) {
      throw new AppError(400, 'NO_RECORDED_STEPS', 'This run has no recorded autonomous steps to export')
    }

    const ctx = await buildWebsiteExecutionContext(run.task.website, run.task.roleId)
    const taskCfg = (run.task.autonomousConfig as Record<string, any> | null) || {}
    let startPath = taskCfg.startPath || '/'
    if (taskCfg.startUrl) {
      try {
        startPath = new URL(taskCfg.startUrl, run.task.website.baseUrl).pathname || '/'
      } catch {
        startPath = '/'
      }
    }

    const title = options.taskName?.trim() || `${run.task.title} (Exported Plan)`
    let exported
    try {
      exported = await exportRunToPlaywrightPlan({
        summaryTitle: title,
        startPath,
        recordedSteps: parsedSteps.data,
        options,
        policy: ctx.policy,
        vault: ctx.vault,
        storageState: ctx.savedStorageState,
      })
    } catch (err: any) {
      throw new AppError(400, 'PLAN_EXPORT_FAILED', err?.message || 'Failed to export Playwright plan')
    }

    const created = await prisma.$transaction(async (tx) => {
      const targetTask = await tx.task.create({
        data: {
          websiteId: run.task.websiteId,
          configVersion: run.task.configVersion,
          title,
          prompt: run.goal || run.task.prompt || title,
          roleId: run.task.roleId,
          providerKind: run.task.providerKind,
          model: run.task.model,
          priority: run.task.priority,
          tags: ['exported', 'autonomous-run'],
          status: 'plan_generated',
          mode: 'planned',
          createdById: actor.sub,
        },
      })

      const plan = await insertTestPlanTx(tx, {
        taskId: targetTask.id,
        finalPlan: exported.plan,
        engine: run.task.providerKind,
        model: run.task.model,
        summary: exported.plan.summary,
        generatedBy: 'ai',
        status: 'in_review',
      })

      return { targetTaskId: targetTask.id, planId: plan.id }
    })

    return {
      targetTaskId: created.targetTaskId,
      planId: created.planId,
      plan: exported.plan,
      keptSteps: exported.keptSteps,
      droppedSteps: exported.droppedSteps,
      healedSteps: exported.healedSteps,
      needsReview: exported.needsReview,
    }
  },

  async deleteRun(id: string, actor: { sub: string; name: string; role: string }) {
    const existing = await prisma.run.findUnique({ where: { id } })
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Run not found')

    if (existing.status === 'running' || existing.status === 'queued') {
      markRunCancelled(id)
    }

    return prisma.$transaction(async (tx) => {
      const stepLogs = await tx.stepLog.findMany({
        where: { runId: id },
        select: { id: true },
      })
      const stepLogIds = stepLogs.map((l) => l.id)
      if (stepLogIds.length > 0) {
        await tx.qaNote.deleteMany({ where: { stepLogId: { in: stepLogIds } } })
      }
      await tx.stepLog.deleteMany({ where: { runId: id } })
      await tx.runCaseResult.deleteMany({ where: { runId: id } })
      await tx.runFinding.deleteMany({ where: { runId: id } })
      await tx.report.deleteMany({ where: { runId: id } })
      await tx.run.delete({ where: { id } })

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'run.deleted',
          entityType: 'run',
          entityId: id,
          before: existing as any,
        },
      })

      return { deleted: true, id }
    })
  },
}

