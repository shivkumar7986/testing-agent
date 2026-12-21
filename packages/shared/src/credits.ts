// Single source of truth for token pricing, credit conversion, and per-run usage aggregation.
// Edit this file when changing TOKENS_PER_CREDIT or adding/updating Gemini rates in MODEL_RATES_PER_1M.
import { z } from 'zod'

// --- Constants ---

// Every 10,000 tokens counts as 1 credit (rounded up)
export const TOKENS_PER_CREDIT = 10_000

// Gemini API pricing in USD per 1 million tokens (more specific keys listed before broader prefixes)
export const MODEL_RATES_PER_1M: Record<string, { input: number; output: number; cached: number }> = {
  // Flash-Lite tiers (published rates; `*-latest` uses conservative 3.x Flash-Lite estimate)
  'gemini-flash-lite-latest': { input: 0.30, output: 2.50, cached: 0.03 },
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50, cached: 0.03 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.50, cached: 0.025 },
  'gemini-2.5-flash-lite': { input: 0.10, output: 0.40, cached: 0.01 },
  // Flash tiers (`3.7`/`3.8` reflect intro rate through 2026-12-31; standard $1.50/$7.50/$0.15 from 2027-01-01)
  'gemini-flash-latest': { input: 0.75, output: 3.75, cached: 0.075 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cached: 0.075 },
  'gemini-3.7-flash': { input: 0.75, output: 3.75, cached: 0.075 },
  'gemini-2.5-flash': { input: 0.15, output: 0.60, cached: 0.0375 },
  'gemini-2.0-flash': { input: 0.10, output: 0.40, cached: 0.025 },
  // Pro tiers (`gemini-pro-latest` uses conservative <=200k Pro estimate)
  'gemini-pro-latest': { input: 2.00, output: 12.00, cached: 0.20 },
  'gemini-2.5-pro': { input: 1.25, output: 10.00, cached: 0.3125 },
}

// Default rate applied when an unrecognized model name is reported
export const FALLBACK_RATE = { input: 0.15, output: 0.60, cached: 0.0375 }

// --- Types & Schemas ---

export type TokenStage = 'planner' | 'executor' | 'summary' | 'other'

export interface TokenCallEntry {
  stage: TokenStage
  model: string
  inputTokens: number
  outputTokens: number
  cachedTokens?: number
}

export const StageUsageSchema = z.object({
  calls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedTokens: z.number(),
  totalTokens: z.number(),
})

export const RunUsageSummarySchema = z.object({
  creditsUsed: z.number(),
  tokensPerCredit: z.number(),
  totalCalls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedTokens: z.number(),
  totalTokens: z.number(),
  estimatedCostUsd: z.number(),
  byStage: z.record(z.string(), StageUsageSchema),
  byModel: z.record(z.string(), StageUsageSchema),
})

export type StageUsage = z.infer<typeof StageUsageSchema>
export type RunUsageSummary = z.infer<typeof RunUsageSummarySchema>

// --- Functions ---

/**
 * Looks up the USD per-1M token rate for a model name, falling back to `FALLBACK_RATE`
 * if the model is unrecognized.
 */
export function getModelRate(model: string) {
  const normalized = (model || '').replace(/^models\//, '').trim().toLowerCase()
  if (!normalized) return FALLBACK_RATE
  if (Object.prototype.hasOwnProperty.call(MODEL_RATES_PER_1M, normalized)) {
    return MODEL_RATES_PER_1M[normalized]
  }
  // Check longer/more-specific keys (e.g. `*-flash-lite`) before broader prefixes (e.g. `*-flash`)
  const sortedEntries = Object.entries(MODEL_RATES_PER_1M).sort(([a], [b]) => b.length - a.length)
  for (const [key, rate] of sortedEntries) {
    // Substring match handles versioned or preview model suffixes
    if (normalized.includes(key)) return rate
  }
  return FALLBACK_RATE
}

/**
 * Computes estimated USD cost for a single AI call, billing cached input tokens at their
 * discounted rate instead of the full input rate.
 */
export function calculateCallCostUsd(call: TokenCallEntry): number {
  const rate = getModelRate(call.model)
  const input = Math.max(0, Number(call.inputTokens) || 0)
  const cached = Math.max(0, Number(call.cachedTokens) || 0)
  const output = Math.max(0, Number(call.outputTokens) || 0)

  // Gemini promptTokenCount includes cached tokens, so subtract cached to avoid double-billing
  const billableInput = Math.max(0, input - cached)

  return (
    (billableInput / 1_000_000) * rate.input +
    (cached / 1_000_000) * rate.cached +
    (output / 1_000_000) * rate.output
  )
}

/**
 * Converts a total token count into whole credits, billing at least 1 credit whenever
 * any positive number of tokens was consumed.
 */
export function calculateCredits(totalTokens: number): number {
  // Guard against NaN, Infinity, zero, or negative inputs
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) return 0
  return Math.max(1, Math.ceil(totalTokens / TOKENS_PER_CREDIT))
}

function addToUsageBucket(
  buckets: Record<string, StageUsage>,
  key: string,
  input: number,
  output: number,
  cached: number,
  total: number
): void {
  if (!buckets[key]) {
    buckets[key] = {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
    }
  }
  buckets[key].calls += 1
  buckets[key].inputTokens += input
  buckets[key].outputTokens += output
  buckets[key].cachedTokens += cached
  buckets[key].totalTokens += total
}

/**
 * Aggregates raw per-call token records from a run into a persisted `RunUsageSummary`
 * with overall totals, credit count, estimated USD cost, and per-stage / per-model breakdowns.
 */
export function calculateRunUsage(calls: TokenCallEntry[]): RunUsageSummary {
  let inputTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  let totalCostUsd = 0

  const byStage: Record<string, StageUsage> = {}
  const byModel: Record<string, StageUsage> = {}

  for (const call of calls) {
    const input = Math.max(0, Number(call.inputTokens) || 0)
    const output = Math.max(0, Number(call.outputTokens) || 0)
    const cached = Math.max(0, Number(call.cachedTokens) || 0)
    const total = input + output

    inputTokens += input
    outputTokens += output
    cachedTokens += cached
    totalCostUsd += calculateCallCostUsd(call)

    addToUsageBucket(byStage, call.stage || 'other', input, output, cached, total)
    addToUsageBucket(byModel, call.model || 'unknown', input, output, cached, total)
  }

  const totalTokens = inputTokens + outputTokens

  return {
    creditsUsed: calculateCredits(totalTokens),
    tokensPerCredit: TOKENS_PER_CREDIT,
    totalCalls: calls.length,
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens,
    // Round to 6 decimals to avoid floating-point noise in persisted USD estimates
    estimatedCostUsd: Number(totalCostUsd.toFixed(6)),
    byStage,
    byModel,
  }
}
