// Zod schemas and TypeScript contracts for autonomous browser runs, LLM decisions, findings, and prompts.
// Edit this file when adding browser actions, changing test scope/decision fields, or updating run config and HITL prompts.
import { z } from 'zod'

// --- Actions & Expectations ---

// Synthetic DOM element ID assigned during page observation (e.g. e1, e42)
export const AgentId = z.string().regex(/^e\d{1,5}$/)

export const AgentAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), agentId: AgentId }),
  z.object({
    type: z.literal('fill'),
    agentId: AgentId,
    value: z.string().max(2500).optional(),
    // Secret reference resolved at execution time so raw credentials never enter LLM prompts
    valueRef: z.string().regex(/^secret:[a-zA-Z0-9_.-]+$/).optional(),
  }),
  z.object({ type: z.literal('select'), agentId: AgentId, option: z.string().max(200) }),
  z.object({ type: z.literal('check'), agentId: AgentId, checked: z.boolean() }),
  z.object({ type: z.literal('upload'), agentId: AgentId, fileKind: z.enum(['image', 'pdf']).optional() }),
  z.object({ type: z.literal('hover'), agentId: AgentId }),
  z.object({ type: z.literal('press'), key: z.string().max(30), agentId: AgentId.optional() }),
  z.object({ type: z.literal('scroll'), direction: z.enum(['up', 'down']), agentId: AgentId.optional() }),
  z.object({ type: z.literal('wait'), ms: z.number().int().min(200).max(5000).optional() }),
  z.object({ type: z.literal('navigate'), path: z.string().max(300) }),
  z.object({ type: z.literal('goBack') }),
  z.object({ type: z.literal('standardChecks'), formAgentId: AgentId }),
  z.object({ type: z.literal('listMore'), region: z.enum(['main', 'sidebar', 'header', 'footer']).optional() }),
  z.object({ type: z.literal('finish'), summary: z.string().max(500) }),
  z.object({
    type: z.literal('request_credentials'),
    purpose: z.enum(['login', 'registration']),
    reason: z.string().max(200).optional(),
  }),
  z.object({
    type: z.literal('request_otp'),
    hint: z.string().max(160).optional(),
    length: z.number().int().min(4).max(10).optional(),
    reason: z.string().max(200).optional(),
  }),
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

// --- Test Scope & Checklist ---

export const ChecklistItemKind = z.enum([
  'navigation',
  'content',
  'form_validation',
  'form_submit',
  'auth',
  'destructive',
  'other',
])
export type ChecklistItemKind = z.infer<typeof ChecklistItemKind>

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
  kind: ChecklistItemKind.default('other'),
  title: z.string().max(120),
  scenarios: z.array(z.string().max(160)).max(8),
  risk: z.enum(['safe', 'mutating', 'destructive']),
  status: z.enum(['pending', 'in_progress', 'passed', 'failed', 'blocked', 'skipped']).default('pending'),
  note: z.string().max(200).optional(),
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

// --- Findings & Decisions ---

export const FindingCategory = z.enum(['functional', 'form_validation', 'console_network', 'ui_accessibility'])
export type FindingCategory = z.infer<typeof FindingCategory>

export const FindingSeverity = z.enum(['critical', 'major', 'minor', 'info'])
export type FindingSeverity = z.infer<typeof FindingSeverity>

export const ModelReportedIssue = z.object({
  category: FindingCategory,
  severity: FindingSeverity,
  title: z.string().max(160),
  detail: z.string().max(500),
})
export type ModelReportedIssue = z.infer<typeof ModelReportedIssue>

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
  reportedIssues: z.array(ModelReportedIssue).max(5).default([]),
})
export type AgentDecision = z.infer<typeof AgentDecision>

// Browser-only action types excluding `finish`, used when a retry turn must execute a concrete action
export const NON_FINISH_ACTION_TYPES = [
  'click',
  'fill',
  'select',
  'check',
  'upload',
  'hover',
  'press',
  'scroll',
  'wait',
  'navigate',
  'goBack',
  'standardChecks',
  'listMore',
  'request_credentials',
  'request_otp',
] as const

