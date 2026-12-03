'use client'

import React, { useState } from 'react'
import Link from 'next/link'
import { Plus, ChevronDown, RefreshCw, ArrowUpRight, Check, CheckCircle2 } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { EnvBadge, type EnvValue } from '@/components/domain/EnvBadge'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import { RunningInBackgroundCard } from '@/components/dashboard/RunningInBackgroundCard'
import { paginateArray } from '@/lib/pagination'
import { cn } from '@/lib/utils'
import { useUIStore } from '@/stores/ui.store'
import { apiClient } from "@/lib/apiClient"
import type { Website } from '@/mocks/data/websites.mock'
import type { Task } from '@/mocks/data/tasks.mock'
import type { Run } from '@/mocks/data/runs.mock'
import type { TestPlan } from '@/mocks/data/plans.mock'
import { toast } from 'sonner'

const ENV_OPTIONS = [
  { label: 'All environments', value: 'all', dot: null },
  { label: 'Production', value: 'production', dot: 'bg-rose-500' },
  { label: 'Staging', value: 'staging', dot: 'bg-sky-500' },
  { label: 'QA', value: 'qa', dot: 'bg-emerald-500' },
  { label: 'Dev', value: 'dev', dot: 'bg-neutral-400' },
]

interface QALeadDashboardProps {
  websites: Website[]
  tasks: Task[]
  runs: Run[]
  plans: TestPlan[]
  loading: boolean
  onReload: () => void
}

