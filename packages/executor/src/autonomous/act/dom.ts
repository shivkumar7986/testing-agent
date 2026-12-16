// Shared action types, frame/locator resolution, pointer feedback, and DOM/loader settlement waits.
// Edit this file when tuning data-agent-id fallbacks, interceptor hit-testing, or post-submit settlement polling.
import type { FrameLocator, Locator, Page } from 'playwright'
import type { RecordedLocator } from '@testing-agent/shared'
import type { StandardCheckResult } from '../../standardsRunner'
import {
  EXPLICIT_MODAL_SELECTOR,
  FALLBACK_MODAL_SELECTOR,
  waitForAnimationsSettled,
  type ObservedElement,
} from '../observe'

// --- Types ---

/** Outcome returned by `act()` describing staleness, errors, replay locator, settlement flags, and summary. */
export interface ActResult {
  stale: boolean
  error?: string
  locator?: RecordedLocator
  framePath?: string[]
  standardChecks?: StandardCheckResult[]
  isSubmission?: boolean
  sawLoader?: boolean
  stillLoading?: boolean
  waitedMs?: number
  revealedNewFields?: boolean
  alreadySettled?: boolean
  summary: string
}

/** Normalized viewport pointer coordinates emitted prior to executing a UI control action. */
export type ActPointerPayload = {
  xPct: number
  yPct: number
  kind: 'click' | 'fill' | 'select'
  label?: string
  ts: number
}

/** Optional callbacks and hints passed to `act()` and `executeAction()`. */
export interface ActOptions {
  afterMutation?: boolean
  goal?: string
  isSyntheticRegPassword?: boolean
  onPointer?: (payload: ActPointerPayload) => void
  onFrame?: (dataUrl: string) => Promise<void> | void
}

/** Element bounding box geometry used to track layout stability before interaction. */
export type ElementBoundingBox = { x: number; y: number; width: number; height: number }

// --- Constants ---

export const LOADER_OVERLAY_RE = /\b(loader|loading|spinner|preloader|busy|progress|overlay-loader)\b/i

const POST_SUBMIT_FEEDBACK_SEL =
  '[role="alert"], [role="status"], .alert-danger, .alert-error, .alert-success, .invalid-feedback, .error-message, .form-error, .text-danger, .text-success, [class*="text-red-"], label.error, span.error, p.error, [data-sonner-toast], .Toastify__toast, .swal2-popup, .ant-message-notice, .el-message__content'

// --- Locator & Origin Resolution ---

/** Resolves a `Locator` by `[data-agent-id]` across `framePath`, falling back to unique role+name if dropped on re-render. */
export async function resolveHandle(
  page: Page,
  agentId: string,
  elInfo?: ObservedElement
): Promise<Locator | null> {
  let scope: Page | FrameLocator = page
  const framePath = elInfo?.framePath
  if (framePath && framePath.length > 0) {
    for (const sel of framePath) {
      scope = scope.frameLocator(sel)
    }
  }
  const loc = scope.locator(`[data-agent-id="${agentId}"]`)
  const count = await loc.count().catch(() => 0)
  if (count === 1) return loc.first()

  // Fall back to unique role+name if SPA hydration/re-render cleared data-agent-id
  if (elInfo?.role && elInfo.name.trim()) {
    const validRoles = ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'tab', 'menuitem', 'option']
    if (validRoles.includes(elInfo.role)) {
      const byRole = scope.getByRole(elInfo.role as any, { name: elInfo.name.trim(), exact: false })
      const rc = await byRole.count().catch(() => 0)
      if (rc === 1) return byRole.first()
    }
  }
  return null
}

/** Extracts a durable `RecordedLocator` (`role`, `testid`, `label`, or `css`) from a resolved `Locator`. */
export async function captureRobustLocator(
  locator: Locator,
  el?: ObservedElement
): Promise<RecordedLocator | undefined> {
  try {
    if (el?.role && el.name.trim()) {
      return { strategy: 'role', role: el.role, name: el.name.trim(), exact: false }
    }
    const testId = await locator.getAttribute('data-testid').catch(() => null)
    if (testId) return { strategy: 'testid', id: testId }

    const ariaLabel = await locator.getAttribute('aria-label').catch(() => null)
    if (ariaLabel) return { strategy: 'label', text: ariaLabel }

    const css = await locator.evaluate((node) => {
      const h = node as HTMLElement
      if (h.id) return `#${CSS.escape(h.id)}`
      const name = h.getAttribute('name')
      if (name) return `${h.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`
      return h.tagName.toLowerCase()
    })
    return { strategy: 'css', selector: css }
  } catch {
    return undefined
  }
}

