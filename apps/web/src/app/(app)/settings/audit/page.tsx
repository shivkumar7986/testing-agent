'use client'

import React, { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useAuthStore, type UserRole } from '@/stores/auth.store'
import { usePermissions } from '@/lib/permissions'
import { ChevronDown, Download, ShieldCheck, UserCheck, Filter } from 'lucide-react'
import { SettingsNav } from '@/components/layout/SettingsNav'
import { Button } from '@/components/ui/button'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { apiClient } from "@/lib/apiClient"
import type { PaginationMeta } from '@/lib/pagination'
import type { AuditItem } from '@/mocks/data/audit.mock'

export default function AuditSettingsPage() {
  const router = useRouter()
  const { user } = useAuthStore()
  const { isAdmin, isLead } = usePermissions()

  useEffect(() => {
    if (user?.role === 'qa_engineer') {
      toast.error('Access Denied: Settings are not available for QA Employees.')
      router.replace('/dashboard')
    }
  }, [user, router])

  const [logs, setLogs] = useState<AuditItem[]>([])
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(10)
  const [pageMeta, setPageMeta] = useState<PaginationMeta>({ total: 0, page: 1, limit: 10, totalPages: 1 })
  const [loading, setLoading] = useState(true)
  const [reloadTick, setReloadTick] = useState(0)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState<'all' | UserRole>('all')
  const [actionFilter, setActionFilter] = useState('all')
  const [availableActions, setAvailableActions] = useState<string[]>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim())
      setPage(1)
    }, 250)
    return () => clearTimeout(t)
  }, [search])

  useEffect(() => {
    const handleAuditChange = () => setReloadTick((t) => t + 1)
    window.addEventListener('testing_agent_audit_changed', handleAuditChange)
    return () => window.removeEventListener('testing_agent_audit_changed', handleAuditChange)
  }, [])

  // Load paginated audit logs based on role and filters
  useEffect(() => {
    if (!user?.role || user.role === 'qa_engineer') return
    let cancelled = false
    setLoading(true)
    apiClient
      .getAuditLogsPaginated({
        page,
        limit,
        search: debouncedSearch || undefined,
        role: roleFilter !== 'all' ? roleFilter : undefined,
        action: actionFilter !== 'all' ? actionFilter : undefined,
        userRole: user.role,
      })
      .then((res) => {
        if (cancelled) return
        setLogs(res.items)
        setPageMeta(res.meta)
        if (Array.isArray(res.meta.actions)) {
          setAvailableActions(res.meta.actions)
        }
        if (res.meta.page !== page) setPage(res.meta.page)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [page, limit, debouncedSearch, roleFilter, actionFilter, user?.role, reloadTick])

  function handleExportCsv() {
    const headers = ['Timestamp', 'Actor', 'Role', 'Action', 'Entity']
    const rows = logs.map((l) => [l.timestamp, l.actor, l.actorRole, l.action, l.entity])
    const csvContent =
      'data:text/csv;charset=utf-8,' +
      [headers.join(','), ...rows.map((e) => e.join(','))].join('\n')
    const encodedUri = encodeURI(csvContent)
    const link = document.createElement('a')
    link.setAttribute('href', encodedUri)
    link.setAttribute(
      'download',
      `testing_agent_audit_log_${user?.role || 'admin'}_${new Date().toISOString().slice(0, 10)}.csv`
    )
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    toast.success('Audit log CSV exported')
  }

  function getRoleBadge(role: UserRole) {
    if (role === 'admin') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-100 text-purple-700 dark:bg-purple-950/40 dark:text-purple-300">
          Admin
        </span>
      )
    }
    if (role === 'qa_lead') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300">
          QA Lead
        </span>
      )
    }
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
        QA Employee
      </span>
    )
  }

  return (
    <div className="space-y-6 animate-enter">
      {/* Shared Header with Export CSV button */}
      <SettingsNav
        action={
          <Button
            variant="secondary"
            size="md"
            type="button"
            onClick={handleExportCsv}
            className="h-10 px-4 text-[13px] gap-1.5"
          >
            <Download className="h-4 w-4" /> Export CSV
          </Button>
        }
      />

      {/* Scope Informative Banner */}
      {isAdmin && (
        <div className="bg-purple-50/80 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800/60 rounded-lg p-3.5 text-[12px] flex items-center justify-between">
          <div className="flex items-center gap-2.5 text-purple-900 dark:text-purple-200">
            <ShieldCheck className="h-4 w-4 shrink-0 text-purple-600 dark:text-purple-400" />
            <span>
              <strong>Organization Audit Trail (Admin Scope):</strong> Full visibility covering all activities across <strong>Admin</strong>, <strong>QA Lead</strong>, and <strong>QA Employee</strong> roles.
            </span>
          </div>
          <span className="text-[11px] font-mono text-purple-700 dark:text-purple-300 font-semibold px-2 py-0.5 bg-purple-100/70 dark:bg-purple-900/40 rounded">
            {pageMeta.total} entries recorded
          </span>
        </div>
      )}

      {isLead && (
        <div className="bg-indigo-50/80 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800/60 rounded-lg p-3.5 text-[12px] flex items-center justify-between">
          <div className="flex items-center gap-2.5 text-indigo-900 dark:text-indigo-200">
            <UserCheck className="h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
            <span>
              <strong>Squad Audit Trail (QA Lead Scope):</strong> Scoped visibility covering all <strong>QA Lead</strong> and <strong>QA Employee</strong> activities in your squad.
            </span>
          </div>
          <span className="text-[11px] font-mono text-indigo-700 dark:text-indigo-300 font-semibold px-2 py-0.5 bg-indigo-100/70 dark:bg-indigo-900/40 rounded">
            {pageMeta.total} entries recorded
          </span>
        </div>
      )}

      {/* Control Bar: [ Search input ] [ Role filter ▾ ] [ Action filter ▾ ] */}
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        <div className="relative w-full sm:w-64">
          <input
            type="text"
            placeholder="Filter by user, action, or entity..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 w-full px-3.5 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-hover)] transition-colors"
          />
        </div>

        {/* Role Filter Dropdown */}
        <div className="relative">
          <select
            value={roleFilter}
            onChange={(e) => {
              setRoleFilter(e.target.value as 'all' | UserRole)
              setPage(1)
            }}
            className="h-10 px-3.5 pr-8 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
          >
            <option value="all">
              {isAdmin ? 'All roles (Admin, Lead, Emp)' : 'All squad roles (Lead, Emp)'}
            </option>
            {isAdmin && <option value="admin">Admin only</option>}
            <option value="qa_lead">QA Lead only</option>
            <option value="qa_engineer">QA Employee only</option>
          </select>
          <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)] pointer-events-none" />
        </div>

        {/* Action Filter Dropdown */}
        <div className="relative">
          <select
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value)
              setPage(1)
            }}
            className="h-10 px-3.5 pr-8 text-[13px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
          >
            <option value="all">All actions ({availableActions.length})</option>
            {availableActions.map((act) => (
              <option key={act} value={act}>
                {act}
              </option>
            ))}
          </select>
          <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)] pointer-events-none" />
        </div>

        <div className="ml-auto">
          <TableRowsSelect
            limit={limit}
            loading={loading}
            onLimitChange={(nextLimit) => {
              setLimit(nextLimit)
              setPage(1)
            }}
          />
        </div>
      </div>

      {/* Audit Log Table Card */}
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                <th className="text-left py-3.5 px-6 font-semibold">TIMESTAMP</th>
                <th className="text-left py-3.5 px-4 font-semibold">ACTOR</th>
                <th className="text-left py-3.5 px-4 font-semibold">ROLE</th>
                <th className="text-left py-3.5 px-4 font-semibold">ACTION</th>
                <th className="text-left py-3.5 px-4 font-semibold">ENTITY</th>
                <th className="text-right py-3.5 px-6 font-semibold">DIFF</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {loading && logs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-[var(--text-muted)] text-[13px]">
                    Loading audit records...
                  </td>
                </tr>
              ) : logs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-[var(--text-muted)] text-[13px]">
                    No audit records match your filters.
                  </td>
                </tr>
              ) : (
                logs.map((log) => {
                  const isExpanded = expandedId === log.id
                  return (
                    <React.Fragment key={log.id}>
                      <tr className="hover:bg-[var(--hover-row)] transition-colors">
                        {/* Timestamp */}
                        <td className="py-3.5 px-6 mono-data text-[12px] text-[var(--text-muted)]">
                          {log.timestamp}
                        </td>

                        {/* Actor */}
                        <td className="py-3.5 px-4 font-bold text-[var(--text)]">
                          {log.actor}
                        </td>

                        {/* Role Badge */}
                        <td className="py-3.5 px-4">
                          {getRoleBadge(log.actorRole)}
                        </td>

                        {/* Action */}
                        <td className="py-3.5 px-4 mono-data text-[13px] text-[var(--primary)] font-medium">
                          {log.action}
                        </td>

                        {/* Entity */}
                        <td className="py-3.5 px-4 mono-data text-[13px] text-[var(--text)]">
                          {log.entity}
                        </td>

                        {/* Diff dropdown trigger */}
                        <td className="py-3.5 px-6 text-right">
                          <button
                            type="button"
                            onClick={() => setExpandedId(isExpanded ? null : log.id)}
                            className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors select-none cursor-pointer"
                          >
                            <span>Inspect</span>
                            <ChevronDown
                              className={cn(
                                'h-3.5 w-3.5 transition-transform duration-150',
                                isExpanded && 'rotate-180'
                              )}
                            />
                          </button>
                        </td>
                      </tr>

                      {/* Expandable Diff Viewer */}
                      {isExpanded && log.diffPreview && (
                        <tr className="bg-[var(--hover-subtle)]">
                          <td colSpan={6} className="px-6 py-3 border-b border-[var(--border)]">
                            <pre className="mono-data text-[12px] text-[var(--text)] bg-[var(--surface)] p-3 rounded-lg border border-[var(--border)] overflow-x-auto whitespace-pre leading-relaxed">
                              {log.diffPreview}
                            </pre>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          page={pageMeta.page}
          limit={pageMeta.limit}
          total={pageMeta.total}
          totalPages={pageMeta.totalPages}
          loading={loading}
          onPageChange={setPage}
        />
      </div>
    </div>
  )
}
