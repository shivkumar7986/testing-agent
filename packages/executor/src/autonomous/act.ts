import { deflateSync } from 'node:zlib'
import type { FrameLocator, Locator, Page } from 'playwright'
import type { AgentAction, RecordedLocator } from '@testing-agent/shared'
import { resolveTargetUrl, type SecretVault } from '../index'
import { runFormStandardChecks, type StandardCheckResult } from '../standardsRunner'
import type { Observation, ObservedElement } from './observe'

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
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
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
  summary: string
}

async function resolveHandle(
  page: Page,
  agentId: string,
  framePath?: string[]
): Promise<Locator | null> {
  let scope: Page | FrameLocator = page
  if (framePath && framePath.length > 0) {
    for (const sel of framePath) {
      scope = scope.frameLocator(sel)
    }
  }
  const loc = scope.locator(`[data-agent-id="${agentId}"]`)
  const count = await loc.count().catch(() => 0)
  return count === 1 ? loc.first() : null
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

const FINAL_SUBMIT_LABEL_RE =
  /\b(register|submit|confirm|create|finish|complete|sign\s*up|save(?:\s+(?:profile|account|changes|user|and\s+continue))?)\b/i

function isFinalSubmitLabel(label: string): boolean {
  return FINAL_SUBMIT_LABEL_RE.test(label) && !/\b(add image|crop|close|cancel|preview)\b/i.test(label)
}

async function waitForDomQuiet(page: Page, maxMs = 2500) {
  await page.waitForLoadState('domcontentloaded', { timeout: maxMs }).catch(() => {})
  await page.waitForTimeout(300)
}

async function hasVisibleLoader(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      // Require token boundaries so substrings like "uploader" or "downloader" never match "loader"
      const tokenLoaderRe = /(^|[-_\s])(pre-?loader|page-?loader|loading|spinner)([-_\s]|$)/i
      const ignoreRe = /(upload|download|lazy|crop|avatar|carousel|slider)/i
      const candidates = Array.from(
        document.querySelectorAll(
          '[aria-busy="true"], [role="progressbar"], .spinner-border, .spinner-grow, .preloader, [class*="loading" i], [id*="loading" i], [class*="spinner" i], [id*="spinner" i], [class*="loader" i], [id*="loader" i]'
        )
      )
      const loaderVisible = candidates.some((el) => {
        const tag = el.tagName.toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'link' || tag === 'input' || tag === 'label') {
          return false
        }
        if (el.closest('[hidden], .d-none, .hidden')) return false
        // Ignore outer wrapper containers that hold interactive form inputs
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
          tokenLoaderRe.test(meta)
        if (!matchesLoaderToken) return false

        const s = window.getComputedStyle(el)
        if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
          return false
        }
        const r = el.getBoundingClientRect()
        return r.width >= 16 && r.height >= 16 && r.top < window.innerHeight && r.bottom > 0
      })
      if (loaderVisible) return true
      const bodyText = (document.body?.innerText || '').slice(0, 2000)
      return /\b(please wait|loading\s*\.{2,}|submitting\s*\.{2,}|registering\s*\.{2,}|processing\s*\.{2,}|saving\s*\.{2,})\b/i.test(
        bodyText
      )
    })
    .catch(() => false)
}

