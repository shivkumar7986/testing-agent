// Builds an executive 4-sheet QA workbook (.xlsx) from run execution data using ExcelJS.
// Main entry point: buildExcelReportWorkbook.
import ExcelJS from 'exceljs'
import type {
  AgentAction,
  AgentExpect,
  ChecklistItem,
  RecordedStep,
  ReportSummary,
  SiteInfoSummary,
  TestScope,
} from '@testing-agent/shared'

// --- Types & Constants ---

export interface ExcelRunInput {
  id: string
  runNumber: number
  mode: string
  status: string
  goal?: string | null
  terminationReason?: string | null
  testScope?: unknown
  recordedSteps?: unknown
  startedAt?: Date | string | null
  finishedAt?: Date | string | null
  durationMs?: number | null
  task?: {
    title?: string | null
    prompt?: string | null
    priority?: string | null
    configVersion?: number | null
    website?: {
      name?: string | null
      baseUrl?: string | null
      environment?: string | null
    } | null
  } | null
  triggeredBy?: {
    name?: string | null
    email?: string | null
  } | null
  report?: {
    passRate?: number | null
    summary?: unknown
  } | null
  plan?: {
    cases?: Array<{
      id: string
      title: string
      objective?: string | null
      expectedOutcome?: string | null
      steps?: Array<{
        action: string
        target?: unknown
        expected?: unknown
      }>
    }>
  } | null
  caseResults?: Array<{
    id: string
    caseId: string
    status: string
    durationMs?: number | null
  }>
  stepLogs?: Array<{
    id: string
    caseId: string
    stepId: string
    status: string
    startedAt?: Date | string | null
    endedAt?: Date | string | null
    durationMs?: number | null
    checkPerformed?: string | null
    requestSummary?: unknown
    responseSummary?: unknown
    errorCategory?: string | null
    errorMessage?: string | null
  }>
  findings?: Array<{
    id: string
    stepId?: string | null
    category: string
    severity: string
    title: string
    detail: string
    evidence?: string | null
    checklistItemId?: string | null
    trackedIssue?: {
      id: string
      status: string
      fixedInRunNumber?: number | null
    } | null
  }>
}

export interface ExcelWorkbookResult {
  buffer: Buffer
  filename: string
}

type TestCaseStatus = 'Passed' | 'Failed' | 'Blocked' | 'Not Run'
type PriorityLabel = 'High' | 'Medium' | 'Low'
type SeverityLabel = 'Critical' | 'Major' | 'Minor' | 'Trivial'
type DefectStatusLabel = 'Open' | 'In Progress' | 'Fixed' | 'Closed' | 'Reopened'

interface NormalizedTestCaseRow {
  tcId: string
  module: string
  scenario: string
  title: string
  preconditions: string
  testSteps: string
  testData: string
  expectedResult: string
  actualResult: string
  status: TestCaseStatus
  priority: PriorityLabel
  severity: SeverityLabel
  tester: string
  executionDate: string
  remarks: string
  sourceItemId?: string
  sourceCaseId?: string
  evidenceStepIds: string[]
  stepNotes: string
}

interface NormalizedDefectRow {
  defectId: string
  relatedTcId: string
  title: string
  stepsToReproduce: string
  expectedResult: string
  actualResult: string
  severity: SeverityLabel
  priority: PriorityLabel
  status: DefectStatusLabel
  assignedTo: string
  reportedDate: string
  fixedVersion: string
  retestResult: TestCaseStatus
}

interface BadgeStyle {
  fillArgb: string
  fontArgb: string
}

const PALETTE = {
  navy: 'FF1B365D',
  subHeaderBg: 'FF2E6DA4',
  tintBlue: 'FFEBF3FA',
  white: 'FFFFFFFF',
  zebra: 'FFF8FAFC',
  borderSubtle: 'FFD9E2EC',
  mutedText: 'FF475569',
  bodyText: 'FF1E293B',
} as const

const BADGE_STYLES: Record<string, BadgeStyle> = {
  Passed: { fillArgb: 'FFE6F4EA', fontArgb: 'FF1E7E34' },
  Fixed: { fillArgb: 'FFE6F4EA', fontArgb: 'FF1E7E34' },
  Closed: { fillArgb: 'FFE6F4EA', fontArgb: 'FF1E7E34' },
  Low: { fillArgb: 'FFE6F4EA', fontArgb: 'FF1E7E34' },
  Failed: { fillArgb: 'FFFCE8E6', fontArgb: 'FFC5221F' },
  Critical: { fillArgb: 'FFFCE8E6', fontArgb: 'FFC5221F' },
  High: { fillArgb: 'FFFCE8E6', fontArgb: 'FFC5221F' },
  Reopened: { fillArgb: 'FFFCE8E6', fontArgb: 'FFC5221F' },
  Blocked: { fillArgb: 'FFFEF7E0', fontArgb: 'FFB06000' },
  Major: { fillArgb: 'FFFEF7E0', fontArgb: 'FFB06000' },
  Medium: { fillArgb: 'FFFEF7E0', fontArgb: 'FFB06000' },
  'In Progress': { fillArgb: 'FFFEF7E0', fontArgb: 'FFB06000' },
  Minor: { fillArgb: 'FFFFF8E1', fontArgb: 'FF8D6E00' },
  'Not Run': { fillArgb: 'FFF1F5F9', fontArgb: 'FF475569' },
  Open: { fillArgb: 'FFF1F5F9', fontArgb: 'FF475569' },
  Trivial: { fillArgb: 'FFF1F5F9', fontArgb: 'FF475569' },
}

const AREA_CODE_MAP: Record<string, string> = {
  forms: 'FORMS',
  auth: 'AUTH',
  layout: 'LAYOUT',
  media_links: 'MEDIA',
  search_filter_sort: 'SEARCH',
  pagination: 'PAGE',
  tabs_accordions: 'TABS',
  overlays: 'OVERLAY',
  navigation: 'NAV',
  content: 'CONTENT',
  form_validation: 'FORMVAL',
  form_submit: 'FORMSUB',
  destructive: 'DESTRUCT',
  other: 'GENERAL',
}

const MODULE_NAME_MAP: Record<string, string> = {
  forms: 'Forms',
  auth: 'Authentication',
  layout: 'Layout & Structure',
  media_links: 'Media & Links',
  search_filter_sort: 'Search, Filter & Sort',
  pagination: 'Pagination',
  tabs_accordions: 'Tabs & Accordions',
  overlays: 'Modals & Overlays',
  navigation: 'Navigation',
  content: 'Content & Data',
  form_validation: 'Form Validation',
  form_submit: 'Form Submission',
  other: 'General',
}

const SEVERITY_RANK: Record<SeverityLabel, number> = {
  Critical: 0,
  Major: 1,
  Minor: 2,
  Trivial: 3,
}

const SENSITIVE_FIELD_RE = /pass|pwd|otp|code|token|secret|cvv|card|pin|auth|api.?key/i
const SENSITIVE_PLACEHOLDER_RE = /^(\[secret\]|\[redacted\]|\[hidden\]|\*+|•+|secret:.*)$/i
const UNDETECTED_TECH_VALUES = new Set(['not exposed', 'not detected', 'hybrid / unknown', 'unknown', ''])

const THIN_DATA_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
  left: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
  bottom: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
  right: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
}

const HEADER_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: PALETTE.navy } },
  left: { style: 'thin', color: { argb: PALETTE.subHeaderBg } },
  bottom: { style: 'medium', color: { argb: PALETTE.navy } },
  right: { style: 'thin', color: { argb: PALETTE.subHeaderBg } },
}

// --- Helpers ---

// Masks secret references, credentials, and sensitive tokens with [secret].
export function redactSecrets(input?: string | null): string {
  if (!input) return ''
  let text = String(input)
  text = text.replace(/\{\{secret:[^}]+\}\}/gi, '[secret]')
  text = text.replace(/secret:[a-zA-Z0-9_.-]+/gi, '[secret]')
  text = text.replace(
    /(Filled(?:\s+OTP)?\s+"([^"]+)")\s*(?:\(([^)]*)\)|=\s*"([^"]*)"|=\s*'([^']*)'|with\s+"([^"]*)")/gi,
    (match, prefix: string, label: string) =>
      SENSITIVE_FIELD_RE.test(label) ? `${prefix} ([secret])` : match
  )
  text = text.replace(
    /((?:password|passwd|pwd|otp|verification\s*code|passcode|token|secret|cvv|card\s*number|api_key|apikey)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    '$1[secret]'
  )
  return text
}

