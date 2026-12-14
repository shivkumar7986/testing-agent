/**
 * @file Autonomous Run State, Checklist State Machine, and Guardrail Memory
 *
 * **Purpose:**
 * Maintains the mutable per-run memory (`RunMemory`), checklist item classification (`inferItemKind`),
 * form/dialog container signature builder (`buildContainerSig`), and strict state-transition guardrails
 * preventing premature passes, duplicate zero-change actions, and unrecoverable stall loops.
 *
 * **Key Contents:**
 * - Types & interfaces: `StepSummary`, `AgentHint`, `SubmissionLedgerEntry`, `TransitionOptions`.
 * - Helper functions: `buildContainerSig`, `inferItemKind`, `stepNumericIndex` (internal).
 * - `RunMemory`: Tracks visited DOM fingerprints, tried action keys, click locks with TTL, validation/submission ledgers,
 *   evidence step IDs, stall counters, and checklist status transitions.
 *
 * **How It Works:**
 * Initialized with a cloned `TestScope` at the start of an autonomous run. After each browser step,
 * `RunMemory.record` logs step outcomes, updates zero-change action locks, enforces per-item step limits,
 * validates model-proposed `itemUpdates` via `applyItemUpdates`, and advances stall detection (`checkStall`).
 */
import type {
  AgentAction,
  AgentDecision,
  ChecklistItem,
  ChecklistItemKind,
  Finding,
  TestScope,
} from '@testing-agent/shared'
import { formatActionKey } from './cache'

/** Condensed summary of a single executed step fed into recent-step LLM context. */
export interface StepSummary {
  stepId: string
  thought: string
  actions: string[]
  verdict: 'met' | 'not_met' | 'unclear'
  diff?: string
  detail?: string
  url: string
}

/** Runtime guardrail signal surfaced to the LLM when the runner detects loops or blocks. */
export type AgentHint = 'stuck' | 'stale_handle' | 'policy_block'

const LEGACY_FORM_VALIDATION_RE =
  /\b(validat\w*|invalid\s+(?:format|input|email|password|data|creds?|credentials)|empty\s+(?:form|field|submit|submission)|required\s+field|negative\s+(?:test|check|case|validat\w*)|form\s+error|validation\s+error|shows?\s+(?:validation\s+)?errors?)\b/i
const LEGACY_FORM_SUBMIT_RE =
  /\b(submit|submission|register|registration|sign\s*up|create\s+account|confirm|confirmation|save\s+changes|apply|application)\b/i
const EXPLICIT_UPLOAD_REQ_RE =
  /\b(?:upload(?:ed|ing)?|attach(?:ed|ing)?)\s+(?:an?\s+|the\s+|new\s+|at\s+least\s+\d+\s+)?(?:image|photo|picture|avatar|thumbnail|cover|banner|file|pdf|resume|document)s?\b|\b(?:with|and)\s+(?:an?\s+)?uploaded\s+(?:image|photo|picture|file|pdf|resume|document)\b/i
const INTERACTIVE_ACTION_ITEM_RE =
  /\b(public|front[- ]?end|live\s+(?:site|page|post|blog|view)|preview|sort|filter|search|upload|delete|remove|create|add|edit|view\s+(?:post|page|blog|live|site))\b/i

/**
 * Builds a canonical container signature pairing the page pathname with the active dialog title, form ID, or `'main'`.
 *
 * **Working:**
 * 1. Normalizes `pathname` to `'/'` when empty.
 * 2. Picks the trimmed `dialogTitle`, `formId`, or `'main'` fallback.
 * 3. Returns `${p}|${scope}` for keying validation and form-submission ledgers.
 *
 * @param pathname - URL pathname of the current page.
 * @param dialogTitle - Optional open modal/dialog heading.
 * @param formId - Optional form DOM identifier.
 * @returns Composite container signature string.
 */
export function buildContainerSig(
  pathname: string,
  dialogTitle?: string | null,
  formId?: string | null
): string {
  const p = (pathname || '/').trim() || '/'
  const scope = (dialogTitle || '').trim() || (formId || '').trim() || 'main'
  return `${p}|${scope}`
}

/**
 * Infers a checklist item's semantic `ChecklistItemKind` from its explicit `kind` or legacy title/scenarios/risk heuristics.
 *
 * **Working:**
 * 1. Returns `item.kind` immediately if already set to a value other than `'other'`.
 * 2. Checks destructive risk, error-page checks (`404`/`403`/`500`), and auth keywords (excluding profile/registration).
 * 3. Matches form-validation vs. mutating form-submit patterns, navigation verbs, and safe content/layout checks.
 * 4. Defaults to `'other'` if no specific pattern matches.
 *
 * @param item - Checklist item slice containing `title`, `scenarios`, `risk`, `area`, and optional `kind`.
 * @returns Resolved `ChecklistItemKind`.
 */
