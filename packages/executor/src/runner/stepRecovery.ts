// Post-action outcome tracking, upload/navigation/email recovery, and registration credential refill.
// Edit this file when changing post-act() bookkeeping, duplicate-email/password retries, or upload retry unlocks.
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { AgentAction, AgentDecision, TestScope } from '@testing-agent/shared'
import { buildContainerSig, inferItemKind, type AgentHint, type RunMemory } from '@testing-agent/ai'
import type { SecretVault } from '../index'
import type { act } from '../autonomous/act'
import {
  isLoginPromptVisible,
  isOtpPromptVisible,
  isPasswordInputElement,
  isRegistrationPromptVisible,
  isSignupOrRegistrationFormActive,
  type AuthController,
} from '../autonomous/authController'
import {
  FORWARD_SUBMIT_BTN_RE,
  isClickableObservedElement,
  type Observation,
} from '../autonomous/observe'
import { isNativeSubmitOrImageHint } from '../autonomous/proofGate'
import type { attachTelemetry } from '../autonomous/telemetry'
import {
  ACCOUNT_UNVERIFIED_RE,
  type PageFeedback,
  type VerifyOutcome,
} from '../autonomous/verify'
import {
  clearUploadTriedKeys,
  isMeaningfulCreatedValue,
  normalizeSectionKey,
  safeObserve,
} from './helpers'
import {
  UPLOAD_ERR_RE,
  type RunnerLoopState,
  type TurnActionState,
} from './types'

type ActResult = Awaited<ReturnType<typeof act>>

// --- Post-act() Outcome & Effect Tracking ---

/** Tracks `standardChecks` execution counts, zero-check retry locks, and validation findings for the turn. */
export function recordStandardChecksOutcome(opts: {
  action: AgentAction
  res: ActResult
  currentObs: Observation
  stepId: string
  checklistItemId?: string
  state: RunnerLoopState
  turn: TurnActionState
  pendingNotes: string[]
}): void {
  const { action, res, currentObs, stepId, checklistItemId, state, turn, pendingNotes } = opts
  if (action.type === 'standardChecks') {
    turn.attemptedStandardChecksInTurn = true
    const stdForm =
      currentObs.forms.find((f) => f.submitId === action.formAgentId) || currentObs.forms[0]
    const stdSig =
      buildContainerSig(
        currentObs.pathname,
        currentObs.dialogs[0]?.title,
        stdForm?.id
      ) || currentObs.pathname
    if (res.standardChecks?.length) {
      turn.standardChecksContainerSig = stdSig
      state.zeroStandardChecksCountBySig.delete(stdSig)
    } else {
      const nextZeroCount = (state.zeroStandardChecksCountBySig.get(stdSig) ?? 0) + 1
      state.zeroStandardChecksCountBySig.set(stdSig, nextZeroCount)
      if (nextZeroCount === 1) {
        turn.shouldSkipLockZeroStandardChecks = true
        pendingNotes.push(
          'standardChecks ran 0 checks because the active form/modal does not have a visible Submit button yet. Do NOT leave the modal or touch footer Contact/Get-In-Touch forms — fill the currently visible field(s) inside the modal first to reveal the remaining fields and Submit button.'
        )
      } else {
        turn.shouldSkipLockZeroStandardChecks = false
        pendingNotes.push(
          'standardChecks found no runnable checks in this form — do not retry standardChecks or touch footer forms; proceed directly to filling and submitting the active form.'
        )
      }
    }
  }

  if (action.type === 'listMore') {
    state.expandRegionForNextObs = action.region || 'main'
  }

  if (res.standardChecks?.length) {
    turn.ranStandardChecksCount = res.standardChecks.length
    turn.ranNonSkippedStandardChecks = res.standardChecks.filter((c) => c.status !== 'skipped').length
    for (const chk of res.standardChecks) {
      if (chk.status === 'failed') {
        turn.stdFindings.push({
          id: crypto.randomUUID(),
          category: 'form_validation',
          severity: 'major',
          title: `Form validation failed: ${chk.ruleName}`.slice(0, 160),
          detail: chk.error || `${chk.ruleName} validation did not behave as expected`,
          source: 'detector',
          stepId,
          checklistItemId,
          url: currentObs.url,
          fingerprint: currentObs.fingerprint,
          evidence: {},
        })
      }
    }
  }
}

