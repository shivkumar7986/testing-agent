export type ValidationType =
  | 'route_check'
  | 'form_structure'
  | 'auth_response'
  | 'redirect'
  | 'navigation'
  | 'heading'
  | 'content_rule'
  | 'custom'

export interface TestStep {
  id: string
  position: number
  action: string
  validationType: ValidationType
  target?: {
    url?: string
    selector?: string
  }
  expected?: Record<string, any>
}

export interface TestCase {
  id: string
  position: number
  title: string
  objective?: string
  expectedOutcome: string
  isOptional: boolean
  steps: TestStep[]
}

export interface TestPlan {
  id: string
  taskId: string
  version: number
  status: 'draft' | 'in_review' | 'approved' | 'rejected' | 'superseded'
  generatedBy: 'ai' | 'user'
  summary: string
  feedbackNote?: string
  approvedById?: string
  approvedAt?: string
  rejectedById?: string
  rejectedAt?: string
  createdAt: string
  engine: 'ollama' | 'gemini'
  model: string
  tokensUsed?: number
  cases: TestCase[]
}

export const INITIAL_PLANS: Record<string, TestPlan> = {
  'plan-1': {
    id: 'plan-1',
    taskId: 'tsk-201',
    version: 2,
    status: 'in_review',
    generatedBy: 'ai',
    engine: 'ollama',
    model: 'ollama/qwen2.5:14b',
    tokensUsed: 1420,
    createdAt: '2026-11-18T14:35:00Z',
    summary: 'Verify login and open Tracking (v2) - Contains 5 atomic test cases covering login route verification, credential input validation, session redirect, dashboard access, and tracking map loading with expected headings.',
    cases: [
      {
        id: 'case-1',
        position: 1,
        title: 'Verify Login Route and Form Structure',
        objective: 'Ensure the login endpoint is accessible with valid input controls',
        expectedOutcome: 'Login page renders with HTTP 200, containing email, password, and submit button.',
        isOptional: false,
        steps: [
          {
            id: 'step-1-1',
            position: 1,
            action: 'Send GET request to login URL',
            validationType: 'route_check',
            target: { url: 'https://staging.logistics.internal/login' },
            expected: { status: 200 },
          },
          {
            id: 'step-1-2',
            position: 2,
            action: 'Check for username/email input element',
            validationType: 'form_structure',
            target: { selector: 'input[name="email"], input[type="email"]' },
            expected: { present: true },
          },
        ],
      },
      {
        id: 'case-2',
        position: 2,
        title: 'Submit Valid Credentials and Verify Auth Response',
        objective: 'Authenticate with valid credentials and verify auth session',
        expectedOutcome: 'POST request returns HTTP 200 with valid session token.',
        isOptional: false,
        steps: [
          {
            id: 'step-2-1',
            position: 1,
            action: 'Submit login credentials payload',
            validationType: 'auth_response',
            target: { url: 'https://staging.logistics.internal/api/auth/login' },
            expected: { status: 200 },
          },
        ],
      },
      {
        id: 'case-3',
        position: 3,
        title: 'Verify Post-Login Redirect to Operations Dashboard',
        objective: 'Ensure authenticated user is redirected to role dashboard',
        expectedOutcome: 'Browser redirects to /dashboard with HTTP 302/200.',
        isOptional: false,
        steps: [
          {
            id: 'step-3-1',
            position: 1,
            action: 'Follow post-login redirect',
            validationType: 'redirect',
            target: { url: 'https://staging.logistics.internal/dashboard' },
            expected: { path: '/dashboard' },
          },
        ],
      },
      {
        id: 'case-4',
        position: 4,
        title: 'Navigate to Live Tracking View via Sidebar',
        objective: 'Verify Tracking page is accessible from main menu navigation',
        expectedOutcome: 'Tracking page loads with HTTP 200.',
        isOptional: false,
        steps: [
          {
            id: 'step-4-1',
            position: 1,
            action: 'Click sidebar link for Fleet Tracking',
            validationType: 'navigation',
            target: { url: 'https://staging.logistics.internal/tracking' },
            expected: { path: '/tracking' },
          },
        ],
      },
      {
        id: 'case-5',
        position: 5,
        title: 'Verify Tracking Map Container and Business Rules',
        objective: 'Confirm map viewport renders and business rules apply',
        expectedOutcome: 'Shipment tracking map displays without console errors.',
        isOptional: true,
        steps: [
          {
            id: 'step-5-1',
            position: 1,
            action: 'Check for #map-container element',
            validationType: 'heading',
            target: { selector: '#map-container' },
            expected: { present: true },
          },
        ],
      },
    ],
  },
  'plan-2': {
    id: 'plan-2',
    taskId: 'tsk-200',
    version: 1,
    status: 'in_review',
    generatedBy: 'ai',
    engine: 'gemini',
    model: 'gemini-2.5-pro',
    tokensUsed: 1380,
    createdAt: '2026-11-19T09:30:00Z',
    summary: 'SSO callback failure & lockout check (v1) - Simulates invalid OAuth signatures and 401 lockout assertions.',
    cases: [
      {
        id: 'case-2-1',
        position: 1,
        title: 'Validate SSO Callback Endpoint Accessibility',
        objective: 'Ensure the SSO callback handler accepts OAuth redirect payloads',
        expectedOutcome: 'GET request to SSO callback endpoint returns structured response.',
        isOptional: false,
        steps: [
          {
            id: 'step-2-1-1',
            position: 1,
            action: 'Send GET request to SSO callback endpoint',
            validationType: 'route_check',
            target: { url: 'https://qa-billing.company.com/auth/sso/callback' },
            expected: { status: 200 },
          },
        ],
      },
      {
        id: 'case-2-2',
        position: 2,
        title: 'Assert Invalid OAuth Signature 401 Response',
        objective: 'Transmit an expired/tampered JWT signature and verify unauthorized rejection',
        expectedOutcome: 'HTTP 401 Unauthorized returned with "invalid_signature" error payload.',
        isOptional: false,
        steps: [
          {
            id: 'step-2-2-1',
            position: 1,
            action: 'Post invalid signature payload to SSO exchange',
            validationType: 'auth_response',
            target: { url: 'https://qa-billing.company.com/auth/sso/exchange' },
            expected: { status: 401 },
          },
          {
            id: 'step-2-2-2',
            position: 2,
            action: 'Assert error message contains signature rejection',
            validationType: 'content_rule',
            target: { selector: '.error-banner' },
            expected: { text: 'Invalid token signature' },
          },
        ],
      },
      {
        id: 'case-2-3',
        position: 3,
        title: 'Verify Account Lockout After 3 Failed SSO Attempts',
        objective: 'Test rate-limiting and temporary account lockout boundary condition',
        expectedOutcome: 'System displays temporary 15-minute security lockout notice.',
        isOptional: false,
        steps: [
          {
            id: 'step-2-3-1',
            position: 1,
            action: 'Trigger 3 consecutive failed SSO token exchanges',
            validationType: 'auth_response',
            target: { url: 'https://qa-billing.company.com/auth/sso/exchange' },
            expected: { status: 429 },
          },
          {
            id: 'step-2-3-2',
            position: 2,
            action: 'Verify lockout advisory alert banner is visible',
            validationType: 'heading',
            target: { selector: '[data-testid="lockout-alert"]' },
            expected: { text: 'Account locked for 15 minutes' },
          },
        ],
      },
    ],
  },
  'plan-3': {
    id: 'plan-3',
    taskId: 'tsk-199',
    version: 2,
    status: 'in_review',
    generatedBy: 'ai',
    engine: 'gemini',
    model: 'gemini-2.5-flash',
    tokensUsed: 1120,
    createdAt: '2026-11-19T08:00:00Z',
    summary: 'Guest coupon expiry assertion (v2) - Verifies coupon code rejection and promotion banner boundaries.',
    cases: [
      {
        id: 'case-3-1',
        position: 1,
        title: 'Add Items to Cart and Open Guest Checkout',
        objective: 'Confirm guest checkout route loads item subtotal cleanly',
        expectedOutcome: 'Checkout page renders with order items and coupon code input.',
        isOptional: false,
        steps: [
          {
            id: 'step-3-1-1',
            position: 1,
            action: 'Open /checkout page with guest cart',
            validationType: 'route_check',
            target: { url: 'https://checkout.customer.internal/checkout' },
            expected: { status: 200 },
          },
          {
            id: 'step-3-1-2',
            position: 2,
            action: 'Verify coupon code input box and apply button',
            validationType: 'form_structure',
            target: { selector: '#coupon-code' },
            expected: { present: true },
          },
        ],
      },
      {
        id: 'case-3-2',
        position: 2,
        title: 'Submit Expired Promotional Coupon Code',
        objective: 'Submit expired coupon code FALL2025 and assert system rejection',
        expectedOutcome: 'Coupon rejected, subtotal remains unchanged, actionable error shown.',
        isOptional: false,
        steps: [
          {
            id: 'step-3-2-1',
            position: 1,
            action: 'Type FALL2025 into coupon field and click Apply',
            validationType: 'form_structure',
            target: { selector: '#apply-coupon-btn' },
            expected: { clicked: true },
          },
          {
            id: 'step-3-2-2',
            position: 2,
            action: 'Assert coupon validation error banner',
            validationType: 'content_rule',
            target: { selector: '.coupon-error' },
            expected: { text: 'This promotional code expired on Nov 1, 2025' },
          },
        ],
      },
      {
        id: 'case-3-3',
        position: 3,
        title: 'Assert Total Order Amount Unchanged',
        objective: 'Ensure expired coupon does not apply any discount to grand total',
        expectedOutcome: 'Grand total reflects exact un-discounted sum.',
        isOptional: false,
        steps: [
          {
            id: 'step-3-3-1',
            position: 1,
            action: 'Assert order summary total value',
            validationType: 'heading',
            target: { selector: '#order-grand-total' },
            expected: { text: '49.00' },
          },
        ],
      },
    ],
  },
  'plan-4': {
    id: 'plan-4',
    taskId: 'tsk-198',
    version: 1,
    status: 'draft',
    generatedBy: 'ai',
    engine: 'ollama',
    model: 'ollama/qwen2.5:14b',
    tokensUsed: 980,
    createdAt: '2026-11-18T14:00:00Z',
    summary: 'Invoice GST rounding boundary check (v1) - Validates fractional cent rounding on multi-tier tax lines.',
    cases: [
      {
        id: 'case-4-1',
        position: 1,
        title: 'Open Invoice Generation View',
        objective: 'Confirm new invoice form renders tax line items',
        expectedOutcome: 'Invoice editor renders with line item and tax summary tables.',
        isOptional: false,
        steps: [
          {
            id: 'step-4-1-1',
            position: 1,
            action: 'Open invoice builder view',
            validationType: 'route_check',
            target: { url: 'https://qa-billing.company.com/invoices/new' },
            expected: { status: 200 },
          },
        ],
      },
      {
        id: 'case-4-2',
        position: 2,
        title: 'Assert 18% GST Rounding Half-Up on Fractional Cents',
        objective: 'Enter line item with fractional tax cents and assert proper rounding',
        expectedOutcome: 'Calculated GST matches .89 with bankers rounding applied.',
        isOptional: false,
        steps: [
          {
            id: 'step-4-2-1',
            position: 1,
            action: 'Add odd-amount item 0.49 and assert GST line',
            validationType: 'content_rule',
            target: { selector: '#tax-line-gst' },
            expected: { text: '.89' },
          },
        ],
      },
    ],
  },
}

// Add transparent aliases for p-1, p-2, p-3, p-4
INITIAL_PLANS['p-1'] = { ...INITIAL_PLANS['plan-1'], id: 'p-1' }
INITIAL_PLANS['p-2'] = { ...INITIAL_PLANS['plan-2'], id: 'p-2' }
INITIAL_PLANS['p-3'] = { ...INITIAL_PLANS['plan-3'], id: 'p-3' }
INITIAL_PLANS['p-4'] = { ...INITIAL_PLANS['plan-4'], id: 'p-4' }
