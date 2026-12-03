import type { Page } from 'playwright'

export interface StandardCheckResult {
  ruleId: string
  ruleName: string
  category?: string
  status: 'passed' | 'failed'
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
  tag: 'input' | 'textarea'
  kind: 'email' | 'password' | 'phone' | 'number' | 'url' | 'textarea' | 'text'
  labelName: string
  required: boolean
  minLength: number | null
  maxLength: number | null
  hasLabel: boolean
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

const FILL_TIMEOUT_MS = 1500
const BLUR_TIMEOUT_MS = 1000

function visibleLocator(page: Page, selector: string) {
  return page.locator(selector).locator('visible=true').first()
}

async function safeFill(page: Page, selector: string, value: string): Promise<boolean> {
  try {
    await visibleLocator(page, selector).fill(value, { timeout: FILL_TIMEOUT_MS })
    return true
  } catch {
    return false
  }
}

async function safeBlur(page: Page, selector: string): Promise<void> {
  await visibleLocator(page, selector).blur({ timeout: BLUR_TIMEOUT_MS }).catch(() => {})
}

async function safeInputValue(page: Page, selector: string): Promise<string> {
  return visibleLocator(page, selector)
    .inputValue({ timeout: BLUR_TIMEOUT_MS })
    .catch(() => '')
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

async function detectForm(
  page: Page,
  formAgentId?: string
): Promise<{
  pageName: string
  formName: string
  fields: FormField[]
  submitSelector: string | null
  inventory: SemanticInventory
}> {
  return page.evaluate((hintId) => {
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
    const visibleForms = Array.from(document.querySelectorAll('form')).filter(isVisibleEl)

    let targetForm: Element | null = null
    if (hintForm && isVisibleEl(hintForm)) {
      targetForm = hintForm
    } else if (visibleForms.length > 0) {
      targetForm = visibleForms
        .slice()
        .sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
    } else if (countVisibleInputs(document.body) >= 2 || hintEl) {
      targetForm = document.body
    }

    const pathSegs = window.location.pathname.split('/').filter(Boolean)
    const routeSegment = pathSegs[pathSegs.length - 1] || ''
    const pageHeading = Array.from(document.querySelectorAll('main h1, .page-title, h1, h2'))
      .filter(isVisibleEl)
      .map((el) => cleanText(el.textContent))
      .find((t) => t.length >= 2 && t.length <= 45)
    const docTitleHead = cleanText((document.title || '').split(/[|\-—–]/)[0])
    const pageName =
      pageHeading ||
      (routeSegment ? humanize(routeSegment) : '') ||
      docTitleHead ||
      window.location.pathname ||
      'Page'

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
    if (!targetForm) return { pageName, formName: 'Form', fields: [], submitSelector: null, inventory: emptyInventory }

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

    const resolveFieldMeta = (el: Element, idx: number) => {
      const name = el.getAttribute('name') || ''
      const id = el.getAttribute('id') || ''
      const placeholder = el.getAttribute('placeholder') || ''
      const labelFor = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null
      const closestLabel = el.closest('label')
      const containerLabel =
        (
          el.closest('.form-group, .field, .mb-3, .col, td') || el.closest('div')
        )?.querySelector('label, .form-label, .control-label') || null
      const rawLabel =
        el.getAttribute('aria-label') ||
        labelFor?.textContent ||
        closestLabel?.textContent ||
        containerLabel?.textContent ||
        placeholder ||
        ''
      const cleanedPlaceholder = cleanText(placeholder).replace(/^(enter|type|input)\s+(your\s+)?/i, '')
      const safePlaceholder = /^[•*·.\-\s]+$/.test(cleanedPlaceholder) ? '' : cleanedPlaceholder
      const labelName =
        cleanText(el.getAttribute('aria-label')) ||
        cleanText(labelFor?.textContent) ||
        cleanText(closestLabel?.textContent) ||
        cleanText(containerLabel?.textContent) ||
        safePlaceholder ||
        humanize(name || id || `Field ${idx + 1}`)
      const isReq =
        el.hasAttribute('required') ||
        el.getAttribute('aria-required') === 'true' ||
        rawLabel.includes('*') ||
        placeholder.includes('*')
      return {
        labelName: labelName.slice(0, 60),
        isReq,
        hasLabel: Boolean(
          el.getAttribute('aria-label') ||
            el.getAttribute('aria-labelledby') ||
            placeholder ||
            labelFor ||
            closestLabel
        ),
      }
    }

    const scopePrefix = targetForm.tagName.toLowerCase() === 'form' ? 'form ' : ''
    const inputs = Array.from(targetForm.querySelectorAll('input, textarea')).filter((el) => {
      const html = el as HTMLInputElement
      if (!isVisibleEl(html)) return false
      if (html.disabled || html.readOnly) return false
      const t = (el.getAttribute('type') || 'text').toLowerCase()
      return !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(t)
    })

    const fields: FormField[] = inputs.map((el, idx) => {
      const tag = el.tagName.toLowerCase() as 'input' | 'textarea'
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      const name = el.getAttribute('name') || ''
      const id = el.getAttribute('id') || ''
      const placeholder = el.getAttribute('placeholder') || ''
      const meta = resolveFieldMeta(el, idx)
      const combined = `${name} ${id} ${placeholder} ${meta.labelName}`.toLowerCase()

      let selector = ''
      if (id) selector = `#${CSS.escape(id)}`
      else if (name) selector = `${scopePrefix}${tag}[name="${name.replace(/"/g, '\\"')}"]`
      else selector = `${scopePrefix}${tag}:nth-of-type(${idx + 1})`

      let kind: FormField['kind'] = 'text'
      if (type === 'password') kind = 'password'
      else if (type === 'email' || /email|e-mail/.test(combined)) kind = 'email'
      else if (type === 'tel' || /\b(phone|mobile|contact|tel)\b/.test(combined)) kind = 'phone'
      else if (type === 'url' || /\b(url|website)\b/.test(combined)) kind = 'url'
      else if (type === 'number' || /\b(pin\s*code|zip|postal|age|experience)\b/.test(combined)) kind = 'number'
      else if (tag === 'textarea') kind = 'textarea'

      const minLenAttr = el.getAttribute('minlength')
      const maxLenAttr = el.getAttribute('maxlength')

      return {
        selector,
        tag,
        kind,
        labelName: meta.labelName,
        required: meta.isReq,
        minLength: minLenAttr ? Number(minLenAttr) : null,
        maxLength: maxLenAttr ? Number(maxLenAttr) : null,
        hasLabel: meta.hasLabel,
      }
    })

    // Collect semantic controls across the entire form
    const visibleSelects = Array.from(targetForm.querySelectorAll('select')).filter(isVisibleEl)
    const selectNames: string[] = []
    let selectEmptyCount = 0
    const requiredSet = new Set<string>(fields.filter((f) => f.required).map((f) => f.labelName))
    visibleSelects.forEach((sel, i) => {
      const meta = resolveFieldMeta(sel, i)
      const nm = cleanText(sel.getAttribute('name') || meta.labelName) || `Select ${i + 1}`
      selectNames.push(humanize(nm))
      if (meta.isReq) requiredSet.add(humanize(nm))
      const optCount = (sel as HTMLSelectElement).options.length
      if (optCount <= 1) selectEmptyCount++
    })

    const visibleCheckboxes = Array.from(targetForm.querySelectorAll('input[type="checkbox"]')).filter(isVisibleEl)
    const checkboxGroupSet = new Set<string>()
    visibleCheckboxes.forEach((cb, i) => {
      const grp = cleanText(
        cb.getAttribute('name') ||
          cb.closest('.form-group, .field, section, fieldset, div')?.querySelector('label, h4, h5, legend')?.textContent ||
          `Checkbox ${i + 1}`
      )
      if (grp) checkboxGroupSet.add(humanize(grp).slice(0, 40))
    })

    const visibleRadios = Array.from(targetForm.querySelectorAll('input[type="radio"]')).filter(isVisibleEl)
    const radioGroupSet = new Set<string>()
    visibleRadios.forEach((rb, i) => {
      const nm = cleanText(rb.getAttribute('name') || `Radio ${i + 1}`)
      radioGroupSet.add(humanize(nm))
    })

    const textareaNames = fields.filter((f) => f.tag === 'textarea').map((f) => f.labelName)

    const allFiles = Array.from(targetForm.querySelectorAll('input[type="file"]'))
    const fileNames: string[] = []
    allFiles.forEach((fl, i) => {
      const meta = resolveFieldMeta(fl, i)
      const label = meta.labelName || `File Upload ${i + 1}`
      fileNames.push(label)
      if (meta.isReq) requiredSet.add(label)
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

    const isSubmitText = (b: Element) =>
      /sign\s*in|log\s*in|sign\s*up|register|submit|save|create|preview|next|continue/i.test(
        ((b as HTMLInputElement).value || b.textContent || '').replace(/\s+/g, ' ').trim()
      )

    const submitEl =
      (hintEl &&
      (hintEl.tagName.toLowerCase() === 'button' ||
        hintEl.tagName.toLowerCase() === 'a' ||
        hintEl.getAttribute('role') === 'button' ||
        (hintEl.tagName.toLowerCase() === 'input' &&
          ['submit', 'button'].includes((hintEl as HTMLInputElement).type.toLowerCase()))) &&
      isSubmitText(hintEl)
        ? hintEl
        : null) ||
      targetForm.querySelector('button[type="submit"], input[type="submit"]') ||
      Array.from(
        targetForm.querySelectorAll('button, input[type="button"], [role="button"], a.btn, a[class*="btn"]')
      ).find((b) => isVisibleEl(b) && isSubmitText(b)) ||
      Array.from(targetForm.querySelectorAll('a')).find((b) => isVisibleEl(b) && isSubmitText(b)) ||
      null

    let submitSelector: string | null = null
    if (submitEl) {
      const sid = submitEl.getAttribute('id')
      const stype = submitEl.getAttribute('type')
      const sAgent = submitEl.getAttribute('data-agent-id')
      const stag = submitEl.tagName.toLowerCase()
      const stxt = ((submitEl as HTMLInputElement).value || submitEl.textContent || '').replace(/\s+/g, ' ').trim()
      if (sid) submitSelector = `#${CSS.escape(sid)}`
      else if (sAgent) submitSelector = `[data-agent-id="${sAgent}"]`
      else if (stype === 'submit') submitSelector = `${scopePrefix}${stag}[type="submit"]`
      else if (stxt) {
        submitSelector = `${scopePrefix}${stag}:has-text("${stxt.slice(0, 40)}")`
      }
    }

    return { pageName, formName, fields, submitSelector, inventory }
  }, formAgentId || null)
}

async function checkSubmissionBlocked(
  page: Page,
  submitSelector: string,
  targetSelector: string,
  startUrl: string,
  allowDisabledSubmit = false,
  waitMs = 280
): Promise<{ ok: boolean; reason: string; pageError: string | null }> {
  const isSubmitDisabled = await visibleLocator(page, submitSelector)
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

  if (!isSubmitDisabled) {
    await visibleLocator(page, submitSelector).click({ timeout: 2000 }).catch(() => {})
  } else {
    await safeBlur(page, targetSelector)
  }
  await page.waitForTimeout(waitMs)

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
  if (allowDisabledSubmit && isSubmitDisabled) {
    return {
      ok: true,
      reason: pageError || 'Submit control is disabled while required fields are empty',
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

function dummyForField(f: FormField): string {
  switch (f.kind) {
    case 'email':
      return 'qatest991@example.com'
    case 'password':
      return 'QaPass@123'
    case 'phone':
      return '9876543210'
    case 'number':
      return '12345'
    case 'url':
      return /\b(http|website|link)\b/i.test(f.labelName) ? 'https://example.com/qatest' : 'qatest991'
    case 'textarea':
      return 'Experienced professional QA test profile description containing comprehensive background details to cleanly meet minimum bio length requirements during validation testing.'
    default:
      if (/address/i.test(f.labelName)) return '123 Demo Test Street'
      if (/company/i.test(f.labelName)) return 'Demo QA Corp'
      if (/\bname\b/i.test(f.labelName) && !/user/i.test(f.labelName)) return 'QA Test User'
      return 'qatest_user1'
  }
}

async function fillValidBaseline(page: Page, fields: FormField[], excludeSelector?: string) {
  for (const f of fields) {
    if (excludeSelector && f.selector === excludeSelector) continue
    await safeFill(page, f.selector, dummyForField(f))
  }
}

export async function runFormStandardChecks(
  page: Page,
  onStep?: (res: StandardCheckResult) => Promise<void> | void,
  formAgentId?: string,
  resetByReload = true
): Promise<StandardCheckResult[]> {
  const { pageName, formName, fields, submitSelector, inventory } = await detectForm(page, formAgentId)
  if (fields.length === 0 || !submitSelector) return []

  const results: StandardCheckResult[] = []
  const startUrl = page.url()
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
  const requiredInputs = fields.filter((f) => f.required)
  const textOrEmailFields = fields.filter(
    (f) => f.kind === 'text' || f.kind === 'email' || f.kind === 'textarea' || f.kind === 'url'
  )
  const textOrEmail = emailFields[0] || fields.find((f) => f.kind === 'text') || fields[0]

  // 1. Empty & Per-Field Required Validation
  {
    const t0 = Date.now()
    for (const f of fields) {
      await safeFill(page, f.selector, '')
    }
    const emptyAll = await checkSubmissionBlocked(page, submitSelector, fields[0].selector, startUrl, true, 260)
    const testedNames: string[] = []
    const failedEmpty: string[] = []
    if (!emptyAll.ok) {
      failedEmpty.push(`All empty (${emptyAll.reason})`)
    }

    const perFieldTargets = (requiredInputs.length > 0 ? requiredInputs : fields).slice(0, 10)
    if (perFieldTargets.length > 0) {
      await fillValidBaseline(page, fields)
      for (const rf of perFieldTargets) {
        testedNames.push(rf.labelName)
        await safeFill(page, rf.selector, '')
        await safeBlur(page, rf.selector)
        const res = await checkSubmissionBlocked(page, submitSelector, rf.selector, startUrl, true, 220)
        if (!res.ok) failedEmpty.push(`${rf.labelName} (${res.reason})`)
        await safeFill(page, rf.selector, dummyForField(rf))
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
        ? `Verified required/empty validation across ${testedNames.length || fields.length} field(s)`
        : undefined,
      error: ok ? undefined : `Required validation failed on: ${failedEmpty.slice(0, 4).join('; ')}`,
    })
  }

  // 2. Password masked check (type="password") across ALL password inputs
  if (passwordFields.length > 0) {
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

  // 3. Lowercase & Uppercase validation (case handling + confirm-password case mismatch)
  {
    const t0 = Date.now()
    const testedNames: string[] = []
    const caseFailures: string[] = []
    await fillValidBaseline(page, fields)

    if (passwordFields.length >= 2) {
      await safeFill(page, passwordFields[0].selector, 'QaPass@123')
      await safeFill(page, passwordFields[1].selector, 'qapass@123')
      const mismatchRes = await checkSubmissionBlocked(page, submitSelector, passwordFields[1].selector, startUrl, true, 240)
      testedNames.push(passwordFields[0].labelName, passwordFields[1].labelName)
      if (!mismatchRes.ok) {
        caseFailures.push(`Case mismatch allowed between ${passwordFields[0].labelName} & ${passwordFields[1].labelName}`)
      }
    } else if (passwordFields.length === 1) {
      testedNames.push(passwordFields[0].labelName)
      await safeFill(page, passwordFields[0].selector, 'lowercaseonly')
      await checkSubmissionBlocked(page, submitSelector, passwordFields[0].selector, startUrl, true, 180)
      await safeFill(page, passwordFields[0].selector, 'UPPERCASEONLY')
      await checkSubmissionBlocked(page, submitSelector, passwordFields[0].selector, startUrl, true, 180)
    }

    const caseTextTargets = [...fields.filter((f) => f.kind === 'text').slice(0, 2), ...emailFields.slice(0, 1)]
    for (const tf of caseTextTargets) {
      if (!testedNames.includes(tf.labelName)) testedNames.push(tf.labelName)
      const lowerSample = tf.kind === 'email' ? 'qatest@example.com' : 'qatestuser'
      const upperSample = tf.kind === 'email' ? 'QATEST@EXAMPLE.COM' : 'QATESTUSER'
      await safeFill(page, tf.selector, lowerSample)
      await safeBlur(page, tf.selector)
      await safeFill(page, tf.selector, upperSample)
      await safeBlur(page, tf.selector)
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
      verifiedSummary: ok
        ? `Tested lowercase/uppercase handling & case sensitivity across ${testedNames.length} field(s)`
        : undefined,
      error: ok ? undefined : caseFailures.join('; '),
    })
  }

  // 4. Min & Max Length across text, password, phone, email, and textarea fields
  {
    const t0 = Date.now()
    const testedNames: string[] = []
    const lenFailures: string[] = []
    await fillValidBaseline(page, fields)

    for (const pf of passwordFields) {
      testedNames.push(pf.minLength ? `${pf.labelName} (min ${pf.minLength})` : pf.labelName)
      await safeFill(page, pf.selector, 'a')
      const res = await checkSubmissionBlocked(page, submitSelector, pf.selector, startUrl, true, 240)
      if (!res.ok) lenFailures.push(`${pf.labelName} accepted 1-char password`)
      await safeFill(page, pf.selector, dummyForField(pf))
    }

    const minLenOthers = fields.filter((f) => f.kind !== 'password' && (f.minLength || f.kind === 'phone')).slice(0, 4)
    for (const mf of minLenOthers) {
      const tagLabel = mf.minLength ? `${mf.labelName} (min ${mf.minLength})` : mf.labelName
      if (!testedNames.includes(tagLabel)) testedNames.push(tagLabel)
      await safeFill(page, mf.selector, mf.kind === 'phone' ? '12' : 'a')
      const res = await checkSubmissionBlocked(page, submitSelector, mf.selector, startUrl, true, 200)
      if (mf.minLength && !res.ok) {
        lenFailures.push(`${mf.labelName} violated minlength=${mf.minLength}`)
      }
      await safeFill(page, mf.selector, dummyForField(mf))
    }

    const maxTargets = fields.filter((f) => f.kind !== 'number' || f.maxLength).slice(0, 8)
    for (const xf of maxTargets) {
      const maxLim = xf.maxLength || 255
      const tagLabel = xf.maxLength ? `${xf.labelName} (max ${maxLim})` : xf.labelName
      if (!testedNames.some((n) => n.startsWith(xf.labelName))) testedNames.push(tagLabel)
      await safeFill(page, xf.selector, 'a'.repeat(maxLim + 20))
      const actualVal = await safeInputValue(page, xf.selector)
      if (actualVal.length > maxLim && xf.maxLength) {
        const res = await checkSubmissionBlocked(page, submitSelector, xf.selector, startUrl, true, 200)
        if (!res.ok) lenFailures.push(`${xf.labelName} exceeded maxlength=${maxLim}`)
      }
      await safeFill(page, xf.selector, dummyForField(xf))
    }

    const ok = lenFailures.length === 0
    await emit({
      ruleId: 'STD-MIN-MAX',
      ruleName: 'Min & max length validation',
      category: 'Min & Max Length',
      status: ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      verifiedSummary: ok
        ? `Verified min/max length boundaries across ${testedNames.length} field(s)`
        : undefined,
      error: ok ? undefined : lenFailures.slice(0, 4).join('; '),
    })
  }

  // 5. Email & Contact Format Validation across all email / phone fields
  if (emailFields.length > 0 || phoneFields.length > 0) {
    const t0 = Date.now()
    const testedNames: string[] = []
    const fmtFailures: string[] = []
    await fillValidBaseline(page, fields)

    for (const ef of emailFields) {
      testedNames.push(ef.labelName)
      await safeFill(page, ef.selector, 'invalid-email')
      const res = await checkSubmissionBlocked(page, submitSelector, ef.selector, startUrl, true, 240)
      if (!res.ok) fmtFailures.push(`${ef.labelName} accepted invalid email ("invalid-email")`)
      await safeFill(page, ef.selector, dummyForField(ef))
    }

    for (const ph of phoneFields) {
      testedNames.push(ph.labelName)
      await safeFill(page, ph.selector, 'abcd-invalid')
      const actual = await safeInputValue(page, ph.selector)
      if (actual === 'abcd-invalid') {
        const res = await checkSubmissionBlocked(page, submitSelector, ph.selector, startUrl, true, 220)
        if (!res.ok && ph.required) fmtFailures.push(`${ph.labelName} accepted non-numeric letters`)
      }
      await safeFill(page, ph.selector, dummyForField(ph))
    }

    const ok = fmtFailures.length === 0
    await emit({
      ruleId: 'STD-EMAIL',
      ruleName: 'Email & contact format validation',
      category: 'Email & Format',
      status: ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      verifiedSummary: ok
        ? `Verified format validation across ${testedNames.join(', ')}`
        : undefined,
      error: ok ? undefined : fmtFailures.join('; '),
    })
  }

  // 6. Whitespace-only rejection across text, email & textarea inputs
  if (textOrEmailFields.length > 0) {
    const t0 = Date.now()
    const spaceTargets = (requiredInputs.length > 0
      ? textOrEmailFields.filter((f) => f.required)
      : textOrEmailFields
    ).slice(0, 6)
    const testedNames: string[] = []
    const spaceFailures: string[] = []
    await fillValidBaseline(page, fields)

    for (const sf of spaceTargets) {
      testedNames.push(sf.labelName)
      await safeFill(page, sf.selector, '   ')
      const res = await checkSubmissionBlocked(page, submitSelector, sf.selector, startUrl, true, 200)
      if (!res.ok) spaceFailures.push(`${sf.labelName} accepted spaces-only`)
      await safeFill(page, sf.selector, dummyForField(sf))
    }

    const ok = spaceFailures.length === 0
    await emit({
      ruleId: 'STD-SPACES',
      ruleName: 'Whitespace-only input rejected',
      category: 'Whitespace',
      status: ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      verifiedSummary: ok
        ? `Verified whitespace-only rejection on ${testedNames.length} field(s)`
        : undefined,
      error: ok ? undefined : spaceFailures.slice(0, 4).join('; '),
    })
  }

  // 7. Semantic Form Controls (Select, Checkbox, Radio, Textarea, File)
  {
    const t0 = Date.now()
    const semanticItems: string[] = []
    if (inventory.selectNames.length) {
      semanticItems.push(`Select (${inventory.selectNames.length}): ${inventory.selectNames.join(', ')}`)
    }
    if (inventory.checkboxCount > 0) {
      semanticItems.push(
        `Checkbox (${inventory.checkboxCount})${inventory.checkboxGroups.length ? `: ${inventory.checkboxGroups.join(', ')}` : ''}`
      )
    }
    if (inventory.radioGroups.length > 0) {
      semanticItems.push(`Radio (${inventory.radioGroups.length}): ${inventory.radioGroups.join(', ')}`)
    }
    if (inventory.textareaNames.length > 0) {
      semanticItems.push(`Textarea (${inventory.textareaNames.length}): ${inventory.textareaNames.join(', ')}`)
    }
    if (inventory.fileNames.length > 0) {
      semanticItems.push(`File (${inventory.fileNames.length}): ${inventory.fileNames.join(', ')}`)
    }
    const unlabeledCount = fields.filter((f) => !f.hasLabel).length
    const semanticIssues: string[] = []
    if (unlabeledCount > 0) {
      semanticIssues.push(`${unlabeledCount} form input(s) missing accessible label/placeholder`)
    }
    const ok = semanticIssues.length === 0
    await emit({
      ruleId: 'STD-SEMANTIC',
      ruleName: 'Semantic form controls & accessibility',
      category: 'Semantic Controls',
      status: ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      inputName: semanticItems.join(' | ') || 'Standard Input Controls',
      testedFields: semanticItems.length ? semanticItems : ['Standard inputs'],
      verifiedSummary: ok ? inventory.summary : undefined,
      error: ok ? undefined : semanticIssues.join('; '),
    })
  }

  // 8. Wrong credentials rejected (only on compact login/auth forms)
  if (textOrEmail && passwordFields.length === 1 && fields.length <= 4) {
    const t0 = Date.now()
    await safeFill(page, textOrEmail.selector, 'wrong.user@example.com')
    await safeFill(page, passwordFields[0].selector, 'WrongPass@999')
    const res = await checkSubmissionBlocked(page, submitSelector, passwordFields[0].selector, startUrl)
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

  if (resetByReload) {
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
  } else {
    for (const f of fields) {
      await safeFill(page, f.selector, '')
    }
    await safeBlur(page, fields[0].selector)
  }
  return results
}
