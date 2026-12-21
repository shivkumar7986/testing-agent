// Builds the per-step prompt context and requests the next validated `AgentDecision` from the LLM.
// Edit this file when changing what runtime state, history, or screenshot data is passed to step decisions.

import type { ZodType } from 'zod'
import {
  AgentDecision,
  AgentDecisionNoFinish,
  AgentDecisionNoFinishWire,
  AgentDecisionWire,
  type ModelRoutingConfig,
  type TestScope,
  type TokenCallEntry,
} from '@testing-agent/shared'
import type { LLMProvider } from '../index'
import type { AgentHint, StepSummary } from './memory'
import { buildDecideSystemPrefix, buildDecideTurnGuidance } from './prompts'

// --- Types ---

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
  ledgerSummary?: string
  findingTitles: string[]
  triedActionsCount: number
  stepsLeft: number
  msLeft: number
  hints: AgentHint[]
  notes: string[]
  disallowFinish?: boolean
  screenshotBase64?: string
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
  // Optional callback to record executor-stage Gemini token usage
  onUsage?: (entry: TokenCallEntry) => void
}

// --- Main Flow ---

/** Formats checklist, step history, and live observation into XML tags and asks the LLM for the next `AgentDecision`. */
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

  const turnGuidance = buildDecideTurnGuidance({
    hasOverlay: Boolean(ctx.hasOverlay),
    hasForm: Boolean(ctx.hasForm),
    pageType: ctx.pageType,
    disallowFinish: Boolean(ctx.disallowFinish),
  })

  // Order user blocks from static/slow-changing to dynamic-per-turn so implicit prefix caching extends across turnGuidance and checklist
  const userContent = [
    `<goal>${ctx.goal}</goal>`,
    ctx.loginPath ? `<login_path>${ctx.loginPath}</login_path>` : '',
    `<form_validation_mode>${ctx.formValidation ?? 'auto'}</form_validation_mode>`,
    turnGuidance ? `<turn_guidance>\n${turnGuidance}\n</turn_guidance>` : '',
    `<checklist>\n${checklistText}\n</checklist>`,
    ctx.ledgerSummary ? `<ledger_summary>\n${ctx.ledgerSummary}\n</ledger_summary>` : '',
    `<recent_steps>\n${recentText}\n</recent_steps>`,
    // Cap to the latest 10 finding titles to avoid bloating step prompts
    ctx.findingTitles.length ? `<findings>\n${ctx.findingTitles.slice(-10).join('\n')}\n</findings>` : '',
    ctx.hints.length ? `<hints>${ctx.hints.join(', ')}</hints>` : '',
    ctx.notes.length ? `<notes>\n${ctx.notes.join('\n')}\n</notes>` : '',
    `<budget stepsLeft="${ctx.stepsLeft}" msLeft="${ctx.msLeft}" triedActions="${ctx.triedActionsCount}"/>`,
    `<observation>\n${ctx.observationText}\n</observation>`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const systemPrompt = buildDecideSystemPrefix({
    hasOverlay: Boolean(ctx.hasOverlay),
    hasForm: Boolean(ctx.hasForm),
    pageType: ctx.pageType,
    disallowFinish: Boolean(ctx.disallowFinish),
  })

  const schema = (
    ctx.disallowFinish ? AgentDecisionNoFinish : AgentDecision
  ) as unknown as ZodType<AgentDecision>

  return provider.generateStructured<AgentDecision>({
    purpose: 'step',
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
    schema,
    // Omit `finish` from the wire JSON schema on retry turns after a premature-finish rejection
    wireSchema: ctx.disallowFinish ? AgentDecisionNoFinishWire : AgentDecisionWire,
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