export function inferItemKind(
  item: Pick<ChecklistItem, 'title' | 'scenarios' | 'risk' | 'area'> & {
    kind?: ChecklistItemKind
  }
): ChecklistItemKind {
  if (item.kind && item.kind !== 'other') {
    return item.kind
  }
  const title = item.title || ''
  const blob = `${title} ${(item.scenarios || []).join(' ')}`
  if (item.risk === 'destructive') return 'destructive'
  if (/\b(404|403|500|not\s+found|error\s+page|page\s+not\s+found)\b/i.test(blob)) {
    return 'content'
  }
  if (
    /\b(log\s*in|sign\s*in|authenticat\w*|otp|2fa|two[- ]factor|session\s+expir\w*)\b/i.test(title) &&
    !/\b(profile|form|edit|update|complete|improve|regist\w*|sign\s*up)\b/i.test(title)
  ) {
    return 'auth'
  }
  if (LEGACY_FORM_VALIDATION_RE.test(blob)) {
    if (
      item.risk === 'mutating' &&
      LEGACY_FORM_SUBMIT_RE.test(title) &&
      !/\b(empty|invalid|required|negative|validat\w*|error)\b/i.test(title)
    ) {
      return 'form_submit'
    }
    return 'form_validation'
  }
  if (
    item.risk === 'mutating' &&
    (item.area === 'forms' ||
      LEGACY_FORM_SUBMIT_RE.test(blob) ||
      /\b(fill|create|add|edit|update|upload|complete)\b/i.test(title))
  ) {
    return 'form_submit'
  }
  if (
    /\b(navigat\w*|open\s+(?:the\s+)?(?:page|tab|modal|drawer|menu)|redirect|route|go\s+to|visit|click\s+link|pagination|switch\s+tab)\b/i.test(
      title
    )
  ) {
    return 'navigation'
  }
  if (
    item.risk === 'safe' &&
    (item.area === 'layout' ||
      item.area === 'media_links' ||
      /\b(verify|check|display|visible|render|content|dashboard|profile|heading|list|table|search|filter|sort)\b/i.test(
        title
      ))
  ) {
    return 'content'
  }
  return 'other'
}

/**
 * Extracts the numeric sequence number from a step ID string (e.g., `'step-12'` -> `12`).
 *
 * **Working:**
 * Matches the first digit group in `stepId` and converts it to a number, returning `0` if absent.
 *
 * @param stepId - Optional step identifier.
 * @returns Parsed numeric step index, or `0`.
 */
function stepNumericIndex(stepId?: string): number {
  if (!stepId) return 0
  const m = stepId.match(/(\d+)/)
  return m ? Number(m[1]) : 0
}

/** Ledger entry recording a confirmed form submission on a specific container. */
export interface SubmissionLedgerEntry {
  stepId: string
  containerSig: string
  label: string
}

/** Options controlling checklist status transitions in `RunMemory.transition`. */
export interface TransitionOptions {
  stepId?: string
  reason?: string
  force?: boolean
  internal?: boolean
}

/**
 * Mutable per-run state container tracking scope checklist progress, action deduplication,
 * validation/submission ledgers, failure counts, and stall detection.
 */
export class RunMemory {
  readonly scope: TestScope
  readonly visitedFingerprints = new Set<string>()
  readonly triedActionKeys = new Set<string>()
  readonly findingTitles: string[] = []
  readonly recentSteps: StepSummary[] = []
  readonly validationRuns = new Set<string>()
  readonly submissionLedger: SubmissionLedgerEntry[] = []
  private readonly dirtyFormContainers = new Set<string>()
  private readonly passedStepIds = new Set<string>()
  private readonly failedStepIds = new Set<string>()
  private readonly unclearStepIds = new Set<string>()
  private readonly stepOutcomes = new Map<
    string,
    { verdict: 'met' | 'not_met' | 'unclear'; detail: string; isNavOrAuth: boolean }
  >()
  private readonly zeroChangeAttempts = new Map<string, number>()
  private readonly itemFailureCounts = new Map<string, number>()
  private readonly itemMetAttempts = new Map<string, number>()
  private readonly itemNonMetAttempts = new Map<string, number>()
  private readonly blockedAtStepIdx = new Map<string, number>()
  private readonly clickLockMeta = new Map<
    string,
    { fp: string; target: string; lockedAtStep: number; ttlSteps: number; containerSig: string }
  >()
  private maxRecordedStepIdx = 0
  private recordedStepCounter = 0
  private consecutiveStalls = 0
  private consecutiveNoOpSteps = 0
  private consecutiveScrolls = 0
  private forcedChanges = 0
  private activeItemId: string | undefined
  hasUploadedImage = false
  hasUploadedFileInRun = false
  hasCompletedLogin = false
  hasMutatedNonAuthForm = false

  /**
   * Initializes `RunMemory` with a deep clone of the drafted `TestScope`.
   *
   * **Working:**
   * Clones `scope` via `structuredClone` so checklist mutations stay isolated to this run.
   *
   * @param scope - Initial `TestScope` containing goal, start path, and checklist items.
   */
  constructor(scope: TestScope) {
    this.scope = structuredClone(scope)
  }

  /**
   * Indicates whether `standardChecks` or validation verification has run on at least one container.
   *
   * **Working:**
   * Checks `this.validationRuns.size > 0`.
   *
   * @returns `true` if any container validation run was recorded.
   */
  get hasRanValidationChecks(): boolean {
    return this.validationRuns.size > 0
  }

  /**
   * Indicates whether at least one form submission succeeded and no tracked containers are currently dirty.
   *
   * **Working:**
   * Returns `true` when `submissionLedger` is non-empty and `dirtyFormContainers` is empty.
   *
   * @returns `true` if a clean form submission is on record.
   */
  get hasSubmittedForm(): boolean {
    return this.submissionLedger.length > 0 && this.dirtyFormContainers.size === 0
  }

  /**
   * Records that form validation checks were executed on `containerSig`.
   *
   * **Working:**
   * Adds non-empty `containerSig` to `this.validationRuns`.
   *
   * @param containerSig - Container signature from `buildContainerSig`.
   */
  recordValidationRun(containerSig: string): void {
    if (containerSig) {
      this.validationRuns.add(containerSig)
    }
  }

  /**
   * Checks whether validation checks have been run for a specific container (or any container if omitted).
   *
   * **Working:**
   * Looks up `containerSig` in `validationRuns` when provided, otherwise checks `validationRuns.size > 0`.
   *
   * @param containerSig - Optional container signature to check.
   * @returns `true` if validated.
   */
  hasValidatedContainer(containerSig?: string): boolean {
    return containerSig ? this.validationRuns.has(containerSig) : this.validationRuns.size > 0
  }

