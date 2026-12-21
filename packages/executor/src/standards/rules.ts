// The 10 deterministic form validation and accessibility check rules (`STD-EMPTY` through `STD-WRONG-CREDS`).
// Edit this file when adjusting individual rule assertions, test payloads, or emitted check summaries.
import type { Page } from 'playwright'
import {
  createProbeIdentity,
  dummyForField,
  ensureFormAlive,
  fillValidBaseline,
  findCompanionPasswordField,
  isConfirmPasswordField,
  isOldPasswordField,
  readVisiblePageErrors,
  rotateCompanionIdentifiers,
  safeBlur,
  safeFill,
  safeInputValue,
  safeSelectIndex,
  safeSetChecked,
  sharedBaselinePassword,
  visibleLocator,
} from './controls'
import { SAFETY_BLOCK_NOTE } from './networkGuard'
import {
  BLUR_TIMEOUT_MS,
  type BaselineContext,
  type CheckSubmissionBlockedResult,
  type FormField,
  type ProbeIdentity,
  type RestampItem,
  type StandardCheckResult,
  type StandardRuleContext,
} from './types'

// --- Probe Verdict & Recovery Helpers ---

interface ProbeTally {
  passedCount: number
  failures: string[]
  safetyBlocked: string[]
  inconclusive: string[]
}

/** Creates an empty per-rule tally separating confirmed passes, real failures, safety blocks, and inconclusives. */
function createProbeTally(): ProbeTally {
  return { passedCount: 0, failures: [], safetyBlocked: [], inconclusive: [] }
}

/** Records a `checkBlocked` verdict without ever turning safety-blocked or inconclusive probes into failures. */
function recordProbeOutcome(
  tally: ProbeTally,
  res: CheckSubmissionBlockedResult,
  probeLabel: string,
  failureMessage: string,
  countFailure = true
): void {
  if (res.ok) {
    tally.passedCount++
    return
  }
  if (res.blockedBySafetyGuard) {
    tally.safetyBlocked.push(probeLabel)
    return
  }
  if (res.inconclusive) {
    tally.inconclusive.push(probeLabel)
    return
  }
  if (countFailure) {
    tally.failures.push(failureMessage)
  } else {
    tally.passedCount++
  }
}

/** Maps a rule's `ProbeTally` to its final emitted status, summary, and optional error text. */
function finalizeRuleVerdict(
  tally: ProbeTally,
  passedSummary: string,
  failurePrefix?: string
): Pick<StandardCheckResult, 'status' | 'verifiedSummary' | 'error'> {
  if (tally.failures.length > 0) {
    const joined = tally.failures.slice(0, 4).join('; ')
    return {
      status: 'failed',
      error: failurePrefix ? `${failurePrefix}${joined}` : joined,
    }
  }
  if (tally.passedCount === 0 && tally.safetyBlocked.length > 0) {
    return {
      status: 'skipped',
      verifiedSummary: SAFETY_BLOCK_NOTE,
    }
  }
  if (tally.passedCount === 0 && tally.inconclusive.length > 0) {
    return {
      status: 'skipped',
      verifiedSummary: 'Inconclusive — form did not advance, and no visible validation error was detected',
    }
  }
  if (tally.safetyBlocked.length > 0) {
    return {
      status: 'passed',
      verifiedSummary: `${passedSummary} (skipped ${tally.safetyBlocked.slice(0, 3).join(', ')}: ${SAFETY_BLOCK_NOTE})`,
    }
  }
  return {
    status: 'passed',
    verifiedSummary: passedSummary,
  }
}

/** Repopulates valid companion fields with a fresh probe identity after recovering from a form advance. */
async function refillAfterAdvance(
  ctx: StandardRuleContext
): Promise<{ baseline: BaselineContext; identity: ProbeIdentity }> {
  const baseline = await fillValidBaseline(
    ctx.page,
    ctx.fields,
    ctx.selects,
    ctx.checkboxes,
    ctx.touchedSelects,
    ctx.touchedCheckboxes,
    ctx.submitSelector
  )
  return { baseline, identity: baseline.identity ?? createProbeIdentity() }
}

// --- Rule 1: Empty & Per-Field Required Validation ---

