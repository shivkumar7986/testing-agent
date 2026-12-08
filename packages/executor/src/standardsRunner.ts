import type { Page } from 'playwright'
import { EXPLICIT_MODAL_SELECTOR, FALLBACK_MODAL_SELECTOR } from './autonomous/observe'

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
  stdId: string
  fallbackSelector: string
  initialValue: string
  tag: 'input' | 'textarea'
  kind: 'email' | 'password' | 'phone' | 'number' | 'url' | 'date' | 'textarea' | 'text'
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
}

const FILL_TIMEOUT_MS = 1500
const BLUR_TIMEOUT_MS = 1000

function visibleLocator(page: Page, selector: string) {
  return page.locator(selector).locator('visible=true').first()
}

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

async function safeBlur(page: Page, selector: string): Promise<void> {
  await visibleLocator(page, selector).blur({ timeout: BLUR_TIMEOUT_MS }).catch(() => {})
}

async function safeInputValue(page: Page, selector: string): Promise<string> {
  return visibleLocator(page, selector)
    .inputValue({ timeout: BLUR_TIMEOUT_MS })
    .catch(() => '')
}

async function safeSelectIndex(page: Page, selector: string, index: number): Promise<boolean> {
  if (index < 0) return false
  try {
    const loc = visibleLocator(page, selector)
    await loc.selectOption({ index }, { timeout: FILL_TIMEOUT_MS }).catch(async () => {
      await loc.evaluate((el, idx) => {
        const sel = el as HTMLSelectElement
        if (sel && sel.options && idx >= 0 && idx < sel.options.length) {
          sel.selectedIndex = idx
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

async function safeSetChecked(page: Page, selector: string, checked: boolean): Promise<boolean> {
  try {
    const loc = visibleLocator(page, selector)
    await loc.setChecked(checked, { timeout: FILL_TIMEOUT_MS }).catch(async () => {
      await loc.evaluate((el, val) => {
        const inp = el as HTMLInputElement
        if (inp.checked !== val) {
          inp.checked = val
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

export async function readVisiblePageErrors(page: Page): Promise<string[]> {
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
        'label.error',
        'span.error',
        'p.error',
        'div.error',
        'small.text-danger',
        'p.text-danger',
        'span.text-danger',
        'div.text-danger',
        '[class*="text-red-"]',
        '[class*="error-text"]',
        '[id$="-error"]',
        '[class*="toast"]',
      ]
      const seen = new Set<string>()
      const candidates: string[] = []
      for (const sel of selectors) {
        const nodes = Array.from(document.querySelectorAll(sel))
        for (const node of nodes) {
          const el = node as HTMLElement
          if (el.closest('button, a')) continue
          if (el.children.length > 2) continue
          const rect = el.getBoundingClientRect()
          const style = window.getComputedStyle(el)
          if (style.display === 'none' || style.visibility === 'hidden' || rect.height === 0) continue
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim()
          if (/^[*\s]+$/.test(txt)) continue
          if (txt.length >= 4 && txt.length <= 240 && !seen.has(txt)) {
            seen.add(txt)
            candidates.push(txt)
          }
        }
      }
      return candidates.slice(0, 12)
    })
    .catch(() => [])
}

export async function readVisiblePageError(page: Page): Promise<string | null> {
  const list = await readVisiblePageErrors(page)
  return list[0] || null
}

async function detectForm(
  page: Page,
  formAgentId?: string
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
  inventory: SemanticInventory
}> {
  return page.evaluate(
    ({ hintId, explicitSel, fallbackSel }) => {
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

      const isDialogVis = (m: Element) => {
        if (!isVisibleEl(m)) return false
        if (m.getAttribute('aria-hidden') === 'true') return false
        const r = m.getBoundingClientRect()
        return r.width > 180 && r.height > 120 && r.bottom > 0 && r.top < window.innerHeight
      }

      let modalCandidates = Array.from(document.querySelectorAll(explicitSel)).filter(isDialogVis)
      if (modalCandidates.length === 0) {
        modalCandidates = Array.from(document.querySelectorAll(fallbackSel)).filter((m) => {
          if (!isDialogVis(m)) return false
          const s = window.getComputedStyle(m)
          const r = m.getBoundingClientRect()
          if (m.matches('[role="dialog"], .modal') && (s.position === 'fixed' || parseInt(s.zIndex || '0', 10) >= 50)) {
            return true
          }
          if (s.position === 'fixed' && r.width > 240 && r.height > 140) {
            return Array.from(m.querySelectorAll('input:not([type="hidden"]), select, textarea, button')).some(
              isVisibleEl
            )
          }
          return false
        })
      }

      let activeModal: Element | null = null
      if (modalCandidates.length > 0) {
        let bestZ = -Infinity
        for (const m of modalCandidates) {
          const z = parseInt(window.getComputedStyle(m).zIndex || '0', 10)
          const effZ = Number.isFinite(z) ? z : 0
          if (effZ >= bestZ) {
            bestZ = effZ
            activeModal = m
          }
        }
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

      let targetForm: Element | null = null
      let excludeChromeControls = false
      if (activeModal) {
        const modalForms = Array.from(activeModal.querySelectorAll('form')).filter(isVisibleEl)
        if (hintForm && activeModal.contains(hintForm) && isVisibleEl(hintForm)) {
          targetForm = hintForm
        } else if (modalForms.length > 0) {
          targetForm = modalForms.slice().sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
        } else {
          targetForm = activeModal
        }
      } else {
        const visibleForms = Array.from(document.querySelectorAll('form')).filter(isVisibleEl)
        const nonNavForms = visibleForms.filter((f) => !isSearchOrNavForm(f))
        const nonNavFormsWithInputs = nonNavForms.filter((f) => countVisibleInputs(f) > 0)
        const hintInNonChrome = Boolean(hintEl && !hintEl.closest(PAGE_CHROME_EXCLUDE_SEL))
        const fallbackRoot = document.querySelector('main, [role="main"]') || document.body

        if (hintForm && isVisibleEl(hintForm) && !isSearchOrNavForm(hintForm)) {
          targetForm = hintForm
        } else if (nonNavFormsWithInputs.length > 0) {
          targetForm = nonNavFormsWithInputs
            .slice()
            .sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
        } else if (hintInNonChrome || countNonChromeInputs(fallbackRoot) >= 2) {
          targetForm = fallbackRoot
          excludeChromeControls = true
        } else if (nonNavForms.length > 0) {
          targetForm = nonNavForms
            .slice()
            .sort((a, b) => countVisibleInputs(b) - countVisibleInputs(a))[0]
        }
      }

      const pathSegs = window.location.pathname.split('/').filter(Boolean)
      const routeSegment = pathSegs[pathSegs.length - 1] || ''
      const pageHeading = Array.from(document.querySelectorAll('main h1, .page-title, h1, h2'))
        .filter(isVisibleEl)
        .map((el) => cleanText(el.textContent))
        .find((t) => t.length >= 2 && t.length <= 45)
      const docTitleHead = cleanText((document.title || '').split(/[|\-—–]/)[0])
      const pageName =
        pageHeading || (routeSegment ? humanize(routeSegment) : '') || docTitleHead || window.location.pathname || 'Page'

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

      const isAllowedInTarget = (el: Element) =>
        !excludeChromeControls || !el.closest(PAGE_CHROME_EXCLUDE_SEL)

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
      const modalTitleTxt = activeModal?.querySelector('h1, h2, h3, h4, .modal-title')?.textContent || ''
      const isLoginFormOrModal =
        /\b(log\s*in|sign\s*in)\b/i.test(`${formName} ${modalTitleTxt}`) ||
        (hasPasswordField &&
          fields.length <= 4 &&
          !/\b(regist|sign\s*up|create\s*account)\b/i.test(`${formName} ${modalTitleTxt}`))

      const isDisallowedAuthAnchor = (b: Element) => {
        const txt = getSubmitControlText(b)
        const isAnchor = b.tagName.toLowerCase() === 'a'
        const href = isAnchor ? (b.getAttribute('href') || '').trim() : ''
        const hasHref = Boolean(href && href !== '#')
        if (isAnchor && hasHref && /\b(sign\s*up|create\s*account|forgot)\b/i.test(txt)) {
          return true
        }
        if (isLoginFormOrModal && /\b(sign\s*up|create\s*account|forgot)\b/i.test(txt)) {
          return true
        }
        return false
      }

      const isSubmitText = (b: Element) => {
        if (isDisallowedAuthAnchor(b)) return false
        return /sign\s*in|log\s*in|sign\s*up|register|submit|save|create|preview|next|continue/i.test(
          getSubmitControlText(b)
        )
      }

      const validHintEl =
        hintEl &&
        (!activeModal || activeModal.contains(hintEl)) &&
        isVisibleEl(hintEl) &&
        isAllowedInTarget(hintEl) &&
        !isDisallowedAuthAnchor(hintEl) &&
        (hintEl.tagName.toLowerCase() === 'button' ||
          (hintEl.tagName.toLowerCase() === 'a' && !isLoginFormOrModal) ||
          hintEl.getAttribute('role') === 'button' ||
          (hintEl.tagName.toLowerCase() === 'input' &&
            ['submit', 'button'].includes((hintEl as HTMLInputElement).type.toLowerCase()))) &&
        isSubmitText(hintEl)
          ? hintEl
          : null

      const nativeSubmitBtn =
        Array.from(targetForm.querySelectorAll('button[type="submit"], input[type="submit"]')).find(
          (b) => isVisibleEl(b) && isAllowedInTarget(b)
        ) || null

      const loginSubmitBtn = isLoginFormOrModal
        ? Array.from(targetForm.querySelectorAll('button, input[type="button"], [role="button"]')).find(
            (b) =>
              isVisibleEl(b) &&
              isAllowedInTarget(b) &&
              /\b(login|log\s*in|sign\s*in|submit)\b/i.test(getSubmitControlText(b))
          ) || null
        : null

      const submitEl =
        validHintEl ||
        nativeSubmitBtn ||
        loginSubmitBtn ||
        Array.from(
          targetForm.querySelectorAll('button, input[type="button"], [role="button"], a.btn, a[class*="btn"]')
        ).find((b) => isVisibleEl(b) && isAllowedInTarget(b) && isSubmitText(b)) ||
        Array.from(targetForm.querySelectorAll('a')).find(
          (b) => isVisibleEl(b) && isAllowedInTarget(b) && isSubmitText(b)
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
        inventory,
      }
    },
    { hintId: formAgentId || null, explicitSel: EXPLICIT_MODAL_SELECTOR, fallbackSel: FALLBACK_MODAL_SELECTOR }
  )
}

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

async function dismissAlertPopup(page: Page): Promise<void> {
  await page
    .locator(
      '.swal2-confirm, .swal2-close, .jconfirm-open .btn, [role="alertdialog"] button'
    )
    .first()
    .click({ timeout: 900 })
    .catch(() => {})
  await page.waitForTimeout(150).catch(() => {})
}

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
  } = {}
): Promise<{
  ok: boolean
  reason: string
  pageError: string | null
  advancedOrModal?: boolean
  reloaded?: boolean
}> {
  const waitMs = opts.waitMs ?? 260
  const isSubmitDisabled = await isSubmitControlDisabled(page, submitSelector)

  if (!isSubmitDisabled) {
    await visibleLocator(page, submitSelector).click({ timeout: 2000 }).catch(() => {})
  } else {
    await safeBlur(page, targetSelector)
  }
  await page.waitForTimeout(waitMs)

  const [fieldState, pageErrors] = await Promise.all([
    page.evaluate(
      ({ sel, startedInModal }) => {
        const el = document.querySelector(sel) as HTMLInputElement | HTMLSelectElement | null
        const nativeInvalid = el?.validity ? !el.validity.valid : false
        const nativeMsg = el?.validationMessage || ''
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

        const visibleDialogs = Array.from(
          document.querySelectorAll(
            '[role="dialog"], [role="alertdialog"], .modal.show, .jconfirm.jconfirm-open, .swal2-container'
          )
        ).filter((m) => {
          const s = window.getComputedStyle(m)
          return s.display !== 'none' && s.visibility !== 'hidden' && m.getBoundingClientRect().height > 60
        })
        const topDialogs = visibleDialogs.filter(
          (m) => !visibleDialogs.some((other) => other !== m && other.contains(m))
        )

        const alertDialogs = visibleDialogs.filter((m) =>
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
          !validationDialogText &&
          (startedInModal ? alertDialogs.length > 0 || topDialogs.length > 1 : topDialogs.length > 0)

        return {
          url: window.location.href,
          nativeInvalid,
          nativeMsg,
          ariaInvalid,
          fieldError,
          elStillVisible,
          validationDialogText,
          confirmModalOpen,
        }
      },
      { sel: targetSelector, startedInModal: Boolean(opts.startedInModal) }
    ),
    readVisiblePageErrors(page),
  ])

  if (fieldState.validationDialogText) {
    await dismissAlertPopup(page)
    return {
      ok: true,
      reason: fieldState.validationDialogText,
      pageError: fieldState.validationDialogText,
    }
  }

  const normalizePath = (rawUrl: string) => {
    try {
      return new URL(rawUrl).pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
    } catch {
      return rawUrl.split('?')[0].replace(/\/{2,}/g, '/')
    }
  }

  if (normalizePath(fieldState.url) !== normalizePath(startUrl)) {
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
    await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {})
    return {
      ok: false,
      reason: 'Form advanced or opened a confirmation dialog despite invalid input',
      pageError: pageErrors[0] || null,
      advancedOrModal: true,
      reloaded: true,
    }
  }

  const baselineErrSet = new Set(opts.baseline?.baselineErrors ?? [])
  const newPageError = pageErrors.find((e) => !baselineErrSet.has(e)) || null
  const topPageError = newPageError || pageErrors[0] || null

  if (fieldState.nativeInvalid || fieldState.ariaInvalid || fieldState.fieldError || newPageError) {
    const signal =
      fieldState.fieldError ||
      newPageError ||
      fieldState.nativeMsg ||
      (fieldState.ariaInvalid ? 'aria-invalid="true"' : 'Native validation blocked')
    return { ok: true, reason: signal, pageError: topPageError }
  }

  const newlyDisabledByMutation = Boolean(
    opts.baseline && !opts.baseline.submitDisabledAtBaseline && isSubmitDisabled
  )
  if (newlyDisabledByMutation) {
    return {
      ok: true,
      reason: 'Submit control dynamically disabled when field became invalid/empty',
      pageError: topPageError,
    }
  }

  if (opts.allowAlreadyDisabledSubmit && isSubmitDisabled) {
    return {
      ok: true,
      reason: topPageError || 'Submit control is disabled while required fields are empty',
      pageError: topPageError,
    }
  }

  if (!opts.baseline && !isSubmitDisabled && topPageError) {
    return { ok: true, reason: topPageError, pageError: topPageError }
  }

  const reason = isSubmitDisabled
    ? 'Submit stayed disabled (likely due to another unmet control) and no field-level validation message appeared'
    : 'No validation error message displayed on the website'
  return { ok: false, reason, pageError: topPageError }
}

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

async function fillValidBaseline(
  page: Page,
  fields: FormField[],
  selects: SelectControl[],
  checkboxes: CheckboxControl[],
  touchedSelects: Set<string>,
  touchedCheckboxes: Set<string>,
  submitSelector: string
): Promise<BaselineContext> {
  for (const f of fields) {
    await safeFill(page, f.selector, dummyForField(f))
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
  return { submitDisabledAtBaseline, baselineErrors }
}

export async function runFormStandardChecks(
  page: Page,
  onStep?: (res: StandardCheckResult) => Promise<void> | void,
  formAgentId?: string,
  resetByReload = false
): Promise<StandardCheckResult[]> {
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
      inventory,
    } = await detectForm(page, formAgentId)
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
    const startUrl = page.url()
    const checkBlocked = async (
      targetSel: string,
      _startUrl: string,
      checkOpts: Parameters<typeof checkSubmissionBlocked>[4] = {}
    ) => {
      const res = await checkSubmissionBlocked(page, submitSelector, targetSel, startUrl, {
        startedInModal: inModal,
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

    // 1. Empty & Per-Field Required Validation
    {
      const t0 = Date.now()
      for (const f of fields) await safeFill(page, f.selector, '')
      const firstTarget = fields[0]?.selector || selects[0]?.selector || submitSelector
      const emptyAll = await checkBlocked(firstTarget, startUrl, {
        allowAlreadyDisabledSubmit: true,
        waitMs: 260,
      })

      const testedNames: string[] = []
      const failedEmpty: string[] = []
      if (!emptyAll.ok) failedEmpty.push(`All empty (${emptyAll.reason})`)

      const baseline = await fillValidBaseline(
        page,
        fields,
        selects,
        checkboxes,
        touchedSelects,
        touchedCheckboxes,
        submitSelector
      )

      const perFieldTargets = (
        requiredInputs.length > 0 ? requiredInputs : fields.filter((f) => !/\(optional\)/i.test(f.labelName))
      ).slice(0, 10)
      for (const rf of perFieldTargets) {
        testedNames.push(rf.labelName)
        await safeFill(page, rf.selector, '')
        await safeBlur(page, rf.selector)
        const res = await checkBlocked(rf.selector, startUrl, {
          baseline,
          waitMs: 220,
        })
        if (!res.ok) failedEmpty.push(`${rf.labelName} (${res.reason})`)
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeFill(page, rf.selector, dummyForField(rf))
        }
      }

      const testableSelects = selects
        .filter((s) => s.required && s.isCurrentlyPlaceholder && s.placeholderIndex >= 0 && s.validOptionIndex >= 0)
        .slice(0, 4)
      for (const sel of testableSelects) {
        testedNames.push(sel.labelName)
        await safeSelectIndex(page, sel.selector, sel.placeholderIndex)
        await safeBlur(page, sel.selector)
        const res = await checkBlocked(sel.selector, startUrl, {
          baseline,
          waitMs: 220,
        })
        if (!res.ok) failedEmpty.push(`${sel.labelName} unselected (${res.reason})`)
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeSelectIndex(page, sel.selector, sel.validOptionIndex)
        }
      }

      const testableCheckboxes = checkboxes.filter((c) => c.required).slice(0, 3)
      for (const cb of testableCheckboxes) {
        testedNames.push(cb.labelName)
        await safeSetChecked(page, cb.selector, false)
        await safeBlur(page, cb.selector)
        const res = await checkBlocked(cb.selector, startUrl, {
          baseline,
          waitMs: 220,
        })
        if (!res.ok) failedEmpty.push(`${cb.labelName} unchecked (${res.reason})`)
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeSetChecked(page, cb.selector, true)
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
    }

    // 2. Password masking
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

    // 3. Lowercase & Uppercase validation
    if (fields.length > 0) {
      const t0 = Date.now()
      const testedNames: string[] = []
      const caseFailures: string[] = []
      const baseline = await fillValidBaseline(
        page,
        fields,
        selects,
        checkboxes,
        touchedSelects,
        touchedCheckboxes,
        submitSelector
      )

      if (passwordFields.length >= 2) {
        await safeFill(page, passwordFields[0].selector, 'QaPass@123')
        await safeFill(page, passwordFields[1].selector, 'qapass@123')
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
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeFill(page, passwordFields[1].selector, 'QaPass@123')
        }
      }

      const caseTextTargets = [...fields.filter((f) => f.kind === 'text').slice(0, 2), ...emailFields.slice(0, 1)]
      for (const tf of caseTextTargets) {
        if (!testedNames.includes(tf.labelName)) testedNames.push(tf.labelName)
        await safeFill(page, tf.selector, tf.kind === 'email' ? 'qatest@example.com' : 'qatestuser')
        await safeBlur(page, tf.selector)
        await safeFill(page, tf.selector, tf.kind === 'email' ? 'QATEST@EXAMPLE.COM' : 'QATESTUSER')
        await safeBlur(page, tf.selector)
        await safeFill(page, tf.selector, dummyForField(tf))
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
    }

    // 4. Min & Max Length
    if (fields.length > 0) {
      const t0 = Date.now()
      const testedNames: string[] = []
      const lenFailures: string[] = []
      const baseline = await fillValidBaseline(
        page,
        fields,
        selects,
        checkboxes,
        touchedSelects,
        touchedCheckboxes,
        submitSelector
      )

      for (const pf of passwordFields) {
        testedNames.push(pf.minLength ? `${pf.labelName} (min ${pf.minLength})` : pf.labelName)
        await safeFill(page, pf.selector, 'a')
        await safeBlur(page, pf.selector)
        const res = await checkBlocked(pf.selector, startUrl, {
          baseline,
          waitMs: 240,
        })
        if (!res.ok) lenFailures.push(`${pf.labelName} accepted 1-char password`)
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeFill(page, pf.selector, dummyForField(pf))
        }
      }

      const minLenOthers = fields
        .filter((f) => f.kind !== 'password' && ((f.minLength && f.minLength > 1) || f.kind === 'phone'))
        .slice(0, 4)
      for (const mf of minLenOthers) {
        const tagLabel = mf.minLength ? `${mf.labelName} (min ${mf.minLength})` : mf.labelName
        if (!testedNames.includes(tagLabel)) testedNames.push(tagLabel)
        await safeFill(page, mf.selector, mf.kind === 'phone' ? '12' : 'a')
        await safeBlur(page, mf.selector)
        const res = await checkBlocked(mf.selector, startUrl, {
          baseline,
          waitMs: 200,
        })
        if ((mf.minLength || mf.required) && !res.ok) {
          lenFailures.push(`${mf.labelName} accepted too-short input`)
        }
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeFill(page, mf.selector, dummyForField(mf))
        }
      }

      const maxTargets = fields.filter((f) => f.kind !== 'date' && (f.kind !== 'number' || f.maxLength)).slice(0, 8)
      for (const xf of maxTargets) {
        const maxLim = xf.maxLength || 255
        if (!testedNames.some((n) => n.startsWith(xf.labelName))) {
          testedNames.push(xf.maxLength ? `${xf.labelName} (max ${maxLim})` : xf.labelName)
        }
        await safeFill(page, xf.selector, 'a'.repeat(maxLim + 20))
        const actualVal = await safeInputValue(page, xf.selector)
        if (actualVal.length > maxLim && xf.maxLength) {
          await safeBlur(page, xf.selector)
          const res = await checkBlocked(xf.selector, startUrl, {
            baseline,
            waitMs: 200,
          })
          if (!res.ok) lenFailures.push(`${xf.labelName} exceeded maxlength=${maxLim}`)
          if (res.advancedOrModal) {
            await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
            continue
          }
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
        verifiedSummary: ok ? `Verified min/max length boundaries across ${testedNames.length} field(s)` : undefined,
        error: ok ? undefined : lenFailures.slice(0, 4).join('; '),
      })
    }

    // 5. Email, Contact & URL Format Validation
    if (emailFields.length > 0 || phoneFields.length > 0 || urlFields.length > 0) {
      const t0 = Date.now()
      const testedNames: string[] = []
      const fmtFailures: string[] = []
      const baseline = await fillValidBaseline(
        page,
        fields,
        selects,
        checkboxes,
        touchedSelects,
        touchedCheckboxes,
        submitSelector
      )

      for (const ef of emailFields) {
        testedNames.push(ef.labelName)
        await safeFill(page, ef.selector, 'invalid-email')
        await safeBlur(page, ef.selector)
        const res = await checkBlocked(ef.selector, startUrl, {
          baseline,
          waitMs: 240,
        })
        if (!res.ok) fmtFailures.push(`${ef.labelName} accepted invalid email ("invalid-email")`)
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeFill(page, ef.selector, dummyForField(ef))
        }
      }

      for (const ph of phoneFields) {
        testedNames.push(ph.labelName)
        await safeFill(page, ph.selector, 'abcd-invalid')
        const actual = await safeInputValue(page, ph.selector)
        if (actual === 'abcd-invalid') {
          await safeBlur(page, ph.selector)
          const res = await checkBlocked(ph.selector, startUrl, {
            baseline,
            waitMs: 220,
          })
          if (!res.ok && ph.required) fmtFailures.push(`${ph.labelName} accepted non-numeric letters`)
          if (res.advancedOrModal) {
            await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
            continue
          }
        }
        await safeFill(page, ph.selector, dummyForField(ph))
      }

      for (const uf of urlFields) {
        testedNames.push(uf.labelName)
        await safeFill(page, uf.selector, 'not-a-valid-url')
        await safeBlur(page, uf.selector)
        const res = await checkBlocked(uf.selector, startUrl, {
          baseline,
          waitMs: 220,
        })
        if (!res.ok && uf.required) fmtFailures.push(`${uf.labelName} accepted invalid URL ("not-a-valid-url")`)
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeFill(page, uf.selector, dummyForField(uf))
        }
      }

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

    // 6. Number & Date Range Validation
    if (numberFields.length > 0 || dateFields.length > 0) {
      const t0 = Date.now()
      const testedNames: string[] = []
      const rangeFailures: string[] = []
      const baseline = await fillValidBaseline(
        page,
        fields,
        selects,
        checkboxes,
        touchedSelects,
        touchedCheckboxes,
        submitSelector
      )

      for (const nf of numberFields.slice(0, 4)) {
        const minNum = nf.minAttr !== null && !Number.isNaN(Number(nf.minAttr)) ? Number(nf.minAttr) : null
        const maxNum = nf.maxAttr !== null && !Number.isNaN(Number(nf.maxAttr)) ? Number(nf.maxAttr) : null
        const shouldRejectNegative =
          (minNum !== null && minNum >= 0) ||
          /\b(pin|zip|postal|age|experience|qty|quantity|count|price|salary|amount)\b/i.test(nf.labelName)

        if (minNum !== null || shouldRejectNegative) {
          testedNames.push(nf.labelName)
          const badVal = minNum !== null ? String(minNum - 1) : '-5'
          await safeFill(page, nf.selector, badVal)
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

        if (maxNum !== null) {
          if (!testedNames.includes(nf.labelName)) testedNames.push(nf.labelName)
          const overVal = String(maxNum + 10)
          await safeFill(page, nf.selector, overVal)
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

      for (const df of dateFields.slice(0, 3)) {
        if (df.minAttr || df.maxAttr) {
          testedNames.push(df.labelName)
          const badDate = df.minAttr ? '1900-01-01' : '2099-12-31'
          await safeFill(page, df.selector, badDate)
          await safeBlur(page, df.selector)
          const res = await checkBlocked(df.selector, startUrl, {
            baseline,
            waitMs: 200,
          })
          if (!res.ok) rangeFailures.push(`${df.labelName} accepted out-of-bounds date "${badDate}"`)
          await safeFill(page, df.selector, dummyForField(df))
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
    }

    // 7. Whitespace-only rejection
    if (textOrEmailFields.length > 0) {
      const t0 = Date.now()
      const spaceTargets = (
        requiredInputs.length > 0 ? textOrEmailFields.filter((f) => f.required) : textOrEmailFields
      ).slice(0, 6)
      const testedNames: string[] = []
      const spaceFailures: string[] = []
      const baseline = await fillValidBaseline(
        page,
        fields,
        selects,
        checkboxes,
        touchedSelects,
        touchedCheckboxes,
        submitSelector
      )

      for (const sf of spaceTargets) {
        testedNames.push(sf.labelName)
        await safeFill(page, sf.selector, '   ')
        await safeBlur(page, sf.selector)
        const res = await checkBlocked(sf.selector, startUrl, {
          baseline,
          waitMs: 200,
        })
        if (!res.ok) spaceFailures.push(`${sf.labelName} accepted spaces-only`)
        if (res.advancedOrModal) {
          await fillValidBaseline(page, fields, selects, checkboxes, touchedSelects, touchedCheckboxes, submitSelector)
        } else {
          await safeFill(page, sf.selector, dummyForField(sf))
        }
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
        verifiedSummary: ok ? `Verified whitespace-only rejection on ${testedNames.length} field(s)` : undefined,
        error: ok ? undefined : spaceFailures.slice(0, 4).join('; '),
      })
    }

    // 8. File Input Type Validation (only visible-step file inputs; snapshot existing files first)
    if (files.length > 0) {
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

    // 10. Wrong credentials rejected (compact login forms)
    if (textOrEmail && passwordFields.length === 1 && fields.length <= 4) {
      const t0 = Date.now()
      await safeFill(page, textOrEmail.selector, 'wrong.user@example.com')
      await safeFill(page, passwordFields[0].selector, 'WrongPass@999')
      const res = await checkBlocked(passwordFields[0].selector, startUrl, {
        waitMs: 400,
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

    const restoreOrResetControls = async () => {
      for (const f of fields) {
        await safeFill(page, f.selector, hadPreFilledData ? f.initialValue : '')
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
    }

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

    if ((inModal || hadPreFilledData) && !urlChanged) {
      await dismissAlertPopup(page)
      await restoreOrResetControls()
      await scrollFormToTop()
    } else if (
      urlChanged ||
      (!inModal && !hadPreFilledData && (resetByReload || !firstFieldStillVisible || leftoverModal))
    ) {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {})
    } else {
      await dismissAlertPopup(page)
      await restoreOrResetControls()
      await scrollFormToTop()
    }

    return results
  } finally {
    await page
      .evaluate(() => {
        for (const node of Array.from(document.querySelectorAll('[data-std-id]'))) {
          node.removeAttribute('data-std-id')
        }
      })
      .catch(() => {})
  }
}