// Flat wire representation of AgentAction for structured LLM JSON schemas (e.g. Gemini
// responseJsonSchema) that do not support discriminatedUnion natively
export const AgentActionWire = z.object({
  type: z.enum([...NON_FINISH_ACTION_TYPES, 'finish']),
  region: z.enum(['main', 'sidebar', 'header', 'footer']).optional(),
  agentId: z.string().optional(),
  value: z.string().optional(),
  valueRef: z.string().optional(),
  option: z.string().optional(),
  checked: z.boolean().optional(),
  fileKind: z.enum(['image', 'pdf']).optional(),
  key: z.string().optional(),
  direction: z.enum(['up', 'down']).optional(),
  ms: z.number().int().optional(),
  path: z.string().optional(),
  formAgentId: z.string().optional(),
  summary: z.string().optional(),
  purpose: z.enum(['login', 'registration']).optional(),
  reason: z.string().optional(),
  hint: z.string().optional(),
  length: z.number().int().optional(),
})

export const AgentActionNoFinishWire = AgentActionWire.extend({
  type: z.enum(NON_FINISH_ACTION_TYPES),
})

// Wire-format decision schema parsed into strict AgentDecision after LLM generation
export const AgentDecisionWire = AgentDecision.extend({
  actions: z.array(AgentActionWire).min(1).max(8),
})

// Strict and wire schemas disallowing `finish` immediately after a premature-finish rejection
export const AgentDecisionNoFinish = AgentDecision.refine(
  (decision) => !decision.actions.some((action) => action.type === 'finish'),
  { message: 'finish is disallowed on this turn; execute a concrete browser action instead' }
)

export const AgentDecisionNoFinishWire = AgentDecision.extend({
  actions: z.array(AgentActionNoFinishWire).min(1).max(8),
})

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

// --- Run Configuration ---

export const AutonomousBudget = z.object({
  maxSteps: z.number().int().default(60),
  maxStepsPerItem: z.number().int().default(8),
  maxWallMs: z.number().int().default(600_000),
  maxTokens: z.number().int().optional(),
})
export type AutonomousBudget = z.infer<typeof AutonomousBudget>

export const SafetyConfig = z.object({
  allowDestructive: z.boolean().default(false),
  destructiveMode: z.enum(['block', 'ask_approval', 'allow']).default('ask_approval'),
  allowedDestructive: z.array(z.string()).default([]),
  mutationAllowlist: z.array(z.string()).default([]),
})
export type SafetyConfig = z.infer<typeof SafetyConfig>

export const ModelRoutingConfig = z.object({
  scope: z.string().optional(),
  step: z.string().optional(),
  summary: z.string().optional(),
  vision: z.string().optional(),
})
export type ModelRoutingConfig = z.infer<typeof ModelRoutingConfig>

export const AutonomousConfig = z.object({
  goal: z.string().min(3).max(2000),
  startPath: z.string().optional(),
  budget: AutonomousBudget.default({}),
  safety: SafetyConfig.default({}),
  routing: ModelRoutingConfig.optional(),
  vision: z.enum(['off', 'on_demand', 'always']).default('on_demand'),
  recordVideo: z.boolean().default(true),
  viewport: z.enum(['desktop', 'tablet', 'mobile']).default('desktop'),
  formValidation: z.enum(['auto', 'always', 'off']).default('auto'),
})
export type AutonomousConfig = z.infer<typeof AutonomousConfig>

// --- Recorded Steps & Locators ---

export const RecordedLocator = z.discriminatedUnion('strategy', [
  z.object({
    strategy: z.literal('role'),
    role: z.string(),
    name: z.string(),
    exact: z.boolean().default(false),
  }),
  z.object({ strategy: z.literal('label'), text: z.string() }),
  z.object({ strategy: z.literal('testid'), id: z.string() }),
  z.object({ strategy: z.literal('css'), selector: z.string() }),
])
export type RecordedLocator = z.infer<typeof RecordedLocator>

export const RecordedStep = z.object({
  stepId: z.string(),
  url: z.string(),
  framePath: z.array(z.string()).default([]),
  action: AgentAction,
  locator: RecordedLocator.optional(),
  expect: AgentExpect,
  verdict: z.enum(['met', 'not_met', 'unclear']),
  mutating: z.boolean(),
  videoOffsetMs: z.number().int().nonnegative(),
})
export type RecordedStep = z.infer<typeof RecordedStep>