/** Handles stale-handle and action-error/disabled-submit failures; returns true when the action batch should stop. */
export function handleActionFailure(opts: {
  action: AgentAction
  actionIdx: number
  decision: AgentDecision
  res: ActResult
  currentObs: Observation
  targetEl?: Observation['elements'][number]
  targetSig?: string
  actionContainerSig?: string
  memory: RunMemory
  vault: SecretVault
  turn: TurnActionState
  pendingHints: AgentHint[]
  pendingNotes: string[]
}): boolean {
  const {
    action,
    actionIdx,
    decision,
    res,
    currentObs,
    targetEl,
    targetSig,
    actionContainerSig,
    memory,
    vault,
    turn,
    pendingHints,
    pendingNotes,
  } = opts

  if (res.stale) {
    turn.lastFailedAction = action
    pendingHints.push('stale_handle')
    pendingNotes.push(`Handle for ${action.type} became stale; re-observe and pick the fresh element ID.`)
    if (actionIdx < decision.actions.length - 1) turn.batchTruncated = true
    return true
  }

  const isProgressionSubmitClick =
    action.type === 'click' &&
    (/^(?:preview|register|submit|confirm|next|continue)$/i.test((targetEl?.name || '').trim()) ||
      Boolean(targetEl && isNativeSubmitOrImageHint(targetEl)))
  const isSkippedDisabledSummary = /skipped\s*\(disabled/i.test(res.summary || '')

  if (!res.error && !(isProgressionSubmitClick && isSkippedDisabledSummary)) {
    return false
  }

  turn.lastFailedAction = action
  const scrubbedErr = vault.scrub(res.error || res.summary || 'skipped (disabled)')
  const isDisabledProgressionBtn =
    isProgressionSubmitClick && /disabled/i.test(`${scrubbedErr} ${res.summary || ''}`)
  const isStalePostMutationDisable = turn.mutatedInTurn && /\bDISABLED\b/.test(scrubbedErr)
  const isSelectOcclusionFailure =
    action.type === 'select' &&
    /occlud|intercept|pointer\s*events|timeout|did not stick|remained/i.test(scrubbedErr)
  if (
    !isDisabledProgressionBtn &&
    !isStalePostMutationDisable &&
    !isSelectOcclusionFailure &&
    !/Secret placeholder not configured/i.test(res.error || '') &&
    /DISABLED|blocked|intercepted|no file input|not a file input|not found in/i.test(scrubbedErr)
  ) {
    memory.markHardBlocked(currentObs.structuralFp, action, targetSig, actionContainerSig)
  }
  if (isDisabledProgressionBtn) {
    const btnName = (targetEl?.name || 'Submit').trim()
    const checkboxHints = (currentObs.uncheckedCandidateCheckboxes || []).slice(0, 5)
    const errorHints = (currentObs.visibleValidationHints || []).slice(0, 3)
    const detailParts: string[] = []
    if (checkboxHints.length > 0) {
      detailParts.push(`Unchecked candidate checkboxes: [${checkboxHints.map((c) => `"${c}"`).join(', ')}].`)
    }
    if (errorHints.length > 0) {
      detailParts.push(`Visible error/helper hints: [${errorHints.map((h) => `"${h}"`).join(', ')}].`)
    }
    const hasMissingRequired = currentObs.forms.some((f) => f.missingRequired.length > 0)
    if (currentObs.forms.length === 0) {
      pendingNotes.push(
        `"${btnName}" is currently disabled (${scrubbedErr}). ${detailParts.join(' ')} Inspect the page DOM state instead of filling missing_required fields.`
      )
    } else if (hasMissingRequired) {
      pendingNotes.push(
        `"${btnName}" is currently disabled (${scrubbedErr}). ${detailParts.join(' ')} Fill remaining missing_required fields in FORM_STATUS, check any required/agreement checkbox, or fix any visible error/length/format rule, then click "${btnName}" once enabled.`
      )
    } else {
      pendingNotes.push(
        `"${btnName}" is currently disabled (${scrubbedErr}). ${detailParts.join(' ')} Check any required/agreement checkbox or fix any visible error/length/format rule, then click "${btnName}" once enabled.`
      )
    }
  } else {
    pendingNotes.push(`Action error: ${scrubbedErr}. Try another element, value, or mark item blocked/failed.`)
  }
  if (actionIdx < decision.actions.length - 1) {
    turn.batchTruncated = true
    const skipped = decision.actions
      .slice(actionIdx + 1)
      .map((a) => `${a.type}${'agentId' in a && a.agentId ? `(${a.agentId})` : ''}`)
      .join(', ')
    pendingNotes.push(
      `Stopped batch after error on ${action.type}; skipped remaining action(s): ${skipped}.`
    )
  }
  return true
}

/** Records mutations, created-entity hints, submission/login/upload flags, and captures; returns true to pause batch. */
export function recordSuccessfulActionEffects(opts: {
  action: AgentAction
  actionIdx: number
  decision: AgentDecision
  res: ActResult
  currentObs: Observation
  targetId: string
  targetEl?: Observation['elements'][number]
  targetSig?: string
  isFileTriggerClick: boolean
  currentUploadKey: string
  filledFormCount: number
  isRegistrationGoal: boolean
  selectedItem?: TestScope['items'][number]
  actionStartedAt: number
  actionEndedAt: number
  preActionFeedback?: PageFeedback
  memory: RunMemory
  auth: AuthController
  vault: SecretVault
  state: RunnerLoopState
  turn: TurnActionState
  pendingNotes: string[]
}): boolean {
  const {
    action,
    actionIdx,
    decision,
    res,
    currentObs,
    targetId,
    targetEl,
    targetSig,
    isFileTriggerClick,
    currentUploadKey,
    filledFormCount,
    isRegistrationGoal,
    selectedItem,
    actionStartedAt,
    actionEndedAt,
    preActionFeedback,
    memory,
    auth,
    vault,
    state,
    turn,
    pendingNotes,
  } = opts

  if (targetEl?.inDialog) turn.actedInsideDialog = true
  if (action.type === 'fill' || action.type === 'select' || action.type === 'check' || action.type === 'upload') {
    turn.mutatedInTurn = true
    const isSearchOrFilterControl =
      targetEl?.widget === 'search' ||
      /\b(search|filter|query|find)\b/i.test(targetEl?.name || '')
    if (!isLoginPromptVisible(currentObs)) {
      memory.hasMutatedNonAuthForm = true
      if (
        !isSearchOrFilterControl &&
        (currentObs.forms.length > 0 || currentObs.dialogs.length > 0)
      ) {
        memory.invalidateFormSubmission(
          buildContainerSig(
            currentObs.pathname,
            currentObs.dialogs[0]?.title,
            currentObs.forms[0]?.id
          )
        )
        state.attemptedSubmitClick = false
      }
    }
    if (targetEl?.inDialog || currentObs.dialogs.length > 0) {
      state.filledFieldInDialog = true
    }
    const isValidationStep = Boolean(
      selectedItem && inferItemKind(selectedItem) === 'form_validation'
    )
    const fieldKey = targetSig || targetId || targetEl?.name || String(actionIdx)
    if (
      action.type === 'fill' &&
      typeof action.value === 'string' &&
      !action.valueRef &&
      !isLoginPromptVisible(currentObs) &&
      !isSearchOrFilterControl &&
      targetEl &&
      !isPasswordInputElement(targetEl)
    ) {
      const trimmedVal = action.value.trim()
      const fieldMeta = `${targetEl.name || ''} ${targetEl.actionHint || ''}`
      if (
        trimmedVal.length >= 3 &&
        trimmedVal.length <= 120 &&
        /\b(title|name|slug|heading|album|video|post|article|subject|label)\b/i.test(
          fieldMeta
        )
      ) {
        state.pendingCreatedRecordDrafts.add(trimmedVal)
      }
      // Track non-secret filled values for strict post-submit DOM proof (skip negative validation steps)
      if (
        !isValidationStep &&
        !/pass|pwd|otp|code|token|secret|cvv/i.test(fieldMeta) &&
        !vault.keyFor(action.value)
      ) {
        const scrubbedVal = vault.scrub(action.value).trim()
        if (isMeaningfulCreatedValue(scrubbedVal)) {
          state.pendingSubmittedEntityValues.set(fieldKey, scrubbedVal)
        }
      }
    } else if (
      action.type === 'select' &&
      !isValidationStep &&
      !isLoginPromptVisible(currentObs) &&
      !isSearchOrFilterControl &&
      typeof action.option === 'string'
    ) {
      const chosenMatch = res.summary?.match(/^Selected "(.+)" in "/)
      const rawChosen = chosenMatch ? chosenMatch[1] : action.option
      const scrubbedOpt = vault.scrub(rawChosen).trim()
      const isPlaceholderOpt = /^(?:select|choose|please\s+(?:select|choose)|--)/i.test(scrubbedOpt)
      if (!isPlaceholderOpt && isMeaningfulCreatedValue(scrubbedOpt)) {
        state.pendingSubmittedEntityValues.set(fieldKey, scrubbedOpt)
      }
    }
    // Track non-secret filled/selected/checked field labels per route for compressed history
    const fieldMetaForLabel = `${targetEl?.name || ''} ${targetEl?.actionHint || ''}`
    const isSecretField =
      ('valueRef' in action && Boolean(action.valueRef)) ||
      (targetEl && isPasswordInputElement(targetEl)) ||
      /\b(pass|pwd|otp|code|token|secret|cvv)\b/i.test(fieldMetaForLabel)
    if (!isValidationStep && !isLoginPromptVisible(currentObs) && !isSearchOrFilterControl && !isSecretField) {
      const cleanFieldLabel = (targetEl?.name || '').replace(/\s+/g, ' ').trim()
      if (cleanFieldLabel) {
        const pathLabels = state.filledFieldLabelsByPath.get(currentObs.pathname) ?? new Set<string>()
        pathLabels.add(cleanFieldLabel)
        state.filledFieldLabelsByPath.set(currentObs.pathname, pathLabels)
      }
    }
  }
  auth.captureRegistrationFill(currentObs, action, targetEl)
  if (action.type === 'click' || action.type === 'upload') {
    const matchedGap = (currentObs.emptySections || []).find(
      (g) =>
        (g.triggerId && g.triggerId === targetId) ||
        (g.triggerLabel &&
          targetEl?.name &&
          g.triggerLabel.toLowerCase() === targetEl.name.toLowerCase())
    )
    if (matchedGap) {
      const secKey = normalizeSectionKey(matchedGap.section)
      state.attemptedSectionTriggers.add(secKey)
      state.activeEmptySectionKey = secKey
    }
  }
  if (action.type === 'upload' || isFileTriggerClick) {
    state.lastUploadTargetKey = currentUploadKey
  }
  if (action.type === 'upload') {
    memory.hasUploadedImage = true
    memory.hasUploadedFileInRun = true
    if (!/^Opened upload dialog/i.test(res.summary || '')) {
      turn.uploadedDirectlyInTurn = true
      turn.uploadedTargetKeyInTurn = currentUploadKey
    }
  }
  if (
    action.type === 'click' &&
    (currentObs.dialogs.length > 0 || Boolean(targetEl?.inDialog)) &&
    /\b(add\s*image|crop|save\s*image|apply\s*crop)\b/i.test(targetEl?.name || '')
  ) {
    turn.clickedCropConfirmInTurn = true
  }
  const clickedLabel = targetEl?.name || ''
  if (action.type === 'click' && /\b(preview|register|submit)\b/i.test(clickedLabel)) {
    state.refilledEmailValue = null
  }
  if (action.type === 'click' && /\bpreview\b/i.test(clickedLabel)) {
    turn.clickedPreviewInTurn = true
    state.clickedPreviewInRun = true
  }
  if (
    (action.type === 'click' || (action.type === 'press' && action.key.toLowerCase() === 'enter')) &&
    /\b(log\s*out|sign\s*out)\b/i.test(clickedLabel)
  ) {
    auth.markLoggedOut()
    state.lastSavedVerifiedAuth = false
  }
  const isNonSubmitDialogBtn =
    /\b(close|cancel|dismiss|back|previous|reset|clear|add\s*image|crop|upload|apply\s*(?:now|filter|crop))\b|×|✕/i.test(
      clickedLabel
    )
  const isPreviewLabel = /\bpreview\b/i.test(clickedLabel)
  const isExplicitLoginBtnClick =
    /\b(log\s*in|sign\s*in)\b/i.test(clickedLabel) &&
    !/\b(sign\s*up|regist\w*|create\s+account|already\s+have)\b/i.test(clickedLabel)
  const isLoginActionClick =
    !isNonSubmitDialogBtn &&
    ((!isSignupOrRegistrationFormActive(currentObs) && isLoginPromptVisible(currentObs)) ||
      (!auth.isVerifiedAuthenticated && isExplicitLoginBtnClick))
  if (action.type === 'click' && isLoginActionClick) {
    turn.attemptedLoginClickInTurn = true
  }
  if (
    action.type === 'click' &&
    auth.otpState === 'ready' &&
    isOtpPromptVisible(currentObs).visible &&
    /\b(verify|submit|confirm|continue|next|validate)\b/i.test(clickedLabel)
  ) {
    turn.attemptedOtpSubmitInTurn = true
  }
  const isNamedSubmitClick =
    action.type === 'click' &&
    !isLoginActionClick &&
    !isNonSubmitDialogBtn &&
    !isPreviewLabel &&
    (currentObs.forms.length > 0 || currentObs.dialogs.length > 0 || Boolean(targetEl?.inDialog)) &&
    /\b(submit|register|join(?:\s+\w+)?|create\s*account|sign\s*up|processing|apply\s+(?:temporary|details|for\s+this\s+job)|confirm\s+application)\b/i.test(
      clickedLabel
    )
  const isDialogFormActionClick =
    action.type === 'click' &&
    !isLoginActionClick &&
    !isNonSubmitDialogBtn &&
    !isPreviewLabel &&
    currentObs.dialogs.length > 0 &&
    currentObs.forms.length > 0 &&
    (state.filledFieldInDialog || filledFormCount >= 1) &&
    (targetEl?.role === 'button' || targetEl?.role === 'submit')
  if (!isLoginActionClick && !isPreviewLabel && (res.isSubmission || isNamedSubmitClick || isDialogFormActionClick)) {
    state.attemptedSubmitClick = true
  }
  const isFinalSubmitClick =
    action.type === 'click' &&
    !isLoginActionClick &&
    !isNonSubmitDialogBtn &&
    !isPreviewLabel &&
    targetEl?.region !== 'header' &&
    targetEl?.region !== 'footer' &&
    targetEl?.region !== 'sidebar' &&
    !targetEl?.rowContext &&
    Boolean(targetEl && isClickableObservedElement(targetEl)) &&
    FORWARD_SUBMIT_BTN_RE.test(clickedLabel.trim())
  if (isFinalSubmitClick) {
    state.clickedFinalSubmitInRun = true
  }
  const isRegPageCtx =
    isRegistrationPromptVisible(currentObs) ||
    /\/[^/]*(?:register|registration|sign[-_]?up|join|create[-_]?account)[^/]*(?:\/|$|\?)/i.test(
      currentObs.pathname || ''
    ) ||
    currentObs.dialogs.some((d) =>
      /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account|join)\b/i.test(
        d.title || ''
      )
    ) ||
    (isRegistrationGoal && state.clickedPreviewInRun)
  const isExplicitRegSubmitName =
    !isPreviewLabel &&
    /\b(register|sign\s*up|create\s+account|complete\s+registration)\b/i.test(
      clickedLabel
    ) && !/\b(already\s+have|edit|back|cancel|close)\b/i.test(clickedLabel)
  const isFinalRegSubmitBtn =
    action.type === 'click' &&
    !isLoginActionClick &&
    !isNonSubmitDialogBtn &&
    !isPreviewLabel &&
    targetEl?.region !== 'header' &&
    targetEl?.region !== 'footer' &&
    targetEl?.region !== 'sidebar' &&
    !targetEl?.rowContext &&
    (isExplicitRegSubmitName ||
      (isFinalSubmitClick && (state.clickedPreviewInRun || isRegPageCtx)))
  const hadFilledRegInputs =
    filledFormCount >= 1 ||
    memory.hasMutatedNonAuthForm ||
    state.clickedPreviewInRun ||
    Boolean(auth.regCapture.email || auth.regCapture.password)
  if (
    isRegPageCtx &&
    isFinalRegSubmitBtn &&
    (hadFilledRegInputs ||
      /\b(register|complete\s+registration|create\s+account)\b/i.test(clickedLabel))
  ) {
    state.registrationSubmitted = true
    turn.clickedFinalRegSubmitInTurn = true
  }
  const isRegFormActiveNow =
    !isLoginPromptVisible(currentObs) &&
    (isRegistrationPromptVisible(currentObs) ||
      isSignupOrRegistrationFormActive(currentObs) ||
      /\/[^/]*(?:register|registration|sign[-_]?up|create[-_]?account)[^/]*(?:\/|$|\?)/i.test(
        currentObs.pathname || ''
      ) ||
      currentObs.dialogs.some(
        (d) =>
          /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account)\b/i.test(d.title || '') &&
          !/\b(log\s*in|sign\s*in)\b/i.test(d.title || '')
      ))
  const isAuthSwitchClick =
    /\b(already\s+(?:registered|have|a\s+member|signed\s+up)|log\s*in|sign\s*in)\b/i.test(
      clickedLabel
    ) && !/\b(register|sign\s*up|create\s+account)\b/i.test(clickedLabel)
  const isRegSubmitBtnClick =
    action.type === 'click' &&
    !isLoginActionClick &&
    !isNonSubmitDialogBtn &&
    !isAuthSwitchClick &&
    targetEl?.region !== 'header' &&
    targetEl?.region !== 'footer' &&
    targetEl?.region !== 'sidebar' &&
    !targetEl?.rowContext &&
    /\b(preview|register|submit|sign\s*up|create\s*(?:your\s+|an?\s+)?account|complete\s+registration|join(?:\s+\w+)?|next|continue|confirm)\b/i.test(
      clickedLabel
    )
  const isRegEnterSubmit =
    action.type === 'press' &&
    action.key.toLowerCase() === 'enter' &&
    !isLoginPromptVisible(currentObs)
  const hasRegFormActivity =
    filledFormCount >= 1 ||
    turn.mutatedInTurn ||
    memory.hasMutatedNonAuthForm ||
    state.filledFieldInDialog ||
    state.clickedPreviewInRun ||
    auth.triedRegEmails.size > 0 ||
    Boolean(auth.regCapture.email || auth.regCapture.password)
  if (isRegFormActiveNow && hasRegFormActivity && (isRegSubmitBtnClick || isRegEnterSubmit)) {
    turn.attemptedRegSubmitInTurn = true
    auth.markRegistrationSubmitAttempted()
  }
  const isTwoStepLoginStepOne =
    isLoginActionClick && currentObs.elements.filter(isPasswordInputElement).length === 0
  const isPostRegLoginSubmit =
    (auth.isPostRegLoginVerify || isRegistrationGoal) &&
    isLoginPromptVisible(currentObs) &&
    !isTwoStepLoginStepOne &&
    !isNonSubmitDialogBtn &&
    ((action.type === 'click' &&
      (targetEl?.role === 'button' ||
        targetEl?.role === 'submit' ||
        /\b(log\s*in|sign\s*in|submit)\b/i.test(clickedLabel)) &&
      !/\b(forgot|reset|register|sign\s*up|create\s*account|join|google|facebook|apple|show|hide|toggle|remember)\b/i.test(
        clickedLabel
      )) ||
      (action.type === 'press' && action.key.toLowerCase() === 'enter'))
  if (isPostRegLoginSubmit) {
    turn.attemptedPostRegLoginSubmitInTurn = true
    turn.attemptedLoginClickInTurn = true
  }
  if ((res.isSubmission && !isTwoStepLoginStepOne) || isPostRegLoginSubmit) {
    turn.submissionActionStartedAt = actionStartedAt
    turn.submissionActionEndedAt = actionEndedAt
    turn.submissionPreFeedback = preActionFeedback || turn.turnPreFeedback
    turn.submissionAgentId = action.type === 'click' ? action.agentId : undefined
    turn.submissionCtx = {
      isSubmission: true,
      sawLoader: res.sawLoader,
      stillLoading: res.stillLoading,
      waitedMs: res.waitedMs,
      submitLabel: targetEl?.name || (isPostRegLoginSubmit ? 'Log In' : 'Submit'),
    }
  }
  turn.executedActions.push(action)
  turn.stepCaptures.push({
    action,
    locator: res.locator,
    framePath: res.framePath,
    url: currentObs.url,
    isPassword: Boolean(targetEl && isPasswordInputElement(targetEl)),
  })
  // Allow batching consecutive fill, non-cascading select, and non-revealing check actions in one turn
  const isBatchableInput =
    action.type === 'fill' || action.type === 'select' || action.type === 'check'
  if (!isBatchableInput || res.revealedNewFields) {
    if (actionIdx < decision.actions.length - 1) {
      turn.batchTruncated = true
      const deferred = decision.actions
        .slice(actionIdx + 1)
        .map((a) => `${a.type}${'agentId' in a && a.agentId ? `(${a.agentId})` : ''}`)
        .join(', ')
      pendingNotes.push(
        `Paused batch after ${action.type} so you can inspect the updated DOM before running remaining action(s): ${deferred}.`
      )
    }
    return true
  }
  return false
}

