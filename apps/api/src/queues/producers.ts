import crypto from 'node:crypto'
import { prisma } from '@testing-agent/db'
import {
  OllamaProvider,
  GeminiProvider,
  compilePlaywrightPlan,
  draftTestScope,
  type SiteContext,
  type LLMProvider,
} from '@testing-agent/ai'
import {
  runPlan,
  runAutonomous,
  observeForScope,
  inspectPage,
  inspectAuthenticatedSite,
  verifyAndHealPlan,
  assertSafeTarget,
  resolveTargetUrl,
  SecretVault,
  type Policy,
  type StepResult,
  type InspectedPage,
} from '@testing-agent/executor'
import {
  AutonomousConfig,
  deserializeStep,
  secretKey,
  serializeStep,
  type ApprovalPrompt,
  type Expect,
  type PlanStrategy,
  type PlaywrightPlan,
} from '@testing-agent/shared'
import type { Prisma } from '@testing-agent/db'

function buildStdCheckResponseSummary(stdRes: Record<string, any>) {
  const payload: Record<string, any> = {}
  if (stdRes.verifiedSummary) payload.verifiedSummary = stdRes.verifiedSummary
  if (stdRes.pageName) payload.pageName = stdRes.pageName
  if (stdRes.formName) payload.formName = stdRes.formName
  if (stdRes.inputName) payload.inputName = stdRes.inputName
  if (stdRes.category) payload.category = stdRes.category
  if (Array.isArray(stdRes.requiredFields) && stdRes.requiredFields.length > 0) {
    payload.requiredFields = stdRes.requiredFields
  }
  if (Array.isArray(stdRes.testedFields) && stdRes.testedFields.length > 0) {
    payload.testedFields = stdRes.testedFields
  }
  if (stdRes.semanticSummary) payload.semanticSummary = stdRes.semanticSummary
  return Object.keys(payload).length > 0 ? (payload as any) : undefined
}
import { env } from '../config/env'
import { decryptSecret } from '../utils/crypto'
import { loadSavedSession, saveSessionState } from '../utils/sessionVault'
import { logger } from '../utils/logger'

function isAuthTaskGoal(title: string, prompt: string): boolean {
  return /\b(login|log\s*in|sign\s*in|sign\s*up|register|logout|log\s*out|unauthori[sz]ed|invalid\s+credentials)\b/i.test(
    `${title} ${prompt}`
  )
}
import { emitJobEvent, emitRunEvent } from '../realtime/eventBridge'

type ValidationType =
  | 'route_check'
  | 'form_structure'
  | 'auth_response'
  | 'redirect'
  | 'navigation'
  | 'heading'
  | 'content_rule'
  | 'custom'

export type JobState = 'queued' | 'active' | 'completed' | 'failed' | 'cancelled'

export interface InMemoryJob<T = unknown> {
  id: string
  name: string
  state: JobState
  stage?: string
  progress: number
  returnvalue: unknown
  error?: string
  errorCode?: string
  ownerId?: string
  createdAt: number
  finishedAt?: number
  controller: AbortController
  getState: () => Promise<JobState>
}

export interface PlanJobData {
  generationId: string
  taskId: string
  feedback?: string
  providerKind?: 'ollama' | 'gemini'
  model?: string
  strategy?: PlanStrategy
  basePlanId?: string
  actorId: string
}

export interface RunJobData {
  runId: string
}

// 5-minute in-memory cache for DOM inspections per (websiteId, roleSlug, url)
const inspectCache = new Map<string, { pages: InspectedPage[]; expiresAt: number }>()

export function publicErrorMessage(err: any): string {
  const code = err?.code as string | undefined
  switch (code) {
    case 'SCHEMA_REPAIR_EXHAUSTED':
      return 'AI could not produce a valid test plan after multiple attempts. Try refining the prompt or switching models.'
    case 'PROVIDER_AUTH':
      return 'AI provider authentication failed. Check the API key in Settings → AI Providers.'
    case 'PROVIDER_RATE_LIMIT':
      return 'AI provider rate limit or temporary spike reached. Please retry in a moment.'
    case 'PROVIDER_BLOCKED':
      return 'AI provider blocked the generation request due to safety/content filters.'
    case 'OUTPUT_TRUNCATED':
      return 'AI output was truncated before completion. Try simplifying the task.'
    case 'UNSAFE_TARGET':
      return err?.message || 'Target URL is not allowed by security policy.'
    case 'TIMEOUT':
      return 'Plan generation timed out before finishing.'
    case 'CANCELLED':
      return 'Plan generation was cancelled.'
    default:
      return String(err?.message || 'Background job failed').split('\n')[0].slice(0, 300)
  }
}

export function buildProvider(kind: 'ollama' | 'gemini', row: any, modelOverride?: string): LLMProvider {
  if (row && row.isEnabled === false) {
    throw Object.assign(new Error(`${kind} provider is disabled in Settings`), { code: 'PROVIDER_AUTH' })
  }
  if (kind === 'gemini') {
    const apiKey = row?.apiKeyEncrypted ? decryptSecret(row.apiKeyEncrypted) : env.GEMINI_API_KEY || ''
    if (!apiKey) {
      throw Object.assign(new Error('Gemini API key is not configured'), { code: 'PROVIDER_AUTH' })
    }
    return new GeminiProvider(apiKey, modelOverride || row?.defaultModel || env.GEMINI_DEFAULT_MODEL)
  }
  return new OllamaProvider(
    row?.baseUrl || env.OLLAMA_BASE_URL,
    modelOverride || row?.defaultModel || env.OLLAMA_DEFAULT_MODEL
  )
}

function mapExpectType(type: Expect['type']): ValidationType {
  if (type === 'route_check' || type === 'redirect' || type === 'heading' || type === 'content_rule') {
    return type
  }
  return 'custom'
}

