// Deterministic unit tests for viewHash normalization, bounded viewport capture, and auto-vision triggers.
// Run with `npx tsx --test packages/executor/src/autonomous/__tests__/visionTrigger.test.ts`.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Page } from 'playwright'
import {
  VISION_CAPTURE_TIMEOUT_MS,
  VISION_JPEG_QUALITY,
  captureViewportVisionJpeg,
  type Observation,
  type ObservedElement,
} from '../observe'
import { classifyView, getViewHash } from '../proofGate'
import {
  MAX_AUTO_VISION_PER_RUN,
  createVisionTriggerState,
  didTurnTransitionView,
  recordVisionAttached,
  shouldAttachPlannerVision,
  shouldAttachVision,
} from '../visionTrigger'

// --- Test Builders ---

function makeEl(
  overrides: Partial<ObservedElement> & Pick<ObservedElement, 'id' | 'name'>
): ObservedElement {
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

// --- Unit Tests ---

describe('visionTrigger Phase 3 auto-vision controller', () => {
  it('1. vision: never/off never attaches and vision: always always attaches', () => {
    const state = createVisionTriggerState()
    const hashA = getViewHash(makeObs({ pathname: '/register', headings: ['Register'] }))

    for (const mode of ['never', 'off'] as const) {
      assert.deepEqual(
        shouldAttachVision({
          visionMode: mode,
          providerHasVision: true,
          currentViewHash: hashA,
          state,
        }),
        { attach: false, reason: 'disabled' }
      )
      assert.deepEqual(
        shouldAttachVision({
          visionMode: mode,
          providerHasVision: true,
          currentViewHash: hashA,
          state,
          lastVerdict: 'not_met',
          hadBlockedAction: true,
        }),
        { attach: false, reason: 'disabled' }
      )
      assert.equal(shouldAttachPlannerVision(mode, true), false)
    }

    assert.equal(shouldAttachPlannerVision('on_demand', true), true)
    assert.equal(shouldAttachPlannerVision('always', true), true)
    assert.equal(shouldAttachPlannerVision('always', false), false)

    // Under 'always', repeated turns beyond MAX_AUTO_VISION_PER_RUN still attach
    state.autoVisionCount = MAX_AUTO_VISION_PER_RUN + 5
    state.lastVisionHash = hashA
    state.seenVisionHashes.add(hashA)
    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'always',
        providerHasVision: true,
        currentViewHash: hashA,
        state,
      }),
      { attach: true, reason: 'always' }
    )
  })

  it('2. on_demand attaches on turn 1, skips unchanged fill/select turns, and triggers on same-URL Form -> Preview', () => {
    const state = createVisionTriggerState()
    const entered = ['Acme QA Co', 'qa1234@example.com', '9876543210']

    const formObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Business Registration'],
      forms: [
        {
          id: 'reg-form',
          fields: ['Company', 'Email', 'Phone'],
          requiredCount: 3,
          unfilledRequiredIds: ['e2', 'e3'],
          missingRequired: [],
        },
      ],
      elements: [
        makeEl({ id: 'e2', tag: 'input', role: 'textbox', name: 'Company' }),
        makeEl({ id: 'e3', tag: 'input', role: 'textbox', widget: 'email', name: 'Email' }),
        makeEl({ id: 'e4', tag: 'button', role: 'button', name: 'Preview & Submit' }),
      ],
    })
    const formView = classifyView(formObs, entered)

    // Turn 1: initial view attaches as new_view
    const turn1 = shouldAttachVision({
      visionMode: 'on_demand',
      providerHasVision: true,
      currentViewHash: formView.viewHash,
      state,
    })
    assert.deepEqual(turn1, { attach: true, reason: 'new_view' })
    recordVisionAttached(state, formView.viewHash, 'on_demand')
    assert.equal(state.autoVisionCount, 1)

    // Turn 2 & Turn 3: consecutive fill/select on the same viewHash skip vision
    const formAfterFillObs = makeObs({
      ...formObs,
      elements: [
        makeEl({
          id: 'e2',
          tag: 'input',
          role: 'textbox',
          name: 'Company',
          state: { enabled: true, value: 'Acme QA Co' },
        }),
        makeEl({
          id: 'e3',
          tag: 'input',
          role: 'textbox',
          widget: 'email',
          name: 'Email',
          state: { enabled: true, value: 'qa1234@example.com' },
        }),
        makeEl({ id: 'e4', tag: 'button', role: 'button', name: 'Preview & Submit' }),
      ],
    })
    const formAfterFillHash = getViewHash(formAfterFillObs)
    assert.equal(formAfterFillHash, formView.viewHash)

    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: formAfterFillHash,
        state,
        lastVerdict: 'met',
        hadBlockedAction: false,
        prevActionTransitionedView: false,
      }),
      { attach: false, reason: 'unchanged_view' }
    )
    assert.equal(state.autoVisionCount, 1)

    // Turn 4: same-URL Form -> Preview transition changes viewHash and triggers new_view
    const previewObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      headings: ['Preview Registration Details'],
      bodyTextSample: 'Acme QA Co qa1234@example.com 9876543210',
      elements: [
        makeEl({ id: 'e10', tag: 'button', role: 'button', name: 'Edit' }),
        makeEl({ id: 'e11', tag: 'button', role: 'button', name: 'SUBMIT', actionHint: 'type=submit' }),
      ],
    })
    const previewView = classifyView(previewObs, entered, {
      preEditableCount: formView.editableCount,
    })
    assert.equal(previewView.kind, 'preview_confirm')
    assert.notEqual(previewView.viewHash, formView.viewHash)

    const turn4 = shouldAttachVision({
      visionMode: 'on_demand',
      providerHasVision: true,
      currentViewHash: previewView.viewHash,
      state,
      lastVerdict: 'unclear',
      prevActionTransitionedView: true,
    })
    assert.deepEqual(turn4, { attach: true, reason: 'new_view' })
    recordVisionAttached(state, previewView.viewHash, 'on_demand')
    assert.equal(state.autoVisionCount, 2)

    // Clicking "Edit" returns to the previously seen form viewHash -> view_transition attaches
    const transitioned = didTurnTransitionView({
      preObs: previewObs,
      postObs: formAfterFillObs,
      preViewKind: previewView.kind,
      postViewKind: formView.kind,
      ledgerRole: 'other',
      executedActions: [{ type: 'click', agentId: 'e10' }],
    })
    assert.equal(transitioned, true)
    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: formView.viewHash,
        state,
        lastVerdict: 'met',
        prevActionTransitionedView: transitioned,
      }),
      { attach: true, reason: 'view_transition' }
    )
  })

  it('3. digit, counter, timestamp, and order jitter produce identical viewHash and do not re-trigger vision', () => {
    const state = createVisionTriggerState()
    const obsA = makeObs({
      pathname: '/articles/42',
      headings: ['Views: 0', 'Updated 12:01 PM', '2026-12-18 12:01:05'],
      dialogs: [{ title: 'Notice 1' }, { title: 'Alert 2' }],
      elements: [
        makeEl({ id: 'e1', name: 'Save 1' }),
        makeEl({ id: 'e2', name: 'Submit 2' }),
      ],
    })
    const obsB = makeObs({
      pathname: '/articles/999',
      headings: ['Views: 12', 'Updated 12:02 PM', '2026-12-18 12:02:59'],
      dialogs: [{ title: 'Alert 99' }, { title: 'Notice 88' }],
      elements: [
        makeEl({ id: 'e9', name: 'Submit 7' }),
        makeEl({ id: 'e8', name: 'Save 3' }),
      ],
    })

    const hashA = getViewHash(obsA)
    const hashB = getViewHash(obsB)
    assert.equal(hashA, hashB)

    recordVisionAttached(state, hashA, 'on_demand')
    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: hashB,
        state,
        lastVerdict: 'met',
      }),
      { attach: false, reason: 'unchanged_view' }
    )
  })

  it('4. blocked or failed steps trigger recovery vision even on the same viewHash', () => {
    const state = createVisionTriggerState()
    const sameHash = getViewHash(makeObs({ pathname: '/checkout', headings: ['Checkout'] }))
    recordVisionAttached(state, sameHash, 'on_demand')

    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: sameHash,
        state,
        lastVerdict: 'not_met',
      }),
      { attach: true, reason: 'recovery' }
    )

    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: sameHash,
        state,
        lastVerdict: 'unclear',
      }),
      { attach: true, reason: 'recovery' }
    )

    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: sameHash,
        state,
        lastVerdict: 'met',
        hadBlockedAction: true,
      }),
      { attach: true, reason: 'recovery' }
    )
  })

  it('5. MAX_AUTO_VISION_PER_RUN (12) cap strictly stops further on_demand attachments', () => {
    assert.equal(MAX_AUTO_VISION_PER_RUN, 12)
    const state = createVisionTriggerState()

    for (let i = 0; i < MAX_AUTO_VISION_PER_RUN; i++) {
      const hash = getViewHash(makeObs({ pathname: `/step-route-${String.fromCharCode(97 + i)}` }))
      const decision = shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: hash,
        state,
      })
      assert.deepEqual(decision, { attach: true, reason: 'new_view' })
      recordVisionAttached(state, hash, 'on_demand')
    }

    assert.equal(state.autoVisionCount, 12)
    const extraHash = getViewHash(makeObs({ pathname: '/brand-new-route' }))
    assert.deepEqual(
      shouldAttachVision({
        visionMode: 'on_demand',
        providerHasVision: true,
        currentViewHash: extraHash,
        state,
        lastVerdict: 'not_met',
        hadBlockedAction: true,
        prevActionTransitionedView: true,
      }),
      { attach: false, reason: 'cap_reached' }
    )
  })

  it('6. captureViewportVisionJpeg uses 1280x800 viewport JPEG settings and falls back to null on failure', async () => {
    let capturedOpts: Record<string, unknown> | undefined
    const healthyPage = {
      evaluate: async () => undefined,
      locator: () => ({}),
      screenshot: async (opts: Record<string, unknown>) => {
        capturedOpts = opts
        return Buffer.from('jpeg-bytes')
      },
    } as unknown as Page

    const shot = await captureViewportVisionJpeg(healthyPage, { annotateSom: false })
    assert.equal(shot, Buffer.from('jpeg-bytes').toString('base64'))
    assert.equal(capturedOpts?.type, 'jpeg')
    assert.equal(capturedOpts?.quality, VISION_JPEG_QUALITY)
    assert.equal(capturedOpts?.quality, 65)
    assert.equal(capturedOpts?.fullPage, false)
    assert.ok(typeof capturedOpts?.timeout === 'number' && capturedOpts.timeout <= VISION_CAPTURE_TIMEOUT_MS)
    assert.ok(VISION_CAPTURE_TIMEOUT_MS <= 2500)

    const failingPage = {
      evaluate: async () => undefined,
      locator: () => ({}),
      screenshot: async () => {
        throw new Error('Target page, context or browser has been closed')
      },
    } as unknown as Page

    const fallback = await captureViewportVisionJpeg(failingPage, { annotateSom: true })
    assert.equal(fallback, null)
  })
})
