// Expectation matchers for URL, dialog, text, table rows, UI state toggles, and validation expectations.
// Edit this file when tuning expectation heuristics, `alreadyInPre`/`rows_change` guards, or post-step fallbacks.
import type { Page } from 'playwright'
import type { AgentExpect } from '@testing-agent/shared'
import type { Observation } from '../observe'
import {
  checkNativeBrowserValidation,
  evaluatePostSubmitNativeValidityGuard,
  findCapturedSuccessFeedback,
  formatSiteErrors,
  matchesNativeValidationExpectation,
  normFeedbackMsg,
} from './feedback'
import type { NativeValidityCheck, PageFeedback, VerifyContext } from './types'

// --- Types ---

/** Inputs supplied by `verifyExpectation` to evaluate an `AgentExpect` rule and its non-submission fallbacks. */
export interface ExpectationEvalInput {
  page: Page
  expect: AgentExpect
  pre: Observation
  post: Observation
  ctx?: VerifyContext
  diffSummary: string
  newErrors: string[]
  formattedNewError: string
  sameOriginFailedReqs: Observation['telemetry']['failedRequests']
  isAuthViewPre: boolean
  postFeedback?: PageFeedback
  newSuccesses?: string[]
}

/** Result of evaluating an `AgentExpect` rule along with cached validity and progression signals. */
export interface ExpectationEvalResult {
  met: boolean
  detail: string
  nativeValidityCache?: NativeValidityCheck
  openedConfirmOverlayOnRowsChange: boolean
  routeChangedCleanly: boolean
}

// --- Helpers ---

/** Returns true if an observed element represents a password or OTP verification input. */
function isPasswordOrOtpEl(e: Observation['elements'][number]): boolean {
  return (
    e.widget === 'password' ||
    e.widget === 'otp_group' ||
    (e.role === 'textbox' &&
      /\b(password|passcode|otp|one[- ]time|verification\s*code)\b/i.test(e.name || ''))
  )
}

const HOMEPAGE_PATH_RE = /^\/(index(\.(php|html?|aspx?))?|home)?\/?$/i
const HOME_TARGET_TEXT_RE = /^(?:home|homepage|home\s+page|index|main\s+page)$/i

