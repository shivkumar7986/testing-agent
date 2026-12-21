// Submission-blocked verification loop, DOM/XHR verdict evaluation, wizard recovery, and post-audit restoration.
// Edit this file when tuning visual/native error polling, wizard recovery, form restoration, or overlay cleanup.
import type { Page } from 'playwright'
import { EXPLICIT_MODAL_SELECTOR, FALLBACK_MODAL_SELECTOR } from '../autonomous/observe'
import { collectFeedback } from '../autonomous/verify'
import { normFeedbackMsg } from '../autonomous/verify/feedback'
import { ERROR_FEEDBACK_RE } from '../autonomous/verify/types'
import {
  dismissAlertPopup,
  ensureFormAlive,
  isSubmitControlDisabled,
  restampStdControls,
  safeBlur,
  safeFill,
  safeInputValue,
  safeSelectIndex,
  safeSetChecked,
  visibleLocator,
} from './controls'
import {
  inspectValidationResponse,
  installMutationGuard,
  isBlockedMutationUrl,
  SAFETY_BLOCK_NOTE,
  type MutationGuard,
} from './networkGuard'
import type {
  CheckboxControl,
  CheckSubmissionBlockedOptions,
  CheckSubmissionBlockedResult,
  FileSnapshot,
  FormField,
  ObservedSubmitResponse,
  ProbeNetworkState,
  RestampItem,
  SelectControl,
} from './types'

// --- Re-Exports ---

export { installMutationGuard, isBlockedMutationUrl, SAFETY_BLOCK_NOTE, type MutationGuard }

// --- Types & Constants ---

export interface RestoreControlsOptions {
  page: Page
  fields: FormField[]
  selects: SelectControl[]
  checkboxes: CheckboxControl[]
  restampList: RestampItem[]
  originalInputValues: Map<string, string>
  touchedSelects: Set<string>
  touchedCheckboxes: Set<string>
  touchedFiles: Set<string>
  hadPreFilledData: boolean
  fileSnapshots: Map<string, FileSnapshot[]>
}

type WizardSnapshot = {
  stepLabel: string
  activeStepIdx: number
  urlStepKey: string
}

type PreClickSnap = {
  wizard: WizardSnapshot
  scopeTexts: string[]
}

type FieldStateSnap = {
  url: string
  nativeInvalid: boolean
  newFormNativeInvalid: boolean
  nativeMsg: string
  ariaInvalid: boolean
  fieldError: string
  newInlineTextError: string
  targetVisualError: string
  newControlVisualError: string
  anyControlVisualError: string
  targetHadPreErr: boolean
  elStillVisible: boolean
  wizardStepAdvanced: boolean
  validationDialogText: string
  confirmModalOpen: boolean
}

type RecoverFormViewOptions = {
  urlNavigated: boolean
  confirmModalOpen: boolean
  startedInModal: boolean
  restampList?: RestampItem[]
}

const EMPTY_PRE_SNAP: PreClickSnap = {
  wizard: { stepLabel: '', activeStepIdx: -1, urlStepKey: '' },
  scopeTexts: [],
}

const EMPTY_NET_STATE: ProbeNetworkState = {
  blockedSubmit: null,
  responses: [],
  inFlightCount: 0,
  lastResponseAt: 0,
  sawDocumentReload: false,
}

const INLINE_VALIDATION_RE =
  /\b(is\s+required|field\s+is\s+required|required\s+field|required|invalid|must\s+(?:be|contain|have|include|match)|should\s+(?:be|contain|have|include|match)|do\s+not\s+match|does\s+not\s+match|don'?t\s+match|mismatch|too\s+(?:short|long)|at\s+least|at\s+most|cannot\s+be\s+(?:empty|blank)|please\s+(?:enter|provide|fill|select|choose|check|fix|correct)|not\s+(?:valid|allowed)|already\s+(?:exists?|taken|registered|in\s+use)|incorrect|wrong\s+(?:password|email|credentials?)|weak\s+password)\b/i

const POSITIVE_ONLY_RE =
  /\b(success(?:fully)?|created|saved|registered|submitted|updated|completed|thank\s+you|welcome|verified|confirmed)\b/i

// --- URL & Network Helpers ---

/** Normalizes a URL down to its slash-cleaned pathname for route-change comparison. */
function normalizePath(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  } catch {
    return rawUrl.split('?')[0].replace(/\/{2,}/g, '/')
  }
}

/** Finds the first observed XHR/fetch response carrying a server-side validation rejection. */
function findValidationResponse(
  responses: ObservedSubmitResponse[],
  acceptAuthRejection: boolean
): { response: ObservedSubmitResponse; message: string } | null {
  for (const res of responses) {
    if (res.isValidationError) {
      return {
        response: res,
        message: res.validationMessage || `HTTP ${res.status} validation rejection`,
      }
    }
    if (acceptAuthRejection) {
      const authAnalysis = inspectValidationResponse(res.status, res.bodySnippet, res.contentType, true)
      if (authAnalysis.isValidationError) {
        return {
          response: res,
          message: authAnalysis.validationMessage || `HTTP ${res.status} auth rejection`,
        }
      }
    }
  }
  return null
}

/** Finds a clean positive 2xx non-lookup XHR/fetch submission response without validation errors. */
function findPositiveSubmitResponse(
  responses: ObservedSubmitResponse[]
): ObservedSubmitResponse | null {
  return (
    responses.find(
      (r) => r.isPositive2xx && !r.isLookupEndpoint && r.resourceType !== 'document'
    ) ?? null
  )
}

// --- Dialog Counting ---

/** Counts currently visible top-level modal/alert dialogs before validation checks start. */
export async function countBaselineDialogs(page: Page, inModal: boolean): Promise<number> {
  return page
    .evaluate(() => {
      const visibleDialogs = Array.from(
        document.querySelectorAll(
          '[role="dialog"], [role="alertdialog"], .modal.show, .jconfirm.jconfirm-open, .swal2-container'
        )
      ).filter((m) => {
        const s = window.getComputedStyle(m)
        return s.display !== 'none' && s.visibility !== 'hidden' && m.getBoundingClientRect().height > 60
      })
      return visibleDialogs.filter(
        (m) => !visibleDialogs.some((other) => other !== m && other.contains(m))
      ).length
    })
    .catch(() => (inModal ? 1 : 0))
}

/** Returns true if any modal or alert dialog is currently visible on the page. */
export async function hasVisibleDialog(page: Page): Promise<boolean> {
  return page
    .evaluate(() =>
      Array.from(
        document.querySelectorAll('[role="dialog"], .modal.show, .jconfirm.jconfirm-open, .swal2-container')
      ).some((m) => {
        const s = window.getComputedStyle(m)
        return s.display !== 'none' && s.visibility !== 'hidden' && m.getBoundingClientRect().height > 60
      })
    )
    .catch(() => false)
}

