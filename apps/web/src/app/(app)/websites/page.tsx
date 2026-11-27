'use client'

import React, { useState, useEffect } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Plus, ArrowUpRight, CheckCircle2, Clock } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StateView } from '@/components/data/StateView'
import { apiClient } from '@/lib/apiClient'
import type { Website } from '@/mocks/data/websites.mock'
import { useUIStore } from '@/stores/ui.store'
import { usePermissions } from '@/lib/permissions'

function WebsitesPageContent() {
  const searchParams = useSearchParams()
  const { formDrawer, openFormDrawer } = useUIStore()
  const { can } = usePermissions()
  const canManage = can('website.manage')
  const [websites, setWebsites] = useState<Website[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    loadWebsites()
    if (searchParams.get('new') === 'true') {
      openFormDrawer('add-website')
    }
  }, [searchParams, formDrawer])

  async function loadWebsites() {
    setLoading(true)
    const data = await apiClient.getWebsites()
    const active = data
      .filter((w) => w.status !== 'archived')
      .sort((a, b) => new Date(b.createdAt || b.updatedAt || 0).getTime() - new Date(a.createdAt || a.updatedAt || 0).getTime())
    setWebsites(active)
    setLoading(false)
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
        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-[10px] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                  <th className="text-left py-3.5 px-6 font-semibold w-28">ID</th>
                  <th className="text-left py-3.5 px-4 font-semibold">NAME</th>
                  <th className="text-left py-3.5 px-4 font-semibold">URL</th>
                  <th className="text-left py-3.5 px-4 font-semibold w-36">STATUS</th>
                  <th className="text-right py-3.5 px-6 font-semibold w-44">ACTIONS</th>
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
                        #{websites.length - idx}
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
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </StateView>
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
