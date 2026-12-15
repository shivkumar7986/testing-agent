// Provider layer (`OllamaProvider`, `GeminiProvider`), model routing, retries, and structured JSON generation.
// Edit this file when updating Gemini/Ollama HTTP calls, fallback models, API-key rotation, or Zod repair retries.

import {
  type ModelRoutingConfig,
  type ProviderKind,
  type TokenCallEntry,
  type TokenStage,
} from '@testing-agent/shared'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'

// --- Types & Errors ---

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatOptions {
  model?: string
  signal?: AbortSignal
  jsonSchema?: Record<string, unknown>
  images?: { mimeType: 'image/jpeg'; base64: string }[]
  temperature?: number
  // Optional stage label and callback for per-run token usage tracking
  stage?: TokenStage
  onUsage?: (entry: TokenCallEntry) => void
}

export interface ChatResponse {
  text: string
  raw: unknown
  model: string
  tokensIn?: number
  tokensOut?: number
  cachedTokens?: number
}

export interface LLMCapabilities {
  vision: boolean
  structuredOutput: 'native' | 'json_mode'
  maxContextTokens: number
}

export interface StructuredRequest<T> {
  purpose: 'scope' | 'step' | 'summary'
  system: string
  messages: { role: 'user' | 'assistant'; content: string }[]
  schema: z.ZodType<T>
  wireSchema?: z.ZodTypeAny
  images?: { mimeType: 'image/jpeg'; base64: string }[]
  temperature?: number
  maxOutputTokens?: number
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
  // Optional stage label and per-call usage callback forwarded to provider.chat
  stage?: TokenStage
  onUsage?: (entry: TokenCallEntry) => void
}

/** Picks the target model from routing overrides (vision > purpose > explicit fallback). */
export function resolveModel(
  routing: ModelRoutingConfig | undefined,
  purpose: 'scope' | 'step' | 'summary',
  hasImages: boolean,
  fallbackModel?: string
): string | undefined {
  if (hasImages && routing?.vision) return routing.vision
  if (routing?.[purpose]) return routing[purpose]
  return fallbackModel
}

export interface StructuredResult<T> {
  data: T
  usage: { inputTokens: number; outputTokens: number }
}

export interface LLMProvider {
  readonly kind: ProviderKind
  readonly capabilities: LLMCapabilities
  chat(messages: ChatMsg[], opts?: ChatOptions | string): Promise<ChatResponse>
  generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>>
  health(): Promise<{ ok: boolean; latencyMs: number; detail?: string }>
  listModels(): Promise<string[]>
}

// --- Helpers ---

/** Extracts and parses a JSON object from raw LLM text, tolerating markdown fences or surrounding prose. */
export function extractJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  try {
    return JSON.parse(trimmed)
  } catch {
    // Fallback: slice from the first '{' to the last '}' when the model adds prose around JSON
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1))
    throw new SyntaxError('No JSON object found in model output')
  }
}

export type GenerationErrorCode =
  | 'SCHEMA_REPAIR_EXHAUSTED'
  | 'PROVIDER_AUTH'
  | 'PROVIDER_RATE_LIMIT'
  | 'PROVIDER_BAD_REQUEST'
  | 'PROVIDER_BLOCKED'
  | 'OUTPUT_TRUNCATED'
  | 'TIMEOUT'
  | 'PROVIDER_ERROR'

/** Typed error for provider HTTP failures, safety blocks, truncation, or exhausted JSON repair. */
export class GenerationError extends Error {
  readonly code: GenerationErrorCode

  constructor(code: GenerationErrorCode, message: string) {
    super(message)
    this.name = 'GenerationError'
    this.code = code
  }
}

/** Extracts a retry cooldown (5s–35s, default 16s) from upstream rate-limit error messages. */
function parseRateLimitDelayMs(msg: string): number {
  const m = msg.match(/retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*s/i) || msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i)
  if (m) {
    return Math.min(35_000, Math.max(5_000, Math.ceil(Number(m[1]) * 1000) + 1000))
  }
  return 16_000
}

