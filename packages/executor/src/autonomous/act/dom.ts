// Shared action types, frame/locator resolution, pointer feedback, and DOM/loader settlement waits.
// Edit this file when tuning data-agent-id fallbacks, interceptor hit-testing, or post-submit settlement polling.
import type { FrameLocator, Locator, Page, Request } from 'playwright'
import type { RecordedLocator } from '@testing-agent/shared'
import type { StandardCheckResult } from '../../standardsRunner'
import {
  EXPLICIT_MODAL_SELECTOR,
  FALLBACK_MODAL_SELECTOR,
  waitForAnimationsSettled,
  type ObservedElement,
} from '../observe'

// --- Types ---

/** Metadata recorded when an invisible/ghost overlay intercepted pointer clicks and forced a DOM click fallback. */
export interface GhostOverlayBypassInfo {
  targetLabel: string
  interceptorSelector: string
}

/** Classification returned by pre-click `elementFromPoint` hit-testing at the target's visible center. */
export type HitTestClassification =
  | { kind: 'clear' }
  | { kind: 'checkbox_label' }
  | { kind: 'loader'; selector: string; description: string }
  | { kind: 'genuine_overlay'; selector: string; description: string }
  | { kind: 'ghost_overlay'; selector: string; description: string }
  | { kind: 'other_interceptor'; selector: string; description: string }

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
  confirmationSnippet?: string
  ghostOverlayBypassed?: GhostOverlayBypassInfo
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
  afterFill?: boolean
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

const NAV_INTERACTIVE_MAX_CAP_MS = 5_500
const XHR_SETTLE_MAX_MS = 3_000
const XHR_QUIET_WINDOW_MS = 500
const XHR_POLL_INTERVAL_MS = 120
const STALE_XHR_MS = 12_000

// Skip analytics/heartbeat endpoints even on the same origin so background pings never delay navigation settle
const IGNORED_TRACKER_PATH_RE =
  /\/(?:analytics|collect|beacon|telemetry|gtag|gtm|pixel|ping|heartbeat|socket\.io|sockjs)(?:\/|$|\?)/i

interface SameOriginXhrTracker {
  getInFlightCount: () => number
  getLastActivityAt: () => number
  hasSeenRequestSince: (sinceMs: number) => boolean
}

const pageXhrTrackers = new WeakMap<Page, SameOriginXhrTracker>()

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

