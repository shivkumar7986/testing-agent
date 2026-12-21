// Executes form control actions (check, native/custom select, and standard/OTP/rich-text/readonly fill) with option matching.
// Edit this file when tuning tiered option matching, React/Vue/jQuery event dispatch, date normalization, or OTP/rich-text fills.
import type { FrameLocator, Locator, Page } from 'playwright'
import type { AgentAction, RecordedLocator } from '@testing-agent/shared'
import type { SecretVault } from '../../index'
import {
  waitForAnimationsSettled,
  type Observation,
  type ObservedElement,
} from '../observe'
import {
  MIN_SYNTHETIC_PASSWORD_LEN,
  fitSyntheticPasswordToMaxLength,
  resolveEffectivePasswordMaxLength,
  syncPairedPasswordInputsOnPage,
} from '../auth/passwordFit'
import {
  emitPointerFeedback,
  hasVisibleLoader,
  waitForActionSettled,
  waitForCascadingOrProgressiveChange,
  type ActOptions,
  type ActResult,
} from './dom'

// --- Types ---

type OptionMatchResult<T extends { text: string; value?: string }> =
  | { kind: 'match'; item: T }
  | { kind: 'ambiguous'; matches: T[] }
  | { kind: 'none' }

/** Input context passed from `act.ts` when toggling a checkbox or radio control. */
export interface CheckActionParams {
  page: Page
  action: Extract<AgentAction, { type: 'check' }>
  loc: Locator
  elInfo?: ObservedElement
  captured?: RecordedLocator
  label: string
}

/** Input context passed from `act.ts` when selecting an option in a native `<select>` or custom combobox. */
export interface SelectActionParams {
  page: Page
  action: Extract<AgentAction, { type: 'select' }>
  loc: Locator
  elInfo?: ObservedElement
  captured?: RecordedLocator
  label: string
  pointerLabel?: string
  actOpts?: ActOptions
}

/** Input context passed from `act.ts` when filling a text, date, number, OTP, readonly, or rich-text control. */
export interface FillActionParams {
  page: Page
  action: Extract<AgentAction, { type: 'fill' }>
  loc: Locator
  elInfo?: ObservedElement
  obs: Observation
  vault: SecretVault
  captured?: RecordedLocator
  label: string
  pointerLabel?: string
  actOpts?: ActOptions
}

// --- Value & Option Helpers ---

