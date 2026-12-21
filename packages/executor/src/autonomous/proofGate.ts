// Deterministic proof gate, view/action classifiers, evidence ledger, and hashed session fingerprinting.
// Main entry points: `EvidenceLedger`, `compileContract`, `evaluatePass`, `makePassGate`, `sessionFingerprint`.
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { ChecklistItem } from '@testing-agent/shared'
import { inferItemKind, type PassGateDecision, type PassGateFn } from '@testing-agent/ai'
import {
  hasVisibleLogoutControl,
  isLoginPromptVisible,
  isSignupOrRegistrationFormActive,
} from './authController'
import { isTransientProgressText, type CapturedFeedbackEvent } from './feedbackCollector'
import {
  FORWARD_SUBMIT_BTN_RE,
  isClickableObservedElement,
  type Observation,
  type ObservedElement,
} from './observe'
import { normalizeOrigin, type TelemetryRequestEntry } from './telemetry'
import { buildRenderedPageText } from '../runner/helpers'

// --- Types & Constants ---

export type ViewKind = 'form' | 'preview_confirm' | 'auth_dialog' | 'authenticated' | 'other'

/** Normalized page state classification and structural hash captured before or after a step. */
export interface ViewSnapshot {
  kind: ViewKind
  viewHash: string
  pathname: string
  unauthTrigger: boolean
  logoutPresent: boolean
  submitCtas: string[]
  echoRatio: number
  editableCount: number
}

export type ProofActionType =
  | 'click'
  | 'navigate'
  | 'goBack'
  | 'listMore'
  | 'press'
  | 'fill'
  | 'select'
  | 'check'
  | 'standardChecks'
  | 'scroll'
  | 'wait'
  | 'other'

export type ActionRole =
  | 'open_auth_dialog'
  | 'auth_submit'
  | 'submit_click'
  | 'close_dialog'
  | 'other'

export type LatchKind = 'auth' | 'submit'

/** Recorded failure latch that blocks passing until a clean positive action clears it. */
export interface LatchRecord {
  kind: LatchKind
  stepId: string
  reason: string
}

export type ProofPredicate =
  | { kind: 'submit_executed' }
  | { kind: 'submit_confirmed' }
  | { kind: 'not_intermediate_view'; disallowAuthDialog?: boolean }
  | { kind: 'no_open_latch'; latch: LatchKind }
  | { kind: 'auth_submit_executed' }
  | { kind: 'session_established' }
  | { kind: 'unauth_trigger_absent' }
  | { kind: 'deps_passed'; itemIds: string[] }
  | { kind: 'nav_action_executed'; itemId: string }
  | { kind: 'no_failed_standard_checks'; itemId: string }

export type ContractCategory =
  | 'form_submit'
  | 'form_validation'
  | 'login_auth'
  | 'post_login_content'
  | 'navigation'
  | 'passthrough'

/** Deterministic proof requirements compiled for a single checklist item. */
export interface ProofContract {
  itemId: string
  category: ContractCategory
  requires: ProofPredicate[]
}

export type ProofGateMode = 'enforce' | 'shadow'

/** Lightweight feedback buckets matching `collectFeedback` output without circular imports. */
export interface ProofFeedbackSnapshot {
  errors: string[]
  successes: string[]
  statuses: string[]
}

/** Input payload passed to `EvidenceLedger.recordStep` after `verifyExpectation`. */
export interface RecordStepInput {
  stepId: string
  checklistItemId?: string
  pre: Observation
  post: Observation
  preView?: ViewSnapshot
  postView?: ViewSnapshot
  actionType: ProofActionType
  label?: string
  pressedEnter?: boolean
  isCloseTarget?: boolean
  verdict: 'met' | 'not_met' | 'unclear'
  requests?: TelemetryRequestEntry[]
  feedback?: CapturedFeedbackEvent[]
  preFeedback?: ProofFeedbackSnapshot
  postFeedback?: ProofFeedbackSnapshot
  newErrors?: string[]
  enteredValues?: string[]
  sessionBefore?: string
  sessionAfter?: string
}

/** Immutable evidence record stored per executed step in `EvidenceLedger`. */
export interface LedgerStepRecord {
  stepId: string
  checklistItemId?: string
  actionType: ProofActionType
  role: ActionRole
  verdict: 'met' | 'not_met' | 'unclear'
  preView: ViewSnapshot
  postView: ViewSnapshot
  preUrl?: string
  postUrl?: string
  mutating2xx: boolean
  failedReq: boolean
  newSuccessFeedback: boolean
  pathnameChanged: boolean
  didNavigateOrClick: boolean
  sessionChanged: boolean
  dangerCount: number
}

const NAV_OR_CLICK_ACTIONS = new Set<ProofActionType>(['click', 'navigate', 'goBack'])

const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

const ANALYTICS_HOST_DENY_RE =
  /google-analytics|googletagmanager|analytics\.google|doubleclick|facebook\.com\/tr|connect\.facebook|amazon-adsystem|hotjar|clarity\.ms|segment\.io|segment\.com|mixpanel/i

const STATIC_ASSET_EXT_RE = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i

const SIGN_IN_TRIGGER_RE =
  /^(?:sign[\s-]*in|log[\s-]*in|login)(?:\s*(?:\/|\||-|&|or)\s*(?:register|sign[\s-]*up))?$/i

const LOGOUT_TRIGGER_RE = /\b(log\s*out|sign\s*out|logout|signout)\b/i

const BACK_EDIT_CTA_RE =
  /^\s*(?:edit(?:\s+(?:details|profile|info|information))?|go\s+back|back|modify|previous|revise|change)\s*$/i

const CLOSE_DIALOG_LABEL_RE = /^(?:close|cancel|dismiss|×|✕|x)$/i

