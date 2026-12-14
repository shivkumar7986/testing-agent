/**
 * @file Authentication, Registration, Split-Login, and OTP Lifecycle Controller
 *
 * **Purpose:**
 * Coordinates every authentication-related workflow during an autonomous run: login/registration/OTP screen detection,
 * initial auto-login, interactive credential and OTP user prompts (pausing run budget while waiting), secret rewriting
 * for `fill` actions, registration credential capture/persistence, and post-action auth/OTP/duplicate-email recovery.
 *
 * **Key Contents:**
 * - Types & hooks: `AuthState`, `AuthPromptHooks`, `AuthControllerOptions`.
 * - Detection & error helpers: `isPasswordInputElement`, `formatSiteError`, `generateDummyRegEmail`, `detectRegistrationCredentialError`, `extractVisibleFieldValidationError`, `detectDuplicateRegistrationEmailError`, `hasVisibleLogoutControl`, `isChangePasswordFormVisible`, `detectRequestedLoginFields`, `isLoginPromptVisible`, `isRegistrationPromptVisible`, `isOtpPromptVisible`, `inferRegistrationRoleName`, `attemptAutoLoginOnce`.
 * - `AuthController`: Stateful orchestrator managing login, registration, post-registration login verification, and OTP challenge states.
 *
 * **How It Works:**
 * `runAutonomous` invokes `auth.runInitialAutoLogin` on startup, `auth.handlePassiveObservation` before each decision,
 * `auth.rewriteFillAction` and `auth.ensureActiveSecretReady` before executing `fill` actions, `auth.captureRegistrationFill`
 * on successful registration inputs, and `auth.evaluatePostAction` after step verification to mark verified logins,
 * trigger credential/OTP retries, or report `auth_lost`.
 */
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type {
  AgentAction,
  CredentialPrompt,
  OtpPrompt,
  SavedCredentialOption,
} from '@testing-agent/shared'
import type { RunMemory } from '@testing-agent/ai'
import type { RunOptions, SecretVault } from '../index'
import { submitLoginForm } from '../inspect'
import type { Budget } from './budget'
import type { Observation } from './observe'
import type { VerifyOutcome } from './verify'

/** Lifecycle states for login authentication during a run. */
export type AuthState = 'unknown' | 'prompting' | 'attempting' | 'verified' | 'failed'

/** Callbacks provided by `runAutonomous` / `apps/api` to request credentials, OTPs, and persist verified auth state. */
export interface AuthPromptHooks {
  onCredentialNeeded?: (
    prompt: CredentialPrompt & { requestedFields?: Array<'email' | 'password'> }
  ) => Promise<{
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
  onRegistrationCredentialsCaptured?: (cred: {
    username: string
    password: string
    roleName: string
    sourceUrl: string
  }) => Promise<void> | void
  onLoginVerified?: () => Promise<void> | void
  shouldCancel?: () => Promise<boolean> | boolean
}

/** Configuration and shared runtime dependencies passed into `AuthController`. */
export interface AuthControllerOptions {
  runId: string
  runNumber?: number
  taskTitle?: string
  websiteId?: string
  websiteName?: string
  goal: string
  availableCredentials?: SavedCredentialOption[]
  autoAuth?: RunOptions['autoAuth']
  vault: SecretVault
  budget: Budget
  hooks: AuthPromptHooks
  onFrame?: RunOptions['onFrame']
}

/**
 * Checks whether an `ObservedElement` represents a password input control.
 *
 * @param e - Observed DOM element.
 * @returns `true` if `widget === 'password'` or a textbox whose label mentions `"password"`.
 */
export function isPasswordInputElement(e: Observation['elements'][number]): boolean {
  return e.widget === 'password' || (e.role === 'textbox' && /\bpassword\b/i.test(e.name || ''))
}

/**
 * Cleans and normalizes raw website error text (trimming symbols, fixing all-caps/sentence case, and clamping to 160 chars).
 *
 * @param raw - Raw DOM error, toast, or alert message.
 * @returns Clean, readable error string (or `''` if empty).
 */
export function formatSiteError(raw: string): string {
  let cleaned = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  cleaned = cleaned
    .replace(/^(?:[•·*▪▸►‣⁃×✕✖⚠⛔❗❌ⓘℹ]+|[-–—>!]+\s+)\s*/u, '')
    .replace(/\s*[×✕✖]$/u, '')
    .trim()
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
  ) {
    cleaned = cleaned.slice(1, -1).trim()
  }
  cleaned = cleaned
    .replace(/\s+([.!?,;:])/g, '$1')
    .replace(/!{2,}/g, '!')
    .replace(/\.{4,}/g, '...')
    .trim()
  if (!cleaned) return ''
  if (cleaned.length >= 6 && /[A-Z]/.test(cleaned) && cleaned === cleaned.toUpperCase()) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase()
  } else if (/^[a-z]/.test(cleaned) && !/^https?:\/\//i.test(cleaned) && !/^\S+@\S+\.\S+$/.test(cleaned)) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
  }
  if (cleaned.length > 160) {
    let truncated = cleaned.slice(0, 157)
    const lastSpace = truncated.lastIndexOf(' ')
    if (lastSpace >= 96) {
      truncated = truncated.slice(0, lastSpace)
    }
    cleaned = `${truncated.replace(/[,;:\s]+$/, '')}...`
  }
  return cleaned
}

/**
 * Generates a unique disposable dummy email address (`qa.reg.<timestamp><rand>@example.com`) for fallback registration tests.
 *
 * @returns Unique synthetic `@example.com` email address.
 */
export function generateDummyRegEmail(): string {
  return `qa.reg.${Date.now().toString(36).slice(-4)}${Math.floor(100 + Math.random() * 900)}@example.com`
}

export const DUPLICATE_EMAIL_ERROR_RE =
  /(?:email|account).*(?:already\s*(?:registered|exists|in\s*use|taken))|already\s*(?:registered|exists|in\s*use|taken).*(?:email|account)|this\s+email\s+is\s+already\s+registered|duplicate\s+email/i

export const INVALID_EMAIL_ERROR_RE =
  /(?:email|e-?mail).*(?:invalid|not\s+valid|malformed|format)|(?:invalid|enter\s+a\s+valid)\s+e-?mail/i

export const PASSWORD_POLICY_ERROR_RE =
  /(?:password|passcode).*(?:minimum|min|at\s+least|must\s+(?:have|contain|be|include)|too\s+short|weak|character|uppercase|lowercase|number|digit|special|symbol|match|invalid)|(?:minimum|at\s+least)\s+\d+\s+char/i

const VISIBLE_FIELD_VALIDATION_RE =
  /(?:must\s+(?:have|be|contain|include)|minimum|at\s+least|is\s+required|invalid|already\s+(?:registered|exists|in\s*use|taken)|not\s+(?:be\s+)?less\s+than|too\s+short|do(?:es)?\s+not\s+match)/i

/**
 * Scans an `Observation` and optional site errors for registration email (duplicate/invalid) or password-policy errors.
 *
 * **Working:**
 * Aggregates inline errors, constraint validation messages, alerts, validation hints, dialog messages, and matching
 * `bodyTextSample` segments, checking email-error regexes before password-policy regexes.
 *
 * @param obs - Current DOM `Observation`.
 * @param siteErrors - Optional extra error strings from `collectFeedback`.
 * @returns `{ field: 'email' | 'password', error }`, or `null` if none matched.
 */
export function detectRegistrationCredentialError(
  obs: Observation,
  siteErrors?: string[]
): { field: 'email' | 'password'; error: string } | null {
  const candidates: string[] = []
  if (siteErrors?.length) {
    candidates.push(...siteErrors)
  }
  for (const e of obs.elements) {
    if (e.inlineError) candidates.push(e.inlineError)
    if (e.constraints?.validationMessage) candidates.push(e.constraints.validationMessage)
    if (e.role === 'alert' && e.name) candidates.push(e.name)
  }
  candidates.push(...obs.alerts)
  if (obs.visibleValidationHints?.length) {
    candidates.push(...obs.visibleValidationHints)
  }
  if (obs.telemetry?.dialogMessages?.length) {
    candidates.push(...obs.telemetry.dialogMessages)
  }
  for (const e of obs.elements) {
    if (e.name && (isPasswordInputElement(e) || e.widget === 'email' || e.role === 'textbox')) {
      candidates.push(e.name)
    }
  }
  if (obs.bodyTextSample) {
    const segments = obs.bodyTextSample.split(/[\r\n]+|(?<=[.!?])\s+/)
    for (const seg of segments) {
      const trimmed = seg.trim()
      if (!trimmed) continue
      if (DUPLICATE_EMAIL_ERROR_RE.test(trimmed)) {
        if (trimmed.length > 160) {
          const subMatch = trimmed.match(
            /[^.!?;\n]*?(?:(?:email|account)[^.!?\n]{0,40}already\s*(?:registered|exists|in\s*use|taken)|this\s+email\s+is\s+already\s+registered|duplicate\s+email)[^.!?\n]*/i
          )
          candidates.push(subMatch ? subMatch[0] : trimmed)
        } else {
          candidates.push(trimmed)
        }
      } else if (trimmed.length <= 160 && PASSWORD_POLICY_ERROR_RE.test(trimmed)) {
        candidates.push(trimmed)
      }
    }
  }

  for (const candidate of candidates) {
    if (!candidate) continue
    if (DUPLICATE_EMAIL_ERROR_RE.test(candidate) || INVALID_EMAIL_ERROR_RE.test(candidate)) {
      const formatted = formatSiteError(candidate)
      if (formatted) return { field: 'email', error: formatted }
    }
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    if (PASSWORD_POLICY_ERROR_RE.test(candidate)) {
      const formatted = formatSiteError(candidate)
      if (formatted) return { field: 'password', error: formatted }
    }
  }
  return null
}

/**
 * Extracts the most relevant visible field validation or alert error message from an `Observation` and optional site errors.
 *
 * **Working:**
 * Checks direct error/alert/hint sources against `VISIBLE_FIELD_VALIDATION_RE`, then input names, then any non-empty direct error.
 *
 * @param obs - Current DOM `Observation`.
 * @param siteErrors - Optional extra error strings from `collectFeedback`.
 * @returns Formatted validation error message, or `null`.
 */
