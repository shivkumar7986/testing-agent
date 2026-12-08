import {
  RunOverviewSummary,
  type ModelRoutingConfig,
  type TestScope,
} from '@testing-agent/shared'
import type { LLMProvider } from '../index'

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

export interface SummarizeRunFindingInput {
  category: string
  severity: string
  title: string
  detail: string
}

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
}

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
  "generatedBy": "ai"
}

Rules:
1. Use simple, everyday English. NEVER mention internal IDs like e12, chk-2, DOM fingerprints, Zod, or Playwright internals.
2. If the run PASSED (goalAchieved=true): omit "issue" (leave undefined), and list 2-4 concrete things the test verified in "achieved".
3. If the run FAILED / BLOCKED / PARTIAL / ERROR (goalAchieved=false): ALWAYS include "issue" with clear "why", "where", and "how". Still include any steps that succeeded in "achieved".
4. Distinguish clearly between a real website bug (e.g. broken button, 500 error, missing validation, login failure) vs a blocked/skipped flow (e.g. validation skipped, account/auth required, budget reached).
5. Keep every sentence short, direct, and honest — NEVER claim all checks passed or goalAchieved=true if any checklist item is skipped, blocked, failed, or pending.`

function shortPath(rawUrl?: string): string {
  if (!rawUrl) return 'the target page'
  try {
    const u = new URL(rawUrl)
    return u.pathname + (u.search ? u.search.slice(0, 40) : '')
  } catch {
    return rawUrl.slice(0, 80)
  }
}

function truncateWords(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, Math.max(1, max - 3))
  const lastSpace = cut.lastIndexOf(' ')
  const cleanCut = lastSpace > max * 0.55 ? cut.slice(0, lastSpace) : cut
  return `${cleanCut.replace(/[,;:\-–—\s]+$/, '')}...`
}

function cleanText(s?: string | null, max = 180): string {
  const normalized = String(s || '')
    .replace(/\be\d{1,4}\b/g, 'the control')
    .replace(/\bchk-\d+\b/gi, 'the test check')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateWords(normalized, max)
}

function reasonToPlainText(reason?: string | null): string {
  switch (reason) {
    case 'goal_complete':
      return 'All test checks finished.'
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

export function buildFallbackRunOverview(input: SummarizeRunInput): RunOverviewSummary {
  const items = input.scope?.items ?? []
  const passedItems = items.filter((i) => i.status === 'passed')
  const failedItems = items.filter((i) => i.status === 'failed')
  const blockedItems = items.filter((i) => i.status === 'blocked' || i.status === 'pending' || i.status === 'in_progress')
  const skippedItems = items.filter((i) => i.status === 'skipped')
  const actionableBugs = dedupeActionableFindings(input.findings)
  const realBugs = actionableBugs.filter((f) => f.severity === 'critical' || f.severity === 'major')

  const isPassed = input.finalStatus === 'passed' && skippedItems.length === 0
  const isCancelled = input.finalStatus === 'cancelled' || input.terminationReason === 'cancelled'
  const isError = input.finalStatus === 'error' || input.terminationReason === 'fatal_error'

  const verdict: RunOverviewSummary['verdict'] = isPassed
    ? 'passed'
    : isCancelled
      ? 'cancelled'
      : isError
        ? 'error'
        : failedItems.length > 0 || realBugs.length > 0
          ? 'failed'
          : passedItems.length > 0 && (blockedItems.length > 0 || skippedItems.length > 0)
            ? 'partial'
            : 'blocked'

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
    return {
      verdict: 'passed',
      goalAchieved: true,
      headline: cleanText(`Goal completed — all ${verifiedCount} check(s) passed${site}.`, 160),
      plainSummary: cleanText(
        `The test ran end-to-end for "${cleanText(input.goal, 140)}" with no blocking errors. ${
          passedItems.length > 0
            ? `All ${passedItems.length} planned test check(s) were verified successfully.`
            : 'Every executed step met its expected outcome.'
        }`,
        480
      ),
      achieved: achieved.length ? achieved : ['Completed the requested flow without critical errors.'],
      nextStep: 'No action needed — you can export this run as a reusable regression test plan.',
      generatedBy: 'fallback',
    }
  }

  const firstProblemItem = failedItems[0] || blockedItems[0] || skippedItems[0]
  let lastFailedIdx = -1
  for (let i = input.steps.length - 1; i >= 0; i--) {
    if (input.steps[i].status === 'failed') {
      lastFailedIdx = i
      break
    }
  }
  const lastFailedStep = lastFailedIdx >= 0 ? input.steps[lastFailedIdx] : undefined
  const lastStep = input.steps[input.steps.length - 1]
  const rankedBugs = [...actionableBugs].sort((a, b) => {
    const ca = CAT_PRIORITY[a.category] ?? 2
    const cb = CAT_PRIORITY[b.category] ?? 2
    if (ca !== cb) return ca - cb
    return (SEV_PRIORITY[a.severity] ?? 9) - (SEV_PRIORITY[b.severity] ?? 9)
  })
  const topBug = rankedBugs[0]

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

  const why = cleanText(
    input.terminationDetail ||
      (isStuckOrBudget
        ? lastFailedStep?.blockedReasons?.[0] || reasonToPlainText(input.terminationReason)
        : undefined) ||
      usableItemNote ||
      (firstProblemItem?.status === 'skipped'
        ? `"${firstProblemItem.title}" was skipped without verification.`
        : undefined) ||
      lastFailedStep?.blockedReasons?.[0] ||
      lastFailedStep?.errorMessage ||
      topBug?.title ||
      lastFailedStep?.detail ||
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
          lastFailedStep?.blockedReasons?.[0] ||
          lastFailedStep?.errorMessage ||
          lastFailedStep?.detail ||
          why
        }`,
        380
      )
    : cleanText(reasonToPlainText(input.terminationReason), 380)

  const statusVerb =
    firstProblemItem?.status === 'blocked'
      ? 'was blocked'
      : firstProblemItem?.status === 'skipped'
        ? 'was skipped'
        : 'failed'

  const headline = cleanText(
    isCancelled
      ? 'Test run was stopped before completing the goal.'
      : isError
        ? `Test run stopped due to an error: ${cleanText(why, 100)}`
        : firstProblemItem
          ? `Goal not fully verified — ${cleanText(firstProblemItem.title, 90)} ${statusVerb}.`
          : 'Goal not completed — the test ran into a blocking issue.',
    160
  )

  const plainSummary = cleanText(
    `${
      passedItems.length > 0
        ? `${passedItems.length} of ${items.length} check(s) passed, but not every required check was verified.`
        : 'The test could not complete the requested goal.'
    } ${why}${actionableBugs.length > 0 ? ` (${actionableBugs.length} bug${actionableBugs.length > 1 ? 's' : ''} also detected.)` : ''}`,
    480
  )

  const problemIsFailedOrBlocked =
    firstProblemItem?.status === 'failed' || firstProblemItem?.status === 'blocked'
  const nextStep = isCancelled
    ? 'Re-run the test when ready to get a complete result.'
    : problemIsFailedOrBlocked && (!topBug || topBug.category === 'console_network')
      ? `Inspect "${cleanText(firstProblemItem.title, 70)}" on ${shortPath(whereUrl)} under Test Cases${
          actionableBugs.length > 0
            ? ` (and review ${actionableBugs.length} reported bug${actionableBugs.length > 1 ? 's' : ''} in the Bugs tab)`
            : ''
        }, then re-run.`
      : topBug
        ? `Review the reported bug (${cleanText(topBug.title, 90)}) in the Bugs tab, fix it, and re-run.`
        : `Inspect "${cleanText(firstProblemItem?.title || 'the incomplete check', 70)}" on ${shortPath(whereUrl)} under Test Cases and re-run.`

  return {
    verdict,
    goalAchieved: false,
    headline,
    plainSummary,
    achieved,
    issue: { why, where, how },
    nextStep,
    generatedBy: 'fallback',
  }
}

