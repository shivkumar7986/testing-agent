import crypto from 'node:crypto'
import type { Frame, Page } from 'playwright'
import type { SecretVault } from '../index'
import type { TelemetryCollector, TelemetrySnapshot } from './telemetry'

export type PageType =
  | 'auth'
  | 'crud_list'
  | 'form_single'
  | 'form_wizard'
  | 'form_progressive'
  | 'dashboard'
  | 'detail_view'
  | 'settings'
  | 'landing'

export type ElementRegion =
  | 'popup'
  | 'modal'
  | 'main'
  | 'tabs'
  | 'sidebar'
  | 'header'
  | 'footer'

export type ElementWidget =
  | 'native_select'
  | 'custom_select'
  | 'date'
  | 'richtext'
  | 'checkbox'
  | 'radio'
  | 'switch'
  | 'file'
  | 'file_trigger'
  | 'password'
  | 'email'
  | 'number'
  | 'search'
  | 'textarea'
  | 'text'

export interface ObservedElement {
  id: string
  tag: string
  role: string
  name: string
  region: ElementRegion
  inView: boolean
  widget?: ElementWidget
  required?: boolean
  inlineError?: string
  rowContext?: string
  iconName?: string
  state: {
    enabled: boolean
    checked?: boolean
    expanded?: boolean
    selected?: boolean
    value?: string
  }
  inDialog: boolean
  occluded: boolean
  nonSemantic: boolean
  options?: string[]
  optionsCount?: number
  awaitingParent?: boolean
  framePath?: string[]
  actionHint?: string
  toggleCls?: string
  sig: string
}

export interface ObservedFormSummary {
  id: string
  fields: string[]
  requiredCount: number
  unfilledRequiredIds: string[]
  missingRequired: Array<{ id: string; name: string }>
  submitId?: string
  nextBtn?: { id: string; name: string; enabled: boolean }
}

export interface Observation {
  url: string
  pathname: string
  title: string
  pageType: PageType
  activeNav?: string
  activeTab?: string
  breadcrumbs: string[]
  wizardStep?: string
  headings: string[]
  bodyTextSample?: string
  dialogs: Array<{ title: string; closeId?: string; confirmId?: string; confirmLabel?: string }>
  hasFloatingPopup: boolean
  alerts: string[]
  forms: ObservedFormSummary[]
  tables: Array<{ id: string; name: string; columns: string[]; rowCount: number; sampleRows: string[][] }>
  brokenImages: Array<{ src: string; alt: string }>
  elements: ObservedElement[]
  formState: string[]
  pager: string
  hasCanvasOrSvgChart: boolean
  scroll?: {
    scrollY: number
    maxScrollY: number
    pct: number
    atBottom: boolean
    hasFooter: boolean
    footerInView: boolean
  }
  crossOriginFrames: string[]
  fingerprint: string
  telemetry: TelemetrySnapshot
}

/**
 * Waits for finite CSS animations/transitions and top modal bounding-box stability
 * so fade/slide popups finish animating before DOM scanning or SoM screenshots.
 */
export async function waitForAnimationsSettled(page: Page, maxMs = 1400): Promise<void> {
  await page
    .evaluate((limitMs) => {
      return new Promise<void>((resolve) => {
        const deadline = Date.now() + limitMs
        const modalSel =
          '[role="dialog"], [role="alertdialog"], dialog[open], .modal.show, .modal.in, .modal[style*="display: block"], .modal[style*="display:block"], .jconfirm.jconfirm-open, .ui-dialog'

        const getTopModalRect = () => {
          for (const el of Array.from(document.querySelectorAll(modalSel))) {
            const s = window.getComputedStyle(el)
            const r = el.getBoundingClientRect()
            if (s.display !== 'none' && s.visibility !== 'hidden' && r.width > 80 && r.height > 60) {
              return `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)},${Number(s.opacity || 1).toFixed(2)}`
            }
          }
          return null
        }

        const hasRunningFiniteAnimations = () => {
          if (typeof document.getAnimations !== 'function') return false
          return document.getAnimations().some((anim) => {
            if (anim.playState !== 'running') return false
            const timing = anim.effect?.getTiming?.()
            if (!timing || timing.iterations === Infinity) return false
            const dur = Number(timing.duration || 0)
            return dur > 0 && dur <= 2000
          })
        }

        let lastRect = getTopModalRect()
        let stableTicks = 0

        const poll = () => {
          if (Date.now() >= deadline) return resolve()
          const animating = hasRunningFiniteAnimations()
          const rect = getTopModalRect()
          if (!animating && rect === lastRect) {
            stableTicks++
            if (stableTicks >= 2 || rect === null) return resolve()
          } else {
            stableTicks = 0
            lastRect = rect
          }
          setTimeout(poll, 110)
        }
        setTimeout(poll, 80)
      })
    }, maxMs)
    .catch(() => {})
}

async function computeFramePath(frame: Frame): Promise<string[]> {
  const pathParts: string[] = []
  let curr: Frame | null = frame
  while (curr && curr.parentFrame()) {
    try {
      const elHandle = await curr.frameElement()
      const sel = await elHandle.evaluate((node) => {
        const el = node as Element
        const id = el.getAttribute('id')
        if (id) return `iframe#${CSS.escape(id)}`
        const name = el.getAttribute('name')
        if (name) return `iframe[name="${CSS.escape(name)}"]`
        const title = el.getAttribute('title')
        if (title) return `iframe[title="${CSS.escape(title)}"]`
        const src = el.getAttribute('src')
        if (src) return `iframe[src="${CSS.escape(src)}"]`
        return 'iframe'
      })
      pathParts.unshift(sel)
      await elHandle.dispose().catch(() => {})
    } catch {
      pathParts.unshift('iframe')
    }
    curr = curr.parentFrame()
  }
  return pathParts
}

