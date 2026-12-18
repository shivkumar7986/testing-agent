// Typed REST API client and mock fallback wrapper for the web app.
// Main entry points: apiClient, fetchTrackedIssues, fetchIssueTaskDraft, updateTrackedIssueStatus.
import { mockClient } from '@/mocks/mockClient'
import { useAuthStore, type UserRole } from '@/stores/auth.store'
import type { PaginatedResult, PaginationMeta } from '@/lib/pagination'
import type { Website } from '@/mocks/data/websites.mock'
import type { Task } from '@/mocks/data/tasks.mock'
import type { Run } from '@/mocks/data/runs.mock'
import type { Member } from '@/mocks/data/users.mock'
import type { AuditItem } from '@/mocks/data/audit.mock'
import {
  buildTaskDraftFromIssue,
  type AiProviderSummary,
  type CredentialResponse,
  type GeminiModelsResponse,
  type OtpResponse,
  type TaskDraftFromIssue,
  type TrackedIssueDto,
} from '@testing-agent/shared'

import { getApiBaseUrl } from '@/lib/apiBase'

// --- Types & Constants ---

export interface TrackedIssuesQueryParams {
  websiteId?: string
  taskId?: string
  status?: string
}

export interface CreateTaskPayload {
  websiteId: string
  websiteName?: string
  title: string
  prompt?: string
  instruction?: string
  roleId?: string | null
  role?: string | null
  roleName?: string
  providerKind?: 'ollama' | 'gemini' | 'hybrid'
  engine?: string
  model?: string | null
  priority?: 'high' | 'medium' | 'low' | 'P0' | 'P1' | 'P2' | 'P3'
  tags?: string[]
  autonomousConfig?: Record<string, any> | null
  sourceIssueId?: string | null
  status?: Task['status']
}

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
      const r = await fetch(`${getApiBaseUrl()}/auth/refresh`, { method: 'POST', credentials: 'include' })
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

