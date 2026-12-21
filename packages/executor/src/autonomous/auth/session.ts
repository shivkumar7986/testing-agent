// Auto-login execution, login/OTP prompt flows, vault resolution, and auth fill rewriting.
// Edit this file when changing startup auto-login, login/OTP prompts, or secret valueRef binding.
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { AgentAction, CredentialFieldKind } from '@testing-agent/shared'
import type { RunOptions, SecretVault } from '../../index'
import { submitLoginForm } from '../../inspect'
import type { Budget } from '../budget'
import type { Observation } from '../observe'
import {
  detectDuplicateRegistrationEmailError,
  detectRequiredCredentialFields,
  formatSiteError,
  isChangePasswordFormVisible,
  isLoginPromptVisible,
  isOtpPromptVisible,
  isPasswordInputElement,
  isPhoneOnlyInputElement,
  isRegistrationPromptVisible,
} from './detectors'
import {
  MIN_SYNTHETIC_PASSWORD_LEN,
  buildSyntheticRegistrationPassword,
  fitSyntheticPasswordToMaxLength,
  getEffectivePasswordMaxLength,
  resolveEffectivePasswordMaxLength,
  syncPairedPasswordInputsOnPage,
} from './passwordFit'
import {
  isSyntheticRegistrationPassword,
  type AuthControllerOptions,
  type AuthControllerState,
} from './types'

// --- Runtime Helpers ---

/** Runs an async prompt callback while pausing and resuming the run time budget. */
export async function withPausedBudget<T>(budget: Budget, fn: () => Promise<T>): Promise<T> {
  budget.pause()
  try {
    return await fn()
  } finally {
    budget.resume()
  }
}

/** Returns true when `key` resolves cleanly in the run `SecretVault`. */
export function hasVaultSecret(vault: SecretVault, key: string): boolean {
  try {
    vault.resolve(`{{secret:${key}}}`)
    return true
  } catch {
    return false
  }
}

/** Captures and emits a live JPEG preview frame before blocking on a user prompt. */
export async function emitLiveFrame(page: Page, onFrame?: RunOptions['onFrame']): Promise<void> {
  if (!onFrame) return
  const buf = await page.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
  if (buf) onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)
}

// --- Auto-Login ---

/** Attempts a single automatic form login if `autoAuth` is configured and a login form is visible. */
export async function attemptAutoLoginOnce(
  page: Page,
  autoAuth?: RunOptions['autoAuth']
): Promise<{ attempted: boolean; loggedIn: boolean }> {
  if (!autoAuth) return { attempted: false, loggedIn: false }
  let currentPath = ''
  let loginPath = ''
  try {
    currentPath = new URL(page.url()).pathname.replace(/\/+$/, '').toLowerCase()
    loginPath = new URL(autoAuth.loginUrl, page.url()).pathname.replace(/\/+$/, '').toLowerCase()
  } catch {
    return { attempted: false, loggedIn: false }
  }
  // Never auto-submit on profile/settings/change-password/registration pages that happen to render a password box
  if (
    /\/(add|edit|create|update|profile|account[-_]?setting|myaccount|settings?|change[-_]?password|update[-_]?password|reset[-_]?password|regist|sign[-_]?up)(\/|$)/i.test(
      currentPath
    )
  ) {
    return { attempted: false, loggedIn: false }
  }
  const hasPassword = await page.locator('input[type="password"]:visible').count().catch(() => 0)
  if (hasPassword === 0) return { attempted: false, loggedIn: false }

  const isExplicitLoginPath =
    currentPath === loginPath || /\/(login|signin|sign-in|auth\/login)$/i.test(currentPath)
  const hasLoginSubmit = await page
    .locator(
      'button:has-text("Sign In"), button:has-text("Log In"), button:has-text("Login"), input[type="submit"][value*="Sign" i], input[type="submit"][value*="Login" i]'
    )
    .count()
    .catch(() => 0)
  if (!isExplicitLoginPath && hasLoginSubmit === 0) return { attempted: false, loggedIn: false }

  const preUrl = page.url()
  await submitLoginForm(page, autoAuth).catch(() => { })
  await page
    .waitForFunction(
      (startUrl) =>
        window.location.href !== startUrl ||
        Array.from(document.querySelectorAll('input[type="password"]')).filter((el) => {
          const s = window.getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
        }).length === 0,
      preUrl,
      { timeout: 3500 }
    )
    .catch(() => { })

  const pwdAfter = await page.locator('input[type="password"]:visible').count().catch(() => 0)
  return {
    attempted: true,
    loggedIn: pwdAfter === 0,
  }
}