// --- Wizard & Form View Recovery ---

/** Restores the original form view after a negative probe exposes a bug and advances step or URL. */
async function recoverFormView(
  page: Page,
  startUrl: string,
  targetSelector: string,
  opts: RecoverFormViewOptions
): Promise<{ recovered: boolean; reloaded: boolean }> {
  const { urlNavigated, confirmModalOpen, startedInModal, restampList } = opts

  const isTargetVisible = async (): Promise<boolean> => {
    if (await visibleLocator(page, targetSelector).isVisible({ timeout: 500 }).catch(() => false)) {
      return true
    }
    if (restampList?.length) {
      await restampStdControls(page, restampList)
      return visibleLocator(page, targetSelector).isVisible({ timeout: 500 }).catch(() => false)
    }
    return false
  }

  if (confirmModalOpen) {
    await dismissAlertPopup(page)
    if (!urlNavigated && (await isTargetVisible())) {
      return { recovered: true, reloaded: false }
    }
  }

  // On in-place wizard advances (main page or inside modal), prefer clicking a wizard Back/Previous button first
  if (!urlNavigated) {
    const backSelectors = [
      'form button:has-text("Back"), form button:has-text("Previous"), form button:has-text("Prev"), [role="dialog"] button:has-text("Back"), [role="dialog"] button:has-text("Previous"), [role="dialog"] button:has-text("Prev")',
      'button:has-text("Back"), button:has-text("Previous"), button:has-text("Prev"), [role="button"]:has-text("Back"), [role="button"]:has-text("Previous")',
      'form a:has-text("Back"), form a:has-text("Previous"), main a:has-text("Back"), main a:has-text("Previous")',
    ]
    for (const sel of backSelectors) {
      const backBtn = page.locator(sel).locator('visible=true').first()
      if ((await backBtn.count().catch(() => 0)) === 0) continue
      await backBtn.click({ timeout: 1500 }).catch(() => {})
      await page.waitForTimeout(300).catch(() => {})
      if (await isTargetVisible()) {
        return { recovered: true, reloaded: false }
      }
      break
    }
    if (startedInModal) {
      return { recovered: false, reloaded: false }
    }
  }

  await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => {})
  await page.waitForTimeout(300).catch(() => {})
  if (restampList?.length) {
    await restampStdControls(page, restampList)
  }
  const restored = await visibleLocator(page, targetSelector).isVisible({ timeout: 700 }).catch(() => false)
  return { recovered: restored, reloaded: true }
}

// --- DOM Snapshot Evaluators ---

