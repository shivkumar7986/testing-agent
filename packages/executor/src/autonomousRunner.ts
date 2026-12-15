// Main autonomous QA run loop (Observe -> Decide -> Act -> Verify) and pre-scope browser session opener.
// Edit this file when changing step-loop guardrails, finish/stall checks, Site Info capture, or usage/session teardown.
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
  RunUsageSummary,
  SavedCredentialOption,
  SiteInfoSummary,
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
import type { StandardCheckResult } from './standardsRunner'
import { act } from './autonomous/act'
import {
  AuthController,
  attemptAutoLoginOnce,
  isLoginPromptVisible,
  isOtpPromptVisible,
  isPasswordInputElement,
  isRegistrationPromptVisible,
} from './autonomous/authController'
import { Budget, type BudgetSnapshot } from './autonomous/budget'
import { runDetectors } from './autonomous/detectors'
import {
  captureMaskedVisionJpeg,
  EDIT_PROFILE_BTN_RE,
  FORWARD_SUBMIT_BTN_RE,
  isClickableObservedElement,
  observe,
  serializeObservation,
  wantsVision,
  type Observation,
} from './autonomous/observe'
import { ActionPolicy } from './autonomous/policy'
import { attachTelemetry, type TelemetryCollector } from './autonomous/telemetry'
import {
  buildSiteInfoSummary,
  capturePageSiteSignals,
  captureSafeCookieFlags,
  mergeSiteTelemetry,
  type PageSiteSignals,
} from './autonomous/siteInfo'
import { createUsageTracker, type UsageTracker } from './autonomous/usageTracker'
import {
  ACCOUNT_UNVERIFIED_RE,
  collectFeedback,
  verifyExpectation,
  type PageFeedback,
  type VerifyContext,
  type VerifyOutcome,
} from './autonomous/verify'

// --- Types ---

/** Telemetry payload emitted to `hooks.onStep` after each autonomous turn completes. */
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
  internal?: boolean
  executedActionsCount?: number
}

/** Real-time thought and planned-action preview emitted to `hooks.onThought` prior to executing actions. */
export interface AutonomousThoughtEvent {
  stepId: string
  thought: string
  actions: string[]
  checklistItemId?: string
  ts: number
}

/** Normalized viewport pointer coordinates emitted to `hooks.onPointer` for live UI cursor overlays. */
export interface AutonomousPointerEvent {
  xPct: number
  yPct: number
  kind: 'click' | 'fill' | 'select'
  label?: string
  ts: number
}

/** Callback hooks wired by `apps/api` for live UI updates, findings persistence, approvals, credentials, OTP, and cancellation. */
export interface AutonomousHooks {
  onStep?: (ev: AutonomousStepEvent) => Promise<void> | void
  onThought?: (payload: AutonomousThoughtEvent) => void
  onPointer?: (payload: AutonomousPointerEvent) => void
  onChecklist?: (scope: TestScope) => Promise<void> | void
  onFinding?: (finding: Finding) => Promise<void> | void
  onBudget?: (snapshot: BudgetSnapshot) => Promise<void> | void
  onStandardCheck?: (
    res: StandardCheckResult,
    ctx?: { autonomousStepId?: string; checklistItemId?: string }
  ) => Promise<void> | void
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
  onLoginVerified?: () => Promise<void> | void
  shouldCancel?: () => Promise<boolean> | boolean
}

/** Resolved return shape of `launchSession`. */
export type LaunchedSession = Awaited<ReturnType<typeof launchSession>>

/** Complete runtime configuration, policy, credentials, provider, and optional pre-warmed session for `runAutonomous`. */
export interface AutonomousRunOptions {
  runId: string
  runNumber?: number
  taskTitle?: string
  websiteId?: string
  websiteName?: string
  websiteEnvironment?: string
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
  initialNotes?: string[]
  // Optional shared run tracker (e.g. from API queue) so planner, executor, and summary share one bucket
  usageTracker?: UsageTracker
  preparedSession?: {
    session: LaunchedSession
    telemetry: ReturnType<typeof attachTelemetry>
    initialObservation: Observation
    autoLoggedIn?: boolean
  }
}

/** Final output returned by `runAutonomous` containing updated scope, budget snapshot, termination reason, recorded steps, video path, and optional passive site diagnostics. */
export interface AutonomousRunResult {
  scope: TestScope
  budget: BudgetSnapshot
  reason: TerminationReason
  recordedSteps: RecordedStep[]
  error?: string
  videoPath?: string
  siteInfo?: SiteInfoSummary
  usage?: RunUsageSummary
}

// --- Helpers ---

/** Runs `observe()` with one retry if a concurrent navigation destroyed the execution context. */
async function safeObserve(
  page: Page,
  telemetry: ReturnType<typeof attachTelemetry>,
  vault?: SecretVault,
  opts?: { detectEmptySections?: boolean; skipSettle?: boolean; expandRegion?: 'main' | 'sidebar' }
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

/** Navigates to `target` waiting for `domcontentloaded`, falling back to `commit` on timeout. */
async function gotoWithFallback(page: Page, target: string, timeoutMs = 30_000): Promise<void> {
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
  } catch (err: any) {
    if (!/timeout/i.test(String(err?.message || err))) throw err
    await page.goto(target, { waitUntil: 'commit', timeout: 15_000 })
    await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {})
  }
}

/** Normalizes a relative or absolute URL to a lowercase, trailing-slash-stripped pathname. */
function normalizeRoutePath(rawHref: string, currentUrl: string): string {
  try {
    const u = new URL(rawHref, currentUrl)
    return u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
  } catch {
    return rawHref.split('?')[0].split('#')[0].replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
  }
}

/** Normalizes a URL origin by lowercasing, stripping `www.`, and mapping `127.0.0.1` to `localhost`. */
function normOrigin(raw: string): string {
  const u = new URL(raw)
  return `${u.protocol}//${u.host.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()}`
}

/** Formats planned `AgentAction` objects into concise, secret-scrubbed labels for live thought streaming. */
function summarizePlannedActions(
  actions: AgentAction[],
  obs: Observation,
  vault: SecretVault
): string[] {
  const labelFor = (agentId?: string) => {
    if (!agentId) return 'element'
    const el = obs.elements.find((e) => e.id === agentId)
    return vault.scrub(el?.name?.trim() || el?.actionHint?.trim() || agentId)
  }

  return actions.map((action) => {
    switch (action.type) {
      case 'click':
        return `Click "${labelFor(action.agentId)}"`
      case 'fill': {
        const el = obs.elements.find((e) => e.id === action.agentId)
        const label = labelFor(action.agentId)
        const isSensitive =
          Boolean(action.valueRef) ||
          Boolean(el && isPasswordInputElement(el)) ||
          /pass|pwd|otp|code|token|secret|cvv/i.test(label)
        if (isSensitive) return `Fill "${label}" ([secret])`
        if (typeof action.value === 'string' && action.value.length > 0) {
          const cleanVal = vault.scrub(action.value)
          const preview = cleanVal.length > 40 ? `${cleanVal.slice(0, 40)}…` : cleanVal
          return `Fill "${label}" ("${preview}")`
        }
        return `Fill "${label}"`
      }
      case 'select':
        return `Select "${vault.scrub(action.option)}" in "${labelFor(action.agentId)}"`
      case 'check':
        return `${action.checked ? 'Check' : 'Uncheck'} "${labelFor(action.agentId)}"`
      case 'upload':
        return `Upload ${action.fileKind === 'pdf' ? 'PDF' : 'file'} to "${labelFor(action.agentId)}"`
      case 'hover':
        return `Hover "${labelFor(action.agentId)}"`
      case 'press':
        return action.agentId
          ? `Press ${action.key} on "${labelFor(action.agentId)}"`
          : `Press ${action.key}`
      case 'scroll':
        return `Scroll ${action.direction}`
      case 'navigate':
        return `Open ${vault.scrub(action.path)}`
      case 'goBack':
        return 'Go back'
      case 'standardChecks':
        return 'Run form validation checks'
      case 'listMore':
        return `Expand ${action.region || 'main'} controls`
      case 'request_credentials':
        return `Request ${action.purpose} credentials`
      case 'request_otp':
        return 'Request OTP verification code'
      case 'finish':
        return `Finish: ${vault.scrub(action.summary)}`
    }
  })
}

// --- Constants ---

const CONTACT_NEWSLETTER_GOAL_RE =
  /\b(contact(?:\s+us)?|get\s+in\s+touch|inquir(?:y|ies)|newsletter|subscribe|subscription)\b/i
const CONTACT_NEWSLETTER_FORM_RE =
  /\b(get\s+in\s+touch|contact(?:\s+us|\s+form)?|newsletter|subscribe)\b/i
const UPLOAD_ERR_RE =
  /image|photo|avatar|picture|resume|cv|document|pdf|docx|file.*required|minimum\s+\d+\s+(?:image|photo|file)|at\s+least\s+\d+\s+(?:image|photo|file)|(?:image|photo|file)s?\s+(?:are|is)\s+required/i
const EXPLICIT_UPLOAD_REQ_RUNNER_RE =
  /\b(?:upload(?:ed|ing)?|attach(?:ed|ing)?)\s+(?:an?\s+|the\s+|new\s+|at\s+least\s+\d+\s+)?(?:image|photo|picture|avatar|thumbnail|cover|banner|file|pdf|resume|document)s?\b|\b(?:with|and)\s+(?:an?\s+)?uploaded\s+(?:image|photo|picture|file|pdf|resume|document)\b/i
const NON_PASSIVE_CONTENT_ITEM_RE =
  /\b(public|front[- ]?end|live\s+(?:site|page|post|blog|view)|preview|shortcode|embed|delete(?:d|ion)?|remove(?:d|al)?|upload(?:ed|ing)?|log\s*out|sign\s*out)\b/i
const INTERACTIVE_CONTENT_TITLE_RE =
  /\b(sort|filter|search|paginat\w*|per[- ]?page|tabs?|accordions?|modal|dialog|edit|update)\b/i
const POSITIVE_VERIFY_CLAIM_RE =
  /\b(verif(?:y|ied|ying)|confirm(?:ed|ing)?|appear(?:s|ed|ing)?|visible|displayed|listed|shown|present|persisted|found)\b/i
const NEGATIVE_VERIFY_CLAIM_RE =
  /\b(not\s+(?:found|visible|displayed|present|appear(?:ing)?|verified)|could\s+not\s+(?:find|verify|confirm)|unable\s+to\s+(?:find|verify|confirm)|missing\s+from|did\s+not\s+appear|failed\s+to\s+(?:appear|verify)|never\s+appeared)\b/i
const GENERIC_ENTITY_VALUES = new Set([
  'published',
  'unpublished',
  'draft',
  'active',
  'inactive',
  'enabled',
  'disabled',
  'pending',
  'approved',
  'rejected',
  'archived',
  'public',
  'private',
  'true',
  'false',
  'none',
  'other',
  'default',
  'select',
  'please select',
  'choose',
  'admin',
  'user',
  'member',
  'test',
  'demo',
  'sample',
  'example',
  'general',
  'all',
])
const TITLE_STOP_WORDS = new Set([
  'verify',
  'check',
  'confirm',
  'ensure',
  'validate',
  'test',
  'page',
  'item',
  'that',
  'with',
  'from',
  'this',
  'newly',
  'appears',
  'appear',
  'displays',
  'displayed',
  'visible',
  'shown',
])

/** Returns true when a non-secret filled/selected value is distinctive enough to serve as DOM proof of a created entity. */
function isMeaningfulCreatedValue(raw: string): boolean {
  const val = raw.trim()
  if (val.length < 4 || val.length > 120) return false
  if (val === '[secret]') return false
  if (/^\d+$/.test(val)) return false
  return !GENERIC_ENTITY_VALUES.has(val.toLowerCase())
}

