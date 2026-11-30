import type { Page } from 'playwright'

export interface StandardCheckResult {
  ruleId: string
  ruleName: string
  status: 'passed' | 'failed'
  ms: number
  verifiedSummary?: string
  error?: string
}

interface FormField {
  selector: string
  kind: 'email' | 'password' | 'number' | 'text'
  required: boolean
  minLength: number | null
  maxLength: number | null
  hasLabel: boolean
}

export async function readVisiblePageError(page: Page): Promise<string | null> {
  return page
    .evaluate(() => {
      const selectors = [
        '[role="alert"]',
        '[data-sonner-toast]',
        '.Toastify__toast',
        '.swal2-html-container',
        '.swal2-title',
        '.ant-message-notice',
        '.el-message__content',
        '.alert-danger',
        '.alert-error',
        '.invalid-feedback',
        '.error-message',
        '.form-error',
        '.text-danger',
        '[class*="toast"]',
        '[class*="error"]',
        '[class*="danger"]',
        '[class*="rose"]',
        '[class*="red-"]',
      ]
      const seen = new Set<string>()
      const candidates: string[] = []
      for (const sel of selectors) {
        const nodes = Array.from(document.querySelectorAll(sel))
        for (const node of nodes) {
          const el = node as HTMLElement
          const rect = el.getBoundingClientRect()
          const style = window.getComputedStyle(el)
          if (style.display === 'none' || style.visibility === 'hidden' || rect.height === 0) continue
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
          if (txt.length >= 3 && txt.length <= 240 && !seen.has(txt)) {
            seen.add(txt)
            candidates.push(txt)
          }
        }
      }
      return candidates[0] || null
    })
    .catch(() => null)
}

async function detectForm(page: Page): Promise<{
  fields: FormField[]
  submitSelector: string | null
}> {
  return page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll('form')).filter((f) => {
      const style = window.getComputedStyle(f)
      const rect = f.getBoundingClientRect()
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.height > 0
    })
    if (forms.length === 0) return { fields: [], submitSelector: null }

    const targetForm = forms[0]
    const inputs = Array.from(targetForm.querySelectorAll('input, textarea')).filter((el) => {
      const html = el as HTMLInputElement
      const style = window.getComputedStyle(html)
      const rect = html.getBoundingClientRect()
      if (style.display === 'none' || style.visibility === 'hidden' || rect.height === 0) return false
      if (html.disabled || html.readOnly) return false
      const t = (el.getAttribute('type') || 'text').toLowerCase()
      return !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(t)
    })

    const fields: FormField[] = inputs.map((el, idx) => {
      const tag = el.tagName.toLowerCase()
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      const name = el.getAttribute('name') || ''
      const id = el.getAttribute('id') || ''
      const placeholder = el.getAttribute('placeholder') || ''
      const combined = `${name} ${id} ${placeholder}`.toLowerCase()

      let selector = ''
      if (id) selector = `#${CSS.escape(id)}`
      else if (name) selector = `form ${tag}[name="${name.replace(/"/g, '\\"')}"]`
      else selector = `form ${tag}:nth-of-type(${idx + 1})`

      let kind: FormField['kind'] = 'text'
      if (type === 'password') kind = 'password'
      else if (type === 'email' || /email|e-mail/.test(combined)) kind = 'email'
      else if (type === 'number') kind = 'number'

      const minLenAttr = el.getAttribute('minlength')
      const maxLenAttr = el.getAttribute('maxlength')
      const hasLabel = Boolean(
        el.getAttribute('aria-label') ||
          el.getAttribute('aria-labelledby') ||
          placeholder ||
          (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) ||
          el.closest('label')
      )

      return {
        selector,
        kind,
        required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
        minLength: minLenAttr ? Number(minLenAttr) : null,
        maxLength: maxLenAttr ? Number(maxLenAttr) : null,
        hasLabel,
      }
    })

    const submitEl =
      targetForm.querySelector('button[type="submit"], input[type="submit"]') ||
      Array.from(targetForm.querySelectorAll('button')).find((b) =>
        /sign\s*in|log\s*in|sign\s*up|register|submit|save|create/i.test(b.textContent || '')
      )

    let submitSelector: string | null = null
    if (submitEl) {
      const sid = submitEl.getAttribute('id')
      const stype = submitEl.getAttribute('type')
      if (sid) submitSelector = `#${CSS.escape(sid)}`
      else if (stype === 'submit') submitSelector = `form ${submitEl.tagName.toLowerCase()}[type="submit"]`
      else if (submitEl.textContent?.trim()) {
        submitSelector = `form button:has-text("${submitEl.textContent.trim().slice(0, 40)}")`
      }
    }

    return { fields, submitSelector }
  })
}

