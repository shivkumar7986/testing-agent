// Reconciles completed run findings against tracked website issues and detects fixed items.
// Main entry point: reconcileRunIssues(runId).
import { prisma, type Prisma } from '@testing-agent/db'
import {
  computeIssueFingerprint,
  isTrackableSeverity,
  normalizeIssuePath,
  type FindingLifecycleTag,
  type FixedIssueSnapshot,
  type IssueDeltaSummary,
} from '@testing-agent/shared'

// --- Types & Constants ---

export interface RunReconcileContext {
  id: string
  websiteId: string
  taskId: string
  runNumber: number
  mode?: string | null
  status: string
  stepsUsed: number
  startPath: string | null
  terminationReason: string | null
  terminationDetail: string | null
  testScope?: unknown
  reportSummary?: Record<string, unknown> | null
}

interface StepUrlSource {
  stepId: string
  requestSummary: unknown
}

interface FindingRecord {
  id: string
  stepId: string | null
  category: string
  severity: string
  title: string
  detail: string
  evidence: string | null
}

interface DeduplicatedFindingGroup {
  fingerprint: string
  category: string
  severity: string
  title: string
  detail: string
  normalizedPath: string
  findingIds: string[]
}

const SEVERITY_RANK: Record<string, number> = {
  critical: 3,
  major: 2,
  minor: 1,
  info: 0,
}

const AUTH_ABORT_RE =
  /\b(auth_lost|provider_auth|auth(?:entication)?[\s_-]+(?:failed|error|lost|required|blocked|aborted)|login[\s_-]+(?:failed|error|blocked|required|aborted)|sign[\s_-]*in[\s_-]+(?:failed|error|blocked|aborted)|unauthori[sz]ed|invalid[\s_-]+credentials|session[\s_-]+expired)\b/i

// Anti-bot/CAPTCHA challenge aborts prevent proving absent prior issues were actually fixed
const CHALLENGE_ABORT_RE =
  /\b(blocked_by_challenge|(?:blocked|stopped)\s+by\s+(?:recaptcha|hcaptcha|turnstile|cloudflare|bot[\s_-]?challenge|captcha))\b/i

// Incomplete checklist statuses mean planned steps/views on the route were never fully exercised
const INCOMPLETE_CHECKLIST_STATUSES = new Set(['blocked', 'in_progress', 'pending'])

// Abnormal run failures (timeout, runtime crash, server outage) prevent proving absent issues are fixed
const OUTAGE_OR_ABORT_RE =
  /\b(blocked_by_site_error|server\s+(?:error|outage)|service\s+unavailable|bad\s+gateway|gateway\s+time-?out|insufficient\s+storage|http(?:\/\d(?:\.\d)?)?\s*5\d{2}|timed?\s*out|timeout|aborted|cancelled|canceled|fatal_error|llm_failure|budget_(?:time|steps|tokens)|policy_halt|runtime\s+error|outage|autonomous\s+run\s+error)\b/i

// Matches HTTP 5xx status codes and server-error phrases without false-matching pixel/count numbers
const HTTP_5XX_RE =
  /\b(?:http(?:\/\d(?:\.\d)?)?(?:\s+error)?|status(?:\s+of|\s+code)?|returned(?:\s+status)?|responded\s+with(?:\s+a)?\s+status(?:\s+of)?|server\s+error)\s*[:=]?\s*5\d{2}\b|\b50[023478]\s+(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time-?out|insufficient\s+storage|loop\s+detected)\b/i

const SERVER_ERROR_PHRASE_RE =
  /\b(internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time-?out|insufficient\s+storage|origin\s+is\s+unreachable)\b/i

const TRANSACTION_TIMEOUT_MS = 15_000

// --- Helpers ---

// Safely narrows an unknown Prisma JSON value to a plain key-value record.
function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

// Returns the first non-empty trimmed string from a list of candidate values.
function firstNonEmptyString(...values: unknown[]): string | null {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return null
}

// Adds a normalized route path to the visited set only when the raw URL/path is non-empty.
function addVisitedPath(visitedPaths: Set<string>, rawUrlOrPath: unknown): void {
  if (typeof rawUrlOrPath !== 'string') return
  const trimmed = rawUrlOrPath.trim()
  if (!trimmed) return
  visitedPaths.add(normalizeIssuePath(trimmed))
}

