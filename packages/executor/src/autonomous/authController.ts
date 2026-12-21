// Stateful auth lifecycle orchestrator for login, OTP, registration, and post-step verification.
// Edit this file when changing AuthController state transitions; see ./auth/* for detectors and helpers.
import type { Page } from 'playwright'
import type { AgentAction } from '@testing-agent/shared'
import type { RunMemory } from '@testing-agent/ai'
import type { Observation } from './observe'
import type { VerifyOutcome } from './verify'
import {
  EXPLICIT_LOGIN_ROUTE_RE,
  EXPLICIT_REG_ROUTE_RE,
  detectDuplicateRegistrationEmailError,
  detectRegistrationCredentialError,
  detectRequestedLoginFields,
  detectRequiredCredentialFields,
  extractLoginFailureError,
  extractOtpFailureError,
  extractPostRegLoginFailureError,
  extractVisibleFieldValidationError,
  hasVisiblePasswordInput,
  isFormFieldValidationError,
  isLoginPromptVisible,
  isOtpPromptVisible,
  isPhoneOnlyInputElement,
  isRegistrationPromptVisible,
  isSignupOrRegistrationFormActive,
  isStaticAuthSwitchPrompt,
  looksLikeFormDump,
  type PasswordRejectionContext,
} from './auth/detectors'
import {
  captureRegistrationFillFlow,
  handleRegistrationCredentialErrorFlow,
  maybeEmitCapturedRegistrationFlow,
  nextUniqueDummyEmail,
  promptForRegistrationCredsFlow,
} from './auth/registration'
import {
  attemptAutoLoginOnce,
  ensureActiveSecretReadyForAction,
  fitSyntheticRegPasswordToPage,
  hasVaultSecret,
  promptForLoginCredsFlow,
  promptForOtpCodeFlow,
  rewriteAuthFillAction,
} from './auth/session'
import {
  createInitialAuthState,
  isSyntheticRegistrationPassword,
  isVerifiedAuthenticatedState,
  type AuthControllerOptions,
  type AuthControllerState,
  type AuthState,
  type OtpState,
  type RegCaptureState,
  type RegState,
  type RegistrationErrorOutcome,
} from './auth/types'

// --- Re-exports (Backwards-Compatible Surface) ---

export type { AuthControllerOptions, AuthPromptHooks, AuthState } from './auth/types'
export type { PasswordRejectionContext } from './auth/detectors'
export {
  DUPLICATE_EMAIL_ERROR_RE,
  INVALID_EMAIL_ERROR_RE,
  PASSWORD_POLICY_ERROR_RE,
  detectDuplicateRegistrationEmailError,
  detectRegistrationCredentialError,
  detectRequestedLoginFields,
  detectRequiredCredentialFields,
  extractVisibleFieldValidationError,
  formatSiteError,
  generateDummyRegEmail,
  hasVisibleLogoutControl,
  hasVisiblePasswordInput,
  inferRegistrationRoleName,
  isChangePasswordFormVisible,
  isFormFieldValidationError,
  isLoginPromptVisible,
  isOtpPromptVisible,
  isPasswordInputElement,
  isPasswordPolicyRejection,
  isPhoneOnlyInputElement,
  isRegistrationPromptVisible,
  isSignupOrRegistrationFormActive,
  isStaticAuthSwitchPrompt,
  looksLikeFormDump,
} from './auth/detectors'
export { attemptAutoLoginOnce } from './auth/session'
export {
  buildSyntheticRegistrationPassword,
  deriveCompliantPassword,
  fitSyntheticPasswordToMaxLength,
  getEffectivePasswordMaxLength,
} from './auth/passwordFit'

// --- AuthController State Machine ---

/** Stateful controller orchestrating login, registration, post-reg login verification, and OTP challenge workflows. */
export class AuthController {
  private readonly state: AuthControllerState
  readonly regCapture: RegCaptureState

  constructor(private readonly opts: AuthControllerOptions) {
    this.state = createInitialAuthState(opts.goal)
    this.regCapture = this.state.regCapture
  }

  get loginState(): AuthState {
    return this.state.loginState
  }

  set loginState(value: AuthState) {
    this.state.loginState = value
  }

