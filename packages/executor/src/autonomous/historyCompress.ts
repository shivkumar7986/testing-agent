// Deterministic turn-history compressor replacing older step logs with an EvidenceLedger + RunMemory summary.
// Main entry point: `compressTurnHistory`.
import type { RunMemory, StepSummary } from '@testing-agent/ai'
import { compileContract, type EvidenceLedger } from './proofGate'

// --- Types ---

/** Inputs required to compress older step history while preserving critical ledger invariants. */
export interface CompressTurnHistoryInput {
  ledger: EvidenceLedger
  recentSteps: StepSummary[]
  memory: RunMemory
  maxFullRecent?: number
  filledFieldLabels?: Iterable<string>
  activeDenials?: string[]
}

/** Compressed step list (last N full steps) plus a deterministic `ledgerSummary` block. */
export interface CompressedTurnHistory {
  ledgerSummary: string
  recentSteps: StepSummary[]
  compressedCount: number
}

// --- Helpers ---

const SENSITIVE_FIELD_RE = /\b(password|passcode|pwd|otp|pin|cvv|secret|token)\b/i
const FILLED_SUMMARY_RE = /^(?:Filled|Checked|Unchecked)\s+"([^"]+)"/i
const SELECTED_SUMMARY_RE = /^Selected\s+"[^"]+"\s+in\s+"([^"]+)"/i

/** Normalizes a URL or pathname to its route path without duplicating trailing slashes. */
function toRoutePath(rawUrl?: string): string {
  if (!rawUrl) return ''
  try {
    const parsed = new URL(rawUrl)
    return parsed.pathname || '/'
  } catch {
    return rawUrl.split(/[?#]/)[0] || ''
  }
}

/** Collects ordered unique visited route paths from ledger records and compressed steps. */
function collectVisitedRoutes(ledger: EvidenceLedger, olderSteps: StepSummary[]): string[] {
  const routes: string[] = []
  const seen = new Set<string>()
  const pushRoute = (raw?: string) => {
    const clean = toRoutePath(raw)
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    routes.push(clean)
  }

  for (const s of olderSteps) pushRoute(s.url)
  for (const rec of ledger.steps) {
    pushRoute(rec.preView?.pathname)
    pushRoute(rec.postView?.pathname)
  }
  return routes.slice(0, 15)
}

/** Collects non-secret filled/selected/checked field labels from runtime tracking and compressed steps. */
function collectFilledFieldLabels(
  olderSteps: StepSummary[],
  explicitLabels?: Iterable<string>
): string[] {
  const labels: string[] = []
  const seen = new Set<string>()
  const pushLabel = (raw?: string) => {
    const clean = (raw || '').replace(/\s+/g, ' ').trim()
    if (!clean || SENSITIVE_FIELD_RE.test(clean)) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    labels.push(clean)
  }

  if (explicitLabels) {
    for (const lbl of explicitLabels) pushLabel(lbl)
  }
  for (const step of olderSteps) {
    for (const actText of step.actions) {
      if (/\[secret\]/i.test(actText)) continue
      const filledMatch = actText.match(FILLED_SUMMARY_RE)
      if (filledMatch?.[1]) {
        pushLabel(filledMatch[1])
        continue
      }
      const selectedMatch = actText.match(SELECTED_SUMMARY_RE)
      if (selectedMatch?.[1]) pushLabel(selectedMatch[1])
    }
  }
  return labels.slice(0, 24)
}

/** Collects active Proof Gate denial notes, blocked/failed item notes, and unmet checklist prerequisites. */
function collectDenialsAndUnmetDeps(
  memory: RunMemory,
  explicitDenials: string[] = []
): { denialLines: string[]; unmetDepLines: string[] } {
  const denialLines: string[] = []
  const seenDenials = new Set<string>()
  const pushDenial = (line: string) => {
    const clean = line.replace(/\s+/g, ' ').trim()
    if (!clean || seenDenials.has(clean.toLowerCase())) return
    seenDenials.add(clean.toLowerCase())
    denialLines.push(clean)
  }

  const items = memory.scope.items
  for (const item of items) {
    if (
      item.status === 'blocked' ||
      item.status === 'failed' ||
      (item.note && /proof gate denied|cannot mark|prerequisite|blocked/i.test(item.note))
    ) {
      pushDenial(`[${item.status}] ${item.id} (${item.title}): ${item.note || 'blocked/failed'}`)
    }
  }
  for (const raw of explicitDenials) {
    pushDenial(raw)
  }

  const unmetDepLines: string[] = []
  for (const item of items) {
    if (item.status !== 'pending' && item.status !== 'in_progress') continue
    const contract = compileContract(item, items)
    for (const pred of contract.requires) {
      if (pred.kind !== 'deps_passed') continue
      const unmet = pred.itemIds.filter(
        (depId) => items.find((i) => i.id === depId)?.status !== 'passed'
      )
      if (unmet.length > 0) {
        unmetDepLines.push(`${item.id} requires ${unmet.join(', ')}`)
      }
    }
  }

  return { denialLines, unmetDepLines }
}

// --- Main Flow ---

/** Compresses steps older than `maxFullRecent` into a deterministic ledger summary while preserving latches, denials, and milestones. */
export function compressTurnHistory(input: CompressTurnHistoryInput): CompressedTurnHistory {
  const maxFull = Math.max(1, Math.floor(input.maxFullRecent ?? 5))
  const total = input.recentSteps.length
  const splitIdx = Math.max(0, total - maxFull)
  const olderSteps = input.recentSteps.slice(0, splitIdx)
  const keptRecent = input.recentSteps.slice(splitIdx)

  const lines: string[] = []

  // Hard invariant 1: never drop open auth or submit failure latches
  for (const latch of input.ledger.getOpenLatches()) {
    lines.push(`OPEN LATCH [${latch.kind}] (${latch.stepId}): ${latch.reason}`)
  }

  // Hard invariant 2: never drop Proof Gate denials, blocked item notes, or unmet prerequisites
  const { denialLines, unmetDepLines } = collectDenialsAndUnmetDeps(
    input.memory,
    input.activeDenials
  )
  for (const d of denialLines) {
    lines.push(`Gate/Status note: ${d}`)
  }
  if (unmetDepLines.length > 0) {
    lines.push(`Unmet checklist prerequisites: ${unmetDepLines.join('; ')}`)
  }

  // Hard invariant 3: never drop confirmed submit milestones, session state, visited routes, or filled non-secret fields
  const confirmedSubmits = input.ledger.getConfirmedSubmitStepIds()
  const submitLabels = input.memory.submissionLedger.map((s) => `${s.stepId} (${s.label})`)
  const submitMilestones = Array.from(new Set([...submitLabels, ...confirmedSubmits]))
  if (submitMilestones.length > 0) {
    lines.push(`Confirmed submits: ${submitMilestones.join(', ')}`)
  }

  if (input.ledger.hasSessionEstablished() || input.memory.hasCompletedLogin) {
    lines.push(
      input.ledger.preAuthenticated ? 'Session: pre-authenticated' : 'Session: authenticated'
    )
  }

  if (input.memory.validationRuns.size > 0) {
    lines.push(`Validated forms: ${Array.from(input.memory.validationRuns).join(', ')}`)
  }

  const visitedRoutes = collectVisitedRoutes(input.ledger, olderSteps)
  if (visitedRoutes.length > 0) {
    lines.push(`Visited routes: ${visitedRoutes.join(', ')}`)
  }

  const filledFields = collectFilledFieldLabels(olderSteps, input.filledFieldLabels)
  if (filledFields.length > 0) {
    lines.push(`Already filled fields (do not re-fill unless errored): ${filledFields.join(', ')}`)
  }

  if (olderSteps.length > 0) {
    const metCount = olderSteps.filter((s) => s.verdict === 'met').length
    const nonMetCount = olderSteps.length - metCount
    lines.push(
      `Earlier steps compressed (${olderSteps.length}): ${metCount} met, ${nonMetCount} not_met/unclear`
    )
  }

  return {
    ledgerSummary: lines.join('\n'),
    recentSteps: keptRecent,
    compressedCount: olderSteps.length,
  }
}
