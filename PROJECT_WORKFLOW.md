# Testing Agent — Project Workflow & Module Walkthrough

An end-to-end guide covering every module, exact URL path, navigation flow, and test example for reviewing the **Testing Agent** platform.

---

## Quick End-to-End Flow

```text
/login
  └─▶ /dashboard
        └─▶ /websites/new ──▶ /websites/[id]/config (Roles & Credentials)
              └─▶ /tasks/new ──▶ /tasks/[id] (Generate Plan)
                    └─▶ /plans/[id] (Review & Run Plan)
                          └─▶ /runs/[id] (Live Execution & Step Diagnostics)
                                └─▶ /reports/[id] (Summary, Failures & Export)
```

---

## Module-by-Module Walkthrough

### 1. Login & Workspace Entry
- **Path:** `/login`
- **Navigation:** Open app URL → Sign in with credentials → Redirects to `/dashboard`
- **What to check:**
  - Authentication and redirect to `/dashboard`.
  - Top bar shows the active AI Engine status indicator, global search (`⌘K`), notifications, and user role badge/menu.

---

### 2. Dashboard
- **Path:** `/dashboard`
- **Navigation:** Left Sidebar → **Dashboard**
- **What to check:**
  - Workspace overview KPIs (Websites, Tasks, Recent Runs, Pass Rate).
  - Quick navigation into recent runs and failing tests.

---

### 3. Websites & Configuration (Target Apps, Roles & Credentials)
- **Paths:**
  - List: `/websites`
  - Add Website: `/websites/new`
  - Website Detail: `/websites/[id]`
  - Website Config: `/websites/[id]/config`
- **Navigation:** Left Sidebar → **Websites** → **Add Website** (or open any website → **Configure**)
- **What to check & Example:**
  1. On `/websites/new`, register a target website:
     - **Example:** Name `SIT-CRM`, Base URL `https://crm.example.com`, Environment `PRODUCTION` (or `DEV` / `STAGING`).
  2. On `/websites/[id]/config`:
     - **Roles:** Add user roles to test (e.g., `admin`, `dispatcher`).
     - **Credentials:** Save encrypted login credentials per role (`username`/`email` + `password`).
     - **Discovery / Sitemap Notes:** Add allowed routes or app context so the AI generates accurate steps.

---

### 4. Tasks & AI Plan Generation
- **Paths:**
  - List: `/tasks`
  - Create Task: `/tasks/new`
  - Task Detail: `/tasks/[id]`
- **Navigation:** Left Sidebar → **Tasks** → **New Task** (or open an existing task)
- **What to check & Example:**
  1. On `/tasks/new`, select Website (`SIT-CRM`), Role (`admin`), and enter a plain-English test objective:
     - **Example:** `"Verify admin login and dashboard redirect"`
  2. On `/tasks/[id]`:
     - Click **Generate Plan** (supports **Cancel** to abort generation mid-way).
     - Review generated plans list and past runs for that task.

---

### 5. Test Plan Review & Execution
- **Path:** `/plans/[id]`
- **Navigation:** From `/tasks/[id]` → Click any generated **Plan**
- **What to check & Example:**
  - Inspect structured **Test Cases** and **Steps**:
    1. Navigate to `/login`
    2. Verify `'Testing Agent'` heading is visible
    3. Fill Email field (`{{secret:admin.username}}`)
    4. Fill Password field (`{{secret:admin.password}}`)
    5. Click `'Sign in'` and verify redirect to `/dashboard`
  - Check validation types (`route_check`, `content_rule`, etc.).
  - Click **Run Plan** → starts execution and navigates to `/runs/[id]`.

---

### 6. Live Run Execution & Step Diagnostics
- **Path:** `/runs/[id]`
- **Navigation:** Automatically opened on **Run Plan**, or via Task Detail / Reports
- **What to check & Example:**
  - **Run Controls:** Live run status, total duration, **Stop Run**, and **Re-run** actions.
  - **Chronological Timeline (Left):** Ordered step events with pass/fail indicators.
  - **Step Execution Matrix (Right):** Step table (`#`, `Status`, `Test Step Action`, `Validation Type`, `Duration`).
  - **Step Diagnostics Drawer:** Click any step row to open the right-side drawer:
    - *Check Performed*
    - *Request Payload* & *Response Summary*
    - *Failure Details* (e.g., `ASSERTION_FAILED`)
    - *QA Notes* (post audit notes on individual steps)

---

### 7. Reports & Run Comparison
- **Paths:**
  - List: `/reports`
  - Report Detail: `/reports/[id]`
  - Compare Runs: `/reports/compare`
- **Navigation:** Left Sidebar → **Reports** → Click any Report (or **Compare**)
- **What to check & Example:**
  - **Metrics Summary:** Pass Rate (`%`), Cases Passed (`X / Y`), Total Steps, Duration, and AI Engine.
  - **Failure Details Banner:** Shows the failing step, **Expected vs Actual** (e.g., *Expected: `/dashboard` vs Actual: redirected to `/orders`*), and Response Summary.
  - **Actions:** **View Task**, **Export JSON**, and **Share link**.
  - **Compare (`/reports/compare`):** Side-by-side comparison of two runs to spot regressions.

---

### 8. Users & Settings (Admin / QA Lead)
- **Paths:**
  - Users: `/users` (and `/settings/users`)
  - General Settings: `/settings/general`
  - AI Providers: `/settings/providers`
  - Audit Log: `/settings/audit`
- **Navigation:** Left Sidebar → **Users** / **Settings** (tabs: *General*, *AI Providers*, *Audit Log*)
- **What to check:**
  - `/users`: Manage team members and roles (`admin`, `qa_lead`, `qa_engineer`, `viewer`).
  - `/settings/providers`: Check/configure AI providers (e.g., Gemini, Ollama).
  - `/settings/audit`: Inspect system-wide audit logs (auth events, credential updates, plan & run activity).