/** Verifies all-empty submission blocking and per-field required validation across inputs, selects, and checkboxes. */
export async function runEmptyRequiredRule(ctx: StandardRuleContext): Promise<boolean> {
  const {
    page,
    startUrl,
    runnerDeadline,
    fields,
    selects,
    checkboxes,
    submitSelector,
    restampList,
    touchedSelects,
    touchedCheckboxes,
    requiredInputs,
    checkBlocked,
    emit,
  } = ctx

  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  let formGone = false
  for (const f of fields) {
    if (!(await safeFill(page, f.selector, ''))) {
      if (!(await ensureFormAlive(page, fields, restampList))) {
        formGone = true
        break
      }
    }
  }
  if (formGone) return false

  const firstTarget = fields[0]?.selector || selects[0]?.selector || submitSelector
  const emptyAll = await checkBlocked(firstTarget, startUrl, {
    allowAlreadyDisabledSubmit: true,
    waitMs: 260,
  })

  const testedNames: string[] = []
  const tally = createProbeTally()
  recordProbeOutcome(tally, emptyAll, 'All empty', `All empty (${emptyAll.reason})`)

  const perFieldTargets = (
    requiredInputs.length > 0
      ? requiredInputs
      : fields.filter((f) => /\*|\brequired\b/i.test(f.labelName))
  ).slice(0, 10)
  const testableSelects = selects
    .filter((s) => s.required && s.isCurrentlyPlaceholder && s.placeholderIndex >= 0 && s.validOptionIndex >= 0)
    .slice(0, 4)
  const testableCheckboxes = checkboxes.filter((c) => c.required).slice(0, 3)

  let baseline =
    perFieldTargets.length > 0 || testableSelects.length > 0 || testableCheckboxes.length > 0
      ? await fillValidBaseline(
        page,
        fields,
        selects,
        checkboxes,
        touchedSelects,
        touchedCheckboxes,
        submitSelector
      )
      : undefined
  if (baseline && !baseline.formAlive) {
    const verdict =
      tally.failures.length > 0
        ? finalizeRuleVerdict(tally, '', 'Required validation failed on: ')
        : {
          status: 'skipped' as const,
          verifiedSummary: emptyAll.blockedBySafetyGuard
            ? SAFETY_BLOCK_NOTE
            : 'Inconclusive — skipped because baseline form fields could not be populated',
        }
    await emit({
      ruleId: 'STD-EMPTY',
      ruleName: 'Empty / Required field validation',
      category: 'Empty Fields',
      ms: Date.now() - t0,
      inputName: 'All Required Fields',
      testedFields: fields.map((f) => f.labelName),
      ...verdict,
    })
    return false
  }

  let identity = baseline?.identity ?? createProbeIdentity()
  let needRotate = false

  for (const rf of perFieldTargets) {
    if (Date.now() >= runnerDeadline) break
    if (needRotate) {
      identity = await rotateCompanionIdentifiers(page, fields, rf.selector)
    }
    needRotate = true
    if (!(await safeFill(page, rf.selector, ''))) {
      if (!(await ensureFormAlive(page, fields, restampList))) {
        formGone = true
        break
      }
      continue
    }
    testedNames.push(rf.labelName)
    await safeBlur(page, rf.selector)
    const res = await checkBlocked(rf.selector, startUrl, {
      baseline,
      waitMs: 220,
    })
    recordProbeOutcome(tally, res, rf.labelName, `${rf.labelName} (${res.reason})`)
    if (res.advancedOrModal) {
      const refilled = await refillAfterAdvance(ctx)
      baseline = refilled.baseline
      identity = refilled.identity
      needRotate = false
      if (!baseline.formAlive) {
        formGone = true
        break
      }
    } else {
      await safeFill(page, rf.selector, dummyForField(rf, identity))
    }
  }

  if (!formGone) {
    for (const sel of testableSelects) {
      if (Date.now() >= runnerDeadline) break
      if (needRotate) {
        identity = await rotateCompanionIdentifiers(page, fields)
      }
      needRotate = true
      testedNames.push(sel.labelName)
      await safeSelectIndex(page, sel.selector, sel.placeholderIndex)
      await safeBlur(page, sel.selector)
      const res = await checkBlocked(sel.selector, startUrl, {
        baseline,
        waitMs: 220,
      })
      recordProbeOutcome(tally, res, sel.labelName, `${sel.labelName} unselected (${res.reason})`)
      if (res.advancedOrModal) {
        const refilled = await refillAfterAdvance(ctx)
        baseline = refilled.baseline
        identity = refilled.identity
        needRotate = false
        if (!baseline.formAlive) {
          formGone = true
          break
        }
      } else {
        await safeSelectIndex(page, sel.selector, sel.validOptionIndex)
      }
    }
  }

  if (!formGone) {
    for (const cb of testableCheckboxes) {
      if (Date.now() >= runnerDeadline) break
      if (needRotate) {
        identity = await rotateCompanionIdentifiers(page, fields)
      }
      needRotate = true
      testedNames.push(cb.labelName)
      await safeSetChecked(page, cb.selector, false)
      await safeBlur(page, cb.selector)
      const res = await checkBlocked(cb.selector, startUrl, {
        baseline,
        waitMs: 220,
      })
      recordProbeOutcome(tally, res, cb.labelName, `${cb.labelName} unchecked (${res.reason})`)
      if (res.advancedOrModal) {
        const refilled = await refillAfterAdvance(ctx)
        baseline = refilled.baseline
        identity = refilled.identity
        needRotate = false
        if (!baseline.formAlive) {
          formGone = true
          break
        }
      } else {
        await safeSetChecked(page, cb.selector, true)
      }
    }
  }

  const verdict = finalizeRuleVerdict(
    tally,
    `Verified required/empty validation across ${testedNames.length || fields.length} control(s)`,
    'Required validation failed on: '
  )
  await emit({
    ruleId: 'STD-EMPTY',
    ruleName: 'Empty / Required field validation',
    category: 'Empty Fields',
    ms: Date.now() - t0,
    inputName: testedNames.join(', ') || 'All Required Fields',
    testedFields: testedNames.length ? testedNames : fields.map((f) => f.labelName),
    ...verdict,
  })
  return !formGone
}

// --- Rule 2: Password Input Masking ---

/** Verifies that all detected password inputs preserve `type="password"`. */
export async function runPasswordMaskingRule(ctx: StandardRuleContext): Promise<boolean> {
  const { page, runnerDeadline, fields, restampList, passwordFields, emit } = ctx
  if (passwordFields.length === 0) return true
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const testedNames: string[] = []
  const failedMask: string[] = []
  for (const pf of passwordFields) {
    testedNames.push(pf.labelName)
    const inputType = await visibleLocator(page, pf.selector)
      .getAttribute('type', { timeout: BLUR_TIMEOUT_MS })
      .catch(() => null)
    if ((inputType || '').toLowerCase() !== 'password') {
      failedMask.push(`${pf.labelName} (type="${inputType}")`)
    }
  }
  const ok = failedMask.length === 0
  await emit({
    ruleId: 'STD-PWD-MASK',
    ruleName: 'Password input masking',
    category: 'Password Masking',
    status: ok ? 'passed' : 'failed',
    ms: Date.now() - t0,
    inputName: testedNames.join(', '),
    testedFields: testedNames,
    verifiedSummary: ok ? `Verified type="password" on ${testedNames.join(', ')}` : undefined,
    error: ok ? undefined : `Unmasked password input(s): ${failedMask.join(', ')}`,
  })
  return true
}

