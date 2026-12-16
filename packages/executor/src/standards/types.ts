// Shared types, interfaces, and timing constants for the 10-rule form standards suite.
// Edit this file when extending rule results, discovered control metadata, or runner context shapes.
import type { Page } from 'playwright'

// --- Public Result Types ---

/** Result record for a single deterministic rule executed by `runFormStandardChecks`. */
export interface StandardCheckResult {
  ruleId: string
  ruleName: string
  category?: string
  status: 'passed' | 'failed' | 'skipped'
  ms: number
  pageName?: string
  formName?: string
  inputName?: string
  requiredFields?: string[]
  testedFields?: string[]
  semanticSummary?: string
  verifiedSummary?: string
  error?: string
}

// --- Discovered Form Control Types ---

export interface FormField {
  selector: string
  stdId: string
  fallbackSelector: string
  initialValue: string
  tag: 'input' | 'textarea'
  kind: 'email' | 'password' | 'phone' | 'number' | 'url' | 'date' | 'textarea' | 'text'
  inputType?: string
  placeholderText?: string
  labelName: string
  required: boolean
  minLength: number | null
  maxLength: number | null
  minAttr: string | null
  maxAttr: string | null
  hasLabel: boolean
}

export interface SelectControl {
  selector: string
  stdId: string
  fallbackSelector: string
  labelName: string
  required: boolean
  initialIndex: number
  isCurrentlyPlaceholder: boolean
  placeholderIndex: number
  validOptionIndex: number
  optionCount: number
}

export interface CheckboxControl {
  selector: string
  stdId: string
  fallbackSelector: string
  labelName: string
  required: boolean
  initialChecked: boolean
}

export interface FileControl {
  selector: string
  stdId: string
  fallbackSelector: string
  labelName: string
  required: boolean
  accept: string
  hadFiles: boolean
}

export interface SemanticInventory {
  requiredFields: string[]
  selectNames: string[]
  selectEmptyCount: number
  checkboxCount: number
  checkboxGroups: string[]
  radioGroups: string[]
  textareaNames: string[]
  fileNames: string[]
  summary: string
}

export interface DetectedForm {
  pageName: string
  formName: string
  fields: FormField[]
  selects: SelectControl[]
  checkboxes: CheckboxControl[]
  files: FileControl[]
  submitSelector: string | null
  submitStdId: string | null
  submitFallbackSelector: string | null
  inModal: boolean
  isLoginContainer: boolean
  inventory: SemanticInventory
}

// --- Execution & Verification Types ---

export interface BaselineContext {
  submitDisabledAtBaseline: boolean
  baselineErrors: string[]
  formAlive: boolean
  identity?: ProbeIdentity
}

export interface ProbeIdentity {
  token: string
  email: string
  username: string
  phone: string
}

export interface RestampItem {
  stdId: string
  fallbackSelector: string
}

export interface InterceptedSubmitRequest {
  method: string
  url: string
}

export interface ObservedSubmitResponse {
  method: string
  url: string
  status: number
  resourceType: string
  contentType: string
  bodySnippet: string
  isValidationError: boolean
  validationMessage: string | null
  isPositive2xx: boolean
  isLookupEndpoint: boolean
  receivedAt: number
}

export interface ProbeNetworkState {
  blockedSubmit: InterceptedSubmitRequest | null
  responses: ObservedSubmitResponse[]
  inFlightCount: number
  lastResponseAt: number
  sawDocumentReload: boolean
}

export interface CheckSubmissionBlockedOptions {
  allowAlreadyDisabledSubmit?: boolean
  acceptAuthRejection?: boolean
  baseline?: BaselineContext
  waitMs?: number
  startedInModal?: boolean
  baselineDialogCount?: number
  targetFallbackSelector?: string
  restampList?: RestampItem[]
  consumeInterceptedSubmit?: () => InterceptedSubmitRequest | null
  resetNetworkProbe?: () => void
  readNetworkProbe?: () => ProbeNetworkState
}

export interface CheckSubmissionBlockedResult {
  ok: boolean
  reason: string
  pageError: string | null
  advancedOrModal?: boolean
  reloaded?: boolean
  blockedBySafetyGuard?: boolean
  inconclusive?: boolean
}

export interface FileSnapshot {
  name: string
  mimeType: string
  buffer: Buffer
}

export interface StandardRuleContext {
  page: Page
  startUrl: string
  runnerDeadline: number
  fields: FormField[]
  selects: SelectControl[]
  checkboxes: CheckboxControl[]
  files: FileControl[]
  submitSelector: string
  inModal: boolean
  isLoginContainer: boolean
  inventory: SemanticInventory
  restampList: RestampItem[]
  touchedSelects: Set<string>
  touchedCheckboxes: Set<string>
  touchedFiles: Set<string>
  fileSnapshots: Map<string, FileSnapshot[]>
  passwordFields: FormField[]
  emailFields: FormField[]
  phoneFields: FormField[]
  urlFields: FormField[]
  numberFields: FormField[]
  dateFields: FormField[]
  requiredInputs: FormField[]
  textOrEmailFields: FormField[]
  textOrEmail: FormField | undefined
  checkBlocked: (
    targetSel: string,
    startUrl: string,
    checkOpts?: CheckSubmissionBlockedOptions
  ) => Promise<CheckSubmissionBlockedResult>
  emit: (result: StandardCheckResult) => Promise<void>
}

// --- Constants ---

export const FILL_TIMEOUT_MS = 1500
export const BLUR_TIMEOUT_MS = 1000
