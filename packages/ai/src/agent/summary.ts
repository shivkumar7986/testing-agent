// Synthesizes the post-run `RunOverviewSummary` via LLM with strict verdict locking and a deterministic fallback.
// Edit this file when adjusting overview summary prompts, error text cleanup, or fallback verdict heuristics.

import {
  RunOverviewSummary,
  normalizeIssueText,
  type ModelRoutingConfig,
  type TestScope,
  type TokenCallEntry,
} from '@testing-agent/shared'
import type { LLMProvider } from '../index'

// --- Types ---

/** Condensed step data passed into `summarizeRun` and `buildFallbackRunOverview`. */
export interface SummarizeRunStepInput {
  stepId?: string
  status: string
  checkPerformed?: string | null
  thought?: string
  actions?: string[]
  blockedReasons?: string[]
  verdict?: string
  detail?: string
  preUrl?: string
  postUrl?: string
  capturedFeedback?: string | null
  errorMessage?: string | null
}

/** Condensed finding record passed into `summarizeRun` and `dedupeActionableFindings`. */
export interface SummarizeRunFindingInput {
  stepId?: string | null
  category: string
  severity: string
  title: string
  detail: string
}

/** Deterministic check reporting whether a verification task's linked source issue reproduced. */
export interface TargetIssueCheck {
  title: string
  detail: string
  reproduced: boolean
}

/** Complete post-run telemetry payload required to synthesize a `RunOverviewSummary`. */
export interface SummarizeRunInput {
  goal: string
  websiteName?: string
  startUrl?: string
  finalStatus: string
  terminationReason?: string | null
  terminationDetail?: string
  scope?: TestScope | null
  steps: SummarizeRunStepInput[]
  findings: SummarizeRunFindingInput[]
  targetIssueCheck?: TargetIssueCheck
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
  // Optional callback to record summary-stage Gemini token usage
  onUsage?: (entry: TokenCallEntry) => void
}

// --- Prompt ---

/** System prompt instructing the LLM to generate a concise, jargon-free `RunOverviewSummary`. */
export const SUMMARY_SYSTEM_PROMPT = `You are a QA lead writing a short, crystal-clear test run summary for a non-technical product owner or developer.
Return ONE JSON object matching the RunOverviewSummary schema:
{
  "verdict": "passed" | "failed" | "blocked" | "partial" | "cancelled" | "error",
  "goalAchieved": true | false,
  "headline": "One crisp sentence stating the outcome",
  "plainSummary": "2-3 simple sentences explaining what was tested and the final result in plain words",
  "achieved": ["Simple bullet of what worked / passed"],
  "issue": {
    "why": "Plain-English root cause of why the run failed or got blocked",
    "where": "Exact page/screen or flow step where the problem occurred",
    "how": "Simple 1-2 sentence sequence of what happened right before it failed"
  },
  "nextStep": "One clear actionable next step",
  "nextSteps": ["1-4 short plain-English next steps for the user or team"],
  "generatedBy": "ai"
}

Source of Truth (highest priority):
- Deterministic <findings> ALWAYS override optimistic checklist item notes or intermediate step thoughts.
- NEVER claim in "headline", "plainSummary", or "achieved" that an issue "is fixed", "is resolved", or "no longer occurs" if a matching finding exists in <findings> OR if <target_issue_check reproduced="true">.
- When <target_issue_check reproduced="true">: explicitly state in "headline" and "plainSummary" that the previously reported issue still reproduced during this run, set "goalAchieved" to false (and "verdict" to "failed" unless cancelled/error), populate "issue" using the reproduced finding, and omit any contradictory "issue no longer occurs" or "issue is fixed" claim from "achieved".

Rules:
1. Use simple, everyday English. NEVER mention internal IDs like e12, chk-2, DOM fingerprints, Zod, or Playwright internals.
2. Unless <target_issue_check reproduced="true">, base verdict and goalAchieved STRICTLY on the Test Checks (<checklist>) and executed step outcomes — NEVER flip a run where all Test Checks passed to failed because of unrelated passive/audit Bugs-tab findings or init console errors.
3. If the run PASSED (goalAchieved=true): omit "issue" (leave undefined), write a concise positive headline and plainSummary focused purely on the user's goal and the actions that succeeded, list 2-4 concrete things verified in "achieved", and keep "nextStep" / "nextSteps" focused on the task outcome (or reviewing any critical/major bugs logged).
4. If the run FAILED / BLOCKED / PARTIAL / ERROR (goalAchieved=false): ALWAYS include "issue" with clear "why", "where", and "how" grounded strictly in the reproduced target issue (when <target_issue_check reproduced="true">) or the actual failed/blocked checklist item(s) and their failing step error(s). Do NOT blame unrelated init console errors or passive Bugs-tab findings unless that error directly caused the failing step or reproduced the target issue. Still include any legitimate non-contradictory steps that succeeded in "achieved".
5. Distinguish clearly between a real website bug (e.g. broken button, 500 error on submit, missing validation, login failure) vs an unverified check (missing credentials, OTP verification, CAPTCHA, budget reached). Always describe blocked, skipped, or pending checks explicitly as "could not be tested" + the reason — NEVER frame them as product failures.
6. Keep every sentence short, direct, and honest — NEVER claim all checks passed or goalAchieved=true if any checklist item is skipped, blocked, failed, or pending, or if <target_issue_check reproduced="true">.
7. When describing blocked checks or "nextStep" / "nextSteps", NEVER advise the client to "optimize the testing sequence to run within the step limit" — translate internal step/budget limits into plain user-facing impact (e.g., "the multi-step registration/application flow could not be completed within a single test pass").
8. Whenever a completed flow displays a required follow-up condition in <checklist> notes, <steps>, or <post_action_confirmations> (such as account activation via email/Inbox/SPAM, OTP/verification, manual/admin approval, or payment/order confirmation), explicitly include that condition in "plainSummary" and lead "nextStep" / "nextSteps" with it rather than assuming the account or action is immediately active.`

