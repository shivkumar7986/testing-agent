import { chromium, type Browser, type Page } from 'playwright'
import { assertSafeTarget } from './safeTarget'
import type { SecretVault } from './index'

export interface InspectedInput {
  tag: string
  type: string
  name?: string
  id?: string
  testId?: string
  placeholder?: string
  label?: string
  widget?: string
  options?: string[]
  required?: boolean
  disabled?: boolean
}

export interface InspectedButton {
  text: string
  type?: string
  id?: string
  name?: string
  testId?: string
}

export interface InspectedLink {
  text: string
  href: string
  testId?: string
  group?: string
}

export interface InspectedPage {
  url: string
  pathname: string
  title: string
  status: number
  loadMs: number
  headings: string[]
  inputs: InspectedInput[]
  buttons: InspectedButton[]
  links: InspectedLink[]
  ariaSnapshot?: string
  obstacles: {
    hasCaptcha: boolean
    hasCookieBanner: boolean
    iframeCount: number
  }
  truncated: {
    headings: boolean
    inputs: boolean
    buttons: boolean
    links: boolean
  }
}

export type InspectResult =
  | { ok: true; page: InspectedPage }
  | {
      ok: false
      reason: 'unsafe_target' | 'timeout' | 'navigation_failed' | 'http_error' | 'redirected_off_host' | 'cancelled'
      detail?: string
      status?: number
    }

export interface InspectOptions {
  timeoutMs?: number
  signal?: AbortSignal
  allowPrivate?: boolean
  extraAllowedHosts?: string[]
  ignoreHTTPSErrors?: boolean
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

let sharedBrowser: Browser | null = null
async function getSharedBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser
  const headless = process.env.PLAYWRIGHT_HEADLESS !== 'false'
  const useNoSandbox = process.env.CHROMIUM_NO_SANDBOX !== 'false'
  sharedBrowser = await chromium.launch({
    headless,
    timeout: 15_000,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: useNoSandbox ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : ['--disable-dev-shm-usage'],
  })
  return sharedBrowser
}

/**
 * Safely opens a URL in headless Chromium (read-only, host-restricted, short timeout)
 * and extracts headings, form inputs, buttons, links, and obstacle signals.
 */
