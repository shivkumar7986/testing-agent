'use client'

import React, { useState } from 'react'
import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react'
import { Card } from '@/components/ui/card'
import type { StepLog } from '@/mocks/data/runs.mock'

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

interface MinorSuggestionsCardProps {
  findings: MinorSuggestionFinding[]
  logs?: StepLog[]
  fallbackPath?: string
  defaultOpen?: boolean
  embedded?: boolean
}

export function MinorSuggestionsCard({
  findings,
  logs = [],
  fallbackPath = '/',
  defaultOpen = false,
  embedded = false,
}: MinorSuggestionsCardProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [openCards, setOpenCards] = useState<Record<string, boolean>>({})
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})

  const infoItems = findings.filter((f) => f.severity === 'info')
  if (infoItems.length === 0) return null

  const pageGroups = groupMinorSuggestions(findings, logs, fallbackPath)
  const totalGroups = pageGroups.reduce((acc, pg) => acc + pg.suggestions.length, 0)

  if (embedded) {
    return (
      <div className="space-y-3">
        {pageGroups.flatMap((pg) =>
          pg.suggestions.map((sg) => {
            const isCardOpen = Boolean(openCards[sg.key])
            const isAllShown = Boolean(expandedGroups[sg.key])
            const visibleItems = isAllShown ? sg.items : sg.items.slice(0, 6)
            const hiddenCount = sg.items.length - visibleItems.length

            return (
              <article
                key={sg.key}
                className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
              >
                <button
                  type="button"
                  aria-expanded={isCardOpen}
                  onClick={() =>
                    setOpenCards((prev) => ({ ...prev, [sg.key]: !prev[sg.key] }))
                  }
                  className="w-full px-4 py-3.5 sm:px-5 flex items-start justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                >
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <span className="px-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] font-semibold text-[var(--text-muted)]">
                        {sg.categoryTag}
                      </span>
                      <span className="mono-data text-[var(--text-muted)] truncate max-w-[220px]">
                        {pg.pagePath}
                      </span>
                      {sg.items.length > 0 && (
                        <span className="text-[var(--text-muted)]">
                          · {sg.items.length} {sg.items.length === 1 ? 'element' : 'elements'}
                        </span>
                      )}
                    </div>
                    <h3 className="text-[14px] font-semibold text-[var(--text)] leading-snug break-words">
                      {sg.title}
                    </h3>
                  </div>

                  <span className="mt-1 shrink-0 text-[var(--text-muted)]">
                    {isCardOpen ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </span>
                </button>

                {isCardOpen && (
                  <div className="border-t border-[var(--border)] p-4 sm:p-5 space-y-3 bg-[var(--surface-elevated)]/20 text-[12.5px]">
                    {sg.items.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {visibleItems.map((el) => (
                          <span
                            key={el}
                            className="inline-flex items-center px-2 py-0.5 rounded text-[11.5px] bg-[var(--surface)] border border-[var(--border)] text-[var(--text)]"
                          >
                            {el}
                          </span>
                        ))}
                        {hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedGroups((prev) => ({ ...prev, [sg.key]: true }))
                            }
                            className="px-2 py-0.5 rounded text-[11.5px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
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
                            className="px-2 py-0.5 rounded text-[11.5px] font-medium text-[var(--text-muted)] hover:underline cursor-pointer"
                          >
                            Show less
                          </button>
                        )}
                      </div>
                    )}

                    <div className="text-[12px] text-[var(--text-muted)] space-y-1.5">
                      <p className="leading-relaxed">{sg.impact}</p>
                      <p className="text-[var(--text)] leading-relaxed">
                        <span className="font-semibold">Suggested fix: </span>
                        <span className="text-[var(--text-muted)]">{sg.fix}</span>
                      </p>
                    </div>
                  </div>
                )}
              </article>
            )
          })
        )}
      </div>
    )
  }

  const bodyContent = (
    <div className="border-t border-[var(--border)] divide-y divide-[var(--border)]">
      {pageGroups.map((pg) => (
        <div key={pg.pagePath} className="divide-y divide-[var(--border)]">
          <div className="px-4 py-2 bg-[var(--surface-elevated)]/40 flex items-center justify-between gap-2 text-[12px]">
            <span>
              <span className="text-[var(--text-muted)]">Page: </span>
              <code className="mono-data font-semibold text-[var(--text)]">{pg.pagePath}</code>
            </span>
            <span className="text-[11.5px] mono-data text-[var(--text-muted)]">
              {pg.rawCount} {pg.rawCount === 1 ? 'observation' : 'observations'}
            </span>
          </div>

          {pg.suggestions.map((sg) => {
            const isAllShown = Boolean(expandedGroups[sg.key])
            const visibleItems = isAllShown ? sg.items : sg.items.slice(0, 6)
            const hiddenCount = sg.items.length - visibleItems.length

            return (
              <div key={sg.key} className="px-4 py-3 space-y-2 text-[12.5px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--text)]">{sg.title}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {sg.items.length > 0 && (
                      <span className="px-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] mono-data text-[var(--text)]">
                        {sg.items.length} elements
                      </span>
                    )}
                    <span className="px-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] text-[var(--text-muted)]">
                      {sg.categoryTag}
                    </span>
                  </div>
                </div>

                {sg.items.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {visibleItems.map((el) => (
                      <span
                        key={el}
                        className="inline-flex items-center px-2 py-0.5 rounded text-[11.5px] bg-[var(--surface-elevated)] border border-[var(--border)] text-[var(--text)]"
                      >
                        {el}
                      </span>
                    ))}
                    {hiddenCount > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedGroups((prev) => ({ ...prev, [sg.key]: true }))
                        }
                        className="px-2 py-0.5 rounded text-[11.5px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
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
                        className="px-2 py-0.5 rounded text-[11.5px] font-medium text-[var(--text-muted)] hover:underline cursor-pointer"
                      >
                        Show less
                      </button>
                    )}
                  </div>
                )}

                <div className="text-[11.5px] text-[var(--text-muted)] space-y-0.5">
                  <p>{sg.impact}</p>
                  <p className="text-[var(--text)]">
                    <span className="font-semibold text-[var(--text-muted)]">Suggested fix: </span>
                    {sg.fix}
                  </p>
                </div>
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )

  return (
    <Card className="overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          {open ? (
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          ) : (
            <ChevronRight className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
          )}
          <span className="text-[13.5px] font-semibold text-[var(--text)]">
            Minor suggestions
          </span>
          <span className="text-[12px] mono-data text-[var(--text-muted)]">
            ({totalGroups} {totalGroups === 1 ? 'group' : 'groups'} · {infoItems.length} elements)
          </span>
          <span className="text-[12px] text-[var(--text-muted)] truncate">
            — Accessibility &amp; HTML best practices
          </span>
        </div>
        <span className="text-[12px] font-medium text-[var(--primary)] shrink-0">
          {open ? 'Hide' : 'Show'}
        </span>
      </button>

      {open && bodyContent}
    </Card>
  )
}
