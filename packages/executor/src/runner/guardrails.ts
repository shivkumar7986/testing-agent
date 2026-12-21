// Pre-decision reminders, loop/stall/challenge guards, and pre-action safety/dedup guardrails.
// Edit this file when tuning form validation nudges, registration/preview guards, or duplicate-action locks.
import type { Page } from 'playwright'
import type {
  AgentAction,
  AgentDecision,
  AutonomousConfig,
  ChecklistItemKind,
  TestScope,
} from '@testing-agent/shared'
import {
  buildContainerSig,
  inferItemKind,
  type AgentHint,
  type FrontierCache,
  type RunMemory,
} from '@testing-agent/ai'
import {
  isLoginPromptVisible,
  isRegistrationPromptVisible,
  type AuthController,
} from '../autonomous/authController'
import {
  EDIT_PROFILE_BTN_RE,
  FORWARD_SUBMIT_BTN_RE,
  isClickableObservedElement,
  type FormFieldManifestEntry,
  type Observation,
  type ObservedFormSummary,
} from '../autonomous/observe'
import { isNativeSubmitOrImageHint, type ViewKind } from '../autonomous/proofGate'
import {
  hasOpenFormSubmitItem,
  isRegFormSubmitItem,
  isUtilityOrFooterForm,
  makeUploadKey,
  normalizeRoutePath,
  normalizeSectionKey,
} from './helpers'
import { UPLOAD_ERR_RE, type RunnerLoopState } from './types'

// --- Profile & Submission Reminder Helpers ---

/** Returns true when a complete-profile run still has at least two untouched empty sections outside dialogs. */
export function hasRemainingEmptySections(
  obs: Observation,
  isCompleteProfileGoal: boolean,
  attemptedSectionTriggers: Set<string>
): boolean {
  if (!isCompleteProfileGoal || obs.dialogs.length > 0) return false
  const remaining = (obs.emptySections || []).filter(
    (g) => !attemptedSectionTriggers.has(normalizeSectionKey(g.section))
  ).length
  return remaining >= 2
}

/** Finds a passed non-registration `form_submit` item when no other submit or empty profile section remains open. */
export function findPassedNonRegSubmitItem(
  obs: Observation,
  scope: TestScope,
  opts: {
    isRegistrationGoal: boolean
    isCompleteProfileGoal: boolean
    attemptedSectionTriggers: Set<string>
  }
): TestScope['items'][number] | undefined {
  if (
    opts.isRegistrationGoal ||
    hasRemainingEmptySections(obs, opts.isCompleteProfileGoal, opts.attemptedSectionTriggers) ||
    hasOpenFormSubmitItem(scope)
  ) {
    return undefined
  }
  return scope.items.find(
    (i) =>
      i.status === 'passed' &&
      inferItemKind(i) === 'form_submit' &&
      !isRegFormSubmitItem(i)
  )
}

/** Appends a one-time reminder not to re-open/re-submit forms once final form submission has already passed. */
export function maybePushFinalSubmitNote(
  obs: Observation,
  memory: RunMemory,
  pendingNotes: string[],
  opts: {
    isRegistrationGoal: boolean
    isCompleteProfileGoal: boolean
    attemptedSectionTriggers: Set<string>
  }
): void {
  const passedItem = findPassedNonRegSubmitItem(obs, memory.scope, opts)
  if (
    passedItem &&
    !pendingNotes.some((n) => n.includes('Final form submission already succeeded'))
  ) {
    const remainingOpen = memory.scope.items.filter(
      (i) => i.status === 'pending' || i.status === 'in_progress'
    )
    // Avoid contradicting a finish-rejection hint when non-submit verification items remain open
    pendingNotes.push(
      remainingOpen.length > 0
        ? `Final form submission already succeeded (${passedItem.id} passed). Do NOT re-open the modal or submit any other form — complete remaining open checklist item(s) (${remainingOpen.map((i) => `${i.id} "${i.title}"`).join(', ')}) before calling finish.`
        : `Final form submission already succeeded (${passedItem.id} passed). Do NOT re-open the modal or submit any other form — finish the run now.`
    )
  }
}

/** Nudges the model to run `standardChecks` when a non-utility form's submit button is visible and a validation item is open. */
export async function maybePushValidationReminder(opts: {
  page: Page
  obs: Observation
  memory: RunMemory
  state: RunnerLoopState
  config: AutonomousConfig
  taskTitle?: string
  pendingNotes: string[]
}): Promise<void> {
  const { page, obs, memory, state, config, taskTitle, pendingNotes } = opts
  const hasPassedFormSubmitForReminder = memory.scope.items.some(
    (i) => i.status === 'passed' && inferItemKind(i) === 'form_submit'
  )
  const skipValidationReminderAfterSubmit =
    hasPassedFormSubmitForReminder && !hasOpenFormSubmitItem(memory.scope)
  if (config.formValidation === 'off' || skipValidationReminderAfterSubmit) return

  const goalAndTitle = `${config.goal} ${taskTitle || ''}`
  let readyForm: Observation['forms'][number] | undefined
  for (const f of obs.forms) {
    if (!f.submitId) continue
    if (await isUtilityOrFooterForm(page, obs, f, goalAndTitle)) continue
    readyForm = f
    break
  }
  if (!readyForm?.submitId) return

  const formSig = buildContainerSig(obs.pathname, obs.dialogs[0]?.title, readyForm.id)
  const openValItem = memory.getOpenValidationItem(formSig)
  if (!openValItem) return

  const formKey = `${formSig}|${readyForm.id}`
  if (state.nudgedValidationFormKey !== formKey) {
    state.nudgedValidationFormKey = formKey
    const btnLabel = readyForm.nextBtn?.name ? ` "${readyForm.nextBtn.name}"` : ''
    pendingNotes.push(
      `VALIDATION REMINDER: Submit button ${readyForm.submitId}${btnLabel} is now visible and ${openValItem.id} ("${openValItem.title}") has not been validated yet. Run { "type": "standardChecks", "formAgentId": "${readyForm.submitId}" } BEFORE clicking Submit.`
    )
  }
}

// --- Loop Guards (Challenge, Post-Login Retargeting, Stall) ---

