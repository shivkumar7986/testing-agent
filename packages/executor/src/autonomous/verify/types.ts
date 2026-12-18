// Shared types, interfaces, and regex constants for post-step expectation verification.
// Edit this file when updating VerifyContext/VerifyOutcome shapes or feedback classification patterns.
import type { Finding } from '@testing-agent/shared'
import type { CapturedFeedbackEvent } from '../feedbackCollector'
import type { ProofActionType, ViewSnapshot } from '../proofGate'
import type { TelemetryRequestEntry } from '../telemetry'

// --- Types ---

/** Categorized visible toast, alert, and inline feedback messages collected from the DOM. */
export interface PageFeedback {
  errors: string[]
  successes: string[]
  statuses: string[]
}

/** Result of `verifyExpectation` containing step verdict, diagnostic detail, semantic diff, findings, and submission flags. */
export interface VerifyOutcome {
  verdict: 'met' | 'not_met' | 'unclear'
  detail: string
  diffSummary?: string
  findings: Finding[]
  submissionVerified?: boolean
  hasNewPositiveFeedback?: boolean
  intermediate?: boolean
}

/** Contextual runtime signals supplied by `autonomousRunner.ts` to disambiguate submissions, prompts, and standard checks. */
export interface VerifyContext {
  isSubmission?: boolean
  isDestructiveItem?: boolean
  isPostRegLoginVerify?: boolean
  isRegistrationGoal?: boolean
  sawLoader?: boolean
  stillLoading?: boolean
  waitedMs?: number
  submitLabel?: string
  actionType?: ProofActionType
  baseOrigin?: string
  postView?: ViewSnapshot
  windowRequests?: TelemetryRequestEntry[]
  preFeedback?: PageFeedback
  postFeedback?: PageFeedback
  capturedFeedback?: CapturedFeedbackEvent[]
  submitFormAgentId?: string
  executedActionsCount?: number
  actionSummaries?: string[]
  blockedReasons?: string[]
  promptResult?: { summary: string; ok: boolean }
  standardChecks?: {
    total: number
    nonSkipped?: number
    failedTitles: string[]
  }
}

/** Result of inspecting HTML5 `form.checkValidity()` on the active or submitted form. */
export interface NativeValidityCheck {
  hasForm: boolean
  valid: boolean
  message: string
  label: string
  validationMessage: string
}

// --- Constants ---

export const POSITIVE_FEEDBACK_RE =
  /\b(success(?:fully)?|registered|saved|created|thank(?:s|\s+you)?|welcome|submitted|verified|completed|updated|added|sent|confirmed|done|logged\s*in|signed\s*in)\b/i

export const ERROR_FEEDBACK_RE =
  /\b(error|fail(?:ed|ure)?|invalid|required|missing|incorrect|wrong|denied|unauthorized|unable|must\s+(?:\d+|be|contain|have|include|match)|should\s+(?:be|contain|have|include)|cannot|can'?t|not\s+(?:valid|allowed|found|match|registered)|already\s+(?:exists?|taken|registered|in\s+use|applied|submitted)|duplicate\s+(?:email|entry|application)|too\s+(?:short|long)|at\s+least|at\s+most|characters?\s+long|space\s+not\s+allowed|please\s+(?:enter|provide|select|fill|check|fix|correct)|does\s+not\s+match|didn'?t\s+match|expired|weak|blocked)\b/i

export const REG_EMAIL_VERIFICATION_RE =
  /verification\s+(?:email|link)|activation\s+(?:email|link)|check\s+your\s+email|confirm\s+your\s+email|verify\s+your\s+email|account\s+created/i

// Exclude credential rejections ("Wrong Username or Password", "Invalid credentials") from matching account-unverified
export const ACCOUNT_UNVERIFIED_RE =
  /^(?!.*\b(?:wrong|incorrect|invalid)\s+(?:user\s*name|username|e-?mail|password|credentials?|login)\b)(?:.*(?:(?:verify|confirm|activate)\s+(?:your\s+)?(?:email|account)|account\s+(?:is\s+)?(?:not\s+(?:yet\s+)?(?:verified|activated|active)|pending\s+(?:verification|activation|approval))|check\s+your\s+(?:email|inbox)|activation\s+(?:link|email)|verification\s+(?:link|email)))/i

export const HTTP200_SUBMISSION_REJECTION_RE =
  /(?:email|e-mail|account|user|candidate|phone|mobile|record)\s+(?:id\s+|address\s+)?(?:is\s+)?already\s+(?:exist|exists|registered|applied|in\s+use|taken)|already\s+(?:applied|submitted|registered|exists?)|duplicate\s+(?:email|entry|application)|invalid\s+(?:security\s+code|captcha|verification\s+code|email|phone)|(?:wrong|incorrect)\s+(?:security\s+code|captcha|code)|security\s+code\s+(?:does\s+not\s+match|mismatch|invalid)/i

export const FEATURE_UNAVAILABLE_RE =
  /\b(not\s+available\s+yet|coming\s+soon|will\s+be\s+back\s+soon|under\s+(?:construction|maintenance)|temporarily\s+unavailable|feature\s+is\s+(?:disabled|unavailable))\b/i

// Exclude benign prompt links like "Already registered? Sign In" from HTTP-200 duplicate rejection matching
export const BENIGN_ALREADY_PROMPT_RE =
  /^\s*already\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*\?|(?:^|[^a-z])already\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*\?|\balready\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*[:\-–—|]?\s*(?:log\s*in|sign\s*in|login)\b|\bif\s+you(?:'ve|\s+have)?\s+already\s+(?:applied|registered|submitted)/i

export const NATIVE_VALIDATION_KEYWORD_RE = /required|fill out|please|invalid|error|validation/i
