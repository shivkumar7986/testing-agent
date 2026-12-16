import type { StatusValue } from '@/components/domain/StatusBadge'
import type {
  FindingLifecycleTag,
  IssueDeltaSummary,
  ReportSummary,
  RunOverviewSummary,
  RunUsageSummary,
  SiteInfoSummary,
  TrackedIssueLinkedTask,
  TrackedIssueStatus,
} from '@testing-agent/shared'

export interface FindingTrackedIssueMeta {
  id: string
  status: TrackedIssueStatus
  firstSeenRunNumber: number | null
  occurrenceCount: number
  reopenedCount: number
  linkedTasks?: TrackedIssueLinkedTask[]
}

export interface StepLog {
  id: string
  runId: string
  caseId: string
  stepId: string
  caseTitle: string
  action?: string
  validationType: string
  status: StatusValue
  startedAt: string
  endedAt: string
  durationMs: number
  checkPerformed: string
  requestSummary?: {
    method?: string
    url?: string
    headers?: Record<string, string>
    body?: any
    autonomousStepId?: string
    checklistItemId?: string
    internal?: boolean
    thought?: string
    actions?: string[]
    blockedReasons?: string[]
    expect?: { kind?: string; text?: string }
    preUrl?: string
    postUrl?: string
  }
  responseSummary?: {
    statusCode?: number
    headers?: Record<string, string>
    bodyPreview?: string
    detail?: string
    verdict?: string
    screenshot?: string
    pageName?: string
    formName?: string
    inputName?: string
    testedFields?: string[]
    requiredFields?: string[]
    verifiedSummary?: string
  }
  failureSource?: string
  errorCategory?: 'assertion_failed' | 'target_unreachable' | 'auth_failed' | 'engine_error'
  errorMessage?: string
  qaNotes?: Array<{ id: string; author: string; note: string; createdAt: string }>
}

export interface Run {
  id: string
  taskId: string
  taskTitle: string
  websiteName: string
  environment: 'dev' | 'staging' | 'qa' | 'production'
  runNumber: number
  trigger: 'manual' | 'rerun' | 'schedule'
  goal?: string | null
  testScope?: {
    goal?: string
    startPath?: string
    items?: Array<{
      id: string
      area: string
      kind?: string
      title: string
      note?: string
      scenarios?: string[]
      risk: string
      status: string
      evidenceStepIds?: string[]
    }>
  } | null
  budgetState?: {
    stepsUsed?: number
    maxSteps?: number
    elapsedMs?: number
    maxWallMs?: number
    tokensUsed?: number
  } | null
  terminationReason?: string | null
  overview?: RunOverviewSummary | null
  siteInfo?: SiteInfoSummary | null
  usage?: RunUsageSummary | null
  issueDelta?: IssueDeltaSummary | null
  videoUrl?: string | null
  report?: { id: string; summary?: ReportSummary | null } | null
  findings?: Array<{
    id: string
    stepId?: string | null
    category: string
    severity: string
    title: string
    detail: string
    evidence?: string | null
    trackedIssueId?: string | null
    lifecycleTag?: FindingLifecycleTag | null
    trackedIssue?: FindingTrackedIssueMeta | null
  }>
  status: StatusValue
  executor: string
  startedAt: string
  finishedAt?: string
  dateLabel?: string
  durationMs: number
  passRate: number
  triggeredByName: string
  totalCases: number
  passedCases: number
  failedCases: number
  stepLogs: StepLog[]
}

