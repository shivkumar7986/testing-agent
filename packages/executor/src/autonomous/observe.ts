// Live DOM/Shadow-DOM observation orchestrator and public entry point for the autonomous observer.
// Edit this file when changing cross-frame observation orchestration, animation settling, fingerprinting, or public exports.
import crypto from 'node:crypto'
import type { Page } from 'playwright'
import type { SecretVault } from '../index'
import type { TelemetryCollector } from './telemetry'
import {
  EXPLICIT_MODAL_SELECTOR,
  type ElementRegion,
  type FormFieldManifestEntry,
  type Observation,
  type ObservedElement,
} from './observe/types'
import { computeFramePath, observeFrameElements } from './observe/frameScan'

// --- Re-exports ---

export { EXPLICIT_MODAL_SELECTOR, FALLBACK_MODAL_SELECTOR } from './observe/types'
export type {
  ChallengeInfo,
  ElementRegion,
  ElementWidget,
  EmptySectionGap,
  FormFieldManifestEntry,
  LayoutIssue,
  MainContentSummary,
  Observation,
  ObservedElement,
  ObservedFormSummary,
  PageType,
} from './observe/types'
export {
  EDIT_PROFILE_BTN_RE,
  FORWARD_SUBMIT_BTN_RE,
  isClickableObservedElement,
  serializeObservation,
} from './observe/serialize'
export {
  captureMaskedVisionJpeg,
  captureViewportVisionJpeg,
  VISION_CAPTURE_TIMEOUT_MS,
  VISION_JPEG_QUALITY,
  wantsVision,
} from './observe/vision'

// --- Animation Settling ---

