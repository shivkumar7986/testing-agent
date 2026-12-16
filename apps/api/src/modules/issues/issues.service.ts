// CRUD queries, task-draft generation, and status updates for tracked website issues.
// Main entry points: listTrackedIssues, getIssueTaskDraft, updateTrackedIssueStatus.
import { prisma, type Prisma } from '@testing-agent/db'
import {
  TRACKED_ISSUE_STATUSES,
  buildTaskDraftFromIssue,
  type TaskDraftFromIssue,
} from '@testing-agent/shared'
import { AppError } from '../../utils/errors'

// --- Types & Constants ---

export interface ListTrackedIssuesFilters {
  websiteId?: string
  taskId?: string
  status?: string
}

export const TRACKED_ISSUE_LINKED_TASK_SELECT = {
  id: true,
  title: true,
  status: true,
} as const

export const FINDING_TRACKED_ISSUE_SELECT = {
  id: true,
  status: true,
  firstSeenRunNumber: true,
  occurrenceCount: true,
  reopenedCount: true,
  linkedTasks: { select: TRACKED_ISSUE_LINKED_TASK_SELECT },
} as const

const VALID_STATUSES = new Set<string>(TRACKED_ISSUE_STATUSES)

// --- Helpers ---

// Parses a single, comma-separated, or 'active' status query filter into validated status values.
function parseStatusFilter(rawStatus?: string): string[] | null {
  const trimmed = (rawStatus || '').trim().toLowerCase()
  if (!trimmed || trimmed === 'all') return null

  const expanded: string[] = []
  for (const part of trimmed.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === 'active') {
      expanded.push('open', 'regressed')
      continue
    }
    if (!VALID_STATUSES.has(token)) {
      throw new AppError(400, 'VALIDATION_ERROR', `Invalid tracked issue status filter: ${token}`)
    }
    expanded.push(token)
  }

  return expanded.length > 0 ? Array.from(new Set(expanded)) : null
}

// Builds the Prisma filter clause for listing tracked issues across website, task, and status filters.
function buildIssuesWhere(filters: ListTrackedIssuesFilters): Prisma.TrackedIssueWhereInput {
  const where: Prisma.TrackedIssueWhereInput = {}

  const websiteId = (filters.websiteId || '').trim()
  if (websiteId && websiteId !== 'all') {
    where.websiteId = websiteId
  }

  const statuses = parseStatusFilter(filters.status)
  if (statuses) {
    where.status = statuses.length === 1 ? statuses[0] : { in: statuses }
  }

  const taskId = (filters.taskId || '').trim()
  if (taskId && taskId !== 'all') {
    where.OR = [
      { originTaskId: taskId },
      { lastTaskId: taskId },
      { linkedTasks: { some: { id: taskId } } },
    ]
  }

  return where
}

// --- Service Operations ---

// Lists tracked issues ordered by most recently seen, including linked verification tasks.
export async function listTrackedIssues(filters: ListTrackedIssuesFilters = {}) {
  const where = buildIssuesWhere(filters)
  return prisma.trackedIssue.findMany({
    where,
    include: {
      linkedTasks: { select: TRACKED_ISSUE_LINKED_TASK_SELECT },
    },
    orderBy: { lastSeenAt: 'desc' },
  })
}

// Builds a pre-filled verification task draft for a tracked issue, throwing 404 if missing.
export async function getIssueTaskDraft(issueId: string): Promise<TaskDraftFromIssue> {
  const id = (issueId || '').trim()
  if (!id) {
    throw new AppError(404, 'NOT_FOUND', 'Tracked issue not found')
  }

  const issue = await prisma.trackedIssue.findUnique({
    where: { id },
    select: {
      id: true,
      websiteId: true,
      title: true,
      detail: true,
      category: true,
      severity: true,
      normalizedPath: true,
    },
  })
  if (!issue) {
    throw new AppError(404, 'NOT_FOUND', 'Tracked issue not found')
  }

  return buildTaskDraftFromIssue(issue)
}

// Updates a tracked issue status between 'open' and 'ignored' and returns the updated issue.
export async function updateTrackedIssueStatus(issueId: string, status: 'open' | 'ignored') {
  const id = (issueId || '').trim()
  if (!id) {
    throw new AppError(404, 'NOT_FOUND', 'Tracked issue not found')
  }

  const existing = await prisma.trackedIssue.findUnique({
    where: { id },
    select: { id: true, status: true },
  })
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Tracked issue not found')
  }

  // Clear stale fix timestamps when a user manually reopens a fixed issue
  const clearFixedMeta = status === 'open' && existing.status === 'fixed'

  return prisma.trackedIssue.update({
    where: { id },
    data: {
      status,
      ...(clearFixedMeta ? { fixedInRunId: null, fixedInRunNumber: null, fixedAt: null } : {}),
    },
    include: {
      linkedTasks: { select: TRACKED_ISSUE_LINKED_TASK_SELECT },
    },
  })
}

export const issuesService = {
  listTrackedIssues,
  getIssueTaskDraft,
  updateTrackedIssueStatus,
}
