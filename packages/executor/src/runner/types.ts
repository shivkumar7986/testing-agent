// Public autonomous runner types/hooks, internal loop state shapes, and shared pattern constants.
// Edit this file when changing runner options/result shapes, internal tracking state, or shared regex guards.
import type { Page } from 'playwright'
import type {
  AgentAction,
  AgentDecision,
  ApprovalPrompt,
  AutonomousConfig,
  CapturedRegistrationCredential,
  CredentialPrompt,
  Finding,
  OtpPrompt,
  RecordedLocator,
  RecordedStep,
  RunUsageSummary,
  SavedCredentialOption,
  SiteInfoSummary,
  TerminationReason,
  TestScope,
} from '@testing-agent/shared'
import type { LLMProvider } from '@testing-agent/ai'
import type { launchSession, Policy, RunOptions, SecretVault } from '../index'
import type { StandardCheckResult } from '../standardsRunner'
import type { BudgetSnapshot } from '../autonomous/budget'
import type {
  CapturedFeedbackEvent,
  FeedbackPreSnapshot,
} from '../autonomous/feedbackCollector'
import type { Observation } from '../autonomous/observe'
import type { attachTelemetry } from '../autonomous/telemetry'
import type { UsageTracker } from '../autonomous/usageTracker'
import type { PageFeedback, VerifyContext, VerifyOutcome } from '../autonomous/verify'
import { EvidenceLedger } from '../autonomous/proofGate'
import { createVisionTriggerState } from '../autonomous/visionTrigger'

// --- Public Runner Types ---

/** Telemetry payload emitted to `hooks.onStep` after each autonomous turn completes. */
export interface AutonomousStepEvent {
  stepId: string
  index: number
  decision: AgentDecision
  actionSummaries: string[]
  blockedReasons: string[]
  verify: VerifyOutcome
  preUrl: string
  postUrl: string
  screenshotPath?: string
  durationMs: number
  internal?: boolean
  executedActionsCount?: number
  capturedFeedback?: CapturedFeedbackEvent[]
}

/** Real-time thought and planned-action preview emitted to `hooks.onThought` prior to executing actions. */
export interface AutonomousThoughtEvent {
  stepId: string
  thought: string
  actions: string[]
  checklistItemId?: string
  ts: number
}

/** Normalized viewport pointer coordinates emitted to `hooks.onPointer` for live UI cursor overlays. */
export interface AutonomousPointerEvent {
  xPct: number
  yPct: number
  kind: 'click' | 'fill' | 'select'
  label?: string
  ts: number
}

/** Callback hooks wired by `apps/api` for live UI updates, findings persistence, approvals, credentials, OTP, and cancellation. */
export interface AutonomousHooks {
  onStep?: (ev: AutonomousStepEvent) => Promise<void> | void
  onThought?: (payload: AutonomousThoughtEvent) => void
  onPointer?: (payload: AutonomousPointerEvent) => void
  onChecklist?: (scope: TestScope) => Promise<void> | void
  onFinding?: (finding: Finding) => Promise<void> | void
  onBudget?: (snapshot: BudgetSnapshot) => Promise<void> | void
  onStandardCheck?: (
    res: StandardCheckResult,
    ctx?: { autonomousStepId?: string; checklistItemId?: string }
  ) => Promise<void> | void
  onApprovalNeeded?: (prompt: ApprovalPrompt) => Promise<boolean>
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
  onRegistrationCredentialsCaptured?: (cred: CapturedRegistrationCredential) => Promise<void> | void
  onLoginVerified?: () => Promise<void> | void
  shouldCancel?: () => Promise<boolean> | boolean
}

/** Resolved return shape of `launchSession`. */
export type LaunchedSession = Awaited<ReturnType<typeof launchSession>>