async function observeFrameElements(
  frame: Frame,
  startIdx: number,
  framePath: string[],
  includeSummary: boolean
) {
  return frame.evaluate(
    ({ startIdx: initIdx, framePath: fPath, includeSummary: withSummary }) => {
      const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()
      const firstNonEmpty = (...vals: Array<unknown>): string => {
        for (const v of vals) {
          const s = norm(v)
          if (s) return s
        }
        return ''
      }
      const humanizeId = (raw: string): string =>
        norm(raw)
          .replace(/^#/, '')
          .replace(/^reg_/i, '')
          .replace(/[_-]+/g, ' ')
          .replace(/([a-z])([A-Z])/g, '$1 $2')
          .trim()

      const isErrorLabelNode = (el: Element | null): boolean => {
        if (!el) return true
        const id = el.id || ''
        const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''
        return /(^|\s)(error|invalid-feedback|form-error|text-danger)(\s|$)/i.test(cls) || /-error$/i.test(id)
      }

      const isCollapsedAncestor = (el: Element): boolean => {
        let cur: Element | null = el.parentElement
        let hops = 0
        while (cur && cur !== document.body && hops < 8) {
          const s = window.getComputedStyle(cur)
          const r = cur.getBoundingClientRect()
          if (
            s.display === 'none' ||
            s.visibility === 'hidden' ||
            parseFloat(s.opacity || '1') <= 0.05 ||
            ((s.overflow === 'hidden' || s.overflowY === 'hidden') && (r.height <= 1 || r.width <= 1))
          ) {
            return true
          }
          cur = cur.parentElement
          hops++
        }
        return false
      }

      const isVis = (el: Element): boolean => {
        if (el.matches('select.select2-hidden-accessible')) return true
        const s = window.getComputedStyle(el)
        if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
          return false
        }
        const r = el.getBoundingClientRect()
        if (r.width <= 1 || r.height <= 1) return false
        return !isCollapsedAncestor(el)
      }

      const isDialogVis = (el: Element): boolean => {
        if (!isVis(el)) return false
        if (el.getAttribute('aria-hidden') === 'true') return false
        const r = el.getBoundingClientRect()
        return r.width > 160 && r.height > 100 && r.bottom > 0 && r.top < window.innerHeight
      }

      const pickTopDialog = (list: Element[]): Element | null => {
        if (list.length === 0) return null
        let best = list[list.length - 1]
        let bestZ = -Infinity
        for (let i = 0; i < list.length; i++) {
          const el = list[i]
          const z = parseInt(window.getComputedStyle(el).zIndex || '0', 10)
          const effZ = Number.isFinite(z) ? z : 0
          if (effZ >= bestZ) {
            bestZ = effZ
            best = el
          }
        }
        return best
      }

      const findActiveDialog = (): Element | null => {
        if (!withSummary) return null
        const explicitSel = [
          '[role="dialog"][aria-modal="true"]',
          '[role="alertdialog"]',
          'dialog[open]',
          '.jconfirm.jconfirm-open',
          '.modal.show',
          '.modal.in',
          '.modal[style*="display: block"]',
          '.modal[style*="display:block"]',
          '.ui-dialog',
          '[data-state="open"][role="dialog"]',
          '[class*="drawer" i][data-state="open"]',
          '.offcanvas.show',
        ].join(',')

        const explicitList = Array.from(document.querySelectorAll(explicitSel)).filter(isDialogVis)
        if (explicitList.length > 0) return pickTopDialog(explicitList)

        const cropperHost = Array.from(
          document.querySelectorAll('.croppie-container, .cropper-container, [id*="crop" i][class*="modal" i]')
        ).find(isVis)
        if (cropperHost) {
          const modalWrap = cropperHost.closest('.modal, [role="dialog"], [class*="modal" i], [class*="popup" i]')
          if (modalWrap && isDialogVis(modalWrap)) return modalWrap
        }

        const fixedDialogs = Array.from(
          document.querySelectorAll('[role="dialog"], .modal, [class*="modal" i], [class*="popup" i], [class*="apply" i], [class*="dialog" i]')
        ).filter((el) => {
          if (!isDialogVis(el)) return false
          const s = window.getComputedStyle(el)
          const r = el.getBoundingClientRect()
          const z = parseInt(s.zIndex || '0', 10)
          if (parseFloat(s.opacity || '1') <= 0.2) return false
          if (el.matches('[role="dialog"], .modal') && (s.position === 'fixed' || z >= 50)) return true
          if (s.position === 'fixed' && r.width > 240 && r.height > 180) {
            const ctrlCount = Array.from(el.querySelectorAll('input:not([type="hidden"]), select, textarea, button')).filter(isVis).length
            return ctrlCount >= 2
          }
          return false
        })
        return pickTopDialog(fixedDialogs)
      }

      const activeDialog = findActiveDialog()

      const floatingPopupSelector = [
        '[role="listbox"]',
        '[role="menu"]',
        '[data-radix-popper-content-wrapper]',
        '.select2-container--open',
        '.MuiPopover-root',
        '.MuiPopper-root',
        '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
        '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)',
        '.dropdown-menu.show',
        '.flatpickr-calendar.open',
      ].join(',')

      const visiblePopups = Array.from(document.querySelectorAll(floatingPopupSelector)).filter(isVis)

      for (const prev of Array.from(document.querySelectorAll('[data-agent-id]'))) {
        prev.removeAttribute('data-agent-id')
      }

      const interactiveSelector = [
        'a[href]',
        'button',
        'input',
        'select',
        'textarea',
        '[contenteditable="true"]',
        '[role="button"]',
        '[role="link"]',
        '[role="tab"]',
        '[role="combobox"]',
        '[role="listbox"]',
        '[role="option"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="switch"]',
        '[role="menuitem"]',
        '[tabindex]:not([tabindex="-1"])',
        '[onclick]',
        '[data-toggle]',
        '[data-bs-toggle]',
        'summary',
      ].join(',')

      const seen = new Set<Element>()
      const candidates: Array<{ el: Element; fromPopup: boolean }> = []

      const collect = (root: Element | ShadowRoot | null, fromPopup: boolean) => {
        if (!root) return
        for (const el of Array.from(root.querySelectorAll('*'))) {
          if (el.shadowRoot) collect(el.shadowRoot, fromPopup)
          if (seen.has(el)) continue
          if (!isVis(el)) continue
          const style = window.getComputedStyle(el)
          const matchesInteractive = el.matches(interactiveSelector)
          const hasVisibleNestedControl = Array.from(
            el.querySelectorAll('a, button, select, textarea, input:not([type="hidden"])')
          ).some(isVis)
          const isPointerControl =
            !matchesInteractive &&
            (el.tagName === 'DIV' || el.tagName === 'SPAN' || el.tagName === 'LABEL' || el.tagName === 'LI') &&
            (style.cursor === 'pointer' ||
              (el.tagName === 'LABEL' &&
                !isErrorLabelNode(el) &&
                (Boolean(el.getAttribute('for')) ||
                  Boolean(el.querySelector('input[type="checkbox"], input[type="radio"], input[type="file"]'))))) &&
            el.children.length <= 3 &&
            !hasVisibleNestedControl
          if (matchesInteractive || isPointerControl) {
            seen.add(el)
            candidates.push({ el, fromPopup })
          }
        }
      }

      for (const pop of visiblePopups) collect(pop, true)
      const scanRoot = activeDialog || document.body || document.documentElement
      collect(scanRoot, false)

      // Detect hidden <input type="file"> ONLY when its field container is visible (prevents hidden wizard step leakage)
      const fileTriggerMap = new Map<Element, string>()
      if (scanRoot) {
        for (const fileInp of Array.from(scanRoot.querySelectorAll('input[type="file"]'))) {
          if (isVis(fileInp)) continue
          const group =
            fileInp.closest(
              '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .col, section, fieldset'
            ) || fileInp.parentElement
          if (!group || !isVis(group) || isCollapsedAncestor(group)) continue

          const idAttr = fileInp.id || ''
          const forLblNode = idAttr ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`) : null
          const groupLabel = firstNonEmpty(
            forLblNode && !isErrorLabelNode(forLblNode) ? forLblNode.textContent : '',
            group.querySelector('label:not(.error), h4, h5, h6, p')?.textContent,
            fileInp.getAttribute('aria-label'),
            humanizeId(fileInp.getAttribute('name') || idAttr),
            'Upload File'
          ).slice(0, 70)

          const visibleTrigger =
            (forLblNode && isVis(forLblNode) ? forLblNode : null) ||
            fileInp.closest('label') ||
            Array.from(
              group.querySelectorAll(
                'button, label, [role="button"], [class*="upload" i], [class*="camera" i], [class*="avatar" i], [class*="pic" i], i, svg'
              )
            ).find((n) => n !== fileInp && isVis(n)) ||
            null

          if (visibleTrigger && isVis(visibleTrigger)) {
            fileTriggerMap.set(visibleTrigger, groupLabel)
            if (!seen.has(visibleTrigger)) {
              seen.add(visibleTrigger)
              candidates.push({ el: visibleTrigger, fromPopup: false })
            }
          } else if (!seen.has(fileInp)) {
            seen.add(fileInp)
            fileTriggerMap.set(fileInp, groupLabel)
            candidates.push({ el: fileInp, fromPopup: false })
          }
        }
      }

      const detectRegion = (el: Element, fromPopup: boolean): ElementRegion => {
        if (fromPopup || el.closest(floatingPopupSelector)) return 'popup'
        if (activeDialog && activeDialog.contains(el)) return 'modal'
        if (el.closest('[role="tablist"], .nav-tabs, .nav-pills')) return 'tabs'
        if (el.closest('footer, [role="contentinfo"], #footer, .footer')) return 'footer'
        if (el.closest('aside, [role="complementary"], .sidebar, #sidebar, [class*="sidebar" i]')) {
          return 'sidebar'
        }
        if (el.closest('header, [role="banner"], .navbar, nav.top-nav, #header')) return 'header'
        const navAncestor = el.closest('nav')
        if (navAncestor) {
          const r = navAncestor.getBoundingClientRect()
          return r.height > r.width * 1.3 ? 'sidebar' : 'header'
        }
        return 'main'
      }

      const buckets: Record<ElementRegion, Element[]> = {
        popup: [],
        modal: [],
        main: [],
        tabs: [],
        sidebar: [],
        header: [],
        footer: [],
      }

      for (const { el, fromPopup } of candidates) {
        buckets[detectRegion(el, fromPopup)].push(el)
      }

      const isPriorityFormControl = (el: Element): boolean => {
        const tag = el.tagName.toLowerCase()
        if (tag === 'select' || tag === 'textarea') return true
        if (tag === 'input') return (el.getAttribute('type') || '').toLowerCase() !== 'hidden'
        if (tag === 'button' || el.getAttribute('role') === 'button') {
          const txt = norm((el as HTMLInputElement).value || el.textContent || '')
          if (/\b(preview|next|continue|submit|register|save|create|confirm|apply|add\s*image|crop)\b/i.test(txt)) {
            return true
          }
        }
        return fileTriggerMap.has(el)
      }

      const sortMainSmart = (list: Element[]) =>
        list.slice().sort((a, b) => {
          const pa = isPriorityFormControl(a) ? 0 : 1
          const pb = isPriorityFormControl(b) ? 0 : 1
          if (pa !== pb) return pa - pb
          const ra = a.getBoundingClientRect()
          const rb = b.getBoundingClientRect()
          const va = ra.bottom > 0 && ra.top < window.innerHeight ? 0 : 1
          const vb = rb.bottom > 0 && rb.top < window.innerHeight ? 0 : 1
          return va - vb
        })

      const sortInViewFirst = (list: Element[]) =>
        list.slice().sort((a, b) => {
          const ra = a.getBoundingClientRect()
          const rb = b.getBoundingClientRect()
          const va = ra.bottom > 0 && ra.top < window.innerHeight ? 0 : 1
          const vb = rb.bottom > 0 && rb.top < window.innerHeight ? 0 : 1
          return va - vb
        })

      const orderedWithRegion: Array<{ el: Element; region: ElementRegion }> = []
      const pushBucket = (reg: ElementRegion, limit: number, smart = false) => {
        const sorted = smart ? sortMainSmart(buckets[reg]) : sortInViewFirst(buckets[reg])
        for (const el of sorted.slice(0, limit)) {
          orderedWithRegion.push({ el, region: reg })
        }
      }

      pushBucket('popup', 40)
      if (activeDialog) {
        for (const el of buckets.modal.slice(0, 110)) {
          orderedWithRegion.push({ el, region: 'modal' })
        }
      } else {
        pushBucket('tabs', 20)
        pushBucket('main', 100, true)
        pushBucket('sidebar', 20)
        pushBucket('header', 15)
        pushBucket('footer', 15)
      }

      const extractIconName = (el: Element): string | undefined => {
        const svg = el.querySelector('svg')
        const svgTitle = norm(svg?.querySelector('title')?.textContent || '')
        if (svgTitle) return svgTitle.slice(0, 30)
        const dataIcon = svg?.getAttribute('data-icon') || svg?.getAttribute('aria-label') || ''
        if (dataIcon) return norm(dataIcon).slice(0, 30)
        const iconNode = el.querySelector('i[class], svg[class], span[class*="icon" i], span[class*="fa-" i]')
        const cls =
          iconNode && typeof (iconNode as HTMLElement).className === 'string'
            ? (iconNode as HTMLElement).className
            : ''
        const m = cls.match(/\b(?:fa|bi|mdi|ti|lucide|icon)-([a-z0-9-]+)\b/i)
        return m ? m[1].toLowerCase() : undefined
      }

      const extractRowContext = (el: Element): string | undefined => {
        const tr = el.closest('tr')
        if (!tr) return undefined
        const cells = Array.from(tr.querySelectorAll('td'))
          .map((td) => norm(td.textContent || '').slice(0, 28))
          .filter((t) => t.length > 0 && !/^(edit|delete|view|actions?)$/i.test(t))
          .slice(0, 2)
        return cells.length ? cells.join(' | ').slice(0, 56) : undefined
      }

      const extractInlineError = (el: Element): string | undefined => {
        const desc = el.getAttribute('aria-describedby')
        if (desc) {
          for (const lid of desc.split(/\s+/)) {
            const node = document.getElementById(lid)
            if (node && isVis(node)) {
              const t = norm(node.textContent || '')
              if (t.length >= 3 && t.length <= 120) return t
            }
          }
        }
        const group = el.closest('.form-group, .field, .mb-3, .input-group, fieldset')
        if (group) {
          const errNode = group.querySelector(
            '.invalid-feedback, .error-message, .form-error, label.error, .help-block, [role="alert"], small.text-danger, p.text-danger, [class*="text-red-"]'
          )
          if (errNode && isVis(errNode)) {
            const t = norm(errNode.textContent || '')
            if (t.length >= 3 && t.length <= 120) return t
          }
        }
        return undefined
      }

      const elements: ObservedElement[] = []
      const sigCounts = new Map<string, number>()
      let idx = initIdx

      for (const { el, region } of orderedWithRegion) {
        if (elements.length >= 150) break
        const tag = el.tagName.toLowerCase()
        const typeAttr = (el.getAttribute('type') || '').toLowerCase()
        const isFileTrigger = fileTriggerMap.has(el)
        if (tag === 'input' && typeAttr === 'hidden') continue
        if (tag === 'input' && typeAttr === 'file' && !isVis(el) && !isFileTrigger) continue

        if (el.classList.contains('ui-dialog-titlebar-close')) {
          const rClose = el.getBoundingClientRect()
          if (rClose.width < 10 || rClose.height < 10 || !isVis(el)) continue
        }

        const rect = el.getBoundingClientRect()
        const inView =
          isFileTrigger ||
          (rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            rect.right > 0 &&
            rect.left < window.innerWidth)

        let occluded = false
        if (inView && !el.matches('select.select2-hidden-accessible') && !(tag === 'input' && typeAttr === 'file')) {
          const cx = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2))
          const cy = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2))
          const topEl = document.elementFromPoint(cx, cy)
          occluded = Boolean(topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el))
        }

        const roleAttr = el.getAttribute('role') || ''
        const isContentEditable = el.getAttribute('contenteditable') === 'true'
        const isInputButton = tag === 'input' && ['submit', 'button', 'reset'].includes(typeAttr)

        const role = isFileTrigger
          ? 'file'
          : roleAttr ||
            (isContentEditable
              ? 'textbox'
              : tag === 'a'
                ? 'link'
                : tag === 'button' || isInputButton
                  ? 'button'
                  : tag === 'select'
                    ? 'combobox'
                    : tag === 'textarea'
                      ? 'textbox'
                      : tag === 'input' && typeAttr === 'checkbox'
                        ? 'checkbox'
                        : tag === 'input' && typeAttr === 'radio'
                          ? 'radio'
                          : tag === 'input' && typeAttr === 'file'
                            ? 'file'
                            : tag === 'input'
                              ? 'textbox'
                              : tag)

        let widget: ElementWidget | undefined
        if (isFileTrigger) widget = 'file_trigger'
        else if (isContentEditable) widget = 'richtext'
        else if (tag === 'select') widget = 'native_select'
        else if (roleAttr === 'combobox' || el.getAttribute('aria-haspopup') === 'listbox') widget = 'custom_select'
        else if (roleAttr === 'switch') widget = 'switch'
        else if (tag === 'textarea') widget = 'textarea'
        else if (tag === 'input' && !isInputButton) {
          if (typeAttr === 'date' || typeAttr === 'datetime-local' || /datepicker/i.test(String(el.className || ''))) {
            widget = 'date'
          } else if (typeAttr === 'checkbox') widget = 'checkbox'
          else if (typeAttr === 'radio') widget = 'radio'
          else if (typeAttr === 'file') widget = 'file'
          else if (typeAttr === 'password') widget = 'password'
          else if (typeAttr === 'email') widget = 'email'
          else if (typeAttr === 'number') widget = 'number'
          else if (typeAttr === 'search') widget = 'search'
          else widget = 'text'
        }

        const inp = el as HTMLInputElement
        const idAttr = el.id || ''

        const forLabelNodes = idAttr
          ? Array.from(document.querySelectorAll(`label[for="${CSS.escape(idAttr)}"]`))
          : []
        const forLabel = firstNonEmpty(
          ...forLabelNodes.filter((n) => !isErrorLabelNode(n)).map((n) => n.textContent)
        )

        const closestLbl = el.closest('label')
        const parentLabel = closestLbl && !isErrorLabelNode(closestLbl) ? norm(closestLbl.textContent) : ''

        const siblingOrWrapperLabel =
          !forLabel && !parentLabel && tag === 'input' && (typeAttr === 'checkbox' || typeAttr === 'radio')
            ? firstNonEmpty(
                el.nextElementSibling?.tagName === 'LABEL' && !isErrorLabelNode(el.nextElementSibling)
                  ? el.nextElementSibling.textContent
                  : '',
                el.parentElement &&
                  el.parentElement.querySelectorAll('input, select, textarea').length === 1
                  ? firstNonEmpty(
                      el.parentElement.querySelector('label:not(.error)')?.textContent,
                      el.parentElement.textContent
                    )
                  : ''
              )
            : ''

        let containerLabel = ''
        if (!forLabel && !parentLabel && (tag === 'input' || tag === 'textarea' || tag === 'select' || isContentEditable)) {
          const group = el.closest('.form-group, .field, .mb-3, .input-group, fieldset, td')
          if (group && group.querySelectorAll('input:not([type="hidden"]), select, textarea').length <= 2) {
            const lbl = group.querySelector('label:not(.error), .form-label, .control-label')
            if (lbl && !isErrorLabelNode(lbl)) containerLabel = norm(lbl.textContent)
          } else if (
            el.parentElement &&
            el.parentElement.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 1
          ) {
            const lbl = el.parentElement.querySelector('label:not(.error)')
            if (lbl && !isErrorLabelNode(lbl)) containerLabel = norm(lbl.textContent)
          }
        }

        const rawPlaceholder = el.getAttribute('placeholder') || inp.placeholder || ''
        const safePlaceholder =
          rawPlaceholder && !/^[•*·.\-\s]+$/.test(rawPlaceholder.trim())
            ? norm(rawPlaceholder)
            : ''
        const iconName = extractIconName(el)
        const ariaLabelledByText = (el.getAttribute('aria-labelledby') || '')
          .split(/\s+/)
          .filter(Boolean)
          .map((lid) => norm(document.getElementById(lid)?.textContent || ''))
          .filter(Boolean)
          .join(' ')

        const name = firstNonEmpty(
          isFileTrigger ? fileTriggerMap.get(el) : '',
          el.getAttribute('aria-label'),
          ariaLabelledByText,
          el.getAttribute('title'),
          isInputButton ? inp.value : '',
          forLabel,
          parentLabel,
          siblingOrWrapperLabel,
          containerLabel,
          safePlaceholder,
          tag === 'select' ? (el as HTMLSelectElement).options[0]?.text : el.textContent,
          humanizeId(inp.name || ''),
          humanizeId(idAttr),
          iconName ? `icon:${iconName}` : ''
        ).slice(0, 80)

        const required =
          el.hasAttribute('required') ||
          el.getAttribute('aria-required') === 'true' ||
          /\*/.test(String(name || forLabel || parentLabel || containerLabel || rawPlaceholder || ''))

        const inlineError =
          tag === 'input' || tag === 'textarea' || tag === 'select' || isContentEditable
            ? extractInlineError(el)
            : undefined

        const rowContext =
          role === 'button' || role === 'link' || role === 'checkbox'
            ? extractRowContext(el)
            : undefined

        const hasUploadedImg = Boolean(
          el.querySelector('img[src^="data:image"], img[src^="blob:"]') ||
            el.parentElement?.querySelector('img[src^="data:image"], img[src^="blob:"]') ||
            el.closest('.form-group, .upload-box, .avatar-upload, .profile-pic')?.querySelector(
              'img[src^="data:image"], img[src^="blob:"]'
            ) ||
            (tag === 'input' && typeAttr === 'file' && Boolean(inp.value))
        )
        const hintParts = [
          hasUploadedImg ? 'uploaded=true' : '',
          idAttr ? `#${idAttr}` : '',
          typeof el.className === 'string' ? norm(el.className).slice(0, 50) : '',
          el.getAttribute('href') || '',
          el.getAttribute('data-action') || '',
          iconName ? `icon:${iconName}` : '',
        ]
          .filter(Boolean)
          .join(' ')
          .slice(0, 120)

        const isNative = ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)
        const hasAriaOrTab = Boolean(
          roleAttr || el.hasAttribute('tabindex') || el.hasAttribute('onclick') || isContentEditable || isFileTrigger
        )
        const nonSemantic = !isNative && !hasAriaOrTab

        const agentId = `e${idx++}`
        el.setAttribute('data-agent-id', agentId)

        const baseSig = `${region}|${role}|${name}${rowContext ? `|${rowContext}` : ''}`
        const occ = (sigCounts.get(baseSig) || 0) + 1
        sigCounts.set(baseSig, occ)

        const isPwd = tag === 'input' && typeAttr === 'password'
        const val =
          tag === 'select'
            ? (el as HTMLSelectElement).options[(el as HTMLSelectElement).selectedIndex]?.text?.trim()
            : isContentEditable
              ? norm(el.textContent || '').slice(0, 200)
              : tag === 'input' && !isInputButton
                ? isPwd
                  ? inp.value
                    ? '[password filled]'
                    : ''
                  : inp.value.slice(0, 260)
                : tag === 'textarea'
                  ? inp.value.slice(0, 260)
                  : undefined

        const allSelectOpts =
          tag === 'select'
            ? Array.from((el as HTMLSelectElement).options)
                .map((o) => norm(o.text || o.value).slice(0, 40))
                .filter((t) => t && !/^(select|choose|--)/i.test(t))
            : []
        const options = allSelectOpts.length ? allSelectOpts.slice(0, 25) : undefined
        const optionsCount = tag === 'select' ? allSelectOpts.length : undefined
        const awaitingParent = tag === 'select' && allSelectOpts.length === 0

        const forId = tag === 'label' ? el.getAttribute('for') || '' : ''
        const linkedInput = (
          tag === 'label'
            ? (forId ? document.getElementById(forId) : null) ||
              el.querySelector('input[type="checkbox"], input[type="radio"]')
            : null
        ) as HTMLInputElement | null
        const clsStr = typeof el.className === 'string' ? norm(el.className) : ''
        const parentClsStr =
          typeof el.parentElement?.className === 'string' ? norm(el.parentElement.className) : ''
        const hasActiveClass =
          /(^|\s)(active|selected|checked|is-active|is-selected|is-checked)(\s|$)/i.test(
            `${clsStr} ${parentClsStr}`
          ) ||
          el.getAttribute('data-selected') === 'true' ||
          el.getAttribute('data-checked') === 'true'

        const resolvedChecked =
          typeAttr === 'checkbox' || typeAttr === 'radio'
            ? inp.checked
            : linkedInput && (linkedInput.type === 'checkbox' || linkedInput.type === 'radio')
              ? linkedInput.checked
              : el.hasAttribute('aria-checked')
                ? el.getAttribute('aria-checked') === 'true'
                : el.hasAttribute('aria-pressed')
                  ? el.getAttribute('aria-pressed') === 'true'
                  : undefined
        const resolvedSelected = el.hasAttribute('aria-selected')
          ? el.getAttribute('aria-selected') === 'true'
          : (tag === 'label' || role === 'tab' || role === 'option') && !linkedInput && hasActiveClass
            ? true
            : undefined

        const toggleCls =
          tag === 'label' ||
          ['checkbox', 'radio', 'option', 'tab', 'switch'].includes(role) ||
          el.hasAttribute('aria-pressed') ||
          el.hasAttribute('aria-checked')
            ? [
                clsStr,
                el.getAttribute('aria-pressed') || '',
                el.getAttribute('aria-checked') || '',
                el.getAttribute('aria-selected') || '',
                el.getAttribute('data-state') || '',
              ]
                .filter(Boolean)
                .join('|')
            : undefined

        elements.push({
          id: agentId,
          tag,
          role,
          name,
          region,
          inView,
          ...(widget ? { widget } : {}),
          ...(required ? { required: true } : {}),
          ...(inlineError ? { inlineError } : {}),
          ...(rowContext ? { rowContext } : {}),
          ...(iconName ? { iconName } : {}),
          state: {
            enabled:
              !(inp as any).disabled &&
              el.getAttribute('aria-disabled') !== 'true' &&
              !el.classList.contains('disabled') &&
              window.getComputedStyle(el).pointerEvents !== 'none',
            ...(resolvedChecked !== undefined ? { checked: resolvedChecked } : {}),
            ...(el.hasAttribute('aria-expanded')
              ? { expanded: el.getAttribute('aria-expanded') === 'true' }
              : {}),
            ...(resolvedSelected !== undefined ? { selected: resolvedSelected } : {}),
            ...(val !== undefined ? { value: val } : {}),
          },
          inDialog: region === 'modal' || region === 'popup',
          occluded,
          nonSemantic,
          ...(options ? { options } : {}),
          ...(optionsCount !== undefined ? { optionsCount } : {}),
          ...(awaitingParent ? { awaitingParent: true } : {}),
          ...(fPath.length ? { framePath: fPath } : {}),
          ...(hintParts ? { actionHint: hintParts } : {}),
          ...(toggleCls ? { toggleCls } : {}),
          sig: `${baseSig}|${occ}`,
        })
      }

      if (!withSummary) {
        return {
          elements,
          nextIdx: idx,
          url: window.location.href,
          pathname: `${window.location.pathname}${window.location.search}`,
          title: document.title,
          pageType: 'landing' as PageType,
          activeNav: undefined as string | undefined,
          activeTab: undefined as string | undefined,
          breadcrumbs: [] as string[],
          wizardStep: undefined as string | undefined,
          headings: [] as string[],
          dialogs: [] as Array<{ title: string; closeId?: string; confirmId?: string; confirmLabel?: string }>,
          hasFloatingPopup: visiblePopups.length > 0,
          alerts: [] as string[],
          forms: [] as ObservedFormSummary[],
          tables: [] as Array<{
            id: string
            name: string
            columns: string[]
            rowCount: number
            sampleRows: string[][]
          }>,
          brokenImages: [] as Array<{ src: string; alt: string }>,
          uploadedPreviewSig: '',
          formState: [] as string[],
          pager: '',
          hasCanvasOrSvgChart: false,
        }
      }

      const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
        .filter(isVis)
        .map((h) => norm(h.textContent || '').slice(0, 80))
        .filter(Boolean)
        .slice(0, 12)

      const alertSet = new Set<string>()
      for (const node of Array.from(
        document.querySelectorAll(
          '[role="alert"], [role="status"], .alert, .toast, .toast-message, .swal2-html-container, .invalid-feedback, .help-block, label.error, .error-message, .form-error, small.text-danger, p.text-danger, div.text-danger, [class*="text-red-"]'
        )
      )) {
        if (!isVis(node) || node.children.length > 2) continue
        if (node.closest('button, a')) continue
        const txt = norm(node.textContent || '')
        if (txt.length >= 4 && txt.length <= 140 && !/^[*\s]+$/.test(txt)) {
          alertSet.add(txt)
        }
        if (alertSet.size >= 12) break
      }
      const alerts = Array.from(alertSet)

      const NEXT_OR_SUBMIT_RE =
        /\b(preview|next|continue|submit|register|save|create|login|log\s*in|sign\s*in|sign\s*up|apply|confirm)\b/i
      const OAUTH_RE = /\b(google|facebook|apple|github|microsoft|linkedin)\b/i

      const isMissingControl = (e: ObservedElement): boolean => {
        if (!e.required || !e.state.enabled) return false
        if (e.role === 'file' || e.widget === 'file_trigger') {
          return !e.actionHint?.includes('uploaded=true')
        }
        if (e.role === 'checkbox' || e.role === 'radio') return !e.state.checked
        const val = (e.state.value || '').trim()
        return !val || /^(select|choose|--)/i.test(val)
      }

      const forms: ObservedFormSummary[] = Array.from(document.querySelectorAll('form'))
        .filter(isVis)
        .slice(0, 5)
        .map((f, fIdx) => {
          const taggedInForm = elements.filter((e) => {
            const domNode = document.querySelector(`[data-agent-id="${e.id}"]`)
            return Boolean(domNode && f.contains(domNode))
          })
          const formInputEls = taggedInForm.filter((e) =>
            ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
          )
          const missingRequired = formInputEls
            .filter(isMissingControl)
            .map((e) => ({ id: e.id, name: e.name || e.id }))
            .slice(0, 15)
          const requiredCount = formInputEls.filter((e) => e.required).length

          const btnCandidates = taggedInForm.filter(
            (e) =>
              (e.role === 'button' || e.role === 'link') &&
              !OAUTH_RE.test(e.name) &&
              NEXT_OR_SUBMIT_RE.test(e.name)
          )
          const primaryBtn =
            btnCandidates.find((b) =>
              document.querySelector(`[data-agent-id="${b.id}"]`)?.matches('button[type="submit"], input[type="submit"]')
            ) || btnCandidates[btnCandidates.length - 1]

          return {
            id: f.id || `form-${fIdx + 1}`,
            fields: formInputEls.map((e) => e.name || e.id).slice(0, 20),
            requiredCount,
            unfilledRequiredIds: missingRequired.map((m) => m.id),
            missingRequired,
            submitId: primaryBtn?.id,
            ...(primaryBtn
              ? { nextBtn: { id: primaryBtn.id, name: primaryBtn.name, enabled: primaryBtn.state.enabled } }
              : {}),
          }
        })

      if (forms.length === 0) {
        const mainInputs = elements.filter(
          (e) =>
            (e.region === 'main' || e.region === 'modal') &&
            ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
        )
        const mainNextBtn = elements.find(
          (e) =>
            (e.region === 'main' || e.region === 'modal') &&
            e.role === 'button' &&
            !OAUTH_RE.test(e.name) &&
            NEXT_OR_SUBMIT_RE.test(e.name)
        )
        if (mainInputs.length >= 2 || mainNextBtn) {
          const missingRequired = mainInputs
            .filter(isMissingControl)
            .map((e) => ({ id: e.id, name: e.name || e.id }))
            .slice(0, 15)
          forms.push({
            id: 'page-form',
            fields: mainInputs.map((e) => e.name || e.id).slice(0, 20),
            requiredCount: mainInputs.filter((e) => e.required).length,
            unfilledRequiredIds: missingRequired.map((m) => m.id),
            missingRequired,
            submitId: mainNextBtn?.id,
            ...(mainNextBtn
              ? { nextBtn: { id: mainNextBtn.id, name: mainNextBtn.name, enabled: mainNextBtn.state.enabled } }
              : {}),
          })
        }
      }

      const tables = Array.from(document.querySelectorAll('table'))
        .filter(isVis)
        .slice(0, 4)
        .map((t, tIdx) => {
          const cols = Array.from(t.querySelectorAll('thead th'))
            .map((th) => norm(th.textContent || '').slice(0, 40))
            .filter(Boolean)
          const bodyRows = Array.from(t.querySelectorAll('tbody tr')).filter(isVis)
          const sampleRows = bodyRows.slice(0, 3).map((tr) =>
            Array.from(tr.querySelectorAll('td'))
              .slice(0, 6)
              .map((td) => norm(td.textContent || '').slice(0, 40))
          )
          return {
            id: t.id || `t${tIdx + 1}`,
            name: t.getAttribute('aria-label') || `Table ${tIdx + 1}`,
            columns: cols,
            rowCount: bodyRows.length,
            sampleRows,
          }
        })

      const brokenImages = Array.from(document.querySelectorAll('img'))
        .filter((img) => isVis(img) && (!img.complete || img.naturalWidth === 0))
        .slice(0, 10)
        .map((img) => ({ src: (img.src || '').slice(0, 160), alt: img.alt || '' }))

      // Track visible cropped/uploaded image previews so saving a crop modal always updates fingerprint
      const uploadedPreviewSig = Array.from(
        document.querySelectorAll('img[src^="data:image"], img[src^="blob:"]')
      )
        .filter(isVis)
        .map((img) => {
          const s = img.getAttribute('src') || ''
          return `${s.length}:${s.slice(-24)}`
        })
        .slice(0, 6)
        .join('|')

      const activeNavNode = document.querySelector(
        'nav [aria-current="page"], aside .active, .sidebar .active, nav a.active'
      )
      const activeNav = activeNavNode ? norm(activeNavNode.textContent || '').slice(0, 50) : undefined

      const activeTabNode = document.querySelector(
        '[role="tab"][aria-selected="true"], .nav-tabs .active, .nav-pills .active'
      )
      const activeTab = activeTabNode ? norm(activeTabNode.textContent || '').slice(0, 50) : undefined

      const breadcrumbs = Array.from(
        document.querySelectorAll('nav[aria-label*="breadcrumb" i] li, .breadcrumb li, .breadcrumb a')
      )
        .filter(isVis)
        .map((b) => norm(b.textContent || '').slice(0, 40))
        .filter(Boolean)
        .slice(0, 6)

      const stepEl = document.querySelector('[aria-current="step"], .stepper .active, .step.active')
      const bodyStepMatch = (document.body?.innerText || '')
        .slice(0, 1500)
        .match(/\bstep\s+\d+\s+of\s+\d+\b/i)
      const wizardStep = bodyStepMatch
        ? bodyStepMatch[0]
        : stepEl
          ? norm(stepEl.textContent || '').slice(0, 50)
          : undefined

      const closeEl = activeDialog
        ? Array.from(activeDialog.querySelectorAll('button, [role="button"], a, span, div')).find((b) => {
            if (!isVis(b) || !b.getAttribute('data-agent-id')) return false
            if (b.classList.contains('ui-dialog-titlebar-close')) return false
            const label = norm(`${b.getAttribute('aria-label') || ''} ${b.textContent || ''} ${b.id || ''}`)
            return /^(\s*(×|✕|x|close|cancel|dismiss)\s*)$/i.test(label) || /closebutton/i.test(b.id || '')
          })
        : null

      const confirmEl = activeDialog
        ? Array.from(activeDialog.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"], a.btn')).find((b) => {
            if (!isVis(b) || !b.getAttribute('data-agent-id') || b === closeEl) return false
            const label = norm(`${(b as HTMLInputElement).value || ''} ${b.textContent || ''}`)
            return /\b(add\s*image|crop|save|apply|upload|confirm|done|ok|submit|login|continue)\b/i.test(label)
          })
        : null

      const dialogs = activeDialog
        ? [
            {
              title: norm(
                activeDialog.querySelector('h1,h2,h3,h4,.modal-title,.jconfirm-title')?.textContent ||
                  'Dialog'
              ).slice(0, 80),
              closeId: closeEl?.getAttribute('data-agent-id') || undefined,
              confirmId: confirmEl?.getAttribute('data-agent-id') || undefined,
              confirmLabel: confirmEl
                ? norm((confirmEl as HTMLInputElement).value || confirmEl.textContent || '').slice(0, 40)
                : undefined,
            },
          ]
        : []

      const hasCanvasOrSvgChart = Boolean(
        document.querySelector('canvas, svg[class*="chart" i], [data-chart]')
      )

      const mainElements = elements.filter((e) => e.region === 'main' || e.region === 'modal')
      const visiblePwdCount = mainElements.filter((e) => e.widget === 'password').length
      const visibleSelectOrChoiceCount = mainElements.filter((e) =>
        ['combobox', 'radio', 'checkbox'].includes(e.role)
      ).length
      const visibleInputCount = mainElements.filter((e) =>
        ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
      ).length
      const hasVisibleSubmitOrNext = mainElements.some(
        (e) => (e.role === 'button' || e.role === 'link') && !OAUTH_RE.test(e.name) && NEXT_OR_SUBMIT_RE.test(e.name)
      )
      const isOnboardingOrRegRoute =
        /regist|sign[-_]?up|onboard|apply|wizard|join|create/i.test(
          `${window.location.pathname} ${document.title} ${headings.join(' ')}`
        )
      const hasSearchOrFilter = mainElements.some(
        (e) => e.widget === 'search' || /\b(search|filter)\b/i.test(e.name)
      )

      let pageType: PageType = 'landing'
      if (visiblePwdCount > 0 && visibleInputCount <= 4) {
        pageType = 'auth'
      } else if (
        (visibleSelectOrChoiceCount >= 1 &&
          visibleInputCount <= 3 &&
          (!hasVisibleSubmitOrNext || isOnboardingOrRegRoute)) ||
        (visibleInputCount >= 1 && !hasVisibleSubmitOrNext)
      ) {
        pageType = 'form_progressive'
      } else if (wizardStep && visibleInputCount >= 2) {
        pageType = 'form_wizard'
      } else if (tables.length > 0 && (tables[0].rowCount > 0 || hasSearchOrFilter)) {
        pageType = 'crud_list'
      } else if (forms.length > 0 && visibleInputCount >= 3) {
        pageType = /setting|preference|profile/i.test(window.location.pathname) ? 'settings' : 'form_single'
      } else if (hasCanvasOrSvgChart || /dashboard|overview|analytics/i.test(window.location.pathname)) {
        pageType = 'dashboard'
      } else if (breadcrumbs.length >= 2 && visibleInputCount <= 2) {
        pageType = 'detail_view'
      }

      const formState = Array.from(document.querySelectorAll('input, select, textarea'))
        .filter((x) => {
          const t = ((x as HTMLInputElement).type || '').toLowerCase()
          if (t === 'file') {
            const grp =
              x.closest('.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .col, section, fieldset') ||
              x.parentElement
            return isVis(x) || Boolean(grp && isVis(grp) && !isCollapsedAncestor(grp))
          }
          return isVis(x) || t === 'checkbox' || t === 'radio'
        })
        .map((x) => {
          const f = x as HTMLInputElement
          const filled =
            f.tagName.toLowerCase() === 'select'
              ? ((x as HTMLSelectElement).value ? `1:${(x as HTMLSelectElement).value.slice(0, 30)}` : '0')
              : f.type === 'checkbox' || f.type === 'radio'
                ? f.checked
                  ? '1'
                  : '0'
                : f.type === 'password'
                  ? f.value
                    ? `1:${f.value.length}:${Array.from(f.value).reduce((acc, ch) => acc + ch.charCodeAt(0), 0)}`
                    : '0'
                  : f.value
                    ? '1'
                    : '0'
          return `${f.name || f.id}:${filled}${f.getAttribute('aria-invalid') === 'true' ? '!' : ''}`
        })

      const pagerEl = document.querySelector('.pagination, [aria-label*="pagination" i], .dataTables_paginate')
      const pager = pagerEl ? norm(pagerEl.textContent || '').slice(0, 80) : ''
      const scrollY = Math.round(window.scrollY || document.documentElement.scrollTop || 0)
      const maxScrollY = Math.max(0, Math.round((document.documentElement.scrollHeight || 0) - window.innerHeight))
      const pct = maxScrollY > 0 ? Math.min(100, Math.round((scrollY / maxScrollY) * 100)) : 100
      const atBottom = maxScrollY <= 20 || scrollY >= maxScrollY - 30
      const footerEl = document.querySelector('footer, [role="contentinfo"], #footer, .footer')
      const hasFooter = Boolean(footerEl)
      const footerRect = footerEl ? footerEl.getBoundingClientRect() : null
      const footerInView = Boolean(
        footerRect &&
          footerRect.height > 10 &&
          footerRect.top < window.innerHeight &&
          footerRect.bottom > 0
      )

      const bodyTextSample = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 4000)

      return {
        url: window.location.href,
        pathname: `${window.location.pathname}${window.location.search}`,
        title: document.title,
        pageType,
        activeNav,
        activeTab,
        breadcrumbs,
        wizardStep,
        headings,
        bodyTextSample,
        dialogs,
        hasFloatingPopup: visiblePopups.length > 0,
        alerts,
        forms,
        tables,
        brokenImages,
        uploadedPreviewSig,
        elements,
        nextIdx: idx,
        formState,
        pager,
        hasCanvasOrSvgChart,
        scroll: { scrollY, maxScrollY, pct, atBottom, hasFooter, footerInView },
      }
    },
    { startIdx, framePath, includeSummary }
  )
}

