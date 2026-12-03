import { INITIAL_WEBSITES, type Website } from './data/websites.mock'
import { INITIAL_CONFIGS, type FullWebsiteConfig } from './data/configs.mock'
import { INITIAL_TASKS, type Task } from './data/tasks.mock'
import { INITIAL_PLANS, type TestPlan, type TestCase, type TestStep } from './data/plans.mock'
import { INITIAL_RUNS, type Run, type StepLog } from './data/runs.mock'
import { INITIAL_MEMBERS, type Member } from './data/users.mock'
import { INITIAL_AUDIT_LOGS, type AuditItem } from './data/audit.mock'
import type { UserRole } from '@/stores/auth.store'
import { paginateArray, type PaginatedResult } from '@/lib/pagination'

const STORAGE_KEYS = {
  websites: 'testing_agent_mock_websites',
  configs: 'testing_agent_mock_configs',
  tasks: 'testing_agent_mock_tasks',
  plans: 'testing_agent_mock_plans',
  runs: 'testing_agent_mock_runs',
  members: 'testing_agent_mock_members_v3',
  auditLogs: 'testing_agent_mock_audit_logs',
}

function loadState<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback
  try {
    const raw =
      localStorage.getItem(key) ||
      localStorage.getItem(key.replace('testing_agent', 'sentinel'))
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}

function saveState<T>(key: string, data: T): void {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(key, JSON.stringify(data))
  } catch {}
}

function getCurrentActor(): { name: string; role: UserRole } {
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem('testing-agent-auth')
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed?.state?.user) {
          return {
            name: parsed.state.user.name || 'Alex Chen',
            role: (parsed.state.user.role || 'admin') as UserRole,
          }
        }
      }
    } catch {}
  }
  return { name: 'Alex Chen', role: 'admin' }
}

