/**
 * @file Unified LLM Provider Layer, Structured Generation Engine, and Retry Pipeline (`@web-tester/ai`)
 *
 * **Purpose:**
 * Implements the provider-agnostic `LLMProvider` abstraction (`OllamaProvider` and `GeminiProvider`),
 * model routing resolution, automatic exponential/rate-limit backoff retries, Gemini multi-key failover,
 * and schema-validated structured JSON generation with single-turn repair.
 *
 * **Key Contents:**
 * - Core contracts: `ChatMsg`, `ChatOptions`, `ChatResponse`, `LLMCapabilities`, `StructuredRequest`, `StructuredResult`, `LLMProvider`.
 * - Routing & JSON helpers: `resolveModel`, `extractJson`, `GenerationError`, `GenerationErrorCode`.
 * - Provider implementations: `OllamaProvider`, `GeminiProvider` (with `GeminiKeyEntry`, `GeminiUsageEvent`, `GeminiProviderOptions`, `GeminiModelsResult`).
 * - Internal resilience & schema helpers: `parseRateLimitDelayMs`, `withRetry`, `normalizeChatOpts`, `isSupportedGeminiChatModel`, `simplifyForGeminiSchema`, `clampStr`, `clampStructuredOutput`, `runStructuredGeneration`.
 * - Re-exports all autonomous agent modules from `./agent`.
 *
 * **How It Works:**
 * Callers invoke `provider.generateStructured(req)` or `provider.chat(messages, opts)`. `runStructuredGeneration`
 * converts the target Zod schema (or `wireSchema`) into JSON Schema, strips unsupported keywords for Gemini,
 * resolves phase-specific or vision models via `resolveModel`, clamps oversized string/array fields, parses with Zod,
 * and performs one automatic repair turn if initial validation fails. Underlying HTTP calls run inside `withRetry`
 * and (for Gemini) rotate across healthy API keys while tracking rate-limit cooldowns and usage telemetry.
 */
import {
  type ModelRoutingConfig,
  type ProviderKind,
  type TokenCallEntry,
  type TokenStage,
} from '@testing-agent/shared'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'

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

/**
 * Selects the effective model name for a structured LLM request based on routing rules and image presence.
 *
 * **Working:**
 * 1. If `hasImages` is `true` and `routing.vision` is configured, returns `routing.vision`.
 * 2. Otherwise, if a phase-specific override `routing[purpose]` exists, returns it.
 * 3. Falls back to `fallbackModel` (or `undefined` so the provider uses its default model).
 *
 * @param routing - Optional per-phase model routing table (`scope`, `step`, `summary`, `vision`).
 * @param purpose - Pipeline stage issuing the request.
 * @param hasImages - Whether inline visual screenshot data is attached to the request.
 * @param fallbackModel - Optional explicit model override when no routing entry matches.
 * @returns Resolved model identifier, or `undefined` to defer to the provider's `defaultModel`.
 */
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

/**
 * Extracts and parses a JSON object from raw LLM text output, tolerating Markdown code fences or surrounding prose.
 *
 * **Working:**
 * 1. Trims whitespace and strips leading ```` ```json ```` / trailing ```` ``` ```` fences.
 * 2. Attempts a direct `JSON.parse` on the cleaned string.
 * 3. On failure, slices from the first `{` to the last `}` and parses that substring, or throws `SyntaxError` if none exists.
 *
 * @param text - Raw text returned by an LLM chat completion.
 * @returns Parsed JavaScript value extracted from the JSON payload.
 */
export function extractJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1))
    throw new SyntaxError('No JSON object found in model output')
  }
}

/** Standardized error classification codes emitted by LLM providers and structured generation. */
export type GenerationErrorCode =
  | 'SCHEMA_REPAIR_EXHAUSTED'
  | 'PROVIDER_AUTH'
  | 'PROVIDER_RATE_LIMIT'
  | 'PROVIDER_BAD_REQUEST'
  | 'PROVIDER_BLOCKED'
  | 'OUTPUT_TRUNCATED'
  | 'TIMEOUT'
  | 'PROVIDER_ERROR'

