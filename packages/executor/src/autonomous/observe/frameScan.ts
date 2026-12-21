// Browser-side frame path resolution and atomic DOM/Shadow-DOM scanner (`frame.evaluate`).
// Edit this file when changing visibility heuristics, modal detection, `[data-agent-id]` stamping, or page structure extraction.
import type { Frame } from 'playwright'
import {
  EXPLICIT_MODAL_SELECTOR,
  FALLBACK_MODAL_SELECTOR,
  type ChallengeInfo,
  type ElementRegion,
  type ElementWidget,
  type EmptySectionGap,
  type FormFieldManifestEntry,
  type FrameScanResult,
  type LayoutIssue,
  type MainContentSummary,
  type ObservedElement,
  type ObservedFormSummary,
  type PageType,
} from './types'

// --- Frame Path Resolution ---

/** Computes the ancestor `iframe` CSS selector chain from the main frame down to a child `frame`. */
export async function computeFramePath(frame: Frame): Promise<string[]> {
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
      await elHandle.dispose().catch(() => { })
    } catch {
      pathParts.unshift('iframe')
    }
    curr = curr.parentFrame()
  }
  return pathParts
}

// --- Frame DOM Scanner ---

/** Scans a single frame in-browser to stamp `[data-agent-id]` controls and extract forms, tables, layout issues, and challenges. */
export async function observeFrameElements(
  frame: Frame,
  startIdx: number,
  framePath: string[],
  includeSummary: boolean,
  detectEmptySections = false,
  expandRegion?: 'main' | 'sidebar' | 'header' | 'footer'
): Promise<FrameScanResult> {
  return frame.evaluate(
    ({
      startIdx: initIdx,
      framePath: fPath,
      includeSummary: withSummary,
      detectEmptySections: scanEmptySections,
      expandRegion: expRegion,
      explicitSel,
      fallbackSel,
    }) => {
      // --- DOM Visibility & Text Helpers ---
      const sentinelDom = (window as any).__sentinelDom
      const queryDeep = (root: Document | Element | ShadowRoot, sel: string): Element[] => {
        if (sentinelDom?.queryDeep) return sentinelDom.queryDeep(root, sel)
        return Array.from(root.querySelectorAll(sel))
      }
      const isEditableRoot = (el: Element): boolean => {
        const doc = el.ownerDocument
        if (doc && el === doc.body) {
          return Boolean(
            (el as HTMLElement).isContentEditable ||
              String(doc.designMode || '').toLowerCase() === 'on'
          )
        }
        if (!(el as HTMLElement).isContentEditable) return false
        const parent = el.parentElement as HTMLElement | null
        if (!parent || (doc && parent === doc.documentElement)) return true
        return !parent.isContentEditable
      }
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

      const isMangledFrameworkAttr = (raw: string): boolean => {
        const trimmed = norm(raw)
        if (!trimmed) return true
        if (/^(?:ctl\d+[$_]|__)/i.test(trimmed) || trimmed.includes('$')) return true
        const lastToken = trimmed.split(/[$_.-]+/).pop() || ''
        if (/^(?:log|img|image|btn\d+|button\d*|ibtn\d*|imgbtn\d*)$/i.test(lastToken)) return true
        if (/^(?:btn|button|img|image|log)$/i.test(trimmed)) return true
        return /^(?:btn|img|ctl|el|ctrl)[_-]?\d+$/i.test(trimmed)
      }

      const cleanImageSrcStem = (rawSrc: string): string => {
        const cleanPath = norm(rawSrc).split(/[?#]/)[0] || ''
        if (!cleanPath) return ''
        const seg = cleanPath.split('/').pop() || ''
        const stem = seg.replace(/\.[a-z0-9]{1,6}$/i, '').trim()
        if (
          !stem ||
          /^\d+$/.test(stem) ||
          /^[0-9a-f]{12,}$/i.test(stem) ||
          /^(?:img|image|icon|btn\d*|button\d*|pixel|spacer|blank|log|1x1)$/i.test(stem)
        ) {
          return ''
        }
        const spaced = stem
          .replace(/[_-]+/g, ' ')
          .replace(/([a-z])([A-Z])/g, '$1 $2')
          .replace(/\s+/g, ' ')
          .trim()
        if (!spaced) return ''
        return spaced
          .split(' ')
          .map((w) => (/^[a-z]/.test(w) ? w.charAt(0).toUpperCase() + w.slice(1) : w))
          .join(' ')
      }

      const searchIconAttrRe =
        /\b(search|magnif|find)\b|fa-search|icon-search|bi-search|lucide-search|ri-search/i
      const searchInputHintRe =
        /\b(search|find|query|keyword|looking\s+for|business|location|city|where|place|address|zip|pincode)\b/i
      const inferIconOnlySearchLabel = (el: Element, iconOnly = false): string => {
        const tag = el.tagName.toLowerCase()
        const typeAttr = (el.getAttribute('type') || '').toLowerCase()
        const isImgInput = tag === 'input' && typeAttr === 'image'
        if (!['button', 'a', 'span'].includes(tag) && !isImgInput) return ''
        if (
          tag === 'span' &&
          !(
            el.getAttribute('role') === 'button' ||
            el.hasAttribute('onclick') ||
            el.matches('[class*="btn" i]') ||
            window.getComputedStyle(el).cursor === 'pointer'
          )
        ) {
          return ''
        }

        const iconNodes = [el, ...Array.from(el.querySelectorAll('i, svg, span, img'))]
        for (const node of iconNodes) {
          const attrMeta = [
            typeof (node as HTMLElement).className === 'string'
              ? (node as HTMLElement).className
              : node.getAttribute('class') || '',
            node.id || '',
            node.getAttribute('data-icon') || '',
            node.getAttribute('data-lucide') || '',
            node.getAttribute('name') || '',
            node.getAttribute('src') || '',
            node.getAttribute('alt') || '',
            node.getAttribute('title') || '',
            node.getAttribute('aria-label') || '',
          ].join(' ')
          if (searchIconAttrRe.test(attrMeta)) return 'Search'
        }
        if (iconOnly) return ''

        const isSubmitCtrl =
          isImgInput || (tag === 'button' && (!typeAttr || typeAttr === 'submit'))
        if (!isSubmitCtrl) return ''
        const container = el.closest('form, [role="search"], .search-bar, .search-box, .input-group')
        if (!container) return ''
        const hasSearchOrLocationInput = Array.from(container.querySelectorAll('input')).some((inp) => {
          const t = (inp.getAttribute('type') || 'text').toLowerCase()
          if (['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'password'].includes(t)) {
            return false
          }
          if (t === 'search') return true
          const hint = [
            inp.getAttribute('name') || '',
            inp.id || '',
            inp.getAttribute('placeholder') || '',
            inp.getAttribute('aria-label') || '',
          ].join(' ')
          return searchInputHintRe.test(hint)
        })
        return hasSearchOrLocationInput ? 'Search' : ''
      }

      const floatingSupportRe =
        /\b(feedback|contact|support|help|chat|enquir(?:y|ies)?|inquiry|callback)\b/i
      const extractBgImageUrl = (node: Element): string => {
        const bg = window.getComputedStyle(node).backgroundImage || ''
        const m = bg.match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/i)
        return m?.[1] || ''
      }
      const isNearViewportEdge = (r: DOMRect): boolean => {
        const vw = window.innerWidth || document.documentElement?.clientWidth || 1280
        const vh = window.innerHeight || document.documentElement?.clientHeight || 720
        return r.left <= 60 || r.right >= vw - 60 || r.bottom >= vh - 60
      }
      const hasFixedOrStickyContainer = (
        el: Element,
        includeSelf = true,
        maxDepth = 4
      ): boolean => {
        let cur: Element | null = includeSelf ? el : el.parentElement
        for (
          let d = 0;
          d < maxDepth && cur && cur !== document.body && cur !== document.documentElement;
          d++
        ) {
          const pos = window.getComputedStyle(cur).position
          if (pos === 'fixed' || pos === 'sticky') return true
          cur = cur.parentElement
        }
        return false
      }
      const readTooltipTourAttr = (el: Element): string =>
        firstNonEmpty(
          el.getAttribute('data-intro'),
          el.getAttribute('data-tooltip'),
          el.getAttribute('data-title'),
          el.getAttribute('data-original-title')
        )
      // Matches empty/unlabeled clickable div/span tabs (e.g. legacy jQuery slide-out handles).
      const isFloatingPointerTab = (el: Element): boolean => {
        const tag = el.tagName.toLowerCase()
        if (tag !== 'div' && tag !== 'span') return false
        if (window.getComputedStyle(el).cursor !== 'pointer') return false
        const r = el.getBoundingClientRect()
        if (r.width < 16 || r.height < 16 || r.width > 220 || r.height > 220) return false
        if (extractBgImageUrl(el) || readTooltipTourAttr(el)) return true
        // Self or within 2 ancestors (maxDepth = 3)
        return isNearViewportEdge(r) && hasFixedOrStickyContainer(el, true, 3)
      }
      // Keeps compact fixed/sticky edge tabs (e.g. vertical slide-out Feedback handles) visible
      // even when their parent drawer extends outside the viewport.
      const isFloatingEdgeTrigger = (el: Element): boolean => {
        const tag = el.tagName.toLowerCase()
        if (!['a', 'button', 'div', 'span', 'img'].includes(tag)) return false
        const vw = window.innerWidth || document.documentElement?.clientWidth || 1280
        const vh = window.innerHeight || document.documentElement?.clientHeight || 720
        const r = el.getBoundingClientRect()
        if (r.width < 8 || r.height < 8 || r.width > 260 || r.height > 260) return false
        if (r.right <= 2 || r.left >= vw - 2 || r.bottom <= 2 || r.top >= vh - 2) return false
        if (!isNearViewportEdge(r)) return false
        const elStyle = window.getComputedStyle(el)
        if (
          elStyle.display === 'none' ||
          elStyle.visibility === 'hidden' ||
          elStyle.visibility === 'collapse' ||
          parseFloat(elStyle.opacity || '1') <= 0.05 ||
          el.getAttribute('aria-hidden') === 'true' ||
          el.hasAttribute('hidden') ||
          el.hasAttribute('inert')
        ) {
          return false
        }
        if (!hasFixedOrStickyContainer(el, true)) return false
        return (
          tag === 'a' ||
          tag === 'button' ||
          elStyle.cursor === 'pointer' ||
          el.hasAttribute('onclick') ||
          Boolean(el.querySelector('img, a'))
        )
      }
      const inferFloatingEdgeTriggerLabel = (el: Element): string => {
        const tooltipHint = firstNonEmpty(
          readTooltipTourAttr(el),
          el.getAttribute('title'),
          el.getAttribute('aria-label')
        )
        if (tooltipHint) return tooltipHint
        const bgStem = cleanImageSrcStem(extractBgImageUrl(el))
        const bgLettersOnly = bgStem
          .replace(/[^a-zA-Z\s]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        const bgWordMatch = bgLettersOnly.match(floatingSupportRe)
        if (bgWordMatch?.[1]) {
          const word = bgWordMatch[1].toLowerCase()
          return word.charAt(0).toUpperCase() + word.slice(1)
        }

        const r = el.getBoundingClientRect()
        const isEdgeFixed = isNearViewportEdge(r) && hasFixedOrStickyContainer(el, true)
        const childImg = el.tagName === 'IMG' ? el : el.querySelector('img')
        if (isEdgeFixed) {
          const attrHint = firstNonEmpty(
            el.getAttribute('alt'),
            childImg?.getAttribute('alt'),
            childImg?.getAttribute('title'),
            childImg ? cleanImageSrcStem(childImg.getAttribute('src') || '') : '',
            bgStem,
            childImg ? cleanImageSrcStem(extractBgImageUrl(childImg)) : ''
          )
          if (attrHint) return attrHint
        }
        if (!isEdgeFixed && !bgStem && !isFloatingPointerTab(el)) return ''
        const metaBlob = [
          el.id || '',
          typeof (el as HTMLElement).className === 'string'
            ? (el as HTMLElement).className
            : el.getAttribute('class') || '',
          el.parentElement?.id || '',
          typeof (el.parentElement as HTMLElement | null)?.className === 'string'
            ? (el.parentElement as HTMLElement).className
            : '',
        ].join(' ')
        // Split camelCase/separators so IDs like "feedbackMain" or "bc_feedback_tab" match cleanly.
        const normalizedMeta = metaBlob
          .replace(/([a-z])([A-Z])/g, '$1 $2')
          .replace(/[_-]+/g, ' ')
        const m = normalizedMeta.match(floatingSupportRe)
        if (!m?.[1]) return ''
        const word = m[1].toLowerCase()
        return word.charAt(0).toUpperCase() + word.slice(1)
      }

      const resolveImageInputLabel = (el: Element): string => {
        const inp = el as HTMLInputElement
        const ariaLabelledBy = (el.getAttribute('aria-labelledby') || '')
          .split(/\s+/)
          .filter(Boolean)
          .map((lid) => norm(document.getElementById(lid)?.textContent || ''))
          .filter(Boolean)
          .join(' ')
        const explicitLabel = firstNonEmpty(
          el.getAttribute('aria-label'),
          ariaLabelledBy,
          el.getAttribute('alt'),
          el.getAttribute('title'),
          inp.value || el.getAttribute('value')
        )
        if (explicitLabel) return explicitLabel
        const inferredSearchIcon = inferIconOnlySearchLabel(el, true)
        if (inferredSearchIcon) return inferredSearchIcon
        const srcStem = cleanImageSrcStem(el.getAttribute('src') || '')
        if (srcStem) return srcStem
        const inferredSearchSubmit = inferIconOnlySearchLabel(el, false)
        if (inferredSearchSubmit) return inferredSearchSubmit
        const rawName = el.getAttribute('name') || inp.name || ''
        const rawId = el.id || ''
        // Skip ASP.NET / WebForms mangled names so src stem or form fallback wins cleanly.
        const safeName = isMangledFrameworkAttr(rawName) ? '' : humanizeId(rawName)
        const safeId = isMangledFrameworkAttr(rawId) ? '' : humanizeId(rawId)
        return firstNonEmpty(
          safeName,
          safeId,
          el.closest('form') ? 'Submit' : 'Image Button'
        )
      }

      const isErrorLabelNode = (el: Element | null): boolean => {
        if (!el) return true
        const id = el.id || ''
        const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''
        return /(^|\s)(error|invalid-feedback|form-error|text-danger)(\s|$)/i.test(cls) || /-error$/i.test(id)
      }

      const collapsedCache = new WeakMap<Element, boolean>()
      const visCache = new WeakMap<Element, boolean>()
      const choiceProxyCache = new WeakMap<Element, Element | null>()

      // Off-viewport check applies ONLY to fixed/sticky containers so below-the-fold page content stays in scope.
      const isOffViewportRect = (r: DOMRect, win: Window): boolean => {
        const vw = win.innerWidth || win.document.documentElement?.clientWidth || 1280
        const vh = win.innerHeight || win.document.documentElement?.clientHeight || 720
        return r.right <= 2 || r.left >= vw - 2 || r.bottom <= 2 || r.top >= vh - 2
      }
      const isOffViewportFixedOrSticky = (
        s: CSSStyleDeclaration,
        r: DOMRect,
        win: Window
      ): boolean => {
        if (s.position !== 'fixed' && s.position !== 'sticky') return false
        return isOffViewportRect(r, win)
      }

      const isHiddenOrClippedNode = (
        node: Element,
        win: Window = window,
        ignoreOffViewportFixed = false,
        ignoreVisibilityAndInvisible = false
      ): boolean => {
        if (
          node.getAttribute('aria-hidden') === 'true' ||
          node.hasAttribute('hidden') ||
          node.hasAttribute('inert') ||
          (!ignoreVisibilityAndInvisible && node.classList.contains('invisible'))
        ) {
          return true
        }
        const s = win.getComputedStyle(node)
        if (
          s.display === 'none' ||
          (!ignoreVisibilityAndInvisible &&
            (s.visibility === 'hidden' || s.visibility === 'collapse')) ||
          parseFloat(s.opacity || '1') <= 0.05
        ) {
          return true
        }
        const r = node.getBoundingClientRect()
        const clipsOverflow =
          s.overflow === 'hidden' || s.overflowX === 'hidden' || s.overflowY === 'hidden'
        if (clipsOverflow && (r.width <= 1 || r.height <= 1)) return true
        // Collapse via CSS transform (e.g. scale(0) or scaleX(0)) even when overflow is visible.
        if (s.transform && s.transform !== 'none' && (r.width <= 1 || r.height <= 1)) return true
        if (ignoreOffViewportFixed) return false
        return isOffViewportFixedOrSticky(s, r, win)
      }

      const isOffViewportInFixedAncestor = (el: Element, win: Window = window): boolean => {
        const doc = el.ownerDocument
        let fixedHost: Element | null = null
        let fixedHostScrollsY = false
        let cur: Element | null = el.parentElement
        while (cur && cur !== doc?.body && cur !== doc?.documentElement) {
          const cs = win.getComputedStyle(cur)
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
        const r = el.getBoundingClientRect()
        const vw = win.innerWidth || win.document.documentElement?.clientWidth || 1280
        const vh = win.innerHeight || win.document.documentElement?.clientHeight || 720
        if (r.right <= 2 || r.left >= vw - 2) return true
        return !fixedHostScrollsY && (r.bottom <= 2 || r.top >= vh - 2)
      }

      const isCollapsedAncestor = (
        el: Element,
        win: Window = window,
        ignoreOffViewportFixed = false,
        ignoreAncestorVisibility = false
      ): boolean => {
        const doc = el.ownerDocument
        const chain: Element[] = []
        const useCache = win === window && !ignoreOffViewportFixed && !ignoreAncestorVisibility
        let cur: Element | null = el.parentElement
        let collapsed = false
        while (cur && cur !== doc?.body && cur !== doc?.documentElement) {
          const cached = useCache ? collapsedCache.get(cur) : undefined
          if (cached !== undefined) {
            collapsed = cached
            break
          }
          chain.push(cur)
          if (isHiddenOrClippedNode(cur, win, ignoreOffViewportFixed, ignoreAncestorVisibility)) {
            collapsed = true
            break
          }
          cur = cur.parentElement
        }
        if (useCache) {
          for (const ancestor of chain) {
            collapsedCache.set(ancestor, collapsed)
          }
        }
        return collapsed
      }

      // Inspect same-origin host <iframe> when scanning a WYSIWYG editor child frame.
      const getSameOriginFrameHost = (): HTMLElement | null => {
        if (fPath.length === 0) return null
        try {
          return (window.frameElement as HTMLElement | null) || null
        } catch {
          return null
        }
      }
      const frameHostEl = getSameOriginFrameHost()
      const isFrameHostHiddenInParent = (() => {
        if (!frameHostEl) return false
        try {
          const pWin = frameHostEl.ownerDocument?.defaultView
          if (!pWin) return false
          return isHiddenOrClippedNode(frameHostEl, pWin) || isCollapsedAncestor(frameHostEl, pWin)
        } catch {
          return false
        }
      })()

      const isDirectBoxVis = (node: Element, allowOffViewportFixedAncestor = false): boolean => {
        if (isHiddenOrClippedNode(node)) return false
        const r = node.getBoundingClientRect()
        if (r.width <= 1 || r.height <= 1) return false
        // Allow visible on-screen children (e.g. slide-out drawer tabs) to override ancestor visibility/off-screen offsets.
        const selfOnScreen = !isOffViewportRect(r, window)
        if (
          isCollapsedAncestor(
            node,
            window,
            allowOffViewportFixedAncestor || selfOnScreen,
            selfOnScreen
          )
        ) {
          return false
        }
        return !isOffViewportInFixedAncestor(node)
      }

      // Keep opacity:0 / sr-only checkbox, radio, or file inputs when their <label> or styled wrapper is visible.
      const resolveStyledInputProxy = (el: Element): Element | null => {
        if (choiceProxyCache.has(el)) return choiceProxyCache.get(el) || null
        let proxy: Element | null = null
        if (el.tagName === 'INPUT') {
          const t = (el.getAttribute('type') || '').toLowerCase()
          if (t === 'checkbox' || t === 'radio') {
            const s = window.getComputedStyle(el)
            const selfNotHidden =
              s.display !== 'none' &&
              s.visibility !== 'hidden' &&
              s.visibility !== 'collapse' &&
              el.getAttribute('aria-hidden') !== 'true' &&
              !el.hasAttribute('hidden') &&
              !el.hasAttribute('inert') &&
              !el.classList.contains('invisible') &&
              !isCollapsedAncestor(el)
            if (selfNotHidden) {
              const idAttr = el.id || ''
              const forLabels = idAttr
                ? Array.from(document.querySelectorAll(`label[for="${CSS.escape(idAttr)}"]`))
                : []
              const visForLbl = forLabels.find((n) => !isErrorLabelNode(n) && isDirectBoxVis(n))
              const closestLbl = el.closest('label')
              const nextSib = el.nextElementSibling
              const prevSib = el.previousElementSibling
              const parentWrap = el.parentElement
              if (visForLbl) {
                proxy = visForLbl
              } else if (closestLbl && !isErrorLabelNode(closestLbl) && isDirectBoxVis(closestLbl)) {
                proxy = closestLbl
              } else if (nextSib?.tagName === 'LABEL' && !isErrorLabelNode(nextSib) && isDirectBoxVis(nextSib)) {
                proxy = nextSib
              } else if (prevSib?.tagName === 'LABEL' && !isErrorLabelNode(prevSib) && isDirectBoxVis(prevSib)) {
                proxy = prevSib
              } else if (
                parentWrap &&
                !['BODY', 'HTML', 'MAIN', 'FORM', 'FIELDSET'].includes(parentWrap.tagName) &&
                isDirectBoxVis(parentWrap) &&
                parentWrap.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 1
              ) {
                proxy = parentWrap
              }
            }
          }
        }
        choiceProxyCache.set(el, proxy)
        return proxy
      }

      const isVis = (el: Element): boolean => {
        if (isFrameHostHiddenInParent) return false
        const cached = visCache.get(el)
        if (cached !== undefined) return cached
        let res = false
        if (el.matches('select.select2-hidden-accessible')) {
          res = !isCollapsedAncestor(el)
        } else if (el === document.body && isEditableRoot(el)) {
          const s = window.getComputedStyle(el)
          res =
            s.display !== 'none' &&
            s.visibility !== 'hidden' &&
            el.getAttribute('aria-hidden') !== 'true' &&
            parseFloat(s.opacity || '1') > 0.05 &&
            (window.innerWidth > 1 || el.getBoundingClientRect().width > 1) &&
            (window.innerHeight > 1 || el.getBoundingClientRect().height > 1)
        } else {
          const s = window.getComputedStyle(el)
          const r = el.getBoundingClientRect()
          const isStyledZeroOpacitySelect =
            el.tagName === 'SELECT' &&
            s.display !== 'none' &&
            s.visibility !== 'hidden' &&
            s.visibility !== 'collapse' &&
            !el.classList.contains('invisible') &&
            el.getAttribute('aria-hidden') !== 'true' &&
            r.width > 1 &&
            r.height > 1 &&
            Boolean(el.parentElement) &&
            !isOffViewportFixedOrSticky(s, r, window) &&
            !isCollapsedAncestor(el) &&
            !isOffViewportInFixedAncestor(el)
          if (isStyledZeroOpacitySelect || isDirectBoxVis(el, isFloatingEdgeTrigger(el))) {
            res = true
          } else if (resolveStyledInputProxy(el)) {
            res = true
          }
        }
        visCache.set(el, res)
        return res
      }

      // --- Modal, Overlay & Floating Popup Detection ---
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

      const isBackdropWrapperRect = (rect: DOMRect) =>
        rect.width >= window.innerWidth * 0.85 && rect.height >= window.innerHeight * 0.85

      const authOrFormHeadingRe =
        /\b(sign\s*in|log\s*in|sign\s*up|register|join(?:\s+\w+)?|otp|verif(?:y|ication)|forgot\s+password|create\s+account)\b/i

      const isNonModalWidget = (el: Element): boolean => {
        if (
          el.getAttribute('aria-modal') === 'true' ||
          el.getAttribute('role') === 'alertdialog' ||
          el.matches('dialog[open], .jconfirm.jconfirm-open, .swal2-container')
        ) {
          return false
        }
        const r = el.getBoundingClientRect()
        if (isBackdropWrapperRect(r)) return false
        const meta = [
          el.id || '',
          typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '',
          el.getAttribute('aria-label') || '',
          el.getAttribute('title') || '',
        ].join(' ')
        const hasAuthOrPwd =
          Boolean(el.querySelector('input[type="password"], input[type="email"]')) ||
          Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, [class*="title" i], [class*="heading" i]')).some(
            (h) => isVis(h) && authOrFormHeadingRe.test(norm(h.textContent || ''))
          )
        if (hasAuthOrPwd) return false
        if (
          /\b(cookie|consent|gdpr|privacy[-_]?banner|chat|intercom|crisp|drift|tawk|hubspot|zendesk|livechat|support[-_]?widget|feedback[-_]?widget|help[-_]?widget)\b/i.test(
            meta
          )
        ) {
          return true
        }
        const s = window.getComputedStyle(el)
        if (s.position !== 'fixed') return false
        const isSmallCorner =
          r.width <= 420 && r.height <= 260 && r.bottom >= window.innerHeight - 24
        const isBottomCookieBar =
          r.height <= 160 && r.bottom >= window.innerHeight - 12 && r.top >= window.innerHeight * 0.65
        return (isSmallCorner || isBottomCookieBar) && !el.querySelector('form')
      }

      const findActiveDialog = (): Element | null => {
        if (!withSummary) return null

        const explicitList = Array.from(document.querySelectorAll(explicitSel)).filter(isDialogVis)
        if (explicitList.length > 0) return pickTopDialog(explicitList)

        const cropperHost = Array.from(
          document.querySelectorAll('.croppie-container, .cropper-container, [id*="crop" i][class*="modal" i]')
        ).find(isVis)
        if (cropperHost) {
          const modalWrap = cropperHost.closest('.modal, [role="dialog"], [class*="modal" i], [class*="popup" i]')
          if (modalWrap && isDialogVis(modalWrap)) return modalWrap
        }

        const closeTriggerMetaRe =
          /(?:close|dismiss|fa-times|fa-close|modal[-_]?close|popup[-_]?close|btn[-_]?close|icon[-_]?close|\btimes\b|\bcancel\b)/i

        const hasCloseCtrl = (el: Element): boolean =>
          Array.from(el.querySelectorAll('button, [role="button"], a, span, i, img')).some((c) => {
            if (!isVis(c)) return false
            const meta = [
              c.getAttribute('aria-label') || '',
              c.getAttribute('title') || '',
              c.getAttribute('alt') || '',
              c.getAttribute('src') || '',
              typeof (c as HTMLElement).className === 'string' ? (c as HTMLElement).className : '',
              c.id || '',
            ].join(' ')
            if (closeTriggerMetaRe.test(meta)) return true
            return /^(×|✕|x)$/i.test(norm(c.textContent || ''))
          })

        const fixedDialogs = Array.from(document.querySelectorAll(fallbackSel)).filter((el) => {
          if (!isDialogVis(el) || isNonModalWidget(el)) return false
          if (el.matches('header, nav, footer, main') || el.closest('header, nav, footer')) return false
          const s = window.getComputedStyle(el)
          const r = el.getBoundingClientRect()
          const z = parseInt(s.zIndex || '0', 10)
          const effZ = Number.isFinite(z) ? z : 0
          if (parseFloat(s.opacity || '1') <= 0.2) return false
          if (el.matches('[role="dialog"], .modal') && (s.position === 'fixed' || effZ >= 50)) return true
          if (
            (s.position === 'fixed' || (s.position === 'absolute' && effZ >= 20)) &&
            r.width > 220 &&
            r.height > 110
          ) {
            const ctrlCount = Array.from(
              el.querySelectorAll('input:not([type="hidden"]), select, textarea, button')
            ).filter(isVis).length
            return ctrlCount >= 2 || (hasCloseCtrl(el) && norm(el.textContent || '').length >= 8)
          }
          return false
        })
        if (fixedDialogs.length > 0) return pickTopDialog(fixedDialogs)

        // Preserve full-viewport dimmed backdrop modal card unwrapping (e.g. EpagePlus Sign In)
        const unwrapModalCard = (overlay: Element): Element => {
          const or = overlay.getBoundingClientRect()
          if (!isBackdropWrapperRect(or)) return overlay
          const totalInputs = Array.from(
            overlay.querySelectorAll('input:not([type="hidden"]), select, textarea')
          ).filter(isVis).length
          const cards = Array.from(overlay.querySelectorAll('div, section, article, form')).filter((c) => {
            if (!isVis(c)) return false
            const cr = c.getBoundingClientRect()
            if (cr.width < 240 || cr.width > window.innerWidth * 0.9 || cr.height < 110) return false
            const hasInputsOrForm =
              Boolean(c.querySelector('form')) ||
              Array.from(c.querySelectorAll('input:not([type="hidden"]), select, textarea')).some(isVis)
            const hasHeading = Array.from(
              c.querySelectorAll('h1, h2, h3, h4, h5, [class*="title" i], [class*="heading" i]')
            ).some(isVis)
            if (!hasInputsOrForm && !hasHeading && !hasCloseCtrl(c)) return false
            if (totalInputs > 0) {
              const cardInputs = Array.from(
                c.querySelectorAll('input:not([type="hidden"]), select, textarea')
              ).filter(isVis).length
              return cardInputs === totalInputs
            }
            return true
          })
          // Shallowest card covering all controls keeps headings, close icon, and form together
          return cards[0] || overlay
        }

        const findActiveBackdrop = (): { el: Element; z: number } | null => {
          const vw = window.innerWidth || 1280
          const vh = window.innerHeight || 720
          let best: { el: Element; z: number } | null = null
          for (const el of Array.from(document.body ? document.body.querySelectorAll('*') : [])) {
            if (!isVis(el) || isNonModalWidget(el)) continue
            if (['HTML', 'BODY', 'MAIN', 'HEADER', 'NAV', 'FOOTER'].includes(el.tagName)) continue
            if (['root', '__next', 'app'].includes(el.id)) continue
            if (el.matches('[role="menu"], [role="listbox"], [data-sonner-toast], .Toastify__toast')) {
              continue
            }
            if (el.querySelector('main, header, nav, footer')) continue
            const s = window.getComputedStyle(el)
            if (s.position !== 'fixed' && s.position !== 'absolute') continue
            const r = el.getBoundingClientRect()
            if (r.width < vw * 0.6 || r.height < vh * 0.6) continue
            const z = parseInt(s.zIndex || '0', 10)
            const effZ = Number.isFinite(z) ? z : 0
            const bgMatch = (s.backgroundColor || '').match(
              /rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(?:\s*,\s*([0-9.]+))?\s*\)/i
            )
            const bgAlpha = bgMatch?.[1] !== undefined ? parseFloat(bgMatch[1]) : 1
            const hasPaint = bgAlpha >= 0.08 || Boolean(s.backdropFilter && s.backdropFilter !== 'none')
            if (!hasPaint && effZ < 100) continue
            if (!best || effZ >= best.z) {
              best = { el, z: effZ }
            }
          }
          return best
        }

        const findStructuralLegacyModal = (backdrop: { el: Element; z: number }): Element | null => {
          const vw = window.innerWidth || 1280
          const vh = window.innerHeight || 720
          const candidates: Array<{ el: Element; z: number }> = []
          const loadingModalRe = /\b(loading|please\s+wait|fetching)\b/i

          for (const el of Array.from(document.body ? document.body.querySelectorAll('*') : [])) {
            if (el === backdrop.el || !isDialogVis(el) || isNonModalWidget(el)) continue
            if (['HTML', 'BODY', 'MAIN', 'HEADER', 'NAV', 'FOOTER'].includes(el.tagName)) continue
            if (['root', '__next', 'app'].includes(el.id)) continue
            if (el.closest('header, nav, footer')) continue
            if (
              el.matches(
                '[role="menu"], [role="listbox"], [role="tooltip"], [data-sonner-toast], .Toastify__toast, .alert, .toast, .toast-message'
              )
            ) {
              continue
            }
            const s = window.getComputedStyle(el)
            const isNestedInBackdrop = backdrop.el.contains(el)
            if (!isNestedInBackdrop && s.position !== 'fixed' && s.position !== 'absolute') continue
            const r = el.getBoundingClientRect()
            if (r.width < 200 || r.height < 90) continue
            const coversLessThan95 = r.width < vw * 0.95 || r.height < vh * 0.95
            const isCentered =
              Math.abs(r.left + r.width / 2 - vw / 2) <= vw * 0.25 &&
              Math.abs(r.top + r.height / 2 - vh / 2) <= vh * 0.28
            if (!coversLessThan95 && !isCentered) continue

            const z = parseInt(s.zIndex || '0', 10)
            const effZ = Number.isFinite(z) ? z : 0
            if (!isNestedInBackdrop && effZ < backdrop.z) {
              const sameZAfter =
                effZ === backdrop.z &&
                Boolean(backdrop.el.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
              if (!sameZAfter) continue
            }

            const hasControls = Boolean(
              el.querySelector(
                'form, iframe, input:not([type="hidden"]), select, textarea, button, a[href], a, [role="button"], [onclick]'
              )
            )
            const hasHeading = Array.from(
              el.querySelectorAll('h1, h2, h3, h4, h5, [class*="title" i], [class*="heading" i], legend')
            ).some((h) => isVis(h) && Boolean(norm(h.textContent || '')))
            const hasLoadingBody =
              loadingModalRe.test(norm(el.textContent || '')) ||
              Boolean(el.querySelector('[class*="load" i], [class*="spinner" i], [id*="load" i]'))
            if (!hasControls && !hasHeading && !hasCloseCtrl(el) && !hasLoadingBody) continue

            candidates.push({ el, z: isNestedInBackdrop ? Math.max(effZ, backdrop.z + 1) : effZ })
          }

          if (candidates.length === 0) return null
          // Prefer highest z-index; among equals keep the shallowest foreground wrapper holding all controls
          candidates.sort((a, b) => b.z - a.z)
          const topZ = candidates[0].z
          const topTier = candidates.filter((c) => c.z === topZ).map((c) => c.el)
          const outerTop = topTier.filter(
            (el) => !topTier.some((other) => other !== el && other.contains(el))
          )
          return unwrapModalCard(outerTop[outerTop.length - 1] || topTier[0])
        }

        const activeBackdrop = findActiveBackdrop()
        if (activeBackdrop) {
          const structuralModal = findStructuralLegacyModal(activeBackdrop)
          if (structuralModal) return structuralModal
        }

        const customOverlays = Array.from(
          document.querySelectorAll(
            'body > div, body > section, #__next > div, #root > div, [class*="overlay" i], [class*="backdrop" i], [class*="fixed" i], [id*="modal" i], [id*="popup" i], [id*="dialog" i], [id*="auth" i], [style*="z-index"]'
          )
        )
          .filter((el) => {
            if (!isDialogVis(el) || isNonModalWidget(el)) return false
            if (['HTML', 'BODY', 'MAIN', 'HEADER', 'NAV', 'FOOTER'].includes(el.tagName)) return false
            if (['root', '__next', 'app'].includes(el.id)) return false
            if (el.closest('header, nav, footer')) return false
            if (
              el.matches(
                '[role="menu"], [role="listbox"], [data-sonner-toast], .Toastify__toast, .alert, .toast, .toast-message'
              )
            ) {
              return false
            }
            const s = window.getComputedStyle(el)
            const r = el.getBoundingClientRect()
            const z = parseInt(s.zIndex || '0', 10)
            const effZ = Number.isFinite(z) ? z : 0
            if (parseFloat(s.opacity || '1') <= 0.2) return false
            const isFloatingOverlay =
              s.position === 'fixed' || (s.position === 'absolute' && effZ >= 10)
            if (!isFloatingOverlay || r.width < 240 || r.height < 110) return false
            if (isBackdropWrapperRect(r) && s.position !== 'fixed' && effZ < 10) return false

            const visInputs = Array.from(
              el.querySelectorAll('input:not([type="hidden"]), select, textarea')
            ).filter(isVis)
            const visBtns = Array.from(
              el.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"], a[href]')
            ).filter(isVis)
            const hasFormOrInputs =
              (Boolean(el.querySelector('form')) && visBtns.length >= 1) ||
              (visInputs.length >= 1 && visBtns.length >= 1)
            const hasAnyInputOrBtn = visInputs.length >= 1 || visBtns.length >= 1
            const elHasClose = hasCloseCtrl(el)
            if (!hasFormOrInputs && !hasAnyInputOrBtn && !elHasClose) return false

            const hasAuthHeading = Array.from(
              el.querySelectorAll('h1, h2, h3, h4, h5, [class*="title" i], [class*="heading" i], legend')
            ).some((h) => isVis(h) && authOrFormHeadingRe.test(norm(h.textContent || '')))
            const bgMatch = (s.backgroundColor || '').match(
              /rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(?:\s*,\s*([0-9.]+))?\s*\)/i
            )
            const bgAlpha = bgMatch?.[1] !== undefined ? parseFloat(bgMatch[1]) : 1
            const hasInnerCard =
              isBackdropWrapperRect(r) &&
              Array.from(el.querySelectorAll('div, section, article, form')).some((c) => {
                if (!isVis(c)) return false
                const cr = c.getBoundingClientRect()
                if (cr.width < 240 || cr.width > window.innerWidth * 0.9 || cr.height < 110) return false
                return (
                  Boolean(c.querySelector('form')) ||
                  Array.from(c.querySelectorAll('input:not([type="hidden"]), select, textarea')).some(isVis) ||
                  Array.from(c.querySelectorAll('h1, h2, h3, h4, h5')).some(isVis) ||
                  hasCloseCtrl(c)
                )
              })
            const hasBackdrop =
              hasInnerCard ||
              (isBackdropWrapperRect(r) && bgAlpha >= 0.15) ||
              Boolean(s.backdropFilter && s.backdropFilter !== 'none')
            const isCenteredBox =
              r.width < window.innerWidth * 0.95 &&
              r.left > 0 &&
              r.right < window.innerWidth
            const isCenteredAuthCard =
              isCenteredBox &&
              visInputs.some((i) =>
                ['password', 'email'].includes(((i as HTMLInputElement).type || '').toLowerCase())
              )
            const isCenteredNoticePopup =
              elHasClose && (hasBackdrop || isCenteredBox) && norm(el.textContent || '').length >= 8
            if (hasAuthHeading && hasAnyInputOrBtn && (hasBackdrop || hasFloatingModalLikePosition(s, effZ))) {
              return true
            }
            return (hasFormOrInputs && (elHasClose || hasBackdrop || isCenteredAuthCard)) || isCenteredNoticePopup
          })
          .map(unwrapModalCard)
        return pickTopDialog(customOverlays)

        function hasFloatingModalLikePosition(style: CSSStyleDeclaration, effZ: number) {
          return style.position === 'fixed' || effZ >= 10
        }
      }

      const activeDialog = findActiveDialog()
      const nonModalOverlays = activeDialog || !withSummary
        ? []
        : Array.from(
          document.querySelectorAll(
            'body > div, body > section, #__next > div, #root > div, [role="dialog"]:not([aria-modal="true"]), [class*="cookie" i], [id*="cookie" i], [class*="consent" i], [id*="consent" i], [class*="chat" i], [id*="chat" i], [class*="widget" i], [style*="z-index"]'
          )
        ).filter((el) => {
          if (!isVis(el)) return false
          if (['HTML', 'BODY', 'MAIN', 'HEADER', 'NAV', 'FOOTER'].includes(el.tagName)) return false
          if (el.matches('[role="menu"], [role="listbox"], [data-sonner-toast], .Toastify__toast')) {
            return false
          }
          return isNonModalWidget(el)
        })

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

      const visiblePopups = Array.from(document.querySelectorAll(floatingPopupSelector)).filter((pop) => {
        if (!isVis(pop)) return false
        if (!activeDialog || activeDialog.contains(pop)) return true
        // Exclude floating popups left open behind an active modal overlay
        const pr = pop.getBoundingClientRect()
        const cx = Math.min(window.innerWidth - 1, Math.max(0, pr.left + pr.width / 2))
        const cy = Math.min(window.innerHeight - 1, Math.max(0, pr.top + pr.height / 2))
        const hit = document.elementFromPoint(cx, cy)
        return Boolean(!hit || hit === pop || pop.contains(hit))
      })

      const carouselTokenRe =
        /(?:^|[-_\s])(carousel|slider|swiper|slick|owl|splide|glide|flickity|marquee|ticker)(?:[-_\s]|$)/i
      const isInsideCarouselTrack = (el: Element): boolean => {
        let cur: Element | null = el
        for (let hops = 0; hops < 10 && cur && cur !== document.body && cur !== document.documentElement; hops++) {
          if (cur.tagName === 'MARQUEE') return true
          const roleDesc = (cur.getAttribute('aria-roledescription') || '').toLowerCase()
          if (roleDesc === 'carousel' || roleDesc === 'slide') return true
          const meta = `${cur.id || ''} ${typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''}`
          if (carouselTokenRe.test(meta)) return true
          cur = cur.parentElement
        }
        return false
      }
      const isHiddenCarouselSlide = (el: Element): boolean => {
        const hiddenHost = el.closest('[aria-hidden="true"]')
        return Boolean(hiddenHost && isInsideCarouselTrack(hiddenHost))
      }

      // --- Interactive Candidate, Thumbnail & Dropzone Collection ---
      for (const prev of queryDeep(
        document,
        '[data-agent-id], [data-agent-file-id], [data-agent-file-ref], [data-agent-dropzone]'
      )) {
        prev.removeAttribute('data-agent-id')
        prev.removeAttribute('data-agent-file-id')
        prev.removeAttribute('data-agent-file-ref')
        prev.removeAttribute('data-agent-dropzone')
      }

      const interactiveSelector = [
        'a[href]',
        'a.btn',
        'a[class*="btn" i]',
        'div[class*="btn" i]',
        'span[class*="btn" i]',
        '[id*="preview" i]',
        'button',
        'input',
        'select',
        'textarea',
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
      const modalMediaThumbnails = new Set<Element>()
      const blockedBrokenThumbnails = new Set<Element>()
      const dropzoneTextRe =
        /drag\s*(?:&|and)\s*drop.*(?:image|photo|file|here)|drop\s+(?:your\s+)?(?:image|photo|file)s?\s+here/i

      const collect = (root: Element | ShadowRoot | null, fromPopup: boolean) => {
        if (!root) return
        const inModalContext = Boolean(activeDialog) && !fromPopup
        if (root instanceof Element && !seen.has(root) && isVis(root) && isEditableRoot(root)) {
          seen.add(root)
          candidates.push({ el: root, fromPopup })
        }

        if (inModalContext) {
          const thumbExcludedHostSelector =
            '.dropzone, [class*="dropzone" i], .dz-clickable, [data-dropzone], .croppie-container, .cropper-container'
          const isClickableThumbNode = (node: Element): boolean => {
            const roleAttr = (node.getAttribute('role') || '').toLowerCase()
            if (roleAttr === 'button' || roleAttr === 'option') return true
            if (node.hasAttribute('onclick')) return true
            return window.getComputedStyle(node).cursor === 'pointer'
          }
          const hasNestedThumbControl = (node: Element): boolean =>
            Array.from(
              node.querySelectorAll('a, button, select, textarea, input:not([type="hidden"])')
            ).some(
              (ctrl) =>
                isVis(ctrl) ||
                (ctrl.tagName === 'INPUT' && (ctrl.getAttribute('type') || '').toLowerCase() === 'file')
            )
          const isExcludedThumbHost = (el: Element): boolean => {
            const host = el.closest(thumbExcludedHostSelector)
            return Boolean(host && host !== root && root.contains(host))
          }
          const isSingleThumbWrapper = (cur: Element, targetImg: HTMLImageElement): boolean => {
            if (!['DIV', 'LI', 'FIGURE', 'SPAN'].includes(cur.tagName)) return false
            if (!isVis(cur)) return false
            if (cur.matches(thumbExcludedHostSelector)) return false
            if (hasNestedThumbControl(cur)) return false
            if (cur.querySelector('h1, h2, h3, h4, h5, h6, form, table')) return false
            const txt = norm(cur.textContent || '')
            if (txt.length > 100 || dropzoneTextRe.test(txt)) return false
            const thumbImgs = Array.from(cur.querySelectorAll('img')).filter((im) => {
              if (im === targetImg) return true
              const hIm = im as HTMLImageElement
              const cs = window.getComputedStyle(im)
              if (hIm.complete && hIm.naturalWidth === 0 && cs.display !== 'none' && cs.visibility !== 'hidden') {
                return true
              }
              if (!isVis(im)) return false
              const r = im.getBoundingClientRect()
              return r.width >= 40 && r.height >= 40
            })
            return thumbImgs.length === 1 && thumbImgs[0] === targetImg
          }

          for (const rawImg of Array.from(root.querySelectorAll('img'))) {
            const img = rawImg as HTMLImageElement
            let hasControlAncestor = false
            for (let p: Element | null = img.parentElement; p && p !== root; p = p.parentElement) {
              if (['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL'].includes(p.tagName)) {
                hasControlAncestor = true
                break
              }
            }
            if (hasControlAncestor || isExcludedThumbHost(img)) continue

            const imgStyle = window.getComputedStyle(img)
            const isBrokenImg =
              img.complete &&
              img.naturalWidth === 0 &&
              imgStyle.display !== 'none' &&
              imgStyle.visibility !== 'hidden'
            if (isBrokenImg) {
              blockedBrokenThumbnails.add(img)
              for (let cur: Element | null = img.parentElement; cur && cur !== root; cur = cur.parentElement) {
                if (!['DIV', 'LI', 'FIGURE', 'SPAN'].includes(cur.tagName)) break
                if (
                  hasNestedThumbControl(cur) ||
                  cur.matches(thumbExcludedHostSelector) ||
                  cur.querySelector('h1, h2, h3, h4, h5, h6, form, table') ||
                  norm(cur.textContent || '').length > 100
                ) {
                  break
                }
                const hasOtherValidThumb = Array.from(cur.querySelectorAll('img')).some((im) => {
                  if (im === img) return false
                  const hIm = im as HTMLImageElement
                  if (hIm.complete && hIm.naturalWidth === 0) return false
                  if (!isVis(im)) return false
                  const ir = im.getBoundingClientRect()
                  return ir.width >= 40 && ir.height >= 40
                })
                if (hasOtherValidThumb) break
                if (isClickableThumbNode(cur)) {
                  blockedBrokenThumbnails.add(cur)
                }
              }
              continue
            }

            if (!isVis(img)) continue
            const imgRect = img.getBoundingClientRect()
            if (imgRect.width < 40 || imgRect.height < 40) continue

            let bestWrapper: Element | null = null
            for (let cur: Element | null = img.parentElement; cur && cur !== root; cur = cur.parentElement) {
              if (!isSingleThumbWrapper(cur, img)) break
              if (isClickableThumbNode(cur)) {
                bestWrapper = cur
              }
            }

            const thumbTarget = bestWrapper || (isClickableThumbNode(img) ? img : null)
            if (thumbTarget && !seen.has(thumbTarget)) {
              seen.add(thumbTarget)
              candidates.push({ el: thumbTarget, fromPopup })
              modalMediaThumbnails.add(thumbTarget)
            }
          }
        }

        const pushIfCandidate = (el: Element, fromMatch: boolean) => {
          if (seen.has(el)) return
          if (isHiddenCarouselSlide(el)) return
          if (inModalContext) {
            if (blockedBrokenThumbnails.has(el)) return
            let anc: Element | null = el.parentElement
            while (anc && anc !== root) {
              if (modalMediaThumbnails.has(anc) || blockedBrokenThumbnails.has(anc)) return
              anc = anc.parentElement
            }
            if (modalMediaThumbnails.size > 0 && ['DIV', 'SPAN', 'LI', 'FIGURE'].includes(el.tagName)) {
              for (const thumb of modalMediaThumbnails) {
                if (el.contains(thumb)) return
              }
            }
          }
          if (!isVis(el)) return
          if (el.tagName === 'IMG' && (inModalContext || !isFloatingEdgeTrigger(el))) return
          const hasVisibleNestedControl = Array.from(
            el.querySelectorAll('a, button, select, textarea, input:not([type="hidden"])')
          ).some(isVis)
          const editableRoot = isEditableRoot(el)
          if (fromMatch) {
            const matchesInteractive =
              (editableRoot || el.matches(interactiveSelector)) &&
              !(!editableRoot && ['DIV', 'SPAN', 'SECTION', 'FORM'].includes(el.tagName) && hasVisibleNestedControl)
            if (matchesInteractive) {
              seen.add(el)
              candidates.push({ el, fromPopup })
              return
            }
          }
          if (hasVisibleNestedControl) return
          const shortPointerText = norm(el.textContent || '')
          const maxPointerChildren = shortPointerText.length > 0 && shortPointerText.length <= 40 ? 5 : 3
          if (el.children.length > maxPointerChildren) return
          const hasBtnClass = typeof el.className === 'string' && /\bbtn\b/i.test(el.className)
          const isPointerLabel =
            el.tagName === 'LABEL' &&
            !isErrorLabelNode(el) &&
            (() => {
              const forId = el.getAttribute('for') || ''
              const linked =
                (forId ? document.getElementById(forId) : null) ||
                el.querySelector('input[type="checkbox"], input[type="radio"], input[type="file"]')
              // Skip redundant <label> candidate when its linked choice input is already kept in scope
              if (linked && linked !== el && isVis(linked)) return false
              return Boolean(forId || linked)
            })()
          const style = window.getComputedStyle(el)
          const isFormActionAnchor =
            el.tagName === 'A' &&
            !el.hasAttribute('href') &&
            shortPointerText.length > 0 &&
            (style.cursor === 'pointer' || Boolean(el.closest('form')))
          const isPointerControl =
            style.cursor === 'pointer' ||
            (el.tagName === 'A' && hasBtnClass) ||
            isFormActionAnchor ||
            isPointerLabel ||
            isFloatingEdgeTrigger(el) ||
            isFloatingPointerTab(el)
          if (isPointerControl) {
            seen.add(el)
            candidates.push({ el, fromPopup })
          }
        }

        // Fast targeted pass over interactive/editable selectors before generic wrapper scan
        const directInteractive = Array.from(
          root.querySelectorAll(`${interactiveSelector}, [contenteditable], [contenteditable="true"], [contenteditable="plaintext-only"]`)
        )
        for (const el of directInteractive) {
          pushIfCandidate(el, true)
        }

        const pointerCandidates = Array.from(
          root.querySelectorAll(
            inModalContext ? 'div, span, a, label, li, figure' : 'div, span, a, label, li, img'
          )
        )
        for (const el of pointerCandidates) {
          pushIfCandidate(el, false)
        }

        // Recurse into any open Shadow DOM hosts inside root
        for (const el of Array.from(root.querySelectorAll('*'))) {
          if (el.shadowRoot) collect(el.shadowRoot, fromPopup)
        }
      }

      for (const pop of visiblePopups) collect(pop, true)
      const scanRoot = activeDialog || document.body || document.documentElement
      collect(scanRoot, false)

      // Detect hidden <input type="file"> ONLY when its immediate field wrapper is visible (prevents hidden wizard step leakage)
      const fileTriggerMap = new Map<Element, string>()
      let fileLinkIdx = 1
      const navOrSubmitBtnRe =
        /\b(next|back|previous|submit|continue|cancel|close|preview|register|save)\b/i
      if (scanRoot) {
        const isAncestorHidden = (node: Element | null): boolean => {
          let cur: Element | null = node
          while (cur && cur !== document.body && cur !== document.documentElement) {
            const s = window.getComputedStyle(cur)
            if (s.display === 'none' || s.visibility === 'hidden') return true
            cur = cur.parentElement
          }
          return false
        }
        const hasNavOrSubmitBtn = (node: Element): boolean =>
          Array.from(
            node.querySelectorAll(
              'button, input[type="submit"], input[type="button"], a.btn, [role="button"]'
            )
          ).some((b) => {
            if (!isVis(b)) return false
            const t = norm(
              (b as HTMLInputElement).value || b.getAttribute('aria-label') || b.textContent || ''
            )
            return Boolean(t && navOrSubmitBtnRe.test(t))
          })

        const dropzoneSel =
          '[class*="dropzone" i], [class*="drop-zone" i], [class*="drop-area" i], .dz-message, [data-dropzone], [ondrop]'

        for (const fileInp of Array.from(scanRoot.querySelectorAll('input[type="file"]'))) {
          if (isVis(fileInp)) continue
          const idAttr = fileInp.id || ''
          const forLblNode = idAttr ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`) : null
          const hasVisibleForLbl = Boolean(
            forLblNode && !isErrorLabelNode(forLblNode) && isVis(forLblNode)
          )
          const immParent = fileInp.parentElement
          if (
            !immParent ||
            isAncestorHidden(immParent) ||
            (!hasVisibleForLbl && isCollapsedAncestor(immParent))
          ) {
            continue
          }

          let group: Element | null = null
          let walk: Element | null = immParent
          for (let depth = 0; depth < 3 && walk; depth++, walk = walk.parentElement) {
            const wTag = walk.tagName.toUpperCase()
            if (['BODY', 'HTML', 'MAIN', 'FORM'].includes(wTag)) break
            if (isAncestorHidden(walk) || isCollapsedAncestor(walk)) break
            const visNonFileInputs = Array.from(
              walk.querySelectorAll(
                'input:not([type="hidden"]):not([type="file"]):not([type="submit"]):not([type="button"]), select, textarea'
              )
            ).filter(isVis).length
            if (visNonFileInputs > 1 || hasNavOrSubmitBtn(walk)) break
            if (isVis(walk)) {
              group = walk
              if (
                walk.matches(
                  '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, [class*="upload" i], [class*="file" i], [class*="dropzone" i], [class*="drop-zone" i], [class*="drop-area" i], [data-dropzone], [ondrop], label'
                )
              ) {
                break
              }
            }
          }
          if (!group && hasVisibleForLbl && forLblNode) {
            group = forLblNode
          }
          if (!group || !isVis(group) || isCollapsedAncestor(group)) continue
          const rawForText =
            forLblNode && !isErrorLabelNode(forLblNode) ? norm(forLblNode.textContent || '') : ''
          const safeForLabel =
            rawForText && rawForText.length <= 55 && !/^note\s*:/i.test(rawForText) ? rawForText : ''
          const tightGroupLabel = Array.from(group.querySelectorAll('label:not(.error), h4, h5, h6'))
            .filter((n) => isVis(n) && !isErrorLabelNode(n))
            .map((n) => norm(n.textContent || ''))
            .find((t) => t.length >= 2 && t.length <= 55 && !/^note\s*:/i.test(t))
          const shortGroupP = Array.from(group.querySelectorAll('p'))
            .filter((n) => isVis(n) && !isErrorLabelNode(n))
            .map((n) => norm(n.textContent || ''))
            .find((t) => t.length >= 2 && t.length <= 55 && !/^note\s*:/i.test(t))
          const groupLabel = firstNonEmpty(
            safeForLabel,
            tightGroupLabel || '',
            fileInp.getAttribute('aria-label'),
            humanizeId(fileInp.getAttribute('name') || idAttr),
            shortGroupP || '',
            'Upload File'
          ).slice(0, 70)

          const isNotNavOrSubmit = (n: Element): boolean => {
            const t = norm(
              (n as HTMLInputElement).value || n.getAttribute('aria-label') || n.textContent || ''
            )
            return !t || !navOrSubmitBtnRe.test(t)
          }

          const visibleDropzoneTrigger =
            (group.matches(dropzoneSel) && isVis(group) && isNotNavOrSubmit(group) ? group : null) ||
            Array.from(group.querySelectorAll(dropzoneSel)).find(
              (n) => n !== fileInp && isVis(n) && isNotNavOrSubmit(n)
            ) ||
            null

          const clickableUploadBtn =
            Array.from(
              group.querySelectorAll('button, [role="button"], [onclick], i[class*="upload" i], svg')
            ).find((n) => n !== fileInp && isVis(n) && isNotNavOrSubmit(n)) ||
            Array.from(group.querySelectorAll('[class*="upload" i]')).find(
              (n) =>
                n !== fileInp &&
                isVis(n) &&
                isNotNavOrSubmit(n) &&
                !n.querySelector('button, [role="button"], input:not([type="hidden"])')
            ) ||
            null

          const closestLbl = fileInp.closest('label')
          const visibleTrigger =
            visibleDropzoneTrigger ||
            clickableUploadBtn ||
            (forLblNode && isVis(forLblNode) ? forLblNode : null) ||
            (closestLbl && isVis(closestLbl) ? closestLbl : null) ||
            Array.from(
              group.querySelectorAll(
                'label, [class*="camera" i], [class*="avatar" i], [class*="pic" i], i'
              )
            ).find((n) => n !== fileInp && isVis(n)) ||
            null

          const fileLinkId = `f${fileLinkIdx++}`
          fileInp.setAttribute('data-agent-file-id', fileLinkId)

          if (visibleTrigger && isVis(visibleTrigger)) {
            visibleTrigger.setAttribute('data-agent-file-ref', fileLinkId)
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

        // Generic visible dropzone scan (handles Dropzone.js with body-level input.dz-hidden-input and custom drag-and-drop divs)
        const isNavAnchorEl = (el: Element): boolean => {
          const a = (el.tagName.toLowerCase() === 'a' ? el : el.closest('a')) as HTMLAnchorElement | null
          if (!a) return false
          const h = (a.getAttribute('href') || '').trim()
          return Boolean(h && h !== '#' && !h.startsWith('#') && !/^javascript:/i.test(h))
        }
        const hasVisibleNonFileInput = (node: Element): boolean =>
          Array.from(
            node.querySelectorAll('input:not([type="hidden"]):not([type="file"]), select, textarea')
          ).some(isVis)
        const isInFileTriggerHierarchy = (el: Element): boolean => {
          if (fileTriggerMap.has(el)) return true
          for (const existing of fileTriggerMap.keys()) {
            if (existing.contains(el) || el.contains(existing)) return true
          }
          return false
        }
        const isCompactTextDropzone = (el: Element): boolean => {
          if (!isVis(el) || isAncestorHidden(el) || isCollapsedAncestor(el)) return false
          const r = el.getBoundingClientRect()
          if (r.width < 80 || r.height < 50 || r.width > 900 || r.height > 500) return false
          if (
            el.querySelector('input:not([type="hidden"]):not([type="file"]), select, textarea') ||
            hasNavOrSubmitBtn(el)
          ) {
            return false
          }
          const txt = norm(el.textContent || '')
          return txt.length > 0 && txt.length <= 160 && dropzoneTextRe.test(txt)
        }
        const resolveDropzoneLabel = (el: Element, linkedInp: Element | null): string => {
          const forId = linkedInp?.id || el.id || ''
          const forNode = forId ? document.querySelector(`label[for="${CSS.escape(forId)}"]`) : null
          const rawFor = forNode && !isErrorLabelNode(forNode) ? norm(forNode.textContent || '') : ''
          if (rawFor && rawFor.length <= 55 && !/^note\s*:/i.test(rawFor)) {
            return rawFor.slice(0, 70)
          }
          const isHeadingCandidate = (node: Element | null): string => {
            if (!node || node === el || el.contains(node) || node.contains(el)) return ''
            if (!isVis(node) || isErrorLabelNode(node)) return ''
            if (node.querySelector('input:not([type="hidden"]), select, textarea, button')) return ''
            const t = norm(node.textContent || '')
            return t.length >= 2 && t.length <= 55 && !/^note\s*:/i.test(t) ? t : ''
          }
          let walk: Element | null = el
          for (let depth = 0; depth < 3 && walk; depth++) {
            let prev: Element | null = walk.previousElementSibling
            while (prev) {
              if (prev.matches('label, h4, h5, h6')) {
                const lbl = isHeadingCandidate(prev)
                if (lbl) return lbl.slice(0, 70)
              } else if (
                !hasVisibleNonFileInput(prev) &&
                !prev.querySelector('input:not([type="hidden"]), select, textarea')
              ) {
                const nestedHeading = Array.from(
                  prev.querySelectorAll('label:not(.error), h4, h5, h6')
                )
                  .map(isHeadingCandidate)
                  .find(Boolean)
                if (nestedHeading) return nestedHeading.slice(0, 70)
              }
              if (!isVis(prev)) {
                prev = prev.previousElementSibling
                continue
              }
              break
            }
            const parent: HTMLElement | null = walk.parentElement
            if (!parent || ['BODY', 'HTML', 'MAIN', 'FORM'].includes(parent.tagName.toUpperCase())) {
              break
            }
            if (
              isAncestorHidden(parent) ||
              isCollapsedAncestor(parent) ||
              hasVisibleNonFileInput(parent) ||
              hasNavOrSubmitBtn(parent)
            ) {
              break
            }
            const parentLbl = Array.from(parent.querySelectorAll('label:not(.error), h4, h5, h6'))
              .map(isHeadingCandidate)
              .find(Boolean)
            if (parentLbl) return parentLbl.slice(0, 70)
            walk = parent
          }
          return firstNonEmpty(
            el.getAttribute('aria-label'),
            el.getAttribute('title'),
            norm(el.textContent || ''),
            'Upload File'
          ).slice(0, 70)
        }

        const selectorDropzones = Array.from(scanRoot.querySelectorAll(dropzoneSel)).filter(
          (el) =>
            isVis(el) &&
            !isAncestorHidden(el) &&
            !isCollapsedAncestor(el) &&
            !hasVisibleNonFileInput(el) &&
            !hasNavOrSubmitBtn(el)
        )
        const textDropzones = Array.from(scanRoot.querySelectorAll('div, section, label, form')).filter(
          (el) =>
            isCompactTextDropzone(el) &&
            !Array.from(el.querySelectorAll('div, section, label, form')).some(isCompactTextDropzone)
        )

        for (const el of [...selectorDropzones, ...textDropzones]) {
          if (el.hasAttribute('data-agent-file-ref')) continue
          if (isInFileTriggerHierarchy(el)) continue
          if (isNavAnchorEl(el)) continue

          el.setAttribute('data-agent-dropzone', 'true')

          let linkedInp =
            Array.from(el.querySelectorAll('input[type="file"]')).find(
              (inp) => !inp.hasAttribute('data-agent-file-id')
            ) || null

          if (!linkedInp) {
            const isDropzoneJs =
              el.classList.contains('dropzone') ||
              el.classList.contains('dz-clickable') ||
              Array.from(el.classList).some((c) => c.startsWith('dz-')) ||
              Boolean(el.querySelector('.dz-message, [class*="dz-"]'))
            if (isDropzoneJs) {
              const dzHiddenInputs = document.querySelectorAll('input[type="file"].dz-hidden-input')
              if (
                dzHiddenInputs.length === 1 &&
                !dzHiddenInputs[0].hasAttribute('data-agent-file-id')
              ) {
                linkedInp = dzHiddenInputs[0]
              }
            }
          }

          if (linkedInp) {
            const fileLinkId = `f${fileLinkIdx++}`
            linkedInp.setAttribute('data-agent-file-id', fileLinkId)
            el.setAttribute('data-agent-file-ref', fileLinkId)
          }

          const dropLabel = resolveDropzoneLabel(el, linkedInp)
          fileTriggerMap.set(el, dropLabel)
          if (!seen.has(el)) {
            seen.add(el)
            candidates.push({ el, fromPopup: false })
          }
        }
      }

      if (modalMediaThumbnails.size > 0 && fileTriggerMap.size > 0) {
        const fileTriggers = Array.from(fileTriggerMap.keys())
        const droppedThumbIcons = new Set<Element>()
        for (const thumb of Array.from(modalMediaThumbnails)) {
          if (fileTriggerMap.has(thumb)) {
            modalMediaThumbnails.delete(thumb)
          } else if (fileTriggers.some((ft) => ft.contains(thumb) || thumb.contains(ft))) {
            modalMediaThumbnails.delete(thumb)
            droppedThumbIcons.add(thumb)
          }
        }
        if (droppedThumbIcons.size > 0) {
          for (let i = candidates.length - 1; i >= 0; i--) {
            if (droppedThumbIcons.has(candidates[i].el)) {
              candidates.splice(i, 1)
            }
          }
        }
      }

      // --- Region Bucketing, Sorting & Pruning ---
      const detectRegion = (el: Element, fromPopup: boolean): ElementRegion => {
        if (fromPopup || el.closest(floatingPopupSelector)) return 'popup'
        if (activeDialog && activeDialog.contains(el)) return 'modal'
        if (nonModalOverlays.some((ov) => ov === el || ov.contains(el))) return 'overlay'
        if (el.closest('[role="tablist"], .nav-tabs, .nav-pills')) return 'tabs'
        if (el.closest('footer, [role="contentinfo"], #footer, .footer')) return 'footer'
        if (el.closest('aside, [role="complementary"], .sidebar, #sidebar, [class*="sidebar" i]')) {
          return 'sidebar'
        }
        if (
          el.closest(
            'header, [role="banner"], .navbar, nav.top-nav, #header, .header, .site-header, .top-header, .main-header, .topbar, .top-bar'
          )
        ) {
          return 'header'
        }
        const navAncestor = el.closest('nav')
        if (navAncestor) {
          const r = navAncestor.getBoundingClientRect()
          if (r.top < 140 && r.height < 140) return 'header'
          return r.height > r.width * 1.3 ? 'sidebar' : 'header'
        }
        return 'main'
      }

      const buckets: Record<ElementRegion, Element[]> = {
        popup: [],
        modal: [],
        overlay: [],
        main: [],
        tabs: [],
        sidebar: [],
        header: [],
        footer: [],
      }

      for (const { el, fromPopup } of candidates) {
        buckets[detectRegion(el, fromPopup)].push(el)
      }

      // Collapse repetitive checkboxes/radios and table/grid row controls beyond 10 rows per table
      const tableChoiceCounts = new Map<Element, number>()
      const tableSeenRows = new Map<Element, Set<Element>>()
      let collapsedMainCount = 0
      buckets.main = buckets.main.filter((el) => {
        const tableHost = el.closest('table, [role="grid"]')
        if (!tableHost) return true
        const tag = el.tagName.toLowerCase()
        const type = (el.getAttribute('type') || '').toLowerCase()
        const role = el.getAttribute('role') || ''
        const isChoice =
          (tag === 'input' && (type === 'checkbox' || type === 'radio')) ||
          role === 'checkbox' ||
          role === 'radio'
        if (isChoice) {
          const next = (tableChoiceCounts.get(tableHost) || 0) + 1
          tableChoiceCounts.set(tableHost, next)
          if (next > 10) {
            collapsedMainCount++
            return false
          }
          return true
        }
        const rowHost = el.closest('tr, [role="row"]')
        if (rowHost && !rowHost.querySelector('th, [role="columnheader"]')) {
          let rowSet = tableSeenRows.get(tableHost)
          if (!rowSet) {
            rowSet = new Set<Element>()
            tableSeenRows.set(tableHost, rowSet)
          }
          if (!rowSet.has(rowHost) && rowSet.size >= 10) {
            collapsedMainCount++
            return false
          }
          rowSet.add(rowHost)
        }
        return true
      })

      const finalSubmitNameRe =
        /^(?:register|submit|confirm|create account|complete registration|finish|apply now)$/i
      const getBtnLabel = (el: Element): string => {
        const tag = el.tagName.toLowerCase()
        const typeAttr = (el.getAttribute('type') || '').toLowerCase()
        if (tag === 'input' && typeAttr === 'image') {
          return resolveImageInputLabel(el)
        }
        const isInputBtn = tag === 'input' && ['submit', 'button', 'reset'].includes(typeAttr)
        return firstNonEmpty(
          el.getAttribute('aria-label'),
          el.getAttribute('title'),
          isInputBtn ? (el as HTMLInputElement).value : '',
          el.textContent
        )
      }
      const isClickableRoleOrControl = (el: Element): boolean => {
        const tag = el.tagName.toLowerCase()
        const typeAttr = (el.getAttribute('type') || '').toLowerCase()
        const roleAttr = (el.getAttribute('role') || '').toLowerCase()
        if (typeAttr === 'submit' || (tag === 'input' && typeAttr === 'image')) return true
        if (['button', 'link', 'generic', 'menuitem', 'submit'].includes(roleAttr)) return true
        if (tag === 'button' || tag === 'a') return true
        if (tag === 'input') return ['submit', 'button', 'reset', 'image'].includes(typeAttr)
        if (isEditableRoot(el) || tag === 'select' || tag === 'textarea' || tag === 'label') {
          return false
        }
        return (
          el.hasAttribute('onclick') ||
          (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') ||
          el.hasAttribute('data-toggle') ||
          el.hasAttribute('data-bs-toggle') ||
          el.matches('[class*="btn" i]') ||
          window.getComputedStyle(el).cursor === 'pointer'
        )
      }
      const isCtrlEnabled = (el: Element): boolean =>
        !(el as HTMLInputElement).disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        !el.classList.contains('disabled') &&
        window.getComputedStyle(el).pointerEvents !== 'none'
      const isInNavOrTable = (el: Element): boolean =>
        Boolean(
          el.closest(
            'header, nav, footer, aside, table, [role="grid"], [role="banner"], [role="navigation"], [role="contentinfo"]'
          )
        )
      const forwardProgressBtnRe =
        /^(?:register(?:\s+now)?|submit(?:\s+(?:form|application|registration))?|confirm(?:\s+(?:registration|profile|submission|(?:&|and)\s+(?:register|submit|continue)))?|complete\s+registration|create\s+account)$/i
      const editProfileBtnRe = /^(?:edit(?:\s+(?:profile|details|info|information))?)$/i

      const isEnabledForwardBtn = (el: Element): boolean =>
        !isInNavOrTable(el) &&
        isClickableRoleOrControl(el) &&
        isCtrlEnabled(el) &&
        forwardProgressBtnRe.test(getBtnLabel(el))

      const isEditProfileBtn = (el: Element): boolean =>
        !isInNavOrTable(el) &&
        isClickableRoleOrControl(el) &&
        editProfileBtnRe.test(getBtnLabel(el))

      const prioritizeForwardOverEdit = (list: Element[]): Element[] => {
        if (!list.some(isEnabledForwardBtn)) return list
        const forward: Element[] = []
        const middle: Element[] = []
        const edit: Element[] = []
        for (const el of list) {
          if (isEnabledForwardBtn(el)) forward.push(el)
          else if (isEditProfileBtn(el)) edit.push(el)
          else middle.push(el)
        }
        return [...forward, ...middle, ...edit]
      }

      const nonForwardImageCtaRe =
        /\b(edit|back|modify|cancel|close|previous|search|filter|find|reset|clear|log\s*out|sign\s*out)\b/i

      const isFinalSubmitButton = (el: Element): boolean => {
        if (isInNavOrTable(el) || !isClickableRoleOrControl(el)) return false
        const label = getBtnLabel(el)
        const isImageFormBtn =
          el.tagName.toLowerCase() === 'input' &&
          (el.getAttribute('type') || '').toLowerCase() === 'image' &&
          Boolean(el.closest('form'))
        if (isImageFormBtn && isCtrlEnabled(el) && !nonForwardImageCtaRe.test(label)) {
          return true
        }
        return (
          (isCtrlEnabled(el) && forwardProgressBtnRe.test(label)) ||
          finalSubmitNameRe.test(label)
        )
      }

      const isPriorityFormControl = (el: Element): boolean => {
        if (isEditableRoot(el)) return true
        const tag = el.tagName.toLowerCase()
        if (tag === 'select' || tag === 'textarea') return true
        if (tag === 'input') {
          const inpType = (el.getAttribute('type') || '').toLowerCase()
          if (inpType === 'hidden') return false
          return true
        }
        const inNavChrome = Boolean(
          el.closest('header, nav, footer, aside, [role="banner"], [role="navigation"], [role="contentinfo"]')
        )
        const isButtonOrBtnLink =
          tag === 'button' ||
          el.getAttribute('role') === 'button' ||
          el.matches('a.btn, a[class*="btn"]')
        if (!inNavChrome) {
          const txt = norm(
            (el as HTMLInputElement).value ||
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.textContent ||
            ''
          )
          if (
            isButtonOrBtnLink &&
            /\b(preview|next|continue|submit|register|create\s*account|save|create|confirm|apply|add\s*image|crop)\b/i.test(
              txt
            )
          ) {
            return true
          }
          if (
            /\b(add\s+(?:skills?|education|experience|memberships?|services?|awards?|images?|working\s+hours|hours)|upload)\b/i.test(
              txt
            ) ||
            Boolean(
              el.querySelector(
                'i[class*="pencil" i], i[class*="edit" i], svg[data-icon*="pencil" i], svg[data-icon*="edit" i]'
              )
            )
          ) {
            return true
          }
        }
        return fileTriggerMap.has(el)
      }

      const getVisualPos = (el: Element): { top: number; left: number } => {
        let r = el.getBoundingClientRect()
        if (r.width <= 1 && r.height <= 1) {
          const grp =
            el.closest('.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .col, section, fieldset') ||
            el.parentElement
          if (grp) r = grp.getBoundingClientRect()
        }
        return { top: r.top + window.scrollY, left: r.left + window.scrollX }
      }

      const sortMainSmart = (list: Element[]) =>
        list.slice().sort((a, b) => {
          const pa = isPriorityFormControl(a) ? 0 : 1
          const pb = isPriorityFormControl(b) ? 0 : 1
          if (pa !== pb) return pa - pb
          if (pa === 0 && pb === 0) {
            const posA = getVisualPos(a)
            const posB = getVisualPos(b)
            if (Math.abs(posA.top - posB.top) > 14) return posA.top - posB.top
            return posA.left - posB.left
          }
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
      const truncatedRegions: Partial<Record<ElementRegion, number>> = {}
      const pushBucket = (reg: ElementRegion, limit: number, smart = false) => {
        const baseSorted = smart ? sortMainSmart(buckets[reg]) : sortInViewFirst(buckets[reg])
        const sorted =
          reg === 'main' || reg === 'modal' ? prioritizeForwardOverEdit(baseSorted) : baseSorted
        let kept = sorted
        if (sorted.length > limit) {
          const finalSubmits = sorted.filter(isFinalSubmitButton)
          const nonFinal = sorted.filter((el) => !isFinalSubmitButton(el))
          const keptNonFinal = new Set(nonFinal.slice(0, Math.max(0, limit - finalSubmits.length)))
          const keptFinal = new Set(finalSubmits)
          kept = sorted.filter((el) => keptNonFinal.has(el) || keptFinal.has(el))
          truncatedRegions[reg] = (truncatedRegions[reg] || 0) + (sorted.length - kept.length)
        }
        for (const el of kept) {
          orderedWithRegion.push({ el, region: reg })
        }
      }
      if (collapsedMainCount > 0) {
        truncatedRegions.main = (truncatedRegions.main || 0) + collapsedMainCount
      }

      pushBucket('popup', 40)
      if (activeDialog) {
        const modalRect = activeDialog.getBoundingClientRect()
        const nonThumbModal: Element[] = []
        const thumbModal: Element[] = []
        for (const el of buckets.modal) {
          if (modalMediaThumbnails.has(el)) thumbModal.push(el)
          else nonThumbModal.push(el)
        }

        const isThumbInModalView = (el: Element): boolean => {
          const r = el.getBoundingClientRect()
          if (
            r.bottom <= Math.max(0, modalRect.top) ||
            r.top >= Math.min(window.innerHeight, modalRect.bottom) ||
            r.right <= Math.max(0, modalRect.left) ||
            r.left >= Math.min(window.innerWidth, modalRect.right)
          ) {
            return false
          }
          let cur: Element | null = el.parentElement
          while (cur && cur !== activeDialog) {
            const cs = window.getComputedStyle(cur)
            if (
              (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'hidden') &&
              cur.scrollHeight > cur.clientHeight + 2
            ) {
              const cr = cur.getBoundingClientRect()
              if (r.bottom <= cr.top || r.top >= cr.bottom) return false
            }
            cur = cur.parentElement
          }
          return true
        }

        const sortedThumbs = thumbModal.slice().sort((a, b) => {
          const va = isThumbInModalView(a) ? 0 : 1
          const vb = isThumbInModalView(b) ? 0 : 1
          if (va !== vb) return va - vb
          const ra = a.getBoundingClientRect()
          const rb = b.getBoundingClientRect()
          if (Math.abs(ra.top - rb.top) > 10) return ra.top - rb.top
          return ra.left - rb.left
        })
        const keptThumbs = sortedThumbs.slice(0, 12)
        if (sortedThumbs.length > keptThumbs.length) {
          truncatedRegions.modal =
            (truncatedRegions.modal || 0) + (sortedThumbs.length - keptThumbs.length)
        }

        let modalList = prioritizeForwardOverEdit(nonThumbModal)
        if (nonThumbModal.length > 110) {
          const sortedModal = prioritizeForwardOverEdit(sortMainSmart(nonThumbModal))
          const finalSubmits = sortedModal.filter(isFinalSubmitButton)
          const nonFinal = sortedModal.filter((el) => !isFinalSubmitButton(el))
          const keptNonFinal = new Set(nonFinal.slice(0, Math.max(0, 110 - finalSubmits.length)))
          const keptFinal = new Set(finalSubmits)
          modalList = sortedModal.filter((el) => keptNonFinal.has(el) || keptFinal.has(el))
          truncatedRegions.modal =
            (truncatedRegions.modal || 0) + (nonThumbModal.length - modalList.length)
        }
        for (const el of [...modalList, ...keptThumbs]) {
          orderedWithRegion.push({ el, region: 'modal' })
        }
      } else {
        pushBucket('overlay', 15)
        pushBucket('tabs', 20)
        pushBucket('main', expRegion === 'main' ? 180 : 80, true)
        pushBucket('sidebar', expRegion === 'sidebar' ? 60 : 20)
        pushBucket('header', expRegion === 'header' ? 40 : 15)
        pushBucket('footer', expRegion === 'footer' ? 50 : 15)
      }

      // --- Element Attribute Extraction & `[data-agent-id]` Stamping ---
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

      const isDistinctlyRedRgb = (color: string): boolean => {
        const m = (color || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?/i)
        if (!m) return false
        if (m[4] !== undefined && parseFloat(m[4]) <= 0.05) return false
        const r = Number(m[1])
        const g = Number(m[2])
        const b = Number(m[3])
        return r >= 170 && g <= 90 && b <= 90
      }
      const isRedValidationColor = (el: Element): boolean =>
        isDistinctlyRedRgb(window.getComputedStyle(el).color || '')
      const hasRedValidationBorder = (el: Element): boolean => {
        const cs = window.getComputedStyle(el)
        const sides = [
          [cs.borderTopWidth, cs.borderTopColor],
          [cs.borderRightWidth, cs.borderRightColor],
          [cs.borderBottomWidth, cs.borderBottomColor],
          [cs.borderLeftWidth, cs.borderLeftColor],
        ]
        return sides.some(([w, c]) => parseFloat(w || '0') > 0 && isDistinctlyRedRgb(c || ''))
      }
      const validationPhraseRe =
        /(?:\brequired\b|\bmust\s+|\binvalid\b|\bnot\s+allowed\b|\bcharacters?\b|\bminimum\b|\bplease\s+(?:enter|select)\b|\bmatch\b|at\s+least|uppercase|lowercase)/i
      const editableFieldQuery =
        'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea'
      const isActiveHelpBlockError = (node: Element, txt: string): boolean => {
        if (!node.classList.contains('help-block')) return true
        if (isRedValidationColor(node) || validationPhraseRe.test(txt)) return true
        let cur: Element | null = node
        for (let depth = 0; depth < 5 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
          if (cur.tagName === 'FORM') break
          const cls = typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''
          if (/(?:^|[\s_-])(?:errors?|invalid|danger)(?:$|[\s_-])/i.test(cls)) return true
          cur = cur.parentElement
        }
        return false
      }

      const extractInlineError = (el: Element): string | undefined => {
        const inlineErrSel =
          '.invalid-feedback, .invalid, .error-message, .form-error, .field-error, label.error, span.error, p.error, div.error, .error, .err, .validation, .help-block, [role="alert"], .alert-danger, .alert-error, .text-danger, [class*="text-red-"], [class*="field-error" i], [class*="validation" i], [id$="-error"]'
        const staticAuthSwitchRe =
          /(?:^|[^a-z])already\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*\?|\balready\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*[:\-–—|]?\s*(?:sign\s*in|log\s*in|login)\b/i
        const readErrNode = (node: Element | null, minLen = 3, allowHelpBlock = false): string | undefined => {
          if (!node || !isVis(node) || node.closest('button, a')) return undefined
          if (activeDialog && (node === activeDialog || node.contains(activeDialog))) {
            return undefined
          }
          if (
            node.tagName === 'FORM' ||
            node.matches('dialog, [role="dialog"], [aria-modal="true"], .modal, .modal-dialog, .modal-content, .modal-body') ||
            node.querySelector('form, input:not([type="hidden"]), select, textarea') ||
            node.querySelectorAll('label').length >= 2
          ) {
            return undefined
          }
          const t = norm(node.textContent || '')
          if (!allowHelpBlock && !isActiveHelpBlockError(node, t)) return undefined
          if ((t.match(/\*/g) || []).length >= 2 || /^[*\s]+$/.test(t) || staticAuthSwitchRe.test(t)) {
            return undefined
          }
          return t.length >= minLen && t.length <= 180 ? t : undefined
        }
        const isRedShortValidationNode = (node: Element): boolean => {
          if (node === el || node.contains(el) || !isVis(node) || node.closest('button, a')) return false
          if (!['SPAN', 'P', 'DIV', 'SMALL', 'LABEL', 'LI', 'EM', 'STRONG'].includes(node.tagName)) {
            return false
          }
          if (node.children.length > 2 || node.querySelector('input:not([type="hidden"]), select, textarea')) {
            return false
          }
          const t = norm(node.textContent || '')
          if (t.length < 8 || t.length > 180 || !validationPhraseRe.test(t)) return false
          return isRedValidationColor(node) || hasRedValidationBorder(el)
        }
        const errMsgAttr = el.getAttribute('aria-errormessage')
        if (errMsgAttr) {
          const isAriaInvalid = el.getAttribute('aria-invalid') === 'true'
          for (const lid of errMsgAttr.split(/\s+/)) {
            const found = readErrNode(document.getElementById(lid), 3, isAriaInvalid)
            if (found) return found
          }
        }
        const desc = el.getAttribute('aria-describedby')
        if (desc) {
          for (const lid of desc.split(/\s+/)) {
            const targetNode = document.getElementById(lid)
            if (
              targetNode &&
              (el.getAttribute('aria-invalid') === 'true' ||
                targetNode.matches(inlineErrSel) ||
                isRedShortValidationNode(targetNode))
            ) {
              const found = readErrNode(targetNode)
              if (found) return found
            }
          }
        }
        const nextSib = el.nextElementSibling
        if (nextSib) {
          if (nextSib.matches(inlineErrSel)) {
            const found = readErrNode(nextSib)
            if (found) return found
          } else if (isRedShortValidationNode(nextSib)) {
            const found = readErrNode(nextSib, 8)
            if (found) return found
          } else {
            const nestedInSib = Array.from(nextSib.querySelectorAll(inlineErrSel)).find(
              (n) => isVis(n) && !n.closest('button, a')
            )
            const found = readErrNode(nestedInSib || null)
            if (found) return found
            const nestedRedInSib = Array.from(
              nextSib.querySelectorAll('span, p, div, small, label')
            ).find(isRedShortValidationNode)
            const redSibFound = readErrNode(nestedRedInSib || null, 8)
            if (redSibFound) return redSibFound
          }
        }
        let wrapper: Element | null = el.closest('.form-group, .field, .mb-3, .input-group, fieldset, td')
        // Ignore multi-input containers so errors on one field never bleed onto sibling inputs
        if (wrapper && Array.from(wrapper.querySelectorAll(editableFieldQuery)).filter(isVis).length > 1) {
          wrapper = null
        }
        if (!wrapper) {
          let cur: Element | null = el.parentElement
          for (let depth = 0; depth < 3 && cur && cur !== document.body && cur.tagName.toLowerCase() !== 'form'; depth++) {
            const visInputCount = Array.from(cur.querySelectorAll(editableFieldQuery)).filter(isVis).length
            if (visInputCount > 1) break
            wrapper = cur
            cur = cur.parentElement
          }
        }
        if (wrapper) {
          const errNode = Array.from(wrapper.querySelectorAll(inlineErrSel)).find(
            (n) => n !== el && !n.contains(el) && isVis(n) && !n.closest('button, a')
          )
          const found = readErrNode(errNode || null)
          if (found) return found
          const redMsgNode = Array.from(
            wrapper.querySelectorAll('span, p, small, label, div, li, em, strong')
          ).find(isRedShortValidationNode)
          const redFound = readErrNode(redMsgNode || null, 8)
          if (redFound) return redFound
        }
        return undefined
      }

      const otpGroupFirstLen = new Map<Element, number>()
      const otpGroupSkip = new Set<Element>()
      const isOtpBoxInput = (node: Element): boolean => {
        if (node.tagName.toLowerCase() !== 'input' || !isVis(node)) return false
        const t = (node.getAttribute('type') || 'text').toLowerCase()
        if (!['text', 'tel', 'number', 'password', ''].includes(t)) return false
        return node.getAttribute('maxlength') === '1'
      }
      for (const { el } of orderedWithRegion) {
        if (!isOtpBoxInput(el) || otpGroupFirstLen.has(el) || otpGroupSkip.has(el)) continue
        const containers = [el.parentElement, el.parentElement?.parentElement].filter(
          (c): c is HTMLElement =>
            Boolean(c && c !== document.body && c !== document.documentElement)
        )
        for (const container of containers) {
          const allVisInputs = Array.from(
            container.querySelectorAll('input:not([type="hidden"])')
          ).filter(isVis)
          const idxInCont = allVisInputs.indexOf(el)
          if (idxInCont === -1) continue
          let start = idxInCont
          while (start > 0 && isOtpBoxInput(allVisInputs[start - 1])) start--
          let end = idxInCont
          while (end + 1 < allVisInputs.length && isOtpBoxInput(allVisInputs[end + 1])) end++
          const run = allVisInputs.slice(start, end + 1)
          if (run.length >= 4 && run.length <= 8) {
            otpGroupFirstLen.set(run[0], run.length)
            for (let k = 1; k < run.length; k++) otpGroupSkip.add(run[k])
            break
          }
        }
      }

      const elements: ObservedElement[] = []
      const agentElMap = new Map<string, Element>()
      const sigCounts = new Map<string, number>()
      let idx = initIdx
      let galleryImgIdx = 1

      const cleanThumbLabel = (raw: string | null | undefined): string => {
        const t = norm(raw || '')
        if (!t || t.length < 2 || t.length > 50) return ''
        if (/^(?:https?:\/\/|data:|blob:|\/)/i.test(t) || t.includes('/')) return ''
        if (/^\d+(?:\s*[x×]\s*\d+)?$/i.test(t) || /^\d+(?:\.\d+)?\s*(?:kb|mb|gb|bytes?)$/i.test(t)) return ''
        if (
          /^(?:image|img|photo|picture|pic|thumbnail|thumb|media|gallery|preview|avatar|untitled|upload|file|select|selected|choose|chosen|active|✓|✔|×)(?:\s*#?\d+)?$/i.test(
            t
          )
        ) {
          return ''
        }
        if (/^(?:gallery|media|uploaded|library)\s+(?:image|photo|picture|thumbnail)(?:\s*#?\d+)?$/i.test(t)) {
          return ''
        }
        if (/^\d{6,}/.test(t)) return ''
        if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(t)) return ''
        if (/\b[0-9a-f]{12,}\b/i.test(t)) return ''
        if (/\.(?:jpe?g|png|webp|gif|svg|avif|bmp|tiff?)$/i.test(t)) {
          const stem = t.replace(/\.[a-z0-9]+$/i, '')
          if (
            /\d{4,}|[0-9a-f]{8,}|^(?:img|image|photo|pic|file|upload|media|screenshot|dsc|pxl)[-_]?\d+/i.test(
              stem
            )
          ) {
            return ''
          }
        }
        if (/\d{6,}/.test(t) || /(?:^|[-_])[0-9a-f]{10,}(?:[-_]|$)/i.test(t)) return ''
        return t
      }

      const totalFinalSubmits = orderedWithRegion.filter((x) => isFinalSubmitButton(x.el)).length
      let seenFinalSubmits = 0

      for (const { el, region } of orderedWithRegion) {
        const isFinalSubmit = isFinalSubmitButton(el)
        if (isFinalSubmit) seenFinalSubmits++
        const remainingFinalSubmits = Math.max(0, totalFinalSubmits - seenFinalSubmits)
        if (!isFinalSubmit && elements.length >= 150 - remainingFinalSubmits) continue
        if (otpGroupSkip.has(el)) continue
        const otpLen = otpGroupFirstLen.get(el)
        const tag = el.tagName.toLowerCase()
        const typeAttr = (el.getAttribute('type') || '').toLowerCase()
        const isFileTrigger = fileTriggerMap.has(el) || el.getAttribute('data-agent-dropzone') === 'true'
        const isModalMediaThumb = modalMediaThumbnails.has(el) && !isFileTrigger
        if (tag === 'input' && typeAttr === 'hidden') continue
        if (tag === 'input' && typeAttr === 'file' && !isVis(el) && !isFileTrigger) continue

        if (el.classList.contains('ui-dialog-titlebar-close')) {
          const rClose = el.getBoundingClientRect()
          if (rClose.width < 10 || rClose.height < 10 || !isVis(el)) continue
        }

        const styledProxy = resolveStyledInputProxy(el)
        const rawRect = el.getBoundingClientRect()
        const isBodyEditable = el === document.body && isEditableRoot(el)
        const rect =
          isBodyEditable && (rawRect.width <= 1 || rawRect.height <= 1)
            ? ({
                left: 0,
                top: 0,
                right: window.innerWidth || 300,
                bottom: window.innerHeight || 120,
                width: window.innerWidth || 300,
                height: window.innerHeight || 120,
              } as DOMRect)
            : styledProxy && (rawRect.width <= 1 || rawRect.height <= 1)
              ? styledProxy.getBoundingClientRect()
              : rawRect
        const elRect = {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        }
        const ownPosition = window.getComputedStyle(el).position
        let topNavPosition: string | undefined =
          ownPosition === 'fixed' || ownPosition === 'sticky' ? ownPosition : undefined
        if (!topNavPosition) {
          let cur: Element | null = el.parentElement
          while (cur && cur !== document.body && cur !== activeDialog) {
            const pos = window.getComputedStyle(cur).position
            if ((pos === 'fixed' || pos === 'sticky') && cur.getBoundingClientRect().top < 150) {
              topNavPosition = pos
              break
            }
            cur = cur.parentElement
          }
        }
        const inPasswordForm = Boolean(el.closest('form')?.querySelector('input[type="password"]'))
        const inView = (() => {
          if (frameHostEl) {
            try {
              const pWin = frameHostEl.ownerDocument?.defaultView
              if (pWin) {
                const hr = frameHostEl.getBoundingClientRect()
                const pVw = pWin.innerWidth || 1280
                const pVh = pWin.innerHeight || 720
                return hr.bottom > 0 && hr.top < pVh && hr.right > 0 && hr.left < pVw
              }
            } catch {
              // ignore sandboxed parent frame access
            }
          }
          if (isFileTrigger) {
            const tr = el.getBoundingClientRect()
            if (tr.width > 1 && tr.height > 1) {
              return (
                tr.bottom > 0 &&
                tr.top < window.innerHeight &&
                tr.right > 0 &&
                tr.left < window.innerWidth
              )
            }
            return true
          }
          return (
            rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            rect.right > 0 &&
            rect.left < window.innerWidth
          )
        })()

        let occluded = false
        if (
          inView &&
          !styledProxy &&
          !isBodyEditable &&
          !el.matches('select.select2-hidden-accessible') &&
          !(tag === 'input' && typeAttr === 'file')
        ) {
          const cx = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2))
          const cy = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2))
          const topEl = sentinelDom?.deepElementFromPoint
            ? sentinelDom.deepElementFromPoint(cx, cy)
            : document.elementFromPoint(cx, cy)
          const isSiblingSelectOverlay =
            tag === 'select' &&
            Boolean(topEl && el.parentElement && el.parentElement.contains(topEl)) &&
            !topEl?.closest('[role="dialog"], [aria-modal="true"], .modal.show, .swal2-container')
          occluded = Boolean(
            topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el) && !isSiblingSelectOverlay
          )
        }

        const roleAttr = el.getAttribute('role') || ''
        const isContentEditable = isEditableRoot(el)
        const isImageInput = tag === 'input' && typeAttr === 'image'
        const isInputButton = tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(typeAttr)

        const role = isFileTrigger
          ? 'file'
          : isModalMediaThumb
            ? roleAttr === 'option' || roleAttr === 'button'
              ? roleAttr
              : 'button'
            : isImageInput
              ? 'button'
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
        else if (isModalMediaThumb) widget = undefined
        else if (otpLen) widget = 'otp_group'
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
        let fallbackHeadingLabel = ''
        let hostIframeRequired = false
        const noisyCounterRe =
          /^\s*(?:(?:text|word|char(?:acter)?)\s*count\s*:?\s*)?\d+\s*(?:\/\s*\d+|\s*(?:words?|chars?|characters?)(?:\s*(?:left|remaining|max))?)?\s*$/i
        const noisyUnitRe = /^(?:years?|months?|days?|hrs?|hours?|mins?|inr|usd|eur|gbp|rs\.?|%|\+\d{1,3})$/i
        const genericSectionHeadingRe =
          /^(?:personal|account|contact|address|professional|profile|basic|company|business|other|additional)\s+(?:details|info|information)$/i
        const genericIframeTitleRe = /^(?:rich\s*text(?:\s*area|\s*editor)?|wysiwyg(?:\s*editor)?|editor|iframe)$/i

        // Resolve label from parent document when scanning a same-origin WYSIWYG editor <iframe> body.
        let hostIframeLabel = ''
        if (isBodyEditable && frameHostEl) {
          try {
            const pDoc = frameHostEl.ownerDocument
            const pWin = pDoc?.defaultView
            const isParentNodeVis = (n: Element | null): boolean =>
              Boolean(n && pWin && !isHiddenOrClippedNode(n, pWin) && !isCollapsedAncestor(n, pWin))
            const hostId = frameHostEl.id || ''
            const hostForLbl =
              hostId && pDoc
                ? Array.from(pDoc.querySelectorAll(`label[for="${CSS.escape(hostId)}"]`))
                    .filter((n) => !isErrorLabelNode(n))
                    .map((n) => norm(n.textContent))
                    .find(Boolean) || ''
                : ''
            const hostAriaLabelledBy = (frameHostEl.getAttribute('aria-labelledby') || '')
              .split(/\s+/)
              .filter(Boolean)
              .map((lid) => norm(pDoc?.getElementById(lid)?.textContent || ''))
              .filter(Boolean)
              .join(' ')
            const hostGroup = frameHostEl.closest(
              '.form-group, .field, .mb-3, .input-group, [class*="form-group" i], [class*="field" i], fieldset, td'
            )
            let hostGroupLbl = ''
            if (hostGroup) {
              const lblNode = Array.from(
                hostGroup.querySelectorAll('label:not(.error), .form-label, .control-label, legend, h4, h5, h6')
              ).find(
                (n) =>
                  isParentNodeVis(n) &&
                  !isErrorLabelNode(n) &&
                  !n.closest('button, a, [class*="toolbar" i]') &&
                  !noisyCounterRe.test(norm(n.textContent))
              )
              if (lblNode) hostGroupLbl = norm(lblNode.textContent)
              if (
                hostGroup.querySelector('textarea[required], input[required], [aria-required="true"]') ||
                frameHostEl.getAttribute('aria-required') === 'true'
              ) {
                hostIframeRequired = true
              }
            }
            let hostPrevLbl = ''
            if (!hostGroupLbl) {
              let walk: Element | null = frameHostEl
              for (let depth = 0; depth < 3 && walk && walk !== pDoc?.body; depth++) {
                let prev: Element | null = walk.previousElementSibling
                while (prev) {
                  if (
                    isParentNodeVis(prev) &&
                    !isErrorLabelNode(prev) &&
                    !prev.matches('[class*="toolbar" i]') &&
                    !prev.querySelector('input:not([type="hidden"]), select, textarea')
                  ) {
                    if (prev.matches('label, h4, h5, h6, strong, .form-label')) {
                      const t = norm(prev.textContent)
                      if (t && t.length <= 80 && !noisyCounterRe.test(t)) {
                        hostPrevLbl = t
                        break
                      }
                    }
                    const innerLbl = Array.from(
                      prev.querySelectorAll('label:not(.error), h4, h5, h6, .form-label')
                    )
                      .filter((n) => isParentNodeVis(n) && !n.closest('button, a, [class*="toolbar" i]'))
                      .map((n) => norm(n.textContent))
                      .find((t) => Boolean(t && t.length <= 80 && !noisyCounterRe.test(t)))
                    if (innerLbl) {
                      hostPrevLbl = innerLbl
                      break
                    }
                  }
                  prev = prev.previousElementSibling
                }
                if (hostPrevLbl) break
                walk = walk.parentElement
              }
            }
            const rawHostTitle = norm(frameHostEl.getAttribute('title') || '')
            const cleanHostTitle = genericIframeTitleRe.test(rawHostTitle) ? '' : rawHostTitle
            hostIframeLabel = firstNonEmpty(
              frameHostEl.getAttribute('aria-label'),
              hostAriaLabelledBy,
              hostForLbl,
              hostGroupLbl,
              hostPrevLbl,
              cleanHostTitle,
              humanizeId(frameHostEl.getAttribute('name') || hostId),
              rawHostTitle
            )
            if (/\*/.test(`${hostForLbl} ${hostGroupLbl} ${hostPrevLbl} ${hostIframeLabel}`)) {
              hostIframeRequired = true
            }
          } catch {
            // ignore cross-frame parent inspection error
          }
        }

        if (
          !forLabel &&
          !parentLabel &&
          !hostIframeLabel &&
          !isInputButton &&
          (tag === 'input' || tag === 'textarea' || tag === 'select' || isContentEditable)
        ) {
          const group = el.closest(
            '.form-group, .field, .mb-3, .input-group, [class*="form-group" i], [class*="field" i], fieldset, td'
          )
          const countGroupControls = (root: Element): number =>
            Array.from(
              root.querySelectorAll(
                'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea, [contenteditable="true"]'
              )
            ).filter(isVis).length
          if (group && countGroupControls(group) <= 2) {
            const lbl = Array.from(
              group.querySelectorAll('label:not(.error), .form-label, .control-label, legend')
            ).find((n) => !isErrorLabelNode(n) && !n.closest('button, a, [class*="toolbar" i]'))
            if (lbl) {
              const txt = norm(lbl.textContent)
              if (txt && !noisyCounterRe.test(txt) && !noisyUnitRe.test(txt)) {
                containerLabel = txt
              }
            }
          } else if (el.parentElement && countGroupControls(el.parentElement) === 1) {
            const lbl = el.parentElement.querySelector('label:not(.error)')
            if (lbl && !isErrorLabelNode(lbl) && !lbl.closest('button, a, [class*="toolbar" i]')) {
              const txt = norm(lbl.textContent)
              if (txt && !noisyCounterRe.test(txt) && !noisyUnitRe.test(txt)) {
                containerLabel = txt
              }
            }
          }

          if (!containerLabel) {
            const headingLabelSel = 'label, h4, h5, h6, .form-label, strong, p, span'
            const isValidHeadingLabel = (node: Element | null, allowMajorHeading = false): string => {
              if (!node || node === el || node.contains(el) || el.contains(node) || !isVis(node) || isErrorLabelNode(node)) {
                return ''
              }
              if (node.closest('button, a, [class*="toolbar" i]')) return ''
              const nTag = node.tagName.toLowerCase()
              if (!allowMajorHeading && ['h1', 'h2', 'h3'].includes(nTag)) return ''
              if (['h1', 'h2', 'h3'].includes(nTag)) {
                const parentInputs = node.parentElement ? countGroupControls(node.parentElement) : 0
                if (parentInputs > 1) return ''
              }
              if (node.querySelector('input:not([type="hidden"]), select, textarea, button')) return ''
              const t = norm(node.textContent || '')
              if (!t || t.length > 80) return ''
              if (noisyCounterRe.test(t) || noisyUnitRe.test(t)) return ''
              return t
            }
            const findPrecedingSiblingLabel = (startNode: Element, allowMajor: boolean): string => {
              let prev: Element | null = startNode.previousElementSibling
              while (prev) {
                const direct = isValidHeadingLabel(prev, allowMajor)
                if (direct) return direct
                // Skip past formatting toolbars (e.g. B / I / U buttons) to reach the field's preceding <label>
                const isToolbarLike =
                  prev.matches('[class*="toolbar" i], [role="toolbar"]') ||
                  (prev.querySelectorAll('button').length > 0 &&
                    !prev.querySelector('input:not([type="hidden"]), select, textarea, [contenteditable="true"]'))
                if (!isToolbarLike && prev.querySelector('input:not([type="hidden"]), select, textarea, [contenteditable="true"]')) {
                  break
                }
                if (!isToolbarLike) {
                  const nested = Array.from(prev.querySelectorAll('label:not(.error), h4, h5, h6, .form-label'))
                    .map((n) => isValidHeadingLabel(n, allowMajor))
                    .find(Boolean)
                  if (nested) return nested
                }
                prev = prev.previousElementSibling
              }
              return ''
            }
            const prevSibTxt = findPrecedingSiblingLabel(el, true)
            if (prevSibTxt) {
              fallbackHeadingLabel = prevSibTxt
            } else {
              let wrapper: Element | null = el.parentElement
              for (let depth = 0; depth < 3 && wrapper && wrapper !== document.body; depth++) {
                const visInputs = countGroupControls(wrapper)
                if (visInputs > 2) break
                const parentPrev = findPrecedingSiblingLabel(wrapper, visInputs <= 1)
                const cand = Array.from(wrapper.querySelectorAll(headingLabelSel))
                  .filter((n) => Boolean(n.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))
                  .map((n) => isValidHeadingLabel(n, visInputs <= 1))
                  .find(Boolean)
                if (cand) {
                  fallbackHeadingLabel = cand
                  break
                }
                if (parentPrev) {
                  fallbackHeadingLabel = parentPrev
                  break
                }
                wrapper = wrapper.parentElement
              }
            }
          }
        }

        const rawPlaceholder =
          el.getAttribute('placeholder') ||
          el.getAttribute('data-placeholder') ||
          inp.placeholder ||
          ''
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

        const cleanFallbackHeading =
          fallbackHeadingLabel && !genericSectionHeadingRe.test(fallbackHeadingLabel.replace(/\*+/g, '').trim())
            ? fallbackHeadingLabel
            : ''
        const resolvedPlaceholderOrHeading = (() => {
          if (safePlaceholder) {
            if (
              cleanFallbackHeading &&
              cleanFallbackHeading.includes('*') &&
              !safePlaceholder
                .toLowerCase()
                .includes(cleanFallbackHeading.replace(/\*+/g, '').trim().toLowerCase())
            ) {
              return `${cleanFallbackHeading} (${safePlaceholder})`
            }
            return safePlaceholder
          }
          return cleanFallbackHeading
        })()

        let name = ''
        if (isImageInput) {
          name = resolveImageInputLabel(el).slice(0, 80)
        } else if (isModalMediaThumb) {
          const thumbImg = (
            tag === 'img'
              ? el
              : Array.from(el.querySelectorAll('img')).find((im) => {
                if (!isVis(im)) return false
                const r = im.getBoundingClientRect()
                return r.width >= 40 && r.height >= 40
              }) || el.querySelector('img')
          ) as HTMLImageElement | null
          const thumbLabel = firstNonEmpty(
            cleanThumbLabel(el.getAttribute('aria-label')),
            cleanThumbLabel(ariaLabelledByText),
            cleanThumbLabel(el.getAttribute('title')),
            cleanThumbLabel(el.getAttribute('alt')),
            thumbImg ? cleanThumbLabel(thumbImg.getAttribute('aria-label')) : '',
            thumbImg ? cleanThumbLabel(thumbImg.getAttribute('title')) : '',
            thumbImg ? cleanThumbLabel(thumbImg.getAttribute('alt')) : '',
            tag !== 'img' ? cleanThumbLabel(el.textContent) : ''
          )
          name = (thumbLabel || `Gallery image ${galleryImgIdx++}`).slice(0, 80)
        } else {
          const hasAccessibleName = Boolean(
            firstNonEmpty(
              el.getAttribute('aria-label'),
              ariaLabelledByText,
              el.getAttribute('title'),
              el.getAttribute('alt'),
              el.textContent
            )
          )
          const inferredSearchLabel = !hasAccessibleName ? inferIconOnlySearchLabel(el) : ''
          const inferredEdgeLabel = !hasAccessibleName ? inferFloatingEdgeTriggerLabel(el) : ''
          name = firstNonEmpty(
            isFileTrigger ? fileTriggerMap.get(el) : '',
            el.getAttribute('aria-label'),
            ariaLabelledByText,
            hostIframeLabel,
            el.getAttribute('title'),
            isInputButton ? inp.value : '',
            forLabel,
            parentLabel,
            siblingOrWrapperLabel,
            containerLabel,
            resolvedPlaceholderOrHeading,
            tag === 'select'
              ? (el as HTMLSelectElement).options[0]?.text
              : isContentEditable
                ? ''
                : el.textContent,
            inferredSearchLabel,
            inferredEdgeLabel,
            humanizeId(el.getAttribute('name') || inp.name || ''),
            humanizeId(idAttr),
            isContentEditable ? 'Rich Text Editor' : '',
            iconName ? `icon:${iconName}` : ''
          ).slice(0, 80)
        }

        const rawVisibleText = norm(el.textContent || '')
        const isGenericEditTrigger =
          !isModalMediaThumb &&
          !isInputButton &&
          tag !== 'input' &&
          tag !== 'select' &&
          tag !== 'textarea' &&
          (/^(icon:)?(pencil|edit|pen|camera)$/i.test(name.trim()) ||
            (!rawVisibleText && Boolean(iconName && /^(pencil|edit|pen|camera)$/i.test(iconName))))

        if (isGenericEditTrigger) {
          const genericStopRe =
            /^(edit|add|upload|save|cancel|close|delete|remove|n\/?a|none|no\s+record(?:\s+found)?|not\s+added)$/i
          let contextLabel = ''
          let walk: Element | null = el.parentElement
          for (let depth = 0; depth < 3 && walk; depth++, walk = walk.parentElement) {
            const wTag = walk.tagName.toUpperCase()
            if (['BODY', 'HTML', 'MAIN', 'FORM'].includes(wTag)) break
            if (walk.querySelectorAll('h1, h2, h3, h4, h5, h6').length > 2) break

            const labelNodes = Array.from(
              walk.querySelectorAll(
                'h1, h2, h3, h4, h5, h6, label, dt, strong, b, .card-title, .section-title, .field-label, .title, .heading'
              )
            ).filter((n) => isVis(n) && n !== el && !el.contains(n) && !n.contains(el) && !n.closest('button, a'))

            const picked: string[] = []
            for (const ln of labelNodes) {
              const t = norm(ln.textContent || '').replace(/[*:\s]+$/, '').trim()
              if (
                t.length >= 2 &&
                t.length <= 42 &&
                !genericStopRe.test(t) &&
                !picked.some((p) => p.toLowerCase() === t.toLowerCase())
              ) {
                picked.push(t)
                if (picked.length >= 3) break
              }
            }
            if (picked.length > 0) {
              contextLabel = picked.join(' / ').slice(0, 60)
              break
            }

            const prevSib = el.previousElementSibling
            if (prevSib && isVis(prevSib) && !prevSib.matches('button, a, input, select, textarea')) {
              const pt = norm(prevSib.textContent || '').replace(/[*:\s]+$/, '').trim()
              if (pt.length >= 2 && pt.length <= 55 && !genericStopRe.test(pt)) {
                contextLabel = pt.slice(0, 60)
                break
              }
            }

            const clone = walk.cloneNode(true) as HTMLElement
            clone
              .querySelectorAll('button, a, input, select, textarea, svg, i, script, style')
              .forEach((n) => n.remove())
            const ownTxt = norm(clone.textContent || '').replace(/[*:\s]+$/, '').trim()
            if (ownTxt.length >= 2 && ownTxt.length <= 55 && !genericStopRe.test(ownTxt)) {
              contextLabel = ownTxt.slice(0, 60)
              break
            }
          }
          if (contextLabel) {
            name = `Edit "${contextLabel}"`.slice(0, 80)
          }
        }

        if (
          !name &&
          !iconName &&
          !el.getAttribute('aria-label') &&
          !el.getAttribute('title') &&
          !isFileTrigger &&
          !isContentEditable &&
          !isModalMediaThumb &&
          ['div', 'span', 'a', 'li'].includes(tag)
        ) {
          continue
        }

        const hasStarInLabelOrSiblings = (node: Element | null | undefined): boolean => {
          if (!node || isErrorLabelNode(node)) return false
          if (/\*/.test(node.textContent || '')) return true
          const next = node.nextElementSibling
          if (
            next &&
            !isErrorLabelNode(next) &&
            next.matches('span, sup, abbr, em, strong') &&
            /\*/.test(next.textContent || '')
          ) {
            return true
          }
          const parent = node.parentElement
          if (
            parent &&
            parent.querySelectorAll('input:not([type="hidden"]), select, textarea').length === 0 &&
            /\*/.test(parent.textContent || '')
          ) {
            return true
          }
          return false
        }
        const fieldGroup = el.closest(
          '.form-group, .field, .mb-3, .input-group, [class*="form-group" i], [class*="field" i], fieldset, td'
        )
        const hasGroupStarMarker = (() => {
          if (!fieldGroup) return false
          const groupControls = Array.from(
            fieldGroup.querySelectorAll(
              'input:not([type="hidden"]), select, textarea, [contenteditable="true"]'
            )
          ).filter(isVis)
          if (groupControls.length > 1) return false
          return Array.from(
            fieldGroup.querySelectorAll(
              'label:not(.error), .form-label, .control-label, legend, span.required, span.mandatory, span.star, .required, .mandatory, .star, sup, abbr[title*="required" i]'
            )
          ).some((n) => !isErrorLabelNode(n) && !n.closest('button, a, [class*="toolbar" i]') && /\*/.test(n.textContent || ''))
        })()

        const required =
          el.hasAttribute('required') ||
          el.getAttribute('aria-required') === 'true' ||
          hostIframeRequired ||
          forLabelNodes.some(hasStarInLabelOrSiblings) ||
          hasStarInLabelOrSiblings(closestLbl) ||
          hasGroupStarMarker ||
          /\*/.test(
            [
              name,
              forLabel,
              parentLabel,
              siblingOrWrapperLabel,
              containerLabel,
              fallbackHeadingLabel,
              rawPlaceholder,
            ]
              .filter(Boolean)
              .join(' ')
          )

        const inlineError =
          !isInputButton &&
          (tag === 'input' || tag === 'textarea' || tag === 'select' || isContentEditable)
            ? extractInlineError(el)
            : undefined

        let constraints: ObservedElement['constraints'] | undefined
        if ((tag === 'input' && !isInputButton) || tag === 'textarea' || tag === 'select') {
          const c: NonNullable<ObservedElement['constraints']> = {}
          if (tag === 'input' || tag === 'textarea') {
            const minLen = (el as HTMLInputElement | HTMLTextAreaElement).minLength
            if (typeof minLen === 'number' && minLen > 0) c.minLength = minLen
            const maxLen = (el as HTMLInputElement | HTMLTextAreaElement).maxLength
            if (otpLen) c.maxLength = otpLen
            else if (typeof maxLen === 'number' && maxLen > 0 && maxLen < 100000) c.maxLength = maxLen
          }
          const minAttr = (el.getAttribute('min') || '').trim()
          if (minAttr) c.min = minAttr
          const maxAttr = (el.getAttribute('max') || '').trim()
          if (maxAttr) c.max = maxAttr
          const patAttr = (el.getAttribute('pattern') || '').trim()
          if (patAttr) c.pattern = patAttr.slice(0, 60)
          const accAttr = (el.getAttribute('accept') || '').trim()
          if (accAttr) c.accept = accAttr.slice(0, 60)

          const rawInputVal = (el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value
          let isUserInvalid = false
          try {
            isUserInvalid = el.matches(':user-invalid')
          } catch {
            isUserInvalid = false
          }
          const hasInteractedInvalid =
            Boolean(rawInputVal) ||
            el.getAttribute('aria-invalid') === 'true' ||
            Boolean(inlineError) ||
            isUserInvalid
          const validity = (el as HTMLInputElement).validity
          if (hasInteractedInvalid && validity && !validity.valid) {
            const vMsg = norm((el as HTMLInputElement).validationMessage || '').slice(0, 100)
            if (vMsg) c.validationMessage = vMsg
          }
          if (Object.keys(c).length > 0) constraints = c
        }

        const linkedFileRef = el.getAttribute('data-agent-file-ref') || ''
        const linkedFileInput = linkedFileRef
          ? (document.querySelector(
            `input[type="file"][data-agent-file-id="${CSS.escape(linkedFileRef)}"]`
          ) as HTMLInputElement | null)
          : null
        if (linkedFileInput) {
          const linkedAccept = (linkedFileInput.getAttribute('accept') || '').trim()
          if (linkedAccept && !constraints?.accept) {
            constraints = { ...(constraints || {}), accept: linkedAccept.slice(0, 60) }
          }
        }

        const rowContext =
          role === 'button' || role === 'link' || role === 'checkbox'
            ? extractRowContext(el)
            : undefined

        const isFileControl = isFileTrigger || role === 'file' || (tag === 'input' && typeAttr === 'file')
        const uploadScope = isFileControl
          ? el.closest(
            '.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .card, .panel, .box, [class*="upload" i], [class*="resume" i], .col, [class*="col-"], .row, section'
          ) || el.parentElement
          : null
        const uploadFormScope = isFileControl ? el.closest('form') || uploadScope : null
        const placeholderImgRe = /default|placeholder|avatar-empty|no-image/i
        const uploadScopeHasError = Boolean(
          uploadScope &&
          Array.from(
            uploadScope.querySelectorAll(
              '.invalid-feedback, .error-message, .form-error, label.error, span.error, p.error, div.error, .help-block, [role="alert"], small.text-danger, p.text-danger, span.text-danger, [class*="text-red-"], [id$="-error"]'
            )
          ).some((errNode) => {
            if (!isVis(errNode) || errNode.closest('button, a')) return false
            const errTxt = norm(errNode.textContent || '')
            return (
              errTxt.length >= 3 &&
              /\b(required|invalid|error|please\s+upload|unsupported|must\s+be|only\s+pdf|only\s+image|file|resume|image)\b/i.test(
                errTxt
              )
            )
          })
        )
        const scopeFileInputs: HTMLInputElement[] = []
        if (linkedFileInput) scopeFileInputs.push(linkedFileInput)
        if (uploadScope) {
          for (const fi of Array.from(uploadScope.querySelectorAll('input[type="file"]'))) {
            if (!scopeFileInputs.includes(fi as HTMLInputElement)) {
              scopeFileInputs.push(fi as HTMLInputElement)
            }
          }
        }
        const hasUploadedFilenameText = Boolean(
          uploadScope &&
          Array.from(uploadScope.querySelectorAll('a, span, p, div, small, strong, li')).some(
            (node) => {
              if (!isVis(node) || node.children.length > 2) return false
              const txt = norm(node.textContent || '')
              if (!txt || txt.length > 140) return false
              if (
                /\b(allowed|supported|accepted|only|format|formats|upload\s+your|max\s+size)\b/i.test(
                  txt
                )
              ) {
                return false
              }
              return /[a-z0-9_-]+\.(pdf|docx?|png|jpe?g|webp)\b/i.test(txt)
            }
          )
        )
        const hasUploadedFile =
          isFileControl &&
          !uploadScopeHasError &&
          Boolean(
            (tag === 'input' &&
              typeAttr === 'file' &&
              (((inp as HTMLInputElement).files?.length ?? 0) > 0 || Boolean(inp.value))) ||
            scopeFileInputs.some(
              (fi) => (fi.files?.length ?? 0) > 0 || Boolean((fi.value || '').trim())
            ) ||
            hasUploadedFilenameText ||
            (uploadScope &&
              Array.from(uploadScope.querySelectorAll('img')).some((img) => {
                if (!isVis(img)) return false
                const src = img.getAttribute('src') || ''
                if (!src || placeholderImgRe.test(src)) return false
                return (
                  src.startsWith('data:image') ||
                  src.startsWith('blob:') ||
                  /\/(uploads|temp)\//i.test(src)
                )
              })) ||
            (uploadScope &&
              Array.from(
                uploadScope.querySelectorAll(
                  '[id*="preview" i], [class*="preview" i], .avatar-preview, .profile-pic'
                )
              ).some((node) => {
                if (!isVis(node)) return false
                const bg = window.getComputedStyle(node).backgroundImage || ''
                return bg.startsWith('url(') && !/none|default|placeholder|no-image/i.test(bg)
              })) ||
            (uploadFormScope &&
              Array.from(uploadFormScope.querySelectorAll('input[type="hidden"]')).some((hid) => {
                const h = hid as HTMLInputElement
                const key = `${h.name || ''} ${h.id || ''}`
                const valTrim = (h.value || '').trim()
                return (
                  (/image|avatar|photo|pic|crop/i.test(key) && valTrim.length > 10) ||
                  (/resume|cv|document|file/i.test(key) && valTrim.length >= 3)
                )
              }))
          )
        const hintParts = [
          hasUploadedFile ? 'uploaded=true' : '',
          otpLen ? `otpLen=${otpLen}` : '',
          typeAttr === 'submit' ? 'type=submit' : typeAttr === 'image' ? 'type=image' : '',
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
        agentElMap.set(agentId, el)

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
          : (tag === 'label' || role === 'tab' || role === 'option' || isModalMediaThumb) &&
            !linkedInput &&
            hasActiveClass
            ? true
            : undefined

        const toggleCls =
          tag === 'label' ||
            isModalMediaThumb ||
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

        let hrefPath: string | undefined
        const isNavRegion =
          region === 'header' || region === 'sidebar' || region === 'popup' || region === 'footer'
        const isModalOrAjaxTrigger =
          el.hasAttribute('data-toggle') ||
          el.hasAttribute('data-bs-toggle') ||
          el.hasAttribute('data-target') ||
          el.hasAttribute('data-bs-target') ||
          el.hasAttribute('data-remote') ||
          el.hasAttribute('data-fancybox') ||
          el.hasAttribute('onclick') ||
          /\b(modal|popup|fancybox|dialog|ajax|btn)\b/i.test(clsStr)
        if (tag === 'a' && isNavRegion && !isModalOrAjaxTrigger) {
          const rawHref = (el.getAttribute('href') || '').trim()
          if (
            rawHref &&
            rawHref !== '#' &&
            !rawHref.startsWith('#') &&
            !/^(javascript|mailto|tel):/i.test(rawHref)
          ) {
            try {
              const parsedHref = new URL(rawHref, window.location.href)
              if (
                parsedHref.origin === window.location.origin &&
                !/_add\b|\badd_|edit_|delete_|modal|popup/i.test(parsedHref.pathname)
              ) {
                const normalizedPath = `${parsedHref.pathname}${parsedHref.search}`
                  .replace(/\/{2,}/g, '/')
                  .slice(0, 80)
                if (normalizedPath) hrefPath = normalizedPath
              }
            } catch {
              // ignore malformed href
            }
          }
        }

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
          ...(constraints ? { constraints } : {}),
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
          ...(isInsideCarouselTrack(el) ? { inCarousel: true } : {}),
          ...(options ? { options } : {}),
          ...(optionsCount !== undefined ? { optionsCount } : {}),
          ...(awaitingParent ? { awaitingParent: true } : {}),
          ...(fPath.length ? { framePath: fPath } : {}),
          ...(hintParts ? { actionHint: hintParts } : {}),
          ...(hrefPath ? { hrefPath } : {}),
          ...(toggleCls ? { toggleCls } : {}),
          rect: elRect,
          ...(topNavPosition ? { position: topNavPosition } : {}),
          ...(inPasswordForm ? { inPasswordForm: true } : {}),
          sig: `${baseSig}|${occ}`,
        })
      }

      // Disambiguate duplicate generic action buttons ("Submit", "Save", etc.) using nearest section heading
      const genericActionBtnRe = /^(submit|save|update|continue|apply)$/i
      const genericBtnGroups = new Map<string, ObservedElement[]>()
      for (const elObj of elements) {
        const isBtn = elObj.role === 'button' || elObj.tag === 'button'
        if (!isBtn) continue
        const normName = norm(elObj.name).toLowerCase()
        if (!genericActionBtnRe.test(normName)) continue
        const list = genericBtnGroups.get(normName)
        if (list) list.push(elObj)
        else genericBtnGroups.set(normName, [elObj])
      }

      const findSectionContextForButton = (btnEl: Element | undefined): string => {
        if (!btnEl) return ''
        const headingSel =
          'h1, h2, h3, h4, h5, h6, legend, .card-title, .card-header, .section-title, .panel-title, .form-title, .modal-title, .title, .heading, strong, b'
        const cleanHeading = (raw: string): string =>
          norm(raw).replace(/[*:\s]+$/, '').trim()
        const isUsableHeadingNode = (node: Element | null): string => {
          if (!node || !isVis(node) || node === btnEl || node.contains(btnEl) || btnEl.contains(node)) {
            return ''
          }
          if (node.closest('button, a') || node.querySelector('input:not([type="hidden"]), select, textarea, button')) {
            return ''
          }
          const txt = cleanHeading(node.textContent || '')
          if (txt.length < 2 || txt.length > 50 || genericActionBtnRe.test(txt)) return ''
          return txt
        }

        const preferredContainers: Element[] = []
        const seenContainers = new Set<Element>()
        const pushContainer = (c: Element | null) => {
          if (
            c &&
            !seenContainers.has(c) &&
            !['BODY', 'HTML', 'MAIN'].includes(c.tagName.toUpperCase()) &&
            c.getAttribute('role') !== 'main'
          ) {
            seenContainers.add(c)
            preferredContainers.push(c)
          }
        }
        pushContainer(btnEl.closest('form'))
        pushContainer(btnEl.closest('.card, section, fieldset, .panel, .box, [class*="card" i], [class*="section" i]'))
        let walk: Element | null = btnEl.parentElement
        for (let depth = 0; depth < 5 && walk; depth++, walk = walk.parentElement) {
          pushContainer(walk)
        }

        for (const container of preferredContainers) {
          const headingsInContainer = Array.from(container.querySelectorAll(headingSel))
          let bestPreceding = ''
          for (const h of headingsInContainer) {
            const txt = isUsableHeadingNode(h)
            if (!txt) continue
            const pos = h.compareDocumentPosition(btnEl)
            if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
              bestPreceding = txt
            } else if (!bestPreceding) {
              bestPreceding = txt
            }
          }
          if (bestPreceding) return bestPreceding

          let sib: Element | null = container.previousElementSibling
          for (let sStep = 0; sStep < 2 && sib; sStep++, sib = sib.previousElementSibling) {
            const sibTxt = isUsableHeadingNode(sib)
            if (sibTxt) return sibTxt
            const nestedInSib = Array.from(sib.querySelectorAll(headingSel))
              .map((h) => isUsableHeadingNode(h))
              .find(Boolean)
            if (nestedInSib) return nestedInSib
          }
        }

        const formAncestor = btnEl.closest('form')
        if (formAncestor) {
          const formMeta = firstNonEmpty(
            formAncestor.getAttribute('aria-label'),
            formAncestor.getAttribute('data-form-name'),
            humanizeId(formAncestor.getAttribute('name') || ''),
            humanizeId(formAncestor.getAttribute('id') || '')
          )
          if (formMeta && formMeta.length >= 2 && formMeta.length <= 50 && !genericActionBtnRe.test(formMeta)) {
            return cleanHeading(formMeta)
          }
        }
        return ''
      }

      for (const group of genericBtnGroups.values()) {
        if (group.length < 2) continue
        for (const elObj of group) {
          const domEl = agentElMap.get(elObj.id)
          const ctx = findSectionContextForButton(domEl)
          if (!ctx) continue
          elObj.name = `${elObj.name} [${ctx.slice(0, 40)}]`.slice(0, 80)
          const newBaseSig = `${elObj.region}|${elObj.role}|${elObj.name}${elObj.rowContext ? `|${elObj.rowContext}` : ''}`
          const newOcc = (sigCounts.get(newBaseSig) || 0) + 1
          sigCounts.set(newBaseSig, newOcc)
          elObj.sig = `${newBaseSig}|${newOcc}`
        }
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
          dialogs: [] as Array<{ title: string; body?: string; closeId?: string; confirmId?: string; confirmLabel?: string }>,
          hasFloatingPopup: visiblePopups.length > 0,
          alerts: [] as string[],
          errors: [] as string[],
          forms: [] as ObservedFormSummary[],
          emptySections: [] as EmptySectionGap[],
          layoutIssues: [] as LayoutIssue[],
          sectionSummaries: [] as Array<{ heading: string; snippet: string }>,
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

      // --- Page Structure: Headings, Alerts, Forms, Tables & Dialogs ---
      // Scope summary extraction strictly to activeDialog when a modal is open
      const queryRoot: Document | Element = activeDialog || document

      const headings = Array.from(queryRoot.querySelectorAll('h1, h2, h3'))
        .filter(isVis)
        .map((h) => norm(h.textContent || '').slice(0, 80))
        .filter(Boolean)
        .slice(0, 12)

      const errorAndToastSelector =
        '[role="alert"], .alert-danger, .alert-error, .text-danger, .invalid-feedback, .invalid, .field-error, .err, .validation, .help-block, label.error, span.error, p.error, div.error, .error, .error-message, .form-error, .toast-error, .toast-message, .swal2-html-container, .swal2-title, .Toastify__toast--error, [data-sonner-toast][data-type="error"], .ant-message-error, .el-message--error, [class*="text-red-"], [class*="field-error" i], [class*="validation" i], [id$="-error"]'
      const genericAlertSelector =
        '[role="status"], .alert, .toast, [data-sonner-toast], .Toastify__toast, .ant-message-notice, .el-message__content, .jq-toast-single, .iziToast-message, .noty_text'
      const floatingToastSelector =
        '[data-sonner-toast], .Toastify__toast, .toast, .toast-error, .toast-message, .swal2-html-container, .swal2-title, .ant-message-notice, .el-message__content, .jq-toast-single, .iziToast-message, .noty_text'
      const semanticAlertSel =
        '[role="alert"], [role="status"], .alert, .alert-danger, .alert-error, .toast, .toast-error, .toast-message, [data-sonner-toast], .Toastify__toast, .swal2-html-container, .swal2-title, .ant-message-notice, .el-message__content, .jq-toast-single, .iziToast-message, .noty_text'
      const alertStaticAuthSwitchRe =
        /(?:^|[^a-z])already\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*\?|\balready\s+(?:registered|have\s+an?\s+account|a\s+member|signed\s+up)\s*[:\-–—|]?\s*(?:sign\s*in|log\s*in|login)\b/i
      const alertFieldLabelTokenRe =
        /\b(?:company(?:\s*\/\s*business)?\s*name|business\s*name|first\s*name|last\s*name|full\s*name|user\s*name|username|e-?mail(?:\s+address)?|phone(?:\s+number)?|mobile(?:\s+number)?|password|confirm\s+password)\b/gi
      const isFormOrModalContainer = (node: Element): boolean => {
        if (activeDialog && (node === activeDialog || node.contains(activeDialog))) return true
        if (
          node.tagName === 'FORM' ||
          node.matches(
            'dialog, [role="dialog"], [aria-modal="true"], .modal, .modal-dialog, .modal-content, .modal-body, .jconfirm, .swal2-modal, .swal2-popup, .swal-modal, .bootbox, .ui-dialog'
          )
        ) {
          return true
        }
        if (node.querySelector('form')) return true
        if (
          node.querySelectorAll(
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'
          ).length >= 2
        ) {
          return true
        }
        if (node.querySelectorAll('label').length >= 2) return true
        return false
      }
      const isFormOrModalAlertNoise = (node: Element, txt: string): boolean => {
        if (isFormOrModalContainer(node)) return true
        if (txt.length > 220 || (txt.match(/\*/g) || []).length >= 2) return true
        if (alertStaticAuthSwitchRe.test(txt)) return true
        const matchedLabels = new Set(
          (txt.match(alertFieldLabelTokenRe) || []).map((m) => m.toLowerCase().replace(/\s+/g, ' '))
        )
        return matchedLabels.size >= 3
      }

      const alertSet = new Set<string>()
      const collectAlertsFrom = (nodes: Element[]) => {
        for (const node of nodes) {
          if (alertSet.size >= 12) break
          if (!isVis(node)) continue
          if (node.closest('button, a')) continue
          if (isFormOrModalContainer(node)) continue
          const isSemanticAlert = node.matches(semanticAlertSel)
          if (
            !isSemanticAlert &&
            (node.children.length > 2 || node.querySelector('input:not([type="hidden"]), select, textarea'))
          ) {
            continue
          }
          let txt: string
          let maxLen: number
          if (isSemanticAlert) {
            const clone = node.cloneNode(true) as HTMLElement
            clone
              .querySelectorAll('button, a, svg, script, style, input, select, textarea')
              .forEach((n) => n.remove())
            txt = norm(clone.textContent || '')
            maxLen = 180
          } else {
            txt = norm(node.textContent || '')
            maxLen = 140
          }
          if (
            txt.length >= 4 &&
            txt.length <= maxLen &&
            !/^[*\s]+$/.test(txt) &&
            isActiveHelpBlockError(node, txt) &&
            !isFormOrModalAlertNoise(node, txt)
          ) {
            alertSet.add(txt)
          }
        }
      }
      collectAlertsFrom(Array.from(queryRoot.querySelectorAll(errorAndToastSelector)))
      if (alertSet.size < 12) {
        collectAlertsFrom(Array.from(queryRoot.querySelectorAll(genericAlertSelector)))
      }
      if (activeDialog && alertSet.size < 12) {
        collectAlertsFrom(Array.from(document.querySelectorAll(floatingToastSelector)))
      }
      if (alertSet.size < 12) {
        for (const node of Array.from(
          queryRoot.querySelectorAll('span, p, small, label, div, li, em, strong')
        )) {
          if (alertSet.size >= 12) break
          if (node.closest('button, a, input, select, textarea')) continue
          if (node.children.length > 2 || node.querySelector('input:not([type="hidden"]), select, textarea')) {
            continue
          }
          if (!isVis(node)) continue
          const txt = norm(node.textContent || '')
          if (
            txt.length < 8 ||
            txt.length > 180 ||
            /^[*\s]+$/.test(txt) ||
            isFormOrModalAlertNoise(node, txt)
          ) {
            continue
          }
          if (!validationPhraseRe.test(txt)) continue
          const hasChildSameText = Array.from(node.children).some(
            (ch) => isVis(ch) && norm(ch.textContent || '') === txt
          )
          if (hasChildSameText) continue
          if (isRedValidationColor(node)) {
            alertSet.add(txt)
          }
        }
      }
      const alerts = Array.from(alertSet)

      const NEXT_OR_SUBMIT_RE =
        /\b(preview|next|continue|submit|register|join(?:\s+\w+)?|get\s*started|save|create|login|log\s*in|sign\s*in|sign\s*up|apply|confirm)\b/i
      const NEXT_OR_SUBMIT_LINK_RE =
        /\b(preview|next|continue|submit|register|save|create|login|log\s*in|sign\s*in|apply|confirm)\b/i
      const OAUTH_RE = /\b(google|facebook|apple|github|microsoft|linkedin)\b/i
      const AUTH_SWITCH_TEXT_RE =
        /\b(already\s+have\s+(?:a|an)\s+account|not\s+registered|don'?t\s+have\s+an?\s+account|forgot\s+(?:your\s+)?password|sign\s*in\s*with\s*(?:google|facebook|apple|github)|continue\s+with\s*(?:google|facebook|apple|github))\b/i

      const isAuthSwitchLinkNode = (agentId: string): boolean => {
        const node = agentElMap.get(agentId) || document.querySelector(`[data-agent-id="${agentId}"]`)
        if (!node) return false
        const txt = norm((node as HTMLInputElement).value || node.textContent || '')
        if (AUTH_SWITCH_TEXT_RE.test(txt)) return true
        const wrap = node.closest('p, small, span, li, div')
        if (
          wrap &&
          !wrap.querySelector('input:not([type="hidden"]), select, textarea') &&
          norm(wrap.textContent || '').length <= 160 &&
          AUTH_SWITCH_TEXT_RE.test(norm(wrap.textContent || ''))
        ) {
          return true
        }
        return false
      }

      const isActionLinkWithoutHref = (agentId: string): boolean => {
        const node = agentElMap.get(agentId) || document.querySelector(`[data-agent-id="${agentId}"]`)
        if (!node || node.tagName.toLowerCase() !== 'a') return true
        const rawHref = (node.getAttribute('href') || '').trim()
        return !rawHref || rawHref === '#' || /^javascript:/i.test(rawHref)
      }

      const toManifestFieldType = (e: ObservedElement): FormFieldManifestEntry['type'] => {
        if (e.widget === 'richtext') return 'richtext'
        if (e.widget === 'native_select' || e.widget === 'custom_select' || e.role === 'combobox') {
          return 'select'
        }
        if (e.widget === 'password') return 'password'
        if (e.widget === 'email') return 'email'
        if (e.widget === 'number') return 'number'
        if (e.widget === 'date') return 'date'
        if (e.widget === 'search') return 'search'
        if (e.widget === 'textarea') return 'textarea'
        if (e.widget === 'otp_group') return 'otp'
        if (e.role === 'file' || e.widget === 'file' || e.widget === 'file_trigger') return 'file'
        if (e.widget === 'switch') return 'switch'
        if (e.role === 'checkbox' || e.widget === 'checkbox') return 'checkbox'
        if (e.role === 'radio' || e.widget === 'radio') return 'radio'
        return 'text'
      }

      const isControlFilled = (e: ObservedElement, scopeRoot: Element | Document): boolean => {
        if (e.role === 'file' || e.widget === 'file' || e.widget === 'file_trigger') {
          return Boolean(e.actionHint?.includes('uploaded=true'))
        }
        if (e.role === 'radio' || e.widget === 'radio') {
          if (e.state.checked) return true
          const domNode = agentElMap.get(e.id) as HTMLInputElement | undefined
          const radioName = domNode?.name || ''
          if (radioName) {
            return Array.from(
              scopeRoot.querySelectorAll(`input[type="radio"][name="${CSS.escape(radioName)}"]`)
            ).some((r) => (r as HTMLInputElement).checked)
          }
          return false
        }
        if (e.role === 'checkbox' || e.widget === 'checkbox' || e.widget === 'switch') {
          return Boolean(e.state.checked)
        }
        const val = (e.state.value || '').trim()
        return Boolean(val) && !/^(select|choose|--)/i.test(val)
      }

      const buildFormManifest = (
        inputEls: ObservedElement[],
        scopeRoot: Element | Document
      ): FormFieldManifestEntry[] =>
        inputEls.slice(0, 60).map((e) => ({
          agentId: e.id,
          label: e.name || e.id,
          type: toManifestFieldType(e),
          required: Boolean(e.required),
          filled: isControlFilled(e, scopeRoot),
          inViewport: Boolean(e.inView),
        }))

      const isMissingControl = (e: ObservedElement, scopeRoot: Element | Document): boolean => {
        if (!e.required || !e.state.enabled) return false
        return !isControlFilled(e, scopeRoot)
      }

      const isEmptyControl = (e: ObservedElement): boolean => {
        if (!e.state.enabled) return false
        if (e.role === 'file' || e.widget === 'file_trigger') {
          return !e.actionHint?.includes('uploaded=true')
        }
        if (e.role === 'textbox' || e.role === 'combobox') {
          const val = (e.state.value || '').trim()
          return !val || /^(select|choose|--)/i.test(val)
        }
        return false
      }

      const collectInvalidFields = (list: ObservedElement[]) =>
        list
          .filter((e) => Boolean(e.inlineError || e.constraints?.validationMessage))
          .map((e) => ({
            id: e.id,
            name: e.name || e.id,
            reason: e.inlineError || e.constraints?.validationMessage || 'Invalid value',
          }))
          .slice(0, 10)

      const detectPasswordMismatch = (rootEl: Element | Document): boolean => {
        const pwds = queryDeep(rootEl, 'input[type="password"]').filter(isVis) as HTMLInputElement[]
        return pwds.length >= 2 && Boolean(pwds[0].value) && Boolean(pwds[1].value) && pwds[0].value !== pwds[1].value
      }

      const isFixedOrStickyContainer = (node: Element): boolean => {
        let cur: Element | null = node
        const stopAt = activeDialog || document.body
        while (cur && cur !== stopAt && cur !== document.documentElement) {
          const pos = window.getComputedStyle(cur).position
          if (pos === 'fixed' || pos === 'sticky') return true
          cur = cur.parentElement
        }
        return false
      }

      const rawVisibleForms = queryDeep(queryRoot, 'form').filter((f) => {
        if (!isVis(f)) return false
        const r = f.getBoundingClientRect()
        return r.width > 1 && r.height > 1
      })

      const candidateForms = rawVisibleForms
        .map((f, domIdx) => {
          const formTaggedIds = new Set(
            queryDeep(f, '[data-agent-id]')
              .map((n) => n.getAttribute('data-agent-id') || '')
              .filter(Boolean)
          )
          const taggedInForm = elements.filter((e) => formTaggedIds.has(e.id))
          const formInputEls = taggedInForm.filter((e) =>
            ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
          )
          return {
            f,
            domIdx,
            taggedInForm,
            formInputEls,
            isFixed: !activeDialog && isFixedOrStickyContainer(f),
            inMain: Boolean(
              f.closest('main, [role="main"]') && !f.closest('header, nav, footer, aside')
            ),
          }
        })
        // Exclude hidden/empty forms with zero visible interactive controls after visibility filtering.
        .filter((item) => item.formInputEls.length > 0)
        .sort((a, b) => {
          if (a.isFixed !== b.isFixed) return a.isFixed ? 1 : -1
          if (a.inMain !== b.inMain) return a.inMain ? -1 : 1
          if (b.formInputEls.length !== a.formInputEls.length) {
            return b.formInputEls.length - a.formInputEls.length
          }
          return a.domIdx - b.domIdx
        })
        .slice(0, 5)

      const forms: ObservedFormSummary[] = candidateForms.map(
        ({ f, taggedInForm, formInputEls }, fIdx) => {
          const manifest = buildFormManifest(formInputEls, f)
          const missingRequired = formInputEls
            .filter((e) => isMissingControl(e, f))
            .map((e) => ({ id: e.id, name: e.name || e.id }))
            .slice(0, 30)
          const emptyFields = formInputEls
            .filter(isEmptyControl)
            .map((e) => ({ id: e.id, name: e.name || e.id }))
            .slice(0, 30)
          const invalidFields = collectInvalidFields(formInputEls)
          const passwordMismatch = detectPasswordMismatch(f)
          const requiredCount = formInputEls.filter((e) => e.required).length

          const btnCandidates = taggedInForm.filter(
            (e) =>
              !OAUTH_RE.test(e.name) &&
              !(e.role === 'link' && isAuthSwitchLinkNode(e.id)) &&
              (e.role === 'button'
                ? NEXT_OR_SUBMIT_RE.test(e.name)
                : e.role === 'link' &&
                  (isActionLinkWithoutHref(e.id) || /\bbtn\b/i.test(e.actionHint || '')) &&
                  NEXT_OR_SUBMIT_LINK_RE.test(e.name))
          )
          const buttonOnlyCandidates = btnCandidates.filter((b) => b.role === 'button')
          const candidatePool = buttonOnlyCandidates.length > 0 ? buttonOnlyCandidates : btnCandidates
          const primaryBtn =
            candidatePool.find((b) =>
              (agentElMap.get(b.id) || document.querySelector(`[data-agent-id="${b.id}"]`))?.matches(
                'button[type="submit"], input[type="submit"]'
              )
            ) || candidatePool[candidatePool.length - 1]

          return {
            id: f.id || `form-${fIdx + 1}`,
            fields: formInputEls.map((e) => e.name || e.id).slice(0, 30),
            requiredCount,
            unfilledRequiredIds: missingRequired.map((m) => m.id),
            missingRequired,
            emptyFields,
            ...(invalidFields.length ? { invalidFields } : {}),
            ...(passwordMismatch ? { passwordMismatch: true } : {}),
            submitId: primaryBtn?.id,
            ...(primaryBtn
              ? { nextBtn: { id: primaryBtn.id, name: primaryBtn.name, enabled: primaryBtn.state.enabled } }
              : {}),
            manifest,
          }
        }
      )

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
        // Require at least 1 editable control so 0-input preview/CTA screens stay forms.length === 0.
        if (mainInputs.length >= 2 || (mainInputs.length >= 1 && mainNextBtn)) {
          const manifest = buildFormManifest(mainInputs, queryRoot)
          const missingRequired = mainInputs
            .filter((e) => isMissingControl(e, queryRoot))
            .map((e) => ({ id: e.id, name: e.name || e.id }))
            .slice(0, 30)
          const emptyFields = mainInputs
            .filter(isEmptyControl)
            .map((e) => ({ id: e.id, name: e.name || e.id }))
            .slice(0, 30)
          const invalidFields = collectInvalidFields(mainInputs)
          const passwordMismatch = detectPasswordMismatch(queryRoot)
          forms.push({
            id: activeDialog ? 'modal-form' : 'page-form',
            fields: mainInputs.map((e) => e.name || e.id).slice(0, 30),
            requiredCount: mainInputs.filter((e) => e.required).length,
            unfilledRequiredIds: missingRequired.map((m) => m.id),
            missingRequired,
            emptyFields,
            ...(invalidFields.length ? { invalidFields } : {}),
            ...(passwordMismatch ? { passwordMismatch: true } : {}),
            submitId: mainNextBtn?.id,
            ...(mainNextBtn
              ? { nextBtn: { id: mainNextBtn.id, name: mainNextBtn.name, enabled: mainNextBtn.state.enabled } }
              : {}),
            manifest,
          })
        }
      }

      // Extract deduplicated inline & form-level validation errors paired with nearest field labels
      const formErrors: string[] = []
      const seenFormErrKeys = new Set<string>()
      const bareErrIdx = new Map<string, number>()
      const cleanFieldErrLabel = (raw: string | undefined): string =>
        norm(raw || '')
          .replace(/[*:\s]+$/g, '')
          .trim()
      const pushFormError = (label: string | undefined, rawMsg: string) => {
        if (formErrors.length >= 20) return
        const msg = norm(rawMsg)
        if (msg.length < 3 || msg.length > 180) return
        if (/^[*\s]+$/.test(msg) || (msg.match(/\*/g) || []).length >= 2) return
        if (alertStaticAuthSwitchRe.test(msg)) return
        const cleanLbl = cleanFieldErrLabel(label)
        const alreadyPrefixed =
          Boolean(cleanLbl) && msg.toLowerCase().startsWith(`${cleanLbl.toLowerCase()}:`)
        const formatted =
          cleanLbl && cleanLbl.length >= 2 && cleanLbl.length <= 60 && !alreadyPrefixed
            ? `${cleanLbl}: ${msg}`
            : msg
        const fullKey = formatted.toLowerCase()
        const bareKey = msg.toLowerCase()
        if (seenFormErrKeys.has(fullKey)) return
        const existingIdx = bareErrIdx.get(bareKey)
        if (existingIdx !== undefined) {
          // Keep the first best-labeled entry when the exact same message repeats across the form
          const existingBareOnly = formErrors[existingIdx].toLowerCase() === bareKey
          const newIsLabeled = Boolean(cleanLbl && formatted !== msg)
          if (existingBareOnly && newIsLabeled) {
            seenFormErrKeys.delete(formErrors[existingIdx].toLowerCase())
            formErrors[existingIdx] = formatted
            seenFormErrKeys.add(fullKey)
          }
          return
        }
        seenFormErrKeys.add(fullKey)
        bareErrIdx.set(bareKey, formErrors.length)
        formErrors.push(formatted)
      }

      for (const elObj of elements) {
        if (elObj.inlineError) pushFormError(elObj.name, elObj.inlineError)
        if (elObj.constraints?.validationMessage) {
          pushFormError(elObj.name, elObj.constraints.validationMessage)
        }
      }

      const activeErrorRoots: Element[] = (() => {
        const visForms = rawVisibleForms.filter((f) => !f.closest('header, nav, footer'))
        if (visForms.length > 0) return visForms
        return activeDialog ? [activeDialog] : document.body ? [document.body] : []
      })()

      const compareScoreTuples = (a: number[], b: number[]): number => {
        for (let i = 0; i < a.length; i++) {
          if (a[i] !== b[i]) return a[i] - b[i]
        }
        return 0
      }

      const resolveNearestControl = (
        errNode: Element,
        group: Element,
        visCtrls: HTMLInputElement[]
      ): HTMLInputElement | undefined => {
        if (visCtrls.includes(errNode as HTMLInputElement)) {
          return errNode as HTMLInputElement
        }
        if (visCtrls.length <= 1) return visCtrls[0]

        let walk: Element | null = errNode.parentElement
        while (walk && walk !== group && group.contains(walk)) {
          const subCtrls = Array.from(walk.querySelectorAll(editableFieldQuery)).filter(
            isVis
          ) as HTMLInputElement[]
          if (subCtrls.length === 1) return subCtrls[0]
          if (subCtrls.length > 1) break
          walk = walk.parentElement
        }

        const errRect = errNode.getBoundingClientRect()
        let bestCtrl = visCtrls[0]
        let bestScore: number[] | null = null
        for (let i = 0; i < visCtrls.length; i++) {
          const c = visCtrls[i]
          const cr = c.getBoundingClientRect()
          const vertGap =
            errRect.top >= cr.bottom
              ? errRect.top - cr.bottom
              : cr.top >= errRect.bottom
                ? cr.top - errRect.bottom
                : 0
          const horizGap =
            errRect.left >= cr.right
              ? errRect.left - cr.right
              : cr.left >= errRect.right
                ? cr.left - errRect.right
                : 0
          const invalidRank =
            c.getAttribute('aria-invalid') === 'true' || hasRedValidationBorder(c) ? 0 : 1
          const precedesErr =
            c.compareDocumentPosition(errNode) & Node.DOCUMENT_POSITION_FOLLOWING ? 0 : 1
          // Snap gaps to 4px buckets so tied rects fall back to invalid state and closest preceding DOM order
          const score = [
            Math.round(vertGap / 4),
            Math.round(horizGap / 4),
            invalidRank,
            precedesErr,
            precedesErr === 0 ? -i : i,
          ]
          if (!bestScore || compareScoreTuples(score, bestScore) < 0) {
            bestScore = score
            bestCtrl = c
          }
        }
        return bestCtrl
      }

      const resolveNearestFieldLabel = (errNode: Element, scopeRoot: Element): string => {
        const group =
          errNode.closest('.form-group, .field, .mb-3, .input-group, fieldset, td, tr') ||
          errNode.parentElement
        if (!group || !scopeRoot.contains(group)) return ''
        const visCtrls = Array.from(group.querySelectorAll(editableFieldQuery)).filter(
          isVis
        ) as HTMLInputElement[]
        const ctrl = resolveNearestControl(errNode, group, visCtrls)
        if (ctrl?.id) {
          const forLbl = Array.from(
            scopeRoot.querySelectorAll(`label[for="${CSS.escape(ctrl.id)}"]`)
          ).find((n) => n !== errNode && !errNode.contains(n) && isVis(n) && !isErrorLabelNode(n))
          if (forLbl) return cleanFieldErrLabel(forLbl.textContent || '')
        }
        if (ctrl) {
          const wrapLbl = ctrl.closest('label')
          if (
            wrapLbl &&
            wrapLbl !== errNode &&
            !errNode.contains(wrapLbl) &&
            isVis(wrapLbl) &&
            !isErrorLabelNode(wrapLbl)
          ) {
            return cleanFieldErrLabel(wrapLbl.textContent || '')
          }
          if (visCtrls.length > 1) {
            let walk: Element | null = ctrl.parentElement
            while (walk && walk !== group && group.contains(walk)) {
              if (Array.from(walk.querySelectorAll(editableFieldQuery)).filter(isVis).length > 1) break
              const subLbl = Array.from(
                walk.querySelectorAll('label:not(.error), .form-label, .control-label, legend')
              ).find(
                (n) =>
                  n !== errNode &&
                  !errNode.contains(n) &&
                  !n.contains(errNode) &&
                  isVis(n) &&
                  !isErrorLabelNode(n) &&
                  !isRedValidationColor(n)
              )
              if (subLbl) return cleanFieldErrLabel(subLbl.textContent || '')
              walk = walk.parentElement
            }
            let prev: Element | null = ctrl.previousElementSibling
            while (prev) {
              if (prev.matches(editableFieldQuery) || prev.querySelector(editableFieldQuery)) break
              if (
                prev.matches('label:not(.error), .form-label, .control-label') &&
                prev !== errNode &&
                !errNode.contains(prev) &&
                isVis(prev) &&
                !isErrorLabelNode(prev) &&
                !isRedValidationColor(prev)
              ) {
                return cleanFieldErrLabel(prev.textContent || '')
              }
              prev = prev.previousElementSibling
            }
            return cleanFieldErrLabel(
              ctrl.getAttribute('aria-label') ||
                ctrl.getAttribute('placeholder') ||
                humanizeId(ctrl.name || ctrl.id || '')
            )
          }
        }
        const groupLbl = Array.from(
          group.querySelectorAll('label:not(.error), .form-label, .control-label, legend')
        ).find(
          (n) =>
            n !== errNode &&
            !errNode.contains(n) &&
            !n.contains(errNode) &&
            isVis(n) &&
            !isErrorLabelNode(n) &&
            !isRedValidationColor(n)
        )
        if (groupLbl) return cleanFieldErrLabel(groupLbl.textContent || '')
        if (ctrl) {
          return cleanFieldErrLabel(
            ctrl.getAttribute('aria-label') ||
              ctrl.getAttribute('placeholder') ||
              humanizeId(ctrl.name || ctrl.id || '')
          )
        }
        return ''
      }

      const inlineFormErrClassSel =
        '.error, .invalid, .invalid-feedback, .error-message, .form-error, .field-error, .help-block, .text-danger, .err, .validation, [role="alert"], .alert-danger, .alert-error, [class*="text-red-"], [class*="field-error" i], [class*="validation" i], [id$="-error"]'

      for (const root of activeErrorRoots) {
        if (formErrors.length >= 20) break
        for (const errNode of Array.from(root.querySelectorAll(inlineFormErrClassSel))) {
          if (formErrors.length >= 20) break
          if (!isVis(errNode) || errNode.closest('button, a, header, nav, footer')) continue
          if (isFormOrModalContainer(errNode)) continue
          const isAlert = errNode.getAttribute('role') === 'alert' || errNode.matches('.alert-danger, .alert-error')
          if (!isAlert && (errNode.children.length > 2 || errNode.querySelector('input:not([type="hidden"]), select, textarea'))) {
            continue
          }
          const txt = norm(errNode.textContent || '')
          if (
            txt.length < 3 ||
            txt.length > 180 ||
            !isActiveHelpBlockError(errNode, txt) ||
            isFormOrModalAlertNoise(errNode, txt)
          ) {
            continue
          }
          pushFormError(resolveNearestFieldLabel(errNode, root), txt)
        }

        for (const invCtrl of Array.from(root.querySelectorAll('[aria-invalid="true"]'))) {
          if (formErrors.length >= 20) break
          if (!isVis(invCtrl)) continue
          const ids = `${invCtrl.getAttribute('aria-errormessage') || ''} ${invCtrl.getAttribute('aria-describedby') || ''}`
            .split(/\s+/)
            .filter(Boolean)
          const ctrlLbl = resolveNearestFieldLabel(invCtrl, root)
          for (const lid of ids) {
            const target = document.getElementById(lid)
            if (!target || !isVis(target)) continue
            const txt = norm(target.textContent || '')
            if (txt.length >= 3 && txt.length <= 180 && !isFormOrModalAlertNoise(target, txt)) {
              pushFormError(ctrlLbl, txt)
            }
          }
        }

        for (const node of Array.from(root.querySelectorAll('span, p, div, small, label'))) {
          if (formErrors.length >= 20) break
          if (!isVis(node) || node.closest('button, a, header, nav, footer, input, select, textarea')) continue
          if (node.children.length > 2 || node.querySelector('input:not([type="hidden"]), select, textarea')) {
            continue
          }
          const txt = norm(node.textContent || '')
          if (txt.length < 8 || txt.length > 180 || isFormOrModalAlertNoise(node, txt)) continue
          if (!validationPhraseRe.test(txt)) continue
          const hasChildSameText = Array.from(node.children).some(
            (ch) => isVis(ch) && norm(ch.textContent || '') === txt
          )
          if (hasChildSameText) continue
          const fieldContainer =
            node.closest('.form-group, .field, .mb-3, .input-group, fieldset, td, tr') ||
            node.parentElement
          if (!fieldContainer || !root.contains(fieldContainer)) continue
          const siblingCtrls = Array.from(fieldContainer.querySelectorAll(editableFieldQuery)).filter(isVis)
          if (siblingCtrls.length === 0) continue
          if (!isRedValidationColor(node) && !siblingCtrls.some(hasRedValidationBorder)) continue
          pushFormError(resolveNearestFieldLabel(node, root), txt)
        }
      }

      const tables = Array.from(queryRoot.querySelectorAll('table'))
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

      if (tables.length < 4) {
        const ariaGridRoots = Array.from(queryRoot.querySelectorAll('[role="grid"], [role="table"]')).filter(
          (g) => isVis(g) && !g.closest('table')
        )
        const topAriaGrids = ariaGridRoots.filter(
          (g) => !ariaGridRoots.some((other) => other !== g && other.contains(g))
        )
        for (const g of topAriaGrids) {
          if (tables.length >= 4) break
          const tIdx = tables.length
          const cols = Array.from(g.querySelectorAll('[role="columnheader"]'))
            .filter(isVis)
            .map((ch) => norm(ch.textContent || '').slice(0, 40))
            .filter(Boolean)
          const bodyRows = Array.from(g.querySelectorAll('[role="row"]')).filter(
            (r) =>
              isVis(r) &&
              !(
                r.querySelector('[role="columnheader"]') &&
                !r.querySelector('[role="gridcell"], [role="cell"]')
              )
          )
          const sampleRows = bodyRows.slice(0, 3).map((r) =>
            Array.from(r.querySelectorAll('[role="gridcell"], [role="cell"]'))
              .slice(0, 6)
              .map((cell) => norm(cell.textContent || '').slice(0, 40))
          )
          tables.push({
            id: g.id || `t${tIdx + 1}`,
            name: g.getAttribute('aria-label') || `Table ${tIdx + 1}`,
            columns: cols,
            rowCount: bodyRows.length,
            sampleRows,
          })
        }
      }

      const brokenImages = Array.from(queryRoot.querySelectorAll('img'))
        .filter((img) => isVis(img) && (!img.complete || img.naturalWidth === 0))
        .slice(0, 10)
        .map((img) => ({ src: (img.src || '').slice(0, 160), alt: img.alt || '' }))

      // Track visible cropped/uploaded image previews so saving a crop modal always updates fingerprint
      const uploadedPreviewSig = Array.from(
        queryRoot.querySelectorAll('img[src^="data:image"], img[src^="blob:"]')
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

      const activeTabNode = queryRoot.querySelector(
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

      const stepEl = queryRoot.querySelector('[aria-current="step"], .stepper .active, .step.active')
      const stepTextSource = activeDialog ? (activeDialog as HTMLElement).innerText || '' : document.body?.innerText || ''
      const bodyStepMatch = stepTextSource.slice(0, 1500).match(/\bstep\s+\d+\s+of\s+\d+\b/i)
      const wizardStep = bodyStepMatch
        ? bodyStepMatch[0]
        : stepEl
          ? norm(stepEl.textContent || '').slice(0, 50)
          : undefined

      const closeEl = activeDialog
        ? Array.from(activeDialog.querySelectorAll('button, [role="button"], a, span, div')).find((b) => {
          if (!isVis(b) || !b.getAttribute('data-agent-id')) return false
          if (b.classList.contains('ui-dialog-titlebar-close')) return false
          const label = norm(
            `${b.getAttribute('aria-label') || ''} ${b.textContent || ''} ${b.id || ''} ${typeof (b as HTMLElement).className === 'string' ? (b as HTMLElement).className : ''}`
          )
          return (
            /^(\s*(×|✕|x|close|cancel|dismiss)\s*)$/i.test(label) ||
            /closebutton/i.test(b.id || '') ||
            /\bclose\b/i.test(b.getAttribute('aria-label') || '')
          )
        })
        : null

      const confirmEl = activeDialog
        ? Array.from(
          activeDialog.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"], a.btn')
        ).find((b) => {
          if (!isVis(b) || !b.getAttribute('data-agent-id') || b === closeEl) return false
          const label = norm(`${(b as HTMLInputElement).value || ''} ${b.textContent || ''}`)
          return /\b(add\s*image|crop|save|apply|upload|confirm|done|ok|submit|login|continue)\b/i.test(label)
        })
        : null

      const dialogHeadingEl = activeDialog
        ? Array.from(
          activeDialog.querySelectorAll(
            'h1,h2,h3,h4,h5,.modal-title,.jconfirm-title,[class*="title" i],[class*="heading" i]'
          )
        ).find((h) => isVis(h) && Boolean(norm(h.textContent || '')))
        : null

      const extractDialogBody = (dialog: Element, headingNode: Element | null): string => {
        const chunks: string[] = []
        const walk = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            const t = norm(node.textContent || '')
            if (t && !/^(×|✕|x)$/i.test(t)) chunks.push(t)
            return
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return
          const el = node as Element
          if (headingNode && (el === headingNode || headingNode.contains(el))) return
          if (closeEl && (el === closeEl || closeEl.contains(el))) return
          if (
            el.matches(
              'script, style, noscript, svg, input, select, textarea, button, [role="button"], a.btn, a[class*="btn" i], .close, .btn-close'
            )
          ) {
            return
          }
          if (!isVis(el)) return
          for (const child of Array.from(el.childNodes)) {
            walk(child)
          }
        }
        walk(dialog)
        return norm(chunks.join(' ')).slice(0, 300)
      }

      const dialogBody = activeDialog ? extractDialogBody(activeDialog, dialogHeadingEl || null) : ''

      const dialogs = activeDialog
        ? [
          {
            title: norm(dialogHeadingEl?.textContent || 'Dialog').slice(0, 80),
            ...(dialogBody ? { body: dialogBody } : {}),
            closeId: closeEl?.getAttribute('data-agent-id') || undefined,
            confirmId: confirmEl?.getAttribute('data-agent-id') || undefined,
            confirmLabel: confirmEl
              ? norm((confirmEl as HTMLInputElement).value || confirmEl.textContent || '').slice(0, 40)
              : undefined,
          },
        ]
        : []

      const hasCanvasOrSvgChart = Boolean(
        queryRoot.querySelector('canvas, svg[class*="chart" i], [data-chart]')
      )

      const mainElements = elements.filter((e) => e.region === 'main' || e.region === 'modal')
      const visiblePwdCount = mainElements.filter((e) => e.widget === 'password').length
      const visibleSelectOrChoiceCount = mainElements.filter((e) =>
        ['combobox', 'radio', 'checkbox'].includes(e.role)
      ).length
      const visibleInputCount = mainElements.filter((e) =>
        ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
      ).length
      const nonSearchInputCount = mainElements.filter(
        (e) =>
          ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role) &&
          e.widget !== 'search' &&
          !/\b(search|filter|query|find)\b/i.test(e.name)
      ).length
      const hasVisibleSubmitOrNext = mainElements.some(
        (e) =>
          !OAUTH_RE.test(e.name) &&
          (e.role === 'button'
            ? NEXT_OR_SUBMIT_RE.test(e.name)
            : e.role === 'link' && isActionLinkWithoutHref(e.id) && NEXT_OR_SUBMIT_LINK_RE.test(e.name))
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
        tables.length === 0 &&
        nonSearchInputCount >= 1 &&
        (Boolean(activeDialog) || forms.length > 0 || isOnboardingOrRegRoute) &&
        (!hasVisibleSubmitOrNext || (visibleSelectOrChoiceCount >= 1 && nonSearchInputCount <= 3))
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

      // --- Form State, Pager, Scroll, Empty Sections, Layout & Challenge Detection ---
      const formState = Array.from(queryRoot.querySelectorAll('input, select, textarea'))
        .filter((x) => {
          const t = ((x as HTMLInputElement).type || '').toLowerCase()
          if (['hidden', 'submit', 'button', 'reset', 'image'].includes(t)) return false
          if (t === 'file') {
            const grp =
              x.closest('.form-group, .field, .mb-3, .upload-box, .avatar-upload, .profile-pic, .col, section, fieldset') ||
              x.parentElement
            return isVis(x) || Boolean(grp && isVis(grp) && !isCollapsedAncestor(grp))
          }
          return isVis(x)
        })
        .map((x) => {
          const f = x as HTMLInputElement
          const filled =
            f.tagName.toLowerCase() === 'select'
              ? (x as HTMLSelectElement).value
                ? `1:${(x as HTMLSelectElement).value.slice(0, 30)}`
                : '0'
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

      const pagerEl = queryRoot.querySelector('.pagination, [aria-label*="pagination" i], .dataTables_paginate')
      const pager = pagerEl ? norm(pagerEl.textContent || '').slice(0, 80) : ''

      let scroll: {
        scrollY: number
        maxScrollY: number
        pct: number
        atBottom: boolean
        hasFooter: boolean
        footerInView: boolean
      }
      if (activeDialog) {
        const modalScrollables = [activeDialog, ...Array.from(activeDialog.querySelectorAll('*'))].filter((el) => {
          if (!isVis(el)) return false
          const s = window.getComputedStyle(el)
          return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 10
        })
        modalScrollables.sort((a, b) => b.scrollHeight - a.scrollHeight)
        const sc = modalScrollables[0]
        const scrollY = sc ? Math.round(sc.scrollTop) : 0
        const maxScrollY = sc ? Math.max(0, Math.round(sc.scrollHeight - sc.clientHeight)) : 0
        const pct = maxScrollY > 0 ? Math.min(100, Math.round((scrollY / maxScrollY) * 100)) : 100
        const atBottom = maxScrollY <= 20 || scrollY >= maxScrollY - 24
        scroll = { scrollY, maxScrollY, pct, atBottom, hasFooter: false, footerInView: false }
      } else {
        let scrollY = Math.round(window.scrollY || document.documentElement.scrollTop || 0)
        let maxScrollY = Math.max(0, Math.round((document.documentElement.scrollHeight || 0) - window.innerHeight))
        if (maxScrollY <= 20) {
          const innerRoots = Array.from(document.querySelectorAll('main, [role="main"], #root, #__next'))
          const scrollCandidates: Element[] = []
          const seenScroll = new Set<Element>()
          for (const rt of innerRoots) {
            for (const cand of [rt, ...Array.from(rt.querySelectorAll('*'))]) {
              if (seenScroll.has(cand)) continue
              seenScroll.add(cand)
              if (!isVis(cand)) continue
              const s = window.getComputedStyle(cand)
              if (
                (s.overflowY === 'auto' || s.overflowY === 'scroll') &&
                cand.scrollHeight > cand.clientHeight + 20 &&
                cand.clientHeight >= 100
              ) {
                scrollCandidates.push(cand)
              }
            }
          }
          scrollCandidates.sort((a, b) => b.scrollHeight - a.scrollHeight)
          const innerSc = scrollCandidates[0]
          if (innerSc) {
            scrollY = Math.round(innerSc.scrollTop)
            maxScrollY = Math.max(0, Math.round(innerSc.scrollHeight - innerSc.clientHeight))
          }
        }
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
        scroll = { scrollY, maxScrollY, pct, atBottom, hasFooter, footerInView }
      }

      const emptySections: EmptySectionGap[] = []
      if (scanEmptySections && dialogs.length === 0) {
        const seenSectionKeys = new Set<string>()
        const seenTriggerIds = new Set<string>()
        const CHROME_EX_SEL =
          'header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], [role="search"], .navbar, .header, .footer'
        const EMPTY_TEXT_RE =
          /\b(no\s+record(?:\s+found)?|no\s+data(?:\s+available)?|no\s+awards?|no\s+images?|not\s+added|nothing\s+added)\b/i
        const ADD_UPLOAD_TRIGGER_RE =
          /(^\s*\+\s*add\b|\badd\s+(?:working\s+hours|hours|skill|skills|education|experience|membership|memberships|service|services|award|awards|images?|photos?|resume|cv|portfolio|project|certificate)\b|\bupload\b)/i
        const EDIT_TRIGGER_RE = /^Edit\s+"(.+)"$/i

        const addGap = (gap: EmptySectionGap) => {
          if (emptySections.length >= 12) return
          const secKey = gap.section.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
          if (!secKey || seenSectionKeys.has(secKey)) return
          if (gap.triggerId && seenTriggerIds.has(gap.triggerId)) return
          seenSectionKeys.add(secKey)
          if (gap.triggerId) seenTriggerIds.add(gap.triggerId)
          emptySections.push(gap)
        }

        const readHeadingFromContainer = (box: Element): string => {
          const headingNode = Array.from(
            box.querySelectorAll(
              'h1, h2, h3, h4, h5, h6, .card-title, .section-title, .box-title, .panel-title, legend, strong, label'
            )
          ).find((h) => {
            if (!isVis(h) || h.closest('button, a, form input')) return false
            const t = norm(h.textContent || '').replace(/[*:\s]+$/, '').trim()
            return (
              t.length >= 2 &&
              t.length <= 55 &&
              !EMPTY_TEXT_RE.test(t) &&
              !ADD_UPLOAD_TRIGGER_RE.test(t)
            )
          })
          return headingNode ? norm(headingNode.textContent || '').replace(/[*:\s]+$/, '').trim() : ''
        }

        const findTriggerInContainer = (
          box: Element,
          matcher: (info: ObservedElement) => boolean
        ): ObservedElement | undefined => {
          for (const node of Array.from(box.querySelectorAll('[data-agent-id]'))) {
            const id = node.getAttribute('data-agent-id') || ''
            if (!id) continue
            const info = elements.find((e) => e.id === id)
            if (info && info.state.enabled && matcher(info)) return info
          }
          return undefined
        }

        // 1. Empty-state sections ("No Record Found", "No Data", "No Awards", "No Images", "Not Added", etc.)
        const sectionCandidates = Array.from(
          document.querySelectorAll(
            'section, article, .card, .panel, .box, .widget, [class*="section" i], [class*="card" i], [class*="box" i], [class*="block" i], [class*="profile-" i], div'
          )
        ).filter((el) => {
          if (!isVis(el) || el.closest(CHROME_EX_SEL)) return false
          const r = el.getBoundingClientRect()
          if (r.width < 120 || r.height < 30 || r.height > 1400) return false
          const txt = norm(el.textContent || '')
          if (!txt || txt.length > 900 || !EMPTY_TEXT_RE.test(txt)) return false
          const hasTighterChild = Array.from(el.children).some((ch) => {
            if (!isVis(ch)) return false
            const ct = norm(ch.textContent || '')
            return (
              ct.length > 0 &&
              ct.length < txt.length &&
              EMPTY_TEXT_RE.test(ct) &&
              Boolean(readHeadingFromContainer(ch))
            )
          })
          return !hasTighterChild
        })

        for (const box of sectionCandidates) {
          if (emptySections.length >= 12) break
          const heading = readHeadingFromContainer(box)
          const rawTxt = norm(box.textContent || '')
          const m = rawTxt.match(EMPTY_TEXT_RE)
          const indicator = m ? m[0] : 'empty'
          const trigger =
            findTriggerInContainer(box, (e) => ADD_UPLOAD_TRIGGER_RE.test(e.name)) ||
            (box.parentElement
              ? findTriggerInContainer(box.parentElement, (e) => ADD_UPLOAD_TRIGGER_RE.test(e.name))
              : undefined)
          const sectionLabel =
            heading ||
            (trigger?.name ? trigger.name.replace(/^\+?\s*(add|upload)\s+/i, '').trim() : '')
          if (sectionLabel && (trigger || heading)) {
            addGap({
              section: sectionLabel.slice(0, 60),
              indicator,
              ...(trigger ? { triggerId: trigger.id, triggerLabel: trigger.name.slice(0, 60) } : {}),
            })
          }
        }

        // 2. Inline-edit blank fields (`Edit "..."` icon triggers with blank value areas)
        for (const elInfo of elements) {
          if (emptySections.length >= 12) break
          if (
            elInfo.region === 'header' ||
            elInfo.region === 'footer' ||
            elInfo.region === 'sidebar' ||
            !elInfo.state.enabled
          ) {
            continue
          }
          const em = elInfo.name.match(EDIT_TRIGGER_RE)
          if (!em) continue
          const ctxLabel = em[1].trim()
          const domEl = document.querySelector(`[data-agent-id="${CSS.escape(elInfo.id)}"]`)
          if (!domEl || domEl.closest(CHROME_EX_SEL)) continue
          let box: Element | null = domEl.parentElement
          for (let d = 0; d < 2 && box && box.parentElement; d++) {
            const txtLen = norm(box.textContent || '').length
            if (txtLen >= ctxLabel.length && box.querySelectorAll('[data-agent-id]').length <= 4) break
            box = box.parentElement
          }
          if (!box) continue
          const clone = box.cloneNode(true) as HTMLElement
          clone
            .querySelectorAll('h1, h2, h3, h4, h5, h6, label, strong, button, a, svg, i, script, style')
            .forEach((n) => n.remove())
          let remaining = norm(clone.textContent || '')
          for (const part of ctxLabel.split(/\s*[/,|]\s*/)) {
            const p = part.trim()
            if (p.length >= 2) {
              remaining = remaining.replace(
                new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
                ''
              )
            }
          }
          remaining = remaining.replace(/[:\-—–/|,.\s]+/g, '').trim()
          if (!remaining || /^(n\/?a|none|null|not\s*set|not\s*specified|-+)$/i.test(remaining)) {
            addGap({
              section: ctxLabel.slice(0, 60),
              indicator: 'blank value',
              triggerId: elInfo.id,
              triggerLabel: elInfo.name.slice(0, 60),
            })
          }
        }

        // 3. Un-uploaded resume / media / sparse skills triggers
        const MEDIA_OR_SKILL_TRIGGER_RE =
          /\b(upload(?:\s+(?:resume|cv|document|photo|image|file))?|add\s+(?:skills?|images?|photos?|awards?|achievements?|working\s+hours|hours|education|experience|memberships?|services?))\b/i
        for (const elInfo of elements) {
          if (emptySections.length >= 12) break
          if (
            elInfo.region === 'header' ||
            elInfo.region === 'footer' ||
            elInfo.region === 'sidebar' ||
            !elInfo.state.enabled
          ) {
            continue
          }
          if (!MEDIA_OR_SKILL_TRIGGER_RE.test(elInfo.name)) continue
          if (elInfo.actionHint?.includes('uploaded=true')) continue
          const domEl = document.querySelector(`[data-agent-id="${CSS.escape(elInfo.id)}"]`)
          if (!domEl || domEl.closest(CHROME_EX_SEL)) continue
          const sectionBox =
            domEl.closest(
              'section, article, .card, .panel, .box, [class*="section" i], [class*="card" i], [class*="box" i], [class*="block" i]'
            ) ||
            domEl.parentElement?.parentElement ||
            domEl.parentElement
          if (!sectionBox) continue
          const boxHeading = readHeadingFromContainer(sectionBox)
          const rawBoxText = norm(sectionBox.textContent || '')
          const inferredSection =
            boxHeading ||
            (/\bresume|cv\b/i.test(`${rawBoxText} ${elInfo.name}`)
              ? 'Resume'
              : elInfo.name.replace(/^\+?\s*(add|upload)\s+/i, '').trim())
          if (!inferredSection) continue

          if (/\badd\s+skills?\b/i.test(elInfo.name)) {
            const chipCount = sectionBox.querySelectorAll(
              '.badge, .chip, .tag, .skill, [class*="skill-item" i], [class*="tag" i], li'
            ).length
            if (chipCount <= 1 || EMPTY_TEXT_RE.test(rawBoxText)) {
              addGap({
                section: inferredSection.slice(0, 60),
                indicator: chipCount === 1 ? 'only 1 skill' : 'no skills',
                triggerId: elInfo.id,
                triggerLabel: elInfo.name.slice(0, 60),
              })
            }
            continue
          }

          const clone = sectionBox.cloneNode(true) as HTMLElement
          clone
            .querySelectorAll('h1, h2, h3, h4, h5, h6, button, a, svg, i, script, style')
            .forEach((n) => n.remove())
          const bodyWithoutHeading = norm(clone.textContent || '')
          const hasRealMedia = Array.from(sectionBox.querySelectorAll('img')).some((img) => {
            if (!isVis(img)) return false
            const src = img.getAttribute('src') || ''
            return Boolean(src && !/default|placeholder|avatar-empty|no-image|icon|logo/i.test(src))
          })
          const hasUploadedDocLink = Array.from(sectionBox.querySelectorAll('a[href]')).some((a) => {
            const href = a.getAttribute('href') || ''
            return /\.(pdf|docx?|rtf)(\?|$)/i.test(href)
          })
          const looksEmptyOrPlaceholder =
            EMPTY_TEXT_RE.test(rawBoxText) ||
            /\b(upload\s+your|no\s+file|click\s+to\s+upload|drag\s+and\s+drop|pdf|doc|supported\s+format)\b/i.test(
              bodyWithoutHeading
            ) ||
            bodyWithoutHeading.length < 18
          if (looksEmptyOrPlaceholder && !hasRealMedia && !hasUploadedDocLink) {
            addGap({
              section: inferredSection.slice(0, 60),
              indicator: /\bupload\b/i.test(elInfo.name) ? 'not uploaded' : 'empty',
              triggerId: elInfo.id,
              triggerLabel: elInfo.name.slice(0, 60),
            })
          }
        }
      }

      const sectionSummaries: Array<{ heading: string; snippet: string }> = []
      if (!activeDialog) {
        const secSel = document.querySelector('main, [role="main"]')
          ? 'header, main section, main article, main > div, [role="main"] section, [role="main"] article, [role="main"] > div, footer'
          : 'header, section, article, footer'
        const readCleanSectionText = (node: Element): string => {
          const inner = norm((node as HTMLElement).innerText || '')
          if (inner) return inner
          const clone = node.cloneNode(true) as HTMLElement
          clone.querySelectorAll('script, style, noscript').forEach((n) => n.remove())
          return norm(clone.textContent || '')
        }
        const rawSecCands = Array.from(document.querySelectorAll(secSel)).filter((el) => {
          if (!isVis(el)) return false
          return readCleanSectionText(el).length >= 20
        })
        const leafSecs = rawSecCands.filter(
          (el) => !rawSecCands.some((other) => other !== el && el.contains(other))
        )
        for (const el of leafSecs) {
          if (sectionSummaries.length >= 8) break
          const hNode = Array.from(el.querySelectorAll('h1, h2, h3, h4')).find(isVis)
          const heading = firstNonEmpty(
            hNode ? norm(hNode.textContent || '').slice(0, 70) : '',
            el.getAttribute('aria-label'),
            el.getAttribute('role'),
            el.tagName.toLowerCase()
          ).slice(0, 70)
          const cleanCopy = readCleanSectionText(el).slice(0, 140)
          if (cleanCopy.length >= 20) {
            sectionSummaries.push({ heading, snippet: cleanCopy })
          }
        }
      }

      const layoutIssues: LayoutIssue[] = []
      const pushLayoutIssue = (issue: LayoutIssue) => {
        if (layoutIssues.length < 8) layoutIssues.push(issue)
      }

      // 1. Horizontal overflow (only when !activeDialog)
      if (!activeDialog) {
        const overflowPx = Math.round(document.documentElement.scrollWidth - window.innerWidth)
        if (overflowPx > 8) {
          let offender: Element | null = null
          let bestRight = window.innerWidth + 8
          let bestWidth = Infinity
          for (const el of Array.from(document.body?.querySelectorAll('*') || [])) {
            const t = el.tagName.toLowerCase()
            if (['script', 'style', 'svg', 'path', 'option'].includes(t) || !isVis(el)) continue
            const r = el.getBoundingClientRect()
            if (r.right > window.innerWidth + 8) {
              if (r.right > bestRight + 2 || (Math.abs(r.right - bestRight) <= 2 && r.width < bestWidth)) {
                bestRight = r.right
                bestWidth = r.width
                offender = el
              }
            }
          }
          const offDesc = offender
            ? `<${offender.tagName.toLowerCase()}>${typeof offender.className === 'string' && offender.className.trim()
              ? `.${offender.className.trim().split(/\s+/).slice(0, 2).join('.')}`
              : ''
            }${norm(offender.textContent || '') ? ` ("${norm(offender.textContent || '').slice(0, 40)}")` : ''}`
            : 'document'
          pushLayoutIssue({
            kind: 'horizontal_overflow',
            severity: overflowPx > 40 ? 'major' : 'minor',
            title: `Horizontal page overflow (${overflowPx}px past viewport)`,
            detail: `Page content overflows horizontally by ${overflowPx}px (scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}); widest element: ${offDesc}.`,
          })
        }
      }

      // 2. Text clipping (max 3)
      let clippingCount = 0
      for (const el of Array.from(queryRoot.querySelectorAll('h1, h2, h3, button, a.btn, [role="button"]'))) {
        if (clippingCount >= 3 || layoutIssues.length >= 8) break
        if (!isVis(el)) continue
        const s = window.getComputedStyle(el)
        if (
          s.overflowX === 'hidden' &&
          s.textOverflow !== 'ellipsis' &&
          el.clientWidth > 20 &&
          el.scrollWidth > el.clientWidth + 8
        ) {
          const txt = norm(el.textContent || '')
          if (txt.length >= 4) {
            clippingCount++
            pushLayoutIssue({
              kind: 'text_clipping',
              severity: 'minor',
              title: `Clipped text in <${el.tagName.toLowerCase()}> "${txt.slice(0, 36)}"`,
              detail: `Text overflows horizontally with overflow-x:hidden and no ellipsis (scrollWidth=${el.scrollWidth}px > clientWidth=${el.clientWidth}px).`,
            })
          }
        }
      }

      // 3. Element overlap (max 3)
      const overlapRoot: Element | null =
        activeDialog || document.querySelector('main, [role="main"]') || document.body
      if (overlapRoot) {
        const stopWalkAt = activeDialog || document.body
        const isExcludedOverlayControl = (node: Element): boolean => {
          let cur: Element | null = node
          while (cur && cur !== stopWalkAt && cur !== document.documentElement) {
            const st = window.getComputedStyle(cur)
            if (st.position === 'fixed' || st.position === 'sticky') return true
            if (cur.matches('[role="tooltip"], [role="alert"], .toast, [data-sonner-toast], .Toastify__toast')) {
              return true
            }
            if (!activeDialog && cur.matches('header, nav, footer')) return true
            cur = cur.parentElement
          }
          return false
        }
        const rawCtrls = Array.from(
          overlapRoot.querySelectorAll('button, a.btn, input:not([type="hidden"]), select')
        )
        const overlapCtrls: Array<{ el: Element; r: DOMRect; label: string }> = []
        for (const el of rawCtrls) {
          if (overlapCtrls.length >= 50) break
          if (el.matches('select.select2-hidden-accessible') || !isVis(el) || isExcludedOverlayControl(el)) {
            continue
          }
          const r = el.getBoundingClientRect()
          if (
            r.width >= 10 &&
            r.height >= 10 &&
            r.bottom > 0 &&
            r.top < window.innerHeight &&
            r.right > 0 &&
            r.left < window.innerWidth
          ) {
            const lbl = firstNonEmpty(
              el.getAttribute('aria-label'),
              (el as HTMLInputElement).value,
              el.getAttribute('placeholder'),
              el.getAttribute('name'),
              el.textContent,
              el.tagName.toLowerCase()
            ).slice(0, 35)
            overlapCtrls.push({ el, r, label: lbl })
          }
        }
        const TEXT_ENTRY_TYPES = new Set([
          '',
          'text',
          'password',
          'email',
          'search',
          'tel',
          'url',
          'number',
          'date',
        ])
        const ADORNMENT_LABEL_RE =
          /\b(show|hide|toggle|reveal|view|mask|unmask|visibility|eye|password|clear|reset|erase|search|find|calendar|date\s*picker|time\s*picker|clock|copy|paste|increment|decrement|step\s*(?:up|down))\b/i

        const isTextEntryInput = (el: Element): boolean => {
          if (el.tagName !== 'INPUT') return false
          const t = (el.getAttribute('type') || 'text').trim().toLowerCase()
          return TEXT_ENTRY_TYPES.has(t)
        }

        const isCompactToggleBtn = (el: Element): boolean => {
          if (el.tagName === 'BUTTON') return true
          if (el.tagName === 'INPUT') {
            return (el.getAttribute('type') || '').trim().toLowerCase() === 'button'
          }
          return (el.getAttribute('role') || '').trim().toLowerCase() === 'button'
        }

        const sharesTightInputWrapper = (inpEl: Element, btnEl: Element, inpRect: DOMRect): boolean => {
          let cur: Element | null = inpEl.parentElement
          for (let depth = 0; depth < 3 && cur && cur !== overlapRoot && cur !== document.body; depth++) {
            if (cur.contains(btnEl)) {
              const st = window.getComputedStyle(cur)
              const cls = typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''
              const isWrapper =
                st.position === 'relative' ||
                st.display === 'flex' ||
                st.display === 'inline-flex' ||
                /\binput[-_]?(?:group|wrap|wrapper|box|field|container)\b/i.test(cls)
              const wr = cur.getBoundingClientRect()
              if (isWrapper && wr.height <= inpRect.height + 24 && wr.width <= inpRect.width + 64) {
                return true
              }
              break
            }
            cur = cur.parentElement
          }
          return false
        }

        // Skip intentional inset input adornment buttons (e.g. "Show password") while preserving real control overlaps
        const isInsetInputAdornmentPair = (
          first: { el: Element; r: DOMRect; label: string },
          second: { el: Element; r: DOMRect; label: string }
        ): boolean => {
          let inputItem: { el: Element; r: DOMRect; label: string } | null = null
          let btnItem: { el: Element; r: DOMRect; label: string } | null = null
          if (isTextEntryInput(first.el) && isCompactToggleBtn(second.el)) {
            inputItem = first
            btnItem = second
          } else if (isTextEntryInput(second.el) && isCompactToggleBtn(first.el)) {
            inputItem = second
            btnItem = first
          }
          if (!inputItem || !btnItem) return false

          const ir = inputItem.r
          const br = btnItem.r
          if (br.width > 56 || br.width > ir.width || br.height > ir.height + 10) return false

          const verticallyAligned = br.top >= ir.top - 6 && br.bottom <= ir.bottom + 6
          if (!verticallyAligned) return false

          const flushLeftEdge =
            br.left >= ir.left - 8 && br.left <= ir.left + 32 && br.right <= ir.right + 8
          const flushRightEdge =
            br.right <= ir.right + 8 && br.right >= ir.right - 32 && br.left >= ir.left - 8
          const tightSharedWrapper =
            sharesTightInputWrapper(inputItem.el, btnItem.el, ir) &&
            br.left >= ir.left - 12 &&
            br.right <= ir.right + 12
          if (!flushLeftEdge && !flushRightEdge && !tightSharedWrapper) return false

          const inpType = (inputItem.el.getAttribute('type') || 'text').trim().toLowerCase()
          if (inpType === 'password' || inpType === 'search') return true

          const btnVisibleText = norm(btnItem.el.textContent || '')
          const btnAccessibleName = norm(
            [
              btnItem.el.getAttribute('aria-label') || '',
              btnItem.el.getAttribute('title') || '',
              (btnItem.el as HTMLInputElement).value || '',
              btnVisibleText,
            ].join(' ')
          )
          const hasIconChild = Boolean(
            btnItem.el.querySelector('svg, i, img, [class*="icon" i], [class*="fa-" i], [class*="bi-" i]')
          )
          const isIconOrShortAdornment =
            (btnVisibleText.length === 0 && (hasIconChild || btnAccessibleName.length === 0)) ||
            (btnVisibleText.length <= 3 && !/[a-z0-9]{2,}/i.test(btnVisibleText))
          return isIconOrShortAdornment || ADORNMENT_LABEL_RE.test(btnAccessibleName)
        }

        let overlapCount = 0
        for (let i = 0; i < overlapCtrls.length && overlapCount < 3 && layoutIssues.length < 8; i++) {
          for (let j = i + 1; j < overlapCtrls.length && overlapCount < 3 && layoutIssues.length < 8; j++) {
            const A = overlapCtrls[i]
            const B = overlapCtrls[j]
            if (A.el.contains(B.el) || B.el.contains(A.el)) continue
            const lblA = A.el.closest('label')
            if (lblA && lblA === B.el.closest('label')) continue
            if (isInsetInputAdornmentPair(A, B)) continue
            const overlapX = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left)
            const overlapY = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top)
            if (overlapX > 12 && overlapY > 12) {
              const interArea = overlapX * overlapY
              const minArea = Math.min(A.r.width * A.r.height, B.r.width * B.r.height)
              if (minArea > 0 && interArea > 0.2 * minArea) {
                overlapCount++
                pushLayoutIssue({
                  kind: 'element_overlap',
                  severity: 'major',
                  title: `Overlapping controls: "${A.label}" and "${B.label}"`,
                  detail: `Interactive controls "${A.label}" (<${A.el.tagName.toLowerCase()}>) and "${B.label}" (<${B.el.tagName.toLowerCase()}>) overlap by ${Math.round(overlapX)}x${Math.round(overlapY)}px.`,
                })
              }
            }
          }
        }
      }

      // 4. Zero-size SVG icon buttons (max 3)
      let zeroSvgCount = 0
      for (const el of Array.from(queryRoot.querySelectorAll('button, a[href], [role="button"]'))) {
        if (zeroSvgCount >= 3 || layoutIssues.length >= 8) break
        if (!isVis(el)) continue
        if (norm(el.textContent || '') !== '') continue
        if (el.querySelectorAll('img, canvas, video, i').length > 0) continue
        const svgs = Array.from(el.querySelectorAll('svg'))
        if (svgs.length === 1) {
          const sr = svgs[0].getBoundingClientRect()
          if (sr.width <= 1 || sr.height <= 1) {
            zeroSvgCount++
            const lbl = firstNonEmpty(
              el.getAttribute('aria-label'),
              el.getAttribute('title'),
              el.id,
              el.tagName.toLowerCase()
            ).slice(0, 40)
            pushLayoutIssue({
              kind: 'zero_size_svg',
              severity: 'minor',
              title: `Zero-size SVG icon in "${lbl}"`,
              detail: `Icon-only ${el.tagName.toLowerCase()} "${lbl}" renders an SVG with ${Math.round(sr.width)}x${Math.round(sr.height)}px dimensions.`,
            })
          }
        }
      }

      const fullBodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim()
      const bodyTextSample =
        fullBodyText.length <= 24000
          ? fullBodyText
          : `${fullBodyText.slice(0, 14000)} ... ${fullBodyText.slice(-10000)}`

      let challenge: ChallengeInfo | undefined
      if (withSummary) {
        const titleStr = norm(document.title || '')
        const bodyLead = norm(document.body?.innerText || '').slice(0, 1200)
        const cfEl = document.querySelector('#cf-challenge-running, #challenge-form, .cf-browser-verification')
        const cfMatch =
          /\b(just\s+a\s+moment|attention\s+required)\b/i.test(titleStr) ||
          /\b(checking\s+your\s+browser|checking\s+if\s+the\s+site\s+connection\s+is\s+secure)\b/i.test(
            bodyLead
          )
        const genericBotMatch =
          /\b(verify\s+you\s+are\s+human|please\s+complete\s+the\s+security\s+check|prove\s+you\s+are\s+not\s+a\s+robot)\b/i.test(
            `${titleStr} ${bodyLead}`
          )
        if (cfEl && isVis(cfEl)) {
          challenge = {
            detected: true,
            kind: 'cloudflare',
            detail: norm(cfEl.textContent || titleStr || 'Cloudflare browser challenge').slice(0, 180),
          }
        } else if (cfMatch) {
          challenge = {
            detected: true,
            kind: 'cloudflare',
            detail: (titleStr || bodyLead.slice(0, 120) || 'Cloudflare security check').slice(0, 180),
          }
        } else if (genericBotMatch) {
          challenge = {
            detected: true,
            kind: 'bot_challenge',
            detail: (titleStr || bodyLead.slice(0, 120) || 'Bot verification challenge').slice(0, 180),
          }
        } else {
          const turnstileNode = Array.from(
            document.querySelectorAll(
              'iframe[src*="challenges.cloudflare.com" i], .cf-turnstile, [data-turnstile-callback]'
            )
          ).find((n) => isVis(n))
          const hcaptchaNode = Array.from(
            document.querySelectorAll('iframe[src*="hcaptcha" i], .h-captcha')
          ).find((n) => isVis(n))
          const recaptchaNode = Array.from(
            document.querySelectorAll('iframe[src*="recaptcha" i], .g-recaptcha')
          ).find((n) => {
            if (!isVis(n)) return false
            const src = n.getAttribute('src') || ''
            if (/recaptcha\/(?:api2|enterprise)\/bframe/i.test(src)) return true
            const r = n.getBoundingClientRect()
            return r.width >= 100 && r.height >= 40
          })
          if (turnstileNode) {
            challenge = {
              detected: true,
              kind: 'turnstile',
              detail: 'Visible Cloudflare Turnstile challenge widget',
            }
          } else if (hcaptchaNode) {
            challenge = {
              detected: true,
              kind: 'hcaptcha',
              detail: 'Visible hCaptcha challenge widget',
            }
          } else if (recaptchaNode) {
            challenge = {
              detected: true,
              kind: 'recaptcha',
              detail: 'Visible reCAPTCHA challenge widget',
            }
          }
        }
      }

      let mainContent: MainContentSummary | undefined
      if (withSummary && !activeDialog && !challenge?.detected) {
        const CHROME_AND_SIDEBAR_SEL = [
          'header',
          'nav',
          'footer',
          'aside',
          '[role="banner"]',
          '[role="navigation"]',
          '[role="complementary"]',
          '[role="contentinfo"]',
          '#header',
          '.header',
          '.site-header',
          '.top-header',
          '.main-header',
          '.navbar',
          '.topbar',
          '.top-bar',
          '#footer',
          '.footer',
          '.site-footer',
          '.page-footer',
          '.main-footer',
          '#sidebar',
          '.sidebar',
          '[class*="sidebar" i]',
          '[id*="sidebar" i]',
          '[class*="side-bar" i]',
          '.widget-area',
          '[class*="right-rail" i]',
          '.breadcrumb',
          '.breadcrumbs',
          '[aria-label*="breadcrumb" i]',
        ].join(',')
        const AUTH_PATH_RE =
          /\/(?:log[-_]?in|sign[-_]?in|sign[-_]?up|register|registration|forgot|reset[-_]?password|otp|verify|2fa|auth)(?:\/|$)/i
        const SEARCH_PATH_RE = /\/search(?:\/|$)/i
        const LOADING_PLACEHOLDER_RE =
          /^(?:loading|please\s+wait|fetching|updating|searching)(?:\s+\w+){0,2}[\s.!…]*$/i

        const isFormOrAuthPageType =
          pageType === 'auth' ||
          pageType === 'form_single' ||
          pageType === 'form_wizard' ||
          pageType === 'form_progressive' ||
          pageType === 'settings'
        const hasPopulatedTableOrChart =
          tables.some((t) => t.rowCount > 0) || hasCanvasOrSvgChart
        const isAuthOrFormScreen =
          isFormOrAuthPageType ||
          visiblePwdCount > 0 ||
          AUTH_PATH_RE.test(window.location.pathname) ||
          nonSearchInputCount >= 2 ||
          (forms.length > 0 && nonSearchInputCount >= 1)
        const hasMainSearchInput = mainElements.some(
          (e) =>
            e.widget === 'search' ||
            (e.role === 'textbox' && /\b(search|query|find)\b/i.test(e.name || ''))
        )
        const isSearchOnlyScreen =
          SEARCH_PATH_RE.test(window.location.pathname) &&
          hasMainSearchInput &&
          mainElements.length <= 6

        if (!hasPopulatedTableOrChart && !isAuthOrFormScreen && !isSearchOnlyScreen) {
          const pickLargestVisible = (nodes: Element[]): Element | null => {
            let best: Element | null = null
            let bestArea = 0
            for (const node of nodes) {
              if (!isVis(node)) continue
              if (
                node !== document.body &&
                node.closest(
                  'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="complementary"], [role="contentinfo"]'
                )
              ) {
                continue
              }
              const r = node.getBoundingClientRect()
              const area = r.width * r.height
              if (area > bestArea) {
                bestArea = area
                best = node
              }
            }
            return best
          }

          const explicitMain = pickLargestVisible(
            Array.from(document.querySelectorAll('main, [role="main"]'))
          )
          const namedMain = explicitMain
            ? null
            : pickLargestVisible(
                Array.from(
                  document.querySelectorAll(
                    '#main, #main-content, #primary, #content, .main-content, .primary-content, .content-area, [class*="main-content" i], [id*="main-content" i]'
                  )
                )
              )
          const mainRoot: Element = explicitMain || namedMain || document.body || document.documentElement

          const dynamicSidebars: Element[] = []
          const isStaticExcluded = (el: Element): boolean => {
            if (
              nonModalOverlays.some((ov) => ov === el || ov.contains(el)) ||
              visiblePopups.some((pop) => pop === el || pop.contains(el))
            ) {
              return true
            }
            const hit = el.closest(CHROME_AND_SIDEBAR_SEL)
            return Boolean(hit && hit !== mainRoot && (mainRoot === document.body || mainRoot.contains(hit)))
          }

          // Detect narrow side-rails in 2-column grid layouts that omit <aside> or .sidebar classes
          const hasExplicitSidebarInside = Array.from(
            mainRoot.querySelectorAll(
              'aside, [role="complementary"], .sidebar, #sidebar, [class*="sidebar" i], [id*="sidebar" i], [class*="side-bar" i], .widget-area, [class*="right-rail" i]'
            )
          ).some((s) => s !== mainRoot && isVis(s))
          if (!hasExplicitSidebarInside) {
            const rowCandidates = [
              mainRoot,
              ...Array.from(mainRoot.querySelectorAll('div, section')).slice(0, 60),
            ]
            for (const row of rowCandidates) {
              if (!isVis(row) || isStaticExcluded(row)) continue
              const rowRect = row.getBoundingClientRect()
              if (rowRect.width < window.innerWidth * 0.6 || rowRect.height < 120) continue
              // Allow a 0-height empty primary column alongside a populated narrow side-rail
              const layoutChildren = Array.from(row.children).filter((ch) => {
                if (['SCRIPT', 'STYLE', 'HEADER', 'NAV', 'FOOTER'].includes(ch.tagName)) return false
                if (isStaticExcluded(ch)) return false
                const s = window.getComputedStyle(ch)
                if (s.display === 'none' || s.visibility === 'hidden') return false
                return ch.getBoundingClientRect().width >= 100
              })
              if (layoutChildren.length !== 2) continue
              const r0 = layoutChildren[0].getBoundingClientRect()
              const r1 = layoutChildren[1].getBoundingClientRect()
              const verticalOverlap = Math.min(r0.bottom, r1.bottom) - Math.max(r0.top, r1.top)
              const sameRowBand = Math.abs(r0.top - r1.top) <= 40 || verticalOverlap > 20
              const sideBySide =
                sameRowBand && (r1.left >= r0.right - 24 || r0.left >= r1.right - 24)
              if (!sideBySide) continue
              const [wideCol, narrowCol] =
                r0.width >= r1.width
                  ? [layoutChildren[0], layoutChildren[1]]
                  : [layoutChildren[1], layoutChildren[0]]
              const wideRatio = wideCol.getBoundingClientRect().width / rowRect.width
              const narrowRatio = narrowCol.getBoundingClientRect().width / rowRect.width
              if (wideRatio >= 0.55 && narrowRatio <= 0.42 && !narrowCol.querySelector('h1')) {
                const narrowLinkCount = Array.from(narrowCol.querySelectorAll('a[href]')).filter(isVis).length
                if (narrowLinkCount >= 3) {
                  dynamicSidebars.push(narrowCol)
                  break
                }
              }
            }
          }

          const isExcludedInMain = (el: Element): boolean =>
            isStaticExcluded(el) || dynamicSidebars.some((sb) => sb === el || sb.contains(el))

          const curPathNorm =
            window.location.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
          const isContentAnchor = (a: Element): boolean => {
            if (!isVis(a) || isExcludedInMain(a)) return false
            const rawHref = (a.getAttribute('href') || '').trim()
            if (!rawHref || rawHref.startsWith('#') || /^(?:javascript|mailto|tel):/i.test(rawHref)) {
              return false
            }
            try {
              const parsed = new URL(rawHref, window.location.href)
              const linkPath =
                parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
              if (parsed.origin === window.location.origin && linkPath === curPathNorm && !parsed.search) {
                return false
              }
            } catch {
              // treat unparseable relative href as non-self
            }
            const txt = norm(a.textContent || '')
            if (txt.length >= 12 && !LOADING_PLACEHOLDER_RE.test(txt)) return true
            return Array.from(a.querySelectorAll('img')).some((im) => {
              if (!isVis(im)) return false
              const hIm = im as HTMLImageElement
              const ir = im.getBoundingClientRect()
              return hIm.complete && hIm.naturalWidth >= 48 && hIm.naturalHeight >= 32 && ir.width >= 48 && ir.height >= 32
            })
          }

          const isLoadedContentImg = (img: Element): boolean => {
            if (!isVis(img) || isExcludedInMain(img)) return false
            const hImg = img as HTMLImageElement
            const r = img.getBoundingClientRect()
            return (
              hImg.complete &&
              hImg.naturalWidth >= 48 &&
              hImg.naturalHeight >= 32 &&
              r.width >= 48 &&
              r.height >= 32
            )
          }

          let loadedImageCount = 0
          for (const img of Array.from(mainRoot.querySelectorAll('img'))) {
            if (loadedImageCount >= 5) break
            if (isLoadedContentImg(img)) loadedImageCount++
          }

          let contentLinkCount = 0
          for (const a of Array.from(mainRoot.querySelectorAll('a[href]'))) {
            if (contentLinkCount >= 5) break
            if (isContentAnchor(a)) contentLinkCount++
          }

          let paragraphCount = 0
          for (const p of Array.from(mainRoot.querySelectorAll('p, blockquote, dd, td, li'))) {
            if (paragraphCount >= 5) break
            if (!isVis(p) || isExcludedInMain(p)) continue
            if (p.closest('h1, h2, h3, h4, h5, h6, button, form')) continue
            const txt = norm(p.textContent || '')
            if (txt.length >= 25 && !LOADING_PLACEHOLDER_RE.test(txt)) {
              paragraphCount++
            }
          }

          let articleCardCount = 0
          const cardSel =
            'article, [role="article"], [class*="card" i], [class*="post" i], [class*="article" i], [class*="story" i], [class*="news-item" i], [class*="feed-item" i], [class*="entry" i], [class*="product" i]'
          for (const card of Array.from(mainRoot.querySelectorAll(cardSel))) {
            if (articleCardCount >= 5) break
            if (card === mainRoot || !isVis(card) || isExcludedInMain(card)) continue
            const hasCardImg = Array.from(card.querySelectorAll('img')).some(isLoadedContentImg)
            const hasCardLink = Array.from(card.querySelectorAll('a[href]')).some(isContentAnchor)
            const hasCardPara = Array.from(card.querySelectorAll('p')).some((p) => {
              if (!isVis(p) || isExcludedInMain(p)) return false
              const pt = norm(p.textContent || '')
              return pt.length >= 20 && !LOADING_PLACEHOLDER_RE.test(pt)
            })
            if (hasCardImg || hasCardLink || hasCardPara) {
              articleCardCount++
            }
          }

          let nonHeadingTextChars = 0
          const walkNonHeadingText = (node: Node): void => {
            if (nonHeadingTextChars >= 200) return
            if (node.nodeType === Node.TEXT_NODE) {
              const t = norm(node.textContent || '')
              if (t && !LOADING_PLACEHOLDER_RE.test(t)) {
                nonHeadingTextChars += t.length
              }
              return
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return
            const el = node as Element
            const tag = el.tagName
            if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) {
              return
            }
            if (isExcludedInMain(el) || !isVis(el)) return
            if (/^H[1-6]$/.test(tag)) {
              // Skip bare section/page titles, but keep headings that link to articles/items
              const hasHeadlineLink = Array.from(el.querySelectorAll('a[href]')).some(isContentAnchor)
              if (!hasHeadlineLink) return
            }
            for (const child of Array.from(el.childNodes)) {
              walkNonHeadingText(child)
              if (nonHeadingTextChars >= 200) return
            }
          }
          walkNonHeadingText(mainRoot)

          const hasMainHeading = Array.from(mainRoot.querySelectorAll('h1, h2, h3')).some(
            (h) => isVis(h) && !isExcludedInMain(h) && norm(h.textContent || '').length >= 2
          )
          const hasHeadingOrContainer =
            hasMainHeading || Boolean(explicitMain) || Boolean(namedMain) || headings.length > 0
          const isEmpty =
            hasHeadingOrContainer &&
            articleCardCount === 0 &&
            paragraphCount === 0 &&
            loadedImageCount === 0 &&
            contentLinkCount <= 1 &&
            nonHeadingTextChars < 50

          mainContent = {
            isEmpty,
            hasHeadingOrContainer,
            articleCardCount,
            paragraphCount,
            contentLinkCount,
            loadedImageCount,
            nonHeadingTextChars,
          }
        }
      }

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
        errors: formErrors,
        forms,
        emptySections,
        layoutIssues,
        sectionSummaries,
        tables,
        brokenImages,
        uploadedPreviewSig,
        elements,
        truncatedRegions,
        mainContent,
        challenge,
        nextIdx: idx,
        formState,
        pager,
        hasCanvasOrSvgChart,
        scroll,
      }
    },
    {
      startIdx,
      framePath,
      includeSummary,
      detectEmptySections,
      expandRegion,
      explicitSel: EXPLICIT_MODAL_SELECTOR,
      fallbackSel: FALLBACK_MODAL_SELECTOR,
    }
  )
}