// Collects all normalized paths reached during the run from startPath, siteInfoUrl, and step URLs.
export function extractVisitedPaths(
  run: { startPath?: string | null },
  stepLogs: StepUrlSource[],
  siteInfoUrl?: string | null
): Set<string> {
  const visitedPaths = new Set<string>()
  addVisitedPath(visitedPaths, run.startPath)
  addVisitedPath(visitedPaths, siteInfoUrl)

  for (const step of stepLogs) {
    const req = asRecord(step.requestSummary)
    if (!req) continue
    addVisitedPath(visitedPaths, req.preUrl)
    addVisitedPath(visitedPaths, req.postUrl)
  }

  return visitedPaths
}

// Verifies that an autonomous run's checklist items all finished without blocked/open items or zero coverage.
function hasCompletedAutonomousChecklist(
  mode: string | null | undefined,
  testScope: unknown,
  reportSummary: Record<string, unknown> | null | undefined
): boolean {
  if (typeof mode === 'string' && mode.trim().toLowerCase() === 'planned') return true

  // Guard against summary-reported blocked or unresolved items even if testScope is missing or stale
  if (reportSummary) {
    if (typeof reportSummary.blockedItems === 'number' && reportSummary.blockedItems > 0) {
      return false
    }
    if (typeof reportSummary.unresolved === 'number' && reportSummary.unresolved > 0) {
      return false
    }
  }

  const scope = asRecord(testScope)
  const rawItems = Array.isArray(scope?.items) ? scope.items : null
  if (rawItems !== null) {
    if (rawItems.length === 0) return false

    let passedCount = 0
    let failedCount = 0
    for (const entry of rawItems) {
      const item = asRecord(entry)
      const status = typeof item?.status === 'string' ? item.status.trim().toLowerCase() : 'pending'
      if (INCOMPLETE_CHECKLIST_STATUSES.has(status)) return false
      if (status === 'passed') {
        passedCount += 1
      } else if (status === 'failed') {
        const note = typeof item?.note === 'string' ? item.note.trim() : ''
        // A checklist failure caused by server outage, timeout, or auth/challenge abort means the run was unhealthy
        if (note && (OUTAGE_OR_ABORT_RE.test(note) || AUTH_ABORT_RE.test(note) || CHALLENGE_ABORT_RE.test(note))) {
          return false
        }
        failedCount += 1
      }
    }

    return passedCount > 0 || failedCount > 0
  }

  if (reportSummary && typeof reportSummary.totalItems === 'number' && reportSummary.totalItems > 0) {
    const passed = typeof reportSummary.passedItems === 'number' ? reportSummary.passedItems : 0
    const failed = typeof reportSummary.failedItems === 'number' ? reportSummary.failedItems : 0
    if (passed === 0 && failed === 0) return false
  }

  return true
}

// Returns true only when the run completed verification cleanly without aborts, outages, or incomplete items.
export function isRunHealthyForFixedCheck(run: {
  mode?: string | null
  status: string
  stepsUsed: number
  terminationReason?: string | null
  terminationDetail?: string | null
  testScope?: unknown
  reportSummary?: Record<string, unknown> | null
}): boolean {
  const normalizedStatus = (run.status || '').trim().toLowerCase()
  if (normalizedStatus !== 'passed' && normalizedStatus !== 'failed') return false
  if (run.stepsUsed <= 0) return false
  if (run.reportSummary?.stoppedByUser === true) return false

  const isPlannedMode = typeof run.mode === 'string' && run.mode.trim().toLowerCase() === 'planned'
  const reason = (run.terminationReason || '').trim().toLowerCase()
  // Autonomous runs must finish with goal_complete; missing or abnormal reasons disqualify auto-fix
  if (isPlannedMode) {
    if (reason && reason !== 'goal_complete') return false
  } else if (reason !== 'goal_complete') {
    return false
  }

  const detail = (run.terminationDetail || '').trim()
  if (
    detail &&
    (AUTH_ABORT_RE.test(detail) || CHALLENGE_ABORT_RE.test(detail) || OUTAGE_OR_ABORT_RE.test(detail))
  ) {
    return false
  }

  return hasCompletedAutonomousChecklist(run.mode, run.testScope, run.reportSummary)
}

// Only mark an absent issue fixed when the re-run stayed healthy, visited its path, and hit no 5xx there.
export function canMarkIssueFixed(
  issuePath: string,
  runHealthy: boolean,
  visitedPaths: Set<string>,
  serverErrorPaths?: Set<string>
): boolean {
  if (!runHealthy) return false
  const normalized = normalizeIssuePath(issuePath)
  if (serverErrorPaths?.has(normalized)) return false
  if (normalized === '/') return visitedPaths.size > 0
  return visitedPaths.has(normalized)
}