/** Runs browser-side inspection before or after clicking submit to detect native/visual/inline errors and wizard steps. */
async function evaluateFieldDomSnap(
  page: Page,
  mode: 'pre' | 'post',
  targetSelector: string,
  targetFallbackSelector: string | null,
  preSnap: PreClickSnap
): Promise<{ pre: PreClickSnap; post: FieldStateSnap | null } | null> {
  return page
    .evaluate(
      ({ evalMode, sel, fallbackSel, explicitModalSel, preWizard, preScopeTexts, inlineErrSource, positiveSource }) => {
        const inlineErrRe = new RegExp(inlineErrSource, 'i')
        const positiveOnlyRe = new RegExp(positiveSource, 'i')

        const isElVisible = (node: Element) => {
          const s = window.getComputedStyle(node)
          const r = node.getBoundingClientRect()
          return (
            s.display !== 'none' &&
            s.visibility !== 'hidden' &&
            parseFloat(s.opacity || '1') > 0.05 &&
            r.width > 0 &&
            r.height > 0
          )
        }

        const isDialogVisible = (m: Element) => {
          if (m.getAttribute('aria-hidden') === 'true') return false
          const s = window.getComputedStyle(m)
          const r = m.getBoundingClientRect()
          return (
            s.display !== 'none' &&
            s.visibility !== 'hidden' &&
            parseFloat(s.opacity || '1') > 0.05 &&
            r.height > 60 &&
            r.width > 60
          )
        }

        let colorCtx: CanvasRenderingContext2D | null | undefined
        const isRedErrorColor = (raw?: string | null): boolean => {
          if (!raw) return false
          const str = raw.trim().toLowerCase()
          if (!str || str === 'transparent' || str === 'none') return false
          const m = str.match(
            /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/
          )
          let r = 0
          let g = 0
          let b = 0
          let a = 1
          if (m) {
            r = Number(m[1])
            g = Number(m[2])
            b = Number(m[3])
            if (m[4] !== undefined) {
              a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4])
            }
          } else {
            if (colorCtx === undefined) {
              const canvas = document.createElement('canvas')
              canvas.width = 1
              canvas.height = 1
              colorCtx = canvas.getContext('2d')
            }
            if (!colorCtx) return false
            colorCtx.clearRect(0, 0, 1, 1)
            colorCtx.fillStyle = 'rgba(0, 0, 0, 0)'
            colorCtx.fillStyle = str
            colorCtx.fillRect(0, 0, 1, 1)
            const px = colorCtx.getImageData(0, 0, 1, 1).data
            r = px[0]
            g = px[1]
            b = px[2]
            a = px[3] / 255
          }
          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
            return false
          }
          return a >= 0.25 && r >= 180 && r > g + 60 && r > b + 60
        }

        const hasRedBorderOrOutline = (node: Element): string => {
          const s = window.getComputedStyle(node)
          const sides: Array<[string, string, string]> = [
            [s.borderTopStyle, s.borderTopWidth, s.borderTopColor],
            [s.borderRightStyle, s.borderRightWidth, s.borderRightColor],
            [s.borderBottomStyle, s.borderBottomWidth, s.borderBottomColor],
            [s.borderLeftStyle, s.borderLeftWidth, s.borderLeftColor],
          ]
          for (const [bStyle, bWidth, bColor] of sides) {
            if (bStyle !== 'none' && bStyle !== 'hidden' && parseFloat(bWidth) > 0 && isRedErrorColor(bColor)) {
              return `Red validation border (${bColor})`
            }
          }
          if (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && isRedErrorColor(s.outlineColor)) {
            return `Red validation outline (${s.outlineColor})`
          }
          if (s.boxShadow && s.boxShadow !== 'none') {
            const shadowColors = s.boxShadow.match(/(?:rgba?|oklch|oklab|hsla?|color)\([^)]+\)/gi) || []
            for (const col of shadowColors) {
              if (isRedErrorColor(col)) {
                return `Red validation highlight (${col})`
              }
            }
          }
          return ''
        }

        const hasErrorClassOrAttr = (node: Element, isWrapper: boolean): string => {
          if (node.getAttribute('aria-invalid') === 'true') return 'aria-invalid="true"'
          if (node.getAttribute('data-invalid') === 'true') return 'data-invalid="true"'
          if (node.getAttribute('data-error') === 'true') return 'data-error="true"'
          if (node.getAttribute('data-has-error') === 'true') return 'data-has-error="true"'
          const dva = node.getAttribute('data-validation-error')
          if (dva !== null && dva !== 'false') return 'data-validation-error'

          const ngTriggered =
            node.classList.contains('ng-touched') ||
            node.classList.contains('ng-dirty') ||
            Boolean(node.closest('.ng-submitted'))
          for (const cls of Array.from(node.classList)) {
            if (/^(?:no|non|not|ignore)[-_]/i.test(cls)) continue
            if (cls === 'ng-invalid') {
              if (ngTriggered) return 'Validation error class (ng-invalid)'
              continue
            }
            const matched = isWrapper
              ? /^(?:is-invalid|is-error|has-error|has-danger|mui-error|p-invalid|parsley-error|v-input--error|ant-form-item-has-error|error|invalid|error-border|err-border|red-border|border-danger|border-error)$/i.test(
                cls
              ) || /^(?:border|ring|outline)[-_]red(?:[-_]\d+)?$/i.test(cls)
              : cls === 'error' ||
              cls === 'invalid' ||
              /^(?:is-invalid|is-error|has-error|has-danger|mui-error|p-invalid|parsley-error|v-input--error|ant-[^ ]*status-error|ant-form-item-has-error)$/i.test(
                cls
              ) ||
              /(?:^|[-_])(?:input|field|form|control|select|text|textarea|validation|border|ring|outline)[-_](?:error|invalid|danger)(?:$|[-_])/i.test(
                cls
              ) ||
              /(?:^|[-_])(?:error|err|red)[-_](?:border|ring|outline|field|input|control)(?:$|[-_])/i.test(
                cls
              ) ||
              /^(?:border|ring|outline)[-_]red(?:[-_]\d+)?$/i.test(cls)
            if (matched) return `Validation error class (${cls})`
          }
          return ''
        }

        const inspectControlVisualError = (ctrl: Element): string => {
          const direct = hasErrorClassOrAttr(ctrl, false) || hasRedBorderOrOutline(ctrl)
          if (direct) return direct
          let cur: Element | null = ctrl.parentElement
          for (let depth = 0; depth < 3 && cur; depth++, cur = cur.parentElement) {
            if (
              cur === document.body ||
              cur === document.documentElement ||
              cur.matches('form, [role="dialog"], [role="alertdialog"], .modal, .modal-content, .modal-dialog')
            ) {
              break
            }
            if (cur.querySelectorAll('input:not([type="hidden"]), select, textarea').length !== 1) {
              break
            }
            const wrapErr = hasErrorClassOrAttr(cur, true) || hasRedBorderOrOutline(cur)
            if (wrapErr) return wrapErr
            const proxy = cur.querySelector('.select2-selection, .MuiOutlinedInput-notchedOutline')
            if (proxy && isElVisible(proxy)) {
              const proxyErr = hasErrorClassOrAttr(proxy, true) || hasRedBorderOrOutline(proxy)
              if (proxyErr) return proxyErr
            }
          }
          return ''
        }

        const captureWizardState = (root: Element | null): WizardSnapshot => {
          const searchRoot = root || document
          let stepLabel = ''
          let activeStepIdx = -1

          const activeStepNodes = Array.from(
            searchRoot.querySelectorAll(
              '[aria-current="step"], .step.active, .step.current, .stepper .active, .wizard-step.active, .wizard .current, .bs-stepper .step.active, .ant-steps-item-process, .MuiStepLabel-label.Mui-active'
            )
          ).filter(isElVisible)
          if (activeStepNodes.length > 0) {
            const node = activeStepNodes[0]
            stepLabel = (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
            const parent = node.parentElement
            if (parent) {
              activeStepIdx = Array.from(parent.children).indexOf(node)
            }
          }

          if (!stepLabel) {
            const headingStep = Array.from(
              searchRoot.querySelectorAll('h1, h2, h3, h4, legend, [class*="step" i]')
            )
              .filter(isElVisible)
              .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
              .find((t) => /\bstep\s*\d+(?:\s*(?:of|\/)\s*\d+)?\b/i.test(t) && t.length <= 80)
            if (headingStep) stepLabel = headingStep
          }

          let urlStepKey = ''
          try {
            const u = new URL(window.location.href)
            const stepParam =
              u.searchParams.get('step') ||
              u.searchParams.get('stage') ||
              u.searchParams.get('wizard_step') ||
              ''
            const hashStep = /^#?step[-_]?(\d+)/i.exec(u.hash || '')?.[1] || ''
            urlStepKey = stepParam || hashStep
          } catch {
            urlStepKey = ''
          }
          return { stepLabel, activeStepIdx, urlStepKey }
        }

        const collectScopeTexts = (root: Element | null): string[] => {
          if (!root) return []
          const texts: string[] = []
          const seen = new Set<string>()
          const nodes = root.querySelectorAll('span, p, small, div, li, em, strong, label')
          for (const node of Array.from(nodes)) {
            if (node.closest('button, a, script, style, noscript, svg, option')) continue
            if (node.children.length > 2) continue
            if (!isElVisible(node)) continue
            const t = (node.textContent || '').replace(/\s+/g, ' ').trim()
            if (t.length < 4 || t.length > 200 || /^[*\s]+$/.test(t)) continue
            const key = t.toLowerCase()
            if (seen.has(key)) continue
            seen.add(key)
            texts.push(t)
            if (texts.length >= 120) break
          }
          return texts
        }

        let el = document.querySelector(sel) as
          | HTMLInputElement
          | HTMLSelectElement
          | HTMLTextAreaElement
          | null
        if (!el && fallbackSel && !fallbackSel.includes(':has-text(')) {
          const fb = document.querySelector(fallbackSel) as
            | HTMLInputElement
            | HTMLSelectElement
            | HTMLTextAreaElement
            | null
          if (fb && isElVisible(fb)) {
            const idMatch = sel.match(/^\[data-std-id="([^"]+)"\]$/)
            if (idMatch) fb.setAttribute('data-std-id', idMatch[1])
            el = fb
          }
        }

        const scopeRoot =
          el?.closest(
            'form, [role="dialog"], [role="alertdialog"], .modal, .modal-content, .modal-dialog, [class*="modal" i], [class*="popup" i], [class*="dialog" i]'
          ) ||
          document.querySelector('form') ||
          null
        const controlSet = new Set<Element>()
        const controlSelector =
          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea'
        if (scopeRoot) {
          for (const c of Array.from(scopeRoot.querySelectorAll(controlSelector))) {
            if (isElVisible(c)) controlSet.add(c)
          }
        }
        for (const c of Array.from(document.querySelectorAll('[data-std-id]'))) {
          if (c.matches(controlSelector) && isElVisible(c)) {
            controlSet.add(c)
          }
        }

        if (evalMode === 'pre') {
          for (const old of Array.from(document.querySelectorAll('[data-std-pre-dialog]'))) {
            old.removeAttribute('data-std-pre-dialog')
          }
          for (const old of Array.from(document.querySelectorAll('[data-std-pre-err]'))) {
            old.removeAttribute('data-std-pre-err')
          }
          for (const old of Array.from(document.querySelectorAll('[data-std-pre-native-invalid]'))) {
            old.removeAttribute('data-std-pre-native-invalid')
          }
          const preDialogSel = explicitModalSel
            ? `[role="dialog"], [role="alertdialog"], .modal.show, .modal, .jconfirm.jconfirm-open, .swal2-container, ${explicitModalSel}`
            : '[role="dialog"], [role="alertdialog"], .modal.show, .modal, .jconfirm.jconfirm-open, .swal2-container'
          for (const m of Array.from(document.querySelectorAll(preDialogSel))) {
            if (!m.matches('html, body, header, nav, footer, main') && isDialogVisible(m)) {
              m.setAttribute('data-std-pre-dialog', '1')
            }
          }
          for (const ctrl of Array.from(controlSet)) {
            if (inspectControlVisualError(ctrl)) {
              ctrl.setAttribute('data-std-pre-err', '1')
            }
            const htmlCtrl = ctrl as HTMLInputElement
            if (htmlCtrl.validity && !htmlCtrl.validity.valid) {
              ctrl.setAttribute('data-std-pre-native-invalid', '1')
            }
          }
          return {
            pre: {
              wizard: captureWizardState(scopeRoot),
              scopeTexts: collectScopeTexts(scopeRoot),
            },
            post: null,
          }
        }

        const nativeInvalid = el && 'validity' in el && el.validity ? !el.validity.valid : false
        let nativeMsg = (el && 'validationMessage' in el ? el.validationMessage : '') || ''
        let newFormNativeInvalid = false
        for (const ctrl of Array.from(controlSet)) {
          const htmlCtrl = ctrl as HTMLInputElement
          if (htmlCtrl.disabled || !htmlCtrl.validity || htmlCtrl.validity.valid) continue
          if (!ctrl.hasAttribute('data-std-pre-native-invalid')) {
            newFormNativeInvalid = true
            if (!nativeMsg && htmlCtrl.validationMessage) {
              nativeMsg = htmlCtrl.validationMessage
            }
            break
          }
        }

        const ariaInvalid = el?.getAttribute('aria-invalid') === 'true'
        const elStillVisible = Boolean(
          el &&
          window.getComputedStyle(el).display !== 'none' &&
          window.getComputedStyle(el).visibility !== 'hidden' &&
          el.getBoundingClientRect().height > 0
        )

        const preTextSet = new Set(preScopeTexts.map((t) => t.toLowerCase()))

        const findFieldGroup = (node: Element): Element | null => {
          const explicit = node.closest(
            '.form-group, .form-field, .field, .mb-3, .mb-4, .col, td, fieldset, .ant-form-item, .MuiFormControl-root, .v-input, .input-field'
          )
          if (explicit && explicit.querySelectorAll('input:not([type="hidden"]), select, textarea').length <= 2) {
            return explicit
          }
          let cur: Element | null = node.parentElement
          let best: Element | null = node.parentElement
          for (let depth = 0; depth < 3 && cur; depth++, cur = cur.parentElement) {
            if (
              cur === document.body ||
              cur === document.documentElement ||
              cur.matches('form, [role="dialog"], [role="alertdialog"], .modal, .modal-content, .modal-dialog')
            ) {
              break
            }
            if (cur.querySelectorAll('input:not([type="hidden"]), select, textarea').length !== 1) {
              break
            }
            best = cur
          }
          return best
        }

        let fieldError = ''
        if (el) {
          const describedBy = el.getAttribute('aria-describedby')
          if (describedBy) {
            for (const id of describedBy.split(/\s+/)) {
              const node = document.getElementById(id)
              if (!node || !isElVisible(node)) continue
              const t = (node.textContent || '').replace(/\s+/g, ' ').trim()
              if (t.length < 4) continue
              // Ignore permanent neutral helper hints unless the field is invalid or text carries error signals
              const nodeStyle = window.getComputedStyle(node)
              const looksLikeErr =
                ariaInvalid ||
                Boolean(hasErrorClassOrAttr(node, false)) ||
                isRedErrorColor(nodeStyle.color) ||
                inlineErrRe.test(t) ||
                !preTextSet.has(t.toLowerCase())
              if (looksLikeErr) {
                fieldError = t.slice(0, 160)
                break
              }
            }
          }
          if (!fieldError) {
            const group = findFieldGroup(el)
            const errSel = [
              '.invalid-feedback',
              '.error-message',
              '.form-error',
              '.field-error',
              '.validation-error',
              '.parsley-errors-list li',
              '.parsley-required',
              'label.error',
              'span.error',
              'p.error',
              'div.error',
              'small.error',
              'em.error',
              'small.text-danger',
              'p.text-danger',
              'span.text-danger',
              'div.text-danger',
              'label.text-danger',
              '.MuiFormHelperText-root.Mui-error',
              '.ant-form-item-explain-error',
              '.v-messages__message',
              '[class*="text-red-"]',
              '[class*="text-rose-"]',
              '[class*="error-msg"]',
              '[class*="error-text"]',
              '[id$="-error"]',
              '[id$="_error"]',
              '[role="alert"]',
            ].join(', ')
            const errNodes = group ? Array.from(group.querySelectorAll(errSel)) : []
            for (const errNode of errNodes) {
              if (errNode.closest('button, a') || !isElVisible(errNode)) continue
              const t = (errNode.textContent || '').replace(/\s+/g, ' ').trim()
              if (t.length >= 4 && !/^[*\s]+$/.test(t)) {
                fieldError = t.slice(0, 160)
                break
              }
            }
            if (!fieldError && group) {
              for (const node of Array.from(group.querySelectorAll('span, p, small, div, li, em'))) {
                if (node.closest('button, a, label') || node.children.length > 2 || !isElVisible(node)) {
                  continue
                }
                const t = (node.textContent || '').replace(/\s+/g, ' ').trim()
                if (t.length < 4 || t.length > 160 || /^[*\s]+$/.test(t)) continue
                const isRed = isRedErrorColor(window.getComputedStyle(node).color)
                if ((isRed || !preTextSet.has(t.toLowerCase())) && inlineErrRe.test(t)) {
                  fieldError = t.slice(0, 160)
                  break
                }
              }
            }
          }
        }

        // Catch newly rendered plain-text inline validation errors anywhere inside the active form scope
        let newInlineTextError = ''
        const postScopeTexts = collectScopeTexts(scopeRoot)
        for (const txt of postScopeTexts) {
          if (preTextSet.has(txt.toLowerCase())) continue
          if (positiveOnlyRe.test(txt) && !inlineErrRe.test(txt)) continue
          if (inlineErrRe.test(txt)) {
            newInlineTextError = txt.slice(0, 160)
            break
          }
        }

        const targetVisualError =
          el && elStillVisible && el.matches(controlSelector) ? inspectControlVisualError(el) : ''
        const targetHadPreErr = Boolean(el?.hasAttribute('data-std-pre-err'))

        let newControlVisualError = ''
        let anyControlVisualError = ''
        for (const ctrl of Array.from(controlSet)) {
          if ((ctrl as HTMLInputElement).disabled) continue
          const err = inspectControlVisualError(ctrl)
          if (!err) continue
          if (!anyControlVisualError) anyControlVisualError = err
          if (!ctrl.hasAttribute('data-std-pre-err') && !newControlVisualError) {
            newControlVisualError = err
          }
        }

        const postWizard = captureWizardState(scopeRoot)
        const wizardStepAdvanced = Boolean(
          (preWizard.stepLabel && postWizard.stepLabel && postWizard.stepLabel !== preWizard.stepLabel) ||
          (preWizard.activeStepIdx >= 0 &&
            postWizard.activeStepIdx >= 0 &&
            postWizard.activeStepIdx !== preWizard.activeStepIdx) ||
          (preWizard.urlStepKey && postWizard.urlStepKey && postWizard.urlStepKey !== preWizard.urlStepKey)
        )

        const visibleDialogs = Array.from(
          document.querySelectorAll(
            '[role="dialog"], [role="alertdialog"], .modal.show, .jconfirm.jconfirm-open, .swal2-container'
          )
        ).filter(isDialogVisible)

        const newlyOpenedDialogs = visibleDialogs.filter(
          (m) => !m.hasAttribute('data-std-pre-dialog') && !(el && m.contains(el))
        )
        const topDialogs = newlyOpenedDialogs.filter(
          (m) => !newlyOpenedDialogs.some((other) => other !== m && other.contains(m))
        )
        const alertDialogs = newlyOpenedDialogs.filter((m) =>
          m.matches('.swal2-container, .jconfirm.jconfirm-open, [role="alertdialog"]')
        )

        const errorDialogTextRe =
          /\b(required|invalid|error|please\s+enter|please\s+fill|please\s+select|must\s+be|must\s+match|do\s+not\s+match|does\s+not\s+match|cannot\s+be\s+empty|valid\s+email|mismatch|too\s+short|field\s+is\s+required)\b/i
        const successDialogTextRe = /\b(success|submitted|thank\s+you|confirm\s+submit|proceed\s+to\s+next)\b/i

        let validationDialogText = ''
        for (const dlg of alertDialogs) {
          const txt = (dlg.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180)
          const hasErrorIconOrClass = Boolean(
            dlg.querySelector('.swal2-icon-error, .swal2-icon-warning, .alert-danger') ||
            dlg.matches('.jconfirm-type-red, .jconfirm-type-orange')
          )
          if (
            (hasErrorIconOrClass || errorDialogTextRe.test(txt)) &&
            !successDialogTextRe.test(txt)
          ) {
            validationDialogText = txt || 'Validation alert dialog displayed'
            break
          }
        }

        const confirmModalOpen =
          !validationDialogText && (alertDialogs.length > 0 || topDialogs.length > 0)

        return {
          pre: { wizard: preWizard, scopeTexts: preScopeTexts },
          post: {
            url: window.location.href,
            nativeInvalid,
            newFormNativeInvalid,
            nativeMsg,
            ariaInvalid,
            fieldError,
            newInlineTextError,
            targetVisualError,
            newControlVisualError,
            anyControlVisualError,
            targetHadPreErr,
            elStillVisible,
            wizardStepAdvanced,
            validationDialogText,
            confirmModalOpen,
          },
        }
      },
      {
        evalMode: mode,
        sel: targetSelector,
        fallbackSel: targetFallbackSelector,
        explicitModalSel: EXPLICIT_MODAL_SELECTOR,
        preWizard: preSnap.wizard,
        preScopeTexts: preSnap.scopeTexts,
        inlineErrSource: INLINE_VALIDATION_RE.source,
        positiveSource: POSITIVE_ONLY_RE.source,
      }
    )
    .catch(() => null)
}

