import type {
  AgentAction,
  AgentDecision,
  ChecklistItem,
  ChecklistItemKind,
  Finding,
  TestScope,
} from '@testing-agent/shared'
import { formatActionKey } from './cache'

export interface StepSummary {
  stepId: string
  thought: string
  actions: string[]
  verdict: 'met' | 'not_met' | 'unclear'
  diff?: string
  detail?: string
  url: string
}

export type AgentHint = 'stuck' | 'stale_handle' | 'policy_block'

const LEGACY_FORM_VALIDATION_RE =
  /\b(validat\w*|invalid\s+(?:format|input|email|password|data|creds?|credentials)|empty\s+(?:form|field|submit|submission)|required\s+field|negative\s+(?:test|check|case|validat\w*)|form\s+error|validation\s+error|shows?\s+(?:validation\s+)?errors?)\b/i
const LEGACY_FORM_SUBMIT_RE =
  /\b(submit|submission|register|registration|sign\s*up|create\s+account|confirm|confirmation|save\s+changes|apply|application)\b/i

export function buildContainerSig(
  pathname: string,
  dialogTitle?: string | null,
  formId?: string | null
): string {
  const p = (pathname || '/').trim() || '/'
  const scope = (dialogTitle || '').trim() || (formId || '').trim() || 'main'
  return `${p}|${scope}`
}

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

function stepNumericIndex(stepId?: string): number {
  if (!stepId) return 0
  const m = stepId.match(/(\d+)/)
  return m ? Number(m[1]) : 0
}

export interface SubmissionLedgerEntry {
  stepId: string
  containerSig: string
  label: string
}

export interface TransitionOptions {
  stepId?: string
  reason?: string
  force?: boolean
  internal?: boolean
}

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
  hasCompletedLogin = false
  hasMutatedNonAuthForm = false

  constructor(scope: TestScope) {
    this.scope = structuredClone(scope)
  }

  get hasRanValidationChecks(): boolean {
    return this.validationRuns.size > 0
  }

  get hasSubmittedForm(): boolean {
    return this.submissionLedger.length > 0 && this.dirtyFormContainers.size === 0
  }

  recordValidationRun(containerSig: string): void {
    if (containerSig) {
      this.validationRuns.add(containerSig)
    }
  }

  hasValidatedContainer(containerSig?: string): boolean {
    return containerSig ? this.validationRuns.has(containerSig) : this.validationRuns.size > 0
  }

  recordFormSubmission(entry: SubmissionLedgerEntry): void {
    this.submissionLedger.push(entry)
    this.dirtyFormContainers.delete(entry.containerSig)
  }

  invalidateFormSubmission(containerSig?: string): void {
    this.dirtyFormContainers.add(containerSig || 'main')
  }

  hasSubmittedContainer(containerSig?: string): boolean {
    if (containerSig) {
      return (
        this.submissionLedger.some((e) => e.containerSig === containerSig) &&
        !this.dirtyFormContainers.has(containerSig)
      )
    }
    return this.hasSubmittedForm
  }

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

  item(id?: string): ChecklistItem | undefined {
    if (!id) return undefined
    return this.scope.items.find((i) => i.id === id)
  }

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

  private pruneExpiredClickLocks(): void {
    for (const [key, meta] of this.clickLockMeta.entries()) {
      if (this.recordedStepCounter - meta.lockedAtStep >= meta.ttlSteps) {
        this.clickLockMeta.delete(key)
        this.triedActionKeys.delete(key)
        this.zeroChangeAttempts.delete(key)
      }
    }
  }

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

  getZeroChangeAttempts(
    fingerprint: string,
    a: AgentAction,
    elementSig?: string,
    containerSig?: string
  ): number {
    return this.zeroChangeAttempts.get(this.actionKey(fingerprint, a, elementSig, containerSig)) ?? 0
  }

  note(msg: string) {
    if (this.recentSteps.length > 0) {
      this.recentSteps[this.recentSteps.length - 1].actions.push(`[note: ${msg}]`)
    }
  }

  addFindingTitle(title: string) {
    if (!this.findingTitles.includes(title)) {
      this.findingTitles.push(title)
    }
  }

  markStepPassed(stepId: string) {
    this.passedStepIds.add(stepId)
    this.failedStepIds.delete(stepId)
    this.unclearStepIds.delete(stepId)
  }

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
        let lastStepId = item.evidenceStepIds[item.evidenceStepIds.length - 1]

        // Only read-only content/navigation items with no recorded step yet may adopt the latest passing nav/login step
        if (!lastStepId && (itemKind === 'content' || itemKind === 'navigation')) {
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

  recordFindings(findings: Finding[]) {
    for (const f of findings) {
      if (f.severity === 'info') continue
      if (f.title.startsWith('Page error after action:')) continue
      if (/non-semantic\s+clickable/i.test(f.title)) continue
      this.addFindingTitle(`[${f.category}] ${f.title}`)
    }
  }
}
