# Generate Plan — Complete Architecture & Line-by-Line Code Guide

This document explains the **entire Generate Plan pipeline** end-to-end across every file in the monorepo, including exact line-by-line responsibilities.

---

## 1. End-to-End Architecture Flow

```text
[1] User clicks "Generate Plan" on /tasks/[id]
       │
       ▼
[2] apps/web/src/components/forms/GeneratePlanDrawer.tsx
       │  • User picks AI Engine (Ollama / Gemini), Model, Strategy, Feedback
       │  • Creates AbortController (for Cancel button)
       │  • Calls apiClient.generatePlan(taskId, feedback, { providerKind, model, signal })
       ▼
[3] apps/web/src/lib/apiClient.ts
       │  • Sends POST /api/v1/tasks/:taskId/plans/generate
       │  • Receives 202 { jobId, generationId }
       │  • Polls GET /api/v1/jobs/:jobId every 1.5s (up to 90 times)
       │  • If signal.aborted -> POST /api/v1/jobs/:jobId/cancel
       ▼
[4] apps/api/src/modules/plans/plans.routes.ts
       │  • requireAuth + planGenLimiter middleware
       │  • Calls plansService.enqueueGeneration(...)
       │  • Immediately returns HTTP 202 { jobId, generationId }
       ▼
[5] apps/api/src/modules/plans/plans.service.ts
       │  • Validates Task exists in MySQL
       │  • Creates AiGeneration row (status: 'queued')
       │  • Calls planQueue.add('generate_plan', { generationId, taskId, ... })
       ▼
[6] apps/api/src/queues/producers.ts
       │  • createInProcessQueue() schedules processGeneratePlan() via setImmediate()
       │  • Loads Task, Website, WebsiteConfig (roles, modules, rules), AiProvider
       │  • Calls inspectPage() to inspect live login page DOM
       │  • Calls compilePlaywrightPlan() with SiteContext + <inspected_dom>
       │  • Saves TestPlan + TestCase + TestStep rows in MySQL ($transaction)
       │  • Emits Socket.IO event job.progress { status: 'completed', planId }
       ▼
[7] packages/executor/src/inspect.ts
       │  • Opens loginUrl in headless Chromium (read-only, 8s timeout)
       │  • Extracts visible headings, inputs, buttons, and links
       ▼
[8] packages/ai/src/index.ts
       │  • buildPlaywrightMessages(): builds XML prompt (no raw passwords!)
       │  • compilePlaywrightPlan(): calls OllamaProvider or GeminiProvider
       │  • Validates output with PlaywrightPlanSchema (Zod) + lintPlaywrightPlan()
       │  • Retries up to 2 repairs (3 total attempts) if JSON/schema fails
       ▼
[9] Back in apiClient.ts → GeneratePlanDrawer.tsx
       │  • Polling sees job.state === 'completed' with planId
       │  • Fetches GET /api/v1/plans/:planId
       │  • Closes drawer, shows toast, navigates to /plans/[planId]
```

---

## 2. File-by-File Deep Dive

---    

### File 1: `apps/web/src/components/forms/GeneratePlanDrawer.tsx`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `23-28` | `GeneratePlanDrawerProps` | Props for optional controlled open state, `task`, `onClose`, and `onSuccess`. |
| `38-43` | `router`, `useUIStore()`, `abortRef` | Reads `formDrawer === 'generate-plan'` & `formDrawerData` from Zustand; creates `abortRef` (`AbortController`) to allow cancelling an active generation. |
| `45-53` | `handleClose()` | If `abortRef.current` exists (generation in flight), calls `abortRef.current.abort()`, clears `abortRef`, resets `loading = false`, shows `'Plan generation cancelled'` toast, and closes the drawer. |
| `55-68` | Form state hooks | Tracks `activeTask`, `strategy` (`comprehensive` / `smoke` / `regression`), `engine` (`ollama` / `gemini`), `model`, `feedback`, `loading`, and `compileStage`. |
| `70-83` | Progress stage timer `useEffect` | Advances `compileStage` (`0 → 1 → 2 → 3`) at `1.2s`, `4.0s`, `8.5s` while `loading === true` for UI feedback. |
| `89-99` | Task sync `useEffect` | Loads `activeTask` from `propTask`, `formDrawerData.task`, or fetches via `apiClient.getTaskById(taskId)`. |
| `101-143` | Provider defaults `useEffect` | Fetches `GET /providers` and `GET /providers/ollama/models` when drawer opens so default models and installed Ollama models populate the dropdowns. |
| `146-155` | `handleEngineChange()` | Updates `model` to the saved default for the selected engine (`gemini` vs `ollama`). |
| `158-164` | Escape key listener | Closes/cancels the drawer when `Escape` is pressed. |
| `168-211` | `handleSubmit(e)` | 1. Creates a new `AbortController` and stores it in `abortRef.current`.<br>2. Prepends `[Strategy: ...]` tag to `feedback` if `smoke` or `regression` is selected.<br>3. Calls `apiClient.generatePlan(activeTask.id, fullDirective, { providerKind, model, signal })`.<br>4. On success: shows success toast, closes drawer, calls `propOnSuccess`, and redirects to `/plans/${newPlan.id}`.<br>5. On `AbortError`: exits silently (already handled by `handleClose`). |