/** Checks whether an interstitial or persistent anti-bot/CAPTCHA challenge blocks further autonomous progress. */
export function checkAntiBotChallenge(
  obs: Observation,
  memory: RunMemory,
  state: RunnerLoopState
): { blocked: true; error: string } | { blocked: false } {
  if (obs.challenge?.detected) {
    state.consecutiveChallengeTurns++
    const isInterstitial =
      obs.challenge.kind === 'cloudflare' || obs.challenge.kind === 'bot_challenge'
    const hasInteractiveMainCtrls = obs.elements.some(
      (e) =>
        (e.region === 'main' || e.region === 'modal') &&
        ['textbox', 'combobox', 'checkbox', 'radio', 'button', 'submit'].includes(e.role) &&
        e.state.enabled
    )
    if (isInterstitial || state.consecutiveChallengeTurns >= 2 || !hasInteractiveMainCtrls) {
      const error = `Blocked by ${obs.challenge.kind} challenge: ${obs.challenge.detail}`
      for (const item of memory.scope.items) {
        if (item.status === 'pending' || item.status === 'in_progress') {
          memory.transition(item.id, 'blocked', { reason: error, force: true })
        }
      }
      return { blocked: true, error }
    }
  } else {
    state.consecutiveChallengeTurns = 0
  }
  return { blocked: false }
}

/** Auto-passes a still-open auth checklist item once authenticated and retargets non-auth actions to an open item. */
export function retargetPostLoginAuthItem(
  decision: AgentDecision,
  obs: Observation,
  memory: RunMemory,
  auth: AuthController
): void {
  const isLogoutStep = decision.actions.some((a) => {
    if (a.type !== 'click' || !('agentId' in a) || !a.agentId) return false
    const el = obs.elements.find((e) => e.id === a.agentId)
    return Boolean(el && /\b(log\s*out|sign\s*out)\b/i.test(el.name || ''))
  })
  const hasNonAuthFormOrContentAction = decision.actions.some(
    (a) =>
      a.type === 'fill' ||
      a.type === 'select' ||
      a.type === 'check' ||
      a.type === 'upload' ||
      a.type === 'standardChecks' ||
      a.type === 'click'
  )
  const selectedChecklistItem = decision.checklistItemId
    ? memory.item(decision.checklistItemId)
    : undefined
  if (
    (auth.isVerifiedAuthenticated || memory.hasCompletedLogin) &&
    selectedChecklistItem &&
    inferItemKind(selectedChecklistItem) === 'auth' &&
    !isLoginPromptVisible(obs) &&
    !isLogoutStep
  ) {
    if (
      selectedChecklistItem.status === 'pending' ||
      selectedChecklistItem.status === 'in_progress'
    ) {
      memory.transition(selectedChecklistItem.id, 'passed', {
        reason: 'Login completed and authenticated view active',
        force: true,
      })
    }
    if (hasNonAuthFormOrContentAction) {
      const isStdChecks = decision.actions.some((a) => a.type === 'standardChecks')
      const openNonAuth = memory.scope.items.filter(
        (i) =>
          (i.status === 'pending' || i.status === 'in_progress') &&
          inferItemKind(i) !== 'auth'
      )
      const replacement =
        (isStdChecks
          ? openNonAuth.find((i) => inferItemKind(i) === 'form_validation')
          : undefined) ||
        openNonAuth.find((i) => inferItemKind(i) === 'form_submit') ||
        openNonAuth.find((i) => inferItemKind(i) === 'content') ||
        openNonAuth[0]
      if (replacement) {
        decision.checklistItemId = replacement.id
      }
    }
    if (selectedChecklistItem.status === 'passed' && decision.itemUpdates.length > 0) {
      decision.itemUpdates = decision.itemUpdates.filter(
        (u) =>
          !(
            u.itemId === selectedChecklistItem.id &&
            (u.status === 'blocked' || u.status === 'failed')
          )
      )
    }
  }
}

/** Evaluates `memory.checkStall()`, marking active items failed on visible validation errors before stopping as stuck. */
export function handleStallBreaker(opts: {
  memory: RunMemory
  decision: AgentDecision
  stepId: string
  postVisibleValidationErr?: string | null
  pendingHints: AgentHint[]
  pendingNotes: string[]
}): { status: 'stuck'; siteErrNote?: string } | { status: 'force_change' | 'ok' } {
  const { memory, decision, stepId, postVisibleValidationErr, pendingHints, pendingNotes } = opts
  const stall = memory.checkStall()
  if (stall === 'stuck') {
    let siteErrNote: string | undefined
    if (postVisibleValidationErr) {
      siteErrNote = `Website error: "${postVisibleValidationErr}"`
      const targetItem = decision.checklistItemId ? memory.item(decision.checklistItemId) : undefined
      for (const item of memory.scope.items) {
        if (
          item.status === 'in_progress' ||
          (targetItem && item.id === targetItem.id && item.status === 'pending')
        ) {
          memory.transition(item.id, 'failed', {
            stepId,
            reason: siteErrNote,
            force: true,
          })
        }
      }
    }
    return { status: 'stuck', siteErrNote }
  }
  if (stall === 'force_change') {
    pendingHints.push('stuck')
    pendingNotes.push('No state change over recent steps; switch to another checklist item or path.')
    return { status: 'force_change' }
  }
  return { status: 'ok' }
}

// --- Pre-Submit Required-Field Invariant ---

const PRE_SUBMIT_BTN_RE =
  /\b(preview(?:\s*(?:&|and)\s*submit)?|submit|register|sign\s*up|create\s*account|complete\s*registration|join(?:\s+\w+)?|continue|next|save|apply|confirm|finish|place\s*order)\b/i

const NON_SUBMIT_BTN_RE =
  /\b(cancel|close|dismiss|back|previous|edit|reset|clear|search|filter|forgot|already\s+have|google|facebook|apple|github|microsoft|linkedin)\b/i

const CAPTCHA_FIELD_LABEL_RE =
  /\b(captcha|recaptcha|hcaptcha|turnstile|security\s*code|verification\s*image)\b/i

export const PRE_SUBMIT_BLOCK_CAP_PER_FORM = 2

export type PreSubmitInvariantResult =
  | { blocked: false }
  | {
      blocked: true
      formId: string
      formSig: string
      attempt: number
      missingFields: FormFieldManifestEntry[]
      nudge: string
    }

/** Synthesizes manifest entries from `obs.elements` when a mock `ObservedFormSummary` omitted `manifest`. */
function getEffectiveFormManifest(
  form: ObservedFormSummary,
  obs: Observation
): FormFieldManifestEntry[] {
  if (form.manifest && form.manifest.length > 0) return form.manifest
  const missingIds = new Set(form.unfilledRequiredIds || form.missingRequired.map((m) => m.id))
  return obs.elements
    .filter(
      (e) =>
        (e.region === 'main' || e.region === 'modal') &&
        ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
    )
    .map((e) => {
      const type: FormFieldManifestEntry['type'] =
        e.widget === 'richtext'
          ? 'richtext'
          : e.role === 'combobox'
            ? 'select'
            : e.role === 'file' || e.widget === 'file_trigger'
              ? 'file'
              : e.role === 'checkbox'
                ? 'checkbox'
                : e.role === 'radio'
                  ? 'radio'
                  : 'text'
      const val = (e.state.value || '').trim()
      const filled =
        missingIds.has(e.id)
          ? false
          : type === 'checkbox' || type === 'radio'
            ? Boolean(e.state.checked)
            : type === 'file'
              ? Boolean(e.actionHint?.includes('uploaded=true'))
              : Boolean(val) && !/^(select|choose|--)/i.test(val)
      return {
        agentId: e.id,
        label: e.name || e.id,
        type,
        required: Boolean(e.required || missingIds.has(e.id)),
        filled,
        inViewport: Boolean(e.inView),
      }
    })
}

