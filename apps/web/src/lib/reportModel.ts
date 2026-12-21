import type {
  FindingLifecycleTag,
  IssueDeltaSummary,
  RunOverviewSummary,
} from '@testing-agent/shared'
import type { FindingTrackedIssueMeta, Run, StepLog } from '@/mocks/data/runs.mock'
import { isValidationCheckLog, summarizeValidationCoverage } from '@/components/domain/ValidationCoverageCard'
import { getApiBaseUrl } from '@/lib/apiBase'

export type { FindingTrackedIssueMeta }

export type ReportVerdict =
  | 'passed'
  | 'passed_with_issues'
  | 'partial'
  | 'blocked'
  | 'failed'
  | 'stopped'
  | 'error'

export type FindingLike = {
  id: string
  stepId?: string | null
  category: string
  severity: string
  title: string
  detail: string
  evidence?: string | null
  trackedIssueId?: string | null
  lifecycleTag?: FindingLifecycleTag | null
  trackedIssue?: FindingTrackedIssueMeta | null
}

export interface HumanizedStep {
  logId: string
  autoStepId: string | null
  stepNumber: number | null
  summary: string
  status: string
  internal: boolean
  pagePath: string
  durationMs: number
  timestamp?: string
  screenshotUrl: string | null
  technical: {
    rawAction: string
    thought?: string
    actions: string[]
    expectText?: string | null
    resultDetail: string
    errorMessage?: string
    verdict?: string
    preUrl?: string
    postUrl?: string
    blockedReasons: string[]
    nonSensitiveValue?: string
  }
}

export interface TestedItemView {
  id: string
  code: string
  title: string
  area: string
  kind: string
  risk: string
  status: 'passed' | 'failed' | 'blocked' | 'skipped' | 'pending' | 'in_progress'
  plainResult: string
  note?: string
  durationMs: number
  steps: HumanizedStep[]
  visibleStepsCount: number
  internalStepsCount: number
  screenshots: Array<{
    logId: string
    stepNumber: number
    caption: string
    url: string
    shotUrl: string
  }>
  issueCount: number
  findings: FindingLike[]
}

export interface IssueView {
  key: string
  code: string
  severity: 'critical' | 'major' | 'minor' | 'info'
  category: string
  title: string
  whatHappened: string
  expected: string
  pagePath: string
  stepLabel: string
  suggestedFix: string
  screenshotUrl: string | null
  jumpLogId?: string
  occurrenceCount: number
  trackedIssueId?: string | null
  lifecycleTag?: FindingLifecycleTag | null
  trackedIssue?: FindingTrackedIssueMeta | null
  technical: {
    rawTitle: string
    rawDetail: string
    evidence?: string | null
    stepId?: string | null
  }
}

export interface NotTestedItemView {
  id: string
  code: string
  title: string
  status: 'blocked' | 'skipped' | 'pending'
  reason: string
}

export interface ReportStats {
  checksPassed: number
  checksTotal: number
  checksFailed: number
  checksBlocked: number
  checksSkipped: number
  issuesBySeverity: {
    critical: number
    major: number
    minor: number
    info: number
  }
  actionableIssueCount: number
  otherObservationCount: number
  pagesVisitedCount: number
  pagesVisited: string[]
  durationMs: number
  executedStepsCount: number
  internalStepsCount: number
}

export interface ReportModel {
  verdict: ReportVerdict
  verdictLabel: string
  verdictHeadline: string
  verdictSummary: string
  stats: ReportStats
  tested: TestedItemView[]
  topIssues: IssueView[]
  issues: IssueView[]
  otherObservations: IssueView[]
  infoFindings: FindingLike[]
  notTested: NotTestedItemView[]
  nextSteps: string[]
  timeline: HumanizedStep[]
  issueDelta?: IssueDeltaSummary
}

const SENSITIVE_LABEL_RE = /pass|pwd|otp|code|token|secret|cvv|card/i
const SENSITIVE_VALUE_PLACEHOLDER_RE = /^(\[secret\]|\[redacted\]|\[hidden\]|\*+|•+|secret:.*)$/i
const VALIDATION_ITEM_RE = /\bvalidat\w*/i
const SEV_RANK: Record<string, number> = { critical: 0, major: 1, minor: 2, info: 3 }

export function isSensitiveLabel(label?: string | null): boolean {
  if (!label) return false
  return SENSITIVE_LABEL_RE.test(label)
}

/**
 * Scrubs secret placeholders and typed credential/OTP/token values from any text
 * before it can ever be stored in view models or rendered in the DOM.
 */
export function redactSensitiveText(text?: string | null): string {
  if (!text) return ''
  let out = String(text)
  out = out.replace(/secret:[a-zA-Z0-9_.-]+/gi, '[hidden]')
  out = out.replace(
    /(Filled(?:\s+OTP)?\s+"([^"]+)")\s*(?:\([^)]*\)|=\s*"[^"]*"|=\s*'[^']*'|with\s+"[^"]*")/gi,
    (_m, prefix: string, label: string) =>
      isSensitiveLabel(label) ? `${prefix} ([hidden])` : _m
  )
  out = out.replace(
    /((?:password|passwd|pwd|otp|verification\s*code|passcode|token|secret|cvv|card\s*number)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    '$1[hidden]'
  )
  return out
}

export function extractAutoStepId(log: StepLog): string | null {
  const fromReq = (log as any)?.requestSummary?.autonomousStepId
  if (typeof fromReq === 'string' && fromReq) return fromReq
  const m = (log.action || '').match(/^(step_\d+):/i)
  return m ? m[1] : null
}

function stepNumberFromId(stepId?: string | null): number | null {
  if (!stepId) return null
  const m = stepId.match(/step_0*(\d+)/i)
  return m ? Number(m[1]) : null
}

// Cleans URL-encoded quote noise (e.g. "/%22imagess%22" -> "/imagess") for readable display text.
function sanitizeDisplayPath(rawPath: string): string {
  return rawPath
    .replace(/%22|%27/gi, '')
    .replace(/%20/gi, ' ')
    .replace(/\/{2,}/g, '/')
    .trim()
}

