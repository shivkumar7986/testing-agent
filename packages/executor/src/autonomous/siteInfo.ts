/**
 * @file Passive Site Info Telemetry Extractor & Summary Builder
 *
 * **Purpose:**
 * Collects lightweight, non-blocking performance timings, factual technology fingerprints,
 * and security/readiness checks during an existing Playwright run (zero extra navigations,
 * zero `response.body()` reads, and zero cookie-value or credential exposure).
 *
 * **Key Contents:**
 * - `PageSiteSignals`: DOM + Performance API snapshot captured via `page.evaluate`.
 * - `SafeCookieMeta`: Cookie name and security flags ONLY (`httpOnly`, `secure`) — never values.
 * - `capturePageSiteSignals`: Non-blocking browser telemetry extraction.
 * - `captureSafeCookieFlags`: Non-blocking `context.cookies()` metadata extraction.
 * - `mergeSiteTelemetry`: Combines passive network telemetry across one or more pages/tabs.
 * - `buildSiteInfoSummary`: Deterministic assembler producing a validated `SiteInfoSummary`.
 */
import type { BrowserContext, Page } from 'playwright'
import type { SiteInfoSpeedStatus, SiteInfoSummary } from '@testing-agent/shared'
import type { SecretVault } from '../index'
import type { MainDocumentCapture, SiteFailedRequestRecord, SiteTelemetryData } from './telemetry'

export interface PageSiteSignals {
  url: string
  navUrl: string
  fullLoadMs: number | null
  ttfbMs: number | null
  navBytes: number
  resources: Array<{
    name: string
    transferSize: number
    encodedBodySize: number
  }>
  hasMobileViewport: boolean
  generator: string | null
  brokenImages: string[]
  tech: {
    nextJs: boolean
    nuxt: boolean
    remix: boolean
    gatsby: boolean
    svelteKit: boolean
    wordPress: boolean
    drupal: boolean
    shopify: boolean
    laravelLivewire: boolean
    react: boolean
    vue: boolean
    angular: boolean
    angularVersion: string | null
    svelte: boolean
    jqueryVersion: string | null
    alpine: boolean
    htmx: boolean
    tailwind: boolean
    bootstrap: boolean
    mui: boolean
    chakra: boolean
    antDesign: boolean
    spaRootMount: boolean
  }
}

/** Cookie name + security flags ONLY. Cookie values are intentionally excluded. */
export interface SafeCookieMeta {
  name: string
  domain: string
  httpOnly: boolean
  secure: boolean
}

const LOGIN_PATH_RE = /\/(?:log[-_]?in|sign[-_]?in|auth(?:\/|$)|oauth)(?:\/|$|\?)/i
const SESSION_COOKIE_RE =
  /sess|sid|auth|token|jwt|login|laravel|ci_session|connect\.sid|phpsessid|jsessionid|asp\.net|remember/i

function stripQueryAndHash(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return `${u.origin}${u.pathname === '/' ? '' : u.pathname}`
  } catch {
    const q = rawUrl.indexOf('?')
    const h = rawUrl.indexOf('#')
    const end = q >= 0 && h >= 0 ? Math.min(q, h) : q >= 0 ? q : h
    return end >= 0 ? rawUrl.slice(0, end) : rawUrl
  }
}

function isLoginLikeUrl(rawUrl: string): boolean {
  try {
    return LOGIN_PATH_RE.test(new URL(rawUrl).pathname)
  } catch {
    return LOGIN_PATH_RE.test(rawUrl)
  }
}

/**
 * Extracts `PerformanceNavigationTiming`, `PerformanceResourceTiming`, viewport metadata,
 * broken images, and factual DOM technology fingerprints from `page` in a single evaluate call.
 * Always non-blocking and returns `null` if the page is closed or navigation destroyed context.
 */