async function authorizedFetch(
  path: string,
  init?: RequestInit,
  retried = false
): Promise<Response> {
  const { accessToken, clearAuth } = useAuthStore.getState()
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (accessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${accessToken}`)
  }

  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    credentials: 'include',
    headers,
  })

  if (res.status === 401 && path !== '/auth/login' && path !== '/auth/refresh') {
    if (!retried && (await refreshSession())) {
      return authorizedFetch(path, init, true)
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

  return res
}

async function requestEnvelope<T>(
  path: string,
  init?: RequestInit
): Promise<{ data: T; meta?: PaginationMeta }> {
  const res = await authorizedFetch(path, init)
  if (res.status === 204) return { data: undefined as T }
  const text = await res.text()
  if (!text) return { data: undefined as T }
  return JSON.parse(text) as { data: T; meta?: PaginationMeta }
}

function extractFilenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback
  const utfMatch = header.match(/filename\*=UTF-8''([^;]+)/i)
  if (utfMatch?.[1]) return decodeURIComponent(utfMatch[1].trim())
  const quotedMatch = header.match(/filename="([^"]+)"/i)
  if (quotedMatch?.[1]) return quotedMatch[1].trim()
  const plainMatch = header.match(/filename=([^;]+)/i)
  if (plainMatch?.[1]) return plainMatch[1].trim()
  return fallback
}

async function requestBlob(
  path: string,
  fallbackFilename: string
): Promise<{ blob: Blob; filename: string }> {
  const res = await authorizedFetch(path, { method: 'GET' })
  const filename = extractFilenameFromHeader(
    res.headers.get('content-disposition'),
    fallbackFilename
  )
  return { blob: await res.blob(), filename }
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
  createTask: (data: CreateTaskPayload) =>
    request<any>('/tasks', { method: 'POST', body: JSON.stringify(data) }),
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

  // Runs
  getRuns: () => request<any[]>('/runs'),
  exportRunExcel: (runId: string) =>
    requestBlob(
      `/reports/${encodeURIComponent(runId)}/export?format=xlsx`,
      `run-${runId}-qa-report.xlsx`
    ),
  compareRuns: (runAId: string, runBId: string) =>
    request<{
      runA: Run
      runB: Run
      diffs: Array<{
        stepId: string
        checkPerformed: string
        statusA: string
        statusB: string
        durationMsA: number | null
        durationMsB: number | null
        durationDeltaMs: number | null
        changed: boolean
      }>
      checklistDiffs?: Array<{
        id: string
        title: string
        statusA: string
        statusB: string
        changed: boolean
      }>
    }>('/reports/compare', {
      method: 'POST',
      body: JSON.stringify({ runAId, runBId }),
    }),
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
  getRunById: (id: string) => request<Run>(`/runs/${id}`),
  triggerAutonomousRun: (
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
  respondToRunCredential: (runId: string, requestId: string, payload: CredentialResponse) =>
    request<{ runId: string; requestId: string; action: CredentialResponse['action'] }>(
      `/runs/${encodeURIComponent(runId)}/credentials/${encodeURIComponent(requestId)}`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  respondToRunOtp: (runId: string, requestId: string, payload: OtpResponse) =>
    request<{ runId: string; requestId: string; action: OtpResponse['action'] }>(
      `/runs/${encodeURIComponent(runId)}/otp/${encodeURIComponent(requestId)}`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  addQaNoteToStepLog: (_runId: string, logId: string, note: string) =>
    request<any>(`/step-logs/${logId}/notes`, { method: 'POST', body: JSON.stringify({ note }) }),

  // Tracked Issues
  fetchTrackedIssues: (params: TrackedIssuesQueryParams = {}) =>
    request<TrackedIssueDto[]>(`/issues${buildQuery(params as Record<string, unknown>)}`),
  fetchIssueTaskDraft: (issueId: string) =>
    request<TaskDraftFromIssue>(`/issues/${encodeURIComponent(issueId)}/task-draft`),
  updateTrackedIssueStatus: (issueId: string, status: 'open' | 'ignored') =>
    request<TrackedIssueDto>(`/issues/${encodeURIComponent(issueId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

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
  getProviders: () => request<AiProviderSummary[]>('/providers'),
  updateProvider: (kind: 'ollama' | 'gemini', body: Record<string, any>) =>
    request<AiProviderSummary>(`/providers/${kind}`, { method: 'PUT', body: JSON.stringify(body) }),
  testProvider: (kind: 'ollama' | 'gemini', body?: Record<string, any>) =>
    request<{ ok: boolean; latencyMs: number; detail?: string }>(`/providers/${kind}/test`, {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  getOllamaModels: (baseUrl?: string) =>
    request<string[]>(
      `/providers/ollama/models${baseUrl ? `?baseUrl=${encodeURIComponent(baseUrl)}` : ''}`
    ),
  getGeminiModels: () => request<GeminiModelsResponse>('/providers/gemini/models'),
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

const mockFallbackClient = {
  ...mockClient,
  createTask: (data: CreateTaskPayload) =>
    mockClient.createTask({
      ...data,
      websiteName: data.websiteName || 'Target Website',
      roleId: data.roleId ?? undefined,
      role: data.role ?? undefined,
      model: data.model ?? undefined,
    }),
  fetchTrackedIssues: async (_params: TrackedIssuesQueryParams = {}): Promise<TrackedIssueDto[]> =>
    [],
  fetchIssueTaskDraft: async (issueId: string): Promise<TaskDraftFromIssue> =>
    buildTaskDraftFromIssue({
      id: issueId,
      websiteId: '',
      title: 'Reported Issue',
      detail: '',
      category: 'functional',
      severity: 'major',
      normalizedPath: '/',
    }),
  updateTrackedIssueStatus: async (
    issueId: string,
    status: 'open' | 'ignored'
  ): Promise<TrackedIssueDto> => {
    const now = new Date().toISOString()
    return {
      id: issueId,
      websiteId: '',
      originTaskId: null,
      lastTaskId: null,
      fingerprint: '',
      category: 'functional',
      severity: 'major',
      title: 'Tracked issue',
      detail: '',
      normalizedPath: '/',
      status,
      occurrenceCount: 1,
      reopenedCount: 0,
      firstSeenRunId: null,
      firstSeenRunNumber: null,
      firstSeenAt: now,
      lastSeenRunId: null,
      lastSeenRunNumber: null,
      lastSeenAt: now,
      fixedInRunId: null,
      fixedInRunNumber: null,
      fixedAt: null,
      createdAt: now,
      updatedAt: now,
      linkedTasks: [],
    }
  },
  compareRuns: async (runAId: string, runBId: string) => {
    const [runA, runB] = await Promise.all([
      mockClient.getRunById(runAId),
      mockClient.getRunById(runBId),
    ])
    if (!runA || !runB) throw new Error('One or both runs not found')
    const mapB = new Map(runB.stepLogs.map((s) => [s.stepId, s]))
    const diffs = runA.stepLogs.map((stepA) => {
      const stepB = mapB.get(stepA.stepId)
      return {
        stepId: stepA.stepId,
        checkPerformed: stepA.checkPerformed || stepA.action || stepA.stepId,
        statusA: stepA.status,
        statusB: stepB?.status ?? 'missing',
        durationMsA: stepA.durationMs,
        durationMsB: stepB?.durationMs ?? null,
        durationDeltaMs: stepB ? stepB.durationMs - stepA.durationMs : null,
        changed: stepA.status !== stepB?.status,
      }
    })
    return {
      runA,
      runB,
      diffs,
      checklistDiffs: [] as Array<{
        id: string
        title: string
        statusA: string
        statusB: string
        changed: boolean
      }>,
    }
  },
  respondToRunOtp: async (
    runId: string,
    requestId: string,
    payload: OtpResponse
  ): Promise<{ runId: string; requestId: string; action: OtpResponse['action'] }> => ({
    runId,
    requestId,
    action: payload.action,
  }),
  exportRunExcel: async (_runId: string): Promise<{ blob: Blob; filename: string }> => {
    throw new ApiError(501, 'MOCK_UNSUPPORTED', 'Excel export requires the live API server')
  },
}

export const apiClient = (USE_MOCKS ? mockFallbackClient : realClient) as typeof mockFallbackClient

// --- Tracked Issue Helpers ---

// Fetches tracked issues filtered by optional websiteId, taskId, or status.
export function fetchTrackedIssues(
  params: TrackedIssuesQueryParams = {}
): Promise<TrackedIssueDto[]> {
  return apiClient.fetchTrackedIssues(params)
}

// Fetches a pre-filled verification task draft derived from a tracked issue.
export function fetchIssueTaskDraft(issueId: string): Promise<TaskDraftFromIssue> {
  return apiClient.fetchIssueTaskDraft(issueId)
}

// Updates a tracked issue status between open and ignored.
export function updateTrackedIssueStatus(
  issueId: string,
  status: 'open' | 'ignored'
): Promise<TrackedIssueDto> {
  return apiClient.updateTrackedIssueStatus(issueId, status)
}
