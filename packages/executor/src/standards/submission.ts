// Mutation-blocking route guard, submission-blocked verification loop, and post-audit state restoration.
// Edit this file when tuning route interception, visual/native error polling, form restoration, or overlay cleanup.
import type { Page, Route } from 'playwright'
import { EXPLICIT_MODAL_SELECTOR, FALLBACK_MODAL_SELECTOR } from '../autonomous/observe'
import {
  dismissAlertPopup,
  ensureFormAlive,
  isSubmitControlDisabled,
  readVisiblePageErrors,
  restampStdControls,
  safeBlur,
  safeFill,
  safeInputValue,
  safeSelectIndex,
  safeSetChecked,
  visibleLocator,
} from './controls'
import type {
  CheckboxControl,
  CheckSubmissionBlockedOptions,
  CheckSubmissionBlockedResult,
  FileSnapshot,
  FormField,
  InterceptedSubmitRequest,
  RestampItem,
  SelectControl,
} from './types'

// --- Types ---

export interface MutationGuard {
  setActive: (active: boolean) => void
  consumeInterceptedSubmit: () => InterceptedSubmitRequest | null
  uninstall: () => Promise<void>
}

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

type FieldStateSnap = {
  url: string
  nativeInvalid: boolean
  nativeMsg: string
  ariaInvalid: boolean
  fieldError: string
  targetVisualError: string
  newControlVisualError: string
  anyControlVisualError: string
  targetHadPreErr: boolean
  elStillVisible: boolean
  validationDialogText: string
  confirmModalOpen: boolean
}

// --- Mutation Route Guard ---

/** Installs a Playwright route guard that aborts same-origin mutating requests while negative checks are active. */
export async function installMutationGuard(page: Page, startUrl: string): Promise<MutationGuard> {
  let startOrigin = ''
  try {
    startOrigin = new URL(startUrl).origin
  } catch {
    startOrigin = ''
  }

  let guardMutations = false
  let interceptedSubmitReq: InterceptedSubmitRequest | null = null

  // Intercept live same-origin mutating requests while negative validation rules run (allow lookup/validate endpoints)
  const routeHandler = async (route: Route) => {
    if (!guardMutations) return route.fallback()
    const req = route.request()
    const method = req.method().toUpperCase()
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      return route.fallback()
    }
    let reqUrl: URL
    try {
      reqUrl = new URL(req.url())
    } catch {
      return route.fallback()
    }
    if (
      (startOrigin && reqUrl.origin !== startOrigin) ||
      /\b(validate|check|verify|lookup|search|autocomplete)\b/i.test(reqUrl.pathname)
    ) {
      return route.fallback()
    }
    interceptedSubmitReq = { method, url: req.url().slice(0, 160) }
    return route.abort('aborted')
  }

  await page.route('**/*', routeHandler)

  return {
    setActive(active: boolean) {
      guardMutations = active
    },
    consumeInterceptedSubmit() {
      const hit = interceptedSubmitReq
      interceptedSubmitReq = null
      return hit
    },
    async uninstall() {
      guardMutations = false
      await page.unroute('**/*', routeHandler).catch(() => { })
    },
  }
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

// --- Submission Verification ---

