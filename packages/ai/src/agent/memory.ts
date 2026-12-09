import type { AgentAction, AgentDecision, ChecklistItem, Finding, TestScope } from '@testing-agent/shared'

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

const VALIDATION_ITEM_RE = /\bvalidat|\berror|\binvalid\s*format|\bempty\s*submit|\brequired\s*field/i
const PURE_VALIDATION_TITLE_RE =
  /\b(empty|invalid|error|required\s*field|negative\s+validat|form\s+validat)\b/i
const FINAL_SUBMIT_ITEM_RE =
  /\b(submit|submission|register|registration|confirm|success\s+message|confirmation)\b/i

function isPureValidationItem(item: ChecklistItem): boolean {
  const blob = `${item.title} ${item.scenarios.join(' ')}`
  if (!VALIDATION_ITEM_RE.test(blob)) return false
  if (!FINAL_SUBMIT_ITEM_RE.test(blob)) return true
  return PURE_VALIDATION_TITLE_RE.test(item.title) && !FINAL_SUBMIT_ITEM_RE.test(item.title)
}

function isFinalSubmitItem(item: ChecklistItem): boolean {
  const blob = `${item.title} ${item.scenarios.join(' ')}`
  return FINAL_SUBMIT_ITEM_RE.test(blob) && !isPureValidationItem(item)
}

function isLoginOnlyItem(item: ChecklistItem): boolean {
  return (
    /\b(log\s*in|sign\s*in|authenticat\w*)\b/i.test(item.title) &&
    !/\b(profile|form|edit|update|complete|improve|regist|sign\s*up)\b/i.test(item.title)
  )
}

function stepNumericIndex(stepId?: string): number {
  if (!stepId) return 0
  const m = stepId.match(/(\d+)/)
  return m ? Number(m[1]) : 0
}

export class RunMemory {
  readonly scope: TestScope
  readonly visitedFingerprints = new Set<string>()
  readonly triedActionKeys = new Set<string>()
  readonly findingTitles: string[] = []
  readonly recentSteps: StepSummary[] = []
  private readonly passedStepIds = new Set<string>()
  private readonly failedStepIds = new Set<string>()
  private readonly unclearStepIds = new Set<string>()
  private readonly zeroChangeAttempts = new Map<string, number>()
  private consecutiveStalls = 0
  private consecutiveNoOpSteps = 0
  private consecutiveScrolls = 0
  private forcedChanges = 0
  private activeItemId: string | undefined
  hasUploadedImage = false
  hasRanValidationChecks = false
  hasSubmittedForm = false
  hasCompletedLogin = false
  hasMutatedNonAuthForm = false

  constructor(scope: TestScope) {
    this.scope = structuredClone(scope)
  }

  item(id?: string): ChecklistItem | undefined {
    if (!id) return undefined
    return this.scope.items.find((i) => i.id === id)
  }

  getOpenValidationItem(): ChecklistItem | undefined {
    if (this.hasRanValidationChecks) return undefined
    return this.scope.items.find(
      (i) =>
        (i.status === 'pending' || i.status === 'in_progress') &&
        VALIDATION_ITEM_RE.test(`${i.title} ${i.scenarios.join(' ')}`)
    )
  }

  actionKey(fingerprint: string, a: AgentAction, elementSig?: string): string {
    if (a.type === 'standardChecks') return `${fingerprint}|standardChecks`
    const target = elementSig || ('agentId' in a ? a.agentId : 'path' in a ? a.path : '')
    const val =
      'value' in a && a.value !== undefined
        ? `=${a.value}`
        : 'option' in a
          ? `=${a.option}`
          : 'checked' in a
            ? `=${a.checked}`
            : ''
    const extra = 'key' in a ? `:${a.key}` : 'valueRef' in a && a.valueRef ? `=${a.valueRef}` : ''
    return `${fingerprint}|${a.type}|${target}${val}${extra}`
  }

  alreadyTried(fingerprint: string, a: AgentAction, elementSig?: string): boolean {
    if (a.type === 'scroll') return this.consecutiveScrolls >= 8
    if (
      a.type === 'finish' ||
      a.type === 'goBack' ||
      a.type === 'request_credentials' ||
      a.type === 'request_otp'
    ) {
      return false
    }
    return this.triedActionKeys.has(this.actionKey(fingerprint, a, elementSig))
  }

