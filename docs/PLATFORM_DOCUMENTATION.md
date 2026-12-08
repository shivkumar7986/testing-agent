# Autonomous Web Testing Platform — Complete Working Guide

> **Prepared For:** Leadership & Team Overview  
> **Purpose:** Simple, module-by-module walkthrough of how our QA Testing Dashboard works from start to finish.

---

## 1. What Our Platform Does (In Simple Words)

Our platform is an **AI-powered Automated Website Testing Dashboard**.  
Instead of writing manual test code, anyone on the QA team can simply:

1. **Add a Website** (with optional login roles & test credentials).
2. **Create a Task in plain English** (for example: *"Test the job application form and verify validation rules"*).
3. **Click Run** — our AI opens a real browser, tests the website live like a human user, checks form validations automatically, captures screenshots & video, and catches bugs.
4. **Review the Report** — get a simple plain-English summary of what passed, what failed, why it failed, and how to fix it.

```mermaid
flowchart LR
    A["1. Add Website<br/>(URL, Env, Roles & Login)"] --> B["2. Create Task<br/>(Write Goal in Plain English)"]
    B --> C["3. Watch Live Run<br/>(Live Browser + AI Checklist)"]
    C --> D["4. Review & Share Report<br/>(Summary, Bugs, Screenshots, Video)"]
```

---

## 2. User Roles & Permissions

The platform supports **3 user roles** so every team member gets the exact access they need:

| Role | What They Can Do |
| :--- | :--- |
| **Admin** | Full platform control: manage all users, configure AI providers (Gemini / Ollama), manage websites & credentials, run tests, view audit logs, and control global settings. |
| **QA Lead** | Add/manage websites & website settings, create & run tasks, review/compare reports, view audit logs, and invite/manage QA Employees. |
| **QA Employee** | Create testing tasks, run or re-run tests, watch live executions, add notes on steps, and view/export reports. |

---

## 3. Complete Module-by-Module Working

---

### Module 1: Login & Workspace Navigation

- **Secure Sign-In:** Users log in with their work email and password. After 5 wrong password attempts, accounts temporarily lock for safety.
- **Auto Idle Protection:** If a user leaves the dashboard idle for too long, a session pop-up asks whether to stay signed in or log out.
- **Easy Navigation:**
  - **Left Sidebar:** Quick access to **Dashboard, Websites, Tasks, Reports, Users, and Settings**.
  - **Quick Search (`Cmd/Ctrl + K`):** Instantly jump to any website, task, report, or setting from anywhere.
  - **Light & Dark Theme:** Switch seamlessly between Light Mode and Dark Mode.

---

### Module 2: Dashboard (`/dashboard`)

The Dashboard is the home screen showing overall QA health at a glance, customized by user role (**Admin**, **QA Lead**, or **QA Employee**):

- **Key Metrics (KPIs):**
  - Total active websites
  - Active testing tasks
  - Test runs executed in the last 7 days
  - Overall Pass Rate (%)
- **Pass vs. Fail Trend Chart:** Visual daily trend showing how website stability is improving or dropping over the last 7 to 90 days.
- **Running in Background Card:** Shows all currently live/queued runs with step progress (e.g., `Step 18 / 60`) and a **Watch Live** button. Runs continue automatically in the background even if the user closes the tab.

---

### Module 3: Websites (`/websites`)

This module is where all target websites/apps to be tested are registered and configured.

- **Websites Directory:** Lists every website with its **Name**, **URL**, **Environment Badge** (`Dev`, `Staging`, `QA`, `Production`), **Status** (`Active` / `Archived`), and quick actions (**Configure**, **Archive**, **Restore**).
- **Add Website Drawer:** Add a new website by entering its Name, Base URL, Login URL, Environment, and whether it is an Internal/Private site.
- **Website Configuration (`/websites/:id/config`):**
  - **Website Roles:** Define test user roles for that site (e.g., `Admin`, `Candidate`, `Pro User`, `Customer`) and their starting pages.
  - **Encrypted Credentials Vault:** Store test usernames and passwords per role securely (encrypted so passwords are never exposed in plain text or shared with AI models).
  - **Saved Login Sessions:** Automatically remembers logged-in sessions so repeated tests don't waste time logging in again (unless testing a fresh sign-up/login flow).
  - **Business Rules & Modules:** Optional instructions or known page modules that guide the AI on domain-specific rules.