// Extracts a concise human action label when raw Playwright timeout/locator dumps leak into step titles.
function sanitizePlaywrightActionNoise(text: string): string {
  const withoutCallLog = text
    .replace(/\bCall log:[\s\S]*$/i, '')
    .replace(/={3,}\s*logs\s*={3,}[\s\S]*$/i, '')
    .trim()

  const actionCheckTimeout = withoutCallLog.match(
    /^Action\s+check\s+failed:\s*(?:locator|page)\.([a-zA-Z]+)\s*:\s*Timeout\b/i
  )
  if (actionCheckTimeout) {
    const verb = actionCheckTimeout[1].toLowerCase()
    return `Timed out waiting to ${verb} target element`
  }

  const directLocatorTimeout = withoutCallLog.match(
    /^(?:locator|page)\.([a-zA-Z]+)\s*:\s*Timeout\b/i
  )
  if (directLocatorTimeout) {
    const verb = directLocatorTimeout[1].toLowerCase()
    return `Timed out waiting to ${verb} target element`
  }

  // Strip trailing Playwright stack/timeout clauses while keeping any readable leading action phrase
  const stripped = withoutCallLog
    .replace(/^(?:Action\s+check\s+failed:\s*)/i, '')
    .replace(/\s*[:—-]\s*(?:locator|page)\.[a-zA-Z]+:[\s\S]*$/i, '')
    .replace(/\s*Timeout\s+\d+ms\s+exceeded[\s\S]*$/i, ' (timed out)')
    .trim()

  return stripped || 'Browser action failed'
}

function cleanStepTitle(raw?: string): string {
  return (raw || '')
    .replace(/^step_\d+:\s*/i, '')
    .replace(/\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i, '')
    .trim()
}

export function extractPathname(rawUrl?: string | null, fallback = '/'): string {
  const raw = (rawUrl || '').trim()
  if (!raw) return fallback
  try {
    const u = raw.startsWith('http://') || raw.startsWith('https://') ? new URL(raw) : new URL(raw, 'http://localhost')
    return u.pathname || fallback
  } catch {
    const idx = raw.indexOf('?')
    return (idx >= 0 ? raw.slice(0, idx) : raw) || fallback
  }
}

export function resolveStepScreenshotUrl(log: StepLog | null): string | null {
  if (!log) return null
  const rawShot = (log as any)?.responseSummary?.screenshot
  if (typeof rawShot !== 'string' || !rawShot) return null
  if (rawShot.startsWith('http://') || rawShot.startsWith('https://') || rawShot.startsWith('data:')) {
    return rawShot
  }
  const apiBase = getApiBaseUrl().replace(/\/+$/, '')
  if (rawShot.startsWith('/api/v1/screenshots/')) {
    return `${apiBase}${rawShot.replace(/^\/api\/v1/, '')}`
  }
  const parts = rawShot.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0) return null
  const shotRel = parts.length >= 2 ? parts.slice(-2).join('/') : parts[0]
  return `${apiBase}/screenshots/${shotRel.split('/').map(encodeURIComponent).join('/')}`
}

function truncateWords(text: string, max: number): string {
  const norm = text.replace(/\s+/g, ' ').trim()
  if (norm.length <= max) return norm
  const cut = norm.slice(0, Math.max(1, max - 3))
  const lastSpace = cut.lastIndexOf(' ')
  const cleanCut = lastSpace > max * 0.55 ? cut.slice(0, lastSpace) : cut
  return `${cleanCut.replace(/[,;:\-–—([{\s]+$/, '')}...`
}

function describeExpectation(expect?: { kind?: string; text?: string }): string | null {
  if (!expect?.kind) return null
  const labels: Record<string, string> = {
    url_changes: 'The page should navigate to a new view or URL.',
    dialog_opens: 'A dialog or modal should open.',
    dialog_closes: 'The dialog should close.',
    text_appears: expect.text ? `The text "${redactSensitiveText(expect.text)}" should appear.` : 'Expected confirmation text should appear.',
    text_disappears: expect.text ? `The text "${redactSensitiveText(expect.text)}" should disappear.` : 'The previous message should disappear.',
    rows_change: 'The visible list or table should update.',
    state_toggles: 'The control state should update.',
    validation_error: 'A validation message should appear.',
    no_change: 'The page should remain unchanged.',
  }
  return labels[expect.kind] || `Expected outcome: ${expect.kind.replaceAll('_', ' ')}.`
}

