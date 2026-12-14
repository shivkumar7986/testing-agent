/**
 * @file Autonomous Playwright Action Executor (`act`) and Settlement Utilities
 *
 * **Purpose:**
 * Translates validated `AgentAction` instructions (`click`, `fill`, `select`, `check`, `upload`, `hover`,
 * `press`, `scroll`, `navigate`, `goBack`, `standardChecks`, `listMore`, `request_credentials`, `request_otp`, `finish`)
 * into resilient Playwright browser interactions with shadow/iframe handle resolution, pointer ripple feedback,
 * synthetic PNG/PDF file generation, and post-action/post-submit settlement detection.
 *
 * **Key Contents:**
 * - File payload generators (internal): `crc32`, `pngChunk`, `buildDemoPng`, `buildDemoPdf`.
 * - Handle & locator helpers: `resolveHandle` (internal), `captureRobustLocator`, `waitForElementStable`, `waitForLoaderOverlayAndClick`, `diagnoseInterceptor`.
 * - Settlement & option matching: `waitForActionSettled`, `waitForCascadingOrProgressiveChange`, `hasVisibleLoader`, `collectVisibleFeedbackTexts`, `waitForPostSubmitSettled`, `normalizeDateInput`, `matchOptionTiered`, `runScopedStandardChecks`, `emitPointerFeedback`.
 * - Public types & entrypoints: `ActResult`, `ActPointerPayload`, `ActOptions`, `act` (wraps `executeAction`).
 *
 * **How It Works:**
 * `act` resolves the target element by `[data-agent-id]` (or role+name fallback) across `framePath`, emits optional
 * live pointer/ripple telemetry, dispatches the action with retry/overlay diagnostics for clicks, tiered matching
 * for native and custom comboboxes, multi-strategy file-chooser/dropzone handling for uploads, and waits for DOM,
 * animation, or post-submit network/loader settlement before returning an `ActResult`.
 */
import { deflateSync } from 'node:zlib'
import type { FrameLocator, Locator, Page, Request } from 'playwright'
import type { AgentAction, RecordedLocator } from '@testing-agent/shared'
import { resolveTargetUrl, type SecretVault } from '../index'
import { runFormStandardChecks, type StandardCheckResult } from '../standardsRunner'
import {
  EXPLICIT_MODAL_SELECTOR,
  FALLBACK_MODAL_SELECTOR,
  waitForAnimationsSettled,
  type Observation,
  type ObservedElement,
} from './observe'

/**
 * Computes the standard IEEE 802.3 CRC-32 checksum for a PNG chunk buffer.
 *
 * @param buf - Concatenated PNG chunk type and payload bytes.
 * @returns Unsigned 32-bit CRC checksum.
 */
function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Wraps raw payload bytes into a length-prefixed, CRC-checked PNG chunk.
 *
 * @param type - 4-character ASCII PNG chunk type (e.g., `'IHDR'`, `'IDAT'`, `'IEND'`).
 * @param data - Chunk payload buffer.
 * @returns Complete PNG chunk buffer.
 */
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

/**
 * Generates a valid solid-blue 24-bit RGB PNG buffer in memory for automated image upload tests.
 *
 * @param width - Image width in pixels (default `256`).
 * @param height - Image height in pixels (default `256`).
 * @returns Complete PNG file buffer.
 */
function buildDemoPng(width = 256, height = 256): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 3
      raw[p] = 59
      raw[p + 1] = 130
      raw[p + 2] = 246
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Generates a valid single-page PDF 1.4 resume buffer in memory for PDF/document upload tests.
 *
 * @returns Complete PDF file buffer.
 */
function buildDemoPdf(): Buffer {
  const textLines = [
    'QA Demo Resume',
    'Name: Alex Morgan - Senior Software Engineer',
    'Summary: Experienced full-stack developer specializing in TypeScript, Node.js, and automated quality engineering.',
    'Skills: TypeScript, React, Node.js, PostgreSQL, Playwright, REST APIs, CI/CD, Agile Testing.',
    'Experience: Lead Engineer at Demo Tech Solutions (2021 - Present) - Built scalable web applications and QA tooling.',
    'Education: B.S. in Computer Science, State University (2017 - 2021).',
  ]
  const ops = [
    'BT',
    '/F1 12 Tf',
    '50 750 Td',
    '16 TL',
    ...textLines.map((line, i) => `${i === 0 ? '' : 'T* '}(${line.replace(/[()\\]/g, '')}) Tj`),
    'ET',
  ].join('\n')
  const streamBuf = Buffer.from(ops, 'ascii')

  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamBuf.length} >>\nstream\n${ops}\nendstream\nendobj\n`,
  ]

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
  const chunks: Buffer[] = [Buffer.from(header, 'binary')]
  const offsets: number[] = [0]
  let cursor = chunks[0].length

  for (const obj of objs) {
    offsets.push(cursor)
    const buf = Buffer.from(obj, 'ascii')
    chunks.push(buf)
    cursor += buf.length
  }

  const xrefStart = cursor
  const xrefLines = [
    `xref\n0 ${objs.length + 1}\n`,
    '0000000000 65535 f \n',
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  ]
  chunks.push(Buffer.from(xrefLines.join(''), 'ascii'))
  return Buffer.concat(chunks)
}

const DEMO_PDF = buildDemoPdf()
let demoImageSeq = 0

/** Outcome returned by `act()` describing staleness, errors, captured replay locator, settlement flags, and summary. */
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

/**
 * Resolves a Playwright `Locator` for an observed `agentId` across any nested iframe `framePath`,
 * falling back to an exact `getByRole(role, { name })` match if the `[data-agent-id]` attribute was dropped.
 *
 * @param page - Active Playwright `Page`.
 * @param agentId - Target synthetic element ID (e.g., `'e12'`).
 * @param elInfo - Optional `ObservedElement` metadata carrying `framePath`, `role`, and `name`.
 * @returns Unique `Locator` if found, or `null` when stale/missing.
 */
async function resolveHandle(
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

/**
 * Extracts a durable `RecordedLocator` (`role`, `testid`, `label`, or `css`) from a resolved Playwright `Locator`.
 *
 * **Working:**
 * Prefers semantic `role` + `name` when available on `el`, then `data-testid`, `aria-label`, and finally `#id` / `[name]` / tag CSS selector.
 *
 * @param locator - Active Playwright `Locator` for the target element.
 * @param el - Optional `ObservedElement` metadata.
 * @returns `RecordedLocator` descriptor, or `undefined` if inspection fails.
 */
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

function normActOrigin(raw: string): string {
  const u = new URL(raw)
  return `${u.protocol}//${u.host.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()}`
}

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

const AUTH_LOGIN_LABEL_RE = /\b(log\s*in|sign\s*in)\b/i

const FINAL_SUBMIT_EXPLICIT_RE =
  /\b(register|join(?:\s+(?:epage|now|free|today|us))?|sign\s*up|get\s*started|submit(?:\s+application)?|send\s+application|apply\s+(?:temporary\s+details|details|for\s+this\s+job|changes|and\s+submit)|create\s+(?:account|user|profile)|finish|complete\s+(?:registration|application|order)|place\s+order|checkout|save\s+(?:profile|account|changes|user|form|application))\b/i

const NON_FINAL_ACTION_RE =
  /\b(add\s*image|crop|close|cancel|dismiss|preview|back|previous|apply\s*now|ok|confirm\s*crop|reset|clear)\b/i

const SEARCH_ACTION_RE = /\b(search|filter|find|go)\b/i

const MODAL_CLOSE_LABEL_RE =
  /\b(close|cancel|dismiss|add\s*image|crop|save\s*image|apply\s*(?:crop|filter|changes)|done)\b|×|✕/i

/**
 * Classifies whether a click target represents a final form submission rather than navigation, auth login, search, or wizard progression.
 *
 * **Working:**
 * Excludes crop/alert dialogs, login labels, href-backed registration links, search/cancel/preview/apply-now buttons,
 * wizard `Continue`/`Next` buttons, and matches native submits or explicit submission verbs (`FINAL_SUBMIT_EXPLICIT_RE`).
 *
 * @param label - Normalized button/link label text.
 * @param meta - DOM metadata describing enclosing form/modal/wizard context.
 * @returns `true` if clicking the control should trigger post-submit waiting and verification.
 */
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

type ElementBoundingBox = { x: number; y: number; width: number; height: number }

/**
 * Scrolls an element into view and polls its bounding box until coordinates stabilize within 2px or `maxWaitMs` expires.
 *
 * @param page - Active Playwright `Page`.
 * @param locator - Target `Locator`.
 * @param maxWaitMs - Maximum stabilization poll window in milliseconds (default `350`).
 * @returns Stabilized bounding box, or `null` if invisible/unmounted.
 */
