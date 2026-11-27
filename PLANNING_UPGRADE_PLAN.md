# Planning Phase Upgrade Plan — Zero-Guesswork, Self-Healing Plan Generation

## 1. Why Silly Errors Happen Today

Right now, when you click **Generate Plan**, here is why errors like `input[name="check_out"]` (instead of `outtime`) or `Heading not found: "SIT-CRM"` (instead of `"Daily Attendance"`) happen:

1. **Login-Only Blind Spot:** `inspectPage()` in `packages/executor/src/inspect.ts` only opens `loginUrl` (`/auth/login`). It **never logs in**, so the AI has **zero visibility** into `/user/dashboard`, `/user/daily_status`, or any post-login page. It is forced to guess field names and headings.
2. **No Post-Save / Pre-Save Verification:** `compilePlaywrightPlan()` only validates JSON structure (`PlaywrightPlanSchema`) and static lint rules (`lintPlaywrightPlan()`). It never checks whether `input[name="check_out"]` or heading `"SIT-CRM"` actually exists in Chromium before saving the plan.
3. **Missing `ariaSnapshot()` & Widget Hints:** `inspect.ts` doesn't yet capture Playwright's accessibility tree or flag special widgets like `class="timepicker"` / `select` / collapsible menus.

---

## 2. The Solution: 4-Part Planning Upgrade

```text
Task Prompt + Website Config + Role Credentials
   │
   ▼
[1] Authenticated Multi-Page Explorer (inspectAuthenticatedSite)
   │  • Inspects /auth/login
   │  • Logs in once with SecretVault (passwords never reach LLM)
   │  • Captures /user/dashboard + relevant module pages + ariaSnapshot()
   │  • Maps Bootstrap/custom labels (<div class="user_time"><label>Check Out</label><input name="outtime">)
   │
   ▼
[2] AI Plan Compiler (compilePlaywrightPlan)
   │  • Sees <inspected_pages> for EVERY relevant page (login + dashboard + modules)
   │  • Generates exact selectors, headings, and multi-locator fallbacks
   │
   ▼
[3] Pre-Save Live DOM Verification & Auto-Heal (verifyAndHealPlan)
   │  • Checks every non-mutating step/locator/heading against the live pages
   │  • If a locator misses, healFromDom() finds the real element and upgrades the plan's selector
   │  • If a heading misses, feeds the real visible headings into 1 auto-repair pass
   │
   ▼
[4] Save Verified Plan → Ready for Human Approval & 100%-Accurate Execution
```

---

## 3. Detailed Implementation Plan

### Step 1: Upgrade DOM Extraction (`packages/executor/src/inspect.ts`)
- **Single-container label resolution:** Use the same ancestor walk we built in `healFromDom()` inside `inspect.ts` so `<div class="user_time"><label>Check Out</label><input name="outtime"></div>` is extracted as:
  `{ tag: "input", type: "text", name: "outtime", label: "Check Out", widget: "timepicker" }`.
- **Accessibility Tree (`ariaSnapshot()`):** Capture a trimmed `await page.locator('body').ariaSnapshot()` (capped at ~3,000 chars) so the AI sees exact Playwright `role` + `name` pairs (e.g. `link "Daily Status"`, `button "Add"`).
- **Collapsible menu awareness:** Note parent menu items with toggles/arrows so the AI knows when to expand a parent menu before clicking a sub-link.

### Step 2: Authenticated Multi-Page Inspection (`inspectAuthenticatedSite`)
- **Where:** `packages/executor/src/inspect.ts` + `apps/api/src/queues/producers.ts` (`processGeneratePlan`).
- **How it works safely:**
  1. Only runs when the task has a `role` with saved `Credential`s (and never runs destructive mutations — only performs login `POST` to `loginPath` + `GET` navigation to modules).
  2. Opens a fresh Playwright `BrowserContext`, inspects `loginUrl`, fills credentials using `SecretVault`, clicks the submit button, and waits for post-login navigation.
  3. Captures the **landing page DOM** (`/user/dashboard`) automatically.
  4. Matches module paths from `WebsiteConfig.modules` (or paths mentioned in `task.prompt`, up to 4 pages) and visits each via `GET`, collecting its `InspectedPage` snapshot.
  5. **5-minute cache** per `(websiteId, roleSlug)` so clicking **Regenerate with feedback** reuses the live snapshots instantly without re-logging in.

### Step 3: Multi-Page Grounding in AI Prompt (`packages/ai/src/index.ts`)
- Extend `SiteContext` from single `inspectedPage` to `inspectedPages: InspectedPage[]`.
- Render `<inspected_pages>` in `buildPlaywrightMessages()` grouped by `pathname` (`/auth/login`, `/user/dashboard`, `/user/daily_status`).
- Upgrade `lintPlaywrightPlan()`:
  - Check that `heading` assertions on any inspected page match one of that page's actual headings (or warn/repair before saving).
  - Require fallback locators (`primary` + at least 1 `fallback`) for inputs and buttons using the inspected DOM attributes (`name`, `id`, `role`, `text`).

### Step 4: Pre-Save Dry-Run & Auto-Heal (`verifyAndHealPlan`)
- **Where:** New helper in `packages/executor/src/verifyPlan.ts`, called in `processGeneratePlan` right after `compilePlaywrightPlan()` (optional/non-destructive).
- **How it works:**
  - Walks each step in the generated `PlaywrightPlan` against the live authenticated session:
    - `goto` → verifies the route returns `< 400`.
    - `fill` / `click` (non-mutating, or locator check only without clicking `mutates: true` buttons!) → runs `locate()` + `healFromDom()`. If `healFromDom()` resolves a better selector (e.g. `input[name="outtime"]`), **updates the step's `target.primary` in the plan before saving to MySQL**!
    - `heading` / `content_rule` → checks visibility; if a heading doesn't match, collects the real visible headings and triggers 1 fast AI repair pass so the saved plan is already clean.

### Step 5: Expanded Playwright Ops (`packages/shared` + `packages/executor`)
- Add `select` (for `<select>` dropdowns like `Filter by duration`), `press` (Enter/Escape/Tab), `hover`, and `wait` to `PlaywrightStepSchema` and `act()`.

---

## 4. Expected Result After This Upgrade
- **No more guessed `name="check_out"` or `heading: "SIT-CRM"`** — the planner logs in, reads `/user/dashboard` (`name="outtime"`, `"Daily Attendance"`, `"Add"`), and verifies every selector before saving.
- **No accidental live mutations during planning** — `mutates: true` buttons are only locator-checked (`waitFor({ state: 'visible' })`), never clicked during planning.
- **Faster, cleaner runs** — plans pass on the **first run** without needing manual Inspect/Regenerate loops.