async function checkSubmissionBlocked(
  page: Page,
  submitSelector: string,
  targetSelector: string,
  startUrl: string
): Promise<{ ok: boolean; reason: string; pageError: string | null }> {
  await page.locator(submitSelector).first().click({ timeout: 3000 }).catch(() => {})
  await page.waitForTimeout(450)

  const [nativeState, pageError] = await Promise.all([
    page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLInputElement | null
      const nativeInvalid = el?.validity ? !el.validity.valid : false
      const nativeMsg = el?.validationMessage || ''
      const ariaInvalid = el?.getAttribute('aria-invalid') === 'true'
      return {
        url: window.location.href,
        nativeInvalid,
        nativeMsg,
        ariaInvalid,
      }
    }, targetSelector),
    readVisiblePageError(page),
  ])

  const normalizePath = (rawUrl: string) => {
    try {
      return new URL(rawUrl).pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
    } catch {
      return rawUrl.split('?')[0].replace(/\/{2,}/g, '/')
    }
  }
  const stayed = normalizePath(nativeState.url) === normalizePath(startUrl)
  if (!stayed) {
    await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
    return {
      ok: false,
      reason: `Form submitted and navigated to ${nativeState.url}`,
      pageError,
    }
  }
  const signal = pageError || nativeState.nativeMsg || (nativeState.ariaInvalid ? 'aria-invalid' : '')
  return {
    ok: Boolean(nativeState.nativeInvalid || nativeState.ariaInvalid || pageError),
    reason: signal || 'No validation error message displayed on the website',
    pageError,
  }
}