/** Runs an async call with abort-aware retries for transient errors marked `retryable: true`. */
async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal, maxRetries = 3): Promise<T> {
  let attempt = 0
  while (true) {
    signal?.throwIfAborted()
    try {
      return await fn()
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err
      const retryable = err?.retryable === true
      if (!retryable || attempt >= maxRetries) throw err
      // Use provider-suggested cooldown on rate limits; otherwise capped exponential backoff with jitter
      const delayMs =
        err?.code === 'PROVIDER_RATE_LIMIT'
          ? parseRateLimitDelayMs(String(err?.message || ''))
          : Math.min(8000, 1000 * 2 ** attempt + Math.floor(Math.random() * 400))
      attempt++
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
        const onAbort = () => {
          clearTimeout(t)
          reject(new DOMException('Aborted', 'AbortError'))
        }
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, delayMs)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }
}

/** Normalizes shorthand string model arguments into a `ChatOptions` object. */
function normalizeChatOpts(opts?: ChatOptions | string): ChatOptions {
  return typeof opts === 'string' ? { model: opts } : (opts ?? {})
}

// --- Ollama Provider ---

/** Local/self-hosted Ollama provider backed by `/api/chat` and `/api/tags`. */
export class OllamaProvider implements LLMProvider {
  readonly kind: ProviderKind = 'ollama'
  readonly capabilities: LLMCapabilities = {
    vision: Boolean(process.env.OLLAMA_VISION_MODEL),
    structuredOutput: 'json_mode',
    maxContextTokens: Number(process.env.OLLAMA_NUM_CTX) || 8192,
  }
  private baseUrl: string
  private defaultModel: string

  constructor(baseUrl: string, defaultModel: string) {
    this.baseUrl = baseUrl
    this.defaultModel = defaultModel
  }

  /** Runs schema-validated structured JSON generation with single-turn repair. */
  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    return runStructuredGeneration(this, req)
  }

  /** Sends a non-streaming JSON chat request to Ollama's `/api/chat` endpoint with retries. */
  async chat(messages: ChatMsg[], optsOrModel?: ChatOptions | string): Promise<ChatResponse> {
    const opts = normalizeChatOpts(optsOrModel)
    const model = (opts.model || this.defaultModel).replace(/^ollama\//, '')
    const timeoutMs = Number(process.env.LLM_TIMEOUT_MS) || 120_000
    const numCtx = Number(process.env.OLLAMA_NUM_CTX) || 8192

    return withRetry(async () => {
      const sig = opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs)

      const ollamaMessages = messages.map((m, idx) => {
        const isLastUser = m.role === 'user' && idx === messages.length - 1
        if (isLastUser && this.capabilities.vision && opts.images?.length) {
          return { role: m.role, content: m.content, images: opts.images.map((i) => i.base64) }
        }
        return { role: m.role, content: m.content }
      })

      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          messages: ollamaMessages,
          format: opts.jsonSchema ?? 'json',
          keep_alive: '10m',
          options: {
            temperature: opts.temperature ?? 0.2,
            num_ctx: numCtx,
          },
        }),
        signal: sig,
      }).catch((err: any) => {
        if (err?.name === 'AbortError') throw err
        throw Object.assign(new Error(`Ollama connection error: ${err?.message}`), { retryable: true })
      })

      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        const err = new GenerationError(
          res.status === 404 ? 'PROVIDER_BAD_REQUEST' : 'PROVIDER_ERROR',
          `Ollama HTTP ${res.status}${detail ? `: ${detail}` : ''}`
        )
        throw Object.assign(err, { retryable: res.status >= 500 })
      }
      const data: any = await res.json()
      if (data?.error) {
        throw new GenerationError('PROVIDER_ERROR', `Ollama error: ${data.error}`)
      }
      return {
        text: String(data?.message?.content ?? ''),
        raw: data,
        model,
        tokensIn: data?.prompt_eval_count,
        tokensOut: data?.eval_count,
      }
    }, opts.signal)
  }

  /** Probes Ollama reachability via `GET /api/tags` with a 5s timeout. */
  async health() {
    const start = Date.now()
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) })
      return { ok: res.ok, latencyMs: Date.now() - start, detail: res.ok ? 'Connected' : `HTTP ${res.status}` }
    } catch (err: any) {
      return { ok: false, latencyMs: Date.now() - start, detail: err?.message }
    }
  }

  /** Lists locally installed model tags from Ollama's `/api/tags` endpoint. */
  async listModels(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return []
    const data: any = await res.json()
    return (data?.models || []).map((m: any) => m.name)
  }
}

