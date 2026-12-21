// Compact prompt text serialization and button-priority helpers for structured Observations.
// Edit this file when changing how observed elements, forms, tables, or overlays are formatted for LLM prompts.
import type {
  ElementRegion,
  FormFieldManifestEntry,
  Observation,
  ObservedElement,
  ObservedFormSummary,
} from './types'

// --- Button Priority Patterns ---

/** Regex matching final forward-submission button labels prioritized over secondary edit or preview buttons. */
export const FORWARD_SUBMIT_BTN_RE =
  /^(?!.*\bpreview\b)(?:register(?:\s+now)?|submit(?:\s+(?:form|application|registration))?|confirm(?:\s+(?:registration|profile|submission|(?:&|and)\s+(?:register|submit|continue)))?|complete\s+registration|create\s+account)$/i

/** Regex matching secondary edit-profile buttons deprioritized on preview/review screens. */
export const EDIT_PROFILE_BTN_RE =
  /^(?:edit(?:\s+(?:profile|details|info|information))?)$/i

/** Regex matching core utility footer links pinned ahead of generic directory/category links. */
export const FOOTER_UTILITY_LINK_RE =
  /\b(contact|support|help|faq|feedback|about|privacy|terms|sitemap|career|sign\s*in|login|register)\b/i

/** Returns true if an `ObservedElement` represents a clickable button, link, menuitem, or submit control. */
export function isClickableObservedElement(e: ObservedElement): boolean {
  if (/\btype=(?:submit|image)\b/i.test(e.actionHint || '')) return true
  if (e.widget) return false
  const role = (e.role || '').toLowerCase()
  if (['button', 'submit', 'link', 'generic', 'menuitem', 'div', 'span'].includes(role)) {
    return true
  }
  const tag = (e.tag || '').toLowerCase()
  return tag === 'button' || tag === 'a'
}

/** Resolves a form's manifest entries, applying confirmed-upload overrides for file inputs. */
function resolveFormManifestEntries(
  form: ObservedFormSummary,
  fileElIds: Set<string> | null
): FormFieldManifestEntry[] {
  if (!form.manifest || form.manifest.length === 0) return []
  if (!fileElIds || fileElIds.size === 0) return form.manifest
  return form.manifest.map((entry) =>
    fileElIds.has(entry.agentId) ? { ...entry, filled: true } : entry
  )
}

// --- Element Line Formatting ---

/** Formats a single `ObservedElement` into a compact, escaped prompt line for `serializeObservation`. */
function formatElementLine(e: ObservedElement, lockedClickIds?: Set<string>): string {
  const esc = (s: string) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const otpMatch = e.actionHint?.match(/\botpLen=(\d+)/)
  const valTrim = (e.state.value || '').trim()
  const showSelectOpts =
    e.widget !== 'native_select' || !valTrim || /^(select|choose|--)/i.test(valTrim)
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
    e.constraints?.minLength !== undefined ? `minLen=${e.constraints.minLength}` : '',
    e.constraints?.maxLength !== undefined ? `maxLen=${e.constraints.maxLength}` : '',
    e.constraints?.min ? `min=${esc(e.constraints.min)}` : '',
    e.constraints?.max ? `max=${esc(e.constraints.max)}` : '',
    e.constraints?.pattern ? `pattern="${esc(e.constraints.pattern)}"` : '',
    e.constraints?.accept ? `accept="${esc(e.constraints.accept)}"` : '',
    e.constraints?.validationMessage ? `INVALID="${esc(e.constraints.validationMessage)}"` : '',
    e.rowContext ? `row="${esc(e.rowContext)}"` : '',
    e.iconName ? `icon=${e.iconName}` : '',
    e.role === 'link' && e.hrefPath ? `href="${esc(e.hrefPath)}"` : '',
    e.actionHint?.includes('uploaded=true') ? 'uploaded' : '',
    otpMatch ? `otpLen=${otpMatch[1]}` : '',
    e.optionsCount !== undefined ? `optsCount=${e.optionsCount}` : '',
    showSelectOpts && e.options && e.options.length
      ? `opts=[${e.options.map(esc).join(', ')}]${e.optionsCount && e.optionsCount > e.options.length ? ` (+${e.optionsCount - e.options.length} more)` : ''}`
      : '',
    e.framePath && e.framePath.length ? `frame=${e.framePath.join('>')}` : '',
    lockedClickIds?.has(e.id) ? '[ALREADY_TRIED_SKIP]' : '',
  ]
    .filter(Boolean)
    .join(' ')
  return `  ${e.id} ${e.role} "${esc(e.name)}"${flags ? ` ${flags}` : ''}`
}