---

### Module 4: Tasks (`/tasks`)

A **Task** defines *what* you want the AI to test on a website.

- **Tasks List:** Searchable & filterable table (by website, status, or keyword) showing each task's Title, Target Website, Last Run Status, Pass Rate, and one-click **Run Now** button.
- **Create Task Drawer:**
  1. Select **Website** and **Test Role** (if login is needed).
  2. Write the **Testing Goal** in simple English (e.g., *"Register as a new user, validate all required fields, and confirm successful submission"*).
  3. **AI Goal Helper:** Click to automatically improve or generate a clear testing goal.
  4. **Execution Settings (Optional):**
     - **Step Limit:** Maximum steps the AI can take (default `60`).
     - **Start Page:** Optional specific page URL (e.g., `/careers` or `/register`).
     - **Destructive Action Policy:** Choose whether the AI should **Ask for Approval**, **Block**, or **Allow** risky clicks (like Delete / Deactivate / Logout).
     - **Video Recording & AI Vision:** Turn WebM video recording or visual screenshot inspection on/off.
     - **AI Model:** Use workspace default or pick a specific Gemini / Ollama model.
- **Task Details (`/tasks/:id`):** View the task's goal, settings, **Start New Run**, **Clone Task**, **Archive**, and complete history of all past runs for that task.

---

### Module 5: Live Runs (`/runs/:id`)

When a user clicks **Run**, the platform opens the **Live Run Screen** where everything happens in real time:

1. **Instant Start & Checklist Creation:**
   - The AI opens the target website in a real browser, reads the live page, and automatically creates a structured **Test Checklist** (e.g., `TC-1 Locate Position`, `TC-2 Validate Empty Form`, `TC-3 Fill Application`, `TC-4 Submit & Confirm`).
2. **Live Split-Screen View (While Running):**
   - **Left Side — Live Browser Stream:** Watch the actual website screens live as the AI clicks, types, selects dropdowns, uploads files, and navigates.
   - **Right Side — "What is being checked":** Live checklist updating step-by-step (`Waiting` → `Testing now` → `Passed` / `Failed`).
3. **Human-in-the-Loop Safety Approval:**
   - If the AI encounters a risky button (like **Delete**, **Archive**, or **Log Out**), it pauses and shows a clear yellow **Approval Required** banner. The QA user can click **Approve Once** or **Deny**.
4. **Live Controls:**
   - **Stop Run:** Cancel an active test cleanly at any time.
   - **Live Header Counters:** Real-time tracking of `Checks`, `Steps`, `Bugs`, and `Budget (steps used / max steps)`.

---

### Module 6: Run Results & Deep Inspection (4-Tab View)

Once a run finishes (or while inspecting a run/report), all results are organized into **4 clear tabs**:

#### Tab 1: Overview (Executive Summary)
- **Verdict Banner:** Clearly shows **Goal Achieved**, **Goal Not Completed**, or **Stopped Early**.
- **Plain-English Summary:** Non-technical explanation of what was tested and the final outcome.
- **Clickable Test Checks Strip:** Quick pills for every check (`TC-1`, `TC-2`, ...) with color dots (Green = Passed, Amber = Blocked, Red = Failed) and inline bug badges (`2 bugs`). Clicking any pill jumps straight to that check's details.
- **What Went Wrong (3-Column Breakdown):** Explains **Why it failed**, **Where it happened**, and **How it happened**.
- **What the Run Achieved + Next Step:** Highlights everything that worked and suggests the clearest next action.

#### Tab 2: Test Cases (Step-by-Step Proof)
- **Status Filters:** Filter cases by `All`, `Failed`, `Blocked`, and `Passed`.
- **Root Cause & Suggested Fix:** Plain explanation of any failure and what to check.
- **Step Waterfall Timeline:** Every browser action executed (Navigate, Fill, Select, Upload, Click, Validate) with timing. Clicking any step expands:
  - What the AI intended to do
  - Exact action performed
  - Expected vs. Observed result
  - **Step Screenshot:** Click **Screenshot** to view the exact page capture at that step.
