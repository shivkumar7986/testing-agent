/**
 * @file Idempotent Database Seed Script
 *
 * **Purpose:**
 * Populates the database with a default admin user, default AI provider records (`ollama` and `gemini`),
 * and starter target websites complete with configs, roles, modules, business rules, and draft tasks.
 *
 * **Key Contents:**
 * - `SeedSiteInput`: Declarative shape describing a website, its version-1 configuration, roles, modules, rules, and tasks.
 * - `ensureWebsite`: Idempotently creates a website, its current `WebsiteConfig`, and any missing tasks by title.
 * - `main`: Entry routine that upserts the admin user and AI providers, iterates over `sites`, and logs completion.
 *
 * **How It Works:**
 * Loads root `.env` variables, hashes the default admin password with Argon2, upserts core platform entities
 * (`user`, `aiProvider`), and runs `ensureWebsite` per seed definition so repeated executions never create duplicates.
 * Disconnects `prisma` cleanly in a `finally` block.
 */
import path from 'node:path'
import dotenv from 'dotenv'
import argon2 from 'argon2'

dotenv.config({ path: path.resolve(__dirname, '../../../.env') })

import { prisma, type Environment, type Priority, type ProviderKind } from '../src/index'

/** Declarative seed specification for a target website, its initial `WebsiteConfig`, and starter draft tasks. */
interface SeedSiteInput {
  name: string
  baseUrl: string
  loginUrl: string
  environment: Environment
  groupKey: string
  isInternal: boolean
  summary: string
  authFlow: Record<string, string>
  customInstructions: string
  roles: Array<{
    name: string
    description: string
    landingPath: string
    allowedModules: string[]
  }>
  modules: Array<{
    name: string
    path: string
    expectedHeading: string
  }>
  rules: Array<{
    text: string
    priority: Priority
  }>
  tasks: Array<{
    title: string
    prompt: string
    roleName?: string
    providerKind: ProviderKind
    model?: string
    priority: Priority
    tags: string[]
  }>
}

/**
 * Idempotently ensures a website, its initial `WebsiteConfig` (with nested roles, modules, and active rules),
 * and its starter draft tasks exist in the database.
 *
 * **Working:**
 * 1. Looks up the website by compound unique key `(baseUrl, environment)` and creates it if absent.
 * 2. Checks for an active (`isCurrent: true`) `WebsiteConfig`; if missing, creates version `1` with nested roles, modules, and rules.
 * 3. Iterates over `input.tasks`, skipping any task whose `(websiteId, title)` already exists.
 * 4. Resolves the target role case-insensitively (defaulting to the first configured role) and inserts missing tasks in `'draft'` status.
 *
 * @param adminId - User ID of the seeded platform administrator recorded as `createdById`.
 * @param input - Complete declarative website, config, and task seed definition.
 * @returns Promise that resolves once the website, config, and tasks are ensured.
 */
async function ensureWebsite(adminId: string, input: SeedSiteInput) {
  let website = await prisma.website.findUnique({
    where: {
      baseUrl_environment: {
        baseUrl: input.baseUrl,
        environment: input.environment,
      },
    },
  })

  if (!website) {
    website = await prisma.website.create({
      data: {
        name: input.name,
        baseUrl: input.baseUrl,
        loginUrl: input.loginUrl,
        environment: input.environment,
        groupKey: input.groupKey,
        isInternal: input.isInternal,
        createdById: adminId,
      },
    })
  }

  let config = await prisma.websiteConfig.findFirst({
    where: { websiteId: website.id, isCurrent: true },
    include: { roles: true },
  })

  if (!config) {
    config = await prisma.websiteConfig.create({
      data: {
        websiteId: website.id,
        version: 1,
        summary: input.summary,
        isCurrent: true,
        createdById: adminId,
        authFlow: input.authFlow,
        customInstructions: input.customInstructions,
        roles: { create: input.roles },
        modules: { create: input.modules },
        rules: { create: input.rules.map((r) => ({ ...r, isActive: true })) },
      },
      include: { roles: true },
    })
  }

  for (const t of input.tasks) {
    const exists = await prisma.task.findFirst({
      where: { websiteId: website.id, title: t.title },
      select: { id: true },
    })
    if (exists) continue

    const role = t.roleName
      ? config.roles.find((r) => r.name.toLowerCase() === t.roleName!.toLowerCase())
      : config.roles[0]

    await prisma.task.create({
      data: {
        websiteId: website.id,
        configVersion: config.version,
        title: t.title,
        prompt: t.prompt,
        roleId: role?.id,
        providerKind: t.providerKind,
        model: t.model ?? null,
        priority: t.priority,
        tags: t.tags,
        status: 'draft',
        createdById: adminId,
      },
    })
  }
}

