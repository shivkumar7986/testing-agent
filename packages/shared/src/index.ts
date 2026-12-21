// Entry point for @web-tester/shared: core enums, REST request schemas, provider DTOs, and helpers.
// Edit this file when changing platform-wide enums, website/task API payloads, or provider summary shapes.
import { z } from 'zod'
import { AutonomousConfig } from './agent'

// --- Core Enums ---

export const PlatformRoleSchema = z.enum(['admin', 'qa_lead', 'qa_engineer'])
export type PlatformRole = z.infer<typeof PlatformRoleSchema>

export const EnvironmentSchema = z.enum(['dev', 'staging', 'qa', 'production'])
export type Environment = z.infer<typeof EnvironmentSchema>

export const ProviderKindSchema = z.enum(['ollama', 'gemini'])
export type ProviderKind = z.infer<typeof ProviderKindSchema>

export const PrioritySchema = z.enum(['high', 'medium', 'low'])
export type Priority = z.infer<typeof PrioritySchema>

// --- API Request Schemas ---

export const LoginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
})

// Allow an empty string so users can clear an optional login URL
const OptionalLoginUrlSchema = z
  .string()
  .trim()
  .max(255)
  .refine((val) => val === '' || z.string().url().safeParse(val).success, {
    message: 'Invalid URL',
  })

export const CreateWebsiteSchema = z.object({
  name: z.string().min(2).max(150),
  baseUrl: z.string().url().max(255),
  // Normalize omitted or null loginUrl to an empty string on create
  loginUrl: OptionalLoginUrlSchema.nullable()
    .optional()
    .transform((val) => val ?? ''),
  environment: EnvironmentSchema,
  groupKey: z.string().max(100).optional(),
  isInternal: z.boolean().optional().default(false),
})

export const UpdateWebsiteSchema = CreateWebsiteSchema.omit({ loginUrl: true })
  .partial()
  .extend({
    // Preserve undefined when omitted on PATCH; convert explicit null to empty string
    loginUrl: OptionalLoginUrlSchema.nullable()
      .optional()
      .transform((val) => (val === null ? '' : val)),
    status: z.enum(['active', 'archived']).optional(),
  })

export const CreateTaskSchema = z
  .object({
    websiteId: z.string().uuid(),
    title: z.string().trim().min(2).max(200),
    prompt: z.string().trim().min(5).optional(),
    instruction: z.string().trim().min(5).optional(),
    roleId: z.string().uuid().optional().nullable(),
    role: z.string().optional().nullable(),
    providerKind: ProviderKindSchema.optional(),
    engine: z.enum(['ollama', 'gemini', 'hybrid']).optional(),
    model: z.string().max(120).optional().nullable(),
    priority: z.enum(['high', 'medium', 'low', 'P0', 'P1', 'P2', 'P3']).optional().default('medium'),
    tags: z.array(z.string()).optional().default([]),
    autonomousConfig: AutonomousConfig.partial().optional(),
    sourceIssueId: z.string().uuid().optional().nullable(),
  })
  .superRefine((data, ctx) => {
    // Require at least 5 trimmed chars from whichever goal field the caller supplied
    const goalText = (data.prompt || data.instruction || data.autonomousConfig?.goal || '').trim()
    if (goalText.length < 5) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prompt'],
        message: 'Task goal is required and must be at least 5 characters.',
      })
    }
  })

// --- Provider Summary Types ---

export interface ProviderKeySummary {
  id: string
  role: 'main' | 'backup'
  maskedKey: string
  addedAt: string
  usedToday: number
  tokensToday: number
  rateLimitedToday?: boolean
  lastError?: string
}

export interface GeminiUsageSummary {
  dateKey: string
  totalRequests: number
  dailyRequestLimit: number
  totalTokens: number
  resetsAt: string
}

export interface AiProviderSummary {
  id: string
  kind: ProviderKind
  baseUrl: string | null
  defaultModel: string
  hasApiKey: boolean
  hasEnvFallback?: boolean
  isDefault: boolean
  isEnabled: boolean
  updatedAt: string
  keys?: ProviderKeySummary[]
  usage?: GeminiUsageSummary
}

export interface GeminiModelsResponse {
  models: string[]
  source: 'live' | 'fallback' | 'unconfigured'
}

// --- Functions ---

/**
 * Normalizes a human-readable role name into a safe lowercase slug for secret references
 * (e.g. `"QA Lead"` -> `"qa-lead"` for `secret:qa-lead.username`).
 */
export function secretKey(roleName: string): string {
  return (
    roleName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      // Fall back to 'user' if stripping invalid characters leaves an empty slug
      .replace(/^-|-$/g, '') || 'user'
  )
}

// --- Re-exports ---

export * from './agent'
export * from './overview'
export * from './credits'
export * from './issues'