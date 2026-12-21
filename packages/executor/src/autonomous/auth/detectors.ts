// Stateless detectors for login, registration, OTP, change-password screens, and website auth errors.
// Edit this file when tuning auth screen heuristics, error regexes, or site-error formatting.
import type { CredentialFieldKind } from '@testing-agent/shared'
import type { Observation } from '../observe'

// --- Constants ---

export const DUPLICATE_EMAIL_ERROR_RE =
  /(?:e-?mail(?:\s+address)?|account|user)[^.!?;\n*]{0,45}\balready\s*(?:registered|exists?|in\s*use|taken|been\s+taken)\b|\balready\s*(?:registered|exists?|in\s*use|taken)[^.!?;\n*]{0,35}\b(?:e-?mail(?:\s+address)?|account|user)\b|\bthis\s+e-?mail(?:\s+address)?\s+is\s+already\s+(?:registered|in\s+use|taken)\b|\bduplicate\s+e-?mail\b/i

export const INVALID_EMAIL_ERROR_RE =
  /(?:e-?mail(?:\s+address)?)[^.!?;\n]{0,30}\b(?:invalid|not\s+valid|malformed|format)\b|\b(?:invalid|enter\s+a\s+valid)\s+e-?mail\b/i

export const PASSWORD_POLICY_ERROR_RE =
  /(?:password|passcode|pwd).*(?:minimum|min|at\s+least|must\s+(?:\d+|have|contain|be|include)|too\s+short|weak|character|uppercase|lowercase|number|digit|special|symbol|only\s+[^.!?\n]*(?:hyphen|underscore|alphanumeric|letters?\s+and\s+numbers?)|not\s+allowed|match|invalid)|(?:minimum(?:\s+of)?|at\s+least)\s+\d+\s+char/i

const EXPLICIT_PASSWORD_TERM_RE = /\b(?:passwords?|passcodes?|pwd)\b/i

const EXPLICIT_PASSWORD_POLICY_RE =
  /\b(?:passwords?|passcodes?|pwd)\b.*(?:minimum|min|at\s+least|must\s+(?:\d+|have|contain|be|include)|too\s+short|weak|character|uppercase|lowercase|number|digit|special|symbol|only\s+[^.!?\n]*(?:hyphen|underscore|alphanumeric|letters?\s+and\s+numbers?)|not\s+allowed|match|invalid)|(?:weak|too\s+short|invalid)\s+(?:passwords?|passcodes?|pwd)\b/i

const GENERIC_MIN_LENGTH_ERROR_RE = /(?:minimum(?:\s+of)?|at\s+least)\s+\d+\s+char/i

const PASSWORD_CHAR_POLICY_RE =
  /(?:only\s+[^.!?\n]*(?:hyphen|underscore|alphanumeric|letters?\s+and\s+numbers?)|(?:special\s+char(?:acter)?s?|symbols?)\s+(?:are\s+|is\s+)?not\s+allowed|space\s+not\s+allowed)/i

const NON_PASSWORD_FIELD_RE =
  /\b(?:description|about\s+me|bio|summary|comments?|messages?|address(?:es)?|titles?|user\s*name|username|names?|phone|mobile|pin(?:\s*code)?|zip(?:\s*code)?|company|experience|resume|files?)\b/i

export interface PasswordRejectionContext {
  hasVisiblePasswordInput: boolean
  interactedWithPasswordField?: boolean
  /** True when the candidate string came from a non-password control's inline/native validation error. */
  fromNonPasswordElement?: boolean
  /** True once a registration submit/progression action has been attempted on the form. */
  attemptedRegSubmit?: boolean
}

const STATIC_AUTH_SWITCH_PROMPT_RE =
  /(?:^|[^a-z])already\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*\?|\balready\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*[:\-–—|]?\s*(?:sign\s*in|log\s*in|login)\b/i

const FORM_FIELD_LABEL_TOKEN_RE =
  /\b(?:company(?:\s*\/\s*business)?\s*name|business\s*name|first\s*name|last\s*name|full\s*name|user\s*name|username|e-?mail(?:\s+address)?|phone(?:\s+number)?|mobile(?:\s+number)?|password|confirm\s+password)\b/gi

