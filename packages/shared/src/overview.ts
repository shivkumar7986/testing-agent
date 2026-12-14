/**
 * @file Post-Run Overview Summary Schemas
 *
 * **Purpose:**
 * Defines the Zod schemas and TypeScript types representing the plain-English executive overview
 * produced at the completion of an autonomous test run.
 *
 * **Key Contents:**
 * - `RunOverviewVerdict`: High-level outcome classification (`passed`, `failed`, `blocked`, `partial`, `cancelled`, `error`).
 * - `RunOverviewIssue`: Structured root-cause breakdown (`why`, `where`, `how`) when an issue prevented full success.
 * - `RunOverviewSummary`: Complete report overview card payload consumed by API storage and the web report UI.
 * - `SiteInfoSummary`: Passive performance, technology fingerprint, and security readiness telemetry captured during a run.
 * - `ReportSummary`: Persisted report `summary` JSON payload combining counts, overview, video URL, and optional `siteInfo`.
 *
 * **How It Works:**
 * `packages/ai/src/agent/summary.ts` populates and validates `RunOverviewSummary` via either an LLM synthesis pass
 * (`generatedBy: 'ai'`) or deterministic heuristic fallback (`generatedBy: 'fallback'`), while `packages/executor`
 * passively captures `SiteInfoSummary` and `apps/web` renders both on the Run Detail / Report views.
 */
import { z } from 'zod'

/** Overall outcome verdict displayed on the run report header and overview card. */
export const RunOverviewVerdict = z.enum([
  'passed',
  'failed',
  'blocked',
  'partial',
  'cancelled',
  'error',
])
export type RunOverviewVerdict = z.infer<typeof RunOverviewVerdict>

/** Structured diagnostic breakdown explaining why, where, and how to fix the primary issue encountered in a run. */
export const RunOverviewIssue = z.object({
  why: z.string().max(320),
  where: z.string().max(240),
  how: z.string().max(400),
})
export type RunOverviewIssue = z.infer<typeof RunOverviewIssue>

/** Plain-language post-run summary combining verdict, goal achievement, accomplishments, primary issue, and recommended next steps. */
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

/** Page-load speed classification derived from `fullLoadMs` (`<2000ms` fast, `2000-3500ms` moderate, `>3500ms` slow). */
export const SiteInfoSpeedStatus = z.enum(['fast', 'moderate', 'slow', 'unknown'])
export type SiteInfoSpeedStatus = z.infer<typeof SiteInfoSpeedStatus>

/** Passive browser performance and network weight metrics recorded during a run. */
export const SiteInfoMetrics = z.object({
  fullLoadMs: z.number().nullable(),
  ttfbMs: z.number().nullable(),
  avgApiMs: z.number().nullable(),
  pageSizeBytes: z.number().nullable(),
  totalRequests: z.number().int().nonnegative(),
})
export type SiteInfoMetrics = z.infer<typeof SiteInfoMetrics>

/** Factual server, framework, frontend, CDN, and rendering stack fingerprints. */
export const SiteInfoTechnology = z.object({
  backendLanguage: z.string(),
  frameworkCms: z.string(),
  frontend: z.string(),
  serverCdn: z.string(),
  rendering: z.string(),
})
export type SiteInfoTechnology = z.infer<typeof SiteInfoTechnology>

/** Passive transport, security header, cookie flag, viewport, and broken-asset readiness checks. */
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

/** Complete passive site diagnostics snapshot persisted inside `report.summary.siteInfo`. */
export const SiteInfoSummary = z.object({
  url: z.string(),
  capturedAt: z.string(),
  speedStatus: SiteInfoSpeedStatus,
  metrics: SiteInfoMetrics,
  technology: SiteInfoTechnology,
  securityReadiness: SiteInfoSecurityReadiness,
})
export type SiteInfoSummary = z.infer<typeof SiteInfoSummary>

/** Persisted report `summary` JSON payload stored on `Report.summary`. */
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
  })
  .passthrough()
export type ReportSummary = z.infer<typeof ReportSummary>
