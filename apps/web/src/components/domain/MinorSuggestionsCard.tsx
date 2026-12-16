'use client'

// Theme-aware grouped accessibility and HTML polish observations derived from info-level run findings.
// Main entry points: MinorSuggestionsCard, groupMinorSuggestions.
import React, { useState } from 'react'
import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react'
import type { StepLog } from '@/mocks/data/runs.mock'

// --- Types & Constants ---

export interface MinorSuggestionFinding {
  id: string
  stepId?: string | null
  category: string
  severity: string
  title: string
  detail: string
  evidence?: string | null
}

interface GroupedSuggestion {
  key: string
  title: string
  categoryTag: string
  impact: string
  fix: string
  items: string[]
}

interface PageSuggestionGroup {
  pagePath: string
  suggestions: GroupedSuggestion[]
  rawCount: number
}

interface MinorSuggestionsCardProps {
  findings: MinorSuggestionFinding[]
  logs?: StepLog[]
  fallbackPath?: string
  defaultOpen?: boolean
  embedded?: boolean
}

// --- Helpers ---

// Resolves the pathname where an info-level finding was recorded.
function resolvePagePathForFinding(
  f: MinorSuggestionFinding,
  logs: StepLog[],
  fallbackPath: string
): string {
  if (f.stepId && f.stepId !== 'init') {
    const matched = logs.find((l) => {
      const autoId = (l as any)?.requestSummary?.autonomousStepId
      const prefix = (l.action || '').match(/^(step_\d+):/i)?.[1]
      return autoId === f.stepId || prefix === f.stepId
    })
    const req = (matched as any)?.requestSummary
    const rawUrl = req?.postUrl || req?.preUrl
    if (typeof rawUrl === 'string' && rawUrl) {
      try {
        return new URL(rawUrl).pathname
      } catch {
        return rawUrl
      }
    }
  }
  return fallbackPath || '/'
}

// Extracts element tag and readable label from non-semantic clickable finding titles.
function parseNonSemanticElement(title: string): { tag: string; label: string } | null {
  const m = title.match(/^Non-semantic clickable <([^>]+)>\s*"([^"]*)"/i)
  if (!m) return null
  const tag = m[1].toLowerCase()
  const rawLabel = m[2].replace(/\s+/g, ' ').trim()
  if (/^e\d+$/i.test(rawLabel) || !rawLabel) {
    return { tag, label: `<${tag}> (unlabeled)` }
  }
  const cleanLabel = rawLabel.length > 36 ? `${rawLabel.slice(0, 34).trim()}…` : rawLabel
  return { tag, label: `<${tag}> ${cleanLabel}` }
}

// Groups info-level findings by page path and combines repeated non-semantic element notices.
export function groupMinorSuggestions(
  findings: MinorSuggestionFinding[],
  logs: StepLog[] = [],
  fallbackPath = '/'
): PageSuggestionGroup[] {
  const infoItems = findings.filter((f) => f.severity === 'info')
  if (infoItems.length === 0) return []

  const pageMap = new Map<
    string,
    {
      nonSemanticLabels: string[]
      nonSemanticTags: Set<string>
      otherItems: MinorSuggestionFinding[]
    }
  >()

  for (const f of infoItems) {
    const pagePath = resolvePagePathForFinding(f, logs, fallbackPath)
    let bucket = pageMap.get(pagePath)
    if (!bucket) {
      bucket = { nonSemanticLabels: [], nonSemanticTags: new Set(), otherItems: [] }
      pageMap.set(pagePath, bucket)
    }

    const ns = parseNonSemanticElement(f.title)
    if (ns) {
      bucket.nonSemanticTags.add(`<${ns.tag}>`)
      if (!bucket.nonSemanticLabels.includes(ns.label)) {
        bucket.nonSemanticLabels.push(ns.label)
      }
    } else {
      bucket.otherItems.push(f)
    }
  }

  return Array.from(pageMap.entries()).map(([pagePath, b]) => {
    const suggestions: GroupedSuggestion[] = []
    const rawCount = b.otherItems.length + b.nonSemanticLabels.length

    if (b.nonSemanticLabels.length > 0) {
      const tagsList = Array.from(b.nonSemanticTags).slice(0, 3).join(', ')
      suggestions.push({
        key: `${pagePath}::non-semantic`,
        title: `Clickable elements use ${tagsList} instead of semantic buttons/links`,
        categoryTag: 'Keyboard & Screen Reader',
        impact:
          'Keyboard-only users and screen readers cannot reliably focus (Tab) or activate (Enter/Space) plain containers with cursor:pointer.',
        fix: 'Replace with native <button type="button"> or <a href>, or add role="button" and tabIndex={0}.',
        items: b.nonSemanticLabels,
      })
    }

    for (const o of b.otherItems) {
      suggestions.push({
        key: o.id,
        title: o.title,
        categoryTag: o.category === 'ui_accessibility' ? 'Accessibility' : 'UI Polish',
        impact: o.detail,
        fix: o.title.toLowerCase().includes('label')
          ? 'Attach a visible <label for="..."> or aria-label attribute to each interactive field.'
          : 'Review element markup and contrast/semantics for consistent accessibility.',
        items: [],
      })
    }

    return { pagePath, suggestions, rawCount }
  })
}

