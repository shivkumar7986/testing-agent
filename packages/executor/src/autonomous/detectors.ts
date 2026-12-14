/**
 * @file Passive Runtime, Network, Broken-Media, Accessibility, and Layout Defect Detectors
 *
 * **Purpose:**
 * Inspects a captured `Observation` to emit structured, fingerprinted `Finding` records for console errors,
 * failed HTTP requests, broken images, clickable non-semantic elements, unlabeled form inputs, and layout anomalies.
 *
 * **Key Contents:**
 * - `makeFp` (internal): Generates stable 16-char SHA-1 deduplication fingerprints keyed by category, base path, and message prefix.
 * - `runDetectors`: Scans `obs.telemetry`, `obs.brokenImages`, `obs.elements`, and `obs.layoutIssues` to produce `Finding[]`.
 *
 * **How It Works:**
 * Called once on initial page load (`stepId = 'init'`) in `autonomousRunner.ts` and after every step inside
 * `verifyExpectation`, classifying severity (`critical` for 5xx, `major` for console/same-origin 4xx, `minor` for
 * broken images/static/400/409/422, and `info` for third-party 4xx and accessibility advisories).
 */
import crypto from 'node:crypto'
import type { Finding } from '@testing-agent/shared'
import type { Observation } from './observe'
import { normalizeOrigin } from './telemetry'

/**
 * Computes a deterministic 16-character SHA-1 fingerprint for deduplicating passive findings across steps.
 *
 * **Working:**
 * Strips query parameters from `url`, concatenates `${category}|${cleanUrl}|${msg.slice(0, 120)}`, and slices the SHA-1 hex digest.
 *
 * @param category - Detector sub-tag (e.g., `'console'`, `'http'`, `'img'`).
 * @param url - Page URL where the defect was observed.
 * @param msg - Diagnostic message or identifier.
 * @returns 16-character hex fingerprint string.
 */
function makeFp(category: string, url: string, msg: string): string {
  const cleanUrl = url.split('?')[0]
  return crypto.createHash('sha1').update(`${category}|${cleanUrl}|${msg.slice(0, 120)}`).digest('hex').slice(0, 16)
}

/**
 * Runs passive defect detectors against a single DOM `Observation` and returns newly synthesized `Finding` items.
 *
 * **Working:**
 * 1. Maps `obs.telemetry.consoleErrors` to `'console_network'` (`major`) findings.
 * 2. Maps `obs.telemetry.failedRequests` to `'console_network'` findings with severity based on status (`>=500` -> `critical`, third-party 4xx -> `info`, static/400/409/422/0 -> `minor`, other -> `major`).
 * 3. Maps `obs.brokenImages` (`naturalWidth=0`) to `'ui_accessibility'` (`minor`) findings.
 * 4. Emits up to 5 `'info'` accessibility advisories for clickable non-semantic elements (excluding `<label>`, raw IDs, and long cards) and one summary finding for unlabeled enabled form inputs.
 * 5. Forwards pre-computed `obs.layoutIssues` as `'ui_accessibility'` findings.
 *
 * @param obs - Captured page `Observation`.
 * @param stepId - Optional step identifier (`'init'` or `'step_NNN'`) attached to emitted findings.
 * @returns Array of detected `Finding` objects.
 */
