import { Router } from 'express'
import { prisma } from '@testing-agent/db'
import { OllamaProvider, GeminiProvider } from '@testing-agent/ai'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { decryptSecret, encryptSecret } from '../../utils/crypto'
import { env } from '../../config/env'

export const providersRouter = Router()
providersRouter.use(requireAuth)

providersRouter.get('/', async (_req, res, next) => {
  try {
    const providers = await prisma.aiProvider.findMany()
    res.json({
      data: providers.map((p) => ({
        id: p.id,
        kind: p.kind,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        hasApiKey: Boolean(p.apiKeyEncrypted),
        isDefault: p.isDefault,
        isEnabled: p.isEnabled,
        updatedAt: p.updatedAt,
      })),
    })
  } catch (err) {
    next(err)
  }
})

providersRouter.put('/:kind', requireRole('admin'), async (req, res, next) => {
  try {
    const kind = req.params.kind as 'ollama' | 'gemini'
    const { baseUrl, defaultModel, apiKey, isDefault, isEnabled } = req.body

    if (isDefault) {
      await prisma.aiProvider.updateMany({ data: { isDefault: false } })
    }

    const updated = await prisma.aiProvider.update({
      where: { kind },
      data: {
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(defaultModel !== undefined ? { defaultModel } : {}),
        ...(apiKey ? { apiKeyEncrypted: encryptSecret(apiKey) } : {}),
        ...(isDefault !== undefined ? { isDefault } : {}),
        ...(isEnabled !== undefined ? { isEnabled } : {}),
      },
    })
    res.json({ data: { ...updated, apiKeyEncrypted: undefined, hasApiKey: Boolean(updated.apiKeyEncrypted) } })
  } catch (err) {
    next(err)
  }
})

providersRouter.post('/:kind/test', requireRole('admin'), async (req, res, next) => {
  try {
    const kind = req.params.kind as 'ollama' | 'gemini'
    const row = await prisma.aiProvider.findUnique({ where: { kind } })
    if (kind === 'ollama') {
      const provider = new OllamaProvider(row?.baseUrl || env.OLLAMA_BASE_URL, row?.defaultModel || env.OLLAMA_DEFAULT_MODEL)
      return res.json({ data: await provider.health() })
    }
    const apiKey = row?.apiKeyEncrypted ? decryptSecret(row.apiKeyEncrypted) : env.GEMINI_API_KEY || ''
    const provider = new GeminiProvider(apiKey, row?.defaultModel || env.GEMINI_DEFAULT_MODEL)
    return res.json({ data: await provider.health() })
  } catch (err) {
    next(err)
  }
})

providersRouter.get('/ollama/models', async (_req, res) => {
  try {
    const row = await prisma.aiProvider.findUnique({ where: { kind: 'ollama' } })
    const provider = new OllamaProvider(row?.baseUrl || env.OLLAMA_BASE_URL, row?.defaultModel || env.OLLAMA_DEFAULT_MODEL)
    res.json({ data: await provider.listModels() })
  } catch {
    res.json({ data: [] })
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
