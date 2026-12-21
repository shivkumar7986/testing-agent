'use client'

// Theme-aware passive site performance, technology fingerprint, and security readiness panel.
// Main entry point: SiteInfoPanel.
import React, { useEffect, useRef, useState } from 'react'
import { Check, Copy, Globe } from 'lucide-react'
import type { SiteInfoSummary } from '@testing-agent/shared'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

interface SiteInfoPanelProps {
  siteInfo: SiteInfoSummary | null | undefined
  isLive?: boolean
}

const UNDETECTED_VALUES = new Set([
  'not exposed',
  'not detected',
  'hybrid / unknown',
  'unknown',
  '',
])

// --- Helpers ---

// Filters out placeholder strings so summary tech metadata shows only detected technologies.
function isMeaningfulValue(value?: string | null): boolean {
  if (!value) return false
  return !UNDETECTED_VALUES.has(value.trim().toLowerCase())
}

// Formats page load timings into ms or 1-decimal seconds.
function formatLoadDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

// Formats transferred page bytes into B, KB, or MB.
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`
  return `${(kb / 1024).toFixed(2)} MB`
}

// Copies formatted SiteInfo JSON to the clipboard with a legacy DOM textarea fallback.
function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopy(text))
  }
  return Promise.resolve(fallbackCopy(text))
}

function fallbackCopy(text: string): boolean {
  try {
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.opacity = '0'
    document.body.appendChild(el)
    el.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(el)
    return ok
  } catch {
    return false
  }
}

// --- Component ---

// Renders Site Info summary bar, calm 4-card KPIs, and Technology / Security Readiness tables.
export function SiteInfoPanel({ siteInfo, isLive = false }: SiteInfoPanelProps) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  if (!siteInfo) {
    return (
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center space-y-2">
        <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]">
          <Globe className="h-4 w-4" />
        </div>
        <h3 className="text-[14px] font-semibold text-[var(--text)]">
          {isLive ? 'Collecting Site Info…' : 'Site Info not recorded for this run'}
        </h3>
        <p className="mx-auto max-w-md text-[12.5px] leading-relaxed text-[var(--text-muted)]">
          {isLive
            ? 'Performance timings, technology fingerprints, and security readiness signals are captured passively during execution and will appear here once the run completes.'
            : 'Site Info diagnostics were not recorded for this historical run, or the target page closed before passive telemetry could be collected.'}
        </p>
      </div>
    )
  }

  const { metrics, technology, securityReadiness, speedStatus } = siteInfo

  const speedDotCls =
    speedStatus === 'fast'
      ? 'bg-emerald-500'
      : speedStatus === 'moderate'
        ? 'bg-amber-500'
        : speedStatus === 'slow'
          ? 'bg-rose-600 dark:bg-rose-500'
          : 'bg-[var(--text-muted)]'

  const speedLabel =
    speedStatus === 'fast'
      ? 'Fast'
      : speedStatus === 'moderate'
        ? 'Moderate'
        : speedStatus === 'slow'
          ? 'Slow'
          : 'Unknown'

  const speedSummaryText =
    metrics.fullLoadMs !== null
      ? `${speedLabel} · ${formatLoadDuration(metrics.fullLoadMs)} full load`
      : 'Load time unavailable'

  // Build quiet monospace tech stack summary from meaningful detected signals
  const techSummaryItems: string[] = [securityReadiness.httpsValid ? 'HTTPS' : 'HTTP']
  const pushTech = (val?: string | null) => {
    if (!val || !isMeaningfulValue(val)) return
    const trimmed = val.trim()
    if (!techSummaryItems.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      techSummaryItems.push(trimmed)
    }
  }
  pushTech(technology.backendLanguage)
  pushTech(technology.frameworkCms)
  pushTech(technology.frontend)
  pushTech(technology.serverCdn)

  async function handleCopyJson() {
    const formatted = JSON.stringify(siteInfo, null, 2)
    const ok = await copyTextToClipboard(formatted)
    if (!ok) return
    setCopied(true)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000)
  }

  // Calm KPI values (always theme neutral primary numbers; semantic color restricted to 6px dot)
  const kpiCards: Array<{
    label: string
    value: string
    subtext: string
    dotCls?: string
    monoSubtext?: boolean
  }> = [
    {
      label: 'Full Load',
      value: metrics.fullLoadMs !== null ? formatLoadDuration(metrics.fullLoadMs) : '—',
      subtext:
        metrics.fullLoadMs === null
          ? 'Not measured'
          : speedStatus === 'fast'
            ? 'Fast'
            : speedStatus === 'moderate'
              ? 'Moderate'
              : 'Slow',
      dotCls:
        metrics.fullLoadMs === null
          ? 'bg-[var(--text-muted)]'
          : speedStatus === 'fast'
            ? 'bg-emerald-500'
            : speedStatus === 'moderate'
              ? 'bg-amber-500'
              : 'bg-rose-600 dark:bg-rose-500',
    },
    {
      label: 'Server TTFB',
      value: metrics.ttfbMs !== null ? `${Math.round(metrics.ttfbMs)}ms` : '—',
      subtext:
        metrics.ttfbMs === null
          ? 'Not measured'
          : metrics.ttfbMs < 500
            ? 'Low latency'
            : metrics.ttfbMs <= 800
              ? 'Moderate'
              : 'Elevated',
      dotCls:
        metrics.ttfbMs === null
          ? 'bg-[var(--text-muted)]'
          : metrics.ttfbMs < 500
            ? 'bg-emerald-500'
            : metrics.ttfbMs <= 800
              ? 'bg-amber-500'
              : 'bg-rose-600 dark:bg-rose-500',
    },
    {
      label: 'Avg API',
      value: metrics.avgApiMs !== null ? `${Math.round(metrics.avgApiMs)}ms` : '—',
      subtext:
        metrics.avgApiMs === null
          ? 'No API calls'
          : metrics.avgApiMs < 300
            ? 'Stable'
            : metrics.avgApiMs <= 500
              ? 'Moderate'
              : 'High latency',
      dotCls:
        metrics.avgApiMs === null
          ? 'bg-[var(--text-muted)]'
          : metrics.avgApiMs < 300
            ? 'bg-emerald-500'
            : metrics.avgApiMs <= 500
              ? 'bg-amber-500'
              : 'bg-rose-600 dark:bg-rose-500',
    },
    {
      label: 'Page Size',
      value: metrics.pageSizeBytes !== null ? formatBytes(metrics.pageSizeBytes) : '—',
      subtext: `${metrics.totalRequests} ${metrics.totalRequests === 1 ? 'request' : 'requests'}`,
      monoSubtext: true,
    },
  ]

  // Security & Readiness rows mapped strictly from siteInfo.securityReadiness
  const headerCount = securityReadiness.headersPresentCount
  const headerDotCls =
    headerCount >= 4
      ? 'bg-emerald-500'
      : headerCount === 0
        ? 'bg-rose-600 dark:bg-rose-500'
        : 'bg-amber-500'
  const headerLabel =
    headerCount >= 4
      ? '4 of 4 present'
      : securityReadiness.missingHeaders.length > 0
        ? `${headerCount} of 4 present — missing ${securityReadiness.missingHeaders.join(', ')}`
        : `${headerCount} of 4 present`

  const cookieSummary = securityReadiness.cookiesSummary
  const cookieDotCls =
    cookieSummary === 'HttpOnly · Secure'
      ? 'bg-emerald-500'
      : /no cookies/i.test(cookieSummary)
        ? 'bg-[var(--text-muted)]'
        : 'bg-amber-500'

  const viewportDotCls =
    securityReadiness.mobileViewport === 'Configured' ? 'bg-emerald-500' : 'bg-amber-500'

  const brokenCount = securityReadiness.brokenAssetCount
  const hasServer5xxBroken = /\b5\d{2}\b/.test(securityReadiness.brokenAssetsSummary)
  const brokenDotCls =
    brokenCount === 0
      ? 'bg-emerald-500'
      : hasServer5xxBroken || brokenCount >= 3
        ? 'bg-rose-600 dark:bg-rose-500'
        : 'bg-amber-500'

  const techRows: Array<{ label: string; value: string }> = [
    { label: 'Backend / Language', value: technology.backendLanguage },
    { label: 'Framework / CMS', value: technology.frameworkCms },
    { label: 'Frontend', value: technology.frontend },
    { label: 'Server / CDN', value: technology.serverCdn },
    { label: 'Rendering', value: technology.rendering },
  ]

  const securityRows: Array<{ label: string; value: string; dotCls: string }> = [
    {
      label: 'HTTPS / SSL',
      value: securityReadiness.httpsLabel,
      dotCls: securityReadiness.httpsValid ? 'bg-emerald-500' : 'bg-amber-500',
    },
    {
      label: 'Security Headers',
      value: headerLabel,
      dotCls: headerDotCls,
    },
    {
      label: 'Session Cookies',
      value: cookieSummary,
      dotCls: cookieDotCls,
    },
    {
      label: 'Mobile Viewport',
      value: securityReadiness.mobileViewport,
      dotCls: viewportDotCls,
    },
    {
      label: 'Broken Assets',
      value: securityReadiness.brokenAssetsSummary,
      dotCls: brokenDotCls,
    },
  ]

  return (
    <div className="space-y-4">
      {/* 1. Summary Bar */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-5 py-4 space-y-2">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', speedDotCls)} />
              <h2 className="text-[14.5px] font-semibold text-[var(--text)] tabular-nums">
                {speedSummaryText}
              </h2>
            </div>
            <p className="font-mono text-[12px] text-[var(--text-muted)] break-all">
              {siteInfo.url}
            </p>
          </div>

          <button
            type="button"
            onClick={handleCopyJson}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors shrink-0 self-start cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>Copy JSON</span>
              </>
            )}
          </button>
        </div>

        <p className="font-mono text-[11.5px] text-[var(--text-muted)] pt-0.5">
          {techSummaryItems.join(' · ')}
        </p>
      </section>

      {/* 2. 4 Calm KPI Cards (theme primary numbers + tiny status dot subtext) */}
      <section
        aria-label="Site performance metrics"
        className="grid grid-cols-2 lg:grid-cols-4 gap-3"
      >
        {kpiCards.map((kpi) => (
          <div
            key={kpi.label}
            className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1.5"
          >
            <div className="text-[12px] text-[var(--text-muted)]">{kpi.label}</div>
            <div
              className={cn(
                'font-mono text-[22px] font-semibold tracking-tight tabular-nums leading-tight',
                kpi.value === '—' ? 'text-[var(--text-muted)]' : 'text-[var(--text)]'
              )}
            >
              {kpi.value}
            </div>
            <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-muted)] truncate">
              {kpi.dotCls && (
                <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', kpi.dotCls)} />
              )}
              <span className={cn('truncate', kpi.monoSubtext && 'font-mono tabular-nums')}>
                {kpi.subtext}
              </span>
            </div>
          </div>
        ))}
      </section>

      {/* 3. 2-Column Hairline Key-Value Cards */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--border)]">
            <h3 className="text-[13px] font-semibold text-[var(--text)]">Technology</h3>
          </div>
          <dl className="divide-y divide-[var(--border)]/70">
            {techRows.map((row) => {
              const undetected = !isMeaningfulValue(row.value)
              return (
                <div
                  key={row.label}
                  className="px-5 py-3 flex items-center justify-between gap-4 text-[12.5px]"
                >
                  <dt className="text-[var(--text-muted)] shrink-0">{row.label}</dt>
                  <dd
                    className={cn(
                      'text-right break-words min-w-0',
                      undetected
                        ? 'text-[var(--text-muted)] font-normal'
                        : 'text-[var(--text)] font-medium'
                    )}
                  >
                    {row.value}
                  </dd>
                </div>
              )
            })}
          </dl>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--border)]">
            <h3 className="text-[13px] font-semibold text-[var(--text)]">
              Security &amp; Readiness
            </h3>
          </div>
          <dl className="divide-y divide-[var(--border)]/70">
            {securityRows.map((row) => (
              <div
                key={row.label}
                className="px-5 py-3 flex items-start justify-between gap-4 text-[12.5px]"
              >
                <dt className="text-[var(--text-muted)] shrink-0">{row.label}</dt>
                <dd className="flex items-start justify-end gap-2 text-right font-medium text-[var(--text)] min-w-0 break-words">
                  <span className={cn('mt-[6px] h-1.5 w-1.5 rounded-full shrink-0', row.dotCls)} />
                  <span>{row.value}</span>
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>
    </div>
  )
}
