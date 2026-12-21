// Detects auth/registration prerequisite submissions and prevents premature non-auth goal completion.
// Edit this file when tuning auth-gate detection, non-auth goal terms, or turn-finalization overrides.
import type {
  AgentAction,
  AgentDecision,
  ChecklistItem,
  ChecklistItemKind,
  TestScope,
} from '@testing-agent/shared'
import { inferItemKind, type RunMemory } from '@testing-agent/ai'
import {
  isLoginPromptVisible,
  isRegistrationPromptVisible,
} from '../autonomous/authController'
import type { Observation } from '../autonomous/observe'
import type { EvidenceLedger } from '../autonomous/proofGate'
import type { VerifyOutcome } from '../autonomous/verify'
import type { RunnerLoopState } from './types'

// --- Constants & Types ---

export const AUTH_PREREQUISITE_PENDING_NOTE =
  'Account registration/login just completed, which is only a prerequisite. You have NOT yet triggered or submitted the primary target action on the destination page — continue and submit the actual target workflow before marking it passed.'

export const AUTH_PREREQUISITE_ITEM_NOTE =
  'Registration/login completed (prerequisite only); target workflow submission on the destination page is still pending.'

const AUTH_ROUTE_PATH_RE =
  /(?:^|[/_-])(?:log[-_]?in|sign[-_]?in|sign[-_]?up|register|registration|create[-_]?account)(?:$|[/_.-])/i

// Only treat auth query keys/route params as auth pages, not return/origin params like ?from=register
const AUTH_ROUTE_QUERY_RE =
  /(?:^|[?&])(?:(?:page|view|route|tab|mode|action|auth|modal|step|form)=(?:[^&]*[/_-])?)?(?:log[-_]?in|sign[-_]?in|sign[-_]?up|register|registration|create[-_]?account)(?:$|[=&/_.-])/i

const LOGIN_ONLY_PATH_RE = /(?:^|[/_-])(?:log[-_]?in|sign[-_]?in)(?:$|[/_.-])/i

const REG_ONLY_PATH_RE =
  /(?:^|[/_-])(?:sign[-_]?up|register|registration|create[-_]?account)(?:$|[/_.-])/i

const AUTH_MODAL_TITLE_RE =
  /\b(?:log[\s-]*in|sign[\s-]*in|sign[\s-]*up|regist\w*|create\s+(?:an?\s+|your\s+|my\s+)?account|authentication)\b/i

const PRIMARY_AUTH_SUBMIT_RE =
  /\b(?:register|sign[\s-]*up|create\s+(?:an?\s+|your\s+|my\s+|free\s+)?account|complete\s+(?:registration|sign[\s-]*up)|log[\s-]*in|sign[\s-]*in)\b/i

const AUTH_SUBMIT_EXCLUDE_RE =
  /\b(?:already\s+have|don'?t\s+have|forgot|reset|cancel|close|back|edit|google|facebook|apple|github|microsoft|sso|log[\s-]*out|sign[\s-]*out)\b/i

// Matches non-auth domain workflows while ignoring hyphenated phrases like "post-login" or "post-registration"
const NON_AUTH_WORKFLOW_TERM_RE =
  /\b(?:appl(?:y|ying|ied|ication)s?|check[\s-]*out|orders?|ordering|purchas(?:e|es|ing)|book(?:s|ing|ings)?|comments?|commenting|posts?(?!\s*[-–]\s*(?:log[\s-]*in|sign[\s-]*in|sign[\s-]*up|regist\w*|auth))|posting|publish(?:es|ing)?|inquir(?:y|ies)|contact(?:s|ing)?|messages?|messaging|profiles?|resumes?|uploads?|uploading|delet(?:e|es|ing|ion)|edit(?:s|ing)?|updat(?:e|es|ing)|search(?:es|ing)?|carts?)\b/i

const NON_AUTH_MUTATING_WORKFLOW_RE =
  /\b(?:appl(?:y|ying|ied|ication)s?|check[\s-]*out|orders?|ordering|purchas(?:e|es|ing)|book(?:s|ing|ings)?|comments?|commenting|posts?(?!\s*[-–]\s*(?:log[\s-]*in|sign[\s-]*in|sign[\s-]*up|regist\w*|auth))|posting|publish(?:es|ing)?|inquir(?:y|ies)|contact(?:s|ing)?|messages?|messaging|resumes?|delet(?:e|es|ing|ion)|carts?)\b/i

const PURE_AUTH_OR_REG_RE =
  /\b(?:regist\w*|sign[\s-]*up|create\s+(?:an?\s+|your\s+|my\s+)?account|log[\s-]*in|sign[\s-]*in|authenticat\w*)\b/i

const LOGIN_SUBMIT_LABEL_RE = /\b(?:log[\s-]*in|sign[\s-]*in)\b/i

const CLICK_SUMMARY_LABEL_RE = /^Click\s+"([^"]+)"/i