// Returns the higher-severity label when a recurring or duplicate finding escalates.
function pickHigherSeverity(current: string, incoming: string): string {
  const currentNorm = current.trim().toLowerCase()
  const incomingNorm = incoming.trim().toLowerCase()
  const currentRank = SEVERITY_RANK[currentNorm] ?? 0
  const incomingRank = SEVERITY_RANK[incomingNorm] ?? 0
  return incomingRank > currentRank ? incomingNorm : currentNorm
}

// Extracts the run's configured start path from scope, budget overrides, or task config.
function resolveRunStartPath(run: {
  testScope: unknown
  budgetState: unknown
  task: { autonomousConfig: unknown }
}): string | null {
  const scope = asRecord(run.testScope)
  const budget = asRecord(run.budgetState)
  const taskCfg = asRecord(run.task.autonomousConfig)
  return firstNonEmptyString(
    scope?.startPath,
    budget?.startPath,
    budget?.startUrl,
    taskCfg?.startPath,
    taskCfg?.startUrl
  )
}

// Extracts step execution count from budget state, report summary, or persisted step logs.
function resolveStepsUsed(
  budgetState: unknown,
  reportSummary: Record<string, unknown> | null,
  stepLogsCount: number
): number {
  const budgetSteps = asRecord(budgetState)?.stepsUsed
  if (typeof budgetSteps === 'number' && Number.isFinite(budgetSteps)) {
    return Math.max(0, Math.floor(budgetSteps))
  }
  const summarySteps = reportSummary?.totalSteps
  if (typeof summarySteps === 'number' && Number.isFinite(summarySteps)) {
    return Math.max(0, Math.floor(summarySteps))
  }
  return stepLogsCount
}

// Builds a lookup from autonomous step ID (and stepLog UUID) to the step's page URL.
function buildStepUrlLookup(stepLogs: StepUrlSource[]): Map<string, string> {
  const stepUrlByStepId = new Map<string, string>()

  for (const step of stepLogs) {
    const req = asRecord(step.requestSummary)
    const stepUrl = firstNonEmptyString(req?.postUrl, req?.preUrl)
    if (!stepUrl) continue

    const autoStepId = firstNonEmptyString(req?.autonomousStepId)
    if (autoStepId) {
      stepUrlByStepId.set(autoStepId, stepUrl)
    }
    stepUrlByStepId.set(step.stepId, stepUrl)
  }

  return stepUrlByStepId
}

// Reads an optional page URL from serialized finding evidence JSON without using API request URLs.
function extractEvidencePageUrl(rawEvidence: string | null): string | null {
  if (!rawEvidence) return null
  try {
    const parsed = asRecord(JSON.parse(rawEvidence))
    if (!parsed) return null
    return firstNonEmptyString(parsed.pageUrl, parsed.url)
  } catch {
    return null
  }
}

// Resolves the normalized page path where a finding occurred using step URL, evidence, or fallback path.
function resolveFindingNormalizedPath(
  finding: FindingRecord,
  stepUrlByStepId: Map<string, string>,
  fallbackPath: string
): string {
  const stepKey = (finding.stepId || '').trim()
  const rawPath =
    (stepKey ? stepUrlByStepId.get(stepKey) : undefined) ||
    extractEvidencePageUrl(finding.evidence) ||
    fallbackPath
  return normalizeIssuePath(rawPath)
}

// Inspects serialized finding evidence JSON for HTTP 5xx responses or server-error console logs.
function inspectServerErrorEvidence(rawEvidence: string | null): {
  isServerError: boolean
  failedDocumentPath?: string
} {
  if (!rawEvidence) return { isServerError: false }
  try {
    const parsed = asRecord(JSON.parse(rawEvidence))
    if (!parsed) return { isServerError: false }

    const req = asRecord(parsed.request)
    if (req && typeof req.status === 'number' && req.status >= 500 && req.status <= 599) {
      const docUrl =
        req.resourceType === 'document' && typeof req.url === 'string' && req.url.trim()
          ? normalizeIssuePath(req.url.trim())
          : undefined
      return { isServerError: true, failedDocumentPath: docUrl }
    }

    if (typeof parsed.status === 'number' && parsed.status >= 500 && parsed.status <= 599) {
      return { isServerError: true }
    }

    const consoleText = typeof parsed.console === 'string' ? parsed.console : ''
    if (consoleText && (HTTP_5XX_RE.test(consoleText) || SERVER_ERROR_PHRASE_RE.test(consoleText))) {
      return { isServerError: true }
    }
    return { isServerError: false }
  } catch {
    return { isServerError: false }
  }
}