/** Guards submit-class clicks on completion-intent items when required fillable form fields remain empty (capped at 2 blocks/form). */
export function checkPreSubmitRequiredInvariant(opts: {
  action: AgentAction
  obs: Observation
  activeItem?: TestScope['items'][number]
  activeItemKind?: ChecklistItemKind
  isRunningStandardChecks?: boolean
  filledInTurnIds?: ReadonlySet<string>
  blockCounts: Map<string, number>
}): PreSubmitInvariantResult {
  const {
    action,
    obs,
    activeItem,
    isRunningStandardChecks = false,
    filledInTurnIds,
    blockCounts,
  } = opts
  if (action.type !== 'click' || isRunningStandardChecks) return { blocked: false }

  const targetEl = obs.elements.find((e) => e.id === action.agentId)
  if (!targetEl || !isClickableObservedElement(targetEl)) return { blocked: false }
  if (
    targetEl.region === 'header' ||
    targetEl.region === 'footer' ||
    targetEl.region === 'sidebar' ||
    Boolean(targetEl.rowContext)
  ) {
    return { blocked: false }
  }

  const btnLabel = (targetEl.name || '').trim()
  const isNativeSubmitHint = isNativeSubmitOrImageHint(targetEl)
  const matchedDirectForm = obs.forms.find(
    (f) => f.submitId === targetEl.id || f.nextBtn?.id === targetEl.id
  )
  // Allow role="link" submit/preview buttons (.btn or form-matched), while skipping ordinary nav links.
  if (
    targetEl.role === 'link' &&
    targetEl.hrefPath &&
    !matchedDirectForm &&
    !/\bbtn\b/i.test(targetEl.actionHint || '')
  ) {
    return { blocked: false }
  }
  if (!matchedDirectForm) {
    if (NON_SUBMIT_BTN_RE.test(btnLabel)) return { blocked: false }
    if (!isNativeSubmitHint && !PRE_SUBMIT_BTN_RE.test(btnLabel)) return { blocked: false }
  }

  const targetForm = matchedDirectForm || obs.forms[0]
  if (!targetForm) return { blocked: false }

  const manifest = getEffectiveFormManifest(targetForm, obs)
  if (manifest.length === 0) return { blocked: false }

  // Only skip for form_validation during empty-form checks (< 2 filled fields); enforce once positive filling begins.
  const resolvedKind = opts.activeItemKind ?? (activeItem ? inferItemKind(activeItem) : undefined)
  const filledFormFieldCount = manifest.filter(
    (entry) =>
      entry.type !== 'search' &&
      (entry.filled || Boolean(filledInTurnIds?.has(entry.agentId)))
  ).length
  if (resolvedKind === 'form_validation' && filledFormFieldCount < 2) {
    return { blocked: false }
  }

  const elById = new Map(obs.elements.map((e) => [e.id, e]))
  const missingFields = manifest.filter((entry) => {
    if (!entry.required || entry.filled) return false
    if (filledInTurnIds?.has(entry.agentId)) return false
    if (entry.type === 'file' || entry.type === 'search') return false
    if (CAPTCHA_FIELD_LABEL_RE.test(entry.label)) return false
    const obsEl = elById.get(entry.agentId)
    if (obsEl && !obsEl.state.enabled && !obsEl.awaitingParent) return false
    return true
  })

  if (missingFields.length === 0) return { blocked: false }

  const formSig =
    buildContainerSig(obs.pathname, obs.dialogs[0]?.title, targetForm.id) || targetForm.id
  const prevBlocks = blockCounts.get(formSig) ?? 0
  if (prevBlocks >= PRE_SUBMIT_BLOCK_CAP_PER_FORM) {
    return { blocked: false }
  }

  const attempt = prevBlocks + 1
  blockCounts.set(formSig, attempt)
  const formattedMissing = missingFields
    .map((f) => `${f.agentId} "${f.label}"${!f.inViewport ? ' [below fold]' : ''}`)
    .join(', ')
  const nudge = `PRE-SUBMIT GUARD (${attempt}/${PRE_SUBMIT_BLOCK_CAP_PER_FORM}): Blocked premature click on "${btnLabel || targetEl.id}" because ${missingFields.length} required field(s) in ${targetForm.id} are still unfilled: [${formattedMissing}]. Fill/select/check all required fields (including below-the-fold controls, rich-text editors, and dependent dropdowns) before clicking "${btnLabel || 'Submit'}".`

  return {
    blocked: true,
    formId: targetForm.id,
    formSig,
    attempt,
    missingFields,
    nudge,
  }
}

// --- Preview Screen & Min-Word Guards ---

export const PREVIEW_AUTH_BLOCK_CAP = 2

const PREVIEW_AUTH_TRIGGER_RE =
  /\b(?:sign[\s-]*in|log[\s-]*in|login|sign[\s-]*up|join\s+us)\b/i

const PREVIEW_HEADER_AUTH_RE = /\b(?:join|register)\b/i

const PREVIEW_EDIT_BACK_RE =
  /^\s*(?:edit(?:\s+(?:details|profile|info|information))?|go\s+back|back|modify|previous|revise|change)\s*$/i

const PREVIEW_FINAL_SUBMIT_FALLBACK_RE =
  /\b(?:submit|register|confirm|complete(?:\s+registration)?|create\s+(?:an?\s+|your\s+)?account|finish|save|apply|proceed|continue|next)\b/i

const PREVIEW_NON_SUBMIT_RE =
  /\b(?:preview|edit|back|modify|cancel|close|previous|sign[\s-]*in|log[\s-]*in|login|log[\s-]*out|sign[\s-]*out)\b/i

const MIN_WORD_COUNT_ALERT_RE = /minimum\s+(\d+)\s+words?/i

export type PreviewPrematureAuthResult =
  | { blocked: false }
  | {
      blocked: true
      targetLabel: string
      cta: { agentId: string; name: string } | null
      attempt: number
      reason: string
      nudge: string
    }