/** Complete runtime configuration, policy, credentials, provider, and optional pre-warmed session for `runAutonomous`. */
export interface AutonomousRunOptions {
  runId: string
  runNumber?: number
  taskTitle?: string
  websiteId?: string
  websiteName?: string
  websiteEnvironment?: string
  availableCredentials?: SavedCredentialOption[]
  config: AutonomousConfig
  scope: TestScope
  policy: Policy
  vault: SecretVault
  provider: LLMProvider
  model?: string
  startUrl: string
  loginPath?: string
  storageState?: RunOptions['storageState']
  autoAuth?: RunOptions['autoAuth']
  onFrame?: RunOptions['onFrame']
  onSaveStorageState?: RunOptions['onSaveStorageState']
  stepTimeoutMs?: number
  shotDir?: string
  signal?: AbortSignal
  initialNotes?: string[]
  // Optional shared run tracker (e.g. from API queue) so planner, executor, and summary share one bucket
  usageTracker?: UsageTracker
  preparedSession?: {
    session: LaunchedSession
    telemetry: ReturnType<typeof attachTelemetry>
    initialObservation: Observation
    autoLoggedIn?: boolean
  }
}

/** Final output returned by `runAutonomous` containing updated scope, budget snapshot, termination reason, recorded steps, video path, and optional passive site diagnostics. */
export interface AutonomousRunResult {
  scope: TestScope
  budget: BudgetSnapshot
  reason: TerminationReason
  recordedSteps: RecordedStep[]
  error?: string
  videoPath?: string
  siteInfo?: SiteInfoSummary
  usage?: RunUsageSummary
}

// --- Internal Runner State Types ---

/** Compact finding summary indexed by stepId for server-error and screenshot heuristics. */
export interface StepFindingRecord {
  title: string
  detail: string
  category: string
  severity: string
  request?: { method: string; url: string; status: number }
}

/** Outcome metadata recorded per executed stepId for finish reconciliation and honest status checks. */
export interface StepOutcomeRecord {
  verdict: string
  detail: string
  url: string
}

/** Per-checklist-item pass/non-pass step counters and last diagnostic reason. */
export interface ItemStepStats {
  met: number
  nonMet: number
  lastNonMetDetail?: string
  lastBlockedReason?: string
}

/** Server error attribution resolved from a checklist item's recorded step evidence. */
export interface ItemServerError {
  stepId: string
  url: string
  note: string
}

/** Reachability and evidence summary computed for an open checklist item during `finish` handling. */
export interface ItemReachState {
  lastSid?: string
  lastOutcome?: StepOutcomeRecord
  inspectionStepId?: string
  latestStepPassed: boolean
  delayedNavLanded: boolean
  allAttributedNonMet: boolean
  stats?: ItemStepStats
  isMutatingSubmission: boolean
  isNavOrContent: boolean
  contentPageReached: boolean
}

/** Inputs required to evaluate strict 4-guard passive DOM evidence for a read-only `content` item on `finish`. */
export interface PassiveContentCheckInput {
  item: TestScope['items'][number]
  itemIndex: number
  scopeItems: TestScope['items']
  obs: Observation
  decision: AgentDecision
  finishSummary: string
  hasSucceededFormSubmit: boolean
  submittedValues: string[]
  renderedPageText: string
  hasVisibleError: boolean
  hasItemServerError: boolean
  hasOwnNonMet: boolean
}

/** Captured action metadata collected during a turn for replay recording. */
export interface StepActionCapture {
  action: AgentAction
  locator?: RecordedLocator
  framePath?: string[]
  url: string
  isPassword?: boolean
}

