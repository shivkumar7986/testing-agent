import { mockClient } from '@/mocks/mockClient'
import { useAuthStore, type UserRole } from '@/stores/auth.store'
import type { PaginatedResult, PaginationMeta } from '@/lib/pagination'
import type { Website } from '@/mocks/data/websites.mock'
import type { Task } from '@/mocks/data/tasks.mock'
import type { Run } from '@/mocks/data/runs.mock'
import type { Member } from '@/mocks/data/users.mock'
import type { AuditItem } from '@/mocks/data/audit.mock'

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1'
const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS === 'true'

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string | undefined,
    message: string,
    public details?: unknown
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

let refreshInFlight: Promise<boolean> | null = null
export function refreshSession(): Promise<boolean> {
  refreshInFlight ??= (async () => {
    try {
      const r = await fetch(`${API_BASE}/auth/refresh`, { method: 'POST', credentials: 'include' })
      if (!r.ok) return false
      const { data } = await r.json()
      useAuthStore.getState().setAuth(data.user, data.accessToken)
      return true
    } catch {
      return false
    }
  })().finally(() => {
    refreshInFlight = null
  })
  return refreshInFlight
}

async function requestEnvelope<T>(
  path: string,
  init?: RequestInit,
  retried = false
): Promise<{ data: T; meta?: PaginationMeta }> {
  const { accessToken, clearAuth } = useAuthStore.getState()
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (accessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${accessToken}`)
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers,
  })

  if (res.status === 401 && path !== '/auth/login' && path !== '/auth/refresh') {
    if (!retried && (await refreshSession())) {
      return requestEnvelope<T>(path, init, true)
    }
    clearAuth()
    if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
      window.location.href = '/login'
    }
    throw new ApiError(401, 'SESSION_EXPIRED', 'Session expired')
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new ApiError(
      res.status,
      body?.error?.code,
      body?.error?.message || `HTTP ${res.status}`,
      body?.error?.details
    )
  }

  if (res.status === 204) return { data: undefined as T }
  const text = await res.text()
  if (!text) return { data: undefined as T }
  return JSON.parse(text) as { data: T; meta?: PaginationMeta }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await requestEnvelope<T>(path, init)
  return res.data
}

function buildQuery(params: Record<string, unknown>): string {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    qs.set(k, String(v))
  }
  const str = qs.toString()
  return str ? `?${str}` : ''
}

async function requestPaginated<T>(
  path: string,
  params: Record<string, unknown> = {}
): Promise<PaginatedResult<T>> {
  const page = Number(params.page) || 1
  const limit = Number(params.limit) || 10
  const res = await requestEnvelope<T[]>(`${path}${buildQuery({ ...params, page, limit })}`)
  const items = Array.isArray(res.data) ? res.data : []
  const meta: PaginationMeta = res.meta || {
    total: items.length,
    page,
    limit,
    pageSize: limit,
    totalPages: 1,
  }
  return { items, meta }
}

type JobState = 'queued' | 'active' | 'completed' | 'failed' | 'cancelled'
interface JobStatus {
  state: JobState
  stage?: string
  error?: string
  errorCode?: string
  returnvalue?: { planId?: string }
}

function abortError() {
  return new DOMException('Plan generation cancelled', 'AbortError')
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const onAbort = () => {
      clearTimeout(t)
      reject(abortError())
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function cancelJobOnServer(jobId: string) {
  await request(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }).catch(() => { })
}

async function waitForJob(
  jobId: string,
  {
    signal,
    deadlineMs = 200_000,
    onStage,
  }: { signal?: AbortSignal; deadlineMs?: number; onStage?: (stage: string) => void } = {}
): Promise<{ planId: string }> {
  const start = Date.now()
  let delay = 1000
  let consecutiveErrors = 0
  try {
    while (Date.now() - start < deadlineMs) {
      await sleep(delay, signal)
      delay = Math.min(delay * 1.3, 3000)

      let job: JobStatus
      try {
        job = await request<JobStatus>(`/jobs/${encodeURIComponent(jobId)}`, { signal })
        consecutiveErrors = 0
      } catch (e: any) {
        if (e?.name === 'AbortError') throw e
        if (e?.status === 404) {
          throw new Error('Generation job was lost (server restarted?). Please retry.')
        }
        if (++consecutiveErrors >= 4) throw e
        continue
      }

      if (job.stage) onStage?.(job.stage)
      if (job.state === 'completed') {
        if (job.returnvalue?.planId) return { planId: job.returnvalue.planId }
        throw new Error('Generation finished without a plan.')
      }
      if (job.state === 'cancelled') throw abortError()
      if (job.state === 'failed') throw new Error(job.error || 'AI plan compilation failed.')
    }
    throw new Error('Plan generation timed out')
  } catch (e: any) {
    if (e?.name === 'AbortError' || e?.message === 'Plan generation timed out') {
      await cancelJobOnServer(jobId)
    }
    throw e
  }
}

const realClient = {
  // Auth
  login: (email: string, password: string) =>
    request<{ user: any; sessionId: string; accessToken: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),

  // Websites
  getWebsites: () => request<any[]>('/websites'),
  getWebsitesPaginated: (params?: {
    page?: number
    limit?: number
    search?: string
    status?: string
    excludeArchived?: boolean
  }) => requestPaginated<Website>('/websites', params || {}),
  getWebsiteById: (id: string) => request<any>(`/websites/${id}`),
  createWebsite: (data: any) => request<any>('/websites', { method: 'POST', body: JSON.stringify(data) }),
  updateWebsite: (id: string, updates: any) =>
    request<any>(`/websites/${id}`, { method: 'PATCH', body: JSON.stringify(updates) }),
  archiveWebsite: (id: string) => request<any>(`/websites/${id}/archive`, { method: 'POST' }),
  restoreWebsite: (id: string) => request<any>(`/websites/${id}/restore`, { method: 'POST' }),
  deleteWebsite: (id: string) =>
    request<{ deleted: boolean; id: string; deletedTasks: number; deletedReports: number }>(
      `/websites/${id}`,
      { method: 'DELETE' }
    ),

  // Configs
  getConfigByWebsiteId: (websiteId: string) => request<any>(`/websites/${websiteId}/config`),
  updateConfig: (websiteId: string, updates: any, summary?: string) =>
    request<any>(`/websites/${websiteId}/config`, {
      method: 'PUT',
      body: JSON.stringify({ ...updates, summary }),
    }),
  upsertCredential: (websiteId: string, roleId: string, username: string, password: string) =>
    request<any>(`/websites/${websiteId}/credentials/${roleId}`, {
      method: 'PUT',
      body: JSON.stringify({ username, password }),
    }),
  deleteCredential: (websiteId: string, roleId: string) =>
    request<any>(`/websites/${websiteId}/credentials/${roleId}`, {
      method: 'DELETE',
    }),

  // Tasks
  getTasks: (filters?: { websiteId?: string }) =>
    request<any[]>(filters?.websiteId ? `/tasks?websiteId=${encodeURIComponent(filters.websiteId)}` : '/tasks'),
  getTasksPaginated: (params?: {
    page?: number
    limit?: number
    search?: string
    status?: string
    websiteId?: string
    websiteName?: string
  }) => requestPaginated<Task>('/tasks', params || {}),
  getTaskById: (id: string) => request<any>(`/tasks/${id}`),
  createTask: (data: any) => request<any>('/tasks', { method: 'POST', body: JSON.stringify(data) }),
  updateTask: (id: string, updates: any) =>
    request<any>(`/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(updates) }),
  deleteTask: (id: string) =>
    request<{ deleted: boolean; id: string; deletedRuns: number }>(`/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  suggestTaskGoal: (
    data: {
      websiteId?: string
      title: string
      startPath?: string
      currentGoal?: string
    },
    signal?: AbortSignal
  ) =>
    request<{ suggestion: string; source: 'ai' | 'fallback' }>('/tasks/suggest-goal', {
      method: 'POST',
      body: JSON.stringify(data),
      signal,
    }),

  // Plans
  getPlans: () => request<any[]>('/plans'),
  getPlansByTask: (taskId: string) => request<any[]>(`/tasks/${encodeURIComponent(taskId)}/plans`),
  getPlanById: (planId: string) => request<any>(`/plans/${encodeURIComponent(planId)}`),
  generatePlan: async (
    taskId: string,
    feedback?: string,
    opts?: {
      providerKind?: string
      model?: string
      strategy?: string
      signal?: AbortSignal
      onStage?: (stage: string) => void
    }
  ) => {
    const res = await request<{ jobId: string; generationId: string }>(
      `/tasks/${encodeURIComponent(taskId)}/plans/generate`,
      {
        method: 'POST',
        signal: opts?.signal,
        body: JSON.stringify({
          feedback,
          providerKind: opts?.providerKind,
          model: opts?.model,
          strategy: opts?.strategy,
        }),
      }
    )
    const { planId } = await waitForJob(res.jobId, { signal: opts?.signal, onStage: opts?.onStage })
    return request<any>(`/plans/${encodeURIComponent(planId)}`, { signal: opts?.signal })
  },
  regeneratePlan: async (
    planId: string,
    feedback?: string,
    opts?: {
      providerKind?: string
      model?: string
      strategy?: string
      signal?: AbortSignal
      onStage?: (stage: string) => void
    }
  ) => {
    const res = await request<{ jobId: string; generationId: string }>(
      `/plans/${encodeURIComponent(planId)}/regenerate`,
      {
        method: 'POST',
        signal: opts?.signal,
        body: JSON.stringify({
          feedback,
          providerKind: opts?.providerKind,
          model: opts?.model,
          strategy: opts?.strategy,
        }),
      }
    )
    const { planId: nextPlanId } = await waitForJob(res.jobId, { signal: opts?.signal, onStage: opts?.onStage })
    return request<any>(`/plans/${encodeURIComponent(nextPlanId)}`, { signal: opts?.signal })
  },
  approvePlan: (planId: string) => request<any>(`/plans/${planId}/approve`, { method: 'POST' }),
  rejectPlan: (planId: string, reason?: string) =>
    request<any>(`/plans/${planId}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),
  deletePlan: (planId: string) => request<void>(`/plans/${planId}`, { method: 'DELETE' }),
  updatePlanCases: (planId: string, cases: any[]) =>
    request<any>(`/plans/${planId}/cases`, { method: 'PATCH', body: JSON.stringify({ cases }) }),

  // Runs
  getRuns: () => request<any[]>('/runs'),
  getRunsPaginated: (params?: {
    page?: number
    limit?: number
    search?: string
    status?: string
    websiteId?: string
    websiteName?: string
    taskId?: string
    groupBy?: string
  }) => requestPaginated<Run>('/runs', params || {}),
  getRunById: (id: string) => request<any>(`/runs/${id}`),
  triggerRun: (planId: string) => request<any>(`/plans/${planId}/runs`, { method: 'POST' }),
  triggerAutonomousRun: (
    taskId: string,
    body?: { goal?: string; startUrl?: string; maxSteps?: number; maxWallMs?: number; allowDestructive?: boolean; recordVideo?: boolean }
  ) =>
    request<any>(`/tasks/${encodeURIComponent(taskId)}/autonomous-runs`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),
  rerunRun: (id: string) => request<any>(`/runs/${encodeURIComponent(id)}/rerun`, { method: 'POST' }),
  deleteRun: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/runs/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  cancelRun: (id: string) => request<any>(`/runs/${id}/cancel`, { method: 'POST' }),
  respondToApproval: (runId: string, approvalId: string, approved: boolean) =>
    request<{ runId: string; approvalId: string; approved: boolean }>(
      `/runs/${runId}/approvals/${approvalId}`,
      { method: 'POST', body: JSON.stringify({ approved }) }
    ),
  exportRunPlan: (
    runId: string,
    options: { includeMutating?: boolean; taskName?: string }
  ) =>
    request<{
      targetTaskId: string
      planId: string
      plan: any
      keptSteps: number
      droppedSteps: number
      healedSteps: number
      needsReview: boolean
    }>(`/runs/${runId}/export-plan`, {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  addQaNoteToStepLog: (_runId: string, logId: string, note: string) =>
    request<any>(`/step-logs/${logId}/notes`, { method: 'POST', body: JSON.stringify({ note }) }),

  // Members
  getMembers: () => request<any[]>('/users'),
  getMembersPaginated: (params?: {
    page?: number
    limit?: number
    search?: string
    role?: string
    actorRole?: UserRole
  }) => requestPaginated<Member>('/users', params || {}),
  createMember: (data: any) => request<any>('/users', { method: 'POST', body: JSON.stringify(data) }),
  updateMember: (id: string, updates: any) =>
    request<any>(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(updates) }),
  deleteMember: (id: string) => request<any>(`/users/${id}`, { method: 'PATCH', body: JSON.stringify({ isActive: false }) }),

  // Audit Logs
  getAuditLogs: (_userRole?: UserRole) => request<any[]>('/audit'),
  getAuditLogsPaginated: (params?: {
    page?: number
    limit?: number
    search?: string
    role?: string
    action?: string
    userRole?: UserRole
  }) => requestPaginated<AuditItem>('/audit', params || {}),
  createAuditLog: async () => null,

  // Providers
  getProviders: () => request<any[]>('/providers'),
  updateProvider: (kind: 'ollama' | 'gemini', body: any) =>
    request<any>(`/providers/${kind}`, { method: 'PUT', body: JSON.stringify(body) }),
  testProvider: (kind: 'ollama' | 'gemini') =>
    request<{ ok: boolean; latencyMs: number; detail?: string }>(`/providers/${kind}/test`, { method: 'POST' }),
  getOllamaModels: () => request<string[]>('/providers/ollama/models'),
  getProviderUsage: () => request<any[]>('/providers/usage'),

  // Workspace Settings & API Tokens
  getSettings: () => request<Record<string, any>>('/settings'),
  updateSettings: (body: Record<string, any>) =>
    request<any>('/settings', { method: 'PUT', body: JSON.stringify(body) }),
  getTokens: () => request<any[]>('/tokens'),
  createToken: (label: string) =>
    request<any>('/tokens', { method: 'POST', body: JSON.stringify({ label }) }),
  revokeToken: (id: string) => request<any>(`/tokens/${id}`, { method: 'DELETE' }),
}

export const apiClient = (USE_MOCKS ? mockClient : realClient) as typeof mockClient
