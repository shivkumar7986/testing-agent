'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { AppShell } from '@/components/layout/AppShell'
import { IdleSessionModal } from '@/components/auth/IdleSessionModal'
import { RunNotificationBridge } from '@/components/domain/RunNotificationBridge'
import { useAuthStore } from '@/stores/auth.store'

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const { user, hasHydrated } = useAuthStore()
  const router = useRouter()

  useEffect(() => {
    if (hasHydrated && !user) {
      router.replace('/login')
    }
  }, [hasHydrated, user, router])

  if (!hasHydrated || !user) return null

  return (
    <>
      <RunNotificationBridge />
      <AppShell>{children}</AppShell>
      <IdleSessionModal />
    </>
  )
}
