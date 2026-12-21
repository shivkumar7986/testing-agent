// Run lifecycle service for querying runs, triggering autonomous executions, approvals, credentials, and cleanup.
// Exports `runsService` consumed by run routes and socket/queue handlers.
import fs from 'node:fs'
import path from 'node:path'
import { prisma } from '@testing-agent/db'
import { buildFallbackRunOverview } from '@testing-agent/ai'
import type { CredentialResponse, ModelRoutingConfig, OtpResponse } from '@testing-agent/shared'
import {
  buildWebsiteExecutionContext,
  getPendingApprovalPrompt,
  getPendingCredentialPrompt,
  getPendingOtpPrompt,
  markRunCancelled,
  resolveRunApproval,
  resolveRunCredentialRequest,
  resolveRunOtpRequest,
  runQueue,
} from '../../queues/producers'
import { emitRunEvent, getLatestRunFrame } from '../../realtime/eventBridge'
import { AppError } from '../../utils/errors'
import { resolvePageWindow, type PaginationMeta } from '../../utils/pagination'
import { FINDING_TRACKED_ISSUE_SELECT } from '../issues/issues.service'

// --- Helpers ---

function findRecordedVideoUrl(runId: string): string | null {
  try {
    const shotRoot = path.resolve(process.env.SCREENSHOT_DIR || '/tmp/sentinel-shots')
    const safeDir = runId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const dir = path.join(shotRoot, safeDir)
    if (!fs.existsSync(dir)) return null
    const webm = fs.readdirSync(dir).find((f) => f.endsWith('.webm'))
    if (!webm) return null
    return `/api/v1/videos/${encodeURIComponent(safeDir)}/${encodeURIComponent(webm)}`
  } catch {
    return null
  }
}

