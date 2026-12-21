// Passive DOM-verified content checks, finish-rejection diagnostics, and honest status reconciliation.
// Edit this file when adjusting `finish` acceptance/rejection rules, server-error attribution, or item status guards.
import type { AgentAction, AgentDecision, TestScope } from '@testing-agent/shared'
import { inferItemKind, type RunMemory } from '@testing-agent/ai'
import type { SecretVault } from '../index'
import type { AuthController } from '../autonomous/authController'
import type { Budget } from '../autonomous/budget'
import {
  FORWARD_SUBMIT_BTN_RE,
  isClickableObservedElement,
  serializeObservation,
  type Observation,
} from '../autonomous/observe'
import {
  isNativeSubmitOrImageHint,
  type EvidenceLedger,
  type LatchRecord,
} from '../autonomous/proofGate'
import { ACCOUNT_UNVERIFIED_RE } from '../autonomous/verify'
import {
  AUTH_PREREQUISITE_ITEM_NOTE,
  AUTH_PREREQUISITE_PENDING_NOTE,
  hasNonAuthPrimaryGoal,
  isPureAuthOrRegChecklistItem,
} from './authPrerequisiteGuard'
import { buildRenderedPageText, isRegFormSubmitItem, normalizeRoutePath, normalizeSectionKey } from './helpers'
import {
  EXPLICIT_UPLOAD_REQ_RUNNER_RE,
  INTERACTIVE_CONTENT_TITLE_RE,
  INTERACTIVE_OR_FRONTEND_ITEM_RE,
  NEGATIVE_VERIFY_CLAIM_RE,
  NON_PASSIVE_CONTENT_ITEM_RE,
  POSITIVE_VERIFY_CLAIM_RE,
  SERVER_ERROR_CHECK_RE,
  SERVER_ERROR_RE,
  SERVER_OUTAGE_PAGE_RE,
  TITLE_STOP_WORDS,
  type ItemReachState,
  type ItemServerError,
  type PassiveContentCheckInput,
  type RunnerLoopState,
} from './types'

// --- Passive Content Verification & Diagnostics ---

/** Checks all 4 strict guards before passively passing a read-only `content` item on `finish` via real DOM proof. */
export function hasPassiveContentEvidenceOnPage(
  input: PassiveContentCheckInput
): { matched: true; matchedValue: string } | { matched: false } {
  const {
    item,
    itemIndex,
    scopeItems,
    obs,
    decision,
    finishSummary,
    hasSucceededFormSubmit,
    submittedValues,
    renderedPageText,
    hasVisibleError,
    hasItemServerError,
    hasOwnNonMet,
  } = input

  // Guard 1: ONLY read-only kind="content" items that are open, error-free, and non-interactive/non-upload
  if (inferItemKind(item) !== 'content') return { matched: false }
  if (item.risk !== 'safe') return { matched: false }
  if (item.status !== 'pending' && item.status !== 'in_progress') return { matched: false }
  if ((item.evidenceStepIds?.length ?? 0) > 0) return { matched: false }
  if (hasVisibleError || hasItemServerError || hasOwnNonMet) return { matched: false }
  // Do not treat an open form modal as a verified post-submit list/detail view
  if (obs.dialogs.length > 0 && obs.forms.length > 0) return { matched: false }
  if (
    item.area === 'search_filter_sort' ||
    item.area === 'pagination' ||
    item.area === 'tabs_accordions' ||
    item.area === 'overlays'
  ) {
    return { matched: false }
  }
  const itemBlob = `${item.title} ${item.scenarios.join(' ')}`
  if (
    EXPLICIT_UPLOAD_REQ_RUNNER_RE.test(itemBlob) ||
    NON_PASSIVE_CONTENT_ITEM_RE.test(itemBlob) ||
    INTERACTIVE_CONTENT_TITLE_RE.test(item.title)
  ) {
    return { matched: false }
  }

  // Guard 2: Prior form_submit succeeded, and the nearest preceding form_submit item (if any) passed
  if (!hasSucceededFormSubmit) return { matched: false }
  for (let idx = itemIndex - 1; idx >= 0; idx--) {
    if (inferItemKind(scopeItems[idx]) === 'form_submit') {
      if (scopeItems[idx].status !== 'passed') return { matched: false }
      break
    }
  }

  // Guard 4 (strict DOM proof): At least one submitted created entity value appears in rendered page text/labels
  if (!renderedPageText || submittedValues.length === 0) return { matched: false }
  const candidates = [...submittedValues].reverse().sort((a, b) => b.length - a.length)
  const matchedValue = candidates.find((val) => {
    const normVal = val.replace(/\s+/g, ' ').trim().toLowerCase()
    return normVal.length >= 4 && renderedPageText.includes(normVal)
  })
  if (!matchedValue) return { matched: false }

  // Guard 3: Model marked this item passed in itemUpdates OR explicitly claimed verification on this page
  const markedPassedInUpdates = decision.itemUpdates.some(
    (u) => u.itemId === item.id && u.status === 'passed'
  )
  if (markedPassedInUpdates) {
    return { matched: true, matchedValue }
  }

  const claimText = `${decision.thought || ''} ${finishSummary}`.trim()
  if (!claimText || NEGATIVE_VERIFY_CLAIM_RE.test(claimText) || !POSITIVE_VERIFY_CLAIM_RE.test(claimText)) {
    return { matched: false }
  }

  const claimLower = claimText.toLowerCase()
  const normMatched = matchedValue.replace(/\s+/g, ' ').trim().toLowerCase()
  const mentionsItemOrValue =
    decision.checklistItemId === item.id ||
    claimLower.includes(item.id.toLowerCase()) ||
    claimLower.includes(normMatched) ||
    item.title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((w) => w.length >= 4 && !TITLE_STOP_WORDS.has(w) && claimLower.includes(w))

  if (!mentionsItemOrValue) return { matched: false }
  return { matched: true, matchedValue }
}