const VISIBLE_FIELD_VALIDATION_RE =
  /(?:must\s+(?:have|be|contain|include)|minimum|at\s+least|is\s+required|invalid|already\s+(?:registered|exists|in\s*use|taken)|not\s+(?:be\s+)?less\s+than|too\s+short|do(?:es)?\s+not\s+match)/i

export const NON_AUTH_PATH_RE =
  /account[-_]?setting|myaccount|settings?|profile|change[-_]?password|update[-_]?password/i

export const EXPLICIT_LOGIN_ROUTE_RE = /\/(log[-_]?in|sign[-_]?in|auth\/log[-_]?in)(?:\/|$|\?)/i

export const EXPLICIT_REG_ROUTE_RE =
  /\/(register|registration|sign[-_]?up|create[-_]?account)(?:\/|$|\?)/i

const PHONE_ONLY_LABEL_RE =
  /\b(phone|mobile|tel(?:ephone)?|contact\s*(?:no|num|number)|whatsapp)\b/i

const USERNAME_OR_EMAIL_LABEL_RE =
  /\b(e-?mail|user\s*name|username|user\s*id|login(?:\s*id)?)\b/i

const NON_AUTH_NAME_LABEL_RE =
  /\b(company|business|organization|org|first|last|middle|full|contact|your|display|nick)\s*name\b/i

const SIGNUP_HEADING_OR_CTA_RE =
  /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+|a\s+)?(?:individual\s+|business\s+|new\s+)?account|join(?:\s+us|\s+as\b|\s+now)?|complete\s+registration)\b/i

const FIELD_VALIDATION_ERR_RE =
  /\b(field\s+must\s+(?:contain|be|have)|must\s+contain\s+only\s+(?:numbers|digits|letters|alpha)|numbers?\s+only|only\s+numbers|digits?\s+only|(?:this\s+)?field\s+is\s+required|is\s+required|please\s+(?:enter|fill|provide|select|check|fix|correct)|invalid\s+(?:phone|mobile|tel|number|email|format|url|date|zip|postal|gst|pan|tax|name|input|value)|already\s+(?:registered|exists|in\s*use|taken)|too\s+(?:short|long)|at\s+least\s+\d+\s+char|minimum\s+(?:of\s+)?\d+|maximum\s+(?:of\s+)?\d+|do(?:es)?\s+not\s+match|must\s+match)\b/i

const SESSION_OR_CREDENTIAL_FAILURE_RE =
  /\b(session\s+(?:expired|timed?\s*out|invalid)|token\s+expired|unauthorized|unauthenticated|wrong\s+password|incorrect\s+password|invalid\s+(?:login\s+)?credentials|invalid\s+username\s+or\s+password|authentication\s+failed|please\s+log\s*in\s+again)\b/i

// --- Helpers ---

/** Returns true if an `ObservedElement` is a password widget or password-labeled textbox. */
export function isPasswordInputElement(e: Observation['elements'][number]): boolean {
  return e.widget === 'password' || (e.role === 'textbox' && /\b(password|passcode)\b/i.test(e.name || ''))
}

/** Returns true when an observed element is a phone/mobile/telephone input (and not an email/login field). */
export function isPhoneOnlyInputElement(e: Observation['elements'][number]): boolean {
  if (e.widget === 'email' || isPasswordInputElement(e)) return false
  const name = e.name || ''
  return PHONE_ONLY_LABEL_RE.test(name) && !USERNAME_OR_EMAIL_LABEL_RE.test(name)
}

/** Returns true when `text` is a static signup-to-login switch prompt (e.g. "Already registered? Sign In"). */
export function isStaticAuthSwitchPrompt(text: string): boolean {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return false
  return STATIC_AUTH_SWITCH_PROMPT_RE.test(cleaned)
}

