// Executes click actions with a 15s total budget, navigation-detected short-circuiting, and bounded fallbacks.
// Edit this file when tuning click retry budgets, autocomplete recovery, submit detection, or post-click waits.
import type { Frame, FrameLocator, Locator, Page, Request } from 'playwright'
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
  evaluateLocatorBounded,
  findUnobstructedClickPoint,
  hasVisibleLoader,
  inspectCarouselClickTarget,
  inspectClickHitTest,
  isEdgeStickyInterceptor,
  normActOrigin,
  readMainTextSnippet,
  scrollIntoUnobstructedView,
  waitForActionSettled,
  waitForLoaderOverlayAndClick,
  waitForNavigationInteractive,
  waitForPostSubmitSettled,
  type ActOptions,
  type ActResult,
  type GhostOverlayBypassInfo,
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

interface ClickNavTracker {
  hasTriggeredNavigation: () => boolean
  hasInFlightNavigation: () => boolean
  waitForPendingNavigation: (maxMs: number) => Promise<boolean>
  cleanup: () => void
}

export type DisabledReason =
  | 'native_disabled'
  | 'aria_disabled'
  | 'css_disabled_class'
  | 'pointer_events_none'

export interface DisabledCheckResult {
  disabled: boolean
  reason?: DisabledReason
}

interface ClickAttemptOutcome {
  clicked: boolean
  navigatedDuringClick: boolean
  ghostOverlayBypassed?: GhostOverlayBypassInfo
  blockedResult?: ActResult
  unexpectedError?: unknown
}

const CLICK_TOTAL_BUDGET_MS = 15_000
const PRIMARY_CLICK_TIMEOUT_MS = 4_000
const POST_FILL_CLICK_TIMEOUT_MS = 3_000
const FALLBACK_CLICK_TIMEOUT_MS = 2_500
const HOVER_OPEN_TIMEOUT_MS = 1_200
const LOCATOR_PROBE_TIMEOUT_MS = 800
const NAV_INTERACTIVE_WAIT_MS = 5_000

const AUTH_LOGIN_LABEL_RE = /\b(log\s*in|sign\s*in)\b/i

const FINAL_SUBMIT_EXPLICIT_RE =
  /\b(register|join(?:\s+(?:epage|now|free|today|us))?|sign\s*up|get\s*started|submit(?:\s+application)?|send\s+application|apply\s+(?:temporary\s+details|details|for\s+this\s+job|changes|and\s+submit)|create\s+(?:account|user|profile)|finish|complete\s+(?:registration|application|order)|place\s+order|checkout|save\s+(?:profile|account|changes|user|form|application))\b/i

const NON_FINAL_ACTION_RE =
  /\b(add\s*image|crop|close|cancel|dismiss|preview|back|previous|apply\s*now|ok|confirm\s*crop|reset|clear)\b/i

const SEARCH_ACTION_RE = /\b(search|filter|find|go)\b/i

const MODAL_CLOSE_LABEL_RE =
  /\b(close|cancel|dismiss|add\s*image|crop|save\s*image|apply\s*(?:crop|filter|changes)|done)\b|×|✕/i

const BLOCKING_OVERLAY_RE =
  /\b(modal|dialog|swal|confirm|alertdialog|backdrop|cookie|consent|gdpr|paywall|interstitial|block-?ui|blocker)\b/i

const AUTOCOMPLETE_INTERCEPTOR_RE =
  /\b(autocomplete|auto[-_]?complete|suggest\w*|typeahead|listbox|combobox|dropdown|popover|tooltip|pac-container|ui-menu|ui-autocomplete|tt-menu|awesomplete|results?[-_]?(?:list|drop|menu|box|panel)|search[-_]?(?:list|result|drop|menu|suggest|box|panel|popup))\b/i

const CONTINUE_ERROR_SEL =
  '[role="alert"], .alert-danger, .alert-error, .invalid-feedback, .error-message, .form-error, .text-danger, [class*="text-red-"], label.error, span.error, p.error, [data-sonner-toast], .Toastify__toast'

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
  if (meta.isNativeSubmit && meta.inForm) return true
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

