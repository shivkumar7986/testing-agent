# `packages/` Developer Guide (Hinglish)

Ye guide **`packages/`** folder ke saare modules, subfolders, aur unke andar ki **27 `.ts` files** ka simple aur clear breakdown deti hai — taaki agar aapko koi cheez samajhni ho, debug karni ho, ya naya feature add karna ho, to turant pata chal jaaye ki kaunsi file kya karti hai.

---

## 1. Architecture Overview (Saare Packages Aapas Mein Kaise Judte Hain)

`packages/` ke andar 4 core workspace packages hain jo `apps/api` aur `apps/web` ko power dete hain:

1. **`packages/shared`**: Common Zod schemas, TypeScript types, aur helper contracts (sabhi packages aur apps isko import karte hain).
2. **`packages/db`**: MariaDB/MySQL ke liye Prisma client singleton aur database seed script.
3. **`packages/ai`**: LLM providers (`OllamaProvider`, `GeminiProvider`), retry/key-rotation logic, prompts, scope drafting, per-step decision making, run memory, aur post-run executive summary.
4. **`packages/executor`**: Playwright browser automation engine — DOM observation, action execution, form validation suite, auth/OTP controller, safety policy, budget, telemetry, detectors, aur post-step verifier.

### Ek Autonomous Test Run Kaise Chalta Hai (End-to-End Flow)

1. **`launchSession`** (`executor/src/index.ts`) browser launch karta hai, `installGuard` se network filter lagata hai, aur `DOM_HELPERS_INIT_SCRIPT` (`executor/src/autonomous/domHelpers.ts`) inject karta hai.
2. **`openSessionForScope`** (`executor/src/autonomousRunner.ts`) start URL kholta hai, optional auto-login try karta hai, aur **`observe`** (`executor/src/autonomous/observe.ts`) se pehla page snapshot leta hai.
3. **`draftTestScope`** (`ai/src/agent/scope.ts`) goal + observation dekh kar checklist (`TestScope`) banata hai.
4. **`runAutonomous`** (`executor/src/autonomousRunner.ts`) main **Observe -> Think -> Act -> Verify** loop chalata hai:
   - **`Budget`** (`executor/src/autonomous/budget.ts`) steps, wall-time, aur tokens check karta hai.
   - **`AuthController`** (`executor/src/autonomous/authController.ts`) login, registration, ya OTP screen detect karke user prompt ya vault secrets ready karta hai.
   - **`decideStep`** (`ai/src/agent/decide.ts`) + **`prompts.ts`** LLM se agla `AgentDecision` mangwata hai (with optional masked screenshot from `captureMaskedVisionJpeg`).
   - **`ActionPolicy`** (`executor/src/autonomous/policy.ts`) scope/origin aur destructive safety rules check karta hai.
   - **`act`** (`executor/src/autonomous/act.ts`) Playwright actions (`click`, `fill`, `select`, `upload`, `standardChecks`, etc.) execute karta hai.
   - **`verifyExpectation`** (`executor/src/autonomous/verify.ts`) + **`runDetectors`** (`executor/src/autonomous/detectors.ts`) check karte hain ki expectation poori hui ya koi bug/error aaya.
   - **`RunMemory`** (`ai/src/agent/memory.ts`) + **`FrontierCache`** (`ai/src/agent/cache.ts`) checklist status, tried actions, aur stall detection update karte hain.
5. Run khatam hone par **`summarizeRun`** (`ai/src/agent/summary.ts`) non-technical plain-English Overview summary generate karta hai.

---

## 2. Folder-by-Folder & File-by-File Breakdown

### 📦 `packages/shared/src/` (3 files)
**Folder ka kaam:** Pure monorepo ka single source of truth — Zod validation schemas aur TypeScript types yahin rehte hain taaki backend, AI, executor, aur frontend types hamesha sync rahein.

- **`packages/shared/src/index.ts`**
  - **Use Case:** Platform-level API schemas, enums, secret key normalizer, aur AI provider DTOs.
  - **Working:** `PlatformRoleSchema`, `EnvironmentSchema`, `ProviderKindSchema`, `PrioritySchema`, `LoginBodySchema`, `CreateWebsiteSchema`, `UpdateWebsiteSchema`, aur `CreateTaskSchema` define karta hai. `secretKey(roleName)` role name ko safe lowercase slug mein convert karta hai (jaise `"QA Lead"` -> `"qa-lead"`). Saath hi `./agent` aur `./overview` ko re-export karta hai.
  - **Main Exports:** `CreateTaskSchema`, `CreateWebsiteSchema`, `UpdateWebsiteSchema`, `secretKey`, `AiProviderSummary`, `GeminiUsageSummary`, `GeminiModelsResponse`.

