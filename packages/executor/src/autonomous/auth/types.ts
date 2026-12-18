// Shared auth lifecycle types, controller state container, and predicate helpers.
// Edit this file when changing AuthController options, prompt hooks, or internal state fields.
import type { CredentialPrompt, OtpPrompt, SavedCredentialOption } from '@testing-agent/shared'
import type { RunOptions, SecretVault } from '../../index'
import type { Budget } from '../budget'

// --- Public Types ---

/** Lifecycle states for login authentication during a run. */
export type AuthState = 'unknown' | 'prompting' | 'attempting' | 'verified' | 'failed'

/** Lifecycle states for interactive or dummy registration credential acquisition. */
export type RegState = 'unknown' | 'prompting' | 'provided' | 'dummy' | 'completed'

/** Lifecycle states for OTP / 2FA verification prompts. */
export type OtpState = 'idle' | 'prompting' | 'ready' | 'cancelled'

/** Callbacks provided by `runAutonomous` / `apps/api` to request credentials, OTPs, and persist verified auth state. */
export interface AuthPromptHooks {
  onCredentialNeeded?: (prompt: CredentialPrompt) => Promise<{
    ok: boolean
    username?: string
    password?: string
    useDummy?: boolean
    cancelled?: boolean
  }>
  onOtpNeeded?: (prompt: OtpPrompt) => Promise<{
    ok: boolean
    code?: string
    cancelled?: boolean
  }>
  onRegistrationCredentialsCaptured?: (cred: {
    username: string
    password: string
    roleName: string
    sourceUrl: string
  }) => Promise<void> | void
  onLoginVerified?: () => Promise<void> | void
  shouldCancel?: () => Promise<boolean> | boolean
}

/** Configuration and shared runtime dependencies passed into `AuthController`. */
export interface AuthControllerOptions {
  runId: string
  runNumber?: number
  taskTitle?: string
  websiteId?: string
  websiteName?: string
  goal: string
  availableCredentials?: SavedCredentialOption[]
  autoAuth?: RunOptions['autoAuth']
  vault: SecretVault
  budget: Budget
  hooks: AuthPromptHooks
  onFrame?: RunOptions['onFrame']
}

// --- Internal State Types ---

/** Tracks plaintext registration values filled during a run so custom accounts can be saved on success. */
export interface RegCaptureState {
  email: string
  username: string
  password: string
  sawConfirmPassword: boolean
  sawRegRoute: boolean
  saved: boolean
}

/** Mutable runtime state shared between `AuthController` and its `auth/*` helper modules. */
export interface AuthControllerState {
  loginState: AuthState
  regState: RegState
  otpState: OtpState
  autoLoginAttempted: boolean
  userSelectedCredentials: boolean
  awaitingSplitPassword: boolean
  activeLoginLabel: string
  activeRegEmail: string
  loginCredRetries: number
  liveAutoReloginCount: number
  hasCompletedLiveLogin: boolean
  lastLoginFailureReason: string
  otpPromptKey: string
  otpRetries: number
  lastOtpFailureReason: string
  loggedOutInRun: boolean
  usedDummyRegistration: boolean
  isSyntheticRegPassword: boolean
  staleRegPasswordToSync: string
  lastObsIsRegistration: boolean
  lastObsIsLogin: boolean
  attemptedRegSubmit: boolean
  postRegLoginVerify: boolean
  readonly rejectedRegEmails: Set<string>
  readonly triedRegEmails: Set<string>
  readonly hasRegistrationGoal: boolean
  readonly regCapture: RegCaptureState
}

/** Result returned by registration credential error recovery handlers. */
export interface RegistrationErrorOutcome {
  handled: boolean
  field?: 'email' | 'password'
  error?: string
  cancelledRun?: boolean
  formattedError?: string
  newEmail?: string
  newPassword?: string
  note?: string
  adaptedSpecialCharPolicy?: boolean
}

// --- State Helpers ---

/** Creates the initial mutable state for an `AuthController` instance from the run goal. */
export function createInitialAuthState(goal: string): AuthControllerState {
  return {
    loginState: 'unknown',
    regState: 'unknown',
    otpState: 'idle',
    autoLoginAttempted: false,
    userSelectedCredentials: false,
    awaitingSplitPassword: false,
    activeLoginLabel: '',
    activeRegEmail: '',
    loginCredRetries: 0,
    liveAutoReloginCount: 0,
    hasCompletedLiveLogin: false,
    lastLoginFailureReason: '',
    otpPromptKey: '',
    otpRetries: 0,
    lastOtpFailureReason: '',
    loggedOutInRun: false,
    usedDummyRegistration: false,
    isSyntheticRegPassword: false,
    staleRegPasswordToSync: '',
    lastObsIsRegistration: false,
    lastObsIsLogin: false,
    attemptedRegSubmit: false,
    postRegLoginVerify: false,
    rejectedRegEmails: new Set<string>(),
    triedRegEmails: new Set<string>(),
    hasRegistrationGoal:
      /\b(new\s+user|fresh\s+user|new\s+account|sign[\s-]*up|regist\w*|create\s+(?:an?\s+|new\s+)?account|join\s+(?:as|us|now))\b/i.test(
        goal
      ),
    regCapture: {
      email: '',
      username: '',
      password: '',
      sawConfirmPassword: false,
      sawRegRoute: false,
      saved: false,
    },
  }
}

/** Returns true when authenticated with real/saved credentials (not logged out or dummy registration). */
export function isVerifiedAuthenticatedState(
  state: Pick<AuthControllerState, 'loginState' | 'loggedOutInRun' | 'usedDummyRegistration'>
): boolean {
  return state.loginState === 'verified' && !state.loggedOutInRun && !state.usedDummyRegistration
}

/** Returns true when the active registration password is auto-generated/dummy rather than user-provided. */
export function isSyntheticRegistrationPassword(
  state: Pick<AuthControllerState, 'regState' | 'usedDummyRegistration' | 'isSyntheticRegPassword'>
): boolean {
  if (state.regState === 'provided' && !state.usedDummyRegistration && !state.isSyntheticRegPassword) {
    return false
  }
  return state.usedDummyRegistration || state.regState === 'dummy' || state.isSyntheticRegPassword
}