/** Waits for finite CSS animations/transitions and top modal bounds to stabilize before DOM scanning. */
export async function waitForAnimationsSettled(page: Page, maxMs = 1400): Promise<void> {
  await page
    .evaluate(
      ({ limitMs, modalSel }) => {
        return new Promise<void>((resolve) => {
          const deadline = Date.now() + limitMs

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

          const carouselTokenRe =
            /(?:^|[-_\s])(carousel|slider|swiper|slick|owl|splide|glide|flickity|marquee|ticker)(?:[-_\s]|$)/i
          const isInsideCarousel = (node: unknown): boolean => {
            if (!(node instanceof Element)) return false
            let cur: Element | null = node
            for (let hops = 0; hops < 10 && cur && cur !== document.body; hops++) {
              if (cur.tagName === 'MARQUEE') return true
              const roleDesc = (cur.getAttribute('aria-roledescription') || '').toLowerCase()
              if (roleDesc === 'carousel' || roleDesc === 'slide') return true
              const meta = `${cur.id || ''} ${typeof (cur as HTMLElement).className === 'string' ? (cur as HTMLElement).className : ''}`
              if (carouselTokenRe.test(meta)) return true
              cur = cur.parentElement
            }
            return false
          }

          const hasRunningFiniteAnimations = () => {
            if (typeof document.getAnimations !== 'function') return false
            return document.getAnimations().some((anim) => {
              if (anim.playState !== 'running') return false
              const target = (anim.effect as KeyframeEffect | null)?.target
              if (isInsideCarousel(target)) return false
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
      },
      { limitMs: maxMs, modalSel: EXPLICIT_MODAL_SELECTOR }
    )
    .catch(() => { })
}

// Returns true when an open modal looks freshly mounted or still loading async AJAX body content.
function isModalBodyEmptyOrLoading(scan: Awaited<ReturnType<typeof observeFrameElements>>): boolean {
  if (scan.dialogs.length === 0) return false
  const nonCloseModalEls = scan.elements.filter(
    (e) =>
      e.region === 'modal' &&
      !/^(?:×|✕|x|close|cancel|dismiss)$/i.test((e.name || '').trim())
  )
  const dlgText = scan.dialogs.map((d) => `${d.title} ${d.body || ''}`).join(' ')
  if (/\b(?:loading|please\s+wait|fetching)\b/i.test(dlgText) && nonCloseModalEls.length <= 1) {
    return true
  }
  return nonCloseModalEls.length === 0
}

// --- Observation Orchestrator ---

/** Captures a complete `Observation` of the active page and its same-origin iframes, scrubbing secrets and draining telemetry. */
export async function observe(
  page: Page,
  telemetry: TelemetryCollector,
  vault?: SecretVault,
  opts?: { detectEmptySections?: boolean; skipSettle?: boolean; expandRegion?: 'main' | 'sidebar' | 'header' | 'footer' }
): Promise<Observation> {
  await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => { })
  await page.waitForSelector('body', { timeout: 5000 }).catch(() => { })
  if (!opts?.skipSettle) {
    await waitForAnimationsSettled(page, 1000)
  }

  const mainFrame = page.mainFrame()
  let mainOrigin = ''
  try {
    mainOrigin = new URL(page.url()).origin
  } catch {
    mainOrigin = ''
  }

  let mainRaw = await observeFrameElements(
    mainFrame,
    1,
    [],
    true,
    Boolean(opts?.detectEmptySections),
    opts?.expandRegion
  )

  // Brief bounded settle (up to 420ms) when a newly opened AJAX modal initially renders empty/loading
  if (isModalBodyEmptyOrLoading(mainRaw) && !page.frames().some((f) => f !== mainFrame && !f.isDetached())) {
    const settleDeadline = Date.now() + 420
    while (Date.now() < settleDeadline) {
      await page.waitForTimeout(140).catch(() => { })
      const retried = await observeFrameElements(
        mainFrame,
        1,
        [],
        true,
        Boolean(opts?.detectEmptySections),
        opts?.expandRegion
      )
      mainRaw = retried
      if (!isModalBodyEmptyOrLoading(retried)) break
    }
  }
  // Expand element cap from 150 to 240 only when the agent explicitly calls listMore
  const elementCap = opts?.expandRegion ? 240 : 150
  const allElements: ObservedElement[] = [...mainRaw.elements]
  const crossOriginFrames: string[] = []
  let nextIdx = mainRaw.nextIdx

  // Traverse same-origin/srcdoc child frames up to elementCap; record cross-origin frame hosts for prompt context
  for (const frame of page.frames()) {
    if (frame === mainFrame || frame.isDetached()) continue
    const frameUrl = frame.url()
    const isBlankOrSrcdoc = frameUrl === 'about:blank' || frameUrl === 'about:srcdoc'
    let origin = ''
    if (!isBlankOrSrcdoc) {
      try {
        origin = new URL(frameUrl).origin
      } catch {
        continue
      }
    }
    const sameOriginLike = isBlankOrSrcdoc || origin === 'null' || origin === mainOrigin
    if (!sameOriginLike) {
      if (origin && !crossOriginFrames.includes(origin)) crossOriginFrames.push(origin)
      continue
    }
    if (allElements.length >= elementCap) break
    try {
      const fPath = await computeFramePath(frame)
      const sub = await observeFrameElements(frame, nextIdx, fPath, false, false)
      const keptSub = sub.elements.slice(0, elementCap - allElements.length)
      allElements.push(...keptSub)
      nextIdx = sub.nextIdx

      // Merge same-origin WYSIWYG iframe editors into their enclosing main-frame form manifest
      const subFormControls = keptSub.filter((e) =>
        ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)
      )
      if (subFormControls.length > 0 && mainRaw.forms.length > 0 && fPath[0]) {
        const ownerFormIdx = await mainFrame
          .evaluate((topIframeSel) => {
            const iframeEl = document.querySelector(topIframeSel)
            const formEl = iframeEl?.closest('form')
            if (!formEl) return -1
            const visForms = Array.from(document.querySelectorAll('form')).filter((f) => {
              const s = window.getComputedStyle(f)
              const r = f.getBoundingClientRect()
              return (
                s.display !== 'none' &&
                s.visibility !== 'hidden' &&
                parseFloat(s.opacity || '1') > 0.05 &&
                r.width > 1 &&
                r.height > 1
              )
            })
            return visForms.indexOf(formEl)
          }, fPath[0])
          .catch(() => -1)

        const targetForm =
          (ownerFormIdx >= 0 && ownerFormIdx < mainRaw.forms.length
            ? mainRaw.forms[ownerFormIdx]
            : null) || (mainRaw.forms.length === 1 ? mainRaw.forms[0] : null)
        if (targetForm) {
          if (!targetForm.manifest) targetForm.manifest = []
          for (const ctrl of subFormControls) {
            if (targetForm.manifest.some((m) => m.agentId === ctrl.id)) continue
            const type: FormFieldManifestEntry['type'] =
              ctrl.widget === 'richtext'
                ? 'richtext'
                : ctrl.role === 'combobox'
                  ? 'select'
                  : ctrl.role === 'checkbox'
                    ? 'checkbox'
                    : ctrl.role === 'radio'
                      ? 'radio'
                      : ctrl.role === 'file'
                        ? 'file'
                        : 'text'
            const val = (ctrl.state.value || '').trim()
            const filled =
              type === 'checkbox' || type === 'radio'
                ? Boolean(ctrl.state.checked)
                : Boolean(val) && !/^(select|choose|--)/i.test(val)
            const label = ctrl.name || ctrl.id
            targetForm.fields.push(label)
            targetForm.manifest.push({
              agentId: ctrl.id,
              label,
              type,
              required: Boolean(ctrl.required),
              filled,
              inViewport: Boolean(ctrl.inView),
            })
            if (ctrl.required) {
              targetForm.requiredCount++
              if (!filled && ctrl.state.enabled) {
                targetForm.unfilledRequiredIds.push(ctrl.id)
                targetForm.missingRequired.push({ id: ctrl.id, name: label })
              }
            }
            if (!filled && ctrl.state.enabled && targetForm.emptyFields) {
              targetForm.emptyFields.push({ id: ctrl.id, name: label })
            }
          }
        }
      }
    } catch {
      // ignore transient detached or sandboxed child frame
    }
  }

  if (vault) {
    for (const el of allElements) {
      if (el.state.value) el.state.value = vault.scrub(el.state.value)
    }
  }

  const telemetrySnap = telemetry.drain()
  const mergedAlerts = [...mainRaw.alerts, ...telemetrySnap.dialogMessages].slice(0, 12)
  const mergedErrors: string[] = []
  const seenObsErrKeys = new Set<string>()
  for (const rawErr of mainRaw.errors ?? []) {
    const clean = (vault ? vault.scrub(rawErr) : rawErr).replace(/\s+/g, ' ').trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seenObsErrKeys.has(key)) continue
    seenObsErrKeys.add(key)
    mergedErrors.push(clean)
    if (mergedErrors.length >= 20) break
  }
  const h = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 8)
  // Full UI fingerprint detects any visible state change; structuralFp tracks route/dialog/form/table shape
  const fpSource = JSON.stringify({
    path: mainRaw.pathname,
    wizardStep: mainRaw.wizardStep || '',
    dialogs: mainRaw.dialogs.map((d) => `${d.title}|${d.body || ''}`),
    popup: mainRaw.hasFloatingPopup,
    headings: mainRaw.headings.slice(0, 5),
    tables: mainRaw.tables.map((t) => [t.rowCount, h(JSON.stringify(t.sampleRows))]),
    pager: mainRaw.pager,
    scrollBucket: Math.floor((mainRaw.scroll?.scrollY || 0) / 400),
    form: h(mainRaw.formState.join(',')),
    uploadedPreview: mainRaw.uploadedPreviewSig || '',
    mainContentSig: mainRaw.mainContent
      ? `${mainRaw.mainContent.isEmpty ? 1 : 0}:${Math.min(
          10,
          mainRaw.mainContent.articleCardCount +
            mainRaw.mainContent.paragraphCount +
            mainRaw.mainContent.contentLinkCount +
            mainRaw.mainContent.loadedImageCount
        )}`
      : '',
    alerts: h(mergedAlerts.join('~')),
    errors: h(mergedErrors.join('~')),
    els: allElements
      .map((e) =>
        e.inCarousel
          ? `${e.region}|${e.role}|${e.name}|${e.state.enabled}`
          : `${e.region}|${e.role}|${e.name}|${e.state.enabled}|${e.state.checked ?? ''}|${e.state.expanded ?? ''}|${e.state.selected ?? ''}|${e.role === 'combobox' || e.role === 'textbox' || e.role === 'file' ? (e.state.value ?? '') : ''}|${e.actionHint?.includes('uploaded=true') ? 'up' : ''}|${e.optionsCount ?? ''}|${e.toggleCls ?? ''}`
      )
      .join(';'),
  })
  const fingerprint = crypto.createHash('sha1').update(fpSource).digest('hex').slice(0, 12)
  const structuralFpSource = JSON.stringify({
    path: mainRaw.pathname,
    wizardStep: mainRaw.wizardStep || '',
    dialogs: mainRaw.dialogs.map((d) => `${d.title}|${d.body || ''}`),
    headings: mainRaw.headings.slice(0, 6),
    formFields: mainRaw.formState.map((s) => s.split(':')[0]),
    tableRows: mainRaw.tables.map((t) => t.rowCount),
  })
  const structuralFp = crypto.createHash('sha1').update(structuralFpSource).digest('hex').slice(0, 12)

  const truncatedEntries = Object.entries(mainRaw.truncatedRegions || {}).filter(
    ([, count]) => typeof count === 'number' && count > 0
  )
  const truncatedRegions = truncatedEntries.length
    ? (Object.fromEntries(truncatedEntries) as Partial<Record<ElementRegion, number>>)
    : undefined

  const bodyTextSample = vault ? vault.scrub(mainRaw.bodyTextSample || '') : (mainRaw.bodyTextSample || '')
  const sectionSummaries = mainRaw.sectionSummaries?.length
    ? mainRaw.sectionSummaries.map((s) => ({
        heading: vault ? vault.scrub(s.heading) : s.heading,
        snippet: vault ? vault.scrub(s.snippet) : s.snippet,
      }))
    : undefined

  // Surface unchecked consent/terms checkboxes and validation hints to help unblock disabled submit buttons
  const candidateCheckboxRe = /(?:agree|accept|terms|policy|confirm|condition|work|service|skill)/i
  const uncheckedCandidateCheckboxes: string[] = []
  const seenCheckboxLabels = new Set<string>()
  for (const el of allElements) {
    if (uncheckedCandidateCheckboxes.length >= 5) break
    if (el.role !== 'checkbox' && el.widget !== 'checkbox' && el.widget !== 'switch') continue
    if (el.state.checked === true || el.state.enabled === false) continue
    const rawLabel = `${el.name || ''} ${el.rowContext || ''}`.replace(/\s+/g, ' ').trim()
    if (!rawLabel || !candidateCheckboxRe.test(rawLabel)) continue
    const concise = (el.name || el.rowContext || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    if (!concise || seenCheckboxLabels.has(concise.toLowerCase())) continue
    seenCheckboxLabels.add(concise.toLowerCase())
    uncheckedCandidateCheckboxes.push(concise)
  }

  const infoA11yRe = /^(?:\[?info\]?[:\s-]|info\b[:\s-]|accessibility\b|non-semantic\b)/i
  const visibleValidationHints: string[] = []
  const seenHints = new Set<string>()
  const pushHint = (raw: string | undefined) => {
    if (!raw || visibleValidationHints.length >= 3) return
    const clean = (vault ? vault.scrub(raw) : raw).replace(/\s+/g, ' ').trim()
    if (clean.length < 3 || clean.length > 140) return
    if (infoA11yRe.test(clean)) return
    const key = clean.toLowerCase()
    if (seenHints.has(key)) return
    seenHints.add(key)
    visibleValidationHints.push(clean)
  }
  for (const el of allElements) {
    if (visibleValidationHints.length >= 3) break
    pushHint(el.inlineError)
    pushHint(el.constraints?.validationMessage)
  }
  for (const form of mainRaw.forms) {
    if (visibleValidationHints.length >= 3) break
    for (const inv of form.invalidFields || []) {
      pushHint(inv.reason)
    }
  }
  for (const err of mergedErrors) {
    if (visibleValidationHints.length >= 3) break
    pushHint(err)
  }
  for (const alert of mergedAlerts) {
    if (visibleValidationHints.length >= 3) break
    pushHint(alert)
  }

  const dialogs = vault
    ? mainRaw.dialogs.map((d) => ({
        ...d,
        title: vault.scrub(d.title),
        ...(d.body ? { body: vault.scrub(d.body) } : {}),
      }))
    : mainRaw.dialogs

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
    dialogs,
    hasFloatingPopup: mainRaw.hasFloatingPopup,
    alerts: mergedAlerts,
    errors: mergedErrors,
    forms: mainRaw.forms,
    ...(mainRaw.emptySections?.length ? { emptySections: mainRaw.emptySections } : {}),
    ...(mainRaw.layoutIssues?.length ? { layoutIssues: mainRaw.layoutIssues } : {}),
    ...(sectionSummaries?.length ? { sectionSummaries } : {}),
    tables: mainRaw.tables,
    brokenImages: mainRaw.brokenImages,
    elements: allElements.slice(0, elementCap),
    formState: mainRaw.formState,
    pager: mainRaw.pager,
    hasCanvasOrSvgChart: mainRaw.hasCanvasOrSvgChart,
    scroll: mainRaw.scroll,
    crossOriginFrames,
    ...(truncatedRegions ? { truncatedRegions } : {}),
    ...(mainRaw.mainContent ? { mainContent: mainRaw.mainContent } : {}),
    ...(mainRaw.challenge?.detected ? { challenge: mainRaw.challenge } : {}),
    ...(uncheckedCandidateCheckboxes.length ? { uncheckedCandidateCheckboxes } : {}),
    ...(visibleValidationHints.length ? { visibleValidationHints } : {}),
    fingerprint,
    structuralFp,
    telemetry: telemetrySnap,
  }
}
