import { z } from 'zod'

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