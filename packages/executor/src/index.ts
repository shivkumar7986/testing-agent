import fs from 'node:fs'
import path from 'node:path'
import type { StandardCheckResult } from './standardsRunner'
import { runFormStandardChecks, readVisiblePageError } from './standardsRunner'
import { submitLoginForm } from './inspect'
import { chromium, type BrowserContext, type Locator, type Page, type Request } from 'playwright'
import type { Expect, PlaywrightPlan, PlaywrightStep, Target } from '@testing-agent/shared'
export {
  inspectPage,
  inspectLivePage,
  inspectAuthenticatedSite,
  type InspectedPage,
  type InspectedInput,
  type InspectedButton,
  type InspectedLink,
  type InspectResult,
  type InspectOptions,
  type AuthenticatedInspectOptions,
  type AuthenticatedInspectResult,
} from './inspect'
export { verifyAndHealPlan, type VerifyPlanResult, type VerifyWarning } from './verifyPlan'
export { assertSafeTarget, UnsafeTargetError } from './safeTarget'

export type Policy = {
  baseUrl: string
  allowedHosts: string[]
  readOnly: boolean
  allowedMutations: { method: string; path: string }[]
}

export type StepResult = {
  id: string
  caseId?: string
  title: string
  status: 'passed' | 'failed' | 'skipped'
  ms: number
  check: string
  healed: boolean
  warning?: 'ambiguous_locator'      // ← from user's version: detect multi-match locators
  error?: string                     // short 1-line message shown in UI
  errorCategory?: string             // e.g. 'locator_not_found' | 'timeout' | 'assertion_failed' | 'policy_blocked' | 'secret_missing'
  errorDetail?: string               // multi-line full diagnostic + fix suggestions
  screenshot?: string
  blocked?: string[]
}

export type RunOptions = {
  runId?: string
  stepTimeoutMs?: number
  shotDir?: string
  recordVideo?: boolean
  shouldCancel?: () => boolean
  onStepFinished?: (result: StepResult) => Promise<void> | void
  onFrame?: (dataUrl: string) => void
  onStandardCheck?: (result: StandardCheckResult) => Promise<void> | void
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
export class SecretVault {
  #m = new Map<string, string>()

  set(key: string, value: string) {
    this.#m.set(key, value)
    // Also register lowercase variant so "Admin.username" matches "admin.username"
    this.#m.set(key.toLowerCase(), value)
  }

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

  toJSON() { return '[secret vault]' }
}

export function resolveTargetUrl(relOrAbs: string, base: string): string {
  const trimmed = (relOrAbs || '/').trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const baseUrl = new URL(base)
  const basePath = baseUrl.pathname.replace(/\/+$/, '')
  const relPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const fullPath =
    basePath && basePath !== '/' && !relPath.startsWith(`${basePath}/`) && relPath !== basePath
      ? `${basePath}${relPath}`
      : relPath
  return new URL(fullPath.replace(/\/{2,}/g, '/'), baseUrl.origin).toString()
}

// ─────────────────────────── NETWORK GUARD ──────────────────────────────────
// 127.0.0.1 and localhost are the same machine — normalize before comparing so
// a plan generated against "localhost" works against "127.0.0.1" and vice-versa.
// Port still has to match exactly (unless it's the same loopback address).
const normHost = (h: string) => h.toLowerCase().replace(/^127\.0\.0\.1/, 'localhost')

export async function installGuard(context: BrowserContext, p: Policy, blocked: string[]) {
  const allowed = new Set(p.allowedHosts.map(normHost))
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
    if (!allowed.has(normHost(url.host)) && !isStaticAsset) return deny('blocked_host')
    const normPath = url.pathname.replace(/\/{2,}/g, '/')
    const okMutation = p.allowedMutations.some(
      (m) => m.method === req.method() && m.path.replace(/\/{2,}/g, '/') === normPath
    )
    if (p.readOnly && !read && !okMutation) return deny('blocked_method')
    return route.continue()
  })
}

// ─────────────────────────── LOCATOR BUILDER ────────────────────────────────
function pw(page: Page, l: Target['primary']): Locator {
  switch (l.strategy) {
    case 'role':
      return page.getByRole(l.value as Parameters<Page['getByRole']>[0], l.name ? { name: l.name } : {})
    case 'label': return page.getByLabel(l.value)
    case 'text': return page.getByText(l.value)
    case 'testid': return page.getByTestId(l.value)
    case 'css': return page.locator(l.value)
  }
}

type Located = { loc: Locator; healed: boolean; ambiguous: boolean }

/**
 * Locator ladder: primary first, then fallbacks. A fallback match is "healed".
 * When preferClickable=true (click steps), text-strategy items try button/link
 * before falling back to plain text — avoiding accidental clicks on static text
 * that visually matches the button label (e.g. section headings, breadcrumbs).
 * Also detects ambiguous locators (count > 1) and reports them as a warning.
 */
const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0]
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const HEAL_NOISE = new Set([
  'input', 'textarea', 'select', 'button', 'btn', 'fc', 'fa', 'fas', 'far', 'fab', 'fal',
  'bi', 'mdi', 'ti', 'glyphicon', 'icon', 'view', 'dropdown', 'toggle', 'name', 'id', 'type', 'div', 'span',
])
const tokenizeForHeal = (ladder: Target['primary'][]) =>
  Array.from(
    new Set(
      ladder
        .map((l) => `${l.name ?? ''} ${l.value}`)
        .join(' ')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2 && !HEAL_NOISE.has(t))
    )
  )