// --- Post-Verify Recovery (Duplicate Email, Nav Recovery, Uploads, Registration) ---

/** Rotates `runDemoEmail` and unlocks submit clicks when a public/non-auth form rejects a duplicate email. */
export function handleDuplicatePublicEmailRetry(opts: {
  isRegFlow: boolean
  verify: VerifyOutcome
  memory: RunMemory
  vault: SecretVault
  state: RunnerLoopState
  pendingNotes: string[]
}): boolean {
  const { isRegFlow, verify, memory, vault, state, pendingNotes } = opts
  if (
    isRegFlow ||
    verify.verdict !== 'not_met' ||
    !/already\s+(?:exist|exists|registered|applied|in\s+use|taken)|duplicate\s+email/i.test(
      verify.detail
    )
  ) {
    return false
  }
  const prevDemoEmail = state.runDemoEmail
  do {
    state.runDemoEmail = `qa${Date.now().toString(36).slice(-4)}${Math.floor(100 + Math.random() * 900)}@example.com`
  } while (state.runDemoEmail === prevDemoEmail)
  for (const key of Array.from(memory.triedActionKeys)) {
    if (/\bclick\b/i.test(key) && /\b(submit|apply|send|confirm)\b/i.test(key)) {
      memory.triedActionKeys.delete(key)
    }
  }
  pendingNotes.push(
    `Website rejected the email (${vault.scrub(verify.detail)}). Update the Email field to "${state.runDemoEmail}" (and re-enter the visible Security Code/Captcha if refreshed), then click Submit again.`
  )
  return true
}

