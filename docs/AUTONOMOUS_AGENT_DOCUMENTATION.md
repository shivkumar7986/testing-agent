# Autonomous Web-Testing Agent — Complete Architecture & File Documentation

This document explains **how the Autonomous Agent works end-to-end**, **every file's responsibility ("kaunsi file kis kaam ki hai aur kaise work karti hai")**, schemas, safety controls, real-time streaming, and reporting across the `web-testing-agent` monorepo.

---

## Table of Contents
1. [High-Level Overview](#1-high-level-overview)
2. [System Architecture & Execution Diagrams](#2-system-architecture--execution-diagrams)
3. [End-to-End Execution Lifecycle](#3-end-to-end-execution-lifecycle)
4. [Detailed Subsystems](#4-detailed-subsystems)
   - 4.1 [AI Scope & Step Decision Engine](#41-ai-scope--step-decision-engine)
   - 4.2 [DOM Observation, Element Indexing & Vision](#42-dom-observation-element-indexing--vision)
   - 4.3 [Action Execution & Automated Form Standards](#43-action-execution--automated-form-standards)
   - 4.4 [Expectation Verifier, Telemetry & Live Streaming](#44-expectation-verifier-telemetry--live-streaming)
   - 4.5 [Memory, Frontier Cache & Stall Recovery](#45-memory-frontier-cache--stall-recovery)
   - 4.6 [Safety Policy, SSRF Guard, Secret Vault & Approvals](#46-safety-policy-ssrf-guard-secret-vault--approvals)
   - 4.7 [Report Persistence & Recovery](#47-report-persistence--recovery)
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

## 1. High-Level Overview

The application code now supports one execution workflow: **Autonomous Agent**. A task supplies a natural-language goal, and the agent observes the live site, builds a run-specific `TestScope`, then executes an **Observe -> Think -> Act -> Verify** loop. Runs produce step logs, findings, a report, optional video, and a real-time screencast.

The Prisma schema, migrations, and existing database records were intentionally left unchanged. Legacy `Task.mode`, `Run.mode`, and plan relations therefore remain in the database for now, but new tasks/runs are autonomous and no Planned-mode creation, approval, execution, or export workflow is exposed by the application.

---

## 2. System Architecture & Execution Diagrams

### 2.1 Component Architecture

```mermaid
flowchart LR
  UI["apps/web (Next.js UI)"] -->|REST /api/v1 + Socket.IO /socket.io| PROXY["Next.js rewrites (next.config.js)"]
  PROXY -->|HTTP proxy to INTERNAL_API_URL| API["apps/api (Express Routes & Services)"]
  API -->|isAllowedWebOrigin (HTTP + Socket.IO CORS)| CORS["apps/api/src/config/cors.ts"]
  API --> RT["apps/api/src/realtime (eventBridge + socket)"]
  RT -->|Socket.IO run events| PROXY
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
  Runner->>Browser: Navigate to run URL and capture initial JPEG
  Runner->>API: onFrame(initial screenshot) -> run.frame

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

### 2.3 Live Screencast & Late-Join Hydration

```mermaid
sequenceDiagram
  participant Runner as autonomousRunner.ts
  participant Session as launchSession() / Chromium
  participant Bridge as eventBridge.ts
  participant Socket as socket.ts
  participant Web as useRunSocket()
  participant Runs as runs.service.ts

  Runner->>Session: Navigate to start URL
  Runner->>Session: Capture immediate JPEG before first DOM observation
  Runner->>Bridge: emit run.frame { image }
  Bridge->>Bridge: Cache latest image by runId
  Session-->>Bridge: CDP Page.screencastFrame events
  Session->>Session: Every 1.4s, screenshot if no frame for 1.2s
  Session->>Bridge: onFrame(...) for CDP or fallback image
  Web->>Runs: GET /runs/:id (initial load / 2s polling)
  Runs-->>Web: latestFrame while run is queued or running
  Web->>Socket: Connect and emit join:run(runId)
  Socket->>Bridge: getLatestRunFrame(runId)
  Bridge-->>Socket: Latest cached image, if present
  Socket-->>Web: run.frame { image }
  Bridge->>Bridge: Delete cache on run.finished or run.cancelled
```

### 2.4 Browser API, Proxy & CORS Flow

In the browser, `getApiBaseUrl()` returns the relative `/api/v1` path, which `next.config.js` rewrites to `INTERNAL_API_URL` (default `http://127.0.0.1:4000`). Socket.IO connects directly to the API host on port `NEXT_PUBLIC_WS_PORT` (default `4000`) to avoid routing long-polling and WebSocket upgrade traffic through the Next.js rewrite proxy. Set `NEXT_PUBLIC_WS_URL` to the externally reachable API origin when it does not share the web host or needs a different scheme/port. These public variables must be present when building the web app.

The Express middleware and Socket.IO server both call `isAllowedWebOrigin()`. It accepts requests without an `Origin`, the configured `WEB_ORIGIN`, and HTTP(S) origins using the configured web origin's effective port (including default ports). The helper matches the port, not the hostname; malformed or other-port origins are rejected.

---

## 3. End-to-End Execution Lifecycle

1. **Task Configuration (`CreateTaskDrawer.tsx` & `tasks.service.ts`)**
   - Default task mode in `CreateTaskDrawer.tsx` is `'autonomous'`.
   - When typing a title/goal, `CreateTaskDrawer.tsx` debounces (900ms) calls to `apiClient.suggestTaskGoal` (`tasksService.suggestGoal`) which uses the active AI provider (12s timeout + fallback template) to suggest a concise QA goal.
   - Task saves `mode: 'autonomous'` and `autonomousConfig` (with `goal`, optional `startPath`, `vision: 'on_demand'`, `recordVideo: false` unless toggled on, and `budget: { maxSteps: 45 }`).

2. **Starting a Run (`runs.routes.ts` & `runs.service.ts`)**
   - Frontend (`tasks/[id]/page.tsx` -> `handleRunAutonomous`) sends `POST /api/v1/tasks/:id/autonomous-runs`.
   - `runsService.triggerAutonomousRun` creates a `Run` database record (`status: 'queued'`, `mode: 'autonomous'`, incremented `runNumber`), updates `Task.status = 'running'`, and adds `{ runId }` to `runQueue`.
   - Frontend navigates to `/runs/:id` where `useRunSocket` first fetches the run (including `latestFrame` when available). It opens a direct-to-API Socket.IO connection and joins `run:<runId>` only while the run is queued/running; completed runs do not leave a background polling connection open. On join, the socket immediately replays the backend's cached latest frame, so a reload or late-joining viewer need not wait for the next browser frame. Active runs use the Socket.IO polling-to-WebSocket upgrade plus a 2-second HTTP fallback. After five failed reconnect attempts, the socket stops retrying and HTTP polling continues; mock mode uses the mock socket.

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
   - Launches headless/headed Chromium with `installGuard` (network host & scheme guard), `attachTelemetry` (console, page errors, failed HTTP requests, auto-dismissed JS dialogs), optional `.webm` recording in `/tmp/sentinel-shots/<runId>/`, and a live frame emitter (`onFrame` -> `run.frame`). After navigating to the run URL, it emits an initial JPEG before the first DOM observation. `launchSession()` then streams CDP screencast frames and runs a 1.4-second screenshot fallback timer whenever no frame has been sent for 1.2 seconds.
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
  - Maps `agentId` back to `[data-agent-id="..."]` across `framePath` and captures a durable `RecordedLocator` (`testid` -> `role` -> `label` -> `css`) as execution evidence.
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

### 4.4 Expectation Verifier, Telemetry & Live Streaming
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
- **Live screencast pipeline**:
  - `runAutonomous()` emits an initial JPEG immediately after navigating to the start URL and before its first DOM observation, giving the run view an early frame.
  - `launchSession()` starts a Chrome DevTools Protocol (`Page.screencastFrame`) stream when `onFrame` is configured, throttles duplicate/very rapid frames, and acknowledges CDP frames. Every 1.4 seconds it checks whether a frame has been sent in the last 1.2 seconds; if not, it captures a Playwright screenshot as a fallback. The fallback covers idle pages and unavailable/stalled CDP streaming.
  - The API `eventBridge` stores the latest `run.frame` image in memory per active run. `join:run` immediately replays the cached frame, and `GET /runs/:id` includes `latestFrame` only while the run is queued/running. The browser hook hydrates from the HTTP response and continues 2-second polling as a fallback. The in-memory entry is removed when the run finishes or is cancelled.
- **Network & origin flow**:
  - Browser REST uses same-origin `/api/v1`, rewritten by Next.js to `INTERNAL_API_URL`. Socket.IO connects directly to the API origin to avoid Next.js proxy failures with long polling and WebSocket upgrades.
  - Express and Socket.IO share `isAllowedWebOrigin()` for origin validation; the helper compares the effective port against `WEB_ORIGIN` and allows HTTP(S) schemes.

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

### 4.7 Report Persistence & Recovery
- Autonomous completion persists the final run state and creates its `Report` with a unique `runId`.
- Report creation uses an upsert so a concurrent cancellation report cannot cause a second-report uniqueness failure. If cancellation has already written its report, the runner preserves it.
- `recoverStaleWork()` marks queued/running runs as errored if the API process restarts before they complete. The database schema is unchanged; legacy plan rows are retained and are only cleaned up when their owning task/site is deleted, to respect existing foreign-key constraints.

---

## 5. Complete File-by-File Guide

### 5.1 `packages/shared`
- **`packages/shared/src/agent.ts`**
  - *Purpose*: Central Zod schema and TypeScript type contract shared between frontend, backend, AI package, and Playwright executor.
  - *How it works*: Defines `AgentId` (`/^e\d{1,5}$/`), `AgentAction` (12 union variants), `AgentExpect` (9 assertion kinds), `ChecklistItem`, `TestScope`, `AgentDecision`, `AgentDecisionWire` (OpenAI/Gemini/Ollama structured wire compatibility), `Finding`, `AutonomousBudget` (`maxSteps=60`, `maxStepsPerItem=8`, `maxWallMs=600_000`), `SafetyConfig`, `ModelRoutingConfig`, `AutonomousConfig`, `RecordedLocator`, `RecordedStep`, `ApprovalPrompt`, and `TerminationReason` (11 states).
- **`packages/shared/src/index.ts`**
  - *Purpose*: Package root barrel exporting autonomous task, website, provider, and agent schemas plus `secretKey`.

### 5.2 `packages/ai`
- **`packages/ai/src/index.ts`**
  - *Purpose*: LLM provider abstraction (`LLMProvider`), provider clients (`OllamaProvider`, `GeminiProvider`), model routing (`resolveModel`), retry/rate-limit handling, and structured JSON output repair.
  - *How it works*: Converts Zod schemas to JSON Schema via `zod-to-json-schema`, runs structured generation for autonomous scope/step/summary calls, and handles provider retries and error normalization (`GenerationError`).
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
  - *How it works*: Manages browser lifecycle, video recording, an immediate initial screenshot frame after navigation, auto-login (`maybeAutoLogin`), step budget enforcement, loop control (`observe -> detectors -> decideStep -> policy -> act -> verify -> memory`), click-lock invalidation after form edits, `finish` safety gates, and failure screenshots.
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
- **`packages/executor/src/standardsRunner.ts`**
  - *Purpose*: Automated form & authentication test suite (`runFormStandardChecks`) running empty/required, password masking, case sensitivity, min/max length, email/contact format, whitespace-only, accessibility, and invalid-credential checks using visible-only locators and bounded timeouts.
- **`packages/executor/src/index.ts`**
  - *Purpose*: Shared executor primitives: `SecretVault`, `installGuard` (network host/method policy), `resolveTargetUrl`, and `launchSession()`. The session owns the optional dual-engine live screencast: CDP frames plus a 1.4-second screenshot fallback when the last frame is older than 1.2 seconds.
- **`packages/executor/src/inspect.ts`**
  - *Purpose*: Live page inspector (`inspectPage`, `inspectLivePage`, `inspectAuthenticatedSite`) and login helper (`submitLoginForm`) used both for initial inspection and autonomous auto-auth (`maybeAutoLogin`).
- **`packages/executor/src/safeTarget.ts`**
  - *Purpose*: SSRF protection (`assertSafeTarget`) preventing scans against private or loopback network addresses unless explicitly allowed.

### 5.4 `packages/db`
- **`packages/db/prisma/schema.prisma`**
  - *Purpose*: Database schema storing autonomous state across:
    - `Task`: legacy `mode` and plan relations remain in the unchanged schema; application-created tasks use autonomous execution and `autonomousConfig` (JSON), `roleId`, `providerKind`, `model`.
    - `Run`: `mode`, `goal`, `testScope` (JSON), `budgetState` (JSON), `recordedSteps` (JSON), `terminationReason`, `status`, `executor`, `durationMs`.
    - `RunFinding`: `runId`, `stepId`, `category`, `severity`, `title`, `detail`, `evidence`.
    - `StepLog`: `runId`, `caseId`, `stepId`, `status`, `durationMs`, `checkPerformed`, `requestSummary` (JSON), `responseSummary` (JSON), `errorCategory`, `errorMessage`.
    - `Report`: `runId`, `summary` (JSON including `videoUrl`, item/step counts), `passRate`, `shareToken`.

### 5.5 `apps/api`
- **`apps/api/src/queues/producers.ts`**
  - *Purpose*: In-process autonomous run queue and execution coordinator (`processExecuteRun`, `executeAutonomousRun`, `buildWebsiteExecutionContext`).
  - *How it works*: Builds vault/policy/session context, executes `observeForScope` + `draftTestScope`, invokes `runAutonomous`, persists `Run.testScope`, `Run.budgetState`, `RunFinding`, `StepLog`, `Report`, handles `pendingApprovals` Promise synchronization, and pushes real-time events via `emitRunEvent`.
- **`apps/api/src/modules/runs/runs.routes.ts` & `runs.service.ts`**
  - *Purpose*: HTTP API endpoints & business logic for runs:
    - `GET /runs`, `GET /runs/:id`, `GET /runs/:id/steps`
    - `POST /tasks/:id/autonomous-runs` (`triggerAutonomousRun`)
    - `POST /runs/:id/rerun`, `POST /runs/:id/cancel` (`markRunCancelled`)
    - `POST /runs/:id/approvals/:approvalId` (`respondToApproval` -> `resolveRunApproval`)
  - *Live frame hydration*: `getRunById` includes the in-memory `latestFrame` for queued/running runs, alongside run and report data, so initial page loads and fallback polling can recover the current screencast image.
- **`apps/api/src/modules/tasks/tasks.service.ts`**
  - *Purpose*: Task CRUD + AI goal autocomplete (`suggestGoal` with 5-minute LRU-like map cache and graceful template fallback).
- **`apps/api/src/config/cors.ts`**
  - *Purpose*: `isAllowedWebOrigin(origin)` validates browser origins by HTTP(S) scheme and the effective port from `WEB_ORIGIN` (without a hostname comparison); shared by Express and Socket.IO CORS.
- **`apps/api/src/realtime/eventBridge.ts`**
  - *Purpose*: Connects internal `EventEmitter` (`emitRunEvent`) to Socket.IO rooms and caches each run's most recent `run.frame` in memory (`getLatestRunFrame`). The cache is cleared on `run.finished` and `run.cancelled`.
- **`apps/api/src/realtime/socket.ts`**
  - *Purpose*: Configures JWT-authenticated Socket.IO connections and CORS; `join:run` joins `run:${runId}` and immediately emits the cached frame, when present.
- **`apps/api/src/utils/sessionVault.ts`**
  - *Purpose*: Encrypts and caches Playwright `storageState` cookies/origins per `(websiteId, roleSlug)` under `/tmp/sentinel-sessions`.
- **`apps/api/src/app.ts` & `server.ts`**
  - *Purpose*: Express setup using `isAllowedWebOrigin()` for CORS (and serving screenshot PNGs at `/api/v1/screenshots/...` and `.webm` videos at `/api/v1/videos/...` with CORS/CORP headers) + HTTP + Socket.IO startup + `recoverStaleWork()` cleanup on server restart.

### 5.6 `apps/worker`
- **`apps/worker/src/index.ts`**
  - *Purpose*: Retained no-op compatibility entry point. The legacy BullMQ Planned-mode workers were removed; autonomous runs execute through the API in-process queue.

### 5.7 `apps/web`
- **`apps/web/src/lib/socket.ts`**
  - *Purpose*: React hook `useRunSocket(runId)` loads run data and `latestFrame`, and connects only while a run is queued/running. It subscribes to real-time run events (`run.started`, `step.finished`, `run.frame`, `run.scope`, `run.checklist`, `run.budget`, `run.finding`, `run.approval_required`, `run.approval_resolved`, `run.finished`, `run.cancelled`), permits Socket.IO's polling-to-WebSocket upgrade, and polls every 2 seconds as a fallback. It stops reconnecting after five failures and closes realtime resources when the run finishes or is cancelled.
- **`apps/web/src/lib/apiBase.ts`**
  - *Purpose*: Provides browser-relative `/api/v1` and a direct API Socket.IO URL. `NEXT_PUBLIC_WS_URL` overrides the URL; otherwise the current hostname and protocol are used with `NEXT_PUBLIC_WS_PORT` (default `4000`).
- **`apps/web/next.config.js`**
  - *Purpose*: Rewrites browser REST requests at `/api/v1/:path*` to `INTERNAL_API_URL` (default `http://127.0.0.1:4000`). Socket.IO bypasses this rewrite and connects directly to the API.
- **`apps/web/src/lib/apiClient.ts`**
  - *Purpose*: Typed REST wrapper exposing autonomous task/run operations, approvals, cancellation, and reporting.
- **`apps/web/src/components/forms/CreateTaskDrawer.tsx`**
  - *Purpose*: Slide-over autonomous task form with website selector, `startPath`, optional `recordVideo` toggle, and live AI goal suggestion bar.
- **`apps/web/src/app/(app)/tasks/[id]/page.tsx`**
  - *Purpose*: Task detail view displaying the goal and autonomous run history, with a **Run Autonomous Test** trigger.
- **`apps/web/src/components/domain/RunExecutionView.tsx`**
  - *Purpose*: Shared execution/report dashboard for live screencast, approvals, checklist, bug cards, validation coverage, suggestions, timeline, screenshots, and video. The step waterfall labels actions from persisted `checkPerformed`/action summaries, expands to show agent intent, action, expected and observed result, and related findings; screenshots remain hidden until explicitly opened.
- **`apps/web/src/app/(app)/runs/[id]/page.tsx`**
  - *Purpose*: Live-run wrapper that uses `useRunSocket` for run/frame hydration and mounts `RunExecutionView` with `variant="run"`.
- **`apps/web/src/app/(app)/reports/[id]/page.tsx`**
  - *Purpose*: Report wrapper that loads the completed run and mounts `RunExecutionView` with `variant="report"`.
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
