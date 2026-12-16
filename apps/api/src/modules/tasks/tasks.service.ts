import { prisma } from '@testing-agent/db'
import { OllamaProvider } from '@testing-agent/ai'
import { env } from '../../config/env'
import { markRunCancelled } from '../../queues/producers'
import { AppError } from '../../utils/errors'
import { resolvePageWindow, type PaginationMeta } from '../../utils/pagination'
import { buildGeminiProviderFromRow, resolveEffectiveGeminiKeys } from '../providers/geminiConfig'

const goalSuggestCache = new Map<string, { suggestion: string; source: 'ai' | 'fallback'; ts: number }>()
const GOAL_SUGGEST_TTL_MS = 5 * 60_000

// Verifies an optional sourceIssueId exists and belongs to the target website.
async function resolveValidatedSourceIssueId(
  rawSourceIssueId: unknown,
  websiteId: string
): Promise<string | null> {
  if (typeof rawSourceIssueId !== 'string') return null
  const sourceIssueId = rawSourceIssueId.trim()
  if (!sourceIssueId) return null

  const issue = await prisma.trackedIssue.findUnique({
    where: { id: sourceIssueId },
    select: { id: true, websiteId: true },
  })
  if (!issue) {
    throw new AppError(404, 'ISSUE_NOT_FOUND', 'Source tracked issue not found')
  }
  if (issue.websiteId !== websiteId) {
    throw new AppError(
      400,
      'ISSUE_WEBSITE_MISMATCH',
      'Source tracked issue does not belong to the selected website'
    )
  }
  return issue.id
}