/** Inspects bounded DOM metadata on the click target to classify submit buttons, forms, and new-tab anchors. */
async function inspectClickSubmitMeta(loc: Locator, obs: Observation): Promise<ClickSubmitMeta> {
  const meta: ClickSubmitMeta = await evaluateLocatorBounded<ClickSubmitMeta>(
    loc,
    (el) => {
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
        (tag === 'button' && (!type || type === 'submit')) ||
        (tag === 'input' && (type === 'submit' || type === 'image'))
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
        'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]):not([type="search"]), select, textarea'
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
          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea'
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
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea'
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
    },
    1500
  ).catch(() => ({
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
    meta.hasWizardIndicator = true
  }
  return meta
}

/** Polls up to 2.5s for async client-side validation to enable a disabled submit/CTA button before skipping. */
export async function waitForEnabledIfCta(
  page: Page,
  loc: Locator,
  isSubmitOrCta: boolean,
  isNativeSubmit?: boolean
): Promise<DisabledCheckResult> {
  const checkDisabled = async (): Promise<DisabledCheckResult> => {
    const domProbe: DisabledCheckResult & { isNativeSubmitEl: boolean } =
      await evaluateLocatorBounded<DisabledCheckResult & { isNativeSubmitEl: boolean }>(
        loc,
        (el) => {
          const tag = el.tagName.toLowerCase()
          const type = ((el as HTMLInputElement).type || '').toLowerCase()
          const isNativeSubmitEl =
            (tag === 'button' && (!type || type === 'submit')) ||
            (tag === 'input' && (type === 'submit' || type === 'image'))
          if (Boolean((el as HTMLButtonElement).disabled) || el.matches(':disabled')) {
            return { disabled: true, reason: 'native_disabled', isNativeSubmitEl }
          }
          if (el.getAttribute('aria-disabled') === 'true' || Boolean(el.closest('[aria-disabled="true"]'))) {
            return { disabled: true, reason: 'aria_disabled', isNativeSubmitEl }
          }
          if (getComputedStyle(el).pointerEvents === 'none') {
            return { disabled: true, reason: 'pointer_events_none', isNativeSubmitEl }
          }
          if (el.classList.contains('disabled')) {
            return { disabled: true, reason: 'css_disabled_class', isNativeSubmitEl }
          }
          return { disabled: false, isNativeSubmitEl }
        },
        1000
      ).catch((): DisabledCheckResult & { isNativeSubmitEl: boolean } => ({
        disabled: false,
        isNativeSubmitEl: false,
      }))

    if (domProbe.disabled) {
      const effectiveNativeSubmit = isNativeSubmit ?? domProbe.isNativeSubmitEl
      // Allow clicks on native submit controls carrying only a decorative .disabled CSS class.
      if (domProbe.reason === 'css_disabled_class' && effectiveNativeSubmit) {
        return { disabled: false, reason: 'css_disabled_class' }
      }
      return { disabled: true, reason: domProbe.reason }
    }

    const attrDisabled = await loc.isDisabled({ timeout: 1000 }).catch(() => false)
    if (attrDisabled) return { disabled: true, reason: 'native_disabled' }
    return { disabled: false }
  }

  let check = await checkDisabled()
  if (!check.disabled || !isSubmitOrCta) return check

  const enableDeadline = Date.now() + 2500
  while (Date.now() < enableDeadline && check.disabled) {
    await page.waitForTimeout(150).catch(() => { })
    check = await checkDisabled()
  }
  return check
}

// --- Navigation & DOM Click Helpers ---

/** Reads `page.url()` safely even if the tab is closing or transitioning. */
function safePageUrl(page: Page): string {
  try {
    return page.url()
  } catch {
    return ''
  }
}

/** Tracks main-frame navigation requests and commits during a click so retries stop the instant navigation begins. */
function createClickNavTracker(page: Page, urlBeforeClick: string): ClickNavTracker {
  let mainFrameNavigated = false
  let mainFrameNavRequested = false
  let mainFrameNavFailed = false
  let navWaiters: Array<() => void> = []

  const notifyNav = () => {
    const pending = navWaiters
    navWaiters = []
    for (const resolve of pending) resolve()
  }

  const onFrameNavigated = (frame: Frame) => {
    if (frame !== page.mainFrame()) return
    // Ignore passive same-URL replaceState calls unless a real document navigation request was issued
    if (frame.url() !== urlBeforeClick || mainFrameNavRequested) {
      mainFrameNavigated = true
      notifyNav()
    }
  }

  const onDomContentLoaded = () => {
    mainFrameNavigated = true
    notifyNav()
  }

  const isMainFrameNavRequest = (req: Request): boolean => {
    try {
      return req.isNavigationRequest() && req.frame() === page.mainFrame()
    } catch {
      return false
    }
  }

  const onRequest = (req: Request) => {
    if (isMainFrameNavRequest(req)) {
      mainFrameNavRequested = true
      mainFrameNavFailed = false
    }
  }

  const onRequestFailed = (req: Request) => {
    if (isMainFrameNavRequest(req)) {
      mainFrameNavFailed = true
    }
  }

  page.on('framenavigated', onFrameNavigated)
  page.on('domcontentloaded', onDomContentLoaded)
  page.on('request', onRequest)
  page.on('requestfailed', onRequestFailed)

  const hasTriggeredNavigation = (): boolean => {
    if (mainFrameNavigated) return true
    const curUrl = safePageUrl(page)
    return Boolean(curUrl && urlBeforeClick && curUrl !== urlBeforeClick)
  }

  const hasInFlightNavigation = (): boolean => mainFrameNavRequested && !mainFrameNavFailed

  const waitForPendingNavigation = async (maxMs: number): Promise<boolean> => {
    if (hasTriggeredNavigation()) return true
    if (!hasInFlightNavigation() || maxMs < 150) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve) => {
        navWaiters.push(resolve)
        timer = setTimeout(resolve, maxMs)
      })
    } finally {
      if (timer) clearTimeout(timer)
    }
    return hasTriggeredNavigation()
  }

  const cleanup = () => {
    page.off('framenavigated', onFrameNavigated)
    page.off('domcontentloaded', onDomContentLoaded)
    page.off('request', onRequest)
    page.off('requestfailed', onRequestFailed)
    notifyNav()
  }

  return {
    hasTriggeredNavigation,
    hasInFlightNavigation,
    waitForPendingNavigation,
    cleanup,
  }
}

/** Moves the pointer away and blurs any non-target focused input so collapsible autocomplete dropdowns dismiss without clearing search values. */
async function dismissAutocompleteFocus(page: Page, loc: Locator, budgetMs: number): Promise<void> {
  if (budgetMs < 200) return
  await page.mouse.move(4, 4).catch(() => { })
  await evaluateLocatorBounded(
    loc,
    (targetEl) => {
      const active = document.activeElement as HTMLElement | null
      if (!active || active === targetEl || targetEl.contains(active)) return
      const tag = active.tagName.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || active.isContentEditable) {
        active.blur()
      }
    },
    Math.min(400, budgetMs)
  ).catch(() => { })
  await page.waitForTimeout(Math.min(140, Math.max(50, budgetMs - 100))).catch(() => { })
}

/** Invokes a direct DOM `.click()` on a visible, enabled target (or its nearest clickable HTMLElement ancestor for SVG icons). */
async function triggerDomClick(loc: Locator, timeoutMs: number): Promise<boolean> {
  if (timeoutMs < 150) return false
  return evaluateLocatorBounded(
    loc,
    (el) => {
      const clickable =
        el instanceof HTMLElement
          ? el
          : (el.closest('button, a, [role="button"], input, label') as HTMLElement | null)
      if (!clickable) return false
      const style = window.getComputedStyle(clickable)
      const rect = clickable.getBoundingClientRect()
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        rect.width <= 0 ||
        rect.height <= 0
      ) {
        return false
      }
      if (
        (clickable as HTMLButtonElement).disabled ||
        clickable.getAttribute('aria-disabled') === 'true'
      ) {
        return false
      }
      clickable.click()
      return true
    },
    timeoutMs
  ).catch(() => false)
}

/** Extracts a same-origin navigation path from a blocked header/sidebar/popup link so the agent can use `navigate` instead. */
async function resolveBlockedNavHref(
  loc: Locator,
  elInfo: ObservedElement | undefined,
  timeoutMs: number
): Promise<string> {
  const isNavLinkRegion =
    elInfo?.region === 'header' || elInfo?.region === 'sidebar' || elInfo?.region === 'popup'
  if (!isNavLinkRegion || timeoutMs < 150) return ''
  if ((await loc.count().catch(() => 0)) === 0) return ''
  return loc
    .evaluate(
      (el, fallbackHref) => {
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
      },
      elInfo?.hrefPath || '',
      { timeout: Math.max(150, timeoutMs) }
    )
    .catch(() => '')
}

/** Builds an honest blocked `ActResult` when all bounded click strategies fail without triggering navigation. */
function buildBlockedClickResult(
  label: string,
  obs: Observation,
  interceptor: string,
  hrefPath: string
): ActResult {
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

// --- Click Attempt Strategies ---

/** Attempts clicking the associated `<label>` or wrapper when a custom-styled checkbox/radio input is intercepted. */
async function tryCheckboxLabelClick(
  page: Page,
  loc: Locator,
  elInfo: ObservedElement | undefined,
  boundedMs: (capMs: number) => number,
  checkNav: () => Promise<boolean>
): Promise<boolean> {
  const token = `lbl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const foundProxy = await loc
    .evaluate(
      (el, attrVal) => {
        const idAttr = el.id || ''
        const forLbl = idAttr ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`) : null
        const closestLbl = el.closest('label')
        const nextLbl = el.nextElementSibling?.tagName === 'LABEL' ? el.nextElementSibling : null
        const prevLbl = el.previousElementSibling?.tagName === 'LABEL' ? el.previousElementSibling : null
        const wrap =
          el.parentElement &&
          !['BODY', 'HTML', 'MAIN', 'FORM', 'FIELDSET'].includes(el.parentElement.tagName) &&
          el.parentElement.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 1
            ? el.parentElement
            : null
        const target = forLbl || closestLbl || nextLbl || prevLbl || wrap
        if (!target) return false
        target.setAttribute('data-agent-label-proxy', attrVal)
        return true
      },
      token,
      { timeout: Math.max(150, boundedMs(LOCATOR_PROBE_TIMEOUT_MS)) }
    )
    .catch(() => false)
  if (await checkNav()) return true
  if (!foundProxy) return false

  let scope: Page | FrameLocator = page
  if (elInfo?.framePath?.length) {
    for (const sel of elInfo.framePath) {
      scope = scope.frameLocator(sel)
    }
  }
  const proxyLoc = scope.locator(`[data-agent-label-proxy="${token}"]`).first()
  const clickTimeout = boundedMs(FALLBACK_CLICK_TIMEOUT_MS)
  try {
    if (clickTimeout < 300 || (await proxyLoc.count().catch(() => 0)) === 0) return false
    await proxyLoc.click({ timeout: clickTimeout, noWaitAfter: true })
    return true
  } catch {
    return await checkNav()
  } finally {
    await proxyLoc
      .evaluate((el) => el.removeAttribute('data-agent-label-proxy'))
      .catch(() => { })
  }
}