// Sanitizes a website name into a safe lowercase filename slug.
function sanitizeFilenameSlug(raw?: string | null): string {
  const cleaned = (raw || 'website')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'website'
}

// Formats a timestamp into YYYY-MM-DD, falling back to today's UTC date.
function formatYmdDate(raw?: Date | string | null): string {
  if (raw) {
    const parsed = raw instanceof Date ? raw : new Date(raw)
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10)
    }
  }
  return new Date().toISOString().slice(0, 10)
}

// Formats duration milliseconds into a compact human-readable label.
function formatDurationLabel(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'N/A'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

// Title-cases environment codes with uppercase handling for QA.
function formatEnvironmentLabel(env?: string | null): string {
  const key = (env || 'staging').trim().toLowerCase()
  if (key === 'qa') return 'QA'
  if (!key) return 'Staging'
  return key.charAt(0).toUpperCase() + key.slice(1)
}

// Maps raw checklist/case statuses into the standardized 4-value QA status.
function mapTestCaseStatus(raw?: string | null): TestCaseStatus {
  const val = (raw || '').trim().toLowerCase()
  if (val === 'passed' || val === 'pass' || val === 'ok') return 'Passed'
  if (val === 'failed' || val === 'fail' || val === 'error') return 'Failed'
  if (val === 'blocked') return 'Blocked'
  return 'Not Run'
}

// Maps raw finding severity strings into the standardized 4-tier Defect severity.
function mapSeverityLabel(raw?: string | null): SeverityLabel {
  const val = (raw || '').trim().toLowerCase()
  if (val === 'critical') return 'Critical'
  if (val === 'major' || val === 'high') return 'Major'
  if (val === 'minor' || val === 'medium') return 'Minor'
  return 'Trivial'
}

// Maps severity or risk to a standardized Priority label.
function mapPriorityFromSeverity(severity: SeverityLabel): PriorityLabel {
  if (severity === 'Critical' || severity === 'Major') return 'High'
  if (severity === 'Minor') return 'Medium'
  return 'Low'
}

// Maps tracked issue lifecycle state to a Defect Report status.
function mapDefectStatus(trackedStatus?: string | null): DefectStatusLabel {
  const val = (trackedStatus || '').trim().toLowerCase()
  if (val === 'fixed') return 'Fixed'
  if (val === 'regressed') return 'Reopened'
  if (val === 'ignored') return 'Closed'
  if (val === 'in_progress') return 'In Progress'
  return 'Open'
}

// Builds a readable area token for TC_<AREA>_001 identifiers.
function buildAreaToken(area?: string | null, kind?: string | null): string {
  const key = (area || '').trim().toLowerCase()
  if (key && key !== 'other' && AREA_CODE_MAP[key]) {
    return AREA_CODE_MAP[key]
  }
  const kindKey = (kind || '').trim().toLowerCase()
  if (kindKey && kindKey !== 'other' && AREA_CODE_MAP[kindKey]) {
    return AREA_CODE_MAP[kindKey]
  }
  const fallback = (key || kindKey || 'GENERAL').toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  return fallback.slice(0, 10) || 'GENERAL'
}

// Converts an internal area/kind slug into a readable Module column label.
function formatModuleName(area?: string | null, kind?: string | null): string {
  const key = (area || '').trim().toLowerCase()
  if (key && key !== 'other' && MODULE_NAME_MAP[key]) return MODULE_NAME_MAP[key]
  const kindKey = (kind || '').trim().toLowerCase()
  if (kindKey && kindKey !== 'other' && MODULE_NAME_MAP[kindKey]) return MODULE_NAME_MAP[kindKey]
  if (key && MODULE_NAME_MAP[key]) return MODULE_NAME_MAP[key]
  return 'General'
}

// Translates an AgentExpect object into a human-readable expected outcome sentence.
function describeExpectation(expect?: Partial<AgentExpect> | null): string {
  if (!expect?.kind) return ''
  const text = redactSecrets(expect.text)
  const map: Record<string, string> = {
    url_changes: 'Page navigates to the expected destination URL.',
    dialog_opens: 'Expected dialog or modal opens.',
    dialog_closes: 'Active dialog closes cleanly.',
    text_appears: text ? `Expected text "${text}" is visible.` : 'Expected confirmation message appears.',
    text_disappears: text ? `Text "${text}" disappears.` : 'Previous status/error text clears.',
    rows_change: 'List or table data updates as expected.',
    state_toggles: 'Target control state updates.',
    validation_error: 'Appropriate form validation message is displayed.',
    no_change: 'Page state remains stable without unintended changes.',
  }
  return map[expect.kind] || `Expected outcome: ${expect.kind.replace(/_/g, ' ')}.`
}

// Formats a single structured AgentAction into a readable step instruction.
function formatRecordedAction(action?: Partial<AgentAction> | null): string {
  if (!action?.type) return ''
  switch (action.type) {
    case 'click':
      return `Click element ${action.agentId || ''}`.trim()
    case 'fill':
      return `Enter ${action.valueRef || SENSITIVE_PLACEHOLDER_RE.test(action.value || '') ? '[secret]' : redactSecrets(action.value || 'input')} into ${action.agentId || 'field'}`
    case 'select':
      return `Select "${redactSecrets(action.option)}" in ${action.agentId || 'dropdown'}`
    case 'check':
      return `${action.checked ? 'Check' : 'Uncheck'} ${action.agentId || 'checkbox'}`
    case 'upload':
      return `Upload ${action.fileKind || 'file'} to ${action.agentId || 'input'}`
    case 'hover':
      return `Hover over ${action.agentId || 'element'}`
    case 'press':
      return `Press key "${action.key || 'Enter'}"`
    case 'scroll':
      return `Scroll ${action.direction || 'down'}`
    case 'navigate':
      return `Navigate to ${action.path || '/'}`
    case 'goBack':
      return 'Navigate back to previous page'
    case 'standardChecks':
      return `Run form validation checks on ${action.formAgentId || 'form'}`
    case 'request_credentials':
      return `Provide ${action.purpose || 'login'} credentials`
    case 'request_otp':
      return 'Submit OTP verification code'
    case 'wait':
      return 'Wait for page update'
    case 'finish':
      return redactSecrets(action.summary) || 'Complete flow verification'
    default:
      return String(action.type)
  }
}

// Extracts Field: Value test-data pairs from action text strings with strict secret masking.
function extractTestDataFromActionText(actionText: string, out: string[]): void {
  const cleaned = actionText.replace(/^step_\d+:\s*/i, '').trim()

  const otpMatch = cleaned.match(/^Filled\s+OTP\s+"([^"]+)"/i)
  if (otpMatch) {
    out.push(`${otpMatch[1]}: [secret]`)
    return
  }

  const fillMatch = cleaned.match(
    /^Filled\s+"([^"]+)"\s*(?:\(([^)]*)\)|=\s*"([^"]*)"|=\s*'([^']*)'|with\s+"([^"]*)")?/i
  )
  if (fillMatch) {
    const label = fillMatch[1]
    const rawVal = (fillMatch[2] ?? fillMatch[3] ?? fillMatch[4] ?? fillMatch[5] ?? '')
      .replace(/^"|"$/g, '')
      .trim()
    const masked =
      !rawVal ||
        SENSITIVE_FIELD_RE.test(label) ||
        SENSITIVE_PLACEHOLDER_RE.test(rawVal)
        ? '[secret]'
        : redactSecrets(rawVal)
    out.push(`${label}: ${masked}`)
    return
  }

  const selectMatch = cleaned.match(/^Selected\s+"([^"]+)"\s+(?:in|on|for)\s+"([^"]+)"/i)
  if (selectMatch) {
    const val = SENSITIVE_FIELD_RE.test(selectMatch[2]) ? '[secret]' : redactSecrets(selectMatch[1])
    out.push(`${selectMatch[2]}: ${val}`)
  }
}

