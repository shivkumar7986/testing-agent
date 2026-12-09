import type { Page, Request } from 'playwright'

export interface TelemetryRequestEntry {
  method: string
  url: string
  resourceType: string
  sameOrigin: boolean
  status: number | null
  startedAt: number
}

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

export interface TelemetryCollector {
  drain(): TelemetrySnapshot
  window(startMs: number, endMs: number, baseOrigin?: string): TelemetryRequestEntry[]
  setApprovedDestructiveWindow(active: boolean): void
}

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
