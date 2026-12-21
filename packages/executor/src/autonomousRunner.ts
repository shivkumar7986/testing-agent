// Main autonomous QA run loop (Observe -> Decide -> Act -> Verify) and pre-scope browser session opener.
// Edit this file when changing top-level run lifecycle orchestration, session setup, or teardown/usage wiring.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Page } from 'playwright'
import type {
  AgentAction,
  AgentDecision,
  Finding,
  RecordedStep,
  RunUsageSummary,
  SiteInfoSummary,
  TerminationReason,
} from '@testing-agent/shared'
import {
  buildContainerSig,
  decideStep,
  FrontierCache,
  inferItemKind,
  RunMemory,
  type AgentHint,
} from '@testing-agent/ai'
import {
  launchSession,
  resolveTargetUrl,
  type Policy,
  type RunOptions,
  type SecretVault,
} from './index'
import { act, extractConfirmationSnapshot } from './autonomous/act'
import {
  AuthController,
  attemptAutoLoginOnce,
  isLoginPromptVisible,
  isOtpPromptVisible,
  isRegistrationPromptVisible,
} from './autonomous/authController'
import { Budget } from './autonomous/budget'
import { runDetectors } from './autonomous/detectors'
import { compressTurnHistory } from './autonomous/historyCompress'
import {
  collectFeedbackEvents,
  formatCapturedFeedbackSummary,
  startFeedbackCollector,
  type CapturedFeedbackEvent,
} from './autonomous/feedbackCollector'
import {
  captureMaskedVisionJpeg,
  captureViewportVisionJpeg,
  observe,
  serializeObservation,
  type Observation,
} from './autonomous/observe'
import { ActionPolicy } from './autonomous/policy'
import {
  classifyRole,
  classifyView,
  getViewHash,
  makePassGate,
  sessionFingerprint,
  toProofActionType,
} from './autonomous/proofGate'
import {
  didTurnTransitionView,
  recordVisionAttached,
  shouldAttachPlannerVision,
  shouldAttachVision,
  type VisionMode,
} from './autonomous/visionTrigger'
import { attachTelemetry, type TelemetryCollector } from './autonomous/telemetry'
import {
  buildSiteInfoSummary,
  capturePageSiteSignals,
  captureSafeCookieFlags,
  mergeSiteTelemetry,
  type PageSiteSignals,
} from './autonomous/siteInfo'
import { createUsageTracker } from './autonomous/usageTracker'
import {
  collectFeedback,
  verifyExpectation,
  type PageFeedback,
  type VerifyContext,
  type VerifyOutcome,
} from './autonomous/verify'
import {
  createRunnerLoopState,
  createTurnActionState,
  type AutonomousHooks,
  type AutonomousRunOptions,
  type AutonomousRunResult,
  type LaunchedSession,
} from './runner/types'
import {
  buildGhostOverlayFinding,
  buildModelFindings,
  buildRecordedStep,
  clearUploadTriedKeys,
  filterPrematureRegistrationFindings,
  gotoWithFallback,
  normalizeRoutePath,
  normOrigin,
  PREMATURE_REG_SUBMIT_NUDGE,
  resolveNavigationPath,
  safeObserve,
  summarizePlannedActions,
  unlockCredentialRetryKeys,
} from './runner/helpers'
import {
  applyAuthPrerequisitePostRecord,
  planAuthPrerequisiteGuard,
  syncPendingPrimaryWorkflowAfterAuth,
} from './runner/authPrerequisiteGuard'
import {
  applyPreActionGuardrails,
  buildMinWordCountHint,
  checkAntiBotChallenge,
  checkPreSubmitRequiredInvariant,
  ensurePreviewScreenPinnedNote,
  handleStallBreaker,
  hasRemainingEmptySections,
  maybePushFinalSubmitNote,
  maybePushValidationReminder,
  retargetPostLoginAuthItem,
  stripOrRedirectRedundantEmailRefill,
  syncPreviewScreenState,
} from './runner/guardrails'
import {
  canTriggerZeroStepScrollFallback,
  findOpenContentOrLayoutItem,
  hasPageBlockingOutageOrChallenge,
  hasServerErrorFailedItem,
  reconcileFinishRequest,
  reconcileHonestItemStatuses,
  reconcilePostRegLoginConfirmation,
} from './runner/reconcile'
import {
  evaluateRegSubmitNeedsLoginVerify,
  handleActionFailure,
  handleDuplicatePublicEmailRetry,
  handlePostUploadState,
  handleRegistrationCredentialErrorRecovery,
  recordStandardChecksOutcome,
  recordSuccessfulActionEffects,
  recoverBlockedNavigationItems,
} from './runner/stepRecovery'

// --- Public Re-Exports ---

export type {
  AutonomousHooks,
  AutonomousPointerEvent,
  AutonomousRunOptions,
  AutonomousRunResult,
  AutonomousStepEvent,
  AutonomousThoughtEvent,
  LaunchedSession,
} from './runner/types'
export { hasNonAuthPrimaryGoal, isAuthPrerequisiteSubmitStep } from './runner/authPrerequisiteGuard'
export {
  buildGhostOverlayFinding,
  filterPrematureRegistrationFindings,
  PREMATURE_REG_SUBMIT_NUDGE,
  resolveNavigationPath,
} from './runner/helpers'
export {
  buildMinWordCountHint,
  checkPreSubmitRequiredInvariant,
  checkPreviewPrematureAuthGuard,
  didClickPreviewExitControl,
  ensurePreviewScreenPinnedNote,
  findPreviewFinalSubmitCta,
  PRE_SUBMIT_BLOCK_CAP_PER_FORM,
  PREVIEW_AUTH_BLOCK_CAP,
  syncPreviewScreenState,
  type PreSubmitInvariantResult,
  type PreviewPrematureAuthResult,
} from './runner/guardrails'

// --- Runner Scroll & Error Helpers ---

/** Records or clears main-document HTTP 5xx outage state from drained page telemetry. */
function syncDocumentServerError(
  obs: Observation,
  prevPath: string | undefined,
  state: ReturnType<typeof createRunnerLoopState>
): void {
  const docErr = obs.telemetry.failedRequests.find(
    (r) => r.resourceType === 'document' && r.sameOrigin !== false && r.status >= 500
  )
  const currentPath = normalizeRoutePath(obs.url, obs.url)
  if (docErr) {
    state.documentServerError = {
      method: docErr.method,
      url: docErr.url,
      path: currentPath,
      status: docErr.status,
    }
    return
  }
  if (prevPath !== undefined && currentPath !== prevPath) {
    state.documentServerError = undefined
  }
}

/** Executes one bounded `scroll` down inspection step into `turn` when 0 steps ran on a healthy page. */
async function performScrollFallbackIntoTurn(opts: {
  page: Page
  telemetry: TelemetryCollector
  obs: Observation
  baseUrl: string
  vault: SecretVault
  memory: RunMemory
  state: ReturnType<typeof createRunnerLoopState>
  turn: ReturnType<typeof createTurnActionState>
  pendingNotes: string[]
  onPointer?: AutonomousHooks['onPointer']
  onFrame?: RunOptions['onFrame']
}): Promise<AgentDecision | null> {
  const { page, telemetry, obs, baseUrl, vault, memory, state, turn, pendingNotes, onPointer, onFrame } = opts
  const targetItem = findOpenContentOrLayoutItem(memory.scope)
  if (!targetItem) return null

  state.autoScrollFallbackUsed = true
  const scrollAction: AgentAction = { type: 'scroll', direction: 'down' }
  if (!turn.preActionDrained) {
    telemetry.drain()
    turn.preActionDrained = true
  }
  if (!turn.feedbackPreSnapshot) {
    turn.feedbackPreSnapshot = await startFeedbackCollector(page, { reset: true })
    turn.feedbackCollectorPage = page
  }

  const startedAt = Date.now()
  const res = await act(page, scrollAction, obs, baseUrl, vault, undefined, {
    onPointer,
    onFrame,
  })
  const endedAt = Date.now()
  if (res.error || res.stale) return null

  turn.executedActions.push(scrollAction)
  turn.stepCaptures.push({ action: scrollAction, url: obs.url })
  turn.actionSummaries.push(res.summary)
  turn.lastActionStartedAt = startedAt
  turn.lastActionEndedAt = endedAt
  turn.lastActionSettled = Boolean(res.alreadySettled)
  pendingNotes.push(
    'Executed bounded scroll down inspection and captured below-the-fold DOM/screenshot. Review the updated observation, mark verified read-only content/layout items "passed", test any remaining interactive controls (search/filter/navigation/forms), and then call "finish".'
  )
  return {
    thought: 'Scroll down to inspect below-the-fold content and capture screenshot.',
    checklistItemId: targetItem.id,
    actions: [scrollAction],
    expect: { kind: 'state_toggles' },
    itemUpdates: [],
    reportedIssues: [],
  }
}

// --- Main Flow ---

/** Launches a guarded session, navigates to `startUrl`, runs optional auto-login, and captures the initial `Observation` for scope drafting. */
export async function openSessionForScope(
  policy: Policy,
  startUrl: string,
  opts: {
    runId?: string
    storageState?: RunOptions['storageState']
    autoAuth?: RunOptions['autoAuth']
    vault?: SecretVault
    stepTimeoutMs?: number
    shotDir?: string
    recordVideo?: boolean
    viewport?: 'desktop' | 'tablet' | 'mobile'
    onFrame?: RunOptions['onFrame']
    vision?: VisionMode
    providerHasVision?: boolean
  } = {}
): Promise<{
  session: LaunchedSession
  telemetry: ReturnType<typeof attachTelemetry>
  url: string
  observationText: string
  observation: Observation
  autoLoggedIn?: boolean
  initialScreenshotBase64?: string
}> {
  const session = await launchSession(policy, {
    runId: opts.runId,
    storageState: opts.storageState,
    onFrame: opts.onFrame,
    stepTimeoutMs: opts.stepTimeoutMs,
    shotDir: opts.shotDir,
    recordVideo: opts.recordVideo ?? false,
    viewport: opts.viewport,
  })
  try {
    const telemetry = attachTelemetry(session.page, new URL(policy.baseUrl).origin)
    const target = resolveTargetUrl(startUrl, policy.baseUrl)
    await gotoWithFallback(session.page, target, 30_000)
    await session.page.waitForTimeout(400)
    const autoRes = await attemptAutoLoginOnce(session.page, opts.autoAuth)
    const autoLoggedIn = autoRes.loggedIn
    if (autoLoggedIn) {
      telemetry.requestMainDocRefresh()
      await gotoWithFallback(session.page, target, 30_000).catch(() => {})
      await session.page.waitForTimeout(400)
    }
    const observation = await observe(session.page, telemetry, opts.vault)
    const initialScreenshotBase64 = shouldAttachPlannerVision(
      opts.vision ?? 'on_demand',
      opts.providerHasVision ?? true
    )
      ? (await captureViewportVisionJpeg(session.page, { annotateSom: false })) ?? undefined
      : undefined
    return {
      session,
      telemetry,
      url: observation.url,
      observationText: serializeObservation(observation),
      observation,
      autoLoggedIn,
      ...(initialScreenshotBase64 ? { initialScreenshotBase64 } : {}),
    }
  } catch (err) {
    await session.close({ saveStorageState: false }).catch(() => {})
    throw err
  }
}

