'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  XCircle,
  Lock,
  CheckCircle2,
  Loader2,
  Clock,
  Eye,
  EyeOff,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  ValidationCoverageCard,
  isValidationCheckLog,
  summarizeValidationCoverage,
} from '@/components/domain/ValidationCoverageCard'
import { MinorSuggestionsCard } from '@/components/domain/MinorSuggestionsCard'
import { VerdictBanner } from '@/components/domain/report/VerdictBanner'
import { Scorecard } from '@/components/domain/report/Scorecard'
import { TestedList } from '@/components/domain/report/TestedList'
import { IssueCard } from '@/components/domain/report/IssueCard'
import { ActivityTimeline } from '@/components/domain/report/ActivityTimeline'
import {
  buildReportModel,
  extractAutoStepId,
  type FindingLike,
} from '@/lib/reportModel'
import type { Run, StepLog } from '@/mocks/data/runs.mock'
import type {
  CredentialPrompt,
  CredentialResponse,
  OtpPrompt,
  OtpResponse,
  RunOverviewSummary,
} from '@testing-agent/shared'
import { getApiBaseUrl } from '@/lib/apiBase'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'

export type FindingItem = FindingLike

const BUG_CATEGORY_LABELS: Record<string, string> = {
  form_validation: 'Form Validation',
  functional: 'Functional',
  console_network: 'Console & Network',
  other: 'Other',
}

function normalizeBugCategory(cat?: string): string {
  if (cat === 'form_validation' || cat === 'functional' || cat === 'console_network') return cat
  return 'other'
}

const isFinishedRun = (status: string) => ['passed', 'failed', 'error', 'cancelled'].includes(status)

function usePromptCountdown(key: string, ttlMs?: number, expiresAt?: string): number {
  const computeDeadline = () => {
    if (typeof ttlMs === 'number' && ttlMs > 0) return Date.now() + ttlMs
    if (expiresAt) {
      const parsed = new Date(expiresAt).getTime()
      if (!Number.isNaN(parsed)) return parsed
    }
    return Date.now()
  }

  const [remainingSec, setRemainingSec] = useState<number>(() =>
    Math.max(0, Math.ceil((computeDeadline() - Date.now()) / 1000))
  )

  useEffect(() => {
    const deadlineMs = computeDeadline()
    const tick = () => Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000))
    setRemainingSec(tick())
    const timer = setInterval(() => setRemainingSec(tick()), 1000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ttlMs, expiresAt])

  return remainingSec
}

function formatVideoTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00'
  const total = Math.floor(sec)
  const mins = Math.floor(total / 60)
  const rem = total % 60
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
}

function ExecutionVideoPlayer({
  videoUrl,
  fallbackDurationMs,
}: {
  videoUrl: string
  fallbackDurationMs?: number
}) {
  const videoRef = React.useRef<HTMLVideoElement | null>(null)
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isMuted, setIsMuted] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(
    fallbackDurationMs && fallbackDurationMs > 0 ? fallbackDurationMs / 1000 : 0
  )
  const [playbackRate, setPlaybackRate] = useState(1)
  const [playbackError, setPlaybackError] = useState<string | null>(null)

  const effectiveDuration =
    Number.isFinite(duration) && duration > 0
      ? duration
      : fallbackDurationMs && fallbackDurationMs > 0
        ? fallbackDurationMs / 1000
        : Math.max(currentTime, 1)

  const seekBy = React.useCallback(
    (deltaSec: number) => {
      const el = videoRef.current
      if (!el) return
      const next = Math.max(0, Math.min(effectiveDuration, (el.currentTime || 0) + deltaSec))
      el.currentTime = next
      setCurrentTime(next)
    },
    [effectiveDuration]
  )

  const togglePlay = React.useCallback(() => {
    const el = videoRef.current
    if (!el) return
    if (el.paused) {
      void el.play().then(() => setPlaybackError(null)).catch(() => {
        setPlaybackError('The recording could not be played. Check that the video file is valid.')
      })
    } else {
      el.pause()
    }
  }, [])

  const toggleMute = React.useCallback(() => {
    const el = videoRef.current
    if (!el) return
    el.muted = !el.muted
    setIsMuted(el.muted)
  }, [])

  const toggleFullscreen = React.useCallback(() => {
    const target = containerRef.current || videoRef.current
    if (!target) return
    if (!document.fullscreenElement) {
      void target.requestFullscreen?.().catch(() => {})
    } else {
      void document.exitFullscreen?.().catch(() => {})
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        target?.isContentEditable
      ) return
      if (e.key === ' ' || e.key.toLowerCase() === 'k') {
        e.preventDefault()
        togglePlay()
      } else if (e.key.toLowerCase() === 'j' || (e.key === 'ArrowLeft' && !e.shiftKey)) {
        e.preventDefault()
        seekBy(-5)
      } else if (e.key.toLowerCase() === 'l' || (e.key === 'ArrowRight' && !e.shiftKey)) {
        e.preventDefault()
        seekBy(5)
      } else if (e.key === 'ArrowLeft' && e.shiftKey) {
        e.preventDefault()
        seekBy(-10)
      } else if (e.key === 'ArrowRight' && e.shiftKey) {
        e.preventDefault()
        seekBy(10)
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault()
        toggleMute()
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault()
        toggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [seekBy, toggleFullscreen, toggleMute, togglePlay])

  const progressPct = Math.min(100, Math.max(0, (currentTime / effectiveDuration) * 100))

  return (
    <div ref={containerRef} className="space-y-3 bg-[var(--surface)] rounded-lg">
      <video
        ref={videoRef}
        src={videoUrl}
        playsInline
        preload="metadata"
        onClick={togglePlay}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onError={() => setPlaybackError('The video file could not be loaded. Verify that it exists and is a valid WebM recording.')}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration
          if (Number.isFinite(d) && d > 0) setDuration(d)
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration
          if (Number.isFinite(d) && d > 0) setDuration(d)
        }}
        className="w-full max-h-[520px] rounded-lg border border-[var(--border)] bg-black cursor-pointer"
      />

      {playbackError && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          {playbackError}
        </p>
      )}

      <input
        type="range"
        min={0}
        max={effectiveDuration}
        step={0.1}
        value={Math.min(currentTime, effectiveDuration)}
        onChange={(e) => {
          const val = Number(e.target.value)
          if (videoRef.current) videoRef.current.currentTime = val
          setCurrentTime(val)
        }}
        aria-label="Seek video timeline"
        className="w-full accent-[var(--primary)] cursor-pointer"
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="secondary" size="sm" onClick={togglePlay}>
            {isPlaying ? 'Pause' : 'Play'}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => seekBy(-10)}>
            -10s
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => seekBy(-5)}>
            -5s
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => seekBy(5)}>
            +5s
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => seekBy(10)}>
            +10s
          </Button>
          <span className="ml-2 mono-data text-[var(--text-muted)] tabular-nums">
            {formatVideoTime(currentTime)} / {formatVideoTime(effectiveDuration)} ({Math.round(progressPct)}%)
          </span>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={playbackRate}
            onChange={(e) => {
              const rate = Number(e.target.value)
              setPlaybackRate(rate)
              if (videoRef.current) videoRef.current.playbackRate = rate
            }}
            aria-label="Playback speed"
            className="h-8 px-2 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] text-[12px] text-[var(--text)]"
          >
            {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
              <option key={rate} value={rate}>{rate}x</option>
            ))}
          </select>
          <Button type="button" variant="secondary" size="sm" onClick={toggleMute}>
            {isMuted ? 'Unmute' : 'Mute'}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={toggleFullscreen}>
            Fullscreen
          </Button>
        </div>
      </div>

      <div className="text-[11px] text-[var(--text-muted)]">
        Shortcuts: <span className="mono-data">Space/K</span> Play/Pause ·{' '}
        <span className="mono-data">J/←</span> -5s · <span className="mono-data">L/→</span> +5s ·{' '}
        <span className="mono-data">Shift+←/→</span> ±10s · <span className="mono-data">M</span> Mute ·{' '}
        <span className="mono-data">F</span> Fullscreen
      </div>
    </div>
  )
}

