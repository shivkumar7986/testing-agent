import { deflateSync } from 'node:zlib'
import type { FrameLocator, Locator, Page } from 'playwright'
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

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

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

const DEMO_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 200 200]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000056 00000 n \n0000000112 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n182\n%%EOF\n',
  'ascii'
)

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
  summary: string
}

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

interface ClickSubmitMeta {
  isNativeSubmit: boolean
  inForm: boolean
  formFieldCount: number
  inCropOrAlertDialog: boolean
}

const FINAL_SUBMIT_EXPLICIT_RE =
  /\b(register|submit(?:\s+application)?|send\s+application|create\s+(?:account|user|profile)|finish|complete\s+(?:registration|application|order)|place\s+order|checkout|save\s+(?:profile|account|changes|user|form|application))\b/i

const NON_FINAL_ACTION_RE =
  /\b(add\s*image|crop|close|cancel|dismiss|preview|next|continue|back|previous|sign\s*up|apply\s*now|ok|confirm\s*crop|reset|clear)\b/i

const SEARCH_ACTION_RE = /\b(search|filter|find|go)\b/i

const MODAL_CLOSE_LABEL_RE =
  /\b(close|cancel|dismiss|add\s*image|crop|save\s*image|apply\s*(?:crop|filter|changes)|done)\b|×|✕/i

function isFinalSubmitClick(label: string, meta: ClickSubmitMeta): boolean {
  if (meta.inCropOrAlertDialog) return false
  if (SEARCH_ACTION_RE.test(label) || NON_FINAL_ACTION_RE.test(label)) return false
  if (meta.isNativeSubmit && meta.formFieldCount >= 1) return true
  return FINAL_SUBMIT_EXPLICIT_RE.test(label)
}

async function waitForElementStable(loc: Locator, maxMs = 800): Promise<void> {
  const deadline = Date.now() + maxMs
  let prev = ''
  while (Date.now() < deadline) {
    const box = await loc.boundingBox().catch(() => null)
    if (!box) return
    const key = `${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.width)},${Math.round(box.height)}`
    if (key === prev) return
    prev = key
    await new Promise((r) => setTimeout(r, 90))
  }
}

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

async function waitForPostSubmitSettled(
  page: Page,
  watch?: { navPromise?: Promise<void>; hasNavigated: () => boolean }
): Promise<{ sawLoader: boolean; stillLoading: boolean; waitedMs: number }> {
  const startedAt = Date.now()
  await page.waitForTimeout(550).catch(() => {})
  let sawLoader = await hasVisibleLoader(page)

  if (!sawLoader && !watch?.hasNavigated()) {
    const capDeadline = Date.now() + 12_000
    let stopPoll = false
    let loaderAppeared = false

    const waitLoaderAppear = (async () => {
      while (!stopPoll && Date.now() < capDeadline && !watch?.hasNavigated()) {
        if (await hasVisibleLoader(page)) {
          loaderAppeared = true
          return 'loader'
        }
        await page.waitForTimeout(300).catch(() => {})
      }
      return 'timeout'
    })()

    const waitNetIdle = page
      .waitForLoadState('networkidle', { timeout: 8_000 })
      .then(() => 'networkidle')
      .catch(() => 'networkidle_timeout')

    const races: Array<Promise<string>> = [waitLoaderAppear, waitNetIdle]
    if (watch?.navPromise) {
      races.push(watch.navPromise.then(() => 'nav'))
    }
    await Promise.race(races)
    stopPoll = true

    if (loaderAppeared || (await hasVisibleLoader(page))) {
      sawLoader = true
    }
  }

  if (sawLoader) {
    const loaderDeadline = Date.now() + 15_000
    while (Date.now() < loaderDeadline) {
      const busy = await hasVisibleLoader(page)
      if (!busy) break
      await page.waitForTimeout(350).catch(() => {})
    }
    await page.waitForTimeout(500).catch(() => {})
    await page.waitForLoadState('domcontentloaded', { timeout: 4_000 }).catch(() => {})
    await page.waitForLoadState('networkidle', { timeout: 2_500 }).catch(() => {})
  } else if (watch?.hasNavigated()) {
    await page.waitForLoadState('domcontentloaded', { timeout: 4_000 }).catch(() => {})
    await page.waitForTimeout(500).catch(() => {})
  }

  const stillLoading = await hasVisibleLoader(page)
  return {
    sawLoader: sawLoader || stillLoading || Boolean(watch?.hasNavigated()),
    stillLoading,
    waitedMs: Date.now() - startedAt,
  }
}