// Returns true when a finding indicates an HTTP 5xx response or server-error console/network failure.
function isServerErrorFinding(finding: FindingRecord): {
  matched: boolean
  failedDocumentPath?: string
} {
  const evCheck = inspectServerErrorEvidence(finding.evidence)
  if (evCheck.isServerError) {
    return { matched: true, failedDocumentPath: evCheck.failedDocumentPath }
  }

  const combined = `${finding.title || ''} ${finding.detail || ''}`
  if (HTTP_5XX_RE.test(combined) || SERVER_ERROR_PHRASE_RE.test(combined)) {
    return { matched: true }
  }

  const isNetworkCategory = (finding.category || '').trim().toLowerCase() === 'console_network'
  if (isNetworkCategory && /\bserver\s+error\b/i.test(combined)) {
    return { matched: true }
  }

  return { matched: false }
}

// Returns true when a finding records a fatal runtime crash or timeout rather than a normal page defect.
function isRuntimeAbortFinding(finding: FindingRecord): boolean {
  const title = (finding.title || '').trim()
  if (/^autonomous\s+run\s+error$/i.test(title)) return true
  return !finding.stepId && OUTAGE_OR_ABORT_RE.test(title)
}

// Collects every normalized path where the current run recorded any HTTP 5xx or server-error finding.
export function extractServerErrorPaths(
  findings: FindingRecord[],
  stepUrlByStepId: Map<string, string>,
  fallbackPath: string
): Set<string> {
  const serverErrorPaths = new Set<string>()

  for (const finding of findings) {
    const check = isServerErrorFinding(finding)
    if (!check.matched) continue
    serverErrorPaths.add(resolveFindingNormalizedPath(finding, stepUrlByStepId, fallbackPath))
    if (check.failedDocumentPath) {
      serverErrorPaths.add(check.failedDocumentPath)
    }
  }

  return serverErrorPaths
}

// Filters trackable findings and collapses duplicates within the same run by issue fingerprint.
function groupTrackableFindings(
  findings: FindingRecord[],
  stepUrlByStepId: Map<string, string>,
  fallbackPath: string
): DeduplicatedFindingGroup[] {
  const groups = new Map<string, DeduplicatedFindingGroup>()

  for (const finding of findings) {
    if (!isTrackableSeverity(finding.severity)) continue

    const normalizedPath = resolveFindingNormalizedPath(finding, stepUrlByStepId, fallbackPath)

    const fingerprint = computeIssueFingerprint({
      category: finding.category,
      normalizedPath,
      title: finding.title,
      detail: finding.detail,
    })

    const existingGroup = groups.get(fingerprint)
    if (!existingGroup) {
      groups.set(fingerprint, {
        fingerprint,
        category: finding.category.trim().slice(0, 40) || 'functional',
        severity: finding.severity.trim().toLowerCase().slice(0, 20),
        title: finding.title.trim().slice(0, 200),
        detail: finding.detail,
        normalizedPath: normalizedPath.slice(0, 255),
        findingIds: [finding.id],
      })
      continue
    }

    existingGroup.findingIds.push(finding.id)
    existingGroup.severity = pickHigherSeverity(existingGroup.severity, finding.severity)
    if (finding.detail.length > existingGroup.detail.length) {
      existingGroup.detail = finding.detail
    }
  }

  return Array.from(groups.values())
}

// --- Transaction Steps ---