export function extractVisibleFieldValidationError(
  obs: Observation,
  siteErrors?: string[]
): string | null {
  const directCandidates: string[] = []
  if (siteErrors?.length) directCandidates.push(...siteErrors)
  for (const e of obs.elements) {
    if (e.inlineError) directCandidates.push(e.inlineError)
    if (e.constraints?.validationMessage) directCandidates.push(e.constraints.validationMessage)
    if (e.role === 'alert' && e.name) directCandidates.push(e.name)
  }
  directCandidates.push(...obs.alerts)
  if (obs.visibleValidationHints?.length) directCandidates.push(...obs.visibleValidationHints)
  if (obs.telemetry?.dialogMessages?.length) directCandidates.push(...obs.telemetry.dialogMessages)

  for (const c of directCandidates) {
    if (!c) continue
    const formatted = formatSiteError(c)
    if (formatted && VISIBLE_FIELD_VALIDATION_RE.test(formatted)) return formatted
  }
  for (const e of obs.elements) {
    if (
      e.name &&
      (isPasswordInputElement(e) || e.widget === 'email' || e.role === 'textbox') &&
      VISIBLE_FIELD_VALIDATION_RE.test(e.name)
    ) {
      const formatted = formatSiteError(e.name)
      if (formatted) return formatted
    }
  }
  for (const c of directCandidates) {
    if (!c) continue
    const formatted = formatSiteError(c)
    if (formatted) return formatted
  }
  return null
}

/**
 * Convenience helper returning the formatted registration email error when `detectRegistrationCredentialError` matches `field === 'email'`.
 *
 * @param obs - Current DOM `Observation`.
 * @param siteErrors - Optional extra error strings from `collectFeedback`.
 * @returns Formatted email error string, or `null`.
 */
export function detectDuplicateRegistrationEmailError(
  obs: Observation,
  siteErrors?: string[]
): string | null {
  const detected = detectRegistrationCredentialError(obs, siteErrors)
  return detected?.field === 'email' ? detected.error : null
}

const NON_AUTH_PATH_RE =
  /account[-_]?setting|myaccount|settings?|profile|change[-_]?password|update[-_]?password/i
const EXPLICIT_LOGIN_ROUTE_RE = /\/(log[-_]?in|sign[-_]?in|auth\/log[-_]?in)(?:\/|$|\?)/i
const EXPLICIT_REG_ROUTE_RE = /\/(register|registration|sign[-_]?up|create[-_]?account)(?:\/|$|\?)/i

/**
 * Checks whether a visible non-input logout/sign-out control is present in `obs.elements`.
 *
 * @param obs - Current DOM `Observation`.
 * @returns `true` if a logout button/link is visible.
 */
export function hasVisibleLogoutControl(obs: Observation): boolean {
  return obs.elements.some(
    (e) =>
      e.role !== 'textbox' &&
      e.widget !== 'search' &&
      /\b(log\s*out|sign\s*out)\b/i.test(e.name || '')
  )
}

/**
 * Determines whether the visible password form is an authenticated "Change / Update Password" settings form rather than login/signup.
 *
 * **Working:**
 * Checks for `old`/`current`/`existing` password inputs paired with `new`/`confirm` inputs, or a "Change/Update Password" heading outside explicit login/registration routes.
 *
 * @param obs - Current DOM `Observation`.
 * @param scopeEls - Optional subset of elements (e.g., modal elements) to inspect.
 * @returns `true` if a change-password form is active.
 */
export function isChangePasswordFormVisible(
  obs: Observation,
  scopeEls: Observation['elements'] = obs.elements
): boolean {
  const pwdEls = scopeEls.filter(isPasswordInputElement)
  if (pwdEls.length === 0) return false
  const hasOldOrCurrentPwd = pwdEls.some((e) =>
    /\b(old|current|existing)\s*password\b/i.test(e.name || '')
  )
  const hasNewOrConfirmPwd = pwdEls.some((e) =>
    /\b(new|confirm)\s*password\b/i.test(e.name || '')
  )
  if (hasOldOrCurrentPwd && (hasNewOrConfirmPwd || pwdEls.length >= 2)) {
    return true
  }
  const hasChangePwdHeading = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].some((h) =>
    /\b(change|update)\s+password\b/i.test(h)
  )
  const pathname = obs.pathname || ''
  if (
    hasChangePwdHeading &&
    !EXPLICIT_LOGIN_ROUTE_RE.test(pathname) &&
    !EXPLICIT_REG_ROUTE_RE.test(pathname)
  ) {
    return true
  }
  return false
}

/**
 * Identifies which credential fields (`'email'`, `'password'`, or both) are currently visible on a login screen (supporting two-step login).
 *
 * @param obs - Current DOM `Observation`.
 * @returns Array containing `'email'`, `'password'`, or `['email', 'password']`.
 */
export function detectRequestedLoginFields(obs: Observation): Array<'email' | 'password'> {
  const dialogEls = obs.dialogs.length > 0 ? obs.elements.filter((e) => e.inDialog) : []
  const scopeEls = obs.dialogs.length > 0 ? dialogEls : obs.elements
  if (isChangePasswordFormVisible(obs, scopeEls)) {
    return ['email', 'password']
  }
  const hasPasswordField = scopeEls.some(
    (e) =>
      e.state.enabled &&
      isPasswordInputElement(e) &&
      !/\b(old|current|new|confirm)\s*password\b/i.test(e.name || '')
  )
  const hasEmailField = scopeEls.some(
    (e) =>
      e.state.enabled &&
      e.region !== 'footer' &&
      e.widget !== 'search' &&
      !isPasswordInputElement(e) &&
      !/\b(search|find|query|city|location|keyword|newsletter|subscribe)\b/i.test(e.name || '') &&
      (e.widget === 'email' ||
        (e.role === 'textbox' &&
          /\b(email|e-mail|user\s*name|phone|login|account)\b/i.test(e.name || '')))
  )
  if (hasEmailField && !hasPasswordField) return ['email']
  if (!hasEmailField && hasPasswordField) return ['password']
  return ['email', 'password']
}

/**
 * Determines whether a login screen or login modal is currently displayed on the page (handling both single-step and two-step flows).
 *
 * **Working:**
 * Excludes settings/change-password/logged-out/registration screens, then checks single-step password + login context
 * or two-step identifier input + Continue/Next/Sign-In CTA in a recognized login context.
 *
 * @param obs - Current DOM `Observation`.
 * @returns `true` if a login prompt is active.
 */
export function isLoginPromptVisible(obs: Observation): boolean {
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
  const pathname = obs.pathname || ''
  if (NON_AUTH_PATH_RE.test(pathname) && !EXPLICIT_LOGIN_ROUTE_RE.test(pathname) && !hasLoginModal) {
    return false
  }
  if (hasVisibleLogoutControl(obs) && !EXPLICIT_LOGIN_ROUTE_RE.test(pathname)) {
    return false
  }
  if (isChangePasswordFormVisible(obs, scopeEls)) {
    return false
  }
  const isRegRoute = /regist|sign[-_]?up|create[-_]?account/i.test(pathname)
  const hasRegHeading = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].some((h) =>
    /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?(?:individual\s+|business\s+|new\s+)?account|join(?:\s+us|\s+as\b|\s+now))\b/i.test(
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

  const isLoginRoute = /\/(log[-_]?in|sign[-_]?in|auth(?:\/|$))/i.test(obs.pathname || '')

  return obs.pageType === 'auth' || isLoginRoute || hasLoginModal || hasLoginSubmit
}

/**
 * Determines whether a registration / sign-up form or modal is currently displayed on the page.
 *
 * **Working:**
 * Excludes login modals, settings routes, logout states, and password-change/reset routes, then checks for registration
 * routes, explicit registration headings, or dual-password + identifier inputs.
 *
 * @param obs - Current DOM `Observation`.
 * @returns `true` if a registration form is active.
 */
export function isRegistrationPromptVisible(obs: Observation): boolean {
  const dialogEls = obs.dialogs.length > 0 ? obs.elements.filter((e) => e.inDialog) : []
  const dialogHasInputs = dialogEls.some(
    (e) => isPasswordInputElement(e) || e.widget === 'email' || e.role === 'textbox'
  )
  const scopeEls = obs.dialogs.length > 0 && dialogHasInputs ? dialogEls : obs.elements

  const hasLoginModal = obs.dialogs.some((d) => {
    const t = d.title || ''
    return (
      /\b(log\s*in|sign\s*in)\b/i.test(t) &&
      !/\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?(?:individual\s+|business\s+|new\s+)?account|join(?:\s+us|\s+as\b|\s+now))\b/i.test(
        t
      )
    )
  })
  if (hasLoginModal && dialogHasInputs) return false

  const pathname = obs.pathname || ''
  if (NON_AUTH_PATH_RE.test(pathname) && !EXPLICIT_REG_ROUTE_RE.test(pathname)) {
    return false
  }
  if (hasVisibleLogoutControl(obs) && !EXPLICIT_REG_ROUTE_RE.test(pathname)) {
    return false
  }
  if (isChangePasswordFormVisible(obs, scopeEls)) {
    return false
  }
  const isPasswordResetRoute = /\/(change|reset|forgot|update)[-_]?password\b/i.test(pathname)
  const isRegRoute =
    /\/(register|registration|sign[-_]?up|join(?:[-_a-z0-9]*)?|create[-_]?account)(?:\/|$|\?)/i.test(
      pathname
    ) || /\b(register|registration|sign[-_]?up|create[-_]?account)\b/i.test(pathname)

  const headingBlob = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].join(' ')
  const hasExplicitRegHeading =
    /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?(?:individual\s+|business\s+|new\s+)?account|join(?:\s+us|\s+as\b|\s+now))\b/i.test(
      headingBlob
    )

  const hasEmailOrUsernameInput = scopeEls.some(
    (e) =>
      e.region !== 'footer' &&
      e.widget !== 'search' &&
      !/\b(search|find|query|city|location|keyword|newsletter|subscribe)\b/i.test(e.name || '') &&
      (e.widget === 'email' ||
        (e.role === 'textbox' &&
          /\b(email|e-mail|user\s*name|phone|account)\b/i.test(e.name || '')))
  )
  const hasRegInput = scopeEls.some(
    (e) =>
      e.region !== 'footer' &&
      e.widget !== 'search' &&
      (e.widget === 'email' ||
        isPasswordInputElement(e) ||
        (e.role === 'textbox' && /\b(email|e-mail|name|user\s*name|phone)\b/i.test(e.name || '')))
  )
  if (!hasRegInput) return false

  const passwordCount = scopeEls.filter(isPasswordInputElement).length
  if (!hasEmailOrUsernameInput && passwordCount === 0) return false
  const hasDualPasswordWithIdentifier =
    !isPasswordResetRoute && passwordCount >= 2 && hasEmailOrUsernameInput

  if (!isRegRoute && !hasExplicitRegHeading && !hasDualPasswordWithIdentifier) {
    return false
  }

  const hasLoginBtn = scopeEls.some(
    (e) =>
      e.region !== 'header' &&
      e.region !== 'footer' &&
      (e.role === 'button' || e.role === 'submit') &&
      /\b(log\s*in|sign\s*in)\b/i.test(e.name || '') &&
      !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
  )
  const hasRegOrProgressionBtn = scopeEls.some(
    (e) =>
      e.region !== 'header' &&
      e.region !== 'footer' &&
      (e.role === 'button' || e.role === 'submit') &&
      /\b(regist\w*|sign[\s-]*up|create\s+account|join|preview|next|continue|submit)\b/i.test(
        e.name || ''
      ) &&
      !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
  )
  if (
    passwordCount === 1 &&
    hasLoginBtn &&
    !hasRegOrProgressionBtn &&
    !hasExplicitRegHeading &&
    !isRegRoute
  ) {
    return false
  }
  return true
}