/** Minimal action shape accepted by `isAuthPrerequisiteSubmitStep` alongside full `AgentAction`. */
export interface AuthSubmitActionLike {
  type: string
  agentId?: string
  label?: string
  name?: string
  summary?: string
  inDialog?: boolean
}

/** Optional observation and turn metadata used to resolve clicked control labels and modal context. */
export interface AuthPrerequisiteStepContext {
  obs?: Observation
  actionSummaries?: string[]
  actedInsideDialog?: boolean
  submitLabel?: string
}

/** Checklist item shape accepted by `hasNonAuthPrimaryGoal`. */
export type GoalCheckItemLike =
  | (Pick<ChecklistItem, 'title' | 'scenarios' | 'risk' | 'area'> & { kind?: ChecklistItemKind })
  | { kind?: ChecklistItemKind; title?: string; scenarios?: string[] }

/** Pre-record decision plan produced when a step submits an auth prerequisite for a non-auth goal. */
export interface AuthPrerequisiteGuardPlan {
  active: boolean
  authProgressed: boolean
  skipPrimarySubmissionLedger: boolean
  overrideGoalComplete: boolean
  interceptedItemIds: string[]
  approvedPureRegUpdates: Array<{ itemId: string; note: string }>
  filteredItemUpdates: AgentDecision['itemUpdates']
}

// --- Route, Action & Goal Classifiers ---

/** Returns true when `rawUrl` points to a login, sign-up, or registration path/query route. */
export function isAuthRouteUrl(rawUrl: string): boolean {
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl, 'http://localhost')
    return AUTH_ROUTE_PATH_RE.test(parsed.pathname) || AUTH_ROUTE_QUERY_RE.test(parsed.search)
  } catch {
    return AUTH_ROUTE_PATH_RE.test(rawUrl) || AUTH_ROUTE_QUERY_RE.test(rawUrl)
  }
}

// Ignore links that switch between Login and Sign-Up routes rather than submitting the active form.
function isAuthModeSwitchLink(
  preUrl: string,
  element?: Observation['elements'][number]
): boolean {
  if (!element || element.role !== 'link' || !element.hrefPath) return false
  let pathname = preUrl
  try {
    pathname = new URL(preUrl, 'http://localhost').pathname
  } catch {
    // keep raw path fallback
  }
  const hrefPathname = element.hrefPath.split('?')[0].split('#')[0]
  const onLogin = LOGIN_ONLY_PATH_RE.test(pathname) && !REG_ONLY_PATH_RE.test(pathname)
  const onReg = REG_ONLY_PATH_RE.test(pathname) && !LOGIN_ONLY_PATH_RE.test(pathname)
  if (onLogin && REG_ONLY_PATH_RE.test(hrefPathname)) return true
  if (onReg && LOGIN_ONLY_PATH_RE.test(hrefPathname)) return true
  return false
}