/** Returns true when the current page has a genuine HTTP 5xx outage or anti-bot challenge blocker. */
export function hasPageBlockingOutageOrChallenge(
  obs: Observation,
  state: Pick<RunnerLoopState, 'documentServerError' | 'findingsByStepId'>
): boolean {
  if (obs.challenge?.detected) return true
  const currentPath = normalizeRoutePath(obs.url, obs.url)
  if (state.documentServerError && state.documentServerError.path === currentPath) {
    return true
  }
  if (SERVER_OUTAGE_PAGE_RE.test(`${obs.title} ${obs.headings.slice(0, 2).join(' ')}`)) {
    return true
  }
  const hasLowContent = Boolean(obs.mainContent?.isEmpty || obs.elements.length <= 5)
  if (hasLowContent) {
    const initFindings = state.findingsByStepId.get('init') ?? []
    if (
      initFindings.some(
        (f) =>
          (f.request && f.request.status >= 500 && f.request.status <= 599) ||
          SERVER_OUTAGE_PAGE_RE.test(`${f.title} ${f.detail}`)
      )
    ) {
      return true
    }
  }
  return false
}

/** Finds the first open (`pending` or `in_progress`) content or layout checklist item. */
export function findOpenContentOrLayoutItem(
  scope: TestScope
): TestScope['items'][number] | undefined {
  return scope.items.find(
    (item) =>
      (item.status === 'pending' || item.status === 'in_progress') &&
      (inferItemKind(item) === 'content' || item.area === 'layout')
  )
}

/** Returns true when a healthy page at 0 recorded steps can run the single bounded scroll inspection fallback. */
export function canTriggerZeroStepScrollFallback(
  obs: Observation,
  memory: RunMemory,
  state: Pick<RunnerLoopState, 'autoScrollFallbackUsed' | 'documentServerError' | 'findingsByStepId'>,
  recordedStepsCount: number
): boolean {
  if (recordedStepsCount > 0 || state.autoScrollFallbackUsed) return false
  if (obs.mainContent?.isEmpty) return false
  if (hasPageBlockingOutageOrChallenge(obs, state)) return false
  return Boolean(findOpenContentOrLayoutItem(memory.scope))
}

/** Formats an actionable per-item reason explaining why an open checklist item blocked `finish`. */
export function describeOpenItemForFinishRejection(
  item: TestScope['items'][number],
  reach: {
    allAttributedNonMet: boolean
    stats?: { met: number; nonMet: number; lastNonMetDetail?: string; lastBlockedReason?: string }
  }
): string {
  const kind = inferItemKind(item)
  const evidenceCount = item.evidenceStepIds?.length ?? 0
  const itemTag = `${item.id} [kind=${kind}, area=${item.area}] ("${item.title}")`
  if (reach.stats?.lastBlockedReason) {
    return `${itemTag} was blocked (${reach.stats.lastBlockedReason}) — try an alternate route/control or mark it "blocked" with that reason before calling finish`
  }
  if (reach.allAttributedNonMet) {
    const detail = reach.stats?.lastNonMetDetail || 'last attributed step was not met'
    return `${itemTag} has no passing step yet (${detail}) — retry/verify it or mark it "failed"/"blocked" with that reason before calling finish`
  }
  if (kind === 'content' && item.area !== 'search_filter_sort' && item.area !== 'pagination' && item.area !== 'tabs_accordions' && item.area !== 'overlays' && evidenceCount === 0) {
    return `${itemTag} has no executed page inspection yet — run { "type": "scroll", "direction": "down" } to inspect below-the-fold sections/listings and capture a screenshot before marking it "passed"`
  }
  if (
    kind === 'navigation' ||
    item.area === 'search_filter_sort' ||
    item.area === 'pagination' ||
    item.area === 'tabs_accordions'
  ) {
    return `${itemTag} requires interaction evidence — focus/fill search, select filter, or click a category/nav/pagination control to verify interactivity before marking it "passed"`
  }
  if (kind === 'form_submit') {
    return `${itemTag} has not been submitted and verified yet — complete form submission or mark it "failed"/"blocked" before calling finish`
  }
  if (kind === 'form_validation') {
    return `${itemTag} has no completed validation check yet — run standardChecks or trigger validation feedback before calling finish`
  }
  if (evidenceCount === 0) {
    return `${itemTag} has not been attempted yet — execute a concrete browser action to verify it or mark it "blocked"/"skipped" with a reason before calling finish`
  }
  return `${itemTag} is still ${item.status} without a confirmed pass — verify it or update its status before calling finish`
}

// --- Honest Status & Server-Error Checks ---

/** Downgrades false-pass checklist items when all attributed steps failed or a required upload never ran. */
export function reconcileHonestItemStatuses(
  memory: RunMemory,
  state: Pick<RunnerLoopState, 'itemStepStats' | 'stepOutcomeById'>,
  goal: string
): boolean {
  let downgradedAny = false
  const formSubmitCount = memory.scope.items.filter(
    (it) => inferItemKind(it) === 'form_submit'
  ).length
  const goalNeedsUpload = EXPLICIT_UPLOAD_REQ_RUNNER_RE.test(goal || '')
  for (const item of memory.scope.items) {
    if (item.status !== 'passed') continue
    const stats = state.itemStepStats.get(item.id)
    const hasMetEvidence = (item.evidenceStepIds ?? []).some(
      (sid) => state.stepOutcomeById.get(sid)?.verdict === 'met'
    )
    if (stats && stats.nonMet > 0 && stats.met === 0 && !hasMetEvidence) {
      const targetStatus = stats.lastBlockedReason ? 'blocked' : 'failed'
      const reasonNote =
        stats.lastBlockedReason ||
        stats.lastNonMetDetail ||
        'All attributed steps failed, were skipped, or were not met'
      memory.transition(item.id, targetStatus, { reason: reasonNote, force: true })
      downgradedAny = true
      continue
    }
    if (inferItemKind(item) === 'form_submit' && !memory.hasUploadedFileInRun) {
      const itemBlob = `${item.title} ${item.scenarios.join(' ')}`
      const requiresUpload =
        EXPLICIT_UPLOAD_REQ_RUNNER_RE.test(itemBlob) ||
        (goalNeedsUpload && formSubmitCount === 1)
      if (requiresUpload) {
        memory.transition(item.id, 'blocked', {
          reason: 'Required image/file upload was not performed in this run',
          force: true,
        })
        downgradedAny = true
      }
    }
  }
  return downgradedAny
}

