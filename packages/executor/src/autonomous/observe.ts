import crypto from 'node:crypto'
import type { Frame, Page } from 'playwright'
import type { SecretVault } from '../index'
import type { TelemetryCollector, TelemetrySnapshot } from './telemetry'

export interface ObservedElement {
  id: string
  tag: string
  role: string
  name: string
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
  framePath?: string[]
  actionHint?: string
  toggleCls?: string
  sig: string
}

export interface Observation {
  url: string
  pathname: string
  title: string
  headings: string[]
  dialogs: Array<{ title: string }>
  alerts: string[]
  forms: Array<{ id: string; fields: string[]; submitId?: string }>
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
      const isVis = (el: Element): boolean => {
        if (el.matches('select.select2-hidden-accessible')) return true
        const s = window.getComputedStyle(el)
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false
        const r = el.getBoundingClientRect()
        return r.width > 1 && r.height > 1
      }

      const isDialogVis = (el: Element): boolean => {
        if (!isVis(el)) return false
        const r = el.getBoundingClientRect()
        return r.width > 50 && r.height > 50
      }

      const activeDialog = withSummary
        ? Array.from(
            document.querySelectorAll(
              '[role="dialog"], dialog[open], .jconfirm.jconfirm-open, .modal.show, .modal.in, .modal'
            )
          ).find(isDialogVis) || null
        : null

      const rootForElements: Element | null =
        activeDialog || document.body || document.documentElement

      for (const prev of Array.from(document.querySelectorAll('[data-agent-id]'))) {
        prev.removeAttribute('data-agent-id')
      }

      const interactiveSelector =
        'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="combobox"], [role="listbox"], [role="checkbox"], [role="radio"], [role="menuitem"], [tabindex], [onclick], [data-toggle], [data-bs-toggle], summary'

      const seen = new Set<Element>()
      const candidates: Element[] = []
      const collect = (root: Element | ShadowRoot | null) => {
        if (!root) return
        for (const el of Array.from(root.querySelectorAll('*'))) {
          if (el.shadowRoot) collect(el.shadowRoot)
          if (seen.has(el)) continue
          if (!isVis(el)) continue
          const style = window.getComputedStyle(el)
          const matchesInteractive = el.matches(interactiveSelector)
          const hasVisibleNestedControl = Array.from(
            el.querySelectorAll('a, button, select, textarea, input:not([type="hidden"])')
          ).some(isVis)
          const isPointerDiv =
            !matchesInteractive &&
            (el.tagName === 'DIV' ||
              el.tagName === 'SPAN' ||
              el.tagName === 'LABEL') &&
            (style.cursor === 'pointer' ||
              (el.tagName === 'LABEL' &&
                (Boolean(el.getAttribute('for')) ||
                  Boolean(el.querySelector('input[type="checkbox"], input[type="radio"]'))))) &&
            el.children.length <= 3 &&
            !hasVisibleNestedControl
          if (matchesInteractive || isPointerDiv) {
            seen.add(el)
            candidates.push(el)
          }
        }
      }
      collect(rootForElements)

      const inViewCandidates: Element[] = []
      const offViewCandidates: Element[] = []
      for (const el of candidates) {
        const r = el.getBoundingClientRect()
        if (r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth) {
          inViewCandidates.push(el)
        } else {
          offViewCandidates.push(el)
        }
      }
      const orderedCandidates = [...inViewCandidates, ...offViewCandidates]

      const elements: ObservedElement[] = []
      const sigCounts = new Map<string, number>()
      let idx = initIdx