/** Cross-step mutable state owned by a single `runAutonomous` execution. */
export interface RunnerLoopState {
  pendingCreatedRecordDrafts: Set<string>
  createdRecordHints: Set<string>
  pendingSubmittedEntityValues: Map<string, string>
  submittedEntityValues: Set<string>
  lastMetFormSubmitStepId?: string
  lastMetStepByPath: Map<string, string>
  hasCreatedRecordInRun: boolean
  lastDeleteTargetedCreatedRecord: boolean
  lastSavedVerifiedAuth: boolean
  findingsByStepId: Map<string, StepFindingRecord[]>
  stepOutcomeById: Map<string, StepOutcomeRecord>
  itemStepStats: Map<string, ItemStepStats>
  runDemoHandle: string
  runDemoEmail: string
  finishRejections: number
  disallowFinishNextTurn: boolean
  autoScrollFallbackUsed: boolean
  documentServerError?: {
    method: string
    url: string
    path: string
    status: number
  }
  prematureSubmitNudges: number
  prematureRegFinishRejections: number
  nudgedValidationFormKey: string
  attemptedSubmitClick: boolean
  clickedPreviewInRun: boolean
  clickedFinalSubmitInRun: boolean
  activePreviewViewHash: string | null
  previewAuthBlockCount: number
  filledFieldInDialog: boolean
  confirmedUploadKeys: Set<string>
  lastUploadTargetKey: string
  navTransitionCounts: Map<string, number>
  zeroStandardChecksCountBySig: Map<string, number>
  preSubmitBlockCounts: Map<string, number>
  attemptedSectionTriggers: Set<string>
  activeEmptySectionKey: string
  emptySectionFinishNudges: number
  expandRegionForNextObs?: 'main' | 'sidebar' | 'header' | 'footer'
  consecutiveChallengeTurns: number
  autoPromptedRegCreds: boolean
  dupRegEmailRetries: number
  regPasswordRetries: number
  awaitingDuplicateEmailRefill: boolean
  refilledEmailValue: string | null
  registrationSubmitted: boolean
  postRegLoginCheckTriggered: boolean
  pendingPrimaryWorkflowAfterAuth: boolean
  authPrereqFinishRejections: number
  seenVisionHashes: Set<string>
  lastVisionHash: string | null
  autoVisionCount: number
  lastTurnHadBlockedAction: boolean
  lastTurnTransitionedView: boolean
  filledFieldLabelsByPath: Map<string, Set<string>>
  activePassDenials: Map<string, string>
  ledger: EvidenceLedger
}

/** Per-turn mutable accumulator reset at the start of each planned action batch. */
export interface TurnActionState {
  executedActions: AgentAction[]
  stepCaptures: StepActionCapture[]
  actionSummaries: string[]
  blockedReasons: string[]
  skippedLabels: string[]
  stdFindings: Finding[]
  attemptedStandardChecksInTurn: boolean
  shouldSkipLockZeroStandardChecks: boolean
  ranStandardChecksCount: number
  ranNonSkippedStandardChecks: number
  standardChecksContainerSig: string
  submissionCtx?: VerifyContext
  mutatedInTurn: boolean
  actedInsideDialog: boolean
  batchTruncated: boolean
  lastFailedAction?: AgentAction
  uploadedDirectlyInTurn: boolean
  uploadedTargetKeyInTurn: string
  clickedCropConfirmInTurn: boolean
  clickedPreviewInTurn: boolean
  attemptedLoginClickInTurn: boolean
  attemptedOtpSubmitInTurn: boolean
  attemptedRegSubmitInTurn: boolean
  clickedFinalRegSubmitInTurn: boolean
  attemptedPostRegLoginSubmitInTurn: boolean
  lastActionSettled: boolean
  confirmationSnippet?: string
  requestedPromptResult: { summary: string; ok: boolean } | null
  turnPreFeedback?: PageFeedback
  submissionPreFeedback?: PageFeedback
  feedbackPreSnapshot?: FeedbackPreSnapshot
  feedbackCollectorPage?: Page
  lastActionStartedAt: number
  lastActionEndedAt: number
  submissionActionStartedAt: number
  submissionActionEndedAt: number
  submissionAgentId?: string
  preActionDrained: boolean
}

// --- Shared Pattern Constants ---

export const CONTACT_NEWSLETTER_GOAL_RE =
  /\b(contact(?:\s+us)?|get\s+in\s+touch|inquir(?:y|ies)|newsletter|subscribe|subscription)\b/i

export const CONTACT_NEWSLETTER_FORM_RE =
  /\b(get\s+in\s+touch|contact(?:\s+us|\s+form)?|newsletter|subscribe)\b/i

export const UPLOAD_ERR_RE =
  /image|photo|avatar|picture|resume|cv|document|pdf|docx|file.*required|minimum\s+\d+\s+(?:image|photo|file)|at\s+least\s+\d+\s+(?:image|photo|file)|(?:image|photo|file)s?\s+(?:are|is)\s+required/i

