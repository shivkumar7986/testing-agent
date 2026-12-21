'use client'

// Section 5 (Site Health & Security Snapshot): 4-column performance strip + 5-column security/tech hairline grid.
// Main entry point: ReportSiteHealthSection.
import React from 'react'
import type { SiteInfoSummary } from '@testing-agent/shared'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

interface ReportSiteHealthSectionProps {
  siteInfo: SiteInfoSummary | null
}

const UNDETECTED_TECH_VALUES = new Set([
  'not exposed',
  'not detected',
  'hybrid / unknown',
  'unknown',
  '',
])

// --- Helpers ---

// Formats millisecond load timings into ms or 1-decimal seconds.
function formatLoadDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

// Formats transferred byte totals into B, KB, or MB.
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`
  return `${(kb / 1024).toFixed(2)} MB`
}

// Collects non-placeholder detected technology signals into a compact summary string.
function formatTechStack(siteInfo: SiteInfoSummary): string {
  const { technology } = siteInfo
  const candidates = [
    technology.backendLanguage,
    technology.frameworkCms,
    technology.frontend,
    technology.serverCdn,
  ]
  const detected: string[] = []
  for (const raw of candidates) {
    const trimmed = (raw || '').trim()
    if (!trimmed || UNDETECTED_TECH_VALUES.has(trimmed.toLowerCase())) continue
    if (!detected.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      detected.push(trimmed)
    }
  }
  return detected.length > 0 ? detected.join(' · ') : 'Not detected'
}

// --- Component ---

// Renders Section 5 conditionally when passive site diagnostics exist for the run.
export function ReportSiteHealthSection({ siteInfo }: ReportSiteHealthSectionProps) {
  if (!siteInfo) return null

  const { metrics, securityReadiness, speedStatus } = siteInfo

  const loadDotCls =
    metrics.fullLoadMs === null
      ? 'bg-[var(--text-muted)]'
      : speedStatus === 'fast'
        ? 'bg-emerald-500'
        : speedStatus === 'moderate'
          ? 'bg-amber-500'
          : 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'

  const ttfbDotCls =
    metrics.ttfbMs === null
      ? 'bg-[var(--text-muted)]'
      : metrics.ttfbMs < 500
        ? 'bg-emerald-500'
        : metrics.ttfbMs <= 800
          ? 'bg-amber-500'
          : 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'

  const apiDotCls =
    metrics.avgApiMs === null
      ? 'bg-[var(--text-muted)]'
      : metrics.avgApiMs < 300
        ? 'bg-emerald-500'
        : metrics.avgApiMs <= 500
          ? 'bg-amber-500'
          : 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'

  const headerCount = securityReadiness.headersPresentCount
  const headerDotCls =
    headerCount >= 4
      ? 'bg-emerald-500'
      : headerCount === 0
        ? 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'
        : 'bg-amber-500'

  const cookieDotCls =
    securityReadiness.cookiesSummary === 'HttpOnly · Secure'
      ? 'bg-emerald-500'
      : /no cookies/i.test(securityReadiness.cookiesSummary)
        ? 'bg-[var(--text-muted)]'
        : 'bg-amber-500'

  const has5xxBroken = /\b5\d{2}\b/.test(securityReadiness.brokenAssetsSummary)
  const brokenDotCls =
    securityReadiness.brokenAssetCount === 0
      ? 'bg-emerald-500'
      : has5xxBroken || securityReadiness.brokenAssetCount >= 3
        ? 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'
        : 'bg-amber-500'

  const performanceCells = [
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
      dotCls: loadDotCls,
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
      dotCls: ttfbDotCls,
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
      dotCls: apiDotCls,
    },
    {
      label: 'Page Size',
      value: metrics.pageSizeBytes !== null ? formatBytes(metrics.pageSizeBytes) : '—',
      subtext: `${metrics.totalRequests} ${metrics.totalRequests === 1 ? 'request' : 'requests'}`,
      dotCls: undefined,
    },
  ]

  const readinessCells = [
    {
      label: 'Transport',
      value: securityReadiness.httpsLabel,
      subtext: null as string | null,
      dotCls: securityReadiness.httpsValid ? 'bg-emerald-500' : 'bg-amber-500',
    },
    {
      label: 'Security Headers',
      value: `${headerCount} / 4`,
      subtext:
        securityReadiness.missingHeaders.length > 0
          ? `Missing ${securityReadiness.missingHeaders.join(', ')}`
          : 'All present',
      dotCls: headerDotCls,
    },
    {
      label: 'Session Cookies',
      value: securityReadiness.cookiesSummary,
      subtext: null as string | null,
      dotCls: cookieDotCls,
    },
    {
      label: 'Broken Assets',
      value: securityReadiness.brokenAssetsSummary,
      subtext: null as string | null,
      dotCls: brokenDotCls,
    },
    {
      label: 'Tech Stack',
      value: formatTechStack(siteInfo),
      subtext: null as string | null,
      dotCls: undefined,
      spanFullMobile: true,
    },
  ]

  return (
    <section
      aria-labelledby="exec-section-site-health"
      className="space-y-2.5 print-avoid-break print:break-inside-avoid"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="exec-section-site-health"
          className="text-[15px] font-semibold tracking-tight text-[var(--text)]"
        >
          Site Health &amp; Security Snapshot
        </h2>
        <span className="font-mono text-[11.5px] text-[var(--text-muted)] truncate max-w-[360px]">
          {siteInfo.url}
        </span>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
        {/* Top 4-column performance metric strip */}
        <div className="bg-[var(--border)] grid grid-cols-2 sm:grid-cols-4 gap-px tabular-nums">
          {performanceCells.map((cell) => (
            <div key={cell.label} className="bg-[var(--surface)] px-4 py-3.5 space-y-1">
              <div className="text-[11.5px] text-[var(--text-muted)]">{cell.label}</div>
              <div
                className={cn(
                  'font-mono text-[18px] font-semibold leading-tight',
                  cell.value === '—' ? 'text-[var(--text-muted)]' : 'text-[var(--text)]'
                )}
              >
                {cell.value}
              </div>
              <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)] truncate">
                {cell.dotCls && (
                  <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', cell.dotCls)} />
                )}
                <span className="truncate">{cell.subtext}</span>
              </div>
            </div>
          ))}
        </div>

        {/* Bottom 5-column hairline readiness & stack grid */}
        <div className="border-t border-[var(--border)] bg-[var(--border)] grid grid-cols-2 sm:grid-cols-5 gap-px">
          {readinessCells.map((cell) => (
            <div
              key={cell.label}
              className={cn(
                'bg-[var(--surface)] px-4 py-3 space-y-1 min-w-0',
                cell.spanFullMobile && 'col-span-2 sm:col-span-1'
              )}
            >
              <div className="text-[11px] text-[var(--text-muted)]">{cell.label}</div>
              <div className="flex items-start gap-1.5 text-[12px] font-medium text-[var(--text)] leading-snug break-words">
                {cell.dotCls && (
                  <span className={cn('mt-[5px] h-1.5 w-1.5 rounded-full shrink-0', cell.dotCls)} />
                )}
                <span className="min-w-0 break-words">{cell.value}</span>
              </div>
              {cell.subtext && (
                <p className="text-[11px] text-[var(--text-muted)] leading-snug break-words">
                  {cell.subtext}
                </p>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
