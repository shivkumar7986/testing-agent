'use client'

import React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Palette, Cpu } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth.store'

interface SettingsNavProps {
  action?: React.ReactNode
}

export function SettingsNav({ action }: SettingsNavProps) {
  const pathname = usePathname()
  const { user } = useAuthStore()
  const role = user?.role

  const allTabs = [
    {
      label: 'AI Providers',
      href: '/settings/providers',
      icon: Cpu,
      adminOnly: true,
      roles: ['admin'],
    },
    {
      label: 'Themes',
      href: '/settings/themes',
      icon: Palette,
      adminOnly: false,
      roles: ['admin', 'qa_lead', 'qa_engineer'],
    },
  ]

  const tabs = allTabs.filter((tab) => !role || tab.roles.includes(role))

  const isThemes = pathname.startsWith('/settings/themes')
  const subtitle = isThemes
    ? 'Preview the active palette and customize sidebar, header, button, and canvas colors.'
    : 'Configure the AI provider used for autonomous execution and customize workspace themes.'

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-bold text-[var(--text)] tracking-tight">
            Settings
          </h1>
          <p className="text-[13px] text-[var(--text-muted)] mt-0.5">
            {subtitle}
          </p>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>

      {/* Settings Tabs */}
      <div className="flex items-center gap-6 border-b border-[var(--border)] text-[13px]">
        {tabs.map((tab) => {
          const Icon = tab.icon
          const isActive =
            pathname === tab.href || pathname.startsWith(`${tab.href}/`)
          return (
            <Link
              key={tab.href}
              href={tab.href}
              className={cn(
                'flex items-center gap-2 pb-2.5 font-medium transition-colors select-none relative -mb-[1px]',
                isActive
                  ? 'text-[var(--text)] font-semibold border-b-2 border-[var(--primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)]'
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{tab.label}</span>
              {tab.adminOnly && (
                <span className="text-[10px] font-semibold text-[var(--primary)] bg-[var(--primary-tint)] px-1.5 py-0.5 rounded-[4px] tracking-wide">
                  Admin
                </span>
              )}
            </Link>
          )
        })}
      </div>
    </div>
  )
}