export function QALeadDashboard({
  websites,
  tasks,
  runs,
  plans,
  loading,
  onReload,
}: QALeadDashboardProps) {
  const { openFormDrawer } = useUIStore()
  const [selectedEnv, setSelectedEnv] = useState('All environments')
  const [envOpen, setEnvOpen] = useState(false)
  const [runsPage, setRunsPage] = useState(1)
  const [runsLimit, setRunsLimit] = useState(5)

  const isAllEnvs = selectedEnv === 'All environments' || selectedEnv === 'all'
  const matchesEnv = (env?: string) => {
    if (isAllEnvs) return true
    if (!env) return false
    return env.toLowerCase() === selectedEnv.toLowerCase()
  }

  // Filter runs by selected environment
  const filteredRuns = runs.filter((run) => matchesEnv(run.environment))
  const filteredWebsites = websites.filter(
    (w) => w.status !== 'archived' && matchesEnv(w.environment)
  )

  // Dynamic Plans awaiting sign-off
  const pendingPlans = plans.filter(
    (p) => (p.status === 'in_review' || p.status === 'draft')
  )

  // 14 Stability bars
  const STABILITY_BARS = [
    { height: 68 },
    { height: 74 },
    { height: 70 },
    { height: 86 },
    { height: 80 },
    { height: 72 },
    { height: 85 },
    { height: 92 },
    { height: 84 },
    { height: 78 },
    { height: 88 },
    { height: 82 },
    { height: 90 },
    { height: 86 },
  ]

  // Dynamic review plans directly derived from `plans` prop
  const inReviewPlans = plans.filter((p) => p.status === 'in_review')
  const basePlans =
    inReviewPlans.length > 0
      ? inReviewPlans
      : plans.filter((p) => p.status === 'in_review' || p.status === 'draft')

  const dynamicLeadPlans = basePlans.map((p) => {
    const associatedTask = tasks.find(
      (t) => t.id === p.taskId || t.currentPlanId === p.id
    )
    const associatedWebsite = associatedTask
      ? websites.find((w) => w.id === associatedTask.websiteId)
      : websites.find((w) =>
          p.summary?.toLowerCase().includes(w.name.toLowerCase())
        )

    const env = (associatedWebsite?.environment ||
      (associatedTask as any)?.environment ||
      'staging') as EnvValue
    const createdDate = new Date(p.createdAt || Date.now())
    const diffMins = Math.max(
      1,
      Math.floor((Date.now() - createdDate.getTime()) / 60000)
    )
    const timeAgo =
      diffMins < 60 ? `${diffMins}m ago` : `${Math.floor(diffMins / 60)}h ago`

    return {
      id: p.id,
      title: associatedTask?.title
        ? `${associatedTask.title} (v${p.version})`
        : p.summary || `Test Plan v${p.version}`,
      website:
        associatedTask?.websiteName ||
        associatedWebsite?.name ||
        'Logistics Portal',
      environment: env,
      author:
        p.generatedBy === 'ai'
          ? p.model?.includes('gemini')
            ? 'Gemini 2.5'
            : 'Ollama AI'
          : 'Karan Verma',
      casesCount: p.cases?.length || 4,
      stepsCount:
        p.cases?.reduce((acc, c) => acc + (c.steps?.length || 0), 0) || 6,
      timeAgo,
      taskId: p.taskId,
    }
  })

  // Filtered views by environment
  const filteredLeadPlans = dynamicLeadPlans.filter((p) =>
    matchesEnv(p.environment)
  )
  // Mock team runs matching Image 1
  const TEAM_RUNS = [
    {
      id: 'run-940',
      status: 'passed',
      taskTitle: 'Invoice export CSV rules',
      websiteName: 'Billing Admin',
      environment: 'qa' as EnvValue,
      author: 'Karan V.',
      engine: 'gemini-2.5-pro',
      duration: '8.1s',
      started: '14m ago',
    },
    {
      id: 'run-941',
      status: 'failed',
      taskTitle: 'Dispatcher role redirect',
      websiteName: 'Logistics Portal',
      environment: 'staging' as EnvValue,
      author: 'Karan V.',
      engine: 'ollama/qwen2.5',
      duration: '19.3s',
      started: '1h ago',
    },
    {
      id: 'run-942',
      status: 'passed',
      taskTitle: 'Guest coupon boundary',
      websiteName: 'Customer Checkout',
      environment: 'production' as EnvValue,
      author: 'Meera N.',
      engine: 'gemini-2.5-flash',
      duration: '6.8s',
      started: '3h ago',
    },
  ]

  // Config readiness list matching Image 1
  const CONFIG_READINESS = [
    { name: 'Logistics Portal', environment: 'staging' as EnvValue, statusText: '5 / 5 Ready', percent: 100, color: 'bg-emerald-500', isReady: true },
    { name: 'Billing Admin', environment: 'qa' as EnvValue, statusText: '4 / 5 Missing creds', percent: 80, color: 'bg-amber-500', isReady: false },
    { name: 'Customer Checkout', environment: 'production' as EnvValue, statusText: '5 / 5 Ready', percent: 100, color: 'bg-emerald-500', isReady: true },
  ]

  const filteredTeamRuns = TEAM_RUNS.filter((r) => matchesEnv(r.environment))
  const filteredConfigReadiness = CONFIG_READINESS.filter((c) => matchesEnv(c.environment))

  const activeWebsites = filteredWebsites
  const totalRuns =
    filteredRuns.length > 0
      ? filteredRuns.length
      : isAllEnvs
      ? 28
      : filteredTeamRuns.length

  const passedRunsCount =
    filteredRuns.length > 0
      ? filteredRuns.filter((r) => r.status === 'passed').length
      : filteredTeamRuns.filter((r) => r.status === 'passed').length

  const failedRunsCount =
    filteredRuns.length > 0
      ? filteredRuns.filter((r) => r.status === 'failed').length
      : filteredTeamRuns.filter((r) => r.status === 'failed').length

  const passRate =
    totalRuns > 0
      ? ((passedRunsCount / totalRuns) * 100).toFixed(1) + '%'
      : isAllEnvs
      ? '85.7%'
      : '100%'

  async function handleRerunLastApprovedPlan() {
    toast.info('Triggered test execution for last approved plan: Verify login & Tracking')
    try {
      if (plans.length > 0) {
        await apiClient.triggerRun(plans[0].id)
        onReload()
      }
    } catch {
      // fallback
    }
  }

  return (
    <div className="space-y-5 animate-enter select-text">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-bold text-gray-900 dark:text-white tracking-tight">
            QA Lead Overview
          </h1>
          <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
            Review and lock AI test plans, verify website configurations, and monitor team execution quality.
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {/* Environment dropdown button */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setEnvOpen((v) => !v)}
              className={cn(
                'h-9 px-3.5 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] text-[13px] font-medium text-[var(--text)] flex items-center gap-2 transition-colors select-none',
                envOpen
                  ? 'border-[#7846b9] ring-2 ring-[#7846b9]/20'
                  : 'hover:border-[var(--border-hover)]'
              )}
            >
              <span>{selectedEnv}</span>
              <ChevronDown
                className={cn(
                  'h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150',
                  envOpen && 'rotate-180'
                )}
              />
            </button>

            {envOpen && (
              <>
                <div className="fixed inset-0 z-20" onClick={() => setEnvOpen(false)} />
                <div
                  className="absolute left-0 sm:right-0 sm:left-auto top-full mt-1.5 w-48 rounded-[8px] bg-[var(--surface)] border border-[var(--border)] py-1 z-30 shadow-lg animate-enter"
                >
                  {ENV_OPTIONS.map((opt) => {
                    const isSelected = selectedEnv === opt.label
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          setSelectedEnv(opt.label)
                          setEnvOpen(false)
                        }}
                        className={cn(
                          'w-full text-left px-3.5 py-2 text-[12px] flex items-center justify-between transition-colors',
                          isSelected
                            ? 'bg-[#f1edf8] dark:bg-emerald-950/40 text-[#7846b9] font-semibold'
                            : 'text-[var(--text)] hover:bg-[var(--hover-row)]'
                        )}
                      >
                        <div className="flex items-center gap-2">
                          {opt.dot ? (
                            <span className={cn('h-2 w-2 rounded-full shrink-0', opt.dot)} />
                          ) : (
                            <span className="h-2 w-2 rounded-full border border-gray-300 shrink-0" />
                          )}
                          <span>{opt.label}</span>
                        </div>
                        {isSelected && <Check className="h-3.5 w-3.5 text-[#7846b9]" />}
                      </button>
                    )
                  })}
                </div>
              </>
            )}
          </div>

          {/* + Add website */}
          <Button
            variant="secondary"
            size="md"
            type="button"
            onClick={() => openFormDrawer('add-website')}
            className="gap-1.5 font-medium"
          >
            <Plus className="h-3.5 w-3.5" /> Add website
          </Button>

          {/* + Create task */}
          <Button
            variant="primary"
            size="md"
            type="button"
            onClick={() => openFormDrawer('create-task')}
            className="gap-1.5 font-medium bg-[#7846b9] hover:bg-[#603894] text-white"
          >
            <Plus className="h-3.5 w-3.5" /> Create task
          </Button>
        </div>
      </div>

      {/* Row 1: 4 Top Metric Cards matching Image 1 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Card 1: Awaiting my approval */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            Awaiting my approval
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {pendingPlans.length > 0 ? pendingPlans.length : filteredLeadPlans.length}
            </span>
            <span className="text-[12px] font-medium text-amber-600 dark:text-amber-400">
              {filteredLeadPlans.filter((p) => p.casesCount >= 4).length} P1 urgent
            </span>
          </div>
        </Card>

        {/* Card 2: Websites & config */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            Websites & config
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {activeWebsites.length}
            </span>
            <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
              {isAllEnvs ? '1 incomplete' : `${selectedEnv} scope`}
            </span>
          </div>
        </Card>

        {/* Card 3: Team runs (7 days) */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            Team runs (7 days)
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {totalRuns}
            </span>
            <span className="mono-data text-[12px] font-semibold text-emerald-600 dark:text-emerald-400">
              {passedRunsCount} passed
            </span>
          </div>
        </Card>

        {/* Card 4: Release pass rate */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            Release pass rate
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {passRate}
            </span>
            <span className="mono-data text-[12px] font-semibold text-rose-600 dark:text-rose-400">
              {failedRunsCount} failures
            </span>
          </div>
        </Card>
      </div>

      {/* Row 2: Plans Awaiting Sign-Off (8 cols) & Website Config Readiness (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: Plans Awaiting Sign-Off */}
        <div className="lg:col-span-8">
          <Card className="p-5 flex flex-col justify-between min-h-[300px]">
            <div>
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2">
                  <h2 className="text-[14px] font-bold text-gray-900 dark:text-white">
                    Plans Awaiting Sign-Off
                  </h2>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEF3C7] text-[#D97706] dark:bg-amber-950/40 dark:text-amber-400">
                    {filteredLeadPlans.length} pending
                  </span>
                </div>
              </div>

              {/* Plans list */}
              <div className="space-y-3">
                {filteredLeadPlans.length === 0 ? (
                  <div className="p-8 text-center text-[var(--text-muted)] text-[13px] border border-dashed border-[var(--border)] rounded-lg">
                    No pending plans awaiting sign-off for {selectedEnv} environment.
                  </div>
                ) : (
                  filteredLeadPlans.map((plan) => (
                    <div
                      key={plan.id}
                      className="p-3.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)] transition-colors flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0 space-y-1">
                        <h3 className="font-semibold text-[13px] text-[var(--text)] truncate">
                          {plan.title}
                        </h3>
                        <div className="flex items-center gap-2 text-[12px] text-[var(--text-muted)] flex-wrap">
                          <span className="font-medium text-[var(--text)]">
                            {plan.website}
                          </span>
                          <EnvBadge env={plan.environment} />
                          <span>·</span>
                          <span>By {plan.author}</span>
                          <span>·</span>
                          <span>{plan.casesCount} cases</span>
                          <span>·</span>
                          <span>{plan.stepsCount} steps</span>
                          <span>·</span>
                          <span>{plan.timeAgo}</span>
                        </div>
                      </div>

                      <Button variant="secondary" size="sm" asChild className="shrink-0 h-8 px-3 text-[12px] gap-1">
                        <Link href={`/plans/${plan.id}`}>
                          Inspect &amp; Approve <ArrowUpRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        </Link>
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </Card>
        </div>

        {/* Right: Website Config Readiness */}
        <div className="lg:col-span-4">
          <Card className="p-5 flex flex-col justify-between min-h-[300px]">
            <div>
              <h2 className="text-[14px] font-bold text-[var(--text)] mb-4">
                Website Config Readiness
              </h2>

              <div className="space-y-4">
                {filteredConfigReadiness.length === 0 ? (
                  <div className="p-8 text-center text-[var(--text-muted)] text-[13px] border border-dashed border-[var(--border)] rounded-lg">
                    No website configurations found for {selectedEnv} environment.
                  </div>
                ) : (
                  filteredConfigReadiness.map((item) => (
                    <div key={item.name} className="space-y-1.5">
                      <div className="flex items-center justify-between text-[12px]">
                        <span className="font-medium text-[var(--text)]">
                          {item.name}
                        </span>
                        <span
                          className={cn(
                            'mono-data font-semibold text-[11px]',
                            item.isReady
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-amber-600 dark:text-amber-400'
                          )}
                        >
                          {item.statusText}
                        </span>
                      </div>
                      <div className="h-1.5 w-full bg-[var(--track-bg)] rounded-full overflow-hidden">
                        <div
                          className={cn('h-full rounded-full transition-all duration-300', item.color)}
                          style={{ width: `${item.percent}%` }}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Bottom action button */}
            <div className="pt-4 mt-4 border-t border-[var(--border)]">
              <Button
                variant="secondary"
                onClick={handleRerunLastApprovedPlan}
                className="w-full h-9 text-[12px] gap-1.5"
              >
                <RefreshCw className="h-3.5 w-3.5 text-[var(--text-muted)]" /> Re-run last approved plan
              </Button>
            </div>
          </Card>
        </div>
      </div>

      {/* Running in Background */}
      <RunningInBackgroundCard runs={runs} onRunCompleted={onReload} />

      {/* Row 3: Recent Team Runs (8 cols) & 14-Day Stability (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: Recent Team Runs */}
        <div className="lg:col-span-8">
          <Card className="p-0 overflow-hidden">
            <div className="p-4 border-b border-[var(--border)] bg-[#d1ddee] dark:bg-[var(--surface-elevated)] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <h2 className="text-[14px] font-bold text-gray-900 dark:text-white">
                  Recent Team Runs
                </h2>
                <span className="hidden sm:inline text-[12px] text-gray-400 dark:text-neutral-500">
                  QA Lead has full audit & export access
                </span>
              </div>
              <TableRowsSelect
                limit={runsLimit}
                pageSizeOptions={[5, 10, 20]}
                onLimitChange={(nextLimit) => {
                  setRunsLimit(nextLimit)
                  setRunsPage(1)
                }}
              />
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                    <th className="text-left py-2.5 px-4 w-28">STATUS</th>
                    <th className="text-left py-2.5 px-4">TASK / WEBSITE</th>
                    <th className="text-left py-2.5 px-4">AUTHOR</th>
                    <th className="text-left py-2.5 px-4">ENGINE</th>
                    <th className="text-left py-2.5 px-4">DURATION</th>
                    <th className="text-right py-2.5 px-4">STARTED</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {filteredTeamRuns.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-[var(--text-muted)] text-[13px]">
                        No team runs found for {selectedEnv} environment.
                      </td>
                    </tr>
                  ) : (
                    paginateArray(filteredTeamRuns, runsPage, runsLimit).items.map((run) => (
                      <tr
                        key={run.id}
                        className="hover:bg-[var(--hover-row)] transition-colors"
                      >
                        <td className="py-3 px-4">
                          {run.status === 'passed' ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[#DCFCE7] text-[#16A34A] dark:bg-emerald-950/40 dark:text-emerald-400">
                              ✓ Passed
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[#FEE2E2] text-[#DC2626] dark:bg-rose-950/40 dark:text-rose-400">
                              ✕ Failed
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4">
                          <Link
                            href={run.status === 'running' || run.status === 'queued' ? `/runs/${run.id}` : `/reports/${run.id}`}
                            className="font-semibold text-[var(--text)] hover:text-[var(--primary)] transition-colors block leading-snug"
                          >
                            {run.taskTitle}
                          </Link>
                          <div className="flex items-center gap-2 mt-0.5">
                            <span className="text-[11px] text-[var(--text-muted)]">
                              {run.websiteName}
                            </span>
                            <EnvBadge env={run.environment} />
                          </div>
                        </td>
                        <td className="py-3 px-4 text-[12px] text-[var(--text)]">
                          {run.author}
                        </td>
                        <td className="py-3 px-4 mono-data text-[12px] text-[var(--text-muted)]">
                          {run.engine}
                        </td>
                        <td className="py-3 px-4 mono-data text-[12px] text-[var(--text)]">
                          {run.duration}
                        </td>
                        <td className="py-3 px-4 text-right text-[12px] text-[var(--text-muted)]">
                          {run.started}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {(() => {
              const paged = paginateArray(filteredTeamRuns, runsPage, runsLimit)
              return (
                <Pagination
                  page={paged.meta.page}
                  limit={paged.meta.limit}
                  total={paged.meta.total}
                  totalPages={paged.meta.totalPages}
                  pageSizeOptions={[5, 10, 20]}
                  onPageChange={setRunsPage}
                />
              )
            })()}
          </Card>
        </div>

        {/* Right: 14-Day Stability */}
        <div className="lg:col-span-4">
          <Card className="p-5 flex flex-col justify-between h-full min-h-[220px]">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-[14px] font-bold text-gray-900 dark:text-white">
                14-Day Stability
              </h2>
              <span className="mono-data font-bold text-[14px] text-gray-700 dark:text-gray-200">
                85.7%
              </span>
            </div>

            {/* Stability Bars */}
            <div className="flex-1 flex items-end justify-between gap-1.5 pt-4 pb-2 px-1">
              {STABILITY_BARS.map((bar, i) => (
                <div key={i} className="flex-1 flex flex-col items-center h-full justify-end group">
                  <div
                    className="w-full rounded-t-[3px] bg-[#D4D7F8] dark:bg-[#3E4378] group-hover:bg-[#7846b9] transition-colors duration-150"
                    style={{ height: `${bar.height}%` }}
                    title={`Day ${i + 1}: ${bar.height}%`}
                  />
                </div>
              ))}
            </div>

            {/* Bottom Timeline Labels */}
            <div className="flex justify-between items-center text-[11px] mono-data text-[var(--text-muted)] pt-2 border-t border-[var(--border)]">
              <span>14d ago</span>
              <span>Today</span>
            </div>
          </Card>
        </div>
      </div>
    </div>
  )
}