---

### File 2: `apps/web/src/lib/apiClient.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `93-109` | `POST /tasks/${taskId}/plans/generate` | Sends `{ feedback, providerKind, model }` with `opts.signal`. Receives `{ jobId, generationId }`. |
| `110-114` | Pre-sleep abort check | Before each poll iteration (max `90` iterations × `1.5s` = `135s`), checks `opts?.signal?.aborted`. If aborted, calls `POST /jobs/${res.jobId}/cancel` and throws `AbortError`. |
| `115-119` | Sleep + post-sleep abort check | Waits `1500ms`, then checks `opts?.signal?.aborted` again so cancelling during sleep stops immediately without waiting for the next HTTP poll. |
| `120-129` | `GET /jobs/${res.jobId}` | Polls job state:<br>• `completed` + `returnvalue.planId` → fetches full plan via `GET /plans/${planId}` and returns it.<br>• `failed` → throws `Error(job.error)`. |
| `131` | Timeout fallback | If 90 polls finish without completion, throws `'Plan generation timed out'`. |

---

### File 3: `apps/api/src/modules/plans/plans.routes.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `7-8` | `plansRouter.use(requireAuth)` | Requires valid JWT access token on all `/plans` routes. |
| `26-38` | `POST /tasks/:id/plans/generate` | Applies `planGenLimiter` rate-limit middleware, calls `plansService.enqueueGeneration(taskId, feedback, req.user!, { providerKind, model })`, and responds **`202 Accepted`** with `{ data: { jobId, generationId } }`. |
| `72-80` | `POST /plans/:id/regenerate` | Looks up existing plan by `:id`, then calls `plansService.enqueueGeneration(plan.taskId, feedback, req.user!)` to create the next version. |

---

### File 4: `apps/api/src/modules/plans/plans.service.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `32-40` | `enqueueGeneration()` setup | Fetches `task` from MySQL (`prisma.task.findUnique`). Throws `404` if missing. Resolves `providerKind` and `model` (request override → task default). |
| `42-49` | `prisma.aiGeneration.create()` | Inserts an `AiGeneration` audit row with `status: 'queued'` and `promptSnapshot: { prompt, feedback }`. |
| `51-60` | `planQueue.add('generate_plan', ...)` | Enqueues the background job with `{ generationId, taskId, feedback, providerKind, model, actorId }` and returns `{ jobId: job.id, generationId: generation.id }`. **Does not wait for AI or write `TestPlan` rows.** |

---

### File 5: `apps/api/src/queues/producers.ts`

#### A. In-Process Queue (`createInProcessQueue`, lines `342-378`)
| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `342-354` | `add(name, data)` | Generates `id = crypto.randomUUID()`, creates an `InMemoryJob` (`state: 'active'`), and saves it in the `jobs` Map. |
| `356-367` | `setImmediate(async () => ...)` | Runs `handler(id, data)` (`processGeneratePlan`) asynchronously on the next event loop tick so the HTTP `202` response returns immediately. Updates `job.returnvalue`, `job.progress = 100`, and `job.state = 'completed'` (or `'failed'` on error). |
| `369-375` | `getJob(id)` / `obliterate()` | Lets `/jobs/:id` inspect job state and allows cancelling/clearing queued jobs. |
| `379` | `export const planQueue = ...` | Binds `processGeneratePlan` as the worker handler for `planQueue`. |

