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
  hasLabel: boolean
}

async function detectForm(page: Page): Promise<{
  fields: FormField[]
  submitSelector: string | null
}> {
  return page.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input, textarea'))
      .filter((el) => {
        const html = el as HTMLElement
        const style = window.getComputedStyle(html)
        if (style.display === 'none' || style.visibility === 'hidden') return false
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
      else if (name) selector = `${tag}[name="${name.replace(/"/g, '\\"')}"]`
      else selector = `${tag}:nth-of-type(${idx + 1})`

      let kind: FormField['kind'] = 'text'
      if (type === 'password') kind = 'password'
      else if (type === 'email' || /email|e-mail/.test(combined)) kind = 'email'
      else if (type === 'number') kind = 'number'

      const minLenAttr = el.getAttribute('minlength')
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
        hasLabel,
      }
    })

    const submitEl =
      document.querySelector('button[type="submit"], input[type="submit"]') ||
      Array.from(document.querySelectorAll('button')).find((b) =>
        /sign\s*in|log\s*in|sign\s*up|register|submit|save|create/i.test(b.textContent || '')
      )

    let submitSelector: string | null = null
    if (submitEl) {
      const sid = submitEl.getAttribute('id')
      const stype = submitEl.getAttribute('type')
      if (sid) submitSelector = `#${CSS.escape(sid)}`
      else if (stype === 'submit') submitSelector = `${submitEl.tagName.toLowerCase()}[type="submit"]`
      else if (submitEl.textContent?.trim()) {
        submitSelector = `button:has-text("${submitEl.textContent.trim().slice(0, 40)}")`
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
): Promise<{ ok: boolean; reason: string }> {
  await page.locator(submitSelector).first().click({ timeout: 3000 }).catch(() => {})
  await page.waitForTimeout(300)

  const check = await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLInputElement | null
    const nativeInvalid = el?.validity ? !el.validity.valid : false
    const nativeMsg = el?.validationMessage || ''
    const ariaInvalid = el?.getAttribute('aria-invalid') === 'true'
    const errNodes = Array.from(
      document.querySelectorAll(
        '[role="alert"], .error, .invalid-feedback, [class*="error"], [class*="danger"], [class*="rose"], [class*="red-"]'
      )
    )
    const visibleError = errNodes
      .map((n) => (n.textContent || '').trim())
      .find((t) => t.length > 2 && t.length < 220)
    return {
      url: window.location.href,
      nativeInvalid,
      nativeMsg,
      ariaInvalid,
      visibleError: visibleError || null,
    }
  }, targetSelector)

  const stayed = check.url.split('?')[0] === startUrl.split('?')[0]
  if (!stayed) {
    await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
    return { ok: false, reason: `Form submitted and navigated to ${check.url}` }
  }
  const signal = check.visibleError || check.nativeMsg || (check.ariaInvalid ? 'aria-invalid' : '')
  return {
    ok: Boolean(check.nativeInvalid || check.ariaInvalid || check.visibleError),
    reason: signal || 'No validation error message displayed',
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

  // 5. Password min length (when DOM minlength is defined)
  for (const pf of passwordFields) {
    if (pf.minLength && pf.minLength > 1) {
      const t0 = Date.now()
      if (textOrEmail) {
        await page.locator(textOrEmail.selector).first().fill('qa.test@example.com').catch(() => {})
      }
      await page.locator(pf.selector).first().fill('a').catch(() => {})
      const res = await checkSubmissionBlocked(page, submitSelector, pf.selector, startUrl)
      await emit({
        ruleId: 'STD-PWD-MINLEN',
        ruleName: `Password min length (${pf.minLength}) enforced`,
        status: res.ok ? 'passed' : 'failed',
        ms: Date.now() - t0,
        verifiedSummary: res.ok ? `Verified short password rejected (${res.reason})` : undefined,
        error: res.ok ? undefined : res.reason,
      })
    }
  }

  // Reset page cleanly so the main test plan starts with an untouched form
  await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
  return results
}
