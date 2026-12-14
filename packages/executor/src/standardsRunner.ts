/**
 * @file Deterministic Form Validation Standards Suite (`standardChecks`)
 *
 * **Purpose:**
 * Executes a non-destructive, automated 10-rule form validation and accessibility audit against the active
 * page or modal form (`STD-EMPTY`, `STD-PWD-MASK`, `STD-CASE-POLICY`, `STD-MIN-MAX`, `STD-EMAIL`,
 * `STD-NUMBER-DATE`, `STD-SPACES`, `STD-FILE-TYPE`, `STD-SEMANTIC`, and `STD-WRONG-CREDS`).
 *
 * **Key Contents:**
 * - `StandardCheckResult`: Per-rule outcome payload emitted via `onStep` and returned from `runFormStandardChecks`.
 * - Page/control helpers: `visibleLocator`, `safeFill`, `safeBlur`, `safeInputValue`, `safeSelectIndex`, `safeSetChecked`, `isSubmitControlDisabled`.
 * - Feedback exports: `readVisiblePageErrors`, `readVisiblePageError` (delegating to `collectFeedback`).
 * - Form analysis & validation harness: `detectForm`, `restampStdControls`, `ensureFormAlive`, `dismissAlertPopup`, `checkSubmissionBlocked`, `dummyForField`, `fillValidBaseline`, `runFormStandardChecks`.
 *
 * **How It Works:**
 * `runFormStandardChecks` inventories visible fields, selects, checkboxes, files, and the primary submit control via
 * `detectForm` (stamping `[data-std-id]` handles). While mutating checks run, a temporary Playwright route handler
 * intercepts and aborts live same-origin `POST`/`PUT`/`PATCH`/`DELETE` submissions so invalid test data never persists
 * on the backend. After the 30s-bounded checks finish, `restoreOrResetControls` restores original values/files and
 * reloads if stuck overlays or navigation occurred.
 */
import type { Page, Route } from 'playwright'
import { EXPLICIT_MODAL_SELECTOR, FALLBACK_MODAL_SELECTOR } from './autonomous/observe'
import { collectFeedback } from './autonomous/verify'

/** Result record for a single deterministic rule executed by `runFormStandardChecks`. */
export interface StandardCheckResult {
  ruleId: string
  ruleName: string
  category?: string
  status: 'passed' | 'failed' | 'skipped'
  ms: number
  pageName?: string
  formName?: string
  inputName?: string
  requiredFields?: string[]
  testedFields?: string[]
  semanticSummary?: string
  verifiedSummary?: string
  error?: string
}

interface FormField {
  selector: string
  stdId: string
  fallbackSelector: string
  initialValue: string
  tag: 'input' | 'textarea'
  kind: 'email' | 'password' | 'phone' | 'number' | 'url' | 'date' | 'textarea' | 'text'
  inputType?: string
  placeholderText?: string
  labelName: string
  required: boolean
  minLength: number | null
  maxLength: number | null
  minAttr: string | null
  maxAttr: string | null
  hasLabel: boolean
}

interface SelectControl {
  selector: string
  stdId: string
  fallbackSelector: string
  labelName: string
  required: boolean
  initialIndex: number
  isCurrentlyPlaceholder: boolean
  placeholderIndex: number
  validOptionIndex: number
  optionCount: number
}

interface CheckboxControl {
  selector: string
  stdId: string
  fallbackSelector: string
  labelName: string
  required: boolean
  initialChecked: boolean
}

interface FileControl {
  selector: string
  stdId: string
  fallbackSelector: string
  labelName: string
  required: boolean
  accept: string
  hadFiles: boolean
}

interface SemanticInventory {
  requiredFields: string[]
  selectNames: string[]
  selectEmptyCount: number
  checkboxCount: number
  checkboxGroups: string[]
  radioGroups: string[]
  textareaNames: string[]
  fileNames: string[]
  summary: string
}

interface BaselineContext {
  submitDisabledAtBaseline: boolean
  baselineErrors: string[]
  formAlive: boolean
}

const FILL_TIMEOUT_MS = 1500
const BLUR_TIMEOUT_MS = 1000

/**
 * Returns a Playwright locator targeting the first visible element matching `selector`.
 *
 * **Working:**
 * Chains `.locator('visible=true').first()` onto `page.locator(selector)`.
 *
 * @param page - Active Playwright `Page`.
 * @param selector - CSS or `[data-std-id]` selector string.
 * @returns Scoped visible-first `Locator`.
 */
function visibleLocator(page: Page, selector: string) {
  return page.locator(selector).locator('visible=true').first()
}

/**
 * Fills a form input/textarea safely and dispatches `input`, `keyup`, and `change` events so reactive frameworks update state.
 *
 * **Working:**
 * Uses `visibleLocator(page, selector).fill(...)` within `FILL_TIMEOUT_MS`, then dispatches bubbling DOM events; returns `false` on timeout/error.
 *
 * @param page - Active Playwright `Page`.
 * @param selector - Target element selector.
 * @param value - Text value to fill.
 * @returns `true` if filling succeeded; `false` otherwise.
 */
async function safeFill(page: Page, selector: string, value: string): Promise<boolean> {
  try {
    const loc = visibleLocator(page, selector)
    await loc.fill(value, { timeout: FILL_TIMEOUT_MS })
    await loc
      .evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      })
      .catch(() => {})
    return true
  } catch {
    return false
  }
}

/**
 * Blurs a form control to trigger `onBlur` validation handlers without throwing on stale elements.
 *
 * **Working:**
 * Calls `visibleLocator(page, selector).blur({ timeout: BLUR_TIMEOUT_MS })` and catches errors.
 *
 * @param page - Active Playwright `Page`.
 * @param selector - Target element selector.
 */
async function safeBlur(page: Page, selector: string): Promise<void> {
  await visibleLocator(page, selector).blur({ timeout: BLUR_TIMEOUT_MS }).catch(() => {})
}

/**
 * Reads the current `.inputValue()` of a visible input or textarea, returning `''` if unavailable.
 *
 * **Working:**
 * Invokes `visibleLocator(page, selector).inputValue({ timeout: BLUR_TIMEOUT_MS })` with a `''` fallback.
 *
 * @param page - Active Playwright `Page`.
 * @param selector - Target element selector.
 * @returns Current input value string.
 */
async function safeInputValue(page: Page, selector: string): Promise<string> {
  return visibleLocator(page, selector)
    .inputValue({ timeout: BLUR_TIMEOUT_MS })
    .catch(() => '')
}

/**
 * Selects an `<option>` by index on a `<select>` element, falling back to prototype value setter + DOM events if Playwright fails.
 *
 * **Working:**
 * Attempts `loc.selectOption({ index })`; on failure, sets `sel.options[idx].value` via `HTMLSelectElement.prototype` descriptor and dispatches `input`/`change`.
 *
 * @param page - Active Playwright `Page`.
 * @param selector - Target `<select>` selector.
 * @param index - Zero-based option index to select.
 * @returns `true` if selection succeeded; `false` on negative index or error.
 */
async function safeSelectIndex(page: Page, selector: string, index: number): Promise<boolean> {
  if (index < 0) return false
  try {
    const loc = visibleLocator(page, selector)
    await loc.selectOption({ index }, { timeout: FILL_TIMEOUT_MS }).catch(async () => {
      await loc.evaluate((el, idx) => {
        const sel = el as HTMLSelectElement
        if (sel && sel.options && idx >= 0 && idx < sel.options.length) {
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
          if (setter) setter.call(sel, sel.options[idx].value)
          else sel.selectedIndex = idx
          sel.dispatchEvent(new Event('input', { bubbles: true }))
          sel.dispatchEvent(new Event('change', { bubbles: true }))
        }
      }, index)
    })
    return true
  } catch {
    return false
  }
}

/**
 * Sets a checkbox's checked state, falling back to prototype setter + `input`/`change` events if Playwright's `setChecked` fails.
 *
 * **Working:**
 * Calls `loc.setChecked(checked)` and on catch updates `inp.checked` via `HTMLInputElement.prototype` descriptor when different.
 *
 * @param page - Active Playwright `Page`.
 * @param selector - Target checkbox selector.
 * @param checked - Desired boolean checked state.
 * @returns `true` on success; `false` on error.
 */
async function safeSetChecked(page: Page, selector: string, checked: boolean): Promise<boolean> {
  try {
    const loc = visibleLocator(page, selector)
    await loc.setChecked(checked, { timeout: FILL_TIMEOUT_MS }).catch(async () => {
      await loc.evaluate((el, val) => {
        const inp = el as HTMLInputElement
        if (inp.checked !== val) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set
          if (setter) setter.call(inp, val)
          else inp.checked = val
          inp.dispatchEvent(new Event('input', { bubbles: true }))
          inp.dispatchEvent(new Event('change', { bubbles: true }))
        }
      }, checked)
    })
    return true
  } catch {
    return false
  }
}

/**
 * Checks whether a submit control is disabled via native `.disabled`, `aria-disabled="true"`, `.disabled` class, or `pointer-events: none`.
 *
 * **Working:**
 * Evaluates disabled indicators in the browser on `visibleLocator(page, submitSelector)`, returning `false` on error.
 *
 * @param page - Active Playwright `Page`.
 * @param submitSelector - Selector for the form's submit button/input.
 * @returns `true` if the submit control appears disabled.
 */
async function isSubmitControlDisabled(page: Page, submitSelector: string): Promise<boolean> {
  return visibleLocator(page, submitSelector)
    .evaluate(
      (el) =>
        Boolean((el as HTMLButtonElement).disabled) ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.classList.contains('disabled') ||
        window.getComputedStyle(el).pointerEvents === 'none',
      undefined,
      { timeout: 1500 } as any
    )
    .catch(() => false)
}

/**
 * Collects currently visible error banners/alerts/messages from the page using `collectFeedback`.
 *
 * **Working:**
 * Awaits `collectFeedback(page)` and returns its `.errors` array.
 *
 * @param page - Active Playwright `Page`.
 * @returns Array of visible error message strings.
 */
export async function readVisiblePageErrors(page: Page): Promise<string[]> {
  return (await collectFeedback(page)).errors
}

/**
 * Returns the first visible error message on the page, or `null` if none are present.
 *
 * **Working:**
 * Calls `readVisiblePageErrors(page)` and returns `list[0] || null`.
 *
 * @param page - Active Playwright `Page`.
 * @returns Top visible error string, or `null`.
 */
export async function readVisiblePageError(page: Page): Promise<string | null> {
  const list = await readVisiblePageErrors(page)
  return list[0] || null
}

/**
 * Inspects the DOM to locate the active target form (or highest-z-index modal), stamp controls with `[data-std-id]`,
 * classify field kinds, resolve labels/constraints, identify the primary submit button, and summarize semantic inventory.
 *
 * **Working:**
 * 1. Clears prior `[data-std-id]` attributes and locates any open modal (`EXPLICIT_MODAL_SELECTOR` / `FALLBACK_MODAL_SELECTOR` / heuristic overlays).
 * 2. Resolves `targetForm` while excluding search/nav chrome forms and unrelated "Change Password" cards (unless the goal asks to change password).
 * 3. Catalogs visible editable inputs/textareas (`fields`), `<select>` controls (`selects`), checkboxes (`checkboxes`), and visible-step file inputs (`files`).
 * 4. Identifies the primary `submitEl` (skipping OAuth links, auth-switch anchors, and draft/cancel buttons) and builds `SemanticInventory`.
 *
 * @param page - Active Playwright `Page`.
 * @param formAgentId - Optional `[data-agent-id]` hint identifying the target form or submit button.
 * @param goal - Optional task goal text (used to decide whether password-change sections are in scope).
 * @returns Discovered form metadata, stamped control descriptors, submit selectors, and `SemanticInventory`.
 */