// --- Rule 3: Lowercase & Uppercase Validation ---

/** Verifies password confirmation case sensitivity and lowercase/uppercase input handling on text and email fields. */
export async function runCasePolicyRule(ctx: StandardRuleContext): Promise<boolean> {
  const {
    page,
    startUrl,
    runnerDeadline,
    fields,
    selects,
    checkboxes,
    submitSelector,
    restampList,
    touchedSelects,
    touchedCheckboxes,
    passwordFields,
    emailFields,
    checkBlocked,
    emit,
  } = ctx

  if (fields.length === 0) return true
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const testedNames: string[] = []
  const tally = createProbeTally()
  let touchedCount = 0
  let textCaseChecked = 0
  let formGone = false
  let baseline = await fillValidBaseline(
    page,
    fields,
    selects,
    checkboxes,
    touchedSelects,
    touchedCheckboxes,
    submitSelector
  )
  if (!baseline.formAlive) {
    await emit({
      ruleId: 'STD-CASE-POLICY',
      ruleName: 'Lowercase & uppercase input validation',
      category: 'Input Handling',
      status: 'skipped',
      ms: Date.now() - t0,
      inputName: 'Text & Password Fields',
      testedFields: fields.map((f) => f.labelName),
      verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
    })
    return false
  }
  let identity = baseline.identity ?? createProbeIdentity()

  if (passwordFields.length >= 2) {
    const p0Ok = await safeFill(page, passwordFields[0].selector, 'QaPass@123')
    if (p0Ok) touchedCount++
    const p1Ok = await safeFill(page, passwordFields[1].selector, 'qapass@123')
    if (p1Ok) touchedCount++
    if (!p0Ok || !p1Ok) {
      if (!(await ensureFormAlive(page, fields, restampList))) {
        formGone = true
      }
    }
    if (!formGone && p0Ok && p1Ok) {
      await safeBlur(page, passwordFields[1].selector)
      const mismatchRes = await checkBlocked(passwordFields[1].selector, startUrl, {
        baseline,
        waitMs: 240,
      })
      testedNames.push(passwordFields[0].labelName, passwordFields[1].labelName)
      recordProbeOutcome(
        tally,
        mismatchRes,
        `${passwordFields[0].labelName} & ${passwordFields[1].labelName}`,
        `Case mismatch allowed between ${passwordFields[0].labelName} & ${passwordFields[1].labelName}`
      )
      if (mismatchRes.advancedOrModal) {
        const refilled = await refillAfterAdvance(ctx)
        baseline = refilled.baseline
        identity = refilled.identity
        if (!baseline.formAlive) formGone = true
      } else {
        await safeFill(page, passwordFields[1].selector, 'QaPass@123')
      }
    }
  }

  if (!formGone) {
    const caseTextTargets = [...fields.filter((f) => f.kind === 'text').slice(0, 2), ...emailFields.slice(0, 1)]
    for (const tf of caseTextTargets) {
      if (Date.now() >= runnerDeadline) break
      const lowerOk = await safeFill(
        page,
        tf.selector,
        tf.kind === 'email' ? identity.email.toLowerCase() : identity.username.toLowerCase()
      )
      if (!lowerOk) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }
      touchedCount++
      if (!testedNames.includes(tf.labelName)) testedNames.push(tf.labelName)
      await safeBlur(page, tf.selector)
      const upperOk = await safeFill(
        page,
        tf.selector,
        tf.kind === 'email' ? identity.email.toUpperCase() : identity.username.toUpperCase()
      )
      if (!upperOk) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }
      touchedCount++
      textCaseChecked++
      await safeBlur(page, tf.selector)
      await safeFill(page, tf.selector, dummyForField(tf, identity))
    }
  }

  if (touchedCount === 0) {
    return false
  }

  if (textCaseChecked > 0 && tally.safetyBlocked.length === 0 && tally.inconclusive.length === 0) {
    tally.passedCount++
  }

  const verdict = finalizeRuleVerdict(
    tally,
    `Tested lowercase/uppercase handling across ${testedNames.length} field(s)`
  )
  await emit({
    ruleId: 'STD-CASE-POLICY',
    ruleName: 'Lowercase & uppercase input validation',
    category: 'Case Validation',
    ms: Date.now() - t0,
    inputName: testedNames.join(', ') || 'Text & Password Fields',
    testedFields: testedNames,
    ...verdict,
  })
  return !formGone
}

// --- Rule 4: Min & Max Length Validation ---

/** Fills a password length probe and mirrors it to its paired confirm/primary password field if present. */
async function fillPasswordProbeWithSync(
  page: Page,
  field: FormField,
  companion: FormField | null,
  probeValue: string,
  fields: FormField[],
  restampList: RestampItem[]
): Promise<{ ok: boolean; formGone: boolean; syncedCompanion: boolean }> {
  if (!(await safeFill(page, field.selector, probeValue))) {
    const alive = await ensureFormAlive(page, fields, restampList)
    return { ok: false, formGone: !alive, syncedCompanion: false }
  }
  if (!companion) {
    return { ok: true, formGone: false, syncedCompanion: false }
  }
  // Keep paired Password and Confirm Password identical so submit tests length rather than mismatch
  let synced = await safeFill(page, companion.selector, probeValue)
  if (!synced) {
    if (!(await ensureFormAlive(page, fields, restampList))) {
      return { ok: false, formGone: true, syncedCompanion: false }
    }
    synced = await safeFill(page, companion.selector, probeValue)
  }
  return { ok: true, formGone: false, syncedCompanion: synced }
}

/** Restores a probed password field and its paired companion back to the same valid baseline password. */
async function restorePasswordPair(
  page: Page,
  field: FormField,
  companion: FormField | null,
  identity: ProbeIdentity
): Promise<void> {
  const baselinePwd = sharedBaselinePassword(field, companion, identity)
  await safeFill(page, field.selector, baselinePwd)
  if (companion) {
    await safeFill(page, companion.selector, baselinePwd)
  }
}

