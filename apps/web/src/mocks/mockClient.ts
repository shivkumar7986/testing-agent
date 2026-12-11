import { INITIAL_WEBSITES, type Website } from './data/websites.mock'
import { INITIAL_CONFIGS, type FullWebsiteConfig } from './data/configs.mock'
import { INITIAL_TASKS, type Task } from './data/tasks.mock'
import { INITIAL_RUNS, type Run, type StepLog } from './data/runs.mock'
import { INITIAL_MEMBERS, type Member } from './data/users.mock'
import { INITIAL_AUDIT_LOGS, type AuditItem } from './data/audit.mock'
import type { UserRole } from '@/stores/auth.store'
import { paginateArray, type PaginatedResult } from '@/lib/pagination'
import type {
  AiProviderSummary,
  CredentialResponse,
  GeminiModelsResponse,
} from '@testing-agent/shared'

const STORAGE_KEYS = {
  websites: 'testing_agent_mock_websites',
  configs: 'testing_agent_mock_configs',
  tasks: 'testing_agent_mock_tasks',
  runs: 'testing_agent_mock_runs',
  members: 'testing_agent_mock_members_v3',
  auditLogs: 'testing_agent_mock_audit_logs',
  providers: 'testing_agent_mock_providers_v1',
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
          if (t.status !== params.status) return false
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

  updateTask: async (id: string, updates: Partial<Task>): Promise<Task> => {
    const all = await mockClient.getTasks()
    const idx = all.findIndex((t) => t.id === id)
    if (idx === -1) throw new Error('Task not found')
    all[idx] = { ...all[idx], ...updates, updatedAt: new Date().toISOString() }
    saveState(STORAGE_KEYS.tasks, all)
    return all[idx]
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

  triggerAutonomousRun: async (
    taskId: string,
    body?: {
      goal?: string
      startUrl?: string
      maxSteps?: number
      maxWallMs?: number
      allowDestructive?: boolean
      recordVideo?: boolean
      viewport?: 'desktop' | 'tablet' | 'mobile'
      formValidation?: 'auto' | 'always' | 'off'
    }
  ): Promise<Run> => {
    const task = await mockClient.getTaskById(taskId)
    const runId = `run-${Date.now()}`
    const newRun: Run = {
      id: runId,
      taskId,
      taskTitle: task?.title || 'Autonomous Task',
      websiteName: task?.websiteName || 'Target',
      environment: 'staging',
      runNumber: Math.floor(Math.random() * 900) + 100,
      trigger: 'manual',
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
    return mockClient.triggerAutonomousRun(prev.taskId, { goal: prev.goal ?? undefined })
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

  respondToRunCredential: async (
    runId: string,
    requestId: string,
    payload: CredentialResponse
  ): Promise<{ runId: string; requestId: string; action: CredentialResponse['action'] }> => {
    return { runId, requestId, action: payload.action }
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

  // Providers
  getProviders: async (): Promise<AiProviderSummary[]> => {
    const today = new Date().toLocaleDateString('en-CA')
    const midnight = new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() + 1).toISOString()
    const fallback: AiProviderSummary[] = [
      {
        id: 'prov-gemini',
        kind: 'gemini',
        baseUrl: null,
        defaultModel: 'gemini-3.5-flash-lite',
        hasApiKey: true,
        isDefault: true,
        isEnabled: true,
        updatedAt: new Date().toISOString(),
        keys: [
          {
            id: 'key-main',
            role: 'main',
            maskedKey: 'AIza••••••••k3xQ',
            addedAt: new Date().toISOString(),
            usedToday: 842,
            tokensToday: 1240000,
          },
        ],
        usage: {
          dateKey: today,
          totalRequests: 879,
          dailyRequestLimit: 2000,
          totalTokens: 1300000,
          resetsAt: midnight,
        },
      },
      {
        id: 'prov-ollama',
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        defaultModel: 'qwen2.5:14b',
        hasApiKey: false,
        isDefault: false,
        isEnabled: true,
        updatedAt: new Date().toISOString(),
      },
    ]
    return loadState<AiProviderSummary[]>(STORAGE_KEYS.providers, fallback)
  },

  updateProvider: async (kind: 'ollama' | 'gemini', body: Record<string, any>): Promise<AiProviderSummary> => {
    const list = await mockClient.getProviders()
    const next = list.map((p) => (body.isDefault ? { ...p, isDefault: p.kind === kind } : p))
    const idx = next.findIndex((p) => p.kind === kind)
    const cur = next[idx]
    if (kind === 'gemini' && cur) {
      let keys = [...(cur.keys || [])]
      if (Array.isArray(body.removeKeyIds)) {
        const rm = new Set(body.removeKeyIds)
        keys = keys.filter((k) => !rm.has(k.id))
      }
      const mask = (s: string) => (s.length >= 10 ? `${s.slice(0, 4)}••••••••${s.slice(-4)}` : '••••••••')
      const incomingMain = typeof body.mainKey === 'string' ? body.mainKey.trim() : typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
      if (incomingMain) {
        const item = { id: `key-${Date.now()}`, role: 'main' as const, maskedKey: mask(incomingMain), addedAt: new Date().toISOString(), usedToday: 0, tokensToday: 0 }
        if (keys.length === 0) keys.push(item)
        else keys[0] = item
      }
      if (Array.isArray(body.addBackupKeys)) {
        for (const raw of body.addBackupKeys) {
          const trimmed = String(raw || '').trim()
          if (!trimmed) continue
          keys.push({ id: `key-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, role: 'backup', maskedKey: mask(trimmed), addedAt: new Date().toISOString(), usedToday: 0, tokensToday: 0 })
        }
      }
      if (typeof body.promoteKeyId === 'string') {
        const pIdx = keys.findIndex((k) => k.id === body.promoteKeyId)
        if (pIdx > 0) {
          const [promoted] = keys.splice(pIdx, 1)
          keys.unshift(promoted)
        }
      }
      keys = keys.map((k, i) => ({ ...k, role: i === 0 ? 'main' : 'backup' }))
      next[idx] = {
        ...cur,
        ...(body.defaultModel ? { defaultModel: body.defaultModel } : {}),
        ...(body.isDefault !== undefined ? { isDefault: Boolean(body.isDefault) } : {}),
        hasApiKey: keys.length > 0,
        keys,
        updatedAt: new Date().toISOString(),
      }
    } else if (cur) {
      next[idx] = {
        ...cur,
        ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
        ...(body.defaultModel ? { defaultModel: body.defaultModel } : {}),
        ...(body.isDefault !== undefined ? { isDefault: Boolean(body.isDefault) } : {}),
        updatedAt: new Date().toISOString(),
      }
    }
    saveState(STORAGE_KEYS.providers, next)
    return next[idx]
  },

  testProvider: async (kind: 'ollama' | 'gemini', _body?: Record<string, any>) => ({
    ok: true,
    latencyMs: kind === 'gemini' ? 140 : 28,
    detail: 'Connected',
  }),

  getOllamaModels: async (_baseUrl?: string): Promise<string[]> => ['qwen2.5:14b', 'llama3.1:8b', 'mistral:7b'],

  getGeminiModels: async (): Promise<GeminiModelsResponse> => ({
    models: ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
    source: 'live',
  }),

  getProviderUsage: async () => [],
}
