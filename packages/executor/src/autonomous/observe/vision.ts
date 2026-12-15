// Vision gating policy and password-masked Set-of-Mark screenshot capture for multimodal LLM steps.
// Edit this file when changing vision attachment criteria or Set-of-Mark `[eN]` badge rendering.
import type { Page } from 'playwright'
import type { Observation } from './types'

// --- Vision Policy ---

/** Returns true when a screenshot should be attached to the next `decideStep` LLM call. */
export function wantsVision(
  visionMode: 'off' | 'on_demand' | 'always',
  providerHasVision: boolean,
  _obs?: Observation,
  _lastVerdict?: 'met' | 'not_met' | 'unclear',
  _opts?: { stepIndex?: number; prevObs?: Observation | null }
): boolean {
  if (visionMode === 'off' || !providerHasVision) return false
  return true
}

// --- Set-of-Mark Screenshot Capture ---

/** Captures a password-masked JPEG screenshot overlaid with temporary Set-of-Mark `[eN]` badges. */
export async function captureMaskedVisionJpeg(page: Page): Promise<string | undefined> {
  try {
    await page
      .evaluate(() => {
        const existing = document.getElementById('__agent_som_layer')
        if (existing) existing.remove()
        const layer = document.createElement('div')
        layer.id = '__agent_som_layer'
        layer.style.cssText =
          'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;'
        const nodes = Array.from(document.querySelectorAll('[data-agent-id]'))
        let rendered = 0
        for (const el of nodes) {
          if (rendered >= 150) break
          const r = el.getBoundingClientRect()
          if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > window.innerHeight) continue
          const id = el.getAttribute('data-agent-id') || ''
          const tag = document.createElement('span')
          tag.textContent = id
          tag.style.cssText = [
            'position:fixed',
            `left:${Math.max(0, Math.round(r.left))}px`,
            `top:${Math.max(0, Math.round(r.top))}px`,
            'background:#dc2626',
            'color:#ffffff',
            'font:700 10px/1 monospace',
            'padding:1px 3px',
            'border-radius:2px',
            'box-shadow:0 1px 2px rgba(0,0,0,.4)',
          ].join(';')
          layer.appendChild(tag)
          rendered++
        }
        document.documentElement.appendChild(layer)
      })
      .catch(() => { })

    // Mask password and secret-tagged inputs at the Playwright screenshot layer before sending to vision models
    const passwordInputs = page.locator('input[type="password"], [data-secret-masked="true"]')
    const buf = await page.screenshot({
      type: 'jpeg',
      quality: 80,
      fullPage: false,
      mask: [passwordInputs],
    })
    return buf.toString('base64')
  } catch {
    return undefined
  } finally {
    // Always remove temporary Set-of-Mark badges even if screenshot capture fails
    await page
      .evaluate(() => {
        document.getElementById('__agent_som_layer')?.remove()
      })
      .catch(() => { })
  }
}