const AUTH_SUBMIT_EXCLUDE_RE =
  /\b(forgot|reset|sign[\s-]*up|regist\w*|create\s+(?:an?\s+|your\s+)?account|join|google|facebook|apple|github|microsoft|linkedin|twitter|oauth|sso|show|hide|toggle|remember|back|previous)\b/i

const FORWARD_CTA_RE =
  /\b(submit|register|sign[\s-]*up|create\s+(?:an?\s+|your\s+)?account|complete(?:\s+registration)?|confirm|finish|preview|next|continue|proceed|save|apply|send)\b/i

const NON_FORWARD_CTA_RE = /\b(edit|back|modify|cancel|close|previous|log\s*out|sign\s*out)\b/i

const SEARCH_SUBMIT_LABEL_RE =
  /^(?:search|find|go|lookup|filter|apply\s+filters?)(?:\s+(?:now|results?|jobs?|listings?|items?|products?|all))?$/i

const PREVIEW_CLICK_RE = /\bpreview\b/i

const LOGIN_LABEL_ONLY_RE = /\b(log\s*in|sign\s*in|login)\b/i

const TERMINAL_SUBMIT_CTA_RE =
  /^(?!.*\b(?:preview|edit|back|modify|cancel|close|previous|log\s*in|sign\s*in)\b).*\b(?:submit|register|confirm|complete(?:\s+registration)?|create\s+account|finish|save|apply)\b/i

const REGISTRATION_ITEM_RE =
  /\b(regist\w*|sign[\s-]*up|create\s+(?:an?\s+|your\s+)?account|join)\b/i

const LOGIN_ITEM_RE = /\b(log[\s-]*in|sign[\s-]*in|authenticat\w*)\b/i

const POST_LOGIN_CONTENT_RE =
  /\b(profile|dashboard|my\s+account|account\s+(?:page|view|details|settings|overview)|logged[\s-]*in|post[\s-]*login)\b/i

// --- Helpers ---

function normalizeRouteKey(rawUrl?: string, fallbackPathname?: string): string {
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl)
      const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/'
      return `${cleanPath}${parsed.search}`
    } catch {
      return rawUrl.split('#')[0] || fallbackPathname || ''
    }
  }
  return (fallbackPathname || '').replace(/\/+$/, '') || ''
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex')
}

function normText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function normalizeForHash(raw: string): string {
  return raw
    .replace(/\b\d{4}-\d{2}-\d{2}[t\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?\b/gi, '#')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm))?\b/gi, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function isEditableControl(e: ObservedElement): boolean {
  if (e.state?.enabled === false) return false
  if (e.region === 'header' || e.region === 'footer') return false
  if (e.widget === 'search') return false
  if (e.role === 'button') return false
  if (/\btype=(?:image|submit|button|reset)\b/i.test(e.actionHint || '')) return false
  return (
    ['textbox', 'combobox', 'spinbutton', 'checkbox', 'radio', 'file'].includes(e.role) ||
    Boolean(e.widget)
  )
}

function isPasswordFormButton(e: ObservedElement, obs: Observation): boolean {
  if (e.inPasswordForm) return true
  const hasVisiblePassword = obs.elements.some(
    (el) => !el.inDialog && (el.widget === 'password' || (el.role === 'textbox' && /\bpassword\b/i.test(el.name || '')))
  )
  return obs.forms.some(
    (f) =>
      (f.submitId === e.id || f.nextBtn?.id === e.id) &&
      (f.fields.some((fld) => /password|passcode|pwd/i.test(fld)) || hasVisiblePassword)
  )
}

function hasUnauthHeaderTrigger(obs: Observation): boolean {
  const scrollY = obs.scroll?.scrollY ?? 0
  return obs.elements.some((e) => {
    if (e.state?.enabled === false || e.widget) return false
    const isLinkOrButton =
      e.role === 'link' || e.role === 'button' || e.tag === 'a' || e.tag === 'button'
    if (!isLinkOrButton) return false
    if (e.inDialog || e.region === 'modal' || e.region === 'popup') return false
    if (isPasswordFormButton(e, obs)) return false

    const cleanName = normText(e.name || '').replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '')
    if (!SIGN_IN_TRIGGER_RE.test(cleanName)) return false

    const inHeader = e.region === 'header'
    const isFixedTopNav =
      (e.position === 'fixed' || e.position === 'sticky') &&
      (e.rect === undefined || e.rect.y < 150)
    const isTopAtZeroScroll =
      e.rect !== undefined &&
      e.rect.y >= 0 &&
      e.rect.y < 150 &&
      scrollY === 0 &&
      e.region !== 'footer'
    return inHeader || isFixedTopNav || isTopAtZeroScroll
  })
}

function collectDistinctEnteredValues(enteredValues: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of enteredValues) {
    const clean = normText(raw)
    if (clean.length < 3) continue
    if (clean === '[secret]' || clean === '[password filled]') continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(lower)
  }
  return out
}

/** Returns true when an observed element carries a native submit or image-submit `actionHint`. */
export function isNativeSubmitOrImageHint(e: Pick<ObservedElement, 'actionHint'>): boolean {
  return /\btype=(?:submit|image)\b/i.test(e.actionHint || '')
}