- **`packages/shared/src/agent.ts`**
  - **Use Case:** Autonomous run ke saare schemas (actions, test scope, LLM decisions, findings, config, user prompts, aur termination reasons).
  - **Working:** Strict discriminated union `AgentAction` (aur Gemini JSON schema compatibility ke liye flat `AgentActionWire` / `AgentDecisionWire`), `TestScope` / `ChecklistItem`, `Finding`, `AutonomousConfig`, `RecordedStep`, `ApprovalPrompt`, `CredentialPrompt`, `OtpPrompt`, aur `TerminationReason` define karta hai.
  - **Main Exports:** `AgentAction`, `AgentExpect`, `ChecklistItem`, `TestScope`, `AgentDecision`, `AgentDecisionWire`, `Finding`, `AutonomousConfig`, `RecordedStep`, `ApprovalPrompt`, `CredentialPrompt`, `OtpPrompt`, `TerminationReason`.

- **`packages/shared/src/overview.ts`**
  - **Use Case:** Run complete hone ke baad UI ke Overview tab par dikhne wali summary ka schema.
  - **Working:** `RunOverviewVerdict` (`passed`, `failed`, `blocked`, `partial`, `cancelled`, `error`), `RunOverviewIssue` (`why`, `where`, `how`), aur `RunOverviewSummary` define karta hai.
  - **Main Exports:** `RunOverviewVerdict`, `RunOverviewIssue`, `RunOverviewSummary`.

---

### 🗄️ `packages/db/` (2 files)
**Folder ka kaam:** MariaDB/MySQL database connection aur initial starter data setup.

- **`packages/db/src/index.ts`**
  - **Use Case:** Pure backend mein use hone wala singleton Prisma database client.
  - **Working:** `createAdapter()` `DATABASE_URL` parse karke `PrismaMariaDb` connection pool (`connectionLimit: 10`) banata hai. `globalForPrisma` par `prisma` instance cache karta hai taaki dev hot-reload par extra connections na khulein, aur `@prisma/client` ke saare types re-export karta hai.
  - **Main Exports:** `prisma`, aur `@prisma/client` ke saare exports.

- **`packages/db/prisma/seed.ts`**
  - **Use Case:** Database ko default admin user, AI providers, aur sample websites/tasks ke saath idempotent tarike se seed karna.
  - **Working:** Root `.env` load karta hai, Argon2 se default admin password hash karke admin user aur `ollama`/`gemini` `aiProvider` rows upsert karta hai, phir `ensureWebsite()` har sample site (`Logistics Portal`, `Local SentinelQA App`, `SIT-CRM`) ke liye bina duplicate banaye website, version-1 `WebsiteConfig`, roles, modules, rules, aur draft tasks create karta hai.
  - **Main Functions:** `ensureWebsite`, `main`.

---

### 🧠 `packages/ai/src/` (1 root file + `agent/` folder)
**Folder ka kaam:** LLM providers se baat karna, structured JSON output validate/repair karna, aur autonomous QA agent ka brain (prompts, planning, decisions, memory, summary).

- **`packages/ai/src/index.ts`**
  - **Use Case:** Unified `LLMProvider` abstraction (`OllamaProvider` aur `GeminiProvider`), model routing, retries, aur Zod-validated structured JSON generation.
  - **Working:**
    - `resolveModel()` phase (`scope`, `step`, `summary`) ya `vision` ke hisaab se model pick karta hai.
    - `withRetry()` transient errors aur rate limits (`parseRateLimitDelayMs`) par abort-aware backoff retry karta hai.
    - `GeminiProvider` multiple API keys rotate karta hai, auth-failed keys disable karta hai, rate-limited keys par cooldown lagata hai, aur `onUsage` telemetry emit karta hai.
    - `runStructuredGeneration()` Zod schema ko JSON Schema banata hai (`simplifyForGeminiSchema` Gemini ke liye unsupported keywords hatata hai), `extractJson` + `clampStructuredOutput` se output clean karke `safeParse` karta hai, aur fail hone par 1 automatic JSON repair turn chalata hai.
  - **Main Exports:** `LLMProvider`, `OllamaProvider`, `GeminiProvider`, `GenerationError`, `resolveModel`, `extractJson`, plus `./agent` re-exports.