function normalizeDateInput(val: string): string {
  const trimmed = val.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  const dmy = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`
  const parsed = new Date(trimmed)
  return !Number.isNaN(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : trimmed
}

export async function act(
  page: Page,
  action: AgentAction,
  obs: Observation,
  baseUrl: string,
  vault: SecretVault,
  onStandardCheck?: (res: StandardCheckResult) => Promise<void> | void
): Promise<ActResult> {
  try {
    return await executeAction(page, action, obs, baseUrl, vault, onStandardCheck)
  } catch (err: any) {
    const msg = String(err?.message || err).split('\n')[0].slice(0, 220)
    return {
      stale: false,
      error: msg,
      summary: `Action ${action.type} failed: ${msg}`,
    }
  }
}

async function executeAction(
  page: Page,
  action: AgentAction,
  obs: Observation,
  baseUrl: string,
  vault: SecretVault,
  onStandardCheck?: (res: StandardCheckResult) => Promise<void> | void
): Promise<ActResult> {
  switch (action.type) {
    case 'finish':
      return { stale: false, summary: action.summary }

    case 'goBack':
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {})
      await waitForActionSettled(page)
      return { stale: false, summary: 'Navigated back' }

    case 'navigate': {
      const targetUrl = resolveTargetUrl(action.path, baseUrl)
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 })
      await waitForActionSettled(page)
      return { stale: false, summary: `Opened ${action.path}` }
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
          const postY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
          if (postY === preY) {
            await page
              .evaluate((y) => window.scrollBy({ top: y, behavior: 'instant' as ScrollBehavior }), dy)
              .catch(() => {})
          }
        }
      }
      await page.waitForTimeout(250)
      return { stale: false, summary: `Scrolled ${action.direction}` }
    }

    case 'standardChecks': {
      const checks = await runFormStandardChecks(page, onStandardCheck, action.formAgentId, false)
      return { stale: false, standardChecks: checks, summary: `Ran ${checks.length} form standard checks` }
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
      return { stale: false, summary: `Pressed ${action.key}` }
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

      await loc.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' })).catch(() => {})
      if (elInfo?.inDialog || obs.dialogs.length > 0) {
        await waitForElementStable(loc, 800)
      }

      const captured = await captureRobustLocator(loc, elInfo)
      const label = elInfo?.name || action.agentId

      if (action.type === 'click') {
        const isDisabled = await loc.isDisabled().catch(() => false)
        const cssDisabled = await loc
          .evaluate((el) => el.classList.contains('disabled') || getComputedStyle(el).pointerEvents === 'none')
          .catch(() => false)
        if (isDisabled || cssDisabled) {
          return {
            stale: false,
            error: `Button "${label}" is DISABLED — fill remaining missing_required fields in FORM_STATUS first.`,
            summary: `Click "${label}" skipped (disabled)`,
          }
        }

        const clickMeta: ClickSubmitMeta = await loc
          .evaluate((el) => {
            const tag = el.tagName.toLowerCase()
            const type = ((el as HTMLInputElement).type || '').toLowerCase()
            const isNativeSubmit =
              (tag === 'button' && (!type || type === 'submit')) || (tag === 'input' && type === 'submit')
            const form = el.closest('form')
            const formFieldCount = form
              ? Array.from(
                  form.querySelectorAll(
                    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="search"]), select, textarea'
                  )
                ).filter((n) => {
                  const s = window.getComputedStyle(n)
                  const r = n.getBoundingClientRect()
                  return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
                }).length
              : 0
            const inCropOrAlertDialog = Boolean(
              el.closest(
                '[role="alertdialog"], .jconfirm, .swal2-container, .croppie-container, .cropper-container, [id*="crop" i]'
              )
            )
            return { isNativeSubmit, inForm: Boolean(form), formFieldCount, inCropOrAlertDialog }
          })
          .catch(() => ({ isNativeSubmit: false, inForm: false, formFieldCount: 0, inCropOrAlertDialog: false }))

        const isSubmission = isFinalSubmitClick(label, clickMeta)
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
        if (isSubmission) {
          page.on('domcontentloaded', onNavEvent)
          page.on('load', onNavEvent)
        }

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
            if (!clicked && /timeout|intercepts pointer events|disabled/i.test(msg)) {
              const interceptor = await diagnoseInterceptor(loc)
              return {
                stale: false,
                error: interceptor
                  ? `Click on "${label}" was intercepted by ${interceptor} — close that overlay or open its parent menu first.`
                  : obs.dialogs.length > 0
                    ? `Click on "${label}" was blocked by open modal (${obs.dialogs[0]?.title || 'Dialog'}).`
                    : `Click on "${label}" timed out or was blocked by an overlay.`,
                summary: `Click "${label}" blocked`,
              }
            }
            if (!clicked) throw clickErr
          }

          if (!isSubmission) {
            await waitForActionSettled(page)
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
            await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {})
            const deadline = Date.now() + 1500
            while (Date.now() < deadline) {
              const btnDisabled = await loc.isDisabled().catch(() => false)
              if (!btnDisabled) break
              await page.waitForTimeout(150)
            }
            await waitForAnimationsSettled(page, 800)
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

          if (isSubmission) {
            const settled = await waitForPostSubmitSettled(page, {
              navPromise,
              hasNavigated: () => sawNavEvent,
            })
            return {
              stale: false,
              locator: captured,
              framePath: elInfo?.framePath,
              isSubmission: true,
              sawLoader: settled.sawLoader,
              stillLoading: settled.stillLoading,
              waitedMs: settled.waitedMs,
              summary: settled.stillLoading
                ? `Clicked "${label}" (loading screen still active after waiting)`
                : settled.sawLoader
                  ? `Clicked "${label}" (loading screen completed)`
                  : `Clicked "${label}"`,
            }
          }
          return { stale: false, locator: captured, framePath: elInfo?.framePath, summary: `Clicked "${label}"` }
        } finally {
          if (isSubmission) {
            page.off('domcontentloaded', onNavEvent)
            page.off('load', onNavEvent)
          }
        }
      }

      if (action.type === 'upload') {
        const isPdf = action.fileKind === 'pdf'
        const payload = isPdf
          ? { name: 'demo-document.pdf', mimeType: 'application/pdf', buffer: DEMO_PDF }
          : { name: 'demo-avatar.png', mimeType: 'image/png', buffer: buildDemoPng(1000, 1000) }
        const tagInfo = await loc
          .evaluate((el) => ({
            tag: el.tagName.toLowerCase(),
            type: ((el as HTMLInputElement).type || '').toLowerCase(),
          }))
          .catch(() => ({ tag: '', type: '' }))

        if (
          tagInfo.tag === 'textarea' ||
          tagInfo.tag === 'select' ||
          (tagInfo.tag === 'input' && tagInfo.type !== 'file')
        ) {
          return {
            stale: false,
            error: `Element "${label}" is a ${tagInfo.tag} (${tagInfo.type || 'text'}) field, not a file upload control. Use upload only on role="file" or [file_trigger] elements.`,
            summary: `Upload skipped — "${label}" is not a file input`,
          }
        }

        if (tagInfo.tag === 'input' && tagInfo.type === 'file') {
          await loc.setInputFiles(payload, { timeout: 6000 })
          await loc
            .evaluate((el) => {
              el.dispatchEvent(new Event('input', { bubbles: true }))
              el.dispatchEvent(new Event('change', { bubbles: true }))
            })
            .catch(() => {})
        } else {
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
          const chooserPromise = page.waitForEvent('filechooser', { timeout: 2500 }).catch(() => null)
          await loc.click({ timeout: 4000 }).catch(() => {})
          const chooser = await chooserPromise
          if (chooser) {
            await chooser.setFiles(payload)
          } else {
            await waitForAnimationsSettled(page, 600)
            const postModalCount = await countVisibleModals()
            if (postModalCount > preModalCount) {
              return {
                stale: false,
                locator: captured,
                framePath: elInfo?.framePath,
                summary: `Opened upload dialog via "${label}"`,
              }
            }

            let uploadedViaFallback = false

            // 1. Direct stamped link from observe.ts (`data-agent-file-ref` -> `data-agent-file-id`)
            const fileRef = await loc.getAttribute('data-agent-file-ref').catch(() => null)
            if (fileRef) {
              const linkedInput = page.locator(`input[type="file"][data-agent-file-id="${fileRef}"]`).first()
              if ((await linkedInput.count().catch(() => 0)) > 0) {
                await linkedInput.setInputFiles(payload, { timeout: 6000 })
                await linkedInput
                  .evaluate((el) => {
                    el.dispatchEvent(new Event('input', { bubbles: true }))
                    el.dispatchEvent(new Event('change', { bubbles: true }))
                  })
                  .catch(() => {})
                uploadedViaFallback = true
              }
            }

            // 2. Fallback: look for a direct <input type="file"> via `for` or enclosing container
            if (!uploadedViaFallback) {
              const containerFileSelector = await loc
                .evaluate((el) => {
                  let inp: HTMLInputElement | null = null
                  const forAttr =
                    el.getAttribute('for') || el.closest('label[for]')?.getAttribute('for') || ''
                  if (forAttr) {
                    const byId = document.getElementById(forAttr)
                    if (byId && byId.tagName.toLowerCase() === 'input' && (byId as HTMLInputElement).type === 'file') {
                      inp = byId as HTMLInputElement
                    } else {
                      inp = document.querySelector(
                        `input[type="file"][name="${CSS.escape(forAttr)}"]`
                      ) as HTMLInputElement | null
                    }
                  }
                  if (!inp) {
                    const container =
                      el.closest(
                        '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .col, .row, section'
                      ) || el.parentElement
                    if (container) {
                      const candidates = Array.from(
                        container.querySelectorAll('input[type="file"]')
                      ) as HTMLInputElement[]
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
                      if (hintKey && candidates.length > 1) {
                        inp =
                          candidates.find(
                            (c) =>
                              c.id.toLowerCase() === hintKey ||
                              c.name.toLowerCase() === hintKey ||
                              c.id.toLowerCase().includes(hintKey) ||
                              c.name.toLowerCase().includes(hintKey)
                          ) || candidates[0]
                      } else {
                        inp = candidates[0] || null
                      }
                    }
                  }
                  if (!inp) return null
                  const token = `ft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
                  inp.setAttribute('data-agent-file-target', token)
                  return `[data-agent-file-target="${token}"]`
                })
                .catch(() => null)

              if (containerFileSelector) {
                const targetInput = page.locator(containerFileSelector).first()
                await targetInput.setInputFiles(payload, { timeout: 5000 })
                await targetInput
                  .evaluate((el) => {
                    el.dispatchEvent(new Event('input', { bubbles: true }))
                    el.dispatchEvent(new Event('change', { bubbles: true }))
                  })
                  .catch(() => {})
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
                      '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .col, .row, section'
                    ) || el.parentElement
                  if (!container) return null
                  const btn = Array.from(
                    container.querySelectorAll(
                      'button, [role="button"], [class*="upload" i], i[class*="upload" i]'
                    )
                  ).find((n) => n !== el && !n.contains(el) && isVisBtn(n))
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
                      summary: `Opened upload dialog via "${label}"`,
                    }
                  }
                }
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

        const isNativeSelect = await loc
          .evaluate((el) => el.tagName.toLowerCase() === 'select')
          .catch(() => false)

        let selected = false
        if (isNativeSelect) {
          selected = await loc
            .selectOption({ label: opt }, { timeout: 4000 })
            .then(() => true)
            .catch(() =>
              loc
                .selectOption(opt, { timeout: 3000 })
                .then(() => true)
                .catch(() =>
                  loc.evaluate((el, target) => {
                    const sel = el as HTMLSelectElement
                    if (!sel || !sel.options) return false
                    const q = String(target).trim().toLowerCase()
                    const idx = Array.from(sel.options).findIndex(
                      (o) =>
                        o.value.trim().toLowerCase() === q ||
                        o.text.trim().toLowerCase() === q ||
                        o.text.trim().toLowerCase().includes(q)
                    )
                    if (idx < 0) return false
                    sel.selectedIndex = idx
                    sel.dispatchEvent(new Event('input', { bubbles: true }))
                    sel.dispatchEvent(new Event('change', { bubbles: true }))
                    return true
                  }, opt)
                )
            )
        } else {
          await loc.click({ timeout: 4000 }).catch(() => {})
          await page.waitForTimeout(250)

          const focusedIsInput = await page
            .evaluate(() => {
              const a = document.activeElement
              return Boolean(a && (a.tagName === 'INPUT' || a.getAttribute('role') === 'combobox'))
            })
            .catch(() => false)

          const optionSelectors =
            '[role="option"]:visible, [role="menuitem"]:visible, .select2-results__option:visible, .ant-select-item-option:visible, [data-radix-collection-item]:visible, .MuiMenuItem-root:visible, li[data-value]:visible'

          let optLoc = page.locator(optionSelectors).filter({ hasText: opt }).first()
          if ((await optLoc.count().catch(() => 0)) === 0 && focusedIsInput) {
            await page.keyboard.type(opt, { delay: 25 }).catch(() => {})
            await page.waitForTimeout(300)
            optLoc = page.locator(optionSelectors).filter({ hasText: opt }).first()
          }
          if ((await optLoc.count().catch(() => 0)) > 0) {
            await optLoc.click({ timeout: 4000 })
            selected = true
          }
        }

        if (!selected) {
          const availableOpts = isNativeSelect
            ? await loc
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
          summary: `Selected "${opt}" in "${label}"`,
        }
      }

      // fill
      let rawVal = action.valueRef ? vault.resolve(`{{${action.valueRef}}}`) : (action.value ?? '')
      const inputMeta = await loc
        .evaluate((el) => ({
          readOnly: Boolean((el as HTMLInputElement).readOnly),
          inputType: ((el as HTMLInputElement).type || '').toLowerCase(),
          isContentEditable: el.getAttribute('contenteditable') === 'true',
        }))
        .catch(() => ({ readOnly: false, inputType: '', isContentEditable: false }))

      if (inputMeta.inputType === 'number' && !/^-?\d+(\.\d+)?$/.test(rawVal.trim())) {
        const digits = rawVal.replace(/[^0-9.-]/g, '')
        rawVal = /^-?\d+(\.\d+)?$/.test(digits) ? digits : '9901'
      }
      if (inputMeta.inputType === 'date') {
        rawVal = normalizeDateInput(rawVal)
      }

      let revealedNewFields = false
      if (inputMeta.isContentEditable) {
        await loc.click({ timeout: 4000 })
        await page.keyboard.press('ControlOrMeta+A').catch(() => {})
        await page.keyboard.press('Backspace').catch(() => {})
        await page.keyboard.type(rawVal, { delay: 10 })
        await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
      } else if (inputMeta.readOnly) {
        await loc.evaluate((el, v) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
          if (setter) setter.call(el, v)
          else (el as HTMLInputElement).value = v
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }, rawVal)
        await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
      } else {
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
        const preVisCount = await countVisibleControls()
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
        await page.waitForTimeout(180)
        await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
        const postVisCount = await countVisibleControls()
        if (postVisCount > preVisCount) {
          revealedNewFields = true
          await waitForAnimationsSettled(page, 600)
        }
      }
      const displayVal = action.valueRef ? '[secret]' : rawVal.slice(0, 60)
      return {
        stale: false,
        locator: captured,
        framePath: elInfo?.framePath,
        ...(revealedNewFields ? { revealedNewFields: true } : {}),
        summary: `Filled "${label}" ("${displayVal}")`,
      }
    }
  }
}
