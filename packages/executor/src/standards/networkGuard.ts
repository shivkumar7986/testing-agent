// Selective safety guard and passive XHR/fetch response observer for negative form validation probes.
// Edit this file when tuning sensitive mutation URL patterns or server-side validation payload detection.
import type { Page, Request, Response, Route } from 'playwright'
import { normalizeOrigin } from '../autonomous/telemetry'
import type {
  InterceptedSubmitRequest,
  ObservedSubmitResponse,
  ProbeNetworkState,
} from './types'

// --- Types & Constants ---

export interface MutationGuard {
  setActive: (active: boolean) => void
  resetProbe: () => void
  readProbeState: () => ProbeNetworkState
  consumeInterceptedSubmit: () => InterceptedSubmitRequest | null
  uninstall: () => Promise<void>
}

export interface ValidationResponseAnalysis {
  isValidationError: boolean
  validationMessage: string | null
  isPositive2xx: boolean
}

export const SAFETY_BLOCK_NOTE =
  'Server-side submission blocked by safety guard — client-side validation not present'

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

const BLOCKED_MUTATION_SEGMENT_RE =
  /(?:^|[/._-])(checkout|payments?|pay|charges?|orders?|purchases?|delete|remove|destroy|cancel|transfers?|billing|subscribe|unsubscribe|refunds?|payouts?|withdraw(?:al)?)(?:$|[/._-])/i

const ACTION_QUERY_KEYS = new Set(['action', 'route', 'op', 'cmd', 'task'])

const THIRD_PARTY_TELEMETRY_HOST_RE =
  /(?:google-analytics|googletagmanager|doubleclick|facebook|connect\.facebook|sentry|datadoghq|hotjar|mixpanel|segment|amplitude|intercom|fullstory|clarity\.ms|posthog|plausible|newrelic|nr-data|bugsnag|rollbar|heap|hubspot)\./i

const LOOKUP_ENDPOINT_RE =
  /(?:^|[/._-])(lookup|autocomplete|suggest|availability|heartbeat|ping|analytics|telemetry|metrics|beacon|csp-?report|collect|check-?(?:email|user|username|phone|availability))(?:$|[/._-])/i

const FULL_HTML_DOC_RE = /^\s*(?:<!doctype\s+html|<html\b)/i

const TEXT_READABLE_CT_RE =
  /(?:json|text\/plain|text\/html|text\/x-component|xml|javascript|application\/problem)/i

