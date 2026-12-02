import crypto from 'node:crypto'
import type { Page } from 'playwright'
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
  fingerprint: string
  telemetry: TelemetrySnapshot
}

export async function observe(
  page: Page,
  telemetry: TelemetryCollector,
  vault?: SecretVault
): Promise<Observation> {
  await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
  await page.waitForSelector('body', { timeout: 5000 }).catch(() => {})
  const raw = await page.evaluate(() => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
    const isVis = (el: Element): boolean => {
      const s = window.getComputedStyle(el)
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false
      const r = el.getBoundingClientRect()
      return r.width > 1 && r.height > 1
    }

    const activeDialog = Array.from(
      document.querySelectorAll('[role="dialog"], dialog[open], .jconfirm.jconfirm-open, .modal.show, .modal.in')
    ).find(isVis) || null

    const rootForElements: Element | null = activeDialog || document.body || document.documentElement

    // Clear previous stamps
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
        const isPointerDiv =
          !matchesInteractive &&
          (el.tagName === 'DIV' || el.tagName === 'SPAN') &&
          style.cursor === 'pointer' &&
          el.children.length <= 2
        if (matchesInteractive || isPointerDiv) {
          seen.add(el)
          candidates.push(el)
        }
      }
    }
    collect(rootForElements)

    const elements: ObservedElement[] = []
    const sigCounts = new Map<string, number>()
    let idx = 1

    for (const el of candidates) {
      if (idx > 150) break
      const tag = el.tagName.toLowerCase()
      if (tag === 'input' && (el as HTMLInputElement).type === 'hidden') continue

      const rect = el.getBoundingClientRect()
      const cx = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2))
      const cy = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2))
      const topEl = document.elementFromPoint(cx, cy)
      const occluded = Boolean(topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el))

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
          : tag === 'input'
          ? 'textbox'
          : tag)

      const inp = el as HTMLInputElement
      const idAttr = el.id || ''
      const forLabel = idAttr ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`)?.textContent : ''
      const parentLabel = el.closest('label')?.textContent || ''
      const rawName =
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        forLabel ||
        parentLabel ||
        inp.placeholder ||
        (tag === 'input' && typeAttr === 'submit' ? inp.value : '') ||
        (tag === 'select' ? '' : el.textContent || '') ||
        inp.name ||
        idAttr
      const name = norm(rawName).slice(0, 80)

      const isNative = ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)
      const hasAriaOrTab = Boolean(roleAttr || el.hasAttribute('tabindex') || el.hasAttribute('onclick'))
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
              ? '****'
              : ''
            : inp.value.slice(0, 80)
          : undefined

      const options =
        tag === 'select'
          ? Array.from((el as HTMLSelectElement).options)
              .map((o) => norm(o.text || o.value).slice(0, 40))
              .filter((t) => t && !/^select(\s+here)?$/i.test(t))
              .slice(0, 8)
          : undefined

      elements.push({
        id: agentId,
        tag,
        role,
        name,
        state: {
          enabled: !(inp as any).disabled,
          ...(typeAttr === 'checkbox' || typeAttr === 'radio' ? { checked: inp.checked } : {}),
          ...(el.hasAttribute('aria-expanded') ? { expanded: el.getAttribute('aria-expanded') === 'true' } : {}),
          ...(el.hasAttribute('aria-selected') ? { selected: el.getAttribute('aria-selected') === 'true' } : {}),
          ...(val !== undefined ? { value: val } : {}),
        },
        inDialog: Boolean(activeDialog),
        occluded,
        nonSemantic,
        ...(options && options.length ? { options } : {}),
        sig: `${baseSig}|${occ}`,
      })
    }

    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .filter(isVis)
      .map((h) => norm(h.textContent || '').slice(0, 80))
      .filter(Boolean)
      .slice(0, 12)

    const alerts = Array.from(
      document.querySelectorAll(
        '[role="alert"], [role="status"], .alert, .toast, .swal2-html-container, .text-danger, .invalid-feedback, .help-block'
      )
    )
      .filter(isVis)
      .map((a) => norm(a.textContent || '').slice(0, 120))
      .filter(Boolean)
      .slice(0, 12)

    const forms = Array.from(document.querySelectorAll('form'))
      .filter(isVis)
      .slice(0, 5)
      .map((f, fIdx) => {
        const fields = Array.from(f.querySelectorAll('input, select, textarea'))
          .filter(isVis)
          .map((x) => (x as HTMLInputElement).name || x.id || (x as HTMLInputElement).placeholder || x.tagName.toLowerCase())
          .slice(0, 20)
        const sub = f.querySelector('button[type="submit"], input[type="submit"], button')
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
      ? [{ title: norm(activeDialog.querySelector('h1,h2,h3,h4,.modal-title,.jconfirm-title')?.textContent || 'Dialog').slice(0, 80) }]
      : []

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
    }
  })

  if (vault) {
    for (const el of raw.elements) {
      if (el.state.value) el.state.value = vault.scrub(el.state.value)
    }
  }

  const telemetrySnap = telemetry.drain()
  const fpSource = JSON.stringify({
    path: raw.pathname,
    dialogs: raw.dialogs.map((d) => d.title),
    headings: raw.headings.slice(0, 5),
    rowBucket: raw.tables.map((t) => (t.rowCount === 0 ? 0 : t.rowCount <= 5 ? 1 : 2)),
    els: raw.elements.slice(0, 40).map((e) => `${e.role}|${e.name}|${e.state.enabled}`),
  })
  const fingerprint = crypto.createHash('sha1').update(fpSource).digest('hex').slice(0, 12)

  return {
    ...raw,
    fingerprint,
    telemetry: telemetrySnap,
  }
}

export function serializeObservation(obs: Observation): string {
  const lines: string[] = [
    `URL ${obs.pathname} · "${obs.title}" · headings: ${obs.headings.join(' | ') || 'none'}`,
    `DIALOG ${obs.dialogs.length ? obs.dialogs.map((d) => d.title).join(', ') : 'none'} · ALERTS ${obs.alerts.join(' | ') || 'none'}`,
  ]
  for (const t of obs.tables) {
    lines.push(
      `TABLE ${t.id} "${t.name}" cols=[${t.columns.join(', ')}] rows=${t.rowCount}${
        t.sampleRows.length ? ` sample=[${t.sampleRows[0].join('|')}]` : ''
      }`
    )
  }
  for (const f of obs.forms) {
    lines.push(`FORM ${f.id} fields=[${f.fields.join(', ')}]${f.submitId ? ` submit=${f.submitId}` : ''}`)
  }
  for (const e of obs.elements) {
    const flags = [
      !e.state.enabled ? 'disabled' : '',
      e.occluded ? 'occluded' : '',
      e.nonSemantic ? 'nonSemantic' : '',
      e.state.checked !== undefined ? `checked=${e.state.checked}` : '',
      e.state.expanded !== undefined ? `expanded=${e.state.expanded}` : '',
      e.state.value !== undefined && e.state.value !== '' ? `value="${e.state.value}"` : '',
      e.options && e.options.length ? `opts=[${e.options.join(', ')}]` : '',
    ]
      .filter(Boolean)
      .join(' ')
    lines.push(`${e.id} ${e.role} "${e.name}"${flags ? ` ${flags}` : ''}`)
  }
  return lines.join('\n')
}