/** Typed error thrown when LLM generation fails due to provider HTTP status, safety blocks, truncation, or exhausted schema repair. */
export class GenerationError extends Error {
  readonly code: GenerationErrorCode

  /**
   * Creates a typed `GenerationError`.
   *
   * **Working:**
   * Passes `message` to `Error`, sets `this.name = 'GenerationError'`, and attaches the machine-readable `code`.
   *
   * @param code - Standardized `GenerationErrorCode` classifying the failure.
   * @param message - Human-readable diagnostic detail.
   */
  constructor(code: GenerationErrorCode, message: string) {
    super(message)
    this.name = 'GenerationError'
    this.code = code
  }
}

/**
 * Parses an upstream rate-limit error string to determine an appropriate cooldown delay in milliseconds.
 *
 * **Working:**
 * 1. Matches `"retry in/after Xs"` or `"retryDelay": "Xs"` patterns in `msg`.
 * 2. Converts matched seconds to ms, adds a 1s buffer, and clamps between `5_000` ms and `35_000` ms.
 * 3. Defaults to `16_000` ms when no explicit retry duration is present.
 *
 * @param msg - Raw or parsed error detail from the LLM provider.
 * @returns Cooldown duration in milliseconds.
 */
function parseRateLimitDelayMs(msg: string): number {
  const m = msg.match(/retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*s/i) || msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i)
  if (m) {
    return Math.min(35_000, Math.max(5_000, Math.ceil(Number(m[1]) * 1000) + 1000))
  }
  return 16_000
}

/**
 * Executes an async operation with abort-aware retries for transient errors (`err.retryable === true`).
 *
 * **Working:**
 * 1. Checks `signal?.throwIfAborted()` before each attempt and invokes `fn()`.
 * 2. Re-throws immediately on `AbortError`, non-retryable errors, or once `attempt >= maxRetries`.
 * 3. Computes wait time using `parseRateLimitDelayMs` for `PROVIDER_RATE_LIMIT` or capped exponential backoff with jitter (`<= 8000` ms).
 * 4. Sleeps in an abort-listener-wrapped timer before retrying.
 *
 * @param fn - Async operation to execute.
 * @param signal - Optional `AbortSignal` to cancel in-flight or waiting retries immediately.
 * @param maxRetries - Maximum retry attempts after the initial call (defaults to `3`).
 * @returns Resolved result of `fn()`.
 */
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

/**
 * Normalizes flexible `chat()` options (either a model name string or a `ChatOptions` object) into a `ChatOptions` object.
 *
 * **Working:**
 * Wraps a string argument as `{ model: opts }` or returns `opts ?? {}`.
 *
 * @param opts - Optional `ChatOptions` object or shorthand model name string.
 * @returns Normalized `ChatOptions` object.
 */
function normalizeChatOpts(opts?: ChatOptions | string): ChatOptions {
  return typeof opts === 'string' ? { model: opts } : (opts ?? {})
}

/**
 * Local/self-hosted Ollama `LLMProvider` implementation using the `/api/chat` and `/api/tags` HTTP endpoints.
 */
export class OllamaProvider implements LLMProvider {
  readonly kind: ProviderKind = 'ollama'
  readonly capabilities: LLMCapabilities = {
    vision: Boolean(process.env.OLLAMA_VISION_MODEL),
    structuredOutput: 'json_mode',
    maxContextTokens: Number(process.env.OLLAMA_NUM_CTX) || 8192,
  }
  private baseUrl: string
  private defaultModel: string

  /**
   * Initializes an `OllamaProvider` targeting a specific Ollama server URL and default model tag.
   *
   * **Working:**
   * Stores `baseUrl` and `defaultModel` while deriving vision support and context window size from `OLLAMA_VISION_MODEL` and `OLLAMA_NUM_CTX`.
   *
   * @param baseUrl - Base HTTP URL of the Ollama server (e.g., `http://127.0.0.1:11434`).
   * @param defaultModel - Default Ollama model tag used when a call omits `opts.model`.
   */
  constructor(baseUrl: string, defaultModel: string) {
    this.baseUrl = baseUrl
    this.defaultModel = defaultModel
  }