// --- Submission Verification ---

/** Submits (or blurs) a control under test, observes DOM & XHR/fetch responses, and classifies Pass/Fail/Skipped. */
export async function checkSubmissionBlocked(
  page: Page,
  submitSelector: string,
  targetSelector: string,
  startUrl: string,
  opts: CheckSubmissionBlockedOptions = {}
): Promise<CheckSubmissionBlockedResult> {
  const waitMs = opts.waitMs ?? 260
  const basePollMs = Math.max(waitMs, 1200)
  const maxInFlightMs = 2600
  const postResponseSettleMs = 650
  const acceptAuthRejection = Boolean(opts.acceptAuthRejection)
  const fallbackSel = opts.targetFallbackSelector || null

  const readNetState = (): ProbeNetworkState => {
    if (opts.readNetworkProbe) return opts.readNetworkProbe()
    const legacyHit = opts.consumeInterceptedSubmit?.() ?? null
    return { ...EMPTY_NET_STATE, blockedSubmit: legacyHit }
  }

  const [isSubmitDisabled, preSnapWrap, preFeedback] = await Promise.all([
    isSubmitControlDisabled(page, submitSelector),
    evaluateFieldDomSnap(page, 'pre', targetSelector, fallbackSel, EMPTY_PRE_SNAP),
    collectFeedback(page),
  ])
  const preSnap = preSnapWrap?.pre ?? EMPTY_PRE_SNAP
  const preSuccessSet = new Set(preFeedback.successes.map(normFeedbackMsg))
  const baselineErrSet = new Set((opts.baseline?.baselineErrors ?? []).map(normFeedbackMsg))
  const startPathNorm = normalizePath(startUrl)

  try {
    opts.resetNetworkProbe?.()
    if (!opts.readNetworkProbe) opts.consumeInterceptedSubmit?.()

    if (!isSubmitDisabled) {
      await visibleLocator(page, submitSelector).click({ timeout: 2000 }).catch(() => {})
    } else {
      await safeBlur(page, targetSelector)
    }

    // Brief yield lets synchronous/microtask fetch() or $.ajax() handlers register as in-flight before first poll
    await page.waitForTimeout(70).catch(() => {})

    let netState: ProbeNetworkState = EMPTY_NET_STATE
    let fieldState: FieldStateSnap | null = null
    let pageErrors: string[] = []
    let pageSuccesses: string[] = []
    let submitNowDisabled = isSubmitDisabled
    let sawReloadDuringPoll = false
    const pollStart = Date.now()

    while (true) {
      netState = readNetState()
      if (netState.blockedSubmit) break

      const [snapRes, feedback, nowDisabled] = await Promise.all([
        evaluateFieldDomSnap(page, 'post', targetSelector, fallbackSel, preSnap),
        collectFeedback(page),
        isSubmitControlDisabled(page, submitSelector),
      ])
      fieldState = snapRes?.post ?? null
      pageErrors = feedback.errors
      pageSuccesses = feedback.successes
      submitNowDisabled = nowDisabled

      netState = readNetState()
      if (netState.blockedSubmit) break

      if (!fieldState) {
        await page.waitForLoadState('domcontentloaded', { timeout: 1500 }).catch(() => {})
        if (opts.restampList?.length) {
          await restampStdControls(page, opts.restampList)
        }
        sawReloadDuringPoll = true
        netState = readNetState()
        if (netState.blockedSubmit) break
        if (normalizePath(page.url()) !== startPathNorm) break
        if (Date.now() - pollStart >= maxInFlightMs) break
        continue
      }

      const urlNavigated = normalizePath(fieldState.url) !== startPathNorm
      const newPageErrors = pageErrors.filter((e) => !baselineErrSet.has(normFeedbackMsg(e)))
      const newSuccesses = pageSuccesses.filter(
        (s) => !preSuccessSet.has(normFeedbackMsg(s)) && !ERROR_FEEDBACK_RE.test(s)
      )
      const newlyDisabled = Boolean(
        opts.baseline && !opts.baseline.submitDisabledAtBaseline && submitNowDisabled
      )
      const visualError =
        fieldState.targetVisualError ||
        fieldState.newControlVisualError ||
        (!opts.baseline ? fieldState.anyControlVisualError : '')
      const hasImmediateVisualError =
        Boolean(fieldState.newControlVisualError) ||
        Boolean(fieldState.targetVisualError && !fieldState.targetHadPreErr)
      const hasDomValidationErr =
        fieldState.nativeInvalid ||
        fieldState.newFormNativeInvalid ||
        fieldState.ariaInvalid ||
        Boolean(fieldState.fieldError) ||
        Boolean(fieldState.newInlineTextError) ||
        hasImmediateVisualError ||
        newPageErrors.length > 0 ||
        Boolean(fieldState.validationDialogText)
      const hasDomProgression =
        urlNavigated ||
        !fieldState.elStillVisible ||
        fieldState.wizardStepAdvanced ||
        fieldState.confirmModalOpen ||
        newSuccesses.length > 0

      const elapsedMs = Date.now() - pollStart
      if (urlNavigated || Boolean(fieldState.validationDialogText)) break

      // Wait for active XHR/fetch requests to complete before judging pre-existing or partial DOM state
      if (netState.inFlightCount > 0 && elapsedMs < maxInFlightMs) {
        await page.waitForTimeout(90).catch(() => {})
        continue
      }

      if (hasDomProgression) break

      const xhrErr = findValidationResponse(netState.responses, acceptAuthRejection)
      const pos2xx = findPositiveSubmitResponse(netState.responses)
      const waitingForPositiveUi =
        netState.lastResponseAt > 0 &&
        !xhrErr &&
        Boolean(pos2xx) &&
        Date.now() - netState.lastResponseAt < 350

      if (!waitingForPositiveUi) {
        if (hasDomValidationErr || newlyDisabled) break
        if (Boolean(visualError) && elapsedMs >= waitMs && netState.responses.length === 0) break
      }

      if (netState.lastResponseAt > 0) {
        if (Date.now() - netState.lastResponseAt >= postResponseSettleMs) break
      } else if (elapsedMs >= basePollMs) {
        break
      }

      await page.waitForTimeout(90).catch(() => {})
    }

    // 1. Hard-blocked sensitive endpoint: inconclusive/skipped, NEVER a major failure
    if (netState.blockedSubmit) {
      return {
        ok: false,
        blockedBySafetyGuard: true,
        reason: SAFETY_BLOCK_NOTE,
        pageError: null,
        advancedOrModal: false,
        reloaded: false,
      }
    }

    if (!fieldState) {
      const retrySnap = await evaluateFieldDomSnap(page, 'post', targetSelector, fallbackSel, preSnap)
      fieldState = retrySnap?.post ?? {
        url: page.url(),
        nativeInvalid: false,
        newFormNativeInvalid: false,
        nativeMsg: '',
        ariaInvalid: false,
        fieldError: '',
        newInlineTextError: '',
        targetVisualError: '',
        newControlVisualError: '',
        anyControlVisualError: '',
        targetHadPreErr: false,
        elStillVisible: false,
        wizardStepAdvanced: false,
        validationDialogText: '',
        confirmModalOpen: false,
      }
      if (pageErrors.length === 0 && pageSuccesses.length === 0) {
        const fb = await collectFeedback(page)
        pageErrors = fb.errors
        pageSuccesses = fb.successes
      }
    }

    const sawDocReload = sawReloadDuringPoll || netState.sawDocumentReload

    // 2. Explicit validation alert/error dialog (e.g. SweetAlert2 error popup)
    if (fieldState.validationDialogText) {
      await dismissAlertPopup(page)
      return {
        ok: true,
        reason: fieldState.validationDialogText,
        pageError: fieldState.validationDialogText,
        reloaded: sawDocReload,
      }
    }

    // 3. Genuine acceptance / progression (real validation bug)
    const urlNavigated = normalizePath(fieldState.url) !== startPathNorm
    if (urlNavigated || !fieldState.elStillVisible || fieldState.wizardStepAdvanced || fieldState.confirmModalOpen) {
      const recovery = await recoverFormView(page, startUrl, targetSelector, {
        urlNavigated,
        confirmModalOpen: fieldState.confirmModalOpen,
        startedInModal: Boolean(opts.startedInModal),
        restampList: opts.restampList,
      })
      const reason = urlNavigated
        ? `Form submitted and navigated to ${fieldState.url}`
        : fieldState.wizardStepAdvanced
          ? 'Form advanced to the next wizard step despite invalid input'
          : 'Form advanced, closed, or opened a confirmation dialog despite invalid input'
      return {
        ok: false,
        reason,
        pageError: pageErrors[0] || null,
        advancedOrModal: true,
        reloaded: recovery.reloaded || sawDocReload,
      }
    }

    const newPageError = pageErrors.find((e) => !baselineErrSet.has(normFeedbackMsg(e))) || null
    const topPageError = newPageError || pageErrors[0] || null
    const newSuccessMsg =
      pageSuccesses.find((s) => !preSuccessSet.has(normFeedbackMsg(s)) && !ERROR_FEEDBACK_RE.test(s)) ||
      null
    const xhrValidation = findValidationResponse(netState.responses, acceptAuthRejection)
    const visualError =
      fieldState.targetVisualError ||
      fieldState.newControlVisualError ||
      (!opts.baseline ? fieldState.anyControlVisualError : '')

    // 3c. Positive success toast/message with no validation error
    if (
      newSuccessMsg &&
      !newPageError &&
      !fieldState.fieldError &&
      !fieldState.newInlineTextError &&
      !xhrValidation
    ) {
      return {
        ok: false,
        reason: `Form accepted invalid input and showed success feedback ("${newSuccessMsg.slice(0, 120)}")`,
        pageError: null,
        advancedOrModal: false,
        reloaded: sawDocReload,
      }
    }

    // 4. Confirmed validation block (HTML5 native, DOM inline/toast/visual error, or XHR 400/422/200-error)
    if (
      fieldState.nativeInvalid ||
      fieldState.newFormNativeInvalid ||
      fieldState.ariaInvalid ||
      fieldState.fieldError ||
      fieldState.newInlineTextError ||
      visualError ||
      newPageError
    ) {
      const signal =
        fieldState.fieldError ||
        fieldState.newInlineTextError ||
        newPageError ||
        visualError ||
        fieldState.nativeMsg ||
        (fieldState.ariaInvalid ? 'aria-invalid="true"' : 'Native validation blocked')
      return { ok: true, reason: signal, pageError: topPageError, reloaded: sawDocReload }
    }

    if (xhrValidation) {
      return {
        ok: true,
        reason: `Server rejected invalid input (HTTP ${xhrValidation.response.status}: ${xhrValidation.message})`,
        pageError: xhrValidation.message,
        reloaded: sawDocReload,
      }
    }

    const effectiveDisabled = submitNowDisabled || isSubmitDisabled
    const newlyDisabledByMutation = Boolean(
      opts.baseline && !opts.baseline.submitDisabledAtBaseline && effectiveDisabled
    )
    if (newlyDisabledByMutation) {
      return {
        ok: true,
        reason: 'Submit control dynamically disabled when field became invalid/empty',
        pageError: topPageError,
        reloaded: sawDocReload,
      }
    }

    if (opts.allowAlreadyDisabledSubmit && effectiveDisabled) {
      return {
        ok: true,
        reason: topPageError || 'Submit control is disabled while required fields are empty',
        pageError: topPageError,
        reloaded: sawDocReload,
      }
    }

    if (!opts.baseline && !effectiveDisabled && topPageError) {
      return { ok: true, reason: topPageError, pageError: topPageError, reloaded: sawDocReload }
    }

    // 5. Clean positive 2xx XHR/fetch submission with zero DOM or payload validation errors (real bug)
    const positiveSubmit = findPositiveSubmitResponse(netState.responses)
    if (positiveSubmit) {
      return {
        ok: false,
        reason: `Form accepted invalid input (${positiveSubmit.method} ${positiveSubmit.url} returned HTTP ${positiveSubmit.status} with no validation error)`,
        pageError: topPageError,
        advancedOrModal: false,
        reloaded: sawDocReload,
      }
    }

    // 6. Form did not advance, succeed, or return a positive 2xx — mark inconclusive to avoid false major bugs
    const reason = effectiveDisabled
      ? 'Submit stayed disabled (likely due to another unmet control) and no field-level validation message appeared'
      : 'Form did not advance or submit, and no visible validation error was detected'
    return {
      ok: false,
      inconclusive: true,
      reason,
      pageError: topPageError,
      advancedOrModal: false,
      reloaded: sawDocReload,
    }
  } finally {
    await page
      .evaluate(() => {
        for (const node of Array.from(document.querySelectorAll('[data-std-pre-dialog]'))) {
          node.removeAttribute('data-std-pre-dialog')
        }
        for (const node of Array.from(document.querySelectorAll('[data-std-pre-err]'))) {
          node.removeAttribute('data-std-pre-err')
        }
        for (const node of Array.from(document.querySelectorAll('[data-std-pre-native-invalid]'))) {
          node.removeAttribute('data-std-pre-native-invalid')
        }
      })
      .catch(() => {})
  }
}

