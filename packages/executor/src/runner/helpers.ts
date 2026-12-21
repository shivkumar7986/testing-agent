// Pure formatting, URL, entity, DOM form classification, replay scrubbing, and tried-key helpers.
// Edit this file when adjusting action summaries, route normalization, footer-form filters, or key unlocks.
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type {
  AgentAction,
  AgentDecision,
  Finding,
  RecordedStep,
  TestScope,
} from '@testing-agent/shared'
import { buildContainerSig, inferItemKind, type RunMemory } from '@testing-agent/ai'
import type { SecretVault } from '../index'
import { isPasswordInputElement } from '../autonomous/authController'
import type { GhostOverlayBypassInfo } from '../autonomous/act'
import { isClickableObservedElement, observe, type Observation } from '../autonomous/observe'
import type { attachTelemetry } from '../autonomous/telemetry'
import {
  CONTACT_NEWSLETTER_FORM_RE,
  CONTACT_NEWSLETTER_GOAL_RE,
  GENERIC_ENTITY_VALUES,
  type StepActionCapture,
} from './types'

// --- Browser Observation & Navigation Helpers ---

/** Runs `observe()` with one retry if a concurrent navigation destroyed the execution context. */
export async function safeObserve(
  page: Page,
  telemetry: ReturnType<typeof attachTelemetry>,
  vault?: SecretVault,
  opts?: { detectEmptySections?: boolean; skipSettle?: boolean; expandRegion?: 'main' | 'sidebar' | 'header' | 'footer' }
): Promise<Observation> {
  try {
    return await observe(page, telemetry, vault, opts)
  } catch (err: any) {
    const msg = String(err?.message || '')
    if (/execution context was destroyed|cannot find context/i.test(msg)) {
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => { })
      await page.waitForTimeout(300)
      return await observe(page, telemetry, vault, opts)
    }
    throw err
  }
}

/** Navigates to `target` waiting for `domcontentloaded`, falling back to `commit` on timeout. */
export async function gotoWithFallback(page: Page, target: string, timeoutMs = 30_000): Promise<void> {
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
  } catch (err: any) {
    if (!/timeout/i.test(String(err?.message || err))) throw err
    await page.goto(target, { waitUntil: 'commit', timeout: 15_000 })
    await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => { })
  }
}

// --- URL, Section & Entity Key Helpers ---

/** Normalizes a relative or absolute URL to a lowercase, trailing-slash-stripped pathname. */
export function normalizeRoutePath(rawHref: string, currentUrl: string): string {
  try {
    const u = new URL(rawHref, currentUrl)
    return u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
  } catch {
    return rawHref.split('?')[0].split('#')[0].replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
  }
}

/** Preserves `startPath` query tokens when `navigate` targets the bare `startPath` pathname without a query string. */
export function resolveNavigationPath(requestedPath: string, startPath?: string): string {
  const reqTrimmed = requestedPath.trim()
  const startTrimmed = startPath?.trim()
  if (!reqTrimmed || !startTrimmed || !startTrimmed.includes('?') || reqTrimmed.includes('?')) {
    return requestedPath
  }
  try {
    const parsePath = (raw: string) => {
      if (/^https?:\/\//i.test(raw)) {
        const u = new URL(raw)
        return { pathname: u.pathname, search: u.search, origin: u.origin, isAbsolute: true }
      }
      const withSlash = raw.startsWith('/') ? raw : `/${raw}`
      const u = new URL(withSlash, 'http://local.test')
      return { pathname: u.pathname, search: u.search, origin: '', isAbsolute: false }
    }
    const req = parsePath(reqTrimmed)
    const start = parsePath(startTrimmed)
    if (!start.search) return requestedPath
    const normPath = (p: string) => p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
    if (normPath(req.pathname) !== normPath(start.pathname)) {
      return requestedPath
    }
    const resolvedRel = `${start.pathname}${start.search}`
    return req.isAbsolute ? `${req.origin}${resolvedRel}` : resolvedRel
  } catch {
    return requestedPath
  }
}

