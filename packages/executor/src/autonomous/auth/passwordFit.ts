// Fits synthetic registration passwords to the tightest visible password input maxLength.
// Main entry points: resolveEffectivePasswordMaxLength, fitSyntheticPasswordToMaxLength, syncPairedPasswordInputsOnPage.
import type { Page } from 'playwright'
import { EXPLICIT_MODAL_SELECTOR, type Observation } from '../observe'
import { isPasswordInputElement } from './detectors'

// --- Constants ---

export const DEFAULT_DUMMY_REG_PASSWORD = 'QaPass123!'
export const MIN_SYNTHETIC_PASSWORD_LEN = 6

const DEFAULT_STRONG_PASSWORD_LEN = 14
const MAX_SENSIBLE_HTML_MAXLENGTH = 100_000

// Every prefix of length >= 6 preserves uppercase, lowercase, digit, and symbol complexity
const SYNTHETIC_PASSWORD_SEEDS = [
  'Qa8x!kM2p9#vR4',
  'Qr7v#nL4wZ2!bK',
  'Qp9m!cT3xW6@dN',
] as const

const FALLBACK_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const FALLBACK_LOWER = 'abcdefghjkmnpqrstuvwxyz'
const FALLBACK_DIGITS = '23456789'

const COMPLIANT_HYPHEN_UNDERSCORE_SEEDS = [
  'QaTest_8492-Az',
  'Qp8m_3947-WxKa',
  'Qr6v_7251-NzBt',
] as const

const COMPLIANT_ALNUM_ONLY_SEEDS = ['QaTest8492AzKp', 'Qp8m3947WxKaZr'] as const

const PASSWORD_CHAR_RESTRICTION_RE =
  /(?:only\s+[^.!?\n]*(?:hyphen|underscore|alphanumeric|letters?\s+and\s+numbers?|alpha[- ]?numeric)|(?:special\s+char(?:acter)?s?|symbols?)\s+(?:are\s+|is\s+)?(?:not\s+allowed|prohibited|forbidden|disallowed)|(?:no|without|cannot\s+contain|must\s+not\s+contain)\s+special\s+char(?:acter)?s?|space\s+not\s+allowed)/i

const NON_PWD_ERROR_PREFIX_RE =
  /^(?:user\s*name|username|company|business|address|postal|zip|phone|mobile|e-?mail)\s*:/i

// --- Helpers ---

// Normalizes an HTML maxLength value into a positive finite integer, ignoring browser defaults.
function normalizeMaxLength(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  const rounded = Math.floor(raw)
  if (rounded <= 0 || rounded >= MAX_SENSIBLE_HTML_MAXLENGTH) return null
  return rounded
}

// Returns the smaller positive limit when comparing two optional maxLength bounds.
function pickTighterMaxLength(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.min(a, b)
}

// Builds a random complexity-preserving password when all deterministic seeds match excludePassword.
function buildRandomComplexPassword(length: number): string {
  const chars = [
    FALLBACK_UPPER[Math.floor(Math.random() * FALLBACK_UPPER.length)],
    FALLBACK_LOWER[Math.floor(Math.random() * FALLBACK_LOWER.length)],
    FALLBACK_DIGITS[Math.floor(Math.random() * FALLBACK_DIGITS.length)],
    '!',
  ]
  const pool = `${FALLBACK_UPPER}${FALLBACK_LOWER}${FALLBACK_DIGITS}`
  while (chars.length < length) {
    chars.push(pool[Math.floor(Math.random() * pool.length)])
  }
  return chars.join('')
}

// --- MaxLength Inspection ---

/** Computes the smallest positive `maxLength` across visible enabled password inputs in an observation. */
export function getEffectivePasswordMaxLength(obs?: Observation | null): number | null {
  if (!obs) return null
  const dialogPwds =
    obs.dialogs.length > 0
      ? obs.elements.filter(
          (e) => e.inDialog && e.state?.enabled !== false && isPasswordInputElement(e)
        )
      : []
  const candidates =
    dialogPwds.length > 0
      ? dialogPwds
      : obs.elements.filter((e) => e.state?.enabled !== false && isPasswordInputElement(e))

  let minMaxLen: number | null = null
  for (const el of candidates) {
    const ml = normalizeMaxLength(el.constraints?.maxLength)
    minMaxLen = pickTighterMaxLength(minMaxLen, ml)
  }
  return minMaxLen
}

/** Reads the smallest positive `maxLength` across visible enabled password inputs in the live DOM. */
export async function readEffectivePasswordMaxLengthFromDom(page?: Page): Promise<number | null> {
  if (!page || page.isClosed()) return null
  return page
    .evaluate(
      ({ modalSel, maxLimit }) => {
        const isVis = (el: Element): boolean => {
          const s = window.getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
            return false
          }
          const r = el.getBoundingClientRect()
          return r.width > 1 && r.height > 1
        }
        const isPwdInput = (el: HTMLInputElement): boolean => {
          const t = (el.type || '').toLowerCase()
          if (t === 'password') return true
          if (t !== 'text') return false
          // Match password inputs temporarily toggled to type="text" via show-password icons
          const meta = [
            el.name || '',
            el.id || '',
            el.placeholder || '',
            el.getAttribute('aria-label') || '',
            el.getAttribute('autocomplete') || '',
          ].join(' ')
          return /password|passcode|(?:^|[\s_-])pwd(?:$|[\s_-])/i.test(meta)
        }
        const collectPwds = (root: ParentNode): HTMLInputElement[] =>
          Array.from(root.querySelectorAll('input')).filter(
            (el): el is HTMLInputElement =>
              el instanceof HTMLInputElement && isVis(el) && !el.disabled && !el.readOnly && isPwdInput(el)
          )

        const activeDialogs = Array.from(document.querySelectorAll(modalSel)).filter(isVis)
        const dialogPwds =
          activeDialogs.length > 0 ? collectPwds(activeDialogs[activeDialogs.length - 1]) : []
        const targets = dialogPwds.length > 0 ? dialogPwds : collectPwds(document)

        let minLen: number | null = null
        for (const inp of targets) {
          const propLen = inp.maxLength
          const attrLen = Number.parseInt(inp.getAttribute('maxlength') || '', 10)
          const eff =
            typeof propLen === 'number' && Number.isFinite(propLen) && propLen > 0 && propLen < maxLimit
              ? Math.floor(propLen)
              : Number.isFinite(attrLen) && attrLen > 0 && attrLen < maxLimit
                ? attrLen
                : null
          if (eff !== null && (minLen === null || eff < minLen)) {
            minLen = eff
          }
        }
        return minLen
      },
      { modalSel: EXPLICIT_MODAL_SELECTOR, maxLimit: MAX_SENSIBLE_HTML_MAXLENGTH }
    )
    .catch(() => null)
}