// --- Post-Run Restoration & Cleanup ---

/** Restores all touched inputs, selects, checkboxes, and file inputs back to their pre-audit values. */
export async function restoreFormControls(opts: RestoreControlsOptions): Promise<boolean> {
  const {
    page,
    fields,
    selects,
    checkboxes,
    restampList,
    originalInputValues,
    touchedSelects,
    touchedCheckboxes,
    touchedFiles,
    hadPreFilledData,
    fileSnapshots,
  } = opts

  if (fields.length > 0 && !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }
  await restampStdControls(page, restampList)
  await page.keyboard.press('Escape').catch(() => { })
  let allFieldsRestored = true
  for (const f of fields) {
    const targetVal = originalInputValues.get(f.selector) ?? f.initialValue
    const filled = await safeFill(page, f.selector, targetVal)
    let currentVal = filled ? await safeInputValue(page, f.selector) : null
    if (!filled || currentVal !== targetVal) {
      const fallbackApplied = await page
        .evaluate(
          ({ sel, fallbackSel, val }) => {
            const el = (document.querySelector(sel) ||
              (fallbackSel && !fallbackSel.includes(':has-text(') && !fallbackSel.includes(':nth-of-type(')
                ? document.querySelector(fallbackSel)
                : null)) as HTMLInputElement | HTMLTextAreaElement | null
            if (!el) return false
            const proto =
              el.tagName.toLowerCase() === 'textarea'
                ? HTMLTextAreaElement.prototype
                : HTMLInputElement.prototype
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
            if (setter) setter.call(el, val)
            else el.value = val
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
            el.dispatchEvent(new Event('blur', { bubbles: true }))
            return el.value === val
          },
          { sel: f.selector, fallbackSel: f.fallbackSelector, val: targetVal }
        )
        .catch(() => false)
      currentVal = await safeInputValue(page, f.selector)
      if (!fallbackApplied || currentVal !== targetVal) {
        allFieldsRestored = false
      }
    }
  }
  for (const s of selects) {
    if (touchedSelects.has(s.selector) && s.initialIndex >= 0) {
      await safeSelectIndex(page, s.selector, s.initialIndex)
    }
  }
  for (const cb of checkboxes) {
    if (touchedCheckboxes.has(cb.selector)) {
      await safeSetChecked(page, cb.selector, cb.initialChecked)
    }
  }
  for (const sel of touchedFiles) {
    const snap = hadPreFilledData ? fileSnapshots.get(sel) : undefined
    if (snap && snap.length > 0) {
      await page.locator(sel).first().setInputFiles(snap).catch(() => { })
    } else {
      await page
        .locator(sel)
        .first()
        .evaluate((el) => {
          ; (el as HTMLInputElement).value = ''
        })
        .catch(() => { })
    }
  }
  if (fields[0]) await safeBlur(page, fields[0].selector)
  return allFieldsRestored
}