/** Runs `loc.evaluate` with an explicit timeout so detached locators never wait for Playwright's default timeout. */
export function evaluateLocatorBounded<R>(
  loc: Locator,
  fn: (el: SVGElement | HTMLElement) => R | Promise<R>,
  timeoutMs: number
): Promise<R> {
  return loc.evaluate(fn, undefined, { timeout: Math.max(150, timeoutMs) })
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
    const testId = await locator.getAttribute('data-testid', { timeout: 1500 }).catch(() => null)
    if (testId) return { strategy: 'testid', id: testId }

    const ariaLabel = await locator.getAttribute('aria-label', { timeout: 1500 }).catch(() => null)
    if (ariaLabel) return { strategy: 'label', text: ariaLabel }

    const css = await evaluateLocatorBounded(
      locator,
      (node) => {
        const h = node as HTMLElement
        if (h.id) return `#${CSS.escape(h.id)}`
        const name = h.getAttribute('name')
        if (name) return `${h.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`
        return h.tagName.toLowerCase()
      },
      1500
    )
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
  await locator
    .scrollIntoViewIfNeeded({ timeout: Math.min(800, Math.max(300, maxWaitMs)) })
    .catch(() => { })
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
  let b1 = await locator
    .boundingBox({ timeout: Math.min(500, Math.max(200, maxWaitMs)) })
    .catch(() => null)
  if (!b1) return null

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise((r) => setTimeout(r, Math.min(60, remaining)))
    const b2 = await locator.boundingBox({ timeout: Math.max(150, remaining) }).catch(() => null)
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
export async function diagnoseInterceptor(loc: Locator, timeoutMs = 800): Promise<string> {
  return evaluateLocatorBounded(
    loc,
    (el) => {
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
    },
    timeoutMs
  ).catch(() => '')
}

/** Classifies any element intercepting `loc`'s visible center into genuine overlay, ghost overlay, loader, or label. */
export async function inspectClickHitTest(
  loc: Locator,
  opts?: { hasOpenDialog?: boolean; timeoutMs?: number }
): Promise<HitTestClassification> {
  const timeoutMs = opts?.timeoutMs ?? 800
  if (timeoutMs < 150) return { kind: 'clear' }
  return evaluateLocatorBounded<HitTestClassification>(
    loc,
    (el) => {
      const vw = window.innerWidth || document.documentElement?.clientWidth || 1280
      const vh = window.innerHeight || document.documentElement?.clientHeight || 720
      const isChoiceInput =
        el.tagName === 'INPUT' &&
        ['checkbox', 'radio'].includes(((el as HTMLInputElement).type || '').toLowerCase())
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) {
        return isChoiceInput ? { kind: 'checkbox_label' } : { kind: 'clear' }
      }

      const visLeft = Math.max(0, r.left)
      const visRight = Math.min(vw, r.right)
      const visTop = Math.max(0, r.top)
      const visBottom = Math.min(vh, r.bottom)
      if (visRight <= visLeft || visBottom <= visTop) {
        return { kind: 'clear' }
      }

      const cx = Math.min(vw - 1, Math.max(0, visLeft + (visRight - visLeft) / 2))
      const cy = Math.min(vh - 1, Math.max(0, visTop + (visBottom - visTop) / 2))
      const hit = document.elementFromPoint(cx, cy) as HTMLElement | null
      if (!hit || hit === el || el.contains(hit)) return { kind: 'clear' }
      if (hit.contains(el) && hit.matches('button, a, label, [role="button"]')) {
        return { kind: 'clear' }
      }

      if (isChoiceInput) {
        const closestLbl = el.closest('label')
        if (closestLbl && closestLbl.contains(hit)) return { kind: 'checkbox_label' }
        if (el.id) {
          const forLbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
          if (forLbl && (forLbl === hit || forLbl.contains(hit))) return { kind: 'checkbox_label' }
        }
        const wrap = el.parentElement
        if (
          wrap &&
          wrap.contains(hit) &&
          wrap.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 1
        ) {
          return { kind: 'checkbox_label' }
        }
      }

      const formatSelector = (node: HTMLElement): string => {
        const tag = node.tagName.toLowerCase()
        const id = node.id ? `#${node.id}` : ''
        const cls =
          typeof node.className === 'string' && node.className.trim()
            ? `.${node.className.trim().split(/\s+/).slice(0, 3).join('.')}`
            : ''
        return `${tag}${id}${cls}`
      }
      const formatDescription = (node: HTMLElement): string => {
        const sel = formatSelector(node)
        const txt = (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
        return `<${sel}>${txt ? ` ("${txt}")` : ''}`
      }

      const chain: HTMLElement[] = []
      let cur: HTMLElement | null = hit
      while (cur && cur !== document.body && cur !== document.documentElement && !cur.contains(el)) {
        chain.push(cur)
        cur = cur.parentElement
      }
      if (chain.length === 0) return { kind: 'clear' }

      const invisibleClassRe = /(?:^|\s)(invisible|sr-only|visually-hidden)(?:\s|$)/i
      const ghostNode = chain.find((node) => {
        const s = window.getComputedStyle(node)
        const cls = typeof node.className === 'string' ? node.className : ''
        return (
          s.display === 'none' ||
          s.visibility === 'hidden' ||
          parseFloat(s.opacity || '1') <= 0.05 ||
          node.getAttribute('aria-hidden') === 'true' ||
          invisibleClassRe.test(cls)
        )
      })

      const hasBlockingVisibleDialog = Array.from(
        document.querySelectorAll(
          '[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"], .modal.show, .modal.in, .swal2-popup, .jconfirm-open'
        )
      ).some((dlg) => {
        if (dlg.contains(el) || (ghostNode && ghostNode.contains(dlg))) return false
        if (dlg.getAttribute('aria-hidden') === 'true') return false
        const ds = window.getComputedStyle(dlg)
        if (ds.display === 'none' || ds.visibility === 'hidden' || parseFloat(ds.opacity || '1') <= 0.05) {
          return false
        }
        const dr = dlg.getBoundingClientRect()
        return dr.width > 120 && dr.height > 80 && dr.bottom > 0 && dr.top < vh
      })

      if (ghostNode && !hasBlockingVisibleDialog) {
        return {
          kind: 'ghost_overlay',
          selector: formatSelector(ghostNode),
          description: formatDescription(ghostNode),
        }
      }

      const loaderRe = /\b(loader|loading|spinner|preloader|busy|progress|overlay-loader)\b/i
      const loaderNode = chain.find((node) => {
        const role = (node.getAttribute('role') || '').toLowerCase()
        const meta = `${node.id || ''} ${typeof node.className === 'string' ? node.className : ''}`
        return role === 'progressbar' || node.getAttribute('aria-busy') === 'true' || loaderRe.test(meta)
      })
      if (loaderNode) {
        return {
          kind: 'loader',
          selector: formatSelector(loaderNode),
          description: formatDescription(loaderNode),
        }
      }

      const genuineOverlayRe =
        /\b(modal|dialog|swal|confirm|alertdialog|backdrop|cookie|consent|gdpr|onetrust|cookiebot|paywall|interstitial|block-?ui|blocker)\b/i
      const genuineNode = chain.find((node) => {
        const tag = node.tagName.toLowerCase()
        const role = (node.getAttribute('role') || '').toLowerCase()
        const cls = typeof node.className === 'string' ? node.className : ''
        const meta = `${tag} ${node.id || ''} ${cls} ${node.getAttribute('aria-label') || ''}`
        if (
          tag === 'dialog' ||
          role === 'dialog' ||
          role === 'alertdialog' ||
          node.getAttribute('aria-modal') === 'true' ||
          node.matches('.modal, .modal-backdrop, .swal2-container, .jconfirm, .fancybox-container, .ui-dialog') ||
          genuineOverlayRe.test(meta)
        ) {
          return true
        }
        const s = window.getComputedStyle(node)
        if (s.position !== 'fixed' && s.position !== 'absolute') return false
        const nr = node.getBoundingClientRect()
        if (nr.width < vw * 0.6 || nr.height < vh * 0.5) return false
        const bgMatch = (s.backgroundColor || '').match(
          /rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(?:\s*,\s*([0-9.]+))?\s*\)/i
        )
        const bgAlpha = bgMatch?.[1] !== undefined ? parseFloat(bgMatch[1]) : 1
        return bgAlpha >= 0.08 || Boolean(s.backdropFilter && s.backdropFilter !== 'none')
      })
      if (genuineNode || hasBlockingVisibleDialog) {
        const targetOverlay = genuineNode || chain[0]
        return {
          kind: 'genuine_overlay',
          selector: formatSelector(targetOverlay),
          description: formatDescription(targetOverlay),
        }
      }

      return {
        kind: 'other_interceptor',
        selector: formatSelector(hit),
        description: formatDescription(hit),
      }
    },
    timeoutMs
  ).catch((): HitTestClassification => {
    if (opts?.hasOpenDialog) {
      return { kind: 'genuine_overlay', selector: 'dialog', description: '<dialog>' }
    }
    return { kind: 'clear' }
  })
}