/** Recovers from an invisible/ghost pointer interceptor via scroll/exposed-point, 250ms settle, then bounded DOM click. */
async function recoverFromGhostOverlay(opts: {
  page: Page
  loc: Locator
  elInfo?: ObservedElement
  obs: Observation
  label: string
  initialSelector: string
  remainingMs: () => number
  boundedMs: (capMs: number) => number
  navTracker: ClickNavTracker
  checkNav: () => Promise<boolean>
}): Promise<ClickAttemptOutcome> {
  const {
    page,
    loc,
    elInfo,
    obs,
    label,
    initialSelector,
    remainingMs,
    boundedMs,
    navTracker,
    checkNav,
  } = opts
  const hasOpenDialog = obs.dialogs.length > 0 && !elInfo?.inDialog
  let ghostSelector = initialSelector

  // 1. Scroll target into an unobstructed viewport band or try an exposed sub-point inside target's rect
  await scrollIntoUnobstructedView(page, loc, boundedMs(900)).catch(() => { })
  if (await checkNav()) return { clicked: true, navigatedDuringClick: true }

  if (remainingMs() >= 350) {
    const afterScrollHit = await inspectClickHitTest(loc, {
      hasOpenDialog,
      timeoutMs: boundedMs(LOCATOR_PROBE_TIMEOUT_MS),
    })
    if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
    if (afterScrollHit.kind === 'genuine_overlay') {
      const hrefPath = await resolveBlockedNavHref(loc, elInfo, boundedMs(400))
      return {
        clicked: false,
        navigatedDuringClick: false,
        blockedResult: buildBlockedClickResult(label, obs, afterScrollHit.description, hrefPath),
      }
    }
    if (afterScrollHit.kind === 'clear') {
      try {
        await loc.click({ timeout: boundedMs(1500), noWaitAfter: true })
        return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
      } catch {
        if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
      }
    } else if (afterScrollHit.kind === 'ghost_overlay') {
      ghostSelector = afterScrollHit.selector || ghostSelector
    }

    const exposedPt = await findUnobstructedClickPoint(loc, boundedMs(500))
    if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
    if (exposedPt && remainingMs() >= 350) {
      try {
        await loc.click({
          position: exposedPt,
          timeout: boundedMs(1500),
          noWaitAfter: true,
        })
        return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
      } catch {
        if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
      }
    }
  }

  // 2. Brief settle wait (~250ms) in case a fade-out transition is finishing
  if (remainingMs() >= 250) {
    await page.waitForTimeout(Math.min(250, remainingMs())).catch(() => { })
  }
  if (await checkNav()) return { clicked: true, navigatedDuringClick: true }

  const afterSettleHit = await inspectClickHitTest(loc, {
    hasOpenDialog,
    timeoutMs: boundedMs(LOCATOR_PROBE_TIMEOUT_MS),
  })
  if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
  if (afterSettleHit.kind === 'genuine_overlay') {
    const hrefPath = await resolveBlockedNavHref(loc, elInfo, boundedMs(400))
    return {
      clicked: false,
      navigatedDuringClick: false,
      blockedResult: buildBlockedClickResult(label, obs, afterSettleHit.description, hrefPath),
    }
  }
  if (afterSettleHit.kind === 'clear' && remainingMs() >= 350) {
    try {
      await loc.click({ timeout: boundedMs(1500), noWaitAfter: true })
      return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
    } catch {
      if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
    }
  }
  if (afterSettleHit.kind === 'ghost_overlay' && afterSettleHit.selector) {
    ghostSelector = afterSettleHit.selector
  }

  // 3. Still intercepted by ghost overlay: dispatch bounded DOM click and verify via navTracker
  const domClicked = await triggerDomClick(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS))
  if (domClicked) {
    await page.waitForTimeout(Math.min(100, remainingMs())).catch(() => { })
    await checkNav()
    return {
      clicked: true,
      navigatedDuringClick: navTracker.hasTriggeredNavigation(),
      ghostOverlayBypassed: {
        targetLabel: label,
        interceptorSelector: ghostSelector || 'invisible-overlay',
      },
    }
  }
  if (await checkNav()) {
    return {
      clicked: true,
      navigatedDuringClick: true,
      ghostOverlayBypassed: {
        targetLabel: label,
        interceptorSelector: ghostSelector || 'invisible-overlay',
      },
    }
  }

  const hrefPath = await resolveBlockedNavHref(loc, elInfo, boundedMs(400))
  return {
    clicked: false,
    navigatedDuringClick: false,
    blockedResult: buildBlockedClickResult(
      label,
      obs,
      `<${ghostSelector || 'invisible-overlay'}>`,
      hrefPath
    ),
  }
}

/** Fast recovery for autocomplete/floating-dropdown interception: blur input, retry clean click, or dispatch DOM/force click. */
async function tryAutocompleteRecovery(
  page: Page,
  loc: Locator,
  remainingMs: () => number,
  boundedMs: (capMs: number) => number,
  checkNav: () => Promise<boolean>
): Promise<boolean> {
  await dismissAutocompleteFocus(page, loc, remainingMs())
  if (await checkNav()) return true
  if (remainingMs() < 300) return false

  const afterBlurInterceptor = await diagnoseInterceptor(loc, boundedMs(500))
  if (await checkNav()) return true
  if (
    afterBlurInterceptor &&
    (BLOCKING_OVERLAY_RE.test(afterBlurInterceptor) || LOADER_OVERLAY_RE.test(afterBlurInterceptor))
  ) {
    return false
  }

  // If blurring dismissed the dropdown, prefer a real trusted Playwright click
  if (!afterBlurInterceptor && remainingMs() >= 400) {
    try {
      await loc.click({ timeout: boundedMs(FALLBACK_CLICK_TIMEOUT_MS), noWaitAfter: true })
      return true
    } catch {
      if (await checkNav()) return true
    }
  }

  // When an autocomplete list still physically covers the button center, direct DOM .click() avoids clicking a suggestion row
  let triedDomClick = false
  if (afterBlurInterceptor && remainingMs() >= 250) {
    triedDomClick = true
    const domClicked = await triggerDomClick(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS))
    if (domClicked) {
      await page.waitForTimeout(Math.min(100, remainingMs())).catch(() => { })
      return true
    }
    if (await checkNav()) return true
  }

  if (remainingMs() >= 400) {
    const visible = await loc.isVisible().catch(() => false)
    const disabled = visible
      ? await loc.isDisabled({ timeout: boundedMs(500) }).catch(() => true)
      : true
    if (visible && !disabled) {
      try {
        await loc.click({ force: true, timeout: boundedMs(FALLBACK_CLICK_TIMEOUT_MS), noWaitAfter: true })
        return true
      } catch {
        if (await checkNav()) return true
      }
    }
  }

  if (!triedDomClick && remainingMs() >= 250) {
    const domClicked = await triggerDomClick(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS))
    if (domClicked) {
      await page.waitForTimeout(Math.min(100, remainingMs())).catch(() => { })
      return true
    }
  }
  return await checkNav()
}

