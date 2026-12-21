// Verifies 4-sheet QA Excel workbook structure, live formulas, severity sorting, TC linking, and secret masking.
// Main entry point: node:test suite for buildExcelReportWorkbook.
import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { buildExcelReportWorkbook, type ExcelRunInput } from '../excelReport'

// --- Fixtures ---

function createAutonomousRunFixture(): ExcelRunInput {
  return {
    id: 'run-uuid-945',
    runNumber: 945,
    mode: 'autonomous',
    status: 'failed',
    goal: 'Sign in with customer account, validate checkout form rules, and verify order history.',
    startedAt: '2026-12-10T10:00:00.000Z',
    finishedAt: '2026-12-10T10:01:25.000Z',
    durationMs: 85_000,
    task: {
      title: 'Checkout & Auth Regression Suite',
      prompt: 'Verify login and checkout form validation',
      priority: 'high',
      configVersion: 4,
      website: {
        name: 'Acme Storefront!',
        baseUrl: 'https://shop.example.com',
        environment: 'staging',
      },
    },
    triggeredBy: {
      name: 'Riya Sharma',
      email: 'riya@example.com',
    },
    testScope: {
      goal: 'Verify login, checkout validation, and order history.',
      startPath: '/login',
      pathPrefixes: ['/login', '/checkout', '/orders'],
      assumptions: ['Use staging customer role'],
      items: [
        {
          id: 'chk-auth',
          area: 'auth',
          kind: 'auth',
          title: 'Sign in with valid credentials',
          scenarios: ['User enters valid email and password and lands on dashboard'],
          risk: 'mutating',
          status: 'passed',
          note: 'Signed in cleanly.',
          evidenceStepIds: ['step_001'],
        },
        {
          id: 'chk-forms',
          area: 'forms',
          kind: 'form_submit',
          title: 'Submit checkout payment form',
          scenarios: ['Submit valid billing details and confirm order creation'],
          risk: 'mutating',
          status: 'failed',
          note: 'Server returned HTTP 500 on submit.',
          evidenceStepIds: ['step_002'],
        },
        {
          id: 'chk-orders',
          area: 'navigation',
          kind: 'content',
          title: 'Inspect order history table',
          scenarios: ['Order history list loads recent orders'],
          risk: 'safe',
          status: 'blocked',
          note: 'Blocked by checkout failure.',
          evidenceStepIds: [],
        },
        {
          id: 'chk-receipt',
          area: 'other',
          kind: 'other',
          title: 'Download invoice receipt PDF',
          scenarios: ['Invoice download completes with HTTP 200'],
          risk: 'safe',
          status: 'pending',
          evidenceStepIds: [],
        },
      ],
    },
    recordedSteps: [
      {
        stepId: 'step_001',
        url: 'https://shop.example.com/login',
        framePath: [],
        action: { type: 'fill', agentId: 'e2', valueRef: 'secret:login_pass' },
        expect: { kind: 'url_changes' },
        verdict: 'met',
        mutating: true,
        videoOffsetMs: 1200,
      },
      {
        stepId: 'step_002',
        url: 'https://shop.example.com/checkout',
        framePath: [],
        action: { type: 'click', agentId: 'e9' },
        expect: { kind: 'text_appears', text: 'Order confirmed' },
        verdict: 'not_met',
        mutating: true,
        videoOffsetMs: 4200,
      },
    ],
    stepLogs: [
      {
        id: 'log-1',
        caseId: 'case-1',
        stepId: 's1',
        status: 'passed',
        durationMs: 2100,
        checkPerformed: 'Sign in with customer credentials',
        requestSummary: {
          autonomousStepId: 'step_001',
          checklistItemId: 'chk-auth',
          actions: [
            'Filled "Email" ("qa@example.com")',
            'Filled "Password" ("SuperSecret123!")',
            'Clicked "Sign In"',
          ],
          expect: { kind: 'url_changes' },
          preUrl: 'https://shop.example.com/login',
          postUrl: 'https://shop.example.com/dashboard',
        },
        responseSummary: {
          detail: 'Redirected to /dashboard',
          verdict: 'met',
        },
      },
      {
        id: 'log-2',
        caseId: 'case-1',
        stepId: 's2',
        status: 'failed',
        durationMs: 3400,
        checkPerformed: 'Submit checkout payment form',
        requestSummary: {
          autonomousStepId: 'step_002',
          checklistItemId: 'chk-forms',
          actions: [
            'Filled "API Token" ("tok_live_abc")',
            'Clicked "Place Order"',
          ],
          expect: { kind: 'text_appears', text: 'Order confirmed' },
          preUrl: 'https://shop.example.com/checkout',
          postUrl: 'https://shop.example.com/checkout',
        },
        responseSummary: {
          detail: 'POST /api/orders returned HTTP 500',
          verdict: 'not_met',
        },
        errorMessage: 'Server returned HTTP 500',
      },
    ],
    findings: [
      {
        id: 'f-info',
        stepId: 'step_001',
        category: 'ui_accessibility',
        severity: 'info',
        title: 'Missing aria-label on secondary icon',
        detail: 'Decorative help icon uses title attribute instead of aria-label.',
      },
      {
        id: 'f-minor',
        stepId: 'step_001',
        category: 'ui_accessibility',
        severity: 'minor',
        title: 'Button text wraps on narrow viewport',
        detail: 'Sign in helper link wraps across two lines at 375px.',
      },
      {
        id: 'f-crit',
        stepId: 'step_002',
        category: 'console_network',
        severity: 'critical',
        title: 'HTTP 500 on POST /api/orders',
        detail: 'Checkout submission crashed with Internal Server Error using token=tok_live_abc.',
        trackedIssue: { id: 'ti-1', status: 'open', fixedInRunNumber: null },
      },
      {
        id: 'f-major',
        stepId: 'step_002',
        category: 'functional',
        severity: 'major',
        title: 'No user-facing error alert after failed checkout',
        detail: 'Spinner stopped without displaying any error banner.',
        trackedIssue: { id: 'ti-2', status: 'regressed', fixedInRunNumber: null },
      },
    ],
    report: {
      passRate: 25,
      summary: {
        overview: {
          verdict: 'failed',
          goalAchieved: false,
          headline: 'Checkout submission failed with HTTP 500.',
          plainSummary: 'Login succeeded, but submitting the checkout form triggered a 500 error.',
          achieved: ['Customer login succeeded.'],
          nextStep: 'Inspect POST /api/orders server exception.',
          nextSteps: ['Fix POST /api/orders'],
          generatedBy: 'ai',
        },
        siteInfo: {
          url: 'https://shop.example.com/login',
          capturedAt: '2026-12-10T10:00:05.000Z',
          speedStatus: 'fast',
          metrics: {
            fullLoadMs: 1250,
            ttfbMs: 180,
            avgApiMs: 210,
            pageSizeBytes: 512000,
            totalRequests: 24,
          },
          technology: {
            backendLanguage: 'Node.js',
            frameworkCms: 'Next.js',
            frontend: 'React',
            serverCdn: 'Cloudflare',
            rendering: 'SSR',
          },
          securityReadiness: {
            httpsValid: true,
            httpsLabel: 'HTTPS Valid',
            headersPresentCount: 4,
            missingHeaders: [],
            cookiesSummary: 'HttpOnly · Secure',
            mobileViewport: 'Configured',
            brokenAssetsSummary: '0 broken',
            brokenAssetCount: 0,
          },
        },
      },
    },
  }
}

