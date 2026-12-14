/**
 * @file Post-Step Expectation Verifier, Page Feedback Collector, and Submission Outcome Evaluator
 *
 * **Purpose:**
 * Evaluates whether an executed step satisfied the LLM's `AgentExpect` (`url_changes`, `dialog_opens`,
 * `dialog_closes`, `text_appears`, `text_disappears`, `rows_change`, `state_toggles`, `validation_error`, `no_change`),
 * inspects DOM/toast/HTTP feedback after form submissions (including HTTP-200 rejection banners and "coming soon"
 * feature-unavailable notices), and runs passive `runDetectors` on the post-action observation.
 *
 * **Key Contents:**
 * - Interfaces & regex constants: `PageFeedback`, `VerifyOutcome`, `VerifyContext`, `ACCOUNT_UNVERIFIED_RE`, `HTTP200_SUBMISSION_REJECTION_RE`, `FEATURE_UNAVAILABLE_RE`.
 * - Feedback & DOM helpers: `collectFeedback`, `findHttp200SubmissionRejection`, `findNewUnavailableNotice`, `checkNativeBrowserValidation`, `buildSemanticDiff`.
 * - `verifyExpectation`: Main post-step verifier returning `{ verdict, detail, diffSummary, findings, submissionVerified, hasNewPositiveFeedback }`.
 *
 * **How It Works:**
 * `autonomousRunner.ts` captures `preFeedback` before an action, runs `act()`, captures `post` and `postFeedback`,
 * and passes `windowRequests` plus context into `verifyExpectation`. It short-circuits for interactive prompts and
 * `standardChecks`, evaluates `expect.kind` with in-place/render fallbacks, checks submission HTTP statuses and hidden
 * HTTP-200 error banners, prevents silent-pass false positives when website errors appear, and returns the verdict.
 */
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { AgentExpect, Finding } from '@testing-agent/shared'
import { formatSiteError } from './authController'
import { runDetectors } from './detectors'
import type { Observation } from './observe'
import { normalizeOrigin, type TelemetryRequestEntry } from './telemetry'

/** Categorized visible toast, alert, and inline feedback messages collected from the DOM. */
export interface PageFeedback {
  errors: string[]
  successes: string[]
  statuses: string[]
}

/** Result of `verifyExpectation` containing step verdict, diagnostic detail, semantic diff, findings, and submission evidence. */
export interface VerifyOutcome {
  verdict: 'met' | 'not_met' | 'unclear'
  detail: string
  diffSummary?: string
  findings: Finding[]
  submissionVerified?: boolean
  hasNewPositiveFeedback?: boolean
}

/** Contextual runtime signals supplied by `autonomousRunner.ts` to disambiguate submissions, prompts, and standard checks. */
export interface VerifyContext {
  isSubmission?: boolean
  isDestructiveItem?: boolean
  isPostRegLoginVerify?: boolean
  isRegistrationGoal?: boolean
  sawLoader?: boolean
  stillLoading?: boolean
  waitedMs?: number
  submitLabel?: string
  baseOrigin?: string
  windowRequests?: TelemetryRequestEntry[]
  preFeedback?: PageFeedback
  postFeedback?: PageFeedback
  submitFormAgentId?: string
  executedActionsCount?: number
  actionSummaries?: string[]
  blockedReasons?: string[]
  promptResult?: { summary: string; ok: boolean }
  standardChecks?: {
    total: number
    nonSkipped?: number
    failedTitles: string[]
  }
}

const POSITIVE_FEEDBACK_RE =
  /\b(success(?:fully)?|registered|saved|created|thank(?:s|\s+you)?|welcome|submitted|verified|completed|updated|added|sent|confirmed|done|logged\s*in|signed\s*in)\b/i

const ERROR_FEEDBACK_RE =
  /\b(error|fail(?:ed|ure)?|invalid|required|missing|incorrect|wrong|denied|unauthorized|unable|must\s+(?:be|contain|have|include|match)|should\s+(?:be|contain|have|include)|cannot|can'?t|not\s+(?:valid|allowed|found|match|registered)|already\s+(?:exists?|taken|registered|in\s+use|applied|submitted)|duplicate\s+(?:email|entry|application)|too\s+(?:short|long)|at\s+least|at\s+most|please\s+(?:enter|provide|select|fill|check|fix|correct)|does\s+not\s+match|didn'?t\s+match|expired|weak|blocked)\b/i

const REG_EMAIL_VERIFICATION_RE =
  /verification\s+(?:email|link)|activation\s+(?:email|link)|check\s+your\s+email|confirm\s+your\s+email|verify\s+your\s+email|account\s+created/i

export const ACCOUNT_UNVERIFIED_RE =
  /(?:verify|confirm|activate)\s+(?:your\s+)?(?:email|account)|account\s+(?:is\s+)?(?:not\s+(?:yet\s+)?(?:verified|activated|active)|pending\s+(?:verification|activation|approval))|check\s+your\s+(?:email|inbox)|activation\s+(?:link|email)|verification\s+(?:link|email)/i

export const HTTP200_SUBMISSION_REJECTION_RE =
  /(?:email|e-mail|account|user|candidate|phone|mobile|record)\s+(?:id\s+|address\s+)?(?:is\s+)?already\s+(?:exist|exists|registered|applied|in\s+use|taken)|already\s+(?:applied|submitted|registered|exists?)|duplicate\s+(?:email|entry|application)|invalid\s+(?:security\s+code|captcha|verification\s+code|email|phone)|(?:wrong|incorrect)\s+(?:security\s+code|captcha|code)|security\s+code\s+(?:does\s+not\s+match|mismatch|invalid)/i

export const FEATURE_UNAVAILABLE_RE =
  /\b(not\s+available\s+yet|coming\s+soon|will\s+be\s+back\s+soon|under\s+(?:construction|maintenance)|temporarily\s+unavailable|feature\s+is\s+(?:disabled|unavailable))\b/i

