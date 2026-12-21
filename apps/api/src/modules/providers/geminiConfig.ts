import crypto from 'node:crypto'
import { prisma } from '@testing-agent/db'
import { GeminiProvider, type GeminiUsageEvent } from '@testing-agent/ai'
import type { AiProviderSummary, GeminiUsageSummary, ProviderKeySummary } from '@testing-agent/shared'
import { env } from '../../config/env'
import { decryptSecret, encryptSecret } from '../../utils/crypto'
import { logger } from '../../utils/logger'

export interface StoredGeminiKey {
  id: string
  key: string
  addedAt: string
}

interface KeyUsageBucket {
  requests: number
  tokens: number
  rateLimited?: boolean
  lastError?: string
  lastUsedAt?: string
}

interface DailyUsageStore {
  dateKey: string
  dailyRequestLimit: number
  totalRequests: number
  totalTokens: number
  keys: Record<string, KeyUsageBucket>
}

const USAGE_SETTING_KEY = '__internal_gemini_usage'
const DEFAULT_DAILY_REQUEST_LIMIT = 2000

let cachedUsage: DailyUsageStore | null = null
let usageQueue: Promise<unknown> = Promise.resolve()

function getLocalDateKey(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function getNextMidnightIso(now = new Date()): string {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0)
  return next.toISOString()
}

function createEmptyStore(dailyRequestLimit = DEFAULT_DAILY_REQUEST_LIMIT, dateKey = getLocalDateKey()): DailyUsageStore {
  return {
    dateKey,
    dailyRequestLimit,
    totalRequests: 0,
    totalTokens: 0,
    keys: {},
  }
}

function normalizeStore(raw: unknown): DailyUsageStore {
  const today = getLocalDateKey()
  if (!raw || typeof raw !== 'object') {
    return createEmptyStore(DEFAULT_DAILY_REQUEST_LIMIT, today)
  }
  const obj = raw as Record<string, unknown>
  const limit =
    typeof obj.dailyRequestLimit === 'number' && obj.dailyRequestLimit > 0
      ? Math.round(obj.dailyRequestLimit)
      : DEFAULT_DAILY_REQUEST_LIMIT
  if (obj.dateKey !== today) {
    return createEmptyStore(limit, today)
  }
  const rawKeys = obj.keys && typeof obj.keys === 'object' ? (obj.keys as Record<string, any>) : {}
  const keys: Record<string, KeyUsageBucket> = {}
  for (const [k, v] of Object.entries(rawKeys)) {
    if (!v || typeof v !== 'object') continue
    keys[k] = {
      requests: Number(v.requests || 0),
      tokens: Number(v.tokens || 0),
      ...(v.rateLimited ? { rateLimited: true } : {}),
      ...(typeof v.lastError === 'string' && v.lastError ? { lastError: v.lastError } : {}),
      ...(typeof v.lastUsedAt === 'string' && v.lastUsedAt ? { lastUsedAt: v.lastUsedAt } : {}),
    }
  }
  return {
    dateKey: today,
    dailyRequestLimit: limit,
    totalRequests: Number(obj.totalRequests || 0),
    totalTokens: Number(obj.totalTokens || 0),
    keys,
  }
}

async function loadUsageStore(): Promise<DailyUsageStore> {
  const today = getLocalDateKey()
  if (cachedUsage && cachedUsage.dateKey === today) {
    return cachedUsage
  }
  const row = await prisma.workspaceSetting.findUnique({ where: { key: USAGE_SETTING_KEY } })
  const normalized = normalizeStore(row?.value)
  if (!row || (row.value as any)?.dateKey !== today) {
    await prisma.workspaceSetting.upsert({
      where: { key: USAGE_SETTING_KEY },
      update: { value: normalized as any },
      create: { key: USAGE_SETTING_KEY, value: normalized as any },
    })
  }
  cachedUsage = normalized
  return normalized
}

async function persistUsageStore(store: DailyUsageStore): Promise<void> {
  cachedUsage = store
  await prisma.workspaceSetting.upsert({
    where: { key: USAGE_SETTING_KEY },
    update: { value: store as any },
    create: { key: USAGE_SETTING_KEY, value: store as any },
  })
}

function enqueueUsageWork<T>(fn: () => Promise<T>): Promise<T> {
  const next = usageQueue.then(fn, fn)
  usageQueue = next.catch(() => {})
  return next
}

export async function recordGeminiUsage(ev: GeminiUsageEvent): Promise<void> {
  await enqueueUsageWork(async () => {
    const store = await loadUsageStore()
    const tokens = Math.max(0, Number(ev.tokensIn || 0) + Number(ev.tokensOut || 0))
    const requests = Math.max(0, Number(ev.requests || 0))
    store.totalRequests += requests
    store.totalTokens += tokens

    const bucket = store.keys[ev.keyId] ?? { requests: 0, tokens: 0 }
    bucket.requests += requests
    bucket.tokens += tokens
    bucket.lastUsedAt = new Date().toISOString()
    if (ev.status === 'rate_limit') {
      bucket.rateLimited = true
      if (ev.errorMessage) bucket.lastError = ev.errorMessage.slice(0, 140)
    } else if (ev.status === 'auth_error') {
      if (ev.errorMessage) bucket.lastError = ev.errorMessage.slice(0, 140)
    } else if (ev.status === 'ok') {
      delete bucket.rateLimited
      delete bucket.lastError
    }
    store.keys[ev.keyId] = bucket

    await persistUsageStore(store)
  })
}

