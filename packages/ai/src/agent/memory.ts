import type { AgentAction, AgentDecision, ChecklistItem, Finding, TestScope } from '@testing-agent/shared'

export interface StepSummary {
  stepId: string
  thought: string
  actions: string[]
  verdict: 'met' | 'not_met' | 'unclear'
  url: string
}

export type AgentHint = 'stuck' | 'stale_handle' | 'policy_block'

export class RunMemory {
  readonly scope: TestScope
  readonly visitedFingerprints = new Set<string>()
  readonly triedActionKeys = new Set<string>()
  readonly findingTitles: string[] = []
  readonly recentSteps: StepSummary[] = []
  private readonly failedStepIds = new Set<string>()
  private consecutiveStalls = 0
  private forcedChanges = 0
  private activeItemId: string | undefined

  constructor(scope: TestScope) {
    this.scope = structuredClone(scope)
  }

  item(id?: string): ChecklistItem | undefined {
    if (!id) return undefined
    return this.scope.items.find((i) => i.id === id)
  }

  actionKey(fingerprint: string, a: AgentAction): string {
    const target = 'agentId' in a ? a.agentId : 'path' in a ? a.path : 'formAgentId' in a ? a.formAgentId : ''
    return `${fingerprint}|${a.type}|${target}`
  }

  alreadyTried(fingerprint: string, a: AgentAction): boolean {
    if (a.type === 'finish' || a.type === 'goBack' || a.type === 'scroll') return false
    return this.triedActionKeys.has(this.actionKey(fingerprint, a))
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

  record(
    preFingerprint: string,
    actions: AgentAction[],
    postFingerprint: string,
    verdict: 'met' | 'not_met' | 'unclear',
    decision: AgentDecision,
    stepId: string,
    url: string
  ) {
    for (const a of actions) {
      this.triedActionKeys.add(this.actionKey(preFingerprint, a))
    }
    const isNewState = !this.visitedFingerprints.has(postFingerprint)
    this.visitedFingerprints.add(preFingerprint)
    this.visitedFingerprints.add(postFingerprint)

    const madeProgress = isNewState || decision.itemUpdates.length > 0
    if (madeProgress) {
      this.consecutiveStalls = 0
      this.forcedChanges = 0
    } else {
      this.consecutiveStalls++
    }

    if (verdict === 'not_met') {
      this.failedStepIds.add(stepId)
    }
    if (decision.checklistItemId) {
      this.activeItemId = decision.checklistItemId
      const item = this.item(decision.checklistItemId)
      if (item && item.status === 'pending') item.status = 'in_progress'
      if (item && !item.evidenceStepIds.includes(stepId)) {
        item.evidenceStepIds.push(stepId)
      }
    }

    this.recentSteps.push({
      stepId,
      thought: decision.thought,
      actions: actions.map((a) => `${a.type}${'agentId' in a && a.agentId ? `(${a.agentId})` : ''}`),
      verdict,
      url,
    })
    if (this.recentSteps.length > 6) {
      this.recentSteps.shift()
    }
  }

  applyItemUpdates(updates: AgentDecision['itemUpdates']) {
    for (const u of updates) {
      const item = this.item(u.itemId)
      if (!item) continue
      // Only allow marking passed if there is at least one evidence step and the latest evidence step did not fail
      const lastStepId = item.evidenceStepIds[item.evidenceStepIds.length - 1]
      if (u.status === 'passed' && (!lastStepId || this.failedStepIds.has(lastStepId))) {
        if (item.status === 'pending') item.status = 'in_progress'
        continue
      }
      item.status = u.status
    }
  }

  checkStall(): 'stuck' | 'force_change' | null {
    if (this.consecutiveStalls < 3) return null
    this.consecutiveStalls = 0
    this.forcedChanges++
    if (this.activeItemId) {
      const active = this.item(this.activeItemId)
      if (active && active.status === 'in_progress') active.status = 'blocked'
    }
    if (this.forcedChanges >= 2) return 'stuck'
    return 'force_change'
  }

  recordFindings(findings: Finding[]) {
    for (const f of findings) this.addFindingTitle(`[${f.category}] ${f.title}`)
  }
}