async function healFromDom(
  page: Page,
  ladder: Target['primary'][],
  preferClickable: boolean,
  allowContentFallback = false,
  fillValue?: string
): Promise<Locator | null> {
  const tokens = tokenizeForHeal(ladder)
  if (tokens.length === 0) return null
  const preferSelect = ladder.some((l) => l.strategy === 'css' && /^\s*select\b/i.test(l.value))

  const healId = `heal-${Date.now()}-${Math.floor(Math.random() * 1000)}`
  const matched = await page
    .evaluate(
      ({ tokens, preferClickable, healId, allowContentFallback, preferSelect, fillValue }) => {
        const isVisible = (el: Element) => {
          const s = window.getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden') return false
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        }

        const scoreText = (haystack: string, exactText?: string) => {
          const lower = haystack.toLowerCase()
          let hits = 0
          for (const tk of tokens) {
            if (lower.includes(tk)) hits++
          }
          const score = hits / tokens.length
          const exactHit = exactText ? tokens.includes(exactText.trim().toLowerCase()) : false
          return { score, exactHit }
        }

        if (preferClickable) {
          // If a modal/dialog is open and we're looking for a close/dismiss button, check modal close icons first
          const isCloseIntent = tokens.some((t) => ['close', 'dismiss', 'cancel', 'modal'].includes(t))
          if (isCloseIntent) {
            const openModal = document.querySelector('.jconfirm.jconfirm-open, .modal.show, .modal.in, [role="dialog"]')
            if (openModal && isVisible(openModal)) {
              const closeBtn = Array.from(
                openModal.querySelectorAll('.jconfirm-closeIcon, .close, .btn-close, [data-dismiss="modal"], [data-bs-dismiss="modal"], button[aria-label*="close" i], button, a, span')
              ).find((el) => {
                if (!isVisible(el)) return false
                const t = (el.textContent || '').trim().toLowerCase()
                const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className.toLowerCase() : ''
                return (
                  cls.includes('close') ||
                  el.hasAttribute('data-dismiss') ||
                  el.hasAttribute('data-bs-dismiss') ||
                  t === '×' ||
                  t === 'x' ||
                  t === 'close' ||
                  t === 'cancel'
                )
              })
              if (closeBtn) {
                closeBtn.setAttribute('data-qa-heal', healId)
                return true
              }
            }
          }

          const isInputTarget =
            ladder.some((l) => l.strategy === 'css' && /\binput\b|checkbox|radio|same/i.test(l.value)) ||
            tokens.some((t) => ['checkbox', 'radio', 'same'].includes(t))
          const clickables = Array.from(
            document.querySelectorAll(
              isInputTarget
                ? 'input[type="checkbox"], input[type="radio"], label:has(input[type="checkbox"]), label:has(input[type="radio"])'
                : 'button, input[type="submit"], input[type="checkbox"], input[type="radio"], label:has(input[type="checkbox"]), label:has(input[type="radio"]), a, [role="button"], .btn, [onclick], [data-toggle="dropdown"], [data-bs-toggle="dropdown"], li > a, [tabindex], [class*="launcher" i], [class*="grid" i], [class*="dots" i], [class*="noti" i], [id*="noti" i], [class*="bell" i], [class*="app" i], [id*="switch" i], span:has(> i > svg), header span:has(svg), .navbar span:has(svg), [class*="header" i] span:has(svg), [class*="topbar" i] span:has(svg), img[alt], img[src*="grid" i], img[src*="app" i], img[src*="dot" i]'
            )
          ).filter(isVisible)
          let bestEl: Element | null = null
          let bestScore = 0
          let runnerUpScore = 0
          let bestExact = false
          for (const el of clickables) {
            const isCheckOrRadio = el.tagName === 'INPUT' && ['checkbox', 'radio'].includes((el as HTMLInputElement).type)
            const checkLabel = isCheckOrRadio
              ? (el.closest('label')?.textContent || el.parentElement?.textContent || '')
              : ''
            const visibleTxt = (checkLabel || el.textContent || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim()
            const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''
            const childMeta = Array.from(el.querySelectorAll('i, svg, span, img'))
              .map((c) => {
                const cCls = typeof (c as HTMLElement).className === 'string' ? (c as HTMLElement).className : ''
                return [cCls, c.getAttribute('alt') || '', c.getAttribute('src') || '', c.getAttribute('data-icon') || '', c.getAttribute('aria-label') || ''].join(' ')
              })
              .join(' ')
            const parentEl = el.parentElement
            const parentCls = parentEl && typeof (parentEl as HTMLElement).className === 'string' ? (parentEl as HTMLElement).className : ''
            const parentId = parentEl?.id || ''
            const rawTxt = [
              visibleTxt,
              el.getAttribute('aria-label') || '',
              el.getAttribute('title') || '',
              el.getAttribute('data-testid') || '',
              el.getAttribute('data-toggle') || '',
              el.getAttribute('data-target') || '',
              el.getAttribute('src') || '',
              el.id || '',
              (el as HTMLInputElement).name || '',
              cls,
              childMeta,
              parentCls,
              parentId,
            ].join(' ')
            let txt = /noti/i.test(rawTxt) && !/bell/i.test(rawTxt) ? `${rawTxt} bell` : rawTxt
            if (/\b(apps?|grid|launcher|control-sidebar|waffle|th-large|th|dots|switch|switcher|modules?)\b/i.test(rawTxt)) {
              txt += ' th grid launcher apps'
            }
            const { score, exactHit } = scoreText(txt, visibleTxt)
            if (score > bestScore || (score === bestScore && exactHit && !bestExact)) {
              runnerUpScore = bestScore
              bestScore = score
              bestEl = el
              bestExact = exactHit
            } else if (score > runnerUpScore) {
              runnerUpScore = score
            }
          }
          if (bestEl && (bestScore > runnerUpScore || bestExact) && (bestScore >= 0.34 || bestExact)) {
            bestEl.setAttribute('data-qa-heal', healId)
            return true
          }
          return false
        }

        const inputs = Array.from(document.querySelectorAll('input, textarea, select')).filter(
          (el) =>
            isVisible(el) &&
            (el as HTMLInputElement).type !== 'hidden' &&
            !(el as HTMLInputElement).disabled
        )
        let bestEl: Element | null = null
        let bestScore = 0
        let runnerUpScore = 0
        for (const el of inputs) {
          const inp = el as HTMLInputElement
          const cls = typeof inp.className === 'string' ? inp.className : ''
          const parts: string[] = [
            inp.name || '',
            inp.id || '',
            inp.placeholder || '',
            inp.getAttribute('aria-label') || '',
            inp.getAttribute('data-testid') || '',
            cls,
          ]
          if (el.tagName.toLowerCase() === 'select') {
            const optText = Array.from((el as HTMLSelectElement).options)
              .slice(0, 3)
              .map((o) => o.text)
              .join(' ')
            if (optText) parts.push(optText)
          }
          if (inp.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)
            if (lbl?.textContent) parts.push(lbl.textContent)
          }
          const parentLbl = inp.closest('label')
          if (parentLbl?.textContent) parts.push(parentLbl.textContent)

          const fieldGroupLabel = inp.closest('.form-group, .field-group, [class*="col-"]')?.querySelector('label')?.textContent
          if (fieldGroupLabel) parts.push(fieldGroupLabel)

          let singleContainer: Element | null = inp.parentElement
          let bestContainerText = ''
          for (let depth = 0; depth < 5 && singleContainer; depth++) {
            const visibleInContainer = Array.from(
              singleContainer.querySelectorAll('input, textarea, select')
            ).filter((child) => isVisible(child) && (child as HTMLInputElement).type !== 'hidden')
            if (visibleInContainer.length === 1) {
              bestContainerText = singleContainer.textContent || ''
              singleContainer = singleContainer.parentElement
            } else {
              break
            }
          }
          if (bestContainerText) parts.push(bestContainerText)

          let p: Element | null = inp
          for (let d = 0; d < 4 && p; d++, p = p.parentElement) {
            const sib = p.previousElementSibling
            // Never steal another input's column/field label
            if (sib?.textContent && !sib.querySelector('input, textarea, select')) {
              parts.push(sib.textContent)
            }
          }

          let { score } = scoreText(parts.join(' '))
          // Specificity tie-breaker: prefer exact/shorter label/placeholder (e.g. "Correspondence Number" over "Alternate Correspondence Number")
          const primaryLabel = (inp.placeholder || fieldGroupLabel || '').replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase()
          if (primaryLabel) {
            const labelWords = primaryLabel.split(/\s+/).filter((w: string) => w.length >= 2)
            const extraWords = labelWords.filter((w: string) => !tokens.includes(w)).length
            score = score - Math.min(0.05, extraWords * 0.01)
          }
          const elTag = el.tagName.toLowerCase()
          if (preferSelect && elTag === 'select') score += 0.25
          if (elTag === 'select' && fillValue) {
            const wanted = fillValue.trim().toLowerCase()
            const hasOpt = Array.from((el as HTMLSelectElement).options).some(
              (o) => o.text.trim().toLowerCase() === wanted || o.value.trim().toLowerCase() === wanted
            )
            if (hasOpt) score += 0.4
          }
          if (score > bestScore) {
            runnerUpScore = bestScore
            bestScore = score
            bestEl = el
          } else if (score > runnerUpScore) {
            runnerUpScore = score
          }
        }
        if (bestEl && bestScore > runnerUpScore && bestScore >= 0.34) {
          bestEl.setAttribute('data-qa-heal', healId)
          return true
        }

        if (!allowContentFallback) return false

        // Fallback for content_rule visibility checks: match visible containers, headings, or filter/menu options
        const contentEls = Array.from(
          document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="dialog"], [role="menu"], [role="listbox"], .dropdown-menu, ul, div[id], div[class*="filter" i], div[class*="menu" i], button[id*="filter" i]:not([id*="Btn" i])')
        ).filter((el) => isVisible(el) && !(el.tagName === 'BUTTON' && /btn/i.test(el.id)))

        let bestContentEl: Element | null = null
        let bestContentScore = 0
        for (const el of contentEls) {
          const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''
          const visibleTxt = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)
          const hay = [el.id || '', cls, el.getAttribute('aria-label') || '', visibleTxt].join(' ')
          const { score, exactHit } = scoreText(hay, visibleTxt)
          if (score > bestContentScore || (score === bestContentScore && exactHit)) {
            bestContentScore = score
            bestContentEl = el
          }
        }
        if (bestContentEl && bestContentScore >= 0.5) {
          bestContentEl.setAttribute('data-qa-heal', healId)
          return true
        }
        return false
      },
      { tokens, preferClickable, healId, allowContentFallback, preferSelect, fillValue, ladder }
    )
    .catch(() => false)

  if (!matched) return null
  return page.locator(`[data-qa-heal="${healId}"]`).first()
}

