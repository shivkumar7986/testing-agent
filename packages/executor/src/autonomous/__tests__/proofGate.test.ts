// Deterministic unit tests for EvidenceLedger, ProofContracts, Latched Negatives, and Bugs A–F.
// Run with `npx tsx --test packages/executor/src/autonomous/__tests__/proofGate.test.ts` (or compiled `node --test`).
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Page } from 'playwright'
import type { ChecklistItem, Finding, TestScope } from '@testing-agent/shared'
import { RunMemory } from '@testing-agent/ai'
import { deriveCompliantPassword, type AuthController } from '../authController'
import type { CapturedFeedbackEvent } from '../feedbackCollector'
import { runDetectors } from '../detectors'
import { FORWARD_SUBMIT_BTN_RE, type Observation, type ObservedElement } from '../observe'
import {
  EvidenceLedger,
  classifyRole,
  classifyView,
  compileContract,
  evaluatePass,
  isNativeSubmitOrImageHint,
  makePassGate,
  sessionFingerprint,
  toProofActionType,
} from '../proofGate'
import type { TelemetryRequestEntry } from '../telemetry'
import { ACCOUNT_UNVERIFIED_RE, verifyExpectation } from '../verify'
import {
  AUTH_PREREQUISITE_ITEM_NOTE,
  applyAuthPrerequisitePostRecord,
  planAuthPrerequisiteGuard,
} from '../../runner/authPrerequisiteGuard'
import { reconcilePostRegLoginConfirmation } from '../../runner/reconcile'
import { createRunnerLoopState } from '../../runner/types'
import {
  PREVIEW_AUTH_BLOCK_CAP,
  buildMinWordCountHint,
  checkPreviewPrematureAuthGuard,
  ensurePreviewScreenPinnedNote,
  filterPrematureRegistrationFindings,
  findPreviewFinalSubmitCta,
  resolveNavigationPath,
  syncPreviewScreenState,
} from '../../autonomousRunner'

// --- Test Builders ---

function makeEl(overrides: Partial<ObservedElement> & Pick<ObservedElement, 'id' | 'name'>): ObservedElement {
  return {
    tag: 'button',
    role: 'button',
    region: 'main',
    inView: true,
    state: { enabled: true },
    inDialog: false,
    occluded: false,
    nonSemantic: false,
    sig: `main|button|${overrides.name}|1`,
    ...overrides,
  }
}

function makeObs(overrides: Partial<Observation> = {}): Observation {
  return {
    url: 'https://example.test/',
    pathname: '/',
    title: 'Example App',
    pageType: 'landing',
    breadcrumbs: [],
    headings: [],
    dialogs: [],
    hasFloatingPopup: false,
    alerts: [],
    forms: [],
    tables: [],
    brokenImages: [],
    elements: [],
    formState: [],
    pager: '',
    hasCanvasOrSvgChart: false,
    crossOriginFrames: [],
    fingerprint: 'fp-1',
    structuralFp: 'sfp-1',
    telemetry: {
      consoleErrors: [],
      failedRequests: [],
      dialogMessages: [],
    },
    ...overrides,
  }
}

function makeScope(items: ChecklistItem[]): TestScope {
  return {
    goal: 'Register a business account, log in, and verify profile',
    startPath: '/',
    pathPrefixes: ['/'],
    items,
    assumptions: [],
  }
}

function makeItem(overrides: Partial<ChecklistItem> & Pick<ChecklistItem, 'id' | 'title' | 'kind'>): ChecklistItem {
  return {
    area: 'forms',
    scenarios: [],
    risk: overrides.kind === 'content' ? 'safe' : 'mutating',
    status: 'pending',
    evidenceStepIds: [],
    ...overrides,
  }
}

function makeMockPage(opts?: {
  url?: string
  cookies?: Array<{ name: string; value: string; httpOnly?: boolean }>
  localStorage?: Record<string, string>
  sessionStorage?: Record<string, string>
  throwOnCookies?: boolean
  throwOnEvaluate?: boolean
}): Page {
  const localData = opts?.localStorage ?? {}
  const sessionData = opts?.sessionStorage ?? {}
  const mockPage = {
    url: () => opts?.url ?? 'https://example.test/',
    waitForTimeout: async () => {},
    context: () => ({
      cookies: async () => {
        if (opts?.throwOnCookies) throw new Error('Target closed')
        return opts?.cookies ?? []
      },
    }),
    evaluate: async (fn: unknown) => {
      if (opts?.throwOnEvaluate) throw new Error('Execution context was destroyed')
      const fnStr = String(fn)
      if (fnStr.includes('localStorage')) {
        return {
          local: Object.entries(localData),
          session: Object.entries(sessionData),
        }
      }
      if (fnStr.includes('bodyOnly')) {
        return { bodyOnly: '', fieldVals: '' }
      }
      if (fnStr.includes('explicitMatches')) {
        return { explicitMatches: [], modalMatches: [] }
      }
      if (fnStr.includes('containerSel')) {
        return []
      }
      if (fnStr.includes('checkValidity')) {
        return { hasForm: false, valid: true, message: '', label: '', validationMessage: '' }
      }
      if (fnStr.includes('explicitErrorSelectors') || fnStr.includes('semanticAlertSel')) {
        return { errors: [], successes: [], statuses: [] }
      }
      return ''
    },
  }
  return mockPage as unknown as Page
}

function wireMemory(scope: TestScope, ledger: EvidenceLedger): { memory: RunMemory; pendingNotes: string[] } {
  const memory = new RunMemory(scope)
  const pendingNotes: string[] = []
  memory.setPassGate(
    makePassGate(ledger, () => memory.scope.items),
    (_itemId, decision) => {
      if (decision.nudge && !pendingNotes.includes(decision.nudge)) {
        pendingNotes.push(decision.nudge)
      }
    }
  )
  return { memory, pendingNotes }
}

// --- Replay Tests ---

