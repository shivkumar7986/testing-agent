// Pure view-hash auto-vision trigger policy and state helpers for planner and executor turns.
// Main entry points: `shouldAttachPlannerVision`, `shouldAttachVision`, `recordVisionAttached`, `didTurnTransitionView`.
import type { AgentAction } from '@testing-agent/shared'
import type { Observation } from './observe'
import type { ActionRole, ViewKind } from './proofGate'

// --- Types & Constants ---

export const MAX_AUTO_VISION_PER_RUN = 12

export type VisionMode = 'off' | 'never' | 'on_demand' | 'always'

export type VisionAttachReason =
  | 'disabled'
  | 'always'
  | 'cap_reached'
  | 'new_view'
  | 'view_transition'
  | 'recovery'
  | 'unchanged_view'

/** Mutable vision tracking counters and hashes persisted across turns in `RunnerLoopState`. */
export interface VisionTriggerState {
  seenVisionHashes: Set<string>
  lastVisionHash: string | null
  autoVisionCount: number
}

/** Inputs evaluated by `shouldAttachVision` before deciding whether to capture a viewport screenshot. */
export interface VisionTriggerInput {
  visionMode: VisionMode
  providerHasVision: boolean
  currentViewHash: string
  state: VisionTriggerState
  lastVerdict?: 'met' | 'not_met' | 'unclear'
  hadBlockedAction?: boolean
  prevActionTransitionedView?: boolean
}

/** Result returned by `shouldAttachVision` indicating whether to capture and why. */
export interface VisionTriggerDecision {
  attach: boolean
  reason: VisionAttachReason
}

// --- Helpers ---

/** Creates fresh per-run vision tracking state for `RunnerLoopState` or isolated tests. */
export function createVisionTriggerState(): VisionTriggerState {
  return {
    seenVisionHashes: new Set<string>(),
    lastVisionHash: null,
    autoVisionCount: 0,
  }
}

/** Returns true when the initial planner call should receive a 1280x800 viewport screenshot. */
export function shouldAttachPlannerVision(
  visionMode: VisionMode,
  providerHasVision: boolean
): boolean {
  return visionMode !== 'never' && visionMode !== 'off' && providerHasVision
}

/** Returns true when the just-completed turn performed a submit, modal-close/open, or navigation transition. */
export function didTurnTransitionView(opts: {
  preObs: Observation
  postObs: Observation
  preViewKind: ViewKind
  postViewKind: ViewKind
  ledgerRole: ActionRole
  executedActions: AgentAction[]
}): boolean {
  const { preObs, postObs, preViewKind, postViewKind, ledgerRole, executedActions } = opts
  if (postObs.pathname !== preObs.pathname) return true
  if (postObs.dialogs.length !== preObs.dialogs.length) return true
  if (preViewKind !== postViewKind) return true
  if (
    ledgerRole === 'submit_click' ||
    ledgerRole === 'auth_submit' ||
    ledgerRole === 'close_dialog' ||
    ledgerRole === 'open_auth_dialog'
  ) {
    return true
  }
  return executedActions.some((a) => a.type === 'navigate' || a.type === 'goBack')
}

// --- Main Flow ---

/** Evaluates whether a viewport screenshot should be attached for the upcoming `decideStep` call. */
export function shouldAttachVision(input: VisionTriggerInput): VisionTriggerDecision {
  const {
    visionMode,
    providerHasVision,
    currentViewHash,
    state,
    lastVerdict,
    hadBlockedAction,
    prevActionTransitionedView,
  } = input

  if (visionMode === 'never' || visionMode === 'off' || !providerHasVision) {
    return { attach: false, reason: 'disabled' }
  }
  if (visionMode === 'always') {
    return { attach: true, reason: 'always' }
  }
  if (state.autoVisionCount >= MAX_AUTO_VISION_PER_RUN) {
    return { attach: false, reason: 'cap_reached' }
  }

  const hashChanged = currentViewHash !== state.lastVisionHash
  if (hashChanged && !state.seenVisionHashes.has(currentViewHash)) {
    return { attach: true, reason: 'new_view' }
  }
  if (hashChanged && prevActionTransitionedView) {
    return { attach: true, reason: 'view_transition' }
  }
  if (lastVerdict === 'not_met' || lastVerdict === 'unclear' || hadBlockedAction) {
    return { attach: true, reason: 'recovery' }
  }

  return { attach: false, reason: 'unchanged_view' }
}

/** Updates `seenVisionHashes`, `lastVisionHash`, and `autoVisionCount` after a screenshot attaches under `on_demand`. */
export function recordVisionAttached(
  state: VisionTriggerState,
  viewHash: string,
  visionMode: VisionMode
): void {
  if (visionMode !== 'on_demand') return
  state.lastVisionHash = viewHash
  state.seenVisionHashes.add(viewHash)
  state.autoVisionCount += 1
}