function humanizeLocator(loc: Target['primary']): string {
  const val = (loc.value || '').trim()
  if (!val) return 'page element'
  if (loc.strategy === 'role') return loc.name?.trim() ? `"${loc.name.trim()}" ${val}` : val
  if (loc.strategy === 'text' || loc.strategy === 'label') {
    return `"${val}"`
  }
  const first = loc.value.split(',')[0].trim()
  const lower = first.toLowerCase()
  const attr = first.match(/\[(?:name|aria-label|placeholder|title|data-testid)=["']([^"']+)["']\]/i)
  if (attr) return `"${attr[1].replace(/[_-]+/g, ' ').trim()}"`
  if (/prev|chevron-left/.test(lower)) return 'Previous button'
  if (/next|chevron-right/.test(lower)) return 'Next button'
  if (/timegridweek|week-view/.test(lower)) return 'Calendar week view'
  if (/timegridday|day-view/.test(lower)) return 'Calendar day view'
  if (/fc-view|calendar/.test(lower) && !/filter/.test(lower)) return 'Calendar view'
  if (/add-event|add-button|fa-plus/.test(lower)) return 'Add button'
  if (/filter-dropdown|filter-menu/.test(lower)) return 'Filter menu'
  if (/filter/.test(lower)) return 'Filter button'
  if (/year-dropdown|year/.test(lower)) return 'Year dropdown'
  if (/modal.*close|data-dismiss/.test(lower)) return 'Close modal button'
  if (/\.modal/.test(lower)) return 'Popup modal'
  if (/fa-bell|bell/.test(lower)) return 'Notification bell button'
  if (/fa-th|launcher|grid/.test(lower)) return 'App launcher button'
  if (/ul ul|sub-menu|submenu|nav-second-level|treeview-menu|aria-expanded|data-state="open"/i.test(lower)) return 'Submenu items'
  if (/dropdown-menu/.test(lower)) return 'Dropdown menu'
  const cleaned = first
    .replace(/^(button|input|select|textarea|div|span|a|i)\b/i, '')
    .replace(/[#.[\]="']/g, ' ')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || 'page element'
}

function candidatesFor(page: Page, item: Target['primary'], preferClickable: boolean) {
  const c: Array<{ label: string; loc: Locator }> = []
  const add = (label: string, loc: Locator) => c.push({ label, loc })
  const isBtnLink = item.strategy === 'role' && item.name && ['button', 'link'].includes(item.value)
  if (item.strategy === 'text' || isBtnLink) {
    const txt = item.strategy === 'text' ? item.value : item.name!
    if (preferClickable) {
      // Exact match BEFORE substring so "day" never hits "today"
      add(`button "${txt}" (exact)`, page.getByRole('button', { name: txt, exact: true }))
      add(`link "${txt}" (exact)`, page.getByRole('link', { name: txt, exact: true }))
      add(
        `clickable "${txt}" (exact)`,
        page.locator('a, button, [role=button], .btn, [onclick]').filter({ hasText: new RegExp(`^\\s*${escapeRe(txt)}\\s*$`, 'i') })
      )
      add(`text "${txt}" (exact)`, page.getByText(txt, { exact: true }))
      add(`button "${txt}"`, page.getByRole('button', { name: txt }))
      add(`link "${txt}"`, page.getByRole('link', { name: txt }))
      add(`clickable "${txt}"`, page.locator('a, button, [role=button], .btn, [onclick]').filter({ hasText: txt }))
      add(`text "${txt}"`, page.getByText(txt))
    } else {
      add(`text "${txt}" (exact)`, page.getByText(txt, { exact: true }))
      add(`text "${txt}"`, page.getByText(txt))
    }
    return c
  }
  add(`${item.strategy}=${item.value}`, pw(page, item))
  return c
}

async function pickBestMatch(all: Locator, n: number, preferClickable: boolean, scopeHint?: string): Promise<Locator> {
  if (n <= 1 || !preferClickable) return all.first()
  const wantSidebar = /sidebar|menu|nav/i.test(scopeHint || '')
  if (!wantSidebar) return all.first()

  const limit = Math.min(n, 8)
  for (let i = 0; i < limit; i++) {
    const candidate = all.nth(i)
    const inMenu = await candidate
      .evaluate((el) => {
        const isBrand = Boolean(el.closest('.logo, .brand, .navbar-brand, [class*="brand" i]'))
        if (isBrand) return false
        return Boolean(el.closest('li, aside, [class*="sidebar" i], [id*="sidebar" i], [id*="side-menu" i], nav'))
      })
      .catch(() => false)
    if (inMenu) return candidate
  }
  return all.first()
}

export async function locate(
  page: Page,
  t: Target,
  timeout: number,
  preferClickable = false,
  requireVisible = true,
  scopeHint?: string,
  allowContentFallback = false,
  fillValue?: string
): Promise<Located> {
  const ladder = [t.primary, ...(t.fallbacks || [])]
  const deadline = Date.now() + timeout
  const notes: string[] = []
  const vis = (l: Locator) => (requireVisible ? l.filter({ visible: true }) : l)

  const cands: Array<{ level: number; label: string; loc: Locator }> = []
  for (const [level, item] of ladder.entries()) {
    for (const c of candidatesFor(page, item, preferClickable)) {
      try {
        await c.loc.count() // invalid CSS/selector throws immediately here
        cands.push({ level, ...c })
      } catch (e) {
        notes.push(`INVALID selector -> ${c.label}: ${firstLine(e)}`)
      }
    }
  }

  if (cands.length) {
    const any = cands.map((c) => vis(c.loc)).reduce((a, b) => a.or(b))
    await any
      .first()
      .waitFor({ state: requireVisible ? 'visible' : 'attached', timeout: Math.min(5000, Math.max(500, deadline - Date.now())) })
      .catch(() => { })

    for (const c of cands) {
      const all = vis(c.loc)
      const n = await all.count().catch(() => 0)
      if (n > 0) {
        const picked = await pickBestMatch(all, n, preferClickable, scopeHint)
        return { loc: picked, healed: c.level > 0, ambiguous: n > 1 }
      }
    }
  }

  const healedLoc = await healFromDom(page, ladder, preferClickable, allowContentFallback, fillValue)
  if (healedLoc) {
    return { loc: healedLoc, healed: true, ambiguous: false }
  }

  // Global framework-agnostic submenu/popup fallback (nested <ul>, Bootstrap/MetisMenu, Radix/Shadcn, ARIA, <details>, switchers)
  if (requireVisible && /ul ul|sub-menu|submenu|nav-second-level|treeview-menu|dropdown-menu|aria-expanded|data-state="open"/i.test(t.primary.value)) {
    const subLoc = page
      .locator(
        'ul ul, .nav-second-level, .treeview-menu, .sub-menu, .submenu, [class*="submenu" i], [class*="sub-menu" i], .dropdown-menu, .switcher, [class*="switcher" i], .collapse.show, .collapse.in, [role="menu"], [data-state="open"], details[open] > :not(summary)'
      )
      .filter({ visible: true })
      .first()
    if (await subLoc.isVisible().catch(() => false)) {
      return { loc: subLoc, healed: true, ambiguous: false }
    }
  }

  const friendlyName = humanizeLocator(t.primary)
  const currentPath = (() => {
    try { return new URL(page.url()).pathname } catch { return page.url() }
  })()
  if (notes.length) {
    console.warn(`[locate] invalid selector notes on ${currentPath}:`, notes.join('; '))
  }
  throw new Error(
    `Could not find visible ${friendlyName} on "${currentPath}".\n` +
    `Fix: Verify the element is visible on the page or update the step locator.`
  )
}

// ─────────────────────────── TIMEOUT WRAPPER ────────────────────────────────
const withTimeout = <T>(p: Promise<T>, ms: number, label: string) => {
  let timer: NodeJS.Timeout
  const guard = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`Step timed out after ${ms}ms: "${label}"`)), ms)
  })
  return Promise.race([p, guard]).finally(() => clearTimeout(timer))
}

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_')