async function detectForm(
  page: Page,
  formAgentId?: string,
  goal?: string
): Promise<{
  pageName: string
  formName: string
  fields: FormField[]
  selects: SelectControl[]
  checkboxes: CheckboxControl[]
  files: FileControl[]
  submitSelector: string | null
  submitStdId: string | null
  submitFallbackSelector: string | null
  inModal: boolean
  isLoginContainer: boolean
  inventory: SemanticInventory
}> {
  return page.evaluate(
    ({ hintId, explicitSel, fallbackSel, goalText }) => {
      for (const old of Array.from(document.querySelectorAll('[data-std-id]'))) {
        old.removeAttribute('data-std-id')
      }

      let stdCounter = 0
      const stampEl = (el: Element): { stdId: string; selector: string } => {
        const stdId = `std-${++stdCounter}`
        el.setAttribute('data-std-id', stdId)
        return { stdId, selector: `[data-std-id="${stdId}"]` }
      }

      const cleanText = (s?: string | null) =>
        (s || '').replace(/\s+/g, ' ').replace(/\s*[*:]+\s*$/, '').trim()
      const humanize = (raw: string) =>
        raw
          .replace(/^#/, '')
          .replace(/^first_/i, '')
          .replace(/^cpassword$/i, 'Confirm Password')
          .replace(/[_-]+/g, ' ')
          .replace(/([a-z])([A-Z])/g, '$1 $2')
          .replace(/\b\w/g, (c) => c.toUpperCase())
          .trim()
      const isVisibleEl = (node: Element) => {
        const style = window.getComputedStyle(node)
        const rect = node.getBoundingClientRect()
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0' &&
          rect.width > 0 &&
          rect.height > 0 &&
          (style.position === 'fixed' || (node as HTMLElement).offsetParent !== null)
        )
      }
      const countVisibleInputs = (root: Element) =>
        Array.from(root.querySelectorAll('input, textarea, select')).filter((el) => {
          if (!isVisibleEl(el)) return false
          const t = (el.getAttribute('type') || 'text').toLowerCase()
          return !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(t)
        }).length

      const hintEl = hintId ? document.querySelector(`[data-agent-id="${CSS.escape(hintId)}"]`) : null
      const hintForm = hintEl?.closest('form') || null

      const isBackdropOrSidebar = (node: Element): boolean => {
        if (
          node.matches(
            'html, body, header, nav, footer, aside, main, [role="main"], [role="navigation"], [role="banner"], [role="contentinfo"], #root, #app, #__next'
          ) ||
          Boolean(node.closest('header, nav, footer, aside')) ||
          Boolean(node.querySelector('main, [role="main"]'))
        ) {
          return true
        }
        const cls = typeof node.className === 'string' ? node.className : ''
        const meta = `${cls} ${node.id || ''}`
        if (
          /(?:^|[-_\s])(sidebar|side-?bar|sidenav|side-?nav|nav-?drawer|backdrop|modal-?backdrop|overlay-?backdrop|toast|toaster|snackbar)(?:$|[-_\s])/i.test(
            meta
          )
        ) {
          return true
        }
        if (
          /(?:^|[-_\s])drawer(?:$|[-_\s])/i.test(meta) &&
          !node.matches('[role="dialog"], [aria-modal="true"]')
        ) {
          return true
        }
        return false
      }
      const isDialogVis = (m: Element) => {
        if (isBackdropOrSidebar(m)) return false
        if (!isVisibleEl(m)) return false
        if (window.getComputedStyle(m).pointerEvents === 'none') return false
        let cur: Element | null = m
        while (cur && cur !== document.body && cur !== document.documentElement) {
          if (cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert')) return false
          if (
            cur.hasAttribute('hidden') ||
            cur.classList.contains('d-none') ||
            cur.classList.contains('hidden')
          ) {
            return false
          }
          const cs = window.getComputedStyle(cur)
          if (
            cs.display === 'none' ||
            cs.visibility === 'hidden' ||
            parseFloat(cs.opacity || '1') <= 0.05
          ) {
            return false
          }
          cur = cur.parentElement
        }
        const r = m.getBoundingClientRect()
        return (
          r.width > 180 &&
          r.height > 120 &&
          r.bottom > 0 &&
          r.top < window.innerHeight &&
          r.right > 0 &&
          r.left < window.innerWidth
        )
      }

      let modalCandidates = Array.from(document.querySelectorAll(explicitSel)).filter(isDialogVis)
      if (modalCandidates.length === 0) {
        modalCandidates = Array.from(document.querySelectorAll(fallbackSel)).filter((m) => {
          if (!isDialogVis(m)) return false
          if (m.matches('header, nav, footer, main') || m.closest('header, nav, footer')) return false
          const s = window.getComputedStyle(m)
          const r = m.getBoundingClientRect()
          const z = parseInt(s.zIndex || '0', 10)
          const effZ = Number.isFinite(z) ? z : 0
          if (m.matches('[role="dialog"], .modal') && (s.position === 'fixed' || effZ >= 50)) {
            return true
          }
          if ((s.position === 'fixed' || (s.position === 'absolute' && effZ >= 10)) && r.width > 240 && r.height > 140) {
            return Array.from(m.querySelectorAll('input:not([type="hidden"]), select, textarea, button')).some(
              isVisibleEl
            )
          }
          return false
        })
      }
      if (modalCandidates.length === 0) {
        modalCandidates = Array.from(
          document.querySelectorAll(
            'body > div, body > section, #__next > div, #root > div, [class*="overlay" i], [class*="backdrop" i], [class*="fixed" i], [id*="modal" i], [id*="popup" i], [id*="dialog" i], [id*="auth" i], [style*="z-index"]'
          )
        )
          .filter((m) => {
            if (!isDialogVis(m)) return false
            if (['HTML', 'BODY', 'MAIN', 'HEADER', 'NAV', 'FOOTER'].includes(m.tagName)) return false
            if (['root', '__next', 'app'].includes(m.id)) return false
            if (m.closest('header, nav, footer')) return false
            const s = window.getComputedStyle(m)
            const r = m.getBoundingClientRect()
            const z = parseInt(s.zIndex || '0', 10)
            const effZ = Number.isFinite(z) ? z : 0
            if (!(s.position === 'fixed' || (s.position === 'absolute' && effZ >= 10))) return false
            if (r.width < 240 || r.height < 140) return false
            if (hintEl && !m.contains(hintEl)) {
              const hasInputs = countVisibleInputs(m) >= 1
              const hasBtn = Array.from(
                m.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')
              ).some(isVisibleEl)
              if (!hasInputs || !hasBtn) return false
            }
            return countVisibleInputs(m) >= 1
          })
          .map((m) => {
            const mr = m.getBoundingClientRect()
            if (mr.width < window.innerWidth * 0.85 || mr.height < window.innerHeight * 0.85) return m
            const totalInputs = countVisibleInputs(m)
            const card = Array.from(m.querySelectorAll('div, section, article, form')).find((c) => {
              if (!isVisibleEl(c)) return false
              if (hintEl && !c.contains(hintEl)) return false
              const cr = c.getBoundingClientRect()
              return (
                cr.width >= 240 &&
                cr.width <= window.innerWidth * 0.9 &&
                cr.height >= 140 &&
                countVisibleInputs(c) === totalInputs &&
                Array.from(
                  c.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')
                ).some(isVisibleEl)
              )
            })
            return card || m
          })
      }

      const NAV_HEADER_CHROME_SEL =
        'header, nav, [role="banner"], [role="navigation"], [role="search"], .navbar, .header, .site-header, .top-header, .main-header'
      const PAGE_CHROME_EXCLUDE_SEL =
        'header, nav, footer, [role="banner"], [role="navigation"], [role="search"], .navbar, .header, .site-header, .top-header, .main-header'

      const isSearchOrNavForm = (formEl: Element): boolean => {
        if (formEl.closest(NAV_HEADER_CHROME_SEL)) return true
        if (formEl.getAttribute('role') === 'search') return true
        const visInputs = Array.from(formEl.querySelectorAll('input, textarea, select')).filter((el) => {
          if (!isVisibleEl(el)) return false
          const t = (el.getAttribute('type') || 'text').toLowerCase()
          return !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(t)
        })
        if (visInputs.length === 1) {
          const inp = visInputs[0]
          const t = (inp.getAttribute('type') || 'text').toLowerCase()
          if (t === 'search') return true
          const metaTxt = [
            inp.getAttribute('placeholder') || '',
            inp.getAttribute('name') || '',
            inp.getAttribute('aria-label') || '',
          ].join(' ')
          if (/\b(search|find|query|lookup)\b/i.test(metaTxt)) return true
        }
        return false
      }

      const countNonChromeInputs = (root: Element) =>
        Array.from(root.querySelectorAll('input, textarea, select')).filter((el) => {
          if (!isVisibleEl(el)) return false
          if (el.closest(PAGE_CHROME_EXCLUDE_SEL)) return false
          const t = (el.getAttribute('type') || 'text').toLowerCase()
          return !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(t)
        }).length

      const findHintContainer = (el: Element): Element | null => {
        let cur: Element | null = el.parentElement
        while (cur && cur !== document.body && cur !== document.documentElement) {
          if (cur.matches('header, nav, footer, main, [role="main"]')) break
          if (cur.id === 'root' || cur.id === '__next' || cur.id === 'app') break
          if (isVisibleEl(cur) && countVisibleInputs(cur) >= 1) {
            return cur
          }
          cur = cur.parentElement
        }
        return null
      }

      const allowPasswordChangeForm = /\b(?:change|reset|update)\s+(?:my\s+|your\s+)?password\b/i.test(
        goalText || ''
      )
      const isPasswordChangeContainer = (root: Element | null): boolean => {
        if (!root) return false
        const headingSel =
          'h1, h2, h3, h4, h5, legend, .card-title, .card-header, .form-title, .modal-title, .section-title, .panel-title'
        const readHeadingMatch = (el: Element | null) =>
          Boolean(el && isVisibleEl(el) && /change\s+password/i.test(cleanText(el.textContent)))
        if (Array.from(root.querySelectorAll(headingSel)).some(readHeadingMatch)) {
          return true
        }
        if (readHeadingMatch(root.previousElementSibling)) return true
        const cardParent = root.closest(
          '.card, section, fieldset, .panel, .box, [class*="card" i], [class*="section" i]'
        )
        if (cardParent && cardParent !== root) {
          const cardHeading = Array.from(cardParent.querySelectorAll(headingSel)).find(
            (h) => isVisibleEl(h) && !root.contains(h)
          )
          if (readHeadingMatch(cardHeading || null)) return true
        }
        const rootText = cleanText(root.textContent).slice(0, 300)
        const isRegOrSignup = /\b(regist|sign\s*up|create\s*account|join(?:\s+\w+)?)\b/i.test(rootText)
        let hasOldOrNewPwd = false
        let hasConfirmPwd = false
        for (const inp of Array.from(root.querySelectorAll('input'))) {
          if (!isVisibleEl(inp)) continue
          const t = (inp.getAttribute('type') || 'text').toLowerCase()
          if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(t)) continue
          const id = inp.getAttribute('id') || ''
          const lblEl = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null
          const closestLbl = inp.closest('label')
          const meta = [
            inp.getAttribute('aria-label') || '',
            inp.getAttribute('placeholder') || '',
            inp.getAttribute('name') || '',
            id,
            lblEl?.textContent || '',
            closestLbl?.textContent || '',
          ].join(' ')
          if (/\b(?:old|current|new)[\s_-]*password\b/i.test(meta)) {
            hasOldOrNewPwd = true
          }
          if (/\bconfirm[\s_-]*password\b/i.test(meta) || /\bcpassword\b/i.test(meta)) {
            hasConfirmPwd = true
          }
        }
        if (hasOldOrNewPwd) return true
        if (hasConfirmPwd && !isRegOrSignup) {
          const allPwdCount = Array.from(root.querySelectorAll('input[type="password"]')).filter(isVisibleEl).length
          const nonPwdCount = Array.from(root.querySelectorAll('input, textarea, select')).filter((el) => {
            if (!isVisibleEl(el)) return false
            const t = (el.getAttribute('type') || 'text').toLowerCase()
            return !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'password'].includes(t)
          }).length
          if (allPwdCount >= 2 && nonPwdCount === 0) return true
        }
        return false
      }
      const shouldSkipForm = (f: Element | null) =>
        Boolean(f && !allowPasswordChangeForm && isPasswordChangeContainer(f))

      const inspectScope = (activeModal: Element | null) => {
        for (const old of Array.from(document.querySelectorAll('[data-std-id]'))) {
          old.removeAttribute('data-std-id')
        }
        stdCounter = 0

        let targetForm: Element | null = null
        let excludeChromeControls = false

        if (activeModal) {
        const modalForms = Array.from(activeModal.querySelectorAll('form')).filter(
          (f) => isVisibleEl(f) && !shouldSkipForm(f)
        )
        if (hintForm && activeModal.contains(hintForm) && isVisibleEl(hintForm) && !shouldSkipForm(hintForm)) {
          targetForm = hintForm
        } else if (modalForms.length > 0) {
          targetForm = modalForms.slice().sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
        } else if (!shouldSkipForm(activeModal)) {
          targetForm = activeModal
        }
      } else {
        const visibleForms = Array.from(document.querySelectorAll('form')).filter(isVisibleEl)
        const nonNavForms = visibleForms.filter((f) => !isSearchOrNavForm(f) && !shouldSkipForm(f))
        const nonNavFormsWithInputs = nonNavForms.filter((f) => countVisibleInputs(f) > 0)
        const nonFooterFormsWithInputs = nonNavFormsWithInputs.filter((f) => !f.closest('footer'))
        const hintInNonChrome = Boolean(hintEl && !hintEl.closest(PAGE_CHROME_EXCLUDE_SEL))
        const rawHintContainer = hintEl && hintInNonChrome && isVisibleEl(hintEl) ? findHintContainer(hintEl) : null
        const hintContainer = rawHintContainer && !shouldSkipForm(rawHintContainer) ? rawHintContainer : null
        const fallbackRoot = document.querySelector('main, [role="main"]') || document.body

        if (hintForm && isVisibleEl(hintForm) && !isSearchOrNavForm(hintForm) && !shouldSkipForm(hintForm)) {
          targetForm = hintForm
        } else if (hintContainer) {
          targetForm = hintContainer
        } else if (nonFooterFormsWithInputs.length > 0) {
          targetForm = nonFooterFormsWithInputs
            .slice()
            .sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
        } else if (
          (hintInNonChrome || countNonChromeInputs(fallbackRoot) >= 2) &&
          !shouldSkipForm(fallbackRoot)
        ) {
          targetForm = fallbackRoot
          excludeChromeControls = true
        } else if (nonNavFormsWithInputs.length > 0) {
          targetForm = nonNavFormsWithInputs
            .slice()
            .sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
        } else if (nonNavForms.length > 0) {
          targetForm = nonNavForms
            .slice()
            .sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
        }
      }

      const pathSegs = window.location.pathname.split('/').filter(Boolean)
      const routeSegment = pathSegs[pathSegs.length - 1] || ''
      const modalTitle = activeModal
        ? Array.from(
            activeModal.querySelectorAll('h1, h2, h3, h4, h5, .modal-title, [class*="title" i], [class*="heading" i]')
          )
            .filter(isVisibleEl)
            .map((el) => cleanText(el.textContent))
            .find((t) => t.length >= 2 && t.length <= 45)
        : undefined
      const pageHeading = Array.from(document.querySelectorAll('main h1, .page-title, h1'))
        .filter(isVisibleEl)
        .map((el) => cleanText(el.textContent))
        .find((t) => t.length >= 2 && t.length <= 45)
      const docTitleHead = cleanText((document.title || '').split(/[|\-—–]/)[0])
      const pageName =
        (activeModal && modalTitle) ||
        pageHeading ||
        (routeSegment ? humanize(routeSegment) : 'Home') ||
        docTitleHead ||
        'Home'

      const emptyInventory: SemanticInventory = {
        requiredFields: [],
        selectNames: [],
        selectEmptyCount: 0,
        checkboxCount: 0,
        checkboxGroups: [],
        radioGroups: [],
        textareaNames: [],
        fileNames: [],
        summary: 'No form controls detected',
      }
      if (!targetForm) {
        return {
          pageName,
          formName: 'Form',
          fields: [],
          selects: [],
          checkboxes: [],
          files: [],
          submitSelector: null,
          submitStdId: null,
          submitFallbackSelector: null,
          inModal: Boolean(activeModal),
          isLoginContainer: false,
          inventory: emptyInventory,
        }
      }

      const formHeading = Array.from(
        targetForm.querySelectorAll('h1, h2, h3, legend, .card-title, .form-title, .modal-title')
      )
        .filter(isVisibleEl)
        .map((el) => cleanText(el.textContent))
        .find((t) => t.length >= 2 && t.length <= 48)
      const formAttrName =
        cleanText(targetForm.getAttribute('aria-label')) ||
        cleanText(targetForm.getAttribute('data-form-name')) ||
        cleanText(targetForm.getAttribute('name')) ||
        cleanText(targetForm.getAttribute('id'))
      const rawFormLabel = formHeading || (formAttrName ? humanize(formAttrName) : '')
      const formName = rawFormLabel
        ? /form$/i.test(rawFormLabel)
          ? rawFormLabel
          : `${rawFormLabel} Form`
        : /form$/i.test(pageName)
          ? pageName
          : `${pageName} Form`

      const targetFormId = targetForm.getAttribute('id')
      const scopePrefix =
        targetForm.tagName.toLowerCase() === 'form'
          ? targetFormId
            ? `form#${CSS.escape(targetFormId)} `
            : 'form '
          : ''

      const buildFallbackSelector = (el: Element, tag: string, idx: number, extraFilter = '') => {
        const id = el.getAttribute('id') || ''
        const name = el.getAttribute('name') || ''
        if (id) return `#${CSS.escape(id)}`
        if (name) return `${scopePrefix}${tag}${extraFilter}[name="${name.replace(/"/g, '\\"')}"]`
        return `${scopePrefix}${tag}${extraFilter}:nth-of-type(${idx + 1})`
      }

      const extractOwnLabelRaw = (lbl: Element | null | undefined): string => {
        if (!lbl) return ''
        const clone = lbl.cloneNode(true) as HTMLElement
        clone
          .querySelectorAll(
            'input, select, textarea, button, script, style, .error, .invalid-feedback, .error-message, .form-error, .text-danger, [id$="-error"], [role="alert"]'
          )
          .forEach((n) => n.remove())
        return (clone.textContent || '').replace(/\s+/g, ' ').trim()
      }

      const cleanExtractedLabel = (rawTxt: string, ph: string): string => {
        if (!rawTxt) return ''
        let txt = rawTxt.replace(/\s+/g, ' ').trim()
        const normPh = ph.replace(/\s+/g, ' ').trim()
        if (normPh && txt.length > normPh.length) {
          const escapedPh = normPh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          txt = txt.replace(new RegExp(`\\s*${escapedPh}\\s*$`, 'i'), '').trim()
        }
        txt = cleanText(txt).replace(/\s*\*\s*/g, ' ').replace(/\s+/g, ' ').trim()
        const enterEcho = txt.match(
          /^(.{2,45}?)\s+(?:enter|select|choose|type|input)\s+(?:your\s+)?\1$/i
        )
        if (enterEcho) txt = enterEcho[1].trim()
        return cleanText(txt)
      }

      const resolveFieldMeta = (el: Element, idx: number) => {
        const name = el.getAttribute('name') || ''
        const id = el.getAttribute('id') || ''
        const placeholder = el.getAttribute('placeholder') || ''
        const labelFor = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null
        const closestLabel = el.closest('label')
        const container = el.closest('.form-group, .field, .mb-3, .col, td, fieldset')
        let containerLabel =
          container && container.querySelectorAll('input:not([type="hidden"]), select, textarea').length <= 2
            ? container.querySelector('label, .form-label, .control-label, legend')
            : null
        if (!container && !containerLabel) {
          let p = el.parentElement
          for (let depth = 0; depth < 3 && p && p !== targetForm; depth++, p = p.parentElement) {
            if (p.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 1) {
              const lbl = p.querySelector('label, .form-label, .control-label, legend')
              if (lbl) {
                containerLabel = lbl
                break
              }
            } else {
              break
            }
          }
        }
        const labelForRaw = extractOwnLabelRaw(labelFor)
        const closestLabelRaw = extractOwnLabelRaw(closestLabel)
        const containerLabelRaw = extractOwnLabelRaw(containerLabel)
        const rawLabel =
          el.getAttribute('aria-label') ||
          labelForRaw ||
          closestLabelRaw ||
          containerLabelRaw ||
          placeholder ||
          ''
        const cleanedPlaceholder = cleanText(placeholder).replace(/^(enter|type|input)\s+(your\s+)?/i, '')
        const safePlaceholder = /^[•*·.\-\s]+$/.test(cleanedPlaceholder) ? '' : cleanedPlaceholder
        const labelName =
          cleanExtractedLabel(el.getAttribute('aria-label') || '', placeholder) ||
          cleanExtractedLabel(labelForRaw, placeholder) ||
          cleanExtractedLabel(closestLabelRaw, placeholder) ||
          cleanExtractedLabel(containerLabelRaw, placeholder) ||
          safePlaceholder ||
          humanize(name || id || `Field ${idx + 1}`)
        const isOptional = /\(optional\)/i.test(rawLabel) || /\(optional\)/i.test(placeholder)
        const isReq =
          !isOptional &&
          (el.hasAttribute('required') ||
            el.getAttribute('aria-required') === 'true' ||
            rawLabel.includes('*') ||
            placeholder.includes('*'))
        return {
          labelName: labelName.slice(0, 60),
          isReq,
          hasLabel: Boolean(
            el.getAttribute('aria-label') ||
              el.getAttribute('aria-labelledby') ||
              placeholder ||
              labelFor ||
              closestLabel ||
              containerLabel
          ),
        }
      }

      const isInsideSkippedPwdSection = (el: Element): boolean => {
        if (allowPasswordChangeForm) return false
        const sectionHost = el.closest('form, .card, section, fieldset, .panel, .box')
        if (sectionHost && sectionHost !== targetForm && targetForm.contains(sectionHost)) {
          if (isPasswordChangeContainer(sectionHost)) return true
        }
        const id = el.getAttribute('id') || ''
        const lblEl = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null
        const meta = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.getAttribute('name') || '',
          id,
          lblEl?.textContent || '',
          el.closest('label')?.textContent || '',
        ].join(' ')
        return /\b(?:old|current|new)[\s_-]*password\b/i.test(meta)
      }

      const isAllowedInTarget = (el: Element) =>
        (!excludeChromeControls || !el.closest(PAGE_CHROME_EXCLUDE_SEL)) && !isInsideSkippedPwdSection(el)

      const inputs = Array.from(targetForm.querySelectorAll('input, textarea')).filter((el) => {
        const html = el as HTMLInputElement
        if (!isVisibleEl(html) || html.disabled || html.readOnly || !isAllowedInTarget(html)) return false
        const t = (el.getAttribute('type') || 'text').toLowerCase()
        return !['hidden', 'submit', 'button', 'reset', 'checkbox', 'radio', 'file'].includes(t)
      })

      const fields: FormField[] = inputs.map((el, idx) => {
        const tag = el.tagName.toLowerCase() as 'input' | 'textarea'
        const type = (el.getAttribute('type') || 'text').toLowerCase()
        const name = el.getAttribute('name') || ''
        const id = el.getAttribute('id') || ''
        const placeholder = el.getAttribute('placeholder') || ''
        const meta = resolveFieldMeta(el, idx)
        const combined = `${name} ${id} ${placeholder} ${meta.labelName}`.toLowerCase()

        let kind: FormField['kind'] = 'text'
        if (type === 'password') kind = 'password'
        else if (type === 'date') kind = 'date'
        else if (type === 'email' || /email|e-mail/.test(combined)) kind = 'email'
        else if (type === 'tel' || /\b(phone|mobile|contact|tel)\b/.test(combined)) kind = 'phone'
        else if (type === 'url' || /\b(website|homepage|portfolio\s*url)\b/.test(combined)) kind = 'url'
        else if (type === 'number' || /\b(pin\s*code|zip|postal|age|experience|quantity|qty)\b/.test(combined)) {
          kind = 'number'
        } else if (tag === 'textarea') kind = 'textarea'

        const minLenAttr = el.getAttribute('minlength')
        const maxLenAttr = el.getAttribute('maxlength')
        const stamped = stampEl(el)

        return {
          selector: stamped.selector,
          stdId: stamped.stdId,
          fallbackSelector: buildFallbackSelector(el, tag, idx),
          initialValue: (el as HTMLInputElement | HTMLTextAreaElement).value || '',
          tag,
          kind,
          inputType: type,
          placeholderText: placeholder,
          labelName: meta.labelName,
          required: meta.isReq,
          minLength: minLenAttr ? Number(minLenAttr) : null,
          maxLength: maxLenAttr ? Number(maxLenAttr) : null,
          minAttr: el.getAttribute('min'),
          maxAttr: el.getAttribute('max'),
          hasLabel: meta.hasLabel,
        }
      })

      const isPlaceholderOpt = (opt?: HTMLOptionElement) => {
        if (!opt) return true
        const val = (opt.value || '').trim()
        const txt = (opt.text || '').trim()
        return !val || /^(select|choose|pick|--|all\s+|$)/i.test(txt)
      }

      const visibleSelects = Array.from(targetForm.querySelectorAll('select')).filter(
        (s) => isVisibleEl(s) && !(s as HTMLSelectElement).disabled && isAllowedInTarget(s)
      )
      const selects: SelectControl[] = []
      const selectNames: string[] = []
      let selectEmptyCount = 0
      const requiredSet = new Set<string>(fields.filter((f) => f.required).map((f) => f.labelName))

      visibleSelects.forEach((el, i) => {
        const sel = el as HTMLSelectElement
        const meta = resolveFieldMeta(sel, i)
        const opts = Array.from(sel.options)
        const firstOptTxt = opts[0]?.text?.trim() || ''
        const nm = cleanText(meta.labelName || sel.getAttribute('name') || firstOptTxt) || `Select ${i + 1}`
        const isReq = meta.isReq || firstOptTxt.includes('*')
        selectNames.push(humanize(nm))
        if (isReq) requiredSet.add(humanize(nm))

        const placeholderIndex = opts.findIndex((o) => isPlaceholderOpt(o))
        const validOptionIndex = opts.findIndex((o) => !o.disabled && !isPlaceholderOpt(o))
        if (validOptionIndex < 0) selectEmptyCount++
        const stamped = stampEl(sel)

        selects.push({
          selector: stamped.selector,
          stdId: stamped.stdId,
          fallbackSelector: buildFallbackSelector(sel, 'select', i),
          labelName: humanize(nm).slice(0, 60),
          required: isReq,
          initialIndex: sel.selectedIndex,
          isCurrentlyPlaceholder: isPlaceholderOpt(opts[sel.selectedIndex]),
          placeholderIndex,
          validOptionIndex,
          optionCount: opts.length,
        })
      })

      const visibleCheckboxes = Array.from(targetForm.querySelectorAll('input[type="checkbox"]')).filter(
        (c) => isVisibleEl(c) && !(c as HTMLInputElement).disabled && isAllowedInTarget(c)
      )
      const checkboxes: CheckboxControl[] = []
      const checkboxGroupSet = new Set<string>()
      visibleCheckboxes.forEach((cb, i) => {
        const inp = cb as HTMLInputElement
        const meta = resolveFieldMeta(cb, i)
        const grp = cleanText(
          cb.getAttribute('name') ||
            cb.closest('.form-group, .field, section, fieldset, div')?.querySelector('label, h4, h5, legend')?.textContent ||
            `Checkbox ${i + 1}`
        )
        if (grp) checkboxGroupSet.add(humanize(grp).slice(0, 40))
        const isReq = meta.isReq || /\b(agree|terms|privacy|consent|accept)\b/i.test(meta.labelName)
        if (isReq) requiredSet.add(meta.labelName)
        const stamped = stampEl(cb)
        checkboxes.push({
          selector: stamped.selector,
          stdId: stamped.stdId,
          fallbackSelector: buildFallbackSelector(cb, 'input', i, '[type="checkbox"]'),
          labelName: meta.labelName,
          required: isReq,
          initialChecked: inp.checked,
        })
      })

      const visibleRadios = Array.from(targetForm.querySelectorAll('input[type="radio"]')).filter(
        (r) => isVisibleEl(r) && isAllowedInTarget(r)
      )
      const radioGroupSet = new Set<string>()
      visibleRadios.forEach((rb, i) => {
        radioGroupSet.add(humanize(cleanText(rb.getAttribute('name') || `Radio ${i + 1}`)))
      })

      const textareaNames = fields.filter((f) => f.tag === 'textarea').map((f) => f.labelName)

      // Only include file inputs whose ancestor chain up to targetForm is actually visible (skip hidden wizard steps)
      const allFiles = Array.from(targetForm.querySelectorAll('input[type="file"]')).filter((fl) => {
        if (!isAllowedInTarget(fl)) return false
        let cur: Element | null = fl.parentElement
        while (cur && cur !== targetForm.parentElement) {
          const style = window.getComputedStyle(cur)
          const rect = cur.getBoundingClientRect()
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            parseFloat(style.opacity || '1') <= 0.05 ||
            rect.width <= 1 ||
            rect.height <= 1
          ) {
            return false
          }
          if (cur === targetForm) break
          cur = cur.parentElement
        }
        return true
      })
      const files: FileControl[] = []
      const fileNames: string[] = []
      allFiles.forEach((fl, i) => {
        const meta = resolveFieldMeta(fl, i)
        const label = meta.labelName || `File Upload ${i + 1}`
        fileNames.push(label)
        if (meta.isReq) requiredSet.add(label)
        const stamped = stampEl(fl)
        files.push({
          selector: stamped.selector,
          stdId: stamped.stdId,
          fallbackSelector: buildFallbackSelector(fl, 'input', i, '[type="file"]'),
          labelName: label,
          required: meta.isReq,
          accept: (fl.getAttribute('accept') || '').trim(),
          hadFiles: ((fl as HTMLInputElement).files?.length ?? 0) > 0,
        })
      })

      const summaryParts: string[] = []
      if (fields.length) summaryParts.push(`Inputs (${fields.length})`)
      if (selectNames.length) summaryParts.push(`Select (${selectNames.length}: ${selectNames.slice(0, 5).join(', ')})`)
      if (visibleCheckboxes.length) summaryParts.push(`Checkbox (${visibleCheckboxes.length})`)
      if (radioGroupSet.size) summaryParts.push(`Radio (${radioGroupSet.size})`)
      if (textareaNames.length) summaryParts.push(`Textarea (${textareaNames.length}: ${textareaNames.join(', ')})`)
      if (fileNames.length) summaryParts.push(`File (${fileNames.length}: ${fileNames.join(', ')})`)

      const inventory: SemanticInventory = {
        requiredFields: Array.from(requiredSet),
        selectNames,
        selectEmptyCount,
        checkboxCount: visibleCheckboxes.length,
        checkboxGroups: Array.from(checkboxGroupSet).slice(0, 6),
        radioGroups: Array.from(radioGroupSet),
        textareaNames,
        fileNames,
        summary: summaryParts.join(' · ') || 'Standard inputs',
      }

      const getSubmitControlText = (b: Element) =>
        ((b as HTMLInputElement).value || b.textContent || '').replace(/\s+/g, ' ').trim()

      const hasPasswordField = fields.some((f) => f.kind === 'password')
      const modalTitleTxt = activeModal?.querySelector('h1, h2, h3, h4, h5, .modal-title')?.textContent || ''
      const formHeadingTxt = `${formName} ${modalTitleTxt}`
      const isRegistrationFormOrModal =
        /\b(regist|sign\s*up|create\s*account|join(?:\s+\w+)?|get\s*started)\b/i.test(formHeadingTxt)
      const isLoginFormOrModal =
        (!isRegistrationFormOrModal && /\b(log\s*in|sign\s*in)\b/i.test(formHeadingTxt)) ||
        (hasPasswordField && fields.length <= 4 && !isRegistrationFormOrModal)

      const authSwitchPhraseRe =
        /\b(already\s+have\s+(?:a|an)\s+account|not\s+registered|don'?t\s+have\s+an?\s+account|forgot\s+(?:your\s+)?password|sign\s*in\s*with\s*(?:google|facebook|apple|github)|continue\s+with\s*(?:google|facebook|apple|github))\b/i
      const oauthProviderRe = /\b(google|facebook|apple|github|microsoft|linkedin)\b/i

      const isDisallowedAuthAnchor = (b: Element) => {
        const txt = getSubmitControlText(b)
        if (!txt) return false
        if (oauthProviderRe.test(txt) || authSwitchPhraseRe.test(txt)) {
          return true
        }
        const tag = b.tagName.toLowerCase()
        const isAnchor = tag === 'a'
        const isNativeSubmit =
          (tag === 'button' && ((b as HTMLButtonElement).type || 'submit').toLowerCase() === 'submit') ||
          (tag === 'input' && (b as HTMLInputElement).type.toLowerCase() === 'submit')
        if (!isNativeSubmit) {
          const wrap = b.closest('p, small, span, li, div')
          if (
            wrap &&
            !wrap.querySelector('input:not([type="hidden"]), select, textarea') &&
            (wrap.textContent || '').trim().length <= 160 &&
            authSwitchPhraseRe.test((wrap.textContent || '').replace(/\s+/g, ' ').trim())
          ) {
            return true
          }
        }
        const href = isAnchor ? (b.getAttribute('href') || '').trim() : ''
        const hasHref = Boolean(href && href !== '#' && !/^javascript:/i.test(href))
        if (isAnchor && hasHref && /\b(sign\s*up|sign\s*in|log\s*in|create\s*account|forgot)\b/i.test(txt)) {
          return true
        }
        if (isLoginFormOrModal && /\b(sign\s*up|create\s*account|register|join\s+now|forgot)\b/i.test(txt)) {
          return true
        }
        if (isRegistrationFormOrModal && /\b(sign\s*in|log\s*in|forgot)\b/i.test(txt)) {
          return true
        }
        return false
      }

      const isSubmitText = (b: Element) => {
        if (isDisallowedAuthAnchor(b)) return false
        const txt = getSubmitControlText(b)
        return (
          /\b(sign\s*in|log\s*in|login|sign\s*up|register|join(?:\s+\w+)?|get\s*started|submit|save|create|update|publish|verify|preview|next|continue)\b/i.test(
            txt
          ) ||
          /^\s*add(?:\s+(?:post|category|new(?:\s+\w+)?|item|entry|record|user|member|blog|article|page|product|list|skill|skills|education|experience|service|award))?\s*$/i.test(
            txt
          )
        )
      }

      const isDraftBtn = (b: Element) =>
        /\b(save\s+as\s+draft|draft|cancel|close|dismiss|back|previous)\b/i.test(
          getSubmitControlText(b)
        )

      const nativeSubmitCandidates = Array.from(
        targetForm.querySelectorAll('button[type="submit"], input[type="submit"]')
      ).filter((b) => isVisibleEl(b) && isAllowedInTarget(b) && !isDisallowedAuthAnchor(b))
      const nativeSubmitBtn =
        nativeSubmitCandidates.find((b) => !isDraftBtn(b)) || nativeSubmitCandidates[0] || null

      const loginSubmitBtn = isLoginFormOrModal
        ? Array.from(targetForm.querySelectorAll('button, input[type="button"], [role="button"]')).find(
            (b) =>
              isVisibleEl(b) &&
              isAllowedInTarget(b) &&
              !isDisallowedAuthAnchor(b) &&
              /\b(login|log\s*in|sign\s*in|submit)\b/i.test(getSubmitControlText(b))
          ) || null
        : null

      const primaryBtnCandidates = Array.from(
        targetForm.querySelectorAll('button, input[type="button"], [role="button"]')
      ).filter((b) => isVisibleEl(b) && isAllowedInTarget(b) && isSubmitText(b))
      const primaryButtonSubmit =
        primaryBtnCandidates.find((b) => !isDraftBtn(b)) || primaryBtnCandidates[0] || null

      const validHintEl =
        hintEl &&
        (!activeModal || activeModal.contains(hintEl)) &&
        (!targetForm || targetForm.contains(hintEl)) &&
        isVisibleEl(hintEl) &&
        isAllowedInTarget(hintEl) &&
        !isDisallowedAuthAnchor(hintEl) &&
        !isDraftBtn(hintEl) &&
        (hintEl.tagName.toLowerCase() === 'button' ||
          hintEl.tagName.toLowerCase() === 'a' ||
          hintEl.getAttribute('role') === 'button' ||
          (hintEl.tagName.toLowerCase() === 'input' &&
            ['submit', 'button'].includes((hintEl as HTMLInputElement).type.toLowerCase())))
          ? hintEl
          : null

      const styledAnchorSubmit =
        Array.from(targetForm.querySelectorAll('a.btn, a[class*="btn"], a[role="button"]')).find(
          (b) => isVisibleEl(b) && isAllowedInTarget(b) && isSubmitText(b) && !isDraftBtn(b)
        ) || null

      const submitEl =
        validHintEl ||
        nativeSubmitBtn ||
        loginSubmitBtn ||
        primaryButtonSubmit ||
        styledAnchorSubmit ||
        Array.from(targetForm.querySelectorAll('a')).find(
          (b) => isVisibleEl(b) && isAllowedInTarget(b) && isSubmitText(b) && !isDraftBtn(b)
        ) ||
        null

      if (activeModal && !submitEl) {
        return {
          pageName,
          formName,
          fields: [],
          selects: [],
          checkboxes: [],
          files: [],
          submitSelector: null,
          submitStdId: null,
          submitFallbackSelector: null,
          inModal: true,
          isLoginContainer: isLoginFormOrModal,
          inventory: emptyInventory,
        }
      }

      let submitSelector: string | null = null
      let submitStdId: string | null = null
      let submitFallbackSelector: string | null = null
      if (submitEl) {
        const stamped = stampEl(submitEl)
        submitSelector = stamped.selector
        submitStdId = stamped.stdId
        const sid = submitEl.getAttribute('id')
        const stype = submitEl.getAttribute('type')
        const stag = submitEl.tagName.toLowerCase()
        const stxt = ((submitEl as HTMLInputElement).value || submitEl.textContent || '').replace(/\s+/g, ' ').trim()
        if (sid) submitFallbackSelector = `#${CSS.escape(sid)}`
        else if (stype === 'submit') submitFallbackSelector = `${scopePrefix}${stag}[type="submit"]`
        else if (stxt) submitFallbackSelector = `${scopePrefix}${stag}:has-text("${stxt.slice(0, 40)}")`
      }

        return {
          pageName,
          formName,
          fields,
          selects,
          checkboxes,
          files,
          submitSelector,
          submitStdId,
          submitFallbackSelector,
          inModal: Boolean(activeModal),
          isLoginContainer: isLoginFormOrModal,
          inventory,
        }
      }

      if (modalCandidates.length > 0) {
        const sortedModals = modalCandidates
          .map((el, idx) => ({
            el,
            idx,
            hasHint: Boolean(hintEl && el.contains(hintEl)),
            z: (() => {
              const parsed = parseInt(window.getComputedStyle(el).zIndex || '0', 10)
              return Number.isFinite(parsed) ? parsed : 0
            })(),
          }))
          .sort((a, b) => {
            if (a.hasHint !== b.hasHint) return a.hasHint ? -1 : 1
            if (b.z !== a.z) return b.z - a.z
            return b.idx - a.idx
          })

        for (const { el: candidateModal } of sortedModals) {
          const modalRes = inspectScope(candidateModal)
          const hasInteractiveControls =
            modalRes.fields.length > 0 ||
            modalRes.selects.length > 0 ||
            modalRes.checkboxes.length > 0 ||
            modalRes.files.length > 0
          if (hasInteractiveControls && modalRes.submitSelector) {
            return modalRes
          }
        }
      }

      return inspectScope(null)
    },
    { hintId: formAgentId || null, explicitSel: EXPLICIT_MODAL_SELECTOR, fallbackSel: FALLBACK_MODAL_SELECTOR, goalText: goal || '' }
  )
}

