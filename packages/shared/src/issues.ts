// Shared contracts, browser-safe fingerprinting helpers, and task-draft builders for tracked issues.
// Edit this file when changing issue lifecycle states, normalization rules, or issue-to-task drafts.
import { z } from 'zod'

// --- Constants & Schemas ---

export const TRACKED_ISSUE_STATUSES = ['open', 'fixed', 'regressed', 'ignored'] as const
export const TrackedIssueStatusSchema = z.enum(TRACKED_ISSUE_STATUSES)
export type TrackedIssueStatus = z.infer<typeof TrackedIssueStatusSchema>

export const FINDING_LIFECYCLE_TAGS = ['new', 'recurring', 'regressed'] as const
export const FindingLifecycleTagSchema = z.enum(FINDING_LIFECYCLE_TAGS)
export type FindingLifecycleTag = z.infer<typeof FindingLifecycleTagSchema>

// Exclude noisy info-level findings from cross-run issue tracking while keeping them in raw run findings
export const TRACKABLE_ISSUE_SEVERITIES = ['critical', 'major', 'minor'] as const
export const TrackableIssueSeveritySchema = z.enum(TRACKABLE_ISSUE_SEVERITIES)
export type TrackableIssueSeverity = z.infer<typeof TrackableIssueSeveritySchema>

export const FixedIssueSnapshotSchema = z.object({
  issueId: z.string(),
  title: z.string(),
  category: z.string(),
  severity: z.string(),
  normalizedPath: z.string(),
  firstSeenRunNumber: z.number().int().nullable(),
  occurrenceCount: z.number().int().nonnegative(),
})
export type FixedIssueSnapshot = z.infer<typeof FixedIssueSnapshotSchema>

export const IssueDeltaSummarySchema = z.object({
  newCount: z.number().int().nonnegative(),
  recurringCount: z.number().int().nonnegative(),
  regressedCount: z.number().int().nonnegative(),
  fixedCount: z.number().int().nonnegative(),
  openTotal: z.number().int().nonnegative(),
  fixedIssues: z.array(FixedIssueSnapshotSchema).default([]),
})
export type IssueDeltaSummary = z.infer<typeof IssueDeltaSummarySchema>

export const TrackedIssueLinkedTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
})
export type TrackedIssueLinkedTask = z.infer<typeof TrackedIssueLinkedTaskSchema>

export const TrackedIssueDtoSchema = z.object({
  id: z.string(),
  websiteId: z.string(),
  originTaskId: z.string().nullable(),
  lastTaskId: z.string().nullable(),
  fingerprint: z.string(),
  category: z.string(),
  severity: z.string(),
  title: z.string(),
  detail: z.string(),
  normalizedPath: z.string(),
  status: TrackedIssueStatusSchema,
  occurrenceCount: z.number().int().nonnegative(),
  reopenedCount: z.number().int().nonnegative(),
  firstSeenRunId: z.string().nullable(),
  firstSeenRunNumber: z.number().int().nullable(),
  firstSeenAt: z.string(),
  lastSeenRunId: z.string().nullable(),
  lastSeenRunNumber: z.number().int().nullable(),
  lastSeenAt: z.string(),
  fixedInRunId: z.string().nullable(),
  fixedInRunNumber: z.number().int().nullable(),
  fixedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  linkedTasks: z.array(TrackedIssueLinkedTaskSchema).optional(),
})
export type TrackedIssueDto = z.infer<typeof TrackedIssueDtoSchema>

export const UpdateTrackedIssueSchema = z.object({
  status: z.enum(['open', 'ignored']),
})
export type UpdateTrackedIssueInput = z.infer<typeof UpdateTrackedIssueSchema>

export interface TaskDraftFromIssue {
  websiteId: string
  sourceIssueId: string
  title: string
  prompt: string
  startPath: string
  priority: 'high' | 'medium' | 'low'
}

export interface IssueFingerprintInput {
  category: string
  normalizedPath: string
  title: string
  detail?: string | null
}

export interface IssueDraftSource {
  id: string
  websiteId: string
  title: string
  detail?: string | null
  category: string
  severity: string
  normalizedPath: string
}

// --- Normalization Constants ---

const STABLE_QUERY_PARAMS = new Set(['tab', 'view', 'section', 'mode', 'type'])