export const EXPLICIT_UPLOAD_REQ_RUNNER_RE =
  /\b(?:upload(?:ed|ing)?|attach(?:ed|ing)?)\s+(?:an?\s+|the\s+|new\s+|at\s+least\s+\d+\s+)?(?:image|photo|picture|avatar|thumbnail|cover|banner|file|pdf|resume|document)s?\b|\b(?:with|and)\s+(?:an?\s+)?uploaded\s+(?:image|photo|picture|file|pdf|resume|document)\b/i

export const NON_PASSIVE_CONTENT_ITEM_RE =
  /\b(public|front[- ]?end|live\s+(?:site|page|post|blog|view)|preview|shortcode|embed|delete(?:d|ion)?|remove(?:d|al)?|upload(?:ed|ing)?|log\s*out|sign\s*out)\b/i

export const INTERACTIVE_CONTENT_TITLE_RE =
  /\b(sort|filter|search|paginat\w*|per[- ]?page|tabs?|accordions?|modal|dialog|edit|update)\b/i

export const INTERACTIVE_OR_FRONTEND_ITEM_RE =
  /\b(public|front[- ]?end|live\s+(?:site|page|post|blog|view)|preview|sort|filter|search|upload|delete|remove|create|add|edit|view\s+(?:post|page|blog|live|site)|click(?:ing)?\s+(?:on\s+)?(?:a|the|each|any)|interact(?:ing|ive)?\s+with|paginat\w*|dropdown|toggle)\b/i

export const POSITIVE_VERIFY_CLAIM_RE =
  /\b(verif(?:y|ied|ying)|confirm(?:ed|ing)?|appear(?:s|ed|ing)?|visible|displayed|listed|shown|present|persisted|found)\b/i

export const NEGATIVE_VERIFY_CLAIM_RE =
  /\b(not\s+(?:found|visible|displayed|present|appear(?:ing)?|verified)|could\s+not\s+(?:find|verify|confirm)|unable\s+to\s+(?:find|verify|confirm)|missing\s+from|did\s+not\s+appear|failed\s+to\s+(?:appear|verify)|never\s+appeared)\b/i

export const SERVER_ERROR_RE =
  /something went wrong|server error|internal error|insufficient storage|\b500\b|\b502\b|\b503\b|\b507\b/i

export const SERVER_ERROR_CHECK_RE =
  /something went wrong|server error|internal(?:\s+server)?\s+error|insufficient\s+storage|\bhttp\s+5\d{2}\b|\b(?:500|502|503|504|507)\b/i