export function runDetectors(obs: Observation, stepId?: string): Finding[] {
  const findings: Finding[] = []

  for (const msg of obs.telemetry.consoleErrors) {
    findings.push({
      id: crypto.randomUUID(),
      category: 'console_network',
      severity: 'major',
      title: `Console error: ${msg.slice(0, 110)}`,
      detail: msg,
      source: 'detector',
      stepId,
      url: obs.url,
      fingerprint: makeFp('console', obs.url, msg),
      evidence: { console: msg },
    })
  }

  for (const req of obs.telemetry.failedRequests) {
    const isStaticAsset = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(req.url)
    const obsOrigin = normalizeOrigin(obs.url)
    const reqOrigin = normalizeOrigin(req.url)
    const isThirdParty =
      req.sameOrigin !== undefined
        ? !req.sameOrigin
        : Boolean(obsOrigin && reqOrigin && reqOrigin !== obsOrigin)
    const severity =
      req.status >= 500
        ? 'critical'
        : isThirdParty && req.status >= 400 && req.status < 500
          ? 'info'
          : isStaticAsset || req.status === 400 || req.status === 409 || req.status === 422 || req.status === 0
            ? 'minor'
            : 'major'
    findings.push({
      id: crypto.randomUUID(),
      category: 'console_network',
      severity,
      title: `HTTP ${req.status || 'FAILED'} on ${req.method} ${req.url.slice(0, 90)}`,
      detail: `${req.method} ${req.url} returned status ${req.status || 'network failure'}`,
      source: 'detector',
      stepId,
      url: obs.url,
      fingerprint: makeFp('http', obs.url, `${req.method}|${req.url.split('?')[0]}|${req.status}`),
      evidence: { request: req },
    })
  }

  for (const img of obs.brokenImages) {
    findings.push({
      id: crypto.randomUUID(),
      category: 'ui_accessibility',
      severity: 'minor',
      title: `Broken image: ${img.alt || img.src.slice(-50)}`,
      detail: `Image failed to load (naturalWidth=0): ${img.src}`,
      source: 'detector',
      stepId,
      url: obs.url,
      fingerprint: makeFp('img', obs.url, img.src),
      evidence: {},
    })
  }

  const clickableNonSemantic = obs.elements
    .filter((e) => {
      if (!e.nonSemantic) return false
      // Native form <label> with cursor:pointer is standard accessible HTML, not a bug
      if (e.tag === 'label') return false
      const nm = (e.name || '').trim()
      // Skip raw agent IDs ("e24") and long paragraph cards
      if (!nm || /^e\d+$/i.test(nm) || nm.length > 48) return false
      return true
    })
    .slice(0, 5)

  for (const el of clickableNonSemantic) {
    const cleanName = el.name.trim().slice(0, 42)
    findings.push({
      id: crypto.randomUUID(),
      category: 'ui_accessibility',
      severity: 'info',
      title: `Non-semantic clickable <${el.tag}> "${cleanName}"`,
      detail: `Uses <${el.tag}> with cursor:pointer instead of a native <button>/<a> or role="button" + tabindex="0" (breaks keyboard Tab/Enter navigation).`,
      source: 'detector',
      stepId,
      url: obs.url,
      fingerprint: makeFp('nonsemantic', obs.url, `${el.tag}|${cleanName}`),
      evidence: {},
    })
  }

  const unlabeledInputs = obs.elements.filter(
    (e) =>
      (e.tag === 'input' || e.tag === 'textarea' || e.tag === 'select') &&
      e.state.enabled &&
      (!(e.name || '').trim() || /^e\d+$/i.test((e.name || '').trim()))
  )
  if (unlabeledInputs.length > 0) {
    findings.push({
      id: crypto.randomUUID(),
      category: 'ui_accessibility',
      severity: 'info',
      title: `Form controls missing accessible labels (${unlabeledInputs.length})`,
      detail: `${unlabeledInputs.length} visible form field(s) have no explicit <label> or aria-label, making screen-reader identification difficult.`,
      source: 'detector',
      stepId,
      url: obs.url,
      fingerprint: makeFp('unlabeled-inputs', obs.url, String(unlabeledInputs.length)),
      evidence: {},
    })
  }

  for (const issue of obs.layoutIssues ?? []) {
    findings.push({
      id: crypto.randomUUID(),
      category: 'ui_accessibility',
      severity: issue.severity,
      title: issue.title.slice(0, 160),
      detail: issue.detail.slice(0, 500),
      source: 'detector',
      stepId,
      url: obs.url,
      fingerprint: makeFp('layout-' + issue.kind, obs.url, issue.title),
      evidence: {},
    })
  }

  return findings
}