  /**
   * Appends a confirmed form submission entry and clears its container from `dirtyFormContainers`.
   *
   * **Working:**
   * Pushes `entry` onto `submissionLedger` and deletes `entry.containerSig` from `dirtyFormContainers`.
   *
   * @param entry - Submission ledger metadata (`stepId`, `containerSig`, `label`).
   */
  recordFormSubmission(entry: SubmissionLedgerEntry): void {
    this.submissionLedger.push(entry)
    this.dirtyFormContainers.delete(entry.containerSig)
  }

  /**
   * Marks a form container as dirty after new edits so prior submissions no longer satisfy subsequent checks.
   *
   * **Working:**
   * Adds `containerSig || 'main'` to `this.dirtyFormContainers`.
   *
   * @param containerSig - Optional container signature (defaults to `'main'`).
   */
  invalidateFormSubmission(containerSig?: string): void {
    this.dirtyFormContainers.add(containerSig || 'main')
  }

  /**
   * Checks whether a specific container (or the run overall) has a clean, un-invalidated form submission.
   *
   * **Working:**
   * When `containerSig` is provided, verifies a matching entry exists in `submissionLedger` and is not in `dirtyFormContainers`;
   * otherwise returns `this.hasSubmittedForm`.
   *
   * @param containerSig - Optional container signature.
   * @returns `true` if a clean submission exists.
   */
  hasSubmittedContainer(containerSig?: string): boolean {
    if (containerSig) {
      return (
        this.submissionLedger.some((e) => e.containerSig === containerSig) &&
        !this.dirtyFormContainers.has(containerSig)
      )
    }
    return this.hasSubmittedForm
  }

  /**
   * Retrieves the detail message from the most recent non-passing evidence step associated with `item`.
   *
   * **Working:**
   * Walks `item.evidenceStepIds` in reverse order and returns the first `stepOutcomes` entry whose verdict is not `'met'` and has non-empty `detail`.
   *
   * @param item - Target `ChecklistItem`.
   * @returns Diagnostic detail string, or `undefined` if none exists.
   */
  getLastNonMetDetailForItem(item: ChecklistItem): string | undefined {
    const ids = item.evidenceStepIds || []
    for (let idx = ids.length - 1; idx >= 0; idx--) {
      const outcome = this.stepOutcomes.get(ids[idx])
      if (outcome && outcome.verdict !== 'met' && outcome.detail) {
        return outcome.detail
      }
    }
    return undefined
  }

  /**
   * Finds a `ChecklistItem` in `this.scope.items` by ID.
   *
   * **Working:**
   * Returns `undefined` when `id` is empty, otherwise searches `this.scope.items`.
   *
   * @param id - Checklist item identifier (e.g., `'chk-1'`).
   * @returns Matching `ChecklistItem`, or `undefined`.
   */
  item(id?: string): ChecklistItem | undefined {
    if (!id) return undefined
    return this.scope.items.find((i) => i.id === id)
  }

  /**
   * Returns the first open (`pending` or `in_progress`) `form_validation` checklist item if the container has not yet been validated.
   *
   * **Working:**
   * 1. Returns `undefined` immediately if `containerSig` (or any container when omitted) is already in `validationRuns`.
   * 2. Scans `this.scope.items` for the first open item whose `inferItemKind(i)` is `'form_validation'`.
   *
   * @param containerSig - Optional active form/modal container signature.
   * @returns Pending/in-progress validation item, or `undefined`.
   */
  getOpenValidationItem(containerSig?: string): ChecklistItem | undefined {
    if (containerSig ? this.validationRuns.has(containerSig) : this.validationRuns.size > 0) {
      return undefined
    }
    return this.scope.items.find(
      (i) =>
        (i.status === 'pending' || i.status === 'in_progress') &&
        inferItemKind(i) === 'form_validation'
    )
  }

  /**
   * Builds a collision-free composite action key used to track repeated/zero-change/blocked actions.
   *
   * **Working:**
   * 1. Keys `standardChecks` by `containerSig || fingerprint`.
   * 2. Otherwise resolves the target (`elementSig`, `agentId`, `path`, or `region`) and optional value/option/checked/key/valueRef metadata.
   * 3. Formats the segments with `formatActionKey`.
   *
   * @param fingerprint - Pre-action DOM state fingerprint.
   * @param a - Candidate `AgentAction`.
   * @param elementSig - Optional stable element signature from observation.
   * @param containerSig - Optional active form/dialog container signature.
   * @returns Delimited action key string.
   */
  actionKey(fingerprint: string, a: AgentAction, elementSig?: string, containerSig?: string): string {
    if (a.type === 'standardChecks') {
      const sig = containerSig || fingerprint
      return formatActionKey({ fp: sig, type: 'standardChecks', target: sig })
    }
    const target =
      elementSig ||
      ('agentId' in a && a.agentId
        ? a.agentId
        : 'path' in a
          ? a.path
          : 'region' in a && a.region
            ? a.region
            : '')
    const val =
      'value' in a && a.value !== undefined
        ? `v=${a.value}`
        : 'option' in a
          ? `o=${a.option}`
          : 'checked' in a
            ? `c=${a.checked}`
            : ''
    const refOrKey =
      'key' in a ? `k=${a.key}` : 'valueRef' in a && a.valueRef ? `r=${a.valueRef}` : ''
    const extra = [val, refOrKey].filter(Boolean).join('&')
    return formatActionKey({ fp: fingerprint, type: a.type, target, extra })
  }

