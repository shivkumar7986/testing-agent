'use client'

// Theme-aware collapsible technical details panel used inside expanded steps and cards.
// Main entry point: TechnicalDetails.
import React, { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'

// --- Types & Constants ---

interface TechnicalDetailsProps {
  summaryLabel?: string
  defaultOpen?: boolean
  className?: string
  children: React.ReactNode
}

// --- Component ---

// Renders a quiet collapsible technical-details disclosure block matching the active theme.
export function TechnicalDetails({
  summaryLabel = 'Technical details',
  defaultOpen = false,
  className,
  children,
}: TechnicalDetailsProps) {
  const [open, setOpen] = useState(defaultOpen)

  return (
    <div
      className={cn(
        'rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/40 overflow-hidden',
        className
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-[11.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
      >
        <span>{summaryLabel}</span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
        )}
      </button>

      {open && (
        <div className="border-t border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-[11.5px] text-[var(--text-muted)] space-y-1.5 break-words">
          {children}
        </div>
      )}
    </div>
  )
}