/** Combines observation and live DOM password `maxLength` bounds to find the tightest effective limit. */
export async function resolveEffectivePasswordMaxLength(
  obs?: Observation | null,
  page?: Page
): Promise<number | null> {
  const obsMaxLen = getEffectivePasswordMaxLength(obs)
  const domMaxLen = await readEffectivePasswordMaxLengthFromDom(page)
  return pickTighterMaxLength(obsMaxLen, domMaxLen)
}

// --- Password Generation & Sync ---

/** Generates a complexity-preserving synthetic registration password fitted to `effectiveMaxLen`. */
export function buildSyntheticRegistrationPassword(
  effectiveMaxLen?: number | null,
  excludePassword?: string
): string {
  const boundedLen =
    typeof effectiveMaxLen === 'number' &&
    Number.isFinite(effectiveMaxLen) &&
    effectiveMaxLen >= MIN_SYNTHETIC_PASSWORD_LEN
      ? Math.min(DEFAULT_STRONG_PASSWORD_LEN, Math.floor(effectiveMaxLen))
      : DEFAULT_STRONG_PASSWORD_LEN

  for (const seed of SYNTHETIC_PASSWORD_SEEDS) {
    const candidate = seed.slice(0, boundedLen)
    if (candidate !== excludePassword) return candidate
  }
  return buildRandomComplexPassword(boundedLen)
}

/** Derives a compliant `[A-Za-z0-9_-]` password when `errorText` rejects special symbols, or `null` otherwise. */
export function deriveCompliantPassword(currentPassword: string, errorText: string): string | null {
  const cleanErr = String(errorText || '').replace(/\s+/g, ' ').trim()
  if (!cleanErr || !PASSWORD_CHAR_RESTRICTION_RE.test(cleanErr)) return null
  if (NON_PWD_ERROR_PREFIX_RE.test(cleanErr) && !/\b(?:passwords?|passcodes?|pwd)\b/i.test(cleanErr)) {
    return null
  }
  const requiresAlnumOnly =
    /(?:only\s+[^.!?\n]*(?:alphanumeric|letters?\s+and\s+numbers?)|alphanumeric\s+only)/i.test(
      cleanErr
    ) && !/hyphen|underscore/i.test(cleanErr)
  const pool = requiresAlnumOnly ? COMPLIANT_ALNUM_ONLY_SEEDS : COMPLIANT_HYPHEN_UNDERSCORE_SEEDS
  return pool.find((cand) => cand !== currentPassword) ?? pool[0]
}

/** Regenerates a synthetic password when it exceeds `effectiveMaxLen` (>= 6) while preserving complexity. */
export function fitSyntheticPasswordToMaxLength(
  currentPassword: string,
  effectiveMaxLen: number | null
): string {
  const base = currentPassword || DEFAULT_DUMMY_REG_PASSWORD
  if (effectiveMaxLen === null || effectiveMaxLen < MIN_SYNTHETIC_PASSWORD_LEN) {
    return base
  }
  if (base.length <= effectiveMaxLen) {
    return base
  }
  return buildSyntheticRegistrationPassword(effectiveMaxLen, base)
}

/** Updates any already-filled visible password input holding `previousPassword` (or its truncated prefix) to `fittedPassword`. */
export async function syncPairedPasswordInputsOnPage(
  page: Page | undefined,
  previousPassword: string,
  fittedPassword: string
): Promise<void> {
  if (!page || page.isClosed() || !previousPassword || previousPassword === fittedPassword) return
  await page
    .evaluate(
      ({ prevVal, nextVal, minLen }) => {
        const isVis = (el: Element): boolean => {
          const s = window.getComputedStyle(el)
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
            return false
          }
          const r = el.getBoundingClientRect()
          return r.width > 1 && r.height > 1
        }
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        const pwds = Array.from(document.querySelectorAll('input[type="password"]')).filter(
          (el): el is HTMLInputElement =>
            el instanceof HTMLInputElement && isVis(el) && !el.disabled && !el.readOnly
        )
        for (const inp of pwds) {
          // Only rewrite fields holding the exact over-length synthetic value or its maxlength-truncated prefix
          const matchesPrev =
            inp.value === prevVal ||
            (inp.value.length >= minLen &&
              inp.value.length < prevVal.length &&
              prevVal.startsWith(inp.value))
          if (!matchesPrev) continue
          if (setter) setter.call(inp, nextVal)
          else inp.value = nextVal
          inp.dispatchEvent(new Event('input', { bubbles: true }))
          inp.dispatchEvent(new Event('change', { bubbles: true }))
        }
      },
      { prevVal: previousPassword, nextVal: fittedPassword, minLen: MIN_SYNTHETIC_PASSWORD_LEN }
    )
    .catch(() => {})
}