  /**
   * Expires click locks whose step TTL (`ttlSteps`) has elapsed so controls can be retried after page progress.
   *
   * **Working:**
   * Iterates `clickLockMeta` and removes entries where `recordedStepCounter - lockedAtStep >= ttlSteps` from `clickLockMeta`, `triedActionKeys`, and `zeroChangeAttempts`.
   */
  private pruneExpiredClickLocks(): void {
    for (const [key, meta] of this.clickLockMeta.entries()) {
      if (this.recordedStepCounter - meta.lockedAtStep >= meta.ttlSteps) {
        this.clickLockMeta.delete(key)
        this.triedActionKeys.delete(key)
        this.zeroChangeAttempts.delete(key)
      }
    }
  }

  /**
   * Determines whether an action should be skipped because it was already tried/locked on the current state.
   *
   * **Working:**
   * 1. Allows up to 8 consecutive `scroll` actions and never blocks `finish`, `goBack`, `request_credentials`, `request_otp`, or `listMore`.
   * 2. Prunes expired click locks for `click` actions.
   * 3. Checks membership of `this.actionKey(...)` in `triedActionKeys`.
   *
   * @param fingerprint - Current DOM state fingerprint.
   * @param a - Candidate `AgentAction`.
   * @param elementSig - Optional stable element signature.
   * @param containerSig - Optional active container signature.
   * @returns `true` if the action is locked/already tried.
   */
  alreadyTried(fingerprint: string, a: AgentAction, elementSig?: string, containerSig?: string): boolean {
    if (a.type === 'scroll') return this.consecutiveScrolls >= 8
    if (
      a.type === 'finish' ||
      a.type === 'goBack' ||
      a.type === 'request_credentials' ||
      a.type === 'request_otp' ||
      a.type === 'listMore'
    ) {
      return false
    }
    if (a.type === 'click') {
      this.pruneExpiredClickLocks()
    }
    return this.triedActionKeys.has(this.actionKey(fingerprint, a, elementSig, containerSig))
  }

  /**
   * Immediately locks an action key in `triedActionKeys` (with a 3-step TTL metadata entry for clicks).
   *
   * **Working:**
   * Computes `actionKey`, adds it to `triedActionKeys`, and records `clickLockMeta` when `a.type === 'click'`.
   *
   * @param fingerprint - Current DOM state fingerprint.
   * @param a - Blocked or non-progressing `AgentAction`.
   * @param elementSig - Optional stable element signature.
   * @param containerSig - Optional active container signature.
   */
  markHardBlocked(fingerprint: string, a: AgentAction, elementSig?: string, containerSig?: string): void {
    const key = this.actionKey(fingerprint, a, elementSig, containerSig)
    this.triedActionKeys.add(key)
    if (a.type === 'click') {
      this.clickLockMeta.set(key, {
        fp: fingerprint,
        target: elementSig || a.agentId,
        lockedAtStep: this.recordedStepCounter,
        ttlSteps: 3,
        containerSig: containerSig || '',
      })
    }
  }

  /**
   * Clears active click locks when the structural DOM, dialog state, or mutated form container changes.
   *
   * **Working:**
   * 1. Prunes expired click locks first.
   * 2. Iterates `clickLockMeta` and deletes locks when a dialog changed, the structural fingerprint moved away from the locked fingerprint, or the same container mutated.
   *
   * @param opts - Pre/post structural fingerprints, dialog change flag, and optional mutated container signature.
   */
  invalidateClickLocks(opts: {
    preStructuralFp: string
    postStructuralFp: string
    dialogChanged: boolean
    mutatedContainerSig?: string
  }): void {
    this.pruneExpiredClickLocks()
    const structChanged = opts.postStructuralFp !== opts.preStructuralFp
    for (const [key, meta] of this.clickLockMeta.entries()) {
      const sameContainerMutated = Boolean(
        opts.mutatedContainerSig && meta.containerSig && meta.containerSig === opts.mutatedContainerSig
      )
      if (
        opts.dialogChanged ||
        (structChanged && meta.fp === opts.preStructuralFp) ||
        sameContainerMutated
      ) {
        this.clickLockMeta.delete(key)
        this.triedActionKeys.delete(key)
        this.zeroChangeAttempts.delete(key)
      }
    }
  }

  /**
   * Returns how many consecutive zero-change/non-met attempts have been recorded for a given action key.
   *
   * **Working:**
   * Looks up `this.actionKey(...)` in `zeroChangeAttempts`, defaulting to `0`.
   *
   * @param fingerprint - Current DOM state fingerprint.
   * @param a - Candidate `AgentAction`.
   * @param elementSig - Optional stable element signature.
   * @param containerSig - Optional active container signature.
   * @returns Recorded zero-change attempt count.
   */
  getZeroChangeAttempts(
    fingerprint: string,
    a: AgentAction,
    elementSig?: string,
    containerSig?: string
  ): number {
    return this.zeroChangeAttempts.get(this.actionKey(fingerprint, a, elementSig, containerSig)) ?? 0
  }

  /**
   * Appends a short runtime note onto the most recent `StepSummary` action list for LLM visibility.
   *
   * **Working:**
   * If `recentSteps` is non-empty, pushes `[note: ${msg}]` onto the last entry's `actions` array.
   *
   * @param msg - Runtime note message.
   */
  note(msg: string) {
    if (this.recentSteps.length > 0) {
      this.recentSteps[this.recentSteps.length - 1].actions.push(`[note: ${msg}]`)
    }
  }

  /**
   * Adds a unique finding title to `this.findingTitles` for prompt context deduplication.
   *
   * **Working:**
   * Pushes `title` only if it is not already present in `this.findingTitles`.
   *
   * @param title - Formatted `[category] title` finding label.
   */
  addFindingTitle(title: string) {
    if (!this.findingTitles.includes(title)) {
      this.findingTitles.push(title)
    }
  }

