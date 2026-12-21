// Main entry point and dispatcher translating planned AgentAction commands into resilient Playwright interactions.
// Edit sub-modules in `./act/` for click, upload, form-control, standard-check, or DOM/settlement behavior.
import type { Locator, Page } from 'playwright'
import type { AgentAction } from '@testing-agent/shared'
import { resolveTargetUrl, type SecretVault } from '../index'
import type { StandardCheckResult } from '../standardsRunner'
import {
  EXPLICIT_MODAL_SELECTOR,
  FALLBACK_MODAL_SELECTOR,
  type Observation,
  type ObservedElement,
} from './observe'
import {
  captureRobustLocator,
  normActOrigin,
  resolveHandle,
  scrollIntoUnobstructedView,
  waitForActionSettled,
  waitForBoundedContentWait,
  waitForElementStable,
  waitForNavigationInteractive,
  type ActOptions,
  type ActResult,
} from './act/dom'
import { executeClickAction } from './act/click'
import { executeCheckAction, executeFillAction, executeSelectAction } from './act/forms'
import { runScopedStandardChecks } from './act/standardChecks'
import { executeUploadAction } from './act/upload'

// --- Public Re-Exports ---

export {
  captureRobustLocator,
  extractConfirmationSnapshot,
  inspectClickHitTest,
  type ActOptions,
  type ActPointerPayload,
  type ActResult,
  type GhostOverlayBypassInfo,
  type HitTestClassification,
} from './act/dom'

// --- Helpers ---

const PHONE_FIELD_RE = /\b(phone|mobile|tel(?:ephone)?|contact\s*(?:no|num|number))\b/i
const LOGIN_IDENTIFIER_FIELD_RE = /\b(e-?mail|user\s*name|username|user\s*id|login(?:\s*id)?)\b/i

/** Refuses `fill` on button controls or `input[type=image|submit|button|reset]` and guides the agent to use `click`. */
async function guardButtonTargetFromFill(params: {
  action: Extract<AgentAction, { type: 'fill' }>
  loc: Locator
  elInfo?: ObservedElement
  label: string
}): Promise<ActResult | null> {
  const { action, loc, elInfo, label } = params
  const isObservedButton =
    elInfo?.role === 'button' ||
    elInfo?.role === 'submit' ||
    elInfo?.tag === 'button' ||
    /\btype=(?:image|submit|button|reset)\b/i.test(elInfo?.actionHint || '')

  const isDomButton = isObservedButton
    ? true
    : await loc
        .evaluate((el) => {
          const tag = el.tagName.toLowerCase()
          const type = ((el as HTMLInputElement).type || '').toLowerCase()
          const role = (el.getAttribute('role') || '').toLowerCase()
          return (
            role === 'button' ||
            tag === 'button' ||
            (tag === 'input' && ['image', 'submit', 'button', 'reset'].includes(type))
          )
        })
        .catch(() => false)

  if (!isDomButton) return null

  return {
    stale: false,
    error: `Cannot fill "${label}" because it is a button control — use { "type": "click", "agentId": "${action.agentId}" } instead of fill.`,
    summary: `Refused fill on button "${label}" (use click instead)`,
  }
}

/** Refuses filling non-numeric username/email secrets into phone inputs and guides the agent to use digits. */
async function guardPhoneFieldFromEmailSecret(params: {
  action: Extract<AgentAction, { type: 'fill' }>
  loc: Locator
  elInfo?: ObservedElement
  vault: SecretVault
  label: string
}): Promise<ActResult | null> {
  const { action, loc, elInfo, vault, label } = params
  if (!action.valueRef || !/^secret:[a-zA-Z0-9_.-]+\.username$/i.test(action.valueRef)) {
    return null
  }
  let resolvedVal = ''
  try {
    resolvedVal = vault.resolve(`{{${action.valueRef}}}`).trim()
  } catch {
    return null
  }
  if (!resolvedVal || !/[@a-zA-Z]/.test(resolvedVal)) {
    return null
  }

  const domMeta = await loc
    .evaluate((el) => ({
      type: (el.getAttribute('type') || '').toLowerCase(),
      name: el.getAttribute('name') || '',
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
    }))
    .catch(() => ({ type: '', name: '', placeholder: '', ariaLabel: '' }))

  const metaBlob = [label, elInfo?.name || '', domMeta.name, domMeta.placeholder, domMeta.ariaLabel]
    .filter(Boolean)
    .join(' ')
  const isPhoneTarget =
    (domMeta.type === 'tel' || PHONE_FIELD_RE.test(metaBlob)) &&
    !LOGIN_IDENTIFIER_FIELD_RE.test(metaBlob)
  if (!isPhoneTarget) return null

  return {
    stale: false,
    error: `Refused to fill email secret into phone field "${label}" — use a valid 10-digit numeric phone number like "9876543210"`,
    summary: `Refused to fill email secret into phone field "${label}"`,
  }
}

