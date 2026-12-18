// Barrel re-exporting all autonomous agent modules (prompts, scope, step decisions, memory, cache, and summaries).
// Edit this file when exposing a new agent module or symbol from `@testing-agent/ai`.

export {
  CORE_DECIDE_PROMPT,
  SCOPE_SYSTEM_PROMPT,
  buildDecideSystemPrefix,
  buildDecideSystemPrompt,
  buildDecideTurnGuidance,
} from './prompts'
export {
  RunMemory,
  inferItemKind,
  buildContainerSig,
  type StepSummary,
  type AgentHint,
  type SubmissionLedgerEntry,
  type TransitionOptions,
  type PassGateDecision,
  type PassGateFn,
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
export {
  summarizeRun,
  buildFallbackRunOverview,
  SUMMARY_SYSTEM_PROMPT,
  type SummarizeRunInput,
  type TargetIssueCheck,
} from './summary'
