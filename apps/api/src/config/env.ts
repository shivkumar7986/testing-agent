// Loads and validates API environment variables from the workspace .env file.
// Exports the parsed `env` configuration object.
import path from 'node:path'
import dotenv from 'dotenv'
import { z } from 'zod'

dotenv.config({ path: path.resolve(__dirname, '../../../../.env') })

// --- Schema & Exports ---

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url().startsWith('mysql://'),
  REDIS_URL: z.string().optional(),
  WEB_ORIGIN: z.string().url().default('http://localhost:3071'),
  ALLOWED_ORIGINS: z.string().optional(),
  JWT_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32).optional(),
  JWT_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(168),
  ENCRYPTION_KEY: z.string().length(64),
  OLLAMA_BASE_URL: z.string().url().default('http://127.0.0.1:11434'),
  OLLAMA_DEFAULT_MODEL: z.string().default('qwen2.5:14b'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_DEFAULT_MODEL: z.string().default('gemini-3.8-flash'),
  RUN_TIMEOUT_MS: z.coerce.number().default(600_000),
  STEP_TIMEOUT_MS: z.coerce.number().default(30_000),
  RETENTION_DAYS: z.coerce.number().default(90),
})

export const env = envSchema.parse(process.env)
