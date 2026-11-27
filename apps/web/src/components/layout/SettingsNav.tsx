'use client'

import React from 'react'

interface SettingsNavProps {
  action?: React.ReactNode
}

export function SettingsNav({ action }: SettingsNavProps) {
  return (
    <div className="space-y-4 border-b border-[var(--border)] pb-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-bold text-gray-900 dark:text-white tracking-tight">
            AI Providers
          </h1>
          <p className="text-[13px] text-gray-500 dark:text-neutral-400 mt-0.5">
            Configure your default AI engine, API key, and model for plan generation.
          </p>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
    </div>
  )
}