// ─────────────────────────── ERROR CLASSIFIER ───────────────────────────────
function classifyError(err: Error, freshBlocked: string[]): { category: string; message: string; detail: string } {
  const raw = err.message || String(err)

  if (freshBlocked.length) {
    return {
      category: 'policy_blocked',
      message: `Network request blocked by policy: ${freshBlocked[0]}`,
      detail:
        `The browser attempted a request that was blocked by the execution policy.\n` +
        `Blocked requests:\n${freshBlocked.map((b) => `  • ${b}`).join('\n')}\n\n` +
        `Fix: Check Website Config → Allowed Hosts/Mutations, or adjust the plan step.`,
    }
  }

  if (raw.includes('Secret placeholder not configured') || raw.includes('Unknown secret placeholder')) {
    return {
      category: 'secret_missing',
      message: raw.split('\n')[0],
      detail: raw + '\n\nFix: Go to Website Config → Credentials and add the missing credential for the role used in this task.',
    }
  }

  if (raw.includes('Could not find visible') || raw.includes('Element not found') || raw.includes('No locator matched') || raw.includes('unsupported_op')) {
    return {
      category: 'locator_not_found',
      message: raw.split('\n')[0],
      detail: raw,
    }
  }

  if (raw.includes('waitForURL')) {
    return {
      category: 'timeout',
      message: `Redirect did not happen — page stayed on the same URL.`,
      detail:
        `Expected a redirect to the target URL but the browser did not navigate.\n` +
        `Possible causes:\n` +
        `  • Login failed (wrong credentials — check Screenshot Preview)\n` +
        `  • The app redirected to a different path than the plan expects\n` +
        `  • A network request was blocked (check blocked list in Response Summary)\n` +
        `  • The page has a slow server-side auth handler\n\n` +
        `Fix: Review the Screenshot Preview for visible errors, then update the redirect target path or credentials.`,
    }
  }

  if (err.name === 'TimeoutError' || (raw.includes('Timeout') && !raw.includes('timed out'))) {
    const cleanDetail = raw.replace(/\u001b\[[0-9;]*m/g, '').trim()
    const isBlockedByOverlay = /intercepts pointer events/i.test(cleanDetail)
    return {
      category: 'action_timeout',
      message: isBlockedByOverlay
        ? 'Cannot click element because an open popup, modal, or overlay is covering it.'
        : 'Action timed out — the element was not ready or could not be interacted with in time.',
      detail: isBlockedByOverlay
        ? 'An open modal, dialog, or overlay intercepted the click.\nFix: Close any open modal/popup before this step.'
        : 'The element did not become ready within the timeout.\nFix: Verify the element is visible and enabled, or increase STEP_TIMEOUT_MS.',
    }
  }

  if (raw.includes('timed out') || raw.includes('Step exceeded') || raw.includes('Step timed out')) {
    return {
      category: 'timeout',
      message: raw.split('\n')[0],
      detail: raw + '\n\nFix: Increase STEP_TIMEOUT_MS in apps/api/.env, or verify the element/page loads within the timeout.',
    }
  }

  if (
    raw.includes('expected path') ||
    raw.includes('expected status') ||
    raw.includes('text does not contain') ||
    raw.includes('Heading not found') ||
    raw.includes('Wrong redirect:') ||
    raw.includes('Non-standard dropdown control') ||
    raw.includes('Select option') ||
    raw.includes('not found in dropdown')
  ) {
    return { category: 'assertion_failed', message: raw.split('\n')[0], detail: raw }
  }

  if (raw.includes('unsupported_check') || raw.includes('needs a target') || raw.includes('invalid URL') || raw.includes('goto')) {
    return {
      category: 'navigation_error',
      message: raw.split('\n')[0],
      detail: raw + '\n\nFix: Check the step URL path is relative (e.g. "/login") and the Website Base URL is correctly set in Website Config.',
    }
  }

  return { category: 'unexpected_error', message: raw.split('\n')[0], detail: raw }
}

// ─────────────────────────── ACT (perform step action) ───────────────────────
export async function act(
  page: Page,
  s: PlaywrightStep,
  base: string,
  vault: SecretVault,
  timeout: number
): Promise<{ healed: boolean; ambiguous: boolean }> {
  const none = { healed: false, ambiguous: false }
  if (s.op === 'none') return none
  if (s.op === 'goto') {
    let targetUrl: string
    try {
      targetUrl = resolveTargetUrl(s.value ?? '/', base)
    } catch {
      throw new Error(
        `Invalid URL in goto step: "${s.value}" (base: "${base}").\nMake sure the step value is a relative path like "/login" or "/dashboard".`
      )
    }
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout })
    return none
  }
  if (s.op !== 'fill' && s.op !== 'click') throw new Error(`unsupported_op: ${String(s.op)}`)
  if (!s.target) throw new Error(
    `Step "${s.title}" (op: ${s.op}) is missing a target locator.\nEdit this step in the Plan editor to add a valid selector.`
  )
  const fillVal = s.op === 'fill' ? vault.resolve(s.value ?? '') : undefined
  let { loc, healed, ambiguous } = await locate(page, s.target, timeout, s.op === 'click', true, s.title, false, fillVal)
  if (s.op === 'fill') {
    const resolved = vault.resolve(s.value ?? '')
    let tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'input')
    if (tag !== 'select' && tag !== 'input' && tag !== 'textarea') {
      const recovered = await healFromDom(page, [s.target.primary, { strategy: 'text', value: s.title }], false, false, resolved)
      if (recovered) {
        loc = recovered
        tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'input')
        healed = true
      }
    }
    if (tag === 'select') {
      const deadline = Date.now() + Math.min(timeout, 5000)
      let optionValue: string | null = null
      while (Date.now() < deadline) {
        optionValue = await loc.evaluate((el, targetText) => {
          const sel = el as HTMLSelectElement
          const wanted = targetText.replace(/\s+/g, ' ').trim().toLowerCase()
          const wantedNoSpace = targetText.replace(/\s+/g, '').toLowerCase()
          const opts = Array.from(sel.options)
          for (const o of opts) {
            const t = o.text.replace(/\s+/g, ' ').trim().toLowerCase()
            const v = o.value.replace(/\s+/g, ' ').trim().toLowerCase()
            if (t === wanted || v === wanted) return o.value
          }
          for (const o of opts) {
            const t = o.text.replace(/\s+/g, ' ').trim().toLowerCase()
            const v = o.value.replace(/\s+/g, ' ').trim().toLowerCase()
            if (t.includes(wanted) || v.includes(wanted)) return o.value
          }
          for (const o of opts) {
            const tNoSpace = o.text.replace(/\s+/g, '').toLowerCase()
            if (tNoSpace.includes(wantedNoSpace)) return o.value
          }
          return null
        }, resolved)
        if (optionValue !== null) break
        await page.waitForTimeout(200)
      }
      if (optionValue === null) {
        const available = await loc
          .evaluate((el) => Array.from((el as HTMLSelectElement).options).map((o) => o.text.trim()).filter(Boolean).slice(0, 12))
          .catch(() => [] as string[])
        throw new Error(
          `Select option "${resolved}" not found in dropdown. Available options: ${available.length ? available.join(', ') : '(none)'}`
        )
      }
      await loc.selectOption(optionValue)
      return { healed, ambiguous }
    }

    // Only allow custom non-<select> dropdowns if they expose proper ARIA combobox/listbox semantics.
    // Plain <span>/<div> widgets without <select> or ARIA roles are a genuine website accessibility/HTML issue.
    if (tag !== 'input' && tag !== 'textarea') {
      const ariaRole = await loc
        .evaluate((el) => ({
          role: (el.getAttribute('role') || '').toLowerCase(),
          haspopup: (el.getAttribute('aria-haspopup') || '').toLowerCase(),
        }))
        .catch(() => ({ role: '', haspopup: '' }))
      const isAccessibleDropdown =
        ariaRole.role === 'combobox' ||
        ariaRole.role === 'listbox' ||
        ariaRole.haspopup === 'listbox' ||
        ariaRole.haspopup === 'menu'

      if (!isAccessibleDropdown) {
        const friendlyName = humanizeLocator(s.target.primary)
        throw new Error(
          `Non-standard dropdown control: ${friendlyName} is rendered as <${tag}> instead of a native <select> or accessible ARIA dropdown.`
        )
      }

      await loc.click()
      await page.waitForTimeout(400)

      const wantedText = resolved.trim()
      const picked = await (async () => {
        const exactLoc = page.getByText(wantedText, { exact: true }).filter({ visible: true }).first()
        if (await exactLoc.isVisible().catch(() => false)) {
          await exactLoc.click()
          return true
        }
        const partialLoc = page.getByText(wantedText).filter({ visible: true }).first()
        if (await partialLoc.isVisible().catch(() => false)) {
          await partialLoc.click()
          return true
        }
        return false
      })()
      if (!picked) {
        await page.keyboard.press('Escape').catch(() => { })
        throw new Error(
          `Option "${wantedText}" not found in dropdown.`
        )
      }
      await page.waitForTimeout(300)
      return { healed, ambiguous }
    }

    const isReadOnly = await loc.evaluate((el) => Boolean((el as HTMLInputElement).readOnly)).catch(() => false)
    if (isReadOnly) {
      await loc.evaluate((el, val) => {
        const inp = el as HTMLInputElement
        inp.value = val
        inp.dispatchEvent(new Event('input', { bubbles: true }))
        inp.dispatchEvent(new Event('change', { bubbles: true }))
      }, resolved)
    } else {
      await loc.fill(resolved)
    }
    // Handle JS timepicker/datepicker plugins that overwrite value on focus or leave a popup covering submit buttons
    const actual = await loc.inputValue().catch(() => resolved)
    if (actual !== resolved) {
      await loc.evaluate((el, val) => {
        const inp = el as HTMLInputElement
        inp.value = val
        inp.dispatchEvent(new Event('input', { bubbles: true }))
        inp.dispatchEvent(new Event('change', { bubbles: true }))
      }, resolved)
    }
    await loc
      .evaluate((el) => {
        ; (el as HTMLElement).blur()
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      })
      .catch(() => { })
  } else {
    const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => '')
    if (tag === 'option') {
      await loc.evaluate((el) => {
        const o = el as HTMLOptionElement
        const sel = o.closest('select')
        if (!sel) return
        sel.value = o.value
        sel.dispatchEvent(new Event('input', { bubbles: true }))
        sel.dispatchEvent(new Event('change', { bubbles: true }))
      })
    } else {
      // If a card's title/text is outside its <a href> (e.g. avatar link + sibling <h4>Name</h4>), click the card's link.
      // Never run this inside a <form> or on a <label> (where clicking should toggle the associated input, not a Back link).
      const cardHref = await loc
        .evaluate((el) => {
          if (el.closest('a, button, [role="button"], [onclick], input, select, textarea, label, form')) return null
          let p: Element | null = el.parentElement
          for (let d = 0; d < 3 && p; d++, p = p.parentElement) {
            const links = Array.from(p.querySelectorAll('a[href]')).filter((a) => {
              const h = (a.getAttribute('href') || '').trim()
              return h && h !== '#' && !h.startsWith('javascript:')
            })
            if (links.length === 1) return links[0].getAttribute('href')
            if (links.length > 1) break
          }
          return null
        })
        .catch(() => null)
      if (cardHref) {
        await page.locator(`a[href="${cardHref.replace(/"/g, '\\"')}"]`).filter({ visible: true }).first().click()
      } else {
        await loc.click()
      }
    }
  }
  return { healed, ambiguous }
}