/** Hovers the enclosing dropdown/menu toggle and retries clicking a menu item within the remaining click budget. */
async function tryHoverMenuClick(
  page: Page,
  loc: Locator,
  elInfo: ObservedElement | undefined,
  remainingMs: () => number,
  boundedMs: (capMs: number) => number,
  checkNav: () => Promise<boolean>
): Promise<boolean> {
  const markedParent = await evaluateLocatorBounded(
    loc,
    (el) => {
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
    },
    boundedMs(LOCATOR_PROBE_TIMEOUT_MS)
  ).catch(() => false)
  if (await checkNav()) return true
  if (!markedParent || remainingMs() < 700) return false

  let hoverScope: Page | FrameLocator = page
  if (elInfo?.framePath?.length) {
    for (const frameSel of elInfo.framePath) {
      hoverScope = hoverScope.frameLocator(frameSel)
    }
  }
  const hoverLoc = hoverScope.locator('[data-agent-hover-target="1"]').first()
  await hoverLoc.hover({ timeout: boundedMs(HOVER_OPEN_TIMEOUT_MS) }).catch(() => { })
  await page.waitForTimeout(Math.min(200, remainingMs())).catch(() => { })
  await evaluateLocatorBounded(
    hoverLoc,
    (el) => el.removeAttribute('data-agent-hover-target'),
    boundedMs(400)
  ).catch(() => { })
  if (await checkNav()) return true
  if (remainingMs() < 400) return false

  try {
    await loc.click({ timeout: boundedMs(FALLBACK_CLICK_TIMEOUT_MS), noWaitAfter: true })
    return true
  } catch {
    return await checkNav()
  }
}

/** Pauses a carousel/slider on hover and retries clicking or invokes bounded `triggerDomClick` when cards drift. */
async function tryCarouselClickRecovery(opts: {
  page: Page
  loc: Locator
  elInfo?: ObservedElement
  isDriftError: boolean
  remainingMs: () => number
  boundedMs: (capMs: number) => number
  checkNav: () => Promise<boolean>
}): Promise<{ clicked: boolean; interceptor: string }> {
  const { page, loc, elInfo, isDriftError, remainingMs, boundedMs, checkNav } = opts
  if (remainingMs() < 350) return { clicked: false, interceptor: '' }

  const probe = await inspectCarouselClickTarget(loc, boundedMs(600))
  if (await checkNav()) return { clicked: true, interceptor: '' }
  if (probe.blocker) return { clicked: false, interceptor: probe.blocker }
  if (!probe.inCarousel && !elInfo?.inCarousel) return { clicked: false, interceptor: '' }
  if (!isDriftError && !probe.isDrifting && !elInfo?.inCarousel) {
    return { clicked: false, interceptor: '' }
  }

  // Hovering the carousel wrapper pauses most JS auto-sliders before retrying
  let hoverScope: Page | FrameLocator = page
  if (elInfo?.framePath?.length) {
    for (const frameSel of elInfo.framePath) {
      hoverScope = hoverScope.frameLocator(frameSel)
    }
  }
  const carouselLoc = hoverScope.locator('[data-agent-carousel-hover="1"]').first()
  if ((await carouselLoc.count().catch(() => 0)) > 0 && remainingMs() >= 350) {
    await carouselLoc.hover({ force: true, timeout: boundedMs(500) }).catch(() => { })
    await page.waitForTimeout(Math.min(150, remainingMs())).catch(() => { })
  }
  await page
    .evaluate(() => {
      for (const el of Array.from(document.querySelectorAll('[data-agent-carousel-hover]'))) {
        el.removeAttribute('data-agent-carousel-hover')
      }
    })
    .catch(() => { })
  if (await checkNav()) return { clicked: true, interceptor: '' }

  const postHoverInterceptor =
    remainingMs() >= 250 ? await diagnoseInterceptor(loc, boundedMs(400)) : ''
  if (await checkNav()) return { clicked: true, interceptor: '' }
  if (
    postHoverInterceptor &&
    (BLOCKING_OVERLAY_RE.test(postHoverInterceptor) || LOADER_OVERLAY_RE.test(postHoverInterceptor))
  ) {
    return { clicked: false, interceptor: postHoverInterceptor }
  }

  if (remainingMs() >= 400) {
    await scrollIntoUnobstructedView(page, loc, boundedMs(600)).catch(() => { })
    if (await checkNav()) return { clicked: true, interceptor: '' }
    try {
      await loc.click({ timeout: boundedMs(1500), noWaitAfter: true })
      return { clicked: true, interceptor: '' }
    } catch {
      if (await checkNav()) return { clicked: true, interceptor: '' }
    }
  }

  const finalInterceptor =
    remainingMs() >= 250 ? await diagnoseInterceptor(loc, boundedMs(350)) : ''
  if (await checkNav()) return { clicked: true, interceptor: '' }
  if (
    finalInterceptor &&
    (BLOCKING_OVERLAY_RE.test(finalInterceptor) || LOADER_OVERLAY_RE.test(finalInterceptor))
  ) {
    return { clicked: false, interceptor: finalInterceptor }
  }

  // Fall back to direct DOM .click() on the resolved carousel item when motion still defeats pointer stability
  if (remainingMs() >= 200) {
    const domClicked = await triggerDomClick(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS))
    if (await checkNav()) return { clicked: true, interceptor: '' }
    if (domClicked) {
      await page.waitForTimeout(Math.min(100, remainingMs())).catch(() => { })
      await checkNav()
      return { clicked: true, interceptor: '' }
    }
  }

  return { clicked: false, interceptor: finalInterceptor }
}