async function waitForPostSubmitSettled(
  page: Page
): Promise<{ sawLoader: boolean; stillLoading: boolean; waitedMs: number }> {
  const startedAt = Date.now()
  await page.waitForTimeout(450).catch(() => {})
  await page.waitForLoadState('domcontentloaded', { timeout: 2500 }).catch(() => {})
  let sawLoader = await hasVisibleLoader(page)

  await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {})
  if (!sawLoader) {
    sawLoader = await hasVisibleLoader(page)
  }

  // Always poll up to 10s whenever a real loader is active so stillLoading never fires prematurely
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const busy = await hasVisibleLoader(page)
    if (busy) sawLoader = true
    else break
    await page.waitForTimeout(350).catch(() => {})
  }

  if (sawLoader) {
    await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {})
    await page.waitForTimeout(300).catch(() => {})
    const postDeadline = Date.now() + 3000
    while (Date.now() < postDeadline) {
      if (!(await hasVisibleLoader(page))) break
      await page.waitForTimeout(300).catch(() => {})
    }
  }

  const stillLoading = await hasVisibleLoader(page)
  const waitedMs = Date.now() - startedAt
  return { sawLoader: sawLoader || stillLoading, stillLoading, waitedMs }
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
      await waitForDomQuiet(page)
      return { stale: false, summary: 'Navigated back' }

    case 'navigate': {
      const targetUrl = resolveTargetUrl(action.path, baseUrl)
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 })
      await waitForDomQuiet(page)
      return { stale: false, summary: `Opened ${action.path}` }
    }

    case 'scroll': {
      const vh = await page.evaluate(() => window.innerHeight || 800).catch(() => 800)
      const stepY = Math.max(700, Math.round(vh * 0.85))
      const dy = action.direction === 'down' ? stepY : -stepY
      if (action.agentId) {
        const elInfo = obs.elements.find((e) => e.id === action.agentId)
        const loc = await resolveHandle(page, action.agentId, elInfo?.framePath)
        if (loc) await loc.evaluate((el, y) => el.scrollBy(0, y), dy).catch(() => {})
      } else {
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
        const loc = await resolveHandle(page, action.agentId, elInfo?.framePath)
        if (!loc) return { stale: true, summary: `Stale handle ${action.agentId}` }
        const captured = await captureRobustLocator(loc, elInfo)
        await loc.press(action.key)
        await waitForDomQuiet(page)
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
      await waitForDomQuiet(page)
      return { stale: false, summary: `Pressed ${action.key}` }
    }

    case 'click':
    case 'hover':
    case 'fill':
    case 'select':
    case 'check':
    case 'upload': {
      const elInfo = obs.elements.find((e) => e.id === action.agentId)
      const loc = await resolveHandle(page, action.agentId, elInfo?.framePath)
      if (!loc) return { stale: true, summary: `Stale handle ${action.agentId}` }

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
            error: `Button "${label}" is DISABLED — inspect the page for empty required fields, dependent dropdowns (State/City), unselected chips/pills (Preferred Work Location / Skills), or Experience before clicking it.`,
            summary: `Click "${label}" skipped (disabled)`,
          }
        }
        let clicked = false
        try {
          await loc.click({ timeout: 6000 })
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
            return {
              stale: false,
              error: obs.dialogs.length > 0
                ? `Click on "${label}" was blocked by an open modal (${obs.dialogs[0]?.title || 'Dialog'}). Click its modal action ("Add Image" / close button) or press Escape first.`
                : `Click on "${label}" timed out or was blocked (check if required fields are empty or an overlay is covering the page).`,
              summary: `Click "${label}" blocked`,
            }
          }
          if (!clicked) throw clickErr
        }
        await waitForDomQuiet(page)
        if (obs.dialogs.length > 0 || /add image|crop|save image|apply|close/i.test(label)) {
          await page
            .waitForFunction(
              () => {
                const dialogs = Array.from(
                  document.querySelectorAll(
                    '[role="dialog"], dialog[open], .jconfirm.jconfirm-open, .modal.show, .modal.in, .modal'
                  )
                )
                return !dialogs.some((el) => {
                  const s = window.getComputedStyle(el)
                  const r = el.getBoundingClientRect()
                  return (
                    s.display !== 'none' &&
                    s.visibility !== 'hidden' &&
                    s.opacity !== '0' &&
                    r.width > 50 &&
                    r.height > 50
                  )
                })
              },
              undefined,
              { timeout: 5000 }
            )
            .catch(() => {})
          await page.waitForTimeout(250).catch(() => {})
        }
        const isSubmission = isFinalSubmitLabel(label)
        if (isSubmission) {
          const settled = await waitForPostSubmitSettled(page)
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
        if (tagInfo.tag === 'input' && tagInfo.type === 'file') {
          await loc.setInputFiles(payload, { timeout: 6000 })
        } else {
          const chooserPromise = page.waitForEvent('filechooser', { timeout: 2500 }).catch(() => null)
          await loc.click({ timeout: 4000 }).catch(() => {})
          const chooser = await chooserPromise
          if (chooser) {
            await chooser.setFiles(payload)
          } else {
            const visibleInput = page.locator('input[type="file"]:visible').first()
            const targetInput = (await visibleInput.count()) > 0
              ? visibleInput
              : page.locator('input[type="file"]').first()
            await targetInput.setInputFiles(payload, { timeout: 5000 })
          }
        }
        await waitForDomQuiet(page)
        await page.waitForTimeout(600).catch(() => {})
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
        const preToggle = await loc
          .evaluate((el) => {
            const tag = el.tagName.toLowerCase()
            if (tag === 'input') {
              const t = ((el as HTMLInputElement).type || '').toLowerCase()
              if (t === 'checkbox' || t === 'radio') return (el as HTMLInputElement).checked
            }
            if (tag === 'label') {
              const forId = el.getAttribute('for') || ''
              const linked = (
                (forId ? document.getElementById(forId) : null) ||
                el.querySelector('input[type="checkbox"], input[type="radio"]')
              ) as HTMLInputElement | null
              if (linked) return linked.checked
              const cls = typeof el.className === 'string' ? el.className : ''
              if (/(^|\s)(active|selected|checked|is-active|is-selected|is-checked)(\s|$)/i.test(cls)) {
                return true
              }
            }
            return null
          })
          .catch(() => null)
        if (preToggle !== null && preToggle === action.checked) {
          return {
            stale: false,
            locator: captured,
            framePath: elInfo?.framePath,
            summary: `${action.checked ? 'Checked' : 'Unchecked'} "${label}"`,
          }
        }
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
            await loc.click({ timeout: 3500 }).catch(() => loc.click({ force: true, timeout: 3500 }))
          }
        }
        await waitForDomQuiet(page, 1000)
        return {
          stale: false,
          locator: captured,
          framePath: elInfo?.framePath,
          summary: `${action.checked ? 'Checked' : 'Unchecked'} "${label}"`,
        }
      }
      if (action.type === 'select') {
        const opt = action.option
        const selected = await loc
          .selectOption({ label: opt }, { timeout: 4000 })
          .then(() => true)
          .catch(() =>
            loc
              .selectOption(opt, { timeout: 3000 })
              .then(() => true)
              .catch(async () => {
                // Fuzzy match & force-select in case custom dropdown (Select2/Chosen) hides native <select>
                return loc.evaluate((el, target) => {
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
              })
          )
        if (!selected) {
          return {
            stale: false,
            error: `Option "${opt}" not found in "${label}"`,
            summary: `Could not select "${opt}" in "${label}"`,
          }
        }
        await waitForDomQuiet(page, 1200)
        return {
          stale: false,
          locator: captured,
          framePath: elInfo?.framePath,
          summary: `Selected "${opt}" in "${label}"`,
        }
      }
      // fill
      let rawVal = action.valueRef
        ? vault.resolve(`{{${action.valueRef}}}`)
        : action.value ?? ''
      const inputMeta = await loc
        .evaluate((el) => ({
          readOnly: Boolean((el as HTMLInputElement).readOnly),
          inputType: ((el as HTMLInputElement).type || '').toLowerCase(),
        }))
        .catch(() => ({ readOnly: false, inputType: '' }))
      if (inputMeta.inputType === 'number' && !/^-?\d+(\.\d+)?$/.test(rawVal.trim())) {
        const digits = rawVal.replace(/[^0-9.-]/g, '')
        rawVal = /^-?\d+(\.\d+)?$/.test(digits) ? digits : '9901'
      }
      if (inputMeta.readOnly) {
        await loc.evaluate((el, v) => {
          const inp = el as HTMLInputElement
          inp.value = v
          inp.dispatchEvent(new Event('input', { bubbles: true }))
          inp.dispatchEvent(new Event('change', { bubbles: true }))
        }, rawVal)
      } else {
        await loc.fill(rawVal, { timeout: 6000 })
        await loc
          .evaluate((el) => {
            el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          })
          .catch(() => {})
      }
      await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
      const displayVal = action.valueRef ? '[secret]' : rawVal.slice(0, 60)
      return {
        stale: false,
        locator: captured,
        framePath: elInfo?.framePath,
        summary: `Filled "${label}" ("${displayVal}")`,
      }
    }
  }
}