/** Finds the enabled main-area final submit CTA on a preview/confirmation screen. */
export function findPreviewFinalSubmitCta(
  elements: Observation['elements']
): { agentId: string; name: string } | null {
  const isCandidate = (e: Observation['elements'][number]) =>
    e.state.enabled !== false &&
    e.region !== 'header' &&
    e.region !== 'footer' &&
    e.region !== 'sidebar' &&
    !e.rowContext &&
    isClickableObservedElement(e)

  const el =
    elements.find(
      (e) => isCandidate(e) && FORWARD_SUBMIT_BTN_RE.test((e.name || '').trim())
    ) ||
    elements.find((e) => {
      if (!isCandidate(e)) return false
      const name = (e.name || '').trim()
      return (
        (PREVIEW_FINAL_SUBMIT_FALLBACK_RE.test(name) || isNativeSubmitOrImageHint(e)) &&
        !PREVIEW_NON_SUBMIT_RE.test(name)
      )
    })

  if (!el) return null
  return { agentId: el.id, name: (el.name || 'SUBMIT').trim() }
}

function isPreviewEditOrBackControl(el: Observation['elements'][number]): boolean {
  if (el.region === 'header' || el.region === 'footer' || el.rowContext) return false
  if (!isClickableObservedElement(el)) return false
  const label = (el.name || '').trim()
  if (!label || /\btop\b/i.test(label)) return false
  return (
    PREVIEW_EDIT_BACK_RE.test(label) ||
    EDIT_PROFILE_BTN_RE.test(label) ||
    /\b(?:edit|go\s+back|previous|revise)\b/i.test(label)
  )
}

function isPreviewFinalSubmitControl(
  el: Observation['elements'][number],
  finalSubmitCta: { agentId: string; name: string } | null
): boolean {
  if (el.region === 'header' || el.region === 'footer' || el.region === 'sidebar' || el.rowContext) {
    return false
  }
  if (!isClickableObservedElement(el)) return false
  if (finalSubmitCta && el.id === finalSubmitCta.agentId) return true
  const label = (el.name || '').trim()
  if (!label || PREVIEW_NON_SUBMIT_RE.test(label)) return false
  return (
    FORWARD_SUBMIT_BTN_RE.test(label) ||
    PREVIEW_FINAL_SUBMIT_FALLBACK_RE.test(label) ||
    isNativeSubmitOrImageHint(el)
  )
}

function isPreviewAuthTriggerControl(el: Observation['elements'][number]): boolean {
  const isTriggerRoleOrTag =
    isClickableObservedElement(el) || /\bbtn\b/i.test(el.actionHint || '')
  if (!isTriggerRoleOrTag) return false
  const label = (el.name || '').trim()
  if (!label) return false
  if (/\b(?:log[\s-]*out|sign[\s-]*out|logout|signout)\b/i.test(label)) return false
  if (PREVIEW_AUTH_TRIGGER_RE.test(label)) return true
  return (
    (el.region === 'header' || el.region === 'footer' || el.region === 'sidebar') &&
    PREVIEW_HEADER_AUTH_RE.test(label)
  )
}

/** Blocks premature auth/login clicks while an unsubmitted `preview_confirm` view is active (capped at 2 blocks). */
export function checkPreviewPrematureAuthGuard(opts: {
  action: AgentAction
  obs: Observation
  state: Pick<RunnerLoopState, 'activePreviewViewHash' | 'previewAuthBlockCount' | 'ledger'>
}): PreviewPrematureAuthResult {
  const { action, obs, state } = opts
  if (action.type !== 'click') return { blocked: false }
  if (state.activePreviewViewHash === null || state.ledger.hasConfirmedSubmit()) {
    return { blocked: false }
  }
  if (state.previewAuthBlockCount >= PREVIEW_AUTH_BLOCK_CAP) {
    return { blocked: false }
  }

  const targetEl = obs.elements.find((e) => e.id === action.agentId)
  if (!targetEl) return { blocked: false }

  const finalSubmitCta = findPreviewFinalSubmitCta(obs.elements)
  if (
    isPreviewEditOrBackControl(targetEl) ||
    isPreviewFinalSubmitControl(targetEl, finalSubmitCta)
  ) {
    return { blocked: false }
  }
  if (!isPreviewAuthTriggerControl(targetEl)) {
    return { blocked: false }
  }

  state.previewAuthBlockCount += 1
  const targetLabel = (targetEl.name || targetEl.id).trim()
  const nudge = finalSubmitCta
    ? `Blocked premature "${targetLabel}" click: the current page is still an unsubmitted preview/confirmation screen. Click the final "${finalSubmitCta.name}" button [${finalSubmitCta.agentId}] to submit the form before attempting Sign in.`
    : `Blocked premature "${targetLabel}" click: the current page is still an unsubmitted preview/confirmation screen. Scroll down and click the final "SUBMIT" button to submit the form before attempting Sign in.`

  return {
    blocked: true,
    targetLabel,
    cta: finalSubmitCta,
    attempt: state.previewAuthBlockCount,
    reason: `Blocked premature "${targetLabel}" click on unsubmitted preview screen (${state.previewAuthBlockCount}/${PREVIEW_AUTH_BLOCK_CAP})`,
    nudge,
  }
}

/** Returns true when an executed click targeted a final submit CTA or Edit/Back control on the preview view. */
export function didClickPreviewExitControl(
  obs: Observation,
  executedActions: AgentAction[]
): boolean {
  const finalSubmitCta = findPreviewFinalSubmitCta(obs.elements)
  for (const actItem of executedActions) {
    if (actItem.type !== 'click') continue
    const el = obs.elements.find((e) => e.id === actItem.agentId)
    if (!el) continue
    if (isPreviewEditOrBackControl(el) || isPreviewFinalSubmitControl(el, finalSubmitCta)) {
      return true
    }
  }
  return false
}

/** Updates sticky `activePreviewViewHash` and `previewAuthBlockCount` across scroll, exit, and confirmed submit transitions. */
export function syncPreviewScreenState(opts: {
  obs: Observation
  post: Observation
  postViewKind: ViewKind
  postViewHash: string
  executedActions: AgentAction[]
  state: Pick<RunnerLoopState, 'activePreviewViewHash' | 'previewAuthBlockCount' | 'ledger'>
}): void {
  const { obs, post, postViewKind, postViewHash, executedActions, state } = opts
  if (state.ledger.hasConfirmedSubmit()) {
    state.activePreviewViewHash = null
    state.previewAuthBlockCount = 0
    return
  }
  const pathnameChanged = post.pathname !== obs.pathname
  const exitedViaClick = didClickPreviewExitControl(obs, executedActions)
  if (pathnameChanged || exitedViaClick) {
    state.activePreviewViewHash = null
    state.previewAuthBlockCount = 0
  }
  if (postViewKind === 'preview_confirm') {
    state.activePreviewViewHash = postViewHash
  }
}