#### 🤖 `packages/ai/src/agent/` (7 files)
- **`packages/ai/src/agent/index.ts`**
  - **Use Case:** `packages/ai/src/agent/` ke saare agent modules ka barrel file.
  - **Working:** `prompts.ts`, `memory.ts`, `cache.ts`, `scope.ts`, `decide.ts`, aur `summary.ts` ke public symbols ko re-export karta hai.

- **`packages/ai/src/agent/prompts.ts`**
  - **Use Case:** Scope drafting aur per-step decision ke liye modular system prompts.
  - **Working:** `SCOPE_SYSTEM_PROMPT` checklist planning rules deta hai. `CORE_DECIDE_PROMPT` base QA rules aur action format batata hai. `buildDecideSystemPrompt({ hasOverlay, hasForm, pageType })` sirf zaroori modules (`FORM_MODULE_PROMPT`, `LIST_NAV_MODULE_PROMPT`, `MODAL_MODULE_PROMPT`) ko combine karta hai taaki tokens bachen aur instructions focused rahein.
  - **Main Exports:** `SCOPE_SYSTEM_PROMPT`, `CORE_DECIDE_PROMPT`, `MODAL_MODULE_PROMPT`, `FORM_MODULE_PROMPT`, `LIST_NAV_MODULE_PROMPT`, `buildDecideSystemPrompt`.

- **`packages/ai/src/agent/scope.ts`**
  - **Use Case:** Run start hone se pehle goal aur initial page observation se structured `TestScope` checklist banana.
  - **Working:** `draftTestScope()` observation aur `<form_validation_mode>` bhej kar `TestScope` generate karwata hai. `sanitizeStartPath()` aur observation check se hallucinated `startPath` ko rokta hai, aur agar `formValidation` `'off'` ho (ya `'auto'` mein goal validation/mutation na maangta ho) to extra `form_validation` items filter kar deta hai.
  - **Main Exports:** `DraftScopeInput`, `sanitizeStartPath`, `draftTestScope`.

- **`packages/ai/src/agent/decide.ts`**
  - **Use Case:** Har step par LLM se agla action plan (`AgentDecision`) mangwana.
  - **Working:** `decideStep()` checklist items, recent step history, budget remaining, recent findings, hints, notes, aur live observation ko XML tags mein pack karta hai, `buildDecideSystemPrompt()` se system prompt banata hai, aur `AgentDecision` / `AgentDecisionWire` schema (plus JPEG screenshot agar vision enabled ho) ke saath `provider.generateStructured` call karta hai.
  - **Main Exports:** `DecideContext`, `decideStep`.

- **`packages/ai/src/agent/memory.ts`**
  - **Use Case:** Run ki mutable state, checklist transitions, action locks, aur stall detection maintain karna.
  - **Working:**
    - `inferItemKind()` title/scenarios/risk se checklist item ki category (`auth`, `form_validation`, `form_submit`, `navigation`, `content`, `destructive`) nikalta hai.
    - `buildContainerSig()` page pathname + dialog/form ko ek signature mein jorta hai.
    - `RunMemory` har step par `record()` se zero-change actions track karta hai (2 failure par lock + clicks par 3-step TTL), `applyItemUpdates()` se bina evidence ke fake `'passed'` updates reject karta hai, `creditLoginStep()` / `recordFormSubmission()` / `recordValidationRun()` maintain karta hai, aur `checkStall()` se stuck runs detect karta hai.
  - **Main Exports:** `RunMemory`, `inferItemKind`, `buildContainerSig`, `StepSummary`, `AgentHint`, `SubmissionLedgerEntry`, `TransitionOptions`.