/**
 * Detects whether a one-time verification code (OTP / 2FA) input or split `otp_group` widget is currently visible.
 *
 * **Working:**
 * Checks first for a grouped `otp_group` widget, then scans non-excluded textboxes matching OTP keywords/context
 * (ignoring CAPTCHA, security code, ZIP/postal, and CVV fields), extracting optional code `length` and `hint`.
 *
 * @param obs - Current DOM `Observation`.
 * @returns `{ visible, length?, hint? }`.
 */
export function isOtpPromptVisible(obs: Observation): { visible: boolean; length?: number; hint?: string } {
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

/**
 * Infers a default saved-credential role name (`'Employer'`, `'Admin'`, or `'User'`) from goal, URL, and page title.
 *
 * @param goal - Task goal text.
 * @param url - Page URL where registration occurred.
 * @param title - Page title.
 * @returns Inferred role name string.
 */
export function inferRegistrationRoleName(goal: string, url: string, title: string): string {
  const blob = `${goal} ${url} ${title}`
  if (/\b(employer|recruiter)\b/i.test(blob)) return 'Employer'
  if (/\b(admin|administrator)\b/i.test(blob)) return 'Admin'
  return 'User'
}

/**
 * Attempts a single automatic form login if `autoAuth` is configured and the page is currently showing a login form.
 *
 * **Working:**
 * Guards against running on non-login routes (edit/profile/settings/register), verifies a visible password input and
 * login route or submit button, invokes `submitLoginForm(page, autoAuth)`, and waits up to 3.5s for navigation or password-input disappearance.
 *
 * @param page - Active Playwright `Page`.
 * @param autoAuth - Optional pre-configured `{ loginUrl, username, password, submitLabel }` credentials.
 * @returns `{ attempted, loggedIn }`.
 */
export async function attemptAutoLoginOnce(
  page: Page,
  autoAuth?: RunOptions['autoAuth']
): Promise<{ attempted: boolean; loggedIn: boolean }> {
  if (!autoAuth) return { attempted: false, loggedIn: false }
  let currentPath = ''
  let loginPath = ''
  try {
    currentPath = new URL(page.url()).pathname.replace(/\/+$/, '').toLowerCase()
    loginPath = new URL(autoAuth.loginUrl, page.url()).pathname.replace(/\/+$/, '').toLowerCase()
  } catch {
    return { attempted: false, loggedIn: false }
  }
  if (/\/(add|edit|create|update|profile|account[-_]?setting|myaccount|settings?|change[-_]?password|update[-_]?password|reset[-_]?password|regist|sign[-_]?up)(\/|$)/i.test(currentPath)) {
    return { attempted: false, loggedIn: false }
  }
  const hasPassword = await page.locator('input[type="password"]:visible').count().catch(() => 0)
  if (hasPassword === 0) return { attempted: false, loggedIn: false }

  const isExplicitLoginPath =
    currentPath === loginPath || /\/(login|signin|sign-in|auth\/login)$/i.test(currentPath)
  const hasLoginSubmit = await page
    .locator(
      'button:has-text("Sign In"), button:has-text("Log In"), button:has-text("Login"), input[type="submit"][value*="Sign" i], input[type="submit"][value*="Login" i]'
    )
    .count()
    .catch(() => 0)
  if (!isExplicitLoginPath && hasLoginSubmit === 0) return { attempted: false, loggedIn: false }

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

  const pwdAfter = await page.locator('input[type="password"]:visible').count().catch(() => 0)
  return {
    attempted: true,
    loggedIn: pwdAfter === 0,
  }
}

/**
 * Stateful controller orchestrating login, registration, post-registration verification, and OTP challenge workflows
 * across an autonomous test run.
 */
export class AuthController {
  loginState: AuthState = 'unknown'
  regState: 'unknown' | 'prompting' | 'provided' | 'dummy' | 'completed' = 'unknown'
  otpState: 'idle' | 'prompting' | 'ready' | 'cancelled' = 'idle'
  private autoLoginAttempted = false
  private userSelectedCredentials = false
  private awaitingSplitPassword = false
  private activeLoginLabel = ''
  private activeRegEmail = ''
  private loginCredRetries = 0
  private liveAutoReloginCount = 0
  private hasCompletedLiveLogin = false
  private lastLoginFailureReason = ''
  private otpPromptKey = ''
  private otpRetries = 0
  private lastOtpFailureReason = ''
  private loggedOutInRun = false
  private usedDummyRegistration = false
  private lastObsIsRegistration = false
  private lastObsIsLogin = false
  private postRegLoginVerify = false
  private readonly rejectedRegEmails = new Set<string>()
  private readonly triedRegEmails = new Set<string>()
  private readonly hasRegistrationGoal: boolean
  readonly regCapture = {
    email: '',
    username: '',
    password: '',
    sawConfirmPassword: false,
    sawRegRoute: false,
    saved: false,
  }

  /**
   * Initializes `AuthController` and derives `hasRegistrationGoal` from `opts.goal`.
   *
   * @param opts - Controller options including run metadata, vault, budget, and prompt hooks.
   */
  constructor(private readonly opts: AuthControllerOptions) {
    this.hasRegistrationGoal =
      /\b(new\s+user|fresh\s+user|new\s+account|sign[\s-]*up|regist\w*|create\s+(?:an?\s+|new\s+)?account|join\s+(?:as|us|now))\b/i.test(
        opts.goal
      )
  }

  /**
   * Marks the session as logged out mid-run and resets `loginState` to `'unknown'`.
   */
  markLoggedOut(): void {
    this.loggedOutInRun = true
    this.loginState = 'unknown'
  }

  /**
   * Indicates whether authentication is currently verified without an active logout or dummy registration.
   *
   * @returns `true` when authenticated with real/saved credentials.
   */
  get isVerifiedAuthenticated(): boolean {
    return this.loginState === 'verified' && !this.loggedOutInRun && !this.usedDummyRegistration
  }

  /**
   * Indicates whether the runner is currently verifying a newly submitted registration via a follow-up login check.
   *
   * @returns `true` during post-registration login verification.
   */
  get isPostRegLoginVerify(): boolean {
    return this.postRegLoginVerify
  }

  /**
   * Copies captured or vaulted registration credentials into `login.*` and `active.*` vault keys and enters post-reg login verification mode.
   */
  enablePostRegLoginVerification(): void {
    const regUser = (
      (this.hasVaultSecret('reg.username')
        ? this.opts.vault.resolve('{{secret:reg.username}}')
        : '') ||
      this.regCapture.email ||
      this.activeRegEmail ||
      this.regCapture.username ||
      ''
    ).trim()
    const regPass =
      (this.hasVaultSecret('reg.password')
        ? this.opts.vault.resolve('{{secret:reg.password}}')
        : '') ||
      this.regCapture.password ||
      ''
    if (regUser) {
      this.opts.vault.set('login.username', regUser)
      this.opts.vault.set('active.username', regUser)
      this.opts.vault.set('reg.username', regUser)
      this.activeLoginLabel = regUser
    }
    if (regPass) {
      this.opts.vault.set('login.password', regPass)
      this.opts.vault.set('active.password', regPass)
      this.opts.vault.set('reg.password', regPass)
    }
    this.postRegLoginVerify = true
    this.loginState = 'attempting'
    this.userSelectedCredentials = true
    this.lastLoginFailureReason = ''
  }

  /**
   * Exits post-registration login verification mode once account creation is confirmed or resolved.
   */
  completePostRegLoginVerification(): void {
    this.postRegLoginVerify = false
  }

  /**
   * Synchronizes `AuthController` state when a pre-warmed `preparedSession` already attempted or completed auto-login.
   *
   * @param autoLoggedIn - Whether `openSessionForScope` succeeded in logging in.
   * @param hadAutoAuth - Whether `autoAuth` credentials were provided.
   */
  syncPreparedAutoLogin(autoLoggedIn: boolean, hadAutoAuth: boolean): void {
    this.autoLoginAttempted = hadAutoAuth || autoLoggedIn
    if (autoLoggedIn) {
      this.loginState = 'verified'
    }
  }

  /**
   * Runs `attemptAutoLoginOnce` on startup if not already attempted and no user credentials were selected.
   *
   * @param page - Active Playwright `Page`.
   * @returns `true` if initial auto-login succeeded.
   */
  async runInitialAutoLogin(page: Page): Promise<boolean> {
    if (this.autoLoginAttempted || this.userSelectedCredentials || !this.opts.autoAuth) {
      return false
    }
    this.autoLoginAttempted = true
    const res = await attemptAutoLoginOnce(page, this.opts.autoAuth)
    if (res.loggedIn) {
      this.loginState = 'verified'
      return true
    }
    // Failed auto-login falls through cleanly to interactive credential prompt
    this.loginState = 'unknown'
    return false
  }

  private async withPausedBudget<T>(fn: () => Promise<T>): Promise<T> {
    this.opts.budget.pause()
    try {
      return await fn()
    } finally {
      this.opts.budget.resume()
    }
  }

  private hasVaultSecret(key: string): boolean {
    try {
      this.opts.vault.resolve(`{{secret:${key}}}`)
      return true
    } catch {
      return false
    }
  }

  private nextUniqueDummyEmail(): string {
    let candidate = generateDummyRegEmail()
    let guard = 0
    while (this.rejectedRegEmails.has(candidate.toLowerCase()) && guard < 10) {
      candidate = generateDummyRegEmail()
      guard++
    }
    return candidate
  }

  private async emitLiveFrame(page: Page): Promise<void> {
    if (!this.opts.onFrame) return
    const buf = await page.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
    if (buf) this.opts.onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
  }

  /**
   * Prompts the user for custom registration credentials (or dummy fallback) while pausing the run budget.
   *
   * @param page - Active Playwright `Page`.
   * @param pendingNotes - Mutable prompt-notes array receiving readiness instructions for the LLM.
   * @param customReason - Optional prompt reason override.
   * @returns `'provided'`, `'dummy'`, or `'run_cancelled'`.
   */
  async promptForRegistrationCreds(
    page: Page,
    pendingNotes: string[],
    customReason?: string
  ): Promise<'provided' | 'dummy' | 'run_cancelled'> {
    this.regState = 'prompting'
    await this.emitLiveFrame(page)
    const credRes = this.opts.hooks.onCredentialNeeded
      ? await this.withPausedBudget(() =>
          this.opts.hooks.onCredentialNeeded!({
            requestId: crypto.randomUUID(),
            runId: this.opts.runId,
            runNumber: this.opts.runNumber,
            taskTitle: this.opts.taskTitle,
            websiteId: this.opts.websiteId || '',
            websiteName: this.opts.websiteName || 'Target Website',
            purpose: 'registration',
            mode: 'input',
            allowSkipToDummy: true,
            savedCredentials: [],
            reason:
              customReason ||
              'Enter email and password to register with your own account (saved after signup succeeds), or skip to use dummy details.',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            ttlMs: 60_000,
          })
        )
      : { ok: false, useDummy: true }

    if (await this.opts.hooks.shouldCancel?.()) {
      return 'run_cancelled'
    }
    if (credRes?.ok) {
      const u = (credRes.username || '').trim()
      const p = credRes.password || this.regCapture.password || ''
      this.regState = 'provided'
      this.usedDummyRegistration = false
      this.activeRegEmail = u
      this.regCapture.email = u
      if (p) this.regCapture.password = p
      this.regCapture.sawRegRoute = true
      if (u) this.opts.vault.set('reg.username', u)
      if (p) this.opts.vault.set('reg.password', p)
      pendingNotes.push(
        `REGISTRATION CREDENTIALS READY (email: ${this.activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
      )
      return 'provided'
    }
    const dummyEmail = this.nextUniqueDummyEmail()
    const dummyPwd = this.regCapture.password || 'QaPass123!'
    this.regState = 'dummy'
    this.usedDummyRegistration = true
    this.activeRegEmail = dummyEmail
    this.regCapture.email = dummyEmail
    this.regCapture.password = dummyPwd
    this.regCapture.sawRegRoute = true
    this.opts.vault.set('reg.username', dummyEmail)
    this.opts.vault.set('reg.password', dummyPwd)
    pendingNotes.push(
      `User skipped custom registration credentials. Proceed with unique dummy email "${dummyEmail}" (or valueRef "secret:reg.username") and strong password "${dummyPwd}" (or valueRef "secret:reg.password").`
    )
    return 'dummy'
  }

  /**
   * Delegates to `detectDuplicateRegistrationEmailError` to surface duplicate/invalid registration email errors.
   *
   * @param obs - Current DOM `Observation`.
   * @param siteErrors - Optional feedback error list.
   * @returns Formatted email error string, or `null`.
   */
  detectDuplicateRegistrationEmail(obs: Observation, siteErrors?: string[]): string | null {
    return detectDuplicateRegistrationEmailError(obs, siteErrors)
  }

  /**
   * Delegates to `detectRegistrationCredentialError` to classify registration email vs. password errors.
   *
   * @param obs - Current DOM `Observation`.
   * @param siteErrors - Optional feedback error list.
   * @returns `{ field, error }` or `null`.
   */
  detectRegistrationCredentialError(
    obs: Observation,
    siteErrors?: string[]
  ): { field: 'email' | 'password'; error: string } | null {
    return detectRegistrationCredentialError(obs, siteErrors)
  }

  /**
   * Delegates to `extractVisibleFieldValidationError` to extract visible validation messages.
   *
   * @param obs - Current DOM `Observation`.
   * @param siteErrors - Optional feedback error list.
   * @returns Formatted validation error string, or `null`.
   */
  extractVisibleFieldValidationError(obs: Observation, siteErrors?: string[]): string | null {
    return extractVisibleFieldValidationError(obs, siteErrors)
  }

  /**
   * Handles registration password-policy or duplicate-email errors by prompting the user (for custom credentials)
   * or rotating to a stronger password / fresh dummy email in the vault.
   *
   * @param obs - Post-action `Observation`.
   * @param siteErrors - Optional feedback error list.
   * @param page - Optional Playwright `Page` for emitting a live screenshot before prompting.
   * @returns Handling outcome including optional `newEmail`, `newPassword`, `note`, or `cancelledRun`.
   */
  async handleRegistrationCredentialError(
    obs: Observation,
    siteErrors?: string[],
    page?: Page
  ): Promise<{
    handled: boolean
    field?: 'email' | 'password'
    error?: string
    cancelledRun?: boolean
    formattedError?: string
    newEmail?: string
    newPassword?: string
    note?: string
  }> {
    const detected = detectRegistrationCredentialError(obs, siteErrors)
    if (!detected) {
      return { handled: false }
    }

    const vaultRegEmail = this.hasVaultSecret('reg.username')
      ? this.opts.vault.resolve('{{secret:reg.username}}').trim()
      : ''
    const currentRegEmail = (this.regCapture.email || this.activeRegEmail || vaultRegEmail || '').trim()

    if (detected.field === 'password') {
      if (!this.usedDummyRegistration && this.opts.hooks.onCredentialNeeded) {
        this.regState = 'prompting'
        if (page) await this.emitLiveFrame(page)
        const credRes = await this.withPausedBudget(() =>
          this.opts.hooks.onCredentialNeeded!({
            requestId: crypto.randomUUID(),
            runId: this.opts.runId,
            runNumber: this.opts.runNumber,
            taskTitle: this.opts.taskTitle,
            websiteId: this.opts.websiteId || '',
            websiteName: this.opts.websiteName || 'Target Website',
            purpose: 'registration',
            mode: 'input',
            allowSkipToDummy: true,
            savedCredentials: [],
            reason: `Website error: "${detected.error}". Please enter a password that meets the website requirements.`,
            siteError: detected.error,
            rejectedField: 'password',
            ...(currentRegEmail ? { prefillEmail: currentRegEmail } : {}),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            ttlMs: 60_000,
          })
        )
        if (await this.opts.hooks.shouldCancel?.()) {
          return {
            handled: true,
            field: 'password',
            error: detected.error,
            formattedError: detected.error,
            cancelledRun: true,
          }
        }
        if (credRes?.ok && credRes.password) {
          const u = (credRes.username || currentRegEmail || '').trim()
          const p = credRes.password
          this.regState = 'provided'
          this.usedDummyRegistration = false
          if (u) {
            this.activeRegEmail = u
            this.regCapture.email = u
            this.opts.vault.set('reg.username', u)
          }
          this.regCapture.password = p
          this.regCapture.sawRegRoute = true
          this.opts.vault.set('reg.password', p)
          return {
            handled: true,
            field: 'password',
            error: detected.error,
            formattedError: detected.error,
            ...(u ? { newEmail: u } : {}),
            newPassword: p,
            note: `Registration password was updated ([secret]) to fix Website error: "${detected.error}". Do NOT refill password again unless a new error appears; continue filling remaining fields or click "Preview" / "Register".`,
          }
        }
        this.usedDummyRegistration = true
      }

      const strongCandidates = ['QaTest!9xK2#mP', 'QaReg#8vL4!wZ9']
      const currentPwd = this.regCapture.password || ''
      const strongPwd =
        strongCandidates.find((c) => c !== currentPwd) || `QaTest!9xK2#mP${Math.floor(10 + Math.random() * 89)}`
      this.regState = 'dummy'
      this.usedDummyRegistration = true
      this.regCapture.password = strongPwd
      this.regCapture.sawRegRoute = true
      this.opts.vault.set('reg.password', strongPwd)
      return {
        handled: true,
        field: 'password',
        error: detected.error,
        formattedError: detected.error,
        newPassword: strongPwd,
        note: `Registration password was updated ([secret]) to fix Website error: "${detected.error}". Do NOT refill password again unless a new error appears; continue filling remaining fields or click "Preview" / "Register".`,
      }
    }

    const oldEmail = currentRegEmail.toLowerCase()
    if (oldEmail) {
      this.rejectedRegEmails.add(oldEmail)
    }

    if (!this.usedDummyRegistration && this.opts.hooks.onCredentialNeeded) {
      this.regState = 'prompting'
      if (page) await this.emitLiveFrame(page)
      const credRes = await this.withPausedBudget(() =>
        this.opts.hooks.onCredentialNeeded!({
          requestId: crypto.randomUUID(),
          runId: this.opts.runId,
          runNumber: this.opts.runNumber,
          taskTitle: this.opts.taskTitle,
          websiteId: this.opts.websiteId || '',
          websiteName: this.opts.websiteName || 'Target Website',
          purpose: 'registration',
          mode: 'input',
          allowSkipToDummy: true,
          savedCredentials: [],
          reason:
            "That email is already registered on this site. Please enter a different email address or click 'Use dummy'.",
          siteError: detected.error,
          rejectedField: 'email',
          ...(currentRegEmail ? { rejectedEmail: currentRegEmail } : {}),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          ttlMs: 60_000,
        })
      )
      if (await this.opts.hooks.shouldCancel?.()) {
        return {
          handled: true,
          field: 'email',
          error: detected.error,
          formattedError: detected.error,
          cancelledRun: true,
        }
      }
      if (credRes?.ok && credRes.username?.trim()) {
        const u = credRes.username.trim()
        const p = credRes.password || this.regCapture.password || ''
        this.regState = 'provided'
        this.usedDummyRegistration = false
        this.activeRegEmail = u
        this.regCapture.email = u
        if (p) this.regCapture.password = p
        this.regCapture.sawRegRoute = true
        this.opts.vault.set('reg.username', u)
        if (p) this.opts.vault.set('reg.password', p)
        return {
          handled: true,
          field: 'email',
          error: detected.error,
          formattedError: detected.error,
          newEmail: u,
          note: `Website error: "${detected.error}". Updated REGISTRATION CREDENTIALS READY (new email: ${u}). Re-fill the Email field with valueRef "secret:reg.username" and click Preview / Register.`,
        }
      }
      this.usedDummyRegistration = true
    }

    const freshEmail = this.nextUniqueDummyEmail()
    const pwd = this.regCapture.password || 'QaPass123!'
    this.regState = 'dummy'
    this.usedDummyRegistration = true
    this.activeRegEmail = freshEmail
    this.regCapture.email = freshEmail
    this.regCapture.password = pwd
    this.regCapture.sawRegRoute = true
    this.opts.vault.set('reg.username', freshEmail)
    this.opts.vault.set('reg.password', pwd)
    return {
      handled: true,
      field: 'email',
      error: detected.error,
      formattedError: detected.error,
      newEmail: freshEmail,
      note: `Website error: "${detected.error}". Rotated registration email to fresh unique email "${freshEmail}" (also updated in "secret:reg.username"). Re-fill the Email field with "${freshEmail}" and click Preview / Register.`,
    }
  }

  /**
   * Backward-compatible wrapper delegating duplicate registration email handling to `handleRegistrationCredentialError`.
   *
   * @param obs - Post-action `Observation`.
   * @param siteErrors - Optional feedback error list.
   * @param page - Optional Playwright `Page`.
   * @returns Handling outcome object.
   */
  async handleDuplicateRegistrationEmail(
    obs: Observation,
    siteErrors?: string[],
    page?: Page
  ): Promise<{
    handled: boolean
    cancelledRun?: boolean
    formattedError?: string
    newEmail?: string
    note?: string
  }> {
    return this.handleRegistrationCredentialError(obs, siteErrors, page)
  }

  /**
   * Prompts the user to select a saved account or enter login credentials (adapting to split email/password steps),
   * populating vault secrets and pushing LLM instructions into `pendingNotes`.
   *
   * @param page - Active Playwright `Page`.
   * @param pendingNotes - Mutable prompt-notes array for the next LLM step.
   * @param customReason - Optional prompt message override.
   * @param obs - Optional current `Observation` used to detect split-login fields.
   * @returns `'ready'`, `'cancelled'`, or `'run_cancelled'`.
   */
  async promptForLoginCreds(
    page: Page,
    pendingNotes: string[],
    customReason?: string,
    obs?: Observation
  ): Promise<'ready' | 'cancelled' | 'run_cancelled'> {
    if (!this.opts.hooks.onCredentialNeeded) {
      this.loginState = 'failed'
      pendingNotes.push(
        'Login credentials unavailable. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
      )
      return 'cancelled'
    }
    this.loginState = 'prompting'
    await this.emitLiveFrame(page)
    const savedCreds = this.opts.availableCredentials ?? []
    const requestedFields = obs ? detectRequestedLoginFields(obs) : (['email', 'password'] as Array<'email' | 'password'>)
    const isSplitPwdStep = this.awaitingSplitPassword && requestedFields.length === 1 && requestedFields[0] === 'password'
    const formattedLoginError = this.lastLoginFailureReason
      ? formatSiteError(this.lastLoginFailureReason)
      : ''
    const credRes = await this.withPausedBudget(() =>
      this.opts.hooks.onCredentialNeeded!({
        requestId: crypto.randomUUID(),
        runId: this.opts.runId,
        runNumber: this.opts.runNumber,
        taskTitle: this.opts.taskTitle,
        websiteId: this.opts.websiteId || '',
        websiteName: this.opts.websiteName || 'Target Website',
        purpose: 'login',
        mode: isSplitPwdStep ? 'input' : savedCreds.length > 0 ? 'select' : 'input',
        allowSkipToDummy: false,
        savedCredentials: isSplitPwdStep ? [] : savedCreds,
        requestedFields,
        ...(isSplitPwdStep && this.activeLoginLabel ? { prefillEmail: this.activeLoginLabel } : {}),
        reason: formattedLoginError
          ? `Login failed — Website error: "${formattedLoginError}". Please verify or enter valid credentials.`
          : customReason ||
            (isSplitPwdStep
              ? 'Enter your password to sign in.'
              : savedCreds.length > 0
                ? 'Select or confirm which saved credentials to use for login.'
                : 'No saved credentials found for this website. Enter login credentials to continue.'),
        ...(formattedLoginError ? { siteError: formattedLoginError } : {}),
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
        ttlMs: 180_000,
      })
    )
    if (await this.opts.hooks.shouldCancel?.()) {
      return 'run_cancelled'
    }
    if (credRes?.ok) {
      this.loginState = 'attempting'
      this.userSelectedCredentials = true
      if (credRes.username) this.activeLoginLabel = credRes.username
      this.lastLoginFailureReason = ''
      if (
        requestedFields.length === 1 &&
        requestedFields[0] === 'email' &&
        !this.hasVaultSecret('active.password')
      ) {
        this.awaitingSplitPassword = true
        pendingNotes.push(
          `LOGIN EMAIL READY (account: ${this.activeLoginLabel}). Use valueRef "secret:active.username" for the email/username field and click Continue/Next.`
        )
      } else {
        this.awaitingSplitPassword = false
        pendingNotes.push(
          `LOGIN CREDENTIALS READY (account: ${this.activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
        )
      }
      return 'ready'
    }
    this.awaitingSplitPassword = false
    this.loginState = 'failed'
    pendingNotes.push(
      'User skipped/cancelled or timed out providing login credentials. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
    )
    return 'cancelled'
  }

  /**
   * Prompts the operator for an OTP / verification code while pausing the run budget.
   *
   * @param page - Active Playwright `Page`.
   * @param curObs - Current DOM `Observation`.
   * @param pendingNotes - Mutable prompt-notes array for the next LLM step.
   * @param toolOpts - Optional hint, length, and reason overrides from `request_otp`.
   * @returns `'ready'`, `'cancelled'`, or `'run_cancelled'`.
   */
  async promptForOtpCode(
    page: Page,
    curObs: Observation,
    pendingNotes: string[],
    toolOpts?: { length?: number; hint?: string; reason?: string }
  ): Promise<'ready' | 'cancelled' | 'run_cancelled'> {
    const key = `${curObs.pathname}|${curObs.dialogs[0]?.title || 'main'}`
    const otpDet = isOtpPromptVisible(curObs)
    if (!this.opts.hooks.onOtpNeeded) {
      this.otpState = 'cancelled'
      this.otpPromptKey = key
      pendingNotes.push(
        'OTP input handler unavailable. Do not guess an OTP; mark OTP-dependent checklist items as blocked.'
      )
      return 'cancelled'
    }
    this.otpState = 'prompting'
    await this.emitLiveFrame(page)
    const otpRes = await this.withPausedBudget(() =>
      this.opts.hooks.onOtpNeeded!({
        requestId: crypto.randomUUID(),
        runId: this.opts.runId,
        websiteId: this.opts.websiteId || '',
        websiteName: this.opts.websiteName || 'Target Website',
        runNumber: this.opts.runNumber,
        taskTitle: this.opts.taskTitle,
        length: toolOpts?.length ?? otpDet.length,
        hint: toolOpts?.hint ?? otpDet.hint,
        reason: this.lastOtpFailureReason
          ? `Previous OTP failed (${this.lastOtpFailureReason}). Enter a fresh verification code.`
          : toolOpts?.reason || 'This page requires a verification code (OTP) to continue.',
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
        ttlMs: 180_000,
      })
    )
    if (await this.opts.hooks.shouldCancel?.()) {
      return 'run_cancelled'
    }
    if (otpRes?.ok) {
      this.otpState = 'ready'
      this.otpPromptKey = key
      this.lastOtpFailureReason = ''
      pendingNotes.push(
        'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
      )
      return 'ready'
    }
    this.otpState = 'cancelled'
    this.otpPromptKey = key
    pendingNotes.push(
      'User skipped/cancelled or timed out providing the OTP. Do not guess an OTP; mark OTP-dependent checklist items as blocked.'
    )
    return 'cancelled'
  }

  /**
   * Inspects the current observation before `decideStep` to detect session loss, registration forms, login prompts, or OTP screens
   * and trigger interactive prompts or inject vault readiness notes automatically.
   *
   * @param page - Active Playwright `Page`.
   * @param obs - Current DOM `Observation`.
   * @param pendingNotes - Mutable prompt-notes array for the next LLM step.
   * @returns `'ok'`, `'cancelled'`, or `'auth_lost'`.
   */
  async handlePassiveObservation(
    page: Page,
    obs: Observation,
    pendingNotes: string[]
  ): Promise<'ok' | 'cancelled' | 'auth_lost'> {
    const regVisible = isRegistrationPromptVisible(obs)
    const loginVisible = !regVisible && isLoginPromptVisible(obs)
    this.lastObsIsRegistration = regVisible
    this.lastObsIsLogin = loginVisible

    // Handle mid-run session expiry without overriding user-selected credentials
    if (this.loginState === 'verified' && loginVisible) {
      if (this.loginCredRetries >= 2) {
        this.loginState = 'failed'
        return 'auth_lost'
      }
      const hasVaultActive =
        this.hasVaultSecret('active.username') && this.hasVaultSecret('active.password')
      if (this.hasCompletedLiveLogin && this.liveAutoReloginCount < 1 && hasVaultActive) {
        this.loginState = 'attempting'
        pendingNotes.push(
          `Session expired mid-run. Re-authenticate using existing LOGIN CREDENTIALS READY (account: ${this.activeLoginLabel}) with valueRef "secret:active.username" and "secret:active.password".`
        )
      } else {
        this.loginState = 'unknown'
      }
    }

    if (!this.postRegLoginVerify) {
      if (
        this.regState === 'unknown' &&
        this.opts.hooks.onCredentialNeeded &&
        regVisible &&
        (!this.isVerifiedAuthenticated || EXPLICIT_REG_ROUTE_RE.test(obs.pathname || ''))
      ) {
        const outcome = await this.promptForRegistrationCreds(page, pendingNotes)
        if (outcome === 'run_cancelled') return 'cancelled'
      } else if (this.regState === 'provided' && regVisible) {
        pendingNotes.push(
          `REGISTRATION CREDENTIALS READY (email: ${this.activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
        )
      }
    }

    const waitingForRegistrationFirst =
      this.hasRegistrationGoal && this.regState !== 'completed' && !this.postRegLoginVerify
    const reqLoginFields = loginVisible ? detectRequestedLoginFields(obs) : []
    if (
      !this.postRegLoginVerify &&
      loginVisible &&
      this.loginState === 'unknown' &&
      !waitingForRegistrationFirst &&
      this.loginCredRetries === 0 &&
      this.opts.autoAuth?.username &&
      this.opts.autoAuth?.password &&
      (this.opts.availableCredentials ?? []).length <= 1
    ) {
      this.opts.vault.set('active.username', this.opts.autoAuth.username)
      this.opts.vault.set('active.password', this.opts.autoAuth.password)
      this.loginState = 'attempting'
      this.userSelectedCredentials = true
      this.awaitingSplitPassword = false
      this.activeLoginLabel = this.opts.autoAuth.username
    }

    if (this.postRegLoginVerify && loginVisible) {
      pendingNotes.push(
        `POST-REGISTRATION LOGIN VERIFICATION READY (account: ${this.activeLoginLabel}). Fill email/username with valueRef "secret:login.username" (or "secret:reg.username") and password with valueRef "secret:login.password" (or "secret:reg.password"), then click Log In / Sign In.`
      )
    } else if (
      this.awaitingSplitPassword &&
      loginVisible &&
      reqLoginFields.includes('password') &&
      !this.hasVaultSecret('active.password') &&
      this.opts.hooks.onCredentialNeeded
    ) {
      const outcome = await this.promptForLoginCreds(
        page,
        pendingNotes,
        'Enter your password to sign in.',
        obs
      )
      if (outcome === 'run_cancelled') return 'cancelled'
    } else if (
      this.loginState === 'unknown' &&
      !waitingForRegistrationFirst &&
      this.opts.hooks.onCredentialNeeded &&
      loginVisible &&
      (!this.isVerifiedAuthenticated || EXPLICIT_LOGIN_ROUTE_RE.test(obs.pathname || ''))
    ) {
      const outcome = await this.promptForLoginCreds(page, pendingNotes, undefined, obs)
      if (outcome === 'run_cancelled') return 'cancelled'
    } else if (
      (this.loginState === 'attempting' || this.loginState === 'unknown') &&
      this.userSelectedCredentials &&
      loginVisible
    ) {
      if (this.awaitingSplitPassword && !this.hasVaultSecret('active.password')) {
        pendingNotes.push(
          `LOGIN EMAIL READY (account: ${this.activeLoginLabel}). Use valueRef "secret:active.username" for the email/username field and click Continue/Next.`
        )
      } else {
        pendingNotes.push(
          `LOGIN CREDENTIALS READY (account: ${this.activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
        )
      }
    }

    const currentOtpKey = `${obs.pathname}|${obs.dialogs[0]?.title || 'main'}`
    if (this.otpPromptKey && currentOtpKey !== this.otpPromptKey && this.otpState !== 'idle') {
      this.otpState = 'idle'
      this.otpPromptKey = ''
      this.otpRetries = 0
      this.lastOtpFailureReason = ''
    }
    const otpCheck = isOtpPromptVisible(obs)
    if (this.otpState === 'idle' && this.opts.hooks.onOtpNeeded && otpCheck.visible) {
      const outcome = await this.promptForOtpCode(page, obs, pendingNotes)
      if (outcome === 'run_cancelled') return 'cancelled'
    } else if (this.otpState === 'ready' && otpCheck.visible) {
      pendingNotes.push(
        'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
      )
    }

    return 'ok'
  }

  /**
   * Executes an explicit LLM `{ type: 'request_credentials' }` tool action for login or registration.
   *
   * @param page - Active Playwright `Page`.
   * @param purpose - `'login'` or `'registration'`.
   * @param reason - Optional reason surfaced in the credential modal.
   * @param pendingNotes - Mutable prompt-notes array.
   * @returns Result summary, readiness boolean, and optional cancellation/block flags.
   */
  async handleToolRequestCredentials(
    page: Page,
    purpose: 'login' | 'registration',
    reason: string | undefined,
    pendingNotes: string[]
  ): Promise<{ ok: boolean; summary: string; cancelledRun?: boolean; blockedReason?: string }> {
    if (purpose === 'registration') {
      if (this.regState === 'unknown') {
        const outcome = await this.promptForRegistrationCreds(page, pendingNotes, reason)
        if (outcome === 'run_cancelled') {
          return { ok: false, summary: 'Cancelled', cancelledRun: true }
        }
      } else {
        pendingNotes.push(
          this.regState === 'provided'
            ? `REGISTRATION CREDENTIALS READY (email: ${this.activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
            : `User skipped custom registration credentials. Proceed with unique dummy email "${this.activeRegEmail || this.nextUniqueDummyEmail()}" and strong password "${this.regCapture.password || 'QaPass123!'}".`
        )
      }
      return {
        ok: true,
        summary:
          this.regState === 'provided'
            ? `Registration credentials provided (${this.activeRegEmail || 'custom'})`
            : 'Registration credentials skipped (use dummy details)',
      }
    }

    if (this.postRegLoginVerify) {
      pendingNotes.push(
        `POST-REGISTRATION LOGIN VERIFICATION READY (account: ${this.activeLoginLabel}). Fill email/username with valueRef "secret:login.username" (or "secret:reg.username") and password with valueRef "secret:login.password" (or "secret:reg.password"), then click Log In / Sign In.`
      )
      return {
        ok: true,
        summary: `Login verification credentials ready (${this.activeLoginLabel || 'registered'})`,
      }
    }

    if (this.loginState === 'unknown') {
      const outcome = await this.promptForLoginCreds(page, pendingNotes, reason)
      if (outcome === 'run_cancelled') {
        return { ok: false, summary: 'Cancelled', cancelledRun: true }
      }
    } else if (this.loginState === 'attempting' || this.userSelectedCredentials) {
      pendingNotes.push(
        `LOGIN CREDENTIALS READY (account: ${this.activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
      )
    }

    if (this.loginState === 'attempting' || this.loginState === 'verified') {
      return {
        ok: true,
        summary: `Login credentials ready (${this.activeLoginLabel || 'selected'})`,
      }
    }
    return {
      ok: false,
      summary: 'Login credentials cancelled or timed out',
      blockedReason: 'Login credentials cancelled or timed out',
    }
  }

  /**
   * Executes an explicit LLM `{ type: 'request_otp' }` tool action.
   *
   * @param page - Active Playwright `Page`.
   * @param obs - Current DOM `Observation`.
   * @param toolOpts - Optional OTP length, hint, and reason.
   * @param pendingNotes - Mutable prompt-notes array.
   * @returns Result summary, readiness boolean, and optional cancellation/block flags.
   */
  async handleToolRequestOtp(
    page: Page,
    obs: Observation,
    toolOpts: { length?: number; hint?: string; reason?: string },
    pendingNotes: string[]
  ): Promise<{ ok: boolean; summary: string; cancelledRun?: boolean; blockedReason?: string }> {
    if (this.otpState === 'idle') {
      const outcome = await this.promptForOtpCode(page, obs, pendingNotes, toolOpts)
      if (outcome === 'run_cancelled') {
        return { ok: false, summary: 'Cancelled', cancelledRun: true }
      }
    } else if (this.otpState === 'ready') {
      pendingNotes.push(
        'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
      )
    }

    if (this.otpState === 'ready') {
      return { ok: true, summary: 'OTP code ready (secret:otp.code)' }
    }
    return {
      ok: false,
      summary: 'OTP cancelled or timed out',
      blockedReason: 'OTP cancelled or timed out',
    }
  }

  /**
   * Normalizes and rewrites `fill` actions on login, registration, and OTP fields to bind securely to vault `valueRef` secrets
   * (while permitting fresh non-rejected registration email overrides).
   *
   * @param obs - Current DOM `Observation`.
   * @param action - Planned `AgentAction`.
   * @param targetEl - Optional resolved target `ObservedElement`.
   * @returns Original or rewritten `AgentAction`.
   */
  rewriteFillAction(
    obs: Observation,
    action: AgentAction,
    targetEl?: Observation['elements'][number]
  ): AgentAction {
    if (action.type !== 'fill') return action

    const regVisible = isRegistrationPromptVisible(obs)
    const loginVisible = !regVisible && isLoginPromptVisible(obs)
    this.lastObsIsRegistration = regVisible
    this.lastObsIsLogin = loginVisible

    let nextAction: AgentAction = action
    if (
      typeof nextAction.value === 'string' &&
      !nextAction.valueRef &&
      /^secret:[a-zA-Z0-9_.-]+$/i.test(nextAction.value.trim())
    ) {
      nextAction = { type: 'fill', agentId: nextAction.agentId, valueRef: nextAction.value.trim() }
    }

    if (typeof nextAction.valueRef === 'string') {
      const loginSecretOnRegMatch = nextAction.valueRef.match(
        /^secret:(?:login|user|active)\.(username|password)$/i
      )
      if (regVisible && loginSecretOnRegMatch) {
        const suffix = loginSecretOnRegMatch[1].toLowerCase()
        if (suffix === 'username' && this.activeRegEmail) {
          this.triedRegEmails.add(this.activeRegEmail.trim().toLowerCase())
        }
        return {
          type: 'fill',
          agentId: nextAction.agentId,
          valueRef: `secret:reg.${suffix}`,
        }
      }
      if (regVisible && /^secret:reg\.username$/i.test(nextAction.valueRef) && this.activeRegEmail) {
        this.triedRegEmails.add(this.activeRegEmail.trim().toLowerCase())
      }
      if (this.postRegLoginVerify && loginVisible) {
        if (/^secret:(?:reg|login)\.(username|password)$/i.test(nextAction.valueRef)) {
          return nextAction
        }
        const activeOrUserMatch = nextAction.valueRef.match(
          /^secret:(?:active|user)\.(username|password)$/i
        )
        if (activeOrUserMatch) {
          return {
            type: 'fill',
            agentId: nextAction.agentId,
            valueRef: `secret:login.${activeOrUserMatch[1].toLowerCase()}`,
          }
        }
      }
      const savedSecretOnLoginMatch = nextAction.valueRef.match(
        /^secret:(?:login|user)\.(username|password)$/i
      )
      if (
        loginVisible &&
        savedSecretOnLoginMatch &&
        ((this.opts.availableCredentials ?? []).length === 0 || this.userSelectedCredentials)
      ) {
        const suffix = savedSecretOnLoginMatch[1].toLowerCase()
        return {
          type: 'fill',
          agentId: nextAction.agentId,
          valueRef: `secret:active.${suffix}`,
        }
      }
    }

    if (nextAction.value !== undefined && !nextAction.valueRef && targetEl) {
      if (
        loginVisible &&
        (this.loginState === 'attempting' ||
          this.userSelectedCredentials ||
          ((this.opts.availableCredentials ?? []).length === 0 && this.loginState !== 'verified'))
      ) {
        const fieldName = targetEl.name || ''
        const isPwdField = isPasswordInputElement(targetEl)
        const isUserField =
          !isPwdField &&
          (targetEl.widget === 'email' ||
            (targetEl.role === 'textbox' &&
              /\b(email|e-mail|user\s*name|login|account|phone)\b/i.test(fieldName)))
        if (isPwdField) {
          return {
            type: 'fill',
            agentId: nextAction.agentId,
            valueRef: this.postRegLoginVerify ? 'secret:login.password' : 'secret:active.password',
          }
        }
        if (
          isUserField &&
          (!this.activeLoginLabel ||
            nextAction.value.trim().toLowerCase() !== this.activeLoginLabel.trim().toLowerCase())
        ) {
          return {
            type: 'fill',
            agentId: nextAction.agentId,
            valueRef: this.postRegLoginVerify ? 'secret:login.username' : 'secret:active.username',
          }
        }
      }

      if (
        regVisible &&
        (this.regState === 'provided' ||
          this.regState === 'dummy' ||
          (this.regState === 'unknown' && Boolean(this.opts.hooks.onCredentialNeeded)))
      ) {
        const fieldName = targetEl.name || ''
        if (isPasswordInputElement(targetEl)) {
          return { type: 'fill', agentId: nextAction.agentId, valueRef: 'secret:reg.password' }
        }
        if (targetEl.widget === 'email' || /\b(e-?mail)\b/i.test(fieldName)) {
          const candidateEmail = nextAction.value.trim()
          const currentRegNorm = (this.activeRegEmail || this.regCapture.email || '').trim().toLowerCase()
          const isFreshEmail =
            /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail) &&
            candidateEmail.toLowerCase() !== currentRegNorm &&
            !this.rejectedRegEmails.has(candidateEmail.toLowerCase())
          const shouldAllowPlaintextOverride =
            this.regState === 'dummy' ||
            (currentRegNorm !== '' && this.rejectedRegEmails.has(currentRegNorm)) ||
            (Boolean(detectDuplicateRegistrationEmailError(obs)) &&
              (currentRegNorm === '' || this.triedRegEmails.has(currentRegNorm)))
          if (isFreshEmail && shouldAllowPlaintextOverride) {
            this.activeRegEmail = candidateEmail
            this.regCapture.email = candidateEmail
            this.opts.vault.set('reg.username', candidateEmail)
            this.triedRegEmails.add(candidateEmail.toLowerCase())
            return nextAction
          }
          if (this.regState === 'provided' || this.regState === 'unknown') {
            if (currentRegNorm) {
              this.triedRegEmails.add(currentRegNorm)
            }
            return { type: 'fill', agentId: nextAction.agentId, valueRef: 'secret:reg.username' }
          }
        }
      }

      if (this.otpState === 'ready' && isOtpPromptVisible(obs).visible) {
        const isOtpTarget =
          targetEl.widget === 'otp_group' ||
          /\b(otp|code|pin|verif)/i.test(targetEl.name || '') ||
          (targetEl.role === 'textbox' &&
            targetEl.widget !== 'email' &&
            targetEl.widget !== 'password')
        if (isOtpTarget) {
          return { type: 'fill', agentId: nextAction.agentId, valueRef: 'secret:otp.code' }
        }
      }
    }

    return nextAction
  }

  /**
   * Ensures any `secret:*` `valueRef` referenced by a `fill` action is present in the vault before execution,
   * prompting for missing registration or login credentials when possible.
   *
   * @param page - Active Playwright `Page`.
   * @param action - Planned `AgentAction`.
   * @param pendingNotes - Mutable prompt-notes array.
   * @returns `{ ok, cancelledRun?, blockedReason? }`.
   */
  async ensureActiveSecretReady(
    page: Page,
    action: AgentAction,
    pendingNotes: string[]
  ): Promise<{ ok: boolean; cancelledRun?: boolean; blockedReason?: string }> {
    if (action.type !== 'fill' || typeof action.valueRef !== 'string') {
      return { ok: true }
    }

    const regSecretMatch = action.valueRef.match(/^secret:(reg\.(?:username|password))$/i)
    if (regSecretMatch) {
      const regKey = regSecretMatch[1].toLowerCase()
      if (this.hasVaultSecret(regKey)) return { ok: true }
      if (this.regState === 'unknown' && this.opts.hooks.onCredentialNeeded) {
        const outcome = await this.promptForRegistrationCreds(page, pendingNotes)
        if (outcome === 'run_cancelled') {
          return { ok: false, cancelledRun: true }
        }
        if (outcome === 'provided' && this.hasVaultSecret(regKey)) {
          return { ok: true }
        }
        return {
          ok: false,
          blockedReason:
            'User skipped custom registration credentials — fill unique dummy email/password instead of secret:reg.*',
        }
      }
      if (this.regState === 'dummy') {
        pendingNotes.push(
          'User skipped custom registration credentials. Fill a unique dummy email and password using plaintext value instead of secret:reg.*.'
        )
      }
      return { ok: false, blockedReason: `Missing vault secret "${action.valueRef}"` }
    }

    const loginSecretMatch = action.valueRef.match(
      /^secret:((?:active|login|user)\.(?:username|password))$/i
    )
    if (!loginSecretMatch) return { ok: true }

    const fullKey = loginSecretMatch[1].toLowerCase()
    const prefix = fullKey.split('.')[0]

    if (
      this.postRegLoginVerify &&
      (prefix === 'login' || prefix === 'active') &&
      (!this.lastObsIsRegistration || this.lastObsIsLogin) &&
      this.hasVaultSecret(fullKey)
    ) {
      return { ok: true }
    }

    if (this.lastObsIsRegistration) {
      if (this.regState === 'unknown' && this.opts.hooks.onCredentialNeeded) {
        const outcome = await this.promptForRegistrationCreds(page, pendingNotes)
        if (outcome === 'run_cancelled') {
          return { ok: false, cancelledRun: true }
        }
      } else {
        pendingNotes.push(
          'Do not fill saved login credentials on registration forms; use registration credentials.'
        )
      }
      return {
        ok: false,
        blockedReason: 'Do not use saved login credentials on registration forms; use registration credentials.',
      }
    }

    if (prefix === 'login' || prefix === 'user') {
      if ((this.opts.availableCredentials ?? []).length > 0 && this.hasVaultSecret(fullKey)) {
        return { ok: true }
      }
    } else if (this.hasVaultSecret(fullKey)) {
      return { ok: true }
    }

    if (this.loginState === 'unknown' && this.opts.hooks.onCredentialNeeded) {
      const outcome = await this.promptForLoginCreds(
        page,
        pendingNotes,
        'Select a saved account or enter login credentials to continue.'
      )
      if (outcome === 'run_cancelled') {
        return { ok: false, cancelledRun: true }
      }
      if (outcome !== 'ready') {
        return { ok: false, blockedReason: 'Login credentials cancelled or timed out' }
      }
      return { ok: true }
    }

    pendingNotes.push(
      'Login credentials are not available in vault. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
    )
    return { ok: false, blockedReason: `Missing vault secret "${action.valueRef}"` }
  }

  /**
   * Captures plaintext email/username/password values filled on registration screens so custom accounts can be saved after signup succeeds.
   *
   * @param obs - Current DOM `Observation`.
   * @param action - Executed `AgentAction`.
   * @param targetEl - Optional target `ObservedElement`.
   */
  captureRegistrationFill(
    obs: Observation,
    action: AgentAction,
    targetEl?: Observation['elements'][number]
  ): void {
    if (
      action.type !== 'fill' ||
      typeof action.value !== 'string' ||
      !action.value.trim() ||
      this.isVerifiedAuthenticated ||
      NON_AUTH_PATH_RE.test(obs.pathname || '') ||
      isChangePasswordFormVisible(obs) ||
      isLoginPromptVisible(obs)
    ) {
      return
    }
    const visiblePwdInputs = obs.elements.filter(isPasswordInputElement).length
    const isRegRouteNow = /regist|sign[-_]?up|join|create[-_]?account/i.test(obs.pathname || '')
    const isRegDialogNow = obs.dialogs.some((d) =>
      /regist|sign[-_]?up|join|create\s*account/i.test(d.title || '')
    )
    const elName = targetEl?.name || ''
    const isConfirmPwdField = /confirm\s*password/i.test(elName)
    if (isRegRouteNow || isRegDialogNow || visiblePwdInputs >= 2 || isConfirmPwdField) {
      if (isRegRouteNow || isRegDialogNow) this.regCapture.sawRegRoute = true
      if (targetEl?.widget === 'email' || /email/i.test(elName)) {
        const freshEmail = action.value.trim()
        this.regCapture.email = freshEmail
        if (freshEmail.includes('@')) {
          this.triedRegEmails.add(freshEmail.toLowerCase())
        }
        if (!action.valueRef && freshEmail.includes('@')) {
          this.activeRegEmail = freshEmail
          this.opts.vault.set('reg.username', freshEmail)
        }
      } else if (/user\s*name/i.test(elName)) {
        this.regCapture.username = action.value.trim()
      }
      if (targetEl?.widget === 'password' || /password/i.test(elName)) {
        this.regCapture.password = action.value
        if (/confirm/i.test(elName)) {
          this.regCapture.sawConfirmPassword = true
        }
      }
    }
  }

  /**
   * Emits `onRegistrationCredentialsCaptured` once a custom registration submission is confirmed, storing credentials in `active.*` vault keys.
   *
   * @param memory - Current `RunMemory` instance.
   * @param sourceUrl - Registration page URL.
   * @param pageTitle - Registration page title.
   */
  async maybeEmitCapturedRegistration(
    memory: RunMemory,
    sourceUrl: string,
    pageTitle: string
  ): Promise<void> {
    if (
      this.isVerifiedAuthenticated ||
      this.regState === 'dummy' ||
      this.usedDummyRegistration ||
      !memory.hasSubmittedForm ||
      this.regCapture.saved ||
      !(this.regCapture.sawRegRoute || this.regCapture.sawConfirmPassword) ||
      !this.regCapture.password ||
      !(this.regCapture.email || this.regCapture.username)
    ) {
      return
    }
    if (this.regState !== 'provided') {
      this.usedDummyRegistration = true
      return
    }
    const capturedUsername = this.regCapture.email || this.regCapture.username
    if (!this.hasRegistrationGoal && /^qa\.reg\./i.test(capturedUsername)) {
      return
    }
    this.regCapture.saved = true
    this.regState = 'completed'
    this.opts.vault.set('active.username', capturedUsername)
    this.opts.vault.set('active.password', this.regCapture.password)
    this.activeLoginLabel = capturedUsername
    const roleName = inferRegistrationRoleName(this.opts.goal, sourceUrl, pageTitle)
    try {
      await this.opts.hooks.onRegistrationCredentialsCaptured?.({
        username: capturedUsername,
        password: this.regCapture.password,
        roleName,
        sourceUrl,
      })
    } catch {
      // Keep autonomous run resilient if credential persistence fails
    }
  }

  /**
   * Evaluates post-step auth/OTP transitions after `verifyExpectation`: credits verified logins, handles failed login/OTP retries,
   * or terminates with `'auth_lost'` after repeated login failures.
   *
   * @param obs - Pre-action `Observation`.
   * @param post - Post-action `Observation`.
   * @param stepId - Current step identifier.
   * @param verify - Post-step `VerifyOutcome`.
   * @param flags - Turn flags (`attemptedLoginClickInTurn`, `attemptedOtpSubmitInTurn`).
   * @param memory - Current `RunMemory`.
   * @param pendingNotes - Mutable prompt-notes array.
   * @param siteErrors - Optional feedback error list.
   * @returns `'ok'` or `'auth_lost'`.
   */
  async evaluatePostAction(
    obs: Observation,
    post: Observation,
    stepId: string,
    verify: VerifyOutcome,
    flags: { attemptedLoginClickInTurn: boolean; attemptedOtpSubmitInTurn: boolean },
    memory: RunMemory,
    pendingNotes: string[],
    siteErrors?: string[]
  ): Promise<'ok' | 'auth_lost'> {
    if (flags.attemptedLoginClickInTurn) {
      if (
        !isLoginPromptVisible(post) &&
        !isOtpPromptVisible(post).visible &&
        (verify.verdict === 'met' || post.pathname !== obs.pathname)
      ) {
        const wasAlreadyVerified = this.isVerifiedAuthenticated
        memory.creditLoginStep(stepId)
        this.loginState = 'verified'
        this.awaitingSplitPassword = false
        this.loggedOutInRun = false
        if (this.userSelectedCredentials) {
          this.hasCompletedLiveLogin = true
        }
        if (!wasAlreadyVerified) {
          await this.opts.hooks.onLoginVerified?.()
        }
      } else if (this.postRegLoginVerify) {
        if (verify.verdict !== 'met') {
          const authErrRe =
            /\b(invalid|incorrect|wrong|not\s+registered|not\s+found|failed|denied|unauthorized|credentials)\b/i
          const matchedSiteErr =
            (siteErrors ?? []).find((e) => authErrRe.test(e)) || (siteErrors ?? [])[0]
          const matchedInlineErr = post.elements
            .map((e) => e.inlineError || e.constraints?.validationMessage || '')
            .find((m) => Boolean(m && authErrRe.test(m)))
          const matchedAlert = post.alerts.find((a) => authErrRe.test(a))
          const matchedHint = (post.visibleValidationHints ?? []).find((h) => authErrRe.test(h))
          const failureMsg = formatSiteError(
            (matchedSiteErr || matchedInlineErr || matchedAlert || matchedHint || '').trim()
          )
          if (failureMsg) {
            pendingNotes.push(
              `Post-registration login verification failed — Website error: "${failureMsg}". Account creation was NOT confirmed; report registration failed with this website error.`
            )
          }
        }
      } else if (this.loginState === 'attempting' || this.userSelectedCredentials) {
        if (this.hasCompletedLiveLogin) {
          this.liveAutoReloginCount++
        }
        const authErrRe =
          /\b(invalid|incorrect|wrong|not\s+registered|not\s+found|unverified|activate|failed|denied|unauthorized|credentials)\b/i
        const matchedSiteErr = (siteErrors ?? []).find((e) => authErrRe.test(e)) || (siteErrors ?? [])[0]
        const matchedInlineErr = post.elements
          .map((e) => e.inlineError || e.constraints?.validationMessage || '')
          .find((m) => Boolean(m && authErrRe.test(m)))
        const matchedAlert = post.alerts.find((a) => authErrRe.test(a))
        const matchedHint = (post.visibleValidationHints ?? []).find((h) => authErrRe.test(h))
        const rawVerifyDetail = verify.detail || ''
        const unwrappedVerifyMatch = rawVerifyDetail.match(/^Website error:\s*"([^"]+)"/i)
        const verifyCandidate = unwrappedVerifyMatch ? unwrappedVerifyMatch[1] : rawVerifyDetail
        const matchedVerifyErr = authErrRe.test(verifyCandidate) ? verifyCandidate : ''
        const rawFailureMsg = (
          matchedSiteErr ||
          matchedInlineErr ||
          matchedAlert ||
          matchedHint ||
          matchedVerifyErr ||
          ''
        ).trim()
        const failureMsg = formatSiteError(rawFailureMsg)
        if (failureMsg) {
          this.loginCredRetries++
          this.lastLoginFailureReason = failureMsg
          if (this.loginCredRetries < 2) {
            this.loginState = 'unknown'
            pendingNotes.push(
              `Login failed — Website error: "${this.lastLoginFailureReason}". Re-prompting the user for valid login credentials on the next turn.`
            )
          } else {
            this.loginState = 'failed'
            return 'auth_lost'
          }
        }
      }
    }

    if (
      flags.attemptedOtpSubmitInTurn &&
      this.otpState === 'ready' &&
      isOtpPromptVisible(post).visible &&
      this.otpRetries < 2
    ) {
      const otpErrRe = /\b(invalid|incorrect|expired|wrong|mismatch|failed)\b/i
      const matchedOtpSiteErr = (siteErrors ?? []).find((e) => otpErrRe.test(e))
      const matchedOtpAlert = post.alerts.find((a) => otpErrRe.test(a))
      const matchedOtpInline = post.elements
        .map((e) => e.inlineError || e.constraints?.validationMessage || '')
        .find((m) => Boolean(m && otpErrRe.test(m)))
      const otpErrMsg = formatSiteError(
        (matchedOtpSiteErr || matchedOtpAlert || matchedOtpInline || '').trim()
      )
      if (otpErrMsg) {
        this.otpRetries++
        this.otpState = 'idle'
        this.lastOtpFailureReason = otpErrMsg
        pendingNotes.push(
          `OTP verification failed — Website error: "${this.lastOtpFailureReason}". Re-prompting the user for a fresh verification code on the next turn.`
        )
      }
    } else if (
      flags.attemptedOtpSubmitInTurn &&
      !isOtpPromptVisible(post).visible &&
      !isLoginPromptVisible(post) &&
      (verify.verdict === 'met' || post.pathname !== obs.pathname)
    ) {
      memory.creditLoginStep(stepId)
      this.loginState = 'verified'
      this.loggedOutInRun = false
      if (this.userSelectedCredentials) {
        this.hasCompletedLiveLogin = true
      }
      await this.opts.hooks.onLoginVerified?.()
    }

    return 'ok'
  }
}