/** Re-scrolls clear of sticky edge chrome, verifies hit-testing, and retries a clean or exposed-point click. */
async function tryEdgeStickyClickRecovery(opts: {
  page: Page
  loc: Locator
  remainingMs: () => number
  boundedMs: (capMs: number) => number
  checkNav: () => Promise<boolean>
}): Promise<{ clicked: boolean; interceptor: string }> {
  const { page, loc, remainingMs, boundedMs, checkNav } = opts

  await scrollIntoUnobstructedView(page, loc, boundedMs(1200))
  if (await checkNav()) return { clicked: true, interceptor: '' }
  if (remainingMs() < 200) return { clicked: false, interceptor: '' }

  await page.waitForTimeout(Math.min(100, remainingMs())).catch(() => { })
  if (await checkNav()) return { clicked: true, interceptor: '' }

  let postInterceptor =
    remainingMs() >= 250 ? await diagnoseInterceptor(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS)) : ''
  if (await checkNav()) return { clicked: true, interceptor: '' }

  if (!postInterceptor && remainingMs() >= 350) {
    try {
      await loc.click({ timeout: boundedMs(FALLBACK_CLICK_TIMEOUT_MS), noWaitAfter: true })
      return { clicked: true, interceptor: '' }
    } catch {
      if (await checkNav()) return { clicked: true, interceptor: '' }
      postInterceptor =
        remainingMs() >= 200 ? await diagnoseInterceptor(loc, boundedMs(500)) : ''
    }
  }

  if (!postInterceptor) return { clicked: false, interceptor: '' }
  if (BLOCKING_OVERLAY_RE.test(postInterceptor) || LOADER_OVERLAY_RE.test(postInterceptor)) {
    return { clicked: false, interceptor: postInterceptor }
  }

  // When pinned near top/bottom scroll limits, click an exposed sub-point only if the blocker is still sticky edge chrome
  const stillSticky =
    remainingMs() >= 350 && (await isEdgeStickyInterceptor(loc, boundedMs(500)))
  if (await checkNav()) return { clicked: true, interceptor: '' }
  if (!stillSticky || remainingMs() < 400) {
    return { clicked: false, interceptor: postInterceptor }
  }

  const exposedPt = await findUnobstructedClickPoint(loc, boundedMs(600))
  if (await checkNav()) return { clicked: true, interceptor: '' }
  if (exposedPt && remainingMs() >= 350) {
    try {
      await loc.click({
        position: exposedPt,
        timeout: boundedMs(FALLBACK_CLICK_TIMEOUT_MS),
        noWaitAfter: true,
      })
      return { clicked: true, interceptor: '' }
    } catch {
      if (await checkNav()) return { clicked: true, interceptor: '' }
    }
  }

  return { clicked: false, interceptor: postInterceptor }
}

/** Scrolls the target to unobstructed viewport center, retries a normal click, and uses force-click only when hit-testing shows no covering overlay. */
async function tryScrollAndForceClick(opts: {
  page: Page
  loc: Locator
  label: string
  isAttached: boolean
  clickDeadline: number
  remainingMs: () => number
  boundedMs: (capMs: number) => number
  navTracker: ClickNavTracker
  getOpenedPopup: () => Page | null
  checkNav: () => Promise<boolean>
}): Promise<{ clicked: boolean; interceptor: string; blockedResult?: ActResult }> {
  const {
    page,
    loc,
    label,
    isAttached,
    clickDeadline,
    remainingMs,
    boundedMs,
    navTracker,
    getOpenedPopup,
    checkNav,
  } = opts

  await page.mouse.move(4, 4).catch(() => { })
  if (isAttached && remainingMs() >= 250) {
    await scrollIntoUnobstructedView(page, loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS)).catch(() => { })
  }
  if (await checkNav()) return { clicked: true, interceptor: '' }
  if (remainingMs() < 400) return { clicked: false, interceptor: '' }

  try {
    await loc.click({ timeout: boundedMs(FALLBACK_CLICK_TIMEOUT_MS), noWaitAfter: true })
    return { clicked: true, interceptor: '' }
  } catch (retryErr) {
    if (await checkNav()) return { clicked: true, interceptor: '' }
    const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
    const retryAttached = (await loc.count().catch(() => 0)) > 0
    const retryInterceptor =
      retryAttached && remainingMs() >= 250
        ? await diagnoseInterceptor(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS))
        : ''
    if (await checkNav()) return { clicked: true, interceptor: '' }

    if (retryInterceptor && LOADER_OVERLAY_RE.test(retryInterceptor) && remainingMs() >= 400) {
      return await waitForLoaderOverlayAndClick(page, loc, label, retryInterceptor, {
        deadline: clickDeadline,
        hasNavigated: () => navTracker.hasTriggeredNavigation() || Boolean(getOpenedPopup()),
      })
    }

    // Do not force-click through a real covering element still occupying the button center after scroll
    if (retryInterceptor) {
      return { clicked: false, interceptor: retryInterceptor }
    }

    if (
      /intercepts pointer events|timeout/i.test(retryMsg) &&
      retryAttached &&
      remainingMs() >= 400 &&
      (await loc.isVisible().catch(() => false)) &&
      !(await loc.isDisabled({ timeout: boundedMs(500) }).catch(() => true))
    ) {
      try {
        await loc.click({ force: true, timeout: boundedMs(FALLBACK_CLICK_TIMEOUT_MS), noWaitAfter: true })
        return { clicked: true, interceptor: '' }
      } catch {
        if (await checkNav()) return { clicked: true, interceptor: '' }
      }
    }

    return { clicked: false, interceptor: retryInterceptor }
  }
}