const BENIGN_ALREADY_PROMPT_RE =
  /^\s*already\s+registered\s*\?|\balready\s+registered\s*\?\s*(?:log\s*in|sign\s*in)|\bif\s+you(?:'ve|\s+have)?\s+already\s+(?:applied|registered|submitted)/i

/**
 * Tests whether a raw text snippet is a candidate HTTP-200 rejection banner (e.g., duplicate email or bad captcha)
 * while ignoring account-unverified prompts and benign "Already registered? Log in" links.
 *
 * **Working:**
 * Normalizes whitespace, checks length bounds (`4..maxLen`), excludes `ACCOUNT_UNVERIFIED_RE` and `BENIGN_ALREADY_PROMPT_RE`, and matches `HTTP200_SUBMISSION_REJECTION_RE`.
 *
 * @param raw - Candidate message string.
 * @param maxLen - Maximum character length allowed (default `600`).
 * @returns `true` if `raw` represents a submission rejection.
 */
function isHttp200RejectionText(raw: string, maxLen = 600): boolean {
  const txt = raw.replace(/\s+/g, ' ').trim()
  if (txt.length < 4 || txt.length > maxLen) return false
  if (ACCOUNT_UNVERIFIED_RE.test(txt)) return false
  if (BENIGN_ALREADY_PROMPT_RE.test(txt)) return false
  return HTTP200_SUBMISSION_REJECTION_RE.test(txt)
}

/**
 * Normalizes an HTTP-200 rejection message via `formatSiteError`, falling back to a 220-char trimmed snippet.
 *
 * @param raw - Raw DOM or toast rejection text.
 * @returns Cleaned message string.
 */
function cleanHttp200RejectionMessage(raw: string): string {
  const cleaned = formatSiteError(raw)
  if (cleaned) return cleaned
  return raw.replace(/\s+/g, ' ').trim().slice(0, 220)
}

/**
 * Scans post-action feedback, body text diffs, explicit alert/toast selectors, and fixed/modal containers
 * for backend rejections returned inside HTTP 200 responses (e.g., duplicate email, invalid captcha).
 *
 * **Working:**
 * 1. Checks `postFeedback`, `post.alerts`, toasts, dialog messages, validation hints, and inline errors.
 * 2. Scans newly added sentences in `post.bodyTextSample` absent from `pre.bodyTextSample`.
 * 3. Runs a live DOM evaluation over alert/toast selectors and visible modal/fixed containers, prioritizing explicit/red-styled matches and newly opened modal matches.
 *
 * @param page - Active Playwright `Page`.
 * @param pre - Pre-action `Observation`.
 * @param post - Post-action `Observation`.
 * @param postFeedback - Post-action `PageFeedback`.
 * @returns Cleaned rejection message, or `null` if none detected.
 */
async function findHttp200SubmissionRejection(
  page: Page,
  pre: Observation,
  post: Observation,
  postFeedback: PageFeedback
): Promise<string | null> {
  const rawToasts = (post as Observation & { toasts?: unknown }).toasts
  const postToasts = Array.isArray(rawToasts)
    ? rawToasts.filter((t): t is string => typeof t === 'string')
    : []
  const postInlineErrors = post.elements
    .map((e) => e.inlineError || '')
    .filter((s) => s.trim().length > 0)

  const directCandidates = [
    ...postFeedback.errors,
    ...post.alerts,
    ...postToasts,
    ...postFeedback.statuses,
    ...postFeedback.successes,
    ...post.telemetry.dialogMessages,
    ...(post.visibleValidationHints ?? []),
    ...postInlineErrors,
  ]
  for (const candidate of directCandidates) {
    if (isHttp200RejectionText(candidate)) {
      return cleanHttp200RejectionMessage(candidate)
    }
  }

  const preBodyLower = (pre.bodyTextSample || '').toLowerCase()
  const postSegments = (post.bodyTextSample || '')
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && !preBodyLower.includes(s.toLowerCase()))
  for (const seg of postSegments) {
    if (isHttp200RejectionText(seg, 260)) {
      return cleanHttp200RejectionMessage(seg)
    }
  }

  const preKnownLower = [
    pre.bodyTextSample || '',
    ...pre.alerts,
    ...pre.telemetry.dialogMessages,
    ...(pre.visibleValidationHints ?? []),
  ]
    .join('\n')
    .toLowerCase()

  const domScan = await page
    .evaluate(
      ({ reSource, reFlags, unverifiedSource, unverifiedFlags, benignSource, benignFlags }) => {
        const rejectRe = new RegExp(reSource, reFlags)
        const unverifiedRe = new RegExp(unverifiedSource, unverifiedFlags)
        const benignRe = new RegExp(benignSource, benignFlags)

        const isMatch = (raw: string): boolean => {
          const txt = raw.replace(/\s+/g, ' ').trim()
          if (txt.length < 4 || txt.length > 260) return false
          if (unverifiedRe.test(txt)) return false
          if (benignRe.test(txt)) return false
          return rejectRe.test(txt)
        }
        const isVis = (el: Element): boolean => {
          const s = window.getComputedStyle(el)
          if (
            s.display === 'none' ||
            s.visibility === 'hidden' ||
            parseFloat(s.opacity || '1') <= 0.05
          ) {
            return false
          }
          const r = el.getBoundingClientRect()
          return r.width > 1 && r.height > 1
        }
        const cleanText = (el: Element): string => {
          const clone = el.cloneNode(true) as HTMLElement
          clone
            .querySelectorAll('button, a, script, style, noscript, svg, input, textarea, select, option')
            .forEach((n) => n.remove())
          return (clone.textContent || '').replace(/\s+/g, ' ').trim()
        }
        const isRedErrorColor = (el: Element): boolean => {
          const color = window.getComputedStyle(el).color || ''
          const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
          if (!m) return false
          return Number(m[1]) >= 160 && Number(m[2]) <= 95 && Number(m[3]) <= 95
        }

        const explicitSel = [
          '[role="alert"]',
          '[role="status"]',
          '[data-sonner-toast]',
          '.Toastify__toast',
          '.swal2-html-container',
          '.swal2-title',
          '.swal-text',
          '.swal-title',
          '.ant-message-notice',
          '.el-message__content',
          '.jq-toast-single',
          '.iziToast-message',
          '.noty_text',
          '.alert',
          '[class*="alert"]',
          '[class*="toast"]',
          '[class*="error"]',
          '[class*="danger"]',
          '[class*="warning"]',
          '[class*="invalid"]',
          '[id*="error"]',
        ].join(', ')

        const explicitMatches: string[] = []
        const modalMatches: string[] = []
        const seenExplicit = new Set<string>()
        const seenModal = new Set<string>()

        const addIfMatches = (arr: string[], seen: Set<string>, txt: string) => {
          if (!isMatch(txt) || seen.has(txt)) return
          seen.add(txt)
          arr.push(txt)
        }

        for (const el of Array.from(document.querySelectorAll(explicitSel))) {
          if (el.closest('button, a, script, style, noscript, svg')) continue
          if (!isVis(el)) continue
          const txt = cleanText(el)
          if (txt.length <= 260) {
            addIfMatches(explicitMatches, seenExplicit, txt)
          } else {
            for (const child of Array.from(
              el.querySelectorAll('p, span, div, li, label, h1, h2, h3, h4, h5')
            )) {
              if (child.closest('button, a') || !isVis(child)) continue
              addIfMatches(explicitMatches, seenExplicit, cleanText(child))
            }
          }
        }

        const modalContainers = new Set<Element>()
        for (const el of Array.from(
          document.querySelectorAll(
            'dialog[open], [role="dialog"], [aria-modal="true"], .modal.show, .modal.in, .modal[style*="block"], .swal2-popup, .swal-modal, .bootbox'
          )
        )) {
          if (isVis(el)) modalContainers.add(el)
        }
        for (const el of Array.from(
          document.querySelectorAll(
            'body > *, [class*="popup"], [class*="toast"], [class*="modal"], [class*="overlay"]'
          )
        )) {
          if (el.matches('header, nav, footer, [role="navigation"], [role="banner"]')) continue
          if (!isVis(el)) continue
          const pos = window.getComputedStyle(el).position
          if (pos === 'fixed' || pos === 'sticky') {
            modalContainers.add(el)
          }
        }

        for (const container of modalContainers) {
          const containerTxt = cleanText(container)
          if (containerTxt.length <= 260 && isMatch(containerTxt)) {
            const red = isRedErrorColor(container)
            addIfMatches(red ? explicitMatches : modalMatches, red ? seenExplicit : seenModal, containerTxt)
          }
          for (const child of Array.from(
            container.querySelectorAll('p, span, div, li, label, h1, h2, h3, h4, h5')
          )) {
            if (child.closest('button, a') || !isVis(child)) continue
            const childTxt = cleanText(child)
            if (childTxt.length > 260 || !isMatch(childTxt)) continue
            const red = isRedErrorColor(child)
            addIfMatches(red ? explicitMatches : modalMatches, red ? seenExplicit : seenModal, childTxt)
          }
          const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
          let tn: Node | null
          while ((tn = walker.nextNode())) {
            const parentEl = tn.parentElement
            if (
              !parentEl ||
              parentEl.closest('button, a, script, style, noscript, svg, input, textarea, select, option')
            ) {
              continue
            }
            if (!isVis(parentEl)) continue
            const txt = (tn.textContent || '').replace(/\s+/g, ' ').trim()
            if (!isMatch(txt)) continue
            const red = isRedErrorColor(parentEl)
            const target = red ? explicitMatches : modalMatches
            if (target.some((existing) => existing.length <= 160 && existing.includes(txt))) continue
            addIfMatches(target, red ? seenExplicit : seenModal, txt)
          }
        }

        explicitMatches.sort((a, b) => a.length - b.length)
        modalMatches.sort((a, b) => a.length - b.length)
        return { explicitMatches, modalMatches }
      },
      {
        reSource: HTTP200_SUBMISSION_REJECTION_RE.source,
        reFlags: HTTP200_SUBMISSION_REJECTION_RE.flags,
        unverifiedSource: ACCOUNT_UNVERIFIED_RE.source,
        unverifiedFlags: ACCOUNT_UNVERIFIED_RE.flags,
        benignSource: BENIGN_ALREADY_PROMPT_RE.source,
        benignFlags: BENIGN_ALREADY_PROMPT_RE.flags,
      }
    )
    .catch(() => ({ explicitMatches: [] as string[], modalMatches: [] as string[] }))

  if (domScan.explicitMatches.length > 0) {
    return cleanHttp200RejectionMessage(domScan.explicitMatches[0])
  }
  const openedNewModal = post.dialogs.length > pre.dialogs.length
  const newModalMatch = domScan.modalMatches.find(
    (m) => openedNewModal || !preKnownLower.includes(m.toLowerCase())
  )
  if (newModalMatch) {
    return cleanHttp200RejectionMessage(newModalMatch)
  }

  return null
}

/**
 * Normalizes a feedback string by collapsing whitespace, trimming, and lowercasing for deduplication.
 *
 * @param s - Raw feedback message.
 * @returns Normalized comparison key.
 */
function normFeedbackMsg(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Formats and deduplicates up to `maxItems` site error messages into a concise string (`<= 220` chars).
 *
 * @param errors - Raw error message array.
 * @param maxItems - Maximum number of distinct messages to join (default `2`).
 * @returns Formatted error summary string.
 */
function formatSiteErrors(errors: string[], maxItems = 2): string {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of errors) {
    const cleaned = formatSiteError(raw)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
    if (out.length >= maxItems) break
  }
  const joined = out.join('; ')
  if (joined.length <= 220) return joined
  return formatSiteError(out[0])
}

/**
 * Inspects the live DOM for visible alert banners, inline form errors, and toast notifications,
 * classifying each message into `errors`, `successes`, or `statuses`.
 *
 * **Working:**
 * Evaluates three selector groups (`explicitErrorSelectors`, `explicitSuccessSelectors`, `neutralSemanticSelectors`),
 * strips nested button/SVG chrome from semantic alerts, classifies messages via styling (`alert-danger`, `swal2-icon-success`, etc.)
 * and text heuristics (`positiveRe`, `errorHintRe`, `regEmailVerifyRe`), and returns up to 12 deduplicated entries per bucket.
 *
 * @param page - Active Playwright `Page`.
 * @returns `PageFeedback` containing `errors`, `successes`, and `statuses`.
 */