export async function insertTestPlanTx(
  tx: Prisma.TransactionClient,
  params: {
    taskId: string
    finalPlan: PlaywrightPlan
    engine?: 'ollama' | 'gemini' | null
    model?: string | null
    tokensUsed?: number | null
    summary?: string | null
    generatedBy?: string
    status?: 'draft' | 'in_review'
  }
) {
  const latest = await tx.testPlan.findFirst({ where: { taskId: params.taskId }, orderBy: { version: 'desc' } })
  const nextVersion = (latest?.version ?? 0) + 1

  await tx.testPlan.updateMany({
    where: { taskId: params.taskId, status: { in: ['draft', 'in_review'] } },
    data: { status: 'superseded' },
  })

  const created = await tx.testPlan.create({
    data: {
      taskId: params.taskId,
      version: nextVersion,
      status: params.status || 'in_review',
      generatedBy: params.generatedBy || 'ai',
      engine: params.engine || null,
      model: params.model || null,
      tokensUsed: params.tokensUsed ?? null,
      summary: params.summary || params.finalPlan.summary || `Playwright plan v${nextVersion}`,
    },
  })

  for (const [cIdx, c] of params.finalPlan.cases.entries()) {
    await tx.testCase.create({
      data: {
        planId: created.id,
        position: cIdx + 1,
        title: c.title,
        objective: c.objective,
        expectedOutcome: c.expected_outcome || c.title,
        isOptional: Boolean(c.is_optional),
        steps: {
          create: c.steps.map((s, sIdx) => ({
            position: sIdx + 1,
            action: s.title,
            validationType: mapExpectType(s.expect.type),
            target: serializeStep(s) as any,
            expected: s.expect as any,
          })),
        },
      },
    })
  }

  return created
}

function inferStrategyFromPrompt(_prompt: string): PlanStrategy {
  return 'comprehensive'
}

function createInProcessQueue<T>(
  name: string,
  handler: (ctx: {
    jobId: string
    data: T
    signal: AbortSignal
    setStage: (s: string) => void
  }) => Promise<unknown>,
  { concurrency = 2, ttlMs = 60 * 60_000 } = {}
) {
  const jobs = new Map<string, InMemoryJob<T>>()
  const waiting: Array<() => void> = []
  let running = 0

  const pump = () => {
    while (running < concurrency && waiting.length > 0) {
      running++
      waiting.shift()!()
    }
  }

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [id, j] of jobs) {
      if (j.finishedAt && now - j.finishedAt > ttlMs) jobs.delete(id)
    }
  }, 60_000)
  sweep.unref()

  async function execute(job: InMemoryJob<T>, data: T) {
    if (job.controller.signal.aborted) {
      job.state = 'cancelled'
      job.finishedAt = Date.now()
      running--
      pump()
      return
    }
    job.state = 'active'
    try {
      job.returnvalue = await handler({
        jobId: job.id,
        data,
        signal: job.controller.signal,
        setStage: (s: string) => {
          job.stage = s
          emitJobEvent(job.id, 'job.progress', { stage: s, status: 'active' })
        },
      })
      if (job.state === 'active') {
        job.state = 'completed'
        job.progress = 100
      }
    } catch (err: any) {
      if (job.controller.signal.aborted || err?.name === 'AbortError') {
        job.state = 'cancelled'
      } else {
        job.state = 'failed'
        job.error = publicErrorMessage(err)
        job.errorCode = err?.code ?? 'JOB_FAILED'
        logger.error({ err, jobId: job.id, queue: name }, 'In-process background job failed')
      }
    } finally {
      job.finishedAt = Date.now()
      emitJobEvent(job.id, 'job.progress', {
        status: job.state,
        ...(job.state === 'completed' ? (job.returnvalue as object) : {}),
        ...(job.state === 'failed' ? { error: job.error, errorCode: job.errorCode } : {}),
      })
      running--
      pump()
    }
  }

  return {
    async add(jobName: string, data: T, opts?: { jobId?: string; ownerId?: string }) {
      const id = opts?.jobId || crypto.randomUUID()
      const job: InMemoryJob<T> = {
        id,
        name: jobName,
        state: 'queued',
        progress: 0,
        returnvalue: null,
        ownerId: opts?.ownerId,
        createdAt: Date.now(),
        controller: new AbortController(),
        getState: async () => job.state,
      }
      jobs.set(id, job)
      waiting.push(() => void execute(job, data))
      setImmediate(pump)
      return job
    },
    async getJob(id: string) {
      return jobs.get(id) ?? null
    },
    cancel(id: string) {
      const j = jobs.get(id)
      if (!j || j.finishedAt) return false
      j.controller.abort()
      if (j.state === 'queued') {
        j.state = 'cancelled'
        j.finishedAt = Date.now()
      }
      return true
    },
    async obliterate(_opts?: { force?: boolean }) {
      for (const j of jobs.values()) j.controller.abort()
      jobs.clear()
      waiting.length = 0
    },
  }
}