// ─────────────────────────── VERIFY (assert outcome) ────────────────────────
export async function verify(
  page: Page,
  e: Expect,
  base: string,
  vault: SecretVault,
  timeout: number,
  docStatus: () => number
) {
  switch (e.type) {
    case 'route_check': {
      const expectedPath = new URL(resolveTargetUrl(e.path, base)).pathname.replace(/\/{2,}/g, '/')
      const getNormPath = () => {
        try {
          return new URL(page.url()).pathname.replace(/\/{2,}/g, '/')
        } catch {
          return page.url()
        }
      }
      if (getNormPath() !== expectedPath) {
        // Wait briefly in case a preceding click triggered an async navigation/redirect
        await page
          .waitForURL((u) => u.pathname.replace(/\/{2,}/g, '/') === expectedPath, {
            timeout: Math.min(timeout, 5000),
          })
          .catch(() => { })
      }
      const currentUrl = page.url()
      const urlPath = getNormPath()
      if (urlPath !== expectedPath)
        throw new Error(`Expected URL "${expectedPath}", but opened "${urlPath}" (${currentUrl}).`)
      const status = docStatus()
      if (status !== 0 && e.status && status !== e.status)
        throw new Error(`HTTP status ${status} (expected ${e.status}) on "${urlPath}".`)
      return
    }

    case 'redirect': {
      const targetPath = new URL(resolveTargetUrl(e.toPath, base)).pathname.replace(/\/{2,}/g, '/')
      const isLoginRedirect = /login|sign-?in|auth/i.test(e.toPath)
      const baseRootPath = new URL(base).pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'

      const matchesRedirect = (url: URL) => {
        const p = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
        const normTarget = targetPath.replace(/\/+$/, '') || '/'
        return p === normTarget
      }

      // If page already on the target path, treat as an immediate pass (client-side view toggles,
      // same-page actions, etc. that don't trigger a full navigation).
      if (matchesRedirect(new URL(page.url()))) return

      try {
        if (isLoginRedirect) {
          // Many apps (like /crm/crm_dev/) serve the login screen at root as well as /auth/login
          await page.waitForFunction(
            ({ normTarget, rootPath }) => {
              const p = window.location.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
              if (p === normTarget) return true
              const pwd = document.querySelector('input[type="password"]') as HTMLElement | null
              const isPwdVisible = Boolean(pwd && pwd.offsetParent !== null)
              return isPwdVisible && (p === rootPath || /login|auth|sign-?in/i.test(p))
            },
            { normTarget: targetPath.replace(/\/+$/, '') || '/', rootPath: baseRootPath },
            { timeout }
          )
        } else {
          await page.waitForURL(matchesRedirect, { timeout })
        }
      } catch {
        const fullUrl = page.url()
        const currentPath = (() => { try { return new URL(fullUrl).pathname.replace(/\/{2,}/g, '/') } catch { return fullUrl } })()
        throw new Error(
          `Wrong redirect: expected "${targetPath}", but landed on "${currentPath}".\n` +
          `Expected redirect: ${targetPath}\n` +
          `Actual URL: ${currentPath} (${fullUrl})\n` +
          `Fix: Check if the app redirected to the wrong page, or update the expected redirect path.`
        )
      }
      return
    }

    case 'heading': {
      try {
        await page.getByRole('heading', { name: e.text }).first().waitFor({ state: 'visible', timeout })
      } catch {
        const currentPath = (() => { try { return new URL(page.url()).pathname } catch { return page.url() } })()
        const headings = await page.getByRole('heading').allInnerTexts().catch(() => [] as string[])
        throw new Error(
          `Heading not found: "${e.text}"\n` +
          `Current page: ${currentPath}\n` +
          `Headings visible on page: ${headings.length ? headings.map((h) => `"${h}"`).join(', ') : '(none found)'}\n\n` +
          `Fix: Update the expected heading text in the Plan editor to match what the app actually renders.`
        )
      }
      return
    }

    case 'content_rule': {
      const requireVisible = e.predicate !== 'hidden'
      const friendlyName = humanizeLocator(e.target.primary)
      const currentPath = (() => { try { return new URL(page.url()).pathname } catch { return page.url() } })()
      if (e.predicate === 'hidden') {
        const isModalCheck = /modal|dialog|popup|jconfirm/i.test(e.target.primary.value)
        if (isModalCheck) {
          const openDialog = page.locator('.jconfirm.jconfirm-open, .modal.show, .modal.in, [role="dialog"]').filter({ visible: true }).first()
          if (await openDialog.isVisible().catch(() => false)) {
            try { await openDialog.waitFor({ state: 'hidden', timeout }) }
            catch { throw new Error(`Expected ${friendlyName} to be hidden, but it is still visible on "${currentPath}".`) }
            return
          }
        }
        const { loc } = await locate(page, e.target, timeout, false, false).catch(() => ({ loc: null }))
        if (loc) {
          try { await loc.waitFor({ state: 'hidden', timeout }) }
          catch { throw new Error(`Expected ${friendlyName} to be hidden, but it is still visible on "${currentPath}".`) }
        }
        return
      }
      const { loc } = await locate(page, e.target, timeout, false, requireVisible, undefined, true)
      try { await loc.waitFor({ state: 'visible', timeout }) }
      catch {
        throw new Error(
          `Expected ${friendlyName} to be visible on "${currentPath}", but it did not appear within ${(timeout / 1000).toFixed(0)}s.`
        )
      }
      if (e.predicate === 'text_contains') {
        const expected = vault.resolve(e.value ?? '')
        const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => '')
        let text = ''
        if (tag === 'select') {
          text = await loc
            .evaluate((el) => {
              const sel = el as HTMLSelectElement
              const opt = sel.options[sel.selectedIndex]
              return opt ? `${opt.text} ${opt.value}` : sel.value
            })
            .catch(() => '')
        } else {
          const innerText = await loc.innerText().catch(() => '')
          const inputVal = await loc.inputValue().catch(() => '')
          text = inputVal || innerText
        }
        if (!text.includes(expected))
          throw new Error(`Text assertion failed.\nExpected to contain: "${e.value ?? ''}"\nActual text found:   "${text.trim().slice(0, 200)}${text.length > 200 ? '…' : ''}"`)
      }
      return
    }

    default:
      // Never let an unimplemented check pass silently.
      throw new Error(`unsupported_check: ${(e as { type: string }).type}`)
  }
}

