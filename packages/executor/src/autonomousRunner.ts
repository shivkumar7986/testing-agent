import path from 'node:path'
import type {
  AgentAction,
  AgentDecision,
  AutonomousConfig,
  Finding,
  TerminationReason,
  TestScope,
} from '@testing-agent/shared'
import {
  decideStep,
  RunMemory,
  type AgentHint,
  type LLMProvider,
} from '@testing-agent/ai'
import {
  launchSession,
  resolveTargetUrl,
  type Policy,
  type RunOptions,
  type SecretVault,
} from './index'
import { submitLoginForm } from './inspect'
import type { StandardCheckResult } from './standardsRunner'
import { act } from './autonomous/act'
import { Budget, type BudgetSnapshot } from './autonomous/budget'
import { runDetectors } from './autonomous/detectors'
import { observe, serializeObservation, type Observation } from './autonomous/observe'
import { ActionPolicy } from './autonomous/policy'
import { attachTelemetry } from './autonomous/telemetry'
import { verifyExpectation, type VerifyOutcome } from './autonomous/verify'

export interface AutonomousStepEvent {
  stepId: string
  index: number
  decision: AgentDecision
  actionSummaries: string[]
  blockedReasons: string[]
  verify: VerifyOutcome
  preUrl: string
  postUrl: string
  screenshotPath?: string
  durationMs: number
}

export interface AutonomousHooks {
  onStep?: (ev: AutonomousStepEvent) => Promise<void> | void
  onChecklist?: (scope: TestScope) => Promise<void> | void
  onFinding?: (finding: Finding) => Promise<void> | void
  onBudget?: (snapshot: BudgetSnapshot) => Promise<void> | void
  onStandardCheck?: (res: StandardCheckResult) => Promise<void> | void
  shouldCancel?: () => Promise<boolean> | boolean
}

export interface AutonomousRunOptions {
  runId: string
  config: AutonomousConfig
  scope: TestScope
  policy: Policy
  vault: SecretVault
  provider: LLMProvider
  model?: string
  startUrl: string
  storageState?: RunOptions['storageState']
  autoAuth?: RunOptions['autoAuth']
  onFrame?: RunOptions['onFrame']
  onSaveStorageState?: RunOptions['onSaveStorageState']
  stepTimeoutMs?: number
  shotDir?: string
}

export interface AutonomousRunResult {
  scope: TestScope
  budget: BudgetSnapshot
  reason: TerminationReason
  videoPath?: string
}

async function maybeAutoLogin(page: import('playwright').Page, autoAuth?: RunOptions['autoAuth']): Promise<boolean> {
  if (!autoAuth) return false
  let currentPath = ''
  let loginPath = ''
  try {
    currentPath = new URL(page.url()).pathname.replace(/\/+$/, '').toLowerCase()
    loginPath = new URL(autoAuth.loginUrl, page.url()).pathname.replace(/\/+$/, '').toLowerCase()
  } catch {
    return false
  }
  // Never mistake an authenticated create/edit/profile form (like /admin/staff/add) for a login page
  if (/\/(add|edit|create|update|profile|change[-_]?password|reset[-_]?password)(\/|$)/i.test(currentPath)) {
    return false
  }
  const hasPassword = await page
    .locator('input[type="password"]:visible')
    .count()
    .catch(() => 0)
  if (hasPassword === 0) return false

  const isExplicitLoginPath =
    currentPath === loginPath || /\/(login|signin|sign-in|auth\/login)$/i.test(currentPath)
  const hasLoginSubmit = await page
    .locator(
      'button:has-text("Sign In"), button:has-text("Log In"), button:has-text("Login"), input[type="submit"][value*="Sign" i], input[type="submit"][value*="Login" i]'
    )
    .count()
    .catch(() => 0)
  if (!isExplicitLoginPath && hasLoginSubmit === 0) return false

  await submitLoginForm(page, autoAuth).catch(() => {})
  return true
}

/**
 * Passive single-page observation used before drafting the autonomous TestScope.
 */
