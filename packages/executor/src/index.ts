// Browser session launcher, in-memory secret vault, URL resolution, and network guard for packages/executor.
// Edit this file when changing Chromium launch flags, origin/mutation route rules, secret scrubbing, or package exports.
import fs from 'node:fs'
import path from 'node:path'
import { chromium, type BrowserContext, type Request } from 'playwright'
import { DOM_HELPERS_INIT_SCRIPT } from './autonomous/domHelpers'
export { submitLoginForm } from './inspect'
export { assertSafeTarget, UnsafeTargetError } from './safeTarget'

// --- Types ---

/** Host allowlist and HTTP mutation policy enforced on all browser requests by `installGuard`. */
export type Policy = {
  baseUrl: string
  allowedHosts: string[]
  readOnly: boolean
  allowedMutations: { method: string; path: string }[]
}

/** Configuration options for launching a browser session and handling auth/streaming callbacks. */
export type RunOptions = {
  runId?: string
  stepTimeoutMs?: number
  shotDir?: string
  recordVideo?: boolean
  viewport?: 'desktop' | 'tablet' | 'mobile'
  onFrame?: (dataUrl: string) => void
  storageState?: any
  autoAuth?: {
    loginUrl: string
    username: string
    password: string
    submitLabel?: string
  }
  onSaveStorageState?: (state: any) => Promise<void> | void
}

// --- Constants ---

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

// --- Helpers ---

// Normalize 127.0.0.1 to localhost so local targets match either loopback spelling (port still matches).
const normHost = (h: string) => h.toLowerCase().replace(/^127\.0\.0\.1/, 'localhost')
const normHostname = (h: string) =>
  h.toLowerCase().replace(/:\d+$/, '').replace(/^127\.0\.0\.1$/, 'localhost')

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_')

/** Maps a named viewport preset (`desktop`, `tablet`, `mobile`) to pixel dimensions. */
function resolveViewport(preset?: 'desktop' | 'tablet' | 'mobile'): { width: number; height: number } {
  switch (preset) {
    case 'tablet':
      return { width: 768, height: 1024 }
    case 'mobile':
      return { width: 390, height: 844 }
    default:
      return { width: 1280, height: 800 }
  }
}

/** Resolves a relative path or absolute URL against `base` using standard browser URL rules. */
export function resolveTargetUrl(relOrAbs: string, base: string): string {
  const trimmed = (relOrAbs || '').trim()
  const baseUrl = new URL(base)
  if (!trimmed) return baseUrl.toString()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (trimmed.startsWith('//')) {
    return new URL(trimmed, baseUrl.origin).toString()
  }
  if (trimmed.startsWith('/')) {
    const resolved = new URL(trimmed, baseUrl.origin)
    resolved.pathname = resolved.pathname.replace(/\/{2,}/g, '/')
    return resolved.toString()
  }
  const baseWithTrailingSlash = baseUrl.pathname.endsWith('/')
    ? baseUrl.toString()
    : new URL(`${baseUrl.pathname}/${baseUrl.search}`, baseUrl.origin).toString()
  const resolved = new URL(trimmed, baseWithTrailingSlash)
  resolved.pathname = resolved.pathname.replace(/\/{2,}/g, '/')
  return resolved.toString()
}

// --- Main Flow ---

/** In-memory credential store resolving `{{secret:...}}` templates and scrubbing secrets to `[secret]`. */
export class SecretVault {
  #m = new Map<string, string>()

  /** Registers a secret value under both its exact key and a lowercase alias. */
  set(key: string, value: string) {
    this.#m.set(key, value)
    // Register lowercase variant so "Admin.username" matches "admin.username"
    this.#m.set(key.toLowerCase(), value)
  }

  /** Checks whether a secret key exists in the vault (case-insensitively). */
  has(key: string): boolean {
    return this.#m.has(key) || this.#m.has(key.toLowerCase())
  }