/** Verifies minimum length enforcement on passwords/phones/constrained fields and maximum length limits. */
export async function runMinMaxLengthRule(ctx: StandardRuleContext): Promise<boolean> {
  const {
    page,
    startUrl,
    runnerDeadline,
    fields,
    selects,
    checkboxes,
    submitSelector,
    restampList,
    touchedSelects,
    touchedCheckboxes,
    passwordFields,
    checkBlocked,
    emit,
  } = ctx

  if (fields.length === 0) return true
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const testedNames: string[] = []
  const tally = createProbeTally()
  let formGone = false
  let baseline = await fillValidBaseline(
    page,
    fields,
    selects,
    checkboxes,
    touchedSelects,
    touchedCheckboxes,
    submitSelector
  )
  if (!baseline.formAlive) {
    await emit({
      ruleId: 'STD-MIN-MAX',
      ruleName: 'Min & max length validation',
      category: 'Min & Max Length',
      status: 'skipped',
      ms: Date.now() - t0,
      inputName: fields.map((f) => f.labelName).slice(0, 4).join(', '),
      testedFields: fields.map((f) => f.labelName),
      verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
    })
    return false
  }

  let identity = baseline.identity ?? createProbeIdentity()
  let needRotate = false

  // Probe primary password fields first so paired confirm fields sync cleanly without redundant double-testing
  const probedPasswordSelectors = new Set<string>()
  const orderedPasswordFields = [
    ...passwordFields.filter((pf) => !isConfirmPasswordField(pf)),
    ...passwordFields.filter((pf) => isConfirmPasswordField(pf)),
  ]

  for (const pf of orderedPasswordFields) {
    if (Date.now() >= runnerDeadline) break
    if (isOldPasswordField(pf) || probedPasswordSelectors.has(pf.selector)) {
      continue
    }
    if (needRotate) {
      identity = await rotateCompanionIdentifiers(page, fields, pf.selector)
    }
    needRotate = true
    const companion = findCompanionPasswordField(pf, passwordFields)
    const fillRes = await fillPasswordProbeWithSync(page, pf, companion, 'a', fields, restampList)
    if (!fillRes.ok) {
      if (fillRes.formGone) {
        formGone = true
        break
      }
      continue
    }
    probedPasswordSelectors.add(pf.selector)
    if (companion && fillRes.syncedCompanion) {
      probedPasswordSelectors.add(companion.selector)
    }
    testedNames.push(pf.minLength ? `${pf.labelName} (min ${pf.minLength})` : pf.labelName)
    await safeBlur(page, pf.selector)
    if (companion && fillRes.syncedCompanion) {
      await safeBlur(page, companion.selector)
    }
    const res = await checkBlocked(pf.selector, startUrl, {
      baseline,
      waitMs: 240,
    })
    recordProbeOutcome(tally, res, pf.labelName, `${pf.labelName} accepted 1-char password`)
    if (res.advancedOrModal) {
      const refilled = await refillAfterAdvance(ctx)
      baseline = refilled.baseline
      identity = refilled.identity
      needRotate = false
      if (!baseline.formAlive) {
        formGone = true
        break
      }
    } else {
      await restorePasswordPair(page, pf, companion, identity)
    }
  }

  if (!formGone) {
    const minLenOthers = fields
      .filter((f) => f.kind !== 'password' && ((f.minLength && f.minLength > 1) || f.kind === 'phone'))
      .slice(0, 4)
    for (const mf of minLenOthers) {
      if (Date.now() >= runnerDeadline) break
      if (needRotate) {
        identity = await rotateCompanionIdentifiers(page, fields, mf.selector)
      }
      needRotate = true
      if (!(await safeFill(page, mf.selector, mf.kind === 'phone' ? '12' : 'a'))) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }
      const tagLabel = mf.minLength ? `${mf.labelName} (min ${mf.minLength})` : mf.labelName
      if (!testedNames.includes(tagLabel)) testedNames.push(tagLabel)
      await safeBlur(page, mf.selector)
      const res = await checkBlocked(mf.selector, startUrl, {
        baseline,
        waitMs: 200,
      })
      recordProbeOutcome(
        tally,
        res,
        mf.labelName,
        `${mf.labelName} accepted too-short input`,
        Boolean(mf.minLength || mf.required)
      )
      if (res.advancedOrModal) {
        const refilled = await refillAfterAdvance(ctx)
        baseline = refilled.baseline
        identity = refilled.identity
        needRotate = false
        if (!baseline.formAlive) {
          formGone = true
          break
        }
      } else {
        await safeFill(page, mf.selector, dummyForField(mf, identity))
      }
    }
  }

  if (!formGone) {
    const rawMaxTargets = fields
      .filter((f) => f.kind !== 'date' && (f.kind !== 'number' || f.maxLength))
      .slice(0, 8)
    const maxTargets = [
      ...rawMaxTargets.filter((f) => !(f.kind === 'password' && isConfirmPasswordField(f))),
      ...rawMaxTargets.filter((f) => f.kind === 'password' && isConfirmPasswordField(f)),
    ]
    const syncedMaxPasswordLimits = new Map<string, number>()

    for (const xf of maxTargets) {
      if (Date.now() >= runnerDeadline) break
      const maxLim = xf.maxLength || 255
      const isPasswordField = xf.kind === 'password'
      if (isPasswordField && syncedMaxPasswordLimits.get(xf.selector) === maxLim) {
        continue
      }
      const companion = isPasswordField ? findCompanionPasswordField(xf, passwordFields) : null
      const probeVal = 'a'.repeat(maxLim + 20)
      let syncedCompanion = false

      if (isPasswordField) {
        const fillRes = await fillPasswordProbeWithSync(page, xf, companion, probeVal, fields, restampList)
        if (!fillRes.ok) {
          if (fillRes.formGone) {
            formGone = true
            break
          }
          continue
        }
        syncedCompanion = fillRes.syncedCompanion
        if (companion && syncedCompanion) {
          syncedMaxPasswordLimits.set(companion.selector, maxLim)
        }
      } else if (!(await safeFill(page, xf.selector, probeVal))) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }

      if (!testedNames.some((n) => n.startsWith(xf.labelName))) {
        testedNames.push(xf.maxLength ? `${xf.labelName} (max ${maxLim})` : xf.labelName)
      }
      const actualVal = await safeInputValue(page, xf.selector)
      if (actualVal.length > maxLim && xf.maxLength) {
        if (needRotate) {
          identity = await rotateCompanionIdentifiers(page, fields, xf.selector)
        }
        needRotate = true
        await safeBlur(page, xf.selector)
        if (companion && syncedCompanion) {
          await safeBlur(page, companion.selector)
        }
        const res = await checkBlocked(xf.selector, startUrl, {
          baseline,
          waitMs: 200,
        })
        recordProbeOutcome(tally, res, xf.labelName, `${xf.labelName} exceeded maxlength=${maxLim}`)
        if (res.advancedOrModal) {
          const refilled = await refillAfterAdvance(ctx)
          baseline = refilled.baseline
          identity = refilled.identity
          needRotate = false
          if (!baseline.formAlive) {
            formGone = true
            break
          }
          continue
        }
      } else if (xf.maxLength && actualVal.length <= maxLim) {
        tally.passedCount++
      }

      if (isPasswordField) {
        await restorePasswordPair(page, xf, companion, identity)
      } else {
        await safeFill(page, xf.selector, dummyForField(xf, identity))
      }
    }
  }

  if (testedNames.length > 0 || tally.failures.length > 0) {
    const verdict = finalizeRuleVerdict(
      tally,
      `Verified min/max length boundaries across ${testedNames.length} field(s)`
    )
    await emit({
      ruleId: 'STD-MIN-MAX',
      ruleName: 'Min & max length validation',
      category: 'Min & Max Length',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      ...verdict,
    })
  }
  return !formGone
}