export async function capturePageSiteSignals(page: Page): Promise<PageSiteSignals | null> {
  try {
    if (page.isClosed()) return null
    const rawUrl = page.url()
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null

    const result = await page.evaluate(() => {
      const navEntries = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
      const nav = navEntries && navEntries.length > 0 ? navEntries[0] : null

      let fullLoadMs: number | null = null
      let ttfbMs: number | null = null
      let navBytes = 0
      let navUrl = window.location.href

      if (nav) {
        if (nav.name) navUrl = nav.name
        const rawLoad =
          nav.loadEventEnd > 0
            ? nav.loadEventEnd - nav.startTime
            : nav.domContentLoadedEventEnd > 0
              ? nav.domContentLoadedEventEnd - nav.startTime
              : null
        if (rawLoad !== null && Number.isFinite(rawLoad) && rawLoad > 0 && rawLoad < 300_000) {
          fullLoadMs = Math.round(rawLoad)
        }
        const rawTtfb =
          nav.responseStart > 0 && nav.requestStart >= 0
            ? nav.responseStart - nav.requestStart
            : null
        if (rawTtfb !== null && Number.isFinite(rawTtfb) && rawTtfb > 0 && rawTtfb < 120_000) {
          ttfbMs = Math.round(rawTtfb)
        }
        const rawNavBytes =
          nav.transferSize > 0
            ? nav.transferSize
            : nav.encodedBodySize > 0
              ? nav.encodedBodySize
              : 0
        if (Number.isFinite(rawNavBytes) && rawNavBytes > 0) {
          navBytes = Math.round(rawNavBytes)
        }
      }

      const resEntries = (
        performance.getEntriesByType('resource') as PerformanceResourceTiming[]
      ).slice(0, 400)
      const resources = resEntries.map((r) => ({
        name: typeof r.name === 'string' ? r.name : '',
        transferSize:
          Number.isFinite(r.transferSize) && r.transferSize > 0 ? Math.round(r.transferSize) : 0,
        encodedBodySize:
          Number.isFinite(r.encodedBodySize) && r.encodedBodySize > 0
            ? Math.round(r.encodedBodySize)
            : 0,
      }))

      const vpMeta =
        document.querySelector('meta[name="viewport" i]')?.getAttribute('content')?.trim() || ''
      const hasMobileViewport = vpMeta.length > 0 && /width\s*=/i.test(vpMeta)

      const generator =
        document.querySelector('meta[name="generator" i]')?.getAttribute('content')?.trim() || null

      const brokenImages: string[] = []
      for (const img of Array.from(document.querySelectorAll('img')).slice(0, 200)) {
        const src = (img.currentSrc || img.getAttribute('src') || '').trim()
        if (!src || src.startsWith('data:')) continue
        if (img.complete && img.naturalWidth === 0) {
          brokenImages.push(src)
        }
      }

      const w = window as unknown as Record<string, any>
      const nextJs = Boolean(
        document.getElementById('__NEXT_DATA__') || w.__NEXT_DATA__ || w.__next_f
      )
      const nuxt = Boolean(w.__NUXT__ || document.getElementById('__nuxt'))
      const remix = Boolean(w.__remixContext)
      const gatsby = Boolean(document.getElementById('___gatsby'))
      const svelteKit = Boolean(
        document.querySelector('[data-sveltekit-hydrate], script[data-sveltekit-fetched]')
      )
      const wordPress = Boolean(
        document.querySelector(
          'link[href*="wp-content"], script[src*="wp-content"], link[href*="wp-includes"]'
        )
      )
      const drupal = Boolean(
        w.Drupal || document.querySelector('meta[name="Generator" i][content*="Drupal" i]')
      )
      const shopify = Boolean(w.Shopify)
      const laravelLivewire = Boolean(w.Livewire || document.querySelector('[wire\\:id]'))

      const hasReactFiberOn = (el: Element | null): boolean => {
        if (!el) return false
        return Object.keys(el).some(
          (k) =>
            k.startsWith('__reactContainer') ||
            k.startsWith('__reactFiber') ||
            k.startsWith('__reactProps')
        )
      }
      const rootCandidate =
        document.getElementById('root') ||
        document.getElementById('__next') ||
        document.getElementById('app') ||
        document.body?.firstElementChild ||
        null

      const react = Boolean(
        nextJs ||
          remix ||
          gatsby ||
          w.React ||
          w.__REACT_DEVTOOLS_GLOBAL_HOOK__?.renderers?.size > 0 ||
          document.querySelector('[data-reactroot]') ||
          hasReactFiberOn(rootCandidate) ||
          hasReactFiberOn(document.body?.firstElementChild || null)
      )

      const vueRoot = document.getElementById('app') || document.getElementById('__nuxt') || rootCandidate
      const vue = Boolean(
        nuxt ||
          w.Vue ||
          w.__VUE__ ||
          document.querySelector('[data-v-app]') ||
          (vueRoot && ((vueRoot as any).__vue_app__ || (vueRoot as any).__vue__))
      )

      const ngEl = document.querySelector('[ng-version]')
      const rawNgVer = ngEl?.getAttribute('ng-version')?.trim() || null
      const angularVersion =
        rawNgVer && /^\d+(?:\.\d+)?/.test(rawNgVer) ? rawNgVer.split('.')[0] : null
      const angular = Boolean(ngEl || w.ng || document.querySelector('app-root'))

      const svelte = Boolean(svelteKit || document.querySelector('[class*="svelte-"]'))

      const rawJq = w.jQuery?.fn?.jquery || w.$?.fn?.jquery
      let jqueryVersion: string | null = null
      if (typeof rawJq === 'string' && /^\d+\.\d+/.test(rawJq.trim())) {
        const parts = rawJq.trim().split('.')
        jqueryVersion = `${parts[0]}.${parts[1]}`
      } else if (typeof w.jQuery === 'function') {
        jqueryVersion = ''
      }

      const alpine = Boolean(w.Alpine)
      const htmx = Boolean(w.htmx)

      // Tailwind detection: check computed --tw-* custom properties or distinct Tailwind utility classes
      let tailwind = false
      try {
        const rootStyle = window.getComputedStyle(document.documentElement)
        const bodyStyle = document.body ? window.getComputedStyle(document.body) : null
        const hasTwVar =
          Boolean(rootStyle.getPropertyValue('--tw-ring-offset-shadow').trim()) ||
          Boolean(rootStyle.getPropertyValue('--tw-translate-x').trim()) ||
          Boolean(bodyStyle?.getPropertyValue('--tw-ring-offset-shadow').trim()) ||
          Boolean(bodyStyle?.getPropertyValue('--tw-translate-x').trim())
        if (hasTwVar) {
          tailwind = true
        } else {
          // Check stylesheet rules for --tw- variables or sample utility tokens
          const twPatterns = [
            /(?:^|\s)(?:sm|md|lg|xl|2xl):/,
            /(?:^|\s)(?:px|py|mx|my|gap|space-y|space-x)-\d/,
            /(?:^|\s)(?:rounded-(?:md|lg|xl|full)|tracking-tight|tabular-nums)/,
            /(?:^|\s)(?:bg|text|border)-(?:slate|gray|zinc|neutral|emerald|rose|amber|indigo|sky)-\d{2,3}/,
          ]
          let matchedPatternBits = 0
          let twElCount = 0
          for (const el of Array.from(document.querySelectorAll('[class]')).slice(0, 120)) {
            const cls = typeof el.className === 'string' ? el.className : ''
            if (!cls) continue
            let elHit = false
            for (let i = 0; i < twPatterns.length; i++) {
              if (twPatterns[i].test(cls)) {
                matchedPatternBits |= 1 << i
                elHit = true
              }
            }
            if (elHit) twElCount++
          }
          const distinctGroups =
            (matchedPatternBits & 1 ? 1 : 0) +
            (matchedPatternBits & 2 ? 1 : 0) +
            (matchedPatternBits & 4 ? 1 : 0) +
            (matchedPatternBits & 8 ? 1 : 0)
          if (distinctGroups >= 3 && twElCount >= 5) {
            tailwind = true
          }
        }
      } catch {
        tailwind = false
      }

      let bootstrap = false
      try {
        const rootStyle = window.getComputedStyle(document.documentElement)
        bootstrap = Boolean(
          w.bootstrap ||
            rootStyle.getPropertyValue('--bs-body-font-family').trim() ||
            rootStyle.getPropertyValue('--bs-primary').trim() ||
            document.querySelector('link[href*="bootstrap" i], script[src*="bootstrap" i]')
        )
      } catch {
        bootstrap = false
      }

      const mui = Boolean(
        document.querySelector('[class*="MuiBox-root"], [class*="MuiButton-root"], [class*="MuiTypography-root"]')
      )
      const chakra = Boolean(document.querySelector('[class*="chakra-"]'))
      const antDesign = Boolean(
        document.querySelector('[class*="ant-btn"], [class*="ant-layout"], [class*="ant-form"]')
      )

      const spaRootMount = Boolean(
        (document.getElementById('root') && hasReactFiberOn(document.getElementById('root'))) ||
          (document.getElementById('app') &&
            (hasReactFiberOn(document.getElementById('app')) ||
              Boolean((document.getElementById('app') as any)?.__vue_app__) ||
              Boolean((document.getElementById('app') as any)?.__vue__))) ||
          Boolean(document.querySelector('app-root[ng-version]'))
      )

      return {
        url: window.location.href,
        navUrl,
        fullLoadMs,
        ttfbMs,
        navBytes,
        resources,
        hasMobileViewport,
        generator,
        brokenImages,
        tech: {
          nextJs,
          nuxt,
          remix,
          gatsby,
          svelteKit,
          wordPress,
          drupal,
          shopify,
          laravelLivewire,
          react,
          vue,
          angular,
          angularVersion,
          svelte,
          jqueryVersion,
          alpine,
          htmx,
          tailwind,
          bootstrap,
          mui,
          chakra,
          antDesign,
          spaRootMount,
        },
      }
    })

    return result
  } catch {
    return null
  }
}