export async function observe(
  page: Page,
  telemetry: TelemetryCollector,
  vault?: SecretVault
): Promise<Observation> {
  await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
  await page.waitForSelector('body', { timeout: 5000 }).catch(() => {})
  await waitForAnimationsSettled(page, 1000)

  const mainFrame = page.mainFrame()
  let mainOrigin = ''
  try {
    mainOrigin = new URL(page.url()).origin
  } catch {
    mainOrigin = ''
  }

  const mainRaw = await observeFrameElements(mainFrame, 1, [], true)
  const allElements: ObservedElement[] = [...mainRaw.elements]
  const crossOriginFrames: string[] = []
  let nextIdx = mainRaw.nextIdx

  for (const frame of page.frames()) {
    if (frame === mainFrame || frame.isDetached()) continue
    let origin = ''
    try {
      origin = new URL(frame.url()).origin
    } catch {
      continue
    }
    if (origin !== mainOrigin) {
      if (!crossOriginFrames.includes(origin)) crossOriginFrames.push(origin)
      continue
    }
    if (allElements.length >= 150) break
    try {
      const fPath = await computeFramePath(frame)
      const sub = await observeFrameElements(frame, nextIdx, fPath, false)
      allElements.push(...sub.elements.slice(0, 150 - allElements.length))
      nextIdx = sub.nextIdx
    } catch {
      // ignore transient detached child frame
    }
  }

  if (vault) {
    for (const el of allElements) {
      if (el.state.value) el.state.value = vault.scrub(el.state.value)
    }
  }

  const telemetrySnap = telemetry.drain()
  const mergedAlerts = [...mainRaw.alerts, ...telemetrySnap.dialogMessages].slice(0, 12)
  const h = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 8)
  const fpSource = JSON.stringify({
    path: mainRaw.pathname,
    wizardStep: mainRaw.wizardStep || '',
    dialogs: mainRaw.dialogs.map((d) => d.title),
    popup: mainRaw.hasFloatingPopup,
    headings: mainRaw.headings.slice(0, 5),
    tables: mainRaw.tables.map((t) => [t.rowCount, h(JSON.stringify(t.sampleRows))]),
    pager: mainRaw.pager,
    scrollBucket: Math.floor((mainRaw.scroll?.scrollY || 0) / 400),
    form: h(mainRaw.formState.join(',')),
    uploadedPreview: mainRaw.uploadedPreviewSig || '',
    alerts: h(mergedAlerts.join('~')),
    els: allElements
      .map(
        (e) =>
          `${e.region}|${e.role}|${e.name}|${e.state.enabled}|${e.state.checked ?? ''}|${e.state.expanded ?? ''}|${e.state.selected ?? ''}|${e.role === 'combobox' || e.role === 'textbox' || e.role === 'file' ? (e.state.value ?? '') : ''}|${e.actionHint?.includes('uploaded=true') ? 'up' : ''}|${e.optionsCount ?? ''}|${e.toggleCls ?? ''}`
      )
      .join(';'),
  })
  const fingerprint = crypto.createHash('sha1').update(fpSource).digest('hex').slice(0, 12)

  const bodyTextSample = vault ? vault.scrub(mainRaw.bodyTextSample || '') : (mainRaw.bodyTextSample || '')

  return {
    url: mainRaw.url,
    pathname: mainRaw.pathname,
    title: mainRaw.title,
    pageType: mainRaw.pageType,
    activeNav: mainRaw.activeNav,
    activeTab: mainRaw.activeTab,
    breadcrumbs: mainRaw.breadcrumbs,
    wizardStep: mainRaw.wizardStep,
    headings: mainRaw.headings,
    bodyTextSample,
    dialogs: mainRaw.dialogs,
    hasFloatingPopup: mainRaw.hasFloatingPopup,
    alerts: mergedAlerts,
    forms: mainRaw.forms,
    tables: mainRaw.tables,
    brokenImages: mainRaw.brokenImages,
    elements: allElements.slice(0, 150),
    formState: mainRaw.formState,
    pager: mainRaw.pager,
    hasCanvasOrSvgChart: mainRaw.hasCanvasOrSvgChart,
    scroll: mainRaw.scroll,
    crossOriginFrames,
    fingerprint,
    telemetry: telemetrySnap,
  }
}

