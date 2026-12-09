'use client'

import React, { useState } from 'react'
import { ChevronDown, ChevronRight, Code2 } from 'lucide-react'
import { cn } from '@/lib/utils'

interface TechnicalDetailsProps {
  summaryLabel?: string
  defaultOpen?: boolean
  className?: string
  children: React.ReactNode
}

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
        'rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/35 overflow-hidden',
        className
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-[11.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5">
          <Code2 className="h-3.5 w-3.5 shrink-0" />
          {summaryLabel}
        </span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
      </button>

      {open && (
        <div className="border-t border-[var(--border)] px-3 py-2.5 text-[11.5px] text-[var(--text-muted)] space-y-1.5 break-words">
          {children}
        </div>
      )}
    </div>
  )
}
