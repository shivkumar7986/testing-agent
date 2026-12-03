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
  elements: FrontierElement[]
}

export class FrontierCache {
  private readonly states = new Map<string, CachedFrontier>()

  update(obs: FrontierObservation, triedKeys: Set<string>, stepIndex: number): CachedFrontier {
    const untriedEls = obs.elements.filter(
      (e) =>
        e.state.enabled &&
        !e.occluded &&
        !e.nonSemantic &&
        !this.hasTriedElement(obs.fingerprint, e.id, triedKeys)
    )
    const entry: CachedFrontier = {
      fingerprint: obs.fingerprint,
      untriedElementIds: untriedEls.map((e) => e.id),
      untriedElementSigs: untriedEls.map((e) => e.sig),
      lastVisitedStep: stepIndex,
    }
    this.states.set(obs.fingerprint, entry)
    return entry
  }

  get(fingerprint: string): CachedFrontier | undefined {
    return this.states.get(fingerprint)
  }

  getUntriedFrontier(fingerprint: string): string[] {
    return this.states.get(fingerprint)?.untriedElementSigs ?? []
  }

  private hasTriedElement(fp: string, id: string, triedKeys: Set<string>): boolean {
    const prefix = `${fp}|`
    for (const key of triedKeys) {
      if (!key.startsWith(prefix)) continue
      const parts = key.split('|')
      // key format: `${fingerprint}|${type}|${target}[=val][:key]`
      const targetPart = parts[2]?.split(/[=:]/)[0]
      if (targetPart === id) return true
    }
    return false
  }
}
