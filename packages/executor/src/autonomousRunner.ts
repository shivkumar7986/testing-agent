import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Page } from 'playwright'
import type {
  AgentAction,
  AgentDecision,
  ApprovalPrompt,
  AutonomousConfig,
  CapturedRegistrationCredential,
  CredentialPrompt,
  Finding,
  OtpPrompt,
  RecordedLocator,
  RecordedStep,
  SavedCredentialOption,
  TerminationReason,
  TestScope,
} from '@testing-agent/shared'
import {
  buildContainerSig,
  decideStep,
  FrontierCache,
  inferItemKind,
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
  wantsVision,
  type Observation,
} from './autonomous/observe'
import { ActionPolicy } from './autonomous/policy'
import { attachTelemetry } from './autonomous/telemetry'
import {
  collectFeedback,
  verifyExpectation,
  type PageFeedback,
  type VerifyContext,
  type VerifyOutcome,
} from './autonomous/verify'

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
  onCredentialNeeded?: (prompt: CredentialPrompt) => Promise<{
    ok: boolean
    username?: string
    password?: string
    useDummy?: boolean
    cancelled?: boolean
  }>
  onOtpNeeded?: (prompt: OtpPrompt) => Promise<{
    ok: boolean
    code?: string
    cancelled?: boolean
  }>
  onRegistrationCredentialsCaptured?: (cred: CapturedRegistrationCredential) => Promise<void> | void
  shouldCancel?: () => Promise<boolean> | boolean
}

export type LaunchedSession = Awaited<ReturnType<typeof launchSession>>

export interface AutonomousRunOptions {
  runId: string
  runNumber?: number
  taskTitle?: string
  websiteId?: string
  websiteName?: string
  availableCredentials?: SavedCredentialOption[]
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
  preparedSession?: {
    session: LaunchedSession
    telemetry: ReturnType<typeof attachTelemetry>
    initialObservation: Observation
    autoLoggedIn?: boolean
  }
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
  page: Page,
  telemetry: ReturnType<typeof attachTelemetry>,
  vault?: SecretVault,
  opts?: { detectEmptySections?: boolean; skipSettle?: boolean }
): Promise<Observation> {
  try {
    return await observe(page, telemetry, vault, opts)
  } catch (err: any) {
    const msg = String(err?.message || '')
    if (/execution context was destroyed|cannot find context/i.test(msg)) {
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {})
      await page.waitForTimeout(300)
      return await observe(page, telemetry, vault, opts)
    }
    throw err
  }
}

async function maybeAutoLogin(page: Page, autoAuth?: RunOptions['autoAuth']): Promise<boolean> {
  if (!autoAuth) return false
  let currentPath = ''
  let loginPath = ''
  try {
    currentPath = new URL(page.url()).pathname.replace(/\/+$/, '').toLowerCase()
    loginPath = new URL(autoAuth.loginUrl, page.url()).pathname.replace(/\/+$/, '').toLowerCase()
  } catch {
    return false
  }
  if (/\/(add|edit|create|update|profile|change[-_]?password|reset[-_]?password|regist|sign[-_]?up)(\/|$)/i.test(currentPath)) {
    return false
  }
  const hasPassword = await page.locator('input[type="password"]:visible').count().catch(() => 0)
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

  const preUrl = page.url()
  await submitLoginForm(page, autoAuth).catch(() => {})
  await page
    .waitForFunction(
      (startUrl) =>
        window.location.href !== startUrl ||
        Array.from(document.querySelectorAll('input[type="password"]')).filter((el) => {
          const s = window.getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
        }).length === 0,
      preUrl,
      { timeout: 3500 }
    )
    .catch(() => {})
  return true
}

async function gotoWithFallback(page: Page, target: string, timeoutMs = 30_000): Promise<void> {
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
  } catch (err: any) {
    if (!/timeout/i.test(String(err?.message || err))) throw err
    await page.goto(target, { waitUntil: 'commit', timeout: 15_000 })
    await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {})
  }
}

function clearClickLocks(keys: Set<string>, fingerprints: string[], clearAllClicks = false): void {
  const prefixes = fingerprints.map((fp) => `${fp}|click|`)
  for (const key of Array.from(keys)) {
    if ((clearAllClicks && key.includes('|click|')) || prefixes.some((p) => key.startsWith(p))) {
      keys.delete(key)
    }
  }
}

function isPasswordInputElement(e: Observation['elements'][number]): boolean {
  return e.widget === 'password' || (e.role === 'textbox' && /\bpassword\b/i.test(e.name || ''))
}

function isLoginPromptVisible(obs: Observation): boolean {
  const dialogEls = obs.dialogs.length > 0 ? obs.elements.filter((e) => e.inDialog) : []
  const dialogPwdCount = dialogEls.filter(isPasswordInputElement).length
  const scopeEls =
    obs.dialogs.length > 0
      ? dialogEls
      : dialogPwdCount > 0
        ? dialogEls
        : obs.elements
  const passwordCount = scopeEls.filter(isPasswordInputElement).length
  const hasLoginModal = obs.dialogs.some((d) => /\b(log\s*in|sign\s*in)\b/i.test(d.title || ''))
  const isRegRoute = /regist|sign[-_]?up|create[-_]?account/i.test(obs.pathname || '')
  const hasRegHeading = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].some((h) =>
    /\b(regist|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?(?:individual\s+|business\s+|new\s+)?account|join\s+us)\b/i.test(
      h
    )
  )

  if (passwordCount === 0) {
    if ((isRegRoute || hasRegHeading) && !hasLoginModal) return false
    const hasLoginContext =
      /(login|sign[-_]?in|auth)/i.test(obs.pathname || '') ||
      hasLoginModal ||
      obs.headings.some((h) => /^\s*(sign\s*in|log\s*in|member\s*login|account\s*login)\s*$/i.test(h)) ||
      obs.forms.some((f) => /\b(sign\s*in|log\s*in)\b/i.test(`${f.id || ''} ${f.nextBtn?.name || ''}`)) ||
      scopeEls.some(
        (e) =>
          e.region !== 'header' &&
          e.region !== 'footer' &&
          /\b(forgot\s+password|sign\s*in\s+with\s+google|not\s+registered|join\s+us)\b/i.test(e.name || '')
      )
    if (!hasLoginContext) return false
    const hasIdentifierInput = scopeEls.some(
      (e) =>
        e.region !== 'footer' &&
        e.widget !== 'search' &&
        !/\b(search|find|query|city|location|keyword|newsletter|subscribe)\b/i.test(e.name || '') &&
        (e.widget === 'email' ||
          (e.role === 'textbox' &&
            /\b(email|e-mail|user\s*name|phone|login|account)\b/i.test(e.name || '')))
    )
    const hasStepOneBtn = scopeEls.some(
      (e) =>
        e.region !== 'header' &&
        e.region !== 'footer' &&
        ['button', 'submit', 'link', 'div', 'span'].includes(e.role) &&
        /^\s*(continue|next|sign\s*in|log\s*in|login)\s*$/i.test(e.name || '') &&
        !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
    )
    return hasIdentifierInput && hasStepOneBtn
  }

  if (passwordCount !== 1) return false

  const hasLoginSubmit =
    obs.forms.some((f) => /\b(log\s*in|sign\s*in)\b/i.test(f.nextBtn?.name || '')) ||
    scopeEls.some(
      (e) =>
        (e.role === 'button' || e.role === 'submit') &&
        /\b(log\s*in|sign\s*in)\b/i.test(e.name || '') &&
        !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
    )
  if (isRegRoute && !hasLoginModal) return false

  return obs.pageType === 'auth' || hasLoginModal || hasLoginSubmit
}

function isRegistrationPromptVisible(obs: Observation): boolean {
  const scopeEls =
    obs.dialogs.length > 0 ? obs.elements.filter((e) => e.inDialog) : obs.elements
  const contextText = [
    obs.pathname || '',
    ...obs.dialogs.map((d) => d.title || ''),
    ...obs.headings,
  ].join(' ')
  const matchesRegContext =
    /\b(regist|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?(?:individual\s+|business\s+|new\s+)?account|join\s+us)\b/i.test(
      contextText
    )
  if (!matchesRegContext) return false

  const hasRegInput = scopeEls.some(
    (e) =>
      e.widget === 'email' ||
      e.widget === 'password' ||
      (e.role === 'textbox' && /\b(email|name|user\s*name|phone)\b/i.test(e.name || ''))
  )
  if (!hasRegInput) return false

  const passwordCount = scopeEls.filter(isPasswordInputElement).length
  const hasExplicitRegHeading =
    /\b(sign[\s-]*up|regist|create\s+(?:your\s+|an?\s+)?(?:individual\s+|business\s+|new\s+)?account|join\s+us)\b/i.test(
      [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].join(' ')
    )
  const hasLoginBtnOnly = scopeEls.some(
    (e) =>
      (e.role === 'button' || e.role === 'submit') &&
      /\b(log\s*in|sign\s*in)\b/i.test(e.name || '') &&
      !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
  )
  if (passwordCount === 1 && hasLoginBtnOnly && !hasExplicitRegHeading) {
    return false
  }
  return true
}

