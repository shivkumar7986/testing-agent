// Expectation matchers for URL, dialog, text, table rows, UI state toggles, and validation expectations.
// Edit this file when tuning expectation heuristics, `alreadyInPre`/`rows_change` guards, or post-step fallbacks.
import type { Page } from 'playwright'
import type { AgentExpect } from '@testing-agent/shared'
import type { Observation } from '../observe'
import {
  checkNativeBrowserValidation,
  formatSiteErrors,
  matchesNativeValidationExpectation,
  normFeedbackMsg,
} from './feedback'
import type { NativeValidityCheck, VerifyContext } from './types'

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
  } = input

  let met = false
  let detail = ''
  let nativeValidityCache: NativeValidityCheck | undefined
  let openedConfirmOverlayOnRowsChange = false

  const newlyRevealedPasswordOrOtp =
    !pre.elements.some(isPasswordOrOtpEl) && post.elements.some(isPasswordOrOtpEl)
  const clickedTwoStepProgression =
    isAuthViewPre &&
    Boolean(ctx?.actionSummaries?.some((s) => /\bClicked\s+"(?:continue|next|proceed)"/i.test(s)))

  // --- Primary Expectation Switch ---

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

      // Guard against false passes when the expected text was already on the page before the action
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

  // --- Post-Evaluation Fallbacks ---

  // Brief 450ms retry catches late SPA navigations or async text renders on non-submission steps
  if (!met && !ctx?.isSubmission && (expect.kind === 'text_appears' || expect.kind === 'url_changes')) {
    await page.waitForTimeout(450).catch(() => { })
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

  return {
    met,
    detail,
    nativeValidityCache,
    openedConfirmOverlayOnRowsChange,
    routeChangedCleanly,
  }
}
