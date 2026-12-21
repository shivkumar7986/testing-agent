// Post-step expectation verification entry point, feedback diffing, and form-submission outcome evaluator.
// Edit this file when adjusting submission verification flow, server-error guards, or final verdict classification.
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { AgentExpect, Finding } from '@testing-agent/shared'
import {
  formatSiteError,
  isStaticAuthSwitchPrompt,
  looksLikeFormDump,
} from './authController'
import { runDetectors } from './detectors'
import { isTransientProgressText, type CapturedFeedbackEvent } from './feedbackCollector'
import type { Observation } from './observe'
import { normalizeOrigin } from './telemetry'
import { evaluateExpectation } from './verify/expectations'
import {
  checkNativeBrowserValidation,
  collectFeedback,
  evaluatePostSubmitNativeValidityGuard,
  extractFailedReqRejection,
  findConfirmed2xxMutatingReqs,
  findHttp200SubmissionRejection,
  findNewUnavailableNotice,
  formatSiteErrors,
  isResetEmptyFieldConstraint,
  matchesNativeValidationExpectation,
  normFeedbackMsg,
} from './verify/feedback'
import {
  ACCOUNT_UNVERIFIED_RE,
  ERROR_FEEDBACK_RE,
  FEATURE_UNAVAILABLE_RE,
  HTTP200_SUBMISSION_REJECTION_RE,
  POSITIVE_FEEDBACK_RE,
  REG_EMAIL_VERIFICATION_RE,
  type PageFeedback,
  type VerifyContext,
  type VerifyOutcome,
} from './verify/types'

export {
  ACCOUNT_UNVERIFIED_RE,
  FEATURE_UNAVAILABLE_RE,
  HTTP200_SUBMISSION_REJECTION_RE,
  collectFeedback,
}
export type { PageFeedback, VerifyContext, VerifyOutcome }

// --- Helpers ---

/** Returns true when a raw error candidate looks like concatenated form labels/required `*` markers rather than an error message. */
function isFormLabelErrorNoise(msg: string): boolean {
  const trimmed = msg.replace(/\s+/g, ' ').trim()
  if (trimmed.length > 220) return true
  if ((trimmed.match(/\*/g) || []).length >= 2) return true
  return isStaticAuthSwitchPrompt(trimmed) || looksLikeFormDump(trimmed)
}

/** Returns true if a failed request (`status === 0` or `>= 400`) is a non-static same-origin request. */
function isSameOriginFailedReq(
  req: { url: string; status: number; sameOrigin?: boolean },
  baseOriginNorm: string
): boolean {
  if (/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(req.url)) return false
  if (req.status !== 0 && req.status < 400) return false
  if (req.sameOrigin !== undefined) return req.sameOrigin
  if (!baseOriginNorm) return true
  const reqOrigin = normalizeOrigin(req.url)
  return !reqOrigin || reqOrigin === baseOriginNorm
}

/** Computes a deterministic 16-char SHA-1 fingerprint for verifier-emitted findings. */
function makeFindingFp(tag: string, pathname: string, msg: string): string {
  return crypto.createHash('sha1').update(`${tag}|${pathname}|${msg.slice(0, 80)}`).digest('hex').slice(0, 16)
}

/** Summarizes observable route, dialog, alert, table, and fingerprint diffs between `pre` and `post`. */
function buildSemanticDiff(pre: Observation, post: Observation): string {
  const parts: string[] = []
  if (post.pathname !== pre.pathname) parts.push(`URL ${pre.pathname} -> ${post.pathname}`)
  if (post.dialogs.length > pre.dialogs.length) {
    parts.push(`opened overlay "${post.dialogs[0]?.title || 'Dialog'}"`)
  } else if (post.dialogs.length < pre.dialogs.length) {
    parts.push('closed overlay')
  }
  if (post.hasFloatingPopup && !pre.hasFloatingPopup) parts.push('popup menu opened')
  const newAlerts = post.alerts.filter((a) => !pre.alerts.includes(a))
  if (newAlerts.length) parts.push(`new alerts: "${newAlerts[0].slice(0, 80)}"`)
  const preRows = pre.tables.map((t) => t.rowCount).join(',')
  const postRows = post.tables.map((t) => t.rowCount).join(',')
  if (preRows !== postRows) parts.push(`table rows ${preRows} -> ${postRows}`)
  if (parts.length === 0 && post.fingerprint !== pre.fingerprint) parts.push('DOM state updated')
  if (parts.length === 0) parts.push('no visible UI change')
  return parts.join('; ')
}

/** Returns the first newly captured danger-toned feedback event, ignoring vanished async-progress flashes and optional predicates. */
function findNewDangerFeedback(
  ctx?: VerifyContext,
  shouldIgnore?: (ev: CapturedFeedbackEvent) => boolean
): CapturedFeedbackEvent | undefined {
  // Defense-in-depth: never reject a step on transient loading/checking flashes that vanished before settle
  const events = (ctx?.capturedFeedback ?? []).filter(
    (ev) => (ev.persisted || !isTransientProgressText(ev.text)) && !shouldIgnore?.(ev)
  )
  return (
    events.find(
      (ev) =>
        ev.tone === 'danger' &&
        (ev.kind === 'floating' || ev.kind === 'alert' || ev.kind === 'dialog')
    ) || events.find((ev) => ev.tone === 'danger' && ev.kind === 'banner')
  )
}