#### B. Worker Handler (`processGeneratePlan`, lines `47-180`)
| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `51-56` | Load Task & Provider choice | Fetches `Task` + `Website` (`include: { website: true }`) by `taskId`. Determines `activeProviderKind` and `activeModel`. |
| `58-61` | Load `WebsiteConfig` | Fetches the task's `configVersion` along with `roles`, `modules`, and active `rules`. |
| `63-73` | Instantiate AI Provider | Loads `AiProvider` from MySQL. Decrypts `apiKeyEncrypted` for `GeminiProvider` (or falls back to `env.GEMINI_API_KEY`), or creates `OllamaProvider` with `baseUrl` and `defaultModel`. |
| `74-93` | Live DOM Inspection + `SiteContext` | Builds `loginFullUrl`, calls `inspectPage(loginFullUrl, 8000)` (non-fatal `.catch(() => null)`), normalizes `loginPath`, and constructs `SiteContext` (only safe metadata + `inspectedPage`, **never** raw passwords). |
| `96-105` | `compilePlaywrightPlan()` + Cancel check | Calls the AI compiler. Afterward checks `cancelledJobs.has(jobId)` — if cancelled while AI was running, deletes the flag and returns `{ cancelled: true }` without saving to DB. |
| `107-169` | `prisma.$transaction()` | Atomically writes the generated plan to MySQL:<br>1. Finds highest `version` for `taskId` → `nextVersion = latest.version + 1`.<br>2. Marks previous `draft` / `in_review` plans for this task as `superseded`.<br>3. Creates `TestPlan` (`status: 'in_review'`, `generatedBy: 'ai'`, `engine`, `model`, `tokensUsed`, `summary`).<br>4. Loops `result.plan.cases` and creates each `TestCase` + nested `TestStep` rows (`position`, `action`, `validationType` via `mapExpectType`, `target`, `expected`).<br>5. Updates `Task.status = 'plan_generated'`.<br>6. Updates `AiGeneration` (`status: 'succeeded'`, `planId`, tokens, `latencyMs`).<br>7. Creates a `Notification` (`type: 'plan.ready'`). |
| `171-179` | Emit event / Error handling | Emits `emitJobEvent(jobId, 'job.progress', { status: 'completed', planId: plan.id })`. On error, marks `AiGeneration.status = 'failed'` with `err.message`. |

---

### File 6: `packages/executor/src/inspect.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `1-30` | Types (`InspectedPage`, etc.) | Defines the structured DOM snapshot (`url`, `pathname`, `title`, `headings`, `inputs`, `buttons`, `links`). |
| `37-57` | `inspectPage(targetUrl, timeoutMs)` | Launches headless Chromium (`--no-sandbox`), opens `targetUrl` with `domcontentloaded`, and waits briefly (`2.5s` max) for `networkidle` so client-side apps finish rendering. |
| `58-127` | `page.evaluate()` DOM extraction | Inside the browser page:<br>• `visible(el)` filters out `display: none`, `visibility: hidden`, `opacity: 0`, and zero-sized elements.<br>• Extracts up to `12` headings (`h1, h2, h3, [role="heading"]`).<br>• Extracts up to `20` visible inputs (excluding `type="hidden"`), resolving `<label for="...">`, parent `<label>`, or `aria-label`.<br>• Extracts up to `15` buttons (`button`, `input[type="submit"]`, `[role="button"]`).<br>• Extracts up to `20` non-`javascript:` links. |
| `129-140` | Return & cleanup | Returns `{ url, pathname, title, headings, inputs, buttons, links }`, or `null` if unreachable, and always closes the browser in `finally`. |

---

### File 7: `packages/ai/src/index.ts`

| Lines | Code / Symbol | What it does |
| :--- | :--- | :--- |
| `15-34` | `SiteContext` interface | Defines the allow-listed website context (including optional `inspectedPage`) passed to the prompt builder. |
| `54-115` | `PW_SYSTEM_PROMPT` | Strict system prompt instructing the AI to output **one JSON object only** matching `PlaywrightPlanSchema`, using relative paths, `{{secret:<role>.username}}` / `{{secret:<role>.password}}` placeholders, `role`/`text` (not `label`) for buttons, `redirect` after login/submit clicks, and exact selectors/headings from `<inspected_dom>`. |
| `118-140` | `buildPlaywrightMessages()` | Builds `[system, user]` chat messages wrapping `goal`, `<website_config>`, optional `<inspected_dom>`, `<business_rules>`, and optional `<feedback>` in XML tags. |
| `143-163` | `lintPlaywrightPlan()` | Semantic validator that rejects disallowed external hosts, unmasked password values (must start with `{{secret:`), and `mutates: true` steps when `readOnly === true`. |
| `165-224` | `compilePlaywrightPlan()` | Runs up to `maxRepairs + 1` (**3 attempts**):<br>1. Calls `provider.chat(messages, modelOverride)`.<br>2. Parses JSON and validates with `PlaywrightPlanSchema.safeParse(...)` + `lintPlaywrightPlan()`.<br>3. If valid with 0 issues → returns `{ plan, raw, model, tokensIn, tokensOut, latencyMs }`.<br>4. If invalid → appends the assistant's bad output + exact Zod/lint errors as a repair prompt and retries. |
| `249-336` | `OllamaProvider` | Calls `POST ${baseUrl}/api/chat` (`format: 'json'`, `temperature: 0.2`, `120s` timeout), checks health via `GET /api/tags`, and lists installed models. |
| `338-431` | `GeminiProvider` | Calls `POST .../models/${model}:generateContent` (`responseMimeType: 'application/json'`, `temperature: 0.2`, `60s` timeout) using `x-goog-api-key`, checks health via `GET /v1beta/models`. |