      for (const el of orderedCandidates) {
        if (elements.length >= 150) break
        const tag = el.tagName.toLowerCase()
        if (tag === 'input' && (el as HTMLInputElement).type === 'hidden') continue

        const rect = el.getBoundingClientRect()
        const inViewport =
          rect.bottom > 0 &&
          rect.top < window.innerHeight &&
          rect.right > 0 &&
          rect.left < window.innerWidth
        let occluded = false
        if (inViewport && !el.matches('select.select2-hidden-accessible')) {
          const cx = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2))
          const cy = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2))
          const topEl = document.elementFromPoint(cx, cy)
          occluded = Boolean(topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el))
        }

        const roleAttr = el.getAttribute('role') || ''
        const typeAttr = (el.getAttribute('type') || '').toLowerCase()
        const role =
          roleAttr ||
          (tag === 'a'
            ? 'link'
            : tag === 'button' || (tag === 'input' && typeAttr === 'submit')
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

        const inp = el as HTMLInputElement
        const idAttr = el.id || ''
        const forLabel = idAttr
          ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`)?.textContent
          : ''
        const parentLabel = el.closest('label')?.textContent || ''
        const siblingOrWrapperLabel =
          !forLabel && !parentLabel && tag === 'input' && (typeAttr === 'checkbox' || typeAttr === 'radio')
            ? (el.nextElementSibling?.tagName === 'LABEL' ? el.nextElementSibling.textContent : '') ||
              (el.parentElement &&
              el.parentElement.querySelectorAll('input, select, textarea').length === 1
                ? el.parentElement.querySelector('label')?.textContent || el.parentElement.textContent || ''
                : '')
            : ''
        const containerLabel =
          !forLabel && !parentLabel && (tag === 'input' || tag === 'textarea' || tag === 'select')
            ? el
                .closest('.form-group, .field, .mb-3, .col, td, div')
                ?.querySelector('label, .form-label, .control-label')
                ?.textContent || ''
            : ''
        const safePlaceholder =
          inp.placeholder && !/^[•*·.\-\s]+$/.test(inp.placeholder.trim())
            ? inp.placeholder
            : ''
        const rawName =
          el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          forLabel ||
          parentLabel ||
          siblingOrWrapperLabel ||
          containerLabel ||
          safePlaceholder ||
          (tag === 'input' && typeAttr === 'submit' ? inp.value : '') ||
          (tag === 'select' ? '' : el.textContent || '') ||
          inp.name ||
          idAttr ||
          inp.placeholder ||
          ''
        const name = norm(rawName).slice(0, 80)

        const hasUploadedImg = Boolean(
          el.querySelector('img[src^="data:image"], img[src^="blob:"]') ||
            (tag === 'button' &&
              !norm(el.textContent || '') &&
              el.parentElement?.querySelector('img[src^="data:image"], img[src^="blob:"]'))
        )
        const hintParts = [
          hasUploadedImg ? 'uploaded=true' : '',
          idAttr ? `#${idAttr}` : '',
          typeof el.className === 'string' ? norm(el.className).slice(0, 50) : '',
          el.getAttribute('href') || '',
          el.getAttribute('data-action') || '',
          el.getAttribute('onclick') || '',
          el.querySelector('i, svg')?.getAttribute('class') || '',
        ]
          .filter(Boolean)
          .join(' ')
          .slice(0, 120)

        const isNative = ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)
        const hasAriaOrTab = Boolean(
          roleAttr || el.hasAttribute('tabindex') || el.hasAttribute('onclick')
        )
        const nonSemantic = !isNative && !hasAriaOrTab

        const agentId = `e${idx++}`
        el.setAttribute('data-agent-id', agentId)

        const baseSig = `${role}|${name}`
        const occ = (sigCounts.get(baseSig) || 0) + 1
        sigCounts.set(baseSig, occ)

        const isPwd = tag === 'input' && typeAttr === 'password'
        const val =
          tag === 'select'
            ? (el as HTMLSelectElement).options[(el as HTMLSelectElement).selectedIndex]?.text?.trim()
            : tag === 'input' || tag === 'textarea'
              ? isPwd
                ? inp.value
                  ? '[password filled]'
                  : ''
                : inp.value.slice(0, 260)
              : undefined

        const options =
          tag === 'select'
            ? Array.from((el as HTMLSelectElement).options)
                .map((o) => norm(o.text || o.value).slice(0, 40))
                .filter((t) => t && !/^select(\s+here)?$/i.test(t))
                .slice(0, 8)
            : undefined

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
          /(^|\s)(active|selected|checked|is-active|is-selected|is-checked|chosen|picked|btn-primary|bg-primary)(\s|$)/i.test(
            `${clsStr} ${parentClsStr}`
          ) ||
          el.getAttribute('data-selected') === 'true' ||
          el.getAttribute('data-checked') === 'true' ||
          el.getAttribute('data-active') === 'true'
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
          : tag === 'label' && !linkedInput && hasActiveClass
            ? true
            : undefined
        const toggleCls =
          tag === 'label' ||
          ['checkbox', 'radio', 'option', 'tab'].includes(role) ||
          el.hasAttribute('aria-pressed') ||
          el.hasAttribute('aria-checked')
            ? [
                clsStr,
                parentClsStr,
                el.getAttribute('aria-pressed') || '',
                el.getAttribute('aria-checked') || '',
                el.getAttribute('aria-selected') || '',
                el.getAttribute('data-state') || '',
                el.getAttribute('data-selected') || '',
              ]
                .filter(Boolean)
                .join('|')
            : undefined

        elements.push({
          id: agentId,
          tag,
          role,
          name,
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
          inDialog: Boolean(activeDialog),
          occluded,
          nonSemantic,
          ...(options && options.length ? { options } : {}),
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
          pathname: window.location.pathname,
          title: document.title,
          headings: [] as string[],
          dialogs: [] as Array<{ title: string }>,
          alerts: [] as string[],
          forms: [] as Array<{ id: string; fields: string[]; submitId?: string }>,
          tables: [] as Array<{
            id: string
            name: string
            columns: string[]
            rowCount: number
            sampleRows: string[][]
          }>,
          brokenImages: [] as Array<{ src: string; alt: string }>,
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
          '[role="alert"], [role="status"], .alert, .toast, .toast-message, .swal2-html-container, .text-danger, .invalid-feedback, .help-block, label.error, .error-message, .form-error, [class*="error"], [class*="danger"]'
        )
      )) {
        if (!isVis(node) || node.children.length > 2) continue
        const txt = norm(node.textContent || '')
        if (txt.length >= 3 && txt.length <= 140) alertSet.add(txt)
        if (alertSet.size >= 12) break
      }
      const alerts = Array.from(alertSet)

      const forms = Array.from(document.querySelectorAll('form'))
        .filter(isVis)
        .slice(0, 5)
        .map((f, fIdx) => {
          const fields = Array.from(f.querySelectorAll('input, select, textarea'))
            .filter(isVis)
            .map(
              (x) =>
                (x as HTMLInputElement).name ||
                x.id ||
                (x as HTMLInputElement).placeholder ||
                x.tagName.toLowerCase()
            )
            .slice(0, 20)
          const sub =
            f.querySelector('button[type="submit"], input[type="submit"]') || f.querySelector('button')
          return {
            id: f.id || `form-${fIdx + 1}`,
            fields,
            submitId: sub?.getAttribute('data-agent-id') || undefined,
          }
        })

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

      const dialogs = activeDialog
        ? [
            {
              title: norm(
                activeDialog.querySelector('h1,h2,h3,h4,.modal-title,.jconfirm-title')?.textContent ||
                  'Dialog'
              ).slice(0, 80),
            },
          ]
        : []

      const formState = Array.from(document.querySelectorAll('input, select, textarea'))
        .filter((x) => {
          const t = ((x as HTMLInputElement).type || '').toLowerCase()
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
                : f.value
                  ? '1'
                  : '0'
          return `${f.name || f.id}:${filled}${f.getAttribute('aria-invalid') === 'true' ? '!' : ''}`
        })

      const pagerEl = document.querySelector('.pagination, [aria-label*="pagination" i], .dataTables_paginate')
      const pager = pagerEl ? norm(pagerEl.textContent || '').slice(0, 80) : ''
      const hasCanvasOrSvgChart = Boolean(
        document.querySelector('canvas, svg[class*="chart" i], [data-chart]')
      )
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

      return {
        url: window.location.href,
        pathname: window.location.pathname,
        title: document.title,
        headings,
        dialogs,
        alerts,
        forms,
        tables,
        brokenImages,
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
    dialogs: mainRaw.dialogs.map((d) => d.title),
    headings: mainRaw.headings.slice(0, 5),
    tables: mainRaw.tables.map((t) => [t.rowCount, h(JSON.stringify(t.sampleRows))]),
    pager: mainRaw.pager,
    scrollBucket: Math.floor((mainRaw.scroll?.scrollY || 0) / 400),
    form: h(mainRaw.formState.join(',')),
    alerts: h(mergedAlerts.join('~')),
    els: allElements
      .map(
        (e) =>
          `${e.role}|${e.name}|${e.state.enabled}|${e.state.checked ?? ''}|${e.state.expanded ?? ''}|${e.state.selected ?? ''}|${e.role === 'combobox' || e.role === 'textbox' ? (e.state.value ?? '') : ''}|${e.toggleCls ?? ''}`
      )
      .join(';'),
  })
  const fingerprint = crypto.createHash('sha1').update(fpSource).digest('hex').slice(0, 12)

  return {
    url: mainRaw.url,
    pathname: mainRaw.pathname,
    title: mainRaw.title,
    headings: mainRaw.headings,
    dialogs: mainRaw.dialogs,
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
    !e.state.enabled ? 'disabled' : '',
    e.occluded ? 'occluded' : '',
    e.nonSemantic ? 'nonSemantic' : '',
    e.state.checked !== undefined ? `checked=${e.state.checked}` : '',
    e.state.expanded !== undefined ? `expanded=${e.state.expanded}` : '',
    e.state.selected !== undefined ? `selected=${e.state.selected}` : '',
    e.state.value !== undefined && e.state.value !== ''
      ? `value="${esc(e.state.value)}"${e.state.value.length > 60 ? ` len=${e.state.value.length}` : ''}`
      : '',
    e.actionHint?.includes('uploaded=true') ? 'uploaded' : '',
    e.options && e.options.length ? `opts=[${e.options.map(esc).join(', ')}]` : '',
    !e.name && e.actionHint ? `hint="${esc(e.actionHint)}"` : '',
    e.framePath && e.framePath.length ? `frame=${e.framePath.join('>')}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return `${e.id} ${e.role} "${esc(e.name)}"${flags ? ` ${flags}` : ''}`
}

export function serializeObservation(obs: Observation): string {
  const esc = (s: string) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const lines: string[] = [
    `URL ${esc(obs.pathname)} · "${esc(obs.title)}" · headings: ${obs.headings.map(esc).join(' | ') || 'none'}`,
    ...(obs.scroll
      ? [
          `SCROLL y=${obs.scroll.scrollY}/${obs.scroll.maxScrollY} (${obs.scroll.pct}%)${
            obs.scroll.atBottom ? ' [at_bottom]' : ''
          }${obs.scroll.footerInView ? ' [footer_in_view]' : obs.scroll.hasFooter ? ' [footer_below]' : ''}`,
        ]
      : []),
    `DIALOG ${obs.dialogs.length ? obs.dialogs.map((d) => esc(d.title)).join(', ') : 'none'} · ALERTS ${obs.alerts.map(esc).join(' | ') || 'none'}`,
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
    lines.push(`FORM ${f.id} fields=[${f.fields.join(', ')}]${f.submitId ? ` submit=${f.submitId}` : ''}`)
  }
  for (const e of obs.elements) {
    lines.push(formatElementLine(e))
  }
  return lines.join('\n')
}

export function serializeObservationOrDiff(
  curr: Observation,
  _prev: Observation | null,
  _stepsSinceFull: number
): { text: string; isFull: boolean } {
  // decideStep() is stateless (single-turn), so always send the full element list
  // to prevent the LLM from hallucinating or mismatching eXX handles.
  return { text: serializeObservation(curr), isFull: true }
}

export function wantsVision(
  visionMode: 'off' | 'on_demand',
  providerHasVision: boolean,
  obs: Observation,
  lastVerdict?: 'met' | 'not_met' | 'unclear'
): boolean {
  if (visionMode !== 'on_demand' || !providerHasVision) return false
  const hasIconOnlyControls = obs.elements.some(
    (e) => !e.name.trim() && ['button', 'link'].includes(e.role)
  )
  const hasLayoutAnomaly = obs.elements.some((e) => e.occluded)
  return hasIconOnlyControls || obs.hasCanvasOrSvgChart || hasLayoutAnomaly || lastVerdict === 'unclear'
}

export async function captureMaskedVisionJpeg(page: Page): Promise<string | undefined> {
  try {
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
  }
}