/** Recovers previously blocked navigation items back to `in_progress` if a later `navigate` reaches that route. */
export function recoverBlockedNavigationItems(opts: {
  verify: VerifyOutcome
  executedActions: AgentAction[]
  post: Observation
  stepId: string
  memory: RunMemory
}): void {
  const { verify, executedActions, post, stepId, memory } = opts
  if (verify.verdict !== 'met' || !executedActions.some((a) => a.type === 'navigate')) return

  const cleanPostPath = post.pathname.split('?')[0].toLowerCase()
  const pathSegments = cleanPostPath
    .split(/[^a-z0-9]+/)
    .filter(
      (seg) =>
        seg.length >= 3 &&
        !['api', 'app', 'user', 'view', 'page', 'index', 'home'].includes(seg)
    )
  for (const item of memory.scope.items) {
    if (item.status !== 'blocked') continue
    const itemBlob = `${item.title} ${item.scenarios.join(' ')}`.toLowerCase()
    const isNavItem =
      /\b(navigat|open|go\s+to|visit|access|profile|dashboard|settings|account)\b/i.test(
        itemBlob
      )
    const matchesPath =
      (cleanPostPath.length > 1 && itemBlob.includes(cleanPostPath)) ||
      pathSegments.some((seg) => itemBlob.includes(seg))
    if (isNavItem && matchesPath) {
      memory.markStepPassed(stepId)
      memory.transition(item.id, 'in_progress', { stepId })
    }
  }
}

