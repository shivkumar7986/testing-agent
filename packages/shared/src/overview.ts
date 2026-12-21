// Zod schemas and types for post-run executive summaries, passive site diagnostics, and persisted Report.summary JSON.
// Edit this file when adding overview card fields, site telemetry metrics, or top-level report summary metadata.
import { z } from 'zod'
import { RunUsageSummarySchema } from './credits'
import { IssueDeltaSummarySchema } from './issues'

// --- Run Overview Schemas ---

export const RunOverviewVerdict = z.enum([
  'passed',
  'failed',
  'blocked',
  'partial',
  'cancelled',
  'error',
])
export type RunOverviewVerdict = z.infer<typeof RunOverviewVerdict>

export const RunOverviewIssue = z.object({
  why: z.string().max(320),
  where: z.string().max(240),
  how: z.string().max(400),
})
export type RunOverviewIssue = z.infer<typeof RunOverviewIssue>

export const RunOverviewSummary = z.object({
  verdict: RunOverviewVerdict,
  goalAchieved: z.boolean(),
  headline: z.string().max(160),
  plainSummary: z.string().max(500),
  achieved: z.array(z.string().max(200)).max(6).default([]),
  issue: RunOverviewIssue.optional(),
  nextStep: z.string().max(240),
  nextSteps: z.array(z.string().max(200)).max(4).default([]),
  generatedBy: z.enum(['ai', 'fallback']).default('fallback'),
})
export type RunOverviewSummary = z.infer<typeof RunOverviewSummary>

// --- Passive Site Info Schemas ---

// Derived from fullLoadMs: <2000ms fast, 2000-3500ms moderate, >3500ms slow
export const SiteInfoSpeedStatus = z.enum(['fast', 'moderate', 'slow', 'unknown'])
export type SiteInfoSpeedStatus = z.infer<typeof SiteInfoSpeedStatus>

export const SiteInfoMetrics = z.object({
  fullLoadMs: z.number().nullable(),
  ttfbMs: z.number().nullable(),
  avgApiMs: z.number().nullable(),
  pageSizeBytes: z.number().nullable(),
  totalRequests: z.number().int().nonnegative(),
})
export type SiteInfoMetrics = z.infer<typeof SiteInfoMetrics>

export const SiteInfoTechnology = z.object({
  backendLanguage: z.string(),
  frameworkCms: z.string(),
  frontend: z.string(),
  serverCdn: z.string(),
  rendering: z.string(),
})
export type SiteInfoTechnology = z.infer<typeof SiteInfoTechnology>

export const SiteInfoSecurityReadiness = z.object({
  httpsValid: z.boolean(),
  httpsLabel: z.string(),
  headersPresentCount: z.number().int().min(0).max(4),
  missingHeaders: z.array(z.string()),
  cookiesSummary: z.string(),
  mobileViewport: z.string(),
  brokenAssetsSummary: z.string(),
  brokenAssetCount: z.number().int().nonnegative(),
})
export type SiteInfoSecurityReadiness = z.infer<typeof SiteInfoSecurityReadiness>

export const SiteInfoSummary = z.object({
  url: z.string(),
  capturedAt: z.string(),
  speedStatus: SiteInfoSpeedStatus,
  metrics: SiteInfoMetrics,
  technology: SiteInfoTechnology,
  securityReadiness: SiteInfoSecurityReadiness,
})
export type SiteInfoSummary = z.infer<typeof SiteInfoSummary>

// --- Persisted Report Summary ---

export const ReportSummary = z
  .object({
    mode: z.string().optional(),
    terminationReason: z.string().optional(),
    terminationDetail: z.string().optional(),
    totalItems: z.number().int().nonnegative().optional(),
    passedItems: z.number().int().nonnegative().optional(),
    failedItems: z.number().int().nonnegative().optional(),
    blockedItems: z.number().int().nonnegative().optional(),
    skippedItems: z.number().int().nonnegative().optional(),
    unresolved: z.number().int().nonnegative().optional(),
    totalSteps: z.number().int().nonnegative().optional(),
    passedSteps: z.number().int().nonnegative().optional(),
    internalSteps: z.number().int().nonnegative().optional(),
    findingsCount: z.number().int().nonnegative().optional(),
    videoUrl: z.string().optional(),
    overview: RunOverviewSummary.optional(),
    siteInfo: SiteInfoSummary.optional(),
    usage: RunUsageSummarySchema.optional(),
    issueDelta: IssueDeltaSummarySchema.optional(),
  })
  // Preserve extra legacy or mode-specific keys stored inside Report.summary JSON
  .passthrough()
export type ReportSummary = z.infer<typeof ReportSummary>
