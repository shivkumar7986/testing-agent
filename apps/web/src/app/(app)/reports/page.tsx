'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Plus,
  Search,
  ChevronDown,
  Check,
  X,
  AlertCircle,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StateView } from '@/components/data/StateView'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import { apiClient } from "@/lib/apiClient"
import type { PaginationMeta } from '@/lib/pagination'
import type { Run } from '@/mocks/data/runs.mock'
import type { Website } from '@/mocks/data/websites.mock'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'

function formatReportDate(raw?: string): string {
  if (!raw) return '—'
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return raw
  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((startToday - startDay) / 86_400_000)
  const timeStr = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
  if (diffDays === 0) return `Today, ${timeStr}`
  if (diffDays === 1) return `Yesterday, ${timeStr}`
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${timeStr}`
}

export default function ReportsPage() {
  const router = useRouter()
  const [runs, setRuns] = useState<Run[]>([])
  const [websites, setWebsites] = useState<Website[]>([])
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(10)
  const [meta, setMeta] = useState<PaginationMeta>({ total: 0, page: 1, limit: 10, totalPages: 1 })
  const [reloadTick, setReloadTick] = useState(0)
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [selectedWebsite, setSelectedWebsite] = useState('all')
  const [selectedResult, setSelectedResult] = useState('all')
  const [viewGrouping, setViewGrouping] = useState<'date' | 'task'>('date')
  const [selectedRunIds, setSelectedRunIds] = useState<string[]>([])

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim())
      setPage(1)
    }, 250)
    return () => clearTimeout(t)
  }, [search])

  useEffect(() => {
    loadWebsites()

    const handleWebsitesChanged = () => loadWebsites()
    const handleRunsChanged = () => setReloadTick((t) => t + 1)

    window.addEventListener('testing_agent_websites_changed', handleWebsitesChanged)
    window.addEventListener('testing_agent_runs_changed', handleRunsChanged)

    return () => {
      window.removeEventListener('testing_agent_websites_changed', handleWebsitesChanged)
      window.removeEventListener('testing_agent_runs_changed', handleRunsChanged)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    apiClient
      .getRunsPaginated({
        page,
        limit,
        search: debouncedSearch || undefined,
        websiteName: selectedWebsite !== 'all' ? selectedWebsite : undefined,
        status: selectedResult !== 'all' ? selectedResult : undefined,
        groupBy: viewGrouping,
      })
      .then((res) => {
        if (cancelled) return
        setRuns(res.items)
        setMeta(res.meta)
        if (res.meta.page !== page) setPage(res.meta.page)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [page, limit, debouncedSearch, selectedWebsite, selectedResult, viewGrouping, reloadTick])

  async function loadWebsites() {
    const data = await apiClient.getWebsites()
    setWebsites(data)
  }

  function toggleSelect(id: string) {
    if (selectedRunIds.includes(id)) {
      setSelectedRunIds(selectedRunIds.filter((item) => item !== id))
    } else {
      if (selectedRunIds.length >= 2) {
        toast.info('You can compare at most 2 runs simultaneously')
        return
      }
      setSelectedRunIds([...selectedRunIds, id])
    }
  }

  function handleCompare() {
    if (selectedRunIds.length !== 2) return
    router.push(`/reports/compare?a=${selectedRunIds[0]}&b=${selectedRunIds[1]}`)
  }

  function handleGenerateReport() {
    // Generate and download full audit run report
    const headers = ['Run ID', 'Task', 'Website', 'Environment', 'Result', 'Pass Rate', 'Duration', 'Date']
    const rows = runs.map((r) => [
      r.id,
      `"${r.taskTitle.replace(/"/g, '""')}"`,
      `"${r.websiteName.replace(/"/g, '""')}"`,
      r.environment.toUpperCase(),
      r.status,
      `${r.passRate}%`,
      `${(r.durationMs / 1000).toFixed(1)}s`,
      r.dateLabel || r.startedAt.slice(0, 16).replace('T', ' '),
    ])

    const csvContent =
      'data:text/csv;charset=utf-8,' +
      [headers.join(','), ...rows.map((e) => e.join(','))].join('\n')
    const encodedUri = encodeURI(csvContent)
    const link = document.createElement('a')
    link.setAttribute('href', encodedUri)
    link.setAttribute(
      'download',
      `testing_agent_report_${new Date().toISOString().slice(0, 10)}.csv`
    )
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    toast.success('Generated and downloaded comprehensive report')
  }

  const websiteOptions = Array.from(
    new Set(websites.filter((w) => w.status !== 'archived').map((w) => w.name))
  ).filter(Boolean).sort()

  return (
    <div className="space-y-5 animate-enter">
      {/* Header Row matching screenshot */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-bold text-gray-900 dark:text-white tracking-tight">
            Reports
          </h1>
          <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
            Execution reports and pass-rate history.
          </p>
        </div>
      </div>

      {/* Control Bar: [ Search ] [ All websites ▾ ] [ All results ▾ ] */}
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        {/* Search Input */}
        <div className="relative w-full sm:w-64">
          <input
            type="text"
            placeholder="Search task or website..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 w-full px-3.5 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-hover)] transition-colors"
          />
        </div>

        {/* All websites dropdown */}
        <div className="relative">
          <select
            value={selectedWebsite}
            onChange={(e) => {
              setSelectedWebsite(e.target.value)
              setPage(1)
            }}
            className="h-10 px-3.5 pr-8 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
          >
            <option value="all">All websites</option>
            {websiteOptions.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
          <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)] pointer-events-none" />
        </div>

        {/* All results dropdown */}
        <div className="relative">
          <select
            value={selectedResult}
            onChange={(e) => {
              setSelectedResult(e.target.value)
              setPage(1)
            }}
            className="h-10 px-3.5 pr-8 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
          >
            <option value="all">All results</option>
            <option value="passed">Passed</option>
            <option value="failed">Failed</option>
            <option value="error">Error</option>
          </select>
          <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)] pointer-events-none" />
        </div>

        <div className="ml-auto">
          <TableRowsSelect
            limit={limit}
            loading={loading}
            onLimitChange={(nextLimit) => {
              setLimit(nextLimit)
              setPage(1)
            }}
          />
        </div>
      </div>

      {/* Main Table Card */}
      <StateView
        isLoading={loading}
        isEmpty={runs.length === 0}
        emptyMessage="No execution reports match your filter criteria."
      >
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="text-left py-3.5 px-6 font-semibold w-20">ID</th>
                  <th className="text-left py-3.5 px-4 font-semibold">TASK</th>
                  <th className="text-left py-3.5 px-4 font-semibold">WEBSITE</th>
                  <th className="text-left py-3.5 px-4 font-semibold w-40">RESULT</th>
                  <th className="text-left py-3.5 px-4 font-semibold w-44">DATE</th>
                  <th className="text-right py-3.5 px-6 font-semibold w-28">ACTION</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {runs.map((run, idx) => {
                  const r = run as any
                  const total =
                    typeof r.totalCases === 'number' && r.totalCases > 0
                      ? r.totalCases
                      : run.stepLogs?.length || 0
                  const passed =
                    typeof r.passedCases === 'number' && r.totalCases > 0
                      ? r.passedCases
                      : (run.stepLogs || []).filter((s) => s.status === 'passed').length
                  const countText = total > 0 ? ` (${passed}/${total})` : ''
                  const dateString = formatReportDate(run.startedAt || r.createdAt)
                  const href =
                    run.status === 'running' || run.status === 'queued'
                      ? `/runs/${run.id}`
                      : `/reports/${run.id}`

                  return (
                    <tr
                      key={run.id}
                      className="hover:bg-[var(--hover-row)] transition-colors"
                    >
                      <td className="py-3.5 px-6 mono-data text-[12px] text-[var(--text-muted)]">
                        <Link href={href} className="hover:text-[var(--primary)] transition-colors">
                          #{Math.max(1, meta.total - ((meta.page - 1) * meta.limit + idx))}
                        </Link>
                      </td>

                      <td className="py-3.5 px-4">
                        <Link
                          href={href}
                          className="font-semibold text-[13px] text-[var(--text)] hover:text-[var(--primary)] transition-colors block leading-snug"
                        >
                          {run.taskTitle}
                        </Link>
                      </td>

                      <td className="py-3.5 px-4 text-[13px] text-[var(--text)]">
                        {run.websiteName}
                      </td>

                      <td className="py-3.5 px-4">
                        {run.status === 'passed' && (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" /> Passed{countText}
                          </span>
                        )}
                        {(run.status === 'failed' || run.status === 'error') && (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                            <span className="h-1.5 w-1.5 rounded-full bg-rose-500 shrink-0" /> Failed{countText}
                          </span>
                        )}
                        {(run.status === 'running' || run.status === 'queued') && (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                            <span className="h-1.5 w-1.5 rounded-full bg-sky-500 animate-pulse shrink-0" /> Running
                          </span>
                        )}
                      </td>

                      <td className="py-3.5 px-4 text-[12.5px] text-[var(--text-muted)]">
                        {dateString}
                      </td>

                      <td className="py-3.5 px-6 text-right">
                        <Button variant="secondary" size="sm" asChild>
                          <Link href={href}>
                            {run.status === 'running' || run.status === 'queued' ? 'Open Run' : 'Open'}
                          </Link>
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <Pagination
            page={meta.page}
            limit={meta.limit}
            total={meta.total}
            totalPages={meta.totalPages}
            loading={loading}
            onPageChange={setPage}
          />
        </div>
      </StateView>
    </div>
  )
}
