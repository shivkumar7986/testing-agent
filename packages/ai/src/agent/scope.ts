import { TestScope, type ModelRoutingConfig } from '@testing-agent/shared'
import type { LLMProvider } from '../index'
import { inferItemKind } from './memory'
import { SCOPE_SYSTEM_PROMPT } from './prompts'

export interface DraftScopeInput {
  goal: string
  startPath: string
  loginPath?: string
  formValidation?: 'auto' | 'always' | 'off'
  observationText: string
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
}

export function sanitizeStartPath(rawPath?: string): string {
  const trimmed = (rawPath || '').trim()
  if (!trimmed || /[{}\s]/.test(trimmed)) return '/'
  return trimmed
}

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

  return {
    ...res,
    data: {
      ...res.data,
      startPath: isValidStartPath ? candidate : fallback,
      items,
    },
  }
}