function humanizeSingleAction(rawAction: string): { summary: string; nonSensitiveValue?: string } {
  const action = cleanStepTitle(rawAction)
  if (!action) return { summary: 'Performed browser step' }

  // Filled OTP "Label" (...)
  const otpMatch = action.match(/^Filled\s+OTP\s+"([^"]+)"(?:\s*\(([^)]*)\))?/i)
  if (otpMatch) {
    return { summary: `Entered verification code in "${otpMatch[1]}"` }
  }

  // Filled "Label" ("val") or Filled "Label" = "val"
  const fillMatch = action.match(
    /^Filled\s+"([^"]+)"\s*(?:\(([^)]*)\)|=\s*"([^"]*)"|=\s*'([^']*)'|with\s+"([^"]*)")?/i
  )
  if (fillMatch) {
    const label = fillMatch[1]
    const rawVal = (fillMatch[2] ?? fillMatch[3] ?? fillMatch[4] ?? fillMatch[5] ?? '')
      .replace(/^"|"$/g, '')
      .trim()
    const nonSensitiveValue =
      rawVal &&
        !isSensitiveLabel(label) &&
        !SENSITIVE_VALUE_PLACEHOLDER_RE.test(rawVal)
        ? rawVal
        : undefined
    return {
      summary: `Entered a value in "${label}"`,
      nonSensitiveValue,
    }
  }

  // Selected "Opt" in "Label"
  const selMatch = action.match(/^Selected\s+"([^"]+)"\s+(?:in|on|for)\s+"([^"]+)"/i)
  if (selMatch) {
    const val = selMatch[1]
    const label = selMatch[2]
    if (isSensitiveLabel(label)) {
      return { summary: `Chose an option for "${label}"` }
    }
    return {
      summary: `Chose "${val}" for "${label}"`,
      nonSensitiveValue: val,
    }
  }

  // Could not select "Opt" in "Label"
  const selFail = action.match(/^(?:Could not select|Ambiguous option)\s+"([^"]+)"\s+in\s+"([^"]+)"/i)
  if (selFail) {
    return { summary: `Could not choose "${selFail[1]}" for "${selFail[2]}"` }
  }

  // Checked / Unchecked "Label"
  const chkMatch = action.match(/^(Checked|Unchecked)\s+"([^"]+)"/i)
  if (chkMatch) {
    const verb = chkMatch[1].toLowerCase() === 'checked' ? 'Checked' : 'Unchecked'
    return { summary: `${verb} "${chkMatch[2]}"` }
  }

  // Clicked / skipped / blocked "Label"
  const clickDisabled = action.match(/^Click\s+"([^"]+)"\s+skipped\s+\(disabled\)/i)
  if (clickDisabled) {
    return { summary: `Could not click "${clickDisabled[1]}" (button was disabled)` }
  }
  const clickBlocked = action.match(/^Click\s+"([^"]+)"\s+blocked/i)
  if (clickBlocked) {
    return { summary: `Skipped "${clickBlocked[1]}" (blocked by safety policy)` }
  }
  const clickMatch = action.match(/^Clicked\s+"([^"]+)"/i)
  if (clickMatch) {
    return { summary: `Clicked "${clickMatch[1]}"` }
  }

  // Opened / Navigated
  const openMatch = action.match(/^Opened(?:\s+upload dialog via)?\s+(.+)$/i)
  if (openMatch) {
    const target = openMatch[1].trim()
    if (/^upload dialog via/i.test(action)) {
      return { summary: `Opened upload dialog via ${sanitizeDisplayPath(target)}` }
    }
    const path = sanitizeDisplayPath(extractPathname(target, target))
    return { summary: `Opened the ${path || '/'} page` }
  }

  const backMatch = action.match(/^(?:Navigated back to|goBack)\s*(.*)$/i)
  if (backMatch) {
    if (/failed|unchanged/i.test(action)) return { summary: 'Tried going back to the previous page' }
    return { summary: 'Went back to the previous page' }
  }

  // Uploaded
  const uploadMatch = action.match(/^Uploaded\s+(.+?)\s+to\s+"([^"]+)"/i)
  if (uploadMatch) {
    return { summary: `Uploaded ${uploadMatch[1]} to "${uploadMatch[2]}"` }
  }

  // Standard checks
  const stdMatch = action.match(/Ran\s+(\d+)\s+form\s+standard\s+checks/i)
  if (stdMatch) {
    return { summary: `Checked form validation (${stdMatch[1]} rules)` }
  }
  if (/standard\s*checks/i.test(action)) {
    return { summary: 'Checked form validation' }
  }

  // Credentials / OTP requests
  const credReq = action.match(/^Requested\s+(login|registration)\s+credentials/i)
  if (credReq) {
    return {
      summary:
        credReq[1].toLowerCase() === 'registration'
          ? 'Requested registration credentials'
          : 'Requested login credentials',
    }
  }
  if (/^Requested\s+OTP/i.test(action)) {
    return { summary: 'Requested verification code (OTP)' }
  }

  // Pressed key
  const pressMatch = action.match(/^Pressed\s+(.+)$/i)
  if (pressMatch) {
    return { summary: `Pressed ${pressMatch[1]}` }
  }

  // Scrolled
  const scrollMatch = action.match(/^Scrolled\s+(up|down|left|right|to\s+.+)$/i)
  if (scrollMatch) {
    return { summary: `Scrolled ${scrollMatch[1].toLowerCase()}` }
  }

  // Hovered
  const hoverMatch = action.match(/^Hovered\s+"([^"]+)"/i)
  if (hoverMatch) {
    return { summary: `Hovered over "${hoverMatch[1]}"` }
  }

  // Expanded controls list
  const listMatch = action.match(/^Expanded\s+(\w+)\s+controls\s+list/i)
  if (listMatch) {
    return { summary: `Scanned additional ${listMatch[1]} controls on the page` }
  }

  const cleanedFallback = sanitizeDisplayPath(
    sanitizePlaywrightActionNoise(redactSensitiveText(action))
  )
  return { summary: truncateWords(cleanedFallback, 120) }
}

/**
 * Converts a raw StepLog into a plain-English HumanizedStep with strict secret redaction
 * and an explicit `internal` flag for zero-action / self-correction steps.
 */
export function humanizeStep(
  log: StepLog,
  opts?: { stepNumber?: number | null; fallbackPath?: string }
): HumanizedStep {
  const req = ((log as any)?.requestSummary || {}) as Record<string, any>
  const resp = ((log as any)?.responseSummary || {}) as Record<string, any>
  const rawActions: string[] = Array.isArray(req.actions)
    ? req.actions.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
    : []
  const rawActionTitle = cleanStepTitle(
    typeof log.action === 'string' && log.action.trim()
      ? log.action
      : rawActions[0] || log.checkPerformed || 'Agent step'
  )

  const internal = Boolean(
    req.internal === true ||
    (typeof log.status === 'string' &&
      log.status === 'skipped' &&
      rawActions.length === 0 &&
      !isValidationCheckLog(log)) ||
    (/\b(internal|self-correction|re-evaluating|finish review|completed test checklist)\b/i.test(
      rawActionTitle
    ) &&
      rawActions.length === 0)
  )

  const redactedActions = rawActions.map((a) => redactSensitiveText(a))
  const parts: string[] = []
  let firstNonSensitiveValue: string | undefined

  if (rawActions.length > 0) {
    for (const act of rawActions) {
      const h = humanizeSingleAction(act)
      if (h.summary && !parts.includes(h.summary)) parts.push(h.summary)
      if (!firstNonSensitiveValue && h.nonSensitiveValue) {
        firstNonSensitiveValue = h.nonSensitiveValue
      }
    }
  } else {
    // Check if action has multiple `;`-separated sub-actions
    const pieces = rawActionTitle
      .split(/\s*;\s*/)
      .map((s) => s.trim())
      .filter(Boolean)
    for (const piece of pieces) {
      const h = humanizeSingleAction(piece)
      if (h.summary && !parts.includes(h.summary)) parts.push(h.summary)
      if (!firstNonSensitiveValue && h.nonSensitiveValue) {
        firstNonSensitiveValue = h.nonSensitiveValue
      }
    }
  }

  let summary = parts.join(' and ') || sanitizeDisplayPath(sanitizePlaywrightActionNoise(redactSensitiveText(rawActionTitle)))
  if (internal) {
    summary = rawActionTitle
      ? `Self-correction: ${truncateWords(sanitizeDisplayPath(sanitizePlaywrightActionNoise(redactSensitiveText(rawActionTitle))), 110)}`
      : 'Adjusted test plan before next action'
  }

  const pagePath = sanitizeDisplayPath(
    extractPathname(req.postUrl || req.preUrl, opts?.fallbackPath || '/')
  ) || '/'

  const rawDetail =
    resp.detail ||
    log.errorMessage ||
    (Array.isArray(req.blockedReasons) && req.blockedReasons.length > 0
      ? req.blockedReasons.join('; ')
      : '') ||
    (resp as any).verifiedSummary ||
    (log.status === 'failed' ? 'Expected outcome was not confirmed.' : 'Step completed.')

  const verdictText =
    typeof resp.verdict === 'string' && resp.verdict.trim()
      ? redactSensitiveText(resp.verdict.trim())
      : undefined

  return {
    logId: log.id,
    autoStepId: extractAutoStepId(log),
    stepNumber: opts?.stepNumber ?? null,
    summary,
    status: log.status,
    internal,
    pagePath,
    durationMs: log.durationMs || 0,
    timestamp: log.startedAt,
    screenshotUrl: resolveStepScreenshotUrl(log),
    technical: {
      rawAction: redactSensitiveText(rawActionTitle),
      thought: req.thought ? redactSensitiveText(String(req.thought)) : undefined,
      actions: redactedActions,
      expectText: describeExpectation(req.expect),
      resultDetail: redactSensitiveText(String(rawDetail)).replace(
        /UI state updated\s*\(DOM state updated\)/gi,
        'Page updated'
      ),
      errorMessage: log.errorMessage ? redactSensitiveText(log.errorMessage) : undefined,
      verdict: verdictText,
      preUrl: req.preUrl,
      postUrl: req.postUrl,
      blockedReasons: Array.isArray(req.blockedReasons)
        ? req.blockedReasons.map((b: unknown) => redactSensitiveText(String(b)))
        : [],
      nonSensitiveValue: firstNonSensitiveValue,
    },
  }
}