async function processGeneratePlan({
  jobId,
  data,
  signal,
  setStage,
}: {
  jobId: string
  data: PlanJobData
  signal: AbortSignal
  setStage: (s: string) => void
}) {
  const { generationId, taskId, feedback, actorId, strategy, basePlanId } = data

  await prisma.aiGeneration
    .update({
      where: { id: generationId },
      data: { status: 'running' },
    })
    .catch(() => { })

  const deadline = AbortSignal.timeout(Number(process.env.PLAN_GEN_DEADLINE_MS) || 180_000)
  const sig = AbortSignal.any([signal, deadline])

  try {
    sig.throwIfAborted()

    const task = await prisma.task.findUnique({ where: { id: taskId }, include: { website: true } })
    if (!task) throw Object.assign(new Error('Task not found'), { code: 'NOT_FOUND' })

    const activeProviderKind = data.providerKind || task.providerKind
    const activeModel = data.model || task.model || undefined

    const [config, providerRow, basePlanRow] = await Promise.all([
      prisma.websiteConfig.findFirst({
        where: { websiteId: task.websiteId, version: task.configVersion },
        include: { roles: true, modules: true, rules: { where: { isActive: true } } },
      }),
      prisma.aiProvider.findUnique({ where: { kind: activeProviderKind } }),
      basePlanId
        ? prisma.testPlan.findUnique({
          where: { id: basePlanId },
          include: { cases: { orderBy: { position: 'asc' }, include: { steps: { orderBy: { position: 'asc' } } } } },
        })
        : Promise.resolve(null),
    ])

    const provider = buildProvider(activeProviderKind, providerRow, activeModel)
    const role = config?.roles.find((r) => r.id === task.roleId)
    const authFlow = (config?.authFlow as Record<string, any>) ?? {}

    const allowPrivate = process.env.ALLOW_PRIVATE_TARGETS === 'true' || Boolean(task.website.isInternal)
    const baseParsed = await assertSafeTarget(task.website.baseUrl, { allowPrivate })
    const loginFullUrl = resolveTargetUrl(task.website.loginUrl || '/', task.website.baseUrl)
    await assertSafeTarget(loginFullUrl, { allowPrivate })

    setStage('inspecting')
    sig.throwIfAborted()

    // Load credentials into SecretVault for authenticated DOM inspection & pre-save verification
    const vault = new SecretVault()
    const allCreds = await prisma.credential.findMany({
      where: { websiteId: task.websiteId },
      include: { role: true },
    })
    const roleSlugFromTask = role?.name ? secretKey(role.name) : ''
    const matchedCreds = task.roleId
      ? allCreds.filter(
          (c) =>
            c.roleId === task.roleId ||
            (roleSlugFromTask && secretKey(c.role?.name || '') === roleSlugFromTask)
        )
      : allCreds
    const creds = matchedCreds.length > 0 ? matchedCreds : allCreds
    const roleName = role?.name || creds[0]?.role?.name || config?.roles[0]?.name || 'user'
    const roleSlug = secretKey(roleName)
    for (const c of creds) {
      const u = decryptSecret(c.usernameEncrypted)
      const p = decryptSecret(c.passwordEncrypted)
      const cName = c.role?.name || 'user'
      const cSlug = secretKey(cName)
      vault.set(`${cName}.username`, u)
      vault.set(`${cName}.password`, p)
      vault.set(`${cSlug}.username`, u)
      vault.set(`${cSlug}.password`, p)
    }

    const promptPaths = [...task.prompt.matchAll(/(?:^|\s)(\/[a-zA-Z0-9_/-]{2,})/g)].map((m) => m[1])
    const modulePaths = [
      ...new Set([
        ...(role?.landingPath ? [role.landingPath] : []),
        ...(config?.modules ?? []).map((m) => m.path),
        ...promptPaths,
      ]),
    ]

    const cacheKey = `${task.websiteId}::${roleSlug}::${loginFullUrl}`
    const cached = inspectCache.get(cacheKey)
    let inspectedPages: InspectedPage[] = []
    if (cached && cached.expiresAt > Date.now()) {
      inspectedPages = cached.pages
    } else {
      if (creds.length > 0) {
        const authRes = await inspectAuthenticatedSite({
          baseUrl: task.website.baseUrl,
          loginUrl: loginFullUrl,
          vault,
          usernameKey: `${roleSlug}.username`,
          passwordKey: `${roleSlug}.password`,
          usernameLabel: authFlow.usernameLabel || authFlow.usernameSelector,
          submitLabel: authFlow.submitLabel,
          modulePaths,
          timeoutMs: 10_000,
          signal: sig,
          allowPrivate,
        })
        if (authRes.ok && authRes.pages.length > 0) {
          inspectedPages = authRes.pages
          if (authRes.storageState) {
            saveSessionState(task.websiteId, roleSlug, authRes.storageState)
          }
          inspectCache.set(cacheKey, { pages: authRes.pages, expiresAt: Date.now() + 5 * 60_000 })
        } else if (!authRes.ok) {
          logger.warn({ taskId, reason: authRes.reason, detail: authRes.detail }, 'Authenticated DOM inspection failed, falling back')
        }
      }

      if (inspectedPages.length === 0) {
        const inspectRes = await inspectPage(loginFullUrl, {
          timeoutMs: 8000,
          signal: sig,
          allowPrivate,
        })
        if (inspectRes.ok) {
          inspectedPages = [inspectRes.page]
          inspectCache.set(cacheKey, { pages: inspectedPages, expiresAt: Date.now() + 5 * 60_000 })
        } else {
          logger.warn({ taskId, reason: inspectRes.reason, detail: inspectRes.detail }, 'DOM inspection skipped/failed')
        }
      }
    }
    const inspectedPage = inspectedPages[0] ?? null

    const previousPlan: PlaywrightPlan | null = basePlanRow
      ? {
        summary: basePlanRow.summary || '',
        cases: basePlanRow.cases.map((c) => ({
          id: c.id,
          title: c.title,
          objective: c.objective ?? undefined,
          expected_outcome: c.expectedOutcome,
          is_optional: c.isOptional,
          steps: c.steps.map(deserializeStep),
        })),
      }
      : null

    const detectedLandingPath =
      role?.landingPath ||
      (inspectedPages.length > 1 ? inspectedPages[1].pathname : undefined) ||
      '/'
    const savedSession = !isAuthTaskGoal(task.title, task.prompt)
      ? loadSavedSession(task.websiteId, roleSlug)
      : undefined
    const hasSavedSession = Boolean(savedSession)

    const siteCtx: SiteContext = {
      baseUrl: task.website.baseUrl,
      allowedHost: baseParsed.host,
      readOnly: false,
      role: roleName,
      landingPath: detectedLandingPath,
      hasSavedSession,
      secretKeys: { username: `${roleSlug}.username`, password: `${roleSlug}.password` },
      loginPath: new URL(loginFullUrl).pathname.replace(/\/{2,}/g, '/'),
      usernameLabel: authFlow.usernameLabel || authFlow.usernameSelector || 'Email',
      passwordLabel: authFlow.passwordLabel || authFlow.passwordSelector || 'Password',
      submitLabel: authFlow.submitLabel || 'Sign in',
      modules: (config?.modules ?? []).map((m) => ({
        name: m.name,
        path: m.path,
        heading: m.expectedHeading || m.name,
      })),
      rules: (config?.rules ?? []).map((r) => ({ id: r.id, text: r.text, priority: r.priority })),
      customInstructions: config?.customInstructions,
      strategy: strategy || inferStrategyFromPrompt(task.prompt),
      previousPlan,
      inspectedPage,
      inspectedPages,
    }

    setStage('generating')
    sig.throwIfAborted()

    const result = await compilePlaywrightPlan(task.prompt, siteCtx, provider, {
      feedback,
      modelOverride: activeModel,
      signal: sig,
    })

    // Non-destructive pre-save verification & auto-heal against live DOM
    setStage('verifying')
    sig.throwIfAborted()
    let finalPlan = result.plan
    try {
      const loginPathNorm = new URL(loginFullUrl).pathname.replace(/\/{2,}/g, '/')
      const verifyPolicy: Policy = {
        baseUrl: task.website.baseUrl,
        allowedHosts: [baseParsed.host],
        readOnly: false,
        allowedMutations: [{ method: 'POST', path: loginPathNorm }],
      }
      const verified = await verifyAndHealPlan(result.plan, verifyPolicy, vault, {
        stepTimeoutMs: 2500,
        maxVerifyMs: 25_000,
        storageState: savedSession,
        signal: sig,
      })
      finalPlan = verified.plan
      if (verified.healedCount > 0 || verified.warnings.length > 0) {
        logger.info(
          { taskId, healedCount: verified.healedCount, checkedSteps: verified.checkedSteps, warnings: verified.warnings },
          'Pre-save plan verification completed'
        )
      }
    } catch (verifyErr: any) {
      logger.warn({ taskId, err: verifyErr?.message }, 'Pre-save verification skipped')
    }

    setStage('saving')
    sig.throwIfAborted()

    let plan: { id: string } | null = null
    for (let retry = 0; retry < 3; retry++) {
      try {
        plan = await prisma.$transaction(
          async (tx) => {
            const created = await insertTestPlanTx(tx, {
              taskId,
              finalPlan,
              engine: activeProviderKind,
              model: result.model,
              tokensUsed: result.tokensIn + result.tokensOut,
            })

            await tx.task.update({ where: { id: taskId }, data: { status: 'plan_generated' } })
            await tx.aiGeneration.update({
              where: { id: generationId },
              data: {
                planId: created.id,
                model: result.model,
                rawResponse: { final: result.raw, attempts: result.attempts } as any,
                tokensIn: result.tokensIn,
                tokensOut: result.tokensOut,
                latencyMs: result.latencyMs,
                status: 'succeeded',
              },
            })
            await tx.notification.create({
              data: { userId: actorId, type: 'plan.ready', payload: { taskId, planId: created.id, title: task.title } },
            })
            return created
          },
          { timeout: 20_000, maxWait: 5_000 }
        )
        break
      } catch (err: any) {
        if (err?.code === 'P2002' && retry < 2) continue
        throw err
      }
    }

    if (!plan) throw new Error('Failed to persist plan after retries')
    return { planId: plan.id }
  } catch (err: any) {
    const isCancelled = signal.aborted || err?.name === 'AbortError'
    const isTimeout = !signal.aborted && deadline.aborted
    const code = isCancelled ? 'CANCELLED' : isTimeout ? 'TIMEOUT' : err?.code ?? 'GENERATION_FAILED'

    await prisma.aiGeneration
      .update({
        where: { id: generationId },
        data: {
          status: 'failed',
          error: isCancelled
            ? 'Cancelled by user'
            : String(err?.message ?? err).slice(0, 2000),
        },
      })
      .catch((e) => logger.error({ e, generationId }, 'Failed to record AiGeneration error'))

    if (!isCancelled) {
      await prisma.notification
        .create({
          data: {
            userId: actorId,
            type: 'plan.failed',
            payload: { taskId, error: publicErrorMessage({ ...err, code }) },
          },
        })
        .catch(() => { })
    }

    if (isTimeout) throw Object.assign(new Error('Plan generation timed out'), { code: 'TIMEOUT' })
    throw err
  }
}

