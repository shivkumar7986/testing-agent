import type {
  Expect,
  ExportPlanOptions,
  PlaywrightPlan,
  PlaywrightStep,
  RecordedLocator,
  RecordedStep,
  Target,
} from '@testing-agent/shared'
import { lintPlaywrightPlan } from '@testing-agent/ai'
import type { Policy, SecretVault } from '../index'
import { verifyAndHealPlan } from '../verifyPlan'

export interface ExportedPlanResult {
  plan: PlaywrightPlan
  keptSteps: number
  droppedSteps: number
  healedSteps: number
  needsReview: boolean
}

function toTarget(loc?: RecordedLocator): Target | undefined {
  if (!loc) return undefined
  switch (loc.strategy) {
    case 'role':
      return {
        primary: {
          strategy: 'role',
          value: loc.role,
          ...(loc.name ? { name: loc.name } : {}),
        },
        fallbacks: [],
      }
    case 'label':
      return { primary: { strategy: 'label', value: loc.text }, fallbacks: [] }
    case 'testid':
      return { primary: { strategy: 'testid', value: loc.id }, fallbacks: [] }
    case 'css':
      return { primary: { strategy: 'css', value: loc.selector }, fallbacks: [] }
  }
}

function toExpect(s: RecordedStep, target?: Target): Expect {
  let pathname = '/'
  try {
    pathname = new URL(s.url).pathname || '/'
  } catch {
    pathname = '/'
  }
  if (s.expect.kind === 'url_changes') {
    return { type: 'redirect', toPath: pathname }
  }
  if (s.expect.kind === 'text_appears' && s.expect.text && target) {
    return {
      type: 'content_rule',
      target,
      predicate: 'text_contains',
      value: s.expect.text,
    }
  }
  return { type: 'route_check', path: pathname, status: 200 }
}

function mapRecordedStep(s: RecordedStep, idx: number): PlaywrightStep {
  const id = `exp_${String(idx + 1).padStart(3, '0')}`
  const target = toTarget(s.locator)
  const expect = toExpect(s, target)

  if (s.action.type === 'navigate') {
    return {
      id,
      title: `Navigate to ${s.action.path}`,
      op: 'goto',
      value: s.action.path,
      mutates: false,
      expect: { type: 'route_check', path: s.action.path, status: 200 },
    }
  }

  if (s.action.type === 'fill') {
    const val = s.action.valueRef ? `{{${s.action.valueRef.replace(/^secret:/, '')}}}` : s.action.value
    return {
      id,
      title: `Fill ${target?.primary.name || target?.primary.value || 'field'}`,
      op: 'fill',
      target,
      value: val,
      mutates: false,
      expect,
    }
  }

  return {
    id,
    title: `${s.action.type} ${target?.primary.name || target?.primary.value || ''}`.trim(),
    op: 'click',
    target,
    mutates: s.mutating,
    expect,
  }
}

export async function exportRunToPlaywrightPlan(params: {
  summaryTitle: string
  startPath: string
  recordedSteps: RecordedStep[]
  options: ExportPlanOptions
  policy: Policy
  vault?: SecretVault
  storageState?: any
}): Promise<ExportedPlanResult> {
  const eligible = params.recordedSteps.filter((s) => {
    if (s.verdict !== 'met') return false
    if (
      s.action.type === 'finish' ||
      s.action.type === 'standardChecks' ||
      s.action.type === 'hover' ||
      s.action.type === 'scroll' ||
      s.action.type === 'upload'
    ) {
      return false
    }
    if (s.mutating && !params.options.includeMutating) return false
    if (s.action.type !== 'navigate' && !s.locator) return false
    return true
  })

  const navStep: PlaywrightStep = {
    id: 'exp_000',
    title: `Open ${params.startPath || '/'}`,
    op: 'goto',
    value: params.startPath || '/',
    mutates: false,
    expect: { type: 'route_check', path: params.startPath || '/', status: 200 },
  }

  const mapped = eligible.slice(0, 29).map((s, i) => mapRecordedStep(s, i))
  let plan: PlaywrightPlan = {
    summary: params.options.taskName || params.summaryTitle,
    cases: [
      {
        id: 'exported-case-1',
        title: params.options.taskName || params.summaryTitle,
        objective: 'Regression plan exported from Autonomous Browser Agent run',
        expected_outcome: 'All verified steps execute cleanly',
        is_optional: false,
        steps: [navStep, ...mapped],
      },
    ],
  }

  const lintIssues = lintPlaywrightPlan(plan, {
    allowedHost: params.policy.allowedHosts[0] || new URL(params.policy.baseUrl).host,
    readOnly: false,
  })
  if (lintIssues.length > 0) {
    throw new Error(`Exported plan failed lint: ${lintIssues.join('; ')}`)
  }

  let healedSteps = 0
  if (params.vault) {
    const verify = await verifyAndHealPlan(plan, params.policy, params.vault, {
      storageState: params.storageState,
    })
    plan = verify.plan
    healedSteps = verify.healedCount
  }

  const healThreshold = Math.max(3, Math.ceil(eligible.length * 0.25))
  return {
    plan,
    keptSteps: eligible.length,
    droppedSteps: params.recordedSteps.length - eligible.length,
    healedSteps,
    needsReview: healedSteps > healThreshold,
  }
}