- **Network & Console Sub-Tab:** Shows technical browser console errors or failed API calls linked to that test case.

#### Tab 3: Bugs & Form Validation Coverage
- **Category Filters:** Filter bugs by `All`, `Form Validation`, `Functional`, `Console & Network`, or `Other` (automatically merges duplicate console/HTTP errors so counts stay clean).
- **Bug Cards (`B1`, `B2`, ...):** Each bug expands to show **Expected Behavior vs. Actual Behavior**, **Suggested Fix**, and a **View Step →** button that jumps directly to the failing step.
- **Automated Form Validation Coverage:** Shows all built-in form checks automatically verified by the platform:
  - Empty / Required fields check
  - Invalid Email, Phone & URL format check
  - Password masking check
  - Min/Max character length & casing check
  - Whitespace-only input rejection
  - Number & Date limits check
  - File upload type restriction check
  - Accessibility & field label check
- **Minor Suggestions Card:** Lists helpful non-blocking UI/accessibility improvements (like missing labels or broken images).

#### Tab 4: Video Recording
- Full **WebM video replay** of the entire browser test session from start to finish.
- Includes timeline scrubber, **Play/Pause**, **-10s / -5s / +5s / +10s** skip buttons, **Playback Speed (`0.75x` to `2x`)**, Mute, Fullscreen, and keyboard shortcuts.

---

### Module 7: Reports & Run Comparison (`/reports`)

Every finished run automatically generates a permanent **QA Report**.

- **Reports Hub (`/reports`):** Searchable list of all completed test runs showing Website, Task, Pass Rate %, Bugs Found, Duration, and Date.
- **View Full Report (`/reports/:id`):** Opens the complete 4-tab inspector (Overview, Test Cases, Bugs, Video).
- **Compare Two Runs (`/reports/compare`):** Select any two runs of a task to compare them side-by-side — immediately see:
  - Which checks newly failed (**Regressions**)
  - Which checks were fixed (**Improvements**)
  - Speed / duration differences step by step
- **Share & Export:**
  - **Share Link:** Generate a secure temporary shareable link (e.g., valid for 72 hours) to send to developers or stakeholders.
  - **Export Data:** Download the full report as **JSON** or a step-by-step **CSV** spreadsheet.

---

### Module 8: Team / Users (`/users`)

- **Team Directory:** View all team members with their Name, Email, Role badge (`Admin`, `QA Lead`, `QA Employee`), Account Status (`Active` / `Disabled`), and Last Login time.
- **Manage Members:**
  - **Admin** can add, edit, change roles, or disable any user.
  - **QA Lead** can add and manage **QA Employees**.

---

### Module 9: Settings (`/settings`)

Settings are neatly divided into 3 sub-sections:

1. **General Settings (`/settings/general`):**
   - Configure workspace defaults (default step budgets, retention preferences).
   - **API Tokens:** Create or revoke named API tokens for CI/CD integrations.
   - **Emergency Kill-Switch (Admin Only):** One-click emergency button to immediately stop all running/queued tests across the workspace.
2. **AI Providers (`/settings/providers` — Admin Only):**
   - Configure **Google Gemini** (cloud AI with API key) or **Ollama** (private local AI server).
   - Enable/disable providers, choose the default AI model, run a live **Test Connection** check, and view 30-day AI usage statistics.
3. **Audit Log (`/settings/audit` — Admin & QA Lead):**
   - Complete chronological history of important workspace actions (user logins, website/credential changes, user role updates, settings edits) showing **Who did it, What changed, and When**.

---

## 4. Summary of Key Benefits for Management

- **Faster QA Cycles:** Create and run full end-to-end tests in minutes using plain English instead of days of manual scripting.
- **Complete Proof for Every Bug:** Developers receive exact reproduction steps, Expected vs. Actual comparisons, per-step screenshots, network/console logs, and full video recordings.
- **Zero Technical Barrier for Stakeholders:** The Overview tab translates technical test runs into clear business-friendly summaries ready for product and leadership reviews.
- **Safe for Staging & Live Environments:** Built-in credential encryption, destructive-action approvals, and an Admin kill-switch keep testing safe and controlled.
