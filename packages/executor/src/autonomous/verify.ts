import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { AgentExpect, Finding } from '@testing-agent/shared'
import { readVisiblePageError } from '../standardsRunner'
import { runDetectors } from './detectors'
import type { Observation } from './observe'

export interface VerifyOutcome {
  verdict: 'met' | 'not_met' | 'unclear'
  detail: string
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

  let met = false
  let detail = ''

  switch (expect.kind) {
    case 'url_changes':
      met = post.pathname !== pre.pathname || post.url !== pre.url
      detail = met ? `Navigated to ${post.pathname}` : `URL stayed at ${post.pathname}`
      break
    case 'dialog_opens':
      met = post.dialogs.length > pre.dialogs.length
      detail = met ? `Dialog opened (${post.dialogs[0]?.title || 'Dialog'})` : 'No dialog opened'
      break
    case 'dialog_closes':
      met =
        post.dialogs.length < pre.dialogs.length ||
        (pre.dialogs.length === 0 && post.dialogs.length === 0 && post.fingerprint !== pre.fingerprint)
      detail = met ? 'Dialog closed' : 'Dialog remained open'
      break
    case 'text_appears': {
      const needle = (expect.text || '').toLowerCase()
      const selectedLabels = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('select'))
            .map((s) => s.options[s.selectedIndex]?.text || s.value || '')
            .filter(Boolean)
        )
        .catch(() => [] as string[])
      const bodyText = await page
        .evaluate(() => (document.body?.innerText || '').slice(0, 6000))
        .catch(() => '')
      const haystack = [
        post.title,
        ...post.headings,
        ...post.alerts,
        ...post.elements.map((e) => e.name),
        ...post.elements.map((e) => e.state.value || ''),
        ...post.tables.flatMap((t) => t.sampleRows.flat()),
        ...selectedLabels,
        bodyText,
      ]
        .join(' ')
        .toLowerCase()
      met = needle ? haystack.includes(needle) : post.fingerprint !== pre.fingerprint
      detail = met ? `Visible text "${expect.text || 'update'}" confirmed` : `Expected "${expect.text}" not visible`
      break
    }
    case 'text_disappears': {
      const needle = (expect.text || '').toLowerCase()
      const haystack = [post.title, ...post.headings, ...post.alerts, ...post.elements.map((e) => e.name)].join(' ').toLowerCase()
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
      detail = met ? 'UI state updated' : 'UI state did not change'
      break
    case 'validation_error':
      met = Boolean(pageError || post.alerts.length > pre.alerts.length)
      detail = met ? `Validation feedback shown: ${pageError || post.alerts[0]}` : 'No validation error shown'
      break
    case 'no_change':
      met = post.pathname === pre.pathname
      detail = met ? 'Page stayed on expected route' : `Unexpected redirect to ${post.pathname}`
      break
  }

  let emittedSubmissionFinding = false
  if (ctx?.isSubmission) {
    const label = ctx.submitLabel || 'Submit'
    const urlChanged = post.pathname !== pre.pathname || post.url !== pre.url
    const uiChanged = post.fingerprint !== pre.fingerprint || post.dialogs.length !== pre.dialogs.length
    const failedApiRequests = post.telemetry.failedRequests.filter(
      (r) => !/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(r.url) && (r.status === 0 || r.status >= 400)
    )
    const newAlerts = post.alerts.filter((a) => !pre.alerts.includes(a))
    const pageErrorIsPositive =
      Boolean(pageError) &&
      /\b(success|registered|saved|created|thank|welcome|submitted|verified|completed|done)\b/i.test(pageError!)
    const newPageError =
      pageError && !pre.alerts.includes(pageError) && !pageErrorIsPositive ? pageError : null
    const hasErrorAlert =
      (Boolean(newPageError) &&
        (/\b(error|fail|invalid|required|missing|please enter|unable|already|taken|must be|denied|exception)\b/i.test(
          newPageError!
        ) ||
          (!urlChanged && !uiChanged))) ||
      newAlerts.some((a) => /\b(error|failed|invalid|required|missing|please enter|unable|already exists|taken|must be)\b/i.test(a))
    const hasErrorDialog = post.telemetry.dialogMessages.some((m) => /\b(error|fail|invalid|unable|required|already)\b/i.test(m))
    const hasPositiveDialog =
      pageErrorIsPositive ||
      newAlerts.some((a) => /\b(success|registered|saved|created|thank|welcome|submitted|verified|completed)\b/i.test(a)) ||
      post.telemetry.dialogMessages.some((m) =>
        /\b(success|registered|saved|created|thank|welcome|submitted|done|complete)\b/i.test(m)
      )
    const hasConsoleErrNoProgress = post.telemetry.consoleErrors.length > 0 && !urlChanged && !uiChanged

    if (ctx.stillLoading) {
      const waitedLabel = ctx.waitedMs ? `>${Math.max(1, Math.round(ctx.waitedMs / 1000))}s` : '>10s'
      met = false
      detail = `Loading screen stayed active after clicking "${label}" and did not complete within ${waitedLabel}`
      emittedSubmissionFinding = true
      findings.push({
        id: crypto.randomUUID(),
        category: 'functional',
        severity: 'major',
        title: `Submission stayed stuck on loading screen after clicking "${label}"`,
        detail: `After clicking "${label}", the website displayed a loading overlay/spinner that remained stuck for ${waitedLabel} with no completion or redirect.`,
        source: 'verifier',
        stepId,
        url: post.url,
        fingerprint: makeFindingFp('stuck-loader', post.pathname, label),
        evidence: {},
      })
    } else if (failedApiRequests.length > 0 || hasErrorAlert || hasErrorDialog || hasConsoleErrNoProgress) {
      const errReason =
        newPageError ||
        newAlerts[0] ||
        post.telemetry.dialogMessages[0] ||
        (failedApiRequests[0]
          ? `${failedApiRequests[0].method} ${failedApiRequests[0].url} returned HTTP ${failedApiRequests[0].status || 'network failure'}`
          : post.telemetry.consoleErrors[0]) ||
        'Unknown submission error'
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
    } else if (!urlChanged && !uiChanged && !hasPositiveDialog) {
      met = false
      detail = ctx.sawLoader
        ? `Loading screen finished after clicking "${label}", but the page remained unchanged with no confirmation or error`
        : `No navigation, loading progress, confirmation, or error occurred after clicking "${label}"`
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
    } else if (!met && (urlChanged || uiChanged || hasPositiveDialog)) {
      // Sites often use loading screens, redirects, or confirmation dialogs without showing literal "Success" text
      met = true
      detail = urlChanged
        ? `Submitted "${label}" and navigated to ${post.pathname}`
        : hasPositiveDialog
          ? `Submitted "${label}" (${post.telemetry.dialogMessages[0]})`
          : ctx.sawLoader
            ? `Submitted "${label}" — loading screen finished and page updated`
            : `Submitted "${label}" — page state updated without errors`
    }

    if (met && !hasPositiveDialog) {
      const postBodyText = await page
        .evaluate(() => (document.body?.innerText || '').slice(0, 4000))
        .catch(() => '')
      const postTextCombined = [post.title, ...post.headings, ...post.alerts, postBodyText].join(' ')
      const hasConfirmationCue =
        /\b(success(?:ful|fully)?|thank\s+you|welcome|congratulations|profile\s+(?:created|saved|updated)|account\s+created|registration\s+(?:complete|completed|successful)|successfully\s+(?:registered|submitted|saved)|submitted\s+successfully|check\s+your\s+email|verification\s+sent)\b/i.test(
          postTextCombined
        )
      if (!hasConfirmationCue) {
        findings.push({
          id: crypto.randomUUID(),
          category: 'functional',
          severity: 'minor',
          title: `No confirmation message shown after submitting "${label}"`,
          detail: ctx.sawLoader
            ? `After clicking "${label}", the loading screen finished and the page transitioned/reset without displaying a visible success or confirmation message to the user.`
            : `After clicking "${label}", the page updated/redirected cleanly without displaying a visible success or confirmation message to the user.`,
          source: 'verifier',
          stepId,
          url: post.url,
          fingerprint: makeFindingFp('submit-noconfirm', post.pathname, label),
          evidence: {},
        })
      }
    }
  }

  if (
    !met &&
    !emittedSubmissionFinding &&
    pageError &&
    !/\b(success|registered|saved|created|thank|welcome|submitted|verified|completed)\b/i.test(pageError)
  ) {
    findings.push({
      id: crypto.randomUUID(),
      category: 'functional',
      severity: 'major',
      title: `Page error after action: ${pageError.slice(0, 100)}`,
      detail: pageError,
      source: 'verifier',
      stepId,
      url: post.url,
      fingerprint: makeFindingFp('pageerr', post.pathname, pageError),
      evidence: {},
    })
  }

  return {
    verdict: met ? 'met' : 'not_met',
    detail,
    findings,
  }
}

