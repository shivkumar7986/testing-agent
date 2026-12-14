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
 *
 * **How It Works:**
 * `packages/ai/src/agent/summary.ts` populates and validates `RunOverviewSummary` via either an LLM synthesis pass
 * (`generatedBy: 'ai'`) or deterministic heuristic fallback (`generatedBy: 'fallback'`), and `apps/web` renders it on the Overview tab.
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