async function waitForElementStable(
  page: Page,
  locator: Locator,
  maxWaitMs = 350
): Promise<ElementBoundingBox | null> {
  await locator.scrollIntoViewIfNeeded().catch(() => {})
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
    .catch(() => {})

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

const LOADER_OVERLAY_RE = /\b(loader|loading|spinner|preloader|busy|progress|overlay-loader)\b/i

/**
 * Waits up to 4 seconds for a transient loading overlay intercepting `loc` to disappear, then retries the click.
 *
 * @param page - Active Playwright `Page`.
 * @param loc - Target `Locator` to click.
 * @param label - Human-readable control label for diagnostics.
 * @param initialInterceptor - Initial CSS/tag description returned by `diagnoseInterceptor`.
 * @returns `{ clicked, interceptor, blockedResult? }` indicating click success or persistent loader block.
 */
async function waitForLoaderOverlayAndClick(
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
    await page.waitForTimeout(200).catch(() => {})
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

/**
 * Hit-tests the center of `loc` via `document.elementFromPoint` to identify any overlapping element intercepting clicks.
 *
 * @param loc - Target `Locator`.
 * @returns Tag/id/class/text description of the intercepting element, or `''` if unobstructed.
 */
async function diagnoseInterceptor(loc: Locator): Promise<string> {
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

/**
 * Waits for `domcontentloaded`, a 260ms DOM `MutationObserver` quiet window (capped at `maxMs`), and CSS animation settlement.
 *
 * @param page - Active Playwright `Page`.
 * @param maxMs - Maximum wait duration in milliseconds (default `2200`).
 */
async function waitForActionSettled(page: Page, maxMs = 2200) {
  await page.waitForLoadState('domcontentloaded', { timeout: maxMs }).catch(() => {})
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
    .catch(() => {})
  await waitForAnimationsSettled(page, 1200)
}

/**
 * Polls briefly after a `<select>` or combobox change to detect cascading dropdown option reloads or newly revealed fields.
 *
 * @param page - Active Playwright `Page`.
 * @param preSnapshot - Pre-selection visible control count and select signature string.
 * @param maxMs - Maximum polling window in milliseconds (default `1800`).
 */
async function waitForCascadingOrProgressiveChange(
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
    await page.waitForTimeout(140).catch(() => {})
  }
  await waitForActionSettled(page, detectedChange ? 1200 : 600)
}

/**
 * Checks whether any visible spinner, progressbar, preloader, loader image, or busy button/text is active on the page.
 *
 * @param page - Active Playwright `Page`.
 * @returns `true` if a loading indicator is currently visible.
 */
async function hasVisibleLoader(page: Page): Promise<boolean> {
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

const POST_SUBMIT_FEEDBACK_SEL =
  '[role="alert"], [role="status"], .alert-danger, .alert-error, .alert-success, .invalid-feedback, .error-message, .form-error, .text-danger, .text-success, [class*="text-red-"], label.error, span.error, p.error, [data-sonner-toast], .Toastify__toast, .swal2-popup, .ant-message-notice, .el-message__content'

/**
 * Reads normalized visible alert, toast, and inline error/success strings from the page for post-submit polling.
 *
 * @param page - Active Playwright `Page`.
 * @returns Array of visible feedback strings with length `>= 4`.
 */
async function collectVisibleFeedbackTexts(page: Page): Promise<string[]> {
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

/**
 * Waits for post-submission navigation, in-flight mutating XHR/fetch requests, and loading overlays to settle.
 *
 * **Working:**
 * Polls for visible loaders, active request counts, URL transitions, or newly appearing feedback text up to `maxLoaderWaitMs`,
 * then settles animations and returns `{ sawLoader, stillLoading, waitedMs }`.
 *
 * @param page - Active Playwright `Page`.
 * @param watch - Callbacks tracking navigation, in-flight requests, start URL, and baseline feedback texts.
 * @returns Loader presence, stuck-loader flag, and elapsed wait time in ms.
 */
async function waitForPostSubmitSettled(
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

  await page.waitForTimeout(350).catch(() => {})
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
        await page.waitForTimeout(75).catch(() => {})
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
          await page.waitForTimeout(150).catch(() => {})
        }
        if (!exitedEarly && (await hasVisibleLoader(page))) sawLoader = true
        if (!sawLoader) {
          await page.waitForTimeout(250).catch(() => {})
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
      await page.waitForTimeout(300).catch(() => {})
    }
    await page.waitForTimeout(350).catch(() => {})
    await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => {})
    await waitForAnimationsSettled(page, 600)
  } else if (hasUrlChanged()) {
    await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => {})
    await page.waitForTimeout(350).catch(() => {})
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

/**
 * Normalizes varied date strings (`YYYY/MM/DD`, `DD/MM/YYYY`, `MM/DD/YYYY`, or JS-parseable dates) into ISO `YYYY-MM-DD` for `<input type="date">`.
 *
 * @param val - Raw date string.
 * @returns ISO `YYYY-MM-DD` string when parseable, or the trimmed original string.
 */
function normalizeDateInput(val: string): string {
  const trimmed = val.trim()
  const ymd = trimmed.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:$|T|\s)/)
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`
  }
  const dmyOrMdy = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (dmyOrMdy) {
    const first = Number(dmyOrMdy[1])
    const second = Number(dmyOrMdy[2])
    const year = dmyOrMdy[3]
    const [month, day] =
      second > 12 && first <= 12
        ? [dmyOrMdy[1], dmyOrMdy[2]]
        : [dmyOrMdy[2], dmyOrMdy[1]]
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  }
  const parsed = new Date(trimmed)
  if (!Number.isNaN(parsed.getTime())) {
    const y = String(parsed.getFullYear()).padStart(4, '0')
    const m = String(parsed.getMonth() + 1).padStart(2, '0')
    const d = String(parsed.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return trimmed
}

type OptionMatchResult<T extends { text: string; value?: string }> =
  | { kind: 'match'; item: T }
  | { kind: 'ambiguous'; matches: T[] }
  | { kind: 'none' }

/**
 * Collapses whitespace, trims, and lowercases an option string for case-insensitive tiered option matching.
 *
 * @param s - Raw option text or value.
 * @returns Normalized string.
 */
function normOptStr(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Matches a requested dropdown/combobox option using four strict-to-lenient tiers:
 * exact raw -> exact normalized -> unique startsWith -> unique includes.
 *
 * @param candidates - Available option items (`{ text, value? }`).
 * @param query - Desired option label or value.
 * @returns `{ kind: 'match', item }`, `{ kind: 'ambiguous', matches }`, or `{ kind: 'none' }`.
 */
function matchOptionTiered<T extends { text: string; value?: string }>(
  candidates: T[],
  query: string
): OptionMatchResult<T> {
  const qRaw = query.trim()
  const qNorm = normOptStr(query)
  if (!qNorm) return { kind: 'none' }

  // 1. Exact trimmed label
  const t1 = candidates.filter((c) => c.text.trim() === qRaw)
  if (t1.length >= 1) return { kind: 'match', item: t1[0] }

  // 2. Case-insensitive normalized label
  const t2 = candidates.filter((c) => normOptStr(c.text) === qNorm)
  if (t2.length >= 1) return { kind: 'match', item: t2[0] }

  // 3. Partial label (unique startsWith -> unique includes)
  const t3 = candidates.filter((c) => normOptStr(c.text).startsWith(qNorm))
  if (t3.length === 1) return { kind: 'match', item: t3[0] }
  if (t3.length > 1) return { kind: 'ambiguous', matches: t3 }

  const t4 = candidates.filter((c) => normOptStr(c.text).includes(qNorm))
  if (t4.length === 1) return { kind: 'match', item: t4[0] }
  if (t4.length > 1) return { kind: 'ambiguous', matches: t4 }

  // 4. Option value fallback (exact -> case-insensitive trimmed -> unique partial)
  const t5 = candidates.filter((c) => c.value !== undefined && c.value.trim() === qRaw)
  if (t5.length >= 1) return { kind: 'match', item: t5[0] }

  const t6 = candidates.filter((c) => c.value !== undefined && normOptStr(c.value) === qNorm)
  if (t6.length >= 1) return { kind: 'match', item: t6[0] }

  const t7 = candidates.filter((c) => c.value !== undefined && normOptStr(c.value).includes(qNorm))
  if (t7.length === 1) return { kind: 'match', item: t7[0] }

  return { kind: 'none' }
}

type ModalStandardChecksProbe =
  | { hasModal: false }
  | {
      hasModal: true
      foundSubmit: true
      scopedAgentId: string
      stampedTempId: boolean
      savedScrolls: Array<{ attr: string; top: number; left: number }>
      winScroll: { x: number; y: number }
    }

/**
 * Runs `runFormStandardChecks` scoped strictly to the topmost open modal when a visible modal contains form controls and a submit button, falling back to main-page `runFormStandardChecks` otherwise.
 *
 * **Working:**
 * 1. Probes for a visible modal dialog containing interactive form controls and a primary submit control (stamping a temporary `[data-agent-id]` if needed) while saving scroll positions.
 * 2. Delegates directly to `runFormStandardChecks` when no visible open modal contains form controls and a submit button.
 * 3. When a modal has form controls and a submit control, runs `runFormStandardChecks` targeted to that modal control and restores temporary attributes and scroll positions in `finally`.
 *
 * @param page - Active Playwright `Page`.
 * @param onStandardCheck - Optional per-rule result callback.
 * @param formAgentId - Optional `[data-agent-id]` of the form submit button.
 * @param goal - Optional task goal text.
 * @returns `ActResult` containing `standardChecks` results.
 */
async function runScopedStandardChecks(
  page: Page,
  onStandardCheck?: (res: StandardCheckResult) => Promise<void> | void,
  formAgentId?: string,
  goal?: string
): Promise<ActResult> {
  const modalProbe: ModalStandardChecksProbe = await page
    .evaluate(
      ({ explicitSel, fallbackSel, requestedId }): ModalStandardChecksProbe => {
        const fieldSel =
          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea'
        const isBackdropOrSidebar = (node: Element): boolean => {
          if (
            node.matches(
              'html, body, header, nav, footer, aside, main, [role="main"], [role="navigation"], [role="banner"], [role="contentinfo"], #root, #app, #__next'
            ) ||
            Boolean(node.closest('header, nav, footer, aside')) ||
            Boolean(node.querySelector('main, [role="main"]'))
          ) {
            return true
          }
          const cls = typeof node.className === 'string' ? node.className : ''
          const meta = `${cls} ${node.id || ''}`
          if (
            /(?:^|[-_\s])(sidebar|side-?bar|sidenav|side-?nav|nav-?drawer|backdrop|modal-?backdrop|overlay-?backdrop|toast|toaster|snackbar)(?:$|[-_\s])/i.test(
              meta
            )
          ) {
            return true
          }
          if (
            /(?:^|[-_\s])drawer(?:$|[-_\s])/i.test(meta) &&
            !node.matches('[role="dialog"], [aria-modal="true"]')
          ) {
            return true
          }
          return false
        }
        const isDialogVis = (el: Element): boolean => {
          if (isBackdropOrSidebar(el)) return false
          const elStyle = window.getComputedStyle(el)
          if (elStyle.pointerEvents === 'none') return false
          let cur: Element | null = el
          while (cur && cur !== document.body && cur !== document.documentElement) {
            if (cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert')) return false
            if (
              cur.hasAttribute('hidden') ||
              cur.classList.contains('d-none') ||
              cur.classList.contains('hidden')
            ) {
              return false
            }
            const cs = window.getComputedStyle(cur)
            if (
              cs.display === 'none' ||
              cs.visibility === 'hidden' ||
              parseFloat(cs.opacity || '1') <= 0.05
            ) {
              return false
            }
            cur = cur.parentElement
          }
          const r = el.getBoundingClientRect()
          return (
            r.width > 120 &&
            r.height > 80 &&
            r.bottom > 0 &&
            r.top < window.innerHeight &&
            r.right > 0 &&
            r.left < window.innerWidth
          )
        }
        const getEffZ = (d: Element): number => {
          const z = parseInt(window.getComputedStyle(d).zIndex || '0', 10)
          return Number.isFinite(z) ? z : 0
        }

        const requiredModalSel =
          '[role="dialog"], [aria-modal="true"], dialog[open], .modal.show, .modal.in'
        const combinedExplicitSel = explicitSel ? `${explicitSel}, ${requiredModalSel}` : requiredModalSel
        let dialogs = Array.from(document.querySelectorAll(combinedExplicitSel)).filter(isDialogVis)
        if (dialogs.length === 0) {
          const modalAndFallbackSel = fallbackSel ? `${fallbackSel}, .modal` : '.modal'
          dialogs = Array.from(document.querySelectorAll(modalAndFallbackSel)).filter((el) => {
            if (!isDialogVis(el)) return false
            const s = window.getComputedStyle(el)
            const r = el.getBoundingClientRect()
            const z = parseInt(s.zIndex || '0', 10)
            if (el.matches('.modal')) return r.height > 150
            if (el.matches('[role="dialog"]') && (s.position === 'fixed' || z >= 50)) return true
            return s.position === 'fixed' && r.width > 240 && r.height > 150
          })
        }
        if (dialogs.length === 0) {
          const cx = window.innerWidth / 2
          const cy = window.innerHeight / 2
          dialogs = Array.from(document.querySelectorAll('div, section, aside')).filter((el) => {
            if (!isDialogVis(el)) return false
            if (
              el.matches(
                'header, nav, footer, aside, main, [role="main"], [role="navigation"], [role="banner"], [role="contentinfo"], #root, #app, #__next'
              ) ||
              el.closest('header, nav, footer') ||
              el.querySelector('main, [role="main"], footer')
            ) {
              return false
            }
            const s = window.getComputedStyle(el)
            if (s.position !== 'fixed') return false
            const z = parseInt(s.zIndex || '0', 10)
            if (!Number.isFinite(z) || z < 20) return false
            const r = el.getBoundingClientRect()
            if (r.height <= 150 || r.width <= 240) return false
            const coversCenter = r.left <= cx && r.right >= cx && r.top <= cy && r.bottom >= cy
            return coversCenter || Boolean(el.querySelector('form'))
          })
        }
        if (dialogs.length === 0) {
          return { hasModal: false }
        }

        const nonSubmitRe =
          /\b(close|cancel|dismiss|back|previous|reset|clear|remove|delete|upload|browse|choose\s*file)\b|×|✕/i
        const submitLabelRe =
          /\b(submit|apply|save|send|register|confirm|create|update|continue|next|finish|post|publish|request)\b|^\s*add(?:\s+(?:post|category|new(?:\s+\w+)?|item|entry|record|user|member|blog|article|page|product|list|video|album|skill|skills|education|experience|service|award))?\s*$/i
        const getBtnLabel = (btn: Element): string =>
          (btn instanceof HTMLInputElement
            ? btn.value || ''
            : (btn as HTMLElement).innerText || btn.textContent || btn.getAttribute('aria-label') || ''
          )
            .replace(/\s+/g, ' ')
            .trim()

        const sortedDialogs = dialogs
          .map((el, idx) => ({
            el,
            idx,
            hasReq: Boolean(
              requestedId && el.querySelector(`[data-agent-id="${CSS.escape(requestedId)}"]`)
            ),
            z: getEffZ(el),
          }))
          .sort((a, b) => {
            if (a.hasReq !== b.hasReq) return a.hasReq ? -1 : 1
            if (b.z !== a.z) return b.z - a.z
            return b.idx - a.idx
          })

        for (const { el: topDialog } of sortedDialogs) {
          const isDisplayedInModal = (el: Element | null): boolean => {
            if (!el || (el !== topDialog && !topDialog.contains(el))) return false
            const footerEl = el.closest('footer')
            if (footerEl && footerEl !== topDialog && !topDialog.contains(footerEl)) return false
            let cur: Element | null = el
            while (cur) {
              if (cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert')) return false
              if (
                cur.hasAttribute('hidden') ||
                cur.classList.contains('d-none') ||
                cur.classList.contains('hidden')
              ) {
                return false
              }
              const s = window.getComputedStyle(cur)
              if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
                return false
              }
              if (cur === topDialog) break
              cur = cur.parentElement
            }
            if (window.getComputedStyle(el).display === 'contents') {
              return el.children.length > 0
            }
            const r = el.getBoundingClientRect()
            return r.width > 0 && r.height > 0
          }

          const modalForms = Array.from(topDialog.querySelectorAll('form')).filter((f) =>
            isDisplayedInModal(f)
          )

          const requestedEl = requestedId
            ? Array.from(topDialog.querySelectorAll(`[data-agent-id="${CSS.escape(requestedId)}"]`)).find(
                (el) => isDisplayedInModal(el)
              ) || null
            : null

          let formContainer: Element = topDialog
          if (modalForms.length > 0) {
            const requestedForm = requestedEl?.closest('form')
            if (requestedForm && modalForms.includes(requestedForm)) {
              formContainer = requestedForm
            } else {
              let bestForm = modalForms[0]
              let bestCount = -1
              for (const f of modalForms) {
                const cnt = Array.from(f.querySelectorAll(fieldSel)).filter(isDisplayedInModal).length
                if (cnt > bestCount) {
                  bestCount = cnt
                  bestForm = f
                }
              }
              formContainer = bestForm
            }
          }

          const containerFields = Array.from(formContainer.querySelectorAll(fieldSel)).filter(
            isDisplayedInModal
          )
          if (containerFields.length === 0) {
            continue
          }

          const isEligibleBtn = (btn: Element): boolean => {
            if (!isDisplayedInModal(btn)) return false
            if (btn.closest('.modal-header, [data-dismiss="modal"], [data-bs-dismiss="modal"]')) return false
            if (btn.classList.contains('close') || btn.classList.contains('btn-close')) return false
            return !nonSubmitRe.test(getBtnLabel(btn))
          }

          const pickSubmitFromScope = (scope: Element): Element | null => {
            const explicitSubmits = Array.from(
              scope.querySelectorAll('button[type="submit"], input[type="submit"]')
            ).filter(isEligibleBtn)
            if (explicitSubmits.length > 0) return explicitSubmits[explicitSubmits.length - 1]

            const defaultSubmits = Array.from(
              scope.querySelectorAll('button:not([type="button"]):not([type="reset"])')
            ).filter(isEligibleBtn)
            const labeledDefaults = defaultSubmits.filter((el) => submitLabelRe.test(getBtnLabel(el)))
            if (labeledDefaults.length > 0) return labeledDefaults[labeledDefaults.length - 1]

            const labeledSubmits = Array.from(
              scope.querySelectorAll('button, input[type="button"], [role="button"], a.btn, a[class*="btn"]')
            ).filter((el) => isEligibleBtn(el) && submitLabelRe.test(getBtnLabel(el)))
            if (labeledSubmits.length > 0) return labeledSubmits[labeledSubmits.length - 1]

            if (defaultSubmits.length > 0) return defaultSubmits[defaultSubmits.length - 1]

            return null
          }

          let submitBtn: Element | null = null
          if (
            requestedEl &&
            requestedEl.matches('button, input[type="submit"], input[type="button"], [role="button"]') &&
            isEligibleBtn(requestedEl)
          ) {
            const isExplicitOrLabeled =
              requestedEl.matches(
                'button[type="submit"], input[type="submit"], button:not([type="button"]):not([type="reset"])'
              ) || submitLabelRe.test(getBtnLabel(requestedEl))
            if (isExplicitOrLabeled) submitBtn = requestedEl
          }
          if (!submitBtn) {
            submitBtn = pickSubmitFromScope(formContainer)
          }
          if (!submitBtn && formContainer !== topDialog) {
            const formId = formContainer.getAttribute('id')
            if (formId) {
              const linked = Array.from(
                topDialog.querySelectorAll(`[form="${CSS.escape(formId)}"]`)
              ).find(isEligibleBtn)
              if (linked) submitBtn = linked
            }
            if (!submitBtn) {
              submitBtn = pickSubmitFromScope(topDialog)
            }
          }
          if (!submitBtn) {
            continue
          }

          const scrollToken = `std-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
          const savedScrolls: Array<{ attr: string; top: number; left: number }> = []
          const seenScrollEls = new Set<Element>()
          let scrollNode: Element | null = submitBtn
          while (scrollNode && scrollNode !== document.documentElement) {
            if (
              !seenScrollEls.has(scrollNode) &&
              (scrollNode.scrollHeight > scrollNode.clientHeight + 2 ||
                scrollNode.scrollWidth > scrollNode.clientWidth + 2)
            ) {
              seenScrollEls.add(scrollNode)
              const attrVal = `${scrollToken}-${savedScrolls.length}`
              scrollNode.setAttribute('data-agent-std-scroll', attrVal)
              savedScrolls.push({
                attr: attrVal,
                top: scrollNode.scrollTop,
                left: scrollNode.scrollLeft,
              })
            }
            scrollNode = scrollNode.parentElement
          }
          const winScroll = { x: window.scrollX || 0, y: window.scrollY || 0 }

          submitBtn.scrollIntoView({
            block: 'center',
            inline: 'nearest',
            behavior: 'instant' as ScrollBehavior,
          })
          const btnRect = submitBtn.getBoundingClientRect()
          const dlgRect = topDialog.getBoundingClientRect()
          const visBottom = Math.min(
            window.innerHeight,
            dlgRect.bottom > 0 ? dlgRect.bottom : window.innerHeight
          )
          const visTop = Math.max(0, dlgRect.top)
          if (btnRect.bottom > visBottom || btnRect.top < visTop) {
            let cur: Element | null = submitBtn.parentElement
            while (cur && cur !== document.documentElement) {
              const cs = window.getComputedStyle(cur)
              if (
                (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cur === topDialog) &&
                cur.scrollHeight > cur.clientHeight + 2
              ) {
                const cRect = cur.getBoundingClientRect()
                const rNow = submitBtn.getBoundingClientRect()
                const targetBottom = Math.min(window.innerHeight, cRect.bottom) - 16
                const targetTop = Math.max(0, cRect.top) + 16
                if (rNow.bottom > targetBottom) {
                  cur.scrollTop += rNow.bottom - targetBottom
                } else if (rNow.top < targetTop) {
                  cur.scrollTop -= targetTop - rNow.top
                }
              }
              cur = cur.parentElement
            }
          }

          let scopedAgentId = submitBtn.getAttribute('data-agent-id') || ''
          let stampedTempId = false
          if (!scopedAgentId) {
            scopedAgentId = `__modal_std_${scrollToken}`
            submitBtn.setAttribute('data-agent-id', scopedAgentId)
            stampedTempId = true
          }

          return {
            hasModal: true,
            foundSubmit: true,
            scopedAgentId,
            stampedTempId,
            savedScrolls,
            winScroll,
          }
        }

        return { hasModal: false }
      },
      {
        explicitSel: EXPLICIT_MODAL_SELECTOR,
        fallbackSel: FALLBACK_MODAL_SELECTOR,
        requestedId: formAgentId || '',
      }
    )
    .catch((): ModalStandardChecksProbe => ({ hasModal: false }))

  if (!modalProbe.hasModal) {
    const checks = await runFormStandardChecks(page, onStandardCheck, formAgentId, false, goal)
    return { stale: false, standardChecks: checks, summary: `Ran ${checks.length} form standard checks` }
  }

  await page.waitForTimeout(120).catch(() => {})
  try {
    const checks = await runFormStandardChecks(
      page,
      onStandardCheck,
      modalProbe.scopedAgentId,
      false,
      goal
    )
    return { stale: false, standardChecks: checks, summary: `Ran ${checks.length} form standard checks` }
  } finally {
    await page
      .evaluate(
        ({ tempId, stampedTempId, savedScrolls, winScroll }) => {
          if (stampedTempId && tempId) {
            for (const el of Array.from(
              document.querySelectorAll(`[data-agent-id="${CSS.escape(tempId)}"]`)
            )) {
              el.removeAttribute('data-agent-id')
            }
          }
          for (const item of savedScrolls) {
            const node = document.querySelector(`[data-agent-std-scroll="${CSS.escape(item.attr)}"]`)
            if (node) {
              node.removeAttribute('data-agent-std-scroll')
              node.scrollTop = item.top
              node.scrollLeft = item.left
            }
          }
          window.scrollTo(winScroll.x, winScroll.y)
        },
        {
          tempId: modalProbe.scopedAgentId,
          stampedTempId: modalProbe.stampedTempId,
          savedScrolls: modalProbe.savedScrolls,
          winScroll: modalProbe.winScroll,
        }
      )
      .catch(() => {})
  }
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
  onPointer?: (payload: ActPointerPayload) => void
  onFrame?: (dataUrl: string) => Promise<void> | void
}