/** Searches a checklist item's non-met evidence steps for HTTP 5xx or visible server-error findings. */
export function findItemServerError(
  item: TestScope['items'][number],
  obs: Observation,
  finishVisibleErr: string | null | undefined,
  state: Pick<RunnerLoopState, 'stepOutcomeById' | 'findingsByStepId'>
): ItemServerError | undefined {
  const evidenceIds = item.evidenceStepIds ?? []
  for (let idx = evidenceIds.length - 1; idx >= 0; idx--) {
    const sid = evidenceIds[idx]
    const outcome = state.stepOutcomeById.get(sid)
    if (!outcome || outcome.verdict === 'met') continue
    const stepFindings = state.findingsByStepId.get(sid) ?? []

    let matchedNote: string | undefined
    for (const f of stepFindings) {
      if (f.request && f.request.status >= 500 && f.request.status <= 599) {
        const reqPath = normalizeRoutePath(f.request.url, outcome.url || obs.url)
        matchedNote = `Server error: ${f.request.method.toUpperCase()} ${reqPath} returned ${f.request.status} at ${sid}`
        break
      }
      if (f.category === 'console_network' || /\bHTTP\s+5\d{2}\b/i.test(f.title)) {
        const blob = `${f.title} ${f.detail}`
        const statusMatch = blob.match(/\b(5\d{2})\b/)
        if (statusMatch) {
          const reqMatch = blob.match(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)/i)
          if (reqMatch) {
            const reqPath = normalizeRoutePath(reqMatch[2], outcome.url || obs.url)
            matchedNote = `Server error: ${reqMatch[1].toUpperCase()} ${reqPath} returned ${statusMatch[1]} at ${sid}`
          } else {
            matchedNote = `Server error: ${f.title} at ${sid}`
          }
          break
        }
      }
    }

    if (!matchedNote) {
      const alertHit =
        (outcome.detail && SERVER_ERROR_RE.test(outcome.detail) ? outcome.detail : undefined) ||
        stepFindings.find((f) => SERVER_ERROR_RE.test(`${f.title} ${f.detail}`))?.detail ||
        (idx === evidenceIds.length - 1
          ? finishVisibleErr && SERVER_ERROR_RE.test(finishVisibleErr)
            ? finishVisibleErr
            : obs.alerts.find((a) => SERVER_ERROR_RE.test(a))
          : undefined)
      if (alertHit) {
        const cleanAlert = alertHit.replace(/^Server error:\s*/i, '').trim()
        matchedNote = `Server error: "${cleanAlert}" at ${sid}`
      }
    }

    if (matchedNote) {
      return {
        stepId: sid,
        url: outcome.url || obs.url,
        note: matchedNote,
      }
    }
  }
  return undefined
}

/** Returns the active failure latch in `ledger` that applies to `item`, if any. */
function getOpenLatchForItem(
  item: TestScope['items'][number],
  ledger?: EvidenceLedger
): LatchRecord | undefined {
  if (!ledger) return undefined
  const kind = inferItemKind(item)
  if (kind === 'form_submit') {
    return ledger.openLatch('submit')
  }
  if (kind === 'auth') {
    const isRegTitle =
      /\b(regist\w*|sign[\s-]*up|create\s+(?:an?\s+|your\s+)?account|join)\b/i.test(
        item.title || ''
      ) && !/\b(log[\s-]*in|sign[\s-]*in)\b/i.test(item.title || '')
    return ledger.openLatch(isRegTitle ? 'submit' : 'auth')
  }
  return undefined
}

/** Summarizes step evidence, delayed navigation, and passive-content eligibility for an item at `finish`. */
export function getItemReachState(
  item: TestScope['items'][number],
  obs: Observation,
  currentPathAtFinish: string,
  finishVisibleErr: string | null | undefined,
  memory: RunMemory,
  state: Pick<RunnerLoopState, 'stepOutcomeById' | 'itemStepStats' | 'lastMetStepByPath'> & {
    ledger?: EvidenceLedger
  },
  hasBlockingOutage = false
): ItemReachState {
  const evidenceIds = item.evidenceStepIds ?? []
  const lastSid = evidenceIds[evidenceIds.length - 1]
  const lastOutcome = lastSid ? state.stepOutcomeById.get(lastSid) : undefined
  const stats = state.itemStepStats.get(item.id)
  const openLatch = getOpenLatchForItem(item, state.ledger)
  const hasOwnMet =
    (stats?.met ?? 0) > 0 ||
    evidenceIds.some((sid) => state.stepOutcomeById.get(sid)?.verdict === 'met')
  const hasOwnNonMet =
    (stats?.nonMet ?? 0) > 0 ||
    evidenceIds.some((sid) => {
      const v = state.stepOutcomeById.get(sid)?.verdict
      return v !== undefined && v !== 'met'
    })
  const allAttributedNonMet = Boolean(openLatch) || (hasOwnNonMet && !hasOwnMet)
  const latestStepPassed = !openLatch && !allAttributedNonMet && lastOutcome?.verdict === 'met'
  const delayedNavLanded =
    !openLatch &&
    !allAttributedNonMet &&
    evidenceIds.some((sid) => {
      const o = state.stepOutcomeById.get(sid)
      return Boolean(
        o && o.verdict === 'met' && normalizeRoutePath(o.url, obs.url) !== currentPathAtFinish
      )
    })
  const kind = inferItemKind(item)
  const isContentItem = kind === 'content'
  const isNavOrContent = isContentItem || kind === 'navigation'
  const itemBlobForReach = `${item.title} ${item.scenarios.join(' ')}`
  const isPassiveReadOnlyContent =
    isContentItem &&
    item.area !== 'search_filter_sort' &&
    item.area !== 'pagination' &&
    item.area !== 'tabs_accordions' &&
    item.area !== 'overlays' &&
    item.area !== 'forms' &&
    !INTERACTIVE_OR_FRONTEND_ITEM_RE.test(itemBlobForReach)
  const itemIdxForReach = memory.scope.items.findIndex((it) => it.id === item.id)
  const hasPrecedingFormSubmit =
    itemIdxForReach > 0 &&
    memory.scope.items
      .slice(0, itemIdxForReach)
      .some((it) => inferItemKind(it) === 'form_submit')
  const pageHealthyForInspection =
    !obs.mainContent?.isEmpty && !finishVisibleErr && !hasBlockingOutage
  const inspectionStepId = pageHealthyForInspection
    ? state.lastMetStepByPath.get(currentPathAtFinish)
    : undefined
  const contentPageReached =
    !openLatch &&
    isPassiveReadOnlyContent &&
    pageHealthyForInspection &&
    !hasOwnNonMet &&
    (hasOwnMet ||
      delayedNavLanded ||
      (evidenceIds.length === 0 &&
        !hasPrecedingFormSubmit &&
        (Boolean(inspectionStepId) ||
          memory.scope.items.some(
            (other) =>
              other.id !== item.id &&
              other.status === 'passed' &&
              (inferItemKind(other) === 'navigation' || inferItemKind(other) === 'auth')
          ))))
  return {
    lastSid,
    lastOutcome,
    inspectionStepId,
    latestStepPassed,
    delayedNavLanded,
    allAttributedNonMet,
    stats,
    isMutatingSubmission: kind === 'form_submit',
    isNavOrContent,
    contentPageReached,
  }
}

