// Pure view-model helpers, media URL resolvers, and theme-safe semantic accents for the executive report.
// Main entry points: collectReportCaptures, selectEvidenceCaptures, VERDICT_THEME.
import type { RunOverviewSummary, SiteInfoSummary } from '@testing-agent/shared'
import type {
  HumanizedStep,
  IssueView,
  ReportStats,
  ReportVerdict,
} from '@/lib/reportModel'
import { resolveStepScreenshotUrl } from '@/lib/reportModel'
import { isValidationCheckLog } from '@/components/domain/ValidationCoverageCard'
import type { ScreenshotCapture } from '@/components/domain/report/ScreenshotLightbox'
import { getApiBaseUrl } from '@/lib/apiBase'
import type { Run } from '@/mocks/data/runs.mock'

// --- Types & Constants ---

export interface VerdictTheme {
  dotCls: string
  borderCls: string
  textCls: string
}

export interface IndexedCapture {
  capture: ScreenshotCapture
  captureIndex: number
}

export interface ShareMetadata {
  shareToken: string | null
  expiresAt: string | null
  url: string
}

export const VERDICT_THEME: Record<ReportVerdict, VerdictTheme> = {
  passed: {
    dotCls: 'bg-emerald-500',
    borderCls: 'border-l-emerald-500',
    textCls: 'text-emerald-700 dark:text-emerald-400 print:text-emerald-700',
  },
  passed_with_issues: {
    dotCls: 'bg-amber-500',
    borderCls: 'border-l-amber-500',
    textCls: 'text-amber-700 dark:text-amber-400 print:text-amber-700',
  },
  partial: {
    dotCls: 'bg-amber-500',
    borderCls: 'border-l-amber-500',
    textCls: 'text-amber-700 dark:text-amber-400 print:text-amber-700',
  },
  blocked: {
    dotCls: 'bg-amber-500',
    borderCls: 'border-l-amber-500',
    textCls: 'text-amber-700 dark:text-amber-400 print:text-amber-700',
  },
  failed: {
    dotCls: 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600',
    borderCls: 'border-l-rose-600 dark:border-l-rose-500 print:border-l-rose-600',
    textCls: 'text-rose-700 dark:text-rose-400 print:text-rose-700',
  },
  stopped: {
    dotCls: 'bg-[var(--text-muted)]',
    borderCls: 'border-l-[var(--border-hover)]',
    textCls: 'text-[var(--text-muted)]',
  },
  error: {
    dotCls: 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600',
    borderCls: 'border-l-rose-600 dark:border-l-rose-500 print:border-l-rose-600',
    textCls: 'text-rose-700 dark:text-rose-400 print:text-rose-700',
  },
}

const ENV_LABELS: Record<string, string> = {
  production: 'Production',
  staging: 'Staging',
  qa: 'QA',
  dev: 'Dev',
}

// --- Data Resolvers ---

// Resolves the persisted post-run overview summary from top-level run fields or report summary JSON.
export function resolveRunOverview(run: Run): RunOverviewSummary | null {
  return run.overview ?? run.report?.summary?.overview ?? null
}

// Resolves passive site performance and security diagnostics from persisted report or run fields.
export function resolveSiteInfo(run: Run): SiteInfoSummary | null {
  return run.report?.summary?.siteInfo ?? run.siteInfo ?? null
}

// Resolves a relative or absolute WebM recording URL against the configured API base URL.
export function resolveVideoUrl(run: Run): string | null {
  const raw = run.report?.summary?.videoUrl || run.videoUrl
  if (typeof raw !== 'string' || !raw.trim()) return null
  if (/^https?:\/\//i.test(raw)) return raw
  const apiBase = getApiBaseUrl().replace(/\/+$/, '')
  return `${apiBase}${raw.replace(/^\/api\/v1(?=\/)/, '')}`
}

// Resolves share link metadata from report fields, falling back to the current report route URL.
export function resolveShareMetadata(run: Run, origin?: string): ShareMetadata {
  const reportObj = (run.report ?? null) as Record<string, unknown> | null
  const shareToken =
    typeof reportObj?.shareToken === 'string' && reportObj.shareToken.trim()
      ? reportObj.shareToken.trim()
      : null
  const rawExpiry = reportObj?.expiresAt ?? reportObj?.shareExpiresAt
  const expiresAt = typeof rawExpiry === 'string' && rawExpiry.trim() ? rawExpiry.trim() : null

  const base = origin ? origin.replace(/\/+$/, '') : ''
  const path = shareToken
    ? `/reports/${encodeURIComponent(run.id)}?share=${encodeURIComponent(shareToken)}`
    : `/reports/${encodeURIComponent(run.id)}`

  return {
    shareToken,
    expiresAt,
    url: base ? `${base}${path}` : path,
  }
}

// --- Formatting Helpers ---

// Computes integer pass rate from tested checks, falling back to run.passRate when no checklist exists.
export function computePassRate(stats: ReportStats, run: Run): number {
  if (stats.checksTotal > 0) {
    return Math.round((stats.checksPassed / stats.checksTotal) * 100)
  }
  if (typeof run.passRate === 'number' && Number.isFinite(run.passRate)) {
    return Math.round(Math.max(0, Math.min(100, run.passRate)))
  }
  return 0
}

// Formats an ISO timestamp into a concise executive report date and time label.
export function formatReportDateTime(iso?: string | null, fallbackLabel?: string): string | null {
  if (iso) {
    const parsed = new Date(iso)
    if (!Number.isNaN(parsed.getTime())) {
      const datePart = parsed.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
      const timePart = parsed.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      })
      return `${datePart}, ${timePart}`
    }
  }
  return fallbackLabel?.trim() || null
}