export function dedupeActionableFindings<T extends FindingLike>(findings: T[]): T[] {
  const nonInfo = findings.filter((f) => f.severity !== 'info')
  const httpCodes = new Set<string>()
  for (const f of nonInfo) {
    const m = f.title.match(/^HTTP\s+(\d{3})\b/i)
    if (m) httpCodes.add(m[1])
  }
  return nonInfo.filter((f) => {
    const blob = `${f.title} ${f.detail || ''}`
    const cm = blob.match(/^Console error:\s*Failed to load resource:.*status of (\d{3})/i)
    if (cm && httpCodes.has(cm[1])) return false
    return true
  })
}

function normalizeFindingGroupKey(title: string, pagePath: string): string {
  const normTitle = title
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\bstep_\d+\b/g, '')
    .trim()
  return `${normTitle}::${pagePath}`
}

// Lifecycle priority when multiple findings collapse into one grouped issue card
const LIFECYCLE_RANK: Record<FindingLifecycleTag, number> = {
  regressed: 0,
  new: 1,
  recurring: 2,
}

// Extracts cross-run tracking metadata from a finding without inventing values when absent.
function extractFindingTrackingMeta(finding: FindingLike): {
  trackedIssueId: string | null
  lifecycleTag: FindingLifecycleTag | null
  trackedIssue: FindingTrackedIssueMeta | null
} {
  const trackedIssue = finding.trackedIssue ?? null
  const trackedIssueId = finding.trackedIssueId ?? trackedIssue?.id ?? null
  const lifecycleTag = finding.lifecycleTag ?? null
  return { trackedIssueId, lifecycleTag, trackedIssue }
}

// Preserves the highest-signal tracked issue metadata when duplicate findings are grouped.
function mergeGroupedFindingTracking(base: FindingLike, incoming: FindingLike): FindingLike {
  const nextTrackedIssueId = base.trackedIssueId ?? incoming.trackedIssueId ?? null
  const nextTrackedIssue = base.trackedIssue ?? incoming.trackedIssue ?? null

  let nextLifecycleTag = base.lifecycleTag ?? incoming.lifecycleTag ?? null
  if (base.lifecycleTag && incoming.lifecycleTag) {
    nextLifecycleTag =
      LIFECYCLE_RANK[incoming.lifecycleTag] < LIFECYCLE_RANK[base.lifecycleTag]
        ? incoming.lifecycleTag
        : base.lifecycleTag
  }

  return {
    ...base,
    trackedIssueId: nextTrackedIssueId,
    lifecycleTag: nextLifecycleTag,
    trackedIssue: nextTrackedIssue,
  }
}

function formatFindingToIssue(
  f: FindingLike,
  code: string,
  matchedLog: StepLog | undefined,
  stepNum: number | null | undefined,
  fallbackPath: string,
  occurrenceCount: number
): IssueView {
  const reqSummary = (matchedLog as any)?.requestSummary
  const rawPage = reqSummary?.postUrl || reqSummary?.preUrl || fallbackPath
  const pagePath = extractPathname(rawPage, fallbackPath)
  const stepLabel =
    stepNum !== null && stepNum !== undefined
      ? `Step ${stepNum}`
      : f.stepId === 'init'
        ? 'Initial load'
        : f.stepId || 'During run'
  const screenshotUrl = resolveStepScreenshotUrl(matchedLog ?? null)
  const trackingMeta = extractFindingTrackingMeta(f)

  const cleanTitleRaw = redactSensitiveText(f.title)
  const cleanDetailRaw = redactSensitiveText(f.detail)

  if (cleanTitleRaw.startsWith('Console error:')) {
    const actual = cleanDetailRaw || cleanTitleRaw.replace(/^Console error:\s*/i, '')
    return {
      key: f.id,
      code,
      severity: (f.severity as IssueView['severity']) || 'minor',
      category: f.category || 'console_network',
      title: `Browser script error (${truncateWords(actual, 70)})`,
      whatHappened: actual,
      expected: 'No unhandled JavaScript errors while loading or using the page.',
      pagePath,
      stepLabel,
      suggestedFix: `Open DevTools Console on ${pagePath} and resolve "${truncateWords(actual, 80)}".`,
      screenshotUrl,
      jumpLogId: matchedLog?.id,
      occurrenceCount,
      ...trackingMeta,
      technical: {
        rawTitle: cleanTitleRaw,
        rawDetail: cleanDetailRaw,
        evidence: f.evidence ? redactSensitiveText(f.evidence) : null,
        stepId: f.stepId,
      },
    }
  }

  if (cleanTitleRaw.startsWith('Page error after action:')) {
    const actual = cleanDetailRaw || cleanTitleRaw.replace(/^Page error after action:\s*/i, '')
    return {
      key: f.id,
      code,
      severity: (f.severity as IssueView['severity']) || 'major',
      category: f.category || 'form_validation',
      title: `Page blocked progress with error: "${truncateWords(actual, 65)}"`,
      whatHappened: actual,
      expected: 'Valid inputs should submit or advance smoothly without unexpected blocking errors.',
      pagePath,
      stepLabel,
      suggestedFix: `Check the input validation and form handler on ${pagePath} near "${truncateWords(actual, 60)}".`,
      screenshotUrl,
      jumpLogId: matchedLog?.id,
      occurrenceCount,
      ...trackingMeta,
      technical: {
        rawTitle: cleanTitleRaw,
        rawDetail: cleanDetailRaw,
        evidence: f.evidence ? redactSensitiveText(f.evidence) : null,
        stepId: f.stepId,
      },
    }
  }

  if (cleanTitleRaw.startsWith('HTTP ')) {
    let reqHint = 'server request'
    try {
      const parsed = f.evidence ? JSON.parse(f.evidence) : null
      if (parsed?.request?.url) {
        reqHint = `${parsed.request.method || 'GET'} ${extractPathname(parsed.request.url, parsed.request.url)}`
      }
    } catch {
      // ignore non-JSON evidence
    }
    return {
      key: f.id,
      code,
      severity: (f.severity as IssueView['severity']) || 'major',
      category: f.category || 'console_network',
      title: cleanTitleRaw,
      whatHappened: cleanDetailRaw || `A ${reqHint} returned an error status on ${pagePath}.`,
      expected: 'Server and API requests should complete with HTTP 2xx success.',
      pagePath,
      stepLabel,
      suggestedFix: `Inspect ${truncateWords(reqHint, 70)} in server logs and the browser Network tab.`,
      screenshotUrl,
      jumpLogId: matchedLog?.id,
      occurrenceCount,
      ...trackingMeta,
      technical: {
        rawTitle: cleanTitleRaw,
        rawDetail: cleanDetailRaw,
        evidence: f.evidence ? redactSensitiveText(f.evidence) : null,
        stepId: f.stepId,
      },
    }
  }

  return {
    key: f.id,
    code,
    severity: (f.severity as IssueView['severity']) || 'major',
    category: f.category || 'functional',
    title: cleanTitleRaw,
    whatHappened: cleanDetailRaw,
    expected: 'The feature should work cleanly without blocking errors or broken layout.',
    pagePath,
    stepLabel,
    suggestedFix: `Inspect ${pagePath} (${stepLabel}) and address the reported behavior.`,
    screenshotUrl,
    jumpLogId: matchedLog?.id,
    occurrenceCount,
    ...trackingMeta,
    technical: {
      rawTitle: cleanTitleRaw,
      rawDetail: cleanDetailRaw,
      evidence: f.evidence ? redactSensitiveText(f.evidence) : null,
      stepId: f.stepId,
    },
  }
}