/** Returns true if the element covering `loc`'s center is fixed/sticky edge chrome rather than a modal, cookie wall, or loader. */
export async function isEdgeStickyInterceptor(loc: Locator, timeoutMs = 800): Promise<boolean> {
  if (timeoutMs < 150) return false
  return evaluateLocatorBounded(
    loc,
    (el) => {
      const nonChromeRe =
        /\b(modal|dialog|swal|confirm|alertdialog|backdrop|cookie|consent|gdpr|onetrust|cookiebot|paywall|interstitial|block-?ui|blocker|preloader|spinner|loading|loader|overlay-loader)\b/i
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 720
      const r = el.getBoundingClientRect()
      const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2))
      const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2))
      const hit = document.elementFromPoint(cx, cy) as HTMLElement | null
      if (!hit || hit === el || el.contains(hit)) return false

      let foundEdgeSticky = false
      let cur: HTMLElement | null = hit
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const tag = cur.tagName.toLowerCase()
        const role = (cur.getAttribute('role') || '').toLowerCase()
        const meta = `${tag} ${cur.id || ''} ${typeof cur.className === 'string' ? cur.className : ''}`
        if (
          tag === 'dialog' ||
          role === 'dialog' ||
          role === 'alertdialog' ||
          role === 'progressbar' ||
          cur.getAttribute('aria-modal') === 'true' ||
          cur.getAttribute('aria-busy') === 'true' ||
          cur.matches('.modal, .modal-backdrop, .swal2-container, .jconfirm, .fancybox-container') ||
          nonChromeRe.test(meta)
        ) {
          return false
        }

        const style = window.getComputedStyle(cur)
        const rect = cur.getBoundingClientRect()
        const isPositioned =
          style.position === 'fixed' || style.position === 'sticky' || style.position === 'absolute'
        if (isPositioned && rect.width >= vw * 0.75 && rect.height >= vh * 0.55) {
          return false
        }

        // Only treat external fixed/sticky edge bars as sticky chrome; skip containers wrapping the target itself
        if (
          (style.position === 'fixed' || style.position === 'sticky') &&
          !cur.contains(el) &&
          rect.width >= 20 &&
          rect.height >= 12
        ) {
          const isTopChrome = rect.top <= 40 && rect.bottom > 0 && rect.height < vh * 0.35
          const isBottomChrome = rect.bottom >= vh - 40 && rect.top < vh && rect.height < vh * 0.25
          if (isTopChrome || isBottomChrome) {
            foundEdgeSticky = true
          }
        }
        cur = cur.parentElement
      }
      return foundEdgeSticky
    },
    timeoutMs
  ).catch(() => false)
}

/** Scrolls `loc` into the unobstructed vertical viewport center between active sticky top/bottom edge bars. */
export async function scrollIntoUnobstructedView(
  page: Page,
  loc: Locator,
  timeoutMs = 1500
): Promise<void> {
  if (page.isClosed() || timeoutMs < 150) return
  await evaluateLocatorBounded(
    loc,
    (el) => {
      const nonChromeRe =
        /\b(modal|dialog|swal|confirm|alertdialog|backdrop|cookie|consent|gdpr|onetrust|cookiebot|paywall|interstitial|block-?ui|blocker|preloader|spinner|loading|loader|overlay-loader)\b/i

      const isBlockingOverlay = (node: HTMLElement, vw: number, vh: number): boolean => {
        const tag = node.tagName.toLowerCase()
        const role = (node.getAttribute('role') || '').toLowerCase()
        const meta = `${tag} ${node.id || ''} ${typeof node.className === 'string' ? node.className : ''}`
        if (
          tag === 'dialog' ||
          role === 'dialog' ||
          role === 'alertdialog' ||
          role === 'progressbar' ||
          node.getAttribute('aria-modal') === 'true' ||
          node.getAttribute('aria-busy') === 'true' ||
          node.matches('.modal, .modal-backdrop, .swal2-container, .jconfirm, .fancybox-container') ||
          nonChromeRe.test(meta)
        ) {
          return true
        }
        const s = window.getComputedStyle(node)
        const r = node.getBoundingClientRect()
        const isPositioned = s.position === 'fixed' || s.position === 'sticky' || s.position === 'absolute'
        return isPositioned && r.width >= vw * 0.75 && r.height >= vh * 0.55
      }

      const measureEdgeInsets = (targetEl: Element, vw: number, vh: number) => {
        const targetRect = targetEl.getBoundingClientRect()
        const candidates = new Set<Element>()
        const probeXs = [vw * 0.25, vw * 0.5, vw * 0.75]
        const probeYs = [4, 24, 56, vh - 56, vh - 24, vh - 4]
        for (const px of probeXs) {
          for (const py of probeYs) {
            if (px < 0 || px >= vw || py < 0 || py >= vh) continue
            for (const hit of document.elementsFromPoint(px, py)) {
              let cur: Element | null = hit
              while (cur && cur !== document.body && cur !== document.documentElement) {
                candidates.add(cur)
                cur = cur.parentElement
              }
            }
          }
        }
        for (const selNode of Array.from(
          document.querySelectorAll(
            'header, nav, [role="banner"], [role="navigation"], [role="contentinfo"], footer, .navbar, .fixed-top, .fixed-bottom'
          )
        )) {
          candidates.add(selNode)
        }

        let topInset = 0
        let bottomInset = 0
        for (const cand of candidates) {
          if (!(cand instanceof HTMLElement)) continue
          if (cand === targetEl || cand.contains(targetEl)) continue
          const s = window.getComputedStyle(cand)
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
            continue
          }
          if (s.position !== 'fixed' && s.position !== 'sticky') continue
          const r = cand.getBoundingClientRect()
          if (r.width < 20 || r.height < 12) continue

          // Ignore tiny corner badges/FABs that neither span wide nor overlap the target horizontally
          const spansOrOverlapsX =
            r.width >= vw * 0.35 || (r.right > targetRect.left && r.left < targetRect.right)
          if (!spansOrOverlapsX) continue

          let blocked = false
          let anc: HTMLElement | null = cand
          while (anc && anc !== document.body && anc !== document.documentElement) {
            if (isBlockingOverlay(anc, vw, vh)) {
              blocked = true
              break
            }
            anc = anc.parentElement
          }
          if (blocked) continue

          if (r.top <= 40 && r.bottom > 0 && r.height < vh * 0.35) {
            topInset = Math.max(topInset, Math.ceil(r.bottom))
          }
          if (r.bottom >= vh - 40 && r.top < vh && r.height < vh * 0.25) {
            bottomInset = Math.max(bottomInset, Math.ceil(vh - r.top))
          }
        }

        topInset = Math.min(260, Math.max(0, topInset))
        bottomInset = Math.min(160, Math.max(0, bottomInset))
        // Ensure a usable unobstructed band remains even on short viewports
        if (topInset + bottomInset > vh - 80) {
          const excess = topInset + bottomInset - Math.max(0, vh - 80)
          bottomInset = Math.max(0, bottomInset - Math.ceil(excess / 2))
          topInset = Math.max(0, topInset - Math.floor(excess / 2))
        }
        return { topInset, bottomInset }
      }

      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 720
      let rect = el.getBoundingClientRect()
      let insets = measureEdgeInsets(el, vw, vh)

      const isOutOfSafeBand = (r: DOMRect, i: { topInset: number; bottomInset: number }) =>
        r.bottom <= 0 || r.top >= vh || r.top < i.topInset + 4 || r.bottom > vh - i.bottomInset - 4

      if (!isOutOfSafeBand(rect, insets)) return

      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior })
      rect = el.getBoundingClientRect()
      insets = measureEdgeInsets(el, vw, vh)
      if (!isOutOfSafeBand(rect, insets)) return

      const safeBandHeight = Math.max(40, vh - insets.topInset - insets.bottomInset)
      const safeCenterY = insets.topInset + safeBandHeight / 2
      const computeDelta = (r: DOMRect) =>
        r.height > safeBandHeight - 16
          ? r.top - (insets.topInset + 12)
          : r.top + r.height / 2 - safeCenterY

      const deltaY = computeDelta(rect)
      if (Math.abs(deltaY) >= 2) {
        window.scrollBy({ top: deltaY, behavior: 'instant' as ScrollBehavior })
        rect = el.getBoundingClientRect()
      }

      // Fall back to scrollable ancestor containers when the target lives inside an overflow pane
      let anc = el.parentElement
      while (anc && anc !== document.body && anc !== document.documentElement && isOutOfSafeBand(rect, insets)) {
        const s = window.getComputedStyle(anc)
        if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && anc.scrollHeight > anc.clientHeight + 4) {
          const remDelta = computeDelta(rect)
          if (Math.abs(remDelta) < 2) break
          const beforeTop = anc.scrollTop
          anc.scrollBy({ top: remDelta, behavior: 'instant' as ScrollBehavior })
          if (anc.scrollTop !== beforeTop) {
            rect = el.getBoundingClientRect()
          }
        }
        anc = anc.parentElement
      }
    },
    timeoutMs
  ).catch(() => { })
}

