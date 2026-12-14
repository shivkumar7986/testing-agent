/**
 * @file Shared Core Schemas, API Contracts, and Utility Helpers (`@web-tester/shared`)
 *
 * **Purpose:**
 * Centralizes cross-package Zod validation schemas, TypeScript domain types, secret-key normalization,
 * and AI provider summary interfaces shared between `packages/ai`, `packages/executor`, `apps/api`, and `apps/web`.
 *
 * **Key Contents:**
 * - Core enums: `PlatformRoleSchema`, `EnvironmentSchema`, `ProviderKindSchema`, `PrioritySchema`.
 * - REST request schemas: `LoginBodySchema`, `CreateWebsiteSchema`, `UpdateWebsiteSchema`, `CreateTaskSchema`.
 * - Helper function: `secretKey` for normalizing role names into safe secret identifiers.
 * - Provider DTOs: `ProviderKeySummary`, `GeminiUsageSummary`, `AiProviderSummary`, `GeminiModelsResponse`.
 * - Re-exports all autonomous agent and run overview contracts from `./agent` and `./overview`.
 *
 * **How It Works:**
 * Consumers import runtime Zod schemas to validate incoming API payloads or configuration objects,
 * while inferring static TypeScript types from those schemas to maintain end-to-end type alignment.
 */
import { z } from 'zod'
import { AutonomousConfig } from './agent'

/** Supported user roles within the testing platform. */
export const PlatformRoleSchema = z.enum(['admin', 'qa_lead', 'qa_engineer'])
export type PlatformRole = z.infer<typeof PlatformRoleSchema>

/** Target deployment environments for registered websites. */
export const EnvironmentSchema = z.enum(['dev', 'staging', 'qa', 'production'])
export type Environment = z.infer<typeof EnvironmentSchema>

/** Supported LLM provider backends. */
export const ProviderKindSchema = z.enum(['ollama', 'gemini'])
export type ProviderKind = z.infer<typeof ProviderKindSchema>

/** Standard task and rule priority levels. */
export const PrioritySchema = z.enum(['high', 'medium', 'low'])
export type Priority = z.infer<typeof PrioritySchema>

/** Validation schema for platform user login credentials. */
export const LoginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
})

const OptionalLoginUrlSchema = z
  .string()
  .trim()
  .max(255)
  .refine((val) => val === '' || z.string().url().safeParse(val).success, {
    message: 'Invalid URL',
  })

/** Validation schema for registering a new target website. */
export const CreateWebsiteSchema = z.object({
  name: z.string().min(2).max(150),
  baseUrl: z.string().url().max(255),
  loginUrl: OptionalLoginUrlSchema.nullable()
    .optional()
    .transform((val) => val ?? ''),
  environment: EnvironmentSchema,
  groupKey: z.string().max(100).optional(),
  isInternal: z.boolean().optional().default(false),
})

/** Validation schema for partially updating an existing website, including archive status. */
export const UpdateWebsiteSchema = CreateWebsiteSchema.omit({ loginUrl: true })
  .partial()
  .extend({
    loginUrl: OptionalLoginUrlSchema.nullable()
      .optional()
      .transform((val) => (val === null ? '' : val)),
    status: z.enum(['active', 'archived']).optional(),
  })

/**
 * Validation schema for creating a testing task.
 * Ensures at least one goal source (`prompt`, `instruction`, or `autonomousConfig.goal`) has >= 5 trimmed characters.
 */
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

/**
 * Normalizes a human-readable role name into a safe, lowercase slug used for secret references (e.g., `secret:<slug>.username`).
 *
 * **Working:**
 * 1. Trims surrounding whitespace and lowercases `roleName`.
 * 2. Replaces contiguous non-alphanumeric characters (except `_` and `-`) with `-`.
 * 3. Strips leading or trailing hyphens, falling back to `'user'` if the resulting slug is empty.
 *
 * @param roleName - Raw role label (e.g., `"QA Lead"` or `"Dispatcher"`).
 * @returns Sanitized secret namespace key (e.g., `"qa-lead"` or `"user"`).
 */
export function secretKey(roleName: string): string {
  return (
    roleName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-|-$/g, '') || 'user'
  )
}

/** Masked API key metadata and daily usage counters for an AI provider key slot. */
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

/** Aggregated daily request and token quota metrics for Gemini API usage. */
export interface GeminiUsageSummary {
  dateKey: string
  totalRequests: number
  dailyRequestLimit: number
  totalTokens: number
  resetsAt: string
}

/** Public configuration and health summary of a configured AI provider (`ollama` or `gemini`). */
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

/** Available Gemini model list paired with the resolution source (`live`, `fallback`, or `unconfigured`). */
export interface GeminiModelsResponse {
  models: string[]
  source: 'live' | 'fallback' | 'unconfigured'
}

export * from './agent'
export * from './overview'
