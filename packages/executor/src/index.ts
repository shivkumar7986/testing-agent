/**
 * @file Browser Session Launcher, Secret Vault, URL Resolution, and Network Security Guard (`@web-tester/executor`)
 *
 * **Purpose:**
 * Provides the Playwright browser/context lifecycle (`launchSession`), in-memory credential vault with secret
 * scrubbing (`SecretVault`), origin-aware network route guard (`installGuard`), target URL resolver (`resolveTargetUrl`),
 * and re-exports the core runners and DOM observer.
 *
 * **Key Contents:**
 * - Types: `Policy`, `RunOptions`.
 * - `SecretVault`: Stores secret key/value pairs in a private `#m` map, resolves `{{secret:...}}` placeholders, and scrubs secret values to `[secret]`.
 * - URL & network utilities: `resolveTargetUrl`, `installGuard`, `resolveViewport` (internal).
 * - Session management: `launchSession` (launches Chromium, injects DOM helpers & password masking CSS, streams CDP screencasts, tracks main-frame HTTP status, and optionally persists authenticated `storageState`).
 * - Re-exports: `submitLoginForm` (`./inspect`), `assertSafeTarget`/`UnsafeTargetError` (`./safeTarget`), `./standardsRunner`, `./autonomousRunner`, and `observe`/`serializeObservation` (`./autonomous/observe`).
 *
 * **How It Works:**
 * Runners call `launchSession(policy, opts)` to spin up an isolated Playwright context with service workers blocked,
 * init scripts injected, and `installGuard` enforcing allowed hosts and read-only/allowlisted HTTP mutations.
 * On close, `launchSession` stops screencasts, conditionally verifies whether the page is authenticated before
 * invoking `onSaveStorageState`, and returns the recorded video path if enabled.
 */
import fs from 'node:fs'
import path from 'node:path'
import { chromium, type BrowserContext, type Request } from 'playwright'
import { DOM_HELPERS_INIT_SCRIPT } from './autonomous/domHelpers'
export { submitLoginForm } from './inspect'
export { assertSafeTarget, UnsafeTargetError } from './safeTarget'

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

// ─────────────────────────── SECRET VAULT ───────────────────────────────────
// Secrets live only here. Output passes through scrub().
/**
 * In-memory credential store resolving `{{secret:...}}` templates and redacting sensitive values from logs/telemetry.
 */
export class SecretVault {
  #m = new Map<string, string>()

  /**
   * Registers a secret value under both its exact key and lowercase alias.
   *
   * **Working:**
   * Stores `(key, value)` and `(key.toLowerCase(), value)` in the private `#m` map for case-insensitive lookups.
   *
   * @param key - Secret identifier (e.g., `'admin.password'`).
   * @param value - Raw secret string.
   */
  set(key: string, value: string) {
    this.#m.set(key, value)
    // Also register lowercase variant so "Admin.username" matches "admin.username"
    this.#m.set(key.toLowerCase(), value)
  }

  /**
   * Checks whether a secret key exists in the vault (case-insensitively).
   *
   * **Working:**
   * Checks `#m.has(key)` or `#m.has(key.toLowerCase())`.
   *
   * @param key - Secret identifier to look up.
   * @returns `true` if registered in the vault.
   */
  has(key: string): boolean {
    return this.#m.has(key) || this.#m.has(key.toLowerCase())
  }