/**
 * Re-applies `[data-std-id]` attributes using fallback selectors after a React/framework re-render or reload.
 *
 * **Working:**
 * Evaluates in the page and sets `data-std-id` on elements found via non-pseudo `fallbackSelector` values.
 *
 * @param page - Active Playwright `Page`.
 * @param controls - List of `{ stdId, fallbackSelector }` pairs collected during `detectForm`.
 */
async function restampStdControls(
  page: Page,
  controls: Array<{ stdId: string; fallbackSelector: string }>
): Promise<void> {
  await page
    .evaluate((list) => {
      for (const item of list) {
        if (!item.fallbackSelector || item.fallbackSelector.includes(':has-text(')) continue
        const node = document.querySelector(item.fallbackSelector)
        if (node) node.setAttribute('data-std-id', item.stdId)
      }
    }, controls)
    .catch(() => {})
}

/**
 * Verifies that the inspected form's controls remain mounted and visible, re-stamping `[data-std-id]` handles if needed.
 *
 * **Working:**
 * Checks `fields[0].selector` visibility; if absent, runs `restampStdControls` and re-checks `fields[0]` and remaining fields in the DOM.
 *
 * @param page - Active Playwright `Page`.
 * @param fields - Detected form fields.
 * @param restampList - Complete list of stamped control descriptors for re-stamping.
 * @returns `true` if the form is still alive/visible; `false` if unmounted.
 */