/** Records confirmed uploads and clears upload locks when validation requires additional images/files. */
export function handlePostUploadState(opts: {
  obs: Observation
  post: Observation
  verify: VerifyOutcome
  currentFormContainerSig?: string
  memory: RunMemory
  vault: SecretVault
  state: RunnerLoopState
  turn: TurnActionState
  pendingNotes: string[]
}): boolean {
  const { obs, post, verify, currentFormContainerSig, memory, vault, state, turn, pendingNotes } = opts
  const postHasUploadError =
    post.alerts.some((a) => UPLOAD_ERR_RE.test(a)) ||
    post.elements.some((e) =>
      Boolean(
        (e.inlineError && UPLOAD_ERR_RE.test(e.inlineError)) ||
        (e.constraints?.validationMessage &&
          UPLOAD_ERR_RE.test(e.constraints.validationMessage))
      )
    )
  if (
    !postHasUploadError &&
    turn.uploadedDirectlyInTurn &&
    verify.verdict === 'met' &&
    turn.uploadedTargetKeyInTurn
  ) {
    state.confirmedUploadKeys.add(turn.uploadedTargetKeyInTurn)
  } else if (
    !postHasUploadError &&
    turn.clickedCropConfirmInTurn &&
    post.dialogs.length < obs.dialogs.length &&
    state.lastUploadTargetKey
  ) {
    state.confirmedUploadKeys.add(state.lastUploadTargetKey)
    state.lastUploadTargetKey = ''
  }

  if (verify.verdict === 'not_met' && UPLOAD_ERR_RE.test(verify.detail)) {
    const postUploadPrefix = `${post.pathname}|`
    for (const key of Array.from(state.confirmedUploadKeys)) {
      if (key.startsWith(postUploadPrefix)) {
        state.confirmedUploadKeys.delete(key)
      }
    }
    clearUploadTriedKeys(memory, obs, post, currentFormContainerSig)
    pendingNotes.push(
      `Form requires additional images (${vault.scrub(verify.detail)}). Upload more images directly to the SAME form's drag-and-drop / file input zone inside the form — do NOT touch promotional "Upload Now" links outside the form.`
    )
    return true
  }
  return false
}