// --- Main Flow ---

/** Executes a single `AgentAction` against the page, catching unexpected errors and scrubbing secrets. */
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

/** Dispatches an `AgentAction` to its Playwright execution, fallback, and settlement strategy. */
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
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => { })
      await waitForNavigationInteractive(page)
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
      await waitForNavigationInteractive(page)
      const displayPath = action.path.trim() || '/'
      return { stale: false, alreadySettled: true, summary: `Opened ${displayPath}` }
    }

    case 'wait': {
      const waitMs = Math.max(200, Math.min(5_000, Math.round(action.ms ?? 2500)))
      const waitedMs = await waitForBoundedContentWait(page, waitMs)
      return {
        stale: false,
        alreadySettled: true,
        waitedMs,
        summary: `Waited ${waitMs}ms for page content`,
      }
    }

    case 'scroll': {
      const vh = await page.evaluate(() => window.innerHeight || 800).catch(() => 800)
      const stepY = Math.max(700, Math.round(vh * 0.85))
      const dy = action.direction === 'down' ? stepY : -stepY
      if (action.agentId) {
        const elInfo = obs.elements.find((e) => e.id === action.agentId)
        const loc = await resolveHandle(page, action.agentId, elInfo)
        if (loc) await loc.evaluate((el, y) => el.scrollBy(0, y), dy).catch(() => { })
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
          await page.mouse.wheel(0, dy).catch(() => { })
          await page.waitForTimeout(250)
          let postY = await page.evaluate(() => window.scrollY || 0).catch(() => 0)
          if (postY === preY) {
            await page
              .evaluate((y) => window.scrollBy({ top: y, behavior: 'instant' as ScrollBehavior }), dy)
              .catch(() => { })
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
              .catch(() => { })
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
            .catch(() => { })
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
        await scrollIntoUnobstructedView(page, loc, 1500).catch(() => { })
      }
      if (elInfo?.inDialog || obs.dialogs.length > 0) {
        await waitForElementStable(page, loc, 800)
      }

      const captured = await captureRobustLocator(loc, elInfo)
      const label = elInfo?.name || action.agentId
      const pointerLabel = vault.scrub(label).replace(/\s+/g, ' ').trim().slice(0, 80) || undefined

      if (action.type === 'click') {
        return await executeClickAction({
          page,
          loc,
          elInfo,
          obs,
          baseUrl,
          captured,
          label,
          pointerLabel,
          actOpts,
        })
      }

      if (action.type === 'upload') {
        return await executeUploadAction({
          page,
          action,
          loc,
          elInfo,
          captured,
          label,
        })
      }

      if (action.type === 'hover') {
        await loc.hover({ timeout: 5000 })
        await page.waitForTimeout(250)
        return { stale: false, locator: captured, framePath: elInfo?.framePath, summary: `Hovered "${label}"` }
      }

      if (action.type === 'check') {
        return await executeCheckAction({
          page,
          action,
          loc,
          elInfo,
          captured,
          label,
        })
      }

      if (action.type === 'select') {
        return await executeSelectAction({
          page,
          action,
          loc,
          elInfo,
          captured,
          label,
          pointerLabel,
          actOpts,
        })
      }

      const buttonGuardErr = await guardButtonTargetFromFill({
        action,
        loc,
        elInfo,
        label,
      })
      if (buttonGuardErr) return buttonGuardErr

      const phoneGuardErr = await guardPhoneFieldFromEmailSecret({
        action,
        loc,
        elInfo,
        vault,
        label,
      })
      if (phoneGuardErr) return phoneGuardErr

      return await executeFillAction({
        page,
        action,
        loc,
        elInfo,
        obs,
        vault,
        captured,
        label,
        pointerLabel,
        actOpts,
      })
    }
  }
}
