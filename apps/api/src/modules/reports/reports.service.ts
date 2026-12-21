import crypto from 'node:crypto'
import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'
import { FINDING_TRACKED_ISSUE_SELECT } from '../issues/issues.service'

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
            stepLogs: { orderBy: { startedAt: 'asc' } },
            findings: {
              orderBy: { createdAt: 'asc' },
              include: {
                trackedIssue: { select: FINDING_TRACKED_ISSUE_SELECT },
              },
            },
          },
        },
      },
    })
    if (!report) throw new AppError(404, 'NOT_FOUND', 'Report not found')
    return {
      ...report,
      run: {
        ...report.run,
        stepLogs: report.run.stepLogs,
      },
    }
  },

  async getForExcelExport(runId: string) {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      include: {
        task: { include: { website: true } },
        triggeredBy: { select: { name: true, email: true } },
        report: true,
        plan: {
          include: {
            cases: {
              orderBy: { position: 'asc' },
              include: { steps: { orderBy: { position: 'asc' } } },
            },
          },
        },
        caseResults: true,
        stepLogs: { orderBy: { startedAt: 'asc' } },
        findings: {
          orderBy: { createdAt: 'asc' },
          include: {
            trackedIssue: { select: FINDING_TRACKED_ISSUE_SELECT },
          },
        },
      },
    })
    if (!run) throw new AppError(404, 'NOT_FOUND', 'Run not found')
    return run
  },

  async compareRuns(runAId: string, runBId: string) {
    const [runA, runB] = await Promise.all([
      prisma.run.findUnique({ where: { id: runAId }, include: { stepLogs: { orderBy: { startedAt: 'asc' } } } }),
      prisma.run.findUnique({ where: { id: runBId }, include: { stepLogs: { orderBy: { startedAt: 'asc' } } } }),
    ])
    if (!runA || !runB) throw new AppError(404, 'NOT_FOUND', 'One or both runs not found')

    if (runA.mode === 'autonomous' || runB.mode === 'autonomous') {
      const keySteps = (logs: typeof runA.stepLogs) => {
        const counts = new Map<string, number>()
        const entries: Array<{ key: string; step: (typeof logs)[number] }> = []
        for (const s of logs) {
          const autoId = (s.requestSummary as any)?.autonomousStepId
          const baseKey =
            typeof autoId === 'string' && autoId.trim()
              ? autoId.trim()
              : `std:${(s.checkPerformed || '').trim().toLowerCase()}`
          const occ = (counts.get(baseKey) || 0) + 1
          counts.set(baseKey, occ)
          const key = occ === 1 ? baseKey : `${baseKey}#${occ}`
          entries.push({ key, step: s })
        }
        return entries
      }

      const entriesA = keySteps(runA.stepLogs)
      const entriesB = keySteps(runB.stepLogs)
      const mapB = new Map(entriesB.map((e) => [e.key, e.step]))
      const seenKeys = new Set<string>()

      const diffs: Array<{
        stepId: string
        checkPerformed: string
        statusA: string
        statusB: string
        durationMsA: number | null
        durationMsB: number | null
        durationDeltaMs: number | null
        changed: boolean
      }> = entriesA.map(({ key, step: stepA }) => {
        seenKeys.add(key)
        const stepB = mapB.get(key)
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

      for (const { key, step: stepB } of entriesB) {
        if (seenKeys.has(key)) continue
        diffs.push({
          stepId: stepB.stepId,
          checkPerformed: stepB.checkPerformed,
          statusA: 'missing',
          statusB: stepB.status,
          durationMsA: null,
          durationMsB: stepB.durationMs,
          durationDeltaMs: null,
          changed: true,
        })
      }

      const itemsA: Array<{ id?: string; title?: string; status?: string }> = Array.isArray(
        (runA.testScope as any)?.items
      )
        ? (runA.testScope as any).items
        : []
      const itemsB: Array<{ id?: string; title?: string; status?: string }> = Array.isArray(
        (runB.testScope as any)?.items
      )
        ? (runB.testScope as any).items
        : []

      const usedB = new Set<number>()
      const checklistDiffs = itemsA.map((itemA, idxA) => {
        const idA = itemA.id || `item-${idxA + 1}`
        const titleA = (itemA.title || idA).trim()
        const normTitleA = titleA.toLowerCase()
        let matchIdx = itemsB.findIndex((b, idx) => !usedB.has(idx) && b.id && b.id === itemA.id)
        if (matchIdx < 0) {
          matchIdx = itemsB.findIndex(
            (b, idx) => !usedB.has(idx) && (b.title || '').trim().toLowerCase() === normTitleA
          )
        }
        const itemB = matchIdx >= 0 ? itemsB[matchIdx] : undefined
        if (matchIdx >= 0) usedB.add(matchIdx)
        const statusA = itemA.status || 'pending'
        const statusB = itemB?.status ?? 'missing'
        return {
          id: idA,
          title: titleA,
          statusA,
          statusB,
          changed: statusA !== statusB,
        }
      })

      itemsB.forEach((itemB, idxB) => {
        if (usedB.has(idxB)) return
        const idB = itemB.id || `item-b-${idxB + 1}`
        const titleB = (itemB.title || idB).trim()
        checklistDiffs.push({
          id: idB,
          title: titleB,
          statusA: 'missing',
          statusB: itemB.status || 'pending',
          changed: true,
        })
      })

      return { runA, runB, diffs, checklistDiffs }
    }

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