function collectSubmitCtas(obs: Observation): string[] {
  const ctas: string[] = []
  for (const e of obs.elements) {
    if (e.state?.enabled === false) continue
    if (e.region === 'header' || e.region === 'footer' || e.region === 'sidebar') continue
    if (!isClickableObservedElement(e)) continue
    const name = normText(e.name || '')
    if (!name || PREVIEW_CLICK_RE.test(name)) continue
    if (NON_FORWARD_CTA_RE.test(name) || LOGIN_LABEL_ONLY_RE.test(name)) continue
    if (
      FORWARD_SUBMIT_BTN_RE.test(name) ||
      TERMINAL_SUBMIT_CTA_RE.test(name) ||
      FORWARD_CTA_RE.test(name) ||
      isNativeSubmitOrImageHint(e)
    ) {
      ctas.push(name)
    }
  }
  return ctas
}

function computeViewHash(obs: Observation, submitCtas: string[]): string {
  const pathnameNorm = normalizeForHash((obs.pathname || '/').split('?')[0] || '/')
  const dialogTitles = obs.dialogs
    .map((d) => normalizeForHash(d.title || '') || 'untitled')
    .sort()
  // Deduplicate and sort primary CTAs so DOM order jitter never churns viewHash
  const ctaNames = Array.from(new Set(submitCtas.map(normalizeForHash).filter(Boolean)))
    .sort()
    .slice(0, 5)
  const headings = obs.headings.slice(0, 6).map(normalizeForHash).filter(Boolean)
  const payload = [
    `path:${pathnameNorm}`,
    `dialogs:${dialogTitles.join('|')}`,
    `ctas:${ctaNames.join('|')}`,
    `headings:${headings.join('|')}`,
    `forms:${obs.forms.length}`,
  ].join('\n')
  return sha256Hex(payload).slice(0, 16)
}

/** Computes the normalized structural `viewHash` for an `Observation`. */
export function getViewHash(obs: Observation): string {
  return computeViewHash(obs, collectSubmitCtas(obs))
}

function isSameOriginFailedRequest(
  req: { url: string; status: number | null; sameOrigin?: boolean },
  baseOriginNorm: string
): boolean {
  if (STATIC_ASSET_EXT_RE.test(req.url)) return false
  if (req.status === null || (req.status !== 0 && req.status < 400)) return false
  if (req.sameOrigin !== undefined) return req.sameOrigin
  if (!baseOriginNorm) return true
  const reqOrigin = normalizeOrigin(req.url)
  return !reqOrigin || reqOrigin === baseOriginNorm
}

function isConfirmedMutatingRequest(req: TelemetryRequestEntry): boolean {
  if (!MUTATING_HTTP_METHODS.has(req.method.toUpperCase())) return false
  if (req.status === null || req.status < 200 || req.status > 399) return false
  return req.sameOrigin || !ANALYTICS_HOST_DENY_RE.test(req.url)
}

function isRegistrationItem(item: ChecklistItem): boolean {
  const title = item.title || ''
  return REGISTRATION_ITEM_RE.test(title) && !LOGIN_LABEL_ONLY_RE.test(title)
}

function isLoginAuthItem(item: ChecklistItem): boolean {
  if (inferItemKind(item) !== 'auth') return false
  const blob = `${item.title} ${item.scenarios.join(' ')}`
  return LOGIN_ITEM_RE.test(blob) && !isRegistrationItem(item)
}

function isPostLoginContentItem(item: ChecklistItem): boolean {
  if (inferItemKind(item) !== 'content') return false
  const blob = `${item.title} ${item.scenarios.join(' ')}`
  return POST_LOGIN_CONTENT_RE.test(blob)
}

function isLoginPrompt(obs: Observation): boolean {
  return isLoginPromptVisible(obs) && !isSignupOrRegistrationFormActive(obs)
}

// --- View & Action Classification ---

/** Normalizes any runner `AgentAction['type']` into a `ProofActionType`. */
export function toProofActionType(actionType?: string): ProofActionType {
  switch (actionType) {
    case 'click':
    case 'navigate':
    case 'goBack':
    case 'listMore':
    case 'press':
    case 'fill':
    case 'select':
    case 'check':
    case 'standardChecks':
    case 'scroll':
    case 'wait':
      return actionType
    default:
      return 'other'
  }
}

/** Options controlling view transition classification across steps. */
export interface ClassifyViewOptions {
  preEditableCount?: number
  prevViewKind?: ViewKind
  prevPathname?: string
  actionType?: ProofActionType
  actionLabel?: string
  actionRole?: ActionRole
  isCloseDialog?: boolean
}

