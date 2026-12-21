// Deterministic 10-rule form validation & accessibility audit (`runFormStandardChecks`) for active page/modal forms.
// Edit this file when adjusting suite orchestration order, deadline bounds, or post-run restoration branching.
import type { Page } from 'playwright'
import { dismissAlertPopup, restampStdControls, visibleLocator } from './standards/controls'
import { detectForm } from './standards/detectForm'
import {
  runCasePolicyRule,
  runEmptyRequiredRule,
  runFileTypeRule,
  runFormatValidationRule,
  runMinMaxLengthRule,
  runNumberDateRangeRule,
  runPasswordMaskingRule,
  runSemanticAccessibilityRule,
  runWhitespaceRule,
  runWrongCredentialsRule,
} from './standards/rules'
import {
  blurActiveElement,
  checkSubmissionBlocked,
  cleanupStandardMarkers,
  countBaselineDialogs,
  hasStuckLoadingOverlay,
  hasVisibleDialog,
  installMutationGuard,
  restoreFormControls,
  scrollFormToTop,
  type MutationGuard,
} from './standards/submission'
import type {
  CheckSubmissionBlockedOptions,
  FileSnapshot,
  RestampItem,
  StandardCheckResult,
  StandardRuleContext,
} from './standards/types'

// --- Re-Exports ---

export type { StandardCheckResult } from './standards/types'
export { readVisiblePageError, readVisiblePageErrors } from './standards/controls'

// --- Main Flow ---

