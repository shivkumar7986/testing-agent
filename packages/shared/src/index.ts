import { z } from 'zod'
import { AutonomousConfig } from './agent'

export const PlatformRoleSchema = z.enum(['admin', 'qa_lead', 'qa_engineer'])
export type PlatformRole = z.infer<typeof PlatformRoleSchema>

export const EnvironmentSchema = z.enum(['dev', 'staging', 'qa', 'production'])
export type Environment = z.infer<typeof EnvironmentSchema>

export const ProviderKindSchema = z.enum(['ollama', 'gemini'])
export type ProviderKind = z.infer<typeof ProviderKindSchema>

export const PrioritySchema = z.enum(['high', 'medium', 'low'])
export type Priority = z.infer<typeof PrioritySchema>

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
  })
  .superRefine((data, ctx) => {
    const goalText = (data.prompt || data.instruction || data.autonomousConfig?.goal || '').trim()
    if (goalText.length < 5) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prompt'],
        message: 'Task goal is required and must be at least 5 characters.',
      })
    }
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

export * from './agent'
export * from './overview'
