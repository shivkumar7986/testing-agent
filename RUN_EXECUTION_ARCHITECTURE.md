# Run Plan & Step Execution — Complete Architecture & Line-by-Line Code Guide

This document explains the **entire Run Plan & Playwright Step Execution pipeline** end-to-end across every file, including exact line-by-line responsibilities.

---

## 1. End-to-End Execution Flow

```text
[1] User clicks "Run Plan" on /plans/[id] (or "Re-run" on /runs/[id])
       │
       ▼
[2] apps/web/src/lib/apiClient.ts
       │  • triggerRun(planId) → POST /api/v1/plans/:id/runs
       │  • Receives 202 { id: runId, status: 'queued', ... }
       │  • Frontend navigates to /runs/[runId]
       ▼
[3] apps/api/src/modules/runs/runs.routes.ts
       │  • requireAuth middleware
       │  • Calls runsService.triggerRun(planId, idempotencyKey, user, 'manual')
       │  • Responds 202 Accepted with Run record
       ▼
[4] apps/api/src/modules/runs/runs.service.ts
       │  • Verifies plan exists and status === 'approved' (409 PLAN_NOT_APPROVED otherwise)
       │  • Creates Run row (status: 'queued', incremented runNumber) + sets Task.status = 'running'
       │  • Enqueues runQueue.add('execute_run', { runId }, { jobId: 'run-' + runId })
       ▼
[5] apps/api/src/queues/producers.ts → processExecuteRun()
       │  • Sets Run.status = 'running', emits Socket.IO 'run.started'
       │  • Validates baseUrl with assertSafeTarget()
       │  • Decrypts Website Credentials for task role into SecretVault
       │  • Builds Policy (allowedHosts, readOnly for production, allowedMutations)
       │  • Deserializes TestSteps via deserializeStep()
       │  • Calls runPlan(pwPlan, policy, vault, { runId, stepTimeoutMs, shotDir, shouldCancel, onStepFinished })
       ▼
[6] packages/executor/src/index.ts → runPlan()
       │  • Launches headless Chromium + installs network guard (installGuard)
       │  • Loops Cases → Steps:
       │      ├─ Checks shouldCancel() / caseFailed → skip()
       │      ├─ act(): executes 'goto' | 'fill' (vault.resolve) | 'click' (preferClickable)
       │      ├─ verify(): asserts 'route_check' | 'redirect' | 'heading' | 'content_rule'
       │      ├─ Captures password-masked screenshot (/tmp/sentinel-shots/<runId>/<stepId>.png)
       │      └─ On error: classifyError() → vault.scrub() → emits failed StepResult
       ▼
[7] Back in producers.ts (onStepFinished + finalization)
       │  • Persists each StepLog in MySQL + emits Socket.IO 'step.finished'
       │  • Saves RunCaseResult rows via createMany()
       │  • Updates Run (passed/failed), Task (completed/failed), creates Report & Notification
       │  • Emits Socket.IO 'run.finished'
       ▼
[8] apps/web/src/lib/socket.ts + StepLogDrawer.tsx + reports/[id]/page.tsx
       │  • useRunSocket(runId) receives live 'run.started', 'step.finished', 'run.finished'
       │  • StepLogDrawer & Reports render Screenshot Proof via GET /api/v1/screenshots/:runDir/:filename
```

---

## 2. File-by-File Deep Dive

---

### File 1: `apps/api/src/modules/runs/runs.routes.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `5-6` | `runsRouter.use(requireAuth)` | Requires valid JWT access token on all `/runs` routes. |
| `8-20` | `GET /runs` | Lists runs filtered by optional `taskId`, `websiteId`, or `status`. |
| `22-28` | `GET /runs/:id` | Returns full run details including `stepLogs`, `caseResults`, `task`, and `report`. |
| `39-47` | `POST /plans/:id/runs` | Reads optional `Idempotency-Key` header, calls `runsService.triggerRun(..., 'manual')`, and returns `202 Accepted`. |
| `49-57` | `POST /runs/:id/rerun` | Looks up previous run's `planId` and triggers a new run with `trigger = 'rerun'`. |
| `59-65` | `POST /runs/:id/cancel` | Calls `runsService.cancelRun(req.params.id)` to abort the active run. |
| `67-73` | `POST /step-logs/:id/notes` | Attaches a QA audit note to a specific `StepLog` (`201 Created`). |

