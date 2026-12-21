// Universal browser-side MutationObserver and computed-HSL feedback collector for toasts, alerts, and banners.
// Main entry points: `startFeedbackCollector`, `collectFeedbackEvents`, and `formatCapturedFeedbackSummary`.
import type { Page } from 'playwright'

// --- Types & Constants ---

/** Visual semantic tone classified strictly from computed RGB/HSL styles, or `'info'` for confirmation captures. */
export type FeedbackTone = 'danger' | 'warning' | 'success' | 'neutral' | 'info'

/** Structural UI container kind detected from ARIA roles, floating layers, banners, or post-submit confirmations. */
export type FeedbackKind = 'floating' | 'alert' | 'dialog' | 'banner' | 'confirmation'

/** Single transient or persistent UI feedback message captured during an action window. */
export interface CapturedFeedbackEvent {
  text: string
  tone: FeedbackTone
  kind: FeedbackKind
  persisted: boolean
}

/** Pre-action baseline returned by `startFeedbackCollector` to diff post-action feedback across reloads. */
export interface FeedbackPreSnapshot {
  baselineTexts: string[]
  url: string
}

interface BridgeOutput {
  baselineTexts: string[]
  url: string
  events: CapturedFeedbackEvent[]
}

const TONE_PRIORITY: Record<FeedbackTone, number> = {
  neutral: 0,
  info: 1,
  success: 2,
  warning: 3,
  danger: 4,
}

const KIND_PRIORITY: Record<FeedbackKind, number> = {
  banner: 0,
  floating: 1,
  dialog: 2,
  confirmation: 3,
  alert: 4,
}

const PROGRESS_START_RE =
  /^(?:checking|loading|verifying|validating|saving|submitting|processing|please\s+wait|fetching|searching|uploading|updating|sending|connecting|authenticating|redirecting|preparing|initializing|calculating)\b/i

const PROGRESS_VERB_RE =
  /\b(?:checking|loading|verifying|validating|saving|submitting|processing|fetching|searching|uploading|updating|sending|connecting|authenticating|redirecting|working|waiting)\b/i

const PROGRESS_FAILURE_RE =
  /\b(?:error|failed|failure|invalid|unable|cannot|can't|denied|rejected|expired|unavailable|not\s+available|not\s+active|not\s+found|not\s+allowed|wrong|incorrect|forbidden|unauthorized|blocked|already\s+(?:exists?|taken|registered|used))\b/i

// --- Helpers ---

/** Normalizes feedback text for case-insensitive baseline filtering and deduplication. */
function normalizeFeedbackText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Returns true for universal transient async-progress messages (e.g. "Checking...", "Loading...", "Please wait"). */
export function isTransientProgressText(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized || normalized.length > 140) return false
  if (PROGRESS_FAILURE_RE.test(normalized)) return false
  if (PROGRESS_START_RE.test(normalized)) return true
  return /(?:\.{2,}|…)$/.test(normalized) && PROGRESS_VERB_RE.test(normalized)
}

/** Merges duplicate captured events by normalized text, preserving the highest-priority tone and persistence. */
function mergeCapturedEvents(events: CapturedFeedbackEvent[]): CapturedFeedbackEvent[] {
  const byKey = new Map<string, CapturedFeedbackEvent>()
  for (const ev of events) {
    const cleanText = ev.text.replace(/\s+/g, ' ').trim()
    const maxLen = ev.kind === 'confirmation' ? 400 : 220
    if (cleanText.length < 4 || cleanText.length > maxLen) continue
    const key = normalizeFeedbackText(cleanText)
    if (!key) continue
    const prev = byKey.get(key)
    if (!prev) {
      byKey.set(key, { ...ev, text: cleanText })
      continue
    }
    const tone = TONE_PRIORITY[ev.tone] >= TONE_PRIORITY[prev.tone] ? ev.tone : prev.tone
    const kind = KIND_PRIORITY[ev.kind] >= KIND_PRIORITY[prev.kind] ? ev.kind : prev.kind
    byKey.set(key, {
      text: prev.text,
      tone,
      kind,
      persisted: prev.persisted || ev.persisted,
    })
  }
  // Drop vanished async-progress flashes while preserving real transient errors (e.g. auto-dismissing danger toasts)
  const meaningful = Array.from(byKey.values()).filter(
    (ev) => ev.persisted || !isTransientProgressText(ev.text)
  )
  const sorted = meaningful.sort((a, b) => {
    const toneDiff = TONE_PRIORITY[b.tone] - TONE_PRIORITY[a.tone]
    if (toneDiff !== 0) return toneDiff
    return KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind]
  })
  return sorted.slice(0, 12)
}

/** Filters out events whose normalized text already existed before the action started. */
function filterOutBaselineEvents(
  events: CapturedFeedbackEvent[],
  preSnapshot?: FeedbackPreSnapshot,
  extraBaselineTexts: string[] = []
): CapturedFeedbackEvent[] {
  const baseline = new Set<string>()
  for (const raw of [...(preSnapshot?.baselineTexts ?? []), ...extraBaselineTexts]) {
    const key = normalizeFeedbackText(raw)
    if (key) baseline.add(key)
  }
  if (baseline.size === 0) return events
  return events.filter((ev) => !baseline.has(normalizeFeedbackText(ev.text)))
}