/**
 * Executes the end-to-end idempotent database seeding workflow.
 *
 * **Working:**
 * 1. Hashes the default admin password via `argon2.hash` and upserts `admin@testingagent.ai`.
 * 2. Upserts the `ollama` and `gemini` `aiProvider` configuration rows using environment fallbacks.
 * 3. Defines starter websites (`Logistics Portal`, `Local SentinelQA App`, `SIT-CRM`) and passes each to `ensureWebsite`.
 *
 * @returns Promise that resolves when all seed records have been persisted.
 */
async function main() {
  const passwordHash = await argon2.hash('Admin@12345')

  const admin = await prisma.user.upsert({
    where: { email: 'admin@testingagent.ai' },
    update: {},
    create: {
      name: 'Alex Chen',
      email: 'admin@testingagent.ai',
      passwordHash,
      role: 'admin',
      isActive: true,
    },
  })

  await prisma.aiProvider.upsert({
    where: { kind: 'ollama' },
    update: {},
    create: {
      kind: 'ollama',
      baseUrl: process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
      defaultModel: process.env.OLLAMA_DEFAULT_MODEL || 'llama3:8b-instruct-q4_K_M',
      isDefault: false,
      isEnabled: true,
    },
  })

  await prisma.aiProvider.upsert({
    where: { kind: 'gemini' },
    update: {},
    create: {
      kind: 'gemini',
      defaultModel: process.env.GEMINI_DEFAULT_MODEL || 'gemini-3.5-flash-lite',
      isDefault: true,
      isEnabled: true,
    },
  })

  const sites: SeedSiteInput[] = [
    {
      name: 'Logistics Portal',
      baseUrl: 'https://staging.logistics-portal.example',
      loginUrl: 'https://staging.logistics-portal.example/login',
      environment: 'staging',
      groupKey: 'logistics',
      isInternal: false,
      summary: 'Initial seeded configuration',
      authFlow: {
        method: 'form',
        usernameSelector: 'input[name="email"]',
        passwordSelector: 'input[name="password"]',
        submitSelector: 'button[type="submit"]',
        successIndicatorSelector: 'h1',
        redirectTarget: '/dashboard',
      },
      customInstructions: 'Ignore cookie consent banners. Verify headings on every module.',
      roles: [
        {
          name: 'Dispatcher',
          description: 'Manages shipments and live tracking',
          landingPath: '/dashboard',
          allowedModules: ['Dashboard', 'Tracking', 'Shipments'],
        },
      ],
      modules: [
        { name: 'Dashboard', path: '/dashboard', expectedHeading: 'Operations Dashboard' },
        { name: 'Tracking', path: '/tracking', expectedHeading: 'Live Shipment Tracking' },
      ],
      rules: [
        { text: 'Authenticated Dispatcher must be redirected to /dashboard after login.', priority: 'high' },
        { text: 'Tracking page must render the Live Shipment Tracking heading.', priority: 'high' },
      ],
      tasks: [
        {
          title: 'Verify login and open the Tracking page',
          prompt: 'Verify login as Dispatcher and navigate from Dashboard to the Tracking page.',
          roleName: 'Dispatcher',
          providerKind: 'ollama',
          model: process.env.OLLAMA_DEFAULT_MODEL || 'qwen2.5:14b',
          priority: 'high',
          tags: ['smoke', 'auth', 'tracking'],
        },
      ],
    },
    {
      name: 'Local SentinelQA App',
      baseUrl: 'http://192.168.1.111:3071/',
      loginUrl: 'http://192.168.1.111:3071/login',
      environment: 'dev',
      groupKey: 'sentinel-self-test',
      isInternal: false,
      summary: 'Self-test configuration for Testing Agent UI',
      authFlow: {
        method: 'form',
        redirectTarget: '/dashboard',
        submitSelector: 'button[type="submit"]',
        passwordSelector: 'input[type="password"]',
        usernameSelector: 'input[type="email"]',
        failureMessageSelector: '[role="alert"], .text-red-600',
        successIndicatorSelector: 'h1',
      },
      customInstructions:
        'Target app is a Next.js App Router SPA.\nWait for client-side hydration and headings to be visible before asserting.\nNever use real passwords in generated steps; always use {{secret:admin.username}} and {{secret:admin.password}}.\nIgnore toast notifications during route checks.',
      roles: [
        {
          name: 'admin',
          description: 'Workspace administrator with full access',
          landingPath: '/dashboard',
          allowedModules: ['Dashboard', 'Websites', 'Tasks', 'Reports', 'Settings'],
        },
        {
          name: 'qa_engineer',
          description: 'QA Engineer who creates tasks and runs tests',
          landingPath: '/dashboard',
          allowedModules: ['Dashboard', 'Websites', 'Tasks', 'Reports'],
        },
        {
          name: 'qa_lead',
          description: 'QA Lead who manages autonomous tasks and reviews run reports',
          landingPath: '/dashboard',
          allowedModules: ['Dashboard', 'Websites', 'Tasks', 'Reports', 'Settings'],
        },
      ],
      modules: [
        { name: 'Login', path: '/login', expectedHeading: 'Testing Agent' },
        { name: 'Dashboard', path: '/dashboard', expectedHeading: 'Dashboard' },
        { name: 'Websites', path: '/websites', expectedHeading: 'Websites' },
        { name: 'Tasks', path: '/tasks', expectedHeading: 'Tasks' },
        { name: 'Reports', path: '/reports', expectedHeading: 'Reports' },
      ],
      rules: [
        { text: 'Admin login must redirect from /login to /dashboard', priority: 'high' },
        { text: 'Websites page must display the Websites heading and registered targets.', priority: 'medium' },
      ],
      tasks: [
        {
          title: 'Verify admin login and dashboard redirect',
          prompt:
            'Open /login, verify the Testing Agent heading is visible. Fill the Email address field with {{secret:admin.username}} and Password field with {{secret:admin.password}}, click the Sign in button, wait for redirect to /dashboard, and verify the Dashboard heading is visible.',
          roleName: 'admin',
          providerKind: 'ollama',
          priority: 'high',
          tags: ['smoke', 'auth'],
        },
        {
          title: 'Verify invalid password shows error banner on login',
          prompt:
            'Open /login, fill the Email address field with {{secret:admin.username}} and Password field with wrong-password-123, click Sign in, verify the page stays on /login (no redirect to /dashboard), and assert that an error alert message is visible.',
          roleName: 'admin',
          providerKind: 'ollama',
          priority: 'medium',
          tags: ['negative', 'auth'],
        },
        {
          title: 'Verify login and open Websites management page',
          prompt:
            'Navigate to /login, sign in as admin using {{secret:admin.username}} and {{secret:admin.password}}. After landing on /dashboard, click the Websites link in the sidebar, verify the URL changes to /websites with HTTP 200, and assert that the Websites heading and Add website button are visible.',
          roleName: 'admin',
          providerKind: 'ollama',
          priority: 'high',
          tags: ['navigation'],
        },
      ],
    },
    {
      name: 'SIT-CRM',
      baseUrl: 'https://crm.scorpioinfotech.com',
      loginUrl: 'https://crm.scorpioinfotech.com/auth/login',
      environment: 'dev',
      groupKey: 'internal-crm',
      isInternal: false,
      summary: 'Company CRM configuration for employee testing',
      authFlow: {
        method: 'form',
        redirectTarget: '/user/dashboard',
        submitSelector: 'button[type="submit"]',
        passwordSelector: 'input[name="password"]',
        usernameSelector: 'input[name="username"]',
        failureMessageSelector: '[role="alert"], .error-message',
        successIndicatorSelector: 'body',
      },
      customInstructions:
        'Target application is the Company CRM tested under the employee role.\nAlways use {{secret:employee.username}} and {{secret:employee.password}} for login steps—never hardcode credentials.\nDo not submit destructive actions (delete, archive, bulk update) on real CRM data.\nWait for main headings and navigation elements to become visible before asserting.',
      roles: [
        {
          name: 'employee',
          description: 'Standard company employee CRM account (read/own-records access)',
          landingPath: '/user/dashboard',
          allowedModules: ['Dashboard', 'Daily Status', 'Daily Attendence', 'Pages', 'Games'],
        },
      ],
      modules: [
        { name: 'Login', path: '/auth/login', expectedHeading: 'Login Here' },
        { name: 'Dashboard', path: '/user/dashboard', expectedHeading: 'Daily Attendance' },
        { name: 'Daily Status', path: '/user/daily_status', expectedHeading: 'Add New Status' },
        { name: 'Profile', path: '/user/profile', expectedHeading: 'Edit Profile' },
      ],
      rules: [
        { text: 'Employee login must redirect from the login page to the employee landing path.', priority: 'high' },
        { text: 'Employee must not see or access Admin-only settings or billing routes.', priority: 'high' },
        { text: 'Do not create, edit, or delete real customer records unless explicitly requested.', priority: 'high' },
        { text: 'Every mapped CRM module must render its expected heading without 403 or 500 errors.', priority: 'medium' },
      ],
      tasks: [
        {
          title: 'Verify employee login and Daily Status page',
          prompt:
            "1. Navigate to /auth/login, verify 'Login Here' heading is visible, fill employee username and password, click 'Sign In', and verify redirect to /user/dashboard.\n2. Verify 'Daily Attendance' heading is visible on the dashboard.\n3. Click the 'Daily Status' link in the left sidebar and verify navigation to /user/daily_status (HTTP 200).\n4. On /user/daily_status, verify that 'Add New Status', 'Filter by duration', 'Project Name', and 'Tasks :' are visible so the latest status entries are loaded.",
          roleName: 'employee',
          providerKind: 'ollama',
          priority: 'high',
          tags: ['smoke', 'crm'],
        },
        {
          title: 'Submit Today Daily Status on SIT-CRM',
          prompt:
            "1. Navigate to /auth/login, verify 'Login Here' heading is visible, fill employee username and password, click 'Sign In', and verify redirect to /user/dashboard.\n2. Click the 'Daily Status' link in the left sidebar and verify navigation to /user/daily_status.\n3. Click the 'Add New Status' button/link and verify navigation to /user/daily_status/add_status.\n4. Leave 'If No Project Assigned' unchecked.\n5. In the 'Project Name' dropdown, select 'SIT - Miscellaneous'.\n6. In the 'Project Activity Name' dropdown, select 'R&D'.\n7. In the 'Task' textarea, fill the task summary.\n8. Leave 'Billing Id' empty.\n9. In the 'Hours' dropdown, select '06', and in the 'Minutes' dropdown, select '40'.\n10. Click the 'Add Status' button (mutates: true) and verify redirect back to /user/daily_status.",
          roleName: 'employee',
          providerKind: 'ollama',
          priority: 'high',
          tags: ['crm', 'daily-status'],
        },
        {
          title: 'Verify employee CRM login and Leads page',
          prompt:
            'Open the login page, sign in as employee using {{secret:employee.username}} and {{secret:employee.password}}, verify redirect to the employee dashboard, then open the Leads module and verify the Leads heading is visible.',
          roleName: 'employee',
          providerKind: 'gemini',
          priority: 'high',
          tags: ['crm'],
        },
        {
          title: 'emplopyee login',
          prompt:
            'verify employee login, on sit crm, make sure logged in user is redirecting on employee dashboard, verify it by seeing daily attendance and activity cards.',
          roleName: 'employee',
          providerKind: 'gemini',
          priority: 'high',
          tags: ['smoke', 'crm'],
        },
      ],
    },
  ]

  for (const site of sites) {
    await ensureWebsite(admin.id, site)
  }

  console.log('Seed completed successfully (idempotent, no duplicates)')
}

main()
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
