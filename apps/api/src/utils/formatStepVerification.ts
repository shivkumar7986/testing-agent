function describeTarget(target: any): string {
  const p = target?.primary
  if (!p) return 'element'
  if (p.name) return `"${p.name}"`
  if (p.value) return p.value
  return 'element'
}

export function formatExpectedVerification(expected: any): string | null {
  if (!expected || typeof expected !== 'object') return null
  switch (expected.type) {
    case 'route_check':
      return `Verified page loaded ${expected.path || '/'} (HTTP ${expected.status || 200})`
    case 'redirect':
      return `Verified redirect to ${expected.toPath || '/'}`
    case 'heading':
      return `Verified heading "${expected.text || ''}" is visible`
    case 'content_rule': {
      const targetLabel = describeTarget(expected.target)
      if (expected.predicate === 'text_contains' && expected.value) {
        return `Verified "${expected.value}" is displayed`
      }
      if (expected.predicate === 'hidden') {
        return `Verified ${targetLabel} is hidden`
      }
      return `Verified ${targetLabel} is visible`
    }
    default:
      return null
  }
}

const CONFIG_OR_TOOL_CATEGORIES = new Set([
  'secret_missing',
  'policy_blocked',
  'plan_invalid',
  'engine_error',
])

export function classifyFailureSource(
  errorCategory?: string | null,
  errorMessage?: string | null
): 'config_or_tool' | 'website' | null {
  if (!errorCategory && !errorMessage) return null
  if (errorCategory && CONFIG_OR_TOOL_CATEGORIES.has(errorCategory)) {
    return 'config_or_tool'
  }
  if (
    errorMessage &&
    /secret placeholder not configured|missing credential|policy_blocked|browser has been closed/i.test(
      errorMessage
    )
  ) {
    return 'config_or_tool'
  }
  return 'website'
}

export function enrichStepLogsWithPlan(stepLogs: any[], plan?: any) {
  const casesById = new Map<string, any>()
  const stepsById = new Map<string, any>()

  if (plan?.cases) {
    for (const c of plan.cases) {
      casesById.set(c.id, c)
      if (Array.isArray(c.steps)) {
        for (const s of c.steps) {
          stepsById.set(s.id, s)
        }
      }
    }
  }

  return stepLogs.map((l) => {
    if (l.caseId === '00000000-0000-4000-8000-000000000001') {
      const resp = (l.responseSummary as Record<string, any> | null) || null
      const verifiedSummary = l.status === 'passed' ? resp?.verifiedSummary || null : null
      const failureSource =
        l.status === 'failed'
          ? classifyFailureSource(l.errorCategory, l.errorMessage)
          : null
      return {
        ...l,
        action: l.checkPerformed,
        caseTitle: 'Form & Auth Validation Standards',
        caseExpectedOutcome: 'Automated standard form, security, and accessibility checks',
        verifiedSummary,
        failureSource,
      }
    }

    const planCase = casesById.get(l.caseId)
    const planStep = stepsById.get(l.stepId)
    const verifiedSummary =
      l.status === 'passed' ? formatExpectedVerification(planStep?.expected) : null
    const failureSource =
      l.status === 'failed'
        ? classifyFailureSource(l.errorCategory, l.errorMessage)
        : null
    return {
      ...l,
      action: l.checkPerformed,
      caseTitle: planCase?.title || l.caseTitle || 'Test Case',
      caseExpectedOutcome: planCase?.expectedOutcome || null,
      stepTarget: planStep?.target ?? null,
      stepExpected: planStep?.expected ?? null,
      verifiedSummary,
      failureSource,
    }
  })
}