/**
 * Captures an optional pre-action JPEG frame, emits normalized pointer coordinates, and renders a transient click ripple in-page.
 *
 * @param page - Active Playwright `Page`.
 * @param locator - Target `Locator`.
 * @param kind - Interaction category (`'click'`, `'fill'`, or `'select'`).
 * @param label - Secret-scrubbed element label.
 * @param onPointer - Optional live cursor telemetry callback.
 * @param onFrame - Optional live frame streaming callback.
 */
async function emitPointerFeedback(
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
      await Promise.resolve(onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`)).catch(() => {})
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
      .catch(() => {})
  }
}

/**
 * Public entrypoint executing a single `AgentAction` against the page, catching unexpected errors and scrubbing secrets.
 *
 * **Working:**
 * Delegates to `executeAction(...)` inside a `try/catch`; on error, extracts the first error line, masks secrets via `vault.scrub`, and returns a non-stale failed `ActResult`.
 *
 * @param page - Active Playwright `Page`.
 * @param action - Validated `AgentAction` to execute.
 * @param obs - Current DOM `Observation`.
 * @param baseUrl - Website base URL for relative `navigate` resolution.
 * @param vault - `SecretVault` for resolving `valueRef` and scrubbing error messages.
 * @param onStandardCheck - Optional callback receiving each `StandardCheckResult` during `standardChecks`.
 * @param actOpts - Optional pointer, frame, mutation, and goal options.
 * @returns `ActResult` describing outcome, locator, settlement, and summary.
 */
export async function act(
  page: Page,
  action: AgentAction,
  obs: Observation,
  baseUrl: string,
  vault: SecretVault,
  onStandardCheck?: (res: StandardCheckResult) => Promise<void> | void,
  actOpts?: ActOptions
): Promise<ActResult> {
  try {
    return await executeAction(page, action, obs, baseUrl, vault, onStandardCheck, actOpts)
  } catch (err: any) {
    const rawMsg = String(err?.message || err).split('\n')[0]
    const msg = vault.scrub(rawMsg).slice(0, 220)
    return {
      stale: false,
      error: msg,
      summary: `Action ${action.type} failed: ${msg}`,
    }
  }
}

/**
 * Dispatches an `AgentAction` to its Playwright execution strategy (navigation, scroll, press, standardChecks, click, upload, hover, check, select, or fill).
 *
 * **Working:**
 * 1. Handles non-element actions (`finish`, `request_credentials`, `request_otp`, `goBack`, `navigate`, `scroll`, `standardChecks`, `listMore`, `press`).
 * 2. Resolves element handles for `click`, `hover`, `fill`, `select`, `check`, and `upload`, returning `{ stale: true }` if missing.
 * 3. Executes action-specific resilience: dropdown/label/loader/force fallbacks for `click`, file-chooser/dropzone/DragEvent strategies for `upload`, tiered option matching + cascading waits for `select`, and OTP-group / contenteditable / readonly / progressive-reveal support for `fill`.
 *
 * @param page - Active Playwright `Page`.
 * @param action - Target `AgentAction`.
 * @param obs - Current DOM `Observation`.
 * @param baseUrl - Website base URL.
 * @param vault - `SecretVault` for secret resolution and scrubbing.
 * @param onStandardCheck - Optional standard-check callback.
 * @param actOpts - Optional `ActOptions`.
 * @returns Detailed `ActResult`.
 */
async function executeAction(
  page: Page,
  action: AgentAction,
  obs: Observation,
  baseUrl: string,
  vault: SecretVault,
  onStandardCheck?: (res: StandardCheckResult) => Promise<void> | void,
  actOpts?: ActOptions
): Promise<ActResult> {
  switch (action.type) {
    case 'finish':
      return { stale: false, summary: action.summary }

    case 'request_credentials':
      return { stale: false, summary: `Requested ${action.purpose} credentials` }

    case 'request_otp':
      return { stale: false, summary: 'Requested OTP verification code' }

    case 'goBack': {
      const preUrl = page.url()
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {})
      await waitForActionSettled(page)
      const postUrl = page.url()
      if (postUrl === preUrl) {
        return {
          stale: false,
          alreadySettled: true,
          error: `goBack did not change URL (stayed at ${preUrl})`,
          summary: 'goBack failed — URL unchanged',
        }
      }
      return { stale: false, alreadySettled: true, summary: `Navigated back to ${postUrl}` }
    }

    case 'navigate': {
      const targetUrl = resolveTargetUrl(action.path, baseUrl)
      const allowedOrigin = (() => {
        try {
          return normActOrigin(baseUrl || obs.url)
        } catch {
          return ''
        }
      })()
      try {
        const parsedTarget = new URL(targetUrl)
        const isHttp = parsedTarget.protocol === 'http:' || parsedTarget.protocol === 'https:'
        if (!isHttp || (allowedOrigin && normActOrigin(parsedTarget.origin) !== allowedOrigin)) {
          return {
            stale: false,
            error: `Off-origin navigation blocked (${parsedTarget.origin})`,
            summary: `Navigation "${action.path}" blocked (external origin)`,
          }
        }
      } catch {
        return {
          stale: false,
          error: `Invalid navigate path "${action.path}"`,
          summary: `Navigation "${action.path}" blocked (invalid URL)`,
        }
      }
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 })
      await waitForActionSettled(page)
      return { stale: false, alreadySettled: true, summary: `Opened ${action.path}` }
    }

    case 'scroll': {
      const vh = await page.evaluate(() => window.innerHeight || 800).catch(() => 800)
      const stepY = Math.max(700, Math.round(vh * 0.85))
      const dy = action.direction === 'down' ? stepY : -stepY
      if (action.agentId) {
        const elInfo = obs.elements.find((e) => e.id === action.agentId)
        const loc = await resolveHandle(page, action.agentId, elInfo)
        if (loc) await loc.evaluate((el, y) => el.scrollBy(0, y), dy).catch(() => {})
      } else {
        let scrolledModal = false
        if (obs.dialogs.length > 0) {
          scrolledModal = await page
            .evaluate(
              ({ y, explicitSel, fallbackSel }) => {
                const isDialogVis = (el: Element) => {
                  if (el.getAttribute('aria-hidden') === 'true') return false
                  const s = window.getComputedStyle(el)
                  const r = el.getBoundingClientRect()
                  return (
                    s.display !== 'none' &&
                    s.visibility !== 'hidden' &&
                    parseFloat(s.opacity || '1') > 0.05 &&
                    r.width > 160 &&
                    r.height > 100 &&
                    r.bottom > 0 &&
                    r.top < window.innerHeight
                  )
                }
                const pickTop = (list: Element[]) => {
                  let best = list[list.length - 1]
                  let bestZ = -Infinity
                  for (const d of list) {
                    const z = parseInt(window.getComputedStyle(d).zIndex || '0', 10)
                    const effZ = Number.isFinite(z) ? z : 0
                    if (effZ >= bestZ) {
                      bestZ = effZ
                      best = d
                    }
                  }
                  return best
                }
                let dialogs = Array.from(document.querySelectorAll(explicitSel)).filter(isDialogVis)
                if (dialogs.length === 0) {
                  dialogs = Array.from(document.querySelectorAll(fallbackSel)).filter((el) => {
                    if (!isDialogVis(el)) return false
                    const s = window.getComputedStyle(el)
                    const r = el.getBoundingClientRect()
                    const z = parseInt(s.zIndex || '0', 10)
                    if (el.matches('[role="dialog"], .modal') && (s.position === 'fixed' || z >= 50)) return true
                    return s.position === 'fixed' && r.width > 240 && r.height > 180
                  })
                }
                if (dialogs.length === 0) return false
                const topDialog = pickTop(dialogs)
                const candidates = [topDialog, ...Array.from(topDialog.querySelectorAll('*'))]
                const scrollables = candidates.filter((el) => {
                  const s = window.getComputedStyle(el)
                  return (
                    (s.overflowY === 'auto' || s.overflowY === 'scroll') &&
                    el.scrollHeight > el.clientHeight + 20
                  )
                })
                scrollables.sort((a, b) => b.scrollHeight - a.scrollHeight)
                for (const target of scrollables) {
                  const before = target.scrollTop
                  target.scrollBy(0, y)
                  if (target.scrollTop !== before) return true
                }
                return false
              },
              { y: dy, explicitSel: EXPLICIT_MODAL_SELECTOR, fallbackSel: FALLBACK_MODAL_SELECTOR }
            )
            .catch(() => false)
        }
        if (!scrolledModal) {
          const preY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
          await page.mouse.wheel(0, dy).catch(() => {})
          await page.waitForTimeout(250)
          let postY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
          if (postY === preY) {
            await page
              .evaluate((y) => window.scrollBy({ top: y, behavior: 'instant' as ScrollBehavior }), dy)
              .catch(() => {})
            postY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
          }
          if (postY === preY) {
            await page
              .evaluate((y) => {
                const isVis = (el: Element) => {
                  const s = window.getComputedStyle(el)
                  const r = el.getBoundingClientRect()
                  return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
                }
                const roots = Array.from(
                  document.querySelectorAll('main, [role="main"], #root, #__next, body > div')
                )
                const scrollables: Element[] = []
                const seenScroll = new Set<Element>()
                for (const rt of roots) {
                  for (const cand of [rt, ...Array.from(rt.querySelectorAll('*'))]) {
                    if (seenScroll.has(cand)) continue
                    seenScroll.add(cand)
                    if (!isVis(cand)) continue
                    const s = window.getComputedStyle(cand)
                    if (
                      (s.overflowY === 'auto' || s.overflowY === 'scroll') &&
                      cand.scrollHeight > cand.clientHeight + 20 &&
                      cand.clientHeight >= 100
                    ) {
                      scrollables.push(cand)
                    }
                  }
                }
                scrollables.sort((a, b) => b.scrollHeight - a.scrollHeight)
                for (const target of scrollables) {
                  const before = target.scrollTop
                  target.scrollBy(0, y)
                  if (target.scrollTop !== before) break
                }
              }, dy)
              .catch(() => {})
          }
        }
      }
      await page.waitForTimeout(250)
      return { stale: false, summary: `Scrolled ${action.direction}` }
    }

    case 'standardChecks': {
      return await runScopedStandardChecks(page, onStandardCheck, action.formAgentId, actOpts?.goal)
    }

    case 'listMore':
      return {
        stale: false,
        alreadySettled: true,
        summary: `Expanded ${action.region || 'main'} controls list`,
      }

    case 'press': {
      if (action.agentId) {
        const elInfo = obs.elements.find((e) => e.id === action.agentId)
        const loc = await resolveHandle(page, action.agentId, elInfo)
        if (!loc) return { stale: true, summary: `Stale handle ${action.agentId}` }
        const captured = await captureRobustLocator(loc, elInfo)
        await loc.press(action.key)
        await waitForActionSettled(page)
        return {
          stale: false,
          locator: captured,
          framePath: elInfo?.framePath,
          alreadySettled: true,
          summary: `Pressed ${action.key}`,
        }
      }
      const preY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
      await page.keyboard.press(action.key)
      if (action.key === 'End' || action.key === 'Home') {
        await page.waitForTimeout(200)
        const postY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
        if (postY === preY) {
          await page
            .evaluate(
              (toEnd) => window.scrollTo(0, toEnd ? document.documentElement.scrollHeight : 0),
              action.key === 'End'
            )
            .catch(() => {})
        }
      }
      await waitForActionSettled(page)
      return { stale: false, alreadySettled: true, summary: `Pressed ${action.key}` }
    }

    case 'click':
    case 'hover':
    case 'fill':
    case 'select':
    case 'check':
    case 'upload': {
      const elInfo = obs.elements.find((e) => e.id === action.agentId)
      const loc = await resolveHandle(page, action.agentId, elInfo)
      if (!loc) return { stale: true, summary: `Stale handle ${action.agentId}` }

      if (elInfo?.region !== 'header' && elInfo?.region !== 'popup') {
        await loc.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' })).catch(() => {})
      }
      if (elInfo?.inDialog || obs.dialogs.length > 0) {
        await waitForElementStable(page, loc, 800)
      }

      const captured = await captureRobustLocator(loc, elInfo)
      const label = elInfo?.name || action.agentId
      const pointerLabel = vault.scrub(label).replace(/\s+/g, ' ').trim().slice(0, 80) || undefined

      if (action.type === 'click') {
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

        let isDisabled = await loc.isDisabled().catch(() => false)
        let cssDisabled = await loc
          .evaluate((el) => el.classList.contains('disabled') || getComputedStyle(el).pointerEvents === 'none')
          .catch(() => false)
        if ((isDisabled || cssDisabled) && isSubmitOrCta) {
          const enableDeadline = Date.now() + 2500
          while (Date.now() < enableDeadline && (isDisabled || cssDisabled)) {
            await page.waitForTimeout(150).catch(() => {})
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
            sameOriginNewTabHref = parsedNewTab.href
            if (!elInfo?.framePath?.length && !clickMeta.isModalOrToggleAnchor) {
              await loc
                .evaluate((el) => {
                  const a = el.tagName.toLowerCase() === 'a' ? el : el.closest('a') || el.querySelector('a[href]')
                  if (a) a.setAttribute('target', '_self')
                })
                .catch(() => {})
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
                await hoverLoc.hover({ timeout: 1500 }).catch(() => {})
                await page.waitForTimeout(250).catch(() => {})
                await hoverLoc
                  .evaluate((el) => el.removeAttribute('data-agent-hover-target'))
                  .catch(() => {})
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
                await page.mouse.move(4, 4).catch(() => {})
                await loc
                  .evaluate((el) =>
                    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior })
                  )
                  .catch(() => {})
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
            await page.waitForTimeout(150).catch(() => {})
          }

          if (openedPopup) {
            const popupPage: Page = openedPopup
            let popupUrl = ''
            try {
              const urlDeadline = Date.now() + 4500
              while (Date.now() < urlDeadline) {
                popupUrl = popupPage.url()
                if (popupUrl && popupUrl !== 'about:blank') break
                await popupPage.waitForTimeout(100).catch(() => {})
              }
              await popupPage.waitForLoadState('domcontentloaded', { timeout: 3500 }).catch(() => {})
              popupUrl = popupPage.url() || popupUrl
            } finally {
              await popupPage.close().catch(() => {})
              await page.bringToFront().catch(() => {})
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
              .catch(() => {})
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
                await page.waitForTimeout(150).catch(() => {})
              }
              if (!authAdvanced && (await hasVisibleLoader(page))) {
                const loaderDeadline = Date.now() + 2000
                while (Date.now() < loaderDeadline && (await hasVisibleLoader(page))) {
                  await page.waitForTimeout(200).catch(() => {})
                }
              }
              await waitForAnimationsSettled(page, 400)
            } else {
              await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {})
              if (await hasVisibleLoader(page)) {
                const loaderDeadline = Date.now() + 6_000
                while (Date.now() < loaderDeadline && (await hasVisibleLoader(page))) {
                  await page.waitForTimeout(250).catch(() => {})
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
              .catch(() => {})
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
              .catch(() => {})
            await page.waitForLoadState('domcontentloaded', { timeout: 2500 }).catch(() => {})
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

      if (action.type === 'upload') {
        const initialPdfHint =
          action.fileKind === 'pdf' ||
          (action.fileKind === undefined &&
            /\b(resume|cv|document|pdf|docx?|attachment|cover\s*letter)\b/i.test(label))
        const uploadMeta = await loc
          .evaluate((el, wantPdf) => {
            const isInputPaneActive = (inp: Element | null): boolean => {
              if (!inp) return false
              let cur: Element | null = inp.parentElement
              while (cur && cur !== document.body && cur !== document.documentElement) {
                const s = window.getComputedStyle(cur)
                if (s.display === 'none' || s.visibility === 'hidden') return false
                cur = cur.parentElement
              }
              return true
            }
            const pickByKind = (candidates: HTMLInputElement[], pdfPreferred: boolean) => {
              const active = candidates.filter(isInputPaneActive)
              if (active.length <= 1) return active[0] || null
              const pdfRe = /pdf|doc|resume|cv/i
              const imgRe = /image|png|jpe?g|webp|avatar|photo|pic|img/i
              const matched = active.find((c) => {
                const meta = `${c.getAttribute('accept') || ''} ${c.name || ''} ${c.id || ''}`
                return pdfPreferred ? pdfRe.test(meta) : imgRe.test(meta) && !pdfRe.test(meta)
              })
              return matched || active[0]
            }

            const tag = el.tagName.toLowerCase()
            const type = ((el as HTMLInputElement).type || '').toLowerCase()
            let fileInput: HTMLInputElement | null =
              tag === 'input' && type === 'file' ? (el as HTMLInputElement) : null

            if (!fileInput) {
              const fileRef = el.getAttribute('data-agent-file-ref') || ''
              if (fileRef) {
                const refInput = document.querySelector(
                  `input[type="file"][data-agent-file-id="${CSS.escape(fileRef)}"]`
                ) as HTMLInputElement | null
                if (isInputPaneActive(refInput)) fileInput = refInput
              }
            }
            if (!fileInput) {
              const forAttr =
                el.getAttribute('for') || el.closest('label[for]')?.getAttribute('for') || ''
              if (forAttr) {
                const byId = document.getElementById(forAttr)
                if (
                  byId &&
                  byId.tagName.toLowerCase() === 'input' &&
                  (byId as HTMLInputElement).type === 'file' &&
                  isInputPaneActive(byId)
                ) {
                  fileInput = byId as HTMLInputElement
                } else {
                  const byName = document.querySelector(
                    `input[type="file"][name="${CSS.escape(forAttr)}"]`
                  ) as HTMLInputElement | null
                  if (isInputPaneActive(byName)) fileInput = byName
                }
              }
            }
            if (!fileInput) {
              const container =
                el.closest(
                  '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .card, .panel, .box, .modal, [role="dialog"], [class*="card" i], [class*="section" i], [class*="upload" i], [class*="resume" i], form, .col, .row, section'
                ) || el.parentElement
              if (container) {
                const allCands = Array.from(
                  container.querySelectorAll('input[type="file"]')
                ) as HTMLInputElement[]
                fileInput = pickByKind(allCands, wantPdf)
              }
            }

            const accept = (
              fileInput?.getAttribute('accept') ||
              el.getAttribute('accept') ||
              ''
            ).trim()
            const inputName = (
              fileInput?.getAttribute('name') ||
              el.getAttribute('name') ||
              ''
            ).trim()
            const inputId = (fileInput?.getAttribute('id') || el.getAttribute('id') || '').trim()
            const visibleLabel = (
              el.getAttribute('aria-label') ||
              el.getAttribute('title') ||
              el.textContent ||
              ''
            )
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 120)

            return { tag, type, accept, inputName, inputId, visibleLabel }
          }, initialPdfHint)
          .catch(() => ({
            tag: '',
            type: '',
            accept: '',
            inputName: '',
            inputId: '',
            visibleLabel: '',
          }))

        if (
          uploadMeta.tag === 'textarea' ||
          uploadMeta.tag === 'select' ||
          (uploadMeta.tag === 'input' && uploadMeta.type !== 'file')
        ) {
          return {
            stale: false,
            error: `Element "${label}" is a ${uploadMeta.tag} (${uploadMeta.type || 'text'}) field, not a file upload control. Use upload only on role="file" or [file_trigger] elements.`,
            summary: `Upload skipped — "${label}" is not a file input`,
          }
        }

        const acceptCombined = `${uploadMeta.accept} ${elInfo?.constraints?.accept || ''}`.trim()
        const acceptExplicitlyDocOnly =
          /(\.pdf|application\/pdf|\.docx?\b)/i.test(acceptCombined) &&
          !/image\/|\.(png|jpe?g|gif|webp)\b/i.test(acceptCombined)
        const combinedUploadHint = `${label} ${uploadMeta.visibleLabel} ${uploadMeta.inputName} ${uploadMeta.inputId} ${acceptCombined}`
        const isPdf =
          action.fileKind === 'pdf' ||
          acceptExplicitlyDocOnly ||
          (action.fileKind === undefined &&
            /\b(resume|cv|document|pdf|docx?|attachment|cover\s*letter)\b/i.test(
              combinedUploadHint
            ))
        const payload = isPdf
          ? { name: 'demo-resume.pdf', mimeType: 'application/pdf', buffer: DEMO_PDF }
          : {
              name: `demo-avatar-${++demoImageSeq}.png`,
              mimeType: 'image/png',
              buffer: buildDemoPng(1000, 1000),
            }

        if (uploadMeta.tag === 'input' && uploadMeta.type === 'file') {
          await loc.setInputFiles(payload, { timeout: 6000 })
        } else {
          const navHref = await loc
            .evaluate((el) => {
              if (el.matches('input[type="file"]') || el.querySelector('input[type="file"]')) return null
              const anchor = (
                el.tagName.toLowerCase() === 'a'
                  ? el
                  : el.closest('a') || el.querySelector('a[href]')
              ) as HTMLAnchorElement | null
              if (anchor) {
                const rawHref = (anchor.getAttribute('href') || '').trim()
                if (rawHref && rawHref !== '#' && !rawHref.startsWith('#') && !/^javascript:/i.test(rawHref)) {
                  return rawHref
                }
              }
              const onclickHolder = el.hasAttribute('onclick') ? el : el.closest('[onclick]')
              const onclick = onclickHolder?.getAttribute('onclick') || ''
              if (/\b(?:window\.)?location(?:\.href|\.assign|\.replace)?\s*=|window\.open\s*\(/i.test(onclick)) {
                return 'onclick-navigation'
              }
              return null
            })
            .catch(() => null)
          if (navHref) {
            return {
              stale: false,
              error: `Refused upload on navigational link "${label}" (${navHref}) — clicking it navigates away from the form. Upload directly to the active form's <input type="file"> or drag-and-drop zone instead.`,
              summary: `Upload blocked — "${label}" is a navigation link`,
            }
          }

          const countVisibleModals = () =>
            page
              .evaluate(
                ({ explicitSel, fallbackSel }) => {
                  const isVisModal = (m: Element) => {
                    if (m.getAttribute('aria-hidden') === 'true') return false
                    const s = window.getComputedStyle(m)
                    if (
                      s.display === 'none' ||
                      s.visibility === 'hidden' ||
                      parseFloat(s.opacity || '1') <= 0.05
                    ) {
                      return false
                    }
                    const r = m.getBoundingClientRect()
                    return r.width > 120 && r.height > 80 && r.bottom > 0 && r.top < window.innerHeight
                  }
                  const all = Array.from(
                    document.querySelectorAll(`${explicitSel}, ${fallbackSel}`)
                  ).filter(isVisModal)
                  return all.filter((m) => !all.some((other) => other !== m && other.contains(m))).length
                },
                { explicitSel: EXPLICIT_MODAL_SELECTOR, fallbackSel: FALLBACK_MODAL_SELECTOR }
              )
              .catch(() => 0)

          const preModalCount = await countVisibleModals()
          const preUploadPath = (() => { try { return new URL(page.url()).pathname } catch { return '' } })()
          const chooserPromise = page.waitForEvent('filechooser', { timeout: 2500 }).catch(() => null)
          await loc.click({ timeout: 4000 }).catch(() => {})
          const chooser = await chooserPromise
          if (chooser) {
            await chooser.setFiles(payload)
          } else {
            const postUploadPath = (() => { try { return new URL(page.url()).pathname } catch { return '' } })()
            if (preUploadPath && postUploadPath && postUploadPath !== preUploadPath) {
              await page.goBack({ waitUntil: 'domcontentloaded', timeout: 4000 }).catch(() => {})
              await waitForAnimationsSettled(page, 600)
              return {
                stale: false,
                error: `Clicking "${label}" navigated away to ${postUploadPath} instead of opening a file chooser (returned to ${preUploadPath}). Do NOT use "${label}" for uploads; use the active form's actual file input or drag-and-drop zone instead.`,
                summary: `Upload blocked — "${label}" navigated away to ${postUploadPath}`,
              }
            }
            await waitForAnimationsSettled(page, 600)
            const postModalCount = await countVisibleModals()
            if (postModalCount > preModalCount) {
              return {
                stale: false,
                locator: captured,
                framePath: elInfo?.framePath,
                alreadySettled: true,
                summary: `Opened upload dialog via "${label}"`,
              }
            }

            let uploadedViaFallback = false

            // 1. Direct stamped link from observe.ts (`data-agent-file-ref` -> `data-agent-file-id`)
            const fileRef = await loc.getAttribute('data-agent-file-ref').catch(() => null)
            if (fileRef) {
              const linkedInput = page.locator(`input[type="file"][data-agent-file-id="${fileRef}"]`).first()
              if ((await linkedInput.count().catch(() => 0)) > 0) {
                const linkedPaneActive = await linkedInput
                  .evaluate((inp) => {
                    let cur: Element | null = inp.parentElement
                    while (cur && cur !== document.body && cur !== document.documentElement) {
                      const s = window.getComputedStyle(cur)
                      if (s.display === 'none' || s.visibility === 'hidden') return false
                      cur = cur.parentElement
                    }
                    return true
                  })
                  .catch(() => false)
                if (linkedPaneActive) {
                  await linkedInput.setInputFiles(payload, { timeout: 6000 })
                  uploadedViaFallback = true
                }
              }
            }

            // 2. Fallback: look for a direct <input type="file"> via `for` or enclosing container (active wizard pane only)
            if (!uploadedViaFallback) {
              const containerFileSelector = await loc
                .evaluate((el, preferPdf) => {
                  const isInputPaneActive = (node: Element | null): boolean => {
                    if (!node) return false
                    let cur: Element | null = node.parentElement
                    while (cur && cur !== document.body && cur !== document.documentElement) {
                      const s = window.getComputedStyle(cur)
                      if (s.display === 'none' || s.visibility === 'hidden') return false
                      cur = cur.parentElement
                    }
                    return true
                  }

                  let inp: HTMLInputElement | null = null
                  const forAttr =
                    el.getAttribute('for') || el.closest('label[for]')?.getAttribute('for') || ''
                  if (forAttr) {
                    const byId = document.getElementById(forAttr)
                    if (
                      byId &&
                      byId.tagName.toLowerCase() === 'input' &&
                      (byId as HTMLInputElement).type === 'file' &&
                      isInputPaneActive(byId)
                    ) {
                      inp = byId as HTMLInputElement
                    } else {
                      const byName = document.querySelector(
                        `input[type="file"][name="${CSS.escape(forAttr)}"]`
                      ) as HTMLInputElement | null
                      if (isInputPaneActive(byName)) inp = byName
                    }
                  }
                  if (!inp) {
                    const container =
                      el.closest(
                        '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .card, .panel, .box, .modal, [role="dialog"], [class*="card" i], [class*="section" i], [class*="upload" i], [class*="resume" i], form, .col, .row, section'
                      ) || el.parentElement
                    if (container) {
                      const candidates = (
                        Array.from(container.querySelectorAll('input[type="file"]')) as HTMLInputElement[]
                      ).filter(isInputPaneActive)
                      const hintKey = (
                        forAttr ||
                        el.getAttribute('data-target') ||
                        el.getAttribute('aria-controls') ||
                        el.getAttribute('name') ||
                        el.getAttribute('id') ||
                        ''
                      )
                        .replace(/^#/, '')
                        .trim()
                        .toLowerCase()
                      if (candidates.length > 1) {
                        const pdfRe = /pdf|doc|resume|cv/i
                        const imgRe = /image|png|jpe?g|webp|avatar|photo|pic|img/i
                        const kindMatch = candidates.find((c) => {
                          const meta = `${c.getAttribute('accept') || ''} ${c.name || ''} ${c.id || ''}`
                          return preferPdf ? pdfRe.test(meta) : imgRe.test(meta) && !pdfRe.test(meta)
                        })
                        const keyMatch = hintKey
                          ? candidates.find(
                              (c) =>
                                c.id.toLowerCase() === hintKey ||
                                c.name.toLowerCase() === hintKey ||
                                c.id.toLowerCase().includes(hintKey) ||
                                c.name.toLowerCase().includes(hintKey)
                            )
                          : undefined
                        inp = keyMatch || kindMatch || candidates[0]
                      } else {
                        inp = candidates[0] || null
                      }
                    }
                  }
                  if (!inp) return null
                  const token = `ft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
                  inp.setAttribute('data-agent-file-target', token)
                  return `[data-agent-file-target="${token}"]`
                }, isPdf)
                .catch(() => null)

              if (containerFileSelector) {
                const targetInput = page.locator(containerFileSelector).first()
                await targetInput.setInputFiles(payload, { timeout: 5000 })
                uploadedViaFallback = true
              }
            }

            // 3. Fallback: click a visible upload button/icon inside the same container and check filechooser / modal
            if (!uploadedViaFallback) {
              const altUploadBtnSel = await loc
                .evaluate((el) => {
                  const isVisBtn = (n: Element) => {
                    const s = window.getComputedStyle(n)
                    if (
                      s.display === 'none' ||
                      s.visibility === 'hidden' ||
                      parseFloat(s.opacity || '1') <= 0.05
                    ) {
                      return false
                    }
                    const r = n.getBoundingClientRect()
                    return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < window.innerHeight
                  }
                  const container =
                    el.closest(
                      '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .card, .panel, .box, .modal, [role="dialog"], [class*="card" i], [class*="section" i], [class*="upload" i], [class*="resume" i], form, .col, .row, section'
                    ) || el.parentElement
                  if (!container) return null
                  const isNavAnchor = (n: Element) => {
                    const a = (n.tagName.toLowerCase() === 'a' ? n : n.closest('a')) as HTMLAnchorElement | null
                    if (!a) return false
                    const h = (a.getAttribute('href') || '').trim()
                    return Boolean(h && h !== '#' && !h.startsWith('#') && !/^javascript:/i.test(h))
                  }
                  const btn = Array.from(
                    container.querySelectorAll(
                      'button, [role="button"], [class*="upload" i], i[class*="upload" i]'
                    )
                  ).find((n) => n !== el && !n.contains(el) && isVisBtn(n) && !isNavAnchor(n))
                  if (!btn) return null
                  const token = `ub-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
                  btn.setAttribute('data-agent-upload-btn', token)
                  return `[data-agent-upload-btn="${token}"]`
                })
                .catch(() => null)

              if (altUploadBtnSel) {
                const altBtn = page.locator(altUploadBtnSel).first()
                const altChooserPromise = page
                  .waitForEvent('filechooser', { timeout: 2500 })
                  .catch(() => null)
                await altBtn.click({ timeout: 4000 }).catch(() => {})
                const altChooser = await altChooserPromise
                if (altChooser) {
                  await altChooser.setFiles(payload)
                  uploadedViaFallback = true
                } else {
                  await waitForAnimationsSettled(page, 600)
                  const postAltModalCount = await countVisibleModals()
                  if (postAltModalCount > preModalCount) {
                    return {
                      stale: false,
                      locator: captured,
                      framePath: elInfo?.framePath,
                      alreadySettled: true,
                      summary: `Opened upload dialog via "${label}"`,
                    }
                  }
                }
              }
            }

            if (!uploadedViaFallback) {
              const isDropzoneEl = await loc
                .evaluate(
                  (el) =>
                    el.getAttribute('data-agent-dropzone') === 'true' ||
                    el.matches('.dropzone, [class*="dropzone" i]')
                )
                .catch(() => false)
              if (isDropzoneEl) {
                const dzHiddenInput = page.locator('input[type="file"].dz-hidden-input')
                if ((await dzHiddenInput.count().catch(() => 0)) === 1) {
                  try {
                    await dzHiddenInput.first().setInputFiles(payload, { timeout: 5000 })
                    uploadedViaFallback = true
                  } catch {
                    // Fall through to synthetic DragEvent('drop')
                  }
                }
              }
            }

            if (!uploadedViaFallback) {
              const droppedViaZone = await loc
                .evaluate((el, fileSpec) => {
                  const sel =
                    '[data-agent-dropzone="true"], [class*="dropzone" i], [class*="drop-zone" i], [class*="drop-area" i], .dz-message, [data-dropzone], [ondrop]'
                  const target = el.matches(sel) ? el : el.closest(sel)
                  if (!target) return false
                  try {
                    const bin = atob(fileSpec.b64)
                    const bytes = new Uint8Array(bin.length)
                    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
                    const file = new File([bytes], fileSpec.name, { type: fileSpec.mimeType })
                    const dt = new DataTransfer()
                    dt.items.add(file)
                    for (const evType of ['dragenter', 'dragover', 'drop'] as const) {
                      const ev = new DragEvent(evType, {
                        bubbles: true,
                        cancelable: true,
                        dataTransfer: dt,
                      })
                      target.dispatchEvent(ev)
                    }
                    return true
                  } catch {
                    return false
                  }
                }, { name: payload.name, mimeType: payload.mimeType, b64: payload.buffer.toString('base64') })
                .catch(() => false)
              if (droppedViaZone) {
                uploadedViaFallback = true
              }
            }

            if (!uploadedViaFallback) {
              return {
                stale: false,
                error: `No file input found inside "${label}". Do NOT give up or assume uploads are unsupported — try clicking the visible upload button/icon (e.g. "icon:upload") to open the upload dialog, or pick a different role="file" element.`,
                summary: `Upload skipped — no file input in "${label}"`,
              }
            }
          }
        }
        await waitForActionSettled(page, 2200)
        await waitForAnimationsSettled(page, 1200)
        return {
          stale: false,
          locator: captured,
          framePath: elInfo?.framePath,
          alreadySettled: true,
          summary: `Uploaded ${payload.name} to "${label}"`,
        }
      }

      if (action.type === 'hover') {
        await loc.hover({ timeout: 5000 })
        await page.waitForTimeout(250)
        return { stale: false, locator: captured, framePath: elInfo?.framePath, summary: `Hovered "${label}"` }
      }

      if (action.type === 'check') {
        try {
          await loc.setChecked(action.checked, { timeout: 3500 })
        } catch {
          const tagAndId = await loc
            .evaluate((el) => ({ tag: el.tagName.toLowerCase(), id: el.id || '' }))
            .catch(() => ({ tag: '', id: '' }))
          const labelLoc =
            tagAndId.tag !== 'label' && tagAndId.id
              ? page.locator(`label[for="${tagAndId.id}"]`).first()
              : null
          if (labelLoc && (await labelLoc.count().catch(() => 0)) > 0) {
            await labelLoc.click({ timeout: 3500 })
          } else {
            await loc.click({ timeout: 3500 })
          }
        }
        await waitForActionSettled(page, 1200)
        return {
          stale: false,
          locator: captured,
          framePath: elInfo?.framePath,
          alreadySettled: true,
          summary: `${action.checked ? 'Checked' : 'Unchecked'} "${label}"`,
        }
      }

      if (action.type === 'select') {
        const opt = action.option
        const preSnap = await page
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
          .catch(() => ({ controlCount: 0, selectSignature: '' }))

        const selectToken = `sel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        const nativeSelectProbe = await loc
          .evaluate((el, token) => {
            if (el.tagName.toLowerCase() === 'select') {
              return { found: true, isDirect: true, token: '' }
            }
            const isActiveSelect = (sel: Element): sel is HTMLSelectElement => {
              if (sel.tagName.toLowerCase() !== 'select') return false
              const s = window.getComputedStyle(sel)
              if (s.display === 'none' && !sel.matches('select.select2-hidden-accessible')) return false
              return (sel as HTMLSelectElement).options.length > 0
            }

            // 1. Check descendant <select> inside wrapper/styled container
            const descendants = Array.from(el.querySelectorAll('select')).filter(isActiveSelect)
            if (descendants.length === 1) {
              descendants[0].setAttribute('data-agent-select-target', token)
              return { found: true, isDirect: false, token }
            }

            // 2. Check enclosing wrapper/sibling container (e.g. SauceDemo span.select_container > span.active_option + select)
            const elRect = el.getBoundingClientRect()
            let cur: Element | null = el.parentElement
            for (let depth = 0; depth < 2 && cur; depth++, cur = cur.parentElement) {
              const tag = cur.tagName.toLowerCase()
              if (['body', 'html', 'main', 'table', 'tbody', 'tr'].includes(tag)) break
              const containerSelects = Array.from(cur.querySelectorAll('select')).filter(isActiveSelect)
              if (containerSelects.length !== 1) continue
              const otherTextInputs = Array.from(
                cur.querySelectorAll(
                  'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea'
                )
              ).filter((inp) => {
                const cs = window.getComputedStyle(inp)
                const cr = inp.getBoundingClientRect()
                return cs.display !== 'none' && cs.visibility !== 'hidden' && cr.width > 1 && cr.height > 1
              })
              if (otherTextInputs.length > 0 && depth > 0) continue
              const cand = containerSelects[0]
              const cRect = cand.getBoundingClientRect()
              const overlapsOrClose =
                cand.matches('select.select2-hidden-accessible') ||
                (cRect.width > 1 &&
                  cRect.height > 1 &&
                  Math.abs(cRect.top - elRect.top) <= Math.max(48, elRect.height + 24) &&
                  Math.abs(cRect.left - elRect.left) <= Math.max(120, elRect.width + 60))
              if (overlapsOrClose) {
                cand.setAttribute('data-agent-select-target', token)
                return { found: true, isDirect: false, token }
              }
            }
            return { found: false, isDirect: false, token: '' }
          }, selectToken)
          .catch(() => ({ found: false, isDirect: false, token: '' }))

        let selectScope: Page | FrameLocator = page
        if (elInfo?.framePath?.length) {
          for (const frameSel of elInfo.framePath) {
            selectScope = selectScope.frameLocator(frameSel)
          }
        }
        const nativeSelectLoc: Locator =
          nativeSelectProbe.found && !nativeSelectProbe.isDirect && nativeSelectProbe.token
            ? selectScope.locator(`select[data-agent-select-target="${nativeSelectProbe.token}"]`).first()
            : loc
        const isNativeSelect = nativeSelectProbe.found

        let selected = false
        let selectFailure: { error: string; summary: string } | null = null
        let selectedText = opt

        try {
          if (isNativeSelect) {
            const nativeOptions = await nativeSelectLoc
              .evaluate((el) => {
                const sel = el as HTMLSelectElement
                return Array.from(sel.options || [])
                  .map((o, index) => ({
                    index,
                    text: (o.text || '').replace(/\s+/g, ' ').trim(),
                    value: (o.value || '').trim(),
                    disabled: o.disabled,
                  }))
                  .filter((o) => !o.disabled)
              })
              .catch(() => [] as Array<{ index: number; text: string; value: string }>)

            const matchRes = matchOptionTiered(nativeOptions, opt)
            if (matchRes.kind === 'ambiguous') {
              const candList = matchRes.matches
                .slice(0, 8)
                .map((m) => `"${m.text}"`)
                .join(', ')
              return {
                stale: false,
                error: `Ambiguous option "${opt}" in "${label}" — multiple matches: [${candList}]. Pick an exact option.`,
                summary: `Ambiguous option "${opt}" in "${label}"`,
              }
            }
            if (matchRes.kind === 'match') {
              const targetOpt = matchRes.item
              selectedText = targetOpt.text || opt
              await emitPointerFeedback(
                page,
                nativeSelectProbe.isDirect ? nativeSelectLoc : loc,
                'select',
                pointerLabel,
                actOpts?.onPointer,
                actOpts?.onFrame
              )

              const readNativeSelection = async () =>
                nativeSelectLoc
                  .evaluate((el) => {
                    const sel = el as HTMLSelectElement
                    const curOpt = sel.options?.[sel.selectedIndex]
                    return {
                      index: sel.selectedIndex,
                      value: (sel.value || '').trim(),
                      text: (curOpt?.text || '').replace(/\s+/g, ' ').trim(),
                    }
                  })
                  .catch(() => ({ index: -1, value: '', text: '' }))

              const matchesTargetSelection = (cur: { index: number; value: string; text: string }) =>
                cur.index === targetOpt.index ||
                (Boolean(targetOpt.value) && normOptStr(cur.value) === normOptStr(targetOpt.value)) ||
                (Boolean(targetOpt.text) && normOptStr(cur.text) === normOptStr(targetOpt.text))

              let sawOcclusionErr = false
              let attemptOk = false
              try {
                await nativeSelectLoc.selectOption({ index: targetOpt.index }, { timeout: 4000 })
                attemptOk = true
              } catch (firstErr: any) {
                const errMsg = String(firstErr?.message || firstErr)
                if (/intercepts pointer events|not visible|timeout|obscured|actionability/i.test(errMsg)) {
                  sawOcclusionErr = true
                }
                try {
                  await nativeSelectLoc.selectOption(
                    { index: targetOpt.index },
                    { force: true, timeout: 4000 }
                  )
                  attemptOk = true
                } catch (forceErr: any) {
                  const forceMsg = String(forceErr?.message || forceErr)
                  if (/intercepts pointer events|not visible|timeout|obscured/i.test(forceMsg)) {
                    sawOcclusionErr = true
                  }
                  attemptOk = false
                }
              }

              await page.waitForTimeout(100).catch(() => {})
              let postSel = await readNativeSelection()

              if (!attemptOk || !matchesTargetSelection(postSel)) {
                await nativeSelectLoc
                  .evaluate((el, idx) => {
                    const sel = el as HTMLSelectElement
                    if (!sel || !sel.options || idx < 0 || idx >= sel.options.length) return false
                    const targetVal = sel.options[idx].value
                    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
                    if (setter) setter.call(sel, targetVal)
                    else sel.value = targetVal
                    sel.selectedIndex = idx
                    sel.dispatchEvent(new Event('input', { bubbles: true }))
                    sel.dispatchEvent(new Event('change', { bubbles: true }))
                    try {
                      const jq = (window as any).jQuery || (window as any).$
                      if (jq && typeof jq === 'function') {
                        jq(sel).trigger('change')
                      }
                    } catch {
                      // ignore non-jQuery pages
                    }
                    return true
                  }, targetOpt.index)
                  .catch(() => false)
                await page.waitForTimeout(120).catch(() => {})
                postSel = await readNativeSelection()
              }

              if (matchesTargetSelection(postSel)) {
                selected = true
                selectedText = postSel.text || targetOpt.text || opt
              } else {
                selectFailure = {
                  error: sawOcclusionErr
                    ? `Could not select "${targetOpt.text}" in "${label}" (element occluded; selection remained "${postSel.text || postSel.value || '(unchanged)'}")`
                    : `Selected "${targetOpt.text}" in "${label}" but selection remained "${postSel.text || postSel.value || '(unchanged)'}"`,
                  summary: `Selection "${targetOpt.text}" did not stick in "${label}"`,
                }
              }
            }
          } else {
            const readComboboxDisplay = async () =>
              loc
                .evaluate((el) => {
                  const target =
                    (el.matches('input, textarea')
                      ? el
                      : el.closest('[role="combobox"]') || el) as HTMLElement
                  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
                    return (target.value || '').replace(/\s+/g, ' ').trim()
                  }
                  const innerInput = target.querySelector('input, textarea') as HTMLInputElement | null
                  if (innerInput && innerInput.value) {
                    return innerInput.value.replace(/\s+/g, ' ').trim()
                  }
                  return (target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim()
                })
                .catch(() => '')

            const collectVisiblePopupOptions = async () =>
              loc
                .evaluate((triggerEl) => {
                  for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
                    prev.removeAttribute('data-agent-opt-idx')
                  }
                  const isVis = (n: Element | null): n is HTMLElement => {
                    if (!n) return false
                    const s = window.getComputedStyle(n)
                    if (
                      s.display === 'none' ||
                      s.visibility === 'hidden' ||
                      parseFloat(s.opacity || '1') <= 0.05
                    ) {
                      return false
                    }
                    const r = n.getBoundingClientRect()
                    return r.width > 1 && r.height > 1
                  }
                  const active = document.activeElement
                  const combo = triggerEl.closest('[role="combobox"]') || triggerEl
                  const refIds = new Set<string>()
                  for (const node of [triggerEl, combo, active]) {
                    if (!node) continue
                    for (const attr of ['aria-controls', 'aria-owns']) {
                      const raw = node.getAttribute(attr) || ''
                      for (const part of raw.split(/\s+/)) {
                        if (part.trim()) refIds.add(part.trim())
                      }
                    }
                  }
                  const scopedContainers: Element[] = []
                  for (const id of refIds) {
                    const found = document.getElementById(id)
                    if (found && isVis(found)) scopedContainers.push(found)
                  }
                  if (scopedContainers.length === 0) {
                    const fallbackPopupSel =
                      '[role="listbox"], [role="menu"], .select2-results__options, .ant-select-dropdown:not(.ant-select-dropdown-hidden), [data-radix-popper-content-wrapper], .MuiPopover-root, .MuiAutocomplete-popper, [cmdk-list]'
                    for (const pop of Array.from(document.querySelectorAll(fallbackPopupSel))) {
                      if (isVis(pop)) scopedContainers.push(pop)
                    }
                  }

                  const optItemSel =
                    '[role="option"], [role="menuitem"], .select2-results__option, .ant-select-item-option, [data-radix-collection-item], .MuiMenuItem-root, li[data-value], [cmdk-item], [data-option-index], .rc-virtual-list-holder [role="option"]'
                  const candidateSet = new Set<Element>()
                  if (scopedContainers.length > 0) {
                    for (const root of scopedContainers) {
                      const items = Array.from(root.querySelectorAll(optItemSel))
                      if (items.length > 0) {
                        for (const it of items) candidateSet.add(it)
                      } else if (root.getAttribute('role') === 'listbox') {
                        for (const child of Array.from(root.children)) candidateSet.add(child)
                      }
                    }
                  }
                  if (candidateSet.size === 0) {
                    for (const it of Array.from(document.querySelectorAll(optItemSel))) {
                      candidateSet.add(it)
                    }
                  }

                  const results: Array<{ idx: number; text: string; value?: string }> = []
                  let idx = 0
                  for (const node of candidateSet) {
                    if (!isVis(node)) continue
                    if (
                      node.getAttribute('aria-disabled') === 'true' ||
                      (node as HTMLButtonElement).disabled
                    ) {
                      continue
                    }
                    const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()
                    if (!text) continue
                    const curIdx = idx++
                    node.setAttribute('data-agent-opt-idx', String(curIdx))
                    const val = node.getAttribute('data-value') || undefined
                    results.push({ idx: curIdx, text, ...(val ? { value: val } : {}) })
                  }
                  return results
                })
                .catch(() => [] as Array<{ idx: number; text: string; value?: string }>)

            const preDisplayVal = await readComboboxDisplay()
            await emitPointerFeedback(page, loc, 'select', pointerLabel, actOpts?.onPointer, actOpts?.onFrame)
            await loc.click({ timeout: 4000 }).catch(() => {})
            await page.waitForTimeout(250)

            const focusedIsInput = await page
              .evaluate(() => {
                const a = document.activeElement
                return Boolean(a && (a.tagName === 'INPUT' || a.getAttribute('role') === 'combobox'))
              })
              .catch(() => false)

            let popupOptions = await collectVisiblePopupOptions()
            let matchRes = matchOptionTiered(popupOptions, opt)

            if (matchRes.kind === 'none' && focusedIsInput) {
              await page.keyboard.type(opt, { delay: 25 }).catch(() => {})
              const pollDeadline = Date.now() + 1500
              while (Date.now() < pollDeadline) {
                await page.waitForTimeout(150).catch(() => {})
                popupOptions = await collectVisiblePopupOptions()
                matchRes = matchOptionTiered(popupOptions, opt)
                if (matchRes.kind !== 'none') break
              }
            }

            if (matchRes.kind === 'ambiguous') {
              await page
                .evaluate(() => {
                  for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
                    prev.removeAttribute('data-agent-opt-idx')
                  }
                })
                .catch(() => {})
              await page.keyboard.press('Escape').catch(() => {})
              const candList = matchRes.matches
                .slice(0, 8)
                .map((m) => `"${m.text}"`)
                .join(', ')
              return {
                stale: false,
                error: `Ambiguous option "${opt}" in "${label}" — multiple matches: [${candList}]. Pick an exact option.`,
                summary: `Ambiguous option "${opt}" in "${label}"`,
              }
            }

            if (matchRes.kind === 'match') {
              const targetOpt = matchRes.item
              selectedText = targetOpt.text
              const optLoc = page.locator(`[data-agent-opt-idx="${targetOpt.idx}"]`).first()
              if ((await optLoc.count().catch(() => 0)) > 0) {
                await optLoc.click({ timeout: 4000 })
                await page.waitForTimeout(180).catch(() => {})
                const postDisplayVal = await readComboboxDisplay()
                const optionSelectedAttr = await page
                  .evaluate((idx) => {
                    const node = document.querySelector(`[data-agent-opt-idx="${idx}"]`)
                    const ariaSel = node?.getAttribute('aria-selected') === 'true'
                    for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
                      prev.removeAttribute('data-agent-opt-idx')
                    }
                    return ariaSel
                  }, targetOpt.idx)
                  .catch(() => false)

                const changedDisplay =
                  normOptStr(postDisplayVal) !== normOptStr(preDisplayVal) ||
                  normOptStr(postDisplayVal) === normOptStr(targetOpt.text) ||
                  normOptStr(postDisplayVal).includes(normOptStr(targetOpt.text))
                if (!changedDisplay && !optionSelectedAttr) {
                  selectFailure = {
                    error: `Clicked option "${targetOpt.text}" in "${label}" but displayed value did not change (remained "${postDisplayVal || '(empty)'}")`,
                    summary: `Selection "${targetOpt.text}" did not stick in "${label}"`,
                  }
                } else {
                  selected = true
                }
              }
            }

            await page
              .evaluate(() => {
                for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
                  prev.removeAttribute('data-agent-opt-idx')
                }
              })
              .catch(() => {})

            if (!selected && !selectFailure && popupOptions.length > 0) {
              const avail = popupOptions
                .slice(0, 20)
                .map((o) => o.text)
                .join(', ')
              selectFailure = {
                error: `Option "${opt}" not found in "${label}". Available options: [${avail}]. Pick an EXACT option from this list.`,
                summary: `Could not select "${opt}" in "${label}"`,
              }
            }
          }

          if (selectFailure) {
            return {
              stale: false,
              error: selectFailure.error,
              summary: selectFailure.summary,
            }
          }

          if (!selected) {
            const availableOpts = isNativeSelect
              ? await nativeSelectLoc
                  .evaluate((el, query) => {
                    const sel = el as HTMLSelectElement
                    const q = String(query || '').trim().toLowerCase()
                    const all = Array.from(sel.options || [])
                      .map((o) => (o.text || o.value || '').replace(/\s+/g, ' ').trim())
                      .filter((t) => t && !/^(select|choose|--)/i.test(t))
                    const prefix = q.slice(0, 2)
                    const matching = prefix ? all.filter((t) => t.toLowerCase().startsWith(prefix)) : []
                    const merged = Array.from(new Set([...matching, ...all]))
                    return merged.slice(0, 20)
                  }, opt)
                  .catch(() => [] as string[])
              : []
            const availHint = availableOpts.length
              ? `. Available options: [${availableOpts.join(', ')}]. Pick an EXACT option from this list.`
              : ''
            return {
              stale: false,
              error: `Option "${opt}" not found in "${label}"${availHint}`,
              summary: `Could not select "${opt}" in "${label}"`,
            }
          }
          await waitForCascadingOrProgressiveChange(page, preSnap, 1800)
          return {
            stale: false,
            locator: captured,
            framePath: elInfo?.framePath,
            alreadySettled: true,
            summary: `Selected "${selectedText}" in "${label}"`,
          }
        } finally {
          if (nativeSelectProbe.token) {
            await nativeSelectLoc
              .evaluate((el) => el.removeAttribute('data-agent-select-target'))
              .catch(() => {})
          }
        }
      }

      // fill
      let rawVal = action.valueRef ? vault.resolve(`{{${action.valueRef}}}`) : (action.value ?? '')
      const inputMeta = await loc
        .evaluate((el) => ({
          readOnly: Boolean((el as HTMLInputElement).readOnly),
          inputType: ((el as HTMLInputElement).type || '').toLowerCase(),
          isContentEditable: Boolean((el as HTMLElement).isContentEditable),
        }))
        .catch(() => ({ readOnly: false, inputType: '', isContentEditable: false }))

      await emitPointerFeedback(page, loc, 'fill', pointerLabel, actOpts?.onPointer, actOpts?.onFrame)

      if (elInfo?.widget === 'otp_group') {
        const otpChars = rawVal.trim().split('')
        const filledOtp = await loc
          .evaluate((firstEl, chars) => {
            const isVis = (n: Element) => {
              const s = window.getComputedStyle(n)
              const r = n.getBoundingClientRect()
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
            }
            const isOtpBox = (n: Element) => {
              if (n.tagName.toLowerCase() !== 'input' || !isVis(n)) return false
              const t = (n.getAttribute('type') || 'text').toLowerCase()
              return ['text', 'tel', 'number', 'password', ''].includes(t) && n.getAttribute('maxlength') === '1'
            }
            const containers = [firstEl.parentElement, firstEl.parentElement?.parentElement].filter(
              (c): c is HTMLElement => Boolean(c && c !== document.body && c !== document.documentElement)
            )
            let boxes: HTMLInputElement[] = []
            for (const c of containers) {
              const allVisInputs = Array.from(c.querySelectorAll('input:not([type="hidden"])')).filter(isVis)
              const idxInCont = allVisInputs.indexOf(firstEl)
              if (idxInCont === -1) continue
              let start = idxInCont
              while (start > 0 && isOtpBox(allVisInputs[start - 1])) start--
              let end = idxInCont
              while (end + 1 < allVisInputs.length && isOtpBox(allVisInputs[end + 1])) end++
              const run = allVisInputs.slice(start, end + 1) as HTMLInputElement[]
              if (run.length >= 4 && run.length <= 8) {
                boxes = run
                break
              }
            }
            if (boxes.length === 0) return false
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
            for (let i = 0; i < boxes.length && i < chars.length; i++) {
              const box = boxes[i]
              box.click()
              box.focus()
              if (setter) setter.call(box, chars[i])
              else box.value = chars[i]
              box.dispatchEvent(new Event('input', { bubbles: true }))
              box.dispatchEvent(new Event('change', { bubbles: true }))
            }
            return true
          }, otpChars)
          .catch(() => false)
        if (filledOtp) {
          await page.waitForTimeout(150).catch(() => {})
          return {
            stale: false,
            locator: captured,
            framePath: elInfo?.framePath,
            summary: `Filled OTP "${label}" (${action.valueRef ? '[secret]' : `${rawVal.trim().length} digits`})`,
          }
        }
      }

      if (inputMeta.inputType === 'number' && !/^-?\d+(\.\d+)?$/.test(rawVal.trim())) {
        const digits = rawVal.replace(/[^0-9.-]/g, '')
        rawVal = /^-?\d+(\.\d+)?$/.test(digits) ? digits : '9901'
      }
      if (inputMeta.inputType === 'date') {
        rawVal = normalizeDateInput(rawVal)
      }

      let revealedNewFields = false
      const waitForBlurLoader = async () => {
        if (await hasVisibleLoader(page)) {
          const deadline = Date.now() + 6_000
          while (Date.now() < deadline && (await hasVisibleLoader(page))) {
            await page.waitForTimeout(250).catch(() => {})
          }
        }
      }
      if (inputMeta.isContentEditable) {
        await loc.click({ timeout: 4000 })
        await page.keyboard.press('ControlOrMeta+A').catch(() => {})
        await page.keyboard.press('Backspace').catch(() => {})
        await page.keyboard.type(rawVal, { delay: 10 })
        await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
        await waitForBlurLoader()
      } else if (inputMeta.readOnly) {
        await loc.evaluate((el, v) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
          if (setter) setter.call(el, v)
          else (el as HTMLInputElement).value = v
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }, rawVal)
        await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
        await waitForBlurLoader()
      } else {
        const shouldCheckProgressiveReveal =
          obs.pageType === 'form_progressive' ||
          obs.forms.every((f) => !f.submitId) ||
          (obs.dialogs.length > 0 && obs.elements.filter((e) => e.role === 'textbox').length <= 3)
        const countVisibleControls = () =>
          page
            .evaluate(() =>
              Array.from(
                document.querySelectorAll(
                  'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]), select, textarea'
                )
              ).filter(
                (el) => {
                  const s = getComputedStyle(el)
                  const r = el.getBoundingClientRect()
                  return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
                }
              ).length
            )
            .catch(() => 0)
        const preVisCount = shouldCheckProgressiveReveal ? await countVisibleControls() : 0
        await loc.click({ timeout: 3000 }).catch(() => {})
        await loc.focus().catch(() => {})
        await loc.fill(rawVal, { timeout: 6000 })
        await loc
          .evaluate((el) => {
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
            el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          })
          .catch(() => {})
        if (shouldCheckProgressiveReveal) {
          await page.waitForTimeout(180)
          await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
          await waitForBlurLoader()
          const postVisCount = await countVisibleControls()
          if (postVisCount > preVisCount) {
            revealedNewFields = true
            await waitForAnimationsSettled(page, 600)
          }
        } else {
          await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
          await waitForBlurLoader()
        }
      }
      const isSensitiveField =
        Boolean(action.valueRef) ||
        action.valueRef === 'secret:otp.code' ||
        action.valueRef === 'secret:reg.password' ||
        elInfo?.widget === 'password' ||
        inputMeta.inputType === 'password'
      const displayVal = isSensitiveField
        ? '[secret]'
        : (() => {
            const scrubbed = vault.scrub(rawVal)
            return rawVal.length > 60
              ? `${scrubbed.slice(0, 60)}… [${rawVal.length} chars]`
              : scrubbed.slice(0, 60)
          })()
      return {
        stale: false,
        locator: captured,
        framePath: elInfo?.framePath,
        ...(revealedNewFields ? { revealedNewFields: true, alreadySettled: true } : {}),
        summary: `Filled "${label}" ("${displayVal}")`,
      }
    }
  }
}