/** Returns true when `text` looks like concatenated form labels/fields rather than a focused error message. */
export function looksLikeFormDump(text: string): boolean {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return false
  if ((cleaned.match(/\*/g) || []).length >= 2) return true
  const matchedLabels = new Set(
    (cleaned.match(FORM_FIELD_LABEL_TOKEN_RE) || []).map((m) =>
      m.toLowerCase().replace(/\s+/g, ' ')
    )
  )
  if (matchedLabels.size >= 3) return true
  if (
    matchedLabels.size === 2 &&
    /\b(sign\s*up|create\s+(?:your\s+|an?\s+)?(?:business\s+|new\s+)?account|join)\b/i.test(cleaned) &&
    !/\b(must\s+match|do(?:es)?\s+not\s+match|invalid|already\s+(?:registered|exists?|in\s*use|taken)|is\s+required|are\s+required)\b/i.test(
      cleaned
    )
  ) {
    return true
  }
  return false
}

/** Returns true when an error message represents a form field validation error rather than an auth/session failure. */
export function isFormFieldValidationError(message: string): boolean {
  const text = String(message || '').trim()
  if (!text) return false
  if (SESSION_OR_CREDENTIAL_FAILURE_RE.test(text)) return false
  return FIELD_VALIDATION_ERR_RE.test(text)
}

/** Returns true when at least one visible, enabled password input is present in the observation. */
export function hasVisiblePasswordInput(obs: Observation): boolean {
  return obs.elements.some((e) => e.state?.enabled !== false && isPasswordInputElement(e))
}

/** Returns true only when `message` represents a password-policy rejection in an active password context. */
export function isPasswordPolicyRejection(
  message: string,
  context: PasswordRejectionContext
): boolean {
  const text = String(message || '').trim()
  if (!text) return false

  // Never classify as password rejection without a visible password input or password interaction
  const hasVisiblePassword = Boolean(context.hasVisiblePasswordInput)
  const interactedWithPassword = Boolean(context.interactedWithPasswordField)
  if (!hasVisiblePassword && !interactedWithPassword) {
    return false
  }

  const mentionsPassword = EXPLICIT_PASSWORD_TERM_RE.test(text)

  // Reject errors naming non-password fields (or bound to a non-password input) unless password is also named
  if (!mentionsPassword && (context.fromNonPasswordElement || NON_PASSWORD_FIELD_RE.test(text))) {
    return false
  }

  if (
    mentionsPassword &&
    (EXPLICIT_PASSWORD_POLICY_RE.test(text) || GENERIC_MIN_LENGTH_ERROR_RE.test(text))
  ) {
    return true
  }

  // Generic length or char-restriction errors require an active visible password input on screen
  if (GENERIC_MIN_LENGTH_ERROR_RE.test(text) || (!context.fromNonPasswordElement && PASSWORD_CHAR_POLICY_RE.test(text))) {
    return hasVisiblePassword
  }

  return false
}

