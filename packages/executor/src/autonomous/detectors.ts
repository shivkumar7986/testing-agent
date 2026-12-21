// Passive defect detectors converting page observations into deduplicated, fingerprinted findings.
// Edit this file when adjusting HTTP/console severity mapping, broken-image checks, or accessibility thresholds.
import crypto from 'node:crypto'
import type { Finding } from '@testing-agent/shared'
import type { Observation } from './observe'
import { normalizeOrigin } from './telemetry'

// --- Types & Constants ---

const THIRD_PARTY_AD_TRACKER_HOST_RE =
  /(?:^|\.)(?:googlesyndication\.com|adservice\.google\.|doubleclick\.net|amazon-adsystem\.com|google-analytics\.com|googletagmanager\.com|connect\.facebook\.net|facebook\.net|hotjar\.com|clarity\.ms|taboola\.com|outbrain\.com)(?:$|[/?#])/i

const GENERIC_RESOURCE_CONSOLE_ERR_RE =
  /failed to load resource.*(?:net::err_name_not_resolved|net::err_blocked_by_client|net::err_failed|net::err_connection_refused|net::err_connection_timed_out|net::err_aborted|net::err_ssl_protocol_error|net::err_internet_disconnected|net::err_address_unreachable)/i

// --- Helpers ---

/** Computes a stable 16-char SHA-1 fingerprint for deduplicating passive findings across steps. */
function makeFp(category: string, url: string, msg: string): string {
  const cleanUrl = url.split('?')[0]
  return crypto.createHash('sha1').update(`${category}|${cleanUrl}|${msg.slice(0, 120)}`).digest('hex').slice(0, 16)
}

function isThirdPartyRequest(
  req: Observation['telemetry']['failedRequests'][number],
  obsOrigin: string
): boolean {
  if (req.sameOrigin !== undefined) return !req.sameOrigin
  const reqOrigin = normalizeOrigin(req.url)
  return Boolean(obsOrigin && reqOrigin && reqOrigin !== obsOrigin)
}

// Match only the request hostname when parseable so query params never mask a real host failure.
function isThirdPartyAdTrackerRequest(
  req: Observation['telemetry']['failedRequests'][number],
  obsOrigin: string
): boolean {
  if (!isThirdPartyRequest(req, obsOrigin)) return false
  let host = ''
  try {
    host = new URL(req.url).hostname.toLowerCase()
  } catch {
    host = ''
  }
  return THIRD_PARTY_AD_TRACKER_HOST_RE.test(host || req.url)
}

// --- Main Flow ---

/** Runs passive console, network, broken-image, accessibility, and layout detectors on a single `Observation`. */
export function runDetectors(obs: Observation, stepId?: string): Finding[] {
  const findings: Finding[] = []
  const obsOrigin = normalizeOrigin(obs.url)
  const statusZeroRequests = obs.telemetry.failedRequests.filter((req) => req.status === 0)
  const allStatusZeroAreAdTrackers =
    statusZeroRequests.length > 0 &&
    statusZeroRequests.every((req) => isThirdPartyAdTrackerRequest(req, obsOrigin))

  for (const msg of obs.telemetry.consoleErrors) {
    const isAdTrackerConsoleNoise =
      allStatusZeroAreAdTrackers && GENERIC_RESOURCE_CONSOLE_ERR_RE.test(msg)
    findings.push({
      id: crypto.randomUUID(),
      category: 'console_network',
      severity: isAdTrackerConsoleNoise ? 'info' : 'major',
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
    const isThirdParty = isThirdPartyRequest(req, obsOrigin)
    const isAdTracker = isThirdPartyAdTrackerRequest(req, obsOrigin)
    const isThirdPartyNoise =
      (isThirdParty && req.status >= 400 && req.status < 500) ||
      (isAdTracker && (req.status === 0 || (req.status >= 400 && req.status < 500)))
    // 5xx -> critical, third-party 4xx or ad/tracker 0/4xx -> info, static/validation/network-0 -> minor, same-origin 4xx -> major
    const severity =
      req.status >= 500
        ? 'critical'
        : isThirdPartyNoise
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

  // Cap non-semantic clickables at 5 per observation to avoid flooding findings on widget-heavy pages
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

