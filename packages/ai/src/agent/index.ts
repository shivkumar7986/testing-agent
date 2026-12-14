/**
 * @file Autonomous Agent AI Submodule Barrel (`@web-tester/ai/agent`)
 *
 * **Purpose:**
 * Re-exports the complete autonomous QA reasoning pipeline — system prompts, run memory/state machine,
 * frontier exploration cache, test scope drafting, per-step decision making, and post-run executive summarization.
 *
 * **Key Contents:**
 * - Prompts: `SCOPE_SYSTEM_PROMPT`, `SUMMARY_SYSTEM_PROMPT`.
 * - Memory & checklist guardrails: `RunMemory`, `inferItemKind`, `buildContainerSig`, `StepSummary`, `AgentHint`, `SubmissionLedgerEntry`, `TransitionOptions`.
 * - Exploration cache: `FrontierCache`, `ACTION_KEY_SEP`, `formatActionKey`, `parseActionKey`, `CachedFrontier`, `FrontierElement`, `FrontierObservation`.
 * - LLM pipeline stages: `draftTestScope`, `DraftScopeInput`, `decideStep`, `DecideContext`, `summarizeRun`, `buildFallbackRunOverview`, `SummarizeRunInput`.
 *
 * **How It Works:**
 * Acts as the single internal barrel consumed by `packages/ai/src/index.ts` so `packages/executor` and `apps/api`
 * can import all AI planning, step-decision, memory, and summary primitives from `@testing-agent/ai`.
 */
export { SCOPE_SYSTEM_PROMPT } from './prompts'
export {
  RunMemory,
  inferItemKind,
  buildContainerSig,
  type StepSummary,
  type AgentHint,
  type SubmissionLedgerEntry,
  type TransitionOptions,
} from './memory'
export {
  ACTION_KEY_SEP,
  FrontierCache,
  formatActionKey,
  parseActionKey,
  type CachedFrontier,
  type FrontierElement,
  type FrontierObservation,
} from './cache'
export { draftTestScope, type DraftScopeInput } from './scope'
export { decideStep, type DecideContext } from './decide'
export { summarizeRun, buildFallbackRunOverview, SUMMARY_SYSTEM_PROMPT, type SummarizeRunInput } from './summary'
