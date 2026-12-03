import { TestScope, type ModelRoutingConfig } from '@testing-agent/shared'
import type { LLMProvider } from '../index'
import { SCOPE_SYSTEM_PROMPT } from './prompts'

export interface DraftScopeInput {
  goal: string
  startPath: string
  loginPath?: string
  observationText: string
  model?: string
  routing?: ModelRoutingConfig
  signal?: AbortSignal
}

export async function draftTestScope(provider: LLMProvider, input: DraftScopeInput) {
  const userContent = [
    `<goal>${input.goal}</goal>`,
    `<start_path>${input.startPath}</start_path>`,
    input.loginPath ? `<login_path>${input.loginPath}</login_path>` : '',
    `<observation>\n${input.observationText}\n</observation>`,
  ]
    .filter(Boolean)
    .join('\n\n')

  return provider.generateStructured({
    purpose: 'scope',
    system: SCOPE_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userContent }],
    schema: TestScope,
    model: input.model,
    routing: input.routing,
    signal: input.signal,
    temperature: 0.1,
  })
}