const VALIDATION_ERROR_TEXT_RE =
  /\b(is\s+required|field\s+is\s+required|required\s+field|cannot\s+be\s+(?:empty|blank)|must\s+(?:be|contain|have|include|match)|should\s+(?:be|contain|have|include|match)|do\s+not\s+match|does\s+not\s+match|don'?t\s+match|mismatch|invalid|not\s+(?:valid|allowed)|too\s+(?:short|long)|at\s+least|at\s+most|please\s+(?:enter|provide|fill|select|choose|check|fix|correct)|validation\s+(?:error|failed?)|already\s+(?:exists?|taken|registered|in\s+use)|duplicate\s+(?:email|username|entry)|incorrect|wrong\s+(?:password|email|credentials?)|weak\s+password|missing\s+required)\b/i

const NEGATIVE_STATUS_STR_RE = /^(?:error|fail(?:ed|ure)?|invalid|false|validation[_-]?error)$/i
const POSITIVE_STATUS_STR_RE = /^(?:success|ok|passed|valid|true|1)$/i

const ERROR_CONTAINER_KEYS = [
  'errors',
  'error',
  'validation',
  'validationErrors',
  'validation_errors',
  'fieldErrors',
  'field_errors',
  'formErrors',
  'form_errors',
  'invalidFields',
  'invalid_fields',
  'errorMessages',
  'error_messages',
]

const MESSAGE_KEYS = ['message', 'msg', 'detail', 'reason', 'errorMessage', 'error_message']
const NESTED_DATA_KEYS = ['data', 'result', 'response', 'payload']

const MAX_RESPONSE_BODY_CHARS = 4096

// --- URL Classification Helpers ---

/** Splits camelCase boundaries into hyphens so `/placeOrder` and `/deleteUser` match segment checks. */
function normalizeSegmentText(raw: string): string {
  return raw.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

/** Returns true when a URL targets a sensitive or irreversible mutation endpoint (payments, orders, deletes, billing). */
export function isBlockedMutationUrl(url: string): boolean {
  const trimmed = (url || '').trim()
  if (!trimmed) return false

  let pathname = trimmed
  let actionValues: string[] = []
  try {
    const parsed = new URL(trimmed)
    pathname = parsed.pathname
    // Inspect only endpoint-selector query params so redirect params like `?next=/checkout` are ignored
    for (const [k, v] of parsed.searchParams.entries()) {
      if (ACTION_QUERY_KEYS.has(k.toLowerCase()) && v.trim()) {
        actionValues.push(v.trim())
      }
    }
  } catch {
    pathname = trimmed.split(/[?#]/)[0]
  }

  if (BLOCKED_MUTATION_SEGMENT_RE.test(normalizeSegmentText(pathname))) {
    return true
  }
  return actionValues.some((val) => BLOCKED_MUTATION_SEGMENT_RE.test(normalizeSegmentText(val)))
}

/** Returns true when a request targets a known third-party analytics or telemetry host. */
function isThirdPartyTelemetryUrl(rawUrl: string): boolean {
  try {
    return THIRD_PARTY_TELEMETRY_HOST_RE.test(new URL(rawUrl).hostname)
  } catch {
    return false
  }
}

/** Returns true when a request shares the same origin or registrable base domain as `startUrl`. */
function isSameSiteOrOrigin(rawUrl: string, startUrl: string): boolean {
  const startNorm = normalizeOrigin(startUrl)
  const reqNorm = normalizeOrigin(rawUrl)
  if (!startNorm || !reqNorm) return true
  if (reqNorm === startNorm) return true

  try {
    const aParts = new URL(startUrl).hostname.toLowerCase().replace(/^www\./, '').split('.')
    const bParts = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '').split('.')
    if (aParts.length < 2 || bParts.length < 2) return false
    return (
      aParts[aParts.length - 1] === bParts[bParts.length - 1] &&
      aParts[aParts.length - 2] === bParts[bParts.length - 2]
    )
  } catch {
    return false
  }
}

/** Returns true when a URL is an availability/autocomplete/telemetry endpoint rather than a form submit. */
function isLookupOrBackgroundUrl(rawUrl: string): boolean {
  let pathname = rawUrl
  try {
    pathname = new URL(rawUrl).pathname
  } catch {
    pathname = rawUrl.split(/[?#]/)[0]
  }
  return LOOKUP_ENDPOINT_RE.test(normalizeSegmentText(pathname))
}

// --- Response Payload Inspection ---

/** Recursively extracts the first non-empty error string from a JSON error value (string, array, or map). */
function extractNonEmptyErrorValue(val: unknown, depth = 0): string | null {
  if (depth > 2 || val === null || val === undefined || val === false) return null
  if (val === true) return 'Validation error'

  if (typeof val === 'string') {
    const clean = val.replace(/\s+/g, ' ').trim()
    if (!clean || /^(?:none|null|false|ok|success)$/i.test(clean)) return null
    return clean.slice(0, 180)
  }

  if (Array.isArray(val)) {
    for (const item of val) {
      const hit = extractNonEmptyErrorValue(item, depth + 1)
      if (hit) return hit
    }
    return null
  }

  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>
    for (const key of MESSAGE_KEYS) {
      const hit = extractNonEmptyErrorValue(obj[key], depth + 1)
      if (hit) return hit
    }
    for (const entryVal of Object.values(obj)) {
      const hit = extractNonEmptyErrorValue(entryVal, depth + 1)
      if (hit) return hit
    }
  }

  return null
}

/** Picks the best short message field from a JSON payload object. */
function pickPayloadMessage(obj: Record<string, unknown>): string | null {
  for (const key of MESSAGE_KEYS) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.replace(/\s+/g, ' ').trim().slice(0, 180)
    }
  }
  return null
}

/** Inspects a single JSON object for explicit failure flags, non-empty validation keys, or validation messages. */
function inspectJsonObject(
  obj: Record<string, unknown>,
  acceptAuthRejection: boolean
): string | null {
  const statusVal = obj.status
  const statusCode = obj.statusCode ?? obj.code
  const explicitFailureFlag =
    obj.success === false ||
    obj.ok === false ||
    obj.valid === false ||
    statusVal === false ||
    statusVal === 0 ||
    statusVal === '0' ||
    (typeof statusVal === 'string' && NEGATIVE_STATUS_STR_RE.test(statusVal.trim())) ||
    obj.error === true ||
    obj.hasError === true ||
    obj.has_error === true ||
    obj.validation_error === true ||
    statusVal === 400 ||
    statusVal === 422 ||
    statusCode === 400 ||
    statusCode === 422 ||
    (acceptAuthRejection && (statusVal === 401 || statusCode === 401))

  for (const key of ERROR_CONTAINER_KEYS) {
    if (!(key in obj)) continue
    const extracted = extractNonEmptyErrorValue(obj[key])
    if (extracted) return extracted
  }

  const msg = pickPayloadMessage(obj)
  if (explicitFailureFlag) {
    return msg || 'Server returned validation failure payload'
  }

  const explicitlyPositive =
    obj.success === true ||
    obj.ok === true ||
    obj.valid === true ||
    statusVal === true ||
    statusVal === 1 ||
    (typeof statusVal === 'string' && POSITIVE_STATUS_STR_RE.test(statusVal.trim()))

  if (!explicitlyPositive && msg && VALIDATION_ERROR_TEXT_RE.test(msg)) {
    return msg
  }
  return null
}

/** Parses standard JSON or Next.js RSC flight lines into candidate objects for validation error scanning. */
function parseCandidateJsonObjects(bodyText: string): Record<string, unknown>[] {
  const trimmed = bodyText.trim()
  if (!trimmed) return []

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return [parsed as Record<string, unknown>]
      }
    } catch {
      // Fall through to line-based parsing
    }
  }

  const objects: Record<string, unknown>[] = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const jsonStart = line.startsWith('{')
      ? 0
      : /^[0-9a-zA-Z]+:\{/.test(line)
        ? line.indexOf('{')
        : -1
    if (jsonStart < 0) continue
    try {
      const parsed = JSON.parse(line.slice(jsonStart))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>)
      }
    } catch {
      // Ignore non-JSON flight lines
    }
  }
  return objects
}