  /**
   * Generates a Zod-validated structured JSON response via `runStructuredGeneration`.
   *
   * **Working:**
   * Delegates directly to `runStructuredGeneration(this, req)`.
   *
   * @param req - Structured generation parameters, prompts, and target Zod schema.
   * @returns Validated data payload and accumulated token usage.
   */
  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    return runStructuredGeneration(this, req)
  }

  /**
   * Sends a non-streaming chat completion request to Ollama's `/api/chat` endpoint with JSON formatting and automatic retries.
   *
   * **Working:**
   * 1. Normalizes options, strips any `ollama/` prefix from the model name, and configures timeout/context limits.
   * 2. Attaches base64 images to the final user message when vision capability is enabled.
   * 3. POSTs to `/api/chat` inside `withRetry`, flagging network failures and HTTP 5xx responses as `retryable: true`.
   * 4. Returns message content along with `prompt_eval_count` and `eval_count` token metrics.
   *
   * @param messages - Ordered conversation messages (`system`, `user`, `assistant`).
   * @param optsOrModel - Optional `ChatOptions` or model override string.
   * @returns Normalized `ChatResponse` containing model output text and token counts.
   */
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

  /**
   * Probes Ollama server reachability via `GET /api/tags` with a 5-second timeout.
   *
   * **Working:**
   * Measures round-trip latency to `/api/tags`, returning `{ ok, latencyMs, detail }` without throwing on network errors.
   *
   * @returns Health status, elapsed latency in ms, and status detail string.
   */
  async health() {
    const start = Date.now()
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) })
      return { ok: res.ok, latencyMs: Date.now() - start, detail: res.ok ? 'Connected' : `HTTP ${res.status}` }
    } catch (err: any) {
      return { ok: false, latencyMs: Date.now() - start, detail: err?.message }
    }
  }

  /**
   * Fetches locally installed model tags from Ollama's `/api/tags` endpoint.
   *
   * **Working:**
   * Queries `/api/tags` with a 5s timeout; returns an empty array on non-OK HTTP status or maps `data.models[].name`.
   *
   * @returns Array of installed Ollama model names.
   */
  async listModels(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return []
    const data: any = await res.json()
    return (data?.models || []).map((m: any) => m.name)
  }
}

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

/**
 * Filters a raw Gemini `/v1beta/models` catalog entry down to supported general-purpose `gemini-*` chat models.
 *
 * **Working:**
 * 1. Verifies `supportedGenerationMethods` includes `'generateContent'`.
 * 2. Strips any `models/` prefix and requires a `'gemini-'` prefix.
 * 3. Excludes specialized non-chat variants (`tts`, `image`, `audio`, `embedding`, `robotics`, `native-audio`, `computer-use`).
 *
 * @param m - Raw model descriptor returned by the Google Generative Language API.
 * @returns Normalized model name string if compatible, or `null` otherwise.
 */
