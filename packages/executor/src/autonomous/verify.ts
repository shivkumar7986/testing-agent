import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { AgentExpect, Finding } from '@testing-agent/shared'
import { readVisiblePageError } from '../standardsRunner'
import { runDetectors } from './detectors'
import type { Observation } from './observe'

export interface VerifyOutcome {
  verdict: 'met' | 'not_met' | 'unclear'
  detail: string
  diffSummary?: string
  findings: Finding[]
}

export interface VerifyContext {
  isSubmission?: boolean
  sawLoader?: boolean
  stillLoading?: boolean
  waitedMs?: number
  submitLabel?: string
}

function makeFindingFp(tag: string, pathname: string, msg: string): string {
  return crypto.createHash('sha1').update(`${tag}|${pathname}|${msg.slice(0, 80)}`).digest('hex').slice(0, 16)
}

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

export async function verifyExpectation(
  page: Page,
  expect: AgentExpect,
  pre: Observation,
  post: Observation,
  stepId: string,
  ctx?: VerifyContext
): Promise<VerifyOutcome> {
  const findings = runDetectors(post, stepId)
  const pageError = await readVisiblePageError(page)
  const diffSummary = buildSemanticDiff(pre, post)

  let met = false
  let detail = ''

  const evaluateExpect = async () => {
    switch (expect.kind) {
      case 'url_changes':
        met = post.pathname !== pre.pathname || post.url !== pre.url
        detail = met ? `Navigated to ${post.pathname}` : `URL stayed at ${post.pathname}`
        break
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

        met = openedNewOverlay || modalViewSwitched || authFormOpened
        detail = openedNewOverlay
          ? `Overlay opened (${post.dialogs[0]?.title || 'Popup'})`
          : modalViewSwitched
            ? `Modal view switched (${post.dialogs[0]?.title || 'updated'})`
            : authFormOpened
              ? 'Auth/form view opened'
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
        const bodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 6000)).catch(() => '')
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
            revealedNewControls
          const newAlerts = post.alerts.filter((a) => !pre.alerts.includes(a))
          const newErr =
            newAlerts.find((a) => /\b(error|required|invalid|missing|please|fail)\b/i.test(a)) ||
            (pageError && !pre.alerts.includes(pageError) ? pageError : null)

          if (progressed && !newErr) {
            met = true
            detail = `Progressed and confirmed "${expect.text}"`
          } else {
            met = false
            detail = `Text "${expect.text}" was already on page and step did not advance${newErr ? ` (${newErr})` : ''}`
          }
        } else {
          met = foundNow
          detail = met ? `Visible text "${expect.text || 'update'}" confirmed` : `Expected "${expect.text}" not visible`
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
        const preRows = pre.tables.map((t) => t.rowCount).join(',')
        const postRows = post.tables.map((t) => t.rowCount).join(',')
        met = preRows !== postRows || post.fingerprint !== pre.fingerprint
        detail = met ? `Table rows updated (${preRows} -> ${postRows})` : 'Table rows unchanged'
        break
      }
      case 'state_toggles':
        met = post.fingerprint !== pre.fingerprint
        detail = met ? `UI state updated (${diffSummary})` : 'UI state did not change'
        break
      case 'validation_error':
        met = Boolean(
          pageError || post.alerts.length > pre.alerts.length || post.elements.some((e) => e.inlineError)
        )
        detail = met
          ? `Validation feedback shown: ${pageError || post.alerts[0] || 'inline field error'}`
          : 'No validation error shown'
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
      const bodyText = await page.evaluate(() => (document.body?.innerText || '').toLowerCase()).catch(() => '')
      if (bodyText.includes(needle) || (preHasForgotPwdOnly && postHasPwdInput)) {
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
    const newAlerts = post.alerts.filter((a) => !pre.alerts.includes(a))
    const hasNewErrorAlert = newAlerts.some((a) =>
      /\b(error|failed|invalid|required|missing|incorrect|wrong|denied|unauthorized|unable)\b/i.test(a)
    )
    const nonStaticFailedReqs = post.telemetry.failedRequests.filter(
      (r) =>
        !/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(r.url) &&
        (r.status === 0 || r.status >= 400)
    )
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
      !hasNewErrorAlert &&
      !pageError &&
      nonStaticFailedReqs.length === 0
    ) {
      met = true
      detail = `Overlay closed cleanly after action (in-page login/update on ${post.pathname})`
    }
  }

  // Factual in-place verification when URL/dialog counters didn't change on SPAs or custom drawers/modals
  if (
    !met &&
    !ctx?.isSubmission &&
    (expect.kind === 'url_changes' || expect.kind === 'dialog_opens') &&
    post.fingerprint !== pre.fingerprint &&
    !pageError &&
    post.telemetry.consoleErrors.length === 0
  ) {
    const newAlerts = post.alerts.filter((a) => !pre.alerts.includes(a))
    const hasNewErrorAlert = newAlerts.some((a) =>
      /\b(error|failed|invalid|required|missing|incorrect|wrong|denied|unauthorized|unable)\b/i.test(a)
    )
    const nonStaticFailedReqs = post.telemetry.failedRequests.filter(
      (r) =>
        !/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(r.url) &&
        (r.status === 0 || r.status >= 400)
    )
    const preElKeys = new Set(pre.elements.map((e) => `${e.region}|${e.role}|${e.widget || ''}|${e.name}`))
    const revealedControls = post.elements.some(
      (e) =>
        (e.region === 'main' || e.region === 'modal' || e.region === 'popup') &&
        !preElKeys.has(`${e.region}|${e.role}|${e.widget || ''}|${e.name}`)
    )
    const preHeadSet = new Set(pre.headings.map((h) => h.trim().toLowerCase()))
    const revealedHeadingOrAlert =
      post.headings.some((h) => !preHeadSet.has(h.trim().toLowerCase())) ||
      newAlerts.some((a) => !/\b(error|failed|invalid)\b/i.test(a))
    const revealedSectionOrForm =
      post.forms.length > pre.forms.length ||
      post.dialogs.length > pre.dialogs.length ||
      (post.bodyTextSample || '').slice(0, 1200) !== (pre.bodyTextSample || '').slice(0, 1200)

    if (
      !hasNewErrorAlert &&
      nonStaticFailedReqs.length === 0 &&
      (revealedControls || revealedHeadingOrAlert || revealedSectionOrForm)
    ) {
      met = true
      detail = `UI updated in-place (${diffSummary})`
    }
  }

  // Do not false-fail text_appears when a clean route navigation succeeded with zero errors
  if (!met && !ctx?.isSubmission && expect.kind === 'text_appears') {
    const preBase = pre.pathname.split('?')[0]
    const postBase = post.pathname.split('?')[0]
    const nonStaticFailedReqs = post.telemetry.failedRequests.filter(
      (r) => !/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(r.url)
    )
    if (
      postBase !== preBase &&
      !pageError &&
      post.telemetry.consoleErrors.length === 0 &&
      nonStaticFailedReqs.length === 0
    ) {
      met = true
      detail = `Navigated cleanly to ${post.pathname}`
    }
  }

  let emittedSubmissionFinding = false
  if (ctx?.isSubmission) {
    const label = ctx.submitLabel || 'Submit'
    const urlChanged = post.pathname !== pre.pathname || post.url !== pre.url
    const modalClosed = post.dialogs.length < pre.dialogs.length
    const uiChanged = post.fingerprint !== pre.fingerprint || post.dialogs.length !== pre.dialogs.length
    const failedApiRequests = post.telemetry.failedRequests.filter(
      (r) => !/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(r.url) && (r.status === 0 || r.status >= 400)
    )
    const newAlerts = post.alerts.filter((a) => !pre.alerts.includes(a))
    const pageErrorIsPositive =
      Boolean(pageError) &&
      /\b(success|registered|saved|created|thank|welcome|submitted|verified|completed|done)\b/i.test(pageError!)
    const newPageError = pageError && !pre.alerts.includes(pageError) && !pageErrorIsPositive ? pageError : null
    const hasErrorAlert =
      (Boolean(newPageError) &&
        (/\b(error|fail|invalid|required|missing|please enter|unable|already|taken|must be|denied|exception)\b/i.test(
          newPageError!
        ) ||
          (!urlChanged && !uiChanged))) ||
      newAlerts.some((a) =>
        /\b(error|failed|invalid|required|missing|please enter|unable|already exists|taken|must be)\b/i.test(a)
      )
    const hasPositiveDialog =
      pageErrorIsPositive ||
      newAlerts.some((a) =>
        /\b(success|registered|saved|created|thank|welcome|submitted|verified|completed)\b/i.test(a)
      ) ||
      post.telemetry.dialogMessages.some((m) =>
        /\b(success|registered|saved|created|thank|welcome|submitted|done|complete)\b/i.test(m)
      )

    if (ctx.stillLoading) {
      const waitedLabel = ctx.waitedMs ? `>${Math.max(1, Math.round(ctx.waitedMs / 1000))}s` : '>10s'
      met = false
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
    } else if (failedApiRequests.length > 0 || hasErrorAlert) {
      const errReason =
        newPageError ||
        newAlerts[0] ||
        (failedApiRequests[0]
          ? `${failedApiRequests[0].method} ${failedApiRequests[0].url} returned HTTP ${failedApiRequests[0].status || 'network failure'}`
          : 'Submission error')
      met = false
      detail = `Submission failed after clicking "${label}": ${errReason}`
      emittedSubmissionFinding = true
      findings.push({
        id: crypto.randomUUID(),
        category: 'functional',
        severity: 'major',
        title: `Submission failed after clicking "${label}": ${errReason.slice(0, 90)}`,
        detail: errReason,
        source: 'verifier',
        stepId,
        url: post.url,
        fingerprint: makeFindingFp('submit-err', post.pathname, errReason),
        evidence: {},
      })
    } else if (!urlChanged && !uiChanged && !hasPositiveDialog && !ctx.sawLoader) {
      met = false
      detail = `No navigation, confirmation, or error occurred after clicking "${label}"`
      emittedSubmissionFinding = true
      findings.push({
        id: crypto.randomUUID(),
        category: 'functional',
        severity: 'major',
        title: `No response or completion after clicking "${label}"`,
        detail,
        source: 'verifier',
        stepId,
        url: post.url,
        fingerprint: makeFindingFp('submit-nochange', post.pathname, label),
        evidence: {},
      })
    } else if (!met && (urlChanged || uiChanged || hasPositiveDialog || ctx.sawLoader)) {
      const expectedText = expect.kind === 'text_appears' ? (expect.text || '').trim() : ''
      if (expectedText && !urlChanged && !modalClosed && !hasPositiveDialog) {
        met = false
        detail = `Clicked "${label}" — UI updated (${diffSummary}) but expected confirmation "${expectedText}" did not appear`
      } else {
        met = true
        const submitDetail =
          diffSummary && diffSummary !== 'no visible UI change'
            ? diffSummary
            : 'loader completed and page refreshed cleanly'
        detail = `Submitted "${label}" (${submitDetail})`
      }
    }
  }

  let forcedServerError = false
  if (met && !ctx?.isSubmission && expect.kind === 'state_toggles') {
    const serverErrRe = /\b(something\s+went\s+wrong|internal\s+server\s+error|server\s+error|500)\b/i
    const serverFailedReq = post.telemetry.failedRequests.find(
      (r) =>
        !/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(r.url) &&
        r.status >= 500
    )
    const newAlerts = post.alerts.filter((a) => !pre.alerts.includes(a))
    const serverErrAlert =
      post.telemetry.dialogMessages.find((m) => serverErrRe.test(m)) ||
      newAlerts.find((a) => serverErrRe.test(a))
    if (serverFailedReq || serverErrAlert) {
      met = false
      forcedServerError = true
      const reqDesc = serverFailedReq
        ? `${serverFailedReq.method} ${serverFailedReq.url} returned HTTP ${serverFailedReq.status}`
        : ''
      detail = [reqDesc, serverErrAlert].filter(Boolean).join(' — ') || 'Server error after action'
    }
  }

  let verdict: 'met' | 'not_met' | 'unclear' = met ? 'met' : 'not_met'
  if (
    !met &&
    !ctx?.isSubmission &&
    !emittedSubmissionFinding &&
    !forcedServerError &&
    !pageError &&
    !detail.includes('already on page') &&
    post.fingerprint !== pre.fingerprint &&
    post.telemetry.consoleErrors.length === 0 &&
    post.telemetry.failedRequests.length === 0
  ) {
    verdict = 'unclear'
    detail = `${detail} — however UI updated (${diffSummary})`
  }

  return { verdict, detail, diffSummary, findings }
}