- **`packages/ai/src/agent/cache.ts`**
  - **Use Case:** Har page state par kaunse interactive elements abhi tak try nahi hue hain (`untried frontier`) track karna.
  - **Working:** `formatActionKey` aur `parseActionKey` `\u001f` (`ACTION_KEY_SEP`) delimiter se composite keys encode/decode karte hain. `FrontierCache.update()` enabled aur unoccluded elements ko `triedActionKeys` se filter karke untried elements cache karta hai.
  - **Main Exports:** `ACTION_KEY_SEP`, `FrontierCache`, `formatActionKey`, `parseActionKey`, `CachedFrontier`, `FrontierElement`, `FrontierObservation`.

- **`packages/ai/src/agent/summary.ts`**
  - **Use Case:** Run khatam hone ke baad plain-English `RunOverviewSummary` banana (with deterministic fallback).
  - **Working:** `buildFallbackRunOverview()` checklist statuses, failing steps, aur non-passive findings se bina LLM ke reliable summary banata hai. `summarizeRun()` pehle fallback banata hai, verdict ko lock karta hai (taaki passive init/console/a11y noise passing run ko fail na kare), 20s timeout ke saath AI summary mangwata hai, aur fail hone par fallback return karta hai.
  - **Main Exports:** `SUMMARY_SYSTEM_PROMPT`, `dedupeActionableFindings`, `buildFallbackRunOverview`, `summarizeRun`, `SummarizeRunInput`.

---

### ⚙️ `packages/executor/src/` (5 root files + `autonomous/` folder)
**Folder ka kaam:** Playwright browser chalana, security/network guards lagana, deterministic form validation suite run karna, aur main autonomous execution loop orchestrate karna.

- **`packages/executor/src/index.ts`**
  - **Use Case:** Playwright browser launcher, credential `SecretVault`, URL resolver, aur network guard.
  - **Working:**
    - `SecretVault` secrets store karta hai, `{{secret:...}}` resolve karta hai, aur `scrub()` se passwords/secrets ko `[secret]` se mask karta hai.
    - `resolveTargetUrl()` relative paths ko base URL (aur base path) ke saath resolve karta hai.
    - `installGuard()` non-HTTP schemes, unauthorized hosts, aur `readOnly` mode mein disallowed HTTP mutations block karta hai.
    - `launchSession()` Chromium context kholta hai, `DOM_HELPERS_INIT_SCRIPT` + password-masking CSS inject karta hai, optional CDP screencast frames stream karta hai, aur `close()` par authenticated non-login state hone par `storageState` save karke video path return karta hai.
  - **Main Exports:** `SecretVault`, `resolveTargetUrl`, `installGuard`, `launchSession`, `Policy`, `RunOptions`, plus `./standardsRunner`, `./autonomousRunner`, `observe`, `serializeObservation`, `submitLoginForm`, `assertSafeTarget`.

- **`packages/executor/src/autonomousRunner.ts`**
  - **Use Case:** Pura autonomous testing pipeline chalane wala main orchestrator.
  - **Working:**
    - `openSessionForScope()` scope drafting ke liye browser khol kar initial observation capture karta hai (jise `preparedSession` ke through reuse kiya ja sakta hai).
    - `runAutonomous()` policy, budget, memory, frontier, aur auth controller setup karta hai, same-origin popups/new tabs handle karta hai, aur main loop mein: cancel/budget/challenge/passive-auth check karta hai, `decideStep()` call karta hai, premature finish/login/reload/duplicate-upload/preview guardrails lagata hai, `act()` se actions chalata hai, `verifyExpectation()` + post-reg/duplicate-email recovery chalata hai, screenshots/findings/hooks emit karta hai, aur end mein session close karta hai.
  - **Main Exports:** `openSessionForScope`, `runAutonomous`, `AutonomousHooks`, `AutonomousRunOptions`, `AutonomousRunResult`, `AutonomousStepEvent`, `AutonomousThoughtEvent`, `AutonomousPointerEvent`.

- **`packages/executor/src/inspect.ts`**
  - **Use Case:** Standard single-step ya two-step (pehle email, phir password) login forms ko auto-fill aur submit karna.
  - **Working:** `submitLoginForm()` active form ya visible modal ko scope karta hai (header/nav/footer chrome ko chhod kar), username fill karta hai, zaroorat ho to Continue/Next click karke password step kholta hai, aur password fill karke submit click karta hai.
  - **Main Exports:** `submitLoginForm`.