// --- Observation Prompt Serialization ---

/** Serializes a structured `Observation` into compact, region-grouped text for LLM prompts. */
export function serializeObservation(
  obs: Observation,
  opts?: {
    uploadedDone?: boolean
    confirmedUploadSigs?: Set<string>
    lockedClickIds?: Set<string>
  }
): string {
  // Exclude already-confirmed upload triggers from FORM_STATUS missing_required/empty_fields lists
  const fileElIds =
    opts?.confirmedUploadSigs && opts.confirmedUploadSigs.size > 0
      ? new Set(
        obs.elements
          .filter(
            (e) =>
              (e.role === 'file' || e.widget === 'file_trigger') &&
              (opts.confirmedUploadSigs!.has(e.sig.toLowerCase()) ||
                opts.confirmedUploadSigs!.has((e.name || '').toLowerCase()))
          )
          .map((e) => e.id)
      )
      : opts?.uploadedDone
        ? new Set(
          obs.elements
            .filter((e) => e.role === 'file' || e.widget === 'file_trigger')
            .map((e) => e.id)
        )
        : null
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

  const pageTextCombined = [obs.bodyTextSample || '', ...obs.alerts]
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' | ')
    .slice(0, 600)

  const lines: string[] = [
    metaBits,
    `HEADINGS: ${obs.headings.map(esc).join(' | ') || 'none'}${obs.breadcrumbs.length ? ` · BREADCRUMBS: ${obs.breadcrumbs.map(esc).join(' > ')}` : ''}`,
    ...(obs.mainContent?.isEmpty
      ? [
          '[MAIN_CONTENT_WARNING] Main content area appears blank/empty (heading only or empty container — sidebar/header widgets do NOT count as loaded page content).',
        ]
      : []),
    ...(pageTextCombined ? [`PAGE_TEXT: ${esc(pageTextCombined)}`] : []),
    ...(obs.sectionSummaries?.length && obs.dialogs.length === 0
      ? [
        'PAGE_SECTIONS:',
        ...obs.sectionSummaries.slice(0, 6).map((s) => `  - [${esc(s.heading)}]: ${esc(s.snippet)}`),
      ]
      : []),
    ...(obs.challenge?.detected
      ? [`CHALLENGE: [${obs.challenge.kind}] ${esc(obs.challenge.detail)}`]
      : []),
    ...(obs.pageType === 'form_progressive'
      ? [
        'PROGRESSIVE_GATE: Submit button is not visible yet. Fields reveal step-by-step as you click/fill/select the currently visible controls. Fill the visible empty input(s) first — do NOT run standardChecks or scroll to page footer forms until the Submit button appears.',
      ]
      : []),
    ...(obs.scroll
      ? [
        `SCROLL y=${obs.scroll.scrollY}/${obs.scroll.maxScrollY} (${obs.scroll.pct}%)${obs.scroll.atBottom ? ' [at_bottom]' : ''
        }${obs.scroll.footerInView ? ' [footer_in_view]' : obs.scroll.hasFooter ? ' [footer_below]' : ''}`,
      ]
      : []),
    `OVERLAY: ${obs.dialogs.length
      ? obs.dialogs
        .map((d) => {
          const bits = [
            d.body ? `body="${esc(d.body.slice(0, 180))}"` : '',
            d.confirmId ? `confirm=${d.confirmId}${d.confirmLabel ? ` "${esc(d.confirmLabel)}"` : ''}` : '',
            d.closeId ? `close=${d.closeId}` : '',
          ].filter(Boolean)
          return `"${esc(d.title)}"${bits.length ? ` (${bits.join(', ')})` : ''}`
        })
        .join(', ')
      : 'none'
    }${obs.hasFloatingPopup ? ' · OPEN_POPUP=yes' : ''} · ALERTS: ${obs.alerts.map(esc).join(' | ') || 'none'}`,
    ...(obs.errors?.length ? [`FORM_ERRORS: ${obs.errors.map(esc).join(' | ')}`] : []),
    ...(obs.capturedFeedback?.length
      ? [
          `CAPTURED_UI_FEEDBACK: ${obs.capturedFeedback
            .slice(0, 4)
            .map((ev) => `[${ev.tone}] "${esc(ev.text)}"`)
            .join(' | ')}`,
        ]
      : []),
  ]

  if (obs.crossOriginFrames.length) {
    lines.push(`CROSS_ORIGIN_FRAMES [${obs.crossOriginFrames.join(', ')}]`)
  }
  for (const t of obs.tables) {
    lines.push(
      `TABLE ${t.id} "${esc(t.name)}" cols=[${t.columns.map(esc).join(', ')}] rows=${t.rowCount}${t.sampleRows.length ? ` sample=[${t.sampleRows[0].map(esc).join('|')}]` : ''
      }`
    )
  }
  for (const f of obs.forms) {
    if (f.missingRequired.length > 0 || f.nextBtn || f.invalidFields?.length || f.passwordMismatch) {
      const filteredMissing = fileElIds
        ? f.missingRequired.filter((m) => !fileElIds.has(m.id))
        : f.missingRequired
      const filteredEmpty = fileElIds
        ? (f.emptyFields || []).filter((m) => !fileElIds.has(m.id))
        : f.emptyFields || []
      const btnPart = f.nextBtn
        ? `next_btn=${f.nextBtn.id} "${esc(f.nextBtn.name)}" [${f.nextBtn.enabled ? 'ENABLED' : 'DISABLED'}]`
        : 'next_btn=none'
      const missPart = filteredMissing.length
        ? `missing_required=[${filteredMissing.map((m) => `${m.id} "${esc(m.name)}"`).join(', ')}]`
        : 'missing_required=[]'
      const emptyPart =
        f.nextBtn && !f.nextBtn.enabled && filteredEmpty.length
          ? ` | empty_fields=[${filteredEmpty.map((m) => `${m.id} "${esc(m.name)}"`).join(', ')}]`
          : ''
      const invalidPart = f.invalidFields?.length
        ? ` | invalid_fields=[${f.invalidFields.map((x) => `${x.id} "${esc(x.name)}": "${esc(x.reason)}"`).join(', ')}]`
        : ''
      const pwdPart = f.passwordMismatch
        ? ' | PASSWORD_MISMATCH=true (re-fill Password & Confirm Password in the SAME turn with the exact same value)'
        : ''
      lines.push(`FORM_STATUS ${f.id}: ${btnPart} | ${missPart}${emptyPart}${invalidPart}${pwdPart}`)
    }
    const manifestEntries = resolveFormManifestEntries(f, fileElIds)
    if (manifestEntries.length > 0) {
      lines.push(`FORM_MANIFEST ${esc(f.id)} (${manifestEntries.length} fields):`)
      for (const m of manifestEntries) {
        lines.push(
          `  ${m.agentId} "${esc(m.label)}" type=${m.type} required=${m.required} filled=${m.filled} inViewport=${m.inViewport}`
        )
      }
      const unfilledReq = manifestEntries.filter((m) => m.required && !m.filled && m.type !== 'file')
      if (unfilledReq.some((m) => !m.inViewport)) {
        const cleanLbl = (raw: string) => esc(raw.replace(/\s*\*+\s*$/, '').trim() || raw)
        const summaryItems = unfilledReq.map(
          (m) => `${cleanLbl(m.label)} (${m.agentId})${!m.inViewport ? ' [below fold]' : ''}`
        )
        lines.push(`  Unfilled required (${unfilledReq.length}): ${summaryItems.join(', ')}`)
      }
    }
  }
  const hasDisabledNextBtn = obs.forms.some((f) => Boolean(f.nextBtn && !f.nextBtn.enabled))
  if (hasDisabledNextBtn && (obs.uncheckedCandidateCheckboxes?.length || obs.visibleValidationHints?.length)) {
    const hintBits: string[] = []
    if (obs.uncheckedCandidateCheckboxes?.length) {
      hintBits.push(
        `unchecked_candidates=[${obs.uncheckedCandidateCheckboxes.map((c) => `"${esc(c)}"`).join(', ')}]`
      )
    }
    if (obs.visibleValidationHints?.length) {
      hintBits.push(
        `validation_hints=[${obs.visibleValidationHints.map((h) => `"${esc(h)}"`).join(', ')}]`
      )
    }
    lines.push(`DISABLED_HINTS: ${hintBits.join(' | ')}`)
  }
  if (obs.emptySections && obs.emptySections.length > 0) {
    const gapText = obs.emptySections
      .map((g) =>
        g.triggerId
          ? `${esc(g.section)} (${g.triggerId} "${esc((g.triggerLabel || '').replace(/"/g, ''))}")`
          : `${esc(g.section)} (${esc(g.indicator)})`
      )
      .join(', ')
    lines.push(`EMPTY_SECTIONS: ${gapText}`)
  }

  const truncEntries = Object.entries(obs.truncatedRegions || {}).filter(
    ([, count]) => typeof count === 'number' && count > 0
  )
  if (truncEntries.length > 0) {
    lines.push(
      `TRUNCATED: ${truncEntries.map(([r, c]) => `${r} +${c}`).join(', ')} (use { "type": "listMore", "region": "main" | "sidebar" | "header" | "footer" } to view more controls)`
    )
  }

  const regionOrder: ElementRegion[] = [
    'popup',
    'modal',
    'overlay',
    'tabs',
    'main',
    'sidebar',
    'header',
    'footer',
  ]
  for (const reg of regionOrder) {
    let group = obs.elements.filter((e) => e.region === reg)
    if (!group.length) continue
    if (reg === 'main' || reg === 'modal') {
      // Hoist primary submit buttons above secondary "Edit" buttons on preview/review screens
      const isObsForwardBtn = (e: ObservedElement) =>
        !e.rowContext &&
        e.state.enabled &&
        isClickableObservedElement(e) &&
        FORWARD_SUBMIT_BTN_RE.test((e.name || '').trim())
      const isObsEditBtn = (e: ObservedElement) =>
        !e.rowContext &&
        isClickableObservedElement(e) &&
        EDIT_PROFILE_BTN_RE.test((e.name || '').trim())
      if (group.some(isObsForwardBtn)) {
        group = [
          ...group.filter(isObsForwardBtn),
          ...group.filter((e) => !isObsForwardBtn(e) && !isObsEditBtn(e)),
          ...group.filter(isObsEditBtn),
        ]
      }
    } else if (reg === 'footer') {
      // Pin core utility navigation links ahead of generic directory/category links
      const isUtilityFooterLink = (e: ObservedElement) =>
        FOOTER_UTILITY_LINK_RE.test(`${e.name || ''} ${e.hrefPath || ''}`)
      if (group.some(isUtilityFooterLink)) {
        group = [
          ...group.filter(isUtilityFooterLink),
          ...group.filter((e) => !isUtilityFooterLink(e)),
        ]
      }
    }
    lines.push(`[${reg.toUpperCase()}]`)
    for (const e of group) lines.push(formatElementLine(e, opts?.lockedClickIds))
  }

  return lines.join('\n')
}