async function executeAutonomousRun(params: {
  run: any
  startedAt: Date
  signal: AbortSignal
  policy: Policy
  vault: SecretVault
  savedStorageState: any
  primaryCred?: { loginUrl: string; username: string; password: string }
  runRoleSlug: string
}) {
  const { run, startedAt, signal, policy, vault, savedStorageState, primaryCred, runRoleSlug } = params
  const runId: string = run.id

  const [defaultRow, taskRow] = await Promise.all([
    prisma.aiProvider.findFirst({ where: { isDefault: true, isEnabled: true } }).then(
      async (r) => r || prisma.aiProvider.findFirst({ where: { isEnabled: true } })
    ),
    prisma.aiProvider.findUnique({ where: { kind: run.task.providerKind } }),
  ])
  const aiRow = !run.task.model && defaultRow ? defaultRow : taskRow?.isEnabled ? taskRow : defaultRow || taskRow
  const activeKind = (aiRow?.kind || run.task.providerKind) as 'ollama' | 'gemini'
  const provider = buildProvider(activeKind, aiRow, run.task.model || undefined)

  const taskCfg = (run.task.autonomousConfig as Record<string, any> | null) || {}
  const runOverrides = (run.budgetState as Record<string, any> | null) || {}

  const config = AutonomousConfig.parse({
    goal: run.goal || run.task.prompt || run.task.title,
    startPath: runOverrides.startUrl || runOverrides.startPath || taskCfg.startPath || taskCfg.startUrl,
    budget: {
      ...(taskCfg.budget || {}),
      ...(runOverrides.maxSteps ? { maxSteps: Number(runOverrides.maxSteps) } : {}),
      ...(runOverrides.maxWallMs ? { maxWallMs: Number(runOverrides.maxWallMs) } : {}),
    },
    safety: {
      ...(taskCfg.safety || {}),
      ...(runOverrides.allowDestructive !== undefined
        ? { allowDestructive: Boolean(runOverrides.allowDestructive) }
        : {}),
    },
    vision: (runOverrides as any)?.vision || taskCfg.vision || 'on_demand',
    recordVideo:
      (runOverrides as any)?.recordVideo !== undefined
        ? Boolean((runOverrides as any).recordVideo)
        : taskCfg.recordVideo !== undefined
          ? Boolean(taskCfg.recordVideo)
          : false,
    routing: taskCfg.routing,
  })

  let loginPath: string | undefined
  if (run.task.website.loginUrl) {
    try {
      const parsedLogin = new URL(run.task.website.loginUrl, policy.baseUrl)
      if (parsedLogin.pathname && parsedLogin.pathname !== '/') {
        loginPath = parsedLogin.pathname
      }
    } catch {
      loginPath = undefined
    }
  }
  const authGoal = isAuthTaskGoal(run.task.title, run.task.prompt)
  const initialTarget = config.startPath || (authGoal && loginPath ? loginPath : '/')
  const startUrl = resolveTargetUrl(initialTarget, policy.baseUrl)
  const startPath = new URL(startUrl).pathname

  const initialObs = await observeForScope(policy, startUrl, {
    storageState: savedStorageState,
    autoAuth: primaryCred,
    vault,
    stepTimeoutMs: env.STEP_TIMEOUT_MS,
  })

  const scopeRes = await draftTestScope(provider, {
    goal: config.goal,
    startPath,
    loginPath,
    observationText: initialObs.observationText,
    model: run.task.model || undefined,
    routing: config.routing,
    signal,
  })

  const scope = {
    ...scopeRes.data,
    assumptions: scopeRes.data.assumptions ?? [],
    items: scopeRes.data.items.map((item) => ({
      ...item,
      status: item.status ?? 'pending',
      evidenceStepIds: item.evidenceStepIds ?? [],
    })),
  }

  await prisma.run.update({ where: { id: runId }, data: { testScope: scope as any } })
  emitRunEvent(runId, 'run.scope', scope)

  const AUTO_CASE_ID = '00000000-0000-4000-8000-000000000002'
  let criticalFindings = 0
  let totalSteps = 0
  let passedSteps = 0

  const result = await runAutonomous(
    {
      runId,
      config,
      scope,
      policy,
      vault,
      provider,
      model: run.task.model || undefined,
      startUrl,
      loginPath,
      storageState: savedStorageState,
      autoAuth: primaryCred,
      stepTimeoutMs: env.STEP_TIMEOUT_MS,
      shotDir: process.env.SCREENSHOT_DIR || '/tmp/sentinel-shots',
      signal,
      onSaveStorageState: (st) => saveSessionState(run.task.websiteId, runRoleSlug, st),
      onFrame: (image) => emitRunEvent(runId, 'run.frame', { image }),
    },
    {
      shouldCancel: () => signal.aborted,
      onApprovalNeeded: async (prompt: ApprovalPrompt) => {
        if (signal.aborted) return false
        emitRunEvent(runId, 'run.approval_required', prompt)
        const timeoutMs = Math.max(5_000, new Date(prompt.expiresAt).getTime() - Date.now())
        const approved = await new Promise<boolean>((resolve) => {
          let settled = false
          const done = (val: boolean) => {
            if (settled) return
            settled = true
            pendingApprovals.delete(prompt.approvalId)
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolve(val)
          }
          const onAbort = () => done(false)
          const timer = setTimeout(() => done(false), timeoutMs)
          signal.addEventListener('abort', onAbort, { once: true })
          pendingApprovals.set(prompt.approvalId, { runId, resolve: done })
        })
        emitRunEvent(runId, 'run.approval_resolved', {
          approvalId: prompt.approvalId,
          runId,
          approved,
        })
        return approved
      },
      onChecklist: async (updatedScope) => {
        await prisma.run.update({ where: { id: runId }, data: { testScope: updatedScope as any } }).catch(() => {})
        emitRunEvent(runId, 'run.checklist', updatedScope)
      },
      onBudget: async (snap) => {
        await prisma.run.update({ where: { id: runId }, data: { budgetState: snap as any } }).catch(() => {})
        emitRunEvent(runId, 'run.budget', snap)
      },
      onFinding: async (f) => {
        if (f.severity === 'critical') criticalFindings++
        const row = await prisma.runFinding.create({
          data: {
            runId,
            stepId: f.stepId,
            category: f.category,
            severity: f.severity,
            title: f.title.slice(0, 200),
            detail: f.detail,
            evidence: f.evidence ? JSON.stringify(f.evidence) : null,
          },
        })
        emitRunEvent(runId, 'run.finding', row)
      },
      onStandardCheck: async (stdRes) => {
        const now = new Date()
        const stepLog = await prisma.stepLog.create({
          data: {
            runId,
            caseId: AUTO_CASE_ID,
            stepId: crypto.randomUUID(),
            status: stdRes.status,
            startedAt: new Date(now.getTime() - (stdRes.ms || 0)),
            endedAt: now,
            durationMs: stdRes.ms || 0,
            checkPerformed: stdRes.ruleName,
            responseSummary: buildStdCheckResponseSummary(stdRes),
            errorCategory: stdRes.status === 'failed' ? 'assertion_failed' : undefined,
            errorMessage: stdRes.error,
          },
        })
        emitRunEvent(runId, 'step.finished', stepLog)
      },
      onStep: async (ev) => {
        totalSteps++
        const status = ev.verify.verdict === 'not_met' ? 'failed' : 'passed'
        if (status === 'passed') passedSteps++
        const now = new Date()
        const stepSummary =
          ev.actionSummaries.join('; ') || ev.blockedReasons[0] || ev.decision.thought
        const stepLog = await prisma.stepLog.create({
          data: {
            runId,
            caseId: AUTO_CASE_ID,
            stepId: crypto.randomUUID(),
            status,
            startedAt: new Date(now.getTime() - ev.durationMs),
            endedAt: now,
            durationMs: ev.durationMs,
            checkPerformed: `${ev.stepId}: ${stepSummary}`.slice(0, 240),
            requestSummary: {
              autonomousStepId: ev.stepId,
              thought: ev.decision.thought,
              actions: ev.actionSummaries,
              blockedReasons: ev.blockedReasons,
              expect: ev.decision.expect,
              preUrl: ev.preUrl,
              postUrl: ev.postUrl,
            } as any,
            responseSummary: {
              verdict: ev.verify.verdict,
              detail: ev.verify.detail,
              ...(ev.screenshotPath ? { screenshot: ev.screenshotPath } : {}),
            } as any,
            errorCategory: status === 'failed' ? 'assertion_failed' : undefined,
            errorMessage: status === 'failed' ? ev.verify.detail.slice(0, 140) : undefined,
          },
        })
        emitRunEvent(runId, 'step.finished', stepLog)
      },
    }
  )

  const finishedAt = new Date()
  const totalItems = result.scope.items.length
  const passedItems = result.scope.items.filter((i) => i.status === 'passed').length
  const failedItems = result.scope.items.filter((i) => i.status === 'failed').length
  const blockedItems = result.scope.items.filter((i) => i.status === 'blocked').length
  const unresolved = result.scope.items.filter((i) => i.status === 'pending' || i.status === 'in_progress').length
  const passRate = totalItems
    ? Math.round((passedItems / totalItems) * 10000) / 100
    : result.reason === 'goal_complete'
      ? 100
      : 0

  const finalStatus =
    signal.aborted || result.reason === 'cancelled'
      ? 'cancelled'
      : result.reason === 'fatal_error'
        ? 'error'
        : result.reason === 'goal_complete' &&
            failedItems === 0 &&
            blockedItems === 0 &&
            unresolved === 0 &&
            criticalFindings === 0
          ? 'passed'
          : 'failed'

  const finishedRun = await prisma.run.update({
    where: { id: runId },
    data: {
      status: finalStatus,
      terminationReason: result.reason,
      budgetState: result.budget as any,
      testScope: result.scope as any,
      recordedSteps: result.recordedSteps as any,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    },
    include: { stepLogs: true, findings: true },
  })

  await prisma.task.update({
    where: { id: run.taskId },
    data: { status: finalStatus === 'passed' ? 'completed' : 'failed' },
  })

  const videoFilename = result.videoPath ? result.videoPath.split('/').pop() : undefined
  const videoUrl = videoFilename
    ? `/videos/${encodeURIComponent(runId)}/${encodeURIComponent(videoFilename)}`
    : undefined

  const createdReport = await prisma.report.create({
    data: {
      runId,
      summary: {
        mode: 'autonomous',
        terminationReason: result.reason,
        ...(result.error ? { terminationDetail: result.error } : {}),
        totalItems,
        passedItems,
        failedItems,
        blockedItems,
        unresolved,
        totalSteps,
        passedSteps,
        findingsCount: finishedRun.findings.length,
        ...(videoUrl ? { videoUrl } : {}),
      },
      passRate,
      shareToken: crypto.randomBytes(16).toString('hex'),
    },
  })

  emitRunEvent(runId, 'run.finished', {
    ...finishedRun,
    taskTitle: run.task.title,
    websiteName: run.task.website.name,
    environment: run.task.website.environment,
    passRate,
    report: { id: createdReport.id },
    ...(videoUrl ? { videoUrl } : {}),
  })

  return { ok: true, mode: 'autonomous', reason: result.reason }
}