/** Keeps the `PREVIEW SCREEN ACTIVE` reminder pinned in `pendingNotes` across scroll/retry steps until final submission. */
export function ensurePreviewScreenPinnedNote(opts: {
  post: Observation
  postViewKind: ViewKind
  verifyIntermediate?: boolean
  clickedPreviewInTurn: boolean
  verifyVerdict: 'met' | 'not_met' | 'unclear'
  state: Pick<RunnerLoopState, 'activePreviewViewHash' | 'ledger'>
  pendingNotes: string[]
}): void {
  const {
    post,
    postViewKind,
    verifyIntermediate,
    clickedPreviewInTurn,
    verifyVerdict,
    state,
    pendingNotes,
  } = opts
  const stickyActive =
    state.activePreviewViewHash !== null &&
    !state.ledger.hasConfirmedSubmit() &&
    postViewKind !== 'auth_dialog'
  const isPreviewActive =
    verifyIntermediate === true ||
    postViewKind === 'preview_confirm' ||
    (clickedPreviewInTurn && verifyVerdict === 'met') ||
    stickyActive
  if (!isPreviewActive) return

  const finalSubmitCta = findPreviewFinalSubmitCta(post.elements)
  const previewNudge = finalSubmitCta
    ? `PREVIEW SCREEN ACTIVE — form is NOT submitted yet! Do NOT click "Sign in" and do NOT mark registration passed. Scroll to and click the final "${finalSubmitCta.name}" button [${finalSubmitCta.agentId}] to complete submission.`
    : 'PREVIEW SCREEN ACTIVE — form is NOT submitted yet! Do NOT click "Sign in" and do NOT mark registration passed. Scroll down to find and click the final "SUBMIT" / "Register" button to complete submission.'
  if (!pendingNotes.some((n) => n.startsWith('PREVIEW SCREEN ACTIVE —'))) {
    pendingNotes.unshift(previewNudge)
  }
}

/** Returns a 1-line 1.5x word-count hint when a validation alert specifies a minimum word requirement. */
export function buildMinWordCountHint(text: string): string | null {
  if (!text) return null
  const match = text.match(MIN_WORD_COUNT_ALERT_RE)
  if (!match) return null
  const minWords = Number.parseInt(match[1], 10)
  if (!Number.isFinite(minWords) || minWords <= 0) return null
  const targetWords = Math.ceil(minWords * 1.5)
  return `Validation requires at least ${minWords} words — write at least ${targetWords} distinct words in one turn to clear it immediately.`
}

// --- Pre-Action Batch & Element Guardrails ---

/** Strips redundant email fill actions after direct duplicate-email refill, redirecting to Preview/Register if no actions remain. */
export async function stripOrRedirectRedundantEmailRefill(opts: {
  page: Page
  currentObs: Observation
  decision: AgentDecision
  memory: RunMemory
  state: RunnerLoopState
  pendingNotes: string[]
}): Promise<void> {
  const { page, currentObs, decision, memory, state, pendingNotes } = opts
  if (state.refilledEmailValue === null || decision.actions.length === 0) return

  const refilledNorm = state.refilledEmailValue.trim().toLowerCase()
  const redundantEmailIndices = new Set<number>()
  for (let idx = 0; idx < decision.actions.length; idx++) {
    const actItem = decision.actions[idx]
    if (actItem.type !== 'fill') continue
    const el = currentObs.elements.find((e) => e.id === actItem.agentId)
    if (!el) continue
    const isEmailEl =
      el.widget === 'email' ||
      /e-?mail|already\s*registered/i.test(`${el.name || ''} ${el.actionHint || ''} ${el.sig || ''}`) ||
      actItem.valueRef === 'secret:reg.username'
    if (!isEmailEl) continue
    const domEmailVal = await page
      .evaluate((id) => {
        const node = document.querySelector(`[data-agent-id="${CSS.escape(id)}"]`) as HTMLInputElement | null
        if (node && 'value' in node) return node.value
        const emailInp = document.querySelector('input[type="email"]') as HTMLInputElement | null
        return emailInp ? emailInp.value : ''
      }, actItem.agentId)
      .catch(() => '')
    if (domEmailVal.trim().toLowerCase() === refilledNorm) {
      redundantEmailIndices.add(idx)
    }
  }
  if (redundantEmailIndices.size === 0) return

  const remainingActions = decision.actions.filter((_, idx) => !redundantEmailIndices.has(idx))
  if (remainingActions.length > 0) {
    decision.actions = remainingActions
    return
  }

  const regProgressBtn =
    currentObs.elements.find(
      (e) =>
        isClickableObservedElement(e) &&
        e.region !== 'header' &&
        e.region !== 'footer' &&
        e.state.enabled &&
        /^(?:preview|register)$/i.test((e.name || '').trim())
    ) ||
    currentObs.elements.find(
      (e) =>
        isClickableObservedElement(e) &&
        e.region !== 'header' &&
        e.region !== 'footer' &&
        e.state.enabled &&
        /\b(preview|register)\b/i.test(e.name || '') &&
        !/\b(already\s+have|edit|back|cancel|close)\b/i.test(e.name || '')
    )
  if (regProgressBtn) {
    for (const key of Array.from(memory.triedActionKeys)) {
      if (
        /\bclick\b/i.test(key) &&
        ((regProgressBtn.id && key.includes(regProgressBtn.id)) ||
          (regProgressBtn.sig && key.includes(regProgressBtn.sig)))
      ) {
        memory.triedActionKeys.delete(key)
      }
    }
    decision.actions = [{ type: 'click', agentId: regProgressBtn.id }]
    state.refilledEmailValue = null
    pendingNotes.push(
      `Skipped redundant email re-fill ([secret] is already entered) and clicked "${regProgressBtn.name.trim()}" instead.`
    )
  }
}

export type PreActionGuardrailResult =
  | { blocked: true }
  | {
    blocked: false
    action: AgentAction
    targetId: string
    targetEl: Observation['elements'][number] | undefined
    targetSig: string | undefined
    actionContainerSig: string | undefined
    isFileTriggerClick: boolean
    currentUploadKey: string
  }

const RESULTS_COUNT_SUFFIX_RE = /\(\s*\d[\d,]*\s*\)\s*$/
const PAGINATION_LABEL_RE =
  /^(?:next|prev(?:ious)?|first|last|\d+|page\s+\d+|next\s+page|prev(?:ious)?\s+page|load\s+more|show\s+more|»|«|›|‹)$/i
const RESULTS_QUERY_PARAM_RE =
  /[?&](?:page|pg|p|sort|order|filter|cat(?:egory)?|facet|tag|type|location|industry|sector|limit|offset)=/i

// Detects results facet/category count links and pagination links that are not form-abandoning reloads.
function isResultsFilterOrPaginationLink(
  targetEl: Observation['elements'][number],
  rawLinkTarget: string
): boolean {
  const name = (targetEl.name || '').trim()
  if (RESULTS_COUNT_SUFFIX_RE.test(name) || PAGINATION_LABEL_RE.test(name)) {
    return true
  }
  if (rawLinkTarget && RESULTS_QUERY_PARAM_RE.test(rawLinkTarget)) {
    return true
  }
  return (
    targetEl.region === 'sidebar' &&
    /\b(filter|facet|category|sort|page)\b/i.test(`${targetEl.actionHint || ''} ${rawLinkTarget}`)
  )
}