export async function observeForScope(
  policy: Policy,
  startUrl: string,
  opts: {
    storageState?: RunOptions['storageState']
    autoAuth?: RunOptions['autoAuth']
    vault?: SecretVault
    stepTimeoutMs?: number
  } = {}
): Promise<{ url: string; observationText: string; observation: Observation }> {
  const session = await launchSession(policy, {
    storageState: opts.storageState,
    stepTimeoutMs: opts.stepTimeoutMs,
  })
  try {
    const telemetry = attachTelemetry(session.page)
    const target = resolveTargetUrl(startUrl, policy.baseUrl)
    await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 })
    await session.page.waitForTimeout(400)
    if (await maybeAutoLogin(session.page, opts.autoAuth)) {
      await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
      await session.page.waitForTimeout(400)
    }
    const observation = await observe(session.page, telemetry, opts.vault)
    return {
      url: observation.url,
      observationText: serializeObservation(observation),
      observation,
    }
  } finally {
    await session.close({ saveStorageState: false })
  }
}

export async function runAutonomous(
  opts: AutonomousRunOptions,
  hooks: AutonomousHooks = {}
): Promise<AutonomousRunResult> {
  const session = await launchSession(opts.policy, {
    runId: opts.runId,
    storageState: opts.storageState,
    onFrame: opts.onFrame,
    stepTimeoutMs: opts.stepTimeoutMs,
    shotDir: opts.shotDir,
  })

  const origin = new URL(opts.policy.baseUrl).origin
  const actionPolicy = new ActionPolicy(opts.config.safety, opts.scope, origin)
  const budget = new Budget(opts.config.budget)
  const memory = new RunMemory(opts.scope)

  let reason: TerminationReason = 'budget_steps'
  let videoPath: string | undefined

  try {
    const telemetry = attachTelemetry(session.page)
    const target = resolveTargetUrl(opts.startUrl, opts.policy.baseUrl)
    await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 })
    await session.page.waitForTimeout(400)

    if (await maybeAutoLogin(session.page, opts.autoAuth)) {
      await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
      await session.page.waitForTimeout(400)
    }

    await hooks.onChecklist?.(memory.scope)
    await hooks.onBudget?.(budget.snapshot())

    let obs = await observe(session.page, telemetry, opts.vault)
    const seenFindingKeys = new Set<string>()
    const emitUniqueFindings = async (list: Finding[]) => {
      const fresh: Finding[] = []
      for (const f of list) {
        const key = `${f.category}|${f.title}`
        if (seenFindingKeys.has(key)) continue
        seenFindingKeys.add(key)
        fresh.push(f)
      }
      if (fresh.length) {
        memory.recordFindings(fresh)
        for (const f of fresh) await hooks.onFinding?.(f)
      }
    }

    await emitUniqueFindings(runDetectors(obs, 'init'))

    let pendingHints: AgentHint[] = []
    let pendingNotes: string[] = []
    let stepIndex = 0

    while (true) {
      if (await hooks.shouldCancel?.()) {
        reason = 'cancelled'
        break
      }

      const exhausted = budget.exhausted()
      if (exhausted) {
        reason = exhausted
        break
      }

      if (await maybeAutoLogin(session.page, opts.autoAuth)) {
        obs = await observe(session.page, telemetry, opts.vault)
        if (await session.page.locator('input[type="password"]:visible').count().catch(() => 0)) {
          reason = 'auth_lost'
          break
        }
      }

      const stepStart = Date.now()
      const stepId = `step_${String(stepIndex + 1).padStart(3, '0')}`
      const obsText = serializeObservation(obs)

      let llmRes: Awaited<ReturnType<typeof decideStep>>
      try {
        llmRes = await decideStep(opts.provider, {
          goal: opts.config.goal,
          scope: memory.scope,
          observationText: obsText,
          recentSteps: memory.recentSteps,
          findingTitles: memory.findingTitles,
          triedActionsCount: memory.triedActionKeys.size,
          stepsLeft: budget.stepsLeft(),
          msLeft: budget.msLeft(),
          hints: pendingHints,
          notes: pendingNotes,
          model: opts.model,
        })
      } catch (err: any) {
        reason = 'llm_failure'
        await emitUniqueFindings([
          {
            id: `llm-${stepId}`,
            stepId,
            category: 'console_network',
            severity: 'major',
            source: 'detector',
            url: obs.url,
            fingerprint: obs.fingerprint,
            title: 'Agent step decision failed',
            detail: String(err?.message || err).slice(0, 300),
            evidence: {},
          },
        ])
        break
      }

      pendingHints = []
      pendingNotes = []

      if (llmRes.usage) {
        budget.addTokens(llmRes.usage.inputTokens, llmRes.usage.outputTokens)
      }
      budget.addStep()
      stepIndex++

      const decision: AgentDecision = {
        ...llmRes.data,
        itemUpdates: llmRes.data.itemUpdates ?? [],
      }
      memory.applyItemUpdates(decision.itemUpdates)

      const finishAction = decision.actions.find((a) => a.type === 'finish')
      if (finishAction) {
        const post = await observe(session.page, telemetry, opts.vault)
        const verify: VerifyOutcome = {
          verdict: 'met',
          detail: finishAction.type === 'finish' ? finishAction.summary : 'Completed',
          findings: [],
        }
        memory.record(obs.fingerprint, [finishAction], post.fingerprint, verify.verdict, decision, stepId, post.url)
        await hooks.onStep?.({
          stepId,
          index: stepIndex,
          decision,
          actionSummaries: [finishAction.type === 'finish' ? finishAction.summary : 'Finished'],
          blockedReasons: [],
          verify,
          preUrl: obs.url,
          postUrl: post.url,
          durationMs: Date.now() - stepStart,
        })
        await hooks.onChecklist?.(memory.scope)
        await hooks.onBudget?.(budget.snapshot())
        reason = 'goal_complete'
        break
      }

      const executedActions: AgentAction[] = []
      const actionSummaries: string[] = []
      const blockedReasons: string[] = []
      let currentObs = obs
      let mutatedInTurn = false

      for (const action of decision.actions) {
        if (!mutatedInTurn && memory.alreadyTried(currentObs.fingerprint, action)) {
          blockedReasons.push(`Already tried ${action.type} in this state`)
          pendingNotes.push(`Skipped duplicate ${action.type}; choose a different element or approach.`)
          continue
        }

        const verdict = actionPolicy.check(action, currentObs, memory.item(decision.checklistItemId))
        if (verdict.kind === 'block') {
          blockedReasons.push(verdict.reason)
          pendingHints.push('policy_block')
          pendingNotes.push(`Policy blocked ${action.type}: ${verdict.reason}`)
          continue
        }

        let res = await act(
          session.page,
          action,
          currentObs,
          opts.policy.baseUrl,
          opts.vault,
          hooks.onStandardCheck
        )

        if (res.stale) {
          currentObs = await observe(session.page, telemetry, opts.vault)
          res = await act(
            session.page,
            action,
            currentObs,
            opts.policy.baseUrl,
            opts.vault,
            hooks.onStandardCheck
          )
          if (res.stale) {
            pendingHints.push('stale_handle')
            pendingNotes.push(`Handle for ${action.type} became stale; re-read element IDs.`)
          }
        }

        if (res.error) {
          pendingNotes.push(`Action error: ${res.error}. Try another element, value, or mark item blocked/failed and move on.`)
        }
        if (action.type === 'fill' || action.type === 'select' || action.type === 'check') {
          mutatedInTurn = true
        }
        executedActions.push(action)
        actionSummaries.push(res.summary)
      }

      const post = await observe(session.page, telemetry, opts.vault)
      const verify = await verifyExpectation(session.page, decision.expect, obs, post, stepId)

      let screenshotPath: string | undefined
      if (verify.verdict === 'not_met') {
        const shotFile = path.join(session.shotDir, `${stepId}.png`)
        await session.page.screenshot({ path: shotFile, fullPage: false }).catch(() => {})
        screenshotPath = shotFile
      }

      await emitUniqueFindings(verify.findings)

      memory.record(obs.fingerprint, executedActions, post.fingerprint, verify.verdict, decision, stepId, post.url)
      memory.applyItemUpdates(decision.itemUpdates)

      await hooks.onStep?.({
        stepId,
        index: stepIndex,
        decision,
        actionSummaries,
        blockedReasons,
        verify,
        preUrl: obs.url,
        postUrl: post.url,
        screenshotPath,
        durationMs: Date.now() - stepStart,
      })
      await hooks.onChecklist?.(memory.scope)
      await hooks.onBudget?.(budget.snapshot())

      obs = post

      const stall = memory.checkStall()
      if (stall === 'stuck') {
        reason = 'stuck'
        break
      }
      if (stall === 'force_change') {
        pendingHints.push('stuck')
        pendingNotes.push('No state change over recent steps; switch to another checklist item or path.')
      }
    }
  } finally {
    videoPath = await session.close({
      saveStorageState: reason !== 'cancelled',
      onSaveStorageState: opts.onSaveStorageState,
    })
  }

  return {
    scope: memory.scope,
    budget: budget.snapshot(),
    reason,
    videoPath,
  }
}