/** Runs primary and fallback click strategies within a hard 15s deadline, short-circuiting immediately on navigation. */
async function attemptClickWithBudget(opts: {
  page: Page
  loc: Locator
  elInfo?: ObservedElement
  obs: Observation
  label: string
  isPostFillClick: boolean
  navTracker: ClickNavTracker
  getOpenedPopup: () => Page | null
}): Promise<ClickAttemptOutcome> {
  const { page, loc, elInfo, obs, label, isPostFillClick, navTracker, getOpenedPopup } = opts
  const clickDeadline = Date.now() + CLICK_TOTAL_BUDGET_MS
  const remainingMs = () => Math.max(0, clickDeadline - Date.now())
  const boundedMs = (capMs: number) => Math.min(capMs, remainingMs())

  const checkNav = async (): Promise<boolean> => {
    if (navTracker.hasTriggeredNavigation() || Boolean(getOpenedPopup())) return true
    if (navTracker.hasInFlightNavigation()) {
      // A main-frame navigation request already started; wait briefly for commit instead of retrying on an unloading DOM
      const waitMs = Math.min(3_000, remainingMs())
      if (waitMs >= 150 && (await navTracker.waitForPendingNavigation(waitMs))) {
        return true
      }
    }
    return false
  }

  const hasOpenDialogBehindTarget = obs.dialogs.length > 0 && !elInfo?.inDialog
  if (elInfo?.region !== 'header' && elInfo?.region !== 'popup') {
    await scrollIntoUnobstructedView(page, loc, boundedMs(900)).catch(() => { })
  } else {
    await loc.scrollIntoViewIfNeeded({ timeout: boundedMs(600) }).catch(() => { })
  }
  if (await checkNav()) {
    return { clicked: true, navigatedDuringClick: true }
  }

  // Fast pre-click elementFromPoint hit-test avoids burning 15s on genuine modals or invisible ghost drawers
  const preHit = await inspectClickHitTest(loc, {
    hasOpenDialog: hasOpenDialogBehindTarget,
    timeoutMs: boundedMs(LOCATOR_PROBE_TIMEOUT_MS),
  })
  if (await checkNav()) {
    return { clicked: true, navigatedDuringClick: true }
  }
  if (preHit.kind === 'genuine_overlay') {
    const hrefPath = await resolveBlockedNavHref(loc, elInfo, boundedMs(500))
    if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
    return {
      clicked: false,
      navigatedDuringClick: false,
      blockedResult: buildBlockedClickResult(label, obs, preHit.description, hrefPath),
    }
  }
  if (preHit.kind === 'ghost_overlay') {
    return await recoverFromGhostOverlay({
      page,
      loc,
      elInfo,
      obs,
      label,
      initialSelector: preHit.selector,
      remainingMs,
      boundedMs,
      navTracker,
      checkNav,
    })
  }
  if (preHit.kind === 'loader') {
    const loaderRes = await waitForLoaderOverlayAndClick(page, loc, label, preHit.description, {
      deadline: clickDeadline,
      hasNavigated: () => navTracker.hasTriggeredNavigation() || Boolean(getOpenedPopup()),
    })
    if (loaderRes.clicked || (await checkNav())) {
      return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
    }
    if (loaderRes.blockedResult) {
      return { clicked: false, navigatedDuringClick: false, blockedResult: loaderRes.blockedResult }
    }
  }
  if (
    preHit.kind === 'checkbox_label' &&
    !hasOpenDialogBehindTarget &&
    (elInfo?.role === 'checkbox' || elInfo?.role === 'radio' || elInfo?.role === 'label')
  ) {
    if (await tryCheckboxLabelClick(page, loc, elInfo, boundedMs, checkNav)) {
      return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
    }
  }

  const primaryTimeout = boundedMs(isPostFillClick ? POST_FILL_CLICK_TIMEOUT_MS : PRIMARY_CLICK_TIMEOUT_MS)
  try {
    await loc.click({ timeout: primaryTimeout, noWaitAfter: true })
    return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
  } catch (clickErr: any) {
    if (await checkNav()) {
      return { clicked: true, navigatedDuringClick: true }
    }

    const msg = String(clickErr?.message || clickErr)
    const isIntercepted = /intercepts pointer events/i.test(msg)
    const isDriftError = /not stable|outside of the viewport|waiting for element to be.*stable/i.test(msg)
    const isTimeoutOrBlocked =
      isDriftError || /timeout|intercepts pointer events|disabled/i.test(msg)
    if (!isTimeoutOrBlocked) {
      return { clicked: false, navigatedDuringClick: false, unexpectedError: clickErr }
    }

    if (
      obs.dialogs.length === 0 &&
      (elInfo?.role === 'checkbox' || elInfo?.role === 'radio' || elInfo?.role === 'label') &&
      isIntercepted &&
      remainingMs() >= 400
    ) {
      if (await tryCheckboxLabelClick(page, loc, elInfo, boundedMs, checkNav)) {
        return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
      }
    }

    const isAttached = (await loc.count().catch(() => 0)) > 0
    if (await checkNav()) {
      return { clicked: true, navigatedDuringClick: true }
    }

    const isDisabled =
      /disabled/i.test(msg) ||
      (isAttached &&
        remainingMs() >= 200 &&
        (await loc.isDisabled({ timeout: boundedMs(LOCATOR_PROBE_TIMEOUT_MS) }).catch(() => false)))
    if (await checkNav()) {
      return { clicked: true, navigatedDuringClick: true }
    }
    if (isDisabled) {
      return {
        clicked: false,
        navigatedDuringClick: false,
        blockedResult: {
          stale: false,
          error: `Click on "${label}" failed because the control is disabled — fill or fix required/invalid form fields first.`,
          summary: `Click "${label}" disabled`,
        },
      }
    }

    if (isAttached && remainingMs() >= 250) {
      const postErrHit = await inspectClickHitTest(loc, {
        hasOpenDialog: hasOpenDialogBehindTarget,
        timeoutMs: boundedMs(LOCATOR_PROBE_TIMEOUT_MS),
      })
      if (await checkNav()) {
        return { clicked: true, navigatedDuringClick: true }
      }
      if (postErrHit.kind === 'genuine_overlay') {
        const hrefPath = await resolveBlockedNavHref(loc, elInfo, boundedMs(500))
        if (await checkNav()) return { clicked: true, navigatedDuringClick: true }
        return {
          clicked: false,
          navigatedDuringClick: false,
          blockedResult: buildBlockedClickResult(label, obs, postErrHit.description, hrefPath),
        }
      }
      if (postErrHit.kind === 'ghost_overlay') {
        return await recoverFromGhostOverlay({
          page,
          loc,
          elInfo,
          obs,
          label,
          initialSelector: postErrHit.selector,
          remainingMs,
          boundedMs,
          navTracker,
          checkNav,
        })
      }
    }

    let interceptor =
      isAttached && remainingMs() >= 200
        ? await diagnoseInterceptor(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS))
        : ''
    if (await checkNav()) {
      return { clicked: true, navigatedDuringClick: true }
    }

    if (interceptor && LOADER_OVERLAY_RE.test(interceptor)) {
      const loaderRes = await waitForLoaderOverlayAndClick(page, loc, label, interceptor, {
        deadline: clickDeadline,
        hasNavigated: () => navTracker.hasTriggeredNavigation() || Boolean(getOpenedPopup()),
      })
      if (loaderRes.clicked || (await checkNav())) {
        return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
      }
      if (loaderRes.blockedResult) {
        return { clicked: false, navigatedDuringClick: false, blockedResult: loaderRes.blockedResult }
      }
      interceptor = loaderRes.interceptor
    }

    const blockedByModalOrOverlay =
      obs.dialogs.length > 0 || Boolean(interceptor && BLOCKING_OVERLAY_RE.test(interceptor))

    if (!blockedByModalOrOverlay && isAttached && (isDriftError || elInfo?.inCarousel)) {
      const carouselRes = await tryCarouselClickRecovery({
        page,
        loc,
        elInfo,
        isDriftError,
        remainingMs,
        boundedMs,
        checkNav,
      })
      if (carouselRes.clicked || (await checkNav())) {
        return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
      }
      if (carouselRes.interceptor) interceptor = carouselRes.interceptor
    }

    if (!blockedByModalOrOverlay) {
      const isEdgeSticky =
        isAttached &&
        Boolean(interceptor) &&
        remainingMs() >= 400 &&
        (await isEdgeStickyInterceptor(loc, boundedMs(LOCATOR_PROBE_TIMEOUT_MS)))
      if (await checkNav()) {
        return { clicked: true, navigatedDuringClick: true }
      }

      if (isEdgeSticky) {
        const stickyRes = await tryEdgeStickyClickRecovery({
          page,
          loc,
          remainingMs,
          boundedMs,
          checkNav,
        })
        if (stickyRes.clicked || (await checkNav())) {
          return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
        }
        if (stickyRes.interceptor) interceptor = stickyRes.interceptor
      } else {
        const isAutocompleteIntercept =
          (isIntercepted && (isPostFillClick || obs.hasFloatingPopup)) ||
          Boolean(interceptor && AUTOCOMPLETE_INTERCEPTOR_RE.test(interceptor))

        if (isAutocompleteIntercept && remainingMs() >= 400) {
          if (await tryAutocompleteRecovery(page, loc, remainingMs, boundedMs, checkNav)) {
            return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
          }
        }

        if (!isAutocompleteIntercept && isAttached && remainingMs() >= 1500) {
          if (await tryHoverMenuClick(page, loc, elInfo, remainingMs, boundedMs, checkNav)) {
            return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
          }
        }

        if (!isAutocompleteIntercept && remainingMs() >= 400) {
          const scrollRes = await tryScrollAndForceClick({
            page,
            loc,
            label,
            isAttached,
            clickDeadline,
            remainingMs,
            boundedMs,
            navTracker,
            getOpenedPopup,
            checkNav,
          })
          if (scrollRes.clicked || (await checkNav())) {
            return { clicked: true, navigatedDuringClick: navTracker.hasTriggeredNavigation() }
          }
          if (scrollRes.blockedResult) {
            return {
              clicked: false,
              navigatedDuringClick: false,
              blockedResult: scrollRes.blockedResult,
            }
          }
          if (scrollRes.interceptor) interceptor = scrollRes.interceptor
        }
      }
    }

    if (await checkNav()) {
      return { clicked: true, navigatedDuringClick: true }
    }

    if (!interceptor && remainingMs() >= 250 && (await loc.count().catch(() => 0)) > 0) {
      interceptor = await diagnoseInterceptor(loc, boundedMs(500))
    }
    const hrefPath =
      remainingMs() >= 250 ? await resolveBlockedNavHref(loc, elInfo, boundedMs(600)) : ''
    if (await checkNav()) {
      return { clicked: true, navigatedDuringClick: true }
    }

    return {
      clicked: false,
      navigatedDuringClick: false,
      blockedResult: buildBlockedClickResult(label, obs, interceptor, hrefPath),
    }
  }
}