// Resolves the clicked control's label and observed element metadata from DOM, action, or summaries.
function resolveClickedActionInfo(
  action: AgentAction | AuthSubmitActionLike,
  actionIdx: number,
  ctx?: AuthPrerequisiteStepContext
): { label: string; element?: Observation['elements'][number] } {
  const agentId = 'agentId' in action ? action.agentId : undefined
  const element = agentId ? ctx?.obs?.elements.find((e) => e.id === agentId) : undefined
  if (element?.name?.trim()) return { label: element.name.trim(), element }

  const directLabel =
    ('label' in action && typeof action.label === 'string' && action.label.trim()) ||
    ('name' in action && typeof action.name === 'string' && action.name.trim()) ||
    ''
  if (directLabel) return { label: directLabel, element }

  const summary =
    ('summary' in action && typeof action.summary === 'string' ? action.summary : '') ||
    ctx?.actionSummaries?.[actionIdx] ||
    ''
  const summaryMatch = summary.match(CLICK_SUMMARY_LABEL_RE)
  if (summaryMatch?.[1]) return { label: summaryMatch[1].trim(), element }

  return { label: (ctx?.submitLabel || '').trim(), element }
}

// Returns true when the pre-action step operated inside a Login/Signup modal or inline auth screen.
function actedInAuthModalContext(
  actions: ReadonlyArray<AgentAction | AuthSubmitActionLike>,
  ctx?: AuthPrerequisiteStepContext
): boolean {
  const obs = ctx?.obs
  if (!obs) {
    return (
      Boolean(ctx?.actedInsideDialog) ||
      actions.some((a) => 'inDialog' in a && Boolean(a.inDialog))
    )
  }
  const hasAuthPrompt =
    obs.pageType === 'auth' || isLoginPromptVisible(obs) || isRegistrationPromptVisible(obs)
  const hasAuthDialog =
    obs.dialogs.length > 0 &&
    (obs.dialogs.some((d) => AUTH_MODAL_TITLE_RE.test(d.title || '')) || hasAuthPrompt)

  if (!hasAuthDialog) return hasAuthPrompt
  if (ctx?.actedInsideDialog) return true
  return actions.some((action) => {
    if (action.type !== 'click') return false
    if ('inDialog' in action && action.inDialog) return true
    const agentId = 'agentId' in action ? action.agentId : undefined
    const el = agentId ? obs.elements.find((e) => e.id === agentId) : undefined
    return Boolean(el && (el.inDialog || el.region === 'modal'))
  })
}

/** Returns true when an executed step clicked a primary auth/registration submit control from an auth route or modal. */
export function isAuthPrerequisiteSubmitStep(
  preUrl: string,
  actions: ReadonlyArray<AgentAction | AuthSubmitActionLike>,
  ctx?: AuthPrerequisiteStepContext
): boolean {
  if (!actions || actions.length === 0) return false
  const inAuthContext = isAuthRouteUrl(preUrl) || actedInAuthModalContext(actions, ctx)
  if (!inAuthContext) return false

  for (let idx = 0; idx < actions.length; idx++) {
    const action = actions[idx]
    if (action.type !== 'click') continue
    const { label, element } = resolveClickedActionInfo(action, idx, ctx)
    if (!label || label.length > 60) continue
    if (
      element &&
      (element.region === 'header' || element.region === 'footer' || element.region === 'sidebar')
    ) {
      continue
    }
    if (isAuthModeSwitchLink(preUrl, element)) continue
    if (AUTH_SUBMIT_EXCLUDE_RE.test(label)) continue
    if (PRIMARY_AUTH_SUBMIT_RE.test(label)) return true
  }
  return false
}

// Returns true when `item` is explicitly classified or inferred as an `'auth'` checklist item.
function isAuthKindItem(item?: GoalCheckItemLike): boolean {
  if (!item) return false
  if (item.kind === 'auth') return true
  if (
    'risk' in item &&
    'area' in item &&
    item.risk !== undefined &&
    item.area !== undefined &&
    typeof item.title === 'string' &&
    Array.isArray(item.scenarios)
  ) {
    return inferItemKind(item) === 'auth'
  }
  return false
}

