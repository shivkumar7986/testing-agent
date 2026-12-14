/**
 * @file Action Key Serialization and Untried DOM Frontier Cache
 *
 * **Purpose:**
 * Encodes and decodes composite `(fingerprint, actionType, target, extra)` action keys and tracks which
 * enabled, unoccluded interactive elements remain untried for each observed structural DOM fingerprint.
 *
 * **Key Contents:**
 * - `ACTION_KEY_SEP`: ASCII Unit Separator (`\u001f`) delimiter used for collision-free action keys.
 * - `formatActionKey` & `parseActionKey`: Serializer and parser (with legacy `|` key fallback) for tried-action keys.
 * - Interfaces: `CachedFrontier`, `FrontierElement`, `FrontierObservation`.
 * - `FrontierCache`: Per-fingerprint map tracking untried element IDs, signatures, and last visited step index.
 *
 * **How It Works:**
 * `RunMemory` formats tried actions via `formatActionKey` and stores them in `triedActionKeys`. On every browser
 * observation, `FrontierCache.update` filters enabled, non-occluded elements against `triedActionKeys` (parsed via
 * `parseActionKey`) so the runner knows which interactive controls on a page state have not yet been exercised.
 */

/** ASCII Unit Separator (`\u001f`) joining segments in composite action keys. */
export const ACTION_KEY_SEP = '\u001f'

/**
 * Serializes a DOM state fingerprint, action type, target identifier/signature, and optional value metadata into a single lookup key.
 *
 * **Working:**
 * Joins `[fp, type, target, extra ?? '']` using `ACTION_KEY_SEP` (`\u001f`).
 *
 * @param parts - Structured key components (`fp`, `type`, `target`, and optional `extra`).
 * @returns Delimited composite action key string.
 */
export function formatActionKey(parts: {
  fp: string
  type: string
  target: string
  extra?: string
}): string {
  return [parts.fp, parts.type, parts.target, parts.extra ?? ''].join(ACTION_KEY_SEP)
}

/**
 * Parses a composite action key back into `{ fp, type, target, extra }`, supporting both `ACTION_KEY_SEP` and legacy `|` formats.
 *
 * **Working:**
 * 1. If `key` contains `ACTION_KEY_SEP`, splits on `\u001f` and validates that `fp` and `type` are non-empty.
 * 2. Otherwise falls back to legacy pipe-delimited (`fp|type|target=val`) parsing, stripping any `=val` or `:val` suffix from `target`.
 * 3. Returns `null` if the string does not match a valid key structure.
 *
 * @param key - Serialized action key from `triedActionKeys`.
 * @returns Parsed `{ fp, type, target, extra }` tuple, or `null` when malformed.
 */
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

/**
 * Tracks untried interactive elements per structural DOM fingerprint across an autonomous run.
 */
export class FrontierCache {
  private readonly states = new Map<string, CachedFrontier>()

  /**
   * Computes and caches the remaining untried, enabled, non-occluded elements for an observation's structural fingerprint.
   *
   * **Working:**
   * 1. Selects `obs.structuralFp || obs.fingerprint` as the state key.
   * 2. Filters `obs.elements` (including clickable non-semantic controls) to those that are enabled, unoccluded, and absent from `triedKeys`.
   * 3. Stores and returns the updated `CachedFrontier` snapshot with `lastVisitedStep = stepIndex`.
   *
   * @param obs - Current DOM observation containing fingerprint(s) and interactive elements.
   * @param triedKeys - Set of serialized action keys already attempted during the run.
   * @param stepIndex - Numeric index of the current execution step.
   * @returns Newly stored `CachedFrontier` entry for the page state.
   */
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

  /**
   * Retrieves the cached frontier snapshot for a given structural or full DOM fingerprint.
   *
   * **Working:**
   * Performs a direct `Map.get(fingerprint)` lookup on `this.states`.
   *
   * @param fingerprint - Structural or observation fingerprint key.
   * @returns Matching `CachedFrontier` if previously visited, or `undefined`.
   */
  get(fingerprint: string): CachedFrontier | undefined {
    return this.states.get(fingerprint)
  }

  /**
   * Returns the list of untried element signatures recorded for a given DOM fingerprint.
   *
   * **Working:**
   * Looks up `fingerprint` in `this.states` and returns `untriedElementSigs` (defaulting to `[]`).
   *
   * @param fingerprint - Structural or observation fingerprint key.
   * @returns Array of untried element signature strings.
   */
  getUntriedFrontier(fingerprint: string): string[] {
    return this.states.get(fingerprint)?.untriedElementSigs ?? []
  }

  /**
   * Checks whether an element (`sig` or `id`) has already been targeted under fingerprint `fp` in `triedKeys`.
   *
   * **Working:**
   * Iterates `triedKeys`, parses each entry with `parseActionKey`, and returns `true` when `parsed.fp === fp`
   * and `parsed.target` matches either `sig` or `id`.
   *
   * @param fp - Active structural/observation fingerprint.
   * @param sig - Stable structural signature of the candidate element.
   * @param id - Ephemeral `agentId` (`eN`) of the candidate element.
   * @param triedKeys - Set of serialized action keys attempted so far.
   * @returns `true` if the element was already targeted on this fingerprint; `false` otherwise.
   */
  private hasTriedElement(fp: string, sig: string, id: string, triedKeys: Set<string>): boolean {
    for (const key of triedKeys) {
      const parsed = parseActionKey(key)
      if (!parsed || parsed.fp !== fp) continue
      if (parsed.target === sig || parsed.target === id) return true
    }
    return false
  }
}
