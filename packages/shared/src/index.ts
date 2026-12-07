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
  autonomousConfig: AutonomousConfig.partial().optional(),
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
export * from './overview'
