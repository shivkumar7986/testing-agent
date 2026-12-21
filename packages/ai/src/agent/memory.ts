// Mutable per-run memory: checklist state machine, action/click locks, validation/submission ledgers, and stall detection.
// Edit this file when tuning checklist pass/block guardrails, item kind inference, or stall thresholds.

import type {
  AgentAction,
  AgentDecision,
  ChecklistItem,
  ChecklistItemKind,
  Finding,
  TestScope,
} from '@testing-agent/shared'
import { formatActionKey } from './cache'

// --- Types ---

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

/** Result returned by a deterministic pass gate before allowing an item to become `'passed'`. */
export interface PassGateDecision {
  allowed: boolean
  downgradeTo: 'in_progress' | 'failed' | 'blocked'
  reason: string
  nudge?: string
}

/** Predicate evaluated on every `'passed'` transition to enforce deterministic proof contracts. */
export type PassGateFn = (itemId: string) => PassGateDecision

// --- Helpers ---

const LEGACY_FORM_VALIDATION_RE =
  /\b(validat\w*|invalid\s+(?:format|input|email|password|data|creds?|credentials)|empty\s+(?:form|field|submit|submission)|required\s+field|negative\s+(?:test|check|case|validat\w*)|form\s+error|validation\s+error|shows?\s+(?:validation\s+)?errors?)\b/i
const LEGACY_FORM_SUBMIT_RE =
  /\b(submit|submission|register|registration|sign\s*up|create\s+account|confirm|confirmation|save\s+changes|apply|application)\b/i
const EXPLICIT_UPLOAD_REQ_RE =
  /\b(?:upload(?:ed|ing)?|attach(?:ed|ing)?)\s+(?:an?\s+|the\s+|new\s+|at\s+least\s+\d+\s+)?(?:image|photo|picture|avatar|thumbnail|cover|banner|file|pdf|resume|document)s?\b|\b(?:with|and)\s+(?:an?\s+)?uploaded\s+(?:image|photo|picture|file|pdf|resume|document)\b/i
const INTERACTIVE_ACTION_ITEM_RE =
  /\b(public|front[- ]?end|live\s+(?:site|page|post|blog|view)|preview|sort|filter|search|upload|delete|remove|create|add|edit|view\s+(?:post|page|blog|live|site)|click(?:ing)?\s+(?:on\s+)?(?:a|the|each|any)|interact(?:ing|ive)?\s+with|paginat\w*|dropdown|toggle)\b/i

/** Normalizes a URL or path to a lowercase trailing-slash-stripped route path for same-page evidence matching. */
function normalizeStepRoute(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
  } catch {
    return rawUrl.split('?')[0].split('#')[0].replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
  }
}

/** Builds a canonical `pathname|scope` key for tracking per-form validation and submission state. */
export function buildContainerSig(
  pathname: string,
  dialogTitle?: string | null,
  formId?: string | null
): string {
  const p = (pathname || '/').trim() || '/'
  const scope = (dialogTitle || '').trim() || (formId || '').trim() || 'main'
  return `${p}|${scope}`
}

/** Resolves a checklist item's semantic kind, falling back to title/scenario/risk heuristics when unset or `'other'`. */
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

/** Extracts the numeric step index from a step ID (e.g., `'step-12'` -> `12`). */
function stepNumericIndex(stepId?: string): number {
  if (!stepId) return 0
  const m = stepId.match(/(\d+)/)
  return m ? Number(m[1]) : 0
}

const ACTION_CYCLE_BUFFER_LIMIT = 12

/** Builds a compact `${preFp}|${actionTypesAndTargets}` signature for rolling cycle detection. */
function buildStepActionSig(
  preFingerprint: string,
  actions: AgentAction[],
  sigLookup?: (a: AgentAction) => string | undefined
): string {
  const parts = actions.map((a) => {
    const target =
      sigLookup?.(a) ||
      ('agentId' in a && a.agentId
        ? a.agentId
        : 'direction' in a
          ? a.direction
          : 'path' in a
            ? a.path
            : 'key' in a
              ? a.key
              : 'region' in a && a.region
                ? a.region
                : '')
    return target ? `${a.type}(${target})` : a.type
  })
  return `${preFingerprint}|${parts.join(',')}`
}

