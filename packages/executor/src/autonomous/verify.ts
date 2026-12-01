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

export async function verifyExpectation(
  page: Page,
  expect: AgentExpect,
  pre: Observation,
  post: Observation,
  stepId: string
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
      met = post.dialogs.length < pre.dialogs.length
      detail = met ? 'Dialog closed' : 'Dialog remained open'
      break
    case 'text_appears': {
      const needle = (expect.text || '').toLowerCase()
      const haystack = [post.title, ...post.headings, ...post.alerts, ...post.elements.map((e) => e.name)].join(' ').toLowerCase()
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

  if (!met && pageError) {
    findings.push({
      id: crypto.randomUUID(),
      category: 'functional',
      severity: 'major',
      title: `Page error after action: ${pageError.slice(0, 100)}`,
      detail: pageError,
      source: 'verifier',
      stepId,
      url: post.url,
      fingerprint: crypto.createHash('sha1').update(`pageerr|${post.pathname}|${pageError.slice(0, 80)}`).digest('hex').slice(0, 16),
      evidence: {},
    })
  }

  return {
    verdict: met ? 'met' : 'not_met',
    detail,
    findings,
  }
}