// Maps raw scripted or autonomous status strings into a normalized TestedItemView status.
function normalizeTestedStatus(rawStatus?: string | null): TestedItemView['status'] {
  const value = (rawStatus || '').trim().toLowerCase()
  if (value === 'passed' || value === 'pass' || value === 'ok') return 'passed'
  if (value === 'failed' || value === 'fail' || value === 'error') return 'failed'
  if (value === 'blocked') return 'blocked'
  if (value === 'skipped' || value === 'cancelled') return 'skipped'
  if (value === 'in_progress' || value === 'running') return 'in_progress'
  return 'pending'
}

interface RawScriptedCaseResult {
  id?: string
  caseId?: string
  title?: string
  name?: string
  caseTitle?: string
  area?: string
  status?: string
  note?: string
  summary?: string
  errorMessage?: string
  durationMs?: number
}

function isOptionalSafeValidationItem(item: {
  kind?: string
  title: string
  risk?: string
  status: string
}): boolean {
  const isValidation =
    item.kind === 'form_validation' || VALIDATION_ITEM_RE.test(item.title)
  return isValidation && item.risk !== 'destructive' && item.status === 'skipped'
}

export function buildReportModel(params: {
  run: Run
  stepLogs: StepLog[]
  findings: FindingLike[]
  scope?: Run['testScope']
  overview?: RunOverviewSummary | null
}): ReportModel {
  const { run, stepLogs, findings, scope, overview } = params
  const fallbackPath = scope?.startPath || run.testScope?.startPath || '/'

  const sortedFindings = [...findings].sort(
    (a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9)
  )
  const dedupedNonInfo = dedupeActionableFindings(sortedFindings)
  const infoFindings = sortedFindings.filter((f) => f.severity === 'info')

  const stepByAutoId = new Map<string, StepLog>()
  const primaryLogs: StepLog[] = []
  for (const log of stepLogs) {
    const aid = extractAutoStepId(log)
    if (aid) stepByAutoId.set(aid, log)
    if (log.stepId && !stepByAutoId.has(log.stepId)) stepByAutoId.set(log.stepId, log)
    if (!isValidationCheckLog(log)) {
      primaryLogs.push(log)
    }
  }

  // Build chronological timeline preserving human-friendly step numbers (excluding internal steps from numbering)
  const stepNumberByLogId = new Map<string, number>()
  let visibleCounter = 0
  const timeline: HumanizedStep[] = primaryLogs.map((log) => {
    const preliminary = humanizeStep(log, { fallbackPath })
    if (!preliminary.internal) {
      visibleCounter += 1
      stepNumberByLogId.set(log.id, visibleCounter)
      return { ...preliminary, stepNumber: visibleCounter }
    }
    return preliminary
  })
  const humanizedByLogId = new Map(timeline.map((h) => [h.logId, h]))

  // Distinct pages visited across execution steps + startPath
  const pagesSet = new Set<string>()
  if (fallbackPath) pagesSet.add(extractPathname(fallbackPath, '/'))
  for (const h of timeline) {
    if (h.technical.preUrl) pagesSet.add(extractPathname(h.technical.preUrl, fallbackPath))
    if (h.technical.postUrl) pagesSet.add(extractPathname(h.technical.postUrl, fallbackPath))
  }
  const pagesVisited = Array.from(pagesSet)

  // Dedupe findings by title + pagePath into critical/major (`issues`) vs minor (`minorIssues`)
  const dedupeIssuesByTitleAndPage = (list: FindingLike[], codePrefix: string): IssueView[] => {
    const grouped = new Map<string, { first: FindingLike; count: number; pagePath: string }>()
    for (const f of list) {
      const matched = f.stepId ? stepByAutoId.get(f.stepId) : undefined
      const reqSum = (matched as any)?.requestSummary
      const pPath = extractPathname(reqSum?.postUrl || reqSum?.preUrl, fallbackPath)
      const gKey = normalizeFindingGroupKey(redactSensitiveText(f.title), pPath)
      const existing = grouped.get(gKey)
      if (existing) {
        existing.count += 1
        existing.first = mergeGroupedFindingTracking(existing.first, f)
      } else {
        grouped.set(gKey, { first: f, count: 1, pagePath: pPath })
      }
    }
    return Array.from(grouped.values()).map((entry, idx) => {
      const matched = entry.first.stepId ? stepByAutoId.get(entry.first.stepId) : undefined
      const stepNum = matched
        ? stepNumberByLogId.get(matched.id)
        : stepNumberFromId(entry.first.stepId)
      return formatFindingToIssue(
        entry.first,
        `${codePrefix}${idx + 1}`,
        matched,
        stepNum,
        fallbackPath,
        entry.count
      )
    })
  }

  const criticalMajorRaw = dedupedNonInfo.filter(
    (f) => f.severity === 'critical' || f.severity === 'major'
  )
  const minorRaw = dedupedNonInfo.filter(
    (f) => f.severity !== 'critical' && f.severity !== 'major'
  )

  const issues = dedupeIssuesByTitleAndPage(criticalMajorRaw, 'I')
  const otherObservations = dedupeIssuesByTitleAndPage(minorRaw, 'O')

  // Build TestedList items from scope.items (plus fallback if scope is empty)
  const scopeItems = (scope?.items || []) as Array<{
    id: string
    area: string
    kind?: string
    title: string
    note?: string
    scenarios?: string[]
    risk: string
    status: string
    evidenceStepIds?: string[]
  }>

  const tested: TestedItemView[] = []

  const buildItemSteps = (logsForItem: StepLog[]): HumanizedStep[] =>
    logsForItem.map((l) => humanizedByLogId.get(l.id) || humanizeStep(l, { fallbackPath }))

  const runStatus = String(run.status || '').toLowerCase()
  const isRunActive = runStatus === 'running' || runStatus === 'queued'

  scopeItems.forEach((item, idx) => {
    const evIds = new Set(item.evidenceStepIds || [])
    const matchedLogs = primaryLogs.filter((l) => {
      const aid = extractAutoStepId(l)
      return aid ? evIds.has(aid) : false
    })

    const steps = buildItemSteps(matchedLogs)
    const visibleSteps = steps.filter((s) => !s.internal)
    const internalSteps = steps.filter((s) => s.internal)
    const autoIds = new Set(steps.map((s) => s.autoStepId).filter(Boolean) as string[])

    const itemFindings = sortedFindings.filter(
      (f) =>
        (f.stepId && autoIds.has(f.stepId)) ||
        (idx === 0 && f.stepId === 'init' && f.severity !== 'info')
    )
    const itemCriticalMajorCount = itemFindings.filter(
      (f) => f.severity === 'critical' || f.severity === 'major'
    ).length

    const rawStatus = (
      item.status === 'passed' ||
        item.status === 'failed' ||
        item.status === 'blocked' ||
        item.status === 'skipped' ||
        item.status === 'pending' ||
        item.status === 'in_progress'
        ? item.status
        : 'pending'
    ) as TestedItemView['status']
    // Finalize stale in_progress items for finished runs so the UI renders Blocked instead of Testing
    const status: TestedItemView['status'] =
      rawStatus === 'in_progress' && !isRunActive ? 'blocked' : rawStatus

    const cleanNote = item.note ? redactSensitiveText(item.note) : undefined
    const failedStep = steps.find((s) => s.status === 'failed')

    let plainResult = ''
    if (status === 'passed') {
      plainResult =
        cleanNote && !/^not attempted/i.test(cleanNote)
          ? cleanNote
          : visibleSteps.length > 0
            ? `Verified cleanly in ${visibleSteps.length} ${visibleSteps.length === 1 ? 'step' : 'steps'}.`
            : 'Verified cleanly.'
    } else if (status === 'failed') {
      plainResult =
        cleanNote && !/^not attempted/i.test(cleanNote)
          ? cleanNote
          : failedStep?.technical.resultDetail || 'Failed during execution.'
    } else if (status === 'blocked') {
      plainResult =
        rawStatus === 'in_progress'
          ? cleanNote || 'Run ended before this check finished.'
          : cleanNote || 'Could not be tested because a prerequisite or prompt blocked progress.'
    } else if (status === 'skipped') {
      plainResult = cleanNote || 'Could not be tested during this run.'
    } else if (status === 'in_progress') {
      plainResult = 'Currently being tested.'
    } else {
      plainResult = cleanNote || 'Could not be tested before the run ended.'
    }

    const screenshots = steps
      .filter((s) => s.screenshotUrl)
      .map((s) => ({
        logId: s.logId,
        stepNumber: s.stepNumber || 0,
        caption: s.summary,
        url: s.pagePath,
        shotUrl: s.screenshotUrl!,
      }))

    tested.push({
      id: item.id,
      code: `C${idx + 1}`,
      title: item.title,
      area: item.area || 'general',
      kind: item.kind || 'other',
      risk: item.risk || 'safe',
      status,
      plainResult,
      note: cleanNote,
      durationMs: matchedLogs.reduce((sum, l) => sum + (l.durationMs || 0), 0),
      steps,
      visibleStepsCount: visibleSteps.length,
      internalStepsCount: internalSteps.length,
      screenshots,
      issueCount: itemCriticalMajorCount,
      findings: itemFindings,
    })
  })

  // Support scripted runs carrying caseResults (or multi-case step logs) when testScope.items is absent
  const rawCaseResults = Array.isArray((run as any).caseResults)
    ? ((run as any).caseResults as RawScriptedCaseResult[])
    : []

  if (scopeItems.length === 0 && rawCaseResults.length > 0) {
    rawCaseResults.forEach((caseItem, idx) => {
      const caseKey = caseItem.caseId || caseItem.id || `case-${idx + 1}`
      const caseTitle =
        (caseItem.title || caseItem.caseTitle || caseItem.name || '').trim() ||
        `Test case ${idx + 1}`
      const matchedLogs = primaryLogs.filter(
        (l) =>
          (caseItem.caseId && l.caseId === caseItem.caseId) ||
          (caseItem.id && l.caseId === caseItem.id) ||
          (caseTitle && l.caseTitle === caseTitle)
      )
      const steps = buildItemSteps(matchedLogs)
      const visibleSteps = steps.filter((s) => !s.internal)
      const internalSteps = steps.filter((s) => s.internal)
      const status = normalizeTestedStatus(caseItem.status)
      const rawNote = caseItem.note || caseItem.summary || caseItem.errorMessage || ''
      const cleanNote = rawNote ? redactSensitiveText(rawNote) : undefined
      const failedStep = steps.find((s) => s.status === 'failed')

      const plainResult =
        cleanNote ||
        (status === 'passed'
          ? visibleSteps.length > 0
            ? `Verified cleanly in ${visibleSteps.length} ${visibleSteps.length === 1 ? 'step' : 'steps'}.`
            : 'Verified cleanly.'
          : status === 'failed'
            ? failedStep?.technical.resultDetail || 'Failed during execution.'
            : status === 'blocked'
              ? 'Could not be tested because a prerequisite blocked progress.'
              : 'Could not be tested during this run.')

      const stepAutoIds = new Set(steps.map((s) => s.autoStepId).filter(Boolean) as string[])
      const itemFindings = sortedFindings.filter((f) => f.stepId && stepAutoIds.has(f.stepId))

      tested.push({
        id: caseKey,
        code: `C${idx + 1}`,
        title: caseTitle,
        area: caseItem.area || 'scripted',
        kind: 'scripted',
        risk: 'safe',
        status,
        plainResult,
        note: cleanNote,
        durationMs:
          typeof caseItem.durationMs === 'number'
            ? caseItem.durationMs
            : matchedLogs.reduce((sum, l) => sum + (l.durationMs || 0), 0),
        steps,
        visibleStepsCount: visibleSteps.length,
        internalStepsCount: internalSteps.length,
        screenshots: steps
          .filter((s) => s.screenshotUrl)
          .map((s) => ({
            logId: s.logId,
            stepNumber: s.stepNumber || 0,
            caption: s.summary,
            url: s.pagePath,
            shotUrl: s.screenshotUrl!,
          })),
        issueCount: itemFindings.filter(
          (f) => f.severity === 'critical' || f.severity === 'major'
        ).length,
        findings: itemFindings,
      })
    })
  } else if (scopeItems.length === 0 && primaryLogs.length > 0) {
    // Group multi-case scripted logs when distinct case titles exist without a testScope
    const caseGroups = new Map<string, { title: string; logs: StepLog[] }>()
    for (const log of primaryLogs) {
      const title = (log.caseTitle || '').trim()
      const key = log.caseId && log.caseId !== '00000000-0000-4000-8000-000000000001'
        ? log.caseId
        : title
      if (!key || !title) continue
      const existing = caseGroups.get(key)
      if (existing) existing.logs.push(log)
      else caseGroups.set(key, { title, logs: [log] })
    }

    if (caseGroups.size > 1) {
      let idx = 0
      caseGroups.forEach((group, key) => {
        idx += 1
        const steps = buildItemSteps(group.logs)
        const visibleSteps = steps.filter((s) => !s.internal)
        const failedStep = steps.find((s) => s.status === 'failed')
        const hasFail = Boolean(failedStep)
        tested.push({
          id: key,
          code: `C${idx}`,
          title: group.title,
          area: 'scripted',
          kind: 'scripted',
          risk: 'safe',
          status: hasFail ? 'failed' : run.status === 'cancelled' ? 'skipped' : 'passed',
          plainResult: hasFail
            ? failedStep?.technical.resultDetail || 'A step failed during execution.'
            : `Completed in ${visibleSteps.length} ${visibleSteps.length === 1 ? 'step' : 'steps'}.`,
          durationMs: group.logs.reduce((sum, l) => sum + (l.durationMs || 0), 0),
          steps,
          visibleStepsCount: visibleSteps.length,
          internalStepsCount: steps.length - visibleSteps.length,
          screenshots: steps
            .filter((s) => s.screenshotUrl)
            .map((s) => ({
              logId: s.logId,
              stepNumber: s.stepNumber || 0,
              caption: s.summary,
              url: s.pagePath,
              shotUrl: s.screenshotUrl!,
            })),
          issueCount: 0,
          findings: [],
        })
      })
    } else {
      const steps = buildItemSteps(primaryLogs)
      const visibleSteps = steps.filter((s) => !s.internal)
      const hasFail = steps.some((s) => s.status === 'failed')
      tested.push({
        id: 'tc-default',
        code: 'C1',
        title: run.goal || run.taskTitle || 'End-to-end test flow',
        area: 'autonomous',
        kind: 'other',
        risk: 'safe',
        status: hasFail ? 'failed' : run.status === 'cancelled' ? 'skipped' : 'passed',
        plainResult: hasFail
          ? steps.find((s) => s.status === 'failed')?.technical.resultDetail || 'A step failed during execution.'
          : `Completed in ${visibleSteps.length} ${visibleSteps.length === 1 ? 'step' : 'steps'}.`,
        durationMs: primaryLogs.reduce((sum, l) => sum + (l.durationMs || 0), 0),
        steps,
        visibleStepsCount: visibleSteps.length,
        internalStepsCount: steps.length - visibleSteps.length,
        screenshots: steps
          .filter((s) => s.screenshotUrl)
          .map((s) => ({
            logId: s.logId,
            stepNumber: s.stepNumber || 0,
            caption: s.summary,
            url: s.pagePath,
            shotUrl: s.screenshotUrl!,
          })),
        issueCount: issues.length,
        findings: sortedFindings,
      })
    }
  }

  // If a checklist item failed cleanly without emitting an explicit Finding record, synthesize 1 clear major issue
  const primaryFailedStep = timeline.find((s) => s.status === 'failed')
  const firstFailedTested = tested.find((t) => t.status === 'failed')
  if (issues.length === 0 && (primaryFailedStep || firstFailedTested)) {
    const errText =
      primaryFailedStep?.technical.errorMessage ||
      primaryFailedStep?.technical.resultDetail ||
      firstFailedTested?.plainResult ||
      'A required check did not succeed.'
    issues.push({
      key: primaryFailedStep?.logId || firstFailedTested?.id || 'synth-fail-1',
      code: 'I1',
      severity: 'major',
      category: 'functional',
      title: firstFailedTested
        ? `"${truncateWords(firstFailedTested.title, 65)}" failed`
        : 'Step did not complete as expected',
      whatHappened: errText,
      expected:
        primaryFailedStep?.technical.expectText ||
        'The tested flow should complete cleanly and verify its expected result.',
      pagePath: primaryFailedStep?.pagePath || fallbackPath,
      stepLabel: primaryFailedStep?.stepNumber ? `Step ${primaryFailedStep.stepNumber}` : 'Failed check',
      suggestedFix: `Review ${primaryFailedStep?.pagePath || fallbackPath} and verify why "${truncateWords(errText, 70)}" occurred.`,
      screenshotUrl: primaryFailedStep?.screenshotUrl || null,
      jumpLogId: primaryFailedStep?.logId,
      occurrenceCount: 1,
      technical: {
        rawTitle: primaryFailedStep?.technical.rawAction || firstFailedTested?.title || 'Failed check',
        rawDetail: errText,
        evidence: null,
        stepId: primaryFailedStep?.autoStepId || null,
      },
    })
  }

  const configErrors = stepLogs.filter(
    (s: any) => s.status === 'failed' && s.failureSource === 'config_or_tool'
  )

  const checksPassed = tested.filter((t) => t.status === 'passed').length
  const checksFailed = tested.filter((t) => t.status === 'failed').length
  const checksBlocked = tested.filter((t) => t.status === 'blocked').length
  const checksSkipped = tested.filter(
    (t) => t.status === 'skipped' || t.status === 'pending'
  ).length

  // 7-state deterministic verdict
  let verdict: ReportVerdict
  if (run.status === 'cancelled') {
    verdict = 'stopped'
  } else if (run.status === 'error' || (configErrors.length > 0 && checksPassed === 0)) {
    verdict = 'error'
  } else if (checksFailed > 0 || (tested.length === 0 && run.status === 'failed')) {
    verdict = 'failed'
  } else if (
    tested.length > 0 &&
    checksPassed > 0 &&
    tested.every((t) => t.status === 'passed' || isOptionalSafeValidationItem(t))
  ) {
    verdict = issues.length === 0 ? 'passed' : 'passed_with_issues'
  } else if (tested.length > 0 && checksPassed > 0 && (checksBlocked > 0 || checksSkipped > 0)) {
    verdict = 'partial'
  } else if (tested.length > 0 && checksPassed === 0) {
    verdict = 'blocked'
  } else if (run.status === 'passed') {
    verdict = issues.length === 0 ? 'passed' : 'passed_with_issues'
  } else {
    verdict = 'partial'
  }

  // Client-friendly notTested items (never framed as product bugs)
  const notTested: NotTestedItemView[] = tested
    .filter((t) => t.status === 'blocked' || t.status === 'skipped' || t.status === 'pending')
    .map((t) => ({
      id: t.id,
      code: t.code,
      title: t.title,
      status: t.status as NotTestedItemView['status'],
      reason: t.plainResult || 'Could not be tested during this run.',
    }))

  const valSummary = summarizeValidationCoverage(stepLogs, fallbackPath, run.websiteName)

  const verdictLabelMap: Record<ReportVerdict, string> = {
    passed: 'Passed',
    passed_with_issues: 'Passed with issues',
    partial: 'Partially tested',
    blocked: 'Could not complete',
    failed: 'Failed',
    stopped: 'Stopped early',
    error: 'Run error',
  }

  const defaultHeadlineMap: Record<ReportVerdict, string> = {
    passed: `All ${checksPassed || tested.length} planned checks passed with no critical or major issues.`,
    passed_with_issues: `All planned checks passed, with ${issues.length} ${issues.length === 1 ? 'issue' : 'issues'} worth reviewing.`,
    partial: `${checksPassed} of ${tested.length} checks passed; ${notTested.length} could not be tested.`,
    blocked: `${notTested.length || 'Planned'} check(s) could not be tested due to a blocker.`,
    failed: `${checksFailed} check(s) failed${checksPassed > 0 ? ` (${checksPassed} passed)` : ''}.`,
    stopped: 'Test run was stopped before completion.',
    error: 'Test run hit a setup or runtime error.',
  }

  const verdictHeadline =
    verdict === 'passed_with_issues' && overview?.verdict === 'passed'
      ? defaultHeadlineMap.passed_with_issues
      : overview?.headline &&
        !(verdict === 'partial' && /^goal not completed/i.test(overview.headline))
        ? redactSensitiveText(overview.headline)
        : defaultHeadlineMap[verdict]

  const verdictSummary = overview?.plainSummary
    ? redactSensitiveText(overview.plainSummary)
    : verdict === 'passed'
      ? `Every tested flow on ${run.websiteName || 'the target site'} worked as expected.`
      : verdict === 'passed_with_issues'
        ? `User flows completed cleanly, though ${issues.length} background or layout issue(s) need attention.`
        : verdict === 'partial'
          ? `${checksPassed} check(s) succeeded, while ${notTested.length} check(s) could not be verified (${notTested[0]?.reason || 'blocked during execution'}).`
          : verdict === 'blocked'
            ? `Testing could not proceed past a prerequisite (${notTested[0]?.reason || 'authentication or challenge required'}).`
            : `Review the failed check details and issues below to resolve what broke.`

  const rawNextSteps = Array.isArray((overview as any)?.nextSteps)
    ? ((overview as any).nextSteps as string[]).map((s) => redactSensitiveText(s).trim()).filter(Boolean)
    : []

  const derivedNextSteps: string[] = []
  if (rawNextSteps.length > 0) {
    derivedNextSteps.push(...rawNextSteps)
  } else {
    if (issues.length > 0) {
      derivedNextSteps.push(
        `Review and fix ${issues[0].severity} issue ${issues[0].code}: "${truncateWords(issues[0].title, 80)}" on ${issues[0].pagePath}.`
      )
    }
    if (notTested.length > 0) {
      derivedNextSteps.push(
        `Unblock the ${notTested.length} unverified check(s) (${truncateWords(notTested[0].title, 60)}) and re-run to finish coverage.`
      )
    }
    if (valSummary.totalFailed > 0) {
      derivedNextSteps.push(
        `Fix the ${valSummary.totalFailed} failed form validation rule(s) listed under the Validations tab.`
      )
    }
    if (overview?.nextStep && derivedNextSteps.length < 3) {
      const cleanOne = redactSensitiveText(overview.nextStep)
      if (!derivedNextSteps.includes(cleanOne)) derivedNextSteps.push(cleanOne)
    }
    if (derivedNextSteps.length === 0) {
      derivedNextSteps.push('All tested flows passed — save or share this report, or re-run after your next release.')
    }
  }

  const issuesBySeverity = {
    critical: issues.filter((i) => i.severity === 'critical').length,
    major: issues.filter((i) => i.severity === 'major').length,
    minor: otherObservations.filter((i) => i.severity === 'minor').length,
    info: infoFindings.length,
  }

  const executedStepsCount = timeline.filter((s) => !s.internal).length
  const internalStepsCount = timeline.filter((s) => s.internal).length
  const issueDelta = run.issueDelta ?? run.report?.summary?.issueDelta ?? undefined

  return {
    verdict,
    verdictLabel: verdictLabelMap[verdict],
    verdictHeadline,
    verdictSummary,
    stats: {
      checksPassed,
      checksTotal: tested.length,
      checksFailed,
      checksBlocked,
      checksSkipped,
      issuesBySeverity,
      actionableIssueCount: issues.length,
      otherObservationCount: otherObservations.length + infoFindings.length,
      pagesVisitedCount: pagesVisited.length,
      pagesVisited,
      durationMs: run.durationMs || 0,
      executedStepsCount,
      internalStepsCount,
    },
    tested,
    topIssues: issues.slice(0, 3),
    issues,
    otherObservations,
    infoFindings,
    notTested,
    nextSteps: derivedNextSteps.slice(0, 4),
    timeline,
    ...(issueDelta ? { issueDelta } : {}),
  }
}
