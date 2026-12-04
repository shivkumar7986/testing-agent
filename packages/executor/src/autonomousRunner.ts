import crypto from 'node:crypto'
import path from 'node:path'
import type { Page } from 'playwright'
import type {
  AgentAction,
  AgentDecision,
  ApprovalPrompt,
  AutonomousConfig,
  Finding,
  RecordedLocator,
  RecordedStep,
  TerminationReason,
  TestScope,
} from '@testing-agent/shared'
import {
  decideStep,
  FrontierCache,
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
import {
  captureMaskedVisionJpeg,
  observe,
  serializeObservation,
  serializeObservationOrDiff,
  wantsVision,
  type Observation,
} from './autonomous/observe'
import { ActionPolicy } from './autonomous/policy'
import { attachTelemetry } from './autonomous/telemetry'
import { verifyExpectation, type VerifyContext, type VerifyOutcome } from './autonomous/verify'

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
  onApprovalNeeded?: (prompt: ApprovalPrompt) => Promise<boolean>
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
  loginPath?: string
  storageState?: RunOptions['storageState']
  autoAuth?: RunOptions['autoAuth']
  onFrame?: RunOptions['onFrame']
  onSaveStorageState?: RunOptions['onSaveStorageState']
  stepTimeoutMs?: number
  shotDir?: string
  signal?: AbortSignal
}

export interface AutonomousRunResult {
  scope: TestScope
  budget: BudgetSnapshot
  reason: TerminationReason
  recordedSteps: RecordedStep[]
  error?: string
  videoPath?: string
}