async function ensureFormAlive(
  page: Page,
  fields: FormField[],
  restampList: Array<{ stdId: string; fallbackSelector: string }>
): Promise<boolean> {
  if (fields.length === 0) return true
  if (await visibleLocator(page, fields[0].selector).isVisible({ timeout: 250 }).catch(() => false)) {
    return true
  }
  await restampStdControls(page, restampList)
  if (await visibleLocator(page, fields[0].selector).isVisible({ timeout: 250 }).catch(() => false)) {
    return true
  }
  if (fields.length <= 1) return false
  return page
    .evaluate((sels) => {
      for (const sel of sels) {
        const el = document.querySelector(sel)
        if (!el) continue
        const s = window.getComputedStyle(el)
        const r = el.getBoundingClientRect()
        if (s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
          return true
        }
      }
      return false
    }, fields.slice(1).map((f) => f.selector))
    .catch(() => false)
}

/**
 * Dismisses SweetAlert2, jConfirm, or `[role="alertdialog"]` popups triggered during negative validation tests.
 *
 * **Working:**
 * Clicks a visible Cancel/Close button first if present, falling back to the primary confirm button inside the alert dialog.
 *
 * @param page - Active Playwright `Page`.
 */
async function dismissAlertPopup(page: Page): Promise<void> {
  const safeCancelLoc = page
    .locator(
      '.swal2-cancel, .swal2-close, [aria-label*="close" i], [aria-label*="dismiss" i], [aria-label*="cancel" i], .jconfirm-open button:has-text("Cancel"), .jconfirm-open button:has-text("Close"), [role="alertdialog"] button:has-text("Cancel"), [role="alertdialog"] button:has-text("Close")'
    )
    .locator('visible=true')
    .first()
  if ((await safeCancelLoc.count().catch(() => 0)) > 0) {
    await safeCancelLoc.click({ timeout: 900 }).catch(() => {})
    await page.waitForTimeout(150).catch(() => {})
    return
  }
  await page
    .locator('.swal2-confirm, .jconfirm-open .btn, [role="alertdialog"] button')
    .locator('visible=true')
    .first()
    .click({ timeout: 900 })
    .catch(() => {})
  await page.waitForTimeout(150).catch(() => {})
}

/**
 * Triggers form submission (or blurs if disabled) and polls for validation feedback, live network interception, or unintended navigation.
 *
 * **Working:**
 * 1. Snapshots pre-submit dialogs and control visual errors (`runSnapEval('pre')`).
 * 2. Clicks `submitSelector` if enabled (otherwise blurs `targetSelector`).
 * 3. Polls up to `maxPollMs` for: intercepted mutating network requests, URL navigation, validation alert dialogs,
 *    native HTML5 validity / `aria-invalid` / inline error text / red border-outline classes, new page errors, or newly disabled submit.
 * 4. Returns `{ ok: true }` if validation blocked submission, or `{ ok: false }` (reloading/backing out if needed) if the form submitted or advanced despite invalid input.
 *
 * @param page - Active Playwright `Page`.
 * @param submitSelector - Selector for the form's submit control.
 * @param targetSelector - Selector for the specific control currently under test.
 * @param startUrl - Baseline page URL prior to testing.
 * @param opts - Optional baseline context, modal flags, polling wait budget, and network-interception consumer.
 * @returns Verification result indicating whether invalid input was properly blocked (`ok`), reason text, and recovery flags.
 */