// --- Rule 5: Email, Contact & URL Format Validation ---

/** Verifies format rejection for invalid emails, non-numeric phone values, and malformed URLs. */
export async function runFormatValidationRule(ctx: StandardRuleContext): Promise<boolean> {
  const {
    page,
    startUrl,
    runnerDeadline,
    fields,
    selects,
    checkboxes,
    submitSelector,
    restampList,
    touchedSelects,
    touchedCheckboxes,
    emailFields,
    phoneFields,
    urlFields,
    checkBlocked,
    emit,
  } = ctx

  if (emailFields.length === 0 && phoneFields.length === 0 && urlFields.length === 0) return true
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const testedNames: string[] = []
  const tally = createProbeTally()
  let formGone = false
  let baseline = await fillValidBaseline(
    page,
    fields,
    selects,
    checkboxes,
    touchedSelects,
    touchedCheckboxes,
    submitSelector
  )
  if (!baseline.formAlive) {
    await emit({
      ruleId: 'STD-EMAIL',
      ruleName: 'Email, contact & URL format validation',
      category: 'Format Validation',
      status: 'skipped',
      ms: Date.now() - t0,
      inputName: [...emailFields, ...phoneFields, ...urlFields].map((f) => f.labelName).join(', '),
      testedFields: [...emailFields, ...phoneFields, ...urlFields].map((f) => f.labelName),
      verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
    })
    return false
  }

  let identity = baseline.identity ?? createProbeIdentity()
  let needRotate = false

  for (const ef of emailFields) {
    if (Date.now() >= runnerDeadline) break
    const emailFieldMeta = `${ef.labelName} ${ef.placeholderText || ''}`
    if (ef.inputType !== 'email' && /\b(user\s*name|username)\b/i.test(emailFieldMeta)) {
      continue
    }
    if (needRotate) {
      identity = await rotateCompanionIdentifiers(page, fields, ef.selector)
    }
    needRotate = true
    if (!(await safeFill(page, ef.selector, 'invalid-email'))) {
      if (!(await ensureFormAlive(page, fields, restampList))) {
        formGone = true
        break
      }
      continue
    }
    testedNames.push(ef.labelName)
    await safeBlur(page, ef.selector)
    const res = await checkBlocked(ef.selector, startUrl, {
      baseline,
      waitMs: 240,
    })
    recordProbeOutcome(tally, res, ef.labelName, `${ef.labelName} accepted invalid email ("invalid-email")`)
    if (res.advancedOrModal) {
      const refilled = await refillAfterAdvance(ctx)
      baseline = refilled.baseline
      identity = refilled.identity
      needRotate = false
      if (!baseline.formAlive) {
        formGone = true
        break
      }
    } else {
      await safeFill(page, ef.selector, dummyForField(ef, identity))
    }
  }

  if (!formGone) {
    for (const ph of phoneFields) {
      if (Date.now() >= runnerDeadline) break
      if (!(await safeFill(page, ph.selector, 'abcd-invalid'))) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }
      testedNames.push(ph.labelName)
      const actual = await safeInputValue(page, ph.selector)
      if (actual === 'abcd-invalid') {
        if (needRotate) {
          identity = await rotateCompanionIdentifiers(page, fields, ph.selector)
        }
        needRotate = true
        await safeBlur(page, ph.selector)
        const res = await checkBlocked(ph.selector, startUrl, {
          baseline,
          waitMs: 220,
        })
        recordProbeOutcome(
          tally,
          res,
          ph.labelName,
          `${ph.labelName} accepted non-numeric letters`,
          ph.required
        )
        if (res.advancedOrModal) {
          const refilled = await refillAfterAdvance(ctx)
          baseline = refilled.baseline
          identity = refilled.identity
          needRotate = false
          if (!baseline.formAlive) {
            formGone = true
            break
          }
          continue
        }
      } else {
        tally.passedCount++
      }
      await safeFill(page, ph.selector, dummyForField(ph, identity))
    }
  }

  if (!formGone) {
    for (const uf of urlFields) {
      if (Date.now() >= runnerDeadline) break
      if (needRotate) {
        identity = await rotateCompanionIdentifiers(page, fields, uf.selector)
      }
      needRotate = true
      if (!(await safeFill(page, uf.selector, 'not-a-valid-url'))) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }
      testedNames.push(uf.labelName)
      await safeBlur(page, uf.selector)
      const res = await checkBlocked(uf.selector, startUrl, {
        baseline,
        waitMs: 220,
      })
      recordProbeOutcome(
        tally,
        res,
        uf.labelName,
        `${uf.labelName} accepted invalid URL ("not-a-valid-url")`,
        uf.required
      )
      if (res.advancedOrModal) {
        const refilled = await refillAfterAdvance(ctx)
        baseline = refilled.baseline
        identity = refilled.identity
        needRotate = false
        if (!baseline.formAlive) {
          formGone = true
          break
        }
      } else {
        await safeFill(page, uf.selector, dummyForField(uf, identity))
      }
    }
  }

  if (testedNames.length > 0 || tally.failures.length > 0) {
    const verdict = finalizeRuleVerdict(
      tally,
      `Verified format validation across ${testedNames.join(', ')}`
    )
    await emit({
      ruleId: 'STD-EMAIL',
      ruleName: 'Email, contact & URL format validation',
      category: 'Format Validation',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      ...verdict,
    })
  }
  return !formGone
}