/** Finds an unobstructed point inside `loc`'s bounding box when a sticky edge bar partially overlaps its center. */
export async function findUnobstructedClickPoint(
  loc: Locator,
  timeoutMs = 600
): Promise<{ x: number; y: number } | null> {
  if (timeoutMs < 150) return null
  return evaluateLocatorBounded(
    loc,
    (el) => {
      const r = el.getBoundingClientRect()
      if (r.width < 4 || r.height < 4) return null
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 720
      const left = Math.max(1, r.left + 2)
      const right = Math.min(vw - 2, r.right - 2)
      const top = Math.max(1, r.top + 2)
      const bottom = Math.min(vh - 2, r.bottom - 2)
      if (right < left || bottom < top) return null

      // Probe away from whichever viewport edge is closer first so partially occluded targets find exposed halves
      const centerInUpperHalf = r.top + r.height / 2 < vh / 2
      const yFracs = centerInUpperHalf ? [0.85, 0.7, 0.5, 0.25] : [0.15, 0.3, 0.5, 0.75]
      const xFracs = [0.5, 0.25, 0.75, 0.12, 0.88]

      for (const yf of yFracs) {
        const py = top + (bottom - top) * yf
        for (const xf of xFracs) {
          const px = left + (right - left) * xf
          const hit = document.elementFromPoint(px, py)
          if (hit && (hit === el || el.contains(hit))) {
            return { x: Math.round(px - r.left), y: Math.round(py - r.top) }
          }
        }
      }
      return null
    },
    timeoutMs
  ).catch(() => null)
}

/** Returns bounding-box drift and carousel-track membership for a click target, rejecting when a modal/backdrop covers it. */
export async function inspectCarouselClickTarget(
  loc: Locator,
  timeoutMs = 600
): Promise<{ inCarousel: boolean; isDrifting: boolean; blocker: string }> {
  if (timeoutMs < 150) return { inCarousel: false, isDrifting: false, blocker: '' }
  const firstBox = await loc.boundingBox({ timeout: Math.min(250, timeoutMs) }).catch(() => null)
  const meta = await evaluateLocatorBounded<{ inCarousel: boolean; blocker: string }>(
    loc,
    (el) => {
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 720
      const r = el.getBoundingClientRect()
      const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2))
      const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2))
      const hit = document.elementFromPoint(cx, cy) as HTMLElement | null

      // Never treat a target behind a blocking modal/backdrop/loader as a safe carousel recovery target
      if (hit && hit !== el && !el.contains(hit)) {
        const blockerRe =
          /\b(modal|dialog|swal|confirm|alertdialog|backdrop|cookie|consent|gdpr|paywall|interstitial|block-?ui|blocker|preloader|spinner|loading|loader)\b/i
        let cur: HTMLElement | null = hit
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const role = (cur.getAttribute('role') || '').toLowerCase()
          const s = window.getComputedStyle(cur)
          const cr = cur.getBoundingClientRect()
          const hitMeta = `${cur.tagName.toLowerCase()} ${cur.id || ''} ${typeof cur.className === 'string' ? cur.className : ''}`
          const isLargeBackdrop =
            (s.position === 'fixed' || s.position === 'absolute') &&
            cr.width >= vw * 0.6 &&
            cr.height >= vh * 0.6 &&
            !cur.contains(el)
          if (
            role === 'dialog' ||
            role === 'alertdialog' ||
            cur.getAttribute('aria-modal') === 'true' ||
            cur.getAttribute('aria-busy') === 'true' ||
            blockerRe.test(hitMeta) ||
            isLargeBackdrop
          ) {
            return { inCarousel: false, blocker: `<${cur.tagName.toLowerCase()}>` }
          }
          cur = cur.parentElement
        }
      }

      for (const prev of Array.from(document.querySelectorAll('[data-agent-carousel-hover]'))) {
        prev.removeAttribute('data-agent-carousel-hover')
      }

      const carouselRe =
        /(?:^|[-_\s])(carousel|slider|swiper|slick|owl|splide|glide|flickity|marquee|ticker)(?:[-_\s]|$)/i
      let carouselHost: Element | null = null
      let cur: Element | null = el.parentElement
      for (let hops = 0; hops < 10 && cur && cur !== document.body && cur !== document.documentElement; hops++) {
        if (cur.tagName === 'MARQUEE') {
          carouselHost = cur
        } else {
          const roleDesc = (cur.getAttribute('aria-roledescription') || '').toLowerCase()
          const cMeta = `${cur.id || ''} ${typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''}`
          if (roleDesc === 'carousel' || roleDesc === 'slide' || carouselRe.test(cMeta)) {
            carouselHost = cur
          } else if (!cur.matches('html, body, main, header, footer, form, table')) {
            const cs = window.getComputedStyle(cur)
            if (
              cur.clientWidth >= 180 &&
              cur.clientHeight >= 40 &&
              cur.clientHeight <= 700 &&
              ((['auto', 'scroll', 'hidden'].includes(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 24) ||
                (cs.transform !== 'none' && (cs.display === 'flex' || cs.whiteSpace === 'nowrap')))
            ) {
              carouselHost = cur
            }
          }
        }
        cur = cur.parentElement
      }

      if (carouselHost) {
        carouselHost.setAttribute('data-agent-carousel-hover', '1')
        return { inCarousel: true, blocker: '' }
      }
      return { inCarousel: false, blocker: '' }
    },
    Math.min(400, timeoutMs)
  ).catch(() => ({ inCarousel: false, blocker: '' }))

  if (meta.blocker) {
    return { inCarousel: false, isDrifting: false, blocker: meta.blocker }
  }

  let isDrifting = false
  if (firstBox) {
    await new Promise((r) => setTimeout(r, 85))
    const secondBox = await loc.boundingBox({ timeout: 200 }).catch(() => null)
    if (
      secondBox &&
      (Math.abs(secondBox.x - firstBox.x) > 1.5 || Math.abs(secondBox.y - firstBox.y) > 1.5)
    ) {
      isDrifting = true
    }
  }
  return { inCarousel: meta.inCarousel, isDrifting, blocker: '' }
}