/** Classifies an observed HTTP response as a server-side validation rejection, positive 2xx, or neutral. */
export function inspectValidationResponse(
  status: number,
  bodyText: string,
  contentType: string,
  acceptAuthRejection = false
): ValidationResponseAnalysis {
  const trimmed = (bodyText || '').trim()
  const lowerCt = (contentType || '').toLowerCase()
  const isFullHtml =
    FULL_HTML_DOC_RE.test(trimmed) || (lowerCt.includes('text/html') && /<body\b/i.test(trimmed))

  const jsonObjects = isFullHtml ? [] : parseCandidateJsonObjects(trimmed)

  const findJsonError = (): string | null => {
    for (const obj of jsonObjects) {
      const topHit = inspectJsonObject(obj, acceptAuthRejection)
      if (topHit) return topHit
      for (const nestedKey of NESTED_DATA_KEYS) {
        const nested = obj[nestedKey]
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          const nestedHit = inspectJsonObject(nested as Record<string, unknown>, acceptAuthRejection)
          if (nestedHit) return nestedHit
        }
      }
    }
    return null
  }

  const isRejectionStatus =
    status === 400 ||
    status === 422 ||
    (acceptAuthRejection && (status === 401 || status === 403))

  if (isRejectionStatus) {
    const jsonErr = findJsonError()
    const plainSnippet =
      !isFullHtml && trimmed.length > 0 && trimmed.length <= 180
        ? trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        : null
    return {
      isValidationError: true,
      validationMessage: jsonErr || plainSnippet || `HTTP ${status} validation error`,
      isPositive2xx: false,
    }
  }

  // Non-2xx statuses (3xx redirects, 5xx errors, 404/405) are neither validation passes nor positive 2xx submits
  if (status < 200 || status >= 300) {
    return { isValidationError: false, validationMessage: null, isPositive2xx: false }
  }

  if (!trimmed) {
    return { isValidationError: false, validationMessage: null, isPositive2xx: true }
  }

  // Full HTML document responses are judged via live rendered DOM checks to avoid matching `<input required>`
  if (isFullHtml) {
    return { isValidationError: false, validationMessage: null, isPositive2xx: false }
  }

  if (jsonObjects.length > 0) {
    const jsonErr = findJsonError()
    if (jsonErr) {
      return { isValidationError: true, validationMessage: jsonErr, isPositive2xx: false }
    }
    return { isValidationError: false, validationMessage: null, isPositive2xx: true }
  }

  // Fallback for truncated JSON snippets or plain-text / HTML-fragment XHR validation responses
  const hasJsonFailurePattern =
    /"(?:success|status|ok|valid)"\s*:\s*false\b/i.test(trimmed) ||
    /"status"\s*:\s*(?:0|"0"|"error"|"fail(?:ed|ure)?"|"invalid")/i.test(trimmed) ||
    /"(?:errors?|validation(?:Errors|_errors)?|fieldErrors|field_errors)"\s*:\s*(?:"[^"]{2,}"|\[[^\]]+\]|\{[^}]+\}|true)/i.test(
      trimmed
    )

  if (hasJsonFailurePattern) {
    return {
      isValidationError: true,
      validationMessage: trimmed.slice(0, 180),
      isPositive2xx: false,
    }
  }

  const strippedText = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (
    strippedText.length >= 4 &&
    strippedText.length <= 600 &&
    VALIDATION_ERROR_TEXT_RE.test(strippedText)
  ) {
    return {
      isValidationError: true,
      validationMessage: strippedText.slice(0, 180),
      isPositive2xx: false,
    }
  }

  return { isValidationError: false, validationMessage: null, isPositive2xx: true }
}

