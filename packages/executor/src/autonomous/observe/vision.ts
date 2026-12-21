// Vision gating policy and bounded 1280x800 viewport JPEG capture for multimodal LLM steps.
// Edit this file when changing viewport capture settings, password masking, or Set-of-Mark `[eN]` badge rendering.
import type { Page } from 'playwright'
import type { Observation } from './types'

// --- Constants ---

export const VISION_CAPTURE_TIMEOUT_MS = 2500
export const VISION_JPEG_QUALITY = 65

// --- Vision Policy ---

/** Returns true when a screenshot should be attached to the next `decideStep` LLM call. */
export function wantsVision(
  visionMode: 'off' | 'never' | 'on_demand' | 'always',
  providerHasVision: boolean,
  _obs?: Observation,
  _lastVerdict?: 'met' | 'not_met' | 'unclear',
  _opts?: { stepIndex?: number; prevObs?: Observation | null }
): boolean {
  if (visionMode === 'off' || visionMode === 'never' || !providerHasVision) return false
  return true
}

// --- Helpers ---

async function injectSomLayer(page: Page): Promise<void> {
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
        const style = window.getComputedStyle(el)
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          parseFloat(style.opacity || '1') <= 0.05
        ) {
          continue
        }
        const r = el.getBoundingClientRect()
        if (
          r.width < 4 ||
          r.height < 4 ||
          r.bottom < 0 ||
          r.top > window.innerHeight ||
          r.right <= 0 ||
          r.left >= window.innerWidth
        ) {
          continue
        }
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
    .catch(() => {})
}

async function removeSomLayer(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      document.getElementById('__agent_som_layer')?.remove()
    })
    .catch(() => {})
}

// --- Viewport Screenshot Capture ---

/** Captures a bounded 1280x800 password-masked JPEG viewport screenshot, returning `null` on error or timeout. */
export async function captureViewportVisionJpeg(
  page: Page,
  opts: { annotateSom?: boolean; timeoutMs?: number } = {}
): Promise<string | null> {
  const timeoutMs = Math.min(VISION_CAPTURE_TIMEOUT_MS, opts.timeoutMs ?? VISION_CAPTURE_TIMEOUT_MS)
  const annotateSom = opts.annotateSom !== false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const captureWork = (async (): Promise<string | null> => {
      if (annotateSom) {
        await injectSomLayer(page)
      }
      // Mask password and secret-tagged inputs at the Playwright screenshot layer before sending to vision models
      const passwordInputs = page.locator('input[type="password"], [data-secret-masked="true"]')
      const buf = await page.screenshot({
        type: 'jpeg',
        quality: VISION_JPEG_QUALITY,
        fullPage: false,
        timeout: timeoutMs,
        mask: [passwordInputs],
      })
      return buf.toString('base64')
    })()

    const timeoutFallback = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
    })

    return await Promise.race([captureWork, timeoutFallback])
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (annotateSom) {
      await removeSomLayer(page)
    }
  }
}

/** Captures a bounded viewport JPEG screenshot overlaid with temporary Set-of-Mark `[eN]` badges. */
export async function captureMaskedVisionJpeg(page: Page): Promise<string | null> {
  return captureViewportVisionJpeg(page, { annotateSom: true })
}
