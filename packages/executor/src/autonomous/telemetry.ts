/**
 * @file Playwright Console, PageError, Native Dialog, and HTTP Request Telemetry Collector
 *
 * **Purpose:**
 * Attaches listeners to a Playwright `Page` to capture console errors, uncaught page errors, native browser
 * `alert`/`confirm` dialogs (auto-dismissing destructive confirms unless approved), and same-origin/third-party HTTP telemetry.
 *
 * **Key Contents:**
 * - Interfaces: `TelemetryRequestEntry`, `TelemetrySnapshot`, `TelemetryCollector`.
 * - `normalizeOrigin`: Canonicalizes URLs by protocol + lowercase host (normalizing `www.` and `127.0.0.1`).
 * - `attachTelemetry`: Registers `dialog`, `console`, `pageerror`, `request`, `response`, and `requestfailed` listeners
 *   and returns `drain()`, `window()`, and `setApprovedDestructiveWindow()`.
 *
 * **How It Works:**
 * `autonomousRunner.ts` attaches telemetry per active page. Before executing an action, it calls `drain()` to reset
 * per-step buffers, toggles `setApprovedDestructiveWindow(true)` around approved destructive clicks, and queries
 * `window(start, end, origin)` after execution to inspect `fetch`/`xhr`/`document` responses tied to that action.
 */
import type { Page, Request } from 'playwright'

/** Recorded network request metadata stored in the rolling `requestLog` ring buffer. */
export interface TelemetryRequestEntry {
  method: string
  url: string
  resourceType: string
  sameOrigin: boolean
  status: number | null
  startedAt: number
}

/** Per-step buffered telemetry returned and cleared by `TelemetryCollector.drain()`. */
export interface TelemetrySnapshot {
  consoleErrors: string[]
  failedRequests: Array<{
    method: string
    url: string
    status: number
    resourceType?: string
    sameOrigin?: boolean
    startedAt?: number
  }>
  dialogMessages: string[]
}

/** Safe, allowlisted main-document response metadata captured for passive Site Info diagnostics. */
export interface MainDocumentCapture {
  url: string
  status: number
  headers: Record<string, string>
}

/** Deduplicated failed asset or API request recorded across the run for Site Info broken-asset reporting. */
export interface SiteFailedRequestRecord {
  method: string
  url: string
  status: number
  resourceType: string
  sameOrigin: boolean
}

/** Aggregated passive network telemetry exposed for `SiteInfoSummary` assembly (never contains bodies or secrets). */
export interface SiteTelemetryData {
  mainDoc: MainDocumentCapture | null
  contentLengthByUrl: Record<string, number>
  apiDurationsMs: number[]
  totalResponses: number
  mainDocNavigations: number
  failedAssets: SiteFailedRequestRecord[]
}

/** Handle exposing step-level telemetry draining, time-windowed request queries, destructive dialog state, and passive site telemetry. */
export interface TelemetryCollector {
  drain(): TelemetrySnapshot
  window(startMs: number, endMs: number, baseOrigin?: string): TelemetryRequestEntry[]
  setApprovedDestructiveWindow(active: boolean): void
  getSiteTelemetry(): SiteTelemetryData
  requestMainDocRefresh(): void
}

/**
 * Normalizes an HTTP(S) URL string to its canonical `protocol//host` origin (`www.` stripped, `127.0.0.1` -> `localhost`).
 *
 * **Working:**
 * Parses `urlStr`, rejects non-HTTP(S) schemes, normalizes host, and returns `''` on invalid URLs.
 *
 * @param urlStr - URL string to normalize.
 * @returns Canonical origin string, or `''` if invalid or non-HTTP(S).
 */
export function normalizeOrigin(urlStr: string): string {
  try {
    const u = new URL(urlStr)
    if (!/^https?:$/i.test(u.protocol)) return ''
    const host = u.host
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/^127\.0\.0\.1(?=:|$)/, 'localhost')
    return `${u.protocol.toLowerCase()}//${host}`
  } catch {
    return ''
  }
}

const DESTRUCTIVE_DIALOG_RE =
  /\b(delete|remove|destroy|deactivate|archive|revoke|purge|terminate|log ?out|sign ?out|permanently)\b/i

const MAX_REQUEST_LOG = 300
const MAX_CONTENT_LENGTH_ENTRIES = 400
const MAX_API_DURATIONS = 500
const MAX_FAILED_ASSETS = 200