export async function runFormStandardChecks(
  page: Page,
  onStep?: (res: StandardCheckResult) => Promise<void> | void
): Promise<StandardCheckResult[]> {
  const { fields, submitSelector } = await detectForm(page)
  if (fields.length === 0 || !submitSelector) return []

  const results: StandardCheckResult[] = []
  const startUrl = page.url()
  const emit = async (r: StandardCheckResult) => {
    results.push(r)
    await onStep?.(r)
  }

  const passwordFields = fields.filter((f) => f.kind === 'password')
  const emailFields = fields.filter((f) => f.kind === 'email')
  const textOrEmail = fields.find((f) => f.kind === 'email' || f.kind === 'text')

  // 1. Password masked check (type="password")
  for (const pf of passwordFields) {
    const t0 = Date.now()
    const inputType = await page
      .locator(pf.selector)
      .first()
      .getAttribute('type')
      .catch(() => null)
    const ok = (inputType || '').toLowerCase() === 'password'
    await emit({
      ruleId: 'STD-PWD-MASK',
      ruleName: 'Password input is masked',
      status: ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      verifiedSummary: ok ? `Verified ${pf.selector} uses type="password"` : undefined,
      error: ok ? undefined : `Expected type="password" on ${pf.selector}, got "${inputType}"`,
    })
  }

  // 2. Empty required fields blocked
  const firstField = fields[0]
  {
    const t0 = Date.now()
    for (const f of fields) {
      await page.locator(f.selector).first().fill('').catch(() => {})
    }
    const res = await checkSubmissionBlocked(page, submitSelector, firstField.selector, startUrl)
    await emit({
      ruleId: 'STD-EMPTY',
      ruleName: 'Empty form submission blocked',
      status: res.ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      verifiedSummary: res.ok ? `Verified empty submit blocked (${res.reason})` : undefined,
      error: res.ok ? undefined : res.reason,
    })
  }

  // 3. Spaces-only input rejected
  if (textOrEmail) {
    const t0 = Date.now()
    await page.locator(textOrEmail.selector).first().fill('   ').catch(() => {})
    const res = await checkSubmissionBlocked(page, submitSelector, textOrEmail.selector, startUrl)
    await emit({
      ruleId: 'STD-SPACES',
      ruleName: 'Whitespace-only input rejected',
      status: res.ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      verifiedSummary: res.ok ? `Verified spaces-only input blocked (${res.reason})` : undefined,
      error: res.ok ? undefined : res.reason,
    })
  }

  // 4. Invalid email format rejected
  for (const ef of emailFields) {
    const t0 = Date.now()
    await page.locator(ef.selector).first().fill('invalid-email').catch(() => {})
    const res = await checkSubmissionBlocked(page, submitSelector, ef.selector, startUrl)
    await emit({
      ruleId: 'STD-EMAIL',
      ruleName: 'Invalid email format rejected',
      status: res.ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      verifiedSummary: res.ok ? `Verified invalid email rejected (${res.reason})` : undefined,
      error: res.ok ? undefined : res.reason,
    })
  }

  // 5. Short password / Min length check
  for (const pf of passwordFields) {
    const t0 = Date.now()
    if (textOrEmail) {
      await page.locator(textOrEmail.selector).first().fill('qa.test@example.com').catch(() => {})
    }
    await page.locator(pf.selector).first().fill('a').catch(() => {})
    const res = await checkSubmissionBlocked(page, submitSelector, pf.selector, startUrl)
    await emit({
      ruleId: 'STD-PWD-MINLEN',
      ruleName: pf.minLength
        ? `Password min length (${pf.minLength}) enforced`
        : 'Short password rejected',
      status: res.ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      verifiedSummary: res.ok ? `Verified short password rejected (${res.reason})` : undefined,
      error: res.ok ? undefined : res.reason,
    })
  }

  // 6. Over-max-length input handled safely (truncated by maxlength or rejected cleanly)
  if (textOrEmail) {
    const t0 = Date.now()
    const maxLim = textOrEmail.maxLength || 255
    const longText = 'a'.repeat(maxLim + 20)
    const loc = page.locator(textOrEmail.selector).first()
    await loc.fill(longText).catch(() => {})
    const actualVal = await loc.inputValue().catch(() => '')
    if (actualVal.length <= maxLim) {
      await emit({
        ruleId: 'STD-MAXLEN',
        ruleName: `Max length (${maxLim}) enforced`,
        status: 'passed',
        ms: Date.now() - t0,
        verifiedSummary: `Verified input capped at ${actualVal.length} chars (max ${maxLim})`,
      })
    } else {
      const res = await checkSubmissionBlocked(page, submitSelector, textOrEmail.selector, startUrl)
      await emit({
        ruleId: 'STD-MAXLEN',
        ruleName: 'Over-max-length input handled',
        status: res.ok ? 'passed' : 'failed',
        ms: Date.now() - t0,
        verifiedSummary: res.ok ? `Verified oversized input rejected (${res.reason})` : undefined,
        error: res.ok ? undefined : res.reason,
      })
    }
  }

  // 7. Wrong credentials rejected (when login/auth form has both username/email & password)
  if (textOrEmail && passwordFields.length > 0) {
    const t0 = Date.now()
    await page.locator(textOrEmail.selector).first().fill('wrong.user@example.com').catch(() => {})
    await page.locator(passwordFields[0].selector).first().fill('WrongPass@999').catch(() => {})
    const res = await checkSubmissionBlocked(page, submitSelector, passwordFields[0].selector, startUrl)
    await emit({
      ruleId: 'STD-WRONG-CREDS',
      ruleName: 'Invalid credentials rejected',
      status: res.ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      verifiedSummary: res.ok ? `Verified invalid credentials blocked (${res.reason})` : undefined,
      error: res.ok ? undefined : res.reason,
    })
  }

  // Reset page cleanly so the main test plan starts with an untouched form
  await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
  return results
}