const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OBJECT_ID_SEGMENT_RE = /^[0-9a-f]{24}$/i
const NUMERIC_SEGMENT_RE = /^\d+$/

const ORIGIN_RE = /https?:\/\/[^\s/]+/gi
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/gi
const UUID_INLINE_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const OBJECT_ID_INLINE_RE = /\b[0-9a-f]{24}\b/gi
const QA_SUFFIX_RE = /\bqa[a-z0-9]{4}\d{3}\b/gi
const AGENT_ID_RE = /\be\d+\b/gi

// Quad-lane FNV-1a seeds for a browser-safe 128-bit fingerprint (no node:crypto dependency)
const HASH_SEEDS = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35] as const
const FNV_PRIME = 0x01000193

const DETAIL_FINGERPRINT_MAX_LEN = 160
const DRAFT_TITLE_MAX_LEN = 90
const DRAFT_TITLE_PREFIX = 'Verify Fix: '

// --- Helpers ---

// Checks whether a finding severity should be tracked across runs (excludes info-level items).
export function isTrackableSeverity(severity: string): boolean {
  if (!severity) return false
  return (TRACKABLE_ISSUE_SEVERITIES as readonly string[]).includes(severity.trim().toLowerCase())
}

// Replaces UUID, 24-char ObjectId, and numeric path segments with a canonical :id placeholder.
function normalizePathSegment(segment: string): string {
  if (!segment) return ''
  if (UUID_SEGMENT_RE.test(segment)) return ':id'
  if (OBJECT_ID_SEGMENT_RE.test(segment)) return ':id'
  if (NUMERIC_SEGMENT_RE.test(segment)) return ':id'
  return segment
}

// Keeps only view-selecting query parameters in deterministic alphabetical order.
function extractStableQuery(searchParams: URLSearchParams): string {
  const kept: Array<[string, string]> = []

  for (const [rawKey, rawValue] of Array.from(searchParams.entries())) {
    const key = rawKey.trim().toLowerCase()
    if (!STABLE_QUERY_PARAMS.has(key)) continue
    const value = rawValue.trim().toLowerCase()
    if (!value) continue
    kept.push([key, value])
  }

  if (kept.length === 0) return ''

  kept.sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal))

  const sortedParams = new URLSearchParams()
  for (const [key, value] of kept) {
    sortedParams.append(key, value)
  }
  return sortedParams.toString()
}

// Safely parses a full URL or relative path into a URL instance for canonical path extraction.
function parseUrlOrPath(raw: string): URL | null {
  try {
    if (/^https?:\/\//i.test(raw)) return new URL(raw)
    // Collapse leading slashes so paths like "//orders/1" are not parsed as protocol-relative URLs
    const relative = `/${raw.replace(/^\/+/, '')}`
    return new URL(relative, 'http://placeholder.local')
  } catch {
    return null
  }
}

// Normalizes a URL or route path into a stable lowercase route key for cross-run matching.
export function normalizeIssuePath(rawUrlOrPath?: string | null): string {
  const trimmed = (rawUrlOrPath || '').trim()
  if (!trimmed) return '/'

  const parsed = parseUrlOrPath(trimmed)
  if (!parsed) return '/'

  let pathname = parsed.pathname.toLowerCase().replace(/\/{2,}/g, '/')
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1)
  }

  const normalizedSegments = pathname
    .split('/')
    .map(normalizePathSegment)
    .join('/')

  const canonicalPath = normalizedSegments.startsWith('/')
    ? normalizedSegments || '/'
    : `/${normalizedSegments}`

  const stableQuery = extractStableQuery(parsed.searchParams)
  return stableQuery ? `${canonicalPath}?${stableQuery}` : canonicalPath
}

