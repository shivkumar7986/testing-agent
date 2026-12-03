"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Plus, ChevronDown, RefreshCw, Play, Sparkles, ArrowUpRight } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EnvBadge, type EnvValue } from "@/components/domain/EnvBadge";
import { Pagination, TableRowsSelect } from "@/components/data/Pagination";
import { RunningInBackgroundCard } from "@/components/dashboard/RunningInBackgroundCard";
import { paginateArray } from "@/lib/pagination";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/stores/ui.store";
import { apiClient } from "@/lib/apiClient";
import type { Website } from "@/mocks/data/websites.mock";
import type { Task } from "@/mocks/data/tasks.mock";
import type { Run } from "@/mocks/data/runs.mock";
import type { TestPlan } from "@/mocks/data/plans.mock";
import { toast } from "sonner";

const ENV_OPTIONS = [
  { label: "All environments", value: "all", dot: null },
  { label: "Production", value: "production", dot: "bg-rose-500" },
  { label: "Staging", value: "staging", dot: "bg-sky-500" },
  { label: "QA", value: "qa", dot: "bg-emerald-500" },
  { label: "Dev", value: "dev", dot: "bg-neutral-400" },
];

interface QAEmployeeDashboardProps {
  websites: Website[];
  tasks: Task[];
  runs: Run[];
  plans: TestPlan[];
  loading: boolean;
  onReload: () => void;
}