  /**
   * Marks a step ID as passed in the internal step-outcome sets.
   *
   * **Working:**
   * Adds `stepId` to `passedStepIds` and removes it from `failedStepIds` and `unclearStepIds`.
   *
   * @param stepId - Step identifier to mark as passed.
   */
  markStepPassed(stepId: string) {
    this.passedStepIds.add(stepId)
    this.failedStepIds.delete(stepId)
    this.unclearStepIds.delete(stepId)
  }

  /**
   * Transitions a checklist item's status while enforcing evidence, monotonic-progress, and unblocking invariants.
   *
   * **Working:**
   * 1. Resolves the item and attaches `opts.stepId` to `evidenceStepIds` (unless `opts.internal`).
   * 2. Unless `opts.force` is true, blocks invalid transitions (e.g., reverting a passed auth/submit item back to `in_progress`, or unblocking a `blocked` item without a newer passing step).
   * 3. Updates `status`, records `blockedAtStepIdx` when entering `'blocked'`, and updates/clears `note`.
   *
   * @param itemId - Target checklist item ID.
   * @param to - Desired next `ChecklistItem['status']`.
   * @param opts - Optional step ID, note reason, `force` bypass, and `internal` flag.
   * @returns `true` if `item.status` actually changed; `false` otherwise.
   */
  transition(
    itemId: string,
    to: ChecklistItem['status'],
    opts: TransitionOptions = {}
  ): boolean {
    const item = this.item(itemId)
    if (!item) return false
    const stepIdx = stepNumericIndex(opts.stepId)

    if (opts.stepId && !opts.internal && !item.evidenceStepIds.includes(opts.stepId)) {
      item.evidenceStepIds.push(opts.stepId)
    }

    if (!opts.force) {
      if (item.status === 'passed' && to === 'in_progress') {
        if (opts.internal || !opts.stepId || !this.failedStepIds.has(opts.stepId)) {
          return false
        }
        const itemKind = inferItemKind(item)
        const keepPassed =
          (itemKind === 'auth' && this.hasCompletedLogin) ||
          (itemKind === 'form_submit' && this.hasSubmittedForm)
        if (keepPassed) return false
      }

      if (item.status === 'blocked' && to === 'passed') {
        const blockedIdx = this.blockedAtStepIdx.get(item.id) ?? 0
        const hasBlockingFailureAfter = item.evidenceStepIds.some(
          (id) =>
            stepNumericIndex(id) >= stepIdx &&
            (this.failedStepIds.has(id) || this.unclearStepIds.has(id))
        )
        if (
          opts.internal ||
          !opts.stepId ||
          !this.passedStepIds.has(opts.stepId) ||
          stepIdx <= blockedIdx ||
          hasBlockingFailureAfter
        ) {
          return false
        }
      }

      if (item.status === 'blocked' && to === 'in_progress') {
        if (opts.internal || !opts.stepId || !this.passedStepIds.has(opts.stepId)) {
          return false
        }
      }
    }

    if (item.status === to) {
      if (opts.reason !== undefined) {
        const clipped = opts.reason.slice(0, 200)
        if (clipped !== item.note) item.note = clipped
      }
      return false
    }

    item.status = to
    if (to === 'blocked') {
      this.blockedAtStepIdx.set(item.id, Math.max(stepIdx, this.maxRecordedStepIdx))
    }
    if (opts.reason !== undefined) {
      item.note = opts.reason.slice(0, 200)
    } else if (to === 'in_progress') {
      item.note = undefined
    }
    return true
  }

  /**
   * Credits an interactive or automatic login flow as passed and transitions open `auth` checklist items to `in_progress`.
   *
   * **Working:**
   * 1. Sets `hasCompletedLogin = true` and marks `stepId` passed.
   * 2. Records a `'met'` `isNavOrAuth: true` outcome in `stepOutcomes`.
   * 3. Transitions all pending/in-progress `auth` checklist items with `stepId` as evidence.
   *
   * @param stepId - Step identifier that completed authentication.
   */
  creditLoginStep(stepId: string) {
    this.hasCompletedLogin = true
    this.markStepPassed(stepId)
    const existingOutcome = this.stepOutcomes.get(stepId)
    this.stepOutcomes.set(stepId, {
      verdict: 'met',
      detail: existingOutcome?.detail || 'Login completed',
      isNavOrAuth: true,
    })
    for (const item of this.scope.items) {
      if ((item.status === 'pending' || item.status === 'in_progress') && inferItemKind(item) === 'auth') {
        this.transition(item.id, 'in_progress', { stepId })
      }
    }
  }