/** Submits (or blurs) a control under test and polls for validation feedback, intercepted live submits, or unintended navigation. */
export async function checkSubmissionBlocked(
  page: Page,
  submitSelector: string,
  targetSelector: string,
  startUrl: string,
  opts: CheckSubmissionBlockedOptions = {}
): Promise<CheckSubmissionBlockedResult> {
  const waitMs = opts.waitMs ?? 260
  const maxPollMs = Math.max(waitMs, 700)
  const isSubmitDisabled = await isSubmitControlDisabled(page, submitSelector)

  const runSnapEval = (mode: 'pre' | 'post'): Promise<FieldStateSnap | null> =>
    page
      .evaluate(
        ({ evalMode, sel, fallbackSel, explicitModalSel }) => {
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

          let el = document.querySelector(sel) as
            | HTMLInputElement
            | HTMLSelectElement
            | HTMLTextAreaElement
            | null
          if (!el && fallbackSel && !fallbackSel.includes(':has-text(') && !fallbackSel.includes(':nth-of-type(')) {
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
            ) || null
          const controlSet = new Set<Element>()
          const controlSelector =
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea'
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
            }
            return null
          }

          const nativeInvalid = el && 'validity' in el && el.validity ? !el.validity.valid : false
          const nativeMsg = (el && 'validationMessage' in el ? el.validationMessage : '') || ''
          const ariaInvalid = el?.getAttribute('aria-invalid') === 'true'
          const elStillVisible = Boolean(
            el &&
            window.getComputedStyle(el).display !== 'none' &&
            window.getComputedStyle(el).visibility !== 'hidden' &&
            el.getBoundingClientRect().height > 0
          )

          let fieldError = ''
          if (el) {
            const describedBy = el.getAttribute('aria-describedby')
            if (describedBy) {
              for (const id of describedBy.split(/\s+/)) {
                const node = document.getElementById(id)
                if (node) {
                  const s = window.getComputedStyle(node)
                  if (s.display !== 'none' && s.visibility !== 'hidden') {
                    const t = (node.textContent || '').replace(/\s+/g, ' ').trim()
                    if (t.length >= 4) {
                      fieldError = t.slice(0, 160)
                      break
                    }
                  }
                }
              }
            }
            if (!fieldError) {
              const group = el.closest('.form-group, .field, .mb-3, .col, td, fieldset') || el.parentElement
              const errNode = group?.querySelector(
                '.invalid-feedback, .error-message, .form-error, label.error, span.error, p.error, div.error, small.text-danger, p.text-danger, span.text-danger, [class*="text-red-"], [id$="-error"], [role="alert"]'
              )
              if (errNode && !errNode.closest('button, a')) {
                const s = window.getComputedStyle(errNode)
                const r = errNode.getBoundingClientRect()
                if (s.display !== 'none' && s.visibility !== 'hidden' && r.height > 0) {
                  const t = (errNode.textContent || '').replace(/\s+/g, ' ').trim()
                  if (t.length >= 4 && !/^[*\s]+$/.test(t)) {
                    fieldError = t.slice(0, 160)
                  }
                }
              }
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
            /\b(required|invalid|error|please\s+enter|please\s+fill|please\s+select|must\s+be|cannot\s+be\s+empty|valid\s+email|mismatch|too\s+short|field\s+is\s+required)\b/i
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
            url: window.location.href,
            nativeInvalid,
            nativeMsg,
            ariaInvalid,
            fieldError,
            targetVisualError,
            newControlVisualError,
            anyControlVisualError,
            targetHadPreErr,
            elStillVisible,
            validationDialogText,
            confirmModalOpen,
          }
        },
        {
          evalMode: mode,
          sel: targetSelector,
          fallbackSel: opts.targetFallbackSelector || null,
          explicitModalSel: EXPLICIT_MODAL_SELECTOR,
        }
      )
      .catch(() => null)

  await runSnapEval('pre')
  try {
    opts.consumeInterceptedSubmit?.()
    if (!isSubmitDisabled) {
      await visibleLocator(page, submitSelector).click({ timeout: 2000 }).catch(() => { })
    } else {
      await safeBlur(page, targetSelector)
    }

    const normalizePath = (rawUrl: string) => {
      try {
        return new URL(rawUrl).pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
      } catch {
        return rawUrl.split('?')[0].replace(/\/{2,}/g, '/')
      }
    }
    const baselineErrSet = new Set(opts.baseline?.baselineErrors ?? [])
    const startPathNorm = normalizePath(startUrl)

    let interceptedHit: InterceptedSubmitRequest | null = null
    let fieldState: FieldStateSnap | null = null
    let pageErrors: string[] = []
    let submitNowDisabled = isSubmitDisabled
    const pollStart = Date.now()
    const pollDeadline = pollStart + maxPollMs

    while (true) {
      interceptedHit = opts.consumeInterceptedSubmit?.() ?? null
      if (interceptedHit) break

      const [fs, errs, nowDisabled] = await Promise.all([
        runSnapEval('post'),
        readVisiblePageErrors(page),
        isSubmitControlDisabled(page, submitSelector),
      ])
      fieldState = fs
      pageErrors = errs
      submitNowDisabled = nowDisabled

      interceptedHit = opts.consumeInterceptedSubmit?.() ?? null
      if (interceptedHit) break

      if (!fieldState) {
        await page.waitForLoadState('domcontentloaded', { timeout: 1200 }).catch(() => { })
        interceptedHit = opts.consumeInterceptedSubmit?.() ?? null
        if (interceptedHit) break
        if (normalizePath(page.url()) !== startPathNorm) break
      } else {
        const hasNewPageError = pageErrors.some((e) => !baselineErrSet.has(e))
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
        const elapsedMs = Date.now() - pollStart
        if (
          normalizePath(fieldState.url) !== startPathNorm ||
          Boolean(fieldState.validationDialogText) ||
          fieldState.confirmModalOpen ||
          !fieldState.elStillVisible ||
          fieldState.nativeInvalid ||
          fieldState.ariaInvalid ||
          Boolean(fieldState.fieldError) ||
          hasImmediateVisualError ||
          (Boolean(visualError) && elapsedMs >= waitMs) ||
          hasNewPageError ||
          newlyDisabled
        ) {
          break
        }
      }

      if (Date.now() >= pollDeadline) break
      await page.waitForTimeout(90).catch(() => { })
    }

    if (interceptedHit) {
      return {
        ok: false,
        reason: `Form attempted live ${interceptedHit.method} submission to ${interceptedHit.url} despite invalid/empty input (intercepted safely)`,
        pageError: null,
        advancedOrModal: false,
        reloaded: false,
      }
    }

    if (!fieldState) {
      fieldState = (await runSnapEval('post')) ?? {
        url: page.url(),
        nativeInvalid: false,
        nativeMsg: '',
        ariaInvalid: false,
        fieldError: '',
        targetVisualError: '',
        newControlVisualError: '',
        anyControlVisualError: '',
        targetHadPreErr: false,
        elStillVisible: false,
        validationDialogText: '',
        confirmModalOpen: false,
      }
      if (pageErrors.length === 0) {
        pageErrors = await readVisiblePageErrors(page)
      }
    }

    if (fieldState.validationDialogText) {
      await dismissAlertPopup(page)
      return {
        ok: true,
        reason: fieldState.validationDialogText,
        pageError: fieldState.validationDialogText,
      }
    }

    if (normalizePath(fieldState.url) !== startPathNorm) {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => { })
      return {
        ok: false,
        reason: `Form submitted and navigated to ${fieldState.url}`,
        pageError: pageErrors[0] || null,
        advancedOrModal: true,
        reloaded: true,
      }
    }

    if (!fieldState.elStillVisible || fieldState.confirmModalOpen) {
      if (opts.startedInModal) {
        await dismissAlertPopup(page)
        return {
          ok: false,
          reason: 'Form advanced or opened a confirmation dialog despite invalid input',
          pageError: pageErrors[0] || null,
          advancedOrModal: true,
          reloaded: false,
        }
      }
      if (fieldState.confirmModalOpen) {
        await dismissAlertPopup(page)
      }
      if (!fieldState.elStillVisible) {
        const backBtn = page
          .locator(
            'button:has-text("Back"), button:has-text("Previous"), a:has-text("Back"), a:has-text("Previous"), [role="button"]:has-text("Back"), [role="button"]:has-text("Previous")'
          )
          .locator('visible=true')
          .first()
        if ((await backBtn.count().catch(() => 0)) > 0) {
          await backBtn.click({ timeout: 1500 }).catch(() => { })
          await page.waitForTimeout(250).catch(() => { })
          const restored = await visibleLocator(page, targetSelector)
            .isVisible({ timeout: 700 })
            .catch(() => false)
          if (restored) {
            return {
              ok: false,
              reason: 'Form advanced or opened a confirmation dialog despite invalid input',
              pageError: pageErrors[0] || null,
              advancedOrModal: true,
              reloaded: false,
            }
          }
        }
      }
      await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => { })
      return {
        ok: false,
        reason: 'Form advanced or opened a confirmation dialog despite invalid input',
        pageError: pageErrors[0] || null,
        advancedOrModal: true,
        reloaded: true,
      }
    }

    const newPageError = pageErrors.find((e) => !baselineErrSet.has(e)) || null
    const topPageError = newPageError || pageErrors[0] || null
    const visualError =
      fieldState.targetVisualError ||
      fieldState.newControlVisualError ||
      (!opts.baseline ? fieldState.anyControlVisualError : '')

    if (
      fieldState.nativeInvalid ||
      fieldState.ariaInvalid ||
      fieldState.fieldError ||
      visualError ||
      newPageError
    ) {
      const signal =
        fieldState.fieldError ||
        newPageError ||
        visualError ||
        fieldState.nativeMsg ||
        (fieldState.ariaInvalid ? 'aria-invalid="true"' : 'Native validation blocked')
      return { ok: true, reason: signal, pageError: topPageError }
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
      }
    }

    if (opts.allowAlreadyDisabledSubmit && effectiveDisabled) {
      return {
        ok: true,
        reason: topPageError || 'Submit control is disabled while required fields are empty',
        pageError: topPageError,
      }
    }

    if (!opts.baseline && !effectiveDisabled && topPageError) {
      return { ok: true, reason: topPageError, pageError: topPageError }
    }

    const reason = effectiveDisabled
      ? 'Submit stayed disabled (likely due to another unmet control) and no field-level validation message appeared'
      : 'No validation error message displayed on the website'
    return { ok: false, reason, pageError: topPageError }
  } finally {
    await page
      .evaluate(() => {
        for (const node of Array.from(document.querySelectorAll('[data-std-pre-dialog]'))) {
          node.removeAttribute('data-std-pre-dialog')
        }
        for (const node of Array.from(document.querySelectorAll('[data-std-pre-err]'))) {
          node.removeAttribute('data-std-pre-err')
        }
      })
      .catch(() => { })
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
      for (const node of Array.from(document.querySelectorAll('[data-std-id], [data-std-pre-dialog], [data-std-pre-err]'))) {
        node.removeAttribute('data-std-id')
        node.removeAttribute('data-std-pre-dialog')
        node.removeAttribute('data-std-pre-err')
      }
    })
    .catch(() => { })
}