export async function inspectPage(targetUrl: string, opts: InspectOptions = {}): Promise<InspectResult> {
  const timeoutMs = opts.timeoutMs ?? 8000
  if (opts.signal?.aborted) return { ok: false, reason: 'cancelled', detail: 'Inspection cancelled' }

  let parsedTarget: URL
  try {
    parsedTarget = await assertSafeTarget(targetUrl, { allowPrivate: opts.allowPrivate })
  } catch (err: any) {
    return { ok: false, reason: 'unsafe_target', detail: err?.message }
  }

  const allowedHosts = new Set([parsedTarget.host, ...(opts.extraAllowedHosts || [])])
  const start = Date.now()
  let context: Awaited<ReturnType<Browser['newContext']>> | undefined

  const hardSignal = AbortSignal.any(
    [opts.signal, AbortSignal.timeout(timeoutMs + 5000)].filter(Boolean) as AbortSignal[]
  )
  const onHardAbort = () => {
    void context?.close().catch(() => {})
  }
  hardSignal.addEventListener('abort', onHardAbort, { once: true })

  try {
    const browser = await getSharedBrowser()
    context = await browser.newContext({
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: { width: 1280, height: 800 },
      userAgent: process.env.PLAYWRIGHT_USER_AGENT || DEFAULT_USER_AGENT,
      locale: 'en-US',
      timezoneId: 'UTC',
      ignoreHTTPSErrors: opts.ignoreHTTPSErrors ?? false,
    })
    await context.addInitScript('window.__name = window.__name || function(t){ return t; };')

    // Enforce read-only GET/HEAD on allowed hosts; drop heavy media/fonts/images
    await context.route('**/*', (route) => {
      const req = route.request()
      const u = new URL(req.url())
      if (req.method() !== 'GET' && req.method() !== 'HEAD') return route.abort('blockedbyclient')
      if (!allowedHosts.has(u.host)) return route.abort('blockedbyclient')
      if (['image', 'media', 'font'].includes(req.resourceType())) return route.abort('blockedbyclient')
      return route.continue()
    })

    const page = await context.newPage()
    page.setDefaultTimeout(timeoutMs)

    const response = await page.goto(parsedTarget.toString(), { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    const status = response?.status() ?? 0

    // Brief wait for client-rendered login forms instead of flaky networkidle
    await page.waitForSelector('input[type="password"], form', { timeout: 2500 }).catch(() => {})

    const finalUrl = new URL(page.url())
    if (!allowedHosts.has(finalUrl.host)) {
      return {
        ok: false,
        reason: 'redirected_off_host',
        detail: `Redirected from ${parsedTarget.host} to ${finalUrl.host}`,
      }
    }

    if (status >= 400) {
      return {
        ok: false,
        reason: 'http_error',
        status,
        detail: `HTTP ${status} at ${finalUrl.pathname}`,
      }
    }

    const data = await extractDomFromPage(page)

    return {
      ok: true,
      page: {
        url: finalUrl.toString(),
        pathname: finalUrl.pathname,
        status,
        loadMs: Date.now() - start,
        ...data,
      },
    }
  } catch (err: any) {
    if (opts.signal?.aborted) return { ok: false, reason: 'cancelled', detail: 'Inspection cancelled' }
    const msg = String(err?.message || err)
    const reason = /timeout/i.test(msg) ? 'timeout' : 'navigation_failed'
    return { ok: false, reason, detail: msg.split('\n')[0] }
  } finally {
    hardSignal.removeEventListener('abort', onHardAbort)
    await context?.close().catch(() => {})
  }
}

/**
 * Inspects an already-open Playwright Page (e.g., an authenticated Live Studio page)
 * without launching a new browser or navigating away.
 */
export async function inspectLivePage(page: Page): Promise<InspectedPage> {
  const start = Date.now()
  const url = new URL(page.url())
  const data = await extractDomFromPage(page)
  return {
    url: url.toString(),
    pathname: url.pathname,
    status: 200,
    loadMs: Date.now() - start,
    ...data,
  }
}

async function extractDomFromPage(page: Page) {
  const [domData, rawAria] = await Promise.all([
    page.evaluate(() => {
      const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n)}…` : s)
      const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
      const visible = (el: Element) => {
        const s = window.getComputedStyle(el)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const isCheckOrRadio =
          el.tagName.toLowerCase() === 'input' && ['checkbox', 'radio'].includes((el as HTMLInputElement).type)
        if (!isCheckOrRadio && s.opacity === '0') return false
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      }
      const getTestId = (el: Element) =>
        el.getAttribute('data-testid') ||
        el.getAttribute('data-test') ||
        el.getAttribute('data-cy') ||
        el.getAttribute('data-qa') ||
        undefined

      const allHeadings = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"]'))
        .filter(visible)
        .map((el) => clip(norm(el.textContent || '')))
        .filter(Boolean)

      const allInputs = Array.from(document.querySelectorAll('input, textarea, select'))
        .filter((el) => visible(el) && (el as HTMLInputElement).type !== 'hidden')
        .map((el) => {
          const inp = el as HTMLInputElement
          const id = inp.id || undefined
          let labelText = inp.getAttribute('aria-label') || undefined
          const labelledBy = inp.getAttribute('aria-labelledby')
          if (!labelText && labelledBy) {
            labelText = labelledBy
              .split(/\s+/)
              .map((lid) => document.getElementById(lid)?.textContent || '')
              .join(' ')
          }
          if (!labelText && id) {
            labelText = document.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent || undefined
          }
          if (!labelText) {
            labelText = inp.closest('label')?.textContent || undefined
          }
          // Single-container ancestor walk (up to 4 levels) for Bootstrap/custom layouts
          if (!labelText) {
            let cur: Element | null = el
            for (let depth = 0; depth < 4 && cur && cur.tagName !== 'FORM' && cur.tagName !== 'BODY'; depth++) {
              const prev = cur.previousElementSibling
              if (prev && ['LABEL', 'SPAN', 'STRONG', 'P', 'DIV', 'TD', 'TH'].includes(prev.tagName)) {
                const t = norm(prev.textContent || '')
                if (t && t.length <= 60) {
                  labelText = t
                  break
                }
              }
              const parent: Element | null = cur.parentElement
              if (parent && parent.tagName !== 'FORM' && parent.tagName !== 'BODY') {
                const lbl = parent.querySelector(':scope > label')
                if (lbl) {
                  const t = norm(lbl.textContent || '')
                  if (t && t.length <= 60) {
                    labelText = t
                    break
                  }
                }
              }
              cur = parent
            }
          }
          const testId = getTestId(el)
          const cls = (el.getAttribute('class') || '').toLowerCase()
          const tag = el.tagName.toLowerCase()
          const widget =
            cls.includes('timepicker')
              ? 'timepicker'
              : cls.includes('datepicker')
              ? 'datepicker'
              : tag === 'select'
              ? 'select'
              : undefined
          const options =
            tag === 'select'
              ? Array.from((el as HTMLSelectElement).options)
                  .map((o) => norm(o.textContent || ''))
                  .filter((t) => Boolean(t) && !/^select\b/i.test(t))
                  .slice(0, 15)
              : undefined
          return {
            tag,
            type: inp.type || tag,
            ...(inp.name ? { name: clip(inp.name, 80) } : {}),
            ...(id ? { id: clip(id, 80) } : {}),
            ...(testId ? { testId: clip(testId, 80) } : {}),
            ...(inp.placeholder ? { placeholder: clip(norm(inp.placeholder), 80) } : {}),
            ...(labelText ? { label: clip(norm(labelText), 80) } : {}),
            ...(widget ? { widget } : {}),
            ...(options?.length ? { options } : {}),
            ...(inp.required ? { required: true } : {}),
            ...(inp.disabled ? { disabled: true } : {}),
          }
        })

      const getIconHint = (el: Element) => {
        const aria = el.getAttribute('aria-label') || el.getAttribute('title') || ''
        if (aria) return norm(aria)
        const imgAlt = el.querySelector('img[alt]')?.getAttribute('alt') || ''
        if (imgAlt) return norm(imgAlt)
        const svg = el.querySelector('svg')
        const svgHint = svg?.getAttribute('aria-label') || svg?.getAttribute('data-icon') || ''
        if (svgHint) return norm(svgHint)
        const iconEl = el.querySelector('i[class], span[class*="icon" i], span[class*="fa-" i]')
        const iconCls = iconEl && typeof (iconEl as HTMLElement).className === 'string'
          ? (iconEl as HTMLElement).className
          : ''
        const iconMatch = iconCls.match(/\b(?:fa|bi|mdi|ti|icon)-([a-z0-9-]+)\b/i)
        if (iconMatch) return `icon:${iconMatch[1]}`
        const selfMeta = `${el.id || ''} ${typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''}`
        const metaMatch = selfMeta.match(/\b(bell|noti[a-z]*|alert|launcher|grid|apps?|switch[a-z]*|profile|user|settings?)\b/i)
        return metaMatch ? `icon:${metaMatch[1].toLowerCase()}` : ''
      }

      const seenBtns = new Set<string>()
      const allButtons = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"], span[id]:has(svg), div[id]:has(> i > svg)'))
        .filter(visible)
        .map((el) => {
          const btn = el as HTMLButtonElement | HTMLInputElement
          const text =
            el.tagName.toLowerCase() === 'input'
              ? (el as HTMLInputElement).value
              : norm(el.textContent || '')
          const finalText = clip(text || getIconHint(el), 80)
          const testId = getTestId(el)
          return {
            text: finalText,
            ...(btn.type ? { type: btn.type } : {}),
            ...(btn.id ? { id: clip(btn.id, 80) } : {}),
            ...(btn.name ? { name: clip(btn.name, 80) } : {}),
            ...(testId ? { testId: clip(testId, 80) } : {}),
          }
        })
        .filter((b) => {
          if (!b.text) return false
          const k = `${b.text}|${b.id || ''}|${b.name || ''}`
          if (seenBtns.has(k)) return false
          seenBtns.add(k)
          return true
        })

      const isNavSubLink = (el: Element) => {
        const href = (el.getAttribute('href') || '').trim()
        if (!href) return false
        if (href === '#' || href.startsWith('javascript:')) {
          return Boolean(el.closest('.switcher, [id*="switch" i], .dropdown-menu, ul ul, .sub-menu, .submenu'))
        }
        return Boolean(el.closest('ul ul, .nav-second-level, .sub-menu, .submenu, .treeview-menu, .collapse, .dropdown-menu, .switcher, aside, nav'))
      }

      const seenLinks = new Set<string>()
      const allLinks = Array.from(document.querySelectorAll('a[href]'))
        .filter((el) => visible(el) || isNavSubLink(el))
        .map((el) => {
          const rawHref = el.getAttribute('href') || ''
          let pathname = rawHref
          try {
            const u = new URL(rawHref, window.location.href)
            if (u.host !== window.location.host) return null
            pathname = u.pathname
          } catch {
            return null
          }
          const testId = getTestId(el)
          let group = ''
          const subContainer = el.closest('ul ul, .nav-second-level, .sub-menu, .submenu, .treeview-menu, .collapse, .dropdown-menu, .switcher, [id*="switch" i]')
          if (subContainer) {
            const parentLi = subContainer.closest('li, .dropdown, .btn-group, span[id], div[id]')
            const trigger = parentLi?.querySelector(':scope > a, :scope > button, :scope > span, :scope > div')
            if (trigger && trigger !== el) {
              group = clip(norm(trigger.textContent || '') || getIconHint(trigger) || parentLi?.id || '', 40)
            } else if (parentLi?.id) {
              group = clip(parentLi.id, 40)
            }
          }
          const linkText = clip(norm(el.textContent || '') || getIconHint(el), 80)
          return {
            text: linkText,
            href: clip(pathname, 120),
            ...(testId ? { testId: clip(testId, 80) } : {}),
            ...(group ? { group } : {}),
          }
        })
        .filter((l): l is NonNullable<typeof l> => {
          if (!l || !l.text || !l.href) return false
          if (l.href.startsWith('javascript:') && !l.group) return false
          const k = `${l.text}|${l.href}`
          if (seenLinks.has(k)) return false
          seenLinks.add(k)
          return true
        })

      const iframes = Array.from(document.querySelectorAll('iframe'))
      const hasCaptcha = iframes.some((f) => /recaptcha|hcaptcha|turnstile|captcha/i.test(f.src || ''))
      const hasCookieBanner = Boolean(
        document.querySelector('[id*="cookie" i], [class*="cookie" i], [aria-label*="cookie" i]')
      )

      return {
        title: clip(norm(document.title || ''), 120),
        headings: allHeadings.slice(0, 12),
        inputs: allInputs.slice(0, 20),
        buttons: allButtons.slice(0, 15),
        links: allLinks.slice(0, 20),
        obstacles: { hasCaptcha, hasCookieBanner, iframeCount: iframes.length },
        truncated: {
          headings: allHeadings.length > 12,
          inputs: allInputs.length > 20,
          buttons: allButtons.length > 15,
          links: allLinks.length > 20,
        },
      }
    }),
    page.locator('body').ariaSnapshot().catch(() => ''),
  ])

  const ariaSnapshot = rawAria ? (rawAria.length > 3000 ? `${rawAria.slice(0, 3000)}\n…` : rawAria) : undefined
  return {
    ...domData,
    ...(ariaSnapshot ? { ariaSnapshot } : {}),
  }
}

export interface AuthenticatedInspectOptions {
  baseUrl: string
  loginUrl: string
  vault: SecretVault
  usernameKey: string
  passwordKey: string
  usernameLabel?: string
  submitLabel?: string
  modulePaths?: string[]
  timeoutMs?: number
  signal?: AbortSignal
  allowPrivate?: boolean
  ignoreHTTPSErrors?: boolean
}

export type AuthenticatedInspectResult =
  | { ok: true; pages: InspectedPage[]; loggedIn: boolean; storageState?: any }
  | { ok: false; reason: string; detail?: string }

/**
 * Safely logs in once using SecretVault (read-only except login POST) and inspects
 * the login page, post-login landing page, and up to 4 relevant module pages.
 */
/** Shared helper to fill and submit a standard login form on the current page. */
export async function submitLoginForm(
  page: Page,
  opts: { username: string; password: string; submitLabel?: string; timeoutMs?: number }
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 8000
  const userLoc = page
    .locator(
      'input[type="email"], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[type="text"]'
    )
    .first()
  const passLoc = page.locator('input[type="password"]').first()

  await userLoc.waitFor({ state: 'visible', timeout: 3000 })
  await userLoc.fill(opts.username)
  const passVisible = await passLoc.isVisible().catch(() => false)
  if (!passVisible) {
    const nextBtn = page
      .locator('button:has-text("Continue"), button:has-text("Next"), button[type="submit"], input[type="submit"]')
      .first()
    await nextBtn.click({ timeout: 4000 }).catch(() => {})
    await passLoc.waitFor({ state: 'visible', timeout: 4000 })
  } else {
    await passLoc.waitFor({ state: 'visible', timeout: 3000 })
  }
  await passLoc.fill(opts.password)

  const submitBtn = opts.submitLabel
    ? page
        .getByRole('button', { name: opts.submitLabel, exact: false })
        .or(page.locator('button[type="submit"], input[type="submit"]'))
        .first()
    : page.locator('button[type="submit"], input[type="submit"], button').first()

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {}),
    submitBtn.click({ timeout: 4000 }),
  ])
  await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {})
}

export async function inspectAuthenticatedSite(
  opts: AuthenticatedInspectOptions
): Promise<AuthenticatedInspectResult> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  if (opts.signal?.aborted) return { ok: false, reason: 'cancelled', detail: 'Inspection cancelled' }

  let baseParsed: URL
  let loginParsed: URL
  try {
    baseParsed = await assertSafeTarget(opts.baseUrl, { allowPrivate: opts.allowPrivate })
    loginParsed = await assertSafeTarget(opts.loginUrl, { allowPrivate: opts.allowPrivate })
  } catch (err: any) {
    return { ok: false, reason: 'unsafe_target', detail: err?.message }
  }

  const allowedHosts = new Set([baseParsed.host, loginParsed.host])
  const loginPathNorm = loginParsed.pathname.replace(/\/{2,}/g, '/')
  let context: Awaited<ReturnType<Browser['newContext']>> | undefined

  const hardSignal = AbortSignal.any(
    [opts.signal, AbortSignal.timeout(timeoutMs * 3 + 5000)].filter(Boolean) as AbortSignal[]
  )
  const onHardAbort = () => {
    void context?.close().catch(() => {})
  }
  hardSignal.addEventListener('abort', onHardAbort, { once: true })

  try {
    const browser = await getSharedBrowser()
    context = await browser.newContext({
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: { width: 1280, height: 800 },
      userAgent: process.env.PLAYWRIGHT_USER_AGENT || DEFAULT_USER_AGENT,
      locale: 'en-US',
      timezoneId: 'UTC',
      ignoreHTTPSErrors: opts.ignoreHTTPSErrors ?? false,
    })
    await context.addInitScript('window.__name = window.__name || function(t){ return t; };')

    // Read-only except login POST on allowed hosts
    await context.route('**/*', (route) => {
      const req = route.request()
      const u = new URL(req.url())
      if (!allowedHosts.has(u.host)) return route.abort('blockedbyclient')
      if (['image', 'media', 'font'].includes(req.resourceType())) return route.abort('blockedbyclient')
      const reqPath = u.pathname.replace(/\/{2,}/g, '/')
      const isLoginPost = req.method() === 'POST' && (reqPath === loginPathNorm || reqPath.includes('login'))
      if (req.method() !== 'GET' && req.method() !== 'HEAD' && !isLoginPost) {
        return route.abort('blockedbyclient')
      }
      return route.continue()
    })

    const page = await context.newPage()
    page.setDefaultTimeout(timeoutMs)

    const pages: InspectedPage[] = []
    const visitedPaths = new Set<string>()
    const capture = async (statusCode = 200) => {
      const u = new URL(page.url())
      const normPath = u.pathname.replace(/\/{2,}/g, '/')
      if (visitedPaths.has(normPath)) return
      visitedPaths.add(normPath)
      const data = await extractDomFromPage(page)
      pages.push({
        url: u.toString(),
        pathname: normPath,
        status: statusCode,
        loadMs: 0,
        ...data,
      })
    }

    // 1. Open and capture login page
    const loginRes = await page.goto(loginParsed.toString(), { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await page.waitForSelector('input[type="password"], form', { timeout: 2500 }).catch(() => {})
    await capture(loginRes?.status() ?? 200)

    // 2. Perform login using SecretVault
    let loggedIn = false
    try {
      const usernameVal = opts.vault.resolve(`{{secret:${opts.usernameKey}}}`)
      const passwordVal = opts.vault.resolve(`{{secret:${opts.passwordKey}}}`)

      await submitLoginForm(page, {
        username: usernameVal,
        password: passwordVal,
        submitLabel: opts.submitLabel,
        timeoutMs,
      })

      const postPath = new URL(page.url()).pathname.replace(/\/{2,}/g, '/')
      if (postPath !== loginPathNorm) {
        loggedIn = true
        await capture(200)
      }
    } catch {
      // Login attempt failed or already logged in; continue with whatever we captured
    }

    // 3. Visit up to 4 module pages if logged in
    if (loggedIn && opts.modulePaths?.length) {
      const candidates = [...new Set(opts.modulePaths.map((p) => p.trim()).filter(Boolean))].slice(0, 4)
      for (const rawPath of candidates) {
        if (opts.signal?.aborted) break
        try {
          const target = new URL(rawPath, baseParsed)
          if (!allowedHosts.has(target.host)) continue
          const norm = target.pathname.replace(/\/{2,}/g, '/')
          if (visitedPaths.has(norm)) continue
          const res = await page.goto(target.toString(), { waitUntil: 'domcontentloaded', timeout: timeoutMs })
          const st = res?.status() ?? 0
          if (st > 0 && st < 400) {
            await capture(st)
          }
        } catch {
          // Skip unreachable module page
        }
      }
    }

    const storageState = loggedIn
      ? await context.storageState().catch(() => undefined)
      : undefined
    return { ok: true, pages, loggedIn, storageState }
  } catch (err: any) {
    if (opts.signal?.aborted) return { ok: false, reason: 'cancelled', detail: 'Inspection cancelled' }
    return { ok: false, reason: 'navigation_failed', detail: String(err?.message || err).split('\n')[0] }
  } finally {
    hardSignal.removeEventListener('abort', onHardAbort)
    await context?.close().catch(() => {})
  }
}