/** Normalizes common date string formats into ISO `YYYY-MM-DD` for `<input type="date">`. */
function normalizeDateInput(val: string): string {
  const trimmed = val.trim()
  const ymd = trimmed.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:$|T|\s)/)
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`
  }
  const dmyOrMdy = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (dmyOrMdy) {
    const first = Number(dmyOrMdy[1])
    const second = Number(dmyOrMdy[2])
    const year = dmyOrMdy[3]
    const [month, day] =
      second > 12 && first <= 12
        ? [dmyOrMdy[1], dmyOrMdy[2]]
        : [dmyOrMdy[2], dmyOrMdy[1]]
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  }
  const parsed = new Date(trimmed)
  if (!Number.isNaN(parsed.getTime())) {
    const y = String(parsed.getFullYear()).padStart(4, '0')
    const m = String(parsed.getMonth() + 1).padStart(2, '0')
    const d = String(parsed.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return trimmed
}

/** Collapses whitespace and lowercases an option string for case-insensitive matching. */
function normOptStr(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Matches a requested option across exact, normalized, unique partial, and value-fallback tiers. */
function matchOptionTiered<T extends { text: string; value?: string }>(
  candidates: T[],
  query: string
): OptionMatchResult<T> {
  const qRaw = query.trim()
  const qNorm = normOptStr(query)
  if (!qNorm) return { kind: 'none' }

  // 1. Exact trimmed label
  const t1 = candidates.filter((c) => c.text.trim() === qRaw)
  if (t1.length >= 1) return { kind: 'match', item: t1[0] }

  // 2. Case-insensitive normalized label
  const t2 = candidates.filter((c) => normOptStr(c.text) === qNorm)
  if (t2.length >= 1) return { kind: 'match', item: t2[0] }

  // 3. Partial label (unique startsWith -> unique includes)
  const t3 = candidates.filter((c) => normOptStr(c.text).startsWith(qNorm))
  if (t3.length === 1) return { kind: 'match', item: t3[0] }
  if (t3.length > 1) return { kind: 'ambiguous', matches: t3 }

  const t4 = candidates.filter((c) => normOptStr(c.text).includes(qNorm))
  if (t4.length === 1) return { kind: 'match', item: t4[0] }
  if (t4.length > 1) return { kind: 'ambiguous', matches: t4 }

  // 4. Option value fallback (exact -> case-insensitive trimmed -> unique partial)
  const t5 = candidates.filter((c) => c.value !== undefined && c.value.trim() === qRaw)
  if (t5.length >= 1) return { kind: 'match', item: t5[0] }

  const t6 = candidates.filter((c) => c.value !== undefined && normOptStr(c.value) === qNorm)
  if (t6.length >= 1) return { kind: 'match', item: t6[0] }

  const t7 = candidates.filter((c) => c.value !== undefined && normOptStr(c.value).includes(qNorm))
  if (t7.length === 1) return { kind: 'match', item: t7[0] }

  return { kind: 'none' }
}

// --- Check Execution ---

/** Counts visible interactive form controls on the page to detect conditional field reveals. */
async function countVisibleFormControls(page: Page): Promise<number> {
  return page
    .evaluate(() =>
      Array.from(
        document.querySelectorAll(
          'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]), select, textarea'
        )
      ).filter((el) => {
        const s = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
      }).length
    )
    .catch(() => 0)
}

/** Sets a checkbox/radio state with label-click and force/DOM fallback when custom styling hides the native input. */
export async function executeCheckAction({
  page,
  action,
  loc,
  elInfo,
  captured,
  label,
}: CheckActionParams): Promise<ActResult> {
  const preVisCount = await countVisibleFormControls(page)
  const readChecked = async (): Promise<boolean | null> =>
    loc
      .evaluate((el) => {
        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          return el.checked
        }
        if (el.hasAttribute('aria-checked')) return el.getAttribute('aria-checked') === 'true'
        return null
      })
      .catch(() => null)

  const initialChecked = await readChecked()
  if (initialChecked !== action.checked) {
    let toggled = false
    try {
      await loc.setChecked(action.checked, { timeout: 2500 })
      toggled = (await readChecked()) === action.checked
    } catch {
      toggled = false
    }

    if (!toggled) {
      const token = `chk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      const markedLabel = await loc
        .evaluate((el, attrVal) => {
          const idAttr = el.id || ''
          const forLbl = idAttr ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`) : null
          const closestLbl = el.closest('label')
          const nextLbl = el.nextElementSibling?.tagName === 'LABEL' ? el.nextElementSibling : null
          const prevLbl = el.previousElementSibling?.tagName === 'LABEL' ? el.previousElementSibling : null
          const target = forLbl || closestLbl || nextLbl || prevLbl
          if (!target) return false
          target.setAttribute('data-agent-check-label', attrVal)
          return true
        }, token)
        .catch(() => false)

      if (markedLabel) {
        let scope: Page | FrameLocator = page
        if (elInfo?.framePath?.length) {
          for (const sel of elInfo.framePath) scope = scope.frameLocator(sel)
        }
        const labelLoc = scope.locator(`[data-agent-check-label="${token}"]`).first()
        try {
          await labelLoc.click({ timeout: 2500 })
        } catch {
          // fall through to force/DOM toggle
        } finally {
          await labelLoc
            .evaluate((el) => el.removeAttribute('data-agent-check-label'))
            .catch(() => { })
        }
        toggled = (await readChecked()) === action.checked
      }
    }

    if (!toggled) {
      try {
        await loc.setChecked(action.checked, { force: true, timeout: 2000 })
        toggled = (await readChecked()) === action.checked
      } catch {
        await loc
          .evaluate((el, desired) => {
            if (el instanceof HTMLInputElement) {
              if (el.checked !== desired) el.click()
              if (el.checked !== desired) {
                el.checked = desired
                el.dispatchEvent(new Event('input', { bubbles: true }))
                el.dispatchEvent(new Event('change', { bubbles: true }))
              }
            } else {
              ;(el as HTMLElement).click()
            }
          }, action.checked)
          .catch(() => { })
      }
    }
  }

  await waitForActionSettled(page, 1200)
  const postVisCount = await countVisibleFormControls(page)
  const revealedNewFields = postVisCount > preVisCount
  return {
    stale: false,
    locator: captured,
    framePath: elInfo?.framePath,
    alreadySettled: true,
    ...(revealedNewFields ? { revealedNewFields: true } : {}),
    summary: `${action.checked ? 'Checked' : 'Unchecked'} "${label}"`,
  }
}

// --- Select Execution ---

/** Selects an option from a native `<select>` (with React/jQuery prototype fallback) or a custom combobox popup. */
export async function executeSelectAction({
  page,
  action,
  loc,
  elInfo,
  captured,
  label,
  pointerLabel,
  actOpts,
}: SelectActionParams): Promise<ActResult> {
  const opt = action.option
  const preSnap = await page
    .evaluate(() => {
      const vis = (el: Element) => {
        const s = window.getComputedStyle(el)
        const r = el.getBoundingClientRect()
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
      }
      const controls = Array.from(document.querySelectorAll('input:not([type="hidden"]), select, textarea')).filter(vis)
      const selects = Array.from(document.querySelectorAll('select')).map(
        (s) => `${s.id || s.name}:${s.options.length}:${s.disabled ? '0' : '1'}`
      )
      return { controlCount: controls.length, selectSignature: selects.join('|') }
    })
    .catch(() => ({ controlCount: 0, selectSignature: '' }))

  const selectToken = `sel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const nativeSelectProbe = await loc
    .evaluate((el, token) => {
      if (el.tagName.toLowerCase() === 'select') {
        return { found: true, isDirect: true, token: '' }
      }
      const isActiveSelect = (sel: Element): sel is HTMLSelectElement => {
        if (sel.tagName.toLowerCase() !== 'select') return false
        const s = window.getComputedStyle(sel)
        if (s.display === 'none' && !sel.matches('select.select2-hidden-accessible')) return false
        return (sel as HTMLSelectElement).options.length > 0
      }

      // 1. Check descendant <select> inside wrapper/styled container
      const descendants = Array.from(el.querySelectorAll('select')).filter(isActiveSelect)
      if (descendants.length === 1) {
        descendants[0].setAttribute('data-agent-select-target', token)
        return { found: true, isDirect: false, token }
      }

      // 2. Check enclosing wrapper/sibling container (e.g. SauceDemo span.select_container > span.active_option + select)
      const elRect = el.getBoundingClientRect()
      let cur: Element | null = el.parentElement
      for (let depth = 0; depth < 2 && cur; depth++, cur = cur.parentElement) {
        const tag = cur.tagName.toLowerCase()
        if (['body', 'html', 'main', 'table', 'tbody', 'tr'].includes(tag)) break
        const containerSelects = Array.from(cur.querySelectorAll('select')).filter(isActiveSelect)
        if (containerSelects.length !== 1) continue
        const otherTextInputs = Array.from(
          cur.querySelectorAll(
            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea'
          )
        ).filter((inp) => {
          const cs = window.getComputedStyle(inp)
          const cr = inp.getBoundingClientRect()
          return cs.display !== 'none' && cs.visibility !== 'hidden' && cr.width > 1 && cr.height > 1
        })
        if (otherTextInputs.length > 0 && depth > 0) continue
        const cand = containerSelects[0]
        const cRect = cand.getBoundingClientRect()
        const overlapsOrClose =
          cand.matches('select.select2-hidden-accessible') ||
          (cRect.width > 1 &&
            cRect.height > 1 &&
            Math.abs(cRect.top - elRect.top) <= Math.max(48, elRect.height + 24) &&
            Math.abs(cRect.left - elRect.left) <= Math.max(120, elRect.width + 60))
        if (overlapsOrClose) {
          cand.setAttribute('data-agent-select-target', token)
          return { found: true, isDirect: false, token }
        }
      }
      return { found: false, isDirect: false, token: '' }
    }, selectToken)
    .catch(() => ({ found: false, isDirect: false, token: '' }))

  let selectScope: Page | FrameLocator = page
  if (elInfo?.framePath?.length) {
    for (const frameSel of elInfo.framePath) {
      selectScope = selectScope.frameLocator(frameSel)
    }
  }
  const nativeSelectLoc: Locator =
    nativeSelectProbe.found && !nativeSelectProbe.isDirect && nativeSelectProbe.token
      ? selectScope.locator(`select[data-agent-select-target="${nativeSelectProbe.token}"]`).first()
      : loc
  const isNativeSelect = nativeSelectProbe.found

  let selected = false
  let selectFailure: { error: string; summary: string } | null = null
  let selectedText = opt

  try {
    if (isNativeSelect) {
      const nativeOptions = await nativeSelectLoc
        .evaluate((el) => {
          const sel = el as HTMLSelectElement
          return Array.from(sel.options || [])
            .map((o, index) => ({
              index,
              text: (o.text || '').replace(/\s+/g, ' ').trim(),
              value: (o.value || '').trim(),
              disabled: o.disabled,
            }))
            .filter((o) => !o.disabled)
        })
        .catch(() => [] as Array<{ index: number; text: string; value: string }>)

      const matchRes = matchOptionTiered(nativeOptions, opt)
      if (matchRes.kind === 'ambiguous') {
        const candList = matchRes.matches
          .slice(0, 8)
          .map((m) => `"${m.text}"`)
          .join(', ')
        return {
          stale: false,
          error: `Ambiguous option "${opt}" in "${label}" — multiple matches: [${candList}]. Pick an exact option.`,
          summary: `Ambiguous option "${opt}" in "${label}"`,
        }
      }
      if (matchRes.kind === 'match') {
        const targetOpt = matchRes.item
        selectedText = targetOpt.text || opt
        await emitPointerFeedback(
          page,
          nativeSelectProbe.isDirect ? nativeSelectLoc : loc,
          'select',
          pointerLabel,
          actOpts?.onPointer,
          actOpts?.onFrame
        )

        const readNativeSelection = async () =>
          nativeSelectLoc
            .evaluate((el) => {
              const sel = el as HTMLSelectElement
              const curOpt = sel.options?.[sel.selectedIndex]
              return {
                index: sel.selectedIndex,
                value: (sel.value || '').trim(),
                text: (curOpt?.text || '').replace(/\s+/g, ' ').trim(),
              }
            })
            .catch(() => ({ index: -1, value: '', text: '' }))

        const matchesTargetSelection = (cur: { index: number; value: string; text: string }) =>
          cur.index === targetOpt.index ||
          (Boolean(targetOpt.value) && normOptStr(cur.value) === normOptStr(targetOpt.value)) ||
          (Boolean(targetOpt.text) && normOptStr(cur.text) === normOptStr(targetOpt.text))

        let sawOcclusionErr = false
        let attemptOk = false
        try {
          await nativeSelectLoc.selectOption({ index: targetOpt.index }, { timeout: 4000 })
          attemptOk = true
        } catch (firstErr: any) {
          const errMsg = String(firstErr?.message || firstErr)
          if (/intercepts pointer events|not visible|timeout|obscured|actionability/i.test(errMsg)) {
            sawOcclusionErr = true
          }
          try {
            await nativeSelectLoc.selectOption(
              { index: targetOpt.index },
              { force: true, timeout: 4000 }
            )
            attemptOk = true
          } catch (forceErr: any) {
            const forceMsg = String(forceErr?.message || forceErr)
            if (/intercepts pointer events|not visible|timeout|obscured/i.test(forceMsg)) {
              sawOcclusionErr = true
            }
            attemptOk = false
          }
        }

        await page.waitForTimeout(100).catch(() => { })
        let postSel = await readNativeSelection()

        // Fallback for custom-styled/React/jQuery selects when native selectOption didn't stick
        if (!attemptOk || !matchesTargetSelection(postSel)) {
          await nativeSelectLoc
            .evaluate((el, idx) => {
              const sel = el as HTMLSelectElement
              if (!sel || !sel.options || idx < 0 || idx >= sel.options.length) return false
              const targetVal = sel.options[idx].value
              const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
              if (setter) setter.call(sel, targetVal)
              else sel.value = targetVal
              sel.selectedIndex = idx
              sel.dispatchEvent(new Event('input', { bubbles: true }))
              sel.dispatchEvent(new Event('change', { bubbles: true }))
              try {
                const jq = (window as any).jQuery || (window as any).$
                if (jq && typeof jq === 'function') {
                  jq(sel).trigger('change')
                }
              } catch {
                // ignore non-jQuery pages
              }
              return true
            }, targetOpt.index)
            .catch(() => false)
          await page.waitForTimeout(120).catch(() => { })
          postSel = await readNativeSelection()
        }

        if (matchesTargetSelection(postSel)) {
          selected = true
          selectedText = postSel.text || targetOpt.text || opt
        } else {
          selectFailure = {
            error: sawOcclusionErr
              ? `Could not select "${targetOpt.text}" in "${label}" (element occluded; selection remained "${postSel.text || postSel.value || '(unchanged)'}")`
              : `Selected "${targetOpt.text}" in "${label}" but selection remained "${postSel.text || postSel.value || '(unchanged)'}"`,
            summary: `Selection "${targetOpt.text}" did not stick in "${label}"`,
          }
        }
      }
    } else {
      const readComboboxDisplay = async () =>
        loc
          .evaluate((el) => {
            const target =
              (el.matches('input, textarea')
                ? el
                : el.closest('[role="combobox"]') || el) as HTMLElement
            if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
              return (target.value || '').replace(/\s+/g, ' ').trim()
            }
            const innerInput = target.querySelector('input, textarea') as HTMLInputElement | null
            if (innerInput && innerInput.value) {
              return innerInput.value.replace(/\s+/g, ' ').trim()
            }
            return (target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim()
          })
          .catch(() => '')

      const collectVisiblePopupOptions = async () =>
        loc
          .evaluate((triggerEl) => {
            for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
              prev.removeAttribute('data-agent-opt-idx')
            }
            const isVis = (n: Element | null): n is HTMLElement => {
              if (!n) return false
              const s = window.getComputedStyle(n)
              if (
                s.display === 'none' ||
                s.visibility === 'hidden' ||
                parseFloat(s.opacity || '1') <= 0.05
              ) {
                return false
              }
              const r = n.getBoundingClientRect()
              return r.width > 1 && r.height > 1
            }
            const active = document.activeElement
            const combo = triggerEl.closest('[role="combobox"]') || triggerEl
            const refIds = new Set<string>()
            for (const node of [triggerEl, combo, active]) {
              if (!node) continue
              for (const attr of ['aria-controls', 'aria-owns']) {
                const raw = node.getAttribute(attr) || ''
                for (const part of raw.split(/\s+/)) {
                  if (part.trim()) refIds.add(part.trim())
                }
              }
            }
            const scopedContainers: Element[] = []
            for (const id of refIds) {
              const found = document.getElementById(id)
              if (found && isVis(found)) scopedContainers.push(found)
            }
            if (scopedContainers.length === 0) {
              const fallbackPopupSel =
                '[role="listbox"], [role="menu"], .select2-results__options, .ant-select-dropdown:not(.ant-select-dropdown-hidden), [data-radix-popper-content-wrapper], .MuiPopover-root, .MuiAutocomplete-popper, [cmdk-list]'
              for (const pop of Array.from(document.querySelectorAll(fallbackPopupSel))) {
                if (isVis(pop)) scopedContainers.push(pop)
              }
            }

            const optItemSel =
              '[role="option"], [role="menuitem"], .select2-results__option, .ant-select-item-option, [data-radix-collection-item], .MuiMenuItem-root, li[data-value], [cmdk-item], [data-option-index], .rc-virtual-list-holder [role="option"]'
            const candidateSet = new Set<Element>()
            if (scopedContainers.length > 0) {
              for (const root of scopedContainers) {
                const items = Array.from(root.querySelectorAll(optItemSel))
                if (items.length > 0) {
                  for (const it of items) candidateSet.add(it)
                } else if (root.getAttribute('role') === 'listbox') {
                  for (const child of Array.from(root.children)) candidateSet.add(child)
                }
              }
            }
            if (candidateSet.size === 0) {
              for (const it of Array.from(document.querySelectorAll(optItemSel))) {
                candidateSet.add(it)
              }
            }

            const results: Array<{ idx: number; text: string; value?: string }> = []
            let idx = 0
            for (const node of candidateSet) {
              if (!isVis(node)) continue
              if (
                node.getAttribute('aria-disabled') === 'true' ||
                (node as HTMLButtonElement).disabled
              ) {
                continue
              }
              const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()
              if (!text) continue
              const curIdx = idx++
              node.setAttribute('data-agent-opt-idx', String(curIdx))
              const val = node.getAttribute('data-value') || undefined
              results.push({ idx: curIdx, text, ...(val ? { value: val } : {}) })
            }
            return results
          })
          .catch(() => [] as Array<{ idx: number; text: string; value?: string }>)

      const preDisplayVal = await readComboboxDisplay()
      await emitPointerFeedback(page, loc, 'select', pointerLabel, actOpts?.onPointer, actOpts?.onFrame)
      await loc.click({ timeout: 4000 }).catch(() => { })
      await page.waitForTimeout(250)

      const focusedIsInput = await page
        .evaluate(() => {
          const a = document.activeElement
          return Boolean(a && (a.tagName === 'INPUT' || a.getAttribute('role') === 'combobox'))
        })
        .catch(() => false)

      let popupOptions = await collectVisiblePopupOptions()
      let matchRes = matchOptionTiered(popupOptions, opt)

      if (matchRes.kind === 'none' && focusedIsInput) {
        await page.keyboard.type(opt, { delay: 25 }).catch(() => { })
        const pollDeadline = Date.now() + 1500
        while (Date.now() < pollDeadline) {
          await page.waitForTimeout(150).catch(() => { })
          popupOptions = await collectVisiblePopupOptions()
          matchRes = matchOptionTiered(popupOptions, opt)
          if (matchRes.kind !== 'none') break
        }
      }

      if (matchRes.kind === 'ambiguous') {
        await page
          .evaluate(() => {
            for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
              prev.removeAttribute('data-agent-opt-idx')
            }
          })
          .catch(() => { })
        await page.keyboard.press('Escape').catch(() => { })
        const candList = matchRes.matches
          .slice(0, 8)
          .map((m) => `"${m.text}"`)
          .join(', ')
        return {
          stale: false,
          error: `Ambiguous option "${opt}" in "${label}" — multiple matches: [${candList}]. Pick an exact option.`,
          summary: `Ambiguous option "${opt}" in "${label}"`,
        }
      }

      if (matchRes.kind === 'match') {
        const targetOpt = matchRes.item
        selectedText = targetOpt.text
        const optLoc = page.locator(`[data-agent-opt-idx="${targetOpt.idx}"]`).first()
        if ((await optLoc.count().catch(() => 0)) > 0) {
          await optLoc.click({ timeout: 4000 })
          await page.waitForTimeout(180).catch(() => { })
          const postDisplayVal = await readComboboxDisplay()
          const optionSelectedAttr = await page
            .evaluate((idx) => {
              const node = document.querySelector(`[data-agent-opt-idx="${idx}"]`)
              const ariaSel = node?.getAttribute('aria-selected') === 'true'
              for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
                prev.removeAttribute('data-agent-opt-idx')
              }
              return ariaSel
            }, targetOpt.idx)
            .catch(() => false)

          const changedDisplay =
            normOptStr(postDisplayVal) !== normOptStr(preDisplayVal) ||
            normOptStr(postDisplayVal) === normOptStr(targetOpt.text) ||
            normOptStr(postDisplayVal).includes(normOptStr(targetOpt.text))
          if (!changedDisplay && !optionSelectedAttr) {
            selectFailure = {
              error: `Clicked option "${targetOpt.text}" in "${label}" but displayed value did not change (remained "${postDisplayVal || '(empty)'}")`,
              summary: `Selection "${targetOpt.text}" did not stick in "${label}"`,
            }
          } else {
            selected = true
          }
        }
      }

      await page
        .evaluate(() => {
          for (const prev of Array.from(document.querySelectorAll('[data-agent-opt-idx]'))) {
            prev.removeAttribute('data-agent-opt-idx')
          }
        })
        .catch(() => { })

      if (!selected && !selectFailure && popupOptions.length > 0) {
        const avail = popupOptions
          .slice(0, 20)
          .map((o) => o.text)
          .join(', ')
        selectFailure = {
          error: `Option "${opt}" not found in "${label}". Available options: [${avail}]. Pick an EXACT option from this list.`,
          summary: `Could not select "${opt}" in "${label}"`,
        }
      }
    }

    if (selectFailure) {
      return {
        stale: false,
        error: selectFailure.error,
        summary: selectFailure.summary,
      }
    }

    if (!selected) {
      const availableOpts = isNativeSelect
        ? await nativeSelectLoc
          .evaluate((el, query) => {
            const sel = el as HTMLSelectElement
            const q = String(query || '').trim().toLowerCase()
            const all = Array.from(sel.options || [])
              .map((o) => (o.text || o.value || '').replace(/\s+/g, ' ').trim())
              .filter((t) => t && !/^(select|choose|--)/i.test(t))
            const prefix = q.slice(0, 2)
            const matching = prefix ? all.filter((t) => t.toLowerCase().startsWith(prefix)) : []
            const merged = Array.from(new Set([...matching, ...all]))
            return merged.slice(0, 20)
          }, opt)
          .catch(() => [] as string[])
        : []
      const availHint = availableOpts.length
        ? `. Available options: [${availableOpts.join(', ')}]. Pick an EXACT option from this list.`
        : ''
      return {
        stale: false,
        error: `Option "${opt}" not found in "${label}"${availHint}`,
        summary: `Could not select "${opt}" in "${label}"`,
      }
    }
    const revealedNewFields = await waitForCascadingOrProgressiveChange(page, preSnap, 1800)
    return {
      stale: false,
      locator: captured,
      framePath: elInfo?.framePath,
      alreadySettled: true,
      ...(revealedNewFields ? { revealedNewFields: true } : {}),
      summary: `Selected "${selectedText}" in "${label}"`,
    }
  } finally {
    if (nativeSelectProbe.token) {
      await nativeSelectLoc
        .evaluate((el) => el.removeAttribute('data-agent-select-target'))
        .catch(() => { })
    }
  }
}