/** Returns true when `action` targets a password field in `obs` or `post` (or uses `secret:reg.password`). */
function isPasswordAction(obs: Observation, post: Observation, action: AgentAction): boolean {
  if (action.type === 'fill' && action.valueRef === 'secret:reg.password') return true
  if (!('agentId' in action) || !action.agentId) return false
  const el = obs.elements.find((e) => e.id === action.agentId)
  const postEl = post.elements.find((e) => e.id === action.agentId || (el?.sig && e.sig === el.sig))
  return Boolean((el && isPasswordInputElement(el)) || (postEl && isPasswordInputElement(postEl)))
}

/** Triggers post-registration login verification when registration submission leaves no clear confirmation banner. */
export function evaluateRegSubmitNeedsLoginVerify(opts: {
  obs: Observation
  post: Observation
  postFeedback: PageFeedback
  verify: VerifyOutcome
  filledFormCount: number
  auth: AuthController
  state: RunnerLoopState
  turn: TurnActionState
  pendingNotes: string[]
}): boolean {
  const { obs, post, postFeedback, verify, filledFormCount, auth, state, turn, pendingNotes } = opts
  const interactedWithPasswordInTurn =
    turn.executedActions.some((a) => isPasswordAction(obs, post, a)) ||
    Boolean(turn.lastFailedAction && isPasswordAction(obs, post, turn.lastFailedAction))
  const postCredErrCheck = auth.detectRegistrationCredentialError(post, postFeedback.errors, {
    interactedWithPasswordField: interactedWithPasswordInTurn,
  })
  const hasInlineRegValidationErr =
    (post.errors?.length ?? 0) > 0 ||
    post.elements.some((e) => Boolean(e.inlineError || e.constraints?.validationMessage)) ||
    postFeedback.errors.length > 0 ||
    /Blocked by native browser validation|Native browser validation triggered/i.test(
      verify.detail
    )
  if (turn.clickedFinalRegSubmitInTurn && (Boolean(postCredErrCheck) || hasInlineRegValidationErr)) {
    state.registrationSubmitted = false
  }
  if (state.ledger.latestView?.kind === 'preview_confirm') {
    state.registrationSubmitted = false
    state.clickedFinalSubmitInRun = false
  }
  const postRegPath = /\/(register|registration|sign[-_]?up|create[-_]?account)(?:\/|$|\?)/i.test(
    post.pathname || ''
  )
  const postFilledCount = post.formState.filter((s) => /:1($|:|!)/.test(s)).length
  const postTextForRegBanner = [
    post.title,
    ...post.headings,
    ...post.alerts,
    ...postFeedback.successes,
    ...postFeedback.statuses,
    ...post.telemetry.dialogMessages,
    post.bodyTextSample || '',
  ].join(' ')
  const hasClearRegSuccess =
    Boolean(verify.hasNewPositiveFeedback) ||
    Boolean(post.capturedFeedback?.some((ev) => ev.kind === 'confirmation')) ||
    /email verification required/i.test(verify.detail) ||
    ACCOUNT_UNVERIFIED_RE.test(postTextForRegBanner) ||
    /verification\s+(?:email|link)|activation\s+(?:email|link)|account\s+created|successfully\s+registered/i.test(
      postTextForRegBanner
    ) ||
    (verify.verdict === 'met' && post.pathname !== obs.pathname && !postRegPath)
  const reloadedBlankRegPage =
    postRegPath &&
    !hasClearRegSuccess &&
    (postFilledCount === 0 ||
      (filledFormCount >= 2 && postFilledCount < Math.floor(filledFormCount / 2)))
  const regSubmitNeedsLoginVerify =
    state.registrationSubmitted &&
    !state.postRegLoginCheckTriggered &&
    !postCredErrCheck &&
    !hasInlineRegValidationErr &&
    !hasClearRegSuccess &&
    (verify.verdict !== 'met' || reloadedBlankRegPage)
  if (regSubmitNeedsLoginVerify) {
    state.postRegLoginCheckTriggered = true
    auth.enablePostRegLoginVerification()
    verify.findings = verify.findings.filter(
      (f) => !/Submission stayed stuck on loading screen/i.test(f.title)
    )
    if (/Loading screen stayed active|Submission stayed stuck on loading screen/i.test(verify.detail)) {
      verify.verdict = 'unclear'
    }
    pendingNotes.push(
      'Registration was ALREADY submitted (no clear confirmation toast appeared or the page reset). Do NOT re-fill or re-submit the registration form. Instead, open the Login modal/page and attempt to log in using the exact same credentials (secret:login.username / secret:login.password) to verify whether the account was created. If login succeeds OR the website says the account needs email verification/activation, account creation is CONFIRMED (mark registration passed). If login says invalid/not found, report that registration failed.'
    )
  }
  return regSubmitNeedsLoginVerify
}