/** Normalizes a URL origin for same-origin navigation and new-tab link checks. */
export function normActOrigin(raw: string): string {
  const u = new URL(raw)
  return `${u.protocol}//${u.host.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()}`
}

// --- Stability, Interception & Pointer Feedback ---

/** Scrolls an element into view and polls its bounding box until coordinates stabilize within 2px. */
export async function waitForElementStable(
  page: Page,
  locator: Locator,
  maxWaitMs = 350
): Promise<ElementBoundingBox | null> {
  await locator.scrollIntoViewIfNeeded().catch(() => { })
  await page
    .evaluate(
      () =>
        new Promise<void>((resolve) => {
          let done = false
          const finish = () => {
            if (done) return
            done = true
            resolve()
          }
          setTimeout(finish, 120)
          requestAnimationFrame(() => requestAnimationFrame(finish))
        })
    )
    .catch(() => { })

  const deadline = Date.now() + maxWaitMs
  let b1 = await locator.boundingBox().catch(() => null)
  if (!b1) return null

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise((r) => setTimeout(r, Math.min(60, remaining)))
    const b2 = await locator.boundingBox().catch(() => null)
    if (!b2) return b1
    if (
      Math.abs(b2.x - b1.x) <= 2 &&
      Math.abs(b2.y - b1.y) <= 2 &&
      Math.abs(b2.width - b1.width) <= 2 &&
      Math.abs(b2.height - b1.height) <= 2
    ) {
      return b2
    }
    b1 = b2
  }

  return b1
}