// Returns true only when a form field was edited on the current URL since the last navigation or submit.
function hasEditedFormOnCurrentPage(
  currentObs: Observation,
  mutatedInTurn: boolean,
  filledInTurnIds: ReadonlySet<string> | undefined,
  state: RunnerLoopState
): boolean {
  if (mutatedInTurn || (filledInTurnIds?.size ?? 0) > 0) return true
  const currentRoute = currentObs.url ? currentObs.url.split('#')[0] : currentObs.pathname
  const steps = state.ledger.steps
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]
    if (
      step.actionType === 'navigate' ||
      step.actionType === 'goBack' ||
      step.pathnameChanged ||
      step.role === 'submit_click'
    ) {
      return false
    }
    const stepPostRoute = step.postUrl ? step.postUrl.split('#')[0] : step.postView.pathname
    if (step.postUrl && currentObs.url ? stepPostRoute !== currentRoute : step.postView.pathname !== currentObs.pathname) {
      return false
    }
    if (step.actionType === 'fill' || step.actionType === 'select' || step.actionType === 'check') {
      return true
    }
  }
  return false
}

const SEARCH_OR_FILTER_ITEM_RE = /\b(search|filter|facet|sort|category)\b/i
const SEARCH_OR_FILTER_CLICK_RE =
  /\b(search|filter|apply\s+filter|sort|find)\b|\(\s*\d[\d,]*\s*\)\s*$/i
const RESET_CONTROL_LABEL_RE = /^(?:all|clear|reset|show\s+all|view\s+all)$/i

// Prevents ping-ponging back to a search/filter click that already succeeded with verdict "met".
function checkDuplicateSearchOrFilterClick(opts: {
  action: AgentAction
  targetEl?: Observation['elements'][number]
  activeItem?: TestScope['items'][number]
  memory: RunMemory
  currentUrl: string
}): { blocked: boolean; note: string; reason: string } | null {
  const { action, targetEl, activeItem, memory, currentUrl } = opts
  if (action.type !== 'click' || !targetEl) return null
  const label = (targetEl.name || '').trim()
  if (!label || !SEARCH_OR_FILTER_CLICK_RE.test(label)) return null
  if (PAGINATION_LABEL_RE.test(label) || RESET_CONTROL_LABEL_RE.test(label)) return null

  const labelNorm = label.toLowerCase()
  const currentBase = currentUrl.split('#')[0]
  const alreadyMetSameClick = memory.recentSteps.some((step) => {
    if (step.verdict !== 'met') return false
    if (
      step.url &&
      step.url.split('#')[0] !== currentBase &&
      !RESULTS_COUNT_SUFFIX_RE.test(label)
    ) {
      return false
    }
    return step.actions.some((a) => {
      const low = a.toLowerCase()
      return low.includes('click') && low.includes(labelNorm)
    })
  })
  if (!alreadyMetSameClick) return null

  const searchFilterItemPassed = memory.scope.items.some(
    (item) =>
      item.status === 'passed' &&
      (item.area === 'search_filter_sort' ||
        ((inferItemKind(item) === 'form_submit' || inferItemKind(item) === 'navigation') &&
          SEARCH_OR_FILTER_ITEM_RE.test(item.title || '')))
  )
  const activeIsSamePassed = Boolean(
    activeItem &&
      activeItem.status === 'passed' &&
      (activeItem.area === 'search_filter_sort' ||
        SEARCH_OR_FILTER_ITEM_RE.test(activeItem.title || ''))
  )

  if (searchFilterItemPassed || activeIsSamePassed) {
    return {
      blocked: true,
      reason: `Skipped duplicate search/filter click "${label}" — already succeeded`,
      note: `Skipped duplicate search/filter click "${label}" because it already succeeded (verdict: "met") and the search/filter item is already passed. Move on to the next open checklist item or call finish.`,
    }
  }
  return {
    blocked: false,
    reason: '',
    note: `Warning: "${label}" already succeeded (verdict: "met") in an earlier step — do not ping-pong back and forth repeating the same search/filter click.`,
  }
}