// --- Fill Execution ---

/** Dispatches bubbling input, keyup, change, optional jQuery, and blur events on a rich-text editor. */
async function dispatchRichTextEvents(loc: Locator): Promise<void> {
  await loc
    .evaluate((el) => {
      const h = el as HTMLElement
      h.dispatchEvent(new Event('input', { bubbles: true }))
      h.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }))
      h.dispatchEvent(new Event('change', { bubbles: true }))
      try {
        const win = h.ownerDocument?.defaultView as any
        const jq = win?.jQuery || win?.$
        if (jq && typeof jq === 'function') {
          jq(h).trigger('input').trigger('keyup').trigger('change')
        }
      } catch {
        // ignore non-jQuery pages
      }
      h.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
      h.blur()
    })
    .catch(() => { })
}

/** Verifies non-empty fill value stuck in DOM without leaking raw secret strings in error messages. */
async function verifyStandardInputReadback(
  loc: Locator,
  label: string,
  rawVal: string
): Promise<ActResult | null> {
  if (rawVal.trim().length === 0) return null
  const readbackVal = await loc
    .evaluate((el) => {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        return el.value || ''
      }
      return (el as HTMLElement).textContent || ''
    })
    .catch(() => '')
  if (readbackVal.length > 0) return null
  return {
    stale: false,
    error: `Fill on "${label}" did not stick (input value remained empty after fill)`,
    summary: `Fill "${label}" failed (value remained empty)`,
  }
}