// --- Tests ---

test('buildExcelReportWorkbook generates clean 4-sheet QA workbook with formulas, sorting, and secret masking', async () => {
  const fixture = createAutonomousRunFixture()
  const { buffer, filename } = await buildExcelReportWorkbook(fixture)

  assert.equal(filename, 'acme-storefront-run-945-qa-report.xlsx')
  assert.ok(buffer.length > 0)

  const parsed = new ExcelJS.Workbook()
  await parsed.xlsx.load(Uint8Array.from(buffer).buffer)

  // 1. Verify exact 4 worksheet names
  assert.deepEqual(
    parsed.worksheets.map((ws) => ws.name),
    ['Test Summary', 'Test Cases', 'Test Execution', 'Defect Report']
  )

  const summarySheet = parsed.getWorksheet('Test Summary')!
  const casesSheet = parsed.getWorksheet('Test Cases')!
  const execSheet = parsed.getWorksheet('Test Execution')!
  const defectSheet = parsed.getWorksheet('Defect Report')!

  // 2. Verify exact headers on Sheets 2-4
  const readHeaders = (ws: ExcelJS.Worksheet, colCount: number): string[] =>
    Array.from({ length: colCount }, (_, i) => String(ws.getRow(1).getCell(i + 1).value || ''))

  assert.deepEqual(readHeaders(casesSheet, 15), [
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
  ])

  assert.deepEqual(readHeaders(execSheet, 9), [
    'Run ID',
    'TC ID',
    'Build / Version',
    'Environment',
    'Tester',
    'Execution Date',
    'Status',
    'Defect ID',
    'Execution Notes',
  ])

  assert.deepEqual(readHeaders(defectSheet, 13), [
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
  ])

  // 3. Verify Test Summary live formulas and cached results
  assert.equal(summarySheet.views[0]?.showGridLines, false)
  const kpiTotal = summarySheet.getCell('A5').value as ExcelJS.CellFormulaValue
  const kpiPassed = summarySheet.getCell('B5').value as ExcelJS.CellFormulaValue
  const kpiFailed = summarySheet.getCell('C5').value as ExcelJS.CellFormulaValue
  const kpiBlocked = summarySheet.getCell('D5').value as ExcelJS.CellFormulaValue
  const kpiPassRate = summarySheet.getCell('E5').value as ExcelJS.CellFormulaValue
  const kpiDefects = summarySheet.getCell('F5').value as ExcelJS.CellFormulaValue

  assert.equal(kpiTotal.formula, "COUNTA('Test Cases'!A2:A1000)")
  assert.equal(kpiTotal.result, 4)
  assert.equal(kpiPassed.result, 1)
  assert.equal(kpiFailed.result, 1)
  assert.equal(kpiBlocked.result, 1)
  assert.equal(kpiPassRate.formula, 'IF(A5=0,0,B5/A5)')
  assert.equal(kpiPassRate.result, 0.25)
  assert.equal(kpiDefects.result, 4)

  // Execution metrics & Defect severity breakdown cached results
  assert.equal((summarySheet.getCell('B12').value as ExcelJS.CellFormulaValue).result, 1) // Not Run
  assert.equal((summarySheet.getCell('B13').value as ExcelJS.CellFormulaValue).result, 0.25)
  assert.equal((summarySheet.getCell('E8').value as ExcelJS.CellFormulaValue).result, 1) // Critical
  assert.equal((summarySheet.getCell('E9').value as ExcelJS.CellFormulaValue).result, 1) // Major
  assert.equal((summarySheet.getCell('E10').value as ExcelJS.CellFormulaValue).result, 1) // Minor
  assert.equal((summarySheet.getCell('E11').value as ExcelJS.CellFormulaValue).result, 1) // Trivial
  assert.equal((summarySheet.getCell('E12').value as ExcelJS.CellFormulaValue).result, 3) // Open defects (f-crit, f-minor, f-info; f-major is Reopened)

  // Verify siteInfo metadata rendered into Row 19
  const techVal = String(summarySheet.getCell('B19').value || '')
  assert.match(techVal, /Node\.js/)
  assert.match(techVal, /1\.3s|1\.2s/)

  // 4. Verify Defect Report severity sorting (Critical -> Major -> Minor -> Trivial) and TC linking
  assert.equal(defectSheet.getCell('A2').value, 'BUG_001')
  assert.equal(defectSheet.getCell('G2').value, 'Critical')
  assert.equal(defectSheet.getCell('B2').value, 'TC_FORMS_002')
  assert.equal(defectSheet.getCell('G3').value, 'Major')
  assert.equal(defectSheet.getCell('I3').value, 'Reopened')
  assert.equal(defectSheet.getCell('G4').value, 'Minor')
  assert.equal(defectSheet.getCell('G5').value, 'Trivial')
  assert.equal(defectSheet.getCell('B5').value, 'TC_AUTH_001')

  // Verify Test Execution row 2 links TC_FORMS_002 to BUG_001, BUG_002
  assert.equal(execSheet.getCell('B3').value, 'TC_FORMS_002')
  assert.equal(execSheet.getCell('H3').value, 'BUG_001, BUG_002')
  assert.equal(execSheet.getCell('D3').value, 'Staging')

  // 5. Verify bounded data validations (never whole-column J:J)
  const caseValidations = Object.keys((casesSheet as any).dataValidations?.model || {})
  assert.ok(caseValidations.length > 0)
  for (const addr of caseValidations) {
    assert.match(addr, /^[A-Z]+\d+(:[A-Z]+\d+)?$/)
    assert.ok(!addr.includes('J:J'))
  }

  // 6. Verify zero raw secret leaks across every cell in all 4 worksheets
  const forbiddenSecrets = ['SuperSecret123!', 'tok_live_abc', 'secret:login_pass']
  let sawMaskedSecret = false
  for (const ws of parsed.worksheets) {
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        const text = typeof cell.value === 'string' ? cell.value : ''
        if (text.includes('[secret]')) sawMaskedSecret = true
        for (const leak of forbiddenSecrets) {
          assert.equal(
            text.includes(leak),
            false,
            `Unexpected raw secret "${leak}" leaked in ${ws.name}!${cell.address}`
          )
        }
      })
    })
  }
  assert.ok(sawMaskedSecret, 'Expected masked [secret] placeholder in workbook cells')
})