// Calculates row height from wrapped line count across cells, capped at Excel's 409pt limit.
function calculateRowHeight(values: string[], colWidths: number[], minHeight = 22): number {
  let maxLines = 1
  for (let i = 0; i < values.length; i += 1) {
    const text = values[i] || ''
    if (!text) continue
    const width = Math.max(8, (colWidths[i] || 18) - 2)
    const segments = text.split(/\r?\n/)
    let lines = 0
    for (const seg of segments) {
      lines += Math.max(1, Math.ceil(seg.length / width))
    }
    if (lines > maxLines) maxLines = lines
  }
  return Math.min(409, Math.max(minHeight, maxLines * 14.5 + 8))
}

// Applies consistent status/severity/priority pill fill and font colors to a cell.
function applyBadgeStyle(cell: ExcelJS.Cell, label: string): void {
  const badge = BADGE_STYLES[label]
  if (!badge) return
  cell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: badge.fillArgb },
  }
  cell.font = {
    name: 'Calibri',
    size: 10.5,
    bold: true,
    color: { argb: badge.fontArgb },
  }
}

// Applies Excel list dropdown validation on a bounded cell range (never whole columns).
function applyBoundedListValidation(
  ws: ExcelJS.Worksheet,
  colIdx: number,
  startRow: number,
  endRow: number,
  options: string[]
): void {
  const formula = `"${options.join(',')}"`
  for (let r = startRow; r <= endRow; r += 1) {
    ws.getCell(r, colIdx).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [formula],
    }
  }
}

// Applies bounded cellIs conditional formatting rules so dropdown edits recolor live in Excel.
function applyBadgeConditionalFormatting(
  ws: ExcelJS.Worksheet,
  colLetter: string,
  startRow: number,
  endRow: number,
  values: string[]
): void {
  const rules: ExcelJS.ConditionalFormattingRule[] = values
    .filter((v) => Boolean(BADGE_STYLES[v]))
    .map((val, idx) => {
      const style = BADGE_STYLES[val]
      return {
        type: 'cellIs',
        operator: 'equal',
        priority: idx + 1,
        formulae: [`"${val}"`],
        style: {
          fill: {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: style.fillArgb },
            bgColor: { argb: style.fillArgb },
          },
          font: {
            color: { argb: style.fontArgb },
            bold: true,
          },
        },
      }
    })

  if (rules.length === 0) return
  ws.addConditionalFormatting({
    ref: `${colLetter}${startRow}:${colLetter}${endRow}`,
    rules,
  })
}

// --- Data Normalization ---

// Extracts autonomous stepId string from requestSummary or stepLog.stepId.
function getLogAutoStepId(log: NonNullable<ExcelRunInput['stepLogs']>[number]): string | null {
  const req = (log.requestSummary || {}) as Record<string, unknown>
  if (typeof req.autonomousStepId === 'string' && req.autonomousStepId.trim()) {
    return req.autonomousStepId.trim()
  }
  return log.stepId || null
}

// Compiles human-readable numbered step lines and test data from linked logs and recorded steps.
function compileStepsAndData(
  logs: NonNullable<ExcelRunInput['stepLogs']>,
  recordedSteps: RecordedStep[],
  fallbackScenarios: string[]
): { stepsText: string; testDataText: string; expectationsText: string; actualText: string } {
  const stepLines: string[] = []
  const dataLines: string[] = []
  const expectLines: string[] = []
  const actualLines: string[] = []

  for (const log of logs) {
    const req = (log.requestSummary || {}) as Record<string, unknown>
    const resp = (log.responseSummary || {}) as Record<string, unknown>
    const actions = Array.isArray(req.actions)
      ? req.actions.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      : []

    if (actions.length > 0) {
      for (const act of actions) {
        stepLines.push(redactSecrets(act))
        extractTestDataFromActionText(act, dataLines)
      }
    } else if (log.checkPerformed) {
      stepLines.push(redactSecrets(log.checkPerformed))
    }

    const expDesc = describeExpectation(req.expect as Partial<AgentExpect> | undefined)
    if (expDesc && !expectLines.includes(expDesc)) expectLines.push(expDesc)

    const detail =
      (typeof resp.detail === 'string' && resp.detail.trim()) ||
      (typeof resp.verifiedSummary === 'string' && resp.verifiedSummary.trim()) ||
      log.errorMessage ||
      ''
    if (detail) {
      const cleanDetail = redactSecrets(detail)
      if (!actualLines.includes(cleanDetail)) actualLines.push(cleanDetail)
    }
  }

  for (const rec of recordedSteps) {
    if (stepLines.length === 0) {
      const formatted = formatRecordedAction(rec.action)
      if (formatted) stepLines.push(formatted)
    }
    if (rec.action?.type === 'fill') {
      const val =
        rec.action.valueRef || SENSITIVE_PLACEHOLDER_RE.test(rec.action.value || '')
          ? '[secret]'
          : redactSecrets(rec.action.value || '')
      if (val) {
        const entry = `${rec.action.agentId || 'Input'}: ${val}`
        if (!dataLines.includes(entry)) dataLines.push(entry)
      }
    } else if (rec.action?.type === 'select') {
      const entry = `${rec.action.agentId || 'Select'}: ${redactSecrets(rec.action.option)}`
      if (!dataLines.includes(entry)) dataLines.push(entry)
    }
    const expDesc = describeExpectation(rec.expect)
    if (expDesc && !expectLines.includes(expDesc)) expectLines.push(expDesc)
  }

  if (stepLines.length === 0 && fallbackScenarios.length > 0) {
    fallbackScenarios.forEach((s) => stepLines.push(redactSecrets(s)))
  }
  if (expectLines.length === 0 && fallbackScenarios.length > 0) {
    fallbackScenarios.forEach((s) => expectLines.push(redactSecrets(s)))
  }

  const numberedSteps = stepLines.map((line, i) => `${i + 1}. ${line}`).join('\n') || '1. Execute check'
  const uniqueData = Array.from(new Set(dataLines))
  const numberedExpect =
    expectLines.map((line, i) => `${i + 1}. ${line}`).join('\n') || 'Feature works cleanly without errors.'

  return {
    stepsText: numberedSteps,
    testDataText: uniqueData.length > 0 ? uniqueData.join('\n') : 'N/A',
    expectationsText: numberedExpect,
    actualText: actualLines.join('\n'),
  }
}

