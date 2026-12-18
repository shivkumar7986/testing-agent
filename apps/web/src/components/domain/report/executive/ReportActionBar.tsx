'use client'

// Top read-only action bar for the executive report with View Run, themed Share popover, Export Excel, and Export PDF.
// Main entry point: ReportActionBar.
import React, { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  FileSpreadsheet,
  Loader2,
  Printer,
  Share2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { apiClient } from '@/lib/apiClient'
import type { ShareMetadata } from './reportHelpers'
import { copyTextToClipboard, downloadBlobFile, formatReportDateTime } from './reportHelpers'

// --- Types & Constants ---

interface ReportActionBarProps {
  runId: string
  shareMeta: ShareMetadata
}

// --- Helpers ---

// Formats an optional share link expiry timestamp into a clear active/expired status line.
function formatExpiryStatus(expiresAt: string | null): string {
  if (!expiresAt) {
    return 'Read-only link to this executive report.'
  }
  const parsed = new Date(expiresAt)
  const label = formatReportDateTime(expiresAt) || expiresAt
  if (!Number.isNaN(parsed.getTime()) && parsed.getTime() < Date.now()) {
    return `Share link expired on ${label}.`
  }
  return `Share link active until ${label}.`
}

// --- Component ---

// Renders the non-printing top toolbar for navigating, sharing, and exporting the report.
export function ReportActionBar({ runId, shareMeta }: ReportActionBarProps) {
  const [shareOpen, setShareOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [exportingExcel, setExportingExcel] = useState(false)
  const [resolvedUrl, setResolvedUrl] = useState(shareMeta.url)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (shareMeta.url.startsWith('http://') || shareMeta.url.startsWith('https://')) {
      setResolvedUrl(shareMeta.url)
      return
    }
    const origin = window.location.origin.replace(/\/+$/, '')
    setResolvedUrl(origin ? `${origin}${shareMeta.url}` : window.location.href)
  }, [shareMeta.url])

  useEffect(() => {
    if (!shareOpen) return

    const handlePointerDown = (event: MouseEvent) => {
      if (!popoverRef.current?.contains(event.target as Node)) {
        setShareOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShareOpen(false)
    }

    document.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [shareOpen])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  async function handleCopyLink() {
    const ok = await copyTextToClipboard(resolvedUrl)
    if (!ok) return
    setCopied(true)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000)
  }

  async function handleExportExcel() {
    if (exportingExcel) return
    setExportingExcel(true)
    try {
      const { blob, filename } = await apiClient.exportRunExcel(runId)
      downloadBlobFile(blob, filename)
      toast.success('Excel report downloaded')
    } catch (err: any) {
      toast.error(err?.message || 'Failed to export Excel report')
    } finally {
      setExportingExcel(false)
    }
  }

  return (
    <div
      role="toolbar"
      aria-label="Report actions"
      className="flex flex-wrap items-center justify-between gap-3 print:hidden no-print"
    >
      <Link
        href="/reports"
        className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
      >
        <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
        <span>Back to Reports</span>
      </Link>

      <div className="flex flex-wrap items-center gap-2">
        <Link
          href={`/runs/${runId}`}
          className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[12.5px] font-medium text-[var(--text)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] transition-colors"
        >
          <span>View Run</span>
          <ArrowUpRight className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
        </Link>

        {/* Share trigger & themed popover */}
        <div ref={popoverRef} className="relative">
          <button
            type="button"
            aria-expanded={shareOpen}
            aria-haspopup="dialog"
            onClick={() => setShareOpen((prev) => !prev)}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[12.5px] font-medium text-[var(--text)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] transition-colors cursor-pointer"
          >
            <Share2 className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
            <span>Share</span>
          </button>

          {shareOpen && (
            <div
              role="dialog"
              aria-label="Share report link"
              className="absolute right-0 mt-2 z-40 w-[300px] sm:w-[360px] rounded-xl border border-[var(--border-hover)] bg-[var(--surface)] p-4 shadow-xl space-y-3 animate-enter"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-[var(--text)]">
                  Share Report
                </span>
                <button
                  type="button"
                  onClick={() => setShareOpen(false)}
                  aria-label="Close share menu"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--text)] transition-colors cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={resolvedUrl}
                  aria-label="Shareable report URL"
                  onFocus={(event) => event.currentTarget.select()}
                  className="h-8 flex-1 min-w-0 rounded-[6px] border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 font-mono text-[11.5px] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)]"
                />
                <button
                  type="button"
                  onClick={handleCopyLink}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] bg-[var(--primary)] text-[var(--primary-text)] hover:bg-[var(--primary-hover)] text-[12px] font-medium transition-colors shrink-0 cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 shrink-0" />
                      <span>Copied!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5 shrink-0" />
                      <span>Copy Link</span>
                    </>
                  )}
                </button>
              </div>

              <p className="text-[11.5px] text-[var(--text-muted)] leading-relaxed">
                {formatExpiryStatus(shareMeta.expiresAt)}
              </p>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={handleExportExcel}
          disabled={exportingExcel}
          className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[12.5px] font-medium text-[var(--text)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] disabled:opacity-60 disabled:cursor-not-allowed transition-colors cursor-pointer"
        >
          {exportingExcel ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-muted)] shrink-0" />
          ) : (
            <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
          )}
          <span>{exportingExcel ? 'Exporting...' : 'Export Excel'}</span>
        </button>

        <button
          type="button"
          onClick={() => typeof window !== 'undefined' && window.print()}
          className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-[6px] bg-[var(--primary)] text-[var(--primary-text)] hover:bg-[var(--primary-hover)] text-[12.5px] font-medium transition-colors cursor-pointer"
        >
          <Printer className="h-3.5 w-3.5 shrink-0" />
          <span>Export PDF</span>
        </button>
      </div>
    </div>
  )
}