/** Resets modal scroll containers to top and scrolls the first form control back into view. */
export async function scrollFormToTop(
  page: Page,
  fields: FormField[],
  selects: SelectControl[],
  inModal: boolean
): Promise<void> {
  const firstControlSel = fields[0]?.selector || selects[0]?.selector || null
  await page
    .evaluate(
      ({ isModal, firstSel, explicitSel, fallbackSel }) => {
        if (isModal) {
          const modals = Array.from(
            document.querySelectorAll(`${explicitSel}, ${fallbackSel}`)
          ).filter((m) => {
            const s = window.getComputedStyle(m)
            return (
              m.getAttribute('aria-hidden') !== 'true' &&
              s.display !== 'none' &&
              s.visibility !== 'hidden' &&
              m.getBoundingClientRect().height > 60
            )
          })
          const active = modals[modals.length - 1]
          if (active) {
            const scrollables = [active, ...Array.from(active.querySelectorAll('*'))].filter((n) => {
              const s = window.getComputedStyle(n)
              return (
                (s.overflowY === 'auto' || s.overflowY === 'scroll') &&
                n.scrollHeight > n.clientHeight + 10
              )
            })
            for (const sc of scrollables) sc.scrollTop = 0
          }
        }
        if (firstSel) {
          const firstEl = document.querySelector(firstSel)
          if (firstEl) {
            firstEl.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior })
          }
        }
      },
      {
        isModal: inModal,
        firstSel: firstControlSel,
        explicitSel: EXPLICIT_MODAL_SELECTOR,
        fallbackSel: FALLBACK_MODAL_SELECTOR,
      }
    )
    .catch(() => { })
}