/**
 * Reads cookie names and security flags (`httpOnly`, `secure`) from `context` without ever
 * retaining or exposing cookie values.
 */
export async function captureSafeCookieFlags(context: BrowserContext): Promise<SafeCookieMeta[]> {
  try {
    const rawCookies = await context.cookies()
    return rawCookies.map((c) => ({
      name: String(c.name || ''),
      domain: String(c.domain || ''),
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
    }))
  } catch {
    return []
  }
}

/** Merges passive `SiteTelemetryData` snapshots from one or more pages/tabs opened during a run. */
export function mergeSiteTelemetry(list: SiteTelemetryData[]): SiteTelemetryData {
  let mainDoc: MainDocumentCapture | null = null
  const contentLengthByUrl: Record<string, number> = {}
  const apiDurationsMs: number[] = []
  let totalResponses = 0
  let mainDocNavigations = 0
  const failedMap = new Map<string, SiteFailedRequestRecord>()

  for (const item of list) {
    if (item.mainDoc) {
      if (!mainDoc || (isLoginLikeUrl(mainDoc.url) && !isLoginLikeUrl(item.mainDoc.url))) {
        mainDoc = item.mainDoc
      }
    }
    for (const [k, v] of Object.entries(item.contentLengthByUrl)) {
      if (contentLengthByUrl[k] === undefined && Object.keys(contentLengthByUrl).length < 500) {
        contentLengthByUrl[k] = v
      }
    }
    for (const d of item.apiDurationsMs) {
      if (apiDurationsMs.length < 500) apiDurationsMs.push(d)
    }
    totalResponses += item.totalResponses
    mainDocNavigations += item.mainDocNavigations
    for (const f of item.failedAssets) {
      const key = `${f.method}|${f.url}|${f.status}`
      if (!failedMap.has(key)) failedMap.set(key, f)
    }
  }

  return {
    mainDoc,
    contentLengthByUrl,
    apiDurationsMs,
    totalResponses,
    mainDocNavigations,
    failedAssets: Array.from(failedMap.values()),
  }
}