// Strips volatile IDs, origins, timestamps, and test suffixes so identical issues match across runs.
export function normalizeIssueText(raw?: string | null): string {
  if (!raw) return ''

  return raw
    .toLowerCase()
    // Strip host/port origin first so trailing paths remain intact
    .replace(ORIGIN_RE, '')
    .replace(ISO_TIMESTAMP_RE, ' ')
    .replace(UUID_INLINE_RE, ' ')
    .replace(OBJECT_ID_INLINE_RE, ' ')
    .replace(QA_SUFFIX_RE, ' ')
    .replace(AGENT_ID_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Murmur3 32-bit finalizer to ensure full bit avalanche across each hash lane.
function avalanche32(value: number): number {
  let h = value >>> 0
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

// Computes a deterministic 128-bit lowercase hex digest without Node built-ins.
function hash128Hex(input: string): string {
  const lanes: [number, number, number, number] = [
    HASH_SEEDS[0],
    HASH_SEEDS[1],
    HASH_SEEDS[2],
    HASH_SEEDS[3],
  ]

  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    const lowByte = code & 0xff
    const highByte = (code >>> 8) & 0xff

    for (let lane = 0; lane < 4; lane += 1) {
      // Salt each lane independently to avoid cross-lane correlation
      const salt = ((lane + 1) * 0x29 + i) & 0xff
      lanes[lane] = Math.imul(lanes[lane] ^ (lowByte ^ salt), FNV_PRIME) >>> 0
      if (highByte !== 0) {
        lanes[lane] = Math.imul(lanes[lane] ^ (highByte ^ salt), FNV_PRIME) >>> 0
      }
    }
  }

  return lanes
    .map((lane) => avalanche32(lane ^ input.length).toString(16).padStart(8, '0'))
    .join('')
}

// Computes a stable 128-bit hex fingerprint identifying the same issue across re-runs.
export function computeIssueFingerprint(input: IssueFingerprintInput): string {
  const category = (input.category || 'unknown').trim().toLowerCase()
  const path = normalizeIssuePath(input.normalizedPath)
  const title = normalizeIssueText(input.title)
  const detailCore = normalizeIssueText(input.detail).slice(0, DETAIL_FINGERPRINT_MAX_LEN).trim()

  const canonicalKey = [category, path, title, detailCore].join('|')
  return hash128Hex(canonicalKey)
}

// Maps issue severity onto the Task Priority enum (high | medium | low).
function mapSeverityToPriority(severity: string): 'high' | 'medium' | 'low' {
  const normalized = (severity || '').trim().toLowerCase()
  if (normalized === 'critical' || normalized === 'major') return 'high'
  if (normalized === 'minor') return 'medium'
  return 'low'
}

// Builds a concise "Verify Fix: ..." task title capped to ~90 characters.
function buildVerificationTitle(rawTitle: string): string {
  const cleaned = (rawTitle || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return `${DRAFT_TITLE_PREFIX}Reported Issue`

  const withoutExistingPrefix = cleaned.replace(/^verify\s+fix\s*:\s*/i, '').trim()
  const fullTitle = `${DRAFT_TITLE_PREFIX}${withoutExistingPrefix || cleaned}`
  if (fullTitle.length <= DRAFT_TITLE_MAX_LEN) return fullTitle

  return `${fullTitle.slice(0, DRAFT_TITLE_MAX_LEN - 3).trimEnd()}...`
}

// Builds a pre-filled verification task draft linked back to a tracked issue via sourceIssueId.
export function buildTaskDraftFromIssue(issue: IssueDraftSource): TaskDraftFromIssue {
  const startPath = (issue.normalizedPath || '').trim() || '/'
  const cleanTitle = (issue.title || '').replace(/\s+/g, ' ').trim() || 'Reported Issue'
  const cleanDetail = (issue.detail || '').trim()

  const promptLines = [
    `Navigate to ${startPath} and verify that the previously reported ${issue.severity} (${issue.category}) issue no longer occurs.`,
    `Issue: ${cleanTitle}`,
  ]
  if (cleanDetail) {
    promptLines.push(`Previous detail: ${cleanDetail}`)
  }
  promptLines.push(
    'Verification rules:',
    '- Do NOT mark the issue as verified/fixed until you have actually reached the specific page, tab, modal, or wizard step where the affected controls or behavior appear and directly exercised that state.',
    '- If the issue is still present or detected during the run, report it as still reproducing (do NOT mark the verification check as passed).',
    'Confirm the flow completes cleanly with no functional regressions, validation errors, or console/network failures.'
  )

  return {
    websiteId: issue.websiteId,
    sourceIssueId: issue.id,
    title: buildVerificationTitle(cleanTitle),
    prompt: promptLines.join('\n'),
    startPath,
    priority: mapSeverityToPriority(issue.severity),
  }
}
