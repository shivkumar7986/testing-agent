# Autonomous Web Testing Platform — Core Features & Technical Architecture

> **Document Purpose:** Technical Architecture & Engineering Deep Dive  
> **Scope:** Explains how each core feature of our platform is built, the exact technologies used, and how the system works end-to-end under the hood.

---

## 1. Platform Technology Stack

Our platform is engineered as a **full-stack TypeScript monorepo** (`npm workspaces`) separating UI, API, AI intelligence, browser execution, shared schemas, and database persistence into clean, independently type-checked packages.

| Layer | Technologies Used | Role in Platform |
| :--- | :--- | :--- |
| **Frontend UI** | Next.js (App Router), React, TypeScript, Tailwind CSS, Lucide Icons, Zustand | Interactive dashboard, live run viewer, 4-tab execution inspector, shimmer loading states, and custom WebM video player. |
| **Backend API** | Node.js, Express, TypeScript, Zod, Helmet, CORS, Pino Logger | REST API (`/api/v1`), request validation, in-process execution queue, encrypted vault management, and media serving. |
| **Real-Time Layer** | Socket.IO (Server & Client) with JWT Auth | Streams live browser frames, checklist updates, step logs, findings, budget counters, and approval prompts in real time. |
| **Browser Automation** | Playwright (Headless Chromium) | Executes real user interactions across DOM, Shadow DOM, and iframes; captures per-step PNG screenshots and full WebM video. |
| **AI & LLM Engine** | Google Gemini API (Cloud + Vision) & Ollama (Local/Private LLMs) | Drafts test checklists, decides browser actions step-by-step, and writes plain-English executive run summaries. |
| **Database & ORM** | MySQL + Prisma ORM | Relational persistence for websites, encrypted credentials, tasks, runs, step logs, findings, reports, and AI provider configs. |
| **Security & Crypto** | AES-256-GCM (`node:crypto`), Argon2, JWT + SHA-256 Refresh Rotation | Encrypts target credentials & API keys at rest, scrubs secrets from AI prompts, and protects authentication & target URLs. |
| **Process Runtime** | PM2 (`ecosystem.config.js`) | Production process management (`testing-agent-web` on port `3071`, `testing-agent-api` on port `4000`) with auto-restart & log rotation. |

---

## 2. How Each Core Feature Is Built & Works

---

### Feature 1: Autonomous Execution Loop (Observe → Think → Policy → Act → Verify)

**Built With:** Playwright, TypeScript (`packages/executor/src/autonomousRunner.ts`), In-Process Job Queue (`apps/api/src/queues/producers.ts`)

1. **Single Browser Session Reuse:** When a run starts, `openSessionForScope` launches **one** Chromium session, navigates to the target URL (with `domcontentloaded` + `commit` fallback), performs auto-login if credentials exist, observes the live page, and hands the live session directly to `runAutonomous`—eliminating duplicate cold starts.
2. **Iterative Control Loop:** On every turn, the runner executes:
   - **Observe:** Extracts structured DOM elements, forms, dialogs, alerts, and network/console telemetry.
   - **Think:** Sends the compact observation + checklist + recent step memory to Gemini/Ollama to get a structured `AgentDecision`.
   - **Policy:** Validates every action against same-origin, path-prefix, and destructive-action safety rules.
   - **Act:** Runs the action(s) in Playwright and waits for DOM animations, network settling, or post-submit loaders.
   - **Verify:** Compares pre- and post-action states to confirm whether the expected outcome (`met`, `not_met`, `unclear`) occurred.
3. **Built-In Stability Guardrails:**
   - **Pre-Submit Validation Intercept:** Automatically intercepts a premature final Submit click once when a validation checklist item is still open, runs all standard form checks, restores pre-filled inputs, and lets the AI submit cleanly next turn.
   - **Route Oscillation Blocker:** Tracks `A → B` click transitions and stops infinite back-and-forth navigation loops.
   - **Mid-Form Reload Guardrail:** Blocks accidental clicks on self-reloading navigation links once form fields are filled.
   - **Confirmed Re-Upload Guard:** Prevents repeated image-upload loops once a profile/avatar upload is confirmed on the current route.
   - **Budget & Stall Protection:** Enforces `maxSteps`, `maxWallMs`, `maxTokens`, and `maxStepsPerItem` with graceful cancellation via `AbortSignal`.

---

### Feature 2: Smart DOM, Shadow DOM, Iframe & Visual Observation Engine

**Built With:** Playwright `page.evaluate`, Custom DOM Traversal (`packages/executor/src/autonomous/observe.ts`)