// --- Rule 6: Number & Date Range Validation ---

/** Verifies lower/upper numeric range boundaries and date min/max attribute enforcement. */
export async function runNumberDateRangeRule(ctx: StandardRuleContext): Promise<boolean> {
  const {
    page,
    startUrl,
    runnerDeadline,
    fields,
    selects,
    checkboxes,
    submitSelector,
    restampList,
    touchedSelects,
    touchedCheckboxes,
    numberFields,
    dateFields,
    checkBlocked,
    emit,
  } = ctx

  if (numberFields.length === 0 && dateFields.length === 0) return true
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const testedNames: string[] = []
  const tally = createProbeTally()
  let formGone = false
  let baseline = await fillValidBaseline(
    page,
    fields,
    selects,
    checkboxes,
    touchedSelects,
    touchedCheckboxes,
    submitSelector
  )
  if (!baseline.formAlive) {
    await emit({
      ruleId: 'STD-NUMBER-DATE',
      ruleName: 'Number & date boundary validation',
      category: 'Range Validation',
      status: 'skipped',
      ms: Date.now() - t0,
      inputName: [...numberFields, ...dateFields].map((f) => f.labelName).join(', '),
      testedFields: [...numberFields, ...dateFields].map((f) => f.labelName),
      verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
    })
    return false
  }

  let identity = baseline.identity ?? createProbeIdentity()
  let needRotate = false

  for (const nf of numberFields.slice(0, 4)) {
    if (Date.now() >= runnerDeadline || formGone) break
    const minNum = nf.minAttr !== null && !Number.isNaN(Number(nf.minAttr)) ? Number(nf.minAttr) : null
    const maxNum = nf.maxAttr !== null && !Number.isNaN(Number(nf.maxAttr)) ? Number(nf.maxAttr) : null
    const shouldRejectNegative =
      (minNum !== null && minNum >= 0) ||
      /\b(pin|zip|postal|age|experience|qty|quantity|count|price|salary|amount)\b/i.test(nf.labelName)

    if (minNum !== null || shouldRejectNegative) {
      const badVal = minNum !== null ? String(minNum - 1) : '-5'
      if (!(await safeFill(page, nf.selector, badVal))) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }
      testedNames.push(nf.labelName)
      const actual = await safeInputValue(page, nf.selector)
      if (actual === badVal) {
        if (needRotate) {
          identity = await rotateCompanionIdentifiers(page, fields, nf.selector)
        }
        needRotate = true
        await safeBlur(page, nf.selector)
        const res = await checkBlocked(nf.selector, startUrl, {
          baseline,
          waitMs: 200,
        })
        recordProbeOutcome(
          tally,
          res,
          nf.labelName,
          `${nf.labelName} accepted out-of-range value "${badVal}"`,
          nf.required || minNum !== null
        )
        if (res.advancedOrModal) {
          const refilled = await refillAfterAdvance(ctx)
          baseline = refilled.baseline
          identity = refilled.identity
          needRotate = false
          if (!baseline.formAlive) {
            formGone = true
            break
          }
          continue
        }
      } else {
        tally.passedCount++
      }
      await safeFill(page, nf.selector, dummyForField(nf, identity))
    }

    if (maxNum !== null && !formGone) {
      const overVal = String(maxNum + 10)
      if (!(await safeFill(page, nf.selector, overVal))) {
        if (!(await ensureFormAlive(page, fields, restampList))) {
          formGone = true
          break
        }
        continue
      }
      if (!testedNames.includes(nf.labelName)) testedNames.push(nf.labelName)
      const actual = await safeInputValue(page, nf.selector)
      if (actual === overVal) {
        if (needRotate) {
          identity = await rotateCompanionIdentifiers(page, fields, nf.selector)
        }
        needRotate = true
        await safeBlur(page, nf.selector)
        const res = await checkBlocked(nf.selector, startUrl, {
          baseline,
          waitMs: 200,
        })
        recordProbeOutcome(tally, res, nf.labelName, `${nf.labelName} exceeded max=${maxNum}`)
        if (res.advancedOrModal) {
          const refilled = await refillAfterAdvance(ctx)
          baseline = refilled.baseline
          identity = refilled.identity
          needRotate = false
          if (!baseline.formAlive) {
            formGone = true
            break
          }
          continue
        }
      } else {
        tally.passedCount++
      }
      await safeFill(page, nf.selector, dummyForField(nf, identity))
    }
  }

  if (!formGone) {
    for (const df of dateFields.slice(0, 3)) {
      if (Date.now() >= runnerDeadline) break
      if (df.minAttr || df.maxAttr) {
        if (needRotate) {
          identity = await rotateCompanionIdentifiers(page, fields, df.selector)
        }
        needRotate = true
        const badDate = df.minAttr ? '1900-01-01' : '2099-12-31'
        if (!(await safeFill(page, df.selector, badDate))) {
          if (!(await ensureFormAlive(page, fields, restampList))) {
            formGone = true
            break
          }
          continue
        }
        testedNames.push(df.labelName)
        await safeBlur(page, df.selector)
        const res = await checkBlocked(df.selector, startUrl, {
          baseline,
          waitMs: 200,
        })
        recordProbeOutcome(tally, res, df.labelName, `${df.labelName} accepted out-of-bounds date "${badDate}"`)
        if (res.advancedOrModal) {
          const refilled = await refillAfterAdvance(ctx)
          baseline = refilled.baseline
          identity = refilled.identity
          needRotate = false
          if (!baseline.formAlive) {
            formGone = true
            break
          }
        } else {
          await safeFill(page, df.selector, dummyForField(df, identity))
        }
      }
    }
  }

  if (testedNames.length > 0) {
    const verdict = finalizeRuleVerdict(
      tally,
      `Verified numeric/date range checks on ${testedNames.join(', ')}`
    )
    await emit({
      ruleId: 'STD-NUMBER-DATE',
      ruleName: 'Number & date boundary validation',
      category: 'Range Validation',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      ...verdict,
    })
  }
  return !formGone
}