function deriveSpeedStatus(fullLoadMs: number | null): SiteInfoSpeedStatus {
  if (fullLoadMs === null || !Number.isFinite(fullLoadMs) || fullLoadMs <= 0) return 'unknown'
  if (fullLoadMs < 2000) return 'fast'
  if (fullLoadMs <= 3500) return 'moderate'
  return 'slow'
}

function detectBackendLanguage(
  headers: Record<string, string>,
  cookieNames: string[],
  mergedTech: PageSiteSignals['tech'] | null
): string {
  const poweredBy = headers['x-powered-by'] || ''
  const server = headers['server'] || ''
  const aspNetVer = headers['x-aspnet-version'] || ''

  const phpMatch = poweredBy.match(/\bphp(?:\/(\d+\.\d+))?/i)
  if (phpMatch) {
    return phpMatch[1] ? `PHP ${phpMatch[1]}` : 'PHP'
  }
  if (/\bexpress\b|\bnode\.?js\b|\bnext\.?js\b|\bfastify\b|\bkoa\b/i.test(poweredBy)) {
    return 'Node.js'
  }
  if (/\basp\.net\b/i.test(poweredBy) || aspNetVer) {
    return aspNetVer && /^\d+\.\d+/.test(aspNetVer) ? `.NET ${aspNetVer.split('.').slice(0, 2).join('.')}` : '.NET'
  }
  if (/\bphusion\s*passenger\b|\bruby\b/i.test(poweredBy)) return 'Ruby'
  if (/\bpython\b|\bdjango\b|\bflask\b/i.test(poweredBy)) return 'Python'
  if (/\bservlet\b|\bjsp\b|\bjava\b/i.test(poweredBy)) return 'Java'

  if (/\b(werkzeug|gunicorn|uvicorn|daphne|hypercorn)\b/i.test(server)) return 'Python'
  if (/\bkestrel\b|\bmicrosoft-iis\b/i.test(server)) return '.NET'
  if (/\b(tomcat|jetty|glassfish|wildfly)\b/i.test(server)) return 'Java'
  if (/\b(puma|unicorn|passenger)\b/i.test(server)) return 'Ruby'
  if (/\bcowboy\b/i.test(server)) return 'Elixir / Erlang'

  const lowerCookies = cookieNames.map((n) => n.toLowerCase())
  if (
    lowerCookies.some(
      (n) =>
        n === 'phpsessid' ||
        n === 'laravel_session' ||
        n === 'ci_session' ||
        n === 'cakephp' ||
        n.startsWith('wordpress_logged_in_') ||
        n.startsWith('wp-settings-')
    )
  ) {
    return 'PHP'
  }
  if (lowerCookies.some((n) => n === 'connect.sid')) return 'Node.js'
  if (lowerCookies.some((n) => n === 'jsessionid')) return 'Java'
  if (lowerCookies.some((n) => n === 'asp.net_sessionid' || n.startsWith('.aspnetcore.'))) return '.NET'
  if (lowerCookies.some((n) => n === '_rails_session')) return 'Ruby'

  if (mergedTech?.wordPress || mergedTech?.drupal || mergedTech?.laravelLivewire) {
    return 'PHP'
  }

  return 'Not exposed'
}

