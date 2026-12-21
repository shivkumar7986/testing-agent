// Step 3 of 5 (Rule -> Capture -> Collect -> Save -> Show): collects raw AI token calls during a run.
// Edit this file only if per-run collection needs extra helpers; all pricing/credit math stays in shared/credits.ts.
import {
  calculateRunUsage,
  type RunUsageSummary,
  type TokenCallEntry,
  type TokenStage,
} from '@testing-agent/shared'

// --- Types ---

/** Per-run in-memory token collector interface returned by `createUsageTracker`. */
export interface UsageTracker {
  record: (entry: TokenCallEntry) => void
  getTotalTokens: () => number
  finalize: () => RunUsageSummary
}

// --- Main Flow ---

/** Creates an in-memory token collector scoped to a single test run. */
export function createUsageTracker(): UsageTracker {
  const calls: TokenCallEntry[] = []

  return {
    // Store one sanitized AI call entry without ever throwing into the caller
    record(entry: TokenCallEntry) {
      try {
        calls.push({
          stage: entry.stage ?? ('other' as TokenStage),
          model: entry.model || 'unknown',
          inputTokens: Math.max(0, Number(entry.inputTokens) || 0),
          outputTokens: Math.max(0, Number(entry.outputTokens) || 0),
          cachedTokens: Math.max(0, Number(entry.cachedTokens) || 0),
        })
      } catch {
        // Telemetry must never interrupt an AI call or run loop
      }
    },

    // Quick running total of input + output tokens collected so far
    getTotalTokens() {
      return calls.reduce((sum, c) => sum + c.inputTokens + c.outputTokens, 0)
    },

    // Delegate final credit, cost, stage, and model aggregation to shared/credits.ts
    finalize() {
      return calculateRunUsage(calls)
    },
  }
}