function isSupportedGeminiChatModel(m: any): string | null {
  const methods = m?.supportedGenerationMethods
  if (!Array.isArray(methods) || !methods.includes('generateContent')) return null
  const name = String(m?.name || '').replace(/^models\//, '')
  if (!name.startsWith('gemini-')) return null
  if (/-(?:tts|image|audio|embedding|robotics)|native-audio|computer-use/i.test(name)) return null
  return name
}

/**
 * Google Gemini `LLMProvider` implementation supporting native JSON Schema output, multimodal vision,
 * multi-key rotation/cooldown failover, and per-request usage telemetry hooks.
 */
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

  /**
   * Initializes a `GeminiProvider` with either a single API key string or an ordered list of main/backup `GeminiKeyEntry` slots.
   *
   * **Working:**
   * Trims and filters non-empty API keys (assigning `id: 'main'` for a single string key), stores `defaultModel`,
   * and registers the optional `opts.onUsage` callback.
   *
   * @param apiKeyOrKeys - Single Gemini API key string or array of `{ id, key }` entries.
   * @param defaultModel - Default Gemini model identifier used when requests omit `model`.
   * @param opts - Optional provider hooks such as `onUsage` telemetry reporting.
   */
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

  /**
   * Safely dispatches a `GeminiUsageEvent` to `this.onUsage`, swallowing synchronous or asynchronous hook errors.
   *
   * **Working:**
   * Invokes `this.onUsage(ev)` inside a `try/catch` and attaches a no-op `.catch()` if a Promise is returned.
   *
   * @param ev - Usage event payload recording key ID, token counts, model, and request status.
   */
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

  /**
   * Returns non-disabled API keys ordered by availability (immediately ready keys first, otherwise earliest cooldown expiry).
   *
   * **Working:**
   * 1. Excludes keys flagged in `this.disabledKeys` due to authentication failures.
   * 2. Prefers keys whose `cooldownUntil` timestamp is `<= Date.now()`.
   * 3. If all enabled keys are cooling down, sorts them ascending by `cooldownUntil`.
   *
   * @returns Ordered candidate `GeminiKeyEntry` array for the next request attempt.
   */
  private getOrderedCandidateKeys(): GeminiKeyEntry[] {
    const now = Date.now()
    const enabled = this.keys.filter((k) => !this.disabledKeys.has(k.id))
    const ready = enabled.filter((k) => (this.cooldownUntil.get(k.id) ?? 0) <= now)
    if (ready.length > 0) return ready
    return [...enabled].sort(
      (a, b) => (this.cooldownUntil.get(a.id) ?? 0) - (this.cooldownUntil.get(b.id) ?? 0)
    )
  }

  /**
   * Generates a Zod-validated structured JSON response via `runStructuredGeneration`.
   *
   * **Working:**
   * Delegates directly to `runStructuredGeneration(this, req)`.
   *
   * @param req - Structured generation parameters, prompts, and target Zod schema.
   * @returns Validated data payload and accumulated token usage.
   */
  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    return runStructuredGeneration(this, req)
  }

  /**
   * Executes a Gemini `generateContent` request with native JSON output, optional inline JPEG images, key rotation, and retries.
   *
   * **Working:**
   * 1. Separates any `system` prompt into `systemInstruction` and maps user/assistant messages (attaching `inlineData` images to the final user turn).
   * 2. Iterates through `getOrderedCandidateKeys()` inside `withRetry(..., 2)`.
   * 3. On HTTP errors, classifies auth failures (disabling that key), rate limits (setting per-key `cooldownUntil`), 5xx errors (rotating/retrying), or fatal 4xx errors; emits usage telemetry for each outcome.
   * 4. Validates safety/block feedback and `MAX_TOKENS` truncation, filters out internal `thought` parts, and returns concatenated text plus token usage.
   *
   * @param messages - Conversation messages (`system`, `user`, `assistant`).
   * @param optsOrModel - Optional `ChatOptions` (including `jsonSchema` and `images`) or model string.
   * @returns Normalized `ChatResponse` with output text and prompt/candidate+thought token totals.
   */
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
          // Read raw token counts from Gemini usageMetadata for both daily quota and per-run billing
          const tokensIn = Number(data?.usageMetadata?.promptTokenCount || 0)
          const tokensOut =
            Number(data?.usageMetadata?.candidatesTokenCount || 0) +
            Number(data?.usageMetadata?.thoughtsTokenCount || 0)
          const cachedTokens = Number(data?.usageMetadata?.cachedContentTokenCount || 0)

          // Forward per-call Gemini token usage to the active run tracker without ever blocking generation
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

  /**
   * Checks health across all configured Gemini API keys in parallel via `GET /v1beta/models`.
   *
   * **Working:**
   * 1. Returns `{ ok: false, detail: 'Missing API key' }` immediately when no keys are configured.
   * 2. Probes `/v1beta/models` (5s timeout) concurrently for every key slot.
   * 3. Reports `ok: true` if at least one key succeeds, noting whether the main key or a backup key is active.
   *
   * @returns Aggregated health flag, elapsed latency in ms, and human-readable key status detail.
   */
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

  /**
   * Lists supported Gemini chat models along with the catalog resolution source (`live`, `fallback`, or `unconfigured`).
   *
   * **Working:**
   * 1. Returns `GEMINI_FALLBACK_MODELS` with `source: 'unconfigured'` if no API keys exist.
   * 2. Queries `/v1beta/models` across all keys in parallel, filtering results with `isSupportedGeminiChatModel`.
   * 3. Returns deduplicated live models (`source: 'live'`) when non-empty, or `GEMINI_FALLBACK_MODELS` (`source: 'fallback'`) on failure.
   *
   * @returns `GeminiModelsResult` containing model names and resolution source.
   */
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

  /**
   * Convenience wrapper returning just the array of available Gemini chat model names.
   *
   * **Working:**
   * Calls `this.listModelsDetailed()` and returns `res.models`.
   *
   * @returns Array of Gemini model name strings.
   */
  async listModels(): Promise<string[]> {
    const res = await this.listModelsDetailed()
    return res.models
  }
}

