import crypto from 'node:crypto'
import { Router } from 'express'
import { prisma } from '@testing-agent/db'
import { OllamaProvider } from '@testing-agent/ai'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { env } from '../../config/env'
import { AppError } from '../../utils/errors'
import {
  buildGeminiProviderFromRow,
  decodeStoredGeminiKeys,
  encodeStoredGeminiKeys,
  formatGeminiProviderSummary,
  setGeminiDailyLimit,
} from './geminiConfig'

export const providersRouter = Router()
providersRouter.use(requireAuth)

function parseOptionalHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed.replace(/\/+$/, '')
    }
  } catch {
    return undefined
  }
  return undefined
}

providersRouter.get('/', async (_req, res, next) => {
  try {
    const providers = await prisma.aiProvider.findMany()
    const items = await Promise.all(
      providers.map(async (p) => {
        if (p.kind === 'gemini') {
          return formatGeminiProviderSummary({ ...p, kind: 'gemini' })
        }
        return {
          id: p.id,
          kind: p.kind,
          baseUrl: p.baseUrl,
          defaultModel: p.defaultModel,
          hasApiKey: Boolean(p.apiKeyEncrypted),
          isDefault: p.isDefault,
          isEnabled: p.isEnabled,
          updatedAt: p.updatedAt.toISOString(),
        }
      })
    )
    res.json({ data: items })
  } catch (err) {
    next(err)
  }
})

