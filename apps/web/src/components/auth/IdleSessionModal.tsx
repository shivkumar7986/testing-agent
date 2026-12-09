'use client'

import React, { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Lock, LogOut, PlayCircle, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { apiClient, refreshSession } from '@/lib/apiClient'
import { useAuthStore } from '@/stores/auth.store'
import { Button } from '@/components/ui/button'

const IDLE_TIMEOUT_MS =
  Number(process.env.NEXT_PUBLIC_IDLE_TIMEOUT_MS) || 15 * 60 * 1000 // 15 minutes
const PROACTIVE_REFRESH_BUFFER_MS = 2 * 60 * 1000 // refresh 2 mins before expiry if active
const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS === 'true'
const LAST_ACTIVITY_KEY = 'testing-agent-last-activity'

function formatIdleParts(totalMinutes: number): Array<{ value: number; unit: string }> {
  const mins = Math.max(1, Math.round(totalMinutes))
  if (mins < 60) return [{ value: mins, unit: 'm' }]
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) {
    return remMins > 0
      ? [
          { value: hours, unit: 'h' },
          { value: remMins, unit: 'm' },
        ]
      : [{ value: hours, unit: 'h' }]
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0
    ? [
        { value: days, unit: 'd' },
        { value: remHours, unit: 'h' },
      ]
    : [{ value: days, unit: 'd' }]
}

function formatLastActive(ts: number): string {
  try {
    const d = new Date(ts)
    const now = new Date()
    const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const startOfDate = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
    const diffDays = Math.round((startOfToday - startOfDate) / 86_400_000)
    if (diffDays === 0) return `Last active today, ${timeStr}`
    if (diffDays === 1) return `Last active yesterday, ${timeStr}`
    const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric' })
    return `Last active ${dateStr}, ${timeStr}`
  } catch {
    return 'Session paused due to inactivity'
  }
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

  const idleParts = formatIdleParts(idleMinutes)
  const lastActiveLabel = formatLastActive(lastActivityRef.current)
  const initials = (user.name || 'U')
    .split(' ')
    .map((part) => part[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="idle-session-title"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-[var(--overlay-bg)] backdrop-blur-md animate-fade-in"
        aria-hidden="true"
      />

      {/* Split Modal Card */}
      <div className="relative z-10 w-full max-w-[660px] rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl overflow-hidden animate-enter flex flex-col sm:flex-row">
        {/* Left Status Panel (Follows Active Theme Chrome) */}
        <div
          className="relative sm:w-[248px] shrink-0 p-6 sm:p-7 flex flex-col justify-between gap-6 overflow-hidden border-b sm:border-b-0 sm:border-r border-[var(--sidebar-border)]"
          style={{
            backgroundColor: 'var(--sidebar-bg)',
            color: 'var(--sidebar-text)',
          }}
        >
          {/* Decorative concentric rings */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-12 -right-12 h-44 w-44 rounded-full border border-current opacity-10"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-5 -right-5 h-28 w-28 rounded-full border border-current opacity-15"
          />

          {/* Top Lock Badge */}
          <div className="relative z-10">
            <div
              className="h-10 w-10 rounded-xl border border-[var(--sidebar-border)] flex items-center justify-center"
              style={{ backgroundColor: 'var(--sidebar-active-bg)' }}
            >
              <Lock className="h-4 w-4" />
            </div>
          </div>

          {/* Middle Duration */}
          <div className="relative z-10 space-y-2">
            <div
              className="text-[10.5px] font-semibold uppercase tracking-[0.12em]"
              style={{ color: 'var(--sidebar-text-muted)' }}
            >
              INACTIVE FOR
            </div>
            <div className="flex items-baseline gap-2 mono-data leading-none">
              {idleParts.map((part, idx) => (
                <span key={`${part.unit}-${idx}`} className="inline-flex items-baseline gap-0.5">
                  <span className="text-[32px] font-bold tracking-tight">{part.value}</span>
                  <span className="text-[17px] font-semibold opacity-85">{part.unit}</span>
                </span>
              ))}
            </div>
            <p
              className="text-[12px] leading-snug pt-0.5"
              style={{ color: 'var(--sidebar-text-muted)' }}
            >
              {lastActiveLabel}
            </p>
          </div>

          {/* Bottom Status Pill */}
          <div className="relative z-10">
            <span
              className="inline-flex items-center gap-2 rounded-full border border-[var(--sidebar-border)] px-3 py-1.5 text-[11.5px] font-medium"
              style={{ backgroundColor: 'var(--sidebar-active-bg)' }}
            >
              <span className="h-2 w-2 rounded-full bg-amber-400 shrink-0" />
              <span>Session paused</span>
            </span>
          </div>
        </div>

        {/* Right Content & Actions Panel */}
        <div className="flex-1 bg-[var(--surface)] p-6 sm:p-8 flex flex-col justify-between gap-6">
          <div className="space-y-1.5">
            <h2
              id="idle-session-title"
              className="text-[22px] font-bold text-[var(--text)] tracking-tight leading-snug"
            >
              Still working?
            </h2>
            <p className="text-[13.5px] text-[var(--text-muted)] leading-relaxed">
              Your session was paused to keep your workspace secure. Continue to pick up right where you left off.
            </p>
          </div>

          {/* Signed-in User Row */}
          <div className="flex items-center justify-between gap-3 py-3.5 border-y border-[var(--border)]">
            <div className="flex items-center gap-3 min-w-0">
              <div className="h-10 w-10 rounded-full bg-[var(--primary)] text-[var(--primary-text)] flex items-center justify-center text-[12.5px] font-bold shrink-0">
                {initials}
              </div>
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--text)] truncate">
                  {user.name}
                </div>
                <div className="text-[12px] text-[var(--text-muted)] truncate">{user.email}</div>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-md text-[10.5px] font-bold uppercase tracking-wider bg-[var(--primary-tint)] text-[var(--primary)] shrink-0">
              {user.role.replace('_', ' ')}
            </span>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-3">
            <Button
              type="button"
              variant="secondary"
              disabled={resuming || loggingOut}
              onClick={handleLogout}
              className="gap-2 h-10 px-4 text-[13px] rounded-lg"
            >
              {loggingOut ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LogOut className="h-3.5 w-3.5" />
              )}
              Log out
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={resuming || loggingOut}
              onClick={handleContinue}
              className="gap-2 h-10 px-5 text-[13px] rounded-lg"
            >
              {resuming ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <PlayCircle className="h-4 w-4" />
              )}
              {resuming ? 'Resuming…' : 'Continue working'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