/** Runs the shared browser-side feedback observer and DOM scanner in `start` or `collect` mode. */
async function runFeedbackBridge(
  page: Page,
  mode: 'start' | 'collect',
  reset: boolean,
  preUrl = ''
): Promise<BridgeOutput> {
  return page
    .evaluate(
      ({ runMode, shouldReset, prevUrl }): BridgeOutput => {
        type Tone = 'danger' | 'warning' | 'success' | 'neutral' | 'info'
        type Kind = 'floating' | 'alert' | 'dialog' | 'banner' | 'confirmation'
        interface StoredEvent {
          text: string
          tone: Tone
          kind: Kind
          persisted: boolean
          el: Element | null
        }
        interface CollectorState {
          active: boolean
          observer: MutationObserver
          timers: number[]
          baselineTexts: string[]
          baselineSet: Set<string>
          events: Map<string, StoredEvent>
        }

        const COLLECTOR_KEY = '__qaFeedbackCollector'
        const win = window as unknown as Record<string, CollectorState | undefined>
        const toneRank: Record<Tone, number> = { neutral: 0, info: 1, success: 2, warning: 3, danger: 4 }
        const kindRank: Record<Kind, number> = { banner: 0, floating: 1, dialog: 2, confirmation: 3, alert: 4 }

        const normText = (s: string): string => s.replace(/\s+/g, ' ').trim()
        const normKey = (s: string): string => normText(s).toLowerCase()

        const parseRgbColor = (
          raw: string | null | undefined
        ): { r: number; g: number; b: number; a: number } | null => {
          if (!raw) return null
          const m = raw.match(
            /rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i
          )
          if (!m) return null
          const r = Number(m[1])
          const g = Number(m[2])
          const b = Number(m[3])
          let a = 1
          if (m[4] !== undefined) {
            a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
          }
          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
            return null
          }
          return { r, g, b, a }
        }

        const readElementOpacity = (style: CSSStyleDeclaration): number => {
          const op = parseFloat(style.opacity || '1')
          return Number.isFinite(op) ? Math.max(0, Math.min(1, op)) : 1
        }

        const blendOverWhite = (
          r: number,
          g: number,
          b: number,
          a: number
        ): { r: number; g: number; b: number } => {
          const alpha = Math.max(0, Math.min(1, a))
          if (alpha >= 0.999) return { r, g, b }
          return {
            r: r * alpha + 255 * (1 - alpha),
            g: g * alpha + 255 * (1 - alpha),
            b: b * alpha + 255 * (1 - alpha),
          }
        }

        const rgbToHsl = (r255: number, g255: number, b255: number): { h: number; s: number; l: number } => {
          const r = r255 / 255
          const g = g255 / 255
          const b = b255 / 255
          const max = Math.max(r, g, b)
          const min = Math.min(r, g, b)
          const l = (max + min) / 2
          if (max === min) return { h: 0, s: 0, l }
          const d = max - min
          const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
          let h = 0
          if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60
          else if (max === g) h = ((b - r) / d + 2) * 60
          else h = ((r - g) / d + 4) * 60
          return { h, s, l }
        }

        const classifyHslTone = (h: number, s: number, l: number): Tone => {
          if ((h <= 20 || h >= 335) && s >= 0.3 && l >= 0.15 && l <= 0.82) return 'danger'
          if (h > 20 && h <= 58 && s >= 0.35 && l >= 0.22 && l <= 0.82) return 'warning'
          if (h >= 95 && h <= 165 && s >= 0.28 && l >= 0.18 && l <= 0.8) return 'success'
          return 'neutral'
        }

        const classifyPastelHueTone = (h: number, s: number, l: number): Tone => {
          if (l <= 0.82 || l > 0.95) return 'neutral'
          if ((h <= 20 || h >= 335) && s >= 0.3) return 'danger'
          if (h > 20 && h <= 58 && s >= 0.35) return 'warning'
          if (h >= 95 && h <= 165 && s >= 0.28) return 'success'
          return 'neutral'
        }

        const classifyRgbTone = (
          raw: string | null | undefined,
          minAlpha = 0.25,
          elementOpacity = 1
        ): Tone => {
          const parsed = parseRgbColor(raw)
          if (!parsed) return 'neutral'
          const effAlpha = parsed.a * Math.max(0, Math.min(1, elementOpacity))
          if (effAlpha < minAlpha) return 'neutral'
          // Blend semi-transparent rgba/opacity layers against #fff before classifying HSL
          const blended = blendOverWhite(parsed.r, parsed.g, parsed.b, effAlpha)
          const { h, s, l } = rgbToHsl(blended.r, blended.g, blended.b)
          const direct = classifyHslTone(h, s, l)
          if (direct !== 'neutral') return direct
          // Keep translucent saturated banners (0.25 <= a < 0.55) classified when white-blending raises l > 0.82
          if (effAlpha < 0.55 && l > 0.82 && l <= 0.94 && s >= 0.3) {
            const rawHsl = rgbToHsl(parsed.r, parsed.g, parsed.b)
            return classifyHslTone(rawHsl.h, rawHsl.s, rawHsl.l)
          }
          return 'neutral'
        }

        const readBorderTone = (style: CSSStyleDeclaration, elementOpacity = 1): Tone => {
          const sides: Array<[string, string, string]> = [
            [style.borderTopWidth, style.borderTopStyle, style.borderTopColor],
            [style.borderRightWidth, style.borderRightStyle, style.borderRightColor],
            [style.borderBottomWidth, style.borderBottomStyle, style.borderBottomColor],
            [style.borderLeftWidth, style.borderLeftStyle, style.borderLeftColor],
          ]
          let best: Tone = 'neutral'
          for (const [width, borderStyle, color] of sides) {
            if (borderStyle === 'none' || parseFloat(width || '0') <= 0) continue
            const tone = classifyRgbTone(color, 0.25, elementOpacity)
            if (toneRank[tone] > toneRank[best]) best = tone
          }
          return best
        }

        const readEffectiveBgTone = (el: Element): Tone => {
          let cur: Element | null = el
          // Walk up 0..2 parent layers when background is transparent to find the painted toast/banner card
          for (let depth = 0; depth <= 2 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
            const cs = window.getComputedStyle(cur)
            const bg = cs.backgroundColor
            const parsed = parseRgbColor(bg)
            const op = readElementOpacity(cs)
            const effAlpha = parsed ? parsed.a * op : 0
            if (parsed && effAlpha >= 0.25) {
              const direct = classifyRgbTone(bg, 0.25, op)
              if (direct !== 'neutral') return direct
              // Classify pastel Bootstrap/Tailwind boxes (e.g. #f8d7da bg) when paired with matching text/border tone
              const blended = blendOverWhite(parsed.r, parsed.g, parsed.b, effAlpha)
              const hsl = rgbToHsl(blended.r, blended.g, blended.b)
              const pastelTone = classifyPastelHueTone(hsl.h, hsl.s, hsl.l)
              if (pastelTone !== 'neutral') {
                const curTextTone = classifyRgbTone(cs.color, 0.25, op)
                const elStyle = cur === el ? cs : window.getComputedStyle(el)
                const elTextTone =
                  cur === el
                    ? curTextTone
                    : classifyRgbTone(elStyle.color, 0.25, readElementOpacity(elStyle))
                const curBorderTone = readBorderTone(cs, op)
                if (
                  curTextTone === pastelTone ||
                  elTextTone === pastelTone ||
                  curBorderTone === pastelTone
                ) {
                  return pastelTone
                }
              }
              if (effAlpha >= 0.85) return 'neutral'
            }
            cur = cur.parentElement
          }
          return 'neutral'
        }

        const resolveVisualTone = (el: Element): Tone => {
          const style = window.getComputedStyle(el)
          const op = readElementOpacity(style)
          const bgTone = readEffectiveBgTone(el)
          if (bgTone !== 'neutral') return bgTone

          const textTone = classifyRgbTone(style.color, 0.25, op)
          if (textTone !== 'neutral') return textTone

          const borderTone = readBorderTone(style, op)
          if (borderTone !== 'neutral') return borderTone

          // Inspect non-button shallow descendants, ignoring standalone red required-field asterisks (*)
          const children = Array.from(el.querySelectorAll('p, span, div, strong, h1, h2, h3, h4, h5, i, svg, path'))
            .slice(0, 12)
          let best: Tone = 'neutral'
          for (const child of children) {
            if (child.closest('button, a, [role="button"], input, select, textarea')) continue
            const childTxt = normText(child.textContent || '')
            if (childTxt && /^[*\s•·:;()[\]]+$/i.test(childTxt)) continue
            if (child.matches('.required, .req, [aria-hidden="true"]') && childTxt.length <= 3) continue
            const cs = window.getComputedStyle(child)
            if (cs.display === 'none' || cs.visibility === 'hidden') continue
            const childOp = readElementOpacity(cs)
            const candidates: Tone[] = [
              classifyRgbTone(cs.backgroundColor, 0.25, childOp),
              classifyRgbTone(cs.color, 0.25, childOp),
              readBorderTone(cs, childOp),
            ]
            if (child.tagName.toLowerCase() === 'svg' || child.tagName.toLowerCase() === 'path') {
              candidates.push(
                classifyRgbTone(cs.fill, 0.25, childOp),
                classifyRgbTone(cs.stroke, 0.25, childOp)
              )
            }
            for (const cand of candidates) {
              if (toneRank[cand] > toneRank[best]) best = cand
            }
            if (best === 'danger') return best
          }
          return best
        }

        const isElementVisible = (el: Element): boolean => {
          if (!el.isConnected) return false
          if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false
          const style = window.getComputedStyle(el)
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            parseFloat(style.opacity || '1') <= 0.05
          ) {
            return false
          }
          const r = el.getBoundingClientRect()
          if (r.width <= 1 || r.height <= 1) return false
          let cur: Element | null = el.parentElement
          for (let hops = 0; hops < 6 && cur && cur !== document.body; hops++) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false
            const ps = window.getComputedStyle(cur)
            if (ps.display === 'none' || ps.visibility === 'hidden' || parseFloat(ps.opacity || '1') <= 0.05) {
              return false
            }
            cur = cur.parentElement
          }
          return true
        }

        const isBackdropOrHuge = (r: DOMRect): boolean => {
          const vw = window.innerWidth || 1280
          const vh = window.innerHeight || 720
          if (r.width >= vw * 0.85 && r.height >= vh * 0.85) return true
          if (r.height > Math.min(420, vh * 0.6)) return true
          if (r.width * r.height > vw * vh * 0.55) return true
          return false
        }

        const isCompactFeedbackBox = (r: DOMRect): boolean => {
          const vw = window.innerWidth || 1280
          const vh = window.innerHeight || 720
          return (
            r.width >= 40 &&
            r.height >= 16 &&
            r.width <= vw * 0.92 &&
            r.height <= 280 &&
            r.width * r.height <= vw * vh * 0.55
          )
        }

        const isInteractiveControl = (el: Element): boolean => {
          const tag = el.tagName
          if (['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP'].includes(tag)) {
            return true
          }
          const role = (el.getAttribute('role') || '').trim().toLowerCase()
          return ['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch'].includes(role)
        }

        const carouselTokenRe =
          /(?:^|[-_\s])(carousel|slider|swiper|slick|owl|splide|glide|flickity|marquee|ticker)(?:[-_\s]|$)/i

        const isInsideCarouselOrTicker = (el: Element): boolean => {
          let cur: Element | null = el
          for (let hops = 0; hops < 10 && cur && cur !== document.body && cur !== document.documentElement; hops++) {
            if (cur.tagName === 'MARQUEE') return true
            const roleDesc = (cur.getAttribute('aria-roledescription') || '').toLowerCase()
            if (roleDesc === 'carousel' || roleDesc === 'slide') return true
            const meta = `${cur.id || ''} ${typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''}`
            if (carouselTokenRe.test(meta)) return true
            cur = cur.parentElement
          }
          return false
        }

        const isFormOrModalContainer = (el: Element): boolean => {
          if (
            el.tagName === 'FORM' ||
            el.matches(
              'dialog, [role="dialog"], [aria-modal="true"], .modal, .modal-dialog, .modal-content, .modal-body, .jconfirm, .swal2-modal, .swal2-popup, .swal-modal, .bootbox, .ui-dialog, [class*="modal-dialog" i], [class*="modal-content" i]'
            )
          ) {
            return true
          }
          if (el.querySelector('form')) return true
          if (
            el.querySelectorAll(
              'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'
            ).length >= 2
          ) {
            return true
          }
          if (el.querySelectorAll('label').length >= 2) return true
          return false
        }

        const staticAuthSwitchRe =
          /(?:^|[^a-z])already\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*\?|\balready\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*[:\-–—|]?\s*(?:sign\s*in|log\s*in|login)\b/i
        const fieldLabelTokenRe =
          /\b(?:company(?:\s*\/\s*business)?\s*name|business\s*name|first\s*name|last\s*name|full\s*name|user\s*name|username|e-?mail(?:\s+address)?|phone(?:\s+number)?|mobile(?:\s+number)?|password|confirm\s+password)\b/gi

        const isFormFieldTextNoise = (text: string): boolean => {
          if (text.length > 220) return true
          if (/^[*\s×✕x]+$/i.test(text)) return true
          if ((text.match(/\*/g) || []).length >= 2) return true
          if (staticAuthSwitchRe.test(text)) return true
          const matchedLabels = new Set(
            (text.match(fieldLabelTokenRe) || []).map((m) => m.toLowerCase().replace(/\s+/g, ' '))
          )
          return matchedLabels.size >= 3
        }

        const isNonFeedbackRegion = (el: Element): boolean => {
          const role = (el.getAttribute('role') || '').trim().toLowerCase()
          if (['menu', 'menubar', 'listbox', 'combobox', 'tooltip', 'navigation', 'banner', 'contentinfo'].includes(role)) {
            return true
          }
          if (el.matches('header, nav, footer, script, style, noscript, svg, table')) return true
          return false
        }

        const hasFloatingPositionInChain = (el: Element): boolean => {
          let cur: Element | null = el
          // Walk all ancestors up to document.body without requiring z-index > 0 so nested toasts and z-index:auto overlays match
          while (cur && cur !== document.body && cur !== document.documentElement) {
            if (cur !== el && isNonFeedbackRegion(cur)) return false
            const pos = window.getComputedStyle(cur).position
            if (pos === 'fixed' || pos === 'sticky' || pos === 'absolute') {
              // Exclude fixed SPA page shells and fixed form modals from turning inner non-toast text into floating feedback
              if (
                cur !== el &&
                cur.querySelector(
                  'main, nav, header, footer, table, input:not([type="hidden"]), select, textarea'
                )
              ) {
                return false
              }
              return true
            }
            cur = cur.parentElement
          }
          return false
        }

        const hasOwnPaintedBg = (el: Element): boolean => {
          const cs = window.getComputedStyle(el)
          const parsed = parseRgbColor(cs.backgroundColor)
          return Boolean(parsed && parsed.a * readElementOpacity(cs) >= 0.25)
        }

        const countNonCloseActionButtons = (el: Element): number => {
          const btns = Array.from(el.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]'))
          let count = 0
          for (const btn of btns) {
            const label = normText(
              btn.getAttribute('aria-label') || (btn as HTMLInputElement).value || btn.textContent || ''
            )
            if (/^(×|✕|x|close|dismiss)$/i.test(label) || !label) continue
            count++
          }
          return count
        }

        const detectFeedbackKind = (el: Element): Kind | null => {
          if (
            ['HTML', 'BODY', 'HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'IMG', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'MARQUEE'].includes(
              el.tagName
            )
          ) {
            return null
          }
          if (isFormOrModalContainer(el)) return null

          const isExplicitAlert = el.matches(
            '[role="alert"], [role="alertdialog"], [role="status"], [data-sonner-toast], .Toastify__toast'
          )
          if (!isExplicitAlert && isInsideCarouselOrTicker(el)) {
            return null
          }

          const role = (el.getAttribute('role') || '').trim().toLowerCase()
          const ariaLive = (el.getAttribute('aria-live') || '').trim().toLowerCase()

          if (role === 'alertdialog') return 'dialog'
          if (role === 'alert' || role === 'status' || ariaLive === 'assertive' || ariaLive === 'polite') {
            if (
              el.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea') &&
              el.querySelector('label')
            ) {
              return null
            }
            const r = el.getBoundingClientRect()
            return isBackdropOrHuge(r) ? null : 'alert'
          }

          if (
            isNonFeedbackRegion(el) ||
            isInteractiveControl(el) ||
            el.closest(
              'header, nav, footer, label, [role="menu"], [role="listbox"], button, a, [role="button"], [role="link"], [role="tab"]'
            )
          ) {
            return null
          }
          // Skip form modals, tables, and multi-button confirmation dialogs from generic feedback capture
          if (el.querySelector('main, nav, header, footer, table, input:not([type="hidden"]), select, textarea')) {
            return null
          }
          if (el.querySelectorAll('a, button, [role="menuitem"], [role="option"]').length >= 4) {
            return null
          }
          if (countNonCloseActionButtons(el) >= 2) return null

          const rect = el.getBoundingClientRect()
          if (!isCompactFeedbackBox(rect)) return null

          const isDialogEl =
            role === 'dialog' || el.tagName === 'DIALOG' || el.getAttribute('aria-modal') === 'true'
          if (hasFloatingPositionInChain(el)) {
            return isDialogEl ? 'dialog' : 'floating'
          }

          // Fallback for static/relative inline banners with a clear semantic background color
          const bgTone = readEffectiveBgTone(el)
          if (bgTone === 'danger' || bgTone === 'warning' || bgTone === 'success') {
            return 'banner'
          }
          return null
        }

        const extractCleanText = (el: Element): string => {
          const clone = el.cloneNode(true) as HTMLElement
          clone
            .querySelectorAll('button, script, style, noscript, svg, input, textarea, select, option')
            .forEach((n) => n.remove())
          return normText(clone.textContent || '')
        }

        const isBreadcrumbContainer = (node: Element): boolean => {
          if (
            node.matches(
              '[aria-label*="breadcrumb" i], .breadcrumb, .breadcrumbs, [itemtype*="BreadcrumbList" i]'
            )
          ) {
            return true
          }
          const cls = typeof node.className === 'string' ? node.className : ''
          if (!cls) return false
          return cls
            .split(/\s+/)
            .some(
              (tok) =>
                /^(?:[a-z]+[-_])?breadcrumbs?(?:[-_](?:list|nav|bar|wrap|wrapper|container|item|items))?$/i.test(
                  tok
                ) && !/^(?:has|with|no|without)[-_]/i.test(tok)
            )
        }

        const isNavigationOrBreadcrumbChrome = (el: Element, text: string): boolean => {
          if (
            el.closest(
              'nav, header, footer, [role="navigation"], [aria-label*="breadcrumb" i], .breadcrumb, .breadcrumbs, [itemtype*="BreadcrumbList" i]'
            )
          ) {
            return true
          }
          if (el.querySelector('[aria-label*="breadcrumb" i], .breadcrumb, .breadcrumbs')) {
            return true
          }
          let anc: Element | null = el
          for (let hops = 0; hops <= 3 && anc && anc !== document.body; hops++) {
            if (isBreadcrumbContainer(anc)) return true
            anc = anc.parentElement
          }

          const links = Array.from(el.querySelectorAll('a')).filter((a) => isElementVisible(a))
          if (links.length === 0) return false
          const linkTextLen = links.reduce(
            (sum, a) => sum + normText(a.textContent || '').replace(/\s+/g, '').length,
            0
          )
          const nonSpaceLen = text.replace(/\s+/g, '').length
          // Skip containers composed primarily of navigation links
          if (nonSpaceLen > 0 && linkTextLen / nonSpaceLen >= 0.55) return true
          if (links.length >= 2 && nonSpaceLen > 0 && linkTextLen / nonSpaceLen >= 0.45) return true

          // Skip unclassed breadcrumb trails starting at Home or root "/"
          const hasHomeRootLink = links.some((a) => {
            const href = (a.getAttribute('href') || '').trim()
            const label = normText(a.textContent || '')
            return href === '/' || /^home$/i.test(label)
          })
          if (hasHomeRootLink && text.length <= 80 && !/[.!?]/.test(text)) return true

          if (el.matches('ul, ol') || el.querySelector('ul, ol')) {
            const items = Array.from(el.querySelectorAll('li')).filter((li) => isElementVisible(li))
            if (
              items.length >= 2 &&
              items.length <= 6 &&
              items.some((li) => Boolean(li.querySelector('a'))) &&
              items.every((li) => {
                const t = normText(li.textContent || '')
                return t.length <= 30 && !/[.!?]/.test(t)
              })
            ) {
              return true
            }
          }
          return false
        }

        const isInsideFormOrInputWrapper = (el: Element): boolean => {
          if (
            el.closest(
              'form, fieldset, .input-group, .form-group, .form-field, .field-wrapper, .input-wrapper'
            )
          ) {
            return true
          }
          let parent: Element | null = el.parentElement
          for (
            let hops = 0;
            hops < 2 && parent && parent !== document.body && parent !== document.documentElement;
            hops++
          ) {
            if (parent.matches('main, section, article')) break
            if (parent.querySelector('input:not([type="hidden"]), select, textarea')) return true
            parent = parent.parentElement
          }
          return false
        }

        const isStaticFormAdornment = (el: Element, text: string): boolean => {
          if (
            el.closest(
              'label, .input-group-addon, .input-group-text, .input-group-prepend, .input-group-append'
            )
          ) {
            return true
          }
          if (!isInsideFormOrInputWrapper(el)) return false
          // Skip tiny static unit suffixes (e.g. "Years", "Months", "INR", "%") without swallowing status pills
          if (text.length > 12 || /[!?]/.test(text)) return false
          if (text.split(/\s+/).length > 2) return false
          if (
            /^(?:saved|copied|sent|submitted|updated|deleted|created|applied|verified|uploaded|added|removed|failed|error|invalid|required)$/i.test(
              text
            )
          ) {
            return false
          }
          return true
        }

        const isNeutralFloatingNoise = (el: Element, text: string): boolean => {
          return (
            isInsideCarouselOrTicker(el) ||
            isNavigationOrBreadcrumbChrome(el, text) ||
            isStaticFormAdornment(el, text)
          )
        }

        const recordCandidate = (
          el: Element,
          targetMap: Map<string, StoredEvent>,
          maxItems = 80,
          capturedDangerEls?: Set<Element>,
          excludeNeutralFloating = false
        ): void => {
          if (!isElementVisible(el)) return
          const kind = detectFeedbackKind(el)
          if (!kind) return

          // Split transparent multi-toast wrappers (e.g. #toast-container) into individual toast cards,
          // without splitting a single painted toast card that contains title + body children
          if (kind === 'floating' && !hasOwnPaintedBg(el) && el.children.length >= 2) {
            const visibleChildBoxes = Array.from(el.children).filter((ch) => {
              if (!isElementVisible(ch)) return false
              const txt = extractCleanText(ch)
              if (txt.length < 4 || txt.length > 280) return false
              const chRole = (ch.getAttribute('role') || '').trim().toLowerCase()
              const isDistinctCard = hasOwnPaintedBg(ch) || chRole === 'alert' || chRole === 'status'
              return isDistinctCard && detectFeedbackKind(ch) !== null
            })
            if (visibleChildBoxes.length >= 2) {
              for (const child of visibleChildBoxes) {
                recordCandidate(child, targetMap, maxItems, capturedDangerEls, excludeNeutralFloating)
              }
              return
            }
          }

          const text = extractCleanText(el)
          if (text.length < 4 || isFormFieldTextNoise(text)) return

          const key = normKey(text)
          const tone = resolveVisualTone(el)
          // Skip static chrome/breadcrumbs/form unit suffixes only for neutral floating captures; keep alerts/dialogs and colored tones
          if (kind === 'floating' && tone === 'neutral') {
            if (excludeNeutralFloating || isNeutralFloatingNoise(el, text)) return
          }
          if (tone === 'danger' && capturedDangerEls) {
            capturedDangerEls.add(el)
          }
          const prev = targetMap.get(key)
          if (!prev) {
            if (targetMap.size >= maxItems && tone !== 'danger') return
            targetMap.set(key, { text, tone, kind, persisted: true, el })
            return
          }
          targetMap.set(key, {
            text: prev.text,
            tone: toneRank[tone] >= toneRank[prev.tone] ? tone : prev.tone,
            kind: kindRank[kind] >= kindRank[prev.kind] ? kind : prev.kind,
            persisted: true,
            el: el.isConnected ? el : prev.el,
          })
        }

        const inspectSubtree = (root: Element, targetMap: Map<string, StoredEvent>): void => {
          const capturedDangerEls = new Set<Element>()
          recordCandidate(root, targetMap, 80, capturedDangerEls)
          if (capturedDangerEls.has(root)) return
          const descendants = Array.from(root.querySelectorAll('*')).slice(0, 40)
          for (const desc of descendants) {
            let blockedByDangerAnc = false
            let cur = desc.parentElement
            while (cur && cur !== root.parentElement) {
              if (capturedDangerEls.has(cur)) {
                blockedByDangerAnc = true
                break
              }
              cur = cur.parentElement
            }
            if (blockedByDangerAnc) continue
            recordCandidate(desc, targetMap, 80, capturedDangerEls)
          }
        }

        const scanVisibleFeedbackNodes = (
          maxItems = 120,
          excludeNeutralFloating = false
        ): Map<string, StoredEvent> => {
          const found = new Map<string, StoredEvent>()
          const capturedDangerEls = new Set<Element>()

          const hasCapturedDangerAncestor = (el: Element): boolean => {
            let cur = el.parentElement
            while (cur && cur !== document.body) {
              if (capturedDangerEls.has(cur)) return true
              cur = cur.parentElement
            }
            return false
          }

          const semanticNodes = Array.from(
            document.querySelectorAll(
              '[role="alert"], [role="status"], [role="alertdialog"], [aria-live="assertive"], [aria-live="polite"]'
            )
          )
          for (const node of semanticNodes) {
            recordCandidate(node, found, maxItems, capturedDangerEls, excludeNeutralFloating)
          }

          const skipTags = new Set([
            'SCRIPT',
            'STYLE',
            'NOSCRIPT',
            'SVG',
            'PATH',
            'OPTION',
            'OPTGROUP',
            'BR',
            'HR',
            'IMG',
            'PICTURE',
            'SOURCE',
            'VIDEO',
            'AUDIO',
            'CANVAS',
            'IFRAME',
            'INPUT',
            'SELECT',
            'TEXTAREA',
            'BUTTON',
            'A',
            'LINK',
            'META',
          ])
          const allEls = Array.from(document.body ? document.body.querySelectorAll('*') : [])
          for (const el of allEls) {
            if (skipTags.has(el.tagName)) continue
            if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') continue
            if (hasCapturedDangerAncestor(el)) continue
            const rawLen = (el.textContent || '').trim().length
            if (rawLen < 4 || rawLen > 900) continue
            const rect = el.getBoundingClientRect()
            if (!isCompactFeedbackBox(rect)) continue
            recordCandidate(el, found, maxItems, capturedDangerEls, excludeNeutralFloating)
          }
          return found
        }

        const cleanupExisting = (existing: CollectorState | undefined): void => {
          if (!existing) return
          existing.active = false
          try {
            existing.observer.disconnect()
          } catch {
            // ignore disconnect error
          }
          for (const tid of existing.timers) window.clearTimeout(tid)
          existing.timers = []
        }

        const existing = win[COLLECTOR_KEY]

        if (runMode === 'start') {
          if (!shouldReset && existing?.active) {
            return {
              baselineTexts: existing.baselineTexts,
              url: window.location.href,
              events: [],
            }
          }
          cleanupExisting(existing)

          const baselineMap = scanVisibleFeedbackNodes()
          const baselineTexts = Array.from(baselineMap.values()).map((e) => e.text)
          const baselineSet = new Set(baselineTexts.map(normKey))
          const events = new Map<string, StoredEvent>()

          const state: CollectorState = {
            active: true,
            observer: null as unknown as MutationObserver,
            timers: [],
            baselineTexts,
            baselineSet,
            events,
          }

          const scheduleFadeCheck = (el: Element): void => {
            if (!state.active || state.timers.length >= 20) return
            const tid = window.setTimeout(() => {
              if (!state.active) return
              inspectSubtree(el, state.events)
            }, 120)
            state.timers.push(tid)
          }

          const observer = new MutationObserver((mutations) => {
            if (!state.active) return
            for (const m of mutations) {
              const targetEl = m.target.nodeType === Node.ELEMENT_NODE ? (m.target as Element) : m.target.parentElement
              if (
                targetEl &&
                isInsideCarouselOrTicker(targetEl) &&
                !targetEl.matches('[role="alert"], [role="alertdialog"], [role="status"], [data-sonner-toast], .Toastify__toast')
              ) {
                continue
              }
              if (m.type === 'childList') {
                if (m.addedNodes.length > 0 && m.target.nodeType === Node.ELEMENT_NODE) {
                  recordCandidate(m.target as Element, state.events)
                }
                for (const node of Array.from(m.addedNodes)) {
                  if (node.nodeType === Node.ELEMENT_NODE) {
                    const el = node as Element
                    inspectSubtree(el, state.events)
                    // Catch CSS fade-in toasts initially mounted at opacity: 0
                    if (!isElementVisible(el)) scheduleFadeCheck(el)
                  } else if (node.nodeType === Node.TEXT_NODE && node.parentElement) {
                    recordCandidate(node.parentElement, state.events)
                    if (node.parentElement.parentElement) {
                      recordCandidate(node.parentElement.parentElement, state.events)
                    }
                  }
                }
              } else if (m.type === 'attributes' && m.target.nodeType === Node.ELEMENT_NODE) {
                const el = m.target as Element
                inspectSubtree(el, state.events)
              } else if (m.type === 'characterData' && m.target.parentElement) {
                let cur: Element | null = m.target.parentElement
                for (let depth = 0; depth < 3 && cur && cur !== document.body; depth++) {
                  recordCandidate(cur, state.events)
                  cur = cur.parentElement
                }
              }
            }
          })

          state.observer = observer
          const observeRoot = document.documentElement || document.body
          if (observeRoot) {
            observer.observe(observeRoot, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
              characterData: true,
            })
          }
          win[COLLECTOR_KEY] = state
          return { baselineTexts, url: window.location.href, events: [] }
        }

        // Mode: 'collect' — disconnect observer, verify persistence, and merge with post-action DOM scan
        const merged = new Map<string, StoredEvent>()
        if (existing) {
          cleanupExisting(existing)
          delete win[COLLECTOR_KEY]
          for (const [key, entry] of Array.from(existing.events.entries())) {
            const stillVisible = Boolean(entry.el && entry.el.isConnected && isElementVisible(entry.el))
            merged.set(key, { ...entry, persisted: stillVisible })
          }
        }

        // Exclude neutral/floating chrome from post-navigation DOM scans so newly rendered page chrome isn't reported as feedback
        const didNavigate = Boolean(prevUrl && window.location.href && prevUrl !== window.location.href)
        const liveScan = scanVisibleFeedbackNodes(120, didNavigate)
        for (const [key, entry] of Array.from(liveScan.entries())) {
          const prev = merged.get(key)
          if (!prev) {
            merged.set(key, { ...entry, persisted: true })
          } else {
            merged.set(key, {
              text: prev.text,
              tone: toneRank[entry.tone] >= toneRank[prev.tone] ? entry.tone : prev.tone,
              kind: kindRank[entry.kind] >= kindRank[prev.kind] ? entry.kind : prev.kind,
              persisted: true,
              el: entry.el,
            })
          }
        }

        const outEvents: CapturedFeedbackEvent[] = Array.from(merged.values()).map((e) => ({
          text: e.text,
          tone: e.tone,
          kind: e.kind,
          persisted: e.persisted,
        }))

        return {
          baselineTexts: existing?.baselineTexts ?? [],
          url: window.location.href,
          events: outEvents,
        }
      },
      { runMode: mode, shouldReset: reset, prevUrl: preUrl }
    )
    .catch(() => ({ baselineTexts: [], url: '', events: [] }))
}