// --- Interactive Prompts (Approval, Credentials, OTP) ---

export const ApprovalPrompt = z.object({
  approvalId: z.string(),
  runId: z.string(),
  runNumber: z.number().int().optional(),
  taskTitle: z.string().optional(),
  websiteName: z.string().optional(),
  action: AgentAction,
  elementLabel: z.string(),
  reason: z.string(),
  expiresAt: z.string(),
  ttlMs: z.number().int().positive().optional(),
})
export type ApprovalPrompt = z.infer<typeof ApprovalPrompt>

export const SavedCredentialOption = z.object({
  id: z.string(),
  roleName: z.string(),
  username: z.string(),
})
export type SavedCredentialOption = z.infer<typeof SavedCredentialOption>

export const CredentialFieldKind = z.enum(['username', 'password'])
export type CredentialFieldKind = z.infer<typeof CredentialFieldKind>

export const CredentialPrompt = z.object({
  requestId: z.string(),
  runId: z.string(),
  runNumber: z.number().int().optional(),
  taskTitle: z.string().optional(),
  websiteId: z.string(),
  websiteName: z.string(),
  purpose: z.enum(['login', 'registration']).default('login'),
  allowSkipToDummy: z.boolean().default(false),
  mode: z.enum(['select', 'input']),
  savedCredentials: z.array(SavedCredentialOption).default([]),
  // Subset of credential inputs visible on the active form; defaults to both when omitted
  requiredFields: z.array(CredentialFieldKind).min(1).max(2).optional(),
  reason: z.string(),
  siteError: z.string().optional(),
  rejectedEmail: z.string().optional(),
  rejectedField: z.enum(['email', 'password', 'credentials']).optional(),
  prefillEmail: z.string().optional(),
  expiresAt: z.string(),
  ttlMs: z.number().int().positive().optional(),
})
export type CredentialPrompt = z.infer<typeof CredentialPrompt>

export const CredentialResponse = z.object({
  action: z.enum(['use_saved', 'use_custom', 'use_dummy', 'cancel']),
  credentialId: z.string().optional(),
  // Optional when requiredFields only requests 'password'; validated against pending prompt
  username: z.string().max(200).optional(),
  // Optional when requiredFields only requests 'username' (e.g. email-only signup/magic-link)
  password: z.string().max(200).optional(),
  roleName: z.string().max(80).optional(),
  saveToWebsite: z.boolean().default(true),
})
export type CredentialResponse = z.infer<typeof CredentialResponse>

export const OtpPrompt = z.object({
  requestId: z.string(),
  runId: z.string(),
  websiteId: z.string(),
  websiteName: z.string(),
  runNumber: z.number().int().optional(),
  taskTitle: z.string().optional(),
  length: z.number().int().min(4).max(10).optional(),
  hint: z.string().max(160).optional(),
  reason: z.string(),
  expiresAt: z.string(),
  ttlMs: z.number().int().positive().optional(),
})
export type OtpPrompt = z.infer<typeof OtpPrompt>

export const OtpResponse = z.object({
  action: z.enum(['submit', 'cancel']),
  code: z.string().trim().min(1).max(16).optional(),
})
export type OtpResponse = z.infer<typeof OtpResponse>

// --- Lifecycle & Auxiliary Types ---

export interface CapturedRegistrationCredential {
  username: string
  password: string
  roleName: string
  sourceUrl: string
}

export interface EmptySectionGap {
  section: string
  indicator: string
  triggerId?: string
  triggerLabel?: string
}

export const TerminationReason = z.enum([
  'goal_complete',
  'finished_with_open_items',
  'budget_steps',
  'budget_time',
  'budget_tokens',
  'stuck',
  'auth_lost',
  'blocked_by_challenge',
  'blocked_by_site_error',
  'llm_failure',
  'policy_halt',
  'cancelled',
  'fatal_error',
])
export type TerminationReason = z.infer<typeof TerminationReason>
