import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { TaskDraftFromIssue } from '@testing-agent/shared'
import { DEFAULT_THEME_PRESET, type ThemePresetId } from '@/lib/themes'

type Theme = 'light' | 'dark'
export type FormDrawerType =
  | 'add-website'
  | 'create-task'
  | 'add-user'
  | 'edit-user'
  | null

export interface FormDrawerData {
  websiteId?: string
  member?: any
  task?: any
  taskId?: string
  initialDraft?: TaskDraftFromIssue | null
  onSuccess?: () => void
  [key: string]: any
}

const VALID_PRESETS: ThemePresetId[] = [
  'azure',
  'white',
  'deep-twilight',
  'royal-blue',
  'bright-indigo',
]

interface UIState {
  theme: Theme
  themePreset: ThemePresetId
  sidebarCollapsed: boolean
  commandMenuOpen: boolean
  formDrawer: FormDrawerType
  formDrawerData: FormDrawerData | null
  deleteUserModal: any | null
  setTheme: (t: Theme) => void
  setThemePreset: (preset: ThemePresetId) => void
  toggleSidebar: () => void
  setCommandMenuOpen: (open: boolean) => void
  openFormDrawer: (drawer: FormDrawerType, data?: FormDrawerData | null) => void
  closeFormDrawer: () => void
  openDeleteUserModal: (member: any) => void
  closeDeleteUserModal: () => void
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      theme: 'light',
      themePreset: DEFAULT_THEME_PRESET,
      sidebarCollapsed: false,
      commandMenuOpen: false,
      formDrawer: null,
      formDrawerData: null,
      deleteUserModal: null,
      setTheme: (theme) => set({ theme: theme === 'dark' ? 'dark' : 'light' }),
      setThemePreset: (preset) =>
        set({
          themePreset: VALID_PRESETS.includes(preset) ? preset : DEFAULT_THEME_PRESET,
        }),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      setCommandMenuOpen: (commandMenuOpen) => set({ commandMenuOpen }),
      openFormDrawer: (formDrawer, formDrawerData = null) => set({ formDrawer, formDrawerData: formDrawerData ?? null }),
      closeFormDrawer: () => set({ formDrawer: null, formDrawerData: null }),
      openDeleteUserModal: (member) => set({ deleteUserModal: member }),
      closeDeleteUserModal: () => set({ deleteUserModal: null }),
    }),
    {
      name: 'testing-agent-ui',
      partialize: (s) => ({
        theme: s.theme,
        themePreset: s.themePreset,
        sidebarCollapsed: s.sidebarCollapsed,
      }),
    }
  )
)
