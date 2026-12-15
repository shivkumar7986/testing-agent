// Executes click actions with submit heuristics, disabled-CTA waits, overlay/hover fallbacks, popup handling, and post-click settlement.
// Edit this file when tuning final-submit detection, dropdown hover retries, same-origin popup redirects, or post-click modal/wizard waits.
import type { FrameLocator, Locator, Page, Request } from 'playwright'
import type { RecordedLocator } from '@testing-agent/shared'
import {
  EXPLICIT_MODAL_SELECTOR,
  FALLBACK_MODAL_SELECTOR,
  waitForAnimationsSettled,
  type Observation,
  type ObservedElement,
} from '../observe'
import {
  LOADER_OVERLAY_RE,
  collectVisibleFeedbackTexts,
  diagnoseInterceptor,
  emitPointerFeedback,
  hasVisibleLoader,
  normActOrigin,
  waitForActionSettled,
  waitForLoaderOverlayAndClick,
  waitForPostSubmitSettled,
  type ActOptions,
  type ActResult,
} from './dom'

// --- Types & Constants ---

interface ClickSubmitMeta {
  isNativeSubmit: boolean
  isLinkWithHref?: boolean
  inForm: boolean
  formFieldCount: number
  inCropOrAlertDialog: boolean
  hasWizardIndicator: boolean
  newTabHref?: string
  isModalOrToggleAnchor?: boolean
}

/** Input context passed from `act.ts` when executing a resolved click target. */
export interface ClickActionParams {
  page: Page
  loc: Locator
  elInfo?: ObservedElement
  obs: Observation
  baseUrl: string
  captured?: RecordedLocator
  label: string
  pointerLabel?: string
  actOpts?: ActOptions
}

const AUTH_LOGIN_LABEL_RE = /\b(log\s*in|sign\s*in)\b/i

const FINAL_SUBMIT_EXPLICIT_RE =
  /\b(register|join(?:\s+(?:epage|now|free|today|us))?|sign\s*up|get\s*started|submit(?:\s+application)?|send\s+application|apply\s+(?:temporary\s+details|details|for\s+this\s+job|changes|and\s+submit)|create\s+(?:account|user|profile)|finish|complete\s+(?:registration|application|order)|place\s+order|checkout|save\s+(?:profile|account|changes|user|form|application))\b/i

const NON_FINAL_ACTION_RE =
  /\b(add\s*image|crop|close|cancel|dismiss|preview|back|previous|apply\s*now|ok|confirm\s*crop|reset|clear)\b/i

const SEARCH_ACTION_RE = /\b(search|filter|find|go)\b/i

const MODAL_CLOSE_LABEL_RE =
  /\b(close|cancel|dismiss|add\s*image|crop|save\s*image|apply\s*(?:crop|filter|changes)|done)\b|×|✕/i

// --- Submit Classification ---

/** Returns true if clicking this control represents a final form submission rather than navigation, login, search, or wizard step. */
function isFinalSubmitClick(label: string, meta: ClickSubmitMeta): boolean {
  if (meta.inCropOrAlertDialog) return false
  if (AUTH_LOGIN_LABEL_RE.test(label)) return false
  if (meta.isLinkWithHref && /\b(sign\s*up|register|create\s*account|join(?:\s+\w+)?)\b/i.test(label)) {
    return false
  }
  if (SEARCH_ACTION_RE.test(label) || NON_FINAL_ACTION_RE.test(label)) return false
  if (/\b(apply\s*now|apply\s*filter|apply\s*crop)\b/i.test(label)) return false
  if (/\b(continue|next)\b/i.test(label)) {
    return Boolean(meta.isNativeSubmit && meta.formFieldCount >= 1 && !meta.hasWizardIndicator)
  }
  if (/\bsign\s*up\b/i.test(label) && (!meta.inForm || meta.formFieldCount < 2)) return false
  if (meta.isNativeSubmit && meta.formFieldCount >= 1) return true
  if (meta.inForm && meta.formFieldCount >= 1 && /\bapply\b/i.test(label)) return true
  if (
    meta.inForm &&
    meta.formFieldCount >= 1 &&
    /^(add|save|update|submit)(\s+(skill|skills|education|experience|membership|service|services|award|awards|hours|working\s+hours|details|profile|changes))?$/i.test(
      label.trim()
    )
  ) {
    return true
  }
  return FINAL_SUBMIT_EXPLICIT_RE.test(label)
}