const CONFIRMATION_TEXT_RE =
  /\b(thanks?\s+for|thank\s+you|has\s+been\s+sent|submitted\s+successfully|successfully\s+submitted|message\s+(?:has\s+been\s+)?sent|request\s+received|we(?:'ve|\s+have)\s+received)\b/i
const INLINE_FIELD_HINT_RE =
  /\b(only\s+(?:numeric|digits?|numbers?)|(?:numeric|digits?|numbers?)\s+only|invalid\s+(?:e-?mail|phone|mobile|url|format|number)|(?:please\s+)?enter\s+(?:a\s+)?valid|must\s+be\s+(?:numeric|\d+\s+digits?|at\s+least)|required\s+field|field\s+is\s+required)\b/i
const NUMERIC_HINT_RE =
  /\b(only\s+(?:numeric|digits?|numbers?)|(?:numeric|digits?|numbers?)\s+only|must\s+be\s+(?:numeric|\d+\s+digits?)|valid\s+(?:phone|mobile|number))\b/i
const EMAIL_HINT_RE = /\b(invalid\s+e-?mail|valid\s+e-?mail)\b/i
const URL_HINT_RE = /\b(invalid\s+url|valid\s+url)\b/i
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SERVER_OR_AUTH_DANGER_RE =
  /\b(something\s+went\s+wrong|internal\s+server|server\s+error|failed\s+to|could\s+not|unable\s+to|denied|forbidden|unauthoriz|already\s+(?:exists|registered|taken)|incorrect|wrong\s+password|invalid\s+credentials?|account\s+not\s+verified|blocked|suspended|expired|error\s+occurred)\b/i

/** Returns true when captured feedback contains a success-toned or explicit confirmation/thank-you event. */
function hasPositiveConfirmationEvent(capturedFeedback: CapturedFeedbackEvent[]): boolean {
  return capturedFeedback.some((ev) => {
    if (ev.tone === 'danger' || ev.tone === 'warning') return false
    if (ev.tone === 'success' || ev.kind === 'confirmation') return true
    return CONFIRMATION_TEXT_RE.test(ev.text) && !ERROR_FEEDBACK_RE.test(ev.text)
  })
}

/** Returns true when any filled value in the step already satisfies the format constraint described by `text`. */
function filledValueSatisfiesFormatHint(text: string, filledValues: string[]): boolean {
  if (NUMERIC_HINT_RE.test(text)) {
    const digitLenMatch = text.match(/\b(\d+)\s+digits?\b/i)
    const requiredLen = digitLenMatch ? Number(digitLenMatch[1]) : 0
    return filledValues.some((v) => {
      const cleaned = v.replace(/[\s\-()+]/g, '')
      return /^\d+$/.test(cleaned) && (requiredLen === 0 || cleaned.length === requiredLen)
    })
  }
  if (EMAIL_HINT_RE.test(text)) {
    return filledValues.some((v) => SIMPLE_EMAIL_RE.test(v))
  }
  if (URL_HINT_RE.test(text)) {
    return filledValues.some((v) => /^https?:\/\/\S+\.\S+/i.test(v))
  }
  return false
}

/** Returns true when a transient danger event in a fill+submit batch is overridden by confirmation or a satisfied format fill. */
function isBenignTransientDangerOnSubmit(
  ev: CapturedFeedbackEvent,
  ctx: VerifyContext | undefined,
  hasConfirmedSubmitWithPositive: boolean
): boolean {
  if (ev.persisted) return false
  if (hasConfirmedSubmitWithPositive) return true
  if (SERVER_OR_AUTH_DANGER_RE.test(ev.text) || !INLINE_FIELD_HINT_RE.test(ev.text)) {
    return false
  }
  const filledValues = extractFilledValuesFromSummaries(ctx)
  return filledValues.length > 0 && filledValueSatisfiesFormatHint(ev.text, filledValues)
}

// Extracts filled input values recorded in step action summaries.
function extractFilledValuesFromSummaries(ctx?: VerifyContext): string[] {
  const values: string[] = []
  for (const s of ctx?.actionSummaries ?? []) {
    const withMatch = s.match(/(?:with|to|=)\s+"([^"]+)"/i)
    if (withMatch?.[1]) values.push(withMatch[1].trim())
    const typedMatch = s.match(/\b(?:Typed|Entered)\s+"([^"]+)"/i)
    if (typedMatch?.[1]) values.push(typedMatch[1].trim())
  }
  return values
}

/** Returns true when a non-submit fill step surfaced a field-format hint that is transient, pre-existing, or already satisfied. */
function isBenignFillFieldHint(
  ev: CapturedFeedbackEvent,
  pre: Observation,
  post: Observation,
  ctx?: VerifyContext
): boolean {
  if (SERVER_OR_AUTH_DANGER_RE.test(ev.text)) return false
  if (!INLINE_FIELD_HINT_RE.test(ev.text)) return false
  if (isStaleOrPreNavDangerFeedback(ev, pre, post, false)) return true

  const normEv = normFeedbackMsg(ev.text)
  const postTextNorm = normFeedbackMsg(
    [
      ...(post.errors ?? []),
      ...(post.visibleValidationHints ?? []),
      ...post.alerts,
      ...post.elements.map((e) => e.inlineError || ''),
      post.bodyTextSample || '',
    ].join(' ')
  )
  // Ignore transient floating format tooltips that vanished before settle
  if (!ev.persisted && (!normEv || !postTextNorm.includes(normEv))) return true

  return filledValueSatisfiesFormatHint(ev.text, extractFilledValuesFromSummaries(ctx))
}

/** Returns true when danger feedback matches pre-action static text/hints or a stale pre-redirect hint after a 2xx submit. */
function isStaleOrPreNavDangerFeedback(
  ev: CapturedFeedbackEvent,
  pre: Observation,
  post: Observation,
  hasConfirmed2xx: boolean
): boolean {
  const normEv = normFeedbackMsg(ev.text)
  if (!normEv) return true

  const preNormItems = [
    ...(pre.errors ?? []),
    ...(pre.visibleValidationHints ?? []),
    ...pre.alerts,
    ...pre.elements.map((e) => e.inlineError || ''),
    ...pre.elements.map((e) => e.name || ''),
    ...pre.elements.map((e) => e.constraints?.validationMessage || ''),
    ...pre.telemetry.dialogMessages,
  ]
    .map(normFeedbackMsg)
    .filter(Boolean)
  const preBodyNorm = normFeedbackMsg(pre.bodyTextSample || '')
  const existedInPre =
    preNormItems.some((t) => t === normEv) ||
    (normEv.length >= 6 && preBodyNorm.includes(normEv))
  if (existedInPre) return true

  const urlChanged =
    pre.url.split('#')[0] !== post.url.split('#')[0] ||
    pre.pathname !== post.pathname
  if (!hasConfirmed2xx || !urlChanged || SERVER_OR_AUTH_DANGER_RE.test(ev.text)) {
    return false
  }
  const postBodyNorm = normFeedbackMsg(
    [
      ...(post.errors ?? []),
      ...(post.visibleValidationHints ?? []),
      ...post.alerts,
      post.bodyTextSample || '',
    ].join(' ')
  )
  const existsInPost = normEv.length >= 4 && postBodyNorm.includes(normEv)
  // Do not let a pre-navigation inline field hint override a successful 2xx redirect
  return INLINE_FIELD_HINT_RE.test(ev.text) || (!ev.persisted && !existsInPost)
}

/** Returns true only when the submitted control and pre-action page are both a registration/sign-up form. */
function isRegistrationSignupSubmit(pre: Observation, submitLabel: string): boolean {
  const cleanLabel = submitLabel.trim()
  if (!cleanLabel) return false
  if (/\b(already\s+have|log\s*in|sign\s*in|edit|back|cancel|close)\b/i.test(cleanLabel)) {
    return false
  }
  const isRegSubmitBtn =
    /\b(register|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account|complete\s+registration)\b/i.test(
      cleanLabel
    )
  if (!isRegSubmitBtn) return false

  const isRegRoute = /regist|sign[-_]?up|create[-_]?account/i.test(pre.pathname || '')
  const hasRegDialog = pre.dialogs.some(
    (d) =>
      /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account)\b/i.test(d.title || '') &&
      !/\b(log\s*in|sign\s*in)\b/i.test(d.title || '')
  )
  const hasRegHeading = pre.headings.some(
    (h) =>
      /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account)\b/i.test(h) &&
      !/\b(log\s*in|sign\s*in)\b/i.test(h)
  )
  const hasFormInputs =
    pre.forms.length > 0 ||
    pre.elements.some((e) => e.widget === 'email' || e.widget === 'password')
  return (isRegRoute || hasRegDialog || hasRegHeading) && (hasFormInputs || isRegRoute)
}

