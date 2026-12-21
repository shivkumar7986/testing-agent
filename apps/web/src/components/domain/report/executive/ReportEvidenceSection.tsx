'use client'

// Section 4 (Visual Evidence & Recording): prioritized real screenshot grid and expandable WebM session player.
// Main entry point: ReportEvidenceSection.
import React, { useState } from 'react'
import { Download, Film, Play, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { IndexedCapture } from './reportHelpers'

// --- Types & Constants ---

interface ReportEvidenceSectionProps {
  captures: IndexedCapture[]
  totalCapturesCount: number
  videoUrl: string | null
  onOpenCapture: (captureIndex: number) => void
}

// --- Helpers ---

// Maps capture step status into a quiet 6px semantic indicator dot class.
function getCaptureDotClass(status: string): string {
  if (status === 'passed') return 'bg-emerald-500'
  if (status === 'failed') return 'bg-rose-600 dark:bg-rose-500 print:bg-rose-600'
  if (status === 'blocked' || status === 'skipped') return 'bg-amber-500'
  return 'bg-[var(--text-muted)]'
}

// --- Component ---

// Renders Section 4 conditionally when real screenshots or a session recording exist.
export function ReportEvidenceSection({
  captures,
  totalCapturesCount,
  videoUrl,
  onOpenCapture,
}: ReportEvidenceSectionProps) {
  const [showPlayer, setShowPlayer] = useState(false)
  const [videoError, setVideoError] = useState(false)

  if (captures.length === 0 && !videoUrl) return null

  const headerMeta =
    captures.length > 0
      ? totalCapturesCount > captures.length
        ? `Showing ${captures.length} key captures of ${totalCapturesCount}`
        : `${captures.length} ${captures.length === 1 ? 'capture' : 'captures'}`
      : 'Session recording'

  return (
    <section
      aria-labelledby="exec-section-evidence"
      className="space-y-2.5 print-avoid-break print:break-inside-avoid"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="exec-section-evidence"
          className="text-[15px] font-semibold tracking-tight text-[var(--text)]"
        >
          Visual Evidence &amp; Recording
        </h2>
        <span className="font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
          {headerMeta}
        </span>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
        {captures.length > 0 && (
          <div
            className={cn(
              'p-5 grid gap-3.5',
              captures.length <= 2
                ? 'grid-cols-1 sm:grid-cols-2'
                : 'grid-cols-2 md:grid-cols-3'
            )}
          >
            {captures.map(({ capture, captureIndex }) => (
              <button
                key={capture.logId}
                type="button"
                onClick={() => onOpenCapture(captureIndex)}
                className="group text-left rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)] overflow-hidden transition-colors cursor-pointer"
              >
                <div className="aspect-[16/10] w-full bg-[var(--surface-elevated)] border-b border-[var(--border)] overflow-hidden">
                  <img
                    src={capture.screenshotUrl}
                    alt={`Capture: ${capture.title}`}
                    loading="lazy"
                    className="h-full w-full object-cover object-top group-hover:scale-[1.02] transition-transform"
                  />
                </div>
                <div className="px-3 py-2.5 space-y-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full shrink-0',
                        getCaptureDotClass(capture.status)
                      )}
                    />
                    <span className="text-[12px] font-medium text-[var(--text)] truncate">
                      {capture.title}
                    </span>
                  </div>
                  <p className="pl-3 font-mono text-[11px] text-[var(--text-muted)] truncate">
                    {capture.stepRef} · {capture.pagePath || '/'}
                  </p>
                </div>
              </button>
            ))}
          </div>
        )}

        {videoUrl && (
          <div
            className={cn(
              'px-5 py-3.5 bg-[var(--surface-elevated)]/45 space-y-3 print:hidden no-print',
              captures.length > 0 && 'border-t border-[var(--border)]'
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] shrink-0">
                  <Film className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-[var(--text)] leading-tight">
                    Session Recording
                  </p>
                  <p className="text-[11.5px] text-[var(--text-muted)]">
                    Full browser execution capture (.webm)
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  aria-expanded={showPlayer}
                  onClick={() => {
                    setVideoError(false)
                    setShowPlayer((prev) => !prev)
                  }}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors cursor-pointer"
                >
                  {showPlayer ? (
                    <>
                      <X className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                      <span>Hide Recording</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                      <span>Preview Recording</span>
                    </>
                  )}
                </button>

                <a
                  href={videoUrl}
                  download
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--text)] transition-colors"
                >
                  <Download className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>Download .webm</span>
                </a>
              </div>
            </div>

            {showPlayer && (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2 space-y-2">
                <video
                  src={videoUrl}
                  controls
                  playsInline
                  preload="metadata"
                  onError={() => setVideoError(true)}
                  className="w-full max-h-[460px] rounded border border-[var(--border)] bg-[var(--surface-elevated)]"
                />
                {videoError && (
                  <p
                    role="alert"
                    className="px-1 text-[12px] text-rose-700 dark:text-rose-400"
                  >
                    The recording could not be loaded. Try downloading the .webm file directly.
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
