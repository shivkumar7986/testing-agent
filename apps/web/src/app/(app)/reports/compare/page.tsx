'use client'

import React, { useState, useEffect } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import { PageHeader } from '@/components/layout/PageHeader'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { StatusBadge, type StatusValue } from '@/components/domain/StatusBadge'
import { StateView } from '@/components/data/StateView'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import { apiClient } from '@/lib/apiClient'
import { paginateArray } from '@/lib/pagination'
import type { Run } from '@/mocks/data/runs.mock'
import { formatDuration } from '@/lib/format'

interface StepDiffRow {
  stepId: string
  checkPerformed?: string
  statusA: string
  statusB: string
  durationMsA: number | null
  durationMsB: number | null
  durationDeltaMs: number | null
  changed: boolean
}

interface ChecklistDiffRow {
  id: string
  title: string
  statusA: string
  statusB: string
  changed: boolean
}

function renderCompareStatus(status: string) {
  if (status === 'missing') {
    return <StatusBadge status="draft" label="Missing" />
  }
  if (status === 'blocked') {
    return <StatusBadge status="pending" label="Blocked" />
  }
  return <StatusBadge status={status as StatusValue} />
}

function CompareReportsContent() {
  const searchParams = useSearchParams()
  const runAId = searchParams.get('a')
  const runBId = searchParams.get('b')

  const [runA, setRunA] = useState<Run | null>(null)
  const [runB, setRunB] = useState<Run | null>(null)
  const [diffs, setDiffs] = useState<StepDiffRow[]>([])
  const [checklistDiffs, setChecklistDiffs] = useState<ChecklistDiffRow[]>([])
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(10)

  useEffect(() => {
    if (!runAId || !runBId) {
      setLoading(false)
      return
    }

    let cancelled = false
    setLoading(true)
    setErrorMsg(null)
    apiClient
      .compareRuns(runAId, runBId)
      .then((res) => {
        if (cancelled) return
        setRunA(res.runA)
        setRunB(res.runB)
        setDiffs(Array.isArray(res.diffs) ? res.diffs : [])
        setChecklistDiffs(Array.isArray(res.checklistDiffs) ? res.checklistDiffs : [])
      })
      .catch((err: any) => {
        if (cancelled) return
        setErrorMsg(err?.message || 'Failed to load run comparison.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [runAId, runBId])

  if (loading) {
    return (
      <StateView isLoading={true} skeletonCount={4}>
        <div />
      </StateView>
    )
  }

  if (errorMsg || !runA || !runB) {
    return (
      <div className="py-12 text-center text-[var(--text-muted)] space-y-4">
        <p>{errorMsg || 'Please select two valid runs from the Reports page to compare.'}</p>
        <Button variant="secondary" asChild>
          <Link href="/reports">Back to Reports</Link>
        </Button>
      </div>
    )
  }

  const pagedDiffs = paginateArray(diffs, page, limit)

  return (
    <div className="animate-enter space-y-6">
      <PageHeader
        title="Side-by-Side Run Comparison"
        description="Analyze regression deltas, timing variances, and step failures"
        action={
          <Button variant="ghost" size="sm" asChild>
            <Link href="/reports">
              <ArrowLeft className="h-4 w-4" /> Back to Reports
            </Link>
          </Button>
        }
      />

      {/* Overview Cards Side-by-Side */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Run A */}
        <Card className="border-[var(--border)]">
          <div className="flex justify-between items-start mb-2">
            <div>
              <span className="mono-data text-[12px] font-semibold text-[var(--primary)]">
                RUN #{runA.runNumber} (BASE)
              </span>
              <h3 className="text-[14px] font-medium text-[var(--text)] mt-1">
                {runA.taskTitle || runA.goal || `Run #${runA.runNumber}`}
              </h3>
            </div>
            <StatusBadge status={runA.status as StatusValue} />
          </div>
          <div className="flex items-center gap-4 text-[12px] mono-data text-[var(--text-muted)] mt-3 pt-3 border-t border-[var(--border)]">
            <span>
              Pass Rate: <b className="text-[var(--text)]">{runA.passRate}%</b>
            </span>
            <span>
              Duration: <b className="text-[var(--text)]">{formatDuration(runA.durationMs)}</b>
            </span>
          </div>
        </Card>

        {/* Run B */}
        <Card className="border-[var(--border)]">
          <div className="flex justify-between items-start mb-2">
            <div>
              <span className="mono-data text-[12px] font-semibold text-[var(--info)]">
                RUN #{runB.runNumber} (TARGET)
              </span>
              <h3 className="text-[14px] font-medium text-[var(--text)] mt-1">
                {runB.taskTitle || runB.goal || `Run #${runB.runNumber}`}
              </h3>
            </div>
            <StatusBadge status={runB.status as StatusValue} />
          </div>
          <div className="flex items-center gap-4 text-[12px] mono-data text-[var(--text-muted)] mt-3 pt-3 border-t border-[var(--border)]">
            <span>
              Pass Rate: <b className="text-[var(--text)]">{runB.passRate}%</b>
            </span>
            <span>
              Duration: <b className="text-[var(--text)]">{formatDuration(runB.durationMs)}</b>
            </span>
          </div>
        </Card>
      </div>

      {/* Autonomous Checklist Alignment Table */}
      {checklistDiffs.length > 0 && (
        <Card className="p-0 overflow-hidden">
          <div className="p-4 border-b border-[var(--border)] flex items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-[var(--text)] uppercase tracking-wider">
              Checklist Verification Diff
            </h3>
            <span className="text-[12px] text-[var(--text-muted)] mono-data">
              {checklistDiffs.filter((c) => c.changed).length} changed of {checklistDiffs.length}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="py-3 px-4 w-12 text-left">#</th>
                  <th className="py-3 px-4 text-left">Checklist Item</th>
                  <th className="py-3 px-4 text-left">Run #{runA.runNumber} Status</th>
                  <th className="py-3 px-4 text-left">Run #{runB.runNumber} Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {checklistDiffs.map((chk, idx) => (
                  <tr
                    key={`${chk.id}-${idx}`}
                    className={`transition-colors ${chk.changed ? 'bg-[var(--danger-tint)]/35' : 'hover:bg-[var(--hover-row)]'}`}
                  >
                    <td className="py-3 px-4 mono-data text-[var(--text-muted)]">{idx + 1}</td>
                    <td className="py-3 px-4 font-medium text-[var(--text)]">{chk.title}</td>
                    <td className="py-3 px-4">{renderCompareStatus(chk.statusA)}</td>
                    <td className="py-3 px-4">{renderCompareStatus(chk.statusB)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Step Comparison Table */}
      <Card className="p-0 overflow-hidden">
        <div className="p-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-[var(--text)] uppercase tracking-wider">
            Step-by-Step Execution Diff
          </h3>
          <TableRowsSelect
            limit={limit}
            onLimitChange={(nextLimit) => {
              setLimit(nextLimit)
              setPage(1)
            }}
          />
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-[var(--border)] text-[11px] text-[var(--text-muted)] uppercase tracking-wider">
                <th className="py-3 px-4 w-12 text-left">#</th>
                <th className="py-3 px-4 text-left">Test Step Action</th>
                <th className="py-3 px-4 text-left">Run #{runA.runNumber} Status</th>
                <th className="py-3 px-4 text-left">Run #{runB.runNumber} Status</th>
                <th className="py-3 px-4 text-right">Duration Delta</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {pagedDiffs.items.map((diff, idx) => {
                const rowNum = (pagedDiffs.meta.page - 1) * pagedDiffs.meta.limit + idx + 1
                const delta = diff.durationDeltaMs
                return (
                  <tr
                    key={`${diff.stepId}-${rowNum}`}
                    className={`transition-colors ${diff.changed ? 'bg-[var(--danger-tint)]/40' : 'hover:bg-[var(--hover-row)]'}`}
                  >
                    <td className="py-3 px-4 mono-data text-[var(--text-muted)]">{rowNum}</td>
                    <td className="py-3 px-4 font-medium text-[var(--text)]">
                      {diff.checkPerformed || diff.stepId || '—'}
                    </td>
                    <td className="py-3 px-4">
                      {diff.statusA !== 'missing' ? (
                        <div className="flex items-center gap-2">
                          {renderCompareStatus(diff.statusA)}
                          {diff.durationMsA !== null && (
                            <span className="mono-data text-[11px] text-[var(--text-muted)]">
                              {formatDuration(diff.durationMsA)}
                            </span>
                          )}
                        </div>
                      ) : (
                        renderCompareStatus('missing')
                      )}
                    </td>
                    <td className="py-3 px-4">
                      {diff.statusB !== 'missing' ? (
                        <div className="flex items-center gap-2">
                          {renderCompareStatus(diff.statusB)}
                          {diff.durationMsB !== null && (
                            <span className="mono-data text-[11px] text-[var(--text-muted)]">
                              {formatDuration(diff.durationMsB)}
                            </span>
                          )}
                        </div>
                      ) : (
                        renderCompareStatus('missing')
                      )}
                    </td>
                    <td className="py-3 px-4 text-right mono-data text-[12px]">
                      {delta !== null ? (
                        <span className={delta > 0 ? 'text-[var(--danger)]' : 'text-[var(--success)]'}>
                          {delta > 0 ? `+${delta}ms` : `${delta}ms`}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <Pagination
          page={pagedDiffs.meta.page}
          limit={pagedDiffs.meta.limit}
          total={pagedDiffs.meta.total}
          totalPages={pagedDiffs.meta.totalPages}
          onPageChange={setPage}
        />
      </Card>
    </div>
  )
}

export default function CompareReportsPage() {
  return (
    <React.Suspense fallback={<div className="p-6">Loading comparison...</div>}>
      <CompareReportsContent />
    </React.Suspense>
  )
}