/** Normalizes a URL origin by lowercasing, stripping `www.`, and mapping `127.0.0.1` to `localhost`. */
export function normOrigin(raw: string): string {
  const u = new URL(raw)
  return `${u.protocol}//${u.host.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()}`
}

/** Normalizes a profile section heading into a stable alphanumeric lookup key. */
export function normalizeSectionKey(section: string): string {
  return section.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** Builds a route-scoped deduplication key for a specific file upload control. */
export function makeUploadKey(pathname: string, sig?: string, label?: string): string {
  return `${pathname}|${(sig || label || 'upload').toLowerCase()}`
}

/** Returns true when a non-secret filled/selected value is distinctive enough to serve as DOM proof of a created entity. */
export function isMeaningfulCreatedValue(raw: string): boolean {
  const val = raw.trim()
  if (val.length < 4 || val.length > 120) return false
  if (val === '[secret]') return false
  if (/^\d+$/.test(val)) return false
  return !GENERIC_ENTITY_VALUES.has(val.toLowerCase())
}

/** Collects rendered non-input text and element labels from an observation for strict DOM content verification. */
export function buildRenderedPageText(obs: Observation): string {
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

// --- Checklist & Action Formatting Helpers ---

/** Returns true when a checklist item describes a registration/sign-up submission flow. */
export function isRegFormSubmitItem(item: TestScope['items'][number]): boolean {
  return /\b(regist\w*|sign[\s-]*up|create\s+(?:an?\s+)?account|join)\b/i.test(
    `${item.title} ${item.scenarios.join(' ')}`
  )
}

/** Returns true when any `form_submit` checklist item is still pending or in progress. */
export function hasOpenFormSubmitItem(scope: TestScope): boolean {
  return scope.items.some(
    (i) =>
      (i.status === 'pending' || i.status === 'in_progress') &&
      inferItemKind(i) === 'form_submit'
  )
}

/** Formats planned `AgentAction` objects into concise, secret-scrubbed labels for live thought streaming. */
export function summarizePlannedActions(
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
      case 'wait':
        return `Wait ${Math.max(200, Math.min(5_000, Math.round(action.ms ?? 2500)))}ms`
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

/** Builds a deduplicated `ui_accessibility` QA finding when an invisible overlay blocked pointer clicks on a control. */
export function buildGhostOverlayFinding(opts: {
  bypass: GhostOverlayBypassInfo
  url: string
  fingerprint: string
  stepId?: string
  checklistItemId?: string
  vault?: SecretVault
}): Finding {
  const { bypass, url, fingerprint, stepId, checklistItemId, vault } = opts
  const scrub = (s: string) => (vault ? vault.scrub(s) : s)
  const targetLabel = scrub(bypass.targetLabel).replace(/\s+/g, ' ').trim().slice(0, 70) || 'control'
  const selector = scrub(bypass.interceptorSelector).replace(/\s+/g, ' ').trim().slice(0, 60) || 'invisible-overlay'
  return {
    id: crypto.randomUUID(),
    category: 'ui_accessibility',
    severity: 'major',
    title: `Invisible overlay intercepts pointer clicks on "${targetLabel}" (${selector})`.slice(0, 160),
    detail: `An invisible overlay (${selector}) intercepted pointer clicks on "${targetLabel}", so real users clicking with a mouse or touch device may be blocked. The QA agent bypassed the ghost overlay via a DOM click fallback after scroll and settle recovery to continue end-to-end testing.`.slice(
      0,
      1000
    ),
    source: 'detector',
    ...(stepId ? { stepId } : {}),
    ...(checklistItemId ? { checklistItemId } : {}),
    url,
    fingerprint,
    evidence: {},
  }
}

export const PREMATURE_REG_SUBMIT_NUDGE =
  'Login failed because registration has NOT been finally submitted yet. Complete and click the final SUBMIT button on the registration/preview page before attempting Sign in.'

const PREMATURE_REG_FINDING_RE =
  /after\s+(?:successfully\s+)?register\w*|email\s+verification.*login\s+fail|activation\s+requires\s+email|requires?\s+email\s+verification.*(?:login|sign\s*in)\s+fail|registration\s+(?:succeeded|completed|was\s+submitted).*(?:login|sign\s*in)\s+fail/i

/** Filters out LLM findings falsely claiming registration/activation succeeded when no submit is confirmed yet. */
export function filterPrematureRegistrationFindings(
  findings: Finding[],
  hasConfirmedSubmit: boolean
): { kept: Finding[]; blockedCount: number } {
  if (hasConfirmedSubmit || findings.length === 0) {
    return { kept: findings, blockedCount: 0 }
  }
  const kept: Finding[] = []
  let blockedCount = 0
  for (const f of findings) {
    if (PREMATURE_REG_FINDING_RE.test(`${f.title} ${f.detail}`)) {
      blockedCount++
      continue
    }
    kept.push(f)
  }
  return { kept, blockedCount }
}

/** Converts model-reported issues (excluding console/network noise) into scrubbed `Finding` records. */
export function buildModelFindings(
  decision: AgentDecision,
  post: Observation,
  stepId: string,
  vault: SecretVault
): Finding[] {
  return (decision.reportedIssues || [])
    .filter((iss) => iss.category !== 'console_network')
    .map((iss) => ({
      id: crypto.randomUUID(),
      category: iss.category,
      severity: iss.severity,
      title: vault.scrub(iss.title).slice(0, 160),
      detail: vault.scrub(iss.detail).slice(0, 1000),
      source: 'model',
      stepId,
      checklistItemId: decision.checklistItemId,
      url: post.url,
      fingerprint: post.fingerprint,
      evidence: {},
    }))
}

/** Converts a captured step action into a secret-safe `RecordedStep` entry for replay storage. */
export function buildRecordedStep(
  cap: StepActionCapture,
  opts: {
    stepId: string
    expect: AgentDecision['expect']
    verdict: 'met' | 'not_met' | 'unclear'
    runStartedAt: number
    vault: SecretVault
  }
): RecordedStep {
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
  return {
    stepId: opts.stepId,
    url: cap.url,
    framePath: cap.framePath ?? [],
    action: safeAction,
    locator: cap.locator,
    expect: opts.expect,
    verdict: opts.verdict,
    mutating:
      cap.action.type === 'click' ||
      cap.action.type === 'fill' ||
      cap.action.type === 'select' ||
      cap.action.type === 'check',
    videoOffsetMs: Math.max(0, Date.now() - opts.runStartedAt),
  }
}

// --- DOM Form Classification & Tried-Key Helpers ---

/** Returns true if a detected form is an unrelated footer/contact/newsletter utility form outside the task goal. */
export async function isUtilityOrFooterForm(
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

/** Removes upload `triedActionKeys` scoped to the active route/form so multi-image retries are permitted. */
export function clearUploadTriedKeys(
  memory: RunMemory,
  obs: Observation,
  post: Observation,
  currentFormContainerSig?: string
): void {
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

/** Unlocks email, password, and submit `triedActionKeys` after a credential or duplicate-email retry. */
export function unlockCredentialRetryKeys(
  memory: RunMemory,
  obs: Observation,
  post: Observation,
  opts: {
    unlockRegEmailFill: boolean
    unlockRegPasswordFill: boolean
    unlockPublicEmailRetry: boolean
    submissionAgentId?: string
  }
): void {
  const emailTokens = new Set<string>()
  const passwordTokens = new Set<string>()
  const submitTokens = new Set<string>()
  if (opts.unlockPublicEmailRetry && opts.submissionAgentId) {
    submitTokens.add(opts.submissionAgentId)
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
  const shouldUnlockEmail = opts.unlockRegEmailFill || opts.unlockPublicEmailRetry
  for (const key of Array.from(memory.triedActionKeys)) {
    const isEmailFillKey =
      shouldUnlockEmail &&
      /\bfill\b/i.test(key) &&
      (/\bemail\b/i.test(key) || Array.from(emailTokens).some((t) => key.includes(t)))
    const isPasswordFillKey =
      opts.unlockRegPasswordFill &&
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