providersRouter.put('/:kind', requireRole('admin'), async (req, res, next) => {
  try {
    const rawKind = req.params.kind
    if (rawKind !== 'ollama' && rawKind !== 'gemini') {
      throw new AppError(400, 'VALIDATION_ERROR', 'Unsupported provider kind')
    }
    const kind = rawKind

    const {
      baseUrl,
      defaultModel,
      apiKey,
      mainKey,
      addBackupKeys,
      removeKeyIds,
      promoteKeyId,
      dailyRequestLimit,
      isDefault,
      isEnabled,
    } = req.body ?? {}

    if (isDefault) {
      await prisma.aiProvider.updateMany({ data: { isDefault: false } })
    }

    if (kind === 'gemini') {
      const existing = await prisma.aiProvider.findUnique({ where: { kind: 'gemini' } })
      let keys = decodeStoredGeminiKeys(existing?.apiKeyEncrypted)
      const hasKeyMutations =
        mainKey !== undefined ||
        apiKey !== undefined ||
        Array.isArray(addBackupKeys) ||
        Array.isArray(removeKeyIds) ||
        typeof promoteKeyId === 'string'

      if (Array.isArray(removeKeyIds) && removeKeyIds.length > 0) {
        const removeSet = new Set(removeKeyIds.map((id: unknown) => String(id)))
        keys = keys.filter((k) => !removeSet.has(k.id))
      }

      const incomingMain =
        typeof mainKey === 'string'
          ? mainKey.trim()
          : typeof apiKey === 'string'
            ? apiKey.trim()
            : ''
      if (incomingMain) {
        const dupIdx = keys.findIndex((k, idx) => idx > 0 && k.key === incomingMain)
        if (dupIdx !== -1) {
          throw new AppError(400, 'DUPLICATE_API_KEY', 'This API key is already saved as a backup key')
        }
        if (keys.length === 0) {
          keys.push({ id: crypto.randomUUID(), key: incomingMain, addedAt: new Date().toISOString() })
        } else if (keys[0].key !== incomingMain) {
          keys[0] = { id: crypto.randomUUID(), key: incomingMain, addedAt: new Date().toISOString() }
        }
      }

      if (Array.isArray(addBackupKeys)) {
        for (const rawBackup of addBackupKeys) {
          if (typeof rawBackup !== 'string') continue
          const trimmed = rawBackup.trim()
          if (!trimmed) continue
          if (keys.some((k) => k.key === trimmed)) {
            throw new AppError(400, 'DUPLICATE_API_KEY', 'Duplicate API key cannot be added')
          }
          keys.push({ id: crypto.randomUUID(), key: trimmed, addedAt: new Date().toISOString() })
        }
      }

      if (typeof promoteKeyId === 'string' && promoteKeyId) {
        const idx = keys.findIndex((k) => k.id === promoteKeyId)
        if (idx > 0) {
          const [promoted] = keys.splice(idx, 1)
          keys.unshift(promoted)
        }
      }

      if (typeof dailyRequestLimit === 'number' && Number.isFinite(dailyRequestLimit) && dailyRequestLimit > 0) {
        await setGeminiDailyLimit(dailyRequestLimit)
      }

      const nextEncrypted = hasKeyMutations ? encodeStoredGeminiKeys(keys) : existing?.apiKeyEncrypted ?? null
      const nextDefaultModel =
        typeof defaultModel === 'string' && defaultModel.trim()
          ? defaultModel.trim()
          : existing?.defaultModel || env.GEMINI_DEFAULT_MODEL

      const updated = await prisma.aiProvider.upsert({
        where: { kind: 'gemini' },
        update: {
          ...(defaultModel !== undefined ? { defaultModel: nextDefaultModel } : {}),
          ...(hasKeyMutations ? { apiKeyEncrypted: nextEncrypted } : {}),
          ...(isDefault !== undefined ? { isDefault: Boolean(isDefault) } : {}),
          ...(isEnabled !== undefined ? { isEnabled: Boolean(isEnabled) } : {}),
        },
        create: {
          kind: 'gemini',
          defaultModel: nextDefaultModel,
          apiKeyEncrypted: nextEncrypted,
          isDefault: Boolean(isDefault),
          isEnabled: isEnabled !== undefined ? Boolean(isEnabled) : true,
        },
      })

      await prisma.auditLog
        .create({
          data: {
            userId: req.user!.sub,
            actorName: req.user!.name,
            actorRole: req.user!.role,
            action: 'provider.updated',
            entityType: 'ai_provider',
            entityId: 'gemini',
            after: {
              defaultModel: updated.defaultModel,
              isDefault: updated.isDefault,
              isEnabled: updated.isEnabled,
              keyCount: keys.length,
            },
          },
        })
        .catch(() => {})

      return res.json({ data: await formatGeminiProviderSummary({ ...updated, kind: 'gemini' }) })
    }

    const existingOllama = await prisma.aiProvider.findUnique({ where: { kind: 'ollama' } })
    const nextBaseUrl =
      baseUrl !== undefined ? parseOptionalHttpUrl(baseUrl) || String(baseUrl).trim() : existingOllama?.baseUrl || env.OLLAMA_BASE_URL
    const nextModel =
      typeof defaultModel === 'string' && defaultModel.trim()
        ? defaultModel.trim()
        : existingOllama?.defaultModel || env.OLLAMA_DEFAULT_MODEL

    const updated = await prisma.aiProvider.upsert({
      where: { kind: 'ollama' },
      update: {
        ...(baseUrl !== undefined ? { baseUrl: nextBaseUrl } : {}),
        ...(defaultModel !== undefined ? { defaultModel: nextModel } : {}),
        ...(isDefault !== undefined ? { isDefault: Boolean(isDefault) } : {}),
        ...(isEnabled !== undefined ? { isEnabled: Boolean(isEnabled) } : {}),
      },
      create: {
        kind: 'ollama',
        baseUrl: nextBaseUrl,
        defaultModel: nextModel,
        isDefault: Boolean(isDefault),
        isEnabled: isEnabled !== undefined ? Boolean(isEnabled) : true,
      },
    })

    await prisma.auditLog
      .create({
        data: {
          userId: req.user!.sub,
          actorName: req.user!.name,
          actorRole: req.user!.role,
          action: 'provider.updated',
          entityType: 'ai_provider',
          entityId: 'ollama',
          after: {
            baseUrl: updated.baseUrl,
            defaultModel: updated.defaultModel,
            isDefault: updated.isDefault,
            isEnabled: updated.isEnabled,
          },
        },
      })
      .catch(() => {})

    res.json({
      data: {
        id: updated.id,
        kind: updated.kind,
        baseUrl: updated.baseUrl,
        defaultModel: updated.defaultModel,
        hasApiKey: Boolean(updated.apiKeyEncrypted),
        isDefault: updated.isDefault,
        isEnabled: updated.isEnabled,
        updatedAt: updated.updatedAt.toISOString(),
      },
    })
  } catch (err) {
    next(err)
  }
})