// --- Service ---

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
        findings: {
          orderBy: { createdAt: 'asc' },
          include: {
            trackedIssue: { select: FINDING_TRACKED_ISSUE_SELECT },
          },
        },
        stepLogs: {
          orderBy: { startedAt: 'asc' },
          include: { notes: { orderBy: { createdAt: 'asc' } } },
        },
      },
    })
    if (!run) throw new AppError(404, 'NOT_FOUND', 'Run not found')
    const reportSummary = (run.report?.summary as Record<string, any> | undefined) || undefined
    const isAuto = run.mode === 'autonomous'
    const scopeItems: any[] = Array.isArray((run.testScope as any)?.items) ? (run.testScope as any).items : []
    const totalCases = isAuto
      ? typeof reportSummary?.totalItems === 'number'
        ? reportSummary.totalItems
        : scopeItems.length
      : run.caseResults.length
    const passedCases = isAuto
      ? typeof reportSummary?.passedItems === 'number'
        ? reportSummary.passedItems
        : scopeItems.filter((i) => i.status === 'passed').length
      : run.caseResults.filter((c) => c.status === 'passed').length
    const failedCases = isAuto
      ? typeof reportSummary?.failedItems === 'number'
        ? reportSummary.failedItems
        : scopeItems.filter((i) => i.status === 'failed' || i.status === 'blocked').length
      : run.caseResults.filter((c) => c.status === 'failed' || c.status === 'error').length
    const computedPassRate =
      run.report?.passRate ??
      (totalCases > 0 ? Math.round((passedCases / totalCases) * 100) : 0)
    let overview = reportSummary?.overview ?? null
    if (!overview && ['passed', 'failed', 'error', 'cancelled'].includes(run.status)) {
      const autonomousStepLogs = run.stepLogs.filter((step: any) =>
        Boolean(step.requestSummary && (step.requestSummary as any).autonomousStepId)
      )
      const overviewSteps = autonomousStepLogs.length > 0 ? autonomousStepLogs : run.stepLogs
      overview = buildFallbackRunOverview({
        goal: run.goal || run.task.prompt || run.task.title,
        websiteName: run.task.website.name,
        startUrl: (run.testScope as any)?.startPath,
        finalStatus: run.status,
        terminationReason: run.terminationReason,
        terminationDetail: reportSummary?.terminationDetail,
        scope: run.testScope as any,
        steps: overviewSteps.map((step: any) => ({
          stepId: step.requestSummary?.autonomousStepId || step.stepId,
          status: step.status,
          checkPerformed: step.checkPerformed,
          thought: step.requestSummary?.thought,
          actions: step.requestSummary?.actions,
          blockedReasons: step.requestSummary?.blockedReasons,
          verdict: step.responseSummary?.verdict,
          detail: step.responseSummary?.detail,
          preUrl: step.requestSummary?.preUrl,
          postUrl: step.requestSummary?.postUrl,
          errorMessage: step.errorMessage,
        })),
        findings: run.findings.map((finding) => ({
          stepId: finding.stepId,
          category: finding.category,
          severity: finding.severity,
          title: finding.title,
          detail: finding.detail,
        })),
      })
    }

    const resolvedVideoUrl =
      reportSummary?.videoUrl ??
      (['passed', 'failed', 'error', 'cancelled'].includes(run.status)
        ? findRecordedVideoUrl(run.id)
        : null)

    const isRunActive = run.status === 'running' || run.status === 'queued'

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
      overview,
      siteInfo: reportSummary?.siteInfo ?? null,
      // Pass persisted token & credit usage through alongside report.summary.usage
      usage: reportSummary?.usage ?? null,
      issueDelta: reportSummary?.issueDelta ?? null,
      videoUrl: resolvedVideoUrl,
      latestFrame: isRunActive ? getLatestRunFrame(run.id) ?? null : null,
      pendingApproval: isRunActive ? getPendingApprovalPrompt(run.id) : null,
      pendingCredentialPrompt: isRunActive ? getPendingCredentialPrompt(run.id) : null,
      pendingOtpPrompt: isRunActive ? getPendingOtpPrompt(run.id) : null,
      stepLogs: run.stepLogs,
    }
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
          vision?: 'off' | 'on_demand' | 'always'
          recordVideo?: boolean
          viewport?: 'desktop' | 'tablet' | 'mobile'
          formValidation?: 'auto' | 'always' | 'off'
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

    const finishedAt = new Date()
    // Claim finishedAt atomically so concurrent worker completion cannot trip trg_run_immutable_after_finish
    const claimed = await prisma.run.updateMany({
      where: { id: runId, finishedAt: null },
      data: { status: 'cancelled', terminationReason: 'cancelled', finishedAt },
    })
    if (claimed.count === 0) {
      throw new AppError(409, 'RUN_ALREADY_FINISHED', 'Cannot cancel a completed run')
    }

    markRunCancelled(runId)
    const updated = await prisma.run.findUniqueOrThrow({ where: { id: runId } })
    await prisma.task.update({ where: { id: run.taskId }, data: { status: 'failed' } })

    const existingReport = await prisma.report.findUnique({
      where: { runId },
      select: { summary: true },
    })
    const existingSummary =
      existingReport?.summary &&
      typeof existingReport.summary === 'object' &&
      !Array.isArray(existingReport.summary)
        ? (existingReport.summary as Record<string, unknown>)
        : {}
    const cancelledSummary = {
      ...existingSummary,
      stoppedByUser: true,
      terminationReason: 'cancelled',
    }
    await prisma.report.upsert({
      where: { runId },
      update: { passRate: 0, summary: cancelledSummary as any },
      create: { runId, passRate: 0, summary: cancelledSummary as any },
    })

    emitRunEvent(runId, 'run.cancelled', updated, run.triggeredById)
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

  async respondToCredentialRequest(
    runId: string,
    requestId: string,
    payload: CredentialResponse
  ) {
    if (payload.action === 'use_saved') {
      if (!payload.credentialId) {
        throw new AppError(400, 'INVALID_CREDENTIAL', 'credentialId is required for use_saved')
      }
      const run = await prisma.run.findUnique({
        where: { id: runId },
        select: { task: { select: { websiteId: true } } },
      })
      if (!run) {
        throw new AppError(404, 'NOT_FOUND', 'Run not found')
      }
      const ownedCred = await prisma.credential.findFirst({
        where: { id: payload.credentialId, websiteId: run.task.websiteId },
        select: { id: true },
      })
      if (!ownedCred) {
        throw new AppError(
          404,
          'CREDENTIAL_NOT_FOUND',
          'Credential does not belong to this website'
        )
      }
    } else if (payload.action === 'use_custom') {
      const pendingPrompt = getPendingCredentialPrompt(runId)
      if (pendingPrompt && pendingPrompt.requestId === requestId) {
        const requiredFields = pendingPrompt.requiredFields?.length
          ? pendingPrompt.requiredFields
          : ['username', 'password']
        if (requiredFields.includes('username') && !payload.username?.trim()) {
          throw new AppError(400, 'INVALID_CREDENTIAL', 'Email or username is required')
        }
        if (requiredFields.includes('password') && !payload.password) {
          throw new AppError(400, 'INVALID_CREDENTIAL', 'Password is required')
        }
      }
    }

    const result = resolveRunCredentialRequest(runId, requestId, payload)
    if (result === 'rate_limited') {
      throw new AppError(
        429,
        'TOO_MANY_REQUESTS',
        'Maximum credential/OTP submissions (5) reached for this run'
      )
    }
    if (result !== 'ok') {
      throw new AppError(
        404,
        'CREDENTIAL_REQUEST_NOT_FOUND',
        'Credential request expired or was already handled'
      )
    }
    return { runId, requestId, action: payload.action }
  },

  async respondToOtpRequest(runId: string, requestId: string, payload: OtpResponse) {
    const result = resolveRunOtpRequest(runId, requestId, payload)
    if (result === 'rate_limited') {
      throw new AppError(
        429,
        'TOO_MANY_REQUESTS',
        'Maximum credential/OTP submissions (5) reached for this run'
      )
    }
    if (result !== 'ok') {
      throw new AppError(
        404,
        'OTP_REQUEST_NOT_FOUND',
        'OTP request expired or was already handled'
      )
    }
    return { runId, requestId, action: payload.action }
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
