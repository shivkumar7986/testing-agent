'use client'

import React from 'react'
import { useRouter } from 'next/navigation'
import { LogOut, ChevronDown } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useAuthStore, MOCK_USERS } from '@/stores/auth.store'
import { ROLE_DEFINITIONS } from '@/lib/permissions'
import { toast } from 'sonner'

export function UserRoleMenu() {
  const router = useRouter()
  const { user, clearAuth } = useAuthStore()

  const currentUser = user || MOCK_USERS.admin
  const currentRole = currentUser.role || 'admin'
  const meta = ROLE_DEFINITIONS[currentRole] || ROLE_DEFINITIONS.admin

  const initials = currentUser.name
    .split(' ')
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)

  function handleLogout() {
    clearAuth()
    toast.info('Signed out successfully')
    router.replace('/login')
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex items-center gap-2 h-8 px-2 rounded-[6px] hover:bg-[var(--topbar-hover)] border border-transparent hover:border-[var(--topbar-border)] transition-colors select-none text-left cursor-pointer"
          title="Account"
        >
          <div className="h-6 w-6 rounded-full bg-[var(--sidebar-avatar-bg)] border border-[var(--topbar-border)] flex items-center justify-center text-[10px] font-bold text-[var(--sidebar-avatar-text)] shrink-0">
            {initials}
          </div>

          <div className="hidden sm:flex items-center gap-1.5">
            <span className="text-[12px] font-medium text-[var(--topbar-text)] max-w-[120px] truncate">
              {currentUser.name}
            </span>
            <span
              className="text-[10px] font-semibold px-1.5 py-0.5 rounded-[4px] border border-[var(--topbar-border)] bg-[var(--topbar-badge-bg)] text-[var(--topbar-badge-text)]"
            >
              {meta.label}
            </span>
          </div>

          <ChevronDown className="h-3.5 w-3.5 text-[var(--topbar-text-muted)]" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-56 p-1.5">
        <div className="px-2.5 py-2">
          <p className="text-[13px] font-semibold text-[var(--text)]">{currentUser.name}</p>
          <p className="text-[11px] text-[var(--text-muted)] mono-data truncate">
            {currentUser.email}
          </p>
        </div>

        <DropdownMenuSeparator />

        <DropdownMenuItem
          onClick={handleLogout}
          className="flex items-center gap-2 py-2 px-2.5 text-[var(--danger)] focus:text-[var(--danger)] focus:bg-[var(--danger-tint)] cursor-pointer rounded-[6px]"
        >
          <LogOut className="h-3.5 w-3.5" />
          <span className="text-[12px] font-medium">Sign out</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
