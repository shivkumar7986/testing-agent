import { TestScope } from '@testing-agent/shared'
import type { LLMProvider } from '../index'
import { SCOPE_SYSTEM_PROMPT } from './prompts'

export interface DraftScopeInput {
  goal: string
  startPath: string
  observationText: string
  model?: string
  signal?: AbortSignal
}

export async function draftTestScope(provider: LLMProvider, input: DraftScopeInput) {
  const userContent = [
    `<goal>${input.goal}</goal>`,
    `<start_path>${input.startPath}</start_path>`,
    `<observation>\n${input.observationText}\n</observation>`,
  ].join('\n\n')

  return provider.generateStructured({
    purpose: 'scope',
    system: SCOPE_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userContent }],
    schema: TestScope,
    model: input.model,
    signal: input.signal,
    temperature: 0.1,
  })
}