- **Deep Interactive Scanning:** Traverses the main document, **Shadow DOM** roots, and **same-origin iframes** to collect interactive controls (`button`, `input`, `select`, `textarea`, `a`, ARIA roles, pointer triggers, and custom `.btn` controls) and assigns deterministic IDs (`e1`, `e2`, ...).
- **Region Grouping:** Classifies every control into semantic zones (`[POPUP]`, `[MODAL]`, `[TABS]`, `[MAIN]`, `[SIDEBAR]`, `[HEADER]`, `[FOOTER]`) so the AI focuses on active modals or main form areas first.
- **Top-to-Bottom Visual Form Sorting:** Sorts priority form controls strictly by document visual coordinates (`top`, then `left` within a 14px row band) instead of viewport scroll position, ensuring forms are filled naturally from top to bottom.
- **Live Form Status (`FORM_STATUS`):** Computes `next_btn` (`[ENABLED]` / `[DISABLED]`), `missing_required`, and `empty_fields`; detects heading asterisks (e.g., `"Set Profile URL *"`), cascading dropdowns (`[awaiting_parent_selection]`), inline errors (`ERR="..."`), hidden `<input type="file">` triggers (`data-agent-file-ref`), and uploaded image/crop previews (`uploaded=true`).
- **Token-Efficient On-Demand Vision (Set-of-Marks):** Injects temporary red `[eN]` coordinate badges onto the page and captures a masked JPEG screenshot **only when needed** (first step, route change, newly opened dialog, `>= 4` newly revealed controls, `>= 3` unnamed icon controls, or after a failed/unclear step).

---

### Feature 3: Resilient Browser Action Engine

**Built With:** Playwright Locators (`packages/executor/src/autonomous/act.ts`)

- **12 Structured Actions:** Supports `click`, `fill`, `select`, `check`, `upload`, `hover`, `press`, `scroll`, `navigate`, `goBack`, `standardChecks`, and `finish`.
- **Contiguous Text Batching:** Executes up to 5–6 consecutive text/email/password/number/textarea fills in a single turn for speed, automatically pausing if a progressive input reveals new fields.
- **Cascading & Custom Dropdowns:** Supports both native `<select>` elements and custom UI dropdowns (Select2, Ant Design, Radix, MUI), waiting automatically for dependent dropdowns (e.g., Country → State → City) to populate.
- **Automated File Uploads & Crop Modals:** Generates valid in-memory PNG (`1000×1000`) or PDF test files on the fly; handles native file inputs, OS `filechooser` events, direct `data-agent-file-ref` links, sibling upload icons, and image-crop confirmation modals.
- **Async Submit & Loader Settling:** Detects spinners, modal loaders, and busy button states (`"Processing.."`, `"Submitting.."`, `"Please wait"`) and waits until async submissions settle before running verification.

---

### Feature 4: Automated 10-Rule Form Standard Validation Engine

**Built With:** Deterministic Playwright Validation Runner (`packages/executor/src/standardsRunner.ts`)

Instead of relying on the LLM to guess negative test cases, our platform runs a deterministic **10-rule QA validation suite** against any detected page or modal form:

| Rule ID | Validation Check | What It Automatically Tests |
| :--- | :--- | :--- |
| `STD-EMPTY` | Empty / Required Fields | Clears required fields, submits, and confirms blocking via HTML5 validity, `aria-invalid`, inline errors, or alert dialogs. |
| `STD-PWD-MASK` | Password Masking | Verifies password inputs use `type="password"` so characters stay masked. |
| `STD-CASE-POLICY` | Casing Policy | Tests uppercase/lowercase constraints where enforced. |
| `STD-MIN-MAX` | Min / Max Length | Tests below-min and above-max string lengths against field constraints. |
| `STD-EMAIL` | Email, Phone & URL Format | Submits malformed emails, phone numbers, and URLs to verify format rejection. |
| `STD-NUMBER-DATE` | Number & Date Bounds | Tests numeric `min`/`max` and date boundary constraints. |
| `STD-SPACES` | Whitespace-Only Rejection | Submits `"   "` in required inputs to catch missing `.trim()` validation. |
| `STD-FILE-TYPE` | File Type Restrictions | Uploads disallowed file types to verify `accept` extension enforcement. |
| `STD-SEMANTIC` | Accessibility & Labels | Confirms visible form controls expose clean accessible labels/placeholders. |
| `STD-WRONG-CREDS` | Invalid Credentials | On compact login forms, verifies invalid email/password combinations are rejected. |

**Non-Destructive Cleanup:** Before testing, the engine snapshots all pre-filled text values, dropdown indices, checkboxes, and uploaded files. After running all checks, it dismisses alert popups, restores the form's original state, and scrolls cleanly back to the top control.