/** Returns the repeating 2-step or 3-step action pattern when it repeats >= 3 times in `sigs`. */
function detectRepeatingCycle(sigs: string[]): string[] | null {
  for (const len of [2, 3]) {
    if (sigs.length < len * 3) continue
    const tail = sigs.slice(-len * 3)
    const pattern = tail.slice(0, len)
    if (new Set(pattern).size < 2) continue
    if (tail.every((s, idx) => s === pattern[idx % len])) return pattern
  }
  for (const len of [3, 2]) {
    if (sigs.length < len * 3) continue
    const pattern = sigs.slice(-len)
    if (new Set(pattern).size < 2) continue
    let matches = 0
    let i = 0
    while (i <= sigs.length - len) {
      let equal = true
      for (let j = 0; j < len; j++) {
        if (sigs[i + j] !== pattern[j]) {
          equal = false
          break
        }
      }
      if (equal) {
        matches++
        i += len
      } else {
        i++
      }
    }
    if (matches >= 3) return pattern
  }
  return null
}

// --- Run Memory ---

/** Tracks checklist progress, action/click locks, validation/submission ledgers, and stall state for a run. */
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
  private readonly internalStepIds = new Set<string>()
  private lastStepUrl?: string
  private readonly stepOutcomes = new Map<
    string,
    {
      verdict: 'met' | 'not_met' | 'unclear'
      detail: string
      isNavOrAuth: boolean
      url?: string
      isPageInspection?: boolean
      isSubmitOrNav?: boolean
      changedUrl?: boolean
    }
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
  private readonly scrolledRoutes = new Set<string>()
  private forcedChanges = 0
  private readonly recentActionSigs: string[] = []
  private readonly activeCycleSigs = new Set<string>()
  private pendingCycleStall = false
  private cycleStallTriggered = false
  private lastCycleLen = 2
  private stepsSinceCycleForce = 0
  private lastRecordedSubmissionCount = 0
  private activeItemId: string | undefined
  private passGate?: PassGateFn
  onPassDenied?: (itemId: string, decision: PassGateDecision) => void
  hasUploadedImage = false
  hasUploadedFileInRun = false
  hasCompletedLogin = false
  hasMutatedNonAuthForm = false

  constructor(scope: TestScope) {
    this.scope = structuredClone(scope)
  }

  /** Attaches a deterministic pass gate evaluated on every `'passed'` transition (including `force: true`). */
  setPassGate(
    gate: PassGateFn | undefined,
    onDenied?: (itemId: string, decision: PassGateDecision) => void
  ): void {
    this.passGate = gate
    if (onDenied !== undefined) {
      this.onPassDenied = onDenied
    }
  }

  // -- Validation & Submission Ledgers --

  /** True if validation checks ran on at least one form container during this run. */
  get hasRanValidationChecks(): boolean {
    return this.validationRuns.size > 0
  }

  /** True if at least one form submission succeeded and no tracked containers have unsaved edits. */
  get hasSubmittedForm(): boolean {
    return this.submissionLedger.length > 0 && this.dirtyFormContainers.size === 0
  }

  /** Marks `containerSig` as having completed form validation checks. */
  recordValidationRun(containerSig: string): void {
    if (containerSig) {
      this.validationRuns.add(containerSig)
    }
  }

  /** Checks whether `containerSig` (or any container when omitted) has been validated. */
  hasValidatedContainer(containerSig?: string): boolean {
    return containerSig ? this.validationRuns.has(containerSig) : this.validationRuns.size > 0
  }

  /** Records a confirmed form submission and clears its container's dirty flag. */
  recordFormSubmission(entry: SubmissionLedgerEntry): void {
    this.submissionLedger.push(entry)
    this.dirtyFormContainers.delete(entry.containerSig)
  }

  /** Marks a form container dirty after edits so earlier submissions no longer satisfy new checks. */
  invalidateFormSubmission(containerSig?: string): void {
    this.dirtyFormContainers.add(containerSig || 'main')
  }

  /** Checks whether `containerSig` (or the run overall) has a clean, un-invalidated submission. */
  hasSubmittedContainer(containerSig?: string): boolean {
    if (containerSig) {
      return (
        this.submissionLedger.some((e) => e.containerSig === containerSig) &&
        !this.dirtyFormContainers.has(containerSig)
      )
    }
    return this.hasSubmittedForm
  }

  /** Returns the detail text from the latest non-passing evidence step linked to `item`. */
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

  /** Finds a checklist item in `this.scope.items` by ID. */
  item(id?: string): ChecklistItem | undefined {
    if (!id) return undefined
    return this.scope.items.find((i) => i.id === id)
  }

  /** Returns the first open `form_validation` item if `containerSig` has not yet been validated. */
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

  // -- Action Deduplication & Click Locks --

  /** Builds a collision-free action key for tracking repeated, zero-change, or blocked actions. */
  actionKey(fingerprint: string, a: AgentAction, elementSig?: string, containerSig?: string): string {
    if (a.type === 'standardChecks') {
      const sig = containerSig || fingerprint
      return formatActionKey({ fp: sig, type: 'standardChecks', target: sig })
    }
    if (a.type === 'wait') {
      // Collapse all wait durations into one key per page state so a blank screen allows at most one wait
      return formatActionKey({ fp: fingerprint, type: 'wait', target: 'wait' })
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

  /** Releases click locks whose step TTL has elapsed so controls can be retried after page progress. */
  private pruneExpiredClickLocks(): void {
    for (const [key, meta] of this.clickLockMeta.entries()) {
      if (this.recordedStepCounter - meta.lockedAtStep >= meta.ttlSteps) {
        this.clickLockMeta.delete(key)
        this.triedActionKeys.delete(key)
        this.zeroChangeAttempts.delete(key)
      }
    }
  }

  /** Checks whether an action is currently locked on this page state (always allowing meta/navigation actions). */
  alreadyTried(fingerprint: string, a: AgentAction, elementSig?: string, containerSig?: string): boolean {
    if (a.type === 'scroll') return this.consecutiveScrolls >= 4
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

  /** Locks an action key immediately (click locks auto-expire after 3 steps). */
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

  /** Clears click locks when the structural DOM, dialog state, or active form container changes. */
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

  /** Returns consecutive zero-change/non-met attempt count for an action key. */
  getZeroChangeAttempts(
    fingerprint: string,
    a: AgentAction,
    elementSig?: string,
    containerSig?: string
  ): number {
    return this.zeroChangeAttempts.get(this.actionKey(fingerprint, a, elementSig, containerSig)) ?? 0
  }

  // -- Checklist Transitions & Step Recording --

  /** Appends a short runtime note to the latest `StepSummary` so the LLM sees it next turn. */
  note(msg: string) {
    if (this.recentSteps.length > 0) {
      this.recentSteps[this.recentSteps.length - 1].actions.push(`[note: ${msg}]`)
    }
  }

  /** Adds a unique finding title to `findingTitles` for prompt deduplication. */
  addFindingTitle(title: string) {
    if (!this.findingTitles.includes(title)) {
      this.findingTitles.push(title)
    }
  }

  // Returns the latest passing submit/navigation step for `item` that changed the URL without an active error.
  private findCompletedNavOrSubmitStep(item: ChecklistItem): string | null {
    const kind = inferItemKind(item)
    if (kind !== 'form_submit' && kind !== 'navigation') return null
    const activeErrorRe =
      /website error:|unexpected sign-in\/auth dialog|\b(?:http\s*[45]\d\d|request failed|failed to submit|validation error)\b/i
    for (let i = item.evidenceStepIds.length - 1; i >= 0; i--) {
      const id = item.evidenceStepIds[i]
      if (this.internalStepIds.has(id)) continue
      const outcome = this.stepOutcomes.get(id)
      if (!outcome) continue
      if (
        outcome.verdict === 'not_met' &&
        (outcome.isNavOrAuth || (outcome.isSubmitOrNav && activeErrorRe.test(outcome.detail || '')))
      ) {
        return null
      }
      if (outcome.verdict !== 'met' || activeErrorRe.test(outcome.detail || '')) continue
      if (outcome.changedUrl && outcome.isSubmitOrNav) {
        return id
      }
      if (kind === 'form_submit' && this.submissionLedger.some((e) => e.stepId === id)) {
        return id
      }
    }
    return null
  }

  /** Marks `stepId` as passing and clears any failed/unclear tags on it. */
  markStepPassed(stepId: string) {
    this.passedStepIds.add(stepId)
    this.failedStepIds.delete(stepId)
    this.unclearStepIds.delete(stepId)
  }

  /** Transitions a checklist item's status while enforcing evidence and monotonic-progress guards. */
  transition(
    itemId: string,
    to: ChecklistItem['status'],
    opts: TransitionOptions = {}
  ): boolean {
    const item = this.item(itemId)
    if (!item) return false
    const stepIdx = stepNumericIndex(opts.stepId)

    if (opts.stepId && opts.internal) {
      this.internalStepIds.add(opts.stepId)
    }
    if (opts.stepId && !opts.internal && !item.evidenceStepIds.includes(opts.stepId)) {
      item.evidenceStepIds.push(opts.stepId)
    }

    if (!opts.force) {
      // Prevent reverting an already-passed auth/submit item back to `in_progress`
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

      // Only allow unblocking a `blocked` item to `passed` with a newer passing step and no later failure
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

    let passDenied = false
    // Evaluate deterministic proof gate on every 'passed' transition, even when opts.force is true
    if (to === 'passed' && this.passGate) {
      const decision = this.passGate(itemId)
      if (!decision.allowed) {
        passDenied = true
        to = decision.downgradeTo
        opts = { ...opts, reason: decision.reason }
        this.onPassDenied?.(itemId, decision)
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
    return !passDenied
  }

  /** Credits a completed login step and moves open `auth` checklist items to `in_progress`. */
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

  /** Records an executed step, updating action locks, checklist step budgets, stall counters, and recent history. */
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
      pageHealthy?: boolean
    }
  ) {
    const isGuardrailSkipped =
      actions.length === 0 && (opts?.rejectionNotes?.length ?? 0) > 0
    const isInternal = Boolean(opts?.internal)
    if (isInternal || isGuardrailSkipped) {
      this.internalStepIds.add(stepId)
    }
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
      if (a.type === 'standardChecks' || (a.type === 'wait' && (!stateChanged || verdict !== 'met'))) {
        this.triedActionKeys.add(key)
      } else if (!stateChanged || verdict !== 'met') {
        // Lock an action after 2 consecutive zero-change or non-met attempts (3-step TTL for clicks)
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
    if (
      url &&
      actions.some(
        (a) =>
          (a.type === 'scroll' && a.direction === 'down') ||
          (a.type === 'press' && 'key' in a && /^end$/i.test(String(a.key ?? '')))
      )
    ) {
      this.scrolledRoutes.add(normalizeStepRoute(url))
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
    const isSubmitOrNav = Boolean(
      isNavOrAuth ||
        actions.some(
          (a) =>
            a.type === 'click' ||
            (a.type === 'press' && 'key' in a && /^enter$/i.test(String(a.key ?? '')))
        )
    )
    const prevUrl = this.lastStepUrl
    const changedUrl = Boolean(prevUrl && url && prevUrl.split('#')[0] !== url.split('#')[0])
    if (!isInternal && url) {
      this.lastStepUrl = url
    }
    const isPageInspection = Boolean(!isInternal && verdict === 'met' && actions.length > 0)
    this.stepOutcomes.set(stepId, {
      verdict,
      detail: opts?.detail || opts?.diff || decision.thought,
      isNavOrAuth,
      url,
      isPageInspection,
      isSubmitOrNav,
      changedUrl,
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
        const countedSteps = item.evidenceStepIds.filter((id) => !this.internalStepIds.has(id)).length
        if (
          item.status === 'in_progress' &&
          countedSteps >= limit &&
          (verdict !== 'met' || countedSteps > limit)
        ) {
          const completedStepId = this.findCompletedNavOrSubmitStep(item)
          if (completedStepId) {
            this.transition(item.id, 'passed', {
              stepId: completedStepId,
              reason: `Completed after confirmed ${inferItemKind(item) === 'form_submit' ? 'submission' : 'navigation'} on ${completedStepId}`,
            })
          } else {
            this.transition(item.id, 'blocked', {
              stepId,
              reason: `Exceeded max ${limit} steps for this item`,
              force: true,
            })
          }
        }
      }
    }

    const hasFormMutation = actions.some(
      (a) => a.type === 'fill' || a.type === 'select' || a.type === 'check' || a.type === 'upload'
    )
    const newSubmissionRecorded = this.submissionLedger.length > this.lastRecordedSubmissionCount
    this.lastRecordedSubmissionCount = this.submissionLedger.length

    let stepSig = ''
    let cyclePattern: string[] | null = null
    if (!isInternal && actions.length > 0) {
      if (hasFormMutation || newSubmissionRecorded) {
        this.recentActionSigs.length = 0
        this.activeCycleSigs.clear()
        this.pendingCycleStall = false
        this.cycleStallTriggered = false
        this.stepsSinceCycleForce = 0
      } else {
        if (this.cycleStallTriggered) {
          this.stepsSinceCycleForce++
        }
        stepSig = buildStepActionSig(preFingerprint, actions, opts?.sigLookup)
        this.recentActionSigs.push(stepSig)
        if (this.recentActionSigs.length > ACTION_CYCLE_BUFFER_LIMIT) {
          this.recentActionSigs.shift()
        }
        cyclePattern = detectRepeatingCycle(this.recentActionSigs)
        if (cyclePattern) {
          for (const s of cyclePattern) this.activeCycleSigs.add(s)
          const readyForCycleStall =
            !this.cycleStallTriggered || this.stepsSinceCycleForce >= this.lastCycleLen
          if (!isNewState && readyForCycleStall) {
            this.lastCycleLen = cyclePattern.length
            this.pendingCycleStall = true
          }
        }
      }
    }

    const accepted = opts?.skipItemUpdates
      ? 0
      : this.applyItemUpdates(decision.itemUpdates, opts?.rejectionNotes, opts?.activeFormContainerSig, {
          currentUrl: url,
          pageHealthy: opts?.pageHealthy,
        })
    const inActiveCycle = Boolean(
      stepSig &&
        this.activeCycleSigs.has(stepSig) &&
        !isNewState &&
        !hasFormMutation &&
        !newSubmissionRecorded
    )
    const metAction =
      verdict === 'met' && actions.some((a) => a.type !== 'scroll' && a.type !== 'hover')
    const madeProgress =
      isNewState ||
      hasFormMutation ||
      newSubmissionRecorded ||
      (!cyclePattern && !inActiveCycle && (accepted > 0 || metAction))
    if (madeProgress) {
      this.consecutiveStalls = 0
      this.forcedChanges = 0
      this.pendingCycleStall = false
      if (isNewState || hasFormMutation || newSubmissionRecorded || !inActiveCycle) {
        this.activeCycleSigs.clear()
        this.cycleStallTriggered = false
        this.stepsSinceCycleForce = 0
      }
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

  // Keeps a passed item's note aligned with verdict="met" steps rather than labels from failed/skipped attempts.
  private alignPassedItemNote(item: ChecklistItem, proposedNote?: string): string | undefined {
    const cleanNote = proposedNote?.trim()
    const metOutcomes = item.evidenceStepIds
      .filter((id) => !this.internalStepIds.has(id) && this.passedStepIds.has(id))
      .map((id) => this.stepOutcomes.get(id))
      .filter((o): o is NonNullable<typeof o> => Boolean(o && o.verdict === 'met' && o.detail?.trim()))
    if (metOutcomes.length === 0) return cleanNote
    const latestMetDetail = metOutcomes[metOutcomes.length - 1].detail.trim().slice(0, 200)
    if (!cleanNote) return latestMetDetail

    const nonMetDetails = item.evidenceStepIds
      .filter((id) => this.failedStepIds.has(id) || this.unclearStepIds.has(id))
      .map((id) => this.stepOutcomes.get(id)?.detail || '')
      .filter(Boolean)
    const metActionCorpus = this.recentSteps
      .filter((s) => s.verdict === 'met' && item.evidenceStepIds.includes(s.stepId))
      .flatMap((s) => s.actions)
      .join(' ')
      .toLowerCase()
    const metCorpus = `${metOutcomes.map((o) => o.detail.toLowerCase()).join(' ')} ${metActionCorpus}`
    const nonMetCorpus = nonMetDetails.join(' ').toLowerCase()
    const proposedLabels = Array.from(cleanNote.matchAll(/["']([^"']{3,60})["']/g))
      .map((m) => m[1].trim().toLowerCase())
      .filter(Boolean)
    const citesFailedOnlyLabel = proposedLabels.some(
      (lbl) => nonMetCorpus.includes(lbl) && !metCorpus.includes(lbl)
    )
    const noteLooksLikeFailureOnly =
      /\b(skipped|failed|not\s+found|could\s+not|unable\s+to|did\s+not\s+work)\b/i.test(cleanNote) &&
      !/\b(passed|verified|confirmed|opened|submitted|navigated|updated|completed)\b/i.test(cleanNote)

    if (citesFailedOnlyLabel || noteLooksLikeFailureOnly) {
      return `Verified: ${latestMetDetail}`.slice(0, 200)
    }
    return cleanNote
  }

  /** Applies model-proposed `itemUpdates`, rejecting unverified `'passed'` claims and recording why in `rejectionNotes`. */
  applyItemUpdates(
    updates: AgentDecision['itemUpdates'],
    rejectionNotes: string[] = [],
    activeFormContainerSig?: string,
    ctx?: { currentUrl?: string; pageHealthy?: boolean }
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
          } else if (itemKind === 'content' && ctx?.pageHealthy && ctx.currentUrl) {
            // Allow read-only content checks on a healthy page to adopt a passing inspection step (e.g. scroll) on the same route
            const itemIdx = this.scope.items.findIndex((it) => it.id === item.id)
            const hasPrecedingFormSubmit =
              itemIdx > 0 &&
              this.scope.items.slice(0, itemIdx).some((it) => inferItemKind(it) === 'form_submit')
            if (!hasPrecedingFormSubmit) {
              const targetRoute = normalizeStepRoute(ctx.currentUrl)
              const latestInspectionId = Array.from(this.passedStepIds).reduce<string | undefined>(
                (best, id) => {
                  const outcome = this.stepOutcomes.get(id)
                  if (!outcome?.isPageInspection || !outcome.url) return best
                  if (normalizeStepRoute(outcome.url) !== targetRoute) return best
                  return !best || stepNumericIndex(id) >= stepNumericIndex(best) ? id : best
                },
                undefined
              )
              if (latestInspectionId) {
                item.evidenceStepIds.push(latestInspectionId)
                lastStepId = latestInspectionId
              }
            }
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

      if (
        u.status === 'skipped' &&
        (/pagination/i.test(item.title || '') || item.area === 'pagination')
      ) {
        const route = ctx?.currentUrl ? normalizeStepRoute(ctx.currentUrl) : ''
        const hasScrolledDown = route
          ? this.scrolledRoutes.has(route)
          : this.scrolledRoutes.size > 0
        if (!hasScrolledDown) {
          if (item.status === 'pending') this.transition(item.id, 'in_progress')
          rejectionNotes.push(
            `Cannot skip ${item.id} ("${item.title}") yet — you have not scrolled down to the bottom of the current results page to check for pagination controls. Run { "type": "scroll", "direction": "down" } (or press "End") first.`
          )
          continue
        }
      }

      const lastEvStepId = item.evidenceStepIds[item.evidenceStepIds.length - 1]
      const finalReason =
        u.status === 'passed' ? this.alignPassedItemNote(item, u.note) : u.note
      const changed = this.transition(item.id, u.status, {
        stepId: u.status === 'passed' ? lastEvStepId : undefined,
        reason: finalReason,
        force: u.status !== 'passed',
      })
      if (changed) accepted++
    }
    return accepted
  }

  // -- Stall & Findings Tracking --

  /** Checks consecutive no-op, repeating cycle, or zero-progress steps and returns `'force_change'`, `'stuck'`, or `null`. */
  checkStall(): 'stuck' | 'force_change' | null {
    const noOpThresholdReached = this.consecutiveNoOpSteps >= 3
    const cycleThresholdReached = this.pendingCycleStall
    if (!noOpThresholdReached && !cycleThresholdReached && this.consecutiveStalls < 4) {
      return null
    }
    if (noOpThresholdReached) {
      this.consecutiveNoOpSteps = 0
      this.consecutiveStalls = 0
      this.forcedChanges++
      if (this.forcedChanges >= 2) return 'stuck'
    } else if (cycleThresholdReached) {
      this.pendingCycleStall = false
      this.consecutiveStalls = 0
      this.forcedChanges++
      if (this.cycleStallTriggered || this.forcedChanges >= 2) return 'stuck'
      this.cycleStallTriggered = true
      this.stepsSinceCycleForce = 0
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

  /** Registers non-info, non-noise finding titles in `findingTitles` so the LLM avoids duplicate reports. */
  recordFindings(findings: Finding[]) {
    for (const f of findings) {
      if (f.severity === 'info') continue
      if (f.title.startsWith('Page error after action:')) continue
      if (/non-semantic\s+clickable/i.test(f.title)) continue
      this.addFindingTitle(`[${f.category}] ${f.title}`)
    }
  }
}