/** Cleans raw website error text (strips symbols/quotes, normalizes case, clamps to 160 chars). */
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
  } else if (
    /^[a-z]/.test(cleaned) &&
    !/^https?:\/\//i.test(cleaned) &&
    !/^\S+@\S+\.\S+$/.test(cleaned)
  ) {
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

/** Generates a unique disposable `@example.com` email address for fallback registration runs. */
export function generateDummyRegEmail(): string {
  return `qa.reg.${Date.now().toString(36).slice(-4)}${Math.floor(100 + Math.random() * 900)}@example.com`
}

/** Infers a default saved-credential role name (`Employer`, `Admin`, or `User`) from goal, URL, and title. */
export function inferRegistrationRoleName(goal: string, url: string, title: string): string {
  const blob = `${goal} ${url} ${title}`
  if (/\b(employer|recruiter)\b/i.test(blob)) return 'Employer'
  if (/\b(admin|administrator)\b/i.test(blob)) return 'Admin'
  return 'User'
}

// --- Error Detectors ---

interface CredentialErrorCandidate {
  text: string
  fromNonPasswordElement: boolean
}

/** Collects site, inline, alert, hint, dialog, and body-text candidates for registration error matching. */
function collectRegistrationErrorCandidates(
  obs: Observation,
  siteErrors: string[] | undefined,
  pwdContext: PasswordRejectionContext
): CredentialErrorCandidate[] {
  const candidates: CredentialErrorCandidate[] = []
  const pushCandidate = (text: string, fromNonPasswordElement: boolean) => {
    const trimmed = text.trim()
    if (!trimmed || isStaticAuthSwitchPrompt(trimmed) || looksLikeFormDump(trimmed)) return
    candidates.push({ text: trimmed, fromNonPasswordElement })
  }
  const pushPageLevel = (items?: string[]) => {
    if (!items?.length) return
    for (const text of items) {
      if (text) pushCandidate(text, false)
    }
  }

  pushPageLevel(siteErrors)
  pushPageLevel(obs.errors)
  for (const e of obs.elements) {
    const nonPwdControl = !isPasswordInputElement(e)
    if (e.inlineError) {
      pushCandidate(e.inlineError, nonPwdControl)
    }
    if (e.constraints?.validationMessage) {
      pushCandidate(e.constraints.validationMessage, nonPwdControl)
    }
    if (e.role === 'alert' && e.name) {
      pushCandidate(e.name, false)
    }
  }
  pushPageLevel(obs.alerts)
  pushPageLevel(obs.visibleValidationHints)
  pushPageLevel(obs.telemetry?.dialogMessages)

  for (const e of obs.elements) {
    if (e.name && (isPasswordInputElement(e) || e.widget === 'email' || e.role === 'textbox')) {
      pushCandidate(e.name, !isPasswordInputElement(e))
    }
  }

  if (obs.bodyTextSample) {
    const segments = obs.bodyTextSample.split(/[\r\n]+|(?<=[.!?])\s+/)
    for (const seg of segments) {
      const trimmed = seg.trim()
      if (!trimmed) continue
      if (DUPLICATE_EMAIL_ERROR_RE.test(trimmed)) {
        if (trimmed.length > 160) {
          // Extract only the focused duplicate-email clause instead of falling back to a collapsed modal dump
          const subMatch = trimmed.match(
            /(?:this\s+e-?mail(?:\s+address)?|an?\s+(?:account|user)\s+with\s+(?:this\s+)?e-?mail(?:\s+address)?|(?:the\s+)?(?:e-?mail(?:\s+address)?|account|user)|duplicate\s+e-?mail)[^.!?\n*]{0,45}?(?:already\s*(?:registered|exists?|in\s*use|taken|been\s+taken)|duplicate\s+e-?mail)[^.!?\n*]{0,60}/i
          )
          if (subMatch) pushCandidate(subMatch[0], false)
        } else {
          pushCandidate(trimmed, false)
        }
      } else if (trimmed.length <= 160 && isPasswordPolicyRejection(trimmed, pwdContext)) {
        pushCandidate(trimmed, false)
      }
    }
  }

  return candidates
}

/** Scans an observation and optional site errors for registration email or password-policy errors. */
export function detectRegistrationCredentialError(
  obs: Observation,
  siteErrors?: string[],
  context?: Partial<PasswordRejectionContext>
): { field: 'email' | 'password'; error: string } | null {
  const pwdContext: PasswordRejectionContext = {
    hasVisiblePasswordInput: context?.hasVisiblePasswordInput ?? hasVisiblePasswordInput(obs),
    interactedWithPasswordField: Boolean(context?.interactedWithPasswordField),
  }
  const candidates = collectRegistrationErrorCandidates(obs, siteErrors, pwdContext)

  for (const candidate of candidates) {
    if (DUPLICATE_EMAIL_ERROR_RE.test(candidate.text) || INVALID_EMAIL_ERROR_RE.test(candidate.text)) {
      const formatted = formatSiteError(candidate.text)
      if (formatted) return { field: 'email', error: formatted }
    }
  }
  for (const candidate of candidates) {
    if (
      isPasswordPolicyRejection(candidate.text, {
        ...pwdContext,
        fromNonPasswordElement: candidate.fromNonPasswordElement,
      })
    ) {
      const formatted = formatSiteError(candidate.text)
      if (formatted) return { field: 'password', error: formatted }
    }
  }
  return null
}

/** Extracts the most relevant visible field validation or alert error message from an observation. */
export function extractVisibleFieldValidationError(
  obs: Observation,
  siteErrors?: string[]
): string | null {
  const directCandidates: string[] = []
  if (siteErrors?.length) directCandidates.push(...siteErrors)
  if (obs.errors?.length) directCandidates.push(...obs.errors)
  for (const e of obs.elements) {
    if (e.inlineError) directCandidates.push(e.inlineError)
    if (e.constraints?.validationMessage) directCandidates.push(e.constraints.validationMessage)
    if (e.role === 'alert' && e.name) directCandidates.push(e.name)
  }
  directCandidates.push(...obs.alerts)
  if (obs.visibleValidationHints?.length) directCandidates.push(...obs.visibleValidationHints)
  if (obs.telemetry?.dialogMessages?.length) directCandidates.push(...obs.telemetry.dialogMessages)

  for (const c of directCandidates) {
    if (!c || isStaticAuthSwitchPrompt(c) || looksLikeFormDump(c)) continue
    const formatted = formatSiteError(c)
    if (formatted && VISIBLE_FIELD_VALIDATION_RE.test(formatted)) return formatted
  }
  for (const e of obs.elements) {
    if (
      e.name &&
      !isStaticAuthSwitchPrompt(e.name) &&
      !looksLikeFormDump(e.name) &&
      (isPasswordInputElement(e) || e.widget === 'email' || e.role === 'textbox') &&
      VISIBLE_FIELD_VALIDATION_RE.test(e.name)
    ) {
      const formatted = formatSiteError(e.name)
      if (formatted) return formatted
    }
  }
  for (const c of directCandidates) {
    if (!c || isStaticAuthSwitchPrompt(c) || looksLikeFormDump(c)) continue
    const formatted = formatSiteError(c)
    if (formatted) return formatted
  }
  return null
}

/** Returns the formatted registration email error when `detectRegistrationCredentialError` matches `email`. */
export function detectDuplicateRegistrationEmailError(
  obs: Observation,
  siteErrors?: string[]
): string | null {
  const detected = detectRegistrationCredentialError(obs, siteErrors)
  return detected?.field === 'email' ? detected.error : null
}

/** Extracts a formatted auth failure message shown after a post-registration login verification attempt. */
export function extractPostRegLoginFailureError(post: Observation, siteErrors?: string[]): string {
  const authErrRe =
    /\b(invalid|incorrect|wrong|not\s+registered|not\s+found|failed|denied|unauthorized|credentials)\b/i
  const matchedSiteErr = (siteErrors ?? []).find((e) => authErrRe.test(e)) || (siteErrors ?? [])[0]
  const matchedInlineErr = post.elements
    .map((e) => e.inlineError || e.constraints?.validationMessage || '')
    .find((m) => Boolean(m && authErrRe.test(m)))
  const matchedAlert = post.alerts.find((a) => authErrRe.test(a))
  const matchedHint = ([...(post.errors ?? []), ...(post.visibleValidationHints ?? [])]).find((h) =>
    authErrRe.test(h)
  )
  return formatSiteError(
    (matchedSiteErr || matchedInlineErr || matchedAlert || matchedHint || '').trim()
  )
}

/** Extracts a formatted login failure message from post-step observation, site errors, or verifier detail. */
export function extractLoginFailureError(
  post: Observation,
  verifyDetail: string | undefined,
  siteErrors?: string[]
): string {
  const authErrRe =
    /\b(invalid|incorrect|wrong|not\s+registered|not\s+found|unverified|activate|failed|denied|unauthorized|credentials)\b/i
  const isAuthCandidate = (msg: string) =>
    Boolean(msg && authErrRe.test(msg) && !isFormFieldValidationError(msg))

  const matchedSiteErr = (siteErrors ?? []).find(isAuthCandidate) || ''
  const matchedInlineErr = post.elements
    .map((e) => e.inlineError || e.constraints?.validationMessage || '')
    .find(isAuthCandidate)
  const matchedAlert = post.alerts.find(isAuthCandidate)
  const matchedHint = ([...(post.errors ?? []), ...(post.visibleValidationHints ?? [])]).find(
    isAuthCandidate
  )
  const rawVerifyDetail = verifyDetail || ''
  const unwrappedVerifyMatch = rawVerifyDetail.match(/^Website error:\s*"([^"]+)"/i)
  const verifyCandidate = unwrappedVerifyMatch ? unwrappedVerifyMatch[1] : rawVerifyDetail
  const matchedVerifyErr = isAuthCandidate(verifyCandidate) ? verifyCandidate : ''
  const rawFailureMsg = (
    matchedSiteErr ||
    matchedInlineErr ||
    matchedAlert ||
    matchedHint ||
    matchedVerifyErr ||
    ''
  ).trim()
  return formatSiteError(rawFailureMsg)
}