// --- Post-Click Settlement ---

/** Closes an opened popup tab and redirects the active tab to its URL when same-origin, or blocks external origins. */
async function handleOpenedPopup(opts: {
  page: Page
  popupPage: Page
  sameOriginNewTabHref: string
  allowedNormOrigin: string
  captured?: RecordedLocator
  elInfo?: ObservedElement
  label: string
}): Promise<ActResult | null> {
  const { page, popupPage, sameOriginNewTabHref, allowedNormOrigin, captured, elInfo, label } = opts
  let popupUrl = ''
  try {
    const urlDeadline = Date.now() + 4500
    while (Date.now() < urlDeadline) {
      popupUrl = safePageUrl(popupPage)
      if (popupUrl && popupUrl !== 'about:blank') break
      await popupPage.waitForTimeout(100).catch(() => { })
    }
    await popupPage.waitForLoadState('domcontentloaded', { timeout: 3500 }).catch(() => { })
    popupUrl = safePageUrl(popupPage) || popupUrl
  } finally {
    await popupPage.close().catch(() => { })
    await page.bringToFront().catch(() => { })
  }

  const effectiveUrl = popupUrl && popupUrl !== 'about:blank' ? popupUrl : sameOriginNewTabHref
  if (!effectiveUrl) return null

  try {
    const parsedPopup = new URL(effectiveUrl)
    const isHttp = parsedPopup.protocol === 'http:' || parsedPopup.protocol === 'https:'
    if (!isHttp || (allowedNormOrigin && normActOrigin(parsedPopup.origin) !== allowedNormOrigin)) {
      return {
        stale: false,
        error: `Off-origin external link click blocked (${parsedPopup.origin})`,
        summary: `Click "${label}" blocked (external popup)`,
      }
    }
    if (safePageUrl(page) !== parsedPopup.href) {
      await page.goto(parsedPopup.href, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => { })
    }
    await waitForNavigationInteractive(page, NAV_INTERACTIVE_WAIT_MS)
    return {
      stale: false,
      locator: captured,
      framePath: elInfo?.framePath,
      alreadySettled: true,
      summary: `Clicked "${label}"`,
    }
  } catch {
    return null
  }
}

/** Runs bounded post-click settlement for non-submission clicks, using `domcontentloaded` when navigation occurred. */
async function settleAfterStandardClick(opts: {
  page: Page
  loc: Locator
  obs: Observation
  label: string
  urlBeforeClick: string
  sameOriginNewTabHref: string
  clickMeta: ClickSubmitMeta
  isTwoStepAuthContinue: boolean
  preContinueErrors: string[]
  navTracker: ClickNavTracker
  navigatedDuringClick: boolean
}): Promise<void> {
  const {
    page,
    loc,
    obs,
    label,
    urlBeforeClick,
    sameOriginNewTabHref,
    clickMeta,
    isTwoStepAuthContinue,
    preContinueErrors,
    navTracker,
    navigatedDuringClick,
  } = opts

  if (
    navigatedDuringClick ||
    navTracker.hasTriggeredNavigation() ||
    (navTracker.hasInFlightNavigation() && (await navTracker.waitForPendingNavigation(1_500)))
  ) {
    await waitForNavigationInteractive(page, NAV_INTERACTIVE_WAIT_MS)
    return
  }

  await waitForActionSettled(page)

  // Handle client-side SPA router transitions or delayed link navigations that changed URL after click settled
  if (navTracker.hasTriggeredNavigation() || safePageUrl(page) !== urlBeforeClick) {
    await waitForNavigationInteractive(page, 3_500)
    return
  }

  if (sameOriginNewTabHref && !clickMeta.isModalOrToggleAnchor && safePageUrl(page) === urlBeforeClick) {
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
      await page.goto(sameOriginNewTabHref, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => { })
      await waitForNavigationInteractive(page, NAV_INTERACTIVE_WAIT_MS)
      return
    }
  }

  if (obs.dialogs.length === 0 && /\b(apply(?:\s+now)?|login|log\s*in|sign\s*in)\b/i.test(label)) {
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
          startUrl: obs.url,
        },
        { timeout: 900 }
      )
      .catch(() => { })
    await waitForAnimationsSettled(page, 400)
  }

  if (/\b(next|continue|preview)\b/i.test(label)) {
    await settleWizardOrContinueClick({
      page,
      loc,
      obs,
      isTwoStepAuthContinue,
      preContinueErrors,
      navTracker,
    })
  }

  if (obs.dialogs.length > 0 && MODAL_CLOSE_LABEL_RE.test(label)) {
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

  if (obs.dialogs.length > 0 && AUTH_LOGIN_LABEL_RE.test(label)) {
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
          startUrl: obs.url,
        },
        { timeout: 4500 }
      )
      .catch(() => { })
    await page.waitForLoadState('domcontentloaded', { timeout: 2500 }).catch(() => { })
    await waitForAnimationsSettled(page, 600)
  }
}

