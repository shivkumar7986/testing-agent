import type { Page } from 'playwright'

export interface TelemetrySnapshot {
  consoleErrors: string[]
  failedRequests: Array<{ method: string; url: string; status: number }>
  dialogMessages: string[]
}

export interface TelemetryCollector {
  drain(): TelemetrySnapshot
}

export function attachTelemetry(page: Page): TelemetryCollector {
  let consoleErrors: string[] = []
  let failedRequests: Array<{ method: string; url: string; status: number }> = []
  let dialogMessages: string[] = []

  page.on('dialog', (dialog) => {
    const txt = dialog.message().replace(/\s+/g, ' ').trim().slice(0, 240)
    if (txt) dialogMessages.push(`Browser ${dialog.type()}: ${txt}`)
    void dialog.dismiss().catch(() => {})
  })

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text().replace(/\s+/g, ' ').trim().slice(0, 300)
      if (txt) consoleErrors.push(txt)
    }
  })

  page.on('pageerror', (err) => {
    const txt = (err?.message || String(err)).replace(/\s+/g, ' ').trim().slice(0, 300)
    if (txt) consoleErrors.push(`Uncaught: ${txt}`)
  })

  page.on('response', (res) => {
    const status = res.status()
    if (status >= 400) {
      const req = res.request()
      failedRequests.push({
        method: req.method(),
        url: res.url().slice(0, 240),
        status,
      })
    }
  })

  page.on('requestfailed', (req) => {
    const failure = req.failure()?.errorText || 'failed'
    if (failure.includes('net::ERR_BLOCKED_BY_CLIENT') || failure.includes('net::ERR_ABORTED')) return
    failedRequests.push({
      method: req.method(),
      url: req.url().slice(0, 240),
      status: 0,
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
  }
}