- **`packages/executor/src/safeTarget.ts`**
  - **Use Case:** SSRF protection — private/loopback/internal IP targets ko block karna (jab tak `allowPrivate` true na ho).
  - **Working:** `assertSafeTarget()` URL format aur `http:`/`https:` scheme check karta hai, DNS lookup se IP resolve karta hai, aur `PRIVATE_IP_PATTERNS` (`10.*`, `127.*`, `169.254.*`, `172.16-31.*`, `192.168.*`, loopback/link-local IPv6) match hone par `UnsafeTargetError` throw karta hai.
  - **Main Exports:** `assertSafeTarget`, `UnsafeTargetError`.

- **`packages/executor/src/standardsRunner.ts`**
  - **Use Case:** Deterministic 10-rule automated form validation aur accessibility suite (`standardChecks`).
  - **Working:** `detectForm()` visible/modal form controls par `[data-std-id]` stamp karta hai. `runFormStandardChecks()` 30s deadline ke andar temporary Playwright route interceptor lagata hai (taaki negative tests live server par data mutate na karein) aur 10 rules test karta hai: `STD-EMPTY`, `STD-PWD-MASK`, `STD-CASE-POLICY`, `STD-MIN-MAX`, `STD-EMAIL`, `STD-NUMBER-DATE`, `STD-SPACES`, `STD-FILE-TYPE`, `STD-SEMANTIC`, aur `STD-WRONG-CREDS`. End mein original form values/files restore karta hai aur stuck loaders clear karta hai.
  - **Main Exports:** `runFormStandardChecks`, `readVisiblePageErrors`, `readVisiblePageError`, `StandardCheckResult`.

#### 🤖 `packages/executor/src/autonomous/` (9 files)
- **`packages/executor/src/autonomous/observe.ts`**
  - **Use Case:** Live page aur same-origin iframes ko scan karke AI-readable DOM observation aur masked SoM screenshot banana.
  - **Working:**
    - `observe()` CSS animations settle hone deta hai (`waitForAnimationsSettled`), main frame + child iframes scan karta hai, modals/floating popups/hidden file dropzones/OTP groups detect karta hai, controls par `[data-agent-id]` (`e1`, `e2`...) lagata hai, secrets scrub karta hai, aur `fingerprint` + `structuralFp` compute karta hai.
    - `serializeObservation()` regions (`[POPUP]`, `[MODAL]`, `[MAIN]`, `[SIDEBAR]`, `[HEADER]`, `[FOOTER]`), `FORM_STATUS`, `EMPTY_SECTIONS`, `TABLES`, aur `TRUNCATED` ko compact text mein format karta hai.
    - `captureMaskedVisionJpeg()` screen par red `[eN]` badges lagakar password-masked JPEG capture karta hai.
  - **Main Exports:** `observe`, `serializeObservation`, `wantsVision`, `captureMaskedVisionJpeg`, `waitForAnimationsSettled`, `isClickableObservedElement`, `EXPLICIT_MODAL_SELECTOR`, `FALLBACK_MODAL_SELECTOR`, `FORWARD_SUBMIT_BTN_RE`, `EDIT_PROFILE_BTN_RE`, `Observation`, `ObservedElement`.

- **`packages/executor/src/autonomous/domHelpers.ts`**
  - **Use Case:** Browser ke andar Shadow DOM pierce karne ke liye injected helper script.
  - **Working:** `DOM_HELPERS_INIT_SCRIPT` har context mein `window.__sentinelDom` register karta hai: `queryDeep` (shadow roots ke andar BFS query), `deepElementFromPoint` (nested shadow hit-test), aur `isEditableRoot` (top-level contenteditable check).
  - **Main Exports:** `DOM_HELPERS_INIT_SCRIPT`.

- **`packages/executor/src/autonomous/act.ts`**
  - **Use Case:** LLM ke `AgentAction` ko reliable Playwright browser interactions mein execute karna.
  - **Working:** `act()` (`executeAction` wrapper) handle resolve karta hai (`resolveHandle`), live pointer ripple dikhata hai (`emitPointerFeedback`), aur har action handle karta hai: `click` (dropdown hover, label fallback, loader wait, force retry, aur final-submit detection + `waitForPostSubmitSettled`), `upload` (in-memory demo PNG/PDF generate karke native input, `filechooser`, container fallback, ya Dropzone `DragEvent` se upload), `select` (4-tier matching via `matchOptionTiered` for native `<select>` and custom comboboxes + cascading wait), `fill` (OTP split boxes, contenteditable, readonly, date/number normalization, progressive reveal check), `check`, `hover`, `press`, `scroll`, `navigate`, `goBack`, aur modal-scoped `standardChecks` (`runScopedStandardChecks`).
  - **Main Exports:** `act`, `captureRobustLocator`, `ActResult`, `ActOptions`, `ActPointerPayload`.