async function checkSubmissionBlocked(
  page: Page,
  submitSelector: string,
  targetSelector: string,
  startUrl: string,
  opts: {
    allowAlreadyDisabledSubmit?: boolean
    baseline?: BaselineContext
    waitMs?: number
    startedInModal?: boolean
    baselineDialogCount?: number
    targetFallbackSelector?: string
    consumeInterceptedSubmit?: () => { method: string; url: string } | null
  } = {}
): Promise<{
  ok: boolean
  reason: string
  pageError: string | null
  advancedOrModal?: boolean
  reloaded?: boolean
}> {
  const waitMs = opts.waitMs ?? 260
  const maxPollMs = Math.max(waitMs, 700)
  const isSubmitDisabled = await isSubmitControlDisabled(page, submitSelector)

  type FieldStateSnap = {
    url: string
    nativeInvalid: boolean
    nativeMsg: string
    ariaInvalid: boolean
    fieldError: string
    targetVisualError: string
    newControlVisualError: string
    anyControlVisualError: string
    targetHadPreErr: boolean
    elStillVisible: boolean
    validationDialogText: string
    confirmModalOpen: boolean
  }

  const runSnapEval = (mode: 'pre' | 'post'): Promise<FieldStateSnap | null> =>
    page
      .evaluate(
        ({ evalMode, sel, fallbackSel, explicitModalSel }) => {
          const isElVisible = (node: Element) => {
            const s = window.getComputedStyle(node)
            const r = node.getBoundingClientRect()
            return (
              s.display !== 'none' &&
              s.visibility !== 'hidden' &&
              parseFloat(s.opacity || '1') > 0.05 &&
              r.width > 0 &&
              r.height > 0
            )
          }

          const isDialogVisible = (m: Element) => {
            if (m.getAttribute('aria-hidden') === 'true') return false
            const s = window.getComputedStyle(m)
            const r = m.getBoundingClientRect()
            return (
              s.display !== 'none' &&
              s.visibility !== 'hidden' &&
              parseFloat(s.opacity || '1') > 0.05 &&
              r.height > 60 &&
              r.width > 60
            )
          }

          let colorCtx: CanvasRenderingContext2D | null | undefined
          const isRedErrorColor = (raw?: string | null): boolean => {
            if (!raw) return false
            const str = raw.trim().toLowerCase()
            if (!str || str === 'transparent' || str === 'none') return false
            const m = str.match(
              /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/
            )
            let r = 0
            let g = 0
            let b = 0
            let a = 1
            if (m) {
              r = Number(m[1])
              g = Number(m[2])
              b = Number(m[3])
              if (m[4] !== undefined) {
                a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4])
              }
            } else {
              if (colorCtx === undefined) {
                const canvas = document.createElement('canvas')
                canvas.width = 1
                canvas.height = 1
                colorCtx = canvas.getContext('2d')
              }
              if (!colorCtx) return false
              colorCtx.clearRect(0, 0, 1, 1)
              colorCtx.fillStyle = 'rgba(0, 0, 0, 0)'
              colorCtx.fillStyle = str
              colorCtx.fillRect(0, 0, 1, 1)
              const px = colorCtx.getImageData(0, 0, 1, 1).data
              r = px[0]
              g = px[1]
              b = px[2]
              a = px[3] / 255
            }
            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
              return false
            }
            return a >= 0.25 && r >= 180 && r > g + 60 && r > b + 60
          }

          const hasRedBorderOrOutline = (node: Element): string => {
            const s = window.getComputedStyle(node)
            const sides: Array<[string, string, string]> = [
              [s.borderTopStyle, s.borderTopWidth, s.borderTopColor],
              [s.borderRightStyle, s.borderRightWidth, s.borderRightColor],
              [s.borderBottomStyle, s.borderBottomWidth, s.borderBottomColor],
              [s.borderLeftStyle, s.borderLeftWidth, s.borderLeftColor],
            ]
            for (const [bStyle, bWidth, bColor] of sides) {
              if (bStyle !== 'none' && bStyle !== 'hidden' && parseFloat(bWidth) > 0 && isRedErrorColor(bColor)) {
                return `Red validation border (${bColor})`
              }
            }
            if (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && isRedErrorColor(s.outlineColor)) {
              return `Red validation outline (${s.outlineColor})`
            }
            if (s.boxShadow && s.boxShadow !== 'none') {
              const shadowColors = s.boxShadow.match(/(?:rgba?|oklch|oklab|hsla?|color)\([^)]+\)/gi) || []
              for (const col of shadowColors) {
                if (isRedErrorColor(col)) {
                  return `Red validation highlight (${col})`
                }
              }
            }
            return ''
          }

          const hasErrorClassOrAttr = (node: Element, isWrapper: boolean): string => {
            if (node.getAttribute('aria-invalid') === 'true') return 'aria-invalid="true"'
            if (node.getAttribute('data-invalid') === 'true') return 'data-invalid="true"'
            if (node.getAttribute('data-error') === 'true') return 'data-error="true"'
            if (node.getAttribute('data-has-error') === 'true') return 'data-has-error="true"'
            const dva = node.getAttribute('data-validation-error')
            if (dva !== null && dva !== 'false') return 'data-validation-error'

            const ngTriggered =
              node.classList.contains('ng-touched') ||
              node.classList.contains('ng-dirty') ||
              Boolean(node.closest('.ng-submitted'))
            for (const cls of Array.from(node.classList)) {
              if (/^(?:no|non|not|ignore)[-_]/i.test(cls)) continue
              if (cls === 'ng-invalid') {
                if (ngTriggered) return 'Validation error class (ng-invalid)'
                continue
              }
              const matched = isWrapper
                ? /^(?:is-invalid|is-error|has-error|has-danger|mui-error|p-invalid|parsley-error|v-input--error|ant-form-item-has-error|error|invalid|error-border|err-border|red-border|border-danger|border-error)$/i.test(
                    cls
                  ) || /^(?:border|ring|outline)[-_]red(?:[-_]\d+)?$/i.test(cls)
                : cls === 'error' ||
                  cls === 'invalid' ||
                  /^(?:is-invalid|is-error|has-error|has-danger|mui-error|p-invalid|parsley-error|v-input--error|ant-[^ ]*status-error|ant-form-item-has-error)$/i.test(
                    cls
                  ) ||
                  /(?:^|[-_])(?:input|field|form|control|select|text|textarea|validation|border|ring|outline)[-_](?:error|invalid|danger)(?:$|[-_])/i.test(
                    cls
                  ) ||
                  /(?:^|[-_])(?:error|err|red)[-_](?:border|ring|outline|field|input|control)(?:$|[-_])/i.test(
                    cls
                  ) ||
                  /^(?:border|ring|outline)[-_]red(?:[-_]\d+)?$/i.test(cls)
              if (matched) return `Validation error class (${cls})`
            }
            return ''
          }

          const inspectControlVisualError = (ctrl: Element): string => {
            const direct = hasErrorClassOrAttr(ctrl, false) || hasRedBorderOrOutline(ctrl)
            if (direct) return direct
            let cur: Element | null = ctrl.parentElement
            for (let depth = 0; depth < 3 && cur; depth++, cur = cur.parentElement) {
              if (
                cur === document.body ||
                cur === document.documentElement ||
                cur.matches('form, [role="dialog"], [role="alertdialog"], .modal, .modal-content, .modal-dialog')
              ) {
                break
              }
              if (cur.querySelectorAll('input:not([type="hidden"]), select, textarea').length !== 1) {
                break
              }
              const wrapErr = hasErrorClassOrAttr(cur, true) || hasRedBorderOrOutline(cur)
              if (wrapErr) return wrapErr
              const proxy = cur.querySelector('.select2-selection, .MuiOutlinedInput-notchedOutline')
              if (proxy && isElVisible(proxy)) {
                const proxyErr = hasErrorClassOrAttr(proxy, true) || hasRedBorderOrOutline(proxy)
                if (proxyErr) return proxyErr
              }
            }
            return ''
          }

          let el = document.querySelector(sel) as
            | HTMLInputElement
            | HTMLSelectElement
            | HTMLTextAreaElement
            | null
          if (!el && fallbackSel && !fallbackSel.includes(':has-text(') && !fallbackSel.includes(':nth-of-type(')) {
            const fb = document.querySelector(fallbackSel) as
              | HTMLInputElement
              | HTMLSelectElement
              | HTMLTextAreaElement
              | null
            if (fb && isElVisible(fb)) {
              const idMatch = sel.match(/^\[data-std-id="([^"]+)"\]$/)
              if (idMatch) fb.setAttribute('data-std-id', idMatch[1])
              el = fb
            }
          }

          const scopeRoot =
            el?.closest(
              'form, [role="dialog"], [role="alertdialog"], .modal, .modal-content, .modal-dialog, [class*="modal" i], [class*="popup" i], [class*="dialog" i]'
            ) || null
          const controlSet = new Set<Element>()
          const controlSelector =
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea'
          if (scopeRoot) {
            for (const c of Array.from(scopeRoot.querySelectorAll(controlSelector))) {
              if (isElVisible(c)) controlSet.add(c)
            }
          }
          for (const c of Array.from(document.querySelectorAll('[data-std-id]'))) {
            if (c.matches(controlSelector) && isElVisible(c)) {
              controlSet.add(c)
            }
          }

          if (evalMode === 'pre') {
            for (const old of Array.from(document.querySelectorAll('[data-std-pre-dialog]'))) {
              old.removeAttribute('data-std-pre-dialog')
            }
            for (const old of Array.from(document.querySelectorAll('[data-std-pre-err]'))) {
              old.removeAttribute('data-std-pre-err')
            }
            const preDialogSel = explicitModalSel
              ? `[role="dialog"], [role="alertdialog"], .modal.show, .modal, .jconfirm.jconfirm-open, .swal2-container, ${explicitModalSel}`
              : '[role="dialog"], [role="alertdialog"], .modal.show, .modal, .jconfirm.jconfirm-open, .swal2-container'
            for (const m of Array.from(document.querySelectorAll(preDialogSel))) {
              if (!m.matches('html, body, header, nav, footer, main') && isDialogVisible(m)) {
                m.setAttribute('data-std-pre-dialog', '1')
              }
            }
            for (const ctrl of Array.from(controlSet)) {
              if (inspectControlVisualError(ctrl)) {
                ctrl.setAttribute('data-std-pre-err', '1')
              }
            }
            return null
          }

          const nativeInvalid = el && 'validity' in el && el.validity ? !el.validity.valid : false
          const nativeMsg = (el && 'validationMessage' in el ? el.validationMessage : '') || ''
          const ariaInvalid = el?.getAttribute('aria-invalid') === 'true'
          const elStillVisible = Boolean(
            el &&
              window.getComputedStyle(el).display !== 'none' &&
              window.getComputedStyle(el).visibility !== 'hidden' &&
              el.getBoundingClientRect().height > 0
          )

          let fieldError = ''
          if (el) {
            const describedBy = el.getAttribute('aria-describedby')
            if (describedBy) {
              for (const id of describedBy.split(/\s+/)) {
                const node = document.getElementById(id)
                if (node) {
                  const s = window.getComputedStyle(node)
                  if (s.display !== 'none' && s.visibility !== 'hidden') {
                    const t = (node.textContent || '').replace(/\s+/g, ' ').trim()
                    if (t.length >= 4) {
                      fieldError = t.slice(0, 160)
                      break
                    }
                  }
                }
              }
            }
            if (!fieldError) {
              const group = el.closest('.form-group, .field, .mb-3, .col, td, fieldset') || el.parentElement
              const errNode = group?.querySelector(
                '.invalid-feedback, .error-message, .form-error, label.error, span.error, p.error, div.error, small.text-danger, p.text-danger, span.text-danger, [class*="text-red-"], [id$="-error"], [role="alert"]'
              )
              if (errNode && !errNode.closest('button, a')) {
                const s = window.getComputedStyle(errNode)
                const r = errNode.getBoundingClientRect()
                if (s.display !== 'none' && s.visibility !== 'hidden' && r.height > 0) {
                  const t = (errNode.textContent || '').replace(/\s+/g, ' ').trim()
                  if (t.length >= 4 && !/^[*\s]+$/.test(t)) {
                    fieldError = t.slice(0, 160)
                  }
                }
              }
            }
          }

          const targetVisualError =
            el && elStillVisible && el.matches(controlSelector) ? inspectControlVisualError(el) : ''
          const targetHadPreErr = Boolean(el?.hasAttribute('data-std-pre-err'))

          let newControlVisualError = ''
          let anyControlVisualError = ''
          for (const ctrl of Array.from(controlSet)) {
            if ((ctrl as HTMLInputElement).disabled) continue
            const err = inspectControlVisualError(ctrl)
            if (!err) continue
            if (!anyControlVisualError) anyControlVisualError = err
            if (!ctrl.hasAttribute('data-std-pre-err') && !newControlVisualError) {
              newControlVisualError = err
            }
          }

          const visibleDialogs = Array.from(
            document.querySelectorAll(
              '[role="dialog"], [role="alertdialog"], .modal.show, .jconfirm.jconfirm-open, .swal2-container'
            )
          ).filter(isDialogVisible)

          const newlyOpenedDialogs = visibleDialogs.filter(
            (m) => !m.hasAttribute('data-std-pre-dialog') && !(el && m.contains(el))
          )
          const topDialogs = newlyOpenedDialogs.filter(
            (m) => !newlyOpenedDialogs.some((other) => other !== m && other.contains(m))
          )
          const alertDialogs = newlyOpenedDialogs.filter((m) =>
            m.matches('.swal2-container, .jconfirm.jconfirm-open, [role="alertdialog"]')
          )

          const errorDialogTextRe =
            /\b(required|invalid|error|please\s+enter|please\s+fill|please\s+select|must\s+be|cannot\s+be\s+empty|valid\s+email|mismatch|too\s+short|field\s+is\s+required)\b/i
          const successDialogTextRe = /\b(success|submitted|thank\s+you|confirm\s+submit|proceed\s+to\s+next)\b/i

          let validationDialogText = ''
          for (const dlg of alertDialogs) {
            const txt = (dlg.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180)
            const hasErrorIconOrClass = Boolean(
              dlg.querySelector('.swal2-icon-error, .swal2-icon-warning, .alert-danger') ||
                dlg.matches('.jconfirm-type-red, .jconfirm-type-orange')
            )
            if (
              (hasErrorIconOrClass || errorDialogTextRe.test(txt)) &&
              !successDialogTextRe.test(txt)
            ) {
              validationDialogText = txt || 'Validation alert dialog displayed'
              break
            }
          }

          const confirmModalOpen =
            !validationDialogText && (alertDialogs.length > 0 || topDialogs.length > 0)

          return {
            url: window.location.href,
            nativeInvalid,
            nativeMsg,
            ariaInvalid,
            fieldError,
            targetVisualError,
            newControlVisualError,
            anyControlVisualError,
            targetHadPreErr,
            elStillVisible,
            validationDialogText,
            confirmModalOpen,
          }
        },
        {
          evalMode: mode,
          sel: targetSelector,
          fallbackSel: opts.targetFallbackSelector || null,
          explicitModalSel: EXPLICIT_MODAL_SELECTOR,
        }
      )
      .catch(() => null)

  await runSnapEval('pre')
  try {
    opts.consumeInterceptedSubmit?.()
    if (!isSubmitDisabled) {
      await visibleLocator(page, submitSelector).click({ timeout: 2000 }).catch(() => {})
    } else {
      await safeBlur(page, targetSelector)
    }

    const normalizePath = (rawUrl: string) => {
      try {
        return new URL(rawUrl).pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
      } catch {
        return rawUrl.split('?')[0].replace(/\/{2,}/g, '/')
      }
    }
    const baselineErrSet = new Set(opts.baseline?.baselineErrors ?? [])
    const startPathNorm = normalizePath(startUrl)

    let interceptedHit: { method: string; url: string } | null = null
    let fieldState: FieldStateSnap | null = null
    let pageErrors: string[] = []
    let submitNowDisabled = isSubmitDisabled
    const pollStart = Date.now()
    const pollDeadline = pollStart + maxPollMs

    while (true) {
      interceptedHit = opts.consumeInterceptedSubmit?.() ?? null
      if (interceptedHit) break

      const [fs, errs, nowDisabled] = await Promise.all([
        runSnapEval('post'),
        readVisiblePageErrors(page),
        isSubmitControlDisabled(page, submitSelector),
      ])
      fieldState = fs
      pageErrors = errs
      submitNowDisabled = nowDisabled

      interceptedHit = opts.consumeInterceptedSubmit?.() ?? null
      if (interceptedHit) break

      if (!fieldState) {
        await page.waitForLoadState('domcontentloaded', { timeout: 1200 }).catch(() => {})
        interceptedHit = opts.consumeInterceptedSubmit?.() ?? null
        if (interceptedHit) break
        if (normalizePath(page.url()) !== startPathNorm) break
      } else {
        const hasNewPageError = pageErrors.some((e) => !baselineErrSet.has(e))
        const newlyDisabled = Boolean(
          opts.baseline && !opts.baseline.submitDisabledAtBaseline && submitNowDisabled
        )
        const visualError =
          fieldState.targetVisualError ||
          fieldState.newControlVisualError ||
          (!opts.baseline ? fieldState.anyControlVisualError : '')
        const hasImmediateVisualError =
          Boolean(fieldState.newControlVisualError) ||
          Boolean(fieldState.targetVisualError && !fieldState.targetHadPreErr)
        const elapsedMs = Date.now() - pollStart
        if (
          normalizePath(fieldState.url) !== startPathNorm ||
          Boolean(fieldState.validationDialogText) ||
          fieldState.confirmModalOpen ||
          !fieldState.elStillVisible ||
          fieldState.nativeInvalid ||
          fieldState.ariaInvalid ||
          Boolean(fieldState.fieldError) ||
          hasImmediateVisualError ||
          (Boolean(visualError) && elapsedMs >= waitMs) ||
          hasNewPageError ||
          newlyDisabled
        ) {
          break
        }
      }

      if (Date.now() >= pollDeadline) break
      await page.waitForTimeout(90).catch(() => {})
    }

    if (interceptedHit) {
      return {
        ok: false,
        reason: `Form attempted live ${interceptedHit.method} submission to ${interceptedHit.url} despite invalid/empty input (intercepted safely)`,
        pageError: null,
        advancedOrModal: false,
        reloaded: false,
      }
    }

    if (!fieldState) {
      fieldState = (await runSnapEval('post')) ?? {
        url: page.url(),
        nativeInvalid: false,
        nativeMsg: '',
        ariaInvalid: false,
        fieldError: '',
        targetVisualError: '',
        newControlVisualError: '',
        anyControlVisualError: '',
        targetHadPreErr: false,
        elStillVisible: false,
        validationDialogText: '',
        confirmModalOpen: false,
      }
      if (pageErrors.length === 0) {
        pageErrors = await readVisiblePageErrors(page)
      }
    }

    if (fieldState.validationDialogText) {
      await dismissAlertPopup(page)
      return {
        ok: true,
        reason: fieldState.validationDialogText,
        pageError: fieldState.validationDialogText,
      }
    }

    if (normalizePath(fieldState.url) !== startPathNorm) {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
      return {
        ok: false,
        reason: `Form submitted and navigated to ${fieldState.url}`,
        pageError: pageErrors[0] || null,
        advancedOrModal: true,
        reloaded: true,
      }
    }

    if (!fieldState.elStillVisible || fieldState.confirmModalOpen) {
      if (opts.startedInModal) {
        await dismissAlertPopup(page)
        return {
          ok: false,
          reason: 'Form advanced or opened a confirmation dialog despite invalid input',
          pageError: pageErrors[0] || null,
          advancedOrModal: true,
          reloaded: false,
        }
      }
      if (fieldState.confirmModalOpen) {
        await dismissAlertPopup(page)
      }
      if (!fieldState.elStillVisible) {
        const backBtn = page
          .locator(
            'button:has-text("Back"), button:has-text("Previous"), a:has-text("Back"), a:has-text("Previous"), [role="button"]:has-text("Back"), [role="button"]:has-text("Previous")'
          )
          .locator('visible=true')
          .first()
        if ((await backBtn.count().catch(() => 0)) > 0) {
          await backBtn.click({ timeout: 1500 }).catch(() => {})
          await page.waitForTimeout(250).catch(() => {})
          const restored = await visibleLocator(page, targetSelector)
            .isVisible({ timeout: 700 })
            .catch(() => false)
          if (restored) {
            return {
              ok: false,
              reason: 'Form advanced or opened a confirmation dialog despite invalid input',
              pageError: pageErrors[0] || null,
              advancedOrModal: true,
              reloaded: false,
            }
          }
        }
      }
      await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
      return {
        ok: false,
        reason: 'Form advanced or opened a confirmation dialog despite invalid input',
        pageError: pageErrors[0] || null,
        advancedOrModal: true,
        reloaded: true,
      }
    }

    const newPageError = pageErrors.find((e) => !baselineErrSet.has(e)) || null
    const topPageError = newPageError || pageErrors[0] || null
    const visualError =
      fieldState.targetVisualError ||
      fieldState.newControlVisualError ||
      (!opts.baseline ? fieldState.anyControlVisualError : '')

    if (
      fieldState.nativeInvalid ||
      fieldState.ariaInvalid ||
      fieldState.fieldError ||
      visualError ||
      newPageError
    ) {
      const signal =
        fieldState.fieldError ||
        newPageError ||
        visualError ||
        fieldState.nativeMsg ||
        (fieldState.ariaInvalid ? 'aria-invalid="true"' : 'Native validation blocked')
      return { ok: true, reason: signal, pageError: topPageError }
    }

    const effectiveDisabled = submitNowDisabled || isSubmitDisabled
    const newlyDisabledByMutation = Boolean(
      opts.baseline && !opts.baseline.submitDisabledAtBaseline && effectiveDisabled
    )
    if (newlyDisabledByMutation) {
      return {
        ok: true,
        reason: 'Submit control dynamically disabled when field became invalid/empty',
        pageError: topPageError,
      }
    }

    if (opts.allowAlreadyDisabledSubmit && effectiveDisabled) {
      return {
        ok: true,
        reason: topPageError || 'Submit control is disabled while required fields are empty',
        pageError: topPageError,
      }
    }

    if (!opts.baseline && !effectiveDisabled && topPageError) {
      return { ok: true, reason: topPageError, pageError: topPageError }
    }

    const reason = effectiveDisabled
      ? 'Submit stayed disabled (likely due to another unmet control) and no field-level validation message appeared'
      : 'No validation error message displayed on the website'
    return { ok: false, reason, pageError: topPageError }
  } finally {
    await page
      .evaluate(() => {
        for (const node of Array.from(document.querySelectorAll('[data-std-pre-dialog]'))) {
          node.removeAttribute('data-std-pre-dialog')
        }
        for (const node of Array.from(document.querySelectorAll('[data-std-pre-err]'))) {
          node.removeAttribute('data-std-pre-err')
        }
      })
      .catch(() => {})
  }
}

/**
 * Generates realistic, constraint-compliant dummy values tailored to a `FormField`'s kind, min/max attributes, and label.
 *
 * **Working:**
 * Switches on `f.kind` (`email`, `password`, `phone`, `date`, `number`, `url`, `textarea`, `text`), honoring `minLength`, `maxLength`, `minAttr`, and `maxAttr` hints.
 *
 * @param f - Detected `FormField` descriptor.
 * @returns Valid synthetic test value string.
 */
function dummyForField(f: FormField): string {
  switch (f.kind) {
    case 'email':
      return 'qatest991@example.com'
    case 'password': {
      const base = 'QaPass@123'
      return f.minLength && f.minLength > base.length ? `${base}${'1'.repeat(f.minLength - base.length)}` : base
    }
    case 'phone':
      return '9876543210'
    case 'date': {
      if (f.minAttr && /^\d{4}-\d{2}-\d{2}$/.test(f.minAttr)) return f.minAttr
      return '2026-06-15'
    }
    case 'number': {
      const minNum = f.minAttr !== null && !Number.isNaN(Number(f.minAttr)) ? Number(f.minAttr) : null
      const maxNum = f.maxAttr !== null && !Number.isNaN(Number(f.maxAttr)) ? Number(f.maxAttr) : null
      if (minNum !== null && maxNum !== null) return String(Math.round((minNum + maxNum) / 2))
      if (minNum !== null) return String(Math.max(minNum, 1))
      if (maxNum !== null) return String(Math.min(maxNum, 10))
      if (/pin|zip|postal/i.test(f.labelName)) return '160001'
      if (/age/i.test(f.labelName)) return '25'
      if (/exp/i.test(f.labelName)) return '3'
      return '12'
    }
    case 'url':
      return 'https://example.com/qatest'
    case 'textarea': {
      const base =
        'Experienced professional QA test profile description containing comprehensive background details to cleanly meet minimum length requirements.'
      if (f.minLength && f.minLength > base.length) {
        return `${base} ${'Additional verified background information. '.repeat(Math.ceil((f.minLength - base.length) / 40))}`.slice(
          0,
          f.maxLength || Math.max(f.minLength + 10, 300)
        )
      }
      return base
    }
    default: {
      let val = 'qatest_user1'
      if (/address/i.test(f.labelName)) val = '123 Demo Test Street'
      else if (/company/i.test(f.labelName)) val = 'Demo QA Corp'
      else if (/\bname\b/i.test(f.labelName) && !/user/i.test(f.labelName)) val = 'QA Test User'
      if (f.minLength && val.length < f.minLength) val = val.padEnd(f.minLength, 'x')
      if (f.maxLength && val.length > f.maxLength) val = val.slice(0, f.maxLength)
      return val
    }
  }
}

