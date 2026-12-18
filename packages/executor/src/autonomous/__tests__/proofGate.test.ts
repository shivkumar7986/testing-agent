// Deterministic unit tests for EvidenceLedger, ProofContracts, Latched Negatives, and Bugs A–F.
// Run with `npx tsx --test packages/executor/src/autonomous/__tests__/proofGate.test.ts` (or compiled `node --test`).
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Page } from 'playwright'
import type { ChecklistItem, TestScope } from '@testing-agent/shared'
import { RunMemory } from '@testing-agent/ai'
import type { AuthController } from '../authController'
import type { CapturedFeedbackEvent } from '../feedbackCollector'
import { FORWARD_SUBMIT_BTN_RE, type Observation, type ObservedElement } from '../observe'
import {
  EvidenceLedger,
  classifyRole,
  classifyView,
  compileContract,
  evaluatePass,
  makePassGate,
  sessionFingerprint,
} from '../proofGate'
import type { TelemetryRequestEntry } from '../telemetry'
import { ACCOUNT_UNVERIFIED_RE, verifyExpectation } from '../verify'
import { reconcilePostRegLoginConfirmation } from '../../runner/reconcile'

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
})
