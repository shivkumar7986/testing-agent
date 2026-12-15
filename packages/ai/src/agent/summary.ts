/**
 * @file Post-Run Executive Overview Summarizer and Deterministic Fallback Builder
 *
 * **Purpose:**
 * Generates the plain-English `RunOverviewSummary` presented on the report Overview tab after an autonomous run ends,
 * combining LLM synthesis (`summarizeRun`) with a deterministic, zero-hallucination fallback (`buildFallbackRunOverview`).
 *
 * **Key Contents:**
 * - Input interfaces: `SummarizeRunStepInput`, `SummarizeRunFindingInput`, `SummarizeRunInput`.
 * - `SUMMARY_SYSTEM_PROMPT`: Plain-language executive summarization rules for `RunOverviewSummary`.
 * - Helpers: `shortPath`, `truncateWords`, `cleanText`, `reasonToPlainText`, `dedupeActionableFindings`.
 * - Core functions: `buildFallbackRunOverview` (deterministic heuristic overview) and `summarizeRun` (LLM-backed with strict verdict locking and fallback recovery).
 *
 * **How It Works:**
 * `summarizeRun` first computes a deterministic `fallback` via `buildFallbackRunOverview`. It then locks the run's
 * outcome (`passed` vs. non-passed) based strictly on checklist items and terminal status—excluding noisy passive
 * `init`/console/accessibility findings from flipping a passing verdict—and requests `RunOverviewSummary` from the LLM
 * with a 20s timeout, falling back cleanly if the LLM call fails or times out.
 */
import {
  RunOverviewSummary,
  type ModelRoutingConfig,
  type TestScope,
  type TokenCallEntry,
} from '@testing-agent/shared'
import type { LLMProvider } from '../index'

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
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
  // Optional callback to record summary-stage Gemini token usage
  onUsage?: (entry: TokenCallEntry) => void
}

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

