# Autonomous Web-Testing Agent — Complete Architecture & File Documentation

This document explains **how the Autonomous Agent works end-to-end**, **every file's responsibility ("kaunsi file kis kaam ki hai aur kaise work karti hai")**, schemas, safety controls, real-time streaming, and reporting across the `web-testing-agent` monorepo.

---

## Table of Contents
1. [High-Level Overview & Comparison](#1-high-level-overview--comparison)
2. [System Architecture & Execution Diagrams](#2-system-architecture--execution-diagrams)
3. [End-to-End Execution Lifecycle](#3-end-to-end-execution-lifecycle)
4. [Detailed Subsystems](#4-detailed-subsystems)
   - 4.1 [AI Scope & Step Decision Engine](#41-ai-scope--step-decision-engine)
   - 4.2 [DOM Observation, Element Indexing & Vision](#42-dom-observation-element-indexing--vision)
   - 4.3 [Action Execution & Automated Form Standards](#43-action-execution--automated-form-standards)
   - 4.4 [Expectation Verifier, Passive Detectors & Telemetry](#44-expectation-verifier-passive-detectors--telemetry)
   - 4.5 [Memory, Frontier Cache & Stall Recovery](#45-memory-frontier-cache--stall-recovery)
   - 4.6 [Safety Policy, SSRF Guard, Secret Vault & Approvals](#46-safety-policy-ssrf-guard-secret-vault--approvals)
   - 4.7 [Plan Export (Autonomous Run -> Deterministic Playwright Plan)](#47-plan-export-autonomous-run---deterministic-playwright-plan)
5. [Complete File-by-File Guide](#5-complete-file-by-file-guide)
   - 5.1 [`packages/shared`](#51-packagesshared)
   - 5.2 [`packages/ai`](#52-packagesai)
   - 5.3 [`packages/executor`](#53-packagesexecutor)
   - 5.4 [`packages/db`](#54-packagesdb)
   - 5.5 [`apps/api`](#55-appsapi)
   - 5.6 [`apps/worker`](#56-appsworker)
   - 5.7 [`apps/web`](#57-appsweb)
6. [Configuration Defaults & Data Schemas](#6-configuration-defaults--data-schemas)

---

## 1. High-Level Overview & Comparison

The platform supports two execution modes stored in `Task.mode` and `Run.mode`:

| Aspect | Autonomous Mode (`autonomous`) | Planned Mode (`planned`) |
|---|---|---|
| **Planning** | Generates a dynamic `TestScope` checklist from live page observation right when the run starts. | User generates/reviews/approves a static `TestPlan` before running. |
| **Execution Loop** | Closed **Observe -> Think -> Act -> Verify** loop powered by an LLM (`OllamaProvider` or `GeminiProvider`). | Executes fixed `PlaywrightPlan` steps sequentially via `runPlan`. |
| **Queue Runner** | Runs asynchronously in the API process via `runQueue` (`apps/api/src/queues/producers.ts`). | Triggered via `runQueue` (`producers.ts`) or standalone BullMQ workers (`apps/worker/src/index.ts`). |
| **Outputs** | `StepLog[]`, `RunFinding[]`, updated `TestScope` checklist, `BudgetState`, `RecordedStep[]`, `Report`, optional `.webm` video, and live screenshots. | `StepLog[]`, `RunCaseResult[]`, `Report`, optional `.webm` video. |
| **Reusability** | Verified steps (`verdict === 'met'`) can be exported into a reusable Planned Test via **Export as Test Plan**. | Directly re-runnable deterministic test plan. |

---

## 2. System Architecture & Execution Diagrams

### 2.1 Component Architecture

```mermaid
flowchart LR
  UI["apps/web (Next.js UI)"] -->|REST API| API["apps/api (Express Routes & Services)"]
  UI <-->|Socket.io / Polling| RT["apps/api/src/realtime (eventBridge + socket)"]
  API -->|"enqueue runId"| Q["runQueue (InProcessQueue in producers.ts)"]
  Q --> DB[("MySQL via @testing-agent/db")]
  Q --> AI["@testing-agent/ai (scope, decide, prompts, memory, cache)"]
  Q --> EX["@testing-agent/executor (autonomousRunner + autonomous/* + standardsRunner)"]
  EX -->|Playwright Chromium| TARGET["Target Website Under Test"]
  EX -->|Telemetry, Shots, Video| FS["/tmp/sentinel-shots & /tmp/sentinel-sessions"]
  EX -->|"Hooks (step, finding, checklist, frame, approval)"| RT
```

### 2.2 Step Loop Sequence Diagram

```mermaid
sequenceDiagram
  participant User as QA User (apps/web)
  participant API as API & runQueue (apps/api)
  participant Runner as autonomousRunner.ts
  participant AI as @testing-agent/ai
  participant Browser as Playwright Page

  User->>API: POST /api/v1/tasks/:id/autonomous-runs
  API->>Browser: observeForScope() - load startUrl, auto-login if configured
  Browser-->>API: Initial Observation (headings, forms, controls, dialogs)
  API->>AI: draftTestScope(goal, startPath, observation)
  AI-->>API: TestScope (checklist items chk-1..chk-N)
  API->>User: socket event run.scope

  loop Until goal_complete / budget exhausted / stuck / cancelled / fatal_error
    Runner->>Browser: observe() - tag interactive elements with data-agent-id
    Browser-->>Runner: Observation + SHA1 fingerprint (+ optional JPEG if vision needed)
    Runner->>AI: decideStep(goal, checklist, memory, cache, observation)
    AI-->>Runner: AgentDecision (thought, actions, expect, itemUpdates)
    Runner->>Runner: ActionPolicy.evaluate() (origin, destructive check)
    alt Destructive action & ask_approval
      Runner->>User: socket event run.approval_required
      User->>API: POST /api/v1/runs/:id/approvals/:approvalId
    end
    Runner->>Browser: act() / runFormStandardChecks()
    Runner->>Browser: post-act observe()
    Runner->>Runner: verifyExpectation() + runDetectors()
    Runner->>API: onStep, onFinding, onChecklist, onBudget, onFrame
    API->>User: socket events (step.finished, run.finding, run.checklist, run.budget, run.frame)
  end

  Runner-->>API: Final scope, recordedSteps, budget, reason, videoPath
  API->>User: socket event run.finished -> Report ready
```

---

## 3. End-to-End Execution Lifecycle

1. **Task Configuration (`CreateTaskDrawer.tsx` & `tasks.service.ts`)**
   - Default task mode in `CreateTaskDrawer.tsx` is `'autonomous'`.
   - When typing a title/goal, `CreateTaskDrawer.tsx` debounces (900ms) calls to `apiClient.suggestTaskGoal` (`tasksService.suggestGoal`) which uses the active AI provider (12s timeout + fallback template) to suggest a concise QA goal.
   - Task saves `mode: 'autonomous'` and `autonomousConfig` (with `goal`, optional `startPath`, `vision: 'on_demand'`, `recordVideo: false` unless toggled on, and `budget: { maxSteps: 45 }`).

2. **Starting a Run (`runs.routes.ts` & `runs.service.ts`)**
   - Frontend (`tasks/[id]/page.tsx` -> `handleRunAutonomous`) sends `POST /api/v1/tasks/:id/autonomous-runs`.
   - `runsService.triggerAutonomousRun` creates a `Run` database record (`status: 'queued'`, `mode: 'autonomous'`, incremented `runNumber`), updates `Task.status = 'running'`, and adds `{ runId }` to `runQueue`.
   - Frontend navigates to `/runs/:id` where `useRunSocket` subscribes to room `run:<runId>` (and falls back to 2-second HTTP polling when WebSocket is disconnected or mock mode is active).

3. **Execution Context & Security Prep (`producers.ts` -> `buildWebsiteExecutionContext` & `executeAutonomousRun`)**
   - `assertSafeTarget` validates `website.baseUrl` against SSRF rules (blocks private/loopback IP ranges unless `ALLOW_PRIVATE_TARGETS === 'true'` or `website.isInternal` is set).
   - Credentials for the website/role are decrypted into `SecretVault` (`{{role.username}}`, `{{role.password}}`, plus fallback `user.*` keys).
   - If the goal is NOT an auth test (`isAuthTaskGoal` checks for login/signup/register/logout/unauthorized/invalid credentials keywords), `loadSavedSession` restores encrypted cookies/storage from `/tmp/sentinel-sessions/<websiteId>__<role>.enc`, and `primaryCred` is passed for `autoAuth`. For auth/registration goals, saved sessions are skipped so the agent starts unauthenticated.
   - `AutonomousConfig.parse(...)` resolves goal, `startPath`, `budget`, `safety`, `vision` (default `'on_demand'`), `recordVideo` (default `false`), and `routing`.

4. **Initial Scope Drafting (`observeForScope` + `draftTestScope`)**
   - A short-lived Playwright session opens `startUrl` (logging in first via `maybeAutoLogin` only when `autoAuth` is supplied and on a login path).
   - It serializes an initial `Observation` and sends it to `draftTestScope()` (`packages/ai/src/agent/scope.ts`).
   - The AI returns structured `TestScope` items (`id`, `area`, `title`, `scenarios`, `risk`, `status: 'pending'`, `evidenceStepIds: []`), which are stored in `Run.testScope` and emitted live via `run.scope`.

5. **Autonomous Control Loop (`runAutonomous` in `autonomousRunner.ts`)**
   - Launches headless/headed Chromium with `installGuard` (network host & scheme guard), `attachTelemetry` (console, page errors, failed HTTP requests, auto-dismissed JS dialogs), optional `.webm` recording in `/tmp/sentinel-shots/<runId>/`, and a throttled live screenshot frame emitter (`onFrame` -> `run.frame`).
   - On every iteration:
     1. **Check cancellation / budget** (`shouldCancel()`, `budget.exhausted()`).
     2. **Observe DOM** (`observe`): annotates visible interactive controls with `[data-agent-id="e1"]..[data-agent-id="eN"]`, computes SHA1 state `fingerprint`, extracts form/table/dialog/alert structure, masks password values, and checks `wantsVision` to optionally attach a masked JPEG (`captureMaskedVisionJpeg`).
     3. **Detect passive bugs** (`runDetectors`): records console errors, HTTP 4xx/5xx failures, broken images, non-semantic clickables (`info`), and unlabeled inputs (`info`) into `RunFinding`.
     4. **Suggest untried targets** (`FrontierCache.updateAndSuggest`).
     5. **Think (`decideStep`)**: asks the LLM for the next batch of 1–5 actions (`AgentDecision`), an expectation (`expect`), and any `itemUpdates`.
     6. **Loop/Finish Guardrails**: blocks duplicate actions already in `RunMemory.triedActionKeys`, blocks `finish` prematurely if a multi-field form's final submit button is still enabled & unclicked or if checklist items remain open under budget, and triggers `standardChecks` or stall recovery (`checkStall`) when stuck.
     7. **Safety Policy Check (`ActionPolicy.evaluate`)**: blocks out-of-origin navigation or secret leaks; pauses for user approval (`onApprovalNeeded` -> `run.approval_required`) on destructive clicks when `destructiveMode === 'ask_approval'`.
     8. **Act (`act`)**: executes the chosen Playwright action(s). After form edits (`fill`, `select`, `check`, `upload`), previously tried `${preFingerprint}|click|` locks are cleared so previously disabled `Next`/`Submit` buttons can be clicked again.
     9. **Verify (`verifyExpectation`)**: compares pre- vs post-action `Observation` against `decision.expect` (and checks post-submit loader/error/confirmation states), saving failure PNG screenshots when `verdict === 'not_met'`.
     10. **Record & Persist**: updates `RunMemory`, persists `StepLog` (`onStep` / `onStandardCheck`), updates `Run.testScope` (`onChecklist`) and `Run.budgetState` (`onBudget`), and broadcasts each over Socket.io.

6. **Completion, Reports & Export**
   - Computes final run status (`passed`, `failed`, `cancelled`, or `error`) from `terminationReason`, item outcomes (`failedItems`, `blockedItems`, `unresolved`), and `criticalFindings`.
   - Saves final `recordedSteps`, `durationMs`, updates `Task.status`, creates the `Report` row (with `videoUrl`, checklist counts, step counts, `findingsCount`, `passRate`, `shareToken`), and emits `run.finished`.

---

## 4. Detailed Subsystems

### 4.1 AI Scope & Step Decision Engine
- **`packages/ai/src/agent/prompts.ts`**:
  - `SCOPE_SYSTEM_PROMPT`: guides the LLM to break the goal into concrete checklist items (`navigation | forms | auth | crud | tables | permissions | errors | other`) categorized as `safe` or `mutating`.
  - `DECIDE_SYSTEM_PROMPT`: enforces the Observe -> Think -> Act -> Verify cycle, instructing the model to reference exact `[eN]` IDs from `<observation>`, batch consecutive form inputs safely, use `valueRef: "secret:..."` for real credentials, call `standardChecks` once form inputs are visible, wait for dependent dropdowns/modals/image croppers/wizards, generate unique suffixes on registrations, and only emit `finish` once checklist goals and final submissions are verified.
- **`packages/ai/src/agent/scope.ts` & `decide.ts`**:
  - Both call `provider.generateStructured(...)` at `temperature: 0.1`.
  - `decide.ts` serializes `<goal>`, `<login_path>`, `<budget>`, `<checklist>`, `<recent_steps>` (last 6), `<findings>`, `<hints>`, `<notes>`, and `<observation>` into XML-delimited context blocks.
  - Uses `AgentDecisionWire` for LLM compatibility and parses into normalized `AgentDecision`.
- **`packages/ai/src/index.ts`**:
  - Defines `LLMProvider`, `OllamaProvider`, `GeminiProvider`, `resolveModel()` (supports task-level `ModelRoutingConfig` per purpose `'scope' | 'step' | 'summary'` or `'vision'` when images are attached), `withRetry()` with rate-limit backoff, and native/JSON structured schema repair (`SCHEMA_REPAIR_EXHAUSTED`, `PROVIDER_AUTH`, `PROVIDER_RATE_LIMIT`, `PROVIDER_BLOCKED`, `OUTPUT_TRUNCATED`).

### 4.2 DOM Observation, Element Indexing & Vision
- **`packages/executor/src/autonomous/observe.ts`**:
  - Traverses main document + open shadow DOM + child same-origin iframes (computing `framePath` CSS selectors; cross-origin iframes are noted in `crossOriginFrames`).
  - If a visible modal dialog is open (`[role="dialog"], dialog[open], .jconfirm.jconfirm-open, .modal.show, .modal.in, .modal`), restricts `rootForElements` to that active dialog so the agent interacts with the modal first.
  - Collects up to 150 visible interactive elements (`a`, `button`, `input`, `select`, `textarea`, `[role=...]`, `[tabindex]`, `[onclick]`, `[data-toggle]`, pointer `div`/`span`/`label` elements without nested visible controls).
  - Performs center-point `document.elementFromPoint(cx, cy)` occlusion hit-testing (`occluded: true/false`).
  - Resolves accessible element names (via `for` label, wrapping `<label>`, container label extraction skipping dot-only `••••` password placeholders, `aria-label`, placeholder, text).
  - Assigns ephemeral `data-agent-id="e1"`, `e2`, ... on each step and masks password input values in prompts as `'[password filled]'`.
  - Computes a deterministic SHA1 `fingerprint` over pathname, dialogs, headings, alerts, form state, pager, and element signatures.
  - **Vision Policy (`wantsVision`)**:
    - `'off'`: never captures vision images.
    - `'always'`: captures JPEG on every step.
    - `'on_demand'` (default): captures a screenshot only when the page has icon-only buttons, `<canvas>`/`svg` charts (`hasCanvasOrSvgChart`), occluded elements, or the previous step's verdict was `'unclear'`.
  - `captureMaskedVisionJpeg` blurs `[type="password"]` and sensitive inputs via temporary CSS blur before capturing a JPEG (`quality: 65`, `1280x800`).

### 4.3 Action Execution & Automated Form Standards
- **`packages/executor/src/autonomous/act.ts`**:
  - Maps `agentId` back to `[data-agent-id="..."]` across `framePath` and captures a durable `RecordedLocator` (`testid` -> `role` -> `label` -> `css`) for future plan export.
  - Handles 12 action types: `click`, `fill`, `select`, `check`, `upload`, `hover`, `press`, `scroll`, `navigate`, `goBack`, `standardChecks`, `finish`.
  - **`click`**: checks disabled state (`isDisabled`, `.disabled`, `pointer-events: none`) cleanly; handles checkbox/radio label click fallback when inputs intercept pointer events; waits for open modals/croppers to close; detects final submit labels (`FINAL_SUBMIT_LABEL_RE`) and runs `waitForPostSubmitSettled()` (polls `hasVisibleLoader()` up to 10s, avoiding false matches like `uploader`/`downloader`/`crop`).
  - **`fill`**: resolves `valueRef` via `SecretVault` (masking logged output only for `valueRef` secrets while displaying actual unmasked dummy QA values in logs/UI), fills value, and dispatches `keyup` + `change` + `blur` so client-side validation frameworks react immediately.
  - **`upload`**: generates an in-memory valid PNG (`buildDemoPng(1000, 1000)`) or minimal `DEMO_PDF` and sets files via `setInputFiles` or Playwright `filechooser`.
- **`packages/executor/src/standardsRunner.ts`**:
  - Triggered by `standardChecks` action (`runFormStandardChecks`).
  - Inspects visible forms (`detectForm`, skipping hidden duplicates and dot-only placeholders) and runs automated validation probes using `visibleLocator(page, sel)` (`visible=true`) and fast timeouts (`FILL_TIMEOUT_MS = 1500`, `BLUR_TIMEOUT_MS = 1000`):
    1. `Empty / Required field validation`
    2. `Password input masking`
    3. `Lowercase & uppercase input validation`
    4. `Min & max length validation`
    5. `Email & contact format validation`
    6. `Whitespace-only input rejected`
    7. `Semantic form controls & accessibility`
    8. `Invalid credentials rejected` (on compact login forms)
  - Emits each result through `onStandardCheck` with `pageName`, `formName`, `inputName`, `requiredFields`, `testedFields`, `verifiedSummary`, and `semanticSummary`, which `ValidationCoverageCard.tsx` renders in the UI.

### 4.4 Expectation Verifier, Passive Detectors & Telemetry
- **`packages/executor/src/autonomous/telemetry.ts`**:
  - `attachTelemetry(page)` captures and drains per-step: JS `dialog` popups (auto-dismissed, text recorded), `console` errors, `pageerror` exceptions, HTTP responses `>= 400`, and `requestfailed` network errors.
- **`packages/executor/src/autonomous/verify.ts`**:
  - `verifyExpectation(pre, post, expect, actResult, stepId, ctx)` evaluates 9 expected outcomes (`url_changes`, `dialog_opens`, `dialog_closes`, `text_appears`, `text_disappears`, `rows_change`, `state_toggles`, `validation_error`, `no_change`).
  - When `ctx.isSubmission` is true: fails on stuck loaders (`> 10s`), failed HTTP/console/validation errors after submit, or silent no-op submissions; warns as a `minor` finding if no confirmation message appeared after submission.
  - Keeps step failure details concise and human-readable using element labels instead of internal IDs (`e15`).
- **`packages/executor/src/autonomous/detectors.ts`**:
  - `runDetectors(obs, stepId)` inspects telemetry + DOM and emits deduplicated `Finding` objects:
    - Console errors (`console_network` / `major`)
    - Failed HTTP requests (`>= 500` -> `critical`, static assets / `400` / `409` / `422` / `0` -> `minor`, others -> `major`)
    - Broken images (`naturalWidth === 0` -> `minor`/`major`)
    - Non-semantic clickable tags (`div`/`span`, skipping `label`, capped at 5 per observation -> `info`)
    - Unlabeled enabled form controls (`info`)

### 4.5 Memory, Frontier Cache & Stall Recovery
- **`packages/ai/src/agent/memory.ts`**:
  - Tracks `visitedFingerprints`, `triedActionKeys` (`${fingerprint}|${type}|${target}${value}`), `recentSteps` (sliding window of last 6), `findingTitles`, `failedStepIds`, `hasUploadedImage`, and `hasRanValidationChecks`.
  - Prevents marking validation checklist items `passed` unless `hasRanValidationChecks` is true (or `standardChecks`/validation check succeeded) and at least one non-failed evidence step exists.
  - Progressive/forms checklist items receive a higher per-item step cap (`Math.max(maxStepsPerItem, 20)` vs default `8`).
  - `checkStall()`: increments `consecutiveStalls` when neither a new fingerprint, an accepted checklist update, nor a non-scroll/hover `met` action occurs. At **4 stalls**, emits `'force_change'` (marks active item blocked and forces the agent onto another item); at **4 forced changes** (or zero open items remaining), returns `'stuck'` to cleanly halt the run.
- **`packages/ai/src/agent/cache.ts`**:
  - `FrontierCache` stores untried enabled, non-occluded semantic interactive element IDs/signatures per page `fingerprint` and surfaces top untried candidates to guide exploration.

### 4.6 Safety Policy, SSRF Guard, Secret Vault & Approvals
- **`packages/executor/src/safeTarget.ts`**:
  - `assertSafeTarget` blocks non-HTTP(S) protocols and DNS/IP resolution to private networks (`10.x`, `127.x`, `169.254.x`, `172.16-31.x`, `192.168.x`, `::1`, `fc/fd`, `fe80`) unless `allowPrivate` is enabled.
- **`packages/executor/src/index.ts`**:
  - `installGuard`: Playwright route interceptor allowing same-host requests (normalizing `127.0.0.1` <-> `localhost`), allowing static GET assets, and honoring `readOnly`/`allowedMutations`.
  - `SecretVault`: holds decrypted credentials in memory, resolves `{{secret:...}}` templates at fill time, and provides `.scrub(text)` to strip secret passwords (`>= 6` chars or `.password` keys) from logs/errors/results.
- **`packages/executor/src/autonomous/policy.ts`**:
  - `ActionPolicy.evaluate()` checks same-origin + `scope.pathPrefixes`, validates `fill` actions have XOR (`value` OR `valueRef`), and matches destructive keywords (`DESTRUCTIVE` regex on label/hint or open destructive confirmation dialogs).
  - Depending on `SafetyConfig.destructiveMode` (`'ask_approval'` default, `allowDestructive: false`), pauses execution and triggers `onApprovalNeeded` -> WebSocket `run.approval_required` -> user decision via `POST /runs/:id/approvals/:approvalId`.

### 4.7 Plan Export (Autonomous Run -> Deterministic Playwright Plan)
- **`packages/executor/src/autonomous/planExport.ts`** & **`apps/api/src/modules/runs/runs.service.ts` (`exportPlan`)**:
  - Filters `Run.recordedSteps` to `verdict === 'met'` steps (dropping `finish`, `standardChecks`, `hover`, `scroll`, `upload`, and optionally `mutating` steps based on `ExportPlanOptions.includeMutating`, capped at 29 steps after an initial `goto startPath`).
  - Converts each recorded action + `RecordedLocator` into a deterministic `PlaywrightPlan`, runs `lintPlaywrightPlan`, and executes non-destructive `verifyAndHealPlan` (`packages/executor/src/verifyPlan.ts`) against the live target site.
  - Saves a new Planned `Task` (tags: `['exported', 'autonomous-run']`) + `TestPlan` (`status: 'in_review'`).

---

## 5. Complete File-by-File Guide

### 5.1 `packages/shared`
- **`packages/shared/src/agent.ts`**
  - *Purpose*: Central Zod schema and TypeScript type contract shared between frontend, backend, AI package, and Playwright executor.
  - *How it works*: Defines `RunMode` (`planned | autonomous`), `AgentId` (`/^e\d{1,5}$/`), `AgentAction` (12 union variants), `AgentExpect` (9 assertion kinds), `ChecklistItem`, `TestScope`, `AgentDecision`, `AgentDecisionWire` (openAI/Gemini/Ollama structured wire compatibility), `Finding`, `AutonomousBudget` (`maxSteps=60`, `maxStepsPerItem=8`, `maxWallMs=600_000`), `SafetyConfig`, `ModelRoutingConfig`, `AutonomousConfig`, `RecordedLocator`, `RecordedStep`, `ApprovalPrompt`, `ExportPlanOptions`, and `TerminationReason` (11 states).
- **`packages/shared/src/index.ts`**
  - *Purpose*: Package root barrel exporting deterministic `PlaywrightPlan`, `PlaywrightStep`, `Expect`, `Target`, `secretKey`, `serializeStep`/`deserializeStep`, plus re-exporting everything from `./agent`.

### 5.2 `packages/ai`
- **`packages/ai/src/index.ts`**
  - *Purpose*: LLM provider abstraction (`LLMProvider`), provider clients (`OllamaProvider`, `GeminiProvider`), model routing (`resolveModel`), retry/rate-limit handling, and structured JSON output repair.
  - *How it works*: Converts Zod schemas to JSON Schema via `zod-to-json-schema`, runs structured generation for both Planned generation (`compilePlaywrightPlan`) and Autonomous calls (`generateStructured`), and handles error normalization (`GenerationError`).
- **`packages/ai/src/agent/index.ts`**
  - *Purpose*: Barrel file exporting `SCOPE_SYSTEM_PROMPT`, `DECIDE_SYSTEM_PROMPT`, `RunMemory`, `FrontierCache`, `draftTestScope`, and `decideStep`.
- **`packages/ai/src/agent/prompts.ts`**
  - *Purpose*: Holds system prompts (`SCOPE_SYSTEM_PROMPT` and `DECIDE_SYSTEM_PROMPT`) governing checklist generation and autonomous browser decision rules.
- **`packages/ai/src/agent/scope.ts`**
  - *Purpose*: Converts the user goal, start path, and initial live DOM `Observation` into a structured `TestScope` checklist before execution starts.
- **`packages/ai/src/agent/decide.ts`**
  - *Purpose*: Formats current run context, checklist, recent steps, findings, hints, cache suggestions, and current observation (plus optional vision JPEG) and asks the LLM for the next `AgentDecision`.
- **`packages/ai/src/agent/memory.ts`**
  - *Purpose*: Implements `RunMemory` to prevent infinite loops (`alreadyTried` / `triedActionKeys`), track visited page states (`visitedFingerprints`), enforce validation evidence gates (`applyItemUpdates`), maintain sliding recent-step context, and trigger stall escalation (`checkStall`).
- **`packages/ai/src/agent/cache.ts`**
  - *Purpose*: Implements `FrontierCache` keyed by page `fingerprint` to track untried interactive UI elements and feed unexplored candidates back to `decideStep`.

### 5.3 `packages/executor`
- **`packages/executor/src/autonomousRunner.ts`**
  - *Purpose*: Core autonomous orchestrator exposing `observeForScope()` and `runAutonomous()`.
  - *How it works*: Manages browser lifecycle, video recording, live frames, auto-login (`maybeAutoLogin`), step budget enforcement, loop control (`observe -> detectors -> decideStep -> policy -> act -> verify -> memory`), click-lock invalidation after form edits, `finish` safety gates, and failure screenshots.
- **`packages/executor/src/autonomous/observe.ts`**
  - *Purpose*: DOM scraper, element indexer (`data-agent-id`), shadow-DOM/iframe crawler, modal-dialog scoping, label extractor, password masker, SHA1 `fingerprint` hasher, text serializer (`serializeObservation`), and `on_demand` vision JPEG capturer (`wantsVision`, `captureMaskedVisionJpeg`).
- **`packages/executor/src/autonomous/act.ts`**
  - *Purpose*: Playwright action dispatcher (`act`) handling clicks, disabled checks, label fallbacks, `fill` (Vault secret resolution + keyboard/change event dispatch), `select` (native + Select2 fallback), `check`, dynamic image/PDF `upload`, `hover`, `press`, `scroll`, `navigate`, `goBack`, `standardChecks`, robust locator capture (`captureRobustLocator`), and smart post-submit loader waiting (`waitForPostSubmitSettled`).
- **`packages/executor/src/autonomous/verify.ts`**
  - *Purpose*: Post-action assertion verifier (`verifyExpectation`) matching 9 `AgentExpect` types, validating form/submission settling and UI errors/confirmations, and writing clear human-readable step verdicts.
- **`packages/executor/src/autonomous/policy.ts`**
  - *Purpose*: Runtime safety guard (`ActionPolicy`) enforcing same-origin/path scoping, `value` vs `valueRef` mutual exclusivity, and destructive-action gating/approval prompts.
- **`packages/executor/src/autonomous/budget.ts`**
  - *Purpose*: Stateful step/wall-time/token tracker (`Budget`) exposing `consumeTokens()`, `tickStep()`, `exhausted()`, and `snapshot()`.
- **`packages/executor/src/autonomous/detectors.ts`**
  - *Purpose*: Passive anomaly detector (`runDetectors`) translating telemetry and DOM flaws (console errors, failed API responses, broken images, non-semantic clickables, unlabeled controls) into structured `Finding` items.
- **`packages/executor/src/autonomous/telemetry.ts`**
  - *Purpose*: Playwright listener (`attachTelemetry`) capturing and draining browser console errors, uncaught page errors, failed/4xx/5xx HTTP responses, request failures, and auto-dismissed JS alert/confirm dialogs.
- **`packages/executor/src/autonomous/planExport.ts`**
  - *Purpose*: Converts verified `RecordedStep[]` from an autonomous run into a deterministic, linted, and live-verified `PlaywrightPlan` (`exportRunToPlaywrightPlan`).
- **`packages/executor/src/standardsRunner.ts`**
  - *Purpose*: Automated form & authentication test suite (`runFormStandardChecks`) running empty/required, password masking, case sensitivity, min/max length, email/contact format, whitespace-only, accessibility, and invalid-credential checks using visible-only locators and bounded timeouts.
- **`packages/executor/src/index.ts`**
  - *Purpose*: Core executor shared primitives: `SecretVault`, `installGuard` (network host/method policy), `resolveTargetUrl`, locator ladder + DOM healing (`locate`, `healFromDom`), Planned runner (`runPlan`), and module re-exports.
- **`packages/executor/src/inspect.ts`**
  - *Purpose*: Live page inspector (`inspectPage`, `inspectLivePage`, `inspectAuthenticatedSite`) and login helper (`submitLoginForm`) used both for initial inspection and autonomous auto-auth (`maybeAutoLogin`).
- **`packages/executor/src/verifyPlan.ts`**
  - *Purpose*: Non-destructive pre-save verification & auto-healing engine (`verifyAndHealPlan`) invoked during `exportRunToPlaywrightPlan`.
- **`packages/executor/src/safeTarget.ts`**
  - *Purpose*: SSRF protection (`assertSafeTarget`) preventing scans against private or loopback network addresses unless explicitly allowed.

### 5.4 `packages/db`
- **`packages/db/prisma/schema.prisma`**
  - *Purpose*: Database schema storing autonomous state across:
    - `Task`: `mode` (`planned | autonomous`), `autonomousConfig` (JSON), `roleId`, `providerKind`, `model`.
    - `Run`: `mode`, `goal`, `testScope` (JSON), `budgetState` (JSON), `recordedSteps` (JSON), `terminationReason`, `status`, `executor`, `durationMs`.
    - `RunFinding`: `runId`, `stepId`, `category`, `severity`, `title`, `detail`, `evidence`.
    - `StepLog`: `runId`, `caseId`, `stepId`, `status`, `durationMs`, `checkPerformed`, `requestSummary` (JSON), `responseSummary` (JSON), `errorCategory`, `errorMessage`.
    - `Report`: `runId`, `summary` (JSON including `videoUrl`, item/step counts), `passRate`, `shareToken`.

### 5.5 `apps/api`
- **`apps/api/src/queues/producers.ts`**
  - *Purpose*: In-process queue engine (`planQueue`, `runQueue`) and primary autonomous execution coordinator (`processExecuteRun`, `executeAutonomousRun`, `buildWebsiteExecutionContext`).
  - *How it works*: Builds vault/policy/session context, executes `observeForScope` + `draftTestScope`, invokes `runAutonomous`, persists `Run.testScope`, `Run.budgetState`, `RunFinding`, `StepLog`, `Report`, handles `pendingApprovals` Promise synchronization, and pushes real-time events via `emitRunEvent`.
- **`apps/api/src/modules/runs/runs.routes.ts` & `runs.service.ts`**
  - *Purpose*: HTTP API endpoints & business logic for runs:
    - `GET /runs`, `GET /runs/:id`, `GET /runs/:id/steps`
    - `POST /tasks/:id/autonomous-runs` (`triggerAutonomousRun`)
    - `POST /runs/:id/rerun`, `POST /runs/:id/cancel` (`markRunCancelled`)
    - `POST /runs/:id/approvals/:approvalId` (`respondToApproval` -> `resolveRunApproval`)
    - `POST /runs/:id/export-plan` (`exportPlan`)
- **`apps/api/src/modules/tasks/tasks.service.ts`**
  - *Purpose*: Task CRUD + AI goal autocomplete (`suggestGoal` with 5-minute LRU-like map cache and graceful template fallback).
- **`apps/api/src/realtime/eventBridge.ts` & `socket.ts`**
  - *Purpose*: Connects internal `EventEmitter` (`emitRunEvent`) to Socket.io JWT-authenticated client rooms (`join:run` -> `run:${runId}`).
- **`apps/api/src/utils/sessionVault.ts`**
  - *Purpose*: Encrypts and caches Playwright `storageState` cookies/origins per `(websiteId, roleSlug)` under `/tmp/sentinel-sessions`.
- **`apps/api/src/utils/formatStepVerification.ts`**
  - *Purpose*: Enriches step logs with human-readable verification summaries and distinguishes target website bugs from configuration/tool errors (`classifyFailureSource`).
- **`apps/api/src/app.ts` & `server.ts`**
  - *Purpose*: Express setup (serving screenshot PNGs at `/api/v1/screenshots/...` and `.webm` videos at `/api/v1/videos/...` with CORS/CORP headers) + HTTP + Socket.io startup + `recoverStaleWork()` cleanup on server restart.

### 5.6 `apps/worker`
- **`apps/worker/src/index.ts`**
  - *Purpose*: Standalone BullMQ/Redis worker entry point processing legacy/Redis queues (`plans`, `runs`, `reports`) for static Playwright plans (`runPlan`) and report rollups. *(Note: Live autonomous runs execute through `runQueue` in `apps/api/src/queues/producers.ts`.)*

### 5.7 `apps/web`
- **`apps/web/src/lib/socket.ts`**
  - *Purpose*: React hook `useRunSocket(runId)` subscribing to real-time run events (`run.started`, `step.finished`, `run.frame`, `run.scope`, `run.checklist`, `run.budget`, `run.finding`, `run.approval_required`, `run.approval_resolved`, `run.finished`, `run.cancelled`) with 2s HTTP fallback polling.
- **`apps/web/src/lib/apiClient.ts`**
  - *Purpose*: Typed REST wrapper exposing `suggestTaskGoal`, `triggerAutonomousRun`, `respondToApproval`, `cancelRun`, `exportRunPlan`, etc.
- **`apps/web/src/components/forms/CreateTaskDrawer.tsx`**
  - *Purpose*: Slide-over form defaulting to `autonomous` mode with website selector, `startPath`, optional `recordVideo` toggle, and live AI goal suggestion bar.
- **`apps/web/src/app/(app)/tasks/[id]/page.tsx`**
  - *Purpose*: Task detail view displaying autonomous config and the **Run Autonomous Test** trigger (`handleRunAutonomous`).
- **`apps/web/src/app/(app)/runs/[id]/page.tsx`**
  - *Purpose*: Live Mission Control view showing target website name, live browser screencast (`run.frame`), budget bar (`stepsUsed / maxSteps`), human-in-the-loop approval banner, checklist progress, grouped bug cards (`Bugs to fix`), validation coverage, minor suggestions, step timeline, screenshots, and video tab.
- **`apps/web/src/app/(app)/reports/[id]/page.tsx`**
  - *Purpose*: Post-run report dashboard displaying checklist completion breakdown, actionable bugs, collapsible `MinorSuggestionsCard`, collapsible `ValidationCoverageCard`, `.webm` video playback/download, termination reason summary, and the **Export as Test Plan** modal.
- **`apps/web/src/components/domain/ValidationCoverageCard.tsx`**
  - *Purpose*: Groups automated `standardChecks` results (`Validation Standards`) cleanly by Page -> Form -> Field & Rule Status.
- **`apps/web/src/components/domain/MinorSuggestionsCard.tsx`**
  - *Purpose*: Groups low-severity `info` accessibility/semantic suggestions (e.g., non-semantic clickable `<div>`/`<span>` controls, unlabeled inputs) by page in a collapsed panel.
- **`apps/web/src/components/dashboard/RunningInBackgroundCard.tsx`**
  - *Purpose*: Dashboard KPI card (`RunningNowKpiCard`), active run list (`RunningInBackgroundCard`), and top active-run strip (`ActiveRunStrip`) with **Inspect Live** and **Stop** actions.

---

## 6. Configuration Defaults & Data Schemas

| Setting | Source / Location | Default Value | Notes |
|---|---|---|---|
| **Budget: Max Steps** | `AutonomousBudget` (`shared/agent.ts`) / `CreateTaskDrawer.tsx` | Schema: `60` / UI Task Default: `45` | Hard ceiling (`1..200`). Shown in live UI as `Agent steps X / 45` (or configured limit). |
| **Budget: Max Steps per Item** | `AutonomousBudget` (`shared/agent.ts`) / `RunMemory` | `8` (`min 20` for `forms`) | Prevents spending entire run on a single checklist item. |
| **Budget: Max Wall Time** | `AutonomousBudget` (`shared/agent.ts`) | `600_000` ms (10 min) | Configurable (`30_000..1_800_000` ms). |
| **Safety Mode** | `SafetyConfig` (`shared/agent.ts`) | `allowDestructive: false`, `destructiveMode: 'ask_approval'` | Requires explicit user approval before destructive clicks unless bypassed. |
| **Vision Mode** | `AutonomousConfig` (`shared/agent.ts` & `producers.ts`) | `'on_demand'` | Only captures vision JPEG on icons/charts/occlusions/`unclear` verdicts unless overridden (`'off'` / `'always'`). |
| **Video Recording** | `producers.ts` / `CreateTaskDrawer.tsx` | `false` | Opt-in per task/run via `recordVideo: true`; reduces I/O overhead on routine runs. |
| **Step Timeout** | `env.STEP_TIMEOUT_MS` / `standardsRunner.ts` | Standard run step / `1500` ms fill / `1000` ms blur in standards checks | Keeps form standard probes fast and responsive. |
