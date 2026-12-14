/**
 * @file Autonomous Agent Action, Scope, Decision, Finding, and Prompt Schemas
 *
 * **Purpose:**
 * Defines the canonical Zod schemas and inferred TypeScript contracts governing autonomous browser runs,
 * LLM step decisions, test scope checklists, execution findings, human-in-the-loop prompts, and run termination reasons.
 *
 * **Key Contents:**
 * - Element & action schemas: `AgentId`, `AgentAction`, `AgentExpect`, `AgentActionWire`, `AgentDecisionWire`, `AgentDecision`.
 * - Planning & checklist schemas: `ChecklistItemKind`, `ChecklistItem`, `TestScope`.
 * - Issue & telemetry schemas: `FindingCategory`, `FindingSeverity`, `ModelReportedIssue`, `Finding`, `RecordedLocator`, `RecordedStep`.
 * - Run configuration schemas: `AutonomousBudget`, `SafetyConfig`, `ModelRoutingConfig`, `AutonomousConfig`.
 * - Interactive prompt contracts: `ApprovalPrompt`, `SavedCredentialOption`, `CredentialPrompt`, `CredentialResponse`, `OtpPrompt`, `OtpResponse`.
 * - Lifecycle & gap models: `CapturedRegistrationCredential`, `EmptySectionGap`, `TerminationReason`.
 *
 * **How It Works:**
 * `packages/ai` validates structured LLM JSON outputs against `TestScope`, `AgentDecision`, and `AgentDecisionWire`
 * (using flat wire schemas for Gemini compatibility before strict union parsing), while `packages/executor`,
 * `apps/api`, and `apps/web` exchange `AutonomousConfig`, `Finding`, `RecordedStep`, and prompt payloads using these types.
 */
import { z } from 'zod'

/** Short synthetic DOM element identifier assigned during observation (e.g., `e1`, `e42`). */
export const AgentId = z.string().regex(/^e\d{1,5}$/)

/** Strict discriminated union of all executable browser, form-audit, and interactive auth actions. */
export const AgentAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), agentId: AgentId }),
  z.object({
    type: z.literal('fill'),
    agentId: AgentId,
    value: z.string().max(2500).optional(),
    valueRef: z.string().regex(/^secret:[a-zA-Z0-9_.-]+$/).optional(),
  }),
  z.object({ type: z.literal('select'), agentId: AgentId, option: z.string().max(200) }),
  z.object({ type: z.literal('check'), agentId: AgentId, checked: z.boolean() }),
  z.object({ type: z.literal('upload'), agentId: AgentId, fileKind: z.enum(['image', 'pdf']).optional() }),
  z.object({ type: z.literal('hover'), agentId: AgentId }),
  z.object({ type: z.literal('press'), key: z.string().max(30), agentId: AgentId.optional() }),
  z.object({ type: z.literal('scroll'), direction: z.enum(['up', 'down']), agentId: AgentId.optional() }),
  z.object({ type: z.literal('navigate'), path: z.string().max(300) }),
  z.object({ type: z.literal('goBack') }),
  z.object({ type: z.literal('standardChecks'), formAgentId: AgentId }),
  z.object({ type: z.literal('listMore'), region: z.enum(['main', 'sidebar']).optional() }),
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

/** Expected observable post-action outcome verified after a step batch completes. */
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

/** Functional classification of a test scope checklist item. */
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

/** Single verifiable test objective within a `TestScope` checklist, tracking status, risk, and evidence step IDs. */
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

/** Structured autonomous test plan defining the goal, start path, allowed URL prefixes, and checklist items. */
export const TestScope = z.object({
  goal: z.string(),
  startPath: z.string(),
  pathPrefixes: z.array(z.string()).min(1),
  items: z.array(ChecklistItem).min(1).max(40),
  assumptions: z.array(z.string()).default([]),
  hash: z.string().optional(),
})
export type TestScope = z.infer<typeof TestScope>

/** High-level domain category of a detected or model-reported defect. */
export const FindingCategory = z.enum(['functional', 'form_validation', 'console_network', 'ui_accessibility'])
export type FindingCategory = z.infer<typeof FindingCategory>

/** Severity tier for defects and anomalies surfaced during a run. */
export const FindingSeverity = z.enum(['critical', 'major', 'minor', 'info'])
export type FindingSeverity = z.infer<typeof FindingSeverity>

/** Issue payload reported directly by the LLM decision step when observing functional or UI defects. */
export const ModelReportedIssue = z.object({
  category: FindingCategory,
  severity: FindingSeverity,
  title: z.string().max(160),
  detail: z.string().max(500),
})
export type ModelReportedIssue = z.infer<typeof ModelReportedIssue>

/** Validated single-turn LLM decision specifying reasoning, 1-8 actions, post-step expectation, checklist updates, and issues. */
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

/**
 * Flat object representation of `AgentAction` used for structured LLM JSON generation schemas
 * (such as Gemini `responseJsonSchema`) that do not support `discriminatedUnion` natively.
 */
