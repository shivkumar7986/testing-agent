'use client'

import React from 'react'
import { Check, Moon, Sun } from 'lucide-react'
import { toast } from 'sonner'
import { SettingsNav } from '@/components/layout/SettingsNav'
import { cn } from '@/lib/utils'
import { useUIStore } from '@/stores/ui.store'
import {
  DEFAULT_THEME_PRESET,
  THEME_DEFINITIONS,
  getThemeDefinition,
  type ThemeDefinition,
} from '@/lib/themes'

const SHORT_LABELS: Record<string, string> = {
  azure: 'Blue sidebar, header & buttons',
  white: 'Clean white sidebar & header',
  black: 'Black sidebar, header & buttons',
  emerald: 'Pine chrome & emerald buttons',
  slate: 'Graphite chrome & steel buttons',
  indigo: 'Indigo chrome & accent buttons',
}

export default function ThemesSettingsPage() {
  const { theme, setTheme, themePreset, setThemePreset } = useUIStore()
  const activeDef = getThemeDefinition(themePreset)
  const activePalette = theme === 'dark' ? activeDef.dark : activeDef.light

  function handleSelectTheme(def: ThemeDefinition) {
    setThemePreset(def.id)
    toast.success(`Theme set to ${def.name}`)
  }

  return (
    <div className="space-y-5 animate-enter">
      <SettingsNav />

      {/* Compact Selected Theme + Mode Bar */}
      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <div className="flex items-center gap-1" aria-hidden="true">
            <span
              className="h-4 w-4 rounded-[4px] border border-black/15 dark:border-white/20"
              style={{ backgroundColor: activePalette.sidebarBg }}
              title="Sidebar"
            />
            <span
              className="h-4 w-4 rounded-[4px] border border-black/15 dark:border-white/20"
              style={{ backgroundColor: activePalette.topbarBg }}
              title="Header"
            />
            <span
              className="h-4 w-4 rounded-[4px] border border-black/15 dark:border-white/20"
              style={{ backgroundColor: activePalette.primary }}
              title="Buttons"
            />
            <span
              className="h-4 w-4 rounded-[4px] border border-black/15 dark:border-white/20"
              style={{ backgroundColor: activePalette.bg }}
              title="Background"
            />
          </div>

          <div className="flex items-center gap-2 text-[13px]">
            <span className="text-[var(--text-muted)]">Selected:</span>
            <span className="font-semibold text-[var(--text)]">{activeDef.name}</span>
          </div>

          {themePreset !== DEFAULT_THEME_PRESET && (
            <button
              type="button"
              onClick={() => {
                setThemePreset(DEFAULT_THEME_PRESET)
                toast.success('Reset to Enterprise Azure')
              }}
              className="text-[12px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
            >
              Reset default
            </button>
          )}
        </div>

        {/* Light / Dark Toggle */}
        <div
          role="radiogroup"
          aria-label="Appearance Mode"
          className="inline-flex items-center rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] p-0.5"
        >
          <button
            type="button"
            role="radio"
            aria-checked={theme === 'light'}
            onClick={() => setTheme('light')}
            className={cn(
              'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[5px] text-[12px] font-medium transition-colors cursor-pointer',
              theme === 'light'
                ? 'bg-[var(--primary)] text-[var(--primary-text)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text)]'
            )}
          >
            <Sun className="h-3.5 w-3.5" />
            <span>Light</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={theme === 'dark'}
            onClick={() => setTheme('dark')}
            className={cn(
              'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[5px] text-[12px] font-medium transition-colors cursor-pointer',
              theme === 'dark'
                ? 'bg-[var(--primary)] text-[var(--primary-text)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text)]'
            )}
          >
            <Moon className="h-3.5 w-3.5" />
            <span>Dark</span>
          </button>
        </div>
      </div>

      {/* Simple Theme Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
        {THEME_DEFINITIONS.map((def) => {
          const isSelected = def.id === themePreset
          const palette = theme === 'dark' ? def.dark : def.light

          return (
            <button
              key={def.id}
              type="button"
              onClick={() => handleSelectTheme(def)}
              aria-pressed={isSelected}
              className={cn(
                'text-left rounded-lg border bg-[var(--surface)] p-3.5 flex flex-col gap-3 transition-all cursor-pointer',
                isSelected
                  ? 'border-[var(--primary)] ring-2 ring-[var(--ai-ring)]'
                  : 'border-[var(--border)] hover:border-[var(--border-hover)] hover:bg-[var(--hover-row)]'
              )}
            >
              {/* Minimal Mini Layout Bar (Sidebar + Header + Canvas + Button) */}
              <div
                className="h-14 w-full rounded-[6px] border overflow-hidden flex"
                style={{ backgroundColor: palette.bg, borderColor: palette.border }}
                aria-hidden="true"
              >
                <div
                  className="w-7 h-full border-r shrink-0"
                  style={{ backgroundColor: palette.sidebarBg, borderColor: palette.border }}
                />
                <div className="flex-1 flex flex-col">
                  <div
                    className="h-4 border-b shrink-0"
                    style={{ backgroundColor: palette.topbarBg, borderColor: palette.border }}
                  />
                  <div className="flex-1 px-2.5 flex items-center justify-between">
                    <div
                      className="h-2.5 w-16 rounded-[3px] border"
                      style={{ backgroundColor: palette.surface, borderColor: palette.border }}
                    />
                    <div
                      className="h-3 w-7 rounded-[3px]"
                      style={{ backgroundColor: palette.primary }}
                    />
                  </div>
                </div>
              </div>

              {/* Name + Checkmark + 1-line subtitle */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13.5px] font-semibold text-[var(--text)] truncate">
                      {def.name}
                    </span>
                    {def.id === DEFAULT_THEME_PRESET && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-[var(--surface-elevated)] text-[var(--text-muted)]">
                        Default
                      </span>
                    )}
                  </div>
                  <p className="text-[12px] text-[var(--text-muted)] mt-0.5 truncate">
                    {SHORT_LABELS[def.id] || def.description}
                  </p>
                </div>

                {isSelected && (
                  <span className="h-5 w-5 rounded-full bg-[var(--primary)] text-[var(--primary-text)] flex items-center justify-center shrink-0">
                    <Check className="h-3 w-3" />
                  </span>
                )}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}