---

### File 2: `apps/api/src/modules/runs/runs.service.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `76-85` | Idempotency check | If `idempotencyKey` matches an existing `Run`, returns it without creating a duplicate run. |
| `87-91` | Approval gate | Loads `TestPlan`; throws `404` if missing, or `409 PLAN_NOT_APPROVED` if `plan.status !== 'approved'`. |
| `93-114` | `prisma.$transaction()` | Computes `runNumber = lastRun.runNumber + 1`, creates `Run` (`status: 'queued'`), and sets `Task.status = 'running'`. |
| `116-117` | `runQueue.add(...)` | Enqueues `'execute_run'` with `{ runId: run.id }` and `jobId: 'run-' + run.id`, then returns `run` immediately. |
| `120-138` | `cancelRun(runId)` | Rejects with `409` if already finished; otherwise calls `markRunCancelled(runId)`, sets `Run.status = 'cancelled'`, updates `Task.status = 'failed'`, upserts a `{ stoppedByUser: true }` report, and emits Socket.IO `'run.cancelled'`. |
| `140-142` | `addQaNote()` | Saves a `QaNote` row linked to `stepLogId` and `userId`. |

---

### File 3: `apps/api/src/queues/producers.ts` (`processExecuteRun`)

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `482-498` | Load Run & start status | Loads `Run` with `task.website` and `plan.cases.steps`. Checks `signal.aborted`; if not aborted, sets `Run.status = 'running'`, `startedAt`, and emits `'run.started'`. |
| `500-523` | SSRF check & `SecretVault` | Calls `assertSafeTarget(baseUrl, { allowPrivate })`. Loads Website credentials matching `taskRole` (by `roleId` or `secretKey(role.name)`), decrypts them via `decryptSecret()`, and stores them in `SecretVault` under both `name` and `secretKey(name)`. |
| `525-541` | `Policy` & `pwPlan` | Builds `Policy` (`allowedHosts`, `readOnly = environment === 'production'`, `allowedMutations: [{ method: 'POST', path: loginPath }]`) and reconstructs `PlaywrightPlan` using `deserializeStep()`. |
| `543-574` | `runPlan(...)` & `onStepFinished` | Runs Playwright with `stepTimeoutMs: env.STEP_TIMEOUT_MS`, `shotDir`, `shouldCancel: () => signal.aborted`. As each step finishes, saves a `StepLog` (`status`, `durationMs`, `checkPerformed`, `responseSummary.screenshot`, `errorCategory`, `errorMessage`, `requestSummary.detail`) and emits Socket.IO `'step.finished'`. |
| `576-590` | Cancel handling | If `signal.aborted` after `runPlan`, updates `Run.status = 'cancelled'`, `finishedAt`, and emits `'run.finished'`. |
| `592-608` | `RunCaseResult` aggregation | Evaluates each case: `0` executed steps → `'skipped'`; any failed step → `'failed'`; all passed → `'passed'`. Marks `allRequiredPassed = false` if any non-optional case is not `'passed'`. Bulk-inserts via `prisma.runCaseResult.createMany()`. |
| `610-644` | Finalize Run, Task, Report | Computes `passRate`, updates `Run` (`passed`/`failed`, `durationMs`), `Task` (`completed`/`failed`), creates `Report` (with `shareToken`), creates `Notification` (`run.passed` / `run.failed`), and emits `'run.finished'`. |
| `645-659` | Error catch | On unexpected crash, logs error, sets `Run.status = 'error'`, `Task.status = 'failed'`, and emits `'run.finished'`. |

---