// --- Main Guard Installer ---

/** Installs a selective mutation safety guard and passive XHR/fetch response observer for form standard probes. */
export async function installMutationGuard(page: Page, startUrl: string): Promise<MutationGuard> {
  let guardActive = false
  let probeEpoch = 0
  let blockedSubmitReq: InterceptedSubmitRequest | null = null
  let responses: ObservedSubmitResponse[] = []
  let lastResponseAt = 0
  let sawDocumentReload = false

  const inFlightByReq = new Map<Request, number>()
  const readingBodyReqs = new WeakSet<Request>()

  const isTrackableRequest = (req: Request): boolean => {
    if (!guardActive) return false
    const method = req.method().toUpperCase()
    if (!MUTATING_METHODS.has(method)) return false
    const resType = req.resourceType()
    if (resType !== 'xhr' && resType !== 'fetch' && resType !== 'document') return false
    const rawUrl = req.url()
    if (isThirdPartyTelemetryUrl(rawUrl)) return false
    return isSameSiteOrOrigin(rawUrl, startUrl)
  }

  const routeHandler = async (route: Route) => {
    if (!guardActive) return route.fallback()
    const req = route.request()
    const method = req.method().toUpperCase()
    if (!MUTATING_METHODS.has(method)) {
      return route.fallback()
    }
    const rawUrl = req.url()
    if (isThirdPartyTelemetryUrl(rawUrl)) {
      return route.fallback()
    }
    const shouldHardBlock =
      isBlockedMutationUrl(rawUrl) ||
      (method === 'DELETE' && isSameSiteOrOrigin(rawUrl, startUrl))
    if (shouldHardBlock) {
      blockedSubmitReq = { method, url: rawUrl.slice(0, 160) }
      return route.abort('aborted')
    }
    return route.fallback()
  }

  const onRequest = (req: Request) => {
    if (!isTrackableRequest(req)) return
    inFlightByReq.set(req, probeEpoch)
  }

  const onResponse = (res: Response) => {
    const req = res.request()
    const trackedEpoch = inFlightByReq.get(req)
    if (trackedEpoch === undefined && !isTrackableRequest(req)) return

    const epochForRes = trackedEpoch ?? probeEpoch
    const resType = req.resourceType()
    if (resType === 'document' && epochForRes === probeEpoch) {
      sawDocumentReload = true
    }

    const status = res.status()
    const rawUrl = res.url()
    const method = req.method().toUpperCase()
    const contentType = (res.headers()['content-type'] || '').toLowerCase()
    const canReadBody =
      status !== 204 &&
      status !== 304 &&
      (status < 300 || status >= 400) &&
      (!contentType || TEXT_READABLE_CT_RE.test(contentType))

    readingBodyReqs.add(req)
    if (trackedEpoch === undefined) {
      inFlightByReq.set(req, epochForRes)
    }

    const bodyPromise = canReadBody
      ? res.text().then((t) => t.slice(0, MAX_RESPONSE_BODY_CHARS)).catch(() => '')
      : Promise.resolve('')

    void bodyPromise
      .then((bodySnippet) => {
        if (epochForRes !== probeEpoch) return
        const analysis = inspectValidationResponse(status, bodySnippet, contentType, false)
        const now = Date.now()
        responses.push({
          method,
          url: rawUrl.slice(0, 160),
          status,
          resourceType: resType,
          contentType,
          bodySnippet: bodySnippet.slice(0, 600),
          isValidationError: analysis.isValidationError,
          validationMessage: analysis.validationMessage,
          isPositive2xx: analysis.isPositive2xx,
          isLookupEndpoint: isLookupOrBackgroundUrl(rawUrl),
          receivedAt: now,
        })
        lastResponseAt = now
      })
      .finally(() => {
        inFlightByReq.delete(req)
      })
  }

  const onRequestFinished = (req: Request) => {
    if (!readingBodyReqs.has(req)) {
      inFlightByReq.delete(req)
    }
  }

  const onRequestFailed = (req: Request) => {
    inFlightByReq.delete(req)
  }

  await page.route('**/*', routeHandler)
  page.on('request', onRequest)
  page.on('response', onResponse)
  page.on('requestfinished', onRequestFinished)
  page.on('requestfailed', onRequestFailed)

  return {
    setActive(active: boolean) {
      guardActive = active
    },
    resetProbe() {
      probeEpoch += 1
      blockedSubmitReq = null
      responses = []
      lastResponseAt = 0
      sawDocumentReload = false
      inFlightByReq.clear()
    },
    readProbeState(): ProbeNetworkState {
      let inFlightCount = 0
      for (const epoch of inFlightByReq.values()) {
        if (epoch === probeEpoch) inFlightCount += 1
      }
      return {
        blockedSubmit: blockedSubmitReq,
        responses: responses.slice(),
        inFlightCount,
        lastResponseAt,
        sawDocumentReload,
      }
    },
    consumeInterceptedSubmit() {
      const hit = blockedSubmitReq
      blockedSubmitReq = null
      return hit
    },
    async uninstall() {
      guardActive = false
      inFlightByReq.clear()
      page.off('request', onRequest)
      page.off('response', onResponse)
      page.off('requestfinished', onRequestFinished)
      page.off('requestfailed', onRequestFailed)
      await page.unroute('**/*', routeHandler).catch(() => {})
    },
  }
}
