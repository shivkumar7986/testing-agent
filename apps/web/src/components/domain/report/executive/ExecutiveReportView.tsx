'use client'

// Linear, single-column, read-only executive report document with full multi-theme, dark mode, and A4 print support.
// Main entry point: ExecutiveReportView.
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { buildReportModel, type FindingLike, type IssueView } from '@/lib/reportModel'
import { summarizeValidationCoverage } from '@/components/domain/ValidationCoverageCard'
import { ScreenshotLightbox } from '@/components/domain/report/ScreenshotLightbox'
import type { Run } from '@/mocks/data/runs.mock'
import { ReportActionBar } from './ReportActionBar'
import { ReportCoverCard } from './ReportCoverCard'
import { ReportVerdictCard } from './ReportVerdictCard'
import { ReportTestedSection } from './ReportTestedSection'
import { ReportIssuesSection } from './ReportIssuesSection'
import { ReportValidationSection } from './ReportValidationSection'
import { ReportEvidenceSection } from './ReportEvidenceSection'
import { ReportSiteHealthSection } from './ReportSiteHealthSection'
import { ReportDocumentFooter } from './ReportDocumentFooter'
import {
  collectReportCaptures,
  computePassRate,
  resolveRunOverview,
  resolveShareMetadata,
  resolveSiteInfo,
  resolveVideoUrl,
  selectEvidenceCaptures,
} from './reportHelpers'

// --- Types & Constants ---

interface ExecutiveReportViewProps {
  run: Run
}

// --- Component ---

// Orchestrates all linear read-only sections of the executive report and wires the shared screenshot lightbox.
export function ExecutiveReportView({ run }: ExecutiveReportViewProps) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  useEffect(() => {
    setLightboxIndex(null)
  }, [run.id])

  const fallbackPath = run.testScope?.startPath || '/'
  const overview = useMemo(() => resolveRunOverview(run), [run])
  const siteInfo = useMemo(() => resolveSiteInfo(run), [run])
  const videoUrl = useMemo(() => resolveVideoUrl(run), [run])
  const shareMeta = useMemo(() => resolveShareMetadata(run), [run])

  const findingsList = useMemo<FindingLike[]>(
    () => (Array.isArray(run.findings) ? run.findings : []),
    [run.findings]
  )

  const reportModel = useMemo(
    () =>
      buildReportModel({
        run,
        stepLogs: run.stepLogs || [],
        findings: findingsList,
        scope: run.testScope,
        overview,
      }),
    [run, findingsList, overview]
  )

  // Combine critical, major, and minor findings for the active non-info issues list
  const activeIssues = useMemo<IssueView[]>(
    () => [...reportModel.issues, ...reportModel.otherObservations],
    [reportModel.issues, reportModel.otherObservations]
  )

  const validationSummary = useMemo(
    () => summarizeValidationCoverage(run.stepLogs || [], fallbackPath, run.websiteName),
    [run.stepLogs, fallbackPath, run.websiteName]
  )

  const allCaptures = useMemo(
    () => collectReportCaptures(run, reportModel.timeline, fallbackPath),
    [run, reportModel.timeline, fallbackPath]
  )

  const evidenceCaptures = useMemo(
    () => selectEvidenceCaptures(allCaptures, activeIssues, 6),
    [allCaptures, activeIssues]
  )

  const passRate = computePassRate(reportModel.stats, run)

  const openIssueScreenshot = useCallback(
    (issue: IssueView) => {
      if (allCaptures.length === 0) return
      let idx = -1
      if (issue.jumpLogId) {
        idx = allCaptures.findIndex((c) => c.logId === issue.jumpLogId)
      }
      if (idx === -1 && issue.screenshotUrl) {
        idx = allCaptures.findIndex((c) => c.screenshotUrl === issue.screenshotUrl)
      }
      if (idx >= 0) setLightboxIndex(idx)
    },
    [allCaptures]
  )

  return (
    <article className="mx-auto w-full  space-y-6 pb-8 animate-enter print:max-w-none print:space-y-4 print:pb-0">
      <ReportActionBar runId={run.id} shareMeta={shareMeta} />

      <ReportCoverCard
        run={run}
        verdict={reportModel.verdict}
        verdictLabel={reportModel.verdictLabel}
        passRate={passRate}
        startPath={fallbackPath}
        stats={reportModel.stats}
        activeIssues={activeIssues}
        issueDelta={reportModel.issueDelta}
      />

      <ReportVerdictCard
        verdict={reportModel.verdict}
        verdictLabel={reportModel.verdictLabel}
        headline={reportModel.verdictHeadline}
        plainSummary={reportModel.verdictSummary}
        websiteName={run.websiteName}
        environment={run.environment}
        overview={overview}
        fallbackNextStep={reportModel.nextSteps[0]}
      />

      <ReportTestedSection items={reportModel.tested} stats={reportModel.stats} />

      <ReportIssuesSection
        runId={run.id}
        activeIssues={activeIssues}
        issueDelta={reportModel.issueDelta}
        infoFindings={reportModel.infoFindings}
        onOpenIssueScreenshot={openIssueScreenshot}
      />

      <ReportValidationSection summary={validationSummary} />

      <ReportEvidenceSection
        captures={evidenceCaptures}
        totalCapturesCount={allCaptures.length}
        videoUrl={videoUrl}
        onOpenCapture={setLightboxIndex}
      />

      <ReportSiteHealthSection siteInfo={siteInfo} />

      <ReportDocumentFooter run={run} />

      <ScreenshotLightbox
        captures={allCaptures}
        activeIndex={lightboxIndex}
        onChangeIndex={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />
    </article>
  )
}