Rules:
1. Use simple, everyday English. NEVER mention internal IDs like e12, chk-2, DOM fingerprints, Zod, or Playwright internals.
2. Base verdict and goalAchieved STRICTLY on the Test Checks (<checklist>) and executed step outcomes — NEVER flip a run where all Test Checks passed to failed because of passive/audit Bugs-tab findings or init console errors.
3. If the run PASSED (goalAchieved=true): omit "issue" (leave undefined), write a concise positive headline and plainSummary focused purely on the user's goal and the actions that succeeded, list 2-4 concrete things verified in "achieved", and keep "nextStep" / "nextSteps" focused on the task outcome (or reviewing any critical/major bugs logged).
4. If the run FAILED / BLOCKED / PARTIAL / ERROR (goalAchieved=false): ALWAYS include "issue" with clear "why", "where", and "how" grounded strictly in the actual failed/blocked checklist item(s) and their failing step error(s). Do NOT blame unrelated init console errors or passive Bugs-tab findings unless that error directly caused the failing step. Still include any steps that succeeded in "achieved".
5. Distinguish clearly between a real website bug (e.g. broken button, 500 error on submit, missing validation, login failure) vs an unverified check (missing credentials, OTP verification, CAPTCHA, budget reached). Always describe blocked, skipped, or pending checks explicitly as "could not be tested" + the reason — NEVER frame them as product failures.
6. Keep every sentence short, direct, and honest — NEVER claim all checks passed or goalAchieved=true if any checklist item is skipped, blocked, failed, or pending.`

/**
 * Formats a full URL down to its pathname plus truncated query string for readable summaries.
 *
 * **Working:**
 * Parses `rawUrl` with `new URL`, returning `pathname + search.slice(0, 40)` (or a fallback slice/label if invalid or missing).
 *
 * @param rawUrl - Optional full URL string.
 * @returns Compact path display string.
 */
function shortPath(rawUrl?: string): string {
  if (!rawUrl) return 'the target page'
  try {
    const u = new URL(rawUrl)
    return u.pathname + (u.search ? u.search.slice(0, 40) : '')
  } catch {
    return rawUrl.slice(0, 80)
  }
}

/**
 * Truncates `text` to `max` characters cleanly at word boundaries and appends `'...'`.
 *
 * **Working:**
 * Returns `text` unchanged if `<= max`; otherwise cuts at `max - 3`, backs up to the last space past 55% of `max`, strips trailing punctuation, and appends `'...'`.
 *
 * @param text - Input text to truncate.
 * @param max - Maximum allowed output length.
 * @returns Truncated string with ellipsis when shortened.
 */
function truncateWords(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, Math.max(1, max - 3))
  const lastSpace = cut.lastIndexOf(' ')
  const cleanCut = lastSpace > max * 0.55 ? cut.slice(0, lastSpace) : cut
  return `${cleanCut.replace(/[,;:\-–—\s]+$/, '')}...`
}

/**
 * Strips internal agent/checklist IDs (`e12`, `chk-2`), collapses whitespace, and word-truncates text for non-technical readers.
 *
 * **Working:**
 * Replaces `/\be\d{1,4}\b/g` with `'the control'` and `/\bchk-\d+\b/gi` with `'the test check'`, normalizes spaces, and invokes `truncateWords`.
 *
 * @param s - Raw step or checklist text.
 * @param max - Maximum length (default `180`).
 * @returns Sanitized plain-English string.
 */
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

function cleanText(s?: string | null, max = 180): string {
  const normalized = String(s || '')
    .replace(/\be\d{1,4}\b/g, 'the control')
    .replace(/\bchk-\d+\b/gi, 'the test check')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateWords(normalized, max)
}

/**
 * Maps a `TerminationReason` code to a user-friendly explanation sentence.
 *
 * **Working:**
 * Switches on known `TerminationReason` values (`goal_complete`, `budget_*`, `stuck`, `auth_lost`, etc.) with a generic default message.
 *
 * @param reason - Optional termination reason identifier.
 * @returns Plain-English explanation of why the run ended.
 */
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

/**
 * Filters out `'info'`-level findings and removes duplicate browser console resource errors that mirror an already-recorded HTTP status finding.
 *
 * **Working:**
 * 1. Drops entries with `severity === 'info'`.
 * 2. Collects status codes from findings titled `HTTP <status>`.
 * 3. Filters out `Console error: Failed to load resource: ... status of <code>` entries whose status code is already present in `httpCodes`.
 *
 * @param findings - Raw list of findings from the run.
 * @returns Deduplicated actionable findings list.
 */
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

/**
 * Deterministically builds a `RunOverviewSummary` purely from checklist statuses, step trace, termination reason, and findings.
 *
 * **Working:**
 * 1. Partition checklist items into passed, failed, blocked/unresolved, and skipped buckets and derive `verdict` (`passed`, `cancelled`, `error`, `failed`, `partial`, `blocked`).
 * 2. Collect up to 4 plain-English `achieved` bullets from passed checklist items (or passed steps).
 * 3. When passed, returns a positive overview noting any critical background findings count.
 * 4. When non-passed, locates the failing/blocked step and highest-priority direct finding to populate `issue` (`why`, `where`, `how`), `headline`, `plainSummary`, and actionable `nextSteps`.
 *
 * @param input - Full run outcome, scope, steps, and findings.
 * @returns Deterministic `RunOverviewSummary` with `generatedBy: 'fallback'`.
 */
export function buildFallbackRunOverview(input: SummarizeRunInput): RunOverviewSummary {
  const items = input.scope?.items ?? []
  const passedItems = items.filter((i) => i.status === 'passed')
  const failedItems = items.filter((i) => i.status === 'failed')
  const blockedItems = items.filter((i) => i.status === 'blocked' || i.status === 'pending' || i.status === 'in_progress')
  const skippedItems = items.filter((i) => i.status === 'skipped')

  const isCancelled = input.finalStatus === 'cancelled' || input.terminationReason === 'cancelled'
  const isError = input.finalStatus === 'error' || input.terminationReason === 'fatal_error'
  const allChecksPassed =
    items.length > 0
      ? failedItems.length === 0 &&
        blockedItems.length === 0 &&
        skippedItems.length === 0 &&
        passedItems.length > 0
      : input.finalStatus === 'passed'
  const isPassed = !isCancelled && !isError && allChecksPassed

  const verdict: RunOverviewSummary['verdict'] = isPassed
    ? 'passed'
    : isCancelled
      ? 'cancelled'
      : isError
        ? 'error'
        : failedItems.length > 0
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

  if (isPassed) {
    const site = input.websiteName ? ` on ${input.websiteName}` : ''
    const verifiedCount = passedItems.length || input.steps.length
    const criticalCount = dedupeActionableFindings(input.findings).filter(
      (f) => f.severity === 'critical'
    ).length
    const criticalSuffix =
      criticalCount > 0
        ? ` (${criticalCount} critical background error${criticalCount > 1 ? 's' : ''} also logged in Issues.)`
        : ''
    const nextSteps =
      criticalCount > 0
        ? [
            'Review the critical background issue(s) under the Issues tab before shipping.',
            'Re-run this flow once the critical error is fixed to confirm a clean pass.',
          ]
        : ['No blocking issues were found — review tested checks or share this report anytime.']
    return {
      verdict: 'passed',
      goalAchieved: true,
      headline: cleanText(`Goal completed — all ${verifiedCount} check(s) passed${site}.`, 160),
      plainSummary: cleanText(
        `The test ran end-to-end for "${cleanText(input.goal, 140)}" and completed successfully. ${
          passedItems.length > 0
            ? `All ${passedItems.length} planned test check(s) passed.`
            : 'Every executed step met its expected outcome.'
        }${criticalSuffix}`,
        480
      ),
      achieved: achieved.length ? achieved : ['Completed the requested flow successfully.'],
      nextStep:
        criticalCount > 0
          ? 'All test checks passed — review the Issues tab for critical background errors logged during the run.'
          : 'All test checks passed — you can review the step trace or re-run anytime.',
      nextSteps,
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
        `The test performed: ${recentBeforeFail.join(' -> ')}. Then it could not finish cleanly because: ${
          usableItemNote ||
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
    `${
      isPartialOrBlockedOnly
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

/**
 * Generates an AI-authored `RunOverviewSummary` for a completed run, enforcing strict verdict locking and falling back deterministically on error.
 *
 * **Working:**
 * 1. Precomputes `fallback = buildFallbackRunOverview(input)`.
 * 2. Determines `passedRun` strictly from checklist counts (or `finalStatus` if no scope) and formats checklist, step window (up to 24 steps), and direct failure findings (excluding passive init/console/a11y noise).
 * 3. Sends an XML-formatted summary request with `<locked_outcome>` to `provider.generateStructured` under a 20s combined abort timeout.
 * 4. Post-enforces `verdict`, `goalAchieved`, `issue` omission on passed runs, and normalized `nextSteps`, returning `generatedBy: 'ai'`—or `fallback` if generation fails.
 *
 * @param provider - Active LLM provider (`OllamaProvider` or `GeminiProvider`).
 * @param input - Run summary input data.
 * @returns Final `RunOverviewSummary` ready for persistence and UI rendering.
 */
export async function summarizeRun(
  provider: LLMProvider,
  input: SummarizeRunInput
): Promise<RunOverviewSummary> {
  const fallback = buildFallbackRunOverview(input)

  try {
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
    const passedRun =
      !isCancelled &&
      !isError &&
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
      return `${num}. [${s.status}] ${cleanText(act, 120)} => ${cleanText(res, 140)} (${shortPath(s.postUrl || s.preUrl)})`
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

    // Only pass direct step-related findings on failed/blocked runs (never on passed runs, and never passive init/a11y noise)
    const relevantFailureFindings = passedRun
      ? []
      : dedupeActionableFindings(input.findings)
          .filter(
            (f) =>
              f.stepId !== 'init' &&
              f.category !== 'ui_accessibility' &&
              f.category !== 'console_network'
          )
          .slice(0, 5)
          .map((f) => `- [${f.severity}/${f.category}] ${f.title}: ${cleanText(f.detail, 140)}`)

    const lockedDirective = passedRun
      ? `<locked_outcome verdict="passed" goalAchieved="true">All ${passedCount || input.steps.length} planned Test Checks passed. Write a positive headline, plainSummary, and achieved list about what succeeded for the goal. Omit "issue" completely and do NOT mention passive console or audit bugs.</locked_outcome>`
      : `<locked_outcome verdict="${fallback.verdict}" goalAchieved="false">Base "issue" strictly on the failed/blocked checklist item(s) and failing step error(s) below. Do NOT blame unrelated page-load console errors or passive audit bugs.</locked_outcome>`

    const userContent = [
      `<goal>${input.goal}</goal>`,
      input.websiteName ? `<website>${input.websiteName}</website>` : '',
      `<run_outcome status="${passedRun ? 'passed' : input.finalStatus}" terminationReason="${input.terminationReason || ''}" />`,
      lockedDirective,
      formatReadableErrorText(input.terminationDetail)
        ? `<termination_detail>${formatReadableErrorText(input.terminationDetail)}</termination_detail>`
        : '',
      checklistLines.length ? `<checklist>\n${checklistLines.join('\n')}\n</checklist>` : '',
      problemCheckLines.length
        ? `<failed_or_blocked_checks>\n${problemCheckLines.join('\n')}\n</failed_or_blocked_checks>`
        : '',
      stepLines.length ? `<steps>\n${stepLines.join('\n')}\n</steps>` : '',
      relevantFailureFindings.length
        ? `<step_findings>\n${relevantFailureFindings.join('\n')}\n</step_findings>`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n')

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

    return {
      ...res.data,
      verdict: res.data.verdict === 'passed' ? fallback.verdict : res.data.verdict,
      achieved: res.data.achieved ?? [],
      goalAchieved: false,
      issue: res.data.issue || fallback.issue,
      nextSteps: normalizeNextSteps(res.data.nextSteps, fallback.nextSteps),
      generatedBy: 'ai',
    }
  } catch {
    return fallback
  }
}