providersRouter.post('/:kind/test', requireRole('admin'), async (req, res, next) => {
  try {
    const kind = req.params.kind as 'ollama' | 'gemini'
    const row = await prisma.aiProvider.findUnique({ where: { kind } })
    if (kind === 'ollama') {
      const overrideUrl = parseOptionalHttpUrl(req.body?.baseUrl)
      const provider = new OllamaProvider(
        overrideUrl || row?.baseUrl || env.OLLAMA_BASE_URL,
        row?.defaultModel || env.OLLAMA_DEFAULT_MODEL
      )
      return res.json({ data: await provider.health() })
    }
    const provider = buildGeminiProviderFromRow(row)
    return res.json({ data: await provider.health() })
  } catch (err) {
    next(err)
  }
})

providersRouter.get('/ollama/models', async (req, res) => {
  try {
    const row = await prisma.aiProvider.findUnique({ where: { kind: 'ollama' } })
    const overrideUrl = parseOptionalHttpUrl(req.query.baseUrl)
    const provider = new OllamaProvider(
      overrideUrl || row?.baseUrl || env.OLLAMA_BASE_URL,
      row?.defaultModel || env.OLLAMA_DEFAULT_MODEL
    )
    res.json({ data: await provider.listModels() })
  } catch {
    res.json({ data: [] })
  }
})

providersRouter.get('/gemini/models', async (_req, res) => {
  try {
    const row = await prisma.aiProvider.findUnique({ where: { kind: 'gemini' } })
    const provider = buildGeminiProviderFromRow(row)
    const result = await provider.listModelsDetailed()
    if (result.source === 'unconfigured') {
      return res.json({ data: { models: [], source: 'unconfigured' } })
    }
    res.json({ data: result })
  } catch {
    res.json({ data: { models: [], source: 'fallback' } })
  }
})

providersRouter.get('/usage', requireRole('admin'), async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 3600_000)
    const rows = await prisma.run.findMany({
      where: { startedAt: { gte: since }, mode: 'autonomous' },
      select: {
        status: true,
        durationMs: true,
        budgetState: true,
        task: { select: { providerKind: true, model: true } },
      },
    })

    const grouped = new Map<string, { providerKind: string; model: string; calls: number; totalTokens: number; errors: number; latencySum: number; latencyCount: number }>()
    for (const r of rows) {
      const { providerKind, model } = r.task
      const key = `${providerKind}::${model || ''}`
      const cur = grouped.get(key) ?? {
        providerKind,
        model: model || '',
        calls: 0,
        totalTokens: 0,
        errors: 0,
        latencySum: 0,
        latencyCount: 0,
      }
      cur.calls += 1
      const budgetState = r.budgetState as Record<string, unknown> | null
      cur.totalTokens += Number(budgetState?.tokensUsed || 0)
      if (r.status === 'failed' || r.status === 'error') cur.errors += 1
      if (r.durationMs) {
        cur.latencySum += r.durationMs
        cur.latencyCount += 1
      }
      grouped.set(key, cur)
    }

    res.json({
      data: Array.from(grouped.values()).map((g) => ({
        providerKind: g.providerKind,
        model: g.model,
        calls: g.calls,
        totalTokens: g.totalTokens,
        errors: g.errors,
        avgLatencyMs: g.latencyCount ? Math.round(g.latencySum / g.latencyCount) : 0,
      })),
    })
  } catch (err) {
    next(err)
  }
})