// --- Gemini Provider ---

export interface GeminiKeyEntry {
  id: string
  key: string
}

export interface GeminiUsageEvent {
  keyId: string
  requests: number
  tokensIn: number
  tokensOut: number
  model: string
  status: 'ok' | 'rate_limit' | 'auth_error' | 'error'
  errorMessage?: string
}

export interface GeminiProviderOptions {
  onUsage?: (ev: GeminiUsageEvent) => void | Promise<void>
}

export interface GeminiModelsResult {
  models: string[]
  source: 'live' | 'fallback' | 'unconfigured'
}

// Static model catalog used when no API keys are set or live `/v1beta/models` lookup fails
const GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-flash-latest',
  'gemini-3.1-pro-preview',
  'gemini-pro-latest',
]

/** Filters a Gemini `/v1beta/models` entry to general-purpose `gemini-*` chat models. */
function isSupportedGeminiChatModel(m: any): string | null {
  const methods = m?.supportedGenerationMethods
  if (!Array.isArray(methods) || !methods.includes('generateContent')) return null
  const name = String(m?.name || '').replace(/^models\//, '')
  if (!name.startsWith('gemini-')) return null
  if (/-(?:tts|image|audio|embedding|robotics)|native-audio|computer-use/i.test(name)) return null
  return name
}

/** Google Gemini provider with native JSON Schema output, vision, key rotation, and usage telemetry. */
export class GeminiProvider implements LLMProvider {
  readonly kind: ProviderKind = 'gemini'
  readonly capabilities: LLMCapabilities = {
    vision: true,
    structuredOutput: 'native',
    maxContextTokens: 128_000,
  }
  private keys: GeminiKeyEntry[]
  private defaultModel: string
  private onUsage?: GeminiProviderOptions['onUsage']
  private cooldownUntil = new Map<string, number>()
  private disabledKeys = new Set<string>()

  constructor(
    apiKeyOrKeys: string | GeminiKeyEntry[],
    defaultModel: string,
    opts?: GeminiProviderOptions
  ) {
    if (typeof apiKeyOrKeys === 'string') {
      const trimmed = apiKeyOrKeys.trim()
      this.keys = trimmed ? [{ id: 'main', key: trimmed }] : []
    } else {
      this.keys = (apiKeyOrKeys || [])
        .map((k) => ({ id: k.id, key: k.key.trim() }))
        .filter((k) => Boolean(k.key))
    }
    this.defaultModel = defaultModel
    this.onUsage = opts?.onUsage
  }

  /** Dispatches provider-level usage events without ever failing generation. */
  private emitUsage(ev: GeminiUsageEvent) {
    if (!this.onUsage) return
    try {
      const p = this.onUsage(ev)
      if (p && typeof (p as Promise<void>).catch === 'function') {
        ;(p as Promise<void>).catch(() => {})
      }
    } catch {
      // Never fail generation due to telemetry hook
    }
  }

  /** Orders enabled API keys with immediately ready keys first, then earliest cooldown expiry. */
  private getOrderedCandidateKeys(): GeminiKeyEntry[] {
    const now = Date.now()
    const enabled = this.keys.filter((k) => !this.disabledKeys.has(k.id))
    const ready = enabled.filter((k) => (this.cooldownUntil.get(k.id) ?? 0) <= now)
    if (ready.length > 0) return ready
    return [...enabled].sort(
      (a, b) => (this.cooldownUntil.get(a.id) ?? 0) - (this.cooldownUntil.get(b.id) ?? 0)
    )
  }

  /** Runs schema-validated structured JSON generation with single-turn repair. */
  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    return runStructuredGeneration(this, req)
  }

  /** Calls Gemini `generateContent` with native JSON output, optional screenshots, key failover, and retries. */
  async chat(messages: ChatMsg[], optsOrModel?: ChatOptions | string): Promise<ChatResponse> {
    if (this.keys.length === 0) throw new GenerationError('PROVIDER_AUTH', 'Gemini API key not configured')
    const opts = normalizeChatOpts(optsOrModel)
    const model = (opts.model || this.defaultModel).replace(/^models\//, '')
    const timeoutMs = Number(process.env.LLM_TIMEOUT_MS) || 90_000

    const systemMsg = messages.find((m) => m.role === 'system')?.content
    const nonSystem = messages.filter((m) => m.role !== 'system')
    const contents = nonSystem.map((m, idx) => {
      const isLastUser = m.role === 'user' && idx === nonSystem.length - 1
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
        { text: m.content },
      ]
      // Attach inline screenshots only to the final user turn
      if (isLastUser && this.capabilities.vision && opts.images?.length) {
        for (const img of opts.images) {
          parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } })
        }
      }
      return { role: m.role === 'assistant' ? 'model' : 'user', parts }
    })

    const requestBody = JSON.stringify({
      ...(systemMsg ? { systemInstruction: { parts: [{ text: systemMsg }] } } : {}),
      contents,
      generationConfig: {
        temperature: opts.temperature ?? 0.2,
        maxOutputTokens: 16384,
        responseMimeType: 'application/json',
        ...(opts.jsonSchema ? { responseJsonSchema: opts.jsonSchema } : {}),
      },
    })

    return withRetry(
      async () => {
        const candidates = this.getOrderedCandidateKeys()
        if (candidates.length === 0) {
          throw new GenerationError('PROVIDER_AUTH', 'All configured Gemini API keys failed authentication')
        }

        let lastErr: any = null

        for (const keyEntry of candidates) {
          opts.signal?.throwIfAborted()
          const sig = opts.signal
            ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs)

          let res: Response
          try {
            res = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': keyEntry.key },
                body: requestBody,
                signal: sig,
              }
            )
          } catch (err: any) {
            if (err?.name === 'AbortError' || opts.signal?.aborted) throw err
            lastErr = Object.assign(new Error(`Gemini connection error: ${err?.message}`), { retryable: true })
            continue
          }

          if (!res.ok) {
            const rawDetail = await res.text().catch(() => '')
            let detailMsg = rawDetail.replace(/\s+/g, ' ').trim()
            try {
              const parsedErr = JSON.parse(rawDetail)
              if (parsedErr?.error?.message) detailMsg = String(parsedErr.error.message)
            } catch {
              /* keep flattened text */
            }
            const isInvalidKeyBadRequest =
              res.status === 400 && /api[\s_-]*key|api_key_invalid/i.test(detailMsg)
            const code: GenerationErrorCode =
              res.status === 401 || res.status === 403 || isInvalidKeyBadRequest
                ? 'PROVIDER_AUTH'
                : res.status === 429 || res.status === 503
                  ? 'PROVIDER_RATE_LIMIT'
                  : res.status === 400 || res.status === 404
                    ? 'PROVIDER_BAD_REQUEST'
                    : 'PROVIDER_ERROR'

            const err = new GenerationError(code, `Gemini HTTP ${res.status}${detailMsg ? `: ${detailMsg}` : ''}`)

            // Auth error: permanently disable this key slot and rotate to the next key
            if (code === 'PROVIDER_AUTH') {
              this.disabledKeys.add(keyEntry.id)
              this.emitUsage({
                keyId: keyEntry.id,
                requests: 1,
                tokensIn: 0,
                tokensOut: 0,
                model,
                status: 'auth_error',
                errorMessage: detailMsg.slice(0, 180),
              })
              lastErr = Object.assign(err, { retryable: false })
              continue
            }

            // Rate limit / 503: cool down this key slot and try the next candidate key
            if (code === 'PROVIDER_RATE_LIMIT') {
              this.cooldownUntil.set(keyEntry.id, Date.now() + parseRateLimitDelayMs(detailMsg))
              this.emitUsage({
                keyId: keyEntry.id,
                requests: 1,
                tokensIn: 0,
                tokensOut: 0,
                model,
                status: 'rate_limit',
                errorMessage: detailMsg.slice(0, 180),
              })
              lastErr = Object.assign(err, { retryable: true })
              continue
            }

            this.emitUsage({
              keyId: keyEntry.id,
              requests: 1,
              tokensIn: 0,
              tokensOut: 0,
              model,
              status: 'error',
              errorMessage: detailMsg.slice(0, 180),
            })

            if (res.status >= 500) {
              lastErr = Object.assign(err, { retryable: true })
              continue
            }

            throw Object.assign(err, { retryable: false })
          }

          const data: any = await res.json()
          // Include thinking tokens in output totals for accurate quota and per-run billing
          const tokensIn = Number(data?.usageMetadata?.promptTokenCount || 0)
          const tokensOut =
            Number(data?.usageMetadata?.candidatesTokenCount || 0) +
            Number(data?.usageMetadata?.thoughtsTokenCount || 0)
          const cachedTokens = Number(data?.usageMetadata?.cachedContentTokenCount || 0)

          // Forward per-call token usage without ever blocking or failing generation
          if (data?.usageMetadata && opts.onUsage) {
            try {
              opts.onUsage({
                stage: opts.stage ?? 'other',
                model,
                inputTokens: tokensIn,
                outputTokens: tokensOut,
                cachedTokens,
              })
            } catch {
              // Never fail an AI call due to usage telemetry
            }
          }

          this.emitUsage({
            keyId: keyEntry.id,
            requests: 1,
            tokensIn,
            tokensOut,
            model,
            status: 'ok',
          })

          if (data?.promptFeedback?.blockReason) {
            throw new GenerationError('PROVIDER_BLOCKED', `Gemini blocked prompt: ${data.promptFeedback.blockReason}`)
          }
          const candidate = data?.candidates?.[0]
          if (candidate?.finishReason === 'SAFETY') {
            throw new GenerationError('PROVIDER_BLOCKED', 'Gemini blocked response due to safety filters')
          }
          if (candidate?.finishReason === 'MAX_TOKENS') {
            throw new GenerationError('OUTPUT_TRUNCATED', 'Gemini response was truncated (MAX_TOKENS)')
          }

          // Exclude internal `thought` parts so reasoning text does not corrupt JSON output
          const parts: any[] = candidate?.content?.parts || []
          const text = parts
            .filter((p) => !p.thought && typeof p.text === 'string')
            .map((p) => p.text)
            .join('')

          return {
            text,
            raw: data,
            model,
            tokensIn,
            tokensOut,
            cachedTokens,
          }
        }

        throw lastErr || new GenerationError('PROVIDER_ERROR', 'All Gemini API keys failed')
      },
      opts.signal,
      2
    )
  }

  /** Checks all configured Gemini API keys in parallel via `GET /v1beta/models`. */
  async health() {
    const start = Date.now()
    if (this.keys.length === 0) return { ok: false, latencyMs: 0, detail: 'Missing API key' }
    const results = await Promise.all(
      this.keys.map(async (entry) => {
        try {
          const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models`, {
            headers: { 'x-goog-api-key': entry.key },
            signal: AbortSignal.timeout(5000),
          })
          return { ok: res.ok, detail: res.ok ? 'Connected' : `HTTP ${res.status}` }
        } catch (err: any) {
          return { ok: false, detail: err?.message || 'Connection error' }
        }
      })
    )
    const healthyCount = results.filter((r) => r.ok).length
    const latencyMs = Date.now() - start
    if (healthyCount > 0) {
      if (this.keys.length === 1) return { ok: true, latencyMs, detail: 'Connected' }
      const mainHealthy = results[0]?.ok
      return {
        ok: true,
        latencyMs,
        detail: mainHealthy
          ? `Connected (${healthyCount}/${this.keys.length} keys healthy)`
          : `Main key failed; backup active (${healthyCount}/${this.keys.length} keys healthy)`,
      }
    }
    return { ok: false, latencyMs, detail: results[0]?.detail || 'Connection failed' }
  }

  /** Lists available Gemini chat models, falling back to `GEMINI_FALLBACK_MODELS` if unconfigured or unreachable. */
  async listModelsDetailed(): Promise<GeminiModelsResult> {
    if (this.keys.length === 0) {
      return { models: GEMINI_FALLBACK_MODELS, source: 'unconfigured' }
    }
    const modelSet = new Set<string>()
    const responses = await Promise.all(
      this.keys.map(async (entry) => {
        try {
          const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models`, {
            headers: { 'x-goog-api-key': entry.key },
            signal: AbortSignal.timeout(5000),
          })
          if (!res.ok) return []
          const data: any = await res.json()
          return (data?.models || [])
            .map(isSupportedGeminiChatModel)
            .filter((name: string | null): name is string => Boolean(name))
        } catch {
          return []
        }
      })
    )
    for (const list of responses) {
      for (const name of list) modelSet.add(name)
    }
    if (modelSet.size > 0) {
      return { models: Array.from(modelSet), source: 'live' }
    }
    return { models: GEMINI_FALLBACK_MODELS, source: 'fallback' }
  }

  /** Returns available Gemini chat model names from `listModelsDetailed()`. */
  async listModels(): Promise<string[]> {
    const res = await this.listModelsDetailed()
    return res.models
  }
}