/** Re-authenticates once if a cached session expired and redirected to login, then returns to targetUrl. */
async function refreshExpiredSession(
  page: Page,
  context: import('playwright').BrowserContext,
  targetPath: string,
  base: string,
  timeout: number,
  autoAuth: NonNullable<RunOptions['autoAuth']>,
  onSaveStorageState?: RunOptions['onSaveStorageState']
): Promise<void> {
  const pwdVisible = await page.locator('input[type="password"]').first().isVisible().catch(() => false)
  if (!pwdVisible) return

  await submitLoginForm(page, {
    username: autoAuth.username,
    password: autoAuth.password,
    submitLabel: autoAuth.submitLabel,
    timeoutMs: timeout,
  })
  if (onSaveStorageState) {
    const freshState = await context.storageState().catch(() => undefined)
    if (freshState) await onSaveStorageState(freshState)
  }
  const targetUrl = resolveTargetUrl(targetPath, base)
  if (page.url().split('?')[0] !== targetUrl.split('?')[0]) {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout })
  }
}

// ─────────────────────────── SESSION BOOTSTRAP ──────────────────────────────
export interface ExecutorSession {
  browser: import('playwright').Browser
  context: BrowserContext
  page: Page
  blocked: string[]
  shotDir: string
  stepTimeout: number
  lastDocStatus: () => number
  close: (opts?: { saveStorageState?: boolean; onSaveStorageState?: RunOptions['onSaveStorageState'] }) => Promise<string | undefined>
}