/** Classifies the observed DOM into a normalized `ViewSnapshot` with a stable `viewHash`. */
export function classifyView(
  obs: Observation,
  enteredValues: string[] = [],
  opts?: ClassifyViewOptions
): ViewSnapshot {
  const pathname = (obs.pathname || '/').split('?')[0] || '/'
  const unauthTrigger = hasUnauthHeaderTrigger(obs)
  const logoutPresent =
    hasVisibleLogoutControl(obs) ||
    obs.elements.some(
      (e) =>
        e.state?.enabled !== false &&
        e.role !== 'textbox' &&
        !e.widget &&
        LOGOUT_TRIGGER_RE.test(e.name || '')
    )

  const scopeEls = obs.dialogs.length > 0 ? obs.elements.filter((e) => e.inDialog) : obs.elements
  const editableCount = scopeEls.filter(isEditableControl).length
  const submitCtas = collectSubmitCtas(obs)
  const distinctEntered = collectDistinctEnteredValues(enteredValues)

  let echoRatio = 0
  if (distinctEntered.length > 0) {
    const renderedText = buildRenderedPageText(obs)
    const matched = distinctEntered.filter((val) => renderedText.includes(val)).length
    echoRatio = matched / distinctEntered.length
  }

  const hasBackCta = obs.elements.some((e) => {
    if (
      e.state?.enabled === false ||
      e.region === 'header' ||
      e.region === 'footer' ||
      !isClickableObservedElement(e)
    ) {
      return false
    }
    const cleanName = normText(e.name || '')
    return !/\btop\b/i.test(cleanName) && BACK_EDIT_CTA_RE.test(cleanName)
  })
  const preEditable = opts?.preEditableCount
  const droppedBy60Pct =
    preEditable !== undefined &&
    preEditable >= 2 &&
    preEditable - editableCount >= 2 &&
    editableCount <= Math.floor(preEditable * 0.4)
  const droppedToQuarterOrCap =
    preEditable !== undefined &&
    preEditable >= 2 &&
    editableCount <= Math.max(2, Math.floor(preEditable * 0.25))
  const stayedOnPreviewNoInputs = opts?.prevViewKind === 'preview_confirm' && editableCount === 0
  // Preview requires form inputs to have genuinely disappeared, not merely a page "back top" anchor.
  const allInputsClearedOnPreview =
    obs.forms.length === 0 && editableCount === 0 && (hasBackCta || stayedOnPreviewNoInputs)
  const sharpEditableDrop =
    preEditable !== undefined &&
    ((preEditable >= 4 && editableCount <= Math.max(2, Math.floor(preEditable * 0.25))) ||
      (obs.forms.length === 0 && preEditable >= 3 && editableCount <= 2) ||
      (preEditable >= 1 && allInputsClearedOnPreview))
  const formsDisappeared =
    preEditable !== undefined ? sharpEditableDrop : allInputsClearedOnPreview
  const activeMultiFieldFormBlocked =
    editableCount >= 4 && !(droppedToQuarterOrCap && droppedBy60Pct)

  const actionLabel = normText(opts?.actionLabel || '')
  const isPreviewClick =
    PREVIEW_CLICK_RE.test(actionLabel) && !/\b(close|cancel|dismiss)\b/i.test(actionLabel)
  const echoOrPreviewMatched =
    (distinctEntered.length >= 3 && echoRatio >= 0.5) ||
    (isPreviewClick && (echoRatio > 0 || hasBackCta))

  const isAuthDialog = isLoginPrompt(obs)
  const samePathname = !opts?.prevPathname || opts.prevPathname.split('?')[0] === pathname
  const isScrollOrCloseDialog =
    opts?.actionType === 'scroll' ||
    (opts?.actionType as string) === 'close_dialog' ||
    opts?.actionRole === 'close_dialog' ||
    Boolean(opts?.isCloseDialog)
  const stickyPreviewConfirm =
    !isAuthDialog &&
    opts?.prevViewKind === 'preview_confirm' &&
    isScrollOrCloseDialog &&
    samePathname &&
    obs.forms.length === 0 &&
    editableCount <= 2 &&
    submitCtas.length > 0

  const isPreviewConfirm =
    stickyPreviewConfirm ||
    (!activeMultiFieldFormBlocked &&
      submitCtas.length > 0 &&
      formsDisappeared &&
      echoOrPreviewMatched)

  let kind: ViewKind = 'other'
  if (isPreviewConfirm) {
    kind = 'preview_confirm'
  } else if (isAuthDialog) {
    kind = 'auth_dialog'
  } else if (logoutPresent && !unauthTrigger) {
    kind = 'authenticated'
  } else if (editableCount > 0 || obs.forms.length > 0) {
    kind = 'form'
  }

  return {
    kind,
    viewHash: computeViewHash(obs, submitCtas),
    pathname,
    unauthTrigger,
    logoutPresent,
    submitCtas,
    echoRatio,
    editableCount,
  }
}

/** Classifies a single step's semantic `ActionRole`; only `'click'` and Enter `'press'` can submit. */
export function classifyRole(input: {
  actionType: ProofActionType
  label?: string
  pressedEnter?: boolean
  isCloseTarget?: boolean
  hasPriorFormFill?: boolean
  pre: Observation
  post: Observation
  preEditableCount?: number
}): ActionRole {
  const { actionType, label, pressedEnter, isCloseTarget, pre, post, preEditableCount } = input
  if (actionType !== 'click' && actionType !== 'press') {
    return 'other'
  }
  if (actionType === 'press' && !pressedEnter) {
    return post.dialogs.length < pre.dialogs.length ? 'close_dialog' : 'other'
  }

  const cleanLabel = normText(label || '')
  const isCloseClick =
    Boolean(isCloseTarget) ||
    (actionType === 'click' &&
      (CLOSE_DIALOG_LABEL_RE.test(cleanLabel) ||
        (pre.dialogs.length > 0 && /\b(close|cancel|dismiss)\b/i.test(cleanLabel))))
  if (isCloseClick) {
    return 'close_dialog'
  }

  const preLogin = isLoginPrompt(pre)
  const postLogin = isLoginPrompt(post)

  if (!preLogin && postLogin && actionType === 'click' && LOGIN_LABEL_ONLY_RE.test(cleanLabel)) {
    return 'open_auth_dialog'
  }

  if (preLogin) {
    const isAuthSubmitClick = actionType === 'click' && !AUTH_SUBMIT_EXCLUDE_RE.test(cleanLabel)
    if (pressedEnter || isAuthSubmitClick) {
      return 'auth_submit'
    }
  }

  const hasSearchInput = pre.elements.some((e) => e.widget === 'search')
  const hasFormContext = pre.forms.length > 0 || (preEditableCount ?? 0) > 0 || hasSearchInput
  const isSearchSubmitClick =
    actionType === 'click' &&
    SEARCH_SUBMIT_LABEL_RE.test(cleanLabel) &&
    !NON_FORWARD_CTA_RE.test(cleanLabel) &&
    (hasFormContext || Boolean(input.hasPriorFormFill))
  const isForwardCtaClick =
    actionType === 'click' &&
    FORWARD_CTA_RE.test(cleanLabel) &&
    !NON_FORWARD_CTA_RE.test(cleanLabel) &&
    !(LOGIN_LABEL_ONLY_RE.test(cleanLabel) && !/\b(register|sign\s*up|submit)\b/i.test(cleanLabel))
  if ((pressedEnter && hasFormContext) || isForwardCtaClick || isSearchSubmitClick) {
    return 'submit_click'
  }

  if (post.dialogs.length < pre.dialogs.length) {
    return 'close_dialog'
  }
  return 'other'
}

