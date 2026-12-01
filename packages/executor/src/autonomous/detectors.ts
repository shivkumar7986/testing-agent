import crypto from 'node:crypto'
import type { Finding } from '@testing-agent/shared'
import type { Observation } from './observe'

function makeFp(category: string, url: string, msg: string): string {
  const cleanUrl = url.split('?')[0]
  return crypto.createHash('sha1').update(`${category}|${cleanUrl}|${msg.slice(0, 120)}`).digest('hex').slice(0, 16)
}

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
    findings.push({
      id: crypto.randomUUID(),
      category: 'console_network',
      severity: req.status >= 500 || req.status === 0 ? 'critical' : 'major',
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

  for (const el of obs.elements.filter((e) => e.nonSemantic).slice(0, 5)) {
    findings.push({
      id: crypto.randomUUID(),
      category: 'ui_accessibility',
      severity: 'info',
      title: `Non-semantic clickable <${el.tag}> "${el.name || el.id}"`,
      detail: `Interactive element uses <${el.tag}> with cursor:pointer but no button/link/role or tabindex.`,
      source: 'detector',
      stepId,
      url: obs.url,
      fingerprint: makeFp('nonsemantic', obs.url, `${el.tag}|${el.name}`),
      evidence: {},
    })
  }

  return findings
}

