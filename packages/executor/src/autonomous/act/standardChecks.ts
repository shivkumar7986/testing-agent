// Scopes `runFormStandardChecks` to the topmost visible modal form when open, preserving and restoring scroll offsets.
// Edit this file when tuning modal form discovery, submit button selection, or scroll-position restoration for standard checks.
import type { Page } from 'playwright'
import { runFormStandardChecks, type StandardCheckResult } from '../../standardsRunner'
import { EXPLICIT_MODAL_SELECTOR, FALLBACK_MODAL_SELECTOR } from '../observe'
import type { ActResult } from './dom'

// --- Types ---

type ModalStandardChecksProbe =
  | { hasModal: false }
  | {
    hasModal: true
    foundSubmit: true
    scopedAgentId: string
    stampedTempId: boolean
    savedScrolls: Array<{ attr: string; top: number; left: number }>
    winScroll: { x: number; y: number }
  }

// --- Modal-Scoped Form Standard Checks ---

/** Runs `runFormStandardChecks` scoped to the topmost visible modal form when open, else on the main page. */
export async function runScopedStandardChecks(
  page: Page,
  onStandardCheck?: (res: StandardCheckResult) => Promise<void> | void,
  formAgentId?: string,
  goal?: string
): Promise<ActResult> {
  const modalProbe: ModalStandardChecksProbe = await page
    .evaluate(
      ({ explicitSel, fallbackSel, requestedId }): ModalStandardChecksProbe => {
        const fieldSel =
          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea'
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
        const isDialogVis = (el: Element): boolean => {
          if (isBackdropOrSidebar(el)) return false
          const elStyle = window.getComputedStyle(el)
          if (elStyle.pointerEvents === 'none') return false
          let cur: Element | null = el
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
          const r = el.getBoundingClientRect()
          return (
            r.width > 120 &&
            r.height > 80 &&
            r.bottom > 0 &&
            r.top < window.innerHeight &&
            r.right > 0 &&
            r.left < window.innerWidth
          )
        }
        const getEffZ = (d: Element): number => {
          const z = parseInt(window.getComputedStyle(d).zIndex || '0', 10)
          return Number.isFinite(z) ? z : 0
        }

        const requiredModalSel =
          '[role="dialog"], [aria-modal="true"], dialog[open], .modal.show, .modal.in'
        const combinedExplicitSel = explicitSel ? `${explicitSel}, ${requiredModalSel}` : requiredModalSel
        let dialogs = Array.from(document.querySelectorAll(combinedExplicitSel)).filter(isDialogVis)
        if (dialogs.length === 0) {
          const modalAndFallbackSel = fallbackSel ? `${fallbackSel}, .modal` : '.modal'
          dialogs = Array.from(document.querySelectorAll(modalAndFallbackSel)).filter((el) => {
            if (!isDialogVis(el)) return false
            const s = window.getComputedStyle(el)
            const r = el.getBoundingClientRect()
            const z = parseInt(s.zIndex || '0', 10)
            if (el.matches('.modal')) return r.height > 150
            if (el.matches('[role="dialog"]') && (s.position === 'fixed' || z >= 50)) return true
            return s.position === 'fixed' && r.width > 240 && r.height > 150
          })
        }
        if (dialogs.length === 0) {
          const cx = window.innerWidth / 2
          const cy = window.innerHeight / 2
          dialogs = Array.from(document.querySelectorAll('div, section, aside')).filter((el) => {
            if (!isDialogVis(el)) return false
            if (
              el.matches(
                'header, nav, footer, aside, main, [role="main"], [role="navigation"], [role="banner"], [role="contentinfo"], #root, #app, #__next'
              ) ||
              el.closest('header, nav, footer') ||
              el.querySelector('main, [role="main"], footer')
            ) {
              return false
            }
            const s = window.getComputedStyle(el)
            if (s.position !== 'fixed') return false
            const z = parseInt(s.zIndex || '0', 10)
            if (!Number.isFinite(z) || z < 20) return false
            const r = el.getBoundingClientRect()
            if (r.height <= 150 || r.width <= 240) return false
            const coversCenter = r.left <= cx && r.right >= cx && r.top <= cy && r.bottom >= cy
            return coversCenter || Boolean(el.querySelector('form'))
          })
        }
        if (dialogs.length === 0) {
          return { hasModal: false }
        }

        const nonSubmitRe =
          /\b(close|cancel|dismiss|back|previous|reset|clear|remove|delete|upload|browse|choose\s*file)\b|×|✕/i
        const submitLabelRe =
          /\b(submit|apply|save|send|register|confirm|create|update|continue|next|finish|post|publish|request)\b|^\s*add(?:\s+(?:post|category|new(?:\s+\w+)?|item|entry|record|user|member|blog|article|page|product|list|video|album|skill|skills|education|experience|service|award))?\s*$/i
        const getBtnLabel = (btn: Element): string =>
          (btn instanceof HTMLInputElement
            ? btn.value || btn.getAttribute('alt') || btn.getAttribute('aria-label') || ''
            : (btn as HTMLElement).innerText || btn.textContent || btn.getAttribute('aria-label') || ''
          )
            .replace(/\s+/g, ' ')
            .trim()

        const sortedDialogs = dialogs
          .map((el, idx) => ({
            el,
            idx,
            hasReq: Boolean(
              requestedId && el.querySelector(`[data-agent-id="${CSS.escape(requestedId)}"]`)
            ),
            z: getEffZ(el),
          }))
          .sort((a, b) => {
            if (a.hasReq !== b.hasReq) return a.hasReq ? -1 : 1
            if (b.z !== a.z) return b.z - a.z
            return b.idx - a.idx
          })

        for (const { el: topDialog } of sortedDialogs) {
          const isDisplayedInModal = (el: Element | null): boolean => {
            if (!el || (el !== topDialog && !topDialog.contains(el))) return false
            const footerEl = el.closest('footer')
            if (footerEl && footerEl !== topDialog && !topDialog.contains(footerEl)) return false
            let cur: Element | null = el
            while (cur) {
              if (cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert')) return false
              if (
                cur.hasAttribute('hidden') ||
                cur.classList.contains('d-none') ||
                cur.classList.contains('hidden')
              ) {
                return false
              }
              const s = window.getComputedStyle(cur)
              if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.05) {
                return false
              }
              if (cur === topDialog) break
              cur = cur.parentElement
            }
            if (window.getComputedStyle(el).display === 'contents') {
              return el.children.length > 0
            }
            const r = el.getBoundingClientRect()
            return r.width > 0 && r.height > 0
          }

          const modalForms = Array.from(topDialog.querySelectorAll('form')).filter((f) =>
            isDisplayedInModal(f)
          )

          const requestedEl = requestedId
            ? Array.from(topDialog.querySelectorAll(`[data-agent-id="${CSS.escape(requestedId)}"]`)).find(
              (el) => isDisplayedInModal(el)
            ) || null
            : null

          let formContainer: Element = topDialog
          if (modalForms.length > 0) {
            const requestedForm = requestedEl?.closest('form')
            if (requestedForm && modalForms.includes(requestedForm)) {
              formContainer = requestedForm
            } else {
              let bestForm = modalForms[0]
              let bestCount = -1
              for (const f of modalForms) {
                const cnt = Array.from(f.querySelectorAll(fieldSel)).filter(isDisplayedInModal).length
                if (cnt > bestCount) {
                  bestCount = cnt
                  bestForm = f
                }
              }
              formContainer = bestForm
            }
          }

          const containerFields = Array.from(formContainer.querySelectorAll(fieldSel)).filter(
            isDisplayedInModal
          )
          if (containerFields.length === 0) {
            continue
          }

          const isEligibleBtn = (btn: Element): boolean => {
            if (!isDisplayedInModal(btn)) return false
            if (btn.closest('.modal-header, [data-dismiss="modal"], [data-bs-dismiss="modal"]')) return false
            if (btn.classList.contains('close') || btn.classList.contains('btn-close')) return false
            return !nonSubmitRe.test(getBtnLabel(btn))
          }

          const pickSubmitFromScope = (scope: Element): Element | null => {
            const explicitSubmits = Array.from(
              scope.querySelectorAll('button[type="submit"], input[type="submit"], input[type="image"]')
            ).filter(isEligibleBtn)
            if (explicitSubmits.length > 0) return explicitSubmits[explicitSubmits.length - 1]

            const defaultSubmits = Array.from(
              scope.querySelectorAll('button:not([type="button"]):not([type="reset"])')
            ).filter(isEligibleBtn)
            const labeledDefaults = defaultSubmits.filter((el) => submitLabelRe.test(getBtnLabel(el)))
            if (labeledDefaults.length > 0) return labeledDefaults[labeledDefaults.length - 1]

            const labeledSubmits = Array.from(
              scope.querySelectorAll('button, input[type="button"], [role="button"], a.btn, a[class*="btn"]')
            ).filter((el) => isEligibleBtn(el) && submitLabelRe.test(getBtnLabel(el)))
            if (labeledSubmits.length > 0) return labeledSubmits[labeledSubmits.length - 1]

            if (defaultSubmits.length > 0) return defaultSubmits[defaultSubmits.length - 1]

            return null
          }

          let submitBtn: Element | null = null
          if (
            requestedEl &&
            requestedEl.matches('button, input[type="submit"], input[type="image"], input[type="button"], [role="button"]') &&
            isEligibleBtn(requestedEl)
          ) {
            const isExplicitOrLabeled =
              requestedEl.matches(
                'button[type="submit"], input[type="submit"], input[type="image"], button:not([type="button"]):not([type="reset"])'
              ) || submitLabelRe.test(getBtnLabel(requestedEl))
            if (isExplicitOrLabeled) submitBtn = requestedEl
          }
          if (!submitBtn) {
            submitBtn = pickSubmitFromScope(formContainer)
          }
          if (!submitBtn && formContainer !== topDialog) {
            const formId = formContainer.getAttribute('id')
            if (formId) {
              const linked = Array.from(
                topDialog.querySelectorAll(`[form="${CSS.escape(formId)}"]`)
              ).find(isEligibleBtn)
              if (linked) submitBtn = linked
            }
            if (!submitBtn) {
              submitBtn = pickSubmitFromScope(topDialog)
            }
          }
          if (!submitBtn) {
            continue
          }

          const scrollToken = `std-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
          const savedScrolls: Array<{ attr: string; top: number; left: number }> = []
          const seenScrollEls = new Set<Element>()
          let scrollNode: Element | null = submitBtn
          while (scrollNode && scrollNode !== document.documentElement) {
            if (
              !seenScrollEls.has(scrollNode) &&
              (scrollNode.scrollHeight > scrollNode.clientHeight + 2 ||
                scrollNode.scrollWidth > scrollNode.clientWidth + 2)
            ) {
              seenScrollEls.add(scrollNode)
              const attrVal = `${scrollToken}-${savedScrolls.length}`
              scrollNode.setAttribute('data-agent-std-scroll', attrVal)
              savedScrolls.push({
                attr: attrVal,
                top: scrollNode.scrollTop,
                left: scrollNode.scrollLeft,
              })
            }
            scrollNode = scrollNode.parentElement
          }
          const winScroll = { x: window.scrollX || 0, y: window.scrollY || 0 }

          submitBtn.scrollIntoView({
            block: 'center',
            inline: 'nearest',
            behavior: 'instant' as ScrollBehavior,
          })
          const btnRect = submitBtn.getBoundingClientRect()
          const dlgRect = topDialog.getBoundingClientRect()
          const visBottom = Math.min(
            window.innerHeight,
            dlgRect.bottom > 0 ? dlgRect.bottom : window.innerHeight
          )
          const visTop = Math.max(0, dlgRect.top)
          if (btnRect.bottom > visBottom || btnRect.top < visTop) {
            let cur: Element | null = submitBtn.parentElement
            while (cur && cur !== document.documentElement) {
              const cs = window.getComputedStyle(cur)
              if (
                (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cur === topDialog) &&
                cur.scrollHeight > cur.clientHeight + 2
              ) {
                const cRect = cur.getBoundingClientRect()
                const rNow = submitBtn.getBoundingClientRect()
                const targetBottom = Math.min(window.innerHeight, cRect.bottom) - 16
                const targetTop = Math.max(0, cRect.top) + 16
                if (rNow.bottom > targetBottom) {
                  cur.scrollTop += rNow.bottom - targetBottom
                } else if (rNow.top < targetTop) {
                  cur.scrollTop -= targetTop - rNow.top
                }
              }
              cur = cur.parentElement
            }
          }

          let scopedAgentId = submitBtn.getAttribute('data-agent-id') || ''
          let stampedTempId = false
          if (!scopedAgentId) {
            scopedAgentId = `__modal_std_${scrollToken}`
            submitBtn.setAttribute('data-agent-id', scopedAgentId)
            stampedTempId = true
          }

          return {
            hasModal: true,
            foundSubmit: true,
            scopedAgentId,
            stampedTempId,
            savedScrolls,
            winScroll,
          }
        }

        return { hasModal: false }
      },
      {
        explicitSel: EXPLICIT_MODAL_SELECTOR,
        fallbackSel: FALLBACK_MODAL_SELECTOR,
        requestedId: formAgentId || '',
      }
    )
    .catch((): ModalStandardChecksProbe => ({ hasModal: false }))

  if (!modalProbe.hasModal) {
    const checks = await runFormStandardChecks(page, onStandardCheck, formAgentId, false, goal)
    return { stale: false, standardChecks: checks, summary: `Ran ${checks.length} form standard checks` }
  }

  await page.waitForTimeout(120).catch(() => { })
  try {
    const checks = await runFormStandardChecks(
      page,
      onStandardCheck,
      modalProbe.scopedAgentId,
      false,
      goal
    )
    return { stale: false, standardChecks: checks, summary: `Ran ${checks.length} form standard checks` }
  } finally {
    // Clean up temporary data-agent-id markers and restore modal/window scroll offsets
    await page
      .evaluate(
        ({ tempId, stampedTempId, savedScrolls, winScroll }) => {
          if (stampedTempId && tempId) {
            for (const el of Array.from(
              document.querySelectorAll(`[data-agent-id="${CSS.escape(tempId)}"]`)
            )) {
              el.removeAttribute('data-agent-id')
            }
          }
          for (const item of savedScrolls) {
            const node = document.querySelector(`[data-agent-std-scroll="${CSS.escape(item.attr)}"]`)
            if (node) {
              node.removeAttribute('data-agent-std-scroll')
              node.scrollTop = item.top
              node.scrollLeft = item.left
            }
          }
          window.scrollTo(winScroll.x, winScroll.y)
        },
        {
          tempId: modalProbe.scopedAgentId,
          stampedTempId: modalProbe.stampedTempId,
          savedScrolls: modalProbe.savedScrolls,
          winScroll: modalProbe.winScroll,
        }
      )
      .catch(() => { })
  }
}