/** Bounded settlement for two-step auth Continue and multi-step wizard Next/Preview clicks without stalling on `networkidle`. */
async function settleWizardOrContinueClick(opts: {
  page: Page
  loc: Locator
  obs: Observation
  isTwoStepAuthContinue: boolean
  preContinueErrors: string[]
  navTracker: ClickNavTracker
}): Promise<void> {
  const { page, loc, obs, isTwoStepAuthContinue, preContinueErrors, navTracker } = opts

  if (isTwoStepAuthContinue) {
    const authWaitDeadline = Date.now() + 4500
    const preErrList = Array.from(new Set(preContinueErrors))
    let authAdvanced = false
    while (Date.now() < authWaitDeadline) {
      if (navTracker.hasTriggeredNavigation()) {
        await waitForNavigationInteractive(page, 2500)
        return
      }
      const probe = await page
        .evaluate(
          ({ knownErrs, errSel }) => {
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
            const hasNewError = Array.from(document.querySelectorAll(errSel)).some((el) => {
              if (!isVis(el)) return false
              const txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
              return txt.length > 0 && !known.has(txt)
            })
            return { hasNextAuthInput, hasNewError, hrefChanged: window.location.href }
          },
          { knownErrs: preErrList, errSel: CONTINUE_ERROR_SEL }
        )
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
    return
  }

  if (navTracker.hasTriggeredNavigation()) {
    await waitForNavigationInteractive(page, 2500)
    return
  }

  // Only briefly wait for in-page XHR when staying on the same page; never hang past 1.5s on background ads
  await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => { })
  if (navTracker.hasTriggeredNavigation()) {
    await waitForNavigationInteractive(page, 2500)
    return
  }

  if (await hasVisibleLoader(page)) {
    const loaderDeadline = Date.now() + 5_000
    while (
      Date.now() < loaderDeadline &&
      !navTracker.hasTriggeredNavigation() &&
      (await hasVisibleLoader(page))
    ) {
      await page.waitForTimeout(250).catch(() => { })
    }
  }
  if (navTracker.hasTriggeredNavigation()) {
    await waitForNavigationInteractive(page, 2500)
    return
  }

  if ((await loc.count().catch(() => 0)) > 0) {
    const deadline = Date.now() + 1500
    while (Date.now() < deadline && !navTracker.hasTriggeredNavigation()) {
      const btnDisabled = await loc
        .isDisabled({ timeout: Math.max(150, deadline - Date.now()) })
        .catch(() => false)
      if (!btnDisabled) break
      await page.waitForTimeout(150).catch(() => { })
    }
  }
  await waitForAnimationsSettled(page, 800)
}

// --- Main Flow ---

/** Executes a resilient click with a 15s total budget, navigation-detected short-circuiting, and bounded settlement. */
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
  const clickMeta = await inspectClickSubmitMeta(loc, obs)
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

  const disabledCheck = await waitForEnabledIfCta(
    page,
    loc,
    isSubmitOrCta,
    clickMeta.isNativeSubmit
  )
  if (disabledCheck.disabled) {
    const reason = disabledCheck.reason || 'native_disabled'
    const hasMissingRequired = obs.forms.some((f) => f.missingRequired.length > 0)
    return {
      stale: false,
      error: hasMissingRequired
        ? `Button "${label}" is DISABLED (${reason}) — fill remaining missing_required fields in FORM_STATUS first.`
        : `Button "${label}" is DISABLED (${reason}).`,
      summary: `Click "${label}" skipped (disabled: ${reason})`,
    }
  }

  const allowedNormOrigin = (() => {
    try {
      return normActOrigin(baseUrl || obs.url)
    } catch {
      return ''
    }
  })()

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
        await evaluateLocatorBounded(
          loc,
          (el) => {
            const a = el.tagName.toLowerCase() === 'a' ? el : el.closest('a') || el.querySelector('a[href]')
            if (a) a.setAttribute('target', '_self')
          },
          1000
        ).catch(() => { })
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
        .evaluate((errSel) => {
          return Array.from(document.querySelectorAll(errSel))
            .filter((el) => {
              const s = window.getComputedStyle(el)
              const r = el.getBoundingClientRect()
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
            })
            .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
        }, CONTINUE_ERROR_SEL)
        .catch(() => [] as string[])
    : []
  const preSubmitFeedbackTexts = isSubmission ? await collectVisibleFeedbackTexts(page) : []
  const preSubmitMainText = isSubmission ? await readMainTextSnippet(page) : ''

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

  const urlBeforeClick = safePageUrl(page)
  const navTracker = createClickNavTracker(page, urlBeforeClick)
  const isPostFillClick = Boolean(actOpts?.afterFill || actOpts?.afterMutation)

  let ghostBypassMeta: GhostOverlayBypassInfo | undefined
  try {
    const attempt = await attemptClickWithBudget({
      page,
      loc,
      elInfo,
      obs,
      label,
      isPostFillClick,
      navTracker,
      getOpenedPopup: () => openedPopup,
    })
    ghostBypassMeta = attempt.ghostOverlayBypassed

    if (!attempt.clicked) {
      if (attempt.blockedResult) return attempt.blockedResult
      throw attempt.unexpectedError ?? new Error(`Click on "${label}" failed`)
    }

    const popupBeforeWait = openedPopup as Page | null
    if (!popupBeforeWait && sameOriginNewTabHref && safePageUrl(page) === urlBeforeClick) {
      await page.waitForTimeout(150).catch(() => { })
    }

    const activePopup = openedPopup as Page | null
    if (activePopup) {
      const popupResult = await handleOpenedPopup({
        page,
        popupPage: activePopup,
        sameOriginNewTabHref,
        allowedNormOrigin,
        captured,
        elInfo,
        label,
      })
      if (popupResult) {
        return {
          ...popupResult,
          ...(ghostBypassMeta ? { ghostOverlayBypassed: ghostBypassMeta } : {}),
        }
      }
    }

    if (isSubmission) {
      const settled = await waitForPostSubmitSettled(page, {
        navPromise,
        hasNavigated: () => sawNavEvent || navTracker.hasTriggeredNavigation(),
        getInFlightCount: () => inFlightReqs.size,
        sawMutatingRequest: () => sawMutatingReq,
        startUrl: urlBeforeClick || obs.url,
        preFeedbackTexts: preSubmitFeedbackTexts,
        preMainText: preSubmitMainText,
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
        ...(settled.confirmationSnippet ? { confirmationSnippet: settled.confirmationSnippet } : {}),
        ...(ghostBypassMeta ? { ghostOverlayBypassed: ghostBypassMeta } : {}),
        summary: settled.stillLoading
          ? `Clicked "${label}" (loading screen still active after waiting)`
          : settled.sawLoader
            ? `Clicked "${label}" (loading screen completed)`
            : `Clicked "${label}"`,
      }
    }

    await settleAfterStandardClick({
      page,
      loc,
      obs,
      label,
      urlBeforeClick,
      sameOriginNewTabHref,
      clickMeta,
      isTwoStepAuthContinue,
      preContinueErrors,
      navTracker,
      navigatedDuringClick: attempt.navigatedDuringClick,
    })

    return {
      stale: false,
      locator: captured,
      framePath: elInfo?.framePath,
      alreadySettled: true,
      ...(ghostBypassMeta ? { ghostOverlayBypassed: ghostBypassMeta } : {}),
      summary: `Clicked "${label}"`,
    }
  } catch (err) {
    // If navigation already occurred before a transient context-destruction error, report the click as succeeded
    if (navTracker.hasTriggeredNavigation()) {
      await waitForNavigationInteractive(page, NAV_INTERACTIVE_WAIT_MS)
      return {
        stale: false,
        locator: captured,
        framePath: elInfo?.framePath,
        ...(isSubmission ? { isSubmission: true } : {}),
        ...(ghostBypassMeta ? { ghostOverlayBypassed: ghostBypassMeta } : {}),
        alreadySettled: true,
        summary: `Clicked "${label}"`,
      }
    }
    throw err
  } finally {
    navTracker.cleanup()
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