// --- Click Execution ---

/** Executes a resilient click with disabled-CTA polling, overlay/menu fallbacks, popup redirect, and post-click waits. */
export async function executeClickAction({
  page,
  loc,
  elInfo,
  obs,
  baseUrl,
  captured,
  label,
  pointerLabel,
  actOpts,
}: ClickActionParams): Promise<ActResult> {
  const clickMeta: ClickSubmitMeta = await loc
    .evaluate((el) => {
      const countVisibleFields = (root: Element | null, selector: string) =>
        root
          ? Array.from(root.querySelectorAll(selector)).filter((n) => {
            const s = window.getComputedStyle(n)
            const r = n.getBoundingClientRect()
            return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
          }).length
          : 0

      const tag = el.tagName.toLowerCase()
      const type = ((el as HTMLInputElement).type || '').toLowerCase()
      const isNativeSubmit =
        (tag === 'button' && (!type || type === 'submit')) || (tag === 'input' && type === 'submit')
      const anchorEl = tag === 'a' ? (el as HTMLAnchorElement) : el.closest('a')
      const rawHref = (anchorEl?.getAttribute('href') || '').trim()
      const isLinkWithHref = Boolean(
        (tag === 'a' || el.getAttribute('role') === 'link') &&
        rawHref &&
        !rawHref.startsWith('#') &&
        !/^(javascript|mailto|tel):/i.test(rawHref)
      )
      const navAnchor = (
        tag === 'a' ? el : el.closest('a') || el.querySelector('a[href]')
      ) as HTMLAnchorElement | null
      const navRawHref = (navAnchor?.getAttribute('href') || '').trim()
      const navTarget = (navAnchor?.getAttribute('target') || '').trim()
      const isModalOrToggleAnchor = Boolean(
        navAnchor &&
        (navAnchor.hasAttribute('data-toggle') ||
          navAnchor.hasAttribute('data-bs-toggle') ||
          navAnchor.hasAttribute('data-target') ||
          navAnchor.hasAttribute('data-bs-target') ||
          navAnchor.hasAttribute('data-remote') ||
          navAnchor.hasAttribute('data-fancybox'))
      )
      const opensNewTab = Boolean(
        navTarget && !['_self', '_parent', '_top'].includes(navTarget.toLowerCase())
      )
      let newTabHref = ''
      if (
        opensNewTab &&
        navRawHref &&
        !navRawHref.startsWith('#') &&
        !/^(javascript|mailto|tel|blob|data):/i.test(navRawHref)
      ) {
        try {
          newTabHref = new URL(navRawHref, window.location.href).href
        } catch {
          newTabHref = ''
        }
      }
      const form = el.closest('form')
      let inForm = Boolean(form)
      let formFieldCount = countVisibleFields(
        form,
        'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="search"]), select, textarea'
      )

      const inStrictCropOrAlert = Boolean(
        el.closest(
          '[role="alertdialog"], .swal2-container, .croppie-container, .cropper-container, [id*="crop" i]'
        )
      )
      const jconfirm = el.closest('.jconfirm')
      let inCropOrAlertDialog = inStrictCropOrAlert
      if (jconfirm) {
        const jconfirmFieldCount = countVisibleFields(
          jconfirm,
          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea'
        )
        if (jconfirmFieldCount === 0) {
          inCropOrAlertDialog = true
        } else if (!form || formFieldCount === 0) {
          inForm = true
          formFieldCount = jconfirmFieldCount
        }
      } else if (!inCropOrAlertDialog && (!form || formFieldCount === 0)) {
        const modalBox = el.closest('.modal, [role="dialog"], dialog[open]')
        if (modalBox) {
          const modalFieldCount = countVisibleFields(
            modalBox,
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea'
          )
          if (modalFieldCount >= 1) {
            inForm = true
            formFieldCount = modalFieldCount
          }
        }
      }

      const scopeRoot = form || el.closest('.modal, [role="dialog"], dialog[open]') || el.parentElement
      const hasDomWizardIndicator = Boolean(
        scopeRoot?.querySelector(
          '[class*="stepper" i], [class*="wizard" i], [class*="progress-step" i], [aria-current="step"], .step-indicator, .steps-nav, .nav-wizard'
        ) ||
        /\bstep\s+\d+\s*(?:of|\/)\s*\d+\b/i.test((scopeRoot?.textContent || '').slice(0, 1500))
      )

      return {
        isNativeSubmit,
        isLinkWithHref,
        inForm,
        formFieldCount,
        inCropOrAlertDialog,
        hasWizardIndicator: hasDomWizardIndicator,
        ...(newTabHref ? { newTabHref } : {}),
        ...(isModalOrToggleAnchor ? { isModalOrToggleAnchor } : {}),
      }
    })
    .catch(() => ({
      isNativeSubmit: false,
      isLinkWithHref: false,
      inForm: false,
      formFieldCount: 0,
      inCropOrAlertDialog: false,
      hasWizardIndicator: false,
      newTabHref: undefined,
      isModalOrToggleAnchor: false,
    }))

  if (obs.pageType === 'form_wizard' || Boolean(obs.wizardStep)) {
    clickMeta.hasWizardIndicator = true
  }

  const isSubmission = isFinalSubmitClick(label, clickMeta)
  const isTwoStepAuthContinue =
    /^(?:continue|next)$/i.test(label.trim()) &&
    !obs.elements.some((e) => e.widget === 'password') &&
    (obs.dialogs.length > 0 ||
      Boolean(elInfo?.inDialog) ||
      obs.pageType === 'auth' ||
      /(login|sign[-_]?in|auth)/i.test(obs.pathname || '') ||
      obs.headings.some((h) => /\b(sign\s*in|log\s*in|login|account)\b/i.test(h)))
  const isSubmitOrCta =
    isSubmission ||
    Boolean(actOpts?.afterMutation) ||
    clickMeta.isNativeSubmit ||
    /\b(join(?:\s+\w+)?|sign\s*up|sign\s*in|log\s*in|register|create\s*account|submit|save|apply|continue|next|verify|confirm|get\s*started)\b/i.test(
      label
    )

  // Allow up to 2.5s for async client-side validation to enable submit/CTA buttons before skipping
  let isDisabled = await loc.isDisabled().catch(() => false)
  let cssDisabled = await loc
    .evaluate((el) => el.classList.contains('disabled') || getComputedStyle(el).pointerEvents === 'none')
    .catch(() => false)
  if ((isDisabled || cssDisabled) && isSubmitOrCta) {
    const enableDeadline = Date.now() + 2500
    while (Date.now() < enableDeadline && (isDisabled || cssDisabled)) {
      await page.waitForTimeout(150).catch(() => { })
      isDisabled = await loc.isDisabled().catch(() => false)
      cssDisabled = await loc
        .evaluate((el) => el.classList.contains('disabled') || getComputedStyle(el).pointerEvents === 'none')
        .catch(() => false)
    }
  }
  if (isDisabled || cssDisabled) {
    return {
      stale: false,
      error: `Button "${label}" is DISABLED — fill remaining missing_required fields in FORM_STATUS first.`,
      summary: `Click "${label}" skipped (disabled)`,
    }
  }
  const allowedNormOrigin = (() => {
    try {
      return normActOrigin(baseUrl || obs.url)
    } catch {
      return ''
    }
  })()
  const preClickUrl = page.url()
  let sameOriginNewTabHref = ''
  if (clickMeta.newTabHref) {
    try {
      const parsedNewTab = new URL(clickMeta.newTabHref)
      const isHttp = parsedNewTab.protocol === 'http:' || parsedNewTab.protocol === 'https:'
      if (!isHttp || (allowedNormOrigin && normActOrigin(parsedNewTab.origin) !== allowedNormOrigin)) {
        return {
          stale: false,
          error: `Off-origin external link click blocked (${parsedNewTab.origin})`,
          summary: `Click "${label}" blocked (external origin)`,
        }
      }
      // Rewrite same-origin target="_blank" links to _self so navigation stays inside the active Playwright tab
      sameOriginNewTabHref = parsedNewTab.href
      if (!elInfo?.framePath?.length && !clickMeta.isModalOrToggleAnchor) {
        await loc
          .evaluate((el) => {
            const a = el.tagName.toLowerCase() === 'a' ? el : el.closest('a') || el.querySelector('a[href]')
            if (a) a.setAttribute('target', '_self')
          })
          .catch(() => { })
      }
    } catch {
      // ignore malformed newTabHref
    }
  }

  let sawNavEvent = false
  let resolveNav: (() => void) | null = null
  const navPromise = isSubmission
    ? new Promise<void>((resolve) => {
      resolveNav = resolve
    })
    : undefined
  const onNavEvent = () => {
    sawNavEvent = true
    resolveNav?.()
  }
  let clickOrigin = ''
  try {
    clickOrigin = new URL(obs.url || baseUrl).origin
  } catch {
    clickOrigin = ''
  }
  const inFlightReqs = new Set<Request>()
  let sawMutatingReq = false
  const isTrackedReq = (req: Request): boolean => {
    const rType = req.resourceType()
    const method = req.method().toUpperCase()
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
    if (!isMutating && rType !== 'xhr' && rType !== 'fetch') return false
    if (!clickOrigin) return true
    try {
      return new URL(req.url()).origin === clickOrigin
    } catch {
      return false
    }
  }
  const onRequest = (req: Request) => {
    if (isTrackedReq(req)) {
      inFlightReqs.add(req)
      sawMutatingReq = true
    }
  }
  const onRequestDone = (req: Request) => {
    inFlightReqs.delete(req)
  }
  const preContinueErrors = isTwoStepAuthContinue
    ? await page
      .evaluate(() => {
        const errSel =
          '[role="alert"], .alert-danger, .alert-error, .invalid-feedback, .error-message, .form-error, .text-danger, [class*="text-red-"], label.error, span.error, p.error, [data-sonner-toast], .Toastify__toast'
        return Array.from(document.querySelectorAll(errSel))
          .filter((el) => {
            const s = window.getComputedStyle(el)
            const r = el.getBoundingClientRect()
            return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
          })
          .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
      })
      .catch(() => [] as string[])
    : []
  const preSubmitFeedbackTexts = isSubmission
    ? await collectVisibleFeedbackTexts(page)
    : []
  const trackReqs = isSubmission || isTwoStepAuthContinue
  if (trackReqs) {
    page.on('domcontentloaded', onNavEvent)
    page.on('load', onNavEvent)
    page.on('request', onRequest)
    page.on('requestfinished', onRequestDone)
    page.on('requestfailed', onRequestDone)
  }
  let openedPopup: Page | null = null
  const onPopup = (popupPage: Page) => {
    openedPopup = popupPage
  }
  page.on('popup', onPopup)

  await emitPointerFeedback(page, loc, 'click', pointerLabel, actOpts?.onPointer, actOpts?.onFrame)

  let clicked = false
  try {
    try {
      await loc.click({ timeout: 5000 })
      clicked = true
    } catch (clickErr: any) {
      const msg = String(clickErr?.message || clickErr)
      if (
        obs.dialogs.length === 0 &&
        (elInfo?.role === 'checkbox' || elInfo?.role === 'radio' || elInfo?.role === 'label') &&
        /intercepts pointer events/i.test(msg)
      ) {
        const idFor = await loc.evaluate((el) => el.id || '').catch(() => '')
        const altLabel = idFor ? page.locator(`label[for="${idFor}"]`).first() : null
        if (altLabel && (await altLabel.count().catch(() => 0)) > 0) {
          await altLabel.click({ timeout: 3500 })
          clicked = true
        }
      }
      if (!clicked && /timeout|intercepts pointer events/i.test(msg)) {
        const markedParent = await loc
          .evaluate((el) => {
            const menuRoot = el.closest('.dropdown, .dropdown-menu, [class*="menu" i], li')
            if (!menuRoot) return false
            const parentDropdown =
              menuRoot.classList.contains('dropdown-menu') && menuRoot.parentElement
                ? menuRoot.parentElement
                : menuRoot
            const toggle =
              parentDropdown.querySelector(
                '[data-toggle="dropdown"], [data-bs-toggle="dropdown"], [aria-haspopup], .dropdown-toggle, > a, > button'
              ) || parentDropdown
            toggle.setAttribute('data-agent-hover-target', '1')
            return true
          })
          .catch(() => false)
        if (markedParent) {
          let hoverScope: Page | FrameLocator = page
          if (elInfo?.framePath?.length) {
            for (const frameSel of elInfo.framePath) {
              hoverScope = hoverScope.frameLocator(frameSel)
            }
          }
          const hoverLoc = hoverScope.locator('[data-agent-hover-target="1"]').first()
          await hoverLoc.hover({ timeout: 1500 }).catch(() => { })
          await page.waitForTimeout(250).catch(() => { })
          await hoverLoc
            .evaluate((el) => el.removeAttribute('data-agent-hover-target'))
            .catch(() => { })
          try {
            await loc.click({ timeout: 2500 })
            clicked = true
          } catch {
            // Fall through to interception error reporting
          }
        }
      }
      if (!clicked && /timeout|intercepts pointer events|disabled/i.test(msg)) {
        const isDisabled = /disabled/i.test(msg) || (await loc.isDisabled().catch(() => false))
        if (isDisabled) {
          return {
            stale: false,
            error: `Click on "${label}" failed because the control is disabled — fill or fix required/invalid form fields first.`,
            summary: `Click "${label}" disabled`,
          }
        }

        let interceptor = await diagnoseInterceptor(loc)
        if (interceptor && LOADER_OVERLAY_RE.test(interceptor)) {
          const loaderRes = await waitForLoaderOverlayAndClick(page, loc, label, interceptor)
          clicked = loaderRes.clicked
          interceptor = loaderRes.interceptor
          if (loaderRes.blockedResult) return loaderRes.blockedResult
        } else if (
          obs.dialogs.length === 0 &&
          (!interceptor || !/\b(modal|dialog|swal|confirm|alertdialog)\b/i.test(interceptor))
        ) {
          await page.mouse.move(4, 4).catch(() => { })
          await loc
            .evaluate((el) =>
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior })
            )
            .catch(() => { })
          try {
            await loc.click({ timeout: 2500 })
            clicked = true
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
            const retryInterceptor = await diagnoseInterceptor(loc)
            if (retryInterceptor && LOADER_OVERLAY_RE.test(retryInterceptor)) {
              const loaderRes = await waitForLoaderOverlayAndClick(page, loc, label, retryInterceptor)
              clicked = loaderRes.clicked
              interceptor = loaderRes.interceptor
              if (loaderRes.blockedResult) return loaderRes.blockedResult
            } else if (
              /intercepts pointer events|timeout/i.test(retryMsg) &&
              obs.dialogs.length === 0 &&
              (await loc.isVisible().catch(() => false)) &&
              !(await loc.isDisabled().catch(() => true))
            ) {
              try {
                await loc.click({ force: true, timeout: 2500 })
                clicked = true
              } catch {
                // Fall through to interception error reporting
              }
            }
          }
          if (!clicked && !interceptor) {
            interceptor = await diagnoseInterceptor(loc)
          }
        }

        if (!clicked) {
          const isNavLinkRegion =
            elInfo?.region === 'header' ||
            elInfo?.region === 'sidebar' ||
            elInfo?.region === 'popup'
          const hrefPath = isNavLinkRegion
            ? await loc
              .evaluate((el, fallbackHref) => {
                const anchor = el.tagName.toLowerCase() === 'a' ? el : el.closest('a')
                if (!anchor) return ''
                const cls = typeof anchor.className === 'string' ? anchor.className : ''
                if (
                  anchor.hasAttribute('data-toggle') ||
                  anchor.hasAttribute('data-bs-toggle') ||
                  anchor.hasAttribute('data-target') ||
                  anchor.hasAttribute('data-bs-target') ||
                  anchor.hasAttribute('data-remote') ||
                  anchor.hasAttribute('data-fancybox') ||
                  anchor.hasAttribute('onclick') ||
                  /\b(modal|popup|btn)\b/i.test(cls)
                ) {
                  return ''
                }
                const raw = (anchor.getAttribute('href') || fallbackHref || '').trim()
                if (!raw || raw.startsWith('#') || /^(javascript|mailto|tel):/i.test(raw)) return ''
                try {
                  const u = new URL(raw, window.location.href)
                  if (u.origin !== window.location.origin) return ''
                  if (/_add\b|\badd_|edit_|delete_|modal|popup/i.test(u.pathname)) return ''
                  return `${u.pathname}${u.search}`.replace(/\/{2,}/g, '/').slice(0, 80)
                } catch {
                  return ''
                }
              }, elInfo?.hrefPath || '')
              .catch(() => '')
            : ''
          if (hrefPath) {
            return {
              stale: false,
              error: `Click on "${label}" was blocked (intercepted by ${interceptor || 'overlay/dropdown'}). This link points to "${hrefPath}" — use { "type": "navigate", "path": "${hrefPath}" } instead.`,
              summary: interceptor
                ? `Click "${label}" blocked (${interceptor.slice(0, 40)})`
                : `Click "${label}" blocked (overlay)`,
            }
          }
          return {
            stale: false,
            error: interceptor
              ? `Click on "${label}" was intercepted by ${interceptor} — close that overlay or open its parent menu first.`
              : obs.dialogs.length > 0
                ? `Click on "${label}" was blocked by open modal (${obs.dialogs[0]?.title || 'Dialog'}).`
                : `Click on "${label}" timed out or was blocked by an overlay.`,
            summary: interceptor
              ? `Click "${label}" blocked (${interceptor.slice(0, 40)})`
              : obs.dialogs.length > 0
                ? `Click "${label}" blocked (modal)`
                : `Click "${label}" blocked (timeout)`,
          }
        }
      }
      if (!clicked) throw clickErr
    }

    if (!openedPopup && sameOriginNewTabHref && page.url() === preClickUrl) {
      await page.waitForTimeout(150).catch(() => { })
    }

    if (openedPopup) {
      const popupPage: Page = openedPopup
      let popupUrl = ''
      try {
        const urlDeadline = Date.now() + 4500
        while (Date.now() < urlDeadline) {
          popupUrl = popupPage.url()
          if (popupUrl && popupUrl !== 'about:blank') break
          await popupPage.waitForTimeout(100).catch(() => { })
        }
        await popupPage.waitForLoadState('domcontentloaded', { timeout: 3500 }).catch(() => { })
        popupUrl = popupPage.url() || popupUrl
      } finally {
        await popupPage.close().catch(() => { })
        await page.bringToFront().catch(() => { })
      }

      const effectiveUrl =
        popupUrl && popupUrl !== 'about:blank' ? popupUrl : sameOriginNewTabHref
      if (effectiveUrl) {
        try {
          const parsedPopup = new URL(effectiveUrl)
          const isHttp = parsedPopup.protocol === 'http:' || parsedPopup.protocol === 'https:'
          if (
            !isHttp ||
            (allowedNormOrigin && normActOrigin(parsedPopup.origin) !== allowedNormOrigin)
          ) {
            return {
              stale: false,
              error: `Off-origin external link click blocked (${parsedPopup.origin})`,
              summary: `Click "${label}" blocked (external popup)`,
            }
          }
          if (page.url() !== parsedPopup.href) {
            await page.goto(parsedPopup.href, { waitUntil: 'domcontentloaded', timeout: 25_000 })
          }
          await waitForActionSettled(page)
          return {
            stale: false,
            locator: captured,
            framePath: elInfo?.framePath,
            alreadySettled: true,
            summary: `Clicked "${label}"`,
          }
        } catch {
          // ignore malformed popup URL
        }
      }
    }

    if (!isSubmission) {
      await waitForActionSettled(page)
      if (sameOriginNewTabHref && !clickMeta.isModalOrToggleAnchor && page.url() === preClickUrl) {
        const postDialogCount = await page
          .evaluate(
            ({ explicitSel, fallbackSel }) =>
              Array.from(document.querySelectorAll(`${explicitSel}, ${fallbackSel}`)).filter((el) => {
                if (el.getAttribute('aria-hidden') === 'true') return false
                const s = window.getComputedStyle(el)
                const r = el.getBoundingClientRect()
                return (
                  s.display !== 'none' &&
                  s.visibility !== 'hidden' &&
                  parseFloat(s.opacity || '1') > 0.05 &&
                  r.width > 120 &&
                  r.height > 80
                )
              }).length,
            { explicitSel: EXPLICIT_MODAL_SELECTOR, fallbackSel: FALLBACK_MODAL_SELECTOR }
          )
          .catch(() => 0)
        if (postDialogCount <= obs.dialogs.length) {
          await page.goto(sameOriginNewTabHref, { waitUntil: 'domcontentloaded', timeout: 25_000 })
          await waitForActionSettled(page)
        }
      }
    }

    if (obs.dialogs.length === 0 && /\b(apply(?:\s+now)?|login|log\s*in|sign\s*in)\b/i.test(label)) {
      const preUrl = obs.url
      await page
        .waitForFunction(
          ({ explicitSel, fallbackSel, startUrl }) => {
            if (window.location.href !== startUrl) return true
            const nodes = Array.from(document.querySelectorAll(`${explicitSel}, ${fallbackSel}`))
            return nodes.some((el) => {
              if (el.getAttribute('aria-hidden') === 'true') return false
              const s = window.getComputedStyle(el)
              if (
                s.display === 'none' ||
                s.visibility === 'hidden' ||
                parseFloat(s.opacity || '1') <= 0.05
              ) {
                return false
              }
              const r = el.getBoundingClientRect()
              return r.width > 120 && r.height > 80 && r.bottom > 0 && r.top < window.innerHeight
            })
          },
          {
            explicitSel: EXPLICIT_MODAL_SELECTOR,
            fallbackSel: FALLBACK_MODAL_SELECTOR,
            startUrl: preUrl,
          },
          { timeout: 900 }
        )
        .catch(() => { })
      await waitForAnimationsSettled(page, 400)
    }

    if (/\b(next|continue|preview)\b/i.test(label)) {
      if (isTwoStepAuthContinue) {
        const authWaitDeadline = Date.now() + 4500
        const preErrSet = new Set(preContinueErrors)
        let authAdvanced = false
        while (Date.now() < authWaitDeadline) {
          const probe = await page
            .evaluate((knownErrs: string[]) => {
              const isVis = (el: Element): boolean => {
                const s = window.getComputedStyle(el)
                if (
                  s.display === 'none' ||
                  s.visibility === 'hidden' ||
                  parseFloat(s.opacity || '1') <= 0.05
                ) {
                  return false
                }
                const r = el.getBoundingClientRect()
                return r.width > 0 && r.height > 0
              }
              const hasNextAuthInput = Array.from(
                document.querySelectorAll(
                  'input[type="password"], input[autocomplete="one-time-code"], input[name*="otp" i], [data-otp]'
                )
              ).some(isVis)
              const known = new Set(knownErrs)
              const errSel =
                '[role="alert"], .alert-danger, .alert-error, .invalid-feedback, .error-message, .form-error, .text-danger, [class*="text-red-"], label.error, span.error, p.error, [data-sonner-toast], .Toastify__toast'
              const hasNewError = Array.from(document.querySelectorAll(errSel)).some((el) => {
                if (!isVis(el)) return false
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
                return txt.length > 0 && !known.has(txt)
              })
              return {
                hasNextAuthInput,
                hasNewError,
                hrefChanged: window.location.href,
              }
            }, Array.from(preErrSet))
            .catch(() => ({ hasNextAuthInput: false, hasNewError: false, hrefChanged: obs.url }))

          if (probe.hasNextAuthInput || probe.hasNewError || probe.hrefChanged !== obs.url) {
            authAdvanced = true
            break
          }
          await page.waitForTimeout(150).catch(() => { })
        }
        if (!authAdvanced && (await hasVisibleLoader(page))) {
          const loaderDeadline = Date.now() + 2000
          while (Date.now() < loaderDeadline && (await hasVisibleLoader(page))) {
            await page.waitForTimeout(200).catch(() => { })
          }
        }
        await waitForAnimationsSettled(page, 400)
      } else {
        await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => { })
        if (await hasVisibleLoader(page)) {
          const loaderDeadline = Date.now() + 6_000
          while (Date.now() < loaderDeadline && (await hasVisibleLoader(page))) {
            await page.waitForTimeout(250).catch(() => { })
          }
        }
        const deadline = Date.now() + 1500
        while (Date.now() < deadline) {
          const btnDisabled = await loc.isDisabled().catch(() => false)
          if (!btnDisabled) break
          await page.waitForTimeout(150)
        }
        await waitForAnimationsSettled(page, 800)
      }
    }

    if (!isSubmission && obs.dialogs.length > 0 && MODAL_CLOSE_LABEL_RE.test(label)) {
      await page
        .waitForFunction(
          (sel) => {
            const dialogs = Array.from(document.querySelectorAll(sel))
            return !dialogs.some((el) => {
              const s = window.getComputedStyle(el)
              const r = el.getBoundingClientRect()
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 80 && r.height > 80
            })
          },
          EXPLICIT_MODAL_SELECTOR,
          { timeout: 3500 }
        )
        .catch(() => { })
      await waitForAnimationsSettled(page, 600)
    }

    if (!isSubmission && obs.dialogs.length > 0 && AUTH_LOGIN_LABEL_RE.test(label)) {
      const preUrl = obs.url
      await page
        .waitForFunction(
          ({ explicitSel, fallbackSel, errSel, startUrl }) => {
            if (window.location.href !== startUrl) return true
            const dialogs = Array.from(
              document.querySelectorAll(`${explicitSel}, ${fallbackSel}`)
            ).filter((el) => {
              if (el.getAttribute('aria-hidden') === 'true') return false
              const s = window.getComputedStyle(el)
              if (
                s.display === 'none' ||
                s.visibility === 'hidden' ||
                parseFloat(s.opacity || '1') <= 0.05
              ) {
                return false
              }
              const r = el.getBoundingClientRect()
              return r.width > 80 && r.height > 80
            })
            if (dialogs.length === 0) return true
            return dialogs.some((dlg) =>
              Array.from(dlg.querySelectorAll(errSel)).some((errEl) => {
                const s = window.getComputedStyle(errEl)
                const r = errEl.getBoundingClientRect()
                return (
                  s.display !== 'none' &&
                  s.visibility !== 'hidden' &&
                  r.width > 0 &&
                  r.height > 0 &&
                  (errEl.textContent || '').trim().length > 0
                )
              })
            )
          },
          {
            explicitSel: EXPLICIT_MODAL_SELECTOR,
            fallbackSel: FALLBACK_MODAL_SELECTOR,
            errSel:
              '[role="alert"], .alert-danger, .invalid-feedback, .error-message, .form-error, .text-danger, [class*="text-red-"], label.error, span.error, p.error',
            startUrl: preUrl,
          },
          { timeout: 4500 }
        )
        .catch(() => { })
      await page.waitForLoadState('domcontentloaded', { timeout: 2500 }).catch(() => { })
      await waitForAnimationsSettled(page, 600)
    }

    if (isSubmission) {
      const settled = await waitForPostSubmitSettled(page, {
        navPromise,
        hasNavigated: () => sawNavEvent,
        getInFlightCount: () => inFlightReqs.size,
        sawMutatingRequest: () => sawMutatingReq,
        startUrl: obs.url,
        preFeedbackTexts: preSubmitFeedbackTexts,
        maxLoaderWaitMs: 15_000,
      })
      return {
        stale: false,
        locator: captured,
        framePath: elInfo?.framePath,
        isSubmission: true,
        sawLoader: settled.sawLoader,
        stillLoading: settled.stillLoading,
        waitedMs: settled.waitedMs,
        alreadySettled: true,
        summary: settled.stillLoading
          ? `Clicked "${label}" (loading screen still active after waiting)`
          : settled.sawLoader
            ? `Clicked "${label}" (loading screen completed)`
            : `Clicked "${label}"`,
      }
    }
    return {
      stale: false,
      locator: captured,
      framePath: elInfo?.framePath,
      alreadySettled: true,
      summary: `Clicked "${label}"`,
    }
  } finally {
    page.off('popup', onPopup)
    if (trackReqs) {
      page.off('domcontentloaded', onNavEvent)
      page.off('load', onNavEvent)
      page.off('request', onRequest)
      page.off('requestfinished', onRequestDone)
      page.off('requestfailed', onRequestDone)
    }
  }
}