/** Extracts a formatted OTP verification error message from post-step alerts, inline errors, or site errors. */
export function extractOtpFailureError(post: Observation, siteErrors?: string[]): string {
  const otpErrRe = /\b(invalid|incorrect|expired|wrong|mismatch|failed)\b/i
  const matchedOtpSiteErr = (siteErrors ?? []).find((e) => otpErrRe.test(e))
  const matchedOtpAlert = post.alerts.find((a) => otpErrRe.test(a))
  const matchedOtpInline = post.elements
    .map((e) => e.inlineError || e.constraints?.validationMessage || '')
    .find((m) => Boolean(m && otpErrRe.test(m)))
  return formatSiteError((matchedOtpSiteErr || matchedOtpAlert || matchedOtpInline || '').trim())
}

// --- Screen & Form Detectors ---

/** Returns true if a visible non-input logout/sign-out control is present on the page. */
export function hasVisibleLogoutControl(obs: Observation): boolean {
  return obs.elements.some(
    (e) =>
      e.role !== 'textbox' &&
      e.widget !== 'search' &&
      /\b(log\s*out|sign\s*out)\b/i.test(e.name || '')
  )
}

/** Returns true when visible password inputs belong to a "Change/Update Password" settings form rather than login/signup. */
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
  const hasChangePwdHeading = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].some(
    (h) => /\b(change|update)\s+password\b/i.test(h)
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

// Resolves the element scope for the currently active auth/signup form (prioritizing open input modals).
function resolveActiveAuthScopeElements(obs: Observation): Observation['elements'] {
  if (obs.dialogs.length === 0) return obs.elements
  const dialogEls = obs.elements.filter((e) => e.inDialog)
  const dialogHasInputs = dialogEls.some(
    (e) => isPasswordInputElement(e) || e.widget === 'email' || e.role === 'textbox'
  )
  return dialogHasInputs ? dialogEls : obs.elements
}

/** Detects which credential fields (`username`, `password`, or both) are visible on the active auth/signup form. */
export function detectRequiredCredentialFields(obs: Observation): CredentialFieldKind[] {
  const scopeEls = resolveActiveAuthScopeElements(obs)
  if (isChangePasswordFormVisible(obs, scopeEls)) {
    return ['username', 'password']
  }

  const hasPasswordField = scopeEls.some(
    (e) => e.state?.enabled !== false && isPasswordInputElement(e)
  )
  const hasUsernameField = scopeEls.some((e) => {
    if (e.state?.enabled === false) return false
    if (e.region === 'footer' || e.widget === 'search' || isPasswordInputElement(e)) return false
    const name = e.name || ''
    if (/\b(search|find|query|city|location|keyword|newsletter|subscribe)\b/i.test(name)) {
      return false
    }
    if (e.widget === 'email') return true
    if (e.role !== 'textbox') return false
    if (isPhoneOnlyInputElement(e)) return false
    if (NON_AUTH_NAME_LABEL_RE.test(name) && !USERNAME_OR_EMAIL_LABEL_RE.test(name)) return false
    return USERNAME_OR_EMAIL_LABEL_RE.test(name)
  })

  if (hasUsernameField && hasPasswordField) return ['username', 'password']
  if (hasUsernameField && !hasPasswordField) return ['username']
  if (!hasUsernameField && hasPasswordField) return ['password']
  return ['username', 'password']
}

/** Identifies which credential fields (`email`, `password`, or both) are currently visible on a login screen. */
export function detectRequestedLoginFields(obs: Observation): Array<'email' | 'password'> {
  return detectRequiredCredentialFields(obs).map((f) => (f === 'username' ? 'email' : 'password'))
}

/** Returns true when an open foreground dialog itself is a single-step or two-step login form (not signup/change-password). */
export function isActiveLoginDialog(obs: Observation): boolean {
  if (obs.dialogs.length === 0) return false
  const dialogEls = obs.elements.filter((e) => e.inDialog)
  if (dialogEls.length === 0) return false
  if (isChangePasswordFormVisible(obs, dialogEls)) return false

  const dialogPwdEls = dialogEls.filter(isPasswordInputElement)
  if (dialogPwdEls.length >= 2) return false
  if (dialogEls.some((e) => /\bconfirm\s*password\b/i.test(e.name || ''))) return false

  const hasDialogSignupSubmit = dialogEls.some(
    (e) =>
      (e.role === 'button' || e.role === 'submit') &&
      !/\b(already\s+have|don'?t\s+have|edit|back|cancel|close|google|facebook|apple|github|microsoft|linkedin)\b/i.test(
        e.name || ''
      ) &&
      SIGNUP_HEADING_OR_CTA_RE.test(e.name || '')
  )
  const hasDialogLoginSubmit = dialogEls.some(
    (e) =>
      (e.role === 'button' || e.role === 'submit') &&
      /\b(log\s*in|sign\s*in|login)\b/i.test(e.name || '') &&
      !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
  )
  if (hasDialogSignupSubmit && !hasDialogLoginSubmit) return false

  const hasPureSignupDialogTitle = obs.dialogs.some((d) => {
    const t = d.title || ''
    return (
      !/\b(already\s+have|don'?t\s+have)\b/i.test(t) &&
      SIGNUP_HEADING_OR_CTA_RE.test(t) &&
      !/\b(log\s*in|sign\s*in|login)\b/i.test(t)
    )
  })
  if (hasPureSignupDialogTitle) return false

  const hasLoginDialogTitle = obs.dialogs.some((d) =>
    /\b(log\s*in|sign\s*in|login)\b/i.test(d.title || '')
  )
  if (dialogPwdEls.length === 1) {
    return hasLoginDialogTitle || hasDialogLoginSubmit
  }

  const hasDialogIdentifier = dialogEls.some(
    (e) =>
      e.widget !== 'search' &&
      !/\b(search|find|query|city|location|keyword|newsletter|subscribe)\b/i.test(e.name || '') &&
      (e.widget === 'email' ||
        (e.role === 'textbox' &&
          /\b(email|e-mail|user\s*name|phone|login|account)\b/i.test(e.name || '')))
  )
  const hasDialogStepOneBtn = dialogEls.some(
    (e) =>
      ['button', 'submit', 'link', 'div', 'span'].includes(e.role) &&
      /^\s*(continue|next|sign\s*in|log\s*in|login)\s*$/i.test(e.name || '') &&
      !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
  )
  return hasLoginDialogTitle && hasDialogIdentifier && hasDialogStepOneBtn
}

/** Returns true when a Sign Up / Registration form or modal is actively displayed. */
export function isSignupOrRegistrationFormActive(obs: Observation): boolean {
  if (isActiveLoginDialog(obs)) return false
  if (isRegistrationPromptVisible(obs)) return true
  const pathname = obs.pathname || ''
  if (EXPLICIT_REG_ROUTE_RE.test(pathname) || /regist|sign[-_]?up|create[-_]?account/i.test(pathname)) {
    return true
  }
  const headingBlob = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings]
    .filter((h) => !/\b(already\s+have|don'?t\s+have)\b/i.test(h))
    .join(' ')
  const scopeEls = resolveActiveAuthScopeElements(obs)
  const hasFormInputs = scopeEls.some(
    (e) =>
      e.region !== 'footer' &&
      e.widget !== 'search' &&
      (e.widget === 'email' || isPasswordInputElement(e) || e.role === 'textbox')
  )
  if (!hasFormInputs) return false
  if (SIGNUP_HEADING_OR_CTA_RE.test(headingBlob)) return true

  return scopeEls.some(
    (e) =>
      e.region !== 'header' &&
      e.region !== 'footer' &&
      (e.role === 'button' || e.role === 'submit') &&
      !/\b(already\s+have|don'?t\s+have|edit|back|cancel|close|google|facebook|apple|github|microsoft|linkedin)\b/i.test(
        e.name || ''
      ) &&
      SIGNUP_HEADING_OR_CTA_RE.test(e.name || '')
  )
}

/** Returns true if a single-step or two-step login screen or modal is currently displayed. */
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
  const hasExplicitRegHeading = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings].some((h) =>
    !/\b(already\s+have|don'?t\s+have)\b/i.test(h) && SIGNUP_HEADING_OR_CTA_RE.test(h)
  )
  const hasLoginModal = obs.dialogs.some(
    (d) => /\b(log\s*in|sign\s*in)\b/i.test(d.title || '') && !hasExplicitRegHeading
  )
  const pathname = obs.pathname || ''
  if (NON_AUTH_PATH_RE.test(pathname) && !EXPLICIT_LOGIN_ROUTE_RE.test(pathname) && !hasLoginModal) {
    return false
  }
  if (hasVisibleLogoutControl(obs) && !EXPLICIT_LOGIN_ROUTE_RE.test(pathname)) {
    return false
  }
  if (isActiveLoginDialog(obs)) {
    return true
  }
  if (isChangePasswordFormVisible(obs, scopeEls)) {
    return false
  }
  const isRegRoute = /regist|sign[-_]?up|create[-_]?account/i.test(pathname)

  // Two-step login: email/identifier field + Continue/Next CTA inside a login route, modal, or heading context
  if (passwordCount === 0) {
    if ((isRegRoute || hasExplicitRegHeading) && !hasLoginModal) return false
    const hasLoginContext =
      /(login|sign[-_]?in|auth)/i.test(obs.pathname || '') ||
      hasLoginModal ||
      obs.headings.some((h) =>
        /^\s*(sign\s*in|log\s*in|member\s*login|account\s*login)\s*$/i.test(h)
      ) ||
      obs.forms.some((f) => /\b(sign\s*in|log\s*in)\b/i.test(`${f.id || ''} ${f.nextBtn?.name || ''}`)) ||
      scopeEls.some(
        (e) =>
          e.region !== 'header' &&
          e.region !== 'footer' &&
          /\b(forgot\s+password|sign\s*in\s+with\s+google|not\s+registered|join\s+us)\b/i.test(
            e.name || ''
          )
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

/** Returns true if a registration or sign-up form/modal is currently displayed. */
export function isRegistrationPromptVisible(obs: Observation): boolean {
  if (isActiveLoginDialog(obs)) return false
  const dialogEls = obs.dialogs.length > 0 ? obs.elements.filter((e) => e.inDialog) : []
  const dialogHasInputs = dialogEls.some(
    (e) => isPasswordInputElement(e) || e.widget === 'email' || e.role === 'textbox'
  )
  const scopeEls = obs.dialogs.length > 0 && dialogHasInputs ? dialogEls : obs.elements

  const headingBlob = [...obs.dialogs.map((d) => d.title || ''), ...obs.headings]
    .filter((h) => !/\b(already\s+have|don'?t\s+have)\b/i.test(h))
    .join(' ')
  const hasExplicitRegHeading = SIGNUP_HEADING_OR_CTA_RE.test(headingBlob)

  const hasLoginModal = obs.dialogs.some((d) => {
    const t = d.title || ''
    return /\b(log\s*in|sign\s*in)\b/i.test(t) && !SIGNUP_HEADING_OR_CTA_RE.test(t)
  })
  if (hasLoginModal && dialogHasInputs && !hasExplicitRegHeading) return false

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
      (e.role === 'button' ||
        e.role === 'submit' ||
        (e.role === 'link' &&
          (/\bbtn\b/i.test(e.actionHint || '') || /\bpreview|register\b/i.test(e.name || '')))) &&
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

/** Detects whether a visible OTP / 2FA input or split `otp_group` widget is active (ignoring CAPTCHA/ZIP/CVV). */
export function isOtpPromptVisible(obs: Observation): {
  visible: boolean
  length?: number
  hint?: string
} {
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
    const hint = (obs.dialogs[0]?.title || obs.headings[0] || otpGroupEl.name || '')
      .trim()
      .slice(0, 160)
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