- **`packages/executor/src/autonomous/verify.ts`**
  - **Use Case:** Action ke baad check karna ki `AgentExpect` poora hua ya website ne error/rejection dikhaya.
  - **Working:** `collectFeedback()` page se visible errors, successes, aur status toasts nikalta hai. `verifyExpectation()` passive `runDetectors()` chalata hai, `expect.kind` (`url_changes`, `dialog_opens`, `dialog_closes`, `text_appears`, `text_disappears`, `rows_change`, `state_toggles`, `validation_error`, `no_change`) verify karta hai, aur form submissions ke liye network `windowRequests`, stuck loaders, HTTP-200 rejection banners (`findHttp200SubmissionRejection`), "coming soon" notices (`findNewUnavailableNotice`), JSON `{ success: false }`, aur HTML5 native validity (`checkNativeBrowserValidation`) check karta hai.
  - **Main Exports:** `verifyExpectation`, `collectFeedback`, `PageFeedback`, `VerifyOutcome`, `VerifyContext`, `ACCOUNT_UNVERIFIED_RE`, `HTTP200_SUBMISSION_REJECTION_RE`, `FEATURE_UNAVAILABLE_RE`.

- **`packages/executor/src/autonomous/authController.ts`**
  - **Use Case:** Login, split-login, registration, credential capture, aur OTP/2FA flow ka complete controller.
  - **Working:** `isLoginPromptVisible`, `isRegistrationPromptVisible`, `isOtpPromptVisible`, aur `isChangePasswordFormVisible` current screen classify karte hain. `AuthController` startup par `runInitialAutoLogin` chalata hai, har step par `handlePassiveObservation` se login/reg/OTP prompts trigger karta hai (budget pause karke), `rewriteFillAction` aur `ensureActiveSecretReady` se `secret:*` bindings enforce karta hai, duplicate email ya password policy error aane par `handleRegistrationCredentialError` se recover karta hai, aur `evaluatePostAction` se verified login ya `auth_lost` decide karta hai.
  - **Main Exports:** `AuthController`, `attemptAutoLoginOnce`, `isLoginPromptVisible`, `isRegistrationPromptVisible`, `isOtpPromptVisible`, `isPasswordInputElement`, `formatSiteError`, `detectRegistrationCredentialError`, `extractVisibleFieldValidationError`.

- **`packages/executor/src/autonomous/policy.ts`**
  - **Use Case:** Pre-action security aur destructive-action safety gate.
  - **Working:** `ActionPolicy.check()` off-origin `navigate`/external link clicks aur out-of-scope paths block karta hai, `formValidation === 'off'` hone par `standardChecks` rokta hai, aur destructive labels/dialogs/items (benign filter/form resets ko chhod kar) ko `SafetyConfig` ke hisaab se `allow`, `needs_approval`, ya `block` verdict deta hai.
  - **Main Exports:** `ActionPolicy`, `PolicyVerdict`.

- **`packages/executor/src/autonomous/budget.ts`**
  - **Use Case:** Run ke `maxSteps`, `maxWallMs`, aur optional `maxTokens` limits track aur enforce karna.
  - **Working:** `Budget` nested `pause()`/`resume()` support karta hai taaki user se credentials/OTP/approval maangte waqt wall-clock timer na ghatte, aur `exhausted()` se `budget_steps`, `budget_time`, ya `budget_tokens` signal deta hai.
  - **Main Exports:** `Budget`, `BudgetSnapshot`.

- **`packages/executor/src/autonomous/telemetry.ts`**
  - **Use Case:** Browser ke console errors, uncaught pageerrors, native `alert`/`confirm` dialogs, aur HTTP requests record karna.
  - **Working:** `attachTelemetry()` rolling 300-request ring buffer rakhta hai, non-destructive/approved browser dialogs accept aur destructive confirms dismiss karta hai, `drain()` se step-level errors deta hai, aur `window(start, end)` se action ke dauran gaye same-origin `fetch`/`xhr`/`document` requests filter karta hai.
  - **Main Exports:** `attachTelemetry`, `normalizeOrigin`, `TelemetryCollector`, `TelemetryRequestEntry`, `TelemetrySnapshot`.