### File 4: `packages/executor/src/index.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `35-72` | `SecretVault` | Stores decrypted secrets in a private `#m` Map. `resolve()` replaces `{{secret:key}}` placeholders (throwing a detailed missing-key error if unresolved). `scrub()` replaces any secret values with `[secret]` before errors/logs are saved. |
| `77-99` | `installGuard()` | Intercepts every browser request (`context.route('**/*', ...)`):<br>• Blocks non-`http(s)` schemes.<br>• Normalizes `127.0.0.1` ↔ `localhost` (`normHost`).<br>• Allows read-only static CDN assets (`stylesheet`, `font`, `image`, `media`, `script`) on `GET`/`HEAD`/`OPTIONS`.<br>• Enforces `allowedHosts` for `document`/`xhr`/`fetch`.<br>• In `readOnly` (`production`) mode, blocks mutations except `allowedMutations` (normalizing `//` → `/`). |
| `102-112` | `pw(page, locator)` | Translates `strategy` (`role`, `label`, `text`, `testid`, `css`) into a Playwright `Locator`. |
| `121-151` | `locate(page, t, timeout, preferClickable)` | Iterates `primary` then `fallbacks` (`healed = i > 0`). When `preferClickable === true` (`click` steps) and `strategy === 'text'`, tries `button` and `link` roles before generic `getByText` (prevents clicking static labels/dividers). Also detects `ambiguous` multi-matches (`count > 1`) and throws a detailed error listing tried locators + current URL. |
| `154-160` | `withTimeout()` | Races step execution against `stepTimeout + 2000ms` so hung actions fail cleanly. |
| `165-232` | `classifyError()` | Classifies thrown errors into `policy_blocked`, `secret_missing`, `locator_not_found`, `timeout`, `assertion_failed`, `navigation_error`, or `unexpected_error`, returning a 1-line `message` + multi-line `detail` with fix suggestions. |
| `235-266` | `act()` | Executes the step's action:<br>• `none`: no-op.<br>• `goto`: navigates to `new URL(value, base)` (`domcontentloaded`).<br>• `fill`: locates target and fills `vault.resolve(value)`.<br>• `click`: locates target with `preferClickable = true` and clicks. |
| `269-364` | `verify()` | Executes the step's assertion:<br>• `route_check`: normalizes `//` → `/`, waits briefly (up to 5s) if a click triggered async navigation, then checks path and `docStatus()`.<br>• `redirect`: calls `page.waitForURL(...)` (normalizing `//` → `/`), throwing detailed diagnostics if it stays on the old page.<br>• `heading`: waits for visible heading (`getByRole('heading', { name })`), listing all visible headings if not found.<br>• `content_rule`: waits for `hidden` or `visible`, and for `text_contains` resolves secrets and checks `innerText` or `inputValue` (for `<input>` fields). |
| `367-498` | `runPlan()` | Launches headless Chromium (`1280×800`), attaches `installGuard` and main-frame `lastDocStatus` listener, iterates every case & step, skips remaining steps on cancel or prior failure in the same case, captures a password-masked screenshot (`input[type=password]`) on **every** passed and failed step into `/tmp/sentinel-shots/<runId>/<stepId>.png`, and returns `{ results, blocked, cancelled }`. |

---

### File 5: Screenshot Serving & Live UI

| File & Lines | Symbol | What it does |
| :--- | :--- | :--- |
| `apps/api/src/app.ts:21-60` | `GET /api/v1/screenshots/:runDir/:filename` | Validates path segments with `path.basename` + regex (prevents path traversal), sets `Cross-Origin-Resource-Policy: cross-origin`, and streams the PNG via `res.sendFile()`. |
| `apps/web/src/lib/socket.ts:13-105` | `useRunSocket(runId)` | Connects to Socket.IO with JWT `auth.token`, joins `run:${runId}`, appends `step.finished` logs live, and runs a 2s fallback poll while `queued`/`running`. |
| `apps/web/src/components/domain/StepLogDrawer.tsx:22-145` | `StepLogDrawer` | Displays **Check Performed**, **Screenshot Preview** (`<img>` + **Open full size**), **Response Summary**, **Failure Details**, collapsible diagnostic detail, and **QA Notes**. |
| `apps/web/src/app/(app)/reports/[id]/page.tsx:437-479` | `Per-Step Outcomes` | Renders each step's status, duration, error, and **Screenshot Proof** (`<img>` + **Open full size**) inside the Report page. |

