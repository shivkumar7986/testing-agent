// DOM feedback collectors, HTTP-200 rejection scanners, unavailable-notice detectors, and native validity checks.
// Edit this file when adjusting toast/alert selectors, HTTP-200 error scanning, or HTML5 constraint inspection.
import type { Page } from 'playwright'
import type { AgentExpect } from '@testing-agent/shared'
import {
  formatSiteError,
  isStaticAuthSwitchPrompt,
  looksLikeFormDump,
} from '../authController'
import type { Observation } from '../observe'
import type { TelemetryRequestEntry } from '../telemetry'
import {
  ACCOUNT_UNVERIFIED_RE,
  BENIGN_ALREADY_PROMPT_RE,
  ERROR_FEEDBACK_RE,
  FEATURE_UNAVAILABLE_RE,
  HTTP200_SUBMISSION_REJECTION_RE,
  NATIVE_VALIDATION_KEYWORD_RE,
  POSITIVE_FEEDBACK_RE,
  type NativeValidityCheck,
  type PageFeedback,
  type VerifyContext,
} from './types'

// --- Formatting & Normalization ---

/** Normalizes a feedback message for case-insensitive deduplication. */
export function normFeedbackMsg(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Deduplicates and formats up to `maxItems` site error strings into a concise summary (`<= maxLen` chars). */
export function formatSiteErrors(errors: string[], maxItems = 2, maxLen = 220): string {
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
  if (joined.length <= maxLen) return joined
  return out.length > 1 ? joined.slice(0, maxLen - 3).replace(/[;,\s]+$/, '') + '...' : formatSiteError(out[0])
}

// --- HTTP-200 & Response Rejection Scanners ---

/** Returns true if a snippet looks like an HTTP-200 rejection banner (only exempting unverified notices on registration). */
function isHttp200RejectionText(
  raw: string,
  maxLen = 600,
  allowAccountUnverified = false
): boolean {
  const txt = raw.replace(/\s+/g, ' ').trim()
  if (txt.length < 4 || txt.length > maxLen) return false
  if (allowAccountUnverified && ACCOUNT_UNVERIFIED_RE.test(txt)) return false
  if (BENIGN_ALREADY_PROMPT_RE.test(txt)) return false
  if (isStaticAuthSwitchPrompt(txt) || looksLikeFormDump(txt)) return false
  return HTTP200_SUBMISSION_REJECTION_RE.test(txt)
}

/** Normalizes an HTTP-200 rejection message via `formatSiteError` with a 220-char fallback. */
function cleanHttp200RejectionMessage(raw: string): string {
  const cleaned = formatSiteError(raw)
  if (cleaned) return cleaned
  return raw.replace(/\s+/g, ' ').trim().slice(0, 220)
}

/** Scans post-action feedback, body diffs, alerts, and modals for backend rejections returned inside HTTP 200 responses. */
export async function findHttp200SubmissionRejection(
  page: Page,
  pre: Observation,
  post: Observation,
  postFeedback: PageFeedback,
  opts?: { allowAccountUnverified?: boolean }
): Promise<string | null> {
  const allowAccountUnverified = Boolean(opts?.allowAccountUnverified)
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
    if (isHttp200RejectionText(candidate, 600, allowAccountUnverified)) {
      return cleanHttp200RejectionMessage(candidate)
    }
  }

  const preBodyLower = (pre.bodyTextSample || '').toLowerCase()
  const postSegments = (post.bodyTextSample || '')
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && !preBodyLower.includes(s.toLowerCase()))
  for (const seg of postSegments) {
    if (isHttp200RejectionText(seg, 220, allowAccountUnverified)) {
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
      ({
        reSource,
        reFlags,
        unverifiedSource,
        unverifiedFlags,
        benignSource,
        benignFlags,
        exemptUnverified,
      }) => {
        const rejectRe = new RegExp(reSource, reFlags)
        const unverifiedRe = new RegExp(unverifiedSource, unverifiedFlags)
        const benignRe = new RegExp(benignSource, benignFlags)

        const isFormOrModalContainer = (el: Element): boolean => {
          if (
            el.tagName === 'FORM' ||
            el.matches(
              'dialog, [role="dialog"], [aria-modal="true"], .modal, .modal-dialog, .modal-content, .modal-body, .jconfirm, .swal2-modal'
            )
          ) {
            return true
          }
          if (el.querySelector('form')) return true
          if (
            el.querySelectorAll(
              'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea'
            ).length >= 2
          ) {
            return true
          }
          if (el.querySelectorAll('label').length >= 2) return true
          return false
        }

        const isMatch = (raw: string): boolean => {
          const txt = raw.replace(/\s+/g, ' ').trim()
          if (txt.length < 4 || txt.length > 220) return false
          if ((txt.match(/\*/g) || []).length >= 2) return false
          if (exemptUnverified && unverifiedRe.test(txt)) return false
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
          if (!isVis(el) || isFormOrModalContainer(el)) continue
          const txt = cleanText(el)
          if (txt.length <= 220) {
            addIfMatches(explicitMatches, seenExplicit, txt)
          } else {
            for (const child of Array.from(
              el.querySelectorAll('p, span, div, li, label, h1, h2, h3, h4, h5')
            )) {
              if (child.closest('button, a') || !isVis(child) || isFormOrModalContainer(child)) continue
              if (child.querySelector('input:not([type="hidden"]), select, textarea')) continue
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
          if (!isFormOrModalContainer(container)) {
            const containerTxt = cleanText(container)
            if (containerTxt.length <= 220 && isMatch(containerTxt)) {
              const red = isRedErrorColor(container)
              addIfMatches(red ? explicitMatches : modalMatches, red ? seenExplicit : seenModal, containerTxt)
            }
          }
          for (const child of Array.from(
            container.querySelectorAll('p, span, div, li, label, h1, h2, h3, h4, h5')
          )) {
            if (child.closest('button, a') || !isVis(child) || isFormOrModalContainer(child)) continue
            if (child.querySelector('input:not([type="hidden"]), select, textarea')) continue
            const childTxt = cleanText(child)
            if (childTxt.length > 220 || !isMatch(childTxt)) continue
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
        exemptUnverified: allowAccountUnverified,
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

/** Extracts an application-level rejection message from a 2xx telemetry response payload (`status: false` / `error`). */
export function extractFailedReqRejection(req: TelemetryRequestEntry): string | null {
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

// --- Visible Feedback & Unavailable Notice Collectors ---

/** Collects visible alert banners, inline form errors, and toasts from the DOM into `errors`, `successes`, and `statuses`. */
export async function collectFeedback(page: Page): Promise<PageFeedback> {
  return page
    .evaluate(() => {
        const explicitErrorSelectors = [
        '.alert-danger',
        '.alert-error',
        '.invalid-feedback',
        '.invalid',
        '.error-message',
        '.form-error',
        '.field-error',
        '.err',
        '.validation',
        '.help-block',
        'label.error',
        'span.error',
        'p.error',
        'div.error',
        'small.text-danger',
        'p.text-danger',
        'span.text-danger',
        'div.text-danger',
        '[class*="text-red-"]',
        '[class*="field-error" i]',
        '[class*="validation" i]',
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
        /\b(error|fail(?:ed|ure)?|invalid|required|missing|incorrect|wrong|denied|unauthorized|unable|must\s+(?:\d+|be|contain|have|include|match)|should\s+(?:be|contain|have|include)|cannot|can'?t|not\s+(?:valid|allowed|found|match|registered)|already\s+(?:exists?|taken|registered|in\s+use|applied|submitted)|duplicate\s+(?:email|entry|application)|too\s+(?:short|long)|at\s+least|at\s+most|characters?\s+long|space\s+not\s+allowed|please\s+(?:enter|provide|select|fill|check|fix|correct)|does\s+not\s+match|didn'?t\s+match|expired|weak|blocked)\b/i
      const regEmailVerifyRe =
        /verification\s+(?:email|link)|activation\s+(?:email|link)|check\s+your\s+email|confirm\s+your\s+email|verify\s+your\s+email|account\s+created/i

      const errors: string[] = []
      const successes: string[] = []
      const statuses: string[] = []
      const seenErrors = new Set<string>()
      const seenSuccesses = new Set<string>()
      const seenStatuses = new Set<string>()
      const processedNodes = new Set<Element>()

      const isFormOrModalContainer = (el: Element): boolean => {
        if (
          el.tagName === 'FORM' ||
          el.matches(
            'dialog, [role="dialog"], [aria-modal="true"], .modal, .modal-dialog, .modal-content, .modal-body, .jconfirm, .swal2-modal, .swal2-popup, .swal-modal, .bootbox, .ui-dialog'
          )
        ) {
          return true
        }
        if (el.querySelector('form')) return true
        if (
          el.querySelectorAll(
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'
          ).length >= 2
        ) {
          return true
        }
        if (el.querySelectorAll('label').length >= 2) return true
        return false
      }
      const staticAuthSwitchRe =
        /(?:^|[^a-z])already\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*\?|\balready\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*[:\-–—|]?\s*(?:sign\s*in|log\s*in|login)\b/i
      const fieldLabelTokenRe =
        /\b(?:company(?:\s*\/\s*business)?\s*name|business\s*name|first\s*name|last\s*name|full\s*name|user\s*name|username|e-?mail(?:\s+address)?|phone(?:\s+number)?|mobile(?:\s+number)?|password|confirm\s+password)\b/gi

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
            if (isFormOrModalContainer(el)) continue
            const isSemanticAlert = el.matches(semanticAlertSel)
            if (!isSemanticAlert && (el.children.length > 2 || el.querySelector('input:not([type="hidden"]), select, textarea'))) {
              continue
            }
            const rect = el.getBoundingClientRect()
            const style = window.getComputedStyle(el)
            if (style.display === 'none' || style.visibility === 'hidden' || rect.height === 0) {
              continue
            }
            processedNodes.add(node)

            let txt: string
            if (isSemanticAlert) {
              const clone = el.cloneNode(true) as HTMLElement
              clone
                .querySelectorAll('button, a, svg, script, style, input, select, textarea')
                .forEach((n) => n.remove())
              txt = (clone.textContent || '').replace(/\s+/g, ' ').trim()
            } else {
              txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
            }
            if (/^[*\s]+$/.test(txt) || (txt.match(/\*/g) || []).length >= 2) continue
            if (txt.length < 4 || txt.length > 220) continue
            if (staticAuthSwitchRe.test(txt)) continue
            const matchedLabels = new Set(
              (txt.match(fieldLabelTokenRe) || []).map((m) => m.toLowerCase().replace(/\s+/g, ' '))
            )
            if (matchedLabels.size >= 3) continue

            const isRedErrorColor = (node: Element): boolean => {
              const color = window.getComputedStyle(node).color || ''
              const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?/i)
              if (!m) return false
              if (m[4] !== undefined && parseFloat(m[4]) <= 0.05) return false
              return Number(m[1]) >= 160 && Number(m[2]) <= 95 && Number(m[3]) <= 95
            }
            const hasHelpBlockErrorClass = (node: Element): boolean => {
              let cur: Element | null = node
              for (let depth = 0; depth < 5 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
                if (cur.tagName === 'FORM') break
                const curCls = typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''
                if (/(?:^|[\s_-])(?:errors?|invalid|danger)(?:$|[\s_-])/i.test(curCls)) return true
                cur = cur.parentElement
              }
              return false
            }
            // Skip neutral grey Bootstrap .help-block helper text lacking error styling or error wording
            if (
              el.classList.contains('help-block') &&
              !isRedErrorColor(el) &&
              !hasHelpBlockErrorClass(el) &&
              !errorHintRe.test(txt)
            ) {
              continue
            }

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

/** Detects newly appeared "coming soon" / "under maintenance" dialogs, alerts, or positioned overlays. */
export async function findNewUnavailableNotice(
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

// --- Native HTML5 Form Validation ---

/** Returns true when a `validation_error` expectation aligns with a detected HTML5 native constraint failure. */
export function matchesNativeValidationExpectation(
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

/** Evaluates HTML5 `form.checkValidity()` on the target form and returns the first invalid field's label and message. */
export async function checkNativeBrowserValidation(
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

// --- Post-Submit Native Validation Reset Guard ---

const VALUE_MISSING_MSG_RE =
  /\b(?:fill\s+(?:out|in)\s+this\s+field|required|please\s+select\s+an?\s+(?:item|option)|please\s+check\s+this\s+box|select\s+a\s+file|cannot\s+be\s+(?:empty|blank)|must\s+not\s+be\s+empty)\b/i

const ANALYTICS_BEACON_RE =
  /\b(?:google-analytics|googletagmanager|analytics\.google|doubleclick|facebook\.com\/tr|segment\.io|segment\.com|mixpanel|amplitude|hotjar|clarity\.ms|sentry\.io|datadoghq|posthog|plausible\.io|intercom\.io)\b/i

const POST_SUBMIT_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH'])

/** Inputs for checking whether a post-submit native validity failure is actually a form-reset artifact. */
export interface PostSubmitNativeGuardInput {
  nativeValidity: NativeValidityCheck
  pre: Observation
  post: Observation
  ctx?: VerifyContext
  postFeedback?: PageFeedback
  newSuccesses?: string[]
  hasDangerOrError: boolean
}

/** Result of evaluating whether post-submit native browser validation should be suppressed. */
export interface PostSubmitNativeGuardResult {
  suppress: boolean
  reason?: 'success_feedback' | 'mutating_2xx' | 'form_reset'
  successText?: string
  mutatingReq?: { method: string; status: number }
}

/** Normalizes a form field label or attribute name for cross-source matching. */
function normFieldLabel(raw: string): string {
  return raw
    .replace(/\*/g, ' ')
    .replace(/\((?:required|optional)\)/gi, ' ')
    .replace(/[_-]+/g, ' ')
    .replace(/[^a-z0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** Returns true when two field labels refer to the same input via exact or whole-word match. */
function fieldLabelsMatch(a: string, b: string): boolean {
  const na = normFieldLabel(a)
  const nb = normFieldLabel(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na]
  if (shorter.length < 3) return false
  return ` ${longer} `.includes(` ${shorter} `)
}

/** Returns true for interactive form inputs whose values can be filled and reset on submit. */
function isSubmittableFormField(e: Observation['elements'][number]): boolean {
  if (e.widget === 'search' || e.region === 'header' || e.region === 'footer') return false
  return (
    ['textbox', 'combobox', 'spinbutton'].includes(e.role) ||
    e.widget === 'email' ||
    e.widget === 'password'
  )
}

/** Returns true for text-like form inputs that clear to `""` on a standard form reset. */
function isTextLikeFormField(e: Observation['elements'][number]): boolean {
  if (e.widget === 'search' || e.region === 'header' || e.region === 'footer') return false
  return (
    e.role === 'textbox' ||
    e.role === 'spinbutton' ||
    e.widget === 'email' ||
    e.widget === 'password'
  )
}

/** Extracts labels explicitly filled with non-empty values vs intentionally cleared in this step. */
function parseStepFieldActions(actionSummaries: string[] | undefined): {
  filledLabels: string[]
  clearedLabels: string[]
} {
  const filledLabels: string[] = []
  const clearedLabels: string[] = []
  const removeMatching = (list: string[], label: string) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (fieldLabelsMatch(list[i], label)) list.splice(i, 1)
    }
  }
  const markFilled = (label: string) => {
    removeMatching(clearedLabels, label)
    filledLabels.push(label)
  }
  const markCleared = (label: string) => {
    removeMatching(filledLabels, label)
    clearedLabels.push(label)
  }

  for (const summary of actionSummaries ?? []) {
    const clearDirect = summary.match(/\b(?:Cleared|Emptied)\s+"([^"]+)"/i)
    if (clearDirect) {
      markCleared(clearDirect[1])
      continue
    }
    const clearInto = summary.match(/\b(?:Filled|Typed|Entered|Set)\s+""\s+(?:in|into)\s+"([^"]+)"/i)
    if (clearInto) {
      markCleared(clearInto[1])
      continue
    }
    const clearWith = summary.match(
      /\b(?:Filled|Typed|Entered|Set)\s+"([^"]+)"\s+(?:(?:with|to|:|=)\s*""|\(""\))(?:\s|$)/i
    )
    if (clearWith) {
      markCleared(clearWith[1])
      continue
    }
    const fillInto = summary.match(
      /\b(?:Filled|Typed|Entered)\s+(?:"([^"]+)"|\[secret\])\s+(?:in|into)\s+"([^"]+)"/i
    )
    if (fillInto) {
      if (fillInto[1] !== undefined && fillInto[1].trim().length === 0) {
        markCleared(fillInto[2])
      } else {
        markFilled(fillInto[2])
      }
      continue
    }
    const fillWith = summary.match(
      /\bFilled\s+"([^"]+)"(?:\s+(?:with|to|:|=)\s*(?:"([^"]*)"|\[secret\]))?/i
    )
    if (fillWith) {
      if (fillWith[2] !== undefined && fillWith[2].trim().length === 0) {
        markCleared(fillWith[1])
      } else {
        markFilled(fillWith[1])
      }
      continue
    }
    const selectIn = summary.match(/\bSelected\s+"([^"]+)"\s+(?:in|from|on)\s+"([^"]+)"/i)
    if (selectIn && selectIn[1].trim().length > 0) {
      markFilled(selectIn[2])
    }
  }
  return { filledLabels, clearedLabels }
}

/** Returns the first non-empty `success`-tone feedback captured during the current step. */
export function findCapturedSuccessFeedback(ctx?: VerifyContext): string | null {
  const match = (ctx?.capturedFeedback ?? []).find(
    (ev) => ev.tone === 'success' && ev.text.trim().length > 0
  )
  return match ? match.text.replace(/\s+/g, ' ').trim() : null
}

/** Collects newly captured or newly visible post-action `success`-tone feedback strings. */
export function collectNewSuccessFeedback(
  pre: Observation,
  ctx?: VerifyContext,
  postFeedback?: PageFeedback
): string[] {
  const preAlertSuccesses = pre.alerts.filter(
    (a) => POSITIVE_FEEDBACK_RE.test(a) && !ERROR_FEEDBACK_RE.test(a)
  )
  const preSuccessSet = new Set(
    (ctx?.preFeedback?.successes ?? preAlertSuccesses).map(normFeedbackMsg)
  )
  const out: string[] = []
  const seen = new Set<string>()
  const pushUnique = (raw: string) => {
    const clean = raw.replace(/\s+/g, ' ').trim()
    const norm = normFeedbackMsg(clean)
    if (!norm || seen.has(norm)) return
    seen.add(norm)
    out.push(clean)
  }

  for (const ev of ctx?.capturedFeedback ?? []) {
    if (ev.tone === 'success') pushUnique(ev.text)
  }
  const resolvedPost = postFeedback ?? ctx?.postFeedback
  for (const s of resolvedPost?.successes ?? []) {
    const norm = normFeedbackMsg(s)
    if (norm && !preSuccessSet.has(norm)) pushUnique(s)
  }
  return out
}

/** Returns `2xx` `POST`/`PUT`/`PATCH` requests from the step window (excluding cross-origin analytics beacons). */
export function findConfirmed2xxMutatingReqs(
  ctx?: VerifyContext
): NonNullable<VerifyContext['windowRequests']> {
  return (ctx?.windowRequests ?? []).filter(
    (r) =>
      POST_SUBMIT_MUTATING_METHODS.has(r.method.toUpperCase()) &&
      r.status !== null &&
      r.status >= 200 &&
      r.status < 300 &&
      (r.sameOrigin || !ANALYTICS_BEACON_RE.test(r.url))
  )
}

/** Returns true when a post-submit element's native constraint message is just an empty-field reset artifact. */
export function isResetEmptyFieldConstraint(
  el: Observation['elements'][number],
  pre: Observation,
  ctx?: VerifyContext,
  hasConfirmedSubmitSignal = false
): boolean {
  const valMsg = (el.constraints?.validationMessage || '').trim()
  if (!valMsg || !VALUE_MISSING_MSG_RE.test(valMsg)) return false
  if ((el.state.value || '').trim().length > 0) return false
  if (hasConfirmedSubmitSignal) return true

  const elName = (el.name || '').trim()
  if (!elName) return false
  const { filledLabels, clearedLabels } = parseStepFieldActions(ctx?.actionSummaries)
  if (clearedLabels.some((c) => fieldLabelsMatch(c, elName))) return false
  if (filledLabels.some((lbl) => fieldLabelsMatch(lbl, elName))) return true
  return pre.elements.some(
    (preEl) =>
      isSubmittableFormField(preEl) &&
      fieldLabelsMatch(preEl.name || '', elName) &&
      Boolean((preEl.state.value || '').trim())
  )
}

/** Returns true when `nativeValidity` failed only on empty required fields cleared from a filled state after submit. */
export function isNativeValidationDueToFormReset(
  nativeValidity: NativeValidityCheck,
  pre: Observation,
  post: Observation,
  ctx?: VerifyContext
): boolean {
  if (!nativeValidity.hasForm || nativeValidity.valid) return false
  const valMsg = (nativeValidity.validationMessage || nativeValidity.message || '').trim()
  if (!valMsg || !VALUE_MISSING_MSG_RE.test(valMsg)) return false

  // A still-filled field with a native constraint error (e.g., invalid email) is a genuine block, not a reset.
  const hasNonEmptyInvalidField = post.elements.some(
    (e) =>
      Boolean((e.state.value || '').trim()) &&
      Boolean(e.constraints?.validationMessage?.trim())
  )
  if (hasNonEmptyInvalidField) return false

  const { filledLabels, clearedLabels } = parseStepFieldActions(ctx?.actionSummaries)
  const wasIntentionallyCleared = (name: string) =>
    clearedLabels.some((c) => fieldLabelsMatch(c, name))

  const preFilledFields = pre.elements.filter(
    (e) =>
      isSubmittableFormField(e) &&
      Boolean((e.state.value || '').trim()) &&
      !wasIntentionallyCleared(e.name || '')
  )

  const targetLabel = nativeValidity.label.trim()
  if (targetLabel) {
    if (wasIntentionallyCleared(targetLabel)) return false
    const targetNowNonEmpty = post.elements.some(
      (e) =>
        isSubmittableFormField(e) &&
        fieldLabelsMatch(e.name || '', targetLabel) &&
        Boolean((e.state.value || '').trim())
    )
    if (targetNowNonEmpty) return false

    const filledInStep = filledLabels.some((lbl) => fieldLabelsMatch(lbl, targetLabel))
    const filledInPre = preFilledFields.some((e) => fieldLabelsMatch(e.name || '', targetLabel))
    if (filledInStep || filledInPre) return true
  }

  // Fallback when DOM `name` attribute differs from visible label: check whether all filled text inputs cleared.
  const preFilledTextLabels = preFilledFields
    .filter(isTextLikeFormField)
    .map((e) => e.name || '')
    .filter(Boolean)
  const trackedLabels = [...filledLabels, ...preFilledTextLabels]
  if (trackedLabels.length === 0) return false

  const matchedPostTextFields = post.elements.filter(
    (e) =>
      isTextLikeFormField(e) &&
      trackedLabels.some((lbl) => fieldLabelsMatch(lbl, e.name || ''))
  )
  if (matchedPostTextFields.length === 0) return false
  return matchedPostTextFields.every((e) => !(e.state.value || '').trim())
}

/** Suppresses false post-submit native validation blocks caused by an app resetting its form after a clean submit. */
export function evaluatePostSubmitNativeValidityGuard(
  input: PostSubmitNativeGuardInput
): PostSubmitNativeGuardResult {
  const { nativeValidity, pre, post, ctx, postFeedback, newSuccesses, hasDangerOrError } = input
  if (!ctx?.isSubmission || hasDangerOrError) return { suppress: false }

  const capturedSuccess = findCapturedSuccessFeedback(ctx)
  const resolvedNewSuccess =
    capturedSuccess ||
    newSuccesses?.[0] ||
    collectNewSuccessFeedback(pre, ctx, postFeedback)[0] ||
    null
  if (resolvedNewSuccess) {
    return { suppress: true, reason: 'success_feedback', successText: resolvedNewSuccess }
  }

  const confirmedReq = findConfirmed2xxMutatingReqs(ctx)[0]
  if (confirmedReq && confirmedReq.status !== null) {
    return {
      suppress: true,
      reason: 'mutating_2xx',
      mutatingReq: { method: confirmedReq.method.toUpperCase(), status: confirmedReq.status },
    }
  }

  if (isNativeValidationDueToFormReset(nativeValidity, pre, post, ctx)) {
    const existingSuccess = (postFeedback ?? ctx.postFeedback)?.successes?.[0]
    return { suppress: true, reason: 'form_reset', successText: existingSuccess }
  }

  return { suppress: false }
}
