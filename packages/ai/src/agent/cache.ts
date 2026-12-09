export const ACTION_KEY_SEP = '\u001f'

export function formatActionKey(parts: {
  fp: string
  type: string
  target: string
  extra?: string
}): string {
  return [parts.fp, parts.type, parts.target, parts.extra ?? ''].join(ACTION_KEY_SEP)
}

export function parseActionKey(
  key: string
): { fp: string; type: string; target: string; extra: string } | null {
  if (key.includes(ACTION_KEY_SEP)) {
    const [fp, type, target = '', extra = ''] = key.split(ACTION_KEY_SEP)
    if (!fp || !type) return null
    return { fp, type, target, extra }
  }
  const first = key.indexOf('|')
  if (first < 0) return null
  const fp = key.slice(0, first)
  const rest = key.slice(first + 1)
  const second = rest.indexOf('|')
  if (second < 0) return { fp, type: rest, target: '', extra: '' }
  const type = rest.slice(0, second)
  const targetPart = rest.slice(second + 1).split(/[=:]/)[0]
  return { fp, type, target: targetPart, extra: '' }
}

export interface CachedFrontier {
  fingerprint: string
  untriedElementIds: string[]
  untriedElementSigs: string[]
  lastVisitedStep: number
}

export interface FrontierElement {
  id: string
  sig: string
  occluded: boolean
  nonSemantic: boolean
  state: {
    enabled: boolean
  }
}

export interface FrontierObservation {
  fingerprint: string
  structuralFp?: string
  elements: FrontierElement[]
}

export class FrontierCache {
  private readonly states = new Map<string, CachedFrontier>()

  update(obs: FrontierObservation, triedKeys: Set<string>, stepIndex: number): CachedFrontier {
    const fp = obs.structuralFp || obs.fingerprint
    // Include clickable non-semantic controls (div/span buttons) so modern/custom UIs stay visible in frontier
    const untriedEls = obs.elements.filter(
      (e) =>
        e.state.enabled &&
        !e.occluded &&
        !this.hasTriedElement(fp, e.sig, e.id, triedKeys)
    )
    const entry: CachedFrontier = {
      fingerprint: fp,
      untriedElementIds: untriedEls.map((e) => e.id),
      untriedElementSigs: untriedEls.map((e) => e.sig),
      lastVisitedStep: stepIndex,
    }
    this.states.set(fp, entry)
    return entry
  }

  get(fingerprint: string): CachedFrontier | undefined {
    return this.states.get(fingerprint)
  }

  getUntriedFrontier(fingerprint: string): string[] {
    return this.states.get(fingerprint)?.untriedElementSigs ?? []
  }

  private hasTriedElement(fp: string, sig: string, id: string, triedKeys: Set<string>): boolean {
    for (const key of triedKeys) {
      const parsed = parseActionKey(key)
      if (!parsed || parsed.fp !== fp) continue
      if (parsed.target === sig || parsed.target === id) return true
    }
    return false
  }
}
