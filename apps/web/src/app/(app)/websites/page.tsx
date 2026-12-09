'use client'

import React, { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Plus, ArrowUpRight, Trash2, AlertTriangle, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StateView } from '@/components/data/StateView'
import { Pagination, TableRowsSelect } from '@/components/data/Pagination'
import { apiClient } from '@/lib/apiClient'
import type { PaginationMeta } from '@/lib/pagination'
import type { Website } from '@/mocks/data/websites.mock'
import { useUIStore } from '@/stores/ui.store'
import { usePermissions } from '@/lib/permissions'
import { toast } from 'sonner'

function WebsitesPageContent() {
  const searchParams = useSearchParams()
  const { formDrawer, openFormDrawer } = useUIStore()
  const { can } = usePermissions()
  const canManage = can('website.manage')
  const [websites, setWebsites] = useState<Website[]>([])
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(10)
  const [meta, setMeta] = useState<PaginationMeta>({ total: 0, page: 1, limit: 10, totalPages: 1 })
  const [reloadTick, setReloadTick] = useState(0)
  const [loading, setLoading] = useState(true)
  const [deleteTarget, setDeleteTarget] = useState<Website | null>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (searchParams.get('new') === 'true') {
      openFormDrawer('add-website')
    }
  }, [searchParams, openFormDrawer])

  useEffect(() => {
    const onChanged = () => setReloadTick((t) => t + 1)
    window.addEventListener('testing_agent_websites_changed', onChanged)
    return () => window.removeEventListener('testing_agent_websites_changed', onChanged)
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    apiClient
      .getWebsitesPaginated({ page, limit, excludeArchived: true })
      .then((res) => {
        if (cancelled) return
        setWebsites(res.items)
        setMeta(res.meta)
        if (res.meta.page !== page) setPage(res.meta.page)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [page, limit, formDrawer, reloadTick])

  async function handleConfirmDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await (apiClient as any).deleteWebsite(deleteTarget.id)
      toast.success(`Deleted ${deleteTarget.name}`)
      setDeleteTarget(null)
      setReloadTick((t) => t + 1)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to delete website')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-5 animate-enter">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-bold text-[var(--text)] tracking-tight">Websites</h1>
          <p className="text-[13px] text-[var(--text-muted)] mt-0.5">
            Registered target applications and configurations.
          </p>
        </div>

        {canManage && (
          <Button
            variant="primary"
            size="md"
            type="button"
            onClick={() => openFormDrawer('add-website')}
            className="gap-1.5 font-medium shrink-0 self-start sm:self-auto"
          >
            <Plus className="h-4 w-4" /> Add website
          </Button>
        )}
      </div>

      {/* Websites Table */}
      <StateView
        isLoading={loading && websites.length === 0}
        isEmpty={!loading && websites.length === 0}
        emptyMessage="No websites found. Add a website to configure and run automated tests."
        emptyAction={
          canManage ? (
            <Button
              variant="primary"
              size="sm"
              type="button"
              onClick={() => openFormDrawer('add-website')}
              className="gap-1.5"
            >
              <Plus className="h-3.5 w-3.5" /> Add website
            </Button>
          ) : undefined
        }
      >
        <div className="space-y-2.5">
          <div className="flex items-center justify-end">
            <TableRowsSelect
              limit={limit}
              loading={loading}
              onLimitChange={(nextLimit) => {
                setLimit(nextLimit)
                setPage(1)
              }}
            />
          </div>
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-[10px] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="text-left py-3.5 px-6 font-semibold w-28">ID</th>
                  <th className="text-left py-3.5 px-4 font-semibold">NAME</th>
                  <th className="text-left py-3.5 px-4 font-semibold">URL</th>
                  <th className="text-left py-3.5 px-4 font-semibold w-36">STATUS</th>
                  <th className="text-right py-3.5 px-6 font-semibold w-64">ACTIONS</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {websites.map((site, idx) => (
                  <tr key={site.id} className="hover:bg-[var(--hover-row)] transition-colors">
                    <td className="py-3.5 px-6 mono-data text-[12px] text-[var(--text-muted)]">
                      <Link
                        href={`/websites/${site.id}/config`}
                        className="hover:text-[var(--primary)] transition-colors"
                      >
                        #{Math.max(1, meta.total - ((meta.page - 1) * meta.limit + idx))}
                      </Link>
                    </td>

                    <td className="py-3.5 px-4">
                      <Link
                        href={`/websites/${site.id}/config`}
                        className="font-semibold text-[13px] text-[var(--text)] hover:text-[var(--primary)] transition-colors"
                      >
                        {site.name}
                      </Link>
                    </td>

                    <td className="py-3.5 px-4">
                      <a
                        href={site.baseUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="mono-data text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1 transition-colors"
                      >
                        <span>{site.baseUrl}</span>
                        <ArrowUpRight className="h-3 w-3" />
                      </a>
                    </td>

                    <td className="py-3.5 px-4">
                      {site.hasConfig ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" /> Configured
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12px] font-medium text-[var(--text)]">
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" /> Pending
                        </span>
                      )}
                    </td>

                    <td className="py-3.5 px-6 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <Button variant="secondary" size="sm" asChild>
                          <Link href={`/tasks?website=${encodeURIComponent(site.name)}`}>
                            Tasks
                          </Link>
                        </Button>
                        {canManage && (
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => openFormDrawer('add-website', { website: site })}
                          >
                            Edit
                          </Button>
                        )}
                        <Button variant="secondary" size="sm" asChild>
                          <Link href={`/websites/${site.id}/config`}>
                            {canManage ? 'Configure' : 'View config'}
                          </Link>
                        </Button>
                        {canManage && (
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => setDeleteTarget(site)}
                            className="text-[var(--danger)] hover:bg-[var(--danger-tint)] px-2"
                            title="Delete website"
                            aria-label={`Delete ${site.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination
            page={meta.page}
            limit={meta.limit}
            total={meta.total}
            totalPages={meta.totalPages}
            loading={loading}
            onPageChange={setPage}
          />
        </div>
        </div>
      </StateView>

      {/* Delete Website Confirmation Modal (portaled to body for full-viewport backdrop) */}
      {deleteTarget &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 z-[120] flex items-center justify-center p-4">
            <div
              className="fixed inset-0 bg-black/45 backdrop-blur-[5px] animate-fade-in"
              onClick={() => !deleting && setDeleteTarget(null)}
              aria-hidden="true"
            />
            <div
              role="dialog"
              aria-modal="true"
              className="relative z-10 w-full max-w-[440px] rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-2xl space-y-4 animate-fade-in"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="h-9 w-9 rounded-lg bg-[var(--danger-tint)] flex items-center justify-center text-[var(--danger)] shrink-0">
                    <AlertTriangle className="h-4 w-4" />
                  </div>
                  <div>
                    <h2 className="text-[16px] font-semibold text-[var(--text)]">
                      Delete Website
                    </h2>
                    <p className="text-[12px] text-[var(--text-muted)]">
                      This action cannot be undone.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => !deleting && setDeleteTarget(null)}
                  className="text-[var(--text-muted)] hover:text-[var(--text)] p-1 rounded cursor-pointer"
                  aria-label="Close modal"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/60 p-3.5 space-y-1.5 text-[13px]">
                <p className="text-[var(--text)]">
                  Are you sure you want to delete{' '}
                  <span className="font-semibold">{deleteTarget.name}</span>?
                </p>
                <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                  Deleting this website will also permanently delete{' '}
                  <span className="font-semibold text-[var(--text)]">
                    {(deleteTarget as any).taskCount ?? 0}{' '}
                    {(deleteTarget as any).taskCount === 1 ? 'task' : 'tasks'}
                  </span>{' '}
                  and{' '}
                  <span className="font-semibold text-[var(--text)]">
                    {(deleteTarget as any).reportCount ?? 0}{' '}
                    {(deleteTarget as any).reportCount === 1 ? 'report' : 'reports'}
                  </span>{' '}
                  (along with all associated tasks, runs, and credentials).
                </p>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-1">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setDeleteTarget(null)}
                  disabled={deleting}
                >
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  type="button"
                  onClick={handleConfirmDelete}
                  loading={deleting}
                  className="!bg-[#DC2626] hover:!bg-[#B91C1C] !text-white !border-transparent"
                >
                  {deleting ? 'Deleting...' : 'Delete Website'}
                </Button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}

export default function WebsitesPage() {
  return (
    <React.Suspense fallback={<div className="p-6">Loading websites...</div>}>
      <WebsitesPageContent />
    </React.Suspense>
  )
}
