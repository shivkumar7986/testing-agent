// Deterministic unit tests for Phase 4 prefix caching stability, ledger compression, and Gemini thinking/timeout guards.
// Run with `npx tsx --test packages/executor/src/autonomous/__tests__/phase4Speed.test.ts`.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AgentDecision, ChecklistItem, TestScope } from '@testing-agent/shared'
import {
  buildDecideSystemPrefix,
  buildGeminiGenerationConfig,
  decideStep,
  GenerationError,
  resolveGeminiCallTimeoutMs,
  resolveGeminiThinkingBudget,
  RunMemory,
  runWithCallTimeout,
  type LLMProvider,
  type StepSummary,
  type StructuredRequest,
} from '@testing-agent/ai'
import { compressTurnHistory } from '../historyCompress'
import type { Observation, ObservedElement } from '../observe'
import { EvidenceLedger } from '../proofGate'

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

function makeItem(
  overrides: Partial<ChecklistItem> & Pick<ChecklistItem, 'id' | 'title' | 'kind'>
): ChecklistItem {
  return {
    area: 'forms',
    scenarios: [],
    risk: overrides.kind === 'content' ? 'safe' : 'mutating',
    status: 'pending',
    evidenceStepIds: [],
    ...overrides,
  }
}

function makeScope(items: ChecklistItem[]): TestScope {
  return {
    goal: 'Sign in and submit the company registration form',
    startPath: '/',
    pathPrefixes: ['/'],
    items,
    assumptions: [],
  }
}

// --- Tests ---