function detectFrameworkCms(
  headers: Record<string, string>,
  cookieNames: string[],
  mergedTech: PageSiteSignals['tech'] | null,
  generator: string | null
): string {
  const poweredBy = headers['x-powered-by'] || ''
  const lowerCookies = cookieNames.map((n) => n.toLowerCase())

  if (mergedTech?.nextJs || /\bnext\.?js\b/i.test(poweredBy) || headers['x-nextjs-cache']) {
    return 'Next.js'
  }
  if (mergedTech?.nuxt) return 'Nuxt'
  if (mergedTech?.remix) return 'Remix'
  if (mergedTech?.gatsby) return 'Gatsby'
  if (mergedTech?.svelteKit) return 'SvelteKit'

  if (
    lowerCookies.includes('laravel_session') ||
    mergedTech?.laravelLivewire ||
    (lowerCookies.includes('xsrf-token') && lowerCookies.some((n) => n.endsWith('_session')))
  ) {
    return 'Laravel'
  }
  if (lowerCookies.includes('ci_session')) return 'CodeIgniter'
  if (
    mergedTech?.wordPress ||
    lowerCookies.some((n) => n.startsWith('wordpress_logged_in_') || n.startsWith('wp-settings-')) ||
    (generator && /\bwordpress\b/i.test(generator))
  ) {
    const wpVer = generator?.match(/wordpress\s+(\d+\.\d+(?:\.\d+)?)/i)?.[1]
    return wpVer ? `WordPress ${wpVer}` : 'WordPress'
  }
  if (mergedTech?.drupal || headers['x-drupal-cache'] || (generator && /\bdrupal\b/i.test(generator))) {
    return 'Drupal'
  }
  if (mergedTech?.shopify || headers['x-shopify-stage']) return 'Shopify'
  if (lowerCookies.includes('cakephp')) return 'CakePHP'
  if (lowerCookies.includes('_rails_session')) return 'Ruby on Rails'
  if (/\bexpress\b/i.test(poweredBy) || lowerCookies.includes('connect.sid')) return 'Express'

  if (generator) {
    const knownGen = generator.match(
      /\b(Joomla!?|Ghost|Wix\.com|Squarespace|Webflow|Hugo|Jekyll|Magento|PrestaShop|TYPO3|Astro)\b/i
    )
    if (knownGen) return knownGen[1].replace(/!$/, '')
  }

  return 'Not detected'
}

function detectFrontend(mergedTech: PageSiteSignals['tech'] | null): string {
  if (!mergedTech) return 'Standard HTML/JS'
  const parts: string[] = []
  const add = (label: string) => {
    if (!parts.includes(label)) parts.push(label)
  }

  if (mergedTech.react) add('React')
  if (mergedTech.vue) add('Vue')
  if (mergedTech.angular) {
    add(mergedTech.angularVersion ? `Angular ${mergedTech.angularVersion}` : 'Angular')
  }
  if (mergedTech.svelte) add('Svelte')
  if (mergedTech.jqueryVersion !== null) {
    add(mergedTech.jqueryVersion ? `jQuery ${mergedTech.jqueryVersion}` : 'jQuery')
  }
  if (mergedTech.alpine) add('Alpine.js')
  if (mergedTech.htmx) add('HTMX')

  if (mergedTech.tailwind) add('Tailwind CSS')
  if (mergedTech.bootstrap) add('Bootstrap')
  if (mergedTech.mui) add('MUI')
  if (mergedTech.chakra) add('Chakra UI')
  if (mergedTech.antDesign) add('Ant Design')

  return parts.length > 0 ? parts.join(' + ') : 'Standard HTML/JS'
}