  get regState(): RegState {
    return this.state.regState
  }

  set regState(value: RegState) {
    this.state.regState = value
  }

  get otpState(): OtpState {
    return this.state.otpState
  }

  set otpState(value: OtpState) {
    this.state.otpState = value
  }

  /** Returns true when a registration form submission/progression action has been attempted. */
  get attemptedRegSubmit(): boolean {
    return this.state.attemptedRegSubmit
  }

  /** Read-only set of registration emails already tried during this run. */
  get triedRegEmails(): ReadonlySet<string> {
    return this.state.triedRegEmails
  }

  /** Marks that a registration form submission/progression action has been attempted in this run. */
  markRegistrationSubmitAttempted(): void {
    this.state.attemptedRegSubmit = true
  }

  /** Marks the session as logged out mid-run and resets `loginState` to `'unknown'`. */
  markLoggedOut(): void {
    this.state.loggedOutInRun = true
    this.state.loginState = 'unknown'
  }

  /** Returns true when authenticated with real/saved credentials (not logged out or dummy registration). */
  get isVerifiedAuthenticated(): boolean {
    return isVerifiedAuthenticatedState(this.state)
  }

  /** Returns true while verifying a newly registered account via a follow-up login check. */
  get isPostRegLoginVerify(): boolean {
    return this.state.postRegLoginVerify
  }

  /** Returns true when the active registration password is auto-generated/dummy rather than user-provided. */
  get isSyntheticRegPassword(): boolean {
    return !this.state.postRegLoginVerify && isSyntheticRegistrationPassword(this.state)
  }

  /** Copies registration credentials into `login.*` and `active.*` vault keys and enters post-reg login verification mode. */
  enablePostRegLoginVerification(): void {
    const regUser = (
      (hasVaultSecret(this.opts.vault, 'reg.username')
        ? this.opts.vault.resolve('{{secret:reg.username}}')
        : '') ||
      this.regCapture.email ||
      this.state.activeRegEmail ||
      this.regCapture.username ||
      ''
    ).trim()
    const regPass =
      (hasVaultSecret(this.opts.vault, 'reg.password')
        ? this.opts.vault.resolve('{{secret:reg.password}}')
        : '') ||
      this.regCapture.password ||
      ''
    if (regUser) {
      this.opts.vault.set('login.username', regUser)
      this.opts.vault.set('active.username', regUser)
      this.opts.vault.set('reg.username', regUser)
      this.state.activeLoginLabel = regUser
    }
    if (regPass) {
      this.opts.vault.set('login.password', regPass)
      this.opts.vault.set('active.password', regPass)
      this.opts.vault.set('reg.password', regPass)
    }
    this.state.postRegLoginVerify = true
    this.state.loginState = 'attempting'
    this.state.userSelectedCredentials = true
    this.state.lastLoginFailureReason = ''
  }

  /** Exits post-registration login verification mode once account creation is resolved. */
  completePostRegLoginVerification(): void {
    this.state.postRegLoginVerify = false
  }

  /** Syncs controller state when a pre-warmed `preparedSession` already attempted or completed auto-login. */
  syncPreparedAutoLogin(autoLoggedIn: boolean, hadAutoAuth: boolean): void {
    this.state.autoLoginAttempted = hadAutoAuth || autoLoggedIn
    if (autoLoggedIn) {
      this.state.loginState = 'verified'
    }
  }

  /** Runs `attemptAutoLoginOnce` on startup if not yet attempted and no user credentials were selected. */
  async runInitialAutoLogin(page: Page): Promise<boolean> {
    if (
      this.state.autoLoginAttempted ||
      this.state.userSelectedCredentials ||
      !this.opts.autoAuth
    ) {
      return false
    }
    this.state.autoLoginAttempted = true
    const res = await attemptAutoLoginOnce(page, this.opts.autoAuth)
    if (res.loggedIn) {
      this.state.loginState = 'verified'
      return true
    }
    // Failed auto-login falls through cleanly to interactive credential prompt
    this.state.loginState = 'unknown'
    return false
  }

  // --- Registration & Error Delegation ---