// Normalizes autonomous testScope items or planned caseResults into Sheet 2 rows.
function buildNormalizedTestCases(run: ExcelRunInput): NormalizedTestCaseRow[] {
  const scope = (run.testScope || null) as Partial<TestScope> | null
  const scopeItems = Array.isArray(scope?.items) ? (scope.items as ChecklistItem[]) : []
  const recordedSteps = Array.isArray(run.recordedSteps) ? (run.recordedSteps as RecordedStep[]) : []
  const stepLogs = Array.isArray(run.stepLogs) ? run.stepLogs : []
  const tester = run.triggeredBy?.name?.trim() || 'Testing Agent'
  const executionDate = formatYmdDate(run.finishedAt || run.startedAt)
  const baseUrl = run.task?.website?.baseUrl || ''
  const startPath = scope?.startPath || '/'
  const defaultPriority: PriorityLabel =
    run.task?.priority === 'high' ? 'High' : run.task?.priority === 'low' ? 'Low' : 'Medium'

  // Planned run path when caseResults exist and no autonomous checklist items are present
  if (scopeItems.length === 0 && Array.isArray(run.caseResults) && run.caseResults.length > 0) {
    const planCasesById = new Map((run.plan?.cases || []).map((c) => [c.id, c]))
    return run.caseResults.map((cr, idx) => {
      const planCase = planCasesById.get(cr.caseId)
      const linkedLogs = stepLogs.filter((l) => l.caseId === cr.caseId)
      const planSteps = (planCase?.steps || []).map((s) => redactSecrets(s.action))
      const compiled = compileStepsAndData(linkedLogs, [], planSteps)
      const status = mapTestCaseStatus(cr.status)
      const expected = redactSecrets(planCase?.expectedOutcome) || compiled.expectationsText
      const actual = status === 'Not Run' ? '' : compiled.actualText || `Status: ${status}`

      return {
        tcId: `TC_CASE_${String(idx + 1).padStart(3, '0')}`,
        module: redactSecrets(planCase?.title) || run.task?.title || 'Planned Suite',
        scenario: redactSecrets(planCase?.objective || planCase?.title) || 'Execute planned test case',
        title: redactSecrets(planCase?.title) || `Test Case ${idx + 1}`,
        preconditions: baseUrl ? `Target: ${baseUrl}` : 'Target application reachable',
        testSteps: compiled.stepsText,
        testData: compiled.testDataText,
        expectedResult: expected,
        actualResult: actual,
        status,
        priority: defaultPriority,
        severity: status === 'Failed' ? 'Major' : 'Minor',
        tester,
        executionDate,
        remarks: '',
        sourceCaseId: cr.caseId,
        evidenceStepIds: linkedLogs.map((l) => l.stepId),
        stepNotes: `${linkedLogs.length} step(s)${cr.durationMs ? `, ${formatDurationLabel(cr.durationMs)}` : ''}`,
      }
    })
  }

  // Autonomous run path (with 1-row fallback if scopeItems is empty)
  const items: ChecklistItem[] =
    scopeItems.length > 0
      ? scopeItems
      : [
        {
          id: 'default-goal',
          area: 'other',
          kind: 'other',
          title: run.goal || run.task?.prompt || run.task?.title || 'Autonomous QA Execution',
          scenarios: [run.goal || run.task?.title || 'Verify target application flow'],
          risk: 'safe',
          status:
            run.status === 'passed'
              ? 'passed'
              : run.status === 'failed' || run.status === 'error'
                ? 'failed'
                : 'pending',
          evidenceStepIds: [],
        },
      ]

  const recordedById = new Map(recordedSteps.map((r) => [r.stepId, r]))
  const assumptions = Array.isArray(scope?.assumptions)
    ? scope.assumptions.slice(0, 2).map((a) => redactSecrets(a)).join('; ')
    : ''

  return items.map((item, idx) => {
    const areaToken = buildAreaToken(item.area, item.kind)
    const tcId = `TC_${areaToken}_${String(idx + 1).padStart(3, '0')}`
    const evidenceSet = new Set(Array.isArray(item.evidenceStepIds) ? item.evidenceStepIds : [])
    const linkedLogs =
      scopeItems.length === 0
        ? stepLogs
        : stepLogs.filter((log) => {
          const req = (log.requestSummary || {}) as Record<string, unknown>
          if (req.checklistItemId === item.id) return true
          const autoId = getLogAutoStepId(log)
          return Boolean(autoId && evidenceSet.has(autoId)) || evidenceSet.has(log.stepId)
        })

    const linkedRecorded = Array.from(evidenceSet)
      .map((id) => recordedById.get(id))
      .filter((r): r is RecordedStep => Boolean(r))

    const scenarios = Array.isArray(item.scenarios) ? item.scenarios : []
    const compiled = compileStepsAndData(linkedLogs, linkedRecorded, scenarios)
    const status = mapTestCaseStatus(item.status)
    const priority: PriorityLabel =
      item.kind === 'auth' || item.kind === 'form_submit' || item.risk === 'destructive'
        ? 'High'
        : defaultPriority
    const severity: SeverityLabel =
      status === 'Failed'
        ? item.kind === 'auth' || item.kind === 'form_submit'
          ? 'Critical'
          : 'Major'
        : item.risk === 'mutating' || item.kind === 'form_validation'
          ? 'Major'
          : 'Minor'

    const preconditionParts = [
      `Target: ${baseUrl ? `${baseUrl.replace(/\/+$/, '')}${startPath}` : startPath}`,
      assumptions || null,
    ].filter(Boolean)

    const noteText = redactSecrets(item.note)
    // Preserve executed step outcomes and notes on partial/in_progress items; leave genuinely unexecuted rows blank
    const hasExecutionEvidence = linkedLogs.length > 0 || Boolean(noteText)
    const actualResult =
      status === 'Not Run' && !hasExecutionEvidence
        ? ''
        : [noteText, compiled.actualText].filter(Boolean).join('\n') || `Status: ${status}`

    return {
      tcId,
      module: formatModuleName(item.area, item.kind),
      scenario: redactSecrets(scenarios[0] || item.title),
      title: redactSecrets(item.title),
      preconditions: preconditionParts.join(' | '),
      testSteps: compiled.stepsText,
      testData: compiled.testDataText,
      expectedResult: compiled.expectationsText,
      actualResult,
      status,
      priority,
      severity,
      tester,
      executionDate,
      remarks: noteText,
      sourceItemId: item.id,
      evidenceStepIds: Array.from(evidenceSet),
      stepNotes: `${linkedLogs.length} step(s)${noteText ? ` — ${noteText}` : ''}`,
    }
  })
}

// Resolves a finding to its matching Sheet 2 TC ID via checklistItemId or stepId linkage.
function resolveFindingRelatedTcId(
  finding: NonNullable<ExcelRunInput['findings']>[number],
  testCases: NormalizedTestCaseRow[],
  stepLogs: NonNullable<ExcelRunInput['stepLogs']>
): string {
  if (finding.checklistItemId) {
    const byItem = testCases.find((tc) => tc.sourceItemId === finding.checklistItemId)
    if (byItem) return byItem.tcId
  }

  if (finding.stepId) {
    const matchedLog = stepLogs.find((l) => getLogAutoStepId(l) === finding.stepId || l.stepId === finding.stepId)
    if (matchedLog) {
      const req = (matchedLog.requestSummary || {}) as Record<string, unknown>
      if (typeof req.checklistItemId === 'string') {
        const byItem = testCases.find((tc) => tc.sourceItemId === req.checklistItemId)
        if (byItem) return byItem.tcId
      }
      const byCase = testCases.find((tc) => tc.sourceCaseId === matchedLog.caseId)
      if (byCase) return byCase.tcId
    }

    const byEvidence = testCases.find((tc) => tc.evidenceStepIds.includes(finding.stepId!))
    if (byEvidence) return byEvidence.tcId
  }

  return 'N/A'
}

// Compiles numbered reproduction steps leading up to a finding and appends the page URL.
function buildStepsToReproduce(
  finding: NonNullable<ExcelRunInput['findings']>[number],
  stepLogs: NonNullable<ExcelRunInput['stepLogs']>,
  fallbackUrl: string
): string {
  const stepIdx = finding.stepId
    ? stepLogs.findIndex((l) => getLogAutoStepId(l) === finding.stepId || l.stepId === finding.stepId)
    : -1
  const sliceEnd = stepIdx >= 0 ? stepIdx + 1 : Math.min(stepLogs.length, 5)
  const relevantLogs = stepLogs.slice(Math.max(0, sliceEnd - 5), sliceEnd)

  const lines: string[] = []
  for (const log of relevantLogs) {
    const req = (log.requestSummary || {}) as Record<string, unknown>
    const actions = Array.isArray(req.actions)
      ? req.actions.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      : []
    if (actions.length > 0) {
      actions.forEach((a) => lines.push(redactSecrets(a)))
    } else if (log.checkPerformed) {
      lines.push(redactSecrets(log.checkPerformed))
    }
  }

  const matchedLog = stepIdx >= 0 ? stepLogs[stepIdx] : undefined
  const reqSummary = (matchedLog?.requestSummary || {}) as Record<string, unknown>
  const pageUrl =
    (typeof reqSummary.postUrl === 'string' && reqSummary.postUrl) ||
    (typeof reqSummary.preUrl === 'string' && reqSummary.preUrl) ||
    fallbackUrl

  if (lines.length === 0) {
    lines.push(`Navigate to ${pageUrl || '/'}`)
    lines.push(`Observe issue: ${redactSecrets(finding.title)}`)
  }

  const numbered = lines.map((line, idx) => `${idx + 1}. ${line}`).join('\n')
  return pageUrl ? `${numbered}\nPage URL: ${pageUrl}` : numbered
}

// Derives a concise expected outcome statement for a finding based on category and step expectation.
function buildDefectExpectedResult(
  category: string,
  matchedLog?: NonNullable<ExcelRunInput['stepLogs']>[number]
): string {
  const req = (matchedLog?.requestSummary || {}) as Record<string, unknown>
  const stepExpect = describeExpectation(req.expect as Partial<AgentExpect> | undefined)
  if (stepExpect) return stepExpect

  if (category === 'console_network') {
    return 'All network requests and console scripts should complete cleanly with HTTP 2xx and zero errors.'
  }
  if (category === 'form_validation') {
    return 'Form validation should reject invalid inputs clearly and submit valid inputs without errors.'
  }
  if (category === 'ui_accessibility') {
    return 'UI elements should render cleanly with proper semantic structure and no clipping.'
  }
  return 'The application feature should function as expected without blocking defects.'
}