/** Returns true if any terminal `failed` item in scope is backed by a server error finding or detail. */
export function hasServerErrorFailedItem(
  scope: TestScope,
  state: Pick<RunnerLoopState, 'findingsByStepId' | 'stepOutcomeById'>
): boolean {
  return scope.items.some((item) => {
    if (item.status !== 'failed') return false
    if (item.note && SERVER_ERROR_CHECK_RE.test(item.note)) return true
    for (const sid of item.evidenceStepIds ?? []) {
      const stepFindings = state.findingsByStepId.get(sid) ?? []
      if (
        stepFindings.some(
          (f) =>
            (f.request && f.request.status >= 500 && f.request.status <= 599) ||
            SERVER_ERROR_CHECK_RE.test(`${f.title} ${f.detail}`)
        )
      ) {
        return true
      }
      const outcome = state.stepOutcomeById.get(sid)
      if (outcome && outcome.verdict !== 'met' && SERVER_ERROR_CHECK_RE.test(outcome.detail)) {
        return true
      }
    }
    return false
  })
}

// --- Finish Request Reconciliation ---

export type FinishReconcileResult =
  | { rejected: true; disallowFinishNextTurn: boolean; triggerScrollFallback?: boolean }
  | { rejected: false; hasSiteServerError: boolean; hadForceBlockedItems: boolean }

/** Evaluates premature-finish guards, applies item updates, verifies passive DOM evidence, and reconciles open items. */
export function reconcileFinishRequest(opts: {
  finishAction: AgentAction
  decision: AgentDecision
  obs: Observation
  stepId: string
  recordedStepsCount: number
  currentFormContainerSig?: string
  lockedClickIds: Set<string>
  isRegistrationGoal: boolean
  isCompleteProfileGoal: boolean
  goal: string
  memory: RunMemory
  budget: Budget
  auth: AuthController
  vault: SecretVault
  state: RunnerLoopState
  pendingNotes: string[]
}): FinishReconcileResult {
  opts.state.ledger.finishing = true
  try {
    return reconcileFinishRequestInner(opts)
  } finally {
    opts.state.ledger.finishing = false
  }
}

