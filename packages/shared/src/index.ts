import { z } from 'zod'
import { AutonomousConfig, RunMode } from './agent'

export const PlatformRoleSchema = z.enum(['admin', 'qa_lead', 'qa_engineer'])
export type PlatformRole = z.infer<typeof PlatformRoleSchema>

export const EnvironmentSchema = z.enum(['dev', 'staging', 'qa', 'production'])
export type Environment = z.infer<typeof EnvironmentSchema>

export const ProviderKindSchema = z.enum(['ollama', 'gemini'])
export type ProviderKind = z.infer<typeof ProviderKindSchema>

export const PrioritySchema = z.enum(['high', 'medium', 'low'])
export type Priority = z.infer<typeof PrioritySchema>

export const ValidationTypeSchema = z.enum([
  'route_check',
  'form_structure',
  'auth_response',
  'redirect',
  'navigation',
  'heading',
  'content_rule',
  'custom',
])
export type ValidationType = z.infer<typeof ValidationTypeSchema>

export const PlanStepDraftSchema = z.object({
  action: z.string().min(3),
  validation_type: ValidationTypeSchema,
  target: z
    .object({
      url: z.string().optional(),
      selector: z.string().optional(),
    })
    .optional(),
  expected: z.record(z.any()).optional(),
})

export const PlanCaseDraftSchema = z.object({
  title: z.string().min(1),
  objective: z.string().optional(),
  expected_outcome: z.string().min(1),
  is_optional: z.boolean().optional().default(false),
  steps: z.array(PlanStepDraftSchema).min(1).max(15),
})

export const PlanDraftSchema = z.object({
  summary: z.string().min(1),
  test_cases: z.array(PlanCaseDraftSchema).min(1),
})
export type PlanDraft = z.infer<typeof PlanDraftSchema>

// Playwright deterministic runner schemas (compile.ts / run.ts)
export const LocatorSchema = z.object({
  strategy: z.enum(['role', 'label', 'text', 'testid', 'css']),
  value: z.string().min(1),
  name: z.string().optional(),
})
export type LocatorDef = z.infer<typeof LocatorSchema>

export const TargetSchema = z.object({
  primary: LocatorSchema,
  fallbacks: z.array(LocatorSchema).optional().default([]),
})
export type Target = z.infer<typeof TargetSchema>

export const ExpectSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('route_check'), path: z.string(), status: z.number().int().default(200) }),
  z.object({ type: z.literal('redirect'), toPath: z.string() }),
  z.object({ type: z.literal('heading'), text: z.string() }),
  z.object({
    type: z.literal('content_rule'),
    target: TargetSchema,
    predicate: z.enum(['visible', 'hidden', 'text_contains']),
    value: z.string().optional(),
  }),
])
export type Expect = z.infer<typeof ExpectSchema>

export const PlaywrightStepSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  op: z.enum(['goto', 'fill', 'click', 'none']),
  target: TargetSchema.optional(),
  value: z.string().optional(),
  mutates: z.boolean().optional().default(false),
  expect: ExpectSchema,
})
export type PlaywrightStep = z.infer<typeof PlaywrightStepSchema>

export const PlaywrightCaseSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().optional(),
  expected_outcome: z.string().optional().default(''),
  is_optional: z.boolean().optional().default(false),
  steps: z.array(PlaywrightStepSchema).min(1).max(30),
})
export type PlaywrightCase = z.infer<typeof PlaywrightCaseSchema>

export const PlaywrightPlanSchema = z.object({
  summary: z.string().optional().default(''),
  cases: z.array(PlaywrightCaseSchema).min(1),
})
export type PlaywrightPlan = z.infer<typeof PlaywrightPlanSchema>

export const LoginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
})

export const CreateWebsiteSchema = z.object({
  name: z.string().min(2).max(150),
  baseUrl: z.string().url().max(255),
  loginUrl: z.string().url().max(255),
  environment: EnvironmentSchema,
  groupKey: z.string().max(100).optional(),
  isInternal: z.boolean().optional().default(false),
})