/** Returns true for `/` and common homepage alias routes such as `/index`, `/index.php`, or `/home`. */
function isHomepagePath(pathname: string): boolean {
  const clean = (pathname || '/').split(/[?#]/)[0] || '/'
  return HOMEPAGE_PATH_RE.test(clean)
}

/** Returns true when two URLs have different query strings. */
function didQuerySearchChange(preUrl: string, postUrl: string): boolean {
  try {
    return new URL(postUrl).search !== new URL(preUrl).search
  } catch {
    return false
  }
}

/** Extracts a requested non-homepage route path from a `navigate` action summary, if any. */
function getNonHomeNavigateTarget(ctx?: VerifyContext): string | null {
  if (ctx?.actionType !== 'navigate') return null
  for (const s of ctx.actionSummaries ?? []) {
    const m = s.match(
      /\b(?:navigat(?:ed|e)\s+(?:to\s+)?|opened\s+)["']?(https?:\/\/[^\s"'(),;]+|\/[^\s"'(),;]*)/i
    )
    if (!m?.[1]) continue
    let candidatePath = m[1]
    if (/^https?:\/\//i.test(candidatePath)) {
      try {
        candidatePath = new URL(candidatePath).pathname
      } catch {
        continue
      }
    }
    if (!isHomepagePath(candidatePath)) return candidatePath
  }
  return null
}

/** Builds the standard failure detail when navigation/target expectation lands on a homepage alias. */
function homepageRedirectDetail(postPath: string): string {
  return `Redirected to homepage (${postPath}) instead of requested target — route may not exist; locate and click the actual link on page instead of guessing paths`
}

/** Counts non-overlapping case-insensitive occurrences of normalized `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  const normNeedle = needle.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!normNeedle) return 0
  const normHaystack = haystack.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!normHaystack) return 0
  let count = 0
  let idx = 0
  while (true) {
    const found = normHaystack.indexOf(normNeedle, idx)
    if (found === -1) break
    count++
    idx = found + normNeedle.length
  }
  return count
}

/** Builds a consistent rendered-text corpus from an `Observation` for apples-to-apples occurrence diffs. */
function buildVisibleTextCorpus(obs: Observation, extraTexts: string[] = []): string {
  const body = (obs.bodyTextSample || '').trim()
  const supplemental = [obs.title, ...obs.telemetry.dialogMessages, ...extraTexts]
  if (body) {
    return [body, ...supplemental].filter(Boolean).join(' ')
  }
  return [
    ...obs.headings,
    ...obs.alerts,
    ...obs.elements.map((e) => e.name),
    ...obs.tables.flatMap((t) => t.sampleRows.flat()),
    ...supplemental,
  ]
    .filter(Boolean)
    .join(' ')
}

/** Builds a normalized corpus of current form control values from an `Observation`. */
function buildFieldValueText(obs: Observation): string {
  return obs.elements
    .map((e) => e.state.value || '')
    .filter(Boolean)
    .join(' ')
}

/** Returns true when `obs` looks like an HTTP/application error page based on title or leading headings. */
function looksLikeErrorPage(obs: Observation): boolean {
  return /\b(404|403|500|502|503|not\s+found|server\s+error|something\s+went\s+wrong|access\s+denied)\b/i.test(
    `${obs.title} ${obs.headings.slice(0, 2).join(' ')}`
  )
}


/** Returns true when the step executed only scroll action(s) with no clicks, fills, or submissions. */
function isScrollOnlyStep(ctx?: VerifyContext): boolean {
  if (!ctx || ctx.isSubmission) return false
  if (ctx.actionType === 'scroll') return true
  const summaries = (ctx.actionSummaries ?? []).filter((s) => s.trim().length > 0)
  if (summaries.length === 0) return false
  return summaries.every((s) => /^\s*scroll(?:ed|ing)?\b/i.test(s))
}

/** Returns true when a scroll-only step moved the viewport or completed without hitting a dead end. */
function didScrollMoveViewport(pre: Observation, post: Observation, ctx?: VerifyContext): boolean {
  if (pre.scroll && post.scroll && post.scroll.scrollY !== pre.scroll.scrollY) {
    return true
  }
  if (ctx?.blockedReasons && ctx.blockedReasons.length > 0) return false
  const stuckAtBottom = Boolean(
    pre.scroll &&
      post.scroll &&
      pre.scroll.scrollY === post.scroll.scrollY &&
      pre.scroll.atBottom &&
      post.scroll.atBottom
  )
  return !stuckAtBottom && (ctx?.executedActionsCount ?? 1) > 0
}

// --- Expectation Evaluation ---

/** Evaluates `expect.kind` against `pre`/`post` observations and applies non-submission retry and in-place fallbacks. */
export async function evaluateExpectation(
  input: ExpectationEvalInput
): Promise<ExpectationEvalResult> {
  const {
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
  } = input

  let met = false
  let detail = ''
  let nativeValidityCache: NativeValidityCheck | undefined
  let openedConfirmOverlayOnRowsChange = false
  const hasDangerFeedback = Boolean(
    (ctx?.capturedFeedback ?? []).some((ev) => ev.tone === 'danger')
  )

  const newlyRevealedPasswordOrOtp =
    !pre.elements.some(isPasswordOrOtpEl) && post.elements.some(isPasswordOrOtpEl)
  const clickedTwoStepProgression =
    isAuthViewPre &&
    Boolean(ctx?.actionSummaries?.some((s) => /\bClicked\s+"(?:continue|next|proceed)"/i.test(s)))

  const bothHomepageAlias = isHomepagePath(pre.pathname) && isHomepagePath(post.pathname)
  const queryChangedOnHomepage = bothHomepageAlias && didQuerySearchChange(pre.url, post.url)
  const nonHomeNavTarget = getNonHomeNavigateTarget(ctx)
  const expectTargetTrimmed = (expect.text || '').trim()
  const homepageAliasRedirect =
    isHomepagePath(post.pathname) &&
    (Boolean(nonHomeNavTarget) ||
      Boolean(
        expectTargetTrimmed &&
          !HOME_TARGET_TEXT_RE.test(expectTargetTrimmed) &&
          !queryChangedOnHomepage
      ))

  // --- Primary Expectation Switch ---

  switch (expect.kind) {
    case 'url_changes': {
      if (homepageAliasRedirect) {
        met = false
        detail = homepageRedirectDetail(post.pathname)
        break
      }
      met = bothHomepageAlias
        ? queryChangedOnHomepage
        : post.pathname !== pre.pathname || post.url !== pre.url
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
          !hasDangerFeedback &&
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
      const destMatchesExpectedText = (): boolean => {
        if (!expectedText) return true
        // Exclude persistent header/footer controls so global nav links never validate unrelated navigation
        const destHaystack = [
          postPath,
          post.title,
          ...post.headings,
          ...post.elements
            .filter(
              (e) =>
                e.region !== 'header' &&
                e.region !== 'footer' &&
                ['textbox', 'combobox', 'checkbox', 'radio', 'button', 'submit', 'file'].includes(
                  e.role
                )
            )
            .map((e) => e.name || ''),
        ]
          .join(' ')
          .toLowerCase()
        return destHaystack.includes(expectedText)
      }
      const inPageNavMatched = inPageNavigated && destMatchesExpectedText()
      const inPageNavUnrelated = inPageNavigated && !inPageNavMatched

      const formCtrlRoles = new Set(['textbox', 'combobox', 'checkbox', 'radio', 'file', 'submit'])
      const ctrlSig = (e: Observation['elements'][number]) =>
        `${e.role}:${e.widget || ''}:${(e.name || '').trim().toLowerCase()}`
      const preCtrlCounts = new Map<string, number>()
      for (const e of pre.elements) {
        if (!formCtrlRoles.has(e.role)) continue
        const k = ctrlSig(e)
        preCtrlCounts.set(k, (preCtrlCounts.get(k) ?? 0) + 1)
      }
      const newFormCtrls = post.elements.filter((e) => {
        if (!formCtrlRoles.has(e.role)) return false
        const k = ctrlSig(e)
        const preCount = preCtrlCounts.get(k) ?? 0
        if (preCount > 0) {
          preCtrlCounts.set(k, preCount - 1)
          return false
        }
        return true
      })
      const hasNewInputCtrl = newFormCtrls.some((e) =>
        ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
      )
      const hasNewSubmitOrMultiple =
        newFormCtrls.some(
          (e) => e.role === 'submit' || /\b(submit|send|save)\b/i.test(e.name || '')
        ) || newFormCtrls.length >= 2
      const preHeadingLower = new Set(pre.headings.map((h) => h.trim().toLowerCase()))
      const slideOutTextMatched =
        !expectedText ||
        post.headings.some(
          (h) => h.toLowerCase().includes(expectedText) && !preHeadingLower.has(h.trim().toLowerCase())
        ) ||
        newFormCtrls.some((e) => (e.name || '').toLowerCase().includes(expectedText)) ||
        ((post.bodyTextSample || '').toLowerCase().includes(expectedText) &&
          !(pre.bodyTextSample || '').toLowerCase().includes(expectedText))
      const slideOutPanelOpened =
        !openedNewOverlay &&
        !modalViewSwitched &&
        !authFormOpened &&
        !inPageNavigated &&
        hasNewInputCtrl &&
        hasNewSubmitOrMultiple &&
        slideOutTextMatched

      const inPageTextVisible =
        !openedNewOverlay &&
        !modalViewSwitched &&
        !authFormOpened &&
        !inPageNavigated &&
        !slideOutPanelOpened &&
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
        inPageNavMatched ||
        slideOutPanelOpened ||
        inPageTextVisible
      detail = openedNewOverlay
        ? `Overlay opened (${post.dialogs[0]?.title || 'Popup'})`
        : modalViewSwitched
          ? `Modal view switched (${post.dialogs[0]?.title || 'updated'})`
          : authFormOpened
            ? 'Auth/form view opened'
            : inPageNavMatched
              ? `Navigated to ${postPath} (form/view opened in page)`
              : slideOutPanelOpened
                ? 'Slide-out form/panel opened'
                : inPageTextVisible
                  ? `View opened in page ("${expect.text?.trim()}")`
                  : inPageNavUnrelated
                    ? `Navigated to unrelated page ${postPath} instead of opening "${expect.text?.trim()}"`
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
      const needle = (expect.text || '').trim().toLowerCase()
      if (newlyRevealedPasswordOrOtp && newErrors.length === 0 && clickedTwoStepProgression) {
        met = true
        detail = 'Password/OTP step appeared'
        break
      }
      if (!needle) {
        met = post.fingerprint !== pre.fingerprint
        detail = met ? 'Visible text "update" confirmed' : 'Expected "" not visible'
        break
      }

      const liveSnap = await page
        .evaluate(() => {
          const bodyOnly = (document.body?.innerText || '').slice(0, 24000)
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
            .join(' ')
          return { bodyOnly, fieldVals }
        })
        .catch(() => ({ bodyOnly: '', fieldVals: '' }))

      // Include transient (already-dismissed) captured feedback so auto-dismissing success toasts still match
      const postBodyNormLower = (post.bodyTextSample || '').replace(/\s+/g, ' ').trim().toLowerCase()
      const extraPostFeedbackTexts = (ctx?.capturedFeedback ?? [])
        .filter((ev) => !ev.persisted || !postBodyNormLower.includes(ev.text.toLowerCase()))
        .map((ev) => ev.text)

      const preVisibleCorpus = buildVisibleTextCorpus(pre)
      const postVisibleCorpus = buildVisibleTextCorpus(post, extraPostFeedbackTexts)
      const preVisibleCount = countOccurrences(preVisibleCorpus, needle)
      const postVisibleCount = countOccurrences(postVisibleCorpus, needle)
      const liveBodyCount = countOccurrences(liveSnap.bodyOnly, needle)
      const effectivePostVisibleCount = Math.max(postVisibleCount, liveBodyCount)

      const preFieldCorpus = buildFieldValueText(pre)
      const preFieldCount = countOccurrences(preFieldCorpus, needle)
      const postFieldCount = Math.max(
        countOccurrences(buildFieldValueText(post), needle),
        countOccurrences(liveSnap.fieldVals, needle)
      )

      const preHasForgotPwdOnly =
        needle === 'password' &&
        !pre.elements.some((e) => e.widget === 'password') &&
        pre.elements.some((e) => /\bforgot\s+password\b/i.test(e.name || ''))
      const postHasPwdInput = post.elements.some((e) => e.widget === 'password')
      const revealedPwdAfterForgotLink = preHasForgotPwdOnly && postHasPwdInput

      const urlChangedToNewView =
        (post.pathname !== pre.pathname || post.url !== pre.url) && !looksLikeErrorPage(post)
      const newErr = formattedNewError || newErrors[0] || null
      const scrollViewportMoved = isScrollOnlyStep(ctx) && didScrollMoveViewport(pre, post, ctx)

      // Strict before/after diff: reject text that was already present with no new occurrence or route change
      if (preVisibleCount > 0 && !revealedPwdAfterForgotLink) {
        if (effectivePostVisibleCount <= preVisibleCount && !urlChangedToNewView) {
          if (scrollViewportMoved && effectivePostVisibleCount > 0 && !newErr) {
            met = true
            detail = `Scrolled viewport; "${expect.text}" is present on page`
          } else {
            met = false
            detail = newErr
              ? `Website error: "${newErr}"`
              : `Text "${expect.text}" was already on page before the action (occurrences unchanged: ${preVisibleCount} -> ${effectivePostVisibleCount})`
          }
        } else if (effectivePostVisibleCount > 0 && !newErr) {
          met = true
          detail = urlChangedToNewView
            ? `Navigated to ${post.pathname} and confirmed "${expect.text}"`
            : `New occurrence of "${expect.text}" confirmed (${preVisibleCount} -> ${effectivePostVisibleCount})`
        } else {
          met = false
          detail = newErr ? `Website error: "${newErr}"` : `Expected "${expect.text}" not visible`
        }
      } else if (effectivePostVisibleCount > 0 || revealedPwdAfterForgotLink) {
        met = true
        detail = `Visible text "${expect.text}" confirmed`
      } else if (postFieldCount > 0) {
        if (preFieldCount > 0 && postFieldCount <= preFieldCount && !urlChangedToNewView) {
          if (scrollViewportMoved && !newErr) {
            met = true
            detail = `Scrolled viewport; "${expect.text}" is present on page`
          } else {
            met = false
            detail = newErr
              ? `Website error: "${newErr}"`
              : `Text "${expect.text}" was already on page before the action (occurrences unchanged: ${preFieldCount} -> ${postFieldCount})`
          }
        } else {
          met = true
          detail = `Visible text "${expect.text}" confirmed`
        }
      } else {
        met = false
        detail = `Expected "${expect.text}" not visible`
      }
      if (!met && needle.trim().length > 0 && !detail.includes('already on page')) {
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
      // After a submit click, explicit success-tone feedback satisfies a guessed confirmation phrase
      if (
        !met &&
        ctx?.isSubmission &&
        !hasDangerFeedback &&
        newErrors.length === 0 &&
        sameOriginFailedReqs.length === 0
      ) {
        const errorExpectRe =
          /\b(error|fail(?:ed|ure)?|invalid|required|denied|unable|cannot|can'?t|not\s+(?:found|valid|allowed|available|updated|saved|created|added|deleted|removed|published|submitted|completed|confirmed)|forbidden|unauthorized|expired)\b/i
        if (!errorExpectRe.test(needle)) {
          const capturedSuccess = findCapturedSuccessFeedback(ctx) || newSuccesses?.[0] || null
          if (capturedSuccess) {
            met = true
            detail = `Confirmed via success feedback: "${capturedSuccess.replace(/\s+/g, ' ').trim()}"`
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

      // Guard against false passes on delete actions when a confirm modal opened or the target row is still visible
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
    case 'state_toggles': {
      const isScrollStep = Boolean(ctx?.actionSummaries?.some((s) => /^Scrolled\b/i.test(s)))
      const scrollYChanged = Boolean(
        isScrollStep &&
          pre.scroll &&
          post.scroll &&
          post.scroll.scrollY !== pre.scroll.scrollY
      )
      const shortPageFitsViewport = Boolean(
        isScrollStep &&
          (pre.scroll?.maxScrollY ?? 0) === 0 &&
          !post.mainContent?.isEmpty &&
          newErrors.length === 0 &&
          sameOriginFailedReqs.length === 0
      )
      if (newlyRevealedPasswordOrOtp && newErrors.length === 0 && clickedTwoStepProgression) {
        met = true
        detail = 'Password/OTP step appeared'
      } else if (scrollYChanged) {
        met = true
        detail = `Scrolled viewport to inspect content (y=${post.scroll?.scrollY ?? 0})`
      } else if (shortPageFitsViewport) {
        met = true
        detail = 'Page content fits within viewport (no scroll overflow)'
      } else {
        met = post.fingerprint !== pre.fingerprint
        detail = met ? `UI state updated (${diffSummary})` : 'UI state did not change'
      }
      break
    }
    case 'validation_error': {
      const dangerCaptured = (ctx?.capturedFeedback ?? []).find((ev) => ev.tone === 'danger')
      const serverErrRe = /\b(something\s+went\s+wrong|internal\s+server\s+error|server\s+error|500)\b/i
      const hasServerFailure = sameOriginFailedReqs.some((r) => r.status === 0 || r.status >= 500)
      if (newErrors.length > 0) {
        met = true
        detail = `Validation feedback shown: "${formattedNewError || formatSiteErrors(newErrors)}"`
      } else if (dangerCaptured && !hasServerFailure && !serverErrRe.test(dangerCaptured.text)) {
        met = true
        detail = `Validation feedback shown (danger): "${dangerCaptured.text}"`
      } else {
        nativeValidityCache = await checkNativeBrowserValidation(page, ctx?.submitFormAgentId)
        const nativeGuard = evaluatePostSubmitNativeValidityGuard({
          nativeValidity: nativeValidityCache,
          pre,
          post,
          ctx,
          postFeedback,
          newSuccesses,
          hasDangerOrError:
            hasDangerFeedback || newErrors.length > 0 || sameOriginFailedReqs.length > 0,
        })
        const effectiveNativeInvalid =
          nativeValidityCache.hasForm && !nativeValidityCache.valid && !nativeGuard.suppress
        if (
          effectiveNativeInvalid &&
          matchesNativeValidationExpectation(expect, nativeValidityCache)
        ) {
          met = true
          detail = `Native browser validation triggered${nativeValidityCache.message ? ` (${nativeValidityCache.message})` : ''}`
        } else {
          met = false
          detail = effectiveNativeInvalid
            ? `Blocked by native browser validation${nativeValidityCache.message ? ` (${nativeValidityCache.message})` : ''}`
            : 'No validation error shown'
        }
      }
      break
    }
    case 'no_change':
      met = post.pathname === pre.pathname
      detail = met ? 'Page stayed on expected route' : `Unexpected redirect to ${post.pathname}`
      break
  }

  // --- Post-Evaluation Fallbacks ---

  // Brief 450ms retry catches late SPA navigations or async text renders on non-submission steps
  if (!met && !ctx?.isSubmission && (expect.kind === 'text_appears' || expect.kind === 'url_changes')) {
    await page.waitForTimeout(450).catch(() => { })
    const liveUrl = new URL(page.url())
    const livePath = `${liveUrl.pathname}${liveUrl.search}`
    if (expect.kind === 'url_changes' && livePath !== pre.pathname) {
      const liveBothHome = isHomepagePath(pre.pathname) && isHomepagePath(liveUrl.pathname)
      const liveQueryChanged = liveBothHome && didQuerySearchChange(pre.url, liveUrl.href)
      const liveAliasRedirect =
        isHomepagePath(liveUrl.pathname) &&
        (Boolean(nonHomeNavTarget) ||
          Boolean(
            expectTargetTrimmed &&
              !HOME_TARGET_TEXT_RE.test(expectTargetTrimmed) &&
              !liveQueryChanged
          ))
      if (liveAliasRedirect) {
        met = false
        detail = homepageRedirectDetail(livePath)
      } else if (!liveBothHome || liveQueryChanged) {
        met = true
        detail = `Navigated to ${livePath}`
      }
    } else if (expect.kind === 'text_appears' && expect.text && !detail.includes('already on page')) {
      const needle = expect.text.trim().toLowerCase()
      const preVisibleCount = countOccurrences(buildVisibleTextCorpus(pre), needle)
      const preHasForgotPwdOnly =
        needle === 'password' &&
        !pre.elements.some((e) => e.widget === 'password') &&
        pre.elements.some((e) => /\bforgot\s+password\b/i.test(e.name || ''))
      const postHasPwdInput = post.elements.some((e) => e.widget === 'password')
      const liveSnap = await page
        .evaluate(() => {
          const bodyOnly = document.body?.innerText || ''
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
            .join(' ')
          return { bodyOnly, fieldVals }
        })
        .catch(() => ({ bodyOnly: '', fieldVals: '' }))
      const liveBodyCount = countOccurrences(liveSnap.bodyOnly, needle)
      const preFieldCount = countOccurrences(buildFieldValueText(pre), needle)
      const liveFieldCount = Math.max(
        countOccurrences(buildFieldValueText(post), needle),
        countOccurrences(liveSnap.fieldVals, needle)
      )
      if (liveBodyCount > 0 || liveFieldCount > 0 || (preHasForgotPwdOnly && postHasPwdInput)) {
        const sameRoute = livePath === pre.pathname && post.pathname === pre.pathname
        const unchangedVisible =
          preVisibleCount > 0 && liveBodyCount <= preVisibleCount && sameRoute
        const unchangedField =
          liveBodyCount === 0 && preFieldCount > 0 && liveFieldCount <= preFieldCount && sameRoute
        if (!(preHasForgotPwdOnly && postHasPwdInput) && (unchangedVisible || unchangedField)) {
          const nextC = unchangedVisible ? liveBodyCount : liveFieldCount
          if (
            nextC > 0 &&
            newErrors.length === 0 &&
            isScrollOnlyStep(ctx) &&
            didScrollMoveViewport(pre, post, ctx)
          ) {
            met = true
            detail = `Scrolled viewport; "${expect.text}" is present on page`
          } else {
            met = false
            const prevC = unchangedVisible ? preVisibleCount : preFieldCount
            detail = `Text "${expect.text}" was already on page before the action (occurrences unchanged: ${prevC} -> ${nextC})`
          }
        } else {
          met = true
          detail = `Visible text "${expect.text}" confirmed after render`
        }
      }
    }
  }

  // Recognize clean in-page AJAX login / overlay completion when URL stays on the same route
  if (!met && !ctx?.isSubmission && expect.kind === 'url_changes' && !homepageAliasRedirect) {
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
      !hasDangerFeedback &&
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
    !hasDangerFeedback &&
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
    const newlyRevealedControls = post.elements.filter(
      (e) =>
        (e.region === 'main' || e.region === 'modal' || e.region === 'popup') &&
        (['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role) ||
          e.widget === 'password' ||
          e.widget === 'otp_group' ||
          e.inDialog) &&
        !preFormCtrlKeys.has(`${e.region}|${e.role}|${e.widget || ''}|${e.name}`)
    )
    const revealedStructuralControls = newlyRevealedControls.length > 0
    const preHeadSet = new Set(pre.headings.map((h) => h.trim().toLowerCase()))
    const newlyRevealedHeadings = post.headings.filter((h) => {
      const clean = h.trim()
      return (
        clean.length >= 3 &&
        !/^\d+$/.test(clean) &&
        !preHeadSet.has(clean.toLowerCase())
      )
    })
    const revealedNewHeading = newlyRevealedHeadings.length > 0
    const openedStructOverlay =
      post.dialogs.length > pre.dialogs.length || post.forms.length > pre.forms.length
    const openedNewOverlay =
      post.dialogs.length > pre.dialogs.length || /\bopened\s+overlay\b/i.test(diffSummary)

    if (expect.kind === 'url_changes') {
      if (homepageAliasRedirect) {
        // Never allow structural in-place diffs to override a failed homepage-alias redirect
        met = false
        detail = homepageRedirectDetail(post.pathname)
      } else {
        const authOverlayRe =
          /\b(sign\s*in|log\s*in|login|register|sign\s*up|create\s+account|forgot\s+password|otp|verify\s+(email|mobile|phone))\b/i
        const preDialogTitles = new Set(pre.dialogs.map((d) => (d.title || '').trim().toLowerCase()))
        const newDialogTitleText = post.dialogs
          .filter((d) => !preDialogTitles.has((d.title || '').trim().toLowerCase()))
          .map((d) => d.title || '')
          .join(' ')
        const newOverlayText = [
          newDialogTitleText,
          ...newlyRevealedHeadings,
          ...newlyRevealedControls.map((e) => e.name || ''),
        ]
          .filter(Boolean)
          .join(' ')
        const hasNewPasswordOrOtp =
          newlyRevealedControls.some((e) => e.widget === 'password' || e.widget === 'otp_group') ||
          (!pre.elements.some((e) => e.inDialog && (e.widget === 'password' || e.widget === 'otp_group')) &&
            post.elements.some((e) => e.inDialog && (e.widget === 'password' || e.widget === 'otp_group')))
        const actionTargetText = [
          ctx?.submitLabel || '',
          ...(ctx?.actionSummaries ?? []),
          expect.text || '',
        ].join(' ')
        const targetedAuth = authOverlayRe.test(actionTargetText)

        if (
          openedNewOverlay &&
          (hasNewPasswordOrOtp || authOverlayRe.test(newOverlayText)) &&
          !targetedAuth
        ) {
          met = false
          detail =
            'Unexpected sign-in/auth dialog opened instead of navigating (clicked wrong CTA — dismiss the dialog and use the actual search/navigation control)'
        } else if (openedStructOverlay || revealedStructuralControls || revealedNewHeading) {
          const expectNeedle = (expect.text || '').trim()
          const sameUrl = post.pathname === pre.pathname && post.url === pre.url
          const hasNewExpectedNonInputText = (() => {
            if (!expectNeedle) return true
            const newHeadingHit =
              countOccurrences(post.headings.join(' '), expectNeedle) >
              countOccurrences(pre.headings.join(' '), expectNeedle)
            const newBodyHit =
              Boolean(post.bodyTextSample?.trim()) &&
              countOccurrences(post.bodyTextSample || '', expectNeedle) >
                countOccurrences(pre.bodyTextSample || '', expectNeedle)
            const newTableHit =
              countOccurrences(
                post.tables.flatMap((t) => t.sampleRows.flat()).join(' '),
                expectNeedle
              ) >
              countOccurrences(
                pre.tables.flatMap((t) => t.sampleRows.flat()).join(' '),
                expectNeedle
              )
            return newHeadingHit || newBodyHit || newTableHit
          })()
          // Reject overlay-only diffs when expect.text never appeared in new rendered results/headings
          if (!(expectNeedle && sameUrl && openedNewOverlay && !hasNewExpectedNonInputText)) {
            met = true
            detail = `UI updated in-place (${diffSummary})`
          }
        }
      }
    } else if (openedStructOverlay || revealedStructuralControls || revealedNewHeading) {
      met = true
      detail = `UI updated in-place (${diffSummary})`
    }
  }

  const urlChanged = bothHomepageAlias
    ? queryChangedOnHomepage
    : post.pathname !== pre.pathname || post.url !== pre.url
  const isErrorPage =
    /\b(404|403|500|502|503|not\s+found|server\s+error|something\s+went\s+wrong|access\s+denied)\b/i.test(
      `${post.title} ${post.headings.slice(0, 2).join(' ')}`
    )
  const routeChangedCleanly =
    urlChanged && !isErrorPage && !(expect.kind === 'url_changes' && homepageAliasRedirect)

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

  return {
    met,
    detail,
    nativeValidityCache,
    openedConfirmOverlayOnRowsChange,
    routeChangedCleanly,
  }
}