function isOtpPromptVisible(obs: Observation): { visible: boolean; length?: number; hint?: string } {
  const scopeEls =
    obs.dialogs.length > 0
      ? obs.elements.filter((e) => e.inDialog)
      : obs.elements.filter((e) => e.region === 'main' || e.region === 'modal')

  const otpGroupEl = scopeEls.find((e) => e.widget === 'otp_group')
  if (otpGroupEl) {
    const lenMatch = otpGroupEl.actionHint?.match(/\botpLen=(\d+)/)
    const parsedLen = lenMatch ? Number(lenMatch[1]) : undefined
    const safeLen =
      parsedLen !== undefined && parsedLen >= 4 && parsedLen <= 10 ? parsedLen : undefined
    const hint = (obs.dialogs[0]?.title || obs.headings[0] || otpGroupEl.name || '').trim().slice(0, 160)
    return {
      visible: true,
      ...(safeLen ? { length: safeLen } : {}),
      ...(hint ? { hint } : {}),
    }
  }

  const contextBlob = [
    ...obs.dialogs.map((d) => d.title || ''),
    ...obs.headings,
    ...obs.alerts,
    (obs.bodyTextSample || '').slice(0, 1500),
  ].join(' ')
  const otpRe =
    /\b(otp|one[- ]time\s+(?:password|code|pin)|verification\s+code|verify\s+(?:your\s+)?(?:email|phone|mobile|number|account)|enter\s+(?:the\s+)?(?:\d[- ]?digit\s+)?code|resend\s+(?:otp|code))\b/i
  const nonOtpRe =
    /\b(captcha|security\s+code|re-?captcha|human|zip|postal|pin\s*code|cvv|cvc)\b/i
  const explicitOtpPhraseRe = /\b(one[- ]time|otp|verification\s+code)\b/i
  const excludedFieldRe =
    /\b(email|password|name|phone|mobile|address|city|zip|postal|captcha|security\s+code|cvv|cvc)\b/i
  const headingBlob = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].join(' ')
  const contextMatchesOtp = otpRe.test(contextBlob)

  for (const el of scopeEls) {
    if (
      el.role !== 'textbox' ||
      el.widget === 'password' ||
      el.widget === 'email' ||
      el.widget === 'search'
    ) {
      continue
    }
    const elName = el.name || ''
    if (excludedFieldRe.test(elName)) continue
    const elMatchesOtp = otpRe.test(elName)
    if (!elMatchesOtp && !contextMatchesOtp) continue

    const blockedByNonOtp =
      (nonOtpRe.test(elName) || nonOtpRe.test(headingBlob)) &&
      !explicitOtpPhraseRe.test(`${elName} ${headingBlob}`)
    if (blockedByNonOtp) continue

    const maxLen = el.constraints?.maxLength
    const safeLen =
      typeof maxLen === 'number' && maxLen >= 4 && maxLen <= 10 ? maxLen : undefined
    const hint = (obs.dialogs[0]?.title || obs.headings[0] || elName || '').trim().slice(0, 160)
    return {
      visible: true,
      ...(safeLen ? { length: safeLen } : {}),
      ...(hint ? { hint } : {}),
    }
  }

  return { visible: false }
}

function inferRegistrationRoleName(goal: string, url: string, title: string): string {
  const blob = `${goal} ${url} ${title}`
  if (/\b(employer|recruiter)\b/i.test(blob)) return 'Employer'
  if (/\b(admin|administrator)\b/i.test(blob)) return 'Admin'
  return 'User'
}

function normOrigin(raw: string): string {
  const u = new URL(raw)
  return `${u.protocol}//${u.host.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()}`
}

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
  } = {}
): Promise<{
  session: LaunchedSession
  telemetry: ReturnType<typeof attachTelemetry>
  url: string
  observationText: string
  observation: Observation
  autoLoggedIn?: boolean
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
    const autoLoggedIn = await maybeAutoLogin(session.page, opts.autoAuth)
    if (autoLoggedIn) {
      await gotoWithFallback(session.page, target, 30_000).catch(() => {})
      await session.page.waitForTimeout(400)
    }
    const observation = await observe(session.page, telemetry, opts.vault)
    return {
      session,
      telemetry,
      url: observation.url,
      observationText: serializeObservation(observation),
      observation,
      autoLoggedIn,
    }
  } catch (err) {
    await session.close({ saveStorageState: false }).catch(() => {})
    throw err
  }
}