// --- Helpers ---

/** Shortens a URL to `pathname + truncated query` for readable summary text. */
function shortPath(rawUrl?: string): string {
  if (!rawUrl) return 'the target page'
  try {
    const u = new URL(rawUrl)
    return u.pathname + (u.search ? u.search.slice(0, 40) : '')
  } catch {
    return rawUrl.slice(0, 80)
  }
}

/** Truncates text cleanly on a word boundary when possible and appends `'...'`. */
function truncateWords(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, Math.max(1, max - 3))
  const lastSpace = cut.lastIndexOf(' ')
  const cleanCut = lastSpace > max * 0.55 ? cut.slice(0, lastSpace) : cut
  return `${cleanCut.replace(/[,;:\-–—\s]+$/, '')}...`
}

/** Unwraps serialized Zod/JSON validation error arrays into plain English for summary output. */
function formatReadableErrorText(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = String(raw).trim()
  if (!trimmed) return undefined
  if (trimmed === '[' || trimmed === '{') {
    return 'Validation error: invalid run configuration or input.'
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((x) => x && typeof x === 'object')) {
        const parts = parsed.slice(0, 3).map((iss: any) => {
          const field = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : ''
          const msg = String(iss.message || 'Invalid value').trim()
          return field ? `${field} — ${msg}` : msg
        })
        if (parts.length > 0) {
          return `Validation error: ${parts.join('; ')}`
        }
      }
    } catch {
      // Fallback regex extraction when a JSON error array was truncated mid-string
      const msgMatch = trimmed.match(/"message"\s*:\s*"([^"]+)"/)
      const pathMatch = trimmed.match(/"path"\s*:\s*\[\s*"([^"]+)"/)
      if (msgMatch?.[1]) {
        return pathMatch?.[1]
          ? `Validation error: ${pathMatch[1]} — ${msgMatch[1]}`
          : `Validation error: ${msgMatch[1]}`
      }
      return 'Validation error: invalid run configuration or input.'
    }
  }
  return trimmed
}

/** Strips internal agent/checklist IDs (`e12`, `chk-2`), collapses whitespace, and word-truncates text. */
function cleanText(s?: string | null, max = 180): string {
  const normalized = String(s || '')
    .replace(/\be\d{1,4}\b/g, 'the control')
    .replace(/\bchk-\d+\b/gi, 'the test check')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateWords(normalized, max)
}