export const tasksService = {
  async list(filters: {
    websiteId?: string
    websiteName?: string
    status?: string
    search?: string
    page?: number
    limit?: number
  }): Promise<any[] | { items: any[]; meta: PaginationMeta }> {
    const statusFilter =
      filters.status && filters.status !== 'all' ? (filters.status as any) : undefined
    const where: any = {
      ...(filters.websiteId && filters.websiteId !== 'all' ? { websiteId: filters.websiteId } : {}),
      ...(filters.websiteName && filters.websiteName !== 'all'
        ? { website: { name: filters.websiteName } }
        : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(filters.search
        ? {
            OR: [
              { title: { contains: filters.search } },
              { id: { contains: filters.search } },
              { website: { name: { contains: filters.search } } },
            ],
          }
        : {}),
    }

    const isPaginated = filters.page !== undefined || filters.limit !== undefined
    let windowInfo: ReturnType<typeof resolvePageWindow> | null = null
    if (isPaginated) {
      const total = await prisma.task.count({ where })
      windowInfo = resolvePageWindow(total, filters.page ?? 1, filters.limit ?? 10)
    }

    const tasks = await prisma.task.findMany({
      where,
      include: {
        website: { select: { name: true, environment: true } },
        runs: { take: 1, orderBy: { startedAt: 'desc' }, select: { id: true, status: true, report: { select: { passRate: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      ...(windowInfo ? { skip: windowInfo.skip, take: windowInfo.take } : {}),
    })

    const items = tasks.map((t) => ({
      ...t,
      sourceIssueId: t.sourceIssueId ?? null,
      websiteName: t.website.name,
      lastRunId: t.runs[0]?.id ?? null,
      lastRunPassRate: t.runs[0]?.report?.passRate ?? null,
    }))

    return windowInfo ? { items, meta: windowInfo.meta } : items
  },

  async getById(id: string) {
    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        website: true,
        runs: { orderBy: { startedAt: 'desc' }, take: 20 },
      },
    })
    if (!task) throw new AppError(404, 'NOT_FOUND', 'Task not found')
    return { ...task, sourceIssueId: task.sourceIssueId ?? null, websiteName: task.website.name }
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

    const sourceIssueId = await resolveValidatedSourceIssueId(input.sourceIssueId, input.websiteId)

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

    const effectivePrompt = String(
      input.prompt || input.instruction || input.autonomousConfig?.goal || ''
    ).trim()
    if (effectivePrompt.length < 5) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Task goal is required and must be at least 5 characters.'
      )
    }

    const task = await prisma.task.create({
      data: {
        websiteId: input.websiteId,
        configVersion: config.version,
        title: String(input.title || '').trim(),
        prompt: effectivePrompt,
        roleId: resolvedRoleId,
        providerKind: mappedProvider,
        model: input.model ?? null,
        priority: mappedPriority,
        tags: input.tags ?? [],
        mode: 'autonomous',
        sourceIssueId,
        ...(input.autonomousConfig
          ? { autonomousConfig: { ...input.autonomousConfig, goal: effectivePrompt } }
          : {}),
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

    return { ...task, sourceIssueId: task.sourceIssueId ?? null, websiteName: task.website.name }
  },

  async update(
    id: string,
    input: { title?: string; prompt?: string; instruction?: string; autonomousConfig?: Record<string, unknown> },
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

    return { ...updated, sourceIssueId: updated.sourceIssueId ?? null, websiteName: updated.website.name }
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

  async delete(id: string, actor: { sub: string; name: string; role: string }) {
    const existing = await prisma.task.findUnique({ where: { id } })
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Task not found')

    const activeRuns = await prisma.run.findMany({
      where: { taskId: id, status: { in: ['queued', 'running'] } },
      select: { id: true },
    })
    for (const r of activeRuns) {
      markRunCancelled(r.id)
    }

    return prisma.$transaction(async (tx) => {
      const runs = await tx.run.findMany({ where: { taskId: id }, select: { id: true } })
      const runIds = runs.map((r) => r.id)

      const plans = await tx.testPlan.findMany({ where: { taskId: id }, select: { id: true } })
      const planIds = plans.map((p) => p.id)

      const cases = planIds.length
        ? await tx.testCase.findMany({ where: { planId: { in: planIds } }, select: { id: true } })
        : []
      const caseIds = cases.map((c) => c.id)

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
        await tx.runFinding.deleteMany({ where: { runId: { in: runIds } } })
        await tx.report.deleteMany({ where: { runId: { in: runIds } } })
        await tx.run.deleteMany({ where: { id: { in: runIds } } })
      }

      if (caseIds.length > 0) {
        await tx.testStep.deleteMany({ where: { caseId: { in: caseIds } } })
      }
      if (planIds.length > 0) {
        await tx.testCase.deleteMany({ where: { planId: { in: planIds } } })
        await tx.testPlan.deleteMany({ where: { id: { in: planIds } } })
      }

      await tx.aiGeneration.deleteMany({ where: { taskId: id } })
      await tx.task.delete({ where: { id } })

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'task.deleted',
          entityType: 'task',
          entityId: id,
          before: existing as any,
        },
      })

      return { deleted: true, id, deletedRuns: runIds.length }
    })
  },

  async suggestGoal(
    input: {
      websiteId?: string
      title: string
      startPath?: string
      currentGoal?: string
    },
    clientSignal?: AbortSignal
  ): Promise<{ suggestion: string; source: 'ai' | 'fallback' }> {
    const websiteId = (input.websiteId || '').trim()
    const title = input.title.trim().replace(/\s+/g, ' ')
    const startPath = (input.startPath || '').trim()
    const currentGoal = (input.currentGoal || '').trim().replace(/\s+/g, ' ')
    const cacheKey = `v2:${websiteId}::${title}::${startPath}::${currentGoal}`
    const cached = goalSuggestCache.get(cacheKey)
    if (cached && Date.now() - cached.ts < GOAL_SUGGEST_TTL_MS) {
      return { suggestion: cached.suggestion, source: cached.source }
    }

    const website = websiteId
      ? await prisma.website.findUnique({
          where: { id: websiteId },
          select: { name: true, baseUrl: true },
        })
      : null

    const effectiveTitle =
      title && title !== currentGoal && title !== startPath ? title : ''
    const cleanDraft = currentGoal.replace(/[.!?]+$/, '')
    const fallbackTarget = effectiveTitle || website?.name || 'this flow'
    const fallbackSuggestion = cleanDraft
      ? /\b(verify|check|confirm|ensure|save)\b/i.test(cleanDraft)
        ? `${cleanDraft}.`
        : `${cleanDraft}, and verify the expected result.`
      : startPath
        ? `Open ${startPath} to test ${fallbackTarget} and verify the expected result.`
        : `Test ${fallbackTarget} end-to-end and verify the expected result.`

    try {
      const aiRow =
        (await prisma.aiProvider.findFirst({ where: { isDefault: true, isEnabled: true } })) ||
        (await prisma.aiProvider.findFirst({ where: { isEnabled: true } }))
      if (!aiRow) {
        return { suggestion: fallbackSuggestion, source: 'fallback' }
      }

      const provider =
        aiRow.kind === 'gemini'
          ? (() => {
              const { keys } = resolveEffectiveGeminiKeys(aiRow)
              if (keys.length === 0) return null
              return buildGeminiProviderFromRow(aiRow)
            })()
          : new OllamaProvider(
              aiRow.baseUrl || env.OLLAMA_BASE_URL,
              aiRow.defaultModel || env.OLLAMA_DEFAULT_MODEL
            )

      if (!provider) {
        return { suggestion: fallbackSuggestion, source: 'fallback' }
      }

      const userPrompt = [
        effectiveTitle ? `Task Title: ${effectiveTitle}` : null,
        website ? `Website: ${website.name} (${website.baseUrl})` : null,
        startPath ? `Start Path: ${startPath}` : null,
        currentGoal
          ? `Current goal draft: ${currentGoal}\nRefine or complete what the user is typing into 1 short, natural goal sentence without adding extra sub-steps.`
          : `Write 1 short, natural goal sentence using the task context above.`,
      ]
        .filter(Boolean)
        .join('\n')

      const sig = clientSignal
        ? AbortSignal.any([clientSignal, AbortSignal.timeout(12_000)])
        : AbortSignal.timeout(12_000)

      const res = await provider.chat(
        [
          {
            role: 'system',
            content: [
              'You help write concise QA goals for an autonomous web-testing agent.',
              'Output ONLY 1 concise, natural sentence (max ~20-30 words; NEVER a multi-sentence paragraph).',
              'Tone & style:',
              '- Direct, plain, action-oriented English.',
              '- Example 1: Open Video Gallery, test the platform filter and pagination, add a new video, and verify it appears in the list.',
              '- Example 2: Create a new album, open Manage Images, add an image from the library, and save changes.',
              'Strict rules:',
              '- NO verbose filler or robotic QA boilerplate (never use phrases like "via the management section", "to ensure correct data rendering", "by filling out all required details and submitting the form", "matches the entered details", or "Next, ... Finally, ...").',
              '- Do NOT invent unnecessary extra sub-steps or micro-manage individual fields, validations, or toast messages.',
              '- Refine ONLY what the user is typing, using the task title or start path only as context if the draft is short or empty.',
              '- Return plain text only: no quotes, markdown, bullets, JSON, headings, or prefixes.',
            ].join('\n'),
          },
          { role: 'user', content: userPrompt },
        ],
        { temperature: 0.3, signal: sig }
      )

      let rawText = (res.text || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim()

      if (rawText.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawText) as Record<string, unknown>
          if (parsed && typeof parsed === 'object') {
            const extracted =
              parsed.goal ??
              parsed.suggestion ??
              parsed.text ??
              Object.values(parsed).find((v) => typeof v === 'string')
            if (typeof extracted === 'string') {
              rawText = extracted
            }
          }
        } catch {
          const match = rawText.match(/^\{\s*"[^"]+"\s*:\s*"([\s\S]*?)"\s*\}?$/)
          if (match?.[1]) {
            rawText = match[1]
          }
        }
      }

      const cleaned = rawText
        .trim()
        .replace(/^[-*•]\s+/, '')
        .replace(/^(?:goal|suggestion|output)\s*:\s*/i, '')
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/\s+/g, ' ')
      if (cleaned.length >= 10) {
        if (goalSuggestCache.size > 100) goalSuggestCache.clear()
        goalSuggestCache.set(cacheKey, { suggestion: cleaned, source: 'ai', ts: Date.now() })
        return { suggestion: cleaned, source: 'ai' }
      }
    } catch {
      // Fall back gracefully if provider is unreachable, aborted, or times out
    }

    return { suggestion: fallbackSuggestion, source: 'fallback' }
  },
}