export async function runAutonomous(
  opts: AutonomousRunOptions,
  hooks: AutonomousHooks = {}
): Promise<AutonomousRunResult> {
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
  const actionPolicy = new ActionPolicy(
    opts.config.safety,
    opts.scope,
    origin,
    opts.loginPath,
    opts.config.formValidation
  )
  const budget = new Budget(opts.config.budget)
  const memory = new RunMemory(opts.scope)
  const frontier = new FrontierCache()
  const recordedSteps: RecordedStep[] = []
  const runStartedAt = Date.now()

  let reason: TerminationReason = 'budget_steps'
  let llmError: string | undefined
  let videoPath: string | undefined
  let activePage: Page = session.page
  let activeTelemetry: ReturnType<typeof attachTelemetry>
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

  try {
    let obs: Observation

    if (opts.preparedSession) {
      activeTelemetry = opts.preparedSession.telemetry
      obs = opts.preparedSession.initialObservation
      if (opts.preparedSession.autoLoggedIn) {
        memory.hasCompletedLogin = true
      }
    } else {
      activeTelemetry = attachTelemetry(activePage, origin)
      const target = resolveTargetUrl(opts.startUrl, opts.policy.baseUrl)
      await gotoWithFallback(activePage, target, 30_000)
      await activePage.waitForTimeout(400)

      if (await maybeAutoLogin(activePage, opts.autoAuth)) {
        memory.hasCompletedLogin = true
        await gotoWithFallback(activePage, target, 30_000).catch(() => {})
        await activePage.waitForTimeout(400)
      }
      obs = await observe(activePage, activeTelemetry, opts.vault, {
        detectEmptySections: isCompleteProfileGoal,
      })
    }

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
    let lastVerdict: 'met' | 'not_met' | 'unclear' | undefined
    let nudgedValidationFormKey = ''
    let attemptedSubmitClick = false
    let filledFieldInDialog = false
    const confirmedUploadKeys = new Set<string>()
    let lastUploadTargetKey = ''
    const navTransitionCounts = new Map<string, number>()
    const normalizeSectionKey = (s: string) =>
      s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    const makeUploadKey = (pathname: string, sig?: string, label?: string) =>
      `${pathname}|${(sig || label || 'upload').toLowerCase()}`
    const attemptedSectionTriggers = new Set<string>()
    let activeEmptySectionKey = ''
    let emptySectionFinishNudges = 0

    const regCapture = {
      email: '',
      username: '',
      password: '',
      sawConfirmPassword: false,
      sawRegRoute: false,
      saved: false,
    }
    const authPromptState: {
      login: 'unresolved' | 'ready' | 'cancelled'
      reg: 'unresolved' | 'provided' | 'dummy'
      otp: 'idle' | 'ready' | 'cancelled'
    } = {
      login: 'unresolved',
      reg: 'unresolved',
      otp: 'idle',
    }
    let activeLoginLabel = ''
    let loginCredRetries = 0
    let liveAutoReloginCount = 0
    let hasCompletedLiveLogin = false
    let lastLoginFailureReason = ''
    const hasRegistrationGoal =
      /\b(new\s+user|fresh\s+user|sign\s*up|register|registration|create\s+account)\b/i.test(
        opts.config.goal
      )
    let activeRegEmail = ''
    let regCompletedInRun = false
    let otpPromptKey = ''
    let otpRetries = 0
    let lastOtpFailureReason = ''

    const maybeEmitCapturedRegistration = async (sourceUrl: string, pageTitle: string) => {
      if (
        !memory.hasSubmittedForm ||
        regCapture.saved ||
        !(regCapture.sawRegRoute || regCapture.sawConfirmPassword) ||
        !regCapture.password ||
        !(regCapture.email || regCapture.username)
      ) {
        return
      }
      regCapture.saved = true
      regCompletedInRun = true
      const capturedUsername = regCapture.email || regCapture.username
      opts.vault.set('active.username', capturedUsername)
      opts.vault.set('active.password', regCapture.password)
      const roleName = inferRegistrationRoleName(opts.config.goal, sourceUrl, pageTitle)
      try {
        await hooks.onRegistrationCredentialsCaptured?.({
          username: capturedUsername,
          password: regCapture.password,
          roleName,
          sourceUrl,
        })
      } catch {
        // Keep autonomous run resilient if credential persistence fails
      }
    }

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

      if (activePage.isClosed()) {
        const openPages = session.context.pages().filter((p) => !p.isClosed())
        activePage = openPages[openPages.length - 1] || session.page
        if (!activePage.isClosed()) {
          activeTelemetry = attachTelemetry(activePage, origin)
        }
      }

      if (await maybeAutoLogin(activePage, opts.autoAuth)) {
        obs = await safeObserve(activePage, activeTelemetry, opts.vault, {
          detectEmptySections: isCompleteProfileGoal,
        })
        if (await activePage.locator('input[type="password"]:visible').count().catch(() => 0)) {
          reason = 'auth_lost'
          break
        }
        memory.hasCompletedLogin = true
      } else if (!opts.autoAuth && authPromptState.login === 'ready' && isLoginPromptVisible(obs)) {
        if (loginCredRetries >= 2) {
          reason = 'auth_lost'
          break
        }
        if (hasCompletedLiveLogin && liveAutoReloginCount < 1) {
          pendingNotes.push(
            `Session expired mid-run. Re-authenticate using existing LOGIN CREDENTIALS READY (account: ${activeLoginLabel}) with valueRef "secret:active.username" and "secret:active.password".`
          )
        }
      }

      const stepStart = Date.now()
      const stepId = `step_${String(stepIndex + 1).padStart(3, '0')}`
      const currentFormContainerSig =
        obs.forms.length > 0
          ? buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id)
          : undefined
      const cachedFrontier = frontier.update(obs, memory.triedActionKeys, stepIndex)
      if (prevObs && memory.visitedFingerprints.has(obs.fingerprint) && cachedFrontier.untriedElementIds.length > 0) {
        pendingNotes.push(
          `Known state (${cachedFrontier.untriedElementIds.length} untried controls: ${cachedFrontier.untriedElementIds.slice(0, 6).join(', ')}).`
        )
      }

      // Auto-nudge when a form's Submit button becomes visible while a validation checklist item is still open
      if (opts.config.formValidation !== 'off') {
        const readyForm = obs.forms.find((f) => Boolean(f.submitId))
        if (readyForm?.submitId) {
          const formSig = buildContainerSig(obs.pathname, obs.dialogs[0]?.title, readyForm.id)
          const openValItem = memory.getOpenValidationItem(formSig)
          if (openValItem) {
            const formKey = `${formSig}|${readyForm.id}`
            if (nudgedValidationFormKey !== formKey) {
              nudgedValidationFormKey = formKey
              const btnLabel = readyForm.nextBtn?.name ? ` "${readyForm.nextBtn.name}"` : ''
              pendingNotes.push(
                `VALIDATION REMINDER: Submit button ${readyForm.submitId}${btnLabel} is now visible and ${openValItem.id} ("${openValItem.title}") has not been validated yet. Run { "type": "standardChecks", "formAgentId": "${readyForm.submitId}" } BEFORE clicking Submit.`
              )
            }
          }
        }
      }

      const promptForRegistrationCreds = async (
        customReason?: string
      ): Promise<'provided' | 'dummy' | 'run_cancelled'> => {
        if (opts.onFrame) {
          const buf = await activePage.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
          if (buf) opts.onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
        }
        const credRes = hooks.onCredentialNeeded
          ? await hooks.onCredentialNeeded({
              requestId: crypto.randomUUID(),
              runId: opts.runId,
              runNumber: opts.runNumber,
              taskTitle: opts.taskTitle,
              websiteId: opts.websiteId || '',
              websiteName: opts.websiteName || 'Target Website',
              purpose: 'registration',
              mode: 'input',
              allowSkipToDummy: true,
              savedCredentials: [],
              reason:
                customReason ||
                'Enter email and password to register with your own account (saved after signup succeeds), or skip to use dummy details.',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            })
          : { ok: false, useDummy: true }
        if (await hooks.shouldCancel?.()) {
          return 'run_cancelled'
        }
        if (credRes?.ok) {
          authPromptState.reg = 'provided'
          activeRegEmail = credRes.username || ''
          regCapture.email = activeRegEmail
          regCapture.password = credRes.password || ''
          regCapture.sawRegRoute = true
          pendingNotes.push(
            `REGISTRATION CREDENTIALS READY (email: ${activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
          )
          return 'provided'
        }
        authPromptState.reg = 'dummy'
        pendingNotes.push(
          'User skipped custom registration credentials. Proceed with a unique dummy email (e.g. qa_user4821@example.com) and strong password (e.g. QaPass123!).'
        )
        return 'dummy'
      }

      const promptForLoginCreds = async (
        customReason?: string
      ): Promise<'ready' | 'cancelled' | 'run_cancelled'> => {
        if (!hooks.onCredentialNeeded) {
          authPromptState.login = 'cancelled'
          pendingNotes.push(
            'Login credentials unavailable. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
          )
          return 'cancelled'
        }
        if (opts.onFrame) {
          const buf = await activePage.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
          if (buf) opts.onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
        }
        const savedCreds = opts.availableCredentials ?? []
        const credRes = await hooks.onCredentialNeeded({
          requestId: crypto.randomUUID(),
          runId: opts.runId,
          runNumber: opts.runNumber,
          taskTitle: opts.taskTitle,
          websiteId: opts.websiteId || '',
          websiteName: opts.websiteName || 'Target Website',
          purpose: 'login',
          mode: savedCreds.length > 0 ? 'select' : 'input',
          allowSkipToDummy: false,
          savedCredentials: savedCreds,
          reason: lastLoginFailureReason
            ? `Previous login failed (${lastLoginFailureReason}). Select a different account or enter valid credentials.`
            : customReason ||
              (savedCreds.length > 0
                ? 'Select or confirm which saved credentials to use for login.'
                : 'No saved credentials found for this website. Enter login credentials to continue.'),
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        })
        if (await hooks.shouldCancel?.()) {
          return 'run_cancelled'
        }
        if (credRes?.ok) {
          authPromptState.login = 'ready'
          activeLoginLabel = credRes.username || ''
          lastLoginFailureReason = ''
          pendingNotes.push(
            `LOGIN CREDENTIALS READY (account: ${activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
          )
          return 'ready'
        }
        authPromptState.login = 'cancelled'
        pendingNotes.push(
          'User skipped/cancelled or timed out providing login credentials. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
        )
        return 'cancelled'
      }

      const promptForOtpCode = async (
        curObs: Observation,
        toolOpts?: { length?: number; hint?: string; reason?: string }
      ): Promise<'ready' | 'cancelled' | 'run_cancelled'> => {
        const key = `${curObs.pathname}|${curObs.dialogs[0]?.title || 'main'}`
        const otpDet = isOtpPromptVisible(curObs)
        if (!hooks.onOtpNeeded) {
          authPromptState.otp = 'cancelled'
          otpPromptKey = key
          pendingNotes.push(
            'OTP input handler unavailable. Do not guess an OTP; mark OTP-dependent checklist items as blocked.'
          )
          return 'cancelled'
        }
        if (opts.onFrame) {
          const buf = await activePage.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
          if (buf) opts.onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
        }
        const otpRes = await hooks.onOtpNeeded({
          requestId: crypto.randomUUID(),
          runId: opts.runId,
          websiteId: opts.websiteId || '',
          websiteName: opts.websiteName || 'Target Website',
          runNumber: opts.runNumber,
          taskTitle: opts.taskTitle,
          length: toolOpts?.length ?? otpDet.length,
          hint: toolOpts?.hint ?? otpDet.hint,
          reason: lastOtpFailureReason
            ? `Previous OTP failed (${lastOtpFailureReason}). Enter a fresh verification code.`
            : toolOpts?.reason || 'This page requires a verification code (OTP) to continue.',
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        })
        if (await hooks.shouldCancel?.()) {
          return 'run_cancelled'
        }
        if (otpRes?.ok) {
          authPromptState.otp = 'ready'
          otpPromptKey = key
          lastOtpFailureReason = ''
          pendingNotes.push(
            'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
          )
          return 'ready'
        }
        authPromptState.otp = 'cancelled'
        otpPromptKey = key
        pendingNotes.push(
          'User skipped/cancelled or timed out providing the OTP. Do not guess an OTP; mark OTP-dependent checklist items as blocked.'
        )
        return 'cancelled'
      }

      if (
        hasRegistrationGoal &&
        authPromptState.reg === 'unresolved' &&
        hooks.onCredentialNeeded &&
        isRegistrationPromptVisible(obs)
      ) {
        const outcome = await promptForRegistrationCreds()
        if (outcome === 'run_cancelled') {
          reason = 'cancelled'
          break
        }
      } else if (authPromptState.reg === 'provided' && isRegistrationPromptVisible(obs)) {
        pendingNotes.push(
          `REGISTRATION CREDENTIALS READY (email: ${activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
        )
      }

      const waitingForRegistrationFirst = hasRegistrationGoal && !regCompletedInRun
      if (
        authPromptState.login === 'unresolved' &&
        !waitingForRegistrationFirst &&
        hooks.onCredentialNeeded &&
        isLoginPromptVisible(obs)
      ) {
        const outcome = await promptForLoginCreds()
        if (outcome === 'run_cancelled') {
          reason = 'cancelled'
          break
        }
      } else if (authPromptState.login === 'ready' && isLoginPromptVisible(obs)) {
        pendingNotes.push(
          `LOGIN CREDENTIALS READY (account: ${activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
        )
      }

      const currentOtpKey = `${obs.pathname}|${obs.dialogs[0]?.title || 'main'}`
      if (otpPromptKey && currentOtpKey !== otpPromptKey && authPromptState.otp !== 'idle') {
        authPromptState.otp = 'idle'
        otpPromptKey = ''
        otpRetries = 0
        lastOtpFailureReason = ''
      }
      const otpCheck = isOtpPromptVisible(obs)
      if (authPromptState.otp === 'idle' && hooks.onOtpNeeded && otpCheck.visible) {
        const outcome = await promptForOtpCode(obs)
        if (outcome === 'run_cancelled') {
          reason = 'cancelled'
          break
        }
      } else if (authPromptState.otp === 'ready' && otpCheck.visible) {
        pendingNotes.push(
          'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
        )
      }

      const lockedClickIds = new Set<string>()
      for (const el of obs.elements) {
        if (memory.alreadyTried(obs.fingerprint, { type: 'click', agentId: el.id }, el.sig)) {
          lockedClickIds.add(el.id)
        }
      }
      const uploadPathPrefix = `${obs.pathname}|`
      const confirmedUploadSigs = new Set<string>()
      for (const key of confirmedUploadKeys) {
        if (key.startsWith(uploadPathPrefix)) {
          confirmedUploadSigs.add(key.slice(uploadPathPrefix.length))
        }
      }
      const observationText = serializeObservation(obs, { confirmedUploadSigs, lockedClickIds })

      const useVision = wantsVision(
        opts.config.vision,
        opts.provider.capabilities.vision,
        obs,
        lastVerdict,
        { stepIndex, prevObs }
      )
      const screenshotBase64 = useVision ? await captureMaskedVisionJpeg(activePage) : undefined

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
        reportedIssues: llmRes.data.reportedIssues ?? [],
      }

      const finishAction = decision.actions.find((a) => a.type === 'finish')
      if (finishAction) {
        if (
          isCompleteProfileGoal &&
          obs.dialogs.length === 0 &&
          budget.stepsLeft() >= 6 &&
          emptySectionFinishNudges < 3
        ) {
          const remainingGaps = (obs.emptySections || []).filter(
            (g) =>
              !attemptedSectionTriggers.has(normalizeSectionKey(g.section)) &&
              (!g.triggerId || !lockedClickIds.has(g.triggerId))
          )
          if (remainingGaps.length >= 2) {
            emptySectionFinishNudges++
            const gapList = remainingGaps
              .slice(0, 6)
              .map(
                (g) =>
                  `${g.section}${g.triggerId ? ` (${g.triggerId} "${(g.triggerLabel || '').replace(/"/g, '')}")` : ''}`
              )
              .join(', ')
            pendingNotes.push(
              `Profile is still incomplete — ${remainingGaps.length} empty section(s) remain untouched: [${gapList}]. Open and fill/upload them one by one (click the trigger, complete the modal/inline fields, and click Add/Save) before calling finish.`
            )
            await hooks.onChecklist?.(memory.scope)
            await hooks.onBudget?.(budget.snapshot())
            stepIndex--
            continue
          }
        }

        const alreadyAppliedVisible =
          !attemptedSubmitClick &&
          !memory.hasSubmittedForm &&
          (obs.elements.some((e) => /^(already\s+applied|applied)$/i.test((e.name || '').trim())) ||
            obs.alerts.some((a) => /\balready\s+applied\b/i.test(a)))

        const updateRejections: string[] = []
        memory.applyItemUpdates(decision.itemUpdates, updateRejections, currentFormContainerSig)
        if (updateRejections.length) pendingNotes.push(...updateRejections)

        const open = memory.scope.items.filter(
          (i) => i.status === 'pending' || i.status === 'in_progress'
        )
        if (open.length && finishRejections < 2 && budget.stepsLeft() > 1) {
          finishRejections++
          const extra = updateRejections.length ? ` Reason: ${updateRejections.join(' ')}` : ''
          const msg = `finish rejected: ${open.length} item(s) unresolved (${open.map((i) => i.id).join(', ')}). Test them now, or mark each failed/blocked with a specific reason why it could not be tested.${extra}`
          pendingNotes.push(msg)
          // Do not emit an orphan StepLog for internal finish retries (avoids phantom Test Case cards in UI)
          await hooks.onChecklist?.(memory.scope)
          await hooks.onBudget?.(budget.snapshot())
          stepIndex--
          continue
        }
        const hadForcedOpenItems = open.length > 0
        for (const i of open) {
          i.status = 'blocked'
          const isMutatingSubmission = inferItemKind(i) === 'form_submit'
          i.note =
            alreadyAppliedVisible && isMutatingSubmission
              ? 'Already applied/completed for this account before submission (status already showed "Applied" after login), so the application form did not open in this run.'
              : !i.evidenceStepIds || i.evidenceStepIds.length === 0
                ? 'Not attempted before finish'
                : memory.getLastNonMetDetailForItem(i) || 'Not confirmed passed before finish'
        }
        const post = await safeObserve(activePage, activeTelemetry, opts.vault, {
          detectEmptySections: isCompleteProfileGoal,
        })
        const finishSummary = opts.vault.scrub(
          finishAction.type === 'finish' ? finishAction.summary : 'Finished'
        )
        const verify: VerifyOutcome = {
          verdict: 'met',
          detail: opts.vault.scrub(
            finishAction.type === 'finish' ? finishAction.summary : 'Completed'
          ),
          findings: [],
        }
        const finishModelFindings: Finding[] = (decision.reportedIssues || [])
          .filter((iss) => iss.category !== 'console_network')
          .map((iss) => ({
            id: crypto.randomUUID(),
            category: iss.category,
            severity: iss.severity,
            title: opts.vault.scrub(iss.title).slice(0, 160),
            detail: opts.vault.scrub(iss.detail).slice(0, 1000),
            source: 'model',
            stepId,
            checklistItemId: decision.checklistItemId,
            url: post.url,
            fingerprint: post.fingerprint,
            evidence: {},
          }))
        await emitUniqueFindings(finishModelFindings)
        memory.record(
          obs.fingerprint,
          [finishAction],
          post.fingerprint,
          verify.verdict,
          decision,
          stepId,
          post.url,
          opts.config.budget.maxStepsPerItem,
          {
            skipItemUpdates: true,
            actionSummaries: [finishSummary],
            detail: verify.detail,
          }
        )
        await hooks.onStep?.({
          stepId,
          index: stepIndex,
          decision,
          actionSummaries: [finishSummary],
          blockedReasons: [],
          verify,
          preUrl: obs.url,
          postUrl: post.url,
          durationMs: Date.now() - stepStart,
        })
        await hooks.onChecklist?.(memory.scope)
        await hooks.onBudget?.(budget.snapshot())
        reason = hadForcedOpenItems ? 'finished_with_open_items' : 'goal_complete'
        break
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

      const executedActions: AgentAction[] = []
      const stepCaptures: Array<{
        action: AgentAction
        locator?: RecordedLocator
        framePath?: string[]
        url: string
        isPassword?: boolean
      }> = []
      const actionSummaries: string[] = []
      const blockedReasons: string[] = []
      const skippedLabels: string[] = []
      const stdFindings: Finding[] = []
      let ranStandardChecksCount = 0
      let standardChecksContainerSig = ''
      let submissionCtx: VerifyContext | undefined
      const currentObs = obs
      let mutatedInTurn = false
      let actedInsideDialog = false
      let batchTruncated = false
      let uploadedDirectlyInTurn = false
      let uploadedTargetKeyInTurn = ''
      let clickedCropConfirmInTurn = false
      let attemptedLoginClickInTurn = false
      let attemptedOtpSubmitInTurn = false
      let lastActionSettled = false
      let requestedPromptResult: { summary: string } | null = null
      let turnPreFeedback: PageFeedback | undefined
      let submissionPreFeedback: PageFeedback | undefined
      let lastActionStartedAt = 0
      let lastActionEndedAt = 0
      let submissionActionStartedAt = 0
      let submissionActionEndedAt = 0
      let submissionAgentId: string | undefined
      let preActionDrained = false

      const filledFormCount = currentObs.formState.filter((s) => /:1($|:|!)/.test(s)).length
      const currentBasePath = currentObs.pathname.split('?')[0].replace(/\/+$/, '').toLowerCase()

      for (let actionIdx = 0; actionIdx < decision.actions.length; actionIdx++) {
        let action = decision.actions[actionIdx]
        if (
          action.type === 'fill' &&
          typeof action.value === 'string' &&
          !action.valueRef &&
          /^secret:[a-zA-Z0-9_.-]+$/i.test(action.value.trim())
        ) {
          action = { type: 'fill', agentId: action.agentId, valueRef: action.value.trim() }
        }
        if (action.type === 'request_credentials') {
          if (action.purpose === 'registration') {
            if (authPromptState.reg === 'unresolved') {
              const outcome = await promptForRegistrationCreds(action.reason)
              if (outcome === 'run_cancelled') {
                reason = 'cancelled'
                batchTruncated = true
                break
              }
            } else {
              pendingNotes.push(
                authPromptState.reg === 'provided'
                  ? `REGISTRATION CREDENTIALS READY (email: ${activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
                  : 'User skipped custom registration credentials. Proceed with a unique dummy email (e.g. qa_user4821@example.com) and strong password (e.g. QaPass123!).'
              )
            }
            const sum =
              authPromptState.reg === 'provided'
                ? `Registration credentials provided (${activeRegEmail || 'custom'})`
                : 'Registration credentials skipped (use dummy details)'
            actionSummaries.push(sum)
            executedActions.push(action)
            requestedPromptResult = { summary: sum }
            if (actionIdx < decision.actions.length - 1) batchTruncated = true
            break
          }

          if (authPromptState.login === 'unresolved') {
            const outcome = await promptForLoginCreds(action.reason)
            if (outcome === 'run_cancelled') {
              reason = 'cancelled'
              batchTruncated = true
              break
            }
          } else if (authPromptState.login === 'ready') {
            pendingNotes.push(
              `LOGIN CREDENTIALS READY (account: ${activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
            )
          }
          if (authPromptState.login === 'ready') {
            const sum = `Login credentials ready (${activeLoginLabel || 'selected'})`
            actionSummaries.push(sum)
            executedActions.push(action)
            requestedPromptResult = { summary: sum }
            if (actionIdx < decision.actions.length - 1) batchTruncated = true
            break
          }
          blockedReasons.push('Login credentials cancelled or timed out')
          if (actionIdx < decision.actions.length - 1) batchTruncated = true
          break
        }
        if (action.type === 'request_otp') {
          if (authPromptState.otp === 'idle') {
            const outcome = await promptForOtpCode(currentObs, {
              length: action.length,
              hint: action.hint,
              reason: action.reason,
            })
            if (outcome === 'run_cancelled') {
              reason = 'cancelled'
              batchTruncated = true
              break
            }
          } else if (authPromptState.otp === 'ready') {
            pendingNotes.push(
              'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
            )
          }
          if (authPromptState.otp === 'ready') {
            const sum = 'OTP code ready (secret:otp.code)'
            actionSummaries.push(sum)
            executedActions.push(action)
            requestedPromptResult = { summary: sum }
            if (actionIdx < decision.actions.length - 1) batchTruncated = true
            break
          }
          blockedReasons.push('OTP cancelled or timed out')
          if (actionIdx < decision.actions.length - 1) batchTruncated = true
          break
        }
        const targetId = 'agentId' in action && action.agentId ? action.agentId : ''
        const targetEl = targetId ? currentObs.elements.find((e) => e.id === targetId) : undefined
        const targetSig = targetEl?.sig

        // Safety guard: enforce secret vault references on active login forms once live credentials are ready
        if (
          authPromptState.login === 'ready' &&
          isLoginPromptVisible(currentObs) &&
          action.type === 'fill' &&
          action.value !== undefined &&
          !action.valueRef &&
          targetEl
        ) {
          const fieldName = targetEl.name || ''
          const isPwdField = isPasswordInputElement(targetEl)
          const isUserField =
            !isPwdField &&
            (targetEl.widget === 'email' ||
              (targetEl.role === 'textbox' &&
                /\b(email|e-mail|user\s*name|login|account|phone)\b/i.test(fieldName)))
          if (isPwdField) {
            action = { type: 'fill', agentId: action.agentId, valueRef: 'secret:active.password' }
          } else if (
            isUserField &&
            (!activeLoginLabel ||
              action.value.trim().toLowerCase() !== activeLoginLabel.trim().toLowerCase())
          ) {
            action = { type: 'fill', agentId: action.agentId, valueRef: 'secret:active.username' }
          }
        }

        // Safety guard: enforce user-provided registration credentials via SecretVault
        if (
          authPromptState.reg === 'provided' &&
          isRegistrationPromptVisible(currentObs) &&
          action.type === 'fill' &&
          action.value !== undefined &&
          !action.valueRef &&
          targetEl
        ) {
          const fieldName = targetEl.name || ''
          if (isPasswordInputElement(targetEl)) {
            action = { type: 'fill', agentId: action.agentId, valueRef: 'secret:reg.password' }
          } else if (targetEl.widget === 'email' || /\b(e-?mail)\b/i.test(fieldName)) {
            action = { type: 'fill', agentId: action.agentId, valueRef: 'secret:reg.username' }
          }
        }

        // Safety guard: enforce user-provided OTP code via SecretVault
        if (
          authPromptState.otp === 'ready' &&
          isOtpPromptVisible(currentObs).visible &&
          action.type === 'fill' &&
          action.value !== undefined &&
          !action.valueRef &&
          targetEl
        ) {
          const isOtpTarget =
            targetEl.widget === 'otp_group' ||
            /\b(otp|code|pin|verif)/i.test(targetEl.name || '') ||
            (targetEl.role === 'textbox' &&
              targetEl.widget !== 'email' &&
              targetEl.widget !== 'password')
          if (isOtpTarget) {
            action = { type: 'fill', agentId: action.agentId, valueRef: 'secret:otp.code' }
          }
        }

        // Mid-form reload guardrail: prevent clicking a link that reloads the current form route (regardless of region)
        if (
          action.type === 'click' &&
          targetEl &&
          targetEl.role === 'link' &&
          currentObs.forms.length > 0 &&
          filledFormCount >= 2
        ) {
          const hint = (targetEl.actionHint || '').toLowerCase()
          const pointsToCurrentRoute = Boolean(
            currentBasePath && currentBasePath !== '/' && hint.includes(currentBasePath)
          )
          const looksLikeSelfRegNav =
            /regist|sign[-_]?up|join/i.test(currentBasePath) &&
            /\b(join(?:\s+as\s+pro)?|register\s+now|sign\s*up)\b/i.test(targetEl.name)
          if (pointsToCurrentRoute || looksLikeSelfRegNav) {
            const reasonMsg = `Blocked clicking link "${targetEl.name}" because it reloads ${currentBasePath} and wipes your filled form fields. Use the form's own Preview/Submit button inside [MAIN] (and fill any missing_required / empty_fields first).`
            blockedReasons.push(`Blocked mid-form reload link "${targetEl.name}"`)
            pendingNotes.push(reasonMsg)
            continue
          }
        }

        // Prevent infinite re-upload loops for a specific control once that control's upload is confirmed on this route
        const isFileTriggerClick =
          action.type === 'click' &&
          currentObs.dialogs.length === 0 &&
          Boolean(
            targetEl &&
              (targetEl.role === 'file' ||
                targetEl.widget === 'file_trigger' ||
                /\b(images?|icon:upload|upload\s*(?:photo|image|avatar|pic)|profile\s*(?:photo|image|pic))\b/i.test(
                  targetEl.name || ''
                ))
          )
        const currentUploadKey = makeUploadKey(currentObs.pathname, targetSig, targetEl?.name)
        const uploadErrRe = /image|photo|avatar|picture|resume|cv|document|pdf|docx|file.*required/i
        if (
          (action.type === 'upload' || isFileTriggerClick) &&
          confirmedUploadKeys.has(currentUploadKey)
        ) {
          const hasUploadError =
            currentObs.alerts.some((a) => uploadErrRe.test(a)) ||
            currentObs.elements.some((e) => Boolean(e.inlineError && uploadErrRe.test(e.inlineError)))
          if (!hasUploadError) {
            const targetLabel = targetEl?.name?.trim() || targetId || 'upload'
            skippedLabels.push(`${targetId || action.type} "${targetLabel}"`)
            blockedReasons.push(`Skipped duplicate upload on "${targetLabel}" — already confirmed`)
            pendingNotes.push(
              `Upload on "${targetLabel}" is ALREADY confirmed on this page — do NOT re-upload the same control again. Move on to other fields or upload controls.`
            )
            continue
          }
        }

        if (action.type === 'click') {
          const navPrefix = `${currentObs.pathname}|${targetSig || action.agentId}|`
          let prevDest = ''
          for (const [k, cnt] of navTransitionCounts.entries()) {
            if (k.startsWith(navPrefix) && cnt >= 2) {
              prevDest = k.slice(navPrefix.length)
              break
            }
          }
          if (prevDest) {
            const btnLabel = targetEl?.name?.trim() || targetEl?.actionHint?.trim() || action.agentId
            skippedLabels.push(`${action.agentId} "${btnLabel}"`)
            blockedReasons.push(`Click "${btnLabel}" skipped — already navigated to ${prevDest} twice`)
            pendingNotes.push(
              `Skipped "${btnLabel}" — clicking it already navigated to ${prevDest} twice. Pick a DIFFERENT control on ${currentObs.pathname} (such as "Apply Now" or a specific link).`
            )
            continue
          }
        }

        if (!mutatedInTurn && memory.alreadyTried(currentObs.fingerprint, action, targetSig)) {
          const humanTarget =
            targetEl?.name?.trim() ||
            targetEl?.actionHint?.trim() ||
            (action.type === 'navigate' ? action.path : '') ||
            action.type
          skippedLabels.push(`${targetId || action.type} "${humanTarget}"`)
          blockedReasons.push(`${action.type} "${humanTarget}" skipped — already tried`)
          const altIds = cachedFrontier.untriedElementIds.filter((id) => id !== targetId).slice(0, 6)
          pendingNotes.push(
            `Skipped duplicate ${action.type} on "${humanTarget}". Pick a DIFFERENT element${altIds.length ? ` (untried: ${altIds.join(', ')})` : ''} or move to the next checklist item.`
          )
          continue
        }

        if (
          !mutatedInTurn &&
          !memory.alreadyTried(currentObs.fingerprint, action, targetSig) &&
          memory.getZeroChangeAttempts(currentObs.fingerprint, action, targetSig) === 1
        ) {
          const label =
            targetEl?.name?.trim() ||
            targetEl?.actionHint?.trim() ||
            (action.type === 'navigate' ? action.path : '') ||
            action.type
          pendingNotes.push(
            `Warning: repeating ${action.type} on "${label}" which produced no UI change previously — if it fails again, switch controls.`
          )
        }

        if (action.type === 'fill' && typeof action.valueRef === 'string') {
          const activeSecretMatch = action.valueRef.match(/^secret:(active\.(?:username|password))$/i)
          if (activeSecretMatch) {
            const secretKey = activeSecretMatch[1].toLowerCase()
            let hasSecret = true
            try {
              opts.vault.resolve(`{{secret:${secretKey}}}`)
            } catch {
              hasSecret = false
            }
            if (!hasSecret && authPromptState.login === 'unresolved' && hooks.onCredentialNeeded) {
              const outcome = await promptForLoginCreds('Select a saved account or enter login credentials to continue.')
              if (outcome === 'run_cancelled') {
                reason = 'cancelled'
                batchTruncated = true
                break
              }
              if (outcome !== 'ready') {
                blockedReasons.push('Login credentials cancelled or timed out')
                batchTruncated = true
                break
              }
            } else if (!hasSecret) {
              blockedReasons.push(`Missing vault secret "${action.valueRef}"`)
              pendingNotes.push(
                'Login credentials are not available in vault. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
              )
              batchTruncated = true
              break
            }
          }
        }

        const verdict = actionPolicy.check(action, currentObs, memory.item(decision.checklistItemId))
        if (verdict.kind === 'block') {
          blockedReasons.push(verdict.reason)
          pendingHints.push('policy_block')
          pendingNotes.push(`Policy blocked ${action.type}: ${verdict.reason}`)
          continue
        }
        if (verdict.kind === 'needs_approval') {
          const approved = hooks.onApprovalNeeded
            ? await hooks.onApprovalNeeded({
                approvalId: crypto.randomUUID(),
                runId: opts.runId,
                action,
                elementLabel: targetEl?.name || targetEl?.actionHint || targetId || action.type,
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

        if (
          !preActionDrained ||
          action.type === 'click' ||
          action.type === 'press' ||
          action.type === 'navigate' ||
          action.type === 'goBack'
        ) {
          activeTelemetry.drain()
          preActionDrained = true
        }
        let preActionFeedback: PageFeedback | undefined
        if (
          !turnPreFeedback ||
          action.type === 'click' ||
          action.type === 'press' ||
          action.type === 'navigate' ||
          action.type === 'goBack'
        ) {
          preActionFeedback = await collectFeedback(activePage)
          if (!turnPreFeedback) turnPreFeedback = preActionFeedback
        }
        const actionStartedAt = Date.now()
        const res = await act(
          activePage,
          action,
          currentObs,
          opts.policy.baseUrl,
          opts.vault,
          hooks.onStandardCheck,
          { afterMutation: mutatedInTurn }
        )
        const actionEndedAt = Date.now()
        lastActionStartedAt = actionStartedAt
        lastActionEndedAt = actionEndedAt
        lastActionSettled = Boolean(res.alreadySettled)

        actionSummaries.push(res.summary)

        if (action.type === 'standardChecks') {
          const stdForm =
            currentObs.forms.find((f) => f.submitId === action.formAgentId) || currentObs.forms[0]
          standardChecksContainerSig = buildContainerSig(
            currentObs.pathname,
            currentObs.dialogs[0]?.title,
            stdForm?.id
          )
        }

        if (action.type === 'standardChecks' && (!res.standardChecks || res.standardChecks.length === 0)) {
          pendingNotes.push(
            'standardChecks ran 0 checks because the active form/modal does not have a visible Submit button yet. Do NOT leave the modal or touch footer Contact/Get-In-Touch forms — fill the currently visible field(s) inside the modal first to reveal the remaining fields and Submit button.'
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
          if (actionIdx < decision.actions.length - 1) batchTruncated = true
          break
        }

        if (res.error) {
          const scrubbedErr = opts.vault.scrub(res.error)
          const isStalePostMutationDisable = mutatedInTurn && /\bDISABLED\b/.test(scrubbedErr)
          if (
            !isStalePostMutationDisable &&
            /DISABLED|blocked|intercepted|no file input|not a file input|not found in/i.test(scrubbedErr)
          ) {
            memory.markHardBlocked(currentObs.fingerprint, action, targetSig)
          }
          pendingNotes.push(`Action error: ${scrubbedErr}. Try another element, value, or mark item blocked/failed.`)
          if (actionIdx < decision.actions.length - 1) {
            batchTruncated = true
            const skipped = decision.actions
              .slice(actionIdx + 1)
              .map((a) => `${a.type}${'agentId' in a && a.agentId ? `(${a.agentId})` : ''}`)
              .join(', ')
            pendingNotes.push(
              `Stopped batch after error on ${action.type}; skipped remaining action(s): ${skipped}.`
            )
          }
          break
        } else {
          if (targetEl?.inDialog) actedInsideDialog = true
          if (action.type === 'fill' || action.type === 'select' || action.type === 'check' || action.type === 'upload') {
            mutatedInTurn = true
            const isSearchOrFilterControl =
              targetEl?.widget === 'search' ||
              /\b(search|filter|query|find)\b/i.test(targetEl?.name || '')
            if (!isLoginPromptVisible(currentObs)) {
              memory.hasMutatedNonAuthForm = true
              if (
                !isSearchOrFilterControl &&
                (currentObs.forms.length > 0 || currentObs.dialogs.length > 0)
              ) {
                memory.invalidateFormSubmission(
                  buildContainerSig(
                    currentObs.pathname,
                    currentObs.dialogs[0]?.title,
                    currentObs.forms[0]?.id
                  )
                )
                attemptedSubmitClick = false
              }
            }
            if (targetEl?.inDialog || currentObs.dialogs.length > 0) {
              filledFieldInDialog = true
            }
          }
          if (
            action.type === 'fill' &&
            typeof action.value === 'string' &&
            action.value.trim() &&
            !isLoginPromptVisible(currentObs)
          ) {
            const visiblePwdInputs = currentObs.elements.filter(isPasswordInputElement).length
            const isRegRouteNow = /regist|sign[-_]?up|join|create[-_]?account/i.test(
              currentObs.pathname || ''
            )
            const isRegDialogNow = currentObs.dialogs.some((d) =>
              /regist|sign[-_]?up|join|create\s*account/i.test(d.title || '')
            )
            const elName = targetEl?.name || ''
            const isConfirmPwdField = /confirm\s*password/i.test(elName)
            if (isRegRouteNow || isRegDialogNow || visiblePwdInputs >= 2 || isConfirmPwdField) {
              if (isRegRouteNow || isRegDialogNow) regCapture.sawRegRoute = true
              if (targetEl?.widget === 'email' || /email/i.test(elName)) {
                regCapture.email = action.value.trim()
              } else if (/user\s*name/i.test(elName)) {
                regCapture.username = action.value.trim()
              }
              if (targetEl?.widget === 'password' || /password/i.test(elName)) {
                regCapture.password = action.value
                if (/confirm/i.test(elName)) {
                  regCapture.sawConfirmPassword = true
                }
              }
            }
          }
          if (action.type === 'click' || action.type === 'upload') {
            const matchedGap = (currentObs.emptySections || []).find(
              (g) =>
                (g.triggerId && g.triggerId === targetId) ||
                (g.triggerLabel &&
                  targetEl?.name &&
                  g.triggerLabel.toLowerCase() === targetEl.name.toLowerCase())
            )
            if (matchedGap) {
              const secKey = normalizeSectionKey(matchedGap.section)
              attemptedSectionTriggers.add(secKey)
              activeEmptySectionKey = secKey
            }
          }
          if (action.type === 'upload' || isFileTriggerClick) {
            lastUploadTargetKey = currentUploadKey
          }
          if (action.type === 'upload') {
            memory.hasUploadedImage = true
            if (!/^Opened upload dialog/i.test(res.summary || '')) {
              uploadedDirectlyInTurn = true
              uploadedTargetKeyInTurn = currentUploadKey
            }
          }
          if (
            action.type === 'click' &&
            (currentObs.dialogs.length > 0 || Boolean(targetEl?.inDialog)) &&
            /\b(add\s*image|crop|save\s*image|apply\s*crop)\b/i.test(targetEl?.name || '')
          ) {
            clickedCropConfirmInTurn = true
          }
          const clickedLabel = targetEl?.name || ''
          const isLoginActionClick =
            isLoginPromptVisible(currentObs) || /\b(log\s*in|sign\s*in)\b/i.test(clickedLabel)
          if (action.type === 'click' && isLoginActionClick) {
            attemptedLoginClickInTurn = true
          }
          if (
            action.type === 'click' &&
            authPromptState.otp === 'ready' &&
            isOtpPromptVisible(currentObs).visible &&
            /\b(verify|submit|confirm|continue|next|validate)\b/i.test(clickedLabel)
          ) {
            attemptedOtpSubmitInTurn = true
          }
          const isNonSubmitDialogBtn =
            /\b(close|cancel|dismiss|back|previous|reset|clear|add\s*image|crop|upload|apply\s*(?:now|filter|crop))\b|×|✕/i.test(
              clickedLabel
            )
          const isNamedSubmitClick =
            action.type === 'click' &&
            !isLoginActionClick &&
            !isNonSubmitDialogBtn &&
            (currentObs.forms.length > 0 || currentObs.dialogs.length > 0 || Boolean(targetEl?.inDialog)) &&
            /\b(submit|register|join(?:\s+\w+)?|create\s*account|sign\s*up|processing|apply\s+(?:temporary|details|for\s+this\s+job)|confirm\s+application)\b/i.test(
              clickedLabel
            )
          const isDialogFormActionClick =
            action.type === 'click' &&
            !isLoginActionClick &&
            !isNonSubmitDialogBtn &&
            currentObs.dialogs.length > 0 &&
            currentObs.forms.length > 0 &&
            (filledFieldInDialog || filledFormCount >= 1) &&
            (targetEl?.role === 'button' || targetEl?.role === 'submit')
          if (!isLoginActionClick && (res.isSubmission || isNamedSubmitClick || isDialogFormActionClick)) {
            attemptedSubmitClick = true
          }
          const isTwoStepLoginStepOne =
            isLoginActionClick && currentObs.elements.filter(isPasswordInputElement).length === 0
          if (res.isSubmission && !isTwoStepLoginStepOne) {
            submissionActionStartedAt = actionStartedAt
            submissionActionEndedAt = actionEndedAt
            submissionPreFeedback = preActionFeedback || turnPreFeedback
            submissionAgentId = action.type === 'click' ? action.agentId : undefined
            submissionCtx = {
              isSubmission: true,
              sawLoader: res.sawLoader,
              stillLoading: res.stillLoading,
              waitedMs: res.waitedMs,
              submitLabel: targetEl?.name || 'Submit',
            }
          }
          executedActions.push(action)
          stepCaptures.push({
            action,
            locator: res.locator,
            framePath: res.framePath,
            url: currentObs.url,
            isPassword: Boolean(targetEl && isPasswordInputElement(targetEl)),
          })
          // Allow batching consecutive `fill` actions unless a progressive fill revealed new fields
          if (action.type !== 'fill' || res.revealedNewFields) {
            if (actionIdx < decision.actions.length - 1) {
              batchTruncated = true
              const deferred = decision.actions
                .slice(actionIdx + 1)
                .map((a) => `${a.type}${'agentId' in a && a.agentId ? `(${a.agentId})` : ''}`)
                .join(', ')
              pendingNotes.push(
                `Paused batch after ${action.type} so you can inspect the updated DOM before running remaining action(s): ${deferred}.`
              )
            }
            break
          }
        }
      }

      if (executedActions.length === 0 && skippedLabels.length > 0) {
        pendingNotes.push(`DO NOT pick any of these already-skipped controls again: [${skippedLabels.join(', ')}].`)
      }

      const post = await safeObserve(activePage, activeTelemetry, opts.vault, {
        detectEmptySections: isCompleteProfileGoal,
        skipSettle: lastActionSettled,
      })
      if (post.dialogs.length < obs.dialogs.length && activeEmptySectionKey) {
        attemptedSectionTriggers.add(activeEmptySectionKey)
        activeEmptySectionKey = ''
      }
      if (post.dialogs.length === 0 || post.pathname !== obs.pathname) {
        filledFieldInDialog = false
      }
      if (post.pathname !== obs.pathname) {
        if (executedActions.length === 1 && executedActions[0].type === 'click') {
          const clickAct = executedActions[0]
          const clickedSig = obs.elements.find((e) => e.id === clickAct.agentId)?.sig
          const navKey = `${obs.pathname}|${clickedSig || clickAct.agentId}|${post.pathname}`
          navTransitionCounts.set(navKey, (navTransitionCounts.get(navKey) || 0) + 1)
        }
        memory.hasUploadedImage = false
        const oldPathPrefix = `${obs.pathname}|`
        for (const key of Array.from(confirmedUploadKeys)) {
          if (key.startsWith(oldPathPrefix)) confirmedUploadKeys.delete(key)
        }
        lastUploadTargetKey = ''
        nudgedValidationFormKey = ''
      }

      // Unlock Next/Submit/Preview click keys after form mutation, UI state change, or modal open/close
      if (
        mutatedInTurn ||
        post.fingerprint !== obs.fingerprint ||
        obs.dialogs.length !== post.dialogs.length ||
        actedInsideDialog
      ) {
        clearClickLocks(
          memory.triedActionKeys,
          [obs.fingerprint, post.fingerprint],
          obs.dialogs.length > post.dialogs.length
        )
      }

      // When a batch was truncated early OR a pure fill/upload/select/check step mistakenly paired a post-submit "Success" expect,
      // verify that the executed input action actually updated UI state instead of falsely failing for missing final confirmation.
      const onlyInputMutations =
        executedActions.length > 0 &&
        executedActions.every((a) => a.type === 'fill' || a.type === 'select' || a.type === 'check' || a.type === 'upload')
      const expectsFinalSuccess =
        decision.expect.kind === 'text_appears' &&
        /\b(success|thank|submitted|confirmed|registered)\b/i.test(decision.expect.text || '')

      const effectiveExpect =
        !submissionCtx?.isSubmission &&
        executedActions.length > 0 &&
        (batchTruncated || (onlyInputMutations && expectsFinalSuccess))
          ? { kind: 'state_toggles' as const }
          : decision.expect

      const windowStart = submissionActionStartedAt || lastActionStartedAt
      const windowEnd = submissionActionEndedAt || lastActionEndedAt
      const windowRequests =
        windowStart > 0 && windowEnd >= windowStart
          ? activeTelemetry.window(windowStart, windowEnd, origin)
          : []
      const verifyCtx: VerifyContext = {
        ...(submissionCtx || {}),
        baseOrigin: origin,
        windowRequests,
        preFeedback: submissionPreFeedback || turnPreFeedback,
        submitFormAgentId: submissionAgentId,
      }
      const verify: VerifyOutcome = requestedPromptResult
        ? {
            verdict: 'met',
            detail: requestedPromptResult.summary,
            diffSummary: 'interactive prompt completed',
            findings: [],
          }
        : await verifyExpectation(activePage, effectiveExpect, obs, post, stepId, verifyCtx)

      // Allow a previously auto-blocked navigation item to recover if navigation later succeeds
      if (verify.verdict === 'met' && executedActions.some((a) => a.type === 'navigate')) {
        const cleanPostPath = post.pathname.split('?')[0].toLowerCase()
        const pathSegments = cleanPostPath
          .split(/[^a-z0-9]+/)
          .filter(
            (seg) =>
              seg.length >= 3 &&
              !['api', 'app', 'user', 'view', 'page', 'index', 'home'].includes(seg)
          )
        for (const item of memory.scope.items) {
          if (item.status !== 'blocked') continue
          const itemBlob = `${item.title} ${item.scenarios.join(' ')}`.toLowerCase()
          const isNavItem =
            /\b(navigat|open|go\s+to|visit|access|profile|dashboard|settings|account)\b/i.test(
              itemBlob
            )
          const matchesPath =
            (cleanPostPath.length > 1 && itemBlob.includes(cleanPostPath)) ||
            pathSegments.some((seg) => itemBlob.includes(seg))
          if (isNavItem && matchesPath) {
            item.status = 'in_progress'
            item.note = undefined
            item.evidenceStepIds = [stepId]
            memory.markStepPassed(stepId)
          }
        }
      }

      const postUploadErrRe = /image|photo|avatar|picture|resume|cv|document|pdf|docx|file.*required/i
      const postHasUploadError =
        post.alerts.some((a) => postUploadErrRe.test(a)) ||
        post.elements.some((e) =>
          Boolean(
            (e.inlineError && postUploadErrRe.test(e.inlineError)) ||
              (e.constraints?.validationMessage &&
                postUploadErrRe.test(e.constraints.validationMessage))
          )
        )
      if (
        !postHasUploadError &&
        uploadedDirectlyInTurn &&
        verify.verdict === 'met' &&
        uploadedTargetKeyInTurn
      ) {
        confirmedUploadKeys.add(uploadedTargetKeyInTurn)
      } else if (
        !postHasUploadError &&
        clickedCropConfirmInTurn &&
        post.dialogs.length < obs.dialogs.length &&
        lastUploadTargetKey
      ) {
        confirmedUploadKeys.add(lastUploadTargetKey)
        lastUploadTargetKey = ''
      }

      if (attemptedLoginClickInTurn) {
        if (
          !isLoginPromptVisible(post) &&
          !isOtpPromptVisible(post).visible &&
          (verify.verdict === 'met' || post.pathname !== obs.pathname)
        ) {
          memory.creditLoginStep(stepId)
          if (authPromptState.login === 'ready') {
            hasCompletedLiveLogin = true
          }
        } else if (authPromptState.login === 'ready') {
          if (hasCompletedLiveLogin) {
            liveAutoReloginCount++
          }
          const authErrRe =
            /\b(invalid|incorrect|wrong|not\s+registered|not\s+found|unverified|activate|failed|denied)\b/i
          const matchedAlert = post.alerts.find((a) => authErrRe.test(a))
          const matchedInlineErr = post.elements
            .map((e) => e.inlineError || e.constraints?.validationMessage || '')
            .find((m) => Boolean(m && authErrRe.test(m)))
          const matchedVerifyErr = authErrRe.test(verify.detail || '') ? verify.detail : ''
          const failureMsg = (matchedAlert || matchedInlineErr || matchedVerifyErr || '').trim()
          if (failureMsg) {
            loginCredRetries++
            lastLoginFailureReason = failureMsg.slice(0, 140)
            if (loginCredRetries < 2) {
              authPromptState.login = 'unresolved'
              pendingNotes.push(
                `Login failed (${lastLoginFailureReason}). Re-prompting the user for valid login credentials on the next turn.`
              )
            } else {
              reason = 'auth_lost'
              break
            }
          }
        }
      }

      if (
        attemptedOtpSubmitInTurn &&
        authPromptState.otp === 'ready' &&
        isOtpPromptVisible(post).visible &&
        otpRetries < 2
      ) {
        const otpErrRe = /\b(invalid|incorrect|expired|wrong|mismatch|failed)\b/i
        const matchedOtpAlert = post.alerts.find((a) => otpErrRe.test(a))
        const matchedOtpInline = post.elements
          .map((e) => e.inlineError || e.constraints?.validationMessage || '')
          .find((m) => Boolean(m && otpErrRe.test(m)))
        const otpErrMsg = (matchedOtpAlert || matchedOtpInline || '').trim()
        if (otpErrMsg) {
          otpRetries++
          authPromptState.otp = 'idle'
          lastOtpFailureReason = otpErrMsg.slice(0, 140)
          pendingNotes.push(
            `OTP verification failed (${lastOtpFailureReason}). Re-prompting the user for a fresh verification code on the next turn.`
          )
        }
      } else if (
        attemptedOtpSubmitInTurn &&
        !isOtpPromptVisible(post).visible &&
        !isLoginPromptVisible(post) &&
        (verify.verdict === 'met' || post.pathname !== obs.pathname)
      ) {
        memory.creditLoginStep(stepId)
        if (authPromptState.login === 'ready') {
          hasCompletedLiveLogin = true
        }
      }

      const hasVerifiedMutatingReq = windowRequests.some(
        (r) =>
          r.sameOrigin &&
          ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method.toUpperCase()) &&
          r.status !== null &&
          r.status >= 200 &&
          r.status < 400
      )
      const hasVerifiedSubmitEvidence = submissionCtx?.isSubmission
        ? Boolean(verify.submissionVerified)
        : Boolean(
            hasVerifiedMutatingReq ||
              post.pathname !== obs.pathname ||
              (post.dialogs.length < obs.dialogs.length && verify.hasNewPositiveFeedback)
          )
      if (
        !attemptedLoginClickInTurn &&
        (submissionCtx?.isSubmission ||
          (attemptedSubmitClick &&
            effectiveExpect.kind === 'text_appears' &&
            /\b(success|thank|submitted|confirmed|registered|applied)\b/i.test(effectiveExpect.text || ''))) &&
        verify.verdict === 'met' &&
        hasVerifiedSubmitEvidence
      ) {
        memory.recordFormSubmission({
          stepId,
          containerSig: buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id),
          label: submissionCtx?.submitLabel || 'Submit',
        })
        await maybeEmitCapturedRegistration(obs.url, obs.title)
      }

      if (
        effectiveExpect.kind === 'text_appears' &&
        /\b(success|thank|submitted|confirmed|registered)\b/i.test(effectiveExpect.text || '') &&
        verify.verdict === 'unclear'
      ) {
        verify.verdict = 'not_met'
      }

      if (ranStandardChecksCount > 0) {
        if (stdFindings.length > 0) {
          verify.verdict = 'not_met'
          verify.detail = `Form standard validation checks failed (${stdFindings.length}/${ranStandardChecksCount} failed): ${stdFindings
            .map((f) => f.title)
            .slice(0, 2)
            .join('; ')}`
        } else {
          memory.recordValidationRun(
            standardChecksContainerSig ||
              currentFormContainerSig ||
              buildContainerSig(obs.pathname, obs.dialogs[0]?.title)
          )
          if (effectiveExpect.kind === 'validation_error' || verify.verdict !== 'met') {
            verify.verdict = 'met'
            verify.detail = `Form standard validation checks passed (${ranStandardChecksCount}/${ranStandardChecksCount})`
          }
        }
      } else if (effectiveExpect.kind === 'validation_error' && verify.verdict === 'met') {
        memory.recordValidationRun(
          currentFormContainerSig || buildContainerSig(obs.pathname, obs.dialogs[0]?.title)
        )
      }

      if (executedActions.length === 0 && verify.verdict !== 'not_met') {
        verify.verdict = 'not_met'
        verify.detail = actionSummaries.join('; ') || blockedReasons.join('; ') || 'No action executed'
      }

      lastVerdict = verify.verdict

      for (const cap of stepCaptures) {
        const safeAction: AgentAction =
          cap.action.type === 'fill' && cap.action.value !== undefined
            ? {
                ...cap.action,
                value: cap.isPassword ? '[secret]' : opts.vault.scrub(cap.action.value),
              }
            : cap.action
        recordedSteps.push({
          stepId,
          url: cap.url,
          framePath: cap.framePath ?? [],
          action: safeAction,
          locator: cap.locator,
          expect: effectiveExpect,
          verdict: verify.verdict,
          mutating:
            cap.action.type === 'click' ||
            cap.action.type === 'fill' ||
            cap.action.type === 'select' ||
            cap.action.type === 'check',
          videoOffsetMs: Math.max(0, Date.now() - runStartedAt),
        })
      }

      const scrubbedActionSummaries = actionSummaries.map((s) => opts.vault.scrub(s))
      const scrubbedBlockedReasons = blockedReasons.map((s) => opts.vault.scrub(s))
      verify.detail = opts.vault.scrub(verify.detail)

      // Capture step screenshot for every step so UI always has visual evidence
      let screenshotPath: string | undefined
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

      const modelFindings: Finding[] = (decision.reportedIssues || [])
        .filter((iss) => iss.category !== 'console_network')
        .map((iss) => ({
          id: crypto.randomUUID(),
          category: iss.category,
          severity: iss.severity,
          title: opts.vault.scrub(iss.title).slice(0, 160),
          detail: opts.vault.scrub(iss.detail).slice(0, 1000),
          source: 'model',
          stepId,
          checklistItemId: decision.checklistItemId,
          url: post.url,
          fingerprint: post.fingerprint,
          evidence: {},
        }))
      await emitUniqueFindings([...stdFindings, ...verify.findings, ...modelFindings])

      const isMultiStepFormRun =
        isCompleteProfileGoal ||
        obs.pageType === 'form_wizard' ||
        obs.pageType === 'form_progressive' ||
        /regist|sign[-_]?up|onboard|wizard/i.test(`${opts.config.goal} ${obs.pathname}`)

      const loggedDecision: AgentDecision = { ...decision, expect: effectiveExpect }

      memory.record(
        obs.fingerprint,
        executedActions,
        post.fingerprint,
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
          activeFormContainerSig:
            post.forms.length > 0
              ? buildContainerSig(post.pathname, post.dialogs[0]?.title, post.forms[0]?.id)
              : currentFormContainerSig,
          isNavOrAuthStep: Boolean(
            post.pathname !== obs.pathname ||
              executedActions.some((a) => a.type === 'navigate' || a.type === 'goBack') ||
              (attemptedLoginClickInTurn &&
                !isLoginPromptVisible(post) &&
                !isOtpPromptVisible(post).visible) ||
              (attemptedOtpSubmitInTurn && !isOtpPromptVisible(post).visible)
          ),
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
      if (executedActions.length === 0 && scrubbedBlockedReasons.length > 0) {
        memory.note(scrubbedBlockedReasons.join('; '))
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
    session.context.off('page', onNewPage)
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