/** Returns true when `goal` (or a non-auth `item`) requires a domain workflow beyond standalone registration/login. */
export function hasNonAuthPrimaryGoal(goal: string, item?: GoalCheckItemLike): boolean {
  if (isAuthKindItem(item)) return false
  if (NON_AUTH_WORKFLOW_TERM_RE.test(goal || '')) return true

  // Never let incidental registration scenario wording override a pure standalone auth/registration goal
  const isStandaloneAuthGoal = PURE_AUTH_OR_REG_RE.test(goal || '')
  if (isStandaloneAuthGoal || !item) return false

  const itemText = `${item.title || ''} ${(item.scenarios || []).join(' ')}`
  return NON_AUTH_WORKFLOW_TERM_RE.test(itemText)
}

/** Returns true when a checklist item exclusively covers auth or account registration with no target domain workflow. */
export function isPureAuthOrRegChecklistItem(item: ChecklistItem): boolean {
  if (inferItemKind(item) === 'auth') return true
  const itemText = `${item.title} ${(item.scenarios || []).join(' ')}`
  return PURE_AUTH_OR_REG_RE.test(itemText) && !NON_AUTH_WORKFLOW_TERM_RE.test(itemText)
}

// Form validation, auth, and registration items are never downstream non-auth target workflows.
function isRegistrationOrValidationItem(item: ChecklistItem): boolean {
  const kind = inferItemKind(item)
  if (kind === 'form_validation' || kind === 'auth') return true
  const itemText = `${item.title || ''} ${(item.scenarios || []).join(' ')}`
  return (
    /\b(?:regist\w*|sign[\s-]*up|create\s+(?:an?\s+|your\s+|my\s+)?account|join)\b/i.test(itemText) &&
    !NON_AUTH_MUTATING_WORKFLOW_RE.test(itemText)
  )
}

// Returns true when scope has a separate mutating non-auth/non-registration target workflow.
function hasMutatingNonAuthTargetInScope(scope: TestScope, goal: string): boolean {
  return scope.items.some((item) => {
    if (isRegistrationOrValidationItem(item)) return false
    const kind = inferItemKind(item)
    return (
      kind === 'form_submit' ||
      kind === 'destructive' ||
      (item.risk === 'mutating' && hasNonAuthPrimaryGoal(goal, item))
    )
  })
}

// Checks whether another open non-auth target workflow item still remains in scope besides `excludeItemId`.
function hasOtherOpenNonAuthTargetItem(
  scope: TestScope,
  excludeItemId: string,
  goal: string
): boolean {
  return scope.items.some(
    (item) =>
      item.id !== excludeItemId &&
      (item.status === 'pending' || item.status === 'in_progress') &&
      hasNonAuthPrimaryGoal(goal, item) &&
      !isPureAuthOrRegChecklistItem(item)
  )
}

// --- Turn Finalization Enforcement ---

// Evaluates whether an auth-prerequisite submission actually progressed past the auth gate.
function hasAuthPrerequisiteProgressed(opts: {
  obs: Observation
  post: Observation
  verify: VerifyOutcome
  regSubmitNeedsLoginVerify: boolean
  isAuthenticated: boolean
  hasCompletedLogin: boolean
}): boolean {
  const { obs, post, verify, regSubmitNeedsLoginVerify, isAuthenticated, hasCompletedLogin } = opts
  if (regSubmitNeedsLoginVerify) return false
  const leftAuthRoute = isAuthRouteUrl(obs.url) && !isAuthRouteUrl(post.url)
  const closedAuthModal = obs.dialogs.length > 0 && post.dialogs.length < obs.dialogs.length
  if (verify.verdict !== 'met' && !leftAuthRoute && !closedAuthModal) return false
  return (
    leftAuthRoute ||
    closedAuthModal ||
    isAuthenticated ||
    hasCompletedLogin ||
    Boolean(verify.hasNewPositiveFeedback)
  )
}