/**
 * Populates all detected form fields, placeholder selects, and required checkboxes with valid baseline values and captures baseline errors/submit state.
 *
 * **Working:**
 * 1. Fills each field with `dummyForField(f)` and aborts early (`formAlive: false`) if no fields could be filled.
 * 2. Selects a valid non-placeholder option for placeholder `<select>` controls and checks required unchecked checkboxes.
 * 3. Waits 200ms and records `submitDisabledAtBaseline` and `baselineErrors`.
 *
 * @param page - Active Playwright `Page`.
 * @param fields - Detected editable fields.
 * @param selects - Detected `<select>` controls.
 * @param checkboxes - Detected checkboxes.
 * @param touchedSelects - Set tracking modified `<select>` selectors for cleanup.
 * @param touchedCheckboxes - Set tracking modified checkbox selectors for cleanup.
 * @param submitSelector - Form submit control selector.
 * @returns `BaselineContext` snapshot.
 */
async function fillValidBaseline(
  page: Page,
  fields: FormField[],
  selects: SelectControl[],
  checkboxes: CheckboxControl[],
  touchedSelects: Set<string>,
  touchedCheckboxes: Set<string>,
  submitSelector: string
): Promise<BaselineContext> {
  let filledCount = 0
  for (const f of fields) {
    if (await safeFill(page, f.selector, dummyForField(f))) {
      filledCount++
    }
  }
  if (fields.length > 0 && filledCount === 0) {
    return { submitDisabledAtBaseline: false, baselineErrors: [], formAlive: false }
  }
  for (const s of selects) {
    if (s.isCurrentlyPlaceholder && s.validOptionIndex >= 0) {
      const changed = await safeSelectIndex(page, s.selector, s.validOptionIndex)
      if (changed) touchedSelects.add(s.selector)
    }
  }
  for (const cb of checkboxes) {
    if (cb.required && !cb.initialChecked) {
      const changed = await safeSetChecked(page, cb.selector, true)
      if (changed) touchedCheckboxes.add(cb.selector)
    }
  }
  await page.waitForTimeout(200)
  const [submitDisabledAtBaseline, baselineErrors] = await Promise.all([
    isSubmitControlDisabled(page, submitSelector),
    readVisiblePageErrors(page),
  ])
  return { submitDisabledAtBaseline, baselineErrors, formAlive: true }
}

/**
 * Runs the 10-rule deterministic form validation and semantic accessibility suite against the active form on `page`.
 *
 * **Working:**
 * 1. Calls `detectForm(page, formAgentId, goal)` and returns `[]` if no fields/selects or submit button exist.
 * 2. Installs a temporary Playwright route interceptor (`guardMutations`) that aborts live same-origin `POST`/`PUT`/`PATCH`/`DELETE` submissions during negative tests.
 * 3. Sequentially runs up to a 30s deadline:
 *    - `STD-EMPTY`: All-empty submit + per-field required checks across inputs, selects, and checkboxes.
 *    - `STD-PWD-MASK`: Verifies password inputs retain `type="password"`.
 *    - `STD-CASE-POLICY`: Tests password confirm-case mismatch and lower/uppercase text/email handling.
 *    - `STD-MIN-MAX`: Tests `minlength`/short password/phone rejection and `maxlength` enforcement.
 *    - `STD-EMAIL`: Tests invalid email, non-numeric phone, and invalid URL rejection.
 *    - `STD-NUMBER-DATE`: Tests out-of-range numbers and min/max dates.
 *    - `STD-SPACES`: Tests whitespace-only rejection on text/email fields.
 *    - `STD-FILE-TYPE`: Snapshots existing files, tests `.txt` rejection on image/PDF inputs, and checks `accept` attribute.
 *    - `STD-SEMANTIC`: Audits accessible labels/placeholders across form inputs.
 *    - `STD-WRONG-CREDS`: On dedicated empty login forms, verifies bogus credentials are rejected.
 * 4. Restores original values/selections/files (or reloads `startUrl` / clears stuck loading overlays), removes `[data-std-*]` markers, unroutes the interceptor, and returns all `StandardCheckResult` records.
 *
 * @param page - Active Playwright `Page`.
 * @param onStep - Optional callback invoked as each rule finishes.
 * @param formAgentId - Optional `[data-agent-id]` hint targeting a specific form/submit control.
 * @param resetByReload - When `true`, reloads `startUrl` for non-modal non-prefilled forms instead of resetting controls in-place.
 * @param goal - Optional task goal text.
 * @returns Array of `StandardCheckResult` items produced during the audit.
 */