export function QAEmployeeDashboard({
  websites,
  tasks,
  runs,
  plans,
  loading,
  onReload,
}: QAEmployeeDashboardProps) {
  const { openFormDrawer } = useUIStore();
  const [selectedEnv, setSelectedEnv] = useState("All environments");
  const [envOpen, setEnvOpen] = useState(false);
  const [runsPage, setRunsPage] = useState(1);
  const [runsLimit, setRunsLimit] = useState(5);

  // Dynamic Employee Tasks derived from `tasks` and `plans` props
  const baseTasks = tasks.length > 0 ? tasks : [];
  const dynamicEmployeeTasks = baseTasks.map((t) => {
    // Find associated plan for this task
    const associatedPlan =
      (t.currentPlanId
        ? plans.find(
            (p) =>
              p.id === t.currentPlanId ||
              p.id === t.currentPlanId?.replace("plan-", "p-") ||
              p.id === t.currentPlanId?.replace("p-", "plan-"),
          )
        : null) || plans.find((p) => p.taskId === t.id);

    // Find associated website for environment
    const associatedWebsite = websites.find((w) => w.id === t.websiteId);
    const env = (associatedWebsite?.environment ||
      (t as any).environment ||
      "staging") as EnvValue;

    let statusBadge = "✎ Draft";
    let badgeClass =
      "bg-[var(--surface-elevated)] border border-[var(--border)] text-[var(--text-muted)]";
    let actionType: "run" | "fix" | "open" = "open";
    let actionLabel = "Open task";
    let leadNote: string | null = null;

    if (associatedPlan?.status === "rejected" || t.status === "failed") {
      statusBadge = "✕ Needs revision";
      badgeClass =
        "bg-[#FEE2E2] text-[#DC2626] dark:bg-rose-950/40 dark:text-rose-400";
      actionType = "fix";
      actionLabel = "✦ Fix & Regenerate";
      leadNote =
        associatedPlan?.feedbackNote ||
        "Lead note: Add invalid signature 401 assertion step.";
    } else if (associatedPlan?.status === "approved" || t.status === "approved") {
      statusBadge = "✓ Approved";
      badgeClass =
        "bg-[#DCFCE7] text-[#16A34A] dark:bg-emerald-950/40 dark:text-emerald-400";
      actionType = "run";
      actionLabel = "▶ Run plan";
    } else if (associatedPlan?.status === "in_review" || t.status === "in_review") {
      statusBadge = "🕒 In review";
      badgeClass =
        "bg-[#FEF3C7] text-[#D97706] dark:bg-amber-950/40 dark:text-amber-400";
      actionType = "open";
      actionLabel = "Review plan";
      leadNote = "Submitted to QA Lead for sign-off";
    } else if (associatedPlan) {
      statusBadge = "✦ Plan Ready";
      badgeClass =
        "bg-[#f1edf8] text-[#7846b9] dark:bg-emerald-950/40 dark:text-emerald-400";
      actionType = "open";
      actionLabel = "View plan";
    }

    return {
      id: t.id,
      title: t.title,
      statusBadge,
      badgeClass,
      website: t.websiteName || associatedWebsite?.name || "Logistics Portal",
      environment: env,
      planVersion: associatedPlan ? `Plan v${associatedPlan.version}` : "Plan —",
      leadNote,
      actionType,
      actionLabel,
      planId: associatedPlan?.id || null,
    };
  });

  // Employee recent runs matching Image 2
  const EMPLOYEE_RUNS = [
    {
      id: "run-941",
      status: "failed",
      taskTitle: "Dispatcher role redirect",
      websiteName: "Logistics Portal",
      environment: "staging" as EnvValue,
      planVersion: "v2",
      duration: "19.3s",
      started: "1h ago",
    },
    {
      id: "run-940",
      status: "passed",
      taskTitle: "Invoice export CSV rules",
      websiteName: "Billing Admin",
      environment: "qa" as EnvValue,
      planVersion: "v1",
      duration: "8.1s",
      started: "3h ago",
    },
  ];

  // Assigned websites matching Image 2
  const ASSIGNED_WEBSITES = [
    {
      id: "web-1",
      name: "Logistics Portal",
      environment: "staging" as EnvValue,
      configVersion: "Config v4",
      rolesCount: "3 roles",
    },
    {
      id: "web-2",
      name: "Billing Admin",
      environment: "qa" as EnvValue,
      configVersion: "Config v2",
      rolesCount: "2 roles",
    },
  ];

  const isAllEnvs = selectedEnv === "All environments" || selectedEnv === "all";
  const matchesEnv = (env?: string) => {
    if (isAllEnvs) return true;
    if (!env) return false;
    return env.toLowerCase() === selectedEnv.toLowerCase();
  };

  const filteredTasks = dynamicEmployeeTasks.filter((t) => matchesEnv(t.environment));
  const filteredRuns = EMPLOYEE_RUNS.filter((r) => matchesEnv(r.environment));
  const filteredAssignedWebsites = ASSIGNED_WEBSITES.filter((w) => matchesEnv(w.environment));

  const totalMyTasks = filteredTasks.length;
  const draftCount = filteredTasks.filter((t) => t.statusBadge.includes("Draft")).length;
  const needsRevisionCount = filteredTasks.filter((t) => t.actionType === "fix").length;

  const totalMyRuns = isAllEnvs ? 19 : filteredRuns.length;
  const passedMyRuns = isAllEnvs ? 16 : filteredRuns.filter((r) => r.status === "passed").length;
  const failedMyRuns = isAllEnvs ? 3 : filteredRuns.filter((r) => r.status === "failed").length;

  const myPassRate =
    totalMyRuns > 0
      ? ((passedMyRuns / totalMyRuns) * 100).toFixed(1) + "%"
      : isAllEnvs
      ? "84.2%"
      : "100%";

  async function handleRunApprovedPlan(taskTitle: string, planId?: string | null) {
    if (!planId) return;
    toast.success(`Started autonomous execution: ${taskTitle}`);
    try {
      await apiClient.triggerRun(planId);
      onReload();
    } catch {
      // fallback
    }
  }

  function handleTriageClick(taskTitle: string) {
    toast.info(`Opening triage notes drawer for: ${taskTitle}`, {
      description: "You can attach assertion logs and assign to developer.",
    });
  }

  return (
    <div className="space-y-5 animate-enter select-text">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-bold text-gray-900 dark:text-white tracking-tight">
            My QA Workspace
          </h1>
          <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
            Author testing tasks, address QA Lead plan feedback, execute
            approved runs, and triage failures.
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {/* Environment dropdown button */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setEnvOpen((v) => !v)}
              className={cn(
                "h-9 px-3.5 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] text-[13px] font-medium text-[var(--text)] flex items-center gap-2 transition-colors select-none",
                envOpen
                  ? "border-[#7846b9] ring-2 ring-[#7846b9]/20"
                  : "hover:border-[var(--border-hover)]",
              )}
            >
              <span>{selectedEnv}</span>
              <ChevronDown
                className={cn(
                  "h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150",
                  envOpen && "rotate-180",
                )}
              />
            </button>

            {envOpen && (
              <>
                <div
                  className="fixed inset-0 z-20"
                  onClick={() => setEnvOpen(false)}
                />
                <div className="absolute left-0 sm:right-0 sm:left-auto top-full mt-1.5 w-48 rounded-[8px] bg-[var(--surface)] border border-[var(--border)] py-1 z-30 shadow-lg animate-enter">
                  {ENV_OPTIONS.map((opt) => {
                    const isSelected = selectedEnv === opt.label;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          setSelectedEnv(opt.label);
                          setEnvOpen(false);
                        }}
                        className={cn(
                          "w-full text-left px-3.5 py-2 text-[12px] flex items-center justify-between transition-colors",
                          isSelected
                            ? "bg-[#f1edf8] dark:bg-emerald-950/40 text-[#7846b9] font-semibold"
                            : "text-[var(--text)] hover:bg-[var(--hover-row)]",
                        )}
                      >
                        <div className="flex items-center gap-2">
                          {opt.dot ? (
                            <span
                              className={cn(
                                "h-2 w-2 rounded-full shrink-0",
                                opt.dot,
                              )}
                            />
                          ) : (
                            <span className="h-2 w-2 rounded-full border border-gray-300 shrink-0" />
                          )}
                          <span>{opt.label}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          {/* + Create task (Only task creation, no add website for employee) */}
          <Button
            variant="primary"
            size="md"
            type="button"
            onClick={() => openFormDrawer("create-task")}
            className="gap-1.5 font-medium bg-[#7846b9] hover:bg-[#603894] text-white"
          >
            <Plus className="h-3.5 w-3.5" /> Create task
          </Button>
        </div>
      </div>

      {/* Row 1: 4 Top Metric Cards matching Image 2 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Card 1: My tasks */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            My tasks
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {totalMyTasks}
            </span>
            <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
              {draftCount} draft
            </span>
          </div>
        </Card>

        {/* Card 2: Needs my revision */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            Needs my revision
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {needsRevisionCount}
            </span>
            <span className="text-[12px] font-medium text-rose-600 dark:text-rose-400">
              Lead feedback
            </span>
          </div>
        </Card>

        {/* Card 3: My runs (7 days) */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            My runs (7 days)
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {totalMyRuns}
            </span>
            <span className="mono-data text-[12px] font-semibold text-emerald-600 dark:text-emerald-400">
              {passedMyRuns} passed
            </span>
          </div>
        </Card>

        {/* Card 4: My pass rate */}
        <Card className="p-4 flex flex-col justify-between h-[105px]">
          <span className="text-[12px] font-medium text-gray-500 dark:text-neutral-400">
            My pass rate
          </span>
          <div className="flex items-baseline justify-between mt-2">
            <span className="mono-data text-[28px] font-bold text-gray-900 dark:text-white leading-none">
              {myPassRate}
            </span>
            <span className="mono-data text-[12px] font-semibold text-rose-600 dark:text-rose-400">
              {failedMyRuns} to triage
            </span>
          </div>
        </Card>
      </div>

      {/* Row 2: My Tasks & Plan Status (8 cols) & My Run Breakdown (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: My Tasks & Plan Status */}
        <div className="lg:col-span-8">
          <Card className="p-5 flex flex-col justify-between min-h-[300px]">
            <div>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-[14px] font-bold text-gray-900 dark:text-white">
                  My Tasks & Plan Status
                </h2>
                <span className="text-[12px] text-gray-400 dark:text-neutral-500">
                  Plans require QA Lead approval before running
                </span>
              </div>

              {/* Tasks list */}
              <div className="space-y-3">
                {filteredTasks.length === 0 ? (
                  <div className="p-8 text-center text-[var(--text-muted)] text-[13px] border border-dashed border-[var(--border)] rounded-lg">
                    No tasks found for {selectedEnv} environment.
                  </div>
                ) : (
                  filteredTasks.map((task) => (
                    <div
                      key={task.id}
                      className="p-3.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)] transition-colors flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
                          <Link
                            href={`/tasks/${task.id}`}
                            className="font-semibold text-[13px] text-gray-900 dark:text-white hover:text-[#7846b9] transition-colors truncate"
                          >
                            {task.title}
                          </Link>
                          <span
                            className={cn(
                              "px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0",
                              task.badgeClass,
                            )}
                          >
                            {task.statusBadge}
                          </span>
                        </div>

                        <div className="flex items-center gap-2 text-[12px] text-gray-500 dark:text-neutral-400 flex-wrap">
                          <span className="font-medium text-gray-700 dark:text-gray-300">
                            {task.website}
                          </span>
                          <EnvBadge env={task.environment} />
                          <span>·</span>
                          <span>{task.planVersion}</span>
                          {task.leadNote && (
                            <>
                              <span>·</span>
                              <span
                                className={cn(
                                  "font-medium",
                                  task.actionType === "fix"
                                    ? "text-rose-600 dark:text-rose-400"
                                    : "text-gray-500",
                                )}
                              >
                                {task.leadNote}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Action button */}
                      {task.actionType === "run" ? (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() =>
                            handleRunApprovedPlan(task.title, task.planId)
                          }
                          className="shrink-0 h-8 px-3.5 text-[12px] font-medium bg-[#7846b9] hover:bg-[#603894] text-white gap-1"
                        >
                          <Play className="h-3 w-3 fill-current" /> Run plan
                        </Button>
                      ) : task.actionType === "fix" ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          asChild
                          className="shrink-0 h-8 px-3 text-[12px] gap-1 font-medium border-gray-200"
                        >
                          <Link href={`/plans/${task.planId}`}>
                            <Sparkles className="h-3.5 w-3.5 text-[#7846b9]" />{" "}
                            Fix & Regenerate
                          </Link>
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          asChild
                          className="shrink-0 h-8 px-3 text-[12px] gap-1 font-medium border-gray-200"
                        >
                          <Link href={task.planId ? `/plans/${task.planId}` : `/tasks/${task.id}`}>
                            Open <ArrowUpRight className="h-3.5 w-3.5 text-gray-400" />
                          </Link>
                        </Button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </Card>
        </div>

        {/* Right: My Run Breakdown */}
        <div className="lg:col-span-4">
          <Card className="p-5 flex flex-col justify-between min-h-[300px]">
            <div>
              <h2 className="text-[14px] font-bold text-gray-900 dark:text-white mb-4">
                My Run Breakdown
              </h2>

              <div className="space-y-4">
                {/* Passed */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="text-[var(--text-muted)]">
                      Passed
                    </span>
                    <span className="mono-data font-semibold text-[var(--text)]">
                      16 (84.2%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-[var(--track-bg)] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 rounded-full"
                      style={{ width: "84.2%" }}
                    />
                  </div>
                </div>

                {/* Failed */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="text-[var(--text-muted)]">
                      Failed
                    </span>
                    <span className="mono-data font-semibold text-[var(--text)]">
                      2 (10.5%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-[var(--track-bg)] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-rose-500 rounded-full"
                      style={{ width: "10.5%" }}
                    />
                  </div>
                </div>

                {/* Error / Skipped */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="text-[var(--text-muted)]">
                      Error / Skipped
                    </span>
                    <span className="mono-data font-semibold text-[var(--text)]">
                      1 (5.3%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-[var(--track-bg)] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-amber-500 rounded-full"
                      style={{ width: "5.3%" }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Bottom button */}
            <div className="pt-4 mt-4 border-t border-[var(--border)]">
              <Button
                variant="secondary"
                onClick={() =>
                  toast.info("Re-running my last task: Verify login & Tracking")
                }
                className="w-full h-9 text-[12px] gap-1.5"
              >
                <RefreshCw className="h-3.5 w-3.5 text-[var(--text-muted)]" /> Re-run my
                last task
              </Button>
            </div>
          </Card>
        </div>
      </div>

      {/* Running in Background */}
      <RunningInBackgroundCard runs={runs} onRunCompleted={onReload} />

      {/* Row 3: My Recent Runs (8 cols) & Assigned Websites (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: My Recent Runs */}
        <div className="lg:col-span-8">
          <Card className="p-0 overflow-hidden">
            <div className="p-4 border-b border-[var(--border)] bg-[#d1ddee] dark:bg-[var(--surface-elevated)] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <h2 className="text-[14px] font-bold text-gray-900 dark:text-white">
                  My Recent Runs
                </h2>
                <span className="hidden sm:inline text-[12px] text-gray-400 dark:text-neutral-500">
                  Click Triage on failed runs to attach QA notes
                </span>
              </div>
              <TableRowsSelect
                limit={runsLimit}
                pageSizeOptions={[5, 10, 20]}
                onLimitChange={(nextLimit) => {
                  setRunsLimit(nextLimit);
                  setRunsPage(1);
                }}
              />
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                    <th className="text-left py-2.5 px-4 w-28">STATUS</th>
                    <th className="text-left py-2.5 px-4">TASK / WEBSITE</th>
                    <th className="text-left py-2.5 px-4">PLAN</th>
                    <th className="text-left py-2.5 px-4">DURATION</th>
                    <th className="text-left py-2.5 px-4">STARTED</th>
                    <th className="text-right py-2.5 px-4">ACTION</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {filteredRuns.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-[var(--text-muted)] text-[13px]">
                        No recent runs found for {selectedEnv} environment.
                      </td>
                    </tr>
                  ) : (
                    paginateArray(filteredRuns, runsPage, runsLimit).items.map((run) => (
                      <tr
                        key={run.id}
                        className="hover:bg-[var(--hover-row)] transition-colors"
                      >
                        <td className="py-3 px-4">
                          {run.status === "passed" ? (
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
                        <td className="py-3 px-4 mono-data text-[12px] text-[var(--text)]">
                          {run.planVersion}
                        </td>
                        <td className="py-3 px-4 mono-data text-[12px] text-[var(--text)]">
                          {run.duration}
                        </td>
                        <td className="py-3 px-4 text-[12px] text-[var(--text-muted)]">
                          {run.started}
                        </td>
                        <td className="py-3 px-4 text-right">
                          {run.status === "failed" ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => handleTriageClick(run.taskTitle)}
                              className="h-7 px-3 text-[12px] font-medium border-gray-200"
                            >
                              Triage
                            </Button>
                          ) : (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() =>
                                toast.success(`Re-triggering ${run.taskTitle}`)
                              }
                              className="h-7 px-3 text-[12px] font-medium border-gray-200 gap-1"
                            >
                              <RefreshCw className="h-3 w-3" /> Re-run
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {(() => {
              const paged = paginateArray(filteredRuns, runsPage, runsLimit);
              return (
                <Pagination
                  page={paged.meta.page}
                  limit={paged.meta.limit}
                  total={paged.meta.total}
                  totalPages={paged.meta.totalPages}
                  pageSizeOptions={[5, 10, 20]}
                  onPageChange={setRunsPage}
                />
              );
            })()}
          </Card>
        </div>

        {/* Right: Assigned Websites */}
        <div className="lg:col-span-4">
          <Card className="p-5 flex flex-col justify-between h-full min-h-[220px]">
            <div>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-[14px] font-bold text-gray-900 dark:text-white">
                  Assigned Websites
                </h2>
                <span className="text-[12px] text-gray-400 dark:text-neutral-500">
                  Rules access
                </span>
              </div>

              <div className="space-y-3">
                {filteredAssignedWebsites.length === 0 ? (
                  <div className="p-6 text-center text-[var(--text-muted)] text-[12px] border border-dashed border-[var(--border)] rounded-lg">
                    No websites assigned for {selectedEnv} environment.
                  </div>
                ) : (
                  filteredAssignedWebsites.map((site) => (
                    <div
                      key={site.id}
                      className="p-3.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)] transition-colors flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-[13px] text-gray-900 dark:text-white">
                            {site.name}
                          </span>
                          <EnvBadge env={site.environment} />
                        </div>
                        <p className="text-[11px] text-gray-400 dark:text-neutral-500 mt-0.5">
                          {site.configVersion} · {site.rolesCount}
                        </p>
                      </div>

                      <Button
                        variant="secondary"
                        size="sm"
                        asChild
                        className="h-7 px-2.5 text-[12px] font-medium border-gray-200 shrink-0"
                      >
                        <Link href={`/websites/${site.id}/config`}>
                          View rules
                        </Link>
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
