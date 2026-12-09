import { prisma } from '@testing-agent/db'
import type { AuthPayload } from './auth'
import { AppError } from '../utils/errors'

/**
 * Schema tenancy check (`packages/db/prisma/schema.prisma`):
 * This workspace is currently single-tenant (no `orgId`, `teamId`, or `tenantId` columns
 * exist on `Website`, `Task`, or `Run`; only actor attribution fields `createdById` and
 * `triggeredById` exist). Missing runs return 404 to prevent ID enumeration, and
 * mutating run actions require an explicit platform role (`admin`, `qa_lead`, `qa_engineer`).
 */
const MUTATING_ROLES = new Set<string>(['admin', 'qa_lead', 'qa_engineer'])

export type RunAccessMode = 'read' | 'mutate'

export interface AuthorizedRunContext {
  id: string
  taskId: string
  triggeredById: string
  websiteId: string
}

export async function assertRunAccess(
  user: AuthPayload | undefined,
  runId: string,
  mode: RunAccessMode = 'read'
): Promise<AuthorizedRunContext> {
  if (!user?.sub) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required')
  }
  if (typeof runId !== 'string' || !runId.trim() || runId.length > 64) {
    throw new AppError(404, 'NOT_FOUND', 'Run not found')
  }

  const run = await prisma.run.findUnique({
    where: { id: runId },
    select: {
      id: true,
      taskId: true,
      triggeredById: true,
      task: {
        select: {
          websiteId: true,
          createdById: true,
        },
      },
    },
  })

  if (!run) {
    throw new AppError(404, 'NOT_FOUND', 'Run not found')
  }

  if (mode === 'mutate' && !MUTATING_ROLES.has(String(user.role || ''))) {
    throw new AppError(403, 'FORBIDDEN', 'Read-only role cannot perform mutating run actions')
  }

  return {
    id: run.id,
    taskId: run.taskId,
    triggeredById: run.triggeredById,
    websiteId: run.task.websiteId,
  }
}

export async function assertStepLogAccess(
  user: AuthPayload | undefined,
  stepLogId: string,
  mode: RunAccessMode = 'mutate'
): Promise<AuthorizedRunContext> {
  if (!user?.sub) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required')
  }
  if (typeof stepLogId !== 'string' || !stepLogId.trim() || stepLogId.length > 64) {
    throw new AppError(404, 'NOT_FOUND', 'Step log not found')
  }

  const stepLog = await prisma.stepLog.findUnique({
    where: { id: stepLogId },
    select: { runId: true },
  })

  if (!stepLog) {
    throw new AppError(404, 'NOT_FOUND', 'Step log not found')
  }

  return assertRunAccess(user, stepLog.runId, mode)
}

export async function assertReportAccess(
  user: AuthPayload | undefined,
  reportId: string,
  mode: RunAccessMode = 'read'
): Promise<AuthorizedRunContext> {
  if (!user?.sub) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required')
  }
  if (typeof reportId !== 'string' || !reportId.trim() || reportId.length > 64) {
    throw new AppError(404, 'NOT_FOUND', 'Report not found')
  }

  const report = await prisma.report.findUnique({
    where: { id: reportId },
    select: { runId: true },
  })

  if (!report) {
    throw new AppError(404, 'NOT_FOUND', 'Report not found')
  }

  return assertRunAccess(user, report.runId, mode)
}