/**
 * Recursively strips JSON Schema keywords unsupported by Gemini's `responseJsonSchema` validator.
 *
 * **Working:**
 * Traverses arrays and plain objects, omitting `$schema`, `additionalProperties`, `maxItems`, `minItems`,
 * `maxLength`, `minLength`, `pattern`, and `default` while preserving structural types, properties, and enums.
 *
 * @param node - Arbitrary JSON Schema node produced by `zodToJsonSchema`.
 * @returns Sanitized JSON Schema node accepted by Gemini `generationConfig.responseJsonSchema`.
 */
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

/**
 * Truncates a string value cleanly on a word boundary when possible so it fits within `max` characters.
 *
 * **Working:**
 * Coerces `val` to a string, returns as-is if `<= max`, or cuts at `max` and backs up to the last space
 * if that space falls past 55% of `max`.
 *
 * @param val - Input value to coerce and clamp.
 * @param max - Maximum allowed character length.
 * @returns Clamped string of length `<= max`.
 */
function clampStr(val: unknown, max: number): string {
  const s = typeof val === 'string' ? val : String(val ?? '')
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  const lastSpace = cut.lastIndexOf(' ')
  return lastSpace > max * 0.55 ? cut.slice(0, lastSpace).trimEnd() : cut
}

/**
 * Mutates a raw parsed LLM JSON object in-place to enforce string length caps, array bounds, and path sanity
 * before strict Zod validation runs (compensating for constraints stripped by `simplifyForGeminiSchema`).
 *
 * **Working:**
 * Sanitizes `startPath` (defaulting invalid values to `'/'`) and clamps known fields across `AgentDecision`,
 * `TestScope`, and `RunOverviewSummary` (`thought`, `expect.text`, `actions`, `itemUpdates`, `reportedIssues`,
 * `items`, `headline`, `plainSummary`, `nextStep`, `achieved`, and `issue`).
 *
 * @param raw - Parsed JSON object returned by `extractJson`.
 */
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

/**
 * Executes a schema-guided LLM call with normalization, Zod validation, and up to one automatic self-repair turn.
 *
 * **Working:**
 * 1. Converts `req.wireSchema ?? req.schema` to JSON Schema (`$refStrategy: 'none'`), simplifying keywords when `provider.kind === 'gemini'`.
 * 2. Resolves the target model via `resolveModel` and runs up to 2 attempts (`attempt = 0` includes images; `attempt = 1` sends validation errors for JSON repair).
 * 3. Parses JSON via `extractJson`, normalizes common `select` action field aliases (`value`/`label`/`text` -> `option`), applies `clampStructuredOutput`, and validates against `req.schema.safeParse`.
 * 4. Returns `{ data, usage }` on success or throws `GenerationError('SCHEMA_REPAIR_EXHAUSTED', ...)` after two failed attempts.
 *
 * @param provider - Active `LLMProvider` instance (`OllamaProvider` or `GeminiProvider`).
 * @param req - Structured generation request descriptor.
 * @returns Validated output matching `req.schema` and summed input/output token counts.
 */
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

export * from './agent'
