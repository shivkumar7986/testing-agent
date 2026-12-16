// Safe Playwright control interactions, DOM restamping, error readers, and baseline value helpers.
// Edit this file when adjusting input/select/checkbox mutation helpers, dummy generators, or popup dismissal.
import type { Page } from 'playwright'
import { collectFeedback } from '../autonomous/verify'
import {
  BLUR_TIMEOUT_MS,
  FILL_TIMEOUT_MS,
  type BaselineContext,
  type CheckboxControl,
  type FormField,
  type ProbeIdentity,
  type RestampItem,
  type SelectControl,
} from './types'

// --- Low-Level Control Helpers ---

/** Returns a Playwright locator targeting the first visible element matching `selector`. */
export function visibleLocator(page: Page, selector: string) {
  return page.locator(selector).locator('visible=true').first()
}

/** Fills a visible input/textarea safely and dispatches bubbling `input`/`keyup`/`change` events. */
export async function safeFill(page: Page, selector: string, value: string): Promise<boolean> {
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

/** Blurs a control to trigger `onBlur` validation handlers without throwing on stale elements. */
export async function safeBlur(page: Page, selector: string): Promise<void> {
  await visibleLocator(page, selector).blur({ timeout: BLUR_TIMEOUT_MS }).catch(() => {})
}

/** Reads the current `.inputValue()` of a visible input or textarea, returning `''` if unavailable. */
export async function safeInputValue(page: Page, selector: string): Promise<string> {
  return visibleLocator(page, selector)
    .inputValue({ timeout: BLUR_TIMEOUT_MS })
    .catch(() => '')
}

/** Selects a `<select>` option by index, falling back to prototype value setter + DOM events on failure. */
export async function safeSelectIndex(page: Page, selector: string, index: number): Promise<boolean> {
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

/** Sets a checkbox's checked state, falling back to prototype setter + DOM events on failure. */
export async function safeSetChecked(page: Page, selector: string, checked: boolean): Promise<boolean> {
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

/** Returns true if a submit control is disabled via native `.disabled`, `aria-disabled`, `.disabled`, or `pointer-events: none`. */
export async function isSubmitControlDisabled(page: Page, submitSelector: string): Promise<boolean> {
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

// --- Page Feedback Readers ---

/** Collects currently visible error banners/alerts/messages from `page` via `collectFeedback`. */
export async function readVisiblePageErrors(page: Page): Promise<string[]> {
  return (await collectFeedback(page)).errors
}

/** Returns the first visible error message on `page`, or `null` if none are present. */
export async function readVisiblePageError(page: Page): Promise<string | null> {
  const list = await readVisiblePageErrors(page)
  return list[0] || null
}

// --- DOM Lifecycle & Popup Helpers ---

/** Re-applies `[data-std-id]` handles using fallback selectors after a framework re-render or reload. */
export async function restampStdControls(page: Page, controls: RestampItem[]): Promise<void> {
  const cssItems = controls.filter(
    (item) => Boolean(item.fallbackSelector) && !item.fallbackSelector.includes(':has-text(')
  )
  const textItems = controls.filter(
    (item) => Boolean(item.fallbackSelector) && item.fallbackSelector.includes(':has-text(')
  )

  if (cssItems.length > 0) {
    await page
      .evaluate((list) => {
        for (const item of list) {
          const node = document.querySelector(item.fallbackSelector)
          if (node) node.setAttribute('data-std-id', item.stdId)
        }
      }, cssItems)
      .catch(() => {})
  }

  // Re-stamp Playwright `:has-text(...)` fallback selectors (e.g., wizard Next/Continue buttons)
  for (const item of textItems) {
    await page
      .locator(item.fallbackSelector)
      .locator('visible=true')
      .first()
      .evaluate((el, stdId) => {
        el.setAttribute('data-std-id', stdId)
      }, item.stdId)
      .catch(() => {})
  }
}

/** Checks that the inspected form remains mounted and visible, re-stamping `[data-std-id]` handles if needed. */
export async function ensureFormAlive(
  page: Page,
  fields: FormField[],
  restampList: RestampItem[]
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

/** Dismisses SweetAlert2, jConfirm, or `[role="alertdialog"]` popups triggered during negative validation tests. */
export async function dismissAlertPopup(page: Page): Promise<void> {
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

// --- Password Field Pairing ---

const OLD_PASSWORD_RE = /\b(?:old|current|existing)\s+password\b/i

const CONFIRM_PASSWORD_RE =
  /\b(?:confirm(?:ation)?|re\s*enter|re\s*type|repeat|verify|again|c\s*pass(?:word)?|c\s*pwd|re\s*pass(?:word)?|pass(?:word)?\s*2|pwd\s*2)\b/i

/** Normalizes camelCase, underscores, and hyphens from a field's label, placeholder, and fallback selector. */
function fieldMetadataText(f: FormField): string {
  const raw = `${f.labelName} ${f.placeholderText || ''} ${f.fallbackSelector}`
  return raw.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')
}

/** Returns true if a password field asks for the user's existing/current password (e.g. change-password forms). */
export function isOldPasswordField(f: FormField): boolean {
  if (f.kind !== 'password') return false
  return OLD_PASSWORD_RE.test(fieldMetadataText(f))
}

/** Returns true if a password field is a confirmation input (Confirm / Re-enter / Retype Password). */
export function isConfirmPasswordField(f: FormField): boolean {
  if (f.kind !== 'password' || isOldPasswordField(f)) return false
  return CONFIRM_PASSWORD_RE.test(fieldMetadataText(f))
}

/** Pairs a primary password input with its companion confirm-password field (or vice versa) in the same form. */
export function findCompanionPasswordField(
  target: FormField,
  passwordFields: FormField[]
): FormField | null {
  if (target.kind !== 'password' || isOldPasswordField(target)) return null
  const activePwdFields = passwordFields.filter((f) => f.kind === 'password' && !isOldPasswordField(f))
  if (activePwdFields.length < 2) return null

  const targetIdx = activePwdFields.findIndex((f) => f.selector === target.selector)
  if (targetIdx === -1) return null

  const others = activePwdFields.filter((f) => f.selector !== target.selector)
  if (isConfirmPasswordField(target)) {
    const prev = targetIdx > 0 ? activePwdFields[targetIdx - 1] : undefined
    if (prev && !isConfirmPasswordField(prev)) return prev
    return others.find((f) => !isConfirmPasswordField(f)) ?? null
  }

  const next = activePwdFields[targetIdx + 1]
  if (next && isConfirmPasswordField(next)) return next
  const explicitConfirm = others.find(isConfirmPasswordField)
  if (explicitConfirm && activePwdFields.length === 2) return explicitConfirm
  // Fallback for two identically labeled password inputs in a signup/reset form
  if (activePwdFields.length === 2) return others[0]
  return null
}

/** Returns a valid baseline password satisfying both a password field and its optional paired companion. */
export function sharedBaselinePassword(
  field: FormField,
  companion: FormField | null,
  identity: ProbeIdentity
): string {
  const fieldPwd = dummyForField(field, identity)
  if (!companion) return fieldPwd
  const companionPwd = dummyForField(companion, identity)
  return companionPwd.length > fieldPwd.length ? companionPwd : fieldPwd
}

// --- Baseline Data Population & Probe Identity Rotation ---

let probeIdentityCounter = 0

const IDENTIFIER_FIELD_RE =
  /\b(user\s*name|username|user\s*id|handle|login|account|slug|nick\s*name|nickname)\b/i

/** Generates a unique synthetic email, username, and phone token so server-side drafts do not bleed across probes. */
export function createProbeIdentity(): ProbeIdentity {
  probeIdentityCounter += 1
  const stamp = Date.now().toString(36).slice(-4)
  const rand = Math.random().toString(36).slice(2, 6)
  const token = `${stamp}${probeIdentityCounter}${rand}`
  const phoneSuffix = String(100000 + ((Date.now() + probeIdentityCounter * 7919) % 899999)).slice(0, 6)
  return {
    token,
    email: `qa.${token}@example.com`,
    username: `qauser${token}`,
    phone: `9876${phoneSuffix}`,
  }
}

/** Returns true if a companion field carries an account/draft identifier (email, phone, username). */
function isRotatableIdentifierField(f: FormField): boolean {
  if (f.kind === 'email' || f.kind === 'phone') return true
  if (f.kind !== 'text') return false
  return IDENTIFIER_FIELD_RE.test(`${f.labelName} ${f.placeholderText || ''} ${f.fallbackSelector}`)
}

/** Generates a realistic, constraint-compliant dummy value tailored to a `FormField`'s kind, limits, and probe identity. */
export function dummyForField(f: FormField, identity?: ProbeIdentity): string {
  const id = identity ?? createProbeIdentity()
  switch (f.kind) {
    case 'email': {
      let email = id.email
      if (f.maxLength && email.length > f.maxLength) {
        const domain = '@ex.co'
        const avail = Math.max(2, f.maxLength - domain.length)
        email = `q${id.token.slice(-Math.max(1, avail - 1))}${domain}`.slice(0, f.maxLength)
      }
      return email
    }
    case 'password': {
      const base = 'QaPass@123'
      return f.minLength && f.minLength > base.length ? `${base}${'1'.repeat(f.minLength - base.length)}` : base
    }
    case 'phone': {
      let val = id.phone
      if (f.minLength && val.length < f.minLength) val = val.padEnd(f.minLength, '5')
      if (f.maxLength && val.length > f.maxLength) val = val.slice(0, f.maxLength)
      return val
    }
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
      let val = id.username
      if (/address/i.test(f.labelName)) val = '123 Demo Test Street'
      else if (/company/i.test(f.labelName)) val = 'Demo QA Corp'
      else if (/\bname\b/i.test(f.labelName) && !/user/i.test(f.labelName)) val = 'QA Test User'
      if (f.minLength && val.length < f.minLength) val = val.padEnd(f.minLength, 'x')
      if (f.maxLength && val.length > f.maxLength) {
        // Keep the trailing unique suffix when clamping synthetic usernames to a short maxlength
        val =
          val === id.username && f.maxLength >= 4
            ? `qa${id.token.slice(-(f.maxLength - 2))}`
            : val.slice(0, f.maxLength)
      }
      return val
    }
  }
}

/** Rotates companion email/username/phone fields to a fresh identity before the next probe attempt. */
export async function rotateCompanionIdentifiers(
  page: Page,
  fields: FormField[],
  excludeSelector?: string
): Promise<ProbeIdentity> {
  const identity = createProbeIdentity()
  for (const f of fields) {
    if (f.selector === excludeSelector) continue
    if (!isRotatableIdentifierField(f)) continue
    await safeFill(page, f.selector, dummyForField(f, identity))
  }
  return identity
}

/** Populates all detected inputs, placeholder selects, and required checkboxes with fresh valid baseline data. */
export async function fillValidBaseline(
  page: Page,
  fields: FormField[],
  selects: SelectControl[],
  checkboxes: CheckboxControl[],
  touchedSelects: Set<string>,
  touchedCheckboxes: Set<string>,
  submitSelector: string,
  identity?: ProbeIdentity
): Promise<BaselineContext> {
  const probeIdentity = identity ?? createProbeIdentity()
  const passwordFields = fields.filter((f) => f.kind === 'password')
  let filledCount = 0
  for (const f of fields) {
    const value =
      f.kind === 'password'
        ? sharedBaselinePassword(f, findCompanionPasswordField(f, passwordFields), probeIdentity)
        : dummyForField(f, probeIdentity)
    if (await safeFill(page, f.selector, value)) {
      filledCount++
    }
  }
  if (fields.length > 0 && filledCount === 0) {
    return {
      submitDisabledAtBaseline: false,
      baselineErrors: [],
      formAlive: false,
      identity: probeIdentity,
    }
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
  return { submitDisabledAtBaseline, baselineErrors, formAlive: true, identity: probeIdentity }
}