function detectServerCdn(headers: Record<string, string>): string {
  const parts: string[] = []
  const add = (label: string) => {
    if (label && !parts.some((p) => p.toLowerCase() === label.toLowerCase())) {
      parts.push(label)
    }
  }

  const rawServer = (headers['server'] || '').trim()
  if (rawServer) {
    if (/nginx/i.test(rawServer)) add('Nginx')
    else if (/apache/i.test(rawServer)) add('Apache')
    else if (/litespeed/i.test(rawServer)) add('LiteSpeed')
    else if (/caddy/i.test(rawServer)) add('Caddy')
    else if (/microsoft-iis/i.test(rawServer)) add('IIS')
    else if (/openresty/i.test(rawServer)) add('OpenResty')
    else if (/cloudflare/i.test(rawServer)) add('Cloudflare')
    else if (/vercel/i.test(rawServer)) add('Vercel')
    else if (/netlify/i.test(rawServer)) add('Netlify')
    else if (/envoy/i.test(rawServer)) add('Envoy')
    else if (/gunicorn/i.test(rawServer)) add('Gunicorn')
    else if (/uvicorn/i.test(rawServer)) add('Uvicorn')
    else if (/werkzeug/i.test(rawServer)) add('Werkzeug')
    else if (/kestrel/i.test(rawServer)) add('Kestrel')
    else if (/tomcat/i.test(rawServer)) add('Tomcat')
    else if (/jetty/i.test(rawServer)) add('Jetty')
    else if (/amazons3/i.test(rawServer)) add('Amazon S3')
    else if (/gws|gse|esf/i.test(rawServer)) add(rawServer.split('/')[0])
    else {
      const token = rawServer.split(/[\s/]+/)[0]
      if (token && token.length <= 32) add(token)
    }
  }

  if (headers['cf-ray']) add('Cloudflare')
  if (headers['x-vercel-id']) add('Vercel')
  if (headers['x-netlify-request-id']) add('Netlify')
  if (headers['x-amz-cf-id']) add('CloudFront')
  if (headers['x-fastly-request-id']) add('Fastly')
  if (headers['fly-request-id']) add('Fly.io')

  return parts.length > 0 ? parts.join(' · ') : 'Not exposed'
}

function detectRenderingMode(
  mergedTech: PageSiteSignals['tech'] | null,
  frameworkCms: string,
  backendLanguage: string,
  mainDocNavigations: number
): string {
  const isMetaSsr =
    mergedTech?.nextJs ||
    mergedTech?.nuxt ||
    mergedTech?.remix ||
    mergedTech?.svelteKit ||
    mergedTech?.gatsby
  if (isMetaSsr) return 'Hybrid / Unknown'

  const isTraditionalSsr =
    /^(Laravel|CodeIgniter|WordPress|Drupal|CakePHP|Ruby on Rails)/i.test(frameworkCms) ||
    /^(PHP|\.NET|Java|Ruby|Python)/i.test(backendLanguage)

  const hasSpaFramework = Boolean(
    mergedTech && (mergedTech.react || mergedTech.vue || mergedTech.angular || mergedTech.svelte)
  )

  if (hasSpaFramework && mergedTech?.spaRootMount && !isTraditionalSsr) {
    return 'Client-Side (SPA)'
  }
  if (isTraditionalSsr && !mergedTech?.spaRootMount) {
    return 'Multi-Page (SSR)'
  }
  if (mainDocNavigations >= 2 && !mergedTech?.spaRootMount) {
    return 'Multi-Page (SSR)'
  }
  if (hasSpaFramework && !isTraditionalSsr) {
    return 'Client-Side (SPA)'
  }
  return 'Hybrid / Unknown'
}

function summarizeCookies(cookies: SafeCookieMeta[], targetUrl: string): string {
  let targetHost = ''
  try {
    targetHost = new URL(targetUrl).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    targetHost = ''
  }

  const relevant = targetHost
    ? cookies.filter((c) => {
        const d = c.domain.toLowerCase().replace(/^\./, '').replace(/^www\./, '')
        return !d || targetHost === d || targetHost.endsWith(`.${d}`)
      })
    : cookies

  if (relevant.length === 0) return 'No cookies observed'

  const sessionCookies = relevant.filter((c) => SESSION_COOKIE_RE.test(c.name))
  const inspected = sessionCookies.length > 0 ? sessionCookies : relevant

  const missingHttpOnly = inspected.some((c) => !c.httpOnly)
  const missingSecure = inspected.some((c) => !c.secure)

  if (!missingHttpOnly && !missingSecure) return 'HttpOnly · Secure'
  if (!missingHttpOnly && missingSecure) return 'Missing Secure flag'
  if (missingHttpOnly && !missingSecure) return 'Missing HttpOnly flag'
  return 'Missing HttpOnly & Secure'
}