// --- Login & OTP Prompts ---

/** Prompts the user to pick a saved account or enter login credentials (supporting split email -> password flows). */
export async function promptForLoginCredsFlow(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  page: Page,
  pendingNotes: string[],
  customReason?: string,
  obs?: Observation
): Promise<'ready' | 'cancelled' | 'run_cancelled'> {
  if (!opts.hooks.onCredentialNeeded) {
    state.loginState = 'failed'
    pendingNotes.push(
      'Login credentials unavailable. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
    )
    return 'cancelled'
  }
  state.loginState = 'prompting'
  await emitLiveFrame(page, opts.onFrame)
  const savedCreds = opts.availableCredentials ?? []
  const requiredFields: CredentialFieldKind[] = obs
    ? detectRequiredCredentialFields(obs)
    : ['username', 'password']
  const isSplitPwdStep =
    state.awaitingSplitPassword &&
    requiredFields.length === 1 &&
    requiredFields[0] === 'password'
  const isUsernameOnlyStep =
    requiredFields.length === 1 && requiredFields[0] === 'username'
  const formattedLoginError = state.lastLoginFailureReason
    ? formatSiteError(state.lastLoginFailureReason)
    : ''
  const credRes = await withPausedBudget(opts.budget, () =>
    opts.hooks.onCredentialNeeded!({
      requestId: crypto.randomUUID(),
      runId: opts.runId,
      runNumber: opts.runNumber,
      taskTitle: opts.taskTitle,
      websiteId: opts.websiteId || '',
      websiteName: opts.websiteName || 'Target Website',
      purpose: 'login',
      mode: isSplitPwdStep ? 'input' : savedCreds.length > 0 ? 'select' : 'input',
      allowSkipToDummy: false,
      savedCredentials: isSplitPwdStep ? [] : savedCreds,
      requiredFields,
      ...(isSplitPwdStep && state.activeLoginLabel
        ? { prefillEmail: state.activeLoginLabel }
        : {}),
      reason: formattedLoginError
        ? `Login failed — Website error: "${formattedLoginError}". Please verify or enter valid credentials.`
        : customReason ||
        (isSplitPwdStep
          ? 'Enter your password to sign in.'
          : savedCreds.length > 0
            ? 'Select or confirm which saved credentials to use for login.'
            : isUsernameOnlyStep
              ? 'No saved credentials found for this website. Enter your email or username to continue.'
              : 'No saved credentials found for this website. Enter login credentials to continue.'),
      ...(formattedLoginError ? { siteError: formattedLoginError } : {}),
      expiresAt: new Date(Date.now() + 180_000).toISOString(),
      ttlMs: 180_000,
    })
  )
  if (await opts.hooks.shouldCancel?.()) {
    return 'run_cancelled'
  }
  if (credRes?.ok) {
    state.loginState = 'attempting'
    state.userSelectedCredentials = true
    if (credRes.username) state.activeLoginLabel = credRes.username
    state.lastLoginFailureReason = ''
    if (
      isUsernameOnlyStep &&
      !hasVaultSecret(opts.vault, 'active.password')
    ) {
      state.awaitingSplitPassword = true
      pendingNotes.push(
        `LOGIN EMAIL READY (account: ${state.activeLoginLabel}). Use valueRef "secret:active.username" for the email/username field and click Continue/Next.`
      )
    } else {
      state.awaitingSplitPassword = false
      pendingNotes.push(
        `LOGIN CREDENTIALS READY (account: ${state.activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
      )
    }
    return 'ready'
  }
  state.awaitingSplitPassword = false
  state.loginState = 'failed'
  pendingNotes.push(
    'User skipped/cancelled or timed out providing login credentials. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
  )
  return 'cancelled'
}

/** Prompts the user for an OTP / verification code while pausing the run budget. */
export async function promptForOtpCodeFlow(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  page: Page,
  curObs: Observation,
  pendingNotes: string[],
  toolOpts?: { length?: number; hint?: string; reason?: string }
): Promise<'ready' | 'cancelled' | 'run_cancelled'> {
  const key = `${curObs.pathname}|${curObs.dialogs[0]?.title || 'main'}`
  const otpDet = isOtpPromptVisible(curObs)
  if (!opts.hooks.onOtpNeeded) {
    state.otpState = 'cancelled'
    state.otpPromptKey = key
    pendingNotes.push(
      'OTP input handler unavailable. Do not guess an OTP; mark OTP-dependent checklist items as blocked.'
    )
    return 'cancelled'
  }
  state.otpState = 'prompting'
  await emitLiveFrame(page, opts.onFrame)
  const otpRes = await withPausedBudget(opts.budget, () =>
    opts.hooks.onOtpNeeded!({
      requestId: crypto.randomUUID(),
      runId: opts.runId,
      websiteId: opts.websiteId || '',
      websiteName: opts.websiteName || 'Target Website',
      runNumber: opts.runNumber,
      taskTitle: opts.taskTitle,
      length: toolOpts?.length ?? otpDet.length,
      hint: toolOpts?.hint ?? otpDet.hint,
      reason: state.lastOtpFailureReason
        ? `Previous OTP failed (${state.lastOtpFailureReason}). Enter a fresh verification code.`
        : toolOpts?.reason || 'This page requires a verification code (OTP) to continue.',
      expiresAt: new Date(Date.now() + 180_000).toISOString(),
      ttlMs: 180_000,
    })
  )
  if (await opts.hooks.shouldCancel?.()) {
    return 'run_cancelled'
  }
  if (otpRes?.ok) {
    state.otpState = 'ready'
    state.otpPromptKey = key
    state.lastOtpFailureReason = ''
    pendingNotes.push(
      'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
    )
    return 'ready'
  }
  state.otpState = 'cancelled'
  state.otpPromptKey = key
  pendingNotes.push(
    'User skipped/cancelled or timed out providing the OTP. Do not guess an OTP; mark OTP-dependent checklist items as blocked.'
  )
  return 'cancelled'
}

// --- Fill Rewriting & Vault Guard ---

// Clamps/regenerates the active synthetic reg.password in vault when obs has a tighter password maxLength.
function fitSyntheticRegPasswordToObs(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  obs: Observation
): void {
  if (state.postRegLoginVerify || !isSyntheticRegistrationPassword(state)) return
  if (!isRegistrationPromptVisible(obs) && isLoginPromptVisible(obs)) return

  const effectiveMaxLen = getEffectivePasswordMaxLength(obs)
  if (effectiveMaxLen === null || effectiveMaxLen < MIN_SYNTHETIC_PASSWORD_LEN) return

  const currentPwd = hasVaultSecret(opts.vault, 'reg.password')
    ? opts.vault.resolve('{{secret:reg.password}}')
    : state.regCapture.password || ''
  if (!currentPwd || currentPwd.length <= effectiveMaxLen) return

  const fitted = fitSyntheticPasswordToMaxLength(currentPwd, effectiveMaxLen)
  if (fitted === currentPwd) return

  // Record the previous value so the async pre-fill check can sync any already-filled paired password box
  if (!state.staleRegPasswordToSync) state.staleRegPasswordToSync = currentPwd
  opts.vault.set('reg.password', fitted)
  state.regCapture.password = fitted
  state.isSyntheticRegPassword = true
}

/** Fits the active synthetic `reg.password` to visible password input `maxLength` in `obs`/DOM and syncs paired inputs. */
export async function fitSyntheticRegPasswordToPage(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  page: Page,
  obs?: Observation
): Promise<void> {
  if (state.postRegLoginVerify || !isSyntheticRegistrationPassword(state)) return
  if (obs && !isRegistrationPromptVisible(obs) && isLoginPromptVisible(obs)) return

  const effectiveMaxLen = await resolveEffectivePasswordMaxLength(obs, page)
  const currentPwd = hasVaultSecret(opts.vault, 'reg.password')
    ? opts.vault.resolve('{{secret:reg.password}}')
    : state.regCapture.password || ''
  if (!currentPwd) return

  const fitted = fitSyntheticPasswordToMaxLength(currentPwd, effectiveMaxLen)
  if (fitted !== currentPwd) {
    const previousPwd = state.staleRegPasswordToSync || currentPwd
    opts.vault.set('reg.password', fitted)
    state.regCapture.password = fitted
    state.isSyntheticRegPassword = true
    state.staleRegPasswordToSync = ''
    await syncPairedPasswordInputsOnPage(page, previousPwd, fitted)
    return
  }

  if (state.staleRegPasswordToSync) {
    const previousPwd = state.staleRegPasswordToSync
    state.staleRegPasswordToSync = ''
    await syncPairedPasswordInputsOnPage(page, previousPwd, currentPwd)
  }
}

/** Rewrites `fill` actions on login, registration, and OTP fields to bind securely to vault `valueRef` secrets. */
export function rewriteAuthFillAction(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  obs: Observation,
  action: AgentAction,
  targetEl?: Observation['elements'][number]
): AgentAction {
  if (action.type !== 'fill') return action

  const regVisible = isRegistrationPromptVisible(obs)
  const loginVisible = !regVisible && isLoginPromptVisible(obs)
  state.lastObsIsRegistration = regVisible
  state.lastObsIsLogin = loginVisible

  let nextAction: AgentAction = action
  if (
    typeof nextAction.value === 'string' &&
    !nextAction.valueRef &&
    /^secret:[a-zA-Z0-9_.-]+$/i.test(nextAction.value.trim())
  ) {
    nextAction = { type: 'fill', agentId: nextAction.agentId, valueRef: nextAction.value.trim() }
  }

  if (typeof nextAction.valueRef === 'string') {
    const loginSecretOnRegMatch = nextAction.valueRef.match(
      /^secret:(?:login|user|active)\.(username|password)$/i
    )
    if (regVisible && loginSecretOnRegMatch) {
      const suffix = loginSecretOnRegMatch[1].toLowerCase()
      if (suffix === 'username' && state.activeRegEmail) {
        state.triedRegEmails.add(state.activeRegEmail.trim().toLowerCase())
      }
      if (suffix === 'password') {
        fitSyntheticRegPasswordToObs(opts, state, obs)
      }
      return {
        type: 'fill',
        agentId: nextAction.agentId,
        valueRef: `secret:reg.${suffix}`,
      }
    }
    if (/^secret:reg\.password$/i.test(nextAction.valueRef)) {
      fitSyntheticRegPasswordToObs(opts, state, obs)
    }
    if (regVisible && /^secret:reg\.username$/i.test(nextAction.valueRef) && state.activeRegEmail) {
      state.triedRegEmails.add(state.activeRegEmail.trim().toLowerCase())
    }
    if (state.postRegLoginVerify && loginVisible) {
      if (/^secret:(?:reg|login)\.(username|password)$/i.test(nextAction.valueRef)) {
        return nextAction
      }
      const activeOrUserMatch = nextAction.valueRef.match(
        /^secret:(?:active|user)\.(username|password)$/i
      )
      if (activeOrUserMatch) {
        return {
          type: 'fill',
          agentId: nextAction.agentId,
          valueRef: `secret:login.${activeOrUserMatch[1].toLowerCase()}`,
        }
      }
    }
    const savedSecretOnLoginMatch = nextAction.valueRef.match(
      /^secret:(?:login|user)\.(username|password)$/i
    )
    if (
      loginVisible &&
      savedSecretOnLoginMatch &&
      ((opts.availableCredentials ?? []).length === 0 || state.userSelectedCredentials)
    ) {
      const suffix = savedSecretOnLoginMatch[1].toLowerCase()
      return {
        type: 'fill',
        agentId: nextAction.agentId,
        valueRef: `secret:active.${suffix}`,
      }
    }
  }

  if (nextAction.value !== undefined && !nextAction.valueRef && targetEl) {
    if (
      loginVisible &&
      (state.loginState === 'attempting' ||
        state.userSelectedCredentials ||
        ((opts.availableCredentials ?? []).length === 0 && state.loginState !== 'verified'))
    ) {
      const fieldName = targetEl.name || ''
      const isPwdField = isPasswordInputElement(targetEl)
      const isPhoneOnly = isPhoneOnlyInputElement(targetEl)
      // Only treat a phone-only textbox as the login identifier if the active login label is numeric (not an email)
      const loginIdIsNumeric =
        Boolean(state.activeLoginLabel) && !/[@a-zA-Z]/.test(state.activeLoginLabel)
      const isUserField =
        !isPwdField &&
        (targetEl.widget === 'email' ||
          (targetEl.role === 'textbox' &&
            (/\b(email|e-mail|user\s*name|login|account)\b/i.test(fieldName) ||
              (isPhoneOnly && loginIdIsNumeric))))
      if (isPwdField) {
        return {
          type: 'fill',
          agentId: nextAction.agentId,
          valueRef: state.postRegLoginVerify ? 'secret:login.password' : 'secret:active.password',
        }
      }
      if (
        isUserField &&
        (!state.activeLoginLabel ||
          nextAction.value.trim().toLowerCase() !== state.activeLoginLabel.trim().toLowerCase())
      ) {
        return {
          type: 'fill',
          agentId: nextAction.agentId,
          valueRef: state.postRegLoginVerify ? 'secret:login.username' : 'secret:active.username',
        }
      }
    }

    const isPairedRegPasswordStep =
      !loginVisible &&
      !state.postRegLoginVerify &&
      !isChangePasswordFormVisible(obs) &&
      obs.elements.filter((e) => e.state?.enabled !== false && isPasswordInputElement(e)).length >= 2

    if (
      (regVisible || (isPairedRegPasswordStep && state.regState === 'dummy')) &&
      (state.regState === 'provided' ||
        state.regState === 'dummy' ||
        (state.regState === 'unknown' && Boolean(opts.hooks.onCredentialNeeded)))
    ) {
      const fieldName = targetEl.name || ''
      if (isPasswordInputElement(targetEl)) {
        fitSyntheticRegPasswordToObs(opts, state, obs)
        return { type: 'fill', agentId: nextAction.agentId, valueRef: 'secret:reg.password' }
      }
      if (regVisible && (targetEl.widget === 'email' || /\b(e-?mail)\b/i.test(fieldName))) {
        const candidateEmail = nextAction.value.trim()
        const currentRegNorm = (state.activeRegEmail || state.regCapture.email || '')
          .trim()
          .toLowerCase()
        const isFreshEmail =
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail) &&
          candidateEmail.toLowerCase() !== currentRegNorm &&
          !state.rejectedRegEmails.has(candidateEmail.toLowerCase())
        const shouldAllowPlaintextOverride =
          state.regState === 'dummy' ||
          (currentRegNorm !== '' && state.rejectedRegEmails.has(currentRegNorm)) ||
          (state.attemptedRegSubmit &&
            Boolean(detectDuplicateRegistrationEmailError(obs)) &&
            (currentRegNorm === '' || state.triedRegEmails.has(currentRegNorm)))
        if (isFreshEmail && shouldAllowPlaintextOverride) {
          state.activeRegEmail = candidateEmail
          state.regCapture.email = candidateEmail
          opts.vault.set('reg.username', candidateEmail)
          state.triedRegEmails.add(candidateEmail.toLowerCase())
          return nextAction
        }
        if (state.regState === 'provided' || state.regState === 'unknown') {
          if (currentRegNorm) {
            state.triedRegEmails.add(currentRegNorm)
          }
          return { type: 'fill', agentId: nextAction.agentId, valueRef: 'secret:reg.username' }
        }
      }
    }

    // Headless fallback: when an unprompted literal registration password exceeds paired maxLength, seed a fitted synthetic secret
    if (
      (regVisible || isPairedRegPasswordStep) &&
      !state.postRegLoginVerify &&
      state.regState === 'unknown' &&
      !opts.hooks.onCredentialNeeded &&
      isPasswordInputElement(targetEl)
    ) {
      const effectiveMaxLen = getEffectivePasswordMaxLength(obs)
      if (
        effectiveMaxLen !== null &&
        effectiveMaxLen >= MIN_SYNTHETIC_PASSWORD_LEN &&
        nextAction.value.length > effectiveMaxLen
      ) {
        const fittedPwd = buildSyntheticRegistrationPassword(effectiveMaxLen)
        state.regState = 'dummy'
        state.usedDummyRegistration = true
        state.isSyntheticRegPassword = true
        state.regCapture.password = fittedPwd
        state.regCapture.sawRegRoute = true
        opts.vault.set('reg.password', fittedPwd)
        return { type: 'fill', agentId: nextAction.agentId, valueRef: 'secret:reg.password' }
      }
    }

    if (state.otpState === 'ready' && isOtpPromptVisible(obs).visible) {
      const isOtpTarget =
        targetEl.widget === 'otp_group' ||
        /\b(otp|code|pin|verif)/i.test(targetEl.name || '') ||
        (targetEl.role === 'textbox' &&
          targetEl.widget !== 'email' &&
          targetEl.widget !== 'password')
      if (isOtpTarget) {
        return { type: 'fill', agentId: nextAction.agentId, valueRef: 'secret:otp.code' }
      }
    }
  }

  return nextAction
}

/** Ensures any `secret:*` `valueRef` referenced by a `fill` action exists in the vault, prompting if missing. */
export async function ensureActiveSecretReadyForAction(
  opts: AuthControllerOptions,
  state: AuthControllerState,
  callbacks: {
    promptForRegistrationCreds: (
      page: Page,
      pendingNotes: string[],
      obs?: Observation
    ) => Promise<'provided' | 'dummy' | 'run_cancelled'>
    promptForLoginCreds: (
      page: Page,
      pendingNotes: string[],
      customReason?: string,
      obs?: Observation
    ) => Promise<'ready' | 'cancelled' | 'run_cancelled'>
  },
  page: Page,
  action: AgentAction,
  pendingNotes: string[],
  obs?: Observation
): Promise<{ ok: boolean; cancelledRun?: boolean; blockedReason?: string }> {
  if (action.type !== 'fill' || typeof action.valueRef !== 'string') {
    return { ok: true }
  }

  const regSecretMatch = action.valueRef.match(/^secret:(reg\.(?:username|password))$/i)
  if (regSecretMatch) {
    const regKey = regSecretMatch[1].toLowerCase()
    if (hasVaultSecret(opts.vault, regKey)) {
      if (regKey === 'reg.password') {
        await fitSyntheticRegPasswordToPage(opts, state, page, obs)
      }
      return { ok: true }
    }
    if (
      (state.regState === 'unknown' || (state.regState === 'provided' && regKey === 'reg.password')) &&
      opts.hooks.onCredentialNeeded
    ) {
      const outcome = await callbacks.promptForRegistrationCreds(page, pendingNotes, obs)
      if (outcome === 'run_cancelled') {
        return { ok: false, cancelledRun: true }
      }
      if ((outcome === 'provided' || outcome === 'dummy') && hasVaultSecret(opts.vault, regKey)) {
        if (regKey === 'reg.password') {
          await fitSyntheticRegPasswordToPage(opts, state, page, obs)
        }
        return { ok: true }
      }
      return {
        ok: false,
        blockedReason:
          'User skipped custom registration credentials — fill unique dummy email/password instead of secret:reg.*',
      }
    }
    if (state.regState === 'dummy') {
      pendingNotes.push(
        'User skipped custom registration credentials. Fill a unique dummy email and password using plaintext value instead of secret:reg.*.'
      )
    }
    return { ok: false, blockedReason: `Missing vault secret "${action.valueRef}"` }
  }

  const loginSecretMatch = action.valueRef.match(
    /^secret:((?:active|login|user)\.(?:username|password))$/i
  )
  if (!loginSecretMatch) return { ok: true }

  const fullKey = loginSecretMatch[1].toLowerCase()
  const prefix = fullKey.split('.')[0]

  if (
    state.postRegLoginVerify &&
    (prefix === 'login' || prefix === 'active') &&
    (!state.lastObsIsRegistration || state.lastObsIsLogin) &&
    hasVaultSecret(opts.vault, fullKey)
  ) {
    return { ok: true }
  }

  if (state.lastObsIsRegistration) {
    if (
      (state.regState === 'unknown' ||
        (state.regState === 'provided' &&
          fullKey.endsWith('.password') &&
          !hasVaultSecret(opts.vault, 'reg.password'))) &&
      opts.hooks.onCredentialNeeded
    ) {
      const outcome = await callbacks.promptForRegistrationCreds(page, pendingNotes, obs)
      if (outcome === 'run_cancelled') {
        return { ok: false, cancelledRun: true }
      }
    } else {
      pendingNotes.push(
        'Do not fill saved login credentials on registration forms; use registration credentials.'
      )
    }
    return {
      ok: false,
      blockedReason:
        'Do not use saved login credentials on registration forms; use registration credentials.',
    }
  }

  if (prefix === 'login' || prefix === 'user') {
    if ((opts.availableCredentials ?? []).length > 0 && hasVaultSecret(opts.vault, fullKey)) {
      return { ok: true }
    }
  } else if (hasVaultSecret(opts.vault, fullKey)) {
    return { ok: true }
  }

  if (state.loginState === 'unknown' && opts.hooks.onCredentialNeeded) {
    const outcome = await callbacks.promptForLoginCreds(
      page,
      pendingNotes,
      'Select a saved account or enter login credentials to continue.',
      obs
    )
    if (outcome === 'run_cancelled') {
      return { ok: false, cancelledRun: true }
    }
    if (outcome !== 'ready') {
      return { ok: false, blockedReason: 'Login credentials cancelled or timed out' }
    }
    return { ok: true }
  }

  pendingNotes.push(
    'Login credentials are not available in vault. Do not invent fake credentials; mark login-dependent checklist items as blocked.'
  )
  return { ok: false, blockedReason: `Missing vault secret "${action.valueRef}"` }
}
