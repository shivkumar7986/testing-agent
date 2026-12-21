// Shared types, interfaces, and modal selector constants for DOM observation.
// Edit this file when adding fields to Observation, ObservedElement, or modal detection selectors.
import type { EmptySectionGap } from '@testing-agent/shared'
import type { CapturedFeedbackEvent } from '../feedbackCollector'
import type { TelemetrySnapshot } from '../telemetry'

export type { EmptySectionGap }

// --- Modal Selectors ---

/** CSS selector matching explicit, high-confidence modal/drawer/alertdialog containers. */
export const EXPLICIT_MODAL_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"]',
  'dialog[open]',
  '.jconfirm.jconfirm-open',
  '.modal.show',
  '.modal.in',
  '.modal[style*="display: block"]',
  '.modal[style*="display:block"]',
  '.ui-dialog',
  '[data-state="open"][role="dialog"]',
  '[class*="drawer" i][data-state="open"]',
  '.offcanvas.show',
].join(',')

/** Secondary CSS selector matching generic modal/popup/dialog classes evaluated with visibility/z-index heuristics. */
export const FALLBACK_MODAL_SELECTOR = [
  '[role="dialog"]',
  '.modal',
  '[class*="modal" i]',
  '[class*="popup" i]',
  '[class*="apply" i]',
  '[class*="dialog" i]',
].join(',')

// --- Element & Layout Types ---

/** High-level UI classification of the observed page used to tailor LLM system prompts. */
export type PageType =
  | 'auth'
  | 'crud_list'
  | 'form_single'
  | 'form_wizard'
  | 'form_progressive'
  | 'dashboard'
  | 'detail_view'
  | 'settings'
  | 'landing'

/** Semantic layout bucket assigned to each observed interactive element. */
export type ElementRegion =
  | 'popup'
  | 'modal'
  | 'overlay'
  | 'main'
  | 'tabs'
  | 'sidebar'
  | 'header'
  | 'footer'

/** Specialized widget type inferred for inputs, selects, rich-text editors, OTP groups, and file triggers. */
export type ElementWidget =
  | 'native_select'
  | 'custom_select'
  | 'date'
  | 'richtext'
  | 'otp_group'
  | 'checkbox'
  | 'radio'
  | 'switch'
  | 'file'
  | 'file_trigger'
  | 'password'
  | 'email'
  | 'number'
  | 'search'
  | 'textarea'
  | 'text'

/** Automated layout or visual defect detected during DOM observation. */
export type LayoutIssue = {
  kind: 'horizontal_overflow' | 'text_clipping' | 'element_overlap' | 'zero_size_svg'
  severity: 'major' | 'minor'
  title: string
  detail: string
}

/** Descriptor for a single interactive DOM element stamped with `[data-agent-id]`. */
export interface ObservedElement {
  id: string
  tag: string
  role: string
  name: string
  region: ElementRegion
  inView: boolean
  widget?: ElementWidget
  required?: boolean
  inlineError?: string
  constraints?: {
    minLength?: number
    maxLength?: number
    min?: string
    max?: string
    pattern?: string
    accept?: string
    validationMessage?: string
  }
  rowContext?: string
  iconName?: string
  state: {
    enabled: boolean
    checked?: boolean
    expanded?: boolean
    selected?: boolean
    value?: string
  }
  inDialog: boolean
  occluded: boolean
  nonSemantic: boolean
  inCarousel?: boolean
  options?: string[]
  optionsCount?: number
  awaitingParent?: boolean
  framePath?: string[]
  actionHint?: string
  hrefPath?: string
  toggleCls?: string
  rect?: { x: number; y: number; width: number; height: number }
  position?: string
  inPasswordForm?: boolean
  sig: string
}

/** Per-field status entry in a form's full-DOM manifest (including below-the-fold controls). */
export interface FormFieldManifestEntry {
  agentId: string
  label: string
  type:
    | 'text'
    | 'email'
    | 'password'
    | 'number'
    | 'date'
    | 'search'
    | 'textarea'
    | 'select'
    | 'richtext'
    | 'checkbox'
    | 'radio'
    | 'switch'
    | 'file'
    | 'otp'
  required: boolean
  filled: boolean
  inViewport: boolean
}