/** Strict allowlist of non-sensitive response headers safe to store for Site Info diagnostics. */
const ALLOWED_SITE_HEADERS = new Set([
  'server',
  'x-powered-by',
  'cf-ray',
  'x-vercel-id',
  'x-netlify-request-id',
  'x-amz-cf-id',
  'x-fastly-request-id',
  'fly-request-id',
  'x-aspnet-version',
  'x-generator',
  'x-drupal-cache',
  'x-shopify-stage',
  'x-nextjs-cache',
  'content-security-policy',
  'strict-transport-security',
  'x-frame-options',
  'x-content-type-options',
])

const LOGIN_LIKE_URL_RE = /\/(?:log[-_]?in|sign[-_]?in|auth(?:\/|$)|oauth)(?:\/|$|\?)/i

function stripUrlQuery(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return `${u.origin}${u.pathname}`
  } catch {
    const q = rawUrl.indexOf('?')
    const h = rawUrl.indexOf('#')
    const end = q >= 0 && h >= 0 ? Math.min(q, h) : q >= 0 ? q : h
    return end >= 0 ? rawUrl.slice(0, end) : rawUrl
  }
}

function isLoginLikeUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    return LOGIN_LIKE_URL_RE.test(u.pathname)
  } catch {
    return LOGIN_LIKE_URL_RE.test(rawUrl)
  }
}

/**
 * Attaches console, pageerror, dialog, and network listeners to a Playwright `Page` and returns a `TelemetryCollector`.
 *
 * **Working:**
 * 1. Maintains a bounded (`MAX_REQUEST_LOG = 300`) ring buffer of `TelemetryRequestEntry` records indexed via a `WeakMap<Request, TelemetryRequestEntry>`.
 * 2. Handles native `dialog` events: accepts `alert` and non-destructive `confirm` dialogs (or destructive ones during `approvedDestructiveWindow`), dismissing others and logging their text.
 * 3. Captures `console.error` (ignoring `ERR_BLOCKED_BY_CLIENT` from `installGuard`) and uncaught `pageerror` events.
 * 4. Records HTTP `>= 400` responses and non-aborted `requestfailed` (`status = 0`) events into `failedRequests`.
 * 5. Exposes `drain()` (returns and clears buffers), `window(startMs, endMs, overrideOrigin)` (queries same-origin `fetch`/`xhr`/`document` requests), and `setApprovedDestructiveWindow()`.
 *
 * @param page - Playwright `Page` to instrument.
 * @param baseOrigin - Optional baseline origin used to compute `sameOrigin` flags.
 * @returns `TelemetryCollector` interface bound to `page`.
 */
