'use client'

import React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface PaginationProps {
  page: number
  limit: number
  total: number
  totalPages: number
  onPageChange: (nextPage: number) => void
  onLimitChange?: (nextLimit: number) => void
  pageSizeOptions?: number[]
  loading?: boolean
  className?: string
  showLimitSelect?: boolean
}

export interface TableRowsSelectProps {
  limit: number
  onLimitChange: (nextLimit: number) => void
  pageSizeOptions?: number[]
  loading?: boolean
  className?: string
  label?: string
}

export function TableRowsSelect({
  limit,
  onLimitChange,
  pageSizeOptions = [10, 20, 50],
  loading = false,
  className,
  label = 'Rows:',
}: TableRowsSelectProps) {
  return (
    <label
      className={cn(
        'inline-flex items-center gap-1.5 text-[12px] text-[var(--text-muted)] shrink-0',
        className
      )}
    >
      <span>{label}</span>
      <select
        value={limit}
        disabled={loading}
        onChange={(e) => onLimitChange(Number(e.target.value))}
        aria-label="Rows per page"
        className="h-8 px-2.5 text-[12px] font-medium rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] cursor-pointer disabled:opacity-50"
      >
        {pageSizeOptions.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
    </label>
  )
}

function getPageWindow(page: number, totalPages: number): Array<number | 'dots'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1)
  }
  const items: Array<number | 'dots'> = [1]
  const start = Math.max(2, page - 1)
  const end = Math.min(totalPages - 1, page + 1)

  if (start > 2) items.push('dots')
  for (let p = start; p <= end; p++) items.push(p)
  if (end < totalPages - 1) items.push('dots')
  items.push(totalPages)
  return items
}

export function Pagination({
  page,
  limit,
  total,
  totalPages,
  onPageChange,
  onLimitChange,
  pageSizeOptions = [10, 20, 50],
  loading = false,
  className,
  showLimitSelect = false,
}: PaginationProps) {
  if (total === 0) return null

  const safeTotalPages = Math.max(1, totalPages)
  const safePage = Math.min(Math.max(1, page), safeTotalPages)
  const startRow = (safePage - 1) * limit + 1
  const endRow = Math.min(total, safePage * limit)
  const pages = getPageWindow(safePage, safeTotalPages)

  return (
    <div
      className={cn(
        'px-4 sm:px-6 py-3 border-t border-[#7c9cc9] dark:border-[var(--border)] bg-[var(--table-footer-bg)] flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-[#14213d] dark:text-[var(--text)]',
        className
      )}
    >
      <div className="text-[#14213d] dark:text-[var(--text-muted)] mono-data font-medium">
        Showing <span className="font-bold text-[#14213d] dark:text-[var(--text)]">{startRow}</span>–
        <span className="font-bold text-[#14213d] dark:text-[var(--text)]">{endRow}</span> of{' '}
        <span className="font-bold text-[#14213d] dark:text-[var(--text)]">{total}</span>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {showLimitSelect && onLimitChange && (
          <TableRowsSelect
            limit={limit}
            onLimitChange={onLimitChange}
            pageSizeOptions={pageSizeOptions}
            loading={loading}
          />
        )}

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={loading || safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
            aria-label="Previous page"
            className="h-8 px-2.5 inline-flex items-center gap-1 rounded-[6px] border border-[#7c9cc9] dark:border-[var(--border)] bg-white dark:bg-[var(--surface)] text-[#14213d] dark:text-[var(--text)] hover:bg-[#ebf1ff] dark:hover:bg-[var(--hover-subtle)] disabled:opacity-65 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Prev</span>
          </button>

          {pages.map((item, idx) =>
            item === 'dots' ? (
              <span
                key={`dots-${idx}`}
                className="px-1.5 text-[#14213d] dark:text-[var(--text-muted)] select-none"
              >
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                disabled={loading}
                onClick={() => onPageChange(item)}
                aria-current={item === safePage ? 'page' : undefined}
                className={cn(
                  'h-8 min-w-[32px] px-2 rounded-[6px] border text-[12px] font-medium mono-data transition-colors cursor-pointer disabled:opacity-65',
                  item === safePage
                    ? 'border-[#415a77] bg-[#415a77] text-white font-semibold'
                    : 'border-[#7c9cc9] dark:border-[var(--border)] bg-white dark:bg-[var(--surface)] text-[#14213d] dark:text-[var(--text-muted)] hover:bg-[#ebf1ff] dark:hover:bg-[var(--hover-subtle)]'
                )}
              >
                {item}
              </button>
            )
          )}

          <button
            type="button"
            disabled={loading || safePage >= safeTotalPages}
            onClick={() => onPageChange(safePage + 1)}
            aria-label="Next page"
            className="h-8 px-2.5 inline-flex items-center gap-1 rounded-[6px] border border-[#7c9cc9] dark:border-[var(--border)] bg-white dark:bg-[var(--surface)] text-[#14213d] dark:text-[var(--text)] hover:bg-[#ebf1ff] dark:hover:bg-[var(--hover-subtle)] disabled:opacity-65 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            <span className="hidden sm:inline">Next</span>
            <span className="sr-only">Next</span>
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  )
}