// Sorts run findings by severity priority (Critical -> Major -> Minor -> Trivial) and assigns BUG_001+.
function buildNormalizedDefects(
  run: ExcelRunInput,
  testCases: NormalizedTestCaseRow[]
): NormalizedDefectRow[] {
  const findings = Array.isArray(run.findings) ? run.findings : []
  const stepLogs = Array.isArray(run.stepLogs) ? run.stepLogs : []
  const reportedDate = formatYmdDate(run.finishedAt || run.startedAt)
  const fallbackUrl = run.task?.website?.baseUrl || '/'

  const mapped = findings.map((f, originalIdx) => {
    const severity = mapSeverityLabel(f.severity)
    const priority = mapPriorityFromSeverity(severity)
    const status = mapDefectStatus(f.trackedIssue?.status)
    const matchedLog = f.stepId
      ? stepLogs.find((l) => getLogAutoStepId(l) === f.stepId || l.stepId === f.stepId)
      : undefined
    const fixedVersion = f.trackedIssue?.fixedInRunNumber ? `Run #${f.trackedIssue.fixedInRunNumber}` : ''

    return {
      originalIdx,
      severityRank: SEVERITY_RANK[severity],
      relatedTcId: resolveFindingRelatedTcId(f, testCases, stepLogs),
      title: redactSecrets(f.title),
      stepsToReproduce: buildStepsToReproduce(f, stepLogs, fallbackUrl),
      expectedResult: buildDefectExpectedResult(f.category, matchedLog),
      actualResult: redactSecrets(f.detail),
      severity,
      priority,
      status,
      assignedTo: 'Unassigned',
      reportedDate,
      fixedVersion,
      retestResult: (status === 'Fixed' ? 'Passed' : 'Not Run') as TestCaseStatus,
    }
  })

  mapped.sort((a, b) => a.severityRank - b.severityRank || a.originalIdx - b.originalIdx)

  return mapped.map((row, idx) => ({
    defectId: `BUG_${String(idx + 1).padStart(3, '0')}`,
    relatedTcId: row.relatedTcId,
    title: row.title,
    stepsToReproduce: row.stepsToReproduce,
    expectedResult: row.expectedResult,
    actualResult: row.actualResult,
    severity: row.severity,
    priority: row.priority,
    status: row.status,
    assignedTo: row.assignedTo,
    reportedDate: row.reportedDate,
    fixedVersion: row.fixedVersion,
    retestResult: row.retestResult,
  }))
}

// Formats passive siteInfo telemetry into a single metadata summary string.
function formatSiteTechSummary(siteInfo?: SiteInfoSummary | null): string {
  if (!siteInfo) return 'N/A'
  const tech = siteInfo.technology
  const stack = [tech?.backendLanguage, tech?.frameworkCms, tech?.frontend, tech?.serverCdn]
    .map((v) => (v || '').trim())
    .filter((v) => v && !isUndetectedTech(v))
  const uniqueStack = Array.from(new Set(stack))
  const loadStr =
    typeof siteInfo.metrics?.fullLoadMs === 'number'
      ? `Load: ${formatDurationLabel(siteInfo.metrics.fullLoadMs)}`
      : null
  const parts = [uniqueStack.length > 0 ? uniqueStack.join(' · ') : null, loadStr].filter(Boolean)
  return parts.length > 0 ? parts.join(' | ') : 'N/A'
}

// Checks whether a detected technology string is a non-informative placeholder.
function isUndetectedTech(val: string): boolean {
  return UNDETECTED_TECH_VALUES.has(val.toLowerCase())
}

// --- Sheet Builders ---