  /** Prompts the user for custom registration credentials (or dummy fallback) while pausing the run budget. */
  async promptForRegistrationCreds(
    page: Page,
    pendingNotes: string[],
    customReason?: string,
    obs?: Observation
  ): Promise<'provided' | 'dummy' | 'run_cancelled'> {
    return promptForRegistrationCredsFlow(this.opts, this.state, page, pendingNotes, customReason, obs)
  }

  /** Delegates to `detectDuplicateRegistrationEmailError` to surface duplicate/invalid email errors. */
  detectDuplicateRegistrationEmail(obs: Observation, siteErrors?: string[]): string | null {
    return detectDuplicateRegistrationEmailError(obs, siteErrors)
  }

  /** Delegates to `detectRegistrationCredentialError` to classify registration email vs. password errors. */
  detectRegistrationCredentialError(
    obs: Observation,
    siteErrors?: string[],
    context?: Partial<PasswordRejectionContext>
  ): { field: 'email' | 'password'; error: string } | null {
    return detectRegistrationCredentialError(obs, siteErrors, context)
  }

  /** Delegates to `extractVisibleFieldValidationError` to extract visible validation messages. */
  extractVisibleFieldValidationError(obs: Observation, siteErrors?: string[]): string | null {
    return extractVisibleFieldValidationError(obs, siteErrors)
  }

  /** Handles registration password-policy or duplicate-email errors by re-prompting or rotating dummy vault values. */
  async handleRegistrationCredentialError(
    obs: Observation,
    siteErrors?: string[],
    page?: Page,
    context?: Partial<PasswordRejectionContext>
  ): Promise<RegistrationErrorOutcome> {
    return handleRegistrationCredentialErrorFlow(this.opts, this.state, obs, siteErrors, page, {
      attemptedRegSubmit: this.state.attemptedRegSubmit,
      ...context,
    })
  }

  /** Backward-compatible wrapper delegating duplicate email recovery to `handleRegistrationCredentialError`. */
  async handleDuplicateRegistrationEmail(
    obs: Observation,
    siteErrors?: string[],
    page?: Page
  ): Promise<{
    handled: boolean
    cancelledRun?: boolean
    formattedError?: string
    newEmail?: string
    note?: string
  }> {
    return this.handleRegistrationCredentialError(obs, siteErrors, page)
  }

  // --- Login & OTP Prompts ---

  /** Prompts the user to pick a saved account or enter login credentials (supporting split email -> password flows). */
  async promptForLoginCreds(
    page: Page,
    pendingNotes: string[],
    customReason?: string,
    obs?: Observation
  ): Promise<'ready' | 'cancelled' | 'run_cancelled'> {
    return promptForLoginCredsFlow(this.opts, this.state, page, pendingNotes, customReason, obs)
  }

  /** Prompts the user for an OTP / verification code while pausing the run budget. */
  async promptForOtpCode(
    page: Page,
    curObs: Observation,
    pendingNotes: string[],
    toolOpts?: { length?: number; hint?: string; reason?: string }
  ): Promise<'ready' | 'cancelled' | 'run_cancelled'> {
    return promptForOtpCodeFlow(this.opts, this.state, page, curObs, pendingNotes, toolOpts)
  }

  // --- Turn Observation & Tool Handlers ---