/** Captures a compact pre-action `[MAIN]` text baseline to distinguish newly rendered in-page confirmations. */
export async function readMainTextSnippet(page: Page): Promise<string> {
  return raceValueWithTimeout(
    page
      .evaluate(() => {
        const root =
          document.querySelector('main, [role="main"], #main, #main-content, .main-content, #content, .content') ||
          document.body
        if (!root) return ''
        const clone = root.cloneNode(true) as HTMLElement
        clone
          .querySelectorAll(
            'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="complementary"], [role="contentinfo"], .sidebar, #sidebar, .navbar, .breadcrumb, script, style, noscript, svg'
          )
          .forEach((n) => n.remove())
        return (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 1200)
      })
      .catch(() => ''),
    350,
    ''
  )
}

/** Extracts a concise `[MAIN]` or confirmation-modal heading + instruction snippet before any auto-redirect fires. */
export async function extractConfirmationSnapshot(
  page: Page,
  opts?: { preMainText?: string; routeChanged?: boolean }
): Promise<string | undefined> {
  const raw = await raceValueWithTimeout(
    page
      .evaluate(
        ({ preText, didNavigate }) => {
          const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
          const isVis = (el: Element): boolean => {
            const s = window.getComputedStyle(el)
            if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
              return false
            }
            const r = el.getBoundingClientRect()
            return r.width > 1 && r.height > 1
          }
          const titleAndHeadings = norm(
            `${document.title || ''} ${Array.from(document.querySelectorAll('h1, h2'))
              .slice(0, 2)
              .map((h) => h.textContent || '')
              .join(' ')}`
          )
          if (/\b(404|403|500|502|503|not\s+found|server\s+error|something\s+went\s+wrong|access\s+denied)\b/i.test(titleAndHeadings)) {
            return ''
          }

          const hasManyInputs = (root: Element): boolean =>
            root.querySelectorAll(
              'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea'
            ).length >= 2 || Boolean(root.querySelector('input[type="password"]'))

          // Check visible non-form confirmation dialog first, then [MAIN] content area
          const dialogCands = Array.from(
            document.querySelectorAll(
              '[role="dialog"], [role="alertdialog"], dialog[open], .modal.show, .modal.in, .swal2-popup, .jconfirm-box'
            )
          ).filter((el) => isVis(el) && !hasManyInputs(el))

          const mainRoot =
            dialogCands[0] ||
            document.querySelector('main, [role="main"], #main, #main-content, .main-content, #content, .content') ||
            document.body
          if (!mainRoot || (!dialogCands[0] && hasManyInputs(mainRoot))) return ''

          const clone = mainRoot.cloneNode(true) as HTMLElement
          clone
            .querySelectorAll(
              'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="complementary"], [role="contentinfo"], .sidebar, #sidebar, .header, #header, .footer, #footer, .navbar, .breadcrumb, script, style, noscript, svg, button, input, select, textarea'
            )
            .forEach((n) => n.remove())

          const headingEl = mainRoot.querySelector('h1, h2, h3, h4, .modal-title, .swal2-title')
          const heading = headingEl && isVis(headingEl) ? norm(headingEl.textContent || '') : ''
          const bodyParts: string[] = []
          const seen = new Set<string>()
          if (heading && heading.length >= 3) {
            seen.add(heading.toLowerCase())
            bodyParts.push(heading)
          }
          for (const node of Array.from(
            clone.querySelectorAll('h1, h2, h3, h4, p, li, [role="alert"], [role="status"], .alert, .message')
          )) {
            const txt = norm(node.textContent || '')
            if (txt.length < 6 || txt.length > 340) continue
            const low = txt.toLowerCase()
            if (seen.has(low) || (heading && low === heading.toLowerCase())) continue
            seen.add(low)
            bodyParts.push(txt)
            if (bodyParts.join(' ').length >= 360) break
          }
          let combined = norm(bodyParts.join(' — '))
          if (!combined || combined.length < 12) {
            combined = norm(clone.textContent || '')
          }
          if (!combined || combined.length < 10) return ''

          const confirmRe =
            /\b(thank(?:\s*you|\s*s)?|success(?:fully)?|congratulations|confirmed|submitted|registered|account\s+(?:created|registered)|booking\s+confirmed|order\s+(?:placed|confirmed|received)|application\s+(?:submitted|received)|activat(?:e|ion)|verif(?:y|ication)|confirm\s+your\s+(?:email|account)|check\s+your\s+(?:email|inbox|spam|junk|sms)|inbox|spam|pending\s+approval|under\s+review|awaiting\s+approval|admin\s+approval|reference\s*(?:id|number|no|#)|order\s*(?:id|number|no|#)|booking\s*(?:id|number|no|#)|confirmation\s*(?:id|number|code|#))\b/i
          if (!confirmRe.test(combined)) return ''

          if (!didNavigate && preText) {
            const preLow = preText.toLowerCase()
            if (preLow.includes(combined.slice(0, 100).toLowerCase())) return ''
          }

          if (combined.length > 360) {
            const cut = combined.slice(0, 357)
            const sp = cut.lastIndexOf(' ')
            combined = `${(sp > 200 ? cut.slice(0, sp) : cut).replace(/[,;:\s]+$/, '')}...`
          }
          return combined
        },
        { preText: opts?.preMainText || '', didNavigate: Boolean(opts?.routeChanged) }
      )
      .catch(() => ''),
    500,
    ''
  )
  return raw ? raw : undefined
}

/** Waits up to 4s (bounded by click deadline) for a transient loading overlay to clear, then retries the click. */
export async function waitForLoaderOverlayAndClick(
  page: Page,
  loc: Locator,
  label: string,
  initialInterceptor: string,
  opts?: { deadline?: number; hasNavigated?: () => boolean }
): Promise<{ clicked: boolean; interceptor: string; blockedResult?: ActResult }> {
  const loaderDeadline = Math.min(Date.now() + 4000, opts?.deadline ?? Infinity)
  let activeInterceptor = initialInterceptor
  while (
    Date.now() < loaderDeadline &&
    activeInterceptor &&
    LOADER_OVERLAY_RE.test(activeInterceptor)
  ) {
    if (opts?.hasNavigated?.()) return { clicked: true, interceptor: '' }
    await page.waitForTimeout(Math.min(200, Math.max(50, loaderDeadline - Date.now()))).catch(() => { })
    if (opts?.hasNavigated?.()) return { clicked: true, interceptor: '' }
    const probeMs = Math.min(800, Math.max(150, loaderDeadline - Date.now()))
    activeInterceptor = await diagnoseInterceptor(loc, probeMs)
  }
  if (opts?.hasNavigated?.()) return { clicked: true, interceptor: '' }

  let interceptor = activeInterceptor || initialInterceptor
  if (!activeInterceptor || !LOADER_OVERLAY_RE.test(activeInterceptor)) {
    const clickTimeout = opts?.deadline ? Math.min(2500, opts.deadline - Date.now()) : 2500
    if (clickTimeout >= 300) {
      try {
        await loc.click({ timeout: clickTimeout, noWaitAfter: true })
        return { clicked: true, interceptor }
      } catch {
        if (opts?.hasNavigated?.()) return { clicked: true, interceptor: '' }
        const postProbeMs = opts?.deadline ? Math.min(600, opts.deadline - Date.now()) : 600
        if (postProbeMs >= 150) {
          const postErrInterceptor = await diagnoseInterceptor(loc, postProbeMs)
          if (postErrInterceptor) interceptor = postErrInterceptor
        }
      }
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
    const buf = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 2000 }).catch(() => null)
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

/** Races an async browser wait against a Node-side deadline so stalled renderers never hang settlement. */
async function raceWithTimeout(task: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      task.catch(() => { }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Races a value-returning async browser probe against a cleared Node-side timeout, returning `fallback` on timeout. */
async function raceValueWithTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  fallback: T
): Promise<T> {
  if (timeoutMs <= 0) return fallback
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Yields for a bounded Node-side delay without depending on Playwright frame liveness. */
function sleepBounded(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Attaches an idempotent per-page tracker for in-flight same-origin `xhr` / `fetch` data requests. */
export function attachSameOriginXhrTracker(page: Page): SameOriginXhrTracker {
  const existing = pageXhrTrackers.get(page)
  if (existing) return existing

  const inFlight = new Map<Request, number>()
  let lastActivityAt = 0
  let lastStartAt = 0

  const isTrackedSameOriginXhr = (req: Request): boolean => {
    const rType = req.resourceType()
    // Ignore images, fonts, media, scripts, stylesheets, and third-party ad/analytics domains
    if (rType !== 'xhr' && rType !== 'fetch') return false
    let pageOrigin = ''
    try {
      const curUrl = page.url()
      if (!curUrl || curUrl === 'about:blank') return false
      pageOrigin = normActOrigin(curUrl)
    } catch {
      return false
    }
    try {
      const parsed = new URL(req.url())
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      if (normActOrigin(parsed.origin) !== pageOrigin) return false
      if (IGNORED_TRACKER_PATH_RE.test(`${parsed.pathname}${parsed.search}`)) return false
      return true
    } catch {
      return false
    }
  }

  const pruneStale = (now: number) => {
    for (const [req, startedAt] of inFlight) {
      if (now - startedAt > STALE_XHR_MS) inFlight.delete(req)
    }
  }

  const onRequest = (req: Request) => {
    if (!isTrackedSameOriginXhr(req)) return
    const now = Date.now()
    inFlight.set(req, now)
    lastActivityAt = now
    lastStartAt = now
  }

  const onRequestDone = (req: Request) => {
    if (inFlight.delete(req)) {
      lastActivityAt = Date.now()
    }
  }

  const onClose = () => {
    inFlight.clear()
    page.off('request', onRequest)
    page.off('requestfinished', onRequestDone)
    page.off('requestfailed', onRequestDone)
    page.off('close', onClose)
  }

  page.on('request', onRequest)
  page.on('requestfinished', onRequestDone)
  page.on('requestfailed', onRequestDone)
  page.on('close', onClose)

  const tracker: SameOriginXhrTracker = {
    getInFlightCount: () => {
      pruneStale(Date.now())
      return inFlight.size
    },
    getLastActivityAt: () => lastActivityAt,
    hasSeenRequestSince: (sinceMs: number) => lastStartAt >= sinceMs,
  }
  pageXhrTrackers.set(page, tracker)
  return tracker
}

/** Runs a quick bounded probe of visible non-chrome main-region body content to detect render stabilization. */
async function probeMainContentState(
  page: Page,
  timeoutMs = 250
): Promise<{ hasContent: boolean; sig: string } | null> {
  if (timeoutMs < 80) return null
  return raceValueWithTimeout(
    page
      .evaluate(() => {
        const chromeSel =
          'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="complementary"], [role="contentinfo"], .sidebar, #sidebar, [class*="sidebar" i], [id*="sidebar" i], .widget-area, .navbar, .header, .footer, .breadcrumb, .breadcrumbs'
        const isVis = (el: Element): boolean => {
          const s = window.getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
            return false
          }
          const r = el.getBoundingClientRect()
          return r.width > 1 && r.height > 1
        }
        const root =
          document.querySelector('main, [role="main"]') ||
          document.querySelector('#main, #main-content, #primary, .main-content, .content-area') ||
          document.body
        if (!root) return { hasContent: false, sig: '0:0:0:0' }

        const excluded = (el: Element): boolean => {
          const hit = el.closest(chromeSel)
          return Boolean(hit && hit !== root && (root === document.body || root.contains(hit)))
        }
        const loadingRe = /^(?:loading|please\s+wait|fetching|updating)(?:\s+\w+){0,2}[\s.!…]*$/i

        let cards = 0
        for (const el of Array.from(root.querySelectorAll('article, [role="article"]'))) {
          if (cards >= 6) break
          if (!isVis(el) || excluded(el)) continue
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
          if (txt.length >= 25 && !loadingRe.test(txt)) cards++
        }

        let paras = 0
        for (const el of Array.from(root.querySelectorAll('p, td, blockquote, dd'))) {
          if (paras >= 6) break
          if (!isVis(el) || excluded(el)) continue
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
          if (txt.length >= 25 && !loadingRe.test(txt)) paras++
        }

        let links = 0
        for (const a of Array.from(root.querySelectorAll('a[href]'))) {
          if (links >= 6) break
          if (!isVis(a) || excluded(a)) continue
          const href = (a.getAttribute('href') || '').trim()
          if (!href || href.startsWith('#') || /^(?:javascript|mailto|tel):/i.test(href)) continue
          const txt = (a.textContent || '').replace(/\s+/g, ' ').trim()
          if (txt.length >= 12) links++
        }

        let imgs = 0
        for (const img of Array.from(root.querySelectorAll('img'))) {
          if (imgs >= 6) break
          if (!isVis(img) || excluded(img)) continue
          const hImg = img as HTMLImageElement
          const r = img.getBoundingClientRect()
          if (hImg.complete && hImg.naturalWidth >= 48 && hImg.naturalHeight >= 32 && r.width >= 48 && r.height >= 32) {
            imgs++
          }
        }

        const hasContent = cards > 0 || paras > 0 || imgs > 0 || links >= 2
        return { hasContent, sig: `${cards}:${paras}:${links}:${imgs}` }
      })
      .catch(() => null),
    timeoutMs,
    null
  )
}

/** Waits boundedly until same-origin `xhr`/`fetch` requests quiet down (~500ms) or main content stabilizes. */
export async function waitForSameOriginXhrSettled(
  page: Page,
  maxMs = XHR_SETTLE_MAX_MS,
  opts?: { requireContentOrFullWait?: boolean }
): Promise<void> {
  const budgetMs = Math.max(0, Math.min(maxMs, 5_000))
  if (budgetMs < 150) return

  const tracker = attachSameOriginXhrTracker(page)
  const startedAt = Date.now()
  const deadline = startedAt + budgetMs
  const remaining = () => Math.max(0, deadline - Date.now())

  // Short initial yield gives DOMContentLoaded listeners time to launch initial same-origin AJAX calls
  await sleepBounded(Math.min(180, remaining()))
  if (remaining() <= 0) return

  let initialSig: string | null = null
  let lastSig = ''
  let stableContentSince = 0
  let lastProbeAt = 0

  while (Date.now() < deadline) {
    const now = Date.now()
    const inFlight = tracker.getInFlightCount()
    const lastActivity = Math.max(startedAt, tracker.getLastActivityAt())
    const quietMs = inFlight === 0 ? now - lastActivity : 0
    const sawRecentXhr = tracker.hasSeenRequestSince(startedAt - 2_000)

    let hasContent = stableContentSince > 0
    if (now - lastProbeAt >= 240 || (inFlight === 0 && quietMs >= 320)) {
      lastProbeAt = now
      const probe = await probeMainContentState(page, Math.min(250, remaining()))
      if (probe) {
        if (initialSig === null) initialSig = probe.sig
        hasContent = probe.hasContent
        if (probe.hasContent && probe.sig === lastSig) {
          if (!stableContentSince) stableContentSince = now
        } else {
          lastSig = probe.sig
          stableContentSince = probe.hasContent ? now : 0
        }
      }
    }

    const contentStableMs = stableContentSince > 0 ? now - stableContentSince : 0
    const contentChangedDuringWait = Boolean(initialSig !== null && lastSig && lastSig !== initialSig)

    if (opts?.requireContentOrFullWait) {
      // Explicit agent wait exits early only when NEW main content actually rendered and XHR quieted
      if (
        hasContent &&
        contentChangedDuringWait &&
        contentStableMs >= 400 &&
        inFlight === 0 &&
        quietMs >= XHR_QUIET_WINDOW_MS
      ) {
        return
      }
    } else {
      if (inFlight === 0 && quietMs >= XHR_QUIET_WINDOW_MS) return
      if (inFlight === 0 && !sawRecentXhr && hasContent && contentStableMs >= 260) return
    }

    const stepMs = Math.min(XHR_POLL_INTERVAL_MS, remaining())
    if (stepMs <= 0) break
    await sleepBounded(stepMs)
  }
}

/** Bounded explicit wait used by the `wait` action so slow AJAX/lazy feeds can finish rendering. */
export async function waitForBoundedContentWait(page: Page, maxMs = 2_500): Promise<number> {
  const startedAt = Date.now()
  const budgetMs = Math.max(200, Math.min(maxMs, 5_000))
  await raceWithTimeout(
    waitForSameOriginXhrSettled(page, budgetMs, { requireContentOrFullWait: true }),
    budgetMs + 150
  )
  const animBudget = Math.min(300, Math.max(0, startedAt + budgetMs + 300 - Date.now()))
  if (animBudget >= 100) {
    await raceWithTimeout(waitForAnimationsSettled(page, animBudget), animBudget + 150)
  }
  return Date.now() - startedAt
}

/** Waits (bounded <= 5s) for `domcontentloaded`, a 260ms DOM mutation quiet window, and CSS animation settlement. */
export async function waitForActionSettled(page: Page, maxMs = 2200, hardCapMs = 5000) {
  const startedAt = Date.now()
  // Single overall cap prevents domcontentloaded + mutation observer + animations from stacking past hardCapMs
  const totalCapMs = Math.min(hardCapMs, Math.max(400, Math.min(maxMs + 1200, 5000)))
  const remaining = () => Math.max(0, startedAt + totalCapMs - Date.now())

  await page.waitForLoadState('domcontentloaded', { timeout: Math.min(maxMs, totalCapMs) }).catch(() => { })

  const mutationBudget = Math.min(maxMs, remaining())
  if (mutationBudget >= 200) {
    await raceWithTimeout(
      page
        .evaluate((limitMs) => {
          return new Promise<void>((resolve) => {
            const carouselRe =
              /(?:^|[-_\s])(carousel|slider|swiper|slick|owl|splide|glide|flickity|marquee|ticker)(?:[-_\s]|$)/i
            const isCarouselMutation = (target: Node): boolean => {
              let cur: Element | null =
                target.nodeType === Node.ELEMENT_NODE ? (target as Element) : target.parentElement
              for (let hops = 0; hops < 10 && cur && cur !== document.body; hops++) {
                if (cur.tagName === 'MARQUEE') return true
                const roleDesc = (cur.getAttribute('aria-roledescription') || '').toLowerCase()
                if (roleDesc === 'carousel' || roleDesc === 'slide') return true
                const meta = `${cur.id || ''} ${typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''}`
                if (carouselRe.test(meta)) return true
                cur = cur.parentElement
              }
              return false
            }

            let timer = setTimeout(done, 260)
            const hard = setTimeout(done, limitMs)
            const obs = new MutationObserver((mutations) => {
              // Ignore continuous carousel/slider/ticker DOM churn so rotating banners never stall settle timers
              const hasNonCarouselChange = mutations.some((m) => !isCarouselMutation(m.target))
              if (!hasNonCarouselChange) return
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
        }, mutationBudget)
        .catch(() => { }),
      mutationBudget + 250
    )
  }

  const animBudget = Math.min(1200, remaining())
  if (animBudget >= 150) {
    await raceWithTimeout(waitForAnimationsSettled(page, animBudget), animBudget + 250)
  }
}

/** Waits (bounded <= 5.5s) for `domcontentloaded`, same-origin XHR/fetch quiet settle, and brief DOM stabilization. */
export async function waitForNavigationInteractive(page: Page, maxMs = 5000): Promise<void> {
  const startedAt = Date.now()
  const totalCapMs = Math.max(500, Math.min(maxMs, NAV_INTERACTIVE_MAX_CAP_MS))
  const deadline = startedAt + totalCapMs
  const remaining = () => Math.max(0, deadline - Date.now())

  const dclBudget = remaining()
  if (dclBudget > 0) {
    await raceWithTimeout(
      page.waitForLoadState('domcontentloaded', { timeout: dclBudget }),
      dclBudget
    )
  }

  const xhrBudget = Math.min(XHR_SETTLE_MAX_MS, remaining())
  if (xhrBudget >= 200) {
    await raceWithTimeout(waitForSameOriginXhrSettled(page, xhrBudget), xhrBudget + 150)
  }

  const settleBudget = Math.min(1_000, remaining())
  if (settleBudget >= 200) {
    await raceWithTimeout(
      waitForActionSettled(page, settleBudget, settleBudget),
      settleBudget + 150
    )
  }
}

/** Polls briefly after a dropdown change to detect cascading option reloads or newly revealed fields. */
export async function waitForCascadingOrProgressiveChange(
  page: Page,
  preSnapshot: { controlCount: number; selectSignature: string },
  maxMs = 1800
): Promise<boolean> {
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
  return detectedChange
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
    preMainText?: string
    maxLoaderWaitMs?: number
  }
): Promise<{ sawLoader: boolean; stillLoading: boolean; waitedMs: number; confirmationSnippet?: string }> {
  const startedAt = Date.now()
  const loaderWaitCapMs = watch?.maxLoaderWaitMs ?? 15_000
  const preFeedbackSet = new Set((watch?.preFeedbackTexts ?? []).map((t) => t.trim().toLowerCase()))
  const hasUrlChanged = (): boolean =>
    Boolean(watch?.hasNavigated() || (watch?.startUrl && page.url() !== watch.startUrl))
  const hasNewFeedback = async (): Promise<boolean> => {
    const texts = await collectVisibleFeedbackTexts(page)
    return texts.some((t) => !preFeedbackSet.has(t.trim().toLowerCase()))
  }

  let confirmationSnippet: string | undefined
  const captureConfirmationNow = async (routeChanged: boolean) => {
    if (confirmationSnippet) return
    confirmationSnippet = await extractConfirmationSnapshot(page, {
      preMainText: watch?.preMainText,
      routeChanged,
    })
  }

  await page.waitForTimeout(350).catch(() => { })
  if (hasUrlChanged()) {
    await page.waitForLoadState('domcontentloaded', { timeout: 2_500 }).catch(() => { })
    await captureConfirmationNow(true)
  }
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
        if (hasUrlChanged()) {
          await page.waitForLoadState('domcontentloaded', { timeout: 2_500 }).catch(() => { })
          await captureConfirmationNow(true)
        }
        if (!sawLoader) {
          await page.waitForTimeout(250).catch(() => { })
          await captureConfirmationNow(hasUrlChanged())
          await raceWithTimeout(waitForAnimationsSettled(page, 600), 900)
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
    await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => { })
    // Snapshot confirmation before extra animation/redirect settle so short-lived /thanks pages are preserved
    await captureConfirmationNow(hasUrlChanged())
    await page.waitForTimeout(350).catch(() => { })
    await captureConfirmationNow(hasUrlChanged())
    await raceWithTimeout(waitForAnimationsSettled(page, 600), 900)
  } else if (hasUrlChanged()) {
    await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => { })
    await captureConfirmationNow(true)
    await page.waitForTimeout(350).catch(() => { })
    await captureConfirmationNow(true)
    await raceWithTimeout(waitForAnimationsSettled(page, 600), 900)
  }

  if (!confirmationSnippet) {
    await captureConfirmationNow(hasUrlChanged())
  }

  const waitedMs = Date.now() - startedAt
  const stillLoading = !exitedEarly && waitedMs >= loaderWaitCapMs && (await hasVisibleLoader(page))
  return {
    sawLoader: sawLoader || stillLoading || hasUrlChanged(),
    stillLoading,
    waitedMs,
    ...(confirmationSnippet ? { confirmationSnippet } : {}),
  }
}