export async function summarizeRun(
  provider: LLMProvider,
  input: SummarizeRunInput
): Promise<RunOverviewSummary> {
  const fallback = buildFallbackRunOverview(input)

  try {
    const checklistLines = (input.scope?.items ?? []).map(
      (i) => `- [${i.status}] ${i.title}${i.note ? ` — ${i.note}` : ''}`
    )
    const stepLines = input.steps.slice(0, 20).map((s, idx) => {
      const act = s.actions?.length
        ? s.actions.join('; ')
        : s.blockedReasons?.[0] || s.checkPerformed || s.thought || ''
      const res = s.detail || s.errorMessage || s.status
      return `${idx + 1}. [${s.status}] ${cleanText(act, 120)} => ${cleanText(res, 140)} (${shortPath(s.postUrl || s.preUrl)})`
    })
    const findingLines = dedupeActionableFindings(input.findings)
      .slice(0, 8)
      .map((f) => `- [${f.severity}/${f.category}] ${f.title}: ${cleanText(f.detail, 140)}`)

    const userContent = [
      `<goal>${input.goal}</goal>`,
      input.websiteName ? `<website>${input.websiteName}</website>` : '',
      `<run_outcome status="${input.finalStatus}" terminationReason="${input.terminationReason || ''}" />`,
      input.terminationDetail ? `<termination_detail>${input.terminationDetail}</termination_detail>` : '',
      checklistLines.length ? `<checklist>\n${checklistLines.join('\n')}\n</checklist>` : '',
      stepLines.length ? `<steps>\n${stepLines.join('\n')}\n</steps>` : '',
      findingLines.length ? `<bugs>\n${findingLines.join('\n')}\n</bugs>` : '',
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
    })

    const hasIncompleteItems = (input.scope?.items ?? []).some((i) => i.status !== 'passed')
    const passedRun = input.finalStatus === 'passed' && !hasIncompleteItems

    return {
      ...res.data,
      verdict: passedRun ? res.data.verdict : res.data.verdict === 'passed' ? fallback.verdict : res.data.verdict,
      achieved: res.data.achieved ?? [],
      goalAchieved: passedRun ? res.data.goalAchieved : false,
      ...(!passedRun && !res.data.issue && fallback.issue ? { issue: fallback.issue } : {}),
      generatedBy: 'ai',
    }
  } catch {
    return fallback
  }
}