  /** Inspects the live observation before `decideStep` to handle session loss, registration, login, and OTP prompts. */
  async handlePassiveObservation(
    page: Page,
    obs: Observation,
    pendingNotes: string[]
  ): Promise<'ok' | 'cancelled' | 'auth_lost'> {
    const regVisible = isRegistrationPromptVisible(obs)
    const loginVisible = !regVisible && isLoginPromptVisible(obs)
    this.state.lastObsIsRegistration = regVisible
    this.state.lastObsIsLogin = loginVisible
    const signupActive = isSignupOrRegistrationFormActive(obs)
    const hasEstablishedSession =
      this.isVerifiedAuthenticated || this.state.hasCompletedLiveLogin

    // Handle mid-run session expiry without overriding user-selected credentials or signup forms
    if (this.state.loginState === 'verified' && loginVisible && !signupActive) {
      if (this.state.loginCredRetries >= 2 && hasEstablishedSession) {
        this.state.loginState = 'failed'
        return 'auth_lost'
      }
      const hasVaultActive =
        hasVaultSecret(this.opts.vault, 'active.username') &&
        hasVaultSecret(this.opts.vault, 'active.password')
      if (this.state.hasCompletedLiveLogin && this.state.liveAutoReloginCount < 1 && hasVaultActive) {
        this.state.loginState = 'attempting'
        pendingNotes.push(
          `Session expired mid-run. Re-authenticate using existing LOGIN CREDENTIALS READY (account: ${this.state.activeLoginLabel}) with valueRef "secret:active.username" and "secret:active.password".`
        )
      } else {
        this.state.loginState = 'unknown'
      }
    }

    if (!this.state.postRegLoginVerify) {
      if (
        this.state.regState === 'unknown' &&
        this.opts.hooks.onCredentialNeeded &&
        regVisible &&
        (!this.isVerifiedAuthenticated || EXPLICIT_REG_ROUTE_RE.test(obs.pathname || ''))
      ) {
        const outcome = await this.promptForRegistrationCreds(page, pendingNotes, undefined, obs)
        if (outcome === 'run_cancelled') return 'cancelled'
      } else if (this.state.regState === 'provided' && regVisible) {
        if (
          hasVisiblePasswordInput(obs) &&
          !hasVaultSecret(this.opts.vault, 'reg.password') &&
          this.opts.hooks.onCredentialNeeded
        ) {
          const outcome = await this.promptForRegistrationCreds(
            page,
            pendingNotes,
            'Enter a password to continue registration.',
            obs
          )
          if (outcome === 'run_cancelled') return 'cancelled'
        } else {
          const hasRegPassword = hasVaultSecret(this.opts.vault, 'reg.password')
          pendingNotes.push(
            hasRegPassword || hasVisiblePasswordInput(obs)
              ? `REGISTRATION CREDENTIALS READY (email: ${this.state.activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
              : `REGISTRATION CREDENTIALS READY (email: ${this.state.activeRegEmail}). Use valueRef "secret:reg.username" for the email/username field.`
          )
        }
      } else if (this.state.regState === 'dummy' && regVisible) {
        await fitSyntheticRegPasswordToPage(this.opts, this.state, page, obs)
      }
    }

    const waitingForRegistrationFirst =
      this.state.hasRegistrationGoal &&
      this.state.regState !== 'completed' &&
      !this.state.postRegLoginVerify
    const reqLoginFields = loginVisible ? detectRequiredCredentialFields(obs) : []
    if (
      !this.state.postRegLoginVerify &&
      loginVisible &&
      this.state.loginState === 'unknown' &&
      !waitingForRegistrationFirst &&
      this.state.loginCredRetries === 0 &&
      this.opts.autoAuth?.username &&
      this.opts.autoAuth?.password &&
      (this.opts.availableCredentials ?? []).length <= 1
    ) {
      this.opts.vault.set('active.username', this.opts.autoAuth.username)
      this.opts.vault.set('active.password', this.opts.autoAuth.password)
      this.state.loginState = 'attempting'
      this.state.userSelectedCredentials = true
      this.state.awaitingSplitPassword = false
      this.state.activeLoginLabel = this.opts.autoAuth.username
    }

    if (this.state.postRegLoginVerify && loginVisible) {
      pendingNotes.push(
        `POST-REGISTRATION LOGIN VERIFICATION READY (account: ${this.state.activeLoginLabel}). Fill email/username with valueRef "secret:login.username" (or "secret:reg.username") and password with valueRef "secret:login.password" (or "secret:reg.password"), then click Log In / Sign In.`
      )
    } else if (
      this.state.awaitingSplitPassword &&
      loginVisible &&
      reqLoginFields.includes('password') &&
      !hasVaultSecret(this.opts.vault, 'active.password') &&
      this.opts.hooks.onCredentialNeeded
    ) {
      const outcome = await this.promptForLoginCreds(
        page,
        pendingNotes,
        'Enter your password to sign in.',
        obs
      )
      if (outcome === 'run_cancelled') return 'cancelled'
    } else if (
      this.state.loginState === 'unknown' &&
      !waitingForRegistrationFirst &&
      this.opts.hooks.onCredentialNeeded &&
      loginVisible &&
      (!this.isVerifiedAuthenticated || EXPLICIT_LOGIN_ROUTE_RE.test(obs.pathname || ''))
    ) {
      const outcome = await this.promptForLoginCreds(page, pendingNotes, undefined, obs)
      if (outcome === 'run_cancelled') return 'cancelled'
    } else if (
      (this.state.loginState === 'attempting' || this.state.loginState === 'unknown') &&
      this.state.userSelectedCredentials &&
      loginVisible
    ) {
      if (
        this.state.awaitingSplitPassword &&
        !hasVaultSecret(this.opts.vault, 'active.password')
      ) {
        pendingNotes.push(
          `LOGIN EMAIL READY (account: ${this.state.activeLoginLabel}). Use valueRef "secret:active.username" for the email/username field and click Continue/Next.`
        )
      } else {
        pendingNotes.push(
          `LOGIN CREDENTIALS READY (account: ${this.state.activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
        )
      }
    }

    // Reset OTP retry state once the page leaves the route/dialog where the previous OTP prompt occurred
    const currentOtpKey = `${obs.pathname}|${obs.dialogs[0]?.title || 'main'}`
    if (
      this.state.otpPromptKey &&
      currentOtpKey !== this.state.otpPromptKey &&
      this.state.otpState !== 'idle'
    ) {
      this.state.otpState = 'idle'
      this.state.otpPromptKey = ''
      this.state.otpRetries = 0
      this.state.lastOtpFailureReason = ''
    }
    const otpCheck = isOtpPromptVisible(obs)
    if (this.state.otpState === 'idle' && this.opts.hooks.onOtpNeeded && otpCheck.visible) {
      const outcome = await this.promptForOtpCode(page, obs, pendingNotes)
      if (outcome === 'run_cancelled') return 'cancelled'
    } else if (this.state.otpState === 'ready' && otpCheck.visible) {
      pendingNotes.push(
        'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
      )
    }

    return 'ok'
  }

  /** Handles an explicit LLM `{ type: 'request_credentials' }` tool call for login or registration. */
  async handleToolRequestCredentials(
    page: Page,
    purpose: 'login' | 'registration',
    reason: string | undefined,
    pendingNotes: string[],
    obs?: Observation
  ): Promise<{ ok: boolean; summary: string; cancelledRun?: boolean; blockedReason?: string }> {
    if (purpose === 'registration') {
      if (this.state.regState === 'unknown') {
        const outcome = await this.promptForRegistrationCreds(page, pendingNotes, reason, obs)
        if (outcome === 'run_cancelled') {
          return { ok: false, summary: 'Cancelled', cancelledRun: true }
        }
      } else {
        if (this.state.regState === 'dummy') {
          await fitSyntheticRegPasswordToPage(this.opts, this.state, page, obs)
        }
        const hasRegPwd =
          hasVaultSecret(this.opts.vault, 'reg.password') || Boolean(obs && hasVisiblePasswordInput(obs))
        pendingNotes.push(
          this.state.regState === 'provided'
            ? hasRegPwd
              ? `REGISTRATION CREDENTIALS READY (email: ${this.state.activeRegEmail}). Use valueRef "secret:reg.username" for email and valueRef "secret:reg.password" for password & confirm-password fields.`
              : `REGISTRATION CREDENTIALS READY (email: ${this.state.activeRegEmail}). Use valueRef "secret:reg.username" for the email/username field.`
            : `User skipped custom registration credentials. Proceed with unique dummy email "${this.state.activeRegEmail || nextUniqueDummyEmail(this.state.rejectedRegEmails)}" (or valueRef "secret:reg.username") and use valueRef "secret:reg.password" for password & confirm-password fields.`
        )
      }
      return {
        ok: true,
        summary:
          this.state.regState === 'provided'
            ? `Registration credentials provided (${this.state.activeRegEmail || 'custom'})`
            : 'Registration credentials skipped (use dummy details)',
      }
    }

    if (this.state.postRegLoginVerify) {
      pendingNotes.push(
        `POST-REGISTRATION LOGIN VERIFICATION READY (account: ${this.state.activeLoginLabel}). Fill email/username with valueRef "secret:login.username" (or "secret:reg.username") and password with valueRef "secret:login.password" (or "secret:reg.password"), then click Log In / Sign In.`
      )
      return {
        ok: true,
        summary: `Login verification credentials ready (${this.state.activeLoginLabel || 'registered'})`,
      }
    }

    if (this.state.loginState === 'unknown') {
      const outcome = await this.promptForLoginCreds(page, pendingNotes, reason, obs)
      if (outcome === 'run_cancelled') {
        return { ok: false, summary: 'Cancelled', cancelledRun: true }
      }
    } else if (this.state.loginState === 'attempting' || this.state.userSelectedCredentials) {
      pendingNotes.push(
        `LOGIN CREDENTIALS READY (account: ${this.state.activeLoginLabel}). Use valueRef "secret:active.username" for email/username and valueRef "secret:active.password" for password.`
      )
    }

    if (this.state.loginState === 'attempting' || this.state.loginState === 'verified') {
      return {
        ok: true,
        summary: `Login credentials ready (${this.state.activeLoginLabel || 'selected'})`,
      }
    }
    return {
      ok: false,
      summary: 'Login credentials cancelled or timed out',
      blockedReason: 'Login credentials cancelled or timed out',
    }
  }

  /** Handles an explicit LLM `{ type: 'request_otp' }` tool call. */
  async handleToolRequestOtp(
    page: Page,
    obs: Observation,
    toolOpts: { length?: number; hint?: string; reason?: string },
    pendingNotes: string[]
  ): Promise<{ ok: boolean; summary: string; cancelledRun?: boolean; blockedReason?: string }> {
    if (this.state.otpState === 'idle') {
      const outcome = await this.promptForOtpCode(page, obs, pendingNotes, toolOpts)
      if (outcome === 'run_cancelled') {
        return { ok: false, summary: 'Cancelled', cancelledRun: true }
      }
    } else if (this.state.otpState === 'ready') {
      pendingNotes.push(
        'OTP CODE READY. Fill the verification code / OTP input using valueRef "secret:otp.code" and click Verify / Continue / Submit.'
      )
    }

    if (this.state.otpState === 'ready') {
      return { ok: true, summary: 'OTP code ready (secret:otp.code)' }
    }
    return {
      ok: false,
      summary: 'OTP cancelled or timed out',
      blockedReason: 'OTP cancelled or timed out',
    }
  }

  // --- Action Rewriting & Capture Delegation ---

  /** Rewrites `fill` actions on login, registration, and OTP fields to bind securely to vault `valueRef` secrets. */
  rewriteFillAction(
    obs: Observation,
    action: AgentAction,
    targetEl?: Observation['elements'][number]
  ): AgentAction {
    return rewriteAuthFillAction(this.opts, this.state, obs, action, targetEl)
  }

  /** Ensures any `secret:*` `valueRef` referenced by a `fill` action exists in the vault, prompting if missing. */
  async ensureActiveSecretReady(
    page: Page,
    action: AgentAction,
    pendingNotes: string[],
    obs?: Observation
  ): Promise<{ ok: boolean; cancelledRun?: boolean; blockedReason?: string }> {
    return ensureActiveSecretReadyForAction(
      this.opts,
      this.state,
      {
        promptForRegistrationCreds: (p, notes, curObs) =>
          this.promptForRegistrationCreds(p, notes, undefined, curObs),
        promptForLoginCreds: (p, notes, reason, curObs) =>
          this.promptForLoginCreds(p, notes, reason, curObs),
      },
      page,
      action,
      pendingNotes,
      obs
    )
  }

  /** Captures plaintext email/username/password filled on registration screens so custom accounts can be saved on success. */
  captureRegistrationFill(
    obs: Observation,
    action: AgentAction,
    targetEl?: Observation['elements'][number]
  ): void {
    captureRegistrationFillFlow(this.opts, this.state, obs, action, targetEl)
  }

  /** Emits `onRegistrationCredentialsCaptured` once a custom registration succeeds and caches credentials in `active.*`. */
  async maybeEmitCapturedRegistration(
    memory: RunMemory,
    sourceUrl: string,
    pageTitle: string
  ): Promise<void> {
    await maybeEmitCapturedRegistrationFlow(this.opts, this.state, memory, sourceUrl, pageTitle)
  }

  // --- Post-Step Verification ---

  /** Evaluates post-step login and OTP transitions, crediting verified logins or returning `'auth_lost'` after repeated failures. */
  async evaluatePostAction(
    obs: Observation,
    post: Observation,
    stepId: string,
    verify: VerifyOutcome,
    flags: { attemptedLoginClickInTurn: boolean; attemptedOtpSubmitInTurn: boolean },
    memory: RunMemory,
    pendingNotes: string[],
    siteErrors?: string[]
  ): Promise<'ok' | 'auth_lost'> {
    if (flags.attemptedLoginClickInTurn) {
      if (
        !isLoginPromptVisible(post) &&
        !isOtpPromptVisible(post).visible &&
        (verify.verdict === 'met' || post.pathname !== obs.pathname)
      ) {
        const wasAlreadyVerified = this.isVerifiedAuthenticated
        memory.creditLoginStep(stepId)
        this.state.loginState = 'verified'
        this.state.awaitingSplitPassword = false
        this.state.loggedOutInRun = false
        if (this.state.userSelectedCredentials) {
          this.state.hasCompletedLiveLogin = true
        }
        if (!wasAlreadyVerified) {
          await this.opts.hooks.onLoginVerified?.()
        }
      } else if (this.state.postRegLoginVerify) {
        if (verify.verdict !== 'met') {
          const failureMsg = extractPostRegLoginFailureError(post, siteErrors)
          if (failureMsg) {
            pendingNotes.push(
              `Post-registration login verification failed — Website error: "${failureMsg}". Account creation was NOT confirmed; report registration failed with this website error.`
            )
          }
        }
      } else if (this.state.loginState === 'attempting' || this.state.userSelectedCredentials) {
        const postSignupActive =
          isSignupOrRegistrationFormActive(post) || isSignupOrRegistrationFormActive(obs)
        const hasEstablishedSession =
          this.isVerifiedAuthenticated || this.state.hasCompletedLiveLogin
        if (postSignupActive && !hasEstablishedSession) {
          const valErr = extractVisibleFieldValidationError(post, siteErrors)
          if (valErr && !pendingNotes.some((n) => n.includes(valErr))) {
            pendingNotes.push(
              `Signup form validation feedback: "${valErr}". Stay on the signup form, fix the invalid field(s) in place, and resubmit.`
            )
          }
        } else {
          if (this.state.hasCompletedLiveLogin) {
            this.state.liveAutoReloginCount++
          }
          const failureMsg = extractLoginFailureError(post, verify.detail, siteErrors)
          if (failureMsg && !isFormFieldValidationError(failureMsg)) {
            this.state.loginCredRetries++
            this.state.lastLoginFailureReason = failureMsg
            if (this.state.loginCredRetries < 2) {
              this.state.loginState = 'unknown'
              pendingNotes.push(
                `Login failed — Website error: "${this.state.lastLoginFailureReason}". Re-prompting the user for valid login credentials on the next turn.`
              )
            } else {
              this.state.loginState = 'failed'
              return 'auth_lost'
            }
          }
        }
      }
    }

    if (
      flags.attemptedOtpSubmitInTurn &&
      this.state.otpState === 'ready' &&
      isOtpPromptVisible(post).visible &&
      this.state.otpRetries < 2
    ) {
      const otpErrMsg = extractOtpFailureError(post, siteErrors)
      if (otpErrMsg) {
        this.state.otpRetries++
        this.state.otpState = 'idle'
        this.state.lastOtpFailureReason = otpErrMsg
        pendingNotes.push(
          `OTP verification failed — Website error: "${this.state.lastOtpFailureReason}". Re-prompting the user for a fresh verification code on the next turn.`
        )
      }
    } else if (
      flags.attemptedOtpSubmitInTurn &&
      !isOtpPromptVisible(post).visible &&
      !isLoginPromptVisible(post) &&
      (verify.verdict === 'met' || post.pathname !== obs.pathname)
    ) {
      memory.creditLoginStep(stepId)
      this.state.loginState = 'verified'
      this.state.loggedOutInRun = false
      if (this.state.userSelectedCredentials) {
        this.state.hasCompletedLiveLogin = true
      }
      await this.opts.hooks.onLoginVerified?.()
    }

    return 'ok'
  }
}