  /**
   * Replaces all `{{secret:...}}` placeholders in `text` with their stored secret values.
   *
   * **Working:**
   * 1. Returns `text` immediately if it contains no `{{secret:`.
   * 2. Replaces each registered `{{secret:k}}` token via `replaceAll`.
   * 3. If unresolved `{{secret:...}}` placeholders remain, throws a descriptive error listing missing and available keys.
   *
   * @param text - Template string containing optional `{{secret:...}}` placeholders.
   * @returns String with all placeholders substituted.
   */
  resolve(text: string): string {
    if (!text.includes('{{secret:')) return text
    let out = text
    for (const [k, v] of this.#m) out = out.replaceAll(`{{secret:${k}}}`, v)
    if (out.includes('{{secret:')) {
      // List which placeholders are missing + what IS available
      const missing = [...out.matchAll(/\{\{secret:([^}]+)\}\}/g)].map((m) => m[1])
      const available = [...new Set([...this.#m.keys()])]
      throw new Error(
        `Secret placeholder not configured: ${missing.join(', ')}.\n` +
        `Available secrets: ${available.length ? available.join(', ') : '(none — check Website Config → Credentials)'}.`
      )
    }
    return out
  }

  /**
   * Masks registered secret values inside output text with `'[secret]'`.
   *
   * **Working:**
   * Iterates over `#m` and replaces any non-empty value belonging to a `.password` key or having length `>= 6` with `'[secret]'`.
   *
   * @param text - Outbound log, summary, or error text.
   * @returns Scrubbed string safe for storage and UI display.
   */
  scrub(text: string): string {
    let out = text
    for (const [k, v] of this.#m) {
      if (!v) continue
      if (k.endsWith('.password') || v.length >= 6) {
        out = out.split(v).join('[secret]')
      }
    }
    return out
  }

  /**
   * Reverse-looks up the registered vault key whose stored value exactly equals `value`.
   *
   * **Working:**
   * Returns `undefined` for blank strings; otherwise scans `#m` and returns the first matching key.
   *
   * @param value - Raw value to match against vault entries.
   * @returns Matching secret key name, or `undefined`.
   */
  keyFor(value: string): string | undefined {
    if (!value || !value.trim()) return undefined
    for (const [k, v] of this.#m) {
      if (v === value) return k
    }
    return undefined
  }

  /**
   * Prevents accidental secret leakage if the vault instance is serialized with `JSON.stringify`.
   *
   * **Working:**
   * Returns the static placeholder string `'[secret vault]'`.
   *
   * @returns Redacted string marker.
   */
  toJSON() { return '[secret vault]' }
}

/**
 * Resolves a relative path or absolute URL against a configured `base` URL following standard browser URL semantics.
 *
 * **Working:**
 * 1. Returns `base` normalized when `relOrAbs` is empty.
 * 2. Returns absolute `http(s)://` URLs unchanged.
 * 3. Resolves root-relative paths starting with a single `/` (e.g., `'/blog/post'`, `'/admin/blog'`) against `baseUrl.origin` without prepending `baseUrl.pathname`.
 * 4. Resolves non-leading-slash relative paths against `baseUrl` (as a directory base) and collapses duplicate slashes in `pathname`.
 *
 * @param relOrAbs - Root-relative path (e.g., `'/blog/my-post'`), relative path, or full URL.
 * @param base - Website base URL.
 * @returns Fully qualified target URL string.
 */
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

// ─────────────────────────── NETWORK GUARD ──────────────────────────────────
// 127.0.0.1 and localhost are the same machine — normalize before comparing so
// a configured local target works against "localhost" and "127.0.0.1".
// Port still has to match exactly (unless it is the same loopback address).
const normHost = (h: string) => h.toLowerCase().replace(/^127\.0\.0\.1/, 'localhost')
const normHostname = (h: string) =>
  h.toLowerCase().replace(/:\d+$/, '').replace(/^127\.0\.0\.1$/, 'localhost')

/**
 * Installs a Playwright wildcard `context.route` network interceptor enforcing protocol, host allowlist, and read-only mutation rules.
 *
 * **Working:**
 * 1. Normalizes `127.0.0.1` to `localhost` across `p.allowedHosts`.
 * 2. Aborts non-`http:`/`https:` schemes (`blocked_scheme`).
 * 3. Allows read-only static assets (`stylesheet`, `font`, `image`, `media`, `script`) from CDNs, while blocking non-allowlisted hosts (`blocked_host`).
 * 4. When `p.readOnly` is true, aborts non-`GET`/`HEAD`/`OPTIONS` requests (`blocked_method`) unless `(method, path)` matches `p.allowedMutations`.
 *
 * @param context - Active Playwright `BrowserContext`.
 * @param p - Target `Policy` specifying allowed hosts and mutation rules.
 * @param blocked - Output array recording human-readable descriptions of blocked requests.
 * @returns Promise resolving once the route interceptor is registered.
 */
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

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_')

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * Maps a named viewport preset (`'desktop'`, `'tablet'`, `'mobile'`) to concrete pixel dimensions.
 *
 * **Working:**
 * Switches on `preset`, returning `768x1024` for `'tablet'`, `390x844` for `'mobile'`, and `1280x800` by default.
 *
 * @param preset - Optional viewport preset name.
 * @returns `{ width, height }` dimensions in pixels.
 */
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

/**
 * Launches a guarded Chromium Playwright session with DOM init scripts, optional video/CDP screencast streaming, and clean teardown.
 *
 * **Working:**
 * 1. Creates the screenshot/video directory (`shotDir`) and launches Chromium (`PLAYWRIGHT_HEADLESS`, `CHROMIUM_PATH`).
 * 2. Opens a `BrowserContext` with blocked service workers, custom viewport/user-agent, optional video recording, and restored `storageState`.
 * 3. Injects `__name` polyfill, `navigator.webdriver` masking, `DOM_HELPERS_INIT_SCRIPT`, password masking CSS, and `installGuard`.
 * 4. Attaches optional CDP `Page.startScreencast` (plus 2.2s screenshot fallback) and main-frame HTTP document status tracking (`lastDocStatus`).
 * 5. Returns `{ browser, context, page, blocked, shotDir, stepTimeout, lastDocStatus, close }`, where `close` verifies non-login state before persisting `storageState`, closes context/browser, and returns `videoPath`.
 *
 * @param policy - Network/origin `Policy` enforced on the browser context.
 * @param opts - Optional session settings (`runId`, `stepTimeoutMs`, `shotDir`, `onFrame`, `storageState`, `recordVideo`, `viewport`).
 * @returns Active Playwright session handles and cleanup helper.
 */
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
      ...(opts.recordVideo !== false ? { recordVideo: { dir: shotDir, size: viewport } } : {}),
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
    })
    // Guard against esbuild/tsx keepNames helper (__name) inside browser evaluate() calls
    await context.addInitScript('window.__name = window.__name || function(t){ return t; };')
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

export * from './standardsRunner'
export * from './autonomousRunner'
export { observe, serializeObservation } from './autonomous/observe'
export { createUsageTracker, type UsageTracker } from './autonomous/usageTracker'
