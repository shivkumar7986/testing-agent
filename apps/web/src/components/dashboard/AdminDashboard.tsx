"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { StatusBadge, type StatusValue } from "@/components/domain/StatusBadge";
import { EnvBadge, type EnvValue } from "@/components/domain/EnvBadge";
import { Pagination, TableRowsSelect } from "@/components/data/Pagination";
import {
  RunningInBackgroundCard,
  RunningNowKpiCard,
} from "@/components/dashboard/RunningInBackgroundCard";
import { apiClient } from "@/lib/apiClient";
import type { PaginationMeta } from "@/lib/pagination";
import type { Website } from "@/mocks/data/websites.mock";
import type { Task } from "@/mocks/data/tasks.mock";
import type { Run } from "@/mocks/data/runs.mock";
import type { TestPlan } from "@/mocks/data/plans.mock";

interface AdminDashboardProps {
  websites: Website[];
  tasks: Task[];
  runs: Run[];
  plans: TestPlan[];
  loading: boolean;
  onReload?: () => Promise<void> | void;
}

export function AdminDashboard({
  websites,
  tasks,
  runs,
  loading,
  onReload,
}: AdminDashboardProps) {
  const [runsPage, setRunsPage] = useState(1);
  const [runsLimit, setRunsLimit] = useState(5);
  const [paginatedRuns, setPaginatedRuns] = useState<Run[]>([]);
  const [runsMeta, setRunsMeta] = useState<PaginationMeta>({
    total: 0,
    page: 1,
    limit: 5,
    totalPages: 1,
  });
  const [runsLoading, setRunsLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRunsLoading(true);
    apiClient
      .getRunsPaginated({ page: runsPage, limit: runsLimit })
      .then((res) => {
        if (cancelled) return;
        setPaginatedRuns(res.items);
        setRunsMeta(res.meta);
        if (res.meta.page !== runsPage) setRunsPage(res.meta.page);
      })
      .finally(() => {
        if (!cancelled) setRunsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runsPage, runsLimit, runs.length]);

  const activeWebsites = websites.filter((w) => w.status !== "archived");
  const activeTasks = tasks.filter((t) => t.status !== "archived");
  const totalRuns = Math.max(runsMeta.total, runs.length);
  const passedRuns = runs.filter((r) => r.status === "passed").length;
  const passRate =
    runs.length > 0 ? ((passedRuns / runs.length) * 100).toFixed(1) : "0.0";

  return (
    <div className="space-y-6 animate-enter pb-10">
      {/* Header */}
      <div>
        <h1 className="text-[24px] font-bold text-[var(--text)] tracking-tight leading-tight">
          Dashboard
        </h1>
        <p className="text-[13px] text-[var(--text-muted)] mt-1">
          Overview of registered websites, active tasks, and test plan runs.
        </p>
      </div>

      {/* Clickable Metric Cards (4 columns when live runs are active) */}
      <div
        className={`grid grid-cols-1 gap-4 ${
          runs.some((r) => r.status === "running" || r.status === "queued")
            ? "sm:grid-cols-2 lg:grid-cols-4"
            : "sm:grid-cols-3"
        }`}
      >
        <Link href="/websites" className="group block">
          <Card className="p-4 flex flex-col justify-between h-[105px] hover:border-[var(--primary)]/50 hover:shadow-sm transition-all cursor-pointer">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-[var(--text-muted)] group-hover:text-[var(--text)] transition-colors">
                Total Websites
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 text-[var(--text-muted)] group-hover:text-[var(--primary)] transition-colors" />
            </div>
            <div className="flex items-baseline justify-between mt-2">
              <span className="mono-data text-[28px] font-bold text-[var(--text)] leading-none">
                {loading ? "—" : activeWebsites.length}
              </span>
              <span className="text-[12px] text-[var(--text-muted)]">
                active apps
              </span>
            </div>
          </Card>
        </Link>

        <Link href="/tasks" className="group block">
          <Card className="p-4 flex flex-col justify-between h-[105px] hover:border-[var(--primary)]/50 hover:shadow-sm transition-all cursor-pointer">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-[var(--text-muted)] group-hover:text-[var(--text)] transition-colors">
                Active Tasks
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 text-[var(--text-muted)] group-hover:text-[var(--primary)] transition-colors" />
            </div>
            <div className="flex items-baseline justify-between mt-2">
              <span className="mono-data text-[28px] font-bold text-[var(--text)] leading-none">
                {loading ? "—" : activeTasks.length}
              </span>
              <span className="text-[12px] text-[var(--text-muted)]">
                configured tests
              </span>
            </div>
          </Card>
        </Link>

        <Link href="/reports" className="group block">
          <Card className="p-4 flex flex-col justify-between h-[105px] hover:border-[var(--primary)]/50 hover:shadow-sm transition-all cursor-pointer">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-[var(--text-muted)] group-hover:text-[var(--text)] transition-colors">
                Plan Runs
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 text-[var(--text-muted)] group-hover:text-[var(--primary)] transition-colors" />
            </div>
            <div className="flex items-baseline justify-between mt-2">
              <span className="mono-data text-[28px] font-bold text-[var(--text)] leading-none">
                {loading ? "—" : totalRuns}
              </span>
              <span className="mono-data text-[12px] font-semibold text-emerald-600 dark:text-emerald-400">
                {passRate}% pass
              </span>
            </div>
          </Card>
        </Link>

        <RunningNowKpiCard runs={runs} />
      </div>

      {/* Running in Background */}
      <RunningInBackgroundCard
        runs={runs}
        onRunCompleted={() => {
          onReload?.();
        }}
      />

      {/* Recent Runs */}
      <Card className="p-0 overflow-hidden">
        <div className="p-4 pb-3 border-b border-[var(--border)] bg-[#d1ddee] dark:bg-[var(--surface-elevated)] flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-[14px] font-semibold text-[var(--text)]">
            Recent Runs
          </h3>
          <div className="flex items-center gap-3">
            <TableRowsSelect
              limit={runsLimit}
              pageSizeOptions={[5, 10, 20]}
              loading={runsLoading}
              onLimitChange={(nextLimit) => {
                setRunsLimit(nextLimit);
                setRunsPage(1);
              }}
            />
            <Button variant="ghost" size="sm" asChild>
              <Link href="/reports">View All Reports →</Link>
            </Button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                <th className="text-left py-2.5 px-4 w-20">ID</th>
                <th className="text-left py-2.5 px-4">Task Name</th>
                <th className="text-left py-2.5 px-4">Website Name</th>
                <th className="text-left py-2.5 px-4 w-28">Status</th>
                <th className="text-right py-2.5 px-4 w-28">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {paginatedRuns.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="py-8 text-center text-[var(--text-muted)] text-[13px]"
                  >
                    {runsLoading ? "Loading runs..." : "No test runs recorded yet."}
                  </td>
                </tr>
              ) : (
                paginatedRuns.map((run, idx) => {
                  const isActive = run.status === "running" || run.status === "queued";
                  return (
                    <tr
                      key={run.id}
                      className="hover:bg-[var(--hover-row)] transition-colors"
                    >
                      <td className="py-3 px-4 mono-data text-[12px] text-[var(--text-muted)]">
                        <Link
                          href={`/runs/${run.id}`}
                          className="hover:text-[var(--primary)]"
                        >
                          #{Math.max(1, runsMeta.total - ((runsMeta.page - 1) * runsMeta.limit + idx))}
                        </Link>
                      </td>
                      <td className="py-3 px-4 font-medium text-[var(--text)]">
                        <Link
                          href={`/runs/${run.id}`}
                          className="hover:text-[var(--primary)] leading-snug block"
                        >
                          {run.taskTitle || run.taskId}
                        </Link>
                      </td>
                      <td className="py-3 px-4 text-[12.5px] text-[var(--text-muted)]">
                        <div className="flex items-center gap-2">
                          <span>{run.websiteName || "Target"}</span>
                          <EnvBadge env={(run.environment || "dev") as EnvValue} />
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <StatusBadge status={run.status as StatusValue} />
                      </td>
                      <td className="py-3 px-4 text-right">
                        <Button variant="secondary" size="sm" asChild className="h-7 text-[11px] px-2.5">
                          <Link href={isActive ? `/runs/${run.id}` : `/reports/${run.id}`}>
                            {isActive ? "Live Run" : "Report"}
                          </Link>
                        </Button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          page={runsMeta.page}
          limit={runsMeta.limit}
          total={runsMeta.total}
          totalPages={runsMeta.totalPages}
          pageSizeOptions={[5, 10, 20]}
          loading={runsLoading}
          onPageChange={setRunsPage}
        />
      </Card>
    </div>
  );
}