function summarizeBrokenAssets(
  brokenImageUrls: Set<string>,
  failedAssets: SiteFailedRequestRecord[]
): { brokenAssetCount: number; brokenAssetsSummary: string } {
  const brokenImages = new Set<string>()
  for (const raw of brokenImageUrls) {
    if (raw) brokenImages.add(stripQueryAndHash(raw))
  }

  const apiErrors = new Map<string, number>() // key -> status
  const otherAssetErrors = new Set<string>()

  for (const req of failedAssets) {
    const cleanUrl = stripQueryAndHash(req.url)
    const isImage =
      req.resourceType === 'image' ||
      /\.(png|jpe?g|gif|webp|svg|ico|avif)(\?|$)/i.test(cleanUrl)

    // Ignore third-party 4xx noise (e.g., ad/analytics blockers) unless it's an image or 5xx
    if (!req.sameOrigin && req.status >= 400 && req.status < 500 && !isImage) {
      continue
    }

    if (isImage) {
      brokenImages.add(cleanUrl)
    } else if (req.resourceType === 'fetch' || req.resourceType === 'xhr') {
      const key = `${req.method}|${cleanUrl}|${req.status}`
      apiErrors.set(key, req.status)
    } else {
      otherAssetErrors.add(`${cleanUrl}|${req.status}`)
    }
  }

  const brokenAssetCount = brokenImages.size + apiErrors.size + otherAssetErrors.size
  if (brokenAssetCount === 0) {
    return { brokenAssetCount: 0, brokenAssetsSummary: '0 broken' }
  }

  const parts: string[] = []
  if (brokenImages.size > 0) {
    parts.push(`${brokenImages.size} broken ${brokenImages.size === 1 ? 'image' : 'images'}`)
  }

  if (apiErrors.size > 0) {
    const statusCounts = new Map<number, number>()
    for (const status of apiErrors.values()) {
      statusCounts.set(status, (statusCounts.get(status) || 0) + 1)
    }
    const sortedStatuses = Array.from(statusCounts.entries()).sort((a, b) => b[0] - a[0])
    const shown = sortedStatuses.slice(0, 2)
    for (const [status, count] of shown) {
      parts.push(status > 0 ? `${count} API ${status}` : `${count} API network ${count === 1 ? 'error' : 'errors'}`)
    }
    const remainingApi = sortedStatuses.slice(2).reduce((acc, [, c]) => acc + c, 0)
    if (remainingApi > 0) {
      parts.push(`${remainingApi} more API ${remainingApi === 1 ? 'error' : 'errors'}`)
    }
  }

  if (otherAssetErrors.size > 0) {
    parts.push(`${otherAssetErrors.size} failed ${otherAssetErrors.size === 1 ? 'asset' : 'assets'}`)
  }

  return {
    brokenAssetCount,
    brokenAssetsSummary: parts.join(', '),
  }
}

function mergeTechSignals(signalsList: PageSiteSignals[]): PageSiteSignals['tech'] | null {
  if (signalsList.length === 0) return null
  const merged: PageSiteSignals['tech'] = {
    nextJs: false,
    nuxt: false,
    remix: false,
    gatsby: false,
    svelteKit: false,
    wordPress: false,
    drupal: false,
    shopify: false,
    laravelLivewire: false,
    react: false,
    vue: false,
    angular: false,
    angularVersion: null,
    svelte: false,
    jqueryVersion: null,
    alpine: false,
    htmx: false,
    tailwind: false,
    bootstrap: false,
    mui: false,
    chakra: false,
    antDesign: false,
    spaRootMount: false,
  }

  for (const s of signalsList) {
    const t = s.tech
    merged.nextJs ||= t.nextJs
    merged.nuxt ||= t.nuxt
    merged.remix ||= t.remix
    merged.gatsby ||= t.gatsby
    merged.svelteKit ||= t.svelteKit
    merged.wordPress ||= t.wordPress
    merged.drupal ||= t.drupal
    merged.shopify ||= t.shopify
    merged.laravelLivewire ||= t.laravelLivewire
    merged.react ||= t.react
    merged.vue ||= t.vue
    merged.angular ||= t.angular
    if (!merged.angularVersion && t.angularVersion) merged.angularVersion = t.angularVersion
    merged.svelte ||= t.svelte
    if (merged.jqueryVersion === null && t.jqueryVersion !== null) {
      merged.jqueryVersion = t.jqueryVersion
    } else if (merged.jqueryVersion === '' && t.jqueryVersion) {
      merged.jqueryVersion = t.jqueryVersion
    }
    merged.alpine ||= t.alpine
    merged.htmx ||= t.htmx
    merged.tailwind ||= t.tailwind
    merged.bootstrap ||= t.bootstrap
    merged.mui ||= t.mui
    merged.chakra ||= t.chakra
    merged.antDesign ||= t.antDesign
    merged.spaRootMount ||= t.spaRootMount
  }
  return merged
}

/**
 * Assembles a complete, secret-scrubbed `SiteInfoSummary` from passive network telemetry,
 * page performance/DOM snapshots, cookie flag metadata, and broken-image records.
 */