export async function launchSession(
  policy: Policy,
  opts: Pick<RunOptions, 'runId' | 'stepTimeoutMs' | 'shotDir' | 'onFrame' | 'storageState' | 'recordVideo'> = {}
): Promise<ExecutorSession> {
  const stepTimeout = opts.stepTimeoutMs ?? 8000
  const shotDir = path.join(opts.shotDir ?? '/tmp/sentinel-shots', safeName(opts.runId ?? 'local'))
  fs.mkdirSync(shotDir, { recursive: true })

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
      acceptDownloads: false,
      viewport: { width: 1280, height: 800 },
      ...(opts.recordVideo !== false ? { recordVideo: { dir: shotDir, size: { width: 1280, height: 800 } } } : {}),
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
    })
    // Guard against esbuild/tsx keepNames helper (__name) inside browser evaluate() calls
    await context.addInitScript('window.__name = window.__name || function(t){ return t; };')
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
          if (now - lastFrameSentAt < 200 || data === lastFrameData) return
          lastFrameSentAt = now
          lastFrameData = data
          opts.onFrame?.(`data:image/jpeg;base64,${data}`)
        })
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 62,
          maxWidth: 1280,
          maxHeight: 800,
          everyNthFrame: 3,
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
      }, 1400)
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
        if (closeOpts?.saveStorageState && closeOpts.onSaveStorageState) {
          const stillOnLogin = await page
            .locator('input[type="password"]')
            .first()
            .isVisible()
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

// ─────────────────────────── MAIN RUNNER ────────────────────────────────────
export async function runPlan(plan: PlaywrightPlan, policy: Policy, vault: SecretVault, opts: RunOptions = {}) {
  const results: StepResult[] = []
  let cancelled = false

  // A failing callback (DB or socket down) must never change a step's result or crash the run.
  const emit = async (r: StepResult) => {
    results.push(r)
    try { await opts.onStepFinished?.(r) }
    catch (err) { console.error(`onStepFinished failed for ${r.id}:`, (err as Error).message) }
  }

  const skip = async (c: { id?: string; title?: string }, s: PlaywrightStep, reason?: string) =>
    emit({
      id: s.id, caseId: c.id, title: s.title, status: 'skipped',
      ms: 0, check: s.expect.type, healed: false,
      errorCategory: 'skipped',
      errorDetail: reason,
    })

  const session = await launchSession(policy, opts)
  const { context, page, blocked, shotDir, stepTimeout, lastDocStatus } = session
  let videoPath: string | undefined
  try {
    const checkedFormPaths = new Set<string>()
    for (const c of plan.cases) {
      let caseFailed = false
      for (const s of c.steps) {
        // After a cancel, every remaining step is reported as skipped so counts add up.
        if (!cancelled && opts.shouldCancel?.()) cancelled = true
        if (cancelled) {
          await skip(c, s, 'Run was cancelled.')
          continue
        }
        const currentPath = page.url().split('?')[0]
        if (
          opts.onStandardCheck &&
          s.op === 'fill' &&
          !checkedFormPaths.has(currentPath)
        ) {
          checkedFormPaths.add(currentPath)
          await runFormStandardChecks(page, opts.onStandardCheck).catch(() => { })
        }
        if (caseFailed) {
          await skip(c, s, `Skipped because a previous step in case "${c.title}" failed. Dependent steps in the same case are not executed.`)
          continue
        }

        const t0 = performance.now()
        const blockedBefore = blocked.length
        let healed = false
        let ambiguous = false

        try {
          await withTimeout(
            (async () => {
              const a = await act(page, s, policy.baseUrl, vault, stepTimeout)
              healed = a.healed
              ambiguous = a.ambiguous

              if (s.op === 'goto' && opts.autoAuth) {
                await refreshExpiredSession(
                  page,
                  context,
                  s.value ?? '/',
                  policy.baseUrl,
                  stepTimeout,
                  opts.autoAuth,
                  opts.onSaveStorageState
                )
              }

              await verify(page, s.expect, policy.baseUrl, vault, stepTimeout, lastDocStatus)
            })(),
            stepTimeout + 2000,
            s.title
          )
          await emit({
            id: s.id, caseId: c.id, title: s.title, status: 'passed',
            ms: Math.round(performance.now() - t0), check: s.expect.type, healed,
            ...(ambiguous ? { warning: 'ambiguous_locator' as const } : {}),
          })
        } catch (e: any) {
          caseFailed = true
          const freshBlocked = blocked.slice(blockedBefore)
          const { category, message, detail } = classifyError(e as Error, freshBlocked)
          const pageError = await readVisiblePageError(page)
          const enrichedMessage = pageError ? `${message} — Website error: "${pageError}"` : message

          const shotName = `${safeName(s.id)}.png`
          const shot = path.join(shotDir, shotName)
          await page
            .screenshot({ path: shot, mask: [page.locator('input[type=password]')], fullPage: false })
            .catch(() => { })

          const recentBlocked = blocked.slice(-15)
          const blockedNote = recentBlocked.length
            ? `\n\nBlocked network requests during run (${recentBlocked.length}):\n${recentBlocked.map((b) => `  • ${b}`).join('\n')}`
            : ''

          await emit({
            id: s.id, caseId: c.id, title: s.title, status: 'failed',
            ms: Math.round(performance.now() - t0), check: s.expect.type, healed,
            error: vault.scrub(enrichedMessage),
            errorCategory: category,
            errorDetail: vault.scrub((pageError ? `${detail}\nWebsite error: ${pageError}` : detail) + blockedNote),
            screenshot: shot,
            ...(recentBlocked.length ? { blocked: recentBlocked } : {}),
            ...(ambiguous ? { warning: 'ambiguous_locator' as const } : {}),
          })
        }
      }
    }

  } finally {
    videoPath = await session.close({
      saveStorageState: !cancelled && results.some((r) => r.status === 'passed'),
      onSaveStorageState: opts.onSaveStorageState,
    })
  }

  return { results, blocked, cancelled, videoPath }
}
export * from './standardsRunner'
export * from './autonomousRunner'
export * from './autonomous/planExport'
export { observe, serializeObservation, serializeObservationOrDiff } from './autonomous/observe'