/** Recovers from duplicate-email or weak-password registration errors via direct DOM refill and re-observation. */
export async function handleRegistrationCredentialErrorRecovery(opts: {
  page: Page
  telemetry: ReturnType<typeof attachTelemetry>
  obs: Observation
  post: Observation
  postFeedback: PageFeedback
  windowRequestsCount: number
  isCompleteProfileGoal: boolean
  memory: RunMemory
  auth: AuthController
  vault: SecretVault
  state: RunnerLoopState
  turn: TurnActionState
  pendingNotes: string[]
}): Promise<{
  post: Observation
  cancelledRun: boolean
  unlockRegEmailFillAfterRecord: boolean
  unlockRegPasswordFillAfterRecord: boolean
}> {
  const {
    page,
    telemetry,
    obs,
    postFeedback,
    windowRequestsCount,
    isCompleteProfileGoal,
    memory,
    auth,
    vault,
    state,
    turn,
    pendingNotes,
  } = opts
  let post = opts.post

  const inRegContextPost =
    isRegistrationPromptVisible(post) ||
    /regist|sign[-_]?up|join|create[-_]?account/i.test(post.pathname || '') ||
    post.dialogs.some((d) => /regist|sign[-_]?up|join|create\s*account/i.test(d.title || '')) ||
    (vault.has('reg.password') && post.elements.some(isPasswordInputElement))
  const filledEmailInTurn = turn.executedActions.some((a) => {
    if (a.type !== 'fill') return false
    if (a.valueRef === 'secret:reg.username') return true
    const el = obs.elements.find((e) => e.id === a.agentId)
    const postEl = post.elements.find((e) => e.id === a.agentId || (el?.sig && e.sig === el.sig))
    const blob = `${el?.name || ''} ${el?.actionHint || ''} ${el?.inlineError || ''} ${el?.sig || ''} ${postEl?.name || ''}`
    return Boolean(
      el?.widget === 'email' ||
      postEl?.widget === 'email' ||
      /e-?mail|already\s*registered|duplicate/i.test(blob)
    )
  })
  const filledPasswordInTurn = turn.executedActions.some(
    (a) => a.type === 'fill' && isPasswordAction(obs, post, a)
  )
  const interactedWithPasswordInTurn =
    filledPasswordInTurn ||
    turn.executedActions.some((a) => isPasswordAction(obs, post, a)) ||
    Boolean(turn.lastFailedAction && isPasswordAction(obs, post, turn.lastFailedAction))
  const hasAttemptedRegSubmit =
    auth.attemptedRegSubmit ||
    turn.attemptedRegSubmitInTurn ||
    Boolean(turn.submissionCtx?.isSubmission)
  const hadCredBeforeStep = inRegContextPost
    ? auth.detectRegistrationCredentialError(obs, turn.turnPreFeedback?.errors)
    : null
  const rawPostCredError = inRegContextPost
    ? auth.detectRegistrationCredentialError(post, postFeedback.errors, {
        interactedWithPasswordField: interactedWithPasswordInTurn,
        attemptedRegSubmit: hasAttemptedRegSubmit,
      })
    : null
  const postCredError =
    rawPostCredError &&
    (rawPostCredError.field === 'email'
      ? hasAttemptedRegSubmit
      : hasAttemptedRegSubmit || interactedWithPasswordInTurn)
      ? rawPostCredError
      : null
  if (
    state.awaitingDuplicateEmailRefill &&
    filledEmailInTurn &&
    auth.detectRegistrationCredentialError(post, postFeedback.errors)?.field !== 'email'
  ) {
    state.awaitingDuplicateEmailRefill = false
    try {
      const resolvedEmail = vault.resolve('{{secret:reg.username}}').trim()
      if (resolvedEmail) state.refilledEmailValue = resolvedEmail
    } catch {
      if (auth.regCapture.email) state.refilledEmailValue = auth.regCapture.email
    }
    if (!turn.clickedPreviewInTurn) {
      pendingNotes.push(
        'Registration email has ALREADY been updated to the fresh email ([secret]) and the duplicate-email error is cleared. Do NOT fill the Email field again — click "Preview" or "Register" now.'
      )
    }
  }
  const clickedRegSubmitOrPreviewInTurn = turn.executedActions.some((a) => {
    if (a.type === 'press' && a.key.toLowerCase() === 'enter') return true
    if (a.type !== 'click') return false
    const clickedEl = obs.elements.find((e) => e.id === a.agentId)
    return /\b(preview|register|submit|sign\s*up|create\s*account|join|next|continue|confirm)\b/i.test(
      clickedEl?.name || ''
    )
  })
  let unlockRegEmailFillAfterRecord = false
  let unlockRegPasswordFillAfterRecord = false

  if (postCredError) {
    if (postCredError.field === 'email') unlockRegEmailFillAfterRecord = true
    if (postCredError.field === 'password') unlockRegPasswordFillAfterRecord = true
    const shouldHandleCredError =
      postCredError.field === 'password'
        ? !hadCredBeforeStep ||
        hadCredBeforeStep.field !== 'password' ||
        clickedRegSubmitOrPreviewInTurn ||
        filledPasswordInTurn ||
        windowRequestsCount > 0
        : !hadCredBeforeStep ||
        hadCredBeforeStep.field !== 'email' ||
        clickedRegSubmitOrPreviewInTurn ||
        filledEmailInTurn ||
        windowRequestsCount > 0
    if (shouldHandleCredError) {
      const withinRetryLimit =
        postCredError.field === 'password' ? state.regPasswordRetries < 2 : state.dupRegEmailRetries < 2
      if (withinRetryLimit) {
        if (postCredError.field === 'password') {
          state.regPasswordRetries++
        } else {
          state.dupRegEmailRetries++
        }
        const credRes = await auth.handleRegistrationCredentialError(
          post,
          postFeedback.errors,
          page,
          {
            interactedWithPasswordField: interactedWithPasswordInTurn,
            attemptedRegSubmit: hasAttemptedRegSubmit,
          }
        )
        if (credRes.cancelledRun) {
          return {
            post,
            cancelledRun: true,
            unlockRegEmailFillAfterRecord,
            unlockRegPasswordFillAfterRecord,
          }
        }
        if (credRes.newPassword) {
          const pwdCount = await page
            .evaluate(() => {
              for (const prev of Array.from(document.querySelectorAll('[data-agent-pwd-refill]'))) {
                prev.removeAttribute('data-agent-pwd-refill')
              }
              const isVis = (el: Element): boolean => {
                const s = window.getComputedStyle(el)
                if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
                  return false
                }
                const r = el.getBoundingClientRect()
                return r.width > 1 && r.height > 1
              }
              const pwds = Array.from(document.querySelectorAll('input[type="password"]')).filter(
                (el): el is HTMLInputElement =>
                  el instanceof HTMLInputElement && isVis(el) && !el.disabled && !el.readOnly
              )
              pwds.forEach((inp, idx) => inp.setAttribute('data-agent-pwd-refill', String(idx)))
              return pwds.length
            })
            .catch(() => 0)

          let directPwdRefillOk = false
          if (pwdCount > 0) {
            try {
              for (let idx = 0; idx < pwdCount; idx++) {
                const pwdLoc = page.locator(`[data-agent-pwd-refill="${idx}"]`).first()
                await pwdLoc.fill(credRes.newPassword, { timeout: 4000 })
                await pwdLoc.evaluate((el) => {
                  el.removeAttribute('data-agent-pwd-refill')
                  el.dispatchEvent(new Event('input', { bubbles: true }))
                  el.dispatchEvent(new Event('change', { bubbles: true }))
                    ; (el as HTMLElement).blur()
                })
              }
              await page.waitForTimeout(400).catch(() => { })
              post = await safeObserve(page, telemetry, vault, {
                detectEmptySections: isCompleteProfileGoal,
              })
              directPwdRefillOk = true
            } catch {
              await page
                .evaluate(() => {
                  for (const el of Array.from(document.querySelectorAll('[data-agent-pwd-refill]'))) {
                    el.removeAttribute('data-agent-pwd-refill')
                  }
                })
                .catch(() => { })
            }
          }

          if (directPwdRefillOk) {
            for (const key of Array.from(memory.triedActionKeys)) {
              if (
                (/\bclick\b/i.test(key) && /\b(preview|register|submit)\b/i.test(key)) ||
                (/\bfill\b/i.test(key) && /\bpassword\b/i.test(key))
              ) {
                memory.triedActionKeys.delete(key)
              }
            }
            const pwdNote = credRes.adaptedSpecialCharPolicy
              ? 'Password policy rejects special characters (only letters, digits, hyphen, underscore allowed). Visible password inputs were ALREADY updated and refilled with a compliant password (secret:reg.password). Do NOT refill password fields again unless a new password error appears; verify any fields cleared on reload before submitting again.'
              : `Registration password was updated ([secret]) to fix Website error: "${credRes.error || postCredError.error}". Do NOT refill password again unless a new error appears; continue filling remaining fields or click "Preview" / "Register".`
            if (!pendingNotes.includes(pwdNote)) {
              pendingNotes.push(pwdNote)
            }
          } else if (credRes.note) {
            const scrubbedNote = credRes.note.split(credRes.newPassword).join('[secret]')
            if (!pendingNotes.includes(scrubbedNote)) {
              pendingNotes.push(scrubbedNote)
            }
          }
        } else if (credRes.newEmail) {
          const foundEmailInput = await page
            .evaluate(() => {
              for (const prev of Array.from(document.querySelectorAll('[data-agent-dup-email-refill]'))) {
                prev.removeAttribute('data-agent-dup-email-refill')
              }
              const isVis = (el: Element): boolean => {
                const s = window.getComputedStyle(el)
                if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
                  return false
                }
                const r = el.getBoundingClientRect()
                return r.width > 1 && r.height > 1
              }
              const inputs = Array.from(
                document.querySelectorAll(
                  'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="password"])'
                )
              ).filter(
                (el): el is HTMLInputElement =>
                  el instanceof HTMLInputElement && isVis(el) && !el.disabled && !el.readOnly
              )
              const getLabelText = (inp: HTMLInputElement): string => {
                const parts: string[] = []
                if (inp.id) {
                  const lbl = document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)
                  if (lbl) parts.push(lbl.textContent || '')
                }
                const wrapLabel = inp.closest('label')
                if (wrapLabel) parts.push(wrapLabel.textContent || '')
                const container = inp.closest('.form-group, .field, .mb-3, .input-group, div, td')
                if (container) {
                  for (const l of Array.from(
                    container.querySelectorAll(
                      'label, .invalid-feedback, .error-message, .text-danger, span.error, p.error'
                    )
                  )) {
                    parts.push(l.textContent || '')
                  }
                }
                return parts.join(' ').replace(/\s+/g, ' ').trim()
              }
              const emailRe = /email|already\s*registered/i
              const target =
                inputs.find((inp) => inp.type.toLowerCase() === 'email') ||
                inputs.find((inp) => {
                  const meta = [
                    inp.name || '',
                    inp.id || '',
                    inp.placeholder || '',
                    inp.getAttribute('aria-label') || '',
                    getLabelText(inp),
                  ].join(' ')
                  return emailRe.test(meta)
                })
              if (!target) return false
              target.setAttribute('data-agent-dup-email-refill', '1')
              return true
            })
            .catch(() => false)

          let directRefillOk = false
          if (foundEmailInput) {
            const emailLoc = page.locator('[data-agent-dup-email-refill="1"]').first()
            try {
              await emailLoc.fill(credRes.newEmail, { timeout: 4000 })
              await emailLoc.evaluate((el) => {
                el.removeAttribute('data-agent-dup-email-refill')
                el.dispatchEvent(new Event('input', { bubbles: true }))
                el.dispatchEvent(new Event('change', { bubbles: true }))
                  ; (el as HTMLElement).blur()
              })
              await page.waitForTimeout(400).catch(() => { })
              post = await safeObserve(page, telemetry, vault, {
                detectEmptySections: isCompleteProfileGoal,
              })
              directRefillOk = true
            } catch {
              await emailLoc
                .evaluate((el) => el.removeAttribute('data-agent-dup-email-refill'))
                .catch(() => { })
            }
          }

          if (directRefillOk) {
            state.awaitingDuplicateEmailRefill = false
            state.refilledEmailValue = credRes.newEmail
            for (const key of Array.from(memory.triedActionKeys)) {
              if (/\bclick\b/i.test(key) && /\b(preview|register|submit)\b/i.test(key)) {
                memory.triedActionKeys.delete(key)
              }
            }
            pendingNotes.push(
              'Registration email has ALREADY been updated to the fresh email ([secret]) and the duplicate-email error is cleared. Do NOT fill the Email field again — click "Preview" or "Register" now.'
            )
          } else {
            state.awaitingDuplicateEmailRefill = true
            if (credRes.note) {
              pendingNotes.push(credRes.note.split(credRes.newEmail).join('[secret]'))
            }
          }
        } else if (credRes.note) {
          pendingNotes.push(credRes.note)
        }
      } else {
        pendingNotes.push(
          `Website error: "${postCredError.error}" persisted after 2 ${postCredError.field} retries. Do not retry the same ${postCredError.field}; mark the registration item failed or blocked referencing this website error.`
        )
      }
    }
  }

  return {
    post,
    cancelledRun: false,
    unlockRegEmailFillAfterRecord,
    unlockRegPasswordFillAfterRecord,
  }
}