// Builds Sheet 1 ("Test Summary") with KPI cards, live formulas, metadata, and usage guide.
function buildTestSummarySheet(
  wb: ExcelJS.Workbook,
  run: ExcelRunInput,
  testCases: NormalizedTestCaseRow[],
  defects: NormalizedDefectRow[]
): void {
  const ws = wb.addWorksheet('Test Summary')
  ws.views = [{ showGridLines: false }]
  ws.pageSetup = {
    orientation: 'landscape',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
  }

  const colWidths = [24, 18, 16, 24, 18, 20]
  colWidths.forEach((w, idx) => {
    ws.getColumn(idx + 1).width = w
  })

  const websiteName = run.task?.website?.name || 'Target Website'
  const taskTitle = redactSecrets(run.task?.title || run.goal || 'QA Execution')
  const envLabel = formatEnvironmentLabel(run.task?.website?.environment)
  const dateYmd = formatYmdDate(run.finishedAt || run.startedAt)

  const totalCases = testCases.length
  const passedCount = testCases.filter((t) => t.status === 'Passed').length
  const failedCount = testCases.filter((t) => t.status === 'Failed').length
  const blockedCount = testCases.filter((t) => t.status === 'Blocked').length
  const notRunCount = testCases.filter((t) => t.status === 'Not Run').length
  const passRateRatio = totalCases > 0 ? passedCount / totalCases : 0

  const criticalCount = defects.filter((d) => d.severity === 'Critical').length
  const majorCount = defects.filter((d) => d.severity === 'Major').length
  const minorCount = defects.filter((d) => d.severity === 'Minor').length
  const trivialCount = defects.filter((d) => d.severity === 'Trivial').length
  const openDefectsCount = defects.filter((d) => d.status === 'Open').length
  const totalDefects = defects.length

  const tcFormulaEnd = Math.max(1000, totalCases + 1)
  const bugFormulaEnd = Math.max(1000, totalDefects + 1)

  // Row 1: Primary Navy Title Banner
  ws.mergeCells('A1:F1')
  const bannerCell = ws.getCell('A1')
  bannerCell.value = 'QA TESTING SUMMARY'
  bannerCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.navy } }
  bannerCell.font = { name: 'Calibri', size: 16, bold: true, color: { argb: PALETTE.white } }
  bannerCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 }
  ws.getRow(1).height = 34

  // Row 2: Subtitle Metadata Strip
  ws.mergeCells('A2:F2')
  const subCell = ws.getCell('A2')
  subCell.value = `${websiteName}  |  ${taskTitle}  |  Run #${run.runNumber}  |  ${envLabel}  |  ${dateYmd}`
  subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.tintBlue } }
  subCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: PALETTE.navy } }
  subCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 }
  ws.getRow(2).height = 22
  ws.getRow(3).height = 10

  // Rows 4-5: 6 KPI Cards across A4:F5
  const kpiCards: Array<{
    col: number
    label: string
    formula: string
    result: number
    fillArgb: string
    fontArgb: string
    numFmt?: string
  }> = [
      {
        col: 1,
        label: 'TOTAL CASES',
        formula: `COUNTA('Test Cases'!A2:A${tcFormulaEnd})`,
        result: totalCases,
        fillArgb: PALETTE.zebra,
        fontArgb: PALETTE.navy,
      },
      {
        col: 2,
        label: 'PASSED',
        formula: `COUNTIF('Test Cases'!J2:J${tcFormulaEnd},"Passed")`,
        result: passedCount,
        fillArgb: BADGE_STYLES.Passed.fillArgb,
        fontArgb: BADGE_STYLES.Passed.fontArgb,
      },
      {
        col: 3,
        label: 'FAILED',
        formula: `COUNTIF('Test Cases'!J2:J${tcFormulaEnd},"Failed")`,
        result: failedCount,
        fillArgb: BADGE_STYLES.Failed.fillArgb,
        fontArgb: BADGE_STYLES.Failed.fontArgb,
      },
      {
        col: 4,
        label: 'BLOCKED',
        formula: `COUNTIF('Test Cases'!J2:J${tcFormulaEnd},"Blocked")`,
        result: blockedCount,
        fillArgb: BADGE_STYLES.Blocked.fillArgb,
        fontArgb: BADGE_STYLES.Blocked.fontArgb,
      },
      {
        col: 5,
        label: 'PASS RATE',
        formula: 'IF(A5=0,0,B5/A5)',
        result: passRateRatio,
        fillArgb: PALETTE.tintBlue,
        fontArgb: PALETTE.navy,
        numFmt: '0.0%',
      },
      {
        col: 6,
        label: 'TOTAL DEFECTS',
        formula: `COUNTA('Defect Report'!A2:A${bugFormulaEnd})`,
        result: totalDefects,
        fillArgb: totalDefects > 0 ? BADGE_STYLES.Failed.fillArgb : PALETTE.zebra,
        fontArgb: totalDefects > 0 ? BADGE_STYLES.Failed.fontArgb : PALETTE.mutedText,
      },
    ]

  ws.getRow(4).height = 20
  ws.getRow(5).height = 30
  for (const card of kpiCards) {
    const labelCell = ws.getCell(4, card.col)
    labelCell.value = card.label
    labelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: card.fillArgb } }
    labelCell.font = { name: 'Calibri', size: 9, bold: true, color: { argb: PALETTE.mutedText } }
    labelCell.alignment = { horizontal: 'center', vertical: 'middle' }
    labelCell.border = {
      top: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
      left: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
      right: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
    }

    const valCell = ws.getCell(5, card.col)
    valCell.value = { formula: card.formula, result: card.result }
    if (card.numFmt) valCell.numFmt = card.numFmt
    valCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: card.fillArgb } }
    valCell.font = { name: 'Calibri', size: 16, bold: true, color: { argb: card.fontArgb } }
    valCell.alignment = { horizontal: 'center', vertical: 'middle' }
    valCell.border = {
      left: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
      right: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
      bottom: { style: 'medium', color: { argb: card.fontArgb } },
    }
  }

  ws.getRow(6).height = 12

  // Rows 7-13 Left Table (A7:B13): Execution Metrics
  const styleSubHeader = (cell: ExcelJS.Cell, align: 'left' | 'center' = 'left') => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.subHeaderBg } }
    cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: PALETTE.white } }
    cell.alignment = { horizontal: align, vertical: 'middle', indent: align === 'left' ? 1 : 0 }
    cell.border = HEADER_BORDER
  }

  ws.getCell('A7').value = 'Metric'
  ws.getCell('B7').value = 'Count'
  styleSubHeader(ws.getCell('A7'), 'left')
  styleSubHeader(ws.getCell('B7'), 'center')
  ws.getRow(7).height = 24

  const execRows: Array<{ label: string; formula: string; result: number; numFmt?: string; bold?: boolean }> = [
    { label: 'Total Test Cases', formula: `COUNTA('Test Cases'!A2:A${tcFormulaEnd})`, result: totalCases },
    { label: 'Passed', formula: `COUNTIF('Test Cases'!J2:J${tcFormulaEnd},"Passed")`, result: passedCount },
    { label: 'Failed', formula: `COUNTIF('Test Cases'!J2:J${tcFormulaEnd},"Failed")`, result: failedCount },
    { label: 'Blocked', formula: `COUNTIF('Test Cases'!J2:J${tcFormulaEnd},"Blocked")`, result: blockedCount },
    { label: 'Not Run', formula: `COUNTIF('Test Cases'!J2:J${tcFormulaEnd},"Not Run")`, result: notRunCount },
    { label: 'Pass Rate (%)', formula: 'IF(B8=0,0,B9/B8)', result: passRateRatio, numFmt: '0.0%', bold: true },
  ]

  execRows.forEach((item, idx) => {
    const r = 8 + idx
    const rowFill = idx % 2 === 1 ? PALETTE.zebra : PALETTE.white
    const labelCell = ws.getCell(r, 1)
    labelCell.value = item.label
    labelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }
    labelCell.font = { name: 'Calibri', size: 10.5, bold: Boolean(item.bold), color: { argb: PALETTE.bodyText } }
    labelCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 }
    labelCell.border = THIN_DATA_BORDER

    const valCell = ws.getCell(r, 2)
    valCell.value = { formula: item.formula, result: item.result }
    if (item.numFmt) valCell.numFmt = item.numFmt
    valCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }
    valCell.font = { name: 'Calibri', size: 10.5, bold: Boolean(item.bold), color: { argb: PALETTE.navy } }
    valCell.alignment = { horizontal: 'center', vertical: 'middle' }
    valCell.border = THIN_DATA_BORDER
    ws.getRow(r).height = 22
  })

  // Rows 7-12 Right Table (D7:E12): Defect Severity Breakdown
  ws.getCell('D7').value = 'Defect Severity'
  ws.getCell('E7').value = 'Count'
  styleSubHeader(ws.getCell('D7'), 'left')
  styleSubHeader(ws.getCell('E7'), 'center')

  const sevRows: Array<{ label: string; badgeKey?: string; formula: string; result: number; bold?: boolean }> = [
    { label: 'Critical', badgeKey: 'Critical', formula: `COUNTIF('Defect Report'!G2:G${bugFormulaEnd},"Critical")`, result: criticalCount },
    { label: 'Major', badgeKey: 'Major', formula: `COUNTIF('Defect Report'!G2:G${bugFormulaEnd},"Major")`, result: majorCount },
    { label: 'Minor', badgeKey: 'Minor', formula: `COUNTIF('Defect Report'!G2:G${bugFormulaEnd},"Minor")`, result: minorCount },
    { label: 'Trivial / Info', badgeKey: 'Trivial', formula: `COUNTIF('Defect Report'!G2:G${bugFormulaEnd},"Trivial")`, result: trivialCount },
    { label: 'Total Open Defects', formula: `COUNTIF('Defect Report'!I2:I${bugFormulaEnd},"Open")`, result: openDefectsCount, bold: true },
  ]

  sevRows.forEach((item, idx) => {
    const r = 8 + idx
    const rowFill = idx % 2 === 1 ? PALETTE.zebra : PALETTE.white
    const labelCell = ws.getCell(r, 4)
    labelCell.value = item.label
    labelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }
    labelCell.font = { name: 'Calibri', size: 10.5, bold: Boolean(item.bold), color: { argb: PALETTE.bodyText } }
    labelCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 }
    labelCell.border = THIN_DATA_BORDER
    if (item.badgeKey) applyBadgeStyle(labelCell, item.badgeKey)

    const valCell = ws.getCell(r, 5)
    valCell.value = { formula: item.formula, result: item.result }
    valCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }
    valCell.font = { name: 'Calibri', size: 10.5, bold: Boolean(item.bold), color: { argb: PALETTE.navy } }
    valCell.alignment = { horizontal: 'center', vertical: 'middle' }
    valCell.border = THIN_DATA_BORDER
  })

  ws.getRow(14).height = 12

  // Rows 15-21: Run Overview & Environment Metadata Card (A15:F21)
  ws.mergeCells('A15:F15')
  const metaHeader = ws.getCell('A15')
  metaHeader.value = 'Run Overview & Environment Metadata'
  metaHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.tintBlue } }
  metaHeader.font = { name: 'Calibri', size: 11, bold: true, color: { argb: PALETTE.navy } }
  metaHeader.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 }
  metaHeader.border = HEADER_BORDER
  ws.getRow(15).height = 24

  const summary = (run.report?.summary || {}) as Partial<ReportSummary>
  const scope = (run.testScope || null) as Partial<TestScope> | null
  const baseUrl = run.task?.website?.baseUrl || ''
  const targetUrl = baseUrl
    ? `${baseUrl.replace(/\/+$/, '')}${scope?.startPath || ''}`
    : scope?.startPath || 'N/A'
  const rawVerdict = summary.overview?.verdict || run.status
  const verdictDisplay =
    rawVerdict === 'passed'
      ? 'Passed'
      : rawVerdict === 'blocked'
        ? 'Blocked'
        : rawVerdict === 'partial'
          ? 'Blocked'
          : 'Failed'
  const goalText = redactSecrets(run.goal || scope?.goal || run.task?.prompt || taskTitle) || 'N/A'
  const techAndLoad = formatSiteTechSummary(summary.siteInfo)
  const execSummaryParts = [
    redactSecrets(summary.overview?.headline),
    redactSecrets(summary.overview?.plainSummary),
  ].filter(Boolean)
  const execSummaryText =
    execSummaryParts.join(' — ') ||
    `Run #${run.runNumber} completed with status "${run.status}". ${passedCount}/${totalCases} test cases passed.`

  const styleMetaKey = (cell: ExcelJS.Cell, text: string) => {
    cell.value = text
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.zebra } }
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: PALETTE.navy } }
    cell.alignment = { horizontal: 'left', vertical: 'top', wrapText: true, indent: 1 }
    cell.border = THIN_DATA_BORDER
  }

  const styleMetaVal = (cell: ExcelJS.Cell, text: string) => {
    cell.value = text
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } }
    cell.font = { name: 'Calibri', size: 10.5, color: { argb: PALETTE.bodyText } }
    cell.alignment = { horizontal: 'left', vertical: 'top', wrapText: true }
    cell.border = THIN_DATA_BORDER
  }

  // Row 16: Target URL | Verdict
  ws.mergeCells('B16:C16')
  ws.mergeCells('E16:F16')
  styleMetaKey(ws.getCell('A16'), 'Target URL')
  styleMetaVal(ws.getCell('B16'), targetUrl)
  styleMetaKey(ws.getCell('D16'), 'Verdict')
  styleMetaVal(ws.getCell('E16'), verdictDisplay)
  applyBadgeStyle(ws.getCell('E16'), verdictDisplay)
  ws.getCell('E16').alignment = { horizontal: 'center', vertical: 'middle' }
  ws.getRow(16).height = calculateRowHeight([targetUrl, verdictDisplay], [34, 38], 24)

  // Row 17: Goal / Scope
  ws.mergeCells('B17:F17')
  styleMetaKey(ws.getCell('A17'), 'Goal / Scope')
  styleMetaVal(ws.getCell('B17'), goalText)
  ws.getRow(17).height = calculateRowHeight([goalText], [96], 24)

  // Row 18: Executed By | Duration
  ws.mergeCells('B18:C18')
  ws.mergeCells('E18:F18')
  styleMetaKey(ws.getCell('A18'), 'Executed By')
  styleMetaVal(ws.getCell('B18'), run.triggeredBy?.name || 'Testing Agent')
  styleMetaKey(ws.getCell('D18'), 'Duration')
  styleMetaVal(ws.getCell('E18'), formatDurationLabel(run.durationMs))
  ws.getRow(18).height = 24

  // Row 19: Tech Stack & Load Time
  ws.mergeCells('B19:F19')
  styleMetaKey(ws.getCell('A19'), 'Tech Stack & Load Time')
  styleMetaVal(ws.getCell('B19'), techAndLoad)
  ws.getRow(19).height = 24

  // Rows 20-21: Executive Summary
  ws.mergeCells('A20:A21')
  ws.mergeCells('B20:F21')
  styleMetaKey(ws.getCell('A20'), 'Executive Summary')
  styleMetaVal(ws.getCell('B20'), execSummaryText)
  const summaryHeight = calculateRowHeight([execSummaryText], [96], 44)
  ws.getRow(20).height = Math.ceil(summaryHeight / 2)
  ws.getRow(21).height = Math.ceil(summaryHeight / 2)

  // Apply subtle borders across merged cells in rows 16-21
  for (let r = 16; r <= 21; r += 1) {
    for (let c = 1; c <= 6; c += 1) {
      ws.getCell(r, c).border = THIN_DATA_BORDER
    }
  }

  ws.getRow(22).height = 12

  // Rows 23-27: How to use Box (A23:F27)
  const guideLines = [
    'How to use',
    '1. Review executed outcomes or update Actual Result and Status in the Test Cases sheet.',
    '2. Use dropdowns for Status, Priority, and Severity — cell colors update automatically.',
    '3. Track and triage linked bugs in Defect Report using the Related TC ID column.',
    '4. All Test Summary KPIs, Pass Rate, and Defect counts recalculate automatically in Excel.',
  ]

  guideLines.forEach((line, idx) => {
    const r = 23 + idx
    ws.mergeCells(`A${r}:F${r}`)
    const cell = ws.getCell(r, 1)
    cell.value = line
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.zebra } }
    cell.font = {
      name: 'Calibri',
      size: idx === 0 ? 11 : 10,
      bold: idx === 0,
      color: { argb: idx === 0 ? PALETTE.navy : PALETTE.bodyText },
    }
    cell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 }
    ws.getRow(r).height = idx === 0 ? 24 : 20

    cell.border = {
      top: idx === 0 ? { style: 'thin', color: { argb: PALETTE.borderSubtle } } : undefined,
      bottom:
        idx === guideLines.length - 1
          ? { style: 'thin', color: { argb: PALETTE.borderSubtle } }
          : undefined,
      left: { style: 'thick', color: { argb: PALETTE.navy } },
      right: { style: 'thin', color: { argb: PALETTE.borderSubtle } },
    }
  })
}