function reconcileFinishRequestInner(opts: {
  finishAction: AgentAction
  decision: AgentDecision
  obs: Observation
  stepId: string
  recordedStepsCount: number
  currentFormContainerSig?: string
  lockedClickIds: Set<string>
  isRegistrationGoal: boolean
  isCompleteProfileGoal: boolean
  goal: string
  memory: RunMemory
  budget: Budget
  auth: AuthController
  vault: SecretVault
  state: RunnerLoopState
  pendingNotes: string[]
}): FinishReconcileResult {
  const {
    finishAction,
    decision,
    obs,
    stepId,
    recordedStepsCount,
    currentFormContainerSig,
    lockedClickIds,
    isRegistrationGoal,
    isCompleteProfileGoal,
    goal,
    memory,
    budget,
    auth,
    vault,
    state,
    pendingNotes,
  } = opts

  const hasOutageOrChallenge = hasPageBlockingOutageOrChallenge(obs, state)
  const finishSummaryRaw = finishAction.type === 'finish' ? finishAction.summary || '' : ''
  const claimsRegSuccess =
    (/\b(regist(?:er(?:ed)?|ration)|account\s+created|sign(?:ed)?\s*up|submitted|completed|success(?:fully)?)\b/i.test(
      finishSummaryRaw
    ) &&
      !/\b(fail(?:ed|ure)?|unable|cannot|could\s+not|blocked|error|incomplete|not\s+submitted)\b/i.test(
        finishSummaryRaw
      )) ||
    decision.itemUpdates.some((u) => u.status === 'passed') ||
    memory.scope.items.some(
      (i) =>
        i.status === 'passed' &&
        /\b(regist|sign[\s-]*up|create\s+account|submit)\b/i.test(i.title)
    )
  const hasPreviewOrRegisterAvailable = obs.elements.some((e) => {
    if (
      e.region === 'header' ||
      e.region === 'footer' ||
      e.region === 'sidebar' ||
      e.rowContext ||
      !e.state.enabled ||
      e.widget
    ) {
      return false
    }
    const trimmedName = (e.name || '').trim()
    return (
      (isClickableObservedElement(e) ||
        /^(?:preview|register|submit|confirm)$/i.test(trimmedName)) &&
      (/^(?:preview)$/i.test(trimmedName) || FORWARD_SUBMIT_BTN_RE.test(trimmedName))
    )
  })
  if (
    !hasOutageOrChallenge &&
    isRegistrationGoal &&
    !state.registrationSubmitted &&
    state.prematureRegFinishRejections < 1 &&
    budget.stepsLeft() > 0 &&
    claimsRegSuccess &&
    hasPreviewOrRegisterAvailable
  ) {
    state.prematureRegFinishRejections++
    pendingNotes.push(
      'Registration has NOT been submitted yet ("Register" was never clicked). Do NOT finish yet — click "Preview" (if on edit form) and then click "Register" to actually submit.'
    )
    return { rejected: true, disallowFinishNextTurn: true }
  }

  const alreadyAppliedVisible =
    !state.attemptedSubmitClick &&
    !memory.hasSubmittedForm &&
    (obs.elements.some((e) => /^(already\s+applied|applied)$/i.test((e.name || '').trim())) ||
      obs.alerts.some((a) => /\balready\s+applied\b/i.test(a)))

  // Block premature finish right after an auth/registration prerequisite before the primary target workflow runs
  const openNonAuthTargetItems = memory.scope.items.filter(
    (i) =>
      (i.status === 'pending' || i.status === 'in_progress') &&
      inferItemKind(i) !== 'form_validation' &&
      !isRegFormSubmitItem(i) &&
      hasNonAuthPrimaryGoal(goal, i) &&
      !isPureAuthOrRegChecklistItem(i)
  )
  const attemptsToPassPendingNonAuth = decision.itemUpdates.some((u) => {
    if (u.status !== 'passed') return false
    const target = memory.item(u.itemId)
    return Boolean(
      target &&
        inferItemKind(target) !== 'form_validation' &&
        !isRegFormSubmitItem(target) &&
        hasNonAuthPrimaryGoal(goal, target) &&
        !isPureAuthOrRegChecklistItem(target)
    )
  })
  const hasUnaddressedMutatingNonAuth =
    !alreadyAppliedVisible &&
    openNonAuthTargetItems.some((i) => {
      const kind = inferItemKind(i)
      if (kind !== 'form_submit' && kind !== 'destructive') {
        return false
      }
      const update = decision.itemUpdates.find((u) => u.itemId === i.id)
      return !update || update.status === 'passed'
    })
  const hasConfirmedPrereq = state.ledger.hasConfirmedSubmit() || memory.hasCompletedLogin
  if (
    !hasOutageOrChallenge &&
    state.pendingPrimaryWorkflowAfterAuth &&
    hasConfirmedPrereq &&
    budget.stepsLeft() > 0 &&
    state.authPrereqFinishRejections < 2 &&
    (attemptsToPassPendingNonAuth || hasUnaddressedMutatingNonAuth)
  ) {
    state.authPrereqFinishRejections++
    for (const item of openNonAuthTargetItems) {
      if (item.status === 'in_progress' || attemptsToPassPendingNonAuth) {
        memory.transition(item.id, 'in_progress', {
          reason: AUTH_PREREQUISITE_ITEM_NOTE,
          force: true,
        })
      }
    }
    if (!pendingNotes.includes(AUTH_PREREQUISITE_PENDING_NOTE)) {
      pendingNotes.push(AUTH_PREREQUISITE_PENDING_NOTE)
    }
    return { rejected: true, disallowFinishNextTurn: true }
  }

  const openSubmitItem = memory.scope.items.find(
    (i) =>
      (i.status === 'pending' || i.status === 'in_progress') &&
      (inferItemKind(i) === 'form_submit' ||
        (inferItemKind(i) === 'auth' && i.risk === 'mutating'))
  )
  const PREVIEW_NON_SUBMIT_RE =
    /\b(?:preview|edit|back|modify|cancel|close|previous|sign[\s-]*in|log[\s-]*in|login|log[\s-]*out|sign[\s-]*out)\b/i
  const hasVisibleFinalSubmit = obs.elements.some((e) => {
    if (!isClickableObservedElement(e)) return false
    const name = (e.name || '').trim()
    if (/^(?:register|submit|confirm|complete registration)$/i.test(name)) return true
    return (
      e.state.enabled !== false &&
      e.region !== 'header' &&
      e.region !== 'footer' &&
      e.region !== 'sidebar' &&
      !e.rowContext &&
      isNativeSubmitOrImageHint(e) &&
      !PREVIEW_NON_SUBMIT_RE.test(name)
    )
  })
  const previewClickedWithoutFinalSubmit = state.clickedPreviewInRun && !state.clickedFinalSubmitInRun
  if (
    !hasOutageOrChallenge &&
    state.prematureSubmitNudges < 2 &&
    openSubmitItem &&
    !memory.hasSubmittedForm &&
    (hasVisibleFinalSubmit || previewClickedWithoutFinalSubmit)
  ) {
    state.prematureSubmitNudges++
    pendingNotes.push(
      `Cannot finish yet: "${openSubmitItem.title}" has not been submitted. A Preview screen showing entered details is NOT a confirmation. Scroll down if needed and click the final "Register" / "Submit" button.`
    )
    return { rejected: true, disallowFinishNextTurn: true }
  }

  if (
    !hasOutageOrChallenge &&
    isCompleteProfileGoal &&
    obs.dialogs.length === 0 &&
    budget.stepsLeft() >= 6 &&
    state.emptySectionFinishNudges < 3
  ) {
    const remainingGaps = (obs.emptySections || []).filter(
      (g) =>
        !state.attemptedSectionTriggers.has(normalizeSectionKey(g.section)) &&
        (!g.triggerId || !lockedClickIds.has(g.triggerId))
    )
    if (remainingGaps.length >= 2) {
      state.emptySectionFinishNudges++
      const gapList = remainingGaps
        .slice(0, 6)
        .map(
          (g) =>
            `${g.section}${g.triggerId ? ` (${g.triggerId} "${(g.triggerLabel || '').replace(/"/g, '')}")` : ''}`
        )
        .join(', ')
      pendingNotes.push(
        `Profile is still incomplete — ${remainingGaps.length} empty section(s) remain untouched: [${gapList}]. Open and fill/upload them one by one (click the trigger, complete the modal/inline fields, and click Add/Save) before calling finish.`
      )
      return { rejected: true, disallowFinishNextTurn: true }
    }
  }

  const finishVisibleErr = auth.extractVisibleFieldValidationError(obs)
  const currentPathAtFinish = normalizeRoutePath(obs.url, obs.url)

  const eligibleItemUpdates = state.pendingPrimaryWorkflowAfterAuth
    ? decision.itemUpdates.filter((u) => {
        if (u.status !== 'passed') return true
        const target = memory.item(u.itemId)
        if (!target) return true
        return !(
          inferItemKind(target) === 'form_submit' &&
          hasNonAuthPrimaryGoal(goal, target) &&
          !isPureAuthOrRegChecklistItem(target)
        )
      })
    : decision.itemUpdates
  const updateRejections: string[] = []
  const pageHealthyForUpdates = !obs.mainContent?.isEmpty && !finishVisibleErr && !hasOutageOrChallenge
  memory.applyItemUpdates(eligibleItemUpdates, updateRejections, currentFormContainerSig, {
    currentUrl: obs.url,
    pageHealthy: pageHealthyForUpdates,
  })

  const acceptedPassItemIds = new Set<string>()
  // Reconcile open read-only `content` items when a prior form_submit succeeded and DOM proof is visible now
  const hasSucceededFormSubmit =
    Boolean(state.lastMetFormSubmitStepId) ||
    memory.scope.items.some(
      (it) =>
        inferItemKind(it) === 'form_submit' &&
        it.status === 'passed' &&
        (it.evidenceStepIds ?? []).some((sid) => state.stepOutcomeById.get(sid)?.verdict === 'met')
    )
  if (hasSucceededFormSubmit && state.submittedEntityValues.size > 0) {
    const renderedPageText = buildRenderedPageText(obs)
    const submittedValuesList = Array.from(state.submittedEntityValues)
    const passiveEvidenceStepId =
      state.lastMetStepByPath.get(currentPathAtFinish) ||
      state.lastMetFormSubmitStepId ||
      stepId
    for (let idx = 0; idx < memory.scope.items.length; idx++) {
      const item = memory.scope.items[idx]
      if (item.status !== 'pending' && item.status !== 'in_progress') continue
      const reach = getItemReachState(
        item,
        obs,
        currentPathAtFinish,
        finishVisibleErr,
        memory,
        state,
        hasOutageOrChallenge
      )
      const passiveCheck = hasPassiveContentEvidenceOnPage({
        item,
        itemIndex: idx,
        scopeItems: memory.scope.items,
        obs,
        decision,
        finishSummary: finishSummaryRaw,
        hasSucceededFormSubmit,
        submittedValues: submittedValuesList,
        renderedPageText,
        hasVisibleError: Boolean(finishVisibleErr),
        hasItemServerError: Boolean(findItemServerError(item, obs, finishVisibleErr, state)),
        hasOwnNonMet: reach.allAttributedNonMet || (reach.stats?.nonMet ?? 0) > 0,
      })
      if (passiveCheck.matched) {
        const matchedPreview = vault.scrub(passiveCheck.matchedValue)
        if (
          memory.transition(item.id, 'passed', {
            stepId: passiveEvidenceStepId,
            reason: `Verified on current page — observed "${matchedPreview}" in rendered page content`,
            force: true,
          })
        ) {
          acceptedPassItemIds.add(item.id)
        }
      }
    }
  }

  for (const u of decision.itemUpdates) {
    if (u.status !== 'passed') continue
    const item = memory.item(u.itemId)
    if (!item || (item.status !== 'pending' && item.status !== 'in_progress')) continue
    const reach = getItemReachState(
      item,
      obs,
      currentPathAtFinish,
      finishVisibleErr,
      memory,
      state,
      hasOutageOrChallenge
    )
    if (reach.allAttributedNonMet) continue
    if (alreadyAppliedVisible && reach.isMutatingSubmission) continue
    if (
      state.pendingPrimaryWorkflowAfterAuth &&
      reach.isMutatingSubmission &&
      hasNonAuthPrimaryGoal(goal, item) &&
      !isPureAuthOrRegChecklistItem(item)
    ) {
      continue
    }
    if (findItemServerError(item, obs, finishVisibleErr, state)) continue
    const allowDelayedPass =
      reach.delayedNavLanded &&
      !finishVisibleErr &&
      (!reach.isMutatingSubmission || memory.hasSubmittedForm)
    if (reach.latestStepPassed || reach.contentPageReached || allowDelayedPass) {
      const passStepId =
        reach.lastSid && reach.latestStepPassed ? reach.lastSid : reach.inspectionStepId
      if (
        memory.transition(item.id, 'passed', {
          ...(passStepId ? { stepId: passStepId } : {}),
          reason: u.note || reach.lastOutcome?.detail || 'Verified on reached view',
          force: true,
        })
      ) {
        acceptedPassItemIds.add(item.id)
      }
    }
  }
  const remainingRejections = updateRejections.filter(
    (rej) => !Array.from(acceptedPassItemIds).some((id) => rej.includes(id))
  )
  if (remainingRejections.length) pendingNotes.push(...remainingRejections)

  const open = memory.scope.items.filter(
    (i) => i.status === 'pending' || i.status === 'in_progress'
  )
  if (open.length && !hasOutageOrChallenge) {
    if (state.finishRejections < 2 && budget.stepsLeft() > 1) {
      state.finishRejections++
      const openDetails = open.map((item) =>
        describeOpenItemForFinishRejection(
          item,
          getItemReachState(
            item,
            obs,
            currentPathAtFinish,
            finishVisibleErr,
            memory,
            state,
            hasOutageOrChallenge
          )
        )
      )
      const extra = remainingRejections.length
        ? ` Rejected updates: ${remainingRejections.join(' ')}`
        : ''
      const zeroStepsLead =
        recordedStepsCount === 0
          ? 'FINISH REJECTED (0 browser actions executed; "finish" is disabled on the next turn):'
          : 'FINISH REJECTED ("finish" is disabled on the next turn until resolved):'
      pendingNotes.push(
        `${zeroStepsLead} ${open.length} open item(s) still require executed verification — ${openDetails.join('; ')}.${extra} Execute a concrete browser action now instead of calling finish.`
      )
      return { rejected: true, disallowFinishNextTurn: true }
    }
    if (
      canTriggerZeroStepScrollFallback(obs, memory, state, recordedStepsCount) &&
      budget.stepsLeft() >= 1
    ) {
      return { rejected: true, disallowFinishNextTurn: false, triggerScrollFallback: true }
    }
  }

  const serverErrorByItemId = new Map<string, ItemServerError>()
  for (const item of open) {
    const found = findItemServerError(item, obs, finishVisibleErr, state)
    if (found) serverErrorByItemId.set(item.id, found)
  }

  let hasSiteServerError = false
  let hadForceBlockedItems = false

  for (const i of open) {
    const isMutatingSubmission = inferItemKind(i) === 'form_submit'
    if (alreadyAppliedVisible && isMutatingSubmission) {
      hadForceBlockedItems = true
      memory.transition(i.id, 'blocked', {
        reason:
          'Already applied/completed for this account before submission (status already showed "Applied" after login), so the application form did not open in this run.',
        force: true,
      })
      continue
    }

    const serverErr = serverErrorByItemId.get(i.id)
    if (serverErr) {
      hasSiteServerError = true
      memory.transition(i.id, 'failed', {
        stepId: serverErr.stepId,
        reason: serverErr.note,
        force: true,
      })
      continue
    }

    if (state.documentServerError && state.documentServerError.path === currentPathAtFinish) {
      hasSiteServerError = true
      memory.transition(i.id, 'failed', {
        reason: `Server error: ${state.documentServerError.method} ${state.documentServerError.path} returned HTTP ${state.documentServerError.status}`,
        force: true,
      })
      continue
    }

    if (obs.challenge?.detected) {
      hadForceBlockedItems = true
      memory.transition(i.id, 'blocked', {
        reason: `Blocked by ${obs.challenge.kind} challenge: ${obs.challenge.detail}`,
        force: true,
      })
      continue
    }

    const currentIdx = memory.scope.items.findIndex((item) => item.id === i.id)
    const evidenceIds = i.evidenceStepIds ?? []
    const reach = getItemReachState(
      i,
      obs,
      currentPathAtFinish,
      finishVisibleErr,
      memory,
      state,
      hasOutageOrChallenge
    )
    const awaitingPostAuthTargetSubmit =
      state.pendingPrimaryWorkflowAfterAuth &&
      isMutatingSubmission &&
      hasNonAuthPrimaryGoal(goal, i) &&
      !isPureAuthOrRegChecklistItem(i)

    if (evidenceIds.length === 0) {
      const earlierFailed = memory.scope.items.find(
        (item, idx) => idx < currentIdx && serverErrorByItemId.has(item.id)
      )
      if (!awaitingPostAuthTargetSubmit && !finishVisibleErr && isMutatingSubmission && !earlierFailed) {
        const priorSubmitEntry = Array.from(state.stepOutcomeById.entries()).find(
          ([, o]) => o.verdict === 'met' && /^Submitted\b|^Form submitted\b/i.test(o.detail)
        )
        const expectText =
          decision.expect?.kind === 'text_appears' ? (decision.expect.text || '').trim() : ''
        const currentObsText = expectText
          ? [
            obs.title,
            ...obs.headings,
            ...obs.alerts,
            ...obs.elements.map((e) => e.name || ''),
            obs.bodyTextSample || '',
            serializeObservation(obs),
          ]
            .join(' ')
            .toLowerCase()
          : ''
        const priorSubmitConfirmed = Boolean(
          priorSubmitEntry &&
          (decision.expect?.kind === 'text_appears'
            ? expectText.length > 0 && currentObsText.includes(expectText.toLowerCase())
            : (priorSubmitEntry[1].url === obs.url ||
              normalizeRoutePath(priorSubmitEntry[1].url || '', obs.url) ===
              currentPathAtFinish) &&
            i.id === decision.checklistItemId)
        )
        if (priorSubmitEntry && priorSubmitConfirmed) {
          const [priorSubmitSid] = priorSubmitEntry
          if (
            !memory.transition(i.id, 'passed', {
              stepId: priorSubmitSid,
              reason: `Confirmed created/submitted in earlier step (${priorSubmitSid}) and verified on current page`,
              force: true,
            })
          ) {
            hadForceBlockedItems = true
          }
          continue
        }
      }
      hadForceBlockedItems = true
      const attributedFailureNote =
        reach.stats?.lastBlockedReason || reach.stats?.lastNonMetDetail
      memory.transition(i.id, reach.stats && !reach.stats.lastBlockedReason ? 'failed' : 'blocked', {
        reason:
          attributedFailureNote ||
          (earlierFailed
            ? `Not reached because "${earlierFailed.title}" failed`
            : 'Not attempted before finish'),
        force: true,
      })
      continue
    }

    const allOwnStepsMet = evidenceIds.every(
      (sid) => state.stepOutcomeById.get(sid)?.verdict === 'met'
    )
    if (i.risk === 'mutating' && allOwnStepsMet) {
      const ownLastUrl = state.stepOutcomeById.get(evidenceIds[evidenceIds.length - 1])?.url || obs.url
      const ownPath = normalizeRoutePath(ownLastUrl, obs.url)
      const laterServerFailed = memory.scope.items.find((laterItem, idx) => {
        if (idx <= currentIdx || laterItem.risk !== 'mutating') return false
        const laterErr = serverErrorByItemId.get(laterItem.id)
        if (!laterErr) return false
        return normalizeRoutePath(laterErr.url, obs.url) === ownPath
      })
      if (laterServerFailed) {
        if (
          !memory.transition(i.id, 'passed', {
            reason: `Completed; flow progressed to "${laterServerFailed.title}"`,
            force: true,
          })
        ) {
          hadForceBlockedItems = true
        }
        continue
      }
    }

    if (
      !awaitingPostAuthTargetSubmit &&
      !reach.allAttributedNonMet &&
      (reach.latestStepPassed ||
        reach.contentPageReached ||
        (reach.isNavOrContent && reach.delayedNavLanded && !finishVisibleErr))
    ) {
      const passStepId =
        reach.lastSid && reach.latestStepPassed ? reach.lastSid : reach.inspectionStepId
      if (
        !memory.transition(i.id, 'passed', {
          ...(passStepId ? { stepId: passStepId } : {}),
          reason:
            (reach.latestStepPassed ? reach.lastOutcome?.detail : undefined) ||
            'Verified on reached page/view',
          force: true,
        })
      ) {
        hadForceBlockedItems = true
      }
      continue
    }

    hadForceBlockedItems = true
    const itemLatch = getOpenLatchForItem(i, state.ledger)
    const ownDetail =
      (reach.lastOutcome && reach.lastOutcome.verdict !== 'met'
        ? reach.lastOutcome.detail
        : undefined) ||
      reach.stats?.lastBlockedReason ||
      reach.stats?.lastNonMetDetail ||
      memory.getLastNonMetDetailForItem(i)
    const isGenericNonMet =
      !ownDetail || /UI state did not change|skipped\s*[—-]\s*already tried/i.test(ownDetail)
    const blockNote =
      finishVisibleErr && isGenericNonMet
        ? `Website error: "${finishVisibleErr}"`
        : ownDetail || itemLatch?.reason || 'Not confirmed passed before finish'
    memory.transition(i.id, itemLatch ? 'failed' : 'blocked', { reason: blockNote, force: true })
  }

  if (reconcileHonestItemStatuses(memory, state, goal)) {
    hadForceBlockedItems = true
  }
  if (
    hasServerErrorFailedItem(memory.scope, state) ||
    (state.documentServerError &&
      state.documentServerError.path === currentPathAtFinish &&
      memory.scope.items.some((i) => i.status === 'failed' || i.status === 'blocked'))
  ) {
    hasSiteServerError = true
  }
  if (obs.challenge?.detected && memory.scope.items.some((i) => i.status === 'blocked')) {
    hadForceBlockedItems = true
  }

  return { rejected: false, hasSiteServerError, hadForceBlockedItems }
}