function formatCountdown(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const mm = String(Math.floor(s / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function CredentialPromptCard({
  prompt,
  busy,
  onSubmit,
}: {
  prompt: CredentialPrompt
  busy: boolean
  onSubmit: (payload: CredentialResponse) => void
}) {
  const isRegistration = prompt.purpose === 'registration'
  const savedCredentials = prompt.savedCredentials || []
  const hasSaved = !isRegistration && savedCredentials.length > 0
  const [customMode, setCustomMode] = useState<boolean>(
    () => isRegistration || prompt.mode === 'input' || !hasSaved
  )
  const [selectedCredId, setSelectedCredId] = useState<string>(
    () => savedCredentials[0]?.id || ''
  )
  const [username, setUsername] = useState(() => prompt.prefillEmail?.trim() || '')
  const [password, setPassword] = useState('')
  const [roleName, setRoleName] = useState('')
  const [saveToWebsite, setSaveToWebsite] = useState(true)
  const [showPassword, setShowPassword] = useState(false)
  const passwordInputRef = useRef<HTMLInputElement | null>(null)
  const remainingSec = usePromptCountdown(
    prompt.requestId,
    (prompt as any).ttlMs,
    prompt.expiresAt
  )

  const latestPromptRef = useRef(prompt)
  latestPromptRef.current = prompt

  useEffect(() => {
    const p = latestPromptRef.current
    const reg = p.purpose === 'registration'
    setCustomMode(reg || p.mode === 'input' || (p.savedCredentials?.length ?? 0) === 0)
    setSelectedCredId(p.savedCredentials?.[0]?.id || '')
    setUsername(p.prefillEmail?.trim() || '')
    setPassword('')
    setRoleName('')
    setSaveToWebsite(!reg)
    setShowPassword(false)
    const isPwdRejected =
      reg && (p.rejectedField === 'password' || /\b(?:password|passcode)\b/i.test(p.siteError || ''))
    if (isPwdRejected) {
      setTimeout(() => passwordInputRef.current?.focus(), 0)
    }
  }, [prompt.requestId])

  useEffect(() => {
    return () => {
      setPassword('')
    }
  }, [])

  function handleConfirmSaved() {
    if (!selectedCredId || busy) return
    setPassword('')
    onSubmit({
      action: 'use_saved',
      credentialId: selectedCredId,
      saveToWebsite: true,
    })
  }

  const siteErrorText = prompt.siteError?.trim() || ''
  const reasonText = (prompt.reason || '').trim()
  const hasRetryError = Boolean(
    siteErrorText ||
      /already\s*(?:registered|exists|in\s*use|taken)|duplicate\s*email|website\s*error|login\s*failed|previous\s+login\s+failed|rejected|invalid|incorrect/i.test(
        reasonText
      )
  )
  const isPasswordRejected =
    isRegistration &&
    (prompt.rejectedField === 'password' || /\b(?:password|passcode)\b/i.test(siteErrorText))
  const isDuplicateEmailError =
    isRegistration &&
    !isPasswordRejected &&
    (prompt.rejectedField === 'email' ||
      /already\s*(?:registered|exists|in\s*use|taken)|duplicate\s*email/i.test(
        `${siteErrorText} ${reasonText}`
      ))
  const rejectedEmailClean = prompt.rejectedEmail?.trim() || ''
  const isSameAsRejectedEmail = Boolean(
    rejectedEmailClean && username.trim().toLowerCase() === rejectedEmailClean.toLowerCase()
  )
  const cardTitle = hasRetryError
    ? isRegistration
      ? isPasswordRejected
        ? 'Password Rejected — Enter a Valid Password'
        : isDuplicateEmailError
          ? 'Email Already Registered — Enter a New Email'
          : 'Registration Error — Update Details'
      : 'Login Failed — Check Credentials'
    : isRegistration
      ? 'Registration Input'
      : 'Select Account'

  function handleCustomSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmedUser = username.trim()
    const rawPass = password
    const trimmedRole = roleName.trim()
    if (!trimmedUser || !rawPass || isSameAsRejectedEmail || busy) return
    setPassword('')
    setShowPassword(false)
    onSubmit({
      action: 'use_custom',
      username: trimmedUser,
      password: rawPass,
      ...(!isRegistration && trimmedRole ? { roleName: trimmedRole } : {}),
      saveToWebsite: isRegistration ? false : saveToWebsite,
    })
  }

  function handleSkipToDummy() {
    if (busy) return
    setPassword('')
    setShowPassword(false)
    onSubmit({
      action: 'use_dummy',
      saveToWebsite: false,
    })
  }

  function handleCancel() {
    if (busy) return
    setPassword('')
    setShowPassword(false)
    onSubmit({
      action: 'cancel',
      saveToWebsite: false,
    })
  }

  function handleSwitchToSaved() {
    setPassword('')
    setShowPassword(false)
    setCustomMode(false)
  }

  const showCustomForm = isRegistration || !hasSaved || customMode

  return (
    <div
      className={cn(
        'rounded-xl border bg-[var(--surface)] shadow-sm overflow-hidden',
        hasRetryError ? 'border-rose-500/50' : 'border-[var(--border)]'
      )}
    >
      <div
        className={cn(
          'px-4 py-2.5 border-b flex items-center justify-between gap-3',
          hasRetryError
            ? 'border-rose-500/30 bg-rose-500/10'
            : 'border-[var(--border)] bg-[var(--surface-elevated)]/40'
        )}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={cn(
              'h-2 w-2 rounded-full animate-pulse shrink-0',
              hasRetryError ? 'bg-rose-500' : 'bg-emerald-500'
            )}
          />
          <span
            className={cn(
              'text-[11px] font-semibold uppercase tracking-wider mono-data',
              hasRetryError ? 'text-rose-700 dark:text-rose-300' : 'text-[var(--text)]'
            )}
          >
            {cardTitle}
          </span>
          <span className="text-[12px] text-[var(--text-muted)] truncate">
            · {prompt.websiteName}
          </span>
        </div>
        <span className="text-[11.5px] font-medium mono-data tabular-nums text-[var(--text-muted)] shrink-0">
          {remainingSec > 0 ? formatCountdown(remainingSec) : '00:00'}
        </span>
      </div>

      <div className="p-4 space-y-3.5">
        {hasRetryError ? (
          <div
            role="alert"
            className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 space-y-1"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <p className="text-[12.5px] font-semibold text-rose-700 dark:text-rose-300 break-words">
                  {siteErrorText ? `Website message: "${siteErrorText}"` : reasonText}
                </p>
                <p className="text-[12px] text-[var(--text)]">
                  {isRegistration
                    ? isPasswordRejected
                      ? 'Please enter a password that satisfies the website requirement above.'
                      : 'Please enter a different email address below, or switch to Dummy credentials.'
                    : 'Please check your credentials below or select another saved account.'}
                </p>
                {rejectedEmailClean && (
                  <p className="text-[11.5px] text-[var(--text-muted)]">
                    Rejected email: <span className="mono-data">{rejectedEmailClean}</span>
                  </p>
                )}
              </div>
            </div>
          </div>
        ) : (
          <p className="text-[12.5px] text-[var(--text-muted)]">
            {isRegistration
              ? 'Enter credentials to register with (saved to Website Config only if signup succeeds), or skip to use dummy details.'
              : prompt.reason}
          </p>
        )}

        {!showCustomForm ? (
          <div className="space-y-3">
            <div role="radiogroup" aria-label="Saved credentials" className="space-y-2">
              {savedCredentials.map((cred) => {
                const selected = cred.id === selectedCredId
                return (
                  <button
                    key={cred.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={busy}
                    onClick={() => setSelectedCredId(cred.id)}
                    className={cn(
                      'w-full text-left rounded-lg border px-3.5 py-2.5 transition-colors flex items-center gap-3 cursor-pointer',
                      selected
                        ? 'border-[var(--text)] bg-[var(--surface-elevated)]/60'
                        : 'border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)]'
                    )}
                  >
                    <span
                      className={cn(
                        'h-4 w-4 rounded-full border flex items-center justify-center shrink-0',
                        selected ? 'border-[var(--text)]' : 'border-[var(--border-hover)]'
                      )}
                    >
                      {selected && <span className="h-2 w-2 rounded-full bg-[var(--text)]" />}
                    </span>
                    <div className="min-w-0 flex-1 flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-medium text-[var(--text)] truncate mono-data">
                        {cred.username}
                      </span>
                      <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface)] text-[10.5px] font-medium text-[var(--text-muted)] shrink-0">
                        {cred.roleName}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button
                variant="primary"
                size="sm"
                loading={busy}
                disabled={!selectedCredId || busy}
                onClick={handleConfirmSaved}
              >
                Continue with Selected
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setCustomMode(true)}
              >
                Use another account
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={handleCancel}>
                Skip
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCustomSubmit} className="space-y-3">
            <div
              className={cn(
                'grid grid-cols-1 gap-3',
                isRegistration ? 'sm:grid-cols-2' : 'sm:grid-cols-3'
              )}
            >
              <div className="space-y-1">
                <label className="block text-[11.5px] font-medium text-[var(--text)]">
                  {isRegistration ? 'Email' : 'Email / Username'}
                </label>
                <input
                  type={isRegistration ? 'email' : 'text'}
                  required
                  autoFocus={!isPasswordRejected}
                  autoComplete="off"
                  disabled={busy}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="user@example.com"
                  className={cn(
                    'w-full h-9 px-3 rounded-md border bg-[var(--surface)] text-[12.5px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none',
                    isSameAsRejectedEmail
                      ? 'border-rose-500 focus:border-rose-500'
                      : 'border-[var(--border)] focus:border-[var(--text)]'
                  )}
                />
                {isSameAsRejectedEmail && (
                  <p role="alert" className="text-[11.5px] font-medium text-rose-600 dark:text-rose-400">
                    This is the same email the website just rejected — please enter a different email.
                  </p>
                )}
              </div>

              <div className="space-y-1">
                <label className="block text-[11.5px] font-medium text-[var(--text)]">
                  Password
                </label>
                <div className="relative">
                  <input
                    ref={passwordInputRef}
                    type={showPassword ? 'text' : 'password'}
                    required
                    autoFocus={isPasswordRejected}
                    autoComplete="new-password"
                    disabled={busy}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter password"
                    className="w-full h-9 pl-3 pr-9 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12.5px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--text)]"
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>

              {!isRegistration && (
                <div className="space-y-1">
                  <label className="block text-[11.5px] font-medium text-[var(--text)]">
                    Role Name
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    disabled={busy}
                    value={roleName}
                    onChange={(e) => setRoleName(e.target.value)}
                    placeholder="User"
                    className="w-full h-9 px-3 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12.5px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--text)]"
                  />
                </div>
              )}
            </div>

            {!isRegistration && (
              <label className="inline-flex items-center gap-2 text-[12px] text-[var(--text-muted)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={saveToWebsite}
                  disabled={busy}
                  onChange={(e) => setSaveToWebsite(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-[var(--border)] accent-[var(--text)]"
                />
                Save to Website Config for future runs
              </label>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={busy}
                disabled={!username.trim() || !password || isSameAsRejectedEmail || busy}
              >
                {isRegistration ? 'Use & Continue' : 'Continue with Credentials'}
              </Button>
              {isRegistration && prompt.allowSkipToDummy && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={handleSkipToDummy}
                >
                  Skip (Use Dummy)
                </Button>
              )}
              {hasSaved && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={handleSwitchToSaved}
                >
                  Back to Saved
                </Button>
              )}
              {!isRegistration && (
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={handleCancel}>
                  Skip
                </Button>
              )}
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

function OtpPromptCard({
  prompt,
  busy,
  onSubmit,
}: {
  prompt: OtpPrompt
  busy: boolean
  onSubmit: (payload: OtpResponse) => void
}) {
  const [code, setCode] = useState('')
  const remainingSec = usePromptCountdown(
    prompt.requestId,
    (prompt as any).ttlMs,
    prompt.expiresAt
  )

  useEffect(() => {
    setCode('')
  }, [prompt.requestId])

  useEffect(() => {
    return () => {
      setCode('')
    }
  }, [])

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const clean = code.trim()
    if (!clean || busy) return
    setCode('')
    onSubmit({ action: 'submit', code: clean })
  }

  function handleCancel() {
    if (busy) return
    setCode('')
    onSubmit({ action: 'cancel' })
  }

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-sm overflow-hidden">
      <div className="px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface-elevated)]/40 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          <span className="text-[11px] font-semibold uppercase tracking-wider mono-data text-[var(--text)]">
            OTP Required
          </span>
          <span className="text-[12px] text-[var(--text-muted)] truncate">
            · {prompt.websiteName}
          </span>
        </div>
        <span className="text-[11.5px] font-medium mono-data tabular-nums text-[var(--text-muted)] shrink-0">
          {remainingSec > 0 ? formatCountdown(remainingSec) : '00:00'}
        </span>
      </div>

      <form onSubmit={handleSubmit} className="p-4 space-y-3">
        <p className="text-[12.5px] text-[var(--text-muted)]">
          {prompt.hint ? `${prompt.hint} — ` : ''}
          {prompt.reason}
        </p>

        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={16}
            disabled={busy}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={prompt.length ? `Enter ${prompt.length}-digit code` : 'Enter verification code'}
            className="w-full sm:w-56 h-9 px-3 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[14px] mono-data tracking-widest text-[var(--text)] placeholder:tracking-normal placeholder:text-[12.5px] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--text)]"
          />
          <div className="flex items-center gap-2">
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!code.trim() || busy}>
              Verify OTP
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={handleCancel}>
              Skip / Cancel
            </Button>
          </div>
        </div>
      </form>
    </div>
  )
}

interface SavedCredentialNotice {
  websiteId: string
  roleName: string
  username: string
  receivedAt: number
}

interface RunExecutionViewProps {
  variant: 'run' | 'report'
  run: Run
  liveFrame?: string | null
  pendingApproval?: {
    approvalId: string
    action?: { type?: string }
    elementLabel: string
    reason: string
    expiresAt?: string
    ttlMs?: number
  } | null
  approvalBusy?: boolean
  onApprovalDecision?: (approved: boolean) => void
  pendingCredentialPrompt?: CredentialPrompt | null
  credentialBusy?: boolean
  onCredentialSubmit?: (payload: CredentialResponse) => void
  pendingOtpPrompt?: OtpPrompt | null
  otpBusy?: boolean
  onOtpSubmit?: (payload: OtpResponse) => void
  savedCredentialNotice?: SavedCredentialNotice | null
  onDismissSavedCredential?: () => void
  onCancel?: () => void
  onRerun?: () => void
}

type ReportTab = 'summary' | 'tested' | 'validations' | 'issues' | 'activity' | 'video'

export function RunExecutionView({
  variant,
  run,
  liveFrame,
  pendingApproval,
  approvalBusy = false,
  onApprovalDecision,
  pendingCredentialPrompt,
  credentialBusy = false,
  onCredentialSubmit,
  pendingOtpPrompt,
  otpBusy = false,
  onOtpSubmit,
  savedCredentialNotice,
  onDismissSavedCredential,
  onCancel,
  onRerun,
}: RunExecutionViewProps) {
  const [activeTab, setActiveTab] = useState<ReportTab>(() =>
    variant === 'report' || isFinishedRun(run.status) ? 'summary' : 'tested'
  )
  const [bugCategoryFilter, setBugCategoryFilter] = useState<string>('all')
  const [expandedItemId, setExpandedItemId] = useState<string | null | undefined>(undefined)
  const [highlightedStepId, setHighlightedStepId] = useState<string | null>(null)
  const [showOtherObservations, setShowOtherObservations] = useState(false)
  const [showLiveStream, setShowLiveStream] = useState(true)

  const isLive = run.status === 'running' || run.status === 'queued'
  const overview: RunOverviewSummary | null | undefined = run.overview
  const fallbackPath = run.testScope?.startPath || '/'
  const valSummary = summarizeValidationCoverage(run.stepLogs || [], fallbackPath, run.websiteName)
  const valPassed = valSummary.totalPassed
  const valFailed = valSummary.totalFailed
  const valTotal = valSummary.totalChecks
  const valFormNames = valSummary.groups.map((g) => g.formName).filter(Boolean).join(', ')

  const approvalRemainingSec = usePromptCountdown(
    pendingApproval?.approvalId || 'none',
    pendingApproval?.ttlMs,
    pendingApproval?.expiresAt
  )
  const hasApprovalTimer = Boolean(
    pendingApproval && (pendingApproval.ttlMs || pendingApproval.expiresAt)
  )

  useEffect(() => {
    if (isFinishedRun(run.status)) setActiveTab('summary')
  }, [run.status])

  const findingsList: FindingItem[] = useMemo(
    () => ((run as any).findings || []) as FindingItem[],
    [run]
  )

  const reportModel = useMemo(
    () =>
      buildReportModel({
        run,
        stepLogs: run.stepLogs || [],
        findings: findingsList,
        scope: run.testScope,
        overview,
      }),
    [run, findingsList, overview]
  )

  const stepByAutoId = new Map<string, StepLog>()
  const primarySteps: StepLog[] = []
  for (const log of run.stepLogs || []) {
    const autoId = extractAutoStepId(log)
    if (autoId) stepByAutoId.set(autoId, log)
    if (!isValidationCheckLog(log)) {
      primarySteps.push(log)
    }
  }
  const blockSteps = primarySteps.length > 0 ? primarySteps : run.stepLogs || []
  const stepNumberByLogId = new Map<string, number>()
  blockSteps.forEach((l, i) => stepNumberByLogId.set(l.id, i + 1))

  const passedCount = blockSteps.filter((l) => l.status === 'passed').length
  const failedCount = blockSteps.filter((l) => l.status === 'failed').length
  const skippedCount = blockSteps.filter((l) => l.status === 'skipped').length

  const checklistItems = run.testScope?.items ?? []
  const isDraftingScope = isLive && checklistItems.length === 0 && blockSteps.length === 0
  const hasLiveBudget =
    typeof run.budgetState?.stepsUsed === 'number' &&
    typeof run.budgetState?.maxSteps === 'number'
  const chkPassed = checklistItems.filter((i) => i.status === 'passed').length
  const chkBlocked = checklistItems.filter((i) => i.status === 'blocked').length
  const chkOnlyFailed = checklistItems.filter((i) => i.status === 'failed').length
  const chkSkipped = checklistItems.filter((i) => i.status === 'skipped' || i.status === 'pending').length

  const configErrors = (run.stepLogs || []).filter(
    (s: any) => s.status === 'failed' && s.failureSource === 'config_or_tool'
  )

  // Always resolve relative /api/v1/videos/... or /videos/... against getApiBaseUrl() (API host/port)
  const apiBase = getApiBaseUrl().replace(/\/+$/, '')
  const rawVideoUrl = (run as any)?.report?.summary?.videoUrl || (run as any)?.videoUrl
  const fullVideoUrl =
    typeof rawVideoUrl === 'string' && rawVideoUrl
      ? rawVideoUrl.startsWith('http')
        ? rawVideoUrl
        : `${apiBase}${rawVideoUrl.replace(/^\/api\/v1(?=\/)/, '')}`
      : null

  const bugCategoryCounts: Record<string, number> = {}
  for (const iss of reportModel.issues) {
    const cat = normalizeBugCategory(iss.category)
    bugCategoryCounts[cat] = (bugCategoryCounts[cat] || 0) + 1
  }
  const presentBugCategories = (['form_validation', 'functional', 'console_network', 'other'] as const).filter(
    (cat) => (bugCategoryCounts[cat] || 0) > 0
  )
  const effectiveBugCategory =
    bugCategoryFilter === 'all' || (bugCategoryCounts[bugCategoryFilter] || 0) > 0
      ? bugCategoryFilter
      : 'all'
  const filteredIssues =
    effectiveBugCategory === 'all'
      ? reportModel.issues
      : reportModel.issues.filter((b) => normalizeBugCategory(b.category) === effectiveBugCategory)

  function jumpToActivityStep(logId?: string | null) {
    if (logId) {
      setHighlightedStepId(logId)
    }
    setActiveTab('activity')
  }

  function findStepLogForChecklistItem(item: { evidenceStepIds?: string[] }): StepLog | undefined {
    const ids = item.evidenceStepIds || []
    if (ids.length === 0) return undefined
    for (let i = ids.length - 1; i >= 0; i--) {
      const found = stepByAutoId.get(ids[i])
      if (found) return found
    }
    return undefined
  }

  const latestLiveStep = blockSteps.length > 0 ? blockSteps[blockSteps.length - 1] : null
  const latestLiveUrl =
    (latestLiveStep as any)?.requestSummary?.postUrl ||
    (latestLiveStep as any)?.requestSummary?.preUrl ||
    fallbackPath
  const liveItems = checklistItems.map((item) => {
          const matched = findStepLogForChecklistItem(item)
          const stepNum = matched ? stepNumberByLogId.get(matched.id) : null
          return {
            id: item.id,
            title: item.title,
            status: item.status,
            stepCount: item.evidenceStepIds?.length || 0,
            currentStepNum: stepNum,
          }
        })
  const liveDoneCount = liveItems.filter(
    (it: any) => it.status === 'passed' || it.status === 'failed' || it.status === 'blocked' || it.status === 'skipped'
  ).length

  return (
    <div className="animate-enter space-y-5">
      {/* Top Compact Header (matches reference) */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <span className="mono-data text-[var(--text-muted)]">#run-{run.runNumber}</span>
            <span className="mono-data text-[var(--text-muted)]">· {fallbackPath}</span>
            {run.websiteName && (
              <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] font-medium text-[var(--text)]">
                {run.websiteName}
              </span>
            )}
          </div>
          <h1 className="text-[20px] font-bold text-[var(--text)] tracking-tight">
            Run #{run.runNumber} — {run.taskTitle || run.taskId}
          </h1>
          {(run.goal || run.testScope?.goal) && (
            <p className="text-[13px] text-[var(--text-muted)] max-w-2xl leading-relaxed">
              <span className="font-medium text-[var(--text)]">Goal: </span>
              {run.goal || run.testScope?.goal}
            </p>
          )}
        </div>

        {/* Right Inline Metrics + Action Buttons */}
        <div className="flex flex-wrap items-center gap-6">
          <div className="flex items-center gap-5 text-[12px]">
            {isDraftingScope ? (
              <>
                <div>
                  <div className="text-[var(--text-muted)] text-[11px]">Checks</div>
                  <Skeleton className="h-5 w-10 mt-0.5" />
                </div>
                <div>
                  <div className="text-[var(--text-muted)] text-[11px]">Steps</div>
                  <Skeleton className="h-5 w-10 mt-0.5" />
                </div>
                <div>
                  <div className="text-[var(--text-muted)] text-[11px]">Issues</div>
                  <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                    {reportModel.stats.actionableIssueCount}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--text-muted)] text-[11px]">Budget</div>
                  {hasLiveBudget ? (
                    <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                      {run.budgetState!.stepsUsed}/{run.budgetState!.maxSteps}
                    </div>
                  ) : (
                    <Skeleton className="h-5 w-12 mt-0.5" />
                  )}
                </div>
              </>
            ) : (
              <>
                {checklistItems.length > 0 ? (
                  <>
                    <div>
                      <div className="text-[var(--text-muted)] text-[11px]">Checks</div>
                      <div
                        className={cn(
                          'font-semibold text-[15px] tabular-nums',
                          chkPassed === checklistItems.length
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : chkOnlyFailed > 0
                              ? 'text-rose-600 dark:text-rose-400'
                              : 'text-amber-600 dark:text-amber-400'
                        )}
                      >
                        {chkPassed}/{checklistItems.length}
                      </div>
                    </div>
                    <div>
                      <div className="text-[var(--text-muted)] text-[11px]">Failed</div>
                      <div className="font-semibold text-[15px] text-rose-600 dark:text-rose-400 tabular-nums">
                        {chkOnlyFailed}
                      </div>
                    </div>
                    {chkBlocked > 0 && (
                      <div>
                        <div className="text-[var(--text-muted)] text-[11px]">Blocked</div>
                        <div className="font-semibold text-[15px] text-amber-600 dark:text-amber-400 tabular-nums">
                          {chkBlocked}
                        </div>
                      </div>
                    )}
                    {chkSkipped > 0 && (
                      <div>
                        <div className="text-[var(--text-muted)] text-[11px]">Skipped</div>
                        <div className="font-semibold text-[15px] text-amber-600 dark:text-amber-400 tabular-nums">
                          {chkSkipped}
                        </div>
                      </div>
                    )}
                    <div>
                      <div className="text-[var(--text-muted)] text-[11px]">Steps</div>
                      <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                        {passedCount}/{blockSteps.length}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <div className="text-[var(--text-muted)] text-[11px]">Passed</div>
                      <div className="font-semibold text-[15px] text-emerald-600 dark:text-emerald-400 tabular-nums">
                        {passedCount}
                      </div>
                    </div>
                    <div>
                      <div className="text-[var(--text-muted)] text-[11px]">Failed</div>
                      <div className="font-semibold text-[15px] text-rose-600 dark:text-rose-400 tabular-nums">
                        {failedCount}
                      </div>
                    </div>
                    <div>
                      <div className="text-[var(--text-muted)] text-[11px]">Skipped</div>
                      <div className="font-semibold text-[15px] text-[var(--text-muted)] tabular-nums">
                        {skippedCount}
                      </div>
                    </div>
                  </>
                )}
                <div>
                  <div className="text-[var(--text-muted)] text-[11px]">Issues</div>
                  <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                    {reportModel.stats.actionableIssueCount}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--text-muted)] text-[11px]">
                    {isLive && hasLiveBudget ? 'Budget' : 'Duration'}
                  </div>
                  <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                    {isLive ? (
                      hasLiveBudget ? (
                        `${run.budgetState!.stepsUsed}/${run.budgetState!.maxSteps}`
                      ) : (
                        <Skeleton className="h-5 w-12 mt-0.5" />
                      )
                    ) : (
                      formatDuration(run.durationMs)
                    )}
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 no-print">
            {variant === 'run' && !isLive && (run as any)?.report?.id && (
              <Button variant="secondary" size="sm" asChild>
                <Link href={`/reports/${run.id}`}>View Report</Link>
              </Button>
            )}
            {variant === 'report' && (
              <Button variant="secondary" size="sm" asChild>
                <Link href={`/runs/${run.id}`}>View Run</Link>
              </Button>
            )}
            {isLive && onCancel ? (
              <Button variant="danger" size="sm" onClick={onCancel} className="gap-1.5">
                <XCircle className="h-3.5 w-3.5" /> Stop Run
              </Button>
            ) : onRerun ? (
              <Button variant="primary" size="sm" onClick={onRerun} className="gap-1.5">
                <RefreshCw className="h-3.5 w-3.5" /> Re-run
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Auto-saved Credential Confirmation Banner */}
      {savedCredentialNotice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-[12.5px] text-emerald-800 dark:text-emerald-200 min-w-0">
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="truncate">
              Auto-saved credentials for{' '}
              <span className="font-semibold mono-data">{savedCredentialNotice.username}</span> (
              {savedCredentialNotice.roleName}) to Website Config
            </span>
          </div>
          {onDismissSavedCredential && (
            <button
              type="button"
              aria-label="Dismiss credential saved notice"
              onClick={onDismissSavedCredential}
              className="text-emerald-700/70 hover:text-emerald-900 dark:text-emerald-300/70 dark:hover:text-emerald-100 shrink-0 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Interactive Registration / Login Credential Prompt */}
      {pendingCredentialPrompt && onCredentialSubmit && (
        <CredentialPromptCard
          prompt={pendingCredentialPrompt}
          busy={credentialBusy}
          onSubmit={onCredentialSubmit}
        />
      )}

      {/* Interactive Live OTP Verification Prompt */}
      {pendingOtpPrompt && onOtpSubmit && (
        <OtpPromptCard
          prompt={pendingOtpPrompt}
          busy={otpBusy}
          onSubmit={onOtpSubmit}
        />
      )}

      {/* Live Stream + What is being checked (Above Tabs while Running) */}
      {isLive && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          {/* Left: Live Browser Stream */}
          <div className="lg:col-span-8 rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)]/50 px-3 py-1">
                <Lock className="h-3 w-3 text-[var(--text-muted)] shrink-0" />
                <span className="text-[12px] mono-data text-[var(--text-muted)] truncate">
                  {latestLiveUrl}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowLiveStream((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 text-[11.5px] font-semibold text-emerald-600 dark:text-emerald-400 shrink-0 cursor-pointer"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Live
              </button>
            </div>

            {showLiveStream && (
              <div className="flex-1 bg-[var(--surface-elevated)]/30 p-3 flex items-center justify-center min-h-[320px]">
                {liveFrame ? (
                  <img
                    src={liveFrame}
                    alt="Live browser frame"
                    className="w-full max-h-[420px] object-contain rounded-lg border border-[var(--border)] bg-white"
                  />
                ) : (
                  <div className="w-full h-full min-h-[300px] rounded-lg border border-[var(--border)] bg-[var(--surface)]/60 p-5 flex flex-col justify-between gap-4">
                    <div className="space-y-3">
                      <div className="flex items-center gap-3">
                        <Skeleton className="h-6 w-28" />
                        <Skeleton className="h-6 flex-1 max-w-xs" />
                        <Skeleton className="h-6 w-16 ml-auto" />
                      </div>
                      <Skeleton className="h-36 w-full rounded-lg" />
                    </div>
                    <div className="flex flex-col items-center justify-center text-center gap-1.5 py-2 text-[var(--text-muted)]">
                      <div className="inline-flex items-center gap-2 text-[13px] font-medium text-[var(--text)]">
                        <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
                        Observing page and starting live stream...
                      </div>
                      <div className="text-[11.5px]">
                        {hasLiveBudget
                          ? `Agent step ${run.budgetState!.stepsUsed} / ${run.budgetState!.maxSteps}`
                          : 'Connecting to Playwright browser session'}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="px-4 py-2 border-t border-[var(--border)] flex items-center justify-between gap-3 text-[11.5px] text-[var(--text-muted)]">
              <span>Live view of the tested page. The run keeps going if you close this tab.</span>
              {fullVideoUrl && (
                <button
                  type="button"
                  onClick={() => setActiveTab('video')}
                  className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline shrink-0 cursor-pointer"
                >
                  Open recording so far
                </button>
              )}
            </div>
          </div>

          {/* Right: What is being checked */}
          <div className="lg:col-span-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-semibold text-[var(--text)]">
                What is being checked
              </span>
              <span className="text-[11.5px] text-[var(--text-muted)]">
                {liveItems.length > 0
                  ? `${liveDoneCount} of ${liveItems.length} done`
                  : 'Drafting plan...'}
              </span>
            </div>

            <div className="flex-1 max-h-[400px] overflow-y-auto divide-y divide-[var(--border)]">
              {liveItems.length === 0 ? (
                <div>
                  <div className="px-4 py-3 flex items-center gap-2 text-[12px] text-[var(--text-muted)] bg-indigo-500/[0.04]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500 shrink-0" />
                    <span>Drafting test checklist from live page...</span>
                  </div>
                  {[0, 1, 2, 3].map((idx) => (
                    <div key={idx} className="px-4 py-3 flex items-start gap-2.5">
                      <Skeleton className="h-4 w-4 rounded-full shrink-0 mt-0.5" />
                      <div className="flex-1 space-y-2">
                        <Skeleton className={cn('h-3.5', idx % 2 === 0 ? 'w-4/5' : 'w-3/5')} />
                        <Skeleton className="h-2.5 w-20" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                liveItems.map((it: any) => {
                  const isPass = it.status === 'passed'
                  const isFail = it.status === 'failed' || it.status === 'blocked'
                  const isInProg = it.status === 'in_progress' || it.status === 'running'
                  return (
                    <div
                      key={it.id}
                      className={cn(
                        'px-4 py-2.5 flex items-start gap-2.5 transition-colors',
                        isInProg ? 'bg-indigo-500/[0.08]' : ''
                      )}
                    >
                      <div className="mt-0.5 shrink-0">
                        {isPass ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                        ) : isFail ? (
                          <XCircle className="h-4 w-4 text-rose-500" />
                        ) : isInProg ? (
                          <Loader2 className="h-4 w-4 text-indigo-500 animate-spin" />
                        ) : (
                          <Clock className="h-4 w-4 text-[var(--text-muted)]" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div
                          className={cn(
                            'text-[12.5px] leading-snug',
                            isInProg ? 'font-semibold text-[var(--text)]' : 'font-medium text-[var(--text)]'
                          )}
                        >
                          {it.title}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                          {isPass
                            ? `Passed · ${it.stepCount || 1} steps`
                            : isFail
                              ? `Failed · ${it.stepCount || 1} steps`
                              : isInProg
                                ? `Testing now${it.currentStepNum ? ` · step ${it.currentStepNum}` : ''}`
                                : 'Waiting'}
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Tab Bar */}
      <div className="no-print flex items-center justify-between gap-4 border-b border-[var(--border)]">
        <div className="flex items-center gap-5 sm:gap-6 overflow-x-auto overflow-y-hidden whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {(
            [
              { id: 'summary' as const, label: 'Summary' },
              {
                id: 'tested' as const,
                label: isDraftingScope
                  ? 'What was tested'
                  : `What was tested (${reportModel.tested.length})`,
              },
              ...(valTotal > 0
                ? [{ id: 'validations' as const, label: `Validations (${valPassed}/${valTotal})` }]
                : []),
              { id: 'issues' as const, label: `Issues (${reportModel.issues.length})` },
              { id: 'activity' as const, label: `Activity (${reportModel.stats.executedStepsCount})` },
              ...(fullVideoUrl ? [{ id: 'video' as const, label: 'Video' }] : []),
            ] satisfies Array<{ id: ReportTab; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={cn(
                'pb-2.5 text-[13px] font-medium border-b-2 transition-colors shrink-0 cursor-pointer',
                activeTab === t.id
                  ? 'border-[var(--text)] text-[var(--text)] font-semibold'
                  : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
        <Link
          href={variant === 'report' ? '/reports' : `/tasks/${run.taskId}`}
          className="pb-2.5 text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1 shrink-0"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{variant === 'report' ? 'Back to Reports' : 'Back to Task'}</span>
        </Link>
      </div>

      {/* Approval Required Banner */}
      {pendingApproval && onApprovalDecision && (
        <div className="no-print rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-sm overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface-elevated)]/40 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="h-2 w-2 rounded-full bg-amber-500 shrink-0" />
              <span className="text-[11px] font-semibold uppercase tracking-wider mono-data text-[var(--text)]">
                Approval Required
              </span>
              <span className="text-[12px] text-[var(--text-muted)] truncate">
                · {pendingApproval.action?.type?.toUpperCase() || 'ACTION'} on &ldquo;{pendingApproval.elementLabel}&rdquo;
              </span>
            </div>
            {hasApprovalTimer && (
              <span className="text-[11.5px] font-medium mono-data tabular-nums text-[var(--text-muted)] shrink-0">
                {approvalRemainingSec > 0 ? formatCountdown(approvalRemainingSec) : '00:00'}
              </span>
            )}
          </div>
          <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="text-[12.5px] text-[var(--text-muted)]">{pendingApproval.reason}</p>
            <div className="flex items-center gap-2 shrink-0">
              <Button variant="secondary" size="sm" disabled={approvalBusy} onClick={() => onApprovalDecision(false)}>
                Deny
              </Button>
              <Button size="sm" disabled={approvalBusy} onClick={() => onApprovalDecision(true)}>
                {approvalBusy ? 'Submitting...' : 'Approve Once'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Setup / Configuration Error Notice */}
      {configErrors.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-1">
          <p className="text-[12.5px] font-semibold text-amber-700 dark:text-amber-300">
            Setup / Configuration Issue (Not a Target Website Error)
          </p>
          {configErrors.map((ce: any) => (
            <p key={ce.id} className="text-[12px] text-amber-800 dark:text-amber-200">
              • {ce.errorMessage || ce.action}
            </p>
          ))}
        </div>
      )}

      <div className="print:hidden space-y-4">
        {/* ==================== TAB: SUMMARY ==================== */}
        {activeTab === 'summary' && (
          <div className="space-y-4">
            {isLive ? (
              <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6 space-y-3">
                <span className="inline-flex items-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-muted)]">
                  {run.status === 'queued' ? 'Waiting to start' : 'Run in progress'}
                </span>
                <h2 className="text-xl font-semibold tracking-tight text-[var(--text)]">
                  {run.status === 'queued' ? 'Your run is queued' : 'Your run is underway'}
                </h2>
                <p className="max-w-3xl text-sm leading-6 text-[var(--text-muted)]">
                  {`The run is testing “${run.goal || run.taskTitle}”. The outcome report will appear here as soon as execution completes.`}
                </p>
              </section>
            ) : (
              <>
                {/* 1. Verdict Banner */}
                <VerdictBanner
                  verdict={reportModel.verdict}
                  label={reportModel.verdictLabel}
                  headline={reportModel.verdictHeadline}
                  summary={reportModel.verdictSummary}
                  websiteName={run.websiteName}
                />

                {/* 2. Scorecard (4 KPIs) */}
                <Scorecard stats={reportModel.stats} />

                {/* 3. Preserved 1-Row Form Validation Summary Strip */}
                {valTotal > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2.5 min-w-0 text-[13px]">
                      <span
                        className={cn(
                          'h-2 w-2 rounded-full shrink-0',
                          valFailed > 0 ? 'bg-amber-500' : 'bg-emerald-500'
                        )}
                      />
                      <span className="font-semibold text-[var(--text)]">Form Validation</span>
                      <span className="mono-data text-[12.5px] text-[var(--text)]">
                        {valPassed}/{valTotal} checks passed
                        {valFailed > 0 && (
                          <span className="text-rose-600 dark:text-rose-400">
                            {' '}
                            · {valFailed} failed
                          </span>
                        )}
                      </span>
                      {valFormNames && (
                        <span className="text-[12px] text-[var(--text-muted)] truncate max-w-[260px]">
                          ({valFormNames})
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveTab('validations')}
                      className="shrink-0 text-[12.5px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                    >
                      View Validations →
                    </button>
                  </div>
                )}

                {/* 4. What we tested */}
                {reportModel.tested.length > 0 && (
                  <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-[14px] font-semibold text-[var(--text)]">
                        What we tested
                      </h3>
                      <button
                        type="button"
                        onClick={() => setActiveTab('tested')}
                        className="text-[12px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                      >
                        See all steps →
                      </button>
                    </div>
                    <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] overflow-hidden">
                      {reportModel.tested.map((tc) => {
                        const dotCls =
                          tc.status === 'passed'
                            ? 'bg-emerald-500'
                            : tc.status === 'failed'
                              ? 'bg-rose-500'
                              : tc.status === 'blocked' || tc.status === 'skipped'
                                ? 'bg-amber-500'
                                : 'bg-neutral-400'
                        const statusText =
                          tc.status === 'passed'
                            ? 'Passed'
                            : tc.status === 'failed'
                              ? 'Failed'
                              : tc.status === 'blocked' || tc.status === 'skipped'
                                ? 'Could not be tested'
                                : 'Pending'
                        return (
                          <button
                            key={tc.id}
                            type="button"
                            onClick={() => {
                              setExpandedItemId(tc.id)
                              setActiveTab('tested')
                            }}
                            className="w-full px-3.5 py-2.5 flex items-start justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                          >
                            <div className="min-w-0 flex items-start gap-2.5 flex-1">
                              <span className={cn('mt-1.5 h-2 w-2 rounded-full shrink-0', dotCls)} />
                              <div className="min-w-0">
                                <div className="text-[13px] font-medium text-[var(--text)] break-words">
                                  {tc.title}
                                </div>
                                <div className="text-[12px] text-[var(--text-muted)] line-clamp-1">
                                  {tc.plainResult}
                                </div>
                              </div>
                            </div>
                            <span className="text-[11.5px] font-medium text-[var(--text-muted)] shrink-0 mt-0.5">
                              {statusText}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </section>
                )}

                {/* 5. Top Issues (max 3) */}
                {reportModel.topIssues.length > 0 && (
                  <section className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-[14px] font-semibold text-[var(--text)]">
                        {reportModel.issues.length > 3
                          ? `Top issues (${reportModel.topIssues.length} of ${reportModel.issues.length})`
                          : `Top issues (${reportModel.topIssues.length})`}
                      </h3>
                      {reportModel.issues.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setActiveTab('issues')}
                          className="text-[12px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                        >
                          View all issues →
                        </button>
                      )}
                    </div>
                    <div className="space-y-3">
                      {reportModel.topIssues.map((iss) => (
                        <IssueCard
                          key={iss.key}
                          issue={iss}
                          onViewStep={(logId) => jumpToActivityStep(logId)}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {/* 6. Could not be tested (amber, never framed as product bugs) */}
                {reportModel.notTested.length > 0 && (
                  <section className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-5 space-y-3">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                      <div>
                        <h3 className="text-[14px] font-semibold text-[var(--text)]">
                          Could not be tested ({reportModel.notTested.length})
                        </h3>
                        <p className="text-[12px] text-[var(--text-muted)]">
                          These checks did not run to completion due to a missing prerequisite or external blocker — they are not counted as website bugs.
                        </p>
                      </div>
                    </div>
                    <ul className="space-y-2">
                      {reportModel.notTested.map((nt) => (
                        <li
                          key={nt.id}
                          className="rounded-lg border border-amber-500/25 bg-[var(--surface)] px-3.5 py-2.5 text-[12.5px] space-y-0.5"
                        >
                          <div className="font-semibold text-[var(--text)]">{nt.title}</div>
                          <div className="text-[var(--text-muted)]">{nt.reason}</div>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {/* 7. Recommended next steps */}
                <section className="rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)]/40 p-5 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <h3 className="text-[14px] font-semibold text-[var(--text)]">
                      Recommended next steps
                    </h3>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setActiveTab('tested')}
                        className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover-row)] cursor-pointer"
                      >
                        What was tested
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('issues')}
                        className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover-row)] cursor-pointer"
                      >
                        Issues ({reportModel.issues.length})
                      </button>
                    </div>
                  </div>
                  <ul className="space-y-1.5 text-[13px] text-[var(--text-muted)] list-disc pl-5">
                    {reportModel.nextSteps.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ul>
                </section>
              </>
            )}
          </div>
        )}

        {/* ==================== TAB: WHAT WAS TESTED ==================== */}
        {activeTab === 'tested' && (
          <div className="space-y-3">
            {isDraftingScope ? (
              <div className="space-y-3">
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-[12.5px] text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                    <span>Analyzing the live page and drafting test checks...</span>
                  </div>
                  <Skeleton className="h-4 w-16" />
                </div>
                {[0, 1, 2].map((idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-4 space-y-2.5"
                  >
                    <Skeleton className="h-3 w-40" />
                    <Skeleton className={cn('h-4', idx === 0 ? 'w-2/3' : idx === 1 ? 'w-1/2' : 'w-3/5')} />
                  </div>
                ))}
              </div>
            ) : (
              <TestedList
                items={reportModel.tested}
                expandedItemId={expandedItemId}
                onToggleItem={setExpandedItemId}
              />
            )}
          </div>
        )}

        {/* ==================== TAB: VALIDATIONS ==================== */}
        {activeTab === 'validations' && valTotal > 0 && (
          <div className="space-y-4">
            <ValidationCoverageCard
              logs={run.stepLogs || []}
              fallbackPath={fallbackPath}
              websiteName={run.websiteName}
              standalone
            />
          </div>
        )}

        {/* ==================== TAB: ISSUES ==================== */}
        {activeTab === 'issues' && (
          <div className="space-y-4">
            {reportModel.issues.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setBugCategoryFilter('all')}
                  className={cn(
                    'px-3 py-1 rounded-full border text-[12px] font-medium transition-colors cursor-pointer',
                    effectiveBugCategory === 'all'
                      ? 'border-[var(--text)] bg-[var(--text)] text-[var(--surface)]'
                      : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:text-[var(--text)]'
                  )}
                >
                  All ({reportModel.issues.length})
                </button>
                {presentBugCategories.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setBugCategoryFilter(cat)}
                    className={cn(
                      'px-3 py-1 rounded-full border text-[12px] font-medium transition-colors cursor-pointer',
                      effectiveBugCategory === cat
                        ? 'border-[var(--text)] bg-[var(--text)] text-[var(--surface)]'
                        : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:text-[var(--text)]'
                    )}
                  >
                    {BUG_CATEGORY_LABELS[cat]} ({bugCategoryCounts[cat]})
                  </button>
                ))}
              </div>
            )}

            {reportModel.issues.length === 0 ? (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center text-[13px] text-[var(--text-muted)]">
                No critical or major issues were detected in this run.
              </div>
            ) : (
              <div className="space-y-3">
                {filteredIssues.map((iss) => (
                  <IssueCard
                    key={iss.key}
                    issue={iss}
                    onViewStep={(logId) => jumpToActivityStep(logId)}
                  />
                ))}
              </div>
            )}

            {(reportModel.otherObservations.length > 0 || reportModel.infoFindings.length > 0) && (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                <button
                  type="button"
                  aria-expanded={showOtherObservations}
                  onClick={() => setShowOtherObservations((v) => !v)}
                  className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text)]">
                    {showOtherObservations ? (
                      <ChevronDown className="h-4 w-4 text-[var(--text-muted)]" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-[var(--text-muted)]" />
                    )}
                    <span>
                      Other observations (
                      {reportModel.otherObservations.length + reportModel.infoFindings.length})
                    </span>
                    <span className="text-[11.5px] font-normal text-[var(--text-muted)]">
                      minor notices &amp; accessibility suggestions
                    </span>
                  </div>
                </button>

                {showOtherObservations && (
                  <div className="border-t border-[var(--border)] p-4 space-y-4">
                    {reportModel.otherObservations.length > 0 && (
                      <div className="space-y-3">
                        {reportModel.otherObservations.map((obsItem) => (
                          <IssueCard
                            key={obsItem.key}
                            issue={obsItem}
                            onViewStep={(logId) => jumpToActivityStep(logId)}
                          />
                        ))}
                      </div>
                    )}
                    {reportModel.infoFindings.length > 0 && (
                      <MinorSuggestionsCard
                        embedded
                        findings={reportModel.infoFindings}
                        logs={run.stepLogs || []}
                        fallbackPath={fallbackPath}
                      />
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ==================== TAB: ACTIVITY ==================== */}
        {activeTab === 'activity' && (
          <ActivityTimeline
            steps={reportModel.timeline}
            highlightedLogId={highlightedStepId}
          />
        )}

        {/* ==================== TAB: VIDEO ==================== */}
        {activeTab === 'video' && fullVideoUrl && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-[14px] font-semibold text-[var(--text)]">Execution Recording</h2>
              <a
                href={`${fullVideoUrl}?download=1`}
                className="text-[12px] font-medium text-[var(--primary)] hover:underline"
              >
                Download .webm
              </a>
            </div>
            <ExecutionVideoPlayer videoUrl={fullVideoUrl} fallbackDurationMs={run.durationMs} />
          </div>
        )}
      </div>

      {/* ==================== PRINT / SAVE AS PDF EXPANDED VIEW ==================== */}
      {!isLive && (
        <div className="hidden print:block space-y-6">
          <VerdictBanner
            verdict={reportModel.verdict}
            label={reportModel.verdictLabel}
            headline={reportModel.verdictHeadline}
            summary={reportModel.verdictSummary}
            websiteName={run.websiteName}
            showPrintButton={false}
          />
          <Scorecard stats={reportModel.stats} />
          {valTotal > 0 && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-[13px] print-avoid-break">
              <span className="font-semibold">Form Validation: </span>
              <span>
                {valPassed}/{valTotal} checks passed
                {valFailed > 0 ? ` (${valFailed} failed)` : ''}
                {valFormNames ? ` — ${valFormNames}` : ''}
              </span>
            </div>
          )}
          {reportModel.tested.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-[15px] font-semibold text-[var(--text)]">What was tested</h3>
              <TestedList items={reportModel.tested} forceExpandAll />
            </div>
          )}
          {reportModel.issues.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-[15px] font-semibold text-[var(--text)]">
                Issues found ({reportModel.issues.length})
              </h3>
              {reportModel.issues.map((iss) => (
                <IssueCard key={iss.key} issue={iss} forceExpandScreenshots />
              ))}
            </div>
          )}
          {reportModel.notTested.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-4 space-y-2 print-avoid-break">
              <h3 className="text-[14px] font-semibold text-[var(--text)]">
                Could not be tested ({reportModel.notTested.length})
              </h3>
              <ul className="space-y-1.5 text-[12.5px]">
                {reportModel.notTested.map((nt) => (
                  <li key={nt.id}>
                    <strong>{nt.title}:</strong> {nt.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="rounded-xl border border-[var(--border)] p-4 space-y-2 print-avoid-break">
            <h3 className="text-[14px] font-semibold text-[var(--text)]">Recommended next steps</h3>
            <ul className="list-disc pl-5 space-y-1 text-[12.5px]">
              {reportModel.nextSteps.map((s, idx) => (
                <li key={idx}>{s}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  )
}