// Applies shared header styling, freeze pane, autoFilter, and print setup to tabular sheets.
function configureDataSheetHeader(
  ws: ExcelJS.Worksheet,
  headers: string[],
  colWidths: number[],
  autoFilterRef: string
): void {
  ws.views = [{ state: 'frozen', ySplit: 1, showGridLines: true }]
  ws.autoFilter = autoFilterRef
  ws.pageSetup = {
    orientation: 'landscape',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: '1:1',
  }

  const headerRow = ws.getRow(1)
  headerRow.height = 28
  headers.forEach((label, idx) => {
    const col = idx + 1
    ws.getColumn(col).width = colWidths[idx]
    const cell = headerRow.getCell(col)
    cell.value = label
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.navy } }
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: PALETTE.white } }
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
    cell.border = HEADER_BORDER
  })
}

// Builds Sheet 2 ("Test Cases") with 15 columns, dropdown validations, and conditional formatting.
function buildTestCasesSheet(
  wb: ExcelJS.Workbook,
  testCases: NormalizedTestCaseRow[],
  defectsByTcId: Map<string, string[]>
): void {
  const ws = wb.addWorksheet('Test Cases')
  const headers = [
    'TC ID',
    'Module',
    'Test Scenario',
    'Test Case Title',
    'Preconditions',
    'Test Steps',
    'Test Data',
    'Expected Result',
    'Actual Result',
    'Status',
    'Priority',
    'Severity',
    'Tester',
    'Execution Date',
    'Remarks',
  ]
  const colWidths = [16, 18, 24, 28, 26, 38, 24, 30, 30, 14, 12, 13, 18, 15, 24]
  configureDataSheetHeader(ws, headers, colWidths, 'A1:O1')

  const centerCols = new Set([1, 10, 11, 12, 14])
  const badgeCols = new Set([10, 11, 12])

  testCases.forEach((tc, idx) => {
    const rowIdx = idx + 2
    const linkedBugs = defectsByTcId.get(tc.tcId) || []
    const remarksParts = [
      linkedBugs.length > 0 ? `Defects: ${linkedBugs.join(', ')}` : '',
      tc.remarks,
    ].filter(Boolean)

    const values = [
      tc.tcId,
      tc.module,
      tc.scenario,
      tc.title,
      tc.preconditions,
      tc.testSteps,
      tc.testData,
      tc.expectedResult,
      tc.actualResult,
      tc.status,
      tc.priority,
      tc.severity,
      tc.tester,
      tc.executionDate,
      remarksParts.join(' | '),
    ]

    const row = ws.getRow(rowIdx)
    const rowFill = idx % 2 === 1 ? PALETTE.zebra : PALETTE.white
    values.forEach((val, colOffset) => {
      const col = colOffset + 1
      const cell = row.getCell(col)
      cell.value = val
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }
      cell.font = {
        name: 'Calibri',
        size: 10.5,
        bold: col === 1,
        color: { argb: col === 1 ? PALETTE.navy : PALETTE.bodyText },
      }
      cell.alignment = centerCols.has(col)
        ? { horizontal: 'center', vertical: 'middle', wrapText: true }
        : { horizontal: 'left', vertical: 'top', wrapText: true }
      cell.border = THIN_DATA_BORDER
      if (badgeCols.has(col)) applyBadgeStyle(cell, val)
    })
    row.height = calculateRowHeight(values, colWidths, 24)
  })

  const boundEnd = Math.max(testCases.length + 50, 100)
  applyBoundedListValidation(ws, 10, 2, boundEnd, ['Passed', 'Failed', 'Blocked', 'Not Run'])
  applyBoundedListValidation(ws, 11, 2, boundEnd, ['High', 'Medium', 'Low'])
  applyBoundedListValidation(ws, 12, 2, boundEnd, ['Critical', 'Major', 'Minor', 'Trivial'])

  applyBadgeConditionalFormatting(ws, 'J', 2, boundEnd, ['Passed', 'Failed', 'Blocked', 'Not Run'])
  applyBadgeConditionalFormatting(ws, 'K', 2, boundEnd, ['High', 'Medium', 'Low'])
  applyBadgeConditionalFormatting(ws, 'L', 2, boundEnd, ['Critical', 'Major', 'Minor', 'Trivial'])
}