// --- Session Fingerprinting ---

/** Computes a SHA-256 hex digest over auth-relevant cookies and web storage without storing raw tokens. */
export async function sessionFingerprint(page: Page): Promise<string> {
  let cookieEntries: string[] = []
  try {
    const cookies = await page.context().cookies()
    cookieEntries = cookies
      .filter((c) => Boolean(c.httpOnly) || /sess|sid|auth|token|jwt/i.test(c.name || ''))
      .map((c) => `${c.name}=${sha256Hex(c.value || '')}`)
      .sort()
  } catch {
    return ''
  }

  let storageData: { local: Array<[string, string]>; session: Array<[string, string]> }
  try {
    storageData = await page.evaluate(() => {
      const readStore = (store: Storage | undefined): Array<[string, string]> => {
        if (!store) return []
        const pairs: Array<[string, string]> = []
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i)
          if (key === null) continue
          pairs.push([key, store.getItem(key) ?? ''])
        }
        return pairs
      }
      let local: Array<[string, string]> = []
      let session: Array<[string, string]> = []
      try {
        local = readStore(window.localStorage)
      } catch {
        local = []
      }
      try {
        session = readStore(window.sessionStorage)
      } catch {
        session = []
      }
      return { local, session }
    })
  } catch {
    return ''
  }

  const localEntries = storageData.local
    .map(([k, v]) => `L:${k}=${sha256Hex(v)}`)
    .sort()
  const sessionEntries = storageData.session
    .map(([k, v]) => `S:${k}=${sha256Hex(v)}`)
    .sort()

  return sha256Hex(
    `cookies:${cookieEntries.join('|')}\nlocal:${localEntries.join('|')}\nsession:${sessionEntries.join('|')}`
  )
}

// --- Evidence Ledger ---

/** Tracks normalized view snapshots, step outcomes, positive confirmations, and latched failures for a run. */
export class EvidenceLedger {
  readonly mode: ProofGateMode
  preAuthenticated: boolean
  finishing = false
  latestView?: ViewSnapshot
  readonly steps: LedgerStepRecord[] = []

  private readonly enteredValues: string[] = []
  private readonly enteredValuesSet = new Set<string>()
  private readonly latches = new Map<LatchKind, LatchRecord>()
  private readonly confirmedSubmitStepIds = new Set<string>()
  private readonly navActionCountByItem = new Map<string, number>()
  private authSessionEstablished = false
  private initialPathname?: string
  private initialRoute?: string

  constructor(opts?: { mode?: ProofGateMode; preAuthenticated?: boolean }) {
    this.mode = opts?.mode ?? (process.env.PROOF_GATE_MODE === 'shadow' ? 'shadow' : 'enforce')
    this.preAuthenticated = Boolean(opts?.preAuthenticated)
    if (this.preAuthenticated) {
      this.authSessionEstablished = true
    }
  }

  /** Seeds `latestView` from the initial page observation before step 1 executes. */
  seedInitialView(obs: Observation, enteredValues: string[] = []): ViewSnapshot {
    this.collectEnteredValues(obs, enteredValues)
    const snap = classifyView(obs, this.enteredValues)
    this.latestView = snap
    this.initialPathname = snap.pathname
    this.initialRoute = normalizeRouteKey(obs.url, snap.pathname)
    if (this.preAuthenticated || (snap.logoutPresent && !snap.unauthTrigger)) {
      this.authSessionEstablished = true
    }
    return snap
  }

  /** Merges non-secret entered field values from `obs` and explicit extras into the ledger. */
  collectEnteredValues(obs: Observation, extraValues: string[] = []): string[] {
    const pushVal = (raw?: string) => {
      if (!raw) return
      const clean = normText(raw)
      if (clean.length < 3) return
      if (clean === '[secret]' || clean === '[password filled]') return
      const lower = clean.toLowerCase()
      if (this.enteredValuesSet.has(lower)) return
      this.enteredValuesSet.add(lower)
      this.enteredValues.push(clean)
    }
    for (const v of extraValues) pushVal(v)
    for (const el of obs.elements) {
      if (el.widget === 'password' || el.widget === 'search') continue
      if (el.region === 'header' || el.region === 'footer') continue
      pushVal(el.state?.value)
    }
    return this.enteredValues
  }

  /** Returns a shallow copy of non-secret entered values tracked across the run. */
  getEnteredValues(): string[] {
    return [...this.enteredValues]
  }