// --- Component ---

// Renders quiet theme-aware info-level observations either embedded inside Issues or standalone.
export function MinorSuggestionsCard({
  findings,
  logs = [],
  fallbackPath = '/',
  defaultOpen = false,
  embedded = false,
}: MinorSuggestionsCardProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({})
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})

  const infoItems = findings.filter((f) => f.severity === 'info')
  if (infoItems.length === 0) return null

  const pageGroups = groupMinorSuggestions(findings, logs, fallbackPath)

  if (embedded) {
    return (
      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 overflow-hidden">
        {pageGroups.flatMap((pg) =>
          pg.suggestions.map((sg) => {
            const isRowOpen = Boolean(openRows[sg.key])
            const isAllShown = Boolean(expandedGroups[sg.key])
            const visibleItems = isAllShown ? sg.items : sg.items.slice(0, 6)
            const hiddenCount = sg.items.length - visibleItems.length

            return (
              <article key={sg.key}>
                <button
                  type="button"
                  aria-expanded={isRowOpen}
                  onClick={() =>
                    setOpenRows((prev) => ({ ...prev, [sg.key]: !prev[sg.key] }))
                  }
                  className="w-full px-4 py-3 flex items-start justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-start gap-2">
                      <span className="mt-[7px] h-1.5 w-1.5 rounded-full bg-[var(--text-muted)] shrink-0" />
                      <h4 className="text-[13px] font-medium text-[var(--text)] leading-snug break-words">
                        {sg.title}
                      </h4>
                    </div>
                    <div className="pl-3.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-[var(--text-muted)]">
                      <span>{sg.categoryTag}</span>
                      <span className="text-[var(--text-muted)]/60">·</span>
                      <span className="font-mono truncate max-w-[220px]">{pg.pagePath}</span>
                      {sg.items.length > 0 && (
                        <>
                          <span className="text-[var(--text-muted)]/60">·</span>
                          <span className="font-mono tabular-nums">
                            {sg.items.length}{' '}
                            {sg.items.length === 1 ? 'element' : 'elements'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <span className="mt-0.5 shrink-0 text-[var(--text-muted)]">
                    {isRowOpen ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </span>
                </button>

                {isRowOpen && (
                  <div className="border-t border-[var(--border)] bg-[var(--surface-elevated)]/40 px-4 py-3 pl-8 space-y-2 text-[12px] text-[var(--text-muted)]">
                    {sg.items.length > 0 && (
                      <div className="space-y-1">
                        <p className="font-mono text-[11.5px] text-[var(--text)] leading-relaxed break-words">
                          {visibleItems.join(', ')}
                        </p>
                        {hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedGroups((prev) => ({ ...prev, [sg.key]: true }))
                            }
                            className="text-[11.5px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                          >
                            +{hiddenCount} more
                          </button>
                        )}
                        {isAllShown && sg.items.length > 6 && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedGroups((prev) => ({ ...prev, [sg.key]: false }))
                            }
                            className="text-[11.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] underline cursor-pointer"
                          >
                            Show less
                          </button>
                        )}
                      </div>
                    )}

                    <p className="leading-relaxed">{sg.impact}</p>
                    <p className="leading-relaxed">
                      <span className="font-medium text-[var(--text)]">Suggested fix: </span>
                      {sg.fix}
                    </p>
                  </div>
                )}
              </article>
            )
          })
        )}
      </div>
    )
  }

  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="w-full px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {open ? (
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          ) : (
            <ChevronRight className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          )}
          <span className="text-[13px] font-medium text-[var(--text)]">
            Other observations{' '}
            <span className="font-mono font-normal text-[var(--text-muted)]">
              ({infoItems.length})
            </span>
          </span>
          <span className="text-[12px] text-[var(--text-muted)] truncate">
            · Accessibility &amp; HTML best practices
          </span>
        </div>
        <span className="text-[12px] font-medium text-[var(--text)] shrink-0">
          {open ? 'Hide' : 'Show'}
        </span>
      </button>

      {open && (
        <div className="border-t border-[var(--border)] p-4 bg-[var(--surface-elevated)]/40">
          <MinorSuggestionsCard
            embedded
            findings={findings}
            logs={logs}
            fallbackPath={fallbackPath}
          />
        </div>
      )}
    </section>
  )
}
