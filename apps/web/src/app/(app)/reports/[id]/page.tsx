"use client";

// Executive report route fetching a run by ID and rendering the read-only linear report document.
// Main entry point: ReportDetailPage.
import React, { useEffect, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/apiClient";
import type { Run } from "@/mocks/data/runs.mock";
import { ExecutiveReportView } from "@/components/domain/report/executive/ExecutiveReportView";

// --- Helpers ---

// Renders a calm single-column skeleton matching the executive report layout while loading.
function ReportLoadingSkeleton() {
  return (
    <div className="mx-auto w-full  space-y-5 animate-pulse">
      <div className="flex items-center justify-between">
        <div className="h-5 w-32 rounded bg-[var(--surface-elevated)]" />
        <div className="flex items-center gap-2">
          <div className="h-8 w-24 rounded-[6px] bg-[var(--surface-elevated)]" />
          <div className="h-8 w-20 rounded-[6px] bg-[var(--surface-elevated)]" />
          <div className="h-8 w-28 rounded-[6px] bg-[var(--surface-elevated)]" />
        </div>
      </div>
      <div className="h-44 rounded-xl border border-[var(--border)] bg-[var(--surface)]" />
      <div className="h-36 rounded-xl border border-[var(--border)] bg-[var(--surface)]" />
      <div className="h-52 rounded-xl border border-[var(--border)] bg-[var(--surface)]" />
    </div>
  );
}

// --- Page Component ---

// Fetches the run record and mounts the read-only ExecutiveReportView.
export default function ReportDetailPage({
  params,
}: {
  params: { id: string };
}) {
  const [run, setRun] = useState<Run | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    apiClient
      .getRunById(params.id)
      .then((data) => {
        if (!cancelled) setRun(data);
      })
      .catch(() => {
        if (!cancelled) setRun(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [params.id]);

  if (loading) return <ReportLoadingSkeleton />;

  if (!run) {
    return (
      <div className="mx-auto  py-16 text-center space-y-2">
        <p className="text-[14px] font-medium text-[var(--text)]">
          Report not found
        </p>
        <p className="text-[13px] text-[var(--text-muted)]">
          This execution report may have been removed or is unavailable.{" "}
          <Link
            href="/reports"
            className="text-[var(--primary)] hover:underline ml-1"
          >
            Back to Reports
          </Link>
        </p>
      </div>
    );
  }

  return <ExecutiveReportView run={run} />;
}