// Maps environment enum codes into concise display labels.
export function formatEnvironmentLabel(env?: string | null): string | null {
  if (!env) return null
  const key = env.trim().toLowerCase()
  if (!key) return null
  return ENV_LABELS[key] || key.charAt(0).toUpperCase() + key.slice(1)
}

// Triggers a browser file download for a binary Blob and immediately revokes the object URL.
export function downloadBlobFile(blob: Blob, filename: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

// Copies text to the system clipboard with a textarea fallback for non-secure contexts.
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to legacy DOM copy when clipboard permissions are denied
    }
  }
  if (typeof document === 'undefined') return false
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

// --- Capture Selection Helpers ---

// Builds the ordered sparse list of real screenshot captures across autonomous and validation logs.
export function collectReportCaptures(
  run: Run,
  timeline: HumanizedStep[],
  fallbackPath: string
): ScreenshotCapture[] {
  const timelineByLogId = new Map(timeline.map((step) => [step.logId, step]))
  const captures: ScreenshotCapture[] = []

  for (const log of run.stepLogs || []) {
    const step = timelineByLogId.get(log.id)
    if (step) {
      if (!step.screenshotUrl) continue
      captures.push({
        logId: step.logId,
        autoStepId: step.autoStepId,
        stepNumber: step.stepNumber,
        stepRef:
          step.stepNumber !== null
            ? `Step ${String(step.stepNumber).padStart(2, '0')}`
            : 'Self-correction',
        title: step.summary,
        status: step.status,
        screenshotUrl: step.screenshotUrl,
        pagePath: step.pagePath,
        fullUrl: step.technical.postUrl || step.technical.preUrl,
        durationMs: step.durationMs,
        timestamp: step.timestamp,
      })
      continue
    }

    if (isValidationCheckLog(log)) {
      const shotUrl = resolveStepScreenshotUrl(log)
      if (!shotUrl) continue
      captures.push({
        logId: log.id,
        autoStepId: null,
        stepNumber: null,
        stepRef: 'Validation',
        title: log.action || log.checkPerformed || 'Validation check',
        status: log.status,
        screenshotUrl: shotUrl,
        pagePath: fallbackPath,
        durationMs: log.durationMs,
        timestamp: log.startedAt,
      })
    }
  }

  return captures
}

// Selects up to maxCount prioritized real screenshots (failures/issues first, then milestones) in run order.
export function selectEvidenceCaptures(
  captures: ScreenshotCapture[],
  activeIssues: IssueView[],
  maxCount = 6
): IndexedCapture[] {
  if (captures.length === 0) return []
  if (captures.length <= maxCount) {
    return captures.map((capture, captureIndex) => ({ capture, captureIndex }))
  }

  const issueLogIds = new Set(activeIssues.map((i) => i.jumpLogId).filter(Boolean) as string[])
  const issueUrls = new Set(activeIssues.map((i) => i.screenshotUrl).filter(Boolean) as string[])
  const pickedIndices = new Set<number>()

  // 1. Prioritize failed, blocked, and issue-linked captures
  captures.forEach((c, idx) => {
    if (pickedIndices.size >= maxCount) return
    const isPriority =
      c.status === 'failed' ||
      c.status === 'blocked' ||
      issueLogIds.has(c.logId) ||
      issueUrls.has(c.screenshotUrl)
    if (isPriority) pickedIndices.add(idx)
  })

  // 2. Always include the final capture when space remains
  if (pickedIndices.size < maxCount) {
    pickedIndices.add(captures.length - 1)
  }

  // 3. Fill remaining slots with evenly distributed milestone captures
  const remaining = maxCount - pickedIndices.size
  if (remaining > 0) {
    const candidates = captures
      .map((_, idx) => idx)
      .filter((idx) => !pickedIndices.has(idx))
    if (candidates.length <= remaining) {
      candidates.forEach((idx) => pickedIndices.add(idx))
    } else {
      for (let slot = 0; slot < remaining; slot += 1) {
        const pickPos = Math.round((slot * (candidates.length - 1)) / Math.max(1, remaining - 1))
        pickedIndices.add(candidates[pickPos])
      }
    }
  }

  return Array.from(pickedIndices)
    .sort((a, b) => a - b)
    .map((captureIndex) => ({ capture: captures[captureIndex], captureIndex }))
}