  /**
   * Records a completed execution step into run memory, updating action locks, checklist progress, stall counters, and recent-step history.
   *
   * **Working:**
   * 1. Increments `recordedStepCounter`, prunes expired click locks, and updates `consecutiveNoOpSteps` and `consecutiveScrolls`.
   * 2. Updates `zeroChangeAttempts` and `triedActionKeys` (locking actions after 2 non-progressing attempts, or immediately for `standardChecks`).
   * 3. Tracks visited fingerprints, step verdicts (`passedStepIds`/`failedStepIds`/`unclearStepIds`), and `stepOutcomes`.
   * 4. Advances the active `checklistItemId`, enforcing per-item step ceilings (`maxFormSteps` or `maxStepsPerItem`), and applies `decision.itemUpdates`.
   * 5. Updates `consecutiveStalls` / `forcedChanges` and appends a capped `StepSummary` (max 10 entries) to `recentSteps`.
   *
   * @param preFingerprint - DOM fingerprint captured before the step.
   * @param actions - Executed actions in the step.
   * @param postFingerprint - DOM fingerprint captured after the step.
   * @param verdict - Post-step expectation verdict (`'met'`, `'not_met'`, or `'unclear'`).
   * @param decision - Full `AgentDecision` returned by the LLM.
   * @param stepId - Step identifier (e.g., `'step-1'`).
   * @param url - Page URL after the step.
   * @param maxStepsPerItem - Base maximum step allowance per checklist item (default `8`).
   * @param opts - Optional execution metadata (container signatures, action summaries, rejection notes, internal flag).
   */
  record(
    preFingerprint: string,
    actions: AgentAction[],
    postFingerprint: string,
    verdict: 'met' | 'not_met' | 'unclear',
    decision: AgentDecision,
    stepId: string,
    url: string,
    maxStepsPerItem = 8,
    opts?: {
      skipItemUpdates?: boolean
      rejectionNotes?: string[]
      sigLookup?: (a: AgentAction) => string | undefined
      diff?: string
      actionSummaries?: string[]
      detail?: string
      maxFormSteps?: number
      activeFormContainerSig?: string
      containerSig?: string
      failedAction?: AgentAction
      isNavOrAuthStep?: boolean
      internal?: boolean
    }
  ) {
    const isInternal = Boolean(opts?.internal)
    this.recordedStepCounter++
    this.pruneExpiredClickLocks()
    this.maxRecordedStepIdx = Math.max(this.maxRecordedStepIdx, stepNumericIndex(stepId))

    if (actions.length === 0) {
      this.consecutiveNoOpSteps++
    } else {
      this.consecutiveNoOpSteps = 0
    }

    const effectiveContainerSig = opts?.containerSig || opts?.activeFormContainerSig
    const stateChanged = postFingerprint !== preFingerprint
    const actionsToTrack = opts?.failedAction
      ? [opts.failedAction]
      : verdict !== 'met' && actions.length > 1
        ? [actions[actions.length - 1]]
        : actions
    for (const a of actionsToTrack) {
      if (a.type === 'request_credentials' || a.type === 'request_otp' || a.type === 'listMore') {
        continue
      }
      const elSig = opts?.sigLookup?.(a)
      const key = this.actionKey(preFingerprint, a, elSig, effectiveContainerSig)
      if (a.type === 'standardChecks') {
        this.triedActionKeys.add(key)
      } else if (!stateChanged || verdict !== 'met') {
        const nextCount = (this.zeroChangeAttempts.get(key) ?? 0) + 1
        this.zeroChangeAttempts.set(key, nextCount)
        if (nextCount >= 2) {
          this.triedActionKeys.add(key)
          if (a.type === 'click') {
            this.clickLockMeta.set(key, {
              fp: preFingerprint,
              target: elSig || a.agentId,
              lockedAtStep: this.recordedStepCounter,
              ttlSteps: 3,
              containerSig: effectiveContainerSig || '',
            })
          }
        }
      } else {
        this.zeroChangeAttempts.delete(key)
        this.triedActionKeys.delete(key)
        this.clickLockMeta.delete(key)
      }
    }

    if (actions.length > 0 && actions.every((a) => a.type === 'scroll')) {
      this.consecutiveScrolls++
    } else if (actions.length > 0) {
      this.consecutiveScrolls = 0
    }
    const isNewState = !this.visitedFingerprints.has(postFingerprint)
    this.visitedFingerprints.add(preFingerprint)
    this.visitedFingerprints.add(postFingerprint)

    if (!isInternal) {
      if (verdict === 'met') {
        this.passedStepIds.add(stepId)
      } else if (verdict === 'not_met') {
        this.failedStepIds.add(stepId)
      } else if (verdict === 'unclear') {
        this.unclearStepIds.add(stepId)
      }
    }

    const isNavOrAuth = Boolean(
      opts?.isNavOrAuthStep || actions.some((a) => a.type === 'navigate' || a.type === 'goBack')
    )
    this.stepOutcomes.set(stepId, {
      verdict,
      detail: opts?.detail || opts?.diff || decision.thought,
      isNavOrAuth,
    })

    if (decision.checklistItemId) {
      if (!isInternal && verdict === 'met') {
        this.itemMetAttempts.set(
          decision.checklistItemId,
          (this.itemMetAttempts.get(decision.checklistItemId) ?? 0) + 1
        )
      } else if (isInternal || verdict !== 'met') {
        this.itemNonMetAttempts.set(
          decision.checklistItemId,
          (this.itemNonMetAttempts.get(decision.checklistItemId) ?? 0) + 1
        )
      }
    }

    if (decision.checklistItemId && !isInternal) {
      this.activeItemId = decision.checklistItemId
      const item = this.item(decision.checklistItemId)
      if (item) {
        if (verdict === 'met') {
          this.itemFailureCounts.set(item.id, 0)
        } else {
          this.itemFailureCounts.set(item.id, (this.itemFailureCounts.get(item.id) ?? 0) + 1)
        }
        if (item.status === 'pending') {
          this.transition(item.id, 'in_progress', { stepId })
        } else if (verdict === 'not_met' && item.status === 'passed') {
          this.transition(item.id, 'in_progress', { stepId })
        } else if (!item.evidenceStepIds.includes(stepId)) {
          item.evidenceStepIds.push(stepId)
        }

        const baseLimit = maxStepsPerItem
        const limit =
          item.area === 'forms'
            ? Math.max(baseLimit, opts?.maxFormSteps ?? 20)
            : verdict === 'met' && stateChanged && this.consecutiveStalls === 0
              ? Math.max(baseLimit * 2, 16)
              : baseLimit
        if (
          item.status === 'in_progress' &&
          item.evidenceStepIds.length >= limit &&
          (verdict !== 'met' || item.evidenceStepIds.length > limit)
        ) {
          this.transition(item.id, 'blocked', {
            stepId,
            reason: `Exceeded max ${limit} steps for this item`,
            force: true,
          })
        }
      }
    }

    const accepted = opts?.skipItemUpdates
      ? 0
      : this.applyItemUpdates(decision.itemUpdates, opts?.rejectionNotes, opts?.activeFormContainerSig)
    const metAction =
      verdict === 'met' && actions.some((a) => a.type !== 'scroll' && a.type !== 'hover')
    const madeProgress = isNewState || accepted > 0 || metAction
    if (madeProgress) {
      this.consecutiveStalls = 0
      this.forcedChanges = 0
    } else {
      this.consecutiveStalls++
    }

    this.recentSteps.push({
      stepId,
      thought: decision.thought,
      actions: opts?.actionSummaries?.length
        ? opts.actionSummaries.map((s) => s.slice(0, 120))
        : actions.map((a) => `${a.type}${'agentId' in a && a.agentId ? `(${a.agentId})` : ''}`),
      verdict,
      diff: opts?.diff,
      ...(opts?.detail ? { detail: opts.detail.slice(0, 160) } : {}),
      url,
    })
    if (this.recentSteps.length > 10) {
      this.recentSteps.shift()
    }
  }