export async function buildWebsiteExecutionContext(
  website: { id: string; baseUrl: string; loginUrl?: string | null; isInternal?: boolean | null },
  roleId?: string | null,
  options: { skipSavedSession?: boolean } = {}
) {
  const allowPrivate = process.env.ALLOW_PRIVATE_TARGETS === 'true' || Boolean(website.isInternal)
  const baseParsed = await assertSafeTarget(website.baseUrl, { allowPrivate })

  const vault = new SecretVault()
  const taskRole = roleId
    ? await prisma.websiteRole.findUnique({ where: { id: roleId } })
    : null
  const allCreds = await prisma.credential.findMany({
    where: { websiteId: website.id },
    include: { role: true },
  })
  const creds = taskRole
    ? allCreds.filter(
      (c) =>
        c.roleId === roleId ||
        secretKey(c.role?.name || '') === secretKey(taskRole.name)
    )
    : allCreds
  let hasUserKey = false
  for (const c of creds) {
    const u = decryptSecret(c.usernameEncrypted)
    const p = decryptSecret(c.passwordEncrypted)
    const name = c.role?.name || 'user'
    const slug = secretKey(name)
    if (name === 'user' || slug === 'user') hasUserKey = true
    vault.set(`${name}.username`, u)
    vault.set(`${name}.password`, p)
    vault.set(`${slug}.username`, u)
    vault.set(`${slug}.password`, p)
  }
  if (creds.length > 0 && !hasUserKey) {
    vault.set('user.username', decryptSecret(creds[0].usernameEncrypted))
    vault.set('user.password', decryptSecret(creds[0].passwordEncrypted))
  }

  const loginPath = new URL(website.loginUrl || '/', baseParsed).pathname.replace(/\/{2,}/g, '/')
  const runRoleSlug = secretKey(taskRole?.name || creds[0]?.role?.name || 'user')
  const savedStorageState = !options.skipSavedSession
    ? loadSavedSession(website.id, runRoleSlug)
    : undefined
  const primaryCred = creds[0]
    ? {
        loginUrl: website.loginUrl || '/',
        username: decryptSecret(creds[0].usernameEncrypted),
        password: decryptSecret(creds[0].passwordEncrypted),
      }
    : undefined

  const policy: Policy = {
    baseUrl: website.baseUrl,
    allowedHosts: [baseParsed.host],
    readOnly: false,
    allowedMutations: [{ method: 'POST', path: loginPath }],
  }

  return { policy, vault, savedStorageState, primaryCred, runRoleSlug }
}