/** Finds a newly surfaced account-verification/activation notice after a registration submission. */
async function findNewAccountUnverifiedNotice(
  page: Page,
  pre: Observation,
  post: Observation,
  postFeedback: PageFeedback,
  newErrors: string[],
  capturedFeedback: CapturedFeedbackEvent[]
): Promise<string | null> {
  const preBodyLower = (pre.bodyTextSample || '').toLowerCase()
  const candidates = [
    ...newErrors,
    ...capturedFeedback.map((ev) => ev.text),
    ...postFeedback.statuses,
    ...postFeedback.successes,
    ...post.alerts,
    ...post.telemetry.dialogMessages,
    ...(post.visibleValidationHints ?? []),
  ]
  const directMatch = candidates.find(
    (c) => ACCOUNT_UNVERIFIED_RE.test(c) && !preBodyLower.includes(c.trim().toLowerCase())
  )
  if (directMatch) return directMatch

  const postSegments = (post.bodyTextSample || '')
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && !preBodyLower.includes(s.toLowerCase()))
  const sampleMatch = postSegments.find((s) => ACCOUNT_UNVERIFIED_RE.test(s))
  if (sampleMatch) return sampleMatch

  const liveBody = await page
    .evaluate(() => (document.body?.innerText || '').slice(0, 4000))
    .catch(() => '')
  const liveSegments = liveBody
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && !preBodyLower.includes(s.toLowerCase()))
  return liveSegments.find((s) => ACCOUNT_UNVERIFIED_RE.test(s)) ?? null
}

/** Builds a failing `VerifyOutcome` when a mutating/submit action triggers danger-toned UI feedback. */
function buildDangerFeedbackOutcome(
  dangerEvent: CapturedFeedbackEvent,
  diffSummary: string,
  findings: Finding[],
  hasNewPositiveFeedback: boolean
): VerifyOutcome {
  return {
    verdict: 'not_met',
    detail: `Website feedback (danger): "${dangerEvent.text}"`,
    diffSummary,
    findings,
    submissionVerified: false,
    hasNewPositiveFeedback,
  }
}

/** Builds a failing `VerifyOutcome` and attaches a major functional finding for feature-unavailable notices. */
function buildFeatureUnavailableOutcome(
  label: string,
  noticeText: string,
  postUrl: string,
  postPathname: string,
  stepId: string,
  diffSummary: string,
  findings: Finding[]
): VerifyOutcome {
  const detail = `Feature unavailable after clicking "${label}": "${noticeText}"`
  findings.push({
    id: crypto.randomUUID(),
    category: 'functional',
    severity: 'major',
    title: `Feature unavailable after clicking "${label}"`.slice(0, 160),
    detail,
    source: 'verifier',
    stepId,
    url: postUrl,
    fingerprint: makeFindingFp('feature-unavailable', postPathname, noticeText),
    evidence: {},
  })
  return {
    verdict: 'not_met',
    detail,
    diffSummary,
    findings,
    submissionVerified: false,
    hasNewPositiveFeedback: false,
  }
}

/** Returns an intermediate unclear outcome when a submit/preview click lands on a `preview_confirm` view. */
function buildIntermediatePreviewOutcome(
  label: string,
  diffSummary: string,
  findings: Finding[]
): VerifyOutcome {
  return {
    verdict: 'unclear',
    detail: `Intermediate preview/confirmation view opened after clicking "${label}" — final submission is still required`,
    diffSummary,
    findings,
    submissionVerified: false,
    hasNewPositiveFeedback: false,
    intermediate: true,
  }
}

const PREVIEW_OR_SUBMIT_CLICK_RE =
  /\b(preview|submit|register|sign[\s-]*up|create\s+(?:an?\s+|your\s+)?account|complete(?:\s+registration)?|confirm|finish|next|continue|proceed|save|apply|send)\b/i

const BACK_EDIT_OR_NAV_CTRL_RE =
  /^\s*(?:edit(?:\s+(?:details|profile|info|information))?|go\s+back|back|previous|cancel|close|revise|modify)\s*$/i

/** Returns true when a click targets an Edit, Back, Cancel, or Close navigation control rather than a submit CTA. */
function isBackEditOrNavControl(ctx?: VerifyContext): boolean {
  if (!ctx || ctx.actionType !== 'click') return false
  const summaryLabel = (ctx.actionSummaries ?? [])
    .map((s) => s.match(/^(?:Clicked|Click)\s+"([^"]+)"/i)?.[1] || '')
    .find(Boolean)
  const label = (ctx.submitLabel || summaryLabel || '').trim()
  return Boolean(label && BACK_EDIT_OR_NAV_CTRL_RE.test(label))
}

/** Counts visible editable form controls in an observation. */
function countEditableControls(obs: Observation): number {
  return obs.elements.filter((e) =>
    ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
  ).length
}

/** Only allow preview_confirm outcomes after an actual click/press submit or preview action. */
function isPreviewSubmitClickOrPress(ctx?: VerifyContext): boolean {
  if (!ctx) return false
  if (ctx.actionType !== undefined) {
    if (ctx.actionType !== 'click' && ctx.actionType !== 'press') return false
    if (ctx.isSubmission || ctx.actionType === 'press') return true
    const summaryHit = (ctx.actionSummaries ?? []).some(
      (s) =>
        /\b(?:Clicked|Pressed\s+"Enter"|Submitted)\b/i.test(s) &&
        PREVIEW_OR_SUBMIT_CLICK_RE.test(s)
    )
    return PREVIEW_OR_SUBMIT_CLICK_RE.test(ctx.submitLabel || '') || summaryHit
  }
  if (ctx.actionSummaries && ctx.actionSummaries.length > 0) {
    return ctx.actionSummaries.some(
      (s) =>
        /\b(?:Clicked|Pressed\s+"Enter"|Submitted)\b/i.test(s) &&
        (ctx.isSubmission || PREVIEW_OR_SUBMIT_CLICK_RE.test(s))
    )
  }
  return Boolean(ctx.isSubmission)
}

// --- Main Flow ---


