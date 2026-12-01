import { z } from 'zod'

export const RunMode = z.enum(['planned', 'autonomous'])
export type RunMode = z.infer<typeof RunMode>

export const AgentId = z.string().regex(/^e\d{1,5}$/)

export const AgentAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), agentId: AgentId }),
  z.object({
    type: z.literal('fill'),
    agentId: AgentId,
    value: z.string().max(500).optional(),
    valueRef: z.string().regex(/^secret:[A-Z0-9_]+$/).optional(),
  }),
  z.object({ type: z.literal('select'), agentId: AgentId, option: z.string().max(200) }),
  z.object({ type: z.literal('check'), agentId: AgentId, checked: z.boolean() }),
  z.object({ type: z.literal('hover'), agentId: AgentId }),
  z.object({ type: z.literal('press'), key: z.string().max(30), agentId: AgentId.optional() }),
  z.object({ type: z.literal('scroll'), direction: z.enum(['up', 'down']), agentId: AgentId.optional() }),
  z.object({ type: z.literal('navigate'), path: z.string().max(300) }),
  z.object({ type: z.literal('goBack') }),
  z.object({ type: z.literal('standardChecks'), formAgentId: AgentId }),
  z.object({ type: z.literal('finish'), summary: z.string().max(500) }),
])
export type AgentAction = z.infer<typeof AgentAction>

export const AgentExpect = z.object({
  kind: z.enum([
    'url_changes',
    'dialog_opens',
    'dialog_closes',
    'text_appears',
    'text_disappears',
    'rows_change',
    'state_toggles',
    'validation_error',
    'no_change',
  ]),
  text: z.string().max(200).optional(),
})
export type AgentExpect = z.infer<typeof AgentExpect>

export const ChecklistItem = z.object({
  id: z.string(),
  area: z.enum([
    'layout',
    'media_links',
    'search_filter_sort',
    'pagination',
    'tabs_accordions',
    'overlays',
    'forms',
    'other',
  ]),
  title: z.string().max(120),
  scenarios: z.array(z.string().max(160)).max(8),
  risk: z.enum(['safe', 'mutating', 'destructive']),
  status: z.enum(['pending', 'in_progress', 'passed', 'failed', 'blocked', 'skipped']).default('pending'),
  evidenceStepIds: z.array(z.string()).default([]),
})
export type ChecklistItem = z.infer<typeof ChecklistItem>

export const TestScope = z.object({
  goal: z.string(),
  startPath: z.string(),
  pathPrefixes: z.array(z.string()).min(1),
  items: z.array(ChecklistItem).min(1).max(40),
  assumptions: z.array(z.string()).default([]),
  hash: z.string().optional(),
})
export type TestScope = z.infer<typeof TestScope>

export const AgentDecision = z.object({
  thought: z.string().max(300),
  checklistItemId: z.string().optional(),
  actions: z.array(AgentAction).min(1).max(8),
  expect: AgentExpect,
  itemUpdates: z
    .array(
      z.object({
        itemId: z.string(),
        status: z.enum(['passed', 'failed', 'blocked', 'skipped']),
        note: z.string().max(200),
      })
    )
    .default([]),
})
export type AgentDecision = z.infer<typeof AgentDecision>

export const FindingCategory = z.enum(['functional', 'form_validation', 'console_network', 'ui_accessibility'])
export type FindingCategory = z.infer<typeof FindingCategory>

export const FindingSeverity = z.enum(['critical', 'major', 'minor', 'info'])
export type FindingSeverity = z.infer<typeof FindingSeverity>

export const Finding = z.object({
  id: z.string(),
  category: FindingCategory,
  severity: FindingSeverity,
  title: z.string().max(160),
  detail: z.string().max(1000),
  source: z.enum(['detector', 'verifier', 'model']),
  stepId: z.string().optional(),
  checklistItemId: z.string().optional(),
  url: z.string(),
  fingerprint: z.string(),
  evidence: z
    .object({
      screenshotKey: z.string().optional(),
      console: z.string().optional(),
      request: z.object({ method: z.string(), url: z.string(), status: z.number() }).optional(),
    })
    .default({}),
})
export type Finding = z.infer<typeof Finding>

export const AutonomousBudget = z.object({
  maxSteps: z.number().int().default(60),
  maxStepsPerItem: z.number().int().default(8),
  maxWallMs: z.number().int().default(600_000),
  maxTokens: z.number().int().optional(),
})
export type AutonomousBudget = z.infer<typeof AutonomousBudget>

export const SafetyConfig = z.object({
  // Both production and staging allow full functional testing unless explicitly restricted.
  allowDestructive: z.boolean().default(false),
  allowedDestructive: z.array(z.string()).default([]),
  mutationAllowlist: z.array(z.string()).default([]),
})
export type SafetyConfig = z.infer<typeof SafetyConfig>

export const AutonomousConfig = z.object({
  goal: z.string().min(3).max(500),
  startPath: z.string().optional(),
  budget: AutonomousBudget.default({}),
  safety: SafetyConfig.default({}),
  vision: z.enum(['off', 'on_demand']).default('off'),
})
export type AutonomousConfig = z.infer<typeof AutonomousConfig>

export const TerminationReason = z.enum([
  'goal_complete',
  'budget_steps',
  'budget_time',
  'budget_tokens',
  'stuck',
  'auth_lost',
  'blocked_by_challenge',
  'llm_failure',
  'policy_halt',
  'cancelled',
  'fatal_error',
])
export type TerminationReason = z.infer<typeof TerminationReason>