---

### Feature 5: Dual AI Provider Engine, Structured Output & Run Memory

**Built With:** Google Gemini API, Ollama REST API, Zod (`packages/ai/src/index.ts`, `agent/*`)

- **Pluggable AI Backends:** Works with **Google Gemini** (cloud, vision-enabled) or **Ollama** (100% local/private LLMs) configurable live from Settings without code changes.
- **Strict Structured Output + Pre-Parse Clamping:** Every AI response is validated against strict Zod schemas (`TestScope`, `AgentDecision`, `RunOverviewSummary`). A pre-parse word-boundary clamping layer trims overly verbose fields before validation, and an automatic repair retry recovers from malformed JSON.
- **Modular Context-Aware Prompts:** Dynamically loads only relevant instructions per step (`Core` + `Modal` when overlays are open + `Form` or `List/Nav`), reducing token usage and improving accuracy.
- **Evidence-Enforced Run Memory (`RunMemory` & `FrontierCache`):** Tracks visited DOM fingerprints, tried actions, and passing/failing step IDs. Enforces strict QA honesty—preventing the AI from marking validation or final-submission items as `passed` without real verified evidence.

---

### Feature 6: Real-Time Live Streaming, Video Recording & Human Approvals

**Built With:** Socket.IO (`apps/api/src/realtime/*`), Playwright Video & Screenshots, Next.js (`RunExecutionView.tsx`)

- **Authenticated Live Rooms:** Clients join `run:<runId>` over JWT-authenticated Socket.IO connections. The server streams `run.frame` (live JPEG viewport frames), `run.scope`, `run.checklist`, `run.budget`, `step.finished`, `run.finding`, and `run.finished` in real time.
- **Human-in-the-Loop Safety (`ActionPolicy`):** When a destructive control (`delete`, `remove`, `archive`, `deactivate`, `logout`) is encountered in `ask_approval` mode (excluding benign resets like `Reset Filters`), the runner emits `run.approval_required`, pauses up to 60 seconds, and resumes or skips immediately upon user decision.
- **Visual Proof Capture:** Every executed step saves a PNG screenshot (`/api/v1/screenshots/:runDir/:file`) and the full browser session records a WebM video (`/api/v1/videos/:runDir/:file`), served with strict path-traversal protection.

---

### Feature 7: Automated Bug Detection, Verification & Plain-English AI Reporting

**Built With:** Verifier (`verify.ts`), Passive Detectors (`detectors.ts`), Telemetry (`telemetry.ts`), AI Summarizer (`summary.ts`)

- **Multi-Signal Verification:** Verifies 9 expectation types (`url_changes`, `dialog_opens`, `dialog_closes`, `text_appears`, `text_disappears`, `rows_change`, `state_toggles`, `validation_error`, `no_change`) alongside submission outcome checks.
- **Passive Defect Telemetry:** Continuously captures browser console errors, uncaught JS exceptions, HTTP 4xx/5xx API & asset failures, broken images, and accessibility issues—deduplicating redundant `Console error: Failed to load resource ... status of XXX` entries when an `HTTP XXX` finding already exists.
- **Executive AI Summarizer (`summarizeRun`):** Ranks bugs by category (`functional` > `form_validation` > `console_network`) and severity (`critical` > `major` > `minor`), and generates a plain-English report (**Headline, Summary, Why/Where/How it failed, What passed, Next Step**) with a deterministic fallback if the AI call times out.

---

### Feature 8: Security, Encrypted Credentials Vault & SSRF Protection

**Built With:** Node `crypto` (AES-256-GCM), Argon2, JWT, DNS/IP Guard (`safeTarget.ts`), `SecretVault`

- **Encryption at Rest:** Target website credentials and AI provider API keys are encrypted with **AES-256-GCM** (random 12-byte IV + authentication tag) before saving to MySQL.
- **Zero Secret Leakage to AI:** Credentials live in an in-memory `SecretVault` during execution. The AI only references symbolic keys (`secret:user.password`), and `SecretVault.scrub()` strips accidental secret values from page observations before sending prompts to LLMs.
- **SSRF Protection (`assertSafeTarget`):** Validates `http(s)` URLs and checks DNS-resolved IPs to block private/loopback networks (`10.x`, `127.x`, `169.254.x`, `172.16-31.x`, `192.168.x`, `::1`, `fc/fd`) unless explicitly marked `isInternal`.
- **Auth & API Hardening:** Argon2 password hashing, 5-attempt / 15-minute brute-force lockout, rotating SHA-256 hashed refresh tokens, Helmet headers, CORS origin allowlisting, and startup stale-run recovery (`recoverStaleWork`).