/** Verifies a step's post-action outcome against `AgentExpect`, DOM/HTTP feedback, passive detectors, and submission rules. */
export async function verifyExpectation(
  page: Page,
  expect: AgentExpect,
  pre: Observation,
  post: Observation,
  stepId: string,
  ctx?: VerifyContext
): Promise<VerifyOutcome> {
  const diffSummary = buildSemanticDiff(pre, post)

  if (ctx?.promptResult) {
    return {
      verdict: ctx.promptResult.ok ? 'met' : 'not_met',
      detail: ctx.promptResult.summary,
      diffSummary: ctx.promptResult.ok ? 'interactive prompt completed' : 'interactive prompt cancelled/timed out',
      findings: [],
    }
  }

  const findings = runDetectors(post, stepId)

  if (ctx?.standardChecks && ctx.standardChecks.total > 0) {
    const failed = ctx.standardChecks.failedTitles
    if (failed.length > 0) {
      return {
        verdict: 'not_met',
        detail: `Form standard validation checks failed (${failed.length}/${ctx.standardChecks.total} failed): ${failed
          .slice(0, 2)
          .join('; ')} (defects recorded as findings — mark this form_validation item "failed" [NOT "passed"] citing these defects, then proceed directly to valid form submission; do NOT re-run validation)`,
        diffSummary,
        findings,
      }
    }
    if (ctx.standardChecks.nonSkipped === 0) {
      return {
        verdict: 'unclear',
        detail: `Form standard validation checks were inconclusive (${ctx.standardChecks.total} skipped)`,
        diffSummary,
        findings,
      }
    }
    return {
      verdict: 'met',
      detail: `Form standard validation checks passed (${ctx.standardChecks.total}/${ctx.standardChecks.total})`,
      diffSummary,
      findings,
    }
  }

  if (ctx?.executedActionsCount === 0) {
    return {
      verdict: 'not_met',
      detail: ctx.actionSummaries?.join('; ') || ctx.blockedReasons?.join('; ') || 'No action executed',
      diffSummary,
      findings,
    }
  }

  // --- Feedback & Network Diff ---

  const baseOriginNorm = normalizeOrigin(ctx?.baseOrigin || post.url || pre.url)
  const postFeedback = ctx?.postFeedback ?? (await collectFeedback(page))

  const preObsErrors = pre.errors ?? []
  const preInlineErrors = pre.elements
    .map((e) => e.inlineError || '')
    .filter((s) => s.trim().length > 0)
  const preAlertErrors = pre.alerts.filter(
    (a) =>
      !(POSITIVE_FEEDBACK_RE.test(a) && !ERROR_FEEDBACK_RE.test(a)) &&
      !REG_EMAIL_VERIFICATION_RE.test(a)
  )
  const stripFieldPrefix = (s: string) => s.replace(/^[^:]{2,60}:\s*/, '')
  const preErrorSet = new Set(
    [
      ...(ctx?.preFeedback?.errors ?? []),
      ...preObsErrors,
      ...preAlertErrors,
      ...preInlineErrors,
    ].map(normFeedbackMsg)
  )
  const preErrorBareSet = new Set(
    Array.from(preErrorSet).map((s) => normFeedbackMsg(stripFieldPrefix(s))).filter(Boolean)
  )

  const postObsErrors = post.errors ?? []
  const postInlineErrors = post.elements
    .map((e) => e.inlineError || '')
    .filter((s) => s.trim().length > 0)
  const postAlertErrors = post.alerts.filter(
    (a) =>
      ERROR_FEEDBACK_RE.test(a) &&
      !(POSITIVE_FEEDBACK_RE.test(a) && !ERROR_FEEDBACK_RE.test(a)) &&
      !REG_EMAIL_VERIFICATION_RE.test(a)
  )
  const postErrors: string[] = []
  const seenPostErrNorm = new Set<string>()
  const seenPostErrBare = new Set<string>()
  for (const e of [
    ...postObsErrors,
    ...postFeedback.errors,
    ...postInlineErrors,
    ...postAlertErrors,
  ]) {
    if (isFormLabelErrorNoise(e)) continue
    const n = normFeedbackMsg(e)
    if (!n || seenPostErrNorm.has(n)) continue
    const bare = normFeedbackMsg(stripFieldPrefix(e))
    // Skip bare duplicate when a field-labeled error with the identical message was already added
    if (bare && bare === n && seenPostErrBare.has(bare)) continue
    seenPostErrNorm.add(n)
    if (bare) seenPostErrBare.add(bare)
    postErrors.push(e)
  }
  const isNewErrCandidate = (e: string): boolean => {
    const n = normFeedbackMsg(e)
    if (!n || preErrorSet.has(n)) return false
    const bare = normFeedbackMsg(stripFieldPrefix(e))
    return !(bare && bare !== n && preErrorSet.has(bare)) && !(bare && bare === n && preErrorBareSet.has(bare))
  }
  const newErrors = postErrors.filter(isNewErrCandidate)
  const newObsErrors = postObsErrors.filter(isNewErrCandidate)
  const useFullErrorBudget = newObsErrors.length > 0 || newErrors.length > 1
  const formattedNewError =
    newErrors.length > 0
      ? formatSiteErrors(newErrors, useFullErrorBudget ? 6 : 2, useFullErrorBudget ? 520 : 220)
      : ''

  const capturedFeedback = ctx?.capturedFeedback ?? []
  const dangerFeedback = findNewDangerFeedback(ctx)
  const capturedSuccesses = capturedFeedback
    .filter((ev) => ev.tone === 'success')
    .map((ev) => ev.text)
  const capturedConfirmations = capturedFeedback
    .filter((ev) => ev.kind === 'confirmation' && ev.text.trim().length > 0)
    .map((ev) => ev.text)

  const preAlertSuccesses = pre.alerts.filter(
    (a) => POSITIVE_FEEDBACK_RE.test(a) && !ERROR_FEEDBACK_RE.test(a)
  )
  const preSuccessSet = new Set(
    (ctx?.preFeedback?.successes ?? preAlertSuccesses).map(normFeedbackMsg)
  )
  const postDialogSuccesses = post.telemetry.dialogMessages.filter(
    (m) => POSITIVE_FEEDBACK_RE.test(m) && !ERROR_FEEDBACK_RE.test(m)
  )
  const postSuccesses: string[] = []
  const seenPostSuccNorm = new Set<string>()
  for (const s of [...postFeedback.successes, ...postDialogSuccesses, ...capturedSuccesses]) {
    const n = normFeedbackMsg(s)
    if (!n || seenPostSuccNorm.has(n)) continue
    seenPostSuccNorm.add(n)
    postSuccesses.push(s)
  }
  const newSuccesses = postSuccesses.filter((s) => !preSuccessSet.has(normFeedbackMsg(s)))

  const pageError = newErrors[0] || postErrors[0] || null
  const sameOriginFailedReqs = post.telemetry.failedRequests.filter((r) =>
    isSameOriginFailedReq(r, baseOriginNorm)
  )

  const isRegRoutePre = /regist|sign[-_]?up|create[-_]?account/i.test(pre.pathname || '')
  const isAuthViewPre =
    !isRegRoutePre &&
    (pre.pageType === 'auth' ||
      /(login|sign[-_]?in|auth)/i.test(pre.pathname || '') ||
      pre.dialogs.some((d) => /\b(log\s*in|sign\s*in|login|auth)\b/i.test(d.title || '')) ||
      pre.headings.some((h) => /\b(log\s*in|sign\s*in|login)\b/i.test(h)))

  const evalResult = await evaluateExpectation({
    page,
    expect,
    pre,
    post,
    ctx,
    diffSummary,
    newErrors,
    formattedNewError,
    sameOriginFailedReqs,
    isAuthViewPre,
    postFeedback,
    newSuccesses,
  })
  let { met, detail } = evalResult
  const { nativeValidityCache, openedConfirmOverlayOnRowsChange, routeChangedCleanly } = evalResult

  // --- Form Submission Verification ---

  let emittedSubmissionFinding = false
  let submissionVerified = false
  let submissionVerdictOverride: 'met' | 'not_met' | 'unclear' | null = null

  if (ctx?.isSubmission) {
    const label = ctx.submitLabel || 'Submit'
    const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
    const windowReqs = ctx.windowRequests ?? []
    const sameOriginMutatingReqs = windowReqs.filter(
      (r) => r.sameOrigin && MUTATING_METHODS.has(r.method.toUpperCase())
    )
    const sameOriginMutatingSuccess = sameOriginMutatingReqs.filter(
      (r) => r.status !== null && r.status >= 200 && r.status < 400
    )
    const confirmed2xxMutatingReqs = findConfirmed2xxMutatingReqs(ctx)
    const hasNewSuccessFeedback =
      capturedSuccesses.length > 0 || newSuccesses.length > 0 || capturedConfirmations.length > 0
    const failedSubmissionReqs = ctx.windowRequests
      ? windowReqs
        .filter(
          (r) =>
            r.sameOrigin &&
            (MUTATING_METHODS.has(r.method.toUpperCase()) ||
              r.resourceType === 'xhr' ||
              r.resourceType === 'fetch') &&
            r.status !== null &&
            (r.status === 0 || r.status >= 400) &&
            !(routeChangedCleanly && r.status === 0 && !MUTATING_METHODS.has(r.method.toUpperCase()))
        )
        .map((r) => ({ method: r.method, url: r.url, status: r.status ?? 0 }))
      : sameOriginFailedReqs

    const modalClosed = post.dialogs.length < pre.dialogs.length
    const modalClosedWithPositive = modalClosed && newSuccesses.length > 0

    const isRegSignupSubmit = isRegistrationSignupSubmit(pre, label)
    const hasConfirmed2xx =
      sameOriginMutatingSuccess.length > 0 || confirmed2xxMutatingReqs.length > 0
    const formHiddenOrNavigated = post.forms.length < pre.forms.length || routeChangedCleanly
    const hasConfirmedSubmitWithPositive =
      (hasPositiveConfirmationEvent(capturedFeedback) || newSuccesses.length > 0) &&
      (hasConfirmed2xx || formHiddenOrNavigated)
    // Filter out exempt reg-unverified, stale pre-nav, and transient fill-time hints while preserving persistent danger errors
    const blockingDangerFeedback = findNewDangerFeedback(
      ctx,
      (ev) =>
        (isRegSignupSubmit && ACCOUNT_UNVERIFIED_RE.test(ev.text)) ||
        isStaleOrPreNavDangerFeedback(ev, pre, post, hasConfirmed2xx) ||
        isBenignTransientDangerOnSubmit(ev, ctx, hasConfirmedSubmitWithPositive)
    )
    const hasNonUnverifiedNewError = newErrors.some((err) => !ACCOUNT_UNVERIFIED_RE.test(err))

    if (
      isRegSignupSubmit &&
      !blockingDangerFeedback &&
      failedSubmissionReqs.length === 0 &&
      !hasNonUnverifiedNewError
    ) {
      const rawUnverifiedMatch = await findNewAccountUnverifiedNotice(
        page,
        pre,
        post,
        postFeedback,
        newErrors,
        capturedFeedback
      )
      if (rawUnverifiedMatch) {
        if (ctx.postView?.kind === 'preview_confirm' && isPreviewSubmitClickOrPress(ctx)) {
          return buildIntermediatePreviewOutcome(label, diffSummary, findings)
        }
        const formattedNotice = formatSiteError(rawUnverifiedMatch)
        if (formattedNotice) {
          return {
            verdict: 'met',
            detail: `Registration submitted — account verification required: "${formattedNotice}"`,
            diffSummary,
            findings,
            submissionVerified: true,
            hasNewPositiveFeedback: true,
          }
        }
      }
    }

    const isRegSubmitContext =
      isRegRoutePre ||
      /\/(register|registration|sign[-_]?up|confirm|verify|activate|thank)/i.test(
        post.pathname || ''
      ) ||
      /\b(register|sign\s*up|create\s+account|join)\b/i.test(label)
    const postVisibleText = [
      post.title,
      ...post.headings,
      ...post.alerts,
      ...postFeedback.successes,
      ...postFeedback.statuses,
      ...post.telemetry.dialogMessages,
      post.bodyTextSample || '',
    ].join(' ')
    let hasEmailVerificationMsg = REG_EMAIL_VERIFICATION_RE.test(postVisibleText)
    if (
      !hasEmailVerificationMsg &&
      isRegSubmitContext &&
      failedSubmissionReqs.length === 0 &&
      newErrors.length === 0
    ) {
      const liveBodyText = await page
        .evaluate(() => (document.body?.innerText || '').slice(0, 4000))
        .catch(() => '')
      hasEmailVerificationMsg = REG_EMAIL_VERIFICATION_RE.test(liveBodyText)
    }

    const landedOnLoadedPage =
      routeChangedCleanly && (post.elements.length >= 2 || hasEmailVerificationMsg)
    const regSubmitSucceeded =
      isRegSubmitContext &&
      failedSubmissionReqs.length === 0 &&
      newErrors.length === 0 &&
      (sameOriginMutatingSuccess.length > 0 || routeChangedCleanly)

    if (ctx.stillLoading && !landedOnLoadedPage) {
      const waitedLabel = ctx.waitedMs ? `>${Math.max(1, Math.round(ctx.waitedMs / 1000))}s` : '>10s'
      met = false
      submissionVerdictOverride = 'not_met'
      detail = `Loading screen stayed active after clicking "${label}" (${waitedLabel})`
      emittedSubmissionFinding = true
      findings.push({
        id: crypto.randomUUID(),
        category: 'functional',
        severity: 'major',
        title: `Submission stayed stuck on loading screen after clicking "${label}"`,
        detail,
        source: 'verifier',
        stepId,
        url: post.url,
        fingerprint: makeFindingFp('stuck-loader', post.pathname, label),
        evidence: {},
      })
    } else if (
      blockingDangerFeedback &&
      expect.kind !== 'validation_error' &&
      failedSubmissionReqs.length === 0 &&
      (newErrors.length === 0 ||
        (ACCOUNT_UNVERIFIED_RE.test(blockingDangerFeedback.text) && !hasNonUnverifiedNewError))
    ) {
      // Block optimistic POST 200 / dialog_closes / route-change passes whenever danger feedback appeared
      return buildDangerFeedbackOutcome(
        blockingDangerFeedback,
        diffSummary,
        findings,
        newSuccesses.length > 0
      )
    } else if (failedSubmissionReqs.length > 0 || newErrors.length > 0) {
      const serverErrRe = /\b(something\s+went\s+wrong|internal\s+server\s+error|server\s+error|500)\b/i
      const serverFailedReq =
        failedSubmissionReqs.find((r) => r.status === 0 || r.status >= 500) ||
        sameOriginFailedReqs.find((r) => r.status === 0 || r.status >= 500)
      const validationMsg =
        formattedNewError ||
        (newErrors.length > 0 ? formatSiteErrors(newErrors, 6, 520) : '')
      if (
        expect.kind === 'validation_error' &&
        !serverFailedReq &&
        validationMsg &&
        !serverErrRe.test(validationMsg)
      ) {
        met = true
        submissionVerdictOverride = 'met'
        detail = `Validation feedback shown: "${validationMsg}"`
      } else {
        const errReason = formattedNewError
          ? `Website error: "${formattedNewError}"`
          : `${failedSubmissionReqs[0].method} ${failedSubmissionReqs[0].url} returned HTTP ${failedSubmissionReqs[0].status || 'network failure'}`
        met = false
        submissionVerdictOverride = 'not_met'
        detail = formattedNewError
          ? `Website error: "${formattedNewError}" (after clicking "${label}")`
          : `Submission failed after clicking "${label}": ${errReason}`
        emittedSubmissionFinding = true
        findings.push({
          id: crypto.randomUUID(),
          category: 'functional',
          severity: 'major',
          title: (formattedNewError
            ? `Website error on "${label}": "${formattedNewError}"`
            : `Submission failed after clicking "${label}": ${errReason}`
          ).slice(0, 160),
          detail: errReason,
          source: 'verifier',
          stepId,
          url: post.url,
          fingerprint: makeFindingFp('submit-err', post.pathname, formattedNewError || errReason),
          evidence: {},
        })
      }
    } else if (regSubmitSucceeded && hasEmailVerificationMsg) {
      if (ctx.postView?.kind === 'preview_confirm' && isPreviewSubmitClickOrPress(ctx)) {
        return buildIntermediatePreviewOutcome(label, diffSummary, findings)
      }
      return {
        verdict: 'met',
        detail: 'Registration submitted — email verification required',
        diffSummary,
        findings,
        submissionVerified: true,
        hasNewPositiveFeedback: true,
      }
    } else if (dangerFeedback && expect.kind === 'validation_error') {
      const serverErrRe = /\b(something\s+went\s+wrong|internal\s+server\s+error|server\s+error|500)\b/i
      const serverFailedReq =
        failedSubmissionReqs.find((r) => r.status === 0 || r.status >= 500) ||
        sameOriginFailedReqs.find((r) => r.status === 0 || r.status >= 500)
      if (!serverFailedReq && !serverErrRe.test(dangerFeedback.text)) {
        met = true
        submissionVerdictOverride = 'met'
        detail = `Validation feedback shown (danger): "${dangerFeedback.text}"`
      } else {
        return buildDangerFeedbackOutcome(
          dangerFeedback,
          diffSummary,
          findings,
          newSuccesses.length > 0
        )
      }
    } else {
      // Catch HTTP-200 backend rejections (e.g., duplicate email / bad captcha) before accepting a 2xx submit
      const http200Rejection = await findHttp200SubmissionRejection(
        page,
        pre,
        post,
        postFeedback,
        { allowAccountUnverified: isRegSignupSubmit }
      )
      if (http200Rejection) {
        const serverErrRe = /\b(something\s+went\s+wrong|internal\s+server\s+error|server\s+error|500)\b/i
        const serverFailedReq =
          failedSubmissionReqs.find((r) => r.status === 0 || r.status >= 500) ||
          sameOriginFailedReqs.find((r) => r.status === 0 || r.status >= 500)
        if (
          expect.kind === 'validation_error' &&
          !serverFailedReq &&
          !serverErrRe.test(http200Rejection)
        ) {
          met = true
          submissionVerdictOverride = 'met'
          detail = `Validation feedback shown: "${http200Rejection}"`
        } else {
          met = false
          submissionVerdictOverride = 'not_met'
          submissionVerified = false
          detail = `Website error: "${http200Rejection}"`
        }
      } else if (
        sameOriginMutatingSuccess.length > 0 ||
        (expect.kind !== 'validation_error' &&
          (confirmed2xxMutatingReqs.length > 0 || hasNewSuccessFeedback)) ||
        routeChangedCleanly ||
        modalClosedWithPositive ||
        (ctx.isPostRegLoginVerify &&
          modalClosed &&
          ctx.postView?.unauthTrigger === false &&
          !post.elements.some((e) => e.widget === 'password'))
      ) {
        if (expect.kind === 'validation_error') {
          const confirmedReq = sameOriginMutatingSuccess[0] ?? confirmed2xxMutatingReqs[0]
          const reqLabel = confirmedReq
            ? `${confirmedReq.method} HTTP ${confirmedReq.status}`
            : routeChangedCleanly
              ? `navigated to ${post.pathname}`
              : 'POST HTTP 200'
          return {
            verdict: 'not_met',
            detail: `Form accepted invalid/empty input without validation error (${reqLabel})`,
            diffSummary,
            findings,
            submissionVerified: false,
            hasNewPositiveFeedback: newSuccesses.length > 0,
          }
        }
        const unavailableNotice = await findNewUnavailableNotice(
          page,
          pre,
          post,
          ctx.preFeedback,
          postFeedback
        )
        if (unavailableNotice) {
          return buildFeatureUnavailableOutcome(
            label,
            unavailableNotice,
            post.url,
            post.pathname,
            stepId,
            diffSummary,
            findings
          )
        }

        const submitValidationRe =
          /must\s+(?:have|contain|be)|at\s+least|uppercase|lowercase|invalid|cannot\s+be|required|failed|error/i
        const readObsToasts = (obs: Observation): string[] => {
          const raw = (obs as Observation & { toasts?: unknown }).toasts
          return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string') : []
        }
        const preValidationSet = new Set(
          [
            ...pre.alerts,
            ...pre.elements.map((e) => e.inlineError || ''),
            ...pre.elements.map((e) => e.constraints?.validationMessage || ''),
            ...(pre.visibleValidationHints ?? []),
            ...pre.telemetry.dialogMessages,
            ...(ctx.preFeedback?.errors ?? []),
            ...(ctx.preFeedback?.statuses ?? []),
            ...readObsToasts(pre),
          ]
            .map(normFeedbackMsg)
            .filter(Boolean)
        )
        const hasConfirmedSubmitSignal =
          hasNewSuccessFeedback ||
          sameOriginMutatingSuccess.length > 0 ||
          confirmed2xxMutatingReqs.length > 0
        const postValidationCandidates = [
          ...post.alerts,
          ...post.elements.map((e) => e.inlineError || ''),
          // Ignore empty required-field constraint messages caused by post-submit form resets
          ...post.elements.map((e) =>
            isResetEmptyFieldConstraint(e, pre, ctx, hasConfirmedSubmitSignal)
              ? ''
              : e.constraints?.validationMessage || ''
          ),
          ...(post.visibleValidationHints ?? []),
          ...post.telemetry.dialogMessages,
          ...postFeedback.errors,
          ...postFeedback.statuses,
          ...readObsToasts(post),
        ]
        const newValidationErr = postValidationCandidates.find((msg) => {
          const normMsg = normFeedbackMsg(msg)
          if (!normMsg || preValidationSet.has(normMsg)) return false
          if (/\b(?:without\s+error|no\s+errors?)\b/i.test(msg)) return false
          return submitValidationRe.test(msg)
        })
        const confirmedReqsForRejection =
          sameOriginMutatingSuccess.length > 0
            ? sameOriginMutatingSuccess
            : confirmed2xxMutatingReqs
        const reqRejection =
          confirmedReqsForRejection.map(extractFailedReqRejection).find(Boolean) || null
        const rawRejectionText = newValidationErr || reqRejection
        if (rawRejectionText) {
          const newErrorText =
            formatSiteError(rawRejectionText) || rawRejectionText.replace(/\s+/g, ' ').trim().slice(0, 220)
          return {
            verdict: 'not_met',
            detail: `Submit rejected by validation error: "${newErrorText}"`,
            diffSummary,
            findings,
            submissionVerified: false,
            hasNewPositiveFeedback: newSuccesses.length > 0,
          }
        }

        if (
          ctx.postView?.kind === 'preview_confirm' &&
          isPreviewSubmitClickOrPress(ctx)
        ) {
          return buildIntermediatePreviewOutcome(label, diffSummary, findings)
        }

        met = true
        submissionVerdictOverride = 'met'
        submissionVerified = true
        const evParts: string[] = []
        const confirmedReq = sameOriginMutatingSuccess[0] ?? confirmed2xxMutatingReqs[0]
        if (confirmedReq) {
          evParts.push(`${confirmedReq.method} HTTP ${confirmedReq.status}`)
        }
        if (routeChangedCleanly) evParts.push(`navigated to ${post.pathname}`)
        if (modalClosedWithPositive) {
          evParts.push(`modal closed: "${newSuccesses[0]}"`)
        } else if (capturedConfirmations[0]) {
          const confMsg = capturedConfirmations[0].replace(/\s+/g, ' ').trim().slice(0, 180)
          evParts.push(`confirmation: "${confMsg}"`)
        } else if (capturedSuccesses[0] || newSuccesses[0]) {
          const successMsg = (capturedSuccesses[0] || newSuccesses[0])
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180)
          evParts.push(`success: "${successMsg}"`)
        } else if (confirmedReq && post.forms.length < pre.forms.length) {
          // Support image-only thank-you states where AJAX 2xx hides the form without confirmation text
          evParts.push('form hidden after submit')
        }
        detail = `Submitted "${label}" (${evParts.join('; ')})`
      } else if (sameOriginMutatingReqs.length === 0) {
        const nativeValidity =
          nativeValidityCache ?? (await checkNativeBrowserValidation(page, ctx.submitFormAgentId))
        const nativeGuard = evaluatePostSubmitNativeValidityGuard({
          nativeValidity,
          pre,
          post,
          ctx,
          postFeedback,
          newSuccesses,
          hasDangerOrError:
            Boolean(blockingDangerFeedback) ||
            newErrors.length > 0 ||
            failedSubmissionReqs.length > 0,
        })

        if (nativeValidity.hasForm && !nativeValidity.valid && !nativeGuard.suppress) {
          if (matchesNativeValidationExpectation(expect, nativeValidity)) {
            met = true
            submissionVerdictOverride = 'met'
            detail = `Native browser validation triggered${nativeValidity.message ? ` (${nativeValidity.message})` : ''}`
          } else {
            met = false
            submissionVerdictOverride = 'not_met'
            detail = `Blocked by native browser validation${nativeValidity.message ? ` (${nativeValidity.message})` : ''}`
          }
        } else {
          const unavailableNotice =
            expect.kind !== 'validation_error'
              ? await findNewUnavailableNotice(page, pre, post, ctx.preFeedback, postFeedback)
              : null
          if (unavailableNotice) {
            return buildFeatureUnavailableOutcome(
              label,
              unavailableNotice,
              post.url,
              post.pathname,
              stepId,
              diffSummary,
              findings
            )
          }
          if (nativeGuard.suppress) {
            if (expect.kind === 'validation_error') {
              met = false
              submissionVerdictOverride = 'not_met'
              detail = 'No validation error shown'
            } else if (postSuccesses.length > 0 || evalResult.met) {
              if (ctx.postView?.kind === 'preview_confirm' && isPreviewSubmitClickOrPress(ctx)) {
                return buildIntermediatePreviewOutcome(label, diffSummary, findings)
              }
              met = true
              submissionVerdictOverride = 'met'
              submissionVerified = true
              const resetMsg = postSuccesses[0]
                ? `form reset; success: "${postSuccesses[0].replace(/\s+/g, ' ').trim().slice(0, 180)}"`
                : 'form reset after submit'
              detail = `Submitted "${label}" (${resetMsg})`
            } else {
              met = false
              submissionVerdictOverride = 'unclear'
              detail = `Clicked "${label}" — form reset after submit, but no confirmed submission response or success banner (${diffSummary})`
            }
          } else {
            met = false
            submissionVerdictOverride = 'unclear'
            detail = `Clicked "${label}" — no confirmed submission response, navigation, or error (${diffSummary})`
          }
        }
      } else {
        met = false
        submissionVerdictOverride = 'unclear'
        detail = `Clicked "${label}" — submission request did not confirm completion (${diffSummary})`
      }
    }
  }

  // --- Post-Verification Guards & Verdict ---

  const backEditNavClick = isBackEditOrNavControl(ctx)

  const isFillOnlyStep =
    !ctx?.isSubmission &&
    ctx?.actionType !== 'click' &&
    ctx?.actionType !== 'press' &&
    !ctx?.actionSummaries?.some((s) =>
      /\b(?:Clicked|Click|Pressed\s+"Enter"|Submitted)\b/i.test(s)
    )

  // Block optimistic non-submission passes (POST 200, url_changes, dialog_closes, state_toggles) on danger feedback
  if (!ctx?.isSubmission && dangerFeedback && expect.kind !== 'validation_error') {
    const mutatingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
    const hasMutatingReq = (ctx?.windowRequests ?? []).some(
      (r) => r.sameOrigin && mutatingMethods.has(r.method.toUpperCase())
    )
    const hasConfirmed2xxReq = (ctx?.windowRequests ?? []).some(
      (r) =>
        r.sameOrigin &&
        mutatingMethods.has(r.method.toUpperCase()) &&
        r.status !== null &&
        r.status >= 200 &&
        r.status < 400
    )
    const hasConfirmedPositive =
      (hasPositiveConfirmationEvent(capturedFeedback) || newSuccesses.length > 0) &&
      (hasConfirmed2xxReq || post.forms.length < pre.forms.length || routeChangedCleanly)
    const nonSubBlockingDanger = findNewDangerFeedback(
      ctx,
      (ev) =>
        (isFillOnlyStep && isBenignFillFieldHint(ev, pre, post, ctx)) ||
        isBenignTransientDangerOnSubmit(ev, ctx, hasConfirmedPositive)
    )
    const triggeredInteractiveAction = Boolean(
      ctx?.actionSummaries?.some((s) =>
        /\b(?:Clicked|Pressed\s+"Enter"|Submitted|Uploaded|Selected|Checked|Unchecked)\b/i.test(s)
      )
    )
    if (
      nonSubBlockingDanger &&
      !backEditNavClick &&
      (hasMutatingReq ||
        (triggeredInteractiveAction && !routeChangedCleanly) ||
        (expect.kind === 'url_changes' && !routeChangedCleanly))
    ) {
      return buildDangerFeedbackOutcome(
        nonSubBlockingDanger,
        diffSummary,
        findings,
        newSuccesses.length > 0
      )
    }
  }

  // Guard against false passes on state_toggles when the backend returned a 5xx or server-error banner
  let forcedServerError = false
  if (met && !ctx?.isSubmission && expect.kind === 'state_toggles') {
    const serverErrRe = /\b(something\s+went\s+wrong|internal\s+server\s+error|server\s+error|500)\b/i
    const serverFailedReq = sameOriginFailedReqs.find((r) => r.status >= 500)
    const rawServerErrAlert =
      post.telemetry.dialogMessages.find((m) => serverErrRe.test(m)) ||
      newErrors.find((a) => serverErrRe.test(a))
    const serverErrAlert = rawServerErrAlert ? formatSiteError(rawServerErrAlert) : ''
    if (serverFailedReq || serverErrAlert) {
      met = false
      forcedServerError = true
      const reqDesc = serverFailedReq
        ? `${serverFailedReq.method} ${serverFailedReq.url} returned HTTP ${serverFailedReq.status}`
        : ''
      detail =
        [reqDesc, serverErrAlert ? `Website error: "${serverErrAlert}"` : '']
          .filter(Boolean)
          .join(' — ') || 'Server error after action'
    }
  }

  // Guard against silent passes when a click/Enter produced new inline obs.errors or a website error
  if (!ctx?.isSubmission && expect.kind !== 'validation_error') {
    const triggeredSubmitOrClick = Boolean(
      ctx === undefined ||
        ctx.actionType === 'click' ||
        ctx.actionType === 'press' ||
        isPreviewSubmitClickOrPress(ctx) ||
        ctx.actionSummaries?.some((s) => /\b(?:Clicked|Click|Pressed\s+"Enter")\b/i.test(s))
    )
    if (backEditNavClick) {
      // Returning via Edit/Back/Cancel from preview may re-expose stale inline errors; never fail the navigation click
      const reopenedEditableForm =
        sameOriginFailedReqs.length === 0 &&
        (post.forms.length > pre.forms.length ||
          countEditableControls(post) > countEditableControls(pre))
      if (!met && reopenedEditableForm) {
        met = true
        detail = `Opened editable form (${diffSummary})`
      }
      const staleErrSummary =
        (newObsErrors.length > 0 ? formatSiteErrors(newObsErrors, 6, 520) : '') ||
        formattedNewError
      if (met && staleErrSummary) {
        detail = `${detail} (existing form errors visible: "${staleErrSummary}")`
      }
    } else if (newObsErrors.length > 0 && triggeredSubmitOrClick) {
      const fullObsErr = formatSiteErrors(newObsErrors, 6, 520) || formattedNewError
      met = false
      submissionVerdictOverride = 'not_met'
      submissionVerified = false
      detail = `Website error: "${fullObsErr}"`
    } else if (formattedNewError && triggeredSubmitOrClick && !routeChangedCleanly) {
      met = false
      detail = `Website error: "${formattedNewError}"`
    } else if (!met && formattedNewError && !/^Website error:/i.test(detail)) {
      detail =
        !detail || /^UI state did not change$/i.test(detail)
          ? `Website error: "${formattedNewError}"`
          : `Website error: "${formattedNewError}" (${detail})`
    } else if (!met && !formattedNewError && postErrors.length > 0 && /^UI state did not change$/i.test(detail)) {
      const formattedActiveErr = formatSiteErrors(postErrors, 6, 520)
      if (formattedActiveErr) {
        detail = `Website error: "${formattedActiveErr}" (UI state did not change)`
      }
    }
  }

  let verdict: 'met' | 'not_met' | 'unclear' = submissionVerdictOverride ?? (met ? 'met' : 'not_met')
  if (
    !submissionVerdictOverride &&
    !met &&
    !ctx?.isSubmission &&
    !emittedSubmissionFinding &&
    !forcedServerError &&
    !pageError &&
    !detail.includes('already on page') &&
    // Unexpected auth dialog opening or homepage-alias redirect is the failure itself, not ambiguous progress.
    !/Unexpected sign-in\/auth dialog opened/i.test(detail) &&
    !/Redirected to homepage/i.test(detail) &&
    post.fingerprint !== pre.fingerprint &&
    post.telemetry.consoleErrors.length === 0 &&
    sameOriginFailedReqs.length === 0
  ) {
    verdict = 'unclear'
    detail = `${detail} — however UI updated (${diffSummary})`
  }

  // Never soften explicit success-text or unconfirmed rows_change failures into 'unclear'
  if (
    expect.kind === 'text_appears' &&
    /\b(success|thank|submitted|confirmed|registered)\b/i.test(expect.text || '') &&
    verdict === 'unclear'
  ) {
    verdict = 'not_met'
  }

  if (expect.kind === 'rows_change' && !openedConfirmOverlayOnRowsChange && verdict === 'unclear') {
    verdict = 'not_met'
  }

  if (
    ctx?.postView?.kind === 'preview_confirm' &&
    expect.kind !== 'validation_error' &&
    isPreviewSubmitClickOrPress(ctx) &&
    submissionVerdictOverride !== 'not_met' &&
    !dangerFeedback &&
    newErrors.length === 0 &&
    sameOriginFailedReqs.length === 0
  ) {
    return buildIntermediatePreviewOutcome(ctx.submitLabel || 'Preview', diffSummary, findings)
  }

  return {
    verdict,
    detail,
    diffSummary,
    findings,
    submissionVerified,
    hasNewPositiveFeedback: newSuccesses.length > 0 || capturedConfirmations.length > 0,
  }
}