export const INITIAL_RUNS: Record<string, Run> = {
  'run-941': {
    id: 'run-941',
    taskId: 'tsk-200',
    taskTitle: 'Invoice export CSV rules',
    websiteName: 'Billing Admin',
    environment: 'qa',
    runNumber: 941,
    trigger: 'manual',
    status: 'passed',
    executor: 'http',
    startedAt: '2026-11-19T15:25:00Z',
    finishedAt: '2026-11-19T15:25:08Z',
    dateLabel: '2026-11-19 15:25',
    durationMs: 8100,
    passRate: 100,
    triggeredByName: 'Aarav Mehta',
    totalCases: 6,
    passedCases: 6,
    failedCases: 0,
    stepLogs: [],
  },
  'run-940': {
    id: 'run-940',
    taskId: 'tsk-201',
    taskTitle: 'Dispatcher role redirect',
    websiteName: 'Logistics Portal',
    environment: 'staging',
    runNumber: 940,
    trigger: 'manual',
    status: 'failed',
    executor: 'http',
    startedAt: '2026-11-19T14:10:00Z',
    finishedAt: '2026-11-19T14:10:19Z',
    dateLabel: '2026-11-19 14:10',
    durationMs: 19300,
    passRate: 71.4,
    triggeredByName: 'Riya S.',
    totalCases: 7,
    passedCases: 5,
    failedCases: 2,
    stepLogs: [],
  },
  'run-939': {
    id: 'run-939',
    taskId: 'tsk-199',
    taskTitle: 'Guest coupon boundary',
    websiteName: 'Customer Checkout',
    environment: 'production',
    runNumber: 939,
    trigger: 'manual',
    status: 'passed',
    executor: 'http',
    startedAt: '2026-11-19T11:40:00Z',
    finishedAt: '2026-11-19T11:40:07Z',
    dateLabel: '2026-11-19 11:40',
    durationMs: 6800,
    passRate: 100,
    triggeredByName: 'System Automation',
    totalCases: 4,
    passedCases: 4,
    failedCases: 0,
    stepLogs: [],
  },
  'run-937': {
    id: 'run-937',
    taskId: 'tsk-201',
    taskTitle: 'Dispatcher role redirect',
    websiteName: 'Logistics Portal',
    environment: 'staging',
    runNumber: 937,
    trigger: 'manual',
    status: 'passed',
    executor: 'http',
    startedAt: '2026-11-18T18:05:00Z',
    finishedAt: '2026-11-18T18:05:14Z',
    dateLabel: '2026-11-18 18:05',
    durationMs: 14200,
    passRate: 100,
    triggeredByName: 'Alex M.',
    totalCases: 5,
    passedCases: 5,
    failedCases: 0,
    stepLogs: [],
  },
  'run-936': {
    id: 'run-936',
    taskId: 'tsk-200',
    taskTitle: 'TLS timeout check on /health',
    websiteName: 'Billing Admin',
    environment: 'qa',
    runNumber: 936,
    trigger: 'manual',
    status: 'error',
    executor: 'http',
    startedAt: '2026-11-18T09:20:00Z',
    finishedAt: '2026-11-18T09:20:30Z',
    dateLabel: '2026-11-18 09:20',
    durationMs: 30000,
    passRate: 0,
    triggeredByName: 'Audit Cron',
    totalCases: 3,
    passedCases: 0,
    failedCases: 3,
    stepLogs: [],
  },
  'run-mock-passed-issues': {
    id: 'run-mock-passed-issues',
    taskId: 'tsk-201',
    taskTitle: 'Sign in and verify workspace dashboard & form checks',
    websiteName: 'Customer Portal',
    environment: 'staging',
    runNumber: 945,
    trigger: 'manual',
    goal: 'Log in as an existing customer, validate account settings form rules, and confirm dashboard loads cleanly.',
    status: 'passed',
    executor: 'playwright',
    startedAt: '2026-12-09T10:15:00Z',
    finishedAt: '2026-12-09T10:16:18Z',
    dateLabel: '2026-12-09 10:15',
    durationMs: 78200,
    passRate: 100,
    triggeredByName: 'Aarav Mehta',
    totalCases: 3,
    passedCases: 3,
    failedCases: 0,
    testScope: {
      goal: 'Log in as an existing customer, validate account settings form rules, and confirm dashboard loads cleanly.',
      startPath: '/login',
      items: [
        {
          id: 'chk-1',
          area: 'auth',
          kind: 'auth',
          title: 'Sign in with valid customer credentials',
          note: 'Logged in and landed on /dashboard.',
          risk: 'mutating',
          status: 'passed',
          evidenceStepIds: ['step_001', 'step_002'],
        },
        {
          id: 'chk-2',
          area: 'settings',
          kind: 'form_validation',
          title: 'Verify account settings form validation rules',
          note: 'All 5 validation checks passed cleanly.',
          risk: 'safe',
          status: 'passed',
          evidenceStepIds: ['step_003'],
        },
        {
          id: 'chk-3',
          area: 'dashboard',
          kind: 'content',
          title: 'Verify billing summary & recent invoices load',
          note: 'Dashboard cards and table rows rendered with live data.',
          risk: 'safe',
          status: 'passed',
          evidenceStepIds: ['step_004'],
        },
      ],
    },
    overview: {
      verdict: 'passed',
      goalAchieved: true,
      headline: 'All 3 checks passed, with 1 background issue to review.',
      plainSummary:
        'Login, account settings validation, and dashboard loading worked end-to-end. One analytics endpoint returned HTTP 500 in the background on /dashboard.',
      achieved: [
        'Customer login succeeded cleanly and redirected to /dashboard.',
        'Account settings form rejected empty and malformed inputs (5/5 rules passed).',
        'Billing overview and invoice table rendered cleanly.',
      ],
      nextStep: 'Review the HTTP 500 error on /api/analytics/summary under Issues.',
      nextSteps: [
        'Investigate the HTTP 500 response from GET /api/analytics/summary on /dashboard.',
        'Review minor image-aspect and non-semantic button suggestions when polishing UI.',
      ],
      generatedBy: 'ai',
    },
    findings: [
      {
        id: 'f-945-1',
        stepId: 'step_004',
        category: 'console_network',
        severity: 'major',
        title: 'HTTP 500 on GET /api/analytics/summary',
        detail: 'Dashboard analytics widget endpoint returned status 500 while customer dashboard loaded.',
        evidence: JSON.stringify({ request: { method: 'GET', url: 'https://portal.example.com/api/analytics/summary' } }),
      },
      {
        id: 'f-945-2',
        stepId: 'step_004',
        category: 'console_network',
        severity: 'major',
        title: 'Console error: Failed to load resource: the server responded with a status of 500',
        detail: 'Console logged resource failure 500 for /api/analytics/summary.',
      },
      {
        id: 'f-945-3',
        stepId: 'step_003',
        category: 'layout',
        severity: 'minor',
        title: 'Slightly clipped label in mobile header',
        detail: 'Account role badge clips by 4px at 390px viewport width.',
      },
      {
        id: 'f-945-4',
        stepId: 'step_004',
        category: 'ui_accessibility',
        severity: 'info',
        title: 'Non-semantic clickable <div> element',
        detail: 'Summary card header uses a clickable <div> instead of a <button>.',
      },
    ],
    stepLogs: [
      {
        id: 'sl-945-1',
        runId: 'run-mock-passed-issues',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's1',
        caseTitle: 'Sign in with valid customer credentials',
        action: 'step_001: Filled "Email"; Filled "Password"; Clicked "Sign In"',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T10:15:02Z',
        endedAt: '2026-12-09T10:15:06Z',
        durationMs: 4100,
        checkPerformed: 'Sign in form submission',
        requestSummary: {
          autonomousStepId: 'step_001',
          checklistItemId: 'chk-1',
          actions: [
            'Filled "Email" ("qa.customer@example.com")',
            'Filled "Password" ([secret])',
            'Clicked "Sign In"',
          ],
          expect: { kind: 'url_changes' },
          preUrl: 'https://portal.example.com/login',
          postUrl: 'https://portal.example.com/dashboard',
        },
        responseSummary: {
          detail: 'Signed in and navigated to /dashboard',
          verdict: 'met',
        },
      },
      {
        id: 'sl-945-2',
        runId: 'run-mock-passed-issues',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's2',
        caseTitle: 'Sign in with valid customer credentials',
        action: 'step_002: Opened /settings/account',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T10:15:07Z',
        endedAt: '2026-12-09T10:15:09Z',
        durationMs: 2100,
        checkPerformed: 'Navigate to settings',
        requestSummary: {
          autonomousStepId: 'step_002',
          checklistItemId: 'chk-1',
          actions: ['Opened /settings/account'],
          expect: { kind: 'url_changes' },
          preUrl: 'https://portal.example.com/dashboard',
          postUrl: 'https://portal.example.com/settings/account',
        },
        responseSummary: {
          detail: 'Opened /settings/account cleanly',
          verdict: 'met',
        },
      },
      {
        id: 'sl-945-3',
        runId: 'run-mock-passed-issues',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's3',
        caseTitle: 'Verify account settings form validation rules',
        action: 'step_003: Ran 5 form standard checks',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T10:15:10Z',
        endedAt: '2026-12-09T10:15:24Z',
        durationMs: 14000,
        checkPerformed: 'Account settings validation',
        requestSummary: {
          autonomousStepId: 'step_003',
          checklistItemId: 'chk-2',
          actions: ['Ran 5 form standard checks'],
          preUrl: 'https://portal.example.com/settings/account',
          postUrl: 'https://portal.example.com/settings/account',
        },
        responseSummary: {
          detail: '5 of 5 negative validation checks passed on Account Settings Form.',
          verdict: 'met',
        },
      },
      {
        id: 'sl-945-v1',
        runId: 'run-mock-passed-issues',
        caseId: '00000000-0000-4000-8000-000000000002',
        stepId: 'v1',
        caseTitle: 'Account Settings Form',
        action: 'Empty / Required field validation',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T10:15:12Z',
        endedAt: '2026-12-09T10:15:14Z',
        durationMs: 1800,
        checkPerformed: 'Empty / Required field validation',
        responseSummary: {
          pageName: 'Account Settings',
          formName: 'Account Settings Form',
          testedFields: ['Full Name', 'Email'],
          requiredFields: ['Full Name', 'Email'],
          verifiedSummary: 'Blocked empty submit and highlighted required inputs.',
        },
      },
      {
        id: 'sl-945-v2',
        runId: 'run-mock-passed-issues',
        caseId: '00000000-0000-4000-8000-000000000002',
        stepId: 'v2',
        caseTitle: 'Account Settings Form',
        action: 'Email, contact & URL format validation',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T10:15:15Z',
        endedAt: '2026-12-09T10:15:17Z',
        durationMs: 1700,
        checkPerformed: 'Email, contact & URL format validation',
        responseSummary: {
          pageName: 'Account Settings',
          formName: 'Account Settings Form',
          testedFields: ['Email', 'Phone'],
          verifiedSummary: 'Rejected malformed email and non-numeric phone values.',
        },
      },
      {
        id: 'sl-945-4',
        runId: 'run-mock-passed-issues',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's4',
        caseTitle: 'Verify billing summary & recent invoices load',
        action: 'step_004: Opened /dashboard',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T10:15:25Z',
        endedAt: '2026-12-09T10:15:28Z',
        durationMs: 3100,
        checkPerformed: 'Verify dashboard content',
        requestSummary: {
          autonomousStepId: 'step_004',
          checklistItemId: 'chk-3',
          actions: ['Opened /dashboard'],
          expect: { kind: 'text_appears', text: 'Recent Invoices' },
          preUrl: 'https://portal.example.com/settings/account',
          postUrl: 'https://portal.example.com/dashboard',
        },
        responseSummary: {
          detail: 'Recent Invoices section and billing totals appeared cleanly.',
          verdict: 'met',
        },
      },
    ],
  },
  'run-mock-partial': {
    id: 'run-mock-partial',
    taskId: 'tsk-202',
    taskTitle: 'New vendor onboarding + 2FA payout verification',
    websiteName: 'Merchant Hub',
    environment: 'staging',
    runNumber: 944,
    trigger: 'manual',
    goal: 'Create a vendor profile, verify 2FA OTP prompt, and confirm payout summary renders.',
    status: 'failed',
    executor: 'playwright',
    startedAt: '2026-12-09T09:40:00Z',
    finishedAt: '2026-12-09T09:44:20Z',
    dateLabel: '2026-12-09 09:40',
    durationMs: 260000,
    passRate: 50,
    triggeredByName: 'Aarav Mehta',
    totalCases: 4,
    passedCases: 2,
    failedCases: 0,
    terminationReason: 'blocked_by_challenge',
    testScope: {
      goal: 'Create a vendor profile, verify 2FA OTP prompt, and confirm payout summary renders.',
      startPath: '/vendors/new',
      items: [
        {
          id: 'chk-p1',
          area: 'onboarding',
          kind: 'navigation',
          title: 'Open new vendor onboarding form',
          note: 'Navigated to /vendors/new and verified all inputs rendered.',
          risk: 'safe',
          status: 'passed',
          evidenceStepIds: ['step_001'],
        },
        {
          id: 'chk-p2',
          area: 'onboarding',
          kind: 'form_submit',
          title: 'Submit vendor business details',
          note: 'Submitted business details and proceeded to verification.',
          risk: 'mutating',
          status: 'passed',
          evidenceStepIds: ['step_002', 'step_003'],
        },
        {
          id: 'chk-p3',
          area: 'security',
          kind: 'auth',
          title: 'Complete 2FA OTP verification step',
          note: 'OTP verification timed out after waiting for a live 6-digit code.',
          risk: 'mutating',
          status: 'blocked',
          evidenceStepIds: ['step_004'],
        },
        {
          id: 'chk-p4',
          area: 'payouts',
          kind: 'content',
          title: 'Verify payout bank summary appears',
          note: 'Could not be tested because 2FA verification did not complete.',
          risk: 'safe',
          status: 'skipped',
          evidenceStepIds: [],
        },
      ],
    },
    overview: {
      verdict: 'partial',
      goalAchieved: false,
      headline: '2 of 4 checks passed; 2 checks could not be tested.',
      plainSummary:
        'Vendor onboarding form opening and submission passed cleanly. The remaining 2 checks could not be tested because the 2FA OTP prompt timed out waiting for a verification code.',
      achieved: [
        'Opened /vendors/new with all vendor onboarding fields visible.',
        'Selected country and submitted vendor business profile cleanly.',
      ],
      issue: {
        why: 'The 2FA verification prompt timed out before a live OTP code was entered.',
        where: '/vendors/verify-otp',
        how: 'Vendor profile submission succeeded and opened the OTP verification step, where waiting for user OTP input expired.',
      },
      nextStep: 'Re-run with an active mailbox or authenticator ready to enter the 6-digit OTP code.',
      nextSteps: [
        'Keep the test mailbox or authenticator open and re-run to supply the 6-digit OTP within 3 minutes.',
        'Alternatively, enable a deterministic test OTP bypass in your staging environment.',
      ],
      generatedBy: 'ai',
    },
    findings: [],
    stepLogs: [
      {
        id: 'sl-944-1',
        runId: 'run-mock-partial',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's1',
        caseTitle: 'Open new vendor onboarding form',
        action: 'step_001: Opened /vendors/new',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T09:40:05Z',
        endedAt: '2026-12-09T09:40:07Z',
        durationMs: 2100,
        checkPerformed: 'Open onboarding form',
        requestSummary: {
          autonomousStepId: 'step_001',
          checklistItemId: 'chk-p1',
          actions: ['Opened /vendors/new'],
          preUrl: 'https://merchant.example.com/',
          postUrl: 'https://merchant.example.com/vendors/new',
        },
        responseSummary: { detail: 'Onboarding form visible.', verdict: 'met' },
      },
      {
        id: 'sl-944-internal',
        runId: 'run-mock-partial',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's2',
        caseTitle: 'Submit vendor business details',
        action: 'step_002: Re-checking form state after country dropdown update',
        validationType: 'autonomous',
        status: 'skipped',
        startedAt: '2026-12-09T09:40:08Z',
        endedAt: '2026-12-09T09:40:09Z',
        durationMs: 900,
        checkPerformed: 'Internal planning step',
        requestSummary: {
          autonomousStepId: 'step_002',
          checklistItemId: 'chk-p2',
          internal: true,
          actions: [],
          thought: 'Waiting for city list refresh before selecting state.',
          preUrl: 'https://merchant.example.com/vendors/new',
          postUrl: 'https://merchant.example.com/vendors/new',
        },
        responseSummary: { detail: 'Refreshed observation.', verdict: 'met' },
      },
      {
        id: 'sl-944-3',
        runId: 'run-mock-partial',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's3',
        caseTitle: 'Submit vendor business details',
        action: 'step_003: Filled "Business Name"; Selected "Dubai" in "City"; Clicked "Continue"',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T09:40:10Z',
        endedAt: '2026-12-09T09:40:14Z',
        durationMs: 3900,
        checkPerformed: 'Submit business details',
        requestSummary: {
          autonomousStepId: 'step_003',
          checklistItemId: 'chk-p2',
          actions: [
            'Filled "Business Name" ("Northwind Logistics LLC")',
            'Selected "Dubai" in "City"',
            'Clicked "Continue"',
          ],
          expect: { kind: 'url_changes' },
          preUrl: 'https://merchant.example.com/vendors/new',
          postUrl: 'https://merchant.example.com/vendors/verify-otp',
        },
        responseSummary: { detail: 'Moved to OTP verification step.', verdict: 'met' },
      },
      {
        id: 'sl-944-4',
        runId: 'run-mock-partial',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's4',
        caseTitle: 'Complete 2FA OTP verification step',
        action: 'step_004: Requested OTP verification code',
        validationType: 'autonomous',
        status: 'skipped',
        startedAt: '2026-12-09T09:40:15Z',
        endedAt: '2026-12-09T09:43:15Z',
        durationMs: 180000,
        checkPerformed: 'Wait for OTP input',
        requestSummary: {
          autonomousStepId: 'step_004',
          checklistItemId: 'chk-p3',
          actions: ['Requested OTP verification code'],
          preUrl: 'https://merchant.example.com/vendors/verify-otp',
          postUrl: 'https://merchant.example.com/vendors/verify-otp',
        },
        responseSummary: { detail: 'OTP prompt expired without code submission.', verdict: 'unclear' },
      },
    ],
  },
  'run-mock-failed': {
    id: 'run-mock-failed',
    taskId: 'tsk-203',
    taskTitle: 'Profile update save & confirmation check',
    websiteName: 'Member Workspace',
    environment: 'qa',
    runNumber: 943,
    trigger: 'manual',
    goal: 'Update display name and timezone on /profile, click Save Changes, and confirm success notice.',
    status: 'failed',
    executor: 'playwright',
    startedAt: '2026-12-09T08:10:00Z',
    finishedAt: '2026-12-09T08:10:42Z',
    dateLabel: '2026-12-09 08:10',
    durationMs: 42300,
    passRate: 33,
    triggeredByName: 'Aarav Mehta',
    totalCases: 3,
    passedCases: 1,
    failedCases: 1,
    testScope: {
      goal: 'Update display name and timezone on /profile, click Save Changes, and confirm success notice.',
      startPath: '/profile',
      items: [
        {
          id: 'chk-f1',
          area: 'profile',
          kind: 'navigation',
          title: 'Load account profile page',
          note: 'Profile settings page loaded with existing fields.',
          risk: 'safe',
          status: 'passed',
          evidenceStepIds: ['step_001'],
        },
        {
          id: 'chk-f2',
          area: 'profile',
          kind: 'form_submit',
          title: 'Save updated profile name and timezone',
          note: 'Submitting Save Changes returned HTTP 500 Internal Server Error.',
          risk: 'mutating',
          status: 'failed',
          evidenceStepIds: ['step_002'],
        },
        {
          id: 'chk-f3',
          area: 'profile',
          kind: 'content',
          title: 'Verify updated name persists after reload',
          note: 'Could not be tested because saving profile changes failed.',
          risk: 'safe',
          status: 'skipped',
          evidenceStepIds: [],
        },
      ],
    },
    overview: {
      verdict: 'failed',
      goalAchieved: false,
      headline: 'Profile save failed with a server error (HTTP 500).',
      plainSummary:
        'Opening /profile succeeded, but clicking "Save Changes" triggered an HTTP 500 error from PATCH /api/profile. As a result, persistence after reload could not be tested.',
      achieved: ['Profile form rendered with current account fields.'],
      issue: {
        why: 'PATCH /api/profile returned HTTP 500 Internal Server Error when saving changes.',
        where: '/profile',
        how: 'Updated Full Name and selected timezone, then clicked "Save Changes", which failed with a 500 server error.',
      },
      nextStep: 'Fix the server exception in PATCH /api/profile and re-run the task.',
      nextSteps: [
        'Inspect server logs for PATCH /api/profile returning HTTP 500.',
        'Re-run the test once the backend save handler is fixed to also verify persistence after reload.',
      ],
      generatedBy: 'ai',
    },
    findings: [
      {
        id: 'f-943-1',
        stepId: 'step_002',
        category: 'console_network',
        severity: 'critical',
        title: 'HTTP 500 on PATCH /api/profile',
        detail: 'Saving profile changes failed because the server returned 500 Internal Server Error.',
        evidence: JSON.stringify({ request: { method: 'PATCH', url: 'https://app.example.com/api/profile' } }),
      },
      {
        id: 'f-943-2',
        stepId: 'step_002',
        category: 'console_network',
        severity: 'critical',
        title: 'Console error: Failed to load resource: the server responded with a status of 500',
        detail: 'Browser console recorded failed PATCH /api/profile (status 500).',
      },
      {
        id: 'f-943-3',
        stepId: 'step_002',
        category: 'functional',
        severity: 'major',
        title: 'Profile changes were not saved',
        detail: 'Page showed generic "Something went wrong" banner after clicking Save Changes.',
      },
    ],
    stepLogs: [
      {
        id: 'sl-943-1',
        runId: 'run-mock-failed',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's1',
        caseTitle: 'Load account profile page',
        action: 'step_001: Opened /profile',
        validationType: 'autonomous',
        status: 'passed',
        startedAt: '2026-12-09T08:10:02Z',
        endedAt: '2026-12-09T08:10:04Z',
        durationMs: 1900,
        checkPerformed: 'Open profile page',
        requestSummary: {
          autonomousStepId: 'step_001',
          checklistItemId: 'chk-f1',
          actions: ['Opened /profile'],
          preUrl: 'https://app.example.com/dashboard',
          postUrl: 'https://app.example.com/profile',
        },
        responseSummary: { detail: 'Loaded /profile.', verdict: 'met' },
      },
      {
        id: 'sl-943-2',
        runId: 'run-mock-failed',
        caseId: '00000000-0000-4000-8000-000000000001',
        stepId: 's2',
        caseTitle: 'Save updated profile name and timezone',
        action: 'step_002: Filled "Full Name"; Selected "Asia/Dubai" in "Timezone"; Clicked "Save Changes"',
        validationType: 'autonomous',
        status: 'failed',
        startedAt: '2026-12-09T08:10:05Z',
        endedAt: '2026-12-09T08:10:11Z',
        durationMs: 6200,
        checkPerformed: 'Save profile form',
        errorMessage: 'Server returned HTTP 500 on PATCH /api/profile',
        requestSummary: {
          autonomousStepId: 'step_002',
          checklistItemId: 'chk-f2',
          actions: [
            'Filled "Full Name" ("Aarav QA")',
            'Selected "Asia/Dubai" in "Timezone"',
            'Clicked "Save Changes"',
          ],
          expect: { kind: 'text_appears', text: 'Profile saved' },
          preUrl: 'https://app.example.com/profile',
          postUrl: 'https://app.example.com/profile',
        },
        responseSummary: {
          detail: 'Expected confirmation "Profile saved" did not appear; PATCH /api/profile failed with HTTP 500.',
          verdict: 'not_met',
        },
      },
    ],
  },
  // Alias for backward-compat
  'r1': {
    id: 'run-941',
    taskId: 'tsk-200',
    taskTitle: 'Invoice export CSV rules',
    websiteName: 'Billing Admin',
    environment: 'qa',
    runNumber: 941,
    trigger: 'manual',
    status: 'passed',
    executor: 'http',
    startedAt: '2026-11-19T15:25:00Z',
    finishedAt: '2026-11-19T15:25:08Z',
    dateLabel: '2026-11-19 15:25',
    durationMs: 8100,
    passRate: 100,
    triggeredByName: 'Aarav Mehta',
    totalCases: 6,
    passedCases: 6,
    failedCases: 0,
    stepLogs: [],
  },
}