export async function collectFeedback(page: Page): Promise<PageFeedback> {
  return page
    .evaluate(() => {
      const explicitErrorSelectors = [
        '.alert-danger',
        '.alert-error',
        '.invalid-feedback',
        '.error-message',
        '.form-error',
        'label.error',
        'span.error',
        'p.error',
        'div.error',
        'small.text-danger',
        'p.text-danger',
        'span.text-danger',
        'div.text-danger',
        '[class*="text-red-"]',
        '[class*="error-text"]',
        '[id$="-error"]',
        '.Toastify__toast--error',
        '[data-sonner-toast][data-type="error"]',
        '.ant-message-error',
        '.el-message--error',
        '.swal2-icon-error',
      ]
      const explicitSuccessSelectors = [
        '.alert-success',
        '.text-success',
        '.Toastify__toast--success',
        '[data-sonner-toast][data-type="success"]',
        '.ant-message-success',
        '.el-message--success',
        '.swal2-icon-success',
      ]
      const neutralSemanticSelectors = [
        '[role="alert"]',
        '[role="status"]',
        '[data-sonner-toast]',
        '.Toastify__toast',
        '.swal2-html-container',
        '.swal2-title',
        '.ant-message-notice',
        '.el-message__content',
        '.alert',
        '[class*="toast"]',
      ]
      const semanticAlertSel =
        '[role="alert"], [role="status"], [data-sonner-toast], .Toastify__toast, .swal2-html-container, .swal2-title, .ant-message-notice, .el-message__content, .alert-danger, .alert-error, .alert-success, .alert, [class*="toast"]'

      const positiveRe =
        /\b(success(?:fully)?|registered|saved|created|thank(?:s|\s+you)?|welcome|submitted|verified|completed|updated|added|sent|confirmed|done|logged\s*in|signed\s*in)\b/i
      const errorHintRe =
        /\b(error|fail(?:ed|ure)?|invalid|required|missing|incorrect|wrong|denied|unauthorized|unable|must\s+(?:be|contain|have|include|match)|should\s+(?:be|contain|have|include)|cannot|can'?t|not\s+(?:valid|allowed|found|match|registered)|already\s+(?:exists?|taken|registered|in\s+use|applied|submitted)|duplicate\s+(?:email|entry|application)|too\s+(?:short|long)|at\s+least|at\s+most|please\s+(?:enter|provide|select|fill|check|fix|correct)|does\s+not\s+match|didn'?t\s+match|expired|weak|blocked)\b/i
      const regEmailVerifyRe =
        /verification\s+(?:email|link)|activation\s+(?:email|link)|check\s+your\s+email|confirm\s+your\s+email|verify\s+your\s+email|account\s+created/i

      const errors: string[] = []
      const successes: string[] = []
      const statuses: string[] = []
      const seenErrors = new Set<string>()
      const seenSuccesses = new Set<string>()
      const seenStatuses = new Set<string>()
      const processedNodes = new Set<Element>()

      const inspectGroup = (
        selectors: string[],
        bucketHint: 'error' | 'success' | 'neutral'
      ) => {
        for (const sel of selectors) {
          const nodes = Array.from(document.querySelectorAll(sel))
          for (const node of nodes) {
            if (processedNodes.has(node)) continue
            const el = node as HTMLElement
            if (el.closest('button, a')) continue
            const isSemanticAlert = el.matches(semanticAlertSel)
            if (!isSemanticAlert && el.children.length > 2) continue
            const rect = el.getBoundingClientRect()
            const style = window.getComputedStyle(el)
            if (style.display === 'none' || style.visibility === 'hidden' || rect.height === 0) {
              continue
            }
            processedNodes.add(node)

            let txt: string
            if (isSemanticAlert) {
              const clone = el.cloneNode(true) as HTMLElement
              clone.querySelectorAll('button, a, svg, script, style').forEach((n) => n.remove())
              txt = (clone.textContent || '').replace(/\s+/g, ' ').trim()
            } else {
              txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
            }
            if (/^[*\s]+$/.test(txt)) continue
            if (txt.length < 4 || txt.length > 240) continue

            const cls = `${typeof el.className === 'string' ? el.className : ''} ${el.getAttribute('data-type') || ''}`
            const swalPopup = el.closest('.swal2-popup')
            const isSuccessStyled =
              bucketHint === 'success' ||
              /\b(alert-success|text-success|toast--success|message-success|message--success)\b|\bsuccess\b/i.test(
                el.getAttribute('data-type') || ''
              ) ||
              el.classList.contains('alert-success') ||
              el.classList.contains('text-success') ||
              Boolean(swalPopup?.querySelector('.swal2-success, .swal2-icon-success'))
            const isErrorStyled =
              bucketHint === 'error' ||
              /\b(alert-danger|alert-error|text-danger|invalid-feedback|error-message|form-error|toast--error|message-error|message--error)\b/i.test(
                cls
              ) ||
              (el.getAttribute('data-type') || '').toLowerCase() === 'error' ||
              el.getAttribute('aria-invalid') === 'true' ||
              Boolean(swalPopup?.querySelector('.swal2-error, .swal2-icon-error'))

            const hasPositiveText = positiveRe.test(txt)
            const hasErrorHint = errorHintRe.test(txt)
            const isRegEmailVerify =
              regEmailVerifyRe.test(txt) &&
              !isErrorStyled &&
              !/\b(error|fail(?:ed|ure)?|invalid|already\s+(?:exists?|taken|registered|in\s+use|applied|submitted)|duplicate\s+(?:email|entry|application)|denied|unauthorized)\b/i.test(
                txt
              )
            const roleAttr = (el.getAttribute('role') || '').toLowerCase()

            let target: 'error' | 'success' | 'status'
            if (isRegEmailVerify) {
              target = 'success'
            } else if (isSuccessStyled && !hasErrorHint) {
              target = 'success'
            } else if (isErrorStyled && !(hasPositiveText && !hasErrorHint)) {
              target = 'error'
            } else if (hasPositiveText && !hasErrorHint) {
              target = 'success'
            } else if (roleAttr === 'status' && !hasErrorHint) {
              target = 'status'
            } else if (hasErrorHint || roleAttr === 'alert') {
              target = 'error'
            } else {
              target = 'status'
            }

            if (target === 'error' && !seenErrors.has(txt) && errors.length < 12) {
              seenErrors.add(txt)
              errors.push(txt)
            } else if (target === 'success' && !seenSuccesses.has(txt) && successes.length < 12) {
              seenSuccesses.add(txt)
              successes.push(txt)
            } else if (target === 'status' && !seenStatuses.has(txt) && statuses.length < 12) {
              seenStatuses.add(txt)
              statuses.push(txt)
            }
          }
        }
      }

      inspectGroup(explicitErrorSelectors, 'error')
      inspectGroup(explicitSuccessSelectors, 'success')
      inspectGroup(neutralSemanticSelectors, 'neutral')

      return { errors, successes, statuses }
    })
    .catch(() => ({ errors: [], successes: [], statuses: [] }))
}

/**
 * Checks whether a failed network request (`status === 0` or `>= 400`) is a non-static same-origin request.
 *
 * @param req - Request record containing URL, status, and optional `sameOrigin`.
 * @param baseOriginNorm - Canonical origin string from `normalizeOrigin`.
 * @returns `true` if the failure occurred on a same-origin non-asset request.
 */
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

/**
 * Detects newly appeared "coming soon" / "not available yet" / "under maintenance" dialogs, alerts, or positioned overlays.
 *
 * **Working:**
 * 1. Compares `post.dialogs`, `post.alerts`, `dialogMessages`, and `postFeedback` against `pre` baselines for `FEATURE_UNAVAILABLE_RE`.
 * 2. Falls back to scanning visible modal/fixed/absolute DOM containers and filtering out text already known in `pre`.
 *
 * @param page - Active Playwright `Page`.
 * @param pre - Pre-action `Observation`.
 * @param post - Post-action `Observation`.
 * @param preFeedback - Optional pre-action `PageFeedback`.
 * @param postFeedback - Optional post-action `PageFeedback`.
 * @returns Matched unavailable-feature notice (`<= 220` chars), or `null`.
 */
async function findNewUnavailableNotice(
  page: Page,
  pre: Observation,
  post: Observation,
  preFeedback?: PageFeedback,
  postFeedback?: PageFeedback
): Promise<string | null> {
  const normNotice = (s: string) => s.replace(/\s+/g, ' ').trim()
  const preDialogKeys = new Set(
    pre.dialogs.map((d) => normNotice(`${d.title} ${d.body || ''}`).toLowerCase()).filter(Boolean)
  )
  const preAlertKeys = new Set(
    [
      ...pre.alerts,
      ...pre.telemetry.dialogMessages,
      ...(preFeedback?.errors ?? []),
      ...(preFeedback?.successes ?? []),
      ...(preFeedback?.statuses ?? []),
    ]
      .map((a) => normNotice(a).toLowerCase())
      .filter(Boolean)
  )
  const newDialogNotices = post.dialogs
    .map((d) => {
      const title = normNotice(d.title || '')
      const body = normNotice(d.body || '')
      const text =
        body && (!title || title.toLowerCase() === 'dialog' || body.toLowerCase().includes(title.toLowerCase()))
          ? body
          : [title && title.toLowerCase() !== 'dialog' ? title : '', body].filter(Boolean).join(': ')
      return {
        key: normNotice(`${d.title} ${d.body || ''}`).toLowerCase(),
        text: text || title,
      }
    })
    .filter((d) => d.text && !preDialogKeys.has(d.key))
    .map((d) => d.text)

  const newAlertNotices = [
    ...post.alerts,
    ...post.telemetry.dialogMessages,
    ...(postFeedback?.errors ?? []),
    ...(postFeedback?.successes ?? []),
  ]
    .map(normNotice)
    .filter((a) => a && !preAlertKeys.has(a.toLowerCase()))

  const match = [...newDialogNotices, ...newAlertNotices].find((txt) => FEATURE_UNAVAILABLE_RE.test(txt))
  if (match) return match.slice(0, 220)

  const preKnownTexts = [
    ...pre.dialogs.flatMap((d) => [d.title || '', d.body || '']),
    ...pre.alerts,
    ...pre.telemetry.dialogMessages,
    ...(preFeedback?.errors ?? []),
    ...(preFeedback?.successes ?? []),
    ...(preFeedback?.statuses ?? []),
    pre.bodyTextSample || '',
  ]
    .map((s) => normNotice(s).toLowerCase())
    .filter(Boolean)

  const domCandidates = await page
    .evaluate(
      ({ reSource, reFlags }) => {
        const re = new RegExp(reSource, reFlags)
        const isVis = (el: Element): boolean => {
          if (el.getAttribute('aria-hidden') === 'true') return false
          const s = window.getComputedStyle(el)
          if (
            s.display === 'none' ||
            s.visibility === 'hidden' ||
            parseFloat(s.opacity || '1') <= 0.05
          ) {
            return false
          }
          const r = el.getBoundingClientRect()
          return r.width > 1 && r.height > 1
        }
        const cleanText = (el: Element): string => {
          const clone = el.cloneNode(true) as HTMLElement
          clone
            .querySelectorAll('button, script, style, noscript, svg')
            .forEach((n) => n.remove())
          return (clone.textContent || '').replace(/\s+/g, ' ').trim()
        }
        const containerSel =
          '[role="dialog"], [aria-modal="true"], .modal, .popup, [class*="swal"], .toast, .alert, [class*="notice" i]'
        const targets = new Set<Element>(Array.from(document.querySelectorAll(containerSel)))
        for (const el of Array.from(document.querySelectorAll('body *'))) {
          if (targets.has(el)) continue
          if (el.matches('script, style, noscript, svg, header, nav, footer')) continue
          const pos = window.getComputedStyle(el).position
          if (pos === 'fixed' || pos === 'absolute') {
            targets.add(el)
          }
        }
        const matches: string[] = []
        const seen = new Set<string>()
        for (const el of targets) {
          if (el.closest('header, nav, footer') && !el.matches('[role="dialog"], [aria-modal="true"]')) {
            continue
          }
          if (!isVis(el)) continue
          const txt = cleanText(el)
          if (!txt || txt.length > 400 || !re.test(txt)) continue
          if (!seen.has(txt)) {
            seen.add(txt)
            matches.push(txt)
          }
        }
        matches.sort((a, b) => a.length - b.length)
        return matches
      },
      { reSource: FEATURE_UNAVAILABLE_RE.source, reFlags: FEATURE_UNAVAILABLE_RE.flags }
    )
    .catch(() => [] as string[])

  const freshDomMatch = domCandidates.find((raw) => {
    const low = normNotice(raw).toLowerCase()
    return !preKnownTexts.some((p) => p === low || (low.length >= 8 && p.includes(low)))
  })
  return freshDomMatch ? freshDomMatch.slice(0, 220) : null
}

