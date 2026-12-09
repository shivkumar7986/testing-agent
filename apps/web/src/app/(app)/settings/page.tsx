'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useAuthStore } from '@/stores/auth.store'

export default function SettingsRedirectPage() {
  const router = useRouter()
  const { user } = useAuthStore()

  useEffect(() => {
    if (user?.role === 'admin') {
      router.replace('/settings/providers')
    } else {
      router.replace('/settings/themes')
    }
  }, [router, user])

  return null
}