async function processExecuteRun({ data, signal }: { jobId: string; data: RunJobData; signal: AbortSignal }) {
  const { runId } = data
  const run = await prisma.run.findUnique({
    where: { id: runId },
    include: {
      task: { include: { website: true } },
      plan: { include: { cases: { orderBy: { position: 'asc' }, include: { steps: { orderBy: { position: 'asc' } } } } } },
    },
  })
  if (!run) throw new Error('Run not found')

  if (signal.aborted) {
    await prisma.run.update({ where: { id: runId }, data: { status: 'cancelled', finishedAt: new Date() } }).catch(() => { })
    return { cancelled: true }
  }

  const startedAt = new Date()
  await prisma.run.update({ where: { id: runId }, data: { status: 'running', executor: 'playwright', startedAt } })
  emitRunEvent(runId, 'run.started', { runId })

  try {
    const authGoal = isAuthTaskGoal(run.task.title, run.task.prompt)
    const { policy, vault, savedStorageState, primaryCred, runRoleSlug } =
      await buildWebsiteExecutionContext(run.task.website, run.task.roleId, {
        skipSavedSession: authGoal,
      })

    if (run.mode === 'autonomous') {
      return await executeAutonomousRun({
        run,
        startedAt,
        signal,
        policy,
        vault,
        savedStorageState,
        primaryCred: !authGoal ? primaryCred : undefined,
        runRoleSlug,
      })
    }

    if (!run.plan) {
      throw new Error('Planned run is missing its test plan')
    }

    const pwPlan: PlaywrightPlan = {
      summary: run.plan.summary || '',
      cases: run.plan.cases.map((c) => ({
        id: c.id,
        title: c.title,
        objective: c.objective ?? undefined,
        expected_outcome: c.expectedOutcome,
        is_optional: c.isOptional,
        steps: c.steps.map(deserializeStep),
      })),
    }

    const stepResults: StepResult[] = []
    const runOut = await runPlan(pwPlan, policy, vault, {
      runId,
      stepTimeoutMs: env.STEP_TIMEOUT_MS,
      shotDir: process.env.SCREENSHOT_DIR || '/tmp/sentinel-shots',
      recordVideo: (run.task.autonomousConfig as any)?.recordVideo !== false,
      shouldCancel: () => signal.aborted,
      storageState: savedStorageState,
      autoAuth: !authGoal ? primaryCred : undefined,
      onSaveStorageState: (st) => saveSessionState(run.task.websiteId, runRoleSlug, st),
      onStandardCheck: async (stdRes) => {
        const now = new Date()
        const stepLog = await prisma.stepLog.create({
          data: {
            runId,
            caseId: '00000000-0000-4000-8000-000000000001',
            stepId: crypto.randomUUID(),
            status: stdRes.status,
            startedAt: new Date(now.getTime() - (stdRes.ms || 0)),
            endedAt: now,
            durationMs: stdRes.ms || 0,
            checkPerformed: stdRes.ruleName,
            responseSummary: buildStdCheckResponseSummary(stdRes),
            errorCategory: stdRes.status === 'failed' ? 'assertion_failed' : undefined,
            errorMessage: stdRes.error,
          },
        })
        emitRunEvent(runId, 'step.finished', stepLog)
      },
      onFrame: (image) => {
        emitRunEvent(runId, 'run.frame', { image })
      },
      onStepFinished: async (res) => {
        stepResults.push(res)
        const now = new Date()
        const caseId = res.caseId || run.plan!.cases[0]?.id
        if (!caseId) return
        const stepLog = await prisma.stepLog.create({
          data: {
            runId,
            caseId,
            stepId: res.id,
            status: res.status,
            startedAt: new Date(now.getTime() - res.ms),
            endedAt: now,
            durationMs: res.ms,
            checkPerformed: `${res.title} (${res.check}${res.healed ? ', healed' : ''})`,
            responseSummary: res.screenshot
              ? ({ screenshot: res.screenshot, blocked: (res as any).blocked ?? undefined } as any)
              : undefined,
            errorCategory: res.errorCategory ?? (res.status === 'failed' ? 'assertion_failed' : undefined),
            errorMessage: res.error,
            requestSummary: res.errorDetail ? ({ detail: res.errorDetail } as any) : undefined,
          },
        })
        emitRunEvent(runId, 'step.finished', stepLog)
      },
    })

    if (signal.aborted) {
      const finishedAt = new Date()
      const cancelledRun = await prisma.run.update({
        where: { id: runId },
        data: { status: 'cancelled', finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime() },
        include: { stepLogs: true, caseResults: true },
      })
      emitRunEvent(runId, 'run.finished', {
        ...cancelledRun,
        taskTitle: run.task.title,
        websiteName: run.task.website.name,
        environment: run.task.website.environment,
      })
      return { cancelled: true }
    }

    let allRequiredPassed = true
    const caseRows = run.plan!.cases.map((c) => {
      const cSteps = stepResults.filter((r) => r.caseId === c.id)
      const executed = cSteps.filter((r) => r.status !== 'skipped')
      const status =
        executed.length === 0
          ? 'skipped'
          : cSteps.some((r) => r.status === 'failed')
            ? 'failed'
            : 'passed'
      if (!c.isOptional && status !== 'passed') allRequiredPassed = false
      return {
        runId,
        caseId: c.id,
        status: status as 'passed' | 'failed' | 'skipped',
        durationMs: cSteps.reduce((sum, r) => sum + r.ms, 0),
      }
    })
    if (caseRows.length > 0) {
      await prisma.runCaseResult.createMany({ data: caseRows })
    }

    const finishedAt = new Date()
    const finalStatus = allRequiredPassed ? 'passed' : 'failed'
    const finishedRun = await prisma.run.update({
      where: { id: runId },
      data: { status: finalStatus, finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime() },
      include: { stepLogs: true, caseResults: true },
    })

    const totalCases = run.plan!.cases.length
    const passedCases = caseRows.filter((r) => r.status === 'passed').length
    const passRate = totalCases ? Math.round((passedCases / totalCases) * 10000) / 100 : 0

    await prisma.task.update({
      where: { id: run.taskId },
      data: { status: finalStatus === 'passed' ? 'completed' : 'failed' },
    })
    const videoFilename = runOut.videoPath ? runOut.videoPath.split('/').pop() : undefined
    const videoUrl = videoFilename ? `/videos/${encodeURIComponent(runId)}/${encodeURIComponent(videoFilename)}` : undefined

    const createdReport = await prisma.report.create({
      data: {
        runId,
        summary: {
          totalCases,
          passedCases,
          totalSteps: stepResults.length,
          passedSteps: stepResults.filter((r) => r.status === 'passed').length,
          ...(videoUrl ? { videoUrl } : {}),
        },
        passRate,
        shareToken: crypto.randomBytes(16).toString('hex'),
      },
    })

    await prisma.notification.create({
      data: {
        userId: run.triggeredById,
        type: finalStatus === 'passed' ? 'run.passed' : 'run.failed',
        payload: { runId, taskId: run.taskId, title: run.task.title },
      },
    })

    emitRunEvent(runId, 'run.finished', {
      ...finishedRun,
      taskTitle: run.task.title,
      websiteName: run.task.website.name,
      environment: run.task.website.environment,
      report: { id: createdReport.id },
      ...(videoUrl ? { videoUrl } : {}),
    })
    return { runId, status: finalStatus }
  } catch (err: any) {
    logger.error({ err, runId }, 'Playwright run execution errored')
    const finishedAt = new Date()
    const errMsg = publicErrorMessage(err)
    if (run.mode === 'autonomous') {
      await prisma.runFinding
        .create({
          data: {
            runId,
            category: 'console_network',
            severity: 'critical',
            title: 'Autonomous Run Error',
            detail: `${errMsg}${err?.message && err.message !== errMsg ? ` (${String(err.message).slice(0, 300)})` : ''}`,
          },
        })
        .catch(() => {})
    }
    const erroredRun = await prisma.run.update({
      where: { id: runId },
      data: {
        status: 'error',
        terminationReason: String(err?.code || 'fatal_error').slice(0, 60),
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      },
      include: { stepLogs: true, caseResults: true, findings: true },
    })
    await prisma.task.update({ where: { id: run.taskId }, data: { status: 'failed' } })
    emitRunEvent(runId, 'run.finished', {
      ...erroredRun,
      taskTitle: run.task.title,
      websiteName: run.task.website.name,
      environment: run.task.website.environment,
    })
    throw err
  }
}

