// Active form/modal discovery, field classification, semantic inventory, and submit-button heuristics.
// Edit this file when tuning modal scoping, password-change filtering, label extraction, or submit detection.
import type { Page } from 'playwright'
import { EXPLICIT_MODAL_SELECTOR, FALLBACK_MODAL_SELECTOR } from '../autonomous/observe'
import type {
  CheckboxControl,
  DetectedForm,
  FileControl,
  FormField,
  SelectControl,
  SemanticInventory,
} from './types'

// --- Form Discovery ---

/** Locates the active target form or modal, stamps controls with `[data-std-id]`, and builds its semantic inventory. */
export async function detectForm(
  page: Page,
  formAgentId?: string,
  goal?: string
): Promise<DetectedForm> {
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
      const vw = window.innerWidth || document.documentElement?.clientWidth || 1280
      const vh = window.innerHeight || document.documentElement?.clientHeight || 720
      const isHiddenOrOffViewportAncestor = (node: Element): boolean => {
        let cur: Element | null = node.parentElement
        while (cur && cur !== document.body && cur !== document.documentElement) {
          if (
            cur.getAttribute('aria-hidden') === 'true' ||
            cur.hasAttribute('hidden') ||
            cur.hasAttribute('inert') ||
            cur.classList.contains('invisible') ||
            cur.classList.contains('d-none') ||
            cur.classList.contains('hidden')
          ) {
            return true
          }
          const cs = window.getComputedStyle(cur)
          if (
            cs.display === 'none' ||
            cs.visibility === 'hidden' ||
            cs.visibility === 'collapse' ||
            parseFloat(cs.opacity || '1') <= 0.05
          ) {
            return true
          }
          const cr = cur.getBoundingClientRect()
          if (
            (cs.overflow === 'hidden' || cs.overflowX === 'hidden' || cs.overflowY === 'hidden') &&
            (cr.width <= 1 || cr.height <= 1)
          ) {
            return true
          }
          if (cs.transform && cs.transform !== 'none' && (cr.width <= 1 || cr.height <= 1)) {
            return true
          }
          if (
            (cs.position === 'fixed' || cs.position === 'sticky') &&
            (cr.right <= 2 || cr.left >= vw - 2 || cr.bottom <= 2 || cr.top >= vh - 2)
          ) {
            return true
          }
          cur = cur.parentElement
        }
        return false
      }
      const isOffViewportInsideFixedHost = (node: Element): boolean => {
        let fixedHost: Element | null = null
        let fixedHostScrollsY = false
        let cur: Element | null = node.parentElement
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const cs = window.getComputedStyle(cur)
          if (cs.position === 'fixed' || cs.position === 'sticky') {
            fixedHost = cur
            fixedHostScrollsY =
              (cs.overflowY === 'auto' || cs.overflowY === 'scroll') &&
              cur.scrollHeight > cur.clientHeight + 2
            break
          }
          cur = cur.parentElement
        }
        if (!fixedHost) return false
        const r = node.getBoundingClientRect()
        if (r.right <= 2 || r.left >= vw - 2) return true
        return !fixedHostScrollsY && (r.bottom <= 2 || r.top >= vh - 2)
      }
      const isDirectVisibleBox = (node: Element): boolean => {
        if (
          node.getAttribute('aria-hidden') === 'true' ||
          node.hasAttribute('hidden') ||
          node.hasAttribute('inert') ||
          node.classList.contains('invisible')
        ) {
          return false
        }
        const style = window.getComputedStyle(node)
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          parseFloat(style.opacity || '1') <= 0.05
        ) {
          return false
        }
        const rect = node.getBoundingClientRect()
        if (rect.width <= 1 || rect.height <= 1) return false
        if (
          (style.position === 'fixed' || style.position === 'sticky') &&
          (rect.right <= 2 || rect.left >= vw - 2 || rect.bottom <= 2 || rect.top >= vh - 2)
        ) {
          return false
        }
        if (isOffViewportInsideFixedHost(node)) return false
        return !isHiddenOrOffViewportAncestor(node)
      }
      const isVisibleEl = (node: Element): boolean => {
        if (isDirectVisibleBox(node)) return true
        if (node.tagName === 'INPUT') {
          const t = (node.getAttribute('type') || '').toLowerCase()
          if (t === 'checkbox' || t === 'radio') {
            const s = window.getComputedStyle(node)
            if (
              s.display === 'none' ||
              s.visibility === 'hidden' ||
              node.getAttribute('aria-hidden') === 'true' ||
              node.hasAttribute('hidden') ||
              node.hasAttribute('inert')
            ) {
              return false
            }
            const idAttr = node.getAttribute('id') || ''
            const forLbl = idAttr ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`) : null
            if (forLbl && isDirectVisibleBox(forLbl)) return true
            const closestLbl = node.closest('label')
            if (closestLbl && isDirectVisibleBox(closestLbl)) return true
            const nextSib = node.nextElementSibling
            if (nextSib?.tagName === 'LABEL' && isDirectVisibleBox(nextSib)) return true
            const parentWrap = node.parentElement
            if (
              parentWrap &&
              !['BODY', 'HTML', 'MAIN', 'FORM', 'FIELDSET'].includes(parentWrap.tagName) &&
              isDirectVisibleBox(parentWrap) &&
              parentWrap.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 1
            ) {
              return true
            }
          }
        }
        return false
      }
      const countVisibleInputs = (root: Element) =>
        Array.from(root.querySelectorAll('input, textarea, select')).filter((el) => {
          if (!isVisibleEl(el)) return false
          const t = (el.getAttribute('type') || 'text').toLowerCase()
          return !['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(t)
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
          return !['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(t)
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
          return !['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(t)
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
          if (['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(t)) continue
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
            return !['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'password'].includes(t)
          }).length
          if (allPwdCount >= 2 && nonPwdCount === 0) return true
        }
        return false
      }
      const isFixedOrStickyForm = (formEl: Element): boolean => {
        let cur: Element | null = formEl
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const pos = window.getComputedStyle(cur).position
          if (pos === 'fixed' || pos === 'sticky') return true
          cur = cur.parentElement
        }
        return false
      }
      const rankPageForms = (formsList: Element[]): Element[] =>
        formsList.slice().sort((a, b) => {
          const fa = isFixedOrStickyForm(a)
          const fb = isFixedOrStickyForm(b)
          if (fa !== fb) return fa ? 1 : -1
          const ma = Boolean(a.closest('main, [role="main"]') && !a.closest('header, nav, footer, aside'))
          const mb = Boolean(b.closest('main, [role="main"]') && !b.closest('header, nav, footer, aside'))
          if (ma !== mb) return ma ? -1 : 1
          return countVisibleInputs(b) - countVisibleInputs(a)
        })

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
            targetForm = rankPageForms(nonFooterFormsWithInputs)[0]
          } else if (
            (hintInNonChrome || countNonChromeInputs(fallbackRoot) >= 2) &&
            !shouldSkipForm(fallbackRoot)
          ) {
            targetForm = fallbackRoot
            excludeChromeControls = true
          } else if (nonNavFormsWithInputs.length > 0) {
            targetForm = rankPageForms(nonNavFormsWithInputs)[0]
          } else if (nonNavForms.length > 0) {
            targetForm = rankPageForms(nonNavForms)[0]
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
          const hasLabelStarMarker = (lblNode: Element | null | undefined): boolean => {
            if (!lblNode) return false
            if (/\*/.test(lblNode.textContent || '')) return true
            const next = lblNode.nextElementSibling
            if (next && next.matches('span, sup, abbr, em, strong') && /\*/.test(next.textContent || '')) {
              return true
            }
            const p = lblNode.parentElement
            return Boolean(
              p &&
                p.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 0 &&
                /\*/.test(p.textContent || '')
            )
          }
          const hasContainerStarMarker = Boolean(
            container &&
              Array.from(
                container.querySelectorAll('input:not([type="hidden"]), select, textarea')
              ).filter(isVisibleEl).length <= 1 &&
              Array.from(
                container.querySelectorAll(
                  'label:not(.error), .form-label, .control-label, legend, span.required, span.mandatory, span.star, .required, .mandatory, .star, sup, abbr[title*="required" i]'
                )
              ).some((n) => /\*/.test(n.textContent || ''))
          )
          const isOptional = /\(optional\)/i.test(rawLabel) || /\(optional\)/i.test(placeholder)
          const isReq =
            !isOptional &&
            (el.hasAttribute('required') ||
              el.getAttribute('aria-required') === 'true' ||
              hasLabelStarMarker(labelFor) ||
              hasLabelStarMarker(closestLabel) ||
              hasContainerStarMarker ||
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
          return !['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(t)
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
          ((b as HTMLInputElement).value || b.getAttribute('alt') || b.getAttribute('aria-label') || b.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()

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
            (tag === 'input' && ['submit', 'image'].includes((b as HTMLInputElement).type.toLowerCase()))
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
          targetForm.querySelectorAll('button[type="submit"], input[type="submit"], input[type="image"]')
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
                ['submit', 'button', 'image'].includes((hintEl as HTMLInputElement).type.toLowerCase())))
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
          const stype = (submitEl.getAttribute('type') || '').toLowerCase()
          const stag = submitEl.tagName.toLowerCase()
          const stxt = ((submitEl as HTMLInputElement).value || submitEl.textContent || '').replace(/\s+/g, ' ').trim()
          if (sid) submitFallbackSelector = `#${CSS.escape(sid)}`
          else if (stype === 'submit' || stype === 'image') {
            submitFallbackSelector = `${scopePrefix}${stag}[type="${stype}"]`
          } else if (stxt) submitFallbackSelector = `${scopePrefix}${stag}:has-text("${stxt.slice(0, 40)}")`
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