// --- Post-Registration Login Confirmation ---

/** Marks the registration checklist item passed after post-reg login check and blocks post-login items if unverified. */
export function reconcilePostRegLoginConfirmation(opts: {
  verifyDetail: string
  stepId: string
  goal?: string
  memory: RunMemory
  auth: AuthController
  pendingNotes: string[]
  ledger?: EvidenceLedger
}): void {
  const { verifyDetail, stepId, goal, memory, auth, pendingNotes, ledger } = opts
  // Gate Path E: never credit registration via post-reg login unless a terminal non-preview submit succeeded
  if (!ledger || !ledger.hasConfirmedSubmit()) {
    return
  }
  const unverifiedMatch = verifyDetail.match(
    /^Account creation confirmed via login check — Website error:\s*"([^"]+)"/i
  )
  const isConfirmedViaUnverified =
    Boolean(unverifiedMatch) || ACCOUNT_UNVERIFIED_RE.test(verifyDetail)
  const formattedUnverifiedError = unverifiedMatch?.[1] || ''
  const regPassReason = isConfirmedViaUnverified
    ? verifyDetail
    : `Account creation confirmed via login check (${verifyDetail})`

  const openRegItems = memory.scope.items.filter(
    (i) =>
      (i.status === 'pending' || i.status === 'in_progress') &&
      (inferItemKind(i) === 'form_submit' || inferItemKind(i) === 'auth') &&
      (!goal || !hasNonAuthPrimaryGoal(goal, i) || isPureAuthOrRegChecklistItem(i))
  )
  const primaryRegItem =
    openRegItems.find((i) =>
      /\b(regist|sign[\s-]*up|create\s+account|join|submit)\b/i.test(
        `${i.title} ${i.scenarios.join(' ')}`
      )
    ) || openRegItems[0]

  if (primaryRegItem) {
    memory.transition(primaryRegItem.id, 'passed', {
      stepId,
      reason: regPassReason,
      force: true,
    })
  }

  if (isConfirmedViaUnverified) {
    const blockedReason = formattedUnverifiedError
      ? `Account created, awaiting email activation (${formattedUnverifiedError})`
      : 'Account created, awaiting email activation'
    for (const item of memory.scope.items) {
      if (item.status !== 'pending' && item.status !== 'in_progress') continue
      if (primaryRegItem && item.id === primaryRegItem.id) continue
      const kind = inferItemKind(item)
      const blob = `${item.title} ${item.scenarios.join(' ')}`
      if (
        kind === 'auth' ||
        /\b(profile|dashboard|account|logged[\s-]*in|post[\s-]*login|login|sign[\s-]*in|settings|view\s+profile|edit\s+profile|complete\s+profile)\b/i.test(
          blob
        )
      ) {
        memory.transition(item.id, 'blocked', {
          stepId,
          reason: blockedReason,
          force: true,
        })
      }
    }
    pendingNotes.push(
      `Account creation is CONFIRMED (${regPassReason}). Any remaining post-login items have been marked blocked awaiting email activation; call "finish" if no other open items remain.`
    )
  } else {
    pendingNotes.push(
      `Account creation and login are CONFIRMED (${regPassReason}). Proceed with any remaining open checklist items or call "finish".`
    )
  }
  auth.completePostRegLoginVerification()
}