// --- Main Flow ---

/** Injects an idempotent browser-side `MutationObserver` before an action and captures the pre-action feedback baseline. */
export async function startFeedbackCollector(
  page: Page,
  opts?: { reset?: boolean }
): Promise<FeedbackPreSnapshot> {
  if (page.isClosed()) return { baselineTexts: [], url: '' }
  const res = await runFeedbackBridge(page, 'start', opts?.reset ?? true)
  return { baselineTexts: res.baselineTexts, url: res.url }
}

/** Disconnects the observer, scans newly rendered floating/alert/banner boxes, and returns only post-action feedback events. */
export async function collectFeedbackEvents(
  page: Page,
  preSnapshot?: FeedbackPreSnapshot,
  extraBaselineTexts: string[] = []
): Promise<CapturedFeedbackEvent[]> {
  if (page.isClosed()) return []
  const res = await runFeedbackBridge(page, 'collect', false, preSnapshot?.url ?? '')
  // Filter pre-action baseline texts before capping so pre-existing banners never crowd out fresh toasts
  const fresh = filterOutBaselineEvents(res.events, preSnapshot, extraBaselineTexts)
  return mergeCapturedEvents(fresh)
}

/** Formats captured feedback events into a concise prompt-ready string (e.g., `[danger] "Message"`). */
export function formatCapturedFeedbackSummary(events: CapturedFeedbackEvent[]): string {
  return events
    .slice(0, 4)
    .map((ev) => `[${ev.tone}] "${ev.text}"`)
    .join('; ')
}
