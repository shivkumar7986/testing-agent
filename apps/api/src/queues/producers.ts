// Background run queue, autonomous execution runner, and interactive prompt bridges.
// Exports `runQueue`, `markRunCancelled`, `recoverStaleWork`, and prompt/context helpers.
import crypto from 'node:crypto'
import path from 'node:path'
import { prisma } from '@testing-agent/db'
import {
  OllamaProvider,
  draftTestScope,
  inferItemKind,
  summarizeRun,
  buildFallbackRunOverview,
  type LLMProvider,
  type TargetIssueCheck,
} from '@testing-agent/ai'
import {
  runAutonomous,
  openSessionForScope,
  assertSafeTarget,
  resolveTargetUrl,
  SecretVault,
  createUsageTracker,
  type Policy,
  type UsageTracker,
} from '@testing-agent/executor'
import {
  AutonomousConfig,
  computeIssueFingerprint,
  normalizeIssuePath,
  normalizeIssueText,
  secretKey,
  type ApprovalPrompt,
  type CredentialFieldKind,
  type CredentialPrompt,
  type CredentialResponse,
  type IssueDeltaSummary,
  type OtpPrompt,
  type OtpResponse,
  type RunUsageSummary,
  type SavedCredentialOption,
} from '@testing-agent/shared'
import { env } from '../config/env'
import { decryptSecret, encryptSecret } from '../utils/crypto'
import { loadSavedSession, saveSessionState } from '../utils/sessionVault'
import { logger } from '../utils/logger'
import { emitRunEvent, registerRunOwner } from '../realtime/eventBridge'
import { buildGeminiProviderFromRow, resolveEffectiveGeminiKeys } from '../modules/providers/geminiConfig'
import { reconcileRunIssues } from '../modules/issues/issueTracker.service'
import { FINDING_TRACKED_ISSUE_SELECT } from '../modules/issues/issues.service'

function buildStdCheckResponseSummary(
  stdRes: Record<string, any>,
  ctx?: { autonomousStepId?: string; checklistItemId?: string }
) {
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
  if (ctx?.autonomousStepId) payload.autonomousStepId = ctx.autonomousStepId
  if (ctx?.checklistItemId) payload.checklistItemId = ctx.checklistItemId
  return Object.keys(payload).length > 0 ? (payload as any) : undefined
}

function buildAllowedHosts(host: string): string[] {
  const hosts = new Set<string>([host])
  if (host.startsWith('www.')) {
    hosts.add(host.slice(4))
  } else if (!/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?$/i.test(host)) {
    hosts.add(`www.${host}`)
  }
  return Array.from(hosts)
}

function isRegistrationTaskGoal(title: string, prompt: string): boolean {
  return /\b(new\s+user|fresh\s+user|new\s+account|create\s+(?:an?\s+|new\s+)?account|sign[\s-]*up|regist\w*|join\s+(?:as|us|now))\b/i.test(
    `${title} ${prompt}`
  )
}

function isAuthTaskGoal(title: string, prompt: string): boolean {
  return (
    isRegistrationTaskGoal(title, prompt) ||
    /\b(guest\s+user|without\s+login|logged\s*out|unauthenticated|login|log[\s-]*in|sign[\s-]*in|logout|log[\s-]*out|unauthori[sz]ed|invalid\s+credentials)\b/i.test(
      `${title} ${prompt}`
    )
  )
}

function extractSameOriginGoalTarget(goal: string, baseUrl: string): string | undefined {
  const baseParsed = new URL(baseUrl)
  const allowedHosts = new Set(buildAllowedHosts(baseParsed.host).map((h) => h.toLowerCase()))
  for (const match of goal.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) {
    const candidate = match[0].replace(/[),.;!?]+$/, '')
    try {
      const target = new URL(candidate)
      if (target.protocol === baseParsed.protocol && allowedHosts.has(target.host.toLowerCase())) {
        return `${target.pathname}${target.search}`
      }
    } catch {
      continue
    }
  }
  return undefined
}

export interface RunJobData {
  runId: string
}

type InProcessJob = {
  controller: AbortController
  status: 'queued' | 'running' | 'finished'
  finishedAt?: number
}

export function buildProvider(kind: 'ollama' | 'gemini', row: any, modelOverride?: string): LLMProvider {
  if (row && row.isEnabled === false) {
    throw Object.assign(new Error(`${kind} provider is disabled in Settings`), { code: 'PROVIDER_AUTH' })
  }
  if (kind === 'gemini') {
    const { keys } = resolveEffectiveGeminiKeys(row)
    if (keys.length === 0) {
      throw Object.assign(new Error('Gemini API key is not configured'), { code: 'PROVIDER_AUTH' })
    }
    return buildGeminiProviderFromRow(row, modelOverride)
  }
  return new OllamaProvider(
    row?.baseUrl || env.OLLAMA_BASE_URL,
    modelOverride || row?.defaultModel || env.OLLAMA_DEFAULT_MODEL
  )
}

function formatValidationIssues(issues: unknown[]): string | null {
  const formatted = issues
    .slice(0, 3)
    .map((iss: any) => {
      if (!iss || typeof iss !== 'object') return ''
      const field = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : ''
      const msg = String(iss.message || 'Invalid value').trim()
      return field ? `${field} — ${msg}` : msg
    })
    .filter(Boolean)
  if (formatted.length === 0) return null
  return `Validation error: ${formatted.join('; ')}`.slice(0, 300)
}

export function publicErrorMessage(err: any): string {
  const code = err?.code as string | undefined
  switch (code) {
    case 'SCHEMA_REPAIR_EXHAUSTED':
      return 'AI could not produce a valid structured response. Try again or switch models.'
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
      return 'The operation timed out.'
    case 'CANCELLED':
      return 'The operation was cancelled.'
    default: {
      if (err?.name === 'ZodError' || Array.isArray(err?.issues) || Array.isArray(err?.errors)) {
        const rawIssues = Array.isArray(err?.issues)
          ? err.issues
          : Array.isArray(err?.errors)
            ? err.errors
            : []
        const formatted = formatValidationIssues(rawIssues)
        if (formatted) return formatted
      }
      const rawMsg = String(err?.message || '').trim()
      if (rawMsg.startsWith('[')) {
        try {
          const parsed = JSON.parse(rawMsg)
          if (Array.isArray(parsed)) {
            const formatted = formatValidationIssues(parsed)
            if (formatted) return formatted
          }
        } catch {
          // fall through to non-bracket line extraction
        }
      }
      const firstMeaningfulLine = rawMsg
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0 && line !== '[' && line !== '{' && line !== ']' && line !== '}')
      return (firstMeaningfulLine || 'Background job failed').slice(0, 300)
    }
  }
}

function createInProcessQueue<T>(
  name: string,
  handler: (ctx: { jobId: string; data: T; signal: AbortSignal }) => Promise<unknown>,
  { concurrency = 2, ttlMs = 60 * 60_000 } = {}
) {
  const jobs = new Map<string, InProcessJob>()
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
    for (const [id, job] of jobs) {
      if (job.finishedAt && now - job.finishedAt > ttlMs) jobs.delete(id)
    }
  }, 60_000)
  sweep.unref()

  async function execute(id: string, job: InProcessJob, data: T) {
    try {
      if (job.controller.signal.aborted) return
      job.status = 'running'
      await handler({ jobId: id, data, signal: job.controller.signal })
    } catch (err) {
      if (!job.controller.signal.aborted) {
        logger.error({ err, jobId: id, queue: name }, 'In-process background job failed')
      }
    } finally {
      job.status = 'finished'
      job.finishedAt = Date.now()
      running--
      pump()
    }
  }

  return {
    async add(_jobName: string, data: T, opts?: { jobId?: string }) {
      const id = opts?.jobId || crypto.randomUUID()
      const job: InProcessJob = { controller: new AbortController(), status: 'queued' }
      jobs.set(id, job)
      waiting.push(() => void execute(id, job, data))
      setImmediate(pump)
      return { id }
    },
    cancel(id: string) {
      const job = jobs.get(id)
      if (!job || job.status === 'finished') return false
      job.controller.abort()
      return true
    },
    async obliterate() {
      for (const job of jobs.values()) job.controller.abort()
      jobs.clear()
      waiting.length = 0
    },
  }
}

// Safely finalize run token usage without ever blocking report persistence
function safeFinalizeUsage(tracker: UsageTracker): RunUsageSummary | undefined {
  try {
    const summary = tracker.finalize()
    return summary.totalCalls > 0 ? summary : undefined
  } catch {
    return undefined
  }
}

