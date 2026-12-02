import crypto from 'node:crypto'
import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'
import { enrichStepLogsWithPlan } from '../../utils/formatStepVerification'

export const reportsService = {
  async list() {
    return prisma.report.findMany({
      include: {
        run: {
          include: {
            task: { include: { website: true } },
            triggeredBy: { select: { name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
  },

  async getByRunId(runId: string) {
    const report = await prisma.report.findUnique({
      where: { runId },
      include: {
        run: {
          include: {
            task: { include: { website: true } },
            plan: {
              include: {
                cases: {
                  orderBy: { position: 'asc' },
                  include: { steps: { orderBy: { position: 'asc' } } },
                },
              },
            },
            stepLogs: { orderBy: { startedAt: 'asc' } },
            findings: { orderBy: { createdAt: 'asc' } },
          },
        },
      },
    })
    if (!report) throw new AppError(404, 'NOT_FOUND', 'Report not found')
    return {
      ...report,
      run: {
        ...report.run,
        stepLogs: enrichStepLogsWithPlan(report.run.stepLogs, report.run.plan),
      },
    }
  },

  async compareRuns(runAId: string, runBId: string) {
    const [runA, runB] = await Promise.all([
      prisma.run.findUnique({ where: { id: runAId }, include: { stepLogs: { orderBy: { startedAt: 'asc' } } } }),
      prisma.run.findUnique({ where: { id: runBId }, include: { stepLogs: { orderBy: { startedAt: 'asc' } } } }),
    ])
    if (!runA || !runB) throw new AppError(404, 'NOT_FOUND', 'One or both runs not found')

    const mapB = new Map(runB.stepLogs.map((s) => [s.stepId, s]))
    const diffs = runA.stepLogs.map((stepA) => {
      const stepB = mapB.get(stepA.stepId)
      return {
        stepId: stepA.stepId,
        checkPerformed: stepA.checkPerformed,
        statusA: stepA.status,
        statusB: stepB?.status ?? 'missing',
        durationMsA: stepA.durationMs,
        durationMsB: stepB?.durationMs ?? null,
        durationDeltaMs: stepB ? stepB.durationMs - stepA.durationMs : null,
        changed: stepA.status !== stepB?.status,
      }
    })
    return { runA, runB, diffs }
  },

  async createShareLink(reportId: string, expiresInHours = 72) {
    const shareToken = crypto.randomBytes(24).toString('hex')
    const shareExpiresAt = new Date(Date.now() + expiresInHours * 3600_000)
    return prisma.report.update({
      where: { id: reportId },
      data: { shareToken, shareExpiresAt },
    })
  },
}

