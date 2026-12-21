// Registration credential prompts, duplicate-email/password-policy recovery, and account capture.
// Edit this file when changing registration prompts, dummy email rotation, or credential persistence.
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { AgentAction, CredentialFieldKind } from '@testing-agent/shared'
import type { RunMemory } from '@testing-agent/ai'
import type { Observation } from '../observe'
import {
  NON_AUTH_PATH_RE,
  detectRegistrationCredentialError,
  detectRequiredCredentialFields,
  generateDummyRegEmail,
  inferRegistrationRoleName,
  isChangePasswordFormVisible,
  isLoginPromptVisible,
  isPasswordInputElement,
  type PasswordRejectionContext,
} from './detectors'
import { emitLiveFrame, hasVaultSecret, withPausedBudget } from './session'
import {
  DEFAULT_DUMMY_REG_PASSWORD,
  MIN_SYNTHETIC_PASSWORD_LEN,
  buildSyntheticRegistrationPassword,
  deriveCompliantPassword,
  fitSyntheticPasswordToMaxLength,
  resolveEffectivePasswordMaxLength,
} from './passwordFit'
import {
  isVerifiedAuthenticatedState,
  type AuthControllerOptions,
  type AuthControllerState,
  type RegistrationErrorOutcome,
} from './types'

// --- Dummy Email Rotation ---

/** Generates a disposable registration email that has not already been rejected in this run. */
export function nextUniqueDummyEmail(rejectedRegEmails: Set<string>): string {
  let candidate = generateDummyRegEmail()
  let guard = 0
  while (rejectedRegEmails.has(candidate.toLowerCase()) && guard < 10) {
    candidate = generateDummyRegEmail()
    guard++
  }
  return candidate
}

// --- Registration Prompt & Recovery ---