/** Runs all pre-action safety, rewrite, reload, upload-loop, navigation-loop, and already-tried guardrails. */
export function applyPreActionGuardrails(opts: {
  action: AgentAction
  actionIdx: number
  currentObs: Observation
  currentFormContainerSig?: string
  filledFormCount: number
  currentBasePath: string
  mutatedInTurn: boolean
  cachedFrontier: ReturnType<FrontierCache['update']>
  isRegistrationGoal: boolean
  activeItem?: TestScope['items'][number]
  isRunningStandardChecks?: boolean
  filledInTurnIds?: ReadonlySet<string>
  memory: RunMemory
  auth: AuthController
  state: RunnerLoopState
  blockedReasons: string[]
  skippedLabels: string[]
  pendingNotes: string[]
  barrierNote: (idx: number, why: string) => void
}): PreActionGuardrailResult {
  const {
    actionIdx,
    currentObs,
    currentFormContainerSig,
    filledFormCount,
    currentBasePath,
    mutatedInTurn,
    cachedFrontier,
    isRegistrationGoal,
    activeItem,
    isRunningStandardChecks,
    filledInTurnIds,
    memory,
    auth,
    state,
    blockedReasons,
    skippedLabels,
    pendingNotes,
    barrierNote,
  } = opts

  let action = opts.action
  let targetId = 'agentId' in action && action.agentId ? action.agentId : ''
  let targetEl = targetId ? currentObs.elements.find((e) => e.id === targetId) : undefined
  let targetSig = targetEl?.sig

  // Preview-screen guard: redirect accidental "Edit Profile" click to enabled "Register"/"Submit"/"Confirm"
  const isRegRouteForPreview = /\/(?:register|registration)(?:\/|$|\?)/i.test(
    currentObs.pathname || ''
  )
  if (
    isRegRouteForPreview &&
    action.type === 'click' &&
    targetEl &&
    targetEl.region !== 'header' &&
    targetEl.region !== 'footer' &&
    targetEl.region !== 'sidebar' &&
    !targetEl.rowContext &&
    isClickableObservedElement(targetEl) &&
    EDIT_PROFILE_BTN_RE.test((targetEl.name || '').trim())
  ) {
    const hasInlineOrDupErrors =
      Boolean(auth.detectDuplicateRegistrationEmail(currentObs)) ||
      currentObs.elements.some((e) =>
        Boolean(e.inlineError || e.constraints?.validationMessage)
      ) ||
      currentObs.forms.some(
        (f) => (f.invalidFields?.length ?? 0) > 0 || Boolean(f.passwordMismatch)
      )
    const isPreviewForwardCandidate = (e: Observation['elements'][number]) =>
      e.region !== 'header' &&
      e.region !== 'footer' &&
      e.region !== 'sidebar' &&
      !e.rowContext &&
      e.state.enabled &&
      !e.widget
    const forwardSubmitBtn =
      currentObs.elements.find(
        (e) =>
          isPreviewForwardCandidate(e) &&
          isClickableObservedElement(e) &&
          FORWARD_SUBMIT_BTN_RE.test((e.name || '').trim())
      ) ||
      currentObs.elements.find(
        (e) =>
          isPreviewForwardCandidate(e) &&
          /^register$|^submit$|^confirm$/i.test((e.name || '').trim())
      )
    if (!hasInlineOrDupErrors && forwardSubmitBtn) {
      const origEditLabel = (targetEl.name || 'Edit Profile').trim()
      const targetForwardLabel = (forwardSubmitBtn.name || 'Register').trim()
      pendingNotes.push(
        `Redirected "${origEditLabel}" click to enabled "${targetForwardLabel}" (${forwardSubmitBtn.id}) to submit registration.`
      )
      action = { type: 'click', agentId: forwardSubmitBtn.id }
      targetId = forwardSubmitBtn.id
      targetEl = forwardSubmitBtn
      targetSig = forwardSubmitBtn.sig
    }
  }

  // Preview-screen auth guard: block premature Sign In / Log In / Sign Up clicks while preview_confirm is active
  const previewAuthCheck = checkPreviewPrematureAuthGuard({
    action,
    obs: currentObs,
    state,
  })
  if (previewAuthCheck.blocked) {
    blockedReasons.push(previewAuthCheck.reason)
    pendingNotes.push(previewAuthCheck.nudge)
    barrierNote(
      actionIdx,
      `premature "${previewAuthCheck.targetLabel}" click on unsubmitted preview screen was blocked`
    )
    return { blocked: true }
  }

  // Premature Login guard: block clicking Login/Sign In while registration has not been submitted yet
  if (
    !(state.activePreviewViewHash !== null && state.previewAuthBlockCount >= PREVIEW_AUTH_BLOCK_CAP) &&
    isRegistrationGoal &&
    !state.registrationSubmitted &&
    action.type === 'click' &&
    targetEl &&
    (targetEl.role === 'link' ||
      targetEl.role === 'button' ||
      targetEl.role === 'submit' ||
      /\bbtn\b/i.test(targetEl.actionHint || '')) &&
    /\b(log\s*in|sign\s*in)\b/i.test((targetEl.name || '').trim()) &&
    !/\b(already\s+have.*register|forgot)\b/i.test((targetEl.name || '').trim())
  ) {
    const inRegContextPre =
      isRegistrationPromptVisible(currentObs) ||
      /\/[^/]*(?:register|registration|sign[-_]?up|join|create[-_]?account)[^/]*(?:\/|$|\?)/i.test(
        currentObs.pathname || ''
      ) ||
      currentObs.dialogs.some((d) =>
        /\b(regist\w*|sign[\s-]*up|create\s+(?:your\s+|an?\s+)?account|join)\b/i.test(
          d.title || ''
        )
      )
    const hasRegFormInputsOnScreen =
      inRegContextPre &&
      !isLoginPromptVisible(currentObs) &&
      currentObs.elements.some(
        (e) =>
          (e.region === 'main' || e.region === 'modal') &&
          ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role) &&
          e.widget !== 'search' &&
          !/\b(search|filter|query|find)\b/i.test(e.name || '')
      )
    const hasPreviewOrRegisterBtnOnScreen = currentObs.elements.some(
      (e) =>
        (e.region === 'main' || e.region === 'modal') &&
        (e.role === 'button' ||
          e.role === 'submit' ||
          (e.role === 'link' && /\bbtn\b/i.test(e.actionHint || '')) ||
          /\bpreview\b/i.test((e.name || '').trim())) &&
        /\b(preview|register|complete\s+registration|create\s+account)\b/i.test(
          (e.name || '').trim()
        ) &&
        !/\b(already\s+have|edit|back|cancel|close)\b/i.test(e.name || '')
    )
    if (hasRegFormInputsOnScreen || hasPreviewOrRegisterBtnOnScreen) {
      blockedReasons.push(
        `Blocked premature Login click "${targetEl.name.trim()}" before registration submission`
      )
      pendingNotes.push(
        'Do NOT click Login yet — you have not clicked "Register" to submit the registration form. Click "Preview" / "Register" first.'
      )
      barrierNote(actionIdx, `premature Login click "${targetEl.name.trim()}" was blocked`)
      return { blocked: true }
    }
  }

  action = auth.rewriteFillAction(currentObs, action, targetEl)

  // Pre-submit required-field invariant: block premature submit clicks on completion-intent items (capped at 2 blocks/form)
  const preSubmitCheck = checkPreSubmitRequiredInvariant({
    action,
    obs: currentObs,
    activeItem,
    isRunningStandardChecks,
    filledInTurnIds,
    blockCounts: state.preSubmitBlockCounts,
  })
  if (preSubmitCheck.blocked) {
    const btnLabel = targetEl?.name?.trim() || targetId || 'Submit'
    blockedReasons.push(
      `Blocked premature submit "${btnLabel}" — ${preSubmitCheck.missingFields.length} required field(s) unfilled`
    )
    pendingNotes.push(preSubmitCheck.nudge)
    barrierNote(
      actionIdx,
      `premature submit "${btnLabel}" blocked (${preSubmitCheck.missingFields.length} unfilled required fields)`
    )
    return { blocked: true }
  }

  // Mid-form reload guardrail: only protect actively edited, unsubmitted multi-field forms on the current page
  if (
    action.type === 'click' &&
    targetEl &&
    targetEl.role === 'link' &&
    !targetEl.inDialog &&
    currentObs.forms.length > 0 &&
    filledFormCount >= 2 &&
    hasEditedFormOnCurrentPage(currentObs, mutatedInTurn, filledInTurnIds, state)
  ) {
    const hintUrlMatch = (targetEl.actionHint || '').match(/https?:\/\/[^\s"'<>]+/i)
    const rawLinkTarget = targetEl.hrefPath || hintUrlMatch?.[0] || ''
    if (!isResultsFilterOrPaginationLink(targetEl, rawLinkTarget)) {
      const linkNormPath = rawLinkTarget
        ? normalizeRoutePath(rawLinkTarget, currentObs.url)
        : ''
      const pointsToExactCurrentRoute = Boolean(
        linkNormPath && currentBasePath && currentBasePath !== '/' && linkNormPath === currentBasePath
      )
      const looksLikeSelfRegNav =
        /regist|sign[-_]?up|join/i.test(currentBasePath) &&
        /\b(join(?:\s+as\s+pro)?|register\s+now|sign\s*up)\b/i.test(targetEl.name)
      if (pointsToExactCurrentRoute || looksLikeSelfRegNav) {
        const reasonMsg = `Blocked clicking link "${targetEl.name}" because it reloads ${currentBasePath} and wipes your filled form fields. Use the form's own Preview/Submit button inside [MAIN] (and fill any missing_required / empty_fields first).`
        blockedReasons.push(`Blocked mid-form reload link "${targetEl.name}"`)
        pendingNotes.push(reasonMsg)
        barrierNote(actionIdx, `reload link "${targetEl.name}" was blocked`)
        return { blocked: true }
      }
    }
  }

  // Prevent infinite re-upload loops for a specific control once that control's upload is confirmed on this route
  const isFileTriggerClick =
    action.type === 'click' &&
    currentObs.dialogs.length === 0 &&
    Boolean(
      targetEl &&
      (targetEl.role === 'file' ||
        targetEl.widget === 'file_trigger' ||
        /\b(images?|icon:upload|upload\s*(?:photo|image|avatar|pic)|profile\s*(?:photo|image|pic))\b/i.test(
          targetEl.name || ''
        ))
    )
  const currentUploadKey = makeUploadKey(currentObs.pathname, targetSig, targetEl?.name)
  if (
    (action.type === 'upload' || isFileTriggerClick) &&
    state.confirmedUploadKeys.has(currentUploadKey)
  ) {
    const hasUploadError =
      currentObs.alerts.some((a) => UPLOAD_ERR_RE.test(a)) ||
      currentObs.elements.some((e) => Boolean(e.inlineError && UPLOAD_ERR_RE.test(e.inlineError)))
    if (!hasUploadError) {
      const targetLabel = targetEl?.name?.trim() || targetId || 'upload'
      skippedLabels.push(`${targetId || action.type} "${targetLabel}"`)
      blockedReasons.push(`Skipped duplicate upload on "${targetLabel}" — already confirmed`)
      pendingNotes.push(
        `Upload on "${targetLabel}" is ALREADY confirmed on this page — do NOT re-upload the same control again. Move on to other fields or upload controls.`
      )
      barrierNote(actionIdx, `duplicate upload "${targetLabel}" was skipped`)
      return { blocked: true }
    }
  }

  if (action.type === 'click') {
    const navPrefix = `${currentObs.pathname}|${targetSig || action.agentId}|`
    let prevDest = ''
    for (const [k, cnt] of state.navTransitionCounts.entries()) {
      if (k.startsWith(navPrefix) && cnt >= 2) {
        prevDest = k.slice(navPrefix.length)
        break
      }
    }
    if (prevDest) {
      const btnLabel = targetEl?.name?.trim() || targetEl?.actionHint?.trim() || action.agentId
      skippedLabels.push(`${action.agentId} "${btnLabel}"`)
      blockedReasons.push(`Click "${btnLabel}" skipped — already navigated to ${prevDest} twice`)
      pendingNotes.push(
        `Skipped "${btnLabel}" — clicking it already navigated to ${prevDest} twice. Pick a DIFFERENT control on ${currentObs.pathname} (such as "Apply Now" or a specific link).`
      )
      barrierNote(actionIdx, `repeated navigation "${btnLabel}" was skipped`)
      return { blocked: true }
    }
  }

  const dupSearchFilterCheck = checkDuplicateSearchOrFilterClick({
    action,
    targetEl,
    activeItem,
    memory,
    currentUrl: currentObs.url,
  })
  if (dupSearchFilterCheck) {
    if (dupSearchFilterCheck.blocked) {
      const btnLabel = targetEl?.name?.trim() || targetId || 'search/filter'
      skippedLabels.push(`${targetId || action.type} "${btnLabel}"`)
      blockedReasons.push(dupSearchFilterCheck.reason)
      pendingNotes.push(dupSearchFilterCheck.note)
      barrierNote(actionIdx, `duplicate search/filter click "${btnLabel}" was skipped`)
      return { blocked: true }
    }
    if (!pendingNotes.includes(dupSearchFilterCheck.note)) {
      pendingNotes.push(dupSearchFilterCheck.note)
    }
  }

  const actionContainerSig =
    action.type === 'standardChecks'
      ? buildContainerSig(
        currentObs.pathname,
        currentObs.dialogs[0]?.title,
        (currentObs.forms.find((f) => f.submitId === action.formAgentId) || currentObs.forms[0])?.id
      )
      : currentFormContainerSig

  if (!mutatedInTurn && memory.alreadyTried(currentObs.structuralFp, action, targetSig, actionContainerSig)) {
    const humanTarget =
      targetEl?.name?.trim() ||
      targetEl?.actionHint?.trim() ||
      (action.type === 'navigate' ? action.path : '') ||
      action.type
    skippedLabels.push(`${targetId || action.type} "${humanTarget}"`)
    blockedReasons.push(`${action.type} "${humanTarget}" skipped — already tried`)
    if (action.type === 'standardChecks') {
      pendingNotes.push(
        'standardChecks already ran on this form and recorded its findings. Do NOT call standardChecks again and do NOT close/reopen the modal to retry it.'
      )
    } else if (action.type === 'wait') {
      pendingNotes.push(
        'Already waited once on this page and [MAIN] remained unchanged/empty. Do NOT wait again — log an empty main content finding in reportedIssues (category: "functional", severity: "major") and mark the active checklist item "failed".'
      )
    } else {
      const altIds = cachedFrontier.untriedElementIds.filter((id) => id !== targetId).slice(0, 6)
      pendingNotes.push(
        `Skipped duplicate ${action.type} on "${humanTarget}". Pick a DIFFERENT element${altIds.length ? ` (untried: ${altIds.join(', ')})` : ''} or move to the next checklist item.`
      )
    }
    barrierNote(actionIdx, `already-tried ${action.type} on "${humanTarget}" was skipped`)
    return { blocked: true }
  }

  if (
    !mutatedInTurn &&
    !memory.alreadyTried(currentObs.structuralFp, action, targetSig, actionContainerSig) &&
    memory.getZeroChangeAttempts(currentObs.structuralFp, action, targetSig, actionContainerSig) === 1
  ) {
    const label =
      targetEl?.name?.trim() ||
      targetEl?.actionHint?.trim() ||
      (action.type === 'navigate' ? action.path : '') ||
      action.type
    pendingNotes.push(
      `Warning: repeating ${action.type} on "${label}" which produced no UI change previously — if it fails again, switch controls.`
    )
  }

  return {
    blocked: false,
    action,
    targetId,
    targetEl,
    targetSig,
    actionContainerSig,
    isFileTriggerClick,
    currentUploadKey,
  }
}