/** Fills standard inputs, split OTP groups, rich-text editors, and readonly inputs while masking sensitive values. */
export async function executeFillAction({
  page,
  action,
  loc,
  elInfo,
  obs,
  vault,
  captured,
  label,
  pointerLabel,
  actOpts,
}: FillActionParams): Promise<ActResult> {
  let rawVal = action.valueRef ? vault.resolve(`{{${action.valueRef}}}`) : (action.value ?? '')
  // Final safety net: fit synthetic reg.password to paired password maxLength right before DOM fill
  if (
    action.valueRef &&
    /^secret:reg\.password$/i.test(action.valueRef) &&
    actOpts?.isSyntheticRegPassword
  ) {
    const effectiveMaxLen = await resolveEffectivePasswordMaxLength(obs, page)
    if (
      effectiveMaxLen !== null &&
      effectiveMaxLen >= MIN_SYNTHETIC_PASSWORD_LEN &&
      rawVal.length > effectiveMaxLen
    ) {
      const previousVal = rawVal
      const fitted = fitSyntheticPasswordToMaxLength(rawVal, effectiveMaxLen)
      vault.set('reg.password', fitted)
      rawVal = fitted
      await syncPairedPasswordInputsOnPage(page, previousVal, fitted)
    }
  }
  const inputMeta = await loc
    .evaluate((el) => ({
      readOnly: Boolean((el as HTMLInputElement).readOnly),
      inputType: ((el as HTMLInputElement).type || '').toLowerCase(),
      isContentEditable: Boolean(
        (el as HTMLElement).isContentEditable ||
          String(el.ownerDocument?.designMode || '').toLowerCase() === 'on'
      ),
    }))
    .catch(() => ({
      readOnly: false,
      inputType: '',
      isContentEditable: elInfo?.widget === 'richtext',
    }))

  await emitPointerFeedback(page, loc, 'fill', pointerLabel, actOpts?.onPointer, actOpts?.onFrame)

  // Dispatch split OTP boxes (4–8 single-char inputs) via React-safe prototype value setter
  if (elInfo?.widget === 'otp_group') {
    const otpChars = rawVal.trim().split('')
    const filledOtp = await loc
      .evaluate((firstEl, chars) => {
        const isVis = (n: Element) => {
          const s = window.getComputedStyle(n)
          const r = n.getBoundingClientRect()
          return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1
        }
        const isOtpBox = (n: Element) => {
          if (n.tagName.toLowerCase() !== 'input' || !isVis(n)) return false
          const t = (n.getAttribute('type') || 'text').toLowerCase()
          return ['text', 'tel', 'number', 'password', ''].includes(t) && n.getAttribute('maxlength') === '1'
        }
        const containers = [firstEl.parentElement, firstEl.parentElement?.parentElement].filter(
          (c): c is HTMLElement => Boolean(c && c !== document.body && c !== document.documentElement)
        )
        let boxes: HTMLInputElement[] = []
        for (const c of containers) {
          const allVisInputs = Array.from(c.querySelectorAll('input:not([type="hidden"])')).filter(isVis)
          const idxInCont = allVisInputs.indexOf(firstEl)
          if (idxInCont === -1) continue
          let start = idxInCont
          while (start > 0 && isOtpBox(allVisInputs[start - 1])) start--
          let end = idxInCont
          while (end + 1 < allVisInputs.length && isOtpBox(allVisInputs[end + 1])) end++
          const run = allVisInputs.slice(start, end + 1) as HTMLInputElement[]
          if (run.length >= 4 && run.length <= 8) {
            boxes = run
            break
          }
        }
        if (boxes.length === 0) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        for (let i = 0; i < boxes.length && i < chars.length; i++) {
          const box = boxes[i]
          box.click()
          box.focus()
          if (setter) setter.call(box, chars[i])
          else box.value = chars[i]
          box.dispatchEvent(new Event('input', { bubbles: true }))
          box.dispatchEvent(new Event('change', { bubbles: true }))
        }
        return true
      }, otpChars)
      .catch(() => false)
    if (filledOtp) {
      await page.waitForTimeout(150).catch(() => { })
      return {
        stale: false,
        locator: captured,
        framePath: elInfo?.framePath,
        summary: `Filled OTP "${label}" (${action.valueRef ? '[secret]' : `${rawVal.trim().length} digits`})`,
      }
    }
  }

  if (inputMeta.inputType === 'number' && !/^-?\d+(\.\d+)?$/.test(rawVal.trim())) {
    const digits = rawVal.replace(/[^0-9.-]/g, '')
    rawVal = /^-?\d+(\.\d+)?$/.test(digits) ? digits : '9901'
  }
  if (inputMeta.inputType === 'date') {
    rawVal = normalizeDateInput(rawVal)
  }

  let revealedNewFields = false
  const waitForBlurLoader = async () => {
    if (await hasVisibleLoader(page)) {
      const deadline = Date.now() + 6_000
      while (Date.now() < deadline && (await hasVisibleLoader(page))) {
        await page.waitForTimeout(250).catch(() => { })
      }
    }
  }
  // Rich-text editors ([contenteditable] and WYSIWYG iframe bodies) use real keyboard typing + readback verification
  if (inputMeta.isContentEditable || elInfo?.widget === 'richtext') {
    const readEditableText = async (): Promise<string> =>
      loc
        .evaluate((el) => {
          const h = el as HTMLElement
          return (h.innerText || h.textContent || '')
            .replace(/[\u200B\uFEFF]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
        })
        .catch(() => '')

    await loc.click({ timeout: 3500 }).catch(() => loc.click({ force: true, timeout: 2000 }).catch(() => { }))
    await loc.evaluate((el) => (el as HTMLElement).focus()).catch(() => { })
    await loc.press('Control+A').catch(() => page.keyboard.press('ControlOrMeta+A').catch(() => { }))
    await loc.press('Backspace').catch(() => page.keyboard.press('Backspace').catch(() => { }))
    if ((await readEditableText()).length > 0) {
      await loc
        .evaluate((el) => {
          const doc = el.ownerDocument
          const sel = doc?.getSelection?.()
          if (doc && sel) {
            const range = doc.createRange()
            range.selectNodeContents(el)
            sel.removeAllRanges()
            sel.addRange(range)
          }
        })
        .catch(() => { })
      await loc.press('Backspace').catch(() => page.keyboard.press('Backspace').catch(() => { }))
    }

    if (rawVal.length > 0) {
      if (rawVal.length <= 120) {
        await loc.pressSequentially(rawVal, { delay: 5 })
      } else {
        // Insert bulk via execCommand/innerText and type the trailing 4 chars so keystroke word counters stay fast.
        const bulk = rawVal.slice(0, -4)
        const tail = rawVal.slice(-4)
        await loc
          .evaluate((el, text) => {
            const h = el as HTMLElement
            const doc = h.ownerDocument
            h.focus()
            const sel = doc?.getSelection?.()
            if (doc && sel) {
              const range = doc.createRange()
              range.selectNodeContents(h)
              range.collapse(false)
              sel.removeAllRanges()
              sel.addRange(range)
            }
            let inserted = false
            try {
              inserted = Boolean(doc?.execCommand?.('insertText', false, text))
            } catch {
              inserted = false
            }
            const lenAfter = (h.innerText || h.textContent || '').replace(/[\u200B\uFEFF]/g, '').trim().length
            if (!inserted || lenAfter === 0) {
              h.innerText = text
            }
            if (doc && sel) {
              const endRange = doc.createRange()
              endRange.selectNodeContents(h)
              endRange.collapse(false)
              sel.removeAllRanges()
              sel.addRange(endRange)
            }
          }, bulk)
          .catch(() => { })
        await loc.pressSequentially(tail, { delay: 5 })
      }
    }
    await dispatchRichTextEvents(loc)

    const expectedTrimmed = rawVal.replace(/\s+/g, ' ').trim()
    let actualText = await readEditableText()
    if (expectedTrimmed.length > 0 && actualText.length === 0) {
      // Fallback once to direct text assignment + input/keyup/change/blur dispatch if typing didn't stick
      await loc
        .evaluate((el, text) => {
          const h = el as HTMLElement
          h.focus()
          h.innerText = text
        }, rawVal)
        .catch(() => { })
      await dispatchRichTextEvents(loc)
      actualText = await readEditableText()
      if (actualText.length === 0) {
        return {
          stale: false,
          error: `Rich-text fill on "${label}" did not stick (editor remained empty after fallback)`,
          summary: `Fill "${label}" failed (editor remained empty)`,
        }
      }
    }
    await waitForBlurLoader()
  } else if (inputMeta.readOnly) {
    await loc.evaluate((el, v) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      if (setter) setter.call(el, v)
      else (el as HTMLInputElement).value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }, rawVal)
    await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => { })
    const readbackErr = await verifyStandardInputReadback(loc, label, rawVal)
    if (readbackErr) return readbackErr
    await waitForBlurLoader()
  } else {
    const shouldCheckProgressiveReveal =
      obs.pageType === 'form_progressive' ||
      obs.forms.every((f) => !f.submitId) ||
      (obs.dialogs.length > 0 && obs.elements.filter((e) => e.role === 'textbox').length <= 3)
    const preVisCount = shouldCheckProgressiveReveal ? await countVisibleFormControls(page) : 0
    await loc.click({ timeout: 3000 }).catch(() => { })
    await loc.focus().catch(() => { })
    await loc.fill(rawVal, { timeout: 6000 })
    // Dispatch input/keyboard/change events so React, Vue, and custom validators detect the filled value
    await loc
      .evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
        el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      })
      .catch(() => { })
    if (shouldCheckProgressiveReveal) {
      await page.waitForTimeout(180)
      await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => { })
      const readbackErr = await verifyStandardInputReadback(loc, label, rawVal)
      if (readbackErr) return readbackErr
      await waitForBlurLoader()
      const postVisCount = await countVisibleFormControls(page)
      if (postVisCount > preVisCount) {
        revealedNewFields = true
        await waitForAnimationsSettled(page, 600)
      }
    } else {
      await loc.evaluate((el) => (el as HTMLElement).blur()).catch(() => { })
      const readbackErr = await verifyStandardInputReadback(loc, label, rawVal)
      if (readbackErr) return readbackErr
      await waitForBlurLoader()
    }
  }
  const isSensitiveField =
    Boolean(action.valueRef) ||
    action.valueRef === 'secret:otp.code' ||
    action.valueRef === 'secret:reg.password' ||
    elInfo?.widget === 'password' ||
    inputMeta.inputType === 'password'
  const displayVal = isSensitiveField
    ? '[secret]'
    : (() => {
      const scrubbed = vault.scrub(rawVal)
      return rawVal.length > 60
        ? `${scrubbed.slice(0, 60)}… [${rawVal.length} chars]`
        : scrubbed.slice(0, 60)
    })()
  return {
    stale: false,
    locator: captured,
    framePath: elInfo?.framePath,
    ...(revealedNewFields ? { revealedNewFields: true, alreadySettled: true } : {}),
    summary: `Filled "${label}" ("${displayVal}")`,
  }
}