// Upserts or transitions one deduplicated finding group and links all matching RunFinding rows.
async function reconcileFindingGroup(
  tx: Prisma.TransactionClient,
  ctx: RunReconcileContext,
  group: DeduplicatedFindingGroup,
  now: Date
): Promise<{ issueId: string; lifecycleTag: FindingLifecycleTag }> {
  const existing = await tx.trackedIssue.findUnique({
    where: {
      websiteId_fingerprint: {
        websiteId: ctx.websiteId,
        fingerprint: group.fingerprint,
      },
    },
  })

  if (!existing) {
    const created = await tx.trackedIssue.create({
      data: {
        websiteId: ctx.websiteId,
        originTaskId: ctx.taskId,
        lastTaskId: ctx.taskId,
        fingerprint: group.fingerprint,
        category: group.category,
        severity: group.severity,
        title: group.title,
        detail: group.detail,
        normalizedPath: group.normalizedPath,
        status: 'open',
        occurrenceCount: 1,
        reopenedCount: 0,
        firstSeenRunId: ctx.id,
        firstSeenRunNumber: ctx.runNumber,
        firstSeenAt: now,
        lastSeenRunId: ctx.id,
        lastSeenRunNumber: ctx.runNumber,
        lastSeenAt: now,
      },
    })
    await tx.runFinding.updateMany({
      where: { id: { in: group.findingIds } },
      data: { trackedIssueId: created.id, lifecycleTag: 'new' },
    })
    return { issueId: created.id, lifecycleTag: 'new' }
  }

  // Idempotency guard: if this run was already reconciled, link any unlinked rows without double-counting
  if (existing.lastSeenRunId === ctx.id) {
    const existingTag: FindingLifecycleTag =
      existing.firstSeenRunId === ctx.id
        ? 'new'
        : existing.status === 'regressed' && existing.reopenedCount > 0
          ? 'regressed'
          : 'recurring'
    await tx.runFinding.updateMany({
      where: { id: { in: group.findingIds }, trackedIssueId: null },
      data: { trackedIssueId: existing.id, lifecycleTag: existingTag },
    })
    return { issueId: existing.id, lifecycleTag: existingTag }
  }

  const nextSeverity = pickHigherSeverity(existing.severity, group.severity)
  const severityEscalated = nextSeverity !== existing.severity.trim().toLowerCase()

  if (existing.status === 'fixed') {
    await tx.trackedIssue.update({
      where: { id: existing.id },
      data: {
        status: 'regressed',
        reopenedCount: { increment: 1 },
        occurrenceCount: { increment: 1 },
        fixedInRunId: null,
        fixedInRunNumber: null,
        fixedAt: null,
        lastTaskId: ctx.taskId,
        lastSeenRunId: ctx.id,
        lastSeenRunNumber: ctx.runNumber,
        lastSeenAt: now,
        severity: nextSeverity,
        ...(severityEscalated || group.detail ? { detail: group.detail } : {}),
      },
    })
    await tx.runFinding.updateMany({
      where: { id: { in: group.findingIds } },
      data: { trackedIssueId: existing.id, lifecycleTag: 'regressed' },
    })
    return { issueId: existing.id, lifecycleTag: 'regressed' }
  }

  await tx.trackedIssue.update({
    where: { id: existing.id },
    data: {
      occurrenceCount: { increment: 1 },
      lastTaskId: ctx.taskId,
      lastSeenRunId: ctx.id,
      lastSeenRunNumber: ctx.runNumber,
      lastSeenAt: now,
      ...(severityEscalated ? { severity: nextSeverity, detail: group.detail } : {}),
    },
  })
  await tx.runFinding.updateMany({
    where: { id: { in: group.findingIds } },
    data: { trackedIssueId: existing.id, lifecycleTag: 'recurring' },
  })
  return { issueId: existing.id, lifecycleTag: 'recurring' }
}

// Marks previously open/regressed same-task issues as fixed when their path was cleanly re-verified.
async function detectFixedIssues(
  tx: Prisma.TransactionClient,
  ctx: RunReconcileContext,
  seenIssueIds: Set<string>,
  runHealthy: boolean,
  visitedPaths: Set<string>,
  serverErrorPaths: Set<string>,
  now: Date
): Promise<FixedIssueSnapshot[]> {
  // Never auto-close issues on a task's first run or when the run was unhealthy / visited no paths
  if (!runHealthy || ctx.runNumber <= 1 || visitedPaths.size === 0) return []

  // Only consider open/regressed issues previously seen in an earlier run of this same task
  const candidates = await tx.trackedIssue.findMany({
    where: {
      websiteId: ctx.websiteId,
      status: { in: ['open', 'regressed'] },
      ...(seenIssueIds.size > 0 ? { id: { notIn: Array.from(seenIssueIds) } } : {}),
      findings: {
        some: {
          run: {
            taskId: ctx.taskId,
            id: { not: ctx.id },
            runNumber: { lt: ctx.runNumber },
          },
        },
      },
    },
  })

  const fixedIssues: FixedIssueSnapshot[] = []

  for (const issue of candidates) {
    if (!canMarkIssueFixed(issue.normalizedPath, runHealthy, visitedPaths, serverErrorPaths)) continue

    await tx.trackedIssue.update({
      where: { id: issue.id },
      data: {
        status: 'fixed',
        fixedInRunId: ctx.id,
        fixedInRunNumber: ctx.runNumber,
        fixedAt: now,
      },
    })

    fixedIssues.push({
      issueId: issue.id,
      title: issue.title,
      category: issue.category,
      severity: issue.severity,
      normalizedPath: issue.normalizedPath,
      firstSeenRunNumber: issue.firstSeenRunNumber,
      occurrenceCount: issue.occurrenceCount,
    })
  }

  return fixedIssues
}