/** Collects rendered non-input text and element labels from an observation for strict DOM content verification. */
function buildRenderedPageText(obs: Observation): string {
  const parts: string[] = [
    obs.title || '',
    ...obs.headings,
    ...obs.alerts,
    obs.bodyTextSample || '',
  ]
  for (const el of obs.elements) {
    // Skip editable inputs so unsubmitted form values never count as rendered page proof
    if (el.role === 'textbox' || el.role === 'combobox') continue
    if (el.name) parts.push(el.name)
    if (el.rowContext) parts.push(el.rowContext)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

interface PassiveContentCheckInput {
  item: TestScope['items'][number]
  itemIndex: number
  scopeItems: TestScope['items']
  obs: Observation
  decision: AgentDecision
  finishSummary: string
  hasSucceededFormSubmit: boolean
  submittedValues: string[]
  renderedPageText: string
  hasVisibleError: boolean
  hasItemServerError: boolean
  hasOwnNonMet: boolean
}

/** Checks all 4 strict guards before passively passing a read-only `content` item on `finish` via real DOM proof. */
function hasPassiveContentEvidenceOnPage(
  input: PassiveContentCheckInput
): { matched: true; matchedValue: string } | { matched: false } {
  const {
    item,
    itemIndex,
    scopeItems,
    obs,
    decision,
    finishSummary,
    hasSucceededFormSubmit,
    submittedValues,
    renderedPageText,
    hasVisibleError,
    hasItemServerError,
    hasOwnNonMet,
  } = input

  // Guard 1: ONLY read-only kind="content" items that are open, error-free, and non-interactive/non-upload
  if (inferItemKind(item) !== 'content') return { matched: false }
  if (item.risk !== 'safe') return { matched: false }
  if (item.status !== 'pending' && item.status !== 'in_progress') return { matched: false }
  if ((item.evidenceStepIds?.length ?? 0) > 0) return { matched: false }
  if (hasVisibleError || hasItemServerError || hasOwnNonMet) return { matched: false }
  // Do not treat an open form modal as a verified post-submit list/detail view
  if (obs.dialogs.length > 0 && obs.forms.length > 0) return { matched: false }
  if (
    item.area === 'search_filter_sort' ||
    item.area === 'pagination' ||
    item.area === 'tabs_accordions' ||
    item.area === 'overlays'
  ) {
    return { matched: false }
  }
  const itemBlob = `${item.title} ${item.scenarios.join(' ')}`
  if (
    EXPLICIT_UPLOAD_REQ_RUNNER_RE.test(itemBlob) ||
    NON_PASSIVE_CONTENT_ITEM_RE.test(itemBlob) ||
    INTERACTIVE_CONTENT_TITLE_RE.test(item.title)
  ) {
    return { matched: false }
  }

  // Guard 2: Prior form_submit succeeded, and the nearest preceding form_submit item (if any) passed
  if (!hasSucceededFormSubmit) return { matched: false }
  for (let idx = itemIndex - 1; idx >= 0; idx--) {
    if (inferItemKind(scopeItems[idx]) === 'form_submit') {
      if (scopeItems[idx].status !== 'passed') return { matched: false }
      break
    }
  }

  // Guard 4 (strict DOM proof): At least one submitted created entity value appears in rendered page text/labels
  if (!renderedPageText || submittedValues.length === 0) return { matched: false }
  const candidates = [...submittedValues].reverse().sort((a, b) => b.length - a.length)
  const matchedValue = candidates.find((val) => {
    const normVal = val.replace(/\s+/g, ' ').trim().toLowerCase()
    return normVal.length >= 4 && renderedPageText.includes(normVal)
  })
  if (!matchedValue) return { matched: false }

  // Guard 3: Model marked this item passed in itemUpdates OR explicitly claimed verification on this page
  const markedPassedInUpdates = decision.itemUpdates.some(
    (u) => u.itemId === item.id && u.status === 'passed'
  )
  if (markedPassedInUpdates) {
    return { matched: true, matchedValue }
  }

  const claimText = `${decision.thought || ''} ${finishSummary}`.trim()
  if (!claimText || NEGATIVE_VERIFY_CLAIM_RE.test(claimText) || !POSITIVE_VERIFY_CLAIM_RE.test(claimText)) {
    return { matched: false }
  }

  const claimLower = claimText.toLowerCase()
  const normMatched = matchedValue.replace(/\s+/g, ' ').trim().toLowerCase()
  const mentionsItemOrValue =
    decision.checklistItemId === item.id ||
    claimLower.includes(item.id.toLowerCase()) ||
    claimLower.includes(normMatched) ||
    item.title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((w) => w.length >= 4 && !TITLE_STOP_WORDS.has(w) && claimLower.includes(w))

  if (!mentionsItemOrValue) return { matched: false }
  return { matched: true, matchedValue }
}

/** Formats an actionable per-item reason explaining why an open checklist item blocked `finish`. */
function describeOpenItemForFinishRejection(
  item: TestScope['items'][number],
  reach: {
    allAttributedNonMet: boolean
    stats?: { met: number; nonMet: number; lastNonMetDetail?: string; lastBlockedReason?: string }
  }
): string {
  const kind = inferItemKind(item)
  const evidenceCount = item.evidenceStepIds?.length ?? 0
  if (reach.stats?.lastBlockedReason) {
    return `${item.id} (${item.title}) was blocked (${reach.stats.lastBlockedReason}) — try an alternate route/control or mark it "blocked" with that reason before calling finish`
  }
  if (reach.allAttributedNonMet) {
    const detail = reach.stats?.lastNonMetDetail || 'last attributed step was not met'
    return `${item.id} (${item.title}) has no passing step yet (${detail}) — retry/verify it or mark it "failed"/"blocked" with that reason before calling finish`
  }
  if (kind === 'content' && evidenceCount === 0) {
    return `${item.id} (${item.title}) has no verified evidence on the current page yet — navigate/scroll to confirm it or update its status before calling finish`
  }
  if (kind === 'form_submit') {
    return `${item.id} (${item.title}) has not been submitted and verified yet — complete submission or mark it "failed"/"blocked" before calling finish`
  }
  if (kind === 'form_validation') {
    return `${item.id} (${item.title}) has no completed validation check yet — run standardChecks or trigger validation feedback before calling finish`
  }
  if (evidenceCount === 0) {
    return `${item.id} (${item.title}) has not been attempted yet — take a concrete action to verify it or mark it "blocked"/"skipped" with a reason before calling finish`
  }
  return `${item.id} (${item.title}) is still ${item.status} without a confirmed pass — verify it or update its status before calling finish`
}

/** Returns true if a detected form is an unrelated footer/contact/newsletter utility form outside the task goal. */
async function isUtilityOrFooterForm(
  page: Page,
  obs: Observation,
  form: Observation['forms'][number],
  goalAndTitle: string
): Promise<boolean> {
  if (!form.submitId) return true
  const submitEl = obs.elements.find((e) => e.id === form.submitId)
  if (obs.dialogs.length > 0 && submitEl && !submitEl.inDialog && submitEl.region !== 'modal') {
    return true
  }
  if (CONTACT_NEWSLETTER_GOAL_RE.test(goalAndTitle)) {
    return false
  }
  if (submitEl?.region === 'footer') {
    return true
  }
  const obsMeta = [
    form.id || '',
    form.nextBtn?.name || '',
    submitEl?.name || '',
    submitEl?.actionHint || '',
    submitEl?.sig || '',
  ].join(' ')
  if (CONTACT_NEWSLETTER_FORM_RE.test(obsMeta)) {
    return true
  }
  return page
    .evaluate((submitId) => {
      const btn = document.querySelector(`[data-agent-id="${CSS.escape(submitId)}"]`)
      if (!btn) return false
      if (btn.closest('footer, [role="contentinfo"], #footer, .site-footer, .page-footer, .main-footer')) {
        return true
      }

      const contactRe =
        /\b(get\s+in\s+touch|contact(?:\s+us|\s+form)?|newsletter|subscribe)\b/i
      const formEl = btn.closest('form')
      const inspectNode = (node: Element | null): boolean => {
        if (!node) return false
        const meta = [
          node.id || '',
          node.getAttribute('name') || '',
          node.getAttribute('aria-label') || '',
          typeof node.className === 'string' ? node.className : '',
        ].join(' ')
        if (contactRe.test(meta)) return true
        for (const h of Array.from(
          node.querySelectorAll('h1, h2, h3, h4, h5, h6, legend, [class*="title" i], [class*="heading" i]')
        )) {
          const txt = (h.textContent || '').replace(/\s+/g, ' ').trim()
          if (txt.length <= 80 && contactRe.test(txt)) return true
        }
        return false
      }
      if (inspectNode(formEl)) return true
      let cur: Element | null = formEl ? formEl.parentElement : btn.parentElement
      for (let depth = 0; cur && depth < 3; depth++) {
        if (cur.matches('main, [role="main"], body, html')) break
        if (cur.querySelectorAll('form').length > 1) break
        if (inspectNode(cur)) return true
        cur = cur.parentElement
      }
      return false
    }, form.submitId)
    .catch(() => false)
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
    const autoRes = await attemptAutoLoginOnce(session.page, opts.autoAuth)
    const autoLoggedIn = autoRes.loggedIn
    if (autoLoggedIn) {
      telemetry.requestMainDocRefresh()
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
  const pendingCreatedRecordDrafts = new Set<string>()
  const createdRecordHints = new Set<string>()
  const pendingSubmittedEntityValues = new Map<string, string>()
  const submittedEntityValues = new Set<string>()
  let lastMetFormSubmitStepId: string | undefined
  const lastMetStepByPath = new Map<string, string>()
  let hasCreatedRecordInRun = false
  let lastDeleteTargetedCreatedRecord = false
  const actionPolicy = new ActionPolicy(
    opts.config.safety,
    opts.scope,
    origin,
    opts.loginPath,
    opts.config.formValidation,
    {
      websiteEnvironment: opts.websiteEnvironment,
      getCreatedRecordHints: () => Array.from(createdRecordHints),
      hasCreatedRecordInRun: () => hasCreatedRecordInRun,
      didLastDeleteTargetCreatedRecord: () => lastDeleteTargetedCreatedRecord,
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

  let latestObs: Observation | undefined
  let lastSavedVerifiedAuth = false
  const saveStorageStateNow = async () => {
    if (!opts.onSaveStorageState) return
    const st = await activePage.context().storageState().catch(() => undefined)
    if (st) await opts.onSaveStorageState(st)
  }
  const syncVerifiedStorageState = async () => {
    if (auth.isVerifiedAuthenticated) {
      if (!lastSavedVerifiedAuth) {
        lastSavedVerifiedAuth = true
        await saveStorageStateNow()
      }
    } else {
      lastSavedVerifiedAuth = false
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
      lastSavedVerifiedAuth = true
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

    recordBrokenImages(obs)
    await recordSiteSignals(activePage)

    await hooks.onChecklist?.(memory.scope)
    await hooks.onBudget?.(budget.snapshot())

    if (opts.onFrame) {
      const buf = await activePage.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
      if (buf) opts.onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
    }
    const seenFindingKeys = new Set<string>()
    const findingsByStepId = new Map<
      string,
      Array<{
        title: string
        detail: string
        category: string
        severity: string
        request?: { method: string; url: string; status: number }
      }>
    >()
    const stepOutcomeById = new Map<string, { verdict: string; detail: string; url: string }>()
    const itemStepStats = new Map<
      string,
      { met: number; nonMet: number; lastNonMetDetail?: string; lastBlockedReason?: string }
    >()
    const INTERACTIVE_OR_FRONTEND_ITEM_RE =
      /\b(public|front[- ]?end|live\s+(?:site|page|post|blog|view)|preview|sort|filter|search|upload|delete|remove|create|add|edit|view\s+(?:post|page|blog|live|site))\b/i
    // Guard against false-pass checklist items when all attributed steps failed or a required upload never ran
    const reconcileHonestItemStatuses = (): boolean => {
      let downgradedAny = false
      const formSubmitCount = memory.scope.items.filter(
        (it) => inferItemKind(it) === 'form_submit'
      ).length
      const goalNeedsUpload = EXPLICIT_UPLOAD_REQ_RUNNER_RE.test(opts.config.goal || '')
      for (const item of memory.scope.items) {
        if (item.status !== 'passed') continue
        const stats = itemStepStats.get(item.id)
        const hasMetEvidence = (item.evidenceStepIds ?? []).some(
          (sid) => stepOutcomeById.get(sid)?.verdict === 'met'
        )
        if (stats && stats.nonMet > 0 && stats.met === 0 && !hasMetEvidence) {
          const targetStatus = stats.lastBlockedReason ? 'blocked' : 'failed'
          const reasonNote =
            stats.lastBlockedReason ||
            stats.lastNonMetDetail ||
            'All attributed steps failed, were skipped, or were not met'
          memory.transition(item.id, targetStatus, { reason: reasonNote, force: true })
          downgradedAny = true
          continue
        }
        if (inferItemKind(item) === 'form_submit' && !memory.hasUploadedFileInRun) {
          const itemBlob = `${item.title} ${item.scenarios.join(' ')}`
          const requiresUpload =
            EXPLICIT_UPLOAD_REQ_RUNNER_RE.test(itemBlob) ||
            (goalNeedsUpload && formSubmitCount === 1)
          if (requiresUpload) {
            memory.transition(item.id, 'blocked', {
              reason: 'Required image/file upload was not performed in this run',
              force: true,
            })
            downgradedAny = true
          }
        }
      }
      return downgradedAny
    }
    const emitUniqueFindings = async (list: Finding[]) => {
      const fresh: Finding[] = []
      for (const f of list) {
        if (f.stepId) {
          const arr = findingsByStepId.get(f.stepId) ?? []
          arr.push({
            title: f.title,
            detail: f.detail,
            category: f.category,
            severity: f.severity,
            ...(f.evidence?.request ? { request: f.evidence.request } : {}),
          })
          findingsByStepId.set(f.stepId, arr)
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

    const runDemoHandle = `qa${Date.now().toString(36).slice(-4)}${Math.floor(100 + Math.random() * 900)}`
    let runDemoEmail = `${runDemoHandle}@example.com`
    let pendingHints: AgentHint[] = []
    let pendingNotes: string[] = [...(opts.initialNotes ?? [])]
    let stepIndex = 0
    let llmFailures = 0
    let finishRejections = 0
    let prematureSubmitNudges = 0
    let prematureRegFinishRejections = 0
    let prevObs: Observation | null = null
    let lastVerdict: 'met' | 'not_met' | 'unclear' | undefined
    let nudgedValidationFormKey = ''
    let attemptedSubmitClick = false
    let clickedPreviewInRun = false
    let clickedFinalSubmitInRun = false
    let filledFieldInDialog = false
    const confirmedUploadKeys = new Set<string>()
    let lastUploadTargetKey = ''
    const navTransitionCounts = new Map<string, number>()
    const zeroStandardChecksCountBySig = new Map<string, number>()
    const normalizeSectionKey = (s: string) =>
      s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    const makeUploadKey = (pathname: string, sig?: string, label?: string) =>
      `${pathname}|${(sig || label || 'upload').toLowerCase()}`
    const attemptedSectionTriggers = new Set<string>()
    let activeEmptySectionKey = ''
    let emptySectionFinishNudges = 0
    let expandRegionForNextObs: 'main' | 'sidebar' | undefined
    let consecutiveChallengeTurns = 0
    let autoPromptedRegCreds = false
    let dupRegEmailRetries = 0
    let regPasswordRetries = 0
    let awaitingDuplicateEmailRefill = false
    let refilledEmailValue: string | null = null
    let registrationSubmitted = false
    let postRegLoginCheckTriggered = false

    const hasRemainingEmptySections = (o: Observation): boolean => {
      if (!isCompleteProfileGoal || o.dialogs.length > 0) return false
      const remaining = (o.emptySections || []).filter(
        (g) => !attemptedSectionTriggers.has(normalizeSectionKey(g.section))
      ).length
      return remaining >= 2
    }
    const isRegFormSubmitItem = (item: (typeof memory.scope.items)[number]) =>
      /\b(regist\w*|sign[\s-]*up|create\s+(?:an?\s+)?account|join)\b/i.test(
        `${item.title} ${item.scenarios.join(' ')}`
      )
    const hasOpenFormSubmitItem = () =>
      memory.scope.items.some(
        (i) =>
          (i.status === 'pending' || i.status === 'in_progress') &&
          inferItemKind(i) === 'form_submit'
      )
    const findPassedNonRegSubmitItem = (o: Observation) => {
      if (isRegistrationGoal || hasRemainingEmptySections(o) || hasOpenFormSubmitItem()) {
        return undefined
      }
      return memory.scope.items.find(
        (i) =>
          i.status === 'passed' &&
          inferItemKind(i) === 'form_submit' &&
          !isRegFormSubmitItem(i)
      )
    }
    const maybePushFinalSubmitNote = (o: Observation) => {
      const passedItem = findPassedNonRegSubmitItem(o)
      if (
        passedItem &&
        !pendingNotes.some((n) => n.includes('Final form submission already succeeded'))
      ) {
        const remainingOpen = memory.scope.items.filter(
          (i) => i.status === 'pending' || i.status === 'in_progress'
        )
        // Avoid contradicting a finish-rejection hint when non-submit verification items remain open
        pendingNotes.push(
          remainingOpen.length > 0
            ? `Final form submission already succeeded (${passedItem.id} passed). Do NOT re-open the modal or submit any other form — complete remaining open checklist item(s) (${remainingOpen.map((i) => `${i.id} "${i.title}"`).join(', ')}) before calling finish.`
            : `Final form submission already succeeded (${passedItem.id} passed). Do NOT re-open the modal or submit any other form — finish the run now.`
        )
      }
    }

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

      if (obs.challenge?.detected) {
        consecutiveChallengeTurns++
        const isInterstitial =
          obs.challenge.kind === 'cloudflare' || obs.challenge.kind === 'bot_challenge'
        const hasInteractiveMainCtrls = obs.elements.some(
          (e) =>
            (e.region === 'main' || e.region === 'modal') &&
            ['textbox', 'combobox', 'checkbox', 'radio', 'button', 'submit'].includes(e.role) &&
            e.state.enabled
        )
        if (isInterstitial || consecutiveChallengeTurns >= 2 || !hasInteractiveMainCtrls) {
          reason = 'blocked_by_challenge'
          llmError = `Blocked by ${obs.challenge.kind} challenge: ${obs.challenge.detail}`
          for (const item of memory.scope.items) {
            if (item.status === 'pending' || item.status === 'in_progress') {
              memory.transition(item.id, 'blocked', { reason: llmError, force: true })
            }
          }
          await hooks.onChecklist?.(memory.scope)
          await hooks.onBudget?.(budget.snapshot())
          break
        }
      } else {
        consecutiveChallengeTurns = 0
      }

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
      const hasPassedFormSubmitForReminder = memory.scope.items.some(
        (i) => i.status === 'passed' && inferItemKind(i) === 'form_submit'
      )
      const skipValidationReminderAfterSubmit =
        hasPassedFormSubmitForReminder && !hasOpenFormSubmitItem()
      maybePushFinalSubmitNote(obs)
      if (opts.config.formValidation !== 'off' && !skipValidationReminderAfterSubmit) {
        const goalAndTitle = `${opts.config.goal} ${opts.taskTitle || ''}`
        let readyForm: Observation['forms'][number] | undefined
        for (const f of obs.forms) {
          if (!f.submitId) continue
          if (await isUtilityOrFooterForm(activePage, obs, f, goalAndTitle)) continue
          readyForm = f
          break
        }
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

      const isRegFlow = /regist|sign[-_]?up|join|create[-_]?account/i.test(
        `${opts.config.goal} ${obs.url} ${obs.pathname}`
      )
      const demoHandleNote = `Unique demo identity for this run: handle "${runDemoHandle}", email "${runDemoEmail}". Use "${runDemoHandle}" for Username / Profile URL fields, and use "${runDemoEmail}" for Email fields on public/non-auth forms (Job Application, Contact, Inquiry) — NEVER hardcode john.doe@example.com or test@example.com. (For Login / Sign Up registration forms with vault credentials, continue using secret:reg.username / secret:login.username.)`
      if (
        postRegLoginCheckTriggered &&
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
          notes: stepNotes,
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

      const isLogoutStep = decision.actions.some((a) => {
        if (a.type !== 'click' || !('agentId' in a) || !a.agentId) return false
        const el = obs.elements.find((e) => e.id === a.agentId)
        return Boolean(el && /\b(log\s*out|sign\s*out)\b/i.test(el.name || ''))
      })
      const hasNonAuthFormOrContentAction = decision.actions.some(
        (a) =>
          a.type === 'fill' ||
          a.type === 'select' ||
          a.type === 'check' ||
          a.type === 'upload' ||
          a.type === 'standardChecks' ||
          a.type === 'click'
      )
      const selectedChecklistItem = decision.checklistItemId
        ? memory.item(decision.checklistItemId)
        : undefined
      if (
        (auth.isVerifiedAuthenticated || memory.hasCompletedLogin) &&
        selectedChecklistItem &&
        inferItemKind(selectedChecklistItem) === 'auth' &&
        !isLoginPromptVisible(obs) &&
        !isLogoutStep
      ) {
        if (
          selectedChecklistItem.status === 'pending' ||
          selectedChecklistItem.status === 'in_progress'
        ) {
          memory.transition(selectedChecklistItem.id, 'passed', {
            reason: 'Login completed and authenticated view active',
            force: true,
          })
        }
        if (hasNonAuthFormOrContentAction) {
          const isStdChecks = decision.actions.some((a) => a.type === 'standardChecks')
          const openNonAuth = memory.scope.items.filter(
            (i) =>
              (i.status === 'pending' || i.status === 'in_progress') &&
              inferItemKind(i) !== 'auth'
          )
          const replacement =
            (isStdChecks
              ? openNonAuth.find((i) => inferItemKind(i) === 'form_validation')
              : undefined) ||
            openNonAuth.find((i) => inferItemKind(i) === 'form_submit') ||
            openNonAuth.find((i) => inferItemKind(i) === 'content') ||
            openNonAuth[0]
          if (replacement) {
            decision.checklistItemId = replacement.id
          }
        }
        if (selectedChecklistItem.status === 'passed' && decision.itemUpdates.length > 0) {
          decision.itemUpdates = decision.itemUpdates.filter(
            (u) =>
              !(
                u.itemId === selectedChecklistItem.id &&
                (u.status === 'blocked' || u.status === 'failed')
              )
          )
        }
      }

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
        const finishSummaryRaw = finishAction.type === 'finish' ? finishAction.summary || '' : ''
        const claimsRegSuccess =
          (/\b(regist(?:er(?:ed)?|ration)|account\s+created|sign(?:ed)?\s*up|submitted|completed|success(?:fully)?)\b/i.test(
            finishSummaryRaw
          ) &&
            !/\b(fail(?:ed|ure)?|unable|cannot|could\s+not|blocked|error|incomplete|not\s+submitted)\b/i.test(
              finishSummaryRaw
            )) ||
          decision.itemUpdates.some((u) => u.status === 'passed') ||
          memory.scope.items.some(
            (i) =>
              i.status === 'passed' &&
              /\b(regist|sign[\s-]*up|create\s+account|submit)\b/i.test(i.title)
          )
        const hasPreviewOrRegisterAvailable = obs.elements.some((e) => {
          if (
            e.region === 'header' ||
            e.region === 'footer' ||
            e.region === 'sidebar' ||
            e.rowContext ||
            !e.state.enabled ||
            e.widget
          ) {
            return false
          }
          const trimmedName = (e.name || '').trim()
          return (
            (isClickableObservedElement(e) ||
              /^(?:preview|register|submit|confirm)$/i.test(trimmedName)) &&
            (/^(?:preview)$/i.test(trimmedName) || FORWARD_SUBMIT_BTN_RE.test(trimmedName))
          )
        })
        if (
          isRegistrationGoal &&
          !registrationSubmitted &&
          prematureRegFinishRejections < 1 &&
          budget.stepsLeft() > 0 &&
          claimsRegSuccess &&
          hasPreviewOrRegisterAvailable
        ) {
          prematureRegFinishRejections++
          pendingNotes.push(
            'Registration has NOT been submitted yet ("Register" was never clicked). Do NOT finish yet — click "Preview" (if on edit form) and then click "Register" to actually submit.'
          )
          await hooks.onChecklist?.(memory.scope)
          await hooks.onBudget?.(budget.snapshot())
          stepIndex--
          continue
        }

        const openSubmitItem = memory.scope.items.find(
          (i) =>
            (i.status === 'pending' || i.status === 'in_progress') &&
            (inferItemKind(i) === 'form_submit' ||
              (inferItemKind(i) === 'auth' && i.risk === 'mutating'))
        )
        const hasVisibleFinalSubmit = obs.elements.some(
          (e) =>
            isClickableObservedElement(e) &&
            /^(?:register|submit|confirm|complete registration)$/i.test((e.name || '').trim())
        )
        const previewClickedWithoutFinalSubmit = clickedPreviewInRun && !clickedFinalSubmitInRun
        if (
          prematureSubmitNudges < 2 &&
          openSubmitItem &&
          !memory.hasSubmittedForm &&
          (hasVisibleFinalSubmit || previewClickedWithoutFinalSubmit)
        ) {
          prematureSubmitNudges++
          pendingNotes.push(
            `Cannot finish yet: "${openSubmitItem.title}" has not been submitted. A Preview screen showing entered details is NOT a confirmation. Scroll down if needed and click the final "Register" / "Submit" button.`
          )
          await hooks.onChecklist?.(memory.scope)
          await hooks.onBudget?.(budget.snapshot())
          stepIndex--
          continue
        }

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

        const finishVisibleErr = auth.extractVisibleFieldValidationError(obs)
        const SERVER_ERROR_RE = /something went wrong|server error|internal error|\b500\b|\b502\b|\b503\b/i
        const findItemServerError = (
          item: (typeof memory.scope.items)[number]
        ): { stepId: string; url: string; note: string } | undefined => {
          const evidenceIds = item.evidenceStepIds ?? []
          for (let idx = evidenceIds.length - 1; idx >= 0; idx--) {
            const sid = evidenceIds[idx]
            const outcome = stepOutcomeById.get(sid)
            if (!outcome || outcome.verdict === 'met') continue
            const stepFindings = findingsByStepId.get(sid) ?? []

            let matchedNote: string | undefined
            for (const f of stepFindings) {
              if (f.request && f.request.status >= 500 && f.request.status <= 599) {
                const reqPath = normalizeRoutePath(f.request.url, outcome.url || obs.url)
                matchedNote = `Server error: ${f.request.method.toUpperCase()} ${reqPath} returned ${f.request.status} at ${sid}`
                break
              }
              if (f.category === 'console_network' || /\bHTTP\s+5\d{2}\b/i.test(f.title)) {
                const blob = `${f.title} ${f.detail}`
                const statusMatch = blob.match(/\b(5\d{2})\b/)
                if (statusMatch) {
                  const reqMatch = blob.match(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)/i)
                  if (reqMatch) {
                    const reqPath = normalizeRoutePath(reqMatch[2], outcome.url || obs.url)
                    matchedNote = `Server error: ${reqMatch[1].toUpperCase()} ${reqPath} returned ${statusMatch[1]} at ${sid}`
                  } else {
                    matchedNote = `Server error: ${f.title} at ${sid}`
                  }
                  break
                }
              }
            }

            if (!matchedNote) {
              const alertHit =
                (outcome.detail && SERVER_ERROR_RE.test(outcome.detail) ? outcome.detail : undefined) ||
                stepFindings.find((f) => SERVER_ERROR_RE.test(`${f.title} ${f.detail}`))?.detail ||
                (idx === evidenceIds.length - 1
                  ? finishVisibleErr && SERVER_ERROR_RE.test(finishVisibleErr)
                    ? finishVisibleErr
                    : obs.alerts.find((a) => SERVER_ERROR_RE.test(a))
                  : undefined)
              if (alertHit) {
                const cleanAlert = alertHit.replace(/^Server error:\s*/i, '').trim()
                matchedNote = `Server error: "${cleanAlert}" at ${sid}`
              }
            }

            if (matchedNote) {
              return {
                stepId: sid,
                url: outcome.url || obs.url,
                note: matchedNote,
              }
            }
          }
          return undefined
        }

        const currentPathAtFinish = normalizeRoutePath(obs.url, obs.url)
        const getItemReachState = (item: (typeof memory.scope.items)[number]) => {
          const evidenceIds = item.evidenceStepIds ?? []
          const lastSid = evidenceIds[evidenceIds.length - 1]
          const lastOutcome = lastSid ? stepOutcomeById.get(lastSid) : undefined
          const stats = itemStepStats.get(item.id)
          const hasOwnMet =
            (stats?.met ?? 0) > 0 ||
            evidenceIds.some((sid) => stepOutcomeById.get(sid)?.verdict === 'met')
          const hasOwnNonMet =
            (stats?.nonMet ?? 0) > 0 ||
            evidenceIds.some((sid) => {
              const v = stepOutcomeById.get(sid)?.verdict
              return v !== undefined && v !== 'met'
            })
          const allAttributedNonMet = hasOwnNonMet && !hasOwnMet
          const latestStepPassed = !allAttributedNonMet && lastOutcome?.verdict === 'met'
          const delayedNavLanded =
            !allAttributedNonMet &&
            evidenceIds.some((sid) => {
              const o = stepOutcomeById.get(sid)
              return Boolean(
                o && o.verdict === 'met' && normalizeRoutePath(o.url, obs.url) !== currentPathAtFinish
              )
            })
          const kind = inferItemKind(item)
          const isContentItem = kind === 'content'
          const isNavOrContent = isContentItem || kind === 'navigation'
          const itemBlobForReach = `${item.title} ${item.scenarios.join(' ')}`
          const isPassiveReadOnlyContent =
            isContentItem &&
            item.area !== 'search_filter_sort' &&
            item.area !== 'pagination' &&
            item.area !== 'tabs_accordions' &&
            item.area !== 'overlays' &&
            item.area !== 'forms' &&
            !INTERACTIVE_OR_FRONTEND_ITEM_RE.test(itemBlobForReach)
          const itemIdxForReach = memory.scope.items.findIndex((it) => it.id === item.id)
          const hasPrecedingFormSubmit =
            itemIdxForReach > 0 &&
            memory.scope.items
              .slice(0, itemIdxForReach)
              .some((it) => inferItemKind(it) === 'form_submit')
          const contentPageReached =
            isPassiveReadOnlyContent &&
            !finishVisibleErr &&
            !hasOwnNonMet &&
            (hasOwnMet ||
              delayedNavLanded ||
              (evidenceIds.length === 0 &&
                !hasPrecedingFormSubmit &&
                memory.scope.items.some(
                  (other) =>
                    other.id !== item.id &&
                    other.status === 'passed' &&
                    (inferItemKind(other) === 'navigation' || inferItemKind(other) === 'auth')
                )))
          return {
            lastSid,
            lastOutcome,
            latestStepPassed,
            delayedNavLanded,
            allAttributedNonMet,
            stats,
            isMutatingSubmission: kind === 'form_submit',
            isNavOrContent,
            contentPageReached,
          }
        }

        const updateRejections: string[] = []
        memory.applyItemUpdates(decision.itemUpdates, updateRejections, currentFormContainerSig)

        const acceptedPassItemIds = new Set<string>()
        // Reconcile open read-only `content` items when a prior form_submit succeeded and DOM proof is visible now
        const hasSucceededFormSubmit =
          Boolean(lastMetFormSubmitStepId) ||
          memory.scope.items.some(
            (it) =>
              inferItemKind(it) === 'form_submit' &&
              it.status === 'passed' &&
              (it.evidenceStepIds ?? []).some((sid) => stepOutcomeById.get(sid)?.verdict === 'met')
          )
        if (hasSucceededFormSubmit && submittedEntityValues.size > 0) {
          const renderedPageText = buildRenderedPageText(obs)
          const submittedValuesList = Array.from(submittedEntityValues)
          const passiveEvidenceStepId =
            lastMetStepByPath.get(currentPathAtFinish) ||
            lastMetFormSubmitStepId ||
            stepId
          for (let idx = 0; idx < memory.scope.items.length; idx++) {
            const item = memory.scope.items[idx]
            if (item.status !== 'pending' && item.status !== 'in_progress') continue
            const reach = getItemReachState(item)
            const passiveCheck = hasPassiveContentEvidenceOnPage({
              item,
              itemIndex: idx,
              scopeItems: memory.scope.items,
              obs,
              decision,
              finishSummary: finishSummaryRaw,
              hasSucceededFormSubmit,
              submittedValues: submittedValuesList,
              renderedPageText,
              hasVisibleError: Boolean(finishVisibleErr),
              hasItemServerError: Boolean(findItemServerError(item)),
              hasOwnNonMet: reach.allAttributedNonMet || (reach.stats?.nonMet ?? 0) > 0,
            })
            if (passiveCheck.matched) {
              const matchedPreview = opts.vault.scrub(passiveCheck.matchedValue)
              memory.transition(item.id, 'passed', {
                stepId: passiveEvidenceStepId,
                reason: `Verified on current page — observed "${matchedPreview}" in rendered page content`,
                force: true,
              })
              acceptedPassItemIds.add(item.id)
            }
          }
        }

        for (const u of decision.itemUpdates) {
          if (u.status !== 'passed') continue
          const item = memory.item(u.itemId)
          if (!item || (item.status !== 'pending' && item.status !== 'in_progress')) continue
          const reach = getItemReachState(item)
          if (reach.allAttributedNonMet) continue
          if (alreadyAppliedVisible && reach.isMutatingSubmission) continue
          if (findItemServerError(item)) continue
          const allowDelayedPass =
            reach.delayedNavLanded &&
            !finishVisibleErr &&
            (!reach.isMutatingSubmission || memory.hasSubmittedForm)
          if (reach.latestStepPassed || reach.contentPageReached || allowDelayedPass) {
            memory.transition(item.id, 'passed', {
              ...(reach.lastSid && reach.latestStepPassed ? { stepId: reach.lastSid } : {}),
              reason: u.note || reach.lastOutcome?.detail || 'Verified on reached view',
              force: true,
            })
            acceptedPassItemIds.add(item.id)
          }
        }
        const remainingRejections = updateRejections.filter(
          (rej) => !Array.from(acceptedPassItemIds).some((id) => rej.includes(id))
        )
        if (remainingRejections.length) pendingNotes.push(...remainingRejections)

        const open = memory.scope.items.filter(
          (i) => i.status === 'pending' || i.status === 'in_progress'
        )
        if (open.length && finishRejections < 2 && budget.stepsLeft() > 1) {
          finishRejections++
          const openDetails = open.map((item) =>
            describeOpenItemForFinishRejection(item, getItemReachState(item))
          )
          const extra = remainingRejections.length
            ? ` Rejected updates: ${remainingRejections.join(' ')}`
            : ''
          const msg = `FINISH REJECTED (do NOT call "finish" again until resolved): ${open.length} open item(s) remain — ${openDetails.join('; ')}.${extra} Take a concrete action now instead of repeating finish.`
          pendingNotes.push(msg)
          // Do not emit an orphan StepLog for internal finish retries (avoids phantom Test Case cards in UI)
          await hooks.onChecklist?.(memory.scope)
          await hooks.onBudget?.(budget.snapshot())
          stepIndex--
          continue
        }
        const serverErrorByItemId = new Map<string, { stepId: string; url: string; note: string }>()
        for (const item of open) {
          const found = findItemServerError(item)
          if (found) serverErrorByItemId.set(item.id, found)
        }

        let hasSiteServerError = false
        let hadForceBlockedItems = false

        for (const i of open) {
          const isMutatingSubmission = inferItemKind(i) === 'form_submit'
          if (alreadyAppliedVisible && isMutatingSubmission) {
            hadForceBlockedItems = true
            memory.transition(i.id, 'blocked', {
              reason:
                'Already applied/completed for this account before submission (status already showed "Applied" after login), so the application form did not open in this run.',
              force: true,
            })
            continue
          }

          const serverErr = serverErrorByItemId.get(i.id)
          if (serverErr) {
            hasSiteServerError = true
            memory.transition(i.id, 'failed', {
              stepId: serverErr.stepId,
              reason: serverErr.note,
              force: true,
            })
            continue
          }

          const currentIdx = memory.scope.items.findIndex((item) => item.id === i.id)
          const evidenceIds = i.evidenceStepIds ?? []
          const reach = getItemReachState(i)

          if (evidenceIds.length === 0) {
            const earlierFailed = memory.scope.items.find(
              (item, idx) => idx < currentIdx && serverErrorByItemId.has(item.id)
            )
            if (!finishVisibleErr && isMutatingSubmission && !earlierFailed) {
              const priorSubmitEntry = Array.from(stepOutcomeById.entries()).find(
                ([, o]) => o.verdict === 'met' && /^Submitted\b|^Form submitted\b/i.test(o.detail)
              )
              const expectText =
                decision.expect?.kind === 'text_appears' ? (decision.expect.text || '').trim() : ''
              const currentObsText = expectText
                ? [
                    obs.title,
                    ...obs.headings,
                    ...obs.alerts,
                    ...obs.elements.map((e) => e.name || ''),
                    obs.bodyTextSample || '',
                    serializeObservation(obs),
                  ]
                    .join(' ')
                    .toLowerCase()
                : ''
              const priorSubmitConfirmed = Boolean(
                priorSubmitEntry &&
                  (decision.expect?.kind === 'text_appears'
                    ? expectText.length > 0 && currentObsText.includes(expectText.toLowerCase())
                    : (priorSubmitEntry[1].url === obs.url ||
                        normalizeRoutePath(priorSubmitEntry[1].url || '', obs.url) ===
                          currentPathAtFinish) &&
                      i.id === decision.checklistItemId)
              )
              if (priorSubmitEntry && priorSubmitConfirmed) {
                const [priorSubmitSid] = priorSubmitEntry
                memory.transition(i.id, 'passed', {
                  stepId: priorSubmitSid,
                  reason: `Confirmed created/submitted in earlier step (${priorSubmitSid}) and verified on current page`,
                  force: true,
                })
                continue
              }
            }
            hadForceBlockedItems = true
            const attributedFailureNote =
              reach.stats?.lastBlockedReason || reach.stats?.lastNonMetDetail
            memory.transition(i.id, reach.stats && !reach.stats.lastBlockedReason ? 'failed' : 'blocked', {
              reason:
                attributedFailureNote ||
                (earlierFailed
                  ? `Not reached because "${earlierFailed.title}" failed`
                  : 'Not attempted before finish'),
              force: true,
            })
            continue
          }

          const allOwnStepsMet = evidenceIds.every(
            (sid) => stepOutcomeById.get(sid)?.verdict === 'met'
          )
          if (i.risk === 'mutating' && allOwnStepsMet) {
            const ownLastUrl = stepOutcomeById.get(evidenceIds[evidenceIds.length - 1])?.url || obs.url
            const ownPath = normalizeRoutePath(ownLastUrl, obs.url)
            const laterServerFailed = memory.scope.items.find((laterItem, idx) => {
              if (idx <= currentIdx || laterItem.risk !== 'mutating') return false
              const laterErr = serverErrorByItemId.get(laterItem.id)
              if (!laterErr) return false
              return normalizeRoutePath(laterErr.url, obs.url) === ownPath
            })
            if (laterServerFailed) {
              memory.transition(i.id, 'passed', {
                reason: `Completed; flow progressed to "${laterServerFailed.title}"`,
                force: true,
              })
              continue
            }
          }

          if (
            !reach.allAttributedNonMet &&
            (reach.latestStepPassed ||
              reach.contentPageReached ||
              (reach.isNavOrContent && reach.delayedNavLanded && !finishVisibleErr))
          ) {
            memory.transition(i.id, 'passed', {
              ...(reach.lastSid && reach.latestStepPassed ? { stepId: reach.lastSid } : {}),
              reason:
                (reach.latestStepPassed ? reach.lastOutcome?.detail : undefined) ||
                'Verified on reached page/view',
              force: true,
            })
            continue
          }

          hadForceBlockedItems = true
          const ownDetail =
            (reach.lastOutcome && reach.lastOutcome.verdict !== 'met'
              ? reach.lastOutcome.detail
              : undefined) ||
            reach.stats?.lastBlockedReason ||
            reach.stats?.lastNonMetDetail ||
            memory.getLastNonMetDetailForItem(i)
          const isGenericNonMet =
            !ownDetail || /UI state did not change|skipped\s*[—-]\s*already tried/i.test(ownDetail)
          const blockNote =
            finishVisibleErr && isGenericNonMet
              ? `Website error: "${finishVisibleErr}"`
              : ownDetail || 'Not confirmed passed before finish'
          memory.transition(i.id, 'blocked', { reason: blockNote, force: true })
        }
        if (reconcileHonestItemStatuses()) {
          hadForceBlockedItems = true
        }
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
            checklistItemId: finishDecision.checklistItemId,
            url: post.url,
            fingerprint: post.fingerprint,
            evidence: {},
          }))
        await emitUniqueFindings(finishModelFindings)
        stepOutcomeById.set(stepId, {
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
      let attemptedStandardChecksInTurn = false
      let shouldSkipLockZeroStandardChecks = false
      let ranStandardChecksCount = 0
      let ranNonSkippedStandardChecks = 0
      let standardChecksContainerSig = ''
      let submissionCtx: VerifyContext | undefined
      const currentObs = obs
      let mutatedInTurn = false
      let actedInsideDialog = false
      let batchTruncated = false
      let lastFailedAction: AgentAction | undefined
      let uploadedDirectlyInTurn = false
      let uploadedTargetKeyInTurn = ''
      let clickedCropConfirmInTurn = false
      let clickedPreviewInTurn = false
      let attemptedLoginClickInTurn = false
      let attemptedOtpSubmitInTurn = false
      let clickedFinalRegSubmitInTurn = false
      let attemptedPostRegLoginSubmitInTurn = false
      let lastActionSettled = false
      let requestedPromptResult: { summary: string; ok: boolean } | null = null
      let turnPreFeedback: PageFeedback | undefined
      let submissionPreFeedback: PageFeedback | undefined
      let lastActionStartedAt = 0
      let lastActionEndedAt = 0
      let submissionActionStartedAt = 0
      let submissionActionEndedAt = 0
      let submissionAgentId: string | undefined
      let preActionDrained = false

      const filledFormCount = currentObs.formState.filter((s) => /:1($|:|!)/.test(s)).length
      const currentBasePath =
        currentObs.pathname.split('?')[0].replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
      if (refilledEmailValue !== null && decision.actions.length > 0) {
        const refilledNorm = refilledEmailValue.trim().toLowerCase()
        const redundantEmailIndices = new Set<number>()
        for (let idx = 0; idx < decision.actions.length; idx++) {
          const actItem = decision.actions[idx]
          if (actItem.type !== 'fill') continue
          const el = currentObs.elements.find((e) => e.id === actItem.agentId)
          if (!el) continue
          const isEmailEl =
            el.widget === 'email' ||
            /e-?mail|already\s*registered/i.test(`${el.name || ''} ${el.actionHint || ''} ${el.sig || ''}`) ||
            actItem.valueRef === 'secret:reg.username'
          if (!isEmailEl) continue
          const domEmailVal = await activePage
            .evaluate((id) => {
              const node = document.querySelector(`[data-agent-id="${CSS.escape(id)}"]`) as HTMLInputElement | null
              if (node && 'value' in node) return node.value
              const emailInp = document.querySelector('input[type="email"]') as HTMLInputElement | null
              return emailInp ? emailInp.value : ''
            }, actItem.agentId)
            .catch(() => '')
          if (domEmailVal.trim().toLowerCase() === refilledNorm) {
            redundantEmailIndices.add(idx)
          }
        }
        if (redundantEmailIndices.size > 0) {
          const remainingActions = decision.actions.filter((_, idx) => !redundantEmailIndices.has(idx))
          if (remainingActions.length > 0) {
            decision.actions = remainingActions
          } else {
            const regProgressBtn =
              currentObs.elements.find(
                (e) =>
                  isClickableObservedElement(e) &&
                  e.region !== 'header' &&
                  e.region !== 'footer' &&
                  e.state.enabled &&
                  /^(?:preview|register)$/i.test((e.name || '').trim())
              ) ||
              currentObs.elements.find(
                (e) =>
                  isClickableObservedElement(e) &&
                  e.region !== 'header' &&
                  e.region !== 'footer' &&
                  e.state.enabled &&
                  /\b(preview|register)\b/i.test(e.name || '') &&
                  !/\b(already\s+have|edit|back|cancel|close)\b/i.test(e.name || '')
              )
            if (regProgressBtn) {
              for (const key of Array.from(memory.triedActionKeys)) {
                if (
                  /\bclick\b/i.test(key) &&
                  ((regProgressBtn.id && key.includes(regProgressBtn.id)) ||
                    (regProgressBtn.sig && key.includes(regProgressBtn.sig)))
                ) {
                  memory.triedActionKeys.delete(key)
                }
              }
              decision.actions = [{ type: 'click', agentId: regProgressBtn.id }]
              refilledEmailValue = null
              pendingNotes.push(
                `Skipped redundant email re-fill ([secret] is already entered) and clicked "${regProgressBtn.name.trim()}" instead.`
              )
            }
          }
        }
      }
      const barrierNote = (idx: number, why: string) => {
        if (idx < decision.actions.length - 1) {
          batchTruncated = true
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

      for (let actionIdx = 0; actionIdx < decision.actions.length; actionIdx++) {
        let action = decision.actions[actionIdx]
        if (action.type === 'request_credentials') {
          if (action.purpose === 'registration') {
            autoPromptedRegCreds = true
          }
          const toolRes = await auth.handleToolRequestCredentials(
            activePage,
            action.purpose,
            action.reason,
            pendingNotes
          )
          if (toolRes.cancelledRun) {
            reason = 'cancelled'
            batchTruncated = true
            break
          }
          actionSummaries.push(toolRes.summary)
          if (toolRes.blockedReason) blockedReasons.push(toolRes.blockedReason)
          executedActions.push(action)
          requestedPromptResult = { summary: toolRes.summary, ok: toolRes.ok }
          if (actionIdx < decision.actions.length - 1) batchTruncated = true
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
            batchTruncated = true
            break
          }
          actionSummaries.push(toolRes.summary)
          if (toolRes.blockedReason) blockedReasons.push(toolRes.blockedReason)
          executedActions.push(action)
          requestedPromptResult = { summary: toolRes.summary, ok: toolRes.ok }
          if (actionIdx < decision.actions.length - 1) batchTruncated = true
          break
        }
        let targetId = 'agentId' in action && action.agentId ? action.agentId : ''
        let targetEl = targetId ? currentObs.elements.find((e) => e.id === targetId) : undefined
        let targetSig = targetEl?.sig

        // Preview-screen guard: redirect accidental "Edit Profile" click to enabled "Register"/"Submit"/"Confirm"
        const isRegRouteForPreview = /\/(?:register|registration)(?:\/|$|\?)/i.test(
          currentObs.pathname || ''
        )
        if (
          isRegRouteForPreview &&
          action.type === 'click' &&
          targetEl &&
          targetEl.region !== 'header' &&
          targetEl.region !== 'footer' &&
          targetEl.region !== 'sidebar' &&
          !targetEl.rowContext &&
          isClickableObservedElement(targetEl) &&
          EDIT_PROFILE_BTN_RE.test((targetEl.name || '').trim())
        ) {
          const hasInlineOrDupErrors =
            Boolean(auth.detectDuplicateRegistrationEmail(currentObs)) ||
            currentObs.elements.some((e) =>
              Boolean(e.inlineError || e.constraints?.validationMessage)
            ) ||
            currentObs.forms.some(
              (f) => (f.invalidFields?.length ?? 0) > 0 || Boolean(f.passwordMismatch)
            )
          const isPreviewForwardCandidate = (e: Observation['elements'][number]) =>
            e.region !== 'header' &&
            e.region !== 'footer' &&
            e.region !== 'sidebar' &&
            !e.rowContext &&
            e.state.enabled &&
            !e.widget
          const forwardSubmitBtn =
            currentObs.elements.find(
              (e) =>
                isPreviewForwardCandidate(e) &&
                isClickableObservedElement(e) &&
                FORWARD_SUBMIT_BTN_RE.test((e.name || '').trim())
            ) ||
            currentObs.elements.find(
              (e) =>
                isPreviewForwardCandidate(e) &&
                /^register$|^submit$|^confirm$/i.test((e.name || '').trim())
            )
          if (!hasInlineOrDupErrors && forwardSubmitBtn) {
            const origEditLabel = (targetEl.name || 'Edit Profile').trim()
            const targetForwardLabel = (forwardSubmitBtn.name || 'Register').trim()
            pendingNotes.push(
              `Redirected "${origEditLabel}" click to enabled "${targetForwardLabel}" (${forwardSubmitBtn.id}) to submit registration.`
            )
            action = { type: 'click', agentId: forwardSubmitBtn.id }
            targetId = forwardSubmitBtn.id
            targetEl = forwardSubmitBtn
            targetSig = forwardSubmitBtn.sig
          }
        }

        // Premature Login guard: block clicking Login/Sign In while registration has not been submitted yet
        if (
          isRegistrationGoal &&
          !registrationSubmitted &&
          action.type === 'click' &&
          targetEl &&
          (targetEl.role === 'link' ||
            targetEl.role === 'button' ||
            targetEl.role === 'submit' ||
            /\bbtn\b/i.test(targetEl.actionHint || '')) &&
          /\b(log\s*in|sign\s*in)\b/i.test((targetEl.name || '').trim()) &&
          !/\b(already\s+have.*register|forgot)\b/i.test((targetEl.name || '').trim())
        ) {
          const inRegContextPre =
            isRegistrationPromptVisible(currentObs) ||
            /\/[^/]*(?:register|registration|sign[-_]?up|join|create[-_]?account)[^/]*(?:\/|$|\?)/i.test(
              currentObs.pathname || ''
            ) ||
            currentObs.dialogs.some((d) =>
              /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account|join)\b/i.test(
                d.title || ''
              )
            )
          const hasRegFormInputsOnScreen =
            inRegContextPre &&
            !isLoginPromptVisible(currentObs) &&
            currentObs.elements.some(
              (e) =>
                (e.region === 'main' || e.region === 'modal') &&
                ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role) &&
                e.widget !== 'search' &&
                !/\b(search|filter|query|find)\b/i.test(e.name || '')
            )
          const hasPreviewOrRegisterBtnOnScreen = currentObs.elements.some(
            (e) =>
              (e.region === 'main' || e.region === 'modal') &&
              (e.role === 'button' ||
                e.role === 'submit' ||
                (e.role === 'link' && /\bbtn\b/i.test(e.actionHint || '')) ||
                /\bpreview\b/i.test((e.name || '').trim())) &&
              /\b(preview|register|complete\s+registration|create\s+account)\b/i.test(
                (e.name || '').trim()
              ) &&
              !/\b(already\s+have|edit|back|cancel|close)\b/i.test(e.name || '')
          )
          if (hasRegFormInputsOnScreen || hasPreviewOrRegisterBtnOnScreen) {
            blockedReasons.push(
              `Blocked premature Login click "${targetEl.name.trim()}" before registration submission`
            )
            pendingNotes.push(
              'Do NOT click Login yet — you have not clicked "Register" to submit the registration form. Click "Preview" / "Register" first.'
            )
            barrierNote(actionIdx, `premature Login click "${targetEl.name.trim()}" was blocked`)
            break
          }
        }

        action = auth.rewriteFillAction(currentObs, action, targetEl)

        // Mid-form reload guardrail: compare exact normalized pathname + non-dialog link identity
        if (
          action.type === 'click' &&
          targetEl &&
          targetEl.role === 'link' &&
          !targetEl.inDialog &&
          currentObs.forms.length > 0 &&
          filledFormCount >= 2
        ) {
          const hintUrlMatch = (targetEl.actionHint || '').match(/https?:\/\/[^\s"'<>]+/i)
          const rawLinkTarget = targetEl.hrefPath || hintUrlMatch?.[0] || ''
          const linkNormPath = rawLinkTarget
            ? normalizeRoutePath(rawLinkTarget, currentObs.url)
            : ''
          const pointsToExactCurrentRoute = Boolean(
            linkNormPath && currentBasePath && currentBasePath !== '/' && linkNormPath === currentBasePath
          )
          const looksLikeSelfRegNav =
            /regist|sign[-_]?up|join/i.test(currentBasePath) &&
            /\b(join(?:\s+as\s+pro)?|register\s+now|sign\s*up)\b/i.test(targetEl.name)
          if (pointsToExactCurrentRoute || looksLikeSelfRegNav) {
            const reasonMsg = `Blocked clicking link "${targetEl.name}" because it reloads ${currentBasePath} and wipes your filled form fields. Use the form's own Preview/Submit button inside [MAIN] (and fill any missing_required / empty_fields first).`
            blockedReasons.push(`Blocked mid-form reload link "${targetEl.name}"`)
            pendingNotes.push(reasonMsg)
            barrierNote(actionIdx, `reload link "${targetEl.name}" was blocked`)
            break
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
        const uploadErrRe = UPLOAD_ERR_RE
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
            barrierNote(actionIdx, `duplicate upload "${targetLabel}" was skipped`)
            break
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
            barrierNote(actionIdx, `repeated navigation "${btnLabel}" was skipped`)
            break
          }
        }

        const actionContainerSig =
          action.type === 'standardChecks'
            ? buildContainerSig(
                currentObs.pathname,
                currentObs.dialogs[0]?.title,
                (currentObs.forms.find((f) => f.submitId === action.formAgentId) || currentObs.forms[0])?.id
              )
            : currentFormContainerSig

        if (!mutatedInTurn && memory.alreadyTried(currentObs.structuralFp, action, targetSig, actionContainerSig)) {
          const humanTarget =
            targetEl?.name?.trim() ||
            targetEl?.actionHint?.trim() ||
            (action.type === 'navigate' ? action.path : '') ||
            action.type
          skippedLabels.push(`${targetId || action.type} "${humanTarget}"`)
          blockedReasons.push(`${action.type} "${humanTarget}" skipped — already tried`)
          if (action.type === 'standardChecks') {
            pendingNotes.push(
              'standardChecks already ran on this form and recorded its findings. Do NOT call standardChecks again and do NOT close/reopen the modal to retry it.'
            )
          } else {
            const altIds = cachedFrontier.untriedElementIds.filter((id) => id !== targetId).slice(0, 6)
            pendingNotes.push(
              `Skipped duplicate ${action.type} on "${humanTarget}". Pick a DIFFERENT element${altIds.length ? ` (untried: ${altIds.join(', ')})` : ''} or move to the next checklist item.`
            )
          }
          barrierNote(actionIdx, `already-tried ${action.type} on "${humanTarget}" was skipped`)
          break
        }

        if (
          !mutatedInTurn &&
          !memory.alreadyTried(currentObs.structuralFp, action, targetSig, actionContainerSig) &&
          memory.getZeroChangeAttempts(currentObs.structuralFp, action, targetSig, actionContainerSig) === 1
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

        const secretCheck = await auth.ensureActiveSecretReady(activePage, action, pendingNotes)
        if (secretCheck.cancelledRun) {
          reason = 'cancelled'
          batchTruncated = true
          break
        }
        if (!secretCheck.ok) {
          if (secretCheck.blockedReason) blockedReasons.push(secretCheck.blockedReason)
          batchTruncated = true
          break
        }

        let approvedDestructiveForAction = false
        const verdict = actionPolicy.check(action, currentObs, memory.item(decision.checklistItemId))
        if (verdict.kind === 'block') {
          blockedReasons.push(verdict.reason)
          pendingHints.push('policy_block')
          pendingNotes.push(`Policy blocked ${action.type}: ${verdict.reason}`)
          barrierNote(actionIdx, `policy blocked ${action.type}`)
          break
        }
        if (verdict.kind === 'allow' && verdict.autoApprovedReason) {
          approvedDestructiveForAction = true
          actionSummaries.push(`[Policy] ${verdict.autoApprovedReason}`)
          if (hasCreatedRecordInRun || /created in this run/i.test(verdict.autoApprovedReason)) {
            lastDeleteTargetedCreatedRecord = true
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
            blockedReasons.push(`Approval denied/timed out: ${verdict.reason}`)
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
              !autoPromptedRegCreds &&
              (!auth.isVerifiedAuthenticated || isRegistrationPromptVisible(currentObs))
            ) {
              autoPromptedRegCreds = true
              const toolRes = await auth.handleToolRequestCredentials(
                activePage,
                'registration',
                `Registration credentials needed to fill ${action.valueRef}`,
                pendingNotes
              )
              if (toolRes.cancelledRun) {
                reason = 'cancelled'
                batchTruncated = true
                break
              }
              if (toolRes.blockedReason) blockedReasons.push(toolRes.blockedReason)
            }
            if (!opts.vault.has(key)) {
              blockedReasons.push(`Secret "${action.valueRef}" is not configured in vault`)
              pendingNotes.push(
                `Secret "${action.valueRef}" is not configured in vault. Do NOT use valueRef "${action.valueRef}". Either call { "type": "request_credentials" } first, OR fill a realistic demo value directly using plaintext "value" (e.g. "QaPass123!") without "valueRef".`
              )
              continue
            }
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
            { afterMutation: mutatedInTurn, onPointer: hooks.onPointer, onFrame: opts.onFrame }
          )
        } finally {
          if (approvedDestructiveForAction) {
            activeTelemetry.setApprovedDestructiveWindow(false)
          }
        }
        const actionEndedAt = Date.now()
        lastActionStartedAt = actionStartedAt
        lastActionEndedAt = actionEndedAt
        lastActionSettled = Boolean(res.alreadySettled)

        actionSummaries.push(res.summary)

        if (action.type === 'standardChecks') {
          attemptedStandardChecksInTurn = true
          const stdForm =
            currentObs.forms.find((f) => f.submitId === action.formAgentId) || currentObs.forms[0]
          const stdSig =
            buildContainerSig(
              currentObs.pathname,
              currentObs.dialogs[0]?.title,
              stdForm?.id
            ) || currentObs.pathname
          if (res.standardChecks?.length) {
            standardChecksContainerSig = stdSig
            zeroStandardChecksCountBySig.delete(stdSig)
          } else {
            const nextZeroCount = (zeroStandardChecksCountBySig.get(stdSig) ?? 0) + 1
            zeroStandardChecksCountBySig.set(stdSig, nextZeroCount)
            if (nextZeroCount === 1) {
              shouldSkipLockZeroStandardChecks = true
              pendingNotes.push(
                'standardChecks ran 0 checks because the active form/modal does not have a visible Submit button yet. Do NOT leave the modal or touch footer Contact/Get-In-Touch forms — fill the currently visible field(s) inside the modal first to reveal the remaining fields and Submit button.'
              )
            } else {
              shouldSkipLockZeroStandardChecks = false
              pendingNotes.push(
                'standardChecks found no runnable checks in this form — do not retry standardChecks or touch footer forms; proceed directly to filling and submitting the active form.'
              )
            }
          }
        }

        if (action.type === 'listMore') {
          expandRegionForNextObs = action.region || 'main'
        }

        if (res.standardChecks?.length) {
          ranStandardChecksCount = res.standardChecks.length
          ranNonSkippedStandardChecks = res.standardChecks.filter((c) => c.status !== 'skipped').length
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
          lastFailedAction = action
          pendingHints.push('stale_handle')
          pendingNotes.push(`Handle for ${action.type} became stale; re-observe and pick the fresh element ID.`)
          if (actionIdx < decision.actions.length - 1) batchTruncated = true
          break
        }

        const isProgressionSubmitClick =
          action.type === 'click' &&
          /^(?:preview|register|submit|confirm|next|continue)$/i.test((targetEl?.name || '').trim())
        const isSkippedDisabledSummary = /skipped\s*\(disabled\)/i.test(res.summary || '')

        if (res.error || (isProgressionSubmitClick && isSkippedDisabledSummary)) {
          lastFailedAction = action
          const scrubbedErr = opts.vault.scrub(res.error || res.summary || 'skipped (disabled)')
          const isDisabledProgressionBtn =
            isProgressionSubmitClick && /disabled/i.test(`${scrubbedErr} ${res.summary || ''}`)
          const isStalePostMutationDisable = mutatedInTurn && /\bDISABLED\b/.test(scrubbedErr)
          const isSelectOcclusionFailure =
            action.type === 'select' &&
            /occlud|intercept|pointer\s*events|timeout|did not stick|remained/i.test(scrubbedErr)
          if (
            !isDisabledProgressionBtn &&
            !isStalePostMutationDisable &&
            !isSelectOcclusionFailure &&
            !/Secret placeholder not configured/i.test(res.error || '') &&
            /DISABLED|blocked|intercepted|no file input|not a file input|not found in/i.test(scrubbedErr)
          ) {
            memory.markHardBlocked(currentObs.structuralFp, action, targetSig, actionContainerSig)
          }
          if (isDisabledProgressionBtn) {
            const btnName = (targetEl?.name || 'Submit').trim()
            const checkboxHints = (currentObs.uncheckedCandidateCheckboxes || []).slice(0, 5)
            const errorHints = (currentObs.visibleValidationHints || []).slice(0, 3)
            const detailParts: string[] = []
            if (checkboxHints.length > 0) {
              detailParts.push(`Unchecked candidate checkboxes: [${checkboxHints.map((c) => `"${c}"`).join(', ')}].`)
            }
            if (errorHints.length > 0) {
              detailParts.push(`Visible error/helper hints: [${errorHints.map((h) => `"${h}"`).join(', ')}].`)
            }
            pendingNotes.push(
              `"${btnName}" is currently disabled. ${detailParts.join(' ')} Check any required/agreement checkbox or fix any visible error/length/format rule, then click "${btnName}" once enabled.`
            )
          } else {
            pendingNotes.push(`Action error: ${scrubbedErr}. Try another element, value, or mark item blocked/failed.`)
          }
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
            const isValidationStep = Boolean(
              selectedItem && inferItemKind(selectedItem) === 'form_validation'
            )
            const fieldKey = targetSig || targetId || targetEl?.name || String(actionIdx)
            if (
              action.type === 'fill' &&
              typeof action.value === 'string' &&
              !action.valueRef &&
              !isLoginPromptVisible(currentObs) &&
              !isSearchOrFilterControl &&
              targetEl &&
              !isPasswordInputElement(targetEl)
            ) {
              const trimmedVal = action.value.trim()
              const fieldMeta = `${targetEl.name || ''} ${targetEl.actionHint || ''}`
              if (
                trimmedVal.length >= 3 &&
                trimmedVal.length <= 120 &&
                /\b(title|name|slug|heading|album|video|post|article|subject|label)\b/i.test(
                  fieldMeta
                )
              ) {
                pendingCreatedRecordDrafts.add(trimmedVal)
              }
              // Track non-secret filled values for strict post-submit DOM proof (skip negative validation steps)
              if (
                !isValidationStep &&
                !/pass|pwd|otp|code|token|secret|cvv/i.test(fieldMeta) &&
                !opts.vault.keyFor(action.value)
              ) {
                const scrubbedVal = opts.vault.scrub(action.value).trim()
                if (isMeaningfulCreatedValue(scrubbedVal)) {
                  pendingSubmittedEntityValues.set(fieldKey, scrubbedVal)
                }
              }
            } else if (
              action.type === 'select' &&
              !isValidationStep &&
              !isLoginPromptVisible(currentObs) &&
              !isSearchOrFilterControl &&
              typeof action.option === 'string'
            ) {
              const scrubbedOpt = opts.vault.scrub(action.option).trim()
              const lowerOpt = scrubbedOpt.toLowerCase()
              const isRunSpecificOption =
                lowerOpt.includes(runDemoHandle.toLowerCase()) ||
                Array.from(submittedEntityValues).some((v) => v.toLowerCase() === lowerOpt)
              if (isMeaningfulCreatedValue(scrubbedOpt) && isRunSpecificOption) {
                pendingSubmittedEntityValues.set(fieldKey, scrubbedOpt)
              }
            }
          }
          auth.captureRegistrationFill(currentObs, action, targetEl)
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
            memory.hasUploadedFileInRun = true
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
          if (action.type === 'click' && /\b(preview|register|submit)\b/i.test(clickedLabel)) {
            refilledEmailValue = null
          }
          if (action.type === 'click' && /\bpreview\b/i.test(clickedLabel)) {
            clickedPreviewInTurn = true
            clickedPreviewInRun = true
          }
          if (
            (action.type === 'click' || (action.type === 'press' && action.key.toLowerCase() === 'enter')) &&
            /\b(log\s*out|sign\s*out)\b/i.test(clickedLabel)
          ) {
            auth.markLoggedOut()
            lastSavedVerifiedAuth = false
          }
          const isLoginActionClick =
            isLoginPromptVisible(currentObs) ||
            (!auth.isVerifiedAuthenticated && /\b(log\s*in|sign\s*in)\b/i.test(clickedLabel))
          if (action.type === 'click' && isLoginActionClick) {
            attemptedLoginClickInTurn = true
          }
          if (
            action.type === 'click' &&
            auth.otpState === 'ready' &&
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
          const isFinalSubmitClick =
            action.type === 'click' &&
            !isLoginActionClick &&
            !isNonSubmitDialogBtn &&
            targetEl?.region !== 'header' &&
            targetEl?.region !== 'footer' &&
            targetEl?.region !== 'sidebar' &&
            !targetEl?.rowContext &&
            Boolean(targetEl && isClickableObservedElement(targetEl)) &&
            FORWARD_SUBMIT_BTN_RE.test(clickedLabel.trim())
          if (isFinalSubmitClick) {
            clickedFinalSubmitInRun = true
          }
          const isRegPageCtx =
            isRegistrationPromptVisible(currentObs) ||
            /\/[^/]*(?:register|registration|sign[-_]?up|join|create[-_]?account)[^/]*(?:\/|$|\?)/i.test(
              currentObs.pathname || ''
            ) ||
            currentObs.dialogs.some((d) =>
              /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account|join)\b/i.test(
                d.title || ''
              )
            ) ||
            (isRegistrationGoal && clickedPreviewInRun)
          const isExplicitRegSubmitName =
            /\b(register|sign\s*up|create\s+account|complete\s+registration)\b/i.test(
              clickedLabel
            ) && !/\b(already\s+have|edit|back|cancel|close)\b/i.test(clickedLabel)
          const isFinalRegSubmitBtn =
            action.type === 'click' &&
            !isLoginActionClick &&
            !isNonSubmitDialogBtn &&
            targetEl?.region !== 'header' &&
            targetEl?.region !== 'footer' &&
            targetEl?.region !== 'sidebar' &&
            !targetEl?.rowContext &&
            (isExplicitRegSubmitName ||
              (isFinalSubmitClick && (clickedPreviewInRun || isRegPageCtx)))
          const hadFilledRegInputs =
            filledFormCount >= 1 ||
            memory.hasMutatedNonAuthForm ||
            clickedPreviewInRun ||
            Boolean(auth.regCapture.email || auth.regCapture.password)
          if (
            isRegPageCtx &&
            isFinalRegSubmitBtn &&
            (hadFilledRegInputs ||
              /\b(register|complete\s+registration|create\s+account)\b/i.test(clickedLabel))
          ) {
            registrationSubmitted = true
            clickedFinalRegSubmitInTurn = true
          }
          const isTwoStepLoginStepOne =
            isLoginActionClick && currentObs.elements.filter(isPasswordInputElement).length === 0
          const isPostRegLoginSubmit =
            (auth.isPostRegLoginVerify || isRegistrationGoal) &&
            isLoginPromptVisible(currentObs) &&
            !isTwoStepLoginStepOne &&
            !isNonSubmitDialogBtn &&
            ((action.type === 'click' &&
              (targetEl?.role === 'button' ||
                targetEl?.role === 'submit' ||
                /\b(log\s*in|sign\s*in|submit)\b/i.test(clickedLabel)) &&
              !/\b(forgot|reset|register|sign\s*up|create\s*account|join|google|facebook|apple|show|hide|toggle|remember)\b/i.test(
                clickedLabel
              )) ||
              (action.type === 'press' && action.key.toLowerCase() === 'enter'))
          if (isPostRegLoginSubmit) {
            attemptedPostRegLoginSubmitInTurn = true
            attemptedLoginClickInTurn = true
          }
          if ((res.isSubmission && !isTwoStepLoginStepOne) || isPostRegLoginSubmit) {
            submissionActionStartedAt = actionStartedAt
            submissionActionEndedAt = actionEndedAt
            submissionPreFeedback = preActionFeedback || turnPreFeedback
            submissionAgentId = action.type === 'click' ? action.agentId : undefined
            submissionCtx = {
              isSubmission: true,
              sawLoader: res.sawLoader,
              stillLoading: res.stillLoading,
              waitedMs: res.waitedMs,
              submitLabel: targetEl?.name || (isPostRegLoginSubmit ? 'Log In' : 'Submit'),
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

      // 3e. Post-action re-observe, verifyExpectation, and auth/registration/upload reconciliation
      let post = await safeObserve(activePage, activeTelemetry, opts.vault, {
        detectEmptySections: isCompleteProfileGoal,
        skipSettle: lastActionSettled,
        expandRegion: expandRegionForNextObs,
      })
      const postFeedback = await collectFeedback(activePage)
      expandRegionForNextObs = undefined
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

      memory.invalidateClickLocks({
        preStructuralFp: obs.structuralFp,
        postStructuralFp: post.structuralFp,
        dialogChanged: obs.dialogs.length !== post.dialogs.length,
        mutatedContainerSig: mutatedInTurn ? currentFormContainerSig : undefined,
      })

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
      const activeChecklistItem = decision.checklistItemId
        ? memory.item(decision.checklistItemId)
        : undefined
      const verifyCtx: VerifyContext = {
        ...(submissionCtx || {}),
        isDestructiveItem: Boolean(
          activeChecklistItem &&
            (activeChecklistItem.risk === 'destructive' ||
              inferItemKind(activeChecklistItem) === 'destructive')
        ),
        isPostRegLoginVerify: auth.isPostRegLoginVerify,
        isRegistrationGoal,
        baseOrigin: origin,
        windowRequests,
        preFeedback: submissionPreFeedback || turnPreFeedback,
        postFeedback,
        submitFormAgentId: submissionAgentId,
        executedActionsCount: executedActions.length,
        actionSummaries,
        blockedReasons,
        promptResult: requestedPromptResult ?? undefined,
        standardChecks:
          ranStandardChecksCount > 0
            ? {
                total: ranStandardChecksCount,
                nonSkipped: ranNonSkippedStandardChecks,
                failedTitles: stdFindings.map((f) => f.title),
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

      let unlockPublicEmailRetryAfterRecord = false
      if (
        !isRegFlow &&
        verify.verdict === 'not_met' &&
        /already\s+(?:exist|exists|registered|applied|in\s+use|taken)|duplicate\s+email/i.test(
          verify.detail
        )
      ) {
        const prevDemoEmail = runDemoEmail
        do {
          runDemoEmail = `qa${Date.now().toString(36).slice(-4)}${Math.floor(100 + Math.random() * 900)}@example.com`
        } while (runDemoEmail === prevDemoEmail)
        unlockPublicEmailRetryAfterRecord = true
        for (const key of Array.from(memory.triedActionKeys)) {
          if (/\bclick\b/i.test(key) && /\b(submit|apply|send|confirm)\b/i.test(key)) {
            memory.triedActionKeys.delete(key)
          }
        }
        pendingNotes.push(
          `Website rejected the email (${opts.vault.scrub(verify.detail)}). Update the Email field to "${runDemoEmail}" (and re-enter the visible Security Code/Captcha if refreshed), then click Submit again.`
        )
      }

      if (clickedPreviewInTurn && verify.verdict === 'met') {
        const hasPostFinalSubmit = post.elements.some(
          (e) =>
            isClickableObservedElement(e) &&
            /^(?:register|submit|confirm|complete registration)$/i.test((e.name || '').trim())
        )
        pendingNotes.push(
          hasPostFinalSubmit
            ? 'Preview screen is open — the form is NOT submitted yet. Click the final "Register" / "Submit" button now (do NOT click "Preview" again and do NOT call done yet).'
            : 'Preview screen is open — the form is NOT submitted yet. Scroll down to find and click the final "Register" / "Submit" button (do NOT click "Preview" again and do NOT call done yet).'
        )
      }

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
            memory.markStepPassed(stepId)
            memory.transition(item.id, 'in_progress', { stepId })
          }
        }
      }

      const postUploadErrRe = UPLOAD_ERR_RE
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

      let unlockUploadRetryAfterRecord = false
      const clearCurrentUploadTriedKeys = () => {
        const postContainerSig =
          post.forms.length > 0
            ? buildContainerSig(post.pathname, post.dialogs[0]?.title, post.forms[0]?.id)
            : currentFormContainerSig
        const postBasePath = post.pathname.split('?')[0].toLowerCase()
        for (const key of Array.from(memory.triedActionKeys)) {
          if (!/\bupload\b/i.test(key)) continue
          if (
            (postContainerSig && key.includes(postContainerSig)) ||
            (currentFormContainerSig && key.includes(currentFormContainerSig)) ||
            key.includes(post.pathname) ||
            (postBasePath && key.toLowerCase().includes(postBasePath)) ||
            key.includes(obs.structuralFp) ||
            key.includes(post.structuralFp) ||
            !key.includes('/')
          ) {
            memory.triedActionKeys.delete(key)
          }
        }
      }
      if (verify.verdict === 'not_met' && UPLOAD_ERR_RE.test(verify.detail)) {
        const postUploadPrefix = `${post.pathname}|`
        for (const key of Array.from(confirmedUploadKeys)) {
          if (key.startsWith(postUploadPrefix)) {
            confirmedUploadKeys.delete(key)
          }
        }
        clearCurrentUploadTriedKeys()
        unlockUploadRetryAfterRecord = true
        pendingNotes.push(
          `Form requires additional images (${opts.vault.scrub(verify.detail)}). Upload more images directly to the SAME form's drag-and-drop / file input zone inside the form — do NOT touch promotional "Upload Now" links outside the form.`
        )
      }

      const postCredErrCheck = auth.detectRegistrationCredentialError(post, postFeedback.errors)
      const hasInlineRegValidationErr =
        post.elements.some((e) => Boolean(e.inlineError || e.constraints?.validationMessage)) ||
        postFeedback.errors.length > 0 ||
        /Blocked by native browser validation|Native browser validation triggered/i.test(
          verify.detail
        )
      if (clickedFinalRegSubmitInTurn && (Boolean(postCredErrCheck) || hasInlineRegValidationErr)) {
        registrationSubmitted = false
      }
      const postRegPath = /\/(register|registration|sign[-_]?up|create[-_]?account)(?:\/|$|\?)/i.test(
        post.pathname || ''
      )
      const postFilledCount = post.formState.filter((s) => /:1($|:|!)/.test(s)).length
      const postTextForRegBanner = [
        post.title,
        ...post.headings,
        ...post.alerts,
        ...postFeedback.successes,
        ...postFeedback.statuses,
        ...post.telemetry.dialogMessages,
        post.bodyTextSample || '',
      ].join(' ')
      const hasClearRegSuccess =
        Boolean(verify.hasNewPositiveFeedback) ||
        /email verification required/i.test(verify.detail) ||
        ACCOUNT_UNVERIFIED_RE.test(postTextForRegBanner) ||
        /verification\s+(?:email|link)|activation\s+(?:email|link)|account\s+created|successfully\s+registered/i.test(
          postTextForRegBanner
        ) ||
        (verify.verdict === 'met' && post.pathname !== obs.pathname && !postRegPath)
      const reloadedBlankRegPage =
        postRegPath &&
        !hasClearRegSuccess &&
        (postFilledCount === 0 ||
          (filledFormCount >= 2 && postFilledCount < Math.floor(filledFormCount / 2)))
      const regSubmitNeedsLoginVerify =
        registrationSubmitted &&
        !postRegLoginCheckTriggered &&
        !postCredErrCheck &&
        !hasInlineRegValidationErr &&
        !hasClearRegSuccess &&
        (verify.verdict !== 'met' || reloadedBlankRegPage)
      if (regSubmitNeedsLoginVerify) {
        postRegLoginCheckTriggered = true
        auth.enablePostRegLoginVerification()
        verify.findings = verify.findings.filter(
          (f) => !/Submission stayed stuck on loading screen/i.test(f.title)
        )
        if (/Loading screen stayed active|Submission stayed stuck on loading screen/i.test(verify.detail)) {
          verify.verdict = 'unclear'
        }
        pendingNotes.push(
          'Registration was ALREADY submitted (no clear confirmation toast appeared or the page reset). Do NOT re-fill or re-submit the registration form. Instead, open the Login modal/page and attempt to log in using the exact same credentials (secret:login.username / secret:login.password) to verify whether the account was created. If login succeeds OR the website says the account needs email verification/activation, account creation is CONFIRMED (mark registration passed). If login says invalid/not found, report that registration failed.'
        )
      }

      const postAuthRes = await auth.evaluatePostAction(
        obs,
        post,
        stepId,
        verify,
        { attemptedLoginClickInTurn, attemptedOtpSubmitInTurn },
        memory,
        pendingNotes,
        postFeedback.errors
      )
      if (postAuthRes === 'auth_lost') {
        reason = 'auth_lost'
        break
      }
      await syncVerifiedStorageState()

      const confirmedPostRegLoginInTurn =
        (auth.isPostRegLoginVerify ||
          /^Account creation confirmed via login check/i.test(verify.detail)) &&
        (attemptedPostRegLoginSubmitInTurn ||
          (attemptedLoginClickInTurn && Boolean(submissionCtx?.isSubmission))) &&
        verify.verdict === 'met'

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
        !regSubmitNeedsLoginVerify &&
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
        lastMetFormSubmitStepId = stepId
        hasCreatedRecordInRun = true
        for (const draft of pendingCreatedRecordDrafts) {
          createdRecordHints.add(draft)
        }
        for (const val of pendingSubmittedEntityValues.values()) {
          submittedEntityValues.add(val)
        }
        createdRecordHints.add(runDemoHandle)
        pendingCreatedRecordDrafts.clear()
        pendingSubmittedEntityValues.clear()
        await auth.maybeEmitCapturedRegistration(memory, obs.url, obs.title)
      } else if (confirmedPostRegLoginInTurn) {
        memory.recordFormSubmission({
          stepId,
          containerSig: buildContainerSig(obs.pathname, obs.dialogs[0]?.title, obs.forms[0]?.id),
          label: 'Register (verified via login)',
        })
        lastMetFormSubmitStepId = stepId
        for (const val of pendingSubmittedEntityValues.values()) {
          submittedEntityValues.add(val)
        }
        pendingSubmittedEntityValues.clear()
        await auth.maybeEmitCapturedRegistration(memory, obs.url, obs.title)
      } else if (
        !regSubmitNeedsLoginVerify &&
        !attemptedLoginClickInTurn &&
        activeChecklistItem &&
        inferItemKind(activeChecklistItem) === 'form_submit' &&
        verify.verdict === 'met' &&
        hasVerifiedSubmitEvidence &&
        executedActions.some((a) => a.type === 'click' || a.type === 'press')
      ) {
        // Record submitted entity values even when a custom-labeled submit button bypassed submissionCtx heuristics
        lastMetFormSubmitStepId = stepId
        for (const val of pendingSubmittedEntityValues.values()) {
          submittedEntityValues.add(val)
        }
        pendingSubmittedEntityValues.clear()
      }

      const inRegContextPost =
        isRegistrationPromptVisible(post) ||
        /regist|sign[-_]?up|join|create[-_]?account/i.test(post.pathname || '') ||
        post.dialogs.some((d) => /regist|sign[-_]?up|join|create\s*account/i.test(d.title || ''))
      const hadCredBeforeStep = inRegContextPost
        ? auth.detectRegistrationCredentialError(obs, turnPreFeedback?.errors)
        : null
      const postCredError = inRegContextPost
        ? auth.detectRegistrationCredentialError(post, postFeedback.errors)
        : null
      const filledEmailInTurn = executedActions.some((a) => {
        if (a.type !== 'fill') return false
        if (a.valueRef === 'secret:reg.username') return true
        const el = obs.elements.find((e) => e.id === a.agentId)
        const postEl = post.elements.find((e) => e.id === a.agentId || (el?.sig && e.sig === el.sig))
        const blob = `${el?.name || ''} ${el?.actionHint || ''} ${el?.inlineError || ''} ${el?.sig || ''} ${postEl?.name || ''}`
        return Boolean(
          el?.widget === 'email' ||
            postEl?.widget === 'email' ||
            /e-?mail|already\s*registered|duplicate/i.test(blob)
        )
      })
      const filledPasswordInTurn = executedActions.some((a) => {
        if (a.type !== 'fill') return false
        if (a.valueRef === 'secret:reg.password') return true
        const el = obs.elements.find((e) => e.id === a.agentId)
        const postEl = post.elements.find((e) => e.id === a.agentId || (el?.sig && e.sig === el.sig))
        return Boolean((el && isPasswordInputElement(el)) || (postEl && isPasswordInputElement(postEl)))
      })
      if (
        awaitingDuplicateEmailRefill &&
        filledEmailInTurn &&
        auth.detectRegistrationCredentialError(post, postFeedback.errors)?.field !== 'email'
      ) {
        awaitingDuplicateEmailRefill = false
        try {
          const resolvedEmail = opts.vault.resolve('{{secret:reg.username}}').trim()
          if (resolvedEmail) refilledEmailValue = resolvedEmail
        } catch {
          if (auth.regCapture.email) refilledEmailValue = auth.regCapture.email
        }
        if (!clickedPreviewInTurn) {
          pendingNotes.push(
            'Registration email has ALREADY been updated to the fresh email ([secret]) and the duplicate-email error is cleared. Do NOT fill the Email field again — click "Preview" or "Register" now.'
          )
        }
      }
      const clickedRegSubmitOrPreviewInTurn = executedActions.some((a) => {
        if (a.type === 'press' && a.key.toLowerCase() === 'enter') return true
        if (a.type !== 'click') return false
        const clickedEl = obs.elements.find((e) => e.id === a.agentId)
        return /\b(preview|register|submit|sign\s*up|create\s*account|join|next|continue|confirm)\b/i.test(
          clickedEl?.name || ''
        )
      })
      let unlockRegEmailFillAfterRecord = false
      let unlockRegPasswordFillAfterRecord = false
      if (postCredError) {
        if (postCredError.field === 'email') unlockRegEmailFillAfterRecord = true
        if (postCredError.field === 'password') unlockRegPasswordFillAfterRecord = true
        const shouldHandleCredError =
          postCredError.field === 'password'
            ? !hadCredBeforeStep ||
              hadCredBeforeStep.field !== 'password' ||
              clickedRegSubmitOrPreviewInTurn ||
              filledPasswordInTurn ||
              windowRequests.length > 0
            : !hadCredBeforeStep ||
              hadCredBeforeStep.field !== 'email' ||
              clickedRegSubmitOrPreviewInTurn ||
              filledEmailInTurn ||
              windowRequests.length > 0
        if (shouldHandleCredError) {
          const withinRetryLimit =
            postCredError.field === 'password' ? regPasswordRetries < 2 : dupRegEmailRetries < 2
          if (withinRetryLimit) {
            if (postCredError.field === 'password') {
              regPasswordRetries++
            } else {
              dupRegEmailRetries++
            }
            const credRes = await auth.handleRegistrationCredentialError(
              post,
              postFeedback.errors,
              activePage
            )
            if (credRes.cancelledRun) {
              reason = 'cancelled'
              break
            }
            if (credRes.newPassword) {
              const pwdCount = await activePage
                .evaluate(() => {
                  for (const prev of Array.from(document.querySelectorAll('[data-agent-pwd-refill]'))) {
                    prev.removeAttribute('data-agent-pwd-refill')
                  }
                  const isVis = (el: Element): boolean => {
                    const s = window.getComputedStyle(el)
                    if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
                      return false
                    }
                    const r = el.getBoundingClientRect()
                    return r.width > 1 && r.height > 1
                  }
                  const pwds = Array.from(document.querySelectorAll('input[type="password"]')).filter(
                    (el): el is HTMLInputElement =>
                      el instanceof HTMLInputElement && isVis(el) && !el.disabled && !el.readOnly
                  )
                  pwds.forEach((inp, idx) => inp.setAttribute('data-agent-pwd-refill', String(idx)))
                  return pwds.length
                })
                .catch(() => 0)

              let directPwdRefillOk = false
              if (pwdCount > 0) {
                try {
                  for (let idx = 0; idx < pwdCount; idx++) {
                    const pwdLoc = activePage.locator(`[data-agent-pwd-refill="${idx}"]`).first()
                    await pwdLoc.fill(credRes.newPassword, { timeout: 4000 })
                    await pwdLoc.evaluate((el) => {
                      el.removeAttribute('data-agent-pwd-refill')
                      el.dispatchEvent(new Event('input', { bubbles: true }))
                      el.dispatchEvent(new Event('change', { bubbles: true }))
                      ;(el as HTMLElement).blur()
                    })
                  }
                  await activePage.waitForTimeout(400).catch(() => {})
                  post = await safeObserve(activePage, activeTelemetry, opts.vault, {
                    detectEmptySections: isCompleteProfileGoal,
                  })
                  directPwdRefillOk = true
                } catch {
                  await activePage
                    .evaluate(() => {
                      for (const el of Array.from(document.querySelectorAll('[data-agent-pwd-refill]'))) {
                        el.removeAttribute('data-agent-pwd-refill')
                      }
                    })
                    .catch(() => {})
                }
              }

              if (directPwdRefillOk) {
                for (const key of Array.from(memory.triedActionKeys)) {
                  if (
                    (/\bclick\b/i.test(key) && /\b(preview|register|submit)\b/i.test(key)) ||
                    (/\bfill\b/i.test(key) && /\bpassword\b/i.test(key))
                  ) {
                    memory.triedActionKeys.delete(key)
                  }
                }
                pendingNotes.push(
                  `Registration password was updated ([secret]) to fix Website error: "${credRes.error || postCredError.error}". Do NOT refill password again unless a new error appears; continue filling remaining fields or click "Preview" / "Register".`
                )
              } else if (credRes.note) {
                pendingNotes.push(credRes.note.split(credRes.newPassword).join('[secret]'))
              }
            } else if (credRes.newEmail) {
              const foundEmailInput = await activePage
                .evaluate(() => {
                  for (const prev of Array.from(document.querySelectorAll('[data-agent-dup-email-refill]'))) {
                    prev.removeAttribute('data-agent-dup-email-refill')
                  }
                  const isVis = (el: Element): boolean => {
                    const s = window.getComputedStyle(el)
                    if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
                      return false
                    }
                    const r = el.getBoundingClientRect()
                    return r.width > 1 && r.height > 1
                  }
                  const inputs = Array.from(
                    document.querySelectorAll(
                      'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="password"])'
                    )
                  ).filter(
                    (el): el is HTMLInputElement =>
                      el instanceof HTMLInputElement && isVis(el) && !el.disabled && !el.readOnly
                  )
                  const getLabelText = (inp: HTMLInputElement): string => {
                    const parts: string[] = []
                    if (inp.id) {
                      const lbl = document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)
                      if (lbl) parts.push(lbl.textContent || '')
                    }
                    const wrapLabel = inp.closest('label')
                    if (wrapLabel) parts.push(wrapLabel.textContent || '')
                    const container = inp.closest('.form-group, .field, .mb-3, .input-group, div, td')
                    if (container) {
                      for (const l of Array.from(
                        container.querySelectorAll(
                          'label, .invalid-feedback, .error-message, .text-danger, span.error, p.error'
                        )
                      )) {
                        parts.push(l.textContent || '')
                      }
                    }
                    return parts.join(' ').replace(/\s+/g, ' ').trim()
                  }
                  const emailRe = /email|already\s*registered/i
                  const target =
                    inputs.find((inp) => inp.type.toLowerCase() === 'email') ||
                    inputs.find((inp) => {
                      const meta = [
                        inp.name || '',
                        inp.id || '',
                        inp.placeholder || '',
                        inp.getAttribute('aria-label') || '',
                        getLabelText(inp),
                      ].join(' ')
                      return emailRe.test(meta)
                    })
                  if (!target) return false
                  target.setAttribute('data-agent-dup-email-refill', '1')
                  return true
                })
                .catch(() => false)

              let directRefillOk = false
              if (foundEmailInput) {
                const emailLoc = activePage.locator('[data-agent-dup-email-refill="1"]').first()
                try {
                  await emailLoc.fill(credRes.newEmail, { timeout: 4000 })
                  await emailLoc.evaluate((el) => {
                    el.removeAttribute('data-agent-dup-email-refill')
                    el.dispatchEvent(new Event('input', { bubbles: true }))
                    el.dispatchEvent(new Event('change', { bubbles: true }))
                    ;(el as HTMLElement).blur()
                  })
                  await activePage.waitForTimeout(400).catch(() => {})
                  post = await safeObserve(activePage, activeTelemetry, opts.vault, {
                    detectEmptySections: isCompleteProfileGoal,
                  })
                  directRefillOk = true
                } catch {
                  await emailLoc
                    .evaluate((el) => el.removeAttribute('data-agent-dup-email-refill'))
                    .catch(() => {})
                }
              }

              if (directRefillOk) {
                awaitingDuplicateEmailRefill = false
                refilledEmailValue = credRes.newEmail
                for (const key of Array.from(memory.triedActionKeys)) {
                  if (/\bclick\b/i.test(key) && /\b(preview|register|submit)\b/i.test(key)) {
                    memory.triedActionKeys.delete(key)
                  }
                }
                pendingNotes.push(
                  'Registration email has ALREADY been updated to the fresh email ([secret]) and the duplicate-email error is cleared. Do NOT fill the Email field again — click "Preview" or "Register" now.'
                )
              } else {
                awaitingDuplicateEmailRefill = true
                if (credRes.note) {
                  pendingNotes.push(credRes.note.split(credRes.newEmail).join('[secret]'))
                }
              }
            } else if (credRes.note) {
              pendingNotes.push(credRes.note)
            }
          } else {
            pendingNotes.push(
              `Website error: "${postCredError.error}" persisted after 2 ${postCredError.field} retries. Do not retry the same ${postCredError.field}; mark the registration item failed or blocked referencing this website error.`
            )
          }
        }
      }

      const ranZeroStandardChecks =
        (attemptedStandardChecksInTurn || executedActions.some((a) => a.type === 'standardChecks')) &&
        ranStandardChecksCount === 0
      if (ranNonSkippedStandardChecks > 0) {
        if (stdFindings.length === 0) {
          memory.recordValidationRun(
            standardChecksContainerSig ||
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

      // 3f. Record replay steps, emit findings/screenshot/hooks, and check completion or stall
      for (const cap of stepCaptures) {
        let safeAction: AgentAction = cap.action
        if (cap.action.type === 'fill') {
          if (cap.action.valueRef) {
            const { value: _dropped, ...rest } = cap.action
            safeAction = rest
          } else {
            const matchedKey =
              typeof cap.action.value === 'string'
                ? opts.vault.keyFor(cap.action.value)
                : undefined
            if (matchedKey) {
              const { value: _dropped, ...rest } = cap.action
              safeAction = { ...rest, valueRef: `secret:${matchedKey}` }
            } else if (cap.isPassword) {
              safeAction = { ...cap.action, value: '[secret]' }
            } else if (cap.action.value !== undefined) {
              safeAction = { ...cap.action, value: opts.vault.scrub(cap.action.value) }
            }
          }
        }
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

      const postVisibleValidationErr = auth.extractVisibleFieldValidationError(
        post,
        postFeedback.errors
      )
      const scrubbedActionSummaries = actionSummaries.map((s) => opts.vault.scrub(s))
      const scrubbedBlockedReasons = blockedReasons.map((s) => {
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

      const isInternalStep = executedActions.length === 0
      const stepHasFinding = (findingsByStepId.get(stepId) ?? []).some((f) => f.severity !== 'info')
      const hasErrorMutatingReq = windowRequests.some(
        (r) =>
          r.sameOrigin &&
          ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method.toUpperCase()) &&
          r.status !== null &&
          r.status >= 400
      )
      const isMainEvent =
        Boolean(submissionCtx?.isSubmission && verify.submissionVerified) ||
        Boolean(verify.hasNewPositiveFeedback) ||
        post.pathname !== obs.pathname ||
        post.dialogs.length !== obs.dialogs.length ||
        attemptedLoginClickInTurn ||
        attemptedOtpSubmitInTurn ||
        confirmedPostRegLoginInTurn
      const shouldCaptureStepScreenshot = isInternalStep
        ? stepHasFinding
        : stepIndex === 0 ||
          stepId === 'step_001' ||
          verify.verdict !== 'met' ||
          stepHasFinding ||
          hasErrorMutatingReq ||
          isMainEvent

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

      const loggedDecision: AgentDecision = { ...decision, expect: effectiveExpect }

      stepOutcomeById.set(stepId, {
        verdict: verify.verdict,
        detail: verify.detail,
        url: post.url,
      })
      if (executedActions.length > 0 && verify.verdict === 'met') {
        lastMetStepByPath.set(normalizeRoutePath(post.url, post.url), stepId)
      }
      if (decision.checklistItemId) {
        const prevStats = itemStepStats.get(decision.checklistItemId) ?? { met: 0, nonMet: 0 }
        if (executedActions.length > 0 && verify.verdict === 'met') {
          prevStats.met += 1
        } else {
          prevStats.nonMet += 1
          prevStats.lastNonMetDetail = verify.detail || scrubbedActionSummaries[0] || prevStats.lastNonMetDetail
          if (scrubbedBlockedReasons[0]) {
            prevStats.lastBlockedReason = scrubbedBlockedReasons[0]
          }
        }
        itemStepStats.set(decision.checklistItemId, prevStats)
      }

      const unlockZeroStandardChecksKey =
        ranZeroStandardChecks && shouldSkipLockZeroStandardChecks
      const preRecordTriedKeys = unlockZeroStandardChecksKey
        ? new Set(memory.triedActionKeys)
        : undefined
      memory.record(
        obs.structuralFp,
        executedActions,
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
          containerSig: standardChecksContainerSig || currentFormContainerSig,
          ...(lastFailedAction ? { failedAction: lastFailedAction } : {}),
          activeFormContainerSig:
            post.forms.length > 0
              ? buildContainerSig(post.pathname, post.dialogs[0]?.title, post.forms[0]?.id)
              : currentFormContainerSig,
          isNavOrAuthStep: Boolean(
            post.pathname !== obs.pathname ||
              executedActions.some((a) => a.type === 'navigate' || a.type === 'goBack') ||
              (obs.dialogs.length > post.dialogs.length &&
                !isLoginPromptVisible(post) &&
                !isOtpPromptVisible(post).visible &&
                executedActions.some((a) => a.type === 'click' || a.type === 'press')) ||
              (attemptedLoginClickInTurn &&
                !isLoginPromptVisible(post) &&
                !isOtpPromptVisible(post).visible) ||
              (attemptedOtpSubmitInTurn && !isOtpPromptVisible(post).visible)
          ),
          internal: executedActions.length === 0,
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
              (executedActions.length > 0 &&
                executedActions.every((a) => a.type === 'standardChecks')))
          ) {
            memory.triedActionKeys.delete(key)
          }
        }
      }
      if (unlockUploadRetryAfterRecord) {
        clearCurrentUploadTriedKeys()
      }
      if (
        unlockRegEmailFillAfterRecord ||
        unlockRegPasswordFillAfterRecord ||
        unlockPublicEmailRetryAfterRecord
      ) {
        const emailTokens = new Set<string>()
        const passwordTokens = new Set<string>()
        const submitTokens = new Set<string>()
        if (unlockPublicEmailRetryAfterRecord && submissionAgentId) {
          submitTokens.add(submissionAgentId)
        }
        for (const el of [...obs.elements, ...post.elements]) {
          if (
            el.widget === 'email' ||
            (el.role === 'textbox' && /\b(e-?mail)\b/i.test(el.name || ''))
          ) {
            if (el.id) emailTokens.add(el.id)
            if (el.sig) emailTokens.add(el.sig)
          }
          if (isPasswordInputElement(el)) {
            if (el.id) passwordTokens.add(el.id)
            if (el.sig) passwordTokens.add(el.sig)
          }
          if (
            isClickableObservedElement(el) &&
            /\b(preview|register|submit|sign\s*up|create\s*account|join|next|continue|confirm|apply|send|save)\b/i.test(
              el.name || ''
            )
          ) {
            if (el.id) submitTokens.add(el.id)
            if (el.sig) submitTokens.add(el.sig)
          }
        }
        const shouldUnlockEmail =
          unlockRegEmailFillAfterRecord || unlockPublicEmailRetryAfterRecord
        for (const key of Array.from(memory.triedActionKeys)) {
          const isEmailFillKey =
            shouldUnlockEmail &&
            /\bfill\b/i.test(key) &&
            (/\bemail\b/i.test(key) || Array.from(emailTokens).some((t) => key.includes(t)))
          const isPasswordFillKey =
            unlockRegPasswordFillAfterRecord &&
            /\bfill\b/i.test(key) &&
            (/\bpassword\b/i.test(key) || Array.from(passwordTokens).some((t) => key.includes(t)))
          const isSubmitClickKey =
            /\bclick\b/i.test(key) &&
            (/\b(preview|register|submit|apply|send|confirm)\b/i.test(key) ||
              Array.from(submitTokens).some((t) => key.includes(t)))
          if (isEmailFillKey || isPasswordFillKey || isSubmitClickKey) {
            memory.triedActionKeys.delete(key)
          }
        }
      }
      if (executedActions.length === 0 && scrubbedBlockedReasons.length > 0) {
        memory.note(scrubbedBlockedReasons.join('; '))
      }

      if (verify.verdict === 'met' && ranNonSkippedStandardChecks > 0 && stdFindings.length === 0) {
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

      if (confirmedPostRegLoginInTurn) {
        const unverifiedMatch = verify.detail.match(
          /^Account creation confirmed via login check — Website error:\s*"([^"]+)"/i
        )
        const isConfirmedViaUnverified =
          Boolean(unverifiedMatch) || ACCOUNT_UNVERIFIED_RE.test(verify.detail)
        const formattedUnverifiedError = unverifiedMatch?.[1] || ''
        const regPassReason = isConfirmedViaUnverified
          ? verify.detail
          : `Account creation confirmed via login check (${verify.detail})`

        const openRegItems = memory.scope.items.filter(
          (i) =>
            (i.status === 'pending' || i.status === 'in_progress') &&
            (inferItemKind(i) === 'form_submit' || inferItemKind(i) === 'auth')
        )
        const primaryRegItem =
          openRegItems.find((i) =>
            /\b(regist|sign[\s-]*up|create\s+account|join|submit)\b/i.test(
              `${i.title} ${i.scenarios.join(' ')}`
            )
          ) || openRegItems[0]

        if (primaryRegItem) {
          memory.transition(primaryRegItem.id, 'passed', {
            stepId,
            reason: regPassReason,
            force: true,
          })
        }

        if (isConfirmedViaUnverified) {
          const blockedReason = formattedUnverifiedError
            ? `Account created, awaiting email activation (${formattedUnverifiedError})`
            : 'Account created, awaiting email activation'
          for (const item of memory.scope.items) {
            if (item.status !== 'pending' && item.status !== 'in_progress') continue
            if (primaryRegItem && item.id === primaryRegItem.id) continue
            const kind = inferItemKind(item)
            const blob = `${item.title} ${item.scenarios.join(' ')}`
            if (
              kind === 'auth' ||
              /\b(profile|dashboard|account|logged[\s-]*in|post[\s-]*login|login|sign[\s-]*in|settings|view\s+profile|edit\s+profile|complete\s+profile)\b/i.test(
                blob
              )
            ) {
              memory.transition(item.id, 'blocked', {
                stepId,
                reason: blockedReason,
                force: true,
              })
            }
          }
          pendingNotes.push(
            `Account creation is CONFIRMED (${regPassReason}). Any remaining post-login items have been marked blocked awaiting email activation; call "finish" if no other open items remain.`
          )
        } else {
          pendingNotes.push(
            `Account creation and login are CONFIRMED (${regPassReason}). Proceed with any remaining open checklist items or call "finish".`
          )
        }
        auth.completePostRegLoginVerification()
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
        internal: executedActions.length === 0,
        executedActionsCount: executedActions.length,
      })
      await hooks.onChecklist?.(memory.scope)
      await hooks.onBudget?.(budget.snapshot())

      prevObs = obs
      obs = post
      latestObs = post
      recordBrokenImages(post)
      if (!capturedPostAuthSiteSignals && auth.isVerifiedAuthenticated) {
        capturedPostAuthSiteSignals = true
        await recordSiteSignals(activePage)
      }

      const hasRemainingEmptyProfileSections = hasRemainingEmptySections(post)

      reconcileHonestItemStatuses()

      const allItemsTerminal =
        memory.scope.items.length > 0 &&
        memory.scope.items.every((i) => i.status !== 'pending' && i.status !== 'in_progress')
      if (
        allItemsTerminal &&
        !auth.isPostRegLoginVerify &&
        !regSubmitNeedsLoginVerify &&
        !hasRemainingEmptyProfileSections
      ) {
        const SERVER_ERROR_CHECK_RE =
          /something went wrong|server error|internal(?:\s+server)?\s+error|\bhttp\s+5\d{2}\b|\b(?:500|502|503|504)\b/i
        const hasServerErrorFailedItem = memory.scope.items.some((item) => {
          if (item.status !== 'failed') return false
          if (item.note && SERVER_ERROR_CHECK_RE.test(item.note)) return true
          for (const sid of item.evidenceStepIds ?? []) {
            const stepFindings = findingsByStepId.get(sid) ?? []
            if (
              stepFindings.some(
                (f) =>
                  (f.request && f.request.status >= 500 && f.request.status <= 599) ||
                  SERVER_ERROR_CHECK_RE.test(`${f.title} ${f.detail}`)
              )
            ) {
              return true
            }
            const outcome = stepOutcomeById.get(sid)
            if (outcome && outcome.verdict !== 'met' && SERVER_ERROR_CHECK_RE.test(outcome.detail)) {
              return true
            }
          }
          return false
        })
        reason = hasServerErrorFailedItem ? 'blocked_by_site_error' : 'goal_complete'
        break
      }

      maybePushFinalSubmitNote(post)

      // Stall breaker: force a strategy switch first, then terminate as 'stuck' if state still does not change
      const stall = memory.checkStall()
      if (stall === 'stuck') {
        if (postVisibleValidationErr) {
          const siteErrNote = `Website error: "${postVisibleValidationErr}"`
          const targetItem = decision.checklistItemId ? memory.item(decision.checklistItemId) : undefined
          for (const item of memory.scope.items) {
            if (
              item.status === 'in_progress' ||
              (targetItem && item.id === targetItem.id && item.status === 'pending')
            ) {
              memory.transition(item.id, 'failed', {
                stepId,
                reason: siteErrNote,
                force: true,
              })
            }
          }
          if (!llmError) llmError = siteErrNote
          await hooks.onChecklist?.(memory.scope)
        }
        reason = 'stuck'
        break
      }
      if (stall === 'force_change') {
        pendingHints.push('stuck')
        pendingNotes.push('No state change over recent steps; switch to another checklist item or path.')
      }
    }
    if (reconcileHonestItemStatuses()) {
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