  markHardBlocked(fingerprint: string, a: AgentAction, elementSig?: string): void {
    this.triedActionKeys.add(this.actionKey(fingerprint, a, elementSig))
  }

  getZeroChangeAttempts(fingerprint: string, a: AgentAction, elementSig?: string): number {
    return this.zeroChangeAttempts.get(this.actionKey(fingerprint, a, elementSig)) ?? 0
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

  creditLoginStep(stepId: string) {
    this.hasCompletedLogin = true
    this.markStepPassed(stepId)
    for (const item of this.scope.items) {
      if ((item.status === 'pending' || item.status === 'in_progress') && isLoginOnlyItem(item)) {
        if (!item.evidenceStepIds.includes(stepId)) {
          item.evidenceStepIds.push(stepId)
        }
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
    }
  ) {
    if (actions.length === 0) {
      this.consecutiveNoOpSteps++
    } else {
      this.consecutiveNoOpSteps = 0
    }

    // Only lock an action on preFingerprint if it was standardChecks, or after 2 zero-change/failed attempts.
    // On attempt 1 of a zero-change/failed action, record a count so the caller can issue a soft warning before hard-blocking on attempt 2.
    const stateChanged = postFingerprint !== preFingerprint
    const actionsToTrack = verdict !== 'met' && actions.length > 1 ? [actions[0]] : actions
    for (const a of actionsToTrack) {
      if (a.type === 'request_credentials' || a.type === 'request_otp') continue
      const key = this.actionKey(preFingerprint, a, opts?.sigLookup?.(a))
      if (a.type === 'standardChecks') {
        this.triedActionKeys.add(key)
      } else if (!stateChanged || verdict !== 'met') {
        const nextCount = (this.zeroChangeAttempts.get(key) ?? 0) + 1
        this.zeroChangeAttempts.set(key, nextCount)
        if (nextCount >= 2) {
          this.triedActionKeys.add(key)
        }
      } else {
        this.zeroChangeAttempts.delete(key)
        this.triedActionKeys.delete(key)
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

    if (verdict === 'met') {
      this.passedStepIds.add(stepId)
    } else if (verdict === 'not_met') {
      this.failedStepIds.add(stepId)
    } else if (verdict === 'unclear') {
      this.unclearStepIds.add(stepId)
    }
    if (decision.checklistItemId) {
      this.activeItemId = decision.checklistItemId
      const item = this.item(decision.checklistItemId)
      if (item && item.status === 'pending') item.status = 'in_progress'
      if (
        verdict === 'not_met' &&
        item &&
        item.status === 'passed' &&
        !(isFinalSubmitItem(item) && (isLoginOnlyItem(item) ? this.hasCompletedLogin : this.hasSubmittedForm))
      ) {
        item.status = 'in_progress'
      }
      if (item && !item.evidenceStepIds.includes(stepId)) {
        item.evidenceStepIds.push(stepId)
      }
      const baseLimit = maxStepsPerItem
      const limit =
        item?.area === 'forms'
          ? Math.max(baseLimit, opts?.maxFormSteps ?? 20)
          : verdict === 'met' && stateChanged && this.consecutiveStalls === 0
            ? Math.max(baseLimit * 2, 16)
            : baseLimit
      if (
        item &&
        item.status === 'in_progress' &&
        item.evidenceStepIds.length >= limit &&
        (verdict !== 'met' || item.evidenceStepIds.length > limit)
      ) {
        item.status = 'blocked'
        item.note = `Exceeded max ${limit} steps for this item`
      }
    }

    const accepted = opts?.skipItemUpdates
      ? 0
      : this.applyItemUpdates(decision.itemUpdates, opts?.rejectionNotes)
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

  applyItemUpdates(updates: AgentDecision['itemUpdates'], rejectionNotes: string[] = []): number {
    let accepted = 0
    for (const u of updates) {
      const item = this.item(u.itemId)
      if (!item) continue
      let lastStepId = item.evidenceStepIds[item.evidenceStepIds.length - 1]
      const maxPassedIdx = Array.from(this.passedStepIds).reduce(
        (max, id) => Math.max(max, stepNumericIndex(id)),
        0
      )
      const latestPassedId = Array.from(this.passedStepIds).reduce<string | undefined>(
        (best, id) => (!best || stepNumericIndex(id) >= stepNumericIndex(best) ? id : best),
        undefined
      )
      if (
        u.status === 'passed' &&
        !lastStepId &&
        this.passedStepIds.size > 0 &&
        latestPassedId &&
        ((item.risk === 'safe' && !VALIDATION_ITEM_RE.test(`${item.title} ${item.scenarios.join(' ')}`)) ||
          (isLoginOnlyItem(item) && this.hasCompletedLogin))
      ) {
        item.evidenceStepIds.push(latestPassedId)
        lastStepId = latestPassedId
      }
      const isLastFailedOrUnclear = Boolean(
        lastStepId && (this.failedStepIds.has(lastStepId) || this.unclearStepIds.has(lastStepId))
      )
      const canRecoverFailedOrUnclear =
        isLastFailedOrUnclear &&
        ((isLoginOnlyItem(item) && this.hasCompletedLogin) ||
          (item.risk === 'safe' && this.passedStepIds.size > 0) ||
          maxPassedIdx > stepNumericIndex(lastStepId))
      if (canRecoverFailedOrUnclear && latestPassedId && !item.evidenceStepIds.includes(latestPassedId)) {
        item.evidenceStepIds.push(latestPassedId)
        lastStepId = latestPassedId
      }
      if (
        u.status === 'passed' &&
        (!lastStepId || (isLastFailedOrUnclear && !canRecoverFailedOrUnclear))
      ) {
        if (item.status === 'pending') item.status = 'in_progress'
        rejectionNotes.push(
          `Cannot mark ${item.id} ("${item.title}") passed because its latest step failed, was unclear, or has no passing evidence. Either run a successful step for it OR mark it "failed" / "blocked" with a clear note.`
        )
        continue
      }
      // Enforce submission evidence regardless of item.area (covers both 'forms' and 'overlays' modals)
      if (u.status === 'passed' && item.risk === 'mutating' && isFinalSubmitItem(item)) {
        if (isLoginOnlyItem(item)) {
          if (!this.hasCompletedLogin) {
            if (item.status === 'pending') item.status = 'in_progress'
            rejectionNotes.push(
              `Cannot mark ${item.id} ("${item.title}") passed yet — complete login authentication and reach the authenticated state first.`
            )
            continue
          }
        } else if (!this.hasSubmittedForm) {
          if (item.status === 'pending') item.status = 'in_progress'
          rejectionNotes.push(
            `Cannot mark ${item.id} ("${item.title}") passed — no form submission was performed in this run. If the item was already applied/completed for this account (so no form opened), mark it "blocked" with a clear note stating that it was already applied/completed before this run.`
          )
          continue
        }
      }
      const itemBlob = `${item.title} ${item.scenarios.join(' ')}`
      if (
        u.status === 'passed' &&
        item.risk === 'mutating' &&
        !isLoginOnlyItem(item) &&
        /\b(fill|complete|update|edit|improve|better)\b/i.test(itemBlob) &&
        !this.hasMutatedNonAuthForm
      ) {
        if (item.status === 'pending') item.status = 'in_progress'
        rejectionNotes.push(
          `Cannot mark ${item.id} ("${item.title}") passed yet — you clicked Submit without actually filling, editing, or uploading any profile/form fields. Inspect empty or improvable fields/sections (e.g. bio, skills, uploads, awards) and update at least one field before submitting.`
        )
        continue
      }
      if (
        u.status === 'passed' &&
        !this.hasRanValidationChecks &&
        VALIDATION_ITEM_RE.test(`${item.title} ${item.scenarios.join(' ')}`) &&
        !(this.hasSubmittedForm && isFinalSubmitItem(item))
      ) {
        if (item.status === 'pending') item.status = 'in_progress'
        rejectionNotes.push(
          `Cannot mark ${item.id} ("${item.title}") passed yet — run standardChecks or trigger a validation_error check first.`
        )
        continue
      }
      if (item.status !== u.status) {
        item.status = u.status
        item.note = u.note
        accepted++
      }
    }
    return accepted
  }

  checkStall(): 'stuck' | 'force_change' | null {
    const noOpThresholdReached = this.consecutiveNoOpSteps >= 3
    if (!noOpThresholdReached && this.consecutiveStalls < 4) return null
    if (noOpThresholdReached) {
      this.consecutiveNoOpSteps = 0
      this.consecutiveStalls = 0
    }
    this.consecutiveStalls = 0
    this.forcedChanges++
    if (this.activeItemId) {
      const active = this.item(this.activeItemId)
      if (active && active.status === 'in_progress') active.status = 'blocked'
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