  /** Records a completed step, updating view state, positive proof signals, and latched negatives. */
  recordStep(input: RecordStepInput): LedgerStepRecord {
    this.collectEnteredValues(input.pre, input.enteredValues ?? [])
    const preView =
      input.preView ?? classifyView(input.pre, this.enteredValues)
    const hasPriorFormFill = this.steps.some(
      (s) => s.actionType === 'fill' || s.actionType === 'select' || s.actionType === 'check'
    )
    const role = classifyRole({
      actionType: input.actionType,
      label: input.label,
      pressedEnter: input.pressedEnter,
      isCloseTarget: input.isCloseTarget,
      hasPriorFormFill,
      pre: input.pre,
      post: input.post,
      preEditableCount: preView.editableCount,
    })
    const postView =
      input.postView ??
      classifyView(input.post, this.enteredValues, {
        preEditableCount: preView.editableCount,
        prevViewKind: this.latestView?.kind,
        prevPathname: this.latestView?.pathname,
        actionType: input.actionType,
        actionLabel: input.label,
        actionRole: role,
        isCloseDialog: role === 'close_dialog',
      })

    // Strictly keep 'info' feedback neutral: never map 'info' to danger or success
    const capturedDanger = (input.feedback ?? [])
      .filter((ev) => ev.tone === 'danger' && (ev.persisted || !isTransientProgressText(ev.text)))
      .map((ev) => normText(ev.text))
      .filter(Boolean)
    const explicitNewErrors = (input.newErrors ?? []).map(normText).filter(Boolean)
    const danger = [...capturedDanger, ...explicitNewErrors]

    const preSuccessSet = new Set(
      [...(input.preFeedback?.successes ?? []), ...input.pre.alerts]
        .map((s) => normText(s).toLowerCase())
        .filter(Boolean)
    )
    const hasNewCapturedSuccess = (input.feedback ?? []).some(
      (ev) =>
        ev.tone === 'success' &&
        normText(ev.text).length > 0 &&
        !preSuccessSet.has(normText(ev.text).toLowerCase())
    )
    const hasNewDomSuccess = (input.postFeedback?.successes ?? []).some(
      (s) => normText(s).length > 0 && !preSuccessSet.has(normText(s).toLowerCase())
    )
    const newSuccessFeedback = hasNewCapturedSuccess || hasNewDomSuccess

    const requests = input.requests ?? []
    const baseOriginNorm = normalizeOrigin(input.post.url || input.pre.url)
    const mutating2xx = requests.some(isConfirmedMutatingRequest)
    const failedReq =
      requests.some((r) => isSameOriginFailedRequest(r, baseOriginNorm)) ||
      (input.post.telemetry?.failedRequests ?? []).some((r) =>
        isSameOriginFailedRequest(r, baseOriginNorm)
      )

    const preRoute = normalizeRouteKey(input.pre.url, input.pre.pathname)
    const postRoute = normalizeRouteKey(input.post.url, input.post.pathname)
    const routeChanged = Boolean(preRoute && postRoute && preRoute !== postRoute)
    const pathnameChanged = input.post.pathname !== input.pre.pathname
    // Only click, navigate, and goBack count as navigation evidence — never scroll or listMore alone.
    const didNavigateOrClick =
      NAV_OR_CLICK_ACTIONS.has(input.actionType) && (pathnameChanged || input.verdict === 'met')
    if (didNavigateOrClick && input.checklistItemId) {
      this.navActionCountByItem.set(
        input.checklistItemId,
        (this.navActionCountByItem.get(input.checklistItemId) ?? 0) + 1
      )
    }
    const sessionChanged =
      Boolean(input.sessionBefore) &&
      Boolean(input.sessionAfter) &&
      input.sessionBefore !== input.sessionAfter

    if (
      (input.actionType === 'click' || input.actionType === 'press') &&
      LOGOUT_TRIGGER_RE.test(input.label || '')
    ) {
      this.authSessionEstablished = false
      this.preAuthenticated = false
    }

    if (role === 'auth_submit') {
      const cleanLoginSuccess =
        danger.length === 0 &&
        !failedReq &&
        input.verdict === 'met' &&
        (sessionChanged || postView.logoutPresent) &&
        !postView.unauthTrigger
      if (cleanLoginSuccess) {
        this.latches.delete('auth')
        this.authSessionEstablished = true
      } else if (danger.length > 0 || failedReq || input.verdict !== 'met') {
        this.latches.set('auth', {
          kind: 'auth',
          stepId: input.stepId,
          reason:
            danger[0] ||
            (failedReq ? 'Authentication request failed' : 'Login submit did not verify'),
        })
        this.authSessionEstablished = false
      }
    }

    if (role === 'submit_click') {
      const confirmedNonPreviewSubmit =
        postView.kind !== 'preview_confirm' &&
        danger.length === 0 &&
        !failedReq &&
        input.verdict !== 'not_met' &&
        (mutating2xx || pathnameChanged || routeChanged || newSuccessFeedback)
      if (confirmedNonPreviewSubmit) {
        this.latches.delete('submit')
        this.confirmedSubmitStepIds.add(input.stepId)
      } else if (danger.length > 0 || failedReq || input.verdict === 'not_met') {
        this.latches.set('submit', {
          kind: 'submit',
          stepId: input.stepId,
          reason:
            danger[0] ||
            (failedReq ? 'Submission request failed' : 'Form submission failed verification'),
        })
      }
    }

    this.latestView = postView

    const entry: LedgerStepRecord = {
      stepId: input.stepId,
      ...(input.checklistItemId ? { checklistItemId: input.checklistItemId } : {}),
      actionType: input.actionType,
      role,
      verdict: input.verdict,
      preView,
      postView,
      ...(input.pre.url ? { preUrl: input.pre.url } : {}),
      ...(input.post.url ? { postUrl: input.post.url } : {}),
      mutating2xx,
      failedReq,
      newSuccessFeedback,
      pathnameChanged,
      didNavigateOrClick,
      sessionChanged,
      dangerCount: danger.length,
    }
    this.steps.push(entry)
    return entry
  }

  /** Returns the active failure latch for `kind`, if any. */
  openLatch(kind: LatchKind): LatchRecord | undefined {
    return this.latches.get(kind)
  }

  /** Returns all currently open failure latches across auth and form submission. */
  getOpenLatches(): LatchRecord[] {
    return Array.from(this.latches.values())
  }