/** Detects stuck full-screen loaders or busy spinners left behind after negative submit tests. */
export async function hasStuckLoadingOverlay(page: Page): Promise<boolean> {
  return page
    .evaluate((explicitModalSel) => {
      const isVis = (el: Element): boolean => {
        if (el.closest('[hidden], .d-none, .hidden')) return false
        const s = window.getComputedStyle(el)
        if (
          s.display === 'none' ||
          s.visibility === 'hidden' ||
          parseFloat(s.opacity || '1') <= 0.05
        ) {
          return false
        }
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && r.top < window.innerHeight && r.bottom > 0
      }
      const ignoreRe = /(upload|download|lazy|crop|avatar|carousel|slider)/i
      const loaderEls = Array.from(
        document.querySelectorAll(
          '.loader, .loading, .spinner, .preloader, [aria-busy="true"], .loading-overlay, .loader-overlay, .page-loader'
        )
      )
      for (const el of loaderEls) {
        const tag = el.tagName.toLowerCase()
        if (['script', 'style', 'link', 'input', 'label'].includes(tag)) continue
        if (
          el.querySelectorAll('input, select, textarea').length > 0 &&
          el.getAttribute('aria-busy') !== 'true'
        ) {
          continue
        }
        const meta = `${typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''} ${el.id || ''}`
        if (el.getAttribute('aria-busy') !== 'true' && ignoreRe.test(meta)) continue
        if (!isVis(el)) continue
        const r = el.getBoundingClientRect()
        const s = window.getComputedStyle(el)
        if (
          el.getAttribute('aria-busy') === 'true' ||
          s.position === 'fixed' ||
          (r.width >= window.innerWidth * 0.5 && r.height >= window.innerHeight * 0.5) ||
          (r.width >= 16 && r.height >= 16)
        ) {
          return true
        }
      }

      const allOverlays = Array.from(document.querySelectorAll('div, section, aside, span'))
      for (const el of allOverlays) {
        if (['HTML', 'BODY'].includes(el.tagName) || ['root', '__next', 'app'].includes(el.id)) continue
        if (el.matches(explicitModalSel) || el.querySelector(explicitModalSel)) continue
        if (el.querySelector('input:not([type="hidden"]), select, textarea')) continue
        const s = window.getComputedStyle(el)
        if (s.position !== 'fixed' || s.pointerEvents === 'none') continue
        if (!isVis(el)) continue
        const r = el.getBoundingClientRect()
        if (r.width < window.innerWidth * 0.85 || r.height < window.innerHeight * 0.85) continue
        const bg = s.backgroundColor || ''
        const hasTranslucentBg =
          /^rgba\([^)]+,\s*0?\.\d+\s*\)$/i.test(bg) ||
          (bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)' && parseFloat(s.opacity || '1') < 1)
        const hasLoaderChild = Boolean(
          el.querySelector('.loader, .loading, .spinner, .preloader, [role="progressbar"], svg, img')
        )
        if (hasTranslucentBg || hasLoaderChild) return true
      }
      return false
    }, EXPLICIT_MODAL_SELECTOR)
    .catch(() => false)
}

/** Blurs the currently focused DOM element if it is not `<body>` or `<html>`. */
export async function blurActiveElement(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const active = document.activeElement as HTMLElement | null
      if (active && typeof active.blur === 'function' && active !== document.body && active !== document.documentElement) {
        active.blur()
      }
    })
    .catch(() => { })
}

/** Blurs the active element and strips all temporary `[data-std-*]` attributes from the DOM. */
export async function cleanupStandardMarkers(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const active = document.activeElement as HTMLElement | null
      if (active && typeof active.blur === 'function' && active !== document.body && active !== document.documentElement) {
        active.blur()
      }
      for (const node of Array.from(
        document.querySelectorAll('[data-std-id], [data-std-pre-dialog], [data-std-pre-err], [data-std-pre-native-invalid]')
      )) {
        node.removeAttribute('data-std-id')
        node.removeAttribute('data-std-pre-dialog')
        node.removeAttribute('data-std-pre-err')
        node.removeAttribute('data-std-pre-native-invalid')
      }
    })
    .catch(() => { })
}
