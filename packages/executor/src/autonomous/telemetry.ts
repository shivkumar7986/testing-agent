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

/** Handle exposing step-level telemetry draining, time-windowed request queries, and destructive dialog approval state. */
export interface TelemetryCollector {
  drain(): TelemetrySnapshot
  window(startMs: number, endMs: number, baseOrigin?: string): TelemetryRequestEntry[]
  setApprovedDestructiveWindow(active: boolean): void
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
  }
}