async function safeObserve(
  page: import('playwright').Page,
  telemetry: ReturnType<typeof attachTelemetry>,
  vault?: SecretVault
): Promise<Observation> {
  try {
    return await observe(page, telemetry, vault)
  } catch (err: any) {
    const msg = String(err?.message || '')
    if (/execution context was destroyed|cannot find context/i.test(msg)) {
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {})
      await page.waitForTimeout(300)
      return await observe(page, telemetry, vault)
    }
    throw err
  }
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
async function gotoWithFallback(page: Page, target: string, timeoutMs = 30_000): Promise<void> {
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
  } catch (err: any) {
    if (!/timeout/i.test(String(err?.message || err))) throw err
    // Fallback to 'commit' in case a slow third-party script delays domcontentloaded
    await page.goto(target, { waitUntil: 'commit', timeout: 15_000 })
    await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {})
  }
}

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
    recordVideo: false,
  })
  try {
    const telemetry = attachTelemetry(session.page)
    const target = resolveTargetUrl(startUrl, policy.baseUrl)
    await gotoWithFallback(session.page, target, 30_000)
    await session.page.waitForTimeout(400)
    if (await maybeAutoLogin(session.page, opts.autoAuth)) {
      await gotoWithFallback(session.page, target, 30_000).catch(() => {})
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
    recordVideo: opts.config.recordVideo !== false,
  })

  const origin = new URL(opts.policy.baseUrl).origin
  const actionPolicy = new ActionPolicy(opts.config.safety, opts.scope, origin)
  const budget = new Budget(opts.config.budget)
  const memory = new RunMemory(opts.scope)
  const frontier = new FrontierCache()
  const recordedSteps: RecordedStep[] = []
  const runStartedAt = Date.now()

  let reason: TerminationReason = 'budget_steps'
  let llmError: string | undefined
  let videoPath: string | undefined

  try {
    const telemetry = attachTelemetry(session.page)
    const target = resolveTargetUrl(opts.startUrl, opts.policy.baseUrl)
    await gotoWithFallback(session.page, target, 30_000)
    await session.page.waitForTimeout(400)

    if (await maybeAutoLogin(session.page, opts.autoAuth)) {
      await gotoWithFallback(session.page, target, 30_000).catch(() => {})
      await session.page.waitForTimeout(400)
    }

    await hooks.onChecklist?.(memory.scope)
    await hooks.onBudget?.(budget.snapshot())

    if (opts.onFrame) {
      const buf = await session.page.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
      if (buf) opts.onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
    }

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
    let llmFailures = 0
    let finishRejections = 0
    let prevObs: Observation | null = null
    let stepsSinceFull = 0
    let lastVerdict: 'met' | 'not_met' | 'unclear' | undefined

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
        obs = await safeObserve(session.page, telemetry, opts.vault)
        if (await session.page.locator('input[type="password"]:visible').count().catch(() => 0)) {
          reason = 'auth_lost'
          break
        }
      }

      const stepStart = Date.now()
      const stepId = `step_${String(stepIndex + 1).padStart(3, '0')}`
      const cachedFrontier = frontier.update(obs, memory.triedActionKeys, stepIndex)
      if (prevObs && memory.visitedFingerprints.has(obs.fingerprint) && cachedFrontier.untriedElementIds.length > 0) {
        pendingNotes.push(
          `Known state (${cachedFrontier.untriedElementIds.length} untried controls: ${cachedFrontier.untriedElementIds.slice(0, 6).join(', ')}).`
        )
      }

      const serialized = serializeObservationOrDiff(obs, prevObs, stepsSinceFull)
      if (serialized.isFull) {
        stepsSinceFull = 0
      } else {
        stepsSinceFull++
      }

      const useVision = wantsVision(
        opts.config.vision,
        opts.provider.capabilities.vision,
        obs,
        lastVerdict
      )
      const screenshotBase64 = useVision ? await captureMaskedVisionJpeg(session.page) : undefined

      let llmRes: Awaited<ReturnType<typeof decideStep>>
      try {
        llmRes = await decideStep(opts.provider, {
          goal: opts.config.goal,
          scope: memory.scope,
          loginPath: opts.loginPath,
          observationText: serialized.text,
          recentSteps: memory.recentSteps,
          findingTitles: memory.findingTitles,
          triedActionsCount: memory.triedActionKeys.size,
          stepsLeft: budget.stepsLeft(),
          msLeft: budget.msLeft(),
          hints: pendingHints,
          notes: pendingNotes,
          screenshotBase64,
          model: opts.model,
          routing: opts.config.routing,
          signal: opts.signal,
        })
      } catch (err: any) {
        if (opts.signal?.aborted || err?.name === 'AbortError') {
          reason = 'cancelled'
          break
        }
        llmFailures++
        const msg = String(err?.message || err).slice(0, 300)
        pendingNotes.push(
          `Your previous reply was rejected: ${msg.slice(0, 160)}. Reply with valid enum values and at most 16 actions.`
        )
        if (llmFailures >= 3) {
          reason = 'llm_failure'
          llmError = msg
          break
        }
        continue
      }
      llmFailures = 0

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

      const finishAction = decision.actions.find((a) => a.type === 'finish')
      if (finishAction) {
        const pendingSubmitBtn = /regist|signup|sign-up|create|checkout|booking/i.test(obs.pathname)
          ? obs.elements.find(
              (e) =>
                e.state.enabled &&
                (e.role === 'button' || e.role === 'link') &&
                /^(register|confirm|submit|create\s*account|save\s*profile|complete\s*registration|submit\s*form)$/i.test(
                  e.name.trim()
                )
            )
          : undefined

        memory.applyItemUpdates(decision.itemUpdates, pendingNotes)
        if (pendingSubmitBtn && finishRejections < 2 && budget.stepsLeft() > 1) {
          for (const it of memory.scope.items) {
            if (
              it.status === 'passed' &&
              /\b(register|create|submit|sign\s*up)\b/i.test(it.title)
            ) {
              it.status = 'in_progress'
              it.note = undefined
            }
          }
          finishRejections++
          const msg = `finish rejected: "${pendingSubmitBtn.id}: ${pendingSubmitBtn.name}" button is still enabled on ${obs.pathname}. Preview is NOT final registration — click "${pendingSubmitBtn.id}" (${pendingSubmitBtn.name}) now and verify submission succeeds before finishing!`
          pendingNotes.push(msg)
          await hooks.onStep?.({
            stepId,
            index: stepIndex,
            decision,
            actionSummaries: ['Finish rejected — pending final submit'],
            blockedReasons: [msg],
            verify: { verdict: 'not_met', detail: msg, findings: [] },
            preUrl: obs.url,
            postUrl: obs.url,
            durationMs: Date.now() - stepStart,
          })
          await hooks.onChecklist?.(memory.scope)
          await hooks.onBudget?.(budget.snapshot())
          continue
        }
        const open = memory.scope.items.filter(
          (i) => i.status === 'pending' || i.status === 'in_progress'
        )
        if (open.length && finishRejections < 2 && budget.stepsLeft() > 1) {
          finishRejections++
          const msg = `finish rejected: ${open.length} items unresolved (${open.map((i) => i.id).join(', ')}). Test them, or mark each blocked or skipped with a note.`
          pendingNotes.push(msg)
          await hooks.onStep?.({
            stepId,
            index: stepIndex,
            decision,
            actionSummaries: ['Finish rejected — unresolved items'],
            blockedReasons: [msg],
            verify: { verdict: 'not_met', detail: msg, findings: [] },
            preUrl: obs.url,
            postUrl: obs.url,
            durationMs: Date.now() - stepStart,
          })
          await hooks.onChecklist?.(memory.scope)
          await hooks.onBudget?.(budget.snapshot())
          continue
        }
        for (const i of open) {
          i.status = 'blocked'
          i.note = 'not attempted before finish'
        }
        const post = await safeObserve(session.page, telemetry, opts.vault)
        const verify: VerifyOutcome = {
          verdict: 'met',
          detail: finishAction.type === 'finish' ? finishAction.summary : 'Completed',
          findings: [],
        }
        memory.record(
          obs.fingerprint,
          [finishAction],
          post.fingerprint,
          verify.verdict,
          decision,
          stepId,
          post.url,
          opts.config.budget.maxStepsPerItem,
          { skipItemUpdates: true }
        )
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
      const stepCaptures: Array<{
        action: AgentAction
        locator?: RecordedLocator
        framePath?: string[]
        url: string
      }> = []
      const actionSummaries: string[] = []
      const blockedReasons: string[] = []
      const stdFindings: Finding[] = []
      let ranStandardChecksCount = 0
      let submissionCtx: VerifyContext | undefined
      let currentObs = obs
      let mutatedInTurn = false

      for (const action of decision.actions) {
        if (
          action.type === 'upload' &&
          memory.hasUploadedImage &&
          currentObs.dialogs.length === 0 &&
          !currentObs.elements.some((e) => e.role === 'file' || /^add image$/i.test(e.name)) &&
          !currentObs.alerts.some((a) => /upload|profile image|missing/i.test(a))
        ) {
          blockedReasons.push('Profile image already uploaded')
          pendingNotes.push(
            'Image is ALREADY uploaded! Do NOT call upload again — complete remaining sections (Preferred Work Location, Skills, Personal Experience, State, City, etc.) and click Preview/Submit.'
          )
          continue
        }
        if (!mutatedInTurn && memory.alreadyTried(currentObs.fingerprint, action)) {
          const targetId = 'agentId' in action && action.agentId ? action.agentId : ''
          const targetEl = targetId ? currentObs.elements.find((e) => e.id === targetId) : undefined
          const humanTarget =
            targetEl?.name?.trim() ||
            targetEl?.actionHint?.trim() ||
            (action.type === 'navigate' ? action.path : '') ||
            action.type
          const detail =
            action.type === 'navigate'
              ? `${action.type}(${action.path})`
              : targetId
                ? `${action.type}(${targetId})`
                : action.type
          const shortReason =
            action.type === 'click'
              ? `Click "${humanTarget}" skipped — page did not change`
              : action.type === 'fill'
                ? `Fill "${humanTarget}" skipped — already entered`
                : action.type === 'navigate'
                  ? `Open ${action.path} skipped — already on this page`
                  : `${action.type} "${humanTarget}" skipped — no page change`
          blockedReasons.push(shortReason)
          const altIds = cachedFrontier.untriedElementIds.filter((id) => id !== targetId).slice(0, 6)
          pendingNotes.push(
            action.type === 'scroll'
              ? 'Already scrolled repeatedly without new fields. Interact with visible checkboxes, dropdowns, or buttons instead of scrolling.'
              : action.type === 'upload'
                ? 'Already tried upload in this state. Do NOT re-upload — fill Preferred Work Location, Skills, Personal Experience, or click Preview/Submit.'
                : `Skipped duplicate ${detail} (already tried on ${targetId || 'this state'}). Pick a DIFFERENT element${altIds.length ? ` (untried: ${altIds.join(', ')})` : ''} or move to the next checklist item.`
          )
          continue
        }

        const verdict = actionPolicy.check(action, currentObs, memory.item(decision.checklistItemId))
        if (verdict.kind === 'block') {
          blockedReasons.push(verdict.reason)
          pendingHints.push('policy_block')
          pendingNotes.push(`Policy blocked ${action.type}: ${verdict.reason}`)
          continue
        }
        if (verdict.kind === 'needs_approval') {
          const targetEl =
            'agentId' in action && action.agentId
              ? currentObs.elements.find((e) => e.id === action.agentId)
              : undefined
          const approved = hooks.onApprovalNeeded
            ? await hooks.onApprovalNeeded({
                approvalId: crypto.randomUUID(),
                runId: opts.runId,
                action,
                elementLabel: targetEl?.name || targetEl?.actionHint || ('agentId' in action ? String(action.agentId) : action.type),
                reason: verdict.reason,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              })
            : false
          if (!approved) {
            blockedReasons.push(`Approval denied/timed out: ${verdict.reason}`)
            pendingHints.push('policy_block')
            pendingNotes.push(`Skipped destructive ${action.type}: approval denied or timed out.`)
            continue
          }
        }

        const res = await act(
          session.page,
          action,
          currentObs,
          opts.policy.baseUrl,
          opts.vault,
          hooks.onStandardCheck
        )

        if (action.type === 'standardChecks' && (!res.standardChecks || res.standardChecks.length === 0)) {
          pendingNotes.push(
            'standardChecks ran 0 checks on that element — pick the actual form submit button or reveal conditional form fields (e.g. dropdowns/checkboxes) first.'
          )
        }

        if (res.standardChecks?.length) {
          ranStandardChecksCount = res.standardChecks.length
          for (const chk of res.standardChecks) {
            if (chk.status === 'failed') {
              stdFindings.push({
                id: crypto.randomUUID(),
                category: 'form_validation',
                severity: 'major',
                title: `Form validation failed: ${chk.ruleName}`.slice(0, 160),
                detail: chk.error || `${chk.ruleName} validation did not behave as expected`,
                source: 'detector',
                stepId,
                checklistItemId: decision.checklistItemId,
                url: currentObs.url,
                fingerprint: currentObs.fingerprint,
                evidence: {},
              })
            }
          }
        }

        if (res.stale) {
          pendingHints.push('stale_handle')
          pendingNotes.push(`Handle for ${action.type} became stale; re-observe and pick the fresh element ID.`)
          actionSummaries.push(res.summary)
          break
        }

        if (res.error) {
          if (/DISABLED|blocked/i.test(res.error)) {
            memory.triedActionKeys.add(memory.actionKey(currentObs.fingerprint, action))
          }
          pendingNotes.push(`Action error: ${res.error}. Try another element, value, or mark item blocked/failed and move on.`)
        } else {
          if (action.type === 'fill' || action.type === 'select' || action.type === 'check' || action.type === 'upload') {
            mutatedInTurn = true
            // Form values changed: allow re-clicking submit/next buttons on this page state
            const clickPrefix = `${currentObs.fingerprint}|click|`
            for (const key of Array.from(memory.triedActionKeys)) {
              if (key.startsWith(clickPrefix)) {
                memory.triedActionKeys.delete(key)
              }
            }
          }
          if (action.type === 'upload') {
            memory.hasUploadedImage = true
          }
          if (res.isSubmission) {
            const clickedEl =
              'agentId' in action && action.agentId
                ? currentObs.elements.find((e) => e.id === action.agentId)
                : undefined
            submissionCtx = {
              isSubmission: true,
              sawLoader: res.sawLoader,
              stillLoading: res.stillLoading,
              waitedMs: res.waitedMs,
              submitLabel: clickedEl?.name || 'Submit',
            }
          }
          executedActions.push(action)
          stepCaptures.push({
            action,
            locator: res.locator,
            framePath: res.framePath,
            url: currentObs.url,
          })
        }
        actionSummaries.push(res.summary)
      }

      const post = await safeObserve(session.page, telemetry, opts.vault)
      const resetNavAction = executedActions.some(
        (a) =>
          a.type === 'navigate' ||
          a.type === 'goBack' ||
          (a.type === 'click' &&
            /\b(join as pro|reset|home)\b/i.test(obs.elements.find((e) => e.id === a.agentId)?.name || ''))
      )
      if (post.pathname !== obs.pathname || resetNavAction) {
        memory.hasUploadedImage = false
      }
      const verify = await verifyExpectation(session.page, decision.expect, obs, post, stepId, submissionCtx)
      if (submissionCtx?.isSubmission) {
        if (verify.verdict === 'met') {
          pendingNotes.push(
            `Final submission ("${submissionCtx.submitLabel}") completed (${verify.detail}). Mark the current checklist item "passed" NOW with a clear summary note and call finish if all items are settled — do NOT restart the form.`
          )
        } else if (submissionCtx.stillLoading || verify.findings.some((f) => f.source === 'verifier')) {
          pendingNotes.push(
            `Submission issue detected and logged (${verify.detail}). Do NOT restart the form by clicking navigation links like "JOIN AS PRO". Fix a missing field only if immediately clear on this screen; otherwise mark this checklist item "failed" with the bug explanation and call finish.`
          )
        }
      }
      if (ranStandardChecksCount > 0) {
        memory.hasRanValidationChecks = true
        if (stdFindings.length === 0 && decision.expect.kind === 'validation_error') {
          verify.verdict = 'met'
          verify.detail = `Form standard validation checks passed (${ranStandardChecksCount}/${ranStandardChecksCount})`
          pendingNotes.push(
            `standardChecks passed (${ranStandardChecksCount}/${ranStandardChecksCount}). Mark the validation checklist item "passed" NOW and immediately proceed to filling and submitting the form.`
          )
        } else if (stdFindings.length > 0) {
          pendingNotes.push(
            `standardChecks finished (${ranStandardChecksCount} checks run, ${stdFindings.length} validation failure(s) logged). Mark the validation checklist item failed (with note) and proceed to the next checklist item — do not repeat standardChecks.`
          )
        }
      } else if (decision.expect.kind === 'validation_error' && verify.verdict === 'met') {
        memory.hasRanValidationChecks = true
      }
      if (executedActions.length === 0 && verify.verdict === 'met') {
        verify.verdict = 'not_met'
        verify.detail = actionSummaries.join('; ') || blockedReasons.join('; ') || 'No action executed'
      }
      if (
        verify.verdict === 'not_met' &&
        (actionSummaries.some((s) => /disabled|blocked/i.test(s)) || verify.detail.startsWith('URL stayed at'))
      ) {
        const pageErrors = Array.from(
          new Set([
            ...post.alerts,
            ...verify.findings.filter((f) => f.severity !== 'info').map((f) => f.detail),
          ])
        ).slice(0, 5)
        const emptyControls = post.elements
          .filter(
            (e) =>
              e.state.enabled &&
              ((e.role === 'textbox' && !e.state.value) ||
                (e.role === 'combobox' && (!e.state.value || /^select\b/i.test(e.state.value))))
          )
          .map((e) => `${e.id}:"${e.name}"`)
          .slice(0, 8)
        if (pageErrors.length || emptyControls.length) {
          pendingNotes.push(
            `Form blocked submission.${
              pageErrors.length ? ` Page validation errors: [${pageErrors.join(' | ')}].` : ''
            }${
              emptyControls.length
                ? ` Empty/unselected fields still remaining: [${emptyControls.join(', ')}]. Fill ALL of them (even without *) before clicking Preview/Submit!`
                : ''
            }`
          )
        }
      }
      lastVerdict = verify.verdict

      for (const cap of stepCaptures) {
        recordedSteps.push({
          stepId,
          url: cap.url,
          framePath: cap.framePath ?? [],
          action: cap.action,
          locator: cap.locator,
          expect: decision.expect,
          verdict: verify.verdict,
          mutating:
            cap.action.type === 'click' ||
            cap.action.type === 'fill' ||
            cap.action.type === 'select' ||
            cap.action.type === 'check',
          videoOffsetMs: Math.max(0, Date.now() - runStartedAt),
        })
      }

      let screenshotPath: string | undefined
      if (verify.verdict === 'not_met') {
        const shotFile = path.join(session.shotDir, `${stepId}.png`)
        await session.page.screenshot({ path: shotFile, fullPage: false }).catch(() => {})
        screenshotPath = shotFile
      }

      await emitUniqueFindings([...stdFindings, ...verify.findings])

      memory.record(
        obs.fingerprint,
        executedActions,
        post.fingerprint,
        verify.verdict,
        decision,
        stepId,
        post.url,
        opts.config.budget.maxStepsPerItem,
        { rejectionNotes: pendingNotes }
      )
      if (executedActions.length === 0 && blockedReasons.length > 0) {
        memory.note(blockedReasons.join('; '))
      }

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

      prevObs = obs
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
    recordedSteps,
    ...(llmError ? { error: llmError } : {}),
    videoPath,
  }
}