export async function recoverStaleWork() {
  try {
    const [genRes, runRes] = await Promise.all([
      prisma.aiGeneration.updateMany({
        where: { status: { in: ['queued', 'running'] } },
        data: { status: 'failed', error: 'Server restarted before generation completed' },
      }),
      prisma.run.updateMany({
        where: { status: { in: ['queued', 'running'] } },
        data: { status: 'error', finishedAt: new Date() },
      }),
    ])
    if (genRes.count > 0 || runRes.count > 0) {
      logger.warn({ staleGenerations: genRes.count, staleRuns: runRes.count }, 'Recovered stale jobs after restart')
    }
  } catch (err) {
    logger.error({ err }, 'Failed to recover stale jobs')
  }
}

export const planQueue = createInProcessQueue<PlanJobData>('plan', processGeneratePlan, {
  concurrency: Number(process.env.PLAN_QUEUE_CONCURRENCY) || 2,
})
export const runQueue = createInProcessQueue<RunJobData>('run', processExecuteRun, {
  concurrency: Number(process.env.RUN_QUEUE_CONCURRENCY) || 2,
})

export function cancelJob(jobId: string): boolean {
  return planQueue.cancel(jobId) || runQueue.cancel(jobId)
}

export function markJobCancelled(jobId: string) {
  cancelJob(jobId)
}

export function markRunCancelled(runId: string) {
  runQueue.cancel(`run-${runId}`)
}

const pendingApprovals = new Map<string, { runId: string; resolve: (approved: boolean) => void }>()

export function resolveRunApproval(runId: string, approvalId: string, approved: boolean): boolean {
  const entry = pendingApprovals.get(approvalId)
  if (!entry || entry.runId !== runId) return false
  pendingApprovals.delete(approvalId)
  entry.resolve(approved)
  return true
}
