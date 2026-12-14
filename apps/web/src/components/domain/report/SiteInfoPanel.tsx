'use client'

import React, { useEffect, useRef, useState } from 'react'
import { Check, Copy, Cpu, Gauge, Globe, HardDrive, Server, ShieldCheck, Zap } from 'lucide-react'
import type { SiteInfoSummary } from '@testing-agent/shared'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface SiteInfoPanelProps {
  siteInfo: SiteInfoSummary | null | undefined
  isLive?: boolean
}

const UNDETECTED_VALUES = new Set(['not exposed', 'not detected', 'hybrid / unknown', 'unknown', ''])

function isMeaningfulValue(value?: string | null): boolean {
  if (!value) return false
  return !UNDETECTED_VALUES.has(value.trim().toLowerCase())
}

function formatLoadDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`
  return `${(kb / 1024).toFixed(2)} MB`
}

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
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]">
          <Globe className="h-5 w-5" />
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
          ? 'bg-rose-500'
          : 'bg-neutral-400'

  const speedLabel =
    speedStatus === 'fast'
      ? 'Fast'
      : speedStatus === 'moderate'
        ? 'Moderate'
        : speedStatus === 'slow'
          ? 'Slow'
          : 'Unknown'

  const verdictHeadline =
    metrics.fullLoadMs !== null
      ? `${speedLabel} — ${formatLoadDuration(metrics.fullLoadMs)} full load`
      : 'Load time unavailable'

  // Compact tech pills: HTTPS/HTTP + meaningful detected values only
  const techPills: string[] = []
  const pushPill = (val?: string | null) => {
    if (!val || !isMeaningfulValue(val)) return
    const trimmed = val.trim()
    if (!techPills.some((p) => p.toLowerCase() === trimmed.toLowerCase())) {
      techPills.push(trimmed)
    }
  }
  pushPill(technology.backendLanguage)
  pushPill(technology.frameworkCms)
  pushPill(technology.frontend)
  pushPill(technology.serverCdn)

  const handleCopyJson = async () => {
    const formatted = JSON.stringify(siteInfo, null, 2)
    const ok = await copyTextToClipboard(formatted)
    if (!ok) return
    setCopied(true)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000)
  }

  // KPI formatting & sub-labels
  const fullLoadVal = metrics.fullLoadMs !== null ? formatLoadDuration(metrics.fullLoadMs) : '—'
  const fullLoadSub =
    metrics.fullLoadMs === null
      ? 'Not measured'
      : speedStatus === 'fast'
        ? 'Good'
        : speedStatus === 'moderate'
          ? 'Moderate'
          : 'Slow'
  const fullLoadTone =
    metrics.fullLoadMs === null
      ? 'text-[var(--text)]'
      : speedStatus === 'fast'
        ? 'text-emerald-600 dark:text-emerald-400'
        : speedStatus === 'moderate'
          ? 'text-amber-600 dark:text-amber-400'
          : 'text-rose-600 dark:text-rose-400'

  const ttfbVal = metrics.ttfbMs !== null ? `${Math.round(metrics.ttfbMs)}ms` : '—'
  const ttfbSub =
    metrics.ttfbMs === null
      ? 'Not measured'
      : metrics.ttfbMs < 500
        ? 'Low latency'
        : metrics.ttfbMs <= 800
          ? 'Moderate'
          : 'Elevated'
  const ttfbTone =
    metrics.ttfbMs === null
      ? 'text-[var(--text)]'
      : metrics.ttfbMs < 500
        ? 'text-emerald-600 dark:text-emerald-400'
        : metrics.ttfbMs <= 800
          ? 'text-amber-600 dark:text-amber-400'
          : 'text-rose-600 dark:text-rose-400'

  const avgApiVal = metrics.avgApiMs !== null ? `${Math.round(metrics.avgApiMs)}ms` : '—'
  const avgApiSub =
    metrics.avgApiMs === null
      ? 'No API calls'
      : metrics.avgApiMs < 300
        ? 'Stable'
        : metrics.avgApiMs <= 500
          ? 'Moderate'
          : 'High latency'
  const avgApiTone =
    metrics.avgApiMs === null
      ? 'text-[var(--text)]'
      : metrics.avgApiMs < 300
        ? 'text-emerald-600 dark:text-emerald-400'
        : metrics.avgApiMs <= 500
          ? 'text-amber-600 dark:text-amber-400'
          : 'text-rose-600 dark:text-rose-400'

  const pageSizeVal = metrics.pageSizeBytes !== null ? formatBytes(metrics.pageSizeBytes) : '—'
  const pageSizeSub = `${metrics.totalRequests} reqs`

  // Security & Readiness rows formatting
  const headerCount = securityReadiness.headersPresentCount
  const headerDotCls =
    headerCount >= 4 ? 'bg-emerald-500' : headerCount === 0 ? 'bg-rose-500' : 'bg-amber-500'
  const headerLabel =
    headerCount >= 4
      ? '4 of 4 present'
      : securityReadiness.missingHeaders.length > 0
        ? `${headerCount} of 4 present — ${securityReadiness.missingHeaders.join(', ')} missing`
        : `${headerCount} of 4 present`

  const cookieSummary = securityReadiness.cookiesSummary
  const cookieDotCls =
    cookieSummary === 'HttpOnly · Secure'
      ? 'bg-emerald-500'
      : /no cookies/i.test(cookieSummary)
        ? 'bg-neutral-400'
        : 'bg-amber-500'

  const viewportConfigured = securityReadiness.mobileViewport === 'Configured'
  const viewportDotCls = viewportConfigured ? 'bg-emerald-500' : 'bg-amber-500'

  const brokenCount = securityReadiness.brokenAssetCount
  const hasServer5xxBroken = /\b5\d{2}\b/.test(securityReadiness.brokenAssetsSummary)
  const brokenDotCls =
    brokenCount === 0
      ? 'bg-emerald-500'
      : hasServer5xxBroken || brokenCount >= 3
        ? 'bg-rose-500'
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
      {/* 1. Top Status Banner */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2.5">
              <span className={cn('h-2.5 w-2.5 rounded-full shrink-0', speedDotCls)} />
              <h2 className="text-[15px] sm:text-[16px] font-semibold tracking-tight text-[var(--text)]">
                {verdictHeadline}
              </h2>
            </div>
            <p className="text-[12px] mono-data text-[var(--text-muted)] break-all">
              {siteInfo.url}
            </p>
          </div>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleCopyJson}
            className="gap-1.5 shrink-0 self-start"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy JSON
              </>
            )}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium',
              securityReadiness.httpsValid
                ? 'border-emerald-700/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-amber-700/20 bg-amber-500/10 text-amber-800 dark:text-amber-300'
            )}
          >
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                securityReadiness.httpsValid ? 'bg-emerald-500' : 'bg-amber-500'
              )}
            />
            {securityReadiness.httpsValid ? 'HTTPS' : 'HTTP'}
          </span>

          {techPills.map((pill) => (
            <span
              key={pill}
              className="inline-flex items-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)]/60 px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--text)]"
            >
              {pill}
            </span>
          ))}
        </div>
      </section>

      {/* 2. 4-Card KPI Grid */}
      <section aria-label="Site performance metrics" className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
          <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
            <span>Full Load</span>
            <Gauge className="h-3.5 w-3.5 shrink-0" />
          </div>
          <div className={cn('text-[20px] font-bold tabular-nums leading-tight', fullLoadTone)}>
            {fullLoadVal}
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">{fullLoadSub}</div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
          <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
            <span>Server (TTFB)</span>
            <Server className="h-3.5 w-3.5 shrink-0" />
          </div>
          <div className={cn('text-[20px] font-bold tabular-nums leading-tight', ttfbTone)}>
            {ttfbVal}
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">{ttfbSub}</div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
          <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
            <span>Avg API</span>
            <Zap className="h-3.5 w-3.5 shrink-0" />
          </div>
          <div className={cn('text-[20px] font-bold tabular-nums leading-tight', avgApiTone)}>
            {avgApiVal}
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">{avgApiSub}</div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-1">
          <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
            <span>Page Size</span>
            <HardDrive className="h-3.5 w-3.5 shrink-0" />
          </div>
          <div className="text-[20px] font-bold tabular-nums text-[var(--text)] leading-tight">
            {pageSizeVal}
          </div>
          <div className="text-[11.5px] text-[var(--text-muted)] truncate">{pageSizeSub}</div>
        </div>
      </section>

      {/* 3. 2-Column Detail Cards */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Left: Technology */}
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--border)] flex items-center gap-2">
            <Cpu className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
            <h3 className="text-[13.5px] font-semibold text-[var(--text)]">Technology</h3>
          </div>
          <dl className="divide-y divide-[var(--border)]">
            {techRows.map((row) => {
              const muted = !isMeaningfulValue(row.value)
              return (
                <div
                  key={row.label}
                  className="px-4 py-3 flex items-center justify-between gap-4 text-[12.5px]"
                >
                  <dt className="text-[var(--text-muted)] shrink-0">{row.label}</dt>
                  <dd
                    className={cn(
                      'text-right font-medium break-words min-w-0',
                      muted ? 'text-[var(--text-muted)] font-normal' : 'text-[var(--text)]'
                    )}
                  >
                    {row.value}
                  </dd>
                </div>
              )
            })}
          </dl>
        </div>

        {/* Right: Security & Readiness */}
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--border)] flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
            <h3 className="text-[13.5px] font-semibold text-[var(--text)]">
              Security &amp; Readiness
            </h3>
          </div>
          <dl className="divide-y divide-[var(--border)]">
            {securityRows.map((row) => (
              <div
                key={row.label}
                className="px-4 py-3 flex items-start justify-between gap-4 text-[12.5px]"
              >
                <dt className="text-[var(--text-muted)] shrink-0">{row.label}</dt>
                <dd className="flex items-start justify-end gap-2 text-right font-medium text-[var(--text)] min-w-0 break-words">
                  <span className={cn('mt-1.5 h-2 w-2 rounded-full shrink-0', row.dotCls)} />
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