  /** Returns step IDs of all positively confirmed non-preview form submissions. */
  getConfirmedSubmitStepIds(): string[] {
    return Array.from(this.confirmedSubmitStepIds)
  }

  /** Returns true if at least one non-preview terminal `submit_click` was executed. */
  hasExecutedFinalSubmit(): boolean {
    return this.steps.some(
      (s) => s.role === 'submit_click' && s.postView.kind !== 'preview_confirm'
    )
  }

  /** Returns true if a non-preview submission was positively confirmed and no submit latch is open. */
  hasConfirmedSubmit(): boolean {
    return this.confirmedSubmitStepIds.size > 0 && !this.latches.has('submit')
  }

  /** Returns true if an `auth_submit` action was executed during the run. */
  hasExecutedAuthSubmit(): boolean {
    return this.steps.some((s) => s.role === 'auth_submit')
  }

  /** Returns true if an authenticated session was established (or seeded) and remains active. */
  hasSessionEstablished(): boolean {
    if (this.latches.has('auth')) return false
    return this.authSessionEstablished || Boolean(this.latestView?.logoutPresent)
  }

  /** Returns true if a click, navigate, or goBack succeeded for `itemId`, an unattributed route change, or a prior met nav to the same destination. */
  hasExecutedNavAction(itemId: string): boolean {
    if ((this.navActionCountByItem.get(itemId) ?? 0) > 0) return true
    if (this.steps.some((s) => s.didNavigateOrClick && s.pathnameChanged && !s.checklistItemId)) {
      return true
    }
    const basePathname = this.initialPathname ?? this.steps[0]?.preView.pathname ?? ''
    const baseRoute =
      this.initialRoute ??
      normalizeRouteKey(this.steps[0]?.preUrl, basePathname)
    const itemVerifiedPaths = new Set<string>()
    const itemVerifiedRoutes = new Set<string>()
    for (const step of this.steps) {
      if (step.checklistItemId !== itemId || step.verdict !== 'met') continue
      const destPath = step.postView.pathname
      const destRoute = normalizeRouteKey(step.postUrl, destPath)
      if (destPath && destPath !== basePathname) {
        itemVerifiedPaths.add(destPath)
      }
      if (destRoute && destRoute !== baseRoute) {
        itemVerifiedRoutes.add(destRoute)
      }
    }
    if (itemVerifiedPaths.size === 0 && itemVerifiedRoutes.size === 0) return false
    return this.steps.some((step) => {
      if (!step.didNavigateOrClick || step.verdict !== 'met') return false
      const stepPreRoute = normalizeRouteKey(step.preUrl, step.preView.pathname)
      const stepPostRoute = normalizeRouteKey(step.postUrl, step.postView.pathname)
      const movedRoute = Boolean(stepPreRoute && stepPostRoute && stepPreRoute !== stepPostRoute)
      if (!step.pathnameChanged && !movedRoute) return false
      return (
        itemVerifiedRoutes.has(stepPostRoute) ||
        (step.pathnameChanged && itemVerifiedPaths.has(step.postView.pathname))
      )
    })
  }

  /** Returns true if the latest `standardChecks` run for `itemId` (or unattributed) ended `not_met`. */
  hasFailedStandardChecks(itemId: string): boolean {
    const relevant = this.steps.filter(
      (s) =>
        s.actionType === 'standardChecks' &&
        (!s.checklistItemId || s.checklistItemId === itemId)
    )
    const latest = relevant[relevant.length - 1]
    return latest?.verdict === 'not_met'
  }
}

// --- Proof Contracts & Pass Gate ---

/** Compiles deterministic proof predicates for `item` based on its kind and preceding checklist items. */
export function compileContract(item: ChecklistItem, scopeItems: ChecklistItem[]): ProofContract {
  const kind = inferItemKind(item)
  const itemIdx = scopeItems.findIndex((i) => i.id === item.id)
  const priorItems = itemIdx > 0 ? scopeItems.slice(0, itemIdx) : []

  if (kind === 'form_submit' || (kind === 'auth' && isRegistrationItem(item))) {
    return {
      itemId: item.id,
      category: 'form_submit',
      requires: [
        { kind: 'no_open_latch', latch: 'submit' },
        { kind: 'not_intermediate_view' },
        { kind: 'submit_executed' },
        { kind: 'submit_confirmed' },
      ],
    }
  }

  if (isLoginAuthItem(item)) {
    const priorSubmitDeps = priorItems
      .filter((p) => inferItemKind(p) === 'form_submit' || (inferItemKind(p) === 'auth' && isRegistrationItem(p)))
      .map((p) => p.id)
    const requires: ProofPredicate[] = [{ kind: 'no_open_latch', latch: 'auth' }]
    if (priorSubmitDeps.length > 0) {
      requires.push({ kind: 'deps_passed', itemIds: priorSubmitDeps })
    }
    requires.push(
      { kind: 'auth_submit_executed' },
      { kind: 'session_established' },
      { kind: 'unauth_trigger_absent' }
    )
    return { itemId: item.id, category: 'login_auth', requires }
  }

  if (isPostLoginContentItem(item)) {
    const priorLoginDeps = priorItems.filter(isLoginAuthItem).map((p) => p.id)
    if (priorLoginDeps.length > 0) {
      return {
        itemId: item.id,
        category: 'post_login_content',
        requires: [
          { kind: 'deps_passed', itemIds: priorLoginDeps },
          { kind: 'unauth_trigger_absent' },
          { kind: 'not_intermediate_view', disallowAuthDialog: true },
        ],
      }
    }
  }

  if (kind === 'navigation') {
    return {
      itemId: item.id,
      category: 'navigation',
      requires: [{ kind: 'nav_action_executed', itemId: item.id }],
    }
  }

  if (kind === 'form_validation') {
    return {
      itemId: item.id,
      category: 'form_validation',
      requires: [{ kind: 'no_failed_standard_checks', itemId: item.id }],
    }
  }

  return { itemId: item.id, category: 'passthrough', requires: [] }
}