- **`packages/executor/src/autonomous/detectors.ts`**
  - **Use Case:** Observation se passive runtime, network, broken-image, accessibility, aur layout bugs auto-detect karna.
  - **Working:** `runDetectors(obs, stepId)` SHA-1 fingerprints ke saath `Finding[]` banata hai: console errors, HTTP 4xx/5xx/network failures, `naturalWidth === 0` broken images, non-semantic clickable elements, unlabeled inputs, aur `obs.layoutIssues` (`horizontal_overflow`, `text_clipping`, `element_overlap`, `zero_size_svg`).
  - **Main Exports:** `runDetectors`.

---

## 3. Quick Lookup Cheat-Sheet ("Kuch change ya debug karna ho to kahan dekhein?")

| Kya karna / debug karna hai? | Exact File |
| :--- | :--- |
| LLM ke rules ya prompting behavior badalni hai | [`packages/ai/src/agent/prompts.ts`](file:///home/sit-shiv/web-testing-agent/packages/ai/src/agent/prompts.ts) |
| Checklist (`TestScope`) galat ban rahi hai ya `startPath` issue hai | [`packages/ai/src/agent/scope.ts`](file:///home/sit-shiv/web-testing-agent/packages/ai/src/agent/scope.ts) |
| Gemini/Ollama API calls, key rotation, retries, ya JSON schema repair dekhna hai | [`packages/ai/src/index.ts`](file:///home/sit-shiv/web-testing-agent/packages/ai/src/index.ts) |
| Checklist item pass/block guardrails, stall detection, ya action locks badalne hain | [`packages/ai/src/agent/memory.ts`](file:///home/sit-shiv/web-testing-agent/packages/ai/src/agent/memory.ts) |
| Post-run Overview tab ki summary logic ya fallback text fix karna hai | [`packages/ai/src/agent/summary.ts`](file:///home/sit-shiv/web-testing-agent/packages/ai/src/agent/summary.ts) |
| Shared Zod schemas, actions, config, ya enums update karne hain | [`packages/shared/src/agent.ts`](file:///home/sit-shiv/web-testing-agent/packages/shared/src/agent.ts) / [`packages/shared/src/index.ts`](file:///home/sit-shiv/web-testing-agent/packages/shared/src/index.ts) |
| Prisma DB client ya seed websites/tasks badalne hain | [`packages/db/src/index.ts`](file:///home/sit-shiv/web-testing-agent/packages/db/src/index.ts) / [`packages/db/prisma/seed.ts`](file:///home/sit-shiv/web-testing-agent/packages/db/prisma/seed.ts) |
| Browser launch, `SecretVault`, screencast, ya network host/mutation guard dekhna hai | [`packages/executor/src/index.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/index.ts) |
| Main autonomous loop, finish guardrails, ya retry orchestration samajhna hai | [`packages/executor/src/autonomousRunner.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/autonomousRunner.ts) |
| Page elements, modals, forms, empty sections, ya layout defects miss ho rahe hain | [`packages/executor/src/autonomous/observe.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/autonomous/observe.ts) |
| `click`, `fill`, `select`, `upload`, ya post-submit loader wait mein issue hai | [`packages/executor/src/autonomous/act.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/autonomous/act.ts) |
| Step verdict (`met`/`not_met`/`unclear`) ya submission verification debug karna hai | [`packages/executor/src/autonomous/verify.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/autonomous/verify.ts) |
| Login, registration, split-login, ya OTP prompt logic debug karni hai | [`packages/executor/src/autonomous/authController.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/autonomous/authController.ts) |
| Automated 10-rule form validation (`standardChecks`) tweak karni hai | [`packages/executor/src/standardsRunner.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/standardsRunner.ts) |
| Destructive action blocking / approval rules ya scope boundary badalni hai | [`packages/executor/src/autonomous/policy.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/autonomous/policy.ts) |
| Console/HTTP/a11y/broken-image passive findings adjust karni hain | [`packages/executor/src/autonomous/detectors.ts`](file:///home/sit-shiv/web-testing-agent/packages/executor/src/autonomous/detectors.ts) |