describe('Phase 4: Prefix stability, ledger compression, thinking cap & timeout guard', () => {
  it('keeps decide systemInstruction strictly byte-identical across turns with different states, URLs, and credentials', async () => {
    const turn1Prefix = buildDecideSystemPrefix({
      hasOverlay: false,
      hasForm: false,
      pageType: 'landing',
      disallowFinish: false,
    })
    const turn8Prefix = buildDecideSystemPrefix({
      hasOverlay: true,
      hasForm: true,
      pageType: 'form_progressive',
      disallowFinish: true,
    })
    assert.strictEqual(turn1Prefix, turn8Prefix)

    const capturedSystems: string[] = []
    const capturedUserContents: string[] = []
    const mockProvider: LLMProvider = {
      kind: 'gemini',
      capabilities: { vision: true, structuredOutput: 'native', maxContextTokens: 128_000 },
      async chat() {
        throw new Error('not used')
      },
      async generateStructured<T>(req: StructuredRequest<T>) {
        capturedSystems.push(req.system)
        capturedUserContents.push(req.messages[0]?.content ?? '')
        const decision: AgentDecision = {
          thought: 'Inspect page',
          checklistItemId: 'chk-1',
          actions: [{ type: 'scroll', direction: 'down' }],
          expect: { kind: 'state_toggles' },
          itemUpdates: [],
          reportedIssues: [],
        }
        return { data: decision as unknown as T, usage: { inputTokens: 100, outputTokens: 20 } }
      },
      async health() {
        return { ok: true, latencyMs: 1 }
      },
      async listModels() {
        return ['gemini-flash-latest']
      },
    }

    const scope = makeScope([makeItem({ id: 'chk-1', title: 'Login and submit', kind: 'auth' })])

    await decideStep(mockProvider, {
      goal: scope.goal,
      scope,
      loginPath: '/login',
      formValidation: 'auto',
      observationText: 'URL: https://app-a.test/run-101\nPAGE_TYPE: landing',
      pageType: 'landing',
      hasOverlay: false,
      hasForm: false,
      recentSteps: [],
      findingTitles: [],
      triedActionsCount: 0,
      stepsLeft: 30,
      msLeft: 180_000,
      hints: [],
      notes: ['runId=run-101 email=qa101@example.com'],
      disallowFinish: false,
    })

    await decideStep(mockProvider, {
      goal: scope.goal,
      scope,
      loginPath: '/auth/signin',
      formValidation: 'always',
      observationText: 'URL: https://app-a.test/register?run=run-888\nPAGE_TYPE: form_progressive',
      pageType: 'form_progressive',
      hasOverlay: true,
      hasForm: true,
      recentSteps: [
        {
          stepId: 'step_007',
          thought: 'Open form',
          actions: ['click("Register")'],
          verdict: 'met',
          url: 'https://app-a.test/register',
        },
      ],
      ledgerSummary: 'Session: authenticated',
      findingTitles: ['[functional] Sample issue'],
      triedActionsCount: 7,
      stepsLeft: 22,
      msLeft: 95_000,
      hints: ['stale_handle'],
      notes: ['LOGIN CREDENTIALS READY', 'runId=run-888 email=qa888@example.com'],
      disallowFinish: true,
    })

    assert.equal(capturedSystems.length, 2)
    assert.strictEqual(capturedSystems[0], capturedSystems[1])
    assert.ok(!capturedSystems[0].includes('run-101'))
    assert.ok(!capturedSystems[0].includes('qa888@example.com'))
    assert.ok(capturedUserContents[1].includes('<turn_guidance>'))
    assert.ok(capturedUserContents[1].includes('<ledger_summary>'))
    // Prompt caching order: <turn_guidance> precedes <checklist>, <recent_steps>, and <notes>
    const guidanceIdx = capturedUserContents[1].indexOf('<turn_guidance>')
    const checklistIdx = capturedUserContents[1].indexOf('<checklist>')
    const recentStepsIdx = capturedUserContents[1].indexOf('<recent_steps>')
    const notesIdx = capturedUserContents[1].indexOf('<notes>')
    assert.ok(guidanceIdx >= 0 && checklistIdx > guidanceIdx)
    assert.ok(recentStepsIdx > guidanceIdx)
    assert.ok(notesIdx > guidanceIdx)
  })

  it('compresses 14 steps to the last 5 while strictly retaining open auth latch, Proof Gate denial, and filled-field milestones', () => {
    const items: ChecklistItem[] = [
      makeItem({ id: 'chk-1', title: 'Register account', kind: 'form_submit', status: 'passed' }),
      makeItem({
        id: 'chk-2',
        title: 'Log in with registered account',
        kind: 'auth',
        status: 'in_progress',
        note: 'Proof gate denied: open auth failure latch ("Invalid password or email")',
      }),
      makeItem({ id: 'chk-3', title: 'Verify profile dashboard', kind: 'content', status: 'pending' }),
    ]
    const memory = new RunMemory(makeScope(items))
    memory.recordFormSubmission({
      stepId: 'step_006',
      containerSig: '/register|main',
      label: 'Register',
    })

    const ledger = new EvidenceLedger({ mode: 'enforce' })
    const regObs = makeObs({
      url: 'https://example.test/register',
      pathname: '/register',
      elements: [
        makeEl({ id: 'e1', name: 'Register', role: 'button' }),
        makeEl({ id: 'e2', name: 'User Name', role: 'textbox', state: { enabled: true, value: 'qa7k2m' } }),
      ],
    })
    const regDoneObs = makeObs({
      url: 'https://example.test/dashboard',
      pathname: '/dashboard',
      alerts: ['Successfully registered'],
    })
    ledger.recordStep({
      stepId: 'step_006',
      pre: regObs,
      post: regDoneObs,
      actionType: 'click',
      label: 'Register',
      verdict: 'met',
      postFeedback: { errors: [], successes: ['Successfully registered'], statuses: [] },
    })

    const loginPreObs = makeObs({
      url: 'https://example.test/login',
      pathname: '/login',
      elements: [
        makeEl({ id: 'e10', name: 'Email', role: 'textbox', widget: 'email' }),
        makeEl({ id: 'e11', name: 'Password', role: 'textbox', widget: 'password' }),
        makeEl({ id: 'e12', name: 'Sign In', role: 'button' }),
      ],
    })
    const loginFailObs = makeObs({
      url: 'https://example.test/login',
      pathname: '/login',
      alerts: ['Invalid password or email'],
      elements: loginPreObs.elements,
    })
    ledger.recordStep({
      stepId: 'step_008',
      pre: loginPreObs,
      post: loginFailObs,
      actionType: 'click',
      label: 'Sign In',
      verdict: 'not_met',
      newErrors: ['Invalid password or email'],
    })

    const steps14: StepSummary[] = Array.from({ length: 14 }, (_, idx) => {
      const n = idx + 1
      const stepId = `step_${String(n).padStart(3, '0')}`
      const actionsByStep =
        n === 2
          ? [
              'Filled "User Name" ("qa7k2m")',
              'Filled "Company" ("Acme QA")',
              'Filled "Password" ("[secret]")',
              'Selected "Technology" in "Category"',
            ]
          : n === 8
            ? ['Clicked "Sign In" -> login error observed in verbose trace']
            : [
                `Executed detailed action sequence for ${stepId} across form controls and assertions with extra diagnostic context`,
              ]
      return {
        stepId,
        thought: `Detailed step ${n} reasoning`,
        actions: actionsByStep,
        verdict: n === 8 ? 'not_met' : 'met',
        diff: `url=/step-${n}`,
        detail: `Verbose outcome summary for step ${n} verifying DOM changes`,
        url: `https://example.test/step-${n}`,
      }
    })

    const compressed = compressTurnHistory({
      ledger,
      recentSteps: steps14,
      memory,
      maxFullRecent: 5,
      filledFieldLabels: ['Phone'],
      activeDenials: ['Proof gate denied: open auth failure latch ("Invalid password or email")'],
    })

    assert.equal(compressed.recentSteps.length, 5)
    assert.equal(compressed.compressedCount, 9)
    assert.deepEqual(
      compressed.recentSteps.map((s) => s.stepId),
      ['step_010', 'step_011', 'step_012', 'step_013', 'step_014']
    )

    const rawSerialized = JSON.stringify(steps14)
    const compressedSerialized = compressed.ledgerSummary + JSON.stringify(compressed.recentSteps)
    assert.ok(
      compressedSerialized.length < rawSerialized.length,
      `Expected compressed (${compressedSerialized.length}) < raw (${rawSerialized.length})`
    )

    // Hard invariants
    assert.ok(compressed.ledgerSummary.includes('OPEN LATCH [auth] (step_008): Invalid password or email'))
    assert.ok(compressed.ledgerSummary.includes('Proof gate denied'))
    assert.ok(compressed.ledgerSummary.includes('step_006 (Register)'))
    assert.ok(compressed.ledgerSummary.includes('User Name'))
    assert.ok(compressed.ledgerSummary.includes('Company'))
    assert.ok(compressed.ledgerSummary.includes('Category'))
    assert.ok(compressed.ledgerSummary.includes('Phone'))
    assert.ok(!compressed.ledgerSummary.includes('Password'))
  })

  it('applies stage thinkingBudget caps and rejects cleanly on hard call timeout', async () => {
    const execCfg = buildGeminiGenerationConfig({
      model: 'gemini-flash-latest',
      stage: 'executor',
      env: {},
    })
    assert.deepEqual(execCfg.thinkingConfig, { thinkingBudget: 512 })
    assert.equal(execCfg.responseMimeType, undefined)
    assert.equal('responseMimeType' in execCfg, false)

    const schemaCfg = buildGeminiGenerationConfig({
      model: 'gemini-flash-latest',
      stage: 'executor',
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      env: {},
    })
    assert.equal(schemaCfg.responseMimeType, 'application/json')
    assert.ok(schemaCfg.responseJsonSchema)

    const jsonModeCfg = buildGeminiGenerationConfig({
      model: 'gemini-flash-latest',
      stage: 'planner',
      jsonMode: true,
      env: {},
    })
    assert.equal(jsonModeCfg.responseMimeType, 'application/json')

    const execZeroCfg = buildGeminiGenerationConfig({
      model: 'gemini-2.5-flash',
      stage: 'executor',
      env: { GEMINI_DECIDE_THINKING_BUDGET: '0' },
    })
    assert.deepEqual(execZeroCfg.thinkingConfig, { thinkingBudget: 0 })

    const plannerCfg = buildGeminiGenerationConfig({
      model: 'gemini-3.5-flash-lite',
      stage: 'planner',
      env: {},
    })
    assert.deepEqual(plannerCfg.thinkingConfig, { thinkingBudget: 1024 })
    assert.equal(resolveGeminiThinkingBudget('summary', { GEMINI_PLANNER_THINKING_BUDGET: '768' }), 768)

    const unsupportedSet = new Set(['gemini-2.5-flash-lite'])
    const strippedCfg = buildGeminiGenerationConfig({
      model: 'gemini-2.5-flash-lite',
      stage: 'executor',
      unsupportedModels: unsupportedSet,
      env: {},
    })
    assert.equal(strippedCfg.thinkingConfig, undefined)

    const legacyCfg = buildGeminiGenerationConfig({
      model: 'gemini-2.0-flash',
      stage: 'executor',
      env: {},
    })
    assert.equal(legacyCfg.thinkingConfig, undefined)

    // Timeout bounds clamping
    assert.equal(resolveGeminiCallTimeoutMs({}), 45_000)
    assert.equal(resolveGeminiCallTimeoutMs({ GEMINI_CALL_TIMEOUT_MS: '1000' }), 10_000)
    assert.equal(resolveGeminiCallTimeoutMs({ GEMINI_CALL_TIMEOUT_MS: '999999' }), 120_000)
    assert.equal(resolveGeminiCallTimeoutMs({ GEMINI_CALL_TIMEOUT_MS: '30000' }), 30_000)

    // Stalling mock request must reject cleanly with GenerationError(TIMEOUT)
    await assert.rejects(
      () =>
        runWithCallTimeout(25, undefined, () => new Promise<string>(() => {})),
      (err: unknown) => err instanceof GenerationError && err.code === 'TIMEOUT'
    )

    // Fast request resolves cleanly
    const ok = await runWithCallTimeout(200, undefined, async () => 'done')
    assert.equal(ok, 'done')
  })

  it('detects Edit -> Preview 2-step cycles repeating 3 times and caps consecutive scrolls at 4', () => {
    const scope = makeScope([makeItem({ id: 'chk-1', title: 'Complete registration form', kind: 'form_submit' })])
    const memory = new RunMemory(scope)
    const editDecision: AgentDecision = {
      thought: 'Click Edit',
      checklistItemId: 'chk-1',
      actions: [{ type: 'click', agentId: 'e_edit' }],
      expect: { kind: 'state_toggles' },
      itemUpdates: [],
      reportedIssues: [],
    }
    const previewDecision: AgentDecision = {
      thought: 'Click Preview',
      checklistItemId: 'chk-1',
      actions: [{ type: 'click', agentId: 'e_preview' }],
      expect: { kind: 'state_toggles' },
      itemUpdates: [],
      reportedIssues: [],
    }

    // 3 repeats of Edit -> Preview on visited states must trigger force_change on step 6 and stuck on step 8
    for (let cycle = 0; cycle < 3; cycle++) {
      const editStepId = `step_${String(cycle * 2 + 1).padStart(3, '0')}`
      memory.record(
        'sfp-preview',
        editDecision.actions,
        'sfp-form',
        'met',
        editDecision,
        editStepId,
        'https://example.test/register',
        8,
        { sigLookup: () => 'main|button|Edit|1' }
      )
      assert.equal(memory.checkStall(), null)

      const previewStepId = `step_${String(cycle * 2 + 2).padStart(3, '0')}`
      memory.record(
        'sfp-form',
        previewDecision.actions,
        'sfp-preview',
        'met',
        previewDecision,
        previewStepId,
        'https://example.test/register',
        8,
        { sigLookup: () => 'main|button|Preview & Submit|1' }
      )
      assert.equal(memory.checkStall(), cycle === 2 ? 'force_change' : null)
    }

    // A 4th cycle must not reset forcedChanges on the met Edit click and must return stuck on Preview
    memory.record(
      'sfp-preview',
      editDecision.actions,
      'sfp-form',
      'met',
      editDecision,
      'step_007',
      'https://example.test/register',
      8,
      { sigLookup: () => 'main|button|Edit|1' }
    )
    assert.equal(memory.checkStall(), null)

    memory.record(
      'sfp-form',
      previewDecision.actions,
      'sfp-preview',
      'met',
      previewDecision,
      'step_008',
      'https://example.test/register',
      8,
      { sigLookup: () => 'main|button|Preview & Submit|1' }
    )
    assert.equal(memory.checkStall(), 'stuck')

    // Real form mutation (fill) clears pre-mutation cycle tracking so Edit -> Preview does not false-trigger
    const mutMem = new RunMemory(scope)
    const fillDecision: AgentDecision = {
      thought: 'Update address field',
      checklistItemId: 'chk-1',
      actions: [{ type: 'fill', agentId: 'e_addr', value: '42 Industrial Road' }],
      expect: { kind: 'state_toggles' },
      itemUpdates: [],
      reportedIssues: [],
    }
    for (let cycle = 0; cycle < 2; cycle++) {
      mutMem.record('sfp-preview', editDecision.actions, 'sfp-form', 'met', editDecision, `m_${cycle}_a`, 'https://example.test/register')
      mutMem.record('sfp-form', previewDecision.actions, 'sfp-preview', 'met', previewDecision, `m_${cycle}_b`, 'https://example.test/register')
    }
    mutMem.record('sfp-form', fillDecision.actions, 'sfp-form-dirty', 'met', fillDecision, 'm_fill', 'https://example.test/register')
    mutMem.record('sfp-preview', editDecision.actions, 'sfp-form', 'met', editDecision, 'm_2_a', 'https://example.test/register')
    mutMem.record('sfp-form', previewDecision.actions, 'sfp-preview', 'met', previewDecision, 'm_2_b', 'https://example.test/register')
    assert.equal(mutMem.checkStall(), null)

    // Scroll cap: 4 consecutive scrolls trigger alreadyTried
    const scrollMem = new RunMemory(scope)
    const scrollAction = { type: 'scroll' as const, direction: 'down' as const }
    const scrollDecision: AgentDecision = {
      thought: 'Scroll page',
      checklistItemId: 'chk-1',
      actions: [scrollAction],
      expect: { kind: 'state_toggles' },
      itemUpdates: [],
      reportedIssues: [],
    }
    for (let i = 0; i < 4; i++) {
      assert.equal(scrollMem.alreadyTried('sfp-1', scrollAction), false)
      scrollMem.record('sfp-1', [scrollAction], 'sfp-1', 'met', scrollDecision, `s_${i}`, 'https://example.test/')
    }
    assert.equal(scrollMem.alreadyTried('sfp-1', scrollAction), true)
  })
})