export function buildSiteInfoSummary(params: {
  targetUrl: string
  network: SiteTelemetryData
  signalsList: PageSiteSignals[]
  cookies: SafeCookieMeta[]
  brokenImages: Set<string>
  vault?: SecretVault
}): SiteInfoSummary {
  const { targetUrl, network, signalsList, cookies, brokenImages, vault } = params
  const scrub = (text: string): string => (vault ? vault.scrub(text) : text)

  // Prefer the first non-login snapshot with valid fullLoadMs, else the first snapshot with valid fullLoadMs, else first snapshot
  const perfSignals =
    signalsList.find((s) => s.fullLoadMs !== null && !isLoginLikeUrl(s.url)) ||
    signalsList.find((s) => s.fullLoadMs !== null) ||
    signalsList[0] ||
    null

  const cleanUrl = stripQueryAndHash(network.mainDoc?.url || perfSignals?.url || targetUrl)
  const fullLoadMs = perfSignals?.fullLoadMs ?? null
  const ttfbMs = perfSignals?.ttfbMs ?? null
  const speedStatus = deriveSpeedStatus(fullLoadMs)

  const validApiDurations = network.apiDurationsMs.filter(
    (d) => Number.isFinite(d) && d >= 0 && d < 120_000
  )
  const avgApiMs =
    validApiDurations.length > 0
      ? Math.round(validApiDurations.reduce((a, b) => a + b, 0) / validApiDurations.length)
      : null

  // Compute main page size using PerformanceResourceTiming (transferSize || encodedBodySize)
  // with fallback to content-length response headers for cross-origin CDN resources
  let pageSizeBytes: number | null = null
  let totalRequests = 0

  if (perfSignals) {
    const headerLengths = network.contentLengthByUrl
    let totalBytes =
      perfSignals.navBytes > 0
        ? perfSignals.navBytes
        : headerLengths[perfSignals.navUrl] || headerLengths[perfSignals.url] || 0
    for (const r of perfSignals.resources) {
      const bytes =
        r.transferSize > 0
          ? r.transferSize
          : r.encodedBodySize > 0
            ? r.encodedBodySize
            : headerLengths[r.name] || 0
      totalBytes += bytes
    }
    totalRequests = perfSignals.resources.length + 1
    if (totalBytes > 0) {
      pageSizeBytes = Math.round(totalBytes)
    }
  }

  if (totalRequests === 0 && network.totalResponses > 0) {
    totalRequests = network.totalResponses
  }
  if (pageSizeBytes === null) {
    const headerSum = Object.values(network.contentLengthByUrl).reduce(
      (acc, n) => acc + (Number.isFinite(n) && n > 0 ? n : 0),
      0
    )
    if (headerSum > 0) pageSizeBytes = Math.round(headerSum)
  }

  const headers = network.mainDoc?.headers ?? {}
  const cookieNames = cookies.map((c) => c.name).filter(Boolean)
  const mergedTech = mergeTechSignals(signalsList)
  const generator = signalsList.find((s) => s.generator)?.generator ?? null

  const backendLanguage = detectBackendLanguage(headers, cookieNames, mergedTech)
  const frameworkCms = detectFrameworkCms(headers, cookieNames, mergedTech, generator)
  const frontend = detectFrontend(mergedTech)
  const serverCdn = detectServerCdn(headers)
  const rendering = detectRenderingMode(
    mergedTech,
    frameworkCms,
    backendLanguage,
    network.mainDocNavigations
  )

  const httpsValid = /^https:\/\//i.test(cleanUrl)
  const httpsLabel = httpsValid ? 'Valid' : 'HTTP (Not encrypted)'

  const securityHeaderChecks: Array<[string, string]> = [
    ['content-security-policy', 'CSP'],
    ['strict-transport-security', 'HSTS'],
    ['x-frame-options', 'X-Frame-Options'],
    ['x-content-type-options', 'X-Content-Type-Options'],
  ]
  const missingHeaders: string[] = []
  let headersPresentCount = 0
  for (const [headerKey, shortName] of securityHeaderChecks) {
    if (headers[headerKey] && headers[headerKey].trim().length > 0) {
      headersPresentCount++
    } else {
      missingHeaders.push(shortName)
    }
  }

  const cookiesSummary = summarizeCookies(cookies, cleanUrl)
  const mobileViewport = signalsList.some((s) => s.hasMobileViewport) ? 'Configured' : 'Missing'

  const allBrokenImages = new Set<string>(brokenImages)
  for (const s of signalsList) {
    for (const src of s.brokenImages) allBrokenImages.add(src)
  }
  const { brokenAssetCount, brokenAssetsSummary } = summarizeBrokenAssets(
    allBrokenImages,
    network.failedAssets
  )

  return {
    url: scrub(cleanUrl),
    capturedAt: new Date().toISOString(),
    speedStatus,
    metrics: {
      fullLoadMs,
      ttfbMs,
      avgApiMs,
      pageSizeBytes,
      totalRequests: Math.max(0, Math.round(totalRequests)),
    },
    technology: {
      backendLanguage: scrub(backendLanguage),
      frameworkCms: scrub(frameworkCms),
      frontend: scrub(frontend),
      serverCdn: scrub(serverCdn),
      rendering,
    },
    securityReadiness: {
      httpsValid,
      httpsLabel,
      headersPresentCount,
      missingHeaders,
      cookiesSummary,
      mobileViewport,
      brokenAssetsSummary: scrub(brokenAssetsSummary),
      brokenAssetCount,
    },
  }
}