export const mockClient = {
  // Websites
  getWebsites: async (): Promise<Website[]> => {
    return loadState(STORAGE_KEYS.websites, INITIAL_WEBSITES)
  },

  getWebsitesPaginated: async (params?: {
    page?: number
    limit?: number
    search?: string
    status?: string
    excludeArchived?: boolean
  }): Promise<PaginatedResult<Website>> => {
    const all = await mockClient.getWebsites()
    const q = (params?.search || '').toLowerCase()
    const filtered = all
      .filter((w) => {
        if (params?.status && params.status !== 'all' && w.status !== params.status) return false
        if (params?.excludeArchived && w.status === 'archived') return false
        if (q && !w.name.toLowerCase().includes(q) && !w.baseUrl.toLowerCase().includes(q)) return false
        return true
      })
      .sort(
        (a, b) =>
          new Date(b.createdAt || b.updatedAt || 0).getTime() -
          new Date(a.createdAt || a.updatedAt || 0).getTime()
      )
    return paginateArray(filtered, params?.page, params?.limit)
  },

  getWebsiteById: async (id: string): Promise<Website | null> => {
    const all = await mockClient.getWebsites()
    return all.find((w) => w.id === id) || null
  },

  createWebsite: async (data: Omit<Website, 'id' | 'createdAt' | 'updatedAt' | 'taskCount'>): Promise<Website> => {
    const all = await mockClient.getWebsites()
    const newSite: Website = {
      ...data,
      id: `web-${Date.now()}`,
      taskCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const updated = [newSite, ...all]
    saveState(STORAGE_KEYS.websites, updated)

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'website.created',
      entity: `${newSite.name} (${newSite.environment.toUpperCase()})`,
      diffPreview: `baseUrl: "${newSite.baseUrl}"\nloginUrl: "${newSite.loginUrl}"\nenvironment: "${newSite.environment}"`,
    })

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_websites_changed'))
    }

    return newSite
  },

  updateWebsite: async (id: string, updates: Partial<Website>): Promise<Website> => {
    const all = await mockClient.getWebsites()
    const idx = all.findIndex((w) => w.id === id)
    if (idx === -1) throw new Error('Website not found')
    all[idx] = { ...all[idx], ...updates, updatedAt: new Date().toISOString() }
    saveState(STORAGE_KEYS.websites, all)

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_websites_changed'))
    }

    return all[idx]
  },

  archiveWebsite: async (id: string): Promise<Website> => {
    return mockClient.updateWebsite(id, { status: 'archived' })
  },

  restoreWebsite: async (id: string): Promise<Website> => {
    return mockClient.updateWebsite(id, { status: 'active' })
  },

  deleteWebsite: async (id: string) => {
    const all = await mockClient.getWebsites()
    saveState(STORAGE_KEYS.websites, all.filter((w) => w.id !== id))
    const allTasks = loadState<Task[]>(STORAGE_KEYS.tasks, INITIAL_TASKS)
    const removedTaskIds = new Set(allTasks.filter((t) => t.websiteId === id).map((t) => t.id))
    saveState(STORAGE_KEYS.tasks, allTasks.filter((t) => t.websiteId !== id))
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_websites_changed'))
    }
    return { deleted: true, id, deletedTasks: removedTaskIds.size, deletedReports: 0 }
  },

  // Configs
  getConfigByWebsiteId: async (websiteId: string): Promise<FullWebsiteConfig> => {
    const allConfigs = loadState(STORAGE_KEYS.configs, INITIAL_CONFIGS)
    return (
      allConfigs[websiteId] || {
        websiteId,
        version: 1,
        roles: [],
        modules: [],
        authFlow: {
          method: 'form',
          usernameSelector: 'input[name="username"]',
          passwordSelector: 'input[name="password"]',
          submitSelector: 'button[type="submit"]',
          successIndicatorSelector: 'body',
          redirectTarget: '/dashboard',
        },
        businessRules: [],
        customInstructions: '',
        credentials: [],
        versions: [{ version: 1, createdAt: new Date().toISOString(), author: 'System', summary: 'Initial blank config' }],
      }
    )
  },

  updateConfig: async (websiteId: string, updates: Partial<FullWebsiteConfig>, customSummary?: string): Promise<FullWebsiteConfig> => {
    const allConfigs = loadState(STORAGE_KEYS.configs, INITIAL_CONFIGS)
    const current = allConfigs[websiteId] || await mockClient.getConfigByWebsiteId(websiteId)
    const newVersion = current.version + 1
    const summaryText = customSummary || 'Updated configuration'
    const updated: FullWebsiteConfig = {
      ...current,
      ...updates,
      version: newVersion,
      versions: [
        {
          version: newVersion,
          title: summaryText,
          category: 'General',
          createdAt: new Date().toISOString(),
          author: 'Admin',
          summary: summaryText,
        },
        ...current.versions,
      ],
    }
    allConfigs[websiteId] = updated
    saveState(STORAGE_KEYS.configs, allConfigs)

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'website.config_updated',
      entity: `${websiteId} (v${newVersion})`,
      diffPreview: `version: ${current.version} → ${newVersion}\nsummary: "${summaryText}"`,
    })

    return updated
  },

  // Tasks
  getTasks: async (filters?: { websiteId?: string }): Promise<Task[]> => {
    const all = loadState(STORAGE_KEYS.tasks, INITIAL_TASKS)
    if (filters?.websiteId) {
      return all.filter((t: Task) => t.websiteId === filters.websiteId)
    }
    return all
  },

  getTasksPaginated: async (params?: {
    page?: number
    limit?: number
    search?: string
    status?: string
    websiteId?: string
    websiteName?: string
  }): Promise<PaginatedResult<Task>> => {
    const all = await mockClient.getTasks()
    const q = (params?.search || '').toLowerCase()
    const filtered = all
      .filter((t) => {
        if (params?.websiteId && params.websiteId !== 'all' && t.websiteId !== params.websiteId) return false
        if (
          params?.websiteName &&
          params.websiteName !== 'all' &&
          t.websiteName !== params.websiteName &&
          t.websiteId !== params.websiteName
        ) {
          return false
        }
        if (params?.status && params.status !== 'all') {
          if (params.status === 'in_review') {
            if (t.status !== 'in_review' && t.status !== 'plan_generated') return false
          } else if (t.status !== params.status) {
            return false
          }
        }
        if (
          q &&
          !t.title.toLowerCase().includes(q) &&
          !(t.displayId || t.id).toLowerCase().includes(q) &&
          !t.websiteName.toLowerCase().includes(q)
        ) {
          return false
        }
        return true
      })
      .sort(
        (a, b) =>
          new Date(b.createdAt || b.updatedAt || 0).getTime() -
          new Date(a.createdAt || a.updatedAt || 0).getTime()
      )
    return paginateArray(filtered, params?.page, params?.limit)
  },

  getTaskById: async (id: string): Promise<Task | null> => {
    const all = await mockClient.getTasks()
    const taskAliasMap: Record<string, string> = {
      'tsk-sso': 'tsk-198',
      'tsk-tracking': 'tsk-201',
      'tsk-filters': 'tsk-199',
      'tsk-rounding': 'tsk-200',
    }
    const resolvedId = taskAliasMap[id] || id
    return all.find((t) => t.id === resolvedId || t.displayId === resolvedId || t.id === id) || null
  },

  createTask: async (data: Omit<Task, 'id' | 'createdAt' | 'updatedAt' | 'status'> & { status?: Task['status'] }): Promise<Task> => {
    const all = await mockClient.getTasks()
    const newTask: Task = {
      ...data,
      id: `task-${Date.now()}`,
      status: data.status || 'draft',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const updated = [newTask, ...all]
    saveState(STORAGE_KEYS.tasks, updated)

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'task.created',
      entity: `${newTask.title} (${newTask.id})`,
      diffPreview: `website: "${newTask.websiteName}"\nrole: "${newTask.role || 'User'}"\npriority: "${newTask.priority || 'P1'}"\nengine: "${newTask.engine || 'ollama'}"`,
    })

    return newTask
  },

  deleteTask: async (id: string): Promise<{ deleted: boolean; id: string; deletedRuns: number }> => {
    const tasks = loadState<Task[]>(STORAGE_KEYS.tasks, INITIAL_TASKS)
    saveState(
      STORAGE_KEYS.tasks,
      tasks.filter((t) => t.id !== id)
    )
    const runsMap = loadState<Record<string, Run>>(STORAGE_KEYS.runs, INITIAL_RUNS)
    let deletedRuns = 0
    for (const [runId, r] of Object.entries(runsMap)) {
      if (r.taskId === id) {
        delete runsMap[runId]
        deletedRuns++
      }
    }
    saveState(STORAGE_KEYS.runs, runsMap)
    return { deleted: true, id, deletedRuns }
  },

  suggestTaskGoal: async (
    data: {
      websiteId?: string
      title: string
      startPath?: string
      currentGoal?: string
    },
    _signal?: AbortSignal
  ): Promise<{ suggestion: string; source: 'ai' | 'fallback' }> => {
    const title = data.title.trim()
    const path = data.startPath?.trim()
    const draft = data.currentGoal?.trim()
    const suggestion = draft
      ? `${draft.replace(/[.]+$/, '')}. Verify happy-path submission, empty/invalid/boundary form validations, error feedback, and expected post-action state${path ? ` starting at ${path}` : ''}.`
      : `Open ${path || 'the home page'} and thoroughly test "${title}". Exercise all inputs, required/format validations, error messages, and confirm the expected outcome and console/network health.`
    return { suggestion, source: 'fallback' }
  },

  // Plans
  getPlans: async (): Promise<TestPlan[]> => {
    const all = loadState<Record<string, TestPlan>>(STORAGE_KEYS.plans, INITIAL_PLANS)
    const unique = new Map<string, TestPlan>()
    for (const [key, plan] of Object.entries(all)) {
      const canonicalKey = key.replace('p-', 'plan-')
      if (!unique.has(canonicalKey) || key.startsWith('plan-')) {
        unique.set(canonicalKey, plan)
      }
    }
    return Array.from(unique.values())
  },

  getPlanById: async (planId: string): Promise<TestPlan | null> => {
    const all = loadState(STORAGE_KEYS.plans, INITIAL_PLANS)
    if (all[planId]) return all[planId]
    const alias = planId.startsWith('p-') ? planId.replace('p-', 'plan-') : planId.replace('plan-', 'p-')
    return all[alias] || null
  },

  generatePlan: async (taskId: string, feedback?: string): Promise<TestPlan> => {
    const task = await mockClient.getTaskById(taskId)
    if (!task) throw new Error('Task not found')

    const allPlans = loadState<Record<string, TestPlan>>(STORAGE_KEYS.plans, INITIAL_PLANS)
    const existingForTask = Object.values(allPlans).filter((p) => p.taskId === taskId)
    const nextVersion = existingForTask.length + 1

    const planId = `plan-${Date.now()}`
    const newPlan: TestPlan = {
      id: planId,
      taskId,
      version: nextVersion,
      status: 'in_review',
      generatedBy: 'ai',
      engine: (task.providerKind === 'gemini' ? 'gemini' : 'ollama') as 'gemini' | 'ollama',
      model: task.model || 'ollama/qwen2.5:14b',
      tokensUsed: 1250,
      createdAt: new Date().toISOString(),
      summary: feedback
        ? `Refined Plan v${nextVersion}: ${feedback.slice(0, 100)}... Includes automated route checks and assertion rules.`
        : `AI compiled Plan v${nextVersion} with 3 atomic test cases for: "${task.title}".`,
      cases: [
        {
          id: `case-${Date.now()}-1`,
          position: 1,
          title: `Verify ${task.websiteName || 'Application'} Entry Point`,
          objective: 'Ensure target route is accessible and loads HTTP 200 without loop',
          expectedOutcome: 'Target page loads with 200 OK.',
          isOptional: false,
          steps: [
            {
              id: `step-${Date.now()}-1`,
              position: 1,
              action: 'Open target application page',
              validationType: 'route_check',
              target: { url: '/' },
              expected: { status: 200 },
            },
          ],
        },
        {
          id: `case-${Date.now()}-2`,
          position: 2,
          title: `Validate Input Controls and Persona State (${task.roleName || task.role || 'User'})`,
          objective: 'Ensure all required fields exist, are interactable, and accept inputs',
          expectedOutcome: 'Form controls are interactable and input state persists.',
          isOptional: false,
          steps: [
            {
              id: `step-${Date.now()}-2`,
              position: 1,
              action: 'Check for essential input elements and form structure',
              validationType: 'form_structure',
              expected: { formPresent: true },
            },
          ],
        },
        {
          id: `case-${Date.now()}-3`,
          position: 3,
          title: `Execute Goal Action: ${task.title}`,
          objective: task.prompt || task.instruction || 'Execute workflow according to configured requirements',
          expectedOutcome: 'Action completes cleanly and issues valid response.',
          isOptional: false,
          steps: [
            {
              id: `step-${Date.now()}-3`,
              position: 1,
              action: 'Execute payload and verify assertion invariants',
              validationType: 'custom',
              expected: { success: true },
            },
          ],
        },
      ],
    }

    allPlans[planId] = newPlan
    saveState(STORAGE_KEYS.plans, allPlans)

    // Update task status and current plan
    await mockClient.updateTask(taskId, {
      status: 'plan_generated',
      currentPlanId: planId,
    })

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_plans_changed'))
      window.dispatchEvent(new CustomEvent('testing_agent_tasks_changed'))
    }

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: feedback ? 'plan.regenerated' : 'plan.generated',
      entity: `${task.title} (v${nextVersion})`,
      diffPreview: `version: ${nextVersion}\ncasesCompiled: ${newPlan.cases.length}\nengine: "${newPlan.engine}/${newPlan.model}"\ndirective: "${feedback || 'Initial compilation from task prompt'}"`,
    })

    return newPlan
  },

  updateTask: async (id: string, updates: Partial<Task>): Promise<Task> => {
    const all = await mockClient.getTasks()
    const idx = all.findIndex((t) => t.id === id)
    if (idx === -1) throw new Error('Task not found')
    all[idx] = { ...all[idx], ...updates, updatedAt: new Date().toISOString() }
    saveState(STORAGE_KEYS.tasks, all)
    return all[idx]
  },

  approvePlan: async (planId: string): Promise<TestPlan> => {
    const allPlans = loadState(STORAGE_KEYS.plans, INITIAL_PLANS)
    const normalizedId = allPlans[planId]
      ? planId
      : allPlans[planId.replace('p-', 'plan-')]
      ? planId.replace('p-', 'plan-')
      : planId
    let plan = allPlans[normalizedId] || allPlans[planId]
    if (!plan) {
      const rawTasks = loadState<Task[]>(STORAGE_KEYS.tasks, INITIAL_TASKS)
      const foundTask = rawTasks.find(
        (t) => t.currentPlanId === planId || t.currentPlanId === normalizedId
      )
      plan = {
        id: planId,
        taskId: foundTask?.id || 'tsk-201',
        version: 1,
        status: 'approved',
        generatedBy: 'ai',
        summary: foundTask?.title || 'Generated Plan',
        createdAt: new Date().toISOString(),
        engine: 'ollama',
        model: 'ollama/qwen2.5:14b',
        cases: [],
      }
    }
    plan.status = 'approved'
    plan.approvedAt = new Date().toISOString()
    plan.approvedById = 'user-current'
    allPlans[planId] = plan
    allPlans[normalizedId] = plan
    saveState(STORAGE_KEYS.plans, allPlans)

    // Update task status safely
    if (plan.taskId) {
      try {
        await mockClient.updateTask(plan.taskId, { status: 'approved' })
      } catch {
        // Safe fallback if taskId is untracked
      }
    }

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'plan.approved',
      entity: `${plan.taskId} (v${plan.version})`,
      diffPreview: `status: "in_review" → "approved"\napprovedBy: "${actor.name}"\nplanId: "${plan.id}"`,
    })

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_plans_changed'))
      window.dispatchEvent(new CustomEvent('testing_agent_tasks_changed'))
    }

    return plan
  },

  deletePlan: async (planId: string): Promise<void> => {
    const allPlans = loadState(STORAGE_KEYS.plans, INITIAL_PLANS)
    delete allPlans[planId]
    saveState(STORAGE_KEYS.plans, allPlans)
  },

  rejectPlan: async (planId: string): Promise<TestPlan> => {
    const allPlans = loadState(STORAGE_KEYS.plans, INITIAL_PLANS)
    const normalizedId = allPlans[planId]
      ? planId
      : allPlans[planId.replace('p-', 'plan-')]
      ? planId.replace('p-', 'plan-')
      : planId
    let plan = allPlans[normalizedId] || allPlans[planId]
    if (!plan) {
      const rawTasks = loadState<Task[]>(STORAGE_KEYS.tasks, INITIAL_TASKS)
      const foundTask = rawTasks.find(
        (t) => t.currentPlanId === planId || t.currentPlanId === normalizedId
      )
      plan = {
        id: planId,
        taskId: foundTask?.id || 'tsk-201',
        version: 1,
        status: 'rejected',
        generatedBy: 'ai',
        summary: foundTask?.title || 'Generated Plan',
        createdAt: new Date().toISOString(),
        engine: 'ollama',
        model: 'ollama/qwen2.5:14b',
        cases: [],
      }
    }
    plan.status = 'rejected'
    plan.rejectedAt = new Date().toISOString()
    plan.rejectedById = 'user-current'
    allPlans[planId] = plan
    allPlans[normalizedId] = plan
    saveState(STORAGE_KEYS.plans, allPlans)

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'plan.rejected',
      entity: `${plan.taskId} (v${plan.version})`,
      diffPreview: `status: "in_review" → "rejected"\nrejectedBy: "${actor.name}"\nplanId: "${plan.id}"`,
    })

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_plans_changed'))
      window.dispatchEvent(new CustomEvent('testing_agent_tasks_changed'))
    }

    return plan
  },

  updatePlanCases: async (planId: string, cases: TestCase[]): Promise<TestPlan> => {
    const allPlans = loadState(STORAGE_KEYS.plans, INITIAL_PLANS)
    const plan = allPlans[planId]
    if (!plan) throw new Error('Plan not found')
    if (plan.status === 'approved') {
      // Lock rule: approved plan cannot be edited directly; creates vN+1
      const newPlanId = `plan-${Date.now()}`
      const newVersion: TestPlan = {
        ...plan,
        id: newPlanId,
        version: plan.version + 1,
        status: 'in_review',
        approvedAt: undefined,
        approvedById: undefined,
        createdAt: new Date().toISOString(),
        cases,
      }
      allPlans[newPlanId] = newVersion
      saveState(STORAGE_KEYS.plans, allPlans)
      await mockClient.updateTask(plan.taskId, { currentPlanId: newPlanId, status: 'plan_generated' })
      return newVersion
    }
    plan.cases = cases
    allPlans[planId] = plan
    saveState(STORAGE_KEYS.plans, allPlans)
    return plan
  },

  // Runs
  getRuns: async (): Promise<Run[]> => {
    const runsMap = loadState(STORAGE_KEYS.runs, INITIAL_RUNS)
    const unique = Array.from(new Map(Object.values(runsMap).map((r: any) => [r.id, r])).values())
    return (unique as Run[]).sort(
      (a: Run, b: Run) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
    )
  },

  getRunsPaginated: async (params?: {
    page?: number
    limit?: number
    search?: string
    status?: string
    websiteId?: string
    websiteName?: string
    taskId?: string
    groupBy?: string
  }): Promise<PaginatedResult<Run>> => {
    const all = await mockClient.getRuns()
    const q = (params?.search || '').toLowerCase()
    const filtered = all
      .filter((r) => {
        if (params?.taskId && r.taskId !== params.taskId) return false
        if (params?.websiteId && params.websiteId !== 'all' && (r as any).websiteId !== params.websiteId) {
          return false
        }
        if (params?.websiteName && params.websiteName !== 'all' && r.websiteName !== params.websiteName) {
          return false
        }
        if (params?.status && params.status !== 'all') {
          if (params.status === 'error') {
            if (r.status !== 'error' && r.status !== 'failed') return false
          } else if (r.status !== params.status) {
            return false
          }
        }
        if (
          q &&
          !r.id.toLowerCase().includes(q) &&
          !r.taskTitle.toLowerCase().includes(q) &&
          !r.websiteName.toLowerCase().includes(q)
        ) {
          return false
        }
        return true
      })
      .sort((a, b) =>
        params?.groupBy === 'task'
          ? a.taskTitle.localeCompare(b.taskTitle)
          : new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
      )
    return paginateArray(filtered, params?.page, params?.limit)
  },

  getRunById: async (id: string): Promise<Run | null> => {
    const runsMap = loadState(STORAGE_KEYS.runs, INITIAL_RUNS)
    return runsMap[id] || null
  },

  triggerRun: async (planId: string): Promise<Run> => {
    const plan = await mockClient.getPlanById(planId)
    if (!plan) throw new Error('Plan not found')
    const foundTask = await mockClient.getTaskById(plan.taskId)
    const task: Task = foundTask || {
      id: plan.taskId || 'tsk-201',
      websiteId: 'web-1',
      websiteName: 'Logistics Portal',
      title: plan.summary || 'Autonomous Test Execution',
      status: 'approved',
      providerKind: 'ollama',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    const runId = `run-${Date.now()}`
    const casesCount = plan.cases?.length || 3
    const simulatedStepLogs: StepLog[] = (plan.cases || []).map((c, idx) => ({
      id: `log-${Date.now()}-${idx + 1}`,
      runId,
      caseId: c.id,
      stepId: c.steps?.[0]?.id || `step-${idx + 1}`,
      caseTitle: c.title,
      action: c.steps?.[0]?.action || c.title,
      validationType: c.steps?.[0]?.validationType || 'route_check',
      status: 'passed' as const,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 250 + idx * 120,
      checkPerformed: c.expectedOutcome || 'Assertion verified successfully.',
      requestSummary: {
        method: 'GET',
        url: c.steps?.[0]?.target?.url || '/',
      },
      responseSummary: {
        statusCode: 200,
      },
    }))
    const totalDuration = simulatedStepLogs.reduce((acc, s) => acc + s.durationMs, 0) || 1420

    const newRun: Run = {
      id: runId,
      planId,
      taskId: task.id,
      taskTitle: task.title,
      websiteName: task.websiteName,
      environment: 'staging',
      runNumber: Math.floor(Math.random() * 900) + 100,
      trigger: 'manual',
      status: 'passed',
      executor: 'http',
      startedAt: new Date().toISOString(),
      durationMs: totalDuration,
      passRate: 100,
      triggeredByName: 'Current User',
      totalCases: casesCount,
      passedCases: casesCount,
      failedCases: 0,
      stepLogs: simulatedStepLogs,
    }

    const runsMap = loadState(STORAGE_KEYS.runs, INITIAL_RUNS)
    runsMap[runId] = newRun
    saveState(STORAGE_KEYS.runs, runsMap)

    await mockClient.updateTask(task.id, {
      status: 'completed',
      lastRunId: runId,
      lastRunPassRate: 100,
    })
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_runs_changed'))
      window.dispatchEvent(new CustomEvent('testing_agent_tasks_changed'))
    }

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'run.executed',
      entity: `${newRun.id} (#${newRun.runNumber})`,
      diffPreview: `task: "${task.title}"\nplan: "${planId}"\nstatus: "passed"\npassRate: 100%\nduration: ${(totalDuration / 1000).toFixed(2)}s`,
    })

    return newRun
  },

  triggerAutonomousRun: async (
    taskId: string,
    body?: { goal?: string; startUrl?: string; maxSteps?: number; maxWallMs?: number; allowDestructive?: boolean; recordVideo?: boolean }
  ): Promise<Run> => {
    const task = await mockClient.getTaskById(taskId)
    const runId = `run-${Date.now()}`
    const newRun: Run = {
      id: runId,
      planId: null,
      taskId,
      taskTitle: task?.title || 'Autonomous Task',
      websiteName: task?.websiteName || 'Target',
      environment: 'staging',
      runNumber: Math.floor(Math.random() * 900) + 100,
      trigger: 'manual',
      mode: 'autonomous',
      goal: body?.goal || task?.prompt || task?.title || 'Autonomous check',
      status: 'passed',
      executor: 'playwright',
      startedAt: new Date().toISOString(),
      durationMs: 1200,
      passRate: 100,
      triggeredByName: 'Current User',
      totalCases: 0,
      passedCases: 0,
      failedCases: 0,
      stepLogs: [],
    }
    const runsMap = loadState(STORAGE_KEYS.runs, INITIAL_RUNS)
    runsMap[runId] = newRun
    saveState(STORAGE_KEYS.runs, runsMap)
    return newRun
  },

  rerunRun: async (id: string): Promise<Run> => {
    const prev = await mockClient.getRunById(id)
    if (!prev) throw new Error('Run not found')
    if (prev.mode === 'autonomous' || !prev.planId) {
      return mockClient.triggerAutonomousRun(prev.taskId, { goal: prev.goal ?? undefined })
    }
    return mockClient.triggerRun(prev.planId)
  },

  deleteRun: async (id: string): Promise<{ deleted: boolean; id: string }> => {
    const runsMap = loadState<Record<string, Run>>(STORAGE_KEYS.runs, INITIAL_RUNS)
    delete runsMap[id]
    saveState(STORAGE_KEYS.runs, runsMap)
    return { deleted: true, id }
  },

  addQaNoteToStepLog: async (runId: string, logId: string, noteText: string, author: string): Promise<Run> => {
    const runsMap = loadState(STORAGE_KEYS.runs, INITIAL_RUNS)
    const run = runsMap[runId]
    if (!run) throw new Error('Run not found')
    const log = run.stepLogs.find((l: StepLog) => l.id === logId)
    if (!log) throw new Error('Step log not found')
    if (!log.qaNotes) log.qaNotes = []
    log.qaNotes.push({
      id: `note-${Date.now()}`,
      author,
      note: noteText,
      createdAt: new Date().toISOString(),
    })
    runsMap[runId] = run
    saveState(STORAGE_KEYS.runs, runsMap)
    return run
  },

  respondToApproval: async (
    runId: string,
    approvalId: string,
    approved: boolean
  ): Promise<{ runId: string; approvalId: string; approved: boolean }> => {
    return { runId, approvalId, approved }
  },

  exportRunPlan: async (
    runId: string,
    options: { includeMutating?: boolean; taskName?: string }
  ): Promise<{
    targetTaskId: string
    planId: string
    plan: any
    keptSteps: number
    droppedSteps: number
    healedSteps: number
    needsReview: boolean
  }> => {
    const runsMap = loadState<Record<string, any>>(STORAGE_KEYS.runs, INITIAL_RUNS)
    const run = runsMap[runId]
    return {
      targetTaskId: run?.taskId || 'task-1',
      planId: `plan-${Date.now()}`,
      plan: { summary: options.taskName || 'Exported Plan', cases: [] },
      keptSteps: 0,
      droppedSteps: 0,
      healedSteps: 0,
      needsReview: false,
    }
  },

  // Members
  getMembers: async (): Promise<Member[]> => {
    return loadState(STORAGE_KEYS.members, INITIAL_MEMBERS)
  },

  getMembersPaginated: async (params?: {
    page?: number
    limit?: number
    search?: string
    role?: string
    actorRole?: UserRole
  }): Promise<PaginatedResult<Member>> => {
    const all = await mockClient.getMembers()
    const q = (params?.search || '').toLowerCase()
    const filtered = all.filter((m) => {
      if (params?.actorRole === 'qa_lead' && m.role !== 'qa_lead' && m.role !== 'qa_engineer') return false
      if (params?.role && params.role !== 'all' && m.role !== params.role) return false
      if (q && !m.name.toLowerCase().includes(q) && !m.email.toLowerCase().includes(q)) return false
      return true
    })
    return paginateArray(filtered, params?.page, params?.limit)
  },

  createMember: async (data: Omit<Member, 'id' | 'lastLogin'>): Promise<Member> => {
    const all = await mockClient.getMembers()
    const newMember: Member = {
      ...data,
      id: `m-${Date.now()}`,
      lastLogin: 'Just now',
    }
    const updated = [newMember, ...all]
    saveState(STORAGE_KEYS.members, updated)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_members_changed'))
    }

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'user.invited',
      entity: `${newMember.name} (${newMember.email})`,
      diffPreview: `role: "${newMember.role}"\nstatus: "${newMember.status}"\ninvitedBy: "${actor.name}"`,
    })

    return newMember
  },

  updateMember: async (id: string, updates: Partial<Member>): Promise<Member> => {
    const all = await mockClient.getMembers()
    const idx = all.findIndex((m) => m.id === id)
    if (idx === -1) throw new Error('Member not found')
    all[idx] = { ...all[idx], ...updates }
    saveState(STORAGE_KEYS.members, all)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_members_changed'))
    }

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: updates.role ? 'user.role_changed' : 'user.updated',
      entity: `${all[idx].name} (${all[idx].email})`,
      diffPreview: Object.entries(updates).map(([k, v]) => `${k}: "${v}"`).join('\n'),
    })

    return all[idx]
  },

  deleteMember: async (id: string): Promise<boolean> => {
    const all = await mockClient.getMembers()
    const target = all.find((m) => m.id === id)
    const updated = all.filter((m) => m.id !== id)
    saveState(STORAGE_KEYS.members, updated)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_members_changed'))
    }

    const actor = getCurrentActor()
    mockClient.createAuditLog({
      actor: actor.name,
      actorRole: actor.role,
      action: 'user.deleted',
      entity: `${target?.name || id} (${target?.email || ''})`,
      diffPreview: `status: "deleted"\nrole: "${target?.role || 'unknown'}"\ndeletedBy: "${actor.name}"`,
    })

    return true
  },

  // Audit Logs
  getAuditLogs: async (userRole?: UserRole): Promise<AuditItem[]> => {
    const all = loadState<AuditItem[]>(STORAGE_KEYS.auditLogs, INITIAL_AUDIT_LOGS)
    if (userRole === 'qa_lead') {
      // QA Lead sees QA Lead and QA Employee activities only (admin activities excluded)
      return all.filter((l) => l.actorRole === 'qa_lead' || l.actorRole === 'qa_engineer')
    }
    // Admin sees all activities (admin, qa_lead, qa_engineer)
    return all
  },

  getAuditLogsPaginated: async (params?: {
    page?: number
    limit?: number
    search?: string
    role?: string
    action?: string
    userRole?: UserRole
  }): Promise<PaginatedResult<AuditItem>> => {
    const scoped = await mockClient.getAuditLogs(params?.userRole)
    const actions = Array.from(new Set(scoped.map((l) => l.action))).sort()
    const q = (params?.search || '').toLowerCase()
    const filtered = scoped.filter((log) => {
      if (params?.role && params.role !== 'all' && log.actorRole !== params.role) return false
      if (params?.action && params.action !== 'all' && log.action !== params.action) return false
      if (
        q &&
        !log.actor.toLowerCase().includes(q) &&
        !log.entity.toLowerCase().includes(q) &&
        !log.action.toLowerCase().includes(q)
      ) {
        return false
      }
      return true
    })
    const res = paginateArray(filtered, params?.page, params?.limit)
    return { ...res, meta: { ...res.meta, actions } }
  },

  createAuditLog: async (log: Omit<AuditItem, 'id' | 'timestamp'>): Promise<AuditItem> => {
    const all = loadState<AuditItem[]>(STORAGE_KEYS.auditLogs, INITIAL_AUDIT_LOGS)
    const now = new Date()
    const formattedTime = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
    const newLog: AuditItem = {
      ...log,
      id: `aud-${Date.now()}`,
      timestamp: formattedTime,
    }
    const updated = [newLog, ...all]
    saveState(STORAGE_KEYS.auditLogs, updated)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('testing_agent_audit_changed'))
    }
    return newLog
  },
}