/** Hit-tests the center of `loc` via `elementFromPoint` to identify any overlapping interceptor element. */
export async function diagnoseInterceptor(loc: Locator): Promise<string> {
  return loc
    .evaluate((el) => {
      const r = el.getBoundingClientRect()
      const cx = Math.min(window.innerWidth - 1, Math.max(0, r.left + r.width / 2))
      const cy = Math.min(window.innerHeight - 1, Math.max(0, r.top + r.height / 2))
      const hit = document.elementFromPoint(cx, cy) as HTMLElement | null
      if (!hit || hit === el || el.contains(hit)) return ''
      const tag = hit.tagName.toLowerCase()
      const id = hit.id ? `#${hit.id}` : ''
      const cls =
        typeof hit.className === 'string' && hit.className.trim()
          ? `.${hit.className.trim().split(/\s+/).slice(0, 2).join('.')}`
          : ''
      const txt = (hit.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
      return `<${tag}${id}${cls}>${txt ? ` ("${txt}")` : ''}`
    })
    .catch(() => '')
}

/** Waits up to 4s for a transient loading overlay intercepting `loc` to clear, then retries the click. */
export async function waitForLoaderOverlayAndClick(
  page: Page,
  loc: Locator,
  label: string,
  initialInterceptor: string
): Promise<{ clicked: boolean; interceptor: string; blockedResult?: ActResult }> {
  const loaderDeadline = Date.now() + 4000
  let activeInterceptor = initialInterceptor
  while (
    Date.now() < loaderDeadline &&
    activeInterceptor &&
    LOADER_OVERLAY_RE.test(activeInterceptor)
  ) {
    await page.waitForTimeout(200).catch(() => { })
    activeInterceptor = await diagnoseInterceptor(loc)
  }
  let interceptor = activeInterceptor || initialInterceptor
  if (!activeInterceptor || !LOADER_OVERLAY_RE.test(activeInterceptor)) {
    try {
      await loc.click({ timeout: 2500 })
      return { clicked: true, interceptor }
    } catch {
      const postErrInterceptor = await diagnoseInterceptor(loc)
      if (postErrInterceptor) interceptor = postErrInterceptor
    }
  }
  if (LOADER_OVERLAY_RE.test(interceptor)) {
    return {
      clicked: false,
      interceptor,
      blockedResult: {
        stale: false,
        error: `Click on "${label}" waited for loading overlay (${interceptor}) which remained active.`,
        summary: `Click "${label}" blocked (loading overlay active)`,
      },
    }
  }
  return { clicked: false, interceptor }
}

/** Emits an optional pre-action frame, normalized cursor coordinates, and transient click ripple overlay. */
export async function emitPointerFeedback(
  page: Page,
  locator: Locator,
  kind: 'click' | 'fill' | 'select',
  label: string | undefined,
  onPointer?: (payload: ActPointerPayload) => void,
  onFrame?: (dataUrl: string) => Promise<void> | void
): Promise<void> {
  const box = await waitForElementStable(page, locator, 350)
  const vp =
    page.viewportSize() ??
    (await page
      .evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
      .catch(() => null))
  if (!box || box.width <= 0 || box.height <= 0 || !vp || vp.width <= 0 || vp.height <= 0) {
    return
  }

  const cx = box.x + box.width / 2
  const cy = box.y + box.height / 2
  if (cx < 0 || cx > vp.width || cy < 0 || cy > vp.height) {
    return
  }

  const xPct = (cx / vp.width) * 100
  const yPct = (cy / vp.height) * 100

  if (onFrame) {
    const buf = await page.screenshot({ type: 'jpeg', quality: 55 }).catch(() => null)
    if (buf) {
      await Promise.resolve(onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)).catch(() => { })
    }
  }

  onPointer?.({ xPct, yPct, kind, label, ts: Date.now() })

  if (kind === 'click') {
    await page
      .evaluate(
        ({ x, y }) => {
          const root = document.documentElement || document.body
          if (!root) return
          for (const prev of Array.from(document.querySelectorAll('[data-agent-ripple="1"]'))) {
            prev.remove()
          }
          const ripple = document.createElement('div')
          ripple.setAttribute('data-agent-ripple', '1')
          Object.assign(ripple.style, {
            pointerEvents: 'none',
            position: 'fixed',
            left: `${x}px`,
            top: `${y}px`,
            width: '28px',
            height: '28px',
            marginLeft: '-14px',
            marginTop: '-14px',
            borderRadius: '9999px',
            border: '2.5px solid rgba(99, 102, 241, 0.95)',
            background: 'rgba(99, 102, 241, 0.2)',
            boxShadow: '0 0 0 2px rgba(255, 255, 255, 0.75)',
            transform: 'scale(0.35)',
            opacity: '1',
            transition: 'transform 520ms cubic-bezier(0.16, 1, 0.3, 1), opacity 520ms ease-out',
            zIndex: '2147483647',
          })
          const dot = document.createElement('div')
          Object.assign(dot.style, {
            pointerEvents: 'none',
            position: 'absolute',
            left: '50%',
            top: '50%',
            width: '8px',
            height: '8px',
            marginLeft: '-4px',
            marginTop: '-4px',
            borderRadius: '9999px',
            background: 'rgba(99, 102, 241, 1)',
          })
          ripple.appendChild(dot)
          root.appendChild(ripple)
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              ripple.style.transform = 'scale(1.85)'
              ripple.style.opacity = '0'
            })
          })
          setTimeout(() => {
            ripple.remove()
          }, 650)
        },
        { x: cx, y: cy }
      )
      .catch(() => { })
  }
}

// --- Post-Action & Post-Submit Settlement ---

/** Waits for `domcontentloaded`, a 260ms DOM mutation quiet window, and CSS animation settlement. */
export async function waitForActionSettled(page: Page, maxMs = 2200) {
  await page.waitForLoadState('domcontentloaded', { timeout: maxMs }).catch(() => { })
  await page
    .evaluate((limitMs) => {
      return new Promise<void>((resolve) => {
        let timer = setTimeout(done, 260)
        const hard = setTimeout(done, limitMs)
        const obs = new MutationObserver(() => {
          clearTimeout(timer)
          timer = setTimeout(done, 260)
        })
        function done() {
          clearTimeout(timer)
          clearTimeout(hard)
          obs.disconnect()
          resolve()
        }
        if (document.body) {
          obs.observe(document.body, { childList: true, subtree: true, attributes: false })
        } else {
          done()
        }
      })
    }, maxMs)
    .catch(() => { })
  await waitForAnimationsSettled(page, 1200)
}