/** Plans item-update interceptions and `goal_complete` overrides before `memory.record()` runs. */
export function planAuthPrerequisiteGuard(opts: {
  goal: string
  obs: Observation
  post: Observation
  executedActions: AgentAction[]
  actionSummaries: string[]
  actedInsideDialog: boolean
  submitLabel?: string
  decision: AgentDecision
  verify: VerifyOutcome
  regSubmitNeedsLoginVerify: boolean
  isAuthenticated: boolean
  memory: RunMemory
  ledger?: Pick<EvidenceLedger, 'hasConfirmedSubmit'>
}): AuthPrerequisiteGuardPlan {
  const {
    goal,
    obs,
    post,
    executedActions,
    actionSummaries,
    actedInsideDialog,
    submitLabel,
    decision,
    verify,
    regSubmitNeedsLoginVerify,
    isAuthenticated,
    memory,
    ledger,
  } = opts

  const noop: AuthPrerequisiteGuardPlan = {
    active: false,
    authProgressed: false,
    skipPrimarySubmissionLedger: false,
    overrideGoalComplete: false,
    interceptedItemIds: [],
    approvedPureRegUpdates: [],
    filteredItemUpdates: decision.itemUpdates,
  }

  const isAuthStep = isAuthPrerequisiteSubmitStep(obs.url, executedActions, {
    obs,
    actionSummaries,
    actedInsideDialog,
    submitLabel,
  })
  if (!isAuthStep) return noop

  if (!hasMutatingNonAuthTargetInScope(memory.scope, goal)) return noop

  const hasNonAuthTarget =
    hasNonAuthPrimaryGoal(goal, decision.checklistItemId ? memory.item(decision.checklistItemId) : undefined) ||
    hasNonAuthPrimaryGoal(goal) ||
    decision.itemUpdates.some(
      (u) => u.status === 'passed' && hasNonAuthPrimaryGoal(goal, memory.item(u.itemId))
    )
  if (!hasNonAuthTarget) return noop

  const authProgressed = hasAuthPrerequisiteProgressed({
    obs,
    post,
    verify,
    regSubmitNeedsLoginVerify,
    isAuthenticated,
    hasCompletedLogin: memory.hasCompletedLogin,
  })
  // Never stamp prerequisite-completed notes before auth/registration actually progressed.
  if (!authProgressed) return noop

  const isLoginPrerequisiteClick = executedActions.some((a, idx) => {
    if (a.type !== 'click') return false
    const { label } = resolveClickedActionInfo(a, idx, {
      obs,
      actionSummaries,
      actedInsideDialog,
      submitLabel,
    })
    return LOGIN_SUBMIT_LABEL_RE.test(label)
  })
  if (!isLoginPrerequisiteClick && ledger && !ledger.hasConfirmedSubmit()) {
    return noop
  }

  const interceptedItemIds: string[] = []
  const approvedPureRegUpdates: Array<{ itemId: string; note: string }> = []
  const filteredItemUpdates: AgentDecision['itemUpdates'] = []

  for (const update of decision.itemUpdates) {
    if (update.status !== 'passed') {
      filteredItemUpdates.push(update)
      continue
    }
    const targetItem = memory.item(update.itemId)
    if (!targetItem || !hasNonAuthPrimaryGoal(goal, targetItem)) {
      filteredItemUpdates.push(update)
      continue
    }
    if (isRegistrationOrValidationItem(targetItem)) {
      if (isPureAuthOrRegChecklistItem(targetItem) && hasOtherOpenNonAuthTargetItem(memory.scope, targetItem.id, goal)) {
        approvedPureRegUpdates.push({ itemId: targetItem.id, note: update.note })
      } else {
        filteredItemUpdates.push(update)
      }
      continue
    }
    // Allow a dedicated pure-registration item to pass only when a separate non-auth target item stays open
    if (
      isPureAuthOrRegChecklistItem(targetItem) &&
      hasOtherOpenNonAuthTargetItem(memory.scope, targetItem.id, goal)
    ) {
      approvedPureRegUpdates.push({ itemId: targetItem.id, note: update.note })
      continue
    }
    interceptedItemIds.push(targetItem.id)
  }

  return {
    active: true,
    authProgressed,
    skipPrimarySubmissionLedger: true,
    overrideGoalComplete: true,
    interceptedItemIds,
    approvedPureRegUpdates,
    filteredItemUpdates,
  }
}