/** Evaluates a compiled `ProofContract` against `ledger` and returns the pass/downgrade decision. */
export function evaluatePass(
  contract: ProofContract,
  ledger: EvidenceLedger,
  scopeItems: ChecklistItem[]
): PassGateDecision {
  if (contract.requires.length === 0) {
    return { allowed: true, downgradeTo: 'in_progress', reason: '' }
  }

  const failures: string[] = []
  let hasOpenLatchFailure = false
  let nudgeHint = ''

  for (const pred of contract.requires) {
    switch (pred.kind) {
      case 'no_open_latch': {
        const latch = ledger.openLatch(pred.latch)
        if (latch) {
          hasOpenLatchFailure = true
          failures.push(`open ${pred.latch} failure latch ("${latch.reason}")`)
          nudgeHint ||= `Resolve the ${pred.latch} error ("${latch.reason}") and re-submit cleanly before marking "${contract.itemId}" passed.`
        }
        break
      }
      case 'not_intermediate_view': {
        const viewKind = ledger.latestView?.kind
        if (viewKind === 'preview_confirm') {
          failures.push('current view is an intermediate preview/confirmation screen')
          nudgeHint ||= 'You are still on a Preview/Confirmation screen — click the final Submit/Register button before marking this item passed.'
        } else if (pred.disallowAuthDialog && viewKind === 'auth_dialog') {
          failures.push('login dialog is still open')
          nudgeHint ||= 'Complete sign-in first — the login dialog is still open.'
        }
        break
      }
      case 'submit_executed': {
        if (!ledger.hasExecutedFinalSubmit()) {
          failures.push('no terminal form submission click was executed')
          nudgeHint ||= 'Click the final form Submit/Register button before marking this item passed.'
        }
        break
      }
      case 'submit_confirmed': {
        if (!ledger.hasConfirmedSubmit()) {
          failures.push('no confirmed non-preview submission response or route/success transition')
          nudgeHint ||= 'Form submission has not been confirmed by a server response, route change, or explicit success toast yet.'
        }
        break
      }
      case 'auth_submit_executed': {
        if (!ledger.preAuthenticated && !ledger.hasExecutedAuthSubmit()) {
          failures.push('no login credential submission was executed')
          nudgeHint ||= 'Submit valid login credentials first before marking the login item passed.'
        }
        break
      }
      case 'session_established': {
        if (!ledger.hasSessionEstablished()) {
          failures.push('no authenticated session change or logout control observed')
          nudgeHint ||= 'Login has not established an active session yet — verify login succeeded before marking this item passed.'
        }
        break
      }
      case 'unauth_trigger_absent': {
        if (!ledger.latestView || ledger.latestView.unauthTrigger) {
          failures.push('top-navigation Sign In / Log In trigger is still visible')
          nudgeHint ||= 'The page still shows an unauthenticated Sign In / Log In button in the header/top navbar.'
        }
        break
      }
      case 'deps_passed': {
        const unmetDeps = pred.itemIds.filter(
          (id) => scopeItems.find((i) => i.id === id)?.status !== 'passed'
        )
        if (unmetDeps.length > 0) {
          failures.push(`prerequisite item(s) not passed: ${unmetDeps.join(', ')}`)
          nudgeHint ||= `Complete and confirm prerequisite item(s) (${unmetDeps.join(', ')}) before marking "${contract.itemId}" passed.`
        }
        break
      }
      case 'nav_action_executed': {
        if (!ledger.hasExecutedNavAction(pred.itemId)) {
          failures.push('no link/navigation click was executed for this navigation item')
          nudgeHint ||=
            'No link/navigation click was executed for this navigation item — click the target link(s) or use navigate before marking it passed.'
        }
        break
      }
      case 'no_failed_standard_checks': {
        if (ledger.hasFailedStandardChecks(pred.itemId)) {
          hasOpenLatchFailure = true
          failures.push('standardChecks found real validation defects')
          nudgeHint ||=
            'standardChecks found real validation defects — mark this form_validation item "failed" (not "passed") and move on'
        }
        break
      }
    }
  }

  if (failures.length === 0) {
    return { allowed: true, downgradeTo: 'in_progress', reason: '' }
  }

  const downgradeTo: PassGateDecision['downgradeTo'] = ledger.finishing
    ? hasOpenLatchFailure
      ? 'failed'
      : 'blocked'
    : 'in_progress'

  return {
    allowed: false,
    downgradeTo,
    reason: `Proof gate denied: ${failures[0]}`,
    nudge: nudgeHint,
  }
}

/** Creates a `PassGateFn` callback for `RunMemory.setPassGate` enforcing or shadowing proof contracts. */
export function makePassGate(
  ledger: EvidenceLedger,
  getScopeItems: () => ChecklistItem[],
  warnFn: (message: string) => void = console.warn
): PassGateFn {
  return (itemId: string): PassGateDecision => {
    const scopeItems = getScopeItems()
    const item = scopeItems.find((i) => i.id === itemId)
    if (!item) {
      return { allowed: true, downgradeTo: 'in_progress', reason: '' }
    }
    const contract = compileContract(item, scopeItems)
    const decision = evaluatePass(contract, ledger, scopeItems)
    if (!decision.allowed && ledger.mode === 'shadow') {
      warnFn(`[proofGate:shadow] would deny ${itemId}: ${decision.reason}`)
      return { allowed: true, downgradeTo: 'in_progress', reason: '' }
    }
    return decision
  }
}
