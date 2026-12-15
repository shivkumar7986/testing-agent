/**
 * @file Per-Step Autonomous Agent Decision Engine
 *
 * **Purpose:**
 * Formats the current test checklist, recent step trace, budget counters, hints, runtime notes, and live DOM
 * observation (plus optional annotated screenshot) into a structured LLM prompt that produces the next `AgentDecision`.
 *
 * **Key Contents:**
 * - `DecideContext`: Complete per-turn input context supplied by `autonomousRunner.ts`.
 * - `decideStep`: Builds the modular system prompt and XML-tagged user prompt, then invokes `provider.generateStructured`.
 *
 * **How It Works:**
 * Serializes `ctx.scope.items` and `ctx.recentSteps` into concise text blocks, wraps all contextual signals in semantic
 * XML tags (`<goal>`, `<budget>`, `<checklist>`, `<recent_steps>`, `<findings>`, `<hints>`, `<notes>`, `<observation>`),
 * selects only the relevant prompt modules via `buildDecideSystemPrompt`, and validates the LLM output against
 * `AgentDecision` (using `AgentDecisionWire` for wire-level JSON Schema compatibility).
 */
import {
  AgentDecision,
  AgentDecisionWire,
  type ModelRoutingConfig,
  type TestScope,
  type TokenCallEntry,
} from '@testing-agent/shared'
import type { LLMProvider } from '../index'
import type { AgentHint, StepSummary } from './memory'
import { buildDecideSystemPrompt } from './prompts'

/** Per-turn state, observation, budget, and routing context consumed by `decideStep`. */
export interface DecideContext {
  goal: string
  scope: TestScope
  loginPath?: string
  formValidation?: 'auto' | 'always' | 'off'
  observationText: string
  pageType?: string
  hasOverlay?: boolean
  hasForm?: boolean
  recentSteps: StepSummary[]
  findingTitles: string[]
  triedActionsCount: number
  stepsLeft: number
  msLeft: number
  hints: AgentHint[]
  notes: string[]
  screenshotBase64?: string
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
  // Optional callback to record executor-stage Gemini token usage
  onUsage?: (entry: TokenCallEntry) => void
}

/**
 * Queries the configured `LLMProvider` for the next validated `AgentDecision` in the Observe -> Think -> Act -> Verify loop.
 *
 * **Working:**
 * 1. Formats all checklist items (`status`, `id`, `risk`, `title`, `scenarios`) and recent step outcomes (`verdict`, `detail`/`diff`).
 * 2. Assembles the XML-structured user message including goal, optional login path, form validation mode, budget remaining, recent findings (last 10), hints, notes, and DOM observation text.
 * 3. Builds a context-tailored system prompt via `buildDecideSystemPrompt` (`hasOverlay`, `hasForm`, `pageType`).
 * 4. Calls `provider.generateStructured` with `AgentDecision` / `AgentDecisionWire` (attaching the JPEG screenshot when `provider.capabilities.vision` is true) at `temperature: 0.1`.
 *
 * @param provider - Active LLM provider (`OllamaProvider` or `GeminiProvider`).
 * @param ctx - Current step context including scope, observation, memory history, and optional screenshot.
 * @returns Promise resolving to `StructuredResult<AgentDecision>` (validated decision + token usage).
 */
export async function decideStep(provider: LLMProvider, ctx: DecideContext) {
  const checklistText = ctx.scope.items
    .map((i) => {
      const sc = i.scenarios.length ? ` | scenarios: ${i.scenarios.join('; ')}` : ''
      return `- [${i.status}] ${i.id} (${i.risk}): ${i.title}${sc}`
    })
    .join('\n')

  const recentText = ctx.recentSteps.length
    ? ctx.recentSteps
        .map((s) => {
          const outcomeNote =
            s.detail && (s.verdict !== 'met' || s.detail !== s.diff)
              ? ` (${s.detail})`
              : s.diff
                ? ` [${s.diff}]`
                : ''
          return `${s.stepId}: ${s.actions.join('; ')} -> ${s.verdict}${outcomeNote}`
        })
        .join('\n')
    : '(none yet)'

  const userContent = [
    `<goal>${ctx.goal}</goal>`,
    ctx.loginPath ? `<login_path>${ctx.loginPath}</login_path>` : '',
    `<form_validation_mode>${ctx.formValidation ?? 'auto'}</form_validation_mode>`,
    `<budget stepsLeft="${ctx.stepsLeft}" msLeft="${ctx.msLeft}" triedActions="${ctx.triedActionsCount}"/>`,
    `<checklist>\n${checklistText}\n</checklist>`,
    `<recent_steps>\n${recentText}\n</recent_steps>`,
    ctx.findingTitles.length ? `<findings>\n${ctx.findingTitles.slice(-10).join('\n')}\n</findings>` : '',
    ctx.hints.length ? `<hints>${ctx.hints.join(', ')}</hints>` : '',
    ctx.notes.length ? `<notes>\n${ctx.notes.join('\n')}\n</notes>` : '',
    `<observation>\n${ctx.observationText}\n</observation>`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const systemPrompt = buildDecideSystemPrompt({
    hasOverlay: Boolean(ctx.hasOverlay),
    hasForm: Boolean(ctx.hasForm),
    pageType: ctx.pageType,
  })

  return provider.generateStructured({
    purpose: 'step',
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
    schema: AgentDecision,
    wireSchema: AgentDecisionWire,
    images:
      ctx.screenshotBase64 && provider.capabilities.vision
        ? [{ mimeType: 'image/jpeg', base64: ctx.screenshotBase64 }]
        : undefined,
    model: ctx.model,
    routing: ctx.routing,
    signal: ctx.signal,
    temperature: 0.1,
    stage: 'executor',
    onUsage: ctx.onUsage,
  })
}