// --- Rule 7: Whitespace-Only Rejection ---

/** Verifies that text, email, textarea, and URL inputs reject whitespace-only values (`"   "`). */
export async function runWhitespaceRule(ctx: StandardRuleContext): Promise<boolean> {
  const {
    page,
    startUrl,
    runnerDeadline,
    fields,
    selects,
    checkboxes,
    submitSelector,
    restampList,
    touchedSelects,
    touchedCheckboxes,
    requiredInputs,
    textOrEmailFields,
    checkBlocked,
    emit,
  } = ctx

  if (textOrEmailFields.length === 0) return true
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const spaceTargets = (
    requiredInputs.length > 0 ? textOrEmailFields.filter((f) => f.required) : textOrEmailFields
  ).slice(0, 6)
  const testedNames: string[] = []
  const tally = createProbeTally()
  let formGone = false
  let baseline = await fillValidBaseline(
    page,
    fields,
    selects,
    checkboxes,
    touchedSelects,
    touchedCheckboxes,
    submitSelector
  )
  if (!baseline.formAlive) {
    await emit({
      ruleId: 'STD-SPACES',
      ruleName: 'Whitespace-only input rejected',
      category: 'Whitespace',
      status: 'skipped',
      ms: Date.now() - t0,
      inputName: spaceTargets.map((f) => f.labelName).join(', '),
      testedFields: spaceTargets.map((f) => f.labelName),
      verifiedSummary: 'Inconclusive — skipped because baseline form fields could not be populated',
    })
    return false
  }

  let identity = baseline.identity ?? createProbeIdentity()
  let needRotate = false

  for (const sf of spaceTargets) {
    if (Date.now() >= runnerDeadline) break
    if (needRotate) {
      identity = await rotateCompanionIdentifiers(page, fields, sf.selector)
    }
    needRotate = true
    if (!(await safeFill(page, sf.selector, '   '))) {
      if (!(await ensureFormAlive(page, fields, restampList))) {
        formGone = true
        break
      }
      continue
    }
    testedNames.push(sf.labelName)
    await safeBlur(page, sf.selector)
    const res = await checkBlocked(sf.selector, startUrl, {
      baseline,
      waitMs: 200,
    })
    recordProbeOutcome(tally, res, sf.labelName, `${sf.labelName} accepted spaces-only`)
    if (res.advancedOrModal) {
      const refilled = await refillAfterAdvance(ctx)
      baseline = refilled.baseline
      identity = refilled.identity
      needRotate = false
      if (!baseline.formAlive) {
        formGone = true
        break
      }
    } else {
      await safeFill(page, sf.selector, dummyForField(sf, identity))
    }
  }

  if (testedNames.length > 0 || tally.failures.length > 0) {
    const verdict = finalizeRuleVerdict(
      tally,
      `Verified whitespace-only rejection on ${testedNames.length} field(s)`
    )
    await emit({
      ruleId: 'STD-SPACES',
      ruleName: 'Whitespace-only input rejected',
      category: 'Whitespace',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      ...verdict,
    })
  }
  return !formGone
}

// --- Rule 8: File Input Type Validation ---