// --- Structured Output & Repair ---

/** Strips JSON Schema keywords rejected by Gemini's `responseJsonSchema` validator. */
function simplifyForGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(simplifyForGeminiSchema)
  if (!node || typeof node !== 'object') return node
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (
      k === '$schema' ||
      k === 'additionalProperties' ||
      k === 'maxItems' ||
      k === 'minItems' ||
      k === 'maxLength' ||
      k === 'minLength' ||
      k === 'pattern' ||
      k === 'default'
    ) {
      continue
    }
    out[k] = simplifyForGeminiSchema(v)
  }
  return out
}

/** Clamps a string to `max` chars, backing up to a word boundary when possible. */
function clampStr(val: unknown, max: number): string {
  const s = typeof val === 'string' ? val : String(val ?? '')
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  const lastSpace = cut.lastIndexOf(' ')
  return lastSpace > max * 0.55 ? cut.slice(0, lastSpace).trimEnd() : cut
}

/** Clamps oversized strings/arrays in-place before Zod parsing (compensates for caps stripped by `simplifyForGeminiSchema`). */
function clampStructuredOutput(raw: any): void {
  if (!raw || typeof raw !== 'object') return
  if (typeof raw.startPath === 'string') {
    const trimmedPath = raw.startPath.trim()
    raw.startPath = !trimmedPath || /[{}\s]/.test(trimmedPath) ? '/' : trimmedPath
  }
  if (typeof raw.thought === 'string') raw.thought = clampStr(raw.thought, 300)
  if (raw.expect && typeof raw.expect === 'object' && typeof raw.expect.text === 'string') {
    raw.expect.text = clampStr(raw.expect.text, 200)
  }
  if (Array.isArray(raw.actions)) {
    if (raw.actions.length > 8) raw.actions = raw.actions.slice(0, 8)
    for (const a of raw.actions) {
      if (!a || typeof a !== 'object') continue
      if (typeof a.value === 'string') a.value = clampStr(a.value, 2500)
      if (typeof a.option === 'string') a.option = clampStr(a.option, 200)
      if (typeof a.key === 'string') a.key = clampStr(a.key, 30)
      if (typeof a.path === 'string') a.path = clampStr(a.path, 300)
      if (typeof a.summary === 'string') a.summary = clampStr(a.summary, 500)
      if (typeof a.reason === 'string') a.reason = clampStr(a.reason, 200)
      if (typeof a.hint === 'string') a.hint = clampStr(a.hint, 160)
    }
  }
  if (Array.isArray(raw.itemUpdates)) {
    for (const u of raw.itemUpdates) {
      if (u && typeof u === 'object' && typeof u.note === 'string') {
        u.note = clampStr(u.note, 200)
      }
    }
  }
  if (Array.isArray(raw.reportedIssues)) {
    if (raw.reportedIssues.length > 5) raw.reportedIssues = raw.reportedIssues.slice(0, 5)
    for (const iss of raw.reportedIssues) {
      if (!iss || typeof iss !== 'object') continue
      if (typeof iss.title === 'string') iss.title = clampStr(iss.title, 160)
      if (typeof iss.detail === 'string') iss.detail = clampStr(iss.detail, 500)
    }
  }
  if (Array.isArray(raw.items)) {
    if (raw.items.length > 40) raw.items = raw.items.slice(0, 40)
    for (const it of raw.items) {
      if (!it || typeof it !== 'object') continue
      if (typeof it.title === 'string') it.title = clampStr(it.title, 120)
      if (typeof it.note === 'string') it.note = clampStr(it.note, 200)
      if (Array.isArray(it.scenarios)) {
        it.scenarios = it.scenarios
          .slice(0, 8)
          .map((sc: unknown) => (typeof sc === 'string' ? clampStr(sc, 160) : sc))
      }
    }
  }
  if (typeof raw.headline === 'string') raw.headline = clampStr(raw.headline, 160)
  if (typeof raw.plainSummary === 'string') raw.plainSummary = clampStr(raw.plainSummary, 500)
  if (typeof raw.nextStep === 'string') raw.nextStep = clampStr(raw.nextStep, 240)
  if (Array.isArray(raw.achieved)) {
    raw.achieved = raw.achieved
      .slice(0, 6)
      .map((ac: unknown) => (typeof ac === 'string' ? clampStr(ac, 200) : ac))
  }
  if (raw.issue && typeof raw.issue === 'object') {
    if (typeof raw.issue.why === 'string') raw.issue.why = clampStr(raw.issue.why, 320)
    if (typeof raw.issue.where === 'string') raw.issue.where = clampStr(raw.issue.where, 240)
    if (typeof raw.issue.how === 'string') raw.issue.how = clampStr(raw.issue.how, 400)
  }
}