/** Prompts the user for custom registration credentials (or dummy fallback) while pausing the run budget. */
export async function promptForRegistrationCredsFlow(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  page: Page,
  pendingNotes: string[],
  customReason?: string,
  obs?: Observation
): Promise<'provided' | 'dummy' | 'run_cancelled'> {
  state.regState = 'prompting'
  await emitLiveFrame(page, opts.onFrame)
  const requiredFields: CredentialFieldKind[] = obs
    ? detectRequiredCredentialFields(obs)
    : ['username', 'password']
  const needsUsername = requiredFields.includes('username')
  const needsPassword = requiredFields.includes('password')
  const defaultReason =
    needsUsername && needsPassword
      ? 'Enter email and password to register with your own account (saved after signup succeeds), or skip to use dummy details.'
      : needsUsername
        ? 'Enter your email to register (saved after signup succeeds), or skip to use dummy details.'
        : 'Enter a password to continue registration (saved after signup succeeds), or skip to use dummy details.'
  const credRes = opts.hooks.onCredentialNeeded
    ? await withPausedBudget(opts.budget, () =>
      opts.hooks.onCredentialNeeded!({
        requestId: crypto.randomUUID(),
        runId: opts.runId,
        runNumber: opts.runNumber,
        taskTitle: opts.taskTitle,
        websiteId: opts.websiteId || '',
        websiteName: opts.websiteName || 'Target Website',
        purpose: 'registration',
        mode: 'input',
        allowSkipToDummy: true,
        savedCredentials: [],
        requiredFields,
        ...(needsPassword && !needsUsername && state.activeRegEmail
          ? { prefillEmail: state.activeRegEmail }
          : {}),
        reason: customReason || defaultReason,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ttlMs: 60_000,
      })
    )
    : { ok: false, useDummy: true }

  if (await opts.hooks.shouldCancel?.()) {
    return 'run_cancelled'
  }
  if (credRes?.ok) {
    const u = (credRes.username || state.activeRegEmail || state.regCapture.email || '').trim()
    const p = credRes.password || state.regCapture.password || ''
    state.regState = 'provided'
    state.usedDummyRegistration = false
    if (credRes.password) {
      state.isSyntheticRegPassword = false
      state.staleRegPasswordToSync = ''
    }
    if (u) {
      state.activeRegEmail = u
      state.regCapture.email = u
      opts.vault.set('reg.username', u)
      opts.vault.set('active.username', u)
    }
    if (p) {
      state.regCapture.password = p
      opts.vault.set('reg.password', p)
    }
    state.regCapture.sawRegRoute = true
    pendingNotes.push(
      p || needsPassword
        ? `REGISTRATION CREDENTIALS READY (email: ${state.activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
        : `REGISTRATION CREDENTIALS READY (email: ${state.activeRegEmail}). Use valueRef "secret:reg.username" for the email/username field.`
    )
    return 'provided'
  }
  const dummyEmail = nextUniqueDummyEmail(state.rejectedRegEmails)
  const effectiveMaxLen = await resolveEffectivePasswordMaxLength(obs, page)
  const dummyPwd = fitSyntheticPasswordToMaxLength(
    state.regCapture.password || DEFAULT_DUMMY_REG_PASSWORD,
    effectiveMaxLen
  )
  state.regState = 'dummy'
  state.usedDummyRegistration = true
  state.isSyntheticRegPassword = true
  state.staleRegPasswordToSync = ''
  state.activeRegEmail = dummyEmail
  state.regCapture.email = dummyEmail
  state.regCapture.password = dummyPwd
  state.regCapture.sawRegRoute = true
  opts.vault.set('reg.username', dummyEmail)
  opts.vault.set('reg.password', dummyPwd)
  pendingNotes.push(
    `User skipped custom registration credentials. Proceed with unique dummy email "${dummyEmail}" (or valueRef "secret:reg.username") and use valueRef "secret:reg.password" for password & confirm-password fields.`
  )
  return 'dummy'
}

/** Handles registration password-policy or duplicate-email errors by re-prompting or rotating dummy vault values. */
export async function handleRegistrationCredentialErrorFlow(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  obs: Observation,
  siteErrors?: string[],
  page?: Page,
  context?: Partial<PasswordRejectionContext>
): Promise<RegistrationErrorOutcome> {
  const detected = detectRegistrationCredentialError(obs, siteErrors, context)
  if (!detected) {
    return { handled: false }
  }
  const hasAttemptedRegSubmit = state.attemptedRegSubmit || Boolean(context?.attemptedRegSubmit)
  // Never trigger duplicate-email retry prompts passively before an actual registration submit action
  if (detected.field === 'email' && !hasAttemptedRegSubmit) {
    return { handled: false }
  }
  if (
    detected.field === 'password' &&
    !hasAttemptedRegSubmit &&
    !context?.interactedWithPasswordField
  ) {
    return { handled: false }
  }

  const vaultRegEmail = hasVaultSecret(opts.vault, 'reg.username')
    ? opts.vault.resolve('{{secret:reg.username}}').trim()
    : ''
  const currentRegEmail = (state.regCapture.email || state.activeRegEmail || vaultRegEmail || '').trim()

  if (detected.field === 'password') {
    const vaultRegPwdPre = hasVaultSecret(opts.vault, 'reg.password')
      ? opts.vault.resolve('{{secret:reg.password}}')
      : ''
    const currentPwdPre = vaultRegPwdPre || state.regCapture.password || ''
    const adaptedCompliantPwd = deriveCompliantPassword(currentPwdPre, detected.error)
    if (adaptedCompliantPwd) {
      const effectiveMaxLen = await resolveEffectivePasswordMaxLength(obs, page)
      const finalPwd =
        effectiveMaxLen !== null &&
        effectiveMaxLen >= MIN_SYNTHETIC_PASSWORD_LEN &&
        adaptedCompliantPwd.length > effectiveMaxLen
          ? adaptedCompliantPwd.slice(0, effectiveMaxLen)
          : adaptedCompliantPwd
      state.isSyntheticRegPassword = true
      state.staleRegPasswordToSync = ''
      state.regCapture.password = finalPwd
      state.regCapture.sawRegRoute = true
      opts.vault.set('reg.password', finalPwd)
      if (hasVaultSecret(opts.vault, 'active.password')) {
        const activePwd = opts.vault.resolve('{{secret:active.password}}')
        if (!currentPwdPre || activePwd === currentPwdPre) {
          opts.vault.set('active.password', finalPwd)
        }
      }
      if (hasVaultSecret(opts.vault, 'login.password')) {
        const loginPwd = opts.vault.resolve('{{secret:login.password}}')
        if (!currentPwdPre || loginPwd === currentPwdPre) {
          opts.vault.set('login.password', finalPwd)
        }
      }
      return {
        handled: true,
        field: 'password',
        error: detected.error,
        formattedError: detected.error,
        newPassword: finalPwd,
        adaptedSpecialCharPolicy: true,
        note: 'Password policy rejects special characters (only letters, digits, hyphen, underscore allowed). Updated secret:reg.password to a compliant value — re-fill BOTH Password and Confirm Password (plus any fields cleared on reload) before submitting again.',
      }
    }

    if (!state.usedDummyRegistration && opts.hooks.onCredentialNeeded) {
      state.regState = 'prompting'
      if (page) await emitLiveFrame(page, opts.onFrame)
      const credRes = await withPausedBudget(opts.budget, () =>
        opts.hooks.onCredentialNeeded!({
          requestId: crypto.randomUUID(),
          runId: opts.runId,
          runNumber: opts.runNumber,
          taskTitle: opts.taskTitle,
          websiteId: opts.websiteId || '',
          websiteName: opts.websiteName || 'Target Website',
          purpose: 'registration',
          mode: 'input',
          allowSkipToDummy: true,
          savedCredentials: [],
          requiredFields: ['password'],
          reason: `Website error: "${detected.error}". Please enter a password that meets the website requirements.`,
          siteError: detected.error,
          rejectedField: 'password',
          ...(currentRegEmail ? { prefillEmail: currentRegEmail } : {}),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          ttlMs: 60_000,
        })
      )
      if (await opts.hooks.shouldCancel?.()) {
        return {
          handled: true,
          field: 'password',
          error: detected.error,
          formattedError: detected.error,
          cancelledRun: true,
        }
      }
      if (credRes?.ok && credRes.password) {
        const u = (credRes.username || currentRegEmail || '').trim()
        const p = credRes.password
        state.regState = 'provided'
        state.usedDummyRegistration = false
        state.isSyntheticRegPassword = false
        state.staleRegPasswordToSync = ''
        if (u) {
          state.activeRegEmail = u
          state.regCapture.email = u
          opts.vault.set('reg.username', u)
        }
        state.regCapture.password = p
        state.regCapture.sawRegRoute = true
        opts.vault.set('reg.password', p)
        return {
          handled: true,
          field: 'password',
          error: detected.error,
          formattedError: detected.error,
          ...(u ? { newEmail: u } : {}),
          newPassword: p,
          note: `Registration password was updated ([secret]) to fix Website error: "${detected.error}". Do NOT refill password again unless a new error appears; continue filling remaining fields or click "Preview" / "Register".`,
        }
      }
      state.usedDummyRegistration = true
    }

    const effectiveMaxLen = await resolveEffectivePasswordMaxLength(obs, page)
    const vaultRegPwd = hasVaultSecret(opts.vault, 'reg.password')
      ? opts.vault.resolve('{{secret:reg.password}}')
      : ''
    const currentPwd = vaultRegPwd || state.regCapture.password || ''
    // Fit rotated synthetic password to the tightest visible password input maxLength so paired fields match
    const strongPwd = buildSyntheticRegistrationPassword(effectiveMaxLen, currentPwd)
    state.regState = 'dummy'
    state.usedDummyRegistration = true
    state.isSyntheticRegPassword = true
    state.staleRegPasswordToSync = ''
    state.regCapture.password = strongPwd
    state.regCapture.sawRegRoute = true
    opts.vault.set('reg.password', strongPwd)
    return {
      handled: true,
      field: 'password',
      error: detected.error,
      formattedError: detected.error,
      newPassword: strongPwd,
      note: `Registration password was updated ([secret]) to fix Website error: "${detected.error}". Do NOT refill password again unless a new error appears; continue filling remaining fields or click "Preview" / "Register".`,
    }
  }

  const oldEmail = currentRegEmail.toLowerCase()
  if (oldEmail) {
    state.rejectedRegEmails.add(oldEmail)
  }

  if (!state.usedDummyRegistration && opts.hooks.onCredentialNeeded) {
    state.regState = 'prompting'
    if (page) await emitLiveFrame(page, opts.onFrame)
    const credRes = await withPausedBudget(opts.budget, () =>
      opts.hooks.onCredentialNeeded!({
        requestId: crypto.randomUUID(),
        runId: opts.runId,
        runNumber: opts.runNumber,
        taskTitle: opts.taskTitle,
        websiteId: opts.websiteId || '',
        websiteName: opts.websiteName || 'Target Website',
        purpose: 'registration',
        mode: 'input',
        allowSkipToDummy: true,
        savedCredentials: [],
        requiredFields: ['username'],
        reason:
          "That email is already registered on this site. Please enter a different email address or click 'Use dummy'.",
        siteError: detected.error,
        rejectedField: 'email',
        ...(currentRegEmail ? { rejectedEmail: currentRegEmail } : {}),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ttlMs: 60_000,
      })
    )
    if (await opts.hooks.shouldCancel?.()) {
      return {
        handled: true,
        field: 'email',
        error: detected.error,
        formattedError: detected.error,
        cancelledRun: true,
      }
    }
    if (credRes?.ok && credRes.username?.trim()) {
      const u = credRes.username.trim()
      const p = credRes.password || state.regCapture.password || ''
      state.regState = 'provided'
      state.usedDummyRegistration = false
      if (credRes.password) {
        state.isSyntheticRegPassword = false
        state.staleRegPasswordToSync = ''
      }
      state.activeRegEmail = u
      state.regCapture.email = u
      if (p) state.regCapture.password = p
      state.regCapture.sawRegRoute = true
      opts.vault.set('reg.username', u)
      if (p) opts.vault.set('reg.password', p)
      return {
        handled: true,
        field: 'email',
        error: detected.error,
        formattedError: detected.error,
        newEmail: u,
        note: `Website error: "${detected.error}". Updated REGISTRATION CREDENTIALS READY (new email: ${u}). Re-fill the Email field with valueRef "secret:reg.username" and click Preview / Register.`,
      }
    }
    state.usedDummyRegistration = true
  }

  const freshEmail = nextUniqueDummyEmail(state.rejectedRegEmails)
  const effectiveMaxLen = await resolveEffectivePasswordMaxLength(obs, page)
  const vaultRegPwd = hasVaultSecret(opts.vault, 'reg.password')
    ? opts.vault.resolve('{{secret:reg.password}}')
    : ''
  const pwd = fitSyntheticPasswordToMaxLength(
    vaultRegPwd || state.regCapture.password || DEFAULT_DUMMY_REG_PASSWORD,
    effectiveMaxLen
  )
  state.regState = 'dummy'
  state.usedDummyRegistration = true
  state.isSyntheticRegPassword = true
  state.staleRegPasswordToSync = ''
  state.activeRegEmail = freshEmail
  state.regCapture.email = freshEmail
  state.regCapture.password = pwd
  state.regCapture.sawRegRoute = true
  opts.vault.set('reg.username', freshEmail)
  opts.vault.set('reg.password', pwd)
  return {
    handled: true,
    field: 'email',
    error: detected.error,
    formattedError: detected.error,
    newEmail: freshEmail,
    note: `Website error: "${detected.error}". Rotated registration email to fresh unique email "${freshEmail}" (also updated in "secret:reg.username"). Re-fill the Email field with "${freshEmail}" and click Preview / Register.`,
  }
}

// --- Registration Credential Capture ---

/** Captures plaintext email/username/password filled on registration screens so custom accounts can be saved on success. */
export function captureRegistrationFillFlow(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  obs: Observation,
  action: AgentAction,
  targetEl?: Observation['elements'][number]
): void {
  if (
    action.type !== 'fill' ||
    typeof action.value !== 'string' ||
    !action.value.trim() ||
    isVerifiedAuthenticatedState(state) ||
    NON_AUTH_PATH_RE.test(obs.pathname || '') ||
    isChangePasswordFormVisible(obs) ||
    isLoginPromptVisible(obs)
  ) {
    return
  }
  const visiblePwdInputs = obs.elements.filter(isPasswordInputElement).length
  const isRegRouteNow = /regist|sign[-_]?up|join|create[-_]?account/i.test(obs.pathname || '')
  const isRegDialogNow = obs.dialogs.some((d) =>
    /regist|sign[-_]?up|join|create\s*account/i.test(d.title || '')
  )
  const elName = targetEl?.name || ''
  const isConfirmPwdField = /confirm\s*password/i.test(elName)
  if (isRegRouteNow || isRegDialogNow || visiblePwdInputs >= 2 || isConfirmPwdField) {
    if (isRegRouteNow || isRegDialogNow) state.regCapture.sawRegRoute = true
    if (targetEl?.widget === 'email' || /email/i.test(elName)) {
      const freshEmail = action.value.trim()
      state.regCapture.email = freshEmail
      if (freshEmail.includes('@')) {
        state.triedRegEmails.add(freshEmail.toLowerCase())
      }
      if (!action.valueRef && freshEmail.includes('@')) {
        state.activeRegEmail = freshEmail
        opts.vault.set('reg.username', freshEmail)
      }
    } else if (/user\s*name/i.test(elName)) {
      state.regCapture.username = action.value.trim()
    }
    if (targetEl?.widget === 'password' || /password/i.test(elName)) {
      state.regCapture.password = action.value
      if (/confirm/i.test(elName)) {
        state.regCapture.sawConfirmPassword = true
      }
    }
  }
}

/** Emits `onRegistrationCredentialsCaptured` once a custom registration succeeds and caches credentials in `active.*`. */
export async function maybeEmitCapturedRegistrationFlow(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  memory: RunMemory,
  sourceUrl: string,
  pageTitle: string
): Promise<void> {
  if (
    isVerifiedAuthenticatedState(state) ||
    state.regState === 'dummy' ||
    state.usedDummyRegistration ||
    !memory.hasSubmittedForm ||
    state.regCapture.saved ||
    !(state.regCapture.sawRegRoute || state.regCapture.sawConfirmPassword) ||
    !state.regCapture.password ||
    !(state.regCapture.email || state.regCapture.username)
  ) {
    return
  }
  if (state.regState !== 'provided') {
    state.usedDummyRegistration = true
    return
  }
  const capturedUsername = state.regCapture.email || state.regCapture.username
  if (!state.hasRegistrationGoal && /^qa\.reg\./i.test(capturedUsername)) {
    return
  }
  state.regCapture.saved = true
  state.regState = 'completed'
  opts.vault.set('active.username', capturedUsername)
  opts.vault.set('active.password', state.regCapture.password)
  state.activeLoginLabel = capturedUsername
  const roleName = inferRegistrationRoleName(opts.goal, sourceUrl, pageTitle)
  try {
    await opts.hooks.onRegistrationCredentialsCaptured?.({
      username: capturedUsername,
      password: state.regCapture.password,
      roleName,
      sourceUrl,
    })
  } catch {
    // Keep autonomous run resilient if credential persistence fails
  }
}
