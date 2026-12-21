// Drafts the initial `TestScope` checklist from the user's goal and landing page observation.
// Edit this file when adjusting scope prompt inputs, `startPath`/`pathPrefixes` sanitization, or `formValidation` filtering.

import { TestScope, type ModelRoutingConfig, type TokenCallEntry } from '@testing-agent/shared'
import type { LLMProvider } from '../index'
import { inferItemKind } from './memory'
import { SCOPE_SYSTEM_PROMPT } from './prompts'

// --- Types ---

/** Input configuration and initial DOM observation passed to `draftTestScope`. */
export interface DraftScopeInput {
  goal: string
  startPath: string
  loginPath?: string
  formValidation?: 'auto' | 'always' | 'off'
  observationText: string
  screenshotBase64?: string
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
  // Optional callback to record planner-stage Gemini token usage
  onUsage?: (entry: TokenCallEntry) => void
}

// --- Helpers ---

const ADMIN_START_PATH_RE =
  /^\/(admin|panel|cms|dashboard|manage|backend|wp-admin|cp|control-panel)(?:\/([a-z0-9_-]+))?(?:\/|$)/i

const PUBLIC_FRONTEND_GOAL_RE =
  /\b(public(?:\s+\w+)?|front[- ]?end|live\s+(?:site|website|page|post|blog|article|url|view)|visit\s+site|view\s+(?:site|live|post|page|article|blog|on\s+(?:site|frontend|website))|published\s+(?:post|page|blog|article|content|view)|preview|short\s*codes?\s+render|render(?:ed|ing)\s+on\s+(?:the\s+)?(?:public|site|website|frontend|page|post))\b/i

const NON_PUBLIC_RESOURCE_RE =
  /^(?:login|logout|sign[-_]?in|sign[-_]?out|auth|settings|config|users|roles|permissions|delete|destroy|purge)$/i

/** Normalizes a path prefix by stripping query/hash fragments and trailing slashes. */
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

/** Sanitizes a candidate start path, falling back to `'/'` on empty or malformed template strings. */
export function sanitizeStartPath(rawPath?: string): string {
  const trimmed = (rawPath || '').trim()
  if (!trimmed || /[{}\s]/.test(trimmed)) return '/'
  return trimmed
}

// --- Main Flow ---

/** Drafts a `TestScope` via the LLM, then validates `startPath`, `pathPrefixes`, and `form_validation` items. */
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
    images:
      input.screenshotBase64 && provider.capabilities.vision
        ? [{ mimeType: 'image/jpeg', base64: input.screenshotBase64 }]
        : undefined,
    model: input.model,
    routing: input.routing,
    signal: input.signal,
    temperature: 0.1,
    stage: 'planner',
    onUsage: input.onUsage,
  })

  // Guard against hallucinated startPath: keep it only if it matches config or appeared in the initial observation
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

  // Strip `form_validation` items when mode is `off` or `auto` without form/validation intent (never empty the list)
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

  // When starting in an admin panel, allow matching public-frontend routes if the goal checks live/preview pages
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