/** Aggregated state of a visible `<form>` or inferred page/modal form container. */
export interface ObservedFormSummary {
  id: string
  fields: string[]
  requiredCount: number
  unfilledRequiredIds: string[]
  missingRequired: Array<{ id: string; name: string }>
  emptyFields?: Array<{ id: string; name: string }>
  invalidFields?: Array<{ id: string; name: string; reason: string }>
  passwordMismatch?: boolean
  submitId?: string
  nextBtn?: { id: string; name: string; enabled: boolean }
  manifest?: FormFieldManifestEntry[]
}

/** Anti-bot or CAPTCHA challenge metadata detected on the page. */
export interface ChallengeInfo {
  detected: boolean
  kind: 'recaptcha' | 'hcaptcha' | 'turnstile' | 'cloudflare' | 'bot_challenge'
  detail: string
}

/** Lightweight main-region content diagnostic used to flag blank or heading-only pages. */
export interface MainContentSummary {
  isEmpty: boolean
  hasHeadingOrContainer: boolean
  articleCardCount: number
  paragraphCount: number
  contentLinkCount: number
  loadedImageCount: number
  nonHeadingTextChars: number
}

// --- Observation Snapshot Types ---

/** Complete structured snapshot of the current page state, interactive elements, forms, tables, and telemetry. */
export interface Observation {
  url: string
  pathname: string
  title: string
  pageType: PageType
  activeNav?: string
  activeTab?: string
  breadcrumbs: string[]
  wizardStep?: string
  headings: string[]
  bodyTextSample?: string
  dialogs: Array<{ title: string; body?: string; closeId?: string; confirmId?: string; confirmLabel?: string }>
  hasFloatingPopup: boolean
  alerts: string[]
  errors?: string[]
  capturedFeedback?: CapturedFeedbackEvent[]
  forms: ObservedFormSummary[]
  emptySections?: EmptySectionGap[]
  layoutIssues?: LayoutIssue[]
  sectionSummaries?: Array<{ heading: string; snippet: string }>
  tables: Array<{ id: string; name: string; columns: string[]; rowCount: number; sampleRows: string[][] }>
  brokenImages: Array<{ src: string; alt: string }>
  elements: ObservedElement[]
  formState: string[]
  pager: string
  hasCanvasOrSvgChart: boolean
  scroll?: {
    scrollY: number
    maxScrollY: number
    pct: number
    atBottom: boolean
    hasFooter: boolean
    footerInView: boolean
  }
  crossOriginFrames: string[]
  truncatedRegions?: Partial<Record<ElementRegion, number>>
  mainContent?: MainContentSummary
  challenge?: ChallengeInfo
  uncheckedCandidateCheckboxes?: string[]
  visibleValidationHints?: string[]
  fingerprint: string
  structuralFp: string
  telemetry: TelemetrySnapshot
}

/** Raw per-frame DOM scan result returned by `observeFrameElements` before cross-frame merging and fingerprinting. */
export interface FrameScanResult {
  url: string
  pathname: string
  title: string
  pageType: PageType
  activeNav: string | undefined
  activeTab: string | undefined
  breadcrumbs: string[]
  wizardStep: string | undefined
  headings: string[]
  bodyTextSample?: string
  dialogs: Array<{ title: string; body?: string; closeId?: string; confirmId?: string; confirmLabel?: string }>
  hasFloatingPopup: boolean
  alerts: string[]
  errors?: string[]
  forms: ObservedFormSummary[]
  emptySections: EmptySectionGap[]
  layoutIssues: LayoutIssue[]
  sectionSummaries: Array<{ heading: string; snippet: string }>
  tables: Array<{ id: string; name: string; columns: string[]; rowCount: number; sampleRows: string[][] }>
  brokenImages: Array<{ src: string; alt: string }>
  uploadedPreviewSig: string
  elements: ObservedElement[]
  truncatedRegions?: Partial<Record<ElementRegion, number>>
  mainContent?: MainContentSummary
  challenge?: ChallengeInfo
  nextIdx: number
  formState: string[]
  pager: string
  hasCanvasOrSvgChart: boolean
  scroll?: {
    scrollY: number
    maxScrollY: number
    pct: number
    atBottom: boolean
    hasFooter: boolean
    footerInView: boolean
  }
}