/**
 * Constructs a failing `VerifyOutcome` and attaches a major `functional` finding when an action triggers a feature-unavailable notice.
 *
 * @param label - Label of the clicked/submitted control.
 * @param noticeText - Extracted unavailable/coming-soon text.
 * @param postUrl - Current page URL.
 * @param postPathname - Current page pathname.
 * @param stepId - Current step identifier.
 * @param diffSummary - Semantic diff summary string.
 * @param findings - Mutable findings array to append to.
 * @returns Failing `VerifyOutcome` (`verdict: 'not_met'`, `submissionVerified: false`).
 */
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

/**
 * Computes a deterministic 16-character SHA-1 fingerprint for verifier-emitted findings.
 *
 * @param tag - Verifier category tag (e.g., `'stuck-loader'`, `'submit-err'`).
 * @param pathname - Page pathname.
 * @param msg - Error or control label.
 * @returns 16-character hex fingerprint string.
 */
function makeFindingFp(tag: string, pathname: string, msg: string): string {
  return crypto.createHash('sha1').update(`${tag}|${pathname}|${msg.slice(0, 80)}`).digest('hex').slice(0, 16)
}

/**
 * Summarizes observable differences between pre-action and post-action `Observation` snapshots in one concise string.
 *
 * **Working:**
 * Checks pathname changes, opened/closed dialogs, new floating popups, new alerts, table row-count shifts,
 * and fingerprint updates; falls back to `'no visible UI change'` when identical.
 *
 * @param pre - Pre-action `Observation`.
 * @param post - Post-action `Observation`.
 * @returns Semicolon-separated diff summary.
 */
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

interface NativeValidityCheck {
  hasForm: boolean
  valid: boolean
  message: string
  label: string
  validationMessage: string
}

const NATIVE_VALIDATION_KEYWORD_RE = /required|fill out|please|invalid|error|validation/i

/**
 * Checks whether an expected `validation_error` aligns with a detected HTML5 native browser constraint violation.
 *
 * **Working:**
 * Requires `expect.kind === 'validation_error'`; matches when `expect.text` is omitted, contains generic validation keywords,
 * or shares a substring with `nativeValidity.message`, `validationMessage`, or the invalid control's `label`.
 *
 * @param expect - Step's `AgentExpect`.
 * @param nativeValidity - Native form validity inspection result.
 * @returns `true` if native validation satisfies the expectation.
 */
function matchesNativeValidationExpectation(
  expect: AgentExpect,
  nativeValidity: NativeValidityCheck
): boolean {
  if (expect.kind !== 'validation_error') return false
  const expectedText = (expect.text || '').trim()
  if (!expectedText) return true
  if (NATIVE_VALIDATION_KEYWORD_RE.test(expectedText)) return true
  const expectedLower = expectedText.toLowerCase()
  const msgLower = nativeValidity.message.toLowerCase()
  const labelLower = nativeValidity.label.toLowerCase()
  const valMsgLower = nativeValidity.validationMessage.toLowerCase()
  if (msgLower && (msgLower.includes(expectedLower) || expectedLower.includes(msgLower))) {
    return true
  }
  if (valMsgLower && (valMsgLower.includes(expectedLower) || expectedLower.includes(valMsgLower))) {
    return true
  }
  if (
    labelLower &&
    (labelLower.includes(expectedLower) ||
      (labelLower.length >= 2 && expectedLower.includes(labelLower)))
  ) {
    return true
  }
  return false
}

/**
 * Evaluates HTML5 `form.checkValidity()` on the target form and extracts the first invalid visible field's label and `validationMessage`.
 *
 * **Working:**
 * Locates the form via `formElAgentId` (or the first visible modal/input-bearing form), runs `checkValidity()`,
 * and resolves the first failing input's label from `aria-label`, `name`, `placeholder`, `<label for>`, wrapping `<label>`, or sibling `<label>`.
 *
 * @param page - Active Playwright `Page`.
 * @param formElAgentId - Optional `[data-agent-id]` of the form or submit button.
 * @returns `NativeValidityCheck` result.
 */
async function checkNativeBrowserValidation(
  page: Page,
  formElAgentId?: string
): Promise<NativeValidityCheck> {
  return page
    .evaluate((agentId): NativeValidityCheck => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el) return false
        const s = window.getComputedStyle(el)
        const r = el.getBoundingClientRect()
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
      }
      let targetForm: HTMLFormElement | null = null
      if (agentId) {
        const btn = document.querySelector(`[data-agent-id="${CSS.escape(agentId)}"]`)
        targetForm = btn?.closest('form') || null
      }
      if (!targetForm) {
        const forms = Array.from(document.querySelectorAll('form')).filter((f) => isVis(f))
        targetForm =
          forms.find((f) => f.closest('[role="dialog"], .modal.show, dialog[open]')) ||
          forms.find((f) =>
            Array.from(f.querySelectorAll('input:not([type="hidden"]), select, textarea')).some(
              isVis
            )
          ) ||
          null
      }
      if (!targetForm) {
        return { hasForm: false, valid: true, message: '', label: '', validationMessage: '' }
      }
      const valid = targetForm.checkValidity()
      if (valid) {
        return { hasForm: true, valid: true, message: '', label: '', validationMessage: '' }
      }
      const invalidControls = Array.from(
        targetForm.querySelectorAll('input, select, textarea')
      ).filter((el) => !(el as HTMLInputElement).validity?.valid) as HTMLInputElement[]
      const firstInvalid = invalidControls.find((el) => isVis(el)) || invalidControls[0]
      let labelTxt =
        firstInvalid?.getAttribute('aria-label') ||
        firstInvalid?.getAttribute('name') ||
        firstInvalid?.getAttribute('placeholder') ||
        ''
      if (!labelTxt && firstInvalid?.id) {
        const lbl =
          targetForm.querySelector(`label[for="${CSS.escape(firstInvalid.id)}"]`) ||
          document.querySelector(`label[for="${CSS.escape(firstInvalid.id)}"]`)
        labelTxt = (lbl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
      }
      if (!labelTxt) {
        const wrapLbl = firstInvalid?.closest('label')
        if (wrapLbl) {
          labelTxt = (wrapLbl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
        }
      }
      if (!labelTxt && firstInvalid?.parentElement) {
        const siblings = firstInvalid.parentElement.querySelectorAll('input, select, textarea')
        if (siblings.length === 1) {
          const sibLbl = firstInvalid.parentElement.querySelector('label')
          if (sibLbl) {
            labelTxt = (sibLbl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
          }
        }
      }
      const msg = firstInvalid?.validationMessage || ''
      return {
        hasForm: true,
        valid: false,
        label: labelTxt,
        validationMessage: msg,
        message: [labelTxt, msg].filter(Boolean).join(': ').slice(0, 120),
      }
    }, formElAgentId || '')
    .catch(() => ({ hasForm: false, valid: true, message: '', label: '', validationMessage: '' }))
}

