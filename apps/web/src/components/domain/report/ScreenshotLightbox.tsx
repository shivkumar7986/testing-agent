'use client'

// Portaled modal lightbox for browsing sparse run step screenshots with keyboard navigation.
// Main entry point: ScreenshotLightbox (portals to document.body for full-viewport backdrop).
import React, { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Lock, X } from 'lucide-react'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

export interface ScreenshotCapture {
  logId: string
  autoStepId: string | null
  stepNumber: number | null
  stepRef: string
  title: string
  status: string
  screenshotUrl: string
  pagePath: string
  fullUrl?: string
  durationMs?: number
  timestamp?: string
}

interface ScreenshotLightboxProps {
  captures: ScreenshotCapture[]
  activeIndex: number | null
  onChangeIndex: (nextIndex: number) => void
  onClose: () => void
}

// --- Helpers ---

// Maps a step status to a quiet 6px semantic indicator dot class.
function getStatusDotClass(status: string): string {
  if (status === 'passed') return 'bg-emerald-500'
  if (status === 'failed') return 'bg-rose-600 dark:bg-rose-500'
  if (status === 'blocked' || status === 'skipped') return 'bg-amber-500'
  return 'bg-[var(--text-muted)]'
}

// Formats step duration in milliseconds into a compact monospace string.
function formatCaptureDuration(ms?: number): string | null {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

// Formats an ISO timestamp into a concise local time label when valid.
function formatCaptureTimestamp(iso?: string): string | null {
  if (!iso) return null
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

// --- Component ---

// Renders a viewport-centered, scrollbar-free browser-framed screenshot modal via React portal.
export function ScreenshotLightbox({
  captures,
  activeIndex,
  onChangeIndex,
  onClose,
}: ScreenshotLightboxProps) {
  const isOpen =
    activeIndex !== null && activeIndex >= 0 && activeIndex < captures.length
  const current = isOpen ? captures[activeIndex] : null
  const hasPrev = isOpen && activeIndex > 0
  const hasNext = isOpen && activeIndex < captures.length - 1

  useEffect(() => {
    if (!isOpen || activeIndex === null) return

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      } else if (event.key === 'ArrowLeft' && activeIndex > 0) {
        event.preventDefault()
        onChangeIndex(activeIndex - 1)
      } else if (event.key === 'ArrowRight' && activeIndex < captures.length - 1) {
        event.preventDefault()
        onChangeIndex(activeIndex + 1)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, activeIndex, captures.length, onChangeIndex, onClose])

  if (!isOpen || !current || activeIndex === null || typeof document === 'undefined') {
    return null
  }

  const durationText = formatCaptureDuration(current.durationMs)
  const timeText = formatCaptureTimestamp(current.timestamp)
  const displayUrl = current.fullUrl || current.pagePath || '/'

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={current.title}
      onClick={onClose}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--overlay-bg)] backdrop-blur-[2px] p-4 sm:p-6 no-print print:hidden"
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="w-full max-w-5xl max-h-[88vh] rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Header: status dot, step title, capture counter, close button */}
        <div className="px-5 py-3 border-b border-[var(--border)] bg-[var(--surface)] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full shrink-0',
                getStatusDotClass(current.status)
              )}
            />
            <h2 className="text-[14px] font-semibold text-[var(--text)] truncate">
              {current.title}
            </h2>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <span className="font-mono text-[12px] tabular-nums text-[var(--text-muted)]">
              Capture {activeIndex + 1} of {captures.length}
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close screenshot viewer"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--text)] transition-colors cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body: scrollbar-free flex frame scaling the image cleanly inside the remaining viewport */}
        <div className="flex-1 min-h-0 overflow-hidden bg-[var(--bg)] p-3 sm:p-4 flex items-center justify-center">
          <div className="w-full max-h-full rounded-lg border border-[var(--border)] bg-[var(--surface)] shadow-sm overflow-hidden flex flex-col">
            <div className="px-3.5 py-2 border-b border-[var(--border)] bg-[var(--surface-elevated)]/60 flex items-center gap-3 shrink-0">
              <div className="flex items-center gap-1.5 shrink-0" aria-hidden="true">
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--border-hover)]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--border-hover)]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[var(--border-hover)]" />
              </div>
              <div className="flex items-center gap-1.5 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1">
                <Lock className="h-3 w-3 text-[var(--text-muted)] shrink-0" />
                <span className="font-mono text-[11.5px] text-[var(--text-muted)] truncate">
                  {displayUrl}
                </span>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-hidden bg-[var(--surface-elevated)]/35 flex items-center justify-center p-2">
              <img
                src={current.screenshotUrl}
                alt={`Screenshot for ${current.title}`}
                className="block max-w-full max-h-[calc(88vh-212px)] w-auto h-auto object-contain rounded"
              />
            </div>
          </div>
        </div>

        {/* Footer: step metadata + previous/next navigation */}
        <div className="px-5 py-3 border-t border-[var(--border)] bg-[var(--surface)] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--text-muted)] min-w-0">
            <span className="font-mono font-medium text-[var(--text)]">{current.stepRef}</span>
            <span className="text-[var(--text-muted)]/60">·</span>
            <span className="font-mono truncate max-w-[260px] sm:max-w-[420px]">
              {current.pagePath || '/'}
            </span>
            {durationText && (
              <>
                <span className="text-[var(--text-muted)]/60">·</span>
                <span className="font-mono tabular-nums">{durationText}</span>
              </>
            )}
            {timeText && (
              <>
                <span className="text-[var(--text-muted)]/60">·</span>
                <span className="font-mono tabular-nums">{timeText}</span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={!hasPrev}
              onClick={() => hasPrev && onChangeIndex(activeIndex - 1)}
              className="inline-flex items-center gap-1 h-8 px-3 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              <span>Previous</span>
            </button>
            <button
              type="button"
              disabled={!hasNext}
              onClick={() => hasNext && onChangeIndex(activeIndex + 1)}
              className="inline-flex items-center gap-1 h-8 px-3 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)] hover:bg-[var(--surface-elevated)] hover:border-[var(--border-hover)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span>Next</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  return createPortal(modal, document.body)
}