  /**
   * Validates and applies LLM-requested checklist item status updates, rejecting unverified `'passed'` claims.
   *
   * **Working:**
   * 1. For each update in `updates`, resolves the target item and its `inferItemKind`.
   * 2. When `u.status === 'passed'`, enforces:
   *    - Read-only `content`/`navigation` items with no evidence yet may adopt the latest passing nav/auth step.
   *    - Latest evidence step must be passing with no newer/same failure or unclear verdict.
   *    - Mutating `auth` items require `hasCompletedLogin`, a submission, or a nav/auth outcome.
   *    - `form_submit` items require a clean `submissionLedger` entry and actual non-auth field mutation when fill/edit keywords apply.
   *    - `form_validation` items require a recorded validation run on the active container.
   * 3. Appends specific guidance to `rejectionNotes` for rejected updates; otherwise applies `transition` and counts accepted updates.
   *
   * @param updates - Array of checklist updates proposed by `AgentDecision.itemUpdates`.
   * @param rejectionNotes - Output array collecting human-readable reasons for rejected `'passed'` updates.
   * @param activeFormContainerSig - Optional container signature of the currently active form/modal.
   * @returns Number of checklist items whose status changed.
   */
  applyItemUpdates(
    updates: AgentDecision['itemUpdates'],
    rejectionNotes: string[] = [],
    activeFormContainerSig?: string
  ): number {
    let accepted = 0
    for (const u of updates) {
      const item = this.item(u.itemId)
      if (!item) continue
      const itemKind = inferItemKind(item)

      if (u.status === 'passed') {
        const ownNonMetCount = this.itemNonMetAttempts.get(item.id) ?? 0
        const ownMetCount = this.itemMetAttempts.get(item.id) ?? 0
        if (ownNonMetCount > 0 && ownMetCount === 0) {
          if (item.status === 'pending') this.transition(item.id, 'in_progress')
          rejectionNotes.push(
            `Cannot mark ${item.id} ("${item.title}") passed because all steps attributed to it failed, were skipped, or were not met. Run a successful step for it OR mark it "failed" / "blocked" honestly.`
          )
          continue
        }

        let lastStepId = item.evidenceStepIds[item.evidenceStepIds.length - 1]
        const itemBlobForAdopt = `${item.title} ${item.scenarios.join(' ')}`
        const isPassiveReadOnlyArea =
          item.area !== 'search_filter_sort' &&
          item.area !== 'pagination' &&
          item.area !== 'tabs_accordions' &&
          item.area !== 'overlays' &&
          item.area !== 'forms' &&
          !INTERACTIVE_ACTION_ITEM_RE.test(itemBlobForAdopt)

        // Only passive read-only content/navigation items with zero failed/skipped attempts may adopt the latest passing nav/login step
        if (!lastStepId && ownNonMetCount === 0 && isPassiveReadOnlyArea && (itemKind === 'content' || itemKind === 'navigation')) {
          const latestNavOrAuthId = Array.from(this.passedStepIds).reduce<string | undefined>(
            (best, id) => {
              const outcome = this.stepOutcomes.get(id)
              if (!outcome?.isNavOrAuth) return best
              return !best || stepNumericIndex(id) >= stepNumericIndex(best) ? id : best
            },
            undefined
          )
          if (latestNavOrAuthId) {
            item.evidenceStepIds.push(latestNavOrAuthId)
            lastStepId = latestNavOrAuthId
          }
        }

        const lastStepIdx = stepNumericIndex(lastStepId)
        const hasNewerOrSameFailure = item.evidenceStepIds.some(
          (id) =>
            stepNumericIndex(id) >= lastStepIdx &&
            (this.failedStepIds.has(id) || this.unclearStepIds.has(id))
        )
        const hasOwnPassingLatest = Boolean(
          lastStepId &&
            this.passedStepIds.has(lastStepId) &&
            !this.failedStepIds.has(lastStepId) &&
            !this.unclearStepIds.has(lastStepId) &&
            !hasNewerOrSameFailure
        )

        if (!hasOwnPassingLatest) {
          if (item.status === 'pending') this.transition(item.id, 'in_progress')
          rejectionNotes.push(
            `Cannot mark ${item.id} ("${item.title}") passed because its latest step failed, was unclear, or has no passing evidence for this item. Either run a successful step for it OR mark it "failed" / "blocked" with a clear note.`
          )
          continue
        }

        if (itemKind === 'auth' && item.risk === 'mutating') {
          const latestOutcome = lastStepId ? this.stepOutcomes.get(lastStepId) : undefined
          const authCompleted =
            this.hasCompletedLogin ||
            this.submissionLedger.length > 0 ||
            Boolean(latestOutcome?.isNavOrAuth)
          if (!authCompleted) {
            if (item.status === 'pending') this.transition(item.id, 'in_progress')
            rejectionNotes.push(
              `Cannot mark ${item.id} ("${item.title}") passed yet — complete login/registration submission and navigate or close the auth modal first.`
            )
            continue
          }
        }

        if (itemKind === 'form_submit') {
          if (
            this.submissionLedger.length === 0 ||
            (activeFormContainerSig && this.dirtyFormContainers.has(activeFormContainerSig))
          ) {
            if (item.status === 'pending') this.transition(item.id, 'in_progress')
            rejectionNotes.push(
              `Cannot mark ${item.id} ("${item.title}") passed — no confirmed form submission was recorded for the current form in this run. If the item was already applied/completed earlier so no form opened, mark it "blocked" with a clear note.`
            )
            continue
          }
          const itemBlob = `${item.title} ${item.scenarios.join(' ')}`
          if (
            item.risk === 'mutating' &&
            /\b(fill|complete|update|edit|improve|better)\b/i.test(itemBlob) &&
            !this.hasMutatedNonAuthForm
          ) {
            if (item.status === 'pending') this.transition(item.id, 'in_progress')
            rejectionNotes.push(
              `Cannot mark ${item.id} ("${item.title}") passed yet — you clicked Submit without actually filling, editing, or uploading any profile/form fields. Update at least one field before submitting.`
            )
            continue
          }
          const itemRequiresUpload = EXPLICIT_UPLOAD_REQ_RE.test(itemBlob)
          const goalRequiresUpload =
            EXPLICIT_UPLOAD_REQ_RE.test(this.scope.goal || '') &&
            this.scope.items.filter((it) => inferItemKind(it) === 'form_submit').length === 1
          if ((itemRequiresUpload || goalRequiresUpload) && !this.hasUploadedFileInRun) {
            if (item.status === 'pending') this.transition(item.id, 'in_progress')
            rejectionNotes.push(
              `Cannot mark ${item.id} ("${item.title}") passed — an explicit image/file upload is required, but no file upload succeeded in this run. Locate and upload to the file input/upload control, or mark the item "blocked" if no upload control exists on that screen.`
            )
            continue
          }
        }

        if (itemKind === 'form_validation') {
          const validatedCurrent = activeFormContainerSig
            ? this.validationRuns.has(activeFormContainerSig)
            : this.validationRuns.size > 0
          if (!validatedCurrent) {
            if (item.status === 'pending') this.transition(item.id, 'in_progress')
            rejectionNotes.push(
              `Cannot mark ${item.id} ("${item.title}") passed yet — run standardChecks with 0 failures or verify a passing validation_error on this form first.`
            )
            continue
          }
        }
      }

      const lastEvStepId = item.evidenceStepIds[item.evidenceStepIds.length - 1]
      const changed = this.transition(item.id, u.status, {
        stepId: u.status === 'passed' ? lastEvStepId : undefined,
        reason: u.note,
        force: u.status !== 'passed',
      })
      if (changed) accepted++
    }
    return accepted
  }