/** Runs the 10-rule non-destructive form validation and accessibility audit against the active form on `page`. */
export async function runFormStandardChecks(
  page: Page,
  onStep?: (res: StandardCheckResult) => Promise<void> | void,
  formAgentId?: string,
  resetByReload = false,
  goal?: string
): Promise<StandardCheckResult[]> {
  // 1. Discover target form/modal controls and install temporary live-mutation blocker
  let mutationGuard: MutationGuard | null = null
  let cleanupDone = false
  let restoreCleanup: (() => Promise<boolean>) | null = null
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
      isLoginContainer,
      inventory,
    } = await detectForm(page, formAgentId, goal)
    if ((fields.length === 0 && selects.length === 0) || !submitSelector) return []

    const restampList: RestampItem[] = [
      ...fields.map((f) => ({ stdId: f.stdId, fallbackSelector: f.fallbackSelector })),
      ...selects.map((s) => ({ stdId: s.stdId, fallbackSelector: s.fallbackSelector })),
      ...checkboxes.map((c) => ({ stdId: c.stdId, fallbackSelector: c.fallbackSelector })),
      ...files.map((fl) => ({ stdId: fl.stdId, fallbackSelector: fl.fallbackSelector })),
      ...(submitStdId && submitFallbackSelector
        ? [{ stdId: submitStdId, fallbackSelector: submitFallbackSelector }]
        : []),
    ]

    const results: StandardCheckResult[] = []
    const runnerDeadline = Date.now() + 45_000
    const baselineDialogCount = await countBaselineDialogs(page, inModal)
    const startUrl = page.url()
    const guard = await installMutationGuard(page, startUrl)
    mutationGuard = guard

    const checkBlocked = async (
      targetSel: string,
      _startUrl: string,
      checkOpts: CheckSubmissionBlockedOptions = {}
    ) => {
      const restampMatch = restampList.find(
        (item) => `[data-std-id="${item.stdId}"]` === targetSel
      )
      const res = await checkSubmissionBlocked(page, submitSelector, targetSel, startUrl, {
        startedInModal: inModal,
        baselineDialogCount,
        restampList,
        resetNetworkProbe: guard.resetProbe,
        readNetworkProbe: guard.readProbeState,
        consumeInterceptedSubmit: guard.consumeInterceptedSubmit,
        targetFallbackSelector: restampMatch?.fallbackSelector,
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
    const fileSnapshots = new Map<string, FileSnapshot[]>()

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
    const originalInputValues = new Map<string, string>()
    for (const f of fields) {
      originalInputValues.set(f.selector, f.initialValue)
    }

    const restoreOrResetControls = () =>
      restoreFormControls({
        page,
        fields,
        selects,
        checkboxes,
        restampList,
        originalInputValues,
        touchedSelects,
        touchedCheckboxes,
        touchedFiles,
        hadPreFilledData,
        fileSnapshots,
      })
    restoreCleanup = restoreOrResetControls

    const ruleCtx: StandardRuleContext = {
      page,
      startUrl,
      runnerDeadline,
      fields,
      selects,
      checkboxes,
      files,
      submitSelector,
      inModal,
      isLoginContainer,
      inventory,
      restampList,
      touchedSelects,
      touchedCheckboxes,
      touchedFiles,
      fileSnapshots,
      passwordFields,
      emailFields,
      phoneFields,
      urlFields,
      numberFields,
      dateFields,
      requiredInputs,
      textOrEmailFields,
      textOrEmail,
      checkBlocked,
      emit,
    }

    // 2. Run 10 deterministic validation rules (bounded by 45s deadline; selective safety guard & passive XHR observer active)
    mutationGuard.setActive(true)

    stdChecks: {
      if (!(await runEmptyRequiredRule(ruleCtx))) break stdChecks
      if (!(await runPasswordMaskingRule(ruleCtx))) break stdChecks
      if (!(await runCasePolicyRule(ruleCtx))) break stdChecks
      if (!(await runMinMaxLengthRule(ruleCtx))) break stdChecks
      if (!(await runFormatValidationRule(ruleCtx))) break stdChecks
      if (!(await runNumberDateRangeRule(ruleCtx))) break stdChecks
      if (!(await runWhitespaceRule(ruleCtx))) break stdChecks
      if (!(await runFileTypeRule(ruleCtx))) break stdChecks
      if (!(await runSemanticAccessibilityRule(ruleCtx))) break stdChecks
      if (!(await runWrongCredentialsRule(ruleCtx))) break stdChecks
    }

    // 3. Restore original control values/files and clear stuck overlays
    mutationGuard.setActive(false)

    // Safe cleanup: preserve pre-filled progressive form values when applicable
    const firstFieldStillVisible = fields[0]
      ? await visibleLocator(page, fields[0].selector).isVisible({ timeout: 500 }).catch(() => false)
      : true
    const leftoverModal = await hasVisibleDialog(page)
    const urlChanged = page.url().split('#')[0] !== startUrl.split('#')[0]

    let restoredCleanly = true
    if ((inModal || hadPreFilledData) && !urlChanged) {
      await dismissAlertPopup(page)
      restoredCleanly = await restoreOrResetControls()
      await scrollFormToTop(page, fields, selects, inModal)
    } else if (
      urlChanged ||
      (!inModal && !hadPreFilledData && (resetByReload || !firstFieldStillVisible || leftoverModal))
    ) {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => { })
    } else {
      await dismissAlertPopup(page)
      restoredCleanly = await restoreOrResetControls()
      await scrollFormToTop(page, fields, selects, inModal)
    }
    cleanupDone = true

    await page.keyboard.press('Escape').catch(() => { })
    await blurActiveElement(page)

    const overlayDeadline = Date.now() + 2500
    let overlayVisible = await hasStuckLoadingOverlay(page)
    while (overlayVisible && Date.now() < overlayDeadline) {
      await page.waitForTimeout(150).catch(() => { })
      overlayVisible = await hasStuckLoadingOverlay(page)
    }
    if (overlayVisible || !restoredCleanly) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => { })
      await page.waitForTimeout(500).catch(() => { })
    }

    return results
  } finally {
    // 4. Final cleanup (unroute mutation guard, fallback restore on error, strip [data-std-*] markers)
    if (mutationGuard) {
      await mutationGuard.uninstall()
    }
    if (!cleanupDone && restoreCleanup) {
      await restoreCleanup().catch(() => { })
    }
    await page.keyboard.press('Escape').catch(() => { })
    await cleanupStandardMarkers(page)
  }
}