export const AgentActionWire = z.object({
  type: z.enum([
    'click',
    'fill',
    'select',
    'check',
    'upload',
    'hover',
    'press',
    'scroll',
    'navigate',
    'goBack',
    'standardChecks',
    'listMore',
    'finish',
    'request_credentials',
    'request_otp',
  ]),
  region: z.enum(['main', 'sidebar']).optional(),
  agentId: z.string().optional(),
  value: z.string().optional(),
  valueRef: z.string().optional(),
  option: z.string().optional(),
  checked: z.boolean().optional(),
  fileKind: z.enum(['image', 'pdf']).optional(),
  key: z.string().optional(),
  direction: z.enum(['up', 'down']).optional(),
  path: z.string().optional(),
  formAgentId: z.string().optional(),
  summary: z.string().optional(),
  purpose: z.enum(['login', 'registration']).optional(),
  reason: z.string().optional(),
  hint: z.string().optional(),
  length: z.number().int().optional(),
})

/** Wire-format `AgentDecision` schema substituting `AgentActionWire` before strict `AgentDecision` parsing. */
export const AgentDecisionWire = AgentDecision.extend({
  actions: z.array(AgentActionWire).min(1).max(8),
})

/** Deduplicated defect or anomaly recorded by a passive detector, step verifier, or LLM decision. */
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

/** Step, wall-clock, per-item, and optional token ceilings bounding an autonomous run. */
export const AutonomousBudget = z.object({
  maxSteps: z.number().int().default(60),
  maxStepsPerItem: z.number().int().default(8),
  maxWallMs: z.number().int().default(600_000),
  maxTokens: z.number().int().optional(),
})
export type AutonomousBudget = z.infer<typeof AutonomousBudget>

/** Destructive and mutating action guardrails controlling blocking, approval prompts, and allowlists. */
export const SafetyConfig = z.object({
  allowDestructive: z.boolean().default(false),
  destructiveMode: z.enum(['block', 'ask_approval', 'allow']).default('ask_approval'),
  allowedDestructive: z.array(z.string()).default([]),
  mutationAllowlist: z.array(z.string()).default([]),
})
export type SafetyConfig = z.infer<typeof SafetyConfig>

/** Optional per-phase model overrides for scope drafting, step decisions, summaries, and vision calls. */
export const ModelRoutingConfig = z.object({
  scope: z.string().optional(),
  step: z.string().optional(),
  summary: z.string().optional(),
  vision: z.string().optional(),
})
export type ModelRoutingConfig = z.infer<typeof ModelRoutingConfig>

/** Top-level configuration governing an autonomous test run's goal, budget, safety, vision, viewport, and form audit mode. */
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

/** Resilient Playwright selector descriptor persisted with recorded steps for deterministic replay/export. */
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

/** Replayable step record capturing the executed action, locator, expectation verdict, mutation flag, and video timestamp. */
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

/** Human-in-the-loop prompt requesting operator approval before executing a destructive action. */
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

/** Non-sensitive summary of a stored website credential presented in a `CredentialPrompt`. */
export const SavedCredentialOption = z.object({
  id: z.string(),
  roleName: z.string(),
  username: z.string(),
})
export type SavedCredentialOption = z.infer<typeof SavedCredentialOption>

/** Real-time prompt asking the user to select, enter, or skip login/registration credentials during a paused run. */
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
  reason: z.string(),
  siteError: z.string().optional(),
  rejectedEmail: z.string().optional(),
  rejectedField: z.enum(['email', 'password', 'credentials']).optional(),
  prefillEmail: z.string().optional(),
  expiresAt: z.string(),
  ttlMs: z.number().int().positive().optional(),
})
export type CredentialPrompt = z.infer<typeof CredentialPrompt>

/** Operator reply resolving a `CredentialPrompt` (saved selection, custom credentials, dummy data, or cancel). */
export const CredentialResponse = z.object({
  action: z.enum(['use_saved', 'use_custom', 'use_dummy', 'cancel']),
  credentialId: z.string().optional(),
  username: z.string().max(200).optional(),
  password: z.string().max(200).optional(),
  roleName: z.string().max(80).optional(),
  saveToWebsite: z.boolean().default(true),
})
export type CredentialResponse = z.infer<typeof CredentialResponse>

/** Real-time prompt requesting a one-time verification/MFA code from the operator during an auth challenge. */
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

/** Operator reply submitting an OTP code or cancelling an `OtpPrompt`. */
export const OtpResponse = z.object({
  action: z.enum(['submit', 'cancel']),
  code: z.string().trim().min(1).max(16).optional(),
})
export type OtpResponse = z.infer<typeof OtpResponse>

/** Newly registered account credentials captured during a registration flow for optional persistence. */
export interface CapturedRegistrationCredential {
  username: string
  password: string
  roleName: string
  sourceUrl: string
}

/** Detected empty UI section paired with an optional create/populate CTA element (`triggerId`/`triggerLabel`). */
export interface EmptySectionGap {
  section: string
  indicator: string
  triggerId?: string
  triggerLabel?: string
}

/** Exhaustive enumeration of terminal exit reasons explaining why an autonomous run stopped. */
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
