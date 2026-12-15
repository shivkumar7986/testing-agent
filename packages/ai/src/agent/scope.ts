/**
 * @file Autonomous Test Scope Drafting and Path/Validation Sanitizer
 *
 * **Purpose:**
 * Generates an initial structured `TestScope` checklist from the user's goal and initial page observation,
 * then sanitizes `startPath` and filters `form_validation` items to respect `formValidation` mode.
 *
 * **Key Contents:**
 * - `DraftScopeInput`: Input payload containing goal, start/login paths, `formValidation` mode, and initial DOM observation.
 * - `sanitizeStartPath`: Validates path strings and falls back to `'/'` on empty or malformed template paths.
 * - `draftTestScope`: Calls `provider.generateStructured` with `SCOPE_SYSTEM_PROMPT`, guards against hallucinated start paths, and filters validation checklist items when appropriate.
 *
 * **How It Works:**
 * Executed once during autonomous run initialization (`autonomousRunner.ts`) after observing the landing page,
 * producing the validated `TestScope` stored in `RunMemory` and emitted to the UI.
 */
import { TestScope, type ModelRoutingConfig, type TokenCallEntry } from '@testing-agent/shared'
import type { LLMProvider } from '../index'
import { inferItemKind } from './memory'
import { SCOPE_SYSTEM_PROMPT } from './prompts'

/** Input configuration and initial observation passed to `draftTestScope`. */
export interface DraftScopeInput {
  goal: string
  startPath: string
  loginPath?: string
  formValidation?: 'auto' | 'always' | 'off'
  observationText: string
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
  // Optional callback to record planner-stage Gemini token usage
  onUsage?: (entry: TokenCallEntry) => void
}

const ADMIN_START_PATH_RE =
  /^\/(admin|panel|cms|dashboard|manage|backend|wp-admin|cp|control-panel)(?:\/([a-z0-9_-]+))?(?:\/|$)/i

const PUBLIC_FRONTEND_GOAL_RE =
  /\b(public(?:\s+\w+)?|front[- ]?end|live\s+(?:site|website|page|post|blog|article|url|view)|visit\s+site|view\s+(?:site|live|post|page|article|blog|on\s+(?:site|frontend|website))|published\s+(?:post|page|blog|article|content|view)|preview|short\s*codes?\s+render|render(?:ed|ing)\s+on\s+(?:the\s+)?(?:public|site|website|frontend|page|post))\b/i

const NON_PUBLIC_RESOURCE_RE =
  /^(?:login|logout|sign[-_]?in|sign[-_]?out|auth|settings|config|users|roles|permissions|delete|destroy|purge)$/i

function normalizePrefixPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || /[{}\s]/.test(trimmed)) return null
  const withoutQuery = trimmed.split(/[?#]/)[0] || ''
  const withSlash = withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`
  return withSlash.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
}

function isPrefixCovered(prefixes: string[], targetPath: string): boolean {
  if (prefixes.includes('/')) return true
  return prefixes.some((p) => targetPath === p || targetPath.startsWith(`${p}/`))
}

/**
 * Normalizes a candidate start path, rejecting empty strings or paths containing braces/whitespace.
 *
 * **Working:**
 * Trims `rawPath` and returns `'/'` if empty or matching `/[{}\s]/`; otherwise returns the trimmed path.
 *
 * @param rawPath - Raw path string from config or LLM output.
 * @returns Sanitized relative path (defaulting to `'/'`).
 */
export function sanitizeStartPath(rawPath?: string): string {
  const trimmed = (rawPath || '').trim()
  if (!trimmed || /[{}\s]/.test(trimmed)) return '/'
  return trimmed
}

/**
 * Drafts and post-validates a structured `TestScope` checklist for an autonomous test run.
 *
 * **Working:**
 * 1. Formats XML-tagged `<goal>`, `<start_path>`, optional `<login_path>`, `<form_validation_mode>`, and `<observation>` blocks.
 * 2. Calls `provider.generateStructured` with `SCOPE_SYSTEM_PROMPT` and the `TestScope` Zod schema at `temperature: 0.1`.
 * 3. Verifies `res.data.startPath` matches `input.startPath`, `input.loginPath`, or a path actually present in `input.observationText`; falls back to sanitized `input.startPath` if hallucinated.
 * 4. Strips `form_validation` checklist items when `formValidation === 'off'` or when `'auto'` is paired with a goal lacking validation/mutation keywords (preserving at least one item if filtering would empty the list).
 *
 * @param provider - Active LLM provider (`OllamaProvider` or `GeminiProvider`).
 * @param input - Scope drafting inputs and initial observation text.
 * @returns `StructuredResult<TestScope>` with sanitized `startPath` and filtered checklist items.
 */
export async function draftTestScope(provider: LLMProvider, input: DraftScopeInput) {
  const userContent = [
    `<goal>${input.goal}</goal>`,
    `<start_path>${sanitizeStartPath(input.startPath)}</start_path>`,
    input.loginPath ? `<login_path>${input.loginPath}</login_path>` : '',
    `<form_validation_mode>${input.formValidation ?? 'auto'}</form_validation_mode>`,
    `<observation>\n${input.observationText}\n</observation>`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const res = await provider.generateStructured({
    purpose: 'scope',
    system: SCOPE_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userContent }],
    schema: TestScope,
    model: input.model,
    routing: input.routing,
    signal: input.signal,
    temperature: 0.1,
    stage: 'planner',
    onUsage: input.onUsage,
  })
  const fallback = sanitizeStartPath(input.startPath)
  const candidate = sanitizeStartPath(res.data.startPath)
  const escapedCandidate = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const observedInObs =
    candidate !== '/' &&
    (input.observationText.includes(`href=${candidate}`) ||
      new RegExp(`(?:^|[\\s="'])${escapedCandidate}(?:[/?#\\s"'\\]]|$)`).test(input.observationText))
  const isValidStartPath =
    candidate === fallback ||
    Boolean(input.loginPath && candidate === sanitizeStartPath(input.loginPath)) ||
    observedInObs

  const valMode = input.formValidation ?? 'auto'
  const goalWantsFormValidation =
    /validat|register|sign\s*up|create|edit|update|contact|inquiry|apply|book|checkout|negative|error/i.test(
      input.goal
    )
  const rawItems = res.data.items
  const filteredItems =
    valMode === 'off' || (valMode === 'auto' && !goalWantsFormValidation)
      ? rawItems.filter((item) => inferItemKind(item) !== 'form_validation')
      : rawItems
  const items = filteredItems.length > 0 ? filteredItems : rawItems

  const finalStartPath = isValidStartPath ? candidate : fallback
  const cleanStartPathname = normalizePrefixPath(finalStartPath) ?? '/'

  const normalizedPrefixes: string[] = []
  for (const rawPrefix of res.data.pathPrefixes ?? []) {
    const cleanPrefix = normalizePrefixPath(rawPrefix)
    if (cleanPrefix && !normalizedPrefixes.includes(cleanPrefix)) {
      normalizedPrefixes.push(cleanPrefix)
    }
  }
  if (!isPrefixCovered(normalizedPrefixes, cleanStartPathname)) {
    normalizedPrefixes.unshift(cleanStartPathname)
  }

  const adminMatch = ADMIN_START_PATH_RE.exec(cleanStartPathname)
  if (adminMatch) {
    const resourceSeg = adminMatch[2]
    const scopeIntentText = [
      input.goal,
      ...items.map((it) => `${it.title} ${it.scenarios.join(' ')}`),
    ].join(' ')
    const publicResourceMentioned = Boolean(
      resourceSeg && new RegExp(`/${resourceSeg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\b|/)`, 'i').test(input.goal)
    )
    if (
      resourceSeg &&
      !NON_PUBLIC_RESOURCE_RE.test(resourceSeg) &&
      (PUBLIC_FRONTEND_GOAL_RE.test(scopeIntentText) || publicResourceMentioned)
    ) {
      const publicResourcePrefix = `/${resourceSeg}`
      if (!isPrefixCovered(normalizedPrefixes, publicResourcePrefix)) {
        normalizedPrefixes.push(publicResourcePrefix)
      }
    }
    // Also capture any explicit same-origin public route prefixes mentioned in the goal (e.g. /blog, /posts)
    for (const match of input.goal.matchAll(/(?:^|[\s("'`])(\/[a-z0-9_-]{2,}(?:\/[a-z0-9_-]+)*)/gi)) {
      const candidatePath = normalizePrefixPath(match[1])
      if (!candidatePath || candidatePath === '/') continue
      if (ADMIN_START_PATH_RE.test(candidatePath)) continue
      const firstSeg = candidatePath.split('/').filter(Boolean)[0] || ''
      if (!firstSeg || NON_PUBLIC_RESOURCE_RE.test(firstSeg)) continue
      const topPrefix = `/${firstSeg}`
      if (!isPrefixCovered(normalizedPrefixes, topPrefix)) {
        normalizedPrefixes.push(topPrefix)
      }
    }
  }

  return {
    ...res,
    data: {
      ...res.data,
      startPath: finalStartPath,
      pathPrefixes: normalizedPrefixes,
      items,
    },
  }
}