export async function runFormStandardChecks(
  page: Page,
  onStep?: (res: StandardCheckResult) => Promise<void> | void,
  formAgentId?: string,
  resetByReload = false,
  goal?: string
): Promise<StandardCheckResult[]> {
  let routeHandler: ((route: Route) => Promise<void>) | null = null
  let guardMutations = false
  let cleanupDone = false
  let restoreCleanup: (() => Promise<boolean>) | null = null
  try {
    const {
      pageName,
      formName,
      fields,
      selects,
      checkboxes,
      files,
      submitSelector,
      submitStdId,
      submitFallbackSelector,
      inModal,
      isLoginContainer,
      inventory,
    } = await detectForm(page, formAgentId, goal)
    if ((fields.length === 0 && selects.length === 0) || !submitSelector) return []

    const restampList: Array<{ stdId: string; fallbackSelector: string }> = [
      ...fields.map((f) => ({ stdId: f.stdId, fallbackSelector: f.fallbackSelector })),
      ...selects.map((s) => ({ stdId: s.stdId, fallbackSelector: s.fallbackSelector })),
      ...checkboxes.map((c) => ({ stdId: c.stdId, fallbackSelector: c.fallbackSelector })),
      ...files.map((fl) => ({ stdId: fl.stdId, fallbackSelector: fl.fallbackSelector })),
      ...(submitStdId && submitFallbackSelector
        ? [{ stdId: submitStdId, fallbackSelector: submitFallbackSelector }]
        : []),
    ]

    const results: StandardCheckResult[] = []
    const runnerDeadline = Date.now() + 30_000
    const baselineDialogCount = await page
      .evaluate(() => {
        const visibleDialogs = Array.from(
          document.querySelectorAll(
            '[role="dialog"], [role="alertdialog"], .modal.show, .jconfirm.jconfirm-open, .swal2-container'
          )
        ).filter((m) => {
          const s = window.getComputedStyle(m)
          return s.display !== 'none' && s.visibility !== 'hidden' && m.getBoundingClientRect().height > 60
        })
        return visibleDialogs.filter(
          (m) => !visibleDialogs.some((other) => other !== m && other.contains(m))
        ).length
      })
      .catch(() => (inModal ? 1 : 0))
    const startUrl = page.url()
    let startOrigin = ''
    try {
      startOrigin = new URL(startUrl).origin
    } catch {
      startOrigin = ''
    }
    let interceptedSubmitReq: { method: string; url: string } | null = null
    routeHandler = async (route: Route) => {
      if (!guardMutations) return route.fallback()
      const req = route.request()
      const method = req.method().toUpperCase()
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
        return route.fallback()
      }
      let reqUrl: URL
      try {
        reqUrl = new URL(req.url())
      } catch {
        return route.fallback()
      }
      if (
        (startOrigin && reqUrl.origin !== startOrigin) ||
        /\b(validate|check|verify|lookup|search|autocomplete)\b/i.test(reqUrl.pathname)
      ) {
        return route.fallback()
      }
      interceptedSubmitReq = { method, url: req.url().slice(0, 160) }
      return route.abort('aborted')
    }
    await page.route('**/*', routeHandler)
    const consumeInterceptedSubmit = () => {
      const hit = interceptedSubmitReq
      interceptedSubmitReq = null
      return hit
    }

    const checkBlocked = async (
      targetSel: string,
      _startUrl: string,
      checkOpts: Parameters<typeof checkSubmissionBlocked>[4] = {}
    ) => {
      const restampMatch = restampList.find(
        (item) => `[data-std-id="${item.stdId}"]` === targetSel
      )
      const res = await checkSubmissionBlocked(page, submitSelector, targetSel, startUrl, {
        startedInModal: inModal,
        baselineDialogCount,
        consumeInterceptedSubmit,
        targetFallbackSelector: restampMatch?.fallbackSelector,
        ...checkOpts,
      })
      if (res.reloaded) {
        await restampStdControls(page, restampList)
      }
      return res
    }
    const touchedSelects = new Set<string>()
    const touchedCheckboxes = new Set<string>()
    const touchedFiles = new Set<string>()
    const fileSnapshots = new Map<string, Array<{ name: string; mimeType: string; buffer: Buffer }>>()

    const emit = async (r: StandardCheckResult) => {
      const enriched: StandardCheckResult = {
        pageName,
        formName,
        requiredFields: inventory.requiredFields,
        semanticSummary: inventory.summary,
        ...r,
      }
      results.push(enriched)
      await onStep?.(enriched)
    }

    const passwordFields = fields.filter((f) => f.kind === 'password')
    const emailFields = fields.filter((f) => f.kind === 'email')
    const phoneFields = fields.filter((f) => f.kind === 'phone')
    const urlFields = fields.filter((f) => f.kind === 'url')
    const numberFields = fields.filter((f) => f.kind === 'number')
    const dateFields = fields.filter((f) => f.kind === 'date')
    const requiredInputs = fields.filter((f) => f.required)
    const textOrEmailFields = fields.filter(
      (f) => f.kind === 'text' || f.kind === 'email' || f.kind === 'textarea' || f.kind === 'url'
    )
    const textOrEmail = emailFields[0] || fields.find((f) => f.kind === 'text') || fields[0]
    const hadPreFilledData =
      fields.filter((f) => f.initialValue.trim().length > 0).length >= (inModal ? 1 : 2)
    const originalInputValues = new Map<string, string>()
    for (const f of fields) {
      originalInputValues.set(f.selector, f.initialValue)
    }

    const restoreOrResetControls = async (): Promise<boolean> => {
      if (fields.length > 0 && !(await ensureFormAlive(page, fields, restampList))) {
        return false
      }
      await restampStdControls(page, restampList)
      await page.keyboard.press('Escape').catch(() => {})
      let allFieldsRestored = true
      for (const f of fields) {
        const targetVal = originalInputValues.get(f.selector) ?? f.initialValue
        const filled = await safeFill(page, f.selector, targetVal)
        let currentVal = filled ? await safeInputValue(page, f.selector) : null
        if (!filled || currentVal !== targetVal) {
          const fallbackApplied = await page
            .evaluate(
              ({ sel, fallbackSel, val }) => {
                const el = (document.querySelector(sel) ||
                  (fallbackSel && !fallbackSel.includes(':has-text(') && !fallbackSel.includes(':nth-of-type(')
                    ? document.querySelector(fallbackSel)
                    : null)) as HTMLInputElement | HTMLTextAreaElement | null
                if (!el) return false
                const proto =
                  el.tagName.toLowerCase() === 'textarea'
                    ? HTMLTextAreaElement.prototype
                    : HTMLInputElement.prototype
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
                if (setter) setter.call(el, val)
                else el.value = val
                el.dispatchEvent(new Event('input', { bubbles: true }))
                el.dispatchEvent(new Event('change', { bubbles: true }))
                el.dispatchEvent(new Event('blur', { bubbles: true }))
                return el.value === val
              },
              { sel: f.selector, fallbackSel: f.fallbackSelector, val: targetVal }
            )
            .catch(() => false)
          currentVal = await safeInputValue(page, f.selector)
          if (!fallbackApplied || currentVal !== targetVal) {
            allFieldsRestored = false
          }
        }
      }
      for (const s of selects) {
        if (touchedSelects.has(s.selector) && s.initialIndex >= 0) {
          await safeSelectIndex(page, s.selector, s.initialIndex)
        }
      }
      for (const cb of checkboxes) {
        if (touchedCheckboxes.has(cb.selector)) {
          await safeSetChecked(page, cb.selector, cb.initialChecked)
        }
      }
      for (const sel of touchedFiles) {
        const snap = hadPreFilledData ? fileSnapshots.get(sel) : undefined
        if (snap && snap.length > 0) {
          await page.locator(sel).first().setInputFiles(snap).catch(() => {})
        } else {
          await page
            .locator(sel)
            .first()
            .evaluate((el) => {
              ;(el as HTMLInputElement).value = ''
            })
            .catch(() => {})
        }
      }
      if (fields[0]) await safeBlur(page, fields[0].selector)
      return allFieldsRestored
    }
    restoreCleanup = restoreOrResetControls

    guardMutations = true

    stdChecks: {
      // 1. Empty & Per-Field Required Validation
      if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
        break stdChecks
      }
      {
        const t0 = Date.now()
        let formGone = false
        for (const f of fields) {
          if (!(await safeFill(page, f.selector, ''))) {
            if (!(await ensureFormAlive(page, fields, restampList))) {
              formGone = true
              break
            }
          }
        }
        if (formGone) break stdChecks

        const firstTarget = fields[0]?.selector || selects[0]?.selector || submitSelector
        const emptyAll = await checkBlocked(firstTarget, startUrl, {
          allowAlreadyDisabledSubmit: true,
          waitMs: 260,
        })

        const testedNames: string[] = []
        const failedEmpty: string[] = []
        if (!emptyAll.ok) failedEmpty.push(`All empty (${emptyAll.reason})`)

        const perFieldTargets = (
          requiredInputs.length > 0
            ? requiredInputs
            : fields.filter((f) => /\*|\brequired\b/i.test(f.labelName))
        ).slice(0, 10)
        const testableSelects = selects
          .filter((s) => s.required && s.isCurrentlyPlaceholder && s.placeholderIndex >= 0 && s.validOptionIndex >= 0)
          .slice(0, 4)
        const testableCheckboxes = checkboxes.filter((c) => c.required).slice(0, 3)

        const baseline =
          perFieldTargets.length > 0 || testableSelects.length > 0 || testableCheckboxes.length > 0
            ? await fillValidBaseline(
                page,
                fields,
                selects,
                checkboxes,
                touchedSelects,
                touchedCheckboxes,
                submitSelector
              )
            : undefined
        if (baseline && !baseline.formAlive) {
          await emit({
            ruleId: 'STD-EMPTY',
            ruleName: 'Empty / Required field validation',
            category: 'Empty Fields',
            status: emptyAll.ok ? 'skipped' : 'failed',
            ms: Date.now() - t0,
            inputName: 'All Required Fields',
            testedFields: fields.map((f) => f.labelName),
            verifiedSummary: emptyAll.ok
              ? 'Inconclusive — skipped because baseline form fields could not be populated'
              : undefined,
            error: emptyAll.ok ? undefined : `Required validation failed on: ${failedEmpty.slice(0, 4).join('; ')}`,
          })
          break stdChecks
        }

        for (const rf of perFieldTargets) {
          if (Date.now() >= runnerDeadline) break
          if (!(await safeFill(page, rf.selector, ''))) {
            if (!(await ensureFormAlive(page, fields, restampList))) {
              formGone = true
              break
            }
            continue
          }
          testedNames.push(rf.labelName)
          await safeBlur(page, rf.selector)
          const res = await checkBlocked(rf.selector, startUrl, {
            baseline,
            waitMs: 220,
          })
          if (!res.ok) failedEmpty.push(`${rf.labelName} (${res.reason})`)
          if (res.advancedOrModal) {
            const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
            if (!b.formAlive) {
              formGone = true
              break
            }
          } else {
            await safeFill(page, rf.selector, dummyForField(rf))
          }
        }

        if (!formGone) {
          for (const sel of testableSelects) {
            if (Date.now() >= runnerDeadline) break
            testedNames.push(sel.labelName)
            await safeSelectIndex(page, sel.selector, sel.placeholderIndex)
            await safeBlur(page, sel.selector)
            const res = await checkBlocked(sel.selector, startUrl, {
              baseline,
              waitMs: 220,
            })
            if (!res.ok) failedEmpty.push(`${sel.labelName} unselected (${res.reason})`)
            if (res.advancedOrModal) {
              const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
              if (!b.formAlive) {
                formGone = true
                break
              }
            } else {
              await safeSelectIndex(page, sel.selector, sel.validOptionIndex)
            }
          }
        }

        if (!formGone) {
          for (const cb of testableCheckboxes) {
            if (Date.now() >= runnerDeadline) break
            testedNames.push(cb.labelName)
            await safeSetChecked(page, cb.selector, false)
            await safeBlur(page, cb.selector)
            const res = await checkBlocked(cb.selector, startUrl, {
              baseline,
              waitMs: 220,
            })
            if (!res.ok) failedEmpty.push(`${cb.labelName} unchecked (${res.reason})`)
            if (res.advancedOrModal) {
              const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
              if (!b.formAlive) {
                formGone = true
                break
              }
            } else {
              await safeSetChecked(page, cb.selector, true)
            }
          }
        }

        const ok = failedEmpty.length === 0
        await emit({
          ruleId: 'STD-EMPTY',
          ruleName: 'Empty / Required field validation',
          category: 'Empty Fields',
          status: ok ? 'passed' : 'failed',
          ms: Date.now() - t0,
          inputName: testedNames.join(', ') || 'All Required Fields',
          testedFields: testedNames.length ? testedNames : fields.map((f) => f.labelName),
          verifiedSummary: ok
            ? `Verified required/empty validation across ${testedNames.length || fields.length} control(s)`
            : undefined,
          error: ok ? undefined : `Required validation failed on: ${failedEmpty.slice(0, 4).join('; ')}`,
        })
        if (formGone) break stdChecks
      }

      // 2. Password masking
      if (passwordFields.length > 0) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        const t0 = Date.now()
        const testedNames: string[] = []
        const failedMask: string[] = []
        for (const pf of passwordFields) {
          testedNames.push(pf.labelName)
          const inputType = await visibleLocator(page, pf.selector)
            .getAttribute('type', { timeout: BLUR_TIMEOUT_MS })
            .catch(() => null)
          if ((inputType || '').toLowerCase() !== 'password') {
            failedMask.push(`${pf.labelName} (type="${inputType}")`)
          }
        }
        const ok = failedMask.length === 0
        await emit({
          ruleId: 'STD-PWD-MASK',
          ruleName: 'Password input masking',
          category: 'Password Masking',
          status: ok ? 'passed' : 'failed',
          ms: Date.now() - t0,
          inputName: testedNames.join(', '),
          testedFields: testedNames,
          verifiedSummary: ok ? `Verified type="password" on ${testedNames.join(', ')}` : undefined,
          error: ok ? undefined : `Unmasked password input(s): ${failedMask.join(', ')}`,
        })
      }

      // 3. Lowercase & Uppercase validation
      if (fields.length > 0) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        const t0 = Date.now()
        const testedNames: string[] = []
        const caseFailures: string[] = []
        let touchedCount = 0
        let formGone = false
        const baseline = await fillValidBaseline(
          page,
          fields,
          selects,
          checkboxes,
          touchedSelects,
          touchedCheckboxes,
          submitSelector
        )
        if (!baseline.formAlive) {
          await emit({
            ruleId: 'STD-CASE-POLICY',
            ruleName: 'Lowercase & uppercase input validation',
            category: 'Input Handling',
            status: 'skipped',
            ms: Date.now() - t0,
            inputName: 'Text & Password Fields',
            testedFields: fields.map((f) => f.labelName),
            verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
          })
          break stdChecks
        }

        if (passwordFields.length >= 2) {
          const p0Ok = await safeFill(page, passwordFields[0].selector, 'QaPass@123')
          if (p0Ok) touchedCount++
          const p1Ok = await safeFill(page, passwordFields[1].selector, 'qapass@123')
          if (p1Ok) touchedCount++
          if (!p0Ok || !p1Ok) {
            if (!(await ensureFormAlive(page, fields, restampList))) {
              formGone = true
            }
          }
          if (!formGone && p0Ok && p1Ok) {
            await safeBlur(page, passwordFields[1].selector)
            const mismatchRes = await checkBlocked(passwordFields[1].selector, startUrl, {
              baseline,
              waitMs: 240,
            })
            testedNames.push(passwordFields[0].labelName, passwordFields[1].labelName)
            if (!mismatchRes.ok) {
              caseFailures.push(`Case mismatch allowed between ${passwordFields[0].labelName} & ${passwordFields[1].labelName}`)
            }
            if (mismatchRes.advancedOrModal) {
              const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
              if (!b.formAlive) formGone = true
            } else {
              await safeFill(page, passwordFields[1].selector, 'QaPass@123')
            }
          }
        }

        if (!formGone) {
          const caseTextTargets = [...fields.filter((f) => f.kind === 'text').slice(0, 2), ...emailFields.slice(0, 1)]
          for (const tf of caseTextTargets) {
            if (Date.now() >= runnerDeadline) break
            const lowerOk = await safeFill(
              page,
              tf.selector,
              tf.kind === 'email' ? 'qatest@example.com' : 'qatestuser'
            )
            if (!lowerOk) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            touchedCount++
            if (!testedNames.includes(tf.labelName)) testedNames.push(tf.labelName)
            await safeBlur(page, tf.selector)
            const upperOk = await safeFill(
              page,
              tf.selector,
              tf.kind === 'email' ? 'QATEST@EXAMPLE.COM' : 'QATESTUSER'
            )
            if (!upperOk) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            touchedCount++
            await safeBlur(page, tf.selector)
            await safeFill(page, tf.selector, dummyForField(tf))
          }
        }

        if (touchedCount === 0) {
          break stdChecks
        }

        const ok = caseFailures.length === 0
        await emit({
          ruleId: 'STD-CASE-POLICY',
          ruleName: 'Lowercase & uppercase input validation',
          category: 'Case Validation',
          status: ok ? 'passed' : 'failed',
          ms: Date.now() - t0,
          inputName: testedNames.join(', ') || 'Text & Password Fields',
          testedFields: testedNames,
          verifiedSummary: ok ? `Tested lowercase/uppercase handling across ${testedNames.length} field(s)` : undefined,
          error: ok ? undefined : caseFailures.join('; '),
        })
        if (formGone) break stdChecks
      }

      // 4. Min & Max Length
      if (fields.length > 0) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        const t0 = Date.now()
        const testedNames: string[] = []
        const lenFailures: string[] = []
        let formGone = false
        const baseline = await fillValidBaseline(
          page,
          fields,
          selects,
          checkboxes,
          touchedSelects,
          touchedCheckboxes,
          submitSelector
        )
        if (!baseline.formAlive) {
          await emit({
            ruleId: 'STD-MIN-MAX',
            ruleName: 'Min & max length validation',
            category: 'Min & Max Length',
            status: 'skipped',
            ms: Date.now() - t0,
            inputName: fields.map((f) => f.labelName).slice(0, 4).join(', '),
            testedFields: fields.map((f) => f.labelName),
            verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
          })
          break stdChecks
        }

        for (const pf of passwordFields) {
          if (Date.now() >= runnerDeadline) break
          if (
            /\b(?:old|current|existing)[\s_-]*password\b/i.test(
              `${pf.labelName} ${pf.placeholderText || ''} ${pf.fallbackSelector}`
            )
          ) {
            continue
          }
          if (!(await safeFill(page, pf.selector, 'a'))) {
            if (!(await ensureFormAlive(page, fields, restampList))) {
              formGone = true
              break
            }
            continue
          }
          testedNames.push(pf.minLength ? `${pf.labelName} (min ${pf.minLength})` : pf.labelName)
          await safeBlur(page, pf.selector)
          const res = await checkBlocked(pf.selector, startUrl, {
            baseline,
            waitMs: 240,
          })
          if (!res.ok) lenFailures.push(`${pf.labelName} accepted 1-char password`)
          if (res.advancedOrModal) {
            const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
            if (!b.formAlive) {
              formGone = true
              break
            }
          } else {
            await safeFill(page, pf.selector, dummyForField(pf))
          }
        }

        if (!formGone) {
          const minLenOthers = fields
            .filter((f) => f.kind !== 'password' && ((f.minLength && f.minLength > 1) || f.kind === 'phone'))
            .slice(0, 4)
          for (const mf of minLenOthers) {
            if (Date.now() >= runnerDeadline) break
            if (!(await safeFill(page, mf.selector, mf.kind === 'phone' ? '12' : 'a'))) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            const tagLabel = mf.minLength ? `${mf.labelName} (min ${mf.minLength})` : mf.labelName
            if (!testedNames.includes(tagLabel)) testedNames.push(tagLabel)
            await safeBlur(page, mf.selector)
            const res = await checkBlocked(mf.selector, startUrl, {
              baseline,
              waitMs: 200,
            })
            if ((mf.minLength || mf.required) && !res.ok) {
              lenFailures.push(`${mf.labelName} accepted too-short input`)
            }
            if (res.advancedOrModal) {
              const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
              if (!b.formAlive) {
                formGone = true
                break
              }
            } else {
              await safeFill(page, mf.selector, dummyForField(mf))
            }
          }
        }

        if (!formGone) {
          const maxTargets = fields.filter((f) => f.kind !== 'date' && (f.kind !== 'number' || f.maxLength)).slice(0, 8)
          for (const xf of maxTargets) {
            if (Date.now() >= runnerDeadline) break
            const maxLim = xf.maxLength || 255
            if (!(await safeFill(page, xf.selector, 'a'.repeat(maxLim + 20)))) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            if (!testedNames.some((n) => n.startsWith(xf.labelName))) {
              testedNames.push(xf.maxLength ? `${xf.labelName} (max ${maxLim})` : xf.labelName)
            }
            const actualVal = await safeInputValue(page, xf.selector)
            if (actualVal.length > maxLim && xf.maxLength) {
              await safeBlur(page, xf.selector)
              const res = await checkBlocked(xf.selector, startUrl, {
                baseline,
                waitMs: 200,
              })
              if (!res.ok) lenFailures.push(`${xf.labelName} exceeded maxlength=${maxLim}`)
              if (res.advancedOrModal) {
                const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
                if (!b.formAlive) {
                  formGone = true
                  break
                }
                continue
              }
            }
            await safeFill(page, xf.selector, dummyForField(xf))
          }
        }

        if (testedNames.length > 0 || lenFailures.length > 0) {
          const ok = lenFailures.length === 0
          await emit({
            ruleId: 'STD-MIN-MAX',
            ruleName: 'Min & max length validation',
            category: 'Min & Max Length',
            status: ok ? 'passed' : 'failed',
            ms: Date.now() - t0,
            inputName: testedNames.join(', '),
            testedFields: testedNames,
            verifiedSummary: ok ? `Verified min/max length boundaries across ${testedNames.length} field(s)` : undefined,
            error: ok ? undefined : lenFailures.slice(0, 4).join('; '),
          })
        }
        if (formGone) break stdChecks
      }

      // 5. Email, Contact & URL Format Validation
      if (emailFields.length > 0 || phoneFields.length > 0 || urlFields.length > 0) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        const t0 = Date.now()
        const testedNames: string[] = []
        const fmtFailures: string[] = []
        let formGone = false
        const baseline = await fillValidBaseline(
          page,
          fields,
          selects,
          checkboxes,
          touchedSelects,
          touchedCheckboxes,
          submitSelector
        )
        if (!baseline.formAlive) {
          await emit({
            ruleId: 'STD-EMAIL',
            ruleName: 'Email, contact & URL format validation',
            category: 'Format Validation',
            status: 'skipped',
            ms: Date.now() - t0,
            inputName: [...emailFields, ...phoneFields, ...urlFields].map((f) => f.labelName).join(', '),
            testedFields: [...emailFields, ...phoneFields, ...urlFields].map((f) => f.labelName),
            verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
          })
          break stdChecks
        }

        for (const ef of emailFields) {
          if (Date.now() >= runnerDeadline) break
          const emailFieldMeta = `${ef.labelName} ${ef.placeholderText || ''}`
          if (ef.inputType !== 'email' && /\b(user\s*name|username)\b/i.test(emailFieldMeta)) {
            continue
          }
          if (!(await safeFill(page, ef.selector, 'invalid-email'))) {
            if (!(await ensureFormAlive(page, fields, restampList))) {
              formGone = true
              break
            }
            continue
          }
          testedNames.push(ef.labelName)
          await safeBlur(page, ef.selector)
          const res = await checkBlocked(ef.selector, startUrl, {
            baseline,
            waitMs: 240,
          })
          if (!res.ok) fmtFailures.push(`${ef.labelName} accepted invalid email ("invalid-email")`)
          if (res.advancedOrModal) {
            const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
            if (!b.formAlive) {
              formGone = true
              break
            }
          } else {
            await safeFill(page, ef.selector, dummyForField(ef))
          }
        }

        if (!formGone) {
          for (const ph of phoneFields) {
            if (Date.now() >= runnerDeadline) break
            if (!(await safeFill(page, ph.selector, 'abcd-invalid'))) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            testedNames.push(ph.labelName)
            const actual = await safeInputValue(page, ph.selector)
            if (actual === 'abcd-invalid') {
              await safeBlur(page, ph.selector)
              const res = await checkBlocked(ph.selector, startUrl, {
                baseline,
                waitMs: 220,
              })
              if (!res.ok && ph.required) fmtFailures.push(`${ph.labelName} accepted non-numeric letters`)
              if (res.advancedOrModal) {
                const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
                if (!b.formAlive) {
                  formGone = true
                  break
                }
                continue
              }
            }
            await safeFill(page, ph.selector, dummyForField(ph))
          }
        }

        if (!formGone) {
          for (const uf of urlFields) {
            if (Date.now() >= runnerDeadline) break
            if (!(await safeFill(page, uf.selector, 'not-a-valid-url'))) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            testedNames.push(uf.labelName)
            await safeBlur(page, uf.selector)
            const res = await checkBlocked(uf.selector, startUrl, {
              baseline,
              waitMs: 220,
            })
            if (!res.ok && uf.required) fmtFailures.push(`${uf.labelName} accepted invalid URL ("not-a-valid-url")`)
            if (res.advancedOrModal) {
              const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
              if (!b.formAlive) {
                formGone = true
                break
              }
            } else {
              await safeFill(page, uf.selector, dummyForField(uf))
            }
          }
        }

        if (testedNames.length > 0 || fmtFailures.length > 0) {
          const ok = fmtFailures.length === 0
          await emit({
            ruleId: 'STD-EMAIL',
            ruleName: 'Email, contact & URL format validation',
            category: 'Format Validation',
            status: ok ? 'passed' : 'failed',
            ms: Date.now() - t0,
            inputName: testedNames.join(', '),
            testedFields: testedNames,
            verifiedSummary: ok ? `Verified format validation across ${testedNames.join(', ')}` : undefined,
            error: ok ? undefined : fmtFailures.join('; '),
          })
        }
        if (formGone) break stdChecks
      }

      // 6. Number & Date Range Validation
      if (numberFields.length > 0 || dateFields.length > 0) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        const t0 = Date.now()
        const testedNames: string[] = []
        const rangeFailures: string[] = []
        let formGone = false
        const baseline = await fillValidBaseline(
          page,
          fields,
          selects,
          checkboxes,
          touchedSelects,
          touchedCheckboxes,
          submitSelector
        )
        if (!baseline.formAlive) {
          await emit({
            ruleId: 'STD-NUMBER-DATE',
            ruleName: 'Number & date boundary validation',
            category: 'Range Validation',
            status: 'skipped',
            ms: Date.now() - t0,
            inputName: [...numberFields, ...dateFields].map((f) => f.labelName).join(', '),
            testedFields: [...numberFields, ...dateFields].map((f) => f.labelName),
            verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
          })
          break stdChecks
        }

        for (const nf of numberFields.slice(0, 4)) {
          if (Date.now() >= runnerDeadline || formGone) break
          const minNum = nf.minAttr !== null && !Number.isNaN(Number(nf.minAttr)) ? Number(nf.minAttr) : null
          const maxNum = nf.maxAttr !== null && !Number.isNaN(Number(nf.maxAttr)) ? Number(nf.maxAttr) : null
          const shouldRejectNegative =
            (minNum !== null && minNum >= 0) ||
            /\b(pin|zip|postal|age|experience|qty|quantity|count|price|salary|amount)\b/i.test(nf.labelName)

          if (minNum !== null || shouldRejectNegative) {
            const badVal = minNum !== null ? String(minNum - 1) : '-5'
            if (!(await safeFill(page, nf.selector, badVal))) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            testedNames.push(nf.labelName)
            const actual = await safeInputValue(page, nf.selector)
            if (actual === badVal) {
              await safeBlur(page, nf.selector)
              const res = await checkBlocked(nf.selector, startUrl, {
                baseline,
                waitMs: 200,
              })
              if (!res.ok && (nf.required || minNum !== null)) {
                rangeFailures.push(`${nf.labelName} accepted out-of-range value "${badVal}"`)
              }
            }
            await safeFill(page, nf.selector, dummyForField(nf))
          }

          if (maxNum !== null && !formGone) {
            const overVal = String(maxNum + 10)
            if (!(await safeFill(page, nf.selector, overVal))) {
              if (!(await ensureFormAlive(page, fields, restampList))) {
                formGone = true
                break
              }
              continue
            }
            if (!testedNames.includes(nf.labelName)) testedNames.push(nf.labelName)
            const actual = await safeInputValue(page, nf.selector)
            if (actual === overVal) {
              await safeBlur(page, nf.selector)
              const res = await checkBlocked(nf.selector, startUrl, {
                baseline,
                waitMs: 200,
              })
              if (!res.ok) rangeFailures.push(`${nf.labelName} exceeded max=${maxNum}`)
            }
            await safeFill(page, nf.selector, dummyForField(nf))
          }
        }

        if (!formGone) {
          for (const df of dateFields.slice(0, 3)) {
            if (Date.now() >= runnerDeadline) break
            if (df.minAttr || df.maxAttr) {
              const badDate = df.minAttr ? '1900-01-01' : '2099-12-31'
              if (!(await safeFill(page, df.selector, badDate))) {
                if (!(await ensureFormAlive(page, fields, restampList))) {
                  formGone = true
                  break
                }
                continue
              }
              testedNames.push(df.labelName)
              await safeBlur(page, df.selector)
              const res = await checkBlocked(df.selector, startUrl, {
                baseline,
                waitMs: 200,
              })
              if (!res.ok) rangeFailures.push(`${df.labelName} accepted out-of-bounds date "${badDate}"`)
              await safeFill(page, df.selector, dummyForField(df))
            }
          }
        }

        if (testedNames.length > 0) {
          const ok = rangeFailures.length === 0
          await emit({
            ruleId: 'STD-NUMBER-DATE',
            ruleName: 'Number & date boundary validation',
            category: 'Range Validation',
            status: ok ? 'passed' : 'failed',
            ms: Date.now() - t0,
            inputName: testedNames.join(', '),
            testedFields: testedNames,
            verifiedSummary: ok ? `Verified numeric/date range checks on ${testedNames.join(', ')}` : undefined,
            error: ok ? undefined : rangeFailures.slice(0, 4).join('; '),
          })
        }
        if (formGone) break stdChecks
      }

      // 7. Whitespace-only rejection
      if (textOrEmailFields.length > 0) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        const t0 = Date.now()
        const spaceTargets = (
          requiredInputs.length > 0 ? textOrEmailFields.filter((f) => f.required) : textOrEmailFields
        ).slice(0, 6)
        const testedNames: string[] = []
        const spaceFailures: string[] = []
        let formGone = false
        const baseline = await fillValidBaseline(
          page,
          fields,
          selects,
          checkboxes,
          touchedSelects,
          touchedCheckboxes,
          submitSelector
        )
        if (!baseline.formAlive) {
          await emit({
            ruleId: 'STD-SPACES',
            ruleName: 'Whitespace-only input rejected',
            category: 'Whitespace',
            status: 'skipped',
            ms: Date.now() - t0,
            inputName: spaceTargets.map((f) => f.labelName).join(', '),
            testedFields: spaceTargets.map((f) => f.labelName),
            verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
          })
          break stdChecks
        }

        for (const sf of spaceTargets) {
          if (Date.now() >= runnerDeadline) break
          if (!(await safeFill(page, sf.selector, '   '))) {
            if (!(await ensureFormAlive(page, fields, restampList))) {
              formGone = true
              break
            }
            continue
          }
          testedNames.push(sf.labelName)
          await safeBlur(page, sf.selector)
          const res = await checkBlocked(sf.selector, startUrl, {
            baseline,
            waitMs: 200,
          })
          if (!res.ok) spaceFailures.push(`${sf.labelName} accepted spaces-only`)
          if (res.advancedOrModal) {
            const b = await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
            if (!b.formAlive) {
              formGone = true
              break
            }
          } else {
            await safeFill(page, sf.selector, dummyForField(sf))
          }
        }

        if (testedNames.length > 0 || spaceFailures.length > 0) {
          const ok = spaceFailures.length === 0
          await emit({
            ruleId: 'STD-SPACES',
            ruleName: 'Whitespace-only input rejected',
            category: 'Whitespace',
            status: ok ? 'passed' : 'failed',
            ms: Date.now() - t0,
            inputName: testedNames.join(', '),
            testedFields: testedNames,
            verifiedSummary: ok ? `Verified whitespace-only rejection on ${testedNames.length} field(s)` : undefined,
            error: ok ? undefined : spaceFailures.slice(0, 4).join('; '),
          })
        }
        if (formGone) break stdChecks
      }

      guardMutations = false

      // 8. File Input Type Validation (only visible-step file inputs; snapshot existing files first)
      if (files.length > 0) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        const t0 = Date.now()
        const testedNames: string[] = []
        const fileFailures: string[] = []
        const preFileErrors = await readVisiblePageErrors(page)

        for (const fl of files.slice(0, 2)) {
          testedNames.push(fl.labelName)
          const expectsImageOrPdf =
            /image|png|jpe?g|webp|pdf/i.test(fl.accept) ||
            /\b(image|photo|avatar|logo|picture|resume|cv|pdf)\b/i.test(fl.labelName)
          if (!expectsImageOrPdf) continue

          if (!fl.accept) {
            fileFailures.push(`${fl.labelName} is missing an "accept" file-type filter attribute`)
          }

          const loc = page.locator(fl.selector).first()
          const exists = (await loc.count().catch(() => 0)) > 0
          if (exists) {
            if (fl.hadFiles) {
              const snap = await loc
                .evaluate(async (el) => {
                  const inp = el as HTMLInputElement
                  const out: Array<{ name: string; mimeType: string; base64: string }> = []
                  for (const file of Array.from(inp.files || [])) {
                    if (file.size > 2 * 1024 * 1024) continue
                    const buf = await file.arrayBuffer()
                    const bytes = new Uint8Array(buf)
                    let bin = ''
                    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
                    out.push({
                      name: file.name,
                      mimeType: file.type || 'application/octet-stream',
                      base64: btoa(bin),
                    })
                  }
                  return out
                })
                .catch(() => [] as Array<{ name: string; mimeType: string; base64: string }>)
              if (snap.length > 0) {
                fileSnapshots.set(
                  fl.selector,
                  snap.map((s) => ({ name: s.name, mimeType: s.mimeType, buffer: Buffer.from(s.base64, 'base64') }))
                )
              }
            }

            try {
              await loc.setInputFiles(
                { name: 'invalid-test.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') },
                { timeout: 1500 }
              )
              touchedFiles.add(fl.selector)
              await page.waitForTimeout(350)

              const postErrors = await readVisiblePageErrors(page)
              const newErr = postErrors.find((e) => !preFileErrors.includes(e))
              const fileRejectedByJs = await loc
                .evaluate((el) => ((el as HTMLInputElement).files?.length ?? 0) === 0)
                .catch(() => false)

              if (!newErr && !fileRejectedByJs) {
                fileFailures.push(`${fl.labelName} accepted invalid .txt file without showing an error`)
              }
              await page.keyboard.press('Escape').catch(() => {})
              await loc
                .evaluate((el) => {
                  ;(el as HTMLInputElement).value = ''
                })
                .catch(() => {})
            } catch {
              // Ignore non-writable hidden inputs
            }
          }
        }

        if (testedNames.length > 0) {
          const ok = fileFailures.length === 0
          await emit({
            ruleId: 'STD-FILE-TYPE',
            ruleName: 'File upload type restriction check',
            category: 'File Validation',
            status: ok ? 'passed' : 'failed',
            ms: Date.now() - t0,
            inputName: testedNames.join(', '),
            testedFields: testedNames,
            verifiedSummary: ok ? `Verified file type restrictions on ${testedNames.join(', ')}` : undefined,
            error: ok ? undefined : fileFailures.slice(0, 3).join('; '),
          })
        }
      }

      // 9. Semantic Form Controls & Accessibility
      if (Date.now() >= runnerDeadline) break stdChecks
      {
        const t0 = Date.now()
        const unlabeledCount = fields.filter((f) => !f.hasLabel).length
        const ok = unlabeledCount === 0
        await emit({
          ruleId: 'STD-SEMANTIC',
          ruleName: 'Semantic form controls & accessibility',
          category: 'Semantic Controls',
          status: ok ? 'passed' : 'failed',
          ms: Date.now() - t0,
          inputName: inventory.summary,
          testedFields: [inventory.summary],
          verifiedSummary: ok ? inventory.summary : undefined,
          error: ok ? undefined : `${unlabeledCount} form input(s) missing accessible label/placeholder`,
        })
      }

      // 10. Wrong credentials rejected (ONLY on dedicated login forms with empty non-prefilled inputs)
      if (
        isLoginContainer &&
        textOrEmail &&
        passwordFields.length === 1 &&
        fields.length <= 4 &&
        !textOrEmail.initialValue.trim() &&
        !passwordFields[0].initialValue.trim()
      ) {
        if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
          break stdChecks
        }
        guardMutations = false
        const t0 = Date.now()
        await safeFill(page, textOrEmail.selector, 'wrong.user@example.com')
        await safeFill(page, passwordFields[0].selector, 'WrongPass@999')
        const res = await checkBlocked(passwordFields[0].selector, startUrl, {
          waitMs: 1000,
        })
        await emit({
          ruleId: 'STD-WRONG-CREDS',
          ruleName: 'Invalid credentials rejected',
          category: 'Auth Validation',
          status: res.ok ? 'passed' : 'failed',
          ms: Date.now() - t0,
          inputName: `${textOrEmail.labelName}, ${passwordFields[0].labelName}`,
          testedFields: [textOrEmail.labelName, passwordFields[0].labelName],
          verifiedSummary: res.ok ? `Verified invalid credentials blocked (${res.reason})` : undefined,
          error: res.ok ? undefined : res.reason,
        })
      }
    }

    guardMutations = false

    // Safe cleanup: preserve pre-filled progressive form values when applicable
    const firstFieldStillVisible = fields[0]
      ? await visibleLocator(page, fields[0].selector).isVisible({ timeout: 500 }).catch(() => false)
      : true
    const leftoverModal = await page
      .evaluate(() =>
        Array.from(
          document.querySelectorAll('[role="dialog"], .modal.show, .jconfirm.jconfirm-open, .swal2-container')
        ).some((m) => {
          const s = window.getComputedStyle(m)
          return s.display !== 'none' && s.visibility !== 'hidden' && m.getBoundingClientRect().height > 60
        })
      )
      .catch(() => false)

    const urlChanged = page.url().split('#')[0] !== startUrl.split('#')[0]

    const scrollFormToTop = async () => {
      const firstControlSel = fields[0]?.selector || selects[0]?.selector || null
      await page
        .evaluate(
          ({ isModal, firstSel, explicitSel, fallbackSel }) => {
            if (isModal) {
              const modals = Array.from(
                document.querySelectorAll(`${explicitSel}, ${fallbackSel}`)
              ).filter((m) => {
                const s = window.getComputedStyle(m)
                return (
                  m.getAttribute('aria-hidden') !== 'true' &&
                  s.display !== 'none' &&
                  s.visibility !== 'hidden' &&
                  m.getBoundingClientRect().height > 60
                )
              })
              const active = modals[modals.length - 1]
              if (active) {
                const scrollables = [active, ...Array.from(active.querySelectorAll('*'))].filter((n) => {
                  const s = window.getComputedStyle(n)
                  return (
                    (s.overflowY === 'auto' || s.overflowY === 'scroll') &&
                    n.scrollHeight > n.clientHeight + 10
                  )
                })
                for (const sc of scrollables) sc.scrollTop = 0
              }
            }
            if (firstSel) {
              const firstEl = document.querySelector(firstSel)
              if (firstEl) {
                firstEl.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior })
              }
            }
          },
          {
            isModal: inModal,
            firstSel: firstControlSel,
            explicitSel: EXPLICIT_MODAL_SELECTOR,
            fallbackSel: FALLBACK_MODAL_SELECTOR,
          }
        )
        .catch(() => {})
    }

    let restoredCleanly = true
    if ((inModal || hadPreFilledData) && !urlChanged) {
      await dismissAlertPopup(page)
      restoredCleanly = await restoreOrResetControls()
      await scrollFormToTop()
    } else if (
      urlChanged ||
      (!inModal && !hadPreFilledData && (resetByReload || !firstFieldStillVisible || leftoverModal))
    ) {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    } else {
      await dismissAlertPopup(page)
      restoredCleanly = await restoreOrResetControls()
      await scrollFormToTop()
    }
    cleanupDone = true

    await page.keyboard.press('Escape').catch(() => {})
    await page
      .evaluate(() => {
        const active = document.activeElement as HTMLElement | null
        if (active && typeof active.blur === 'function' && active !== document.body && active !== document.documentElement) {
          active.blur()
        }
      })
      .catch(() => {})

    const hasStuckLoadingOverlay = async (): Promise<boolean> =>
      page
        .evaluate((explicitModalSel) => {
          const isVis = (el: Element): boolean => {
            if (el.closest('[hidden], .d-none, .hidden')) return false
            const s = window.getComputedStyle(el)
            if (
              s.display === 'none' ||
              s.visibility === 'hidden' ||
              parseFloat(s.opacity || '1') <= 0.05
            ) {
              return false
            }
            const r = el.getBoundingClientRect()
            return r.width > 0 && r.height > 0 && r.top < window.innerHeight && r.bottom > 0
          }
          const ignoreRe = /(upload|download|lazy|crop|avatar|carousel|slider)/i
          const loaderEls = Array.from(
            document.querySelectorAll(
              '.loader, .loading, .spinner, .preloader, [aria-busy="true"], .loading-overlay, .loader-overlay, .page-loader'
            )
          )
          for (const el of loaderEls) {
            const tag = el.tagName.toLowerCase()
            if (['script', 'style', 'link', 'input', 'label'].includes(tag)) continue
            if (
              el.querySelectorAll('input, select, textarea').length > 0 &&
              el.getAttribute('aria-busy') !== 'true'
            ) {
              continue
            }
            const meta = `${typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''} ${el.id || ''}`
            if (el.getAttribute('aria-busy') !== 'true' && ignoreRe.test(meta)) continue
            if (!isVis(el)) continue
            const r = el.getBoundingClientRect()
            const s = window.getComputedStyle(el)
            if (
              el.getAttribute('aria-busy') === 'true' ||
              s.position === 'fixed' ||
              (r.width >= window.innerWidth * 0.5 && r.height >= window.innerHeight * 0.5) ||
              (r.width >= 16 && r.height >= 16)
            ) {
              return true
            }
          }

          const allOverlays = Array.from(document.querySelectorAll('div, section, aside, span'))
          for (const el of allOverlays) {
            if (['HTML', 'BODY'].includes(el.tagName) || ['root', '__next', 'app'].includes(el.id)) continue
            if (el.matches(explicitModalSel) || el.querySelector(explicitModalSel)) continue
            if (el.querySelector('input:not([type="hidden"]), select, textarea')) continue
            const s = window.getComputedStyle(el)
            if (s.position !== 'fixed' || s.pointerEvents === 'none') continue
            if (!isVis(el)) continue
            const r = el.getBoundingClientRect()
            if (r.width < window.innerWidth * 0.85 || r.height < window.innerHeight * 0.85) continue
            const bg = s.backgroundColor || ''
            const hasTranslucentBg =
              /^rgba\([^)]+,\s*0?\.\d+\s*\)$/i.test(bg) ||
              (bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)' && parseFloat(s.opacity || '1') < 1)
            const hasLoaderChild = Boolean(
              el.querySelector('.loader, .loading, .spinner, .preloader, [role="progressbar"], svg, img')
            )
            if (hasTranslucentBg || hasLoaderChild) return true
          }
          return false
        }, EXPLICIT_MODAL_SELECTOR)
        .catch(() => false)

    const overlayDeadline = Date.now() + 2500
    let overlayVisible = await hasStuckLoadingOverlay()
    while (overlayVisible && Date.now() < overlayDeadline) {
      await page.waitForTimeout(150).catch(() => {})
      overlayVisible = await hasStuckLoadingOverlay()
    }
    if (overlayVisible || !restoredCleanly) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
      await page.waitForTimeout(500).catch(() => {})
    }

    return results
  } finally {
    guardMutations = false
    if (routeHandler) {
      await page.unroute('**/*', routeHandler).catch(() => {})
    }
    if (!cleanupDone && restoreCleanup) {
      await restoreCleanup().catch(() => {})
    }
    await page.keyboard.press('Escape').catch(() => {})
    await page
      .evaluate(() => {
        const active = document.activeElement as HTMLElement | null
        if (active && typeof active.blur === 'function' && active !== document.body && active !== document.documentElement) {
          active.blur()
        }
        for (const node of Array.from(document.querySelectorAll('[data-std-id], [data-std-pre-dialog], [data-std-pre-err]'))) {
          node.removeAttribute('data-std-id')
          node.removeAttribute('data-std-pre-dialog')
          node.removeAttribute('data-std-pre-err')
        }
      })
      .catch(() => {})
  }
}