/** Executes the full autonomous QA loop from initial browser observation through verification and teardown. */
export async function runAutonomous(
  opts: AutonomousRunOptions,
  hooks: AutonomousHooks = {}
): Promise<AutonomousRunResult> {
  // 1. Session & state setup (policy, budget, memory, auth, telemetry, popup listener)
  const session = opts.preparedSession
    ? opts.preparedSession.session
    : await launchSession(opts.policy, {
        runId: opts.runId,
        storageState: opts.storageState,
        onFrame: opts.onFrame,
        stepTimeoutMs: opts.stepTimeoutMs,
        shotDir: opts.shotDir,
        recordVideo: opts.config.recordVideo !== false,
        viewport: opts.config.viewport,
      })

  const origin = new URL(opts.policy.baseUrl).origin
  const state = createRunnerLoopState()
  const actionPolicy = new ActionPolicy(
    opts.config.safety,
    opts.scope,
    origin,
    opts.loginPath,
    opts.config.formValidation,
    {
      websiteEnvironment: opts.websiteEnvironment,
      getCreatedRecordHints: () => Array.from(state.createdRecordHints),
      hasCreatedRecordInRun: () => state.hasCreatedRecordInRun,
      didLastDeleteTargetCreatedRecord: () => state.lastDeleteTargetedCreatedRecord,
    }
  )
  const budget = new Budget(opts.config.budget)
  const memory = new RunMemory(opts.scope)
  const frontier = new FrontierCache()
  const recordedSteps: RecordedStep[] = []
  const runStartedAt = Date.now()

  let reason: TerminationReason = 'budget_steps'
  let llmError: string | undefined
  let videoPath: string | undefined
  let siteInfo: SiteInfoSummary | undefined
  // Collect per-run AI token usage across every step (reuses caller tracker if provided)
  const usageTracker = opts.usageTracker ?? createUsageTracker()
  let usage: RunUsageSummary | undefined
  let activePage: Page = session.page
  let activeTelemetry: ReturnType<typeof attachTelemetry>
  const allTelemetries: TelemetryCollector[] = []
  const siteSignalsList: PageSiteSignals[] = []
  const runBrokenImages = new Set<string>()
  let capturedPostAuthSiteSignals = false

  const registerTelemetry = (t: TelemetryCollector) => {
    if (!allTelemetries.includes(t)) allTelemetries.push(t)
  }
  const recordBrokenImages = (observation?: Observation | null) => {
    try {
      for (const img of observation?.brokenImages ?? []) {
        if (img?.src) runBrokenImages.add(img.src)
      }
    } catch {
      // non-blocking
    }
  }
  const recordSiteSignals = async (page: Page) => {
    try {
      if (siteSignalsList.length >= 6) return
      const snap = await capturePageSiteSignals(page)
      if (snap) siteSignalsList.push(snap)
    } catch {
      // non-blocking
    }
  }

  const normBaseOrigin = normOrigin(origin)
  const allowedOriginHosts = new Set(
    opts.policy.allowedHosts.map((h) =>
      h.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()
    )
  )
  const onNewPage = async (newPage: Page) => {
    try {
      await newPage.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {})
      if (newPage.url() === 'about:blank') {
        await newPage.waitForTimeout(600).catch(() => {})
      }
      const rawUrl = newPage.url()
      let allowed = false
      if (rawUrl && rawUrl !== 'about:blank') {
        try {
          const parsed = new URL(rawUrl)
          const normNewOrigin = normOrigin(rawUrl)
          const normHost = parsed.host
            .replace(/^www\./i, '')
            .replace(/^127\.0\.0\.1/, 'localhost')
            .toLowerCase()
          allowed = normNewOrigin === normBaseOrigin || allowedOriginHosts.has(normHost)
        } catch {
          allowed = false
        }
      }
      if (allowed) {
        newPage.setDefaultTimeout(session.stepTimeout)
        activePage = newPage
        activeTelemetry = attachTelemetry(newPage, origin)
        registerTelemetry(activeTelemetry)
      } else {
        await newPage.close().catch(() => {})
      }
    } catch {
      // ignore transient popup closing errors
    }
  }
  session.context.on('page', onNewPage)

  const isCompleteProfileGoal =
    /\b(complete|better|improve|fill\s+out\s+(?:the\s+)?profile|all\s+sections)\b/i.test(
      opts.config.goal
    )
  const isRegistrationGoal = /\b(regist\w*|sign[\s-]*up|create\s+(?:an?\s+)?account|join)\b/i.test(
    opts.config.goal
  )
  const effectiveStartPath =
    opts.scope.startPath && opts.scope.startPath.includes('?')
      ? opts.scope.startPath
      : opts.startUrl

  let latestObs: Observation | undefined
  const saveStorageStateNow = async () => {
    if (!opts.onSaveStorageState) return
    const st = await activePage.context().storageState().catch(() => undefined)
    if (st) await opts.onSaveStorageState(st)
  }
  const syncVerifiedStorageState = async () => {
    if (auth.isVerifiedAuthenticated) {
      if (!state.lastSavedVerifiedAuth) {
        state.lastSavedVerifiedAuth = true
        await saveStorageStateNow()
      }
    } else {
      state.lastSavedVerifiedAuth = false
    }
  }

  const authHooks: AutonomousHooks = {
    ...hooks,
    onLoginVerified: async () => {
      try {
        for (const t of allTelemetries) t.requestMainDocRefresh()
      } catch {
        // non-blocking
      }
      await hooks.onLoginVerified?.()
      state.lastSavedVerifiedAuth = true
      await saveStorageStateNow()
    },
  }

  const auth = new AuthController({
    runId: opts.runId,
    runNumber: opts.runNumber,
    taskTitle: opts.taskTitle,
    websiteId: opts.websiteId,
    websiteName: opts.websiteName,
    goal: opts.config.goal,
    availableCredentials: opts.availableCredentials,
    autoAuth: opts.autoAuth,
    vault: opts.vault,
    budget,
    hooks: authHooks,
    onFrame: opts.onFrame,
  })

  try {
    // 2. Initial navigation, auto-login, baseline observation & passive detectors
    let obs: Observation

    if (opts.preparedSession) {
      activeTelemetry = opts.preparedSession.telemetry
      registerTelemetry(activeTelemetry)
      obs = opts.preparedSession.initialObservation
      auth.syncPreparedAutoLogin(Boolean(opts.preparedSession.autoLoggedIn), Boolean(opts.autoAuth))
      if (opts.preparedSession.autoLoggedIn) {
        memory.hasCompletedLogin = true
      }
      await syncVerifiedStorageState()
    } else {
      activeTelemetry = attachTelemetry(activePage, origin)
      registerTelemetry(activeTelemetry)
      const target = resolveTargetUrl(opts.startUrl, opts.policy.baseUrl)
      await gotoWithFallback(activePage, target, 30_000)
      await activePage.waitForTimeout(400)

      if (await auth.runInitialAutoLogin(activePage)) {
        memory.hasCompletedLogin = true
        activeTelemetry.requestMainDocRefresh()
        await syncVerifiedStorageState()
        await gotoWithFallback(activePage, target, 30_000).catch(() => {})
        await activePage.waitForTimeout(400)
      }
      obs = await observe(activePage, activeTelemetry, opts.vault, {
        detectEmptySections: isCompleteProfileGoal,
      })
    }

    syncDocumentServerError(obs, undefined, state)
    recordBrokenImages(obs)
    await recordSiteSignals(activePage)

    await hooks.onChecklist?.(memory.scope)
    await hooks.onBudget?.(budget.snapshot())

    if (opts.onFrame) {
      const buf = await activePage.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
      if (buf) opts.onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
    }

    const seenFindingKeys = new Set<string>()
    const emitUniqueFindings = async (list: Finding[]) => {
      const fresh: Finding[] = []
      for (const f of list) {
        if (f.stepId) {
          const arr = state.findingsByStepId.get(f.stepId) ?? []
          arr.push({
            title: f.title,
            detail: f.detail,
            category: f.category,
            severity: f.severity,
            ...(f.evidence?.request ? { request: f.evidence.request } : {}),
          })
          state.findingsByStepId.set(f.stepId, arr)
        }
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
    let pendingNotes: string[] = [...(opts.initialNotes ?? [])]

    state.ledger.preAuthenticated = Boolean(
      opts.preparedSession?.autoLoggedIn || auth.isVerifiedAuthenticated || memory.hasCompletedLogin
    )
    state.ledger.seedInitialView(obs)
    memory.setPassGate(
      makePassGate(state.ledger, () => memory.scope.items),
      (itemId, gateDecision) => {
        if (gateDecision.reason) {
          state.activePassDenials.set(itemId, gateDecision.reason)
        }
        if (gateDecision.nudge && !pendingNotes.includes(gateDecision.nudge)) {
          pendingNotes.push(gateDecision.nudge)
        }
      }
    )

    let stepIndex = 0
    let llmFailures = 0
    let prevObs: Observation | null = null
    let prevTurnEndedWithFill = false
    let lastVerdict: 'met' | 'not_met' | 'unclear' | undefined
    let lastVerifyDetail = ''
    const goalRequiresAuthOrAccount =
      /\b(log\s*in|login|sign\s*in|sign[\s-]*up|regist\w*|create\s+(?:an?\s+)?account|auth\w*|otp|2fa|checkout|check\s*out|place\s+(?:an?\s+)?order|apply|post\s+(?:an?\s+)?ad|my\s+account|profile|dashboard|settings)\b/i.test(
        opts.config.goal
      )

    // 3. Main step loop: Observe -> Decide -> Act -> Verify
    while (true) {
      // 3a. Loop guards: cancellation, budget, active tab recovery, anti-bot challenge, passive auth
      latestObs = obs
      if (await hooks.shouldCancel?.()) {
        reason = 'cancelled'
        break
      }

      const exhausted = budget.exhausted()
      if (exhausted) {
        reason = exhausted
        break
      }

      if (activePage.isClosed()) {
        const openPages = session.context.pages().filter((p) => !p.isClosed())
        activePage = openPages[openPages.length - 1] || session.page
        if (!activePage.isClosed()) {
          activeTelemetry = attachTelemetry(activePage, origin)
        }
      }

      const challengeCheck = checkAntiBotChallenge(obs, memory, state)
      if (challengeCheck.blocked) {
        reason = 'blocked_by_challenge'
        llmError = challengeCheck.error
        await hooks.onChecklist?.(memory.scope)
        await hooks.onBudget?.(budget.snapshot())
        break
      }

      const hasAuthRequirement = Boolean(
        opts.autoAuth ||
          (opts.availableCredentials && opts.availableCredentials.length > 0) ||
          memory.scope.items.some((i) => inferItemKind(i) === 'auth') ||
          goalRequiresAuthOrAccount
      )
      const isUnexpectedAuthDialogDetail =
        /Unexpected sign-in\/auth dialog opened/i.test(lastVerifyDetail) &&
        (obs.dialogs.length > 0 || isLoginPromptVisible(obs))
      const isMidRunNonNavLoginOverlay = Boolean(
        stepIndex > 0 &&
          prevObs &&
          obs.pathname === prevObs.pathname &&
          obs.dialogs.length > prevObs.dialogs.length &&
          isLoginPromptVisible(obs) &&
          !hasAuthRequirement
      )
      if (isUnexpectedAuthDialogDetail || isMidRunNonNavLoginOverlay) {
        const dismissNote =
          'Unexpected sign-in/auth dialog opened mid-run on a non-auth step. Do NOT sign in or request credentials — dismiss the dialog (Escape or its close button) and retry with the actual search/navigation control.'
        if (!pendingNotes.includes(dismissNote)) {
          pendingNotes.push(dismissNote)
        }
      } else {
        const passiveAuth = await auth.handlePassiveObservation(activePage, obs, pendingNotes)
        if (passiveAuth === 'cancelled') {
          reason = 'cancelled'
          break
        }
        if (passiveAuth === 'auth_lost') {
          reason = 'auth_lost'
          break
        }
        await syncVerifiedStorageState()
      }

      // 3b. Prepare observation & vision screenshot, then call LLM (decideStep)
      const stepStart = Date.now()
      const stepId = `step_${String(stepIndex + 1).padStart(3, '0')}`
      const currentFormContainerSig =
        obs.forms.length > 0
          ? buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id)
          : undefined
      const cachedFrontier = frontier.update(obs, memory.triedActionKeys, stepIndex)
      if (prevObs && memory.visitedFingerprints.has(obs.structuralFp) && cachedFrontier.untriedElementIds.length > 0) {
        pendingNotes.push(
          `Known state (${cachedFrontier.untriedElementIds.length} untried controls: ${cachedFrontier.untriedElementIds.slice(0, 6).join(', ')}).`
        )
      }

      // Auto-nudge when a form's Submit button becomes visible while a validation checklist item is still open
      maybePushFinalSubmitNote(obs, memory, pendingNotes, {
        isRegistrationGoal,
        isCompleteProfileGoal,
        attemptedSectionTriggers: state.attemptedSectionTriggers,
      })
      await maybePushValidationReminder({
        page: activePage,
        obs,
        memory,
        state,
        config: opts.config,
        taskTitle: opts.taskTitle,
        pendingNotes,
      })

      const lockedClickIds = new Set<string>()
      for (const el of obs.elements) {
        if (
          memory.alreadyTried(
            obs.structuralFp,
            { type: 'click', agentId: el.id },
            el.sig,
            currentFormContainerSig
          )
        ) {
          lockedClickIds.add(el.id)
        }
      }
      const uploadPathPrefix = `${obs.pathname}|`
      const confirmedUploadSigs = new Set<string>()
      for (const key of state.confirmedUploadKeys) {
        if (key.startsWith(uploadPathPrefix)) {
          confirmedUploadSigs.add(key.slice(uploadPathPrefix.length))
        }
      }
      const observationText = serializeObservation(obs, { confirmedUploadSigs, lockedClickIds })

      const currentViewHash = getViewHash(obs)
      const visionDecision = shouldAttachVision({
        visionMode: opts.config.vision,
        providerHasVision: opts.provider.capabilities.vision,
        currentViewHash,
        state,
        lastVerdict,
        hadBlockedAction: state.lastTurnHadBlockedAction,
        prevActionTransitionedView: state.lastTurnTransitionedView,
      })
      const capturedVisionShot = visionDecision.attach
        ? await captureMaskedVisionJpeg(activePage)
        : null
      const screenshotBase64 = capturedVisionShot ?? undefined

      const isRegFlow = /regist|sign[-_]?up|join|create[-_]?account/i.test(
        `${opts.config.goal} ${obs.url} ${obs.pathname}`
      )
      const demoHandleNote = `Unique demo identity for this run: handle "${state.runDemoHandle}", email "${state.runDemoEmail}". Use "${state.runDemoHandle}" for Username / Profile URL fields, and use "${state.runDemoEmail}" for Email fields on public/non-auth forms (Job Application, Contact, Inquiry) — NEVER hardcode john.doe@example.com or test@example.com. Also include "${state.runDemoHandle}" as a short unique alphanumeric token inside newly created user-generated content (comments, posts, notes, reviews, records) and assert on "${state.runDemoHandle}" during verification so stale data from prior runs can never false-pass. (For Login / Sign Up registration forms with vault credentials, continue using secret:reg.username / secret:login.username.)`
      if (
        state.postRegLoginCheckTriggered &&
        auth.isPostRegLoginVerify &&
        isRegistrationPromptVisible(obs) &&
        !pendingNotes.some((n) => n.includes('Registration was ALREADY submitted'))
      ) {
        pendingNotes.push(
          'Registration was ALREADY submitted. Do NOT re-fill the registration form — open Login now and test secret:login.username / secret:login.password to verify account creation.'
        )
      }
      const stepNotes = !pendingNotes.includes(demoHandleNote)
        ? [demoHandleNote, ...pendingNotes]
        : pendingNotes

      for (const deniedItemId of Array.from(state.activePassDenials.keys())) {
        if (memory.item(deniedItemId)?.status === 'passed') {
          state.activePassDenials.delete(deniedItemId)
        }
      }
      const compressedHistory = compressTurnHistory({
        ledger: state.ledger,
        recentSteps: memory.recentSteps,
        memory,
        maxFullRecent: 5,
        filledFieldLabels: state.filledFieldLabelsByPath.get(obs.pathname),
        activeDenials: Array.from(state.activePassDenials.values()),
      })

      let llmRes: Awaited<ReturnType<typeof decideStep>>
      try {
        llmRes = await decideStep(opts.provider, {
          goal: opts.config.goal,
          scope: memory.scope,
          loginPath: opts.loginPath,
          formValidation: opts.config.formValidation,
          observationText,
          pageType: obs.pageType,
          hasOverlay: obs.dialogs.length > 0 || obs.hasFloatingPopup,
          hasForm: obs.forms.length > 0 || obs.pageType === 'form_progressive',
          recentSteps: compressedHistory.recentSteps,
          ledgerSummary: compressedHistory.ledgerSummary || undefined,
          findingTitles: memory.findingTitles,
          triedActionsCount: memory.triedActionKeys.size,
          stepsLeft: budget.stepsLeft(),
          msLeft: budget.msLeft(),
          hints: pendingHints,
          notes: stepNotes,
          disallowFinish: state.disallowFinishNextTurn,
          screenshotBase64,
          model: opts.model,
          routing: opts.config.routing,
          signal: opts.signal,
          // Record raw Gemini tokens for this executor decision turn
          onUsage: usageTracker.record,
        })
      } catch (err: any) {
        if (opts.signal?.aborted || err?.name === 'AbortError') {
          reason = 'cancelled'
          break
        }
        llmFailures++
        const msg = String(err?.message || err).slice(0, 300)
        pendingNotes.push(
          `Your previous reply was rejected: ${msg.slice(0, 160)}. Reply with valid enum values and at most 8 actions.`
        )
        if (llmFailures >= 3) {
          reason = 'llm_failure'
          llmError = msg
          break
        }
        continue
      }
      llmFailures = 0
      if (capturedVisionShot) {
        recordVisionAttached(state, currentViewHash, opts.config.vision)
      }
      state.disallowFinishNextTurn = false
      pendingHints = []
      pendingNotes = []

      if (llmRes.usage) {
        budget.addTokens(llmRes.usage.inputTokens, llmRes.usage.outputTokens)
      }
      budget.addStep()
      stepIndex++

      let decision: AgentDecision = {
        ...llmRes.data,
        itemUpdates: llmRes.data.itemUpdates ?? [],
        reportedIssues: llmRes.data.reportedIssues ?? [],
      }
      const turn = createTurnActionState()
      let skipActionBatch = false

      retargetPostLoginAuthItem(decision, obs, memory, auth)

      const emitStepThought = () => {
        if (!hooks.onThought) return
        hooks.onThought({
          stepId,
          thought: opts.vault.scrub(decision.thought),
          actions: summarizePlannedActions(decision.actions, obs, opts.vault),
          ...(decision.checklistItemId ? { checklistItemId: decision.checklistItemId } : {}),
          ts: Date.now(),
        })
      }

      // 3c. Handle finish request (guard premature reg/submit/profile finishes & reconcile open items)
      const finishAction = decision.actions.find((a) => a.type === 'finish')
      if (finishAction) {
        const finishReconcile = reconcileFinishRequest({
          finishAction,
          decision,
          obs,
          stepId,
          recordedStepsCount: recordedSteps.length,
          currentFormContainerSig,
          lockedClickIds,
          isRegistrationGoal,
          isCompleteProfileGoal,
          goal: opts.config.goal,
          memory,
          budget,
          auth,
          vault: opts.vault,
          state,
          pendingNotes,
        })
        if (finishReconcile.rejected) {
          if (finishReconcile.triggerScrollFallback) {
            const fallbackDecision = await performScrollFallbackIntoTurn({
              page: activePage,
              telemetry: activeTelemetry,
              obs,
              baseUrl: opts.policy.baseUrl,
              vault: opts.vault,
              memory,
              state,
              turn,
              pendingNotes,
              onPointer: hooks.onPointer,
              onFrame: opts.onFrame,
            })
            if (fallbackDecision) {
              decision = fallbackDecision
              skipActionBatch = true
            } else {
              await hooks.onChecklist?.(memory.scope)
              await hooks.onBudget?.(budget.snapshot())
              stepIndex--
              continue
            }
          } else {
            state.disallowFinishNextTurn = Boolean(finishReconcile.disallowFinishNextTurn)
            // Do not emit an orphan StepLog for internal finish retries (avoids phantom Test Case cards in UI)
            await hooks.onChecklist?.(memory.scope)
            await hooks.onBudget?.(budget.snapshot())
            stepIndex--
            continue
          }
        } else {
          const { hasSiteServerError, hadForceBlockedItems } = finishReconcile

        emitStepThought()
        const post = await safeObserve(activePage, activeTelemetry, opts.vault, {
          detectEmptySections: isCompleteProfileGoal,
        })
        const finishSummary = opts.vault.scrub(
          finishAction.type === 'finish' ? finishAction.summary : 'Finished'
        )
        const finishTargetItem = decision.checklistItemId
          ? memory.item(decision.checklistItemId)
          : undefined
        const finishItemNotPassed = Boolean(finishTargetItem && finishTargetItem.status !== 'passed')
        const finishDecision: AgentDecision = finishItemNotPassed
          ? { ...decision, checklistItemId: undefined }
          : decision
        const finishHasIncompleteItems =
          hasSiteServerError ||
          hadForceBlockedItems ||
          memory.scope.items.some((i) => i.status === 'blocked' || i.status === 'failed')
        const finishStepInternal = finishItemNotPassed || finishHasIncompleteItems
        const verify: VerifyOutcome = {
          verdict: finishStepInternal ? 'unclear' : 'met',
          detail: opts.vault.scrub(
            finishAction.type === 'finish' ? finishAction.summary : 'Completed'
          ),
          findings: [],
        }
        const rawFinishModelFindings = buildModelFindings(finishDecision, post, stepId, opts.vault)
        const { kept: finishModelFindings } = filterPrematureRegistrationFindings(
          rawFinishModelFindings,
          state.ledger.hasConfirmedSubmit()
        )
        await emitUniqueFindings(finishModelFindings)
        state.stepOutcomeById.set(stepId, {
          verdict: verify.verdict,
          detail: verify.detail,
          url: post.url,
        })

        memory.record(
          obs.fingerprint,
          [finishAction],
          post.fingerprint,
          verify.verdict,
          finishDecision,
          stepId,
          post.url,
          opts.config.budget.maxStepsPerItem,
          {
            skipItemUpdates: true,
            actionSummaries: [finishSummary],
            detail: verify.detail,
            internal: finishStepInternal,
          }
        )
        await hooks.onStep?.({
          stepId,
          index: stepIndex,
          decision: finishDecision,
          actionSummaries: [finishSummary],
          blockedReasons: [],
          verify,
          preUrl: obs.url,
          postUrl: post.url,
          durationMs: Date.now() - stepStart,
          internal: finishStepInternal,
          executedActionsCount: finishStepInternal ? 0 : 1,
        })
        await hooks.onChecklist?.(memory.scope)
        await hooks.onBudget?.(budget.snapshot())
          reason = hasSiteServerError
            ? 'blocked_by_site_error'
            : hadForceBlockedItems
              ? 'finished_with_open_items'
              : 'goal_complete'
          break
        }
      }

      const selectedItem = memory.item(decision.checklistItemId)
      if (selectedItem && selectedItem.status === 'blocked') {
        const nextOpen = memory.scope.items.find(
          (i) => i.status === 'pending' || i.status === 'in_progress'
        )
        pendingNotes.push(
          nextOpen
            ? `Item ${selectedItem.id} ("${selectedItem.title}") is already blocked. Move to the next open item ${nextOpen.id} ("${nextOpen.title}") instead.`
            : `Item ${selectedItem.id} ("${selectedItem.title}") is already blocked and no open items remain. Call "finish" now.`
        )
      }

      const currentObs = obs
      const filledFormCount = currentObs.formState.filter((s) => /:1($|:|!)/.test(s)).length
      const currentBasePath =
        currentObs.pathname.split('?')[0].replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'

      if (!skipActionBatch) {
        await stripOrRedirectRedundantEmailRefill({
          page: activePage,
          currentObs,
          decision,
          memory,
          state,
          pendingNotes,
        })
      }

      const barrierNote = (idx: number, why: string) => {
        if (idx < decision.actions.length - 1) {
          turn.batchTruncated = true
          const deferred = decision.actions
            .slice(idx + 1)
            .map((a) => `${a.type}${'agentId' in a && a.agentId ? `(${a.agentId})` : ''}`)
            .join(', ')
          pendingNotes.push(
            `Stopped batch because ${why}; skipped remaining dependent action(s): ${deferred}.`
          )
        }
      }

      // 3d. Execute planned action batch (guardrails, policy/approval gates, secrets, act())
      emitStepThought()

      const shouldCaptureSession =
        !skipActionBatch &&
        (isLoginPromptVisible(currentObs) ||
          auth.isPostRegLoginVerify ||
          memory.scope.items.some(
            (i) =>
              (i.status === 'pending' || i.status === 'in_progress') &&
              inferItemKind(i) === 'auth'
          ))
      const sessionBefore = shouldCaptureSession ? await sessionFingerprint(activePage) : ''

      if (!skipActionBatch) {
        for (let actionIdx = 0; actionIdx < decision.actions.length; actionIdx++) {
        let action: AgentAction = decision.actions[actionIdx]
        if (action.type === 'request_credentials') {
          if (action.purpose === 'registration') {
            state.autoPromptedRegCreds = true
          }
          const toolRes = await auth.handleToolRequestCredentials(
            activePage,
            action.purpose,
            action.reason,
            pendingNotes,
            currentObs
          )
          if (toolRes.cancelledRun) {
            reason = 'cancelled'
            turn.batchTruncated = true
            break
          }
          turn.actionSummaries.push(toolRes.summary)
          if (toolRes.blockedReason) turn.blockedReasons.push(toolRes.blockedReason)
          turn.executedActions.push(action)
          turn.requestedPromptResult = { summary: toolRes.summary, ok: toolRes.ok }
          if (actionIdx < decision.actions.length - 1) turn.batchTruncated = true
          break
        }
        if (action.type === 'request_otp') {
          const toolRes = await auth.handleToolRequestOtp(
            activePage,
            currentObs,
            { length: action.length, hint: action.hint, reason: action.reason },
            pendingNotes
          )
          if (toolRes.cancelledRun) {
            reason = 'cancelled'
            turn.batchTruncated = true
            break
          }
          turn.actionSummaries.push(toolRes.summary)
          if (toolRes.blockedReason) turn.blockedReasons.push(toolRes.blockedReason)
          turn.executedActions.push(action)
          turn.requestedPromptResult = { summary: toolRes.summary, ok: toolRes.ok }
          if (actionIdx < decision.actions.length - 1) turn.batchTruncated = true
          break
        }

        const filledInTurnIds = new Set<string>()
        for (const prevAct of turn.executedActions) {
          if (
            prevAct.type === 'fill' &&
            Boolean((prevAct.value && prevAct.value.trim()) || prevAct.valueRef)
          ) {
            filledInTurnIds.add(prevAct.agentId)
          } else if (prevAct.type === 'select' && Boolean(prevAct.option && prevAct.option.trim())) {
            filledInTurnIds.add(prevAct.agentId)
          } else if (prevAct.type === 'check' && prevAct.checked) {
            filledInTurnIds.add(prevAct.agentId)
          }
        }
        const isRunningStandardChecks =
          turn.attemptedStandardChecksInTurn ||
          decision.actions.some((a) => a.type === 'standardChecks')

        const guardRes = applyPreActionGuardrails({
          action,
          actionIdx,
          currentObs,
          currentFormContainerSig,
          filledFormCount,
          currentBasePath,
          mutatedInTurn: turn.mutatedInTurn,
          cachedFrontier,
          isRegistrationGoal,
          activeItem: selectedItem,
          isRunningStandardChecks,
          filledInTurnIds,
          memory,
          auth,
          state,
          blockedReasons: turn.blockedReasons,
          skippedLabels: turn.skippedLabels,
          pendingNotes,
          barrierNote,
        })
        if (guardRes.blocked) break

        action = guardRes.action
        if (action.type === 'navigate') {
          const resolvedNavPath = resolveNavigationPath(action.path, effectiveStartPath)
          if (resolvedNavPath !== action.path) {
            pendingNotes.push(
              `Preserved startPath query token on navigate: "${action.path}" -> "${resolvedNavPath}".`
            )
            action = { ...action, path: resolvedNavPath }
          }
        }
        const {
          targetId,
          targetEl,
          targetSig,
          actionContainerSig,
          isFileTriggerClick,
          currentUploadKey,
        } = guardRes

        const secretCheck = await auth.ensureActiveSecretReady(
          activePage,
          action,
          pendingNotes,
          currentObs
        )
        if (secretCheck.cancelledRun) {
          reason = 'cancelled'
          turn.batchTruncated = true
          break
        }
        if (!secretCheck.ok) {
          if (secretCheck.blockedReason) turn.blockedReasons.push(secretCheck.blockedReason)
          turn.batchTruncated = true
          break
        }

        let approvedDestructiveForAction = false
        const verdict = actionPolicy.check(action, currentObs, memory.item(decision.checklistItemId))
        if (verdict.kind === 'block') {
          turn.blockedReasons.push(verdict.reason)
          pendingHints.push('policy_block')
          pendingNotes.push(`Policy blocked ${action.type}: ${verdict.reason}`)
          barrierNote(actionIdx, `policy blocked ${action.type}`)
          break
        }
        if (verdict.kind === 'allow' && verdict.autoApprovedReason) {
          approvedDestructiveForAction = true
          turn.actionSummaries.push(`[Policy] ${verdict.autoApprovedReason}`)
          if (state.hasCreatedRecordInRun || /created in this run/i.test(verdict.autoApprovedReason)) {
            state.lastDeleteTargetedCreatedRecord = true
          }
        }
        if (verdict.kind === 'needs_approval') {
          let approved = false
          if (hooks.onApprovalNeeded) {
            budget.pause()
            try {
              approved = await hooks.onApprovalNeeded({
                approvalId: crypto.randomUUID(),
                runId: opts.runId,
                action,
                elementLabel: targetEl?.name || targetEl?.actionHint || targetId || action.type,
                reason: verdict.reason,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                ttlMs: 60_000,
              })
            } finally {
              budget.resume()
            }
          }
          if (!approved) {
            turn.blockedReasons.push(`Approval denied/timed out: ${verdict.reason}`)
            pendingHints.push('policy_block')
            pendingNotes.push(`Skipped destructive ${action.type}: approval denied or timed out.`)
            barrierNote(actionIdx, `destructive approval for ${action.type} was denied`)
            break
          }
          approvedDestructiveForAction = true
        }

        if (action.type === 'fill' && action.valueRef) {
          const key = action.valueRef.replace(/^secret:/i, '')
          if (!opts.vault.has(key)) {
            if (
              key.toLowerCase().startsWith('reg.') &&
              !state.autoPromptedRegCreds &&
              (!auth.isVerifiedAuthenticated || isRegistrationPromptVisible(currentObs))
            ) {
              state.autoPromptedRegCreds = true
              const toolRes = await auth.handleToolRequestCredentials(
                activePage,
                'registration',
                `Registration credentials needed to fill ${action.valueRef}`,
                pendingNotes,
                currentObs
              )
              if (toolRes.cancelledRun) {
                reason = 'cancelled'
                turn.batchTruncated = true
                break
              }
              if (toolRes.blockedReason) turn.blockedReasons.push(toolRes.blockedReason)
            }
            if (!opts.vault.has(key)) {
              turn.blockedReasons.push(`Secret "${action.valueRef}" is not configured in vault`)
              pendingNotes.push(
                `Secret "${action.valueRef}" is not configured in vault. Do NOT use valueRef "${action.valueRef}". Either call { "type": "request_credentials" } first, OR fill a realistic demo value directly using plaintext "value" (e.g. "QaPass123!") without "valueRef".`
              )
              continue
            }
          }
        }

        if (
          !turn.preActionDrained ||
          action.type === 'click' ||
          action.type === 'press' ||
          action.type === 'navigate' ||
          action.type === 'goBack'
        ) {
          activeTelemetry.drain()
          turn.preActionDrained = true
        }
        let preActionFeedback: PageFeedback | undefined
        if (
          !turn.turnPreFeedback ||
          action.type === 'click' ||
          action.type === 'press' ||
          action.type === 'navigate' ||
          action.type === 'goBack'
        ) {
          preActionFeedback = await collectFeedback(activePage)
          if (!turn.turnPreFeedback) turn.turnPreFeedback = preActionFeedback
        }
        const actionStartedAt = Date.now()
        if (action.type !== 'standardChecks') {
          const feedbackPreSnap = await startFeedbackCollector(activePage, {
            reset: !turn.feedbackPreSnapshot,
          })
          if (!turn.feedbackPreSnapshot) {
            turn.feedbackPreSnapshot = feedbackPreSnap
            turn.feedbackCollectorPage = activePage
          }
        }
        if (approvedDestructiveForAction) {
          activeTelemetry.setApprovedDestructiveWindow(true)
        }
        let res: Awaited<ReturnType<typeof act>>
        try {
          res = await act(
            activePage,
            action,
            currentObs,
            opts.policy.baseUrl,
            opts.vault,
            hooks.onStandardCheck
              ? (stdRes) =>
                  hooks.onStandardCheck!(stdRes, {
                    autonomousStepId: stepId,
                    checklistItemId: decision.checklistItemId,
                  })
              : undefined,
            {
              afterMutation: turn.mutatedInTurn,
              afterFill:
                turn.executedActions.some((a) => a.type === 'fill') ||
                (actionIdx === 0 && prevTurnEndedWithFill),
              isSyntheticRegPassword: auth.isSyntheticRegPassword,
              onPointer: hooks.onPointer,
              onFrame: opts.onFrame,
            }
          )
        } finally {
          if (approvedDestructiveForAction) {
            activeTelemetry.setApprovedDestructiveWindow(false)
          }
        }
        const actionEndedAt = Date.now()
        turn.lastActionStartedAt = actionStartedAt
        turn.lastActionEndedAt = actionEndedAt
        turn.lastActionSettled = Boolean(res.alreadySettled)
        if (res.confirmationSnippet) {
          turn.confirmationSnippet = res.confirmationSnippet
        }
        if (res.ghostOverlayBypassed) {
          await emitUniqueFindings([
            buildGhostOverlayFinding({
              bypass: res.ghostOverlayBypassed,
              url: currentObs.url,
              fingerprint: currentObs.fingerprint,
              stepId,
              checklistItemId: decision.checklistItemId,
              vault: opts.vault,
            }),
          ])
        }
        turn.actionSummaries.push(res.summary)

        recordStandardChecksOutcome({
          action,
          res,
          currentObs,
          stepId,
          checklistItemId: decision.checklistItemId,
          state,
          turn,
          pendingNotes,
        })

        if (
          handleActionFailure({
            action,
            actionIdx,
            decision,
            res,
            currentObs,
            targetEl,
            targetSig,
            actionContainerSig,
            memory,
            vault: opts.vault,
            turn,
            pendingHints,
            pendingNotes,
          })
        ) {
          break
        }

        const shouldPauseBatch = recordSuccessfulActionEffects({
          action,
          actionIdx,
          decision,
          res,
          currentObs,
          targetId,
          targetEl,
          targetSig,
          isFileTriggerClick,
          currentUploadKey,
          filledFormCount,
          isRegistrationGoal,
          selectedItem,
          actionStartedAt,
          actionEndedAt,
          preActionFeedback,
          memory,
          auth,
          vault: opts.vault,
          state,
          turn,
          pendingNotes,
        })
        if (shouldPauseBatch) break
        }
      }

      // Belt-and-suspenders: if a post-rejection retry still yielded 0 executed actions on a healthy page, run one bounded scroll
      if (
        turn.executedActions.length === 0 &&
        state.finishRejections >= 1 &&
        canTriggerZeroStepScrollFallback(currentObs, memory, state, recordedSteps.length)
      ) {
        const fallbackDecision = await performScrollFallbackIntoTurn({
          page: activePage,
          telemetry: activeTelemetry,
          obs: currentObs,
          baseUrl: opts.policy.baseUrl,
          vault: opts.vault,
          memory,
          state,
          turn,
          pendingNotes,
          onPointer: hooks.onPointer,
          onFrame: opts.onFrame,
        })
        if (fallbackDecision) {
          decision = fallbackDecision
        }
      }

      if (turn.executedActions.length === 0 && turn.skippedLabels.length > 0) {
        pendingNotes.push(`DO NOT pick any of these already-skipped controls again: [${turn.skippedLabels.join(', ')}].`)
      }

      // 3e. Post-action re-observe, verifyExpectation, and auth/registration/upload reconciliation
      let post = await safeObserve(activePage, activeTelemetry, opts.vault, {
        detectEmptySections: isCompleteProfileGoal,
        skipSettle: turn.lastActionSettled,
        expandRegion: state.expandRegionForNextObs,
      })
      const sessionAfter = shouldCaptureSession ? await sessionFingerprint(activePage) : ''
      syncDocumentServerError(post, normalizeRoutePath(obs.url, obs.url), state)
      const postFeedback = await collectFeedback(activePage)
      const rawCapturedFeedback: CapturedFeedbackEvent[] = turn.feedbackPreSnapshot
        ? await collectFeedbackEvents(activePage, turn.feedbackPreSnapshot, obs.alerts)
        : []
      if (
        turn.feedbackCollectorPage &&
        turn.feedbackCollectorPage !== activePage &&
        !turn.feedbackCollectorPage.isClosed()
      ) {
        // Disconnect observer on the prior tab when an action opened or switched to a new page
        await collectFeedbackEvents(
          turn.feedbackCollectorPage,
          turn.feedbackPreSnapshot,
          obs.alerts
        ).catch(() => [])
      }
      if (
        !turn.confirmationSnippet &&
        turn.submissionCtx?.isSubmission &&
        (post.pathname !== obs.pathname || post.dialogs.length !== obs.dialogs.length)
      ) {
        turn.confirmationSnippet = await extractConfirmationSnapshot(activePage, {
          preMainText: obs.bodyTextSample || '',
          routeChanged: post.pathname !== obs.pathname,
        })
      }
      const scrubbedConfirmation = turn.confirmationSnippet
        ? opts.vault.scrub(turn.confirmationSnippet).replace(/\s+/g, ' ').trim()
        : ''
      const confirmationEvent: CapturedFeedbackEvent | null = scrubbedConfirmation
        ? { text: scrubbedConfirmation, tone: 'info', kind: 'confirmation', persisted: true }
        : null
      const capturedFeedback: CapturedFeedbackEvent[] = [
        ...(confirmationEvent ? [confirmationEvent] : []),
        ...rawCapturedFeedback
          .map((ev) => ({
            ...ev,
            text: opts.vault.scrub(ev.text),
          }))
          .filter(
            (ev) =>
              !scrubbedConfirmation ||
              ev.text.replace(/\s+/g, ' ').trim().toLowerCase() !== scrubbedConfirmation.toLowerCase()
          ),
      ]
      if (capturedFeedback.length > 0) {
        post.capturedFeedback = capturedFeedback
        pendingNotes.push(
          `Captured UI feedback: ${formatCapturedFeedbackSummary(capturedFeedback)}`
        )
      }
      if (confirmationEvent) {
        pendingNotes.push(
          `Post-submit confirmation captured: "${confirmationEvent.text}". Include this outcome and any required follow-up instructions (e.g., email/SMS activation, Inbox/SPAM check, admin approval, reference/order ID) in the checklist item note; if all remaining items are satisfied, call "finish" without extra homepage scrolls.`
        )
      }
      state.expandRegionForNextObs = undefined
      if (post.dialogs.length < obs.dialogs.length && state.activeEmptySectionKey) {
        state.attemptedSectionTriggers.add(state.activeEmptySectionKey)
        state.activeEmptySectionKey = ''
      }
      if (post.dialogs.length === 0 || post.pathname !== obs.pathname) {
        state.filledFieldInDialog = false
      }
      if (post.pathname !== obs.pathname) {
        const firstExecuted = turn.executedActions.length === 1 ? turn.executedActions[0] : undefined
        if (firstExecuted?.type === 'click') {
          const clickedSig = obs.elements.find((e) => e.id === firstExecuted.agentId)?.sig
          const navKey = `${obs.pathname}|${clickedSig || firstExecuted.agentId}|${post.pathname}`
          state.navTransitionCounts.set(navKey, (state.navTransitionCounts.get(navKey) || 0) + 1)
        }
        memory.hasUploadedImage = false
        const oldPathPrefix = `${obs.pathname}|`
        for (const key of Array.from(state.confirmedUploadKeys)) {
          if (key.startsWith(oldPathPrefix)) state.confirmedUploadKeys.delete(key)
        }
        state.lastUploadTargetKey = ''
        state.nudgedValidationFormKey = ''
      }

      memory.invalidateClickLocks({
        preStructuralFp: obs.structuralFp,
        postStructuralFp: post.structuralFp,
        dialogChanged: obs.dialogs.length !== post.dialogs.length,
        mutatedContainerSig: turn.mutatedInTurn ? currentFormContainerSig : undefined,
      })

      // When a batch was truncated early OR a pure fill/upload/select/check step mistakenly paired a post-submit "Success" expect,
      // verify that the executed input action actually updated UI state instead of falsely failing for missing final confirmation.
      const onlyInputMutations =
        turn.executedActions.length > 0 &&
        turn.executedActions.every((a) => a.type === 'fill' || a.type === 'select' || a.type === 'check' || a.type === 'upload')
      const expectsFinalSuccess =
        decision.expect.kind === 'text_appears' &&
        /\b(success|thank|submitted|confirmed|registered)\b/i.test(decision.expect.text || '')

      const effectiveExpect =
        !turn.submissionCtx?.isSubmission &&
        turn.executedActions.length > 0 &&
        (turn.batchTruncated || (onlyInputMutations && expectsFinalSuccess))
          ? { kind: 'state_toggles' as const }
          : decision.expect

      const windowStart = turn.submissionActionStartedAt || turn.lastActionStartedAt
      const windowEnd = turn.submissionActionEndedAt || turn.lastActionEndedAt
      const windowRequests =
        windowStart > 0 && windowEnd >= windowStart
          ? activeTelemetry.window(windowStart, windowEnd, origin)
          : []
      const activeChecklistItem = decision.checklistItemId
        ? memory.item(decision.checklistItemId)
        : undefined
      const ledgerEnteredValues = [
        ...Array.from(state.pendingSubmittedEntityValues.values()),
        ...Array.from(state.submittedEntityValues),
      ]
      state.ledger.collectEnteredValues(obs, ledgerEnteredValues)
      const ranOnlyStandardChecks =
        turn.ranStandardChecksCount > 0 &&
        (turn.executedActions.length === 0 ||
          turn.executedActions.every((a) => a.type === 'standardChecks'))
      const lastExecutedAction =
        turn.executedActions.length > 0
          ? turn.executedActions[turn.executedActions.length - 1]
          : undefined
      const stepActionType = ranOnlyStandardChecks
        ? 'standardChecks'
        : lastExecutedAction
          ? toProofActionType(lastExecutedAction.type)
          : 'other'
      const lastTargetId =
        lastExecutedAction && 'agentId' in lastExecutedAction ? lastExecutedAction.agentId : undefined
      const lastTargetEl = lastTargetId ? obs.elements.find((e) => e.id === lastTargetId) : undefined
      const stepLabel = lastTargetEl?.name || turn.submissionCtx?.submitLabel || ''
      const stepPressedEnter = Boolean(
        lastExecutedAction?.type === 'press' && lastExecutedAction.key.toLowerCase() === 'enter'
      )
      const stepIsCloseTarget = Boolean(
        (lastTargetId && obs.dialogs.some((d) => d.closeId === lastTargetId)) ||
          (lastTargetEl?.iconName && /^(?:close|times|x|x-mark|xmark)$/i.test(lastTargetEl.iconName))
      )
      const preView = classifyView(obs, state.ledger.getEnteredValues())
      const stepRole = classifyRole({
        actionType: stepActionType,
        label: stepLabel,
        pressedEnter: stepPressedEnter,
        isCloseTarget: stepIsCloseTarget,
        pre: obs,
        post,
        preEditableCount: preView.editableCount,
      })
      const postView = classifyView(post, state.ledger.getEnteredValues(), {
        preEditableCount: preView.editableCount,
        prevViewKind: state.ledger.latestView?.kind,
        prevPathname: state.ledger.latestView?.pathname,
        actionType: stepActionType,
        actionLabel: stepLabel,
        actionRole: stepRole,
        isCloseDialog: stepRole === 'close_dialog',
      })
      const verifyCtx: VerifyContext = {
        ...(turn.submissionCtx || {}),
        actionType: stepActionType,
        submitLabel:
          turn.submissionCtx?.submitLabel ||
          (stepActionType === 'click' || stepActionType === 'press' ? lastTargetEl?.name : undefined),
        isDestructiveItem: Boolean(
          activeChecklistItem &&
            (activeChecklistItem.risk === 'destructive' ||
              inferItemKind(activeChecklistItem) === 'destructive')
        ),
        isPostRegLoginVerify: auth.isPostRegLoginVerify,
        isRegistrationGoal,
        baseOrigin: origin,
        postView,
        windowRequests,
        preFeedback: turn.submissionPreFeedback || turn.turnPreFeedback,
        postFeedback,
        capturedFeedback,
        submitFormAgentId: turn.submissionAgentId,
        executedActionsCount: turn.executedActions.length,
        actionSummaries: turn.actionSummaries,
        blockedReasons: turn.blockedReasons,
        promptResult: turn.requestedPromptResult ?? undefined,
        standardChecks:
          turn.ranStandardChecksCount > 0
            ? {
                total: turn.ranStandardChecksCount,
                nonSkipped: turn.ranNonSkippedStandardChecks,
                failedTitles: turn.stdFindings.map((f) => f.title),
              }
            : undefined,
      }
      const verify: VerifyOutcome = await verifyExpectation(
        activePage,
        effectiveExpect,
        obs,
        post,
        stepId,
        verifyCtx
      )
      if (
        lastExecutedAction?.type === 'scroll' &&
        verify.verdict === 'not_met' &&
        (/UI state did not change/i.test(verify.detail || '') ||
          (obs.scroll && post.scroll && post.scroll.scrollY === obs.scroll.scrollY))
      ) {
        const dir = lastExecutedAction.direction === 'up' ? 'up' : 'down'
        const scrollEdgeHint = `Already at the ${dir === 'down' ? 'bottom' : 'top'} of the page — do NOT scroll ${dir} again; inspect and click the required button/control directly.`
        if (!pendingNotes.includes(scrollEdgeHint)) {
          pendingNotes.push(scrollEdgeHint)
        }
      }

      const preErrorSet = new Set(
        (verifyCtx.preFeedback?.errors ?? []).map((e) => e.replace(/\s+/g, ' ').trim().toLowerCase())
      )
      const ledgerNewErrors = postFeedback.errors.filter(
        (e) => !preErrorSet.has(e.replace(/\s+/g, ' ').trim().toLowerCase())
      )
      const ledgerStep = state.ledger.recordStep({
        stepId,
        checklistItemId: decision.checklistItemId,
        pre: obs,
        post,
        preView,
        postView,
        actionType: stepActionType,
        label: stepLabel,
        pressedEnter: stepPressedEnter,
        isCloseTarget: stepIsCloseTarget,
        verdict: verify.verdict,
        requests: windowRequests,
        feedback: capturedFeedback,
        preFeedback: verifyCtx.preFeedback,
        postFeedback,
        newErrors: ledgerNewErrors,
        enteredValues: ledgerEnteredValues,
        sessionBefore,
        sessionAfter,
      })
      syncPreviewScreenState({
        obs,
        post,
        postViewKind: postView.kind,
        postViewHash: postView.viewHash,
        executedActions: turn.executedActions,
        state,
      })

      if (
        verify.verdict === 'not_met' &&
        effectiveExpect.kind !== 'validation_error' &&
        /Blocked by native browser validation/i.test(verify.detail)
      ) {
        pendingNotes.push(
          `Form submission failed (${opts.vault.scrub(verify.detail)}). STAY on the current form, inspect and re-fill ALL required or cleared fields to satisfy the validation rule, and click Submit again — do NOT navigate away or mark the checklist item blocked without retrying cleanly in place.`
        )
      }

      const unlockPublicEmailRetryAfterRecord = handleDuplicatePublicEmailRetry({
        isRegFlow,
        verify,
        memory,
        vault: opts.vault,
        state,
        pendingNotes,
      })

      ensurePreviewScreenPinnedNote({
        post,
        postViewKind: postView.kind,
        verifyIntermediate: verify.intermediate,
        clickedPreviewInTurn: turn.clickedPreviewInTurn,
        verifyVerdict: verify.verdict,
        state,
        pendingNotes,
      })

      // Allow a previously auto-blocked navigation item to recover if navigation later succeeds
      recoverBlockedNavigationItems({
        verify,
        executedActions: turn.executedActions,
        post,
        stepId,
        memory,
      })

      const unlockUploadRetryAfterRecord = handlePostUploadState({
        obs,
        post,
        verify,
        currentFormContainerSig,
        memory,
        vault: opts.vault,
        state,
        turn,
        pendingNotes,
      })

      const regSubmitNeedsLoginVerify = evaluateRegSubmitNeedsLoginVerify({
        obs,
        post,
        postFeedback,
        verify,
        filledFormCount,
        auth,
        state,
        turn,
        pendingNotes,
      })

      const unexpectedAuthOverlayThisStep = /Unexpected sign-in\/auth dialog opened/i.test(
        verify.detail || ''
      )
      if (!unexpectedAuthOverlayThisStep) {
        const postAuthRes = await auth.evaluatePostAction(
          obs,
          post,
          stepId,
          verify,
          {
            attemptedLoginClickInTurn: turn.attemptedLoginClickInTurn,
            attemptedOtpSubmitInTurn: turn.attemptedOtpSubmitInTurn,
          },
          memory,
          pendingNotes,
          postFeedback.errors
        )
        if (postAuthRes === 'auth_lost') {
          reason = 'auth_lost'
          break
        }
        await syncVerifiedStorageState()
      }

      const confirmedPostRegLoginInTurn =
        (auth.isPostRegLoginVerify ||
          /^Account creation confirmed via login check/i.test(verify.detail)) &&
        (turn.attemptedPostRegLoginSubmitInTurn ||
          (turn.attemptedLoginClickInTurn && Boolean(turn.submissionCtx?.isSubmission))) &&
        verify.verdict === 'met'

      const hasVerifiedMutatingReq = windowRequests.some(
        (r) =>
          r.sameOrigin &&
          ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method.toUpperCase()) &&
          r.status !== null &&
          r.status >= 200 &&
          r.status < 400
      )
      const hasVerifiedSubmitEvidence =
        verify.intermediate || postView.kind === 'preview_confirm'
          ? false
          : turn.submissionCtx?.isSubmission
            ? Boolean(verify.submissionVerified)
            : Boolean(
                hasVerifiedMutatingReq ||
                  post.pathname !== obs.pathname ||
                  (post.dialogs.length < obs.dialogs.length && verify.hasNewPositiveFeedback)
              )
      const authPrereqPlan = planAuthPrerequisiteGuard({
        goal: opts.config.goal,
        obs,
        post,
        executedActions: turn.executedActions,
        actionSummaries: turn.actionSummaries,
        actedInsideDialog: turn.actedInsideDialog,
        submitLabel: turn.submissionCtx?.submitLabel,
        decision,
        verify,
        regSubmitNeedsLoginVerify,
        isAuthenticated: auth.isVerifiedAuthenticated,
        memory,
        ledger: state.ledger,
      })

      if (
        !regSubmitNeedsLoginVerify &&
        !turn.attemptedLoginClickInTurn &&
        (turn.submissionCtx?.isSubmission ||
          (state.attemptedSubmitClick &&
            effectiveExpect.kind === 'text_appears' &&
            /\b(success|thank|submitted|confirmed|registered|applied)\b/i.test(effectiveExpect.text || ''))) &&
        verify.verdict === 'met' &&
        hasVerifiedSubmitEvidence
      ) {
        if (authPrereqPlan.skipPrimarySubmissionLedger) {
          // Capture custom registration credentials without crediting the pending non-auth target form
          memory.recordFormSubmission({
            stepId,
            containerSig: buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id),
            label: turn.submissionCtx?.submitLabel || 'Register',
          })
          try {
            await auth.maybeEmitCapturedRegistration(memory, obs.url, obs.title)
          } finally {
            memory.submissionLedger.pop()
          }
        } else {
          memory.recordFormSubmission({
            stepId,
            containerSig: buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id),
            label: turn.submissionCtx?.submitLabel || 'Submit',
          })
          state.lastMetFormSubmitStepId = stepId
          state.hasCreatedRecordInRun = true
          for (const draft of state.pendingCreatedRecordDrafts) {
            state.createdRecordHints.add(draft)
          }
          for (const val of state.pendingSubmittedEntityValues.values()) {
            state.submittedEntityValues.add(val)
          }
          state.createdRecordHints.add(state.runDemoHandle)
          state.pendingCreatedRecordDrafts.clear()
          state.pendingSubmittedEntityValues.clear()
          await auth.maybeEmitCapturedRegistration(memory, obs.url, obs.title)
        }
      } else if (confirmedPostRegLoginInTurn) {
        if (authPrereqPlan.skipPrimarySubmissionLedger) {
          memory.recordFormSubmission({
            stepId,
            containerSig: buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id),
            label: 'Register (verified via login)',
          })
          try {
            await auth.maybeEmitCapturedRegistration(memory, obs.url, obs.title)
          } finally {
            memory.submissionLedger.pop()
          }
        } else {
          memory.recordFormSubmission({
            stepId,
            containerSig: buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id),
            label: 'Register (verified via login)',
          })
          state.lastMetFormSubmitStepId = stepId
          for (const val of state.pendingSubmittedEntityValues.values()) {
            state.submittedEntityValues.add(val)
          }
          state.pendingSubmittedEntityValues.clear()
          await auth.maybeEmitCapturedRegistration(memory, obs.url, obs.title)
        }
      } else if (
        !authPrereqPlan.skipPrimarySubmissionLedger &&
        !regSubmitNeedsLoginVerify &&
        !turn.attemptedLoginClickInTurn &&
        activeChecklistItem &&
        inferItemKind(activeChecklistItem) === 'form_submit' &&
        verify.verdict === 'met' &&
        hasVerifiedSubmitEvidence &&
        turn.executedActions.some((a) => a.type === 'click' || a.type === 'press')
      ) {
        // Record submitted entity values even when a custom-labeled submit button bypassed submissionCtx heuristics
        state.lastMetFormSubmitStepId = stepId
        for (const val of state.pendingSubmittedEntityValues.values()) {
          state.submittedEntityValues.add(val)
        }
        state.pendingSubmittedEntityValues.clear()
      }

      const regCredRecovery = await handleRegistrationCredentialErrorRecovery({
        page: activePage,
        telemetry: activeTelemetry,
        obs,
        post,
        postFeedback,
        windowRequestsCount: windowRequests.length,
        isCompleteProfileGoal,
        memory,
        auth,
        vault: opts.vault,
        state,
        turn,
        pendingNotes,
      })
      post = regCredRecovery.post
      if (regCredRecovery.cancelledRun) {
        reason = 'cancelled'
        break
      }

      const ranZeroStandardChecks =
        (turn.attemptedStandardChecksInTurn ||
          turn.executedActions.some((a) => a.type === 'standardChecks')) &&
        turn.ranStandardChecksCount === 0
      if (turn.ranNonSkippedStandardChecks > 0) {
        if (turn.stdFindings.length === 0) {
          memory.recordValidationRun(
            turn.standardChecksContainerSig ||
              currentFormContainerSig ||
              buildContainerSig(obs.pathname, obs.dialogs[0]?.title)
          )
        }
      } else if (
        !ranZeroStandardChecks &&
        effectiveExpect.kind === 'validation_error' &&
        verify.verdict === 'met'
      ) {
        memory.recordValidationRun(
          currentFormContainerSig || buildContainerSig(obs.pathname, obs.dialogs[0]?.title)
        )
      }

      lastVerdict = verify.verdict
      lastVerifyDetail = verify.detail

      // 3f. Record replay steps, emit findings/screenshot/hooks, and check completion or stall
      for (const cap of turn.stepCaptures) {
        recordedSteps.push(
          buildRecordedStep(cap, {
            stepId,
            expect: effectiveExpect,
            verdict: verify.verdict,
            runStartedAt,
            vault: opts.vault,
          })
        )
      }

      const postVisibleValidationErr = auth.extractVisibleFieldValidationError(
        post,
        postFeedback.errors
      )
      const scrubbedActionSummaries = turn.actionSummaries.map((s) => opts.vault.scrub(s))
      const scrubbedBlockedReasons = turn.blockedReasons.map((s) => {
        const scrubbed = opts.vault.scrub(s)
        if (postVisibleValidationErr && /skipped\s*[—-]\s*already tried/i.test(scrubbed)) {
          return `Website error: "${postVisibleValidationErr}"`
        }
        return scrubbed
      })
      verify.detail = opts.vault.scrub(verify.detail)
      if (
        postVisibleValidationErr &&
        verify.verdict !== 'met' &&
        /UI state did not change|skipped\s*[—-]\s*already tried/i.test(verify.detail)
      ) {
        verify.detail = `Website error: "${postVisibleValidationErr}"`
      }
      if (
        !(hasVerifiedSubmitEvidence && verify.verdict === 'met') &&
        (verify.verdict !== 'met' || Boolean(postVisibleValidationErr) || ledgerNewErrors.length > 0)
      ) {
        const minWordSources = [
          verify.detail,
          postVisibleValidationErr || '',
          ...ledgerNewErrors,
          ...postFeedback.errors,
          ...post.alerts,
          ...(post.visibleValidationHints ?? []),
          ...capturedFeedback.filter((ev) => ev.tone === 'danger').map((ev) => ev.text),
        ]
        for (const source of minWordSources) {
          const minWordHint = buildMinWordCountHint(source)
          if (minWordHint) {
            if (!pendingNotes.includes(minWordHint)) {
              pendingNotes.push(minWordHint)
            }
            break
          }
        }
      }

      const rawModelFindings = buildModelFindings(decision, post, stepId, opts.vault)
      const { kept: modelFindings, blockedCount: blockedPrematureRegFindings } =
        filterPrematureRegistrationFindings(rawModelFindings, state.ledger.hasConfirmedSubmit())
      if (
        blockedPrematureRegFindings > 0 &&
        !pendingNotes.includes(PREMATURE_REG_SUBMIT_NUDGE)
      ) {
        pendingNotes.push(PREMATURE_REG_SUBMIT_NUDGE)
      }
      await emitUniqueFindings([...turn.stdFindings, ...verify.findings, ...modelFindings])

      const isInternalStep = turn.executedActions.length === 0
      const stepHasFinding = (state.findingsByStepId.get(stepId) ?? []).some((f) => f.severity !== 'info')
      const hasErrorMutatingReq = windowRequests.some(
        (r) =>
          r.sameOrigin &&
          ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method.toUpperCase()) &&
          r.status !== null &&
          r.status >= 400
      )
      const isMainEvent =
        Boolean(turn.submissionCtx?.isSubmission && verify.submissionVerified) ||
        Boolean(verify.hasNewPositiveFeedback) ||
        post.pathname !== obs.pathname ||
        post.dialogs.length !== obs.dialogs.length ||
        turn.attemptedLoginClickInTurn ||
        turn.attemptedOtpSubmitInTurn ||
        confirmedPostRegLoginInTurn
      const shouldCaptureStepScreenshot = isInternalStep
        ? stepHasFinding
        : stepIndex === 0 ||
          stepId === 'step_001' ||
          verify.verdict !== 'met' ||
          stepHasFinding ||
          hasErrorMutatingReq ||
          isMainEvent ||
          turn.executedActions.some((a) => a.type === 'scroll')

      let screenshotPath: string | undefined = undefined
      if (shouldCaptureStepScreenshot) {
        const shotFile = path.join(session.shotDir, `${stepId}.png`)
        await activePage
          .screenshot({
            path: shotFile,
            fullPage: false,
            mask: [activePage.locator('input[type="password"], [data-secret-masked="true"]')],
          })
          .catch(() => {})
        if (fs.existsSync(shotFile)) {
          screenshotPath = shotFile
        }
      }

      const isMultiStepFormRun =
        isCompleteProfileGoal ||
        obs.pageType === 'form_wizard' ||
        obs.pageType === 'form_progressive' ||
        /regist|sign[-_]?up|onboard|wizard/i.test(`${opts.config.goal} ${obs.pathname}`)

      const loggedDecision: AgentDecision = {
        ...decision,
        expect: effectiveExpect,
        itemUpdates: authPrereqPlan.filteredItemUpdates,
      }

      state.stepOutcomeById.set(stepId, {
        verdict: verify.verdict,
        detail: verify.detail,
        url: post.url,
      })
      if (turn.executedActions.length > 0 && verify.verdict === 'met') {
        state.lastMetStepByPath.set(normalizeRoutePath(post.url, post.url), stepId)
      }
      if (decision.checklistItemId) {
        const prevStats = state.itemStepStats.get(decision.checklistItemId) ?? { met: 0, nonMet: 0 }
        if (turn.executedActions.length > 0 && verify.verdict === 'met') {
          prevStats.met += 1
        } else {
          prevStats.nonMet += 1
          prevStats.lastNonMetDetail = verify.detail || scrubbedActionSummaries[0] || prevStats.lastNonMetDetail
          if (scrubbedBlockedReasons[0]) {
            prevStats.lastBlockedReason = scrubbedBlockedReasons[0]
          }
        }
        state.itemStepStats.set(decision.checklistItemId, prevStats)
      }

      const unlockZeroStandardChecksKey =
        ranZeroStandardChecks && turn.shouldSkipLockZeroStandardChecks
      const preRecordTriedKeys = unlockZeroStandardChecksKey
        ? new Set(memory.triedActionKeys)
        : undefined
      memory.record(
        obs.structuralFp,
        turn.executedActions,
        post.structuralFp,
        verify.verdict,
        loggedDecision,
        stepId,
        post.url,
        opts.config.budget.maxStepsPerItem,
        {
          rejectionNotes: pendingNotes,
          diff: verify.diffSummary,
          actionSummaries: scrubbedActionSummaries,
          detail: verify.detail,
          containerSig: turn.standardChecksContainerSig || currentFormContainerSig,
          ...(turn.lastFailedAction ? { failedAction: turn.lastFailedAction } : {}),
          activeFormContainerSig:
            post.forms.length > 0
              ? buildContainerSig(post.pathname, post.dialogs[0]?.title, post.forms[0]?.id)
              : currentFormContainerSig,
          isNavOrAuthStep: Boolean(
            post.pathname !== obs.pathname ||
              turn.executedActions.some((a) => a.type === 'navigate' || a.type === 'goBack') ||
              (obs.dialogs.length > post.dialogs.length &&
                !isLoginPromptVisible(post) &&
                !isOtpPromptVisible(post).visible &&
                turn.executedActions.some((a) => a.type === 'click' || a.type === 'press')) ||
              (turn.attemptedLoginClickInTurn &&
                !isLoginPromptVisible(post) &&
                !isOtpPromptVisible(post).visible) ||
              (turn.attemptedOtpSubmitInTurn && !isOtpPromptVisible(post).visible)
          ),
          internal: turn.executedActions.length === 0,
          pageHealthy:
            !post.mainContent?.isEmpty &&
            !postVisibleValidationErr &&
            !hasPageBlockingOutageOrChallenge(post, state),
          ...(isMultiStepFormRun
            ? {
                maxFormSteps: Math.max(
                  opts.config.budget.maxStepsPerItem,
                  Math.min(opts.config.budget.maxSteps - 4, isCompleteProfileGoal ? 45 : 38)
                ),
              }
            : {}),
          sigLookup: (a) =>
            'agentId' in a && a.agentId ? obs.elements.find((e) => e.id === a.agentId)?.sig : undefined,
        }
      )
      if (unlockZeroStandardChecksKey && preRecordTriedKeys) {
        for (const key of Array.from(memory.triedActionKeys)) {
          if (
            !preRecordTriedKeys.has(key) &&
            (/\bstandardChecks\b/i.test(key) ||
              (turn.executedActions.length > 0 &&
                turn.executedActions.every((a) => a.type === 'standardChecks')))
          ) {
            memory.triedActionKeys.delete(key)
          }
        }
      }
      if (unlockUploadRetryAfterRecord) {
        clearUploadTriedKeys(memory, obs, post, currentFormContainerSig)
      }
      if (
        regCredRecovery.unlockRegEmailFillAfterRecord ||
        regCredRecovery.unlockRegPasswordFillAfterRecord ||
        unlockPublicEmailRetryAfterRecord
      ) {
        unlockCredentialRetryKeys(memory, obs, post, {
          unlockRegEmailFill: regCredRecovery.unlockRegEmailFillAfterRecord,
          unlockRegPasswordFill: regCredRecovery.unlockRegPasswordFillAfterRecord,
          unlockPublicEmailRetry: unlockPublicEmailRetryAfterRecord,
          submissionAgentId: turn.submissionAgentId,
        })
      }
      if (turn.executedActions.length === 0 && scrubbedBlockedReasons.length > 0) {
        memory.note(scrubbedBlockedReasons.join('; '))
      }

      if (verify.verdict === 'met' && turn.ranNonSkippedStandardChecks > 0 && turn.stdFindings.length === 0) {
        const targetItem = decision.checklistItemId ? memory.item(decision.checklistItemId) : undefined
        if (
          targetItem &&
          (targetItem.status === 'pending' || targetItem.status === 'in_progress') &&
          inferItemKind(targetItem) === 'form_validation'
        ) {
          memory.transition(targetItem.id, 'passed', {
            stepId,
            reason: 'Form standard validation checks passed',
          })
          pendingNotes.push(
            `Checklist item ${targetItem.id} ("${targetItem.title}") passed via form standard validation checks — move on to the next open checklist item.`
          )
        }
      }

      applyAuthPrerequisitePostRecord({
        plan: authPrereqPlan,
        decision,
        stepId,
        goal: opts.config.goal,
        memory,
        state,
        pendingNotes,
      })
      syncPendingPrimaryWorkflowAfterAuth({
        planActive: authPrereqPlan.active,
        obs,
        executedActions: turn.executedActions,
        goal: opts.config.goal,
        memory,
        state,
      })

      if (confirmedPostRegLoginInTurn) {
        reconcilePostRegLoginConfirmation({
          verifyDetail: verify.detail,
          stepId,
          goal: opts.config.goal,
          memory,
          auth,
          pendingNotes,
          ledger: state.ledger,
        })
      }

      await hooks.onStep?.({
        stepId,
        index: stepIndex,
        decision: loggedDecision,
        actionSummaries: scrubbedActionSummaries,
        blockedReasons: scrubbedBlockedReasons,
        verify,
        preUrl: obs.url,
        postUrl: post.url,
        screenshotPath,
        durationMs: Date.now() - stepStart,
        internal: turn.executedActions.length === 0,
        executedActionsCount: turn.executedActions.length,
        ...(capturedFeedback.length > 0 ? { capturedFeedback } : {}),
      })
      await hooks.onChecklist?.(memory.scope)
      await hooks.onBudget?.(budget.snapshot())

      prevObs = obs
      prevTurnEndedWithFill =
        turn.executedActions.length > 0 &&
        turn.executedActions[turn.executedActions.length - 1].type === 'fill'
      state.lastTurnHadBlockedAction =
        turn.blockedReasons.length > 0 || Boolean(turn.lastFailedAction)
      state.lastTurnTransitionedView = didTurnTransitionView({
        preObs: obs,
        postObs: post,
        preViewKind: preView.kind,
        postViewKind: postView.kind,
        ledgerRole: ledgerStep.role,
        executedActions: turn.executedActions,
      })
      obs = post
      latestObs = post
      recordBrokenImages(post)
      if (!capturedPostAuthSiteSignals && auth.isVerifiedAuthenticated) {
        capturedPostAuthSiteSignals = true
        await recordSiteSignals(activePage)
      }

      const hasRemainingEmptyProfileSections = hasRemainingEmptySections(
        post,
        isCompleteProfileGoal,
        state.attemptedSectionTriggers
      )

      reconcileHonestItemStatuses(memory, state, opts.config.goal)

      const allItemsTerminal =
        memory.scope.items.length > 0 &&
        memory.scope.items.every((i) => i.status !== 'pending' && i.status !== 'in_progress')
      if (
        allItemsTerminal &&
        !authPrereqPlan.overrideGoalComplete &&
        !auth.isPostRegLoginVerify &&
        !regSubmitNeedsLoginVerify &&
        !hasRemainingEmptyProfileSections
      ) {
        reason = hasServerErrorFailedItem(memory.scope, state)
          ? 'blocked_by_site_error'
          : 'goal_complete'
        break
      }

      maybePushFinalSubmitNote(post, memory, pendingNotes, {
        isRegistrationGoal,
        isCompleteProfileGoal,
        attemptedSectionTriggers: state.attemptedSectionTriggers,
      })

      // Stall breaker: force a strategy switch first, then terminate as 'stuck' if state still does not change
      const stallRes = handleStallBreaker({
        memory,
        decision,
        stepId,
        postVisibleValidationErr,
        pendingHints,
        pendingNotes,
      })
      if (stallRes.status === 'stuck') {
        if (stallRes.siteErrNote) {
          if (!llmError) llmError = stallRes.siteErrNote
          await hooks.onChecklist?.(memory.scope)
        }
        reason = 'stuck'
        break
      }
    }
    const reconciled = reconcileHonestItemStatuses(memory, state, opts.config.goal)
    // Finalize any leftover in_progress items so finished runs never stay stuck on "Testing"
    let finalizedInProgress = false
    for (const item of memory.scope.items) {
      if (item.status !== 'in_progress') continue
      item.status = 'blocked'
      if (!item.note || !item.note.trim()) {
        item.note = `Run ended (${reason}) before this check finished.`
      }
      finalizedInProgress = true
    }
    if (reconciled || finalizedInProgress) {
      await hooks.onChecklist?.(memory.scope)
    }
  } finally {
    // 4. Final cleanup (Site Info, AI usage finalization, session persistence, browser close)
    session.context.off('page', onNewPage)
    // Non-blocking passive Site Info assembly (never fails run teardown)
    try {
      if (!activePage.isClosed()) {
        const lastSnap = siteSignalsList[siteSignalsList.length - 1]
        if (!lastSnap || lastSnap.url !== activePage.url()) {
          await recordSiteSignals(activePage)
        }
      }
      const safeCookies = await captureSafeCookieFlags(session.context)
      const mergedNetwork = mergeSiteTelemetry(
        allTelemetries.map((t) => t.getSiteTelemetry())
      )
      siteInfo = buildSiteInfoSummary({
        targetUrl: opts.startUrl || opts.policy.baseUrl,
        network: mergedNetwork,
        signalsList: siteSignalsList,
        cookies: safeCookies,
        brokenImages: runBrokenImages,
        vault: opts.vault,
      })
    } catch {
      // Never block cleanup or report persistence if Site Info extraction fails
    }
    // Finalize run token & credit usage on both passed and failed/stopped runs without blocking cleanup
    try {
      const finalized = usageTracker.finalize()
      if (finalized.totalCalls > 0) usage = finalized
    } catch {
      // Never block cleanup or report persistence if usage finalization fails
    }
    // Only persist storageState when verified authenticated and not terminated by auth/error/challenge/cancel
    const nonSaveReasons = new Set<string>([
      'auth_lost',
      'llm_failure',
      'cancelled',
      'fatal_error',
      'blocked_by_challenge',
    ])
    const canSaveSession =
      auth.isVerifiedAuthenticated &&
      !nonSaveReasons.has(reason) &&
      (!latestObs || (!isLoginPromptVisible(latestObs) && !isOtpPromptVisible(latestObs).visible))
    videoPath = await session.close({
      saveStorageState: canSaveSession,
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
    ...(siteInfo ? { siteInfo } : {}),
    ...(usage ? { usage } : {}),
  }
}