function formatElementLine(e: ObservedElement): string {
  const esc = (s: string) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const flags = [
    e.widget ? `[${e.widget}]` : '',
    e.required ? 'REQUIRED' : '',
    e.awaitingParent ? '[awaiting_parent_selection]' : '',
    !e.inView ? 'below-fold' : '',
    !e.state.enabled ? 'disabled' : '',
    e.occluded ? 'occluded' : '',
    e.nonSemantic ? 'nonSemantic' : '',
    e.state.checked !== undefined ? `checked=${e.state.checked}` : '',
    e.state.expanded !== undefined ? `expanded=${e.state.expanded}` : '',
    e.state.selected !== undefined ? `selected=${e.state.selected}` : '',
    e.state.value !== undefined && e.state.value !== ''
      ? `value="${esc(e.state.value)}"${e.state.value.length > 60 ? ` len=${e.state.value.length}` : ''}`
      : '',
    e.inlineError ? `ERR="${esc(e.inlineError)}"` : '',
    e.rowContext ? `row="${esc(e.rowContext)}"` : '',
    e.iconName ? `icon=${e.iconName}` : '',
    e.actionHint?.includes('uploaded=true') ? 'uploaded' : '',
    e.optionsCount !== undefined ? `optsCount=${e.optionsCount}` : '',
    e.options && e.options.length
      ? `opts=[${e.options.map(esc).join(', ')}]${e.optionsCount && e.optionsCount > e.options.length ? ` (+${e.optionsCount - e.options.length} more)` : ''}`
      : '',
    e.framePath && e.framePath.length ? `frame=${e.framePath.join('>')}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return `  ${e.id} ${e.role} "${esc(e.name)}"${flags ? ` ${flags}` : ''}`
}

export function serializeObservation(obs: Observation): string {
  const esc = (s: string) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const metaBits = [
    `PAGE_TYPE=${obs.pageType}`,
    `URL=${esc(obs.pathname)}`,
    `TITLE="${esc(obs.title)}"`,
    obs.activeNav ? `ACTIVE_NAV="${esc(obs.activeNav)}"` : '',
    obs.activeTab ? `ACTIVE_TAB="${esc(obs.activeTab)}"` : '',
    obs.wizardStep ? `WIZARD="${esc(obs.wizardStep)}"` : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const lines: string[] = [
    metaBits,
    `HEADINGS: ${obs.headings.map(esc).join(' | ') || 'none'}${obs.breadcrumbs.length ? ` · BREADCRUMBS: ${obs.breadcrumbs.map(esc).join(' > ')}` : ''}`,
    ...(obs.pageType === 'form_progressive'
      ? [
          'PROGRESSIVE_GATE: Submit button is not visible yet. Fields reveal step-by-step as you click/fill/select the currently visible controls. Fill the visible empty input(s) first — do NOT run standardChecks or scroll to page footer forms until the Submit button appears.',
        ]
      : []),
    ...(obs.scroll
      ? [
          `SCROLL y=${obs.scroll.scrollY}/${obs.scroll.maxScrollY} (${obs.scroll.pct}%)${
            obs.scroll.atBottom ? ' [at_bottom]' : ''
          }${obs.scroll.footerInView ? ' [footer_in_view]' : obs.scroll.hasFooter ? ' [footer_below]' : ''}`,
        ]
      : []),
    `OVERLAY: ${
      obs.dialogs.length
        ? obs.dialogs
            .map((d) => {
              const bits = [
                d.confirmId ? `confirm=${d.confirmId}${d.confirmLabel ? ` "${esc(d.confirmLabel)}"` : ''}` : '',
                d.closeId ? `close=${d.closeId}` : '',
              ].filter(Boolean)
              return `"${esc(d.title)}"${bits.length ? ` (${bits.join(', ')})` : ''}`
            })
            .join(', ')
        : 'none'
    }${obs.hasFloatingPopup ? ' · OPEN_POPUP=yes' : ''} · ALERTS: ${obs.alerts.map(esc).join(' | ') || 'none'}`,
  ]

  if (obs.crossOriginFrames.length) {
    lines.push(`CROSS_ORIGIN_FRAMES [${obs.crossOriginFrames.join(', ')}]`)
  }
  for (const t of obs.tables) {
    lines.push(
      `TABLE ${t.id} "${esc(t.name)}" cols=[${t.columns.map(esc).join(', ')}] rows=${t.rowCount}${
        t.sampleRows.length ? ` sample=[${t.sampleRows[0].map(esc).join('|')}]` : ''
      }`
    )
  }
  for (const f of obs.forms) {
    if (f.missingRequired.length > 0 || f.nextBtn) {
      const btnPart = f.nextBtn
        ? `next_btn=${f.nextBtn.id} "${esc(f.nextBtn.name)}" [${f.nextBtn.enabled ? 'ENABLED' : 'DISABLED'}]`
        : 'next_btn=none'
      const missPart = f.missingRequired.length
        ? `missing_required=[${f.missingRequired.map((m) => `${m.id} "${esc(m.name)}"`).join(', ')}]`
        : 'missing_required=[]'
      lines.push(`FORM_STATUS ${f.id}: ${btnPart} | ${missPart}`)
    }
  }

  const regionOrder: ElementRegion[] = ['popup', 'modal', 'tabs', 'main', 'sidebar', 'header', 'footer']
  for (const reg of regionOrder) {
    const group = obs.elements.filter((e) => e.region === reg)
    if (!group.length) continue
    lines.push(`[${reg.toUpperCase()}]`)
    for (const e of group) lines.push(formatElementLine(e))
  }

  return lines.join('\n')
}

export function serializeObservationOrDiff(
  curr: Observation,
  _prev: Observation | null,
  _stepsSinceFull: number
): { text: string; isFull: boolean } {
  return { text: serializeObservation(curr), isFull: true }
}

function countFormControls(obs: Observation | null | undefined): number {
  if (!obs) return 0
  return obs.elements.filter((e) =>
    ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
  ).length
}

export function wantsVision(
  visionMode: 'off' | 'on_demand',
  providerHasVision: boolean,
  obs: Observation,
  lastVerdict?: 'met' | 'not_met' | 'unclear',
  opts?: { stepIndex?: number; prevObs?: Observation | null }
): boolean {
  if (visionMode !== 'on_demand' || !providerHasVision) return false
  if (opts?.stepIndex === 0) return true
  if (opts?.prevObs && opts.prevObs.pathname !== obs.pathname) return true
  if (obs.dialogs.length > (opts?.prevObs?.dialogs.length ?? 0)) return true
  if (opts?.prevObs && countFormControls(obs) - countFormControls(opts.prevObs) >= 4) return true
  const hasIconOnlyControls = obs.elements.some(
    (e) => !e.name.trim() && ['button', 'link'].includes(e.role)
  )
  const hasLayoutAnomaly = obs.elements.some((e) => e.occluded)
  return (
    hasIconOnlyControls ||
    obs.hasCanvasOrSvgChart ||
    hasLayoutAnomaly ||
    lastVerdict === 'unclear' ||
    lastVerdict === 'not_met'
  )
}

export async function captureMaskedVisionJpeg(page: Page): Promise<string | undefined> {
  try {
    await waitForAnimationsSettled(page, 800)
    await page
      .evaluate(() => {
        const existing = document.getElementById('__agent_som_layer')
        if (existing) existing.remove()
        const layer = document.createElement('div')
        layer.id = '__agent_som_layer'
        layer.style.cssText =
          'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;'
        const nodes = Array.from(document.querySelectorAll('[data-agent-id]')).slice(0, 80)
        for (const el of nodes) {
          const r = el.getBoundingClientRect()
          if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > window.innerHeight) continue
          const id = el.getAttribute('data-agent-id') || ''
          const tag = document.createElement('span')
          tag.textContent = id
          tag.style.cssText = [
            'position:fixed',
            `left:${Math.max(0, Math.round(r.left))}px`,
            `top:${Math.max(0, Math.round(r.top))}px`,
            'background:#dc2626',
            'color:#ffffff',
            'font:700 10px/1 monospace',
            'padding:1px 3px',
            'border-radius:2px',
            'box-shadow:0 1px 2px rgba(0,0,0,.4)',
          ].join(';')
          layer.appendChild(tag)
        }
        document.documentElement.appendChild(layer)
      })
      .catch(() => {})

    const passwordInputs = page.locator('input[type="password"], [data-secret-masked="true"]')
    const buf = await page.screenshot({
      type: 'jpeg',
      quality: 60,
      fullPage: false,
      mask: [passwordInputs],
    })
    return buf.toString('base64')
  } catch {
    return undefined
  } finally {
    await page
      .evaluate(() => {
        document.getElementById('__agent_som_layer')?.remove()
      })
      .catch(() => {})
  }
}