  /** Replaces all `{{secret:...}}` placeholders in `text` and throws if any remain unresolved. */
  resolve(text: string): string {
    if (!text.includes('{{secret:')) return text
    let out = text
    for (const [k, v] of this.#m) out = out.replaceAll(`{{secret:${k}}}`, v)
    if (out.includes('{{secret:')) {
      const missing = [...out.matchAll(/\{\{secret:([^}]+)\}\}/g)].map((m) => m[1])
      const available = [...new Set([...this.#m.keys()])]
      throw new Error(
        `Secret placeholder not configured: ${missing.join(', ')}.\n` +
        `Available secrets: ${available.length ? available.join(', ') : '(none — check Website Config → Credentials)'}.`
      )
    }
    return out
  }

  /** Masks registered secret values inside outbound text with `[secret]`. */
  scrub(text: string): string {
    let out = text
    for (const [k, v] of this.#m) {
      if (!v) continue
      // Always mask password keys; mask other secrets only when >= 6 chars to avoid mangling short common words
      if (k.endsWith('.password') || v.length >= 6) {
        out = out.split(v).join('[secret]')
      }
    }
    return out
  }

  /** Reverse-looks up the first vault key whose stored value exactly matches `value`. */
  keyFor(value: string): string | undefined {
    if (!value || !value.trim()) return undefined
    for (const [k, v] of this.#m) {
      if (v === value) return k
    }
    return undefined
  }

  /** Prevents accidental secret leakage if the vault is passed to `JSON.stringify`. */
  toJSON() { return '[secret vault]' }
}

/** Installs a Playwright route interceptor enforcing http(s) schemes, host allowlist, and read-only mutation rules. */
export async function installGuard(context: BrowserContext, p: Policy, blocked: string[]) {
  const allowed = new Set(p.allowedHosts.map(normHost))
  const allowedHostnames = new Set(p.allowedHosts.map(normHostname))
  await context.route('**/*', (route) => {
    const req: Request = route.request()
    const url = new URL(req.url())
    const deny = (why: string) => {
      blocked.push(`${why}: ${req.method()} [${req.resourceType()}] ${url.host}${url.pathname}`)
      return route.abort('blockedbyclient')
    }

    if (!['http:', 'https:'].includes(url.protocol)) return deny('blocked_scheme')
    const read = ['GET', 'HEAD', 'OPTIONS'].includes(req.method())
    // Allow read-only static CDN assets even when their host is outside allowedHosts
    const isStaticAsset = read && ['stylesheet', 'font', 'image', 'media', 'script'].includes(req.resourceType())
    const hostOk =
      allowed.has(normHost(url.host)) || allowedHostnames.has(normHostname(url.hostname))
    if (!hostOk && !isStaticAsset) return deny('blocked_host')
    const normPath = url.pathname.replace(/\/{2,}/g, '/')
    const okMutation = p.allowedMutations.some(
      (m) => m.method === req.method() && m.path.replace(/\/{2,}/g, '/') === normPath
    )
    if (p.readOnly && !read && !okMutation) return deny('blocked_method')
    return route.continue()
  })
}

/** Launches a guarded Chromium Playwright session with init scripts, optional video/screencast streaming, and teardown. */
export async function launchSession(
  policy: Policy,
  opts: Pick<RunOptions, 'runId' | 'stepTimeoutMs' | 'shotDir' | 'onFrame' | 'storageState' | 'recordVideo' | 'viewport'> = {}
) {
  const stepTimeout = opts.stepTimeoutMs ?? 8000
  const shotDir = path.join(opts.shotDir ?? '/tmp/sentinel-shots', safeName(opts.runId ?? 'local'))
  fs.mkdirSync(shotDir, { recursive: true })
  const viewport = resolveViewport(opts.viewport)

  const blocked: string[] = []
  const headless = process.env.PLAYWRIGHT_HEADLESS !== 'false'
  const browser = await chromium.launch({
    headless,
    slowMo: headless ? undefined : 300,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  })

  try {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      acceptDownloads: true,
      viewport,
      userAgent: process.env.PLAYWRIGHT_USER_AGENT || DEFAULT_USER_AGENT,
      locale: 'en-US',
      reducedMotion: 'reduce',
      ...(opts.recordVideo !== false ? { recordVideo: { dir: shotDir, size: viewport } } : {}),
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
    })
    // Guard against esbuild/tsx keepNames helper (__name) inside browser evaluate() calls across frames
    await context.addInitScript('if (typeof globalThis.__name === "undefined") { globalThis.__name = function(t) { return t; }; }')
    await context.addInitScript("Object.defineProperty(navigator, 'webdriver', { get: () => undefined });")
    await context.addInitScript(DOM_HELPERS_INIT_SCRIPT)
    await context.addInitScript(`(() => {
      const CSS_TEXT = 'input[type="password"], input[autocomplete="one-time-code"], [data-secret-masked="true"] { -webkit-text-security: disc !important; }';
      const applyMask = () => {
        if (document.getElementById('__sentinel-secret-mask')) return;
        const style = document.createElement('style');
        style.id = '__sentinel-secret-mask';
        style.textContent = CSS_TEXT;
        (document.head || document.documentElement).appendChild(style);
      };
      if (document.documentElement) applyMask();
      else document.addEventListener('DOMContentLoaded', applyMask, { once: true });
    })();`)
    await installGuard(context, policy, blocked)
    const page = await context.newPage()
    page.setDefaultTimeout(stepTimeout)

    // Optional live CDP screencast + periodic screenshot fallback for real-time streaming to /runs/[id]
    let cdp: Awaited<ReturnType<typeof context.newCDPSession>> | undefined
    let frameTimer: ReturnType<typeof setInterval> | undefined
    let lastFrameSentAt = 0
    if (opts.onFrame) {
      try {
        cdp = await context.newCDPSession(page)
        let lastFrameData = ''
        cdp.on('Page.screencastFrame', async ({ data, sessionId }) => {
          await cdp?.send('Page.screencastFrameAck', { sessionId }).catch(() => { })
          const now = Date.now()
          if (now - lastFrameSentAt < 100 || data === lastFrameData) return
          lastFrameSentAt = now
          lastFrameData = data
          opts.onFrame?.(`data:image/jpeg;base64,${data}`)
        })
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 62,
          maxWidth: viewport.width,
          maxHeight: viewport.height,
          everyNthFrame: 2,
        })
      } catch {
        cdp = undefined
      }
      let capturingFallback = false
      frameTimer = setInterval(async () => {
        if (closed || capturingFallback || page.isClosed()) return
        if (Date.now() - lastFrameSentAt < 1200) return
        capturingFallback = true
        try {
          const buf = await page.screenshot({ type: 'jpeg', quality: 55 })
          lastFrameSentAt = Date.now()
          opts.onFrame?.(`data:image/jpeg;base64,${buf.toString('base64')}`)
        } catch {
          // ignore transient navigation/closing errors
        } finally {
          capturingFallback = false
        }
      }, 2200)
    }

