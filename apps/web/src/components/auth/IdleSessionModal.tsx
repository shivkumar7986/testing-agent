'use client'

import React, { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Clock, LogOut, PlayCircle, Loader2, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { apiClient, refreshSession } from '@/lib/apiClient'
import { useAuthStore } from '@/stores/auth.store'
import { Button } from '@/components/ui/button'

const IDLE_TIMEOUT_MS =
  Number(process.env.NEXT_PUBLIC_IDLE_TIMEOUT_MS) || 15 * 60 * 1000 // 15 minutes
const PROACTIVE_REFRESH_BUFFER_MS = 2 * 60 * 1000 // refresh 2 mins before expiry if active
const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS === 'true'
const LAST_ACTIVITY_KEY = 'testing-agent-last-activity'

function formatIdleDuration(totalMinutes: number): string {
  const mins = Math.max(1, Math.round(totalMinutes))
  if (mins < 60) return `${mins} min`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) {
    return remMins > 0 ? `${hours} hr ${remMins} min` : `${hours} hr`
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours} hr` : `${days}d`
}

function getTokenExpiryMs(token: string | null): number | null {
  if (!token || token.startsWith('mock-token-')) return null
  try {
    const payloadPart = token.split('.')[1]
    if (!payloadPart) return null
    const decoded = JSON.parse(atob(payloadPart.replace(/-/g, '+').replace(/_/g, '/')))
    return typeof decoded.exp === 'number' ? decoded.exp * 1000 : null
  } catch {
    return null
  }
}

function readStoredActivity(): number | null {
  try {
    const raw = window.localStorage.getItem(LAST_ACTIVITY_KEY)
    const num = raw ? Number(raw) : NaN
    return Number.isFinite(num) && num > 0 ? num : null
  } catch {
    return null
  }
}

function writeStoredActivity(ts: number) {
  try {
    window.localStorage.setItem(LAST_ACTIVITY_KEY, String(ts))
  } catch {
    // ignore storage errors
  }
}

export function IdleSessionModal() {
  const router = useRouter()
  const { user, accessToken, clearAuth } = useAuthStore()
  const [open, setOpen] = useState(false)
  const [resuming, setResuming] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [idleMinutes, setIdleMinutes] = useState(15)

  const lastActivityRef = useRef<number>(Date.now())
  const lastThrottleRef = useRef<number>(0)
  const openRef = useRef<boolean>(false)
  const prevTokenRef = useRef<string | null>(null)

  useEffect(() => {
    openRef.current = open
  }, [open])

  useEffect(() => {
    if (!user) return

    const nowInit = Date.now()
    const stored = readStoredActivity()
    const expOnMount = !USE_MOCKS ? getTokenExpiryMs(accessToken) : null

    // If token changed because user just logged in or resumed, record fresh activity
    if (accessToken && accessToken !== prevTokenRef.current) {
      prevTokenRef.current = accessToken
      if (!expOnMount || expOnMount > nowInit) {
        lastActivityRef.current = nowInit
        writeStoredActivity(nowInit)
      }
    } else if (stored) {
      lastActivityRef.current = stored
    } else {
      lastActivityRef.current = nowInit
      writeStoredActivity(nowInit)
    }

    const checkSessionState = async () => {
      if (openRef.current) return
      const now = Date.now()
      const lastAct = readStoredActivity() ?? lastActivityRef.current
      lastActivityRef.current = lastAct
      const idleFor = now - lastAct
      const expMs = !USE_MOCKS ? getTokenExpiryMs(useAuthStore.getState().accessToken) : null

      // Show modal if user was idle >= 15m OR if token already expired while away (>= 60s idle)
      if (idleFor >= IDLE_TIMEOUT_MS || (expMs !== null && expMs <= now && idleFor >= 60_000)) {
        setIdleMinutes(Math.max(1, Math.round(idleFor / 60000)))
        setOpen(true)
        return
      }

      // If user is active and JWT is about to expire, silently refresh
      if (expMs !== null && expMs - now <= PROACTIVE_REFRESH_BUFFER_MS) {
        const ok = await refreshSession()
        if (ok) {
          const ts = Date.now()
          lastActivityRef.current = ts
          writeStoredActivity(ts)
        }
      }
    }

    const markActive = () => {
      if (openRef.current) return
      const now = Date.now()
      const lastAct = readStoredActivity() ?? lastActivityRef.current
      const expMs = !USE_MOCKS ? getTokenExpiryMs(useAuthStore.getState().accessToken) : null

      if (now - lastAct >= IDLE_TIMEOUT_MS || (expMs !== null && expMs <= now && now - lastAct >= 60_000)) {
        setIdleMinutes(Math.max(1, Math.round((now - lastAct) / 60000)))
        setOpen(true)
        return
      }
      if (now - lastThrottleRef.current >= 5000) {
        lastThrottleRef.current = now
        lastActivityRef.current = now
        writeStoredActivity(now)
      }
    }

    const onVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        void checkSessionState()
      }
    }

    // Run immediate check on mount (handles reopened / discarded tabs)
    void checkSessionState()

    const events: Array<keyof WindowEventMap> = [
      'mousemove',
      'mousedown',
      'keydown',
      'scroll',
      'touchstart',
    ]
    for (const ev of events) {
      window.addEventListener(ev, markActive, { passive: true })
    }
    document.addEventListener('visibilitychange', onVisibilityOrFocus)
    window.addEventListener('focus', onVisibilityOrFocus)

    const timer = window.setInterval(() => {
      void checkSessionState()
    }, 10_000)

    return () => {
      for (const ev of events) {
        window.removeEventListener(ev, markActive)
      }
      document.removeEventListener('visibilitychange', onVisibilityOrFocus)
      window.removeEventListener('focus', onVisibilityOrFocus)
      window.clearInterval(timer)
    }
  }, [user, accessToken])

  async function handleContinue() {
    setResuming(true)
    try {
      if (!USE_MOCKS) {
        const ok = await refreshSession()
        if (!ok) {
          clearAuth()
          setOpen(false)
          toast.error('Your session has expired. Please sign in again.')
          router.replace('/login')
          return
        }
      }
      const now = Date.now()
      lastActivityRef.current = now
      lastThrottleRef.current = now
      writeStoredActivity(now)
      setOpen(false)
      toast.success('Welcome back — session resumed')
    } finally {
      setResuming(false)
    }
  }

  async function handleLogout() {
    setLoggingOut(true)
    try {
      if (!USE_MOCKS && typeof (apiClient as any).logout === 'function') {
        await (apiClient as any).logout().catch(() => {})
      }
    } finally {
      clearAuth()
      setOpen(false)
      setLoggingOut(false)
      router.replace('/login')
    }
  }

  if (!open || !user) return null

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="idle-session-title"
    >
      {/* Backdrop */}
      <div className="fixed inset-0 bg-black/55 backdrop-blur-md animate-fade-in" aria-hidden="true" />

      {/* Modal Card */}
      <div className="relative z-10 w-full max-w-[440px] rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl overflow-hidden animate-enter">
        {/* Top Accent Strip */}
        <div className="h-1 w-full bg-gradient-to-r from-emerald-500 via-[var(--primary)] to-indigo-500" />

        <div className="p-6 space-y-5">
          {/* Icon + Heading */}
          <div className="flex items-start gap-4">
            <div className="h-11 w-11 rounded-xl bg-amber-500/12 border border-amber-500/25 flex items-center justify-center shrink-0 text-amber-500">
              <Clock className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h2
                id="idle-session-title"
                className="text-[17px] font-bold text-[var(--text)] tracking-tight"
              >
                Still working?
              </h2>
              <p className="text-[13px] text-[var(--text-muted)] leading-relaxed">
                You&apos;ve been inactive for about{' '}
                <span className="font-semibold text-[var(--text)]">
                  {formatIdleDuration(idleMinutes)}
                </span>
                . Your session was paused to keep your workspace secure.
              </p>
            </div>
          </div>

          {/* Signed-in User Pill */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] px-3.5 py-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <ShieldCheck className="h-4 w-4 text-emerald-500 shrink-0" />
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold text-[var(--text)] truncate">
                  {user.name}
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)] truncate">{user.email}</div>
              </div>
            </div>
            <span className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold uppercase tracking-wider bg-[var(--hover-subtle)] text-[var(--text-muted)] shrink-0">
              {user.role.replace('_', ' ')}
            </span>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-2.5 pt-1">
            <Button
              type="button"
              variant="secondary"
              disabled={resuming || loggingOut}
              onClick={handleLogout}
              className="gap-1.5 h-10 px-4 text-[13px]"
            >
              {loggingOut ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LogOut className="h-3.5 w-3.5" />
              )}
              Logout
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={resuming || loggingOut}
              onClick={handleContinue}
              className="gap-1.5 h-10 px-4 text-[13px]"
            >
              {resuming ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <PlayCircle className="h-3.5 w-3.5" />
              )}
              {resuming ? 'Resuming…' : 'Continue Working'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