export async function setGeminiDailyLimit(limit: number): Promise<void> {
  const cleanLimit = Math.max(1, Math.round(limit))
  await enqueueUsageWork(async () => {
    const store = await loadUsageStore()
    store.dailyRequestLimit = cleanLimit
    await persistUsageStore(store)
  })
}

export async function getGeminiUsageToday(): Promise<GeminiUsageSummary & { byKey: Record<string, KeyUsageBucket> }> {
  return enqueueUsageWork(async () => {
    const store = await loadUsageStore()
    return {
      dateKey: store.dateKey,
      totalRequests: store.totalRequests,
      dailyRequestLimit: store.dailyRequestLimit,
      totalTokens: store.totalTokens,
      resetsAt: getNextMidnightIso(),
      byKey: store.keys,
    }
  })
}

export function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`
  }
  if (trimmed.length >= 6) {
    return `${trimmed.slice(0, 2)}••••••${trimmed.slice(-2)}`
  }
  return '••••••••'
}

export function decodeStoredGeminiKeys(apiKeyEncrypted?: string | null): StoredGeminiKey[] {
  if (!apiKeyEncrypted) return []
  try {
    const raw = decryptSecret(apiKeyEncrypted)
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed?.keys)) {
        return parsed.keys
          .filter((k: any) => k && typeof k.key === 'string' && k.key.trim().length > 0)
          .map((k: any, idx: number) => ({
            id: typeof k.id === 'string' && k.id ? k.id : idx === 0 ? 'main' : crypto.randomUUID(),
            key: k.key.trim(),
            addedAt: typeof k.addedAt === 'string' && k.addedAt ? k.addedAt : new Date().toISOString(),
          }))
      }
      return []
    }
    return [{ id: 'main', key: trimmed, addedAt: new Date(0).toISOString() }]
  } catch (err) {
    logger.warn({ err }, 'Failed to decrypt stored Gemini API keys')
    return []
  }
}

export function encodeStoredGeminiKeys(keys: StoredGeminiKey[]): string | null {
  const cleaned = keys
    .map((k) => ({
      id: k.id || crypto.randomUUID(),
      key: k.key.trim(),
      addedAt: k.addedAt || new Date().toISOString(),
    }))
    .filter((k) => Boolean(k.key))
  if (cleaned.length === 0) return null
  return encryptSecret(JSON.stringify({ version: 2, keys: cleaned }))
}

export function resolveEffectiveGeminiKeys(row?: { apiKeyEncrypted?: string | null } | null): {
  keys: StoredGeminiKey[]
  isEnvFallback: boolean
} {
  const dbKeys = decodeStoredGeminiKeys(row?.apiKeyEncrypted)
  if (dbKeys.length > 0) {
    return { keys: dbKeys, isEnvFallback: false }
  }
  const envKey = env.GEMINI_API_KEY?.trim()
  if (envKey) {
    return {
      keys: [{ id: 'env', key: envKey, addedAt: new Date(0).toISOString() }],
      isEnvFallback: true,
    }
  }
  return { keys: [], isEnvFallback: false }
}

export function buildGeminiProviderFromRow(
  row?: { apiKeyEncrypted?: string | null; defaultModel?: string | null } | null,
  modelOverride?: string
): GeminiProvider {
  const { keys } = resolveEffectiveGeminiKeys(row)
  return new GeminiProvider(
    keys.map((k) => ({ id: k.id, key: k.key })),
    modelOverride || row?.defaultModel || env.GEMINI_DEFAULT_MODEL,
    {
      onUsage: (ev) => recordGeminiUsage(ev),
    }
  )
}

export async function formatGeminiProviderSummary(row: {
  id: string
  kind: 'gemini'
  baseUrl: string | null
  defaultModel: string
  apiKeyEncrypted: string | null
  isDefault: boolean
  isEnabled: boolean
  updatedAt: Date
}): Promise<AiProviderSummary> {
  const dbKeys = decodeStoredGeminiKeys(row.apiKeyEncrypted)
  const usage = await getGeminiUsageToday()
  const keys: ProviderKeySummary[] = dbKeys.map((entry, idx) => {
    const bucket = usage.byKey[entry.id]
    return {
      id: entry.id,
      role: idx === 0 ? 'main' : 'backup',
      maskedKey: maskApiKey(entry.key),
      addedAt: entry.addedAt,
      usedToday: bucket?.requests ?? 0,
      tokensToday: bucket?.tokens ?? 0,
      ...(bucket?.rateLimited ? { rateLimitedToday: true } : {}),
      ...(bucket?.lastError ? { lastError: bucket.lastError } : {}),
    }
  })

  return {
    id: row.id,
    kind: 'gemini',
    baseUrl: row.baseUrl,
    defaultModel: row.defaultModel,
    hasApiKey: dbKeys.length > 0,
    hasEnvFallback: Boolean(env.GEMINI_API_KEY?.trim()),
    isDefault: row.isDefault,
    isEnabled: row.isEnabled,
    updatedAt: row.updatedAt.toISOString(),
    keys,
    usage: {
      dateKey: usage.dateKey,
      totalRequests: usage.totalRequests,
      dailyRequestLimit: usage.dailyRequestLimit,
      totalTokens: usage.totalTokens,
      resetsAt: usage.resetsAt,
    },
  }
}