/** Runs schema-guided JSON generation with normalization, Zod validation, and 1 automatic repair turn. */
async function runStructuredGeneration<T>(
  provider: LLMProvider,
  req: StructuredRequest<T>
): Promise<StructuredResult<T>> {
  const rawSchema = zodToJsonSchema((req.wireSchema ?? req.schema) as any, {
    $refStrategy: 'none',
  }) as Record<string, unknown>
  delete (rawSchema as any).$schema
  const jsonSchema =
    provider.kind === 'gemini'
      ? (simplifyForGeminiSchema(rawSchema) as Record<string, unknown>)
      : rawSchema

  let messages: ChatMsg[] = [
    { role: 'system', content: req.system },
    ...req.messages.map((m) => ({ role: m.role, content: m.content })),
  ]
  let totalIn = 0
  let totalOut = 0
  let lastError = 'Invalid structured response'

  const effectiveModel = resolveModel(req.routing, req.purpose, Boolean(req.images?.length), req.model)
  // Default token tracking stage from structured request purpose when not set explicitly
  const usageStage: TokenStage =
    req.stage ??
    (req.purpose === 'scope'
      ? 'planner'
      : req.purpose === 'step'
        ? 'executor'
        : req.purpose === 'summary'
          ? 'summary'
          : 'other')

  // Attempt 0: primary request (with images); Attempt 1: text-only JSON repair turn on validation failure
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await provider.chat(messages, {
      model: effectiveModel,
      signal: req.signal,
      jsonSchema,
      images: attempt === 0 ? req.images : undefined,
      temperature: req.temperature ?? (attempt === 0 ? 0.1 : 0.2),
      stage: usageStage,
      onUsage: req.onUsage,
    })
    totalIn += res.tokensIn || 0
    totalOut += res.tokensOut || 0

    try {
      const rawJson = extractJson(res.text)
      // Normalize common LLM aliases (`value`/`label`/`text`) to `option` on `select` actions
      if (rawJson && typeof rawJson === 'object' && Array.isArray((rawJson as any).actions)) {
        for (const a of (rawJson as any).actions) {
          if (a && typeof a === 'object' && a.type === 'select' && !a.option) {
            const fallback = a.value ?? a.label ?? a.text
            if (fallback !== undefined) a.option = String(fallback)
          }
        }
      }
      clampStructuredOutput(rawJson)
      const parsed = req.schema.safeParse(rawJson)
      if (parsed.success) {
        return { data: parsed.data, usage: { inputTokens: totalIn, outputTokens: totalOut } }
      }
      lastError = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).slice(0, 6).join('; ')
    } catch (e: any) {
      lastError = e?.message || 'Malformed JSON'
    }

    messages = [
      ...messages,
      { role: 'assistant', content: res.text.slice(0, 2000) },
      { role: 'user', content: `Your JSON failed schema validation (${lastError}). Return ONLY corrected valid JSON.` },
    ]
  }

  throw new GenerationError('SCHEMA_REPAIR_EXHAUSTED', `Structured generation failed: ${lastError}`)
}

// --- Agent Re-exports ---

export * from './agent'