/** Keeps intercepted non-auth items `in_progress`, resets transient submit flags, and queues next-step guidance. */
export function applyAuthPrerequisitePostRecord(opts: {
  plan: AuthPrerequisiteGuardPlan
  decision: AgentDecision
  stepId: string
  goal: string
  memory: RunMemory
  state: RunnerLoopState
  pendingNotes: string[]
}): void {
  const { plan, decision, stepId, goal, memory, state, pendingNotes } = opts
  if (!plan.active || !plan.authProgressed) return

  for (const approved of plan.approvedPureRegUpdates) {
    memory.transition(approved.itemId, 'passed', {
      stepId,
      reason: approved.note || 'Account registration completed',
      force: true,
    })
  }

  for (const itemId of plan.interceptedItemIds) {
    const item = memory.item(itemId)
    if (!item || isRegistrationOrValidationItem(item)) continue
    memory.transition(itemId, 'in_progress', {
      stepId: decision.checklistItemId === itemId ? stepId : undefined,
      reason: AUTH_PREREQUISITE_ITEM_NOTE,
      force: true,
    })
  }

  // If every checklist item still ended up terminal on an auth-prerequisite turn, reopen the primary target item
  const allItemsTerminal =
    memory.scope.items.length > 0 &&
    memory.scope.items.every((i) => i.status !== 'pending' && i.status !== 'in_progress')
  if (allItemsTerminal && plan.overrideGoalComplete) {
    const reopenTarget = [...memory.scope.items]
      .reverse()
      .find(
        (i) =>
          i.status === 'passed' &&
          !isRegistrationOrValidationItem(i) &&
          hasNonAuthPrimaryGoal(goal, i) &&
          !isPureAuthOrRegChecklistItem(i)
      )
    if (reopenTarget) {
      memory.transition(reopenTarget.id, 'in_progress', {
        reason: AUTH_PREREQUISITE_ITEM_NOTE,
        force: true,
      })
    }
  }

  if (plan.authProgressed) {
    state.pendingPrimaryWorkflowAfterAuth = true
    state.attemptedSubmitClick = false
    state.clickedPreviewInRun = false
    state.clickedFinalSubmitInRun = false
    state.pendingCreatedRecordDrafts.clear()
    state.pendingSubmittedEntityValues.clear()
    memory.hasMutatedNonAuthForm = false
  }

  if (!pendingNotes.includes(AUTH_PREREQUISITE_PENDING_NOTE)) {
    pendingNotes.push(AUTH_PREREQUISITE_PENDING_NOTE)
  }
}

/** Clears `pendingPrimaryWorkflowAfterAuth` once the agent actually progresses the target workflow on the destination page. */
export function syncPendingPrimaryWorkflowAfterAuth(opts: {
  planActive: boolean
  obs: Observation
  executedActions: AgentAction[]
  goal: string
  memory: RunMemory
  state: RunnerLoopState
}): void {
  const { planActive, obs, executedActions, goal, memory, state } = opts
  if (planActive || !state.pendingPrimaryWorkflowAfterAuth) return

  const hasOpenNonAuthSubmit = memory.scope.items.some(
    (i) =>
      (i.status === 'pending' || i.status === 'in_progress') &&
      inferItemKind(i) === 'form_submit' &&
      hasNonAuthPrimaryGoal(goal, i) &&
      !isPureAuthOrRegChecklistItem(i)
  )
  const actedOnDestinationPage =
    !isAuthRouteUrl(obs.url) &&
    executedActions.some(
      (a) => a.type !== 'scroll' && a.type !== 'hover' && a.type !== 'listMore' && a.type !== 'wait'
    )

  if (
    memory.hasSubmittedForm ||
    (actedOnDestinationPage && (state.attemptedSubmitClick || !hasOpenNonAuthSubmit))
  ) {
    state.pendingPrimaryWorkflowAfterAuth = false
  }
}