// --- Main Flow ---

// Reconciles a finished run's findings against TrackedIssue rows and persists issueDelta on Report.summary.
export async function reconcileRunIssues(runId: string): Promise<IssueDeltaSummary | null> {
  const run = await prisma.run.findUnique({
    where: { id: runId },
    include: {
      task: { select: { id: true, websiteId: true, autonomousConfig: true } },
      findings: { orderBy: { createdAt: 'asc' } },
      stepLogs: {
        orderBy: { startedAt: 'asc' },
        select: { stepId: true, requestSummary: true },
      },
      report: { select: { id: true, summary: true } },
    },
  })
  if (!run) return null

  const reportSummary = asRecord(run.report?.summary)
  const siteInfoUrl = firstNonEmptyString(asRecord(reportSummary?.siteInfo)?.url)
  const startPath = resolveRunStartPath(run)
  const stepsUsed = resolveStepsUsed(run.budgetState, reportSummary, run.stepLogs.length)

  const ctx: RunReconcileContext = {
    id: run.id,
    websiteId: run.task.websiteId,
    taskId: run.taskId,
    runNumber: run.runNumber,
    mode: run.mode,
    status: run.status,
    stepsUsed,
    startPath,
    terminationReason: firstNonEmptyString(run.terminationReason, reportSummary?.terminationReason),
    terminationDetail: firstNonEmptyString(reportSummary?.terminationDetail),
    testScope: run.testScope ?? reportSummary?.testScope ?? null,
    reportSummary,
  }

  const visitedPaths = extractVisitedPaths(ctx, run.stepLogs, siteInfoUrl)
  const hasRuntimeAbort = run.status === 'failed' && run.findings.some(isRuntimeAbortFinding)
  const runHealthy = !hasRuntimeAbort && isRunHealthyForFixedCheck(ctx)
  const stepUrlByStepId = buildStepUrlLookup(run.stepLogs)
  const firstStepPreUrl = firstNonEmptyString(asRecord(run.stepLogs[0]?.requestSummary)?.preUrl)
  const fallbackPath = normalizeIssuePath(ctx.startPath || firstStepPreUrl || siteInfoUrl || '/')
  const serverErrorPaths = extractServerErrorPaths(run.findings, stepUrlByStepId, fallbackPath)
  const dedupedGroups = groupTrackableFindings(run.findings, stepUrlByStepId, fallbackPath)
  const now = new Date()

  return prisma.$transaction(
    async (tx) => {
      const seenIssueIds = new Set<string>()
      let newCount = 0
      let recurringCount = 0
      let regressedCount = 0

      for (const group of dedupedGroups) {
        const { issueId, lifecycleTag } = await reconcileFindingGroup(tx, ctx, group, now)
        seenIssueIds.add(issueId)
        if (lifecycleTag === 'new') newCount += 1
        else if (lifecycleTag === 'regressed') regressedCount += 1
        else recurringCount += 1
      }

      const fixedIssues = await detectFixedIssues(
        tx,
        ctx,
        seenIssueIds,
        runHealthy,
        visitedPaths,
        serverErrorPaths,
        now
      )
      const openTotal = await tx.trackedIssue.count({
        where: {
          websiteId: ctx.websiteId,
          status: { in: ['open', 'regressed'] },
        },
      })

      const issueDelta: IssueDeltaSummary = {
        newCount,
        recurringCount,
        regressedCount,
        fixedCount: fixedIssues.length,
        openTotal,
        fixedIssues,
      }

      if (run.report) {
        const mergedSummary = {
          ...(reportSummary ?? {}),
          issueDelta,
        }
        await tx.report.update({
          where: { id: run.report.id },
          data: { summary: mergedSummary as unknown as Prisma.InputJsonValue },
        })
      }

      return issueDelta
    },
    { timeout: TRANSACTION_TIMEOUT_MS }
  )
}