test('buildExcelReportWorkbook preserves actualResult for in_progress items with step logs while keeping unexecuted pending items blank', async () => {
  const partialRun: ExcelRunInput = {
    id: 'run-uuid-946',
    runNumber: 946,
    mode: 'autonomous',
    status: 'cancelled',
    goal: 'Submit shipping address and verify confirmation email.',
    startedAt: '2026-12-10T11:00:00.000Z',
    finishedAt: '2026-12-10T11:00:45.000Z',
    durationMs: 45_000,
    task: {
      title: 'Partial Checkout Run',
      priority: 'medium',
      website: {
        name: 'Acme Storefront',
        baseUrl: 'https://shop.example.com',
        environment: 'staging',
      },
    },
    testScope: {
      goal: 'Submit shipping address and verify confirmation email.',
      startPath: '/checkout',
      pathPrefixes: ['/checkout'],
      items: [
        {
          id: 'chk-inprog',
          area: 'forms',
          kind: 'form_submit',
          title: 'Submit shipping address form',
          scenarios: ['Fill shipping details and click Save Address'],
          risk: 'mutating',
          status: 'in_progress',
          evidenceStepIds: ['step_001'],
        },
        {
          id: 'chk-pending',
          area: 'other',
          kind: 'other',
          title: 'Verify confirmation email',
          scenarios: ['Confirmation receipt appears after order submit'],
          risk: 'safe',
          status: 'pending',
          evidenceStepIds: [],
        },
      ],
    },
    stepLogs: [
      {
        id: 'log-inprog-1',
        caseId: 'case-1',
        stepId: 's1',
        status: 'failed',
        checkPerformed: 'Submit shipping address form',
        requestSummary: {
          autonomousStepId: 'step_001',
          checklistItemId: 'chk-inprog',
          actions: ['Clicked "Save Address"'],
          expect: { kind: 'url_changes' },
        },
        responseSummary: {
          detail: 'POST /api/shipping timed out after 15000ms',
          verdict: 'not_met',
        },
        errorMessage: 'Navigation timeout after 15000ms',
      },
    ],
  }

  const { buffer } = await buildExcelReportWorkbook(partialRun)
  const parsed = new ExcelJS.Workbook()
  await parsed.xlsx.load(Uint8Array.from(buffer).buffer)

  const casesSheet = parsed.getWorksheet('Test Cases')!
  assert.equal(casesSheet.getCell('J2').value, 'Not Run')
  assert.match(String(casesSheet.getCell('I2').value || ''), /POST \/api\/shipping timed out after 15000ms/)

  assert.equal(casesSheet.getCell('J3').value, 'Not Run')
  assert.equal(String(casesSheet.getCell('I3').value ?? ''), '')
})