// Reconciles tracked issues after run completion without ever failing the completed run.
async function safeReconcileRunIssues<T>(
  runId: string,
  fallbackFindings: T[]
): Promise<{ issueDelta: IssueDeltaSummary | null; findings: T[] }> {
  try {
    const issueDelta = await reconcileRunIssues(runId)
    const enrichedFindings = await prisma.runFinding.findMany({
      where: { runId },
      orderBy: { createdAt: 'asc' },
      include: { trackedIssue: { select: FINDING_TRACKED_ISSUE_SELECT } },
    })
    return { issueDelta, findings: enrichedFindings as unknown as T[] }
  } catch (err) {
    logger.warn({ err, runId }, 'Post-run issue reconciliation failed')
    return { issueDelta: null, findings: fallbackFindings }
  }
}

// --- Target-Issue Verification Helpers ---

// Maps autonomous step IDs and stepLog UUIDs to the page URL recorded on that step.
function buildStepUrlLookup(
  stepLogs: Array<{ stepId: string; requestSummary: unknown }>
): Map<string, string> {
  const stepUrlByStepId = new Map<string, string>()

  for (const step of stepLogs) {
    const req =
      step.requestSummary && typeof step.requestSummary === 'object'
        ? (step.requestSummary as Record<string, unknown>)
        : null
    if (!req) continue

    const stepUrl =
      typeof req.postUrl === 'string' && req.postUrl.trim()
        ? req.postUrl.trim()
        : typeof req.preUrl === 'string' && req.preUrl.trim()
          ? req.preUrl.trim()
          : ''
    if (!stepUrl) continue

    const autoStepId = typeof req.autonomousStepId === 'string' ? req.autonomousStepId.trim() : ''
    if (autoStepId) stepUrlByStepId.set(autoStepId, stepUrl)
    stepUrlByStepId.set(step.stepId, stepUrl)
  }

  return stepUrlByStepId
}

// Reads an optional page URL from serialized finding evidence JSON for path matching.
function extractFindingEvidenceUrl(rawEvidence?: string | null): string | undefined {
  if (!rawEvidence) return undefined
  try {
    const parsed = JSON.parse(rawEvidence)
    if (!parsed || typeof parsed !== 'object') return undefined
    if (typeof parsed.pageUrl === 'string' && parsed.pageUrl.trim()) return parsed.pageUrl.trim()
    if (typeof parsed.url === 'string' && parsed.url.trim()) return parsed.url.trim()
    return undefined
  } catch {
    return undefined
  }
}

// Maps persisted RunFinding rows to non-info summary items so the overview sees every detected bug.
function mapFindingsForSummary(
  findings: Array<{
    stepId?: string | null
    category: string
    severity: string
    title: string
    detail: string
  }>
) {
  return findings
    .filter((finding) => (finding.severity || '').trim().toLowerCase() !== 'info')
    .map((finding) => ({
      stepId: finding.stepId,
      category: finding.category,
      severity: finding.severity,
      title: finding.title,
      detail: finding.detail,
    }))
}

// Deterministically checks whether a verification task's linked TrackedIssue reproduced in this run.
async function resolveTargetIssueCheck(params: {
  sourceIssueId?: string | null
  findings: Array<{
    stepId?: string | null
    category: string
    severity: string
    title: string
    detail: string
    evidence?: string | null
  }>
  stepLogs: Array<{ stepId: string; requestSummary: unknown }>
  fallbackPath: string
}): Promise<TargetIssueCheck | undefined> {
  const sourceIssueId = params.sourceIssueId?.trim()
  if (!sourceIssueId) return undefined

  let sourceIssue: {
    title: string
    detail: string
    category: string
    severity: string
    normalizedPath: string
    fingerprint: string
  } | null = null

  try {
    sourceIssue = await prisma.trackedIssue.findUnique({
      where: { id: sourceIssueId },
      select: {
        title: true,
        detail: true,
        category: true,
        severity: true,
        normalizedPath: true,
        fingerprint: true,
      },
    })
  } catch (err) {
    logger.warn({ err, sourceIssueId }, 'Failed to load linked source issue for summary check')
    return undefined
  }
  if (!sourceIssue) return undefined

  const { title: sourceTitle, detail: sourceDetail, fingerprint: sourceFingerprint } = sourceIssue
  const stepUrlByStepId = buildStepUrlLookup(params.stepLogs)
  const normalizedSourceTitle = normalizeIssueText(sourceTitle)

  const reproduced = params.findings.some((finding) => {
    if ((finding.severity || '').trim().toLowerCase() === 'info') return false

    const stepKey = (finding.stepId || '').trim()
    const rawPath =
      (stepKey ? stepUrlByStepId.get(stepKey) : undefined) ||
      extractFindingEvidenceUrl(finding.evidence) ||
      params.fallbackPath
    const normalizedPath = normalizeIssuePath(rawPath)

    const fingerprint = computeIssueFingerprint({
      category: finding.category,
      normalizedPath,
      title: finding.title,
      detail: finding.detail,
    })
    if (fingerprint === sourceFingerprint) return true

    // Fallback to normalized title match when path or detail wording shifts slightly on re-run
    return Boolean(normalizedSourceTitle) && normalizeIssueText(finding.title) === normalizedSourceTitle
  })

  return {
    title: sourceTitle,
    detail: sourceDetail,
    reproduced,
  }
}

// Normalizes prompt.requiredFields with backward compatibility for legacy requestedFields metadata.
function resolvePromptRequiredFields(prompt: CredentialPrompt): CredentialFieldKind[] {
  if (Array.isArray(prompt.requiredFields) && prompt.requiredFields.length > 0) {
    return prompt.requiredFields
  }
  const legacy = (prompt as CredentialPrompt & { requestedFields?: string[] }).requestedFields
  if (Array.isArray(legacy) && legacy.length > 0) {
    return legacy.map((f) => (f === 'password' ? 'password' : 'username'))
  }
  return ['username', 'password']
}

// --- Run Finalization Helpers ---

interface RunFinishSnapshot {
  status: string
  finishedAt: Date | null
}

// Reads current run status and finishedAt so workers never mutate an already-finished row.
async function fetchRunFinishSnapshot(runId: string): Promise<RunFinishSnapshot | null> {
  return prisma.run.findUnique({
    where: { id: runId },
    select: { status: true, finishedAt: true },
  })
}

// Atomically transitions an unfinished run row and updates task status only if this worker claimed finish.
async function finalizeUnfinishedRunRecord(params: {
  runId: string
  taskId: string
  taskStatus: 'completed' | 'failed'
  runData: Record<string, any>
  existingSnapshot: RunFinishSnapshot | null
}) {
  const { runId, taskId, taskStatus, runData, existingSnapshot } = params
  let claimedFinish = false

  if (!existingSnapshot?.finishedAt) {
    const claimed = await prisma.run.updateMany({
      where: { id: runId, finishedAt: null },
      data: runData as any,
    })
    claimedFinish = claimed.count > 0
  }

  if (claimedFinish) {
    await prisma.task.update({
      where: { id: taskId },
      data: { status: taskStatus },
    })
  }

  const runWithDetails = await prisma.run.findUnique({
    where: { id: runId },
    include: {
      stepLogs: { orderBy: { startedAt: 'asc' } },
      findings: { orderBy: { createdAt: 'asc' } },
    },
  })

  return { claimedFinish, runWithDetails }
}

// --- Autonomous Run Execution ---