const CONFIRMATION_SIGNAL_RE =
  /\b(activat(?:e|ion)|verif(?:y|ication)|confirm\s+your\s+(?:email|account)|check\s+(?:your\s+)?(?:email|inbox|spam|junk|sms)|inbox|spam|pending\s+approval|under\s+review|awaiting\s+approval|admin\s+approval|reference\s*(?:id|number|no|#)|order\s*(?:id|number|no|#)|booking\s*(?:id|number|no|#)|thank(?:\s*you|\s*s)?|registered|submitted|confirmed)\b/i

const FOLLOW_UP_REQUIREMENT_RE =
  /\b(activat(?:e|ion)|verif(?:y|ication)|confirm\s+your\s+(?:email|account)|check\s+(?:your\s+)?(?:email|inbox|spam|junk|sms)|inbox|spam|pending\s+approval|under\s+review|awaiting\s+approval|admin\s+approval|otp|payment\s+confirmation)\b/i

/** Extracts deduplicated confirmation and follow-up instruction snippets from passed steps and submission notes. */
function collectPostActionConfirmations(input: SummarizeRunInput): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushClean = (raw: string | null | undefined) => {
    if (!raw) return
    const stripped = raw
      .replace(/^\[(?:info|success|neutral|warning|danger)\/(?:confirmation|alert|dialog|banner|floating)(?:\/transient)?\]\s*/i, '')
      .replace(/^"(.*)"$/, '$1')
    const cleaned = cleanText(stripped, 360)
    if (!cleaned || !CONFIRMATION_SIGNAL_RE.test(cleaned)) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(cleaned)
  }

  for (const s of input.steps) {
    if (s.status !== 'passed' || !s.capturedFeedback) continue
    if (
      /^\[(?:info\/confirmation|success\/)/i.test(s.capturedFeedback) ||
      CONFIRMATION_SIGNAL_RE.test(s.capturedFeedback)
    ) {
      pushClean(s.capturedFeedback)
    }
  }
  for (const item of input.scope?.items ?? []) {
    if (item.status !== 'passed' || !item.note) continue
    if (FOLLOW_UP_REQUIREMENT_RE.test(item.note)) {
      pushClean(item.note)
    }
  }
  return out.slice(0, 4)
}

/** Formats a `TerminationReason` code to a plain-English explanation sentence. */
function reasonToPlainText(reason?: string | null): string {
  switch (reason) {
    case 'goal_complete':
      return 'All test checks finished.'
    case 'finished_with_open_items':
      return 'The run finished before all planned test checks could be completed.'
    case 'budget_steps':
      return 'The run reached its maximum step limit before finishing every check.'
    case 'budget_time':
      return 'The run reached its time limit before completing.'
    case 'budget_tokens':
      return 'The run reached its AI token limit before completing.'
    case 'stuck':
      return 'The test got stuck because the page stopped responding to actions.'
    case 'auth_lost':
      return 'The user session expired or logged out mid-run.'
    case 'blocked_by_challenge':
      return 'The page showed a security check (CAPTCHA or 2FA) that blocked automated testing.'
    case 'blocked_by_site_error':
      return 'Stopped because the target website returned a server error.'
    case 'llm_failure':
      return 'The AI assistant encountered repeated response errors during the run.'
    case 'cancelled':
      return 'The test run was manually stopped before completion.'
    case 'fatal_error':
      return 'An unexpected runtime error stopped the test.'
    default:
      return 'The run stopped before all checks could pass.'
  }
}

const CAT_PRIORITY: Record<string, number> = {
  functional: 0,
  form_validation: 1,
  console_network: 3,
}
const SEV_PRIORITY: Record<string, number> = {
  critical: 0,
  major: 1,
  minor: 2,
}

/** Drops `'info'` findings and deduplicates console resource errors already captured as `HTTP <code>` findings. */
export function dedupeActionableFindings(
  findings: SummarizeRunFindingInput[]
): SummarizeRunFindingInput[] {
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

// --- Target-Issue Reproduction Guardrails ---

const MENTIONS_STILL_REPRODUCED_RE =
  /\b(?:still\s+(?:reproduc\w*|occurs?|present|exists?|happens?|persists?|broken|failing|open)|reproduc(?:ed|es|ing)\b|remains?\s+(?:open|unresolved|unfixed|present)|not\s+(?:yet\s+)?(?:fixed|resolved))\b/i

const NEGATED_REPRODUCTION_RE =
  /\b(?:did\s+not|does\s+not|didn't|doesn't|not|never)\s+reproduc\w*\b/i

// Returns true when summary text explicitly states that the target issue still reproduced.
function mentionsStillReproduced(text: string): boolean {
  if (!text) return false
  if (NEGATED_REPRODUCTION_RE.test(text)) return false
  return MENTIONS_STILL_REPRODUCED_RE.test(text)
}

// Detects summary text or checklist bullets that falsely claim a reproduced target issue is fixed.
function claimsIssueFixed(text: string): boolean {
  if (!text) return false
  // Strip conditional phrasing like "check whether ... was fixed" before checking for false claims
  const normalized = text.replace(
    /\b(?:check|verify|test|confirm)(?:ed|ing)?\s+(?:whether|if)\b[^.!?;,]*/gi,
    ''
  )

  if (/\bno\s+longer\s+(?:occurs?|reproduc\w*|present|appears?|exists?|happens?|persists?)\b/i.test(normalized)) {
    return true
  }
  if (NEGATED_REPRODUCTION_RE.test(normalized)) return true
  if (/\bfix\s+(?:is|was|has\s+been)\s+(?:verified|confirmed)\b/i.test(normalized)) return true
  if (/\b(?:verified|confirmed)\s+(?:as\s+)?(?:fixed|resolved)\b/i.test(normalized)) return true
  if (/\b(?:successfully\s+)?(?:verified|confirmed)\s+(?:that\s+)?(?:the\s+)?fix\b/i.test(normalized)) {
    return true
  }

  const negatedFix = /\b(?:not|never|still\s+not)\s+(?:yet\s+)?(?:fixed|resolved|remediated)\b/i.test(normalized)
  if (!negatedFix) {
    if (/\b(?:is|was|has\s+been)\s+(?:now\s+)?(?:fixed|resolved|remediated)\b/i.test(normalized)) {
      return true
    }
    if (/\b(?:issue|bug|problem|defect)\s+(?:fixed|resolved|remediated)\b/i.test(normalized)) {
      return true
    }
  }

  if (
    !mentionsStillReproduced(normalized) &&
    /\b(?:successfully\s+)?(?:verified|confirmed)\s+(?:the\s+)?(?:previously\s+)?reported\s+(?:issue|bug)\b/i.test(
      normalized
    )
  ) {
    return true
  }

  return false
}

// Finds the actionable finding matching a reproduced target issue so it stays highlighted in prompts and fallbacks.
function findReproducedTargetFinding(
  findings: SummarizeRunFindingInput[],
  targetIssueCheck?: TargetIssueCheck
): SummarizeRunFindingInput | undefined {
  if (!targetIssueCheck?.reproduced) return undefined
  const actionable = dedupeActionableFindings(findings)
  if (actionable.length === 0) return undefined

  const normTargetTitle = normalizeIssueText(targetIssueCheck.title)
  if (normTargetTitle) {
    const byTitle = actionable.find((f) => normalizeIssueText(f.title) === normTargetTitle)
    if (byTitle) return byTitle
  }

  const normTargetDetail = normalizeIssueText(targetIssueCheck.detail).slice(0, 120)
  if (normTargetDetail) {
    const byDetail = actionable.find((f) => normalizeIssueText(f.detail).includes(normTargetDetail))
    if (byDetail) return byDetail
  }

  return actionable[0]
}

// Formats non-info deduplicated findings for the LLM prompt, placing any reproduced target finding first.
function formatFindingsForPrompt(
  findings: SummarizeRunFindingInput[],
  targetIssueCheck?: TargetIssueCheck
): string[] {
  const actionable = dedupeActionableFindings(findings)
  if (actionable.length === 0) return []

  const matched = findReproducedTargetFinding(actionable, targetIssueCheck)
  const ordered = matched
    ? [matched, ...actionable.filter((f) => f !== matched)]
    : actionable

  return ordered.slice(0, 20).map((f) => {
    const stepTag = f.stepId ? ` step=${f.stepId}` : ''
    const detail = cleanText(f.detail, 180)
    return `- [${f.severity}/${f.category}${stepTag}] ${cleanText(f.title, 120)}${detail ? `: ${detail}` : ''}`
  })
}

// Renders the deterministic target-issue reproduction check block for the LLM user message.
function formatTargetIssueCheckForPrompt(targetIssueCheck?: TargetIssueCheck): string {
  if (!targetIssueCheck) return ''

  const title = cleanText(targetIssueCheck.title, 140)
  const detail = cleanText(targetIssueCheck.detail, 220)
  const detailLine = detail ? `Previous detail: ${detail}\n` : ''

  if (targetIssueCheck.reproduced) {
    return `<target_issue_check reproduced="true">\nPreviously reported target issue: ${title}\n${detailLine}Deterministic result: STILL REPRODUCED in this run's <findings>. This overrides any optimistic checklist note. Set goalAchieved=false, state explicitly in headline and plainSummary that this issue still reproduced, populate "issue", and omit any claim that it is fixed or no longer occurs from "achieved".\n</target_issue_check>`
  }

  return `<target_issue_check reproduced="false">\nPreviously reported target issue: ${title}\n${detailLine}Deterministic result: No matching finding was emitted in this run. Only state the issue is verified fixed if the verification checks actually passed (not blocked, skipped, or failed).\n</target_issue_check>`
}

// Builds a deterministic fallback overview when a verification task reproduced its linked source issue.
function buildReproducedTargetFallback(
  input: SummarizeRunInput,
  targetIssueCheck: TargetIssueCheck,
  verdict: RunOverviewSummary['verdict'],
  rawAchieved: string[]
): RunOverviewSummary {
  const matchedFinding = findReproducedTargetFinding(input.findings, targetIssueCheck)
  const matchedStepId = matchedFinding?.stepId
  const matchedStepIdx = matchedStepId
    ? input.steps.findIndex((s) => s.stepId === matchedStepId)
    : -1
  const matchedStep = matchedStepIdx >= 0 ? input.steps[matchedStepIdx] : undefined
  const lastStep = input.steps[input.steps.length - 1]
  const whereUrl = matchedStep?.postUrl || matchedStep?.preUrl || lastStep?.postUrl || input.startUrl

  const targetTitle = cleanText(targetIssueCheck.title, 95)
  const targetDetail = cleanText(matchedFinding?.detail || targetIssueCheck.detail, 220)
  const achieved = rawAchieved.filter((bullet) => !claimsIssueFixed(bullet))

  const where = cleanText(
    `"${cleanText(targetIssueCheck.title, 80)}"${whereUrl ? ` on ${shortPath(whereUrl)}` : ''}`,
    220
  )
  const why = cleanText(
    targetDetail || `The previously reported issue "${targetTitle}" still reproduced during this run.`,
    300
  )

  const endIdx = matchedStepIdx >= 0 ? matchedStepIdx + 1 : input.steps.length
  const recentSteps = input.steps
    .slice(0, endIdx)
    .filter((s) => s.actions?.length || s.blockedReasons?.length || s.checkPerformed || s.detail)
    .slice(-3)
    .map((s) =>
      cleanText(s.actions?.[0] || s.blockedReasons?.[0] || s.checkPerformed || s.detail, 90)
    )
    .filter(Boolean)

  const how = recentSteps.length
    ? cleanText(
        `The test performed: ${recentSteps.join(' -> ')}. During this flow, the previously reported issue still reproduced: ${why}`,
        380
      )
    : cleanText(`During verification, the previously reported issue still reproduced: ${why}`, 380)

  const headline = cleanText(
    `Issue still reproduced — "${targetTitle}" occurred again.`,
    160
  )
  const plainSummary = cleanText(
    `The previously reported issue "${cleanText(targetIssueCheck.title, 115)}" still reproduced during this verification run.${
      targetDetail ? ` ${targetDetail}` : ''
    } Review the Issues tab for the reproduced finding.`,
    480
  )
  const nextStep = cleanText(
    `Inspect "${cleanText(targetIssueCheck.title, 80)}" in the Issues tab, fix the root cause, and re-run verification.`,
    230
  )

  return {
    verdict: verdict === 'passed' ? 'failed' : verdict,
    goalAchieved: false,
    headline,
    plainSummary,
    achieved,
    issue: { why, where, how },
    nextStep,
    nextSteps: [
      cleanText(`Review the reproduced "${cleanText(targetIssueCheck.title, 80)}" finding in the Issues tab.`, 190),
      'Fix the underlying defect and re-run this verification task to confirm it no longer occurs.',
    ],
    generatedBy: 'fallback',
  }
}

// Enforces deterministic consistency on an AI summary whenever the linked source issue still reproduced.
function enforceTargetIssueReproducedGuard(
  overview: RunOverviewSummary,
  targetIssueCheck: TargetIssueCheck | undefined,
  fallback: RunOverviewSummary
): RunOverviewSummary {
  if (!targetIssueCheck?.reproduced) return overview

  const filteredAchieved = (overview.achieved ?? []).filter((bullet) => !claimsIssueFixed(bullet))

  const rawHeadline = overview.headline || ''
  const headline =
    !rawHeadline || claimsIssueFixed(rawHeadline) || !mentionsStillReproduced(rawHeadline)
      ? fallback.headline
      : rawHeadline

  const rawSummary = overview.plainSummary || ''
  let plainSummary = rawSummary
  if (!rawSummary || claimsIssueFixed(rawSummary)) {
    plainSummary = fallback.plainSummary
  } else if (!mentionsStillReproduced(rawSummary)) {
    const prefix = `The previously reported issue "${cleanText(targetIssueCheck.title, 110)}" still reproduced during this run.`
    plainSummary = cleanText(`${prefix} ${rawSummary}`, 480)
  }

  const rawNextStep = overview.nextStep || ''
  const nextStep =
    !rawNextStep ||
    claimsIssueFixed(rawNextStep) ||
    /\ball\s+(?:test\s+)?checks?\s+passed\b/i.test(rawNextStep)
      ? fallback.nextStep
      : rawNextStep

  const filteredNextSteps = (overview.nextSteps ?? []).filter(
    (step) => !claimsIssueFixed(step) && !/\ball\s+(?:test\s+)?checks?\s+passed\b/i.test(step)
  )

  return {
    ...overview,
    verdict: overview.verdict === 'passed' ? fallback.verdict : overview.verdict,
    goalAchieved: false,
    headline,
    plainSummary,
    achieved: filteredAchieved,
    issue: overview.issue || fallback.issue,
    nextStep,
    nextSteps: filteredNextSteps.length > 0 ? filteredNextSteps.slice(0, 4) : fallback.nextSteps,
  }
}

// --- Deterministic Fallback ---

/** Deterministically builds a `RunOverviewSummary` from checklist statuses, step trace, and findings (`generatedBy: 'fallback'`). */
export function buildFallbackRunOverview(input: SummarizeRunInput): RunOverviewSummary {
  const items = input.scope?.items ?? []
  const passedItems = items.filter((i) => i.status === 'passed')
  const failedItems = items.filter((i) => i.status === 'failed')
  const blockedItems = items.filter((i) => i.status === 'blocked' || i.status === 'pending' || i.status === 'in_progress')
  const skippedItems = items.filter((i) => i.status === 'skipped')

  const isCancelled = input.finalStatus === 'cancelled' || input.terminationReason === 'cancelled'
  const isError = input.finalStatus === 'error' || input.terminationReason === 'fatal_error'
  const targetIssueReproduced = Boolean(input.targetIssueCheck?.reproduced)
  const allChecksPassed =
    items.length > 0
      ? failedItems.length === 0 &&
      blockedItems.length === 0 &&
      skippedItems.length === 0 &&
      passedItems.length > 0
      : input.finalStatus === 'passed'
  const isPassed = !isCancelled && !isError && !targetIssueReproduced && allChecksPassed

  const verdict: RunOverviewSummary['verdict'] = isPassed
    ? 'passed'
    : isCancelled
      ? 'cancelled'
      : isError
        ? 'error'
        : targetIssueReproduced || failedItems.length > 0
          ? 'failed'
          : passedItems.length > 0 && (blockedItems.length > 0 || skippedItems.length > 0)
            ? 'partial'
            : blockedItems.length > 0 || skippedItems.length > 0
              ? 'blocked'
              : 'failed'

  const achieved: string[] = []
  for (const it of passedItems.slice(0, 4)) {
    achieved.push(cleanText(it.note || it.title, 180))
  }
  if (achieved.length === 0) {
    const passedSteps = input.steps.filter((s) => s.status === 'passed')
    for (const st of passedSteps.slice(0, 3)) {
      const text = st.actions?.length ? st.actions.join(', ') : st.detail || st.checkPerformed
      if (text) achieved.push(cleanText(text, 160))
    }
  }

  if (targetIssueReproduced && input.targetIssueCheck) {
    return buildReproducedTargetFallback(input, input.targetIssueCheck, verdict, achieved)
  }

  if (isPassed) {
    const site = input.websiteName ? ` on ${input.websiteName}` : ''
    const verifiedCount = passedItems.length || input.steps.length
    const criticalCount = dedupeActionableFindings(input.findings).filter(
      (f) => f.severity === 'critical'
    ).length
    const confirmations = collectPostActionConfirmations(input)
    const followUpNotice = confirmations.find((c) => FOLLOW_UP_REQUIREMENT_RE.test(c))
    const criticalSuffix =
      criticalCount > 0
        ? ` (${criticalCount} critical background error${criticalCount > 1 ? 's' : ''} also logged in Issues.)`
        : ''
    const followUpSummary = followUpNotice
      ? ` Follow-up required before the account/action is active: ${cleanText(followUpNotice, 200)}`
      : ''
    const nextSteps: string[] = []
    if (followUpNotice) {
      nextSteps.push(
        cleanText(`Complete the required follow-up step shown after submission: ${followUpNotice}`, 190)
      )
    }
    if (criticalCount > 0) {
      nextSteps.push(
        'Review the critical background issue(s) under the Issues tab before shipping.',
        'Re-run this flow once the critical error is fixed to confirm a clean pass.'
      )
    } else if (!followUpNotice) {
      nextSteps.push('No blocking issues were found — review tested checks or share this report anytime.')
    }
    return {
      verdict: 'passed',
      goalAchieved: true,
      headline: cleanText(`Goal completed — all ${verifiedCount} check(s) passed${site}.`, 160),
      plainSummary: cleanText(
        `The test ran end-to-end for "${cleanText(input.goal, 140)}" and completed successfully. ${passedItems.length > 0
          ? `All ${passedItems.length} planned test check(s) passed.`
          : 'Every executed step met its expected outcome.'
        }${followUpSummary}${criticalSuffix}`,
        480
      ),
      achieved: achieved.length ? achieved : ['Completed the requested flow successfully.'],
      nextStep: followUpNotice
        ? cleanText(`Complete the required post-submit follow-up: ${followUpNotice}`, 190)
        : criticalCount > 0
          ? 'All test checks passed — review the Issues tab for critical background errors logged during the run.'
          : 'All test checks passed — you can review the step trace or re-run anytime.',
      nextSteps: nextSteps.slice(0, 4),
      generatedBy: 'fallback',
    }
  }

  const firstProblemItem = failedItems[0] || blockedItems[0] || skippedItems[0]
  const problemEvidenceIds = new Set(firstProblemItem?.evidenceStepIds ?? [])
  let problemStepIdx = -1
  if (problemEvidenceIds.size > 0) {
    for (let i = input.steps.length - 1; i >= 0; i--) {
      const sid = input.steps[i].stepId
      if (sid && problemEvidenceIds.has(sid) && input.steps[i].status === 'failed') {
        problemStepIdx = i
        break
      }
    }
  }
  if (problemStepIdx < 0) {
    for (let i = input.steps.length - 1; i >= 0; i--) {
      if (input.steps[i].status === 'failed') {
        problemStepIdx = i
        break
      }
    }
  }
  const lastFailedIdx = problemStepIdx
  const lastFailedStep = lastFailedIdx >= 0 ? input.steps[lastFailedIdx] : undefined
  const lastStep = input.steps[input.steps.length - 1]
  const nonPassiveFindings = dedupeActionableFindings(input.findings).filter(
    (f) =>
      f.stepId !== 'init' &&
      f.category !== 'console_network' &&
      f.category !== 'ui_accessibility'
  )
  const rankedStepFindings = [...nonPassiveFindings].sort((a, b) => {
    const ca = CAT_PRIORITY[a.category] ?? 2
    const cb = CAT_PRIORITY[b.category] ?? 2
    if (ca !== cb) return ca - cb
    return (SEV_PRIORITY[a.severity] ?? 9) - (SEV_PRIORITY[b.severity] ?? 9)
  })
  const topDirectFinding = rankedStepFindings[0]

  const whereUrl = lastFailedStep?.postUrl || lastFailedStep?.preUrl || lastStep?.postUrl || input.startUrl
  const whereParts = [
    firstProblemItem ? `"${cleanText(firstProblemItem.title, 80)}"` : '',
    whereUrl ? `on ${shortPath(whereUrl)}` : '',
  ].filter(Boolean)
  const where = whereParts.join(' ') || shortPath(input.startUrl)

  const isStuckOrBudget =
    input.terminationReason === 'stuck' || Boolean(input.terminationReason?.startsWith('budget_'))
  const hasRealStepFailure = Boolean(
    lastFailedStep?.blockedReasons?.[0] || lastFailedStep?.errorMessage || lastFailedStep?.detail
  )
  const trimmedNote = firstProblemItem?.note?.trim() || ''
  const usableItemNote =
    trimmedNote &&
      !/^successfully\b/i.test(trimmedNote) &&
      !(hasRealStepFailure && /^not attempted before finish$/i.test(trimmedNote))
      ? firstProblemItem?.note
      : undefined

  const readableTerminationDetail = formatReadableErrorText(input.terminationDetail)

  const why = cleanText(
    readableTerminationDetail ||
    (isStuckOrBudget
      ? lastFailedStep?.blockedReasons?.[0] || reasonToPlainText(input.terminationReason)
      : undefined) ||
    usableItemNote ||
    (firstProblemItem?.status === 'skipped' || firstProblemItem?.status === 'blocked'
      ? `"${firstProblemItem.title}" could not be tested during this run.`
      : undefined) ||
    lastFailedStep?.blockedReasons?.[0] ||
    formatReadableErrorText(lastFailedStep?.errorMessage) ||
    lastFailedStep?.detail ||
    topDirectFinding?.title ||
    reasonToPlainText(input.terminationReason),
    300
  )

  const endIdx = lastFailedIdx >= 0 ? lastFailedIdx + 1 : input.steps.length
  const recentBeforeFail = input.steps
    .slice(0, endIdx)
    .filter((s) => s.actions?.length || s.blockedReasons?.length || s.checkPerformed || s.detail)
    .slice(-3)
    .map((s) =>
      cleanText(
        s.actions?.[0] || s.blockedReasons?.[0] || s.checkPerformed || s.detail,
        90
      )
    )
    .filter(Boolean)

  const how = recentBeforeFail.length
    ? cleanText(
      `The test performed: ${recentBeforeFail.join(' -> ')}. Then it could not finish cleanly because: ${usableItemNote ||
      lastFailedStep?.blockedReasons?.[0] ||
      lastFailedStep?.errorMessage ||
      lastFailedStep?.detail ||
      why
      }`,
      380
    )
    : cleanText(reasonToPlainText(input.terminationReason), 380)

  const statusVerb =
    firstProblemItem?.status === 'blocked' || firstProblemItem?.status === 'skipped'
      ? 'could not be tested'
      : 'failed'

  const notTestedItems = [...blockedItems, ...skippedItems]
  const isPartialOrBlockedOnly = failedItems.length === 0 && notTestedItems.length > 0

  const headline = cleanText(
    isCancelled
      ? 'Test run was stopped before completing the goal.'
      : isError
        ? `Test run stopped due to an error: ${cleanText(why, 100)}`
        : firstProblemItem
          ? isPartialOrBlockedOnly
            ? `Partially tested — "${cleanText(firstProblemItem.title, 85)}" could not be tested.`
            : `Test failed — "${cleanText(firstProblemItem.title, 90)}" ${statusVerb}.`
          : 'Goal not completed — the test ran into a blocking issue.',
    160
  )

  const plainSummary = cleanText(
    `${isPartialOrBlockedOnly
      ? `${passedItems.length} of ${items.length} check(s) passed; ${notTestedItems.length} check(s) could not be tested (${cleanText(why, 180)}).`
      : passedItems.length > 0
        ? `${passedItems.length} of ${items.length} check(s) passed, and ${failedItems.length} check(s) failed.`
        : 'The test could not complete the requested goal.'
    }${isPartialOrBlockedOnly ? '' : ` ${why}`}`,
    480
  )

  const nextStep = isCancelled
    ? 'Re-run the test when ready to get a complete result.'
    : isPartialOrBlockedOnly
      ? `Address the blocker on "${cleanText(firstProblemItem?.title || 'the unverified check', 70)}" (${cleanText(why, 90)}) and re-run to complete testing.`
      : `Inspect "${cleanText(firstProblemItem?.title || 'the failed check', 70)}" on ${shortPath(whereUrl)}, fix the underlying issue, and re-run.`

  const nextSteps: string[] = []
  if (isCancelled) {
    nextSteps.push('Re-run this task when you are ready for a complete result.')
  } else {
    if (failedItems.length > 0 || topDirectFinding) {
      nextSteps.push(
        cleanText(
          `Fix the issue causing "${cleanText(firstProblemItem?.title || topDirectFinding?.title || 'the failure', 70)}" on ${shortPath(whereUrl)}.`,
          190
        )
      )
    }
    if (notTestedItems.length > 0) {
      nextSteps.push(
        cleanText(
          `${notTestedItems.length} check(s) could not be tested (${cleanText(notTestedItems[0]?.note || why, 90)}); resolve the prerequisite and re-run.`,
          190
        )
      )
    }
    if (nextSteps.length === 0) {
      nextSteps.push(cleanText(nextStep, 190))
    } else {
      nextSteps.push('Re-run the task after changes to verify every check passes.')
    }
  }

  return {
    verdict,
    goalAchieved: false,
    headline,
    plainSummary,
    achieved,
    issue: { why, where, how },
    nextStep,
    nextSteps: nextSteps.slice(0, 4),
    generatedBy: 'fallback',
  }
}

// --- Main Flow ---

/** Synthesizes an AI `RunOverviewSummary` with strict verdict locking, falling back cleanly on timeout or error. */
export async function summarizeRun(
  provider: LLMProvider,
  input: SummarizeRunInput
): Promise<RunOverviewSummary> {
  const fallback = buildFallbackRunOverview(input)

  try {
    // Lock run outcome strictly to checklist/terminal status so passive audit findings cannot flip a pass
    const scopeItems = input.scope?.items ?? []
    const passedCount = scopeItems.filter((i) => i.status === 'passed').length
    const failedCount = scopeItems.filter((i) => i.status === 'failed').length
    const blockedCount = scopeItems.filter((i) => i.status === 'blocked').length
    const skippedCount = scopeItems.filter((i) => i.status === 'skipped').length
    const unresolvedCount = scopeItems.filter(
      (i) => i.status === 'pending' || i.status === 'in_progress'
    ).length
    const isCancelled = input.finalStatus === 'cancelled' || input.terminationReason === 'cancelled'
    const isError = input.finalStatus === 'error' || input.terminationReason === 'fatal_error'
    const targetIssueReproduced = Boolean(input.targetIssueCheck?.reproduced)
    const passedRun =
      !isCancelled &&
      !isError &&
      !targetIssueReproduced &&
      (scopeItems.length > 0
        ? failedCount === 0 &&
        blockedCount === 0 &&
        skippedCount === 0 &&
        unresolvedCount === 0 &&
        passedCount > 0
        : input.finalStatus === 'passed')

    const checklistLines = scopeItems.map(
      (i) => `- [${i.status}] ${i.title}${i.note ? ` — ${i.note}` : ''}`
    )
    const problemCheckLines = scopeItems
      .filter((i) => i.status !== 'passed')
      .map((i) => `- [${i.status}] ${i.title}${i.note ? ` — ${i.note}` : ''}`)
    const formatStepLine = (s: SummarizeRunStepInput, num: number) => {
      const act = s.actions?.length
        ? s.actions.join('; ')
        : s.blockedReasons?.[0] || s.checkPerformed || s.thought || ''
      const res = s.detail || s.errorMessage || s.status
      const fb =
        s.capturedFeedback && CONFIRMATION_SIGNAL_RE.test(s.capturedFeedback)
          ? ` | feedback: ${cleanText(s.capturedFeedback, 240)}`
          : ''
      return `${num}. [${s.status}] ${cleanText(act, 120)} => ${cleanText(res, 140)} (${shortPath(s.postUrl || s.preUrl)})${fb}`
    }
    const stepLines =
      input.steps.length <= 24
        ? input.steps.map((s, idx) => formatStepLine(s, idx + 1))
        : [
          ...input.steps.slice(0, 6).map((s, idx) => formatStepLine(s, idx + 1)),
          `... (${input.steps.length - 24} middle step(s) omitted) ...`,
          ...input.steps
            .slice(-18)
            .map((s, idx) => formatStepLine(s, input.steps.length - 18 + idx + 1)),
        ]

    // Always expose non-info findings so the summary never contradicts detected bugs
    const findingLines = formatFindingsForPrompt(input.findings, input.targetIssueCheck)
    const targetIssueBlock = formatTargetIssueCheckForPrompt(input.targetIssueCheck)
    const postActionConfirmations = collectPostActionConfirmations(input)

    const lockedDirective = passedRun
      ? `<locked_outcome verdict="passed" goalAchieved="true">All ${passedCount || input.steps.length} planned Test Checks passed. Write a positive headline, plainSummary, and achieved list about what succeeded for the goal. Omit "issue" completely and do NOT mention unrelated passive console or audit bugs, unless a finding in <findings> contradicts claiming a specific issue is fixed.</locked_outcome>`
      : targetIssueReproduced
        ? `<locked_outcome verdict="${fallback.verdict}" goalAchieved="false">The previously reported target issue STILL REPRODUCED in this run's deterministic <findings>, overriding any optimistic checklist item note. Explicitly state in "headline" and "plainSummary" that the issue still reproduced, populate "issue" from the reproduced finding, and omit any claim that the issue is fixed or no longer occurs from "achieved".</locked_outcome>`
        : `<locked_outcome verdict="${fallback.verdict}" goalAchieved="false">Base "issue" strictly on the failed/blocked checklist item(s) and failing step error(s) below. Do NOT blame unrelated page-load console errors or passive audit bugs.</locked_outcome>`

    const effectiveRunStatus = passedRun
      ? 'passed'
      : targetIssueReproduced && !isCancelled && !isError
        ? 'failed'
        : input.finalStatus

    const userContent = [
      `<goal>${input.goal}</goal>`,
      input.websiteName ? `<website>${input.websiteName}</website>` : '',
      `<run_outcome status="${effectiveRunStatus}" terminationReason="${input.terminationReason || ''}" />`,
      lockedDirective,
      targetIssueBlock,
      formatReadableErrorText(input.terminationDetail)
        ? `<termination_detail>${formatReadableErrorText(input.terminationDetail)}</termination_detail>`
        : '',
      checklistLines.length ? `<checklist>\n${checklistLines.join('\n')}\n</checklist>` : '',
      problemCheckLines.length
        ? `<failed_or_blocked_checks>\n${problemCheckLines.join('\n')}\n</failed_or_blocked_checks>`
        : '',
      stepLines.length ? `<steps>\n${stepLines.join('\n')}\n</steps>` : '',
      postActionConfirmations.length
        ? `<post_action_confirmations>\n${postActionConfirmations.map((c) => `- ${c}`).join('\n')}\n</post_action_confirmations>`
        : '',
      findingLines.length ? `<findings>\n${findingLines.join('\n')}\n</findings>` : '',
    ]
      .filter(Boolean)
      .join('\n\n')

    // Bound summary generation to 20s so post-run reporting never stalls; any failure returns `fallback`
    const timeoutSig = AbortSignal.timeout(20_000)
    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, timeoutSig])
      : timeoutSig

    const res = await provider.generateStructured({
      purpose: 'summary',
      system: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userContent }],
      schema: RunOverviewSummary,
      model: input.model,
      routing: input.routing,
      signal: combinedSignal,
      temperature: 0.1,
      stage: 'summary',
      onUsage: input.onUsage,
    })

    const normalizeNextSteps = (raw: unknown, fb: string[]): string[] => {
      if (Array.isArray(raw)) {
        const cleaned = raw
          .map((x) => cleanText(String(x || ''), 195))
          .filter(Boolean)
          .slice(0, 4)
        if (cleaned.length > 0) return cleaned
      }
      return fb
    }

    if (passedRun) {
      const criticalCount = dedupeActionableFindings(input.findings).filter(
        (f) => f.severity === 'critical'
      ).length
      const criticalSuffix =
        criticalCount > 0 && !/critical background error/i.test(res.data.plainSummary || '')
          ? ` (${criticalCount} critical background error${criticalCount > 1 ? 's' : ''} also logged in Issues.)`
          : ''
      return {
        ...res.data,
        verdict: 'passed',
        goalAchieved: true,
        plainSummary: criticalSuffix
          ? cleanText(`${res.data.plainSummary}${criticalSuffix}`, 480)
          : res.data.plainSummary,
        issue: undefined,
        achieved: res.data.achieved?.length ? res.data.achieved : fallback.achieved,
        nextStep:
          criticalCount > 0
            ? 'All test checks passed — check the Issues tab to review the critical background error(s) logged during the run.'
            : res.data.nextStep || fallback.nextStep,
        nextSteps: normalizeNextSteps(res.data.nextSteps, fallback.nextSteps),
        generatedBy: 'ai',
      }
    }

    const failedOverview: RunOverviewSummary = {
      ...res.data,
      verdict: res.data.verdict === 'passed' ? fallback.verdict : res.data.verdict,
      achieved: res.data.achieved ?? [],
      goalAchieved: false,
      issue: res.data.issue || fallback.issue,
      nextSteps: normalizeNextSteps(res.data.nextSteps, fallback.nextSteps),
      generatedBy: 'ai',
    }

    return enforceTargetIssueReproducedGuard(failedOverview, input.targetIssueCheck, fallback)
  } catch {
    return fallback
  }
}