export const SERVER_OUTAGE_PAGE_RE =
  /\b(?:http\s+5\d{2}|error\s+5\d{2}|50[02347]\s+(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|insufficient\s+storage|server\s+error|error)|internal\s+server\s+error|insufficient\s+storage|bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b/i

export const GENERIC_ENTITY_VALUES = new Set([
  'published',
  'unpublished',
  'draft',
  'active',
  'inactive',
  'enabled',
  'disabled',
  'pending',
  'approved',
  'rejected',
  'archived',
  'public',
  'private',
  'true',
  'false',
  'none',
  'other',
  'default',
  'select',
  'please select',
  'choose',
  'admin',
  'user',
  'member',
  'test',
  'demo',
  'sample',
  'example',
  'general',
  'all',
])

export const TITLE_STOP_WORDS = new Set([
  'verify',
  'check',
  'confirm',
  'ensure',
  'validate',
  'test',
  'page',
  'item',
  'that',
  'with',
  'from',
  'this',
  'newly',
  'appears',
  'appear',
  'displays',
  'displayed',
  'visible',
  'shown',
])

// --- State Initializers ---

/** Initializes fresh cross-step mutable state for a new `runAutonomous` invocation. */
export function createRunnerLoopState(): RunnerLoopState {
  const runDemoHandle = `qa${Date.now().toString(36).slice(-4)}${Math.floor(100 + Math.random() * 900)}`
  return {
    pendingCreatedRecordDrafts: new Set<string>(),
    createdRecordHints: new Set<string>(),
    pendingSubmittedEntityValues: new Map<string, string>(),
    submittedEntityValues: new Set<string>(),
    lastMetFormSubmitStepId: undefined,
    lastMetStepByPath: new Map<string, string>(),
    hasCreatedRecordInRun: false,
    lastDeleteTargetedCreatedRecord: false,
    lastSavedVerifiedAuth: false,
    findingsByStepId: new Map<string, StepFindingRecord[]>(),
    stepOutcomeById: new Map<string, StepOutcomeRecord>(),
    itemStepStats: new Map<string, ItemStepStats>(),
    runDemoHandle,
    runDemoEmail: `${runDemoHandle}@example.com`,
    finishRejections: 0,
    disallowFinishNextTurn: false,
    autoScrollFallbackUsed: false,
    documentServerError: undefined,
    prematureSubmitNudges: 0,
    prematureRegFinishRejections: 0,
    nudgedValidationFormKey: '',
    attemptedSubmitClick: false,
    clickedPreviewInRun: false,
    clickedFinalSubmitInRun: false,
    activePreviewViewHash: null,
    previewAuthBlockCount: 0,
    filledFieldInDialog: false,
    confirmedUploadKeys: new Set<string>(),
    lastUploadTargetKey: '',
    navTransitionCounts: new Map<string, number>(),
    zeroStandardChecksCountBySig: new Map<string, number>(),
    preSubmitBlockCounts: new Map<string, number>(),
    attemptedSectionTriggers: new Set<string>(),
    activeEmptySectionKey: '',
    emptySectionFinishNudges: 0,
    expandRegionForNextObs: undefined,
    consecutiveChallengeTurns: 0,
    autoPromptedRegCreds: false,
    dupRegEmailRetries: 0,
    regPasswordRetries: 0,
    awaitingDuplicateEmailRefill: false,
    refilledEmailValue: null,
    registrationSubmitted: false,
    postRegLoginCheckTriggered: false,
    pendingPrimaryWorkflowAfterAuth: false,
    authPrereqFinishRejections: 0,
    ...createVisionTriggerState(),
    lastTurnHadBlockedAction: false,
    lastTurnTransitionedView: false,
    filledFieldLabelsByPath: new Map<string, Set<string>>(),
    activePassDenials: new Map<string, string>(),
    ledger: new EvidenceLedger(),
  }
}

/** Initializes fresh per-turn action accumulator state before executing a planned batch. */
export function createTurnActionState(): TurnActionState {
  return {
    executedActions: [],
    stepCaptures: [],
    actionSummaries: [],
    blockedReasons: [],
    skippedLabels: [],
    stdFindings: [],
    attemptedStandardChecksInTurn: false,
    shouldSkipLockZeroStandardChecks: false,
    ranStandardChecksCount: 0,
    ranNonSkippedStandardChecks: 0,
    standardChecksContainerSig: '',
    submissionCtx: undefined,
    mutatedInTurn: false,
    actedInsideDialog: false,
    batchTruncated: false,
    lastFailedAction: undefined,
    uploadedDirectlyInTurn: false,
    uploadedTargetKeyInTurn: '',
    clickedCropConfirmInTurn: false,
    clickedPreviewInTurn: false,
    attemptedLoginClickInTurn: false,
    attemptedOtpSubmitInTurn: false,
    attemptedRegSubmitInTurn: false,
    clickedFinalRegSubmitInTurn: false,
    attemptedPostRegLoginSubmitInTurn: false,
    lastActionSettled: false,
    confirmationSnippet: undefined,
    requestedPromptResult: null,
    turnPreFeedback: undefined,
    submissionPreFeedback: undefined,
    feedbackPreSnapshot: undefined,
    feedbackCollectorPage: undefined,
    lastActionStartedAt: 0,
    lastActionEndedAt: 0,
    submissionActionStartedAt: 0,
    submissionActionEndedAt: 0,
    submissionAgentId: undefined,
    preActionDrained: false,
  }
}