async function executeAutonomousRun(params: {
  run: any
  startedAt: Date
  signal: AbortSignal
  policy: Policy
  vault: SecretVault
  savedStorageState: any
  primaryCred?: { loginUrl: string; username: string; password: string }
  primaryCredId?: string
  runRoleSlug: string
  availableCredentials: SavedCredentialOption[]
  usageTracker: UsageTracker
}) {
  const {
    run,
    startedAt,
    signal,
    policy,
    vault,
    savedStorageState,
    primaryCred,
    primaryCredId,
    runRoleSlug,
    availableCredentials,
    usageTracker,
  } = params
  const runId: string = run.id
  const ownerUserId: string | undefined = run.triggeredById || undefined
  registerRunOwner(runId, ownerUserId)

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
    viewport: (runOverrides as any)?.viewport || taskCfg.viewport || 'desktop',
    formValidation: (runOverrides as any)?.formValidation || taskCfg.formValidation || 'auto',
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
  const authGoal = isAuthTaskGoal(run.task.title, run.goal || run.task.prompt)
  const regGoal = isRegistrationTaskGoal(run.task.title, run.goal || run.task.prompt)
  const goalTarget = !config.startPath
    ? extractSameOriginGoalTarget(config.goal, policy.baseUrl)
    : undefined
  const initialTarget = config.startPath || goalTarget || (authGoal && loginPath ? loginPath : policy.baseUrl)
  const startUrl = resolveTargetUrl(initialTarget, policy.baseUrl)
  const startUrlParts = new URL(startUrl)
  const startPath = `${startUrlParts.pathname}${startUrlParts.search}`

  const shotDir = path.resolve(process.env.SCREENSHOT_DIR || '/tmp/sentinel-shots')
  const prepared = await openSessionForScope(policy, startUrl, {
    runId,
    storageState: savedStorageState,
    autoAuth: regGoal ? undefined : primaryCred,
    vault,
    stepTimeoutMs: env.STEP_TIMEOUT_MS,
    shotDir,
    recordVideo: config.recordVideo !== false,
    viewport: config.viewport,
    vision: config.vision,
    providerHasVision: provider.capabilities.vision,
    onFrame: (image) => emitRunEvent(runId, 'run.frame', { image }),
  })

  let landedPath = '/'
  try {
    landedPath =
      new URL(prepared.observation.url, policy.baseUrl).pathname
        .replace(/\/{2,}/g, '/')
        .replace(/\/+$/, '') || '/'
  } catch {
    landedPath =
      (prepared.observation.pathname || '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  }
  const normalizedRequestedPath =
    startUrlParts.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
  const normalizedLandedPath = landedPath.toLowerCase()
  const redirectedToPublicOrLogin =
    normalizedRequestedPath !== '/' &&
    normalizedLandedPath !== normalizedRequestedPath &&
    (normalizedLandedPath === '/' ||
      /\/(?:log[-_]?in|sign[-_]?in)(?:\/|$)/i.test(normalizedLandedPath))
  const hasLoginVisible = prepared.observation.elements.some((e) =>
    /\b(log[\s-]*in|sign[\s-]*in)\b/i.test((e.name || '').trim())
  )
  const hasLogoutVisible = prepared.observation.elements.some((e) =>
    /\b(log[\s-]*out|sign[\s-]*out)\b/i.test((e.name || '').trim())
  )
  const authRedirectNote =
    redirectedToPublicOrLogin && hasLoginVisible && !hasLogoutVisible
      ? `Requested startPath "${startPath}" redirected to "${landedPath}" because the browser is not logged in. Log in FIRST before navigating to any target section (do NOT click public header links while logged out), then return to "${startPath}" or navigate from the authenticated dashboard sidebar.`
      : undefined
  const scopeObservationText = authRedirectNote
    ? `IMPORTANT: ${authRedirectNote}\n\n${prepared.observationText}`
    : prepared.observationText

  let scope
  try {
    const scopeRes = await draftTestScope(provider, {
      goal: config.goal,
      startPath,
      loginPath,
      formValidation: config.formValidation,
      observationText: scopeObservationText,
      screenshotBase64: prepared.initialScreenshotBase64,
      model: run.task.model || undefined,
      routing: config.routing,
      signal,
      // Capture planner-stage Gemini tokens into the shared per-run tracker
      onUsage: usageTracker.record,
    })

    scope = {
      ...scopeRes.data,
      assumptions: scopeRes.data.assumptions ?? [],
      items: scopeRes.data.items.map((item) => ({
        ...item,
        kind: item.kind && item.kind !== 'other' ? item.kind : inferItemKind(item),
        status: item.status ?? 'pending',
        evidenceStepIds: item.evidenceStepIds ?? [],
      })),
    }

    if (!signal.aborted) {
      await prisma.run.updateMany({
        where: { id: runId, finishedAt: null },
        data: { testScope: scope as any },
      })
      emitRunEvent(runId, 'run.scope', scope)
    }
  } catch (err) {
    await prepared.session.close({ saveStorageState: false }).catch(() => { })
    throw err
  }

  const AUTO_CASE_ID = '00000000-0000-4000-8000-000000000002'
  let totalSteps = 0
  let passedSteps = 0
  let internalSteps = 0
  let activeRoleSlug = runRoleSlug
  let activeCredentialId: string | undefined = primaryCredId
  let ephemeralCustomSession = false
  let pendingCustomLoginCred: { roleName: string; username: string; password: string } | null = null

  const result = await runAutonomous(
    {
      runId,
      runNumber: run.runNumber,
      taskTitle: run.task.title,
      websiteId: run.task.websiteId,
      websiteName: run.task.website.name,
      websiteEnvironment: run.task.website.environment,
      availableCredentials,
      config,
      scope,
      policy,
      vault,
      provider,
      model: run.task.model || undefined,
      startUrl,
      loginPath,
      storageState: savedStorageState,
      autoAuth: regGoal ? undefined : primaryCred,
      stepTimeoutMs: env.STEP_TIMEOUT_MS,
      shotDir,
      signal,
      usageTracker,
      initialNotes: authRedirectNote ? [authRedirectNote] : undefined,
      preparedSession: {
        session: prepared.session,
        telemetry: prepared.telemetry,
        initialObservation: prepared.observation,
      },
      onSaveStorageState: (st) => {
        if (ephemeralCustomSession) return
        const key = activeCredentialId || primaryCredId || activeRoleSlug
        if (key) saveSessionState(run.task.websiteId, key, st)
      },
      onFrame: (image) => emitRunEvent(runId, 'run.frame', { image }),
    },
    {
      shouldCancel: () => signal.aborted,
      onThought: (payload) => emitRunEvent(runId, 'run.thought', payload),
      onPointer: (payload) => emitRunEvent(runId, 'run.pointer', payload),
      onLoginVerified: async () => {
        if (!pendingCustomLoginCred) return
        const credToSave = pendingCustomLoginCred
        pendingCustomLoginCred = null
        if (ephemeralCustomSession) return
        if (!regGoal && /^qa\.reg\./i.test(credToSave.username)) {
          ephemeralCustomSession = true
          return
        }
        if (!credToSave.username || !credToSave.password) return
        try {
          const saved = await upsertWebsiteCredential(run.task.websiteId, {
            roleName: credToSave.roleName,
            username: credToSave.username,
            password: credToSave.password,
          })
          activeCredentialId = saved.id
          activeRoleSlug = secretKey(saved.roleName || 'user')
          ephemeralCustomSession = false
          emitRunEvent(runId, 'run.credential_saved', {
            websiteId: run.task.websiteId,
            roleName: saved.roleName,
            username: saved.username,
          })
        } catch (err) {
          logger.warn(
            { err, runId, websiteId: run.task.websiteId },
            'Failed to persist verified custom credentials to website config'
          )
        }
      },
      onRegistrationCredentialsCaptured: async (cred) => {
        if (!regGoal && /^qa\.reg\./i.test(cred.username)) {
          pendingCustomLoginCred = null
          ephemeralCustomSession = true
          return
        }
        try {
          const saved = await upsertWebsiteCredential(run.task.websiteId, {
            roleName: cred.roleName,
            username: cred.username,
            password: cred.password,
          })
          activeCredentialId = saved.id
          activeRoleSlug = secretKey(saved.roleName || 'user')
          ephemeralCustomSession = false
          emitRunEvent(runId, 'run.credential_saved', {
            websiteId: run.task.websiteId,
            roleName: saved.roleName,
            username: saved.username,
          })
        } catch (err) {
          logger.warn(
            { err, runId, websiteId: run.task.websiteId },
            'Failed to auto-save captured registration credentials'
          )
        }
      },
      onCredentialNeeded: async (prompt: CredentialPrompt) => {
        if (signal.aborted) return { ok: false, cancelled: true }

        if (prompt.purpose === 'registration') {
          const reqFields = resolvePromptRequiredFields(prompt)
          const needsUsername = reqFields.includes('username')
          const needsPassword = reqFields.includes('password')
          const livePrompt: CredentialPrompt = {
            ...prompt,
            purpose: 'registration',
            mode: 'input',
            allowSkipToDummy: true,
            savedCredentials: [],
            requiredFields: reqFields,
            runNumber: run.runNumber,
            taskTitle: run.task.title,
          }
          emitRunEvent(runId, 'run.credential_required', livePrompt, ownerUserId)
          const timeoutMs = Math.max(5_000, new Date(livePrompt.expiresAt).getTime() - Date.now())
          const response = await new Promise<CredentialResponse | null>((resolve) => {
            let settled = false
            const done = (val: CredentialResponse | null) => {
              if (settled) return
              settled = true
              markRequestResolved(runId, livePrompt.requestId)
              pendingCredentialRequests.delete(livePrompt.requestId)
              clearTimeout(timer)
              signal.removeEventListener('abort', onAbort)
              resolve(val)
            }
            const onAbort = () => done(null)
            const timer = setTimeout(() => done(null), timeoutMs)
            signal.addEventListener('abort', onAbort, { once: true })
            pendingCredentialRequests.set(livePrompt.requestId, {
              runId,
              prompt: livePrompt,
              resolve: done,
            })
          })

          const hasValidUsername = !needsUsername || Boolean(response?.username?.trim())
          const hasValidPassword = !needsPassword || Boolean(response?.password)
          if (response?.action === 'use_custom' && hasValidUsername && hasValidPassword) {
            const u = (response.username || prompt.prefillEmail || '').trim()
            const p = response.password || ''
            if (u) {
              vault.set('reg.username', u)
              vault.set('active.username', u)
            }
            if (p) {
              vault.set('reg.password', p)
            }
            emitRunEvent(
              runId,
              'run.credential_resolved',
              {
                requestId: livePrompt.requestId,
                runId,
                status: 'provided',
                purpose: 'registration',
                ...(u ? { username: u } : {}),
              },
              ownerUserId
            )
            return {
              ok: true,
              ...(u ? { username: u } : {}),
              ...(p ? { password: p } : {}),
            }
          }

          pendingCustomLoginCred = null
          ephemeralCustomSession = true
          emitRunEvent(
            runId,
            'run.credential_resolved',
            {
              requestId: livePrompt.requestId,
              runId,
              status: 'skipped_dummy',
              purpose: 'registration',
            },
            ownerUserId
          )
          return { ok: false, useDummy: true, cancelled: false }
        }

        let liveSavedCredentials = prompt.savedCredentials
        try {
          const freshCreds = await prisma.credential.findMany({
            where: { websiteId: run.task.websiteId },
            include: { role: true },
          })
          liveSavedCredentials = freshCreds.map((c) => ({
            id: c.id,
            roleName: c.role?.name || 'User',
            username: decryptSecret(c.usernameEncrypted),
          }))
        } catch {
          // Fall back to preloaded credentials
        }

        const reqFields = resolvePromptRequiredFields(prompt)
        const isSplitPwdPrompt =
          prompt.mode === 'input' && reqFields.length === 1 && reqFields[0] === 'password'
        const isUsernameOnlyPrompt = reqFields.length === 1 && reqFields[0] === 'username'
        const hasFailureReason = Boolean(prompt.reason && /previous login failed|failed/i.test(prompt.reason))
        const livePrompt: CredentialPrompt = {
          ...prompt,
          purpose: 'login',
          allowSkipToDummy: false,
          runNumber: run.runNumber,
          taskTitle: run.task.title,
          savedCredentials: isSplitPwdPrompt ? [] : liveSavedCredentials,
          mode: isSplitPwdPrompt ? 'input' : liveSavedCredentials.length > 0 ? 'select' : 'input',
          requiredFields: reqFields,
          reason: hasFailureReason
            ? prompt.reason
            : isSplitPwdPrompt
              ? prompt.reason || 'Enter your password to sign in.'
              : liveSavedCredentials.length > 0
                ? 'Select or confirm which saved credentials to use for login.'
                : isUsernameOnlyPrompt
                  ? prompt.reason || 'No saved credentials found for this website. Enter your email or username to continue.'
                  : 'No saved credentials found for this website. Enter login credentials to continue.',
        }

        emitRunEvent(runId, 'run.credential_required', livePrompt, ownerUserId)
        const timeoutMs = Math.max(5_000, new Date(livePrompt.expiresAt).getTime() - Date.now())
        const response = await new Promise<CredentialResponse | null>((resolve) => {
          let settled = false
          const done = (val: CredentialResponse | null) => {
            if (settled) return
            settled = true
            markRequestResolved(runId, livePrompt.requestId)
            pendingCredentialRequests.delete(livePrompt.requestId)
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolve(val)
          }
          const onAbort = () => done(null)
          const timer = setTimeout(() => done(null), timeoutMs)
          signal.addEventListener('abort', onAbort, { once: true })
          pendingCredentialRequests.set(livePrompt.requestId, {
            runId,
            prompt: livePrompt,
            resolve: done,
          })
        })

        let ok = false
        let chosenUsername: string | undefined

        const needsEmail = reqFields.includes('username')
        const needsPassword = reqFields.includes('password')

        if (response?.action === 'use_saved' && response.credentialId) {
          const row = await prisma.credential.findFirst({
            where: { id: response.credentialId, websiteId: run.task.websiteId },
            include: { role: true },
          })
          if (row) {
            const u = decryptSecret(row.usernameEncrypted)
            const p = decryptSecret(row.passwordEncrypted)
            vault.set('active.username', u)
            vault.set('active.password', p)
            vault.set('user.username', u)
            vault.set('user.password', p)
            activeRoleSlug = secretKey(row.role?.name || 'user')
            activeCredentialId = row.id
            ephemeralCustomSession = false
            pendingCustomLoginCred = null
            chosenUsername = u
            ok = true
          }
        } else if (
          response?.action === 'use_custom' &&
          (!needsEmail || Boolean(response.username?.trim())) &&
          (!needsPassword || Boolean(response.password))
        ) {
          if (needsEmail && !needsPassword) {
            const u = response.username!.trim()
            vault.set('active.username', u)
            vault.set('user.username', u)
            activeRoleSlug = secretKey(response.roleName || 'user')
            activeCredentialId = undefined
            const isDummyLike = !regGoal && /^qa\.reg\./i.test(u)
            ephemeralCustomSession = isDummyLike || response.saveToWebsite === false
            chosenUsername = u
            ok = true
            pendingCustomLoginCred =
              !ephemeralCustomSession && response.saveToWebsite !== false
                ? { roleName: response.roleName || 'User', username: u, password: '' }
                : null
          } else if (!needsEmail && needsPassword) {
            const p = response.password!
            const prevUsername =
              pendingCustomLoginCred?.username ||
              (vault.has('active.username') ? vault.resolve('{{secret:active.username}}') : '') ||
              response.username?.trim() ||
              ''
            vault.set('active.password', p)
            vault.set('user.password', p)
            if (prevUsername) chosenUsername = prevUsername
            const isDummyLike = !regGoal && /^qa\.reg\./i.test(prevUsername)
            ephemeralCustomSession = isDummyLike || ephemeralCustomSession || response.saveToWebsite === false
            ok = true
            if (isDummyLike || ephemeralCustomSession) {
              pendingCustomLoginCred = null
            } else if (pendingCustomLoginCred || (response.saveToWebsite !== false && prevUsername)) {
              pendingCustomLoginCred = {
                roleName: pendingCustomLoginCred?.roleName || response.roleName || 'User',
                username: prevUsername,
                password: p,
              }
            }
          } else {
            const u = response.username!.trim()
            const p = response.password!
            vault.set('active.username', u)
            vault.set('active.password', p)
            vault.set('user.username', u)
            vault.set('user.password', p)
            activeRoleSlug = secretKey(response.roleName || 'user')
            activeCredentialId = undefined
            const isDummyLike = !regGoal && /^qa\.reg\./i.test(u)
            ephemeralCustomSession = isDummyLike || response.saveToWebsite === false
            chosenUsername = u
            ok = true

            // Defer persistence until AuthController verifies post-login authentication
            pendingCustomLoginCred =
              !ephemeralCustomSession && response.saveToWebsite !== false
                ? { roleName: response.roleName || 'User', username: u, password: p }
                : null
          }
        }

        if (!ok) {
          pendingCustomLoginCred = null
          ephemeralCustomSession = true
        }

        emitRunEvent(
          runId,
          'run.credential_resolved',
          {
            requestId: livePrompt.requestId,
            runId,
            status: ok ? 'provided' : 'cancelled',
            ...(chosenUsername ? { username: chosenUsername } : {}),
          },
          ownerUserId
        )

        return {
          ok,
          ...(chosenUsername ? { username: chosenUsername } : {}),
          cancelled: !ok,
        }
      },
      onOtpNeeded: async (prompt: OtpPrompt) => {
        if (signal.aborted) return { ok: false, cancelled: true }
        const livePrompt: OtpPrompt = {
          ...prompt,
          runNumber: run.runNumber,
          taskTitle: run.task.title,
        }
        emitRunEvent(runId, 'run.otp_required', livePrompt, ownerUserId)
        const timeoutMs = Math.max(5_000, new Date(livePrompt.expiresAt).getTime() - Date.now())
        const response = await new Promise<OtpResponse | null>((resolve) => {
          let settled = false
          const done = (val: OtpResponse | null) => {
            if (settled) return
            settled = true
            markRequestResolved(runId, livePrompt.requestId)
            pendingOtpRequests.delete(livePrompt.requestId)
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolve(val)
          }
          const onAbort = () => done(null)
          const timer = setTimeout(() => done(null), timeoutMs)
          signal.addEventListener('abort', onAbort, { once: true })
          pendingOtpRequests.set(livePrompt.requestId, {
            runId,
            prompt: livePrompt,
            resolve: done,
          })
        })

        const code = response?.action === 'submit' ? response.code?.trim() : undefined
        if (code) {
          vault.set('otp.code', code)
          emitRunEvent(
            runId,
            'run.otp_resolved',
            {
              requestId: livePrompt.requestId,
              runId,
              status: 'provided',
            },
            ownerUserId
          )
          return { ok: true, code }
        }
        emitRunEvent(
          runId,
          'run.otp_resolved',
          {
            requestId: livePrompt.requestId,
            runId,
            status: 'cancelled',
          },
          ownerUserId
        )
        return { ok: false, cancelled: true }
      },
      onApprovalNeeded: async (prompt: ApprovalPrompt) => {
        if (signal.aborted) return false
        const enrichedPrompt: ApprovalPrompt = {
          ...prompt,
          runNumber: run.runNumber,
          taskTitle: run.task.title,
          websiteName: run.task.website.name,
        }
        emitRunEvent(runId, 'run.approval_required', enrichedPrompt, ownerUserId)
        const timeoutMs = Math.max(5_000, new Date(enrichedPrompt.expiresAt).getTime() - Date.now())
        const approved = await new Promise<boolean>((resolve) => {
          let settled = false
          const done = (val: boolean) => {
            if (settled) return
            settled = true
            pendingApprovals.delete(enrichedPrompt.approvalId)
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolve(val)
          }
          const onAbort = () => done(false)
          const timer = setTimeout(() => done(false), timeoutMs)
          signal.addEventListener('abort', onAbort, { once: true })
          pendingApprovals.set(enrichedPrompt.approvalId, {
            runId,
            prompt: enrichedPrompt,
            resolve: done,
          })
        })
        emitRunEvent(
          runId,
          'run.approval_resolved',
          {
            approvalId: enrichedPrompt.approvalId,
            runId,
            approved,
          },
          ownerUserId
        )
        return approved
      },
      onChecklist: async (updatedScope) => {
        await prisma.run
          .updateMany({
            where: { id: runId, finishedAt: null },
            data: { testScope: updatedScope as any },
          })
          .catch(() => { })
        emitRunEvent(runId, 'run.checklist', updatedScope)
      },
      onBudget: async (snap) => {
        await prisma.run
          .updateMany({
            where: { id: runId, finishedAt: null },
            data: { budgetState: snap as any },
          })
          .catch(() => { })
        emitRunEvent(runId, 'run.budget', snap)
      },
      onFinding: async (f) => {
        const cleanTitle = vault.scrub(f.title).slice(0, 200)
        const cleanDetail = vault.scrub(f.detail)
        const cleanEvidence = f.evidence ? vault.scrub(JSON.stringify(f.evidence)) : null
        const row = await prisma.runFinding.create({
          data: {
            runId,
            stepId: f.stepId,
            category: f.category,
            severity: f.severity,
            title: cleanTitle,
            detail: cleanDetail,
            evidence: cleanEvidence,
          },
        })
        emitRunEvent(runId, 'run.finding', row)
      },
      onStandardCheck: async (stdRes, stdCtx) => {
        const now = new Date()
        const scrubbedStdRes = {
          ...stdRes,
          ...(stdRes.verifiedSummary ? { verifiedSummary: vault.scrub(stdRes.verifiedSummary) } : {}),
          ...(stdRes.error ? { error: vault.scrub(stdRes.error) } : {}),
        }
        const stepLog = await prisma.stepLog.create({
          data: {
            runId,
            caseId: AUTO_CASE_ID,
            stepId: crypto.randomUUID(),
            status: stdRes.status,
            startedAt: new Date(now.getTime() - (stdRes.ms || 0)),
            endedAt: now,
            durationMs: stdRes.ms || 0,
            checkPerformed: vault.scrub(stdRes.ruleName),
            responseSummary: buildStdCheckResponseSummary(scrubbedStdRes, stdCtx),
            errorCategory: stdRes.status === 'failed' ? 'assertion_failed' : undefined,
            errorMessage: scrubbedStdRes.error,
          },
        })
        emitRunEvent(runId, 'step.finished', stepLog)
      },
      onStep: async (ev) => {
        const isInternal = Boolean(ev.internal || ev.executedActionsCount === 0)
        const isFinishStep = ev.decision.actions.some((a) => a.type === 'finish')
        const status: 'passed' | 'failed' | 'skipped' = isInternal
          ? 'skipped'
          : ev.verify.verdict === 'met'
            ? 'passed'
            : 'failed'
        if (isInternal) {
          internalSteps++
        } else if (!isFinishStep) {
          totalSteps++
          if (status === 'passed') passedSteps++
        }
        const now = new Date()
        const cleanThought = vault.scrub(ev.decision.thought)
        const cleanActions = ev.actionSummaries.map((s) => vault.scrub(s))
        const cleanBlockedReasons = ev.blockedReasons.map((s) => vault.scrub(s))
        const cleanVerifyDetail = vault.scrub(ev.verify.detail)
        const cleanCapturedFeedback =
          ev.capturedFeedback && ev.capturedFeedback.length > 0
            ? ev.capturedFeedback
              .slice(0, 4)
              .map(
                (fb) =>
                  `[${fb.tone}/${fb.kind}${fb.persisted ? '' : '/transient'}] "${vault.scrub(fb.text)}"`
              )
              .join('; ')
            : undefined
        const cleanPreUrl = vault.scrub(ev.preUrl)
        const cleanPostUrl = vault.scrub(ev.postUrl)
        let cleanExpect = ev.decision.expect
        try {
          if (cleanExpect !== undefined) {
            cleanExpect = JSON.parse(vault.scrub(JSON.stringify(cleanExpect)))
          }
        } catch {
          // keep original expect object if JSON parse fails
        }
        const stepSummary =
          cleanActions.join('; ') || cleanBlockedReasons[0] || cleanThought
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
              internal: isInternal,
              ...(ev.decision.checklistItemId
                ? { checklistItemId: ev.decision.checklistItemId }
                : {}),
              thought: cleanThought,
              actions: cleanActions,
              blockedReasons: cleanBlockedReasons,
              expect: cleanExpect,
              preUrl: cleanPreUrl,
              postUrl: cleanPostUrl,
            } as any,
            responseSummary: {
              verdict: ev.verify.verdict,
              detail: cleanVerifyDetail,
              ...(ev.screenshotPath ? { screenshot: ev.screenshotPath } : {}),
              ...(cleanCapturedFeedback ? { capturedFeedback: cleanCapturedFeedback } : {}),
            } as any,
            errorCategory: status === 'failed' ? 'assertion_failed' : undefined,
            errorMessage: status === 'failed' ? cleanVerifyDetail.slice(0, 140) : undefined,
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
  const skippedItems = result.scope.items.filter((i) => i.status === 'skipped').length
  const unresolved = result.scope.items.filter((i) => i.status === 'pending' || i.status === 'in_progress').length
  const passRate = totalItems
    ? Math.round((passedItems / totalItems) * 10000) / 100
    : result.reason === 'goal_complete'
      ? 100
      : 0

  const currentDbRun = await fetchRunFinishSnapshot(runId)
  const wasCancelled =
    signal.aborted || result.reason === 'cancelled' || currentDbRun?.status === 'cancelled'

  const skippedOnlySafeValidation = result.scope.items
    .filter((i) => i.status === 'skipped')
    .every(
      (i) =>
        config.formValidation === 'off' ||
        (i.risk === 'safe' && inferItemKind(i) === 'form_validation')
    )

  const allChecklistPassed =
    failedItems === 0 &&
    blockedItems === 0 &&
    unresolved === 0 &&
    (totalItems > 0
      ? passedItems > 0 && (skippedItems === 0 || skippedOnlySafeValidation)
      : result.reason === 'goal_complete')

  const finalStatus = wasCancelled
    ? 'cancelled'
    : result.reason === 'fatal_error'
      ? 'error'
      : allChecklistPassed
        ? 'passed'
        : 'failed'

  const videoFilename = result.videoPath ? path.basename(result.videoPath) : undefined
  const videoUrl = videoFilename
    ? `/api/v1/videos/${encodeURIComponent(runId)}/${encodeURIComponent(videoFilename)}`
    : undefined

  // Fetch steps & findings and upsert Report BEFORE marking Run finished so GET /runs/:id never sees report:null / videoUrl:null
  const [stepLogs, findings] = await Promise.all([
    prisma.stepLog.findMany({ where: { runId }, orderBy: { startedAt: 'asc' } }),
    prisma.runFinding.findMany({ where: { runId }, orderBy: { createdAt: 'asc' } }),
  ])

  const autonomousStepLogs = stepLogs.filter((step: any) =>
    Boolean(step.requestSummary && (step.requestSummary as any).autonomousStepId)
  )
  const overviewStepLogs = autonomousStepLogs.length > 0 ? autonomousStepLogs : stepLogs
  const targetIssueCheck = await resolveTargetIssueCheck({
    sourceIssueId: run.task.sourceIssueId,
    findings,
    stepLogs,
    fallbackPath: startPath || startUrl || '/',
  })

  const overviewInput = {
    goal: config.goal,
    websiteName: run.task.website.name,
    startUrl,
    finalStatus,
    terminationReason: wasCancelled ? 'cancelled' : result.reason,
    terminationDetail: result.error,
    scope: result.scope,
    steps: overviewStepLogs.map((step: any) => ({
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
      ...(typeof step.responseSummary?.capturedFeedback === 'string' &&
        step.responseSummary.capturedFeedback.trim()
        ? { capturedFeedback: step.responseSummary.capturedFeedback.trim() }
        : {}),
      errorMessage: step.errorMessage,
    })),
    findings: mapFindingsForSummary(findings),
    ...(targetIssueCheck ? { targetIssueCheck } : {}),
    model: run.task.model || undefined,
    routing: config.routing,
    // Capture post-run summary Gemini tokens into the same run usage bucket
    onUsage: usageTracker.record,
  }
  let overview
  try {
    overview = wasCancelled
      ? buildFallbackRunOverview(overviewInput)
      : await summarizeRun(provider, overviewInput)
  } catch (err) {
    logger.warn({ err, runId }, 'AI run overview generation failed; using fallback summary')
    overview = buildFallbackRunOverview(overviewInput)
  }

  // Finalize combined planner + executor + summary token usage for DB persistence and socket emit
  const runUsage = safeFinalizeUsage(usageTracker) ?? result.usage

  // Re-check DB right before persisting so concurrent cancelRun is never overwritten or triggered after finish
  const latestDbRun = await fetchRunFinishSnapshot(runId)
  if (!latestDbRun) {
    return { ok: false, mode: 'autonomous', reason: 'deleted' }
  }
  const isCancelled = wasCancelled || signal.aborted || latestDbRun.status === 'cancelled'
  const effectiveFinalStatus = isCancelled ? 'cancelled' : finalStatus
  const effectiveTerminationReason = isCancelled ? 'cancelled' : result.reason
  const effectiveOverview =
    isCancelled && !wasCancelled
      ? buildFallbackRunOverview({
          ...overviewInput,
          finalStatus: 'cancelled',
          terminationReason: 'cancelled',
        })
      : overview
  const effectivePassRate = isCancelled && totalItems === 0 ? 0 : passRate

  const reportSummary = {
    mode: 'autonomous',
    ...(isCancelled ? { stoppedByUser: true } : {}),
    terminationReason: effectiveTerminationReason,
    ...(result.error ? { terminationDetail: result.error } : {}),
    totalItems,
    passedItems,
    failedItems,
    blockedItems,
    skippedItems,
    unresolved,
    totalSteps,
    passedSteps,
    internalSteps,
    findingsCount: findings.length,
    ...(videoUrl ? { videoUrl } : {}),
    overview: effectiveOverview,
    ...(result.siteInfo ? { siteInfo: result.siteInfo } : {}),
    ...(runUsage ? { usage: runUsage } : {}),
  }
  const createdReport = await prisma.report.upsert({
    where: { runId },
    update: { summary: reportSummary, passRate: effectivePassRate },
    create: {
      runId,
      summary: reportSummary,
      passRate: effectivePassRate,
      shareToken: crypto.randomBytes(16).toString('hex'),
    },
  })

  const { claimedFinish, runWithDetails: finishedRun } = await finalizeUnfinishedRunRecord({
    runId,
    taskId: run.taskId,
    taskStatus: effectiveFinalStatus === 'passed' ? 'completed' : 'failed',
    existingSnapshot: latestDbRun,
    runData: {
      status: effectiveFinalStatus,
      terminationReason: effectiveTerminationReason,
      budgetState: result.budget as any,
      testScope: result.scope as any,
      recordedSteps: result.recordedSteps as any,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    },
  })
  if (!finishedRun) {
    return { ok: false, mode: 'autonomous', reason: 'deleted' }
  }

  let persistedOverview = effectiveOverview
  let persistedReportSummary = reportSummary
  const racedCancelled = !claimedFinish && finishedRun.status === 'cancelled'
  if (racedCancelled && !isCancelled) {
    persistedOverview = buildFallbackRunOverview({
      ...overviewInput,
      finalStatus: 'cancelled',
      terminationReason: 'cancelled',
    })
    persistedReportSummary = {
      ...reportSummary,
      stoppedByUser: true,
      terminationReason: 'cancelled',
      overview: persistedOverview,
    }
    await prisma.report.update({
      where: { id: createdReport.id },
      data: {
        passRate: totalItems === 0 ? 0 : effectivePassRate,
        summary: persistedReportSummary,
      },
    })
  }

  const { issueDelta, findings: reconciledFindings } = await safeReconcileRunIssues(
    runId,
    finishedRun.findings
  )
  const finalReportSummary = issueDelta
    ? { ...persistedReportSummary, issueDelta }
    : persistedReportSummary

  emitRunEvent(
    runId,
    'run.finished',
    {
      ...finishedRun,
      findings: reconciledFindings,
      taskTitle: run.task.title,
      websiteName: run.task.website.name,
      environment: run.task.website.environment,
      passRate: isCancelled || racedCancelled ? (totalItems === 0 ? 0 : effectivePassRate) : passRate,
      overview: persistedOverview,
      ...(result.siteInfo ? { siteInfo: result.siteInfo } : {}),
      ...(runUsage ? { usage: runUsage } : {}),
      ...(issueDelta ? { issueDelta } : {}),
      report: { id: createdReport.id, summary: finalReportSummary },
      ...(videoUrl ? { videoUrl } : {}),
    },
    ownerUserId
  )

  return {
    ok: true,
    mode: 'autonomous',
    reason: isCancelled || racedCancelled ? 'cancelled' : result.reason,
  }
}

export async function buildWebsiteExecutionContext(
  website: { id: string; baseUrl: string; loginUrl?: string | null; isInternal?: boolean | null },
  roleId?: string | null,
  options: { skipSavedSession?: boolean; skipPreloadedLoginSecrets?: boolean } = {}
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
  if (!options.skipPreloadedLoginSecrets && creds.length > 0) {
    let hasUserKey = false
    for (const c of creds) {
      const u = decryptSecret(c.usernameEncrypted)
      const p = decryptSecret(c.passwordEncrypted)
      const name = c.role?.name || 'user'
      const slug = secretKey(name)
      if (slug === 'reg' || name.toLowerCase() === 'reg') continue
      if (name === 'user' || slug === 'user') hasUserKey = true
      vault.set(`${name}.username`, u)
      vault.set(`${name}.password`, p)
      vault.set(`${slug}.username`, u)
      vault.set(`${slug}.password`, p)
    }
    const primaryUsername = decryptSecret(creds[0].usernameEncrypted)
    const primaryPassword = decryptSecret(creds[0].passwordEncrypted)
    if (!hasUserKey) {
      vault.set('user.username', primaryUsername)
      vault.set('user.password', primaryPassword)
    }
    vault.set('login.username', primaryUsername)
    vault.set('login.password', primaryPassword)
  }

  const availableCredentials: SavedCredentialOption[] = allCreds.map((c) => ({
    id: c.id,
    roleName: c.role?.name || 'User',
    username: decryptSecret(c.usernameEncrypted),
  }))

  const loginPath = new URL(website.loginUrl || '/', baseParsed).pathname.replace(/\/{2,}/g, '/')
  const runRoleSlug = secretKey(taskRole?.name || creds[0]?.role?.name || 'user')
  const primaryCredId =
    (roleId ? creds.find((c) => c.roleId === roleId) || creds[0] : creds[0])?.id
  const savedStorageState =
    !options.skipSavedSession && !options.skipPreloadedLoginSecrets && creds.length > 0
      ? (primaryCredId ? loadSavedSession(website.id, primaryCredId) : undefined) ||
      loadSavedSession(website.id, runRoleSlug)
      : undefined
  const primaryCred =
    !options.skipPreloadedLoginSecrets && roleId && creds[0]
      ? {
        loginUrl: website.loginUrl || '/',
        username: decryptSecret(creds[0].usernameEncrypted),
        password: decryptSecret(creds[0].passwordEncrypted),
      }
      : undefined

  const policy: Policy = {
    baseUrl: website.baseUrl,
    allowedHosts: buildAllowedHosts(baseParsed.host),
    readOnly: false,
    allowedMutations: [{ method: 'POST', path: loginPath }],
  }

  return { policy, vault, savedStorageState, primaryCred, primaryCredId, runRoleSlug, availableCredentials }
}

async function upsertWebsiteCredential(
  websiteId: string,
  input: { roleName: string; username: string; password: string }
): Promise<SavedCredentialOption> {
  const normalizedRoleName = ((input.roleName || 'User').trim() || 'User').slice(0, 100)
  const username = input.username.trim()

  let config =
    (await prisma.websiteConfig.findFirst({
      where: { websiteId, isCurrent: true },
      include: { roles: true },
    })) ||
    (await prisma.websiteConfig.findFirst({
      where: { websiteId },
      orderBy: { version: 'desc' },
      include: { roles: true },
    }))

  if (!config) {
    const website = await prisma.website.findUnique({
      where: { id: websiteId },
      select: { createdById: true },
    })
    if (!website) {
      throw new Error(`Website ${websiteId} not found`)
    }
    config = await prisma.websiteConfig.create({
      data: {
        websiteId,
        version: 1,
        isCurrent: true,
        authFlow: {},
        createdById: website.createdById,
      },
      include: { roles: true },
    })
  }

  const allWebsiteRoles = await prisma.websiteRole.findMany({
    where: { config: { websiteId } },
  })
  let role =
    config.roles.find((r) => r.name.toLowerCase() === normalizedRoleName.toLowerCase()) ||
    allWebsiteRoles.find((r) => r.name.toLowerCase() === normalizedRoleName.toLowerCase())

  if (!role) {
    role = await prisma.websiteRole.create({
      data: {
        configId: config.id,
        name: normalizedRoleName,
        landingPath: '/',
        allowedModules: [],
      },
    })
  }

  const existingCreds = await prisma.credential.findMany({
    where: { websiteId },
    include: { role: true },
  })

  const sameUserRow = existingCreds.find((c) => {
    try {
      return decryptSecret(c.usernameEncrypted).trim().toLowerCase() === username.toLowerCase()
    } catch {
      return false
    }
  })

  const passwordEncrypted = encryptSecret(input.password)

  if (sameUserRow) {
    const targetRoleOccupiedByOther = existingCreds.some(
      (c) => c.id !== sameUserRow.id && c.roleId === role!.id
    )
    const nextRoleId = targetRoleOccupiedByOther ? sameUserRow.roleId : role.id
    const updated = await prisma.credential.update({
      where: { id: sameUserRow.id },
      data: {
        passwordEncrypted,
        roleId: nextRoleId,
      },
      include: { role: true },
    })
    return {
      id: updated.id,
      roleName: updated.role?.name || normalizedRoleName,
      username,
    }
  }

  let targetRole = role
  const roleTaken = existingCreds.some((c) => c.roleId === targetRole.id)
  if (roleTaken) {
    const suffix = username.split('@')[0].replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24) || 'account'
    const existingNames = new Set(allWebsiteRoles.map((r) => r.name.toLowerCase()))
    let candidateName = `${normalizedRoleName} (${suffix})`.slice(0, 100)
    let n = 2
    while (existingNames.has(candidateName.toLowerCase())) {
      candidateName = `${normalizedRoleName} (${suffix} ${n++})`.slice(0, 100)
    }
    targetRole = await prisma.websiteRole.create({
      data: {
        configId: config.id,
        name: candidateName,
        landingPath: '/',
        allowedModules: [],
      },
    })
  }

  const created = await prisma.credential.create({
    data: {
      websiteId,
      roleId: targetRole.id,
      usernameEncrypted: encryptSecret(username),
      passwordEncrypted,
    },
    include: { role: true },
  })

  return {
    id: created.id,
    roleName: created.role?.name || normalizedRoleName,
    username,
  }
}

async function processExecuteRun({ data, signal }: { jobId: string; data: RunJobData; signal: AbortSignal }) {
  const { runId } = data
  const run = await prisma.run.findUnique({
    where: { id: runId },
    include: { task: { include: { website: true } } },
  })
  if (!run) throw new Error('Run not found')

  if (signal.aborted) {
    await prisma.run.updateMany({
      where: { id: runId, finishedAt: null },
      data: { status: 'cancelled', terminationReason: 'cancelled', finishedAt: new Date() },
    })
    return { cancelled: true }
  }
  if (run.mode !== 'autonomous') {
    await prisma.run.updateMany({
      where: { id: runId, finishedAt: null },
      data: { status: 'error', terminationReason: 'unsupported_mode', finishedAt: new Date() },
    })
    throw new Error('Only autonomous runs are supported')
  }

  const startedAt = new Date()
  const ownerUserId: string | undefined = run.triggeredById || undefined
  registerRunOwner(runId, ownerUserId)
  const startedClaim = await prisma.run.updateMany({
    where: { id: runId, finishedAt: null },
    data: { status: 'running', executor: 'playwright', startedAt },
  })
  if (startedClaim.count === 0) {
    return { cancelled: true }
  }
  emitRunEvent(runId, 'run.started', { runId }, ownerUserId)

  let activeVault: SecretVault | undefined
  // Track all Gemini tokens spent across this run (including failed runs that crash mid-flight)
  const usageTracker = createUsageTracker()
  try {
    const authGoal = isAuthTaskGoal(run.task.title, run.goal || run.task.prompt)
    const regGoal = isRegistrationTaskGoal(run.task.title, run.goal || run.task.prompt)
    const {
      policy,
      vault,
      savedStorageState,
      primaryCred,
      primaryCredId,
      runRoleSlug,
      availableCredentials,
    } = await buildWebsiteExecutionContext(run.task.website, run.task.roleId, {
      skipSavedSession: authGoal || regGoal,
      skipPreloadedLoginSecrets: regGoal,
    })
    activeVault = vault

    return await executeAutonomousRun({
      run,
      startedAt,
      signal,
      policy,
      vault,
      savedStorageState,
      primaryCred: !(authGoal || regGoal) ? primaryCred : undefined,
      primaryCredId: !(authGoal || regGoal) ? primaryCredId : undefined,
      runRoleSlug,
      availableCredentials,
      usageTracker,
    })
  } catch (err: any) {
    const existing = await fetchRunFinishSnapshot(runId).catch(() => null)
    if (signal.aborted || existing?.status === 'cancelled') {
      if (existing && !existing.finishedAt) {
        await prisma.run
          .updateMany({
            where: { id: runId, finishedAt: null },
            data: { status: 'cancelled', terminationReason: 'cancelled', finishedAt: new Date() },
          })
          .catch(() => { })
      }
      return { cancelled: true }
    }
    const finishedAt = new Date()
    const rawErrMsg = publicErrorMessage(err)
    const errMsg = activeVault ? activeVault.scrub(rawErrMsg) : rawErrMsg
    const isZodLikeErr =
      err?.name === 'ZodError' ||
      Array.isArray(err?.issues) ||
      String(err?.message || '').trim().startsWith('[')
    const rawExtraMsg =
      !isZodLikeErr && err?.message && err.message !== rawErrMsg ? String(err.message).slice(0, 300) : ''
    const cleanExtraMsg = rawExtraMsg ? (activeVault ? activeVault.scrub(rawExtraMsg) : rawExtraMsg) : ''
    await prisma.runFinding.create({
      data: {
        runId,
        category: 'console_network',
        severity: 'critical',
        title: 'Autonomous Run Error',
        detail: `${errMsg}${cleanExtraMsg ? ` (${cleanExtraMsg})` : ''}`,
      },
    }).catch(() => { })
    const [stepLogs, findings] = await Promise.all([
      prisma.stepLog.findMany({ where: { runId }, orderBy: { startedAt: 'asc' } }),
      prisma.runFinding.findMany({ where: { runId }, orderBy: { createdAt: 'asc' } }),
    ])
    const autonomousErrStepLogs = stepLogs.filter((step: any) =>
      Boolean(step.requestSummary && (step.requestSummary as any).autonomousStepId)
    )
    const errOverviewSteps = autonomousErrStepLogs.length > 0 ? autonomousErrStepLogs : stepLogs
    const errTargetIssueCheck = await resolveTargetIssueCheck({
      sourceIssueId: run.task.sourceIssueId,
      findings,
      stepLogs,
      fallbackPath: (run.testScope as any)?.startPath || '/',
    })
    const overviewInput = {
      goal: run.goal || run.task.prompt || run.task.title,
      websiteName: run.task.website.name,
      startUrl: (run.testScope as any)?.startPath,
      finalStatus: 'error',
      terminationReason: String(err?.code || 'fatal_error').slice(0, 60),
      terminationDetail: errMsg,
      scope: run.testScope as any,
      steps: errOverviewSteps.map((step: any) => ({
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
        ...(typeof step.responseSummary?.capturedFeedback === 'string' &&
          step.responseSummary.capturedFeedback.trim()
          ? { capturedFeedback: step.responseSummary.capturedFeedback.trim() }
          : {}),
        errorMessage: step.errorMessage,
      })),
      findings: mapFindingsForSummary(findings),
      ...(errTargetIssueCheck ? { targetIssueCheck: errTargetIssueCheck } : {}),
    }
    const overview = buildFallbackRunOverview(overviewInput)
    // Persist any tokens already spent before the run errored out
    const errorUsage = safeFinalizeUsage(usageTracker)
    const latestDbRun = await fetchRunFinishSnapshot(runId)
    if (!latestDbRun) {
      return { cancelled: true }
    }
    const wasCancelled = signal.aborted || latestDbRun.status === 'cancelled'
    const effectiveTerminationReason = wasCancelled
      ? 'cancelled'
      : String(err?.code || 'fatal_error').slice(0, 60)
    const effectiveOverview = wasCancelled
      ? buildFallbackRunOverview({
          ...overviewInput,
          finalStatus: 'cancelled',
          terminationReason: 'cancelled',
          terminationDetail: undefined,
        })
      : overview
    const reportSummary = {
      mode: 'autonomous',
      ...(wasCancelled ? { stoppedByUser: true } : {}),
      terminationReason: effectiveTerminationReason,
      ...(wasCancelled ? {} : { terminationDetail: errMsg }),
      totalSteps: stepLogs.length,
      findingsCount: findings.length,
      overview: effectiveOverview,
      ...(errorUsage ? { usage: errorUsage } : {}),
    }
    const report = await prisma.report.upsert({
      where: { runId },
      update: { summary: reportSummary, ...(wasCancelled ? { passRate: 0 } : {}) },
      create: {
        runId,
        summary: reportSummary,
        passRate: 0,
      },
    })
    const { claimedFinish, runWithDetails: erroredRun } = await finalizeUnfinishedRunRecord({
      runId,
      taskId: run.taskId,
      taskStatus: 'failed',
      existingSnapshot: latestDbRun,
      runData: {
        status: wasCancelled ? 'cancelled' : 'error',
        terminationReason: effectiveTerminationReason,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      },
    })
    if (!erroredRun || wasCancelled || (!claimedFinish && erroredRun.status === 'cancelled')) {
      if (erroredRun?.status === 'cancelled' && !wasCancelled) {
        const cancelledSummary = {
          ...reportSummary,
          stoppedByUser: true,
          terminationReason: 'cancelled',
          overview: buildFallbackRunOverview({
            ...overviewInput,
            finalStatus: 'cancelled',
            terminationReason: 'cancelled',
            terminationDetail: undefined,
          }),
        }
        await prisma.report
          .update({
            where: { id: report.id },
            data: { passRate: 0, summary: cancelledSummary },
          })
          .catch(() => { })
      }
      return { cancelled: true }
    }
    const { issueDelta, findings: reconciledFindings } = await safeReconcileRunIssues(
      runId,
      erroredRun.findings
    )
    const finalReportSummary = issueDelta ? { ...reportSummary, issueDelta } : reportSummary
    emitRunEvent(
      runId,
      'run.finished',
      {
        ...erroredRun,
        findings: reconciledFindings,
        taskTitle: run.task.title,
        websiteName: run.task.website.name,
        environment: run.task.website.environment,
        overview: effectiveOverview,
        ...(errorUsage ? { usage: errorUsage } : {}),
        ...(issueDelta ? { issueDelta } : {}),
        report: { id: report.id, summary: finalReportSummary },
      },
      ownerUserId
    )
    throw err
  } finally {
    runPromptSubmissionCounts.delete(runId)
    resolvedPromptRequestIds.delete(runId)
  }
}

export async function recoverStaleWork() {
  try {
    const result = await prisma.run.updateMany({
      where: { status: { in: ['queued', 'running'] }, finishedAt: null },
      data: { status: 'error', finishedAt: new Date() },
    })
    if (result.count > 0) {
      logger.warn({ staleRuns: result.count }, 'Recovered stale runs after restart')
    }
  } catch (err) {
    logger.error({ err }, 'Failed to recover stale jobs')
  }
}

export const runQueue = createInProcessQueue<RunJobData>('run', processExecuteRun, {
  concurrency: Number(process.env.RUN_QUEUE_CONCURRENCY) || 2,
})

export function markRunCancelled(runId: string) {
  runQueue.cancel(`run-${runId}`)
}

const pendingApprovals = new Map<
  string,
  { runId: string; prompt: ApprovalPrompt; resolve: (approved: boolean) => void }
>()

export function getPendingApprovalPrompt(runId: string): ApprovalPrompt | null {
  const now = Date.now()
  for (const entry of pendingApprovals.values()) {
    const remainingMs = new Date(entry.prompt.expiresAt).getTime() - now
    if (entry.runId === runId && remainingMs > 0) {
      return { ...entry.prompt, ttlMs: remainingMs }
    }
  }
  return null
}

export function resolveRunApproval(runId: string, approvalId: string, approved: boolean): boolean {
  const entry = pendingApprovals.get(approvalId)
  if (!entry || entry.runId !== runId) return false
  pendingApprovals.delete(approvalId)
  entry.resolve(approved)
  return true
}

const MAX_PROMPT_SUBMISSIONS_PER_RUN = 5
export type PromptResolveResult = 'ok' | 'rate_limited' | 'ignored'

const runPromptSubmissionCounts = new Map<string, number>()
const resolvedPromptRequestIds = new Map<string, Set<string>>()

function isRequestResolved(runId: string, requestId: string): boolean {
  return resolvedPromptRequestIds.get(runId)?.has(requestId) ?? false
}

function markRequestResolved(runId: string, requestId: string) {
  let set = resolvedPromptRequestIds.get(runId)
  if (!set) {
    set = new Set<string>()
    resolvedPromptRequestIds.set(runId, set)
  }
  set.add(requestId)
}

const pendingCredentialRequests = new Map<
  string,
  { runId: string; prompt: CredentialPrompt; resolve: (res: CredentialResponse | null) => void }
>()

export function getPendingCredentialPrompt(runId: string): CredentialPrompt | null {
  const now = Date.now()
  for (const entry of pendingCredentialRequests.values()) {
    const remainingMs = new Date(entry.prompt.expiresAt).getTime() - now
    if (entry.runId === runId && remainingMs > 0) {
      return { ...entry.prompt, ttlMs: remainingMs }
    }
  }
  return null
}

export function resolveRunCredentialRequest(
  runId: string,
  requestId: string,
  response: CredentialResponse
): PromptResolveResult {
  if (isRequestResolved(runId, requestId)) return 'ignored'
  const entry = pendingCredentialRequests.get(requestId)
  if (!entry || entry.runId !== runId) return 'ignored'
  if (new Date(entry.prompt.expiresAt).getTime() <= Date.now()) {
    pendingCredentialRequests.delete(requestId)
    markRequestResolved(runId, requestId)
    entry.resolve(null)
    return 'ignored'
  }
  const used = runPromptSubmissionCounts.get(runId) ?? 0
  if (used >= MAX_PROMPT_SUBMISSIONS_PER_RUN) {
    return 'rate_limited'
  }
  runPromptSubmissionCounts.set(runId, used + 1)
  markRequestResolved(runId, requestId)
  pendingCredentialRequests.delete(requestId)
  entry.resolve(response)
  return 'ok'
}

const pendingOtpRequests = new Map<
  string,
  { runId: string; prompt: OtpPrompt; resolve: (res: OtpResponse | null) => void }
>()

export function getPendingOtpPrompt(runId: string): OtpPrompt | null {
  const now = Date.now()
  for (const entry of pendingOtpRequests.values()) {
    const remainingMs = new Date(entry.prompt.expiresAt).getTime() - now
    if (entry.runId === runId && remainingMs > 0) {
      return { ...entry.prompt, ttlMs: remainingMs }
    }
  }
  return null
}

export function resolveRunOtpRequest(
  runId: string,
  requestId: string,
  response: OtpResponse
): PromptResolveResult {
  if (isRequestResolved(runId, requestId)) return 'ignored'
  const entry = pendingOtpRequests.get(requestId)
  if (!entry || entry.runId !== runId) return 'ignored'
  if (new Date(entry.prompt.expiresAt).getTime() <= Date.now()) {
    pendingOtpRequests.delete(requestId)
    markRequestResolved(runId, requestId)
    entry.resolve(null)
    return 'ignored'
  }
  const used = runPromptSubmissionCounts.get(runId) ?? 0
  if (used >= MAX_PROMPT_SUBMISSIONS_PER_RUN) {
    return 'rate_limited'
  }
  runPromptSubmissionCounts.set(runId, used + 1)
  markRequestResolved(runId, requestId)
  pendingOtpRequests.delete(requestId)
  entry.resolve(response)
  return 'ok'
}