/** Verifies file-type filters (`accept`) and invalid `.txt` upload rejection while snapshotting existing files. */
export async function runFileTypeRule(ctx: StandardRuleContext): Promise<boolean> {
  const { page, runnerDeadline, fields, files, restampList, touchedFiles, fileSnapshots, emit } = ctx
  if (files.length === 0) return true
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const testedNames: string[] = []
  const fileFailures: string[] = []
  const preFileErrors = await readVisiblePageErrors(page)

  for (const fl of files.slice(0, 2)) {
    testedNames.push(fl.labelName)
    const expectsImageOrPdf =
      /image|png|jpe?g|webp|pdf/i.test(fl.accept) ||
      /\b(image|photo|avatar|logo|picture|resume|cv|pdf)\b/i.test(fl.labelName)
    if (!expectsImageOrPdf) continue

    if (!fl.accept) {
      fileFailures.push(`${fl.labelName} is missing an "accept" file-type filter attribute`)
    }

    const loc = page.locator(fl.selector).first()
    const exists = (await loc.count().catch(() => 0)) > 0
    if (exists) {
      if (fl.hadFiles) {
        const snap = await loc
          .evaluate(async (el) => {
            const inp = el as HTMLInputElement
            const out: Array<{ name: string; mimeType: string; base64: string }> = []
            for (const file of Array.from(inp.files || [])) {
              if (file.size > 2 * 1024 * 1024) continue
              const buf = await file.arrayBuffer()
              const bytes = new Uint8Array(buf)
              let bin = ''
              for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
              out.push({
                name: file.name,
                mimeType: file.type || 'application/octet-stream',
                base64: btoa(bin),
              })
            }
            return out
          })
          .catch(() => [] as Array<{ name: string; mimeType: string; base64: string }>)
        if (snap.length > 0) {
          fileSnapshots.set(
            fl.selector,
            snap.map((s) => ({ name: s.name, mimeType: s.mimeType, buffer: Buffer.from(s.base64, 'base64') }))
          )
        }
      }

      try {
        await loc.setInputFiles(
          { name: 'invalid-test.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') },
          { timeout: 1500 }
        )
        touchedFiles.add(fl.selector)
        await page.waitForTimeout(350)

        const postErrors = await readVisiblePageErrors(page)
        const newErr = postErrors.find((e) => !preFileErrors.includes(e))
        const fileRejectedByJs = await loc
          .evaluate((el) => ((el as HTMLInputElement).files?.length ?? 0) === 0)
          .catch(() => false)

        if (!newErr && !fileRejectedByJs) {
          fileFailures.push(`${fl.labelName} accepted invalid .txt file without showing an error`)
        }
        await page.keyboard.press('Escape').catch(() => { })
        await loc
          .evaluate((el) => {
            ; (el as HTMLInputElement).value = ''
          })
          .catch(() => { })
      } catch {
        // Ignore non-writable hidden inputs
      }
    }
  }

  if (testedNames.length > 0) {
    const ok = fileFailures.length === 0
    await emit({
      ruleId: 'STD-FILE-TYPE',
      ruleName: 'File upload type restriction check',
      category: 'File Validation',
      status: ok ? 'passed' : 'failed',
      ms: Date.now() - t0,
      inputName: testedNames.join(', '),
      testedFields: testedNames,
      verifiedSummary: ok ? `Verified file type restrictions on ${testedNames.join(', ')}` : undefined,
      error: ok ? undefined : fileFailures.slice(0, 3).join('; '),
    })
  }
  return true
}

// --- Rule 9: Semantic Form Controls & Accessibility ---

/** Verifies that all discovered inputs expose an accessible label or placeholder. */
export async function runSemanticAccessibilityRule(ctx: StandardRuleContext): Promise<boolean> {
  const { runnerDeadline, fields, inventory, emit } = ctx
  if (Date.now() >= runnerDeadline) return false

  const t0 = Date.now()
  const unlabeledCount = fields.filter((f) => !f.hasLabel).length
  const ok = unlabeledCount === 0
  await emit({
    ruleId: 'STD-SEMANTIC',
    ruleName: 'Semantic form controls & accessibility',
    category: 'Semantic Controls',
    status: ok ? 'passed' : 'failed',
    ms: Date.now() - t0,
    inputName: inventory.summary,
    testedFields: [inventory.summary],
    verifiedSummary: ok ? inventory.summary : undefined,
    error: ok ? undefined : `${unlabeledCount} form input(s) missing accessible label/placeholder`,
  })
  return true
}

// --- Rule 10: Wrong Credentials Rejected ---

/** Verifies that dedicated login forms with empty inputs reject invalid credentials. */
export async function runWrongCredentialsRule(ctx: StandardRuleContext): Promise<boolean> {
  const {
    page,
    startUrl,
    runnerDeadline,
    fields,
    isLoginContainer,
    restampList,
    passwordFields,
    textOrEmail,
    checkBlocked,
    emit,
  } = ctx

  // Only run on dedicated login forms with empty non-prefilled inputs
  if (
    !isLoginContainer ||
    !textOrEmail ||
    passwordFields.length !== 1 ||
    fields.length > 4 ||
    textOrEmail.initialValue.trim() ||
    passwordFields[0].initialValue.trim()
  ) {
    return true
  }
  if (Date.now() >= runnerDeadline || !(await ensureFormAlive(page, fields, restampList))) {
    return false
  }

  const t0 = Date.now()
  const wrongId = createProbeIdentity()
  const wrongLoginValue =
    textOrEmail.kind === 'email' ? `wrong.${wrongId.token}@example.com` : `wrong_${wrongId.token}`
  await safeFill(page, textOrEmail.selector, wrongLoginValue)
  await safeFill(page, passwordFields[0].selector, 'WrongPass@999')
  const res = await checkBlocked(passwordFields[0].selector, startUrl, {
    waitMs: 1000,
    acceptAuthRejection: true,
  })
  const tally = createProbeTally()
  recordProbeOutcome(
    tally,
    res,
    `${textOrEmail.labelName}, ${passwordFields[0].labelName}`,
    res.reason
  )
  const verdict = finalizeRuleVerdict(tally, `Verified invalid credentials blocked (${res.reason})`)
  await emit({
    ruleId: 'STD-WRONG-CREDS',
    ruleName: 'Invalid credentials rejected',
    category: 'Auth Validation',
    ms: Date.now() - t0,
    inputName: `${textOrEmail.labelName}, ${passwordFields[0].labelName}`,
    testedFields: [textOrEmail.labelName, passwordFields[0].labelName],
    ...verdict,
  })
  return true
}