/** Polls briefly after a dropdown change to detect cascading option reloads or newly revealed fields. */
export async function waitForCascadingOrProgressiveChange(
  page: Page,
  preSnapshot: { controlCount: number; selectSignature: string },
  maxMs = 1800
): Promise<void> {
  const deadline = Date.now() + maxMs
  let detectedChange = false
  while (Date.now() < deadline) {
    const snap = await page
      .evaluate(() => {
        const vis = (el: Element) => {
          const s = window.getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
        }
        const controls = Array.from(document.querySelectorAll('input:not([type="hidden"]), select, textarea')).filter(vis)
        const selects = Array.from(document.querySelectorAll('select')).map(
          (s) => `${s.id || s.name}:${s.options.length}:${s.disabled ? '0' : '1'}`
        )
        return { controlCount: controls.length, selectSignature: selects.join('|') }
      })
      .catch(() => preSnapshot)

    if (
      snap.controlCount !== preSnapshot.controlCount ||
      snap.selectSignature !== preSnapshot.selectSignature
    ) {
      detectedChange = true
      break
    }
    await page.waitForTimeout(140).catch(() => { })
  }
  await waitForActionSettled(page, detectedChange ? 1200 : 600)
}

/** Returns true if a visible spinner, progressbar, preloader, loader image, or busy CTA is active. */
export async function hasVisibleLoader(page: Page): Promise<boolean> {
  return page
    .evaluate(
      ({ explicitSel, fallbackSel }) => {
        const isVis = (el: Element): boolean => {
          if (el.closest('[hidden], .d-none, .hidden')) return false
          const s = window.getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
            return false
          }
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && r.top < window.innerHeight && r.bottom > 0
        }

        const tokenLoaderRe = /(^|[-_\s])(pre-?loader|page-?loader|loading(-?overlay)?|loader(-?overlay)?|spinner)([-_\s]|$)/i
        const ignoreRe = /(upload|download|lazy|crop|avatar|carousel|slider)/i
        const candidates = Array.from(
          document.querySelectorAll(
            '[aria-busy="true"], [role="progressbar"], .spinner-border, .spinner-grow, .preloader, .loading-overlay, .loader-overlay, .page-loader, [id*="preloader" i], [class*="loading" i], [id*="loading" i], [class*="spinner" i], [id*="spinner" i], [class*="loader" i], [id*="loader" i]'
          )
        )
        const loaderVisible = candidates.some((el) => {
          const tag = el.tagName.toLowerCase()
          if (['script', 'style', 'link', 'input', 'label'].includes(tag)) return false
          if (el.querySelectorAll('input, select, textarea').length > 0 && el.getAttribute('aria-busy') !== 'true') {
            return false
          }
          const meta = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''}`
          if (ignoreRe.test(meta)) return false
          const matchesLoaderToken =
            el.getAttribute('aria-busy') === 'true' ||
            el.getAttribute('role') === 'progressbar' ||
            el.classList.contains('spinner-border') ||
            el.classList.contains('spinner-grow') ||
            el.classList.contains('preloader') ||
            el.classList.contains('loading-overlay') ||
            el.classList.contains('loader-overlay') ||
            el.classList.contains('page-loader') ||
            tokenLoaderRe.test(meta)
          if (!matchesLoaderToken || !isVis(el)) return false
          const r = el.getBoundingClientRect()
          return r.width >= 16 && r.height >= 16
        })
        if (loaderVisible) return true

        const loaderImgs = Array.from(
          document.querySelectorAll('img[src*="loader" i], img[src*="loading" i], img[src*="spinner" i]')
        )
        const hasLoaderImg = loaderImgs.some((img) => {
          if (!isVis(img)) return false
          const r = img.getBoundingClientRect()
          return r.width >= 16 && r.height >= 16
        })
        if (hasLoaderImg) return true

        const busyBtnRe = /\b(please\s+wait|loading|submitting|registering|processing|saving|sending)\b/i
        const buttons = Array.from(
          document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')
        )
        const hasBusyButton = buttons.some((btn) => {
          if (!isVis(btn)) return false
          const text =
            btn instanceof HTMLInputElement
              ? btn.value || ''
              : (btn as HTMLElement).innerText || btn.textContent || ''
          return busyBtnRe.test(text.trim())
        })
        if (hasBusyButton) return true

        const modalEls = Array.from(document.querySelectorAll(`${explicitSel}, ${fallbackSel}`)).filter(isVis)
        const modalText = modalEls
          .map((m) => (m as HTMLElement).innerText || '')
          .join('\n')
          .slice(0, 4000)
        const bodyText = (document.body?.innerText || '').slice(0, 4000)
        const combinedText = `${modalText}\n${bodyText}`
        return /\b(please wait|loading\s*\.{2,}|submitting\s*\.{2,}|registering\s*\.{2,}|processing\s*\.{2,}|saving\s*\.{2,}|sending\s*\.{2,})\b/i.test(
          combinedText
        )
      },
      { explicitSel: EXPLICIT_MODAL_SELECTOR, fallbackSel: FALLBACK_MODAL_SELECTOR }
    )
    .catch(() => false)
}

/** Reads visible alert, toast, and inline error/success strings from the page for post-submit polling. */
export async function collectVisibleFeedbackTexts(page: Page): Promise<string[]> {
  return page
    .evaluate((sel) => {
      return Array.from(document.querySelectorAll(sel))
        .filter((el) => {
          const s = window.getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
            return false
          }
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        })
        .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((txt) => txt.length >= 4)
    }, POST_SUBMIT_FEEDBACK_SEL)
    .catch(() => [] as string[])
}

/** Waits for post-submission navigation, in-flight mutating requests, loaders, or fresh feedback to settle. */
export async function waitForPostSubmitSettled(
  page: Page,
  watch?: {
    navPromise?: Promise<void>
    hasNavigated: () => boolean
    getInFlightCount?: () => number
    sawMutatingRequest?: () => boolean
    startUrl?: string
    preFeedbackTexts?: string[]
    maxLoaderWaitMs?: number
  }
): Promise<{ sawLoader: boolean; stillLoading: boolean; waitedMs: number }> {
  const startedAt = Date.now()
  const loaderWaitCapMs = watch?.maxLoaderWaitMs ?? 15_000
  const preFeedbackSet = new Set((watch?.preFeedbackTexts ?? []).map((t) => t.trim().toLowerCase()))
  const hasUrlChanged = (): boolean =>
    Boolean(watch?.hasNavigated() || (watch?.startUrl && page.url() !== watch.startUrl))
  const hasNewFeedback = async (): Promise<boolean> => {
    const texts = await collectVisibleFeedbackTexts(page)
    return texts.some((t) => !preFeedbackSet.has(t.trim().toLowerCase()))
  }

  await page.waitForTimeout(350).catch(() => { })
  let sawLoader = await hasVisibleLoader(page)
  let exitedEarly = false

  if (!sawLoader && !hasUrlChanged()) {
    if (!watch?.sawMutatingRequest?.()) {
      const startPollDeadline = Date.now() + 250
      while (Date.now() < startPollDeadline) {
        if (
          watch?.sawMutatingRequest?.() ||
          hasUrlChanged() ||
          (await hasVisibleLoader(page))
        ) {
          break
        }
        await page.waitForTimeout(75).catch(() => { })
      }
      if (await hasVisibleLoader(page)) {
        sawLoader = true
      }
    }

    if (!sawLoader && !hasUrlChanged()) {
      if (watch?.sawMutatingRequest?.()) {
        const reqDeadline = startedAt + loaderWaitCapMs
        while (Date.now() < reqDeadline && (watch.getInFlightCount?.() ?? 0) > 0) {
          if (await hasVisibleLoader(page)) {
            sawLoader = true
            break
          }
          if (hasUrlChanged() || (await hasNewFeedback())) {
            exitedEarly = true
            break
          }
          await page.waitForTimeout(150).catch(() => { })
        }
        if (!exitedEarly && (await hasVisibleLoader(page))) sawLoader = true
        if (!sawLoader) {
          await page.waitForTimeout(250).catch(() => { })
          await waitForAnimationsSettled(page, 600)
        }
      } else {
        await waitForActionSettled(page, 600)
      }
    }
  }

  if (sawLoader) {
    const loaderDeadline = startedAt + loaderWaitCapMs
    while (Date.now() < loaderDeadline) {
      const busy = await hasVisibleLoader(page)
      if (!busy) break
      if (hasUrlChanged() || (await hasNewFeedback())) {
        exitedEarly = true
        break
      }
      await page.waitForTimeout(300).catch(() => { })
    }
    await page.waitForTimeout(350).catch(() => { })
    await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => { })
    await waitForAnimationsSettled(page, 600)
  } else if (hasUrlChanged()) {
    await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => { })
    await page.waitForTimeout(350).catch(() => { })
    await waitForAnimationsSettled(page, 600)
  }

  const waitedMs = Date.now() - startedAt
  const stillLoading = !exitedEarly && waitedMs >= loaderWaitCapMs && (await hasVisibleLoader(page))
  return {
    sawLoader: sawLoader || stillLoading || hasUrlChanged(),
    stillLoading,
    waitedMs,
  }
}
