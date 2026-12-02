import type { Locator, Page } from 'playwright'
import type { AgentAction } from '@testing-agent/shared'
import { resolveTargetUrl, type SecretVault } from '../index'
import { runFormStandardChecks, type StandardCheckResult } from '../standardsRunner'
import type { Observation } from './observe'

export interface ActResult {
  stale: boolean
  error?: string
  standardChecks?: StandardCheckResult[]
  summary: string
}

async function resolveHandle(page: Page, agentId: string): Promise<Locator | null> {
  const loc = page.locator(`[data-agent-id="${agentId}"]`)
  const count = await loc.count().catch(() => 0)
  return count === 1 ? loc.first() : null
}

async function waitForDomQuiet(page: Page, maxMs = 2500) {
  await page.waitForLoadState('domcontentloaded', { timeout: maxMs }).catch(() => {})
  await page.waitForTimeout(300)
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
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 10000 })
      await waitForDomQuiet(page)
      return { stale: false, summary: `Opened ${action.path}` }
    }

    case 'scroll': {
      const dy = action.direction === 'down' ? 500 : -500
      if (action.agentId) {
        const loc = await resolveHandle(page, action.agentId)
        if (loc) await loc.evaluate((el, y) => el.scrollBy(0, y), dy).catch(() => {})
      } else {
        await page.mouse.wheel(0, dy).catch(() => {})
      }
      await page.waitForTimeout(250)
      return { stale: false, summary: `Scrolled ${action.direction}` }
    }

    case 'standardChecks': {
      const checks = await runFormStandardChecks(page, onStandardCheck)
      return { stale: false, standardChecks: checks, summary: `Ran ${checks.length} form standard checks` }
    }

    case 'press': {
      if (action.agentId) {
        const loc = await resolveHandle(page, action.agentId)
        if (!loc) return { stale: true, summary: `Stale handle ${action.agentId}` }
        await loc.press(action.key)
      } else {
        await page.keyboard.press(action.key)
      }
      await waitForDomQuiet(page)
      return { stale: false, summary: `Pressed ${action.key}` }
    }

    case 'click':
    case 'hover':
    case 'fill':
    case 'select':
    case 'check': {
      const elInfo = obs.elements.find((e) => e.id === action.agentId)
      const loc = await resolveHandle(page, action.agentId)
      if (!loc) return { stale: true, summary: `Stale handle ${action.agentId}` }

      const label = elInfo?.name || action.agentId
      if (action.type === 'click') {
        await loc.click({ timeout: 6000 })
        await waitForDomQuiet(page)
        return { stale: false, summary: `Clicked "${label}"` }
      }
      if (action.type === 'hover') {
        await loc.hover({ timeout: 5000 })
        await page.waitForTimeout(250)
        return { stale: false, summary: `Hovered "${label}"` }
      }
      if (action.type === 'check') {
        await loc.setChecked(action.checked, { timeout: 5000 })
        await waitForDomQuiet(page, 1000)
        return { stale: false, summary: `${action.checked ? 'Checked' : 'Unchecked'} "${label}"` }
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
        return { stale: false, summary: `Selected "${opt}" in "${label}"` }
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
      }
      await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => {})
      return { stale: false, summary: `Filled "${label}"` }
    }
  }
}