  /**
   * Evaluates consecutive no-op or zero-progress steps to determine whether the run should pivot or terminate as stuck.
   *
   * **Working:**
   * 1. Returns `null` until `consecutiveNoOpSteps >= 3` or `consecutiveStalls >= 4`.
   * 2. Resets the triggered counter, increments `forcedChanges`, and returns `'stuck'` if no-op threshold repeated twice.
   * 3. Blocks `activeItemId` if it has `>= 2` failed attempts while `in_progress`.
   * 4. Returns `'stuck'` if no open checklist items remain or `forcedChanges >= 4`; otherwise `'force_change'`.
   *
   * @returns `'stuck'`, `'force_change'`, or `null` when healthy progress continues.
   */
  checkStall(): 'stuck' | 'force_change' | null {
    const noOpThresholdReached = this.consecutiveNoOpSteps >= 3
    if (!noOpThresholdReached && this.consecutiveStalls < 4) return null
    if (noOpThresholdReached) {
      this.consecutiveNoOpSteps = 0
      this.consecutiveStalls = 0
      this.forcedChanges++
      if (this.forcedChanges >= 2) return 'stuck'
    } else {
      this.consecutiveStalls = 0
      this.forcedChanges++
    }
    if (this.activeItemId) {
      const active = this.item(this.activeItemId)
      const failCount = this.itemFailureCounts.get(this.activeItemId) ?? 0
      if (active && active.status === 'in_progress' && failCount >= 2) {
        this.transition(this.activeItemId, 'blocked', {
          reason: 'Blocked after repeated failed attempts without progress',
          force: true,
        })
      }
    }
    const hasOpen = this.scope.items.some((i) => i.status === 'pending' || i.status === 'in_progress')
    if (!hasOpen || this.forcedChanges >= 4) return 'stuck'
    return 'force_change'
  }

  /**
   * Registers non-info, non-noise finding titles in `this.findingTitles` so the LLM avoids duplicate reporting.
   *
   * **Working:**
   * Filters out `'info'` findings, `'Page error after action:'` wrappers, and passive non-semantic clickable notices,
   * then calls `addFindingTitle` with `[category] title`.
   *
   * @param findings - Newly collected `Finding` objects from detectors, verifiers, or model output.
   */
  recordFindings(findings: Finding[]) {
    for (const f of findings) {
      if (f.severity === 'info') continue
      if (f.title.startsWith('Page error after action:')) continue
      if (/non-semantic\s+clickable/i.test(f.title)) continue
      this.addFindingTitle(`[${f.category}] ${f.title}`)
    }
  }
}
