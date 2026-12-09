'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useAuthStore } from '@/stores/auth.store'

export default function GeneralSettingsRedirectPage() {
  const router = useRouter()
  const { user } = useAuthStore()

  useEffect(() => {
    if (user?.role === 'admin') {
      router.replace('/settings/providers')
    } else {
      router.replace('/settings/themes')
    }
  }, [user, router])

  return null
}