describe('proofGate Phase 1 replays', () => {
  it('1. Replays exact epageindia failure trace and blocks chk-2, chk-4, chk-5', async () => {
    const scope = makeScope([
      makeItem({ id: 'chk-2', title: 'Register Business Account', kind: 'form_submit', area: 'forms' }),
      makeItem({ id: 'chk-4', title: 'Sign In with Registered Account', kind: 'auth', area: 'overlays' }),
      makeItem({ id: 'chk-5', title: 'Verify User Profile', kind: 'content', area: 'other' }),
    ])
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const { memory, pendingNotes } = wireMemory(scope, ledger)

    const entered = ['Acme QA Co', 'qa1234@example.com', '9876543210', 'Mumbai']
    const headerSignIn = makeEl({
      id: 'e1',
      tag: 'a',
      role: 'link',
      name: 'Sign in',
      region: 'header',
      rect: { x: 1120, y: 18, width: 70, height: 32 },
    })

    const regFormPre = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Register Business'],
      forms: [{ id: 'reg-form', fields: ['Company', 'Email', 'Phone', 'City'], requiredCount: 4, unfilledRequiredIds: [], missingRequired: [] }],
      elements: [
        headerSignIn,
        makeEl({ id: 'e2', tag: 'input', role: 'textbox', name: 'Company', state: { enabled: true, value: 'Acme QA Co' } }),
        makeEl({ id: 'e3', tag: 'input', role: 'textbox', widget: 'email', name: 'Email', state: { enabled: true, value: 'qa1234@example.com' } }),
        makeEl({ id: 'e4', tag: 'input', role: 'textbox', name: 'Phone', state: { enabled: true, value: '9876543210' } }),
        makeEl({ id: 'e5', tag: 'input', role: 'textbox', name: 'City', state: { enabled: true, value: 'Mumbai' } }),
        makeEl({ id: 'e6', tag: 'button', role: 'button', name: 'Preview & Submit', actionHint: 'type=submit' }),
      ],
      fingerprint: 'reg-pre',
      structuralFp: 'reg-sfp',
    })

    assert.equal(FORWARD_SUBMIT_BTN_RE.test('Preview & Submit'), false)
    ledger.seedInitialView(regFormPre, entered)

    // Step 1: Click "Preview & Submit" -> HTTP 200 self-POST lands on preview_confirm with echoed values + info snippet
    const previewPost = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Preview Registration Details'],
      bodyTextSample: 'Acme QA Co qa1234@example.com 9876543210 Mumbai',
      elements: [
        headerSignIn,
        makeEl({ id: 'e10', tag: 'button', role: 'button', name: 'Edit' }),
        makeEl({ id: 'e11', tag: 'button', role: 'button', name: 'SUBMIT', actionHint: 'type=submit' }),
      ],
      fingerprint: 'reg-preview',
      structuralFp: 'reg-preview-sfp',
    })

    const preView1 = classifyView(regFormPre, entered)
    const postView1 = classifyView(previewPost, entered, { preEditableCount: preView1.editableCount })
    assert.equal(postView1.kind, 'preview_confirm')
    assert.equal(postView1.unauthTrigger, true)
    assert.ok(postView1.echoRatio >= 0.5)

    const previewReq: TelemetryRequestEntry[] = [
      { method: 'POST', url: 'https://example.test/register', resourceType: 'document', sameOrigin: true, status: 200, startedAt: 10 },
    ]
    const infoFeedback: CapturedFeedbackEvent[] = [
      { text: 'Acme QA Co qa1234@example.com 9876543210 Mumbai', tone: 'info', kind: 'confirmation', persisted: true },
    ]
    const verify1 = await verifyExpectation(
      makeMockPage({ url: 'https://example.test/register' }),
      { kind: 'text_appears', text: 'success' },
      regFormPre,
      previewPost,
      'step_001',
      {
        isSubmission: true,
        submitLabel: 'Preview & Submit',
        baseOrigin: 'https://example.test',
        postView: postView1,
        windowRequests: previewReq,
        postFeedback: { errors: [], successes: [], statuses: [] },
        capturedFeedback: infoFeedback,
      }
    )
    assert.equal(verify1.verdict, 'unclear')
    assert.equal(verify1.submissionVerified, false)
    assert.equal(verify1.intermediate, true)

    ledger.recordStep({
      stepId: 'step_001',
      pre: regFormPre,
      post: previewPost,
      preView: preView1,
      postView: postView1,
      actionType: 'click',
      label: 'Preview & Submit',
      verdict: verify1.verdict,
      requests: previewReq,
      feedback: infoFeedback,
      enteredValues: entered,
    })

    // Mid-run pass proposal for chk-2 must be downgraded to in_progress
    assert.equal(memory.transition('chk-2', 'passed', { stepId: 'step_001', force: true }), false)
    assert.equal(memory.item('chk-2')?.status, 'in_progress')

    // Step 2: Blocked final SUBMIT
    ledger.recordStep({
      stepId: 'step_002',
      pre: previewPost,
      post: previewPost,
      actionType: 'other',
      label: 'SUBMIT',
      verdict: 'not_met',
      enteredValues: entered,
    })

    // Step 3: Click header "Sign in" -> login modal opens over /register (background headings still present)
    const loginModalObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Register Business'],
      dialogs: [{ title: 'Sign In', closeId: 'e20' }],
      elements: [
        headerSignIn,
        makeEl({ id: 'e20', tag: 'button', role: 'button', name: '×', region: 'modal', inDialog: true }),
        makeEl({ id: 'e21', tag: 'input', role: 'textbox', widget: 'email', name: 'Email', region: 'modal', inDialog: true }),
        makeEl({ id: 'e22', tag: 'input', role: 'textbox', widget: 'password', name: 'Password', region: 'modal', inDialog: true }),
        makeEl({ id: 'e23', tag: 'button', role: 'button', name: 'Sign In', region: 'modal', inDialog: true }),
      ],
      fingerprint: 'login-modal',
      structuralFp: 'login-modal-sfp',
    })
    const step3 = ledger.recordStep({
      stepId: 'step_003',
      pre: previewPost,
      post: loginModalObs,
      actionType: 'click',
      label: 'Sign in',
      verdict: 'met',
    })
    assert.equal(step3.postView.kind, 'auth_dialog')
    assert.equal(step3.role, 'open_auth_dialog')

    // Step 4: standardChecks inside login modal -> role 'other', no auth latch
    const step4 = ledger.recordStep({
      stepId: 'step_004',
      pre: loginModalObs,
      post: loginModalObs,
      actionType: 'standardChecks',
      label: '',
      verdict: 'not_met',
      feedback: [{ text: 'Invalid email', tone: 'danger', kind: 'alert', persisted: true }],
    })
    assert.equal(step4.role, 'other')
    assert.equal(ledger.openLatch('auth'), undefined)

    // Step 5: Real Sign In submit -> "Wrong Username or Password" -> opens 'auth' latch
    assert.equal(ACCOUNT_UNVERIFIED_RE.test('Wrong Username or Password'), false)
    assert.equal(ACCOUNT_UNVERIFIED_RE.test('Invalid credentials'), false)

    const loginFailObs = makeObs({
      ...loginModalObs,
      alerts: ['Wrong Username or Password'],
      fingerprint: 'login-fail',
    })
    const step5 = ledger.recordStep({
      stepId: 'step_005',
      pre: loginModalObs,
      post: loginFailObs,
      actionType: 'click',
      label: 'Sign In',
      verdict: 'not_met',
      feedback: [{ text: 'Wrong Username or Password', tone: 'danger', kind: 'alert', persisted: true }],
      newErrors: ['Wrong Username or Password'],
    })
    assert.equal(step5.role, 'auth_submit')
    assert.ok(ledger.openLatch('auth'))
    assert.equal(memory.transition('chk-4', 'passed', { stepId: 'step_005', force: true }), false)
    assert.equal(memory.item('chk-4')?.status, 'in_progress')

    // Path E guard: reconcilePostRegLoginConfirmation must NOT pass chk-2 without confirmed non-preview submit
    reconcilePostRegLoginConfirmation({
      verifyDetail: 'Account creation confirmed via login check — Website error: "Wrong Username or Password"',
      stepId: 'step_005',
      goal: scope.goal,
      memory,
      auth: { completePostRegLoginVerification() {} } as unknown as AuthController,
      pendingNotes,
      ledger,
    })
    assert.notEqual(memory.item('chk-2')?.status, 'passed')

    // Step 6: Close login modal with header Sign in still visible
    const closedObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      elements: [headerSignIn],
      fingerprint: 'closed-after-fail',
    })
    const step6 = ledger.recordStep({
      stepId: 'step_006',
      pre: loginFailObs,
      post: closedObs,
      actionType: 'click',
      label: '×',
      isCloseTarget: true,
      verdict: 'met',
    })
    assert.equal(step6.role, 'close_dialog')
    assert.ok(ledger.openLatch('auth'))
    assert.equal(ledger.latestView?.unauthTrigger, true)
    assert.equal(memory.transition('chk-5', 'passed', { stepId: 'step_006', force: true }), false)
    assert.equal(memory.item('chk-5')?.status, 'in_progress')

    // Finish phase: chk-2 -> blocked, chk-4 -> failed (open auth latch), chk-5 -> blocked
    ledger.finishing = true
    try {
      assert.equal(memory.transition('chk-2', 'passed', { force: true }), false)
      assert.equal(memory.transition('chk-4', 'passed', { force: true }), false)
      assert.equal(memory.transition('chk-5', 'passed', { force: true }), false)
    } finally {
      ledger.finishing = false
    }

    assert.equal(memory.item('chk-2')?.status, 'blocked')
    assert.equal(memory.item('chk-4')?.status, 'failed')
    assert.equal(memory.item('chk-5')?.status, 'blocked')
    assert.ok(pendingNotes.length >= 1)
  })

  it('2. Positive control: Preview -> final SUBMIT -> Sign In (session + no unauthTrigger) -> Profile all pass', () => {
    const scope = makeScope([
      makeItem({ id: 'chk-2', title: 'Register Business Account', kind: 'form_submit', area: 'forms' }),
      makeItem({ id: 'chk-4', title: 'Sign In with Registered Account', kind: 'auth', area: 'overlays' }),
      makeItem({ id: 'chk-5', title: 'Verify User Profile', kind: 'content', area: 'other' }),
    ])
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const { memory } = wireMemory(scope, ledger)

    const entered = ['Acme QA Co', 'qa5678@example.com', '9876543210']
    const headerSignIn = makeEl({
      id: 'e1',
      tag: 'a',
      role: 'link',
      name: 'Sign in',
      region: 'header',
    })
    const regPre = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      forms: [{ id: 'reg', fields: ['Company', 'Email', 'Phone'], requiredCount: 3, unfilledRequiredIds: [], missingRequired: [] }],
      elements: [
        headerSignIn,
        makeEl({ id: 'e2', tag: 'input', role: 'textbox', name: 'Company', state: { enabled: true, value: 'Acme QA Co' } }),
        makeEl({ id: 'e3', tag: 'input', role: 'textbox', widget: 'email', name: 'Email', state: { enabled: true, value: 'qa5678@example.com' } }),
        makeEl({ id: 'e4', tag: 'input', role: 'textbox', name: 'Phone', state: { enabled: true, value: '9876543210' } }),
        makeEl({ id: 'e5', tag: 'button', role: 'button', name: 'Preview & Submit' }),
      ],
    })
    const previewObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      bodyTextSample: 'Acme QA Co qa5678@example.com 9876543210',
      elements: [
        headerSignIn,
        makeEl({ id: 'e6', tag: 'button', role: 'button', name: 'Edit' }),
        makeEl({ id: 'e7', tag: 'button', role: 'button', name: 'SUBMIT', actionHint: 'type=submit' }),
      ],
    })

    // Step 1: Preview
    ledger.recordStep({
      stepId: 'step_001',
      pre: regPre,
      post: previewObs,
      actionType: 'click',
      label: 'Preview & Submit',
      verdict: 'unclear',
      enteredValues: entered,
    })

    // Step 2: Final SUBMIT -> non-preview /register/success + 200 POST
    const regSuccessObs = makeObs({
      url: 'https://example.test/register/success',
      pathname: '/register/success',
      headings: ['Registration Complete'],
      alerts: ['Account created successfully'],
      elements: [headerSignIn],
    })
    ledger.recordStep({
      stepId: 'step_002',
      pre: previewObs,
      post: regSuccessObs,
      actionType: 'click',
      label: 'SUBMIT',
      verdict: 'met',
      requests: [{ method: 'POST', url: 'https://example.test/api/register', resourceType: 'fetch', sameOrigin: true, status: 200, startedAt: 20 }],
      feedback: [{ text: 'Account created successfully', tone: 'success', kind: 'alert', persisted: true }],
    })
    assert.equal(memory.transition('chk-2', 'passed', { stepId: 'step_002', force: true }), true)
    assert.equal(memory.item('chk-2')?.status, 'passed')

    // Step 3: Open Sign In modal
    const loginModalObs = makeObs({
      url: 'https://example.test/register/success',
      pathname: '/register/success',
      dialogs: [{ title: 'Sign In' }],
      elements: [
        headerSignIn,
        makeEl({ id: 'e20', tag: 'input', role: 'textbox', widget: 'email', name: 'Email', region: 'modal', inDialog: true }),
        makeEl({ id: 'e21', tag: 'input', role: 'textbox', widget: 'password', name: 'Password', region: 'modal', inDialog: true }),
        makeEl({ id: 'e22', tag: 'button', role: 'button', name: 'Log In', region: 'modal', inDialog: true }),
      ],
    })
    ledger.recordStep({
      stepId: 'step_003',
      pre: regSuccessObs,
      post: loginModalObs,
      actionType: 'click',
      label: 'Sign in',
      verdict: 'met',
    })

    // Step 4: Submit login -> session changed, header Logout visible, Sign in gone
    const authedObs = makeObs({
      url: 'https://example.test/dashboard',
      pathname: '/dashboard',
      headings: ['Dashboard'],
      elements: [
        makeEl({ id: 'e30', tag: 'a', role: 'link', name: 'Logout', region: 'header' }),
        // Non-header/footer password-form Sign in button must NOT trigger unauthTrigger
        makeEl({ id: 'e31', tag: 'button', role: 'button', name: 'Sign in', region: 'footer', rect: { x: 10, y: 780, width: 60, height: 24 } }),
      ],
    })
    ledger.recordStep({
      stepId: 'step_004',
      pre: loginModalObs,
      post: authedObs,
      actionType: 'click',
      label: 'Log In',
      verdict: 'met',
      sessionBefore: 'hash-anon-000',
      sessionAfter: 'hash-auth-111',
    })
    assert.equal(ledger.latestView?.unauthTrigger, false)
    assert.equal(ledger.latestView?.logoutPresent, true)
    assert.equal(memory.transition('chk-4', 'passed', { stepId: 'step_004', force: true }), true)
    assert.equal(memory.item('chk-4')?.status, 'passed')

    // Step 5: Navigate to /profile
    const profileObs = makeObs({
      url: 'https://example.test/profile',
      pathname: '/profile',
      headings: ['My Profile'],
      elements: [makeEl({ id: 'e40', tag: 'a', role: 'link', name: 'Logout', region: 'header' })],
    })
    ledger.recordStep({
      stepId: 'step_005',
      pre: authedObs,
      post: profileObs,
      actionType: 'click',
      label: 'Profile',
      verdict: 'met',
    })
    assert.equal(memory.transition('chk-5', 'passed', { stepId: 'step_005', force: true }), true)
    assert.equal(memory.item('chk-5')?.status, 'passed')
  })

  it('3. Cross-origin SPA + localStorage JWT passes cleanly while analytics POST 200 alone is denied', async () => {
    const scope = makeScope([
      makeItem({ id: 'chk-1', title: 'Submit Contact Form', kind: 'form_submit', area: 'forms' }),
      makeItem({ id: 'chk-2', title: 'Sign In to Dashboard', kind: 'auth', area: 'overlays' }),
    ])
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const { memory, pendingNotes } = wireMemory(scope, ledger)

    const spaFormPre = makeObs({
      url: 'https://spa.example.test/contact',
      pathname: '/contact',
      forms: [{ id: 'f1', fields: ['Message'], requiredCount: 1, unfilledRequiredIds: [], missingRequired: [] }],
      elements: [
        makeEl({ id: 'e1', tag: 'a', role: 'link', name: 'Sign in', region: 'main', position: 'fixed', rect: { x: 1100, y: 12, width: 80, height: 32 } }),
        makeEl({ id: 'e2', tag: 'button', role: 'button', name: 'Submit' }),
      ],
    })
    const spaSamePagePost = makeObs({
      url: 'https://spa.example.test/contact',
      pathname: '/contact',
      elements: [spaFormPre.elements[0]],
    })

    // 3a: Cross-origin analytics beacon POST 200 alone must NOT confirm submit
    const analyticsStep = ledger.recordStep({
      stepId: 'step_001',
      pre: spaFormPre,
      post: spaSamePagePost,
      actionType: 'click',
      label: 'Submit',
      verdict: 'met',
      requests: [
        { method: 'POST', url: 'https://www.google-analytics.com/g/collect', resourceType: 'fetch', sameOrigin: false, status: 200, startedAt: 1 },
      ],
    })
    assert.equal(analyticsStep.mutating2xx, false)
    assert.equal(ledger.hasConfirmedSubmit(), false)
    assert.equal(memory.transition('chk-1', 'passed', { stepId: 'step_001', force: true }), false)
    assert.equal(memory.item('chk-1')?.status, 'in_progress')

    // 3b: Cross-origin API POST 200 confirms submit
    const apiStep = ledger.recordStep({
      stepId: 'step_002',
      pre: spaFormPre,
      post: spaSamePagePost,
      actionType: 'click',
      label: 'Submit',
      verdict: 'met',
      requests: [
        { method: 'POST', url: 'https://api.example.test/v1/contact', resourceType: 'fetch', sameOrigin: false, status: 200, startedAt: 2 },
      ],
    })
    assert.equal(apiStep.mutating2xx, true)
    assert.equal(memory.transition('chk-1', 'passed', { stepId: 'step_002', force: true }), true)
    assert.equal(memory.item('chk-1')?.status, 'passed')

    // 3c: Hashed sessionFingerprint detects localStorage JWT without leaking raw token
    const rawJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.very-secret-payload.signature123'
    const sessionBefore = await sessionFingerprint(makeMockPage({ localStorage: {} }))
    const sessionAfter = await sessionFingerprint(
      makeMockPage({
        cookies: [{ name: 'sid', value: 'raw-cookie-secret', httpOnly: true }],
        localStorage: { auth_token: rawJwt },
      })
    )
    assert.match(sessionBefore, /^[a-f0-9]{64}$/)
    assert.match(sessionAfter, /^[a-f0-9]{64}$/)
    assert.notEqual(sessionBefore, sessionAfter)
    assert.equal(sessionAfter.includes(rawJwt), false)
    assert.equal(sessionAfter.includes('raw-cookie-secret'), false)

    // Mid-navigation errors return empty string cleanly
    assert.equal(await sessionFingerprint(makeMockPage({ throwOnCookies: true })), '')
    assert.equal(await sessionFingerprint(makeMockPage({ throwOnEvaluate: true })), '')

    const loginPre = makeObs({
      url: 'https://spa.example.test/login',
      pathname: '/login',
      pageType: 'auth',
      elements: [
        makeEl({ id: 'e10', tag: 'input', role: 'textbox', widget: 'email', name: 'Email' }),
        makeEl({ id: 'e11', tag: 'input', role: 'textbox', widget: 'password', name: 'Password' }),
        makeEl({ id: 'e12', tag: 'button', role: 'button', name: 'Sign In', inPasswordForm: true }),
      ],
    })
    const loginPost = makeObs({
      url: 'https://spa.example.test/login',
      pathname: '/login',
      elements: [], // No header unauth trigger, SPA stores JWT without Logout button
    })
    ledger.recordStep({
      stepId: 'step_003',
      pre: loginPre,
      post: loginPost,
      actionType: 'click',
      label: 'Sign In',
      verdict: 'met',
      sessionBefore,
      sessionAfter,
    })
    assert.equal(memory.transition('chk-2', 'passed', { stepId: 'step_003', force: true }), true)
    assert.equal(memory.item('chk-2')?.status, 'passed')

    const serializedLedger = JSON.stringify(ledger)
    assert.equal(serializedLedger.includes(rawJwt), false)
    assert.equal(serializedLedger.includes('raw-cookie-secret'), false)
    assert.equal(pendingNotes.join(' ').includes(rawJwt), false)
  })

  it('4. Negative validation safety: standardChecks and non-click actions never open an auth latch', () => {
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const loginModal = makeObs({
      url: 'https://example.test/',
      pathname: '/',
      dialogs: [{ title: 'Sign In' }],
      elements: [
        makeEl({ id: 'e1', tag: 'input', role: 'textbox', widget: 'email', name: 'Email', region: 'modal', inDialog: true }),
        makeEl({ id: 'e2', tag: 'input', role: 'textbox', widget: 'password', name: 'Password', region: 'modal', inDialog: true }),
        makeEl({ id: 'e3', tag: 'button', role: 'button', name: 'Sign In', region: 'modal', inDialog: true }),
      ],
    })
    const loginFail = makeObs({ ...loginModal, alerts: ['Invalid email format'] })

    for (const actionType of ['standardChecks', 'fill', 'select', 'check', 'scroll', 'wait'] as const) {
      const role = classifyRole({
        actionType,
        label: 'Sign In',
        pressedEnter: false,
        pre: loginModal,
        post: loginFail,
      })
      assert.equal(role, 'other')
      ledger.recordStep({
        stepId: `step_${actionType}`,
        pre: loginModal,
        post: loginFail,
        actionType,
        label: 'Sign In',
        verdict: 'not_met',
        feedback: [{ text: 'Invalid email format', tone: 'danger', kind: 'alert', persisted: true }],
        newErrors: ['Invalid email format'],
      })
      assert.equal(ledger.openLatch('auth'), undefined)
    }
  })

  it('5. Strictly neutral info tone and shadow mode warning behavior', () => {
    const regItem = makeItem({ id: 'chk-1', title: 'Register Account', kind: 'form_submit', area: 'forms' })
    const loginItem = makeItem({ id: 'chk-2', title: 'Sign In', kind: 'auth', area: 'overlays' })
    const scope = makeScope([regItem, loginItem])

    // 5a: 'info' tone never opens or clears latches and never confirms submit
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const formObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      forms: [{ id: 'f1', fields: ['Email'], requiredCount: 1, unfilledRequiredIds: [], missingRequired: [] }],
      elements: [makeEl({ id: 'e1', tag: 'button', role: 'button', name: 'Register' })],
    })
    const stepFail = ledger.recordStep({
      stepId: 'step_001',
      pre: formObs,
      post: formObs,
      actionType: 'click',
      label: 'Register',
      verdict: 'not_met',
      feedback: [{ text: 'Email rejected', tone: 'danger', kind: 'alert', persisted: true }],
    })
    assert.equal(stepFail.role, 'submit_click')
    assert.ok(ledger.openLatch('submit'))

    const stepInfo = ledger.recordStep({
      stepId: 'step_002',
      pre: formObs,
      post: formObs,
      actionType: 'click',
      label: 'Register',
      verdict: 'met',
      feedback: [{ text: 'Submission received for processing', tone: 'info', kind: 'confirmation', persisted: true }],
    })
    assert.equal(stepInfo.newSuccessFeedback, false)
    assert.equal(stepInfo.dangerCount, 0)
    assert.ok(ledger.openLatch('submit'), 'info tone must not clear open submit latch')
    assert.equal(ledger.hasConfirmedSubmit(), false)

    // 'info' tone on auth_submit must not open an auth latch when verdict is 'met' & session changed
    const loginModal = makeObs({
      dialogs: [{ title: 'Sign In' }],
      elements: [
        makeEl({ id: 'e10', tag: 'input', role: 'textbox', widget: 'password', name: 'Password', region: 'modal', inDialog: true }),
        makeEl({ id: 'e11', tag: 'button', role: 'button', name: 'Log In', region: 'modal', inDialog: true }),
      ],
    })
    const infoStepAuth = ledger.recordStep({
      stepId: 'step_003',
      pre: loginModal,
      post: loginModal,
      actionType: 'click',
      label: 'Log In',
      verdict: 'not_met',
      feedback: [{ text: 'Checking credentials', tone: 'info', kind: 'banner', persisted: true }],
    })
    assert.equal(infoStepAuth.dangerCount, 0)
    assert.ok(ledger.openLatch('auth'))

    // Info feedback alone (without sessionChanged or logoutPresent) does not clear open auth latch
    ledger.recordStep({
      stepId: 'step_004',
      pre: loginModal,
      post: makeObs({ elements: [] }),
      actionType: 'click',
      label: 'Continue',
      verdict: 'met',
      feedback: [{ text: 'Welcome info', tone: 'info', kind: 'confirmation', persisted: true }],
    })
    assert.ok(ledger.openLatch('auth'))

    // 5b: Shadow mode warns and allows transition unchanged
    const shadowLedger = new EvidenceLedger({ mode: 'shadow' })
    const warnings: string[] = []
    const shadowMem = new RunMemory(scope)
    shadowMem.setPassGate(
      makePassGate(shadowLedger, () => shadowMem.scope.items, (msg) => warnings.push(msg))
    )
    const contract = compileContract(regItem, scope.items)
    const rawEval = evaluatePass(contract, shadowLedger, scope.items)
    assert.equal(rawEval.allowed, false)

    const allowedInShadow = shadowMem.transition('chk-1', 'passed', { force: true })
    assert.equal(allowedInShadow, true)
    assert.equal(shadowMem.item('chk-1')?.status, 'passed')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /^\[proofGate:shadow\] would deny chk-1:/)
  })

  it('6. Fix 1 regression: "back top" button and form fills never classify as preview_confirm or return intermediate outcome', async () => {
    const entered = ['Acme QA Co', 'qa1234@example.com', '9876543210', 'Mumbai']
    const regFormWithBackTop = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Register Business'],
      bodyTextSample: 'Acme QA Co qa1234@example.com 9876543210 Mumbai',
      forms: [
        {
          id: 'reg-form',
          fields: ['Company', 'Email', 'Phone', 'City', 'Address', 'Postal Code'],
          requiredCount: 6,
          unfilledRequiredIds: [],
          missingRequired: [],
        },
      ],
      elements: [
        makeEl({ id: 'e1', tag: 'input', role: 'textbox', name: 'Company', state: { enabled: true, value: 'Acme QA Co' } }),
        makeEl({ id: 'e2', tag: 'input', role: 'textbox', widget: 'email', name: 'Email', state: { enabled: true, value: 'qa1234@example.com' } }),
        makeEl({ id: 'e3', tag: 'input', role: 'textbox', name: 'Phone', state: { enabled: true, value: '9876543210' } }),
        makeEl({ id: 'e4', tag: 'input', role: 'textbox', name: 'City', state: { enabled: true, value: 'Mumbai' } }),
        makeEl({ id: 'e5', tag: 'input', role: 'textbox', name: 'Address', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e6', tag: 'input', role: 'textbox', name: 'Postal Code', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e7', tag: 'a', role: 'link', name: 'back top' }),
        makeEl({ id: 'e8', tag: 'button', role: 'button', name: 'Preview & Submit', actionHint: 'type=submit' }),
      ],
      fingerprint: 'reg-fill-1',
      structuralFp: 'reg-fill-sfp',
    })

    const viewDuringFill = classifyView(regFormWithBackTop, entered, { preEditableCount: 6 })
    assert.equal(viewDuringFill.kind, 'form')

    // Even if a caller passes postView.kind === 'preview_confirm', fill/select/check/scroll/standardChecks never return intermediate
    const regAfterFill = makeObs({ ...regFormWithBackTop, fingerprint: 'reg-fill-2' })
    for (const actionType of ['fill', 'select', 'check', 'scroll', 'standardChecks'] as const) {
      const outcome = await verifyExpectation(
        makeMockPage({ url: 'https://example.test/register' }),
        { kind: 'state_toggles' },
        regFormWithBackTop,
        regAfterFill,
        `step_${actionType}`,
        {
          actionType,
          postView: { ...viewDuringFill, kind: 'preview_confirm' },
          postFeedback: { errors: [], successes: [], statuses: [] },
          actionSummaries: [`Executed ${actionType}`],
        }
      )
      assert.notEqual(outcome.intermediate, true)
      assert.equal(/Intermediate preview\/confirmation view opened/i.test(outcome.detail), false)
    }

    // Clicking "Preview & Submit" when inputs genuinely disappeared classifies as preview_confirm and returns intermediate
    const genuinePreview = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Preview Registration Details'],
      bodyTextSample: 'Acme QA Co qa1234@example.com 9876543210 Mumbai',
      forms: [],
      elements: [
        makeEl({ id: 'e10', tag: 'button', role: 'button', name: 'Edit' }),
        makeEl({ id: 'e11', tag: 'button', role: 'button', name: 'SUBMIT', actionHint: 'type=submit' }),
      ],
      fingerprint: 'reg-preview-genuine',
      structuralFp: 'reg-preview-genuine-sfp',
    })
    const genuinePreviewView = classifyView(genuinePreview, entered, { preEditableCount: 6 })
    assert.equal(genuinePreviewView.kind, 'preview_confirm')

    const previewClickVerify = await verifyExpectation(
      makeMockPage({ url: 'https://example.test/register' }),
      { kind: 'url_changes' },
      regFormWithBackTop,
      genuinePreview,
      'step_preview_click',
      {
        actionType: 'click',
        submitLabel: 'Preview & Submit',
        postView: genuinePreviewView,
        postFeedback: { errors: [], successes: [], statuses: [] },
        actionSummaries: ['Click "Preview & Submit"'],
      }
    )
    assert.equal(previewClickVerify.intermediate, true)
    assert.match(previewClickVerify.detail, /Intermediate preview\/confirmation view opened/i)
  })

  it('7. Fix 3 regression: never stamps "Registration/login completed (prerequisite only)" before confirmed submit or onto reg/validation items', () => {
    const regScope = makeScope([
      makeItem({ id: 'chk-1', title: 'Validate Registration Required Fields', kind: 'form_validation', area: 'forms', risk: 'safe' }),
      makeItem({ id: 'chk-2', title: 'Register Business Profile Account', kind: 'form_submit', area: 'forms', risk: 'mutating' }),
      makeItem({ id: 'chk-3', title: 'Sign In with Registered Account', kind: 'auth', area: 'overlays', risk: 'mutating' }),
      makeItem({ id: 'chk-4', title: 'Verify Business Profile Page', kind: 'content', area: 'other', risk: 'safe' }),
    ])
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const { memory } = wireMemory(regScope, ledger)
    const state = createRunnerLoopState()
    const pendingNotes: string[] = []

    const regPre = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      elements: [makeEl({ id: 'e1', tag: 'button', role: 'button', name: 'Register' })],
    })
    const regPost = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      elements: [makeEl({ id: 'e2', tag: 'button', role: 'button', name: 'SUBMIT' })],
    })

    const decision = {
      thought: 'Click Register',
      checklistItemId: 'chk-2',
      actions: [{ type: 'click' as const, agentId: 'e1' }],
      expect: { kind: 'text_appears' as const, text: 'success' },
      itemUpdates: [
        { itemId: 'chk-1', status: 'passed' as const, note: 'done' },
        { itemId: 'chk-2', status: 'passed' as const, note: 'done' },
      ],
      reportedIssues: [],
    }

    // Even before confirmed submit (or on intermediate preview), guard must NOT stamp prerequisite-completed onto chk-1 or chk-2
    const plan = planAuthPrerequisiteGuard({
      goal: regScope.goal,
      obs: regPre,
      post: regPost,
      executedActions: [{ type: 'click', agentId: 'e1' }],
      actionSummaries: ['Click "Register"'],
      actedInsideDialog: false,
      submitLabel: 'Register',
      decision,
      verify: { verdict: 'unclear', findings: [], detail: 'Intermediate preview' },
      regSubmitNeedsLoginVerify: false,
      isAuthenticated: false,
      memory,
      ledger,
    })
    assert.equal(plan.active, false)

    applyAuthPrerequisitePostRecord({
      plan,
      decision,
      stepId: 'step_001',
      goal: regScope.goal,
      memory,
      state,
      pendingNotes,
    })
    assert.equal(memory.item('chk-1')?.note, undefined)
    assert.equal(memory.item('chk-2')?.note, undefined)

    // Positive control: login prerequisite before a separate mutating non-auth workflow ("Apply for Job")
    const applyScope: TestScope = {
      goal: 'Log in and apply for a software job',
      startPath: '/',
      pathPrefixes: ['/'],
      assumptions: [],
      items: [
        makeItem({ id: 'chk-login', title: 'Sign In to Account', kind: 'auth', area: 'overlays', risk: 'mutating' }),
        makeItem({ id: 'chk-apply', title: 'Submit Job Application', kind: 'form_submit', area: 'forms', risk: 'mutating' }),
      ],
    }
    const applyLedger = new EvidenceLedger({ mode: 'enforce' })
    const { memory: applyMem } = wireMemory(applyScope, applyLedger)
    applyMem.hasCompletedLogin = true
    const applyState = createRunnerLoopState()
    const applyDecision = {
      thought: 'Sign in',
      checklistItemId: 'chk-login',
      actions: [{ type: 'click' as const, agentId: 'e20' }],
      expect: { kind: 'dialog_closes' as const },
      itemUpdates: [
        { itemId: 'chk-login', status: 'passed' as const, note: 'Signed in' },
        { itemId: 'chk-apply', status: 'passed' as const, note: 'Premature' },
      ],
      reportedIssues: [],
    }
    const loginPre = makeObs({
      url: 'https://example.test/login',
      pathname: '/login',
      pageType: 'auth',
      dialogs: [{ title: 'Sign In' }],
      elements: [makeEl({ id: 'e20', tag: 'button', role: 'button', name: 'Sign In', region: 'modal', inDialog: true })],
    })
    const loginPost = makeObs({
      url: 'https://example.test/jobs/1',
      pathname: '/jobs/1',
      elements: [makeEl({ id: 'e30', tag: 'button', role: 'button', name: 'Apply Now' })],
    })
    const applyPlan = planAuthPrerequisiteGuard({
      goal: applyScope.goal,
      obs: loginPre,
      post: loginPost,
      executedActions: [{ type: 'click', agentId: 'e20' }],
      actionSummaries: ['Click "Sign In"'],
      actedInsideDialog: true,
      submitLabel: 'Sign In',
      decision: applyDecision,
      verify: { verdict: 'met', findings: [], detail: 'Overlay closed' },
      regSubmitNeedsLoginVerify: false,
      isAuthenticated: true,
      memory: applyMem,
      ledger: applyLedger,
    })
    assert.equal(applyPlan.active, true)
    assert.deepEqual(applyPlan.interceptedItemIds, ['chk-apply'])

    applyAuthPrerequisitePostRecord({
      plan: applyPlan,
      decision: applyDecision,
      stepId: 'step_001',
      goal: applyScope.goal,
      memory: applyMem,
      state: applyState,
      pendingNotes: [],
    })
    assert.equal(applyMem.item('chk-apply')?.status, 'in_progress')
    assert.equal(applyMem.item('chk-apply')?.note, AUTH_PREREQUISITE_ITEM_NOTE)
  })

  it('8. Run 3 Preview Replay: 2 text fields + selects -> 12->0 drop classifies preview_confirm, returns intermediate, and stays sticky on scroll', async () => {
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const enteredTwoTextFields = ['shivsit6110', 'Shiv Business Corp']
    const regForm12Inputs = makeObs({
      url: 'https://epageindia.com/registration?cid=ABC-123',
      pathname: '/registration',
      headings: ['Business Registration'],
      forms: [
        {
          id: 'reg-form',
          fields: [
            'User Name',
            'Password',
            'Confirm Password',
            'Company/Business Name',
            'Category',
            'SubCategory',
            'Address',
            'City',
            'State',
            'Pin',
            'Phone',
            'Website',
          ],
          requiredCount: 6,
          unfilledRequiredIds: [],
          missingRequired: [],
        },
      ],
      elements: [
        makeEl({ id: 'e1', tag: 'a', role: 'link', name: 'Sign in', region: 'header' }),
        makeEl({ id: 'e2', tag: 'input', role: 'textbox', name: 'User Name', state: { enabled: true, value: 'shivsit6110' } }),
        makeEl({ id: 'e3', tag: 'input', role: 'textbox', widget: 'password', name: 'Password', state: { enabled: true, value: '[secret]' } }),
        makeEl({ id: 'e4', tag: 'input', role: 'textbox', widget: 'password', name: 'Confirm Password', state: { enabled: true, value: '[secret]' } }),
        makeEl({ id: 'e5', tag: 'input', role: 'textbox', name: 'Company/Business Name', state: { enabled: true, value: 'Shiv Business Corp' } }),
        makeEl({ id: 'e6', tag: 'select', role: 'combobox', name: 'Category', state: { enabled: true, value: 'Business Services' } }),
        makeEl({ id: 'e7', tag: 'select', role: 'combobox', name: 'SubCategory', state: { enabled: true, value: 'Advertising Agencies' } }),
        makeEl({ id: 'e8', tag: 'input', role: 'textbox', name: 'Address', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e9', tag: 'input', role: 'textbox', name: 'City', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e10', tag: 'input', role: 'textbox', name: 'State', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e11', tag: 'input', role: 'textbox', name: 'Pin', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e12', tag: 'input', role: 'textbox', name: 'Phone', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e13', tag: 'input', role: 'textbox', name: 'Website', state: { enabled: true, value: '' } }),
        makeEl({ id: 'e14', tag: 'button', role: 'button', name: 'Preview & Submit', actionHint: 'type=submit' }),
      ],
      fingerprint: 'run3-reg-pre',
      structuralFp: 'run3-reg-pre-sfp',
    })

    const previewPost = makeObs({
      url: 'https://epageindia.com/registration?cid=ABC-123',
      pathname: '/registration',
      headings: ['Preview Business Details'],
      bodyTextSample: 'shivsit6110 Shiv Business Corp Business Services Advertising Agencies',
      forms: [],
      elements: [
        makeEl({ id: 'e1', tag: 'a', role: 'link', name: 'Sign in', region: 'header' }),
        makeEl({ id: 'e20', tag: 'a', role: 'link', name: 'Edit' }),
        makeEl({ id: 'e21', tag: 'a', role: 'link', name: 'SUBMIT' }),
      ],
      fingerprint: 'run3-preview-post',
      structuralFp: 'run3-preview-post-sfp',
    })

    const preView = classifyView(regForm12Inputs, enteredTwoTextFields)
    assert.equal(preView.editableCount, 12)

    const postView = classifyView(previewPost, enteredTwoTextFields, {
      preEditableCount: preView.editableCount,
      actionType: 'click',
      actionLabel: 'Preview & Submit',
    })
    assert.equal(postView.kind, 'preview_confirm')
    assert.ok(postView.submitCtas.includes('SUBMIT'))

    const previewVerify = await verifyExpectation(
      makeMockPage({ url: 'https://epageindia.com/registration?cid=ABC-123' }),
      { kind: 'text_appears', text: 'success' },
      regForm12Inputs,
      previewPost,
      'step_001',
      {
        actionType: 'click',
        isSubmission: true,
        submitLabel: 'Preview & Submit',
        baseOrigin: 'https://epageindia.com',
        postView,
        windowRequests: [
          {
            method: 'POST',
            url: 'https://epageindia.com/registration?cid=ABC-123',
            resourceType: 'document',
            sameOrigin: true,
            status: 200,
            startedAt: 10,
          },
        ],
        postFeedback: { errors: [], successes: [], statuses: [] },
        capturedFeedback: [],
        actionSummaries: ['Clicked "Preview & Submit"'],
      }
    )
    assert.equal(previewVerify.intermediate, true)
    assert.equal(previewVerify.verdict, 'unclear')
    assert.equal(previewVerify.submissionVerified, false)

    ledger.recordStep({
      stepId: 'step_001',
      pre: regForm12Inputs,
      post: previewPost,
      actionType: 'click',
      label: 'Preview & Submit',
      verdict: previewVerify.verdict,
      enteredValues: enteredTwoTextFields,
    })
    assert.equal(ledger.latestView?.kind, 'preview_confirm')

    // Scrolling on the preview screen keeps view.kind === 'preview_confirm'
    const scrollStep = ledger.recordStep({
      stepId: 'step_002',
      pre: previewPost,
      post: previewPost,
      actionType: 'scroll',
      label: '',
      verdict: 'met',
    })
    assert.equal(scrollStep.postView.kind, 'preview_confirm')
    assert.equal(ledger.latestView?.kind, 'preview_confirm')
  })

  it('9. resolveNavigationPath preserves startPath query tokens only on matching bare-path navigations', () => {
    assert.equal(
      resolveNavigationPath('/registration', 'registration?cid=ABC-123'),
      '/registration?cid=ABC-123'
    )
    assert.equal(
      resolveNavigationPath('/login', 'registration?cid=ABC-123'),
      '/login'
    )
    assert.equal(
      resolveNavigationPath('/registration?step=2', 'registration?cid=ABC-123'),
      '/registration?step=2'
    )
  })

  it('10. Premature Finding Guard filters false activation/verification findings before confirmed submit and allows genuine ones after', () => {
    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const prematureFinding: Finding = {
      id: 'f-premature',
      category: 'functional',
      severity: 'major',
      title: 'Account activation requires email verification but login fails with generic error',
      detail: 'After successfully registering, login fails with Wrong Username or Password.',
      source: 'model',
      stepId: 'step_009',
      url: 'https://epageindia.com/registration?cid=ABC-123',
      fingerprint: 'fp-premature',
      evidence: {},
    }
    const genuineFinding: Finding = {
      id: 'f-genuine',
      category: 'ui_accessibility',
      severity: 'minor',
      title: 'Submit button contrast is slightly low',
      detail: 'Contrast ratio on SUBMIT link is below 4.5:1.',
      source: 'model',
      stepId: 'step_009',
      url: 'https://epageindia.com/registration?cid=ABC-123',
      fingerprint: 'fp-genuine',
      evidence: {},
    }

    assert.equal(ledger.hasConfirmedSubmit(), false)
    const beforeSubmit = filterPrematureRegistrationFindings(
      [prematureFinding, genuineFinding],
      ledger.hasConfirmedSubmit()
    )
    assert.equal(beforeSubmit.blockedCount, 1)
    assert.deepEqual(
      beforeSubmit.kept.map((f) => f.id),
      ['f-genuine']
    )

    // Record a confirmed non-preview submission
    const regPre = makeObs({
      url: 'https://epageindia.com/registration',
      pathname: '/registration',
      elements: [makeEl({ id: 'e1', tag: 'a', role: 'link', name: 'SUBMIT' })],
    })
    const regSuccess = makeObs({
      url: 'https://epageindia.com/registration/success',
      pathname: '/registration/success',
      alerts: ['Registration completed successfully'],
      elements: [],
    })
    ledger.recordStep({
      stepId: 'step_010',
      pre: regPre,
      post: regSuccess,
      actionType: 'click',
      label: 'SUBMIT',
      verdict: 'met',
      requests: [
        {
          method: 'POST',
          url: 'https://epageindia.com/registration',
          resourceType: 'document',
          sameOrigin: true,
          status: 200,
          startedAt: 20,
        },
      ],
      feedback: [
        {
          text: 'Registration completed successfully',
          tone: 'success',
          kind: 'alert',
          persisted: true,
        },
      ],
    })

    assert.equal(ledger.hasConfirmedSubmit(), true)
    const afterSubmit = filterPrematureRegistrationFindings(
      [prematureFinding, genuineFinding],
      ledger.hasConfirmedSubmit()
    )
    assert.equal(afterSubmit.blockedCount, 0)
    assert.deepEqual(
      afterSubmit.kept.map((f) => f.id),
      ['f-premature', 'f-genuine']
    )
  })

  it('11. Preview Premature Auth Block + Cap: blocks auth triggers up to cap 2, stays pinned across scroll, allows SUBMIT/Edit and post-submit Sign in', () => {
    const state = createRunnerLoopState()
    const entered = ['Acme QA Co', 'qa777@example.com', '9876543210']
    const headerSignIn = makeEl({ id: 'e1', tag: 'a', role: 'link', name: 'Sign in', region: 'header' })
    const headerLogIn = makeEl({ id: 'e2', tag: 'a', role: 'link', name: 'Log in', region: 'header' })
    const headerSignUp = makeEl({ id: 'e3', tag: 'a', role: 'link', name: 'Sign Up', region: 'header' })
    const headerJoinUs = makeEl({ id: 'e4', tag: 'a', role: 'link', name: 'Join Us', region: 'header' })
    const editBtn = makeEl({ id: 'e10', tag: 'button', role: 'button', name: 'Edit' })
    const finalSubmitBtn = makeEl({ id: 'e11', tag: 'button', role: 'button', name: 'SUBMIT', actionHint: 'type=submit' })

    const regPre = makeObs({
      url: 'https://example.test/registration',
      pathname: '/registration',
      forms: [{ id: 'reg-form', fields: ['Company', 'Email', 'Phone'], requiredCount: 3, unfilledRequiredIds: [], missingRequired: [] }],
      elements: [
        headerSignIn,
        makeEl({ id: 'e5', tag: 'input', role: 'textbox', name: 'Company', state: { enabled: true, value: 'Acme QA Co' } }),
        makeEl({ id: 'e6', tag: 'input', role: 'textbox', widget: 'email', name: 'Email', state: { enabled: true, value: 'qa777@example.com' } }),
        makeEl({ id: 'e7', tag: 'input', role: 'textbox', name: 'Phone', state: { enabled: true, value: '9876543210' } }),
        makeEl({ id: 'e8', tag: 'button', role: 'button', name: 'Preview & Submit', actionHint: 'type=submit' }),
      ],
    })
    const previewObs = makeObs({
      url: 'https://example.test/registration',
      pathname: '/registration',
      headings: ['Preview Business Details'],
      bodyTextSample: 'Acme QA Co qa777@example.com 9876543210',
      forms: [],
      elements: [headerSignIn, headerLogIn, headerSignUp, headerJoinUs, editBtn, finalSubmitBtn],
    })

    const preView = classifyView(regPre, entered)
    const postView = classifyView(previewObs, entered, {
      preEditableCount: preView.editableCount,
      actionType: 'click',
      actionLabel: 'Preview & Submit',
    })
    assert.equal(postView.kind, 'preview_confirm')

    state.ledger.recordStep({
      stepId: 'step_017',
      pre: regPre,
      post: previewObs,
      preView,
      postView,
      actionType: 'click',
      label: 'Preview & Submit',
      verdict: 'unclear',
      enteredValues: entered,
    })
    syncPreviewScreenState({
      obs: regPre,
      post: previewObs,
      postViewKind: postView.kind,
      postViewHash: postView.viewHash,
      executedActions: [
        { type: 'fill', agentId: 'e5', value: 'Acme QA Co' },
        { type: 'click', agentId: 'e8' },
      ],
      state,
    })
    assert.equal(state.activePreviewViewHash, postView.viewHash)
    assert.equal(state.ledger.hasConfirmedSubmit(), false)

    // Subsequent scroll on the same pathname keeps activePreviewViewHash and pins PREVIEW SCREEN ACTIVE
    const scrollNotes: string[] = []
    state.ledger.recordStep({
      stepId: 'step_018',
      pre: previewObs,
      post: previewObs,
      actionType: 'scroll',
      label: '',
      verdict: 'met',
    })
    syncPreviewScreenState({
      obs: previewObs,
      post: previewObs,
      postViewKind: 'other',
      postViewHash: postView.viewHash,
      executedActions: [{ type: 'scroll', direction: 'down' }],
      state,
    })
    ensurePreviewScreenPinnedNote({
      post: previewObs,
      postViewKind: 'other',
      clickedPreviewInTurn: false,
      verifyVerdict: 'met',
      state,
      pendingNotes: scrollNotes,
    })
    assert.equal(state.activePreviewViewHash, postView.viewHash)
    assert.equal(scrollNotes.length, 1)
    assert.match(scrollNotes[0], /^PREVIEW SCREEN ACTIVE — .*\[e11\]/)

    // Final SUBMIT and Edit are allowed immediately while preview_confirm is active
    assert.equal(
      checkPreviewPrematureAuthGuard({
        action: { type: 'click', agentId: 'e11' },
        obs: previewObs,
        state,
      }).blocked,
      false
    )
    assert.equal(
      checkPreviewPrematureAuthGuard({
        action: { type: 'click', agentId: 'e10' },
        obs: previewObs,
        state,
      }).blocked,
      false
    )

    // Auth triggers are blocked up to PREVIEW_AUTH_BLOCK_CAP (2) with exact [e11] message
    const firstBlock = checkPreviewPrematureAuthGuard({
      action: { type: 'click', agentId: 'e1' },
      obs: previewObs,
      state,
    })
    assert.equal(firstBlock.blocked, true)
    if (firstBlock.blocked) {
      assert.equal(firstBlock.attempt, 1)
      assert.equal(
        firstBlock.nudge,
        'Blocked premature "Sign in" click: the current page is still an unsubmitted preview/confirmation screen. Click the final "SUBMIT" button [e11] to submit the form before attempting Sign in.'
      )
    }

    const secondBlock = checkPreviewPrematureAuthGuard({
      action: { type: 'click', agentId: 'e3' },
      obs: previewObs,
      state,
    })
    assert.equal(secondBlock.blocked, true)
    if (secondBlock.blocked) {
      assert.equal(secondBlock.attempt, 2)
      assert.match(secondBlock.nudge, /\[e11\]/)
    }
    assert.equal(state.previewAuthBlockCount, PREVIEW_AUTH_BLOCK_CAP)

    // 3rd attempt exceeds cap so guard does not trap the agent in a loop
    const thirdAttempt = checkPreviewPrematureAuthGuard({
      action: { type: 'click', agentId: 'e4' },
      obs: previewObs,
      state,
    })
    assert.equal(thirdAttempt.blocked, false)

    // Once final submission confirms, state resets and Sign in is allowed
    const submittedObs = makeObs({
      url: 'https://example.test/registration/success',
      pathname: '/registration/success',
      alerts: ['Registration successful'],
      elements: [headerSignIn],
    })
    state.ledger.recordStep({
      stepId: 'step_020',
      pre: previewObs,
      post: submittedObs,
      actionType: 'click',
      label: 'SUBMIT',
      verdict: 'met',
      requests: [{ method: 'POST', url: 'https://example.test/registration', resourceType: 'document', sameOrigin: true, status: 200, startedAt: 5 }],
      feedback: [{ text: 'Registration successful', tone: 'success', kind: 'alert', persisted: true }],
    })
    assert.equal(state.ledger.hasConfirmedSubmit(), true)
    syncPreviewScreenState({
      obs: previewObs,
      post: submittedObs,
      postViewKind: 'other',
      postViewHash: 'post-submit-hash',
      executedActions: [{ type: 'click', agentId: 'e11' }],
      state,
    })
    assert.equal(state.activePreviewViewHash, null)
    assert.equal(state.previewAuthBlockCount, 0)
    assert.equal(
      checkPreviewPrematureAuthGuard({
        action: { type: 'click', agentId: 'e1' },
        obs: submittedObs,
        state,
      }).blocked,
      false
    )
  })

  it('12. Min-Word Hint Helper: recommends 1.5x words on min-word alerts and returns null for unrelated alerts', () => {
    assert.equal(
      buildMinWordCountHint('Minimum 100 words is required.'),
      'Validation requires at least 100 words — write at least 150 distinct words in one turn to clear it immediately.'
    )
    assert.equal(
      buildMinWordCountHint('Description error: minimum 101 words needed.'),
      'Validation requires at least 101 words — write at least 152 distinct words in one turn to clear it immediately.'
    )
    assert.equal(buildMinWordCountHint('Invalid email address'), null)
    assert.equal(buildMinWordCountHint('Password must be at least 8 characters'), null)
    assert.equal(buildMinWordCountHint(''), null)
  })

  it('13. Password Constraint Adaptation: deriveCompliantPassword rotates to [A-Za-z0-9_-]-only password on special-char errors and returns null otherwise', () => {
    const adapted = deriveCompliantPassword(
      'Qa8x!kM2p9#vR4',
      'Must 6-50 characters long. Only hyphen and Underscore is allowed, space not allowed'
    )
    assert.ok(adapted, 'Expected adapted password for hyphen/underscore restriction error')
    assert.ok(adapted.length >= 12 && adapted.length <= 16, `Expected 12-16 chars, got ${adapted.length}`)
    assert.match(adapted, /^[A-Za-z0-9_-]+$/)
    assert.match(adapted, /[A-Z]/)
    assert.match(adapted, /[a-z]/)
    assert.match(adapted, /[0-9]/)
    assert.match(adapted, /[_-]/)
    assert.equal(/[@!#$%\s]/.test(adapted), false)
    assert.notEqual(adapted, 'Qa8x!kM2p9#vR4')

    const adaptedShort = deriveCompliantPassword('QaPass123!', 'Only hyphen and Underscore is allowed')
    assert.ok(adaptedShort)
    assert.match(adaptedShort, /^[A-Za-z0-9_-]{12,16}$/)

    assert.equal(deriveCompliantPassword('QaPass123!', 'The Postal Code field is required.'), null)
    assert.equal(deriveCompliantPassword('QaPass123!', 'Email already registered'), null)
    assert.equal(deriveCompliantPassword('QaPass123!', 'Username: Only hyphen and Underscore is allowed'), null)
    assert.equal(deriveCompliantPassword('QaPass123!', ''), null)
  })

  it('14. Native Submit & Image-Submit Preview Recognition: detects type=image and localized type=submit CTAs while excluding non-submit controls', () => {
    assert.equal(isNativeSubmitOrImageHint({ actionHint: 'type=image #ctl00_log' }), true)
    assert.equal(isNativeSubmitOrImageHint({ actionHint: 'type=submit btn' }), true)
    assert.equal(isNativeSubmitOrImageHint({ actionHint: 'type=button' }), false)

    const entered = ['Test Corp', 'qa.image@example.test', 'Mumbai']
    const headerSignIn = makeEl({ id: 'e1', tag: 'a', role: 'link', name: 'Sign in', region: 'header' })
    const backImageBtn = makeEl({
      id: 'e2',
      tag: 'input',
      role: 'button',
      name: 'Back',
      actionHint: 'type=image',
    })
    const localizedImgSubmit = makeEl({
      id: 'e3',
      tag: 'input',
      role: 'button',
      name: 'Enviar',
      actionHint: 'type=image',
    })

    const previewObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Preview Details'],
      bodyTextSample: 'Test Corp qa.image@example.test Mumbai',
      forms: [],
      elements: [headerSignIn, backImageBtn, localizedImgSubmit],
    })

    const view = classifyView(previewObs, entered, { preEditableCount: 5 })
    assert.equal(view.kind, 'preview_confirm')
    assert.deepEqual(view.submitCtas, ['Enviar'])

    const cta = findPreviewFinalSubmitCta(previewObs.elements)
    assert.deepEqual(cta, { agentId: 'e3', name: 'Enviar' })

    const state = createRunnerLoopState()
    state.activePreviewViewHash = view.viewHash
    assert.equal(
      checkPreviewPrematureAuthGuard({
        action: { type: 'click', agentId: 'e3' },
        obs: previewObs,
        state,
      }).blocked,
      false
    )
    const blockedAuth = checkPreviewPrematureAuthGuard({
      action: { type: 'click', agentId: 'e1' },
      obs: previewObs,
      state,
    })
    assert.equal(blockedAuth.blocked, true)
    if (blockedAuth.blocked) {
      assert.match(blockedAuth.nudge, /"Enviar" button \[e3\]/)
    }
  })

  it('15. Stale-Error Nav Guard: clicking "Edit" from preview_confirm back to a form with stale obs.errors returns verdict met', async () => {
    const entered = ['Acme QA Co', 'qa99@example.test', 'Mumbai']
    const previewObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Preview Registration Details'],
      bodyTextSample: 'Acme QA Co qa99@example.test Mumbai',
      forms: [],
      elements: [
        makeEl({ id: 'e10', tag: 'button', role: 'button', name: 'Edit' }),
        makeEl({ id: 'e11', tag: 'button', role: 'button', name: 'SUBMIT', actionHint: 'type=submit' }),
      ],
      fingerprint: 'fp-preview',
      structuralFp: 'sfp-preview',
    })
    const formWithStaleErrorsObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Register Business'],
      errors: [
        'Password: Must 6-50 characters long.',
        'Postal Code: The Postal Code field is required.',
      ],
      forms: [
        {
          id: 'reg-form',
          fields: ['Company', 'Password', 'Postal Code'],
          requiredCount: 3,
          unfilledRequiredIds: ['e3'],
          missingRequired: [{ id: 'e3', name: 'Postal Code' }],
        },
      ],
      elements: [
        makeEl({ id: 'e1', tag: 'input', role: 'textbox', name: 'Company', state: { enabled: true, value: 'Acme QA Co' } }),
        makeEl({
          id: 'e2',
          tag: 'input',
          role: 'textbox',
          widget: 'password',
          name: 'Password',
          inlineError: 'Must 6-50 characters long.',
          state: { enabled: true, value: '' },
        }),
        makeEl({
          id: 'e3',
          tag: 'input',
          role: 'textbox',
          name: 'Postal Code',
          inlineError: 'The Postal Code field is required.',
          state: { enabled: true, value: '' },
        }),
        makeEl({ id: 'e4', tag: 'button', role: 'button', name: 'Preview & Submit', actionHint: 'type=submit' }),
      ],
      fingerprint: 'fp-form-stale',
      structuralFp: 'sfp-form-stale',
    })

    const postView = classifyView(formWithStaleErrorsObs, entered, { preEditableCount: 0 })
    assert.equal(postView.kind, 'form')

    const editStateOutcome = await verifyExpectation(
      makeMockPage({ url: 'https://example.test/register' }),
      { kind: 'state_toggles' },
      previewObs,
      formWithStaleErrorsObs,
      'step_edit_state',
      {
        actionType: 'click',
        isSubmission: false,
        submitLabel: 'Edit',
        baseOrigin: 'https://example.test',
        postView,
        actionSummaries: ['Clicked "Edit"'],
        postFeedback: { errors: [], successes: [], statuses: [] },
      }
    )
    assert.equal(editStateOutcome.verdict, 'met')
    assert.match(editStateOutcome.detail, /existing form errors visible/i)

    const editUrlOutcome = await verifyExpectation(
      makeMockPage({ url: 'https://example.test/register' }),
      { kind: 'url_changes' },
      previewObs,
      formWithStaleErrorsObs,
      'step_edit_url',
      {
        actionType: 'click',
        isSubmission: false,
        submitLabel: 'Edit',
        baseOrigin: 'https://example.test',
        postView,
        actionSummaries: ['Clicked "Edit"'],
        postFeedback: { errors: [], successes: [], statuses: [] },
      }
    )
    assert.equal(editUrlOutcome.verdict, 'met')
    assert.match(editUrlOutcome.detail, /existing form errors visible/i)

    // Non-navigation forward button clicks still fail when new obs.errors appear
    const forwardOutcome = await verifyExpectation(
      makeMockPage({ url: 'https://example.test/register' }),
      { kind: 'state_toggles' },
      previewObs,
      formWithStaleErrorsObs,
      'step_forward_fail',
      {
        actionType: 'click',
        isSubmission: false,
        submitLabel: 'Preview & Submit',
        baseOrigin: 'https://example.test',
        postView,
        actionSummaries: ['Clicked "Preview & Submit"'],
        postFeedback: { errors: [], successes: [], statuses: [] },
      }
    )
    assert.equal(forwardOutcome.verdict, 'not_met')
  })

  it('16. Navigation Proof Contract: blocks scroll/listMore-only pass and allows pass once click or navigate executes for the item', () => {
    assert.equal(toProofActionType('navigate'), 'navigate')
    assert.equal(toProofActionType('goBack'), 'goBack')
    assert.equal(toProofActionType('listMore'), 'listMore')

    const navItem = makeItem({ id: 'chk-nav', title: 'Verify Header Portals Navigation', kind: 'navigation', area: 'media_links', risk: 'safe' })
    const otherNav = makeItem({ id: 'chk-other', title: 'Open About Page', kind: 'navigation', area: 'media_links', risk: 'safe' })
    const scope = makeScope([otherNav, navItem])

    const contract = compileContract(navItem, scope.items)
    assert.equal(contract.category, 'navigation')
    assert.deepEqual(contract.requires, [{ kind: 'nav_action_executed', itemId: 'chk-nav' }])

    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const { memory, pendingNotes } = wireMemory(scope, ledger)
    const homeObs = makeObs({ url: 'https://epageindia.com/', pathname: '/' })
    const aboutObs = makeObs({ url: 'https://epageindia.com/about', pathname: '/about' })

    // Scrolling, expanding lists, failing clicks, and clicks attributed to another item must NOT satisfy chk-nav
    const scrollRec = ledger.recordStep({
      stepId: 'step_001',
      checklistItemId: 'chk-nav',
      pre: homeObs,
      post: homeObs,
      actionType: 'scroll',
      verdict: 'met',
    })
    assert.equal(scrollRec.didNavigateOrClick, false)

    const listMoreRec = ledger.recordStep({
      stepId: 'step_002',
      checklistItemId: 'chk-nav',
      pre: homeObs,
      post: homeObs,
      actionType: 'listMore',
      verdict: 'met',
    })
    assert.equal(listMoreRec.didNavigateOrClick, false)

    const failedClickRec = ledger.recordStep({
      stepId: 'step_003',
      checklistItemId: 'chk-nav',
      pre: homeObs,
      post: homeObs,
      actionType: 'click',
      label: 'Jobs',
      verdict: 'not_met',
    })
    assert.equal(failedClickRec.didNavigateOrClick, false)

    ledger.recordStep({
      stepId: 'step_004',
      checklistItemId: 'chk-other',
      pre: homeObs,
      post: aboutObs,
      actionType: 'click',
      label: 'About',
      verdict: 'met',
    })

    assert.equal(memory.transition('chk-nav', 'passed', { stepId: 'step_002', force: true }), false)
    assert.equal(memory.item('chk-nav')?.status, 'in_progress')
    assert.ok(
      pendingNotes.some((n) =>
        n.includes('No link/navigation click was executed for this navigation item')
      )
    )

    ledger.finishing = true
    try {
      assert.equal(memory.transition('chk-nav', 'passed', { force: true }), false)
      assert.equal(memory.item('chk-nav')?.status, 'blocked')
    } finally {
      ledger.finishing = false
    }

    // Passing once a real click executes for chk-nav
    const clickRec = ledger.recordStep({
      stepId: 'step_005',
      checklistItemId: 'chk-nav',
      pre: aboutObs,
      post: homeObs,
      actionType: 'click',
      label: 'Jobs',
      verdict: 'met',
    })
    assert.equal(clickRec.didNavigateOrClick, true)
    assert.equal(memory.transition('chk-nav', 'passed', { stepId: 'step_005', force: true }), true)
    assert.equal(memory.item('chk-nav')?.status, 'passed')

    // Separate ledger check: navigate action alone also satisfies the contract
    const navLedger = new EvidenceLedger({ mode: 'enforce' })
    const { memory: navMem } = wireMemory(scope, navLedger)
    navLedger.recordStep({
      stepId: 'step_nav_1',
      checklistItemId: 'chk-nav',
      pre: homeObs,
      post: aboutObs,
      actionType: 'navigate',
      verdict: 'met',
    })
    assert.equal(navMem.transition('chk-nav', 'passed', { stepId: 'step_nav_1', force: true }), true)
    assert.equal(navMem.item('chk-nav')?.status, 'passed')
  })

  it('17. Detector Ad/Tracker Noise: downgrades third-party ad status 0/4xx and paired ERR_NAME_NOT_RESOLVED to info while keeping non-ad hosts minor', () => {
    const adOnlyObs = makeObs({
      url: 'https://epageindia.com/',
      pathname: '/',
      telemetry: {
        consoleErrors: ['Failed to load resource: net::ERR_NAME_NOT_RESOLVED'],
        failedRequests: [
          {
            method: 'GET',
            url: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
            resourceType: 'script',
            sameOrigin: false,
            status: 0,
            startedAt: 1,
          },
          {
            method: 'GET',
            url: 'https://z-na.amazon-adsystem.com/widgets/onejs?MarketPlace=US',
            resourceType: 'script',
            sameOrigin: false,
            status: 0,
            startedAt: 2,
          },
        ],
        dialogMessages: [],
      },
    })
    const adFindings = runDetectors(adOnlyObs, 'init')
    assert.equal(adFindings.length, 3)
    for (const f of adFindings) {
      assert.equal(f.severity, 'info', `Expected info for ${f.title}, got ${f.severity}`)
    }

    // Mixed batch: non-ad broken legacy image host stays minor and generic ERR_NAME_NOT_RESOLVED console error stays major
    const mixedObs = makeObs({
      url: 'https://epageindia.com/',
      pathname: '/',
      telemetry: {
        consoleErrors: ['Failed to load resource: net::ERR_NAME_NOT_RESOLVED'],
        failedRequests: [
          {
            method: 'GET',
            url: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
            resourceType: 'script',
            sameOrigin: false,
            status: 0,
            startedAt: 1,
          },
          {
            method: 'GET',
            url: 'https://epageindia.in/images/banner.jpg',
            resourceType: 'image',
            sameOrigin: false,
            status: 0,
            startedAt: 2,
          },
          {
            method: 'GET',
            url: 'https://epageindia.in/track?ref=googlesyndication.com',
            resourceType: 'fetch',
            sameOrigin: false,
            status: 0,
            startedAt: 3,
          },
        ],
        dialogMessages: [],
      },
    })
    const mixedFindings = runDetectors(mixedObs, 'init')
    const byTitle = (sub: string) => mixedFindings.find((f) => f.title.includes(sub))
    assert.equal(byTitle('googlesyndication.com/pagead')?.severity, 'info')
    assert.equal(byTitle('epageindia.in/images/banner.jpg')?.severity, 'minor')
    assert.equal(byTitle('epageindia.in/track?ref=googlesyndication.com')?.severity, 'minor')
    assert.equal(byTitle('Console error: Failed to load resource')?.severity, 'major')
  })
})