export const UpdateWebsiteSchema = CreateWebsiteSchema.partial().extend({
  status: z.enum(['active', 'archived']).optional(),
})

export const CreateTaskSchema = z.object({
  websiteId: z.string().uuid(),
  title: z.string().min(2).max(200),
  prompt: z.string().min(5).optional(),
  instruction: z.string().min(5).optional(),
  roleId: z.string().uuid().optional().nullable(),
  role: z.string().optional().nullable(),
  providerKind: ProviderKindSchema.optional(),
  engine: z.enum(['ollama', 'gemini', 'hybrid']).optional(),
  model: z.string().max(120).optional().nullable(),
  priority: z.enum(['high', 'medium', 'low', 'P0', 'P1', 'P2', 'P3']).optional().default('medium'),
  tags: z.array(z.string()).optional().default([]),
  mode: RunMode.optional().default('autonomous'),
  autonomousConfig: AutonomousConfig.partial().optional(),
})

export const PlanStrategySchema = z.enum(['comprehensive', 'smoke', 'regression', 'negative', 'exhaustive'])
export type PlanStrategy = z.infer<typeof PlanStrategySchema>

export const GeneratePlanBodySchema = z.object({
  feedback: z.string().trim().max(2000).optional(),
  providerKind: ProviderKindSchema.optional(),
  model: z.string().trim().min(1).max(120).regex(/^[\w.\-:/]+$/).optional(),
  strategy: PlanStrategySchema.optional(),
})

export const UpdatePlanStepSchema = z.object({
  id: z.string().optional(),
  action: z.string().min(1).max(300),
  validationType: ValidationTypeSchema,
  target: z.any().optional(),
  expected: z.any().optional(),
})

export const UpdatePlanCasesBodySchema = z.object({
  cases: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string().min(1).max(200),
        objective: z.string().max(1000).optional().nullable(),
        expectedOutcome: z.string().min(1).max(1000),
        isOptional: z.boolean().optional().default(false),
        steps: z.array(UpdatePlanStepSchema).min(1).max(50),
      })
    )
    .min(1)
    .max(50),
})

export function secretKey(roleName: string): string {
  return (
    roleName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-|-$/g, '') || 'user'
  )
}

export function serializeStep(s: PlaywrightStep) {
  return {
    op: s.op,
    value: s.value,
    mutates: Boolean(s.mutates),
    locator: s.target,
  }
}

export function deserializeStep(row: {
  id: string
  action: string
  target: unknown
  expected: unknown
}): PlaywrightStep {
  const t = (row.target as Record<string, any>) || {}
  return {
    id: row.id,
    title: row.action,
    op: t.op || 'none',
    value: t.value,
    mutates: Boolean(t.mutates),
    target: t.locator,
    expect: (row.expected as Expect) || { type: 'route_check', path: '/', status: 200 },
  }
}

export const ErrorCodes = {
  UNAUTHORIZED: 'UNAUTHORIZED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  SESSION_REVOKED: 'SESSION_REVOKED',
  FORBIDDEN: 'FORBIDDEN',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  DUPLICATE_WEBSITE: 'DUPLICATE_WEBSITE',
  WEBSITE_ARCHIVED: 'WEBSITE_ARCHIVED',
  PLAN_LOCKED: 'PLAN_LOCKED',
  PLAN_IMMUTABLE: 'PLAN_IMMUTABLE',
  STALE_PLAN: 'STALE_PLAN',
  INVALID_STATE: 'INVALID_STATE',
  GENERATION_IN_PROGRESS: 'GENERATION_IN_PROGRESS',
  PLAN_LINT_FAILED: 'PLAN_LINT_FAILED',
  UNSAFE_TARGET: 'UNSAFE_TARGET',
  PLAN_NOT_APPROVED: 'PLAN_NOT_APPROVED',
  RUN_ALREADY_FINISHED: 'RUN_ALREADY_FINISHED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const

export * from './agent'