export function attachTelemetry(page: Page, baseOrigin?: string): TelemetryCollector {
  let consoleErrors: string[] = []
  let failedRequests: TelemetrySnapshot['failedRequests'] = []
  let dialogMessages: string[] = []
  let approvedDestructiveWindow = false
  const requestLog: TelemetryRequestEntry[] = []
  const reqMap = new WeakMap<Request, TelemetryRequestEntry>()

  // Passive site telemetry (strictly non-blocking, zero response.body() calls, zero secret/cookie values)
  let mainDoc: MainDocumentCapture | null = null
  let mainDocWasLogin = false
  let docRefreshRequested = false
  let totalResponses = 0
  let mainDocNavigations = 0
  const contentLengthByUrl = new Map<string, number>()
  const apiDurationsMs: number[] = []
  const apiDurationIdxMap = new WeakMap<Request, number>()
  const failedAssetsMap = new Map<string, SiteFailedRequestRecord>()

  const resolveOrigin = (override?: string): string => {
    return normalizeOrigin(override || baseOrigin || page.url())
  }

  const pushRequestEntry = (entry: TelemetryRequestEntry) => {
    requestLog.push(entry)
    if (requestLog.length > MAX_REQUEST_LOG) {
      requestLog.shift()
    }
  }

  page.on('dialog', (dialog) => {
    const txt = dialog.message().replace(/\s+/g, ' ').trim().slice(0, 240)
    const dtype = dialog.type()
    const isDestructive = DESTRUCTIVE_DIALOG_RE.test(txt)
    const shouldAccept =
      dtype === 'alert' || (dtype === 'confirm' && (!isDestructive || approvedDestructiveWindow))
    if (txt) {
      dialogMessages.push(
        `Browser ${dtype} (${shouldAccept ? 'accepted' : 'dismissed'}): ${txt}`
      )
    }
    if (shouldAccept) {
      void dialog.accept().catch(() => {})
    } else {
      void dialog.dismiss().catch(() => {})
    }
  })

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text().replace(/\s+/g, ' ').trim().slice(0, 300)
      // Ignore synthetic network-guard aborts caused by our own installGuard()
      if (txt && !/ERR_BLOCKED_BY_CLIENT/i.test(txt)) {
        consoleErrors.push(txt)
      }
    }
  })

  page.on('pageerror', (err) => {
    const txt = (err?.message || String(err)).replace(/\s+/g, ' ').trim().slice(0, 300)
    if (txt) consoleErrors.push(`Uncaught: ${txt}`)
  })

  page.on('request', (req) => {
    const url = req.url().slice(0, 240)
    const baseNorm = resolveOrigin()
    const entry: TelemetryRequestEntry = {
      method: req.method().toUpperCase(),
      url,
      resourceType: req.resourceType(),
      sameOrigin: Boolean(baseNorm && normalizeOrigin(url) === baseNorm),
      status: null,
      startedAt: Date.now(),
    }
    pushRequestEntry(entry)
    reqMap.set(req, entry)
  })

  page.on('response', (res) => {
    const status = res.status()
    const req = res.request()
    const url = res.url().slice(0, 240)
    let entry = reqMap.get(req)
    if (!entry) {
      const baseNorm = resolveOrigin()
      entry = {
        method: req.method().toUpperCase(),
        url,
        resourceType: req.resourceType(),
        sameOrigin: Boolean(baseNorm && normalizeOrigin(url) === baseNorm),
        status,
        startedAt: Date.now(),
      }
      pushRequestEntry(entry)
      reqMap.set(req, entry)
    } else {
      entry.status = status
    }
    if (status >= 400) {
      failedRequests.push({
        method: entry.method,
        url,
        status,
        resourceType: entry.resourceType,
        sameOrigin: entry.sameOrigin,
        startedAt: entry.startedAt,
      })
    }

    // Non-blocking passive Site Info capture (headers & timing metadata only; NEVER response.body())
    try {
      totalResponses++
      const headers = res.headers()
      const rawLen = headers['content-length']
      if (rawLen && contentLengthByUrl.size < MAX_CONTENT_LENGTH_ENTRIES) {
        const parsedLen = Number.parseInt(rawLen, 10)
        if (Number.isFinite(parsedLen) && parsedLen > 0) {
          contentLengthByUrl.set(res.url(), parsedLen)
        }
      }

      if (entry.resourceType === 'document' && req.frame() === page.mainFrame()) {
        if (status >= 200 && status < 300) {
          mainDocNavigations++
          const contentType = (headers['content-type'] || '').toLowerCase()
          const isHtmlDoc =
            !contentType ||
            contentType.includes('text/html') ||
            contentType.includes('application/xhtml')
          const baseNorm = resolveOrigin()
          const isSameOriginDoc = entry.sameOrigin || !baseNorm
          if (isHtmlDoc && isSameOriginDoc) {
            const fullUrl = res.url()
            const curIsLogin = isLoginLikeUrl(fullUrl)
            const shouldCapture =
              !mainDoc ||
              (mainDocWasLogin && !curIsLogin) ||
              (docRefreshRequested && !curIsLogin)
            if (shouldCapture) {
              const picked: Record<string, string> = {}
              for (const [k, v] of Object.entries(headers)) {
                const lk = k.toLowerCase()
                if (ALLOWED_SITE_HEADERS.has(lk) && typeof v === 'string' && v.trim()) {
                  picked[lk] = v.trim().slice(0, 512)
                }
              }
              mainDoc = {
                url: stripUrlQuery(fullUrl),
                status,
                headers: picked,
              }
              mainDocWasLogin = curIsLogin
              if (!curIsLogin) docRefreshRequested = false
            }
          }
        }
      }

      if (entry.resourceType === 'fetch' || entry.resourceType === 'xhr') {
        const elapsed = Date.now() - entry.startedAt
        if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 120_000) {
          if (apiDurationsMs.length < MAX_API_DURATIONS) {
            const idx = apiDurationsMs.length
            apiDurationsMs.push(Math.round(elapsed))
            apiDurationIdxMap.set(req, idx)
          }
        }
      }

      if (status >= 400 && failedAssetsMap.size < MAX_FAILED_ASSETS) {
        const cleanFailedUrl = stripUrlQuery(res.url()).slice(0, 240)
        const key = `${entry.method}|${cleanFailedUrl}|${status}`
        if (!failedAssetsMap.has(key)) {
          failedAssetsMap.set(key, {
            method: entry.method,
            url: cleanFailedUrl,
            status,
            resourceType: entry.resourceType,
            sameOrigin: entry.sameOrigin,
          })
        }
      }
    } catch {
      // Never block or fail page listeners during passive Site Info capture
    }
  })

  page.on('requestfinished', (req) => {
    try {
      const rType = req.resourceType()
      if (rType !== 'fetch' && rType !== 'xhr') return
      const timing = req.timing()
      const entry = reqMap.get(req)
      let dur: number | null = null
      if (
        timing &&
        Number.isFinite(timing.responseEnd) &&
        Number.isFinite(timing.requestStart) &&
        timing.responseEnd > 0 &&
        timing.requestStart >= 0 &&
        timing.responseEnd >= timing.requestStart
      ) {
        dur = Math.round(timing.responseEnd - timing.requestStart)
      } else if (entry) {
        dur = Math.round(Date.now() - entry.startedAt)
      }
      if (dur === null || !Number.isFinite(dur) || dur < 0 || dur >= 120_000) return
      const existingIdx = apiDurationIdxMap.get(req)
      if (existingIdx !== undefined && existingIdx < apiDurationsMs.length) {
        apiDurationsMs[existingIdx] = dur
      } else if (apiDurationsMs.length < MAX_API_DURATIONS) {
        apiDurationIdxMap.set(req, apiDurationsMs.length)
        apiDurationsMs.push(dur)
      }
    } catch {
      // ignore timing errors on aborted/closed pages
    }
  })

  page.on('requestfailed', (req) => {
    const failure = req.failure()?.errorText || 'failed'
    const existing = reqMap.get(req)
    if (failure.includes('net::ERR_BLOCKED_BY_CLIENT') || failure.includes('net::ERR_ABORTED')) {
      if (existing) {
        const idx = requestLog.indexOf(existing)
        if (idx !== -1) requestLog.splice(idx, 1)
      }
      return
    }
    const url = req.url().slice(0, 240)
    let entry = existing
    if (!entry) {
      const baseNorm = resolveOrigin()
      entry = {
        method: req.method().toUpperCase(),
        url,
        resourceType: req.resourceType(),
        sameOrigin: Boolean(baseNorm && normalizeOrigin(url) === baseNorm),
        status: 0,
        startedAt: Date.now(),
      }
      pushRequestEntry(entry)
      reqMap.set(req, entry)
    } else {
      entry.status = 0
    }
    failedRequests.push({
      method: entry.method,
      url,
      status: 0,
      resourceType: entry.resourceType,
      sameOrigin: entry.sameOrigin,
      startedAt: entry.startedAt,
    })

    try {
      if (failedAssetsMap.size < MAX_FAILED_ASSETS) {
        const cleanFailedUrl = stripUrlQuery(req.url()).slice(0, 240)
        const key = `${entry.method}|${cleanFailedUrl}|0`
        if (!failedAssetsMap.has(key)) {
          failedAssetsMap.set(key, {
            method: entry.method,
            url: cleanFailedUrl,
            status: 0,
            resourceType: entry.resourceType,
            sameOrigin: entry.sameOrigin,
          })
        }
      }
    } catch {
      // ignore
    }
  })

  return {
    drain(): TelemetrySnapshot {
      const snap = { consoleErrors, failedRequests, dialogMessages }
      consoleErrors = []
      failedRequests = []
      dialogMessages = []
      return snap
    },
    window(startMs: number, endMs: number, overrideOrigin?: string): TelemetryRequestEntry[] {
      const targetOrigin = resolveOrigin(overrideOrigin)
      return requestLog
        .filter((entry) => {
          if (entry.startedAt < startMs || entry.startedAt > endMs) return false
          if (
            entry.resourceType !== 'fetch' &&
            entry.resourceType !== 'xhr' &&
            entry.resourceType !== 'document'
          ) {
            return false
          }
          return targetOrigin ? normalizeOrigin(entry.url) === targetOrigin : entry.sameOrigin
        })
        .map((entry) => ({ ...entry }))
    },
    setApprovedDestructiveWindow(active: boolean): void {
      approvedDestructiveWindow = active
    },
    getSiteTelemetry(): SiteTelemetryData {
      const contentLengths: Record<string, number> = {}
      for (const [k, v] of contentLengthByUrl) {
        contentLengths[k] = v
      }
      return {
        mainDoc: mainDoc ? { ...mainDoc, headers: { ...mainDoc.headers } } : null,
        contentLengthByUrl: contentLengths,
        apiDurationsMs: [...apiDurationsMs],
        totalResponses,
        mainDocNavigations,
        failedAssets: Array.from(failedAssetsMap.values()).map((r) => ({ ...r })),
      }
    },
    requestMainDocRefresh(): void {
      docRefreshRequested = true
    },
  }
}