    // Only the main frame's document counts; iframes must not overwrite the status.
    let docStatus = 0
    page.on('response', (r) => {
      const q = r.request()
      if (q.resourceType() === 'document' && q.frame() === page.mainFrame()) docStatus = r.status()
    })

    let closed = false
    const close = async (closeOpts?: { saveStorageState?: boolean; onSaveStorageState?: RunOptions['onSaveStorageState'] }) => {
      if (closed) return undefined
      closed = true
      if (frameTimer) clearInterval(frameTimer)
      let videoPath: string | undefined
      try {
        if (cdp) {
          await cdp.send('Page.stopScreencast').catch(() => { })
        }
        if (closeOpts?.saveStorageState && closeOpts.onSaveStorageState && !page.isClosed()) {
          // Skip persisting storageState if the page still looks like an unauthenticated login form (ignore change-password forms)
          const stillOnLogin = await page
            .evaluate(() => {
              if (
                /account[-_]?setting|myaccount|dashboard|settings?|profile/i.test(
                  window.location.pathname || ''
                )
              ) {
                return false
              }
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
                return r.width > 1 && r.height > 1
              }
              const logoutRe = /\b(log[\s-]*out|sign[\s-]*out)\b/i
              for (const ctrl of Array.from(
                document.querySelectorAll(
                  'a, button, [role="button"], [role="menuitem"], input[type="submit"], input[type="button"]'
                )
              )) {
                if (!isVis(ctrl)) continue
                const txt = (
                  ctrl.textContent ||
                  (ctrl as HTMLInputElement).value ||
                  ctrl.getAttribute('aria-label') ||
                  ''
                )
                  .replace(/\s+/g, ' ')
                  .trim()
                if (txt.length <= 80 && logoutRe.test(txt)) return false
              }
              const visiblePwds = Array.from(
                document.querySelectorAll('input[type="password"]')
              ).filter((el) => isVis(el))
              if (visiblePwds.length === 0) return false
              const changePwdRe =
                /\b(change\s+password|update\s+password|old\s+password|current\s+password|new\s+password|confirm\s+(?:new\s+)?password)\b/i
              return visiblePwds.some((el) => {
                const inp = el as HTMLInputElement
                const parts: string[] = [
                  inp.name || '',
                  inp.id || '',
                  inp.placeholder || '',
                  inp.getAttribute('aria-label') || '',
                ]
                if (inp.id) {
                  const lbl = document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)
                  if (lbl) parts.push(lbl.textContent || '')
                }
                const wrapLbl = inp.closest('label')
                if (wrapLbl) parts.push(wrapLbl.textContent || '')
                const container =
                  inp.closest('form') ||
                  inp.closest('section, [role="dialog"], fieldset, .card, .panel, [class*="password" i]') ||
                  inp.parentElement?.parentElement ||
                  inp.parentElement
                if (container) {
                  for (const node of Array.from(
                    container.querySelectorAll(
                      'h1, h2, h3, h4, h5, h6, legend, label, button, input[type="submit"]'
                    )
                  )) {
                    const txt = (node.textContent || (node as HTMLInputElement).value || '')
                      .replace(/\s+/g, ' ')
                      .trim()
                    if (txt && txt.length <= 100) parts.push(txt)
                  }
                }
                return !changePwdRe.test(parts.join(' '))
              })
            })
            .catch(() => false)
          if (!stillOnLogin) {
            const finalState = await context.storageState().catch(() => undefined)
            if (finalState) await closeOpts.onSaveStorageState(finalState)
          }
        }
        const video = page.video()
        await context.close()
        videoPath = await video?.path().catch(() => undefined)
      } finally {
        await browser.close()
      }
      return videoPath
    }

    return {
      browser,
      context,
      page,
      blocked,
      shotDir,
      stepTimeout,
      lastDocStatus: () => docStatus,
      close,
    }
  } catch (err) {
    await browser.close().catch(() => { })
    throw err
  }
}

// --- Exports ---

export * from './standardsRunner'
export * from './autonomousRunner'
export { observe, serializeObservation } from './autonomous/observe'
export { createUsageTracker, type UsageTracker } from './autonomous/usageTracker'
export {
  EvidenceLedger,
  classifyRole,
  classifyView,
  compileContract,
  evaluatePass,
  getViewHash,
  makePassGate,
  sessionFingerprint,
  toProofActionType,
  type ActionRole,
  type ContractCategory,
  type LatchKind,
  type LatchRecord,
  type LedgerStepRecord,
  type ProofActionType,
  type ProofContract,
  type ProofFeedbackSnapshot,
  type ProofGateMode,
  type ProofPredicate,
  type RecordStepInput,
  type ViewKind,
  type ViewSnapshot,
} from './autonomous/proofGate'
export {
  MAX_AUTO_VISION_PER_RUN,
  createVisionTriggerState,
  didTurnTransitionView,
  recordVisionAttached,
  shouldAttachPlannerVision,
  shouldAttachVision,
  type VisionAttachReason,
  type VisionMode,
  type VisionTriggerDecision,
  type VisionTriggerInput,
  type VisionTriggerState,
} from './autonomous/visionTrigger'