/**
 * Verifies a step's post-action outcome against `AgentExpect`, live DOM/HTTP feedback, passive detectors, and submission rules.
 *
 * **Working:**
 * 1. Handles early exits for interactive prompt turns (`ctx.promptResult`), `standardChecks`, and zero-action blocked turns (`executedActionsCount === 0`).
 * 2. Runs passive `runDetectors(post, stepId)` and diffs pre/post errors, successes, and same-origin failed requests.
 * 3. Evaluates `expect.kind` (`url_changes`, `dialog_opens`, `dialog_closes`, `text_appears`, `text_disappears`, `rows_change`, `state_toggles`, `validation_error`, `no_change`), including 450ms async-render retries and clean in-page/AJAX login/control-reveal fallbacks.
 * 4. When `ctx.isSubmission` is true, inspects `windowRequests`, stuck loaders, HTTP-200 rejection banners, feature-unavailable notices, unverified-account messages, JSON `{ success: false }` payloads, and native HTML5 validation to determine `submissionVerified` and `verdict`.
 * 5. Promotes un-errored DOM updates on non-submission steps to `'unclear'` instead of `'not_met'` (except explicit success-text expectations).
 *
 * @param page - Active Playwright `Page`.
 * @param expect - Expected post-step outcome from `AgentDecision`.
 * @param pre - Pre-action `Observation`.
 * @param post - Post-action `Observation`.
 * @param stepId - Current step identifier.
 * @param ctx - Optional `VerifyContext` supplying telemetry window, feedback baselines, and submission/prompt flags.
 * @returns `VerifyOutcome` with verdict, detail, diff summary, passive/verifier findings, and submission confirmation flags.
 */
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
          .join('; ')}`,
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

  const baseOriginNorm = normalizeOrigin(ctx?.baseOrigin || post.url || pre.url)
  const postFeedback = ctx?.postFeedback ?? (await collectFeedback(page))

  const preInlineErrors = pre.elements
    .map((e) => e.inlineError || '')
    .filter((s) => s.trim().length > 0)
  const preAlertErrors = pre.alerts.filter(
    (a) =>
      !(POSITIVE_FEEDBACK_RE.test(a) && !ERROR_FEEDBACK_RE.test(a)) &&
      !REG_EMAIL_VERIFICATION_RE.test(a)
  )
  const preErrorSet = new Set(
    [...(ctx?.preFeedback?.errors ?? []), ...preAlertErrors, ...preInlineErrors].map(normFeedbackMsg)
  )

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
  for (const e of [...postFeedback.errors, ...postInlineErrors, ...postAlertErrors]) {
    const n = normFeedbackMsg(e)
    if (!n || seenPostErrNorm.has(n)) continue
    seenPostErrNorm.add(n)
    postErrors.push(e)
  }
  const newErrors = postErrors.filter((e) => !preErrorSet.has(normFeedbackMsg(e)))
  const formattedNewError = newErrors.length > 0 ? formatSiteErrors(newErrors) : ''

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
  for (const s of [...postFeedback.successes, ...postDialogSuccesses]) {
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

  let met = false
  let detail = ''
  let nativeValidityCache: NativeValidityCheck | undefined
  let openedConfirmOverlayOnRowsChange = false

  const isRegRoutePre = /regist|sign[-_]?up|create[-_]?account/i.test(pre.pathname || '')
  const isAuthViewPre =
    !isRegRoutePre &&
    (pre.pageType === 'auth' ||
      /(login|sign[-_]?in|auth)/i.test(pre.pathname || '') ||
      pre.dialogs.some((d) => /\b(log\s*in|sign\s*in|login|auth)\b/i.test(d.title || '')) ||
      pre.headings.some((h) => /\b(log\s*in|sign\s*in|login)\b/i.test(h)))
  const isPasswordOrOtpEl = (e: Observation['elements'][number]) =>
    e.widget === 'password' ||
    e.widget === 'otp_group' ||
    (e.role === 'textbox' &&
      /\b(password|passcode|otp|one[- ]time|verification\s*code)\b/i.test(e.name || ''))
  const newlyRevealedPasswordOrOtp =
    !pre.elements.some(isPasswordOrOtpEl) && post.elements.some(isPasswordOrOtpEl)
  const clickedTwoStepProgression =
    isAuthViewPre &&
    Boolean(ctx?.actionSummaries?.some((s) => /\bClicked\s+"(?:continue|next|proceed)"/i.test(s)))

  const evaluateExpect = async () => {
    switch (expect.kind) {
      case 'url_changes': {
        met = post.pathname !== pre.pathname || post.url !== pre.url
        if (met) {
          detail = `Navigated to ${post.pathname}`
        } else {
          const clickedWizardProgression = Boolean(
            ctx?.actionSummaries?.some((s) =>
              /Clicked\s+"[^"]*(?:preview|review|next|continue)[^"]*"/i.test(s)
            )
          )
          const openedNewOverlay =
            post.dialogs.length > pre.dialogs.length || (post.hasFloatingPopup && !pre.hasFloatingPopup)
          const isFinalSubmitBtn = (e: Observation['elements'][number]) =>
            ['button', 'submit'].includes(e.role) &&
            /\b(submit|register|confirm|complete|finish|create\s+account)\b/i.test(e.name || '')
          const preFinalBtnKeys = new Set(
            pre.elements
              .filter(isFinalSubmitBtn)
              .map((e) => `${e.region}|${e.role}|${(e.name || '').trim().toLowerCase()}`)
          )
          const revealedFinalSubmitBtn = post.elements.some(
            (e) =>
              isFinalSubmitBtn(e) &&
              !preFinalBtnKeys.has(`${e.region}|${e.role}|${(e.name || '').trim().toLowerCase()}`)
          )
          if (
            post.url === pre.url &&
            newErrors.length === 0 &&
            !ctx?.stillLoading &&
            clickedWizardProgression &&
            (openedNewOverlay || post.structuralFp !== pre.structuralFp || revealedFinalSubmitBtn)
          ) {
            met = true
            detail = 'Advanced in-place (Preview / next step opened)'
          } else {
            detail = `URL stayed at ${post.pathname}`
          }
        }
        break
      }
      case 'dialog_opens': {
        const openedNewOverlay =
          post.dialogs.length > pre.dialogs.length || (post.hasFloatingPopup && !pre.hasFloatingPopup)
        const dialogInputsSig = (o: Observation) =>
          o.elements
            .filter((e) => e.inDialog && ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role))
            .map((e) => `${e.role}:${e.widget || ''}:${(e.name || '').trim().toLowerCase()}`)
            .join('|')
        const modalViewSwitched =
          !openedNewOverlay &&
          pre.dialogs.length > 0 &&
          post.dialogs.length >= pre.dialogs.length &&
          (pre.dialogs.map((d) => d.title).join('|') !== post.dialogs.map((d) => d.title).join('|') ||
            pre.headings.join('|') !== post.headings.join('|') ||
            dialogInputsSig(pre) !== dialogInputsSig(post))

        const hasAuthIdInput = (o: Observation) =>
          o.elements.some(
            (e) =>
              e.region !== 'footer' &&
              e.widget !== 'search' &&
              !/\b(search|find|query|city|location|keyword|newsletter|subscribe)\b/i.test(e.name || '') &&
              (e.widget === 'email' ||
                (e.role === 'textbox' &&
                  /\b(email|e-mail|user\s*name|login|phone|account)\b/i.test(e.name || '')))
          )
        const hasAuthCtaBtn = (o: Observation) =>
          o.elements.some(
            (e) =>
              e.region !== 'header' &&
              e.region !== 'footer' &&
              ['button', 'submit', 'link', 'div', 'span'].includes(e.role) &&
              /\b(continue|next|sign\s*in|log\s*in|login|sign\s*up|join(?:\s+\w+)?)\b/i.test(
                e.name || ''
              ) &&
              !/\b(google|facebook|apple|github|microsoft|linkedin)\b/i.test(e.name || '')
          )
        const authHeadingRe = /\b(sign\s*in|log\s*in|sign\s*up|register|password|otp|verify)\b/i
        const preHeadingSet = new Set(pre.headings.map((h) => h.trim().toLowerCase()))
        const newPasswordAppeared =
          !pre.elements.some((e) => e.widget === 'password') &&
          post.elements.some((e) => e.widget === 'password')
        const newAuthPairAppeared =
          (!hasAuthIdInput(pre) || !hasAuthCtaBtn(pre)) && hasAuthIdInput(post) && hasAuthCtaBtn(post)
        const newAuthHeadingAppeared = post.headings.some(
          (h) => authHeadingRe.test(h) && !preHeadingSet.has(h.trim().toLowerCase())
        )
        const authFormOpened =
          !openedNewOverlay &&
          !modalViewSwitched &&
          (newPasswordAppeared || newAuthPairAppeared || newAuthHeadingAppeared)

        let inPageNavigated = false
        let postPath = post.pathname || '/'
        try {
          const preUrl = new URL(pre.url)
          const postUrl = new URL(post.url)
          inPageNavigated = preUrl.pathname !== postUrl.pathname || preUrl.search !== postUrl.search
          postPath = `${postUrl.pathname}${postUrl.search}` || '/'
        } catch {
          inPageNavigated = post.pathname !== pre.pathname || post.url !== pre.url
        }

        const expectedText = (expect.text || '').trim().toLowerCase()
        const inPageTextVisible =
          !openedNewOverlay &&
          !modalViewSwitched &&
          !authFormOpened &&
          !inPageNavigated &&
          Boolean(expectedText) &&
          (() => {
            const toHaystack = (o: Observation) =>
              [
                o.title,
                ...o.headings,
                ...o.alerts,
                ...o.elements.map((e) => e.name || ''),
                o.bodyTextSample || '',
              ]
                .join(' ')
                .toLowerCase()
            if (!toHaystack(post).includes(expectedText)) return false
            return !toHaystack(pre).includes(expectedText) || post.structuralFp !== pre.structuralFp
          })()

        met =
          openedNewOverlay ||
          modalViewSwitched ||
          authFormOpened ||
          inPageNavigated ||
          inPageTextVisible
        detail = openedNewOverlay
          ? `Overlay opened (${post.dialogs[0]?.title || 'Popup'})`
          : modalViewSwitched
            ? `Modal view switched (${post.dialogs[0]?.title || 'updated'})`
            : authFormOpened
              ? 'Auth/form view opened'
              : inPageNavigated
                ? `Navigated to ${postPath} (form/view opened in page)`
                : inPageTextVisible
                  ? `View opened in page ("${expect.text?.trim()}")`
                  : 'No dialog or popup opened'
        break
      }
      case 'dialog_closes':
        met =
          post.dialogs.length < pre.dialogs.length ||
          (pre.hasFloatingPopup && !post.hasFloatingPopup) ||
          (pre.dialogs.length === 0 && post.dialogs.length === 0 && post.fingerprint !== pre.fingerprint)
        detail = met ? 'Overlay closed' : 'Overlay remained open'
        break
      case 'text_appears': {
        const needle = (expect.text || '').toLowerCase()
        if (newlyRevealedPasswordOrOtp && newErrors.length === 0 && clickedTwoStepProgression) {
          met = true
          detail = 'Password/OTP step appeared'
          break
        }
        const bodyText = await page
          .evaluate(() => {
            const body = (document.body?.innerText || '').slice(0, 6000)
            const fieldVals = Array.from(document.querySelectorAll('input, textarea, select'))
              .map((el) => {
                const tag = el.tagName.toLowerCase()
                if (tag === 'select') {
                  const sel = el as HTMLSelectElement
                  return sel.options[sel.selectedIndex]?.text || sel.value || ''
                }
                const inp = el as HTMLInputElement | HTMLTextAreaElement
                const type = (inp.getAttribute('type') || '').toLowerCase()
                if (type === 'hidden' || type === 'password') return ''
                return inp.value || ''
              })
              .filter(Boolean)
            return `${body} ${fieldVals.join(' ')}`
          })
          .catch(() => '')
        const haystack = [
          post.title,
          ...post.headings,
          ...post.alerts,
          ...post.elements.map((e) => e.name),
          ...post.elements.map((e) => e.state.value || ''),
          ...post.tables.flatMap((t) => t.sampleRows.flat()),
          bodyText,
        ]
          .join(' ')
          .toLowerCase()

        const preHaystack = [
          pre.title,
          ...pre.headings,
          ...pre.alerts,
          ...pre.elements.map((e) => e.name),
          pre.bodyTextSample || '',
        ]
          .join(' ')
          .toLowerCase()

        const rawAlreadyInPre = Boolean(needle && preHaystack.includes(needle))
        const preHasForgotPwdOnly =
          needle.trim() === 'password' &&
          !pre.elements.some((e) => e.widget === 'password') &&
          pre.elements.some((e) => /\bforgot\s+password\b/i.test(e.name || ''))
        const postHasPwdInput = post.elements.some((e) => e.widget === 'password')
        const foundNow =
          (needle ? haystack.includes(needle) : post.fingerprint !== pre.fingerprint) ||
          (preHasForgotPwdOnly && postHasPwdInput)
        const alreadyInPre = rawAlreadyInPre && !(preHasForgotPwdOnly && postHasPwdInput)

        if (foundNow && alreadyInPre) {
          const preFieldKeys = pre.formState.map((s) => s.split(':')[0]).join(',')
          const postFieldKeys = post.formState.map((s) => s.split(':')[0]).join(',')
          const preElKeys = new Set(pre.elements.map((e) => `${e.region}|${e.role}|${e.name}`))
          const revealedNewControls = post.elements.some(
            (e) =>
              (e.region === 'main' || e.region === 'modal' || e.region === 'popup') &&
              !preElKeys.has(`${e.region}|${e.role}|${e.name}`)
          )
          const progressed =
            post.pathname !== pre.pathname ||
            post.wizardStep !== pre.wizardStep ||
            preFieldKeys !== postFieldKeys ||
            pre.headings.join('|') !== post.headings.join('|') ||
            post.dialogs.length !== pre.dialogs.length ||
            revealedNewControls ||
            newlyRevealedPasswordOrOtp
          const newErr = formattedNewError || newErrors[0] || null

          if (progressed && !newErr) {
            met = true
            detail = `Progressed and confirmed "${expect.text}"`
          } else {
            met = false
            detail = newErr
              ? `Website error: "${newErr}"`
              : `Text "${expect.text}" was already on page and step did not advance`
          }
        } else {
          met = foundNow
          detail = met ? `Visible text "${expect.text || 'update'}" confirmed` : `Expected "${expect.text}" not visible`
        }
        if (!met && needle.trim().length > 0) {
          const preAlertSet = new Set(pre.alerts.map(normFeedbackMsg))
          const newAlerts = post.alerts.filter((a) => {
            const norm = normFeedbackMsg(a)
            return Boolean(norm) && !preAlertSet.has(norm)
          })
          if (
            newAlerts.length > 0 &&
            newErrors.length === 0 &&
            sameOriginFailedReqs.length === 0
          ) {
            const alertErrorGuardRe =
              /\b(error|fail(?:ed|ure)?|invalid|required|denied|unable|cannot|can'?t|not\s+(?:found|valid|allowed|available|updated|saved|created|added|deleted|removed|published|submitted|completed|confirmed)|forbidden|unauthorized|expired)\b/i
            const positiveConfirmationRe =
              /\b(success(?:fully)?|updated|saved|created|added|deleted|removed|published|submitted|completed|confirmed|thank\s+you|thanks)\b/i
            const stopWords = new Set([
              'the',
              'and',
              'for',
              'has',
              'have',
              'had',
              'been',
              'was',
              'were',
              'are',
              'will',
              'your',
              'you',
              'with',
              'from',
              'this',
              'that',
            ])
            const candidateAlerts = newAlerts.filter((a) => !alertErrorGuardRe.test(a))
            if (candidateAlerts.length > 0 && !alertErrorGuardRe.test(needle)) {
              const rawNeedleTokens: string[] = needle.match(/[a-z0-9]{3,}/g) ?? []
              const needleTokens = Array.from(
                new Set(rawNeedleTokens.filter((w) => !stopWords.has(w)))
              )
              const needleIsPositive = positiveConfirmationRe.test(needle)
              const matchedAlert = candidateAlerts.find((alert) => {
                const alertLower = alert.toLowerCase()
                if (needleTokens.length >= 2) {
                  const alertWords: string[] = alertLower.match(/[a-z0-9]+/g) ?? []
                  const allTokensMatch = needleTokens.every((tok) =>
                    alertWords.some(
                      (w) => w === tok || w.startsWith(tok) || (w.length >= 5 && tok.startsWith(w))
                    )
                  )
                  if (allTokensMatch) return true
                }
                if (needleIsPositive && positiveConfirmationRe.test(alertLower)) {
                  return true
                }
                return false
              })
              if (matchedAlert) {
                met = true
                detail = `Confirmed via alert: "${matchedAlert.replace(/\s+/g, ' ').trim()}"`
              }
            }
          }
        }
        break
      }
      case 'text_disappears': {
        const needle = (expect.text || '').toLowerCase()
        const haystack = [
          post.title,
          ...post.headings,
          ...post.alerts,
          ...post.elements.map((e) => e.name),
          ...post.tables.flatMap((t) => t.sampleRows.flat()),
          post.bodyTextSample || '',
        ]
          .join(' ')
          .toLowerCase()
        met = needle ? !haystack.includes(needle) : post.fingerprint !== pre.fingerprint
        detail = met ? `Text "${expect.text || ''}" disappeared` : `Text "${expect.text}" still visible`
        break
      }
      case 'rows_change': {
        const hasTables = pre.tables.length > 0 || post.tables.length > 0
        const preRows = pre.tables.map((t) => t.rowCount).join(',')
        const postRows = post.tables.map((t) => t.rowCount).join(',')
        const preTotalRows = pre.tables.reduce((sum, t) => sum + t.rowCount, 0)
        const postTotalRows = post.tables.reduce((sum, t) => sum + t.rowCount, 0)
        const rowCountChanged = preRows !== postRows
        const rowsDecreased = hasTables && postTotalRows < preTotalRows

        const tableSampleSig = (o: Observation) =>
          o.tables
            .map((t) =>
              t.sampleRows
                .map((r) => r.map((c) => c.replace(/\s+/g, ' ').trim().toLowerCase()).join('|'))
                .join('||')
            )
            .join('###')
        const tableContentChanged = hasTables && tableSampleSig(pre) !== tableSampleSig(post)

        const mainNonOverlaySig = (o: Observation) =>
          o.elements
            .filter((e) => !e.inDialog && e.region === 'main')
            .map((e) => `${e.role}|${e.name}|${e.hrefPath || ''}|${e.actionHint || ''}`)
            .join(';')
        const mainContentChanged = mainNonOverlaySig(pre) !== mainNonOverlaySig(post)

        const openedNewDialog = post.dialogs.length > pre.dialogs.length
        const hasConfirmBtns = (o: Observation) => {
          const scopeEls = o.elements.filter(
            (e) => e.inDialog || e.region === 'modal' || e.region === 'popup' || e.region === 'overlay'
          )
          const hasYes = scopeEls.some((e) => /\b(yes|confirm|ok|proceed|delete|remove)\b/i.test(e.name || ''))
          const hasCancel = scopeEls.some((e) => /\b(no|cancel|close)\b/i.test(e.name || ''))
          return hasYes && hasCancel
        }
        const openedConfirmPopup =
          !openedNewDialog &&
          ((post.hasFloatingPopup && !pre.hasFloatingPopup) || (!hasConfirmBtns(pre) && hasConfirmBtns(post))) &&
          hasConfirmBtns(post)

        const isDeleteAction = Boolean(
          ctx?.isDestructiveItem ||
            ctx?.actionSummaries?.some((s) =>
              /\b(?:Clicked|Selected)\s+"[^"]*\b(?:delete|remove|trash|destroy|purge)\b[^"]*"/i.test(s)
            ) ||
            /\b(?:delete|remove|trash|destroy|purge)\b/i.test(ctx?.submitLabel || '')
        )

        const targetNeedle = (expect.text || '').trim().toLowerCase()
        const postTableHaystack = [
          ...post.tables.flatMap((t) => t.sampleRows.flat()),
          ...post.elements
            .filter((e) => !e.inDialog && e.region === 'main')
            .map((e) => `${e.name || ''} ${e.rowContext || ''}`),
          post.bodyTextSample || '',
        ]
          .join(' ')
          .toLowerCase()
        const targetTextStillPresent = Boolean(targetNeedle && postTableHaystack.includes(targetNeedle))

        if ((openedNewDialog || openedConfirmPopup) && !rowsDecreased && (!tableContentChanged || isDeleteAction)) {
          met = false
          openedConfirmOverlayOnRowsChange = true
          const dlgTitle = post.dialogs[0]?.title || 'Confirmation dialog'
          detail = `Confirmation modal opened ("${dlgTitle}") — rows remained unchanged (${preRows || 'list'} -> ${postRows || 'list'}); confirm the dialog to complete deletion`
        } else if (isDeleteAction) {
          if (hasTables) {
            if (!rowsDecreased && (targetTextStillPresent || !tableContentChanged)) {
              met = false
              detail = targetTextStillPresent
                ? `Table rows remained unchanged (${preRows} -> ${postRows}) and target "${expect.text?.trim()}" is still present — deletion not completed`
                : `Table rows remained unchanged (${preRows} -> ${postRows}) — deletion not completed`
            } else if (targetTextStillPresent) {
              met = false
              detail = `Target "${expect.text?.trim()}" is still present after delete (${preRows} -> ${postRows}) — deletion not completed`
            } else {
              met = rowsDecreased || tableContentChanged
              detail = met
                ? `Table rows updated after deletion (${preRows} -> ${postRows})`
                : `Table rows remained unchanged (${preRows} -> ${postRows}) — deletion not completed`
            }
          } else if (targetTextStillPresent || !mainContentChanged) {
            met = false
            detail = targetTextStillPresent
              ? `Target "${expect.text?.trim()}" is still present in the list — deletion not completed`
              : 'List items remained unchanged — deletion not completed'
          } else {
            met = true
            detail = 'List items updated after deletion'
          }
        } else if (hasTables) {
          met = rowCountChanged || tableContentChanged || mainContentChanged
          detail = met
            ? `Table rows updated (${preRows} -> ${postRows})`
            : `Table rows unchanged (${preRows} -> ${postRows})`
        } else {
          met = mainContentChanged
          detail = met ? 'List items updated' : 'List items unchanged'
        }
        break
      }
      case 'state_toggles':
        if (newlyRevealedPasswordOrOtp && newErrors.length === 0 && clickedTwoStepProgression) {
          met = true
          detail = 'Password/OTP step appeared'
        } else {
          met = post.fingerprint !== pre.fingerprint
          detail = met ? `UI state updated (${diffSummary})` : 'UI state did not change'
        }
        break
      case 'validation_error':
        if (newErrors.length > 0) {
          met = true
          detail = `Validation feedback shown: "${formattedNewError || formatSiteErrors(newErrors)}"`
        } else {
          nativeValidityCache = await checkNativeBrowserValidation(page, ctx?.submitFormAgentId)
          if (
            nativeValidityCache.hasForm &&
            !nativeValidityCache.valid &&
            matchesNativeValidationExpectation(expect, nativeValidityCache)
          ) {
            met = true
            detail = `Native browser validation triggered${nativeValidityCache.message ? ` (${nativeValidityCache.message})` : ''}`
          } else {
            met = false
            detail =
              nativeValidityCache.hasForm && !nativeValidityCache.valid
                ? `Blocked by native browser validation${nativeValidityCache.message ? ` (${nativeValidityCache.message})` : ''}`
                : 'No validation error shown'
          }
        }
        break
      case 'no_change':
        met = post.pathname === pre.pathname
        detail = met ? 'Page stayed on expected route' : `Unexpected redirect to ${post.pathname}`
        break
    }
  }

  await evaluateExpect()

  if (!met && !ctx?.isSubmission && (expect.kind === 'text_appears' || expect.kind === 'url_changes')) {
    await page.waitForTimeout(450).catch(() => {})
    const liveUrl = new URL(page.url())
    const livePath = `${liveUrl.pathname}${liveUrl.search}`
    if (expect.kind === 'url_changes' && livePath !== pre.pathname) {
      met = true
      detail = `Navigated to ${livePath}`
    } else if (expect.kind === 'text_appears' && expect.text && !detail.includes('already on page')) {
      const needle = expect.text.toLowerCase()
      const preTextHaystack = [
        pre.title,
        ...pre.headings,
        ...pre.alerts,
        ...pre.elements.map((e) => e.name),
        pre.bodyTextSample || '',
      ]
        .join(' ')
        .toLowerCase()
      const preHasForgotPwdOnly =
        needle.trim() === 'password' &&
        !pre.elements.some((e) => e.widget === 'password') &&
        pre.elements.some((e) => /\bforgot\s+password\b/i.test(e.name || ''))
      const postHasPwdInput = post.elements.some((e) => e.widget === 'password')
      const wasAlreadyInPre =
        Boolean(needle && preTextHaystack.includes(needle)) && !(preHasForgotPwdOnly && postHasPwdInput)
      const bodyText = await page
        .evaluate(() => {
          const body = document.body?.innerText || ''
          const fieldVals = Array.from(document.querySelectorAll('input, textarea, select'))
            .map((el) => {
              const tag = el.tagName.toLowerCase()
              if (tag === 'select') {
                const sel = el as HTMLSelectElement
                return sel.options[sel.selectedIndex]?.text || sel.value || ''
              }
              const inp = el as HTMLInputElement | HTMLTextAreaElement
              const type = (inp.getAttribute('type') || '').toLowerCase()
              if (type === 'hidden' || type === 'password') return ''
              return inp.value || ''
            })
            .filter(Boolean)
          return `${body} ${fieldVals.join(' ')}`.toLowerCase()
        })
        .catch(() => '')
      const postObsVals = post.elements.map((e) => (e.state.value || '').toLowerCase()).join(' ')
      if (bodyText.includes(needle) || postObsVals.includes(needle) || (preHasForgotPwdOnly && postHasPwdInput)) {
        const sameRoute = post.pathname === pre.pathname
        const noNewDialog = post.dialogs.length === pre.dialogs.length
        const noNewHeading = pre.headings.join('|') === post.headings.join('|')
        const noProgression = post.fingerprint === pre.fingerprint || wasAlreadyInPre
        if (sameRoute && noNewDialog && noNewHeading && noProgression) {
          met = false
          detail = `Text "${expect.text}" was already on page and step did not advance`
        } else {
          met = true
          detail = `Visible text "${expect.text}" confirmed after render`
        }
      }
    }
  }

  // Recognize clean in-page AJAX login / overlay completion when URL stays on the same route
  if (!met && !ctx?.isSubmission && expect.kind === 'url_changes') {
    const nonDialogSig = (o: Observation) =>
      o.elements
        .filter((e) => !e.inDialog && (e.region === 'header' || e.region === 'main'))
        .map((e) => `${e.region}|${e.role}|${e.name}`)
        .join(';')
    const hadLoginPasswordInDialog = pre.elements.some((e) => e.inDialog && e.widget === 'password')
    const hasPasswordAfterClose = post.elements.some((e) => e.widget === 'password')
    const pageChromeChanged = nonDialogSig(pre) !== nonDialogSig(post)
    if (
      pre.dialogs.length > post.dialogs.length &&
      hadLoginPasswordInDialog &&
      !hasPasswordAfterClose &&
      pageChromeChanged &&
      newErrors.length === 0 &&
      sameOriginFailedReqs.length === 0
    ) {
      met = true
      detail = `Overlay closed cleanly after action (in-page login/update on ${post.pathname})`
    }
  }

  // Tightened in-place fallback: ONLY pass when structural auth/form/dialog/heading controls newly appeared
  if (
    !met &&
    !ctx?.isSubmission &&
    (expect.kind === 'url_changes' || expect.kind === 'dialog_opens') &&
    newErrors.length === 0 &&
    sameOriginFailedReqs.length === 0 &&
    post.telemetry.consoleErrors.length === 0
  ) {
    const preFormCtrlKeys = new Set(
      pre.elements
        .filter((e) =>
          ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role) ||
          e.widget === 'password' ||
          e.widget === 'otp_group' ||
          e.inDialog
        )
        .map((e) => `${e.region}|${e.role}|${e.widget || ''}|${e.name}`)
    )
    const revealedStructuralControls = post.elements.some(
      (e) =>
        (e.region === 'main' || e.region === 'modal' || e.region === 'popup') &&
        (['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role) ||
          e.widget === 'password' ||
          e.widget === 'otp_group' ||
          e.inDialog) &&
        !preFormCtrlKeys.has(`${e.region}|${e.role}|${e.widget || ''}|${e.name}`)
    )
    const preHeadSet = new Set(pre.headings.map((h) => h.trim().toLowerCase()))
    const revealedNewHeading = post.headings.some((h) => {
      const clean = h.trim()
      return (
        clean.length >= 3 &&
        !/^\d+$/.test(clean) &&
        !preHeadSet.has(clean.toLowerCase())
      )
    })
    const openedStructOverlay =
      post.dialogs.length > pre.dialogs.length || post.forms.length > pre.forms.length

    if (openedStructOverlay || revealedStructuralControls || revealedNewHeading) {
      met = true
      detail = `UI updated in-place (${diffSummary})`
    }
  }

  const urlChanged = post.pathname !== pre.pathname || post.url !== pre.url
  const isErrorPage =
    /\b(404|403|500|502|503|not\s+found|server\s+error|something\s+went\s+wrong|access\s+denied)\b/i.test(
      `${post.title} ${post.headings.slice(0, 2).join(' ')}`
    )
  const routeChangedCleanly = urlChanged && !isErrorPage

  // Do not false-fail text_appears when a clean route navigation succeeded with zero errors
  if (!met && !ctx?.isSubmission && expect.kind === 'text_appears') {
    const preBase = pre.pathname.split('?')[0]
    const postBase = post.pathname.split('?')[0]
    const hasMutatingOrServerFailure = sameOriginFailedReqs.some(
      (r) => r.status >= 500 || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method.toUpperCase())
    )
    if (
      postBase !== preBase &&
      !isErrorPage &&
      newErrors.length === 0 &&
      !hasMutatingOrServerFailure
    ) {
      met = true
      detail = `Navigated to ${post.pathname}`
    }
  }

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

    const hasLoginDialogPre = pre.dialogs.some(
      (d) =>
        /\b(log\s*in|sign\s*in|login|auth)\b/i.test(d.title || '') &&
        !/\b(regist\w*|sign[\s-]*up|create\s+account)\b/i.test(d.title || '')
    )
    const isLoginFormPre =
      Boolean(ctx.isPostRegLoginVerify) ||
      hasLoginDialogPre ||
      isAuthViewPre ||
      /\b(log\s*in|sign\s*in)\b/i.test(label)

    if (ctx.isPostRegLoginVerify || (ctx.isRegistrationGoal && isLoginFormPre)) {
      const has5xxServerError =
        failedSubmissionReqs.some((r) => r.status >= 500) ||
        sameOriginFailedReqs.some((r) => r.status >= 500)
      if (!has5xxServerError) {
        const unverifiedCandidates = [
          ...newErrors,
          ...postErrors,
          ...postFeedback.statuses,
          ...postFeedback.successes,
          ...post.alerts,
          ...post.telemetry.dialogMessages,
          ...(post.visibleValidationHints ?? []),
          ...postInlineErrors,
        ]
        let rawUnverifiedMatch = unverifiedCandidates.find((c) => ACCOUNT_UNVERIFIED_RE.test(c))
        if (!rawUnverifiedMatch) {
          const preBodyLower = (pre.bodyTextSample || '').toLowerCase()
          const postSegments = (post.bodyTextSample || '')
            .split(/[\r\n]+|(?<=[.!?])\s+/)
            .map((s) => s.trim())
            .filter((s) => s.length >= 4 && !preBodyLower.includes(s.toLowerCase()))
          rawUnverifiedMatch = postSegments.find((s) => ACCOUNT_UNVERIFIED_RE.test(s))
        }
        if (!rawUnverifiedMatch) {
          const liveBody = await page
            .evaluate(() => (document.body?.innerText || '').slice(0, 4000))
            .catch(() => '')
          const preBodyLower = (pre.bodyTextSample || '').toLowerCase()
          const liveSegments = liveBody
            .split(/[\r\n]+|(?<=[.!?])\s+/)
            .map((s) => s.trim())
            .filter((s) => s.length >= 4 && !preBodyLower.includes(s.toLowerCase()))
          rawUnverifiedMatch = liveSegments.find((s) => ACCOUNT_UNVERIFIED_RE.test(s))
        }
        if (rawUnverifiedMatch) {
          const formattedError = formatSiteError(rawUnverifiedMatch)
          if (formattedError) {
            return {
              verdict: 'met',
              detail: `Account creation confirmed via login check — Website error: "${formattedError}"`,
              diffSummary,
              findings,
              submissionVerified: true,
              hasNewPositiveFeedback: true,
            }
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
    } else if (failedSubmissionReqs.length > 0 || newErrors.length > 0) {
      const serverErrRe = /\b(something\s+went\s+wrong|internal\s+server\s+error|server\s+error|500)\b/i
      const serverFailedReq =
        failedSubmissionReqs.find((r) => r.status === 0 || r.status >= 500) ||
        sameOriginFailedReqs.find((r) => r.status === 0 || r.status >= 500)
      const validationMsg = formattedNewError || (newErrors.length > 0 ? formatSiteErrors(newErrors) : '')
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
      return {
        verdict: 'met',
        detail: 'Registration submitted — email verification required',
        diffSummary,
        findings,
        submissionVerified: true,
        hasNewPositiveFeedback: true,
      }
    } else {
      const http200Rejection = await findHttp200SubmissionRejection(
        page,
        pre,
        post,
        postFeedback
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
        routeChangedCleanly ||
        modalClosedWithPositive ||
        (ctx.isPostRegLoginVerify && modalClosed && !post.elements.some((e) => e.widget === 'password'))
      ) {
        if (expect.kind !== 'validation_error') {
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
          const postValidationCandidates = [
            ...post.alerts,
            ...post.elements.map((e) => e.inlineError || ''),
            ...post.elements.map((e) => e.constraints?.validationMessage || ''),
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
          const extractFailedReqRejection = (req: TelemetryRequestEntry): string | null => {
            const rec = req as TelemetryRequestEntry & Record<string, unknown>
            const snippets = [
              rec.responseJson,
              rec.responseBody,
              rec.responseSnippet,
              rec.responseText,
              rec.response,
              rec.body,
              rec.data,
            ]
            for (const cand of snippets) {
              if (!cand) continue
              let obj: Record<string, unknown> | null = null
              let text = ''
              if (typeof cand === 'string') {
                text = cand.trim()
                if (text.startsWith('{') || text.startsWith('[')) {
                  try {
                    const parsed = JSON.parse(text)
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                      obj = parsed as Record<string, unknown>
                    }
                  } catch {
                    // keep plain text snippet
                  }
                }
              } else if (typeof cand === 'object' && !Array.isArray(cand)) {
                obj = cand as Record<string, unknown>
              }
              if (obj) {
                const hasBoolFalse = obj.status === false || obj.success === false
                const errVal = obj.error ?? obj.errors
                const hasNonEmptyError =
                  (typeof errVal === 'string' && errVal.trim().length > 0) ||
                  (Array.isArray(errVal) && errVal.length > 0) ||
                  (Boolean(errVal) && typeof errVal === 'object' && Object.keys(errVal as object).length > 0)
                if (hasBoolFalse || hasNonEmptyError) {
                  if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim()
                  if (typeof errVal === 'string' && errVal.trim()) return errVal.trim()
                  if (Array.isArray(errVal) && typeof errVal[0] === 'string' && errVal[0].trim()) {
                    return errVal[0].trim()
                  }
                  return JSON.stringify(obj).slice(0, 180)
                }
              } else if (
                text &&
                (/(?:"status"|"success")\s*:\s*false\b/i.test(text) ||
                  /(?:"error"|"errors")\s*:\s*(?:"[^"]+"|\[[^\]]+\]|\{[^}]+\})/i.test(text))
              ) {
                return text.slice(0, 180)
              }
            }
            return null
          }
          const reqRejection =
            sameOriginMutatingSuccess.map(extractFailedReqRejection).find(Boolean) || null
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
        }

        met = true
        submissionVerdictOverride = 'met'
        submissionVerified = true
        const evParts: string[] = []
        if (sameOriginMutatingSuccess.length > 0) {
          const req = sameOriginMutatingSuccess[0]
          evParts.push(`${req.method} HTTP ${req.status}`)
        }
        if (routeChangedCleanly) evParts.push(`navigated to ${post.pathname}`)
        if (modalClosedWithPositive) evParts.push(`modal closed: "${newSuccesses[0]}"`)
        detail = `Submitted "${label}" (${evParts.join('; ')})`
      } else if (sameOriginMutatingReqs.length === 0) {
        const nativeValidity =
          nativeValidityCache ?? (await checkNativeBrowserValidation(page, ctx.submitFormAgentId))

        if (nativeValidity.hasForm && !nativeValidity.valid) {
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
          met = false
          submissionVerdictOverride = 'unclear'
          detail = `Clicked "${label}" — no confirmed submission response, navigation, or error (${diffSummary})`
        }
      } else {
        met = false
        submissionVerdictOverride = 'unclear'
        detail = `Clicked "${label}" — submission request did not confirm completion (${diffSummary})`
      }
    }
  }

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

  if (!ctx?.isSubmission && expect.kind !== 'validation_error') {
    const triggeredSubmitOrClick = Boolean(
      ctx?.actionSummaries?.some((s) => /\b(?:Clicked|Pressed\s+"Enter")\b/i.test(s))
    )
    if (formattedNewError && triggeredSubmitOrClick && !routeChangedCleanly) {
      met = false
      detail = `Website error: "${formattedNewError}"`
    } else if (!met && formattedNewError && !/^Website error:/i.test(detail)) {
      detail =
        !detail || /^UI state did not change$/i.test(detail)
          ? `Website error: "${formattedNewError}"`
          : `Website error: "${formattedNewError}" (${detail})`
    } else if (!met && !formattedNewError && postErrors.length > 0 && /^UI state did not change$/i.test(detail)) {
      const formattedActiveErr = formatSiteErrors(postErrors)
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
    post.fingerprint !== pre.fingerprint &&
    post.telemetry.consoleErrors.length === 0 &&
    sameOriginFailedReqs.length === 0
  ) {
    verdict = 'unclear'
    detail = `${detail} — however UI updated (${diffSummary})`
  }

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

  return {
    verdict,
    detail,
    diffSummary,
    findings,
    submissionVerified,
    hasNewPositiveFeedback: newSuccesses.length > 0,
  }
}