// Builds Sheet 3 ("Test Execution") linking each Test Case to its Run metadata and Defects.
function buildTestExecutionSheet(
  wb: ExcelJS.Workbook,
  run: ExcelRunInput,
  testCases: NormalizedTestCaseRow[],
  defectsByTcId: Map<string, string[]>
): void {
  const ws = wb.addWorksheet('Test Execution')
  const headers = [
    'Run ID',
    'TC ID',
    'Build / Version',
    'Environment',
    'Tester',
    'Execution Date',
    'Status',
    'Defect ID',
    'Execution Notes',
  ]
  const colWidths = [14, 16, 16, 15, 18, 15, 14, 20, 42]
  configureDataSheetHeader(ws, headers, colWidths, 'A1:I1')

  const runIdLabel = `RUN_${String(run.runNumber || 1).padStart(3, '0')}`
  const buildVersion = `v${run.task?.configVersion ?? 1}`
  const envLabel = formatEnvironmentLabel(run.task?.website?.environment)
  const centerCols = new Set([1, 2, 3, 4, 6, 7, 8])

  testCases.forEach((tc, idx) => {
    const rowIdx = idx + 2
    const linkedBugs = defectsByTcId.get(tc.tcId) || []
    const defectIdCell = linkedBugs.length > 0 ? linkedBugs.join(', ') : 'N/A'
    const values = [
      runIdLabel,
      tc.tcId,
      buildVersion,
      envLabel,
      tc.tester,
      tc.executionDate,
      tc.status,
      defectIdCell,
      tc.stepNotes || 'Executed',
    ]

    const row = ws.getRow(rowIdx)
    const rowFill = idx % 2 === 1 ? PALETTE.zebra : PALETTE.white
    values.forEach((val, colOffset) => {
      const col = colOffset + 1
      const cell = row.getCell(col)
      cell.value = val
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }
      cell.font = {
        name: 'Calibri',
        size: 10.5,
        bold: col === 1 || col === 2,
        color: { argb: col === 1 || col === 2 ? PALETTE.navy : PALETTE.bodyText },
      }
      cell.alignment = centerCols.has(col)
        ? { horizontal: 'center', vertical: 'middle', wrapText: true }
        : { horizontal: 'left', vertical: 'top', wrapText: true }
      cell.border = THIN_DATA_BORDER
      if (col === 7) applyBadgeStyle(cell, val)
    })
    row.height = calculateRowHeight(values, colWidths, 24)
  })

  const boundEnd = Math.max(testCases.length + 50, 100)
  applyBoundedListValidation(ws, 7, 2, boundEnd, ['Passed', 'Failed', 'Blocked', 'Not Run'])
  applyBadgeConditionalFormatting(ws, 'G', 2, boundEnd, ['Passed', 'Failed', 'Blocked', 'Not Run'])
}

// Builds Sheet 4 ("Defect Report") sorted by severity with TC linkage and triage dropdowns.
function buildDefectReportSheet(wb: ExcelJS.Workbook, defects: NormalizedDefectRow[]): void {
  const ws = wb.addWorksheet('Defect Report')
  const headers = [
    'Defect ID',
    'Related TC ID',
    'Title',
    'Description / Steps to Reproduce',
    'Expected Result',
    'Actual Result',
    'Severity',
    'Priority',
    'Status',
    'Assigned To',
    'Reported Date',
    'Fixed Version',
    'Retest Result',
  ]
  const colWidths = [14, 16, 28, 38, 28, 32, 13, 12, 14, 16, 15, 15, 14]
  configureDataSheetHeader(ws, headers, colWidths, 'A1:M1')

  const centerCols = new Set([1, 2, 7, 8, 9, 11, 12, 13])
  const badgeCols = new Set([7, 8, 9, 13])

  defects.forEach((bug, idx) => {
    const rowIdx = idx + 2
    const values = [
      bug.defectId,
      bug.relatedTcId,
      bug.title,
      bug.stepsToReproduce,
      bug.expectedResult,
      bug.actualResult,
      bug.severity,
      bug.priority,
      bug.status,
      bug.assignedTo,
      bug.reportedDate,
      bug.fixedVersion,
      bug.retestResult,
    ]

    const row = ws.getRow(rowIdx)
    const rowFill = idx % 2 === 1 ? PALETTE.zebra : PALETTE.white
    values.forEach((val, colOffset) => {
      const col = colOffset + 1
      const cell = row.getCell(col)
      cell.value = val
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowFill } }
      cell.font = {
        name: 'Calibri',
        size: 10.5,
        bold: col === 1 || col === 2,
        color: { argb: col === 1 || col === 2 ? PALETTE.navy : PALETTE.bodyText },
      }
      cell.alignment = centerCols.has(col)
        ? { horizontal: 'center', vertical: 'middle', wrapText: true }
        : { horizontal: 'left', vertical: 'top', wrapText: true }
      cell.border = THIN_DATA_BORDER
      if (badgeCols.has(col)) applyBadgeStyle(cell, val)
    })
    row.height = calculateRowHeight(values, colWidths, 24)
  })

  const boundEnd = Math.max(defects.length + 50, 100)
  applyBoundedListValidation(ws, 7, 2, boundEnd, ['Critical', 'Major', 'Minor', 'Trivial'])
  applyBoundedListValidation(ws, 8, 2, boundEnd, ['High', 'Medium', 'Low'])
  applyBoundedListValidation(ws, 9, 2, boundEnd, ['Open', 'In Progress', 'Fixed', 'Closed', 'Reopened'])
  applyBoundedListValidation(ws, 13, 2, boundEnd, ['Passed', 'Failed', 'Blocked', 'Not Run'])

  applyBadgeConditionalFormatting(ws, 'G', 2, boundEnd, ['Critical', 'Major', 'Minor', 'Trivial'])
  applyBadgeConditionalFormatting(ws, 'H', 2, boundEnd, ['High', 'Medium', 'Low'])
  applyBadgeConditionalFormatting(ws, 'I', 2, boundEnd, ['Open', 'In Progress', 'Fixed', 'Closed', 'Reopened'])
  applyBadgeConditionalFormatting(ws, 'M', 2, boundEnd, ['Passed', 'Failed', 'Blocked', 'Not Run'])
}

// --- Main Flow ---

// Generates a 4-sheet QA workbook buffer and download filename from a persisted run record.
export async function buildExcelReportWorkbook(run: ExcelRunInput): Promise<ExcelWorkbookResult> {
  const testCases = buildNormalizedTestCases(run)
  const defects = buildNormalizedDefects(run, testCases)

  const defectsByTcId = new Map<string, string[]>()
  for (const bug of defects) {
    if (bug.relatedTcId === 'N/A') continue
    const list = defectsByTcId.get(bug.relatedTcId) || []
    list.push(bug.defectId)
    defectsByTcId.set(bug.relatedTcId, list)
  }

  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Testing Agent'
  workbook.created = new Date()

  buildTestSummarySheet(workbook, run, testCases, defects)
  buildTestCasesSheet(workbook, testCases, defectsByTcId)
  buildTestExecutionSheet(workbook, run, testCases, defectsByTcId)
  buildDefectReportSheet(workbook, defects)

  const rawBuffer = await workbook.xlsx.writeBuffer()
  const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer as ArrayBuffer)
  const siteSlug = sanitizeFilenameSlug(run.task?.website?.name)
  const filename = `${siteSlug}-run-${run.runNumber || 1}-qa-report.xlsx`

  return { buffer, filename }
}
